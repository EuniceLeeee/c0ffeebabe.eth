//! Zero-JSON strongly-typed core for `call-tree-pool-folding.ts` and
//! `selector-family-call-folding.ts`.

#![forbid(unsafe_code)]

use indexmap::{IndexMap, IndexSet};
use num_bigint::BigInt;

pub const WETH_ADDRESS: &str = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
pub const ZERO_ADDRESS: &str = "0x0000000000000000000000000000000000000000";
pub const NATIVE_ETH_SENTINEL: &str = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
const ERC20_TRANSFER_FROM_SELECTOR: &str = "0x23b872dd";
const DUST_WEI: i64 = 10;

const COMMON_TOKEN_NOISE_ADDRESSES: [&str; 5] = [
    WETH_ADDRESS,
    "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
    "0xdac17f958d2ee523a2206206994597c13d831ec7",
    "0x6b175474e89094c44da98b954eedeac495271d0f",
    "0x2260fac5e5542a773aa44fbcfedf7c193bc2c599",
];

const SKIPPED_UTILITY_SELECTORS: [&str; 10] = [
    "0xa9059cbb",
    "0x23b872dd",
    "0x095ea7b3",
    "0x70a08231",
    "0xdd62ed3e",
    "0x18160ddd",
    "0x313ce567",
    "0xd0e30db0",
    "0x2e1a7d4d",
    "0xd505accf",
];

const ADAPTED_LIVE_SELECTOR_STATUSES: [&str; 4] = [
    "LIVE_ACTIVE",
    "LIVE_ACTIVE_ZERO_EDGES",
    "ENABLED_NOT_IN_ACCEPTANCE",
    "CREDIT_LIVE",
];

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct FamilyCallFoldingPolicy {
    pub wrapper_targets: IndexSet<String>,
    pub stateless_routers: IndexSet<String>,
    pub internal_sub_selectors_by_family: IndexMap<String, IndexSet<String>>,
    pub all_internal_sub_selectors: IndexSet<String>,
    pub wrapper_targets_by_address: IndexMap<String, IndexSet<String>>,
}

impl FamilyCallFoldingPolicy {
    pub fn is_declared_wrapper_or_stateless_router(&self, addr_lower: &str) -> bool {
        self.wrapper_targets.contains(addr_lower) || self.stateless_routers.contains(addr_lower)
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct CallTraceFrame {
    pub call_type: Option<String>,
    pub from: Option<String>,
    pub to: Option<String>,
    pub value: Option<String>,
    pub input: Option<String>,
    pub error: Option<String>,
    pub calls: Vec<CallTraceFrame>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CatalogPoolStatusEntry {
    pub address: Option<String>,
    pub quarantined: bool,
    pub selectors: Vec<String>,
    pub protocol: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WinnerPoolStatus {
    Active,
    Quarantined,
    Uncovered,
}

impl WinnerPoolStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Active => "active",
            Self::Quarantined => "quarantined",
            Self::Uncovered => "uncovered",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FoldedWrapperEntry {
    pub address: String,
    pub tag: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WinnerPoolClassification {
    pub address: String,
    pub status: WinnerPoolStatus,
    pub catalog_selectors: Vec<String>,
    pub call_selectors: Vec<String>,
    pub protocol: Option<String>,
    pub folded_children: Vec<String>,
    pub folded_wrappers: Vec<FoldedWrapperEntry>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OnChainDirectionalSwapLeg {
    pub pool_address: String,
    pub selector: Option<String>,
    pub token_in: String,
    pub token_out: String,
}

#[derive(Debug, Clone, Default)]
pub struct ResolveCallTreeFoldingInput {
    pub call_trace: Option<CallTraceFrame>,
    pub known_catalog_addresses: IndexSet<String>,
    pub catalog_pool_status: IndexMap<String, CatalogPoolStatusEntry>,
    pub folding_policy: Option<FamilyCallFoldingPolicy>,
    pub actors: IndexSet<String>,
    pub fallback_pool_addresses: Vec<String>,
    pub static_sub_vault_to_pool: IndexMap<String, String>,
    pub net_asset_delta_by_addr: Option<IndexMap<String, IndexMap<String, BigInt>>>,
    pub token_addresses: IndexSet<String>,
    pub block_miner: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct TransactionCallTreeFolding {
    pub folded_to_canonical: IndexMap<String, String>,
    pub children_by_canonical: IndexMap<String, IndexSet<String>>,
    pub pass_through_routers: IndexSet<String>,
}

impl TransactionCallTreeFolding {
    pub fn fold_address<'a>(&'a self, addr: &'a str) -> &'a str {
        let low = addr.to_ascii_lowercase();
        self.folded_to_canonical
            .get(&low)
            .map(String::as_str)
            .unwrap_or(addr)
    }

    pub fn fold_pool_addresses(&self, addrs: &[String]) -> Vec<String> {
        let mut out = Vec::new();
        let mut seen = IndexSet::new();
        for addr in addrs {
            let low = addr.to_ascii_lowercase();
            if self.pass_through_routers.contains(&low) {
                continue;
            }
            let folded = self
                .folded_to_canonical
                .get(&low)
                .cloned()
                .unwrap_or_else(|| addr.clone());
            let key = folded.to_ascii_lowercase();
            if seen.insert(key) {
                out.push(folded);
            }
        }
        out
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConversionEdge {
    pub call_path: String,
    pub source: String,
    pub selector_live_status: String,
    pub selector: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TraceFramePath {
    pub ok: bool,
    pub path: String,
    pub target: Option<String>,
}

pub fn is_hex_address(s: &str) -> bool {
    s.len() == 42 && s.starts_with("0x") && s.as_bytes()[2..].iter().all(|b| b.is_ascii_hexdigit())
}

pub fn normalize_hex_address(raw: Option<&str>) -> Option<String> {
    let s = raw?;
    if !is_hex_address(s) {
        return None;
    }
    Some(s.to_ascii_lowercase())
}

fn is_evm_precompile_address(addr: &str) -> bool {
    if !is_hex_address(addr) {
        return false;
    }
    let hex = &addr[2..];
    if !hex[..36].bytes().all(|b| b == b'0') {
        return false;
    }
    let Ok(low_u16) = u16::from_str_radix(&hex[36..], 16) else {
        return false;
    };
    (1..=0x100).contains(&low_u16)
}

fn normalize_leg_token(asset: &str) -> String {
    let low = asset.to_ascii_lowercase();
    if low == "eth" || low == ZERO_ADDRESS || low == NATIVE_ETH_SENTINEL {
        WETH_ADDRESS.to_string()
    } else {
        low
    }
}

fn has_zero_net_asset_flow(
    addr_lower: &str,
    net_deltas: Option<&IndexMap<String, IndexMap<String, BigInt>>>,
) -> bool {
    let Some(map) = net_deltas else {
        return true;
    };
    let Some(asset_map) = map.get(addr_lower) else {
        return true;
    };
    if asset_map.is_empty() {
        return true;
    }
    let pos_dust = BigInt::from(DUST_WEI);
    let neg_dust = BigInt::from(-DUST_WEI);
    for delta in asset_map.values() {
        if delta > &pos_dust || delta < &neg_dust {
            return false;
        }
    }
    true
}

fn parse_erc20_transfer_from_custody(input: Option<&str>) -> Option<String> {
    let s = input?;
    if s.len() != 202
        || !s.starts_with("0x")
        || !s.as_bytes()[2..].iter().all(|b| b.is_ascii_hexdigit())
    {
        return None;
    }
    if !s[..10].eq_ignore_ascii_case(ERC20_TRANSFER_FROM_SELECTOR) {
        return None;
    }
    if !s[10..34].bytes().all(|b| b == b'0') || !s[74..98].bytes().all(|b| b == b'0') {
        return None;
    }
    Some(format!("0x{}", s[34..74].to_ascii_lowercase()))
}

fn add_evidence(map: &mut IndexMap<String, IndexSet<String>>, key: String, value: String) {
    map.entry(key).or_default().insert(value);
}

fn has_selector_prefix(input: &str) -> bool {
    input.len() >= 10
        && input.starts_with("0x")
        && input.as_bytes()[2..10]
            .iter()
            .all(|b| b.is_ascii_hexdigit())
}

pub fn extract_call_selectors_by_address_from_trace(
    frame: Option<&CallTraceFrame>,
) -> IndexMap<String, IndexSet<String>> {
    let mut out = IndexMap::new();
    if let Some(f) = frame {
        extract_selectors_rec(f, &mut out);
    }
    out
}

fn extract_selectors_rec(frame: &CallTraceFrame, out: &mut IndexMap<String, IndexSet<String>>) {
    if frame.error.as_deref().is_some_and(|e| !e.is_empty()) {
        return;
    }
    let frame_type = frame
        .call_type
        .as_deref()
        .map(str::to_ascii_uppercase)
        .unwrap_or_else(|| "CALL".to_string());
    if frame_type == "STATICCALL" {
        return;
    }
    if frame_type != "DELEGATECALL"
        && let Some(to) = frame.to.as_deref()
        && is_hex_address(to)
    {
        let to_low = to.to_ascii_lowercase();
        if !COMMON_TOKEN_NOISE_ADDRESSES.contains(&to_low.as_str())
            && !is_evm_precompile_address(&to_low)
            && to_low != ZERO_ADDRESS
            && let Some(input) = frame.input.as_deref()
            && has_selector_prefix(input)
        {
            let sel = input[..10].to_ascii_lowercase();
            if !SKIPPED_UTILITY_SELECTORS.contains(&sel.as_str()) {
                out.entry(to_low).or_default().insert(sel);
            }
        }
    }
    for ch in &frame.calls {
        extract_selectors_rec(ch, out);
    }
}

struct WalkContext<'a> {
    input: &'a ResolveCallTreeFoldingInput,
    actors_lower: IndexSet<String>,
    token_addrs_lower: IndexSet<String>,
    block_miner_lower: Option<String>,
    downstream_owners_by_addr: IndexMap<String, IndexSet<String>>,
    upstream_known_by_addr: IndexMap<String, IndexSet<String>>,
    upstream_has_unknown_leaf: IndexSet<String>,
    unknown_leaf_call_addrs: IndexSet<String>,
    call_stack_depth_by_addr: IndexMap<String, usize>,
}

struct WalkResult {
    descendant_known_pools: IndexSet<String>,
    has_unknown_leaf_callee: bool,
}

impl WalkResult {
    fn empty() -> Self {
        Self {
            descendant_known_pools: IndexSet::new(),
            has_unknown_leaf_callee: false,
        }
    }
}

impl WalkContext<'_> {
    fn is_known_pool(&self, addr_lower: &str) -> bool {
        if COMMON_TOKEN_NOISE_ADDRESSES.contains(&addr_lower)
            || self.actors_lower.contains(addr_lower)
            || addr_lower == ZERO_ADDRESS
            || addr_lower == NATIVE_ETH_SENTINEL
            || is_evm_precompile_address(addr_lower)
            || self.block_miner_lower.as_deref() == Some(addr_lower)
        {
            return false;
        }
        self.input.catalog_pool_status.contains_key(addr_lower)
            || self.input.known_catalog_addresses.contains(addr_lower)
    }

    fn is_hard_excluded(&self, addr_lower: &str) -> bool {
        addr_lower == ZERO_ADDRESS
            || addr_lower == NATIVE_ETH_SENTINEL
            || is_evm_precompile_address(addr_lower)
            || COMMON_TOKEN_NOISE_ADDRESSES.contains(&addr_lower)
            || self.actors_lower.contains(addr_lower)
            || self.block_miner_lower.as_deref() == Some(addr_lower)
    }

    fn is_pure_token(&self, addr_lower: &str) -> bool {
        self.token_addrs_lower.contains(addr_lower) && !self.is_known_pool(addr_lower)
    }

    fn walk(
        &mut self,
        node: &CallTraceFrame,
        ancestor_known_pool: Option<&str>,
        ancestor_known_pool_depth: Option<usize>,
        depth: usize,
    ) -> WalkResult {
        if node.error.as_deref().is_some_and(|e| !e.is_empty()) {
            return WalkResult::empty();
        }
        let call_type = node
            .call_type
            .as_deref()
            .map(str::to_ascii_uppercase)
            .unwrap_or_else(|| "CALL".to_string());
        if call_type == "STATICCALL" {
            return WalkResult::empty();
        }
        if call_type == "DELEGATECALL" || call_type == "CALLCODE" {
            let mut descendant_known_pools = IndexSet::new();
            let mut has_unknown_leaf_callee = false;
            for ch in &node.calls {
                let sub = self.walk(
                    ch,
                    ancestor_known_pool,
                    ancestor_known_pool_depth,
                    depth + 1,
                );
                descendant_known_pools.extend(sub.descendant_known_pools);
                if sub.has_unknown_leaf_callee {
                    has_unknown_leaf_callee = true;
                }
            }
            return WalkResult {
                descendant_known_pools,
                has_unknown_leaf_callee,
            };
        }

        let to_low = normalize_hex_address(node.to.as_deref());

        if let Some(ref addr) = to_low
            && self.actors_lower.contains(addr)
        {
            let pushed = !self.call_stack_depth_by_addr.contains_key(addr);
            if pushed {
                self.call_stack_depth_by_addr.insert(addr.clone(), depth);
            }
            for ch in &node.calls {
                self.walk(ch, None, None, depth + 1);
            }
            if pushed {
                self.call_stack_depth_by_addr.shift_remove(addr);
            }
            return WalkResult::empty();
        }

        if let Some(anc) = ancestor_known_pool
            && let Some(custody) = parse_erc20_transfer_from_custody(node.input.as_deref())
            && to_low.as_deref() != Some(custody.as_str())
            && custody != anc
            && !self.is_hard_excluded(&custody)
            && !self.is_known_pool(&custody)
            && !self.token_addrs_lower.contains(&custody)
        {
            add_evidence(
                &mut self.downstream_owners_by_addr,
                custody,
                anc.to_string(),
            );
        }

        if let Some(ref addr) = to_low
            && let Some(anc) = ancestor_known_pool
            && addr != anc
            && let Some(&existing_depth) = self.call_stack_depth_by_addr.get(addr)
            && let Some(anc_depth) = ancestor_known_pool_depth
            && existing_depth < anc_depth
        {
            for ch in &node.calls {
                self.walk(ch, None, None, depth + 1);
            }
            return WalkResult::empty();
        }

        let self_is_known = to_low.as_deref().is_some_and(|a| self.is_known_pool(a));
        let self_is_excluded = match to_low.as_deref() {
            None => true,
            Some(a) => self.is_hard_excluded(a) || (!self_is_known && self.is_pure_token(a)),
        };

        if self_is_known && let Some(addr) = to_low {
            let mut descendant_known_pools = IndexSet::new();
            descendant_known_pools.insert(addr.clone());
            let pushed = !self.call_stack_depth_by_addr.contains_key(&addr);
            if pushed {
                self.call_stack_depth_by_addr.insert(addr.clone(), depth);
            }
            for ch in &node.calls {
                let sub = self.walk(ch, Some(&addr), Some(depth), depth + 1);
                descendant_known_pools.extend(sub.descendant_known_pools);
            }
            if pushed {
                self.call_stack_depth_by_addr.shift_remove(&addr);
            }
            return WalkResult {
                descendant_known_pools,
                has_unknown_leaf_callee: false,
            };
        }

        if self_is_excluded {
            let mut descendant_known_pools = IndexSet::new();
            let mut has_unknown_leaf_callee = false;
            for ch in &node.calls {
                let sub = self.walk(
                    ch,
                    ancestor_known_pool,
                    ancestor_known_pool_depth,
                    depth + 1,
                );
                descendant_known_pools.extend(sub.descendant_known_pools);
                if sub.has_unknown_leaf_callee {
                    has_unknown_leaf_callee = true;
                }
            }
            return WalkResult {
                descendant_known_pools,
                has_unknown_leaf_callee,
            };
        }

        let Some(addr) = to_low else {
            return WalkResult::empty();
        };

        if let Some(anc) = ancestor_known_pool {
            add_evidence(
                &mut self.downstream_owners_by_addr,
                addr.clone(),
                anc.to_string(),
            );
            let mut descendant_known_pools = IndexSet::new();
            let pushed = !self.call_stack_depth_by_addr.contains_key(&addr);
            if pushed {
                self.call_stack_depth_by_addr.insert(addr.clone(), depth);
            }
            for ch in &node.calls {
                let sub = self.walk(ch, Some(anc), ancestor_known_pool_depth, depth + 1);
                descendant_known_pools.extend(sub.descendant_known_pools);
            }
            if pushed {
                self.call_stack_depth_by_addr.shift_remove(&addr);
            }
            return WalkResult {
                descendant_known_pools,
                has_unknown_leaf_callee: false,
            };
        }

        let is_self_call = self.call_stack_depth_by_addr.contains_key(&addr);
        if !is_self_call {
            self.call_stack_depth_by_addr.insert(addr.clone(), depth);
        }
        let mut child_known = IndexSet::new();
        let mut child_has_unknown_leaf = false;
        for ch in &node.calls {
            let sub = self.walk(ch, None, None, depth + 1);
            child_known.extend(sub.descendant_known_pools);
            if sub.has_unknown_leaf_callee {
                child_has_unknown_leaf = true;
            }
        }
        if !is_self_call {
            self.call_stack_depth_by_addr.shift_remove(&addr);
        }
        if is_self_call {
            return WalkResult {
                descendant_known_pools: child_known,
                has_unknown_leaf_callee: child_has_unknown_leaf,
            };
        }
        if child_known.is_empty() {
            self.unknown_leaf_call_addrs.insert(addr);
            return WalkResult {
                descendant_known_pools: child_known,
                has_unknown_leaf_callee: true,
            };
        }
        for p in &child_known {
            add_evidence(&mut self.upstream_known_by_addr, addr.clone(), p.clone());
        }
        if child_has_unknown_leaf {
            self.upstream_has_unknown_leaf.insert(addr);
        }
        WalkResult {
            descendant_known_pools: child_known,
            has_unknown_leaf_callee: child_has_unknown_leaf,
        }
    }
}

pub fn resolve_transaction_call_tree_folding(
    input: &ResolveCallTreeFoldingInput,
) -> TransactionCallTreeFolding {
    let actors_lower: IndexSet<String> = input
        .actors
        .iter()
        .filter_map(|a| normalize_hex_address(Some(a)))
        .collect();
    let token_addrs_lower: IndexSet<String> = input
        .token_addresses
        .iter()
        .filter_map(|t| normalize_hex_address(Some(t)))
        .collect();
    let block_miner_lower = normalize_hex_address(input.block_miner.as_deref());

    let mut ctx = WalkContext {
        input,
        actors_lower,
        token_addrs_lower,
        block_miner_lower,
        downstream_owners_by_addr: IndexMap::new(),
        upstream_known_by_addr: IndexMap::new(),
        upstream_has_unknown_leaf: IndexSet::new(),
        unknown_leaf_call_addrs: IndexSet::new(),
        call_stack_depth_by_addr: IndexMap::new(),
    };

    let mut folded_to_canonical = IndexMap::new();
    let mut pass_through_routers = IndexSet::new();

    if let Some(ref trace) = input.call_trace {
        ctx.walk(trace, None, None, 0);

        let mut all_candidates = IndexSet::new();
        for k in ctx.downstream_owners_by_addr.keys() {
            all_candidates.insert(k.clone());
        }
        for k in ctx.upstream_known_by_addr.keys() {
            all_candidates.insert(k.clone());
        }

        for addr in all_candidates {
            if ctx.is_hard_excluded(&addr) || ctx.is_known_pool(&addr) || ctx.is_pure_token(&addr) {
                continue;
            }
            let down = ctx.downstream_owners_by_addr.get(&addr);
            let up = ctx.upstream_known_by_addr.get(&addr);
            let declared_wrapper = input
                .folding_policy
                .as_ref()
                .is_some_and(|p| p.is_declared_wrapper_or_stateless_router(&addr));

            let mut combined_owners = IndexSet::new();
            if let Some(d) = down {
                for p in d {
                    combined_owners.insert(p.clone());
                }
            }
            if let Some(u) = up {
                for p in u {
                    combined_owners.insert(p.clone());
                }
            }

            if combined_owners.len() == 1 {
                if let Some(sole_owner) = combined_owners.first()
                    && sole_owner != &addr
                {
                    let down_ok = down.is_some_and(|d| d.len() == 1)
                        && !ctx.unknown_leaf_call_addrs.contains(&addr);
                    let up_ok = up.is_some_and(|u| u.len() == 1)
                        && (declared_wrapper
                            || (!ctx.upstream_has_unknown_leaf.contains(&addr)
                                && !ctx.unknown_leaf_call_addrs.contains(&addr)
                                && input.net_asset_delta_by_addr.is_some()
                                && has_zero_net_asset_flow(
                                    &addr,
                                    input.net_asset_delta_by_addr.as_ref(),
                                )));
                    if down_ok || up_ok {
                        folded_to_canonical.insert(addr, sole_owner.clone());
                    }
                }
            } else if up.is_some_and(|u| u.len() >= 2)
                && down.is_none_or(IndexSet::is_empty)
                && !ctx.upstream_has_unknown_leaf.contains(&addr)
                && !ctx.unknown_leaf_call_addrs.contains(&addr)
                && (declared_wrapper
                    || has_zero_net_asset_flow(&addr, input.net_asset_delta_by_addr.as_ref()))
            {
                pass_through_routers.insert(addr);
            }
        }
    } else if !input.static_sub_vault_to_pool.is_empty() {
        let mut normalized_targets: IndexMap<String, IndexSet<String>> = IndexMap::new();
        for (raw_child, raw_parent) in &input.static_sub_vault_to_pool {
            if let (Some(child), Some(parent)) = (
                normalize_hex_address(Some(raw_child)),
                normalize_hex_address(Some(raw_parent)),
            ) && child != parent
            {
                add_evidence(&mut normalized_targets, child, parent);
            }
        }

        for child in normalized_targets.keys() {
            if ctx.is_hard_excluded(child) || ctx.is_known_pool(child) || ctx.is_pure_token(child) {
                continue;
            }
            let mut seen = IndexSet::new();
            seen.insert(child.clone());
            let mut curr = child.as_str();
            let root = loop {
                let Some(next_set) = normalized_targets.get(curr) else {
                    break None;
                };
                if next_set.len() != 1 {
                    break None;
                }
                let Some(next) = next_set.first() else {
                    break None;
                };
                if seen.contains(next) || ctx.is_hard_excluded(next) {
                    break None;
                }
                if ctx.is_known_pool(next) {
                    break Some(next.clone());
                }
                seen.insert(next.clone());
                curr = next.as_str();
            };
            if let Some(root_addr) = root
                && &root_addr != child
            {
                folded_to_canonical.insert(child.clone(), root_addr);
            }
        }
    }

    let mut children_by_canonical: IndexMap<String, IndexSet<String>> = IndexMap::new();
    for (child, parent) in &folded_to_canonical {
        children_by_canonical
            .entry(parent.clone())
            .or_default()
            .insert(child.clone());
    }

    TransactionCallTreeFolding {
        folded_to_canonical,
        children_by_canonical,
        pass_through_routers,
    }
}

pub fn classify_winner_pools(
    pool_addresses: &[String],
    base: &ResolveCallTreeFoldingInput,
    call_selectors_by_addr: Option<&IndexMap<String, Vec<String>>>,
    pre_resolved: Option<&TransactionCallTreeFolding>,
) -> Vec<WinnerPoolClassification> {
    let owned_folding;
    let folding = match pre_resolved {
        Some(f) => f,
        None => {
            owned_folding = resolve_transaction_call_tree_folding(base);
            &owned_folding
        }
    };

    let derived_selectors = if call_selectors_by_addr.is_some() {
        None
    } else {
        base.call_trace
            .as_ref()
            .map(|t| extract_call_selectors_by_address_from_trace(Some(t)))
    };

    let mut folded_children_by_parent: IndexMap<String, IndexSet<String>> = IndexMap::new();
    let mut ordered: IndexSet<String> = IndexSet::new();

    fn add_or_fold(
        addr: &str,
        folding: &TransactionCallTreeFolding,
        ordered: &mut IndexSet<String>,
        folded_children_by_parent: &mut IndexMap<String, IndexSet<String>>,
    ) {
        if folding.pass_through_routers.contains(addr) {
            return;
        }
        if let Some(parent) = folding.folded_to_canonical.get(addr)
            && parent != addr
        {
            ordered.insert(parent.clone());
            folded_children_by_parent
                .entry(parent.clone())
                .or_default()
                .insert(addr.to_string());
            return;
        }
        ordered.insert(addr.to_string());
    }

    for raw in pool_addresses {
        add_or_fold(
            &raw.to_lowercase(),
            folding,
            &mut ordered,
            &mut folded_children_by_parent,
        );
    }
    if let Some(sel_map) = call_selectors_by_addr {
        for addr in sel_map.keys() {
            if folding.pass_through_routers.contains(addr) {
                continue;
            }
            if base.catalog_pool_status.contains_key(addr) {
                ordered.insert(addr.clone());
            } else if folding.folded_to_canonical.contains_key(addr) {
                add_or_fold(addr, folding, &mut ordered, &mut folded_children_by_parent);
            }
        }
    } else if let Some(ref derived) = derived_selectors {
        for addr in derived.keys() {
            if folding.pass_through_routers.contains(addr) {
                continue;
            }
            if base.catalog_pool_status.contains_key(addr) {
                ordered.insert(addr.clone());
            } else if folding.folded_to_canonical.contains_key(addr) {
                add_or_fold(addr, folding, &mut ordered, &mut folded_children_by_parent);
            }
        }
    }

    for addr in &ordered {
        if let Some(resolved_children) = folding.children_by_canonical.get(addr)
            && !resolved_children.is_empty()
        {
            let set = folded_children_by_parent.entry(addr.clone()).or_default();
            for ch in resolved_children {
                set.insert(ch.clone());
            }
        }
    }

    let mut out = Vec::with_capacity(ordered.len());
    for addr in ordered {
        let meta = base.catalog_pool_status.get(&addr);
        let known = meta.is_some() || base.known_catalog_addresses.contains(&addr);
        let status = match meta {
            Some(m) if m.quarantined => WinnerPoolStatus::Quarantined,
            Some(_) => WinnerPoolStatus::Active,
            None if known => WinnerPoolStatus::Active,
            None => WinnerPoolStatus::Uncovered,
        };
        let mut sorted_folded: Vec<String> = folded_children_by_parent
            .get(&addr)
            .map(|s| s.iter().cloned().collect())
            .unwrap_or_default();
        sorted_folded.sort();

        let call_selectors = if let Some(sel_map) = call_selectors_by_addr {
            sel_map.get(&addr).cloned().unwrap_or_default()
        } else if let Some(ref derived) = derived_selectors
            && let Some(set) = derived.get(&addr)
        {
            let mut v: Vec<String> = set.iter().cloned().collect();
            v.sort();
            v
        } else {
            Vec::new()
        };

        let folded_wrappers = sorted_folded
            .iter()
            .map(|child| FoldedWrapperEntry {
                address: child.clone(),
                tag: format!("wrapper_of:{addr}"),
            })
            .collect();

        out.push(WinnerPoolClassification {
            address: addr,
            status,
            catalog_selectors: meta.map(|m| m.selectors.clone()).unwrap_or_default(),
            call_selectors,
            protocol: meta
                .and_then(|m| m.protocol.clone())
                .filter(|p| !p.is_empty()),
            folded_children: sorted_folded,
            folded_wrappers,
        });
    }
    out
}

pub fn is_strict_descendant_call_path(ancestor: &str, descendant: &str) -> bool {
    if ancestor == descendant {
        return false;
    }
    if ancestor.is_empty() {
        !descendant.is_empty()
    } else {
        descendant.starts_with(ancestor) && descendant.as_bytes().get(ancestor.len()) == Some(&b',')
    }
}

pub fn filter_subsumed_nested_conversion_edge_indices(
    edges: &[ConversionEdge],
    frames: &[TraceFramePath],
    actors: &IndexSet<String>,
    folding_policy: Option<&FamilyCallFoldingPolicy>,
) -> Vec<usize> {
    let mut actor_frame_paths = IndexSet::new();
    for f in frames {
        if f.ok
            && let Some(ref target) = f.target
            && actors.contains(&target.to_lowercase())
        {
            actor_frame_paths.insert(f.path.clone());
        }
    }

    let mut out = Vec::new();
    for (i, inner) in edges.iter().enumerate() {
        let inner_path = inner.call_path.as_str();
        let inner_sel = inner
            .selector
            .as_deref()
            .map(str::to_lowercase)
            .unwrap_or_default();
        let segs: Vec<&str> = if inner_path.is_empty() {
            Vec::new()
        } else {
            inner_path.split(',').collect()
        };

        let mut subsumed = false;
        for (j, outer) in edges.iter().enumerate() {
            if i == j {
                continue;
            }
            let outer_adapted = outer.source == "live-family-discovery"
                && ADAPTED_LIVE_SELECTOR_STATUSES.contains(&outer.selector_live_status.as_str());
            let outer_sel = outer
                .selector
                .as_deref()
                .map(str::to_lowercase)
                .unwrap_or_default();
            let declared_sub = !inner_sel.is_empty()
                && !outer_sel.is_empty()
                && folding_policy
                    .and_then(|p| p.internal_sub_selectors_by_family.get(&outer_sel))
                    .is_some_and(|s| s.contains(&inner_sel));
            if !outer_adapted && !declared_sub {
                continue;
            }
            let outer_path = outer.call_path.as_str();
            if !is_strict_descendant_call_path(outer_path, inner_path) {
                continue;
            }
            let outer_depth = if outer_path.is_empty() {
                0
            } else {
                outer_path.split(',').count()
            };
            let mut reentered_actor = false;
            for d in (outer_depth + 1)..=segs.len() {
                let prefix = segs[..d].join(",");
                if actor_frame_paths.contains(&prefix) {
                    reentered_actor = true;
                    break;
                }
            }
            if !reentered_actor {
                subsumed = true;
                break;
            }
        }
        if !subsumed {
            out.push(i);
        }
    }
    out
}

pub fn filter_subsumed_nested_conversion_edges(
    edges: &[ConversionEdge],
    frames: &[TraceFramePath],
    actors: &IndexSet<String>,
    folding_policy: Option<&FamilyCallFoldingPolicy>,
) -> Vec<ConversionEdge> {
    filter_subsumed_nested_conversion_edge_indices(edges, frames, actors, folding_policy)
        .into_iter()
        .filter_map(|i| edges.get(i).cloned())
        .collect()
}

pub struct ExtractFoldedLegsInput<'a> {
    pub folding: &'a TransactionCallTreeFolding,
    pub net_asset_delta_by_addr: &'a IndexMap<String, IndexMap<String, BigInt>>,
    pub raw_pool_addresses: &'a [String],
    pub call_selectors_by_addr: Option<&'a IndexMap<String, Vec<String>>>,
    pub actors: &'a IndexSet<String>,
    pub known_catalog_addresses: &'a IndexSet<String>,
    pub token_addresses: &'a IndexSet<String>,
    pub block_miner: Option<&'a str>,
}

pub fn extract_folded_directional_swap_legs(
    inp: &ExtractFoldedLegsInput<'_>,
) -> Vec<OnChainDirectionalSwapLeg> {
    let folding = inp.folding;
    let net_asset_delta_by_addr = inp.net_asset_delta_by_addr;
    let raw_pool_addresses = inp.raw_pool_addresses;
    let call_selectors_by_addr = inp.call_selectors_by_addr;
    let actors = inp.actors;
    let known_catalog_addresses = inp.known_catalog_addresses;
    let token_addresses = inp.token_addresses;
    let block_miner = inp.block_miner;
    let actors_lower: IndexSet<String> = actors
        .iter()
        .filter_map(|a| normalize_hex_address(Some(a)))
        .collect();
    let known_lower: IndexSet<String> = known_catalog_addresses
        .iter()
        .filter_map(|k| normalize_hex_address(Some(k)))
        .collect();
    let token_lower: IndexSet<String> = token_addresses
        .iter()
        .filter_map(|t| normalize_hex_address(Some(t)))
        .collect();
    let block_miner_lower = normalize_hex_address(block_miner);

    let is_excluded_entity = |addr_lower: &str| -> bool {
        if addr_lower == ZERO_ADDRESS
            || addr_lower == NATIVE_ETH_SENTINEL
            || is_evm_precompile_address(addr_lower)
            || COMMON_TOKEN_NOISE_ADDRESSES.contains(&addr_lower)
            || actors_lower.contains(addr_lower)
            || block_miner_lower.as_deref() == Some(addr_lower)
            || folding.pass_through_routers.contains(addr_lower)
        {
            return true;
        }
        if token_lower.contains(addr_lower)
            && !known_lower.contains(addr_lower)
            && !folding.folded_to_canonical.contains_key(addr_lower)
        {
            return true;
        }
        false
    };

    let mut entity_set = IndexSet::new();
    for raw in raw_pool_addresses {
        if let Some(low) = normalize_hex_address(Some(raw))
            && !is_excluded_entity(&low)
        {
            entity_set.insert(low);
        }
    }
    for raw in net_asset_delta_by_addr.keys() {
        if let Some(low) = normalize_hex_address(Some(raw))
            && !is_excluded_entity(&low)
        {
            entity_set.insert(low);
        }
    }
    for child in folding.folded_to_canonical.keys() {
        if !is_excluded_entity(child) {
            entity_set.insert(child.clone());
        }
    }

    let mut ordered_entities: Vec<String> = entity_set.into_iter().collect();
    ordered_entities.sort();

    let mut directional_legs = Vec::new();
    let mut seen_leg_keys = IndexSet::new();
    let mut emitted_count_by_canonical: IndexMap<String, usize> = IndexMap::new();

    let mut emit_pairs = |canonical_pool: &str, tokens_in: &[String], tokens_out: &[String]| {
        let primary_sel = call_selectors_by_addr
            .and_then(|m| m.get(canonical_pool))
            .and_then(|v| v.first())
            .filter(|s| !s.is_empty())
            .cloned();
        let mut emitted = emitted_count_by_canonical
            .get(canonical_pool)
            .copied()
            .unwrap_or(0);
        for t_in in tokens_in {
            for t_out in tokens_out {
                if t_in == t_out {
                    continue;
                }
                if emitted >= 16 {
                    return;
                }
                let key = format!("{canonical_pool}|{t_in}|{t_out}");
                if !seen_leg_keys.insert(key) {
                    continue;
                }
                directional_legs.push(OnChainDirectionalSwapLeg {
                    pool_address: canonical_pool.to_string(),
                    selector: primary_sel.clone(),
                    token_in: t_in.clone(),
                    token_out: t_out.clone(),
                });
                emitted += 1;
                emitted_count_by_canonical.insert(canonical_pool.to_string(), emitted);
            }
        }
    };

    let pos_dust = BigInt::from(DUST_WEI);
    let neg_dust = BigInt::from(-DUST_WEI);
    let mut consumed_entities = IndexSet::new();
    let mut normalized_delta_by_entity: IndexMap<String, IndexMap<String, BigInt>> =
        IndexMap::new();

    for entity in &ordered_entities {
        let Some(raw_deltas) = net_asset_delta_by_addr.get(entity) else {
            continue;
        };
        if raw_deltas.is_empty() {
            continue;
        }
        let mut norm_deltas: IndexMap<String, BigInt> = IndexMap::new();
        for (asset, delta) in raw_deltas {
            let norm_tok = normalize_leg_token(asset);
            *norm_deltas
                .entry(norm_tok)
                .or_insert_with(|| BigInt::from(0u8)) += delta;
        }
        let mut tokens_in = Vec::new();
        let mut tokens_out = Vec::new();
        for (tok, delta) in &norm_deltas {
            if delta > &pos_dust {
                tokens_in.push(tok.clone());
            } else if delta < &neg_dust {
                tokens_out.push(tok.clone());
            }
        }
        if !tokens_in.is_empty() && !tokens_out.is_empty() {
            tokens_in.sort();
            tokens_out.sort();
            let canonical_pool = folding.fold_address(entity).to_ascii_lowercase();
            emit_pairs(&canonical_pool, &tokens_in, &tokens_out);
            consumed_entities.insert(entity.clone());
        } else if !tokens_in.is_empty() || !tokens_out.is_empty() {
            normalized_delta_by_entity.insert(entity.clone(), norm_deltas);
        }
    }

    let mut remaining_by_canonical: IndexMap<String, IndexMap<String, BigInt>> = IndexMap::new();
    for entity in &ordered_entities {
        if consumed_entities.contains(entity) {
            continue;
        }
        let Some(norm_deltas) = normalized_delta_by_entity.get(entity) else {
            continue;
        };
        let canonical_pool = folding.fold_address(entity).to_ascii_lowercase();
        if entity != &canonical_pool
            && folding.folded_to_canonical.get(entity).map(String::as_str)
                != Some(canonical_pool.as_str())
        {
            continue;
        }
        let agg = remaining_by_canonical.entry(canonical_pool).or_default();
        for (tok, delta) in norm_deltas {
            *agg.entry(tok.clone()).or_insert_with(|| BigInt::from(0u8)) += delta;
        }
    }

    let mut ordered_canonicals: Vec<String> = remaining_by_canonical.keys().cloned().collect();
    ordered_canonicals.sort();
    for canonical_pool in ordered_canonicals {
        let Some(agg) = remaining_by_canonical.get(&canonical_pool) else {
            continue;
        };
        let mut tokens_in = Vec::new();
        let mut tokens_out = Vec::new();
        for (tok, delta) in agg {
            if delta > &pos_dust {
                tokens_in.push(tok.clone());
            } else if delta < &neg_dust {
                tokens_out.push(tok.clone());
            }
        }
        if tokens_in.is_empty() || tokens_out.is_empty() {
            continue;
        }
        tokens_in.sort();
        tokens_out.sort();
        emit_pairs(&canonical_pool, &tokens_in, &tokens_out);
    }

    directional_legs
}
