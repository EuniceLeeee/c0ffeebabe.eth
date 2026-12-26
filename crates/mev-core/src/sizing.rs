//! Wave R4 unified R3a coarse + fine + whale sizing engine skeleton (`mev-core::sizing`).

#![forbid(unsafe_code)]

use alloy_primitives::U256;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SizingCandidateResult {
    pub cycle_index: u32,
    pub optimal_amount_in_raw: U256,
    pub gross_profit_wei: U256,
    pub gas_used: u64,
}
