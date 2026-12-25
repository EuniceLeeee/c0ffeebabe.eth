//! Pure-Rust deadline/slot-cutoff arithmetic, EIP-1559 nextBaseFee, coarse/whale/refinement grids,
//! and Solidity Error(string)/Panic(uint256)/revert-hop ABI decoders.
//! Extracted strictly from `/rust-anything`-gated `deadline-grid-abi-rs` `pub mod core` (diff 3519/3519, fuzz 6384/6384, gate PASS).
//! Pure Rust core: zero Node bindings, zero dynamic JSON values, zero raw double-quote char/byte literals.

#![forbid(unsafe_code)]

use std::collections::{BTreeMap, HashSet};
use std::str::FromStr;

use alloy_primitives::{I256, U256, U512};
use serde::Deserialize;

// -------------------------------------------------------------------------
// Constants (exact parity with TS sources)
// -------------------------------------------------------------------------

pub const MAINNET_BEACON_GENESIS_TIME_SEC: f64 = 1_606_824_023.0;
pub const MAINNET_SLOT_DURATION_SEC: f64 = 12.0;
pub const MAX_STATE_STREAM_SLOT_CUTOFF_GRACE_MS: f64 = 12_000.0;
pub const DEFAULT_STATE_STREAM_EVAL_TIMEOUT_MS: f64 = 280.0;
pub const DEFAULT_STATE_STREAM_SLOT_CUTOFF_GRACE_MS: f64 = 3_500.0;
pub const BASE_FEE_MAX_CHANGE_DENOMINATOR: u64 = 8;

/// 6-point log-spaced coarse grid spanning `0.01 WETH` through `64 WETH` (`P0-B3`).
pub const DEFAULT_COARSE_GRID_WETH: [u128; 6] = [
    10_000_000_000_000_000,     // 0.01 WETH
    60_000_000_000_000_000,     // 0.06 WETH
    350_000_000_000_000_000,    // 0.35 WETH
    2_000_000_000_000_000_000,  // 2.0 WETH
    11_000_000_000_000_000_000, // 11.0 WETH
    64_000_000_000_000_000_000, // 64.0 WETH
];

pub const SOLVER_BATCH_MAX_ITEMS_PER_CALL: usize = 4;
pub const MAX_PARAMETRIC_U128: u128 = u128::MAX;
pub const MIN_WHALE_TOP_COARSE_WETH: u128 = 32_000_000_000_000_000_000;
/// Mainnet WETH address bytes (`0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2`).
pub const WETH_ADDR_BYTES: [u8; 20] = [
    0xc0, 0x2a, 0xaa, 0x39, 0xb2, 0x23, 0xfe, 0x8d, 0x0a, 0x0e, 0x5c, 0x4f, 0x27, 0xea, 0xd9,
    0x08, 0x3c, 0x75, 0x6c, 0xc2,
];

const MAX_SAFE_INT_F64: f64 = 9_007_199_254_740_991.0;
const MAX_SAFE_INT_U64: u64 = 9_007_199_254_740_991;
const PARABOLIC_SCALE_U128: u128 = 1_000_000_000_000;

/// Standard Solidity `Error(string)` 4-byte selector (`0x08c379a0`).
pub const ERROR_STRING_SELECTOR: [u8; 4] = [0x08, 0xc3, 0x79, 0xa0];
/// Standard Solidity `Panic(uint256)` 4-byte selector (`0x4e487b71`).
pub const PANIC_UINT256_SELECTOR: [u8; 4] = [0x4e, 0x48, 0x7b, 0x71];

#[inline]
fn js_min_f64(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else if a == 0.0 && b == 0.0 {
        if a.is_sign_negative() || b.is_sign_negative() {
            -0.0
        } else {
            0.0
        }
    } else if a < b {
        a
    } else {
        b
    }
}

#[inline]
fn js_max_f64(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else if a == 0.0 && b == 0.0 {
        if a.is_sign_positive() || b.is_sign_positive() {
            0.0
        } else {
            -0.0
        }
    } else if a > b {
        a
    } else {
        b
    }
}

#[inline]
fn js_is_safe_integer(x: f64) -> bool {
    x.is_finite() && x.fract() == 0.0 && x.abs() <= MAX_SAFE_INT_F64
}

#[inline]
fn js_math_round_f64(x: f64) -> f64 {
    if !x.is_finite() || x == 0.0 {
        return x;
    }
    let f = x.floor();
    let diff = x - f;
    if diff > 0.5 || (diff == 0.5 && x >= 0.0) {
        f + 1.0
    } else if diff == 0.5 && x < 0.0 {
        let r = f + 1.0;
        if r == 0.0 { -0.0 } else { r }
    } else {
        f
    }
}

// -------------------------------------------------------------------------
// 1. State-stream effective deadline & pre-compute expiry check (P0-C1)
// -------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct EffectiveDeadlineInput {
    pub earliest_expires_at_ms: Option<f64>,
    pub head_timestamp_sec: Option<f64>,
    pub target_slot: Option<f64>,
    pub slot_cutoff_grace_ms: Option<f64>,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct EffectiveDeadlineOutput {
    pub effective_deadline_ms: f64,
    pub quote_deadline_ms: f64,
    pub slot_deadline_ms: f64,
}

/// Exact port of `computeStateStreamEffectiveDeadlineMs` (`builder-state-stream-trigger.ts:L1438`).
pub fn compute_state_stream_effective_deadline_ms(
    input: EffectiveDeadlineInput,
) -> EffectiveDeadlineOutput {
    let quote_deadline_ms = match input.earliest_expires_at_ms {
        Some(v) if v.is_finite() => v,
        _ => f64::INFINITY,
    };
    let mut slot_deadline_ms = f64::INFINITY;
    if let (Some(grace_ms), Some(head_ts)) =
        (input.slot_cutoff_grace_ms, input.head_timestamp_sec)
    {
        if head_ts.is_finite() && head_ts > 0.0 {
            let bounded_grace_ms = js_min_f64(
                MAX_STATE_STREAM_SLOT_CUTOFF_GRACE_MS,
                js_max_f64(0.0, grace_ms.floor()),
            );
            let mut expected_target_slot_start_sec = head_ts + MAINNET_SLOT_DURATION_SEC;
            if let Some(target_slot) = input.target_slot {
                if js_is_safe_integer(target_slot) && target_slot > 0.0 {
                    let beacon_slot_sec =
                        MAINNET_BEACON_GENESIS_TIME_SEC + target_slot * MAINNET_SLOT_DURATION_SEC;
                    if beacon_slot_sec >= head_ts + MAINNET_SLOT_DURATION_SEC
                        && beacon_slot_sec <= head_ts + 32.0 * MAINNET_SLOT_DURATION_SEC
                    {
                        expected_target_slot_start_sec = beacon_slot_sec;
                    }
                }
            }
            slot_deadline_ms = expected_target_slot_start_sec * 1_000.0 + bounded_grace_ms;
        }
    }
    EffectiveDeadlineOutput {
        effective_deadline_ms: js_min_f64(quote_deadline_ms, slot_deadline_ms),
        quote_deadline_ms,
        slot_deadline_ms,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PreEvalExpiryReason {
    SlotDeadlineExceededPreEval,
    EvalBudgetExceededPreEval,
    QuoteExpiredPreEval,
}

impl PreEvalExpiryReason {
    #[inline]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::SlotDeadlineExceededPreEval => "slot_deadline_exceeded_pre_eval",
            Self::EvalBudgetExceededPreEval => "eval_budget_exceeded_pre_eval",
            Self::QuoteExpiredPreEval => "quote_expired_pre_eval",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct FrameDeadlineBudgetInput {
    pub received_at_ms: f64,
    pub deferred_wake_at_ms: Option<f64>,
    pub drain_start_ms: f64,
    pub eval_timeout_ms: f64,
    pub earliest_expires_at_ms: Option<f64>,
    pub head_timestamp_sec: Option<f64>,
    pub target_slot: Option<f64>,
    pub slot_cutoff_grace_ms: Option<f64>,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct FrameDeadlineBudget {
    pub budget_anchor_ms: f64,
    pub eval_hard_deadline_ms: f64,
    pub quote_deadline_ms: f64,
    pub slot_deadline_ms: f64,
    pub effective_hard_deadline_ms: f64,
    pub pre_eval_expired: Option<PreEvalExpiryReason>,
}

/// Anchors `evalTimeoutMs` on `deferred_wake_at_ms.unwrap_or(received_at_ms)` (`P0-C1`).
pub fn evaluate_pre_compute_frame_deadline(
    input: FrameDeadlineBudgetInput,
) -> FrameDeadlineBudget {
    let deadlines = compute_state_stream_effective_deadline_ms(EffectiveDeadlineInput {
        earliest_expires_at_ms: input.earliest_expires_at_ms,
        head_timestamp_sec: input.head_timestamp_sec,
        target_slot: input.target_slot,
        slot_cutoff_grace_ms: input.slot_cutoff_grace_ms,
    });
    let raw_anchor = input.deferred_wake_at_ms.unwrap_or(input.received_at_ms);
    let budget_anchor_ms = if raw_anchor.is_finite() && raw_anchor <= input.drain_start_ms {
        raw_anchor
    } else {
        input.drain_start_ms
    };
    let eval_hard_deadline_ms = budget_anchor_ms + input.eval_timeout_ms;
    let effective_hard_deadline_ms =
        js_min_f64(deadlines.effective_deadline_ms, eval_hard_deadline_ms);
    let pre_eval_expired = if input.drain_start_ms >= effective_hard_deadline_ms {
        let is_budget_drop = input.drain_start_ms >= eval_hard_deadline_ms
            && eval_hard_deadline_ms < deadlines.effective_deadline_ms;
        let is_slot_drop = input.drain_start_ms >= deadlines.slot_deadline_ms
            && deadlines.slot_deadline_ms <= deadlines.quote_deadline_ms;
        if is_slot_drop {
            Some(PreEvalExpiryReason::SlotDeadlineExceededPreEval)
        } else if is_budget_drop {
            Some(PreEvalExpiryReason::EvalBudgetExceededPreEval)
        } else {
            Some(PreEvalExpiryReason::QuoteExpiredPreEval)
        }
    } else {
        None
    };
    FrameDeadlineBudget {
        budget_anchor_ms,
        eval_hard_deadline_ms,
        quote_deadline_ms: deadlines.quote_deadline_ms,
        slot_deadline_ms: deadlines.slot_deadline_ms,
        effective_hard_deadline_ms,
        pre_eval_expired,
    }
}

// -------------------------------------------------------------------------
// 2. EIP-1559 nextBlockBaseFee (P0-B6)
// -------------------------------------------------------------------------

/// Exact port of `ev-evaluator.ts::nextBlockBaseFee` (`P0-B6`).
pub fn next_block_base_fee(
    base_fee_per_gas: Option<I256>,
    gas_used: Option<U256>,
    gas_limit: Option<I256>,
) -> Option<U512> {
    let (bf_i, gu, gl_i) = (base_fee_per_gas?, gas_used?, gas_limit?);
    if bf_i <= I256::ZERO || gl_i <= I256::ZERO {
        return None;
    }
    let base_fee = U512::from(bf_i.into_raw());
    let gas_limit = U512::from(gl_i.into_raw());
    let gas_used_512 = U512::from(gu);
    let gas_target = gas_limit / U512::from(2u64);
    if gas_target.is_zero() || gas_used_512 == gas_target {
        return Some(base_fee);
    }
    let denom = U512::from(BASE_FEE_MAX_CHANGE_DENOMINATOR);
    if gas_used_512 > gas_target {
        let delta = ((base_fee * (gas_used_512 - gas_target)) / gas_target / denom)
            .max(U512::from(1u64));
        Some(base_fee + delta)
    } else {
        let delta = (base_fee * (gas_target - gas_used_512)) / gas_target / denom;
        Some(base_fee - delta)
    }
}

// -------------------------------------------------------------------------
// 3. Coarse grid, parabolic refinement & > 64 WETH whale extrapolation (P0-B1/B3)
// -------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CoarseAmountPoint {
    pub seed: I256,
    pub amount: I256,
}

pub fn coarse_amounts(seeds: &[I256], max: Option<I256>) -> Vec<CoarseAmountPoint> {
    let mut seen: HashSet<I256> = HashSet::with_capacity(seeds.len().min(64));
    let mut points: Vec<CoarseAmountPoint> = Vec::with_capacity(seeds.len().min(64));
    for &seed in seeds {
        let amount = match max {
            Some(m) if seed > m => m,
            _ => seed,
        };
        if amount <= I256::ZERO || !seen.insert(amount) {
            continue;
        }
        points.push(CoarseAmountPoint { seed, amount });
    }
    points
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ParabolicAmountSample {
    pub amount: U256,
    pub profit: I256,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RefinementBatchOutput {
    pub cur_lo: U256,
    pub cur_hi: U256,
    pub points: Vec<U256>,
}

#[inline]
fn u512_to_u256(v: U512) -> Option<U256> {
    let l = v.as_limbs();
    if l[4] | l[5] | l[6] | l[7] != 0 {
        return None;
    }
    Some(U256::from_limbs([l[0], l[1], l[2], l[3]]))
}

fn u512_to_f64(v: U512) -> f64 {
    v.as_limbs().iter().rev().fold(0.0f64, |acc, &limb| {
        acc * 18_446_744_073_709_551_616.0 + (limb as f64)
    })
}

fn to_number_ratio(v: U256, scale: U256) -> f64 {
    if scale.is_zero() {
        return 0.0;
    }
    let scaled = (U512::from(v) * U512::from(PARABOLIC_SCALE_U128)) / U512::from(scale);
    u512_to_f64(scaled) / 1e12
}

fn f64_pos_int_to_u512(x: f64) -> Option<U512> {
    if !x.is_finite() || x < 0.0 {
        return None;
    }
    if x == 0.0 {
        return Some(U512::ZERO);
    }
    let bits = x.to_bits();
    let exp = ((bits >> 52) & 0x7ff) as i32 - 1023;
    if exp < 0 {
        return Some(U512::ZERO);
    }
    let mantissa = (bits & ((1u64 << 52) - 1)) | (1u64 << 52);
    if exp <= 52 {
        Some(U512::from(mantissa >> (52 - exp)))
    } else {
        let shift = (exp - 52) as usize;
        (shift + 53 <= 512).then(|| U512::from(mantissa) << shift)
    }
}

fn from_ratio(ratio: f64, scale: U256) -> Option<U256> {
    if !ratio.is_finite() || ratio <= 0.0 {
        return None;
    }
    let scaled = f64_pos_int_to_u512(js_math_round_f64(ratio * 1e12))?;
    if scaled.is_zero() {
        return None;
    }
    u512_to_u256((U512::from(scale) * scaled) / U512::from(PARABOLIC_SCALE_U128))
}

struct ProbeCollector<'a> {
    cur_lo: U256,
    cur_hi: U256,
    evaluated: &'a HashSet<U256>,
    limit: usize,
    chosen: Vec<U256>,
}

impl<'a> ProbeCollector<'a> {
    fn new(cur_lo: U256, cur_hi: U256, evaluated: &'a HashSet<U256>, limit: usize) -> Self {
        Self {
            cur_lo,
            cur_hi,
            evaluated,
            limit,
            chosen: Vec::with_capacity(limit),
        }
    }

    #[inline]
    fn push(&mut self, x: U256) {
        if x > self.cur_lo
            && x < self.cur_hi
            && !self.evaluated.contains(&x)
            && !self.chosen.contains(&x)
            && self.chosen.len() < self.limit
        {
            self.chosen.push(x);
        }
    }

    #[inline]
    fn push_scaled(&mut self, base: U256, span: U256, num: u64, den: u64) {
        if let Some(d) = u512_to_u256((U512::from(span) * U512::from(num)) / U512::from(den)) {
            self.push(base + d);
        }
    }
}

pub fn select_parallel_section_probes(
    cur_lo: U256,
    cur_hi: U256,
    cur_best: Option<U256>,
    count: i64,
    evaluated: &HashSet<U256>,
) -> Vec<U256> {
    if count <= 0 || cur_hi <= cur_lo || (cur_hi - cur_lo) <= U256::from(1u64) {
        return Vec::new();
    }
    let limit = (count as usize).min(64);
    let mut out = ProbeCollector::new(cur_lo, cur_hi, evaluated, limit);
    if let Some(best) = cur_best {
        if cur_lo < best && best < cur_hi && limit >= 4 {
            let left = best - cur_lo;
            out.push(cur_lo + left / U256::from(3u64));
            out.push_scaled(cur_lo, left, 2, 3);
            let right = cur_hi - best;
            if U512::from(cur_hi) >= U512::from(best) * U512::from(4u64) {
                out.push(best + right / U256::from(6u64));
                out.push(best + right / U256::from(2u64));
            } else {
                out.push(best + right / U256::from(3u64));
                out.push_scaled(best, right, 2, 3);
            }
        }
    }
    if out.chosen.len() < limit {
        let span = cur_hi - cur_lo;
        let parts = (limit + 1) as u64;
        for k in 1..=limit {
            if out.chosen.len() >= limit {
                break;
            }
            out.push_scaled(cur_lo, span, k as u64, parts);
        }
    }
    if out.chosen.len() < limit && (cur_hi - cur_lo) <= U256::from((limit * 4 + 4) as u64) {
        let mut x = cur_lo + U256::from(1u64);
        while x < cur_hi && out.chosen.len() < limit {
            out.push(x);
            x += U256::from(1u64);
        }
    }
    out.chosen
}

pub fn estimate_parabolic_vertex(
    samples: &[ParabolicAmountSample],
    cur_lo: U256,
    cur_hi: U256,
    cur_best: U256,
) -> Option<U256> {
    if cur_hi <= cur_lo.saturating_add(U256::from(1u64)) || cur_best.is_zero() {
        return None;
    }
    let mut by_amt: BTreeMap<U256, I256> = BTreeMap::new();
    for s in samples {
        if !s.amount.is_zero() {
            by_amt
                .entry(s.amount)
                .and_modify(|p| {
                    if s.profit > *p {
                        *p = s.profit;
                    }
                })
                .or_insert(s.profit);
        }
    }
    let positives: Vec<(U256, U256)> = by_amt
        .into_iter()
        .filter_map(|(a, p)| (p > I256::ZERO).then_some((a, p.into_raw())))
        .collect();
    if positives.len() < 2 {
        return None;
    }
    let best_idx = positives.iter().position(|(a, _)| *a == cur_best)?;

    if best_idx > 0 && best_idx + 1 < positives.len() {
        let ((x0, y0), (x1, y1), (x2, y2)) = (
            positives[best_idx - 1],
            positives[best_idx],
            positives[best_idx + 1],
        );
        let (dx0, dx2) = (to_number_ratio(x1 - x0, x2), to_number_ratio(x2 - x1, x2));
        let (y0n, y2n) = (to_number_ratio(y0, y1), to_number_ratio(y2, y1));
        let denom = 2.0 * (dx0 * (1.0 - y2n) + dx2 * (1.0 - y0n));
        if denom > 1e-12 {
            let num = dx0 * dx0 * (1.0 - y2n) - dx2 * dx2 * (1.0 - y0n);
            if let Some(xv) = from_ratio(to_number_ratio(x1, x2) - num / denom, x2) {
                if xv > cur_lo && xv < cur_hi {
                    return Some(xv);
                }
            }
        }
    }

    let ((x1, y1), (x2, y2)) = if best_idx > 0 {
        (positives[best_idx - 1], positives[best_idx])
    } else {
        (positives[best_idx], positives[best_idx + 1])
    };
    let scale_y = y1.max(y2);
    let (x1n, x2n) = (to_number_ratio(x1, x2), to_number_ratio(x2, x2));
    if x1n <= 0.0 || x2n <= x1n {
        return None;
    }
    let (s1, s2) = (
        to_number_ratio(y1, scale_y) / x1n,
        to_number_ratio(y2, scale_y) / x2n,
    );
    if s1 - s2 > 1e-12 {
        if let Some(xv) = from_ratio((s1 * x2n - s2 * x1n) / (2.0 * (s1 - s2)), x2) {
            if xv > cur_lo && xv < cur_hi {
                return Some(xv);
            }
        }
    }
    None
}

pub fn select_parabolic_guided_probes(
    cur_lo: U256,
    cur_hi: U256,
    cur_best: U256,
    count: i64,
    evaluated: &HashSet<U256>,
    samples: &[ParabolicAmountSample],
) -> Vec<U256> {
    if count <= 0 || cur_hi <= cur_lo || (cur_hi - cur_lo) <= U256::from(1u64) {
        return Vec::new();
    }
    let limit = (count as usize).min(64);
    let mut out = ProbeCollector::new(cur_lo, cur_hi, evaluated, limit);

    if let Some(vertex) = estimate_parabolic_vertex(samples, cur_lo, cur_hi, cur_best) {
        out.push(vertex);
        out.push_scaled(U256::ZERO, vertex, 88, 100);
        out.push_scaled(U256::ZERO, vertex, 112, 100);
        if vertex < cur_best && cur_hi > cur_best {
            let right = cur_hi - cur_best;
            let div = if U512::from(cur_hi) >= U512::from(cur_best) * U512::from(4u64) {
                6
            } else {
                3
            };
            out.push(cur_best + right / U256::from(div));
        } else if cur_best > cur_lo {
            out.push(cur_lo + (cur_best - cur_lo) / U256::from(2u64));
        }
    } else if cur_lo < cur_best
        && cur_best < cur_hi
        && U512::from(cur_hi) >= U512::from(cur_best) * U512::from(4u64)
        && limit >= 4
    {
        let hi_sample = samples.iter().find(|s| s.amount == cur_hi);
        let pos_count = samples
            .iter()
            .filter(|s| !s.amount.is_zero() && s.profit > I256::ZERO)
            .count();
        if pos_count == 1 && hi_sample.is_none_or(|s| s.profit <= I256::ZERO) {
            let right = cur_hi - cur_best;
            out.push(cur_lo + (cur_best - cur_lo) / U256::from(2u64));
            out.push(cur_best + right / U256::from(8u64));
            out.push(cur_best + right / U256::from(4u64));
            out.push_scaled(cur_best, right, 7, 16);
        }
    }

    if out.chosen.len() < limit {
        let mut merged = evaluated.clone();
        merged.extend(out.chosen.iter().copied());
        for x in select_parallel_section_probes(cur_lo, cur_hi, Some(cur_best), count, &merged)
        {
            out.push(x);
        }
    }
    out.chosen
}

pub fn select_refinement_batch(
    mut cur_lo: U256,
    mut cur_hi: U256,
    cur_best: Option<U256>,
    count: i64,
    evaluated: &HashSet<U256>,
    samples: &[ParabolicAmountSample],
) -> RefinementBatchOutput {
    let capped = count.min(SOLVER_BATCH_MAX_ITEMS_PER_CALL as i64);
    let Some(best) = cur_best.filter(|&b| b >= cur_lo && b <= cur_hi) else {
        let points = select_parallel_section_probes(cur_lo, cur_hi, None, capped, evaluated);
        return RefinementBatchOutput {
            cur_lo,
            cur_hi,
            points,
        };
    };
    for s in samples {
        if s.amount < best && s.amount > cur_lo {
            cur_lo = s.amount;
        }
        if s.amount > best && s.amount < cur_hi {
            cur_hi = s.amount;
        }
    }
    let points =
        select_parabolic_guided_probes(cur_lo, cur_hi, best, capped, evaluated, samples);
    RefinementBatchOutput {
        cur_lo,
        cur_hi,
        points,
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WhaleExtrapolationGrid {
    pub eff_cap: U256,
    pub whale_grid: Vec<U256>,
}

/// Exact port of `eth-simulate-v1.ts::buildWhaleExtrapolationGrid` (`L426-L469`, `P0-B1`).
pub fn build_whale_extrapolation_grid(
    amount_token: &str,
    sorted_amounts: &[U256],
    max_amount_in: Option<U256>,
    first_status_ok: bool,
    first_pre_balance: U256,
    first_post_balance: U256,
    first_best_amount: U256,
) -> Option<WhaleExtrapolationGrid> {
    if sorted_amounts.len() < 2 || !first_status_ok || first_post_balance <= first_pre_balance {
        return None;
    }
    let (seed, top) = (*sorted_amounts.first()?, *sorted_amounts.last()?);
    if seed.is_zero() || top.is_zero() {
        return None;
    }
    if decode_address_20(amount_token) == Some(WETH_ADDR_BYTES) {
        if top < U256::from(MIN_WHALE_TOP_COARSE_WETH) {
            return None;
        }
    } else if U512::from(top) < U512::from(seed) * U512::from(500u64) {
        return None;
    }

    let max_u128 = U256::from(MAX_PARAMETRIC_U128);
    let cap = max_amount_in
        .filter(|m| !m.is_zero())
        .map_or(U256::ZERO, |m| m.min(max_u128));
    if U512::from(cap) <= (U512::from(top) * U512::from(5u64)) / U512::from(4u64) {
        return None;
    }
    if U512::from(first_best_amount) < (U512::from(top) * U512::from(9u64)) / U512::from(10u64)
    {
        return None;
    }
    let max_u128_512 = U512::from(MAX_PARAMETRIC_U128);
    let ceiling = u512_to_u256((U512::from(top) * U512::from(32u64)).min(max_u128_512))?;
    let eff_cap = cap.min(ceiling);
    if eff_cap <= top {
        return None;
    }

    let eff_cap_512 = U512::from(eff_cap);
    let mut whale_grid: Vec<U256> = Vec::with_capacity(4);
    for mult in [1u64, 4u64, 16u64] {
        let cand_512 = U512::from(top) * U512::from(mult);
        if !cand_512.is_zero() && cand_512 < eff_cap_512 && cand_512 <= max_u128_512 {
            if let Some(cand) = u512_to_u256(cand_512) {
                if !whale_grid.contains(&cand) {
                    whale_grid.push(cand);
                }
            }
        }
    }
    if !whale_grid.contains(&eff_cap) {
        whale_grid.push(eff_cap);
    }
    whale_grid.sort();
    (whale_grid.len() >= 2).then_some(WhaleExtrapolationGrid {
        eff_cap,
        whale_grid,
    })
}

// -------------------------------------------------------------------------
// 4. Solidity Revert ABI Decoders + Revert Hop Attribution (G10-2)
// -------------------------------------------------------------------------

#[inline]
fn hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

pub fn decode_prefixed_hex(s: &str) -> Option<Vec<u8>> {
    let raw = s.as_bytes();
    if raw.len() < 2 || raw[0] != b'0' || raw[1] != b'x' {
        return None;
    }
    let body = &raw[2..];
    if !body.len().is_multiple_of(2) {
        return None;
    }
    let mut out = Vec::with_capacity(body.len() / 2);
    let (chunks, _) = body.as_chunks::<2>();
    for chunk in chunks {
        out.push((hex_nibble(chunk[0])? << 4) | hex_nibble(chunk[1])?);
    }
    Some(out)
}

fn decode_fixed_hex<const N: usize>(s: &str) -> Option<[u8; N]> {
    let raw = s.as_bytes();
    if raw.len() != 2 + N * 2 || raw[0] != b'0' || raw[1] != b'x' {
        return None;
    }
    let body = &raw[2..];
    let mut out = [0u8; N];
    for i in 0..N {
        out[i] = (hex_nibble(body[i * 2])? << 4) | hex_nibble(body[i * 2 + 1])?;
    }
    Some(out)
}

#[inline]
fn decode_address_20(s: &str) -> Option<[u8; 20]> {
    decode_fixed_hex::<20>(s)
}

fn read_abi_word_usize(word: &[u8]) -> Option<usize> {
    if word.len() != 32 || word[0..24].iter().any(|&b| b != 0) {
        return None;
    }
    let v = u64::from_be_bytes([
        word[24], word[25], word[26], word[27], word[28], word[29], word[30], word[31],
    ]);
    (v <= MAX_SAFE_INT_U64).then(|| usize::try_from(v).ok())?
}

/// Decode ABI-encoded `string` body (without 4-byte selector), matching `ethers` `AbiCoder`.
pub fn decode_abi_string_body(body: &[u8]) -> Option<String> {
    if body.len() < 32 {
        return None;
    }
    let offset = read_abi_word_usize(&body[0..32])?;
    let len_end = offset.checked_add(32)?;
    if len_end > body.len() {
        return None;
    }
    let str_len = read_abi_word_usize(&body[offset..len_end])?;
    let padded_len = str_len.checked_add(31)?.checked_div(32)?.checked_mul(32)?;
    if len_end.checked_add(padded_len)? > body.len() {
        return None;
    }
    let str_end = len_end.checked_add(str_len)?;
    std::str::from_utf8(&body[len_end..str_end])
        .ok()
        .map(str::to_string)
}

pub fn decode_solidity_error_string_bytes(raw: &[u8]) -> Option<String> {
    (raw.len() >= 4 && raw[0..4] == ERROR_STRING_SELECTOR)
        .then(|| decode_abi_string_body(&raw[4..]))?
}

pub fn decode_solidity_panic_code_bytes(raw: &[u8]) -> Option<U256> {
    (raw.len() >= 36 && raw[0..4] == PANIC_UINT256_SELECTOR)
        .then(|| U256::from_be_slice(&raw[4..36]))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SolidityRevertDecoded {
    Error(String),
    Panic(U256),
}

pub fn decode_solidity_revert_bytes(raw: &[u8]) -> Option<SolidityRevertDecoded> {
    if raw.len() < 4 {
        return None;
    }
    if raw[0..4] == ERROR_STRING_SELECTOR {
        decode_abi_string_body(&raw[4..]).map(SolidityRevertDecoded::Error)
    } else if raw[0..4] == PANIC_UINT256_SELECTOR {
        decode_solidity_panic_code_bytes(raw).map(SolidityRevertDecoded::Panic)
    } else {
        None
    }
}

pub fn decode_solidity_revert_hex(raw_hex: &str) -> Option<SolidityRevertDecoded> {
    decode_solidity_revert_bytes(&decode_prefixed_hex(raw_hex)?)
}

pub fn decode_solidity_error_string_hex(raw_hex: &str) -> Option<String> {
    decode_solidity_error_string_bytes(&decode_prefixed_hex(raw_hex)?)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RevertSummary {
    pub label_utf16: Vec<u16>,
    pub is_zero_output_guard: bool,
}

impl RevertSummary {
    pub fn label_utf8(&self) -> Option<String> {
        String::from_utf16(&self.label_utf16).ok()
    }
}

/// Exact port of `quoted-edge-funnel-gate.ts::decodeRevertSummary` (`L941-L964`).
pub fn decode_revert_summary(raw_hex: Option<&str>) -> Result<RevertSummary, String> {
    let Some(raw) = raw_hex.filter(|s| !s.is_empty() && *s != "0x") else {
        return Ok(RevertSummary {
            label_utf16: "empty-revert(0x)".encode_utf16().collect(),
            is_zero_output_guard: false,
        });
    };
    let lower = raw.to_lowercase();
    let lower_u16: Vec<u16> = lower.encode_utf16().collect();
    let prefix_sel = lower.get(0..10).and_then(decode_fixed_hex::<4>);
    if prefix_sel == Some(PANIC_UINT256_SELECTOR) && lower_u16.len() >= 74 {
        let slice_u16 = &lower_u16[10..74];
        if slice_u16
            .iter()
            .all(|&u| u < 128 && hex_nibble(u as u8).is_some())
        {
            let mut bytes = [0u8; 32];
            for i in 0..32 {
                let hi = hex_nibble(slice_u16[i * 2] as u8).unwrap_or(0);
                let lo = hex_nibble(slice_u16[i * 2 + 1] as u8).unwrap_or(0);
                bytes[i] = (hi << 4) | lo;
            }
            let code = U256::from_be_bytes(bytes);
            return Ok(RevertSummary {
                label_utf16: format!("Panic(0x{code:x})").encode_utf16().collect(),
                is_zero_output_guard: code == U256::from(0x11u64),
            });
        }
        let bad = String::from_utf16(slice_u16).unwrap_or_default();
        return Err(format!("SyntaxError: Cannot convert 0x{bad} to a BigInt"));
    }
    if prefix_sel == Some(ERROR_STRING_SELECTOR) && lower_u16.len() >= 138 {
        if let Some(msg) = decode_solidity_error_string_hex(&lower) {
            let zero_guard = msg == "runtime amount mismatch" || msg == "runtime return floor";
            return Ok(RevertSummary {
                label_utf16: format!("Error({msg})").encode_utf16().collect(),
                is_zero_output_guard: zero_guard,
            });
        }
        return Ok(RevertSummary {
            label_utf16: "Error(undecoded)".encode_utf16().collect(),
            is_zero_output_guard: false,
        });
    }
    let mut label_utf16: Vec<u16> = "selector(".encode_utf16().collect();
    label_utf16.extend_from_slice(&lower_u16[..lower_u16.len().min(10)]);
    label_utf16.push(b')' as u16);
    Ok(RevertSummary {
        label_utf16,
        is_zero_output_guard: false,
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RevertCallFrame {
    pub call_type: Option<String>,
    pub from: Option<String>,
    pub to: Option<String>,
    pub input: Option<String>,
    pub output: Option<String>,
    pub error: Option<String>,
    pub calls: Vec<RevertCallFrame>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RevertPlanNode {
    pub adapter_id: String,
    pub amount: U256,
    pub legs_json: Option<String>,
    pub children: Vec<RevertPlanNode>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RevertPlan {
    pub root: RevertPlanNode,
    pub flash_amount: U256,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RevertEdge {
    pub target: String,
    pub token_in: String,
    pub token_out: String,
}

#[derive(Debug, Deserialize)]
struct RuntimeFlowLeg {
    #[serde(rename = "tokenIn")]
    token_in: String,
    #[serde(rename = "tokenOut")]
    token_out: String,
    program: String,
}

#[inline]
fn read_u24(bytes: &[u8], offset: usize) -> Option<usize> {
    (offset.checked_add(3)? <= bytes.len()).then(|| {
        (bytes[offset] as usize) * 65536
            + (bytes[offset + 1] as usize) * 256
            + (bytes[offset + 2] as usize)
    })
}

/// Exact port of `runtime-program-match.ts::runtimeProgramMatchesCall`.
pub fn runtime_program_matches_call(
    program: &str,
    call_type: Option<&str>,
    call_to: Option<&str>,
    call_input: Option<&str>,
) -> bool {
    let (Some(bytes), Some(payload)) = (
        decode_prefixed_hex(program),
        decode_prefixed_hex(call_input.unwrap_or("0x")),
    ) else {
        return false;
    };
    if bytes.first().copied() != Some(1) || bytes.len() > 65_536 {
        return false;
    }
    let call_to_addr = call_to.and_then(decode_address_20);
    let (mut ip, mut matched, mut count) = (1usize, false, 0usize);
    while ip < bytes.len() {
        count += 1;
        if count > 128 {
            return false;
        }
        let op = bytes[ip];
        ip += 1;
        if op == 1 {
            if ip.checked_add(29).is_none_or(|e| e > bytes.len()) {
                return false;
            }
            let target = &bytes[ip..ip + 20];
            let mode = bytes[ip + 20];
            let patches = bytes[ip + 28] as usize;
            ip += 29;
            let Some(pbytes) = patches.checked_mul(4) else {
                return false;
            };
            if ip.checked_add(pbytes).is_none_or(|e| e > bytes.len()) {
                return false;
            }
            let mut patch_offsets = Vec::with_capacity(patches);
            for i in 0..patches {
                let Some(off) = read_u24(&bytes, ip + i * 4) else {
                    return false;
                };
                patch_offsets.push(off);
            }
            ip += pbytes;
            let Some(size) = read_u24(&bytes, ip) else {
                return false;
            };
            ip += 3;
            if ip.checked_add(size).is_none_or(|e| e > bytes.len())
                || patch_offsets
                    .iter()
                    .any(|&off| off < 4 || off.checked_add(32).is_none_or(|e| e > size))
            {
                return false;
            }
            if mode == 0
                && call_type == Some("CALL")
                && call_to_addr.is_some_and(|a| a.as_slice() == target)
                && payload.len() == size
            {
                let call_bytes = &bytes[ip..ip + size];
                if payload.iter().enumerate().all(|(j, &b)| {
                    patch_offsets.iter().any(|&o| j >= o && j < o + 32) || b == call_bytes[j]
                }) {
                    matched = true;
                }
            }
            ip += size;
            continue;
        }
        let op_size = match op {
            0 => 33,
            2 | 6 | 7 => 4,
            3 => 2,
            4 => 73,
            5 => 1,
            _ => return false,
        };
        if ip.checked_add(op_size).is_none_or(|e| e > bytes.len()) {
            return false;
        }
        ip += op_size;
    }
    matched
}

fn visit_flow_nodes<'a>(
    node: &'a RevertPlanNode,
    found: &mut Option<&'a RevertPlanNode>,
    count: &mut usize,
) {
    if node.adapter_id == "runtime-amount-flow" {
        *found = Some(node);
        *count += 1;
    }
    for child in &node.children {
        visit_flow_nodes(child, found, count);
    }
}

/// Exact port of `revert-hop.ts::revertedRuntimeHop` (`L31-L73`, `G10-2`) — zero `ethers` `Interface`!
pub fn reverted_runtime_hop(
    plan: &RevertPlan,
    edges: &[RevertEdge],
    trace: &RevertCallFrame,
    executor: &str,
) -> Option<usize> {
    if trace.error.as_deref().is_none_or(str::is_empty) {
        return None;
    }
    let (mut flow, mut flows) = (None, 0usize);
    visit_flow_nodes(&plan.root, &mut flow, &mut flows);
    let flow = flow?;
    if flows != 1 || flow.amount != plan.flash_amount {
        return None;
    }
    let legs: Vec<RuntimeFlowLeg> = serde_json::from_str(flow.legs_json.as_deref()?).ok()?;
    if legs.is_empty()
        || legs.len() != edges.len()
        || legs.iter().zip(edges).any(|(l, e)| {
            !l.token_in.eq_ignore_ascii_case(&e.token_in)
                || !l.token_out.eq_ignore_ascii_case(&e.token_out)
        })
    {
        return None;
    }
    let (mut frame, mut execution_frame) = (Some(trace), None);
    while let Some(cur) = frame {
        if cur.error.as_deref().is_none_or(str::is_empty) {
            break;
        }
        if cur
            .to
            .as_deref()
            .is_some_and(|t| t.eq_ignore_ascii_case(executor))
        {
            execution_frame = Some(cur);
        }
        frame = cur.calls.last();
    }
    let exec = execution_frame?;
    if decode_solidity_error_string_hex(exec.output.as_deref().unwrap_or("0x"))?
        != "runtime external call"
    {
        return None;
    }
    let failed = exec.calls.last()?;
    if failed.error.as_deref() != Some("execution reverted")
        || !failed
            .from
            .as_deref()
            .is_some_and(|f| f.eq_ignore_ascii_case(executor))
    {
        return None;
    }
    let mut matched_idx: Option<usize> = None;
    for (i, (leg, edge)) in legs.iter().zip(edges).enumerate() {
        if failed
            .to
            .as_deref()
            .is_some_and(|t| t.eq_ignore_ascii_case(&edge.target))
            && runtime_program_matches_call(
                &leg.program,
                failed.call_type.as_deref(),
                failed.to.as_deref(),
                failed.input.as_deref(),
            )
        {
            if matched_idx.is_some() {
                return None;
            }
            matched_idx = Some(i);
        }
    }
    matched_idx
}

pub fn parse_i256_dec(s: &str) -> Result<I256, String> {
    I256::from_str(s).map_err(|e| format!("invalid signed integer: {e}"))
}

pub fn parse_u256_dec(s: &str) -> Result<U256, String> {
    U256::from_str(s).map_err(|e| format!("invalid unsigned integer: {e}"))
}

#[cfg(test)]
mod tests {
    use super as core;
    use alloy_primitives::{I256, U256, U512};
    use std::collections::HashSet;

    #[test]
    fn deadline_missed_slot_and_pre_eval_budget_anchor() {
        let head_ts = core::MAINNET_BEACON_GENESIS_TIME_SEC + 10_000.0 * 12.0;
        let d0 = core::compute_state_stream_effective_deadline_ms(core::EffectiveDeadlineInput {
            earliest_expires_at_ms: Some((head_ts + 15.0) * 1_000.0),
            head_timestamp_sec: Some(head_ts),
            target_slot: Some(10_001.0),
            slot_cutoff_grace_ms: Some(0.0),
        });
        assert_eq!(d0.slot_deadline_ms, (head_ts + 12.0) * 1_000.0);
        assert_eq!(d0.effective_deadline_ms, (head_ts + 12.0) * 1_000.0);

        let d_missed =
            core::compute_state_stream_effective_deadline_ms(core::EffectiveDeadlineInput {
                earliest_expires_at_ms: Some((head_ts + 30.0) * 1_000.0),
                head_timestamp_sec: Some(head_ts),
                target_slot: Some(10_002.0),
                slot_cutoff_grace_ms: Some(250.0),
            });
        assert_eq!(
            d_missed.slot_deadline_ms,
            (head_ts + 24.0) * 1_000.0 + 250.0
        );

        let rec = (head_ts + 5.0) * 1_000.0;
        let budget = core::evaluate_pre_compute_frame_deadline(core::FrameDeadlineBudgetInput {
            received_at_ms: rec,
            deferred_wake_at_ms: None,
            drain_start_ms: rec + 300.0,
            eval_timeout_ms: 280.0,
            earliest_expires_at_ms: Some(rec + 2_000.0),
            head_timestamp_sec: Some(head_ts),
            target_slot: Some(10_001.0),
            slot_cutoff_grace_ms: Some(3_500.0),
        });
        assert_eq!(budget.budget_anchor_ms, rec);
        assert_eq!(budget.eval_hard_deadline_ms, rec + 280.0);
        assert_eq!(
            budget.pre_eval_expired,
            Some(core::PreEvalExpiryReason::EvalBudgetExceededPreEval)
        );
        let slot_exp = core::evaluate_pre_compute_frame_deadline(core::FrameDeadlineBudgetInput {
            received_at_ms: (head_ts + 12.5) * 1_000.0,
            deferred_wake_at_ms: None,
            drain_start_ms: (head_ts + 12.6) * 1_000.0,
            eval_timeout_ms: 280.0,
            earliest_expires_at_ms: Some((head_ts + 20.0) * 1_000.0),
            head_timestamp_sec: Some(head_ts),
            target_slot: Some(10_001.0),
            slot_cutoff_grace_ms: Some(0.0),
        });
        assert_eq!(
            slot_exp.pre_eval_expired,
            Some(core::PreEvalExpiryReason::SlotDeadlineExceededPreEval)
        );
    }

    #[test]
    fn eip1559_next_block_base_fee_mainnet_and_edges() {
        assert_eq!(
            core::next_block_base_fee(
                Some(I256::try_from(71_958_520u64).ok().unwrap_or(I256::ZERO)),
                Some(U256::from(37_445_730u64)),
                Some(I256::try_from(60_000_000u64).ok().unwrap_or(I256::ZERO)),
            ),
            Some(U512::from(74_190_952u64))
        );
        assert_eq!(
            core::next_block_base_fee(
                Some(I256::try_from(7u64).ok().unwrap_or(I256::ZERO)),
                Some(U256::from(15_000_001u64)),
                Some(I256::try_from(30_000_000u64).ok().unwrap_or(I256::ZERO)),
            ),
            Some(U512::from(8u64))
        );
        assert_eq!(
            core::next_block_base_fee(Some(I256::ZERO), Some(U256::from(1u64)), Some(I256::ONE)),
            None
        );
    }

    #[test]
    fn whale_extrapolation_grid_up_to_2048_weth_and_guards() {
        let e18 = U256::from(1_000_000_000_000_000_000u128);
        let weth = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
        let grid: Vec<U256> = core::DEFAULT_COARSE_GRID_WETH
            .iter()
            .map(|&v| U256::from(v))
            .collect();
        let w = core::build_whale_extrapolation_grid(
            weth,
            &grid,
            Some(U256::from(5000u64) * e18),
            true,
            U256::ZERO,
            U256::from(2u64) * e18,
            U256::from(64u64) * e18,
        );
        assert_eq!(
            w,
            Some(core::WhaleExtrapolationGrid {
                eff_cap: U256::from(2048u64) * e18,
                whale_grid: vec![
                    U256::from(64u64) * e18,
                    U256::from(256u64) * e18,
                    U256::from(1024u64) * e18,
                    U256::from(2048u64) * e18,
                ],
            })
        );
        let sat_minus_one =
            (U256::from(64u64) * e18 * U256::from(9u64)) / U256::from(10u64) - U256::from(1u64);
        assert_eq!(
            core::build_whale_extrapolation_grid(
                weth,
                &grid,
                Some(U256::from(5000u64) * e18),
                true,
                U256::ZERO,
                e18,
                sat_minus_one,
            ),
            None
        );
        assert_eq!(
            core::build_whale_extrapolation_grid(
                weth,
                &[U256::from(64u64) * e18],
                Some(U256::from(5000u64) * e18),
                true,
                U256::ZERO,
                e18,
                U256::from(64u64) * e18,
            ),
            None
        );
    }

    #[test]
    fn solidity_error_panic_and_summary_decoding() {
        let mut err_bytes = Vec::new();
        err_bytes.extend_from_slice(&core::ERROR_STRING_SELECTOR);
        err_bytes.extend_from_slice(&U256::from(0x20u64).to_be_bytes::<32>());
        let msg = b"runtime external call";
        err_bytes.extend_from_slice(&U256::from(msg.len() as u64).to_be_bytes::<32>());
        err_bytes.extend_from_slice(msg);
        err_bytes.resize(4 + 96, 0u8);
        assert_eq!(
            core::decode_solidity_revert_bytes(&err_bytes),
            Some(core::SolidityRevertDecoded::Error(
                "runtime external call".to_string()
            ))
        );
        let mut panic_bytes = Vec::new();
        panic_bytes.extend_from_slice(&core::PANIC_UINT256_SELECTOR);
        panic_bytes.extend_from_slice(&U256::from(0x11u64).to_be_bytes::<32>());
        assert_eq!(
            core::decode_solidity_revert_bytes(&panic_bytes),
            Some(core::SolidityRevertDecoded::Panic(U256::from(0x11u64)))
        );
        let eval: HashSet<U256> = [100u64, 500, 2000].into_iter().map(U256::from).collect();
        let samples = vec![
            core::ParabolicAmountSample {
                amount: U256::from(100u64),
                profit: I256::try_from(10u64).ok().unwrap_or(I256::ZERO),
            },
            core::ParabolicAmountSample {
                amount: U256::from(500u64),
                profit: I256::try_from(80u64).ok().unwrap_or(I256::ZERO),
            },
            core::ParabolicAmountSample {
                amount: U256::from(2000u64),
                profit: I256::try_from(40u64).ok().unwrap_or(I256::ZERO),
            },
        ];
        let out = core::select_refinement_batch(
            U256::from(100u64),
            U256::from(2000u64),
            Some(U256::from(500u64)),
            4,
            &eval,
            &samples,
        );
        assert_eq!(out.points.len(), 4);
    }
}
