//! Wave R2 L0 Incremental Pricing Coordinator (`blockscan-state-coordinator.ts` +
//! `blockscan-reorg-activity.ts` + R-25 dynamic bounded `force_refresh_keys` + R-28 zero-copy
//! `ArcSwap<BlockSnapshot>` publication).
//!
//! Hard invariants:
//! - `#![forbid(unsafe_code)]`
//! - ZERO raw `SystemTime::now()` calls (all timing uses `&dyn RuntimeClock`)
//! - ZERO mutation of `continuation_identity` or persisted L0 `touched.json` on dynamic
//!   `force_refresh_keys` (R-25, hard cap `2,048` = `SINGLE_LEG_SELF_HEAL_FORCE_REFRESH_CAP`)
//! - Zero-copy `Arc<StaticTopology>` preservation across every block cutover & reorg (R-28)
//! - Offloads bulk/REVM quote execution off Tokio I/O threads onto `BULK_POOL` (R-26 / R-29)

#![forbid(unsafe_code)]

use std::cmp::Ordering;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque};
use std::fmt;
use std::sync::atomic::AtomicBool;
use std::sync::Arc;
use std::time::Duration;

use alloy_primitives::{Address, B256, U256, U512};
use mev_contracts::{
    BlockHeaderSummary, BlockSnapshot, BlockSnapshotStore, ComputePriorityTier, ComputeStage,
    EdgeQuoteEntry, QuoteOverlay, RuntimeClock, SINGLE_LEG_SELF_HEAL_FORCE_REFRESH_CAP,
    ShardedQuoteMap, StaticTopology, TokenMarkRate,
};
use mev_revm::{
    FlatComputePool, FlatJobSpec, exec_facts::ExecFact, is_current_thread_in_any_flat_pool,
    is_hot_in_flight, shared_delayed_retry_queue, shared_flat_bulk_pool, shared_flat_hot_pool,
};
use mev_selector_vm::runtime::{RevmBlockContext, SingleLegQuoteOutcome};
use num_bigint::BigInt;

use super::effective_mid::{
    BlockSourceAnchor, CANONICAL_MAINNET_WETH_ADDR, DEFAULT_EFFECTIVE_WETH_INPUT_WEI,
    EffectiveMidRow, EffectiveMidStatus, RawTokenRate, compare_rates, is_partial_fill_quote_u256,
    u256_to_bigint,
};
use super::state_backend::{
    BatchSingleLegQuoteInput, LiveMdbxStateBackend, PinnedRevmExecutor, PinnedStateProvider,
    PricingErrorClass, PricingStateError, classify_pricing_error_message, parse_typed_infra_error,
};
use super::{IncrementalPricingOutcome, build_next_block_snapshot};
use crate::touch::{BlockTouchMatchResult, BlockTouchSet};

const NATIVE_ETH_ENTRY_ADDR: Address = Address::ZERO;
/// Exact rational upper bound `best_buy_from_weth[tok] * cand <= 5/4` (`1.25`) guarding 3-round
/// Bellman-Ford `MAX` token-to-WETH marks against phantom/broken one-way pool overvaluation
/// (`C12.3C`, protecting `PriorityFee0x08` ETH gas conversion at `settlement.rs`).
const TOKEN_MARK_ROUND_TRIP_CAP_NUM: u32 = 5;
const TOKEN_MARK_ROUND_TRIP_CAP_DEN: u32 = 4;
const TOKEN_MARK_BF_ROUNDS: usize = 3;

fn bigint_to_f64_shifted(v: &BigInt, shift_bits: u64) -> f64 {
    if shift_bits == 0 {
        let (_, digits) = v.to_u64_digits();
        let mut acc = 0.0f64;
        for &d in digits.iter().rev() {
            acc = acc * 18_446_744_073_709_551_616.0 + (d as f64);
        }
        acc
    } else {
        let shifted = v >> shift_bits;
        let (_, digits) = shifted.to_u64_digits();
        let mut acc = 0.0f64;
        for &d in digits.iter().rev() {
            acc = acc * 18_446_744_073_709_551_616.0 + (d as f64);
        }
        acc
    }
}

fn bigint_ratio_f64(num: &BigInt, den: &BigInt) -> f64 {
    if num.sign() != num_bigint::Sign::Plus || den.sign() != num_bigint::Sign::Plus {
        return f64::NAN;
    }
    let max_bits = num.bits().max(den.bits());
    let shift = max_bits.saturating_sub(512);
    let nf = bigint_to_f64_shifted(num, shift);
    let df = bigint_to_f64_shifted(den, shift);
    if df > 0.0 && nf.is_finite() && df.is_finite() {
        nf / df
    } else {
        f64::NAN
    }
}

#[inline]
fn is_normal_fast_f64(v: f64) -> bool {
    v.is_finite() && v > 1e-150 && v < 1e150
}

#[derive(Debug, Clone)]
struct ExactMarkRate {
    rate: RawTokenRate,
    approx_f64: f64,
}

impl ExactMarkRate {
    #[inline]
    fn one() -> Self {
        Self {
            rate: RawTokenRate {
                num: BigInt::from(1u8),
                den: BigInt::from(1u8),
            },
            approx_f64: 1.0,
        }
    }

    #[inline]
    fn from_fast(r: FastEdgeRate) -> Self {
        let rate = r.to_raw_token_rate();
        let approx_f64 = if is_normal_fast_f64(r.approx_f64) {
            r.approx_f64
        } else {
            bigint_ratio_f64(&rate.num, &rate.den)
        };
        Self { rate, approx_f64 }
    }

    #[inline]
    fn mul_fast(&self, edge: FastEdgeRate) -> Self {
        let edge_big = edge.to_raw_token_rate();
        let rate = RawTokenRate {
            num: &self.rate.num * &edge_big.num,
            den: &self.rate.den * &edge_big.den,
        };
        let approx_prod = self.approx_f64 * edge.approx_f64;
        let approx_f64 = if is_normal_fast_f64(self.approx_f64)
            && is_normal_fast_f64(edge.approx_f64)
            && is_normal_fast_f64(approx_prod)
        {
            approx_prod
        } else {
            bigint_ratio_f64(&rate.num, &rate.den)
        };
        Self { rate, approx_f64 }
    }

    #[inline]
    fn is_strictly_greater_than(&self, other: &Self) -> bool {
        if is_normal_fast_f64(self.approx_f64) && is_normal_fast_f64(other.approx_f64) {
            let diff = self.approx_f64 - other.approx_f64;
            let tol = (self.approx_f64 + other.approx_f64) * 1e-10;
            if diff > tol {
                return true;
            }
            if diff < -tol {
                return false;
            }
        }
        compare_rates(&self.rate, &other.rate) == Ordering::Greater
    }

    /// Deterministic ordering: exact rational value DESC, breaking rational ties by smaller
    /// `(num, den)` so `HashMap` iteration order can NEVER affect emitted `(U256, U256)` pairs.
    #[inline]
    fn beats_deterministic(&self, other: &Self) -> bool {
        if is_normal_fast_f64(self.approx_f64) && is_normal_fast_f64(other.approx_f64) {
            let diff = self.approx_f64 - other.approx_f64;
            let tol = (self.approx_f64 + other.approx_f64) * 1e-10;
            if diff > tol {
                return true;
            }
            if diff < -tol {
                return false;
            }
        }
        match compare_rates(&self.rate, &other.rate) {
            Ordering::Greater => true,
            Ordering::Less => false,
            Ordering::Equal => {
                (&self.rate.num, &self.rate.den) < (&other.rate.num, &other.rate.den)
            }
        }
    }
}

/// Exact round-trip lower-bound check (`>= 1/2 = 0.5`) paired with [`passes_mark_round_trip_cap`]
/// (`<= 5/4 = 1.25`) to identify tokens with a verified tight 1-hop direct WETH market (`[0.5, 1.25]`).
#[inline]
fn passes_verified_direct_market_floor(buy_from_weth: &ExactMarkRate, sell_to_weth: &ExactMarkRate) -> bool {
    if is_normal_fast_f64(buy_from_weth.approx_f64) && is_normal_fast_f64(sell_to_weth.approx_f64) {
        let prod = buy_from_weth.approx_f64 * sell_to_weth.approx_f64;
        if prod.is_finite() {
            if prod > 0.500_001 {
                return true;
            }
            if prod < 0.499_999 {
                return false;
            }
        }
    }
    let lhs = (&buy_from_weth.rate.num * &sell_to_weth.rate.num) * BigInt::from(2u8);
    let rhs = &buy_from_weth.rate.den * &sell_to_weth.rate.den;
    lhs >= rhs
}

/// Exact round-trip upper-bound guard: returns `true` iff `buy_from_weth * cand_sell_to_weth <= 1.25`
/// (`5/4`), using an IEEE-754 fast-path far from the boundary and exact `BigInt` cross-multiplication
/// anywhere near `1.25` or for extreme-magnitude decimals.
#[inline]
fn passes_mark_round_trip_cap(buy_from_weth: &ExactMarkRate, cand: &ExactMarkRate) -> bool {
    if is_normal_fast_f64(buy_from_weth.approx_f64) && is_normal_fast_f64(cand.approx_f64) {
        let prod = buy_from_weth.approx_f64 * cand.approx_f64;
        if prod.is_finite() {
            if prod < 1.249_999 {
                return true;
            }
            if prod > 1.250_001 {
                return false;
            }
        }
    }
    let lhs = (&buy_from_weth.rate.num * &cand.rate.num) * BigInt::from(TOKEN_MARK_ROUND_TRIP_CAP_DEN);
    let rhs = (&buy_from_weth.rate.den * &cand.rate.den) * BigInt::from(TOKEN_MARK_ROUND_TRIP_CAP_NUM);
    lhs <= rhs
}

/// Projects an exact positive `RawTokenRate` into a strictly positive, finite `(U256, U256)` pair:
/// - Preserves exact `(num, den)` when both fit in `U256`;
/// - Reduces by exact `gcd(num, den)` when a 2/3-hop product exceeds 256 bits;
/// - Conservatively shifts right (rounding denominator UP so ratio NEVER increases past `1.25`)
///   only if reduced coprime terms still exceed 256 bits.
fn exact_rate_to_positive_u256_pair(rate: &RawTokenRate) -> Option<(U256, U256)> {
    if rate.num.sign() != num_bigint::Sign::Plus || rate.den.sign() != num_bigint::Sign::Plus {
        return None;
    }
    if let Some((n, d)) = rate.to_u256_pair() {
        if !n.is_zero() && !d.is_zero() {
            return Some((n, d));
        }
    }
    let g = num_integer::Integer::gcd(&rate.num, &rate.den);
    let reduced = if g > BigInt::from(1u8) {
        RawTokenRate {
            num: &rate.num / &g,
            den: &rate.den / &g,
        }
    } else {
        rate.clone()
    };
    if let Some((n, d)) = reduced.to_u256_pair() {
        if !n.is_zero() && !d.is_zero() {
            return Some((n, d));
        }
    }
    let max_bits = reduced.num.bits().max(reduced.den.bits());
    let shift = max_bits.saturating_sub(256);
    if shift == 0 {
        return None;
    }
    let mut num_s: BigInt = &reduced.num >> shift;
    let mut den_s: BigInt = &reduced.den >> shift;
    if ((&den_s) << shift) < reduced.den {
        den_s += 1u8;
    }
    if den_s.bits() > 256 {
        num_s >>= 1usize;
        let den_odd = ((&den_s >> 1usize) << 1usize) < den_s;
        den_s >>= 1usize;
        if den_odd {
            den_s += 1u8;
        }
    }
    let scaled = RawTokenRate {
        num: num_s,
        den: den_s,
    };
    scaled
        .to_u256_pair()
        .filter(|(n, d)| !n.is_zero() && !d.is_zero())
}

/// Zero-allocation conversion of `U256` to IEEE-754 `f64`.
#[inline]
fn u256_to_f64(v: U256) -> f64 {
    let limbs = v.as_limbs();
    let mut acc = limbs[3] as f64;
    acc = acc * 18_446_744_073_709_551_616.0 + (limbs[2] as f64);
    acc = acc * 18_446_744_073_709_551_616.0 + (limbs[1] as f64);
    acc * 18_446_744_073_709_551_616.0 + (limbs[0] as f64)
}

/// Zero-allocation stack rate for single-leg `(amount_out, amount_in)` edges with precomputed `f64`
/// fast-path ratio and exact stack `U512` cross-multiplication tie-breaker (1:1 with `compare_rates`).
#[derive(Debug, Clone, Copy)]
struct FastEdgeRate {
    approx_f64: f64,
    num: U256,
    den: U256,
    leaves_standing_position: bool,
}

impl FastEdgeRate {
    #[inline]
    fn new(num: U256, den: U256, leaves_standing_position: bool) -> Self {
        let nf = u256_to_f64(num);
        let df = u256_to_f64(den);
        let approx_f64 = if df > 0.0 { nf / df } else { f64::NAN };
        Self {
            approx_f64,
            num,
            den,
            leaves_standing_position,
        }
    }

    #[inline]
    fn cmp_exact(&self, other: &Self) -> Ordering {
        if self.approx_f64.is_finite() && other.approx_f64.is_finite() {
            let diff = self.approx_f64 - other.approx_f64;
            let tol = (self.approx_f64 + other.approx_f64) * 1e-11;
            if diff > tol {
                return Ordering::Greater;
            }
            if diff < -tol {
                return Ordering::Less;
            }
        }
        (U512::from(self.num) * U512::from(other.den))
            .cmp(&(U512::from(other.num) * U512::from(self.den)))
    }

    #[inline]
    fn to_raw_token_rate(self) -> RawTokenRate {
        RawTokenRate {
            num: u256_to_bigint(self.num),
            den: u256_to_bigint(self.den),
        }
    }
}

/// Hard cap on bounded dynamic self-heal force-refresh edge IDs (matches TS `2,048`).
pub const MAX_DYNAMIC_FORCE_REFRESH_EDGE_IDS: usize = SINGLE_LEG_SELF_HEAL_FORCE_REFRESH_CAP;

/// Bounded dynamic force-refresh resolution result (strictly in-memory; NEVER persisted to L0
/// `touched.json` or hashed into `continuationIdentity`).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ResolvedForceRefreshInputs {
    pub edge_ids: BTreeSet<String>,
    pub touched_state_keys: BTreeSet<String>,
    pub raw_input_count: usize,
    pub capped_out_count: usize,
}

/// Pure deterministic resolver mirroring `live-blockscan-runtime.ts::resolveDynamicForceRefreshInputs`:
/// enforces hard cap `min(cap, 2_048)` on unique non-empty edge IDs and maps matched topology edges
/// to their in-memory `touched_state_keys` without mutating any persisted L0 touch or identity artifact.
pub fn resolve_dynamic_force_refresh_inputs(
    raw_edge_ids: &[String],
    topology: &StaticTopology,
    pricing_state_key_by_edge_id: Option<&BTreeMap<String, String>>,
    cap: usize,
) -> ResolvedForceRefreshInputs {
    let hard_cap = cap.min(MAX_DYNAMIC_FORCE_REFRESH_EDGE_IDS);
    let mut edge_ids = BTreeSet::new();
    let mut touched_state_keys = BTreeSet::new();
    if hard_cap == 0 || raw_edge_ids.is_empty() {
        return ResolvedForceRefreshInputs {
            edge_ids,
            touched_state_keys,
            raw_input_count: raw_edge_ids.len(),
            capped_out_count: raw_edge_ids.len(),
        };
    }

    let mut seen_unique = BTreeSet::new();
    let mut capped_out_count = 0usize;
    for raw in raw_edge_ids {
        let trimmed = raw.trim();
        if trimmed.is_empty() || !seen_unique.insert(trimmed.to_string()) {
            continue;
        }
        if edge_ids.len() >= hard_cap {
            capped_out_count += 1;
            continue;
        }
        if let Some(&edge_idx) = topology.edge_index_by_id.get(trimmed) {
            let rec = &topology.edges[edge_idx];
            edge_ids.insert(rec.edge_id.clone());
            let state_key = pricing_state_key_by_edge_id
                .and_then(|m| m.get(&rec.edge_id))
                .cloned()
                .unwrap_or_else(|| rec.state_resource_key.clone())
                .to_ascii_lowercase();
            touched_state_keys.insert(state_key);
        } else {
            // Preserve unknown edge IDs up to hard cap so cap enforcement is strictly bounded.
            edge_ids.insert(trimmed.to_string());
        }
    }

    ResolvedForceRefreshInputs {
        edge_ids,
        touched_state_keys,
        raw_input_count: raw_edge_ids.len(),
        capped_out_count,
    }
}

/// Request passed to an [`L0EdgeQuoter`] when repricing a single dirty or force-refreshed edge.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EdgeProbeRequest {
    pub edge_id: String,
    pub instance_key: String,
    pub pool_address: Address,
    pub token_in: Address,
    pub token_out: Address,
    pub amount_in_raw: U256,
    pub block_number: u64,
    pub block_hash: B256,
}

/// Result returned by an [`L0EdgeQuoter`] for one edge probe.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EdgeProbeResult {
    pub amount_in_raw: U256,
    pub amount_out_raw: Option<U256>,
    /// Actual input debited by execution; if `< 99%` of `amount_in_raw` (beyond 1-wei tolerance),
    /// the coordinator rejects the partial fill 1:1 with `isPartialFillQuote`.
    pub amount_spent_raw: Option<U256>,
    pub evm_revert_observed: bool,
    pub unsupported: bool,
    pub disable_for_run: bool,
    /// Measured single-leg execution gas used (`0` if unmeasured / mocked).
    pub gas_used: u64,
}

/// Default maximum multi-hop forward-propagation depth for cold-start L0 pricing (`P0-01`).
pub const DEFAULT_COLD_START_MAX_HOPS: usize = 4;

/// Default minimum capacity for the recent canonical parent-snapshot ring buffer (`P0-01`/`P0-03`).
pub const DEFAULT_RECENT_SNAPSHOT_RING_CAP: usize = 16;

/// Canonical single-source-of-truth L0 probe admission classification shared identically by
/// cold-start multi-hop forward pricing and per-block incremental updates (`P0-01`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum L0ProbeAdmission {
    /// Admitted positive, non-partial-fill quote with verified `amount_spent_raw` evidence.
    Admitted {
        amount_in_raw: U256,
        amount_out_raw: U256,
        amount_spent_raw: U256,
        gas_used: u64,
    },
    /// Permanently disabled for this run (`res.disable_for_run`).
    DisableForRun { evm_revert_observed: bool },
    /// Unsupported edge (`res.unsupported`).
    Unsupported { evm_revert_observed: bool },
    /// Execution returned zero output (`Some(0)`).
    NoOutput {
        amount_in_raw: U256,
        amount_spent_raw: Option<U256>,
        evm_revert_observed: bool,
    },
    /// Rejected quote (partial fill `< 99%`, missing `amount_spent_raw`, zero input, or `None` output).
    Rejected {
        amount_in_raw: U256,
        amount_spent_raw: Option<U256>,
        evm_revert_observed: bool,
        reason: &'static str,
    },
}

/// Canonical producer-side conversion from raw `(numerator, denominator)` WETH mark pairs into
/// [`BTreeMap<Address, TokenMarkRate>`] (`C12.3A` Dedup #7).
pub fn build_token_to_weth_ratios(
    ratios: impl IntoIterator<Item = (Address, (U256, U256))>,
) -> BTreeMap<Address, TokenMarkRate> {
    ratios
        .into_iter()
        .filter_map(|(tok, (num, den))| TokenMarkRate::from_u256(num, den).map(|rate| (tok, rate)))
        .collect()
}

/// Shared canonical L0 quote admission rule (`P0-01`).
///
/// Enforces identical partial-fill (`is_partial_fill_quote_u256`), `amount_spent_raw` evidence,
/// non-zero input/output, `unsupported`, and `disable_for_run` validation for BOTH cold-start
/// multi-hop pricing and per-block incremental updates.
pub fn admit_l0_probe_outcome(res: &EdgeProbeResult) -> L0ProbeAdmission {
    if res.disable_for_run {
        return L0ProbeAdmission::DisableForRun {
            evm_revert_observed: res.evm_revert_observed,
        };
    }
    if res.unsupported {
        return L0ProbeAdmission::Unsupported {
            evm_revert_observed: res.evm_revert_observed,
        };
    }
    let has_spent_evidence = res.amount_spent_raw.is_some();
    let partial_fill =
        is_partial_fill_quote_u256(Some(res.amount_in_raw), res.amount_spent_raw);
    match res.amount_out_raw {
        Some(out_wei)
            if !out_wei.is_zero()
                && !res.amount_in_raw.is_zero()
                && has_spent_evidence
                && !partial_fill =>
        {
            L0ProbeAdmission::Admitted {
                amount_in_raw: res.amount_in_raw,
                amount_out_raw: out_wei,
                amount_spent_raw: res.amount_spent_raw.unwrap_or(res.amount_in_raw),
                gas_used: res.gas_used,
            }
        }
        Some(out_wei) if out_wei.is_zero() => L0ProbeAdmission::NoOutput {
            amount_in_raw: res.amount_in_raw,
            amount_spent_raw: res.amount_spent_raw,
            evm_revert_observed: res.evm_revert_observed,
        },
        _ => {
            let reason = if res.amount_in_raw.is_zero() {
                "zero_amount_in"
            } else if !has_spent_evidence {
                "missing_amount_spent_evidence"
            } else if partial_fill {
                "partial_fill_rejected"
            } else {
                "quote_failed_no_output"
            };
            L0ProbeAdmission::Rejected {
                amount_in_raw: res.amount_in_raw,
                amount_spent_raw: res.amount_spent_raw,
                evm_revert_observed: res.evm_revert_observed,
                reason,
            }
        }
    }
}

/// Typed per-probe outcome error preserving structured [`PricingStateError`] classification
/// (`RetryableInfra` vs `FatalInfra` vs confirmed per-edge `EdgeBusiness` — `C12.0`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum L0ProbeError {
    /// Transient batch-level infrastructure error (`StaleTip`, `StateMaskingActive`,
    /// `ConcurrentMutation`): NEVER disable individual edges; abort & roll back the batch.
    RetryableInfra(PricingStateError),
    /// Fatal batch-level infrastructure error (`ThreadDisciplineViolation`, `DecodeError`,
    /// `InvalidEncoding`, `MdbxUnavailable`, fatal DB read error): NEVER retry & NEVER disable.
    FatalInfra(PricingStateError),
    /// Confirmed per-edge business failure (EVM revert, calldata build failure, non-standard
    /// token `balanceOf` slot miss): affects ONLY the individual edge.
    EdgeBusiness(String),
}

impl L0ProbeError {
    pub fn from_pricing_state_error(err: PricingStateError) -> Self {
        match err.classify() {
            PricingErrorClass::RetryableInfra => Self::RetryableInfra(err),
            PricingErrorClass::FatalInfra => Self::FatalInfra(err),
            PricingErrorClass::EdgeBusiness => Self::EdgeBusiness(err.to_string()),
        }
    }

    /// Defense-in-depth fallback classifier for legacy `Result<EdgeProbeResult, String>` mocks.
    pub fn from_legacy_message(msg: String) -> Self {
        match classify_pricing_error_message(&msg, false) {
            PricingErrorClass::RetryableInfra => {
                let typed = parse_typed_infra_error(&msg, 0, B256::ZERO)
                    .unwrap_or(PricingStateError::ConcurrentMutation(msg));
                Self::RetryableInfra(typed)
            }
            PricingErrorClass::FatalInfra => {
                let typed = parse_typed_infra_error(&msg, 0, B256::ZERO)
                    .unwrap_or(PricingStateError::Mdbx(msg));
                Self::FatalInfra(typed)
            }
            PricingErrorClass::EdgeBusiness => Self::EdgeBusiness(msg),
        }
    }
}

impl fmt::Display for L0ProbeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::RetryableInfra(e) => write!(f, "{e}"),
            Self::FatalInfra(e) => write!(f, "{e}"),
            Self::EdgeBusiness(m) => f.write_str(m),
        }
    }
}

impl std::error::Error for L0ProbeError {}

#[cfg(test)]
#[inline]
pub(crate) fn is_fatal_l0_infra_error(msg: &str) -> bool {
    classify_pricing_error_message(msg, false) != PricingErrorClass::EdgeBusiness
}

/// Summary returned by [`L0PricingEngine::run_cold_start_multi_hop_pricing`] (`P0-01`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ColdStartMultiHopOutcome {
    pub block_number: u64,
    pub block_hash: B256,
    pub rounds_executed: usize,
    pub total_probed_edges: usize,
    pub admitted_quote_count: usize,
    pub disabled_edge_count: usize,
    pub token_to_weth_ratio_count: usize,
    pub round_admitted_counts: Vec<usize>,
}

/// Pluggable edge-probing boundary (implemented by real `mev-revm` + `mev-selector-vm`
/// [`RevmSingleLegQuoter`] as well as deterministic unit test quoters).
pub trait L0EdgeQuoter: Send + Sync {
    fn probe_edge(
        &self,
        req: &EdgeProbeRequest,
        clock: &dyn RuntimeClock,
    ) -> Result<EdgeProbeResult, String>;

    /// Worker-local batch probing hook invoked per chunk during cutover / cold-start L0 pricing so
    /// MDBX-backed quoters reuse ONE verified `MdbxBatchTx` + `StateDbView` per worker chunk
    /// (dropping RO txns at chunk end per R-03; default delegates 1:1 to [`Self::probe_edge`]).
    fn probe_edge_batch(
        &self,
        reqs: &[EdgeProbeRequest],
        clock: &dyn RuntimeClock,
    ) -> Vec<Result<EdgeProbeResult, String>> {
        reqs.iter().map(|req| self.probe_edge(req, clock)).collect()
    }

    /// Typed single-edge probe preserving structured [`PricingStateError`] classification
    /// (`RetryableInfra` vs `FatalInfra` vs `EdgeBusiness`). Default delegates to [`Self::probe_edge`]
    /// with defense-in-depth string classification for legacy test mocks.
    fn probe_edge_typed(
        &self,
        req: &EdgeProbeRequest,
        clock: &dyn RuntimeClock,
    ) -> Result<EdgeProbeResult, L0ProbeError> {
        self.probe_edge(req, clock)
            .map_err(L0ProbeError::from_legacy_message)
    }

    /// Typed worker-local batch probing hook preserving structured [`PricingStateError`]
    /// classification without string flattening. Default delegates to [`Self::probe_edge_batch`].
    fn probe_edge_batch_typed(
        &self,
        reqs: &[EdgeProbeRequest],
        clock: &dyn RuntimeClock,
    ) -> Vec<Result<EdgeProbeResult, L0ProbeError>> {
        self.probe_edge_batch(reqs, clock)
            .into_iter()
            .map(|res| res.map_err(L0ProbeError::from_legacy_message))
            .collect()
    }

    /// Optional `'static` chunk executor for zero-unsafe flat non-nesting parallel dispatch onto
    /// [`mev_revm::FlatComputePool`] (`mev-hot-*` / `mev-bulk-*`, `C12.2C`).
    ///
    /// Production MDBX/REVM quoters (`ProductionL0EdgeQuoter`, `MdbxSingleLegQuoter`) return
    /// `Some(...)` so [`L0PricingEngine`] partitions dirty edges into bounded chunks and submits
    /// them via `FlatComputePool::submit_flat_items` with ZERO Rayon and ZERO unsafe lifetime
    /// erasure. Non-`'static` unit-test mocks inherit `None` and run deterministically inline.
    fn prepare_flat_batch_executor(
        &self,
        _reqs: &[EdgeProbeRequest],
        _clock_ms: u64,
    ) -> Option<FlatL0BatchExecutor> {
        None
    }
}

/// Owned `'static` batch chunk executor used by [`L0PricingEngine`] to submit L0 probe chunks
/// flatly onto [`FlatComputePool`] (`C12.2C`).
pub type FlatL0BatchExecutor = Arc<
    dyn Fn(&[EdgeProbeRequest]) -> Vec<Result<EdgeProbeResult, L0ProbeError>>
        + Send
        + Sync
        + 'static,
>;

impl<Q: L0EdgeQuoter + ?Sized> L0EdgeQuoter for &Q {
    fn probe_edge(
        &self,
        req: &EdgeProbeRequest,
        clock: &dyn RuntimeClock,
    ) -> Result<EdgeProbeResult, String> {
        (**self).probe_edge(req, clock)
    }

    fn probe_edge_batch(
        &self,
        reqs: &[EdgeProbeRequest],
        clock: &dyn RuntimeClock,
    ) -> Vec<Result<EdgeProbeResult, String>> {
        (**self).probe_edge_batch(reqs, clock)
    }

    fn probe_edge_typed(
        &self,
        req: &EdgeProbeRequest,
        clock: &dyn RuntimeClock,
    ) -> Result<EdgeProbeResult, L0ProbeError> {
        (**self).probe_edge_typed(req, clock)
    }

    fn probe_edge_batch_typed(
        &self,
        reqs: &[EdgeProbeRequest],
        clock: &dyn RuntimeClock,
    ) -> Vec<Result<EdgeProbeResult, L0ProbeError>> {
        (**self).probe_edge_batch_typed(reqs, clock)
    }

    fn prepare_flat_batch_executor(
        &self,
        reqs: &[EdgeProbeRequest],
        clock_ms: u64,
    ) -> Option<FlatL0BatchExecutor> {
        (**self).prepare_flat_batch_executor(reqs, clock_ms)
    }
}

/// Legacy offline/test-only single-leg BotVM `execSubscript` edge quoter executing over a
/// [`PinnedStateProvider`] (retired from production L0/cutover in `C12.3A`, where
/// `ProductionL0EdgeQuoter` executes exclusively on `mev_revm::RevmCoreInner` `DirtyEvm`;
/// retained strictly for `tests/stage2a_l0_pricing.rs` backward compatibility).
pub struct RevmSingleLegQuoter<P, F>
where
    P: PinnedStateProvider,
    F: Fn(&EdgeProbeRequest) -> Result<Vec<u8>, String> + Send + Sync,
{
    pub provider: P,
    pub executor_vm: PinnedRevmExecutor,
    pub executor: Address,
    pub caller: Option<Address>,
    pub gas_limit: Option<u64>,
    pub build_calldata: F,
}

impl<P, F> L0EdgeQuoter for RevmSingleLegQuoter<P, F>
where
    P: PinnedStateProvider,
    F: Fn(&EdgeProbeRequest) -> Result<Vec<u8>, String> + Send + Sync,
{
    fn probe_edge(
        &self,
        req: &EdgeProbeRequest,
        clock: &dyn RuntimeClock,
    ) -> Result<EdgeProbeResult, String> {
        self.probe_edge_typed(req, clock).map_err(|e| e.to_string())
    }

    fn probe_edge_typed(
        &self,
        req: &EdgeProbeRequest,
        clock: &dyn RuntimeClock,
    ) -> Result<EdgeProbeResult, L0ProbeError> {
        let calldata = (self.build_calldata)(req).map_err(L0ProbeError::EdgeBusiness)?;
        let outcome = self
            .executor_vm
            .quote_single_leg_botvm(
                &self.provider,
                self.executor,
                self.caller,
                req.token_in,
                req.token_out,
                req.amount_in_raw,
                &calldata,
                self.gas_limit,
                clock,
            )
            .map_err(L0ProbeError::from_pricing_state_error)?;
        if let ExecFact::InfraError {
            ref stage,
            ref code,
            ref message,
        } = outcome.exec_fact
        {
            if stage == "balance_slot_discovery" && code == "SLOT_NOT_FOUND" {
                return Err(L0ProbeError::EdgeBusiness(format!(
                    "indeterminate quote infra error on {}: {:?}",
                    req.edge_id, outcome.exec_fact
                )));
            }
            if let Some(typed_err) =
                parse_typed_infra_error(message, req.block_number, req.block_hash)
            {
                return Err(L0ProbeError::from_pricing_state_error(typed_err));
            }
            return Err(L0ProbeError::FatalInfra(PricingStateError::RevmExecution(
                format!(
                    "indeterminate quote infra error on {}: {:?}",
                    req.edge_id, outcome.exec_fact
                ),
            )));
        }
        let evm_revert_observed = matches!(outcome.exec_fact, ExecFact::VerifiedRevert { .. });
        if !evm_revert_observed && outcome.amount_out.is_some() && outcome.amount_spent.is_none() {
            return Err(L0ProbeError::EdgeBusiness(format!(
                "indeterminate quote on {}: missing amount_spent balance evidence",
                req.edge_id
            )));
        }
        Ok(EdgeProbeResult {
            amount_in_raw: outcome.amount_in,
            amount_out_raw: outcome.amount_out,
            amount_spent_raw: outcome.amount_spent,
            evm_revert_observed,
            unsupported: false,
            disable_for_run: false,
            gas_used: outcome.gas_used,
        })
    }

    fn probe_edge_batch_typed(
        &self,
        reqs: &[EdgeProbeRequest],
        clock: &dyn RuntimeClock,
    ) -> Vec<Result<EdgeProbeResult, L0ProbeError>> {
        reqs.iter()
            .map(|req| self.probe_edge_typed(req, clock))
            .collect()
    }
}

fn map_single_leg_outcome_to_probe_result_typed(
    edge_id: &str,
    block_number: u64,
    block_hash: B256,
    outcome: SingleLegQuoteOutcome,
) -> Result<EdgeProbeResult, L0ProbeError> {
    if let ExecFact::InfraError {
        ref stage,
        ref code,
        ref message,
    } = outcome.exec_fact
    {
        if stage == "balance_slot_discovery" && code == "SLOT_NOT_FOUND" {
            return Err(L0ProbeError::EdgeBusiness(format!(
                "indeterminate quote infra error on {edge_id}: {:?}",
                outcome.exec_fact
            )));
        }
        if let Some(typed_err) = parse_typed_infra_error(message, block_number, block_hash) {
            return Err(L0ProbeError::from_pricing_state_error(typed_err));
        }
        return Err(L0ProbeError::FatalInfra(PricingStateError::RevmExecution(
            format!(
                "indeterminate quote infra error on {edge_id}: {:?}",
                outcome.exec_fact
            ),
        )));
    }
    let evm_revert_observed = matches!(outcome.exec_fact, ExecFact::VerifiedRevert { .. });
    if !evm_revert_observed && outcome.amount_out.is_some() && outcome.amount_spent.is_none() {
        return Err(L0ProbeError::EdgeBusiness(format!(
            "indeterminate quote on {edge_id}: missing amount_spent balance evidence"
        )));
    }
    Ok(EdgeProbeResult {
        amount_in_raw: outcome.amount_in,
        amount_out_raw: outcome.amount_out,
        amount_spent_raw: outcome.amount_spent,
        evm_revert_observed,
        unsupported: false,
        disable_for_run: false,
        gas_used: outcome.gas_used,
    })
}

/// Legacy test-only pinned Reth MDBX single-leg BotVM `execSubscript` edge quoter (retired from
/// production L0/cutover in `C12.3A`, where `ProductionL0EdgeQuoter` executes exclusively on
/// `mev_revm::RevmCoreInner` `DirtyEvm` + `StateDb::BlockReadCache`; retained strictly for
/// `tests/stage2a_l0_pricing.rs` backward compatibility).
pub struct MdbxSingleLegQuoter<F>
where
    F: Fn(&EdgeProbeRequest) -> Result<Vec<u8>, String> + Send + Sync,
{
    pub backend: LiveMdbxStateBackend,
    pub block_ctx: RevmBlockContext,
    pub executor: Address,
    pub gas_limit: Option<u64>,
    pub build_calldata: F,
}

impl<F> L0EdgeQuoter for MdbxSingleLegQuoter<F>
where
    F: Fn(&EdgeProbeRequest) -> Result<Vec<u8>, String> + Send + Sync,
{
    fn probe_edge(
        &self,
        req: &EdgeProbeRequest,
        clock: &dyn RuntimeClock,
    ) -> Result<EdgeProbeResult, String> {
        self.probe_edge_typed(req, clock).map_err(|e| e.to_string())
    }

    fn probe_edge_batch(
        &self,
        reqs: &[EdgeProbeRequest],
        clock: &dyn RuntimeClock,
    ) -> Vec<Result<EdgeProbeResult, String>> {
        self.probe_edge_batch_typed(reqs, clock)
            .into_iter()
            .map(|res| res.map_err(|e| e.to_string()))
            .collect()
    }

    fn probe_edge_typed(
        &self,
        req: &EdgeProbeRequest,
        clock: &dyn RuntimeClock,
    ) -> Result<EdgeProbeResult, L0ProbeError> {
        let calldata = (self.build_calldata)(req).map_err(L0ProbeError::EdgeBusiness)?;
        let clock_ms = clock.now_unix_ms();
        let fixed_clock = mev_contracts::VirtualClock::new(clock_ms);
        let outcome = self
            .backend
            .quote_single_leg_botvm(
                &self.block_ctx,
                self.executor,
                req.token_in,
                req.token_out,
                req.amount_in_raw,
                &calldata,
                self.gas_limit,
                &fixed_clock,
            )
            .map_err(L0ProbeError::from_pricing_state_error)?;
        map_single_leg_outcome_to_probe_result_typed(
            &req.edge_id,
            req.block_number,
            req.block_hash,
            outcome,
        )
    }

    fn probe_edge_batch_typed(
        &self,
        reqs: &[EdgeProbeRequest],
        clock: &dyn RuntimeClock,
    ) -> Vec<Result<EdgeProbeResult, L0ProbeError>> {
        if reqs.is_empty() {
            return Vec::new();
        }
        let clock_ms = clock.now_unix_ms();
        let fixed_clock = mev_contracts::VirtualClock::new(clock_ms);
        let mut results: Vec<Option<Result<EdgeProbeResult, L0ProbeError>>> =
            (0..reqs.len()).map(|_| None).collect();
        let mut compiled_indices: Vec<usize> = Vec::with_capacity(reqs.len());
        let mut calldatas: Vec<Vec<u8>> = Vec::with_capacity(reqs.len());

        for (i, req) in reqs.iter().enumerate() {
            match (self.build_calldata)(req) {
                Ok(cd) => {
                    compiled_indices.push(i);
                    calldatas.push(cd);
                }
                Err(e) => {
                    results[i] = Some(Err(L0ProbeError::EdgeBusiness(e)));
                }
            }
        }

        if !compiled_indices.is_empty() {
            let batch_inputs: Vec<BatchSingleLegQuoteInput<'_>> = compiled_indices
                .iter()
                .zip(calldatas.iter())
                .map(|(&idx, cd)| {
                    let r = &reqs[idx];
                    BatchSingleLegQuoteInput {
                        token_in: r.token_in,
                        token_out: r.token_out,
                        amount_in: r.amount_in_raw,
                        subscript_calldata: cd.as_slice(),
                    }
                })
                .collect();
            let batch_outcomes = self.backend.quote_single_leg_botvm_batch(
                &self.block_ctx,
                self.executor,
                &batch_inputs,
                self.gas_limit,
                &fixed_clock,
            );
            for (idx, outcome_res) in compiled_indices.into_iter().zip(batch_outcomes) {
                let req = &reqs[idx];
                let mapped = outcome_res
                    .map_err(L0ProbeError::from_pricing_state_error)
                    .and_then(|out| {
                        map_single_leg_outcome_to_probe_result_typed(
                            &req.edge_id,
                            req.block_number,
                            req.block_hash,
                            out,
                        )
                    });
                results[idx] = Some(mapped);
            }
        }

        results
            .into_iter()
            .map(|slot| {
                slot.unwrap_or_else(|| {
                    Err(L0ProbeError::EdgeBusiness(
                        "missing_batch_quote_outcome".to_string(),
                    ))
                })
            })
            .collect()
    }

    fn prepare_flat_batch_executor(
        &self,
        reqs: &[EdgeProbeRequest],
        clock_ms: u64,
    ) -> Option<FlatL0BatchExecutor> {
        // Pre-compile calldatas on the coordinator thread so even non-`'static` closures `F`
        // execute MDBX/REVM chunks flatly across all `FlatComputePool` workers (`C12.2C`)!
        type PrecompiledCalldataKey = (String, U256, u64, B256);
        let mut precompiled: HashMap<PrecompiledCalldataKey, Result<Vec<u8>, String>> =
            HashMap::with_capacity(reqs.len());
        for req in reqs {
            let key = (
                req.edge_id.clone(),
                req.amount_in_raw,
                req.block_number,
                req.block_hash,
            );
            precompiled
                .entry(key)
                .or_insert_with(|| (self.build_calldata)(req));
        }
        let precompiled = Arc::new(precompiled);
        let backend = self.backend.clone();
        let block_ctx = self.block_ctx.clone();
        let executor = self.executor;
        let gas_limit = self.gas_limit;

        Some(Arc::new(move |chunk: &[EdgeProbeRequest]| {
            if chunk.is_empty() {
                return Vec::new();
            }
            let fixed_clock = mev_contracts::VirtualClock::new(clock_ms);
            let mut results: Vec<Option<Result<EdgeProbeResult, L0ProbeError>>> =
                (0..chunk.len()).map(|_| None).collect();
            let mut compiled_indices: Vec<usize> = Vec::with_capacity(chunk.len());
            let mut calldatas: Vec<&[u8]> = Vec::with_capacity(chunk.len());

            for (i, req) in chunk.iter().enumerate() {
                let key = (
                    req.edge_id.clone(),
                    req.amount_in_raw,
                    req.block_number,
                    req.block_hash,
                );
                match precompiled.get(&key) {
                    Some(Ok(cd)) => {
                        compiled_indices.push(i);
                        calldatas.push(cd.as_slice());
                    }
                    Some(Err(e)) => {
                        results[i] = Some(Err(L0ProbeError::EdgeBusiness(e.clone())));
                    }
                    None => {
                        results[i] = Some(Err(L0ProbeError::EdgeBusiness(
                            "missing_precompiled_calldata".to_string(),
                        )));
                    }
                }
            }

            if !compiled_indices.is_empty() {
                let batch_inputs: Vec<BatchSingleLegQuoteInput<'_>> = compiled_indices
                    .iter()
                    .zip(calldatas.iter())
                    .map(|(&idx, &cd)| {
                        let r = &chunk[idx];
                        BatchSingleLegQuoteInput {
                            token_in: r.token_in,
                            token_out: r.token_out,
                            amount_in: r.amount_in_raw,
                            subscript_calldata: cd,
                        }
                    })
                    .collect();
                let batch_outcomes = backend.quote_single_leg_botvm_batch(
                    &block_ctx,
                    executor,
                    &batch_inputs,
                    gas_limit,
                    &fixed_clock,
                );
                for (idx, outcome_res) in compiled_indices.into_iter().zip(batch_outcomes) {
                    let req = &chunk[idx];
                    let mapped = outcome_res
                        .map_err(L0ProbeError::from_pricing_state_error)
                        .and_then(|out| {
                            map_single_leg_outcome_to_probe_result_typed(
                                &req.edge_id,
                                req.block_number,
                                req.block_hash,
                                out,
                            )
                        });
                    results[idx] = Some(mapped);
                }
            }

            results
                .into_iter()
                .map(|slot| {
                    slot.unwrap_or_else(|| {
                        Err(L0ProbeError::EdgeBusiness(
                            "missing_batch_quote_outcome".to_string(),
                        ))
                    })
                })
                .collect()
        }))
    }
}

/// Context explaining why an incremental block update requires a full rebaseline or catch-up (`P0-08`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RebaselineContext {
    pub target_block: u64,
    pub expected_parent_hash: B256,
    pub current_block: u64,
    pub current_hash: B256,
    pub earliest_ancestor_block: u64,
    pub earliest_ancestor_hash: B256,
    pub reason: String,
}

/// Structured error returned by [`L0PricingEngine::apply_block_update_checked`],
/// [`L0PricingEngine::apply_live_union_catchup_block`], and
/// [`L0PricingEngine::apply_catchup_blocks_with`] (`P0-08`, `C12.0`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum L0PricingApplyError {
    /// Strict parent-hash continuity failed (missing intermediate fork block such as `B102`,
    /// skipped height `H -> H+2`, or reorg deeper than `max_reorg_history_blocks`).
    /// Engine state is left untouched; caller must supply intermediate catch-up blocks in parent
    /// order or trigger a full rebaseline.
    NeedsFullRebaseline(Box<RebaselineContext>),
    /// Transient batch-level infrastructure error (`StaleTip`, `StateMaskingActive`,
    /// `ConcurrentMutation`). ALL observable engine state & indices have been atomically rolled
    /// back (ZERO edges disabled, ZERO partial publication). Caller may re-resolve tip and retry.
    BatchInfraRetryable {
        edge_id: String,
        source: PricingStateError,
    },
    /// Fatal batch-level infrastructure error (`ThreadDisciplineViolation`, `DecodeError`,
    /// `InvalidEncoding`, `MdbxUnavailable`, fatal read error). ALL observable engine state &
    /// indices have been atomically rolled back. Caller MUST fail closed and NEVER retry.
    BatchInfraFatal {
        edge_id: String,
        source: PricingStateError,
    },
    Other(String),
}

impl L0PricingApplyError {
    #[inline]
    pub fn is_retryable_infra(&self) -> bool {
        matches!(self, Self::BatchInfraRetryable { .. })
    }

    #[inline]
    pub fn is_fatal_infra(&self) -> bool {
        matches!(self, Self::BatchInfraFatal { .. })
    }

    #[inline]
    pub fn is_infra_error(&self) -> bool {
        matches!(
            self,
            Self::BatchInfraRetryable { .. } | Self::BatchInfraFatal { .. }
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn needs_rebaseline(
        target_block: u64,
        expected_parent_hash: B256,
        current_block: u64,
        current_hash: B256,
        earliest_ancestor_block: u64,
        earliest_ancestor_hash: B256,
        reason: String,
    ) -> Self {
        Self::NeedsFullRebaseline(Box::new(RebaselineContext {
            target_block,
            expected_parent_hash,
            current_block,
            current_hash,
            earliest_ancestor_block,
            earliest_ancestor_hash,
            reason,
        }))
    }
}

impl fmt::Display for L0PricingApplyError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NeedsFullRebaseline(ctx) => write!(
                f,
                "NeedsFullRebaseline: {} (target_block={}, expected_parent={:#x}, current={}/{:#x}, earliest_ancestor={}/{:#x})",
                ctx.reason,
                ctx.target_block,
                ctx.expected_parent_hash,
                ctx.current_block,
                ctx.current_hash,
                ctx.earliest_ancestor_block,
                ctx.earliest_ancestor_hash,
            ),
            Self::BatchInfraRetryable { edge_id, source } => {
                write!(f, "l0_batch_infra_retryable on {edge_id}: {source}")
            }
            Self::BatchInfraFatal { edge_id, source } => {
                write!(
                    f,
                    "revm_infra_error: l0_batch_infra_fatal on {edge_id}: {source}"
                )
            }
            Self::Other(msg) => f.write_str(msg),
        }
    }
}

impl std::error::Error for L0PricingApplyError {}

impl From<L0PricingApplyError> for String {
    fn from(err: L0PricingApplyError) -> Self {
        err.to_string()
    }
}

/// Controls how `QuoteOverlay::quotes` is maintained on block cutover.
///
/// Under `P0-01`, EVERY published `BlockSnapshot.quote_overlay.quotes` (`ShardedQuoteMap`) is
/// ALWAYS logically complete for `block_number` — `IncrementalDelta` builds the logically complete
/// map in O(dirty) via copy-on-write `ShardedQuoteMap::apply_delta`, while `FullActiveTable`
/// rebuilds from active rows (also logically complete).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OverlayPublishMode {
    IncrementalDelta,
    FullActiveTable,
}

#[derive(Debug, Clone)]
pub struct L0PricingConfig {
    pub weth_address: Address,
    pub reference_weth_input: U256,
    pub max_reorg_history_blocks: usize,
    pub overlay_publish_mode: OverlayPublishMode,
    pub offload_to_bulk_pool: bool,
    /// When `true` and `!is_hot_in_flight()` (e.g. during block cutover while hot streams wait
    /// on commit, or cold-start before live traffic), execute L0 probe chunks on `shared_hot_pool()`
    /// (all 4 `mev-hot-*` threads, allowed by `MdbxThreadPolicy::StrictPoolOnly`!). Automatically
    /// falls back to `shared_bulk_pool()` whenever `is_hot_in_flight()` is `true` so live hot
    /// frames are NEVER starved!
    pub use_hot_pool_for_cutover: bool,
}

impl Default for L0PricingConfig {
    fn default() -> Self {
        Self {
            weth_address: CANONICAL_MAINNET_WETH_ADDR,
            reference_weth_input: U256::from(DEFAULT_EFFECTIVE_WETH_INPUT_WEI),
            max_reorg_history_blocks: 32,
            overlay_publish_mode: OverlayPublishMode::IncrementalDelta,
            offload_to_bulk_pool: true,
            use_hot_pool_for_cutover: true,
        }
    }
}

/// Input bundle for one canonical block L0 pricing update.
#[derive(Debug, Clone)]
pub struct BlockPricingInput {
    pub header: BlockHeaderSummary,
    pub next_base_fee_wei: u128,
    pub touch_set: BlockTouchSet,
    /// Dynamic bounded self-heal force-refresh edge IDs (capped at `2,048`; NEVER persisted).
    pub force_refresh_keys: Vec<String>,
    /// Optional explicit run-local disabled edge IDs.
    pub disabled_edge_ids: BTreeSet<String>,
    /// Optional per-edge input amount override (defaults to `reference_weth_input`).
    pub amount_in_overrides: BTreeMap<String, U256>,
}

impl BlockPricingInput {
    pub fn from_touch_match_result(
        header: BlockHeaderSummary,
        next_base_fee_wei: u128,
        matches: &BlockTouchMatchResult,
        claim_targets: BTreeSet<Address>,
        force_refresh_keys: Vec<String>,
    ) -> Self {
        Self {
            header,
            next_base_fee_wei,
            touch_set: BlockTouchSet::from_match_result(matches, claim_targets),
            force_refresh_keys,
            disabled_edge_ids: BTreeSet::new(),
            amount_in_overrides: BTreeMap::new(),
        }
    }
}

/// Zero-allocation stack partial-fill check 1:1 with `effective_mid::is_partial_fill_quote_u256`
/// (rejects `< 99%` of budget spent while tolerating 1-wei rounding, using exact `U512` math).
#[inline]
fn is_partial_fill_fast(a_in: U256, a_spent: Option<U256>) -> bool {
    let Some(spent) = a_spent else {
        return false;
    };
    if spent >= a_in || a_in.is_zero() {
        return false;
    }
    spent.saturating_add(U256::from(1u8)) < a_in
        && U512::from(spent) * U512::from(100u8) < U512::from(a_in) * U512::from(99u8)
}

/// O(dirty) per-block undo delta recorded for same-height & multi-block Reorg rollback.
/// Eliminates cloning the full 95k-row pricing table on every block cutover (R-28).
#[derive(Debug, Clone)]
struct HistoricalBlockState {
    block_number: u64,
    block_hash: B256,
    parent_hash: B256,
    prev_block_number: u64,
    /// LIFO undo entries `(edge_id, prior_row_opt)` for every row mutated in this block.
    prev_rows: Vec<(String, Option<EffectiveMidRow>)>,
    /// LIFO undo entries `(edge_id, was_disabled_before)` for every disabled flag mutated.
    prev_disabled: Vec<(String, bool)>,
    /// LIFO undo entries `(edge_id, was_run_disabled_before)` for every run-disabled flag mutated.
    prev_run_disabled: Vec<(String, bool)>,
    /// O(1) structural-sharing copy of the logically complete `ShardedQuoteMap` before this block.
    prev_quotes: ShardedQuoteMap,
    /// Exact `token_to_weth_ratios` before this block (size = O(unique_tokens), never O(edges)).
    prev_token_to_weth_ratios: BTreeMap<Address, (U256, U256)>,
    /// O(1) structural-sharing copy of unified `token_ref_amounts` (`ref_amount[token]`) before this block.
    prev_token_ref_amounts: Arc<BTreeMap<Address, U256>>,
    dirty_edge_ids_applied: BTreeSet<String>,
}

/// Tracks directed token pairs whose maximum rate or maximum output dropped or was removed and
/// need re-election in [`L0PricingEngine::flush_dirty_pairs`].
#[derive(Default)]
struct DirtyPairTracker {
    rate_pairs: HashSet<(Address, Address)>,
    out_pairs: HashSet<(Address, Address)>,
    pair_max_out_mutated: bool,
}

impl DirtyPairTracker {
    fn clear(&mut self) {
        self.rate_pairs.clear();
        self.out_pairs.clear();
        self.pair_max_out_mutated = false;
    }
}

/// Compact BFS shortest-path witness indexed by dense token IDs (`u32`) used by
/// [`compute_token_ref_amounts_from_pair_max`] for O(1) fast-path simple-path checks with zero
/// HashMap lookups in the BFS / scan loops.
#[derive(Debug, Clone)]
enum ShortestPathWitness {
    Unreached,
    /// Distance 0 (seed) or 1 (direct seed -> u): zero intermediate tokens, avoids all non-seed v != u.
    NoIntermediate,
    /// Distance 2 (seed -> a -> u): if `has_second` is true, >= 2 distinct distance-1 predecessors
    /// exist so no single token `v` can block all 2-hop simple paths to `u`.
    TwoHop { first: u32, has_second: bool },
    /// Distance 3 (seed -> a -> b -> u): intermediate tokens `(a, b)` on one shortest path.
    ThreeHop(u32, u32),
    /// Distance >= 4 (only when `max_hops > 4`): intermediate tokens on one shortest path.
    Long(Vec<u32>),
}

impl ShortestPathWitness {
    #[inline]
    fn is_reached(&self) -> bool {
        !matches!(self, Self::Unreached)
    }

    #[inline]
    fn avoids(&self, v: u32) -> bool {
        match self {
            Self::Unreached => false,
            Self::NoIntermediate => true,
            Self::TwoHop { first, has_second } => *has_second || *first != v,
            Self::ThreeHop(a, b) => *a != v && *b != v,
            Self::Long(nodes) => !nodes.contains(&v),
        }
    }
}

/// Exhaustive bounded-depth backward simple-path existence check used ONLY on the rare collision
/// where candidate target `v` appears on `u`'s default shortest-path witness.
fn has_simple_path_from_seeds_avoiding(
    cur: u32,
    forbidden: u32,
    remaining_hops: usize,
    num_seeds: u32,
    adj_in: &[Vec<u32>],
    visited: &mut Vec<u32>,
) -> bool {
    if cur < num_seeds {
        return true;
    }
    if remaining_hops == 0 {
        return false;
    }
    for &p in &adj_in[cur as usize] {
        if p == forbidden {
            continue;
        }
        if p < num_seeds {
            return true;
        }
        if remaining_hops > 1 && !visited.contains(&p) {
            visited.push(p);
            let ok = has_simple_path_from_seeds_avoiding(
                p,
                forbidden,
                remaining_hops - 1,
                num_seeds,
                adj_in,
                visited,
            );
            visited.pop();
            if ok {
                return true;
            }
        }
    }
    false
}

/// Zero-HashMap-lookup dense core for computing the global unified `ref_amount[token]` table
/// (`BTreeMap<Address, U256>`) using the exact **Maximum Legal Valid Output Rule** (Upgrade U1):
///
/// - Seeds `0..num_seeds` (`weth_address`, plus canonical `Address::ZERO` if mainnet WETH) to
///   `reference_weth_input` (`0.02 WETH`).
/// - For every non-seed token `v`, derives `ref_amount[v]` as the **maximum valid admitted output**
///   across all valid `<= max_hops` non-repeating-token conversion paths from `{WETH, ETH}` among
///   the current valid quoted non-standing-position edges (`pair_max_out`).
/// - **Stratified Same-Pool Policy**: same-pool conversion edges are explicitly permitted here so
///   single-pool tokens (`WETH -> T` and `T -> WETH` on pool A) derive `ref_amount[T]` cleanly,
///   while execution-time and atomic-cycle conflict checks remain untouched.
/// - **ZERO `allowReferenceUpgrade` coupling, ZERO short-path lock-in, ZERO magic heuristics**:
///   a shorter dust path (`WETH -> AAVE -> PEJAK = 266.60`) can NEVER overwrite or downgrade a
///   larger valid path (`WETH -> USDC -> MID -> USDT -> PEJAK = 16,269,147`).
fn compute_token_ref_amounts_dense(
    pair_max_out: &HashMap<(u32, u32), (String, U256)>,
    addr_by_id: &[Address],
    num_seeds: u32,
    reference_weth_input: U256,
    max_hops: usize,
) -> BTreeMap<Address, U256> {
    let mut refs = BTreeMap::new();
    if reference_weth_input.is_zero() || num_seeds == 0 {
        return refs;
    }
    for &seed_addr in addr_by_id.iter().take(num_seeds as usize) {
        refs.insert(seed_addr, reference_weth_input);
    }
    if max_hops == 0 || pair_max_out.is_empty() {
        return refs;
    }

    let num_tokens = addr_by_id.len();
    let mut adj_out: Vec<Vec<(u32, U256)>> = vec![Vec::new(); num_tokens];
    for (&(u_id, v_id), &(_, max_out)) in pair_max_out {
        if u_id == v_id || max_out.is_zero() || v_id < num_seeds {
            continue;
        }
        adj_out[u_id as usize].push((v_id, max_out));
    }

    let max_prefix_hops = max_hops.saturating_sub(1);
    let mut dist: Vec<u8> = vec![u8::MAX; num_tokens];
    let mut witness: Vec<ShortestPathWitness> = vec![ShortestPathWitness::Unreached; num_tokens];
    let mut frontier: Vec<u32> = Vec::with_capacity(num_tokens);
    let mut reached_nodes: Vec<u32> = Vec::with_capacity(num_tokens);
    for s in 0..num_seeds {
        dist[s as usize] = 0;
        witness[s as usize] = ShortestPathWitness::NoIntermediate;
        frontier.push(s);
        reached_nodes.push(s);
    }

    for depth in 0..max_prefix_hops {
        let mut next_frontier: Vec<u32> = Vec::new();
        let next_depth = (depth + 1).min(250) as u8;
        for &u in &frontier {
            for &(v, _) in &adj_out[u as usize] {
                let vu = v as usize;
                match dist[vu] {
                    u8::MAX => {
                        dist[vu] = next_depth;
                        let w = match next_depth {
                            1 => ShortestPathWitness::NoIntermediate,
                            2 => ShortestPathWitness::TwoHop {
                                first: u,
                                has_second: false,
                            },
                            3 => match witness[u as usize] {
                                ShortestPathWitness::TwoHop { first, .. } => {
                                    ShortestPathWitness::ThreeHop(first, u)
                                }
                                _ => ShortestPathWitness::Long(vec![u]),
                            },
                            _ => {
                                let nodes = match &witness[u as usize] {
                                    ShortestPathWitness::ThreeHop(a, b) => vec![*a, *b, u],
                                    ShortestPathWitness::Long(prev) => {
                                        let mut v_nodes = prev.clone();
                                        v_nodes.push(u);
                                        v_nodes
                                    }
                                    _ => vec![u],
                                };
                                ShortestPathWitness::Long(nodes)
                            }
                        };
                        witness[vu] = w;
                        next_frontier.push(v);
                        reached_nodes.push(v);
                    }
                    2 if next_depth == 2 => {
                        if let ShortestPathWitness::TwoHop { first, has_second } =
                            &mut witness[vu]
                        {
                            if !*has_second && *first != u {
                                *has_second = true;
                            }
                        }
                    }
                    _ => {}
                }
            }
        }
        if next_frontier.is_empty() {
            break;
        }
        frontier = next_frontier;
    }

    let mut best_out: Vec<U256> = vec![U256::ZERO; num_tokens];
    let mut lazy_adj_in: Option<Vec<Vec<u32>>> = None;
    let mut visited_buf: Vec<u32> = Vec::with_capacity(max_hops);

    for &u in &reached_nodes {
        let u_idx = u as usize;
        debug_assert!(witness[u_idx].is_reached());
        for &(v, max_out) in &adj_out[u_idx] {
            let v_idx = v as usize;
            if best_out[v_idx] >= max_out {
                continue;
            }
            let valid = if witness[u_idx].avoids(v) {
                true
            } else {
                let adj_in = lazy_adj_in.get_or_insert_with(|| {
                    let mut rev = vec![Vec::new(); num_tokens];
                    for (src, outs) in adj_out.iter().enumerate() {
                        let src_u32 = src as u32;
                        for &(dst, _) in outs {
                            rev[dst as usize].push(src_u32);
                        }
                    }
                    rev
                });
                visited_buf.clear();
                visited_buf.push(u);
                has_simple_path_from_seeds_avoiding(
                    u,
                    v,
                    max_prefix_hops,
                    num_seeds,
                    adj_in,
                    &mut visited_buf,
                )
            };
            if valid {
                best_out[v_idx] = max_out;
            }
        }
    }

    for (idx, &amt) in best_out.iter().enumerate().skip(num_seeds as usize) {
        if !amt.is_zero() {
            refs.insert(addr_by_id[idx], amt);
        }
    }

    refs
}

/// Convenience helper computing global `token_ref_amounts` directly from a staged map of admitted
/// quotes (used during cold-start Pass 1 and post-filter Pass-2 rebuilds).
fn compute_token_ref_amounts_from_quotes(
    topology: &StaticTopology,
    admitted_quotes: &BTreeMap<String, EdgeQuoteEntry>,
    token_id_by_addr: &HashMap<Address, u32>,
    token_addr_by_id: &[Address],
    num_seed_tokens: u32,
    reference_weth_input: U256,
    max_hops: usize,
) -> BTreeMap<Address, U256> {
    let mut pair_max_out: HashMap<(u32, u32), (String, U256)> = HashMap::new();
    for (eid, q) in admitted_quotes {
        if q.amount_in_raw.is_zero() || q.amount_out_raw.is_zero() {
            continue;
        }
        let Some(&idx) = topology.edge_index_by_id.get(eid) else {
            continue;
        };
        let rec = &topology.edges[idx];
        if rec.leaves_standing_position || rec.token_in == rec.token_out {
            continue;
        }
        let (Some(&u_id), Some(&v_id)) = (
            token_id_by_addr.get(&rec.token_in),
            token_id_by_addr.get(&rec.token_out),
        ) else {
            continue;
        };
        if v_id < num_seed_tokens {
            continue;
        }
        let pair = (u_id, v_id);
        match pair_max_out.get_mut(&pair) {
            Some((best_id, best_out)) => {
                if q.amount_out_raw > *best_out
                    || (q.amount_out_raw == *best_out && eid < best_id)
                {
                    *best_id = eid.clone();
                    *best_out = q.amount_out_raw;
                }
            }
            None => {
                pair_max_out.insert(pair, (eid.clone(), q.amount_out_raw));
            }
        }
    }
    compute_token_ref_amounts_dense(
        &pair_max_out,
        token_addr_by_id,
        num_seed_tokens,
        reference_weth_input,
        max_hops,
    )
}

/// Complete rollback checkpoint capturing all mutable state and indices of [`L0PricingEngine`]
/// (including its internal `BlockSnapshotStore` head) before a speculative
/// `restore_snapshot_for_parent` or multi-block catch-up sequence (`C12.0`).
pub struct L0EngineRollbackCheckpoint {
    published_snapshot: Arc<BlockSnapshot>,
    rows: BTreeMap<String, EffectiveMidRow>,
    disabled_edge_ids: BTreeSet<String>,
    run_disabled_edge_ids: BTreeSet<String>,
    active_quotes: ShardedQuoteMap,
    token_to_weth_ratios: BTreeMap<Address, (U256, U256)>,
    token_ref_amounts: Arc<BTreeMap<Address, U256>>,
    pair_edges: HashMap<(Address, Address), HashMap<String, FastEdgeRate>>,
    edge_active_pair: HashMap<String, (Address, Address)>,
    pair_best: HashMap<(Address, Address), (String, FastEdgeRate)>,
    pair_max_out: HashMap<(u32, u32), (String, U256)>,
    native_eth_edges: HashSet<String>,
    execution_epoch: u64,
    graph_generation: u64,
    base_anchor_number: u64,
    base_anchor_hash: B256,
    current_block_number: u64,
    current_block_hash: B256,
    history: VecDeque<HistoricalBlockState>,
    recent_snapshots: VecDeque<Arc<BlockSnapshot>>,
}

/// Complete L0 incremental pricing engine managing:
/// - Immutable cross-block `Arc<StaticTopology>` (zero-copy reused via `ArcSwap<BlockSnapshot>`)
/// - Unified global `token_ref_amounts` (`ref_amount[token]`) decoupled from per-edge `(amount_in, amount_out)` (Upgrade U1)
/// - Logically complete persistent O(dirty) `ShardedQuoteMap` on EVERY `BlockSnapshot` (`P0-01`)
/// - Strict decoupling of valid executable raw quotes from 3-hop `token_to_weth_ratios` (`P0-03`)
/// - Per-block O(dirty) non-cascading incremental repricing driven by `BlockTouchSet` + dynamic `force_refresh_keys` (cap 2,048)
/// - Immutable L0 `continuation_identity` (verified unchanged after every update — R-25)
/// - `<99%` partial-fill rejection & fail-closed indeterminate quote rejection (`P1-01`)
/// - Strict parent-hash continuity on sequential & multi-block Reorg rollback (`P0-08`).
pub struct L0PricingEngine {
    config: L0PricingConfig,
    continuation_identity: String,
    persisted_touched_fingerprint: B256,
    snapshot_store: Arc<BlockSnapshotStore>,
    topology: Arc<StaticTopology>,
    pricing_state_key_by_edge_id: BTreeMap<String, String>,
    /// One-time inverted index `lowercase(state_resource_key) -> topology edge indices` (O(touched_keys)!).
    edges_by_state_key: HashMap<String, Vec<usize>>,
    /// One-time immutable dense token ID table (`0 = WETH`, optional `1 = NATIVE_ETH`, `2.. = topology tokens`).
    token_id_by_addr: HashMap<Address, u32>,
    token_addr_by_id: Vec<Address>,
    num_seed_tokens: u32,
    /// True iff any edge in `topology` has `leaves_standing_position == true` (O(1) fast path when false).
    topology_has_standing_pos: bool,
    rows: BTreeMap<String, EffectiveMidRow>,
    /// All currently failed/disabled/invalidated edge IDs excluded from `active_quotes`.
    disabled_edge_ids: BTreeSet<String>,
    /// Subset of `disabled_edge_ids` explicitly disabled for the run (`input.disabled_edge_ids` or `res.disable_for_run`).
    run_disabled_edge_ids: BTreeSet<String>,
    /// Persistent O(dirty) logically complete active quote table for `current_block_hash` (`P0-01`).
    active_quotes: ShardedQuoteMap,
    token_to_weth_ratios: BTreeMap<Address, (U256, U256)>,
    /// Native unified `ref_amount[token]` table (initialized with `WETH -> reference_weth_input`
    /// and canonical `Address::ZERO -> reference_weth_input`), strictly separated from per-edge
    /// stored `(row.amount_in, row.amount_out)` (Upgrade U1). Stored in `Arc` for O(1) undo snapshot.
    token_ref_amounts: Arc<BTreeMap<Address, U256>>,
    /// Incremental active quoted non-disabled edges by directed `(token_in, token_out)` pair (rates & raw `num=amount_out`).
    pair_edges: HashMap<(Address, Address), HashMap<String, FastEdgeRate>>,
    /// Reverse index `edge_id -> active (token_in, token_out)` for O(1) rate & max-out updates & removals.
    edge_active_pair: HashMap<String, (Address, Address)>,
    /// Current exact winning `(edge_id, FastEdgeRate)` per directed `(token_in, token_out)` pair.
    pair_best: HashMap<(Address, Address), (String, FastEdgeRate)>,
    /// Current exact maximum admitted `(edge_id, amount_out)` per non-seed directed `(u_id, v_id)` pair.
    pair_max_out: HashMap<(u32, u32), (String, U256)>,
    /// Active quoted non-disabled edge IDs touching `NATIVE_ETH_ENTRY_ADDR` (O(1) `touches_eth`).
    native_eth_edges: HashSet<String>,
    execution_epoch: u64,
    graph_generation: u64,
    /// Anchor block state immediately preceding `history.front()` (for strict parent continuity).
    base_anchor_number: u64,
    base_anchor_hash: B256,
    /// Current committed block state reflected in `rows` and `active_quotes`.
    current_block_number: u64,
    current_block_hash: B256,
    history: VecDeque<HistoricalBlockState>,
    /// Bounded ring buffer of recent canonical published `Arc<BlockSnapshot>`s (min 16 blocks)
    /// supporting exact parent restoration on reorg / gap recovery without stamping new hashes
    /// onto stale quotes (`P0-01` / `P0-03`).
    recent_snapshots: VecDeque<Arc<BlockSnapshot>>,
}

impl L0PricingEngine {
    pub fn new(
        config: L0PricingConfig,
        continuation_identity: String,
        persisted_touched_fingerprint: B256,
        initial_snapshot: Arc<BlockSnapshot>,
        pricing_state_key_by_edge_id: BTreeMap<String, String>,
    ) -> Self {
        let topology = Arc::clone(&initial_snapshot.static_topology);
        let execution_epoch = initial_snapshot.execution_epoch;
        let graph_generation = initial_snapshot.graph_generation;
        let base_anchor_number = initial_snapshot.block_number;
        let base_anchor_hash = initial_snapshot.block_hash;
        let disabled_edge_ids = initial_snapshot.quote_overlay.disabled_edge_ids.clone();
        let run_disabled_edge_ids = BTreeSet::new();
        let token_to_weth_ratios: BTreeMap<Address, (U256, U256)> = initial_snapshot
            .quote_overlay
            .token_to_weth_ratios
            .iter()
            .filter_map(|(&tok, rate)| rate.as_u256_pair().map(|pair| (tok, pair)))
            .collect();

        // Build one-time inverted index from lowercase state resource key -> topology edge indices
        // AND one-time immutable dense token ID table for O(1) zero-HashMap ref_amount computation.
        let mut edges_by_state_key: HashMap<String, Vec<usize>> =
            HashMap::with_capacity(topology.edges.len().min(65_536));
        let mut token_id_by_addr: HashMap<Address, u32> = HashMap::with_capacity(2_048);
        let mut token_addr_by_id: Vec<Address> = Vec::with_capacity(2_048);
        token_id_by_addr.insert(config.weth_address, 0);
        token_addr_by_id.push(config.weth_address);
        if config.weth_address == CANONICAL_MAINNET_WETH_ADDR {
            token_id_by_addr.insert(NATIVE_ETH_ENTRY_ADDR, 1);
            token_addr_by_id.push(NATIVE_ETH_ENTRY_ADDR);
        }
        let num_seed_tokens = token_addr_by_id.len() as u32;
        let mut topology_has_standing_pos = false;

        for (idx, rec) in topology.edges.iter().enumerate() {
            if rec.leaves_standing_position {
                topology_has_standing_pos = true;
            }
            for tok in [rec.token_in, rec.token_out] {
                if let std::collections::hash_map::Entry::Vacant(entry) =
                    token_id_by_addr.entry(tok)
                {
                    let id = token_addr_by_id.len() as u32;
                    entry.insert(id);
                    token_addr_by_id.push(tok);
                }
            }
            let sk = pricing_state_key_by_edge_id
                .get(&rec.edge_id)
                .map(|s| s.to_ascii_lowercase())
                .unwrap_or_else(|| rec.state_resource_key.to_ascii_lowercase());
            edges_by_state_key.entry(sk).or_default().push(idx);
        }

        let mut rows = BTreeMap::new();
        let mut pair_edges: HashMap<(Address, Address), HashMap<String, FastEdgeRate>> =
            HashMap::new();
        let mut edge_active_pair: HashMap<String, (Address, Address)> =
            HashMap::with_capacity(initial_snapshot.quote_overlay.quotes.len());
        let mut pair_best: HashMap<(Address, Address), (String, FastEdgeRate)> = HashMap::new();
        let mut pair_max_out: HashMap<(u32, u32), (String, U256)> = HashMap::new();
        let mut native_eth_edges: HashSet<String> = HashSet::new();
        let mut invalid_init_quotes: BTreeSet<String> = BTreeSet::new();

        for (edge_id, q) in &initial_snapshot.quote_overlay.quotes {
            let Some(&idx) = topology.edge_index_by_id.get(edge_id) else {
                invalid_init_quotes.insert(edge_id.clone());
                continue;
            };
            let rec = &topology.edges[idx];
            let mid = if !q.amount_in_raw.is_zero() {
                let nf = u256_to_f64(q.amount_out_raw);
                let df = u256_to_f64(q.amount_in_raw);
                (df > 0.0 && (nf / df).is_finite()).then_some(nf / df)
            } else {
                None
            };
            let status = if q.amount_out_raw.is_zero() || q.amount_in_raw.is_zero() {
                EffectiveMidStatus::NoOutput
            } else {
                EffectiveMidStatus::Quoted
            };
            let is_active = status == EffectiveMidStatus::Quoted
                && !disabled_edge_ids.contains(edge_id)
                && !q.amount_in_raw.is_zero()
                && !q.amount_out_raw.is_zero();
            if is_active {
                if rec.token_in == NATIVE_ETH_ENTRY_ADDR || rec.token_out == NATIVE_ETH_ENTRY_ADDR {
                    native_eth_edges.insert(edge_id.clone());
                }
                if rec.token_in != rec.token_out {
                    let pair = (rec.token_in, rec.token_out);
                    let rate = FastEdgeRate::new(
                        q.amount_out_raw,
                        q.amount_in_raw,
                        rec.leaves_standing_position,
                    );
                    match pair_best.get_mut(&pair) {
                        Some((best_id, best_rate)) => {
                            if rate.cmp_exact(best_rate) == Ordering::Greater {
                                *best_id = edge_id.clone();
                                *best_rate = rate;
                            }
                        }
                        None => {
                            pair_best.insert(pair, (edge_id.clone(), rate));
                        }
                    }
                    pair_edges
                        .entry(pair)
                        .or_default()
                        .insert(edge_id.clone(), rate);
                    edge_active_pair.insert(edge_id.clone(), pair);

                    if !rec.leaves_standing_position {
                        if let (Some(&u_id), Some(&v_id)) = (
                            token_id_by_addr.get(&rec.token_in),
                            token_id_by_addr.get(&rec.token_out),
                        ) {
                            if v_id >= num_seed_tokens {
                                match pair_max_out.get_mut(&(u_id, v_id)) {
                                    Some((best_id, best_out)) => {
                                        if q.amount_out_raw > *best_out
                                            || (q.amount_out_raw == *best_out && edge_id < best_id)
                                        {
                                            *best_id = edge_id.clone();
                                            *best_out = q.amount_out_raw;
                                        }
                                    }
                                    None => {
                                        pair_max_out
                                            .insert((u_id, v_id), (edge_id.clone(), q.amount_out_raw));
                                    }
                                }
                            }
                        }
                    }
                }
            } else {
                invalid_init_quotes.insert(edge_id.clone());
            }
            rows.insert(
                edge_id.clone(),
                EffectiveMidRow {
                    edge_id: edge_id.clone(),
                    instance_key: rec.instance_key.clone(),
                    token_in: rec.token_in,
                    token_out: rec.token_out,
                    amount_in: Some(q.amount_in_raw),
                    amount_out: Some(q.amount_out_raw),
                    amount_spent: Some(q.amount_in_raw),
                    effective_mid: mid,
                    status,
                    quoted_at: Some(BlockSourceAnchor {
                        number: initial_snapshot.block_number,
                        hash: initial_snapshot.block_hash,
                        generation: graph_generation,
                    }),
                    execution_verification: None,
                    evm_revert_observed: false,
                },
            );
        }

        let token_ref_amounts = Arc::new(compute_token_ref_amounts_dense(
            &pair_max_out,
            &token_addr_by_id,
            num_seed_tokens,
            config.reference_weth_input,
            DEFAULT_COLD_START_MAX_HOPS,
        ));

        let active_quotes = if invalid_init_quotes.is_empty() {
            initial_snapshot.quote_overlay.quotes.clone()
        } else {
            initial_snapshot
                .quote_overlay
                .quotes
                .apply_delta(&BTreeMap::new(), &invalid_init_quotes)
        };

        let history = VecDeque::with_capacity(config.max_reorg_history_blocks.max(2));
        let ring_cap = config
            .max_reorg_history_blocks
            .max(DEFAULT_RECENT_SNAPSHOT_RING_CAP);
        let mut recent_snapshots = VecDeque::with_capacity(ring_cap);
        recent_snapshots.push_back(Arc::clone(&initial_snapshot));
        let snapshot_store = Arc::new(BlockSnapshotStore::new(initial_snapshot));
        Self {
            config,
            continuation_identity,
            persisted_touched_fingerprint,
            snapshot_store,
            topology,
            pricing_state_key_by_edge_id,
            edges_by_state_key,
            token_id_by_addr,
            token_addr_by_id,
            num_seed_tokens,
            topology_has_standing_pos,
            rows,
            disabled_edge_ids,
            run_disabled_edge_ids,
            active_quotes,
            token_to_weth_ratios,
            token_ref_amounts,
            pair_edges,
            edge_active_pair,
            pair_best,
            pair_max_out,
            native_eth_edges,
            execution_epoch,
            graph_generation,
            base_anchor_number,
            base_anchor_hash,
            current_block_number: base_anchor_number,
            current_block_hash: base_anchor_hash,
            history,
            recent_snapshots,
        }
    }

    fn recent_snapshot_ring_cap(&self) -> usize {
        self.config
            .max_reorg_history_blocks
            .max(DEFAULT_RECENT_SNAPSHOT_RING_CAP)
    }

    fn push_recent_snapshot(&mut self, snap: Arc<BlockSnapshot>) {
        let cap = self.recent_snapshot_ring_cap();
        self.recent_snapshots.push_back(snap);
        while self.recent_snapshots.len() > cap {
            self.recent_snapshots.pop_front();
        }
    }

    fn rebuild_state_from_snapshot(&mut self, snap: &BlockSnapshot) {
        self.rows.clear();
        self.disabled_edge_ids = snap.quote_overlay.disabled_edge_ids.clone();
        self.run_disabled_edge_ids.clear();
        self.pair_edges.clear();
        self.edge_active_pair.clear();
        self.pair_best.clear();
        self.pair_max_out.clear();
        self.native_eth_edges.clear();
        self.token_to_weth_ratios = snap
            .quote_overlay
            .token_to_weth_ratios
            .iter()
            .filter_map(|(&tok, rate)| rate.as_u256_pair().map(|pair| (tok, pair)))
            .collect();

        let mut invalid_quotes = BTreeSet::new();
        for (edge_id, q) in &snap.quote_overlay.quotes {
            let Some(&idx) = self.topology.edge_index_by_id.get(edge_id) else {
                invalid_quotes.insert(edge_id.clone());
                continue;
            };
            let rec = &self.topology.edges[idx];
            let mid = if !q.amount_in_raw.is_zero() {
                let nf = u256_to_f64(q.amount_out_raw);
                let df = u256_to_f64(q.amount_in_raw);
                (df > 0.0 && (nf / df).is_finite()).then_some(nf / df)
            } else {
                None
            };
            let status = if q.amount_out_raw.is_zero() || q.amount_in_raw.is_zero() {
                EffectiveMidStatus::NoOutput
            } else {
                EffectiveMidStatus::Quoted
            };
            let is_active = status == EffectiveMidStatus::Quoted
                && !self.disabled_edge_ids.contains(edge_id)
                && !q.amount_in_raw.is_zero()
                && !q.amount_out_raw.is_zero();
            if is_active {
                if rec.token_in == NATIVE_ETH_ENTRY_ADDR || rec.token_out == NATIVE_ETH_ENTRY_ADDR {
                    self.native_eth_edges.insert(edge_id.clone());
                }
                if rec.token_in != rec.token_out {
                    let pair = (rec.token_in, rec.token_out);
                    let rate = FastEdgeRate::new(
                        q.amount_out_raw,
                        q.amount_in_raw,
                        rec.leaves_standing_position,
                    );
                    match self.pair_best.get_mut(&pair) {
                        Some((best_id, best_rate)) => {
                            if rate.cmp_exact(best_rate) == Ordering::Greater {
                                *best_id = edge_id.clone();
                                *best_rate = rate;
                            }
                        }
                        None => {
                            self.pair_best.insert(pair, (edge_id.clone(), rate));
                        }
                    }
                    self.pair_edges
                        .entry(pair)
                        .or_default()
                        .insert(edge_id.clone(), rate);
                    self.edge_active_pair.insert(edge_id.clone(), pair);

                    if !rec.leaves_standing_position {
                        if let (Some(&u_id), Some(&v_id)) = (
                            self.token_id_by_addr.get(&rec.token_in),
                            self.token_id_by_addr.get(&rec.token_out),
                        ) {
                            if v_id >= self.num_seed_tokens {
                                match self.pair_max_out.get_mut(&(u_id, v_id)) {
                                    Some((best_id, best_out)) => {
                                        if q.amount_out_raw > *best_out
                                            || (q.amount_out_raw == *best_out && edge_id < best_id)
                                        {
                                            *best_id = edge_id.clone();
                                            *best_out = q.amount_out_raw;
                                        }
                                    }
                                    None => {
                                        self.pair_max_out
                                            .insert((u_id, v_id), (edge_id.clone(), q.amount_out_raw));
                                    }
                                }
                            }
                        }
                    }
                }
            } else {
                invalid_quotes.insert(edge_id.clone());
            }
            self.rows.insert(
                edge_id.clone(),
                EffectiveMidRow {
                    edge_id: edge_id.clone(),
                    instance_key: rec.instance_key.clone(),
                    token_in: rec.token_in,
                    token_out: rec.token_out,
                    amount_in: Some(q.amount_in_raw),
                    amount_out: Some(q.amount_out_raw),
                    amount_spent: Some(q.amount_in_raw),
                    effective_mid: mid,
                    status,
                    quoted_at: Some(BlockSourceAnchor {
                        number: snap.block_number,
                        hash: snap.block_hash,
                        generation: snap.graph_generation,
                    }),
                    execution_verification: None,
                    evm_revert_observed: false,
                },
            );
        }

        self.token_ref_amounts = Arc::new(compute_token_ref_amounts_dense(
            &self.pair_max_out,
            &self.token_addr_by_id,
            self.num_seed_tokens,
            self.config.reference_weth_input,
            DEFAULT_COLD_START_MAX_HOPS,
        ));
        self.active_quotes = if invalid_quotes.is_empty() {
            snap.quote_overlay.quotes.clone()
        } else {
            snap.quote_overlay
                .quotes
                .apply_delta(&BTreeMap::new(), &invalid_quotes)
        };
        self.execution_epoch = self.execution_epoch.max(snap.execution_epoch);
        self.graph_generation = self.graph_generation.max(snap.graph_generation);
        self.base_anchor_number = snap.block_number;
        self.base_anchor_hash = snap.block_hash;
        self.current_block_number = snap.block_number;
        self.current_block_hash = snap.block_hash;
        self.history.clear();
    }

    /// Resolves the probe input amount for a dirty/scheduled edge under Upgrade U1:
    /// 1. Explicit `amount_in_overrides.get(edge_id)`
    /// 2. Unified `self.token_ref_amounts.get(&token_in)`
    /// 3. ONLY if `token_in` is WETH (or canonical native ETH): `self.config.reference_weth_input`
    ///
    /// NEVER reuses stale `self.rows.get(eid).amount_in` and NEVER feeds raw `0.02e18` to an
    /// arbitrary non-WETH token without conversion!
    #[inline]
    fn resolve_edge_probe_amount_in(
        &self,
        edge_id: &str,
        token_in: Address,
        amount_in_overrides: &BTreeMap<String, U256>,
    ) -> Option<U256> {
        if let Some(&override_amt) = amount_in_overrides.get(edge_id) {
            return (!override_amt.is_zero()).then_some(override_amt);
        }
        if let Some(&ref_amt) = self.token_ref_amounts.get(&token_in) {
            return (!ref_amt.is_zero()).then_some(ref_amt);
        }
        if token_in == self.config.weth_address
            || (self.config.weth_address == CANONICAL_MAINNET_WETH_ADDR
                && token_in == NATIVE_ETH_ENTRY_ADDR)
        {
            return (!self.config.reference_weth_input.is_zero())
                .then_some(self.config.reference_weth_input);
        }
        None
    }

    /// Canonical multi-hop **forward-propagation** cold-start L0 pricing builder (`P0-01` + Upgrade U1):
    /// - Round 0 prices WETH / native-ETH entry edges at `config.reference_weth_input` (`0.02 WETH`);
    /// - After each round, derives the global unified `token_ref_amounts` (`ref_amount[token]`) as
    ///   the **maximum valid admitted output** across ALL valid `<= max_hops` non-repeating-token
    ///   conversion paths from `{WETH, ETH}` (ZERO short-path lock-in, ZERO `allowReferenceUpgrade`
    ///   coupling, stratified same-pool allowed!);
    /// - Whenever a token's `ref_amount[token]` is newly discovered or upgraded to a higher valid
    ///   amount (e.g., `PEJAK` upgrading from 2-hop dust `266.60` to 4-hop `16,269,147`), its
    ///   outbound edges re-probe at the upgraded global `ref_amount[token]`;
    /// - **Large-Amount Failure Non-Downgrade**: if an edge fails/reverts/partial-fills at the
    ///   upgraded `ref_amount`, any prior micro-amount quote is evicted and the edge stays
    ///   failed/disabled (NEVER falling back to a micro-amount!);
    /// - Applies the EXACT same [`admit_l0_probe_outcome`] partial-fill / `amount_spent_raw` /
    ///   non-zero admission rule as per-block updates;
    /// - Runs `recompute_token_to_weth_ratios()` AFTER all forward rounds complete to build exact
    ///   reverse WETH marks;
    /// - Fails closed with `Err(...)` if topology has non-standby edges and 0 quotes succeeded or
    ///   if a fatal REVM/MDBX infra error occurred (leaving prior engine state untouched on error).
    pub fn run_cold_start_multi_hop_pricing<Q: L0EdgeQuoter + ?Sized>(
        &mut self,
        header: &BlockHeaderSummary,
        next_base_fee_wei: u128,
        quoter: &Q,
        clock: &dyn RuntimeClock,
        max_hops: usize,
    ) -> Result<(ColdStartMultiHopOutcome, Arc<BlockSnapshot>), String> {
        let hops = if max_hops == 0 {
            DEFAULT_COLD_START_MAX_HOPS
        } else {
            max_hops
        };
        if self.config.reference_weth_input.is_zero() {
            return Err("cold_start_invalid_config: reference_weth_input must be > 0".to_string());
        }

        let non_standby_indices: Vec<usize> = self
            .topology
            .edges
            .iter()
            .enumerate()
            .filter(|(_, rec)| !rec.is_standby)
            .map(|(idx, _)| idx)
            .collect();

        let mut token_ref_amounts: BTreeMap<Address, U256> = BTreeMap::new();
        token_ref_amounts.insert(self.config.weth_address, self.config.reference_weth_input);
        if self.config.weth_address == CANONICAL_MAINNET_WETH_ADDR {
            token_ref_amounts.insert(NATIVE_ETH_ENTRY_ADDR, self.config.reference_weth_input);
        }

        let mut last_probed_amount: HashMap<String, U256> =
            HashMap::with_capacity(non_standby_indices.len());
        let mut seen_edge_amounts: HashSet<(String, U256)> =
            HashSet::with_capacity(non_standby_indices.len());
        let mut permanently_skipped: HashSet<String> = HashSet::new();
        let mut admitted_quotes: BTreeMap<String, EdgeQuoteEntry> = BTreeMap::new();
        let mut admitted_gas_used: BTreeMap<String, u64> = BTreeMap::new();
        let mut staged_rows: BTreeMap<String, EffectiveMidRow> = BTreeMap::new();
        let mut staged_disabled: BTreeSet<String> = BTreeSet::new();
        let mut staged_run_disabled: BTreeSet<String> = BTreeSet::new();
        let mut round_admitted_counts: Vec<usize> = Vec::new();
        let mut total_probed_edges = 0usize;

        let next_epoch = self.execution_epoch.saturating_add(1);
        let next_gen = self.graph_generation.saturating_add(1);
        let source_anchor = BlockSourceAnchor {
            number: header.number,
            hash: header.hash,
            generation: next_gen,
        };

        // Allow `hops + 1` base layers (so outbound edges of tokens discovered at hop `hops` are
        // probed!) plus bounded upgrade-settlement rounds (`hops * 2`, always breaking immediately
        // when `probe_requests.is_empty()`).
        let max_rounds = hops.saturating_mul(2).max(hops.saturating_add(1));

        for _round in 0..max_rounds {
            let mut probe_requests: Vec<EdgeProbeRequest> = Vec::new();
            for &idx in &non_standby_indices {
                let rec = &self.topology.edges[idx];
                if permanently_skipped.contains(&rec.edge_id) {
                    continue;
                }
                let Some(&amount_in_raw) = token_ref_amounts.get(&rec.token_in) else {
                    continue;
                };
                if amount_in_raw.is_zero() {
                    continue;
                }
                if last_probed_amount.get(&rec.edge_id) == Some(&amount_in_raw) {
                    continue;
                }
                if seen_edge_amounts.contains(&(rec.edge_id.clone(), amount_in_raw)) {
                    continue;
                }
                probe_requests.push(EdgeProbeRequest {
                    edge_id: rec.edge_id.clone(),
                    instance_key: rec.instance_key.clone(),
                    pool_address: rec.pool_address,
                    token_in: rec.token_in,
                    token_out: rec.token_out,
                    amount_in_raw,
                    block_number: header.number,
                    block_hash: header.hash,
                });
            }
            if probe_requests.is_empty() {
                break;
            }
            for req in &probe_requests {
                last_probed_amount.insert(req.edge_id.clone(), req.amount_in_raw);
                seen_edge_amounts.insert((req.edge_id.clone(), req.amount_in_raw));
            }
            total_probed_edges += probe_requests.len();

            let probe_outcomes = self.execute_probe_requests(probe_requests, quoter, clock);

            let mut round_admitted = 0usize;

            for (req, outcome) in probe_outcomes {
                match outcome {
                    Ok(res) => match admit_l0_probe_outcome(&res) {
                        L0ProbeAdmission::Admitted {
                            amount_in_raw,
                            amount_out_raw,
                            amount_spent_raw,
                            gas_used,
                        } => {
                            round_admitted += 1;
                            let nf = u256_to_f64(amount_out_raw);
                            let df = u256_to_f64(amount_in_raw);
                            let mid = (df > 0.0 && (nf / df).is_finite()).then_some(nf / df);
                            staged_disabled.remove(&req.edge_id);
                            staged_run_disabled.remove(&req.edge_id);
                            admitted_quotes.insert(
                                req.edge_id.clone(),
                                EdgeQuoteEntry {
                                    amount_in_raw,
                                    amount_out_raw,
                                },
                            );
                            if gas_used > 0 {
                                admitted_gas_used.insert(req.edge_id.clone(), gas_used);
                            } else {
                                admitted_gas_used.remove(&req.edge_id);
                            }
                            staged_rows.insert(
                                req.edge_id.clone(),
                                EffectiveMidRow {
                                    edge_id: req.edge_id.clone(),
                                    instance_key: req.instance_key,
                                    token_in: req.token_in,
                                    token_out: req.token_out,
                                    amount_in: Some(amount_in_raw),
                                    amount_out: Some(amount_out_raw),
                                    amount_spent: Some(amount_spent_raw),
                                    effective_mid: mid,
                                    status: EffectiveMidStatus::Quoted,
                                    quoted_at: Some(source_anchor.clone()),
                                    execution_verification: None,
                                    evm_revert_observed: false,
                                },
                            );
                        }
                        L0ProbeAdmission::DisableForRun {
                            evm_revert_observed,
                        } => {
                            admitted_quotes.remove(&req.edge_id);
                            admitted_gas_used.remove(&req.edge_id);
                            permanently_skipped.insert(req.edge_id.clone());
                            staged_run_disabled.insert(req.edge_id.clone());
                            staged_disabled.insert(req.edge_id.clone());
                            staged_rows.insert(
                                req.edge_id.clone(),
                                EffectiveMidRow {
                                    edge_id: req.edge_id,
                                    instance_key: req.instance_key,
                                    token_in: req.token_in,
                                    token_out: req.token_out,
                                    amount_in: None,
                                    amount_out: None,
                                    amount_spent: None,
                                    effective_mid: None,
                                    status: EffectiveMidStatus::DisabledForRun,
                                    quoted_at: None,
                                    execution_verification: None,
                                    evm_revert_observed,
                                },
                            );
                        }
                        L0ProbeAdmission::Unsupported {
                            evm_revert_observed,
                        } => {
                            admitted_quotes.remove(&req.edge_id);
                            admitted_gas_used.remove(&req.edge_id);
                            permanently_skipped.insert(req.edge_id.clone());
                            staged_disabled.insert(req.edge_id.clone());
                            staged_rows.insert(
                                req.edge_id.clone(),
                                EffectiveMidRow {
                                    edge_id: req.edge_id,
                                    instance_key: req.instance_key,
                                    token_in: req.token_in,
                                    token_out: req.token_out,
                                    amount_in: Some(res.amount_in_raw),
                                    amount_out: None,
                                    amount_spent: res.amount_spent_raw,
                                    effective_mid: None,
                                    status: EffectiveMidStatus::Unsupported,
                                    quoted_at: None,
                                    execution_verification: None,
                                    evm_revert_observed,
                                },
                            );
                        }
                        L0ProbeAdmission::NoOutput {
                            amount_in_raw,
                            amount_spent_raw,
                            evm_revert_observed,
                        } => {
                            // Large-Amount Failure Non-Downgrade: evict any prior micro-amount quote!
                            admitted_quotes.remove(&req.edge_id);
                            admitted_gas_used.remove(&req.edge_id);
                            staged_disabled.insert(req.edge_id.clone());
                            staged_rows.insert(
                                req.edge_id.clone(),
                                EffectiveMidRow {
                                    edge_id: req.edge_id,
                                    instance_key: req.instance_key,
                                    token_in: req.token_in,
                                    token_out: req.token_out,
                                    amount_in: Some(amount_in_raw),
                                    amount_out: Some(U256::ZERO),
                                    amount_spent: amount_spent_raw,
                                    effective_mid: None,
                                    status: EffectiveMidStatus::NoOutput,
                                    quoted_at: None,
                                    execution_verification: None,
                                    evm_revert_observed,
                                },
                            );
                        }
                        L0ProbeAdmission::Rejected {
                            amount_in_raw,
                            amount_spent_raw,
                            evm_revert_observed,
                            ..
                        } => {
                            // Large-Amount Failure Non-Downgrade: evict any prior micro-amount quote!
                            admitted_quotes.remove(&req.edge_id);
                            admitted_gas_used.remove(&req.edge_id);
                            staged_disabled.insert(req.edge_id.clone());
                            staged_rows.insert(
                                req.edge_id.clone(),
                                EffectiveMidRow {
                                    edge_id: req.edge_id,
                                    instance_key: req.instance_key,
                                    token_in: req.token_in,
                                    token_out: req.token_out,
                                    amount_in: Some(amount_in_raw),
                                    amount_out: None,
                                    amount_spent: amount_spent_raw,
                                    effective_mid: None,
                                    status: EffectiveMidStatus::QuoteFailed,
                                    quoted_at: None,
                                    execution_verification: None,
                                    evm_revert_observed,
                                },
                            );
                        }
                    },
                    Err(L0ProbeError::FatalInfra(src)) => {
                        return Err(format!(
                            "cold_start_fatal_infra_error (fatal cold-start) on {}: {src}",
                            req.edge_id
                        ));
                    }
                    Err(L0ProbeError::RetryableInfra(src)) => {
                        return Err(format!(
                            "cold_start_fatal_infra_error (retryable infra) on {}: {src}",
                            req.edge_id
                        ));
                    }
                    Err(L0ProbeError::EdgeBusiness(_)) => {
                        admitted_quotes.remove(&req.edge_id);
                        admitted_gas_used.remove(&req.edge_id);
                        staged_disabled.insert(req.edge_id.clone());
                        staged_rows.insert(
                            req.edge_id.clone(),
                            EffectiveMidRow {
                                edge_id: req.edge_id,
                                instance_key: req.instance_key,
                                token_in: req.token_in,
                                token_out: req.token_out,
                                amount_in: Some(req.amount_in_raw),
                                amount_out: None,
                                amount_spent: None,
                                effective_mid: None,
                                status: EffectiveMidStatus::QuoteFailed,
                                quoted_at: None,
                                execution_verification: None,
                                evm_revert_observed: false,
                            },
                        );
                    }
                }
            }

            round_admitted_counts.push(round_admitted);
            token_ref_amounts = compute_token_ref_amounts_from_quotes(
                &self.topology,
                &admitted_quotes,
                &self.token_id_by_addr,
                &self.token_addr_by_id,
                self.num_seed_tokens,
                self.config.reference_weth_input,
                hops,
            );
        }

        if !non_standby_indices.is_empty() && admitted_quotes.is_empty() {
            return Err(format!(
                "cold_start_zero_admitted_quotes: probed {total_probed_edges}/{} non-standby edges at block {} ({:#x}) with 0 admitted quotes",
                non_standby_indices.len(),
                header.number,
                header.hash
            ));
        }

        // Commit fresh cold-start baseline atomically to engine state.
        let current_snap = self.snapshot_store.load();
        self.rows = staged_rows;
        self.disabled_edge_ids = staged_disabled;
        self.run_disabled_edge_ids = staged_run_disabled;
        self.pair_edges.clear();
        self.edge_active_pair.clear();
        self.pair_best.clear();
        self.pair_max_out.clear();
        self.native_eth_edges.clear();
        let mut dirty_pairs = DirtyPairTracker::default();
        let edge_ids_to_index: Vec<String> = self.rows.keys().cloned().collect();
        for eid in &edge_ids_to_index {
            self.sync_rate_index_for_edge(eid, &mut dirty_pairs);
        }
        self.flush_dirty_pairs(&dirty_pairs);

        // Recompute canonical unified `token_ref_amounts` and reverse WETH marks from final quotes.
        self.token_ref_amounts = Arc::new(compute_token_ref_amounts_dense(
            &self.pair_max_out,
            &self.token_addr_by_id,
            self.num_seed_tokens,
            self.config.reference_weth_input,
            hops,
        ));
        let ratios = self.recompute_token_to_weth_ratios();
        let ratio_count = ratios.len();
        let overlay_ratios = build_token_to_weth_ratios(ratios);

        let mut active_quotes = ShardedQuoteMap::from_btree_map(&admitted_quotes);
        active_quotes.apply_gas_updates(admitted_gas_used, std::iter::empty());
        self.active_quotes = active_quotes.clone();
        self.execution_epoch = next_epoch;
        self.graph_generation = next_gen;

        let changed_edge_ids: BTreeSet<String> = admitted_quotes.keys().cloned().collect();
        let next_overlay = Arc::new(QuoteOverlay {
            block_number: header.number,
            block_hash: header.hash,
            quotes: active_quotes,
            changed_edge_ids,
            removed_edge_ids: BTreeSet::new(),
            disabled_edge_ids: self.disabled_edge_ids.clone(),
            token_to_weth_ratios: overlay_ratios,
            force_refresh_edge_ids: BTreeSet::new(),
        });
        let next_snapshot = build_next_block_snapshot(
            &current_snap,
            self.execution_epoch,
            self.graph_generation,
            header.number,
            header.hash,
            header.parent_hash,
            header.timestamp_sec,
            header.base_fee_per_gas_wei,
            next_base_fee_wei,
            header.gas_limit,
            header.gas_used,
            next_overlay,
        );

        let _prev = self.snapshot_store.publish(Arc::clone(&next_snapshot));
        self.base_anchor_number = header.number;
        self.base_anchor_hash = header.hash;
        self.current_block_number = header.number;
        self.current_block_hash = header.hash;
        self.history.clear();
        self.recent_snapshots.clear();
        self.push_recent_snapshot(Arc::clone(&next_snapshot));

        let outcome = ColdStartMultiHopOutcome {
            block_number: header.number,
            block_hash: header.hash,
            rounds_executed: round_admitted_counts.len(),
            total_probed_edges,
            admitted_quote_count: admitted_quotes.len(),
            disabled_edge_count: self.disabled_edge_ids.len(),
            token_to_weth_ratio_count: ratio_count,
            round_admitted_counts,
        };
        Ok((outcome, next_snapshot))
    }

    /// Post-filter Pass-2 same-block rebuild reusing surviving Pass-1 valid quotes WITHOUT
    /// cascading untouched edges and WITHOUT `allowReferenceUpgrade` coupling (Upgrade U1):
    /// - Applies `filtered_disabled_edge_ids` (e.g. startup execution filter exclusions);
    /// - Recomputes global `token_ref_amounts` from ALL surviving valid Pass-1 admitted quotes
    ///   using the exact Maximum Legal Valid Output Rule (`<= max_hops`, non-repeating tokens,
    ///   starting at `config.reference_weth_input`), so a shorter dust path
    ///   (`WETH -> AAVE -> PEJAK = 266.60`) can NEVER overwrite or downgrade a larger valid path
    ///   (`WETH -> USDC -> MID -> USDT -> PEJAK = 16,269,147`);
    /// - Probes ONLY `reprobe_edge_ids` (plus any previously unquoted non-disabled non-standby
    ///   edges whose `token_in` now has a valid `ref_amount`), keeping surviving Pass-1 edges
    ///   unmodified and un-cascaded.
    #[allow(clippy::too_many_arguments)]
    pub fn run_cold_start_pass2_rebuild<Q: L0EdgeQuoter + ?Sized>(
        &mut self,
        header: &BlockHeaderSummary,
        next_base_fee_wei: u128,
        filtered_disabled_edge_ids: &BTreeSet<String>,
        reprobe_edge_ids: &BTreeSet<String>,
        quoter: &Q,
        clock: &dyn RuntimeClock,
        max_hops: usize,
    ) -> Result<(ColdStartMultiHopOutcome, Arc<BlockSnapshot>), String> {
        if header.number != self.current_block_number || header.hash != self.current_block_hash {
            return Err(format!(
                "pass2_rebuild_block_mismatch: engine is at block {} ({:#x}), got block {} ({:#x})",
                self.current_block_number, self.current_block_hash, header.number, header.hash
            ));
        }
        let hops = if max_hops == 0 {
            DEFAULT_COLD_START_MAX_HOPS
        } else {
            max_hops
        };
        if self.config.reference_weth_input.is_zero() {
            return Err("pass2_rebuild_invalid_config: reference_weth_input must be > 0".to_string());
        }

        let non_standby_indices: Vec<usize> = self
            .topology
            .edges
            .iter()
            .enumerate()
            .filter(|(_, rec)| !rec.is_standby)
            .map(|(idx, _)| idx)
            .collect();

        let mut staged_rows = self.rows.clone();
        let mut staged_disabled = self.disabled_edge_ids.clone();
        let mut staged_run_disabled = self.run_disabled_edge_ids.clone();
        let mut admitted_quotes = self.active_quotes.to_btree_map();
        let mut admitted_gas_used: BTreeMap<String, u64> = admitted_quotes
            .keys()
            .filter_map(|eid| self.active_quotes.gas_used(eid).map(|g| (eid.clone(), g)))
            .collect();

        // Apply post-Pass-1 startup filter exclusions.
        for eid in filtered_disabled_edge_ids {
            staged_run_disabled.insert(eid.clone());
            staged_disabled.insert(eid.clone());
            admitted_quotes.remove(eid);
            admitted_gas_used.remove(eid);
            if let Some(&idx) = self.topology.edge_index_by_id.get(eid) {
                let rec = &self.topology.edges[idx];
                staged_rows.insert(
                    eid.clone(),
                    EffectiveMidRow {
                        edge_id: eid.clone(),
                        instance_key: rec.instance_key.clone(),
                        token_in: rec.token_in,
                        token_out: rec.token_out,
                        amount_in: None,
                        amount_out: None,
                        amount_spent: None,
                        effective_mid: None,
                        status: EffectiveMidStatus::DisabledForRun,
                        quoted_at: None,
                        execution_verification: None,
                        evm_revert_observed: false,
                    },
                );
            }
        }

        // Build exact set of Pass-2 edges to probe (strictly non-cascading over surviving Pass-1 quotes!).
        let mut pass2_target_indices: Vec<usize> = Vec::new();
        for &idx in &non_standby_indices {
            let rec = &self.topology.edges[idx];
            if filtered_disabled_edge_ids.contains(&rec.edge_id) {
                continue;
            }
            if reprobe_edge_ids.contains(&rec.edge_id) {
                staged_run_disabled.remove(&rec.edge_id);
                staged_disabled.remove(&rec.edge_id);
                admitted_quotes.remove(&rec.edge_id);
                admitted_gas_used.remove(&rec.edge_id);
                pass2_target_indices.push(idx);
            } else if !admitted_quotes.contains_key(&rec.edge_id)
                && !staged_disabled.contains(&rec.edge_id)
                && !staged_run_disabled.contains(&rec.edge_id)
            {
                pass2_target_indices.push(idx);
            }
        }

        // Derive global `ref_amount[token]` from ALL surviving valid Pass-1 quotes using the
        // unconditional Maximum Legal Valid Output Rule (ZERO allowReferenceUpgrade downgrade!).
        let mut token_ref_amounts = compute_token_ref_amounts_from_quotes(
            &self.topology,
            &admitted_quotes,
            &self.token_id_by_addr,
            &self.token_addr_by_id,
            self.num_seed_tokens,
            self.config.reference_weth_input,
            hops,
        );

        let mut last_probed_amount: HashMap<String, U256> =
            HashMap::with_capacity(pass2_target_indices.len());
        let mut seen_edge_amounts: HashSet<(String, U256)> =
            HashSet::with_capacity(pass2_target_indices.len());
        let mut permanently_skipped: HashSet<String> = HashSet::new();
        let mut round_admitted_counts: Vec<usize> = Vec::new();
        let mut total_probed_edges = 0usize;

        let next_epoch = self.execution_epoch.saturating_add(1);
        let next_gen = self.graph_generation.saturating_add(1);
        let source_anchor = BlockSourceAnchor {
            number: header.number,
            hash: header.hash,
            generation: next_gen,
        };

        let max_rounds = hops.saturating_mul(2).max(hops.saturating_add(1));
        let mut newly_changed_edge_ids: BTreeSet<String> = BTreeSet::new();

        for _round in 0..max_rounds {
            let mut probe_requests: Vec<EdgeProbeRequest> = Vec::new();
            for &idx in &pass2_target_indices {
                let rec = &self.topology.edges[idx];
                if permanently_skipped.contains(&rec.edge_id) {
                    continue;
                }
                let Some(&amount_in_raw) = token_ref_amounts.get(&rec.token_in) else {
                    continue;
                };
                if amount_in_raw.is_zero() {
                    continue;
                }
                if last_probed_amount.get(&rec.edge_id) == Some(&amount_in_raw) {
                    continue;
                }
                if seen_edge_amounts.contains(&(rec.edge_id.clone(), amount_in_raw)) {
                    continue;
                }
                probe_requests.push(EdgeProbeRequest {
                    edge_id: rec.edge_id.clone(),
                    instance_key: rec.instance_key.clone(),
                    pool_address: rec.pool_address,
                    token_in: rec.token_in,
                    token_out: rec.token_out,
                    amount_in_raw,
                    block_number: header.number,
                    block_hash: header.hash,
                });
            }
            if probe_requests.is_empty() {
                break;
            }
            for req in &probe_requests {
                last_probed_amount.insert(req.edge_id.clone(), req.amount_in_raw);
                seen_edge_amounts.insert((req.edge_id.clone(), req.amount_in_raw));
            }
            total_probed_edges += probe_requests.len();

            let probe_outcomes = self.execute_probe_requests(probe_requests, quoter, clock);

            let mut round_admitted = 0usize;
            for (req, outcome) in probe_outcomes {
                match outcome {
                    Ok(res) => match admit_l0_probe_outcome(&res) {
                        L0ProbeAdmission::Admitted {
                            amount_in_raw,
                            amount_out_raw,
                            amount_spent_raw,
                            gas_used,
                        } => {
                            round_admitted += 1;
                            let nf = u256_to_f64(amount_out_raw);
                            let df = u256_to_f64(amount_in_raw);
                            let mid = (df > 0.0 && (nf / df).is_finite()).then_some(nf / df);
                            staged_disabled.remove(&req.edge_id);
                            staged_run_disabled.remove(&req.edge_id);
                            newly_changed_edge_ids.insert(req.edge_id.clone());
                            admitted_quotes.insert(
                                req.edge_id.clone(),
                                EdgeQuoteEntry {
                                    amount_in_raw,
                                    amount_out_raw,
                                },
                            );
                            if gas_used > 0 {
                                admitted_gas_used.insert(req.edge_id.clone(), gas_used);
                            } else {
                                admitted_gas_used.remove(&req.edge_id);
                            }
                            staged_rows.insert(
                                req.edge_id.clone(),
                                EffectiveMidRow {
                                    edge_id: req.edge_id.clone(),
                                    instance_key: req.instance_key,
                                    token_in: req.token_in,
                                    token_out: req.token_out,
                                    amount_in: Some(amount_in_raw),
                                    amount_out: Some(amount_out_raw),
                                    amount_spent: Some(amount_spent_raw),
                                    effective_mid: mid,
                                    status: EffectiveMidStatus::Quoted,
                                    quoted_at: Some(source_anchor.clone()),
                                    execution_verification: None,
                                    evm_revert_observed: false,
                                },
                            );
                        }
                        L0ProbeAdmission::DisableForRun {
                            evm_revert_observed,
                        } => {
                            admitted_quotes.remove(&req.edge_id);
                            admitted_gas_used.remove(&req.edge_id);
                            newly_changed_edge_ids.remove(&req.edge_id);
                            permanently_skipped.insert(req.edge_id.clone());
                            staged_run_disabled.insert(req.edge_id.clone());
                            staged_disabled.insert(req.edge_id.clone());
                            staged_rows.insert(
                                req.edge_id.clone(),
                                EffectiveMidRow {
                                    edge_id: req.edge_id,
                                    instance_key: req.instance_key,
                                    token_in: req.token_in,
                                    token_out: req.token_out,
                                    amount_in: None,
                                    amount_out: None,
                                    amount_spent: None,
                                    effective_mid: None,
                                    status: EffectiveMidStatus::DisabledForRun,
                                    quoted_at: None,
                                    execution_verification: None,
                                    evm_revert_observed,
                                },
                            );
                        }
                        L0ProbeAdmission::Unsupported {
                            evm_revert_observed,
                        } => {
                            admitted_quotes.remove(&req.edge_id);
                            admitted_gas_used.remove(&req.edge_id);
                            newly_changed_edge_ids.remove(&req.edge_id);
                            permanently_skipped.insert(req.edge_id.clone());
                            staged_disabled.insert(req.edge_id.clone());
                            staged_rows.insert(
                                req.edge_id.clone(),
                                EffectiveMidRow {
                                    edge_id: req.edge_id,
                                    instance_key: req.instance_key,
                                    token_in: req.token_in,
                                    token_out: req.token_out,
                                    amount_in: Some(res.amount_in_raw),
                                    amount_out: None,
                                    amount_spent: res.amount_spent_raw,
                                    effective_mid: None,
                                    status: EffectiveMidStatus::Unsupported,
                                    quoted_at: None,
                                    execution_verification: None,
                                    evm_revert_observed,
                                },
                            );
                        }
                        L0ProbeAdmission::NoOutput {
                            amount_in_raw,
                            amount_spent_raw,
                            evm_revert_observed,
                        } => {
                            admitted_quotes.remove(&req.edge_id);
                            admitted_gas_used.remove(&req.edge_id);
                            newly_changed_edge_ids.remove(&req.edge_id);
                            staged_disabled.insert(req.edge_id.clone());
                            staged_rows.insert(
                                req.edge_id.clone(),
                                EffectiveMidRow {
                                    edge_id: req.edge_id,
                                    instance_key: req.instance_key,
                                    token_in: req.token_in,
                                    token_out: req.token_out,
                                    amount_in: Some(amount_in_raw),
                                    amount_out: Some(U256::ZERO),
                                    amount_spent: amount_spent_raw,
                                    effective_mid: None,
                                    status: EffectiveMidStatus::NoOutput,
                                    quoted_at: None,
                                    execution_verification: None,
                                    evm_revert_observed,
                                },
                            );
                        }
                        L0ProbeAdmission::Rejected {
                            amount_in_raw,
                            amount_spent_raw,
                            evm_revert_observed,
                            ..
                        } => {
                            admitted_quotes.remove(&req.edge_id);
                            admitted_gas_used.remove(&req.edge_id);
                            newly_changed_edge_ids.remove(&req.edge_id);
                            staged_disabled.insert(req.edge_id.clone());
                            staged_rows.insert(
                                req.edge_id.clone(),
                                EffectiveMidRow {
                                    edge_id: req.edge_id,
                                    instance_key: req.instance_key,
                                    token_in: req.token_in,
                                    token_out: req.token_out,
                                    amount_in: Some(amount_in_raw),
                                    amount_out: None,
                                    amount_spent: amount_spent_raw,
                                    effective_mid: None,
                                    status: EffectiveMidStatus::QuoteFailed,
                                    quoted_at: None,
                                    execution_verification: None,
                                    evm_revert_observed,
                                },
                            );
                        }
                    },
                    Err(L0ProbeError::FatalInfra(src)) => {
                        return Err(format!(
                            "pass2_rebuild_fatal_infra_error on {}: {src}",
                            req.edge_id
                        ));
                    }
                    Err(L0ProbeError::RetryableInfra(src)) => {
                        return Err(format!(
                            "pass2_rebuild_fatal_infra_error (retryable infra) on {}: {src}",
                            req.edge_id
                        ));
                    }
                    Err(L0ProbeError::EdgeBusiness(_)) => {
                        admitted_quotes.remove(&req.edge_id);
                        admitted_gas_used.remove(&req.edge_id);
                        newly_changed_edge_ids.remove(&req.edge_id);
                        staged_disabled.insert(req.edge_id.clone());
                        staged_rows.insert(
                            req.edge_id.clone(),
                            EffectiveMidRow {
                                edge_id: req.edge_id,
                                instance_key: req.instance_key,
                                token_in: req.token_in,
                                token_out: req.token_out,
                                amount_in: Some(req.amount_in_raw),
                                amount_out: None,
                                amount_spent: None,
                                effective_mid: None,
                                status: EffectiveMidStatus::QuoteFailed,
                                quoted_at: None,
                                execution_verification: None,
                                evm_revert_observed: false,
                            },
                        );
                    }
                }
            }

            round_admitted_counts.push(round_admitted);
            token_ref_amounts = compute_token_ref_amounts_from_quotes(
                &self.topology,
                &admitted_quotes,
                &self.token_id_by_addr,
                &self.token_addr_by_id,
                self.num_seed_tokens,
                self.config.reference_weth_input,
                hops,
            );
        }

        if !non_standby_indices.is_empty() && admitted_quotes.is_empty() {
            return Err(format!(
                "pass2_rebuild_zero_admitted_quotes: block {} ({:#x}) left with 0 admitted quotes",
                header.number, header.hash
            ));
        }

        // Commit Pass-2 state atomically.
        let current_snap = self.snapshot_store.load();
        self.rows = staged_rows;
        self.disabled_edge_ids = staged_disabled;
        self.run_disabled_edge_ids = staged_run_disabled;
        self.pair_edges.clear();
        self.edge_active_pair.clear();
        self.pair_best.clear();
        self.pair_max_out.clear();
        self.native_eth_edges.clear();
        let mut dirty_pairs = DirtyPairTracker::default();
        let edge_ids_to_index: Vec<String> = self.rows.keys().cloned().collect();
        for eid in &edge_ids_to_index {
            self.sync_rate_index_for_edge(eid, &mut dirty_pairs);
        }
        self.flush_dirty_pairs(&dirty_pairs);

        self.token_ref_amounts = Arc::new(compute_token_ref_amounts_dense(
            &self.pair_max_out,
            &self.token_addr_by_id,
            self.num_seed_tokens,
            self.config.reference_weth_input,
            hops,
        ));
        let ratios = self.recompute_token_to_weth_ratios();
        let ratio_count = ratios.len();
        let overlay_ratios = build_token_to_weth_ratios(ratios);

        let mut active_quotes = ShardedQuoteMap::from_btree_map(&admitted_quotes);
        active_quotes.apply_gas_updates(admitted_gas_used, std::iter::empty());
        self.active_quotes = active_quotes.clone();
        self.execution_epoch = next_epoch;
        self.graph_generation = next_gen;

        let mut removed_edge_ids: BTreeSet<String> = filtered_disabled_edge_ids.clone();
        for eid in reprobe_edge_ids {
            if !admitted_quotes.contains_key(eid) {
                removed_edge_ids.insert(eid.clone());
            }
        }
        let next_overlay = Arc::new(QuoteOverlay {
            block_number: header.number,
            block_hash: header.hash,
            quotes: active_quotes,
            changed_edge_ids: newly_changed_edge_ids,
            removed_edge_ids,
            disabled_edge_ids: self.disabled_edge_ids.clone(),
            token_to_weth_ratios: overlay_ratios,
            force_refresh_edge_ids: BTreeSet::new(),
        });
        let next_snapshot = build_next_block_snapshot(
            &current_snap,
            self.execution_epoch,
            self.graph_generation,
            header.number,
            header.hash,
            header.parent_hash,
            header.timestamp_sec,
            header.base_fee_per_gas_wei,
            next_base_fee_wei,
            header.gas_limit,
            header.gas_used,
            next_overlay,
        );

        let _prev = self.snapshot_store.publish(Arc::clone(&next_snapshot));
        self.base_anchor_number = header.number;
        self.base_anchor_hash = header.hash;
        self.history.clear();
        if self
            .recent_snapshots
            .back()
            .is_some_and(|s| s.block_hash == header.hash)
        {
            self.recent_snapshots.pop_back();
        }
        self.push_recent_snapshot(Arc::clone(&next_snapshot));

        let outcome = ColdStartMultiHopOutcome {
            block_number: header.number,
            block_hash: header.hash,
            rounds_executed: round_admitted_counts.len(),
            total_probed_edges,
            admitted_quote_count: admitted_quotes.len(),
            disabled_edge_count: self.disabled_edge_ids.len(),
            token_to_weth_ratio_count: ratio_count,
            round_admitted_counts,
        };
        Ok((outcome, next_snapshot))
    }

    /// Returns `true` when `parent_hash` can be restored by [`Self::restore_snapshot_for_parent`]
    /// from current head, in-memory `history`, `base_anchor`, or `recent_snapshots`.
    pub fn has_restorable_parent(&self, parent_hash: B256) -> bool {
        if self.current_block_hash == parent_hash || self.base_anchor_hash == parent_hash {
            return true;
        }
        self.history.iter().any(|e| e.block_hash == parent_hash)
            || self
                .recent_snapshots
                .iter()
                .any(|s| s.block_hash == parent_hash)
    }

    /// Captures a complete rollback checkpoint of ALL mutable engine state, indices, and
    /// `snapshot_store` head before speculative parent restoration (`C12.0`).
    pub fn capture_rollback_checkpoint(&self) -> L0EngineRollbackCheckpoint {
        L0EngineRollbackCheckpoint {
            published_snapshot: self.snapshot_store.load(),
            rows: self.rows.clone(),
            disabled_edge_ids: self.disabled_edge_ids.clone(),
            run_disabled_edge_ids: self.run_disabled_edge_ids.clone(),
            active_quotes: self.active_quotes.clone(),
            token_to_weth_ratios: self.token_to_weth_ratios.clone(),
            token_ref_amounts: Arc::clone(&self.token_ref_amounts),
            pair_edges: self.pair_edges.clone(),
            edge_active_pair: self.edge_active_pair.clone(),
            pair_best: self.pair_best.clone(),
            pair_max_out: self.pair_max_out.clone(),
            native_eth_edges: self.native_eth_edges.clone(),
            execution_epoch: self.execution_epoch,
            graph_generation: self.graph_generation,
            base_anchor_number: self.base_anchor_number,
            base_anchor_hash: self.base_anchor_hash,
            current_block_number: self.current_block_number,
            current_block_hash: self.current_block_hash,
            history: self.history.clone(),
            recent_snapshots: self.recent_snapshots.clone(),
        }
    }

    /// Atomically restores ALL observable engine state, indices, and `snapshot_store` head from a
    /// checkpoint previously captured via [`Self::capture_rollback_checkpoint`] (`C12.0`).
    pub fn restore_rollback_checkpoint(&mut self, cp: L0EngineRollbackCheckpoint) {
        self.rows = cp.rows;
        self.disabled_edge_ids = cp.disabled_edge_ids;
        self.run_disabled_edge_ids = cp.run_disabled_edge_ids;
        self.active_quotes = cp.active_quotes;
        self.token_to_weth_ratios = cp.token_to_weth_ratios;
        self.token_ref_amounts = cp.token_ref_amounts;
        self.pair_edges = cp.pair_edges;
        self.edge_active_pair = cp.edge_active_pair;
        self.pair_best = cp.pair_best;
        self.pair_max_out = cp.pair_max_out;
        self.native_eth_edges = cp.native_eth_edges;
        self.execution_epoch = cp.execution_epoch;
        self.graph_generation = cp.graph_generation;
        self.base_anchor_number = cp.base_anchor_number;
        self.base_anchor_hash = cp.base_anchor_hash;
        self.current_block_number = cp.current_block_number;
        self.current_block_hash = cp.current_block_hash;
        self.history = cp.history;
        self.recent_snapshots = cp.recent_snapshots;
        let _ = self.snapshot_store.publish(cp.published_snapshot);
    }

    /// Cleanly restores the engine's exact historical state and published `BlockSnapshot` for
    /// canonical ancestor `parent_hash` from in-memory history / the recent parent-snapshot ring
    /// buffer (`P0-01` / `P0-03`), including exact `token_ref_amounts` restoration, returning `true`
    /// on exact match and `false` (leaving all state untouched!) if `parent_hash` is unavailable.
    ///
    /// NEVER mutates stale quotes onto a different block hash!
    pub fn restore_snapshot_for_parent(&mut self, parent_hash: B256) -> bool {
        if self.current_block_hash == parent_hash {
            return true;
        }

        // Case 1: `parent_hash` is reachable via exact O(dirty) LIFO unwind of `self.history`.
        let mut rewind_depth: Option<usize> = None;
        for (rev_idx, entry) in self.history.iter().rev().enumerate() {
            if entry.block_hash == parent_hash {
                rewind_depth = Some(rev_idx);
                break;
            }
        }
        if rewind_depth.is_none() && self.base_anchor_hash == parent_hash {
            rewind_depth = Some(self.history.len());
        }

        if let Some(depth) = rewind_depth {
            let mut dirty_pairs = DirtyPairTracker::default();
            for _ in 0..depth {
                let Some(orphaned) = self.history.pop_back() else {
                    break;
                };
                for (eid, prev_opt) in orphaned.prev_rows.into_iter().rev() {
                    match prev_opt {
                        Some(prev_row) => {
                            self.rows.insert(eid.clone(), prev_row);
                        }
                        None => {
                            self.rows.remove(&eid);
                        }
                    }
                    self.sync_rate_index_for_edge(&eid, &mut dirty_pairs);
                }
                for (eid, was_disabled) in orphaned.prev_disabled.into_iter().rev() {
                    if was_disabled {
                        self.disabled_edge_ids.insert(eid.clone());
                    } else {
                        self.disabled_edge_ids.remove(&eid);
                    }
                    self.sync_rate_index_for_edge(&eid, &mut dirty_pairs);
                }
                for (eid, was_run_disabled) in orphaned.prev_run_disabled.into_iter().rev() {
                    if was_run_disabled {
                        self.run_disabled_edge_ids.insert(eid);
                    } else {
                        self.run_disabled_edge_ids.remove(&eid);
                    }
                }
                self.active_quotes = orphaned.prev_quotes;
                self.token_to_weth_ratios = orphaned.prev_token_to_weth_ratios;
                self.token_ref_amounts = orphaned.prev_token_ref_amounts;
                self.current_block_number = orphaned.prev_block_number;
                self.current_block_hash = orphaned.parent_hash;
            }
            self.flush_dirty_pairs(&dirty_pairs);

            if let Some(pos) = self
                .recent_snapshots
                .iter()
                .rposition(|s| s.block_hash == parent_hash)
            {
                self.recent_snapshots.truncate(pos + 1);
                if let Some(restored_snap) = self.recent_snapshots.back().cloned() {
                    let _ = self.snapshot_store.publish(restored_snap);
                }
            }
            return self.current_block_hash == parent_hash;
        }

        // Case 2: Exact snapshot exists in `recent_snapshots` ring buffer (even if outside `history`).
        if let Some(pos) = self
            .recent_snapshots
            .iter()
            .rposition(|s| s.block_hash == parent_hash)
        {
            let target_snap = Arc::clone(&self.recent_snapshots[pos]);
            self.rebuild_state_from_snapshot(&target_snap);
            self.recent_snapshots.truncate(pos + 1);
            let _ = self.snapshot_store.publish(target_snap);
            return true;
        }

        false
    }

    /// Synchronizes the incremental directed pair-rate and pair-max-output indices for a single
    /// mutated `edge_id` in O(1) (recording a pair into `dirty_pairs` ONLY if the current pair
    /// maximum dropped or was removed).
    fn sync_rate_index_for_edge(
        &mut self,
        edge_id: &str,
        dirty_pairs: &mut DirtyPairTracker,
    ) {
        let leaves_standing_position = if self.topology_has_standing_pos {
            self.topology
                .edge_index_by_id
                .get(edge_id)
                .map(|&idx| self.topology.edges[idx].leaves_standing_position)
                .unwrap_or(false)
        } else {
            false
        };

        let active_entry = if !self.disabled_edge_ids.contains(edge_id) {
            self.rows.get(edge_id).and_then(|row| {
                if row.status != EffectiveMidStatus::Quoted {
                    return None;
                }
                let a_in = row.amount_in?;
                let a_out = row.amount_out?;
                if a_in.is_zero() || a_out.is_zero() || is_partial_fill_fast(a_in, row.amount_spent)
                {
                    return None;
                }
                Some((row.token_in, row.token_out, a_in, a_out))
            })
        } else {
            None
        };

        if let Some((token_in, token_out, a_in, a_out)) = active_entry {
            if token_in == NATIVE_ETH_ENTRY_ADDR || token_out == NATIVE_ETH_ENTRY_ADDR {
                self.native_eth_edges.insert(edge_id.to_string());
            } else {
                self.native_eth_edges.remove(edge_id);
            }

            if token_in == token_out {
                self.remove_edge_from_pair_index(edge_id, dirty_pairs);
                return;
            }

            let new_pair = (token_in, token_out);
            if let Some(&old_pair) = self.edge_active_pair.get(edge_id) {
                if old_pair != new_pair {
                    self.remove_edge_from_pair_index(edge_id, dirty_pairs);
                }
            }

            let new_rate = FastEdgeRate::new(a_out, a_in, leaves_standing_position);
            self.pair_edges
                .entry(new_pair)
                .or_default()
                .insert(edge_id.to_string(), new_rate);
            self.edge_active_pair.insert(edge_id.to_string(), new_pair);

            match self.pair_best.get_mut(&new_pair) {
                None => {
                    self.pair_best
                        .insert(new_pair, (edge_id.to_string(), new_rate));
                }
                Some((best_id, best_rate)) => match new_rate.cmp_exact(best_rate) {
                    Ordering::Greater => {
                        *best_id = edge_id.to_string();
                        *best_rate = new_rate;
                    }
                    Ordering::Equal => {
                        if best_id == edge_id {
                            *best_rate = new_rate;
                        } else if edge_id < best_id.as_str() {
                            *best_id = edge_id.to_string();
                            *best_rate = new_rate;
                        }
                    }
                    Ordering::Less => {
                        if best_id == edge_id {
                            dirty_pairs.rate_pairs.insert(new_pair);
                        }
                    }
                },
            }

            if let (Some(&u_id), Some(&v_id)) = (
                self.token_id_by_addr.get(&token_in),
                self.token_id_by_addr.get(&token_out),
            ) {
                if v_id >= self.num_seed_tokens {
                    let id_pair = (u_id, v_id);
                    if leaves_standing_position {
                        if self
                            .pair_max_out
                            .get(&id_pair)
                            .is_some_and(|(bid, _)| bid == edge_id)
                        {
                            self.pair_max_out.remove(&id_pair);
                            dirty_pairs.out_pairs.insert(new_pair);
                            dirty_pairs.pair_max_out_mutated = true;
                        }
                    } else {
                        match self.pair_max_out.get_mut(&id_pair) {
                            None => {
                                self.pair_max_out
                                    .insert(id_pair, (edge_id.to_string(), a_out));
                                dirty_pairs.pair_max_out_mutated = true;
                            }
                            Some((best_id, best_out)) => match a_out.cmp(best_out) {
                                Ordering::Greater => {
                                    *best_id = edge_id.to_string();
                                    *best_out = a_out;
                                    dirty_pairs.pair_max_out_mutated = true;
                                }
                                Ordering::Equal => {
                                    if edge_id < best_id.as_str() {
                                        *best_id = edge_id.to_string();
                                    }
                                }
                                Ordering::Less => {
                                    if best_id == edge_id {
                                        dirty_pairs.out_pairs.insert(new_pair);
                                        dirty_pairs.pair_max_out_mutated = true;
                                    }
                                }
                            },
                        }
                    }
                }
            }
        } else {
            self.native_eth_edges.remove(edge_id);
            self.remove_edge_from_pair_index(edge_id, dirty_pairs);
        }
    }

    fn remove_edge_from_pair_index(
        &mut self,
        edge_id: &str,
        dirty_pairs: &mut DirtyPairTracker,
    ) {
        if let Some(old_pair) = self.edge_active_pair.remove(edge_id) {
            if let Some(bucket) = self.pair_edges.get_mut(&old_pair) {
                bucket.remove(edge_id);
                if bucket.is_empty() {
                    self.pair_edges.remove(&old_pair);
                }
            }
            if self
                .pair_best
                .get(&old_pair)
                .is_some_and(|(bid, _)| bid == edge_id)
            {
                self.pair_best.remove(&old_pair);
                dirty_pairs.rate_pairs.insert(old_pair);
            }
            if let (Some(&u_id), Some(&v_id)) = (
                self.token_id_by_addr.get(&old_pair.0),
                self.token_id_by_addr.get(&old_pair.1),
            ) {
                if v_id >= self.num_seed_tokens
                    && self
                        .pair_max_out
                        .get(&(u_id, v_id))
                        .is_some_and(|(bid, _)| bid == edge_id)
                {
                    self.pair_max_out.remove(&(u_id, v_id));
                    dirty_pairs.out_pairs.insert(old_pair);
                    dirty_pairs.pair_max_out_mutated = true;
                }
            }
        }
    }

    /// Re-elects the exact winning edge for any pair whose prior maximum dropped or was removed.
    fn flush_dirty_pairs(&mut self, dirty_pairs: &DirtyPairTracker) {
        for &pair in &dirty_pairs.rate_pairs {
            let Some(bucket) = self.pair_edges.get(&pair) else {
                self.pair_best.remove(&pair);
                continue;
            };
            let mut best: Option<(&String, FastEdgeRate)> = None;
            for (eid, &rate) in bucket {
                match best {
                    None => best = Some((eid, rate)),
                    Some((cur_id, cur_rate)) => match rate.cmp_exact(&cur_rate) {
                        Ordering::Greater => best = Some((eid, rate)),
                        Ordering::Equal if eid < cur_id => best = Some((eid, rate)),
                        _ => {}
                    },
                }
            }
            if let Some((bid, brate)) = best {
                self.pair_best.insert(pair, (bid.clone(), brate));
            } else {
                self.pair_best.remove(&pair);
            }
        }

        for &pair in &dirty_pairs.out_pairs {
            let (Some(&u_id), Some(&v_id)) = (
                self.token_id_by_addr.get(&pair.0),
                self.token_id_by_addr.get(&pair.1),
            ) else {
                continue;
            };
            if v_id < self.num_seed_tokens {
                continue;
            }
            let id_pair = (u_id, v_id);
            let Some(bucket) = self.pair_edges.get(&pair) else {
                self.pair_max_out.remove(&id_pair);
                continue;
            };
            let mut best: Option<(&String, U256)> = None;
            for (eid, &rate) in bucket {
                if rate.leaves_standing_position {
                    continue;
                }
                let amt_out = rate.num;
                match best {
                    None => best = Some((eid, amt_out)),
                    Some((cur_id, cur_out)) => match amt_out.cmp(&cur_out) {
                        Ordering::Greater => best = Some((eid, amt_out)),
                        Ordering::Equal if eid < cur_id => best = Some((eid, amt_out)),
                        _ => {}
                    },
                }
            }
            if let Some((bid, bout)) = best {
                self.pair_max_out.insert(id_pair, (bid.clone(), bout));
            } else {
                self.pair_max_out.remove(&id_pair);
            }
        }
    }

    fn set_row_recorded(
        &mut self,
        edge_id: String,
        row: EffectiveMidRow,
        undo_rows: &mut Vec<(String, Option<EffectiveMidRow>)>,
        dirty_pairs: &mut DirtyPairTracker,
    ) {
        let prev = self.rows.insert(edge_id.clone(), row);
        undo_rows.push((edge_id.clone(), prev));
        self.sync_rate_index_for_edge(&edge_id, dirty_pairs);
    }

    fn insert_disabled_recorded(
        &mut self,
        edge_id: String,
        undo_disabled: &mut Vec<(String, bool)>,
        dirty_pairs: &mut DirtyPairTracker,
    ) {
        let was_disabled = !self.disabled_edge_ids.insert(edge_id.clone());
        if !was_disabled {
            undo_disabled.push((edge_id.clone(), false));
        }
        self.sync_rate_index_for_edge(&edge_id, dirty_pairs);
    }

    fn remove_disabled_recorded(
        &mut self,
        edge_id: &str,
        undo_disabled: &mut Vec<(String, bool)>,
        dirty_pairs: &mut DirtyPairTracker,
    ) {
        if self.disabled_edge_ids.remove(edge_id) {
            undo_disabled.push((edge_id.to_string(), true));
            self.sync_rate_index_for_edge(edge_id, dirty_pairs);
        }
    }

    fn insert_run_disabled_recorded(
        &mut self,
        edge_id: String,
        undo_run_disabled: &mut Vec<(String, bool)>,
    ) {
        if self.run_disabled_edge_ids.insert(edge_id.clone()) {
            undo_run_disabled.push((edge_id, false));
        }
    }

    fn remove_run_disabled_recorded(
        &mut self,
        edge_id: &str,
        undo_run_disabled: &mut Vec<(String, bool)>,
    ) {
        if self.run_disabled_edge_ids.remove(edge_id) {
            undo_run_disabled.push((edge_id.to_string(), true));
        }
    }

    fn undo_mutations_and_resync(
        &mut self,
        undo_rows: Vec<(String, Option<EffectiveMidRow>)>,
        undo_disabled: Vec<(String, bool)>,
        undo_run_disabled: Vec<(String, bool)>,
    ) {
        let mut dirty_pairs = DirtyPairTracker::default();
        let mut touched_edges: HashSet<String> = HashSet::new();

        for (eid, prev_opt) in undo_rows.into_iter().rev() {
            if let Some(&old_pair) = self.edge_active_pair.get(&eid) {
                dirty_pairs.rate_pairs.insert(old_pair);
                dirty_pairs.out_pairs.insert(old_pair);
            }
            if let Some(ref prev_row) = prev_opt {
                if prev_row.token_in != prev_row.token_out {
                    let pair = (prev_row.token_in, prev_row.token_out);
                    dirty_pairs.rate_pairs.insert(pair);
                    dirty_pairs.out_pairs.insert(pair);
                }
            }
            match prev_opt {
                Some(prev_row) => {
                    self.rows.insert(eid.clone(), prev_row);
                }
                None => {
                    self.rows.remove(&eid);
                }
            }
            touched_edges.insert(eid);
        }

        for (eid, was_disabled) in undo_disabled.into_iter().rev() {
            if let Some(&old_pair) = self.edge_active_pair.get(&eid) {
                dirty_pairs.rate_pairs.insert(old_pair);
                dirty_pairs.out_pairs.insert(old_pair);
            }
            if let Some(row) = self.rows.get(&eid) {
                if row.token_in != row.token_out {
                    let pair = (row.token_in, row.token_out);
                    dirty_pairs.rate_pairs.insert(pair);
                    dirty_pairs.out_pairs.insert(pair);
                }
            }
            if was_disabled {
                self.disabled_edge_ids.insert(eid.clone());
            } else {
                self.disabled_edge_ids.remove(&eid);
            }
            touched_edges.insert(eid);
        }

        for (eid, was_run_disabled) in undo_run_disabled.into_iter().rev() {
            if was_run_disabled {
                self.run_disabled_edge_ids.insert(eid);
            } else {
                self.run_disabled_edge_ids.remove(&eid);
            }
        }

        for eid in touched_edges {
            self.sync_rate_index_for_edge(&eid, &mut dirty_pairs);
            if let Some(&cur_pair) = self.edge_active_pair.get(&eid) {
                dirty_pairs.rate_pairs.insert(cur_pair);
                dirty_pairs.out_pairs.insert(cur_pair);
            }
        }
        self.flush_dirty_pairs(&dirty_pairs);
    }

    /// Unwinds `rewind_depth` blocks from `self.history`, recording an exact LIFO inverse undo log
    /// plus `popped_history` so the entire unwind can be rolled back atomically if the subsequent
    /// block pricing aborts on an infrastructure error (`C12.0`).
    #[allow(clippy::type_complexity)]
    fn unwind_history_recorded(
        &mut self,
        rewind_depth: usize,
        target_block: u64,
        expected_parent_hash: B256,
    ) -> Result<
        (
            BTreeSet<String>,
            Vec<HistoricalBlockState>,
            Vec<(String, Option<EffectiveMidRow>)>,
            Vec<(String, bool)>,
            Vec<(String, bool)>,
        ),
        L0PricingApplyError,
    > {
        let mut reorg_invalidated_edges = BTreeSet::new();
        let mut popped_history = Vec::with_capacity(rewind_depth);
        let mut rewind_undo_rows = Vec::new();
        let mut rewind_undo_disabled = Vec::new();
        let mut rewind_undo_run_disabled = Vec::new();
        let mut dirty_pairs = DirtyPairTracker::default();

        for _ in 0..rewind_depth {
            let Some(orphaned) = self.history.pop_back() else {
                return Err(L0PricingApplyError::needs_rebaseline(
                    target_block,
                    expected_parent_hash,
                    self.current_block_number,
                    self.current_block_hash,
                    self.base_anchor_number,
                    self.base_anchor_hash,
                    "reorg history exhausted before reaching verified parent".to_string(),
                ));
            };
            for (eid, prev_opt) in orphaned.prev_rows.iter().rev() {
                let before = self.rows.get(eid).cloned();
                rewind_undo_rows.push((eid.clone(), before));
                match prev_opt {
                    Some(prev_row) => {
                        self.rows.insert(eid.clone(), prev_row.clone());
                    }
                    None => {
                        self.rows.remove(eid);
                    }
                }
                self.sync_rate_index_for_edge(eid, &mut dirty_pairs);
            }
            for (eid, was_disabled) in orphaned.prev_disabled.iter().rev() {
                let before = self.disabled_edge_ids.contains(eid);
                rewind_undo_disabled.push((eid.clone(), before));
                if *was_disabled {
                    self.disabled_edge_ids.insert(eid.clone());
                } else {
                    self.disabled_edge_ids.remove(eid);
                }
                self.sync_rate_index_for_edge(eid, &mut dirty_pairs);
            }
            for (eid, was_run_disabled) in orphaned.prev_run_disabled.iter().rev() {
                let before = self.run_disabled_edge_ids.contains(eid);
                rewind_undo_run_disabled.push((eid.clone(), before));
                if *was_run_disabled {
                    self.run_disabled_edge_ids.insert(eid.clone());
                } else {
                    self.run_disabled_edge_ids.remove(eid);
                }
            }
            self.active_quotes = orphaned.prev_quotes.clone();
            self.token_to_weth_ratios = orphaned.prev_token_to_weth_ratios.clone();
            self.token_ref_amounts = Arc::clone(&orphaned.prev_token_ref_amounts);
            self.current_block_number = orphaned.prev_block_number;
            self.current_block_hash = orphaned.parent_hash;
            reorg_invalidated_edges.extend(orphaned.dirty_edge_ids_applied.iter().cloned());
            popped_history.push(orphaned);
        }
        if rewind_depth > 0 {
            self.flush_dirty_pairs(&dirty_pairs);
        }
        Ok((
            reorg_invalidated_edges,
            popped_history,
            rewind_undo_rows,
            rewind_undo_disabled,
            rewind_undo_run_disabled,
        ))
    }

    pub fn continuation_identity(&self) -> &str {
        &self.continuation_identity
    }

    pub fn persisted_touched_fingerprint(&self) -> B256 {
        self.persisted_touched_fingerprint
    }

    pub fn snapshot_store(&self) -> &Arc<BlockSnapshotStore> {
        &self.snapshot_store
    }

    pub fn current_snapshot(&self) -> Arc<BlockSnapshot> {
        self.snapshot_store.load()
    }

    pub fn row(&self, edge_id: &str) -> Option<&EffectiveMidRow> {
        self.rows.get(edge_id)
    }

    pub fn disabled_edge_ids(&self) -> &BTreeSet<String> {
        &self.disabled_edge_ids
    }

    pub fn run_disabled_edge_ids(&self) -> &BTreeSet<String> {
        &self.run_disabled_edge_ids
    }

    pub fn active_quotes(&self) -> &ShardedQuoteMap {
        &self.active_quotes
    }

    pub fn native_eth_edges(&self) -> &HashSet<String> {
        &self.native_eth_edges
    }

    pub fn pair_edges_len(&self) -> usize {
        self.pair_edges.len()
    }

    pub fn edge_active_pair_len(&self) -> usize {
        self.edge_active_pair.len()
    }

    pub fn pair_best_len(&self) -> usize {
        self.pair_best.len()
    }

    pub fn pair_max_out_len(&self) -> usize {
        self.pair_max_out.len()
    }

    pub fn execution_epoch(&self) -> u64 {
        self.execution_epoch
    }

    pub fn graph_generation(&self) -> u64 {
        self.graph_generation
    }

    pub fn current_block_number(&self) -> u64 {
        self.current_block_number
    }

    pub fn current_block_hash(&self) -> B256 {
        self.current_block_hash
    }

    pub fn base_anchor_number(&self) -> u64 {
        self.base_anchor_number
    }

    pub fn base_anchor_hash(&self) -> B256 {
        self.base_anchor_hash
    }

    pub fn history_len(&self) -> usize {
        self.history.len()
    }

    pub fn recent_snapshots_len(&self) -> usize {
        self.recent_snapshots.len()
    }

    pub fn token_to_weth_ratios(&self) -> &BTreeMap<Address, (U256, U256)> {
        &self.token_to_weth_ratios
    }

    /// Returns the unified global `ref_amount[token]` table (`BTreeMap<Address, U256>`),
    /// strictly decoupled from per-edge stored `(row.amount_in, row.amount_out)`.
    pub fn token_ref_amounts(&self) -> &BTreeMap<Address, U256> {
        &self.token_ref_amounts
    }

    /// Returns the current global `ref_amount[token]` if available.
    pub fn ref_amount(&self, token: &Address) -> Option<U256> {
        self.token_ref_amounts.get(token).copied()
    }

    /// Recomputes `token_ref_amounts` from the O(1)-maintained `pair_max_out` index without
    /// modifying or re-quoting any edge row (strict non-cascading decoupling).
    pub fn recompute_token_ref_amounts(&mut self) -> &BTreeMap<Address, U256> {
        self.token_ref_amounts = Arc::new(compute_token_ref_amounts_dense(
            &self.pair_max_out,
            &self.token_addr_by_id,
            self.num_seed_tokens,
            self.config.reference_weth_input,
            DEFAULT_COLD_START_MAX_HOPS,
        ));
        &self.token_ref_amounts
    }

    /// Collects the deterministic set of dirty edge IDs for a block from `BlockTouchSet` plus
    /// bounded dynamic `force_refresh_keys` (cap `2,048`).
    pub fn collect_dirty_edges(
        &self,
        touch_set: &BlockTouchSet,
        resolved_force_refresh: &ResolvedForceRefreshInputs,
    ) -> BTreeSet<String> {
        let mut dirty = BTreeSet::new();
        for pool in &touch_set.direct_pools {
            if let Some(indices) = self.topology.edges_by_pool.get(pool) {
                for &idx in indices {
                    dirty.insert(self.topology.edges[idx].edge_id.clone());
                }
            }
        }
        for leg in &touch_set.direct_public_legs {
            if self.topology.edge_index_by_id.contains_key(leg) {
                dirty.insert(leg.clone());
            }
        }
        for leg in touch_set
            .fallback_legs
            .iter()
            .chain(touch_set.passive_edge_ids.iter())
            .chain(touch_set.invalidated_legs.iter())
        {
            if self.topology.edge_index_by_id.contains_key(leg) {
                dirty.insert(leg.clone());
            }
        }
        if !touch_set.fallback_managers.is_empty()
            || !touch_set.invalidated_managers.is_empty()
            || !touch_set.passive_state_resource_keys.is_empty()
        {
            for sk_raw in &touch_set.passive_state_resource_keys {
                let sk = sk_raw.to_ascii_lowercase();
                if let Some(indices) = self.edges_by_state_key.get(&sk) {
                    for &idx in indices {
                        dirty.insert(self.topology.edges[idx].edge_id.clone());
                    }
                }
            }
            for mgr in touch_set
                .fallback_managers
                .iter()
                .chain(touch_set.invalidated_managers.iter())
            {
                if let Some(indices) = self.topology.edges_by_pool.get(mgr) {
                    for &idx in indices {
                        dirty.insert(self.topology.edges[idx].edge_id.clone());
                    }
                }
                for sk in [format!("{mgr:#x}"), format!("1:{mgr:#x}")] {
                    if let Some(indices) = self.edges_by_state_key.get(&sk) {
                        for &idx in indices {
                            dirty.insert(self.topology.edges[idx].edge_id.clone());
                        }
                    }
                }
            }
        }
        for edge_id in &resolved_force_refresh.edge_ids {
            if self.topology.edge_index_by_id.contains_key(edge_id) {
                dirty.insert(edge_id.clone());
            }
        }
        dirty
    }

    /// Recomputes exact rational `token_to_weth_ratios` over the incremental `pair_best` /
    /// `pair_edges` directed quote table using **3 rounds of Bellman-Ford `MAX` relaxation**
    /// (allowing liquid 2–3 hop routes to rescue tokens from zombie low-liquidity direct pools
    /// instead of locking Round 0), protected by the exact mathematical round-trip upper-bound
    /// guard `best_buy_from_weth[tok] * cand <= 1.25` (`5/4`) so a broken/phantom one-way pool can
    /// NEVER overvalue a token (`C12.3C`).
    pub fn recompute_token_to_weth_ratios(&mut self) -> BTreeMap<Address, (U256, U256)> {
        let mut seed_tokens: HashSet<Address> = HashSet::from([self.config.weth_address]);
        if self.config.weth_address == CANONICAL_MAINNET_WETH_ADDR
            && !self.native_eth_edges.is_empty()
        {
            seed_tokens.insert(NATIVE_ETH_ENTRY_ADDR);
        }

        // ---------------------------------------------------------------------
        // Pass 1: Forward 3-round synchronous Bellman-Ford MAX (`WETH -> tok`)
        // Computes `best_buy_from_weth[tok]` (best 1..3-hop token output per 1 WETH input).
        // After Round 0, any token with a verified tight 1-hop direct WETH market (`[0.5, 1.25]`,
        // e.g. USDC/USDT/DAI/WBTC) is immunized against multi-hop contamination from broken
        // one-way pools (`cand_buy * verified_r0_sell > 1.25`), while zombie-locked direct buy
        // pools (`r0_buy * r0_sell < 0.5`) are still freely rescued via 2..3-hop liquid routes!
        // ---------------------------------------------------------------------
        let mut best_buy: HashMap<Address, ExactMarkRate> =
            HashMap::with_capacity(seed_tokens.len() + 64);
        let mut active_from: HashSet<Address> = HashSet::with_capacity(seed_tokens.len());
        for &seed in &seed_tokens {
            best_buy.insert(seed, ExactMarkRate::one());
            active_from.insert(seed);
        }
        let mut verified_r0_sell: HashMap<Address, ExactMarkRate> = HashMap::new();

        for round in 0..TOKEN_MARK_BF_ROUNDS {
            let mut next_updates: HashMap<Address, ExactMarkRate> = HashMap::new();
            for (&(from, to), &(_, edge_rate)) in &self.pair_best {
                if seed_tokens.contains(&to)
                    || !active_from.contains(&from)
                    || edge_rate.num.is_zero()
                    || edge_rate.den.is_zero()
                {
                    continue;
                }
                let Some(base) = best_buy.get(&from) else {
                    continue;
                };
                let cur_best = next_updates.get(&to).or_else(|| best_buy.get(&to));
                if let Some(cur) = cur_best {
                    if is_normal_fast_f64(base.approx_f64)
                        && is_normal_fast_f64(edge_rate.approx_f64)
                        && is_normal_fast_f64(cur.approx_f64)
                    {
                        let approx_cand = base.approx_f64 * edge_rate.approx_f64;
                        if approx_cand.is_finite() && approx_cand < cur.approx_f64 * (1.0 - 1e-9) {
                            continue;
                        }
                    }
                }
                let cand = if round == 0 {
                    ExactMarkRate::from_fast(edge_rate)
                } else {
                    base.mul_fast(edge_rate)
                };
                if round >= 1 {
                    if let Some(v_sell) = verified_r0_sell.get(&to) {
                        if !passes_mark_round_trip_cap(&cand, v_sell) {
                            continue;
                        }
                    }
                }
                if let Some(prev) = best_buy.get(&to) {
                    if !cand.is_strictly_greater_than(prev) {
                        continue;
                    }
                }
                match next_updates.get(&to) {
                    Some(existing) if !cand.beats_deterministic(existing) => {}
                    _ => {
                        next_updates.insert(to, cand);
                    }
                }
            }
            if next_updates.is_empty() {
                break;
            }
            active_from.clear();
            for (tok, val) in next_updates {
                best_buy.insert(tok, val);
                active_from.insert(tok);
            }
            // After Round 0 completes, record verified 1-hop direct sell anchors for tokens whose
            // direct `WETH -> tok -> WETH` round-trip lies cleanly inside `[0.5, 1.25]`.
            if round == 0 {
                for &tok in &active_from {
                    let Some(r0_buy) = best_buy.get(&tok) else {
                        continue;
                    };
                    let mut best_v_sell: Option<ExactMarkRate> = None;
                    for &seed in &seed_tokens {
                        if let Some(bucket) = self.pair_edges.get(&(tok, seed)) {
                            for &sell_edge in bucket.values() {
                                if sell_edge.num.is_zero() || sell_edge.den.is_zero() {
                                    continue;
                                }
                                let sell_exact = ExactMarkRate::from_fast(sell_edge);
                                if passes_mark_round_trip_cap(r0_buy, &sell_exact)
                                    && passes_verified_direct_market_floor(r0_buy, &sell_exact)
                                {
                                    match best_v_sell.as_ref() {
                                        Some(prev) if !sell_exact.beats_deterministic(prev) => {}
                                        _ => best_v_sell = Some(sell_exact),
                                    }
                                }
                            }
                        }
                    }
                    if let Some(vs) = best_v_sell {
                        verified_r0_sell.insert(tok, vs);
                    }
                }
            }
        }

        // ---------------------------------------------------------------------
        // Pass 2: Backward 3-round synchronous Bellman-Ford MAX (`tok -> WETH`)
        // Never locks Round 0; strictly guards every candidate with
        // `best_buy_from_weth[tok] * cand <= 1.25` (falling back into `pair_edges`
        // if a phantom pool won `pair_best[(from, to)]`).
        // ---------------------------------------------------------------------
        let mut best_sell: HashMap<Address, ExactMarkRate> =
            HashMap::with_capacity(seed_tokens.len() + 64);
        let mut active_to: HashSet<Address> = HashSet::with_capacity(seed_tokens.len());
        for &seed in &seed_tokens {
            best_sell.insert(seed, ExactMarkRate::one());
            active_to.insert(seed);
        }

        for round in 0..TOKEN_MARK_BF_ROUNDS {
            let mut next_updates: HashMap<Address, ExactMarkRate> = HashMap::new();
            for (&(from, to), &(_, best_edge_rate)) in &self.pair_best {
                if seed_tokens.contains(&from)
                    || !active_to.contains(&to)
                    || best_edge_rate.num.is_zero()
                    || best_edge_rate.den.is_zero()
                {
                    continue;
                }
                let Some(tail) = best_sell.get(&to) else {
                    continue;
                };
                let buy_guard = best_buy.get(&from);
                let cur_best = next_updates.get(&from).or_else(|| best_sell.get(&from));

                // Fast-path check on `pair_best`: if even the highest edge on `(from, to)` cannot
                // beat `cur_best`, no other edge in `pair_edges[(from, to)]` can beat `cur_best`!
                if let Some(cur) = cur_best {
                    if is_normal_fast_f64(tail.approx_f64)
                        && is_normal_fast_f64(best_edge_rate.approx_f64)
                        && is_normal_fast_f64(cur.approx_f64)
                    {
                        let approx_cand = tail.approx_f64 * best_edge_rate.approx_f64;
                        if approx_cand.is_finite() && approx_cand < cur.approx_f64 * (1.0 - 1e-9) {
                            continue;
                        }
                    }
                }

                let top_cand = if round == 0 {
                    ExactMarkRate::from_fast(best_edge_rate)
                } else {
                    tail.mul_fast(best_edge_rate)
                };

                let chosen_cand: Option<ExactMarkRate> = match buy_guard {
                    None => Some(top_cand),
                    Some(buy) if passes_mark_round_trip_cap(buy, &top_cand) => Some(top_cand),
                    Some(buy) => {
                        // Top edge on `(from, to)` violated the 1.25 round-trip cap (phantom/broken
                        // one-way pool): search remaining edges in `pair_edges[(from, to)]` for the
                        // highest legitimate edge satisfying `buy * cand <= 1.25`.
                        let mut fallback_best: Option<ExactMarkRate> = None;
                        if let Some(bucket) = self.pair_edges.get(&(from, to)) {
                            for &edge_rate in bucket.values() {
                                if edge_rate.num.is_zero() || edge_rate.den.is_zero() {
                                    continue;
                                }
                                // Skip edges clearly above the 1.25 cap or clearly below current best.
                                if is_normal_fast_f64(buy.approx_f64)
                                    && is_normal_fast_f64(tail.approx_f64)
                                    && is_normal_fast_f64(edge_rate.approx_f64)
                                {
                                    let approx_cand = tail.approx_f64 * edge_rate.approx_f64;
                                    let approx_rt = buy.approx_f64 * approx_cand;
                                    if approx_rt.is_finite() && approx_rt > 1.250_001 {
                                        continue;
                                    }
                                    if let Some(cur) = fallback_best.as_ref().or(cur_best) {
                                        if is_normal_fast_f64(cur.approx_f64)
                                            && approx_cand.is_finite()
                                            && approx_cand < cur.approx_f64 * (1.0 - 1e-9)
                                        {
                                            continue;
                                        }
                                    }
                                }
                                let cand = if round == 0 {
                                    ExactMarkRate::from_fast(edge_rate)
                                } else {
                                    tail.mul_fast(edge_rate)
                                };
                                if !passes_mark_round_trip_cap(buy, &cand) {
                                    continue;
                                }
                                match fallback_best.as_ref() {
                                    Some(prev) if !cand.beats_deterministic(prev) => {}
                                    _ => fallback_best = Some(cand),
                                }
                            }
                        }
                        fallback_best
                    }
                };

                let Some(cand) = chosen_cand else {
                    continue;
                };
                if let Some(prev) = best_sell.get(&from) {
                    if !cand.is_strictly_greater_than(prev) {
                        continue;
                    }
                }
                match next_updates.get(&from) {
                    Some(existing) if !cand.beats_deterministic(existing) => {}
                    _ => {
                        next_updates.insert(from, cand);
                    }
                }
            }
            if next_updates.is_empty() {
                break;
            }
            active_to.clear();
            for (tok, val) in next_updates {
                best_sell.insert(tok, val);
                active_to.insert(tok);
            }
        }

        // ---------------------------------------------------------------------
        // Project exact deterministic strictly-positive `(U256, U256)` marks.
        // ---------------------------------------------------------------------
        let mut marks_u256: BTreeMap<Address, (U256, U256)> = BTreeMap::new();
        for &seed in &seed_tokens {
            marks_u256.insert(seed, (U256::from(1u8), U256::from(1u8)));
        }
        for (tok, exact) in best_sell {
            if seed_tokens.contains(&tok) {
                continue;
            }
            if let Some(pair) = exact_rate_to_positive_u256_pair(&exact.rate) {
                marks_u256.insert(tok, pair);
            }
        }

        self.token_to_weth_ratios = marks_u256.clone();
        marks_u256
    }

    /// Checks whether `header` can be applied incrementally (directly on current head or by
    /// rewinding `history` to an ancestor matching `header.parent_hash`).
    ///
    /// Returns `Ok(rewind_depth)` (`0` for direct child, `k > 0` for reorg rewinding `k` blocks),
    /// or `Err(L0PricingApplyError::NeedsFullRebaseline { .. })` when no ancestor in memory
    /// satisfies `ancestor.block_number + 1 == header.number && ancestor.block_hash == header.parent_hash`.
    pub fn can_apply_incrementally(
        &self,
        header: &BlockHeaderSummary,
    ) -> Result<usize, L0PricingApplyError> {
        let Some(expected_parent_num) = header.number.checked_sub(1) else {
            return Err(L0PricingApplyError::needs_rebaseline(
                header.number,
                header.parent_hash,
                self.current_block_number,
                self.current_block_hash,
                self.base_anchor_number,
                self.base_anchor_hash,
                "target block number 0 has no parent".to_string(),
            ));
        };

        // Fast path: direct child of current committed state.
        if self.current_block_number == expected_parent_num
            && self.current_block_hash == header.parent_hash
        {
            return Ok(0);
        }

        // Search `history` from newest to oldest for the exact ancestor matching `(expected_parent_num, parent_hash)`.
        let hist_len = self.history.len();
        for (rev_idx, entry) in self.history.iter().rev().enumerate() {
            if entry.block_number == expected_parent_num && entry.block_hash == header.parent_hash {
                return Ok(rev_idx);
            }
        }

        // Check `base_anchor` (the state immediately before `history.front()`).
        if self.base_anchor_number == expected_parent_num
            && self.base_anchor_hash == header.parent_hash
        {
            return Ok(hist_len);
        }

        let reason = if header.number > self.current_block_number.saturating_add(1) {
            format!(
                "skipped block height {} -> {} without intermediate parent block {}",
                self.current_block_number, header.number, expected_parent_num
            )
        } else {
            format!(
                "missing parent block {} ({:#x}) in reorg history; cannot apply block {} directly on top of {} ({:#x})",
                expected_parent_num,
                header.parent_hash,
                header.number,
                self.current_block_number,
                self.current_block_hash
            )
        };
        Err(L0PricingApplyError::needs_rebaseline(
            header.number,
            header.parent_hash,
            self.current_block_number,
            self.current_block_hash,
            self.base_anchor_number,
            self.base_anchor_hash,
            reason,
        ))
    }

    /// Applies an ordered sequence of contiguous catch-up / fork blocks (e.g. `[B102, B103]`)
    /// using a single shared quoter (`P0-08`).
    pub fn apply_catchup_blocks<Q: L0EdgeQuoter>(
        &mut self,
        inputs: &[BlockPricingInput],
        quoter: &Q,
        clock: &dyn RuntimeClock,
    ) -> Result<Vec<(IncrementalPricingOutcome, Arc<BlockSnapshot>)>, L0PricingApplyError> {
        self.apply_catchup_blocks_with(inputs, |_| Ok(quoter), clock)
    }

    /// Applies an ordered sequence of contiguous catch-up / fork blocks (e.g. `[B102, B103]`)
    /// with a per-block quoter factory (`P0-08`).
    ///
    /// Pre-validates parent continuity across BOTH the anchor link (`inputs[0].parent_hash` in
    /// history) AND every consecutive pair `inputs[i-1] -> inputs[i]` BEFORE unwinding or mutating
    /// any engine state!
    pub fn apply_catchup_blocks_with<F, Q>(
        &mut self,
        inputs: &[BlockPricingInput],
        mut make_quoter: F,
        clock: &dyn RuntimeClock,
    ) -> Result<Vec<(IncrementalPricingOutcome, Arc<BlockSnapshot>)>, L0PricingApplyError>
    where
        F: FnMut(&BlockPricingInput) -> Result<Q, String>,
        Q: L0EdgeQuoter,
    {
        if inputs.is_empty() {
            return Ok(Vec::new());
        }

        // Pre-flight check 1: first block must connect strictly to a known ancestor in history.
        let _rewind_depth = self.can_apply_incrementally(&inputs[0].header)?;

        // Pre-flight check 2: every subsequent block must form a strict parent-hash chain.
        for pair in inputs.windows(2) {
            let prev = &pair[0].header;
            let next = &pair[1].header;
            if prev.number.checked_add(1) != Some(next.number) || next.parent_hash != prev.hash {
                return Err(L0PricingApplyError::needs_rebaseline(
                    next.number,
                    next.parent_hash,
                    prev.number,
                    prev.hash,
                    self.base_anchor_number,
                    self.base_anchor_hash,
                    format!(
                        "discontinuous catch-up sequence: block {} ({:#x}) cannot follow block {} ({:#x})",
                        next.number, next.parent_hash, prev.number, prev.hash
                    ),
                ));
            }
        }

        let checkpoint = (inputs.len() > 1).then(|| self.capture_rollback_checkpoint());
        let mut results = Vec::with_capacity(inputs.len());
        for input in inputs {
            let quoter = match make_quoter(input) {
                Ok(q) => q,
                Err(err) => {
                    if let Some(cp) = checkpoint {
                        self.restore_rollback_checkpoint(cp);
                    }
                    return Err(L0PricingApplyError::Other(err));
                }
            };
            match self.apply_block_update_checked(input, &quoter, clock) {
                Ok(res) => results.push(res),
                Err(err) => {
                    if let Some(cp) = checkpoint {
                        self.restore_rollback_checkpoint(cp);
                    }
                    return Err(err);
                }
            }
        }
        Ok(results)
    }

    /// Applies a contiguous multi-block live catch-up chain (`chain_headers = [H+1, ..., H+k]`)
    /// in a single incremental pass anchored at the final live MDBX tip `H+k` using
    /// `union_final_input` (whose `touch_set` MUST be the union of blockHash-pinned logs across
    /// ALL blocks `H+1..=H+k`).
    ///
    /// Strictly pre-validates parent-hash continuity (`P0-08`) across BOTH `chain_headers[0]`
    /// against engine history AND every consecutive pair `chain_headers[i-1] -> chain_headers[i]`,
    /// plus exact header equality `union_final_input.header == *chain_headers.last()`, BEFORE
    /// mutating any engine state. On ANY batch-level infra failure (`StaleTip`,
    /// `StateMaskingActive`, `ConcurrentMutation`, `ThreadDisciplineViolation`, `DecodeError`,
    /// `MdbxUnavailable`), atomically restores 100% of observable state & indices back to the
    /// exact pre-call anchor (`C12.0`).
    pub fn apply_live_union_catchup_block<Q: L0EdgeQuoter>(
        &mut self,
        chain_headers: &[BlockHeaderSummary],
        union_final_input: &BlockPricingInput,
        quoter: &Q,
        clock: &dyn RuntimeClock,
    ) -> Result<(IncrementalPricingOutcome, Arc<BlockSnapshot>), L0PricingApplyError> {
        let Some(first_hdr) = chain_headers.first() else {
            return Err(L0PricingApplyError::Other(
                "apply_live_union_catchup_block requires non-empty chain_headers".to_string(),
            ));
        };
        let Some(final_hdr) = chain_headers.last() else {
            return Err(L0PricingApplyError::Other(
                "apply_live_union_catchup_block requires non-empty chain_headers".to_string(),
            ));
        };
        if union_final_input.header.number != final_hdr.number
            || union_final_input.header.hash != final_hdr.hash
            || union_final_input.header.parent_hash != final_hdr.parent_hash
        {
            return Err(L0PricingApplyError::needs_rebaseline(
                union_final_input.header.number,
                union_final_input.header.parent_hash,
                final_hdr.number,
                final_hdr.hash,
                self.base_anchor_number,
                self.base_anchor_hash,
                "union_final_input header does not match last header in chain_headers".to_string(),
            ));
        }

        // Single-block chain: delegate directly to normal O(dirty) incremental update!
        if chain_headers.len() == 1 {
            return self.apply_block_update_checked(union_final_input, quoter, clock);
        }

        // Pre-flight check 1: first block connects strictly to a known ancestor in history.
        let rewind_depth = self.can_apply_incrementally(first_hdr)?;

        // Pre-flight check 2: every consecutive pair forms a strict parent-hash chain.
        for pair in chain_headers.windows(2) {
            let prev = &pair[0];
            let next = &pair[1];
            if prev.number.checked_add(1) != Some(next.number) || next.parent_hash != prev.hash {
                return Err(L0PricingApplyError::needs_rebaseline(
                    next.number,
                    next.parent_hash,
                    prev.number,
                    prev.hash,
                    self.base_anchor_number,
                    self.base_anchor_hash,
                    format!(
                        "discontinuous live union catch-up sequence: block {} ({:#x}) cannot follow block {} ({:#x})",
                        next.number, next.parent_hash, prev.number, prev.hash
                    ),
                ));
            }
        }

        // C12.0: Save ALL pre-catchup anchor, history, and O(1) quote/ratio/ref snapshots BEFORE
        // mutating anything so ANY failure in `apply_block_update_checked` restores 100% of
        // observable state & indices back to the exact pre-call anchor!
        let saved_base_anchor_number = self.base_anchor_number;
        let saved_base_anchor_hash = self.base_anchor_hash;
        let saved_current_block_number = self.current_block_number;
        let saved_current_block_hash = self.current_block_hash;
        let saved_quotes = self.active_quotes.clone();
        let saved_ratios = self.token_to_weth_ratios.clone();
        let saved_ref_amounts = Arc::clone(&self.token_ref_amounts);

        // Unwind any orphaned blocks back to `first_hdr.parent_hash` with full LIFO inverse log.
        let (
            reorg_invalidated_edges,
            popped_history,
            rewind_undo_rows,
            rewind_undo_disabled,
            rewind_undo_run_disabled,
        ) = match self.unwind_history_recorded(
            rewind_depth,
            first_hdr.number,
            first_hdr.parent_hash,
        ) {
            Ok(tuple) => tuple,
            Err(err) => {
                // Pre-flight `can_apply_incrementally` guarantees `rewind_depth <= history.len()`,
                // so this branch is defensive; restore header pointers if reached.
                self.current_block_number = saved_current_block_number;
                self.current_block_hash = saved_current_block_hash;
                self.active_quotes = saved_quotes;
                self.token_to_weth_ratios = saved_ratios;
                self.token_ref_amounts = saved_ref_amounts;
                return Err(err);
            }
        };

        // Advance logical anchor strictly along the verified `chain_headers` prefix to
        // `chain_headers[len - 2]` (moving pre-gap LIFO history out without destroying it until
        // the final update succeeds!), then execute ONE clean incremental update at `final_hdr`.
        let penult = &chain_headers[chain_headers.len() - 2];
        let saved_remaining_history = std::mem::take(&mut self.history);
        self.base_anchor_number = penult.number;
        self.base_anchor_hash = penult.hash;
        self.current_block_number = penult.number;
        self.current_block_hash = penult.hash;

        let apply_res = if reorg_invalidated_edges.is_empty() {
            self.apply_block_update_checked(union_final_input, quoter, clock)
        } else {
            let mut merged_input = union_final_input.clone();
            merged_input
                .touch_set
                .direct_public_legs
                .extend(reorg_invalidated_edges);
            self.apply_block_update_checked(&merged_input, quoter, clock)
        };

        match apply_res {
            Ok(ok) => Ok(ok),
            Err(err) => {
                // `apply_block_update_checked` already rolled back its own mutations to `penult`.
                // Now restore `apply_live_union_catchup_block`'s unwind, history, and anchors!
                self.undo_mutations_and_resync(
                    rewind_undo_rows,
                    rewind_undo_disabled,
                    rewind_undo_run_disabled,
                );
                self.history = saved_remaining_history;
                for h in popped_history.into_iter().rev() {
                    self.history.push_back(h);
                }
                self.base_anchor_number = saved_base_anchor_number;
                self.base_anchor_hash = saved_base_anchor_hash;
                self.current_block_number = saved_current_block_number;
                self.current_block_hash = saved_current_block_hash;
                self.active_quotes = saved_quotes;
                self.token_to_weth_ratios = saved_ratios;
                self.token_ref_amounts = saved_ref_amounts;
                Err(err)
            }
        }
    }

    /// Executes an incremental L0 pricing update for canonical block `input.header`, returning a
    /// structured [`L0PricingApplyError`] on parent-hash discontinuity (`P0-08`) or batch-level
    /// infrastructure errors (`C12.0`). On ANY batch infra error, atomically rolls back ALL
    /// observable engine state & indices without disabling any edge or publishing a snapshot.
    pub fn apply_block_update_checked<Q: L0EdgeQuoter>(
        &mut self,
        input: &BlockPricingInput,
        quoter: &Q,
        clock: &dyn RuntimeClock,
    ) -> Result<(IncrementalPricingOutcome, Arc<BlockSnapshot>), L0PricingApplyError> {
        let identity_before = self.continuation_identity.clone();
        let touched_fp_before = self.persisted_touched_fingerprint;

        // P0-08: Strict parent-hash continuity check BEFORE mutating any state!
        let rewind_depth = self.can_apply_incrementally(&input.header)?;

        // C12.0: Save pre-call head, epoch/generation, and O(1) quote/ratio/ref snapshots BEFORE
        // unwinding history or mutating any edge rows so ANY batch infra error restores 100%!
        let epoch_before = self.execution_epoch;
        let gen_before = self.graph_generation;
        let block_num_before_all = self.current_block_number;
        let block_hash_before_all = self.current_block_hash;
        let quotes_before_all = self.active_quotes.clone();
        let ratios_before_all = self.token_to_weth_ratios.clone();
        let ref_amounts_before_all = Arc::clone(&self.token_ref_amounts);

        let current_snap = self.snapshot_store.load();
        let mut dirty_pairs = DirtyPairTracker::default();

        // Unwind ONLY the exact `rewind_depth` orphaned blocks back to the verified common ancestor
        // whose hash equals `input.header.parent_hash`, keeping full LIFO rollback logs (`C12.0`).
        let (
            reorg_invalidated_edges,
            popped_history,
            rewind_undo_rows,
            rewind_undo_disabled,
            rewind_undo_run_disabled,
        ) = self.unwind_history_recorded(
            rewind_depth,
            input.header.number,
            input.header.parent_hash,
        )?;

        // Defense-in-depth P0-08 assertion: restored state MUST match `input.header.parent_hash`!
        if self.current_block_number.checked_add(1) != Some(input.header.number)
            || self.current_block_hash != input.header.parent_hash
        {
            self.undo_mutations_and_resync(
                rewind_undo_rows,
                rewind_undo_disabled,
                rewind_undo_run_disabled,
            );
            for h in popped_history.into_iter().rev() {
                self.history.push_back(h);
            }
            self.active_quotes = quotes_before_all;
            self.token_to_weth_ratios = ratios_before_all;
            self.token_ref_amounts = ref_amounts_before_all;
            self.current_block_number = block_num_before_all;
            self.current_block_hash = block_hash_before_all;
            return Err(L0PricingApplyError::needs_rebaseline(
                input.header.number,
                input.header.parent_hash,
                self.current_block_number,
                self.current_block_hash,
                self.base_anchor_number,
                self.base_anchor_hash,
                "restored ancestor state does not match input header parent_hash".to_string(),
            ));
        }

        // Snapshot O(1) `ShardedQuoteMap` & O(unique_tokens) ratios / ref_amounts at parent state
        // (recorded into `HistoricalBlockState` if this block commits).
        let prev_block_number = self.current_block_number;
        let quotes_before_block = self.active_quotes.clone();
        let ratios_before_block = self.token_to_weth_ratios.clone();
        let ref_amounts_before_block = Arc::clone(&self.token_ref_amounts);
        let mut undo_rows: Vec<(String, Option<EffectiveMidRow>)> = Vec::new();
        let mut undo_disabled: Vec<(String, bool)> = Vec::new();
        let mut undo_run_disabled: Vec<(String, bool)> = Vec::new();

        let resolved_fr = resolve_dynamic_force_refresh_inputs(
            &input.force_refresh_keys,
            &self.topology,
            Some(&self.pricing_state_key_by_edge_id),
            MAX_DYNAMIC_FORCE_REFRESH_EDGE_IDS,
        );

        let mut dirty_edges = self.collect_dirty_edges(&input.touch_set, &resolved_fr);
        dirty_edges.extend(reorg_invalidated_edges);

        // Apply run-local disabled edges before probing (recorded in O(dirty) undo log).
        for disabled_id in &input.disabled_edge_ids {
            self.insert_run_disabled_recorded(disabled_id.clone(), &mut undo_run_disabled);
            self.insert_disabled_recorded(
                disabled_id.clone(),
                &mut undo_disabled,
                &mut dirty_pairs,
            );
            if let Some(&idx) = self.topology.edge_index_by_id.get(disabled_id) {
                let rec = &self.topology.edges[idx];
                self.set_row_recorded(
                    disabled_id.clone(),
                    EffectiveMidRow {
                        edge_id: disabled_id.clone(),
                        instance_key: rec.instance_key.clone(),
                        token_in: rec.token_in,
                        token_out: rec.token_out,
                        amount_in: None,
                        amount_out: None,
                        amount_spent: None,
                        effective_mid: None,
                        status: EffectiveMidStatus::DisabledForRun,
                        quoted_at: None,
                        execution_verification: None,
                        evm_revert_observed: false,
                    },
                    &mut undo_rows,
                    &mut dirty_pairs,
                );
            }
        }

        // Candidate dirty edges to probe (strictly non-cascading: ONLY touched / force-refreshed /
        // reorg-invalidated edges enter this list; untouched downstream edges are NEVER added!).
        // - Edges explicitly disabled on this block (`input.disabled_edge_ids`) are skipped.
        // - Edges disabled for the run (`run_disabled_edge_ids`) are skipped UNLESS explicitly
        //   force-refreshed via `force_refresh_keys`.
        // - Previously failed/transiently disabled edges (`disabled_edge_ids \ run_disabled_edge_ids`)
        //   ARE re-probed when dirty so recovered edges return cleanly (`P0-01`).
        let mut remaining_dirty: Vec<String> = dirty_edges
            .iter()
            .filter(|eid| {
                if input.disabled_edge_ids.contains(*eid) {
                    return false;
                }
                if self.run_disabled_edge_ids.contains(*eid)
                    && !resolved_fr.edge_ids.contains(*eid)
                {
                    return false;
                }
                self.topology.edge_index_by_id.contains_key(*eid)
            })
            .cloned()
            .collect();

        self.execution_epoch = self.execution_epoch.saturating_add(1);
        self.graph_generation = self.graph_generation.saturating_add(1);
        let source_anchor = BlockSourceAnchor {
            number: input.header.number,
            hash: input.header.hash,
            generation: self.graph_generation,
        };

        // P0-03: `repriced_quotes` strictly records EVERY valid executable raw quote
        // `(amount_in_raw, amount_out_raw)` independent of 3-hop `token_to_weth_ratios`!
        let mut repriced_quotes: BTreeMap<String, EdgeQuoteEntry> = BTreeMap::new();
        let mut repriced_gas_used: BTreeMap<String, u64> = BTreeMap::new();
        let mut repriced_edge_count = 0usize;

        // Upgrade U1 probe input resolution (strictly non-cascading):
        // - On normal blocks where all dirty edges already have a `token_ref_amounts[token_in]`,
        //   Wave 0 executes ALL dirty probes in a single parallel batch and breaks immediately.
        // - If a dirty edge's `token_in` had no `ref_amount` yet (e.g. a newly reachable token
        //   whose upstream edge is ALSO in `dirty_edges` on this block), ONLY the remaining
        //   deferred dirty edges wait for `ref_amount` updates from earlier waves (up to 4 hops).
        // - NEVER reuses stale `self.rows.get(eid).amount_in` and NEVER feeds raw `0.02e18` to an
        //   arbitrary non-WETH token without conversion!
        for _wave in 0..=DEFAULT_COLD_START_MAX_HOPS {
            let mut probe_requests: Vec<EdgeProbeRequest> = Vec::new();
            let mut deferred_dirty: Vec<String> = Vec::new();

            for eid in remaining_dirty {
                let Some(&idx) = self.topology.edge_index_by_id.get(&eid) else {
                    continue;
                };
                let rec = &self.topology.edges[idx];
                if let Some(amount_in_raw) =
                    self.resolve_edge_probe_amount_in(&eid, rec.token_in, &input.amount_in_overrides)
                {
                    probe_requests.push(EdgeProbeRequest {
                        edge_id: rec.edge_id.clone(),
                        instance_key: rec.instance_key.clone(),
                        pool_address: rec.pool_address,
                        token_in: rec.token_in,
                        token_out: rec.token_out,
                        amount_in_raw,
                        block_number: input.header.number,
                        block_hash: input.header.hash,
                    });
                } else {
                    deferred_dirty.push(eid);
                }
            }

            if probe_requests.is_empty() {
                remaining_dirty = deferred_dirty;
                break;
            }

            // Execute probes off Tokio I/O threads on `BULK_POOL` (R-26 / R-29), yielding to `HOT_POOL` (R-03).
            let probe_outcomes = self.execute_probe_requests(probe_requests, quoter, clock);

            // C12.0: Pre-scan wave outcomes for ANY batch-level infra error BEFORE mutating rows
            // or disabling edges! Fatal infra takes strict precedence over retryable infra.
            let mut batch_fatal: Option<(String, PricingStateError)> = None;
            let mut batch_retryable: Option<(String, PricingStateError)> = None;
            for (req, outcome) in &probe_outcomes {
                match outcome {
                    Err(L0ProbeError::FatalInfra(src)) => {
                        batch_fatal = Some((req.edge_id.clone(), src.clone()));
                        break;
                    }
                    Err(L0ProbeError::RetryableInfra(src)) if batch_retryable.is_none() => {
                        batch_retryable = Some((req.edge_id.clone(), src.clone()));
                    }
                    _ => {}
                }
            }
            let batch_abort = batch_fatal
                .map(|(edge_id, source)| L0PricingApplyError::BatchInfraFatal { edge_id, source })
                .or_else(|| {
                    batch_retryable.map(|(edge_id, source)| {
                        L0PricingApplyError::BatchInfraRetryable { edge_id, source }
                    })
                });
            if let Some(abort_err) = batch_abort {
                // Full atomic rollback of ALL observable engine state & indices (current block
                // waves + disabled_edge_ids + any rewind_depth unwind) without publishing!
                self.undo_mutations_and_resync(undo_rows, undo_disabled, undo_run_disabled);
                self.undo_mutations_and_resync(
                    rewind_undo_rows,
                    rewind_undo_disabled,
                    rewind_undo_run_disabled,
                );
                for h in popped_history.into_iter().rev() {
                    self.history.push_back(h);
                }
                self.active_quotes = quotes_before_all;
                self.token_to_weth_ratios = ratios_before_all;
                self.token_ref_amounts = ref_amounts_before_all;
                self.execution_epoch = epoch_before;
                self.graph_generation = gen_before;
                self.current_block_number = block_num_before_all;
                self.current_block_hash = block_hash_before_all;
                return Err(abort_err);
            }

            for (req, outcome) in probe_outcomes {
                repriced_edge_count += 1;
                match outcome {
                    Ok(res) => match admit_l0_probe_outcome(&res) {
                        L0ProbeAdmission::DisableForRun {
                            evm_revert_observed,
                        } => {
                            self.insert_run_disabled_recorded(
                                req.edge_id.clone(),
                                &mut undo_run_disabled,
                            );
                            self.insert_disabled_recorded(
                                req.edge_id.clone(),
                                &mut undo_disabled,
                                &mut dirty_pairs,
                            );
                            self.set_row_recorded(
                                req.edge_id.clone(),
                                EffectiveMidRow {
                                    edge_id: req.edge_id,
                                    instance_key: req.instance_key,
                                    token_in: req.token_in,
                                    token_out: req.token_out,
                                    amount_in: None,
                                    amount_out: None,
                                    amount_spent: None,
                                    effective_mid: None,
                                    status: EffectiveMidStatus::DisabledForRun,
                                    quoted_at: None,
                                    execution_verification: None,
                                    evm_revert_observed,
                                },
                                &mut undo_rows,
                                &mut dirty_pairs,
                            );
                        }
                        L0ProbeAdmission::Unsupported {
                            evm_revert_observed,
                        } => {
                            self.insert_disabled_recorded(
                                req.edge_id.clone(),
                                &mut undo_disabled,
                                &mut dirty_pairs,
                            );
                            self.set_row_recorded(
                                req.edge_id.clone(),
                                EffectiveMidRow {
                                    edge_id: req.edge_id,
                                    instance_key: req.instance_key,
                                    token_in: req.token_in,
                                    token_out: req.token_out,
                                    amount_in: Some(res.amount_in_raw),
                                    amount_out: None,
                                    amount_spent: res.amount_spent_raw,
                                    effective_mid: None,
                                    status: EffectiveMidStatus::Unsupported,
                                    quoted_at: None,
                                    execution_verification: None,
                                    evm_revert_observed,
                                },
                                &mut undo_rows,
                                &mut dirty_pairs,
                            );
                        }
                        L0ProbeAdmission::Admitted {
                            amount_in_raw,
                            amount_out_raw,
                            amount_spent_raw,
                            gas_used,
                        } => {
                            // Recovered or freshly quoted edge: clear any prior disabled status (`P0-01`).
                            self.remove_run_disabled_recorded(&req.edge_id, &mut undo_run_disabled);
                            self.remove_disabled_recorded(
                                &req.edge_id,
                                &mut undo_disabled,
                                &mut dirty_pairs,
                            );
                            let nf = u256_to_f64(amount_out_raw);
                            let df = u256_to_f64(amount_in_raw);
                            let mid = (df > 0.0 && (nf / df).is_finite()).then_some(nf / df);
                            repriced_quotes.insert(
                                req.edge_id.clone(),
                                EdgeQuoteEntry {
                                    amount_in_raw,
                                    amount_out_raw,
                                },
                            );
                            repriced_gas_used.insert(req.edge_id.clone(), gas_used);
                            self.set_row_recorded(
                                req.edge_id.clone(),
                                EffectiveMidRow {
                                    edge_id: req.edge_id,
                                    instance_key: req.instance_key,
                                    token_in: req.token_in,
                                    token_out: req.token_out,
                                    amount_in: Some(amount_in_raw),
                                    amount_out: Some(amount_out_raw),
                                    amount_spent: Some(amount_spent_raw),
                                    effective_mid: mid,
                                    status: EffectiveMidStatus::Quoted,
                                    quoted_at: Some(source_anchor.clone()),
                                    execution_verification: None,
                                    evm_revert_observed: false,
                                },
                                &mut undo_rows,
                                &mut dirty_pairs,
                            );
                        }
                        L0ProbeAdmission::NoOutput {
                            amount_in_raw,
                            amount_spent_raw,
                            evm_revert_observed,
                        } => {
                            self.insert_disabled_recorded(
                                req.edge_id.clone(),
                                &mut undo_disabled,
                                &mut dirty_pairs,
                            );
                            self.set_row_recorded(
                                req.edge_id.clone(),
                                EffectiveMidRow {
                                    edge_id: req.edge_id,
                                    instance_key: req.instance_key,
                                    token_in: req.token_in,
                                    token_out: req.token_out,
                                    amount_in: Some(amount_in_raw),
                                    amount_out: Some(U256::ZERO),
                                    amount_spent: amount_spent_raw,
                                    effective_mid: None,
                                    status: EffectiveMidStatus::NoOutput,
                                    quoted_at: None,
                                    execution_verification: None,
                                    evm_revert_observed,
                                },
                                &mut undo_rows,
                                &mut dirty_pairs,
                            );
                        }
                        L0ProbeAdmission::Rejected {
                            amount_in_raw,
                            amount_spent_raw,
                            evm_revert_observed,
                            ..
                        } => {
                            self.insert_disabled_recorded(
                                req.edge_id.clone(),
                                &mut undo_disabled,
                                &mut dirty_pairs,
                            );
                            self.set_row_recorded(
                                req.edge_id.clone(),
                                EffectiveMidRow {
                                    edge_id: req.edge_id,
                                    instance_key: req.instance_key,
                                    token_in: req.token_in,
                                    token_out: req.token_out,
                                    amount_in: Some(amount_in_raw),
                                    amount_out: None,
                                    amount_spent: amount_spent_raw,
                                    effective_mid: None,
                                    status: EffectiveMidStatus::QuoteFailed,
                                    quoted_at: None,
                                    execution_verification: None,
                                    evm_revert_observed,
                                },
                                &mut undo_rows,
                                &mut dirty_pairs,
                            );
                        }
                    },
                    Err(L0ProbeError::EdgeBusiness(_)) => {
                        self.insert_disabled_recorded(
                            req.edge_id.clone(),
                            &mut undo_disabled,
                            &mut dirty_pairs,
                        );
                        self.set_row_recorded(
                            req.edge_id.clone(),
                            EffectiveMidRow {
                                edge_id: req.edge_id,
                                instance_key: req.instance_key,
                                token_in: req.token_in,
                                token_out: req.token_out,
                                amount_in: Some(req.amount_in_raw),
                                amount_out: None,
                                amount_spent: None,
                                effective_mid: None,
                                status: EffectiveMidStatus::QuoteFailed,
                                quoted_at: None,
                                execution_verification: None,
                                evm_revert_observed: false,
                            },
                            &mut undo_rows,
                            &mut dirty_pairs,
                        );
                    }
                    Err(L0ProbeError::FatalInfra(_) | L0ProbeError::RetryableInfra(_)) => {
                        // Already caught and rolled back by the wave pre-scan above.
                    }
                }
            }

            if deferred_dirty.is_empty() {
                remaining_dirty = deferred_dirty;
                break;
            }
            self.flush_dirty_pairs(&dirty_pairs);
            dirty_pairs.clear();
            self.recompute_token_ref_amounts();
            remaining_dirty = deferred_dirty;
        }

        // Any dirty non-WETH edge still lacking both an explicit override and a valid <=4-hop
        // `token_ref_amounts[token_in]` MUST NOT be probed with raw WETH integers (`0.02e18`):
        // fail closed as `MissingValuation` and exclude from `active_quotes`.
        for eid in remaining_dirty {
            let Some(&idx) = self.topology.edge_index_by_id.get(&eid) else {
                continue;
            };
            let (instance_key, token_in, token_out) = {
                let rec = &self.topology.edges[idx];
                (rec.instance_key.clone(), rec.token_in, rec.token_out)
            };
            self.insert_disabled_recorded(eid.clone(), &mut undo_disabled, &mut dirty_pairs);
            self.set_row_recorded(
                eid.clone(),
                EffectiveMidRow {
                    edge_id: eid,
                    instance_key,
                    token_in,
                    token_out,
                    amount_in: None,
                    amount_out: None,
                    amount_spent: None,
                    effective_mid: None,
                    status: EffectiveMidStatus::MissingValuation,
                    quoted_at: None,
                    execution_verification: None,
                    evm_revert_observed: false,
                },
                &mut undo_rows,
                &mut dirty_pairs,
            );
        }

        self.flush_dirty_pairs(&dirty_pairs);
        let ratios = self.recompute_token_to_weth_ratios();
        if dirty_pairs.pair_max_out_mutated {
            self.recompute_token_ref_amounts();
        }

        let changed_edge_ids: BTreeSet<String> = repriced_quotes.keys().cloned().collect();
        let mut removed_edge_ids: BTreeSet<String> = BTreeSet::new();
        for eid in dirty_edges.iter().chain(input.disabled_edge_ids.iter()) {
            if !changed_edge_ids.contains(eid) {
                removed_edge_ids.insert(eid.clone());
            }
        }

        // P0-01: EVERY published `QuoteOverlay.quotes` (`ShardedQuoteMap`) is ALWAYS logically
        // complete for `block_number`, built in O(dirty) via copy-on-write `apply_delta`!
        let mut next_active_quotes = self
            .active_quotes
            .apply_delta(&repriced_quotes, &removed_edge_ids);
        next_active_quotes.apply_gas_updates(repriced_gas_used, std::iter::empty());
        self.active_quotes = next_active_quotes.clone();

        let overlay_quotes: ShardedQuoteMap = match self.config.overlay_publish_mode {
            OverlayPublishMode::IncrementalDelta | OverlayPublishMode::FullActiveTable => {
                next_active_quotes
            }
        };

        let overlay_ratios = build_token_to_weth_ratios(ratios);

        let next_overlay = Arc::new(QuoteOverlay {
            block_number: input.header.number,
            block_hash: input.header.hash,
            quotes: overlay_quotes,
            changed_edge_ids,
            removed_edge_ids,
            disabled_edge_ids: self.disabled_edge_ids.clone(),
            token_to_weth_ratios: overlay_ratios,
            force_refresh_edge_ids: resolved_fr.edge_ids.clone(),
        });

        let next_snapshot = build_next_block_snapshot(
            &current_snap,
            self.execution_epoch,
            self.graph_generation,
            input.header.number,
            input.header.hash,
            input.header.parent_hash,
            input.header.timestamp_sec,
            input.header.base_fee_per_gas_wei,
            input.next_base_fee_wei,
            input.header.gas_limit,
            input.header.gas_used,
            next_overlay,
        );

        let _prev = self.snapshot_store.publish(Arc::clone(&next_snapshot));
        self.current_block_number = input.header.number;
        self.current_block_hash = input.header.hash;
        if rewind_depth > 0 {
            if let Some(pos) = self
                .recent_snapshots
                .iter()
                .rposition(|s| s.block_hash == input.header.parent_hash)
            {
                self.recent_snapshots.truncate(pos + 1);
            }
        }
        self.push_recent_snapshot(Arc::clone(&next_snapshot));

        // Record O(dirty) undo delta for future same-height / shallow Reorg rollback (ZERO full-table clone!).
        self.history.push_back(HistoricalBlockState {
            block_number: input.header.number,
            block_hash: input.header.hash,
            parent_hash: input.header.parent_hash,
            prev_block_number,
            prev_rows: undo_rows,
            prev_disabled: undo_disabled,
            prev_run_disabled: undo_run_disabled,
            prev_quotes: quotes_before_block,
            prev_token_to_weth_ratios: ratios_before_block,
            prev_token_ref_amounts: ref_amounts_before_block,
            dirty_edge_ids_applied: dirty_edges,
        });
        while self.history.len() > self.config.max_reorg_history_blocks.max(2) {
            if let Some(evicted) = self.history.pop_front() {
                self.base_anchor_number = evicted.block_number;
                self.base_anchor_hash = evicted.block_hash;
            }
        }

        let continuation_identity_unchanged = self.continuation_identity == identity_before
            && self.persisted_touched_fingerprint == touched_fp_before;

        let outcome = IncrementalPricingOutcome {
            block_number: input.header.number,
            block_hash: input.header.hash,
            repriced_edge_count,
            force_refreshed_edge_ids: resolved_fr.edge_ids,
            continuation_identity_unchanged,
        };

        Ok((outcome, next_snapshot))
    }

    /// Executes a batch of L0 edge probe requests in exact deterministic order via
    /// [`FlatComputePool`] (`C12.2C`, ZERO Rayon / ZERO nested pool submission):
    /// - When `offload_to_bulk_pool == true` and `use_hot_pool_for_cutover && !is_hot_in_flight()`,
    ///   submits bounded chunks (`<= 16` edges) onto `shared_flat_hot_pool()` (`mev-hot-*`,
    ///   `ComputePriorityTier::CriticalCutover`, `ComputeStage::Cutover`) via `submit_flat_items`;
    /// - When `is_hot_in_flight() == true` (or `!use_hot_pool_for_cutover`), submits bounded
    ///   chunks onto `shared_flat_bulk_pool()` (`mev-bulk-*`,
    ///   `ComputePriorityTier::BackgroundBulk`, `ComputeStage::Cutover`) so live hot frames are
    ///   NEVER starved!
    /// - Runtime `NeedsFullRebaseline` (`run_cold_start_multi_hop_pricing`) flows through this
    ///   EXACT same unified flat path.
    /// - Any transient `ReadOnlyMmap` seqlock collision returned by a chunk worker is retried
    ///   strictly OUTSIDE compute workers via `mev_revm::shared_delayed_retry_queue()` (ZERO
    ///   worker sleep!).
    fn execute_probe_requests<Q: L0EdgeQuoter + ?Sized>(
        &self,
        probe_requests: Vec<EdgeProbeRequest>,
        quoter: &Q,
        clock: &dyn RuntimeClock,
    ) -> Vec<(EdgeProbeRequest, Result<EdgeProbeResult, L0ProbeError>)> {
        if probe_requests.is_empty() {
            return Vec::new();
        }
        if !self.config.offload_to_bulk_pool {
            let outcomes = quoter.probe_edge_batch_typed(&probe_requests, clock);
            return probe_requests.into_iter().zip(outcomes).collect();
        }
        let clock_ms = clock.now_unix_ms();
        let Some(flat_exec) = quoter.prepare_flat_batch_executor(&probe_requests, clock_ms) else {
            let outcomes = quoter.probe_edge_batch_typed(&probe_requests, clock);
            return probe_requests.into_iter().zip(outcomes).collect();
        };
        let use_hot_pool = self.config.use_hot_pool_for_cutover && !is_hot_in_flight();
        let (pool, tier, label) = if use_hot_pool {
            (
                shared_flat_hot_pool(),
                ComputePriorityTier::CriticalCutover,
                "l0-cutover-probe-hot",
            )
        } else {
            (
                shared_flat_bulk_pool(),
                ComputePriorityTier::BackgroundBulk,
                "l0-cutover-probe-bulk",
            )
        };
        Self::execute_flat_probe_chunks_on_pool(pool, tier, label, probe_requests, flat_exec)
    }

    /// Executes L0 probe chunks flatly on an explicit [`FlatComputePool`] via `submit_flat_items`
    /// with deterministic input ordering and outer non-sleeping `DelayedRetryQueue` seqlock
    /// retries (`C12.2C`).
    pub(crate) fn execute_flat_probe_chunks_on_pool(
        pool: &Arc<FlatComputePool>,
        tier: ComputePriorityTier,
        label: &'static str,
        probe_requests: Vec<EdgeProbeRequest>,
        flat_exec: FlatL0BatchExecutor,
    ) -> Vec<(EdgeProbeRequest, Result<EdgeProbeResult, L0ProbeError>)> {
        const MAX_SEQLOCK_RETRY_ROUNDS: usize = 7;
        const SEQLOCK_BASE_DELAY_MS: u64 = 15;

        if probe_requests.is_empty() {
            return Vec::new();
        }
        let total = probe_requests.len();
        let n_threads = pool.thread_count().max(1);
        let chunk_size = (total / (n_threads * 4)).clamp(1, 16);

        let mut chunk_ranges: Vec<(usize, usize)> = Vec::with_capacity(total.div_ceil(chunk_size));
        let mut start = 0usize;
        while start < total {
            let end = (start + chunk_size).min(total);
            chunk_ranges.push((start, end));
            start = end;
        }

        let reqs_arc = Arc::new(probe_requests);
        let mut outcomes: Vec<Result<EdgeProbeResult, L0ProbeError>> = Vec::with_capacity(total);

        if pool.is_current_thread_in_pool() {
            // Zero-nesting inline fast-path when already inside the target flat pool.
            for (s, e) in chunk_ranges {
                outcomes.extend(flat_exec(&reqs_arc[s..e]));
            }
        } else {
            let spec = FlatJobSpec::new(label, tier, ComputeStage::Cutover);
            let reqs_for_work = Arc::clone(&reqs_arc);
            let exec_for_work = Arc::clone(&flat_exec);
            match pool.submit_flat_items(
                spec,
                chunk_ranges,
                1,
                Arc::new(AtomicBool::new(false)),
                None,
                move |_chunk_idx, &(s, e)| exec_for_work(&reqs_for_work[s..e]),
            ) {
                Ok(out) => {
                    for chunk_res in out.results.into_iter().flatten() {
                        outcomes.extend(chunk_res);
                    }
                }
                Err(pool_err) => {
                    let err = L0ProbeError::FatalInfra(PricingStateError::Mdbx(format!(
                        "flat_cutover_pool_error: {pool_err}"
                    )));
                    outcomes.resize_with(total, || Err(err.clone()));
                }
            }
        }

        while outcomes.len() < total {
            outcomes.push(Err(L0ProbeError::FatalInfra(PricingStateError::Mdbx(
                "flat_cutover_incomplete_chunk_output".to_string(),
            ))));
        }

        // Outer non-sleeping seqlock delayed retry loop (STRICTLY outside compute workers!):
        // retries only edges that hit transient `ReadOnlyMmap` seqlock collisions via
        // `shared_delayed_retry_queue()`, keeping every `mev-hot-*` / `mev-bulk-*` worker free!
        if !is_current_thread_in_any_flat_pool() {
            let mut retry_indices: Vec<usize> = outcomes
                .iter()
                .enumerate()
                .filter_map(|(i, res)| match res {
                    Err(L0ProbeError::RetryableInfra(PricingStateError::ConcurrentMutation(_))) => {
                        Some(i)
                    }
                    Err(L0ProbeError::RetryableInfra(e))
                        if super::state_backend::is_transient_mdbx_seqlock_error(
                            &e.to_string(),
                        ) =>
                    {
                        Some(i)
                    }
                    _ => None,
                })
                .collect();

            for attempt in 1..=MAX_SEQLOCK_RETRY_ROUNDS {
                if retry_indices.is_empty() {
                    break;
                }
                let retry_reqs: Vec<EdgeProbeRequest> =
                    retry_indices.iter().map(|&i| reqs_arc[i].clone()).collect();
                let exec_retry = Arc::clone(&flat_exec);
                let delay = Duration::from_millis(SEQLOCK_BASE_DELAY_MS * (attempt as u64));
                let spec = FlatJobSpec::new("l0-cutover-seqlock-retry", tier, ComputeStage::Cutover);
                match shared_delayed_retry_queue()
                    .schedule_delayed_retry(
                        Arc::clone(pool),
                        spec,
                        delay,
                        Arc::new(AtomicBool::new(false)),
                        move || exec_retry(&retry_reqs),
                    )
                    .wait()
                {
                    Ok(retry_outcomes) => {
                        let mut next_retry = Vec::new();
                        for (orig_idx, new_res) in retry_indices.into_iter().zip(retry_outcomes) {
                            let still_seqlock = matches!(
                                &new_res,
                                Err(L0ProbeError::RetryableInfra(
                                    PricingStateError::ConcurrentMutation(_)
                                ))
                            ) || matches!(
                                &new_res,
                                Err(L0ProbeError::RetryableInfra(e))
                                    if super::state_backend::is_transient_mdbx_seqlock_error(
                                        &e.to_string()
                                    )
                            );
                            outcomes[orig_idx] = new_res;
                            if still_seqlock {
                                next_retry.push(orig_idx);
                            }
                        }
                        retry_indices = next_retry;
                    }
                    Err(_) => break,
                }
            }
        }

        let owned_reqs = match Arc::try_unwrap(reqs_arc) {
            Ok(v) => v,
            Err(arc) => (*arc).clone(),
        };
        owned_reqs.into_iter().zip(outcomes).collect()
    }

    /// Executes an incremental L0 pricing update for canonical block `input.header`.
    /// Enforces strict parent-hash continuity (`P0-08`) and automatically executes O(dirty)
    /// Reorg rollback when `input.header.parent_hash` matches an ancestor in history.
    pub fn apply_block_update<Q: L0EdgeQuoter>(
        &mut self,
        input: &BlockPricingInput,
        quoter: &Q,
        clock: &dyn RuntimeClock,
    ) -> Result<(IncrementalPricingOutcome, Arc<BlockSnapshot>), String> {
        self.apply_block_update_checked(input, quoter, clock)
            .map_err(String::from)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use alloy_primitives::address;
    use mev_contracts::{StaticEdgeRecord, VirtualClock};

    const WETH: Address = CANONICAL_MAINNET_WETH_ADDR;
    const USDT: Address = address!("dac17f958d2ee523a2206206994597c13d831ec7");
    const TOKEN_X: Address = address!("7fc66500c84a76ad7e9c93437bfc5ac33e2ddae9");
    const POOL_1: Address = address!("1111111111111111111111111111111111111111");
    const POOL_2: Address = address!("2222222222222222222222222222222222222222");
    const POOL_3: Address = address!("3333333333333333333333333333333333333333");

    fn mk_edge(id: &str, pool: Address, token_in: Address, token_out: Address) -> StaticEdgeRecord {
        StaticEdgeRecord {
            edge_id: id.to_string(),
            pool_address: pool,
            instance_key: format!("{pool:#x}"),
            token_in,
            token_out,
            state_resource_key: format!("{pool:#x}"),
            conflict_resources: vec![format!("{pool:#x}")],
            is_standby: false,
            is_protocol: false,
            conversion: true,
            leaves_standing_position: false,
            slot_kind: "swap".to_string(),
            protocol_action: None,
            edge_kind: "swap".to_string(),
        }
    }

    fn mk_empty_snapshot(topo: Arc<StaticTopology>, block: u64, hash: B256) -> Arc<BlockSnapshot> {
        Arc::new(BlockSnapshot {
            execution_epoch: 0,
            graph_generation: 0,
            block_number: block,
            block_hash: hash,
            parent_hash: B256::ZERO,
            timestamp_sec: 1_798_200_000 + block * 12,
            base_fee_per_gas_wei: 10_000_000_000,
            next_base_fee_wei: 10_000_000_000,
            gas_limit: 36_000_000,
            gas_used: 18_000_000,
            static_topology: topo,
            quote_overlay: Arc::new(QuoteOverlay {
                block_number: block,
                block_hash: hash,
                quotes: ShardedQuoteMap::new(),
                ..QuoteOverlay::default()
            }),
        })
    }

    struct FnQuoter<F>(F);
    impl<F> L0EdgeQuoter for FnQuoter<F>
    where
        F: Fn(&EdgeProbeRequest) -> Result<EdgeProbeResult, String> + Send + Sync,
    {
        fn probe_edge(
            &self,
            req: &EdgeProbeRequest,
            _clock: &dyn RuntimeClock,
        ) -> Result<EdgeProbeResult, String> {
            (self.0)(req)
        }
    }

    #[test]
    fn p0_01_cold_start_multi_hop_forward_propagation_quotes_all_four_edges_and_builds_reverse_marks()
    {
        // Astra P0-01 exact 4-edge deterministic counterexample:
        // WETH -> USDT, USDT -> WETH, USDT -> X, X -> WETH.
        let topo = StaticTopology::build(
            1,
            "p0-01-4edge",
            B256::repeat_byte(0x11),
            vec![
                mk_edge("weth-usdt", POOL_1, WETH, USDT),
                mk_edge("usdt-weth", POOL_1, USDT, WETH),
                mk_edge("usdt-x", POOL_2, USDT, TOKEN_X),
                mk_edge("x-weth", POOL_3, TOKEN_X, WETH),
            ],
        );
        let init_snap = mk_empty_snapshot(Arc::clone(&topo), 99, B256::repeat_byte(0x09));
        let mut engine = L0PricingEngine::new(
            L0PricingConfig {
                offload_to_bulk_pool: false,
                ..L0PricingConfig::default()
            },
            "cont-p0-01".to_string(),
            B256::repeat_byte(0xaa),
            init_snap,
            BTreeMap::new(),
        );
        let clock = VirtualClock::new(1_798_200_500_000);
        let header = BlockHeaderSummary {
            number: 100,
            hash: B256::repeat_byte(0x10),
            parent_hash: B256::repeat_byte(0x09),
            timestamp_sec: 1_798_200_120,
            base_fee_per_gas_wei: 10_000_000_000,
            gas_limit: 36_000_000,
            gas_used: 18_000_000,
            slot: Some(100),
        };

        // 0.02 WETH -> 60_000_000 (60 USDT); 60 USDT -> 0.0199 WETH; 60 USDT -> 100 X; 100 X -> 0.0198 WETH.
        let quoter = FnQuoter(|req: &EdgeProbeRequest| {
            let out = match req.edge_id.as_str() {
                "weth-usdt" => {
                    assert_eq!(req.amount_in_raw, U256::from(DEFAULT_EFFECTIVE_WETH_INPUT_WEI));
                    U256::from(60_000_000u64)
                }
                "usdt-weth" => {
                    assert_eq!(req.amount_in_raw, U256::from(60_000_000u64));
                    U256::from(19_900_000_000_000_000u64)
                }
                "usdt-x" => {
                    assert_eq!(req.amount_in_raw, U256::from(60_000_000u64));
                    U256::from(100_000_000_000_000_000_000u128)
                }
                "x-weth" => {
                    assert_eq!(req.amount_in_raw, U256::from(100_000_000_000_000_000_000u128));
                    U256::from(19_800_000_000_000_000u64)
                }
                other => return Err(format!("unexpected edge {other}")),
            };
            Ok(EdgeProbeResult {
                amount_in_raw: req.amount_in_raw,
                amount_out_raw: Some(out),
                amount_spent_raw: Some(req.amount_in_raw),
                evm_revert_observed: false,
                unsupported: false,
                disable_for_run: false,
                gas_used: 0,
            })
        });

        let (outcome, snap) = engine
            .run_cold_start_multi_hop_pricing(&header, 10_000_000_000, &quoter, &clock, 4)
            .expect("multi-hop forward cold start must succeed");

        assert_eq!(outcome.admitted_quote_count, 4);
        assert_eq!(outcome.round_admitted_counts, vec![1, 2, 1]);
        assert!(snap.quote_overlay.quotes.get("weth-usdt").is_some());
        assert!(snap.quote_overlay.quotes.get("usdt-weth").is_some());
        assert!(snap.quote_overlay.quotes.get("usdt-x").is_some());
        assert!(snap.quote_overlay.quotes.get("x-weth").is_some());
        assert!(
            engine.token_to_weth_ratios().contains_key(&USDT),
            "USDT reverse WETH mark must be built after forward rounds!"
        );
        assert!(
            engine.token_to_weth_ratios().contains_key(&TOKEN_X),
            "X reverse WETH mark must be built after forward rounds!"
        );
        assert!(snap.quote_overlay.token_to_weth_ratios.contains_key(&USDT));
        assert!(snap.quote_overlay.token_to_weth_ratios.contains_key(&TOKEN_X));
    }

    #[test]
    fn p0_01_shared_admission_rejects_partial_fill_and_cold_start_fails_closed_on_zero_or_infra() {
        // Verify canonical admission helper rejects partial fill (< 99%) and missing spent evidence.
        let partial = EdgeProbeResult {
            amount_in_raw: U256::from(10_000u64),
            amount_out_raw: Some(U256::from(5_000u64)),
            amount_spent_raw: Some(U256::from(9_000u64)), // 90% < 99% partial fill!
            evm_revert_observed: false,
            unsupported: false,
            disable_for_run: false,
            gas_used: 0,
        };
        assert!(matches!(
            admit_l0_probe_outcome(&partial),
            L0ProbeAdmission::Rejected {
                reason: "partial_fill_rejected",
                ..
            }
        ));

        let missing_spent = EdgeProbeResult {
            amount_in_raw: U256::from(10_000u64),
            amount_out_raw: Some(U256::from(5_000u64)),
            amount_spent_raw: None,
            evm_revert_observed: false,
            unsupported: false,
            disable_for_run: false,
            gas_used: 0,
        };
        assert!(matches!(
            admit_l0_probe_outcome(&missing_spent),
            L0ProbeAdmission::Rejected {
                reason: "missing_amount_spent_evidence",
                ..
            }
        ));

        // Cold-start fails closed when all edges are partial fills (0 admitted quotes).
        let topo = StaticTopology::build(
            1,
            "p0-01-fail-closed",
            B256::repeat_byte(0x12),
            vec![mk_edge("weth-usdt", POOL_1, WETH, USDT)],
        );
        let init_snap = mk_empty_snapshot(Arc::clone(&topo), 99, B256::repeat_byte(0x09));
        let mut engine = L0PricingEngine::new(
            L0PricingConfig {
                offload_to_bulk_pool: false,
                ..L0PricingConfig::default()
            },
            "cont-p0-01-fc".to_string(),
            B256::repeat_byte(0xab),
            init_snap,
            BTreeMap::new(),
        );
        let clock = VirtualClock::new(1_798_200_500_000);
        let header = BlockHeaderSummary {
            number: 100,
            hash: B256::repeat_byte(0x10),
            parent_hash: B256::repeat_byte(0x09),
            timestamp_sec: 1_798_200_120,
            base_fee_per_gas_wei: 10_000_000_000,
            gas_limit: 36_000_000,
            gas_used: 18_000_000,
            slot: Some(100),
        };
        let partial_quoter = FnQuoter(|req: &EdgeProbeRequest| {
            Ok(EdgeProbeResult {
                amount_in_raw: req.amount_in_raw,
                amount_out_raw: Some(U256::from(1_000u64)),
                amount_spent_raw: Some(req.amount_in_raw / U256::from(2u64)),
                evm_revert_observed: false,
                unsupported: false,
                disable_for_run: false,
                gas_used: 0,
            })
        });
        let err = engine
            .run_cold_start_multi_hop_pricing(&header, 10_000_000_000, &partial_quoter, &clock, 4)
            .expect_err("0 admitted quotes on non-empty topology must fail closed");
        assert!(err.contains("cold_start_zero_admitted_quotes"));

        let infra_quoter = FnQuoter(|_: &EdgeProbeRequest| {
            Err("MdbxThreadPolicy::StrictPoolOnly violation".to_string())
        });
        let infra_err = engine
            .run_cold_start_multi_hop_pricing(&header, 10_000_000_000, &infra_quoter, &clock, 4)
            .expect_err("fatal MDBX infra error must fail closed");
        assert!(infra_err.contains("cold_start_fatal_infra_error"));
    }

    #[test]
    fn p0_01_restore_snapshot_for_parent_rewinds_cleanly_without_forging_hash() {
        let topo = StaticTopology::build(
            1,
            "p0-01-restore",
            B256::repeat_byte(0x13),
            vec![mk_edge("weth-usdt", POOL_1, WETH, USDT)],
        );
        let init_snap = mk_empty_snapshot(Arc::clone(&topo), 100, B256::repeat_byte(0x10));
        let mut engine = L0PricingEngine::new(
            L0PricingConfig {
                offload_to_bulk_pool: false,
                ..L0PricingConfig::default()
            },
            "cont-p0-01-restore".to_string(),
            B256::repeat_byte(0xac),
            init_snap,
            BTreeMap::new(),
        );
        let clock = VirtualClock::new(1_798_200_500_000);

        // Apply block 101 (quote=1000) and block 102 (quote=2000).
        let q101 = FnQuoter(|req: &EdgeProbeRequest| {
            Ok(EdgeProbeResult {
                amount_in_raw: req.amount_in_raw,
                amount_out_raw: Some(U256::from(1_000u64)),
                amount_spent_raw: Some(req.amount_in_raw),
                evm_revert_observed: false,
                unsupported: false,
                disable_for_run: false,
                gas_used: 0,
            })
        });
        let q102 = FnQuoter(|req: &EdgeProbeRequest| {
            Ok(EdgeProbeResult {
                amount_in_raw: req.amount_in_raw,
                amount_out_raw: Some(U256::from(2_000u64)),
                amount_spent_raw: Some(req.amount_in_raw),
                evm_revert_observed: false,
                unsupported: false,
                disable_for_run: false,
                gas_used: 0,
            })
        });
        let mk_input = |num: u64, h: u8, p: u8| BlockPricingInput {
            header: BlockHeaderSummary {
                number: num,
                hash: B256::repeat_byte(h),
                parent_hash: B256::repeat_byte(p),
                timestamp_sec: 1_798_200_000 + num * 12,
                base_fee_per_gas_wei: 10_000_000_000,
                gas_limit: 36_000_000,
                gas_used: 18_000_000,
                slot: Some(num),
            },
            next_base_fee_wei: 10_000_000_000,
            touch_set: BlockTouchSet {
                direct_public_legs: BTreeSet::from(["weth-usdt".to_string()]),
                ..BlockTouchSet::default()
            },
            force_refresh_keys: Vec::new(),
            disabled_edge_ids: BTreeSet::new(),
            amount_in_overrides: BTreeMap::new(),
        };

        engine
            .apply_block_update(&mk_input(101, 0x11, 0x10), &q101, &clock)
            .expect("apply 101");
        engine
            .apply_block_update(&mk_input(102, 0x12, 0x11), &q102, &clock)
            .expect("apply 102");
        assert_eq!(engine.current_snapshot().block_number, 102);
        assert_eq!(
            engine
                .current_snapshot()
                .quote_overlay
                .quotes
                .get("weth-usdt")
                .map(|q| q.amount_out_raw),
            Some(U256::from(2_000u64))
        );

        // Unknown parent hash MUST return false and leave state untouched!
        assert!(!engine.restore_snapshot_for_parent(B256::repeat_byte(0xff)));
        assert_eq!(engine.current_snapshot().block_number, 102);

        // Restore exact canonical parent 101 (0x11): quote must revert cleanly to 1_000!
        assert!(engine.restore_snapshot_for_parent(B256::repeat_byte(0x11)));
        assert_eq!(engine.current_snapshot().block_number, 101);
        assert_eq!(engine.current_snapshot().block_hash, B256::repeat_byte(0x11));
        assert_eq!(
            engine
                .current_snapshot()
                .quote_overlay
                .quotes
                .get("weth-usdt")
                .map(|q| q.amount_out_raw),
            Some(U256::from(1_000u64))
        );
    }

    #[test]
    fn wave_r5_live_union_catchup_enforces_chain_and_reprices_unioned_touches() {
        let topo = StaticTopology::build(
            1,
            "wave-r5-union-catchup",
            B256::repeat_byte(0x21),
            vec![
                mk_edge("weth-usdt", POOL_1, WETH, USDT),
                mk_edge("usdt-x", POOL_2, USDT, TOKEN_X),
            ],
        );
        let init_snap = mk_empty_snapshot(Arc::clone(&topo), 100, B256::repeat_byte(0x10));
        let mut engine = L0PricingEngine::new(
            L0PricingConfig {
                offload_to_bulk_pool: false,
                ..L0PricingConfig::default()
            },
            "cont-wave-r5-union".to_string(),
            B256::repeat_byte(0xbd),
            init_snap,
            BTreeMap::new(),
        );
        let clock = VirtualClock::new(1_798_200_500_000);

        let mk_hdr = |num: u64, h: u8, p: u8| BlockHeaderSummary {
            number: num,
            hash: B256::repeat_byte(h),
            parent_hash: B256::repeat_byte(p),
            timestamp_sec: 1_798_200_000 + num * 12,
            base_fee_per_gas_wei: 10_000_000_000,
            gas_limit: 36_000_000,
            gas_used: 18_000_000,
            slot: Some(num),
        };
        let q_tip = FnQuoter(|req: &EdgeProbeRequest| {
            let out = if req.edge_id == "weth-usdt" {
                U256::from(5_000u64)
            } else {
                U256::from(7_000u64)
            };
            Ok(EdgeProbeResult {
                amount_in_raw: req.amount_in_raw,
                amount_out_raw: Some(out),
                amount_spent_raw: Some(req.amount_in_raw),
                evm_revert_observed: false,
                unsupported: false,
                disable_for_run: false,
                gas_used: 0,
            })
        });

        // Broken parent chain MUST fail closed with NeedsFullRebaseline and leave state at 100.
        let broken_chain = vec![mk_hdr(101, 0x11, 0x10), mk_hdr(102, 0x12, 0x99)];
        let broken_input = BlockPricingInput {
            header: broken_chain[1].clone(),
            next_base_fee_wei: 10_000_000_000,
            touch_set: BlockTouchSet {
                direct_public_legs: BTreeSet::from(["weth-usdt".to_string()]),
                ..BlockTouchSet::default()
            },
            force_refresh_keys: Vec::new(),
            disabled_edge_ids: BTreeSet::new(),
            amount_in_overrides: BTreeMap::new(),
        };
        assert!(matches!(
            engine.apply_live_union_catchup_block(&broken_chain, &broken_input, &q_tip, &clock),
            Err(L0PricingApplyError::NeedsFullRebaseline(_))
        ));
        assert_eq!(engine.current_snapshot().block_number, 100);

        // Contiguous 3-block chain [101, 102, 103] unioning touches from 101 ("weth-usdt")
        // and 103 ("usdt-x") MUST advance cleanly to 103 and reprice both edges at tip 103!
        let good_chain = vec![
            mk_hdr(101, 0x11, 0x10),
            mk_hdr(102, 0x12, 0x11),
            mk_hdr(103, 0x13, 0x12),
        ];
        let mut union_touch = BlockTouchSet {
            direct_public_legs: BTreeSet::from(["weth-usdt".to_string()]),
            ..BlockTouchSet::default()
        };
        union_touch.extend_from(&BlockTouchSet {
            direct_public_legs: BTreeSet::from(["usdt-x".to_string()]),
            ..BlockTouchSet::default()
        });
        let union_input = BlockPricingInput {
            header: good_chain[2].clone(),
            next_base_fee_wei: 10_000_000_000,
            touch_set: union_touch,
            force_refresh_keys: Vec::new(),
            disabled_edge_ids: BTreeSet::new(),
            amount_in_overrides: BTreeMap::new(),
        };
        let (outcome, snap) = engine
            .apply_live_union_catchup_block(&good_chain, &union_input, &q_tip, &clock)
            .expect("contiguous live union catchup must succeed");
        assert_eq!(outcome.block_number, 103);
        assert_eq!(outcome.repriced_edge_count, 2);
        assert_eq!(snap.block_number, 103);
        assert_eq!(snap.block_hash, B256::repeat_byte(0x13));
        assert_eq!(
            snap.quote_overlay
                .quotes
                .get("weth-usdt")
                .map(|q| q.amount_out_raw),
            Some(U256::from(5_000u64))
        );
        assert_eq!(
            snap.quote_overlay
                .quotes
                .get("usdt-x")
                .map(|q| q.amount_out_raw),
            Some(U256::from(7_000u64))
        );

        // Next direct child 104 MUST apply incrementally on top of 103!
        let next_104 = BlockPricingInput {
            header: mk_hdr(104, 0x14, 0x13),
            next_base_fee_wei: 10_000_000_000,
            touch_set: BlockTouchSet::default(),
            force_refresh_keys: Vec::new(),
            disabled_edge_ids: BTreeSet::new(),
            amount_in_overrides: BTreeMap::new(),
        };
        let (_, snap104) = engine
            .apply_block_update_checked(&next_104, &q_tip, &clock)
            .expect("block 104 must apply directly after union catchup to 103");
        assert_eq!(snap104.block_number, 104);
    }

    #[test]
    fn wave_r5_fatal_infra_classifier_separates_per_token_errors_from_db_errors() {
        // Real infra/MDBX/thread errors MUST stay fatal!
        assert!(is_fatal_l0_infra_error("MdbxThreadPolicy::StrictPoolOnly violation"));
        assert!(is_fatal_l0_infra_error("mdbx state error: reader unavailable"));
        assert!(is_fatal_l0_infra_error(
            "revm execution error: IndeterminateBalanceRead(pre_out): balanceOf failed: InfraError { stage: \"revm_tx\", code: \"EVM_ERROR\", message: \"Database(ConcurrentMutation(...))\" }"
        ));
        // Per-token non-standard ERC-20 errors MUST remain per-edge non-fatal!
        assert!(!is_fatal_l0_infra_error(
            "indeterminate quote infra error on e1: InfraError { stage: \"balance_slot_discovery\", code: \"SLOT_NOT_FOUND\", message: \"could not discover balanceOf slot\" }"
        ));
        assert!(!is_fatal_l0_infra_error(
            "revm execution error: IndeterminateBalanceRead(pre_out): balanceOf(0x1) on 0x2 failed: VerifiedRevert { reason: \"\" }"
        ));
        // Transient seqlock detector checks
        assert!(super::super::state_backend::is_transient_mdbx_seqlock_error(
            "Database(ConcurrentMutation(\"seqlock retries exhausted during concurrent Reth MDBX write\"))"
        ));
        assert!(super::super::state_backend::is_transient_mdbx_seqlock_error(
            "mdbx txnid advanced during verified batch execution: expected=1, observed=2"
        ));
        assert!(!super::super::state_backend::is_transient_mdbx_seqlock_error(
            "VerifiedRevert { reason: \"INSUFFICIENT_OUTPUT_AMOUNT\" }"
        ));
    }

    #[test]
    fn c11_cutover_l0_uses_hot_pool_when_idle_and_falls_back_to_bulk_when_hot_in_flight() {
        use std::sync::Mutex;
        use mev_revm::{HotPoolTier, try_acquire_hot_pool_permit};

        let _hot_test_guard = crate::HOT_POOL_TEST_LOCK.blocking_lock();

        struct ThreadCaptureQuoter {
            threads: Arc<Mutex<Vec<String>>>,
            batch_calls: Arc<std::sync::atomic::AtomicUsize>,
        }
        impl L0EdgeQuoter for ThreadCaptureQuoter {
            fn probe_edge(
                &self,
                req: &EdgeProbeRequest,
                _clock: &dyn RuntimeClock,
            ) -> Result<EdgeProbeResult, String> {
                let name = std::thread::current()
                    .name()
                    .unwrap_or("unnamed")
                    .to_string();
                self.threads.lock().unwrap().push(name);
                Ok(EdgeProbeResult {
                    amount_in_raw: req.amount_in_raw,
                    amount_out_raw: Some(req.amount_in_raw),
                    amount_spent_raw: Some(req.amount_in_raw),
                    evm_revert_observed: false,
                    unsupported: false,
                    disable_for_run: false,
                    gas_used: 0,
                })
            }

            fn probe_edge_batch(
                &self,
                reqs: &[EdgeProbeRequest],
                clock: &dyn RuntimeClock,
            ) -> Vec<Result<EdgeProbeResult, String>> {
                self.batch_calls
                    .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                reqs.iter().map(|r| self.probe_edge(r, clock)).collect()
            }

            fn prepare_flat_batch_executor(
                &self,
                _reqs: &[EdgeProbeRequest],
                _clock_ms: u64,
            ) -> Option<FlatL0BatchExecutor> {
                let threads = Arc::clone(&self.threads);
                let batch_calls = Arc::clone(&self.batch_calls);
                Some(Arc::new(move |chunk: &[EdgeProbeRequest]| {
                    batch_calls.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                    let name = std::thread::current()
                        .name()
                        .unwrap_or("unnamed")
                        .to_string();
                    chunk
                        .iter()
                        .map(|req| {
                            threads.lock().unwrap().push(name.clone());
                            Ok(EdgeProbeResult {
                                amount_in_raw: req.amount_in_raw,
                                amount_out_raw: Some(req.amount_in_raw),
                                amount_spent_raw: Some(req.amount_in_raw),
                                evm_revert_observed: false,
                                unsupported: false,
                                disable_for_run: false,
                                gas_used: 0,
                            })
                        })
                        .collect()
                }))
            }
        }

        let weth = CANONICAL_MAINNET_WETH_ADDR;
        let usdc: Address = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48"
            .parse()
            .unwrap();
        let pool_a = Address::repeat_byte(0x41);
        let topo = StaticTopology::build(
            1,
            "c11-cutover-pool-test",
            B256::repeat_byte(0x10),
            vec![StaticEdgeRecord {
                edge_id: "e-weth-usdc".into(),
                pool_address: pool_a,
                token_in: weth,
                token_out: usdc,
                instance_key: "pool-a".into(),
                state_resource_key: format!("{pool_a:#x}"),
                conflict_resources: vec![format!("{pool_a:#x}")],
                is_standby: false,
                is_protocol: false,
                conversion: true,
                leaves_standing_position: false,
                slot_kind: "swap".into(),
                protocol_action: None,
                edge_kind: "swap".into(),
            }],
        );
        let mk_hdr = |num: u64, hb: u8, pb: u8| BlockHeaderSummary {
            number: num,
            hash: B256::repeat_byte(hb),
            parent_hash: B256::repeat_byte(pb),
            timestamp_sec: 1_798_200_000 + num * 12,
            base_fee_per_gas_wei: 10_000_000_000,
            gas_limit: 36_000_000,
            gas_used: 18_000_000,
            slot: None,
        };
        let init_snap = Arc::new(BlockSnapshot {
            execution_epoch: 1,
            graph_generation: 1,
            block_number: 100,
            block_hash: B256::repeat_byte(0x10),
            parent_hash: B256::ZERO,
            timestamp_sec: 1_798_200_000,
            base_fee_per_gas_wei: 10_000_000_000,
            next_base_fee_wei: 10_000_000_000,
            gas_limit: 36_000_000,
            gas_used: 18_000_000,
            static_topology: Arc::clone(&topo),
            quote_overlay: Arc::new(QuoteOverlay::default()),
        });
        let mut engine = L0PricingEngine::new(
            L0PricingConfig {
                offload_to_bulk_pool: true,
                use_hot_pool_for_cutover: true,
                ..L0PricingConfig::default()
            },
            "c11-cutover-pool-cont".into(),
            B256::repeat_byte(0xaa),
            init_snap,
            BTreeMap::new(),
        );
        let clock = VirtualClock::new(1_798_200_100_000);

        // 1. With `!is_hot_in_flight()`, cutover MUST run on `mev-hot-*` via `FlatComputePool`!
        let q1 = ThreadCaptureQuoter {
            threads: Arc::new(Mutex::new(Vec::new())),
            batch_calls: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
        };
        let mut touch = BlockTouchSet::default();
        touch.direct_public_legs.insert("e-weth-usdc".into());
        let _ = engine
            .apply_block_update_checked(
                &BlockPricingInput {
                    header: mk_hdr(101, 0x11, 0x10),
                    next_base_fee_wei: 10_000_000_000,
                    touch_set: touch.clone(),
                    force_refresh_keys: Vec::new(),
                    disabled_edge_ids: BTreeSet::new(),
                    amount_in_overrides: BTreeMap::new(),
                },
                &q1,
                &clock,
            )
            .expect("cutover on idle hot pool");
        assert!(q1.batch_calls.load(std::sync::atomic::Ordering::Relaxed) >= 1);
        let t1 = q1.threads.lock().unwrap().clone();
        assert!(
            !t1.is_empty() && t1.iter().all(|n| n.starts_with("mev-hot-")),
            "idle cutover MUST run on mev-hot-* threads, got {t1:?}"
        );

        // 2. While `HOT_IN_FLIGHT > 0`, cutover MUST fall back to `mev-bulk-*` (NEVER starve hot frames)!
        let _hp_guard =
            try_acquire_hot_pool_permit(HotPoolTier::HighPriority).expect("acquire HighPriority");
        assert!(is_hot_in_flight());
        let q2 = ThreadCaptureQuoter {
            threads: Arc::new(Mutex::new(Vec::new())),
            batch_calls: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
        };
        let _ = engine
            .apply_block_update_checked(
                &BlockPricingInput {
                    header: mk_hdr(102, 0x12, 0x11),
                    next_base_fee_wei: 10_000_000_000,
                    touch_set: touch,
                    force_refresh_keys: Vec::new(),
                    disabled_edge_ids: BTreeSet::new(),
                    amount_in_overrides: BTreeMap::new(),
                },
                &q2,
                &clock,
            )
            .expect("cutover fallback to bulk pool");
        let t2 = q2.threads.lock().unwrap().clone();
        assert!(
            !t2.is_empty() && t2.iter().all(|n| n.starts_with("mev-bulk-")),
            "when HOT_IN_FLIGHT > 0, cutover MUST fall back to mev-bulk-* threads, got {t2:?}"
        );
    }

    struct TypedFnQuoter<F>(F);
    impl<F> L0EdgeQuoter for TypedFnQuoter<F>
    where
        F: Fn(&EdgeProbeRequest) -> Result<EdgeProbeResult, L0ProbeError> + Send + Sync,
    {
        fn probe_edge(
            &self,
            req: &EdgeProbeRequest,
            _clock: &dyn RuntimeClock,
        ) -> Result<EdgeProbeResult, String> {
            (self.0)(req).map_err(|e| e.to_string())
        }

        fn probe_edge_typed(
            &self,
            req: &EdgeProbeRequest,
            _clock: &dyn RuntimeClock,
        ) -> Result<EdgeProbeResult, L0ProbeError> {
            (self.0)(req)
        }

        fn probe_edge_batch_typed(
            &self,
            reqs: &[EdgeProbeRequest],
            _clock: &dyn RuntimeClock,
        ) -> Vec<Result<EdgeProbeResult, L0ProbeError>> {
            reqs.iter().map(|r| (self.0)(r)).collect()
        }
    }

    #[test]
    fn c12_0_restore_and_union_infra_failure_restores_all_indices() {
        // Topology includes native ETH edge + 2 competing WETH->USDT pools + USDT->TOKEN_X
        // so `native_eth_edges`, `pair_edges`, `edge_active_pair`, `pair_best`, `pair_max_out`,
        // `token_to_weth_ratios`, `token_ref_amounts`, `history`, `recent_snapshots`, and
        // `snapshot_store` are all populated and verified bit-for-bit across rollbacks!
        let topo = StaticTopology::build(
            1,
            "c12-0-restore-union-rollback",
            B256::repeat_byte(0xc1),
            vec![
                mk_edge("eth-weth", POOL_1, Address::ZERO, WETH),
                mk_edge("weth-usdt-a", POOL_1, WETH, USDT),
                mk_edge("weth-usdt-b", POOL_2, WETH, USDT),
                mk_edge("usdt-x", POOL_3, USDT, TOKEN_X),
            ],
        );
        let init_snap = mk_empty_snapshot(Arc::clone(&topo), 99, B256::repeat_byte(0x09));
        let mut engine = L0PricingEngine::new(
            L0PricingConfig {
                offload_to_bulk_pool: false,
                ..L0PricingConfig::default()
            },
            "cont-c12-0-restore".to_string(),
            B256::repeat_byte(0xc2),
            init_snap,
            BTreeMap::new(),
        );
        let clock = VirtualClock::new(1_798_200_500_000);
        let mk_hdr = |num: u64, h: u8, p: u8| BlockHeaderSummary {
            number: num,
            hash: B256::repeat_byte(h),
            parent_hash: B256::repeat_byte(p),
            timestamp_sec: 1_798_200_000 + num * 12,
            base_fee_per_gas_wei: 10_000_000_000,
            gas_limit: 36_000_000,
            gas_used: 18_000_000,
            slot: Some(num),
        };
        let all_legs = BTreeSet::from([
            "eth-weth".to_string(),
            "weth-usdt-a".to_string(),
            "weth-usdt-b".to_string(),
            "usdt-x".to_string(),
        ]);

        // Block 100 (parent P)
        let q_p = FnQuoter(|req: &EdgeProbeRequest| {
            let out = match req.edge_id.as_str() {
                "eth-weth" => U256::from(20_000_000_000_000_000u64),
                "weth-usdt-a" => U256::from(60_000_000u64),
                "weth-usdt-b" => U256::from(58_000_000u64),
                "usdt-x" => U256::from(100_000u64),
                other => return Err(format!("unexpected {other}")),
            };
            Ok(EdgeProbeResult {
                amount_in_raw: req.amount_in_raw,
                amount_out_raw: Some(out),
                amount_spent_raw: Some(req.amount_in_raw),
                evm_revert_observed: false,
                unsupported: false,
                disable_for_run: false,
                gas_used: 0,
            })
        });
        let hdr_p = mk_hdr(100, 0x10, 0x09);
        engine
            .apply_block_update_checked(
                &BlockPricingInput {
                    header: hdr_p.clone(),
                    next_base_fee_wei: 10_000_000_000,
                    touch_set: BlockTouchSet {
                        direct_public_legs: all_legs.clone(),
                        ..BlockTouchSet::default()
                    },
                    force_refresh_keys: Vec::new(),
                    disabled_edge_ids: BTreeSet::new(),
                    amount_in_overrides: BTreeMap::new(),
                },
                &q_p,
                &clock,
            )
            .expect("apply parent P (100)");

        // Block 101 (head A): upgrades weth-usdt-b above weth-usdt-a and reprices eth-weth + usdt-x
        let q_a = FnQuoter(|req: &EdgeProbeRequest| {
            let out = match req.edge_id.as_str() {
                "eth-weth" => U256::from(20_000_000_000_000_000u64),
                "weth-usdt-a" => U256::from(61_000_000u64),
                "weth-usdt-b" => U256::from(65_000_000u64),
                "usdt-x" => U256::from(120_000u64),
                other => return Err(format!("unexpected {other}")),
            };
            Ok(EdgeProbeResult {
                amount_in_raw: req.amount_in_raw,
                amount_out_raw: Some(out),
                amount_spent_raw: Some(req.amount_in_raw),
                evm_revert_observed: false,
                unsupported: false,
                disable_for_run: false,
                gas_used: 0,
            })
        });
        let hdr_a = mk_hdr(101, 0xaa, 0x10);
        engine
            .apply_block_update_checked(
                &BlockPricingInput {
                    header: hdr_a.clone(),
                    next_base_fee_wei: 10_000_000_000,
                    touch_set: BlockTouchSet {
                        direct_public_legs: all_legs.clone(),
                        ..BlockTouchSet::default()
                    },
                    force_refresh_keys: Vec::new(),
                    disabled_edge_ids: BTreeSet::new(),
                    amount_in_overrides: BTreeMap::new(),
                },
                &q_a,
                &clock,
            )
            .expect("apply head A (101)");

        // Snapshot exact observable state & indices at head A!
        let snap_a = engine.current_snapshot();
        let quotes_a = engine.active_quotes().to_btree_map();
        let rows_a = engine.rows.clone();
        let disabled_a = engine.disabled_edge_ids.clone();
        let run_disabled_a = engine.run_disabled_edge_ids.clone();
        let native_eth_a = engine.native_eth_edges.clone();
        let pair_best_a: BTreeMap<_, _> = engine
            .pair_best
            .iter()
            .map(|(&p, (id, r))| (p, (id.clone(), r.num, r.den)))
            .collect();
        let pair_max_out_a: BTreeMap<_, _> = engine.pair_max_out.clone().into_iter().collect();
        let pair_edges_a: BTreeMap<_, BTreeMap<_, _>> = engine
            .pair_edges
            .iter()
            .map(|(&p, m)| (p, m.iter().map(|(id, r)| (id.clone(), (r.num, r.den))).collect()))
            .collect();
        let edge_active_pair_a: BTreeMap<_, _> = engine.edge_active_pair.clone().into_iter().collect();
        let ratios_a = engine.token_to_weth_ratios.clone();
        let ref_amounts_a = (*engine.token_ref_amounts).clone();
        let epoch_a = engine.execution_epoch();
        let gen_a = engine.graph_generation();
        let hist_len_a = engine.history_len();
        let recent_len_a = engine.recent_snapshots_len();
        assert_eq!(native_eth_a, HashSet::from(["eth-weth".to_string()]));
        assert_eq!(quotes_a.len(), 4);

        let assert_all_state_matches_a = |eng: &L0PricingEngine, label: &str| {
            assert_eq!(eng.current_block_number(), 101, "{label}: block_number");
            assert_eq!(eng.current_block_hash(), hdr_a.hash, "{label}: block_hash");
            assert_eq!(
                eng.current_snapshot().block_hash,
                snap_a.block_hash,
                "{label}: snapshot_store head"
            );
            assert_eq!(eng.active_quotes().to_btree_map(), quotes_a, "{label}: quotes");
            assert_eq!(eng.rows, rows_a, "{label}: rows");
            assert_eq!(eng.disabled_edge_ids, disabled_a, "{label}: disabled_edge_ids");
            assert_eq!(
                eng.run_disabled_edge_ids, run_disabled_a,
                "{label}: run_disabled_edge_ids"
            );
            assert_eq!(
                eng.native_eth_edges, native_eth_a,
                "{label}: native_eth_edges"
            );
            let pb_now: BTreeMap<_, _> = eng
                .pair_best
                .iter()
                .map(|(&p, (id, r))| (p, (id.clone(), r.num, r.den)))
                .collect();
            assert_eq!(pb_now, pair_best_a, "{label}: pair_best");
            let pmo_now: BTreeMap<_, _> = eng.pair_max_out.clone().into_iter().collect();
            assert_eq!(pmo_now, pair_max_out_a, "{label}: pair_max_out");
            let pe_now: BTreeMap<_, BTreeMap<_, _>> = eng
                .pair_edges
                .iter()
                .map(|(&p, m)| (p, m.iter().map(|(id, r)| (id.clone(), (r.num, r.den))).collect()))
                .collect();
            assert_eq!(pe_now, pair_edges_a, "{label}: pair_edges");
            let eap_now: BTreeMap<_, _> = eng.edge_active_pair.clone().into_iter().collect();
            assert_eq!(eap_now, edge_active_pair_a, "{label}: edge_active_pair");
            assert_eq!(
                eng.token_to_weth_ratios, ratios_a,
                "{label}: token_to_weth_ratios"
            );
            assert_eq!(
                *eng.token_ref_amounts, ref_amounts_a,
                "{label}: token_ref_amounts"
            );
            assert_eq!(eng.execution_epoch(), epoch_a, "{label}: execution_epoch");
            assert_eq!(eng.graph_generation(), gen_a, "{label}: graph_generation");
            assert_eq!(eng.history_len(), hist_len_a, "{label}: history_len");
            assert_eq!(
                eng.recent_snapshots_len(),
                recent_len_a,
                "{label}: recent_snapshots_len"
            );
        };

        // Case 1: Checkpoint + `restore_snapshot_for_parent(P)` from head A, then fail pricing B
        // with `ConcurrentMutation` -> restoring checkpoint MUST bring back head A 100% intact!
        let hdr_b = mk_hdr(101, 0xbb, 0x10);
        let q_concurrent = TypedFnQuoter(|req: &EdgeProbeRequest| {
            if req.edge_id == "eth-weth" {
                return Ok(EdgeProbeResult {
                    amount_in_raw: req.amount_in_raw,
                    amount_out_raw: Some(U256::from(19_000_000_000_000_000u64)),
                    amount_spent_raw: Some(req.amount_in_raw),
                    evm_revert_observed: false,
                    unsupported: false,
                    disable_for_run: false,
                    gas_used: 0,
                });
            }
            Err(L0ProbeError::RetryableInfra(
                PricingStateError::ConcurrentMutation("seqlock txnid advanced".to_string()),
            ))
        });

        let cp = engine.capture_rollback_checkpoint();
        assert!(engine.restore_snapshot_for_parent(hdr_p.hash));
        assert_eq!(engine.current_block_hash(), hdr_p.hash);
        let err_b = engine
            .apply_block_update_checked(
                &BlockPricingInput {
                    header: hdr_b.clone(),
                    next_base_fee_wei: 10_000_000_000,
                    touch_set: BlockTouchSet {
                        direct_public_legs: all_legs.clone(),
                        ..BlockTouchSet::default()
                    },
                    force_refresh_keys: Vec::new(),
                    disabled_edge_ids: BTreeSet::from(["eth-weth".to_string()]),
                    amount_in_overrides: BTreeMap::new(),
                },
                &q_concurrent,
                &clock,
            )
            .expect_err("ConcurrentMutation must fail batch");
        assert!(err_b.is_retryable_infra());
        engine.restore_rollback_checkpoint(cp);
        assert_all_state_matches_a(&engine, "checkpoint_restore_after_parent_restore_concurrent");

        // Case 2: In-history shallow reorg (rewind_depth = 1) inside `apply_block_update_checked`
        // failing with `StaleTip` (including `input.disabled_edge_ids` mutating `native_eth_edges`)
        // -> MUST roll back ALL indices including popped history and `native_eth_edges`!
        let q_stale = TypedFnQuoter(|req: &EdgeProbeRequest| {
            Err(L0ProbeError::RetryableInfra(PricingStateError::StaleTip {
                requested_hash: req.block_hash,
                mdbx_persisted_block: 102,
                tip_delta_head: None,
            }))
        });
        let err_reorg = engine
            .apply_block_update_checked(
                &BlockPricingInput {
                    header: hdr_b.clone(),
                    next_base_fee_wei: 10_000_000_000,
                    touch_set: BlockTouchSet {
                        direct_public_legs: all_legs.clone(),
                        ..BlockTouchSet::default()
                    },
                    force_refresh_keys: Vec::new(),
                    disabled_edge_ids: BTreeSet::from(["eth-weth".to_string()]),
                    amount_in_overrides: BTreeMap::new(),
                },
                &q_stale,
                &clock,
            )
            .expect_err("StaleTip during shallow reorg must abort");
        assert!(err_reorg.is_retryable_infra());
        assert_all_state_matches_a(&engine, "shallow_reorg_stale_tip_rollback");

        // Case 3: Multi-block union reorg catch-up `[101b, 102b]` unwinding head A -> failing with
        // `StaleTip` -> MUST roll back union unwind, history, base_anchor, and all indices!
        let hdr_102b = mk_hdr(102, 0xb2, 0xbb);
        let err_union = engine
            .apply_live_union_catchup_block(
                &[hdr_b, hdr_102b.clone()],
                &BlockPricingInput {
                    header: hdr_102b,
                    next_base_fee_wei: 10_000_000_000,
                    touch_set: BlockTouchSet {
                        direct_public_legs: all_legs,
                        ..BlockTouchSet::default()
                    },
                    force_refresh_keys: Vec::new(),
                    disabled_edge_ids: BTreeSet::new(),
                    amount_in_overrides: BTreeMap::new(),
                },
                &q_stale,
                &clock,
            )
            .expect_err("StaleTip during union reorg catchup must abort");
        assert!(err_union.is_retryable_infra());
        assert_all_state_matches_a(&engine, "union_reorg_stale_tip_rollback");
    }

    #[test]
    fn c12_0_l0_catchup_stale_tip_rolls_back_atomically() {
        let topo = StaticTopology::build(
            1,
            "c12-0-catchup-stale-tip",
            B256::repeat_byte(0xd1),
            vec![
                mk_edge("weth-usdt", POOL_1, WETH, USDT),
                mk_edge("usdt-x", POOL_2, USDT, TOKEN_X),
            ],
        );
        let init_snap = mk_empty_snapshot(Arc::clone(&topo), 99, B256::repeat_byte(0x09));
        let mut engine = L0PricingEngine::new(
            L0PricingConfig {
                offload_to_bulk_pool: false,
                ..L0PricingConfig::default()
            },
            "cont-c12-0-catchup".to_string(),
            B256::repeat_byte(0xd2),
            init_snap,
            BTreeMap::new(),
        );
        let clock = VirtualClock::new(1_798_200_500_000);
        let mk_hdr = |num: u64, h: u8, p: u8| BlockHeaderSummary {
            number: num,
            hash: B256::repeat_byte(h),
            parent_hash: B256::repeat_byte(p),
            timestamp_sec: 1_798_200_000 + num * 12,
            base_fee_per_gas_wei: 10_000_000_000,
            gas_limit: 36_000_000,
            gas_used: 18_000_000,
            slot: Some(num),
        };

        // Seed block 100 with 2 active quotes.
        let q100 = FnQuoter(|req: &EdgeProbeRequest| {
            let out = if req.edge_id == "weth-usdt" {
                U256::from(50_000_000u64)
            } else {
                U256::from(80_000u64)
            };
            Ok(EdgeProbeResult {
                amount_in_raw: req.amount_in_raw,
                amount_out_raw: Some(out),
                amount_spent_raw: Some(req.amount_in_raw),
                evm_revert_observed: false,
                unsupported: false,
                disable_for_run: false,
                gas_used: 0,
            })
        });
        let hdr100 = mk_hdr(100, 0x10, 0x09);
        engine
            .apply_block_update_checked(
                &BlockPricingInput {
                    header: hdr100.clone(),
                    next_base_fee_wei: 10_000_000_000,
                    touch_set: BlockTouchSet {
                        direct_public_legs: BTreeSet::from([
                            "weth-usdt".to_string(),
                            "usdt-x".to_string(),
                        ]),
                        ..BlockTouchSet::default()
                    },
                    force_refresh_keys: Vec::new(),
                    disabled_edge_ids: BTreeSet::new(),
                    amount_in_overrides: BTreeMap::new(),
                },
                &q100,
                &clock,
            )
            .expect("seed block 100");
        assert_eq!(engine.active_quotes().len(), 2);
        let anchor_before = (engine.base_anchor_number(), engine.base_anchor_hash());
        let hist_before = engine.history_len();
        let snap_before = engine.current_snapshot();

        // Inject StaleTip into `apply_live_union_catchup_block` for [101, 102].
        let chain = vec![mk_hdr(101, 0x11, 0x10), mk_hdr(102, 0x12, 0x11)];
        let union_input = BlockPricingInput {
            header: chain[1].clone(),
            next_base_fee_wei: 10_000_000_000,
            touch_set: BlockTouchSet {
                direct_public_legs: BTreeSet::from([
                    "weth-usdt".to_string(),
                    "usdt-x".to_string(),
                ]),
                ..BlockTouchSet::default()
            },
            force_refresh_keys: Vec::new(),
            disabled_edge_ids: BTreeSet::new(),
            amount_in_overrides: BTreeMap::new(),
        };
        let q_stale = TypedFnQuoter(|req: &EdgeProbeRequest| {
            Err(L0ProbeError::RetryableInfra(PricingStateError::StaleTip {
                requested_hash: req.block_hash,
                mdbx_persisted_block: 103,
                tip_delta_head: None,
            }))
        });

        let err = engine
            .apply_live_union_catchup_block(&chain, &union_input, &q_stale, &clock)
            .expect_err("StaleTip must fail union catch-up");
        assert!(matches!(
            err,
            L0PricingApplyError::BatchInfraRetryable {
                source: PricingStateError::StaleTip { .. },
                ..
            }
        ));
        assert!(err.is_retryable_infra());
        assert!(!err.is_fatal_infra());

        // MUST preserve all 2 quotes (NOT 0!), anchor, history, and published snapshot!
        assert_eq!(engine.active_quotes().len(), 2);
        assert!(engine.disabled_edge_ids().is_empty());
        assert_eq!(
            (engine.base_anchor_number(), engine.base_anchor_hash()),
            anchor_before
        );
        assert_eq!(engine.current_block_number(), 100);
        assert_eq!(engine.current_block_hash(), hdr100.hash);
        assert_eq!(engine.history_len(), hist_before);
        assert_eq!(engine.current_snapshot().block_hash, snap_before.block_hash);
        assert_eq!(engine.current_snapshot().quote_overlay.quotes.len(), 2);

        // Retry with a healthy quoter MUST succeed cleanly at block 102!
        let q_healthy = FnQuoter(|req: &EdgeProbeRequest| {
            let out = if req.edge_id == "weth-usdt" {
                U256::from(55_000_000u64)
            } else {
                U256::from(90_000u64)
            };
            Ok(EdgeProbeResult {
                amount_in_raw: req.amount_in_raw,
                amount_out_raw: Some(out),
                amount_spent_raw: Some(req.amount_in_raw),
                evm_revert_observed: false,
                unsupported: false,
                disable_for_run: false,
                gas_used: 0,
            })
        });
        let (outcome, snap102) = engine
            .apply_live_union_catchup_block(&chain, &union_input, &q_healthy, &clock)
            .expect("healthy retry after StaleTip rollback must succeed");
        assert_eq!(outcome.block_number, 102);
        assert_eq!(snap102.block_number, 102);
        assert_eq!(snap102.block_hash, B256::repeat_byte(0x12));
        assert_eq!(snap102.quote_overlay.quotes.len(), 2);
        assert_eq!(
            snap102
                .quote_overlay
                .quotes
                .get("weth-usdt")
                .map(|q| q.amount_out_raw),
            Some(U256::from(55_000_000u64))
        );
        assert_eq!(
            snap102
                .quote_overlay
                .quotes
                .get("usdt-x")
                .map(|q| q.amount_out_raw),
            Some(U256::from(90_000u64))
        );
    }

    #[test]
    fn c12_0_l0_fatal_thread_policy_never_retries() {
        let topo = StaticTopology::build(
            1,
            "c12-0-fatal-thread-policy",
            B256::repeat_byte(0xe1),
            vec![mk_edge("weth-usdt", POOL_1, WETH, USDT)],
        );
        let init_snap = mk_empty_snapshot(Arc::clone(&topo), 99, B256::repeat_byte(0x09));
        let mut engine = L0PricingEngine::new(
            L0PricingConfig {
                offload_to_bulk_pool: false,
                ..L0PricingConfig::default()
            },
            "cont-c12-0-fatal".to_string(),
            B256::repeat_byte(0xe2),
            init_snap,
            BTreeMap::new(),
        );
        let clock = VirtualClock::new(1_798_200_500_000);
        let mk_hdr = |num: u64, h: u8, p: u8| BlockHeaderSummary {
            number: num,
            hash: B256::repeat_byte(h),
            parent_hash: B256::repeat_byte(p),
            timestamp_sec: 1_798_200_000 + num * 12,
            base_fee_per_gas_wei: 10_000_000_000,
            gas_limit: 36_000_000,
            gas_used: 18_000_000,
            slot: Some(num),
        };
        let q100 = FnQuoter(|req: &EdgeProbeRequest| {
            Ok(EdgeProbeResult {
                amount_in_raw: req.amount_in_raw,
                amount_out_raw: Some(U256::from(42_000_000u64)),
                amount_spent_raw: Some(req.amount_in_raw),
                evm_revert_observed: false,
                unsupported: false,
                disable_for_run: false,
                gas_used: 0,
            })
        });
        let hdr100 = mk_hdr(100, 0x10, 0x09);
        engine
            .apply_block_update_checked(
                &BlockPricingInput {
                    header: hdr100.clone(),
                    next_base_fee_wei: 10_000_000_000,
                    touch_set: BlockTouchSet {
                        direct_public_legs: BTreeSet::from(["weth-usdt".to_string()]),
                        ..BlockTouchSet::default()
                    },
                    force_refresh_keys: Vec::new(),
                    disabled_edge_ids: BTreeSet::new(),
                    amount_in_overrides: BTreeMap::new(),
                },
                &q100,
                &clock,
            )
            .expect("seed block 100");
        let snap_before = engine.current_snapshot();
        let epoch_before = engine.execution_epoch();
        let gen_before = engine.graph_generation();

        let q_fatal = TypedFnQuoter(|_: &EdgeProbeRequest| {
            Err(L0ProbeError::FatalInfra(
                PricingStateError::ThreadDisciplineViolation(
                    "mdbx_thread_discipline_violation: tokio-runtime-worker attempted MDBX RO txn"
                        .to_string(),
                ),
            ))
        });

        let err = engine
            .apply_block_update_checked(
                &BlockPricingInput {
                    header: mk_hdr(101, 0x11, 0x10),
                    next_base_fee_wei: 10_000_000_000,
                    touch_set: BlockTouchSet {
                        direct_public_legs: BTreeSet::from(["weth-usdt".to_string()]),
                        ..BlockTouchSet::default()
                    },
                    force_refresh_keys: Vec::new(),
                    disabled_edge_ids: BTreeSet::new(),
                    amount_in_overrides: BTreeMap::new(),
                },
                &q_fatal,
                &clock,
            )
            .expect_err("ThreadDisciplineViolation must abort as fatal");

        assert!(matches!(
            err,
            L0PricingApplyError::BatchInfraFatal {
                source: PricingStateError::ThreadDisciplineViolation(_),
                ..
            }
        ));
        assert!(err.is_fatal_infra());
        assert!(!err.is_retryable_infra());
        assert!(
            crate::evaluator::is_fatal_infra_error(&err.to_string()),
            "fatal L0 error string must trigger evaluator::is_fatal_infra_error"
        );
        // Zero edges disabled, zero publication, exact rollback!
        assert!(engine.disabled_edge_ids().is_empty());
        assert_eq!(engine.active_quotes().len(), 1);
        assert_eq!(
            engine
                .active_quotes()
                .get("weth-usdt")
                .map(|q| q.amount_out_raw),
            Some(U256::from(42_000_000u64))
        );
        assert_eq!(engine.current_block_number(), 100);
        assert_eq!(engine.current_block_hash(), hdr100.hash);
        assert_eq!(engine.execution_epoch(), epoch_before);
        assert_eq!(engine.graph_generation(), gen_before);
        assert_eq!(engine.current_snapshot().block_hash, snap_before.block_hash);
    }

    #[test]
    fn c12_3c_recompute_token_to_weth_ratios_bf_max_rescues_zombie_lock_and_caps_phantom_overvaluation()
    {
        // Construct a realistic mainnet-like graph exercising ALL 4 properties simultaneously:
        // 1. Token `ZOMBIE` has a zombie 1-hop direct `ZOMBIE -> WETH` pool at `1e-12` WETH/token
        //    AND a liquid 2-hop route `ZOMBIE -> USDC -> WETH` at `~0.001` WETH/token (real price).
        //    Old Round-0-locked logic froze `ZOMBIE` at `1e-12`; 3-round BF_MAX rescues it to `~0.001`!
        // 2. Token `PHANTOM` has a real `WETH -> PHANTOM` buy pool (`1000 PHANTOM / WETH`),
        //    a real `PHANTOM -> WETH` sell pool (`0.00098 WETH / PHANTOM`, round-trip `0.98 <= 1.25`),
        //    AND a broken/phantom one-way `PHANTOM -> WETH` pool quoting `0.5 WETH / PHANTOM`
        //    (500x overvaluation, round-trip `500 > 1.25`), PLUS a phantom 2-hop via `USDC`.
        //    The `buy_from_weth * cand <= 1.25` cap MUST reject BOTH phantom paths AND fall back
        //    via `pair_edges` to the legitimate `0.00098` mark!
        // 3. Token `PHANTOM_ONLY` has real `WETH -> PHANTOM_ONLY` (`1000 / WETH`) and ONLY a broken
        //    phantom `PHANTOM_ONLY -> WETH` (`1.26 / 1000` -> round-trip `1.26 > 1.25`): MUST be
        //    strictly rejected (NO overvalued mark emitted!).
        // 4. Token `BOUNDARY_OK` has exact `buy * sell == 1.25` (`5/4` exact): MUST be accepted!
        // 5. Token `DEEP3` is rescued via a 3-hop path `DEEP3 -> ZOMBIE -> USDC -> WETH` over a
        //    zombie 1-hop direct `DEEP3 -> WETH` (`1e-12`).
        let weth = CANONICAL_MAINNET_WETH_ADDR;
        let usdc = Address::repeat_byte(0xa1);
        let zombie = Address::repeat_byte(0xb2);
        let phantom = Address::repeat_byte(0xc3);
        let phantom_only = Address::repeat_byte(0xd4);
        let boundary_ok = Address::repeat_byte(0xe5);
        let deep3 = Address::repeat_byte(0xf6);

        let e = |id: &str, pool_b: u8, tin: Address, tout: Address| StaticEdgeRecord {
            edge_id: id.into(),
            pool_address: Address::repeat_byte(pool_b),
            instance_key: format!("pool:{pool_b:02x}"),
            token_in: tin,
            token_out: tout,
            state_resource_key: format!("pool:{pool_b:02x}"),
            conflict_resources: vec![format!("pool:{pool_b:02x}")],
            is_standby: false,
            is_protocol: false,
            conversion: true,
            leaves_standing_position: false,
            slot_kind: "swap".into(),
            protocol_action: None,
            edge_kind: "swap".into(),
        };

        let topo = StaticTopology::build(
            1,
            "c12-3c-bf-max-marks",
            B256::repeat_byte(0x3c),
            vec![
                // Liquid WETH <-> USDC (3000 USDC = 1 WETH; 1e6 raw = 1 USDC, 1e18 raw = 1 WETH)
                e("weth-usdc", 0x01, weth, usdc),
                e("usdc-weth", 0x02, usdc, weth),
                // ZOMBIE: buy via WETH -> USDC -> ZOMBIE (1000 ZOMBIE / WETH, 18 dec),
                // zombie direct ZOMBIE -> WETH (1e-12 WETH/ZOMBIE), liquid 2-hop ZOMBIE -> USDC (3 USDC/ZOMBIE)
                e("usdc-zombie", 0x03, usdc, zombie),
                e("zombie-weth-dead", 0x04, zombie, weth),
                e("zombie-usdc-liq", 0x05, zombie, usdc),
                // PHANTOM: buy 1000 PHANTOM/WETH; sell legitimate 0.00098 WETH/PHANTOM;
                // sell phantom direct 0.5 WETH/PHANTOM (500x); sell phantom 2-hop PHANTOM->USDC (1500 USDC/PHANTOM)
                e("weth-phantom", 0x06, weth, phantom),
                e("phantom-weth-real", 0x07, phantom, weth),
                e("phantom-weth-broken", 0x08, phantom, weth),
                e("phantom-usdc-broken", 0x09, phantom, usdc),
                // PHANTOM_ONLY: buy 1000/WETH, ONLY broken sell at 1.26x round-trip
                e("weth-po", 0x0a, weth, phantom_only),
                e("po-weth-broken", 0x0b, phantom_only, weth),
                // BOUNDARY_OK: exact 1.25 (5/4) round-trip -> accepted!
                e("weth-bok", 0x0c, weth, boundary_ok),
                e("bok-weth-exact125", 0x0d, boundary_ok, weth),
                // DEEP3: zombie 1-hop direct `1e-12`, rescued via 3-hop DEEP3 -> ZOMBIE -> USDC -> WETH
                e("zombie-deep3", 0x0e, zombie, deep3),
                e("deep3-weth-dead", 0x0f, deep3, weth),
                e("deep3-zombie-liq", 0x10, deep3, zombie),
            ],
        );

        let e18 = U256::from(1_000_000_000_000_000_000u128);
        let mut quotes = ShardedQuoteMap::new();
        let mut ins = |id: &str, ain: U256, aout: U256| {
            quotes.insert(
                id.into(),
                EdgeQuoteEntry {
                    amount_in_raw: ain,
                    amount_out_raw: aout,
                },
            );
        };
        // 1 WETH <-> 3000 USDC
        ins("weth-usdc", e18, U256::from(3_000_000_000u64));
        ins("usdc-weth", U256::from(3_000_000_000u64), U256::from(999_000_000_000_000_000u128));
        // 3000 USDC -> 1000 ZOMBIE (1e18 dec -> 1000e18), 1000 ZOMBIE -> 2994 USDC
        ins("usdc-zombie", U256::from(3_000_000_000u64), U256::from(1_000u64) * e18);
        ins("zombie-weth-dead", U256::from(1_000u64) * e18, U256::from(1_000_000_000u64)); // 1e-12 WETH/ZOMBIE!
        ins("zombie-usdc-liq", U256::from(1_000u64) * e18, U256::from(2_994_000_000u64));
        // PHANTOM: 1 WETH -> 1000 PHANTOM; real sell 1000 PHANTOM -> 0.98 WETH; broken sell 1000 -> 500 WETH
        ins("weth-phantom", e18, U256::from(1_000u64) * e18);
        ins("phantom-weth-real", U256::from(1_000u64) * e18, U256::from(980_000_000_000_000_000u128));
        ins("phantom-weth-broken", U256::from(1_000u64) * e18, U256::from(500u64) * e18);
        ins("phantom-usdc-broken", U256::from(1_000u64) * e18, U256::from(1_500_000_000_000u64)); // 500x!
        // PHANTOM_ONLY: 1 WETH -> 1000 PO; broken sell 1000 PO -> 1.26 WETH (> 1.25!)
        ins("weth-po", e18, U256::from(1_000u64) * e18);
        ins("po-weth-broken", U256::from(1_000u64) * e18, U256::from(1_260_000_000_000_000_000u128));
        // BOUNDARY_OK: 1 WETH -> 1000 BOK; exact 1.25 sell 1000 BOK -> 1.25 WETH (== 5/4)
        ins("weth-bok", e18, U256::from(1_000u64) * e18);
        ins("bok-weth-exact125", U256::from(1_000u64) * e18, U256::from(1_250_000_000_000_000_000u128));
        // DEEP3: 1000 ZOMBIE -> 2000 DEEP3; zombie 1-hop 2000 DEEP3 -> 2e-9 WETH; liquid 2000 DEEP3 -> 990 ZOMBIE
        ins("zombie-deep3", U256::from(1_000u64) * e18, U256::from(2_000u64) * e18);
        ins("deep3-weth-dead", U256::from(2_000u64) * e18, U256::from(2_000_000_000u64));
        ins("deep3-zombie-liq", U256::from(2_000u64) * e18, U256::from(990u64) * e18);

        let init_snap = Arc::new(BlockSnapshot {
            execution_epoch: 1,
            graph_generation: 1,
            block_number: 26_708_900,
            block_hash: B256::repeat_byte(0x11),
            parent_hash: B256::repeat_byte(0x10),
            timestamp_sec: 1_798_200_000,
            base_fee_per_gas_wei: 10_000_000_000,
            next_base_fee_wei: 10_000_000_000,
            gas_limit: 36_000_000,
            gas_used: 18_000_000,
            static_topology: topo,
            quote_overlay: Arc::new(QuoteOverlay {
                block_number: 26_708_900,
                block_hash: B256::repeat_byte(0x11),
                quotes,
                ..QuoteOverlay::default()
            }),
        });
        let mut engine = L0PricingEngine::new(
            L0PricingConfig::default(),
            "c12-3c-bf-max-cont".to_string(),
            B256::repeat_byte(0x3c),
            init_snap,
            BTreeMap::new(),
        );
        let marks = engine.recompute_token_to_weth_ratios();
        let token_marks = build_token_to_weth_ratios(marks.clone());

        // Determinism check: repeated recomputation produces bit-identical marks!
        assert_eq!(engine.recompute_token_to_weth_ratios(), marks);
        for (&tok, &(num, den)) in &marks {
            assert!(!num.is_zero() && !den.is_zero(), "mark for {tok:#x} must be strictly positive");
            assert!(token_marks.contains_key(&tok), "TokenMarkRate conversion must succeed for {tok:#x}");
        }

        // Helper: value `amount_raw` of `tok` in WETH wei using exact rational `(num, den)`.
        let value_in_weth = |tok: Address, amount_raw: U256| -> U256 {
            let (n, d) = marks[&tok];
            let prod = U512::from(amount_raw) * U512::from(n);
            let q = prod / U512::from(d);
            let limbs = q.as_limbs();
            assert!(limbs[4..8].iter().all(|&l| l == 0), "quotient fits U256");
            U256::from_limbs([limbs[0], limbs[1], limbs[2], limbs[3]])
        };

        // 1. ZOMBIE rescued from 1e-12 direct lock -> liquid 2-hop ~0.997 WETH per 1000 ZOMBIE!
        let zombie_1000_weth = value_in_weth(zombie, U256::from(1_000u64) * e18);
        assert!(
            zombie_1000_weth > U256::from(990_000_000_000_000_000u128)
                && zombie_1000_weth < e18,
            "ZOMBIE must be rescued from 1e-12 zombie lock to ~0.997 WETH/1000, got {zombie_1000_weth}"
        );

        // 2. PHANTOM: BOTH 500x direct and 500x 2-hop phantom pools rejected; legitimate 0.98 WETH preserved!
        let phantom_1000_weth = value_in_weth(phantom, U256::from(1_000u64) * e18);
        assert_eq!(
            phantom_1000_weth,
            U256::from(980_000_000_000_000_000u128),
            "PHANTOM must reject 500x phantom overvaluation and preserve exact legitimate 0.98 WETH/1000"
        );

        // 3. PHANTOM_ONLY (1.26x > 1.25 cap, no legitimate fallback): MUST have NO mark!
        assert!(
            !marks.contains_key(&phantom_only),
            "PHANTOM_ONLY at 1.26x round-trip MUST be rejected by the 1.25 safety cap"
        );

        // 4. BOUNDARY_OK (exact 1.25 == 5/4): MUST be accepted!
        assert_eq!(
            value_in_weth(boundary_ok, U256::from(1_000u64) * e18),
            U256::from(1_250_000_000_000_000_000u128),
            "exact 1.25 boundary must pass <= 1.25 cap"
        );

        // 5. DEEP3 rescued via 3-hop path `DEEP3 -> ZOMBIE -> USDC -> WETH` (~0.987 WETH per 2000 DEEP3)!
        let deep3_2000_weth = value_in_weth(deep3, U256::from(2_000u64) * e18);
        assert!(
            deep3_2000_weth > U256::from(980_000_000_000_000_000u128)
                && deep3_2000_weth < e18,
            "DEEP3 must be rescued via 3-hop BF_MAX to ~0.987 WETH/2000, got {deep3_2000_weth}"
        );
    }
}
