//! C15.1 (Path 1): Protocol-Agnostic Same-Nonce Scale-Down Safety Rung
//! (`100%` primary + `35%` fallback with distinct `replacementUuid` and `0x17` dynamic share sweep).
//!
//! Pure 100% black-box builder (`ZERO` protocol formulas!):
//! - Patches the winning single-cycle route at `scaled_amount = floor(primary_amount * scale_bps / 10_000)`
//!   via `BackrunRouteCompiler::compile_or_patch_cycle_amount` (1 µs O(1) template patch when a
//!   validated template is supplied).
//! - Measures the scaled calldata's exact black-box `(gross_profit_wei, gas_used,
//!   pre_refund_inner_gas_used, pre_balance)` directly on local REVM reusing the warm
//!   `R3aFrameSession`.
//! - Settles via `execution_settlement::evaluate_verified_settlement` (`settle_verified_execution`)
//!   with `require_dynamic_share_sweep = true` so the scaled rung receives its OWN exact
//!   `gasUsed`, `baseBilledGas`, `gasBudgetFloorWei`, `expectedInnerGas`, and verified
//!   `V5Dynamic0x17` calldata under a strictly disjoint `:scale{scale_bps}:` `logical_replacement_uuid`.
//! - Fail-closed: compile/patch errors, REVM reverts, stale tip, zero coinbase bid, net profit
//!   below `min_net_profit_wei`, non-`0x17` fallback, or final P0-11 REVM verification failure
//!   cleanly return `Ok(None)` (`ScaleDownRungOutcome::Skipped(_)`) without ever jeopardizing the
//!   primary `100%` wave!
//!
//! Hard invariants:
//! - `#![forbid(unsafe_code)]`
//! - ZERO protocol formulas
//! - ZERO `SystemTime::now()` (deadlines strictly via injected `RuntimeClock`)
//! - ZERO runtime `.unwrap()` / `.expect()`

#![forbid(unsafe_code)]

use std::time::Instant;

use alloy_primitives::U256;
use mev_botvm::{BackrunRouteCompiler, CachedCycleTemplate, CompiledCycleTemplateOnly};
use mev_contracts::{
    format_logical_replacement_uuid_for_scale_down, OpportunitySource, RuntimeClock, WaveCandidate,
};
use mev_revm::revm_core::{R3aFrameSession, RevmCoreInner};
use num_bigint::{BigInt, BigUint};

use super::coinbase_bribe::{WethSweepEncodingMode, WETH_ADDRESS_LOWER};
use super::execution_settlement::{
    self, ExecutionPaymentInput, VerifiedSettlementOutcome, WethPaymentInput,
};
use super::{
    assert_r3a_overrides_clean, bigint_to_u256_checked, bigint_to_u64_checked,
    decode_hex_calldata, evaluate_0x17_floor_payout, narrow_settlement_decision_economics,
    u256_to_bigint, SettlementAndPacker, SettlementCandidateInput, SettlementComputeContext,
    SettlementExecutionContext, SettledWaveEconomics, SettledWaveResult,
    WaveSettlementWinnerKind,
};

/// Default enable switch for C15.1 scale-down safety rung (`SEARCHER_SCALE_DOWN_ENABLED`).
pub const DEFAULT_SCALE_DOWN_ENABLED: bool = true;
/// Default target scale ratio in basis points (`3500` = 35%, `SEARCHER_SCALE_DOWN_BPS`).
pub const DEFAULT_SCALE_DOWN_BPS: u16 = 3_500;
/// Inclusive minimum valid scale ratio in basis points (`500` = 5%).
pub const SCALE_DOWN_BPS_MIN: u16 = 500;
/// Inclusive maximum valid scale ratio in basis points (`8500` = 85%).
pub const SCALE_DOWN_BPS_MAX: u16 = 8_500;
/// Default minimum primary gross profit in wei (`80 µETH`, `SEARCHER_SCALE_DOWN_MIN_GROSS_WEI`)
/// so tiny micro-arbs do not waste builder RPC quota.
pub const DEFAULT_SCALE_DOWN_MIN_PRIMARY_GROSS_WEI: u128 = 80_000_000_000_000;
/// Default minimum realized `scaled_amount / primary_amount` ratio in bps after floor division.
pub const DEFAULT_SCALE_DOWN_MIN_SCALED_RATIO_BPS: u16 = 250;

pub const ENV_SCALE_DOWN_ENABLED: &str = "SEARCHER_SCALE_DOWN_ENABLED";
pub const ENV_SCALE_DOWN_BPS: &str = "SEARCHER_SCALE_DOWN_BPS";
pub const ENV_SCALE_DOWN_MIN_GROSS_WEI: &str = "SEARCHER_SCALE_DOWN_MIN_GROSS_WEI";

const BPS_DENOMINATOR: u64 = 10_000;

/// Configuration for the C15.1 same-nonce scale-down safety rung ladder.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ScaleDownLadderConfig {
    /// Master enable switch (default `true`, env `SEARCHER_SCALE_DOWN_ENABLED`).
    pub enabled: bool,
    /// Target fraction of primary optimal `amountIn` in basis points
    /// (default `3500`, valid range `500..=8500`, env `SEARCHER_SCALE_DOWN_BPS`).
    pub scale_bps: u16,
    /// Minimum primary gross profit in wei required to emit a scale-down rung
    /// (default `80_000_000_000_000` = `80 µETH`, env `SEARCHER_SCALE_DOWN_MIN_GROSS_WEI`).
    pub min_primary_gross_wei: u128,
    /// Minimum realized `scaled_amount / primary_amount` ratio in bps after integer floor division
    /// (sanity guard complementing `scaled_amount > 0 && scaled_amount < primary_amount`).
    pub min_scaled_amount_ratio_bps: u16,
}

impl Default for ScaleDownLadderConfig {
    fn default() -> Self {
        Self {
            enabled: DEFAULT_SCALE_DOWN_ENABLED,
            scale_bps: DEFAULT_SCALE_DOWN_BPS,
            min_primary_gross_wei: DEFAULT_SCALE_DOWN_MIN_PRIMARY_GROSS_WEI,
            min_scaled_amount_ratio_bps: DEFAULT_SCALE_DOWN_MIN_SCALED_RATIO_BPS,
        }
    }
}

impl ScaleDownLadderConfig {
    /// Validates configuration invariants fail-closed.
    pub fn validate(&self) -> Result<(), String> {
        if !(SCALE_DOWN_BPS_MIN..=SCALE_DOWN_BPS_MAX).contains(&self.scale_bps) {
            return Err(format!(
                "{ENV_SCALE_DOWN_BPS}={} out of valid range {SCALE_DOWN_BPS_MIN}..={SCALE_DOWN_BPS_MAX}",
                self.scale_bps
            ));
        }
        if self.min_scaled_amount_ratio_bps > self.scale_bps {
            return Err(format!(
                "min_scaled_amount_ratio_bps={} must be <= scale_bps={}",
                self.min_scaled_amount_ratio_bps, self.scale_bps
            ));
        }
        Ok(())
    }

    /// Reads [`ScaleDownLadderConfig`] from process environment variables fail-closed.
    pub fn from_env() -> Result<Self, String> {
        Self::from_env_lookup(|key| std::env::var(key).ok())
    }

    /// Deterministic environment parser accepting an injected lookup closure (testable without
    /// mutating global process environment).
    pub fn from_env_lookup<F>(lookup: F) -> Result<Self, String>
    where
        F: Fn(&str) -> Option<String>,
    {
        let mut cfg = Self::default();

        if let Some(raw) = lookup(ENV_SCALE_DOWN_ENABLED) {
            let trimmed = raw.trim();
            if !trimmed.is_empty() {
                cfg.enabled = match trimmed.to_ascii_lowercase().as_str() {
                    "1" | "true" | "yes" | "on" => true,
                    "0" | "false" | "no" | "off" => false,
                    _ => {
                        return Err(format!(
                            "invalid {ENV_SCALE_DOWN_ENABLED}={raw:?}: expected boolean (0/1/true/false)"
                        ));
                    }
                };
            }
        }

        if let Some(raw) = lookup(ENV_SCALE_DOWN_BPS) {
            let trimmed = raw.trim();
            if !trimmed.is_empty() {
                let parsed = trimmed.parse::<u16>().map_err(|_| {
                    format!(
                        "invalid {ENV_SCALE_DOWN_BPS}={raw:?}: expected integer in {SCALE_DOWN_BPS_MIN}..={SCALE_DOWN_BPS_MAX}"
                    )
                })?;
                cfg.scale_bps = parsed;
            }
        }

        if let Some(raw) = lookup(ENV_SCALE_DOWN_MIN_GROSS_WEI) {
            let trimmed = raw.trim();
            if !trimmed.is_empty() {
                let parsed = trimmed.parse::<u128>().map_err(|_| {
                    format!("invalid {ENV_SCALE_DOWN_MIN_GROSS_WEI}={raw:?}: expected u128 wei")
                })?;
                cfg.min_primary_gross_wei = parsed;
            }
        }

        cfg.validate()?;
        Ok(cfg)
    }

    /// Computes the overflow-safe scaled input amount for `primary_amount` enforcing
    /// `scaled > 0`, `scaled < primary_amount`, valid `scale_bps`, and
    /// `min_scaled_amount_ratio_bps`.
    #[inline]
    pub fn compute_scaled_amount(&self, primary_amount: U256) -> Option<U256> {
        compute_scaled_amount_checked(
            primary_amount,
            self.scale_bps,
            self.min_scaled_amount_ratio_bps,
        )
    }
}

/// Computes `floor(primary_amount * scale_bps / 10_000)` with zero `U256` multiplication overflow
/// and strict sanity bounds:
/// - `scale_bps` in `SCALE_DOWN_BPS_MIN..=SCALE_DOWN_BPS_MAX` (`500..=8500`)
/// - `min_scaled_amount_ratio_bps <= scale_bps`
/// - `0 < scaled_amount < primary_amount`
/// - `scaled_amount * 10_000 >= primary_amount * min_scaled_amount_ratio_bps`
pub fn compute_scaled_amount_checked(
    primary_amount: U256,
    scale_bps: u16,
    min_scaled_amount_ratio_bps: u16,
) -> Option<U256> {
    if primary_amount.is_zero()
        || !(SCALE_DOWN_BPS_MIN..=SCALE_DOWN_BPS_MAX).contains(&scale_bps)
        || min_scaled_amount_ratio_bps > scale_bps
    {
        return None;
    }

    let scaled = if let Some(prod) = primary_amount.checked_mul(U256::from(scale_bps)) {
        prod / U256::from(BPS_DENOMINATOR)
    } else {
        let primary_bu = BigUint::from_bytes_be(&primary_amount.to_be_bytes::<32>());
        let res_bu = (primary_bu * BigUint::from(scale_bps)) / BigUint::from(BPS_DENOMINATOR);
        let be = res_bu.to_bytes_be();
        if be.len() > 32 {
            return None;
        }
        let mut buf = [0u8; 32];
        buf[32 - be.len()..].copy_from_slice(&be);
        U256::from_be_bytes(buf)
    };

    if scaled.is_zero() || scaled >= primary_amount {
        return None;
    }

    if min_scaled_amount_ratio_bps > 0 {
        let ratio_ok = match (
            scaled.checked_mul(U256::from(BPS_DENOMINATOR)),
            primary_amount.checked_mul(U256::from(min_scaled_amount_ratio_bps)),
        ) {
            (Some(lhs), Some(rhs)) => lhs >= rhs,
            _ => {
                let lhs = BigUint::from_bytes_be(&scaled.to_be_bytes::<32>())
                    * BigUint::from(BPS_DENOMINATOR);
                let rhs = BigUint::from_bytes_be(&primary_amount.to_be_bytes::<32>())
                    * BigUint::from(min_scaled_amount_ratio_bps);
                lhs >= rhs
            }
        };
        if !ratio_ok {
            return None;
        }
    }

    Some(scaled)
}

/// Structured fail-closed skip reason returned by [`check_scale_down_eligibility`] and
/// [`evaluate_scale_down_fallback_wave_detailed`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ScaleDownSkipReason {
    Disabled,
    InvalidConfig,
    UnsupportedSource,
    PackedMultiCycleWinner,
    ChunkedMultiCallWinner,
    NonV5DynamicSweep,
    PrimaryGrossBelowMin,
    InvalidScaledAmount,
    NonWethProfitToken,
    DynamicSweepUnsupportedByPacker,
    CancelledOrExpired,
    CompileOrPatchFailed,
    DuplicateCalldata,
    StaleTip,
    RevmReverted,
    WalletBalanceUnavailable,
    UnprofitableOrZeroBid,
    ScaledNotV5DynamicSweep,
    FinalVerifyRejected,
}

/// Checks eligibility for emitting a C15.1 scale-down safety rung and returns the verified
/// `scaled_amount` on success or a typed [`ScaleDownSkipReason`] on rejection.
///
/// Gate invariants:
/// 1. `cfg.enabled && cfg.validate().is_ok()`
/// 2. `source == OpportunitySource::StateStream` (atomic victim backruns sit right behind the
///    victim tx and do NOT emit a mid-block scale-down rung)
/// 3. `winner.kind == WaveSettlementWinnerKind::SingleCycle` (`PackedMultiCycle0x16` already
///    isolates children)
/// 4. `winner.sweep_mode == Some(WethSweepEncodingMode::V5Dynamic0x17)` so the scaled rung
///    automatically adapts its coinbase payout to 99% of realized profit at the real mid-block state
/// 5. `winner.economics.gross_profit_wei >= cfg.min_primary_gross_wei`
/// 6. `0 < scaled_amount < winner.optimal_amount_in_raw` satisfying `min_scaled_amount_ratio_bps`
pub fn check_scale_down_eligibility(
    cfg: &ScaleDownLadderConfig,
    source: OpportunitySource,
    winner: &SettledWaveResult,
) -> Result<U256, ScaleDownSkipReason> {
    if !cfg.enabled {
        return Err(ScaleDownSkipReason::Disabled);
    }
    if cfg.validate().is_err() {
        return Err(ScaleDownSkipReason::InvalidConfig);
    }
    if source != OpportunitySource::StateStream {
        return Err(ScaleDownSkipReason::UnsupportedSource);
    }
    if winner.kind != WaveSettlementWinnerKind::SingleCycle {
        return Err(ScaleDownSkipReason::PackedMultiCycleWinner);
    }
    if winner.chunk_count.is_some_and(|c| c > 1) {
        return Err(ScaleDownSkipReason::ChunkedMultiCallWinner);
    }
    if winner.sweep_mode != Some(WethSweepEncodingMode::V5Dynamic0x17) {
        return Err(ScaleDownSkipReason::NonV5DynamicSweep);
    }
    if winner.economics.gross_profit_wei < U256::from(cfg.min_primary_gross_wei) {
        return Err(ScaleDownSkipReason::PrimaryGrossBelowMin);
    }
    let Some(scaled_amount) = cfg.compute_scaled_amount(winner.optimal_amount_in_raw) else {
        return Err(ScaleDownSkipReason::InvalidScaledAmount);
    };
    Ok(scaled_amount)
}

/// Boolean eligibility gate for emitting a C15.1 scale-down fallback rung.
#[inline]
pub fn should_emit_scale_down_rung(
    cfg: &ScaleDownLadderConfig,
    source: OpportunitySource,
    winner: &SettledWaveResult,
) -> bool {
    check_scale_down_eligibility(cfg, source, winner).is_ok()
}

/// Optional precompiled cycle template passed into [`evaluate_scale_down_fallback_wave`] to
/// enable 1 µs O(1) amount patching before falling back to full route compilation.
#[derive(Debug, Clone, Copy)]
pub enum ScaleDownTemplateSource<'a> {
    /// Zero-copy validated [`CachedCycleTemplate`] from `CycleTemplateCache` / `resolved_seats`.
    Cached(&'a CachedCycleTemplate),
    /// Direct [`CompiledCycleTemplateOnly`] forwarded to
    /// [`BackrunRouteCompiler::compile_or_patch_cycle_amount`].
    Compiled(&'a CompiledCycleTemplateOnly),
    /// No precompiled template — compiles directly via
    /// [`BackrunRouteCompiler::compile_or_patch_cycle_amount`].
    None,
}

/// All inputs required to build and REVM-verify a C15.1 scale-down safety rung.
pub struct ScaleDownEvalInput<'a> {
    pub config: &'a ScaleDownLadderConfig,
    pub source: OpportunitySource,
    /// Maker slot index (`0` for primary `slot0`, `1` for secondary `slot1`, etc.).
    pub maker_slot: usize,
    /// Winning primary single-cycle settled wave.
    pub primary_winner: &'a SettledWaveResult,
    /// Primary candidate metadata (route edges, profit token, balance slot, pinned dependencies).
    pub primary_candidate: &'a SettlementCandidateInput,
    /// Optional non-WETH profit conversion tail edge ID used by the primary cycle.
    pub profit_tail_edge_id: Option<&'a str>,
    /// Optional precompiled template for 1 µs O(1) amount patching.
    pub template: ScaleDownTemplateSource<'a>,
    /// Optional caller flash-amount route cap.
    pub route_cap: Option<U256>,
    /// Authoritative route compiler for checked patching / fallback compile.
    pub compiler: &'a BackrunRouteCompiler,
    /// Settlement engine carrying `SettlementConfig` (bribe_bps, min_net_profit_wei, 0x17 flags).
    pub packer: &'a SettlementAndPacker,
    /// Live local REVM core for 100% black-box scaled swap measurement & P0-11 verification.
    pub revm_core: &'a RevmCoreInner,
    /// Optional warm per-frame [`R3aFrameSession`] reused zero-overhead when present.
    pub session: Option<&'a R3aFrameSession>,
    /// Base execution context for the frame (cloned with `:scale{bps}:` UUID & `nonce = 0`).
    pub base_ctx: &'a SettlementExecutionContext,
    /// Compute pool priority tier & stream weight.
    pub compute_ctx: SettlementComputeContext,
    /// Injected deterministic runtime clock (ZERO `SystemTime::now()`).
    pub clock: &'a dyn RuntimeClock,
}

/// Structured telemetry metadata for a settled C15.1 scale-down fallback rung, ready for
/// `evaluator.rs` logging, flight-recorder telemetry, and CP-5 checkpoint wiring in Wave 2.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScaleDownRungSummary {
    pub maker_slot: usize,
    pub scale_bps: u16,
    pub logical_replacement_uuid: String,
    pub primary_amount_in_raw: U256,
    pub scaled_amount_in_raw: U256,
    pub primary_gross_profit_wei: U256,
    pub scaled_gross_profit_wei: U256,
    pub primary_coinbase_bid_wei: U256,
    pub scaled_coinbase_bid_wei: U256,
    pub scaled_net_profit_wei: U256,
    pub scaled_raw_swap_gas_used: u64,
    pub scaled_pre_refund_inner_gas_used: Option<u64>,
    pub scaled_gas_limit: u64,
    pub scaled_base_billed_gas: Option<u64>,
    pub scaled_gas_budget_floor_wei: Option<U256>,
    pub scaled_expected_inner_gas: Option<u64>,
    pub patch_used_template_fast_path: bool,
    pub eval_wall_us: u64,
}

/// Complete settled C15.1 scale-down fallback wave ready for same-nonce submission.
#[derive(Debug, Clone)]
pub struct ScaleDownRungEvaluation {
    pub settled: SettledWaveResult,
    pub summary: ScaleDownRungSummary,
}

/// Detailed outcome returned by [`evaluate_scale_down_fallback_wave_detailed`].
#[derive(Debug, Clone)]
pub enum ScaleDownRungOutcome {
    Emitted(Box<ScaleDownRungEvaluation>),
    Skipped(ScaleDownSkipReason),
}

fn is_same_directed_cycle(a: &[String], b: &[String]) -> bool {
    if a.len() < 2 || a.len() != b.len() {
        return false;
    }
    let n = a.len();
    for rot in 0..n {
        if (0..n).all(|i| a[(i + rot) % n] == b[i]) {
            return true;
        }
    }
    false
}

fn is_fatal_revm_infra_err(err: &str) -> bool {
    let lower = err.to_ascii_lowercase();
    lower.contains("revm_infra_error:")
        || lower.starts_with("r12_harness_leak:")
        || lower.contains("threaddisciplineviolation")
        || lower.contains("strictpoolonly")
        || lower.contains("mdbxunavailable")
        || lower.contains("mdbx_read_txn_error")
        || lower.contains("mdbx_infra_error")
        || lower.contains("mdbx_decode_error")
}

/// Patches or compiles raw BotVM cycle execution calldata at `scaled_amount`, enforcing N04
/// directed-cycle + tail identity checks and P0-13 effective route caps.
///
/// Returns `(raw_calldata_bytes, used_template_fast_path)`.
fn patch_or_compile_scaled_calldata(
    template: ScaleDownTemplateSource<'_>,
    compiler: &BackrunRouteCompiler,
    edge_ids: &[String],
    scaled_amount: U256,
    route_cap: Option<U256>,
    profit_tail_edge_id: Option<&str>,
) -> Result<(Vec<u8>, bool), String> {
    let scaled_bi = u256_to_bigint(scaled_amount);
    let route_cap_bi = route_cap.filter(|c| !c.is_zero()).map(u256_to_bigint);
    let req_tail = profit_tail_edge_id.filter(|s| !s.is_empty());

    match template {
        ScaleDownTemplateSource::Cached(cached_tpl) => {
            if !is_same_directed_cycle(&cached_tpl.rotated_edge_ids, edge_ids) {
                return Err("template route mismatch: cached cycle does not match edges".into());
            }
            let tpl_tail = cached_tpl
                .tail_conversion_edge_id
                .as_deref()
                .filter(|s| !s.is_empty());
            if tpl_tail != req_tail {
                return Err(
                    "template route mismatch: cached tail does not match profit_tail_edge_id"
                        .into(),
                );
            }
            let caller_cap = route_cap.filter(|c| !c.is_zero());
            let tpl_cap = (!cached_tpl.max_flash_amount.is_zero())
                .then_some(cached_tpl.max_flash_amount);
            let effective_cap = match (caller_cap, tpl_cap) {
                (Some(a), Some(b)) => Some(a.min(b)),
                (Some(a), None) => Some(a),
                (None, Some(b)) => Some(b),
                (None, None) => None,
            };
            if let Some(cap) = effective_cap {
                if scaled_amount > cap {
                    return Err(format!(
                        "scaled_amount {scaled_amount} exceeds effective route cap {cap}"
                    ));
                }
            }
            if !cached_tpl.template_bytes.is_empty() && scaled_amount <= cached_tpl.max_amount_in {
                if let Some(patched) = cached_tpl.patch_for_amount(scaled_amount, None) {
                    return Ok((patched, true));
                }
            }
            let eff_cap_bi = effective_cap.map(u256_to_bigint);
            let effective_edges: &[String] = if cached_tpl.rotated_edge_ids.len() >= 2 {
                &cached_tpl.rotated_edge_ids
            } else {
                edge_ids
            };
            let (calldata, _, _) = compiler.compile_or_patch_cycle_amount(
                None,
                effective_edges,
                &scaled_bi,
                eff_cap_bi.as_ref(),
                req_tail,
            )?;
            Ok((calldata, false))
        }
        ScaleDownTemplateSource::Compiled(compiled_tpl) => {
            let zero = BigInt::from(0u8);
            let will_fast_patch = !compiled_tpl.dynamic_signed_or_unsupported
                && !compiled_tpl.leaves_standing_position
                && !compiled_tpl.template_bytes.is_empty()
                && scaled_bi > zero
                && scaled_bi <= compiled_tpl.max_amount_in;
            let (calldata, _, _) = compiler.compile_or_patch_cycle_amount(
                Some(compiled_tpl),
                edge_ids,
                &scaled_bi,
                route_cap_bi.as_ref(),
                req_tail,
            )?;
            Ok((calldata, will_fast_patch))
        }
        ScaleDownTemplateSource::None => {
            let (calldata, _, _) = compiler.compile_or_patch_cycle_amount(
                None,
                edge_ids,
                &scaled_bi,
                route_cap_bi.as_ref(),
                req_tail,
            )?;
            Ok((calldata, false))
        }
    }
}

/// Evaluates, settles (`V5Dynamic0x17`), and REVM-verifies a protocol-agnostic C15.1 scale-down
/// safety rung, returning a detailed [`ScaleDownRungOutcome`].
///
/// Propagates `Err(...)` ONLY on critical safety violations (`r12_harness_leak:...`) or fatal
/// local REVM/MDBX infrastructure errors (`revm_infra_error:...`). All normal rejection cases
/// (ineligible primary, compile/patch error, REVM revert, stale tip, unprofitable/zero bid,
/// non-`0x17` sweep, or final verification rejection) fail closed as
/// `Ok(ScaleDownRungOutcome::Skipped(_))` without ever affecting the primary wave.
pub fn evaluate_scale_down_fallback_wave_detailed(
    input: &ScaleDownEvalInput<'_>,
) -> Result<ScaleDownRungOutcome, String> {
    let t0 = Instant::now();

    // 1. Zero-cost eligibility gate (StateStream + SingleCycle + V5Dynamic0x17 + gross floor + scaled bounds).
    let scaled_amount = match check_scale_down_eligibility(
        input.config,
        input.source,
        input.primary_winner,
    ) {
        Ok(amt) => amt,
        Err(reason) => return Ok(ScaleDownRungOutcome::Skipped(reason)),
    };

    // 2. Fail-closed WETH profit token & packer 0x17 support defense-in-depth.
    let cfg = input.packer.config();
    if !cfg.dynamic_share_sweep_supported {
        return Ok(ScaleDownRungOutcome::Skipped(
            ScaleDownSkipReason::DynamicSweepUnsupportedByPacker,
        ));
    }
    if !format!("{:#x}", input.primary_candidate.profit_token)
        .eq_ignore_ascii_case(WETH_ADDRESS_LOWER)
    {
        return Ok(ScaleDownRungOutcome::Skipped(
            ScaleDownSkipReason::NonWethProfitToken,
        ));
    }

    // 3. Cancellation / deadline check + R-12 clean overrides assertion (fail-closed!).
    if input.base_ctx.is_cancelled_or_expired(input.clock) {
        return Ok(ScaleDownRungOutcome::Skipped(
            ScaleDownSkipReason::CancelledOrExpired,
        ));
    }
    assert_r3a_overrides_clean(
        &input.base_ctx.base_r3a_overrides,
        input.base_ctx.owner_address,
        &input.base_ctx.forbidden_r2_harness_addresses,
    )?;

    // 4. Deterministic disjoint `:scale{scale_bps}:` logical replacement UUID on the SAME nonce.
    let eff_cancel_gen = input
        .primary_winner
        .wave_candidate
        .cancel_gen
        .max(input.base_ctx.cancel_gen);
    let scaled_logical_uuid = format_logical_replacement_uuid_for_scale_down(
        &input.base_ctx.stream_name,
        input.base_ctx.target_block,
        u64::from(eff_cancel_gen),
        input.maker_slot,
        input.config.scale_bps,
    );
    let mut scaled_ctx = input.base_ctx.clone();
    scaled_ctx.logical_replacement_uuid = scaled_logical_uuid.clone();
    scaled_ctx.cancel_gen = eff_cancel_gen;
    scaled_ctx.nonce = 0; // Share block-pinned EOA nonce N via NonceManager (Module A).
    scaled_ctx.wave_index = 1;

    // 5. Patch or compile cycle calldata at `scaled_amount` (1 µs O(1) template fast path!).
    let (raw_calldata_bytes, used_fast_path) = match patch_or_compile_scaled_calldata(
        input.template,
        input.compiler,
        &input.primary_candidate.edge_ids,
        scaled_amount,
        input.route_cap,
        input.profit_tail_edge_id,
    ) {
        Ok(pair) => pair,
        Err(_) => {
            return Ok(ScaleDownRungOutcome::Skipped(
                ScaleDownSkipReason::CompileOrPatchFailed,
            ));
        }
    };
    let scaled_execute_calldata_hex = format!("0x{}", hex::encode(&raw_calldata_bytes));

    if scaled_ctx.is_cancelled_or_expired(input.clock) {
        return Ok(ScaleDownRungOutcome::Skipped(
            ScaleDownSkipReason::CancelledOrExpired,
        ));
    }

    // 6. 100% black-box REVM execution of the scaled raw swap calldata on the warm session
    //    (ZERO protocol math: measures exact scaled gross_profit_wei, gas_used,
    //    pre_refund_inner_gas_used, and pre_balance directly on local REVM!).
    let raw_measure = match input.packer.verify_calldata_on_revm_checked(
        input.revm_core,
        input.session,
        &scaled_ctx,
        input.compute_ctx,
        &scaled_execute_calldata_hex,
        input.primary_candidate.profit_token,
        input.primary_candidate.pre_balance_slot,
        cfg.verification_gas_limit,
        input.clock,
        true,
    ) {
        Ok(ver) => ver,
        Err(e) if e == "cancelled_or_deadline_expired" => {
            return Ok(ScaleDownRungOutcome::Skipped(
                ScaleDownSkipReason::CancelledOrExpired,
            ));
        }
        Err(e) if is_fatal_revm_infra_err(&e) => return Err(e),
        Err(_) => {
            return Ok(ScaleDownRungOutcome::Skipped(
                ScaleDownSkipReason::RevmReverted,
            ));
        }
    };
    if raw_measure.stale_tip {
        return Ok(ScaleDownRungOutcome::Skipped(ScaleDownSkipReason::StaleTip));
    }
    if !raw_measure.ok || raw_measure.gross_profit_wei.is_zero() || raw_measure.gas_used == 0 {
        return Ok(ScaleDownRungOutcome::Skipped(
            ScaleDownSkipReason::RevmReverted,
        ));
    }

    // 7. Resolve wallet balance (zero extra REVM read when `wallet_balance_wei` or warm session holds it).
    let Some(wallet_balance) = input
        .packer
        .resolve_wallet_balance_with_session_and_compute(
            Some(input.revm_core),
            input.session,
            &scaled_ctx,
            input.compute_ctx,
        )
    else {
        return Ok(ScaleDownRungOutcome::Skipped(
            ScaleDownSkipReason::WalletBalanceUnavailable,
        ));
    };

    // 8. Pure `settle_verified_execution` (via `evaluate_verified_settlement`) forcing
    //    `V5Dynamic0x17` so the scaled rung derives its OWN exact `baseBilledGas`,
    //    `gasBudgetFloorWei`, `expectedInnerGas`, `coinbase_bid_wei`, and adaptive 0x17 calldata.
    let weth_input = WethPaymentInput {
        raw_swap_gas_used: BigInt::from(raw_measure.gas_used),
        next_base_fee: BigInt::from(scaled_ctx.next_base_fee_wei),
        gross_profit_weth: u256_to_bigint(raw_measure.gross_profit_wei),
        simulated_profit_weth: Some(u256_to_bigint(raw_measure.gross_profit_wei)),
        min_net_profit_wei: u256_to_bigint(cfg.min_net_profit_wei),
        bribe_bps: BigInt::from(cfg.bribe_bps),
        wallet_balance: wallet_balance.clone(),
        wallet_floor_wei: cfg.wallet_floor_wei.map(u256_to_bigint),
        pre_weth_balance: Some(u256_to_bigint(raw_measure.pre_balance)),
        execute_calldata_hex: scaled_execute_calldata_hex,
        native_sweep_supported: cfg.native_sweep_supported,
        fast_v3_sweep_supported: cfg.fast_v3_sweep_supported,
        dynamic_share_sweep_supported: Some(true),
        prefer_dynamic_share_sweep: Some(true),
        pre_refund_inner_gas_used: raw_measure.pre_refund_inner_gas_used.map(BigInt::from),
        share_bps: None,
        allow_priority_fee_auto_select: Some(false),
        use_raw_entry: Some(cfg.use_raw_entry),
        require_dynamic_share_sweep: Some(true),
        multi_cycle_survival: None,
    };
    let payment_input = ExecutionPaymentInput {
        profit_token: format!("{:#x}", input.primary_candidate.profit_token),
        weth_input,
    };
    let outcome = match execution_settlement::evaluate_verified_settlement(
        &payment_input,
        Some(&wallet_balance),
    ) {
        Ok(o) => o,
        Err(_) => {
            return Ok(ScaleDownRungOutcome::Skipped(
                ScaleDownSkipReason::UnprofitableOrZeroBid,
            ));
        }
    };
    let VerifiedSettlementOutcome::Ok(decision_box) = outcome else {
        return Ok(ScaleDownRungOutcome::Skipped(
            ScaleDownSkipReason::UnprofitableOrZeroBid,
        ));
    };
    let decision = *decision_box;

    let Some(ref weth_plan) = decision.weth_payment else {
        return Ok(ScaleDownRungOutcome::Skipped(
            ScaleDownSkipReason::ScaledNotV5DynamicSweep,
        ));
    };
    let Some(ref dyn_params) = weth_plan.selection.dynamic_share_sweep else {
        return Ok(ScaleDownRungOutcome::Skipped(
            ScaleDownSkipReason::ScaledNotV5DynamicSweep,
        ));
    };
    let encoded = match execution_settlement::encode_weth_payment(
        weth_plan,
        &format!("{:#x}", scaled_ctx.executor_address),
        &format!("{:#x}", scaled_ctx.owner_address),
    ) {
        Ok(enc) => enc,
        Err(_) => {
            return Ok(ScaleDownRungOutcome::Skipped(
                ScaleDownSkipReason::ScaledNotV5DynamicSweep,
            ));
        }
    };
    if encoded.mode != WethSweepEncodingMode::V5Dynamic0x17 {
        return Ok(ScaleDownRungOutcome::Skipped(
            ScaleDownSkipReason::ScaledNotV5DynamicSweep,
        ));
    }

    // 9. P1-08 fail-closed narrowing + strict profitability guard (`coinbase_bid_wei > 0` and
    //    `expected_net_profit_wei >= min_net_profit_wei`).
    let Some(narrowed) =
        narrow_settlement_decision_economics(&decision, scaled_ctx.next_base_fee_wei)
    else {
        return Ok(ScaleDownRungOutcome::Skipped(
            ScaleDownSkipReason::UnprofitableOrZeroBid,
        ));
    };
    if narrowed.coinbase_bid_wei.is_zero()
        || narrowed.expected_net_profit_wei < cfg.min_net_profit_wei
    {
        return Ok(ScaleDownRungOutcome::Skipped(
            ScaleDownSkipReason::UnprofitableOrZeroBid,
        ));
    }

    let final_calldata = match decode_hex_calldata(&encoded.calldata_hex) {
        Ok(bytes) => bytes,
        Err(_) => {
            return Ok(ScaleDownRungOutcome::Skipped(
                ScaleDownSkipReason::CompileOrPatchFailed,
            ));
        }
    };
    if final_calldata == input.primary_winner.wave_candidate.calldata {
        return Ok(ScaleDownRungOutcome::Skipped(
            ScaleDownSkipReason::DuplicateCalldata,
        ));
    }

    // 10. P0-11 mandatory final REVM verification on the EXACT `0x17` wrapped calldata, exact
    //     `gas_limit` (with bounded gasleft() headroom escalation when applicable), and exact
    //     `max_fee_per_gas_wei` (skipped automatically if `verify_final_sweep_on_revm == false`).
    let (final_sweep_verification, measured_net, resolved_gas_limit) = match input
        .packer
        .verify_final_tx_with_gas_limit_headroom_checked(
            Some(input.revm_core),
            input.session,
            &scaled_ctx,
            input.compute_ctx,
            &encoded.calldata_hex,
            input.primary_candidate.profit_token,
            input.primary_candidate.pre_balance_slot,
            Some(encoded.mode),
            narrowed.gas_limit,
            narrowed.max_fee_per_gas_wei,
            narrowed.max_priority_fee_per_gas_wei,
            Some(&wallet_balance),
            input.clock,
            true,
        ) {
        Ok(Ok(triple)) => triple,
        Ok(Err(_)) => {
            return Ok(ScaleDownRungOutcome::Skipped(
                ScaleDownSkipReason::FinalVerifyRejected,
            ));
        }
        Err(e) if e == "cancelled_or_deadline_expired" => {
            return Ok(ScaleDownRungOutcome::Skipped(
                ScaleDownSkipReason::CancelledOrExpired,
            ));
        }
        Err(e) if is_fatal_revm_infra_err(&e) => return Err(e),
        Err(_) => {
            return Ok(ScaleDownRungOutcome::Skipped(
                ScaleDownSkipReason::FinalVerifyRejected,
            ));
        }
    };

    let verified_net_wei = measured_net
        .map(|m| narrowed.expected_net_profit_wei.min(m))
        .unwrap_or(narrowed.expected_net_profit_wei);
    if verified_net_wei < cfg.min_net_profit_wei {
        return Ok(ScaleDownRungOutcome::Skipped(
            ScaleDownSkipReason::UnprofitableOrZeroBid,
        ));
    }

    let expected_inner = raw_measure
        .pre_refund_inner_gas_used
        .unwrap_or(raw_measure.gas_used);
    let on_chain_floor_payout_wei = evaluate_0x17_floor_payout(
        decision.weth_payment.as_ref(),
        raw_measure.gross_profit_wei,
        expected_inner,
        scaled_ctx.next_base_fee_wei,
    );
    let (pinned_venue_versions, shared_state_versions) =
        input.primary_candidate.dependencies.to_sorted_vecs();

    let economics = SettledWaveEconomics {
        gross_profit_wei: raw_measure.gross_profit_wei,
        base_gas_cost_wei: narrowed.base_gas_cost_wei,
        coinbase_bid_wei: narrowed.coinbase_bid_wei,
        expected_net_profit_wei: verified_net_wei,
    };
    let wave_candidate = WaveCandidate {
        stream_name: scaled_ctx.stream_name.clone(),
        connection_epoch: scaled_ctx.connection_epoch,
        seq: scaled_ctx.seq,
        target_block: scaled_ctx.target_block,
        parent_block: scaled_ctx.parent_block,
        head_hash: scaled_ctx.head_hash,
        graph_generation: scaled_ctx.graph_generation,
        execution_epoch: scaled_ctx.execution_epoch,
        logical_replacement_uuid: scaled_logical_uuid.clone(),
        cancel_gen: scaled_ctx.cancel_gen,
        revision: scaled_ctx.revision,
        wave_index: scaled_ctx.wave_index,
        edge_ids: input.primary_candidate.edge_ids.clone(),
        executor_address: scaled_ctx.executor_address,
        profit_token: input.primary_candidate.profit_token,
        gross_profit_wei: economics.gross_profit_wei,
        net_profit_wei: economics.expected_net_profit_wei,
        coinbase_bid_wei: economics.coinbase_bid_wei,
        gas_limit: resolved_gas_limit,
        max_fee_per_gas_wei: narrowed.max_fee_per_gas_wei,
        max_priority_fee_per_gas_wei: narrowed.max_priority_fee_per_gas_wei,
        nonce: scaled_ctx.nonce,
        calldata: final_calldata,
        pinned_venue_versions,
        shared_state_versions,
        quote_expiry_ms: scaled_ctx.quote_expiry_ms,
        frame_deadline_ms: scaled_ctx.frame_deadline_ms,
        received_at_ms: scaled_ctx.received_at_ms,
        eval_started_at_ms: scaled_ctx.eval_started_at_ms,
    };

    let summary = ScaleDownRungSummary {
        maker_slot: input.maker_slot,
        scale_bps: input.config.scale_bps,
        logical_replacement_uuid: scaled_logical_uuid,
        primary_amount_in_raw: input.primary_winner.optimal_amount_in_raw,
        scaled_amount_in_raw: scaled_amount,
        primary_gross_profit_wei: input.primary_winner.economics.gross_profit_wei,
        scaled_gross_profit_wei: economics.gross_profit_wei,
        primary_coinbase_bid_wei: input.primary_winner.economics.coinbase_bid_wei,
        scaled_coinbase_bid_wei: economics.coinbase_bid_wei,
        scaled_net_profit_wei: economics.expected_net_profit_wei,
        scaled_raw_swap_gas_used: raw_measure.gas_used,
        scaled_pre_refund_inner_gas_used: raw_measure.pre_refund_inner_gas_used,
        scaled_gas_limit: resolved_gas_limit,
        scaled_base_billed_gas: bigint_to_u64_checked(&dyn_params.base_billed_gas),
        scaled_gas_budget_floor_wei: bigint_to_u256_checked(&dyn_params.gas_budget_floor_wei),
        scaled_expected_inner_gas: bigint_to_u64_checked(&dyn_params.expected_inner_gas),
        patch_used_template_fast_path: used_fast_path,
        eval_wall_us: u64::try_from(t0.elapsed().as_micros()).unwrap_or(u64::MAX),
    };

    let settled = SettledWaveResult {
        kind: WaveSettlementWinnerKind::SingleCycle,
        economics,
        optimal_amount_in_raw: scaled_amount,
        wave_candidate,
        bribe_mode: decision.bribe_mode,
        sweep_mode: Some(encoded.mode),
        selected_cycle_indices: vec![input.primary_candidate.cycle_index],
        packed_cycle_count: 1,
        packed_verification: None,
        final_sweep_verification,
        on_chain_floor_payout_wei,
        packed_safe_raw_swap_gas: None,
        secondary_evaporable_refund: None,
        chunk_count: None,
        scale_down_bps: Some(input.config.scale_bps),
    };

    Ok(ScaleDownRungOutcome::Emitted(Box::new(
        ScaleDownRungEvaluation { settled, summary },
    )))
}

/// Evaluates, settles (`V5Dynamic0x17`), and REVM-verifies a protocol-agnostic C15.1 scale-down
/// safety rung.
///
/// Cleanly returns `Ok(None)` on any ineligibility, compile/patch error, REVM revert, stale tip,
/// unprofitable/zero-bid result, or final verification rejection without ever affecting the
/// primary wave.
pub fn evaluate_scale_down_fallback_wave(
    input: &ScaleDownEvalInput<'_>,
) -> Result<Option<ScaleDownRungEvaluation>, String> {
    match evaluate_scale_down_fallback_wave_detailed(input)? {
        ScaleDownRungOutcome::Emitted(eval) => Ok(Some(*eval)),
        ScaleDownRungOutcome::Skipped(_) => Ok(None),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::{BTreeMap, HashMap};
    use std::sync::atomic::AtomicBool;
    use std::sync::Arc;

    use alloy_primitives::{address, Address, Bytes, B256, KECCAK256_EMPTY};
    use mev_botvm::{
        BotVmRuntimeAmountProgram, CompileCycleTemplateInput, CompiledExecutionLeg,
        CycleTemplateCache, ExecutionLegSession, FundingChoice, RouteEdgeDescriptor,
    };
    use mev_contracts::{ALL_OPPORTUNITY_SOURCES, VirtualClock};
    use mev_revm::revm_core::{hot_pool_threads, RevmCoreInner};
    use mev_revm::revm_types::{WireMdbxAccountOverride, WireTargetEnv};
    use mev_revm::state_db::{decode_compact_bytecode, encode_compact_bytecode, RethAccount};

    use super::super::coinbase_bribe::{
        build_raw_execute_calldata_hex, decode_botvm_execute_script, BribePaymentMode,
        BOTVM_DYNAMIC_WETH_SWEEP_OPCODE,
    };
    use super::super::{SettlementConfig, WaveDependencyVersions};

    const TEST_OWNER: Address = address!("b8578b6de173c8554ff0390db5a7effa567dda3c");
    const TEST_EXECUTOR: Address = address!("c02fc3e648d963f146f60bceb3c5a5488eb333e9");
    const TEST_WETH: Address = address!("c02aaa39b223fe8d0a0e5c4f27ead9083c756cc2");
    const TEST_TOK_MID: Address = address!("a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48");
    const TEST_POOL_A: Address = address!("1111111111111111111111111111111111111111");
    const TEST_POOL_B: Address = address!("2222222222222222222222222222222222222222");
    const TEST_COINBASE: Address = address!("95222290dd7278aa3ddd389cc1e1d165cc4bafe5");
    const TEST_PARENT_HASH: B256 = B256::repeat_byte(0x42);

    struct StubLegSession {
        executor: String,
        legs: HashMap<String, CompiledExecutionLeg>,
    }

    impl ExecutionLegSession for StubLegSession {
        fn executor(&self) -> &str {
            &self.executor
        }

        fn is_prepared(&self, edge_id: &str) -> bool {
            self.legs.contains_key(edge_id)
        }

        fn prepare_edges(&self, edge_ids: &[String]) -> Result<usize, String> {
            Ok(edge_ids
                .iter()
                .filter(|id| self.legs.contains_key(*id))
                .count())
        }

        fn execution_variant_ids(&self, _edge_id: &str) -> Vec<String> {
            Vec::new()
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

    fn build_test_compiler_and_template() -> (BackrunRouteCompiler, CompiledCycleTemplateOnly) {
        let mut leg_a_builder = BotVmRuntimeAmountProgram::new();
        leg_a_builder
            .direct_call(&format!("{TEST_POOL_A:#x}"), &[0xaa, 0xbb, 0xcc, 0xdd])
            .expect("leg_a");
        let leg_a_bytes = leg_a_builder.bytes().expect("leg_a bytes");

        let mut leg_b_builder = BotVmRuntimeAmountProgram::new();
        leg_b_builder
            .direct_call(&format!("{TEST_POOL_B:#x}"), &[0x11, 0x22, 0x33, 0x44])
            .expect("leg_b");
        let leg_b_bytes = leg_b_builder.bytes().expect("leg_b bytes");

        let mut legs = HashMap::new();
        legs.insert(
            "edge_a".to_string(),
            CompiledExecutionLeg {
                token_in: format!("{TEST_WETH:#x}"),
                token_out: format!("{TEST_TOK_MID:#x}"),
                program: leg_a_bytes.clone(),
                program_hex: format!("0x{}", hex::encode(&leg_a_bytes)),
                input_mode: None,
                is_dynamic_signed: false,
                used_rate_fallback: false,
                variant_id: None,
            },
        );
        legs.insert(
            "edge_b".to_string(),
            CompiledExecutionLeg {
                token_in: format!("{TEST_TOK_MID:#x}"),
                token_out: format!("{TEST_WETH:#x}"),
                program: leg_b_bytes.clone(),
                program_hex: format!("0x{}", hex::encode(&leg_b_bytes)),
                input_mode: None,
                is_dynamic_signed: false,
                used_rate_fallback: false,
                variant_id: None,
            },
        );
        let leg_sess = Arc::new(StubLegSession {
            executor: format!("{TEST_EXECUTOR:#x}"),
            legs,
        });
        let tpl_cache = Arc::new(CycleTemplateCache::new(64));
        let mut compiler = BackrunRouteCompiler::new(
            format!("{TEST_EXECUTOR:#x}"),
            format!("{TEST_OWNER:#x}"),
            None,
            true,
            leg_sess,
            tpl_cache,
        );
        compiler.register_edge(RouteEdgeDescriptor {
            edge_id: "edge_a".into(),
            pool_address: format!("{TEST_POOL_A:#x}"),
            token_in: format!("{TEST_WETH:#x}"),
            token_out: format!("{TEST_TOK_MID:#x}"),
            instance_key: format!("{TEST_POOL_A:#x}"),
            resources: vec![format!("{TEST_POOL_A:#x}")],
            conflict_resources: vec![format!("{TEST_POOL_A:#x}")],
            leaves_standing_position: false,
            is_dynamic_rfq: false,
            is_credit: false,
        });
        compiler.register_edge(RouteEdgeDescriptor {
            edge_id: "edge_b".into(),
            pool_address: format!("{TEST_POOL_B:#x}"),
            token_in: format!("{TEST_TOK_MID:#x}"),
            token_out: format!("{TEST_WETH:#x}"),
            instance_key: format!("{TEST_POOL_B:#x}"),
            resources: vec![format!("{TEST_POOL_B:#x}")],
            conflict_resources: vec![format!("{TEST_POOL_B:#x}")],
            leaves_standing_position: false,
            is_dynamic_rfq: false,
            is_credit: false,
        });
        compiler.register_funding(
            &format!("{TEST_WETH:#x}"),
            FundingChoice::morpho_default(BigInt::from(100_000_000_000_000_000_000u128)),
        );

        let tpl = compiler
            .compile_cycle_template_only(&CompileCycleTemplateInput {
                edge_ids: vec!["edge_a".into(), "edge_b".into()],
                source_block_hash: format!("{TEST_PARENT_HASH:#x}"),
                compiler_authority_epoch: 1,
                already_rotated: Some(false),
                known_max_flash_amount: Some(BigInt::from(50_000_000_000_000_000_000u128)),
                known_max_flash_amount_weth: Some(BigInt::from(50_000_000_000_000_000_000u128)),
                probe_amount_in: None,
                probe_amount_in_weth: None,
                amounts: vec![
                    BigInt::from(1_000_000_000_000_000_000u128),
                    BigInt::from(2_000_000_000_000_000_000u128),
                ],
                profit_tail_edge_id: None,
            })
            .expect("compile test cycle template");
        (compiler, tpl)
    }

    fn mk_base_ctx(base_fee: u128, wallet_wei: U256) -> SettlementExecutionContext {
        SettlementExecutionContext {
            chain_id: 1,
            stream_name: "titan-eu".to_string(),
            connection_epoch: 1,
            seq: 42,
            target_block: 26_736_284,
            parent_block: 26_736_283,
            head_hash: TEST_PARENT_HASH,
            graph_generation: 1,
            execution_epoch: 1,
            logical_replacement_uuid: "state-stream:titan-eu:26736284".to_string(),
            cancel_gen: 0,
            revision: 7,
            wave_index: 1,
            executor_address: TEST_EXECUTOR,
            owner_address: TEST_OWNER,
            nonce: 0,
            next_base_fee_wei: base_fee,
            wallet_balance_wei: Some(wallet_wei),
            target_env: WireTargetEnv {
                number: 26_736_284,
                timestamp: 1_798_200_120,
                gas_limit: 36_000_000,
                base_fee_per_gas: u64::try_from(base_fee).unwrap_or(u64::MAX),
                fee_recipient: TEST_COINBASE,
                prevrandao: None,
                excess_blob_gas: 0,
            },
            blob_base_fee: None,
            base_r3a_overrides: Vec::new(),
            forbidden_r2_harness_addresses: Vec::new(),
            required_code_bundle_ids: Vec::new(),
            quote_expiry_ms: 1_798_200_600_000,
            frame_deadline_ms: 1_798_200_600_000,
            received_at_ms: 1_798_200_500_000,
            eval_started_at_ms: 1_798_200_500_001,
            cancel_flag: None,
        }
    }

    fn mk_synthetic_winner(
        kind: WaveSettlementWinnerKind,
        sweep_mode: Option<WethSweepEncodingMode>,
        gross_wei: U256,
        amount_in_raw: U256,
    ) -> SettledWaveResult {
        let bid = gross_wei / U256::from(2u64);
        let net = gross_wei / U256::from(10u64);
        SettledWaveResult {
            kind,
            economics: SettledWaveEconomics {
                gross_profit_wei: gross_wei,
                base_gas_cost_wei: U256::from(1_000_000_000_000u64),
                coinbase_bid_wei: bid,
                expected_net_profit_wei: net,
            },
            optimal_amount_in_raw: amount_in_raw,
            wave_candidate: WaveCandidate {
                stream_name: "titan-eu".to_string(),
                connection_epoch: 1,
                seq: 42,
                target_block: 26_736_284,
                parent_block: 26_736_283,
                head_hash: TEST_PARENT_HASH,
                graph_generation: 1,
                execution_epoch: 1,
                logical_replacement_uuid: "state-stream:titan-eu:26736284".to_string(),
                cancel_gen: 0,
                revision: 7,
                wave_index: 1,
                edge_ids: vec!["edge_a".into(), "edge_b".into()],
                executor_address: TEST_EXECUTOR,
                profit_token: TEST_WETH,
                gross_profit_wei: gross_wei,
                net_profit_wei: net,
                coinbase_bid_wei: bid,
                gas_limit: 250_000,
                max_fee_per_gas_wei: 10_000_000_000,
                max_priority_fee_per_gas_wei: 0,
                nonce: 0,
                calldata: Bytes::from_static(&[0x17, 0xaa, 0xbb]),
                pinned_venue_versions: vec![("maker-a".into(), 3)],
                shared_state_versions: vec![("0x1111111111111111111111111111111111111111".into(), 9)],
                quote_expiry_ms: 1_798_200_600_000,
                frame_deadline_ms: 1_798_200_600_000,
                received_at_ms: 1_798_200_500_000,
                eval_started_at_ms: 1_798_200_500_001,
            },
            bribe_mode: BribePaymentMode::CoinbaseTransfer,
            sweep_mode,
            selected_cycle_indices: vec![0],
            packed_cycle_count: if kind == WaveSettlementWinnerKind::PackedMultiCycle0x16 {
                2
            } else {
                1
            },
            packed_verification: None,
            final_sweep_verification: None,
            on_chain_floor_payout_wei: None,
            packed_safe_raw_swap_gas: None,
            secondary_evaporable_refund: None,
            chunk_count: None,
            scale_down_bps: None,
        }
    }

    fn seed_revm_with_executor_and_weth_mint(
        exec_code: Vec<u8>,
        token_slot: U256,
        minted_amount: U256,
    ) -> RevmCoreInner {
        let revm =
            RevmCoreInner::new_memory_only_inproc(hot_pool_threads()).expect("init memory revm");
        // Token contract: SSTORE(token_slot, minted_amount); STOP
        let mut token_code = Vec::with_capacity(68);
        token_code.push(0x7f);
        token_code.extend_from_slice(&minted_amount.to_be_bytes::<32>());
        token_code.push(0x7f);
        token_code.extend_from_slice(&token_slot.to_be_bytes::<32>());
        token_code.push(0x55);
        token_code.push(0x00);

        let exec_bc = decode_compact_bytecode(&encode_compact_bytecode(&exec_code))
            .expect("decode exec bytecode");
        let exec_code_hash = exec_bc.hash_slow();
        let tok_bc = decode_compact_bytecode(&encode_compact_bytecode(&token_code))
            .expect("decode token bytecode");
        let tok_code_hash = tok_bc.hash_slow();

        let owner_acct = RethAccount {
            balance: U256::from(10_000_000_000_000_000_000u128),
            nonce: 1,
            code_hash: KECCAK256_EMPTY,
        }
        .to_account_info();
        let exec_acct = RethAccount {
            balance: U256::ZERO,
            nonce: 1,
            code_hash: exec_code_hash,
        }
        .to_account_info();
        let tok_acct = RethAccount {
            balance: U256::ZERO,
            nonce: 1,
            code_hash: tok_code_hash,
        }
        .to_account_info();

        revm.state_db().seed_verified_block_state(
            26_736_283,
            TEST_PARENT_HASH,
            [
                (TEST_OWNER, Some(owner_acct)),
                (TEST_EXECUTOR, Some(exec_acct)),
                (TEST_WETH, Some(tok_acct)),
            ],
            [],
            [(exec_code_hash, exec_bc), (tok_code_hash, tok_bc)],
            &[],
        );
        revm
    }

    /// Builds EVM executor bytecode that calls `TEST_WETH` (minting profit into `slot 1`) and
    /// optionally reverts when the BotVM script's first opcode (at calldata byte 4 after the
    /// 4-byte `BOTVM_EXECUTE_RAW_SELECTOR`) is NOT `0x17` and the patched 16-byte or 32-byte
    /// amount at `amount_offset` exceeds `max_raw_amount`.
    ///
    /// This proves with REAL EVM execution that:
    /// - The patched `35%` raw calldata actually carries the scaled `amountIn` bytes (otherwise
    ///   it would revert when `max_raw_amount` lies strictly between `35%` and `100%`!).
    /// - The `0x17`-wrapped calldata starts with `BOTVM_EXECUTE_RAW_SELECTOR || 0x17` and
    ///   passes P0-11 final REVM verification!
    fn build_amount_aware_executor_code(
        amount_offset: usize,
        is_16_byte_amount: bool,
        max_raw_amount: Option<U256>,
    ) -> Vec<u8> {
        let mut code = Vec::new();
        if let Some(max_amt) = max_raw_amount {
            // Check if script byte 0 (calldata byte 4 after 4-byte raw selector) == 0x17 ->
            // jump directly to mint_weth (final 0x17 verification).
            // PUSH1 4; CALLDATALOAD; PUSH1 248; SHR; PUSH1 0x17; EQ; PUSH2 mint_pc; JUMPI
            code.extend_from_slice(&[
                0x60,
                0x04,
                0x35,
                0x60,
                0xf8,
                0x1c,
                0x60,
                BOTVM_DYNAMIC_WETH_SWEEP_OPCODE,
                0x14,
                0x61,
            ]);
            let jump_to_mint_pos = code.len();
            code.extend_from_slice(&[0x00, 0x00, 0x57]); // placeholder mint_pc; JUMPI

            // Raw execute branch: load patched amount at `amount_offset`.
            let off_u16 = u16::try_from(amount_offset).expect("offset fits u16");
            code.push(0x61); // PUSH2 offset
            code.extend_from_slice(&off_u16.to_be_bytes());
            code.push(0x35); // CALLDATALOAD
            if is_16_byte_amount {
                // High 16 bytes are the u128 amount: SHR by 128 bits.
                code.extend_from_slice(&[0x60, 0x80, 0x1c]);
            }
            // Stack: [amount]. Check `amount > max_amt` -> REVERT!
            // PUSH32 max_amt; SWAP1; GT -> (amount > max_amt)
            code.push(0x7f);
            code.extend_from_slice(&max_amt.to_be_bytes::<32>());
            code.extend_from_slice(&[0x90, 0x11]); // SWAP1; GT (top = amount > max_amt)
            // If NOT (amount > max_amt), jump to mint_pc -> ISZERO; PUSH2 mint_pc; JUMPI
            code.push(0x15); // ISZERO
            code.push(0x61);
            let jump_ok_pos = code.len();
            code.extend_from_slice(&[0x00, 0x00, 0x57]); // placeholder mint_pc; JUMPI
            // Revert!
            code.extend_from_slice(&[0x5f, 0x5f, 0xfd]);

            let mint_pc = u16::try_from(code.len()).expect("mint_pc fits u16");
            code[jump_to_mint_pos..jump_to_mint_pos + 2].copy_from_slice(&mint_pc.to_be_bytes());
            code[jump_ok_pos..jump_ok_pos + 2].copy_from_slice(&mint_pc.to_be_bytes());
            code.push(0x5b); // JUMPDEST
        }

        // CALL(gas, TEST_WETH, 0, 0, 0, 0, 0); if success -> STOP, else REVERT
        code.extend_from_slice(&[0x5f, 0x5f, 0x5f, 0x5f, 0x5f, 0x73]);
        code.extend_from_slice(TEST_WETH.as_slice());
        code.extend_from_slice(&[0x5a, 0xf1]);
        let ok_pc = u16::try_from(code.len() + 7).expect("ok_pc fits u16");
        code.push(0x61);
        code.extend_from_slice(&ok_pc.to_be_bytes());
        code.extend_from_slice(&[0x57, 0x5f, 0x5f, 0xfd, 0x5b, 0x00]);
        code
    }

    #[test]
    fn c15_1_config_defaults_env_parsing_validation_and_scaled_amount_math() {
        let def = ScaleDownLadderConfig::default();
        assert!(def.enabled);
        assert_eq!(def.scale_bps, 3_500);
        assert_eq!(def.min_primary_gross_wei, 80_000_000_000_000);
        assert_eq!(def.min_scaled_amount_ratio_bps, 250);
        assert!(def.validate().is_ok());

        // Empty env -> exact defaults.
        let empty = ScaleDownLadderConfig::from_env_lookup(|_| None).expect("default env");
        assert_eq!(empty, def);

        // Valid env overrides.
        let env_map = BTreeMap::from([
            (ENV_SCALE_DOWN_ENABLED, "false"),
            (ENV_SCALE_DOWN_BPS, "5000"),
            (ENV_SCALE_DOWN_MIN_GROSS_WEI, "120000000000000"),
        ]);
        let custom = ScaleDownLadderConfig::from_env_lookup(|k| env_map.get(k).map(|s| (*s).into()))
            .expect("custom env");
        assert!(!custom.enabled);
        assert_eq!(custom.scale_bps, 5_000);
        assert_eq!(custom.min_primary_gross_wei, 120_000_000_000_000);

        // Boundary scale_bps: 500 and 8500 valid; 499 and 8501 fail closed!
        for valid_bps in ["500", "3500", "8500"] {
            let parsed = ScaleDownLadderConfig::from_env_lookup(|k| {
                (k == ENV_SCALE_DOWN_BPS).then(|| valid_bps.into())
            })
            .expect("boundary bps valid");
            assert_eq!(parsed.scale_bps, valid_bps.parse::<u16>().expect("u16"));
        }
        for bad_bps in ["0", "499", "8501", "10000", "abc"] {
            assert!(
                ScaleDownLadderConfig::from_env_lookup(|k| {
                    (k == ENV_SCALE_DOWN_BPS).then(|| bad_bps.into())
                })
                .is_err(),
                "expected {bad_bps} to fail closed"
            );
        }
        assert!(
            ScaleDownLadderConfig::from_env_lookup(|k| {
                (k == ENV_SCALE_DOWN_ENABLED).then(|| "maybe".into())
            })
            .is_err()
        );
        assert!(
            ScaleDownLadderConfig::from_env_lookup(|k| {
                (k == ENV_SCALE_DOWN_MIN_GROSS_WEI).then(|| "-5".into())
            })
            .is_err()
        );

        // Overflow-safe `compute_scaled_amount_checked`:
        assert_eq!(
            def.compute_scaled_amount(U256::from(1_000_000_000_000_000_000u128)),
            Some(U256::from(350_000_000_000_000_000u128))
        );
        assert_eq!(def.compute_scaled_amount(U256::ZERO), None);
        assert_eq!(def.compute_scaled_amount(U256::from(1u64)), None);
        assert_eq!(def.compute_scaled_amount(U256::from(2u64)), None);
        assert_eq!(def.compute_scaled_amount(U256::from(3u64)), Some(U256::from(1u64)));

        // U256::MAX must NOT overflow or panic!
        let max_scaled = def
            .compute_scaled_amount(U256::MAX)
            .expect("U256::MAX scales cleanly without overflow");
        assert!(max_scaled > U256::ZERO && max_scaled < U256::MAX);
    }

    #[test]
    fn c15_1_eligibility_gate_matrix_fail_closed() {
        let cfg = ScaleDownLadderConfig::default();
        let good_gross = U256::from(200_000_000_000_000u128); // 200 µETH >= 80 µETH
        let good_amt = U256::from(1_000_000_000_000_000_000u128); // 1 WETH
        let eligible_winner = mk_synthetic_winner(
            WaveSettlementWinnerKind::SingleCycle,
            Some(WethSweepEncodingMode::V5Dynamic0x17),
            good_gross,
            good_amt,
        );

        // 1. Happy path: StateStream + SingleCycle + V5Dynamic0x17 + gross >= 80 µETH + valid amount.
        assert!(should_emit_scale_down_rung(
            &cfg,
            OpportunitySource::StateStream,
            &eligible_winner
        ));
        assert_eq!(
            check_scale_down_eligibility(&cfg, OpportunitySource::StateStream, &eligible_winner),
            Ok(U256::from(350_000_000_000_000_000u128))
        );

        // 2. Disabled config -> false (Disabled).
        let disabled = ScaleDownLadderConfig {
            enabled: false,
            ..cfg
        };
        assert!(!should_emit_scale_down_rung(
            &disabled,
            OpportunitySource::StateStream,
            &eligible_winner
        ));
        assert_eq!(
            check_scale_down_eligibility(&disabled, OpportunitySource::StateStream, &eligible_winner),
            Err(ScaleDownSkipReason::Disabled)
        );

        // 3. Invalid scale_bps -> false (InvalidConfig).
        let invalid = ScaleDownLadderConfig {
            scale_bps: 9_000,
            ..cfg
        };
        assert_eq!(
            check_scale_down_eligibility(&invalid, OpportunitySource::StateStream, &eligible_winner),
            Err(ScaleDownSkipReason::InvalidConfig)
        );

        // 4. Every non-StateStream OpportunitySource MUST be skipped (atomic victim bundles, Claim, BlockScan).
        for src in ALL_OPPORTUNITY_SOURCES {
            if src == OpportunitySource::StateStream {
                continue;
            }
            assert!(
                !should_emit_scale_down_rung(&cfg, src, &eligible_winner),
                "source {src:?} MUST NOT emit scale-down rung"
            );
            assert_eq!(
                check_scale_down_eligibility(&cfg, src, &eligible_winner),
                Err(ScaleDownSkipReason::UnsupportedSource)
            );
        }

        // 5. PackedMultiCycle0x16 -> skipped (PackedMultiCycleWinner).
        let packed_winner = mk_synthetic_winner(
            WaveSettlementWinnerKind::PackedMultiCycle0x16,
            Some(WethSweepEncodingMode::V5Dynamic0x17),
            good_gross,
            good_amt,
        );
        assert_eq!(
            check_scale_down_eligibility(&cfg, OpportunitySource::StateStream, &packed_winner),
            Err(ScaleDownSkipReason::PackedMultiCycleWinner)
        );

        // 6. Any non-V5Dynamic0x17 sweep mode -> skipped (NonV5DynamicSweep).
        for mode in [
            None,
            Some(WethSweepEncodingMode::PriorityFee0x08),
            Some(WethSweepEncodingMode::V3Fast0x12),
            Some(WethSweepEncodingMode::V2Native0x10),
            Some(WethSweepEncodingMode::LegacyTipper),
        ] {
            let non_v5 = mk_synthetic_winner(
                WaveSettlementWinnerKind::SingleCycle,
                mode,
                good_gross,
                good_amt,
            );
            assert_eq!(
                check_scale_down_eligibility(&cfg, OpportunitySource::StateStream, &non_v5),
                Err(ScaleDownSkipReason::NonV5DynamicSweep),
                "mode {mode:?} MUST be skipped"
            );
        }

        // 7. Micro-arb below min_primary_gross_wei (80 µETH) -> skipped (PrimaryGrossBelowMin).
        let micro_winner = mk_synthetic_winner(
            WaveSettlementWinnerKind::SingleCycle,
            Some(WethSweepEncodingMode::V5Dynamic0x17),
            U256::from(79_999_999_999_999u128),
            good_amt,
        );
        assert_eq!(
            check_scale_down_eligibility(&cfg, OpportunitySource::StateStream, &micro_winner),
            Err(ScaleDownSkipReason::PrimaryGrossBelowMin)
        );

        // 8. Tiny primary_amount yielding scaled_amount == 0 -> skipped (InvalidScaledAmount).
        let tiny_amt_winner = mk_synthetic_winner(
            WaveSettlementWinnerKind::SingleCycle,
            Some(WethSweepEncodingMode::V5Dynamic0x17),
            good_gross,
            U256::from(2u64),
        );
        assert_eq!(
            check_scale_down_eligibility(&cfg, OpportunitySource::StateStream, &tiny_amt_winner),
            Err(ScaleDownSkipReason::InvalidScaledAmount)
        );
    }

    #[test]
    fn c15_1_end_to_end_revm_blackbox_scale_down_emits_verified_0x17_rung_for_slot0_and_slot1() {
        let _hot_test_guard = crate::HOT_POOL_TEST_LOCK.blocking_lock();
        let (compiler, compiled_tpl) = build_test_compiler_and_template();
        let cached_tpl = CycleTemplateCache::validate_entry(&compiled_tpl.to_cache_entry())
            .expect("validate cached template");

        // Determine exact patched amount offset directly from the compiled template so our
        // synthetic EVM executor verifies the REAL patched 35% amountIn bytes!
        let (amt_offset, is_16b) = if let Some(&off) = compiled_tpl.amount_offsets_16.first() {
            (off as usize, true)
        } else {
            (
                *compiled_tpl
                    .amount_offsets_32
                    .first()
                    .expect("template must have amount offset") as usize,
                false,
            )
        };

        let primary_amount = U256::from(2_000_000_000_000_000_000u128); // 2 WETH
        let expected_scaled_amount = U256::from(700_000_000_000_000_000u128); // 0.7 WETH (35%)
        // Mid-block partial liquidity cap: 1.0 WETH (strictly between 0.7 WETH and 2.0 WETH)!
        // Primary 2.0 WETH would REVERT on this mid-block state, while scaled 0.7 WETH SUCCEEDS!
        let mid_block_liquidity_cap = U256::from(1_000_000_000_000_000_000u128);
        let scaled_realized_profit = U256::from(25_000_000_000_000_000u128); // 0.025 WETH

        let exec_code =
            build_amount_aware_executor_code(amt_offset, is_16b, Some(mid_block_liquidity_cap));
        let revm =
            seed_revm_with_executor_and_weth_mint(exec_code, U256::from(1u64), scaled_realized_profit);

        let clock = VirtualClock::new(1_798_200_500_010);
        let packer = SettlementAndPacker::new(SettlementConfig::default());
        let base_ctx = mk_base_ctx(10_000_000_000, U256::from(10_000_000_000_000_000_000u128));
        let primary_winner = mk_synthetic_winner(
            WaveSettlementWinnerKind::SingleCycle,
            Some(WethSweepEncodingMode::V5Dynamic0x17),
            U256::from(60_000_000_000_000_000u128),
            primary_amount,
        );
        let mut deps = WaveDependencyVersions::default();
        deps.pinned_venue_versions
            .insert("maker-a".to_string(), 11);
        deps.shared_state_versions
            .insert(format!("{TEST_POOL_A:#x}"), 22);
        let primary_candidate = SettlementCandidateInput {
            cycle_index: 0,
            edge_ids: compiled_tpl.rotated_edge_ids.clone(),
            profit_token: TEST_WETH,
            amount_in_raw: primary_amount,
            gross_profit_weth: U256::from(60_000_000_000_000_000u128),
            simulated_profit_weth: Some(U256::from(60_000_000_000_000_000u128)),
            raw_swap_gas_used: 120_000,
            pre_refund_inner_gas_used: Some(120_000),
            standalone_tx_gas_measured: true,
            pre_weth_balance: Some(U256::ZERO),
            pre_balance_slot: Some(U256::from(1u64)),
            execute_calldata_hex: build_raw_execute_calldata_hex(&[0x04, 0x05]),
            conflict_resources: vec![format!("{TEST_POOL_A:#x}")],
            prop_amm_legs: Vec::new(),
            flashloan_borrow: None,
            dependencies: deps,
        };
        let cfg = ScaleDownLadderConfig::default();

        // 1. Test `CompiledCycleTemplateOnly` fast-path on `maker_slot == 0`:
        let eval_compiled = evaluate_scale_down_fallback_wave(&ScaleDownEvalInput {
            config: &cfg,
            source: OpportunitySource::StateStream,
            maker_slot: 0,
            primary_winner: &primary_winner,
            primary_candidate: &primary_candidate,
            profit_tail_edge_id: None,
            template: ScaleDownTemplateSource::Compiled(&compiled_tpl),
            route_cap: None,
            compiler: &compiler,
            packer: &packer,
            revm_core: &revm,
            session: None,
            base_ctx: &base_ctx,
            compute_ctx: SettlementComputeContext::default(),
            clock: &clock,
        })
        .expect("compiled scale-down must not error")
        .expect("scaled 35% rung must succeed under 1.0 WETH mid-block cap!");

        assert_eq!(
            eval_compiled.settled.kind,
            WaveSettlementWinnerKind::SingleCycle
        );
        assert_eq!(
            eval_compiled.settled.sweep_mode,
            Some(WethSweepEncodingMode::V5Dynamic0x17)
        );
        assert_eq!(
            eval_compiled.settled.optimal_amount_in_raw,
            expected_scaled_amount
        );
        assert_eq!(
            eval_compiled.settled.wave_candidate.logical_replacement_uuid,
            "state-stream:titan-eu:scale3500:26736284"
        );
        assert_ne!(
            eval_compiled.settled.wave_candidate.logical_replacement_uuid,
            primary_winner.wave_candidate.logical_replacement_uuid
        );
        assert_eq!(eval_compiled.settled.wave_candidate.nonce, 0);
        let final_hex = format!(
            "0x{}",
            hex::encode(&eval_compiled.settled.wave_candidate.calldata)
        );
        let decoded_script =
            decode_botvm_execute_script(&final_hex).expect("decode final 0x17 BotVM script");
        assert_eq!(
            decoded_script.first().copied(),
            Some(BOTVM_DYNAMIC_WETH_SWEEP_OPCODE),
            "decoded BotVM script must wrap scaled execution in V5Dynamic0x17 opcode"
        );
        // Also prove the 100% primary raw calldata actually REVERTS under the 1.0 WETH mid-block
        // liquidity cap while the 35% scaled rung passed!
        let (primary_raw_bytes, _, _) = compiler
            .compile_or_patch_cycle_amount(
                Some(&compiled_tpl),
                &primary_candidate.edge_ids,
                &u256_to_bigint(primary_amount),
                None,
                None,
            )
            .expect("patch primary amount");
        let primary_raw_hex = format!("0x{}", hex::encode(&primary_raw_bytes));
        let primary_midblock_ver = packer
            .verify_calldata_on_revm(
                &revm,
                &base_ctx,
                &primary_raw_hex,
                TEST_WETH,
                Some(U256::from(1u64)),
                500_000,
                &clock,
            )
            .expect("verify primary mid-block");
        assert!(
            !primary_midblock_ver.ok,
            "100% primary (2.0 WETH) MUST revert under 1.0 WETH mid-block cap while 35% (0.7 WETH) survives!"
        );
        assert_eq!(
            eval_compiled.settled.economics.gross_profit_wei,
            scaled_realized_profit
        );
        assert!(eval_compiled.settled.economics.coinbase_bid_wei > U256::ZERO);
        assert!(
            eval_compiled.settled.economics.expected_net_profit_wei
                >= packer.config().min_net_profit_wei
        );
        assert!(eval_compiled.settled.final_sweep_verification.is_some());
        assert_eq!(
            eval_compiled.settled.wave_candidate.pinned_venue_versions,
            vec![("maker-a".to_string(), 11)]
        );
        assert_eq!(
            eval_compiled.settled.wave_candidate.shared_state_versions,
            vec![(format!("{TEST_POOL_A:#x}"), 22)]
        );
        assert!(eval_compiled.summary.patch_used_template_fast_path);
        assert!(eval_compiled.summary.scaled_raw_swap_gas_used > 0);
        assert!(eval_compiled.summary.scaled_base_billed_gas.is_some());
        assert!(eval_compiled.summary.scaled_gas_budget_floor_wei.is_some());
        assert!(eval_compiled.summary.scaled_expected_inner_gas.is_some());

        // 2. Test `CachedCycleTemplate` fast-path on `maker_slot == 1` (`slot1:scale3500`) ->
        //    identical calldata & economics to CompiledCycleTemplateOnly!
        let eval_cached = evaluate_scale_down_fallback_wave(&ScaleDownEvalInput {
            config: &cfg,
            source: OpportunitySource::StateStream,
            maker_slot: 1,
            primary_winner: &primary_winner,
            primary_candidate: &primary_candidate,
            profit_tail_edge_id: None,
            template: ScaleDownTemplateSource::Cached(&cached_tpl),
            route_cap: None,
            compiler: &compiler,
            packer: &packer,
            revm_core: &revm,
            session: None,
            base_ctx: &base_ctx,
            compute_ctx: SettlementComputeContext::default(),
            clock: &clock,
        })
        .expect("cached scale-down must not error")
        .expect("cached 35% rung must succeed");
        assert_eq!(
            eval_cached.settled.wave_candidate.logical_replacement_uuid,
            "state-stream:titan-eu:slot1:scale3500:26736284"
        );
        assert!(eval_cached.summary.patch_used_template_fast_path);
        assert_eq!(
            eval_cached.settled.wave_candidate.calldata,
            eval_compiled.settled.wave_candidate.calldata
        );
        assert_eq!(
            eval_cached.settled.economics,
            eval_compiled.settled.economics
        );

        // 3. Test `ScaleDownTemplateSource::None` (direct compile fallback via BackrunRouteCompiler).
        let eval_direct = evaluate_scale_down_fallback_wave(&ScaleDownEvalInput {
            config: &cfg,
            source: OpportunitySource::StateStream,
            maker_slot: 0,
            primary_winner: &primary_winner,
            primary_candidate: &primary_candidate,
            profit_tail_edge_id: None,
            template: ScaleDownTemplateSource::None,
            route_cap: None,
            compiler: &compiler,
            packer: &packer,
            revm_core: &revm,
            session: None,
            base_ctx: &base_ctx,
            compute_ctx: SettlementComputeContext::default(),
            clock: &clock,
        })
        .expect("direct compile scale-down must not error")
        .expect("direct compile 35% rung must succeed");
        assert!(!eval_direct.summary.patch_used_template_fast_path);
        assert_eq!(
            eval_direct.settled.wave_candidate.calldata,
            eval_compiled.settled.wave_candidate.calldata
        );
    }

    #[test]
    fn c15_1_fail_closed_on_revert_unprofitable_compile_error_cancel_and_r12_leak() {
        let _hot_test_guard = crate::HOT_POOL_TEST_LOCK.blocking_lock();
        let (compiler, compiled_tpl) = build_test_compiler_and_template();
        let clock = VirtualClock::new(1_798_200_500_010);
        let packer = SettlementAndPacker::new(SettlementConfig::default());
        let base_ctx = mk_base_ctx(10_000_000_000, U256::from(10_000_000_000_000_000_000u128));
        let primary_amount = U256::from(2_000_000_000_000_000_000u128);
        let primary_winner = mk_synthetic_winner(
            WaveSettlementWinnerKind::SingleCycle,
            Some(WethSweepEncodingMode::V5Dynamic0x17),
            U256::from(60_000_000_000_000_000u128),
            primary_amount,
        );
        let primary_candidate = SettlementCandidateInput {
            cycle_index: 0,
            edge_ids: compiled_tpl.rotated_edge_ids.clone(),
            profit_token: TEST_WETH,
            amount_in_raw: primary_amount,
            gross_profit_weth: U256::from(60_000_000_000_000_000u128),
            simulated_profit_weth: Some(U256::from(60_000_000_000_000_000u128)),
            raw_swap_gas_used: 120_000,
            pre_refund_inner_gas_used: Some(120_000),
            standalone_tx_gas_measured: true,
            pre_weth_balance: Some(U256::ZERO),
            pre_balance_slot: Some(U256::from(1u64)),
            execute_calldata_hex: build_raw_execute_calldata_hex(&[0x04, 0x05]),
            conflict_resources: vec![format!("{TEST_POOL_A:#x}")],
            prop_amm_legs: Vec::new(),
            flashloan_borrow: None,
            dependencies: WaveDependencyVersions::default(),
        };
        let cfg = ScaleDownLadderConfig::default();

        // 1. Reverting scaled execution on REVM -> Ok(Skipped(RevmReverted)) / Ok(None).
        let reverting_revm = seed_revm_with_executor_and_weth_mint(
            vec![0x60, 0x00, 0x60, 0x00, 0xfd], // PUSH1 0; PUSH1 0; REVERT
            U256::from(1u64),
            U256::from(25_000_000_000_000_000u128),
        );
        let rev_out = evaluate_scale_down_fallback_wave_detailed(&ScaleDownEvalInput {
            config: &cfg,
            source: OpportunitySource::StateStream,
            maker_slot: 0,
            primary_winner: &primary_winner,
            primary_candidate: &primary_candidate,
            profit_tail_edge_id: None,
            template: ScaleDownTemplateSource::Compiled(&compiled_tpl),
            route_cap: None,
            compiler: &compiler,
            packer: &packer,
            revm_core: &reverting_revm,
            session: None,
            base_ctx: &base_ctx,
            compute_ctx: SettlementComputeContext::default(),
            clock: &clock,
        })
        .expect("reverting scaled rung must return Ok(Skipped)");
        assert!(matches!(
            rev_out,
            ScaleDownRungOutcome::Skipped(ScaleDownSkipReason::RevmReverted)
        ));

        // 2. Unprofitable scaled execution (realized profit < gas floor + min_net) -> Ok(Skipped(UnprofitableOrZeroBid)).
        let tiny_profit_revm = seed_revm_with_executor_and_weth_mint(
            build_amount_aware_executor_code(0, true, None),
            U256::from(1u64),
            U256::from(50_000_000_000_000u128), // 50 µETH < ~100k gas * 10 gwei = 1_000 µETH!
        );
        let unprof_out = evaluate_scale_down_fallback_wave_detailed(&ScaleDownEvalInput {
            config: &cfg,
            source: OpportunitySource::StateStream,
            maker_slot: 0,
            primary_winner: &primary_winner,
            primary_candidate: &primary_candidate,
            profit_tail_edge_id: None,
            template: ScaleDownTemplateSource::Compiled(&compiled_tpl),
            route_cap: None,
            compiler: &compiler,
            packer: &packer,
            revm_core: &tiny_profit_revm,
            session: None,
            base_ctx: &base_ctx,
            compute_ctx: SettlementComputeContext::default(),
            clock: &clock,
        })
        .expect("unprofitable scaled rung must return Ok(Skipped)");
        assert!(matches!(
            unprof_out,
            ScaleDownRungOutcome::Skipped(ScaleDownSkipReason::UnprofitableOrZeroBid)
        ));

        // 3. Compile / patch failure (route mismatch against template) -> Ok(Skipped(CompileOrPatchFailed)).
        let mut mismatched_cand = primary_candidate.clone();
        mismatched_cand.edge_ids = vec!["unknown_edge_1".into(), "unknown_edge_2".into()];
        let compile_err_out = evaluate_scale_down_fallback_wave_detailed(&ScaleDownEvalInput {
            config: &cfg,
            source: OpportunitySource::StateStream,
            maker_slot: 0,
            primary_winner: &primary_winner,
            primary_candidate: &mismatched_cand,
            profit_tail_edge_id: None,
            template: ScaleDownTemplateSource::Compiled(&compiled_tpl),
            route_cap: None,
            compiler: &compiler,
            packer: &packer,
            revm_core: &tiny_profit_revm,
            session: None,
            base_ctx: &base_ctx,
            compute_ctx: SettlementComputeContext::default(),
            clock: &clock,
        })
        .expect("compile mismatch must fail closed as Ok(Skipped)");
        assert!(matches!(
            compile_err_out,
            ScaleDownRungOutcome::Skipped(ScaleDownSkipReason::CompileOrPatchFailed)
        ));

        // 4. Pre-cancelled token -> Ok(Skipped(CancelledOrExpired)).
        let mut cancelled_ctx = base_ctx.clone();
        cancelled_ctx.cancel_flag = Some(Arc::new(AtomicBool::new(true)));
        let cancel_out = evaluate_scale_down_fallback_wave_detailed(&ScaleDownEvalInput {
            config: &cfg,
            source: OpportunitySource::StateStream,
            maker_slot: 0,
            primary_winner: &primary_winner,
            primary_candidate: &primary_candidate,
            profit_tail_edge_id: None,
            template: ScaleDownTemplateSource::Compiled(&compiled_tpl),
            route_cap: None,
            compiler: &compiler,
            packer: &packer,
            revm_core: &tiny_profit_revm,
            session: None,
            base_ctx: &cancelled_ctx,
            compute_ctx: SettlementComputeContext::default(),
            clock: &clock,
        })
        .expect("cancelled context must return Ok(Skipped)");
        assert!(matches!(
            cancel_out,
            ScaleDownRungOutcome::Skipped(ScaleDownSkipReason::CancelledOrExpired)
        ));

        // 5. R-12 harness bytecode leak on owner -> Err("r12_harness_leak:...").
        let mut leaky_ctx = base_ctx;
        leaky_ctx.base_r3a_overrides.push(WireMdbxAccountOverride {
            address: TEST_OWNER,
            balance: None,
            nonce: None,
            inline_code: Some(vec![0x60, 0x00, 0x00]),
            code_bundle_id: None,
            state_clear: false,
            state_diff: Vec::new(),
        });
        let r12_err = evaluate_scale_down_fallback_wave(&ScaleDownEvalInput {
            config: &cfg,
            source: OpportunitySource::StateStream,
            maker_slot: 0,
            primary_winner: &primary_winner,
            primary_candidate: &primary_candidate,
            profit_tail_edge_id: None,
            template: ScaleDownTemplateSource::Compiled(&compiled_tpl),
            route_cap: None,
            compiler: &compiler,
            packer: &packer,
            revm_core: &tiny_profit_revm,
            session: None,
            base_ctx: &leaky_ctx,
            compute_ctx: SettlementComputeContext::default(),
            clock: &clock,
        })
        .expect_err("R-12 harness leak on owner MUST fail loudly with Err");
        assert!(r12_err.starts_with("r12_harness_leak:"));
    }
}
