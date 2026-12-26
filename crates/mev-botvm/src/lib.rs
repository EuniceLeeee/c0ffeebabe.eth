//! Wave R3 BotVM bytecode compiler, static lowering, dynamic v4 compiler, and amount rounding (`mev-botvm`).
//!
//! Replaces `listener/src/shared/executor/` (`botvm-static-lowering.ts`,
//! `botvm-v4-dynamic-compiler.ts`, `botvm-executor.ts`, `botvm-execution-optimizer.ts`,
//! `amount-rounding.ts`) and `adapters/runtime-amount-program.ts`.

#![forbid(unsafe_code)]

use alloy_primitives::{Address, Bytes, U256};
use mev_contracts::{EntryMode, StaticEdgeRecord};
use serde::{Deserialize, Serialize};

/// Placeholder BotVM rounding mode (Wave R3 `/rust-anything`-gated port of `amount-rounding.ts`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AmountRoundingMode {
    Floor,
    Ceil,
}

/// Parametric cycle bytecode template wired to `mev-contracts` types (R-27 Single-Flight cacheable).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompiledBotVmTemplate {
    pub route_key: String,
    pub edge_ids: Vec<String>,
    pub executor_address: Address,
    pub profit_token: Address,
    pub template_bytes: Bytes,
    pub patch_offsets_u128: Vec<u32>,
    pub patch_offsets_u256: Vec<u32>,
    pub min_return_offsets_u256: Vec<u32>,
    pub max_amount_in: U256,
    pub cacheable: bool,
    pub dynamic_rfq: bool,
}

/// Compiler input skeleton referencing `mev-contracts::StaticEdgeRecord`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RouteCompileRequest {
    pub entry_mode: EntryMode,
    pub executor_address: Address,
    pub edges: Vec<StaticEdgeRecord>,
    pub rounding: AmountRoundingMode,
}

/// Exact integer rounding utility placeholder (`amount-rounding.ts` contract).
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rounding_floor_and_ceil_exact_u256() {
        let amt = U256::from(105u64);
        let step = U256::from(10u64);
        assert_eq!(
            round_amount_step(amt, step, AmountRoundingMode::Floor),
            U256::from(100u64)
        );
        assert_eq!(
            round_amount_step(amt, step, AmountRoundingMode::Ceil),
            U256::from(110u64)
        );
        assert_eq!(
            round_amount_step(U256::from(100u64), step, AmountRoundingMode::Ceil),
            U256::from(100u64)
        );
    }
}
