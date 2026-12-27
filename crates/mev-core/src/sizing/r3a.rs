//! Unified Pure-Rust R3a Sizing Engine (`mev-core::sizing::r3a`).
//!
//! Shared across BlockScan, ALL 5 Swap Backrun modes (`StateStream`, `PublicMempool`,
//! `MevBlocker`, `Servo`, `MevShare`), and Claim:
//! - 6-point coarse WETH grid `[0.01, 0.06, 0.35, 2, 11, 64]` WETH + 4-point 1e12 fixed-point
//!   parabolic fine refinement + `> 64 WETH` whale extrapolation (`mev_contracts::build_whale_extrapolation_grid`);
//! - Conflict-aware fine selection (`mev_graph_enum::econ_rules::{resolve_r3a_fine_top_k,
//!   collect_cycle_conflict_resources}` — Top 3 + up to 3 conflict-disjoint partners for Rank #1 & #2);
//! - `mev_botvm::BackrunRouteCompiler` + `CycleTemplateCache` (25-thread Single-Flight, 6D invalidation);
//! - R-12 strict separation of `base_r2_overrides` (BatchProbe harness) vs `base_r3a_overrides`
//!   (real EOA zero-code on `owner` + real executor, ZERO harness leak);
//! - R-21 `< 1 ms` `cancel_flag` abort checked before template resolution, between every coarse/fine
//!   chunk, before whale extrapolation, and before settlement!
//!
//! Hard invariants:
//! - `#![forbid(unsafe_code)]`
//! - ZERO `napi`
//! - ZERO raw `SystemTime::now()` (all time via `RuntimeClock`)
//! - ZERO runtime `.unwrap()` / `.expect()`

#![forbid(unsafe_code)]

use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use alloy_primitives::{Address, Bytes, B256, U256, U512};
use mev_botvm::{
    canonical_cycle_route_key, patch_cycle_template_bytes, BackrunRouteCompiler,
    CachedCycleTemplate, ColdWaitOutcomeKind, CompileCycleTemplateInput, CycleTemplateKey,
};
use mev_contracts::{
    build_whale_extrapolation_grid, HotInternalAccountOverrideWire, OpportunitySource,
    RuntimeClock,
};
use mev_graph_enum::econ_rules::{
    collect_cycle_conflict_resources, resolve_r3a_fine_top_k, EdgeTopologyIndex,
    FlashloanBorrowUsage, PackCompatibilityLedger, PropAmmLegUsage,
};
use mev_revm::exec_facts::CanonicalStateDiff;
use mev_revm::revm_core::RevmCoreInner;
use mev_revm::revm_types::{
    WireBundleId, WireMdbxAccountOverride, WireMdbxR3aCycleBody, WireMdbxR3aCycleInput,
    WireMdbxR3aPrunedStage, WireMdbxR3aReq, WireMdbxR3aResp, WireMdbxR3aTrialOutcome,
    WireMdbxR3aTwoStageConfig, WireR3aAmount, WireR3aExplicitCall, WireTargetEnv,
};
use num_bigint::{BigInt, BigUint};

use crate::r2_overlay::{split_r2_and_r3a_overrides, SplitProbeOverrides};
use crate::ready::WETH_ADDRESS;
use crate::settlement::{
    assert_r3a_overrides_clean, bigint_to_u256_checked, u256_to_bigint, SettlementAndPacker,
    SettlementCandidateInput, SettlementExecutionContext, WaveDependencyVersions,
    WaveSettlementOutcome,
};
use crate::sizing::SizingCandidateResult;

/// Canonical 6-point coarse WETH sizing grid (`0.01, 0.06, 0.35, 2, 11, 64` WETH in wei).
pub const COARSE_WETH_AMOUNTS_WEI: [u128; 6] = [
    10_000_000_000_000_000,
    60_000_000_000_000_000,
    350_000_000_000_000_000,
    2_000_000_000_000_000_000,
    11_000_000_000_000_000_000,
    64_000_000_000_000_000_000,
];

/// Default parabolic fine-search probe count (matches Stage 0 `7C-v5`).
pub const DEFAULT_FINE_PROBE_COUNT: usize = 4;

/// Fixed-point denominator (`1e12`) used by 3-point & zero-anchored parabolic vertex estimation.
const R3A_PARABOLIC_SCALE: u64 = 1_000_000_000_000;

/// Phase tag for every simulated trial point.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SizingTrialPhase {
    Coarse,
    Fine,
    Whale,
    WhaleFine,
}

/// Configuration for [`SizingEngine`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SizingEngineConfig {
    pub weth_address: Address,
    pub min_net_profit_wei: U256,
    pub multi_cycle_packing_enabled: bool,
    pub requested_fine_top_k: Option<usize>,
    pub fine_probe_count: usize,
    /// Number of cycles dispatched per coarse REVM chunk so R-21 `cancel_flag` aborts in `< 1 ms`.
    pub coarse_chunk_size: usize,
    /// Number of cycles dispatched per fine REVM chunk so R-21 `cancel_flag` aborts in `< 1 ms`.
    pub fine_chunk_size: usize,
    pub default_gas_limit: u64,
    pub max_threads: Option<usize>,
    pub enable_whale_extrapolation: bool,
    /// Wait deadline budget for Single-Flight template compilation on cold cache misses.
    pub single_flight_wait_ms: u64,
}

impl Default for SizingEngineConfig {
    fn default() -> Self {
        Self {
            weth_address: WETH_ADDRESS,
            min_net_profit_wei: U256::from(1_000_000_000_000u64),
            multi_cycle_packing_enabled: true,
            requested_fine_top_k: None,
            fine_probe_count: DEFAULT_FINE_PROBE_COUNT,
            coarse_chunk_size: 4,
            fine_chunk_size: 2,
            default_gas_limit: 5_000_000,
            max_threads: None,
            enable_whale_extrapolation: true,
            single_flight_wait_ms: 25,
        }
    }
}

/// R-12 strict separation helper building verified clean `base_r3a_overrides` from shared +
/// `r2_only` account overrides (real EOA zero-code on `owner`, real executor bytecode, ZERO R2
/// BatchProbe / recorder harness leak!).
pub fn build_r3a_overrides_r12_clean(
    owner: Address,
    executor: Address,
    harness_addresses: &[Address],
    shared: &[HotInternalAccountOverrideWire],
    r2_only: &[HotInternalAccountOverrideWire],
) -> Result<SplitProbeOverrides, String> {
    let split = split_r2_and_r3a_overrides(owner, executor, harness_addresses, shared, r2_only);
    let non_owner_harnesses: Vec<Address> = harness_addresses
        .iter()
        .copied()
        .filter(|&a| a != owner && a != executor)
        .collect();
    assert_r3a_overrides_clean(&split.base_r3a_overrides, owner, &non_owner_harnesses)?;
    Ok(split)
}

/// Merges an untrusted external `CanonicalStateDiff` (e.g., PropAMM frame diff or victim post-tx
/// diff) into strictly R-12 clean `base_r3a_overrides` while protecting `owner`, `executor`, and
/// all R2 harness addresses from code injection or hijack!
pub fn merge_r3a_overrides_with_state_diff_r12(
    base_r3a_overrides: &[WireMdbxAccountOverride],
    state_diff: &CanonicalStateDiff,
    owner: Address,
    executor: Address,
    forbidden_harness_addresses: &[Address],
) -> Result<Vec<WireMdbxAccountOverride>, String> {
    assert_r3a_overrides_clean(base_r3a_overrides, owner, forbidden_harness_addresses)?;
    let mut out = base_r3a_overrides.to_vec();
    for (addr, acc_ov) in &state_diff.accounts {
        if *addr == owner || *addr == executor || forbidden_harness_addresses.contains(addr) {
            continue;
        }
        let mut storage: Vec<(U256, U256)> = acc_ov
            .slots
            .iter()
            .map(|(k, v)| (U256::from_be_bytes(k.0), U256::from_be_bytes(v.0)))
            .collect();
        storage.sort_by_key(|(k, _)| *k);
        if let Some(existing) = out.iter_mut().find(|o| o.address == *addr) {
            if let Some(bal) = acc_ov.balance {
                existing.balance = Some(bal);
            }
            if let Some(nonce) = acc_ov.nonce {
                existing.nonce = Some(nonce);
            }
            if let Some(ref code) = acc_ov.code {
                existing.inline_code = Some(code.clone());
                existing.code_bundle_id = None;
            }
            for (slot, val) in storage {
                if let Some(slot_entry) = existing.state_diff.iter_mut().find(|(k, _)| *k == slot) {
                    slot_entry.1 = val;
                } else {
                    existing.state_diff.push((slot, val));
                }
            }
        } else {
            out.push(WireMdbxAccountOverride {
                address: *addr,
                balance: acc_ov.balance,
                nonce: acc_ov.nonce,
                inline_code: acc_ov.code.clone(),
                code_bundle_id: None,
                state_clear: false,
                state_diff: storage,
            });
        }
    }
    assert_r3a_overrides_clean(&out, owner, forbidden_harness_addresses)?;
    Ok(out)
}

/// Source of executable template or explicit calls for a single cycle entering [`SizingEngine`].
#[derive(Debug, Clone)]
pub enum SizingCycleSource {
    /// Already compiled & validated parametric template (e.g. from `CycleTemplateCache`).
    CachedTemplate(Box<CachedCycleTemplate>),
    /// Compile lazily through `BackrunRouteCompiler` + 25-thread Single-Flight 6D
    /// `CycleTemplateCache`.
    CompileViaRouteCompiler {
        edge_ids: Vec<String>,
        funding_source: String,
        funding_id: Option<String>,
        action_adapter_id: String,
        profit_tail_edge_id: Option<String>,
        known_max_flash_amount: Option<U256>,
        known_max_flash_amount_weth: Option<U256>,
        amounts: Vec<U256>,
    },
    /// Explicit pre-built `(amount_in_raw, calldata)` trial calls (e.g. non-parametric or Claim).
    ExplicitCalls {
        edge_ids: Vec<String>,
        profit_token: Address,
        profit_to_weth_num: Option<BigUint>,
        profit_to_weth_den: Option<BigUint>,
        trials: Vec<(U256, Bytes)>,
    },
}

/// Single candidate cycle entering [`SizingEngine::size_cycles`].
#[derive(Debug, Clone)]
pub struct SizingCycleInput {
    pub cycle_index: u32,
    pub source: SizingCycleSource,
    /// Non-PropAMM write-conflict resource keys (`primary_pools ∪ extra_resource_pools`,
    /// strictly excluding read-only `edgeRec.resources`). When both `conflict_resources` and
    /// `prop_amm_legs` are empty and an `EdgeTopologyIndex` is provided on `SizingRequest`,
    /// populated automatically via `mev_graph_enum::econ_rules::collect_cycle_conflict_resources`.
    pub conflict_resources: Vec<String>,
    /// Directed PropAMM leg usages (`U2`: enables same-direction `<= 3` shared PropAMM packing
    /// and conflict-aware fine-search partner selection under mutually disjoint public pools).
    pub prop_amm_legs: Vec<PropAmmLegUsage>,
    pub dependencies: WaveDependencyVersions,
    pub pre_balance_slot: Option<U256>,
    pub gas_limit: Option<u64>,
    pub standalone_tx_gas_measured: bool,
    /// Optional explicit coarse grid overriding [`COARSE_WETH_AMOUNTS_WEI`].
    pub custom_coarse_amounts: Option<Vec<U256>>,
    pub per_cycle_overrides: Vec<WireMdbxAccountOverride>,
}

/// Unified R3a sizing request shared by BlockScan, ALL 5 Swap Backrun modes, and Claim.
#[derive(Debug, Clone)]
pub struct SizingRequest {
    pub source: OpportunitySource,
    pub chain_id: u64,
    pub parent_hash: B256,
    pub compiler_authority_epoch: u64,
    pub target_env: WireTargetEnv,
    pub blob_base_fee: Option<u128>,
    pub executor_address: Address,
    pub owner_address: Address,
    pub base_r3a_overrides: Vec<WireMdbxAccountOverride>,
    pub forbidden_r2_harness_addresses: Vec<Address>,
    pub required_code_bundle_ids: Vec<WireBundleId>,
    pub cycles: Vec<SizingCycleInput>,
    pub deadline_ms: u64,
    pub cancel_flag: Arc<AtomicBool>,
}

impl SizingRequest {
    #[inline]
    pub fn is_cancelled_or_expired(&self, clock: &dyn RuntimeClock) -> bool {
        if self.cancel_flag.load(Ordering::Acquire) {
            return true;
        }
        self.deadline_ms > 0 && clock.now_unix_ms() >= self.deadline_ms
    }

    #[inline]
    fn remaining_budget_ms(&self, clock: &dyn RuntimeClock) -> Option<u64> {
        if self.deadline_ms == 0 {
            return None;
        }
        let now = clock.now_unix_ms();
        Some(self.deadline_ms.saturating_sub(now).max(1))
    }
}

/// Detailed record of a single simulated amount point.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SizingTrialRecord {
    pub amount_in_raw: U256,
    pub phase: SizingTrialPhase,
    pub ok: bool,
    pub status: bool,
    pub timed_out: bool,
    pub not_run: bool,
    pub gross_profit_negative: bool,
    pub gross_profit_abs: U256,
    pub gas_used: u64,
    pub pre_refund_inner_gas_used: Option<u64>,
    pub pre_balance: U256,
    pub post_balance: U256,
    pub evm_error: Option<String>,
}

/// Complete sizing output for a single cycle.
#[derive(Debug, Clone)]
pub struct SizedCycleReport {
    pub cycle_index: u32,
    pub edge_ids: Vec<String>,
    pub profit_token: Address,
    pub optimal_amount_in_raw: U256,
    pub gross_profit_raw: U256,
    pub gross_profit_weth: U256,
    pub gas_used: u64,
    pub pre_balance: U256,
    pub post_balance: U256,
    pub execute_calldata_hex: Option<String>,
    pub conflict_resources: Vec<String>,
    pub fine_selected: bool,
    pub x_vertex: Option<U256>,
    pub fine_probes: Vec<U256>,
    pub whale_triggered: bool,
    pub whale_eff_cap: Option<U256>,
    pub whale_probes: Vec<U256>,
    pub pruned_stage: Option<WireMdbxR3aPrunedStage>,
    pub trials: Vec<SizingTrialRecord>,
    pub candidate_result: Option<SizingCandidateResult>,
    pub settlement_input: Option<SettlementCandidateInput>,
}

/// Aggregate result returned by [`SizingEngine::size_cycles`].
#[derive(Debug, Clone)]
pub struct SizingOutcome {
    pub source: OpportunitySource,
    pub cancelled: bool,
    pub stale_tip: bool,
    pub elapsed_ms: u64,
    pub coarse_chunks_run: usize,
    pub fine_chunks_run: usize,
    pub whale_cycles_run: usize,
    pub template_cache_hits: usize,
    pub template_cache_misses: usize,
    pub fine_top_k_resolved: usize,
    pub selected_fine_cycle_indices: Vec<u32>,
    pub cycles: Vec<SizedCycleReport>,
    pub best_candidates: Vec<SizingCandidateResult>,
    pub settlement_inputs: Vec<SettlementCandidateInput>,
}

/// Combined outcome of [`SizingEngine::size_and_settle`].
#[derive(Debug, Clone)]
pub struct SizeAndSettleOutcome {
    pub sizing: SizingOutcome,
    pub settlement: Option<WaveSettlementOutcome>,
}

// ============================================================================
// Exact Fixed-Point U512 Parabolic Vertex & 4-Point Guided Probe Selector
// ============================================================================

#[inline]
fn u512_to_u256(v: U512) -> Option<U256> {
    let limbs = v.as_limbs();
    if limbs[4] != 0 || limbs[5] != 0 || limbs[6] != 0 || limbs[7] != 0 {
        None
    } else {
        Some(U256::from_limbs([limbs[0], limbs[1], limbs[2], limbs[3]]))
    }
}

#[inline]
fn mul_floor_div_u256(a: U256, num: U256, den: U256) -> Option<U256> {
    if den.is_zero() {
        return None;
    }
    u512_to_u256((U512::from(a) * U512::from(num)) / U512::from(den))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct SignedU256 {
    negative: bool,
    abs: U256,
}

impl SignedU256 {
    fn diff(pos: U256, sub: U256) -> Self {
        if pos >= sub {
            Self {
                negative: false,
                abs: pos - sub,
            }
        } else {
            Self {
                negative: true,
                abs: sub - pos,
            }
        }
    }
}

impl Ord for SignedU256 {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        match (self.negative, other.negative) {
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

/// Exact 1e12 fixed-point concave parabolic vertex + interior peak profit estimator
/// matching `mev-revm` and Stage 0 `7C-v5` bit-for-bit.
pub fn estimate_parabolic_vertex_and_peak_u256(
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

/// Signed zero-anchored parabola when 1 positive coarse point is followed by a clean non-positive point.
pub fn estimate_signed_zero_anchored_peak_u256(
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

/// Parabolic-guided + parallel-section 4-point fine-probe selector (exact match to `mev-revm`
/// and Stage 0 `7C-v5`).
pub fn select_parabolic_guided_probes_u256(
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
        .or_else(|| {
            estimate_parabolic_vertex_and_peak_u256(positives, cur_lo, cur_hi, cur_best)
                .map(|(v, _)| v)
        });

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
            try_add(
                cur_lo.saturating_add(left_span / U256::from(2u64)),
                &mut chosen,
            );
        }
    } else if cur_lo < cur_best && cur_best < cur_hi && wide_right && fine_count >= 4 {
        let hi_is_positive = positives.iter().any(|(a, _)| *a == cur_hi);
        if positives.len() == 1 && !hi_is_positive {
            let left_span = cur_best - cur_lo;
            let right_span = cur_hi - cur_best;
            try_add(
                cur_lo.saturating_add(left_span / U256::from(2u64)),
                &mut chosen,
            );
            try_add(
                cur_best.saturating_add(right_span / U256::from(8u64)),
                &mut chosen,
            );
            try_add(
                cur_best.saturating_add(right_span / U256::from(4u64)),
                &mut chosen,
            );
            if let Some(s7) = mul_floor_div_u256(right_span, U256::from(7u64), U256::from(16u64)) {
                try_add(cur_best.saturating_add(s7), &mut chosen);
            }
        }
    }

    if chosen.len() < fine_count {
        if cur_lo < cur_best && cur_best < cur_hi && fine_count >= 4 {
            let left_span = cur_best - cur_lo;
            try_add(
                cur_lo.saturating_add(left_span / U256::from(3u64)),
                &mut chosen,
            );
            if let Some(l2) = mul_floor_div_u256(left_span, U256::from(2u64), U256::from(3u64)) {
                try_add(cur_lo.saturating_add(l2), &mut chosen);
            }
            let right_span = cur_hi - cur_best;
            if wide_right {
                try_add(
                    cur_best.saturating_add(right_span / U256::from(6u64)),
                    &mut chosen,
                );
                try_add(
                    cur_best.saturating_add(right_span / U256::from(2u64)),
                    &mut chosen,
                );
            } else {
                try_add(
                    cur_best.saturating_add(right_span / U256::from(3u64)),
                    &mut chosen,
                );
                if let Some(r2) = mul_floor_div_u256(right_span, U256::from(2u64), U256::from(3u64))
                {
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

// ============================================================================
// Conflict-Aware Fine-Search Selection (Top 3 + up to 3 Disjoint Partners)
// ============================================================================

/// Candidate descriptor entering conflict-aware fine selection.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FineSelectionCandidate {
    pub index: usize,
    pub conflict_resources: Vec<String>,
    pub prop_amm_legs: Vec<PropAmmLegUsage>,
}

/// Lossless conflict-aware fine-search selector (`0x16` multi-cycle pack preserving, U2-aware):
/// - Resolves `fine_top_k` via `mev_graph_enum::econ_rules::resolve_r3a_fine_top_k`;
/// - When `fine_top_k <= 3` or no candidate carries conflict/PropAMM metadata, selects `..fine_top_k`;
/// - Otherwise ALWAYS selects overall Top 3 candidates (`rank < 3`), PLUS greedily selects up to
///   3 pack-compatible partners for Rank #1 (and up to 3 for Rank #2 if its conflict/PropAMM
///   signature differs from Rank #1) within `rank < fine_top_k` using [`PackCompatibilityLedger`]
///   (mutually disjoint public pools + up to `MAX_SHARED_PROP_AMM_PACK = 3` same-direction PropAMM)!
pub fn select_conflict_aware_fine_candidates(
    sorted_candidates: &[FineSelectionCandidate],
    multi_cycle_packing_enabled: bool,
    requested_fine_top_k: Option<usize>,
) -> (usize, Vec<usize>) {
    let fine_top_k = resolve_r3a_fine_top_k(multi_cycle_packing_enabled, requested_fine_top_k);
    if fine_top_k == 0 || sorted_candidates.is_empty() {
        return (fine_top_k, Vec::new());
    }
    let pool_cap = fine_top_k.min(sorted_candidates.len());
    let top_slice = &sorted_candidates[..pool_cap];
    let has_conflict_meta = top_slice
        .iter()
        .any(|c| !c.conflict_resources.is_empty() || !c.prop_amm_legs.is_empty());
    if fine_top_k <= 3 || !has_conflict_meta {
        return (fine_top_k, top_slice.iter().map(|c| c.index).collect());
    }

    let mut selected = Vec::with_capacity(top_slice.len().min(9));
    let mut selected_set = HashSet::with_capacity(top_slice.len().min(9));
    let mut push_unique = |idx: usize| {
        if selected_set.insert(idx) {
            selected.push(idx);
        }
    };

    for cand in top_slice.iter().take(3) {
        push_unique(cand.index);
    }

    let mut add_pack_partners = |anchor_pos: usize| {
        let mut ledger = PackCompatibilityLedger::new();
        let anchor = &top_slice[anchor_pos];
        if !ledger.try_admit(&anchor.conflict_resources, &anchor.prop_amm_legs, None) {
            return;
        }
        let mut partners_added = 0usize;
        for (pos, cand) in top_slice.iter().enumerate() {
            if pos == anchor_pos {
                continue;
            }
            if !ledger.try_admit(&cand.conflict_resources, &cand.prop_amm_legs, None) {
                continue;
            }
            push_unique(cand.index);
            partners_added += 1;
            if partners_added >= 3 {
                break;
            }
        }
    };

    add_pack_partners(0);
    if top_slice.len() >= 2 {
        let r1_set: HashSet<&str> = top_slice[0]
            .conflict_resources
            .iter()
            .map(String::as_str)
            .collect();
        let r2_set: HashSet<&str> = top_slice[1]
            .conflict_resources
            .iter()
            .map(String::as_str)
            .collect();
        if r1_set != r2_set || top_slice[0].prop_amm_legs != top_slice[1].prop_amm_legs {
            add_pack_partners(1);
        }
    }

    (fine_top_k, selected)
}

/// Builds the sorted positive coarse trial grid for a cycle, capped to `max_amount_in` and `u128::MAX`
/// when 16-byte patch offsets are present.
pub fn build_coarse_amounts_for_cycle(
    is_weth: bool,
    max_amount_in: Option<U256>,
    has_16b_offsets: bool,
    custom_coarse_amounts: Option<&[U256]>,
) -> Vec<U256> {
    let mut cap = max_amount_in.filter(|m| !m.is_zero()).unwrap_or(U256::MAX);
    if has_16b_offsets {
        cap = cap.min(U256::from(u128::MAX));
    }
    let raw: Vec<U256> = if let Some(custom) = custom_coarse_amounts {
        custom.to_vec()
    } else if is_weth {
        COARSE_WETH_AMOUNTS_WEI.iter().map(|&v| U256::from(v)).collect()
    } else if cap < U256::MAX && cap >= U256::from(64u64) {
        vec![
            (cap / U256::from(6400u64)).max(U256::from(1u64)),
            (cap / U256::from(1000u64)).max(U256::from(1u64)),
            (cap / U256::from(180u64)).max(U256::from(1u64)),
            (cap / U256::from(32u64)).max(U256::from(1u64)),
            (cap / U256::from(6u64)).max(U256::from(1u64)),
            cap,
        ]
    } else {
        COARSE_WETH_AMOUNTS_WEI.iter().map(|&v| U256::from(v)).collect()
    };

    let mut set = BTreeSet::new();
    for amt in raw {
        if !amt.is_zero() && amt <= cap {
            set.insert(amt);
        }
    }
    if set.is_empty() && !cap.is_zero() && cap < U256::MAX {
        set.insert(cap);
    }
    set.into_iter().collect()
}

// ============================================================================
// Internal Prepared Cycle Representation & Helpers
// ============================================================================

fn format_funding_provider_key(funding_source: &str, funding_id: Option<&str>) -> Option<String> {
    let src = funding_source.trim();
    if src.is_empty() {
        return None;
    }
    match funding_id.map(str::trim).filter(|s| !s.is_empty()) {
        Some(id) => Some(format!(
            "{}:{}",
            src.to_ascii_lowercase(),
            id.to_ascii_lowercase()
        )),
        None => Some(src.to_ascii_lowercase()),
    }
}

struct PreparedSizingCycle {
    cycle_index: u32,
    edge_ids: Vec<String>,
    profit_token: Address,
    profit_to_weth_num: Option<BigUint>,
    profit_to_weth_den: Option<BigUint>,
    conflict_resources: Vec<String>,
    prop_amm_legs: Vec<PropAmmLegUsage>,
    flashloan_provider_key: Option<String>,
    flash_token: Address,
    max_flash_amount: Option<U256>,
    dependencies: WaveDependencyVersions,
    pre_balance_slot: Option<U256>,
    gas_limit: u64,
    standalone_tx_gas_measured: bool,
    per_cycle_overrides: Vec<WireMdbxAccountOverride>,
    template: Option<PreparedTemplateBody>,
    explicit_trials: Option<Vec<(U256, Bytes)>>,
    coarse_amounts: Vec<U256>,
    max_amount_in: Option<U256>,
}

struct PreparedTemplateBody {
    template_bytes: Vec<u8>,
    p16: Vec<u32>,
    p32: Vec<u32>,
    min32: Vec<u32>,
}

impl PreparedTemplateBody {
    fn patch_hex(&self, amount_in: U256) -> Option<String> {
        let p16: Vec<usize> = self.p16.iter().map(|&x| x as usize).collect();
        let p32: Vec<usize> = self.p32.iter().map(|&x| x as usize).collect();
        let m32: Vec<usize> = self.min32.iter().map(|&x| x as usize).collect();
        let bytes = patch_cycle_template_bytes(&self.template_bytes, amount_in, &p16, &p32, &m32, None)?;
        Some(format!("0x{}", hex::encode(&bytes)))
    }
}

fn convert_trial_outcome(
    out: &WireMdbxR3aTrialOutcome,
    phase: SizingTrialPhase,
) -> SizingTrialRecord {
    let amount_in_raw = match &out.amount {
        WireR3aAmount::U256(a) => *a,
        WireR3aAmount::Text(s) => s
            .strip_prefix("0x")
            .and_then(|h| U256::from_str_radix(h, 16).ok())
            .or_else(|| U256::from_str_radix(s, 10).ok())
            .unwrap_or(U256::ZERO),
    };
    let (
        status,
        gross_profit_negative,
        gross_profit_abs,
        gas_used,
        pre_refund_inner_gas_used,
        pre_balance,
        post_balance,
    ) = match out.exec.as_ref() {
        Some(ex) => (
            ex.status_ok,
            ex.gross_profit_negative,
            ex.gross_profit_abs,
            ex.gas_used,
            ex.pre_refund_inner_gas_used,
            ex.pre_balance,
            ex.post_balance,
        ),
        None => (false, false, U256::ZERO, 0, None, U256::ZERO, U256::ZERO),
    };
    SizingTrialRecord {
        amount_in_raw,
        phase,
        ok: out.ok,
        status,
        timed_out: out.timed_out,
        not_run: out.not_run,
        gross_profit_negative,
        gross_profit_abs,
        gas_used,
        pre_refund_inner_gas_used,
        pre_balance,
        post_balance,
        evm_error: out.evm_error.clone(),
    }
}

fn is_positive_trial(t: &SizingTrialRecord) -> bool {
    t.ok && t.status && !t.timed_out && !t.not_run && !t.gross_profit_negative && !t.gross_profit_abs.is_zero()
}

fn is_clean_non_positive_trial(t: &SizingTrialRecord) -> bool {
    t.ok && t.status && !t.timed_out && !t.not_run && (t.gross_profit_negative || t.gross_profit_abs.is_zero())
}

fn value_profit_in_weth(
    profit_token: Address,
    weth_address: Address,
    raw_profit: U256,
    num: Option<&BigUint>,
    den: Option<&BigUint>,
) -> U256 {
    if raw_profit.is_zero() {
        return U256::ZERO;
    }
    if profit_token == weth_address {
        return raw_profit;
    }
    let (Some(n), Some(d)) = (num, den) else {
        return U256::ZERO;
    };
    if d == &BigUint::from(0u8) {
        return U256::ZERO;
    }
    let raw_bi = u256_to_bigint(raw_profit);
    let valued = (raw_bi * BigInt::from(n.clone())) / BigInt::from(d.clone());
    bigint_to_u256_checked(&valued).unwrap_or(U256::ZERO)
}

fn compute_conservative_gas_floor_wei(
    trials: &[SizingTrialRecord],
    best_idx: usize,
    best_gas_used: u64,
    basefee: u64,
    min_net_profit_wei: U256,
) -> U256 {
    let mut min_gas = best_gas_used;
    for (idx, tr) in trials.iter().enumerate() {
        if idx <= best_idx && is_positive_trial(tr) && tr.gas_used > 0 && tr.gas_used < min_gas {
            min_gas = tr.gas_used;
        }
    }
    let gas_cost = U256::from(min_gas).saturating_mul(U256::from(basefee));
    gas_cost.saturating_add(min_net_profit_wei)
}

fn compute_concave_upper_bound(trials: &[SizingTrialRecord], best_idx: usize) -> Option<U256> {
    if best_idx >= trials.len() || !is_positive_trial(&trials[best_idx]) {
        return None;
    }
    let x_b = trials[best_idx].amount_in_raw;
    let y_b = trials[best_idx].gross_profit_abs;
    if x_b.is_zero() || y_b.is_zero() {
        return None;
    }
    let x_hi = if best_idx + 1 < trials.len() && !trials[best_idx + 1].not_run {
        trials[best_idx + 1].amount_in_raw
    } else {
        x_b
    };
    if x_hi <= x_b {
        return Some(y_b);
    }
    if best_idx > 0 && is_positive_trial(&trials[best_idx - 1]) {
        let x_l = trials[best_idx - 1].amount_in_raw;
        let y_l = trials[best_idx - 1].gross_profit_abs;
        if x_b > x_l && y_b > y_l {
            let slope_num = U512::from(y_b - y_l) * U512::from(x_hi - x_b);
            let slope_den = U512::from(x_b - x_l);
            if let Some(extra) = u512_to_u256(slope_num / slope_den) {
                return Some(y_b.saturating_add(extra));
            }
        }
    }
    u512_to_u256((U512::from(y_b) * U512::from(x_hi)) / U512::from(x_b)).or(Some(y_b))
}

struct FineBracketPlan {
    cur_lo: U256,
    cur_hi: U256,
    cur_best: U256,
    evaluated: HashSet<U256>,
    positives: Vec<(U256, U256)>,
    vertex_and_peak: Option<(U256, U256)>,
}

fn build_fine_bracket_plan(trials: &[SizingTrialRecord]) -> Option<FineBracketPlan> {
    let mut best_idx = None;
    let mut best_gross = U256::ZERO;
    for (idx, tr) in trials.iter().enumerate() {
        if is_positive_trial(tr) && tr.gross_profit_abs > best_gross {
            best_gross = tr.gross_profit_abs;
            best_idx = Some(idx);
        }
    }
    let best_idx = best_idx?;
    let cur_best = trials[best_idx].amount_in_raw;
    let cur_lo = if best_idx > 0 {
        trials[best_idx - 1].amount_in_raw
    } else {
        U256::ZERO
    };
    let cur_hi = if best_idx + 1 < trials.len() {
        trials[best_idx + 1].amount_in_raw
    } else {
        cur_best
    };
    if cur_hi <= cur_lo.saturating_add(U256::from(1u64)) {
        return None;
    }

    let mut evaluated = HashSet::new();
    let mut by_amt: BTreeMap<U256, U256> = BTreeMap::new();
    for tr in trials {
        if !tr.not_run {
            evaluated.insert(tr.amount_in_raw);
        }
        if is_positive_trial(tr) {
            by_amt
                .entry(tr.amount_in_raw)
                .and_modify(|prev| {
                    if tr.gross_profit_abs > *prev {
                        *prev = tr.gross_profit_abs;
                    }
                })
                .or_insert(tr.gross_profit_abs);
        }
    }
    let positives: Vec<(U256, U256)> = by_amt.into_iter().collect();
    let mut vertex_and_peak =
        estimate_parabolic_vertex_and_peak_u256(&positives, cur_lo, cur_hi, cur_best);
    if vertex_and_peak.is_none()
        && positives.len() == 1
        && best_idx + 1 < trials.len()
        && is_clean_non_positive_trial(&trials[best_idx + 1])
    {
        let neg_abs = if trials[best_idx + 1].gross_profit_negative {
            trials[best_idx + 1].gross_profit_abs
        } else {
            U256::ZERO
        };
        vertex_and_peak = estimate_signed_zero_anchored_peak_u256(
            cur_best,
            best_gross,
            trials[best_idx + 1].amount_in_raw,
            neg_abs,
            cur_lo,
            cur_hi,
        );
    }

    Some(FineBracketPlan {
        cur_lo,
        cur_hi,
        cur_best,
        evaluated,
        positives,
        vertex_and_peak,
    })
}

#[inline]
fn is_r3a_revm_infra_reason(reason: &str) -> bool {
    let lower = reason.to_ascii_lowercase();
    lower.contains("mdbx")
        || lower.contains("thread_policy")
        || lower.contains("mdbxthreadpolicy")
        || lower.contains("strictpoolonly")
        || lower.contains("infra_error")
        || lower.contains("state_db")
        || lower.contains("read_txn")
        || lower.contains("state unavailable")
}

/// P0-02 fail-closed classifier ensuring `ok == false`, `MdbxThreadPolicy`, `mdbx_read_txn_error`,
/// and `infra_error` NEVER silently degrade into "no profitable candidate" (distinct from
/// `stale_tip` and ordinary EVM reverts).
fn classify_r3a_resp_infra_error(stage: &str, resp: &WireMdbxR3aResp) -> Result<(), String> {
    if resp.stale_tip {
        return Ok(());
    }
    if !resp.ok {
        let detail = resp
            .fallback_reason
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("revm_r3a_not_ok");
        return Err(format!("revm_infra_error:{stage}:{detail}"));
    }
    for cyc in &resp.cycles {
        for tr in &cyc.trials {
            if !tr.ok {
                if let Some(ref err) = tr.evm_error {
                    if is_r3a_revm_infra_reason(err) {
                        return Err(format!("revm_infra_error:{stage}:{err}"));
                    }
                }
            }
        }
    }
    Ok(())
}

/// Unified Pure-Rust R3a `SizingEngine` shared across BlockScan, ALL 5 Swap Backrun modes, and Claim.
pub struct SizingEngine {
    config: SizingEngineConfig,
    revm_core: Arc<RevmCoreInner>,
    route_compiler: Option<Arc<BackrunRouteCompiler>>,
    settlement_packer: SettlementAndPacker,
}

impl SizingEngine {
    pub fn new(
        config: SizingEngineConfig,
        revm_core: Arc<RevmCoreInner>,
        route_compiler: Option<Arc<BackrunRouteCompiler>>,
        settlement_packer: SettlementAndPacker,
    ) -> Self {
        Self {
            config,
            revm_core,
            route_compiler,
            settlement_packer,
        }
    }

    pub fn config(&self) -> &SizingEngineConfig {
        &self.config
    }

    pub fn revm_core(&self) -> &Arc<RevmCoreInner> {
        &self.revm_core
    }

    pub fn route_compiler(&self) -> Option<&Arc<BackrunRouteCompiler>> {
        self.route_compiler.as_ref()
    }

    pub fn settlement_packer(&self) -> &SettlementAndPacker {
        &self.settlement_packer
    }

    /// Single R3a REVM execution dispatch boundary (`P0-02` + `P1-01`):
    /// - Checks `cancel_flag` immediately before AND after REVM dispatch;
    /// - Clean integration hook for `revm_core.run_r3a_sizing_inproc_with_cancel(wire_req, Some(cancel_flag))`
    ///   once `wt/a2-mdbx-r1` merges;
    /// - Fails closed with `Err("revm_infra_error:...")` on ANY non-stale-tip `ok == false` /
    ///   MDBX / `MdbxThreadPolicy` / infra error (NEVER silently degrades to empty candidates!).
    fn dispatch_r3a_wire_req(
        &self,
        stage: &str,
        wire_req: &WireMdbxR3aReq,
        cancel_flag: &AtomicBool,
    ) -> Result<Option<WireMdbxR3aResp>, String> {
        if cancel_flag.load(Ordering::Acquire) {
            return Ok(None);
        }
        // P1-01: Pass cooperative `cancel_flag` directly into in-process REVM R3a sizing so
        // mid-batch preemption aborts inside the REVM loop instead of waiting for the full batch!
        let resp = self
            .revm_core
            .run_r3a_sizing_inproc_with_cancel(wire_req, Some(cancel_flag))
            .map_err(|e| format!("revm_infra_error:{stage}:{e}"))?;
        if resp.cancelled
            || cancel_flag.load(Ordering::Acquire)
            || resp
                .fallback_reason
                .as_deref()
                .is_some_and(|r| r.contains("cancel"))
        {
            return Ok(None);
        }
        if !resp.stale_tip {
            classify_r3a_resp_infra_error(stage, &resp)?;
        }
        Ok(Some(resp))
    }

    /// Runs the full R3a sizing pipeline:
    /// 1. R-12 override verification + R-21 pre-flight cancel check;
    /// 2. Template resolution via `BackrunRouteCompiler` + `CycleTemplateCache` (25-thread Single-Flight, 6D);
    /// 3. Stage 1: chunked 6-point coarse grid with revert-cliff stop & concave EV gate (cancel-checked per chunk);
    /// 4. Stage 2: conflict-aware fine selection (`resolve_r3a_fine_top_k` + Top 3 + disjoint partners) +
    ///    chunked 4-point parabolic fine refinement (cancel-checked per chunk);
    /// 5. Stage 3: `> 64 WETH` whale extrapolation (`mev_contracts::build_whale_extrapolation_grid`) +
    ///    whale parabolic refinement (cancel-checked per cycle).
    pub fn size_cycles(
        &self,
        req: &SizingRequest,
        topology_index: Option<&EdgeTopologyIndex>,
        clock: &dyn RuntimeClock,
    ) -> Result<SizingOutcome, String> {
        let started_ms = clock.now_unix_ms();
        let fine_top_k_resolved = resolve_r3a_fine_top_k(
            self.config.multi_cycle_packing_enabled,
            self.config.requested_fine_top_k,
        );

        let make_cancelled = |coarse_chunks_run,
                              fine_chunks_run,
                              whale_cycles_run,
                              template_cache_hits,
                              template_cache_misses| SizingOutcome {
            source: req.source,
            cancelled: true,
            stale_tip: false,
            elapsed_ms: clock.now_unix_ms().saturating_sub(started_ms),
            coarse_chunks_run,
            fine_chunks_run,
            whale_cycles_run,
            template_cache_hits,
            template_cache_misses,
            fine_top_k_resolved,
            selected_fine_cycle_indices: Vec::new(),
            cycles: Vec::new(),
            best_candidates: Vec::new(),
            settlement_inputs: Vec::new(),
        };

        // R-21 immediate pre-flight cancel check (< 1 ms)
        if req.is_cancelled_or_expired(clock) {
            return Ok(make_cancelled(0, 0, 0, 0, 0));
        }

        // R-12 strict separation check — fail closed if ANY R2 harness leaked into R3a!
        assert_r3a_overrides_clean(
            &req.base_r3a_overrides,
            req.owner_address,
            &req.forbidden_r2_harness_addresses,
        )?;
        for cyc in &req.cycles {
            assert_r3a_overrides_clean(
                &cyc.per_cycle_overrides,
                req.owner_address,
                &req.forbidden_r2_harness_addresses,
            )?;
        }

        // Phase 0: Resolve cycle templates (via BackrunRouteCompiler + Single-Flight 6D CycleTemplateCache).
        let mut prepared: Vec<PreparedSizingCycle> = Vec::with_capacity(req.cycles.len());
        let mut template_cache_hits = 0usize;
        let mut template_cache_misses = 0usize;

        for cyc in &req.cycles {
            if req.is_cancelled_or_expired(clock) {
                return Ok(make_cancelled(
                    0,
                    0,
                    0,
                    template_cache_hits,
                    template_cache_misses,
                ));
            }
            let mut conflict_resources = cyc.conflict_resources.clone();
            let prop_amm_legs = cyc.prop_amm_legs.clone();
            match &cyc.source {
                SizingCycleSource::CachedTemplate(tpl) => {
                    template_cache_hits += 1;
                    if conflict_resources.is_empty() && prop_amm_legs.is_empty() {
                        if let Some(idx) = topology_index {
                            let mut all_edges = tpl.rotated_edge_ids.clone();
                            if let Some(ref tail) = tpl.tail_conversion_edge_id {
                                all_edges.push(tail.clone());
                            }
                            let (p, e) = collect_cycle_conflict_resources(&all_edges, idx);
                            conflict_resources = p.into_iter().chain(e).collect();
                        }
                    }
                    let is_weth = tpl.profit_token == self.config.weth_address;
                    let coarse = build_coarse_amounts_for_cycle(
                        is_weth,
                        Some(tpl.max_amount_in),
                        !tpl.amount_offsets_16.is_empty(),
                        cyc.custom_coarse_amounts.as_deref(),
                    );
                    prepared.push(PreparedSizingCycle {
                        cycle_index: cyc.cycle_index,
                        edge_ids: tpl.rotated_edge_ids.clone(),
                        profit_token: tpl.profit_token,
                        profit_to_weth_num: tpl.profit_to_weth_num.clone(),
                        profit_to_weth_den: tpl.profit_to_weth_den.clone(),
                        conflict_resources,
                        prop_amm_legs,
                        flashloan_provider_key: format_funding_provider_key(
                            &tpl.key.funding_source,
                            tpl.key.funding_id.as_deref(),
                        ),
                        flash_token: tpl.flash_token,
                        max_flash_amount: (!tpl.max_flash_amount.is_zero())
                            .then_some(tpl.max_flash_amount),
                        dependencies: cyc.dependencies.clone(),
                        pre_balance_slot: cyc.pre_balance_slot.or(tpl.pre_balance_slot),
                        gas_limit: cyc.gas_limit.unwrap_or(self.config.default_gas_limit),
                        standalone_tx_gas_measured: cyc.standalone_tx_gas_measured,
                        per_cycle_overrides: cyc.per_cycle_overrides.clone(),
                        template: Some(PreparedTemplateBody {
                            template_bytes: tpl.template_bytes.clone(),
                            p16: tpl.amount_offsets_16.clone(),
                            p32: tpl.amount_offsets_32.clone(),
                            min32: tpl.min_return_offsets_32.clone(),
                        }),
                        explicit_trials: None,
                        coarse_amounts: coarse,
                        max_amount_in: Some(tpl.max_amount_in),
                    });
                }
                SizingCycleSource::CompileViaRouteCompiler {
                    edge_ids,
                    funding_source,
                    funding_id,
                    action_adapter_id,
                    profit_tail_edge_id,
                    known_max_flash_amount,
                    known_max_flash_amount_weth,
                    amounts,
                } => {
                    let Some(compiler) = self.route_compiler.as_ref() else {
                        continue;
                    };
                    let leg_versions_map = compiler.get_active_leg_versions();
                    let leg_versions: Vec<String> = edge_ids
                        .iter()
                        .map(|eid| {
                            let ver = leg_versions_map
                                .get(eid)
                                .map(String::as_str)
                                .unwrap_or("v0");
                            format!("{eid}:{ver}")
                        })
                        .collect();
                    let key = CycleTemplateKey {
                        funding_source: funding_source.clone(),
                        funding_id: funding_id.clone(),
                        action_adapter_id: action_adapter_id.clone(),
                        execution_adapter: compiler.execution_adapter_tag(),
                        route_key: canonical_cycle_route_key(edge_ids),
                        leg_versions,
                        block_identity: format!("{:#x}", req.parent_hash),
                        max_amount_in_dec: known_max_flash_amount
                            .unwrap_or(U256::from(u128::MAX))
                            .to_string(),
                        compiler_authority_epoch: req.compiler_authority_epoch,
                    };
                    let compile_input = CompileCycleTemplateInput {
                        edge_ids: edge_ids.clone(),
                        source_block_hash: format!("{:#x}", req.parent_hash),
                        compiler_authority_epoch: req.compiler_authority_epoch,
                        already_rotated: Some(false),
                        known_max_flash_amount: known_max_flash_amount.map(u256_to_bigint),
                        known_max_flash_amount_weth: known_max_flash_amount_weth
                            .map(u256_to_bigint),
                        probe_amount_in: None,
                        probe_amount_in_weth: None,
                        amounts: amounts.iter().copied().map(u256_to_bigint).collect(),
                        profit_tail_edge_id: profit_tail_edge_id.clone(),
                    };
                    let wait_deadline = if self.config.single_flight_wait_ms > 0 {
                        Some(clock.now_unix_ms().saturating_add(self.config.single_flight_wait_ms))
                    } else {
                        None
                    };
                    let resolved = match compiler.compile_or_get_cached_template(
                        key,
                        &compile_input,
                        clock,
                        wait_deadline,
                    ) {
                        Ok(out) => match out.kind {
                            ColdWaitOutcomeKind::Hit | ColdWaitOutcomeKind::CoalescedPeer => {
                                template_cache_hits += 1;
                                out.template
                            }
                            ColdWaitOutcomeKind::CompiledLeader => {
                                template_cache_misses += 1;
                                out.template
                            }
                            ColdWaitOutcomeKind::NotCacheable | ColdWaitOutcomeKind::Expired => {
                                template_cache_misses += 1;
                                None
                            }
                        },
                        Err(_) => {
                            template_cache_misses += 1;
                            None
                        }
                    };
                    let Some(tpl) = resolved else {
                        continue;
                    };
                    if conflict_resources.is_empty() && prop_amm_legs.is_empty() {
                        if let Some(idx) = topology_index {
                            let mut all_edges = tpl.rotated_edge_ids.clone();
                            if let Some(ref tail) = tpl.tail_conversion_edge_id {
                                all_edges.push(tail.clone());
                            }
                            let (p, e) = collect_cycle_conflict_resources(&all_edges, idx);
                            conflict_resources = p.into_iter().chain(e).collect();
                        }
                    }
                    let is_weth = tpl.profit_token == self.config.weth_address;
                    let coarse = build_coarse_amounts_for_cycle(
                        is_weth,
                        Some(tpl.max_amount_in),
                        !tpl.amount_offsets_16.is_empty(),
                        cyc.custom_coarse_amounts.as_deref(),
                    );
                    prepared.push(PreparedSizingCycle {
                        cycle_index: cyc.cycle_index,
                        edge_ids: tpl.rotated_edge_ids.clone(),
                        profit_token: tpl.profit_token,
                        profit_to_weth_num: tpl.profit_to_weth_num.clone(),
                        profit_to_weth_den: tpl.profit_to_weth_den.clone(),
                        conflict_resources,
                        prop_amm_legs,
                        flashloan_provider_key: format_funding_provider_key(
                            &tpl.key.funding_source,
                            tpl.key.funding_id.as_deref(),
                        ),
                        flash_token: tpl.flash_token,
                        max_flash_amount: (!tpl.max_flash_amount.is_zero())
                            .then_some(tpl.max_flash_amount),
                        dependencies: cyc.dependencies.clone(),
                        pre_balance_slot: cyc.pre_balance_slot.or(tpl.pre_balance_slot),
                        gas_limit: cyc.gas_limit.unwrap_or(self.config.default_gas_limit),
                        standalone_tx_gas_measured: cyc.standalone_tx_gas_measured,
                        per_cycle_overrides: cyc.per_cycle_overrides.clone(),
                        template: Some(PreparedTemplateBody {
                            template_bytes: tpl.template_bytes.clone(),
                            p16: tpl.amount_offsets_16.clone(),
                            p32: tpl.amount_offsets_32.clone(),
                            min32: tpl.min_return_offsets_32.clone(),
                        }),
                        explicit_trials: None,
                        coarse_amounts: coarse,
                        max_amount_in: Some(tpl.max_amount_in),
                    });
                }
                SizingCycleSource::ExplicitCalls {
                    edge_ids,
                    profit_token,
                    profit_to_weth_num,
                    profit_to_weth_den,
                    trials,
                } => {
                    if trials.is_empty() {
                        continue;
                    }
                    if conflict_resources.is_empty() && prop_amm_legs.is_empty() {
                        if let Some(idx) = topology_index {
                            let (p, e) = collect_cycle_conflict_resources(edge_ids, idx);
                            conflict_resources = p.into_iter().chain(e).collect();
                        }
                    }
                    let coarse: Vec<U256> = trials.iter().map(|(a, _)| *a).collect();
                    prepared.push(PreparedSizingCycle {
                        cycle_index: cyc.cycle_index,
                        edge_ids: edge_ids.clone(),
                        profit_token: *profit_token,
                        profit_to_weth_num: profit_to_weth_num.clone(),
                        profit_to_weth_den: profit_to_weth_den.clone(),
                        conflict_resources,
                        prop_amm_legs,
                        flashloan_provider_key: None,
                        flash_token: *profit_token,
                        max_flash_amount: None,
                        dependencies: cyc.dependencies.clone(),
                        pre_balance_slot: cyc.pre_balance_slot,
                        gas_limit: cyc.gas_limit.unwrap_or(self.config.default_gas_limit),
                        standalone_tx_gas_measured: cyc.standalone_tx_gas_measured,
                        per_cycle_overrides: cyc.per_cycle_overrides.clone(),
                        template: None,
                        explicit_trials: Some(trials.clone()),
                        coarse_amounts: coarse,
                        max_amount_in: None,
                    });
                }
            }
        }

        if prepared.is_empty() {
            return Ok(SizingOutcome {
                source: req.source,
                cancelled: false,
                stale_tip: false,
                elapsed_ms: clock.now_unix_ms().saturating_sub(started_ms),
                coarse_chunks_run: 0,
                fine_chunks_run: 0,
                whale_cycles_run: 0,
                template_cache_hits,
                template_cache_misses,
                fine_top_k_resolved,
                selected_fine_cycle_indices: Vec::new(),
                cycles: Vec::new(),
                best_candidates: Vec::new(),
                settlement_inputs: Vec::new(),
            });
        }

        // Stage 1: Chunked 6-point Coarse Grid (R-21 cancel-checked between every chunk!).
        let mut coarse_trials: Vec<Vec<SizingTrialRecord>> = vec![Vec::new(); prepared.len()];
        let mut pruned_stages: Vec<Option<WireMdbxR3aPrunedStage>> = vec![None; prepared.len()];
        let mut stale_tip = false;
        let mut coarse_chunks_run = 0usize;
        let coarse_chunk_size = self.config.coarse_chunk_size.max(1);

        for chunk_start in (0..prepared.len()).step_by(coarse_chunk_size) {
            if req.is_cancelled_or_expired(clock) {
                return Ok(make_cancelled(
                    coarse_chunks_run,
                    0,
                    0,
                    template_cache_hits,
                    template_cache_misses,
                ));
            }
            let chunk_end = (chunk_start + coarse_chunk_size).min(prepared.len());
            let mut wire_cycles = Vec::with_capacity(chunk_end - chunk_start);
            for p in &prepared[chunk_start..chunk_end] {
                if req.cancel_flag.load(Ordering::Acquire) {
                    return Ok(make_cancelled(
                        coarse_chunks_run,
                        0,
                        0,
                        template_cache_hits,
                        template_cache_misses,
                    ));
                }
                let top_coarse = p.coarse_amounts.last().copied();
                let body = if let Some(ref tpl) = p.template {
                    WireMdbxR3aCycleBody::InlineTemplate {
                        patch_offsets16: tpl.p16.clone(),
                        patch_offsets32: tpl.p32.clone(),
                        min_return_offsets32: tpl.min32.clone(),
                        template_calldata: tpl.template_bytes.clone(),
                        amounts: p.coarse_amounts.clone(),
                    }
                } else if let Some(ref calls) = p.explicit_trials {
                    let mut explicit_calls = Vec::with_capacity(calls.len());
                    for (amt, data) in calls {
                        if req.cancel_flag.load(Ordering::Acquire) {
                            return Ok(make_cancelled(
                                coarse_chunks_run,
                                0,
                                0,
                                template_cache_hits,
                                template_cache_misses,
                            ));
                        }
                        explicit_calls.push(WireR3aExplicitCall {
                            amount: Some(WireR3aAmount::U256(*amt)),
                            data: data.clone(),
                            value: Some(U256::ZERO),
                            gas_limit: Some(p.gas_limit),
                            gas_price: Some(req.target_env.base_fee_per_gas),
                        });
                    }
                    WireMdbxR3aCycleBody::ExplicitCalls(explicit_calls)
                } else {
                    WireMdbxR3aCycleBody::Empty
                };

                wire_cycles.push(WireMdbxR3aCycleInput {
                    id: Some(format!("cyc-{}", p.cycle_index)),
                    profit_token: p.profit_token,
                    executor: req.executor_address,
                    owner: req.owner_address,
                    pre_balance_slot: p.pre_balance_slot,
                    gas_limit: p.gas_limit,
                    gas_price: Some(req.target_env.base_fee_per_gas),
                    value: U256::ZERO,
                    // Cap Stage 1 to `top_coarse` so whale runs explicitly in Stage 3 (cancel-checked!).
                    max_amount_in: top_coarse,
                    state_overrides: p.per_cycle_overrides.clone(),
                    conflict_resources: p.conflict_resources.clone(),
                    body,
                });
            }

            let wire_req = WireMdbxR3aReq {
                chain_id: req.chain_id,
                parent_hash: req.parent_hash,
                target_env: req.target_env.clone(),
                blob_base_fee: req.blob_base_fee,
                required_code_bundle_ids: req.required_code_bundle_ids.clone(),
                state_overrides: req.base_r3a_overrides.clone(),
                cycles: wire_cycles,
                max_threads: self.config.max_threads,
                deadline_ms_from_now: req.remaining_budget_ms(clock),
                two_stage: Some(WireMdbxR3aTwoStageConfig {
                    enabled: true,
                    weth_address: self.config.weth_address,
                    min_net_profit_wei: Some(self.config.min_net_profit_wei),
                    fine_top_k: Some(0),
                    fine_count: Some(0),
                }),
            };

            let Some(resp) =
                self.dispatch_r3a_wire_req("coarse", &wire_req, req.cancel_flag.as_ref())?
            else {
                return Ok(make_cancelled(
                    coarse_chunks_run,
                    0,
                    0,
                    template_cache_hits,
                    template_cache_misses,
                ));
            };
            coarse_chunks_run += 1;

            if resp.stale_tip {
                stale_tip = true;
                break;
            }
            for (offset, cyc_out) in resp.cycles.iter().enumerate() {
                if req.cancel_flag.load(Ordering::Acquire) {
                    return Ok(make_cancelled(
                        coarse_chunks_run,
                        0,
                        0,
                        template_cache_hits,
                        template_cache_misses,
                    ));
                }
                let idx = chunk_start + offset;
                if idx >= prepared.len() {
                    break;
                }
                coarse_trials[idx] = cyc_out
                    .trials
                    .iter()
                    .map(|t| convert_trial_outcome(t, SizingTrialPhase::Coarse))
                    .collect();
                pruned_stages[idx] = cyc_out.two_stage.as_ref().and_then(|ts| ts.pruned_stage);
            }
        }

        if stale_tip {
            return Ok(SizingOutcome {
                source: req.source,
                cancelled: false,
                stale_tip: true,
                elapsed_ms: clock.now_unix_ms().saturating_sub(started_ms),
                coarse_chunks_run,
                fine_chunks_run: 0,
                whale_cycles_run: 0,
                template_cache_hits,
                template_cache_misses,
                fine_top_k_resolved,
                selected_fine_cycle_indices: Vec::new(),
                cycles: Vec::new(),
                best_candidates: Vec::new(),
                settlement_inputs: Vec::new(),
            });
        }

        // Stage 2: Conflict-Aware Fine Top-K Selection + Chunked 4-Point Parabolic Fine Refinement.
        if req.is_cancelled_or_expired(clock) {
            return Ok(make_cancelled(
                coarse_chunks_run,
                0,
                0,
                template_cache_hits,
                template_cache_misses,
            ));
        }

        let mut fine_plans: Vec<Option<FineBracketPlan>> =
            (0..prepared.len()).map(|_| None).collect();
        let mut weth_ev_ranked: Vec<(usize, SignedU256, U256)> = Vec::new();
        let mut non_weth_fine_indices: Vec<usize> = Vec::new();

        for idx in 0..prepared.len() {
            if pruned_stages[idx].is_some() || prepared[idx].template.is_none() {
                continue;
            }
            let Some(plan) = build_fine_bracket_plan(&coarse_trials[idx]) else {
                continue;
            };
            let best_coarse_idx = coarse_trials[idx]
                .iter()
                .enumerate()
                .filter(|(_, t)| is_positive_trial(t))
                .max_by_key(|(_, t)| t.gross_profit_abs)
                .map(|(i, _)| i);
            let Some(best_ci) = best_coarse_idx else {
                continue;
            };
            let best_gross = coarse_trials[idx][best_ci].gross_profit_abs;
            let best_gas = coarse_trials[idx][best_ci].gas_used;
            let is_weth = prepared[idx].profit_token == self.config.weth_address;
            if is_weth {
                let gas_floor = compute_conservative_gas_floor_wei(
                    &coarse_trials[idx],
                    best_ci,
                    best_gas,
                    req.target_env.base_fee_per_gas,
                    self.config.min_net_profit_wei,
                );
                let u_concave = compute_concave_upper_bound(&coarse_trials[idx], best_ci);
                if let Some(u) = u_concave {
                    if u < gas_floor {
                        pruned_stages[idx] = Some(WireMdbxR3aPrunedStage::StageBEv);
                        continue;
                    }
                }
                let est_peak = plan
                    .vertex_and_peak
                    .map(|(_, yp)| match u_concave {
                        Some(u) => yp.min(u),
                        None => yp,
                    })
                    .unwrap_or(best_gross);
                let rank_gross = best_gross.max(est_peak);
                let ev_rank = SignedU256::diff(rank_gross, gas_floor);
                weth_ev_ranked.push((idx, ev_rank, best_gross));
                fine_plans[idx] = Some(plan);
            } else {
                non_weth_fine_indices.push(idx);
                fine_plans[idx] = Some(plan);
            }
        }

        weth_ev_ranked.sort_by(|(ia, eva, ga), (ib, evb, gb)| {
            evb.cmp(eva)
                .then_with(|| gb.cmp(ga))
                .then_with(|| ia.cmp(ib))
        });

        let sorted_weth_meta: Vec<FineSelectionCandidate> = weth_ev_ranked
            .iter()
            .map(|&(idx, _, _)| FineSelectionCandidate {
                index: idx,
                conflict_resources: prepared[idx].conflict_resources.clone(),
                prop_amm_legs: prepared[idx].prop_amm_legs.clone(),
            })
            .collect();

        let (_, picked_weth) = select_conflict_aware_fine_candidates(
            &sorted_weth_meta,
            self.config.multi_cycle_packing_enabled,
            self.config.requested_fine_top_k,
        );
        let picked_weth_set: HashSet<usize> = picked_weth.iter().copied().collect();
        for &(idx, _, _) in &weth_ev_ranked {
            if !picked_weth_set.contains(&idx) {
                pruned_stages[idx] = Some(WireMdbxR3aPrunedStage::StageBTopk);
            }
        }

        let mut selected_for_fine: Vec<usize> =
            Vec::with_capacity(non_weth_fine_indices.len() + picked_weth.len());
        selected_for_fine.extend(non_weth_fine_indices);
        selected_for_fine.extend(picked_weth);

        let selected_fine_cycle_indices: Vec<u32> = selected_for_fine
            .iter()
            .map(|&idx| prepared[idx].cycle_index)
            .collect();

        let mut fine_selected_flags = vec![false; prepared.len()];
        let mut x_vertices: Vec<Option<U256>> = vec![None; prepared.len()];
        let mut fine_probes_by_cycle: Vec<Vec<U256>> = vec![Vec::new(); prepared.len()];
        let mut fine_trials: Vec<Vec<SizingTrialRecord>> = vec![Vec::new(); prepared.len()];
        let mut fine_chunks_run = 0usize;

        if self.config.fine_probe_count > 0 && !selected_for_fine.is_empty() {
            let mut planned_fine_jobs: Vec<(usize, Vec<U256>)> = Vec::new();
            for &idx in &selected_for_fine {
                if req.cancel_flag.load(Ordering::Acquire) {
                    return Ok(make_cancelled(
                        coarse_chunks_run,
                        fine_chunks_run,
                        0,
                        template_cache_hits,
                        template_cache_misses,
                    ));
                }
                fine_selected_flags[idx] = true;
                let Some(plan) = fine_plans[idx].take() else {
                    continue;
                };
                let (x_vertex, probes) = select_parabolic_guided_probes_u256(
                    &plan.positives,
                    &plan.evaluated,
                    plan.cur_lo,
                    plan.cur_hi,
                    plan.cur_best,
                    self.config.fine_probe_count,
                    plan.vertex_and_peak.map(|(v, _)| v),
                );
                x_vertices[idx] = x_vertex;
                if !probes.is_empty() {
                    fine_probes_by_cycle[idx] = probes.clone();
                    planned_fine_jobs.push((idx, probes));
                }
            }

            let fine_chunk_size = self.config.fine_chunk_size.max(1);
            for chunk in planned_fine_jobs.chunks(fine_chunk_size) {
                if req.is_cancelled_or_expired(clock) {
                    return Ok(make_cancelled(
                        coarse_chunks_run,
                        fine_chunks_run,
                        0,
                        template_cache_hits,
                        template_cache_misses,
                    ));
                }
                let mut wire_cycles = Vec::with_capacity(chunk.len());
                for (idx, probes) in chunk {
                    if req.cancel_flag.load(Ordering::Acquire) {
                        return Ok(make_cancelled(
                            coarse_chunks_run,
                            fine_chunks_run,
                            0,
                            template_cache_hits,
                            template_cache_misses,
                        ));
                    }
                    let p = &prepared[*idx];
                    let Some(ref tpl) = p.template else {
                        continue;
                    };
                    wire_cycles.push(WireMdbxR3aCycleInput {
                        id: Some(format!("fine-{}", p.cycle_index)),
                        profit_token: p.profit_token,
                        executor: req.executor_address,
                        owner: req.owner_address,
                        pre_balance_slot: p.pre_balance_slot,
                        gas_limit: p.gas_limit,
                        gas_price: Some(req.target_env.base_fee_per_gas),
                        value: U256::ZERO,
                        max_amount_in: p.max_amount_in,
                        state_overrides: p.per_cycle_overrides.clone(),
                        conflict_resources: p.conflict_resources.clone(),
                        body: WireMdbxR3aCycleBody::InlineTemplate {
                            patch_offsets16: tpl.p16.clone(),
                            patch_offsets32: tpl.p32.clone(),
                            min_return_offsets32: tpl.min32.clone(),
                            template_calldata: tpl.template_bytes.clone(),
                            amounts: probes.clone(),
                        },
                    });
                }
                if wire_cycles.is_empty() {
                    continue;
                }
                let wire_req = WireMdbxR3aReq {
                    chain_id: req.chain_id,
                    parent_hash: req.parent_hash,
                    target_env: req.target_env.clone(),
                    blob_base_fee: req.blob_base_fee,
                    required_code_bundle_ids: req.required_code_bundle_ids.clone(),
                    state_overrides: req.base_r3a_overrides.clone(),
                    cycles: wire_cycles,
                    max_threads: self.config.max_threads,
                    deadline_ms_from_now: req.remaining_budget_ms(clock),
                    two_stage: None,
                };
                let Some(resp) =
                    self.dispatch_r3a_wire_req("fine", &wire_req, req.cancel_flag.as_ref())?
                else {
                    return Ok(make_cancelled(
                        coarse_chunks_run,
                        fine_chunks_run,
                        0,
                        template_cache_hits,
                        template_cache_misses,
                    ));
                };
                fine_chunks_run += 1;
                if resp.stale_tip {
                    stale_tip = true;
                    break;
                }
                for ((idx, _), cyc_out) in chunk.iter().zip(resp.cycles.iter()) {
                    if req.cancel_flag.load(Ordering::Acquire) {
                        return Ok(make_cancelled(
                            coarse_chunks_run,
                            fine_chunks_run,
                            0,
                            template_cache_hits,
                            template_cache_misses,
                        ));
                    }
                    fine_trials[*idx] = cyc_out
                        .trials
                        .iter()
                        .map(|t| convert_trial_outcome(t, SizingTrialPhase::Fine))
                        .collect();
                }
            }
        }

        if stale_tip {
            return Ok(SizingOutcome {
                source: req.source,
                cancelled: false,
                stale_tip: true,
                elapsed_ms: clock.now_unix_ms().saturating_sub(started_ms),
                coarse_chunks_run,
                fine_chunks_run,
                whale_cycles_run: 0,
                template_cache_hits,
                template_cache_misses,
                fine_top_k_resolved,
                selected_fine_cycle_indices,
                cycles: Vec::new(),
                best_candidates: Vec::new(),
                settlement_inputs: Vec::new(),
            });
        }

        // Stage 3: `> 64 WETH` Whale Extrapolation (`mev_contracts::build_whale_extrapolation_grid`)
        // + Parabolic Whale Refinement (R-21 cancel-checked per cycle!).
        let mut whale_triggered = vec![false; prepared.len()];
        let mut whale_eff_caps: Vec<Option<U256>> = vec![None; prepared.len()];
        let mut whale_probes_by_cycle: Vec<Vec<U256>> = vec![Vec::new(); prepared.len()];
        let mut whale_trials: Vec<Vec<SizingTrialRecord>> = vec![Vec::new(); prepared.len()];
        let mut whale_cycles_run = 0usize;

        if self.config.enable_whale_extrapolation {
            for idx in 0..prepared.len() {
                if req.is_cancelled_or_expired(clock) {
                    return Ok(make_cancelled(
                        coarse_chunks_run,
                        fine_chunks_run,
                        whale_cycles_run,
                        template_cache_hits,
                        template_cache_misses,
                    ));
                }
                if pruned_stages[idx].is_some() {
                    continue;
                }
                let p = &prepared[idx];
                let Some(ref tpl) = p.template else {
                    continue;
                };
                let all_so_far: Vec<&SizingTrialRecord> = coarse_trials[idx]
                    .iter()
                    .chain(fine_trials[idx].iter())
                    .collect();
                let best_trial = all_so_far
                    .iter()
                    .copied()
                    .filter(|t| is_positive_trial(t))
                    .max_by_key(|t| t.gross_profit_abs);
                let Some(best_tr) = best_trial else {
                    continue;
                };
                let token_hex = format!("{:#x}", p.profit_token);
                let effective_cap = if !tpl.p16.is_empty() {
                    p.max_amount_in.map(|m| m.min(U256::from(u128::MAX)))
                } else {
                    p.max_amount_in
                };
                let Some(whale_grid) = build_whale_extrapolation_grid(
                    &token_hex,
                    &p.coarse_amounts,
                    effective_cap,
                    best_tr.status,
                    best_tr.pre_balance,
                    best_tr.post_balance,
                    best_tr.amount_in_raw,
                ) else {
                    continue;
                };

                let seen: HashSet<U256> = all_so_far
                    .iter()
                    .filter(|t| !t.not_run)
                    .map(|t| t.amount_in_raw)
                    .collect();
                let unseen_whale: Vec<U256> = whale_grid
                    .whale_grid
                    .iter()
                    .copied()
                    .filter(|a| !seen.contains(a))
                    .collect();
                if unseen_whale.is_empty() {
                    continue;
                }

                whale_triggered[idx] = true;
                whale_eff_caps[idx] = Some(whale_grid.eff_cap);
                whale_probes_by_cycle[idx] = unseen_whale.clone();

                let wire_req = WireMdbxR3aReq {
                    chain_id: req.chain_id,
                    parent_hash: req.parent_hash,
                    target_env: req.target_env.clone(),
                    blob_base_fee: req.blob_base_fee,
                    required_code_bundle_ids: req.required_code_bundle_ids.clone(),
                    state_overrides: req.base_r3a_overrides.clone(),
                    cycles: vec![WireMdbxR3aCycleInput {
                        id: Some(format!("whale-{}", p.cycle_index)),
                        profit_token: p.profit_token,
                        executor: req.executor_address,
                        owner: req.owner_address,
                        pre_balance_slot: p.pre_balance_slot,
                        gas_limit: p.gas_limit,
                        gas_price: Some(req.target_env.base_fee_per_gas),
                        value: U256::ZERO,
                        max_amount_in: Some(whale_grid.eff_cap),
                        state_overrides: p.per_cycle_overrides.clone(),
                        conflict_resources: p.conflict_resources.clone(),
                        body: WireMdbxR3aCycleBody::InlineTemplate {
                            patch_offsets16: tpl.p16.clone(),
                            patch_offsets32: tpl.p32.clone(),
                            min_return_offsets32: tpl.min32.clone(),
                            template_calldata: tpl.template_bytes.clone(),
                            amounts: unseen_whale,
                        },
                    }],
                    max_threads: self.config.max_threads,
                    deadline_ms_from_now: req.remaining_budget_ms(clock),
                    two_stage: None,
                };
                let Some(resp) =
                    self.dispatch_r3a_wire_req("whale", &wire_req, req.cancel_flag.as_ref())?
                else {
                    return Ok(make_cancelled(
                        coarse_chunks_run,
                        fine_chunks_run,
                        whale_cycles_run,
                        template_cache_hits,
                        template_cache_misses,
                    ));
                };
                whale_cycles_run += 1;
                if resp.stale_tip {
                    stale_tip = true;
                    break;
                }
                if let Some(cyc_out) = resp.cycles.first() {
                    whale_trials[idx].extend(
                        cyc_out
                            .trials
                            .iter()
                            .map(|t| convert_trial_outcome(t, SizingTrialPhase::Whale)),
                    );
                }

                // Whale parabolic fine refinement if an interior whale peak exists and not cancelled!
                if self.config.fine_probe_count > 0 && !req.is_cancelled_or_expired(clock) {
                    let mut combined: Vec<SizingTrialRecord> = coarse_trials[idx]
                        .iter()
                        .chain(fine_trials[idx].iter())
                        .chain(whale_trials[idx].iter())
                        .cloned()
                        .collect();
                    combined.sort_by_key(|t| t.amount_in_raw);
                    if let Some(w_plan) = build_fine_bracket_plan(&combined) {
                        let (_, w_probes) = select_parabolic_guided_probes_u256(
                            &w_plan.positives,
                            &w_plan.evaluated,
                            w_plan.cur_lo,
                            w_plan.cur_hi,
                            w_plan.cur_best,
                            self.config.fine_probe_count,
                            w_plan.vertex_and_peak.map(|(v, _)| v),
                        );
                        if !w_probes.is_empty() {
                            whale_probes_by_cycle[idx].extend(w_probes.iter().copied());
                            let wf_req = WireMdbxR3aReq {
                                chain_id: req.chain_id,
                                parent_hash: req.parent_hash,
                                target_env: req.target_env.clone(),
                                blob_base_fee: req.blob_base_fee,
                                required_code_bundle_ids: req.required_code_bundle_ids.clone(),
                                state_overrides: req.base_r3a_overrides.clone(),
                                cycles: vec![WireMdbxR3aCycleInput {
                                    id: Some(format!("whale-fine-{}", p.cycle_index)),
                                    profit_token: p.profit_token,
                                    executor: req.executor_address,
                                    owner: req.owner_address,
                                    pre_balance_slot: p.pre_balance_slot,
                                    gas_limit: p.gas_limit,
                                    gas_price: Some(req.target_env.base_fee_per_gas),
                                    value: U256::ZERO,
                                    max_amount_in: Some(whale_grid.eff_cap),
                                    state_overrides: p.per_cycle_overrides.clone(),
                                    conflict_resources: p.conflict_resources.clone(),
                                    body: WireMdbxR3aCycleBody::InlineTemplate {
                                        patch_offsets16: tpl.p16.clone(),
                                        patch_offsets32: tpl.p32.clone(),
                                        min_return_offsets32: tpl.min32.clone(),
                                        template_calldata: tpl.template_bytes.clone(),
                                        amounts: w_probes,
                                    },
                                }],
                                max_threads: self.config.max_threads,
                                deadline_ms_from_now: req.remaining_budget_ms(clock),
                                two_stage: None,
                            };
                            let Some(wf_resp) = self.dispatch_r3a_wire_req(
                                "whale_fine",
                                &wf_req,
                                req.cancel_flag.as_ref(),
                            )?
                            else {
                                return Ok(make_cancelled(
                                    coarse_chunks_run,
                                    fine_chunks_run,
                                    whale_cycles_run,
                                    template_cache_hits,
                                    template_cache_misses,
                                ));
                            };
                            if wf_resp.stale_tip {
                                stale_tip = true;
                                break;
                            }
                            if let Some(wf_out) = wf_resp.cycles.first() {
                                whale_trials[idx].extend(wf_out.trials.iter().map(|t| {
                                    convert_trial_outcome(t, SizingTrialPhase::WhaleFine)
                                }));
                            }
                        }
                    }
                }
            }
        }

        // Assemble final cycle reports, `SizingCandidateResult`s, and `SettlementCandidateInput`s.
        let mut reports = Vec::with_capacity(prepared.len());
        let mut best_candidates = Vec::new();
        let mut settlement_inputs = Vec::new();

        for (idx, p) in prepared.into_iter().enumerate() {
            let mut all_trials = Vec::with_capacity(
                coarse_trials[idx].len() + fine_trials[idx].len() + whale_trials[idx].len(),
            );
            all_trials.extend(coarse_trials[idx].iter().cloned());
            all_trials.extend(fine_trials[idx].iter().cloned());
            all_trials.extend(whale_trials[idx].iter().cloned());

            let best = all_trials
                .iter()
                .filter(|t| is_positive_trial(t))
                .max_by(|a, b| {
                    a.gross_profit_abs
                        .cmp(&b.gross_profit_abs)
                        .then_with(|| b.gas_used.cmp(&a.gas_used))
                })
                .cloned();

            let (
                optimal_amount_in_raw,
                gross_profit_raw,
                gross_profit_weth,
                gas_used,
                pre_balance,
                post_balance,
                execute_calldata_hex,
                candidate_result,
                settlement_input,
            ) = if let Some(b) = best {
                let gross_weth = value_profit_in_weth(
                    p.profit_token,
                    self.config.weth_address,
                    b.gross_profit_abs,
                    p.profit_to_weth_num.as_ref(),
                    p.profit_to_weth_den.as_ref(),
                );
                let calldata_hex = if let Some(ref tpl) = p.template {
                    tpl.patch_hex(b.amount_in_raw)
                } else if let Some(ref explicit) = p.explicit_trials {
                    explicit
                        .iter()
                        .find(|(a, _)| *a == b.amount_in_raw)
                        .map(|(_, data)| format!("0x{}", hex::encode(data)))
                } else {
                    None
                };
                let cand_res = SizingCandidateResult {
                    cycle_index: p.cycle_index,
                    optimal_amount_in_raw: b.amount_in_raw,
                    gross_profit_wei: gross_weth,
                    gas_used: b.gas_used,
                };
                let settle_inp = calldata_hex.as_ref().and_then(|cd| {
                    if gross_weth.is_zero() {
                        return None;
                    }
                    Some(SettlementCandidateInput {
                        cycle_index: p.cycle_index,
                        edge_ids: p.edge_ids.clone(),
                        profit_token: p.profit_token,
                        amount_in_raw: b.amount_in_raw,
                        gross_profit_weth: gross_weth,
                        simulated_profit_weth: Some(gross_weth),
                        raw_swap_gas_used: b.gas_used,
                        pre_refund_inner_gas_used: b.pre_refund_inner_gas_used,
                        standalone_tx_gas_measured: p.standalone_tx_gas_measured,
                        pre_weth_balance: (p.profit_token == self.config.weth_address)
                            .then_some(b.pre_balance),
                        pre_balance_slot: p.pre_balance_slot,
                        execute_calldata_hex: cd.clone(),
                        conflict_resources: p.conflict_resources.clone(),
                        prop_amm_legs: p.prop_amm_legs.clone(),
                        flashloan_borrow: p.flashloan_provider_key.as_ref().map(|provider_key| {
                            FlashloanBorrowUsage {
                                provider_key: provider_key.clone(),
                                borrow_token: p.flash_token,
                                borrow_amount_in: b.amount_in_raw,
                                available_borrow_cap: p.max_flash_amount,
                            }
                        }),
                        dependencies: p.dependencies.clone(),
                    })
                });
                (
                    b.amount_in_raw,
                    b.gross_profit_abs,
                    gross_weth,
                    b.gas_used,
                    b.pre_balance,
                    b.post_balance,
                    calldata_hex,
                    Some(cand_res),
                    settle_inp,
                )
            } else {
                (
                    U256::ZERO,
                    U256::ZERO,
                    U256::ZERO,
                    0,
                    U256::ZERO,
                    U256::ZERO,
                    None,
                    None,
                    None,
                )
            };

            if let Some(ref cr) = candidate_result {
                best_candidates.push(cr.clone());
            }
            if let Some(ref si) = settlement_input {
                settlement_inputs.push(si.clone());
            }

            reports.push(SizedCycleReport {
                cycle_index: p.cycle_index,
                edge_ids: p.edge_ids,
                profit_token: p.profit_token,
                optimal_amount_in_raw,
                gross_profit_raw,
                gross_profit_weth,
                gas_used,
                pre_balance,
                post_balance,
                execute_calldata_hex,
                conflict_resources: p.conflict_resources,
                fine_selected: fine_selected_flags[idx],
                x_vertex: x_vertices[idx],
                fine_probes: fine_probes_by_cycle[idx].clone(),
                whale_triggered: whale_triggered[idx],
                whale_eff_cap: whale_eff_caps[idx],
                whale_probes: whale_probes_by_cycle[idx].clone(),
                pruned_stage: pruned_stages[idx],
                trials: all_trials,
                candidate_result,
                settlement_input,
            });
        }

        best_candidates.sort_by(|a, b| {
            b.gross_profit_wei
                .cmp(&a.gross_profit_wei)
                .then_with(|| a.cycle_index.cmp(&b.cycle_index))
        });

        Ok(SizingOutcome {
            source: req.source,
            cancelled: false,
            stale_tip,
            elapsed_ms: clock.now_unix_ms().saturating_sub(started_ms),
            coarse_chunks_run,
            fine_chunks_run,
            whale_cycles_run,
            template_cache_hits,
            template_cache_misses,
            fine_top_k_resolved,
            selected_fine_cycle_indices,
            cycles: reports,
            best_candidates,
            settlement_inputs,
        })
    }

    /// Unified R3a sizing + `0x16`/`0x17` settlement & packing pipeline emitting canonical
    /// [`mev_contracts::WaveCandidate`].
    pub fn size_and_settle(
        &self,
        sizing_req: &SizingRequest,
        settlement_ctx: &SettlementExecutionContext,
        topology_index: Option<&EdgeTopologyIndex>,
        clock: &dyn RuntimeClock,
    ) -> Result<SizeAndSettleOutcome, String> {
        let sizing = self.size_cycles(sizing_req, topology_index, clock)?;
        if sizing.cancelled || sizing.stale_tip || sizing.settlement_inputs.is_empty() {
            return Ok(SizeAndSettleOutcome {
                sizing,
                settlement: None,
            });
        }
        let settled = self.settlement_packer.settle_and_pack_wave(
            Some(self.revm_core.as_ref()),
            settlement_ctx,
            &sizing.settlement_inputs,
            clock,
        )?;
        Ok(SizeAndSettleOutcome {
            sizing,
            settlement: Some(settled),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use mev_revm::revm_types::WireMdbxR3aCycleOutcome;

    #[test]
    fn p0_02_r3a_never_swallows_not_ok_or_mdbx_thread_policy_infra_errors() {
        // 1. `ok = false` with `MdbxThreadPolicy` MUST return explicit `Err("revm_infra_error:...")`.
        let thread_policy_resp = WireMdbxR3aResp {
            ok: false,
            stale_tip: false,
            cancelled: false,
            state_masking_active: false,
            fallback_reason: Some("MdbxThreadPolicy::StrictPoolOnly violation".to_string()),
            missing_code_bundle_ids: Vec::new(),
            cycles: Vec::new(),
            l2_mdbx_reads: 0,
            exec_ms: 0.1,
        };
        let err = classify_r3a_resp_infra_error("coarse", &thread_policy_resp)
            .expect_err("ok=false with MdbxThreadPolicy must fail closed");
        assert!(err.starts_with("revm_infra_error:coarse:"));
        assert!(err.contains("MdbxThreadPolicy"));

        // 2. `stale_tip = true` stays cleanly distinguished from `revm_infra_error`!
        let stale_resp = WireMdbxR3aResp {
            ok: false,
            stale_tip: true,
            cancelled: false,
            state_masking_active: false,
            fallback_reason: Some("stale_tip:parent_mismatch".to_string()),
            missing_code_bundle_ids: Vec::new(),
            cycles: Vec::new(),
            l2_mdbx_reads: 0,
            exec_ms: 0.1,
        };
        assert!(classify_r3a_resp_infra_error("coarse", &stale_resp).is_ok());

        // 3. Per-trial `mdbx_read_txn_error` MUST fail closed as `revm_infra_error`, while ordinary
        //    EVM revert trial remains normal Ok!
        let trial_mdbx_resp = WireMdbxR3aResp {
            ok: true,
            stale_tip: false,
            cancelled: false,
            state_masking_active: false,
            fallback_reason: None,
            missing_code_bundle_ids: Vec::new(),
            cycles: vec![WireMdbxR3aCycleOutcome {
                id: Some("cyc-0".to_string()),
                ok: true,
                trials: vec![WireMdbxR3aTrialOutcome {
                    amount: WireR3aAmount::U256(U256::from(100u64)),
                    ok: false,
                    timed_out: false,
                    not_run: false,
                    evm_error: Some("mdbx_read_txn_error: reader slots full".to_string()),
                    exec: None,
                }],
                two_stage: None,
            }],
            l2_mdbx_reads: 0,
            exec_ms: 0.1,
        };
        let trial_err = classify_r3a_resp_infra_error("fine", &trial_mdbx_resp)
            .expect_err("mdbx_read_txn_error inside trial must fail closed");
        assert!(trial_err.starts_with("revm_infra_error:fine:"));

        let normal_revert_resp = WireMdbxR3aResp {
            ok: true,
            stale_tip: false,
            cancelled: false,
            state_masking_active: false,
            fallback_reason: None,
            missing_code_bundle_ids: Vec::new(),
            cycles: vec![WireMdbxR3aCycleOutcome {
                id: Some("cyc-0".to_string()),
                ok: true,
                trials: vec![WireMdbxR3aTrialOutcome {
                    amount: WireR3aAmount::U256(U256::from(100u64)),
                    ok: false,
                    timed_out: false,
                    not_run: false,
                    evm_error: Some("revert: insufficient output amount".to_string()),
                    exec: None,
                }],
                two_stage: None,
            }],
            l2_mdbx_reads: 0,
            exec_ms: 0.1,
        };
        assert!(classify_r3a_resp_infra_error("coarse", &normal_revert_resp).is_ok());
    }
}
