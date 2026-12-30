//! R-28: Lock-free immutable `ArcSwap<BlockSnapshot>` strictly splitting cross-block
//! zero-copy `Arc<StaticTopology>` (178k static edges) from incremental per-block `Arc<QuoteOverlay>`.

#![forbid(unsafe_code)]

use std::collections::{BTreeMap, BTreeSet};
use std::fmt;
use std::sync::Arc;

use alloy_primitives::{Address, B256, U256};
use arc_swap::ArcSwap;
use num_bigint::BigUint;
use serde::{Deserialize, Serialize};

/// Number of copy-on-write shards in [`ShardedQuoteMap`] (power of two for fast masking;
/// `4096` shards yields ~23 entries/shard on 95.6k active quotes for `< 2 ms` release and
/// `< 10 ms` debug block cutovers per `#534/#535`).
pub const QUOTE_SHARD_COUNT: usize = 4096;

#[inline]
fn default_conversion_true() -> bool {
    true
}

#[inline]
fn biguint_to_u256_checked(v: &BigUint) -> Option<U256> {
    let bytes = v.to_bytes_be();
    if bytes.len() > 32 {
        return None;
    }
    let mut padded = [0u8; 32];
    padded[32 - bytes.len()..].copy_from_slice(&bytes);
    Some(U256::from_be_bytes(padded))
}

/// Canonical exact positive rational `num / den` giving WETH wei per 1 raw unit of a token (`D8`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TokenMarkRate {
    pub num: BigUint,
    pub den: BigUint,
}

impl TokenMarkRate {
    pub fn one() -> Self {
        Self {
            num: BigUint::from(1u32),
            den: BigUint::from(1u32),
        }
    }

    #[inline]
    pub fn is_valid(&self) -> bool {
        self.num.bits() > 0 && self.den.bits() > 0
    }

    pub fn from_u256(num: U256, den: U256) -> Option<Self> {
        if num.is_zero() || den.is_zero() {
            return None;
        }
        Some(Self {
            num: BigUint::from_bytes_be(&num.to_be_bytes::<32>()),
            den: BigUint::from_bytes_be(&den.to_be_bytes::<32>()),
        })
    }

    pub fn from_u128(num: u128, den: u128) -> Option<Self> {
        if num == 0 || den == 0 {
            return None;
        }
        Some(Self {
            num: BigUint::from(num),
            den: BigUint::from(den),
        })
    }

    pub fn from_decimal_pair(num_str: &str, den_str: &str) -> Option<Self> {
        let num = BigUint::parse_bytes(num_str.trim().as_bytes(), 10)?;
        let den = BigUint::parse_bytes(den_str.trim().as_bytes(), 10)?;
        if num.bits() == 0 || den.bits() == 0 {
            return None;
        }
        Some(Self { num, den })
    }

    pub fn as_u256_pair(&self) -> Option<(U256, U256)> {
        if !self.is_valid() {
            return None;
        }
        let num = biguint_to_u256_checked(&self.num)?;
        let den = biguint_to_u256_checked(&self.den)?;
        Some((num, den))
    }
}

/// Immutable per-edge topology record loaded once at Ready startup (178k+ edges).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StaticEdgeRecord {
    pub edge_id: String,
    pub pool_address: Address,
    pub instance_key: String,
    pub token_in: Address,
    pub token_out: Address,
    pub state_resource_key: String,
    pub conflict_resources: Vec<String>,
    pub is_standby: bool,
    #[serde(default)]
    pub is_protocol: bool,
    #[serde(default = "default_conversion_true")]
    pub conversion: bool,
    #[serde(default)]
    pub leaves_standing_position: bool,
    #[serde(default)]
    pub slot_kind: String,
    #[serde(default)]
    pub protocol_action: Option<String>,
    #[serde(default)]
    pub edge_kind: String,
}

/// Cross-block immutable static topology shared zero-copy via `Arc<StaticTopology>` (R-28).
///
/// MUST NEVER be deep-cloned on block cutover: `BlockSnapshot::with_next_block_overlay`
/// clones ONLY the `Arc` pointer (`Arc::clone`), keeping block publication `< 20 ms`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StaticTopology {
    pub chain_id: u64,
    pub l1_family_fingerprint: String,
    pub runtime_input_edge_sha256: B256,
    pub edges: Vec<StaticEdgeRecord>,
    pub edge_index_by_id: BTreeMap<String, usize>,
    pub edges_by_pool: BTreeMap<Address, Vec<usize>>,
    pub standby_edge_ids: BTreeSet<String>,
    /// Optional singleton pool identifiers (`pool_id`, trimmed & lowercased) keyed by `edge_id`
    /// for multi-pool singleton contracts (UniV4 PoolManager, Balancer Vault, Ekubo Core).
    pub pool_id_by_edge_id: BTreeMap<String, String>,
}

impl StaticTopology {
    pub fn build(
        chain_id: u64,
        l1_family_fingerprint: impl Into<String>,
        runtime_input_edge_sha256: B256,
        edges: Vec<StaticEdgeRecord>,
    ) -> Arc<Self> {
        Self::build_with_pool_ids(
            chain_id,
            l1_family_fingerprint,
            runtime_input_edge_sha256,
            edges,
            BTreeMap::new(),
        )
    }

    pub fn build_with_pool_ids(
        chain_id: u64,
        l1_family_fingerprint: impl Into<String>,
        runtime_input_edge_sha256: B256,
        edges: Vec<StaticEdgeRecord>,
        pool_id_by_edge_id: BTreeMap<String, String>,
    ) -> Arc<Self> {
        let mut edge_index_by_id = BTreeMap::new();
        let mut edges_by_pool: BTreeMap<Address, Vec<usize>> = BTreeMap::new();
        let mut standby_edge_ids = BTreeSet::new();
        for (idx, edge) in edges.iter().enumerate() {
            edge_index_by_id.insert(edge.edge_id.clone(), idx);
            edges_by_pool.entry(edge.pool_address).or_default().push(idx);
            if edge.is_standby {
                standby_edge_ids.insert(edge.edge_id.clone());
            }
        }
        let normalized_pool_ids: BTreeMap<String, String> = pool_id_by_edge_id
            .into_iter()
            .filter_map(|(edge_id, pid)| {
                let trimmed = pid.trim();
                if trimmed.is_empty() {
                    None
                } else {
                    Some((edge_id, trimmed.to_ascii_lowercase()))
                }
            })
            .collect();
        Arc::new(Self {
            chain_id,
            l1_family_fingerprint: l1_family_fingerprint.into(),
            runtime_input_edge_sha256,
            edges,
            edge_index_by_id,
            edges_by_pool,
            standby_edge_ids,
            pool_id_by_edge_id: normalized_pool_ids,
        })
    }

    pub fn pool_id_for_edge(&self, edge_id: &str) -> Option<&str> {
        self.pool_id_by_edge_id.get(edge_id).map(String::as_str)
    }

    pub fn edge_count(&self) -> usize {
        self.edges.len()
    }
}

/// Exact single-edge quote entry (`0 wei` exact integer pair).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EdgeQuoteEntry {
    pub amount_in_raw: U256,
    pub amount_out_raw: U256,
}

/// Copy-on-write 4096-shard active quote map providing O(dirty) per-block delta updates (`P0-01`).
///
/// Untouched shards are structurally shared via `Arc::clone` across consecutive `QuoteOverlay`
/// snapshots (`Arc::ptr_eq`), allowing a logically complete 95k-edge quote table to publish in
/// sub-millisecond time while supporting fast equality checks and O(1)-shard lookups.
#[derive(Clone)]
pub struct ShardedQuoteMap {
    shards: Box<[Arc<BTreeMap<String, EdgeQuoteEntry>>]>,
    len: usize,
    gas_shards: Box<[Arc<BTreeMap<String, u64>>]>,
    gas_len: usize,
}

impl ShardedQuoteMap {
    /// Deterministic 64-bit XOR-folded FNV-1a shard index in `0..QUOTE_SHARD_COUNT`.
    #[inline]
    pub fn shard_index(edge_id: &str) -> usize {
        let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
        for &b in edge_id.as_bytes() {
            hash ^= u64::from(b);
            hash = hash.wrapping_mul(0x0100_0000_01b3);
        }
        ((hash ^ (hash >> 32)) as usize) & (QUOTE_SHARD_COUNT - 1)
    }

    #[inline]
    fn empty_gas_shards() -> Box<[Arc<BTreeMap<String, u64>>]> {
        let empty = Arc::new(BTreeMap::new());
        vec![empty; QUOTE_SHARD_COUNT].into_boxed_slice()
    }

    /// Creates an empty sharded quote map (allocates a single shared empty shard).
    pub fn new() -> Self {
        let empty = Arc::new(BTreeMap::new());
        Self {
            shards: vec![empty; QUOTE_SHARD_COUNT].into_boxed_slice(),
            len: 0,
            gas_shards: Self::empty_gas_shards(),
            gas_len: 0,
        }
    }

    /// Builds a [`ShardedQuoteMap`] from a `BTreeMap`.
    pub fn from_btree_map(map: &BTreeMap<String, EdgeQuoteEntry>) -> Self {
        if map.is_empty() {
            return Self::new();
        }
        let mut buckets: Vec<Option<BTreeMap<String, EdgeQuoteEntry>>> =
            (0..QUOTE_SHARD_COUNT).map(|_| None).collect();
        for (k, &v) in map {
            let idx = Self::shard_index(k);
            buckets[idx]
                .get_or_insert_with(BTreeMap::new)
                .insert(k.clone(), v);
        }
        let empty = Arc::new(BTreeMap::new());
        let shards: Vec<Arc<BTreeMap<String, EdgeQuoteEntry>>> = buckets
            .into_iter()
            .map(|slot| match slot {
                Some(m) => Arc::new(m),
                None => Arc::clone(&empty),
            })
            .collect();
        Self {
            shards: shards.into_boxed_slice(),
            len: map.len(),
            gas_shards: Self::empty_gas_shards(),
            gas_len: 0,
        }
    }

    /// O(dirty) copy-on-write delta update: clones ONLY shards touched by `removals` or `upserts`,
    /// preserving `Arc::ptr_eq` on every untouched shard.
    ///
    /// Applies `removals` before `upserts` so failed/disabled edges are explicitly removed while
    /// recovered edges appearing in `upserts` are restored. Also clears any stale `gas_used`
    /// entry for edges removed and not restored in `upserts`.
    pub fn apply_delta(
        &self,
        upserts: &BTreeMap<String, EdgeQuoteEntry>,
        removals: &BTreeSet<String>,
    ) -> Self {
        if upserts.is_empty() && removals.is_empty() {
            return self.clone();
        }

        #[derive(Default)]
        struct ShardDelta<'a> {
            removals: Vec<&'a str>,
            upserts: Vec<(&'a String, EdgeQuoteEntry)>,
        }

        let mut touched: BTreeMap<usize, ShardDelta<'_>> = BTreeMap::new();
        for edge_id in removals {
            let idx = Self::shard_index(edge_id);
            touched.entry(idx).or_default().removals.push(edge_id.as_str());
        }
        for (edge_id, &entry) in upserts {
            let idx = Self::shard_index(edge_id);
            touched.entry(idx).or_default().upserts.push((edge_id, entry));
        }

        let mut shards = self.shards.clone();
        let mut len = self.len;
        let mut gas_shards = self.gas_shards.clone();
        let mut gas_len = self.gas_len;

        for (shard_idx, delta) in touched {
            let has_effective_removal = delta
                .removals
                .iter()
                .any(|k| shards[shard_idx].contains_key(*k));
            if has_effective_removal || !delta.upserts.is_empty() {
                let mut shard_map: BTreeMap<String, EdgeQuoteEntry> = (*shards[shard_idx]).clone();
                for &k in &delta.removals {
                    if shard_map.remove(k).is_some() {
                        len -= 1;
                    }
                }
                for (k, v) in delta.upserts {
                    if shard_map.insert(k.clone(), v).is_none() {
                        len += 1;
                    }
                }
                shards[shard_idx] = Arc::new(shard_map);
            }

            if gas_len > 0 && !delta.removals.is_empty() {
                let has_effective_gas_removal = delta.removals.iter().any(|k| {
                    !upserts.contains_key(*k) && gas_shards[shard_idx].contains_key(*k)
                });
                if has_effective_gas_removal {
                    let mut gas_map: BTreeMap<String, u64> = (*gas_shards[shard_idx]).clone();
                    for &k in &delta.removals {
                        if !upserts.contains_key(k) && gas_map.remove(k).is_some() {
                            gas_len -= 1;
                        }
                    }
                    gas_shards[shard_idx] = Arc::new(gas_map);
                }
            }
        }

        Self {
            shards,
            len,
            gas_shards,
            gas_len,
        }
    }

    /// Inserts or updates a single edge quote using copy-on-write on its shard.
    pub fn insert(&mut self, edge_id: String, entry: EdgeQuoteEntry) -> Option<EdgeQuoteEntry> {
        let idx = Self::shard_index(&edge_id);
        let prev = Arc::make_mut(&mut self.shards[idx]).insert(edge_id, entry);
        if prev.is_none() {
            self.len += 1;
        }
        prev
    }

    /// Inserts or updates a single edge quote together with its measured execution `gas_used`
    /// (`0` removes/ignores the gas entry; positive values are stored CoW in `gas_shards`).
    pub fn insert_with_gas(&mut self, edge_id: String, entry: EdgeQuoteEntry, gas_used: u64) {
        if gas_used == 0 {
            let _ = self.remove_gas_used(&edge_id);
        } else {
            self.set_gas_used(edge_id.clone(), gas_used);
        }
        let _ = self.insert(edge_id, entry);
    }

    /// Removes a single edge quote (and any associated `gas_used` entry) if present
    /// (no shard clone if absent).
    pub fn remove(&mut self, edge_id: &str) -> Option<EdgeQuoteEntry> {
        let idx = Self::shard_index(edge_id);
        let prev = if self.shards[idx].contains_key(edge_id) {
            let removed = Arc::make_mut(&mut self.shards[idx]).remove(edge_id);
            if removed.is_some() {
                self.len -= 1;
            }
            removed
        } else {
            None
        };
        if self.gas_shards[idx].contains_key(edge_id)
            && Arc::make_mut(&mut self.gas_shards[idx])
                .remove(edge_id)
                .is_some()
        {
            self.gas_len -= 1;
        }
        prev
    }

    /// Returns the recorded positive execution `gas_used` for `edge_id`, if present.
    #[inline]
    pub fn gas_used(&self, edge_id: &str) -> Option<u64> {
        self.gas_shards[Self::shard_index(edge_id)]
            .get(edge_id)
            .copied()
    }

    /// Sets the measured execution `gas_used` for `edge_id` using CoW on its gas shard.
    ///
    /// A `gas_used` of `0` removes any existing entry (or is a no-op if absent).
    pub fn set_gas_used(&mut self, edge_id: String, gas_used: u64) {
        if gas_used == 0 {
            let _ = self.remove_gas_used(&edge_id);
            return;
        }
        let idx = Self::shard_index(&edge_id);
        if self.gas_shards[idx].get(&edge_id).copied() == Some(gas_used) {
            return;
        }
        if Arc::make_mut(&mut self.gas_shards[idx])
            .insert(edge_id, gas_used)
            .is_none()
        {
            self.gas_len += 1;
        }
    }

    /// Removes the recorded `gas_used` entry for `edge_id` if present (no shard clone if absent).
    pub fn remove_gas_used(&mut self, edge_id: &str) -> Option<u64> {
        let idx = Self::shard_index(edge_id);
        if !self.gas_shards[idx].contains_key(edge_id) {
            return None;
        }
        let prev = Arc::make_mut(&mut self.gas_shards[idx]).remove(edge_id);
        if prev.is_some() {
            self.gas_len -= 1;
        }
        prev
    }

    /// Applies batch CoW `gas_used` updates (applies `removals` before `upserts` so recovered
    /// edges appearing in both keep their new positive gas; `0` in `upserts` clears the entry).
    pub fn apply_gas_updates(
        &mut self,
        upserts: impl IntoIterator<Item = (String, u64)>,
        removals: impl IntoIterator<Item = String>,
    ) {
        for edge_id in removals {
            let _ = self.remove_gas_used(&edge_id);
        }
        for (edge_id, gas_used) in upserts {
            self.set_gas_used(edge_id, gas_used);
        }
    }

    /// Number of edges with a positive recorded `gas_used` entry.
    #[inline]
    pub fn gas_len(&self) -> usize {
        self.gas_len
    }

    #[inline]
    pub fn get(&self, edge_id: &str) -> Option<&EdgeQuoteEntry> {
        self.shards[Self::shard_index(edge_id)].get(edge_id)
    }

    #[inline]
    pub fn contains_key(&self, edge_id: &str) -> bool {
        self.shards[Self::shard_index(edge_id)].contains_key(edge_id)
    }

    #[inline]
    pub fn len(&self) -> usize {
        self.len
    }

    #[inline]
    pub fn is_empty(&self) -> bool {
        self.len == 0
    }

    /// Returns the number of shards that are pointer-identical (`Arc::ptr_eq`) with `other`.
    pub fn shared_shard_count(&self, other: &Self) -> usize {
        self.shards
            .iter()
            .zip(other.shards.iter())
            .filter(|(a, b)| Arc::ptr_eq(a, b))
            .count()
    }

    /// Returns `true` when `shard_idx` shares the exact same `Arc` allocation in both maps.
    #[inline]
    pub fn shard_ptr_eq(&self, other: &Self, shard_idx: usize) -> bool {
        shard_idx < QUOTE_SHARD_COUNT && Arc::ptr_eq(&self.shards[shard_idx], &other.shards[shard_idx])
    }

    /// Returns the number of gas shards that are pointer-identical (`Arc::ptr_eq`) with `other`.
    pub fn shared_gas_shard_count(&self, other: &Self) -> usize {
        self.gas_shards
            .iter()
            .zip(other.gas_shards.iter())
            .filter(|(a, b)| Arc::ptr_eq(a, b))
            .count()
    }

    /// Returns `true` when gas `shard_idx` shares the exact same `Arc` allocation in both maps.
    #[inline]
    pub fn gas_shard_ptr_eq(&self, other: &Self, shard_idx: usize) -> bool {
        shard_idx < QUOTE_SHARD_COUNT
            && Arc::ptr_eq(&self.gas_shards[shard_idx], &other.gas_shards[shard_idx])
    }

    pub fn iter(&self) -> ShardedQuoteIter<'_> {
        ShardedQuoteIter {
            shards: self.shards.iter(),
            current: None,
        }
    }

    pub fn keys(&self) -> impl Iterator<Item = &String> {
        self.iter().map(|(k, _)| k)
    }

    pub fn to_btree_map(&self) -> BTreeMap<String, EdgeQuoteEntry> {
        self.iter().map(|(k, v)| (k.clone(), *v)).collect()
    }
}

impl Default for ShardedQuoteMap {
    fn default() -> Self {
        Self::new()
    }
}

impl PartialEq for ShardedQuoteMap {
    fn eq(&self, other: &Self) -> bool {
        if self.len != other.len || self.gas_len != other.gas_len {
            return false;
        }
        for (a, b) in self.shards.iter().zip(other.shards.iter()) {
            if Arc::ptr_eq(a, b) {
                continue;
            }
            if a != b {
                return false;
            }
        }
        if self.gas_len == 0 {
            return true;
        }
        for (a, b) in self.gas_shards.iter().zip(other.gas_shards.iter()) {
            if Arc::ptr_eq(a, b) {
                continue;
            }
            if a != b {
                return false;
            }
        }
        true
    }
}

impl Eq for ShardedQuoteMap {}

impl fmt::Debug for ShardedQuoteMap {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        if self.len <= 16 && self.gas_len == 0 {
            let mut m = f.debug_map();
            for (k, v) in self.iter() {
                m.entry(k, v);
            }
            m.finish()
        } else {
            let non_empty_shards = self.shards.iter().filter(|s| !s.is_empty()).count();
            f.debug_struct("ShardedQuoteMap")
                .field("len", &self.len)
                .field("non_empty_shards", &non_empty_shards)
                .field("gas_len", &self.gas_len)
                .finish()
        }
    }
}

impl FromIterator<(String, EdgeQuoteEntry)> for ShardedQuoteMap {
    fn from_iter<T: IntoIterator<Item = (String, EdgeQuoteEntry)>>(iter: T) -> Self {
        let mut buckets: Vec<Option<BTreeMap<String, EdgeQuoteEntry>>> =
            (0..QUOTE_SHARD_COUNT).map(|_| None).collect();
        let mut len = 0usize;
        for (k, v) in iter {
            let idx = Self::shard_index(&k);
            if buckets[idx]
                .get_or_insert_with(BTreeMap::new)
                .insert(k, v)
                .is_none()
            {
                len += 1;
            }
        }
        if len == 0 {
            return Self::new();
        }
        let empty = Arc::new(BTreeMap::new());
        let shards: Vec<Arc<BTreeMap<String, EdgeQuoteEntry>>> = buckets
            .into_iter()
            .map(|slot| match slot {
                Some(m) => Arc::new(m),
                None => Arc::clone(&empty),
            })
            .collect();
        Self {
            shards: shards.into_boxed_slice(),
            len,
            gas_shards: Self::empty_gas_shards(),
            gas_len: 0,
        }
    }
}

/// Zero-allocation iterator over all `(edge_id, quote)` entries in a [`ShardedQuoteMap`].
pub struct ShardedQuoteIter<'a> {
    shards: std::slice::Iter<'a, Arc<BTreeMap<String, EdgeQuoteEntry>>>,
    current: Option<std::collections::btree_map::Iter<'a, String, EdgeQuoteEntry>>,
}

impl<'a> Iterator for ShardedQuoteIter<'a> {
    type Item = (&'a String, &'a EdgeQuoteEntry);

    fn next(&mut self) -> Option<Self::Item> {
        loop {
            if let Some(ref mut cur) = self.current {
                if let Some(item) = cur.next() {
                    return Some(item);
                }
            }
            let next_shard = self.shards.next()?;
            if !next_shard.is_empty() {
                self.current = Some(next_shard.iter());
            }
        }
    }
}

impl<'a> IntoIterator for &'a ShardedQuoteMap {
    type Item = (&'a String, &'a EdgeQuoteEntry);
    type IntoIter = ShardedQuoteIter<'a>;

    fn into_iter(self) -> Self::IntoIter {
        self.iter()
    }
}

/// Per-block quote overlay constructed off the hot path and published atomically.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct QuoteOverlay {
    pub block_number: u64,
    pub block_hash: B256,
    /// Logically complete active quote view for `block_number` (`P0-01`).
    pub quotes: ShardedQuoteMap,
    /// Edges updated or newly added on this block.
    pub changed_edge_ids: BTreeSet<String>,
    /// Edges removed or disabled on this block.
    pub removed_edge_ids: BTreeSet<String>,
    pub disabled_edge_ids: BTreeSet<String>,
    pub token_to_weth_ratios: BTreeMap<Address, TokenMarkRate>,
    pub force_refresh_edge_ids: BTreeSet<String>,
}

impl QuoteOverlay {
    /// Returns the measured positive execution `gas_used` for `edge_id`, if recorded.
    #[inline]
    pub fn edge_gas_used(&self, edge_id: &str) -> Option<u64> {
        self.quotes.gas_used(edge_id)
    }
}

/// Immutable canonical block execution snapshot published via `ArcSwap<BlockSnapshot>`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BlockSnapshot {
    pub execution_epoch: u64,
    pub graph_generation: u64,
    pub block_number: u64,
    pub block_hash: B256,
    pub parent_hash: B256,
    pub timestamp_sec: u64,
    pub base_fee_per_gas_wei: u128,
    pub next_base_fee_wei: u128,
    pub gas_limit: u64,
    pub gas_used: u64,
    /// Zero-copy cross-block static topology (R-28).
    pub static_topology: Arc<StaticTopology>,
    /// Incremental per-block quote overlay published atomically.
    pub quote_overlay: Arc<QuoteOverlay>,
}

impl BlockSnapshot {
    /// Produces the next block snapshot reusing `Arc<StaticTopology>` zero-copy (`Arc::ptr_eq`).
    #[allow(clippy::too_many_arguments)]
    pub fn advance_with_overlay(
        &self,
        execution_epoch: u64,
        graph_generation: u64,
        block_number: u64,
        block_hash: B256,
        parent_hash: B256,
        timestamp_sec: u64,
        base_fee_per_gas_wei: u128,
        next_base_fee_wei: u128,
        gas_limit: u64,
        gas_used: u64,
        quote_overlay: Arc<QuoteOverlay>,
    ) -> Self {
        Self {
            execution_epoch,
            graph_generation,
            block_number,
            block_hash,
            parent_hash,
            timestamp_sec,
            base_fee_per_gas_wei,
            next_base_fee_wei,
            gas_limit,
            gas_used,
            static_topology: Arc::clone(&self.static_topology),
            quote_overlay,
        }
    }
}

/// Lock-free process-wide authority for the active canonical `BlockSnapshot` (`ArcSwap`).
pub struct BlockSnapshotStore {
    current: ArcSwap<BlockSnapshot>,
}

impl BlockSnapshotStore {
    pub fn new(initial: Arc<BlockSnapshot>) -> Self {
        Self {
            current: ArcSwap::from(initial),
        }
    }

    #[inline]
    pub fn load(&self) -> Arc<BlockSnapshot> {
        self.current.load_full()
    }

    /// Atomically swaps in a new `BlockSnapshot` built on a background worker thread.
    #[inline]
    pub fn publish(&self, next: Arc<BlockSnapshot>) -> Arc<BlockSnapshot> {
        self.current.swap(next)
    }
}
