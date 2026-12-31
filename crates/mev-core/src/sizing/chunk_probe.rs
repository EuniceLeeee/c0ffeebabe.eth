//! 100% Black-Box Non-Additivity Detector & Multi-Chunk Optimizer (`C15.2`).
//!
//! Automatically detects pools exhibiting per-call-reset quadratic slippage or per-call caps
//! purely from black-box EVM simulation outputs — **ZERO hardcoded pool addresses**, **ZERO
//! protocol names**, **ZERO selector IDs**, and **ZERO pricing/curve formulas**.
//!
//! Two-stage algorithm ([`optimize_blackbox_chunked_cycle`]):
//! - **Stage 1 (1–2 probes per leg)**: probes `N = 2` at `total = A*` (catching convex/quadratic
//!   per-call slippage reset where `gross_2(A*) > gross_1(A*)`) and, if needed, `N = 2` at
//!   `total = 2 * A*` (catching per-call-capped pools where `net_2(2 * A*) > net_1(A*)`). Normal
//!   integral AMMs (UniV2/V3/V4/Curve) fail both checks and return `Ok(None)` with `0` false
//!   positives.
//! - **Stage 2 (bounded ~8–11 probes)**: jointly optimizes `(chunk_count, total_amount_in)` across
//!   `2..=cfg.max_chunks` against real post-gas net profit (`gross - gas_used * base_fee_wei`),
//!   returning `Some(ChunkedCycleWinner)` strictly when net profit improves by at least
//!   `cfg.min_improvement_wei` within `cfg.max_total_gas`.
//!
//! Hard invariants:
//! - `#![forbid(unsafe_code)]`
//! - ZERO `napi`
//! - ZERO raw `SystemTime::now()` (all timestamps via injected `RuntimeClock`)
//! - ZERO runtime `.unwrap()` / `.expect()`

#![forbid(unsafe_code)]

use std::collections::BTreeMap;
use std::sync::atomic::AtomicBool;

use alloy_primitives::{Address, Bytes, B256, U256};
use mev_botvm::{
    bytes_to_hex, compile_chunked_cycle_execution_with_mode, compile_chunked_cycle_from_legs,
    extract_cycle_legs_from_compiler, try_decompose_leading_push_transfer, BackrunRouteCompiler,
    ChunkCompileMode, CompiledChunkedCycle, MAX_BLACKBOX_CHUNKS, MIN_BLACKBOX_CHUNKS,
};
use mev_contracts::{ComputePriorityTier, RuntimeClock, DEFAULT_STREAM_WEIGHT};
use mev_revm::revm_core::{R3aFrameSession, RevmCoreInner};
use mev_revm::revm_types::{
    WireBundleId, WireMdbxAccountOverride, WireMdbxR3aCycleBody, WireMdbxR3aCycleInput,
    WireMdbxR3aReq, WireR3aAmount, WireR3aExplicitCall, WireTargetEnv,
};
use num_bigint::BigInt;

use crate::settlement::coinbase_bribe::{WethSweepEncodingMode, WETH_ADDRESS_HEX};
use crate::settlement::execution_settlement::{
    encode_weth_payment, settle_verified_execution, ExecutionPaymentInput,
    SettledExecutionDecision, WethPaymentInput,
};
use crate::settlement::u256_to_bigint;

/// Default minimum unchunked primary gross profit required before probing (`50 µETH`).
pub const DEFAULT_BLACKBOX_CHUNK_MIN_GROSS_WEI: u128 = 50_000_000_000_000;

/// Default maximum chunk count (`32`).
pub const DEFAULT_BLACKBOX_CHUNK_MAX_CHUNKS: usize = MAX_BLACKBOX_CHUNKS;

/// Default maximum gas ceiling for a chunked cycle execution (`2.6M` gas).
pub const DEFAULT_BLACKBOX_CHUNK_MAX_GAS: u64 = 2_600_000;

/// Default minimum strict net-profit improvement over single-call execution (`5 µETH`).
pub const DEFAULT_BLACKBOX_CHUNK_MIN_IMPROVEMENT_WEI: u128 = 5_000_000_000_000;

/// Minimum non-additivity gross-lift margin (`1 µETH`, or `0.2%` of primary gross) used in
/// Stage 1 to prevent 1-wei integer rounding jitter on normal integral AMMs from triggering.
const MIN_NON_ADDITIVITY_MARGIN_WEI: u128 = 1_000_000_000_000;

/// Configuration for the 100% black-box multi-chunk probe and optimizer (`C15.2`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BlackBoxChunkConfig {
    pub enabled: bool,
    pub min_primary_gross_wei: u128,
    pub max_chunks: usize,
    pub max_total_gas: u64,
    pub min_improvement_wei: u128,
}

impl Default for BlackBoxChunkConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            min_primary_gross_wei: DEFAULT_BLACKBOX_CHUNK_MIN_GROSS_WEI,
            max_chunks: DEFAULT_BLACKBOX_CHUNK_MAX_CHUNKS,
            max_total_gas: DEFAULT_BLACKBOX_CHUNK_MAX_GAS,
            min_improvement_wei: DEFAULT_BLACKBOX_CHUNK_MIN_IMPROVEMENT_WEI,
        }
    }
}

fn parse_bool_opt(raw: Option<String>, default: bool) -> bool {
    let Some(raw) = raw else {
        return default;
    };
    match raw.trim().to_ascii_lowercase().as_str() {
        "1" | "true" | "yes" | "on" => true,
        "0" | "false" | "no" | "off" => false,
        _ => default,
    }
}

fn parse_u128_opt(raw: Option<String>, default: u128) -> u128 {
    raw.and_then(|s| s.trim().parse::<u128>().ok())
        .unwrap_or(default)
}

fn parse_u64_opt(raw: Option<String>, default: u64) -> u64 {
    raw.and_then(|s| s.trim().parse::<u64>().ok())
        .unwrap_or(default)
}

fn parse_usize_opt(raw: Option<String>, default: usize) -> usize {
    raw.and_then(|s| s.trim().parse::<usize>().ok())
        .unwrap_or(default)
}

impl BlackBoxChunkConfig {
    /// Loads configuration from `SEARCHER_BLACKBOX_CHUNK_*` environment variables with safe defaults.
    pub fn from_env() -> Self {
        Self::from_env_lookup(|k| std::env::var(k).ok())
    }

    /// Deterministic environment parser accepting an injected lookup closure (testable without
    /// mutating global process environment).
    pub fn from_env_lookup<F>(lookup: F) -> Self
    where
        F: Fn(&str) -> Option<String>,
    {
        let def = Self::default();
        let raw_max_chunks =
            parse_usize_opt(lookup("SEARCHER_BLACKBOX_CHUNK_MAX_CHUNKS"), def.max_chunks);
        Self {
            enabled: parse_bool_opt(lookup("SEARCHER_BLACKBOX_CHUNK_ENABLED"), def.enabled),
            min_primary_gross_wei: parse_u128_opt(
                lookup("SEARCHER_BLACKBOX_CHUNK_MIN_GROSS_WEI"),
                def.min_primary_gross_wei,
            ),
            max_chunks: raw_max_chunks.clamp(MIN_BLACKBOX_CHUNKS, MAX_BLACKBOX_CHUNKS),
            max_total_gas: parse_u64_opt(
                lookup("SEARCHER_BLACKBOX_CHUNK_MAX_GAS"),
                def.max_total_gas,
            ),
            min_improvement_wei: parse_u128_opt(
                lookup("SEARCHER_BLACKBOX_CHUNK_MIN_IMPROVEMENT_WEI"),
                def.min_improvement_wei,
            ),
        }
    }
}

/// Winning unchunked single-call R3a cycle entering the black-box multi-chunk probe.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BlackBoxChunkProbeInput {
    pub edge_ids: Vec<String>,
    pub single_optimal_amount_in: U256,
    pub single_gross_wei: u128,
    pub single_gas_used: u64,
    pub base_fee_wei: u128,
    pub profit_tail_edge_id: Option<String>,
    /// Optional hard upper cap on total cycle flash/input amount.
    pub max_total_amount_in: Option<U256>,
}

/// Measured EVM execution outcome of one compiled chunked candidate.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChunkProbeSimResult {
    pub ok: bool,
    pub gross_profit_wei: u128,
    pub gas_used: u64,
    pub pre_refund_inner_gas_used: Option<u64>,
    pub pre_balance: U256,
    pub post_balance: U256,
    pub evm_error: Option<String>,
}

/// Strictly net-profitable chunked cycle winner returned by [`optimize_blackbox_chunked_cycle`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChunkedCycleWinner {
    pub edge_ids: Vec<String>,
    pub chunk_leg_idx: usize,
    pub chunk_count: usize,
    pub total_amount_in: U256,
    pub gross_profit_wei: u128,
    pub gas_used: u64,
    pub pre_refund_inner_gas_used: Option<u64>,
    pub pre_balance: U256,
    pub post_balance: U256,
    pub net_profit_wei: i128,
    pub single_net_profit_wei: i128,
    pub improvement_wei: u128,
    pub execute_calldata: Vec<u8>,
    pub execute_calldata_hex: String,
    pub profit_token: String,
    pub flash_token: String,
    pub funding_source: String,
    pub mode: ChunkCompileMode,
    pub used_hop0_flash_swap: bool,
    pub used_hoisted_push: bool,
    pub used_direct_pipe: bool,
    pub stage1_probes_run: usize,
    pub stage2_probes_run: usize,
}

/// Exact signed post-gas net profit in wei: `gross_wei - gas_used * base_fee_wei`.
#[inline]
pub fn signed_net_profit_wei(gross_wei: u128, gas_used: u64, base_fee_wei: u128) -> i128 {
    let gas_cost = u128::from(gas_used).saturating_mul(base_fee_wei);
    if gross_wei >= gas_cost {
        i128::try_from(gross_wei - gas_cost).unwrap_or(i128::MAX)
    } else {
        let deficit = gas_cost - gross_wei;
        let clamped = i128::try_from(deficit).unwrap_or(i128::MAX);
        clamped.saturating_neg()
    }
}

#[inline]
fn mul_div_u256(val: U256, num: u64, den: u64) -> Option<U256> {
    if den == 0 {
        return None;
    }
    let scaled = val.checked_mul(U256::from(num))?;
    let res = scaled / U256::from(den);
    (!res.is_zero()).then_some(res)
}

#[inline]
fn clamp_amount(amt: U256, cap: Option<U256>) -> U256 {
    match cap {
        Some(c) if !c.is_zero() && amt > c => c,
        _ => amt,
    }
}

#[derive(Debug, Clone)]
struct EvaluatedPoint {
    compiled: CompiledChunkedCycle,
    sim: ChunkProbeSimResult,
    net_wei: i128,
}

impl EvaluatedPoint {
    fn is_valid_within_gas(&self, max_total_gas: u64) -> bool {
        self.sim.ok && self.sim.gas_used > 0 && self.sim.gas_used <= max_total_gas
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
struct ProbeCacheKey {
    leg_idx: usize,
    chunk_count: usize,
    total_amount_in: U256,
    mode_tag: u8,
}

/// Soft timeout/cancellation sentinel returned by `sim_fn` when the per-frame chunking wall
/// budget or cancellation token trips. `optimize_blackbox_chunked_cycle` treats this as an
/// anytime early-stop signal (preserving `overall_best`) rather than a fatal error.
const SOFT_CANCEL_OR_DEADLINE_ERR: &str = "cancelled_or_deadline_expired";

enum EvalPointOutcome {
    Evaluated(Option<Box<EvaluatedPoint>>),
    BudgetExhausted,
}

fn mode_to_tag(mode: ChunkCompileMode) -> u8 {
    match mode {
        ChunkCompileMode::HoistedPush => 0,
        ChunkCompileMode::PerChunk => 1,
        ChunkCompileMode::StandardPlanOnly => 2,
    }
}

/// Runs the 100% black-box two-stage non-additivity detector and multi-chunk optimizer.
///
/// - **Pre-gate**: returns `Ok(None)` with `0` probes unless
///   `cfg.enabled && single_gross_wei >= cfg.min_primary_gross_wei && (2..=4).contains(&edge_ids.len())`.
/// - **Stage 1**: tests each leg at `N = 2` with `total = A*` and (if needed) `total = 2 * A*`.
///   Normal integral AMMs exit immediately with `Ok(None)` (`0` false positives).
/// - **Stage 2**: on any triggered leg, searches `(chunk_count, total_amount_in)` across
///   `2..=cfg.max_chunks` optimizing real post-gas net profit (`gross - gas_used * base_fee_wei`).
/// - **Acceptance gate**: returns `Ok(Some(ChunkedCycleWinner))` strictly when
///   `best_net > 0`, `best_gas <= cfg.max_total_gas`, and
///   `best_net - single_net >= cfg.min_improvement_wei`.
pub fn optimize_blackbox_chunked_cycle<FSim>(
    cfg: &BlackBoxChunkConfig,
    compiler: &BackrunRouteCompiler,
    input: &BlackBoxChunkProbeInput,
    mut sim_fn: FSim,
) -> Result<Option<ChunkedCycleWinner>, String>
where
    FSim: FnMut(&CompiledChunkedCycle) -> Result<ChunkProbeSimResult, String>,
{
    if !cfg.enabled {
        return Ok(None);
    }
    if input.single_gross_wei < cfg.min_primary_gross_wei {
        return Ok(None);
    }
    if !(2..=4).contains(&input.edge_ids.len()) {
        return Ok(None);
    }
    if input.single_optimal_amount_in.is_zero() {
        return Ok(None);
    }
    let effective_max_chunks = cfg.max_chunks.min(MAX_BLACKBOX_CHUNKS);
    if effective_max_chunks < MIN_BLACKBOX_CHUNKS {
        return Ok(None);
    }

    let single_amt_bi = u256_to_bigint(input.single_optimal_amount_in);
    let extracted = extract_cycle_legs_from_compiler(
        compiler,
        &input.edge_ids,
        &single_amt_bi,
        input.profit_tail_edge_id.as_deref(),
    )?;
    let leg_count = extracted.legs.len();
    if !(2..=4).contains(&leg_count) {
        return Ok(None);
    }

    let single_net_wei = signed_net_profit_wei(
        input.single_gross_wei,
        input.single_gas_used,
        input.base_fee_wei,
    );
    let non_additivity_margin =
        (input.single_gross_wei / 500).max(MIN_NON_ADDITIVITY_MARGIN_WEI);
    let gross_trigger_floor = input
        .single_gross_wei
        .saturating_add(non_additivity_margin);

    let mut cache = BTreeMap::<ProbeCacheKey, Option<EvaluatedPoint>>::new();
    let mut stage1_probes_run = 0usize;
    let mut stage2_probes_run = 0usize;
    let mut overall_best: Option<EvaluatedPoint> = None;

    let mut record_best = |ev: &EvaluatedPoint| {
        if !ev.is_valid_within_gas(cfg.max_total_gas) {
            return;
        }
        let replace = match &overall_best {
            None => true,
            Some(prev) => {
                ev.net_wei > prev.net_wei
                    || (ev.net_wei == prev.net_wei && ev.sim.gas_used < prev.sim.gas_used)
            }
        };
        if replace {
            overall_best = Some(ev.clone());
        }
    };

    let mut eval_point = |leg_idx: usize,
                          chunk_count: usize,
                          total_amt: U256,
                          mode: ChunkCompileMode,
                          is_stage1: bool|
     -> Result<EvalPointOutcome, String> {
        if total_amt.is_zero() || !(MIN_BLACKBOX_CHUNKS..=effective_max_chunks).contains(&chunk_count)
        {
            return Ok(EvalPointOutcome::Evaluated(None));
        }
        let key = ProbeCacheKey {
            leg_idx,
            chunk_count,
            total_amount_in: total_amt,
            mode_tag: mode_to_tag(mode),
        };
        if let Some(cached) = cache.get(&key) {
            return Ok(EvalPointOutcome::Evaluated(cached.clone().map(Box::new)));
        }

        let amt_bi = u256_to_bigint(total_amt);
        let compiled_res = if amt_bi <= extracted.funding.max_borrow_amount {
            compile_chunked_cycle_from_legs(
                compiler,
                &extracted,
                leg_idx,
                chunk_count,
                &amt_bi,
                mode,
            )
        } else {
            // Re-resolve funding choice if `total_amt` exceeds the initial funding tier cap
            // (still succeeds via `hop0` flash-callback or larger registered funding tier).
            compile_chunked_cycle_from_legs(
                compiler,
                &extracted,
                leg_idx,
                chunk_count,
                &amt_bi,
                mode,
            )
            .and_then(|c| {
                if c.used_hop0_flash_swap {
                    Ok(c)
                } else {
                    compile_chunked_cycle_execution_with_mode(
                        compiler,
                        &input.edge_ids,
                        leg_idx,
                        chunk_count,
                        &amt_bi,
                        input.profit_tail_edge_id.as_deref(),
                        mode,
                    )
                }
            })
        };
        let compiled = match compiled_res {
            Ok(c) => c,
            Err(_) => {
                cache.insert(key, None);
                return Ok(EvalPointOutcome::Evaluated(None));
            }
        };

        if is_stage1 {
            stage1_probes_run += 1;
        } else {
            stage2_probes_run += 1;
        }

        let sim = match sim_fn(&compiled) {
            Ok(s) => s,
            Err(e) if e == SOFT_CANCEL_OR_DEADLINE_ERR => {
                return Ok(EvalPointOutcome::BudgetExhausted);
            }
            Err(e) => return Err(e),
        };
        let net_wei = if sim.ok {
            signed_net_profit_wei(sim.gross_profit_wei, sim.gas_used, input.base_fee_wei)
        } else {
            i128::MIN
        };
        let ev = EvaluatedPoint {
            compiled,
            sim,
            net_wei,
        };
        record_best(&ev);
        cache.insert(key, Some(ev.clone()));
        Ok(EvalPointOutcome::Evaluated(Some(Box::new(ev))))
    };

    macro_rules! eval_or_stop {
        ($lbl:lifetime, $leg:expr, $n:expr, $amt:expr, $mode:expr, $is_s1:expr) => {
            match eval_point($leg, $n, $amt, $mode, $is_s1)? {
                EvalPointOutcome::Evaluated(ev) => ev.map(|b| *b),
                EvalPointOutcome::BudgetExhausted => break $lbl,
            }
        };
    }

    // =========================================================================
    // Stage 1: Fast 1–2 probe black-box non-additivity trigger per leg
    // =========================================================================
    let a_star = input.single_optimal_amount_in;
    let two_a_star = mul_div_u256(a_star, 2, 1).map(|v| clamp_amount(v, input.max_total_amount_in));

    'search: {
    let mut triggered_legs: Vec<(usize, ChunkCompileMode, u128)> = Vec::new();

    for (leg_idx, leg) in extracted.legs.iter().enumerate() {
        let preferred_mode = if try_decompose_leading_push_transfer(leg).is_some() {
            ChunkCompileMode::HoistedPush
        } else {
            ChunkCompileMode::PerChunk
        };

        // Probe 1A: N = 2 at total = A* (each chunk = A* / 2).
        // Detects convex/quadratic per-call-reset slippage immediately without scaling volume!
        let mut active_mode = preferred_mode;
        let mut probe_1a = eval_or_stop!('search, leg_idx, 2, a_star, active_mode, true);
        if probe_1a.as_ref().is_none_or(|p| !p.sim.ok) && active_mode == ChunkCompileMode::HoistedPush
        {
            // Structural fallback for balance-diff push pools where hoisting reverts:
            // retry Probe 1A with PerChunk transfer.
            active_mode = ChunkCompileMode::PerChunk;
            probe_1a = eval_or_stop!('search, leg_idx, 2, a_star, active_mode, true);
        }

        if let Some(ref p1a) = probe_1a {
            if p1a.sim.ok && p1a.sim.gross_profit_wei > gross_trigger_floor {
                triggered_legs.push((leg_idx, active_mode, p1a.sim.gross_profit_wei));
                continue;
            }
        }

        // Probe 1B: N = 2 at total = 2 * A* (each chunk = A*).
        // Detects per-call-capped pools (and linear-edge quadratic pools) where 2*A* lifts BOTH
        // gross and post-gas net profit strictly above single-call optimum!
        // Only fall back to `PerChunk` on 1B if 1A had NOT already proved `HoistedPush` valid.
        let p1a_succeeded = probe_1a.as_ref().is_some_and(|p| p.sim.ok);
        if let Some(amt_2x) = two_a_star.filter(|&v| v > a_star) {
            let mut probe_1b = eval_or_stop!('search, leg_idx, 2, amt_2x, active_mode, true);
            if !p1a_succeeded
                && probe_1b.as_ref().is_none_or(|p| !p.sim.ok)
                && active_mode == ChunkCompileMode::HoistedPush
            {
                active_mode = ChunkCompileMode::PerChunk;
                probe_1b = eval_or_stop!('search, leg_idx, 2, amt_2x, active_mode, true);
            }
            if let Some(ref p1b) = probe_1b {
                if p1b.is_valid_within_gas(cfg.max_total_gas)
                    && p1b.net_wei > single_net_wei
                    && p1b.sim.gross_profit_wei > gross_trigger_floor
                {
                    triggered_legs.push((leg_idx, active_mode, p1b.sim.gross_profit_wei));
                }
            }
        }
    }

    if triggered_legs.is_empty() {
        return Ok(None);
    }

    // Optimize the strongest triggered leg first (highest Stage 1 gross lift).
    triggered_legs.sort_by(|a, b| b.2.cmp(&a.2).then_with(|| a.0.cmp(&b.0)));
    let (target_leg_idx, active_mode, _) = triggered_legs[0];

    // =========================================================================
    // Stage 2: Bounded joint search over (chunk_count, total_amount_in)
    // =========================================================================
    let n_mid = effective_max_chunks.clamp(MIN_BLACKBOX_CHUNKS, 8);

    // Anytime warm-up at `N = 4` before jumping to `n_mid = 8`: ensures tight wall budgets
    // capture a high-value 4-chunk winner even if `N = 8` hits `cancelled_or_deadline_expired`.
    if n_mid > 4 && effective_max_chunks >= 4 {
        let warmup_amt = two_a_star.unwrap_or(a_star);
        let _ = eval_or_stop!('search, target_leg_idx, 4, warmup_amt, active_mode, false);
    }

    // Phase 2A: Discover optimal total volume `T_best` at `N_mid`.
    let mut best_t_at_mid: Option<(U256, i128)> = None;
    let update_mid =
        |best: &mut Option<(U256, i128)>, amt: U256, ev: &Option<EvaluatedPoint>| {
            if let Some(ref p) = ev {
                if p.is_valid_within_gas(cfg.max_total_gas)
                    && best.is_none_or(|(_, prev_net)| p.net_wei > prev_net)
                {
                    *best = Some((amt, p.net_wei));
                }
            }
        };

    let mut last_valid_mid_net: Option<i128> = None;
    let mut last_t_probed = a_star;
    let mut t_hit_upper_wall = false;

    for mult in [2u64, 3, 4] {
        let Some(raw_amt) = mul_div_u256(a_star, mult, 1) else {
            break;
        };
        let amt = clamp_amount(raw_amt, input.max_total_amount_in);
        if amt <= last_t_probed && mult > 2 {
            break;
        }
        let ev = eval_or_stop!('search, target_leg_idx, n_mid, amt, active_mode, false);
        update_mid(&mut best_t_at_mid, amt, &ev);
        let cur_net = ev
            .as_ref()
            .filter(|p| p.is_valid_within_gas(cfg.max_total_gas))
            .map(|p| p.net_wei);
        if let (Some(prev), Some(cur)) = (last_valid_mid_net, cur_net) {
            if cur <= prev {
                last_t_probed = amt;
                t_hit_upper_wall = false;
                break;
            }
            if mult == 4 {
                t_hit_upper_wall = true;
            }
        } else if cur_net.is_none() && last_valid_mid_net.is_some() {
            last_t_probed = amt;
            t_hit_upper_wall = false;
            break;
        }
        if cur_net.is_some() {
            last_valid_mid_net = cur_net;
        }
        last_t_probed = amt;
    }

    // Adaptive upper-wall expansion if profit was still strictly climbing at `4 * A*`
    // (e.g., coarse `A*` smaller than single peak, or per-call-capped pool with deep opposite AMM).
    if t_hit_upper_wall {
        let mut grow_amt = last_t_probed;
        for _ in 0..3 {
            let Some(next_raw) = mul_div_u256(grow_amt, 3, 2) else {
                break;
            };
            let next_amt = clamp_amount(next_raw, input.max_total_amount_in);
            if next_amt <= grow_amt {
                break;
            }
            let prev_best_net = best_t_at_mid.map_or(i128::MIN, |(_, n)| n);
            let ev = eval_or_stop!('search, target_leg_idx, n_mid, next_amt, active_mode, false);
            update_mid(&mut best_t_at_mid, next_amt, &ev);
            grow_amt = next_amt;
            let improved = ev
                .as_ref()
                .is_some_and(|p| p.is_valid_within_gas(cfg.max_total_gas) && p.net_wei > prev_best_net);
            if !improved {
                break;
            }
        }
    }

    // Lower-volume check if `2 * A*` reverted or lost to `A*` (tight opposite-AMM regime).
    if best_t_at_mid.is_none()
        || best_t_at_mid.is_some_and(|(t, n)| {
            mul_div_u256(a_star, 2, 1)
                .is_some_and(|v| t == clamp_amount(v, input.max_total_amount_in))
                && n <= single_net_wei
        })
    {
        let ev_1x = eval_or_stop!('search, target_leg_idx, n_mid, a_star, active_mode, false);
        update_mid(&mut best_t_at_mid, a_star, &ev_1x);
        if let Some(amt_15x) =
            mul_div_u256(a_star, 3, 2).map(|v| clamp_amount(v, input.max_total_amount_in))
        {
            if amt_15x > a_star {
                let ev_15 = eval_or_stop!('search, target_leg_idx, n_mid, amt_15x, active_mode, false);
                update_mid(&mut best_t_at_mid, amt_15x, &ev_15);
            }
        }
    }

    let t_anchor_mid = best_t_at_mid.map_or(a_star, |(t, _)| t);

    // Phase 2B: Sweep chunk count `N` across coarse frontier `[4, 6, 8, 12, 16, 20, 24, 32]`.
    let mut best_n = n_mid;
    let mut best_t = t_anchor_mid;
    let mut best_stage2_net = best_t_at_mid.map_or(i128::MIN, |(_, n)| n);

    let update_stage2_best = |best_n_ref: &mut usize,
                              best_t_ref: &mut U256,
                              best_net_ref: &mut i128,
                              n: usize,
                              amt: U256,
                              ev: &Option<EvaluatedPoint>|
     -> bool {
        if let Some(ref p) = ev {
            if p.is_valid_within_gas(cfg.max_total_gas) && p.net_wei > *best_net_ref {
                *best_net_ref = p.net_wei;
                *best_n_ref = n;
                *best_t_ref = amt;
                return true;
            }
        }
        false
    };

    // Sweep upward (`12`, `16`, `20`, `24`, `32`) testing BOTH fixed volume `t_anchor` AND
    // proportionally scaled volume `clamp_amount(t_anchor * n_up / prev_best_n_or_mid, cap)` at
    // every ladder step (even when `n_mid = 8` flattened before `4 * A*`, quadratic-reset pools
    // frequently surge when `N` and `T` scale together across `16..=32`), dynamically advancing
    // `(t_anchor, prev_best_n)` while preserving gas ceiling and net-profit-drop early stop.
    let mut t_anchor = t_anchor_mid;
    let mut prev_best_n = n_mid;
    for &n_up in &[12usize, 16, 20, 24, 32] {
        if n_up <= n_mid || n_up > effective_max_chunks {
            continue;
        }
        let step_t_anchor = t_anchor;
        let step_n_anchor = prev_best_n.max(1);
        let ev_fixed = eval_or_stop!('search, target_leg_idx, n_up, step_t_anchor, active_mode, false);
        let improved_fixed = update_stage2_best(
            &mut best_n,
            &mut best_t,
            &mut best_stage2_net,
            n_up,
            step_t_anchor,
            &ev_fixed,
        );

        let fixed_gas_over = ev_fixed
            .as_ref()
            .is_some_and(|p| p.sim.gas_used > cfg.max_total_gas);

        let mut improved_scaled = false;
        let mut scaled_gas_over = false;
        if !fixed_gas_over {
            if let Some(t_scaled) = mul_div_u256(step_t_anchor, n_up as u64, step_n_anchor as u64)
                .map(|v| clamp_amount(v, input.max_total_amount_in))
            {
                if t_scaled > step_t_anchor {
                    let ev_scaled =
                        eval_or_stop!('search, target_leg_idx, n_up, t_scaled, active_mode, false);
                    scaled_gas_over = ev_scaled
                        .as_ref()
                        .is_some_and(|p| p.sim.gas_used > cfg.max_total_gas);
                    improved_scaled = update_stage2_best(
                        &mut best_n,
                        &mut best_t,
                        &mut best_stage2_net,
                        n_up,
                        t_scaled,
                        &ev_scaled,
                    );
                }
            }
        }

        if improved_fixed || improved_scaled {
            t_anchor = best_t;
            prev_best_n = best_n;
        }

        if fixed_gas_over || (scaled_gas_over && !improved_fixed) || (!improved_fixed && !improved_scaled) {
            break;
        }
    }

    // Sweep downward (`6`, `4`) from `n_mid` around `t_anchor_mid` with early stop once net profit falls.
    for &n_dn in &[6usize, 4] {
        if n_dn >= n_mid || n_dn < MIN_BLACKBOX_CHUNKS {
            continue;
        }
        let ev_dn = eval_or_stop!('search, target_leg_idx, n_dn, t_anchor_mid, active_mode, false);
        let improved = update_stage2_best(
            &mut best_n,
            &mut best_t,
            &mut best_stage2_net,
            n_dn,
            t_anchor,
            &ev_dn,
        );
        if !improved {
            break;
        }
    }

    // Phase 2C: Local refinement around winning `(best_n, best_t)`:
    // 1) Test `best_n - 1` and `best_n + 1` at `best_t`.
    let n_center = best_n;
    let t_center = best_t;
    for cand_n in [n_center.saturating_sub(1), n_center.saturating_add(1)] {
        if cand_n >= MIN_BLACKBOX_CHUNKS && cand_n <= effective_max_chunks && cand_n != n_center {
            let ev = eval_or_stop!('search, target_leg_idx, cand_n, t_center, active_mode, false);
            update_stage2_best(
                &mut best_n,
                &mut best_t,
                &mut best_stage2_net,
                cand_n,
                t_center,
                &ev,
            );
        }
    }

    // 2) Test `0.9 * best_t` and `1.1 * best_t` (plus one extra step if improving) at refined `best_n`.
    let n_final = best_n;
    let t_final_base = best_t;
    if let Some(t_low) = mul_div_u256(t_final_base, 9, 10) {
        if t_low < t_final_base {
            let ev = eval_or_stop!('search, target_leg_idx, n_final, t_low, active_mode, false);
            update_stage2_best(
                &mut best_n,
                &mut best_t,
                &mut best_stage2_net,
                n_final,
                t_low,
                &ev,
            );
        }
    }
    if let Some(t_hi) = mul_div_u256(t_final_base, 11, 10)
        .map(|v| clamp_amount(v, input.max_total_amount_in))
    {
        if t_hi > t_final_base {
            let ev = eval_or_stop!('search, target_leg_idx, n_final, t_hi, active_mode, false);
            if update_stage2_best(
                &mut best_n,
                &mut best_t,
                &mut best_stage2_net,
                n_final,
                t_hi,
                &ev,
            ) {
                if let Some(t_hi2) = mul_div_u256(t_final_base, 12, 10)
                    .map(|v| clamp_amount(v, input.max_total_amount_in))
                {
                    if t_hi2 > t_hi {
                        let ev2 =
                            eval_or_stop!('search, target_leg_idx, n_final, t_hi2, active_mode, false);
                        update_stage2_best(
                            &mut best_n,
                            &mut best_t,
                            &mut best_stage2_net,
                            n_final,
                            t_hi2,
                            &ev2,
                        );
                    }
                }
            }
        }
    }
    } // end 'search

    // =========================================================================
    // Strict Acceptance Gate: MUST strictly beat unchunked single-call net profit
    // AFTER full incremental gas by at least `cfg.min_improvement_wei`!
    // =========================================================================
    let Some(winner) = overall_best else {
        return Ok(None);
    };
    if !winner.is_valid_within_gas(cfg.max_total_gas) || winner.net_wei <= 0 {
        return Ok(None);
    }
    if winner.net_wei <= single_net_wei {
        return Ok(None);
    }
    let improvement_i128 = winner.net_wei.saturating_sub(single_net_wei);
    let Ok(improvement_wei) = u128::try_from(improvement_i128) else {
        return Ok(None);
    };
    if improvement_wei < cfg.min_improvement_wei {
        return Ok(None);
    }

    let total_amount_u256 =
        crate::settlement::bigint_to_u256_checked(&winner.compiled.total_amount_in)
            .ok_or_else(|| "chunked winner total_amount_in out of U256 bounds".to_string())?;
    let execute_calldata_hex = bytes_to_hex(&winner.compiled.calldata);

    Ok(Some(ChunkedCycleWinner {
        edge_ids: input.edge_ids.clone(),
        chunk_leg_idx: winner.compiled.chunk_leg_idx,
        chunk_count: winner.compiled.chunk_count,
        total_amount_in: total_amount_u256,
        gross_profit_wei: winner.sim.gross_profit_wei,
        gas_used: winner.sim.gas_used,
        pre_refund_inner_gas_used: winner.sim.pre_refund_inner_gas_used,
        pre_balance: winner.sim.pre_balance,
        post_balance: winner.sim.post_balance,
        net_profit_wei: winner.net_wei,
        single_net_profit_wei: single_net_wei,
        improvement_wei,
        execute_calldata: winner.compiled.calldata,
        execute_calldata_hex,
        profit_token: winner.compiled.profit_token,
        flash_token: winner.compiled.flash_token,
        funding_source: winner.compiled.funding_source,
        mode: winner.compiled.mode,
        used_hop0_flash_swap: winner.compiled.used_hop0_flash_swap,
        used_hoisted_push: winner.compiled.used_hoisted_push,
        used_direct_pipe: winner.compiled.used_direct_pipe,
        stage1_probes_run,
        stage2_probes_run,
    }))
}

/// Execution context for simulating compiled chunked calldata directly on local `RevmCoreInner`
/// (or a warm per-frame `R3aFrameSession`).
pub struct RevmChunkSimContext<'a> {
    pub revm_core: &'a RevmCoreInner,
    pub session: Option<&'a R3aFrameSession>,
    pub chain_id: u64,
    pub parent_hash: B256,
    pub target_env: &'a WireTargetEnv,
    pub blob_base_fee: Option<u128>,
    pub executor_address: Address,
    pub owner_address: Address,
    pub profit_token: Address,
    pub pre_balance_slot: Option<U256>,
    pub base_r3a_overrides: &'a [WireMdbxAccountOverride],
    pub required_code_bundle_ids: &'a [WireBundleId],
    pub gas_limit: u64,
    pub deadline_ms: u64,
    pub cancel_flag: Option<&'a AtomicBool>,
    pub priority_tier: ComputePriorityTier,
    pub stream_weight: u32,
}

/// Simulates a single [`CompiledChunkedCycle`] against local MDBX/SQLite REVM via
/// `WireMdbxR3aCycleBody::ExplicitCalls`, returning measured gross profit and gas used.
pub fn simulate_chunked_calldata_on_revm(
    ctx: &RevmChunkSimContext<'_>,
    compiled: &CompiledChunkedCycle,
    clock: &dyn RuntimeClock,
) -> Result<ChunkProbeSimResult, String> {
    let remaining_ms = if ctx.deadline_ms > 0 {
        Some(ctx.deadline_ms.saturating_sub(clock.now_unix_ms()).max(1))
    } else {
        None
    };
    let gas_limit = ctx
        .gas_limit
        .max(DEFAULT_BLACKBOX_CHUNK_MAX_GAS.saturating_add(400_000));

    let req = WireMdbxR3aReq {
        chain_id: ctx.chain_id,
        parent_hash: ctx.parent_hash,
        target_env: ctx.target_env.clone(),
        blob_base_fee: ctx.blob_base_fee,
        required_code_bundle_ids: ctx.required_code_bundle_ids.to_vec(),
        state_overrides: ctx.base_r3a_overrides.to_vec(),
        cycles: vec![WireMdbxR3aCycleInput {
            id: Some(format!(
                "c15_2_chunk_l{}_n{}",
                compiled.chunk_leg_idx, compiled.chunk_count
            )),
            profit_token: ctx.profit_token,
            executor: ctx.executor_address,
            owner: ctx.owner_address,
            pre_balance_slot: ctx.pre_balance_slot,
            gas_limit,
            gas_price: None,
            value: U256::ZERO,
            max_amount_in: None,
            state_overrides: Vec::new(),
            conflict_resources: Vec::new(),
            run_full_coarse_grid: None,
            body: WireMdbxR3aCycleBody::ExplicitCalls(vec![WireR3aExplicitCall {
                amount: Some(WireR3aAmount::Text(compiled.total_amount_in.to_string())),
                data: Bytes::from(compiled.calldata.clone()),
                value: Some(U256::ZERO),
                gas_limit: Some(gas_limit),
                gas_price: None,
            }]),
        }],
        max_threads: Some(1),
        deadline_ms_from_now: remaining_ms,
        two_stage: None,
    };

    let hint = mev_revm::FlatExecHint::r3a()
        .with_tier(ctx.priority_tier)
        .with_stream_weight(ctx.stream_weight.max(DEFAULT_STREAM_WEIGHT));
    let fused = mev_revm::with_flat_exec_hint(hint, || {
        if let Some(sess) = ctx.session {
            ctx.revm_core
                .verify_final_tx_on_session(sess, &req, ctx.cancel_flag)
        } else {
            ctx.revm_core
                .run_final_tx_verify_inproc_with_cancel(&req, ctx.cancel_flag)
        }
    })
    .map_err(|e| format!("revm_chunk_probe_error:{e}"))?;
    let resp = fused.r3a;

    if resp.cancelled {
        return Err("cancelled_or_deadline_expired".to_string());
    }
    if !resp.ok || resp.stale_tip {
        return Ok(ChunkProbeSimResult {
            ok: false,
            gross_profit_wei: 0,
            gas_used: 0,
            pre_refund_inner_gas_used: None,
            pre_balance: U256::ZERO,
            post_balance: U256::ZERO,
            evm_error: resp.fallback_reason.or_else(|| Some("revm_not_ok".to_string())),
        });
    }
    let Some(trial) = resp.cycles.first().and_then(|c| c.trials.first()) else {
        return Ok(ChunkProbeSimResult {
            ok: false,
            gross_profit_wei: 0,
            gas_used: 0,
            pre_refund_inner_gas_used: None,
            pre_balance: U256::ZERO,
            post_balance: U256::ZERO,
            evm_error: Some("missing_chunk_trial".to_string()),
        });
    };
    let Some(exec) = trial.exec.as_ref() else {
        return Ok(ChunkProbeSimResult {
            ok: false,
            gross_profit_wei: 0,
            gas_used: 0,
            pre_refund_inner_gas_used: None,
            pre_balance: U256::ZERO,
            post_balance: U256::ZERO,
            evm_error: trial.evm_error.clone(),
        });
    };
    let ok = trial.ok && exec.status_ok && !exec.gross_profit_negative;
    let gross_profit_wei = if ok {
        u128::try_from(exec.gross_profit_abs).unwrap_or(u128::MAX)
    } else {
        0
    };
    Ok(ChunkProbeSimResult {
        ok,
        gross_profit_wei,
        gas_used: exec.gas_used,
        pre_refund_inner_gas_used: exec.pre_refund_inner_gas_used,
        pre_balance: exec.pre_balance,
        post_balance: exec.post_balance,
        evm_error: if ok { None } else { trial.evm_error.clone() },
    })
}

/// Settled `V5Dynamic0x17` output produced from a [`ChunkedCycleWinner`].
#[derive(Debug, Clone)]
pub struct SettledChunkedCycle {
    pub decision: SettledExecutionDecision,
    pub sweep_calldata_hex: String,
    pub sweep_mode: WethSweepEncodingMode,
}

/// Settles a [`ChunkedCycleWinner`] through `settle_verified_execution` (`V5Dynamic0x17`).
#[allow(clippy::too_many_arguments)]
pub fn settle_chunked_cycle_winner(
    winner: &ChunkedCycleWinner,
    executor_hex: &str,
    owner_hex: &str,
    next_base_fee_wei: u128,
    bribe_bps: u64,
    min_net_profit_wei: u128,
    wallet_balance_wei: U256,
    pre_weth_balance_wei: Option<U256>,
) -> Result<Option<SettledChunkedCycle>, String> {
    let weth_input = WethPaymentInput {
        raw_swap_gas_used: BigInt::from(winner.gas_used),
        next_base_fee: BigInt::from(next_base_fee_wei),
        gross_profit_weth: BigInt::from(winner.gross_profit_wei),
        simulated_profit_weth: None,
        min_net_profit_wei: BigInt::from(min_net_profit_wei),
        bribe_bps: BigInt::from(bribe_bps),
        wallet_balance: u256_to_bigint(wallet_balance_wei),
        wallet_floor_wei: None,
        pre_weth_balance: pre_weth_balance_wei.map(u256_to_bigint),
        execute_calldata_hex: winner.execute_calldata_hex.clone(),
        native_sweep_supported: true,
        fast_v3_sweep_supported: true,
        dynamic_share_sweep_supported: Some(true),
        prefer_dynamic_share_sweep: Some(true),
        pre_refund_inner_gas_used: winner.pre_refund_inner_gas_used.map(BigInt::from),
        share_bps: None,
        allow_priority_fee_auto_select: Some(true),
        use_raw_entry: Some(true),
        require_dynamic_share_sweep: Some(false),
        multi_cycle_survival: None,
    };
    let payment_input = ExecutionPaymentInput {
        profit_token: WETH_ADDRESS_HEX.to_string(),
        weth_input,
    };
    let Some(decision) = settle_verified_execution(&payment_input)? else {
        return Ok(None);
    };
    let Some(ref wp) = decision.weth_payment else {
        return Ok(None);
    };
    let encoded = encode_weth_payment(wp, executor_hex, owner_hex)?;
    Ok(Some(SettledChunkedCycle {
        decision,
        sweep_calldata_hex: encoded.calldata_hex,
        sweep_mode: encoded.mode,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use mev_botvm::constants::{
        ADDR_USDC, ADDR_WETH, BOTVM_V4_DYNAMIC_OPCODES_MAGIC_HEX,
        BOTVM_V5_DYNAMIC_SWEEP_MAGIC_HEX,
    };
    use mev_botvm::encoder::{address_to_bytes, bytes_to_hex};
    use mev_botvm::execution_policy::{CompiledExecutionLeg, ExecutionLegSession};
    use mev_botvm::route_compiler::{FundingChoice, RouteEdgeDescriptor};
    use mev_botvm::runtime_amount_program::{
        CallPatchSpec, RuntimeAmountProgram, RuntimeCallSpec,
    };
    use mev_botvm::template_cache::CycleTemplateCache;
    use std::sync::Arc;

    const EXECUTOR: &str = "0xc02fc3e648d963f146f60bceb3c5a5488eb333e9";
    const OWNER: &str = "0xb8578b6de173c8554ff0390db5a7effa567dda3c";
    const POOL_0: &str = "0x1111111111111111111111111111111111111111";
    const POOL_1: &str = "0x2222222222222222222222222222222222222222";

    struct DummyLegSession {
        legs: BTreeMap<String, CompiledExecutionLeg>,
    }

    impl ExecutionLegSession for DummyLegSession {
        fn executor(&self) -> &str {
            EXECUTOR
        }
        fn is_prepared(&self, edge_id: &str) -> bool {
            self.legs.contains_key(edge_id)
        }
        fn prepare_edges(&self, _edge_ids: &[String]) -> Result<usize, String> {
            Ok(self.legs.len())
        }
        fn execution_variant_ids(&self, _edge_id: &str) -> Vec<String> {
            vec!["default".to_string()]
        }
        fn compile_execution_leg(
            &self,
            edge_id: &str,
            _executor: &str,
            _variant_id: Option<&str>,
        ) -> Option<CompiledExecutionLeg> {
            self.legs.get(edge_id).cloned()
        }
    }

    fn build_mock_push_leg(token_in: &str, token_out: &str, pool: &str) -> CompiledExecutionLeg {
        let mut xfer = vec![0u8; 68];
        xfer[0..4].copy_from_slice(&[0xa9, 0x05, 0x9c, 0xbb]);
        xfer[16..36].copy_from_slice(&address_to_bytes(pool).expect("pool"));
        let mut swap = vec![0u8; 100];
        swap[0..4].copy_from_slice(&[0xde, 0xad, 0xbe, 0xef]);
        swap[16..36].copy_from_slice(&address_to_bytes(token_in).expect("tin"));
        swap[48..68].copy_from_slice(&address_to_bytes(token_out).expect("tout"));

        let mut p = RuntimeAmountProgram::new();
        p.call(
            token_in,
            &xfer,
            &RuntimeCallSpec {
                patches: vec![CallPatchSpec { offset: 36, reg: 0 }],
                ..RuntimeCallSpec::default()
            },
        )
        .expect("xfer");
        p.call(
            pool,
            &swap,
            &RuntimeCallSpec {
                patches: vec![CallPatchSpec { offset: 68, reg: 0 }],
                ..RuntimeCallSpec::default()
            },
        )
        .expect("swap");
        let bytes = p.bytes().expect("bytes");
        CompiledExecutionLeg {
            token_in: token_in.to_string(),
            token_out: token_out.to_string(),
            program_hex: bytes_to_hex(&bytes),
            program: bytes,
            input_mode: None,
            variant_id: Some("mock".to_string()),
            is_dynamic_signed: false,
            used_rate_fallback: false,
        }
    }

    fn build_test_compiler() -> BackrunRouteCompiler {
        let weth = format!("{ADDR_WETH:#x}");
        let usdc = format!("{ADDR_USDC:#x}");
        let mut legs = BTreeMap::new();
        legs.insert("e0".to_string(), build_mock_push_leg(&weth, &usdc, POOL_0));
        legs.insert("e1".to_string(), build_mock_push_leg(&usdc, &weth, POOL_1));

        let v5_code = format!(
            "0x6000{BOTVM_V4_DYNAMIC_OPCODES_MAGIC_HEX}{BOTVM_V5_DYNAMIC_SWEEP_MAGIC_HEX}"
        );
        let mut compiler = BackrunRouteCompiler::new(
            EXECUTOR.to_string(),
            OWNER.to_string(),
            Some(v5_code),
            true,
            Arc::new(DummyLegSession { legs }),
            Arc::new(CycleTemplateCache::new(16)),
        );
        compiler.register_edge(RouteEdgeDescriptor {
            edge_id: "e0".to_string(),
            pool_address: POOL_0.to_string(),
            token_in: weth.clone(),
            token_out: usdc.clone(),
            instance_key: "p0".to_string(),
            resources: vec!["p0".to_string()],
            conflict_resources: vec!["p0".to_string()],
            leaves_standing_position: false,
            is_dynamic_rfq: false,
            is_credit: false,
        });
        compiler.register_edge(RouteEdgeDescriptor {
            edge_id: "e1".to_string(),
            pool_address: POOL_1.to_string(),
            token_in: usdc,
            token_out: weth.clone(),
            instance_key: "p1".to_string(),
            resources: vec!["p1".to_string()],
            conflict_resources: vec!["p1".to_string()],
            leaves_standing_position: false,
            is_dynamic_rfq: false,
            is_credit: false,
        });
        compiler.register_funding(
            &weth,
            FundingChoice::morpho_default(BigInt::from(500_000_000_000_000_000_000u128)),
        );
        compiler
    }

    #[test]
    fn normal_integral_amm_has_zero_false_positives() {
        let compiler = build_test_compiler();
        let cfg = BlackBoxChunkConfig::default();

        // Standard path-independent integral AMM: gross(T) = s * T - b * T^2 regardless of N!
        // Peak at A* = 3.0 WETH -> gross = 0.00018 WETH = 180 uETH.
        let integral_gross = |total_weth: f64| -> u128 {
            let g = 120e-6 * total_weth - 20e-6 * total_weth * total_weth;
            if g > 0.0 {
                (g * 1e18) as u128
            } else {
                0
            }
        };
        let a_star = U256::from(3_000_000_000_000_000_000u128);
        let single_gross = integral_gross(3.0);

        let input = BlackBoxChunkProbeInput {
            edge_ids: vec!["e0".to_string(), "e1".to_string()],
            single_optimal_amount_in: a_star,
            single_gross_wei: single_gross,
            single_gas_used: 240_000,
            base_fee_wei: 120_000_000,
            profit_tail_edge_id: None,
            max_total_amount_in: None,
        };

        let mut probes = 0usize;
        let winner = optimize_blackbox_chunked_cycle(&cfg, &compiler, &input, |compiled| {
            probes += 1;
            let amt_u128 = u128::try_from(&compiled.total_amount_in).unwrap_or(0);
            let amt_weth = amt_u128 as f64 / 1e18;
            let g = integral_gross(amt_weth);
            Ok(ChunkProbeSimResult {
                ok: g > 0,
                gross_profit_wei: g,
                gas_used: 240_000 + (compiled.chunk_count as u64 - 1) * 38_000,
                pre_refund_inner_gas_used: None,
                pre_balance: U256::ZERO,
                post_balance: U256::from(g),
                evm_error: None,
            })
        })
        .expect("probe ok");

        assert!(winner.is_none(), "normal integral AMM must NEVER trigger chunking");
        assert!(probes <= 4, "normal 2-hop AMM must exit in <= 4 probes, ran {probes}");
    }

    #[test]
    fn quadratic_per_call_reset_amm_triggers_and_beats_single_call_after_gas() {
        let compiler = build_test_compiler();
        let cfg = BlackBoxChunkConfig::default();
        let base_fee: u128 = 121_121_791;

        // Generic quadratic per-call-reset model on leg 1 ONLY:
        //   hop0 (leg 0) has small linear price impact: slope b = 1.90e-6 WETH / WETH^2
        //   hop1 (leg 1) has quadratic per-call slippage that resets each call:
        //     for N chunks of size a = T/N: total leg1 slippage = N * c * a^2 = (c / N) * T^2
        //     with s = 64e-6 WETH/WETH, c = 7.4e-6 WETH/WETH^2.
        //   Single call (N=1) peaks at T* = s / (2*(b+c)) = 3.44 WETH -> gross = 0.110 mE.
        //   At N=12, T = 13.75 WETH -> gross ~ 0.40 mE, net ~ 0.31 mE >> 0.08 mE single!
        let eval_quad = |leg_idx: usize, n: usize, total_weth: f64| -> (bool, u128, u64) {
            let eff_n = if leg_idx == 1 { n as f64 } else { 1.0 };
            let s = 64.0e-6;
            let b = 1.90e-6;
            let c = 7.40e-6;
            // Revert if per-call size exceeds 8 WETH on leg 1.
            let chunk_leg1 = total_weth / eff_n;
            if chunk_leg1 > 8.0 {
                return (false, 0, 250_000);
            }
            let g = s * total_weth - (b + c / eff_n) * total_weth * total_weth;
            let gas = 240_000 + ((n - 1) as u64) * 39_000;
            if g > 0.0 {
                (true, (g * 1e18) as u128, gas)
            } else {
                (false, 0, gas)
            }
        };

        let (_, single_gross, single_gas) = eval_quad(1, 1, 3.44);
        let input = BlackBoxChunkProbeInput {
            edge_ids: vec!["e0".to_string(), "e1".to_string()],
            single_optimal_amount_in: U256::from(3_440_000_000_000_000_000u128),
            single_gross_wei: single_gross,
            single_gas_used: single_gas,
            base_fee_wei: base_fee,
            profit_tail_edge_id: None,
            max_total_amount_in: None,
        };

        let winner = optimize_blackbox_chunked_cycle(&cfg, &compiler, &input, |compiled| {
            let amt_u128 = u128::try_from(&compiled.total_amount_in).unwrap_or(0);
            let amt_weth = amt_u128 as f64 / 1e18;
            let (ok, g, gas) = eval_quad(compiled.chunk_leg_idx, compiled.chunk_count, amt_weth);
            Ok(ChunkProbeSimResult {
                ok,
                gross_profit_wei: g,
                gas_used: gas,
                pre_refund_inner_gas_used: Some(gas),
                pre_balance: U256::from(1_000_000u64),
                post_balance: U256::from(1_000_000u64) + U256::from(g),
                evm_error: if ok { None } else { Some("revert".to_string()) },
            })
        })
        .expect("probe ok")
        .expect("quadratic per-call-reset pool MUST trigger chunking");

        assert_eq!(winner.chunk_leg_idx, 1);
        assert!(winner.chunk_count >= 8 && winner.chunk_count <= MAX_BLACKBOX_CHUNKS);
        assert!(winner.gas_used <= cfg.max_total_gas);
        assert!(
            winner.net_profit_wei > winner.single_net_profit_wei * 3,
            "chunked net {} should be >3x single net {}",
            winner.net_profit_wei,
            winner.single_net_profit_wei
        );

        // Settle through production `settle_verified_execution` (`V5Dynamic0x17`)!
        let settled = settle_chunked_cycle_winner(
            &winner,
            EXECUTOR,
            OWNER,
            base_fee,
            9_900,
            1_000_000_000_000,
            U256::from(5_000_000_000_000_000_000u128),
            Some(U256::from(1_000_000u64)),
        )
        .expect("settle ok")
        .expect("settled");
        assert_eq!(settled.sweep_mode, WethSweepEncodingMode::V5Dynamic0x17);
        assert!(settled.decision.coinbase_bid_wei > BigInt::from(280_000_000_000_000u128));
    }

    #[test]
    fn per_call_capped_pool_triggers_stage1b_and_scales_chunks() {
        let compiler = build_test_compiler();
        let cfg = BlackBoxChunkConfig::default();
        let base_fee: u128 = 100_000_000;

        // Pool on leg 0 has a hard per-call cap of 1.0 WETH (reverts above 1.05 WETH per call),
        // flat spread 80 uETH per WETH up to 10 WETH total.
        let eval_capped = |leg_idx: usize, n: usize, total_weth: f64| -> (bool, u128, u64) {
            let per_call_leg0 = if leg_idx == 0 {
                total_weth / (n as f64)
            } else {
                total_weth
            };
            let gas = 220_000 + ((n - 1) as u64) * 35_000;
            if per_call_leg0 > 1.05 {
                return (false, 0, gas);
            }
            let g = 80e-6 * total_weth - 3.5e-6 * total_weth * total_weth;
            if g > 0.0 {
                (true, (g * 1e18) as u128, gas)
            } else {
                (false, 0, gas)
            }
        };

        let (_, single_gross, single_gas) = eval_capped(0, 1, 1.0);
        let input = BlackBoxChunkProbeInput {
            edge_ids: vec!["e0".to_string(), "e1".to_string()],
            single_optimal_amount_in: U256::from(1_000_000_000_000_000_000u128),
            single_gross_wei: single_gross,
            single_gas_used: single_gas,
            base_fee_wei: base_fee,
            profit_tail_edge_id: None,
            max_total_amount_in: None,
        };

        let winner = optimize_blackbox_chunked_cycle(&cfg, &compiler, &input, |compiled| {
            let amt_u128 = u128::try_from(&compiled.total_amount_in).unwrap_or(0);
            let amt_weth = amt_u128 as f64 / 1e18;
            let (ok, g, gas) = eval_capped(compiled.chunk_leg_idx, compiled.chunk_count, amt_weth);
            Ok(ChunkProbeSimResult {
                ok,
                gross_profit_wei: g,
                gas_used: gas,
                pre_refund_inner_gas_used: None,
                pre_balance: U256::ZERO,
                post_balance: U256::from(g),
                evm_error: None,
            })
        })
        .expect("probe ok")
        .expect("per-call-capped pool MUST trigger Stage 1B");

        assert_eq!(winner.chunk_leg_idx, 0);
        assert!(winner.chunk_count >= 4);
        assert!(winner.improvement_wei > 200_000_000_000_000);
    }

    #[test]
    fn quadratic_reset_flattening_at_n8_scales_synchronously_past_16_within_2_6m_gas() {
        let compiler = build_test_compiler();
        let cfg = BlackBoxChunkConfig::default();
        assert_eq!(cfg.max_chunks, 32);
        assert_eq!(cfg.max_total_gas, 2_600_000);
        let base_fee: u128 = 50_000_000; // 0.05 gwei

        // Goliath-style quadratic-reset pool paired with a deep opposite public AMM:
        // - At N=1:  b + c = 100e-6       -> T*(1)  = 1.00 W, G*(1)  = 100 uETH
        // - At N=8:  b + c/8^0.6 = 31.6e-6 -> T*(8)  = 3.16 W (3*A*=3.0 beats 4*A*=4.0 -> t_hit_upper_wall=false!)
        // - At N=16: b + c/16^0.6 = 22.2e-6 -> T*(16) = 4.51 W, G*(16) = 451 uETH, gas = 1.14M
        // - At N=24: b + c/24^0.6 = 18.3e-6 -> T*(24) = 5.47 W, G*(24) = 547 uETH, gas = 1.62M
        // - At N=32: b + c/32^0.6 = 16.0e-6 -> T*(32) = 6.25 W, G*(32) = 625 uETH, gas = 2.10M
        let eval_goliath_sync = |leg_idx: usize, n: usize, total_weth: f64| -> (bool, u128, u64) {
            let eff_n = if leg_idx == 1 { n as f64 } else { 1.0 };
            let s = 200.0e-6;
            let b = 4.0e-6;
            let c = 96.0e-6;
            let g = s * total_weth - (b + c / eff_n.powf(0.6)) * total_weth * total_weth;
            let gas = 240_000 + ((n - 1) as u64) * 60_000;
            if g > 0.0 {
                (true, (g * 1e18) as u128, gas)
            } else {
                (false, 0, gas)
            }
        };

        let (_, single_gross, single_gas) = eval_goliath_sync(1, 1, 1.0);
        // Verify precondition: at N=8, 3*A* strictly beats 4*A* (so Phase 2A does NOT hit upper wall!).
        let (_, g8_3x, gas8) = eval_goliath_sync(1, 8, 3.0);
        let (_, g8_4x, _) = eval_goliath_sync(1, 8, 4.0);
        assert!(
            signed_net_profit_wei(g8_3x, gas8, base_fee)
                > signed_net_profit_wei(g8_4x, gas8, base_fee),
            "N=8 must peak near 3*A* so t_hit_upper_wall is false"
        );

        let a_star = U256::from(1_000_000_000_000_000_000u128);
        let input = BlackBoxChunkProbeInput {
            edge_ids: vec!["e0".to_string(), "e1".to_string()],
            single_optimal_amount_in: a_star,
            single_gross_wei: single_gross,
            single_gas_used: single_gas,
            base_fee_wei: base_fee,
            profit_tail_edge_id: None,
            max_total_amount_in: None,
        };

        let winner = optimize_blackbox_chunked_cycle(&cfg, &compiler, &input, |compiled| {
            let amt_u128 = u128::try_from(&compiled.total_amount_in).unwrap_or(0);
            let amt_weth = amt_u128 as f64 / 1e18;
            let (ok, g, gas) =
                eval_goliath_sync(compiled.chunk_leg_idx, compiled.chunk_count, amt_weth);
            Ok(ChunkProbeSimResult {
                ok,
                gross_profit_wei: g,
                gas_used: gas,
                pre_refund_inner_gas_used: Some(gas),
                pre_balance: U256::ZERO,
                post_balance: U256::from(g),
                evm_error: None,
            })
        })
        .expect("probe ok")
        .expect("must discover >16 chunk synchronized scaling winner");

        assert_eq!(winner.chunk_leg_idx, 1);
        assert!(
            winner.chunk_count > 16 && winner.chunk_count <= 32,
            "expected >16 chunks, got {}",
            winner.chunk_count
        );
        assert!(
            winner.total_amount_in > U256::from(4_000_000_000_000_000_000u128),
            "synchronized scaling must grow total_amount_in past 4*A*, got {}",
            winner.total_amount_in
        );
        assert!(
            winner.gas_used > 1_200_000 && winner.gas_used <= 2_600_000,
            "expected gas in (1.2M, 2.6M], got {}",
            winner.gas_used
        );

        // Gas ceiling protection: capping `max_total_gas = 1_200_000` must early-stop <= 1_200_000.
        let tight_cfg = BlackBoxChunkConfig {
            max_total_gas: 1_200_000,
            ..cfg
        };
        let capped_winner =
            optimize_blackbox_chunked_cycle(&tight_cfg, &compiler, &input, |compiled| {
                let amt_u128 = u128::try_from(&compiled.total_amount_in).unwrap_or(0);
                let amt_weth = amt_u128 as f64 / 1e18;
                let (ok, g, gas) =
                    eval_goliath_sync(compiled.chunk_leg_idx, compiled.chunk_count, amt_weth);
                Ok(ChunkProbeSimResult {
                    ok,
                    gross_profit_wei: g,
                    gas_used: gas,
                    pre_refund_inner_gas_used: Some(gas),
                    pre_balance: U256::ZERO,
                    post_balance: U256::from(g),
                    evm_error: None,
                })
            })
            .expect("tight probe ok")
            .expect("tight winner");
        assert!(capped_winner.gas_used <= 1_200_000);
        assert!(winner.net_profit_wei > capped_winner.net_profit_wei);
    }

    #[test]
    fn anytime_soft_timeout_preserves_best_chunked_winner_instead_of_err() {
        let compiler = build_test_compiler();
        let cfg = BlackBoxChunkConfig::default();
        let base_fee: u128 = 100_000_000;

        // Quadratic per-call-reset model on leg 1: chunk=2 beats single, chunk=4 beats chunk=2.
        let eval_quad = |leg_idx: usize, n: usize, total_weth: f64| -> (bool, u128, u64) {
            let eff_n = if leg_idx == 1 { n as f64 } else { 1.0 };
            let s = 120.0e-6;
            let b = 2.0e-6;
            let c = 28.0e-6;
            let g = s * total_weth - (b + c / eff_n) * total_weth * total_weth;
            let gas = 240_000 + ((n - 1) as u64) * 38_000;
            if g > 0.0 {
                (true, (g * 1e18) as u128, gas)
            } else {
                (false, 0, gas)
            }
        };

        let (_, single_gross, single_gas) = eval_quad(1, 1, 2.0);
        let input = BlackBoxChunkProbeInput {
            edge_ids: vec!["e0".to_string(), "e1".to_string()],
            single_optimal_amount_in: U256::from(2_000_000_000_000_000_000u128),
            single_gross_wei: single_gross,
            single_gas_used: single_gas,
            base_fee_wei: base_fee,
            profit_tail_edge_id: None,
            max_total_amount_in: None,
        };

        // 1) Succeed on chunk=2..=4, then hit soft deadline on chunk=8 -> MUST return
        //    `Ok(Some(winner))` with `chunk_count == 4` (NOT `Err`)!
        let winner = optimize_blackbox_chunked_cycle(&cfg, &compiler, &input, |compiled| {
            if compiled.chunk_count >= 8 {
                return Err(SOFT_CANCEL_OR_DEADLINE_ERR.to_string());
            }
            let amt_u128 = u128::try_from(&compiled.total_amount_in).unwrap_or(0);
            let amt_weth = amt_u128 as f64 / 1e18;
            let (ok, g, gas) = eval_quad(compiled.chunk_leg_idx, compiled.chunk_count, amt_weth);
            Ok(ChunkProbeSimResult {
                ok,
                gross_profit_wei: g,
                gas_used: gas,
                pre_refund_inner_gas_used: Some(gas),
                pre_balance: U256::ZERO,
                post_balance: U256::from(g),
                evm_error: None,
            })
        })
        .expect("soft deadline must not fail with Err")
        .expect("anytime fallback must preserve chunk=4 winner");

        assert_eq!(winner.chunk_leg_idx, 1);
        assert_eq!(winner.chunk_count, 4);
        assert!(winner.net_profit_wei > winner.single_net_profit_wei);
        assert!(winner.improvement_wei >= cfg.min_improvement_wei);

        // 2) Immediate soft deadline before any valid chunked point -> clean `Ok(None)`.
        let empty = optimize_blackbox_chunked_cycle(&cfg, &compiler, &input, |_compiled| {
            Err(SOFT_CANCEL_OR_DEADLINE_ERR.to_string())
        })
        .expect("immediate soft deadline returns Ok(None)");
        assert!(empty.is_none());

        // 3) Real fatal infra error MUST still propagate immediately as `Err`.
        let fatal = optimize_blackbox_chunked_cycle(&cfg, &compiler, &input, |compiled| {
            if compiled.chunk_count >= 8 {
                return Err("revm_chunk_probe_error:fatal_db_io".to_string());
            }
            let amt_u128 = u128::try_from(&compiled.total_amount_in).unwrap_or(0);
            let amt_weth = amt_u128 as f64 / 1e18;
            let (ok, g, gas) = eval_quad(compiled.chunk_leg_idx, compiled.chunk_count, amt_weth);
            Ok(ChunkProbeSimResult {
                ok,
                gross_profit_wei: g,
                gas_used: gas,
                pre_refund_inner_gas_used: None,
                pre_balance: U256::ZERO,
                post_balance: U256::from(g),
                evm_error: None,
            })
        });
        assert!(
            matches!(fatal, Err(ref e) if e == "revm_chunk_probe_error:fatal_db_io"),
            "fatal infra error must propagate, got {fatal:?}"
        );
    }
}
