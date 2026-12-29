//! High-speed `PoolLegRefreshIndex`, `ScopedPoolLegDispatcher`, `TouchIndex`, and
//! `ClaimTouchIndex` for 1:1 log-to-touch & passive-state matching.
//!
//! 1:1 port of:
//! - `listener/src/searcher/pool-leg-refresh.ts`
//! - `listener/src/searcher/sql-pool-leg-resolver.ts`
//! - `listener/src/searcher/blockscan-touched-state.ts` (`blockTransferEndpoints`)
//! - `listener/src/searcher/strict-production-runtime-session.ts` (`passiveStateKeys` +
//!   SQL pool/extra refresh index construction)
//! - `listener/src/searcher/claim/claim-touch-bindings.ts` (`buildClaimRefreshIndicesFromTables`,
//!   `isOrdinaryNonTargetTokenLog`, `evaluateClaimRefreshObservations`)

#![forbid(unsafe_code)]

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::sync::Arc;

use alloy_primitives::{b256, Address, Bytes, B256};
use rayon::prelude::*;

use crate::ready::canonical::{
    format_addr_lower, is_hex_word64, parse_eth_address, selector_execution_resource_key,
};
use crate::ready::family_defs::{FamilyDomain, SelectorFamilyCatalog};
use crate::ready::sealed_package::{ClaimInstanceRow, SqlPriceEdge};
use crate::ready::topology::build_sql_runtime_refresh_bindings;
use crate::touch::bindings::{
    is_evm_precompile_address, pad_asset_pool_id, ActivityKind, ClaimBindingEntry,
    ClaimTouchBindingRow, EdgeTouchBindingsTable, PoolActivityRule,
};
use crate::touch::log_scopes::{
    CompiledPoolLogScopes, LogScopeKind, LogView, ProductionTouchedScopes,
    POOL_LOG_SCOPE_ALL_ASSETS, POOL_LOG_SCOPE_INVALIDATE_BINDINGS,
};

pub const ERC20_TRANSFER_TOPIC: B256 =
    b256!("ddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef");
pub const ERC20_APPROVAL_TOPIC: B256 =
    b256!("8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925");
pub const WETH_DEPOSIT_TOPIC: B256 =
    b256!("e1fffcc4923d04b559f4d29a8bfc6cda04eb5b0d3c460751c2402c5c5cc9109c");
pub const WETH_WITHDRAWAL_TOPIC: B256 =
    b256!("7fcf532c15f0a6db0bd6d0e038bea71d30d808c7d98cb3bf7268a95bf5081b65");

const KIND_MASK_CALL_TARGET: u8 = 1;
const KIND_MASK_LOG_EMITTER: u8 = 2;
const KIND_MASK_POOL_ID_EVENT: u8 = 4;
const KIND_MASK_ORACLE: u8 = 8;
const KIND_MASK_ASSET_SCOPED: u8 = 16;
const KIND_MASK_RATE_ORACLE_EMITTER: u8 = 32;

fn activity_kind_bit(kind: ActivityKind) -> u8 {
    match kind {
        ActivityKind::CallTarget => KIND_MASK_CALL_TARGET,
        ActivityKind::LogEmitter => KIND_MASK_LOG_EMITTER,
        ActivityKind::PoolIdEvent => KIND_MASK_POOL_ID_EVENT,
        ActivityKind::Oracle => KIND_MASK_ORACLE,
        ActivityKind::AssetScopedPool => KIND_MASK_ASSET_SCOPED,
        ActivityKind::RateOracleEmitter => KIND_MASK_RATE_ORACLE_EMITTER,
        ActivityKind::AssetTransferEndpoint => 0,
    }
}

/// Raw Ethereum log record (`address`, `topics`, `data`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RawEthLog {
    pub address: Address,
    pub topics: Vec<B256>,
    pub data: Bytes,
}

impl RawEthLog {
    pub fn as_view(&self) -> LogView<'_> {
        LogView {
            address: self.address,
            topics: &self.topics,
            data: self.data.as_ref(),
        }
    }
}

/// Observation fed into `PoolLegRefreshIndex` / `TouchIndex` (`BlockTouchedObservation`).
#[derive(Debug, Clone, Copy)]
pub enum TouchObservation<'a> {
    Log(LogView<'a>),
    Call { target: Address },
}

/// Direct physical pool identifier (`{ poolAddress, poolId? }`).
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct DirectPoolHit {
    pub pool_address: Address,
    pub pool_id: Option<String>,
}

impl DirectPoolHit {
    /// Canonical formatted key: `"0xaddr"` or `"0xaddr:0xpoolid"`.
    pub fn display_key(&self) -> String {
        match &self.pool_id {
            Some(pid) => format!("{}:{pid}", format_addr_lower(self.pool_address)),
            None => format_addr_lower(self.pool_address),
        }
    }
}

/// Binding entry used to construct a `PoolLegRefreshIndex` (`PoolLegBinding`).
#[derive(Debug, Clone)]
pub struct PoolLegBinding {
    pub pool_address: Address,
    pub pool_id: Option<String>,
    pub pool_namespace: Option<String>,
    pub leg_id: String,
    pub state_key: String,
    pub activity: Option<PoolActivityRule>,
}

/// Immutable selection slice stored per pool key inside `PoolLegRefreshIndex`.
#[derive(Debug, Clone, Default)]
pub struct PoolLegSelection {
    pub leg_ids: Arc<[Arc<str>]>,
    pub state_keys: Arc<[Arc<str>]>,
}

impl PoolLegSelection {
    fn is_empty(&self) -> bool {
        self.leg_ids.is_empty() && self.state_keys.is_empty()
    }
}

/// Result of observing a single log or call against a `PoolLegRefreshIndex` or `ScopedPoolLegDispatcher`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ObservedPoolLegRefresh {
    pub leg_ids: Vec<String>,
    pub state_keys: Vec<String>,
    pub direct_leg_ids: Vec<String>,
    pub direct_state_keys: Vec<String>,
    pub direct_pools: Vec<DirectPoolHit>,
    pub touched_pool_keys: Vec<String>,
    pub fallback_leg_ids: Vec<String>,
    pub fallback_managers: Vec<Address>,
    pub invalidated_leg_ids: Vec<String>,
    pub invalidated_managers: Vec<Address>,
}

impl ObservedPoolLegRefresh {
    pub fn is_empty(&self) -> bool {
        self.leg_ids.is_empty()
            && self.fallback_managers.is_empty()
            && self.touched_pool_keys.is_empty()
            && self.invalidated_leg_ids.is_empty()
            && self.invalidated_managers.is_empty()
    }
}

/// Full aggregated touch output for a block of raw Ethereum logs (or observations).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct BlockTouchMatchResult {
    pub direct_pools: BTreeSet<DirectPoolHit>,
    pub direct_public_legs: BTreeSet<String>,
    pub fallback_managers: BTreeSet<Address>,
    pub fallback_legs: BTreeSet<String>,
    pub invalidated_legs: BTreeSet<String>,
    pub invalidated_managers: BTreeSet<Address>,
    /// Legacy TS-named field (`passiveStateKeys` in `strict-production-runtime-session.ts`)
    /// retained for Stage 1.4 / Rule 4 parity; holds exact passive leg/edge IDs.
    pub passive_state_keys: BTreeSet<String>,
    /// Exact passive leg / edge IDs (`candidate-edge:v1:...`) matched via passive addresses (`P0-09`).
    pub passive_edge_ids: BTreeSet<String>,
    /// True passive state resource keys (`StateResourceKey`, e.g. `1:0x...`) matched via passive addresses (`P0-09`).
    pub passive_state_resource_keys: BTreeSet<String>,
    pub claim_touched: BTreeSet<String>,
}

/// Canonicalizes a physical pool ID (lowercasing `0x` 32-byte hex words, keeping opaque strings intact).
pub fn canonical_physical_pool_id(id: Option<&str>) -> Option<String> {
    id.map(|s| {
        if is_hex_word64(s, true) {
            s.to_ascii_lowercase()
        } else {
            s.to_string()
        }
    })
}

/// Formats `touchedPoolKey(poolAddress, poolId)` identically to `pool-leg-refresh.ts:L45`.
pub fn touched_pool_key(pool_address: Address, pool_id: Option<&str>) -> String {
    let addr_low = format_addr_lower(pool_address);
    let canon = canonical_physical_pool_id(pool_id);
    match canon {
        Some(pid) => format!(
            "[\"{addr_low}\",{}]",
            serde_json::to_string(&pid).unwrap_or_else(|_| format!("\"{pid}\""))
        ),
        None => format!("[\"{addr_low}\",null]"),
    }
}

/// Exact port of `blockTransferEndpoints` (`blockscan-touched-state.ts:L48`).
#[inline]
pub fn block_transfer_endpoints(topics: &[B256]) -> ([Address; 2], usize) {
    let mut out = [Address::ZERO; 2];
    if topics.len() != 3 || topics[0] != ERC20_TRANSFER_TOPIC {
        return (out, 0);
    }
    let mut count = 0usize;
    if topics[1].as_slice()[..12].iter().all(|&b| b == 0) {
        out[count] = Address::from_slice(&topics[1].as_slice()[12..32]);
        count += 1;
    }
    if topics[2].as_slice()[..12].iter().all(|&b| b == 0) {
        out[count] = Address::from_slice(&topics[2].as_slice()[12..32]);
        count += 1;
    }
    (out, count)
}

#[derive(Default)]
struct SelectionBuilder {
    legs: HashSet<Arc<str>>,
    states: HashSet<Arc<str>>,
}

impl SelectionBuilder {
    fn insert(&mut self, leg_id: &Arc<str>, state_key: &Arc<str>) {
        if !self.legs.contains(leg_id) {
            self.legs.insert(Arc::clone(leg_id));
        }
        if !self.states.contains(state_key) {
            self.states.insert(Arc::clone(state_key));
        }
    }

    fn freeze(self) -> PoolLegSelection {
        let legs: Vec<Arc<str>> = self.legs.into_iter().collect();
        let states: Vec<Arc<str>> = self.states.into_iter().collect();
        PoolLegSelection {
            leg_ids: Arc::from(legs),
            state_keys: Arc::from(states),
        }
    }
}

/// Exact port of `PoolLegRefreshIndex` (`pool-leg-refresh.ts:L83`).
#[derive(Debug, Clone)]
pub struct PoolLegRefreshIndex {
    pub published_pool_resources: bool,
    single_addr_entries: HashMap<Address, PoolLegSelection>,
    rate_oracle_entries: HashMap<Address, PoolLegSelection>,
    manager_pool_entries: HashMap<Address, HashMap<String, PoolLegSelection>>,
    unscoped_manager_entries: HashMap<Address, PoolLegSelection>,
    asset_entries_by_addr: HashMap<Address, HashMap<String, PoolLegSelection>>,
    asset_ids_by_pool: HashMap<Address, Vec<String>>,
    known_addresses: HashSet<Address>,
    managers: HashSet<Address>,
    asset_scoped: HashSet<Address>,
    activity_addrs: HashSet<Address>,
    undeclared_activity_addrs: HashSet<Address>,
    accepts_kind_mask: HashMap<Address, u8>,
    accepts_transfer_tokens: HashMap<Address, HashSet<Address>>,
    pub addresses: Vec<Address>,
}

impl PoolLegRefreshIndex {
    /// Builds an immutable `PoolLegRefreshIndex` validating every binding identically to TS.
    pub fn build(rows: &[PoolLegBinding], published_pool_resources: bool) -> Result<Self, String> {
        let mut single_addr_groups: HashMap<Address, SelectionBuilder> = HashMap::new();
        let mut rate_oracle_groups: HashMap<Address, SelectionBuilder> = HashMap::new();
        let mut manager_id_groups: HashMap<Address, HashMap<String, SelectionBuilder>> =
            HashMap::new();
        let mut unscoped_manager_groups: HashMap<Address, SelectionBuilder> = HashMap::new();
        let mut asset_groups: HashMap<Address, HashMap<String, SelectionBuilder>> = HashMap::new();
        let mut asset_ids: HashMap<Address, HashSet<String>> = HashMap::new();
        let mut known_addresses: HashSet<Address> = HashSet::new();
        let mut managers: HashSet<Address> = HashSet::new();
        let mut asset_scoped: HashSet<Address> = HashSet::new();
        let mut activity_addrs: HashSet<Address> = HashSet::new();
        let mut undeclared_activity_addrs: HashSet<Address> = HashSet::new();
        let mut accepts_kind_mask: HashMap<Address, u8> = HashMap::new();
        let mut accepts_transfer_tokens: HashMap<Address, HashSet<Address>> = HashMap::new();

        let mut interned_legs: HashMap<&str, Arc<str>> = HashMap::with_capacity(rows.len());
        let mut interned_states: HashMap<&str, Arc<str>> = HashMap::with_capacity(rows.len());

        for row in rows {
            let addr = row.pool_address;
            let id = canonical_physical_pool_id(row.pool_id.as_deref());
            let ns = row.pool_namespace.as_deref();
            if addr == Address::ZERO
                || row.leg_id.is_empty()
                || row.state_key.is_empty()
                || id.as_deref().is_some_and(|s| s.is_empty() || s.len() > 256)
                || ns.is_some_and(|s| s.is_empty() || s.len() > 256 || id.is_none())
            {
                return Err("invalid pool to leg binding".into());
            }
            known_addresses.insert(addr);
            let leg_arc = interned_legs
                .entry(row.leg_id.as_str())
                .or_insert_with(|| Arc::from(row.leg_id.as_str()))
                .clone();
            let state_arc = interned_states
                .entry(row.state_key.as_str())
                .or_insert_with(|| Arc::from(row.state_key.as_str()))
                .clone();

            let (is_asset_scoped, has_rate_oracle, is_rate_oracle_only) =
                if let Some(act) = &row.activity {
                    // Check duplicate kinds
                    let mut uniq = HashSet::with_capacity(act.on.len());
                    for &k in &act.on {
                        if !uniq.insert(k) {
                            return Err("invalid declared pool activity: duplicate kind".into());
                        }
                    }
                    let direct_on: Vec<ActivityKind> = act
                        .on
                        .iter()
                        .copied()
                        .filter(|&k| k != ActivityKind::Oracle)
                        .collect();
                    if direct_on.is_empty() {
                        return Err("invalid declared pool activity: empty direct_on".into());
                    }
                    let is_as =
                        direct_on.len() == 1 && direct_on[0] == ActivityKind::AssetScopedPool;
                    let has_ro = direct_on.contains(&ActivityKind::RateOracleEmitter);
                    let is_ro_only =
                        has_ro && direct_on.iter().all(|&k| k == ActivityKind::RateOracleEmitter);
                    if is_as {
                        if act.assets.is_empty() || act.assets.contains(&Address::ZERO) {
                            return Err("invalid declared asset-scoped pool activity".into());
                        }
                    } else if id.is_some() {
                        if direct_on.len() != 1 || direct_on[0] != ActivityKind::PoolIdEvent {
                            return Err("invalid declared pool-id activity".into());
                        }
                    } else if direct_on.iter().any(|k| {
                        !matches!(
                            k,
                            ActivityKind::CallTarget
                                | ActivityKind::LogEmitter
                                | ActivityKind::RateOracleEmitter
                                | ActivityKind::AssetTransferEndpoint
                        )
                    }) {
                        return Err("invalid declared single-address pool activity".into());
                    }
                    (is_as, has_ro, is_ro_only)
                } else {
                    (false, false, false)
                };

            if is_asset_scoped {
                asset_scoped.insert(addr);
                if let Some(act) = &row.activity {
                    let pid_set = asset_ids.entry(addr).or_default();
                    let inner = asset_groups.entry(addr).or_default();
                    for &raw_asset in &act.assets {
                        let pid = pad_asset_pool_id(raw_asset)?;
                        pid_set.insert(pid.clone());
                        inner
                            .entry(pid)
                            .or_default()
                            .insert(&leg_arc, &state_arc);
                    }
                }
                continue;
            }

            if has_rate_oracle && id.is_none() && ns.is_none() {
                rate_oracle_groups
                    .entry(addr)
                    .or_default()
                    .insert(&leg_arc, &state_arc);
            }
            if !is_rate_oracle_only && id.is_none() && ns.is_none() {
                single_addr_groups
                    .entry(addr)
                    .or_default()
                    .insert(&leg_arc, &state_arc);
            }

            activity_addrs.insert(addr);
            match &row.activity {
                None => {
                    undeclared_activity_addrs.insert(addr);
                }
                Some(act) => {
                    let mut mask = accepts_kind_mask.get(&addr).copied().unwrap_or(0);
                    let mut has_transfer = false;
                    for &k in &act.on {
                        let bit = activity_kind_bit(k);
                        if bit != 0 {
                            mask |= bit;
                        } else if k == ActivityKind::AssetTransferEndpoint {
                            has_transfer = true;
                        }
                    }
                    if mask != 0 {
                        accepts_kind_mask.insert(addr, mask);
                    }
                    if has_transfer {
                        let tokens = accepts_transfer_tokens.entry(addr).or_default();
                        for &t in &act.assets {
                            tokens.insert(t);
                        }
                    }
                }
            }

            if let Some(pid) = id {
                managers.insert(addr);
                manager_id_groups
                    .entry(addr)
                    .or_default()
                    .entry(pid)
                    .or_default()
                    .insert(&leg_arc, &state_arc);
                unscoped_manager_groups
                    .entry(addr)
                    .or_default()
                    .insert(&leg_arc, &state_arc);
            }
        }

        let addresses: Vec<Address> = known_addresses.iter().copied().collect();
        let single_addr_entries = single_addr_groups
            .into_iter()
            .map(|(k, b)| (k, b.freeze()))
            .collect();
        let rate_oracle_entries = rate_oracle_groups
            .into_iter()
            .map(|(k, b)| (k, b.freeze()))
            .collect();
        let manager_pool_entries = manager_id_groups
            .into_iter()
            .map(|(addr, inner)| {
                let frozen = inner.into_iter().map(|(pid, b)| (pid, b.freeze())).collect();
                (addr, frozen)
            })
            .collect();
        let unscoped_manager_entries = unscoped_manager_groups
            .into_iter()
            .map(|(k, b)| (k, b.freeze()))
            .collect();
        let asset_entries_by_addr = asset_groups
            .into_iter()
            .map(|(addr, inner)| {
                let frozen = inner.into_iter().map(|(pid, b)| (pid, b.freeze())).collect();
                (addr, frozen)
            })
            .collect();
        let asset_ids_by_pool = asset_ids
            .into_iter()
            .map(|(k, set)| (k, set.into_iter().collect()))
            .collect();

        Ok(Self {
            published_pool_resources,
            single_addr_entries,
            rate_oracle_entries,
            manager_pool_entries,
            unscoped_manager_entries,
            asset_entries_by_addr,
            asset_ids_by_pool,
            known_addresses,
            managers,
            asset_scoped,
            activity_addrs,
            undeclared_activity_addrs,
            accepts_kind_mask,
            accepts_transfer_tokens,
            addresses,
        })
    }

    /// Exact port of `publishedPoolLegIndex` (`pool-leg-refresh.ts:L223`).
    pub fn build_published(rows: &[PoolLegBinding]) -> Result<Self, String> {
        let mut resources: HashMap<&str, (Address, Option<String>)> = HashMap::new();
        let mut seen_legs: HashSet<&str> = HashSet::with_capacity(rows.len());
        let mut normalized: Vec<PoolLegBinding> = Vec::with_capacity(rows.len());

        for r in rows {
            if r.state_key.is_empty() || !seen_legs.insert(r.leg_id.as_str()) {
                return Err("duplicate SQL leg or missing published pool resource".into());
            }
            let pid = canonical_physical_pool_id(r.pool_id.as_deref());
            if let Some((prev_addr, prev_pid)) = resources.get(r.state_key.as_str()) {
                if *prev_addr != r.pool_address || *prev_pid != pid {
                    return Err("published pool resource aliases distinct physical pools".into());
                }
            } else {
                resources.insert(r.state_key.as_str(), (r.pool_address, pid.clone()));
            }
            normalized.push(PoolLegBinding {
                pool_address: r.pool_address,
                pool_id: pid,
                pool_namespace: None,
                leg_id: r.leg_id.clone(),
                state_key: r.state_key.clone(),
                activity: r.activity.clone(),
            });
        }
        Self::build(&normalized, true)
    }

    #[inline]
    pub fn has_address(&self, addr: Address) -> bool {
        self.known_addresses.contains(&addr)
    }

    #[inline]
    pub fn is_manager(&self, addr: Address) -> bool {
        self.managers.contains(&addr)
    }

    #[inline]
    pub fn is_asset_scoped(&self, addr: Address) -> bool {
        self.asset_scoped.contains(&addr)
    }

    #[inline]
    pub fn asset_pool_ids_for(&self, addr: Address) -> &[String] {
        self.asset_ids_by_pool
            .get(&addr)
            .map(Vec::as_slice)
            .unwrap_or(&[])
    }

    #[inline]
    pub fn for_asset_pool(&self, addr: Address, padded_asset_id: &str) -> Option<&PoolLegSelection> {
        self.asset_entries_by_addr
            .get(&addr)
            .and_then(|m| m.get(padded_asset_id))
    }

    #[inline]
    pub fn accepts_activity(
        &self,
        addr: Address,
        kind: ActivityKind,
        token: Option<Address>,
    ) -> bool {
        if !self.known_addresses.contains(&addr) {
            return false;
        }
        if !self.activity_addrs.contains(&addr) {
            return !self.asset_scoped.contains(&addr);
        }
        if self.undeclared_activity_addrs.contains(&addr) {
            return true;
        }
        if kind == ActivityKind::AssetTransferEndpoint {
            let Some(tok) = token else {
                return false;
            };
            return self
                .accepts_transfer_tokens
                .get(&addr)
                .is_some_and(|set| set.contains(&tok));
        }
        let bit = activity_kind_bit(kind);
        bit != 0
            && (self.accepts_kind_mask.get(&addr).copied().unwrap_or(0) & bit) != 0
    }

    #[inline]
    pub fn for_single_pool(&self, addr: Address) -> Option<&PoolLegSelection> {
        self.single_addr_entries.get(&addr)
    }

    #[inline]
    pub fn for_manager_pool(&self, addr: Address, pool_id: &str) -> Option<&PoolLegSelection> {
        let canon = canonical_physical_pool_id(Some(pool_id))?;
        self.manager_pool_entries
            .get(&addr)
            .and_then(|m| m.get(&canon))
    }

    #[inline]
    pub fn for_unscoped_manager(&self, addr: Address) -> Option<&PoolLegSelection> {
        self.unscoped_manager_entries.get(&addr)
    }

    #[inline]
    pub fn for_rate_oracle(&self, addr: Address) -> Option<&PoolLegSelection> {
        self.rate_oracle_entries.get(&addr)
    }

    #[inline]
    pub(crate) fn contains_non_manager_leg(&self, addr: Address, leg_id: &str) -> bool {
        if self
            .single_addr_entries
            .get(&addr)
            .is_some_and(|sel| sel.leg_ids.iter().any(|l| l.as_ref() == leg_id))
        {
            return true;
        }
        if self
            .rate_oracle_entries
            .get(&addr)
            .is_some_and(|sel| sel.leg_ids.iter().any(|l| l.as_ref() == leg_id))
        {
            return true;
        }
        if self.asset_entries_by_addr.get(&addr).is_some_and(|m| {
            m.values()
                .any(|sel| sel.leg_ids.iter().any(|l| l.as_ref() == leg_id))
        }) {
            return true;
        }
        false
    }

    #[inline]
    pub(crate) fn contains_leg_for_address(&self, addr: Address, leg_id: &str) -> bool {
        if self.contains_non_manager_leg(addr, leg_id) {
            return true;
        }
        self.unscoped_manager_entries
            .get(&addr)
            .is_some_and(|sel| sel.leg_ids.iter().any(|l| l.as_ref() == leg_id))
    }
}

struct CollectItem {
    address: Address,
    ids: Option<Vec<String>>,
    asset_ids: Option<Vec<String>>,
    rate_oracle: bool,
}

fn collect_refresh(
    index: &PoolLegRefreshIndex,
    inputs: &[CollectItem],
    invalidated_legs: HashSet<String>,
    invalidated_managers: HashSet<Address>,
) -> ObservedPoolLegRefresh {
    let mut direct_pools_map: HashMap<String, DirectPoolHit> = HashMap::new();
    let mut fallback_managers_set: HashSet<Address> = HashSet::new();
    let mut known_groups: Vec<&PoolLegSelection> = Vec::new();
    let mut unknown_groups: Vec<&PoolLegSelection> = Vec::new();

    for v in inputs {
        let a = v.address;
        if v.rate_oracle {
            if let Some(ro) = index.for_rate_oracle(a) {
                if !ro.is_empty() {
                    direct_pools_map.insert(
                        touched_pool_key(a, None),
                        DirectPoolHit {
                            pool_address: a,
                            pool_id: None,
                        },
                    );
                    known_groups.push(ro);
                }
            }
            continue;
        }
        if let Some(asset_ids) = &v.asset_ids {
            for pid in asset_ids {
                if let Some(canon) = canonical_physical_pool_id(Some(pid)) {
                    if let Some(scoped) = index.for_asset_pool(a, &canon) {
                        if !scoped.is_empty() {
                            direct_pools_map.insert(
                                touched_pool_key(a, Some(&canon)),
                                DirectPoolHit {
                                    pool_address: a,
                                    pool_id: Some(canon),
                                },
                            );
                            known_groups.push(scoped);
                        }
                    }
                }
            }
            continue;
        }
        if let Some(single) = index.for_single_pool(a) {
            if !single.is_empty() {
                if index.published_pool_resources && index.is_manager(a) {
                    unknown_groups.push(single);
                } else {
                    direct_pools_map.insert(
                        touched_pool_key(a, None),
                        DirectPoolHit {
                            pool_address: a,
                            pool_id: None,
                        },
                    );
                    known_groups.push(single);
                }
            }
        }
        if !index.is_manager(a) {
            continue;
        }
        match &v.ids {
            None => {
                fallback_managers_set.insert(a);
                if let Some(unscoped) = index.for_unscoped_manager(a) {
                    if !unscoped.is_empty() {
                        unknown_groups.push(unscoped);
                    }
                }
            }
            Some(ids) => {
                for item in ids {
                    if let Some(canon) = canonical_physical_pool_id(Some(item)) {
                        if let Some(scoped) = index.for_manager_pool(a, &canon) {
                            if !scoped.is_empty() {
                                direct_pools_map.insert(
                                    touched_pool_key(a, Some(&canon)),
                                    DirectPoolHit {
                                        pool_address: a,
                                        pool_id: Some(canon),
                                    },
                                );
                                known_groups.push(scoped);
                            }
                        }
                    }
                }
            }
        }
    }

    let (direct_leg_ids, direct_state_keys) = combine_selections(&known_groups);
    let (fallback_leg_ids, fallback_state_keys) = combine_selections(&unknown_groups);

    let (leg_ids, state_keys) = if fallback_leg_ids.is_empty() {
        (direct_leg_ids.clone(), direct_state_keys.clone())
    } else if direct_leg_ids.is_empty() {
        (fallback_leg_ids.clone(), fallback_state_keys)
    } else {
        let mut all_legs: HashSet<String> =
            HashSet::with_capacity(direct_leg_ids.len() + fallback_leg_ids.len());
        for s in &direct_leg_ids {
            all_legs.insert(s.clone());
        }
        for s in &fallback_leg_ids {
            all_legs.insert(s.clone());
        }
        let mut all_states: HashSet<String> =
            HashSet::with_capacity(direct_state_keys.len() + fallback_state_keys.len());
        for s in &direct_state_keys {
            all_states.insert(s.clone());
        }
        for s in fallback_state_keys {
            all_states.insert(s);
        }
        (all_legs.into_iter().collect(), all_states.into_iter().collect())
    };

    let touched_pool_keys: Vec<String> = direct_pools_map.keys().cloned().collect();
    let direct_pools: Vec<DirectPoolHit> = direct_pools_map.into_values().collect();

    ObservedPoolLegRefresh {
        leg_ids,
        state_keys,
        direct_leg_ids,
        direct_state_keys,
        direct_pools,
        touched_pool_keys,
        fallback_leg_ids,
        fallback_managers: fallback_managers_set.into_iter().collect(),
        invalidated_leg_ids: invalidated_legs.into_iter().collect(),
        invalidated_managers: invalidated_managers.into_iter().collect(),
    }
}

fn combine_selections(groups: &[&PoolLegSelection]) -> (Vec<String>, Vec<String>) {
    if groups.is_empty() {
        return (Vec::new(), Vec::new());
    }
    if groups.len() == 1 {
        return (
            groups[0].leg_ids.iter().map(|s| s.to_string()).collect(),
            groups[0].state_keys.iter().map(|s| s.to_string()).collect(),
        );
    }
    let mut legs: HashSet<&str> = HashSet::new();
    let mut states: HashSet<&str> = HashSet::new();
    for g in groups {
        for l in g.leg_ids.iter() {
            legs.insert(l.as_ref());
        }
        for s in g.state_keys.iter() {
            states.insert(s.as_ref());
        }
    }
    (
        legs.into_iter().map(ToOwned::to_owned).collect(),
        states.into_iter().map(ToOwned::to_owned).collect(),
    )
}

#[inline]
fn address_to_topic_word(addr: Address) -> B256 {
    let mut bytes = [0u8; 32];
    bytes[12..32].copy_from_slice(addr.as_slice());
    B256::from(bytes)
}

/// Exact port of `isNonPriceErc20EmitterLog` (`pool-leg-refresh.ts:L330`).
pub fn is_non_price_erc20_emitter_log(
    log: LogView<'_>,
    p2p_share_transfer_topics: Option<&HashSet<B256>>,
) -> bool {
    if log.topics.len() != 3 {
        return false;
    }
    let t0 = log.topics[0];
    if t0 == ERC20_APPROVAL_TOPIC {
        return true;
    }
    let is_transfer_or_p2p = t0 == ERC20_TRANSFER_TOPIC
        || p2p_share_transfer_topics.is_some_and(|set| set.contains(&t0));
    if !is_transfer_or_p2p {
        return false;
    }
    let t1 = log.topics[1];
    let t2 = log.topics[2];
    if t1 == B256::ZERO || t2 == B256::ZERO {
        return false;
    }
    let self_word = address_to_topic_word(log.address);
    t1 != self_word && t2 != self_word
}

/// Exact port of `isNonRateChangeVaultEmitterLog` (`pool-leg-refresh.ts:L352`).
pub fn is_non_rate_change_vault_emitter_log(
    log: LogView<'_>,
    rate_conserving_vault_topics: Option<&HashSet<B256>>,
    p2p_share_transfer_topics: Option<&HashSet<B256>>,
) -> bool {
    if is_non_price_erc20_emitter_log(log, p2p_share_transfer_topics) {
        return true;
    }
    let Some(&t0) = log.topics.first() else {
        return false;
    };
    if rate_conserving_vault_topics.is_some_and(|set| set.contains(&t0)) {
        return true;
    }
    if t0 == ERC20_TRANSFER_TOPIC
        && log.topics.len() == 3
        && (log.topics[1] == B256::ZERO || log.topics[2] == B256::ZERO)
    {
        return true;
    }
    false
}

/// Exact port of `observePoolBalanceRefresh` (`pool-leg-refresh.ts:L294`).
pub fn observe_pool_balance_refresh(
    index: &PoolLegRefreshIndex,
    addresses: &[Address],
) -> ObservedPoolLegRefresh {
    let mut items = Vec::with_capacity(addresses.len());
    for &addr in addresses {
        items.push(CollectItem {
            address: addr,
            ids: None,
            asset_ids: None,
            rate_oracle: false,
        });
        if index.is_asset_scoped(addr) {
            items.push(CollectItem {
                address: addr,
                ids: None,
                asset_ids: Some(index.asset_pool_ids_for(addr).to_vec()),
                rate_oracle: false,
            });
        }
        if index.accepts_activity(addr, ActivityKind::RateOracleEmitter, None) {
            items.push(CollectItem {
                address: addr,
                ids: None,
                asset_ids: None,
                rate_oracle: true,
            });
        }
    }
    collect_refresh(index, &items, HashSet::new(), HashSet::new())
}

/// Fast zero-allocation passive leg & state-resource-key collector (`P0-09`).
fn collect_passive_selection_into(
    selection: &PoolLegSelection,
    out_legs: Option<&mut HashSet<Arc<str>>>,
    out_state_keys: Option<&mut HashSet<Arc<str>>>,
) {
    if let Some(legs) = out_legs {
        for lid in selection.leg_ids.iter() {
            legs.insert(Arc::clone(lid));
        }
    }
    if let Some(states) = out_state_keys {
        for sk in selection.state_keys.iter() {
            states.insert(Arc::clone(sk));
        }
    }
}

fn collect_passive_for_address_into(
    index: &PoolLegRefreshIndex,
    addr: Address,
    mut out_legs: Option<&mut HashSet<Arc<str>>>,
    mut out_state_keys: Option<&mut HashSet<Arc<str>>>,
) {
    if let Some(single) = index.for_single_pool(addr) {
        collect_passive_selection_into(
            single,
            out_legs.as_deref_mut(),
            out_state_keys.as_deref_mut(),
        );
    }
    if index.is_manager(addr) {
        if let Some(unscoped) = index.for_unscoped_manager(addr) {
            collect_passive_selection_into(
                unscoped,
                out_legs.as_deref_mut(),
                out_state_keys.as_deref_mut(),
            );
        }
    }
    if index.is_asset_scoped(addr) {
        for pid in index.asset_pool_ids_for(addr) {
            if let Some(scoped) = index.for_asset_pool(addr, pid) {
                collect_passive_selection_into(
                    scoped,
                    out_legs.as_deref_mut(),
                    out_state_keys.as_deref_mut(),
                );
            }
        }
    }
    if index.accepts_activity(addr, ActivityKind::RateOracleEmitter, None) {
        if let Some(ro) = index.for_rate_oracle(addr) {
            collect_passive_selection_into(ro, out_legs, out_state_keys);
        }
    }
}

/// Exact port of `observePoolLegRefresh` (`pool-leg-refresh.ts:L370`).
pub fn observe_pool_leg_refresh(
    index: &PoolLegRefreshIndex,
    obs: TouchObservation<'_>,
    scopes: Option<&CompiledPoolLogScopes>,
) -> ObservedPoolLegRefresh {
    match obs {
        TouchObservation::Call { target } => {
            if !index.has_address(target) {
                return ObservedPoolLegRefresh::default();
            }
            let mut items = Vec::new();
            if index.accepts_activity(target, ActivityKind::CallTarget, None) {
                items.push(CollectItem {
                    address: target,
                    ids: None,
                    asset_ids: None,
                    rate_oracle: false,
                });
            }
            if index.is_asset_scoped(target) {
                items.push(CollectItem {
                    address: target,
                    ids: None,
                    asset_ids: Some(index.asset_pool_ids_for(target).to_vec()),
                    rate_oracle: false,
                });
            }
            if items.is_empty() {
                ObservedPoolLegRefresh::default()
            } else {
                collect_refresh(index, &items, HashSet::new(), HashSet::new())
            }
        }
        TouchObservation::Log(log) => {
            let has_emitter = index.has_address(log.address);
            let (endpoints_arr, ep_count) = block_transfer_endpoints(log.topics);
            let endpoints = &endpoints_arr[..ep_count];
            let any_endpoint_known = endpoints.iter().any(|&ep| index.has_address(ep));
            if !has_emitter && !any_endpoint_known {
                return ObservedPoolLegRefresh::default();
            }

            let is_mgr = has_emitter && index.is_manager(log.address);
            let ids = if is_mgr {
                scopes.and_then(|s| s.read_pool_ids(log))
            } else {
                None
            };
            let canonical_amount =
                any_endpoint_known && endpoints.len() == 2 && log.data.len() == 32;

            let mut items: Vec<CollectItem> = Vec::new();
            let mut invalidated_legs: HashSet<String> = HashSet::new();
            let mut invalidated_managers: HashSet<Address> = HashSet::new();

            let mut record_manager_invalidation = |addr: Address| {
                let mut added = false;
                if let Some(s) = index.for_unscoped_manager(addr) {
                    for lid in s.leg_ids.iter() {
                        invalidated_legs.insert(lid.to_string());
                        added = true;
                    }
                }
                if let Some(s) = index.for_single_pool(addr) {
                    for lid in s.leg_ids.iter() {
                        invalidated_legs.insert(lid.to_string());
                        added = true;
                    }
                }
                for pid in index.asset_pool_ids_for(addr) {
                    if let Some(s) = index.for_asset_pool(addr, pid) {
                        for lid in s.leg_ids.iter() {
                            invalidated_legs.insert(lid.to_string());
                            added = true;
                        }
                    }
                }
                if added {
                    invalidated_managers.insert(addr);
                }
            };

            if has_emitter {
                let is_invalidate_ids = ids
                    .as_ref()
                    .is_some_and(|v| v.iter().any(|x| x == POOL_LOG_SCOPE_INVALIDATE_BINDINGS));
                if is_invalidate_ids {
                    record_manager_invalidation(log.address);
                } else {
                    let accepts_emitter =
                        index.accepts_activity(log.address, ActivityKind::LogEmitter, None);
                    let accepts_rate_oracle =
                        index.accepts_activity(log.address, ActivityKind::RateOracleEmitter, None);
                    let accepts_pool_id = ids.as_ref().is_some_and(|v| !v.is_empty())
                        && index.accepts_activity(log.address, ActivityKind::PoolIdEvent, None);
                    if accepts_pool_id {
                        items.push(CollectItem {
                            address: log.address,
                            ids: ids.clone(),
                            asset_ids: None,
                            rate_oracle: false,
                        });
                    } else if accepts_emitter {
                        if is_mgr {
                            items.push(CollectItem {
                                address: log.address,
                                ids: ids.clone(),
                                asset_ids: None,
                                rate_oracle: false,
                            });
                        } else if !is_non_price_erc20_emitter_log(
                            log,
                            scopes.map(|s| &s.p2p_share_transfer_topics),
                        ) {
                            let non_mgr_scope = scopes.and_then(|s| s.read_pool_ids(log));
                            if non_mgr_scope.as_ref().is_some_and(|v| {
                                v.iter().any(|x| x == POOL_LOG_SCOPE_INVALIDATE_BINDINGS)
                            }) {
                                record_manager_invalidation(log.address);
                            } else if non_mgr_scope.as_ref().is_none_or(|v| !v.is_empty()) {
                                items.push(CollectItem {
                                    address: log.address,
                                    ids: ids.clone(),
                                    asset_ids: None,
                                    rate_oracle: false,
                                });
                            }
                        }
                    }
                    if accepts_rate_oracle
                        && !is_non_rate_change_vault_emitter_log(
                            log,
                            scopes.map(|s| &s.rate_conserving_vault_topics),
                            scopes.map(|s| &s.p2p_share_transfer_topics),
                        )
                    {
                        let ro_scope = scopes.and_then(|s| s.read_pool_ids(log));
                        if ro_scope.as_ref().is_some_and(|v| {
                            v.iter().any(|x| x == POOL_LOG_SCOPE_INVALIDATE_BINDINGS)
                        }) {
                            record_manager_invalidation(log.address);
                        } else if ro_scope.as_ref().is_none_or(|v| !v.is_empty()) {
                            items.push(CollectItem {
                                address: log.address,
                                ids: None,
                                asset_ids: None,
                                rate_oracle: true,
                            });
                        }
                    }
                }
            }

            if has_emitter && index.is_asset_scoped(log.address) {
                let decoded = scopes.and_then(|s| s.read_assets(log));
                match decoded {
                    None => {
                        items.push(CollectItem {
                            address: log.address,
                            ids: None,
                            asset_ids: Some(index.asset_pool_ids_for(log.address).to_vec()),
                            rate_oracle: false,
                        });
                    }
                    Some(list) if list.iter().any(|x| x == POOL_LOG_SCOPE_INVALIDATE_BINDINGS) => {
                        record_manager_invalidation(log.address);
                    }
                    Some(list) if !list.is_empty() => {
                        let all = list.iter().any(|x| x == POOL_LOG_SCOPE_ALL_ASSETS);
                        let asset_ids: Vec<String> = if all {
                            index.asset_pool_ids_for(log.address).to_vec()
                        } else {
                            list.iter()
                                .filter_map(|raw| parse_eth_address(raw).ok())
                                .filter(|&a| a != Address::ZERO)
                                .filter_map(|a| pad_asset_pool_id(a).ok())
                                .collect()
                        };
                        if !asset_ids.is_empty() {
                            items.push(CollectItem {
                                address: log.address,
                                ids: None,
                                asset_ids: Some(asset_ids),
                                rate_oracle: false,
                            });
                        }
                    }
                    Some(_) => {}
                }
            }

            if any_endpoint_known {
                for &ep in endpoints {
                    if !index.has_address(ep) {
                        continue;
                    }
                    let token_opt = if canonical_amount {
                        Some(log.address)
                    } else {
                        None
                    };
                    if index.accepts_activity(ep, ActivityKind::AssetTransferEndpoint, token_opt) {
                        if canonical_amount
                            && scopes.is_some_and(|s| s.settlement_balance_only(ep))
                        {
                            if index.is_manager(ep) {
                                items.push(CollectItem {
                                    address: ep,
                                    ids: Some(Vec::new()),
                                    asset_ids: None,
                                    rate_oracle: false,
                                });
                            }
                        } else {
                            items.push(CollectItem {
                                address: ep,
                                ids: None,
                                asset_ids: None,
                                rate_oracle: false,
                            });
                        }
                    }
                    if canonical_amount
                        && index.is_asset_scoped(ep)
                        && !scopes.is_some_and(|s| s.settlement_balance_only(ep))
                        && log.address != Address::ZERO
                    {
                        if let Ok(padded) = pad_asset_pool_id(log.address) {
                            items.push(CollectItem {
                                address: ep,
                                ids: None,
                                asset_ids: Some(vec![padded]),
                                rate_oracle: false,
                            });
                        }
                    }
                }
            }

            if items.is_empty() && invalidated_legs.is_empty() && invalidated_managers.is_empty() {
                ObservedPoolLegRefresh::default()
            } else {
                collect_refresh(index, &items, invalidated_legs, invalidated_managers)
            }
        }
    }
}

/// One per-selector isolated slice inside `ScopedPoolLegDispatcher`.
#[derive(Debug, Clone)]
pub struct ScopedPoolLegSlice {
    pub scope_id: String,
    pub index: PoolLegRefreshIndex,
    pub pool_log_scopes: Arc<CompiledPoolLogScopes>,
}

/// Exact port of `ScopedPoolLegDispatcher` (`pool-leg-refresh.ts:L480`).
#[derive(Debug, Clone)]
pub struct ScopedPoolLegDispatcher {
    slices: Vec<ScopedPoolLegSlice>,
    slices_by_addr: HashMap<Address, Vec<usize>>,
}

impl ScopedPoolLegDispatcher {
    pub fn new(slices: Vec<ScopedPoolLegSlice>) -> Self {
        let mut slices_by_addr: HashMap<Address, Vec<usize>> = HashMap::new();
        for (idx, slice) in slices.iter().enumerate() {
            for &addr in &slice.index.addresses {
                slices_by_addr.entry(addr).or_default().push(idx);
            }
        }
        Self {
            slices,
            slices_by_addr,
        }
    }

    pub fn observe(&self, obs: TouchObservation<'_>) -> ObservedPoolLegRefresh {
        match obs {
            TouchObservation::Call { target } => {
                let Some(slice_idxs) = self.slices_by_addr.get(&target) else {
                    return ObservedPoolLegRefresh::default();
                };
                if slice_idxs.len() == 1 {
                    let s = &self.slices[slice_idxs[0]];
                    return observe_pool_leg_refresh(&s.index, obs, Some(s.pool_log_scopes.as_ref()));
                }
                let results: Vec<ObservedPoolLegRefresh> = slice_idxs
                    .iter()
                    .map(|&i| {
                        let s = &self.slices[i];
                        observe_pool_leg_refresh(&s.index, obs, Some(s.pool_log_scopes.as_ref()))
                    })
                    .collect();
                merge_observed_refreshes(&results)
            }
            TouchObservation::Log(log) => {
                let emitter_slices = self.slices_by_addr.get(&log.address);
                let (ep_arr, ep_cnt) = block_transfer_endpoints(log.topics);
                let mut candidate: Option<usize> = None;
                let mut multi: Option<Vec<usize>> = None;

                let mut add_slice = |idx: usize| {
                    match candidate {
                        None => candidate = Some(idx),
                        Some(first) if first == idx => {}
                        Some(first) => {
                            let vec = multi.get_or_insert_with(|| vec![first]);
                            if !vec.contains(&idx) {
                                vec.push(idx);
                            }
                        }
                    }
                };

                if let Some(list) = emitter_slices {
                    for &i in list {
                        add_slice(i);
                    }
                }
                for &ep in &ep_arr[..ep_cnt] {
                    if let Some(list) = self.slices_by_addr.get(&ep) {
                        for &i in list {
                            add_slice(i);
                        }
                    }
                }

                let Some(first_idx) = candidate else {
                    return ObservedPoolLegRefresh::default();
                };
                if let Some(indices) = multi {
                    let mut results = Vec::new();
                    for idx in indices {
                        let s = &self.slices[idx];
                        let r = observe_pool_leg_refresh(
                            &s.index,
                            obs,
                            Some(s.pool_log_scopes.as_ref()),
                        );
                        if !r.is_empty() {
                            results.push(r);
                        }
                    }
                    merge_observed_refreshes(&results)
                } else {
                    let s = &self.slices[first_idx];
                    observe_pool_leg_refresh(&s.index, obs, Some(s.pool_log_scopes.as_ref()))
                }
            }
        }
    }
}

fn merge_observed_refreshes(results: &[ObservedPoolLegRefresh]) -> ObservedPoolLegRefresh {
    let mut single_idx: Option<usize> = None;
    let mut non_empty = 0usize;
    for (i, r) in results.iter().enumerate() {
        if r.is_empty() {
            continue;
        }
        non_empty += 1;
        if non_empty == 1 {
            single_idx = Some(i);
        }
    }
    if non_empty == 0 {
        return ObservedPoolLegRefresh::default();
    }
    if non_empty == 1 {
        if let Some(idx) = single_idx {
            return results[idx].clone();
        }
    }
    let mut leg_ids = HashSet::new();
    let mut state_keys = HashSet::new();
    let mut direct_leg_ids = HashSet::new();
    let mut direct_state_keys = HashSet::new();
    let mut direct_pools: HashMap<String, DirectPoolHit> = HashMap::new();
    let mut touched_pool_keys = HashSet::new();
    let mut fallback_leg_ids = HashSet::new();
    let mut fallback_managers = HashSet::new();
    let mut invalidated_leg_ids = HashSet::new();
    let mut invalidated_managers = HashSet::new();

    for r in results {
        for x in &r.leg_ids {
            leg_ids.insert(x.clone());
        }
        for x in &r.state_keys {
            state_keys.insert(x.clone());
        }
        for x in &r.direct_leg_ids {
            direct_leg_ids.insert(x.clone());
        }
        for x in &r.direct_state_keys {
            direct_state_keys.insert(x.clone());
        }
        for p in &r.direct_pools {
            direct_pools.insert(
                touched_pool_key(p.pool_address, p.pool_id.as_deref()),
                p.clone(),
            );
        }
        for x in &r.touched_pool_keys {
            touched_pool_keys.insert(x.clone());
        }
        for x in &r.fallback_leg_ids {
            fallback_leg_ids.insert(x.clone());
        }
        for &m in &r.fallback_managers {
            fallback_managers.insert(m);
        }
        for x in &r.invalidated_leg_ids {
            invalidated_leg_ids.insert(x.clone());
        }
        for &m in &r.invalidated_managers {
            invalidated_managers.insert(m);
        }
    }

    ObservedPoolLegRefresh {
        leg_ids: leg_ids.into_iter().collect(),
        state_keys: state_keys.into_iter().collect(),
        direct_leg_ids: direct_leg_ids.into_iter().collect(),
        direct_state_keys: direct_state_keys.into_iter().collect(),
        direct_pools: direct_pools.into_values().collect(),
        touched_pool_keys: touched_pool_keys.into_iter().collect(),
        fallback_leg_ids: fallback_leg_ids.into_iter().collect(),
        fallback_managers: fallback_managers.into_iter().collect(),
        invalidated_leg_ids: invalidated_leg_ids.into_iter().collect(),
        invalidated_managers: invalidated_managers.into_iter().collect(),
    }
}

/// Exact port of `buildClaimRefreshIndicesFromTables` (`claim/claim-touch-bindings.ts:L785`).
#[derive(Debug, Clone)]
pub struct ClaimTouchIndex {
    pub pair_and_dependency_index: PoolLegRefreshIndex,
    pub token_contract_index: PoolLegRefreshIndex,
    pub known_targets: HashSet<Address>,
    pub pool_log_scopes: Arc<CompiledPoolLogScopes>,
}

impl ClaimTouchIndex {
    pub fn build(
        instances: &[ClaimInstanceRow],
        bindings: &BTreeMap<String, ClaimBindingEntry>,
        touch_bindings_by_key: &BTreeMap<String, ClaimTouchBindingRow>,
        pool_log_scopes: Arc<CompiledPoolLogScopes>,
    ) -> Result<Self, String> {
        let mut pair_and_dep_bindings: Vec<PoolLegBinding> = Vec::new();
        let mut token_bindings: Vec<PoolLegBinding> = Vec::new();
        let mut known_targets: HashSet<Address> = HashSet::new();
        let mut tokens_by_group: BTreeMap<String, BTreeSet<Address>> = BTreeMap::new();
        let mut target_by_group: BTreeMap<String, Address> = BTreeMap::new();
        let mut extra_seen_by_group: HashMap<String, HashSet<String>> = HashMap::new();

        for inst in instances {
            let Some(binding) = bindings.get(&inst.claim_instance_key) else {
                continue;
            };
            let touch_row = touch_bindings_by_key.get(&inst.claim_instance_key);
            if touch_row.is_some_and(|r| r.quarantined) {
                continue;
            }
            let group_key = &binding.action_group_key;
            known_targets.insert(inst.target);
            target_by_group.insert(group_key.clone(), inst.target);

            let tok_set = tokens_by_group.entry(group_key.clone()).or_default();
            if inst.token_out != Address::ZERO {
                tok_set.insert(inst.token_out);
            }
            for other_raw in &binding.other_tokens {
                if let Ok(other_addr) = parse_eth_address(other_raw) {
                    if other_addr != Address::ZERO {
                        tok_set.insert(other_addr);
                    }
                }
            }

            let seen_extra = extra_seen_by_group.entry(group_key.clone()).or_default();
            if let Some(tr) = touch_row {
                for extra in &tr.touches {
                    if extra.pool_address == Address::ZERO || extra.pool_address == inst.target {
                        continue;
                    }
                    let dep_key = format!(
                        "{}:{}:{}",
                        format_addr_lower(extra.pool_address),
                        extra.pool_id.as_deref().unwrap_or(""),
                        extra.pool_namespace.as_deref().unwrap_or("")
                    );
                    if !seen_extra.insert(dep_key) {
                        continue;
                    }
                    let eff_act = extra.activity.clone().unwrap_or_else(|| PoolActivityRule {
                        on: if extra.pool_id.is_some() {
                            vec![ActivityKind::PoolIdEvent]
                        } else {
                            vec![ActivityKind::CallTarget, ActivityKind::LogEmitter]
                        },
                        assets: Vec::new(),
                    });
                    pair_and_dep_bindings.push(PoolLegBinding {
                        leg_id: group_key.clone(),
                        state_key: group_key.clone(),
                        pool_address: extra.pool_address,
                        pool_id: extra.pool_id.clone(),
                        pool_namespace: extra.pool_namespace.clone(),
                        activity: Some(eff_act),
                    });
                }
            }
        }

        for (group_key, target_addr) in target_by_group {
            let assets: Vec<Address> = tokens_by_group
                .get(&group_key)
                .map(|s| s.iter().copied().collect())
                .unwrap_or_default();
            pair_and_dep_bindings.push(PoolLegBinding {
                leg_id: group_key.clone(),
                state_key: group_key.clone(),
                pool_address: target_addr,
                pool_id: None,
                pool_namespace: None,
                activity: Some(PoolActivityRule {
                    on: vec![
                        ActivityKind::CallTarget,
                        ActivityKind::LogEmitter,
                        ActivityKind::AssetTransferEndpoint,
                    ],
                    assets: assets.clone(),
                }),
            });
            for tok in assets {
                token_bindings.push(PoolLegBinding {
                    leg_id: group_key.clone(),
                    state_key: group_key.clone(),
                    pool_address: tok,
                    pool_id: None,
                    pool_namespace: None,
                    activity: Some(PoolActivityRule {
                        on: vec![ActivityKind::CallTarget, ActivityKind::LogEmitter],
                        assets: Vec::new(),
                    }),
                });
            }
        }

        Ok(Self {
            pair_and_dependency_index: PoolLegRefreshIndex::build(&pair_and_dep_bindings, false)?,
            token_contract_index: PoolLegRefreshIndex::build(&token_bindings, false)?,
            known_targets,
            pool_log_scopes,
        })
    }

    /// Exact port of `isOrdinaryNonTargetTokenLog` (`claim/claim-touch-bindings.ts:L886`).
    pub fn is_ordinary_non_target_token_log(&self, obs: TouchObservation<'_>) -> bool {
        let TouchObservation::Log(log) = obs else {
            return false;
        };
        let Some(&t0) = log.topics.first() else {
            return false;
        };
        if t0 == ERC20_TRANSFER_TOPIC || t0 == ERC20_APPROVAL_TOPIC {
            return true;
        }
        if t0 == WETH_DEPOSIT_TOPIC || t0 == WETH_WITHDRAWAL_TOPIC {
            if let Some(holder_topic) = log.topics.get(1) {
                let holder = Address::from_slice(&holder_topic.as_slice()[12..32]);
                return !self.known_targets.contains(&holder);
            }
            return false;
        }
        false
    }

    /// Evaluates a single observation against `pair_and_dependency_index` and `token_contract_index`.
    pub fn observe_into(&self, obs: TouchObservation<'_>, out: &mut BTreeSet<String>) {
        let scopes = Some(self.pool_log_scopes.as_ref());
        let direct = observe_pool_leg_refresh(&self.pair_and_dependency_index, obs, scopes);
        for id in direct.leg_ids {
            out.insert(id);
        }
        if matches!(obs, TouchObservation::Call { .. })
            || !self.is_ordinary_non_target_token_log(obs)
        {
            let tok_hits = observe_pool_leg_refresh(&self.token_contract_index, obs, scopes);
            for id in tok_hits.leg_ids {
                out.insert(id);
            }
        }
    }

    /// Exact port of `evaluateClaimRefreshObservations` (`claim/claim-touch-bindings.ts:L904`).
    pub fn evaluate_observations(&self, observations: &[TouchObservation<'_>]) -> BTreeSet<String> {
        let mut out = BTreeSet::new();
        for &obs in observations {
            self.observe_into(obs, &mut out);
        }
        out
    }
}

/// Complete online `TouchIndex` uniting:
/// - Per-selector isolated primary & extra `ScopedPoolLegDispatcher` (`sql-pool-leg-resolver.ts`)
/// - Fast zero-duplicate `passive_state_keys(addresses)` across all slices
///   (`strict-production-runtime-session.ts`)
/// - Optional `ClaimTouchIndex` (`claim-touch-bindings.ts`)
#[derive(Debug, Clone)]
pub struct TouchIndex {
    pub primary_dispatcher: ScopedPoolLegDispatcher,
    pub extra_dispatcher: Option<ScopedPoolLegDispatcher>,
    extra_manager_addrs: HashSet<Address>,
    pub claim_index: Option<ClaimTouchIndex>,
    pub aggregate_scopes: Arc<CompiledPoolLogScopes>,
}

fn sanitize_aggregate_scopes_for_primary_pools(
    primary_dispatcher: &ScopedPoolLegDispatcher,
    extra_manager_addrs: &HashSet<Address>,
    aggregate_scopes: Arc<CompiledPoolLogScopes>,
) -> Arc<CompiledPoolLogScopes> {
    let mut manager_addrs: HashSet<Address> = extra_manager_addrs.clone();
    manager_addrs.extend(aggregate_scopes.known_scoped_singletons.iter().copied());
    manager_addrs.extend(aggregate_scopes.pair_scoped_singletons.iter().copied());
    for slice in &primary_dispatcher.slices {
        manager_addrs.extend(slice.index.managers.iter().copied());
    }
    let mut primary_single_pools: HashSet<Address> = HashSet::new();
    for slice in &primary_dispatcher.slices {
        for (&addr, sel) in &slice.index.single_addr_entries {
            if !sel.is_empty() && !manager_addrs.contains(&addr) {
                primary_single_pools.insert(addr);
            }
        }
    }
    let needs_strip = primary_single_pools.iter().any(|addr| {
        aggregate_scopes
            .contracts_by_addr
            .get(addr)
            .is_some_and(|c| c.scope_kind == LogScopeKind::NonPriceExternal)
    });
    if !needs_strip {
        return aggregate_scopes;
    }
    let mut sanitized = (*aggregate_scopes).clone();
    sanitized.strip_non_price_external_for_priced_pools(&primary_single_pools);
    Arc::new(sanitized)
}

impl TouchIndex {
    /// Constructs a [`TouchIndex`] directly from prebuilt primary/extra dispatchers and scopes.
    pub fn from_dispatchers(
        primary_dispatcher: ScopedPoolLegDispatcher,
        extra_dispatcher: Option<ScopedPoolLegDispatcher>,
        aggregate_scopes: Arc<CompiledPoolLogScopes>,
    ) -> Self {
        let mut extra_manager_addrs = HashSet::new();
        if let Some(ref extra) = extra_dispatcher {
            for slice in &extra.slices {
                for &m in &slice.index.managers {
                    extra_manager_addrs.insert(m);
                }
            }
        }
        let aggregate_scopes = sanitize_aggregate_scopes_for_primary_pools(
            &primary_dispatcher,
            &extra_manager_addrs,
            aggregate_scopes,
        );
        Self {
            primary_dispatcher,
            extra_dispatcher,
            extra_manager_addrs,
            claim_index: None,
            aggregate_scopes,
        }
    }

    /// Builds the production-identical `TouchIndex` from SQL edges, verified touch bindings,
    /// 177-family catalog & compiled `ProductionTouchedScopes`, plus optional claim tables.
    #[allow(clippy::too_many_arguments)]
    pub fn build(
        edges: &[SqlPriceEdge],
        touch_bindings: Option<&EdgeTouchBindingsTable>,
        catalog: &SelectorFamilyCatalog,
        scopes: &ProductionTouchedScopes,
        claim_instances: &[ClaimInstanceRow],
        claim_bindings: Option<&BTreeMap<String, ClaimBindingEntry>>,
        claim_touch_bindings: Option<&BTreeMap<String, ClaimTouchBindingRow>>,
        admit_candidate_selectors: bool,
    ) -> Result<Self, String> {
        let quarantined = touch_bindings.map(|tb| &tb.quarantined_edge_keys);
        let active_edge_ids: HashSet<String> = edges
            .iter()
            .filter(|e| {
                if quarantined.is_some_and(|q| q.contains(&e.candidate_instance_key)) {
                    return false;
                }
                catalog.get(&e.selector).is_some_and(|d| {
                    d.domain != FamilyDomain::Funding
                        && d.is_admitted_sql_leg(admit_candidate_selectors)
                })
            })
            .map(|e| e.candidate_instance_key.clone())
            .collect();

        let refresh = build_sql_runtime_refresh_bindings(
            edges,
            Some(&active_edge_ids),
            catalog,
            scopes,
            touch_bindings,
            admit_candidate_selectors,
        )?;

        // Compute per-edge primary & extra bindings in parallel, then group by selector.
        let per_edge_rows: Result<Vec<(String, PoolLegBinding, Vec<PoolLegBinding>)>, String> =
            edges
                .par_iter()
                .filter(|e| active_edge_ids.contains(&e.candidate_instance_key))
                .map(|e| {
                    let id = &e.candidate_instance_key;
                    let sel = e.selector.to_ascii_lowercase();
                    let state_key = selector_execution_resource_key(
                        e.chain_id,
                        &format_addr_lower(e.pool_address),
                        e.pool_id.as_deref(),
                        if e.pool_id.is_some() {
                            e.pool_namespace.as_deref()
                        } else {
                            None
                        },
                    )?;
                    let activity = refresh.sql_pool_activity.get(id).cloned();
                    let primary_row = PoolLegBinding {
                        leg_id: id.clone(),
                        state_key: state_key.clone(),
                        pool_address: e.pool_address,
                        pool_id: e.pool_id.clone(),
                        pool_namespace: None,
                        activity,
                    };

                    let mut extras_out = Vec::new();
                    if let Some(extras) = refresh.final_extra_pool_touches.get(id) {
                        let phys_key = touched_pool_key(e.pool_address, e.pool_id.as_deref());
                        let mut seen_extra = HashSet::with_capacity(extras.len() + 1);
                        seen_extra.insert(phys_key);
                        for extra in extras {
                            if extra.pool_address == Address::ZERO {
                                continue;
                            }
                            let e_key =
                                touched_pool_key(extra.pool_address, extra.pool_id.as_deref());
                            if !seen_extra.insert(e_key) {
                                continue;
                            }
                            let eff_activity = if extra.pool_id.is_some() {
                                Some(extra.activity.clone().unwrap_or_else(|| PoolActivityRule {
                                    on: vec![ActivityKind::PoolIdEvent],
                                    assets: Vec::new(),
                                }))
                            } else {
                                extra.activity.clone()
                            };
                            extras_out.push(PoolLegBinding {
                                leg_id: id.clone(),
                                state_key: state_key.clone(),
                                pool_address: extra.pool_address,
                                pool_id: extra.pool_id.clone(),
                                pool_namespace: extra.pool_namespace.clone(),
                                activity: eff_activity,
                            });
                        }
                    }
                    Ok((sel, primary_row, extras_out))
                })
                .collect();

        let mut primary_by_sel: BTreeMap<String, Vec<PoolLegBinding>> = BTreeMap::new();
        let mut extra_by_sel: BTreeMap<String, Vec<PoolLegBinding>> = BTreeMap::new();
        for (sel, primary_row, extras_out) in per_edge_rows? {
            primary_by_sel
                .entry(sel.clone())
                .or_default()
                .push(primary_row);
            if !extras_out.is_empty() {
                extra_by_sel.entry(sel).or_default().extend(extras_out);
            }
        }

        let aggregate_scopes = Arc::new(scopes.aggregate.clone());
        let mut scope_arc_by_sel: HashMap<String, Arc<CompiledPoolLogScopes>> = HashMap::new();
        for (sel, fam) in &scopes.by_selector {
            scope_arc_by_sel.insert(sel.clone(), Arc::new(fam.scopes.clone()));
        }

        let primary_vec: Vec<(String, Vec<PoolLegBinding>)> = primary_by_sel.into_iter().collect();
        let primary_slices: Result<Vec<ScopedPoolLegSlice>, String> = primary_vec
            .into_par_iter()
            .map(|(sel, rows)| {
                let s_arc = scope_arc_by_sel
                    .get(&sel)
                    .cloned()
                    .unwrap_or_else(|| Arc::clone(&aggregate_scopes));
                Ok(ScopedPoolLegSlice {
                    scope_id: sel,
                    index: PoolLegRefreshIndex::build_published(&rows)?,
                    pool_log_scopes: s_arc,
                })
            })
            .collect();
        let primary_dispatcher = ScopedPoolLegDispatcher::new(primary_slices?);

        let mut extra_manager_addrs = HashSet::new();
        for rows in extra_by_sel.values() {
            for row in rows {
                if row.pool_id.is_some() {
                    extra_manager_addrs.insert(row.pool_address);
                }
            }
        }
        // C14.3 R2-P0-1: Strip misclassified `LogScopeKind::NonPriceExternal` entries from
        // `aggregate_scopes` for any contract that is itself an active non-manager single-pool
        // swap pool in `primary_dispatcher` (e.g. UniV3 `0x88e6...` tagged `non-price-external`
        // inside UniV4's `touched.json`).
        let aggregate_scopes = sanitize_aggregate_scopes_for_primary_pools(
            &primary_dispatcher,
            &extra_manager_addrs,
            aggregate_scopes,
        );

        let extra_dispatcher = if extra_by_sel.is_empty() {
            None
        } else {
            let extra_vec: Vec<(String, Vec<PoolLegBinding>)> = extra_by_sel.into_iter().collect();
            let extra_slices: Result<Vec<ScopedPoolLegSlice>, String> = extra_vec
                .into_par_iter()
                .map(|(sel, rows)| {
                    let s_arc = scope_arc_by_sel
                        .get(&sel)
                        .cloned()
                        .unwrap_or_else(|| Arc::clone(&aggregate_scopes));
                    Ok(ScopedPoolLegSlice {
                        scope_id: sel,
                        index: PoolLegRefreshIndex::build(&rows, false)?,
                        pool_log_scopes: s_arc,
                    })
                })
                .collect();
            let extra_slices = extra_slices?;
            for s in &extra_slices {
                for &m in &s.index.managers {
                    extra_manager_addrs.insert(m);
                }
            }
            Some(ScopedPoolLegDispatcher::new(extra_slices))
        };

        let claim_index = match (claim_bindings, claim_touch_bindings) {
            (Some(cb), Some(ctb)) if !claim_instances.is_empty() => Some(ClaimTouchIndex::build(
                claim_instances,
                cb,
                ctb,
                Arc::clone(&aggregate_scopes),
            )?),
            _ => None,
        };

        Ok(Self {
            primary_dispatcher,
            extra_dispatcher,
            extra_manager_addrs,
            claim_index,
            aggregate_scopes,
        })
    }

    /// Returns `true` if `addr` is registered as a scoped singleton manager (`pool_id.is_some()`)
    /// in either `primary_dispatcher` or `extra_dispatcher`, or declared as a scoped singleton
    /// in `aggregate_scopes`.
    pub fn is_known_manager(&self, addr: Address) -> bool {
        if self.extra_manager_addrs.contains(&addr)
            || self.aggregate_scopes.known_scoped_singletons.contains(&addr)
            || self.aggregate_scopes.pair_scoped_singletons.contains(&addr)
        {
            return true;
        }
        if let Some(idxs) = self.primary_dispatcher.slices_by_addr.get(&addr) {
            for &i in idxs {
                if self.primary_dispatcher.slices[i].index.is_manager(addr) {
                    return true;
                }
            }
        }
        false
    }

    /// Collects all known singleton manager addresses across `primary_dispatcher`,
    /// `extra_dispatcher`, and `aggregate_scopes` (`known_scoped_singletons` /
    /// `pair_scoped_singletons`).
    pub fn known_manager_addresses(&self) -> BTreeSet<Address> {
        let mut out: BTreeSet<Address> = self.extra_manager_addrs.iter().copied().collect();
        for &a in &self.aggregate_scopes.known_scoped_singletons {
            out.insert(a);
        }
        for &a in &self.aggregate_scopes.pair_scoped_singletons {
            out.insert(a);
        }
        for slice in &self.primary_dispatcher.slices {
            for &m in &slice.index.managers {
                out.insert(m);
            }
        }
        out
    }

    /// Returns `true` iff `(addr, leg_id)` is ALREADY bound in either `primary_dispatcher` or
    /// `extra_dispatcher` (single-address, rate-oracle, asset-scoped, or manager entries).
    ///
    /// Used by `[l0-readset]` precision filtering (`C12.3C`) to deduplicate already-known hook /
    /// pool bindings BEFORE inserting into `StateStreamAddressIndex` or `TouchIndex`.
    pub fn has_existing_binding(&self, addr: Address, leg_id: &str) -> bool {
        if let Some(idxs) = self.primary_dispatcher.slices_by_addr.get(&addr) {
            for &i in idxs {
                if self.primary_dispatcher.slices[i]
                    .index
                    .contains_leg_for_address(addr, leg_id)
                {
                    return true;
                }
            }
        }
        if let Some(ref extra) = self.extra_dispatcher {
            if let Some(idxs) = extra.slices_by_addr.get(&addr) {
                for &i in idxs {
                    if extra.slices[i]
                        .index
                        .contains_leg_for_address(addr, leg_id)
                    {
                        return true;
                    }
                }
            }
        }
        false
    }

    /// Collects all active non-manager single-pool contract addresses registered in
    /// `primary_dispatcher` (`C14.3` R2-P0-1).
    pub fn primary_single_pool_addresses(&self) -> HashSet<Address> {
        let mut out = HashSet::new();
        for slice in &self.primary_dispatcher.slices {
            for (&addr, sel) in &slice.index.single_addr_entries {
                if !sel.is_empty() && !self.is_known_manager(addr) {
                    out.insert(addr);
                }
            }
        }
        out
    }

    /// Returns `true` iff `addr` is registered as a non-manager single-pool contract in
    /// `primary_dispatcher` (`C14.3` R2-P0-1).
    pub fn is_primary_single_pool(&self, addr: Address) -> bool {
        if self.is_known_manager(addr) {
            return false;
        }
        self.primary_dispatcher
            .slices_by_addr
            .get(&addr)
            .is_some_and(|idxs| {
                idxs.iter().any(|&i| {
                    let idx = &self.primary_dispatcher.slices[i].index;
                    !idx.is_manager(addr)
                        && idx.for_single_pool(addr).is_some_and(|s| !s.is_empty())
                })
            })
    }

    /// Returns `true` iff `addr` is declared as a stateless router, immutable zero-log adapter,
    /// or constant-rate rail in `aggregate_scopes` (excluding `NonPriceExternal`, which must
    /// never mask an active priced swap pool — `C14.3` R2-P0-1).
    pub fn is_strictly_stateless_or_constant_rate_address(&self, addr: Address) -> bool {
        self.aggregate_scopes.stateless_routers.contains(&addr)
            || self
                .aggregate_scopes
                .contracts_by_addr
                .get(&addr)
                .is_some_and(|c| {
                    matches!(
                        c.scope_kind,
                        LogScopeKind::StatelessRouter
                            | LogScopeKind::ImmutableZeroLogAdapter
                            | LogScopeKind::ConstantRateRail
                    )
                })
    }

    /// Returns `true` iff `addr` is declared as a stateless router or non-price / constant-rate
    /// external peripheral in `aggregate_scopes` (`C12.3C`, `C14.3`).
    ///
    /// A contract that is itself an active non-manager single-pool contract in
    /// `primary_dispatcher` is NEVER treated as `LogScopeKind::NonPriceExternal`.
    pub fn is_stateless_or_non_price_address(&self, addr: Address) -> bool {
        if self.is_strictly_stateless_or_constant_rate_address(addr) {
            return true;
        }
        self.aggregate_scopes
            .contracts_by_addr
            .get(&addr)
            .is_some_and(|c| {
                c.scope_kind == LogScopeKind::NonPriceExternal && !self.is_primary_single_pool(addr)
            })
    }

    /// Registers discovered third-party state-contract read-set bindings
    /// (`discovered_contract_addr -> dependent_edge_ids`) into `extra_dispatcher` using
    /// `pool_id = None` and `activity = None` so any price-moving log emitted by a discovered
    /// third-party pool (for example, a UniV3 pool `SLOAD`ed internally by a UniV4 wrapper hook)
    /// triggers L0 cutover refresh of the dependent edges (`C12.3B`, `C14.3`).
    ///
    /// Guarantees:
    /// - Strictly skips `Address::ZERO`, EVM precompiles, known singleton managers
    ///   (`is_known_manager(addr)`), stateless routers / constant-rate rails / genuine non-pool
    ///   `NonPriceExternal` scopes, and an edge's own primary `pool_address`;
    /// - NEVER lets a misclassified `NonPriceExternal` / `Ignore` entry mask an active priced
    ///   pool (`primary_single_pool_addresses` or caller-provided `priced_pool_addresses`);
    /// - Deduplicates cleanly against all existing primary and extra non-manager bindings without
    ///   widening existing declared `PoolActivityRule`s;
    /// - Pure sequential construction (zero Rayon).
    pub fn with_discovered_extra_touches(
        &self,
        bindings: &BTreeMap<Address, BTreeSet<String>>,
        edges: &[SqlPriceEdge],
    ) -> Result<Self, String> {
        self.with_discovered_extra_touches_and_priced_pools(bindings, edges, None)
    }

    /// Same as [`Self::with_discovered_extra_touches`], additionally accepting an explicit
    /// `priced_pool_addresses` set (non-singleton priced swap pools from
    /// `static_topology.edges_by_pool`) so a misclassified `NonPriceExternal` / `Ignore` entry
    /// in `aggregate_scopes` can never block binding or log matching for a real priced pool
    /// (`C14.3` R2-P0-1).
    pub fn with_discovered_extra_touches_and_priced_pools(
        &self,
        bindings: &BTreeMap<Address, BTreeSet<String>>,
        edges: &[SqlPriceEdge],
        priced_pool_addresses: Option<&HashSet<Address>>,
    ) -> Result<Self, String> {
        if bindings.is_empty() || edges.is_empty() {
            return Ok(self.clone());
        }

        let mut referenced_edge_ids: HashSet<&str> = HashSet::new();
        for eids in bindings.values() {
            for eid in eids {
                referenced_edge_ids.insert(eid.as_str());
            }
        }
        if referenced_edge_ids.is_empty() {
            return Ok(self.clone());
        }

        let mut effective_priced_pools = self.primary_single_pool_addresses();
        if let Some(extra_priced) = priced_pool_addresses {
            for &addr in extra_priced {
                if addr != Address::ZERO
                    && !is_evm_precompile_address(addr)
                    && !self.is_known_manager(addr)
                {
                    effective_priced_pools.insert(addr);
                }
            }
        }
        for edge in edges {
            if edge.pool_id.is_none()
                && edge.pool_address != Address::ZERO
                && !is_evm_precompile_address(edge.pool_address)
                && !self.is_known_manager(edge.pool_address)
            {
                effective_priced_pools.insert(edge.pool_address);
            }
        }

        let mut edge_info: HashMap<&str, (Address, String)> =
            HashMap::with_capacity(referenced_edge_ids.len());
        for edge in edges {
            if !referenced_edge_ids.contains(edge.candidate_instance_key.as_str()) {
                continue;
            }
            let state_key = selector_execution_resource_key(
                edge.chain_id,
                &format_addr_lower(edge.pool_address),
                edge.pool_id.as_deref(),
                if edge.pool_id.is_some() {
                    edge.pool_namespace.as_deref()
                } else {
                    None
                },
            )?;
            edge_info.insert(
                edge.candidate_instance_key.as_str(),
                (edge.pool_address, state_key),
            );
        }
        if edge_info.is_empty() {
            return Ok(self.clone());
        }

        let mut new_rows: Vec<PoolLegBinding> = Vec::new();
        for (&addr, edge_ids) in bindings {
            if addr == Address::ZERO
                || is_evm_precompile_address(addr)
                || self.is_known_manager(addr)
                || self.is_strictly_stateless_or_constant_rate_address(addr)
                || (!effective_priced_pools.contains(&addr)
                    && self.is_stateless_or_non_price_address(addr))
            {
                continue;
            }
            for eid in edge_ids {
                let Some((primary_pool_addr, state_key)) = edge_info.get(eid.as_str()) else {
                    continue;
                };
                if *primary_pool_addr == addr || self.has_existing_binding(addr, eid) {
                    continue;
                }
                new_rows.push(PoolLegBinding {
                    pool_address: addr,
                    pool_id: None,
                    pool_namespace: None,
                    leg_id: eid.clone(),
                    state_key: state_key.clone(),
                    activity: None,
                });
            }
        }

        if new_rows.is_empty() {
            return Ok(self.clone());
        }

        let needs_scope_strip = effective_priced_pools.iter().any(|addr| {
            self.aggregate_scopes
                .contracts_by_addr
                .get(addr)
                .is_some_and(|c| c.scope_kind == LogScopeKind::NonPriceExternal)
        });
        let effective_aggregate_scopes = if needs_scope_strip {
            Arc::new(
                self.aggregate_scopes
                    .without_non_price_external_for_priced_pools(&effective_priced_pools),
            )
        } else {
            Arc::clone(&self.aggregate_scopes)
        };

        let discovered_index = PoolLegRefreshIndex::build(&new_rows, false)?;
        let discovered_slice = ScopedPoolLegSlice {
            scope_id: "discovered-readset".to_string(),
            index: discovered_index,
            pool_log_scopes: Arc::clone(&effective_aggregate_scopes),
        };

        let mut slices = self
            .extra_dispatcher
            .as_ref()
            .map(|d| d.slices.clone())
            .unwrap_or_default();
        slices.push(discovered_slice);

        Ok(Self {
            primary_dispatcher: self.primary_dispatcher.clone(),
            extra_dispatcher: Some(ScopedPoolLegDispatcher::new(slices)),
            extra_manager_addrs: self.extra_manager_addrs.clone(),
            claim_index: self.claim_index.clone(),
            aggregate_scopes: effective_aggregate_scopes,
        })
    }

    /// Matches a single observation (`Log` or `Call`) across primary + extra scoped dispatchers
    /// identically to `sql-pool-leg-resolver.ts:L288-342`.
    pub fn observe_sql(&self, obs: TouchObservation<'_>) -> ObservedPoolLegRefresh {
        let pool = self.primary_dispatcher.observe(obs);
        let extra = self.extra_dispatcher.as_ref().map(|d| d.observe(obs));
        match extra {
            None => pool,
            Some(ex)
                if ex.is_empty()
                    && ex.direct_pools.is_empty()
                    && ex.direct_leg_ids.is_empty()
                    && ex.fallback_leg_ids.is_empty() =>
            {
                pool
            }
            Some(ex) => merge_observed_refreshes(&[pool, ex]),
        }
    }

    /// Exact port of `StrictProductionRuntimeRoot.resolveBlockTouchedStateKeys.passiveStateKeys(addresses)`
    /// (`strict-production-runtime-session.ts:L995-1010`), returning passive leg/edge IDs.
    pub fn passive_state_keys(&self, addresses: &[Address]) -> BTreeSet<String> {
        self.passive_edge_ids(addresses)
    }

    /// Returns exact passive leg / edge IDs (`EdgeId`, e.g. `candidate-edge:v1:...`) matched via `addresses` (`P0-09`).
    pub fn passive_edge_ids(&self, addresses: &[Address]) -> BTreeSet<String> {
        let mut seen_legs: HashSet<Arc<str>> = HashSet::new();
        for &addr in addresses {
            if let Some(slice_idxs) = self.primary_dispatcher.slices_by_addr.get(&addr) {
                for &idx in slice_idxs {
                    collect_passive_for_address_into(
                        &self.primary_dispatcher.slices[idx].index,
                        addr,
                        Some(&mut seen_legs),
                        None,
                    );
                }
            }
            if !self.extra_manager_addrs.contains(&addr) {
                if let Some(extra_disp) = &self.extra_dispatcher {
                    if let Some(slice_idxs) = extra_disp.slices_by_addr.get(&addr) {
                        for &idx in slice_idxs {
                            collect_passive_for_address_into(
                                &extra_disp.slices[idx].index,
                                addr,
                                Some(&mut seen_legs),
                                None,
                            );
                        }
                    }
                }
            }
        }
        seen_legs.into_iter().map(|s| s.to_string()).collect()
    }

    /// Returns true passive state resource keys (`StateResourceKey`) matched via `addresses` (`P0-09`).
    pub fn passive_state_resource_keys(&self, addresses: &[Address]) -> BTreeSet<String> {
        let mut seen_states: HashSet<Arc<str>> = HashSet::new();
        for &addr in addresses {
            if let Some(slice_idxs) = self.primary_dispatcher.slices_by_addr.get(&addr) {
                for &idx in slice_idxs {
                    collect_passive_for_address_into(
                        &self.primary_dispatcher.slices[idx].index,
                        addr,
                        None,
                        Some(&mut seen_states),
                    );
                }
            }
            if !self.extra_manager_addrs.contains(&addr) {
                if let Some(extra_disp) = &self.extra_dispatcher {
                    if let Some(slice_idxs) = extra_disp.slices_by_addr.get(&addr) {
                        for &idx in slice_idxs {
                            collect_passive_for_address_into(
                                &extra_disp.slices[idx].index,
                                addr,
                                None,
                                Some(&mut seen_states),
                            );
                        }
                    }
                }
            }
        }
        seen_states.into_iter().map(|s| s.to_string()).collect()
    }

    /// Single-pass collector returning `(passive_edge_ids, passive_state_resource_keys)` (`P0-09`).
    pub fn passive_edges_and_state_keys(
        &self,
        addresses: &[Address],
    ) -> (BTreeSet<String>, BTreeSet<String>) {
        let mut seen_legs: HashSet<Arc<str>> = HashSet::new();
        let mut seen_states: HashSet<Arc<str>> = HashSet::new();
        for &addr in addresses {
            if let Some(slice_idxs) = self.primary_dispatcher.slices_by_addr.get(&addr) {
                for &idx in slice_idxs {
                    collect_passive_for_address_into(
                        &self.primary_dispatcher.slices[idx].index,
                        addr,
                        Some(&mut seen_legs),
                        Some(&mut seen_states),
                    );
                }
            }
            if !self.extra_manager_addrs.contains(&addr) {
                if let Some(extra_disp) = &self.extra_dispatcher {
                    if let Some(slice_idxs) = extra_disp.slices_by_addr.get(&addr) {
                        for &idx in slice_idxs {
                            collect_passive_for_address_into(
                                &extra_disp.slices[idx].index,
                                addr,
                                Some(&mut seen_legs),
                                Some(&mut seen_states),
                            );
                        }
                    }
                }
            }
        }
        (
            seen_legs.into_iter().map(|s| s.to_string()).collect(),
            seen_states.into_iter().map(|s| s.to_string()).collect(),
        )
    }

    /// Evaluates a full block of raw Ethereum logs returning:
    /// `{ direct_pools, direct_public_legs, fallback_managers, fallback_legs,
    ///    invalidated_legs, invalidated_managers, passive_state_keys,
    ///    passive_edge_ids, passive_state_resource_keys, claim_touched }`.
    pub fn match_block_logs(
        &self,
        logs: &[RawEthLog],
        extra_passive_addresses: Option<&[Address]>,
    ) -> BlockTouchMatchResult {
        let mut res = BlockTouchMatchResult::default();
        let mut touched_addrs: HashSet<Address> = HashSet::with_capacity(logs.len().min(4096));

        for log in logs {
            let view = log.as_view();
            touched_addrs.insert(view.address);
            let (ep_arr, ep_cnt) = block_transfer_endpoints(view.topics);
            for &ep in &ep_arr[..ep_cnt] {
                touched_addrs.insert(ep);
            }

            let obs = TouchObservation::Log(view);
            let hit = self.observe_sql(obs);
            for p in hit.direct_pools {
                res.direct_pools.insert(p);
            }
            for lid in hit.direct_leg_ids {
                res.direct_public_legs.insert(lid);
            }
            for m in hit.fallback_managers {
                res.fallback_managers.insert(m);
            }
            for lid in hit.fallback_leg_ids {
                res.fallback_legs.insert(lid);
            }
            for lid in hit.invalidated_leg_ids {
                res.invalidated_legs.insert(lid);
            }
            for m in hit.invalidated_managers {
                res.invalidated_managers.insert(m);
            }

            if let Some(ci) = &self.claim_index {
                ci.observe_into(obs, &mut res.claim_touched);
            }
        }

        if let Some(extra_addrs) = extra_passive_addresses {
            for &a in extra_addrs {
                touched_addrs.insert(a);
            }
        }
        let passive_addrs: Vec<Address> = touched_addrs.into_iter().collect();
        let (passive_edge_ids, passive_state_resource_keys) =
            self.passive_edges_and_state_keys(&passive_addrs);
        res.passive_state_keys = passive_edge_ids.clone();
        res.passive_edge_ids = passive_edge_ids;
        res.passive_state_resource_keys = passive_state_resource_keys;
        res
    }

    /// Production canonical L0 per-block log matcher mirroring `blockscan-touched-state.ts:1090-1148`:
    /// - Runs exact `observe_sql(TouchObservation::Log(view))` + `claim_index` over every log;
    /// - Maps ERC-20 `Transfer(from, to, value)` endpoints (`block_transfer_endpoints`) ONLY to
    ///   single-pool / unscoped-manager recipients (direct token donations to pools), NEVER passing
    ///   ERC-20 token emitter addresses (`WETH`/`USDC`/`USDT`) through `is_asset_scoped` (which
    ///   would spuriously dirty ~58,000 unrelated pools on every Ethereum block!);
    /// - Applies full `passive_edges_and_state_keys` strictly to caller-supplied
    ///   `passive_block_addresses` (consensus `miner` / `withdrawals` / non-trace activity,
    ///   matching TS `pinned.passiveTouchedAddresses`).
    pub fn match_block_logs_canonical_l0(
        &self,
        logs: &[RawEthLog],
        passive_block_addresses: Option<&[Address]>,
    ) -> BlockTouchMatchResult {
        let mut res = BlockTouchMatchResult::default();
        let mut donation_endpoints: HashSet<Address> = HashSet::with_capacity(logs.len().min(4096));

        for log in logs {
            let view = log.as_view();
            let (ep_arr, ep_cnt) = block_transfer_endpoints(view.topics);
            for &ep in &ep_arr[..ep_cnt] {
                donation_endpoints.insert(ep);
            }

            let obs = TouchObservation::Log(view);
            let hit = self.observe_sql(obs);
            for p in hit.direct_pools {
                res.direct_pools.insert(p);
            }
            for lid in hit.direct_leg_ids {
                res.direct_public_legs.insert(lid);
            }
            for m in hit.fallback_managers {
                res.fallback_managers.insert(m);
            }
            for lid in hit.fallback_leg_ids {
                res.fallback_legs.insert(lid);
            }
            for lid in hit.invalidated_leg_ids {
                res.invalidated_legs.insert(lid);
            }
            for m in hit.invalidated_managers {
                res.invalidated_managers.insert(m);
            }

            if let Some(ci) = &self.claim_index {
                ci.observe_into(obs, &mut res.claim_touched);
            }
        }

        // Direct ERC-20 donation to a single-pool address (no Swap/Sync emitted): dirty ONLY
        // single-pool edges for that recipient address (never asset-scoped token fanout!).
        for &ep in &donation_endpoints {
            let mut matched_single = false;
            if let Some(slice_idxs) = self.primary_dispatcher.slices_by_addr.get(&ep) {
                for &idx in slice_idxs {
                    let index = &self.primary_dispatcher.slices[idx].index;
                    if let Some(single) = index.for_single_pool(ep) {
                        if !single.is_empty() && !(index.published_pool_resources && index.is_manager(ep)) {
                            matched_single = true;
                            for lid in single.leg_ids.iter() {
                                res.direct_public_legs.insert(lid.to_string());
                            }
                        }
                    }
                }
            }
            if !self.extra_manager_addrs.contains(&ep) {
                if let Some(extra_disp) = &self.extra_dispatcher {
                    if let Some(slice_idxs) = extra_disp.slices_by_addr.get(&ep) {
                        for &idx in slice_idxs {
                            let index = &extra_disp.slices[idx].index;
                            if let Some(single) = index.for_single_pool(ep) {
                                if !single.is_empty()
                                    && !(index.published_pool_resources && index.is_manager(ep))
                                {
                                    matched_single = true;
                                    for lid in single.leg_ids.iter() {
                                        res.direct_public_legs.insert(lid.to_string());
                                    }
                                }
                            }
                        }
                    }
                }
            }
            if matched_single {
                res.direct_pools.insert(DirectPoolHit {
                    pool_address: ep,
                    pool_id: None,
                });
            }
        }

        if let Some(passive_addrs) = passive_block_addresses {
            if !passive_addrs.is_empty() {
                let (passive_edge_ids, passive_state_resource_keys) =
                    self.passive_edges_and_state_keys(passive_addrs);
                res.passive_state_keys = passive_edge_ids.clone();
                res.passive_edge_ids = passive_edge_ids;
                res.passive_state_resource_keys = passive_state_resource_keys;
            }
        }
        res
    }
}

#[cfg(test)]
mod canonical_l0_touch_tests {
    use super::*;
    use alloy_primitives::{address, b256, Bytes};

    #[test]
    fn wave_r5_canonical_l0_log_matcher_avoids_erc20_token_asset_fanout_while_catching_donations() {
        let weth = address!("c02aaa39b223fe8d0a0e5c4f27ead9083c756cc2");
        let donated_pool = address!("b4e16d0168e52d35cacd2c6185b44281ec28c9dc");
        let unrelated_weth_pool = address!("0d4a11d5eeaac28ec3f61d100daf4d40471f1852");
        let eoa_sender = address!("1111111111111111111111111111111111111111");

        let idx = PoolLegRefreshIndex::build_published(&[
            PoolLegBinding {
                pool_address: donated_pool,
                pool_id: None,
                pool_namespace: None,
                leg_id: "donated-pool-leg".to_string(),
                state_key: format!("1:{donated_pool:#x}"),
                activity: Some(PoolActivityRule {
                    on: vec![ActivityKind::AssetScopedPool],
                    assets: vec![weth],
                }),
            },
            PoolLegBinding {
                pool_address: unrelated_weth_pool,
                pool_id: None,
                pool_namespace: None,
                leg_id: "unrelated-weth-leg".to_string(),
                state_key: format!("1:{unrelated_weth_pool:#x}"),
                activity: Some(PoolActivityRule {
                    on: vec![ActivityKind::AssetScopedPool],
                    assets: vec![weth],
                }),
            },
        ])
        .expect("build PoolLegRefreshIndex");
        let empty_scopes = Arc::new(CompiledPoolLogScopes::default());
        let touch_idx = TouchIndex::from_dispatchers(
            ScopedPoolLegDispatcher::new(vec![ScopedPoolLegSlice {
                scope_id: "test".into(),
                index: idx,
                pool_log_scopes: Arc::clone(&empty_scopes),
            }]),
            None,
            empty_scopes,
        );

        // ERC-20 WETH Transfer(eoa_sender -> donated_pool, value)
        let transfer_topic =
            b256!("ddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef");
        let mut from_topic = [0u8; 32];
        from_topic[12..32].copy_from_slice(eoa_sender.as_slice());
        let mut to_topic = [0u8; 32];
        to_topic[12..32].copy_from_slice(donated_pool.as_slice());
        let log = RawEthLog {
            address: weth,
            topics: vec![transfer_topic, B256::from(from_topic), B256::from(to_topic)],
            data: Bytes::from(vec![0u8; 32]),
        };

        let matched = touch_idx.match_block_logs_canonical_l0(&[log], None);
        assert!(
            matched.direct_public_legs.contains("donated-pool-leg"),
            "direct ERC-20 donation to donated_pool must mark donated-pool-leg dirty"
        );
        assert!(
            !matched.direct_public_legs.contains("unrelated-weth-leg")
                && !matched.passive_edge_ids.contains("unrelated-weth-leg"),
            "WETH Transfer log emitter must NOT spuriously dirty unrelated WETH pools"
        );
        assert!(matched.passive_edge_ids.is_empty());

        // Explicit passive block addresses (e.g. consensus withdrawal / rebase) still expand properly!
        let passive_res = touch_idx.match_block_logs_canonical_l0(&[], Some(&[unrelated_weth_pool]));
        assert!(passive_res.passive_edge_ids.contains("unrelated-weth-leg"));
    }

    #[test]
    fn c12_3b_touch_index_with_discovered_extra_touches_triggers_cutover_and_deduplicates() {
        let weth = address!("c02aaa39b223fe8d0a0e5c4f27ead9083c756cc2");
        let usdc = address!("a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48");
        let pool_manager = address!("000000000004444c5dc75cb358380d2e3de08a90");
        let v4_hook = address!("29ecd85a00000000000000000000000000001234");
        let univ3_usdc_weth = address!("88e6a0c2ddd26feeb64f039a2c41296fcb3f5640");
        let v4_pool_id =
            "0x1111111111111111111111111111111111111111111111111111111111111111".to_string();
        let v4_leg_id = "edge:v4-wrapper-hook:weth-usdc".to_string();
        let v3_leg_id = "edge:univ3:0x88e6:weth-usdc".to_string();

        let primary_idx = PoolLegRefreshIndex::build_published(&[
            PoolLegBinding {
                pool_address: pool_manager,
                pool_id: Some(v4_pool_id.clone()),
                pool_namespace: None,
                leg_id: v4_leg_id.clone(),
                state_key: format!("1:{pool_manager:#x}:{v4_pool_id}"),
                activity: Some(PoolActivityRule {
                    on: vec![ActivityKind::PoolIdEvent],
                    assets: Vec::new(),
                }),
            },
            PoolLegBinding {
                pool_address: univ3_usdc_weth,
                pool_id: None,
                pool_namespace: None,
                leg_id: v3_leg_id.clone(),
                state_key: format!("1:{univ3_usdc_weth:#x}"),
                activity: Some(PoolActivityRule {
                    on: vec![ActivityKind::LogEmitter],
                    assets: Vec::new(),
                }),
            },
        ])
        .expect("primary index");
        let existing_extra_idx = PoolLegRefreshIndex::build(
            &[PoolLegBinding {
                pool_address: v4_hook,
                pool_id: None,
                pool_namespace: None,
                leg_id: v4_leg_id.clone(),
                state_key: format!("1:{pool_manager:#x}:{v4_pool_id}"),
                activity: Some(PoolActivityRule {
                    on: vec![ActivityKind::LogEmitter],
                    assets: Vec::new(),
                }),
            }],
            false,
        )
        .expect("existing extra index");

        let scopes = Arc::new(CompiledPoolLogScopes::default());
        let base_touch = TouchIndex::from_dispatchers(
            ScopedPoolLegDispatcher::new(vec![ScopedPoolLegSlice {
                scope_id: "primary".into(),
                index: primary_idx,
                pool_log_scopes: Arc::clone(&scopes),
            }]),
            Some(ScopedPoolLegDispatcher::new(vec![ScopedPoolLegSlice {
                scope_id: "existing-extra".into(),
                index: existing_extra_idx,
                pool_log_scopes: Arc::clone(&scopes),
            }])),
            Arc::clone(&scopes),
        );

        let swap_topic =
            b256!("c42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67");
        let univ3_swap_log = RawEthLog {
            address: univ3_usdc_weth,
            topics: vec![swap_topic],
            data: Bytes::from(vec![0u8; 64]),
        };

        // Before enrichment: UniV3 Swap log does NOT refresh the V4 wrapper hook edge!
        let before = base_touch.match_block_logs_canonical_l0(
            std::slice::from_ref(&univ3_swap_log),
            None,
        );
        assert!(before.direct_public_legs.contains(&v3_leg_id));
        assert!(
            !before.direct_public_legs.contains(&v4_leg_id),
            "before C12.3B enrichment, V4 wrapper hook edge must not yet be bound to UniV3"
        );

        let edges = vec![
            SqlPriceEdge {
                candidate_instance_key: v4_leg_id.clone(),
                chain_id: 1,
                selector: "0xdeadbeef".into(),
                pool_address: pool_manager,
                pool_namespace: None,
                pool_id: Some(v4_pool_id.clone()),
                token_in: weth,
                token_in_id: None,
                token_out: usdc,
                token_out_id: None,
                hook_data: None,
                observed_params: Vec::new(),
            },
            SqlPriceEdge {
                candidate_instance_key: v3_leg_id.clone(),
                chain_id: 1,
                selector: "0x128acb08".into(),
                pool_address: univ3_usdc_weth,
                pool_namespace: None,
                pool_id: None,
                token_in: weth,
                token_in_id: None,
                token_out: usdc,
                token_out_id: None,
                hook_data: None,
                observed_params: Vec::new(),
            },
        ];

        // Supply discovered third-party UniV3 pool, plus existing hook (must deduplicate),
        // raw PoolManager (must be rejected!), Address::ZERO, and precompile 0x01.
        let bindings = BTreeMap::from([
            (univ3_usdc_weth, BTreeSet::from([v4_leg_id.clone()])),
            (v4_hook, BTreeSet::from([v4_leg_id.clone()])),
            (pool_manager, BTreeSet::from([v4_leg_id.clone()])),
            (Address::ZERO, BTreeSet::from([v4_leg_id.clone()])),
            (
                address!("0000000000000000000000000000000000000001"),
                BTreeSet::from([v4_leg_id.clone()]),
            ),
        ]);

        assert!(base_touch.has_existing_binding(v4_hook, &v4_leg_id));
        assert!(base_touch.has_existing_binding(univ3_usdc_weth, &v3_leg_id));
        assert!(base_touch.has_existing_binding(pool_manager, &v4_leg_id));
        assert!(!base_touch.has_existing_binding(univ3_usdc_weth, &v4_leg_id));

        let enriched = base_touch
            .with_discovered_extra_touches(&bindings, &edges)
            .expect("with_discovered_extra_touches");
        assert!(enriched.has_existing_binding(univ3_usdc_weth, &v4_leg_id));
        assert!(enriched.is_known_manager(pool_manager));
        assert!(enriched.known_manager_addresses().contains(&pool_manager));

        // After enrichment: UniV3 Swap log immediately triggers BOTH UniV3 AND V4 wrapper hook!
        let after = enriched.match_block_logs_canonical_l0(&[univ3_swap_log], None);
        assert!(after.direct_public_legs.contains(&v3_leg_id));
        assert!(
            after.direct_public_legs.contains(&v4_leg_id),
            "Swap log on 0x88e6a0c2dd... must trigger L0 cutover refresh for V4 wrapper hook edge"
        );
        assert!(
            after.fallback_managers.is_empty(),
            "discovered single-address binding must never trigger fallback_managers"
        );

        // Existing hook binding kept its exact `LogEmitter` activity (was deduplicated, not widened
        // to `CallTarget`!).
        let hook_call = enriched.observe_sql(TouchObservation::Call { target: v4_hook });
        assert!(
            hook_call.direct_leg_ids.is_empty(),
            "deduplicated existing extra binding must preserve its original PoolActivityRule"
        );
        // Raw PoolManager was NEVER added to extra_dispatcher!
        let mgr_call = enriched.observe_sql(TouchObservation::Call {
            target: pool_manager,
        });
        assert!(
            mgr_call.direct_leg_ids.is_empty(),
            "raw singleton PoolManager must NEVER be bound into extra_dispatcher"
        );
    }

    #[test]
    fn c14_3_non_price_external_never_masks_priced_v3_pool_0x88e6() {
        use crate::touch::log_scopes::{
            CompiledContractScope, CompiledTopicAction, UnknownTopicBehavior,
        };

        let weth = address!("c02aaa39b223fe8d0a0e5c4f27ead9083c756cc2");
        let usdc = address!("a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48");
        let pool_manager = address!("000000000004444c5dc75cb358380d2e3de08a90");
        let univ3_0x88e6 = address!("88e6a0c2ddd26feeb64f039a2c41296fcb3f5640");
        let true_non_price = address!("35d1b3f3d7966a1dfe207aa4514c12a259a0492b");
        let constant_rail = address!("3225737a9bbb6473cb4a45b7244aca2befdb276a");
        let v4_pool_id =
            "0xdd5df92b00000000000000000000000000000000000000000000000000000001".to_string();
        let v4_leg_id = "edge:v4:0xdd5df92b:usdc-weth".to_string();
        let v3_leg_id = "edge:univ3:0x88e6:usdc-weth".to_string();
        let swap_topic =
            b256!("c42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67");

        // Reproduce the exact `selector-48c89491-family/touched.json:639-653` poisoning where
        // UniV3 `0x88e6` is declared `non-price-external` with `ignore` on Swap (`0xc42079f9`)!
        let mut poisoned_scopes = CompiledPoolLogScopes::default();
        poisoned_scopes.contracts_by_addr.insert(
            univ3_0x88e6,
            CompiledContractScope {
                address: univ3_0x88e6,
                scope_kind: LogScopeKind::NonPriceExternal,
                id_format: None,
                settlement_balance_only: false,
                unknown_topic_behavior: UnknownTopicBehavior::FailClosed,
                ignore_pool_id_calldata_selectors: HashSet::new(),
                binding_check_lookup_selector: None,
                topic_rules: HashMap::from([(swap_topic, CompiledTopicAction::Ignore)]),
                anonymous_rules: Vec::new(),
            },
        );
        poisoned_scopes.contracts_by_addr.insert(
            true_non_price,
            CompiledContractScope {
                address: true_non_price,
                scope_kind: LogScopeKind::NonPriceExternal,
                id_format: None,
                settlement_balance_only: false,
                unknown_topic_behavior: UnknownTopicBehavior::FailClosed,
                ignore_pool_id_calldata_selectors: HashSet::new(),
                binding_check_lookup_selector: None,
                topic_rules: HashMap::from([(swap_topic, CompiledTopicAction::Ignore)]),
                anonymous_rules: Vec::new(),
            },
        );
        poisoned_scopes.contracts_by_addr.insert(
            constant_rail,
            CompiledContractScope {
                address: constant_rail,
                scope_kind: LogScopeKind::ConstantRateRail,
                id_format: None,
                settlement_balance_only: false,
                unknown_topic_behavior: UnknownTopicBehavior::FailClosed,
                ignore_pool_id_calldata_selectors: HashSet::new(),
                binding_check_lookup_selector: None,
                topic_rules: HashMap::new(),
                anonymous_rules: Vec::new(),
            },
        );

        let primary_idx = PoolLegRefreshIndex::build_published(&[
            PoolLegBinding {
                pool_address: pool_manager,
                pool_id: Some(v4_pool_id.clone()),
                pool_namespace: None,
                leg_id: v4_leg_id.clone(),
                state_key: format!("1:{pool_manager:#x}:{v4_pool_id}"),
                activity: Some(PoolActivityRule {
                    on: vec![ActivityKind::PoolIdEvent],
                    assets: Vec::new(),
                }),
            },
            PoolLegBinding {
                pool_address: univ3_0x88e6,
                pool_id: None,
                pool_namespace: None,
                leg_id: v3_leg_id.clone(),
                state_key: format!("1:{univ3_0x88e6:#x}"),
                activity: Some(PoolActivityRule {
                    on: vec![ActivityKind::LogEmitter],
                    assets: Vec::new(),
                }),
            },
        ])
        .expect("primary index");
        let empty_v3_scopes = Arc::new(CompiledPoolLogScopes::default());
        let base_touch = TouchIndex::from_dispatchers(
            ScopedPoolLegDispatcher::new(vec![ScopedPoolLegSlice {
                scope_id: "primary".into(),
                index: primary_idx,
                pool_log_scopes: empty_v3_scopes,
            }]),
            None,
            Arc::new(poisoned_scopes),
        );

        // `0x88e6` is an active single-pool swap contract -> NEVER treated as NonPriceExternal,
        // while `true_non_price` and `constant_rail` REMAIN blocked!
        assert!(base_touch.is_primary_single_pool(univ3_0x88e6));
        assert!(!base_touch.is_stateless_or_non_price_address(univ3_0x88e6));
        assert!(base_touch.is_stateless_or_non_price_address(true_non_price));
        assert!(base_touch.is_stateless_or_non_price_address(constant_rail));

        let edges = vec![SqlPriceEdge {
            candidate_instance_key: v4_leg_id.clone(),
            chain_id: 1,
            selector: "0x48c89491".into(),
            pool_address: pool_manager,
            pool_namespace: None,
            pool_id: Some(v4_pool_id),
            token_in: usdc,
            token_in_id: None,
            token_out: weth,
            token_out_id: None,
            hook_data: None,
            observed_params: Vec::new(),
        }];
        let bindings = BTreeMap::from([
            (univ3_0x88e6, BTreeSet::from([v4_leg_id.clone()])),
            (true_non_price, BTreeSet::from([v4_leg_id.clone()])),
            (constant_rail, BTreeSet::from([v4_leg_id.clone()])),
        ]);
        let enriched = base_touch
            .with_discovered_extra_touches(&bindings, &edges)
            .expect("enrich with discovered readset");
        assert!(
            enriched.has_existing_binding(univ3_0x88e6, &v4_leg_id),
            "0x88e6 MUST be bound to V4:0xdd5df92b despite UniV4's non-price-external tag"
        );
        assert!(
            !enriched.has_existing_binding(true_non_price, &v4_leg_id),
            "genuine non-pool NonPriceExternal contract must stay excluded"
        );
        assert!(
            !enriched.has_existing_binding(constant_rail, &v4_leg_id),
            "ConstantRateRail must stay excluded"
        );

        // Emit `0x88e6` Swap (`0xc42079f9`): MUST trigger BOTH UniV3 AND `V4:0xdd5df92b`!
        let swap_log = RawEthLog {
            address: univ3_0x88e6,
            topics: vec![swap_topic],
            data: Bytes::from(vec![0u8; 64]),
        };
        let matched = enriched.match_block_logs_canonical_l0(&[swap_log], None);
        assert!(matched.direct_public_legs.contains(&v3_leg_id));
        assert!(
            matched.direct_public_legs.contains(&v4_leg_id),
            "0x88e6 Swap (0xc42079f9) MUST trigger V4:0xdd5df92b refresh via [l0-readset]"
        );
    }
}
