//! Wave R4 unified `0x16` disjoint cycle packer & `0x17` coinbase bribe settlement skeleton (`mev-core::settlement`).

#![forbid(unsafe_code)]

use alloy_primitives::U256;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SettledWaveEconomics {
    pub gross_profit_wei: U256,
    pub base_gas_cost_wei: U256,
    pub coinbase_bid_wei: U256,
    pub expected_net_profit_wei: U256,
}
