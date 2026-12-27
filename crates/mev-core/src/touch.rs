//! Wave R1 `TouchBindings` & `ClaimTouchBindings` (`mev-core::touch`).
//!
//! Online read-only verified loaders and high-speed Ethereum log-to-touch matcher covering:
//! - `edge-touch-bindings.ndjson.gz` (v2)
//! - `claim-bindings.json` (v1) & `claim-touch-bindings.ndjson.gz` (v2)
//! - 177-family isolated & aggregate `touched.json` / `touchedScopes` + `managerCustody` log scopes
//! - Fast matching of raw Ethereum logs -> `{ directPools, directPublicLegs, fallbackManagers,
//!   passiveStateKeys(addrs), claimTouched }`
//!
//! Hard invariants:
//! - `#![forbid(unsafe_code)]`
//! - ZERO `napi` dependencies
//! - ZERO raw `SystemTime::now()` calls

#![forbid(unsafe_code)]

pub mod abi_event;
pub mod bindings;
pub mod log_scopes;
pub mod refresh_index;

use std::collections::BTreeSet;

use alloy_primitives::Address;

pub use abi_event::{event_topic_hash, AbiParamType, CompiledEventAbi, ParsedEventParam};
pub use bindings::{
    gunzip_bounded, is_evm_precompile_address, load_verified_claim_binding_store,
    load_verified_claim_touch_bindings, load_verified_edge_touch_bindings, pad_asset_pool_id,
    ActivityKind, ClaimBindingEntry, ClaimBindingStoreDocument, ClaimTouchBindingRow,
    ClaimTouchBindingsHeader, ClaimTouchBindingsTable, ClaimTouchBindingsVerifyOptions,
    DynamicTouchBindingCheck, EdgeTouchBindingsHeader, EdgeTouchBindingsTable,
    EdgeTouchBindingsVerifyOptions, LoadedClaimBindingStore, PoolActivityRule, SqlExtraPoolTouch,
    CLAIM_BINDINGS_FORMAT, CLAIM_TOUCH_BINDINGS_FORMAT, EDGE_TOUCH_BINDINGS_FORMAT,
    TOUCH_BINDINGS_SCHEMA_VERSION, TOUCH_BINDINGS_SEMANTICS,
};
pub use log_scopes::{
    BaseSqlEdgePriceLogScopes, CompiledAnonymousSlice, CompiledContractScope,
    CompiledFamilyTouchedScope, CompiledPoolLogScopes, CompiledTopicAction, LogScopeKind, LogView,
    ProductionTouchedScopes, UnknownTopicBehavior, POOL_LOG_SCOPE_ALL_ASSETS,
    POOL_LOG_SCOPE_INVALIDATE_BINDINGS,
};
pub use refresh_index::{
    block_transfer_endpoints, canonical_physical_pool_id, is_non_price_erc20_emitter_log,
    is_non_rate_change_vault_emitter_log, observe_pool_balance_refresh, observe_pool_leg_refresh,
    touched_pool_key, BlockTouchMatchResult, ClaimTouchIndex, DirectPoolHit,
    ObservedPoolLegRefresh, PoolLegBinding, PoolLegRefreshIndex, PoolLegSelection, RawEthLog,
    ScopedPoolLegDispatcher, ScopedPoolLegSlice, TouchIndex, TouchObservation,
    ERC20_APPROVAL_TOPIC, ERC20_TRANSFER_TOPIC, WETH_DEPOSIT_TOPIC, WETH_WITHDRAWAL_TOPIC,
};

/// Structured per-block touch summary explicitly separating `EdgeId` vs `StateResourceKey`
/// and carrying invalidation/fallback sets (`P0-09`).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct BlockTouchSet {
    pub direct_pools: BTreeSet<Address>,
    pub direct_public_legs: BTreeSet<String>,
    pub fallback_managers: BTreeSet<Address>,
    pub fallback_legs: BTreeSet<String>,
    pub passive_edge_ids: BTreeSet<String>,
    pub passive_state_resource_keys: BTreeSet<String>,
    pub invalidated_legs: BTreeSet<String>,
    pub invalidated_managers: BTreeSet<Address>,
    pub claim_targets: BTreeSet<Address>,
}

impl BlockTouchSet {
    /// Projects a full `BlockTouchMatchResult` into the compact `BlockTouchSet` summary,
    /// keeping `passive_edge_ids` (exact `EdgeId`s) strictly separate from
    /// `passive_state_resource_keys` (true `StateResourceKey`s) and preserving `fallback_legs`,
    /// `invalidated_legs`, and `invalidated_managers` (`P0-09`).
    pub fn from_match_result(res: &BlockTouchMatchResult, claim_targets: BTreeSet<Address>) -> Self {
        let passive_edge_ids = if !res.passive_edge_ids.is_empty() {
            res.passive_edge_ids.clone()
        } else {
            // Backward compatibility when a caller manually populated legacy `passive_state_keys`
            // (which holds leg/edge IDs).
            res.passive_state_keys.clone()
        };
        Self {
            // ONLY include unscoped single-pool addresses (`pool_id.is_none()`) in `direct_pools`!
            // Scoped singleton-manager hits (`pool_id.is_some()`, e.g. Uniswap V4 PoolManager,
            // Balancer V2 Vault, Ekubo, Curve NG) ALREADY emit their exact scoped leg IDs in
            // `res.direct_public_legs`; dropping `pool_id` into `direct_pools` would explode 1
            // pool swap into ALL ~60,000 edges sharing that singleton manager address!
            direct_pools: res
                .direct_pools
                .iter()
                .filter(|p| p.pool_id.is_none())
                .map(|p| p.pool_address)
                .collect(),
            direct_public_legs: res.direct_public_legs.clone(),
            fallback_managers: res.fallback_managers.clone(),
            fallback_legs: res.fallback_legs.clone(),
            passive_edge_ids,
            passive_state_resource_keys: res.passive_state_resource_keys.clone(),
            invalidated_legs: res.invalidated_legs.clone(),
            invalidated_managers: res.invalidated_managers.clone(),
            claim_targets,
        }
    }

    /// Unions all touched pools, legs, managers, state keys, and claim targets from `other` into
    /// `self` (used when catching up across multiple contiguous live mainnet blocks against
    /// Reth's persisted MDBX tip).
    pub fn extend_from(&mut self, other: &BlockTouchSet) {
        self.direct_pools.extend(other.direct_pools.iter().copied());
        self.direct_public_legs
            .extend(other.direct_public_legs.iter().cloned());
        self.fallback_managers
            .extend(other.fallback_managers.iter().copied());
        self.fallback_legs
            .extend(other.fallback_legs.iter().cloned());
        self.passive_edge_ids
            .extend(other.passive_edge_ids.iter().cloned());
        self.passive_state_resource_keys
            .extend(other.passive_state_resource_keys.iter().cloned());
        self.invalidated_legs
            .extend(other.invalidated_legs.iter().cloned());
        self.invalidated_managers
            .extend(other.invalidated_managers.iter().copied());
        self.claim_targets
            .extend(other.claim_targets.iter().copied());
    }
}

#[cfg(test)]
mod touch_set_tests {
    use super::*;
    use alloy_primitives::address;

    #[test]
    fn wave_r5_block_touch_set_excludes_scoped_singleton_manager_from_direct_pools() {
        let v4_manager = address!("000000000004444c5dc75cb358380d2e3de08a90");
        let v2_pair = address!("b4e16d0168e52d35cacd2c6185b44281ec28c9dc");
        let mut res = BlockTouchMatchResult::default();
        res.direct_pools.insert(DirectPoolHit {
            pool_address: v4_manager,
            pool_id: Some("0x1111111111111111111111111111111111111111111111111111111111111111".to_string()),
        });
        res.direct_pools.insert(DirectPoolHit {
            pool_address: v2_pair,
            pool_id: None,
        });
        res.direct_public_legs.insert("v4-single-pool-edge-0".to_string());
        res.direct_public_legs.insert("v2-pair-edge-0".to_string());

        let ts = BlockTouchSet::from_match_result(&res, BTreeSet::new());
        assert!(
            !ts.direct_pools.contains(&v4_manager),
            "scoped singleton manager (pool_id=Some) must NEVER leak into unscoped direct_pools"
        );
        assert!(ts.direct_pools.contains(&v2_pair));
        assert!(ts.direct_public_legs.contains("v4-single-pool-edge-0"));
        assert!(ts.direct_public_legs.contains("v2-pair-edge-0"));
    }
}
