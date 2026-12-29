//! Per-family isolated and aggregate declarative `PoolLogScopes` compiler & matcher.
//!
//! 1:1 port of:
//! - `listener/src/searcher/venues/production-pool-log-scopes.ts`
//! - `listener/src/searcher/venues/sql-edge-price-log-scopes.ts`

#![forbid(unsafe_code)]

use std::collections::{BTreeMap, HashMap, HashSet};

use alloy_primitives::{Address, B256};

use crate::ready::canonical::{format_addr_lower, format_b256_lower, parse_eth_address};
use crate::ready::family_defs::{
    DeclarativeEventTopicRefSpec, DeclarativeLogScopeContractSpec, DeclarativeLogScopeRuleSpec,
    FamilyDomain, SelectorFamilyCatalog, SelectorFamilyDef, SelectorTouchedDirectActivitySpec,
};
use crate::touch::abi_event::{event_topic_hash, CompiledEventAbi};

/// Sentinel returned by `PoolLogScopes` for binding-rebind events (`kind: "invalidate-bindings"`).
pub const POOL_LOG_SCOPE_INVALIDATE_BINDINGS: &str = "*invalidate*";

/// Sentinel returned by `read_assets` when all assets in an asset-scoped pool are touched.
pub const POOL_LOG_SCOPE_ALL_ASSETS: &str = "*all*";

/// Raw Ethereum log view passed into `PoolLogScopes` and `TouchMatcher`.
#[derive(Debug, Clone, Copy)]
pub struct LogView<'a> {
    pub address: Address,
    pub topics: &'a [B256],
    pub data: &'a [u8],
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CompiledTopicAction {
    Ignore,
    InvalidateBindings,
    TopicBytes32 { topic_index: usize },
    TopicBytes32Pair { topic_indices: [usize; 2] },
    TopicAddressWord { topic_index: usize },
    TopicAddress { topic_index: usize },
    TopicAddresses {
        topic_indices: Vec<usize>,
        allow_partial: bool,
    },
    DataWordBytes32 { word_index: usize },
    AllAssets,
    Erc20MintBurnAllAssets,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CompiledAnonymousSlice {
    pub data_hex_length: usize,
    pub start_hex: usize,
    pub end_hex: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LogScopeKind {
    PoolIdBytes32,
    PoolIdAddress,
    AssetScoped,
    ConstantRateRail,
    NonPriceExternal,
    ImmutableZeroLogAdapter,
    StatelessRouter,
}

impl LogScopeKind {
    pub fn parse_str(s: &str) -> Result<Self, String> {
        match s {
            "pool-id-bytes32" => Ok(Self::PoolIdBytes32),
            "pool-id-address" => Ok(Self::PoolIdAddress),
            "asset-scoped" => Ok(Self::AssetScoped),
            "constant-rate-rail" => Ok(Self::ConstantRateRail),
            "non-price-external" => Ok(Self::NonPriceExternal),
            "immutable-zero-log-adapter" => Ok(Self::ImmutableZeroLogAdapter),
            "stateless-router" => Ok(Self::StatelessRouter),
            other => Err(format!("unknown DeclarativeLogScopeKind: {other}")),
        }
    }

    /// Returns `true` if this scope kind represents a non-price / peripheral / router /
    /// constant-rate contract rather than a dynamic price-bearing pool contract (`C14.3`).
    #[inline]
    pub fn is_non_price_or_peripheral(self) -> bool {
        matches!(
            self,
            Self::NonPriceExternal
                | Self::StatelessRouter
                | Self::ImmutableZeroLogAdapter
                | Self::ConstantRateRail
        )
    }

    /// Returns `true` if this scope kind represents a price-bearing pool contract (`C14.3`).
    #[inline]
    pub fn is_price_bearing(self) -> bool {
        matches!(
            self,
            Self::PoolIdBytes32 | Self::PoolIdAddress | Self::AssetScoped
        )
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UnknownTopicBehavior {
    FailClosed,
    Ignore,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CompiledContractScope {
    pub address: Address,
    pub scope_kind: LogScopeKind,
    pub id_format: Option<String>,
    pub settlement_balance_only: bool,
    pub unknown_topic_behavior: UnknownTopicBehavior,
    pub ignore_pool_id_calldata_selectors: HashSet<String>,
    pub binding_check_lookup_selector: Option<String>,
    pub topic_rules: HashMap<B256, CompiledTopicAction>,
    pub anonymous_rules: Vec<CompiledAnonymousSlice>,
}

/// Physical event decoder registered by `createSqlEdgePriceLogScopes` (`sql-edge-price-log-scopes.ts`).
#[derive(Debug, Clone)]
enum BasePoolIdReader {
    Vetoed,
    IndexedBytes32 {
        abi: CompiledEventAbi,
        topic_index: usize,
    },
}

impl BasePoolIdReader {
    fn eval(&self, log: LogView<'_>) -> Option<String> {
        match self {
            Self::Vetoed => None,
            Self::IndexedBytes32 { abi, topic_index } => abi
                .decode_indexed_bytes32(log.topics, log.data, *topic_index)
                .map(format_b256_lower),
        }
    }
}

/// Map of `topic0 -> (CompiledEventAbi, canonical full_format)` for manager custody ledger events.
type CustodyLedgerMap = HashMap<B256, (CompiledEventAbi, String)>;

/// Compiled `createSqlEdgePriceLogScopes` base layer (from `managerCustody` & `physicalPoolActivity`).
#[derive(Debug, Clone, Default)]
pub struct BaseSqlEdgePriceLogScopes {
    /// `(owner_address, topic0) -> readers[]`
    readers: HashMap<(Address, B256), Vec<BasePoolIdReader>>,
    /// `owner_address -> Some(topic0 -> CompiledEventAbi)` when all families agree on custody;
    /// `None` when vetoed.
    custody: HashMap<Address, Option<CustodyLedgerMap>>,
}

impl BaseSqlEdgePriceLogScopes {
    /// Exact port of `createSqlEdgePriceLogScopes` (`sql-edge-price-log-scopes.ts:L62`).
    pub fn compile(defs: &[&SelectorFamilyDef]) -> Result<Self, String> {
        let mut index: HashMap<(Address, B256), Vec<BasePoolIdReader>> = HashMap::new();
        let mut custody: HashMap<Address, Option<CustodyLedgerMap>> = HashMap::new();
        let mut physical_consensus: HashMap<Address, Option<String>> = HashMap::new();
        let mut state_only: HashMap<(Address, B256), BasePoolIdReader> = HashMap::new();
        let mut source_physical: HashMap<(Address, B256), BasePoolIdReader> = HashMap::new();

        for def in defs {
            if !matches!(def.domain, FamilyDomain::Swap | FamilyDomain::Protocol) {
                continue;
            }
            let has_source_pool_id = def
                .direct_state
                .as_ref()
                .and_then(|ds| ds.pool_id.as_ref())
                .is_some();
            if !has_source_pool_id {
                continue;
            }
            let Some(mc) = &def.manager_custody else {
                continue;
            };
            let mut owners: Vec<Address> = Vec::new();
            if let Ok(m) = parse_eth_address(&mc.manager) {
                if m != Address::ZERO {
                    owners.push(m);
                }
            }
            for raw_add in &mc.additional_managers {
                if let Ok(a) = parse_eth_address(raw_add) {
                    if a != Address::ZERO {
                        owners.push(a);
                    }
                }
            }
            if owners.is_empty() {
                continue;
            }

            // Build canonical consensus shape for physicalPoolEvents + physicalPoolActivity.
            let mut shape_items: Vec<(String, String, bool)> = Vec::new();
            let mut parsed_phys: Vec<(CompiledEventAbi, usize)> = Vec::new();
            let mut parsed_activity: Vec<(CompiledEventAbi, usize)> = Vec::new();
            for pe in &mc.physical_pool_events {
                let abi = CompiledEventAbi::parse(&pe.signature)?;
                let tidx = abi
                    .indexed_bytes32_topic_index(&pe.indexed_pool_id)
                    .ok_or_else(|| {
                        format!(
                            "physicalPoolEvent missing indexed bytes32 '{}': {}",
                            pe.indexed_pool_id, pe.signature
                        )
                    })?;
                shape_items.push((abi.full_format.clone(), pe.indexed_pool_id.clone(), false));
                parsed_phys.push((abi, tidx));
            }
            for ae in &def.physical_pool_activity {
                let abi = CompiledEventAbi::parse(&ae.signature)?;
                let tidx = abi
                    .indexed_bytes32_topic_index(&ae.indexed_pool_id)
                    .ok_or_else(|| {
                        format!(
                            "physicalPoolActivity missing indexed bytes32 '{}': {}",
                            ae.indexed_pool_id, ae.signature
                        )
                    })?;
                shape_items.push((abi.full_format.clone(), ae.indexed_pool_id.clone(), true));
                parsed_activity.push((abi, tidx));
            }
            shape_items.sort();
            let shape_str = serde_json::to_string(&shape_items)
                .map_err(|e| format!("shape encode error: {e}"))?;

            let mut ledger_codecs: HashMap<B256, (CompiledEventAbi, String)> = HashMap::new();
            for lsig in &mc.ledger_events {
                let abi = CompiledEventAbi::parse(lsig)?;
                let full = abi.full_format.clone();
                ledger_codecs.insert(abi.topic0, (abi, full));
            }

            for owner in owners {
                let prior_shape = physical_consensus.get(&owner);
                let next_shape = match prior_shape {
                    None => Some(shape_str.clone()),
                    Some(Some(prev)) if *prev == shape_str => Some(shape_str.clone()),
                    _ => None,
                };
                physical_consensus.insert(owner, next_shape);

                for (abi, tidx) in parsed_phys.iter().chain(parsed_activity.iter()) {
                    source_physical
                        .entry((owner, abi.topic0))
                        .or_insert_with(|| BasePoolIdReader::IndexedBytes32 {
                            abi: abi.clone(),
                            topic_index: *tidx,
                        });
                }
                for (abi, tidx) in &parsed_activity {
                    state_only
                        .entry((owner, abi.topic0))
                        .or_insert_with(|| BasePoolIdReader::IndexedBytes32 {
                            abi: abi.clone(),
                            topic_index: *tidx,
                        });
                }

                match custody.get(&owner) {
                    None => {
                        custody.insert(owner, Some(ledger_codecs.clone()));
                    }
                    Some(None) => {}
                    Some(Some(prior)) => {
                        let same = prior.len() == ledger_codecs.len()
                            && prior.iter().all(|(t, (_, fmt))| {
                                ledger_codecs.get(t).is_some_and(|(_, f2)| f2 == fmt)
                            });
                        if !same {
                            custody.insert(owner, None);
                        }
                    }
                }
            }
        }

        for ((owner, topic), reader) in state_only {
            let agreed = physical_consensus
                .get(&owner)
                .is_some_and(Option::is_some)
                && custody
                    .get(&owner)
                    .and_then(Option::as_ref)
                    .is_some_and(|m| !m.contains_key(&topic))
                && !index.contains_key(&(owner, topic));
            index.insert(
                (owner, topic),
                vec![if agreed {
                    reader
                } else {
                    BasePoolIdReader::Vetoed
                }],
            );
        }

        for ((owner, topic), reader) in source_physical {
            let agreed = physical_consensus
                .get(&owner)
                .is_some_and(Option::is_some)
                && custody
                    .get(&owner)
                    .and_then(Option::as_ref)
                    .is_some_and(|m| !m.contains_key(&topic));
            index
                .entry((owner, topic))
                .or_default()
                .push(if agreed {
                    reader
                } else {
                    BasePoolIdReader::Vetoed
                });
        }

        Ok(Self {
            readers: index,
            custody,
        })
    }

    pub fn settlement_balance_only(&self, owner: Address) -> bool {
        self.custody.get(&owner).is_some_and(Option::is_some)
    }

    pub fn read_pool_ids(&self, log: LogView<'_>) -> Option<Vec<String>> {
        if log.address == Address::ZERO
            || log.data.len() > 65_536
            || log.topics.is_empty()
            || log.topics.len() > 4
        {
            return None;
        }
        let topic0 = log.topics[0];
        let key = (log.address, topic0);
        let readers = self.readers.get(&key);
        if let Some(Some(ledger_map)) = self.custody.get(&log.address) {
            if let Some((ledger_abi, _)) = ledger_map.get(&topic0) {
                if readers.is_some() {
                    return None;
                }
                return if ledger_abi.validate_canonical_log(log.topics, log.data) {
                    Some(Vec::new())
                } else {
                    None
                };
            }
        }
        let readers = readers?;
        let mut unique: Option<String> = None;
        for r in readers {
            let val = r.eval(log)?;
            match &unique {
                None => unique = Some(val),
                Some(prev) if *prev == val => {}
                Some(_) => return None,
            }
        }
        unique.map(|v| vec![v])
    }
}

/// Complete compiled `PoolLogScopes` evaluator (declarative `touchedScopes` + `BaseSqlEdgePriceLogScopes`).
#[derive(Debug, Clone, Default)]
pub struct CompiledPoolLogScopes {
    pub contracts_by_addr: HashMap<Address, CompiledContractScope>,
    pub asset_event_rules_by_topic: HashMap<B256, CompiledTopicAction>,
    pub rate_conserving_vault_topics: HashSet<B256>,
    pub p2p_share_transfer_topics: HashSet<B256>,
    pub known_scoped_singletons: HashSet<Address>,
    pub known_asset_scoped_pools: HashSet<Address>,
    pub pair_scoped_singletons: HashSet<Address>,
    pub stateless_routers: HashSet<Address>,
    pub base: BaseSqlEdgePriceLogScopes,
}

impl CompiledPoolLogScopes {
    /// Removes misclassified `LogScopeKind::NonPriceExternal` contract-scope overrides (and their
    /// `"ignore"` topic rules) for contracts that are themselves active non-singleton priced swap
    /// pools (`priced_pool_addresses`), while preserving `ConstantRateRail`, `StatelessRouter`,
    /// `ImmutableZeroLogAdapter`, and genuine non-pool `NonPriceExternal` peripherals (`C14.3`
    /// R2-P0-1).
    pub fn strip_non_price_external_for_priced_pools(
        &mut self,
        priced_pool_addresses: &HashSet<Address>,
    ) -> usize {
        let mut stripped = 0usize;
        for &addr in priced_pool_addresses {
            if self
                .contracts_by_addr
                .get(&addr)
                .is_some_and(|c| c.scope_kind == LogScopeKind::NonPriceExternal)
            {
                self.contracts_by_addr.remove(&addr);
                stripped = stripped.saturating_add(1);
            }
        }
        stripped
    }

    /// Returns a cloned [`CompiledPoolLogScopes`] with misclassified `NonPriceExternal` overrides
    /// stripped for any address in `priced_pool_addresses` (`C14.3` R2-P0-1).
    pub fn without_non_price_external_for_priced_pools(
        &self,
        priced_pool_addresses: &HashSet<Address>,
    ) -> Self {
        let mut cloned = self.clone();
        cloned.strip_non_price_external_for_priced_pools(priced_pool_addresses);
        cloned
    }

    pub fn settlement_balance_only(&self, owner: Address) -> bool {
        if self
            .contracts_by_addr
            .get(&owner)
            .is_some_and(|c| c.settlement_balance_only)
        {
            return true;
        }
        self.base.settlement_balance_only(owner)
    }

    /// Evaluates pool IDs touched by `log` (`PoolLogScopes` main call in `production-pool-log-scopes.ts:L478`).
    /// Returns:
    /// - `None`: unknown event (fail-closed / unscoped manager fallback)
    /// - `Some(vec![])`: positively identified non-price event
    /// - `Some(vec![POOL_LOG_SCOPE_INVALIDATE_BINDINGS])`: binding rebind invalidation
    /// - `Some(ids)`: specific logical pool IDs touched
    pub fn read_pool_ids(&self, log: LogView<'_>) -> Option<Vec<String>> {
        let Some(compiled) = self.contracts_by_addr.get(&log.address) else {
            return self.base.read_pool_ids(log);
        };
        if compiled.scope_kind == LogScopeKind::AssetScoped {
            return self.base.read_pool_ids(log);
        }
        if log.topics.is_empty() {
            let hex_len = 2 + log.data.len() * 2;
            for anon in &compiled.anonymous_rules {
                if hex_len == anon.data_hex_length {
                    if let Some(word) = slice_hex_word_from_bytes(log.data, anon.start_hex, anon.end_hex) {
                        return Some(vec![word]);
                    }
                }
            }
            return self.base.read_pool_ids(log);
        }
        let t0 = log.topics[0];
        if let Some(action) = compiled.topic_rules.get(&t0) {
            return eval_pool_id_action(action, log);
        }
        if let Some(base_res) = self.base.read_pool_ids(log) {
            return Some(base_res);
        }
        if compiled.unknown_topic_behavior == UnknownTopicBehavior::Ignore {
            return Some(Vec::new());
        }
        None
    }

    /// Evaluates asset addresses touched by `log` on an asset-scoped pool
    /// (`PoolLogScopes.readAssets` in `production-pool-log-scopes.ts:L506`).
    pub fn read_assets(&self, log: LogView<'_>) -> Option<Vec<String>> {
        if log.topics.is_empty() || log.topics.len() > 4 {
            return None;
        }
        let t0 = log.topics[0];
        if let Some(compiled) = self.contracts_by_addr.get(&log.address) {
            if compiled.scope_kind == LogScopeKind::AssetScoped && !compiled.topic_rules.is_empty() {
                let action = compiled.topic_rules.get(&t0)?;
                return eval_asset_action(action, log);
            }
        }
        let action = self.asset_event_rules_by_topic.get(&t0)?;
        eval_asset_action(action, log)
    }
}

/// Isolated per-selector compiled touch scope (`CompiledFamilyTouchedScope`).
#[derive(Debug, Clone)]
pub struct CompiledFamilyTouchedScope {
    pub selector: String,
    pub direct_activity: Option<SelectorTouchedDirectActivitySpec>,
    pub scopes: CompiledPoolLogScopes,
}

/// Complete compiled production touch scopes (both per-selector isolated AND aggregate).
#[derive(Debug, Clone)]
pub struct ProductionTouchedScopes {
    pub by_selector: BTreeMap<String, CompiledFamilyTouchedScope>,
    pub aggregate: CompiledPoolLogScopes,
}

impl ProductionTouchedScopes {
    /// Compiles all per-selector isolated scopes AND the aggregate production scope
    /// identically to `ensureProductionCaches()` (`production-pool-log-scopes.ts:L649`).
    pub fn compile(catalog: &SelectorFamilyCatalog) -> Result<Self, String> {
        let defs: Vec<&SelectorFamilyDef> = catalog
            .by_selector
            .values()
            .filter(|d| {
                matches!(
                    d.domain,
                    FamilyDomain::Swap
                        | FamilyDomain::Protocol
                        | FamilyDomain::Claim
                        | FamilyDomain::Credit
                )
            })
            .collect();

        let mut by_selector = BTreeMap::new();
        let mut agg_contracts: HashMap<Address, CompiledContractScope> = HashMap::new();
        let mut agg_asset_rules: HashMap<B256, CompiledTopicAction> = HashMap::new();
        let mut agg_rate_topics: HashSet<B256> = HashSet::new();
        let mut agg_p2p_topics: HashSet<B256> = HashSet::new();
        let mut agg_stateless: HashSet<Address> = HashSet::new();

        for def in &defs {
            let fam_scope = compile_family_touched_scope(def)?;
            by_selector.insert(def.selector.clone(), fam_scope);

            if let Some(ts) = &def.touched_scopes {
                merge_family_into_aggregate(
                    &def.selector,
                    ts,
                    &def.oracle_touch_stateless_routers,
                    &mut agg_contracts,
                    &mut agg_asset_rules,
                    &mut agg_rate_topics,
                    &mut agg_p2p_topics,
                    &mut agg_stateless,
                )?;
            } else {
                for r in &def.oracle_touch_stateless_routers {
                    if let Ok(a) = parse_eth_address(r) {
                        agg_stateless.insert(a);
                    }
                }
            }
        }

        let agg_base = BaseSqlEdgePriceLogScopes::compile(&defs)?;
        let aggregate = finalize_pool_log_scopes(
            agg_contracts,
            agg_asset_rules,
            agg_rate_topics,
            agg_p2p_topics,
            agg_stateless,
            agg_base,
        );

        Ok(Self {
            by_selector,
            aggregate,
        })
    }

    pub fn for_selector(&self, selector: &str) -> Option<&CompiledFamilyTouchedScope> {
        self.by_selector.get(&selector.to_ascii_lowercase())
    }
}

fn compile_family_touched_scope(def: &SelectorFamilyDef) -> Result<CompiledFamilyTouchedScope, String> {
    let mut contracts: HashMap<Address, CompiledContractScope> = HashMap::new();
    let mut asset_rules: HashMap<B256, CompiledTopicAction> = HashMap::new();
    let mut rate_topics: HashSet<B256> = HashSet::new();
    let mut p2p_topics: HashSet<B256> = HashSet::new();
    let mut stateless: HashSet<Address> = HashSet::new();

    if let Some(ts) = &def.touched_scopes {
        for raw_c in &ts.log_scopes {
            let compiled = compile_single_contract(raw_c)?;
            if contracts.insert(compiled.address, compiled).is_some() {
                return Err(format!(
                    "duplicate declarative log-scope contract inside selector {}",
                    def.selector
                ));
            }
        }
        for rule in &ts.asset_event_rules {
            if rule.kind == "anonymous-hex-slice" {
                continue;
            }
            let Some(action) = compile_rule_action(rule)? else {
                continue;
            };
            for topic in expand_rule_topics(&rule.events, &rule.topics)? {
                if let Some(prior) = asset_rules.get(&topic) {
                    if prior != &action {
                        return Err(format!(
                            "conflicting assetEventRules for selector {} topic {topic:#x}",
                            def.selector
                        ));
                    }
                }
                asset_rules.insert(topic, action.clone());
            }
        }
        for r in &ts.stateless_routers {
            stateless.insert(parse_eth_address(r)?);
        }
        if let Some(ecf) = &ts.external_call_filters {
            expand_event_ref_set(&ecf.rate_conserving_vault_events, &mut rate_topics)?;
            expand_event_ref_set(&ecf.p2p_share_transfer_events, &mut p2p_topics)?;
        }
    }
    for r in &def.oracle_touch_stateless_routers {
        stateless.insert(parse_eth_address(r)?);
    }

    let base = if matches!(def.domain, FamilyDomain::Swap | FamilyDomain::Protocol) {
        BaseSqlEdgePriceLogScopes::compile(&[def])?
    } else {
        BaseSqlEdgePriceLogScopes::default()
    };

    let scopes = finalize_pool_log_scopes(
        contracts,
        asset_rules,
        rate_topics,
        p2p_topics,
        stateless,
        base,
    );

    Ok(CompiledFamilyTouchedScope {
        selector: def.selector.clone(),
        direct_activity: def
            .touched_scopes
            .as_ref()
            .and_then(|ts| ts.direct_activity.clone()),
        scopes,
    })
}

#[allow(clippy::too_many_arguments)]
fn merge_family_into_aggregate(
    selector: &str,
    ts: &crate::ready::family_defs::SelectorTouchedScopesSpec,
    oracle_stateless: &[String],
    contracts: &mut HashMap<Address, CompiledContractScope>,
    asset_rules: &mut HashMap<B256, CompiledTopicAction>,
    rate_topics: &mut HashSet<B256>,
    p2p_topics: &mut HashSet<B256>,
    stateless: &mut HashSet<Address>,
) -> Result<(), String> {
    let mut seen_in_source = HashSet::new();
    for raw_c in &ts.log_scopes {
        let compiled = compile_single_contract(raw_c)?;
        if !seen_in_source.insert(compiled.address) {
            return Err(format!(
                "duplicate declarative log-scope contract {} inside {selector}",
                format_addr_lower(compiled.address)
            ));
        }
        if let Some(existing) = contracts.get_mut(&compiled.address) {
            merge_contract_into(existing, compiled);
        } else {
            contracts.insert(compiled.address, compiled);
        }
    }
    for rule in &ts.asset_event_rules {
        if rule.kind == "anonymous-hex-slice" {
            continue;
        }
        let Some(action) = compile_rule_action(rule)? else {
            continue;
        };
        for topic in expand_rule_topics(&rule.events, &rule.topics)? {
            // In aggregate mode, `allowOverride = true` keeps the first action if conflicting.
            asset_rules.entry(topic).or_insert_with(|| action.clone());
        }
    }
    for r in ts.stateless_routers.iter().chain(oracle_stateless.iter()) {
        stateless.insert(parse_eth_address(r)?);
    }
    if let Some(ecf) = &ts.external_call_filters {
        expand_event_ref_set(&ecf.rate_conserving_vault_events, rate_topics)?;
        expand_event_ref_set(&ecf.p2p_share_transfer_events, p2p_topics)?;
    }
    Ok(())
}

fn merge_contract_into(existing: &mut CompiledContractScope, incoming: CompiledContractScope) {
    // C14.3 R2-P0-1: A `non-price-external` / peripheral declaration from one selector family MUST
    // NEVER overwrite or suppress a real price-bearing contract scope (or inject `"ignore"` rules
    // that mask a price-bearing topic action!) from another selector family, regardless of merge
    // order.
    if existing.scope_kind.is_non_price_or_peripheral() && incoming.scope_kind.is_price_bearing() {
        let prev_non_ignore: HashMap<B256, CompiledTopicAction> = existing
            .topic_rules
            .drain()
            .filter(|(_, act)| *act != CompiledTopicAction::Ignore)
            .collect();
        existing.topic_rules = incoming.topic_rules;
        for (t, act) in prev_non_ignore {
            existing.topic_rules.entry(t).or_insert(act);
        }
        existing.scope_kind = incoming.scope_kind;
        existing.unknown_topic_behavior = incoming.unknown_topic_behavior;
    } else if existing.scope_kind.is_price_bearing()
        && incoming.scope_kind.is_non_price_or_peripheral()
    {
        for (t, act) in incoming.topic_rules {
            if act == CompiledTopicAction::Ignore {
                continue;
            }
            match existing.topic_rules.get_mut(&t) {
                Some(prior) => {
                    if *prior == CompiledTopicAction::Ignore {
                        *prior = act;
                    }
                }
                None => {
                    existing.topic_rules.insert(t, act);
                }
            }
        }
    } else {
        for (t, act) in incoming.topic_rules {
            match existing.topic_rules.get_mut(&t) {
                Some(prior) => {
                    if *prior == CompiledTopicAction::Ignore && act != CompiledTopicAction::Ignore {
                        *prior = act;
                    }
                }
                None => {
                    existing.topic_rules.insert(t, act);
                }
            }
        }
        if existing.unknown_topic_behavior == UnknownTopicBehavior::FailClosed
            || incoming.unknown_topic_behavior == UnknownTopicBehavior::FailClosed
        {
            existing.unknown_topic_behavior = UnknownTopicBehavior::FailClosed;
        }
    }
    for anon in incoming.anonymous_rules {
        if !existing.anonymous_rules.contains(&anon) {
            existing.anonymous_rules.push(anon);
        }
    }
    for sel in incoming.ignore_pool_id_calldata_selectors {
        existing.ignore_pool_id_calldata_selectors.insert(sel);
    }
    if existing.id_format.is_none() {
        existing.id_format = incoming.id_format;
    }
    existing.settlement_balance_only =
        existing.settlement_balance_only || incoming.settlement_balance_only;
    if existing.binding_check_lookup_selector.is_none() {
        existing.binding_check_lookup_selector = incoming.binding_check_lookup_selector;
    }
}

fn finalize_pool_log_scopes(
    contracts_by_addr: HashMap<Address, CompiledContractScope>,
    asset_event_rules_by_topic: HashMap<B256, CompiledTopicAction>,
    rate_conserving_vault_topics: HashSet<B256>,
    p2p_share_transfer_topics: HashSet<B256>,
    mut stateless_routers: HashSet<Address>,
    base: BaseSqlEdgePriceLogScopes,
) -> CompiledPoolLogScopes {
    let mut known_scoped_singletons = HashSet::new();
    let mut known_asset_scoped_pools = HashSet::new();
    let mut pair_scoped_singletons = HashSet::new();

    for (&addr, c) in &contracts_by_addr {
        if matches!(
            c.scope_kind,
            LogScopeKind::PoolIdBytes32 | LogScopeKind::PoolIdAddress
        ) {
            known_scoped_singletons.insert(addr);
        }
        if c.scope_kind == LogScopeKind::AssetScoped {
            known_asset_scoped_pools.insert(addr);
        }
        if c.topic_rules
            .values()
            .any(|a| matches!(a, CompiledTopicAction::TopicBytes32Pair { .. }))
        {
            pair_scoped_singletons.insert(addr);
        }
        if c.scope_kind == LogScopeKind::StatelessRouter {
            stateless_routers.insert(addr);
        }
    }

    CompiledPoolLogScopes {
        contracts_by_addr,
        asset_event_rules_by_topic,
        rate_conserving_vault_topics,
        p2p_share_transfer_topics,
        known_scoped_singletons,
        known_asset_scoped_pools,
        pair_scoped_singletons,
        stateless_routers,
        base,
    }
}

fn compile_single_contract(
    raw: &DeclarativeLogScopeContractSpec,
) -> Result<CompiledContractScope, String> {
    let address = parse_eth_address(&raw.address)?;
    let scope_kind = LogScopeKind::parse_str(&raw.scope_kind)?;
    let mut topic_rules: HashMap<B256, CompiledTopicAction> = HashMap::new();
    let mut anonymous_rules: Vec<CompiledAnonymousSlice> = Vec::new();

    for rule in &raw.rules {
        if rule.kind == "anonymous-hex-slice" {
            let data_hex_length = rule
                .data_hex_length
                .ok_or_else(|| "anonymous-hex-slice missing dataHexLength".to_string())?;
            let start_hex = rule
                .start_hex
                .ok_or_else(|| "anonymous-hex-slice missing startHex".to_string())?;
            let end_hex = rule
                .end_hex
                .ok_or_else(|| "anonymous-hex-slice missing endHex".to_string())?;
            anonymous_rules.push(CompiledAnonymousSlice {
                data_hex_length,
                start_hex,
                end_hex,
            });
            continue;
        }
        let Some(action) = compile_rule_action(rule)? else {
            continue;
        };
        for topic in expand_rule_topics(&rule.events, &rule.topics)? {
            if let Some(prior) = topic_rules.get(&topic) {
                if prior != &action {
                    return Err(format!(
                        "conflicting declarative log-scope rule for {} topic {topic:#x}",
                        format_addr_lower(address)
                    ));
                }
            }
            topic_rules.insert(topic, action.clone());
        }
    }

    let unknown_topic_behavior = match raw.unknown_topic_behavior.as_deref() {
        Some("ignore") => UnknownTopicBehavior::Ignore,
        Some("fail-closed") => UnknownTopicBehavior::FailClosed,
        None => {
            if scope_kind == LogScopeKind::StatelessRouter {
                UnknownTopicBehavior::Ignore
            } else {
                UnknownTopicBehavior::FailClosed
            }
        }
        Some(other) => return Err(format!("invalid unknownTopicBehavior: {other}")),
    };

    let ignore_pool_id_calldata_selectors: HashSet<String> = raw
        .ignore_pool_id_calldata_selectors
        .iter()
        .map(|s| s.to_ascii_lowercase())
        .collect();
    let binding_check_lookup_selector = raw
        .binding_check
        .as_ref()
        .map(|b| b.lookup_selector.to_ascii_lowercase());

    Ok(CompiledContractScope {
        address,
        scope_kind,
        id_format: raw.id_format.clone(),
        settlement_balance_only: raw.settlement_balance_only == Some(true),
        unknown_topic_behavior,
        ignore_pool_id_calldata_selectors,
        binding_check_lookup_selector,
        topic_rules,
        anonymous_rules,
    })
}

fn compile_rule_action(
    rule: &DeclarativeLogScopeRuleSpec,
) -> Result<Option<CompiledTopicAction>, String> {
    let act = match rule.kind.as_str() {
        "ignore" => CompiledTopicAction::Ignore,
        "invalidate-bindings" => CompiledTopicAction::InvalidateBindings,
        "topic-bytes32" => CompiledTopicAction::TopicBytes32 {
            topic_index: rule
                .topic_index
                .ok_or_else(|| "topic-bytes32 missing topicIndex".to_string())?,
        },
        "topic-bytes32-pair" => {
            let indices = rule
                .topic_indices
                .as_ref()
                .filter(|v| v.len() == 2)
                .ok_or_else(|| "topic-bytes32-pair requires 2 topicIndices".to_string())?;
            CompiledTopicAction::TopicBytes32Pair {
                topic_indices: [indices[0], indices[1]],
            }
        }
        "topic-address-word" => CompiledTopicAction::TopicAddressWord {
            topic_index: rule
                .topic_index
                .ok_or_else(|| "topic-address-word missing topicIndex".to_string())?,
        },
        "topic-address" => CompiledTopicAction::TopicAddress {
            topic_index: rule
                .topic_index
                .ok_or_else(|| "topic-address missing topicIndex".to_string())?,
        },
        "topic-addresses" => CompiledTopicAction::TopicAddresses {
            topic_indices: rule
                .topic_indices
                .clone()
                .ok_or_else(|| "topic-addresses missing topicIndices".to_string())?,
            allow_partial: rule.allow_partial == Some(true),
        },
        "data-word-bytes32" => CompiledTopicAction::DataWordBytes32 {
            word_index: rule
                .word_index
                .ok_or_else(|| "data-word-bytes32 missing wordIndex".to_string())?,
        },
        "all-assets" => CompiledTopicAction::AllAssets,
        "erc20-mint-burn-all-assets" => CompiledTopicAction::Erc20MintBurnAllAssets,
        "anonymous-hex-slice" => return Ok(None),
        other => return Err(format!("unknown declarative log-scope rule kind: {other}")),
    };
    Ok(Some(act))
}

fn expand_rule_topics(events: &[String], topics: &[String]) -> Result<Vec<B256>, String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for sig in events {
        let h = event_topic_hash(sig)?;
        if seen.insert(h) {
            out.push(h);
        }
    }
    for t in topics {
        let h = t
            .parse::<B256>()
            .map_err(|e| format!("invalid topic0 hex '{t}': {e}"))?;
        if seen.insert(h) {
            out.push(h);
        }
    }
    Ok(out)
}

fn expand_event_ref_set(
    refs: &[DeclarativeEventTopicRefSpec],
    out: &mut HashSet<B256>,
) -> Result<(), String> {
    for r in refs {
        for t in expand_rule_topics(&r.events, &r.topics)? {
            out.insert(t);
        }
    }
    Ok(())
}

#[inline]
fn is_padded_address_word(word: B256) -> bool {
    word.as_slice()[..12].iter().all(|&b| b == 0)
}

#[inline]
fn topic_non_zero_address(word: Option<&B256>) -> Option<Address> {
    let w = *word?;
    if !is_padded_address_word(w) {
        return None;
    }
    let addr = Address::from_slice(&w.as_slice()[12..32]);
    if addr == Address::ZERO {
        None
    } else {
        Some(addr)
    }
}

fn eval_pool_id_action(action: &CompiledTopicAction, log: LogView<'_>) -> Option<Vec<String>> {
    match action {
        CompiledTopicAction::Ignore => Some(Vec::new()),
        CompiledTopicAction::InvalidateBindings => {
            Some(vec![POOL_LOG_SCOPE_INVALIDATE_BINDINGS.to_string()])
        }
        CompiledTopicAction::TopicBytes32 { topic_index } => {
            let w = log.topics.get(*topic_index)?;
            Some(vec![format_b256_lower(*w)])
        }
        CompiledTopicAction::TopicBytes32Pair { topic_indices } => {
            let w1 = log.topics.get(topic_indices[0])?;
            let w2 = log.topics.get(topic_indices[1])?;
            if w1 == w2 {
                Some(vec![format_b256_lower(*w1)])
            } else {
                Some(vec![format_b256_lower(*w1), format_b256_lower(*w2)])
            }
        }
        CompiledTopicAction::TopicAddressWord { topic_index } => {
            let w = log.topics.get(*topic_index)?;
            if is_padded_address_word(*w) {
                Some(vec![format_b256_lower(*w)])
            } else {
                None
            }
        }
        CompiledTopicAction::DataWordBytes32 { word_index } => {
            let start = word_index.checked_mul(32)?;
            let end = start.checked_add(32)?;
            let slice = log.data.get(start..end)?;
            let word = B256::from_slice(slice);
            Some(vec![format_b256_lower(word)])
        }
        _ => None,
    }
}

fn eval_asset_action(action: &CompiledTopicAction, log: LogView<'_>) -> Option<Vec<String>> {
    match action {
        CompiledTopicAction::Ignore => Some(Vec::new()),
        CompiledTopicAction::InvalidateBindings => {
            Some(vec![POOL_LOG_SCOPE_INVALIDATE_BINDINGS.to_string()])
        }
        CompiledTopicAction::TopicAddress { topic_index } => {
            let a = topic_non_zero_address(log.topics.get(*topic_index))?;
            Some(vec![format_addr_lower(a)])
        }
        CompiledTopicAction::TopicAddresses {
            topic_indices,
            allow_partial,
        } => {
            let mut out: Vec<String> = Vec::new();
            for &idx in topic_indices {
                match topic_non_zero_address(log.topics.get(idx)) {
                    Some(a) => {
                        let s = format_addr_lower(a);
                        if !out.contains(&s) {
                            out.push(s);
                        }
                    }
                    None => {
                        if !*allow_partial {
                            return None;
                        }
                    }
                }
            }
            if out.is_empty() {
                None
            } else {
                Some(out)
            }
        }
        CompiledTopicAction::AllAssets => Some(vec![POOL_LOG_SCOPE_ALL_ASSETS.to_string()]),
        CompiledTopicAction::Erc20MintBurnAllAssets => {
            if log.topics.len() != 3 {
                return None;
            }
            if log.topics[1] == B256::ZERO || log.topics[2] == B256::ZERO {
                Some(vec![POOL_LOG_SCOPE_ALL_ASSETS.to_string()])
            } else {
                Some(Vec::new())
            }
        }
        _ => None,
    }
}

/// Extracts a 64-hex-char `0x`-prefixed bytes32 word from `data` corresponding to TS
/// `log.data.slice(startHex, endHex)` (where `log.data` has leading `"0x"`).
fn slice_hex_word_from_bytes(data: &[u8], start_hex: usize, end_hex: usize) -> Option<String> {
    if start_hex < 2 || end_hex <= start_hex || end_hex - start_hex != 64 {
        return None;
    }
    let hex_start = start_hex - 2;
    let hex_end = end_hex - 2;
    if hex_end > data.len() * 2 {
        return None;
    }
    if hex_start.is_multiple_of(2) {
        let byte_start = hex_start / 2;
        let slice = data.get(byte_start..byte_start + 32)?;
        return Some(format!("0x{}", hex::encode(slice)));
    }
    // General fallback for odd nibble offsets.
    let full = hex::encode(data);
    Some(format!("0x{}", &full[hex_start..hex_end]))
}

#[cfg(test)]
mod c14_3_log_scope_tests {
    use super::*;
    use alloy_primitives::{address, b256};

    #[test]
    fn c14_3_non_price_external_never_masks_priced_scope_in_either_merge_order() {
        let pool_addr = address!("88e6a0c2ddd26feeb64f039a2c41296fcb3f5640");
        let swap_topic =
            b256!("c42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67");
        let extra_topic =
            b256!("70935338e69775456a85ddef226c395fb668b63fa0115f5f20610b388e6ca9c0");
        let pool_id_word = B256::repeat_byte(0x42);

        let mk_non_price = || CompiledContractScope {
            address: pool_addr,
            scope_kind: LogScopeKind::NonPriceExternal,
            id_format: None,
            settlement_balance_only: false,
            unknown_topic_behavior: UnknownTopicBehavior::Ignore,
            ignore_pool_id_calldata_selectors: HashSet::new(),
            binding_check_lookup_selector: None,
            topic_rules: HashMap::from([
                (swap_topic, CompiledTopicAction::Ignore),
                (extra_topic, CompiledTopicAction::Ignore),
            ]),
            anonymous_rules: Vec::new(),
        };
        let mk_priced = || CompiledContractScope {
            address: pool_addr,
            scope_kind: LogScopeKind::PoolIdBytes32,
            id_format: Some("keccak-bytes32".to_string()),
            settlement_balance_only: false,
            unknown_topic_behavior: UnknownTopicBehavior::FailClosed,
            ignore_pool_id_calldata_selectors: HashSet::new(),
            binding_check_lookup_selector: None,
            topic_rules: HashMap::from([(
                swap_topic,
                CompiledTopicAction::TopicBytes32 { topic_index: 1 },
            )]),
            anonymous_rules: Vec::new(),
        };

        // Order A: `non-price-external` appears first (e.g. selector `0x48c89491`), then price-bearing!
        let mut merged_a = mk_non_price();
        merge_contract_into(&mut merged_a, mk_priced());
        assert_eq!(merged_a.scope_kind, LogScopeKind::PoolIdBytes32);
        assert_eq!(
            merged_a.topic_rules.get(&swap_topic),
            Some(&CompiledTopicAction::TopicBytes32 { topic_index: 1 }),
            "price-bearing Swap rule MUST override prior NonPriceExternal Ignore"
        );
        assert!(
            !merged_a.topic_rules.contains_key(&extra_topic),
            "stale NonPriceExternal Ignore rules must not linger on promoted price-bearing contract"
        );
        assert_eq!(
            merged_a.unknown_topic_behavior,
            UnknownTopicBehavior::FailClosed
        );

        // Order B: price-bearing appears first, then `non-price-external`!
        let mut merged_b = mk_priced();
        merge_contract_into(&mut merged_b, mk_non_price());
        assert_eq!(merged_b.scope_kind, LogScopeKind::PoolIdBytes32);
        assert_eq!(
            merged_b.topic_rules.get(&swap_topic),
            Some(&CompiledTopicAction::TopicBytes32 { topic_index: 1 })
        );
        assert!(
            !merged_b.topic_rules.contains_key(&extra_topic),
            "incoming NonPriceExternal Ignore MUST NOT be injected into price-bearing contract"
        );

        // Verify `CompiledPoolLogScopes::read_pool_ids` decodes the Swap event (never ignored!).
        let scopes = finalize_pool_log_scopes(
            HashMap::from([(pool_addr, merged_a)]),
            HashMap::new(),
            HashSet::new(),
            HashSet::new(),
            HashSet::new(),
            BaseSqlEdgePriceLogScopes::default(),
        );
        let swap_log = LogView {
            address: pool_addr,
            topics: &[swap_topic, pool_id_word],
            data: &[],
        };
        assert_eq!(
            scopes.read_pool_ids(swap_log),
            Some(vec![format_b256_lower(pool_id_word)])
        );
    }

    #[test]
    fn c14_3_strip_non_price_external_for_priced_pools_preserves_rails_and_true_peripherals() {
        let univ3_0x88e6 = address!("88e6a0c2ddd26feeb64f039a2c41296fcb3f5640");
        let true_non_price = address!("35d1b3f3d7966a1dfe207aa4514c12a259a0492b");
        let constant_rail = address!("3225737a9bbb6473cb4a45b7244aca2befdb276a");
        let swap_topic =
            b256!("c42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67");

        let mk_scope = |addr: Address, kind: LogScopeKind| CompiledContractScope {
            address: addr,
            scope_kind: kind,
            id_format: None,
            settlement_balance_only: false,
            unknown_topic_behavior: UnknownTopicBehavior::FailClosed,
            ignore_pool_id_calldata_selectors: HashSet::new(),
            binding_check_lookup_selector: None,
            topic_rules: HashMap::from([(swap_topic, CompiledTopicAction::Ignore)]),
            anonymous_rules: Vec::new(),
        };

        let mut scopes = finalize_pool_log_scopes(
            HashMap::from([
                (
                    univ3_0x88e6,
                    mk_scope(univ3_0x88e6, LogScopeKind::NonPriceExternal),
                ),
                (
                    true_non_price,
                    mk_scope(true_non_price, LogScopeKind::NonPriceExternal),
                ),
                (
                    constant_rail,
                    mk_scope(constant_rail, LogScopeKind::ConstantRateRail),
                ),
            ]),
            HashMap::new(),
            HashSet::new(),
            HashSet::new(),
            HashSet::new(),
            BaseSqlEdgePriceLogScopes::default(),
        );

        // Before stripping, `0x88e6` Swap is erroneously ignored (`Some(vec![])`).
        assert_eq!(
            scopes.read_pool_ids(LogView {
                address: univ3_0x88e6,
                topics: &[swap_topic],
                data: &[],
            }),
            Some(Vec::new())
        );

        let priced_pools = HashSet::from([univ3_0x88e6, constant_rail]);
        let stripped = scopes.strip_non_price_external_for_priced_pools(&priced_pools);
        assert_eq!(stripped, 1);

        // `0x88e6` is stripped -> `read_pool_ids` returns `None` (no Ignore override!).
        assert!(!scopes.contracts_by_addr.contains_key(&univ3_0x88e6));
        assert_eq!(
            scopes.read_pool_ids(LogView {
                address: univ3_0x88e6,
                topics: &[swap_topic],
                data: &[],
            }),
            None
        );
        // True non-pool `NonPriceExternal` and `ConstantRateRail` remain intact!
        assert_eq!(
            scopes
                .contracts_by_addr
                .get(&true_non_price)
                .map(|c| c.scope_kind),
            Some(LogScopeKind::NonPriceExternal)
        );
        assert_eq!(
            scopes
                .contracts_by_addr
                .get(&constant_rail)
                .map(|c| c.scope_kind),
            Some(LogScopeKind::ConstantRateRail)
        );
    }
}
