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
    /// Projects a full `BlockTouchMatchResult` into the compact `BlockTouchSet` summary.
    pub fn from_match_result(res: &BlockTouchMatchResult, claim_targets: BTreeSet<Address>) -> Self {
        Self {
            direct_pools: res.direct_pools.iter().map(|p| p.pool_address).collect(),
            direct_public_legs: res.direct_public_legs.clone(),
            fallback_managers: res.fallback_managers.clone(),
            fallback_legs: res.fallback_legs.clone(),
            passive_edge_ids: BTreeSet::new(),
            passive_state_resource_keys: res.passive_state_keys.clone(),
            invalidated_legs: res.invalidated_legs.clone(),
            invalidated_managers: res.invalidated_managers.clone(),
            claim_targets,
        }
    }
}
