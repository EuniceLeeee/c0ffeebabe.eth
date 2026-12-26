//! Wave R1 `TouchBindings` & `ClaimTouchBindings` skeleton (`mev-core::touch`).

#![forbid(unsafe_code)]

use std::collections::BTreeSet;

use alloy_primitives::Address;

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct BlockTouchSet {
    pub direct_pools: BTreeSet<Address>,
    pub direct_public_legs: BTreeSet<String>,
    pub fallback_managers: BTreeSet<Address>,
    pub passive_state_keys: BTreeSet<String>,
    pub claim_targets: BTreeSet<Address>,
}
