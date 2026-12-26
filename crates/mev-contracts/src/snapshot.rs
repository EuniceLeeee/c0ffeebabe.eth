//! R-28: Lock-free immutable `ArcSwap<BlockSnapshot>` strictly splitting cross-block
//! zero-copy `Arc<StaticTopology>` (178k static edges) from incremental per-block `Arc<QuoteOverlay>`.

#![forbid(unsafe_code)]

use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

use alloy_primitives::{Address, B256, U256};
use arc_swap::ArcSwap;
use serde::{Deserialize, Serialize};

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
}

impl StaticTopology {
    pub fn build(
        chain_id: u64,
        l1_family_fingerprint: impl Into<String>,
        runtime_input_edge_sha256: B256,
        edges: Vec<StaticEdgeRecord>,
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
        Arc::new(Self {
            chain_id,
            l1_family_fingerprint: l1_family_fingerprint.into(),
            runtime_input_edge_sha256,
            edges,
            edge_index_by_id,
            edges_by_pool,
            standby_edge_ids,
        })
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

/// Per-block incremental quote overlay constructed off the hot path and published atomically.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct QuoteOverlay {
    pub block_number: u64,
    pub block_hash: B256,
    pub quotes: BTreeMap<String, EdgeQuoteEntry>,
    pub disabled_edge_ids: BTreeSet<String>,
    pub token_to_weth_ratios: BTreeMap<Address, (U256, U256)>,
    pub force_refresh_edge_ids: BTreeSet<String>,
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
