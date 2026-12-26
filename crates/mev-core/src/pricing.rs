//! Wave R2 L0 `effective-mid` incremental pricing & `price-continuation` skeleton (`mev-core::pricing`).

#![forbid(unsafe_code)]

use std::collections::BTreeSet;
use std::sync::Arc;

use alloy_primitives::B256;
use mev_contracts::{BlockSnapshot, QuoteOverlay};

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct IncrementalPricingOutcome {
    pub block_number: u64,
    pub block_hash: B256,
    pub repriced_edge_count: usize,
    pub force_refreshed_edge_ids: BTreeSet<String>,
    /// R-25 invariant: dynamic self-heal force-refreshes MUST NEVER mutate L0 continuation fingerprint.
    pub continuation_identity_unchanged: bool,
}

/// Publishes a new per-block `QuoteOverlay` while reusing `Arc<StaticTopology>` zero-copy (R-28).
#[allow(clippy::too_many_arguments)]
pub fn build_next_block_snapshot(
    prev: &BlockSnapshot,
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
    overlay: Arc<QuoteOverlay>,
) -> Arc<BlockSnapshot> {
    Arc::new(prev.advance_with_overlay(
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
        overlay,
    ))
}
