//! Pure-Rust submission fee-cap & bundle routing policy core (`#![forbid(unsafe_code)]`).
//!
//! Zero-JSON typed port of `listener/src/shared/submission-fees.ts`,
//! `listener/src/shared/coinbase-bribe.ts`, `listener/src/shared/profit-mode.ts`, and
//! `listener/src/searcher/execution/bundle-router.ts` (`729c7db1`), verified 1:1 via
//! `/rust-anything gate`.

#![forbid(unsafe_code)]

use alloy_primitives::I256;

/// Canonical Ethereum mainnet WETH address (lowercase).
pub const WETH_ADDRESS_LOWER: &str = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2"; // recorded-literal: ADDR.WETH constant

/// Minimum EOA wallet ETH reserve kept untouched (`0.0005 ETH`).
pub const BRIBE_WALLET_RESERVE_WEI: u128 = 500_000_000_000_000;

/// JS `Number.MAX_SAFE_INTEGER` (`2^53 - 1`).
pub const MAX_SAFE_GAS_UNITS: u64 = 9_007_199_254_740_991;

/// Maximum `uint32` gas operand accepted by BotVM v5 opcode `0x17`.
pub const MAX_DYNAMIC_WETH_SWEEP_GAS_U32: u64 = u32::MAX as u64;

/// Bribe share in bps under experimental `positive-gross-profit` mode (`99%`).
pub const POSITIVE_GROSS_PROFIT_BRIBE_BPS: u64 = 9_900;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum BribeGasBasis {
    GasLimit,
    MeasuredGas,
}

impl BribeGasBasis {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::GasLimit => "gas-limit",
            Self::MeasuredGas => "measured-gas",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum BribePaymentMode {
    GasPriorityFee,
    CoinbaseTransfer,
}

impl BribePaymentMode {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::GasPriorityFee => "gas-priority-fee",
            Self::CoinbaseTransfer => "coinbase-transfer",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ProfitMode {
    PositiveEv,
    PositiveGrossProfit,
}

impl ProfitMode {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::PositiveEv => "positive-ev",
            Self::PositiveGrossProfit => "positive-gross-profit",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum BundleSubmissionMode {
    VictimBundle,
    HashOnly,
    Standalone,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SubmissionFeeInput {
    pub measured_gas_used: I256,
    pub target_base_fee: I256,
    pub bribe_wei: I256,
    pub wallet_balance: I256,
    pub basis: BribeGasBasis,
    pub payment_mode: BribePaymentMode,
    pub expected_profit_eth: Option<I256>,
    pub profit_mode: ProfitMode,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SubmissionFeeOutput {
    pub payment_mode: BribePaymentMode,
    pub basis: BribeGasBasis,
    pub gas_limit: I256,
    pub denominator: I256,
    pub bribe_budget: I256,
    pub priority_fee: I256,
    pub max_fee_per_gas: I256,
    pub wallet_limited: bool,
    pub estimated_bribe_wei: I256,
    pub max_bribe_wei: I256,
    pub worst_gas_cost_wei: I256,
    pub estimated_net_wei: Option<I256>,
    pub net_at_gas_limit_wei: Option<I256>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SafetyRejection {
    pub builder: &'static str,
    pub error: &'static str,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ProductionEconomicsInput {
    pub profit_mode: ProfitMode,
    pub mode: Option<BundleSubmissionMode>,
    pub leaves_standing_position: bool,
    pub gas_used: Option<I256>,
    pub max_base_fee_per_gas: Option<I256>,
    pub bribe_wei: Option<I256>,
    pub expected_profit: I256,
    pub expected_profit_eth: Option<I256>,
}

pub fn resolve_bribe_gas_basis(value: Option<&str>) -> Result<BribeGasBasis, String> {
    match value {
        None | Some("gas-limit") => Ok(BribeGasBasis::GasLimit),
        Some("measured-gas") => Ok(BribeGasBasis::MeasuredGas),
        _ => Err("SEARCHER_BRIBE_GAS_BASIS must be gas-limit or measured-gas".to_string()),
    }
}

pub fn resolve_bribe_payment_mode(value: Option<&str>) -> Result<BribePaymentMode, String> {
    match value {
        None | Some("" | "gas-priority-fee" | "priority-fee") => {
            Ok(BribePaymentMode::GasPriorityFee)
        }
        Some("coinbase" | "coinbase-transfer") => Ok(BribePaymentMode::CoinbaseTransfer),
        _ => Err("SEARCHER_BRIBE_MODE must be gas-priority-fee or coinbase".to_string()),
    }
}

pub fn can_pay_bribe_via_coinbase(
    mode: Option<BribePaymentMode>,
    profit_token: Option<&str>,
) -> bool {
    mode == Some(BribePaymentMode::CoinbaseTransfer)
        && profit_token.is_some_and(|tok| tok.eq_ignore_ascii_case(WETH_ADDRESS_LOWER))
}

pub fn resolve_profit_mode(value: Option<&str>) -> Result<ProfitMode, String> {
    match value {
        None | Some("positive-ev") => Ok(ProfitMode::PositiveEv),
        Some("positive-gross-profit") => Ok(ProfitMode::PositiveGrossProfit),
        _ => Err("profit mode must be positive-ev or positive-gross-profit".to_string()),
    }
}

pub fn permit_allows_profit_mode(permit: Option<ProfitMode>, submission: ProfitMode) -> bool {
    let mode = permit.unwrap_or(ProfitMode::PositiveEv);
    mode == submission
        || (mode == ProfitMode::PositiveGrossProfit && submission == ProfitMode::PositiveEv)
}

pub fn positive_gross_profit_bid(profit_eth: I256) -> Result<I256, String> {
    if profit_eth <= I256::ZERO {
        return Ok(I256::ZERO);
    }
    let scaled = profit_eth
        .checked_mul(I256::try_from(POSITIVE_GROSS_PROFIT_BRIBE_BPS).unwrap_or(I256::ZERO))
        .ok_or_else(|| "positive_gross_profit_bid overflow".to_string())?;
    scaled
        .checked_div(I256::try_from(10_000i64).unwrap_or(I256::ONE))
        .ok_or_else(|| "positive_gross_profit_bid division error".to_string())
}

pub fn resolve_dynamic_expected_inner_gas(
    raw_swap_gas_used: I256,
    pre_refund_inner_gas_used: Option<I256>,
) -> Result<I256, String> {
    let max_u32 = I256::try_from(MAX_DYNAMIC_WETH_SWEEP_GAS_U32).unwrap_or(I256::ZERO);
    if let Some(pre) = pre_refund_inner_gas_used.filter(|&v| v > I256::ZERO) {
        return Ok(if pre > max_u32 { max_u32 } else { pre });
    }
    if raw_swap_gas_used <= I256::ZERO {
        return Ok(I256::ZERO);
    }
    let upper = raw_swap_gas_used
        .checked_mul(I256::try_from(5i64).unwrap_or(I256::ZERO))
        .and_then(|v| v.checked_add(I256::try_from(3i64).unwrap_or(I256::ZERO)))
        .and_then(|v| v.checked_div(I256::try_from(4i64).unwrap_or(I256::ONE)))
        .ok_or_else(|| "resolve_dynamic_expected_inner_gas overflow".to_string())?;
    Ok(if upper > max_u32 { max_u32 } else { upper })
}

pub fn capped_bribe_wei(
    distributable: I256,
    bribe_bps: I256,
    minimum_net: I256,
) -> Result<I256, String> {
    if distributable <= minimum_net {
        return Ok(I256::ZERO);
    }
    let ceiling = distributable
        .checked_sub(minimum_net)
        .ok_or_else(|| "capped_bribe_wei ceiling underflow".to_string())?;
    let bid = distributable
        .checked_mul(bribe_bps)
        .and_then(|v| v.checked_div(I256::try_from(10_000i64).unwrap_or(I256::ONE)))
        .ok_or_else(|| "capped_bribe_wei overflow".to_string())?;
    Ok(if bid < ceiling { bid } else { ceiling })
}

pub fn compute_submission_fees(input: SubmissionFeeInput) -> Result<SubmissionFeeOutput, String> {
    let gas = input.measured_gas_used;
    let base = input.target_base_fee;
    let bribe_wei = input.bribe_wei;
    let wallet_balance = input.wallet_balance;
    let max_safe = I256::try_from(MAX_SAFE_GAS_UNITS).unwrap_or(I256::ZERO);
    let reserve = I256::try_from(BRIBE_WALLET_RESERVE_WEI).unwrap_or(I256::ZERO);

    if gas <= I256::ZERO
        || gas > max_safe
        || base <= I256::ZERO
        || bribe_wei < I256::ZERO
        || wallet_balance < I256::ZERO
    {
        return Err("invalid submission fee inputs".to_string());
    }

    let base_times_gas = base
        .checked_mul(gas)
        .ok_or_else(|| "base * gas overflow".to_string())?;

    if input.profit_mode == ProfitMode::PositiveGrossProfit {
        let valid = input.basis == BribeGasBasis::MeasuredGas
            && input
                .expected_profit_eth
                .is_some_and(|p| p > I256::ZERO && positive_gross_profit_bid(p) == Ok(bribe_wei));
        if !valid {
            return Err(
                "gross-profit requires measured-gas and a 99% positive simulated-profit bid"
                    .to_string(),
            );
        }
    } else if input.basis == BribeGasBasis::MeasuredGas {
        let required = base_times_gas
            .checked_add(bribe_wei)
            .ok_or_else(|| "base * gas + bribe overflow".to_string())?;
        if input
            .expected_profit_eth
            .is_none_or(|profit| profit <= required)
        {
            return Err(
                "measured-gas bribe requires positive EV-approved expected profit".to_string(),
            );
        }
    }

    let gas_limit = gas
        .checked_mul(I256::try_from(13i64).unwrap_or(I256::ZERO))
        .and_then(|v| v.checked_add(I256::try_from(9i64).unwrap_or(I256::ZERO)))
        .and_then(|v| v.checked_div(I256::try_from(10i64).unwrap_or(I256::ONE)))
        .ok_or_else(|| "gas_limit overflow".to_string())?;
    let base_times_limit = base
        .checked_mul(gas_limit)
        .ok_or_else(|| "base * gas_limit overflow".to_string())?;
    let gas_limit_plus_reserve = base_times_limit
        .checked_add(reserve)
        .ok_or_else(|| "gas_limit_plus_reserve overflow".to_string())?;
    let denominator = match input.basis {
        BribeGasBasis::MeasuredGas => gas,
        BribeGasBasis::GasLimit => gas_limit,
    };

    if input.payment_mode == BribePaymentMode::CoinbaseTransfer {
        let Some(expected_profit) = input.expected_profit_eth else {
            return Err(
                "coinbase-transfer bribe requires expectedProfitEth >= bribeWei".to_string(),
            );
        };
        if expected_profit <= I256::ZERO || bribe_wei > expected_profit {
            return Err(
                "coinbase-transfer bribe requires expectedProfitEth >= bribeWei".to_string(),
            );
        }
        if wallet_balance < gas_limit_plus_reserve {
            return Err("wallet cannot cover gas limit and reserve".to_string());
        }
        let worst_gas_cost_wei = base_times_limit;
        let estimated_net = expected_profit
            .checked_sub(base_times_gas)
            .and_then(|v| v.checked_sub(bribe_wei))
            .ok_or_else(|| "estimated_net overflow".to_string())?;
        let net_at_limit = expected_profit
            .checked_sub(worst_gas_cost_wei)
            .and_then(|v| v.checked_sub(bribe_wei))
            .ok_or_else(|| "net_at_limit overflow".to_string())?;
        return Ok(SubmissionFeeOutput {
            payment_mode: input.payment_mode,
            basis: input.basis,
            gas_limit,
            denominator,
            bribe_budget: bribe_wei,
            priority_fee: I256::ZERO,
            max_fee_per_gas: base,
            wallet_limited: false,
            estimated_bribe_wei: bribe_wei,
            max_bribe_wei: bribe_wei,
            worst_gas_cost_wei,
            estimated_net_wei: Some(estimated_net),
            net_at_gas_limit_wei: Some(net_at_limit),
        });
    }

    if input.basis == BribeGasBasis::MeasuredGas && wallet_balance < gas_limit_plus_reserve {
        return Err("wallet cannot cover gas limit and reserve".to_string());
    }
    let headroom = if wallet_balance > gas_limit_plus_reserve {
        wallet_balance
            .checked_sub(gas_limit_plus_reserve)
            .ok_or_else(|| "headroom underflow".to_string())?
    } else {
        I256::ZERO
    };
    let wallet_budget = match input.basis {
        BribeGasBasis::MeasuredGas => headroom
            .checked_div(gas_limit)
            .and_then(|q| q.checked_mul(gas))
            .ok_or_else(|| "wallet_budget overflow".to_string())?,
        BribeGasBasis::GasLimit => headroom,
    };
    let bribe_budget = if bribe_wei < wallet_budget {
        bribe_wei
    } else {
        wallet_budget
    };
    let priority_fee = bribe_budget
        .checked_div(denominator)
        .ok_or_else(|| "priority_fee division error".to_string())?;
    if input.profit_mode == ProfitMode::PositiveGrossProfit {
        let target_pf = bribe_wei
            .checked_div(gas)
            .ok_or_else(|| "target priority_fee division error".to_string())?;
        if priority_fee != target_pf {
            return Err("wallet cannot cover 99% gross-profit bid and reserve".to_string());
        }
    }
    let max_fee_per_gas = base
        .checked_add(priority_fee)
        .ok_or_else(|| "max_fee_per_gas overflow".to_string())?;
    let estimated_bribe_wei = priority_fee
        .checked_mul(gas)
        .ok_or_else(|| "estimated_bribe_wei overflow".to_string())?;
    let max_bribe_wei = priority_fee
        .checked_mul(gas_limit)
        .ok_or_else(|| "max_bribe_wei overflow".to_string())?;
    let worst_gas_cost_wei = max_fee_per_gas
        .checked_mul(gas_limit)
        .ok_or_else(|| "worst_gas_cost_wei overflow".to_string())?;
    let estimated_net_wei = match input.expected_profit_eth {
        None => None,
        Some(p) => {
            let cost = max_fee_per_gas
                .checked_mul(gas)
                .ok_or_else(|| "max_fee * gas overflow".to_string())?;
            Some(
                p.checked_sub(cost)
                    .ok_or_else(|| "estimated_net_wei overflow".to_string())?,
            )
        }
    };
    let net_at_gas_limit_wei = match input.expected_profit_eth {
        None => None,
        Some(p) => Some(
            p.checked_sub(worst_gas_cost_wei)
                .ok_or_else(|| "net_at_gas_limit_wei overflow".to_string())?,
        ),
    };

    Ok(SubmissionFeeOutput {
        payment_mode: input.payment_mode,
        basis: input.basis,
        gas_limit,
        denominator,
        bribe_budget,
        priority_fee,
        max_fee_per_gas,
        wallet_limited: bribe_budget < bribe_wei,
        estimated_bribe_wei,
        max_bribe_wei,
        worst_gas_cost_wei,
        estimated_net_wei,
        net_at_gas_limit_wei,
    })
}

pub fn standing_position_safety_reject(
    has_safety: bool,
    leaves_standing_position: bool,
    authorized: bool,
) -> Option<SafetyRejection> {
    if has_safety && leaves_standing_position && !authorized {
        Some(SafetyRejection {
            builder: "safety-reject",
            error: "standing_position_unauthorized",
        })
    } else {
        None
    }
}

pub fn production_economics_safety_reject(
    input: ProductionEconomicsInput,
) -> Result<Option<SafetyRejection>, String> {
    if input.profit_mode == ProfitMode::PositiveGrossProfit
        && (input.mode != Some(BundleSubmissionMode::Standalone) || input.leaves_standing_position)
    {
        return Ok(Some(SafetyRejection {
            builder: "economics-reject",
            error: "gross_profit_requires_atomic_standalone",
        }));
    }
    let max_safe = I256::try_from(MAX_SAFE_GAS_UNITS).unwrap_or(I256::ZERO);
    let gas_used = input.gas_used.unwrap_or(I256::ZERO);
    if gas_used <= I256::ZERO || gas_used > max_safe {
        return Ok(Some(SafetyRejection {
            builder: "economics-reject",
            error: "missing_measured_gas",
        }));
    }
    let Some(max_base_fee) = input.max_base_fee_per_gas else {
        return Ok(Some(SafetyRejection {
            builder: "economics-reject",
            error: "missing_target_base_fee",
        }));
    };
    if max_base_fee <= I256::ZERO {
        return Ok(Some(SafetyRejection {
            builder: "economics-reject",
            error: "missing_target_base_fee",
        }));
    }
    let Some(bribe_wei) = input.bribe_wei else {
        return Ok(Some(SafetyRejection {
            builder: "economics-reject",
            error: "missing_absolute_bribe_budget",
        }));
    };
    if bribe_wei < I256::ZERO {
        return Ok(Some(SafetyRejection {
            builder: "economics-reject",
            error: "missing_absolute_bribe_budget",
        }));
    }
    let Some(expected_profit_eth) = input.expected_profit_eth else {
        return Ok(Some(SafetyRejection {
            builder: "economics-reject",
            error: "missing_expected_profit_eth",
        }));
    };
    if expected_profit_eth <= I256::ZERO {
        return Ok(Some(SafetyRejection {
            builder: "economics-reject",
            error: "missing_expected_profit_eth",
        }));
    }
    if input.profit_mode == ProfitMode::PositiveGrossProfit {
        let req_bid = positive_gross_profit_bid(expected_profit_eth)?;
        if input.expected_profit <= I256::ZERO || bribe_wei != req_bid {
            return Ok(Some(SafetyRejection {
                builder: "economics-reject",
                error: "gross_profit_requires_99pct_positive_bid",
            }));
        }
    } else {
        let total_cost = max_base_fee
            .checked_mul(gas_used)
            .and_then(|v| v.checked_add(bribe_wei))
            .ok_or_else(|| "production economics gas cost overflow".to_string())?;
        if expected_profit_eth <= total_cost {
            return Ok(Some(SafetyRejection {
                builder: "economics-reject",
                error: "non_positive_ev_budget",
            }));
        }
    }
    Ok(None)
}

/// Computes the exact EIP-1559 worst-case `baseFeePerGas` ceiling across a multi-block
/// submission span (`target_block ..= target_block + target_block_span - 1`).
///
/// Under EIP-1559, each 100%-full block increases `baseFeePerGas` by at most
/// `max(1, floor(baseFee / 8))` (`+12.5%`). For `target_block_span <= 1` returns
/// `base_fee_wei` unchanged.
pub fn eip1559_max_base_fee_for_span(base_fee_wei: u128, target_block_span: u64) -> u128 {
    if base_fee_wei == 0 || target_block_span <= 1 {
        return base_fee_wei;
    }
    let mut cap = base_fee_wei;
    for _ in 1..target_block_span {
        let step = (cap / 8).max(1);
        cap = cap.saturating_add(step);
    }
    cap
}

/// Computes the effective EIP-1559 `maxFeePerGas` for a multi-block OFA submission
/// (`target_block_span > 1`), ensuring the signed transaction remains valid on blocks
/// `N + 1 .. N + span - 1` even if `baseFeePerGas` rises at the maximum EIP-1559 rate.
///
/// - In `CoinbaseTransfer` mode (`priority_fee_wei == 0`), EIP-1559 charges strictly
///   `block.baseFeePerGas` on-chain, so lifting `maxFeePerGas` costs **0 extra wei** on
///   block `N` while preventing `N + 1` / `N + 2` rejection due to `maxFeePerGas < baseFee`.
/// - Strictly honors `safety_max_gas_price_wei` and (when provided) EOA upfront balance
///   `available_wallet_for_gas_wei / gas_limit`, and never drops below `current_max_fee_wei`.
pub fn effective_max_fee_for_span(
    current_max_fee_wei: u128,
    priority_fee_wei: u128,
    gas_limit: u64,
    target_block_span: u64,
    safety_max_gas_price_wei: u128,
    available_wallet_for_gas_wei: Option<u128>,
) -> u128 {
    if target_block_span <= 1 || current_max_fee_wei == 0 {
        return current_max_fee_wei;
    }
    let implied_base = current_max_fee_wei.saturating_sub(priority_fee_wei);
    let worst_base = eip1559_max_base_fee_for_span(implied_base, target_block_span);
    let mut desired = worst_base.saturating_add(priority_fee_wei);
    if safety_max_gas_price_wei > 0 {
        desired = desired.min(safety_max_gas_price_wei);
    }
    if let Some(avail_wei) = available_wallet_for_gas_wei {
        if gas_limit > 0 {
            let wallet_cap_per_gas = avail_wei / u128::from(gas_limit);
            desired = desired.min(wallet_cap_per_gas);
        }
    }
    desired.max(current_max_fee_wei)
}

#[cfg(test)]
mod span_max_fee_tests {
    use super::*;

    #[test]
    fn eip1559_span_ceiling_covers_real_mainnet_26742410_and_26742379_jumps() {
        // Real mainnet block 26742410 -> 26742411 (11.76 mE SERVO victim):
        // baseFee rose from 213_687_847 wei to 221_442_928 wei (+3.63%).
        assert_eq!(eip1559_max_base_fee_for_span(213_687_847, 1), 213_687_847);
        let span2_410 = eip1559_max_base_fee_for_span(213_687_847, 2);
        assert_eq!(span2_410, 213_687_847 + 213_687_847 / 8);
        assert!(span2_410 >= 221_442_928);

        // Real mainnet block 26742379 -> 26742380 (MEV-Blocker victim):
        // baseFee rose from 171_024_716 wei to 177_886_275 wei (+4.01%).
        let span2_379 = eip1559_max_base_fee_for_span(171_024_716, 2);
        assert_eq!(span2_379, 171_024_716 + 171_024_716 / 8);
        assert!(span2_379 >= 177_886_275);

        // Span=3 covers two consecutive 100%-full EIP-1559 blocks (1.125^2 = 1.265625x).
        let span3 = eip1559_max_base_fee_for_span(200_000_000, 3);
        assert_eq!(span3, 253_125_000);
    }

    #[test]
    fn effective_max_fee_preserves_priority_fee_and_clamps_by_safety_and_wallet() {
        // Priority fee mode: base=200M, prio=50M => current=250M, span=2 => worst_base=225M => 275M.
        let lifted = effective_max_fee_for_span(
            250_000_000,
            50_000_000,
            500_000,
            2,
            100_000_000_000,
            Some(10_000_000_000_000_000),
        );
        assert_eq!(lifted, 275_000_000);

        // Clamps to safety_max_gas_price_wei without dropping below current_max_fee_wei.
        let safety_clamped = effective_max_fee_for_span(
            200_000_000,
            0,
            500_000,
            2,
            210_000_000,
            Some(10_000_000_000_000_000),
        );
        assert_eq!(safety_clamped, 210_000_000);

        // Tight wallet balance clamps smoothly rather than causing block-N rejection.
        let wallet_clamped = effective_max_fee_for_span(
            200_000_000,
            0,
            1_000_000,
            2,
            100_000_000_000,
            Some(205_000_000_000_000), // 205M wei/gas across 1M gas
        );
        assert_eq!(wallet_clamped, 205_000_000);

        // Span=1 returns current_max_fee_wei verbatim.
        assert_eq!(
            effective_max_fee_for_span(213_687_847, 0, 500_000, 1, 100_000_000_000, None),
            213_687_847
        );
    }
}
