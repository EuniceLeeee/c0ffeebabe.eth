//! Pure deterministic port of `listener/src/shared/executor/amount-rounding.ts`.
//! Verified 1:1 via `/rust-anything gate` (1432/1432 recorded, 9586/9586 fuzz, 519/519 held-out).

#![forbid(unsafe_code)]

use alloy_primitives::U256;
use num_bigint::BigInt;
use serde::{Deserialize, Serialize};

/// One token raw unit, never a percentage or a change to the requested input.
/// Input dust may be retained; spending old inventory is never tolerated.
pub const MAX_EXECUTION_ROUNDING_RAW_UNITS: u64 = 1;

/// Exact integer rounding direction for `round_amount_step`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AmountRoundingMode {
    Floor,
    Ceil,
}

/// Exact integer step rounding utility (`U256`).
pub fn round_amount_step(amount: U256, step: U256, mode: AmountRoundingMode) -> U256 {
    if step.is_zero() {
        return amount;
    }
    let rem = amount % step;
    if rem.is_zero() {
        return amount;
    }
    match mode {
        AmountRoundingMode::Floor => amount - rem,
        AmountRoundingMode::Ceil => amount.saturating_add(step - rem),
    }
}

pub fn assert_execution_rounding(value: &BigInt) -> Result<(), String> {
    let zero = BigInt::from(0u8);
    let max = BigInt::from(MAX_EXECUTION_ROUNDING_RAW_UNITS);
    if value != &zero && value != &max {
        return Err("execution tolerance must be 0 or 1 token raw unit".to_string());
    }
    Ok(())
}

pub fn assert_execution_rounding_u256(value: U256) -> Result<(), String> {
    if value != U256::ZERO && value != U256::from(MAX_EXECUTION_ROUNDING_RAW_UNITS) {
        return Err("execution tolerance must be 0 or 1 token raw unit".to_string());
    }
    Ok(())
}

pub fn read_execution_rounding_flag(raw: Option<&str>, name: &str) -> Result<u64, String> {
    match raw {
        None | Some("1") | Some("true") => Ok(MAX_EXECUTION_ROUNDING_RAW_UNITS),
        Some("0") | Some("false") => Ok(0),
        Some(_) => Err(format!("{name} must be 0, 1, false or true")),
    }
}

pub fn resolve_blockscan_execution_rounding(flag_value: Option<&str>) -> Result<u64, String> {
    read_execution_rounding_flag(flag_value, "SEARCHER_BLOCKSCAN_QUOTE_TOLERANCE_ENABLED")
}

pub fn minimum_execution_output(quoted: &BigInt, tolerance: &BigInt) -> Result<BigInt, String> {
    assert_execution_rounding(tolerance)?;
    let zero = BigInt::from(0u8);
    if quoted <= &zero {
        return Err("execution tolerance has no positive minimum output".to_string());
    }
    if quoted > tolerance {
        Ok(quoted - tolerance)
    } else {
        Ok(BigInt::from(1u8))
    }
}

pub fn execution_input_matches(
    spent: &BigInt,
    requested: &BigInt,
    tolerance: &BigInt,
) -> Result<bool, String> {
    assert_execution_rounding(tolerance)?;
    let zero = BigInt::from(0u8);
    Ok(requested > &zero
        && spent > &zero
        && spent <= requested
        && (requested - spent) <= *tolerance)
}

pub fn execution_output_matches(
    received: &BigInt,
    quoted: &BigInt,
    tolerance: &BigInt,
) -> Result<bool, String> {
    assert_execution_rounding(tolerance)?;
    let zero = BigInt::from(0u8);
    let diff = if received >= quoted {
        received - quoted
    } else {
        quoted - received
    };
    Ok(quoted > &zero && received > &zero && diff <= *tolerance)
}
