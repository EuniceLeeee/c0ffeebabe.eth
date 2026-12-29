//! Pure deterministic port of `listener/src/searcher/execution/execution-settlement.ts`
//! and its pure payment/bribe economics from `listener/src/shared/submission-fees.ts` &
//! `listener/src/shared/profit-mode.ts` (`0 wei` exact integer math).
//!
//! Hard invariants: `#![forbid(unsafe_code)]`, ZERO `serde_json::Value`, ZERO `napi`,
//! ZERO `SystemTime::now()`, ZERO runtime `.unwrap()`/`.expect()`.

#![forbid(unsafe_code)]

use super::coinbase_bribe::{
    BribePaymentMode, DYNAMIC_WETH_SWEEP_GAS_OVERHEAD, DynamicWethSweepParams,
    MAX_DYNAMIC_WETH_SWEEP_GAS_FLOOR_WEI, MAX_DYNAMIC_WETH_SWEEP_GAS_U32,
    MAX_DYNAMIC_WETH_SWEEP_MIN_NET_WEI, MAX_DYNAMIC_WETH_SWEEP_SHARE_BPS, OptimalWethSweepCalldata,
    PRIORITY_FEE_GAS_VARIANCE_BUFFER, WETH_ADDRESS_LOWER, WETH_PROFIT_GUARD_GAS_OVERHEAD,
    WethSweepEncodingMode, build_optimal_weth_sweep_calldata, build_weth_profit_guard_calldata,
    can_append_weth_profit_guard, can_use_fast_v3_weth_sweep, dynamic_0x17_min_distributable_wei,
    has_top_level_weth_profit_delta_guard, resolve_bribe_payment_mode,
    resolve_coinbase_sweep_gas_overhead,
};
use num_bigint::BigInt;

pub const BRIBE_WALLET_RESERVE: u64 = 500_000_000_000_000;
pub const POSITIVE_GROSS_PROFIT_BRIBE_BPS: u64 = 9_900;
pub const MAX_SAFE_INTEGER_U64: u64 = 9_007_199_254_740_991;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum BribeGasBasis {
    GasLimit,
    MeasuredGas,
}

impl BribeGasBasis {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::GasLimit => "gas-limit",
            Self::MeasuredGas => "measured-gas",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ProfitMode {
    PositiveEv,
    PositiveGrossProfit,
}

pub fn resolve_bribe_gas_basis(value: Option<&str>) -> Result<BribeGasBasis, String> {
    match value {
        None | Some("gas-limit") => Ok(BribeGasBasis::GasLimit),
        Some("measured-gas") => Ok(BribeGasBasis::MeasuredGas),
        Some(_) => Err("Error: SEARCHER_BRIBE_GAS_BASIS must be gas-limit or measured-gas".into()),
    }
}

pub fn resolve_profit_mode(value: Option<&str>) -> Result<ProfitMode, String> {
    match value {
        None | Some("positive-ev") => Ok(ProfitMode::PositiveEv),
        Some("positive-gross-profit") => Ok(ProfitMode::PositiveGrossProfit),
        Some(_) => Err("Error: profit mode must be positive-ev or positive-gross-profit".into()),
    }
}

pub fn positive_gross_profit_bid(profit_eth: &BigInt) -> BigInt {
    let zero = BigInt::from(0u8);
    if profit_eth > &zero {
        (profit_eth * BigInt::from(POSITIVE_GROSS_PROFIT_BRIBE_BPS)) / BigInt::from(10_000u64)
    } else {
        zero
    }
}

pub fn capped_bribe_wei(
    distributable: &BigInt,
    bribe_bps: &BigInt,
    minimum_net: &BigInt,
) -> BigInt {
    if distributable <= minimum_net {
        return BigInt::from(0u8);
    }
    let ceiling = distributable - minimum_net;
    let bid = (distributable * bribe_bps) / BigInt::from(10_000u64);
    if bid < ceiling { bid } else { ceiling }
}

pub fn resolve_dynamic_expected_inner_gas(
    raw_swap_gas_used: &BigInt,
    pre_refund_inner_gas_used: Option<&BigInt>,
) -> BigInt {
    let zero = BigInt::from(0u8);
    let max_u32 = BigInt::from(MAX_DYNAMIC_WETH_SWEEP_GAS_U32);
    if let Some(pre) = pre_refund_inner_gas_used {
        if pre > &zero {
            return if pre > &max_u32 { max_u32 } else { pre.clone() };
        }
    }
    if raw_swap_gas_used <= &zero {
        return zero;
    }
    let upper = (raw_swap_gas_used * BigInt::from(5u8) + BigInt::from(3u8)) / BigInt::from(4u8);
    if upper > max_u32 { max_u32 } else { upper }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SubmissionFeesInput<'a> {
    pub measured_gas_used: &'a BigInt,
    pub target_base_fee: &'a BigInt,
    pub bribe_wei: &'a BigInt,
    pub wallet_balance: &'a BigInt,
    pub basis: Option<&'a str>,
    pub payment_mode: Option<&'a str>,
    pub expected_profit_eth: Option<&'a BigInt>,
    pub profit_mode: Option<&'a str>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SubmissionFees {
    pub payment_mode: BribePaymentMode,
    pub basis: BribeGasBasis,
    pub gas_limit: BigInt,
    pub denominator: BigInt,
    pub bribe_budget: BigInt,
    pub priority_fee: BigInt,
    pub max_fee_per_gas: BigInt,
    pub wallet_limited: bool,
    pub estimated_bribe_wei: BigInt,
    pub max_bribe_wei: BigInt,
    pub worst_gas_cost_wei: BigInt,
    pub estimated_net_wei: Option<BigInt>,
    pub net_at_gas_limit_wei: Option<BigInt>,
}

pub fn compute_submission_fees(input: &SubmissionFeesInput<'_>) -> Result<SubmissionFees, String> {
    let basis = resolve_bribe_gas_basis(input.basis)?;
    let payment_mode = resolve_bribe_payment_mode(input.payment_mode)?;
    let profit_mode = resolve_profit_mode(input.profit_mode)?;
    let zero = BigInt::from(0u8);
    let max_safe = BigInt::from(MAX_SAFE_INTEGER_U64);
    let gas = input.measured_gas_used;
    let base = input.target_base_fee;
    let bribe_wei = input.bribe_wei;
    let wallet_balance = input.wallet_balance;

    if gas <= &zero
        || gas > &max_safe
        || base <= &zero
        || bribe_wei < &zero
        || wallet_balance < &zero
    {
        return Err("Error: invalid submission fee inputs".into());
    }

    if profit_mode == ProfitMode::PositiveGrossProfit {
        let ok = basis == BribeGasBasis::MeasuredGas
            && input
                .expected_profit_eth
                .is_some_and(|e| e > &zero && bribe_wei == &positive_gross_profit_bid(e));
        if !ok {
            return Err(
                "Error: gross-profit requires measured-gas and a 99% positive simulated-profit bid"
                    .into(),
            );
        }
    } else if basis == BribeGasBasis::MeasuredGas {
        let base_plus_bribe = base * gas + bribe_wei;
        if input
            .expected_profit_eth
            .is_none_or(|e| e <= &base_plus_bribe)
        {
            return Err(
                "Error: measured-gas bribe requires positive EV-approved expected profit".into(),
            );
        }
    }

    let gas_limit = (gas * BigInt::from(13u8) + BigInt::from(9u8)) / BigInt::from(10u8);
    let reserve = BigInt::from(BRIBE_WALLET_RESERVE);
    let base_at_limit = base * &gas_limit;
    let floor_needed = &base_at_limit + &reserve;

    if payment_mode == BribePaymentMode::CoinbaseTransfer {
        let Some(exp) = input.expected_profit_eth else {
            return Err(
                "Error: coinbase-transfer bribe requires expectedProfitEth >= bribeWei".into(),
            );
        };
        if exp <= &zero || bribe_wei > exp {
            return Err(
                "Error: coinbase-transfer bribe requires expectedProfitEth >= bribeWei".into(),
            );
        }
        if wallet_balance < &floor_needed {
            return Err("Error: wallet cannot cover gas limit and reserve".into());
        }
        let denominator = if basis == BribeGasBasis::MeasuredGas {
            gas.clone()
        } else {
            gas_limit.clone()
        };
        let worst_gas_cost_wei = base_at_limit;
        let estimated_net = exp - (base * gas) - bribe_wei;
        let net_at_limit = exp - &worst_gas_cost_wei - bribe_wei;
        return Ok(SubmissionFees {
            payment_mode,
            basis,
            gas_limit,
            denominator,
            bribe_budget: bribe_wei.clone(),
            priority_fee: zero,
            max_fee_per_gas: base.clone(),
            wallet_limited: false,
            estimated_bribe_wei: bribe_wei.clone(),
            max_bribe_wei: bribe_wei.clone(),
            worst_gas_cost_wei,
            estimated_net_wei: Some(estimated_net),
            net_at_gas_limit_wei: Some(net_at_limit),
        });
    }

    if basis == BribeGasBasis::MeasuredGas && wallet_balance < &floor_needed {
        return Err("Error: wallet cannot cover gas limit and reserve".into());
    }
    let headroom = if wallet_balance > &floor_needed {
        wallet_balance - &floor_needed
    } else {
        zero.clone()
    };
    let denominator = if basis == BribeGasBasis::MeasuredGas {
        gas.clone()
    } else {
        gas_limit.clone()
    };
    let wallet_budget = if basis == BribeGasBasis::MeasuredGas {
        (&headroom / &gas_limit) * gas
    } else {
        headroom
    };
    let bribe_budget = if bribe_wei < &wallet_budget {
        bribe_wei.clone()
    } else {
        wallet_budget
    };
    let priority_fee = &bribe_budget / &denominator;
    if profit_mode == ProfitMode::PositiveGrossProfit && priority_fee != (bribe_wei / gas) {
        return Err("Error: wallet cannot cover 99% gross-profit bid and reserve".into());
    }
    let max_fee_per_gas = base + &priority_fee;
    let estimated_bribe_wei = &priority_fee * gas;
    let max_bribe_wei = &priority_fee * &gas_limit;
    let worst_gas_cost_wei = &max_fee_per_gas * &gas_limit;
    let estimated_net_wei = input
        .expected_profit_eth
        .map(|exp| exp - (&max_fee_per_gas * gas));
    let net_at_gas_limit_wei = input
        .expected_profit_eth
        .map(|exp| exp - &worst_gas_cost_wei);
    Ok(SubmissionFees {
        payment_mode,
        basis,
        gas_limit,
        denominator,
        wallet_limited: &bribe_budget < bribe_wei,
        bribe_budget,
        priority_fee,
        max_fee_per_gas,
        estimated_bribe_wei,
        max_bribe_wei,
        worst_gas_cost_wei,
        estimated_net_wei,
        net_at_gas_limit_wei,
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChildStandaloneSurvivalConstraint {
    pub cycle_index: i64,
    pub gross_profit_weth: BigInt,
    pub worst_alone_gas_units: BigInt,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PackedDynamic0x17Override {
    pub gas_budget_floor_wei: BigInt,
    pub base_billed_gas: BigInt,
    pub expected_inner_gas: BigInt,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MultiCycleSurvivalConstraint {
    pub primary_gross_profit_weth: BigInt,
    pub worst_primary_alone_gas_units: BigInt,
    pub primary_single_input: Option<Box<WethPaymentInput>>,
    /// Gate 2 standalone survival bounds for EVERY packed child `c_i` (`i = 0..k-1`), enforcing
    /// that each child independently survives on-chain `0x17` if all other children fail.
    pub child_survivals: Vec<ChildStandaloneSurvivalConstraint>,
    /// Optional dynamic `0x17` header parameterization for packed `0x16` bundles so single-child
    /// survival pays only its actual realized gas (not the full packed multi-cycle floor) while
    /// preserving zero-loss across every survival subset via `0x17`'s `gasleft()` measurement.
    pub packed_0x17_override: Option<PackedDynamic0x17Override>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WethPaymentInput {
    pub raw_swap_gas_used: BigInt,
    pub next_base_fee: BigInt,
    pub gross_profit_weth: BigInt,
    pub simulated_profit_weth: Option<BigInt>,
    pub min_net_profit_wei: BigInt,
    pub bribe_bps: BigInt,
    pub wallet_balance: BigInt,
    pub wallet_floor_wei: Option<BigInt>,
    pub pre_weth_balance: Option<BigInt>,
    pub execute_calldata_hex: String,
    pub native_sweep_supported: bool,
    pub fast_v3_sweep_supported: bool,
    pub dynamic_share_sweep_supported: Option<bool>,
    pub prefer_dynamic_share_sweep: Option<bool>,
    pub pre_refund_inner_gas_used: Option<BigInt>,
    pub share_bps: Option<BigInt>,
    pub allow_priority_fee_auto_select: Option<bool>,
    pub use_raw_entry: Option<bool>,
    pub require_dynamic_share_sweep: Option<bool>,
    pub multi_cycle_survival: Option<MultiCycleSurvivalConstraint>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OptimalWethBribeSelection {
    pub bribe_mode: BribePaymentMode,
    pub total_gas_used: BigInt,
    pub base_gas_cost_wei: BigInt,
    pub coinbase_bid_wei: BigInt,
    pub expected_net_profit_wei: BigInt,
    pub max_priority_fee_per_gas: BigInt,
    pub gas_limit: BigInt,
    pub min_guard_profit_weth: Option<BigInt>,
    pub dynamic_share_sweep: Option<DynamicWethSweepParams>,
    pub coinbase_comparison_bid_wei: Option<BigInt>,
    pub priority_fee_comparison_bid_wei: Option<BigInt>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WethPaymentPlan {
    pub selection: OptimalWethBribeSelection,
    pub input: WethPaymentInput,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExecutionPaymentInput {
    pub profit_token: String,
    pub weth_input: WethPaymentInput,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExecutionPayment {
    pub weth_payment: Option<WethPaymentPlan>,
    pub bribe_mode: BribePaymentMode,
    pub total_gas_used: BigInt,
    pub base_gas_cost_wei: BigInt,
    pub coinbase_bid_wei: BigInt,
    pub expected_net_profit_wei: BigInt,
    pub max_priority_fee_per_gas: BigInt,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SettledExecutionDecision {
    pub payment: ExecutionPayment,
    pub weth_payment: Option<WethPaymentPlan>,
    pub bribe_mode: BribePaymentMode,
    pub total_gas_used: BigInt,
    pub base_gas_cost_wei: BigInt,
    pub coinbase_bid_wei: BigInt,
    pub expected_net_profit_wei: BigInt,
    pub max_priority_fee_per_gas: BigInt,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VerifiedSettlementRejection {
    WalletBalanceUnavailable,
    NoAffordablePayment,
}

impl VerifiedSettlementRejection {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::WalletBalanceUnavailable => "wallet_balance_unavailable",
            Self::NoAffordablePayment => "no_affordable_payment",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum VerifiedSettlementOutcome {
    Ok(Box<SettledExecutionDecision>),
    Rejected(VerifiedSettlementRejection),
}

fn two_pow_256() -> BigInt {
    BigInt::from(1u8) << 256usize
}

pub fn select_optimal_weth_bribe_mode(
    input: &WethPaymentInput,
    share_bps_override: Option<&BigInt>,
    prefer_dynamic_override: Option<bool>,
) -> Option<OptimalWethBribeSelection> {
    let zero = BigInt::from(0u8);
    let one = BigInt::from(1u8);
    let reserve = BigInt::from(BRIBE_WALLET_RESERVE);
    let wallet_floor = input.wallet_floor_wei.as_ref().unwrap_or(&reserve);
    let effective_wallet_floor = if wallet_floor > &reserve {
        wallet_floor.clone()
    } else {
        reserve
    };

    let lim256 = two_pow_256();
    if input.raw_swap_gas_used <= zero
        || input.next_base_fee <= zero
        || input.gross_profit_weth <= zero
        || input.min_net_profit_wei < zero
        || input.gross_profit_weth >= lim256
    {
        return None;
    }
    if let Some(ref pre) = input.pre_weth_balance {
        if pre < &zero || (pre + &input.gross_profit_weth) >= lim256 {
            return None;
        }
    }

    let dynamic_supported = input.dynamic_share_sweep_supported.unwrap_or(false);
    let prefer_dynamic = prefer_dynamic_override
        .or(input.prefer_dynamic_share_sweep)
        .unwrap_or(false);
    let allow_pf = input.allow_priority_fee_auto_select.unwrap_or(true);
    let gas_variance_buffer = BigInt::from(PRIORITY_FEE_GAS_VARIANCE_BUFFER);

    let mut opt_a: Option<OptimalWethBribeSelection> = None;
    {
        let dynamic_min_net = if input.min_net_profit_wei > zero {
            input.min_net_profit_wei.clone()
        } else {
            one.clone()
        };
        let dynamic_share_bps = share_bps_override
            .or(input.share_bps.as_ref())
            .cloned()
            .unwrap_or_else(|| zero.clone());
        let dynamic_total_gas =
            &input.raw_swap_gas_used + BigInt::from(DYNAMIC_WETH_SWEEP_GAS_OVERHEAD);
        let dynamic_base_cost = &dynamic_total_gas * &input.next_base_fee;
        let packed_0x17_override = input
            .multi_cycle_survival
            .as_ref()
            .and_then(|s| s.packed_0x17_override.as_ref());
        let (dyn_floor_wei, dyn_base_billed, dyn_expected_inner) = match packed_0x17_override {
            Some(ov) => (
                ov.gas_budget_floor_wei.clone(),
                ov.base_billed_gas.clone(),
                ov.expected_inner_gas.clone(),
            ),
            None => (
                dynamic_base_cost.clone(),
                dynamic_total_gas.clone(),
                resolve_dynamic_expected_inner_gas(
                    &input.raw_swap_gas_used,
                    input.pre_refund_inner_gas_used.as_ref(),
                ),
            ),
        };
        let use_dynamic_0x17 = dynamic_supported
            && dynamic_share_bps >= one
            && dynamic_share_bps <= BigInt::from(MAX_DYNAMIC_WETH_SWEEP_SHARE_BPS)
            && dynamic_min_net >= one
            && dynamic_min_net <= BigInt::from(MAX_DYNAMIC_WETH_SWEEP_MIN_NET_WEI)
            && dyn_base_billed >= one
            && dyn_base_billed <= BigInt::from(MAX_DYNAMIC_WETH_SWEEP_GAS_U32)
            && dyn_expected_inner >= zero
            && dyn_expected_inner <= BigInt::from(MAX_DYNAMIC_WETH_SWEEP_GAS_U32)
            && dyn_floor_wei >= zero
            && dyn_floor_wei <= BigInt::from(MAX_DYNAMIC_WETH_SWEEP_GAS_FLOOR_WEI)
            && dynamic_total_gas >= one
            && dynamic_total_gas <= BigInt::from(MAX_DYNAMIC_WETH_SWEEP_GAS_U32)
            && dynamic_base_cost >= zero
            && dynamic_base_cost <= BigInt::from(MAX_DYNAMIC_WETH_SWEEP_GAS_FLOOR_WEI);
        let use_fast_0x12 = !use_dynamic_0x17
            && can_use_fast_v3_weth_sweep(
                Some(input.fast_v3_sweep_supported),
                input.pre_weth_balance.as_ref(),
                &input.gross_profit_weth,
            );
        let sweep_overhead = if use_dynamic_0x17 {
            DYNAMIC_WETH_SWEEP_GAS_OVERHEAD
        } else {
            resolve_coinbase_sweep_gas_overhead(input.native_sweep_supported, use_fast_0x12, false)
        };
        let total_gas_used = &input.raw_swap_gas_used + BigInt::from(sweep_overhead);
        let base_gas_cost_wei = &total_gas_used * &input.next_base_fee;
        if input.gross_profit_weth > (&base_gas_cost_wei + &input.min_net_profit_wei) {
            let distributable = &input.gross_profit_weth - &base_gas_cost_wei;
            let coinbase_bid_wei =
                capped_bribe_wei(&distributable, &input.bribe_bps, &input.min_net_profit_wei);
            let expected_net_profit_wei =
                &input.gross_profit_weth - &base_gas_cost_wei - &coinbase_bid_wei;
            if coinbase_bid_wei >= zero && expected_net_profit_wei >= input.min_net_profit_wei {
                if let Ok(cb_fees) = compute_submission_fees(&SubmissionFeesInput {
                    measured_gas_used: &total_gas_used,
                    target_base_fee: &input.next_base_fee,
                    bribe_wei: &coinbase_bid_wei,
                    wallet_balance: &input.wallet_balance,
                    basis: Some("measured-gas"),
                    payment_mode: Some("coinbase-transfer"),
                    expected_profit_eth: Some(&input.gross_profit_weth),
                    profit_mode: None,
                }) {
                    if input.wallet_balance >= (&cb_fees.worst_gas_cost_wei + &effective_wallet_floor)
                    {
                        let dynamic_share_sweep = if use_dynamic_0x17 {
                            Some(DynamicWethSweepParams {
                                gas_budget_floor_wei: dyn_floor_wei,
                                base_billed_gas: dyn_base_billed,
                                expected_inner_gas: dyn_expected_inner,
                                min_net_profit_wei: dynamic_min_net,
                                share_bps: dynamic_share_bps,
                            })
                        } else {
                            None
                        };
                        opt_a = Some(OptimalWethBribeSelection {
                            bribe_mode: BribePaymentMode::CoinbaseTransfer,
                            total_gas_used,
                            base_gas_cost_wei,
                            coinbase_comparison_bid_wei: Some(coinbase_bid_wei.clone()),
                            priority_fee_comparison_bid_wei: None,
                            coinbase_bid_wei,
                            expected_net_profit_wei,
                            max_priority_fee_per_gas: zero.clone(),
                            gas_limit: cb_fees.gas_limit,
                            min_guard_profit_weth: None,
                            dynamic_share_sweep,
                        });
                    }
                }
            }
        }
    }

    let mut opt_b: Option<OptimalWethBribeSelection> = None;
    if allow_pf
        && input.pre_weth_balance.as_ref().is_some_and(|p| p >= &zero)
        && can_append_weth_profit_guard(&input.execute_calldata_hex)
    {
        let guard_extra = if has_top_level_weth_profit_delta_guard(&input.execute_calldata_hex) {
            0u64
        } else {
            WETH_PROFIT_GUARD_GAS_OVERHEAD
        };
        let pf_gas = &input.raw_swap_gas_used + BigInt::from(guard_extra);
        let billed_gas_upper = &pf_gas + &gas_variance_buffer;
        let pf_base_at_upper = &billed_gas_upper * &input.next_base_fee;
        if input.gross_profit_weth > (&pf_base_at_upper + &input.min_net_profit_wei) {
            let distributable_safe = &input.gross_profit_weth - &pf_base_at_upper;
            let desired_max_bribe = capped_bribe_wei(
                &distributable_safe,
                &input.bribe_bps,
                &input.min_net_profit_wei,
            );
            let priority_fee = &desired_max_bribe / &billed_gas_upper;
            let expected_bid_wei = &priority_fee * &pf_gas;
            let pf_base_cost_wei = &pf_gas * &input.next_base_fee;
            let expected_net = &input.gross_profit_weth - &pf_base_cost_wei - &expected_bid_wei;
            let worst_billed = &billed_gas_upper * (&input.next_base_fee + &priority_fee);
            let min_guard_profit_weth = &worst_billed + &input.min_net_profit_wei;
            if priority_fee > zero
                && expected_bid_wei > zero
                && expected_net >= input.min_net_profit_wei
                && min_guard_profit_weth <= input.gross_profit_weth
            {
                if let Ok(pf_fees) = compute_submission_fees(&SubmissionFeesInput {
                    measured_gas_used: &pf_gas,
                    target_base_fee: &input.next_base_fee,
                    bribe_wei: &expected_bid_wei,
                    wallet_balance: &input.wallet_balance,
                    basis: Some("measured-gas"),
                    payment_mode: Some("gas-priority-fee"),
                    expected_profit_eth: Some(&input.gross_profit_weth),
                    profit_mode: None,
                }) {
                    if !pf_fees.wallet_limited
                        && pf_fees.priority_fee >= priority_fee
                        && pf_fees.estimated_bribe_wei > zero
                        && input.wallet_balance
                            >= (&pf_fees.worst_gas_cost_wei + &effective_wallet_floor)
                    {
                        let actual_net = &input.gross_profit_weth
                            - &pf_base_cost_wei
                            - &pf_fees.estimated_bribe_wei;
                        if actual_net >= input.min_net_profit_wei {
                            opt_b = Some(OptimalWethBribeSelection {
                                bribe_mode: BribePaymentMode::GasPriorityFee,
                                total_gas_used: pf_gas,
                                base_gas_cost_wei: pf_base_cost_wei,
                                coinbase_comparison_bid_wei: opt_a
                                    .as_ref()
                                    .map(|a| a.coinbase_bid_wei.clone()),
                                priority_fee_comparison_bid_wei: Some(
                                    pf_fees.estimated_bribe_wei.clone(),
                                ),
                                coinbase_bid_wei: pf_fees.estimated_bribe_wei,
                                expected_net_profit_wei: actual_net,
                                max_priority_fee_per_gas: pf_fees.priority_fee,
                                gas_limit: pf_fees.gas_limit,
                                min_guard_profit_weth: Some(min_guard_profit_weth),
                                dynamic_share_sweep: None,
                            });
                        }
                    }
                }
            }
        }
    }

    match (opt_a, opt_b) {
        (Some(mut a), Some(mut b)) => {
            let a_bid = a.coinbase_bid_wei.clone();
            let b_bid = b.coinbase_bid_wei.clone();
            if a.dynamic_share_sweep.is_some() && prefer_dynamic {
                a.coinbase_comparison_bid_wei = Some(a_bid);
                a.priority_fee_comparison_bid_wei = Some(b_bid);
                Some(a)
            } else if b.coinbase_bid_wei >= a.coinbase_bid_wei {
                b.coinbase_comparison_bid_wei = Some(a_bid);
                b.priority_fee_comparison_bid_wei = Some(b_bid);
                Some(b)
            } else {
                a.coinbase_comparison_bid_wei = Some(a_bid);
                a.priority_fee_comparison_bid_wei = Some(b_bid);
                Some(a)
            }
        }
        (None, Some(b)) => Some(b),
        (Some(a), None) => Some(a),
        (None, None) => None,
    }
}

pub fn plan_weth_payment(input: &WethPaymentInput) -> Option<WethPaymentPlan> {
    if let Some(ref sim) = input.simulated_profit_weth {
        if &input.gross_profit_weth > sim {
            return None;
        }
    }
    let share_bps = input
        .share_bps
        .clone()
        .unwrap_or_else(|| input.bribe_bps.clone());
    let prefer_dynamic = input
        .prefer_dynamic_share_sweep
        .unwrap_or_else(|| input.dynamic_share_sweep_supported.unwrap_or(false));
    let selection = select_optimal_weth_bribe_mode(input, Some(&share_bps), Some(prefer_dynamic))?;
    if input.require_dynamic_share_sweep.unwrap_or(false) && selection.dynamic_share_sweep.is_none()
    {
        return None;
    }
    if let Some(ref surv) = input.multi_cycle_survival {
        let zero = BigInt::from(0u8);
        let req_dist = dynamic_0x17_min_distributable_wei(&input.min_net_profit_wei, &share_bps);
        let eff_0x17_floor_wei = selection
            .dynamic_share_sweep
            .as_ref()
            .map(|d| d.gas_budget_floor_wei.clone())
            .unwrap_or(zero);
        let primary_dyn_cost = &surv.worst_primary_alone_gas_units * &input.next_base_fee;
        let primary_eff_cost = if primary_dyn_cost > eff_0x17_floor_wei {
            primary_dyn_cost
        } else {
            eff_0x17_floor_wei.clone()
        };
        let min_primary = primary_eff_cost + &req_dist;
        if surv.primary_gross_profit_weth < min_primary {
            return None;
        }
        // Gate 2 across EVERY packed child `c_i` (`i = 0..k-1`): every child must independently
        // survive on-chain `0x17` (both worst-case alone gas and effective `gas_budget_floor_wei`)
        // if all sibling cycles revert or burn their full subscript gas cap.
        for child in &surv.child_survivals {
            let child_dyn_cost = &child.worst_alone_gas_units * &input.next_base_fee;
            let child_eff_cost = if child_dyn_cost > eff_0x17_floor_wei {
                child_dyn_cost
            } else {
                eff_0x17_floor_wei.clone()
            };
            let min_child = child_eff_cost + &req_dist;
            if child.gross_profit_weth < min_child {
                return None;
            }
        }
        if let Some(ref single_in) = surv.primary_single_input {
            let mut repriced = (**single_in).clone();
            repriced.next_base_fee = input.next_base_fee.clone();
            repriced.min_net_profit_wei = input.min_net_profit_wei.clone();
            if let Some(single_plan) = plan_weth_payment(&repriced) {
                if selection.coinbase_bid_wei <= single_plan.selection.coinbase_bid_wei
                    || selection.expected_net_profit_wei
                        < single_plan.selection.expected_net_profit_wei
                {
                    return None;
                }
            }
        }
    }
    Some(WethPaymentPlan {
        selection,
        input: input.clone(),
    })
}

pub fn encode_weth_payment(
    plan: &WethPaymentPlan,
    botvm_address: &str,
    owner_address: &str,
) -> Result<OptimalWethSweepCalldata, String> {
    let inp = &plan.input;
    if plan.selection.bribe_mode == BribePaymentMode::GasPriorityFee {
        let (Some(pre), Some(min_guard)) =
            (&inp.pre_weth_balance, &plan.selection.min_guard_profit_weth)
        else {
            return Err("Error: missing approved WETH guard".into());
        };
        let g = build_weth_profit_guard_calldata(&inp.execute_calldata_hex, pre, min_guard, None)?;
        return Ok(OptimalWethSweepCalldata {
            calldata_hex: g.calldata_hex,
            script: g.script,
            owner_payout_wei: BigInt::from(0u8),
            mode: WethSweepEncodingMode::PriorityFee0x08,
            min_post_weth: Some(g.min_post_weth),
        });
    }
    let gross = inp
        .simulated_profit_weth
        .as_ref()
        .unwrap_or(&inp.gross_profit_weth);
    let dyn_supported = inp.dynamic_share_sweep_supported.unwrap_or(false)
        && plan.selection.dynamic_share_sweep.is_some();
    build_optimal_weth_sweep_calldata(
        &inp.execute_calldata_hex,
        botvm_address,
        owner_address,
        gross,
        &plan.selection.coinbase_bid_wei,
        inp.pre_weth_balance.as_ref(),
        inp.native_sweep_supported,
        inp.fast_v3_sweep_supported,
        dyn_supported,
        plan.selection.dynamic_share_sweep.as_ref(),
        inp.use_raw_entry,
        None,
    )
}

pub fn plan_execution_payment(
    input: &ExecutionPaymentInput,
) -> Result<Option<ExecutionPayment>, String> {
    let zero = BigInt::from(0u8);
    let w = &input.weth_input;
    if w.bribe_bps < zero || w.bribe_bps > BigInt::from(10_000u64) {
        return Err("Error: invalid bribe bps".into());
    }
    if w.raw_swap_gas_used <= zero
        || w.next_base_fee <= zero
        || w.gross_profit_weth <= zero
        || w.min_net_profit_wei < zero
        || w.wallet_floor_wei.as_ref().is_some_and(|f| f < &zero)
    {
        return Ok(None);
    }
    if input.profit_token.eq_ignore_ascii_case(WETH_ADDRESS_LOWER) {
        let Some(plan) = plan_weth_payment(w) else {
            return Ok(None);
        };
        let sel = &plan.selection;
        return Ok(Some(ExecutionPayment {
            bribe_mode: sel.bribe_mode,
            total_gas_used: sel.total_gas_used.clone(),
            base_gas_cost_wei: sel.base_gas_cost_wei.clone(),
            coinbase_bid_wei: sel.coinbase_bid_wei.clone(),
            expected_net_profit_wei: sel.expected_net_profit_wei.clone(),
            max_priority_fee_per_gas: sel.max_priority_fee_per_gas.clone(),
            weth_payment: Some(plan),
        }));
    }

    let total_gas_used = &w.raw_swap_gas_used;
    let base_gas_cost_wei = total_gas_used * &w.next_base_fee;
    let distributable = &w.gross_profit_weth - &base_gas_cost_wei;
    let bribe_wei = capped_bribe_wei(&distributable, &w.bribe_bps, &w.min_net_profit_wei);
    if bribe_wei <= zero {
        return Ok(None);
    }
    let Ok(fees) = compute_submission_fees(&SubmissionFeesInput {
        measured_gas_used: total_gas_used,
        target_base_fee: &w.next_base_fee,
        bribe_wei: &bribe_wei,
        wallet_balance: &w.wallet_balance,
        basis: Some("measured-gas"),
        payment_mode: Some("gas-priority-fee"),
        expected_profit_eth: Some(&w.gross_profit_weth),
        profit_mode: None,
    }) else {
        return Ok(None);
    };
    let expected_net_profit_wei =
        &w.gross_profit_weth - &base_gas_cost_wei - &fees.estimated_bribe_wei;
    let reserve = BigInt::from(BRIBE_WALLET_RESERVE);
    let floor = w.wallet_floor_wei.as_ref().unwrap_or(&reserve);
    if fees.priority_fee <= zero
        || expected_net_profit_wei < w.min_net_profit_wei
        || w.wallet_balance < (&fees.worst_gas_cost_wei + floor)
    {
        return Ok(None);
    }
    Ok(Some(ExecutionPayment {
        weth_payment: None,
        bribe_mode: BribePaymentMode::GasPriorityFee,
        total_gas_used: total_gas_used.clone(),
        base_gas_cost_wei,
        coinbase_bid_wei: fees.estimated_bribe_wei,
        expected_net_profit_wei,
        max_priority_fee_per_gas: fees.priority_fee,
    }))
}

pub fn settle_verified_execution(
    input: &ExecutionPaymentInput,
) -> Result<Option<SettledExecutionDecision>, String> {
    let zero = BigInt::from(0u8);
    if input
        .weth_input
        .wallet_floor_wei
        .as_ref()
        .is_some_and(|f| f < &zero)
    {
        return Ok(None);
    }
    let reserve = BigInt::from(BRIBE_WALLET_RESERVE);
    let effective_wallet_floor = match &input.weth_input.wallet_floor_wei {
        Some(f) if f > &reserve => f.clone(),
        Some(f) => f.clone(),
        None => reserve,
    };
    let mut normalized = input.clone();
    normalized.weth_input.wallet_floor_wei = Some(effective_wallet_floor);
    if normalized
        .weth_input
        .allow_priority_fee_auto_select
        .is_none()
    {
        normalized.weth_input.allow_priority_fee_auto_select = Some(true);
    }
    let Some(payment) = plan_execution_payment(&normalized)? else {
        return Ok(None);
    };
    Ok(Some(SettledExecutionDecision {
        weth_payment: payment.weth_payment.clone(),
        bribe_mode: payment.bribe_mode,
        total_gas_used: payment.total_gas_used.clone(),
        base_gas_cost_wei: payment.base_gas_cost_wei.clone(),
        coinbase_bid_wei: payment.coinbase_bid_wei.clone(),
        expected_net_profit_wei: payment.expected_net_profit_wei.clone(),
        max_priority_fee_per_gas: payment.max_priority_fee_per_gas.clone(),
        payment,
    }))
}

pub fn evaluate_verified_settlement(
    input: &ExecutionPaymentInput,
    wallet_balance: Option<&BigInt>,
) -> Result<VerifiedSettlementOutcome, String> {
    let Some(bal) = wallet_balance else {
        return Ok(VerifiedSettlementOutcome::Rejected(
            VerifiedSettlementRejection::WalletBalanceUnavailable,
        ));
    };
    let mut with_bal = input.clone();
    with_bal.weth_input.wallet_balance = bal.clone();
    match settle_verified_execution(&with_bal)? {
        Some(dec) => Ok(VerifiedSettlementOutcome::Ok(Box::new(dec))),
        None => Ok(VerifiedSettlementOutcome::Rejected(
            VerifiedSettlementRejection::NoAffordablePayment,
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use super::super::coinbase_bribe::{WETH_ADDRESS_HEX, build_raw_execute_calldata_hex};

    #[test]
    fn settlement_0x17_exact_conservation() {
        let cd = build_raw_execute_calldata_hex(&[0x04, 0x05]);
        let inp = ExecutionPaymentInput {
            profit_token: WETH_ADDRESS_HEX.into(),
            weth_input: WethPaymentInput {
                raw_swap_gas_used: BigInt::from(380_198u64),
                next_base_fee: BigInt::from(100_000_000u64),
                gross_profit_weth: BigInt::from(77_080_383_912_426u64),
                simulated_profit_weth: None,
                min_net_profit_wei: BigInt::from(1_000_000_000_000u64),
                bribe_bps: BigInt::from(9_500u64),
                wallet_balance: BigInt::from(5_000_000_000_000_000_000u64),
                wallet_floor_wei: None,
                pre_weth_balance: Some(BigInt::from(1_000_000u64)),
                execute_calldata_hex: cd,
                native_sweep_supported: true,
                fast_v3_sweep_supported: true,
                dynamic_share_sweep_supported: Some(true),
                prefer_dynamic_share_sweep: Some(true),
                pre_refund_inner_gas_used: Some(BigInt::from(380_198u64)),
                share_bps: Some(BigInt::from(9_500u64)),
                allow_priority_fee_auto_select: Some(true),
                use_raw_entry: Some(true),
                require_dynamic_share_sweep: Some(false),
                multi_cycle_survival: None,
            },
        };
        let dec = settle_verified_execution(&inp)
            .expect("ok")
            .expect("settled");
        assert_eq!(dec.bribe_mode, BribePaymentMode::CoinbaseTransfer);
        assert_eq!(
            &dec.base_gas_cost_wei + &dec.coinbase_bid_wei + &dec.expected_net_profit_wei,
            BigInt::from(77_080_383_912_426u64)
        );
    }
}
