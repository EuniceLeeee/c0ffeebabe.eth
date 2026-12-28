//! Stage 3 Unified Enumeration Table (`UnifiedEnumTable`):
//! - Startup-once immutable `Arc<CompiledStaticGraph>` sharing zero-copy `Arc<StaticTopology>`,
//!   edge/token/pool interning, 2-Pool-Core mask, and static adjacency across block cutovers and
//!   same-height reorgs while every block performs a full, pure rebuild of `FrozenClosureTable`;
//! - Zero-copy per-frame overlay layering (`FrameOverlayLayer`) layering Active R2 quotes +
//!   Passive Self-Heal quotes directly into `closure.rs`;
//! - Strict R-13 `effective_disabled` blocking (`withdrawn`, `suppressed_ever_priced_diff`,
//!   `standby_only`, `self_heal_disabled`) without poisoning healthy base public pools (`POOL_U1`);
//! - Exact `0 wei` `(amount_in, amount_out)` preservation on every admitted edge;
//! - R-22 concurrent read-lock `BULK_POOL` `FrozenClosureTable` upper-bound atomic refresh!

#![forbid(unsafe_code)]

use std::cell::RefCell;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::sync::{Arc, Mutex, OnceLock, RwLock};

use alloy_primitives::{Address, U256, U512};
use arc_swap::ArcSwap;
use mev_contracts::recording_facts::{
    RecordedEnumTableEdgeFact, RecordedEnumTableRole, RecordedEnumTableStatus,
};
use mev_contracts::snapshot::{BlockSnapshot, ShardedQuoteMap, StaticTopology, QUOTE_SHARD_COUNT};
use num_bigint::BigUint;

use crate::closure::{EffectiveClosureState, FrozenClosureTable};
use crate::econ_rules::{
    biguint_ratio_f64, derive_bidirectional_extra_marks, evaluate_overlay_edge_valuation,
    expand_disabled_edges_preserving_fresh_quotes, filter_passive_edges_against_active, EdgeQuote,
    EdgeTopologyIndex, EdgeTopologyRecord, EdgeValuationStatus, TokenMarkRate,
    EXECUTION_RESOURCE_PREFIX,
};
use crate::joint_dfs::{
    fast_positive_ratio_float, parse_extra_resources, FxHashMap, FxHashSet, JointDfsSessionHandle,
    JointEdge, JointSessionState, WordRange, SLOT_ORDER_STEP,
};

#[inline]
pub(crate) fn u256_to_biguint(v: U256) -> BigUint {
    BigUint::from_bytes_be(&v.to_be_bytes::<32>())
}

/// Extracts normalized (no trailing zeros) little-endian `u32` limbs from a `U256` directly on
/// the stack, bit-exact identical to `u256_to_biguint(v).to_u32_digits()` for every non-zero `v`.
#[inline]
pub(crate) fn u256_to_le_u32_limbs(v: U256) -> ([u32; 8], usize) {
    let limbs = v.as_limbs();
    let buf = [
        limbs[0] as u32,
        (limbs[0] >> 32) as u32,
        limbs[1] as u32,
        (limbs[1] >> 32) as u32,
        limbs[2] as u32,
        (limbs[2] >> 32) as u32,
        limbs[3] as u32,
        (limbs[3] >> 32) as u32,
    ];
    let mut len = 8usize;
    while len > 0 && buf[len - 1] == 0 {
        len -= 1;
    }
    (buf, len)
}

/// Stack-only top-60-bit extraction from `U256`, bit-exact identical to `joint_dfs::biguint_top60`.
#[inline]
fn u256_top60(x: U256) -> (f64, i32) {
    let bits = x.bit_len();
    if bits == 0 {
        return (0.0, 0);
    }
    let limbs = x.as_limbs();
    if bits <= 60 {
        return (limbs[0] as f64, 0);
    }
    let shift = bits - 60;
    let word = shift >> 6;
    let bit = shift & 63;
    let val = if bit == 0 {
        limbs[word]
    } else {
        let lo = limbs[word] >> bit;
        let hi = if word + 1 < 4 {
            limbs[word + 1] << (64 - bit)
        } else {
            0
        };
        lo | hi
    };
    (val as f64, shift as i32)
}

/// Stack-only positive `U256` ratio to `f64`, bit-exact identical to `fast_positive_ratio_float`.
#[inline]
fn u256_ratio_f64(num: U256, den: U256) -> f64 {
    let (mn, sn) = u256_top60(num);
    let (md, sd) = u256_top60(den);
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

#[inline]
fn limbs_bit_len(digits: &[u32]) -> usize {
    if digits.is_empty() {
        return 0;
    }
    let top_idx = digits.len() - 1;
    top_idx * 32 + (32 - digits[top_idx].leading_zeros() as usize)
}

#[inline]
fn limbs_shr_to_u64(digits: &[u32], shift: usize) -> u64 {
    let w = shift >> 5;
    let b = shift & 31;
    let w0 = u64::from(*digits.get(w).unwrap_or(&0));
    let w1 = u64::from(*digits.get(w + 1).unwrap_or(&0));
    if b == 0 {
        w0 | (w1 << 32)
    } else {
        let w2 = u64::from(*digits.get(w + 2).unwrap_or(&0));
        (w0 >> b) | (w1 << (32 - b)) | (w2 << (64 - b))
    }
}

/// Stack-only top-60-bit extraction from normalized little-endian `u32` limbs, bit-exact identical
/// to `joint_dfs::biguint_top60`.
#[inline]
fn limbs_top60(digits: &[u32]) -> (f64, i32) {
    let bits = limbs_bit_len(digits);
    if bits == 0 {
        return (0.0, 0);
    }
    if bits <= 60 {
        let val = if digits.len() == 1 {
            u64::from(digits[0])
        } else {
            u64::from(digits[0]) | (u64::from(digits[1]) << 32)
        };
        return (val as f64, 0);
    }
    let shift = bits - 60;
    (limbs_shr_to_u64(digits, shift) as f64, shift as i32)
}

/// Stack-only positive limb ratio to `f64`, bit-exact identical to `fast_positive_ratio_float`.
#[inline]
fn limbs_ratio_f64(num: &[u32], den: &[u32]) -> f64 {
    let (mn, sn) = limbs_top60(num);
    let (md, sd) = limbs_top60(den);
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

/// Stack-only positive limb ratio to `f64`, bit-exact identical to `econ_rules::biguint_ratio_f64`.
#[inline]
fn limbs_biguint_ratio_f64(n_limbs: &[u32], d_limbs: &[u32]) -> f64 {
    let n_bits = limbs_bit_len(n_limbs) as i64;
    let d_bits = limbs_bit_len(d_limbs) as i64;
    if n_bits == 0 || d_bits == 0 {
        return 0.0;
    }
    let exp = n_bits - d_bits;
    if exp > 1020 {
        return f64::INFINITY;
    }
    if exp < -1070 {
        return 0.0;
    }
    const KEEP_BITS: i64 = 64;
    let n_shift = (n_bits - KEEP_BITS).max(0) as usize;
    let d_shift = (d_bits - KEEP_BITS).max(0) as usize;
    let n_val = limbs_shr_to_u64(n_limbs, n_shift) as f64;
    let d_val = limbs_shr_to_u64(d_limbs, d_shift) as f64;
    if d_val == 0.0 {
        return 0.0;
    }
    let shift_diff = (n_shift as i32) - (d_shift as i32);
    (n_val / d_val) * 2.0_f64.powi(shift_diff)
}

/// Multiplies two normalized (no trailing zeros) little-endian `u32` slices into `dst`,
/// returning the normalized limb count. Caller must guarantee `dst.len() >= a.len() + b.len()`.
#[inline]
fn mul_u32_limbs(a: &[u32], b: &[u32], dst: &mut [u32]) -> usize {
    if a.is_empty() || b.is_empty() {
        return 0;
    }
    if b.len() == 1 && b[0] == 1 {
        dst[..a.len()].copy_from_slice(a);
        return a.len();
    }
    if a.len() == 1 && a[0] == 1 {
        dst[..b.len()].copy_from_slice(b);
        return b.len();
    }
    let out_len = a.len() + b.len();
    dst[..out_len].fill(0);
    for (i, &ai) in a.iter().enumerate() {
        let ai64 = u64::from(ai);
        if ai64 == 0 {
            continue;
        }
        let mut carry = 0u64;
        for (j, &bj) in b.iter().enumerate() {
            let prod = ai64 * u64::from(bj) + u64::from(dst[i + j]) + carry;
            dst[i + j] = prod as u32;
            carry = prod >> 32;
        }
        dst[i + b.len()] = carry as u32;
    }
    let mut len = out_len;
    while len > 0 && dst[len - 1] == 0 {
        len -= 1;
    }
    len
}

#[derive(Clone, Copy)]
struct PackedMark {
    num: WordRange,
    den: WordRange,
}

const SLOT_FLAG_BASE_DISABLED: u8 = 1 << 0;
const SLOT_FLAG_STANDBY: u8 = 1 << 1;
const SLOT_FLAG_BLOCKED: u8 = 1 << 2;

const STACK_LIMB_CAP: usize = 32;

/// Compiles a single `JointEdge` for `slot_usize` into `bigint_words`, using stack limb math
/// (fallback to `BigUint` only when product limbs > `STACK_LIMB_CAP`). Shared by full build and
/// `P5` `rebuild_next_block_from_prev` so both paths are 100% bit-exact identical.
#[allow(clippy::too_many_arguments)]
#[inline]
fn compile_joint_edge_for_slot(
    from: u32,
    to: u32,
    pool: u32,
    is_protocol: bool,
    active_quote: Option<(U256, U256)>,
    marks_by_tid: &[Option<PackedMark>],
    mark_words: &[u32],
    bigint_words: &mut Vec<u32>,
    vn_tmp: &mut [u32; STACK_LIMB_CAP],
    vn_buf: &mut [u32; STACK_LIMB_CAP],
    vd_tmp: &mut [u32; STACK_LIMB_CAP],
    vd_buf: &mut [u32; STACK_LIMB_CAP],
) -> (JointEdge, usize) {
    if let Some((amt_in, amt_out)) = active_quote {
        let (rn_buf, rn_len) = u256_to_le_u32_limbs(amt_out);
        let (rd_buf, rd_len) = u256_to_le_u32_limbs(amt_in);
        let rn_slice = &rn_buf[..rn_len];
        let rd_slice = &rd_buf[..rd_len];

        let qf_raw = u256_ratio_f64(amt_out, amt_in);
        let qf = if qf_raw.is_finite() && qf_raw > 0.0 {
            qf_raw
        } else {
            f64::NAN
        };

        let o0 = bigint_words.len() as u32;
        bigint_words.extend_from_slice(rn_slice);
        let o1 = bigint_words.len() as u32;
        bigint_words.extend_from_slice(rd_slice);
        let o2 = bigint_words.len() as u32;

        let (o3, o4, vf_raw) = match (marks_by_tid[from as usize], marks_by_tid[to as usize]) {
            (Some(m_in), Some(m_out)) => {
                let m_out_num = &mark_words[m_out.num.start as usize..m_out.num.end as usize];
                let m_out_den = &mark_words[m_out.den.start as usize..m_out.den.end as usize];
                let m_in_num = &mark_words[m_in.num.start as usize..m_in.num.end as usize];
                let m_in_den = &mark_words[m_in.den.start as usize..m_in.den.end as usize];

                let vn_bound = rn_len + m_out_num.len() + m_in_den.len();
                let vd_bound = rd_len + m_out_den.len() + m_in_num.len();
                if vn_bound <= STACK_LIMB_CAP && vd_bound <= STACK_LIMB_CAP {
                    let t1 = mul_u32_limbs(rn_slice, m_out_num, vn_tmp);
                    let vn_len = mul_u32_limbs(&vn_tmp[..t1], m_in_den, vn_buf);
                    let t2 = mul_u32_limbs(rd_slice, m_out_den, vd_tmp);
                    let vd_len = mul_u32_limbs(&vd_tmp[..t2], m_in_num, vd_buf);
                    let vn_slice = &vn_buf[..vn_len];
                    let vd_slice = &vd_buf[..vd_len];
                    let vf = limbs_ratio_f64(vn_slice, vd_slice);
                    bigint_words.extend_from_slice(vn_slice);
                    let o3 = bigint_words.len() as u32;
                    bigint_words.extend_from_slice(vd_slice);
                    let o4 = bigint_words.len() as u32;
                    (
                        o3,
                        o4,
                        if vf.is_finite() && vf > 0.0 {
                            vf
                        } else {
                            f64::NAN
                        },
                    )
                } else {
                    let rn_big = BigUint::from_slice(rn_slice);
                    let rd_big = BigUint::from_slice(rd_slice);
                    let vn =
                        rn_big * BigUint::from_slice(m_out_num) * BigUint::from_slice(m_in_den);
                    let vd =
                        rd_big * BigUint::from_slice(m_out_den) * BigUint::from_slice(m_in_num);
                    let vf = fast_positive_ratio_float(&vn, &vd);
                    bigint_words.extend(vn.iter_u32_digits());
                    let o3 = bigint_words.len() as u32;
                    bigint_words.extend(vd.iter_u32_digits());
                    let o4 = bigint_words.len() as u32;
                    (
                        o3,
                        o4,
                        if vf.is_finite() && vf > 0.0 {
                            vf
                        } else {
                            f64::NAN
                        },
                    )
                }
            }
            _ => (o2, o2, f64::NAN),
        };

        let rate_n = WordRange { start: o0, end: o1 };
        let rate_d = WordRange { start: o1, end: o2 };
        let val_n = WordRange { start: o2, end: o3 };
        let val_d = WordRange { start: o3, end: o4 };
        let has_val = val_n.is_nonzero(bigint_words) && val_d.is_nonzero(bigint_words);
        let vf = if has_val { vf_raw } else { 1.0 };
        let added_words = (o4 - o0) as usize;
        (
            JointEdge {
                from,
                to,
                pool,
                has_value: true,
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
            },
            added_words,
        )
    } else {
        let pos = bigint_words.len() as u32;
        let empty = WordRange {
            start: pos,
            end: pos,
        };
        (
            JointEdge {
                from,
                to,
                pool,
                has_value: false,
                has_val: false,
                is_protocol,
                rate_n: empty,
                rate_d: empty,
                val_n: empty,
                val_d: empty,
                val_float: 1.0,
                val_exact_only: false,
                quote_float: 0.0,
                quote_exact_only: true,
            },
            0,
        )
    }
}

#[inline]
fn joint_edge_word_len(e: &JointEdge) -> usize {
    (e.rate_n.end - e.rate_n.start) as usize
        + (e.rate_d.end - e.rate_d.start) as usize
        + (e.val_n.end - e.val_n.start) as usize
        + (e.val_d.end - e.val_d.start) as usize
}

fn compact_joint_bigint_words(edges: &mut [JointEdge], words: &mut Vec<u32>) -> usize {
    let mut compacted = Vec::with_capacity(words.len() / 2 + 1024);
    for e in edges.iter_mut() {
        if !e.has_value {
            let pos = compacted.len() as u32;
            let empty = WordRange {
                start: pos,
                end: pos,
            };
            e.rate_n = empty;
            e.rate_d = empty;
            e.val_n = empty;
            e.val_d = empty;
            continue;
        }
        let copy_range = |r: WordRange, src: &[u32], dst: &mut Vec<u32>| -> WordRange {
            let start = dst.len() as u32;
            if r.start < r.end {
                dst.extend_from_slice(&src[r.start as usize..r.end as usize]);
            }
            let end = dst.len() as u32;
            WordRange { start, end }
        };
        e.rate_n = copy_range(e.rate_n, words, &mut compacted);
        e.rate_d = copy_range(e.rate_d, words, &mut compacted);
        e.val_n = copy_range(e.val_n, words, &mut compacted);
        e.val_d = copy_range(e.val_d, words, &mut compacted);
    }
    let live = compacted.len();
    *words = compacted;
    live
}

fn rank_hub_ids_from_edges(
    compiled: &CompiledStaticGraph,
    edges: &[JointEdge],
    initial_hub_tokens: &[Address],
) -> Vec<u32> {
    let mut hub_ids: Vec<u32> = Vec::with_capacity(48);
    let mut hub_seen: FxHashSet<u32> = FxHashSet::default();
    for addr in initial_hub_tokens {
        if let Some(&tid) = compiled.token_addr_to_id.get(addr) {
            if hub_seen.insert(tid) {
                hub_ids.push(tid);
            }
        }
    }
    if hub_ids.len() >= 48 {
        return hub_ids;
    }
    let core_alive = &compiled.two_pool_core;
    let mut live_token_pool_pairs: Vec<u64> = Vec::with_capacity(edges.len());
    for (slot_usize, e) in edges.iter().enumerate() {
        if e.has_value && core_alive[slot_usize] {
            let p64 = u64::from(e.pool);
            live_token_pool_pairs.push((u64::from(e.from) << 32) | p64);
            live_token_pool_pairs.push((u64::from(e.to) << 32) | p64);
        }
    }
    live_token_pool_pairs.sort_unstable();
    live_token_pool_pairs.dedup();
    let mut ranked_hubs: Vec<(usize, u32)> = Vec::new();
    let n = live_token_pool_pairs.len();
    let mut i = 0usize;
    while i < n {
        let tid = (live_token_pool_pairs[i] >> 32) as u32;
        let start = i;
        i += 1;
        while i < n && ((live_token_pool_pairs[i] >> 32) as u32) == tid {
            i += 1;
        }
        let deg = i - start;
        if deg >= 2 {
            ranked_hubs.push((deg, tid));
        }
    }
    ranked_hubs.sort_unstable_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    for (_, tid) in ranked_hubs {
        if hub_ids.len() >= 48 {
            break;
        }
        if hub_seen.insert(tid) {
            hub_ids.push(tid);
        }
    }
    hub_ids
}

struct CompiledBuildPayload {
    slot_raw_quote_idx: Vec<u32>,
    slot_raw_quote_vals: Vec<(U256, U256)>,
    slot_flags: Vec<u8>,
    extra_unmapped_base_quotes: HashMap<String, (U256, U256)>,
    eager_base_quotes: Option<HashMap<String, (U256, U256)>>,
    prev_quotes_snapshot: Option<ShardedQuoteMap>,
    base_marks: BTreeMap<Address, TokenMarkRate>,
    base_disabled_edge_ids: Arc<BTreeSet<String>>,
    standby_edge_ids: Arc<BTreeSet<String>>,
    public_quote_edge_ids: Arc<BTreeSet<String>>,
    hop_tokens_per_step: usize,
    allow_protocol_repeats: bool,
    initial_hub_tokens: Vec<Address>,
}

/// Specification of a single edge loaded into [`UnifiedEnumTable`].
#[derive(Debug, Clone, PartialEq)]
pub struct UnifiedEdgeSpec {
    pub edge_id: String,
    pub pool_address: Address,
    pub instance_key: String,
    pub token_in: Address,
    pub token_out: Address,
    pub state_resource_key: String,
    pub resources: Vec<String>,
    pub conflict_resources: Vec<String>,
    pub is_protocol: bool,
    pub is_standby: bool,
    pub conversion: bool,
    pub leaves_standing_position: bool,
    pub depth_score: Option<f64>,
}

/// Input bundle used to construct a [`UnifiedEnumTable`].
#[derive(Debug, Clone)]
pub struct UnifiedTableBuildInput {
    pub static_topology: Option<Arc<StaticTopology>>,
    pub edges: Vec<UnifiedEdgeSpec>,
    pub base_quotes: HashMap<String, (U256, U256)>,
    pub token_marks: BTreeMap<Address, TokenMarkRate>,
    pub base_disabled_edge_ids: BTreeSet<String>,
    /// ONLY genuinely dormant PropAMM edges (R-13). Healthy base public pools MUST NEVER be placed here.
    pub standby_edge_ids: BTreeSet<String>,
    /// Public quote edge IDs eligible for transient bidirectional `extraMarks` derivation.
    pub public_quote_edge_ids: BTreeSet<String>,
    pub weth_address: Address,
    /// `0` = lossless all-edges (default for unified engine).
    pub hop_tokens_per_step: usize,
    pub allow_protocol_repeats: bool,
    pub initial_hub_tokens: Vec<Address>,
}

/// Active/passive overlay inputs for a single State-Stream / Backrun frame.
#[derive(Debug, Clone, Default)]
pub struct FrameOverlayInput {
    pub active_quotes: Vec<EdgeQuote>,
    pub passive_quotes: Vec<EdgeQuote>,
    pub withdrawn_edge_ids: BTreeSet<String>,
    pub suppressed_ever_priced_diff_edge_ids: BTreeSet<String>,
    pub self_heal_disabled_edge_ids: BTreeSet<String>,
    pub raw_disabled_edge_ids: BTreeSet<String>,
    pub include_execution_resources: bool,
}

/// An overlay edge admitted into [`FrameOverlayLayer`] carrying exact `0 wei` quote amounts.
#[derive(Debug, Clone, PartialEq)]
pub struct AdmittedOverlayEdge {
    pub slot: u32,
    pub edge_id: String,
    pub role_mask: u8,
    pub amount_in: U256,
    pub amount_out: U256,
    pub val_num: BigUint,
    pub val_den: BigUint,
    pub val_float: f64,
    pub quote_float: f64,
    pub improved: bool,
}

/// Zero-String pre-resolved `u32` slot quote `(slot, amount_in, amount_out)` (`C12.3C-1` `P4`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SlotQuote {
    pub slot: u32,
    pub amount_in: U256,
    pub amount_out: U256,
}

impl SlotQuote {
    #[inline]
    pub const fn new(slot: u32, amount_in: U256, amount_out: U256) -> Self {
        Self {
            slot,
            amount_in,
            amount_out,
        }
    }

    #[inline]
    pub fn is_positive(&self) -> bool {
        !self.amount_in.is_zero() && !self.amount_out.is_zero()
    }
}

/// Zero-String active/passive overlay inputs for [`UnifiedEnumTable::build_frame_overlay_from_slots`]
/// (`C12.3C-1` `P4`), avoiding per-frame `String` hashing/cloning and `BigUint` heap allocations.
#[derive(Debug, Clone, Default)]
pub struct FrameSlotOverlayInput {
    pub active_quotes: Vec<SlotQuote>,
    pub passive_quotes: Vec<SlotQuote>,
    pub withdrawn_slots: Vec<u32>,
    pub suppressed_ever_priced_diff_slots: Vec<u32>,
    pub self_heal_disabled_slots: Vec<u32>,
    pub raw_disabled_slots: Vec<u32>,
    pub include_execution_resources: bool,
}

impl FrameSlotOverlayInput {
    /// Helper converting a legacy string-keyed [`FrameOverlayInput`] to pre-resolved `u32` slots
    /// against `table` (preserves every mapped edge slot; unknown edge IDs are skipped just like
    /// `DroppedNoSlot`).
    pub fn from_frame_overlay_input(table: &UnifiedEnumTable, input: &FrameOverlayInput) -> Self {
        let mut active_quotes = Vec::with_capacity(input.active_quotes.len());
        for q in &input.active_quotes {
            if let Some(slot) = table.edge_slot(&q.edge_id) {
                active_quotes.push(SlotQuote::new(slot, q.amount_in, q.amount_out));
            }
        }
        let mut passive_quotes = Vec::with_capacity(input.passive_quotes.len());
        for q in &input.passive_quotes {
            if let Some(slot) = table.edge_slot(&q.edge_id) {
                passive_quotes.push(SlotQuote::new(slot, q.amount_in, q.amount_out));
            }
        }
        let map_set = |set: &BTreeSet<String>| -> Vec<u32> {
            set.iter().filter_map(|eid| table.edge_slot(eid)).collect()
        };
        Self {
            active_quotes,
            passive_quotes,
            withdrawn_slots: map_set(&input.withdrawn_edge_ids),
            suppressed_ever_priced_diff_slots: map_set(&input.suppressed_ever_priced_diff_edge_ids),
            self_heal_disabled_slots: map_set(&input.self_heal_disabled_edge_ids),
            raw_disabled_slots: map_set(&input.raw_disabled_edge_ids),
            include_execution_resources: input.include_execution_resources,
        }
    }
}

/// Admitted `u32`-slot overlay edge stored compactly inside [`FrameSlotOverlayLayer`] (`C12.3C-1` `P4`).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct AdmittedSlotOverlayEdge {
    pub slot: u32,
    pub role_mask: u8,
    pub amount_in: U256,
    pub amount_out: U256,
    pub val_float: f64,
    pub quote_float: f64,
    pub improved: bool,
    pub has_val: bool,
    /// Offset range `(start, end)` inside `FrameSlotOverlayLayer::bigint_words` for `val_num`.
    pub val_num_range: (u32, u32),
    /// Offset range `(start, end)` inside `FrameSlotOverlayLayer::bigint_words` for `val_den`.
    pub val_den_range: (u32, u32),
}

/// Zero-serde `u32`-slot overlay layer produced by [`UnifiedEnumTable::build_frame_overlay_from_slots`]
/// (`C12.3C-1` `P4`). Carries pre-packed flat slices ready to pass directly into
/// [`crate::UnifiedEnumKernel::enumerate_fast_slots`] with ZERO `String` allocations and ZERO
/// per-edge `BigUint` heap allocations!
#[derive(Debug, Clone)]
pub struct FrameSlotOverlayLayer {
    pub base_revision: u64,
    pub admitted_edges: Vec<AdmittedSlotOverlayEdge>,
    pub disabled_slots: Vec<u32>,
    pub effective_disabled_slots: Vec<u32>,
    pub has_passive: bool,
    pub(crate) indices: Vec<u32>,
    pub(crate) has_value: Vec<u8>,
    pub(crate) val_float: Vec<f64>,
    pub(crate) quote_float: Vec<f64>,
    pub(crate) role_mask: Vec<u8>,
    pub(crate) bigint_words: Vec<u32>,
    pub(crate) bigint_offsets: Vec<u32>,
}

impl FrameSlotOverlayLayer {
    /// Returns the `val_num` little-endian `u32` limb slice for an admitted slot edge.
    #[inline]
    pub fn val_num_limbs(&self, edge: &AdmittedSlotOverlayEdge) -> &[u32] {
        &self.bigint_words[edge.val_num_range.0 as usize..edge.val_num_range.1 as usize]
    }

    /// Returns the `val_den` little-endian `u32` limb slice for an admitted slot edge.
    #[inline]
    pub fn val_den_limbs(&self, edge: &AdmittedSlotOverlayEdge) -> &[u32] {
        &self.bigint_words[edge.val_den_range.0 as usize..edge.val_den_range.1 as usize]
    }
}

/// Explicit delta input for [`UnifiedEnumTable::rebuild_next_block_from_prev_delta`] (`C12.3C-1` `P5`).
#[derive(Debug, Clone)]
pub struct UnifiedTableBlockDeltaInput {
    /// Updated or newly added base quotes `(edge_id, (amount_in, amount_out))`.
    pub changed_quotes: Vec<(String, (U256, U256))>,
    /// Edge IDs whose base quote was removed.
    pub removed_edge_ids: Vec<String>,
    /// Complete `base_disabled_edge_ids` set for the next block.
    pub next_base_disabled_edge_ids: BTreeSet<String>,
    /// Extra per-block standby edge IDs (merged with `compiled.static_standby_edge_ids()`).
    pub next_standby_edge_ids: BTreeSet<String>,
    /// Complete `token_marks` map for the next block.
    pub next_token_marks: BTreeMap<Address, TokenMarkRate>,
    pub allow_protocol_repeats: bool,
    pub initial_hub_tokens: Vec<Address>,
}

/// Per-block dynamic inputs paired with a startup-once `Arc<CompiledStaticGraph>` to construct
/// a fresh per-block [`UnifiedEnumTable`] via [`UnifiedEnumTable::build_with_compiled_static`].
#[derive(Debug, Clone)]
pub struct UnifiedTableDynamicInput {
    pub base_quotes: HashMap<String, (U256, U256)>,
    pub token_marks: BTreeMap<Address, TokenMarkRate>,
    pub base_disabled_edge_ids: BTreeSet<String>,
    /// Extra per-block standby edge IDs (unioned with `compiled.static_standby_edge_ids()`).
    /// Healthy base public pools MUST NEVER be placed here (R-13).
    pub standby_edge_ids: BTreeSet<String>,
    /// Public quote edge IDs eligible for transient bidirectional `extraMarks` derivation.
    /// When `None`, reuses `compiled.static_public_quote_edge_ids()` zero-copy via `Arc::clone`.
    pub public_quote_edge_ids: Option<BTreeSet<String>>,
    /// `0` = lossless all-edges (default for unified engine).
    pub hop_tokens_per_step: usize,
    pub allow_protocol_repeats: bool,
    pub initial_hub_tokens: Vec<Address>,
}

/// Startup-once immutable compiled static graph derived solely from `StaticTopology` /
/// [`UnifiedEdgeSpec`]s and `weth_address` (`Stage U3-1` Item #2).
///
/// Cross-block and reorg invariant: holds zero per-block quotes, token marks, or closure state.
/// Shared zero-copy via `Arc<CompiledStaticGraph>` across block cutovers and same-height reorgs,
/// while every block still performs a full, pure rebuild of its per-block `FrozenClosureTable`.
pub struct CompiledStaticGraph {
    static_topology: Option<Arc<StaticTopology>>,
    weth_address: Address,
    topology_index: EdgeTopologyIndex,
    edge_id_to_slot: FxHashMap<String, u32>,
    slot_to_edge_id: Vec<String>,
    edge_specs: Vec<UnifiedEdgeSpec>,
    token_addrs: Vec<Address>,
    token_names: Arc<Vec<String>>,
    token_addr_to_id: FxHashMap<Address, u32>,
    pool_key_to_id: FxHashMap<String, u32>,
    pools_len: usize,
    from_vec: Vec<u32>,
    to_vec: Vec<u32>,
    pool_vec: Vec<u32>,
    is_protocol_vec: Vec<u8>,
    extra_offsets: Vec<u32>,
    extra_pools: Vec<u32>,
    extra_resources: Arc<Vec<Vec<u32>>>,
    extra_non_empty_slots: usize,
    slot_active: Arc<Vec<bool>>,
    slot_order: Arc<Vec<u64>>,
    two_pool_core: Arc<Vec<bool>>,
    all_out: Arc<Vec<Vec<u32>>>,
    all_in: Arc<Vec<Vec<u32>>>,
    token_in_protocol_count: Arc<Vec<u32>>,
    static_standby_edge_ids: Arc<BTreeSet<String>>,
    /// Compact slot-indexed mask of statically blocked slots (`spec.is_standby || !spec.conversion
    /// || static_standby_edge_ids.contains(&spec.edge_id)`), cloned in O(E/8) memcpy per block.
    static_blocked_slot: Vec<bool>,
    /// Startup-once `u32`-slot conversion & static-standby flags (`C12.3C-1` `P4`).
    slot_conversion: Vec<bool>,
    slot_is_static_standby: Vec<bool>,
    /// Startup-once interned physical/execution resource CSRs mirroring `EdgeTopologyIndex`
    /// (`C12.3C-1` `P4` zero-String slot overlay expansion & passive conflict filtering).
    res_is_exec_only: Vec<bool>,
    slot_inst_res_id: Vec<u32>,
    slot_res_offsets: Vec<u32>,
    slot_res_ids: Vec<u32>,
    res_to_slots_offsets: Vec<u32>,
    res_to_slots: Vec<u32>,
    /// Startup-once `ShardedQuoteMap` shard -> slot CSR (`4096` shards) enabling O(dirty shards)
    /// `P5` `rebuild_next_block_from_prev` quote diffing via `shard_ptr_eq`.
    shard_to_slots_offsets: Vec<u32>,
    shard_to_slots: Vec<u32>,
    /// Lazily built on first request (`from_block_snapshot` / `public_quote_edge_ids: None`) so
    /// cold `UnifiedEnumTable::build` callers providing custom `public_quote_edge_ids` pay zero
    /// time/memory for an unused 178k-entry `BTreeSet<String>`.
    static_public_quote_edge_ids: OnceLock<Arc<BTreeSet<String>>>,
}

impl CompiledStaticGraph {
    /// Compiles startup-once immutable static topology structures from an `Arc<StaticTopology>`.
    pub fn from_static_topology(
        static_topology: Arc<StaticTopology>,
        weth_address: Address,
    ) -> Result<Arc<Self>, String> {
        let mut edges = Vec::with_capacity(static_topology.edges.len());
        for rec in &static_topology.edges {
            let mut resources = vec![rec.state_resource_key.clone()];
            if !resources.contains(&rec.instance_key) {
                resources.push(rec.instance_key.clone());
            }
            // Only add raw pool_address for standalone pools (never singleton managers like
            // UniV4 PoolManager or Balancer Vault where instance_key carries `:poolId`).
            if !rec.instance_key.contains(':') {
                let pool_hex = format!("{:#x}", rec.pool_address);
                if !resources.contains(&pool_hex) {
                    resources.push(pool_hex);
                }
            }
            let mut conflict_resources = rec.conflict_resources.clone();
            if !conflict_resources.contains(&rec.instance_key) {
                conflict_resources.push(rec.instance_key.clone());
            }
            edges.push(UnifiedEdgeSpec {
                edge_id: rec.edge_id.clone(),
                pool_address: rec.pool_address,
                instance_key: rec.instance_key.clone(),
                token_in: rec.token_in,
                token_out: rec.token_out,
                state_resource_key: rec.state_resource_key.clone(),
                resources,
                conflict_resources,
                is_protocol: rec.is_protocol,
                is_standby: rec.is_standby,
                conversion: rec.conversion,
                leaves_standing_position: rec.leaves_standing_position,
                depth_score: None,
            });
        }
        let extra_standby = static_topology.standby_edge_ids.clone();
        Self::build_internal(Some(static_topology), edges, weth_address, extra_standby)
    }

    /// Compiles startup-once immutable static topology structures from explicit [`UnifiedEdgeSpec`]s.
    pub fn build(
        static_topology: Option<Arc<StaticTopology>>,
        edges: Vec<UnifiedEdgeSpec>,
        weth_address: Address,
    ) -> Result<Arc<Self>, String> {
        Self::build_internal(static_topology, edges, weth_address, BTreeSet::new())
    }

    fn build_internal(
        static_topology: Option<Arc<StaticTopology>>,
        edges: Vec<UnifiedEdgeSpec>,
        weth_address: Address,
        mut static_standby_edge_ids: BTreeSet<String>,
    ) -> Result<Arc<Self>, String> {
        let edge_count = edges.len();
        let mut topology_index = EdgeTopologyIndex::new();
        let mut edge_id_to_slot: FxHashMap<String, u32> =
            FxHashMap::with_capacity_and_hasher(edge_count, Default::default());
        let mut slot_to_edge_id: Vec<String> = Vec::with_capacity(edge_count);
        let mut token_addrs: Vec<Address> = Vec::new();
        let mut token_names: Vec<String> = Vec::new();
        let mut token_addr_to_id: FxHashMap<Address, u32> = FxHashMap::default();
        let mut pool_key_to_id: FxHashMap<String, u32> = FxHashMap::default();

        let intern_token = |addr: Address,
                            addrs: &mut Vec<Address>,
                            names: &mut Vec<String>,
                            map: &mut FxHashMap<Address, u32>|
         -> u32 {
            if let Some(&id) = map.get(&addr) {
                return id;
            }
            let id = addrs.len() as u32;
            addrs.push(addr);
            names.push(format!("{addr:#x}"));
            map.insert(addr, id);
            id
        };

        let intern_pool = |key: &str, map: &mut FxHashMap<String, u32>| -> u32 {
            if let Some(&id) = map.get(key) {
                return id;
            }
            let id = map.len() as u32;
            map.insert(key.to_string(), id);
            id
        };

        // Ensure WETH is always interned at token ID 0.
        let _ = intern_token(
            weth_address,
            &mut token_addrs,
            &mut token_names,
            &mut token_addr_to_id,
        );

        let mut from_vec: Vec<u32> = Vec::with_capacity(edge_count);
        let mut to_vec: Vec<u32> = Vec::with_capacity(edge_count);
        let mut pool_vec: Vec<u32> = Vec::with_capacity(edge_count);
        let mut is_protocol_vec: Vec<u8> = Vec::with_capacity(edge_count);
        let mut extra_offsets: Vec<u32> = Vec::with_capacity(edge_count + 1);
        let mut extra_pools: Vec<u32> = Vec::new();
        let mut any_extra = false;

        // Pass 1: Intern topology, slots, tokens, and physical/conflict pool IDs.
        for (slot_usize, spec) in edges.iter().enumerate() {
            let slot = slot_usize as u32;
            edge_id_to_slot.insert(spec.edge_id.clone(), slot);
            slot_to_edge_id.push(spec.edge_id.clone());
            if spec.is_standby {
                static_standby_edge_ids.insert(spec.edge_id.clone());
            }

            topology_index.insert(EdgeTopologyRecord {
                edge_id: spec.edge_id.clone(),
                instance_key: spec.instance_key.clone(),
                token_in: spec.token_in,
                token_out: spec.token_out,
                resources: spec.resources.clone(),
                conflict_resources: spec.conflict_resources.clone(),
                depth_score: spec.depth_score,
                leaves_standing_position: spec.leaves_standing_position,
                conversion: spec.conversion,
            });

            let f_id = intern_token(
                spec.token_in,
                &mut token_addrs,
                &mut token_names,
                &mut token_addr_to_id,
            );
            let t_id = intern_token(
                spec.token_out,
                &mut token_addrs,
                &mut token_names,
                &mut token_addr_to_id,
            );
            let p_id = intern_pool(&spec.instance_key, &mut pool_key_to_id);

            extra_offsets.push(extra_pools.len() as u32);
            for cr in &spec.conflict_resources {
                if cr != &spec.instance_key {
                    let cr_id = intern_pool(cr, &mut pool_key_to_id);
                    if cr_id != p_id {
                        extra_pools.push(cr_id);
                        any_extra = true;
                    }
                }
            }

            from_vec.push(f_id);
            to_vec.push(t_id);
            pool_vec.push(p_id);
            is_protocol_vec.push(u8::from(spec.is_protocol));
        }
        extra_offsets.push(extra_pools.len() as u32);

        let tokens_len = token_addrs.len();
        let pools_len = pool_key_to_id.len().max(1);
        let (extra_resources, extra_non_empty_slots) = parse_extra_resources(
            edge_count,
            &pool_vec,
            any_extra.then_some(extra_offsets.as_slice()),
            any_extra.then_some(extra_pools.as_slice()),
            pools_len,
        )?;

        // Pass 1.5 (`P0-04`): Compute lossless fixed-point 2-Pool-Core mask separately WITHOUT
        // dropping edges from `JointSessionState`! The full topology stays live for queries with
        // `allow_repeated_pools == true`, while `!allow_repeated_pools` applies `two_pool_core`
        // inside `FrozenClosureTable` so 1-pool dead-end leaves never pollute hub upper bounds.
        let two_pool_core = compute_lossless_two_pool_core(
            &from_vec,
            &to_vec,
            &pool_vec,
            &extra_offsets,
            &extra_pools,
            &edges,
            tokens_len,
        );

        let mut all_out: Vec<Vec<u32>> = vec![Vec::new(); tokens_len];
        let mut all_in: Vec<Vec<u32>> = vec![Vec::new(); tokens_len];
        let mut token_in_protocol_count: Vec<u32> = vec![0u32; tokens_len];
        for slot_usize in 0..edge_count {
            let f = from_vec[slot_usize] as usize;
            let t = to_vec[slot_usize] as usize;
            all_out[f].push(slot_usize as u32);
            all_in[t].push(slot_usize as u32);
            if is_protocol_vec[slot_usize] != 0 {
                token_in_protocol_count[t] += 1;
            }
        }

        let slot_active = vec![true; edge_count];
        let mut slot_order = Vec::with_capacity(edge_count);
        for i in 0..edge_count {
            slot_order.push(((i as u64) + 1) * SLOT_ORDER_STEP);
        }
        let mut static_blocked_slot = Vec::with_capacity(edge_count);
        let mut slot_conversion = Vec::with_capacity(edge_count);
        let mut slot_is_static_standby = Vec::with_capacity(edge_count);
        for spec in &edges {
            let is_sb = spec.is_standby || static_standby_edge_ids.contains(&spec.edge_id);
            slot_conversion.push(spec.conversion);
            slot_is_static_standby.push(is_sb);
            static_blocked_slot.push(is_sb || !spec.conversion);
        }

        // Startup-once interned physical/execution resource CSRs (`C12.3C-1` `P4`) mirroring
        // `EdgeTopologyIndex::insert` & `edges_by_resource` bit-for-bit with zero String hashing on frames!
        let mut res_key_to_id: FxHashMap<&str, u32> =
            FxHashMap::with_capacity_and_hasher(edge_count.saturating_mul(2), Default::default());
        let mut res_is_exec_only: Vec<bool> = Vec::new();
        let mut res_to_slots_vecs: Vec<Vec<u32>> = Vec::new();
        let mut slot_inst_res_id: Vec<u32> = Vec::with_capacity(edge_count);
        let mut slot_res_offsets: Vec<u32> = Vec::with_capacity(edge_count + 1);
        let mut slot_res_ids: Vec<u32> = Vec::with_capacity(edge_count.saturating_mul(2));

        fn intern_res<'a>(
            key: &'a str,
            map: &mut FxHashMap<&'a str, u32>,
            exec_flags: &mut Vec<bool>,
            buckets: &mut Vec<Vec<u32>>,
        ) -> u32 {
            if let Some(&id) = map.get(key) {
                return id;
            }
            let id = exec_flags.len() as u32;
            exec_flags.push(key.starts_with(EXECUTION_RESOURCE_PREFIX));
            buckets.push(Vec::new());
            map.insert(key, id);
            id
        }

        for (slot_usize, spec) in edges.iter().enumerate() {
            let slot = slot_usize as u32;
            let inst_id = intern_res(
                spec.instance_key.as_str(),
                &mut res_key_to_id,
                &mut res_is_exec_only,
                &mut res_to_slots_vecs,
            );
            slot_inst_res_id.push(inst_id);
            res_to_slots_vecs[inst_id as usize].push(slot);

            slot_res_offsets.push(slot_res_ids.len() as u32);
            for r in &spec.resources {
                let r_id = intern_res(
                    r.as_str(),
                    &mut res_key_to_id,
                    &mut res_is_exec_only,
                    &mut res_to_slots_vecs,
                );
                slot_res_ids.push(r_id);
                if r_id != inst_id {
                    res_to_slots_vecs[r_id as usize].push(slot);
                }
            }
        }
        slot_res_offsets.push(slot_res_ids.len() as u32);
        drop(res_key_to_id);

        let total_res_entries: usize = res_to_slots_vecs.iter().map(Vec::len).sum();
        let mut res_to_slots_offsets: Vec<u32> = Vec::with_capacity(res_to_slots_vecs.len() + 1);
        let mut res_to_slots: Vec<u32> = Vec::with_capacity(total_res_entries);
        for slots_vec in res_to_slots_vecs {
            res_to_slots_offsets.push(res_to_slots.len() as u32);
            res_to_slots.extend_from_slice(&slots_vec);
        }
        res_to_slots_offsets.push(res_to_slots.len() as u32);

        // Startup-once `ShardedQuoteMap` shard -> slot CSR (`C12.3C-1` `P5`).
        let mut shard_counts = vec![0u32; QUOTE_SHARD_COUNT];
        for spec in &edges {
            shard_counts[ShardedQuoteMap::shard_index(&spec.edge_id)] += 1;
        }
        let mut shard_to_slots_offsets = vec![0u32; QUOTE_SHARD_COUNT + 1];
        for s in 0..QUOTE_SHARD_COUNT {
            shard_to_slots_offsets[s + 1] = shard_to_slots_offsets[s] + shard_counts[s];
        }
        let mut shard_cursor = shard_to_slots_offsets[..QUOTE_SHARD_COUNT].to_vec();
        let mut shard_to_slots = vec![0u32; edge_count];
        for (slot_usize, spec) in edges.iter().enumerate() {
            let sh = ShardedQuoteMap::shard_index(&spec.edge_id);
            let pos = shard_cursor[sh] as usize;
            shard_to_slots[pos] = slot_usize as u32;
            shard_cursor[sh] += 1;
        }

        Ok(Arc::new(Self {
            static_topology,
            weth_address,
            topology_index,
            edge_id_to_slot,
            slot_to_edge_id,
            edge_specs: edges,
            token_addrs,
            token_names: Arc::new(token_names),
            token_addr_to_id,
            pool_key_to_id,
            pools_len,
            from_vec,
            to_vec,
            pool_vec,
            is_protocol_vec,
            extra_offsets,
            extra_pools,
            extra_resources: Arc::new(extra_resources),
            extra_non_empty_slots,
            slot_active: Arc::new(slot_active),
            slot_order: Arc::new(slot_order),
            two_pool_core: Arc::new(two_pool_core),
            all_out: Arc::new(all_out),
            all_in: Arc::new(all_in),
            token_in_protocol_count: Arc::new(token_in_protocol_count),
            static_standby_edge_ids: Arc::new(static_standby_edge_ids),
            static_blocked_slot,
            slot_conversion,
            slot_is_static_standby,
            res_is_exec_only,
            slot_inst_res_id,
            slot_res_offsets,
            slot_res_ids,
            res_to_slots_offsets,
            res_to_slots,
            shard_to_slots_offsets,
            shard_to_slots,
            static_public_quote_edge_ids: OnceLock::new(),
        }))
    }

    #[inline]
    pub fn static_topology(&self) -> Option<&Arc<StaticTopology>> {
        self.static_topology.as_ref()
    }

    #[inline]
    pub fn weth_address(&self) -> Address {
        self.weth_address
    }

    #[inline]
    pub fn topology_index(&self) -> &EdgeTopologyIndex {
        &self.topology_index
    }

    #[inline]
    pub fn edge_slot(&self, edge_id: &str) -> Option<u32> {
        self.edge_id_to_slot.get(edge_id).copied()
    }

    #[inline]
    pub fn slot_edge_id(&self, slot: u32) -> Option<&str> {
        self.slot_to_edge_id.get(slot as usize).map(String::as_str)
    }

    #[inline]
    pub fn edge_spec(&self, slot: u32) -> Option<&UnifiedEdgeSpec> {
        self.edge_specs.get(slot as usize)
    }

    #[inline]
    pub fn edge_specs(&self) -> &[UnifiedEdgeSpec] {
        &self.edge_specs
    }

    #[inline]
    pub fn token_id(&self, addr: &Address) -> Option<u32> {
        self.token_addr_to_id.get(addr).copied()
    }

    #[inline]
    pub fn token_addr(&self, id: u32) -> Option<Address> {
        self.token_addrs.get(id as usize).copied()
    }

    #[inline]
    pub fn token_addrs(&self) -> &[Address] {
        &self.token_addrs
    }

    #[inline]
    pub fn token_names(&self) -> &[String] {
        &self.token_names
    }

    #[inline]
    pub fn pool_id(&self, instance_key: &str) -> Option<u32> {
        self.pool_key_to_id.get(instance_key).copied()
    }

    #[inline]
    pub fn edge_count(&self) -> usize {
        self.edge_specs.len()
    }

    #[inline]
    pub fn token_count(&self) -> usize {
        self.token_addrs.len()
    }

    #[inline]
    pub fn pool_count(&self) -> usize {
        self.pools_len
    }

    #[inline]
    pub fn from_vec(&self) -> &[u32] {
        &self.from_vec
    }

    #[inline]
    pub fn to_vec(&self) -> &[u32] {
        &self.to_vec
    }

    #[inline]
    pub fn pool_vec(&self) -> &[u32] {
        &self.pool_vec
    }

    #[inline]
    pub fn is_protocol_vec(&self) -> &[u8] {
        &self.is_protocol_vec
    }

    #[inline]
    pub fn extra_offsets(&self) -> &[u32] {
        &self.extra_offsets
    }

    #[inline]
    pub fn extra_pools(&self) -> &[u32] {
        &self.extra_pools
    }

    #[inline]
    pub fn two_pool_core(&self) -> &[bool] {
        &self.two_pool_core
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
    pub fn static_standby_edge_ids(&self) -> &BTreeSet<String> {
        &self.static_standby_edge_ids
    }

    #[inline]
    pub fn static_public_quote_edge_ids(&self) -> &BTreeSet<String> {
        self.static_public_quote_edge_ids_arc()
    }

    #[inline]
    fn static_public_quote_edge_ids_arc(&self) -> &Arc<BTreeSet<String>> {
        self.static_public_quote_edge_ids.get_or_init(|| {
            let mut set = BTreeSet::new();
            for spec in &self.edge_specs {
                if !spec.is_standby {
                    set.insert(spec.edge_id.clone());
                }
            }
            Arc::new(set)
        })
    }
}

/// 1-slot cache enabling automatic zero-copy `Arc<CompiledStaticGraph>` reuse across consecutive
/// `UnifiedEnumTable::from_block_snapshot()` calls on the same `Arc<StaticTopology>` (including
/// same-height reorgs), while immediately releasing any superseded topology on graph refresh.
static LAST_SNAPSHOT_COMPILED_STATIC: OnceLock<Mutex<Option<Arc<CompiledStaticGraph>>>> =
    OnceLock::new();

fn get_or_compile_static_for_topology(
    static_topology: &Arc<StaticTopology>,
    weth_address: Address,
) -> Result<Arc<CompiledStaticGraph>, String> {
    let cell = LAST_SNAPSHOT_COMPILED_STATIC.get_or_init(|| Mutex::new(None));
    {
        let guard = cell.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(cached) = guard.as_ref() {
            if cached.weth_address == weth_address
                && cached
                    .static_topology
                    .as_ref()
                    .is_some_and(|t| Arc::ptr_eq(t, static_topology))
            {
                return Ok(Arc::clone(cached));
            }
        }
    }
    let compiled =
        CompiledStaticGraph::from_static_topology(Arc::clone(static_topology), weth_address)?;
    let mut guard = cell.lock().unwrap_or_else(|e| e.into_inner());
    *guard = Some(Arc::clone(&compiled));
    Ok(compiled)
}

/// Zero-copy incremental overlay layer for a single frame (Active R2 + Passive Self-Heal)
/// over an immutable base [`UnifiedEnumTable`].
pub struct FrameOverlayLayer {
    pub base_revision: u64,
    pub effective_disabled: BTreeSet<String>,
    pub(crate) base_disabled_edge_ids: Arc<BTreeSet<String>>,
    pub(crate) standby_edge_ids: Arc<BTreeSet<String>>,
    pub disabled_slots: Vec<u32>,
    pub extra_marks: BTreeMap<Address, TokenMarkRate>,
    pub admitted_edges: Vec<AdmittedOverlayEdge>,
    pub admitted_by_edge_id: HashMap<String, usize>,
    pub active_quote_map: HashMap<String, (U256, U256)>,
    pub touched_instance_keys: HashSet<String>,
    pub enum_table_facts: Vec<RecordedEnumTableEdgeFact>,
    pub has_passive: bool,
}

impl FrameOverlayLayer {
    /// Returns the admitted overlay edge record for `edge_id`, if admitted.
    #[inline]
    pub fn admitted_edge(&self, edge_id: &str) -> Option<&AdmittedOverlayEdge> {
        let &idx = self.admitted_by_edge_id.get(edge_id)?;
        self.admitted_edges.get(idx)
    }

    /// Returns true if `edge_id` is blocked by `effective_disabled` or immutable
    /// `base_disabled_edge_ids ∪ standby_edge_ids` and NOT positively admitted.
    #[inline]
    pub fn is_blocked(&self, edge_id: &str) -> bool {
        if self.admitted_by_edge_id.contains_key(edge_id) {
            return false;
        }
        self.effective_disabled.contains(edge_id)
            || self.base_disabled_edge_ids.contains(edge_id)
            || self.standby_edge_ids.contains(edge_id)
    }
}

/// Unified lossless enumeration table shared by BlockScan, State-Stream, and Backrun.
///
/// Holds:
/// - Startup-once immutable `Arc<CompiledStaticGraph>` (R-28 + `Stage U3-1` Item #2);
/// - Per-block `JointDfsSessionHandle` backed by shared immutable static adjacency/core slices;
/// - SINGLE authoritative lock-free `Arc<ArcSwap<Option<Arc<EffectiveClosureState>>>>` shared
///   directly with `JointSessionState` (`P0-06`) — zero dual-cache split, updated atomically in
///   ~100 ns on `BULK_POOL` under `session.read()` (R-22);
/// - Optional 2-Pool-Core mask applied ONLY when `!query.allow_repeated_pools` (`P0-04`).
pub struct UnifiedEnumTable {
    base_revision: u64,
    compiled: Arc<CompiledStaticGraph>,
    /// Compact `u32`-slot indexed raw base quotes (`u32::MAX` if absent), avoiding 95k-entry
    /// `HashMap<String, (U256, U256)>` cloning on block cutovers (`C12.3C-1` `P4`/`P5`).
    slot_raw_quote_idx: Vec<u32>,
    slot_raw_quote_vals: Vec<(U256, U256)>,
    /// Rare fallback for any `base_quotes` entry whose `edge_id` was not in `compiled`.
    extra_unmapped_base_quotes: HashMap<String, (U256, U256)>,
    /// Lazily materialized backward-compatible `&HashMap<String, (U256, U256)>` for `base_quotes()`.
    base_quotes_cache: OnceLock<HashMap<String, (U256, U256)>>,
    /// Compact per-slot bit flags (`SLOT_FLAG_BASE_DISABLED | SLOT_FLAG_STANDBY | SLOT_FLAG_BLOCKED`).
    slot_flags: Vec<u8>,
    /// Pre-packed per-token WETH mark limb ranges for zero-BigUint `P4` slot overlay valuation & `P5` cutover.
    marks_by_tid: Vec<Option<PackedMark>>,
    mark_words: Vec<u32>,
    /// Structural CoW snapshot reference retained when built from `BlockSnapshot` for O(dirty shards) `P5` diffing.
    prev_quotes_snapshot: Option<ShardedQuoteMap>,
    hop_tokens_per_step: usize,
    base_marks: BTreeMap<Address, TokenMarkRate>,
    base_disabled_edge_ids: Arc<BTreeSet<String>>,
    standby_edge_ids: Arc<BTreeSet<String>>,
    public_quote_edge_ids: Arc<BTreeSet<String>>,
    session: Arc<JointDfsSessionHandle>,
    /// Exact same `Arc<ArcSwap<...>>` owned by `JointSessionState` (`P0-06` — ONE authority!).
    effective_state: Arc<ArcSwap<Option<Arc<EffectiveClosureState>>>>,
}

/// Generation-stamped reusable thread-local scratch for zero-allocation `P4` slot overlay construction.
struct SlotOverlayScratch {
    gen: u32,
    explicit_dis: Vec<u32>,
    active_pos: Vec<u32>,
    eff_dis: Vec<u32>,
    seen_packed: Vec<u32>,
    visited_res: Vec<u32>,
    active_inst_res: Vec<u32>,
    active_res: Vec<u32>,
    eff_dis_list: Vec<u32>,
    admitted_passive_idx: Vec<usize>,
    unmarked_tids: Vec<u32>,
    seen_unmarked_tid: Vec<u32>,
}

impl SlotOverlayScratch {
    const fn new() -> Self {
        Self {
            gen: 0,
            explicit_dis: Vec::new(),
            active_pos: Vec::new(),
            eff_dis: Vec::new(),
            seen_packed: Vec::new(),
            visited_res: Vec::new(),
            active_inst_res: Vec::new(),
            active_res: Vec::new(),
            eff_dis_list: Vec::new(),
            admitted_passive_idx: Vec::new(),
            unmarked_tids: Vec::new(),
            seen_unmarked_tid: Vec::new(),
        }
    }

    fn begin(&mut self, edge_count: usize, res_count: usize, token_count: usize) -> u32 {
        self.gen = self.gen.wrapping_add(1);
        if self.gen == 0 {
            self.gen = 1;
            self.explicit_dis.fill(0);
            self.active_pos.fill(0);
            self.eff_dis.fill(0);
            self.seen_packed.fill(0);
            self.visited_res.fill(0);
            self.active_inst_res.fill(0);
            self.active_res.fill(0);
            self.seen_unmarked_tid.fill(0);
        }
        if self.explicit_dis.len() < edge_count {
            self.explicit_dis.resize(edge_count, 0);
            self.active_pos.resize(edge_count, 0);
            self.eff_dis.resize(edge_count, 0);
            self.seen_packed.resize(edge_count, 0);
        }
        if self.visited_res.len() < res_count {
            self.visited_res.resize(res_count, 0);
            self.active_inst_res.resize(res_count, 0);
            self.active_res.resize(res_count, 0);
        }
        if self.seen_unmarked_tid.len() < token_count {
            self.seen_unmarked_tid.resize(token_count, 0);
        }
        self.eff_dis_list.clear();
        self.admitted_passive_idx.clear();
        self.unmarked_tids.clear();
        self.gen
    }
}

thread_local! {
    static SLOT_OVERLAY_SCRATCH: RefCell<SlotOverlayScratch> =
        const { RefCell::new(SlotOverlayScratch::new()) };
}

impl UnifiedEnumTable {
    /// Builds a [`UnifiedEnumTable`] directly from an immutable [`BlockSnapshot`], reusing
    /// both `Arc<StaticTopology>` (R-28) and the startup-once `Arc<CompiledStaticGraph>` zero-copy
    /// while performing a full, pure rebuild of per-block `FrozenClosureTable`.
    pub fn from_block_snapshot(
        snapshot: &BlockSnapshot,
        weth_address: Address,
        allow_protocol_repeats: bool,
    ) -> Result<Self, String> {
        let compiled =
            get_or_compile_static_for_topology(&snapshot.static_topology, weth_address)?;
        Self::from_block_snapshot_with_compiled_static(compiled, snapshot, allow_protocol_repeats)
    }

    /// Builds a [`UnifiedEnumTable`] from a caller-owned startup-once `Arc<CompiledStaticGraph>`
    /// and a per-block [`BlockSnapshot`], performing a full, pure rebuild of `FrozenClosureTable`.
    pub fn from_block_snapshot_with_compiled_static(
        compiled: Arc<CompiledStaticGraph>,
        snapshot: &BlockSnapshot,
        allow_protocol_repeats: bool,
    ) -> Result<Self, String> {
        if let Some(topo) = compiled.static_topology() {
            if !Arc::ptr_eq(topo, &snapshot.static_topology)
                && topo.runtime_input_edge_sha256 != snapshot.static_topology.runtime_input_edge_sha256
            {
                return Err(
                    "CompiledStaticGraph static_topology does not match BlockSnapshot".to_string(),
                );
            }
        } else if compiled.edge_count() != snapshot.static_topology.edges.len() {
            return Err(format!(
                "CompiledStaticGraph edge_count {} does not match BlockSnapshot {}",
                compiled.edge_count(),
                snapshot.static_topology.edges.len()
            ));
        }

        let overlay = &snapshot.quote_overlay;
        let weth_address = compiled.weth_address;
        let edge_count = compiled.edge_specs.len();

        // Build compact slot-indexed flags in O(|disabled|) once instead of 356k BTreeSet lookups.
        let mut slot_flags = vec![0u8; edge_count];
        for s in 0..edge_count {
            let mut f = 0u8;
            if compiled.slot_is_static_standby[s] {
                f |= SLOT_FLAG_STANDBY;
            }
            if compiled.static_blocked_slot[s] {
                f |= SLOT_FLAG_BLOCKED;
            }
            slot_flags[s] = f;
        }
        for eid in &overlay.disabled_edge_ids {
            if let Some(&slot) = compiled.edge_id_to_slot.get(eid) {
                slot_flags[slot as usize] |= SLOT_FLAG_BASE_DISABLED | SLOT_FLAG_BLOCKED;
            }
        }

        // Single pass over `overlay.quotes` with ZERO per-edge `String` cloning (`C12.3C-1` `P5`):
        // stores all raw quotes by `u32` slot; legacy `base_quotes()` materializes lazily on demand!
        let mut slot_raw_quote_idx = vec![u32::MAX; edge_count];
        let mut slot_raw_quote_vals: Vec<(U256, U256)> = Vec::with_capacity(overlay.quotes.len());
        let mut extra_unmapped_base_quotes: HashMap<String, (U256, U256)> = HashMap::new();
        for (eid, entry) in &overlay.quotes {
            let amt_in = entry.amount_in_raw;
            let amt_out = entry.amount_out_raw;
            if let Some(&slot) = compiled.edge_id_to_slot.get(eid) {
                let s = slot as usize;
                let idx = slot_raw_quote_vals.len() as u32;
                slot_raw_quote_vals.push((amt_in, amt_out));
                slot_raw_quote_idx[s] = idx;
            } else {
                extra_unmapped_base_quotes.insert(eid.clone(), (amt_in, amt_out));
            }
        }

        let mut token_marks = BTreeMap::new();
        token_marks.insert(weth_address, TokenMarkRate::one());
        for (&tok, mark) in &overlay.token_to_weth_ratios {
            if mark.is_valid() {
                token_marks.insert(tok, mark.clone());
            }
        }

        let standby_edge_ids = Arc::clone(&compiled.static_standby_edge_ids);
        let public_quote_edge_ids = Arc::clone(compiled.static_public_quote_edge_ids_arc());
        let base_disabled_edge_ids = Arc::new(overlay.disabled_edge_ids.clone());

        Self::build_with_compiled_static_impl(
            compiled,
            CompiledBuildPayload {
                slot_raw_quote_idx,
                slot_raw_quote_vals,
                slot_flags,
                extra_unmapped_base_quotes,
                eager_base_quotes: None,
                prev_quotes_snapshot: Some(overlay.quotes.clone()),
                base_marks: token_marks,
                base_disabled_edge_ids,
                standby_edge_ids,
                public_quote_edge_ids,
                hop_tokens_per_step: 0,
                allow_protocol_repeats,
                initial_hub_tokens: vec![weth_address],
            },
        )
    }

    /// `C12.3C-1` `P5`: Incremental `u32`-slot edge-reuse block cutover from `prev` and a new
    /// [`BlockSnapshot`] sharing the same `StaticTopology` / `CompiledStaticGraph`.
    ///
    /// Reuses unchanged `~98.9%` compiled `JointEdge` & `bigint_words` limb data by `u32` slot
    /// (diffing via `ShardedQuoteMap::shard_ptr_eq` in O(dirty shards) when CoW-backed, or zero-String
    /// exact quote diff otherwise) and recomputes ONLY dirty slots (changed/removed/disabled/re-enabled
    /// quotes + edges incident to changed token marks), followed by a pure stateless
    /// `FrozenClosureTable::build` (ZERO incremental upper-bound drift; 100% bit-identical!).
    pub fn rebuild_next_block_from_prev(
        prev: &Self,
        snapshot: &BlockSnapshot,
        allow_protocol_repeats: bool,
    ) -> Result<Self, String> {
        let compiled = Arc::clone(&prev.compiled);
        if let Some(topo) = compiled.static_topology() {
            if !Arc::ptr_eq(topo, &snapshot.static_topology)
                && topo.runtime_input_edge_sha256 != snapshot.static_topology.runtime_input_edge_sha256
            {
                return Err(
                    "CompiledStaticGraph static_topology does not match BlockSnapshot".to_string(),
                );
            }
        } else if compiled.edge_count() != snapshot.static_topology.edges.len() {
            return Err(format!(
                "CompiledStaticGraph edge_count {} does not match BlockSnapshot {}",
                compiled.edge_count(),
                snapshot.static_topology.edges.len()
            ));
        }

        let overlay = &snapshot.quote_overlay;
        let weth_address = compiled.weth_address;
        let edge_count = compiled.edge_specs.len();

        let mut next_marks = BTreeMap::new();
        next_marks.insert(weth_address, TokenMarkRate::one());
        for (&tok, mark) in &overlay.token_to_weth_ratios {
            if mark.is_valid() {
                next_marks.insert(tok, mark.clone());
            }
        }
        next_marks
            .entry(Address::ZERO)
            .or_insert_with(TokenMarkRate::one);

        let mut slot_raw_quote_idx = prev.slot_raw_quote_idx.clone();
        let mut slot_raw_quote_vals = prev.slot_raw_quote_vals.clone();
        let mut extra_unmapped_base_quotes = prev.extra_unmapped_base_quotes.clone();
        let mut dirty_bits = vec![0u64; (edge_count + 63) >> 6];
        let mut dirty_slots: Vec<u32> = Vec::new();
        let mark_dirty = |slot: u32, bits: &mut [u64], list: &mut Vec<u32>| {
            let s = slot as usize;
            let w = s >> 6;
            let b = 1u64 << (s & 63);
            if (bits[w] & b) == 0 {
                bits[w] |= b;
                list.push(slot);
            }
        };

        // Step 1: Detect exact quote diffs (O(dirty shards) via `shard_ptr_eq` when CoW-backed;
        // zero-String single pass fallback when `next_quotes` was built from scratch).
        if let Some(prev_q) = prev
            .prev_quotes_snapshot
            .as_ref()
            .filter(|pq| pq.shared_shard_count(&overlay.quotes) >= QUOTE_SHARD_COUNT / 2)
        {
            for shard_idx in 0..QUOTE_SHARD_COUNT {
                if prev_q.shard_ptr_eq(&overlay.quotes, shard_idx) {
                    continue;
                }
                let s0 = compiled.shard_to_slots_offsets[shard_idx] as usize;
                let s1 = compiled.shard_to_slots_offsets[shard_idx + 1] as usize;
                for &slot in &compiled.shard_to_slots[s0..s1] {
                    let s = slot as usize;
                    let eid = compiled.slot_to_edge_id[s].as_str();
                    let next_val = overlay
                        .quotes
                        .get(eid)
                        .map(|e| (e.amount_in_raw, e.amount_out_raw));
                    let prev_val = prev.base_quote_by_slot(slot);
                    if next_val != prev_val {
                        match next_val {
                            Some(v) => {
                                let cur_idx = slot_raw_quote_idx[s];
                                if cur_idx != u32::MAX {
                                    slot_raw_quote_vals[cur_idx as usize] = v;
                                } else {
                                    let idx = slot_raw_quote_vals.len() as u32;
                                    slot_raw_quote_vals.push(v);
                                    slot_raw_quote_idx[s] = idx;
                                }
                            }
                            None => {
                                slot_raw_quote_idx[s] = u32::MAX;
                            }
                        }
                        mark_dirty(slot, &mut dirty_bits, &mut dirty_slots);
                    }
                }
            }
            // Keep `extra_unmapped_base_quotes` exact if any unmapped edges existed or were touched.
            if !extra_unmapped_base_quotes.is_empty()
                || overlay
                    .changed_edge_ids
                    .iter()
                    .any(|eid| !compiled.edge_id_to_slot.contains_key(eid))
                || overlay
                    .removed_edge_ids
                    .iter()
                    .any(|eid| !compiled.edge_id_to_slot.contains_key(eid))
            {
                extra_unmapped_base_quotes.clear();
                for (eid, entry) in &overlay.quotes {
                    if !compiled.edge_id_to_slot.contains_key(eid) {
                        extra_unmapped_base_quotes
                            .insert(eid.clone(), (entry.amount_in_raw, entry.amount_out_raw));
                    }
                }
            }
        } else {
            extra_unmapped_base_quotes.clear();
            let mut seen_in_next = vec![0u64; (edge_count + 63) >> 6];
            for (eid, entry) in &overlay.quotes {
                let v = (entry.amount_in_raw, entry.amount_out_raw);
                if let Some(&slot) = compiled.edge_id_to_slot.get(eid) {
                    let s = slot as usize;
                    seen_in_next[s >> 6] |= 1u64 << (s & 63);
                    let prev_val = prev.base_quote_by_slot(slot);
                    if prev_val != Some(v) {
                        let cur_idx = slot_raw_quote_idx[s];
                        if cur_idx != u32::MAX {
                            slot_raw_quote_vals[cur_idx as usize] = v;
                        } else {
                            let idx = slot_raw_quote_vals.len() as u32;
                            slot_raw_quote_vals.push(v);
                            slot_raw_quote_idx[s] = idx;
                        }
                        mark_dirty(slot, &mut dirty_bits, &mut dirty_slots);
                    }
                } else {
                    extra_unmapped_base_quotes.insert(eid.clone(), v);
                }
            }
            for s in 0..edge_count {
                if slot_raw_quote_idx[s] != u32::MAX
                    && (seen_in_next[s >> 6] & (1u64 << (s & 63))) == 0
                {
                    slot_raw_quote_idx[s] = u32::MAX;
                    mark_dirty(s as u32, &mut dirty_bits, &mut dirty_slots);
                }
            }
        }

        // Step 2: Disabled edge diff (`prev.base_disabled_edge_ids Δ overlay.disabled_edge_ids`).
        let mut slot_flags = prev.slot_flags.clone();
        for eid in prev.base_disabled_edge_ids.difference(&overlay.disabled_edge_ids) {
            if let Some(&slot) = compiled.edge_id_to_slot.get(eid) {
                let s = slot as usize;
                slot_flags[s] &= !SLOT_FLAG_BASE_DISABLED;
                if compiled.static_blocked_slot[s] || (slot_flags[s] & SLOT_FLAG_STANDBY) != 0 {
                    slot_flags[s] |= SLOT_FLAG_BLOCKED;
                } else {
                    slot_flags[s] &= !SLOT_FLAG_BLOCKED;
                }
                mark_dirty(slot, &mut dirty_bits, &mut dirty_slots);
            }
        }
        for eid in overlay.disabled_edge_ids.difference(&prev.base_disabled_edge_ids) {
            if let Some(&slot) = compiled.edge_id_to_slot.get(eid) {
                let s = slot as usize;
                slot_flags[s] |= SLOT_FLAG_BASE_DISABLED | SLOT_FLAG_BLOCKED;
                mark_dirty(slot, &mut dirty_bits, &mut dirty_slots);
            }
        }
        for eid in &overlay.force_refresh_edge_ids {
            if let Some(&slot) = compiled.edge_id_to_slot.get(eid) {
                mark_dirty(slot, &mut dirty_bits, &mut dirty_slots);
            }
        }

        let next_base_disabled = Arc::new(overlay.disabled_edge_ids.clone());
        let standby_edge_ids = Arc::clone(&compiled.static_standby_edge_ids);
        let public_quote_edge_ids = Arc::clone(compiled.static_public_quote_edge_ids_arc());

        Self::rebuild_from_prev_dirty_slots(
            prev,
            slot_raw_quote_idx,
            slot_raw_quote_vals,
            extra_unmapped_base_quotes,
            slot_flags,
            next_marks,
            next_base_disabled,
            standby_edge_ids,
            public_quote_edge_ids,
            Some(overlay.quotes.clone()),
            allow_protocol_repeats,
            vec![weth_address],
            &mut dirty_bits,
            &mut dirty_slots,
        )
    }

    /// `C12.3C-1` `P5`: Explicit-delta variant of [`Self::rebuild_next_block_from_prev`] reusing
    /// unchanged compiled `JointEdge` & `bigint_words` limb data by `u32` slot, followed by a pure
    /// stateless `FrozenClosureTable::build` (100% bit-identical to full `build_with_compiled_static`).
    pub fn rebuild_next_block_from_prev_delta(
        prev: &Self,
        delta: UnifiedTableBlockDeltaInput,
    ) -> Result<Self, String> {
        let compiled = &prev.compiled;
        let weth_address = compiled.weth_address;
        let edge_count = compiled.edge_specs.len();

        let mut next_marks = delta.next_token_marks;
        next_marks
            .entry(weth_address)
            .or_insert_with(TokenMarkRate::one);
        next_marks
            .entry(Address::ZERO)
            .or_insert_with(TokenMarkRate::one);

        let mut slot_raw_quote_idx = prev.slot_raw_quote_idx.clone();
        let mut slot_raw_quote_vals = prev.slot_raw_quote_vals.clone();
        let mut extra_unmapped_base_quotes = prev.extra_unmapped_base_quotes.clone();
        let mut dirty_bits = vec![0u64; (edge_count + 63) >> 6];
        let mut dirty_slots: Vec<u32> = Vec::new();
        let mark_dirty = |slot: u32, bits: &mut [u64], list: &mut Vec<u32>| {
            let s = slot as usize;
            let w = s >> 6;
            let b = 1u64 << (s & 63);
            if (bits[w] & b) == 0 {
                bits[w] |= b;
                list.push(slot);
            }
        };

        for eid in &delta.removed_edge_ids {
            if let Some(&slot) = compiled.edge_id_to_slot.get(eid) {
                let s = slot as usize;
                if slot_raw_quote_idx[s] != u32::MAX {
                    slot_raw_quote_idx[s] = u32::MAX;
                    mark_dirty(slot, &mut dirty_bits, &mut dirty_slots);
                }
            } else {
                extra_unmapped_base_quotes.remove(eid);
            }
        }
        for (eid, v) in delta.changed_quotes {
            if let Some(&slot) = compiled.edge_id_to_slot.get(&eid) {
                let s = slot as usize;
                let prev_val = if slot_raw_quote_idx[s] != u32::MAX {
                    Some(slot_raw_quote_vals[slot_raw_quote_idx[s] as usize])
                } else {
                    None
                };
                if prev_val != Some(v) {
                    let cur_idx = slot_raw_quote_idx[s];
                    if cur_idx != u32::MAX {
                        slot_raw_quote_vals[cur_idx as usize] = v;
                    } else {
                        let idx = slot_raw_quote_vals.len() as u32;
                        slot_raw_quote_vals.push(v);
                        slot_raw_quote_idx[s] = idx;
                    }
                    mark_dirty(slot, &mut dirty_bits, &mut dirty_slots);
                }
            } else {
                extra_unmapped_base_quotes.insert(eid, v);
            }
        }

        let next_standby: Arc<BTreeSet<String>> = if delta.next_standby_edge_ids.is_empty() {
            Arc::clone(&compiled.static_standby_edge_ids)
        } else if compiled.static_standby_edge_ids.is_empty() {
            Arc::new(delta.next_standby_edge_ids)
        } else {
            let mut merged = delta.next_standby_edge_ids;
            merged.extend(compiled.static_standby_edge_ids.iter().cloned());
            Arc::new(merged)
        };
        let next_disabled = Arc::new(delta.next_base_disabled_edge_ids);

        let mut slot_flags = prev.slot_flags.clone();
        let recompute_blocked = |s: usize, flags: &mut [u8]| {
            if compiled.static_blocked_slot[s]
                || (flags[s] & (SLOT_FLAG_BASE_DISABLED | SLOT_FLAG_STANDBY)) != 0
            {
                flags[s] |= SLOT_FLAG_BLOCKED;
            } else {
                flags[s] &= !SLOT_FLAG_BLOCKED;
            }
        };
        for eid in prev.base_disabled_edge_ids.difference(&next_disabled) {
            if let Some(&slot) = compiled.edge_id_to_slot.get(eid) {
                let s = slot as usize;
                slot_flags[s] &= !SLOT_FLAG_BASE_DISABLED;
                recompute_blocked(s, &mut slot_flags);
                mark_dirty(slot, &mut dirty_bits, &mut dirty_slots);
            }
        }
        for eid in next_disabled.difference(&prev.base_disabled_edge_ids) {
            if let Some(&slot) = compiled.edge_id_to_slot.get(eid) {
                let s = slot as usize;
                slot_flags[s] |= SLOT_FLAG_BASE_DISABLED | SLOT_FLAG_BLOCKED;
                mark_dirty(slot, &mut dirty_bits, &mut dirty_slots);
            }
        }
        for eid in prev.standby_edge_ids.difference(&next_standby) {
            if let Some(&slot) = compiled.edge_id_to_slot.get(eid) {
                let s = slot as usize;
                slot_flags[s] &= !SLOT_FLAG_STANDBY;
                recompute_blocked(s, &mut slot_flags);
                mark_dirty(slot, &mut dirty_bits, &mut dirty_slots);
            }
        }
        for eid in next_standby.difference(&prev.standby_edge_ids) {
            if let Some(&slot) = compiled.edge_id_to_slot.get(eid) {
                let s = slot as usize;
                slot_flags[s] |= SLOT_FLAG_STANDBY | SLOT_FLAG_BLOCKED;
                mark_dirty(slot, &mut dirty_bits, &mut dirty_slots);
            }
        }

        Self::rebuild_from_prev_dirty_slots(
            prev,
            slot_raw_quote_idx,
            slot_raw_quote_vals,
            extra_unmapped_base_quotes,
            slot_flags,
            next_marks,
            next_disabled,
            next_standby,
            Arc::clone(&prev.public_quote_edge_ids),
            None,
            delta.allow_protocol_repeats,
            delta.initial_hub_tokens,
            &mut dirty_bits,
            &mut dirty_slots,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn rebuild_from_prev_dirty_slots(
        prev: &Self,
        mut slot_raw_quote_idx: Vec<u32>,
        mut slot_raw_quote_vals: Vec<(U256, U256)>,
        extra_unmapped_base_quotes: HashMap<String, (U256, U256)>,
        slot_flags: Vec<u8>,
        next_marks: BTreeMap<Address, TokenMarkRate>,
        base_disabled_edge_ids: Arc<BTreeSet<String>>,
        standby_edge_ids: Arc<BTreeSet<String>>,
        public_quote_edge_ids: Arc<BTreeSet<String>>,
        prev_quotes_snapshot: Option<ShardedQuoteMap>,
        allow_protocol_repeats: bool,
        initial_hub_tokens: Vec<Address>,
        dirty_bits: &mut [u64],
        dirty_slots: &mut Vec<u32>,
    ) -> Result<Self, String> {
        let compiled = Arc::clone(&prev.compiled);
        let weth_address = compiled.weth_address;
        let edge_count = compiled.edge_specs.len();

        // Compact `slot_raw_quote_vals` if fragmentation exceeds 2x live count.
        let active_raw_count = slot_raw_quote_idx.iter().filter(|&&i| i != u32::MAX).count();
        if slot_raw_quote_vals.len() > active_raw_count.saturating_mul(2).saturating_add(4096) {
            let mut compact_vals = Vec::with_capacity(active_raw_count);
            for idx_slot in &mut slot_raw_quote_idx {
                if *idx_slot != u32::MAX {
                    let v = slot_raw_quote_vals[*idx_slot as usize];
                    *idx_slot = compact_vals.len() as u32;
                    compact_vals.push(v);
                }
            }
            slot_raw_quote_vals = compact_vals;
        }

        // Clone prev's compiled session arrays & seed scales (fast flat memcpy!).
        let (mut new_edges, mut bigint_words, mut live_words, mut token_seed_scales) = {
            let guard = prev.session.read().unwrap_or_else(|e| e.into_inner());
            (
                guard.edges().to_vec(),
                guard.bigint_words().to_vec(),
                guard.live_words(),
                guard.token_seed_scales().to_vec(),
            )
        };

        // Diff token marks against `prev.base_marks`, updating ONLY changed `marks_by_tid`,
        // `mark_words`, `token_seed_scales`, and marking incident slots dirty!
        let mut marks_by_tid = prev.marks_by_tid.clone();
        let mut mark_words = prev.mark_words.clone();
        let mut changed_mark_tids: Vec<u32> = Vec::new();
        {
            let mut prev_iter = prev.base_marks.iter().peekable();
            let mut next_iter = next_marks.iter().peekable();
            while prev_iter.peek().is_some() || next_iter.peek().is_some() {
                let cmp = match (prev_iter.peek(), next_iter.peek()) {
                    (Some((pa, _)), Some((na, _))) => pa.cmp(na),
                    (Some(_), None) => std::cmp::Ordering::Less,
                    (None, Some(_)) => std::cmp::Ordering::Greater,
                    (None, None) => break,
                };
                match cmp {
                    std::cmp::Ordering::Equal => {
                        if let (Some((addr, pm)), Some((_, nm))) =
                            (prev_iter.next(), next_iter.next())
                        {
                            let pm_valid = pm.is_valid();
                            let nm_valid = nm.is_valid();
                            if pm_valid != nm_valid || (nm_valid && pm != nm) {
                                if let Some(&tid) = compiled.token_addr_to_id.get(addr) {
                                    changed_mark_tids.push(tid);
                                    Self::apply_packed_mark_update(
                                        tid as usize,
                                        *addr,
                                        weth_address,
                                        nm_valid.then_some(nm),
                                        &mut marks_by_tid,
                                        &mut mark_words,
                                        &mut token_seed_scales,
                                    );
                                }
                            }
                        }
                    }
                    std::cmp::Ordering::Less => {
                        if let Some((addr, pm)) = prev_iter.next() {
                            if pm.is_valid() {
                                if let Some(&tid) = compiled.token_addr_to_id.get(addr) {
                                    changed_mark_tids.push(tid);
                                    Self::apply_packed_mark_update(
                                        tid as usize,
                                        *addr,
                                        weth_address,
                                        None,
                                        &mut marks_by_tid,
                                        &mut mark_words,
                                        &mut token_seed_scales,
                                    );
                                }
                            }
                        }
                    }
                    std::cmp::Ordering::Greater => {
                        if let Some((addr, nm)) = next_iter.next() {
                            if nm.is_valid() {
                                if let Some(&tid) = compiled.token_addr_to_id.get(addr) {
                                    changed_mark_tids.push(tid);
                                    Self::apply_packed_mark_update(
                                        tid as usize,
                                        *addr,
                                        weth_address,
                                        Some(nm),
                                        &mut marks_by_tid,
                                        &mut mark_words,
                                        &mut token_seed_scales,
                                    );
                                }
                            }
                        }
                    }
                }
            }
        }

        // Compact `mark_words` if bloated.
        let live_mark_words: usize = marks_by_tid
            .iter()
            .flatten()
            .map(|m| (m.num.end - m.num.start + m.den.end - m.den.start) as usize)
            .sum();
        if mark_words.len() > live_mark_words.saturating_mul(2).saturating_add(65_536) {
            let mut compact_mw = Vec::with_capacity(live_mark_words);
            for slot in &mut marks_by_tid {
                if let Some(m) = slot.as_mut() {
                    let ns = compact_mw.len() as u32;
                    compact_mw.extend_from_slice(&mark_words[m.num.start as usize..m.num.end as usize]);
                    let ne = compact_mw.len() as u32;
                    let ds = compact_mw.len() as u32;
                    compact_mw.extend_from_slice(&mark_words[m.den.start as usize..m.den.end as usize]);
                    let de = compact_mw.len() as u32;
                    m.num = WordRange { start: ns, end: ne };
                    m.den = WordRange { start: ds, end: de };
                }
            }
            mark_words = compact_mw;
        }

        // Mark all incident slots of changed marks dirty.
        for tid in changed_mark_tids {
            let t = tid as usize;
            if let Some(outs) = compiled.all_out.get(t) {
                for &slot in outs {
                    let s = slot as usize;
                    let w = s >> 6;
                    let b = 1u64 << (s & 63);
                    if (dirty_bits[w] & b) == 0 {
                        dirty_bits[w] |= b;
                        dirty_slots.push(slot);
                    }
                }
            }
            if let Some(ins) = compiled.all_in.get(t) {
                for &slot in ins {
                    let s = slot as usize;
                    let w = s >> 6;
                    let b = 1u64 << (s & 63);
                    if (dirty_bits[w] & b) == 0 {
                        dirty_bits[w] |= b;
                        dirty_slots.push(slot);
                    }
                }
            }
        }

        // Recompile ONLY dirty slots in-place (`~1.1%` of edges on consecutive blocks!).
        let from_vec = &compiled.from_vec;
        let to_vec = &compiled.to_vec;
        let pool_vec = &compiled.pool_vec;
        let is_protocol_vec = &compiled.is_protocol_vec;
        let mut vn_tmp = [0u32; STACK_LIMB_CAP];
        let mut vn_buf = [0u32; STACK_LIMB_CAP];
        let mut vd_tmp = [0u32; STACK_LIMB_CAP];
        let mut vd_buf = [0u32; STACK_LIMB_CAP];

        for &slot in dirty_slots.iter() {
            let s = slot as usize;
            if s >= edge_count {
                continue;
            }
            live_words = live_words.saturating_sub(joint_edge_word_len(&new_edges[s]));
            let active_quote = if (slot_flags[s] & SLOT_FLAG_BLOCKED) == 0
                && slot_raw_quote_idx[s] != u32::MAX
            {
                let (amt_in, amt_out) = slot_raw_quote_vals[slot_raw_quote_idx[s] as usize];
                if !amt_in.is_zero() && !amt_out.is_zero() {
                    Some((amt_in, amt_out))
                } else {
                    None
                }
            } else {
                None
            };
            let (edge, added) = compile_joint_edge_for_slot(
                from_vec[s],
                to_vec[s],
                pool_vec[s],
                is_protocol_vec[s] != 0,
                active_quote,
                &marks_by_tid,
                &mark_words,
                &mut bigint_words,
                &mut vn_tmp,
                &mut vn_buf,
                &mut vd_tmp,
                &mut vd_buf,
            );
            new_edges[s] = edge;
            live_words = live_words.saturating_add(added);
        }

        // Compact `bigint_words` whenever dead words exceed live words (keeps memory strictly bounded).
        if bigint_words.len() > live_words.saturating_mul(2).max(262_144)
            || bigint_words.len() > (u32::MAX as usize) / 2
        {
            live_words = compact_joint_bigint_words(&mut new_edges, &mut bigint_words);
        }

        let hub_ids = rank_hub_ids_from_edges(&compiled, &new_edges, &initial_hub_tokens);

        let mut session = JointSessionState::new();
        session.init_from_compiled_static(
            new_edges,
            bigint_words,
            live_words,
            token_seed_scales,
            Arc::clone(&compiled.token_names),
            Arc::clone(&compiled.all_out),
            Arc::clone(&compiled.all_in),
            Arc::clone(&compiled.token_in_protocol_count),
            Arc::clone(&compiled.extra_resources),
            compiled.extra_non_empty_slots,
            Arc::clone(&compiled.slot_active),
            Arc::clone(&compiled.slot_order),
            Arc::clone(&compiled.two_pool_core),
            compiled.pools_len,
            prev.hop_tokens_per_step,
        )?;

        // IRONCLAD: Pure stateless `FrozenClosureTable::build` (ZERO incremental upper-bound drift!).
        let closure = Arc::new(FrozenClosureTable::build(
            &session,
            &hub_ids,
            allow_protocol_repeats,
            5,
        )?);
        let base_revision = session.base_revision();
        let initial_eff = Arc::new(EffectiveClosureState::new(
            1,
            base_revision,
            closure,
            Arc::new(FxHashSet::default()),
            Arc::new(FxHashMap::default()),
        ));
        session.store_effective_state(initial_eff);
        let effective_state = session.effective_state_handle();

        Ok(Self {
            base_revision,
            compiled,
            slot_raw_quote_idx,
            slot_raw_quote_vals,
            extra_unmapped_base_quotes,
            base_quotes_cache: OnceLock::new(),
            slot_flags,
            marks_by_tid,
            mark_words,
            prev_quotes_snapshot,
            hop_tokens_per_step: prev.hop_tokens_per_step,
            base_marks: next_marks,
            base_disabled_edge_ids,
            standby_edge_ids,
            public_quote_edge_ids,
            session: Arc::new(RwLock::new(session)),
            effective_state,
        })
    }

    #[inline]
    fn apply_packed_mark_update(
        tid_usize: usize,
        addr: Address,
        weth_address: Address,
        mark_opt: Option<&TokenMarkRate>,
        marks_by_tid: &mut [Option<PackedMark>],
        mark_words: &mut Vec<u32>,
        token_seed_scales: &mut [f64],
    ) {
        if let Some(mark) = mark_opt {
            let ns = mark_words.len() as u32;
            mark_words.extend(mark.num.iter_u32_digits());
            let ne = mark_words.len() as u32;
            let ds = mark_words.len() as u32;
            mark_words.extend(mark.den.iter_u32_digits());
            let de = mark_words.len() as u32;
            marks_by_tid[tid_usize] = Some(PackedMark {
                num: WordRange { start: ns, end: ne },
                den: WordRange { start: ds, end: de },
            });
            if addr == weth_address || addr == Address::ZERO {
                token_seed_scales[tid_usize] = 1.0;
            } else {
                let s = limbs_biguint_ratio_f64(
                    &mark_words[ns as usize..ne as usize],
                    &mark_words[ds as usize..de as usize],
                );
                token_seed_scales[tid_usize] =
                    if s.is_finite() && (1e-100..=1e100).contains(&s) {
                        s
                    } else {
                        0.0
                    };
            }
        } else {
            marks_by_tid[tid_usize] = None;
            token_seed_scales[tid_usize] = if addr == weth_address || addr == Address::ZERO {
                1.0
            } else {
                0.0
            };
        }
    }

    /// Builds a [`UnifiedEnumTable`] from explicit edge specs, exact `0 wei` base quotes,
    /// token marks, and disabled/standby sets (backward-compatible entry point delegating to
    /// [`CompiledStaticGraph::build`] + [`UnifiedEnumTable::build_with_compiled_static`]).
    pub fn build(input: UnifiedTableBuildInput) -> Result<Self, String> {
        let compiled =
            CompiledStaticGraph::build(input.static_topology, input.edges, input.weth_address)?;
        Self::build_with_compiled_static(
            compiled,
            UnifiedTableDynamicInput {
                base_quotes: input.base_quotes,
                token_marks: input.token_marks,
                base_disabled_edge_ids: input.base_disabled_edge_ids,
                standby_edge_ids: input.standby_edge_ids,
                public_quote_edge_ids: Some(input.public_quote_edge_ids),
                hop_tokens_per_step: input.hop_tokens_per_step,
                allow_protocol_repeats: input.allow_protocol_repeats,
                initial_hub_tokens: input.initial_hub_tokens,
            },
        )
    }

    /// Builds a fresh per-block [`UnifiedEnumTable`] reusing startup-once immutable
    /// `Arc<CompiledStaticGraph>` with ZERO incremental patching: every block / reorg runs a full,
    /// pure rebuild of its per-block `FrozenClosureTable`.
    pub fn build_with_compiled_static(
        compiled: Arc<CompiledStaticGraph>,
        input: UnifiedTableDynamicInput,
    ) -> Result<Self, String> {
        let edge_count = compiled.edge_specs.len();

        // Build compact slot-indexed disabled/standby flags in O(|disabled| + |extra_standby|).
        let mut slot_flags = vec![0u8; edge_count];
        for s in 0..edge_count {
            let mut f = 0u8;
            if compiled.slot_is_static_standby[s] {
                f |= SLOT_FLAG_STANDBY;
            }
            if compiled.static_blocked_slot[s] {
                f |= SLOT_FLAG_BLOCKED;
            }
            slot_flags[s] = f;
        }
        for eid in &input.base_disabled_edge_ids {
            if let Some(&slot) = compiled.edge_id_to_slot.get(eid) {
                slot_flags[slot as usize] |= SLOT_FLAG_BASE_DISABLED | SLOT_FLAG_BLOCKED;
            }
        }
        for eid in &input.standby_edge_ids {
            if let Some(&slot) = compiled.edge_id_to_slot.get(eid) {
                slot_flags[slot as usize] |= SLOT_FLAG_STANDBY | SLOT_FLAG_BLOCKED;
            }
        }

        // Index ALL raw quotes by `slot_usize` in O(|base_quotes|) via `FxHashMap`.
        let mut slot_raw_quote_idx = vec![u32::MAX; edge_count];
        let mut slot_raw_quote_vals: Vec<(U256, U256)> = Vec::with_capacity(input.base_quotes.len());
        let mut extra_unmapped_base_quotes: HashMap<String, (U256, U256)> = HashMap::new();
        for (eid, &(amt_in, amt_out)) in &input.base_quotes {
            if let Some(&slot) = compiled.edge_id_to_slot.get(eid) {
                let s = slot as usize;
                let idx = slot_raw_quote_vals.len() as u32;
                slot_raw_quote_vals.push((amt_in, amt_out));
                slot_raw_quote_idx[s] = idx;
            } else {
                extra_unmapped_base_quotes.insert(eid.clone(), (amt_in, amt_out));
            }
        }

        let standby_edge_ids: Arc<BTreeSet<String>> = if input.standby_edge_ids.is_empty() {
            Arc::clone(&compiled.static_standby_edge_ids)
        } else if compiled.static_standby_edge_ids.is_empty() {
            Arc::new(input.standby_edge_ids)
        } else {
            let mut merged = input.standby_edge_ids;
            merged.extend(compiled.static_standby_edge_ids.iter().cloned());
            Arc::new(merged)
        };
        let base_disabled_edge_ids = Arc::new(input.base_disabled_edge_ids);
        let public_quote_edge_ids = match input.public_quote_edge_ids {
            Some(custom) => Arc::new(custom),
            None => Arc::clone(compiled.static_public_quote_edge_ids_arc()),
        };

        Self::build_with_compiled_static_impl(
            compiled,
            CompiledBuildPayload {
                slot_raw_quote_idx,
                slot_raw_quote_vals,
                slot_flags,
                extra_unmapped_base_quotes,
                eager_base_quotes: Some(input.base_quotes),
                prev_quotes_snapshot: None,
                base_marks: input.token_marks,
                base_disabled_edge_ids,
                standby_edge_ids,
                public_quote_edge_ids,
                hop_tokens_per_step: input.hop_tokens_per_step,
                allow_protocol_repeats: input.allow_protocol_repeats,
                initial_hub_tokens: input.initial_hub_tokens,
            },
        )
    }

    fn build_with_compiled_static_impl(
        compiled: Arc<CompiledStaticGraph>,
        payload: CompiledBuildPayload,
    ) -> Result<Self, String> {
        let edge_count = compiled.edge_specs.len();
        let tokens_len = compiled.token_addrs.len();
        let weth_address = compiled.weth_address;
        let CompiledBuildPayload {
            slot_raw_quote_idx,
            slot_raw_quote_vals,
            slot_flags,
            extra_unmapped_base_quotes,
            eager_base_quotes,
            prev_quotes_snapshot,
            mut base_marks,
            base_disabled_edge_ids,
            standby_edge_ids,
            public_quote_edge_ids,
            hop_tokens_per_step,
            allow_protocol_repeats,
            initial_hub_tokens,
        } = payload;

        base_marks
            .entry(weth_address)
            .or_insert_with(TokenMarkRate::one);
        // Native ETH (`Address::ZERO`, e.g. Uniswap V4 native ETH legs) is 1:1 with WETH,
        // matching `econ_rules::convert_token_amount_to_weth_wei`.
        base_marks
            .entry(Address::ZERO)
            .or_insert_with(TokenMarkRate::one);

        // Pre-index valid `base_marks` ONCE into `marks_by_tid` + packed `mark_words` AND seed
        // `token_seed_scales` in one O(|base_marks|) pass, eliminating ~192k + 80k BTreeMap<Address>
        // lookups and ~157k temporary BigUint shift/digit heap allocations per block.
        let mut mark_words: Vec<u32> = Vec::with_capacity(base_marks.len().saturating_mul(6));
        let mut marks_by_tid: Vec<Option<PackedMark>> = vec![None; tokens_len];
        let mut token_seed_scales = vec![0.0_f64; tokens_len];
        for (addr, mark) in &base_marks {
            if !mark.is_valid() {
                continue;
            }
            if let Some(&tid) = compiled.token_addr_to_id.get(addr) {
                let tid_usize = tid as usize;
                let ns = mark_words.len() as u32;
                mark_words.extend(mark.num.iter_u32_digits());
                let ne = mark_words.len() as u32;
                let ds = mark_words.len() as u32;
                mark_words.extend(mark.den.iter_u32_digits());
                let de = mark_words.len() as u32;
                marks_by_tid[tid_usize] = Some(PackedMark {
                    num: WordRange { start: ns, end: ne },
                    den: WordRange { start: ds, end: de },
                });
                if *addr != weth_address && *addr != Address::ZERO {
                    let s = limbs_biguint_ratio_f64(
                        &mark_words[ns as usize..ne as usize],
                        &mark_words[ds as usize..de as usize],
                    );
                    if s.is_finite() && (1e-100..=1e100).contains(&s) {
                        token_seed_scales[tid_usize] = s;
                    }
                }
            }
        }
        if let Some(&weth_tid) = compiled.token_addr_to_id.get(&weth_address) {
            token_seed_scales[weth_tid as usize] = 1.0;
        }
        if let Some(&zero_tid) = compiled.token_addr_to_id.get(&Address::ZERO) {
            token_seed_scales[zero_tid as usize] = 1.0;
        }

        // Pass 2 (`P0-03`): Decouple executable raw quotes (`amt_in > 0 && amt_out > 0` => `has_value = true`)
        // from WETH `token_marks`! NEVER drop a valid executable edge because a token lacks a WETH mark!
        let quoted_count = slot_raw_quote_vals.len();
        let mut new_edges: Vec<JointEdge> = Vec::with_capacity(edge_count);
        let mut bigint_words: Vec<u32> = Vec::with_capacity(
            quoted_count
                .saturating_mul(16)
                .max(edge_count.saturating_mul(4)),
        );
        let mut live_words: usize = 0;
        let from_vec = &compiled.from_vec;
        let to_vec = &compiled.to_vec;
        let pool_vec = &compiled.pool_vec;
        let is_protocol_vec = &compiled.is_protocol_vec;

        let mut vn_tmp = [0u32; STACK_LIMB_CAP];
        let mut vn_buf = [0u32; STACK_LIMB_CAP];
        let mut vd_tmp = [0u32; STACK_LIMB_CAP];
        let mut vd_buf = [0u32; STACK_LIMB_CAP];

        for slot_usize in 0..edge_count {
            let active_quote = if (slot_flags[slot_usize] & SLOT_FLAG_BLOCKED) == 0
                && slot_raw_quote_idx[slot_usize] != u32::MAX
            {
                let (amt_in, amt_out) = slot_raw_quote_vals[slot_raw_quote_idx[slot_usize] as usize];
                if !amt_in.is_zero() && !amt_out.is_zero() {
                    Some((amt_in, amt_out))
                } else {
                    None
                }
            } else {
                None
            };
            let (edge, added) = compile_joint_edge_for_slot(
                from_vec[slot_usize],
                to_vec[slot_usize],
                pool_vec[slot_usize],
                is_protocol_vec[slot_usize] != 0,
                active_quote,
                &marks_by_tid,
                &mark_words,
                &mut bigint_words,
                &mut vn_tmp,
                &mut vn_buf,
                &mut vd_tmp,
                &mut vd_buf,
            );
            live_words += added;
            new_edges.push(edge);
        }

        let hub_ids = rank_hub_ids_from_edges(&compiled, &new_edges, &initial_hub_tokens);

        let mut session = JointSessionState::new();
        session.init_from_compiled_static(
            new_edges,
            bigint_words,
            live_words,
            token_seed_scales,
            Arc::clone(&compiled.token_names),
            Arc::clone(&compiled.all_out),
            Arc::clone(&compiled.all_in),
            Arc::clone(&compiled.token_in_protocol_count),
            Arc::clone(&compiled.extra_resources),
            compiled.extra_non_empty_slots,
            Arc::clone(&compiled.slot_active),
            Arc::clone(&compiled.slot_order),
            Arc::clone(&compiled.two_pool_core),
            compiled.pools_len,
            hop_tokens_per_step,
        )?;

        // IRONCLAD: Every block / reorg performs a full, pure rebuild of `FrozenClosureTable`!
        let closure = Arc::new(FrozenClosureTable::build(
            &session,
            &hub_ids,
            allow_protocol_repeats,
            5,
        )?);
        let base_revision = session.base_revision();
        let initial_eff = Arc::new(EffectiveClosureState::new(
            1,
            base_revision,
            closure,
            Arc::new(FxHashSet::default()),
            Arc::new(FxHashMap::default()),
        ));
        session.store_effective_state(initial_eff);
        let effective_state = session.effective_state_handle();

        let base_quotes_cache = OnceLock::new();
        if let Some(eager) = eager_base_quotes {
            let _ = base_quotes_cache.set(eager);
        }

        Ok(Self {
            base_revision,
            compiled,
            slot_raw_quote_idx,
            slot_raw_quote_vals,
            extra_unmapped_base_quotes,
            base_quotes_cache,
            slot_flags,
            marks_by_tid,
            mark_words,
            prev_quotes_snapshot,
            hop_tokens_per_step,
            base_marks,
            base_disabled_edge_ids,
            standby_edge_ids,
            public_quote_edge_ids,
            session: Arc::new(RwLock::new(session)),
            effective_state,
        })
    }

    /// Returns the startup-once immutable [`CompiledStaticGraph`] backing this table.
    #[inline]
    pub fn compiled_static(&self) -> &Arc<CompiledStaticGraph> {
        &self.compiled
    }

    /// Returns true if `edge_id` is in the block-level immutable `base_disabled_edge_ids ∪ standby_edge_ids`.
    #[inline]
    pub fn is_base_disabled_or_standby(&self, edge_id: &str) -> bool {
        self.base_disabled_edge_ids.contains(edge_id) || self.standby_edge_ids.contains(edge_id)
    }

    #[inline]
    pub fn base_revision(&self) -> u64 {
        self.base_revision
    }

    #[inline]
    pub fn static_topology(&self) -> Option<&Arc<StaticTopology>> {
        self.compiled.static_topology.as_ref()
    }

    #[inline]
    pub fn topology_index(&self) -> &EdgeTopologyIndex {
        &self.compiled.topology_index
    }

    #[inline]
    pub fn edge_slot(&self, edge_id: &str) -> Option<u32> {
        self.compiled.edge_id_to_slot.get(edge_id).copied()
    }

    #[inline]
    pub fn slot_edge_id(&self, slot: u32) -> Option<&str> {
        self.compiled
            .slot_to_edge_id
            .get(slot as usize)
            .map(String::as_str)
    }

    #[inline]
    pub fn edge_spec(&self, slot: u32) -> Option<&UnifiedEdgeSpec> {
        self.compiled.edge_specs.get(slot as usize)
    }

    #[inline]
    pub fn token_id(&self, addr: &Address) -> Option<u32> {
        self.compiled.token_addr_to_id.get(addr).copied()
    }

    #[inline]
    pub fn token_addr(&self, id: u32) -> Option<Address> {
        self.compiled.token_addrs.get(id as usize).copied()
    }

    #[inline]
    pub fn funding_token_ids(&self, addrs: &[Address]) -> Vec<u32> {
        let mut out = Vec::with_capacity(addrs.len());
        let mut seen = HashSet::with_capacity(addrs.len());
        for addr in addrs {
            if let Some(tid) = self.token_id(addr) {
                if seen.insert(tid) {
                    out.push(tid);
                }
            }
        }
        out
    }

    /// O(1) slot-indexed raw base quote lookup (`C12.3C-1` `P4`/`P5`, zero HashMap materialization).
    #[inline]
    pub fn base_quote_by_slot(&self, slot: u32) -> Option<(U256, U256)> {
        let idx = *self.slot_raw_quote_idx.get(slot as usize)?;
        if idx == u32::MAX {
            None
        } else {
            self.slot_raw_quote_vals.get(idx as usize).copied()
        }
    }

    #[inline]
    pub fn base_quote(&self, edge_id: &str) -> Option<(U256, U256)> {
        if let Some(slot) = self.edge_slot(edge_id) {
            return self.base_quote_by_slot(slot);
        }
        self.extra_unmapped_base_quotes.get(edge_id).copied()
    }

    #[inline]
    pub fn base_quotes(&self) -> &HashMap<String, (U256, U256)> {
        self.base_quotes_cache.get_or_init(|| {
            let mut map = HashMap::with_capacity(
                self.slot_raw_quote_vals.len() + self.extra_unmapped_base_quotes.len(),
            );
            for (slot_usize, &idx) in self.slot_raw_quote_idx.iter().enumerate() {
                if idx != u32::MAX {
                    map.insert(
                        self.compiled.slot_to_edge_id[slot_usize].clone(),
                        self.slot_raw_quote_vals[idx as usize],
                    );
                }
            }
            for (eid, &v) in &self.extra_unmapped_base_quotes {
                map.insert(eid.clone(), v);
            }
            map
        })
    }

    #[inline]
    pub fn base_marks(&self) -> &BTreeMap<Address, TokenMarkRate> {
        &self.base_marks
    }

    #[inline]
    pub fn standby_edge_ids(&self) -> &BTreeSet<String> {
        &self.standby_edge_ids
    }

    #[inline]
    pub fn base_disabled_edge_ids(&self) -> &BTreeSet<String> {
        &self.base_disabled_edge_ids
    }

    #[inline]
    pub fn weth_address(&self) -> Address {
        self.compiled.weth_address
    }

    #[inline]
    pub fn edge_count(&self) -> usize {
        self.compiled.edge_specs.len()
    }

    #[inline]
    pub fn token_count(&self) -> usize {
        self.compiled.token_addrs.len()
    }

    #[inline]
    pub fn pool_count(&self) -> usize {
        self.compiled.pools_len
    }

    #[inline]
    pub fn session(&self) -> &Arc<JointDfsSessionHandle> {
        &self.session
    }

    /// Lock-free load of the SINGLE authoritative `EffectiveClosureState` (`ArcSwap`, ~1 ns, `P0-06`).
    #[inline]
    pub(crate) fn load_effective_state(&self) -> Option<Arc<EffectiveClosureState>> {
        let guard = self.effective_state.load();
        let eff = guard.as_ref().as_ref()?;
        if eff.base_revision == self.base_revision {
            Some(Arc::clone(eff))
        } else {
            None
        }
    }

    /// Lock-free load of the current `FrozenClosureTable` from the SINGLE authoritative `ArcSwap` (~1 ns).
    #[inline]
    pub fn load_closure(&self) -> Option<Arc<FrozenClosureTable>> {
        self.load_effective_state()
            .map(|eff| Arc::clone(&eff.closure_two_pool_core))
    }

    /// Ensures the SINGLE authoritative `EffectiveClosureState` satisfies `allow_protocol_repeats`
    /// and returns the matching `FrozenClosureTable` for `allow_repeated_pools` (`P0-04`, `P0-06`).
    pub(crate) fn ensure_closure_for_query(
        &self,
        allow_protocol_repeats: bool,
        allow_repeated_pools: bool,
    ) -> Result<(Arc<EffectiveClosureState>, Arc<FrozenClosureTable>), String> {
        if let Some(existing) = self.load_effective_state() {
            if existing.allow_protocol_repeats || !allow_protocol_repeats {
                let guard = self.session.read().unwrap_or_else(|e| e.into_inner());
                let closure = existing.closure_for_query(&guard, allow_repeated_pools)?;
                return Ok((existing, closure));
            }
        }
        let guard = self.session.read().unwrap_or_else(|e| e.into_inner());
        let eff = loop {
            // Read current state and drop `self_heal_merge_lock` BEFORE submitting the build to
            // `FlatComputePool` (zero lock-order / HOT=1 deadlock — `C12.2C`).
            let (expected_arc, hub_tokens, prev_gen, prev_dis, prev_patched) = {
                let _merge_guard = guard.lock_effective_state_merge();
                let expected_arc = guard.load_effective_state_arc();
                let prev = expected_arc
                    .as_ref()
                    .as_ref()
                    .filter(|e| e.base_revision == self.base_revision);
                if let Some(existing) = prev {
                    if existing.allow_protocol_repeats || !allow_protocol_repeats {
                        break Arc::clone(existing);
                    }
                }
                let hub_tokens: Vec<u32> = prev
                    .map(|e| e.closure_two_pool_core.hub_tokens().to_vec())
                    .unwrap_or_else(|| {
                        self.token_id(&self.compiled.weth_address)
                            .into_iter()
                            .collect()
                    });
                let (prev_gen, prev_dis, prev_patched) = match prev {
                    Some(e) => (
                        e.generation,
                        Arc::clone(&e.disabled_slots),
                        Arc::clone(&e.patched_quotes),
                    ),
                    None => (
                        0u64,
                        Arc::new(FxHashSet::default()),
                        Arc::new(FxHashMap::default()),
                    ),
                };
                (expected_arc, hub_tokens, prev_gen, prev_dis, prev_patched)
            };
            let rebuilt = Arc::new(FrozenClosureTable::build_with_self_heal_hot(
                &guard,
                &hub_tokens,
                allow_protocol_repeats,
                5,
                &prev_dis,
                &prev_patched,
                true,
            )?);
            let _merge_guard = guard.lock_effective_state_merge();
            let candidate = Arc::new(EffectiveClosureState::new(
                prev_gen.wrapping_add(1),
                self.base_revision,
                rebuilt,
                prev_dis,
                prev_patched,
            ));
            if guard.compare_and_swap_effective_state(&expected_arc, Arc::clone(&candidate)) {
                break candidate;
            }
        };
        let closure = eff.closure_for_query(&guard, allow_repeated_pools)?;
        Ok((eff, closure))
    }

    /// Ensures a `FrozenClosureTable` is available satisfying `allow_protocol_repeats` (R-02:
    /// NEVER triggers `covers_all_hubs` 11ms rebuilds for long-tail tokens!).
    pub fn ensure_closure(
        &self,
        allow_protocol_repeats: bool,
    ) -> Result<Arc<FrozenClosureTable>, String> {
        let (_, closure) = self.ensure_closure_for_query(allow_protocol_repeats, false)?;
        Ok(closure)
    }

    /// R-22 + P0-06: Recomputes `FrozenClosureTable` upper bounds strictly on `BULK_POOL` under
    /// `self.session.read()` (ZERO hot-thread write-lock stall!) and atomically swaps the SINGLE
    /// shared `ArcSwap<EffectiveClosureState>` in `~100 ns` so BOTH `UnifiedEnumTable` AND
    /// `JointSessionState` read the exact same self-healed generation!
    pub fn refresh_upper_bounds_on_bulk_pool(
        &self,
        disabled_edge_ids: &BTreeSet<String>,
        downgraded_quotes: &HashMap<String, (U256, U256)>,
    ) -> bool {
        if disabled_edge_ids.is_empty() && downgraded_quotes.is_empty() {
            return false;
        }
        let mut disabled_slots: HashSet<u32> = HashSet::with_capacity(disabled_edge_ids.len());
        for eid in disabled_edge_ids {
            if let Some(slot) = self.edge_slot(eid) {
                disabled_slots.insert(slot);
            }
        }
        let mut patched_quotes: HashMap<u32, (BigUint, BigUint)> =
            HashMap::with_capacity(downgraded_quotes.len());
        for (eid, &(amt_in, amt_out)) in downgraded_quotes {
            if amt_in.is_zero() || amt_out.is_zero() {
                continue;
            }
            if let Some(slot) = self.edge_slot(eid) {
                patched_quotes.insert(slot, (u256_to_biguint(amt_out), u256_to_biguint(amt_in)));
            }
        }
        if disabled_slots.is_empty() && patched_quotes.is_empty() {
            return false;
        }

        let guard = self.session.read().unwrap_or_else(|e| e.into_inner());
        guard.refresh_frozen_closure_with_self_heal(&disabled_slots, &patched_quotes)
    }

    /// Returns the highest `(published_sh_epoch, published_sh_rev)` published to this table's
    /// authoritative `EffectiveClosureState` (`C12.0`).
    #[inline]
    pub fn published_self_heal_version(&self) -> Option<(u64, u64)> {
        let guard = self.session.read().unwrap_or_else(|e| e.into_inner());
        guard.published_self_heal_version()
    }

    /// Returns `true` iff `slot` is currently disabled in the authoritative `EffectiveClosureState`.
    #[inline]
    pub fn is_self_heal_slot_disabled(&self, slot: u32) -> bool {
        self.load_effective_state()
            .is_some_and(|eff| eff.disabled_slots.contains(&slot))
    }

    /// `C12.0`: Replaces `EffectiveClosureState`'s `disabled_slots` & `patched_quotes` from the
    /// healer's authoritative versioned block snapshot `(sh_epoch, sh_rev)` strictly under
    /// `self.session.read()` (ZERO empty-set early return so removing the last disabled edge
    /// actively restores the clean base closure, and atomic monotonic `(sh_epoch, sh_rev)`
    /// rejection inside `self_heal_merge_lock` + CAS!).
    pub fn refresh_upper_bounds_on_bulk_pool_snapshot(
        &self,
        sh_epoch: u64,
        sh_rev: u64,
        disabled_edge_ids: &BTreeSet<String>,
        downgraded_quotes: &HashMap<String, (U256, U256)>,
    ) -> bool {
        let mut disabled_slots: HashSet<u32> = HashSet::with_capacity(disabled_edge_ids.len());
        for eid in disabled_edge_ids {
            if let Some(slot) = self.edge_slot(eid) {
                disabled_slots.insert(slot);
            }
        }
        let mut patched_quotes: HashMap<u32, (BigUint, BigUint)> =
            HashMap::with_capacity(downgraded_quotes.len());
        for (eid, &(amt_in, amt_out)) in downgraded_quotes {
            if amt_in.is_zero() || amt_out.is_zero() {
                continue;
            }
            if let Some(slot) = self.edge_slot(eid) {
                patched_quotes.insert(slot, (u256_to_biguint(amt_out), u256_to_biguint(amt_in)));
            }
        }

        let guard = self.session.read().unwrap_or_else(|e| e.into_inner());
        guard.refresh_frozen_closure_with_self_heal_snapshot(
            sh_epoch,
            sh_rev,
            &disabled_slots,
            &patched_quotes,
        )
    }

    /// Stage 3: Builds a zero-copy incremental [`FrameOverlayLayer`] over this immutable base table:
    /// 1. Enforces R-13 `effective_disabled` blocking (`withdrawn`, `suppressed_ever_priced_diff`,
    ///    `standby_only`, `self_heal_disabled`) without poisoning healthy base public pools (`POOL_U1`).
    /// 2. Resolves active/passive conflicts so fresh R2 overlays are NEVER overwritten by stale base
    ///    or passive quotes.
    /// 3. Preserves exact `0 wei` `(amount_in, amount_out)` on every admitted edge.
    pub fn build_frame_overlay(
        &self,
        input: &FrameOverlayInput,
    ) -> Result<FrameOverlayLayer, String> {
        let mut active_positive_quotes: Vec<EdgeQuote> =
            Vec::with_capacity(input.active_quotes.len());
        let mut active_edge_set: BTreeSet<String> = BTreeSet::new();
        let mut active_zero_ids: Vec<String> = Vec::new();
        for q in &input.active_quotes {
            if q.is_positive() {
                active_edge_set.insert(q.edge_id.clone());
                active_positive_quotes.push(q.clone());
            } else {
                active_zero_ids.push(q.edge_id.clone());
            }
        }

        // Step 1: R-13 effective_disabled computation.
        // Explicit hard-blocked edges (withdrawn, suppressed_ever_priced_diff, raw_disabled)
        // ALWAYS win even if present in stale snapshots, whereas sibling expansion preserves
        // fresh positive quotes on other edges of the same pool (P0-C2).
        let mut explicit_hard_disabled: BTreeSet<String> = BTreeSet::new();
        explicit_hard_disabled.extend(input.withdrawn_edge_ids.iter().cloned());
        explicit_hard_disabled.extend(input.suppressed_ever_priced_diff_edge_ids.iter().cloned());
        explicit_hard_disabled.extend(input.raw_disabled_edge_ids.iter().cloned());
        for zid in &active_zero_ids {
            explicit_hard_disabled.insert(zid.clone());
        }

        let mut effective_disabled = expand_disabled_edges_preserving_fresh_quotes(
            &self.compiled.topology_index,
            &explicit_hard_disabled,
            &active_positive_quotes,
            input.include_execution_resources,
        );
        // Self-heal disabled edges (both per-frame AND active table self-heal generation `P0-06`)
        // remain blocked unless this frame received a fresh positive active R2 quote that is NOT
        // explicitly withdrawn/raw-disabled.
        for eid in &input.self_heal_disabled_edge_ids {
            if !active_edge_set.contains(eid) || explicit_hard_disabled.contains(eid) {
                effective_disabled.insert(eid.clone());
            }
        }
        if let Some(eff_state) = self.load_effective_state() {
            for &slot in eff_state.disabled_slots.iter() {
                if let Some(eid) = self.slot_edge_id(slot) {
                    if !active_edge_set.contains(eid) || explicit_hard_disabled.contains(eid) {
                        effective_disabled.insert(eid.to_string());
                    }
                }
            }
        }
        // R-13: Base disabled and dormant standby edges ALREADY have `has_value == false` in
        // `JointSessionState::edges()` and are referenced O(1) via `base_disabled_edge_ids` /
        // `standby_edge_ids`. Only project passive quotes touching them into dynamic
        // `effective_disabled` so `filter_passive_edges_against_active` drops them identically as
        // `DroppedDisabled` without cloning tens of thousands of base-disabled `String`s per frame!
        for q in &input.passive_quotes {
            if self.is_base_disabled_or_standby(&q.edge_id)
                && (!active_edge_set.contains(&q.edge_id)
                    || explicit_hard_disabled.contains(&q.edge_id))
            {
                effective_disabled.insert(q.edge_id.clone());
            }
        }

        // Step 2: Passive conflict filtering against active R2 edges (`filter_passive_edges_against_active`).
        let pfilter = filter_passive_edges_against_active(
            &self.compiled.topology_index,
            &active_edge_set,
            &input.passive_quotes,
            &effective_disabled,
        );
        let effective_disabled = pfilter.disabled_after_passive;

        // Step 3: Build incident base quotes slice ONLY when any touched overlay token lacks a base mark
        // (O(deg(unmarked_tokens)), avoiding an O(|E|) scan over 178k base edges per hot frame!).
        let mut unmarked_incident_tokens: Vec<u32> = Vec::new();
        let mut seen_unmarked: HashSet<Address> = HashSet::new();
        for q in active_positive_quotes.iter().chain(pfilter.admitted.iter()) {
            if let Some(rec) = self.compiled.topology_index.get_edge(&q.edge_id) {
                for tok in [rec.token_in, rec.token_out] {
                    if !self.base_marks.contains_key(&tok) && seen_unmarked.insert(tok) {
                        if let Some(tid) = self.token_id(&tok) {
                            unmarked_incident_tokens.push(tid);
                        }
                    }
                }
            }
        }
        let extra_marks = if unmarked_incident_tokens.is_empty() {
            BTreeMap::new()
        } else {
            let mut incident_base_quotes: Vec<EdgeQuote> = Vec::new();
            let mut seen_slots: HashSet<u32> = HashSet::new();
            for tid in unmarked_incident_tokens {
                let t = tid as usize;
                if let Some(outs) = self.compiled.all_out.get(t) {
                    for &slot in outs {
                        if seen_slots.insert(slot) {
                            if let Some(eid) = self.slot_edge_id(slot) {
                                if self.is_base_disabled_or_standby(eid)
                                    && !active_edge_set.contains(eid)
                                {
                                    continue;
                                }
                                if let Some((amt_in, amt_out)) = self.base_quote_by_slot(slot) {
                                    incident_base_quotes.push(EdgeQuote::new(eid, amt_in, amt_out));
                                }
                            }
                        }
                    }
                }
                if let Some(ins) = self.compiled.all_in.get(t) {
                    for &slot in ins {
                        if seen_slots.insert(slot) {
                            if let Some(eid) = self.slot_edge_id(slot) {
                                if self.is_base_disabled_or_standby(eid)
                                    && !active_edge_set.contains(eid)
                                {
                                    continue;
                                }
                                if let Some((amt_in, amt_out)) = self.base_quote_by_slot(slot) {
                                    incident_base_quotes.push(EdgeQuote::new(eid, amt_in, amt_out));
                                }
                            }
                        }
                    }
                }
            }
            derive_bidirectional_extra_marks(
                &self.compiled.topology_index,
                &self.base_marks,
                &active_positive_quotes,
                &incident_base_quotes,
                &effective_disabled,
                &self.public_quote_edge_ids,
            )
        };

        // Step 4: Evaluate active + passive quotes -> exact 0-wei AdmittedOverlayEdge + enumTable facts.
        let mut enum_table_facts: Vec<RecordedEnumTableEdgeFact> = Vec::with_capacity(
            input.active_quotes.len()
                + pfilter.admitted.len()
                + pfilter.dropped_conflict_active.len()
                + pfilter.dropped_disabled.len()
                + pfilter.dropped_zero_quote.len(),
        );
        let mut admitted_edges: Vec<AdmittedOverlayEdge> =
            Vec::with_capacity(active_positive_quotes.len() + pfilter.admitted.len());
        let mut admitted_by_edge_id: HashMap<String, usize> =
            HashMap::with_capacity(active_positive_quotes.len() + pfilter.admitted.len());
        let mut active_quote_map: HashMap<String, (U256, U256)> =
            HashMap::with_capacity(active_positive_quotes.len());
        let mut touched_instance_keys: HashSet<String> = HashSet::new();

        for (role, role_mask, quotes) in [
            (RecordedEnumTableRole::Active, 1u8, input.active_quotes.as_slice()),
            (RecordedEnumTableRole::Passive, 2u8, pfilter.admitted.as_slice()),
        ] {
            for q in quotes {
                if role_mask == 1 && q.is_positive() && !effective_disabled.contains(&q.edge_id) {
                    active_quote_map.insert(q.edge_id.clone(), (q.amount_in, q.amount_out));
                }
                if let Some(rec) = self.compiled.topology_index.get_edge(&q.edge_id) {
                    touched_instance_keys.insert(rec.instance_key.clone());
                }
                let slot_opt = self.edge_slot(&q.edge_id);
                let val_status = evaluate_overlay_edge_valuation(
                    &self.compiled.topology_index,
                    q,
                    slot_opt.is_some(),
                    &effective_disabled,
                    self.base_quote(&q.edge_id),
                    &self.base_marks,
                    &extra_marks,
                );
                let (rec_status, improved_opt) = match &val_status {
                    EdgeValuationStatus::Admitted { improved, .. } => {
                        (RecordedEnumTableStatus::Admitted, Some(*improved))
                    }
                    EdgeValuationStatus::DroppedDisabled => {
                        (RecordedEnumTableStatus::DroppedDisabled, None)
                    }
                    EdgeValuationStatus::DroppedNoSlot => {
                        (RecordedEnumTableStatus::DroppedNoSlot, None)
                    }
                    EdgeValuationStatus::DroppedUnvalued { improved } => {
                        (RecordedEnumTableStatus::DroppedUnvalued, Some(*improved))
                    }
                    EdgeValuationStatus::DroppedConflictActive => {
                        (RecordedEnumTableStatus::DroppedConflictActive, None)
                    }
                    EdgeValuationStatus::DroppedZeroQuote => {
                        (RecordedEnumTableStatus::DroppedZeroQuote, None)
                    }
                };
                enum_table_facts.push(RecordedEnumTableEdgeFact {
                    edge_id: q.edge_id.clone(),
                    role,
                    status: rec_status,
                    improved: improved_opt,
                });

                if let (
                    Some(slot),
                    EdgeValuationStatus::Admitted {
                        val_num,
                        val_den,
                        val_float,
                        quote_float,
                        improved,
                    },
                ) = (slot_opt, val_status)
                {
                    let idx = admitted_edges.len();
                    admitted_by_edge_id.insert(q.edge_id.clone(), idx);
                    admitted_edges.push(AdmittedOverlayEdge {
                        slot,
                        edge_id: q.edge_id.clone(),
                        role_mask,
                        amount_in: q.amount_in,
                        amount_out: q.amount_out,
                        val_num,
                        val_den,
                        val_float,
                        quote_float,
                        improved,
                    });
                }
            }
        }

        for (status, list) in [
            (
                RecordedEnumTableStatus::DroppedConflictActive,
                &pfilter.dropped_conflict_active,
            ),
            (
                RecordedEnumTableStatus::DroppedDisabled,
                &pfilter.dropped_disabled,
            ),
            (
                RecordedEnumTableStatus::DroppedZeroQuote,
                &pfilter.dropped_zero_quote,
            ),
        ] {
            for eid in list {
                enum_table_facts.push(RecordedEnumTableEdgeFact {
                    edge_id: eid.clone(),
                    role: RecordedEnumTableRole::Passive,
                    status,
                    improved: None,
                });
            }
        }

        let admitted_slot_set: HashSet<u32> = admitted_edges.iter().map(|e| e.slot).collect();
        let mut disabled_slots: Vec<u32> = {
            let guard = self.session.read().unwrap_or_else(|e| e.into_inner());
            let base_edges = guard.edges();
            let slot_active = guard.slot_active();
            effective_disabled
                .iter()
                .filter_map(|eid| self.edge_slot(eid))
                .filter(|&slot| {
                    let idx = slot as usize;
                    !admitted_slot_set.contains(&slot)
                        && idx < base_edges.len()
                        && slot_active[idx]
                        && base_edges[idx].has_value
                })
                .collect()
        };
        disabled_slots.sort_unstable();
        disabled_slots.dedup();

        Ok(FrameOverlayLayer {
            base_revision: self.base_revision,
            effective_disabled,
            base_disabled_edge_ids: Arc::clone(&self.base_disabled_edge_ids),
            standby_edge_ids: Arc::clone(&self.standby_edge_ids),
            disabled_slots,
            extra_marks,
            admitted_edges,
            admitted_by_edge_id,
            active_quote_map,
            touched_instance_keys,
            enum_table_facts,
            has_passive: !pfilter.admitted.is_empty(),
        })
    }

    /// `C12.3C-1` `P4`: Zero-serde `u32`-slot overlay construction taking pre-resolved slot quotes
    /// and slot disabled sets directly without per-frame `String` hashing/cloning or `BigUint` heap
    /// allocations, using generation-stamped thread-local scratch & stack limb arithmetic.
    ///
    /// Guarantees 100.00% bit-exact parity vs [`Self::build_frame_overlay`] + `UnifiedSeedPlanner`
    /// (`indices`, `has_value`, `val_float`, `quote_float`, `role_mask`, `bigint_words`, `bigint_offsets`,
    /// `disabled_slots`, `admitted_edges`).
    pub fn build_frame_overlay_from_slots(
        &self,
        input: &FrameSlotOverlayInput,
    ) -> Result<FrameSlotOverlayLayer, String> {
        let compiled = &self.compiled;
        let edge_count = compiled.edge_specs.len();
        let res_count = compiled.res_is_exec_only.len();
        let token_count = compiled.token_addrs.len();

        let eff_state_disabled = self
            .load_effective_state()
            .map(|e| Arc::clone(&e.disabled_slots));

        SLOT_OVERLAY_SCRATCH.with(|cell| {
            let mut sc = cell.borrow_mut();
            let gen = sc.begin(edge_count, res_count, token_count);

            // Step 1: Mark explicit hard-disabled slots (`withdrawn`, `suppressed_ever_priced_diff`,
            // `raw_disabled`, and zero active quotes) and positive active slots.
            for &s in input
                .withdrawn_slots
                .iter()
                .chain(input.suppressed_ever_priced_diff_slots.iter())
                .chain(input.raw_disabled_slots.iter())
            {
                let su = s as usize;
                if su < edge_count {
                    sc.explicit_dis[su] = gen;
                }
            }
            for q in &input.active_quotes {
                let su = q.slot as usize;
                if su >= edge_count {
                    continue;
                }
                if q.is_positive() {
                    sc.active_pos[su] = gen;
                } else {
                    sc.explicit_dis[su] = gen;
                }
            }

            // Step 2: Expand explicit hard-disabled slots across shared physical/execution resources
            // (exact bit-for-bit mirror of `expand_disabled_edges_preserving_fresh_quotes`).
            let expand_seed_slot = |seed_slot: u32, sc: &mut SlotOverlayScratch| {
                let su = seed_slot as usize;
                if su >= edge_count {
                    return;
                }
                if sc.eff_dis[su] != gen {
                    sc.eff_dis[su] = gen;
                    sc.eff_dis_list.push(seed_slot);
                }
                let inst_id = compiled.slot_inst_res_id[su];
                if sc.visited_res[inst_id as usize] != gen {
                    sc.visited_res[inst_id as usize] = gen;
                    let r0 = compiled.res_to_slots_offsets[inst_id as usize] as usize;
                    let r1 = compiled.res_to_slots_offsets[inst_id as usize + 1] as usize;
                    for &sib in &compiled.res_to_slots[r0..r1] {
                        let sib_u = sib as usize;
                        if sc.eff_dis[sib_u] != gen {
                            sc.eff_dis[sib_u] = gen;
                            sc.eff_dis_list.push(sib);
                        }
                    }
                }
                let o0 = compiled.slot_res_offsets[su] as usize;
                let o1 = compiled.slot_res_offsets[su + 1] as usize;
                for &r_id in &compiled.slot_res_ids[o0..o1] {
                    if r_id == inst_id {
                        continue;
                    }
                    if !input.include_execution_resources
                        && compiled.res_is_exec_only[r_id as usize]
                    {
                        continue;
                    }
                    if sc.visited_res[r_id as usize] != gen {
                        sc.visited_res[r_id as usize] = gen;
                        let r0 = compiled.res_to_slots_offsets[r_id as usize] as usize;
                        let r1 = compiled.res_to_slots_offsets[r_id as usize + 1] as usize;
                        for &sib in &compiled.res_to_slots[r0..r1] {
                            let sib_u = sib as usize;
                            if sc.eff_dis[sib_u] != gen {
                                sc.eff_dis[sib_u] = gen;
                                sc.eff_dis_list.push(sib);
                            }
                        }
                    }
                }
            };
            for &s in input
                .withdrawn_slots
                .iter()
                .chain(input.suppressed_ever_priced_diff_slots.iter())
                .chain(input.raw_disabled_slots.iter())
            {
                expand_seed_slot(s, &mut sc);
            }
            for q in &input.active_quotes {
                if !q.is_positive() {
                    expand_seed_slot(q.slot, &mut sc);
                }
            }
            // Preserve fresh positive active quotes unless that exact slot is explicitly hard-disabled!
            for q in &input.active_quotes {
                let su = q.slot as usize;
                if q.is_positive() && su < edge_count && sc.explicit_dis[su] != gen {
                    sc.eff_dis[su] = 0;
                }
            }

            // Step 3: Self-heal disabled slots (per-frame + active EffectiveClosureState).
            for &s in &input.self_heal_disabled_slots {
                let su = s as usize;
                if su < edge_count
                    && (sc.active_pos[su] != gen || sc.explicit_dis[su] == gen)
                    && sc.eff_dis[su] != gen
                {
                    sc.eff_dis[su] = gen;
                    sc.eff_dis_list.push(s);
                }
            }
            if let Some(ref eff_dis_slots) = eff_state_disabled {
                for &s in eff_dis_slots.iter() {
                    let su = s as usize;
                    if su < edge_count
                        && (sc.active_pos[su] != gen || sc.explicit_dis[su] == gen)
                        && sc.eff_dis[su] != gen
                    {
                        sc.eff_dis[su] = gen;
                        sc.eff_dis_list.push(s);
                    }
                }
            }

            // Step 4: Project passive quotes touching base_disabled / standby into `eff_dis`.
            for pq in &input.passive_quotes {
                let su = pq.slot as usize;
                if su < edge_count
                    && (self.slot_flags[su] & (SLOT_FLAG_BASE_DISABLED | SLOT_FLAG_STANDBY)) != 0
                    && (sc.active_pos[su] != gen || sc.explicit_dis[su] == gen)
                    && sc.eff_dis[su] != gen
                {
                    sc.eff_dis[su] = gen;
                    sc.eff_dis_list.push(pq.slot);
                }
            }

            // Step 5: Mark active instance_key + resource IDs for passive conflict filtering
            // (exact bit-for-bit mirror of `filter_passive_edges_against_active`).
            for q in &input.active_quotes {
                let su = q.slot as usize;
                if !q.is_positive() || su >= edge_count {
                    continue;
                }
                let inst_id = compiled.slot_inst_res_id[su] as usize;
                sc.active_inst_res[inst_id] = gen;
                let o0 = compiled.slot_res_offsets[su] as usize;
                let o1 = compiled.slot_res_offsets[su + 1] as usize;
                for &r_id in &compiled.slot_res_ids[o0..o1] {
                    sc.active_res[r_id as usize] = gen;
                }
            }

            for (pq_idx, pq) in input.passive_quotes.iter().enumerate() {
                let su = pq.slot as usize;
                if !pq.is_positive() || su >= edge_count {
                    continue;
                }
                if sc.active_pos[su] == gen {
                    continue;
                }
                if sc.eff_dis[su] == gen {
                    continue;
                }
                let inst_id = compiled.slot_inst_res_id[su] as usize;
                let mut conflicts = sc.active_inst_res[inst_id] == gen;
                if !conflicts {
                    let o0 = compiled.slot_res_offsets[su] as usize;
                    let o1 = compiled.slot_res_offsets[su + 1] as usize;
                    for &r_id in &compiled.slot_res_ids[o0..o1] {
                        if sc.active_res[r_id as usize] == gen {
                            conflicts = true;
                            break;
                        }
                    }
                }
                if conflicts {
                    if sc.eff_dis[su] != gen {
                        sc.eff_dis[su] = gen;
                        sc.eff_dis_list.push(pq.slot);
                    }
                    continue;
                }
                sc.admitted_passive_idx.push(pq_idx);
            }

            // Step 6: Check if ANY endpoint token lacks a base WETH mark (99.9% fast path = empty!).
            for q in &input.active_quotes {
                let su = q.slot as usize;
                if !q.is_positive() || su >= edge_count {
                    continue;
                }
                for tid in [compiled.from_vec[su], compiled.to_vec[su]] {
                    let tu = tid as usize;
                    if self.marks_by_tid[tu].is_none() && sc.seen_unmarked_tid[tu] != gen {
                        sc.seen_unmarked_tid[tu] = gen;
                        sc.unmarked_tids.push(tid);
                    }
                }
            }
            for i in 0..sc.admitted_passive_idx.len() {
                let pq_idx = sc.admitted_passive_idx[i];
                let su = input.passive_quotes[pq_idx].slot as usize;
                for tid in [compiled.from_vec[su], compiled.to_vec[su]] {
                    let tu = tid as usize;
                    if self.marks_by_tid[tu].is_none() && sc.seen_unmarked_tid[tu] != gen {
                        sc.seen_unmarked_tid[tu] = gen;
                        sc.unmarked_tids.push(tid);
                    }
                }
            }

            let mut extra_marks_by_tid: FxHashMap<u32, PackedMark> = FxHashMap::default();
            let mut extra_mark_words: Vec<u32> = Vec::new();
            if !sc.unmarked_tids.is_empty() {
                // Rare unmarked fallback: delegate to exact `derive_bidirectional_extra_marks`
                // so transient bidirectional extra marks are 100% bit-exact identical!
                let mut eff_dis_str: BTreeSet<String> = BTreeSet::new();
                for &s in &sc.eff_dis_list {
                    if sc.eff_dis[s as usize] == gen {
                        eff_dis_str.insert(compiled.slot_to_edge_id[s as usize].clone());
                    }
                }
                let mut active_pos_eq: Vec<EdgeQuote> =
                    Vec::with_capacity(input.active_quotes.len());
                for q in &input.active_quotes {
                    let su = q.slot as usize;
                    if q.is_positive() && su < edge_count {
                        active_pos_eq.push(EdgeQuote::new(
                            &compiled.slot_to_edge_id[su],
                            q.amount_in,
                            q.amount_out,
                        ));
                    }
                }
                let mut incident_base_quotes: Vec<EdgeQuote> = Vec::new();
                let mut seen_inc: FxHashSet<u32> = FxHashSet::default();
                for &tid in &sc.unmarked_tids {
                    let t = tid as usize;
                    for adj in [compiled.all_out.get(t), compiled.all_in.get(t)]
                        .into_iter()
                        .flatten()
                    {
                        for &slot in adj {
                            if seen_inc.insert(slot) {
                                let su = slot as usize;
                                if (self.slot_flags[su]
                                    & (SLOT_FLAG_BASE_DISABLED | SLOT_FLAG_STANDBY))
                                    != 0
                                    && sc.active_pos[su] != gen
                                {
                                    continue;
                                }
                                if let Some((amt_in, amt_out)) = self.base_quote_by_slot(slot) {
                                    incident_base_quotes.push(EdgeQuote::new(
                                        &compiled.slot_to_edge_id[su],
                                        amt_in,
                                        amt_out,
                                    ));
                                }
                            }
                        }
                    }
                }
                let extra_marks = derive_bidirectional_extra_marks(
                    &compiled.topology_index,
                    &self.base_marks,
                    &active_pos_eq,
                    &incident_base_quotes,
                    &eff_dis_str,
                    &self.public_quote_edge_ids,
                );
                for (addr, mark) in &extra_marks {
                    if !mark.is_valid() {
                        continue;
                    }
                    if let Some(&tid) = compiled.token_addr_to_id.get(addr) {
                        let ns = extra_mark_words.len() as u32;
                        extra_mark_words.extend(mark.num.iter_u32_digits());
                        let ne = extra_mark_words.len() as u32;
                        let ds = extra_mark_words.len() as u32;
                        extra_mark_words.extend(mark.den.iter_u32_digits());
                        let de = extra_mark_words.len() as u32;
                        extra_marks_by_tid.insert(
                            tid,
                            PackedMark {
                                num: WordRange { start: ns, end: ne },
                                den: WordRange { start: ds, end: de },
                            },
                        );
                    }
                }
            }

            // Step 7: Evaluate active (`role_mask = 1`) + admitted passive (`role_mask = 2`) quotes
            // using stack-only limb arithmetic & pre-pack directly into flat `CompactJointOverlaySlices`!
            let est_admitted = input.active_quotes.len() + sc.admitted_passive_idx.len();
            let mut admitted_edges: Vec<AdmittedSlotOverlayEdge> =
                Vec::with_capacity(est_admitted);
            let mut indices: Vec<u32> = Vec::with_capacity(est_admitted + sc.eff_dis_list.len());
            let mut has_value: Vec<u8> = Vec::with_capacity(est_admitted + sc.eff_dis_list.len());
            let mut val_float: Vec<f64> = Vec::with_capacity(est_admitted + sc.eff_dis_list.len());
            let mut quote_float: Vec<f64> =
                Vec::with_capacity(est_admitted + sc.eff_dis_list.len());
            let mut role_mask_vec: Vec<u8> =
                Vec::with_capacity(est_admitted + sc.eff_dis_list.len());
            let mut bigint_words: Vec<u32> = Vec::with_capacity(est_admitted * 16);
            let mut bigint_offsets: Vec<u32> =
                Vec::with_capacity((est_admitted + sc.eff_dis_list.len()) * 4 + 1);

            let mut vn_tmp = [0u32; STACK_LIMB_CAP];
            let mut vn_buf = [0u32; STACK_LIMB_CAP];
            let mut vd_tmp = [0u32; STACK_LIMB_CAP];
            let mut vd_buf = [0u32; STACK_LIMB_CAP];

            let mut eval_and_pack = |q: SlotQuote, role_mask: u8, sc: &mut SlotOverlayScratch| {
                let su = q.slot as usize;
                if !q.is_positive()
                    || su >= edge_count
                    || sc.eff_dis[su] == gen
                    || !compiled.slot_conversion[su]
                {
                    return;
                }
                let improved = match self.base_quote_by_slot(q.slot) {
                    Some((b_in, b_out)) if !b_in.is_zero() && !b_out.is_zero() => {
                        U512::from(q.amount_out) * U512::from(b_in)
                            > U512::from(b_out) * U512::from(q.amount_in)
                    }
                    _ => true,
                };
                let (rn_buf, rn_len) = u256_to_le_u32_limbs(q.amount_out);
                let (rd_buf, rd_len) = u256_to_le_u32_limbs(q.amount_in);
                let rn_slice = &rn_buf[..rn_len];
                let rd_slice = &rd_buf[..rd_len];
                let qf = limbs_biguint_ratio_f64(rn_slice, rd_slice);
                if !qf.is_finite() || qf <= 0.0 {
                    return;
                }

                let from_tid = compiled.from_vec[su];
                let to_tid = compiled.to_vec[su];
                let resolve_mark = |tid: u32| -> Option<(&[u32], &[u32])> {
                    if let Some(m) = self.marks_by_tid[tid as usize] {
                        Some((
                            &self.mark_words[m.num.start as usize..m.num.end as usize],
                            &self.mark_words[m.den.start as usize..m.den.end as usize],
                        ))
                    } else if let Some(m) = extra_marks_by_tid.get(&tid) {
                        Some((
                            &extra_mark_words[m.num.start as usize..m.num.end as usize],
                            &extra_mark_words[m.den.start as usize..m.den.end as usize],
                        ))
                    } else {
                        None
                    }
                };

                let first_pack = sc.seen_packed[su] != gen;
                if first_pack {
                    sc.seen_packed[su] = gen;
                    indices.push(q.slot);
                    has_value.push(1);
                    quote_float.push(qf);
                    role_mask_vec.push(role_mask);
                    bigint_offsets.push(bigint_words.len() as u32);
                    bigint_words.extend_from_slice(rn_slice);
                    bigint_offsets.push(bigint_words.len() as u32);
                    bigint_words.extend_from_slice(rd_slice);
                    bigint_offsets.push(bigint_words.len() as u32);
                }

                let vn_start = bigint_words.len() as u32;
                let (vf, has_val, vn_end, vd_start, vd_end) =
                    match (resolve_mark(from_tid), resolve_mark(to_tid)) {
                        (Some((m_in_num, m_in_den)), Some((m_out_num, m_out_den))) => {
                            let vn_bound = rn_len + m_out_num.len() + m_in_den.len();
                            let vd_bound = rd_len + m_out_den.len() + m_in_num.len();
                            if vn_bound <= STACK_LIMB_CAP && vd_bound <= STACK_LIMB_CAP {
                                let t1 = mul_u32_limbs(rn_slice, m_out_num, &mut vn_tmp);
                                let vn_len = mul_u32_limbs(&vn_tmp[..t1], m_in_den, &mut vn_buf);
                                let t2 = mul_u32_limbs(rd_slice, m_out_den, &mut vd_tmp);
                                let vd_len = mul_u32_limbs(&vd_tmp[..t2], m_in_num, &mut vd_buf);
                                let vn_slice = &vn_buf[..vn_len];
                                let vd_slice = &vd_buf[..vd_len];
                                let vf_raw = limbs_biguint_ratio_f64(vn_slice, vd_slice);
                                let vf = if vf_raw.is_finite() && vf_raw > 0.0 {
                                    vf_raw
                                } else {
                                    0.0
                                };
                                let hv = vn_len > 0 && vd_len > 0;
                                if first_pack {
                                    if hv {
                                        bigint_words.extend_from_slice(vn_slice);
                                        let vne = bigint_words.len() as u32;
                                        bigint_offsets.push(vne);
                                        bigint_words.extend_from_slice(vd_slice);
                                        let vde = bigint_words.len() as u32;
                                        (vf, true, vne, vne, vde)
                                    } else {
                                        bigint_offsets.push(vn_start);
                                        (0.0, false, vn_start, vn_start, vn_start)
                                    }
                                } else {
                                    (vf, hv, vn_start, vn_start, vn_start)
                                }
                            } else {
                                let vn = BigUint::from_slice(rn_slice)
                                    * BigUint::from_slice(m_out_num)
                                    * BigUint::from_slice(m_in_den);
                                let vd = BigUint::from_slice(rd_slice)
                                    * BigUint::from_slice(m_out_den)
                                    * BigUint::from_slice(m_in_num);
                                let vf_raw = biguint_ratio_f64(&vn, &vd);
                                let vf = if vf_raw.is_finite() && vf_raw > 0.0 {
                                    vf_raw
                                } else {
                                    0.0
                                };
                                let hv = vn.bits() > 0 && vd.bits() > 0;
                                if first_pack {
                                    if hv {
                                        bigint_words.extend(vn.iter_u32_digits());
                                        let vne = bigint_words.len() as u32;
                                        bigint_offsets.push(vne);
                                        bigint_words.extend(vd.iter_u32_digits());
                                        let vde = bigint_words.len() as u32;
                                        (vf, true, vne, vne, vde)
                                    } else {
                                        bigint_offsets.push(vn_start);
                                        (0.0, false, vn_start, vn_start, vn_start)
                                    }
                                } else {
                                    (vf, hv, vn_start, vn_start, vn_start)
                                }
                            }
                        }
                        _ => {
                            if first_pack {
                                bigint_offsets.push(vn_start);
                            }
                            (0.0, false, vn_start, vn_start, vn_start)
                        }
                    };
                if first_pack {
                    val_float.push(vf);
                }
                admitted_edges.push(AdmittedSlotOverlayEdge {
                    slot: q.slot,
                    role_mask,
                    amount_in: q.amount_in,
                    amount_out: q.amount_out,
                    val_float: vf,
                    quote_float: qf,
                    improved,
                    has_val,
                    val_num_range: (vn_start, vn_end),
                    val_den_range: (vd_start, vd_end),
                });
            };

            for &q in &input.active_quotes {
                eval_and_pack(q, 1u8, &mut sc);
            }
            let passive_count = sc.admitted_passive_idx.len();
            for i in 0..passive_count {
                let pq = input.passive_quotes[sc.admitted_passive_idx[i]];
                eval_and_pack(pq, 2u8, &mut sc);
            }

            // Step 8: Collect sorted unique `effective_disabled_slots` & `disabled_slots`, and append
            // disabled slots to the packed overlay slices (exact match to `plan_overlay_anchors_from_slots`!).
            let mut effective_disabled_slots: Vec<u32> = sc
                .eff_dis_list
                .iter()
                .copied()
                .filter(|&s| sc.eff_dis[s as usize] == gen)
                .collect();
            effective_disabled_slots.sort_unstable();
            effective_disabled_slots.dedup();

            let disabled_slots: Vec<u32> = {
                let guard = self.session.read().unwrap_or_else(|e| e.into_inner());
                let base_edges = guard.edges();
                let slot_active = guard.slot_active();
                effective_disabled_slots
                    .iter()
                    .copied()
                    .filter(|&slot| {
                        let su = slot as usize;
                        sc.seen_packed[su] != gen
                            && su < base_edges.len()
                            && slot_active[su]
                            && base_edges[su].has_value
                    })
                    .collect()
            };

            for &slot in &disabled_slots {
                indices.push(slot);
                has_value.push(0);
                val_float.push(1.0);
                quote_float.push(0.0);
                role_mask_vec.push(0);
                let pos = bigint_words.len() as u32;
                bigint_offsets.push(pos);
                bigint_offsets.push(pos);
                bigint_offsets.push(pos);
                bigint_offsets.push(pos);
            }
            bigint_offsets.push(bigint_words.len() as u32);

            Ok(FrameSlotOverlayLayer {
                base_revision: self.base_revision,
                admitted_edges,
                disabled_slots,
                effective_disabled_slots,
                has_passive: passive_count > 0,
                indices,
                has_value,
                val_float,
                quote_float,
                role_mask: role_mask_vec,
                bigint_words,
                bigint_offsets,
            })
        })
    }

    /// Reads the effective outgoing/incoming edge slot IDs for `tok_id` under an optional
    /// [`FrameOverlayLayer`] directly from static adjacency + `admitted_edges` / `disabled_slots`.
    pub fn effective_adj_edge_ids(
        &self,
        reverse: bool,
        tok_id: u32,
        overlay: Option<&FrameOverlayLayer>,
    ) -> Vec<u32> {
        let guard = self.session.read().unwrap_or_else(|e| e.into_inner());
        let base_edges = guard.edges();
        let slot_active = guard.slot_active();
        let all_ids = if reverse {
            guard.all_in().get(tok_id as usize)
        } else {
            guard.all_out().get(tok_id as usize)
        };
        let Some(all_ids) = all_ids else {
            return Vec::new();
        };

        let mut admitted_slots: FxHashSet<u32> = FxHashSet::default();
        let mut disabled_slots: FxHashSet<u32> = FxHashSet::default();
        if let Some(ov) = overlay {
            for adm in &ov.admitted_edges {
                admitted_slots.insert(adm.slot);
            }
            for &s in &ov.disabled_slots {
                disabled_slots.insert(s);
            }
        }

        let mut out = Vec::with_capacity(all_ids.len());
        for &slot in all_ids {
            let idx = slot as usize;
            if idx >= base_edges.len() || !slot_active[idx] {
                continue;
            }
            if admitted_slots.contains(&slot) {
                out.push(slot);
            } else if disabled_slots.contains(&slot) {
                continue;
            } else if base_edges[idx].has_value {
                out.push(slot);
            }
        }
        out
    }

    /// Computes exact spread in basis points from rational `(num, den)`.
    #[inline]
    pub fn spread_bps_from_ratio(num: &BigUint, den: &BigUint) -> f64 {
        if den.bits() == 0 || num <= den {
            return 0.0;
        }
        let diff = (num - den) * BigUint::from(10_000u32);
        let bps = biguint_ratio_f64(&diff, den);
        if bps.is_finite() {
            bps
        } else {
            f64::MAX
        }
    }
}

/// Exact fixed-point lossless 2-Pool-Core peeling over directed conversion edges.
///
/// A token `v` survives iff among currently alive conversion edges there exists either:
/// - two resource-disjoint self-loops on `v`, OR
/// - an incoming edge `e_in` (`u -> v`) and an outgoing edge `e_out` (`v -> w`) whose
///   physical/conflict pool resource sets are strictly disjoint.
///
/// 100% lossless for every simple cycle of length `>= 2` with `allow_repeated_pools == false`
/// (including `allow_protocol_repeats` 4-hop ERC-4626 cycles and dynamic R2 overlays).
fn compute_lossless_two_pool_core(
    from_vec: &[u32],
    to_vec: &[u32],
    pool_vec: &[u32],
    extra_offsets: &[u32],
    extra_pools: &[u32],
    specs: &[UnifiedEdgeSpec],
    tokens_len: usize,
) -> Vec<bool> {
    let m = specs.len();
    let mut edge_alive = vec![false; m];
    if m == 0 || tokens_len == 0 {
        return edge_alive;
    }

    let mut in_edges: Vec<Vec<usize>> = vec![Vec::new(); tokens_len];
    let mut out_edges: Vec<Vec<usize>> = vec![Vec::new(); tokens_len];
    let mut self_edges: Vec<Vec<usize>> = vec![Vec::new(); tokens_len];

    for (i, spec) in specs.iter().enumerate() {
        if !spec.conversion {
            continue;
        }
        edge_alive[i] = true;
        let u = from_vec[i] as usize;
        let v = to_vec[i] as usize;
        if u == v {
            self_edges[u].push(i);
        } else {
            out_edges[u].push(i);
            in_edges[v].push(i);
        }
    }

    let edges_overlap = |a: usize, b: usize| -> bool {
        let pa = pool_vec[a];
        let pb = pool_vec[b];
        if pa == pb {
            return true;
        }
        let ea_s = extra_offsets[a] as usize;
        let ea_e = extra_offsets[a + 1] as usize;
        let eb_s = extra_offsets[b] as usize;
        let eb_e = extra_offsets[b + 1] as usize;
        if ea_s == ea_e && eb_s == eb_e {
            return false;
        }
        let ea = &extra_pools[ea_s..ea_e];
        let eb = &extra_pools[eb_s..eb_e];
        if ea.contains(&pb) || eb.contains(&pa) {
            return true;
        }
        ea.iter().any(|r| eb.contains(r))
    };

    let mut token_alive = vec![true; tokens_len];
    let mut witness_a: Vec<usize> = vec![usize::MAX; tokens_len];
    let mut witness_b: Vec<usize> = vec![usize::MAX; tokens_len];

    let check_survives = |v: usize,
                          edge_alive: &[bool],
                          witness_a: &mut [usize],
                          witness_b: &mut [usize]|
     -> bool {
        let wa = witness_a[v];
        let wb = witness_b[v];
        if wa != usize::MAX && wb != usize::MAX && edge_alive[wa] && edge_alive[wb] {
            return true;
        }
        let selfs = &self_edges[v];
        if selfs.len() >= 2 {
            for (i, &s1) in selfs.iter().enumerate() {
                if !edge_alive[s1] {
                    continue;
                }
                for &s2 in &selfs[(i + 1)..] {
                    if edge_alive[s2] && !edges_overlap(s1, s2) {
                        witness_a[v] = s1;
                        witness_b[v] = s2;
                        return true;
                    }
                }
            }
        }
        let ins = &in_edges[v];
        let outs = &out_edges[v];
        if ins.is_empty() || outs.is_empty() {
            return false;
        }
        // Fast O(deg) witness search: test first live incoming edge against all live outgoing,
        // then first live outgoing against all live incoming (covers 99.9% of single-resource pools!).
        let mut first_in = usize::MAX;
        for &ei in ins {
            if edge_alive[ei] {
                first_in = ei;
                break;
            }
        }
        if first_in == usize::MAX {
            return false;
        }
        let mut first_out = usize::MAX;
        for &eo in outs {
            if !edge_alive[eo] {
                continue;
            }
            if first_out == usize::MAX {
                first_out = eo;
            }
            if !edges_overlap(first_in, eo) {
                witness_a[v] = first_in;
                witness_b[v] = eo;
                return true;
            }
        }
        if first_out == usize::MAX {
            return false;
        }
        for &ei in ins {
            if ei != first_in && edge_alive[ei] && !edges_overlap(ei, first_out) {
                witness_a[v] = ei;
                witness_b[v] = first_out;
                return true;
            }
        }
        // Slow fallback only if multi-resource edges overlap both first_in and first_out.
        for &ei in ins {
            if ei == first_in || !edge_alive[ei] {
                continue;
            }
            for &eo in outs {
                if eo == first_out || !edge_alive[eo] {
                    continue;
                }
                if !edges_overlap(ei, eo) {
                    witness_a[v] = ei;
                    witness_b[v] = eo;
                    return true;
                }
            }
        }
        false
    };

    let mut queue: std::collections::VecDeque<usize> = (0..tokens_len).collect();
    let mut in_queue = vec![true; tokens_len];

    while let Some(v) = queue.pop_front() {
        in_queue[v] = false;
        if !token_alive[v] {
            continue;
        }
        if !check_survives(v, &edge_alive, &mut witness_a, &mut witness_b) {
            token_alive[v] = false;
            for &s in &self_edges[v] {
                edge_alive[s] = false;
            }
            for &ei in &in_edges[v] {
                if edge_alive[ei] {
                    edge_alive[ei] = false;
                    let u = from_vec[ei] as usize;
                    if token_alive[u] && !in_queue[u] {
                        in_queue[u] = true;
                        queue.push_back(u);
                    }
                }
            }
            for &eo in &out_edges[v] {
                if edge_alive[eo] {
                    edge_alive[eo] = false;
                    let w = to_vec[eo] as usize;
                    if token_alive[w] && !in_queue[w] {
                        in_queue[w] = true;
                        queue.push_back(w);
                    }
                }
            }
        }
    }

    edge_alive
}

#[cfg(test)]
mod c12_3c_table_tests {
    use super::*;
    use alloy_primitives::{address, B256};
    use mev_contracts::snapshot::{EdgeQuoteEntry, QuoteOverlay, StaticEdgeRecord};

    const WETH: Address = address!("c02aaa39b223fe8d0a0e5c4f27ead9083c756cc2");

    fn test_tok(i: u16) -> Address {
        let mut b = [0u8; 20];
        b[18] = (i >> 8) as u8;
        b[19] = (i & 0xff) as u8;
        Address::from(b)
    }

    fn test_pool(i: u32) -> Address {
        let mut b = [0u8; 20];
        b[0] = 0x77;
        b[16..20].copy_from_slice(&i.to_be_bytes());
        Address::from(b)
    }

    fn assert_tables_bit_identical(a: &UnifiedEnumTable, b: &UnifiedEnumTable, label: &str) {
        let ca = a.load_closure().expect("closure a");
        let cb = b.load_closure().expect("closure b");
        assert!(
            ca.is_bit_identical(&cb),
            "{label}: FrozenClosureTable must be 100% bit-identical to full build"
        );
        let sa = a.session().read().unwrap();
        let sb = b.session().read().unwrap();
        assert_eq!(sa.edges().len(), sb.edges().len());
        let wa = sa.bigint_words();
        let wb = sb.bigint_words();
        for (slot, (ea, eb)) in sa.edges().iter().zip(sb.edges().iter()).enumerate() {
            assert_eq!(ea.from, eb.from, "{label} slot {slot} from");
            assert_eq!(ea.to, eb.to, "{label} slot {slot} to");
            assert_eq!(ea.pool, eb.pool, "{label} slot {slot} pool");
            assert_eq!(ea.has_value, eb.has_value, "{label} slot {slot} has_value");
            assert_eq!(ea.has_val, eb.has_val, "{label} slot {slot} has_val");
            assert_eq!(ea.is_protocol, eb.is_protocol, "{label} slot {slot} is_protocol");
            assert_eq!(
                ea.val_float.to_bits(),
                eb.val_float.to_bits(),
                "{label} slot {slot} val_float"
            );
            assert_eq!(
                ea.quote_float.to_bits(),
                eb.quote_float.to_bits(),
                "{label} slot {slot} quote_float"
            );
            assert_eq!(
                ea.val_exact_only, eb.val_exact_only,
                "{label} slot {slot} val_exact_only"
            );
            assert_eq!(
                ea.quote_exact_only, eb.quote_exact_only,
                "{label} slot {slot} quote_exact_only"
            );
            if ea.has_value {
                assert_eq!(ea.rate_n.load(wa), eb.rate_n.load(wb), "{label} slot {slot} rate_n");
                assert_eq!(ea.rate_d.load(wa), eb.rate_d.load(wb), "{label} slot {slot} rate_d");
                assert_eq!(ea.val_n.load(wa), eb.val_n.load(wb), "{label} slot {slot} val_n");
                assert_eq!(ea.val_d.load(wa), eb.val_d.load(wb), "{label} slot {slot} val_d");
            }
        }
        assert_eq!(
            a.base_quotes(),
            b.base_quotes(),
            "{label}: lazy base_quotes() must match full build"
        );
    }

    #[test]
    fn c12_3c_p5_rebuild_next_block_from_prev_is_bit_identical_to_full_build() {
        let n_tokens = 12usize;
        let tokens: Vec<Address> = (0..n_tokens)
            .map(|i| if i == 0 { WETH } else { test_tok(i as u16) })
            .collect();
        let mut static_edges = Vec::new();
        let mut btree_quotes = BTreeMap::new();
        let mut p_id = 1u32;
        for i in 0..n_tokens {
            for step in 1..=4 {
                let j = (i + step) % n_tokens;
                let eid = format!("p5-e-{i}-{j}-{p_id}");
                let ik = format!("p5-pool-{p_id}");
                static_edges.push(StaticEdgeRecord {
                    edge_id: eid.clone(),
                    pool_address: test_pool(p_id),
                    instance_key: ik.clone(),
                    token_in: tokens[i],
                    token_out: tokens[j],
                    state_resource_key: ik.clone(),
                    conflict_resources: vec![ik],
                    is_standby: p_id == 7,
                    is_protocol: p_id.is_multiple_of(9),
                    conversion: true,
                    leaves_standing_position: false,
                    slot_kind: "dex".to_string(),
                    protocol_action: None,
                    edge_kind: "swap".to_string(),
                });
                btree_quotes.insert(
                    eid,
                    EdgeQuoteEntry {
                        amount_in_raw: U256::from(1_000_000_000_000_000_000u128),
                        amount_out_raw: U256::from(
                            995_000_000_000_000_000u128 + (p_id as u128) * 200_000_000_000_000,
                        ),
                    },
                );
                p_id += 1;
            }
        }
        let topo = StaticTopology::build(1, "p5-test", B256::ZERO, static_edges);
        let mut marks1 = BTreeMap::new();
        for (i, &t) in tokens.iter().enumerate() {
            if i == n_tokens - 1 {
                continue; // leave last token unmarked to test unvalued edges & mark additions!
            }
            marks1.insert(
                t,
                TokenMarkRate::from_u256(
                    U256::from(1_000u64 + (i as u64) * 17),
                    U256::from(1_000u64),
                )
                .unwrap(),
            );
        }
        let mut dis1 = BTreeSet::new();
        dis1.insert("p5-e-0-1-1".to_string());
        let quotes1 = ShardedQuoteMap::from_btree_map(&btree_quotes);
        let snap1 = BlockSnapshot {
            execution_epoch: 1,
            graph_generation: 1,
            block_number: 20_000_000,
            block_hash: B256::repeat_byte(0x01),
            parent_hash: B256::ZERO,
            timestamp_sec: 1_700_000_000,
            base_fee_per_gas_wei: 10_000_000_000,
            next_base_fee_wei: 10_000_000_000,
            gas_limit: 30_000_000,
            gas_used: 15_000_000,
            static_topology: Arc::clone(&topo),
            quote_overlay: Arc::new(QuoteOverlay {
                block_number: 20_000_000,
                block_hash: B256::repeat_byte(0x01),
                quotes: quotes1,
                changed_edge_ids: BTreeSet::new(),
                removed_edge_ids: BTreeSet::new(),
                disabled_edge_ids: dis1,
                token_to_weth_ratios: marks1.clone(),
                force_refresh_edge_ids: BTreeSet::new(),
            }),
        };
        let compiled = CompiledStaticGraph::from_static_topology(Arc::clone(&topo), WETH).unwrap();
        let mut cur_table =
            UnifiedEnumTable::from_block_snapshot_with_compiled_static(Arc::clone(&compiled), &snap1, true)
                .unwrap();

        // Block 2 (CoW delta: updates quotes, removes 2 quotes, toggles disabled off/on,
        // changes 1 mark, adds mark for last token, removes mark for token 3).
        let mut upserts2 = BTreeMap::new();
        upserts2.insert(
            "p5-e-0-2-2".to_string(),
            EdgeQuoteEntry {
                amount_in_raw: U256::from(1_000_000_000_000_000_000u128),
                amount_out_raw: U256::from(1_045_000_000_000_000_000u128),
            },
        );
        upserts2.insert(
            "p5-e-1-2-5".to_string(),
            EdgeQuoteEntry {
                amount_in_raw: U256::from(2_000_000_000_000_000_000u128),
                amount_out_raw: U256::from(2_060_000_000_000_000_000u128),
            },
        );
        let mut removals2 = BTreeSet::new();
        removals2.insert("p5-e-2-3-9".to_string());
        removals2.insert("p5-e-3-4-13".to_string());
        let quotes2 = snap1.quote_overlay.quotes.apply_delta(&upserts2, &removals2);
        let mut marks2 = marks1.clone();
        marks2.insert(
            tokens[2],
            TokenMarkRate::from_u256(U256::from(1_555u64), U256::from(1_000u64)).unwrap(),
        );
        marks2.insert(
            tokens[n_tokens - 1],
            TokenMarkRate::from_u256(U256::from(777u64), U256::from(1_000u64)).unwrap(),
        );
        marks2.remove(&tokens[3]);
        let mut dis2 = BTreeSet::new();
        dis2.insert("p5-e-0-3-3".to_string()); // re-enables p5-e-0-1-1, disables p5-e-0-3-3!
        let snap2 = snap1.advance_with_overlay(
            2,
            1,
            20_000_001,
            B256::repeat_byte(0x02),
            snap1.block_hash,
            1_700_000_012,
            10_000_000_000,
            10_000_000_000,
            30_000_000,
            15_000_000,
            Arc::new(QuoteOverlay {
                block_number: 20_000_001,
                block_hash: B256::repeat_byte(0x02),
                quotes: quotes2,
                changed_edge_ids: upserts2.keys().cloned().collect(),
                removed_edge_ids: removals2,
                disabled_edge_ids: dis2.clone(),
                token_to_weth_ratios: marks2.clone(),
                force_refresh_edge_ids: BTreeSet::new(),
            }),
        );

        let inc2 = UnifiedEnumTable::rebuild_next_block_from_prev(&cur_table, &snap2, true).unwrap();
        let full2 = UnifiedEnumTable::from_block_snapshot_with_compiled_static(
            Arc::clone(&compiled),
            &snap2,
            true,
        )
        .unwrap();
        assert_tables_bit_identical(&inc2, &full2, "CoW block 2");

        // Block 3: Explicit delta API `rebuild_next_block_from_prev_delta` vs full build!
        let delta3 = UnifiedTableBlockDeltaInput {
            changed_quotes: vec![(
                "p5-e-0-2-2".to_string(),
                (
                    U256::from(1_000_000_000_000_000_000u128),
                    U256::from(1_080_000_000_000_000_000u128),
                ),
            )],
            removed_edge_ids: vec!["p5-e-1-2-5".to_string()],
            next_base_disabled_edge_ids: BTreeSet::new(),
            next_standby_edge_ids: BTreeSet::new(),
            next_token_marks: marks2.clone(),
            allow_protocol_repeats: true,
            initial_hub_tokens: vec![WETH],
        };
        let inc3_delta =
            UnifiedEnumTable::rebuild_next_block_from_prev_delta(&inc2, delta3).unwrap();
        let mut expected_b3_quotes = inc2.base_quotes().clone();
        expected_b3_quotes.remove("p5-e-1-2-5");
        expected_b3_quotes.insert(
            "p5-e-0-2-2".to_string(),
            (
                U256::from(1_000_000_000_000_000_000u128),
                U256::from(1_080_000_000_000_000_000u128),
            ),
        );
        let full3 = UnifiedEnumTable::build_with_compiled_static(
            Arc::clone(&compiled),
            UnifiedTableDynamicInput {
                base_quotes: expected_b3_quotes,
                token_marks: marks2.clone(),
                base_disabled_edge_ids: BTreeSet::new(),
                standby_edge_ids: BTreeSet::new(),
                public_quote_edge_ids: None,
                hop_tokens_per_step: 0,
                allow_protocol_repeats: true,
                initial_hub_tokens: vec![WETH],
            },
        )
        .unwrap();
        assert_tables_bit_identical(&inc3_delta, &full3, "explicit delta block 3");

        // Blocks 4..13: 10-block chain including non-CoW `from_btree_map` reorg snapshot + compaction!
        cur_table = inc2;
        let mut cur_snap = snap2;
        for step in 0u64..10 {
            let mut up = BTreeMap::new();
            let target_eid = format!(
                "p5-e-{}-{}-{}",
                step % 5,
                (step % 5 + 1) % (n_tokens as u64),
                (step % 5) * 4 + 1
            );
            up.insert(
                target_eid.clone(),
                EdgeQuoteEntry {
                    amount_in_raw: U256::from(1_000_000_000_000_000_000u128),
                    amount_out_raw: U256::from(1_010_000_000_000_000_000u128 + (step as u128) * 1_000_000_000_000_000),
                },
            );
            let next_quotes = if step == 5 {
                // Non-CoW reorg: rebuild `ShardedQuoteMap` completely from scratch!
                let mut map = cur_snap.quote_overlay.quotes.to_btree_map();
                map.extend(up.clone());
                ShardedQuoteMap::from_btree_map(&map)
            } else {
                cur_snap.quote_overlay.quotes.apply_delta(&up, &BTreeSet::new())
            };
            let next_snap = cur_snap.advance_with_overlay(
                step + 3,
                1,
                20_000_002 + step,
                B256::repeat_byte((step + 3) as u8),
                cur_snap.block_hash,
                1_700_000_024 + step * 12,
                10_000_000_000,
                10_000_000_000,
                30_000_000,
                15_000_000,
                Arc::new(QuoteOverlay {
                    block_number: 20_000_002 + step,
                    block_hash: B256::repeat_byte((step + 3) as u8),
                    quotes: next_quotes,
                    changed_edge_ids: up.keys().cloned().collect(),
                    removed_edge_ids: BTreeSet::new(),
                    disabled_edge_ids: dis2.clone(),
                    token_to_weth_ratios: marks2.clone(),
                    force_refresh_edge_ids: BTreeSet::new(),
                }),
            );
            cur_table =
                UnifiedEnumTable::rebuild_next_block_from_prev(&cur_table, &next_snap, true)
                    .unwrap();
            cur_snap = next_snap;
        }
        let full_final = UnifiedEnumTable::from_block_snapshot_with_compiled_static(
            Arc::clone(&compiled),
            &cur_snap,
            true,
        )
        .unwrap();
        assert_tables_bit_identical(&cur_table, &full_final, "10-block chain + non-CoW reorg");
    }
}
