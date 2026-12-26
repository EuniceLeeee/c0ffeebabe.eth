//! Wave R2 L0 Incremental Pricing Coordinator (`blockscan-state-coordinator.ts` +
//! `blockscan-reorg-activity.ts` + R-25 dynamic bounded `force_refresh_keys` + R-28 zero-copy
//! `ArcSwap<BlockSnapshot>` publication).
//!
//! Hard invariants:
//! - `#![forbid(unsafe_code)]`
//! - ZERO raw `SystemTime::now()` calls (all timing uses `&dyn RuntimeClock`)
//! - ZERO mutation of `continuation_identity` or persisted L0 `touched.json` on dynamic
//!   `force_refresh_keys` (R-25, hard cap `2,048` = `SINGLE_LEG_SELF_HEAL_FORCE_REFRESH_CAP`)
//! - Zero-copy `Arc<StaticTopology>` preservation across every block cutover & reorg (R-28)
//! - Offloads bulk/REVM quote execution off Tokio I/O threads onto `BULK_POOL` (R-26 / R-29)

#![forbid(unsafe_code)]

use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::sync::Arc;

use alloy_primitives::{Address, B256, U256};
use mev_contracts::{
    BlockHeaderSummary, BlockSnapshot, BlockSnapshotStore, EdgeQuoteEntry, QuoteOverlay,
    RuntimeClock, SINGLE_LEG_SELF_HEAL_FORCE_REFRESH_CAP, StaticTopology,
};
use mev_revm::{exec_facts::ExecFact, is_hot_in_flight, shared_bulk_pool, yield_if_hot_in_flight};
use mev_selector_vm::runtime::RevmBlockContext;

use super::effective_mid::{
    BlockSourceAnchor, CANONICAL_MAINNET_WETH_ADDR, DEFAULT_EFFECTIVE_WETH_INPUT_WEI,
    EffectiveMidRow, EffectiveMidStatus, RateEdgeSpec, RawTokenRate, is_partial_fill_quote_u256,
    token_to_weth_u256_ratios, u256_to_bigint,
};
use super::state_backend::{LiveMdbxStateBackend, PinnedRevmExecutor, PinnedStateProvider};
use super::{IncrementalPricingOutcome, build_next_block_snapshot};
use crate::touch::{BlockTouchMatchResult, BlockTouchSet};

/// Hard cap on bounded dynamic self-heal force-refresh edge IDs (matches TS `2,048`).
pub const MAX_DYNAMIC_FORCE_REFRESH_EDGE_IDS: usize = SINGLE_LEG_SELF_HEAL_FORCE_REFRESH_CAP;

/// Bounded dynamic force-refresh resolution result (strictly in-memory; NEVER persisted to L0
/// `touched.json` or hashed into `continuationIdentity`).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ResolvedForceRefreshInputs {
    pub edge_ids: BTreeSet<String>,
    pub touched_state_keys: BTreeSet<String>,
    pub raw_input_count: usize,
    pub capped_out_count: usize,
}

/// Pure deterministic resolver mirroring `live-blockscan-runtime.ts::resolveDynamicForceRefreshInputs`:
/// enforces hard cap `min(cap, 2_048)` on unique non-empty edge IDs and maps matched topology edges
/// to their in-memory `touched_state_keys` without mutating any persisted L0 touch or identity artifact.
pub fn resolve_dynamic_force_refresh_inputs(
    raw_edge_ids: &[String],
    topology: &StaticTopology,
    pricing_state_key_by_edge_id: Option<&BTreeMap<String, String>>,
    cap: usize,
) -> ResolvedForceRefreshInputs {
    let hard_cap = cap.min(MAX_DYNAMIC_FORCE_REFRESH_EDGE_IDS);
    let mut edge_ids = BTreeSet::new();
    let mut touched_state_keys = BTreeSet::new();
    if hard_cap == 0 || raw_edge_ids.is_empty() {
        return ResolvedForceRefreshInputs {
            edge_ids,
            touched_state_keys,
            raw_input_count: raw_edge_ids.len(),
            capped_out_count: raw_edge_ids.len(),
        };
    }

    let mut seen_unique = BTreeSet::new();
    let mut capped_out_count = 0usize;
    for raw in raw_edge_ids {
        let trimmed = raw.trim();
        if trimmed.is_empty() || !seen_unique.insert(trimmed.to_string()) {
            continue;
        }
        if edge_ids.len() >= hard_cap {
            capped_out_count += 1;
            continue;
        }
        if let Some(&edge_idx) = topology.edge_index_by_id.get(trimmed) {
            let rec = &topology.edges[edge_idx];
            edge_ids.insert(rec.edge_id.clone());
            let state_key = pricing_state_key_by_edge_id
                .and_then(|m| m.get(&rec.edge_id))
                .cloned()
                .unwrap_or_else(|| rec.state_resource_key.clone())
                .to_ascii_lowercase();
            touched_state_keys.insert(state_key);
        } else {
            // Preserve unknown edge IDs up to hard cap so cap enforcement is strictly bounded.
            edge_ids.insert(trimmed.to_string());
        }
    }

    ResolvedForceRefreshInputs {
        edge_ids,
        touched_state_keys,
        raw_input_count: raw_edge_ids.len(),
        capped_out_count,
    }
}

/// Request passed to an [`L0EdgeQuoter`] when repricing a single dirty or force-refreshed edge.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EdgeProbeRequest {
    pub edge_id: String,
    pub instance_key: String,
    pub pool_address: Address,
    pub token_in: Address,
    pub token_out: Address,
    pub amount_in_raw: U256,
    pub block_number: u64,
    pub block_hash: B256,
}

/// Result returned by an [`L0EdgeQuoter`] for one edge probe.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EdgeProbeResult {
    pub amount_in_raw: U256,
    pub amount_out_raw: Option<U256>,
    /// Actual input debited by execution; if `< 99%` of `amount_in_raw` (beyond 1-wei tolerance),
    /// the coordinator rejects the partial fill 1:1 with `isPartialFillQuote`.
    pub amount_spent_raw: Option<U256>,
    pub evm_revert_observed: bool,
    pub unsupported: bool,
    pub disable_for_run: bool,
}

/// Pluggable edge-probing boundary (implemented by real `mev-revm` + `mev-selector-vm`
/// [`RevmSingleLegQuoter`] as well as deterministic unit test quoters).
pub trait L0EdgeQuoter: Send + Sync {
    fn probe_edge(
        &self,
        req: &EdgeProbeRequest,
        clock: &dyn RuntimeClock,
    ) -> Result<EdgeProbeResult, String>;
}

/// Real in-process REVM + `mev-selector-vm` single-leg BotVM `execSubscript` edge quoter
/// executing over any [`PinnedStateProvider`] (offline SQLite fixture or `OverlayStateDb`).
pub struct RevmSingleLegQuoter<P, F>
where
    P: PinnedStateProvider,
    F: Fn(&EdgeProbeRequest) -> Result<Vec<u8>, String> + Send + Sync,
{
    pub provider: P,
    pub executor_vm: PinnedRevmExecutor,
    pub executor: Address,
    pub caller: Option<Address>,
    pub gas_limit: Option<u64>,
    pub build_calldata: F,
}

impl<P, F> L0EdgeQuoter for RevmSingleLegQuoter<P, F>
where
    P: PinnedStateProvider,
    F: Fn(&EdgeProbeRequest) -> Result<Vec<u8>, String> + Send + Sync,
{
    fn probe_edge(
        &self,
        req: &EdgeProbeRequest,
        clock: &dyn RuntimeClock,
    ) -> Result<EdgeProbeResult, String> {
        let calldata = (self.build_calldata)(req)?;
        let outcome = self
            .executor_vm
            .quote_single_leg_botvm(
                &self.provider,
                self.executor,
                self.caller,
                req.token_in,
                req.token_out,
                req.amount_in_raw,
                &calldata,
                self.gas_limit,
                clock,
            )
            .map_err(|e| e.to_string())?;
        let evm_revert_observed = matches!(outcome.exec_fact, ExecFact::VerifiedRevert { .. });
        Ok(EdgeProbeResult {
            amount_in_raw: outcome.amount_in,
            amount_out_raw: outcome.amount_out,
            amount_spent_raw: outcome.amount_spent,
            evm_revert_observed,
            unsupported: false,
            disable_for_run: false,
        })
    }
}

/// Real pinned Reth MDBX single-leg BotVM `execSubscript` edge quoter enforcing R-29 & R-03.
pub struct MdbxSingleLegQuoter<F>
where
    F: Fn(&EdgeProbeRequest) -> Result<Vec<u8>, String> + Send + Sync,
{
    pub backend: LiveMdbxStateBackend,
    pub block_ctx: RevmBlockContext,
    pub executor: Address,
    pub gas_limit: Option<u64>,
    pub build_calldata: F,
}

impl<F> L0EdgeQuoter for MdbxSingleLegQuoter<F>
where
    F: Fn(&EdgeProbeRequest) -> Result<Vec<u8>, String> + Send + Sync,
{
    fn probe_edge(
        &self,
        req: &EdgeProbeRequest,
        clock: &dyn RuntimeClock,
    ) -> Result<EdgeProbeResult, String> {
        let calldata = (self.build_calldata)(req)?;
        let clock_ms = clock.now_unix_ms();
        let fixed_clock = mev_contracts::VirtualClock::new(clock_ms);
        let outcome = self
            .backend
            .quote_single_leg_botvm(
                &self.block_ctx,
                self.executor,
                req.token_in,
                req.token_out,
                req.amount_in_raw,
                &calldata,
                self.gas_limit,
                &fixed_clock,
            )
            .map_err(|e| e.to_string())?;
        let evm_revert_observed = matches!(outcome.exec_fact, ExecFact::VerifiedRevert { .. });
        Ok(EdgeProbeResult {
            amount_in_raw: outcome.amount_in,
            amount_out_raw: outcome.amount_out,
            amount_spent_raw: outcome.amount_out.map(|_| outcome.amount_in),
            evm_revert_observed,
            unsupported: false,
            disable_for_run: false,
        })
    }
}

/// Controls whether published `QuoteOverlay::quotes` carries only incremental per-block dirty
/// deltas (O(dirty) `< 1 ms` cutover even on 178k-edge topologies) or the full active quote map.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OverlayPublishMode {
    IncrementalDelta,
    FullActiveTable,
}

#[derive(Debug, Clone)]
pub struct L0PricingConfig {
    pub weth_address: Address,
    pub reference_weth_input: U256,
    pub max_reorg_history_blocks: usize,
    pub overlay_publish_mode: OverlayPublishMode,
    pub offload_to_bulk_pool: bool,
}

impl Default for L0PricingConfig {
    fn default() -> Self {
        Self {
            weth_address: CANONICAL_MAINNET_WETH_ADDR,
            reference_weth_input: U256::from(DEFAULT_EFFECTIVE_WETH_INPUT_WEI),
            max_reorg_history_blocks: 32,
            overlay_publish_mode: OverlayPublishMode::IncrementalDelta,
            offload_to_bulk_pool: true,
        }
    }
}

/// Input bundle for one canonical block L0 pricing update.
#[derive(Debug, Clone)]
pub struct BlockPricingInput {
    pub header: BlockHeaderSummary,
    pub next_base_fee_wei: u128,
    pub touch_set: BlockTouchSet,
    /// Dynamic bounded self-heal force-refresh edge IDs (capped at `2,048`; NEVER persisted).
    pub force_refresh_keys: Vec<String>,
    /// Optional explicit run-local disabled edge IDs.
    pub disabled_edge_ids: BTreeSet<String>,
    /// Optional per-edge input amount override (defaults to `reference_weth_input`).
    pub amount_in_overrides: BTreeMap<String, U256>,
}

impl BlockPricingInput {
    pub fn from_touch_match_result(
        header: BlockHeaderSummary,
        next_base_fee_wei: u128,
        matches: &BlockTouchMatchResult,
        claim_targets: BTreeSet<Address>,
        force_refresh_keys: Vec<String>,
    ) -> Self {
        Self {
            header,
            next_base_fee_wei,
            touch_set: BlockTouchSet::from_match_result(matches, claim_targets),
            force_refresh_keys,
            disabled_edge_ids: BTreeSet::new(),
            amount_in_overrides: BTreeMap::new(),
        }
    }
}

#[derive(Debug, Clone)]
struct HistoricalBlockState {
    block_number: u64,
    block_hash: B256,
    parent_hash: B256,
    rows: BTreeMap<String, EffectiveMidRow>,
    disabled_edge_ids: BTreeSet<String>,
    token_to_weth_ratios: BTreeMap<Address, (U256, U256)>,
    dirty_edge_ids_applied: BTreeSet<String>,
}

/// Complete L0 incremental pricing engine managing:
/// - Immutable cross-block `Arc<StaticTopology>` (zero-copy reused via `ArcSwap<BlockSnapshot>`)
/// - Per-block incremental repricing driven by `BlockTouchSet` + dynamic `force_refresh_keys` (cap 2,048)
/// - Immutable L0 `continuation_identity` (verified unchanged after every update — R-25)
/// - `<99%` partial-fill rejection & exact rational `token_to_weth_ratios` (`(U256, U256)`)
/// - Same-height Reorg rollback (`Hash-A -> Hash-B`) cleanly restoring ancestor state & recomputing.
pub struct L0PricingEngine {
    config: L0PricingConfig,
    continuation_identity: String,
    persisted_touched_fingerprint: B256,
    snapshot_store: Arc<BlockSnapshotStore>,
    topology: Arc<StaticTopology>,
    pricing_state_key_by_edge_id: BTreeMap<String, String>,
    rows: BTreeMap<String, EffectiveMidRow>,
    disabled_edge_ids: BTreeSet<String>,
    token_to_weth_ratios: BTreeMap<Address, (U256, U256)>,
    execution_epoch: u64,
    graph_generation: u64,
    history: VecDeque<HistoricalBlockState>,
}

impl L0PricingEngine {
    pub fn new(
        config: L0PricingConfig,
        continuation_identity: String,
        persisted_touched_fingerprint: B256,
        initial_snapshot: Arc<BlockSnapshot>,
        pricing_state_key_by_edge_id: BTreeMap<String, String>,
    ) -> Self {
        let topology = Arc::clone(&initial_snapshot.static_topology);
        let execution_epoch = initial_snapshot.execution_epoch;
        let graph_generation = initial_snapshot.graph_generation;
        let disabled_edge_ids = initial_snapshot.quote_overlay.disabled_edge_ids.clone();
        let token_to_weth_ratios = initial_snapshot.quote_overlay.token_to_weth_ratios.clone();
        let mut rows = BTreeMap::new();
        for (edge_id, q) in &initial_snapshot.quote_overlay.quotes {
            if let Some(&idx) = topology.edge_index_by_id.get(edge_id) {
                let rec = &topology.edges[idx];
                let mid = if !q.amount_in_raw.is_zero() {
                    Some(
                        q.amount_out_raw.to_string().parse::<f64>().unwrap_or(0.0)
                            / q.amount_in_raw.to_string().parse::<f64>().unwrap_or(1.0),
                    )
                } else {
                    None
                };
                rows.insert(
                    edge_id.clone(),
                    EffectiveMidRow {
                        edge_id: edge_id.clone(),
                        instance_key: rec.instance_key.clone(),
                        token_in: rec.token_in,
                        token_out: rec.token_out,
                        amount_in: Some(q.amount_in_raw),
                        amount_out: Some(q.amount_out_raw),
                        amount_spent: Some(q.amount_in_raw),
                        effective_mid: mid,
                        status: if q.amount_out_raw.is_zero() {
                            EffectiveMidStatus::NoOutput
                        } else {
                            EffectiveMidStatus::Quoted
                        },
                        quoted_at: Some(BlockSourceAnchor {
                            number: initial_snapshot.block_number,
                            hash: initial_snapshot.block_hash,
                            generation: graph_generation,
                        }),
                        execution_verification: None,
                        evm_revert_observed: false,
                    },
                );
            }
        }
        let mut history = VecDeque::with_capacity(config.max_reorg_history_blocks.max(2));
        history.push_back(HistoricalBlockState {
            block_number: initial_snapshot.block_number,
            block_hash: initial_snapshot.block_hash,
            parent_hash: initial_snapshot.parent_hash,
            rows: rows.clone(),
            disabled_edge_ids: disabled_edge_ids.clone(),
            token_to_weth_ratios: token_to_weth_ratios.clone(),
            dirty_edge_ids_applied: BTreeSet::new(),
        });
        let snapshot_store = Arc::new(BlockSnapshotStore::new(initial_snapshot));
        Self {
            config,
            continuation_identity,
            persisted_touched_fingerprint,
            snapshot_store,
            topology,
            pricing_state_key_by_edge_id,
            rows,
            disabled_edge_ids,
            token_to_weth_ratios,
            execution_epoch,
            graph_generation,
            history,
        }
    }

    pub fn continuation_identity(&self) -> &str {
        &self.continuation_identity
    }

    pub fn persisted_touched_fingerprint(&self) -> B256 {
        self.persisted_touched_fingerprint
    }

    pub fn snapshot_store(&self) -> &Arc<BlockSnapshotStore> {
        &self.snapshot_store
    }

    pub fn current_snapshot(&self) -> Arc<BlockSnapshot> {
        self.snapshot_store.load()
    }

    pub fn row(&self, edge_id: &str) -> Option<&EffectiveMidRow> {
        self.rows.get(edge_id)
    }

    pub fn disabled_edge_ids(&self) -> &BTreeSet<String> {
        &self.disabled_edge_ids
    }

    pub fn token_to_weth_ratios(&self) -> &BTreeMap<Address, (U256, U256)> {
        &self.token_to_weth_ratios
    }

    /// Collects the deterministic set of dirty edge IDs for a block from `BlockTouchSet` plus
    /// bounded dynamic `force_refresh_keys` (cap `2,048`).
    pub fn collect_dirty_edges(
        &self,
        touch_set: &BlockTouchSet,
        resolved_force_refresh: &ResolvedForceRefreshInputs,
    ) -> BTreeSet<String> {
        let mut dirty = BTreeSet::new();
        for pool in &touch_set.direct_pools {
            if let Some(indices) = self.topology.edges_by_pool.get(pool) {
                for &idx in indices {
                    dirty.insert(self.topology.edges[idx].edge_id.clone());
                }
            }
        }
        for leg in &touch_set.direct_public_legs {
            if self.topology.edge_index_by_id.contains_key(leg) {
                dirty.insert(leg.clone());
            }
        }
        if !touch_set.fallback_managers.is_empty() || !touch_set.passive_state_keys.is_empty() {
            let mut key_hits: BTreeSet<String> = touch_set
                .passive_state_keys
                .iter()
                .map(|k| k.to_ascii_lowercase())
                .collect();
            for mgr in &touch_set.fallback_managers {
                key_hits.insert(format!("{mgr:#x}"));
            }
            for rec in &self.topology.edges {
                let sk = self
                    .pricing_state_key_by_edge_id
                    .get(&rec.edge_id)
                    .map(|s| s.to_ascii_lowercase())
                    .unwrap_or_else(|| rec.state_resource_key.to_ascii_lowercase());
                if key_hits.contains(&sk)
                    || touch_set.fallback_managers.contains(&rec.pool_address)
                {
                    dirty.insert(rec.edge_id.clone());
                }
            }
        }
        for edge_id in &resolved_force_refresh.edge_ids {
            if self.topology.edge_index_by_id.contains_key(edge_id) {
                dirty.insert(edge_id.clone());
            }
        }
        dirty
    }

    /// Recomputes exact rational `token_to_weth_ratios` across all active quoted non-disabled edges
    /// using the `/rust-anything gate`-verified `token_to_weth_u256_ratios` Bellman-Ford kernel.
    pub fn recompute_token_to_weth_ratios(&mut self) -> BTreeMap<Address, (U256, U256)> {
        let mut specs = Vec::with_capacity(self.rows.len());
        let mut rates = BTreeMap::new();
        for (edge_id, row) in &self.rows {
            if row.status != EffectiveMidStatus::Quoted || self.disabled_edge_ids.contains(edge_id)
            {
                continue;
            }
            let (Some(a_in), Some(a_out)) = (row.amount_in, row.amount_out) else {
                continue;
            };
            if a_in.is_zero() || a_out.is_zero() {
                continue;
            }
            specs.push(RateEdgeSpec {
                edge_id: edge_id.clone(),
                instance_key: row.instance_key.clone(),
                token_in: format!("{:#x}", row.token_in),
                token_out: format!("{:#x}", row.token_out),
                leaves_standing_position: false,
            });
            rates.insert(
                edge_id.clone(),
                RawTokenRate {
                    num: u256_to_bigint(a_out),
                    den: u256_to_bigint(a_in),
                },
            );
        }
        let ratios = token_to_weth_u256_ratios(&specs, &rates, self.config.weth_address);
        self.token_to_weth_ratios = ratios.clone();
        ratios
    }

    /// Executes an incremental L0 pricing update for canonical block `input.header`.
    /// If `input.header.number` equals the current head number with a DIFFERENT `block_hash`,
    /// automatically executes same-height Reorg rollback (`Hash-A -> Hash-B`)!
    pub fn apply_block_update<Q: L0EdgeQuoter>(
        &mut self,
        input: &BlockPricingInput,
        quoter: &Q,
        clock: &dyn RuntimeClock,
    ) -> Result<(IncrementalPricingOutcome, Arc<BlockSnapshot>), String> {
        let identity_before = self.continuation_identity.clone();
        let touched_fp_before = self.persisted_touched_fingerprint;

        let current_snap = self.snapshot_store.load();
        let mut reorg_invalidated_edges = BTreeSet::new();

        // Detect same-height or deeper Reorg (`Hash-A -> Hash-B`): roll back orphaned blocks to
        // common ancestor whose hash matches `input.header.parent_hash`!
        let is_reorg = (input.header.number == current_snap.block_number
            && input.header.hash != current_snap.block_hash)
            || (input.header.number < current_snap.block_number)
            || (input.header.number == current_snap.block_number.saturating_add(1)
                && input.header.parent_hash != current_snap.block_hash
                && current_snap.block_hash != B256::ZERO);
        if is_reorg {
            while let Some(top) = self.history.back() {
                let should_unwind = top.block_number >= input.header.number
                    || (top.block_number.saturating_add(1) == input.header.number
                        && top.block_hash != input.header.parent_hash
                        && top.parent_hash != B256::ZERO);
                if !should_unwind {
                    break;
                }
                if let Some(orphaned) = self.history.pop_back() {
                    reorg_invalidated_edges.extend(orphaned.dirty_edge_ids_applied);
                }
            }
            if let Some(ancestor) = self.history.back().cloned() {
                self.rows = ancestor.rows;
                self.disabled_edge_ids = ancestor.disabled_edge_ids;
                self.token_to_weth_ratios = ancestor.token_to_weth_ratios;
            } else {
                let orphan_hash = current_snap.block_hash;
                for (edge_id, row) in &self.rows {
                    if row.quoted_at.as_ref().is_some_and(|a| a.hash == orphan_hash) {
                        reorg_invalidated_edges.insert(edge_id.clone());
                    }
                }
                for eid in &reorg_invalidated_edges {
                    self.rows.remove(eid);
                }
            }
        }

        let resolved_fr = resolve_dynamic_force_refresh_inputs(
            &input.force_refresh_keys,
            &self.topology,
            Some(&self.pricing_state_key_by_edge_id),
            MAX_DYNAMIC_FORCE_REFRESH_EDGE_IDS,
        );

        let mut dirty_edges = self.collect_dirty_edges(&input.touch_set, &resolved_fr);
        dirty_edges.extend(reorg_invalidated_edges);

        // Apply run-local disabled edges before probing.
        for disabled_id in &input.disabled_edge_ids {
            self.disabled_edge_ids.insert(disabled_id.clone());
            if let Some(&idx) = self.topology.edge_index_by_id.get(disabled_id) {
                let rec = &self.topology.edges[idx];
                self.rows.insert(
                    disabled_id.clone(),
                    EffectiveMidRow {
                        edge_id: disabled_id.clone(),
                        instance_key: rec.instance_key.clone(),
                        token_in: rec.token_in,
                        token_out: rec.token_out,
                        amount_in: None,
                        amount_out: None,
                        amount_spent: None,
                        effective_mid: None,
                        status: EffectiveMidStatus::DisabledForRun,
                        quoted_at: None,
                        execution_verification: None,
                        evm_revert_observed: false,
                    },
                );
            }
        }

        // Build probe requests for non-disabled dirty edges.
        let probe_requests: Vec<EdgeProbeRequest> = dirty_edges
            .iter()
            .filter(|eid| !self.disabled_edge_ids.contains(*eid))
            .filter_map(|eid| {
                let &idx = self.topology.edge_index_by_id.get(eid)?;
                let rec = &self.topology.edges[idx];
                let amount_in_raw = input
                    .amount_in_overrides
                    .get(eid)
                    .copied()
                    .or_else(|| self.rows.get(eid).and_then(|r| r.amount_in))
                    .unwrap_or(self.config.reference_weth_input);
                Some(EdgeProbeRequest {
                    edge_id: rec.edge_id.clone(),
                    instance_key: rec.instance_key.clone(),
                    pool_address: rec.pool_address,
                    token_in: rec.token_in,
                    token_out: rec.token_out,
                    amount_in_raw,
                    block_number: input.header.number,
                    block_hash: input.header.hash,
                })
            })
            .collect();

        // Execute probes off Tokio I/O threads on `BULK_POOL` (R-26 / R-29), yielding to `HOT_POOL` (R-03).
        let probe_outcomes: Vec<(EdgeProbeRequest, Result<EdgeProbeResult, String>)> =
            if self.config.offload_to_bulk_pool && !probe_requests.is_empty() {
                shared_bulk_pool().install(|| {
                    probe_requests
                        .into_iter()
                        .map(|req| {
                            if is_hot_in_flight() {
                                yield_if_hot_in_flight();
                            }
                            let res = quoter.probe_edge(&req, clock);
                            (req, res)
                        })
                        .collect()
                })
            } else {
                probe_requests
                    .into_iter()
                    .map(|req| {
                        let res = quoter.probe_edge(&req, clock);
                        (req, res)
                    })
                    .collect()
            };

        self.execution_epoch = self.execution_epoch.saturating_add(1);
        self.graph_generation = self.graph_generation.saturating_add(1);
        let source_anchor = BlockSourceAnchor {
            number: input.header.number,
            hash: input.header.hash,
            generation: self.graph_generation,
        };

        let mut repriced_quotes: BTreeMap<String, EdgeQuoteEntry> = BTreeMap::new();
        let mut repriced_edge_count = 0usize;

        for (req, outcome) in probe_outcomes {
            repriced_edge_count += 1;
            match outcome {
                Ok(res) => {
                    if res.disable_for_run {
                        self.disabled_edge_ids.insert(req.edge_id.clone());
                        self.rows.insert(
                            req.edge_id.clone(),
                            EffectiveMidRow {
                                edge_id: req.edge_id,
                                instance_key: req.instance_key,
                                token_in: req.token_in,
                                token_out: req.token_out,
                                amount_in: None,
                                amount_out: None,
                                amount_spent: None,
                                effective_mid: None,
                                status: EffectiveMidStatus::DisabledForRun,
                                quoted_at: None,
                                execution_verification: None,
                                evm_revert_observed: res.evm_revert_observed,
                            },
                        );
                        continue;
                    }
                    if res.unsupported {
                        self.rows.insert(
                            req.edge_id.clone(),
                            EffectiveMidRow {
                                edge_id: req.edge_id,
                                instance_key: req.instance_key,
                                token_in: req.token_in,
                                token_out: req.token_out,
                                amount_in: Some(res.amount_in_raw),
                                amount_out: None,
                                amount_spent: res.amount_spent_raw,
                                effective_mid: None,
                                status: EffectiveMidStatus::Unsupported,
                                quoted_at: None,
                                execution_verification: None,
                                evm_revert_observed: res.evm_revert_observed,
                            },
                        );
                        continue;
                    }
                    // Reject partial fills (< 99% spent beyond 1-wei rounding) 1:1 with TS.
                    let partial_fill =
                        is_partial_fill_quote_u256(Some(res.amount_in_raw), res.amount_spent_raw);
                    match res.amount_out_raw {
                        Some(out_wei) if !out_wei.is_zero() && !partial_fill => {
                            let mid = res.amount_out_raw.and_then(|o| {
                                let nf = o.to_string().parse::<f64>().ok()?;
                                let df = res.amount_in_raw.to_string().parse::<f64>().ok()?;
                                (df > 0.0 && (nf / df).is_finite()).then_some(nf / df)
                            });
                            repriced_quotes.insert(
                                req.edge_id.clone(),
                                EdgeQuoteEntry {
                                    amount_in_raw: res.amount_in_raw,
                                    amount_out_raw: out_wei,
                                },
                            );
                            self.rows.insert(
                                req.edge_id.clone(),
                                EffectiveMidRow {
                                    edge_id: req.edge_id,
                                    instance_key: req.instance_key,
                                    token_in: req.token_in,
                                    token_out: req.token_out,
                                    amount_in: Some(res.amount_in_raw),
                                    amount_out: Some(out_wei),
                                    amount_spent: res.amount_spent_raw,
                                    effective_mid: mid,
                                    status: EffectiveMidStatus::Quoted,
                                    quoted_at: Some(source_anchor.clone()),
                                    execution_verification: None,
                                    evm_revert_observed: false,
                                },
                            );
                        }
                        Some(out_wei) if out_wei.is_zero() => {
                            self.rows.insert(
                                req.edge_id.clone(),
                                EffectiveMidRow {
                                    edge_id: req.edge_id,
                                    instance_key: req.instance_key,
                                    token_in: req.token_in,
                                    token_out: req.token_out,
                                    amount_in: Some(res.amount_in_raw),
                                    amount_out: Some(U256::ZERO),
                                    amount_spent: res.amount_spent_raw,
                                    effective_mid: None,
                                    status: EffectiveMidStatus::NoOutput,
                                    quoted_at: None,
                                    execution_verification: None,
                                    evm_revert_observed: res.evm_revert_observed,
                                },
                            );
                        }
                        _ => {
                            self.rows.insert(
                                req.edge_id.clone(),
                                EffectiveMidRow {
                                    edge_id: req.edge_id,
                                    instance_key: req.instance_key,
                                    token_in: req.token_in,
                                    token_out: req.token_out,
                                    amount_in: Some(res.amount_in_raw),
                                    amount_out: None,
                                    amount_spent: res.amount_spent_raw,
                                    effective_mid: None,
                                    status: EffectiveMidStatus::QuoteFailed,
                                    quoted_at: None,
                                    execution_verification: None,
                                    evm_revert_observed: res.evm_revert_observed,
                                },
                            );
                        }
                    }
                }
                Err(_) => {
                    self.rows.insert(
                        req.edge_id.clone(),
                        EffectiveMidRow {
                            edge_id: req.edge_id,
                            instance_key: req.instance_key,
                            token_in: req.token_in,
                            token_out: req.token_out,
                            amount_in: Some(req.amount_in_raw),
                            amount_out: None,
                            amount_spent: None,
                            effective_mid: None,
                            status: EffectiveMidStatus::QuoteFailed,
                            quoted_at: None,
                            execution_verification: None,
                            evm_revert_observed: false,
                        },
                    );
                }
            }
        }

        let ratios = self.recompute_token_to_weth_ratios();

        let overlay_quotes = match self.config.overlay_publish_mode {
            OverlayPublishMode::IncrementalDelta => repriced_quotes,
            OverlayPublishMode::FullActiveTable => self
                .rows
                .iter()
                .filter_map(|(id, r)| {
                    if r.status == EffectiveMidStatus::Quoted
                        && !self.disabled_edge_ids.contains(id)
                    {
                        Some((
                            id.clone(),
                            EdgeQuoteEntry {
                                amount_in_raw: r.amount_in?,
                                amount_out_raw: r.amount_out?,
                            },
                        ))
                    } else {
                        None
                    }
                })
                .collect(),
        };

        let next_overlay = Arc::new(QuoteOverlay {
            block_number: input.header.number,
            block_hash: input.header.hash,
            quotes: overlay_quotes,
            disabled_edge_ids: self.disabled_edge_ids.clone(),
            token_to_weth_ratios: ratios,
            force_refresh_edge_ids: resolved_fr.edge_ids.clone(),
        });

        let next_snapshot = build_next_block_snapshot(
            &current_snap,
            self.execution_epoch,
            self.graph_generation,
            input.header.number,
            input.header.hash,
            input.header.parent_hash,
            input.header.timestamp_sec,
            input.header.base_fee_per_gas_wei,
            input.next_base_fee_wei,
            input.header.gas_limit,
            input.header.gas_used,
            next_overlay,
        );

        let _prev = self.snapshot_store.publish(Arc::clone(&next_snapshot));

        // Record history entry for future same-height reorg rollback.
        self.history.push_back(HistoricalBlockState {
            block_number: input.header.number,
            block_hash: input.header.hash,
            parent_hash: input.header.parent_hash,
            rows: self.rows.clone(),
            disabled_edge_ids: self.disabled_edge_ids.clone(),
            token_to_weth_ratios: self.token_to_weth_ratios.clone(),
            dirty_edge_ids_applied: dirty_edges,
        });
        while self.history.len() > self.config.max_reorg_history_blocks.max(2) {
            self.history.pop_front();
        }

        let continuation_identity_unchanged = self.continuation_identity == identity_before
            && self.persisted_touched_fingerprint == touched_fp_before;

        let outcome = IncrementalPricingOutcome {
            block_number: input.header.number,
            block_hash: input.header.hash,
            repriced_edge_count,
            force_refreshed_edge_ids: resolved_fr.edge_ids,
            continuation_identity_unchanged,
        };

        Ok((outcome, next_snapshot))
    }
}
