#![forbid(unsafe_code)]
#![allow(
    dead_code,
    clippy::too_many_arguments,
    clippy::type_complexity,
    clippy::needless_range_loop,
    clippy::needless_borrows_for_generic_args,
    clippy::new_without_default
)]

//! Persistent incremental graph session store (`JointSessionState`), flat CSR adjacency
//! (`CsrAdj`), compact `BigUint` word arena (`WordRange`), `FxHasher`, `RouteKey`,
//! `fast_positive_ratio_float`, `OverlayBloom256`, and `< 5 ms` O(E) `prewarm_endpoint_signals`.
//!
//! All 2–6 hop cycle enumeration executes strictly through the SINGLE lossless branch-and-bound
//! engine in `crate::closure` backed by a single authoritative `ArcSwap<EffectiveClosureState>`.

use std::collections::{HashMap, HashSet};
use std::hash::{BuildHasherDefault, Hasher};
use std::ops::{BitXor, Range};
use std::sync::{Arc, RwLock};

use arc_swap::ArcSwap;
use num_bigint::BigUint;

#[cfg(test)]
use super::EnumerationStats;
use super::MAX_SAFE_INTEGER;

type Result<T> = std::result::Result<T, String>;

#[inline]
fn err_reason(msg: impl Into<String>) -> String {
    msg.into()
}

#[derive(Default)]
pub struct FxHasher {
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
        while let Some((head, tail)) = bytes.split_first_chunk::<8>() {
            let word = u64::from_ne_bytes(*head);
            self.add_to_hash(word);
            bytes = tail;
        }
        if let Some((head, tail)) = bytes.split_first_chunk::<4>() {
            let word = u32::from_ne_bytes(*head) as u64;
            self.add_to_hash(word);
            bytes = tail;
        }
        if let Some((head, tail)) = bytes.split_first_chunk::<2>() {
            let word = u16::from_ne_bytes(*head) as u64;
            self.add_to_hash(word);
            bytes = tail;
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

pub type FxHashMap<K, V> = HashMap<K, V, BuildHasherDefault<FxHasher>>;
pub type FxHashSet<V> = HashSet<V, BuildHasherDefault<FxHasher>>;

#[derive(Clone, PartialEq, Eq, Hash)]
pub enum RouteKey {
    Small { len: u8, elems: [u32; 8] },
    Large(Vec<usize>),
}

impl RouteKey {
    #[inline]
    pub fn from_slice(path: &[usize]) -> Self {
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
pub fn fast_positive_ratio_float(num: &BigUint, den: &BigUint) -> f64 {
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

#[derive(Clone, Copy)]
pub struct WordRange {
    pub start: u32,
    pub end: u32,
}

impl WordRange {
    #[inline]
    pub fn load(self, words: &[u32]) -> BigUint {
        BigUint::from_slice(&words[self.start as usize..self.end as usize])
    }

    #[inline]
    pub fn is_nonzero(self, words: &[u32]) -> bool {
        self.start < self.end
            && words[self.start as usize..self.end as usize]
                .iter()
                .any(|&w| w != 0)
    }
}

#[derive(Clone, Copy)]
pub struct JointEdge {
    pub from: u32,
    pub to: u32,
    pub pool: u32,
    /// `true` iff this edge carries a valid executable positive raw quote (`rate_n > 0 && rate_d > 0`).
    /// Decoupled from `has_val` (`P0-03`) so unvalued long-tail edges are NEVER dropped!
    pub has_value: bool,
    /// `true` iff this edge ALSO carries a reliable WETH valuation (`val_n > 0 && val_d > 0`).
    pub has_val: bool,
    pub is_protocol: bool,
    pub rate_n: WordRange,
    pub rate_d: WordRange,
    pub val_n: WordRange,
    pub val_d: WordRange,
    pub val_float: f64,
    pub val_exact_only: bool,
    pub quote_float: f64,
    pub quote_exact_only: bool,
}

#[derive(Clone, Copy)]
#[repr(C)]
pub(crate) struct CsrStep {
    pub(crate) next_tok: u32,
    pub(crate) pool: u32,
    pub(crate) id: u32,
}

#[derive(Default)]
pub(crate) struct CsrAdj {
    pub(crate) offsets: Vec<u32>,
    pub(crate) steps: Vec<CsrStep>,
    pub(crate) val_float: Vec<f64>,
    pub(crate) val_exact: Vec<u8>,
}

impl CsrAdj {
    #[inline(always)]
    pub(crate) fn range(&self, tok: usize) -> Range<usize> {
        self.offsets[tok] as usize..self.offsets[tok + 1] as usize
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

struct HopNeighbor {
    neighbor: usize,
    val_n: WordRange,
    val_d: WordRange,
    val_float: f64,
    has_val: bool,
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
                let vf = if e.has_val { e.val_float } else { 1.0 };
                let neighbor = if rev { e.from } else { e.to } as usize;
                if stamp[neighbor] != cur_stamp {
                    stamp[neighbor] = cur_stamp;
                    slot[neighbor] = groups.len();
                    groups.push(HopNeighbor {
                        neighbor,
                        val_n: e.val_n,
                        val_d: e.val_d,
                        val_float: vf,
                        has_val: e.has_val,
                        ids: vec![id],
                    });
                } else {
                    let group = &mut groups[slot[neighbor]];
                    group.ids.push(id);
                    if e.has_val && !group.has_val {
                        group.val_n = e.val_n;
                        group.val_d = e.val_d;
                        group.val_float = vf;
                        group.has_val = true;
                    } else if e.has_val && group.has_val {
                        let mut better = false;
                        if vf.is_finite() && group.val_float.is_finite() {
                            let diff = vf - group.val_float;
                            let tol = (vf + group.val_float) * 1e-11;
                            if diff > tol {
                                better = true;
                            } else if diff >= -tol {
                                better = (e.val_n.load(bigint_words)
                                    * group.val_d.load(bigint_words))
                                    > (group.val_n.load(bigint_words)
                                        * e.val_d.load(bigint_words));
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
                    if left.has_val && right.has_val {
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
                    } else if left.has_val != right.has_val {
                        return right.has_val.cmp(&left.has_val);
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

pub(crate) struct TokenAdjOverride {
    pub(crate) steps: Vec<CsrStep>,
    pub(crate) val_float: Vec<f64>,
    pub(crate) val_exact: Vec<u8>,
}

/// 256-bit inline bloom filter (zero heap allocations, 1 CPU cycle probe) to skip
/// `FxHashMap::get` for untouched base edges and untouched tokens on the hot path.
#[derive(Clone, Copy, Default, Debug)]
pub(crate) struct OverlayBloom256 {
    words: [u64; 4],
}

impl OverlayBloom256 {
    #[inline(always)]
    pub(crate) fn insert(&mut self, key: usize) {
        let h = (key as u64).wrapping_mul(FX_K) >> 56; // 8-bit index in 0..256
        let word = (h >> 6) as usize;
        let bit = h & 63;
        self.words[word] |= 1u64 << bit;
    }

    #[inline(always)]
    pub(crate) fn may_contain(&self, key: usize) -> bool {
        let h = (key as u64).wrapping_mul(FX_K) >> 56;
        let word = (h >> 6) as usize;
        let bit = h & 63;
        (self.words[word] & (1u64 << bit)) != 0
    }
}

pub fn validate_joint_options(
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
    if !(1..=64).contains(&threads) {
        return Err(err_reason(
            "Rust enumeration threads must be an integer from 1 to 64",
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

pub struct CompactJointSlices<'a> {
    pub from: &'a [u32],
    pub to: &'a [u32],
    pub pool: &'a [u32],
    pub has_value: &'a [u8],
    pub val_float: &'a [f64],
    pub quote_float: &'a [f64],
    pub bigint_words: &'a [u32],
    pub bigint_offsets: &'a [u32],
    pub token_names: Vec<String>,
    pub pools_len: u32,
    pub signal_buys: &'a [u32],
    pub signal_sells: &'a [u32],
    pub funding_tokens: &'a [u32],
    pub funding_empty: bool,
    pub min_spread_bps: f64,
    pub max_hops: f64,
    pub allow_repeated_pools: bool,
    pub allow_repeated_tokens: bool,
    pub prefix_pruning_enabled: bool,
    pub max_prefix_drawdown_bps: f64,
    pub hop_tokens_per_step: f64,
    pub deadline_at_ms: f64,
    pub threads: u32,
    pub memory_limit_bytes: f64,
    pub extra_resource_offsets: Option<&'a [u32]>,
    pub extra_resource_pools: Option<&'a [u32]>,
    pub is_protocol: Option<&'a [u8]>,
}

pub struct CompactJointOverlaySlices<'a> {
    pub indices: &'a [u32],
    pub has_value: &'a [u8],
    pub val_float: &'a [f64],
    pub quote_float: &'a [f64],
    pub bigint_words: &'a [u32],
    pub bigint_offsets: &'a [u32],
    pub signal_buys: &'a [u32],
    pub signal_sells: &'a [u32],
    pub funding_tokens: &'a [u32],
    pub funding_empty: bool,
    pub min_spread_bps: f64,
    pub max_hops: f64,
    pub allow_repeated_pools: bool,
    pub allow_repeated_tokens: bool,
    pub allow_protocol_repeats: bool,
    pub prefix_pruning_enabled: bool,
    pub max_prefix_drawdown_bps: f64,
    pub hop_tokens_per_step: f64,
    pub deadline_at_ms: f64,
    pub threads: u32,
    pub memory_limit_bytes: f64,
    pub max_results: Option<u32>,
    pub require_overlay_edge: bool,
    pub overlay_role_mask: Option<&'a [u8]>,
    pub required_role_mask: u8,
    pub cancel_flag: Option<&'a std::sync::atomic::AtomicBool>,
}

pub(crate) struct CompactJointDeltaSlices<'a> {
    pub(crate) indices: &'a [u32],
    pub(crate) from: &'a [u32],
    pub(crate) to: &'a [u32],
    pub(crate) pool: &'a [u32],
    pub(crate) has_value: &'a [u8],
    pub(crate) val_float: &'a [f64],
    pub(crate) quote_float: &'a [f64],
    pub(crate) bigint_words: &'a [u32],
    pub(crate) bigint_offsets: &'a [u32],
    pub(crate) new_token_names: Vec<String>,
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
    pub(crate) removed_indices: Option<&'a [u32]>,
    pub(crate) value_only: Option<&'a [u8]>,
    pub(crate) slot_orders: Option<&'a [f64]>,
    pub(crate) slots_len: Option<u32>,
    pub(crate) extra_resource_offsets: Option<&'a [u32]>,
    pub(crate) extra_resource_pools: Option<&'a [u32]>,
    pub(crate) is_protocol: Option<&'a [u8]>,
}

pub(crate) fn parse_extra_resources(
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

pub(crate) const SLOT_ORDER_STEP: u64 = 1u64 << 28;

#[inline]
fn empty_joint_edge() -> JointEdge {
    JointEdge {
        from: 0,
        to: 0,
        pool: 0,
        has_value: false,
        has_val: false,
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

/// Default per-token cached endpoint signal pair limit (matches TS `ENDPOINT_PAIRS_CACHE_LIMIT`).
pub const DEFAULT_ENDPOINT_PAIRS_LIMIT: usize = 64;
const ENDPOINT_BUCKET_DIRECT_LIMIT: usize = 32;
const ENDPOINT_BUCKET_GENERAL_LIMIT: usize = 48;
const ENDPOINT_BUCKET_PER_NEIGHBOR_LIMIT: usize = 3;

#[derive(Clone, Debug)]
pub struct WarmedTokenEndpointPairs {
    pub token: u32,
    pub buy_slots: Vec<u32>,
    pub sell_slots: Vec<u32>,
    pub spreads: Vec<f64>,
}

#[derive(Clone, Debug)]
pub struct EndpointPrewarmResult {
    pub base_revision: u64,
    pub warmed_tokens: u32,
    pub liquidity_hubs: Vec<u32>,
    pub pairs_by_token: Vec<WarmedTokenEndpointPairs>,
    pub elapsed_ms: f64,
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
/// and the SINGLE authoritative `ArcSwap<Option<Arc<EffectiveClosureState>>>` resident in Rust
/// so steady-state blocks only recompute touched tokens and all readers share one generation (`P0-06`).
pub type JointDfsSessionHandle = std::sync::RwLock<JointSessionState>;

/// Authoritative published self-heal version `(sh_epoch, sh_rev)` bound to `base_revision`,
/// checked and updated atomically inside `self_heal_merge_lock` + `effective_state` CAS (`C12.0`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct PublishedSelfHealVersion {
    pub(crate) base_revision: u64,
    pub(crate) sh_epoch: u64,
    pub(crate) sh_rev: u64,
}

/// Zero-copy `Arc`-backed read-only snapshot of [`JointSessionState`] for `'static` flat worker
/// tasks on `FlatComputePool` (`C12.2C`). Cloning is O(1) (atomic refcount increments only).
#[derive(Clone)]
pub(crate) struct JointSessionReadSnapshot {
    pub(crate) base_revision: u64,
    pub(crate) tokens_len: usize,
    pub(crate) edges: Arc<Vec<JointEdge>>,
    pub(crate) bigint_words: Arc<Vec<u32>>,
    pub(crate) slot_active: Arc<Vec<bool>>,
    pub(crate) all_out: Arc<Vec<Vec<u32>>>,
    pub(crate) token_in_protocol_count: Arc<Vec<u32>>,
    pub(crate) extra_resources: Arc<Vec<Vec<u32>>>,
    pub(crate) extra_non_empty_slots: usize,
    pub(crate) two_pool_core_alive: Arc<Vec<bool>>,
}

impl JointSessionReadSnapshot {
    #[inline]
    pub(crate) fn edges(&self) -> &[JointEdge] {
        &self.edges
    }

    #[inline]
    pub(crate) fn bigint_words(&self) -> &[u32] {
        &self.bigint_words
    }

    #[inline]
    pub(crate) fn slot_active(&self) -> &[bool] {
        &self.slot_active
    }

    #[inline]
    pub(crate) fn all_out(&self) -> &[Vec<u32>] {
        &self.all_out
    }

    #[inline]
    pub(crate) fn token_in_protocol_count(&self) -> &[u32] {
        &self.token_in_protocol_count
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

    #[inline]
    pub(crate) fn two_pool_core_alive(&self) -> Option<&[bool]> {
        if self.two_pool_core_alive.len() == self.edges.len() {
            Some(self.two_pool_core_alive.as_slice())
        } else {
            None
        }
    }
}

pub struct JointSessionState {
    valid: bool,
    base_revision: u64,
    /// SINGLE authoritative lock-free effective closure generation shared with `UnifiedEnumTable` (`P0-06`).
    effective_state: Arc<ArcSwap<Option<Arc<crate::closure::EffectiveClosureState>>>>,
    /// Serializes concurrent read-modify-write self-heal / closure commit transitions under `&self`
    /// without ever taking a write lock on `JointDfsSessionHandle` (preserving R-22 lock-free hot
    /// reads and guaranteeing zero lost updates — `P0-06`), AND stores the highest published
    /// `(sh_epoch, sh_rev)` for `base_revision` to reject stale late same-block or prior-block
    /// self-heal refreshes atomically inside the CAS commit (`C12.0`).
    ///
    /// Hard invariant (`C12.2C`): NEVER held across any blocking `FlatComputePool` build/submission!
    self_heal_merge_lock: std::sync::Mutex<Option<PublishedSelfHealVersion>>,
    endpoint_signals_cache: RwLock<Option<CachedEndpointPrewarm>>,
    /// Optional WETH-seeded positive finite token scales (`P0-03`); `0.0` = unseeded (computed via BFS).
    token_seed_scales: Vec<f64>,
    /// Optional 2-Pool-Core edge mask (`P0-04`): applied ONLY when `!query.allow_repeated_pools`!
    two_pool_core_alive: Arc<Vec<bool>>,
    edges: Arc<Vec<JointEdge>>,
    extra_resources: Arc<Vec<Vec<u32>>>,
    extra_non_empty_slots: usize,
    slot_active: Arc<Vec<bool>>,
    slot_order: Arc<Vec<u64>>,
    bigint_words: Arc<Vec<u32>>,
    live_words: usize,
    token_names: Arc<Vec<String>>,
    pools_len: usize,
    hop_tokens_per_step: usize,
    all_out: Arc<Vec<Vec<u32>>>,
    all_in: Arc<Vec<Vec<u32>>>,
    token_in_protocol_count: Arc<Vec<u32>>,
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
}

impl JointSessionState {
    pub fn new() -> Self {
        Self {
            valid: false,
            base_revision: 0,
            effective_state: Arc::new(ArcSwap::from_pointee(None)),
            self_heal_merge_lock: std::sync::Mutex::new(None),
            endpoint_signals_cache: RwLock::new(None),
            token_seed_scales: Vec::new(),
            two_pool_core_alive: Arc::new(Vec::new()),
            edges: Arc::new(Vec::new()),
            extra_resources: Arc::new(Vec::new()),
            extra_non_empty_slots: 0,
            slot_active: Arc::new(Vec::new()),
            slot_order: Arc::new(Vec::new()),
            bigint_words: Arc::new(Vec::new()),
            live_words: 0,
            token_names: Arc::new(Vec::new()),
            pools_len: 0,
            hop_tokens_per_step: 0,
            all_out: Arc::new(Vec::new()),
            all_in: Arc::new(Vec::new()),
            token_in_protocol_count: Arc::new(Vec::new()),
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
        }
    }

    #[inline]
    pub(crate) fn set_token_seed_scales(&mut self, scales: Vec<f64>) {
        self.token_seed_scales = scales;
    }

    #[inline]
    pub(crate) fn token_seed_scales(&self) -> &[f64] {
        &self.token_seed_scales
    }

    #[inline]
    pub(crate) fn live_words(&self) -> usize {
        self.live_words
    }

    #[inline]
    pub(crate) fn set_two_pool_core_alive(&mut self, mask: Vec<bool>) {
        self.two_pool_core_alive = Arc::new(mask);
    }

    #[inline]
    pub(crate) fn two_pool_core_alive(&self) -> Option<&[bool]> {
        if self.two_pool_core_alive.len() == self.edges.len() {
            Some(self.two_pool_core_alive.as_slice())
        } else {
            None
        }
    }

    /// Initializes a fresh per-block session sharing startup-once immutable `Arc` topology slices
    /// from [`crate::unified::CompiledStaticGraph`] with zero cloning of static adjacency/names/core.
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn init_from_compiled_static(
        &mut self,
        edges: Vec<JointEdge>,
        bigint_words: Vec<u32>,
        live_words: usize,
        token_seed_scales: Vec<f64>,
        token_names: Arc<Vec<String>>,
        all_out: Arc<Vec<Vec<u32>>>,
        all_in: Arc<Vec<Vec<u32>>>,
        token_in_protocol_count: Arc<Vec<u32>>,
        extra_resources: Arc<Vec<Vec<u32>>>,
        extra_non_empty_slots: usize,
        slot_active: Arc<Vec<bool>>,
        slot_order: Arc<Vec<u64>>,
        two_pool_core_alive: Arc<Vec<bool>>,
        pools_len: usize,
        hop_tokens_per_step: usize,
    ) -> Result<()> {
        validate_joint_options(
            hop_tokens_per_step as f64,
            0.0,
            6.0,
            500.0,
            1,
            256.0 * 1024.0 * 1024.0,
        )?;
        let tokens_len = token_names.len();
        self.valid = false;
        self.token_seed_scales = token_seed_scales;
        self.two_pool_core_alive = two_pool_core_alive;
        self.edges = Arc::new(edges);
        self.extra_resources = extra_resources;
        self.extra_non_empty_slots = extra_non_empty_slots;
        self.slot_active = slot_active;
        self.slot_order = slot_order;
        self.bigint_words = Arc::new(bigint_words);
        self.live_words = live_words;
        self.token_names = token_names;
        self.pools_len = pools_len;
        self.hop_tokens_per_step = hop_tokens_per_step;
        self.all_out = all_out;
        self.all_in = all_in;
        self.token_in_protocol_count = token_in_protocol_count;

        if hop_tokens_per_step == 0 {
            // Lossless all-edges mode: `closure.rs` and `seeds.rs` read `edges`/`all_out`/`all_in`
            // directly; skip allocating 200k per-token `sel_out`/`sel_in` Vecs on block cutover!
            self.forward_selected.clear();
            self.reverse_selected.clear();
            self.fwd_count = 0;
            self.rev_count = 0;
            self.sel_out.clear();
            self.sel_in.clear();
            self.stamp.clear();
            self.stamp_gen = 0;
            self.slot.clear();
            self.outgoing_csr = CsrAdj::default();
            self.incoming_csr = CsrAdj::default();
        } else {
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
        }

        self.base_revision = self.base_revision.wrapping_add(1);
        *self
            .self_heal_merge_lock
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = None;
        self.effective_state.store(Arc::new(None));
        self.valid = true;
        Ok(())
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
            let vf = if e.has_val { e.val_float } else { 1.0 };
            let neighbor = if rev { e.from } else { e.to } as usize;
            if self.stamp[neighbor] != cur_stamp {
                self.stamp[neighbor] = cur_stamp;
                self.slot[neighbor] = self.groups.len();
                self.groups.push(HopNeighbor {
                    neighbor,
                    val_n: e.val_n,
                    val_d: e.val_d,
                    val_float: vf,
                    has_val: e.has_val,
                    ids: vec![idx],
                });
            } else {
                let group = &mut self.groups[self.slot[neighbor]];
                group.ids.push(idx);
                if e.has_val && !group.has_val {
                    group.val_n = e.val_n;
                    group.val_d = e.val_d;
                    group.val_float = vf;
                    group.has_val = true;
                } else if e.has_val && group.has_val {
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
                if left.has_val && right.has_val {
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
                } else if left.has_val != right.has_val {
                    return right.has_val.cmp(&left.has_val);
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
        let old_words = Arc::clone(&self.bigint_words);
        for (idx, edge) in Arc::make_mut(&mut self.edges).iter_mut().enumerate() {
            if !self.slot_active[idx] {
                edge.rate_n = WordRange { start: 0, end: 0 };
                edge.rate_d = WordRange { start: 0, end: 0 };
                edge.val_n = WordRange { start: 0, end: 0 };
                edge.val_d = WordRange { start: 0, end: 0 };
                continue;
            }
            edge.rate_n = copy_range(&old_words, &mut compacted, edge.rate_n);
            edge.rate_d = copy_range(&old_words, &mut compacted, edge.rate_d);
            edge.val_n = copy_range(&old_words, &mut compacted, edge.val_n);
            edge.val_d = copy_range(&old_words, &mut compacted, edge.val_d);
        }
        self.live_words = compacted.len();
        self.bigint_words = Arc::new(compacted);
    }

    pub fn reset_slots_slices(&mut self, input: CompactJointSlices<'_>) -> Result<()> {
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
            let rate_n = WordRange { start: o0, end: o1 };
            let rate_d = WordRange { start: o1, end: o2 };
            let val_n = WordRange { start: o2, end: o3 };
            let val_d = WordRange { start: o3, end: o4 };
            let has_val =
                has_value && val_n.is_nonzero(bigint_words) && val_d.is_nonzero(bigint_words);
            let vf = if has_val { val_float_slice[i] } else { 1.0 };
            let qf = quote_float_slice[i];
            let is_protocol = input
                .is_protocol
                .is_some_and(|s| s.get(i).copied().unwrap_or(0) != 0);
            let edge = JointEdge {
                from,
                to,
                pool,
                has_value,
                has_val,
                is_protocol,
                rate_n,
                rate_d,
                val_n,
                val_d,
                val_float: vf,
                val_exact_only: has_val && (!vf.is_finite() || vf <= 0.0),
                quote_float: qf,
                quote_exact_only: !qf.is_finite() || qf <= 0.0,
            };
            live_words += edge_word_len(&edge);
            new_edges.push(edge);
        }

        // Validation complete — commit session state atomically.
        self.valid = false;
        self.token_seed_scales.clear();
        self.two_pool_core_alive = Arc::new(Vec::new());
        self.edges = Arc::new(new_edges);
        self.extra_resources = Arc::new(new_extra_resources);
        self.extra_non_empty_slots = new_extra_non_empty;
        let slot_active_mut = Arc::make_mut(&mut self.slot_active);
        slot_active_mut.clear();
        slot_active_mut.resize(quote_count, true);
        let slot_order_mut = Arc::make_mut(&mut self.slot_order);
        slot_order_mut.clear();
        slot_order_mut.reserve(quote_count);
        for i in 0..quote_count {
            slot_order_mut.push(((i as u64) + 1) * SLOT_ORDER_STEP);
        }
        let words_mut = Arc::make_mut(&mut self.bigint_words);
        words_mut.clear();
        words_mut.extend_from_slice(bigint_words);
        self.live_words = live_words;
        self.token_names = Arc::new(input.token_names);
        self.pools_len = pools_len;
        self.hop_tokens_per_step = hop_tokens_per_step;

        let all_out_mut = Arc::make_mut(&mut self.all_out);
        all_out_mut.clear();
        all_out_mut.resize_with(tokens_len, Vec::new);
        let all_in_mut = Arc::make_mut(&mut self.all_in);
        all_in_mut.clear();
        all_in_mut.resize_with(tokens_len, Vec::new);
        let proto_cnt_mut = Arc::make_mut(&mut self.token_in_protocol_count);
        proto_cnt_mut.clear();
        proto_cnt_mut.resize(tokens_len, 0);
        for (id, e) in self.edges.iter().enumerate() {
            all_out_mut[e.from as usize].push(id as u32);
            all_in_mut[e.to as usize].push(id as u32);
            if e.is_protocol {
                proto_cnt_mut[e.to as usize] += 1;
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
        *self
            .self_heal_merge_lock
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = None;
        self.effective_state.store(Arc::new(None));
        self.valid = true;
        Ok(())
    }

    /// Incremental slot delta update preserving `02-topology.patch` dormant standby slots
    /// (zero `base_revision` bump & zero closure invalidation for pure dormant standby additions!)
    /// and automatic `BigUint` arena compaction (`compact_arena_if_needed`).
    pub(crate) fn update_slots_slices(&mut self, delta: CompactJointDeltaSlices<'_>) -> Result<bool> {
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
        let new_slots_len =
            (delta.slots_len.unwrap_or(old_slots_len as u32) as usize).max(old_slots_len);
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
                return Err(err_reason(
                    "compact joint delta removed index out of bounds",
                ));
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
                    return Err(err_reason(
                        "compact joint value-only delta targets inactive slot",
                    ));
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
                    if !ord.is_finite()
                        || ord < 1.0
                        || ord > MAX_SAFE_INTEGER
                        || ord.fract() != 0.0
                    {
                        return Err(err_reason("compact joint delta invalid slot order"));
                    }
                } else if idx >= old_slots_len
                    || !self.slot_active[idx]
                    || removed_set.contains(&idx)
                {
                    return Err(err_reason(
                        "compact joint delta missing slot order for new slot",
                    ));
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
            Arc::make_mut(&mut self.token_names).extend(delta.new_token_names);
            Arc::make_mut(&mut self.all_out).resize_with(new_tokens_len, Vec::new);
            Arc::make_mut(&mut self.all_in).resize_with(new_tokens_len, Vec::new);
            Arc::make_mut(&mut self.token_in_protocol_count).resize(new_tokens_len, 0);
            self.sel_out.resize_with(new_tokens_len, Vec::new);
            self.sel_in.resize_with(new_tokens_len, Vec::new);
            self.stamp.resize(new_tokens_len, 0);
            self.slot.resize(new_tokens_len, 0);
        }
        if new_slots_len > old_slots_len {
            Arc::make_mut(&mut self.edges).resize(new_slots_len, empty_joint_edge());
            Arc::make_mut(&mut self.slot_active).resize(new_slots_len, false);
            Arc::make_mut(&mut self.slot_order).resize(new_slots_len, 0);
            self.forward_selected.resize(new_slots_len, false);
            self.reverse_selected.resize(new_slots_len, false);
        }
        if (!self.extra_resources.is_empty() || delta_has_extra)
            && self.extra_resources.len() < new_slots_len
        {
            Arc::make_mut(&mut self.extra_resources).resize_with(new_slots_len, Vec::new);
        }
        self.pools_len = new_pools_len;

        let mut dirty_out: FxHashSet<usize> = FxHashSet::default();
        let mut dirty_in: FxHashSet<usize> = FxHashSet::default();
        let mut base_graph_mutated = false;

        for &r in removed_indices {
            let idx = r as usize;
            if !self.slot_active[idx] {
                continue;
            }
            if idx < self.extra_resources.len() && !self.extra_resources[idx].is_empty() {
                Arc::make_mut(&mut self.extra_resources)[idx].clear();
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
            if old.is_protocol {
                let pc = Arc::make_mut(&mut self.token_in_protocol_count);
                pc[old.to as usize] = pc[old.to as usize].saturating_sub(1);
            }
            self.live_words = self.live_words.saturating_sub(edge_word_len(&old));
            sorted_remove_by_order(
                &mut Arc::make_mut(&mut self.all_out)[old.from as usize],
                r,
                &self.slot_order,
            );
            sorted_remove_by_order(
                &mut Arc::make_mut(&mut self.all_in)[old.to as usize],
                r,
                &self.slot_order,
            );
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
            Arc::make_mut(&mut self.slot_active)[idx] = false;
            Arc::make_mut(&mut self.edges)[idx] = empty_joint_edge();
        }

        if !bigint_words.is_empty() {
            self.compact_arena_if_needed(bigint_words.len());
        }
        let word_base = self.bigint_words.len() as u32;
        Arc::make_mut(&mut self.bigint_words).extend_from_slice(bigint_words);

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
            let val_n = WordRange { start: o2, end: o3 };
            let val_d = WordRange { start: o3, end: o4 };
            let has_val = has_value
                && val_n.is_nonzero(&self.bigint_words)
                && val_d.is_nonzero(&self.bigint_words);
            let vf = if has_val { val_float_slice[i] } else { 1.0 };

            if value_only_slice.is_some_and(|s| s[i] != 0) {
                let edge = &mut Arc::make_mut(&mut self.edges)[idx];
                let was_valued = edge.has_value;
                self.live_words = self.live_words.saturating_sub(val_word_len(edge));
                edge.has_value = has_value;
                edge.has_val = has_val;
                edge.val_n = val_n;
                edge.val_d = val_d;
                edge.val_float = vf;
                edge.val_exact_only = has_val && (!vf.is_finite() || vf <= 0.0);
                self.live_words += val_word_len(edge);
                if has_value || was_valued {
                    base_graph_mutated = true;
                    dirty_out.insert(edge.from as usize);
                    dirty_in.insert(edge.to as usize);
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
                None => {
                    if was_active {
                        old.is_protocol
                    } else {
                        false
                    }
                }
            };
            if was_active && old.is_protocol {
                let pc = Arc::make_mut(&mut self.token_in_protocol_count);
                pc[old.to as usize] = pc[old.to as usize].saturating_sub(1);
            }
            if is_protocol {
                Arc::make_mut(&mut self.token_in_protocol_count)[to as usize] += 1;
            }

            let next = JointEdge {
                from,
                to,
                pool,
                has_value,
                has_val,
                is_protocol,
                rate_n: WordRange { start: o0, end: o1 },
                rate_d: WordRange { start: o1, end: o2 },
                val_n,
                val_d,
                val_float: vf,
                val_exact_only: has_val && (!vf.is_finite() || vf <= 0.0),
                quote_float: qf,
                quote_exact_only: !qf.is_finite() || qf <= 0.0,
            };
            self.live_words += edge_word_len(&next);
            Arc::make_mut(&mut self.edges)[idx] = next;
            if let Some(ref mut extra_vec) = parsed_delta_extra {
                let next_extra = std::mem::take(&mut extra_vec[i]);
                if !self.extra_resources.is_empty() {
                    let er = Arc::make_mut(&mut self.extra_resources);
                    let was_non_empty = !er[idx].is_empty();
                    let now_non_empty = !next_extra.is_empty();
                    er[idx] = next_extra;
                    if !was_non_empty && now_non_empty {
                        self.extra_non_empty_slots += 1;
                    } else if was_non_empty && !now_non_empty {
                        self.extra_non_empty_slots -= 1;
                    }
                }
            } else if idx < self.extra_resources.len() && !self.extra_resources[idx].is_empty() {
                let er = Arc::make_mut(&mut self.extra_resources);
                if !was_active {
                    er[idx].clear();
                    self.extra_non_empty_slots -= 1;
                } else if old.pool != pool {
                    er[idx].retain(|&r| r != pool);
                    if er[idx].is_empty() {
                        self.extra_non_empty_slots -= 1;
                    }
                }
            }

            if !was_active {
                Arc::make_mut(&mut self.slot_active)[idx] = true;
                Arc::make_mut(&mut self.slot_order)[idx] = slot_orders_slice
                    .and_then(|orders| orders.get(i).copied())
                    .map(|ord| ord as u64)
                    .unwrap_or(((idx as u64) + 1) * SLOT_ORDER_STEP);
                sorted_insert_by_order(
                    &mut Arc::make_mut(&mut self.all_out)[from as usize],
                    id_u32,
                    &self.slot_order,
                );
                sorted_insert_by_order(
                    &mut Arc::make_mut(&mut self.all_in)[to as usize],
                    id_u32,
                    &self.slot_order,
                );
            } else {
                if old.from != from {
                    sorted_remove_by_order(
                        &mut Arc::make_mut(&mut self.all_out)[old.from as usize],
                        id_u32,
                        &self.slot_order,
                    );
                    sorted_insert_by_order(
                        &mut Arc::make_mut(&mut self.all_out)[from as usize],
                        id_u32,
                        &self.slot_order,
                    );
                    if self.forward_selected[idx] {
                        self.forward_selected[idx] = false;
                        self.fwd_count -= 1;
                        sorted_remove_by_order(
                            &mut self.sel_out[old.from as usize],
                            id_u32,
                            &self.slot_order,
                        );
                        dirty_out.insert(old.from as usize);
                    }
                }
                if old.to != to {
                    sorted_remove_by_order(
                        &mut Arc::make_mut(&mut self.all_in)[old.to as usize],
                        id_u32,
                        &self.slot_order,
                    );
                    sorted_insert_by_order(
                        &mut Arc::make_mut(&mut self.all_in)[to as usize],
                        id_u32,
                        &self.slot_order,
                    );
                    if self.reverse_selected[idx] {
                        self.reverse_selected[idx] = false;
                        self.rev_count -= 1;
                        sorted_remove_by_order(
                            &mut self.sel_in[old.to as usize],
                            id_u32,
                            &self.slot_order,
                        );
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
                self.outgoing_csr
                    .offsets
                    .resize(new_tokens_len + 1, last_out);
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
            self.two_pool_core_alive = Arc::new(Vec::new());
            *self
                .self_heal_merge_lock
                .lock()
                .unwrap_or_else(|e| e.into_inner()) = None;
            self.effective_state.store(Arc::new(None));
        }
        self.valid = true;
        Ok(base_graph_mutated)
    }

    // -------------------------------------------------------------------------
    // Single Authoritative Frozen Base-Graph Closure Engine Accessors (`P0-06`)
    // -------------------------------------------------------------------------

    #[inline]
    pub fn is_valid(&self) -> bool {
        self.valid
    }

    #[inline]
    pub fn base_revision(&self) -> u64 {
        self.base_revision
    }

    #[inline]
    pub fn edges(&self) -> &[JointEdge] {
        &self.edges
    }

    #[inline]
    pub fn slot_active(&self) -> &[bool] {
        &self.slot_active
    }

    #[inline]
    pub fn bigint_words(&self) -> &[u32] {
        &self.bigint_words
    }

    #[inline]
    pub(crate) fn read_snapshot(&self) -> JointSessionReadSnapshot {
        JointSessionReadSnapshot {
            base_revision: self.base_revision,
            tokens_len: self.token_names.len(),
            edges: Arc::clone(&self.edges),
            bigint_words: Arc::clone(&self.bigint_words),
            slot_active: Arc::clone(&self.slot_active),
            all_out: Arc::clone(&self.all_out),
            token_in_protocol_count: Arc::clone(&self.token_in_protocol_count),
            extra_resources: Arc::clone(&self.extra_resources),
            extra_non_empty_slots: self.extra_non_empty_slots,
            two_pool_core_alive: Arc::clone(&self.two_pool_core_alive),
        }
    }

    #[inline]
    pub fn all_out(&self) -> &[Vec<u32>] {
        &self.all_out
    }

    #[inline]
    pub fn all_in(&self) -> &[Vec<u32>] {
        &self.all_in
    }

    #[inline]
    pub fn token_names(&self) -> &[String] {
        &self.token_names
    }

    #[inline]
    pub fn pools_len(&self) -> usize {
        self.pools_len
    }

    #[inline]
    pub fn has_extra_resources(&self) -> bool {
        self.extra_non_empty_slots > 0
    }

    #[inline]
    pub fn extra_resources_of(&self, id: usize) -> &[u32] {
        if self.extra_non_empty_slots > 0 && id < self.extra_resources.len() {
            &self.extra_resources[id]
        } else {
            &[]
        }
    }

    #[inline]
    pub(crate) fn outgoing_csr(&self) -> &CsrAdj {
        &self.outgoing_csr
    }

    #[inline]
    pub(crate) fn incoming_csr(&self) -> &CsrAdj {
        &self.incoming_csr
    }

    #[inline]
    pub(crate) fn token_in_protocol_count(&self) -> &[u32] {
        &self.token_in_protocol_count
    }

    #[inline]
    pub(crate) fn hop_tokens_per_step(&self) -> usize {
        self.hop_tokens_per_step
    }

    /// Returns a cloned handle to the SINGLE authoritative `ArcSwap` shared with `UnifiedEnumTable` (`P0-06`).
    #[inline]
    pub(crate) fn effective_state_handle(
        &self,
    ) -> Arc<ArcSwap<Option<Arc<crate::closure::EffectiveClosureState>>>> {
        Arc::clone(&self.effective_state)
    }

    #[inline]
    pub(crate) fn load_effective_state(&self) -> Option<Arc<crate::closure::EffectiveClosureState>> {
        let guard = self.effective_state.load();
        let eff = guard.as_ref().as_ref()?;
        if eff.base_revision == self.base_revision {
            Some(Arc::clone(eff))
        } else {
            None
        }
    }

    #[inline]
    pub(crate) fn store_effective_state(&self, state: Arc<crate::closure::EffectiveClosureState>) {
        self.effective_state.store(Arc::new(Some(state)));
    }

    #[inline]
    pub(crate) fn lock_effective_state_merge(
        &self,
    ) -> std::sync::MutexGuard<'_, Option<PublishedSelfHealVersion>> {
        self.self_heal_merge_lock
            .lock()
            .unwrap_or_else(|e| e.into_inner())
    }

    /// Returns the highest `(published_sh_epoch, published_sh_rev)` committed for the current
    /// `base_revision`, if any versioned self-heal snapshot has been published (`C12.0`).
    #[inline]
    pub fn published_self_heal_version(&self) -> Option<(u64, u64)> {
        let g = self.lock_effective_state_merge();
        g.filter(|v| v.base_revision == self.base_revision)
            .map(|v| (v.sh_epoch, v.sh_rev))
    }

    #[inline]
    pub(crate) fn load_effective_state_arc(
        &self,
    ) -> Arc<Option<Arc<crate::closure::EffectiveClosureState>>> {
        self.effective_state.load_full()
    }

    /// Atomically publishes `next_state` ONLY IF the authoritative `effective_state` pointer AND
    /// generation still match `expected` (identity CAS — `P0-06`). Returns `false` if a concurrent
    /// writer published a newer generation so the caller can re-read and re-merge without losing updates.
    #[inline]
    pub(crate) fn compare_and_swap_effective_state(
        &self,
        expected: &Arc<Option<Arc<crate::closure::EffectiveClosureState>>>,
        next_state: Arc<crate::closure::EffectiveClosureState>,
    ) -> bool {
        let expected_gen = expected.as_ref().as_ref().map(|e| e.generation);
        let prev = self
            .effective_state
            .compare_and_swap(expected, Arc::new(Some(next_state)));
        Arc::ptr_eq(&prev, expected)
            && prev.as_ref().as_ref().map(|e| e.generation) == expected_gen
    }

    #[inline]
    pub fn frozen_closure(&self) -> Option<Arc<crate::closure::FrozenClosureTable>> {
        self.load_effective_state()
            .map(|eff| Arc::clone(&eff.closure_two_pool_core))
    }

    /// Build (or reuse if already cached for this `base_revision` and covering all `hub_tokens`)
    /// the frozen base-graph closure table for the dynamic hub set `hub_tokens`.
    pub fn build_frozen_closure(
        &self,
        hub_tokens: &[u32],
        allow_protocol_repeats: bool,
    ) -> Result<crate::closure::FrozenClosureStats> {
        self.build_frozen_closure_with_hops(hub_tokens, allow_protocol_repeats, 5)
    }

    pub fn build_frozen_closure_with_hops(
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
        if let Some(existing_eff) = self.load_effective_state() {
            let existing = &existing_eff.closure_two_pool_core;
            if (existing.allow_protocol_repeats() || !allow_protocol_repeats)
                && existing.max_base_hops() >= clamped_hops
                && existing.covers_all_hubs(hub_tokens, self.token_names.len())
            {
                return Ok(existing.stats(0.0));
            }
        }
        let start_rev = self.base_revision;
        loop {
            // Read current effective state WITHOUT holding `self_heal_merge_lock` across the
            // blocking `FlatComputePool` build (zero lock-order / HOT=1 deadlock — `C12.2C`).
            let (expected_arc, prev_gen, prev_dis, prev_patched) = {
                let _merge_guard = self.lock_effective_state_merge();
                let expected_arc = self.load_effective_state_arc();
                let existing_opt = expected_arc
                    .as_ref()
                    .as_ref()
                    .filter(|eff| eff.base_revision == start_rev);
                if let Some(existing_eff) = existing_opt {
                    let existing = &existing_eff.closure_two_pool_core;
                    if (existing.allow_protocol_repeats() || !allow_protocol_repeats)
                        && existing.max_base_hops() >= clamped_hops
                        && existing.covers_all_hubs(hub_tokens, self.token_names.len())
                    {
                        return Ok(existing.stats(0.0));
                    }
                }
                let (prev_gen, prev_dis, prev_patched) = match existing_opt {
                    Some(eff) => (
                        eff.generation,
                        Arc::clone(&eff.disabled_slots),
                        Arc::clone(&eff.patched_quotes),
                    ),
                    None => (
                        0u64,
                        Arc::new(FxHashSet::default()),
                        Arc::new(FxHashMap::default()),
                    ),
                };
                (expected_arc, prev_gen, prev_dis, prev_patched)
            };

            let (table, stats) = crate::closure::build_frozen_closure_timed_with_self_heal(
                self,
                hub_tokens,
                allow_protocol_repeats,
                clamped_hops,
                &prev_dis,
                &prev_patched,
            )?;

            let _merge_guard = self.lock_effective_state_merge();
            let eff = Arc::new(crate::closure::EffectiveClosureState::new(
                prev_gen.wrapping_add(1),
                start_rev,
                Arc::new(table),
                prev_dis,
                prev_patched,
            ));
            if self.compare_and_swap_effective_state(&expected_arc, eff) {
                return Ok(stats);
            }
        }
    }

    /// R-22 + P0-06 + C12.2C: Atomically merges newly confirmed-reverted slots and downgraded
    /// self-heal quotes into the SINGLE authoritative `EffectiveClosureState` strictly on
    /// `BULK_POOL` (`FlatComputePool`) under `&self` (read-lock only — ZERO hot-thread write-lock
    /// stall!).
    ///
    /// Computes the candidate `FrozenClosureTable` OUTSIDE `self_heal_merge_lock` (NEVER holding a
    /// mutex while waiting on a compute pool submission!), then re-acquires `self_heal_merge_lock`
    /// solely for the nanosecond pointer+generation identity CAS on `effective_state` (re-reading
    /// and re-merging on any mismatch) so concurrent self-heal refreshes NEVER drop updates!
    pub fn refresh_frozen_closure_with_self_heal(
        &self,
        disabled_slots: &HashSet<u32>,
        patched_quotes: &HashMap<u32, (BigUint, BigUint)>,
    ) -> bool {
        if !self.valid || (disabled_slots.is_empty() && patched_quotes.is_empty()) {
            return false;
        }
        let start_rev = self.base_revision;
        loop {
            let (expected_arc, existing_gen, hub_tokens, allow_proto, max_hops, merged_disabled, merged_patched) = {
                let _merge_guard = self.lock_effective_state_merge();
                let expected_arc = self.load_effective_state_arc();
                let Some(existing_eff) = expected_arc
                    .as_ref()
                    .as_ref()
                    .filter(|eff| eff.base_revision == start_rev)
                else {
                    return false;
                };
                let existing_gen = existing_eff.generation;
                let existing = &existing_eff.closure_two_pool_core;
                let hub_tokens = existing.hub_tokens().to_vec();
                let allow_proto = existing.allow_protocol_repeats();
                let max_hops = existing.max_base_hops();

                let mut merged_disabled: FxHashSet<u32> = (*existing_eff.disabled_slots).clone();
                for &slot in disabled_slots {
                    merged_disabled.insert(slot);
                }
                let mut merged_patched: FxHashMap<u32, (BigUint, BigUint)> =
                    (*existing_eff.patched_quotes).clone();
                for (&slot, (num, den)) in patched_quotes {
                    if num.bits() > 0 && den.bits() > 0 && !merged_disabled.contains(&slot) {
                        merged_patched.insert(slot, (num.clone(), den.clone()));
                    }
                }
                for &slot in &merged_disabled {
                    merged_patched.remove(&slot);
                }
                (
                    expected_arc,
                    existing_gen,
                    hub_tokens,
                    allow_proto,
                    max_hops,
                    merged_disabled,
                    merged_patched,
                )
            };

            let Ok(table) = crate::closure::FrozenClosureTable::build_with_self_heal_on_bulk_pool(
                self,
                &hub_tokens,
                allow_proto,
                max_hops,
                &merged_disabled,
                &merged_patched,
            ) else {
                return false;
            };
            if self.base_revision != start_rev {
                return false;
            }
            let _merge_guard = self.lock_effective_state_merge();
            if self.base_revision != start_rev {
                return false;
            }
            let next_eff = Arc::new(crate::closure::EffectiveClosureState::new(
                existing_gen.wrapping_add(1),
                start_rev,
                Arc::new(table),
                Arc::new(merged_disabled),
                Arc::new(merged_patched),
            ));
            if self.compare_and_swap_effective_state(&expected_arc, next_eff) {
                return true;
            }
        }
    }

    /// `C12.0` + `C12.2C`: Atomically **replaces** `EffectiveClosureState`'s `disabled_slots` and
    /// `patched_quotes` from the healer's authoritative block snapshot `(sh_epoch, sh_rev)`
    /// strictly on `BULK_POOL` (`FlatComputePool`) under `&self` (read-lock only — R-22):
    /// - Supports empty `disabled_slots` & `patched_quotes` so removing the last disabled edge
    ///   (e.g. via `mark_proven_positive`) actively restores the clean base closure!
    /// - Builds the candidate `FrozenClosureTable` COMPLETELY OUTSIDE `self_heal_merge_lock`
    ///   (zero lock-order / `HOT=1, BULK=1` deadlock), then enforces strict monotonicity of
    ///   `(sh_epoch, sh_rev)` **atomically inside `self_heal_merge_lock` + `effective_state` CAS**,
    ///   rejecting stale late same-block OR prior-block self-heal refreshes!
    pub fn refresh_frozen_closure_with_self_heal_snapshot(
        &self,
        sh_epoch: u64,
        sh_rev: u64,
        disabled_slots: &HashSet<u32>,
        patched_quotes: &HashMap<u32, (BigUint, BigUint)>,
    ) -> bool {
        if !self.valid {
            return false;
        }
        let start_rev = self.base_revision;

        // Replace disabled_slots and patched_quotes directly from the authoritative snapshot
        // (NEVER union with `existing_eff`, so removed disabled edges are restored!).
        let mut next_disabled: FxHashSet<u32> = FxHashSet::default();
        next_disabled.reserve(disabled_slots.len());
        for &slot in disabled_slots {
            next_disabled.insert(slot);
        }
        let mut next_patched: FxHashMap<u32, (BigUint, BigUint)> = FxHashMap::default();
        next_patched.reserve(patched_quotes.len());
        for (&slot, (num, den)) in patched_quotes {
            if num.bits() > 0 && den.bits() > 0 && !next_disabled.contains(&slot) {
                next_patched.insert(slot, (num.clone(), den.clone()));
            }
        }

        loop {
            let (expected_arc, hub_tokens, allow_proto, max_hops, unchanged, existing_table) = {
                let merge_guard = self.lock_effective_state_merge();
                if self.base_revision != start_rev {
                    return false;
                }
                if let Some(pub_ver) = *merge_guard {
                    if pub_ver.base_revision == start_rev
                        && (sh_epoch, sh_rev) <= (pub_ver.sh_epoch, pub_ver.sh_rev)
                    {
                        return false;
                    }
                }
                let expected_arc = self.load_effective_state_arc();
                let Some(existing_eff) = expected_arc
                    .as_ref()
                    .as_ref()
                    .filter(|eff| eff.base_revision == start_rev)
                else {
                    return false;
                };
                let existing = &existing_eff.closure_two_pool_core;
                let hub_tokens = existing.hub_tokens().to_vec();
                let allow_proto = existing.allow_protocol_repeats();
                let max_hops = existing.max_base_hops();
                let existing_table = Arc::clone(existing);
                let unchanged = next_disabled == *existing_eff.disabled_slots
                    && next_patched == *existing_eff.patched_quotes;
                (
                    expected_arc,
                    hub_tokens,
                    allow_proto,
                    max_hops,
                    unchanged,
                    existing_table,
                )
            };

            let next_table = if unchanged {
                existing_table
            } else {
                let Ok(table) = crate::closure::FrozenClosureTable::build_with_self_heal_on_bulk_pool(
                    self,
                    &hub_tokens,
                    allow_proto,
                    max_hops,
                    &next_disabled,
                    &next_patched,
                ) else {
                    return false;
                };
                Arc::new(table)
            };

            let mut merge_guard = self.lock_effective_state_merge();
            if self.base_revision != start_rev {
                return false;
            }
            if let Some(pub_ver) = *merge_guard {
                if pub_ver.base_revision == start_rev
                    && (sh_epoch, sh_rev) <= (pub_ver.sh_epoch, pub_ver.sh_rev)
                {
                    return false;
                }
            }
            let latest_arc = self.load_effective_state_arc();
            let Some(latest_eff) = latest_arc
                .as_ref()
                .as_ref()
                .filter(|eff| eff.base_revision == start_rev)
            else {
                return false;
            };
            let latest_table = &latest_eff.closure_two_pool_core;
            let compat = latest_table.allow_protocol_repeats() == allow_proto
                && latest_table.max_base_hops() == max_hops
                && latest_table.hub_tokens() == hub_tokens.as_slice()
                && (!unchanged
                    || Arc::ptr_eq(&latest_arc, &expected_arc)
                    || (next_disabled == *latest_eff.disabled_slots
                        && next_patched == *latest_eff.patched_quotes));
            if !compat {
                drop(merge_guard);
                continue;
            }
            let next_eff = Arc::new(crate::closure::EffectiveClosureState::new(
                latest_eff.generation.wrapping_add(1),
                start_rev,
                next_table,
                Arc::new(next_disabled.clone()),
                Arc::new(next_patched.clone()),
            ));
            if self.compare_and_swap_effective_state(&latest_arc, next_eff) {
                *merge_guard = Some(PublishedSelfHealVersion {
                    base_revision: start_rev,
                    sh_epoch,
                    sh_rev,
                });
                return true;
            }
        }
    }

    /// Return up to `max_pools` ranked core counterparty pool indices from the cached frozen
    /// base-graph closure table for the current `base_revision`.
    pub fn core_closure_pool_indices(&self, max_pools: usize) -> Vec<u32> {
        if !self.valid || max_pools == 0 {
            return Vec::new();
        }
        let Some(table) = self.frozen_closure() else {
            return Vec::new();
        };
        table.core_pool_indices(max_pools)
    }

    /// Native Rust `prewarm_endpoint_signals`: `< 5 ms` O(E) offer-pair discovery directly over
    /// `JointSessionState`'s resident CSR/edge arrays using exact `val(b) * val(s) > 1` valuation
    /// algebra (skipping unvalued edges with `!e.has_val` cleanly per `P0-03`).
    pub fn prewarm_endpoint_signals(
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
            if !self.slot_active[idx] || !e.has_value || !e.has_val {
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
            if !eb.has_val || !es.has_val {
                return None;
            }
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
                if !e.has_value || !e.has_val {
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
                if !eb.has_value || !eb.has_val {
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
                if !es.has_value || !es.has_val {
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

    /// Test-only closure enumeration adapters retained strictly under `#[cfg(test)]` for
    /// `joint_dfs::tests` and `closure::tests` parity checks (Audit A3: production code
    /// routes exclusively through `UnifiedEnumKernel` -> `closure.rs`).
    impl JointSessionState {
        pub(crate) fn enumerate_with_frozen_closure_slices<F>(
            &self,
            overlay: CompactJointOverlaySlices<'_>,
            emit: F,
        ) -> Result<EnumerationStats>
        where
            F: FnMut(&[usize], &BigUint, &BigUint) -> Result<()>,
        {
            self.enumerate_with_frozen_closure_slices_with_clock(overlay, None, emit)
        }

        pub(crate) fn enumerate_with_frozen_closure_slices_with_clock<F>(
            &self,
            overlay: CompactJointOverlaySlices<'_>,
            clock: Option<&dyn mev_contracts::RuntimeClock>,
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
                (overlay.max_hops as usize).clamp(2, crate::unified::DEFAULT_UNIFIED_MAX_HOPS)
            } else {
                crate::unified::DEFAULT_UNIFIED_MAX_HOPS
            };
            let needed_base_hops = (req_max_hops.saturating_sub(1) as u8).clamp(1, 5);

            let cached_eff = self.load_effective_state();
            let needs_rebuild = match cached_eff.as_ref() {
                Some(eff) => {
                    let table = &eff.closure_two_pool_core;
                    (overlay.allow_protocol_repeats && !table.allow_protocol_repeats())
                        || table.max_base_hops() < needed_base_hops
                }
                None => true,
            };

            let eff_state: Arc<crate::closure::EffectiveClosureState> = match cached_eff {
                Some(existing) if !needs_rebuild => existing,
                _ => {
                    let start_rev = self.base_revision;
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
                    loop {
                        let (expected_arc, merged_hubs, eff_proto, eff_base_hops, prev_gen, prev_dis, prev_patched) = {
                            let _merge_guard = self.lock_effective_state_merge();
                            let expected_arc = self.load_effective_state_arc();
                            let latest_opt = expected_arc
                                .as_ref()
                                .as_ref()
                                .filter(|e| e.base_revision == start_rev);
                            if let Some(existing) = latest_opt {
                                let table = &existing.closure_two_pool_core;
                                if (!overlay.allow_protocol_repeats || table.allow_protocol_repeats())
                                    && table.max_base_hops() >= needed_base_hops
                                {
                                    break Arc::clone(existing);
                                }
                            }
                            let mut merged_hubs: Vec<u32> = Vec::with_capacity(
                                latest_opt
                                    .map_or(0, |e| e.closure_two_pool_core.hub_tokens().len())
                                    + required_hubs.len()
                                    + 16,
                            );
                            let mut seen_hubs: FxHashSet<u32> = FxHashSet::default();
                            for &tid in &required_hubs {
                                if (tid as usize) < self.token_names.len() && seen_hubs.insert(tid) {
                                    merged_hubs.push(tid);
                                }
                            }
                            if let Some(prev) = latest_opt {
                                for &tid in prev.closure_two_pool_core.hub_tokens() {
                                    if (tid as usize) < self.token_names.len() && seen_hubs.insert(tid)
                                    {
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
                                || latest_opt
                                    .is_some_and(|e| e.closure_two_pool_core.allow_protocol_repeats());
                            let eff_base_hops = latest_opt.map_or(needed_base_hops, |e| {
                                e.closure_two_pool_core.max_base_hops().max(needed_base_hops)
                            });
                            let (prev_gen, prev_dis, prev_patched) = match latest_opt {
                                Some(prev) => (
                                    prev.generation,
                                    Arc::clone(&prev.disabled_slots),
                                    Arc::clone(&prev.patched_quotes),
                                ),
                                None => (
                                    0u64,
                                    Arc::new(FxHashSet::default()),
                                    Arc::new(FxHashMap::default()),
                                ),
                            };
                            (
                                expected_arc,
                                merged_hubs,
                                eff_proto,
                                eff_base_hops,
                                prev_gen,
                                prev_dis,
                                prev_patched,
                            )
                        };
                        let built = Arc::new(
                            crate::closure::FrozenClosureTable::build_with_self_heal_hot(
                                self,
                                &merged_hubs,
                                eff_proto,
                                eff_base_hops,
                                &prev_dis,
                                &prev_patched,
                                true,
                            )?,
                        );
                        let _merge_guard = self.lock_effective_state_merge();
                        let eff = Arc::new(crate::closure::EffectiveClosureState::new(
                            prev_gen.wrapping_add(1),
                            start_rev,
                            built,
                            prev_dis,
                            prev_patched,
                        ));
                        if self.compare_and_swap_effective_state(&expected_arc, Arc::clone(&eff)) {
                            break eff;
                        }
                    }
                }
            };

            let table = eff_state.closure_for_query(self, overlay.allow_repeated_pools)?;
            crate::closure::enumerate_with_frozen_closure_slices_with_clock(
                self, &table, overlay, clock, emit,
            )
        }
    }

    /// Tiny clean brute-force small-graph cycle oracle used strictly in unit tests to verify
    /// 100% lossless exactness of the SINGLE `closure.rs` enumeration engine.
    struct BruteEdge {
        slot: usize,
        from: u32,
        to: u32,
        pool: u32,
        extra: Vec<u32>,
        is_protocol: bool,
        num: BigUint,
        den: BigUint,
        role: u8,
    }

    fn brute_force_cycles(
        edges: &[BruteEdge],
        funding: &[u32],
        min_spread_bps: u64,
        max_hops: usize,
        allow_repeated_pools: bool,
        allow_repeated_tokens: bool,
        allow_protocol_repeats: bool,
        required_role_mask: u8,
    ) -> HashSet<Vec<usize>> {
        let funding_set: HashSet<u32> = funding.iter().copied().collect();
        let threshold = BigUint::from(10_000u64 + min_spread_bps);
        let mut out: HashSet<Vec<usize>> = HashSet::new();

        fn conflicts(a: &BruteEdge, b: &BruteEdge) -> bool {
            if a.pool == b.pool {
                return true;
            }
            if a.extra.contains(&b.pool) || b.extra.contains(&a.pool) {
                return true;
            }
            a.extra.iter().any(|r| b.extra.contains(r))
        }

        #[allow(clippy::too_many_arguments)]
        fn dfs(
            edges: &[BruteEdge],
            threshold: &BigUint,
            max_hops: usize,
            allow_repeated_pools: bool,
            allow_repeated_tokens: bool,
            allow_protocol_repeats: bool,
            required_role_mask: u8,
            start_tok: u32,
            curr_tok: u32,
            path_idx: &mut Vec<usize>,
            role_mask: u8,
            num: &BigUint,
            den: &BigUint,
            out: &mut HashSet<Vec<usize>>,
        ) {
            if path_idx.len() >= 2
                && curr_tok == start_tok
                && (role_mask & required_role_mask) == required_role_mask
                && num * 10_000u32 > den * threshold
            {
                let mut valid = true;
                if !allow_repeated_tokens {
                    // Validate token repeats (only legal via protocol reentry without earlier pool conflicts)
                    let mut seen: HashMap<u32, usize> = HashMap::new();
                    for (pos, &ei) in path_idx.iter().enumerate() {
                        let tok = edges[ei].from;
                        if let Some(&prev_pos) = seen.get(&tok) {
                            if !allow_protocol_repeats || prev_pos == pos {
                                valid = false;
                                break;
                            }
                            let entering = &edges[path_idx[pos - 1]];
                            if !entering.is_protocol {
                                valid = false;
                                break;
                            }
                        } else {
                            seen.insert(tok, pos);
                        }
                    }
                }
                if valid {
                    let slots: Vec<usize> = path_idx.iter().map(|&i| edges[i].slot).collect();
                    out.insert(slots);
                }
            }
            if path_idx.len() >= max_hops {
                return;
            }
            for (ei, e) in edges.iter().enumerate() {
                if e.from != curr_tok {
                    continue;
                }
                if !allow_repeated_tokens && e.from == e.to {
                    continue;
                }
                if path_idx.contains(&ei) {
                    continue;
                }
                if !allow_repeated_pools && path_idx.iter().any(|&pi| conflicts(&edges[pi], e)) {
                    continue;
                }
                let next_num = num * &e.num;
                let next_den = den * &e.den;
                path_idx.push(ei);
                dfs(
                    edges,
                    threshold,
                    max_hops,
                    allow_repeated_pools,
                    allow_repeated_tokens,
                    allow_protocol_repeats,
                    required_role_mask,
                    start_tok,
                    e.to,
                    path_idx,
                    role_mask | e.role,
                    &next_num,
                    &next_den,
                    out,
                );
                path_idx.pop();
            }
        }

        let mut path_idx = Vec::new();
        let one = BigUint::from(1u32);
        for &ft in &funding_set {
            dfs(
                edges,
                &threshold,
                max_hops,
                allow_repeated_pools,
                allow_repeated_tokens,
                allow_protocol_repeats,
                required_role_mask,
                ft,
                ft,
                &mut path_idx,
                0,
                &one,
                &one,
                &mut out,
            );
        }
        out
    }

    fn pack_u32_words(vals: &[(u32, u32, Option<(u32, u32)>)]) -> (Vec<u32>, Vec<u32>) {
        let mut words = Vec::new();
        let mut offsets = vec![0u32];
        for &(rn, rd, val_opt) in vals {
            words.push(rn);
            offsets.push(words.len() as u32);
            words.push(rd);
            offsets.push(words.len() as u32);
            if let Some((vn, vd)) = val_opt {
                words.push(vn);
                offsets.push(words.len() as u32);
                words.push(vd);
                offsets.push(words.len() as u32);
            } else {
                let p = words.len() as u32;
                offsets.push(p);
                offsets.push(p);
            }
        }
        (words, offsets)
    }

    #[test]
    fn incremental_slot_delta_add_remove_value_only_and_extra_resources_match_oracle() {
        // Base 4-token graph with extra conflict resource on slot 0 (sharing pool 10 with slot 1).
        let from = [0u32, 1, 1, 2];
        let to = [1u32, 2, 2, 0];
        let pool = [0u32, 10, 11, 12];
        let has_value = [1u8; 4];
        let val_float = [1.02, 1.10, 1.03, 1.00];
        let quote_float = val_float;
        let (words, offsets) = pack_u32_words(&[
            (1020, 1000, Some((1020, 1000))),
            (1100, 1000, Some((1100, 1000))),
            (1030, 1000, Some((1030, 1000))),
            (1000, 1000, Some((1000, 1000))),
        ]);
        // Slot 0 carries extra conflict resource 10 -> conflicts with slot 1 (pool 10)!
        let extra_offsets = [0u32, 1, 1, 1, 1];
        let extra_pools = [10u32];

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
                token_names: vec!["T0".into(), "T1".into(), "T2".into()],
                pools_len: 32,
                signal_buys: &[],
                signal_sells: &[],
                funding_tokens: &[0],
                funding_empty: false,
                min_spread_bps: 10.0,
                max_hops: 4.0,
                allow_repeated_pools: false,
                allow_repeated_tokens: false,
                prefix_pruning_enabled: false,
                max_prefix_drawdown_bps: 100.0,
                hop_tokens_per_step: 0.0,
                deadline_at_ms: f64::INFINITY,
                threads: 1,
                memory_limit_bytes: 64.0 * 1024.0 * 1024.0,
                extra_resource_offsets: Some(&extra_offsets),
                extra_resource_pools: Some(&extra_pools),
                is_protocol: None,
            })
            .expect("reset");

        // Apply incremental slot delta: add slot 4 (2 -> 0, pool 13, 1.04), remove slot 3 (pool 12)
        let (dw, doffs) = pack_u32_words(&[(1040, 1000, Some((1040, 1000)))]);
        let mutated = session
            .update_slots_slices(CompactJointDeltaSlices {
                indices: &[4u32],
                from: &[2u32],
                to: &[0u32],
                pool: &[13u32],
                has_value: &[1u8],
                val_float: &[1.04],
                quote_float: &[1.04],
                bigint_words: &dw,
                bigint_offsets: &doffs,
                new_token_names: Vec::new(),
                pools_len: 32,
                signal_buys: &[],
                signal_sells: &[],
                funding_tokens: &[0],
                funding_empty: false,
                min_spread_bps: 10.0,
                max_hops: 4.0,
                allow_repeated_pools: false,
                allow_repeated_tokens: false,
                prefix_pruning_enabled: false,
                max_prefix_drawdown_bps: 100.0,
                hop_tokens_per_step: 0.0,
                deadline_at_ms: f64::INFINITY,
                threads: 1,
                memory_limit_bytes: 64.0 * 1024.0 * 1024.0,
                removed_indices: Some(&[3u32]),
                value_only: Some(&[0u8]),
                slot_orders: Some(&[(5 * SLOT_ORDER_STEP) as f64]),
                slots_len: Some(5),
                extra_resource_offsets: None,
                extra_resource_pools: None,
                is_protocol: None,
            })
            .expect("delta");
        assert!(mutated);
        assert!(!session.slot_active()[3]);
        assert!(session.slot_active()[4]);

        // Enumerate via single closure engine anchored on slot 0 (role=1) and compare vs brute oracle!
        let (ov_w, ov_o) = pack_u32_words(&[(1025, 1000, Some((1025, 1000)))]);
        let mut got: HashSet<Vec<usize>> = HashSet::new();
        session
            .enumerate_with_frozen_closure_slices(
                CompactJointOverlaySlices {
                    indices: &[0u32],
                    has_value: &[1u8],
                    val_float: &[1.025],
                    quote_float: &[1.025],
                    bigint_words: &ov_w,
                    bigint_offsets: &ov_o,
                    signal_buys: &[],
                    signal_sells: &[],
                    funding_tokens: &[0],
                    funding_empty: false,
                    min_spread_bps: 10.0,
                    max_hops: 4.0,
                    allow_repeated_pools: false,
                    allow_repeated_tokens: false,
                    allow_protocol_repeats: false,
                    prefix_pruning_enabled: false,
                    max_prefix_drawdown_bps: 100.0,
                    hop_tokens_per_step: 0.0,
                    deadline_at_ms: f64::INFINITY,
                    threads: 1,
                    memory_limit_bytes: 64.0 * 1024.0 * 1024.0,
                    max_results: None,
                    require_overlay_edge: true,
                    overlay_role_mask: Some(&[1u8]),
                    required_role_mask: 1,
                    cancel_flag: None,
                },
                |path, _, _| {
                    got.insert(path.to_vec());
                    Ok(())
                },
            )
            .expect("enum");

        let oracle_edges = vec![
            BruteEdge {
                slot: 0,
                from: 0,
                to: 1,
                pool: 0,
                extra: vec![10],
                is_protocol: false,
                num: BigUint::from(1025u32),
                den: BigUint::from(1000u32),
                role: 1,
            },
            BruteEdge {
                slot: 1,
                from: 1,
                to: 2,
                pool: 10,
                extra: vec![],
                is_protocol: false,
                num: BigUint::from(1100u32),
                den: BigUint::from(1000u32),
                role: 0,
            },
            BruteEdge {
                slot: 2,
                from: 1,
                to: 2,
                pool: 11,
                extra: vec![],
                is_protocol: false,
                num: BigUint::from(1030u32),
                den: BigUint::from(1000u32),
                role: 0,
            },
            BruteEdge {
                slot: 4,
                from: 2,
                to: 0,
                pool: 13,
                extra: vec![],
                is_protocol: false,
                num: BigUint::from(1040u32),
                den: BigUint::from(1000u32),
                role: 0,
            },
        ];
        let expected = brute_force_cycles(&oracle_edges, &[0], 10, 4, false, false, false, 1);
        assert_eq!(got, expected);
        // Must contain [0, 2, 4] and NEVER [0, 1, 4] (extra resource conflict on pool 10) or removed slot 3!
        assert!(got.contains(&vec![0, 2, 4]));
        assert!(!got.contains(&vec![0, 1, 4]));
    }

    #[test]
    fn required_dual_role_mask_and_protocol_repeat_match_brute_oracle() {
        // 4-hop ERC-4626 protocol repeat: 0 -> 1 (role 1) -> 2 (proto) -> 1 (proto) -> 0 (role 2)
        // Plus non-protocol swap repeat 0 -> 1 -> 3 (swap) -> 1 (swap) -> 0 (must be rejected!).
        let from = [0u32, 1, 2, 1, 3, 1];
        let to = [1u32, 2, 1, 3, 1, 0];
        let pool = [0u32, 1, 2, 3, 4, 5];
        let is_proto = [0u8, 1, 1, 0, 0, 0];
        let has_value = [1u8; 6];
        let vf = [1.02, 1.02, 1.02, 1.05, 1.05, 1.02];
        let (words, offsets) = pack_u32_words(&[
            (1020, 1000, Some((1020, 1000))),
            (1020, 1000, Some((1020, 1000))),
            (1020, 1000, Some((1020, 1000))),
            (1050, 1000, Some((1050, 1000))),
            (1050, 1000, Some((1050, 1000))),
            (1020, 1000, Some((1020, 1000))),
        ]);
        let mut session = JointSessionState::new();
        session
            .reset_slots_slices(CompactJointSlices {
                from: &from,
                to: &to,
                pool: &pool,
                has_value: &has_value,
                val_float: &vf,
                quote_float: &vf,
                bigint_words: &words,
                bigint_offsets: &offsets,
                token_names: vec!["WETH".into(), "USDE".into(), "sUSDE".into(), "SWAP".into()],
                pools_len: 16,
                signal_buys: &[],
                signal_sells: &[],
                funding_tokens: &[0],
                funding_empty: false,
                min_spread_bps: 10.0,
                max_hops: 4.0,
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
                is_protocol: Some(&is_proto),
            })
            .expect("reset");

        // Overlay slot 0 (role 1) and slot 5 (role 2), requiring BOTH roles (mask = 3).
        let (ov_w, ov_o) = pack_u32_words(&[
            (1020, 1000, Some((1020, 1000))),
            (1020, 1000, Some((1020, 1000))),
        ]);
        let mut got: HashSet<Vec<usize>> = HashSet::new();
        session
            .enumerate_with_frozen_closure_slices(
                CompactJointOverlaySlices {
                    indices: &[0u32, 5u32],
                    has_value: &[1u8, 1u8],
                    val_float: &[1.02, 1.02],
                    quote_float: &[1.02, 1.02],
                    bigint_words: &ov_w,
                    bigint_offsets: &ov_o,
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
                    memory_limit_bytes: 64.0 * 1024.0 * 1024.0,
                    max_results: None,
                    require_overlay_edge: true,
                    overlay_role_mask: Some(&[1u8, 2u8]),
                    required_role_mask: 3,
                    cancel_flag: None,
                },
                |path, _, _| {
                    got.insert(path.to_vec());
                    Ok(())
                },
            )
            .expect("enum");

        let oracle_edges: Vec<BruteEdge> = (0..6)
            .map(|i| BruteEdge {
                slot: i,
                from: from[i],
                to: to[i],
                pool: pool[i],
                extra: vec![],
                is_protocol: is_proto[i] != 0,
                num: BigUint::from((vf[i] * 1000.0) as u32),
                den: BigUint::from(1000u32),
                role: if i == 0 {
                    1
                } else if i == 5 {
                    2
                } else {
                    0
                },
            })
            .collect();
        let expected = brute_force_cycles(&oracle_edges, &[0], 10, 4, false, false, true, 3);
        assert_eq!(got, expected);
        assert!(got.contains(&vec![0, 1, 2, 5]));
        assert!(!got.contains(&vec![0, 3, 4, 5]));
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
        assert!(
            !mutated,
            "pure dormant standby update_slots must not mark base_graph_mutated"
        );
        assert_eq!(
            session.base_revision(),
            rev0,
            "dormant standby update must not bump base_revision"
        );
        assert!(
            session.frozen_closure().is_some(),
            "dormant standby update must preserve cached FrozenClosureTable"
        );
        assert_eq!(
            session.outgoing_csr.offsets.len(),
            82,
            "CSR offsets must extend cleanly for new dormant tokens"
        );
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
                    required_role_mask: 0,
                    cancel_flag: None,
                },
                |path, n, d| {
                    emitted.push((path.to_vec(), n.clone(), d.clone()));
                    Ok(())
                },
            )
            .unwrap();
        assert!(
            !emitted.is_empty(),
            "woken dormant standby slot must emit profitable cycle"
        );
        let cached_after = session.frozen_closure().unwrap();
        assert!(
            Arc::ptr_eq(&cached_before, &cached_after),
            "ARCH-07: waking a long-tail standby slot must NOT rebuild FrozenClosureTable"
        );
        assert_eq!(cached_after.hub_tokens().len(), 79);
    }

    #[test]
    fn prewarm_endpoint_signals_exact_parity_cache_and_sub_5ms_latency() {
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
        assert_eq!(hub_pairs.buy_slots, vec![4, 4, 3, 3]);
        assert_eq!(hub_pairs.sell_slots, vec![1, 1, 0, 0]);
        assert!((hub_pairs.spreads[0] - (1.10 * 1.02)).abs() < 1e-12);
        assert!((hub_pairs.spreads[1] - (1.10 * 1.02)).abs() < 1e-12);
        assert!((hub_pairs.spreads[2] - (1.04 * 1.05)).abs() < 1e-12);
        assert!((hub_pairs.spreads[3] - (1.04 * 1.05)).abs() < 1e-12);

        let res_cached = session.prewarm_endpoint_signals(2, &[0], 1024).unwrap();
        assert_eq!(res_cached.base_revision, res.base_revision);
        assert_eq!(res_cached.pairs_by_token.len(), res.pairs_by_token.len());

        // Latency benchmark on synthetic mainnet-scale graph (500 tokens, 4,000 edges): < 5 ms release!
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
        assert!(big_res
            .pairs_by_token
            .iter()
            .any(|p| !p.buy_slots.is_empty()));
        let max_ms = if cfg!(debug_assertions) { 100.0 } else { 5.0 };
        assert!(
            big_res.elapsed_ms < max_ms,
            "native prewarm_endpoint_signals took {:.3}ms (limit {:.1}ms)",
            big_res.elapsed_ms,
            max_ms
        );
    }
}
