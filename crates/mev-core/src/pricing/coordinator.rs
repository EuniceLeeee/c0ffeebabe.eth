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

use std::cmp::Ordering;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque};
use std::sync::Arc;

use alloy_primitives::{Address, B256, U256, U512};
use mev_contracts::{
    BlockHeaderSummary, BlockSnapshot, BlockSnapshotStore, EdgeQuoteEntry, QuoteOverlay,
    RuntimeClock, SINGLE_LEG_SELF_HEAL_FORCE_REFRESH_CAP, ShardedQuoteMap, StaticTopology,
    TokenMarkRate,
};
use mev_revm::{exec_facts::ExecFact, is_hot_in_flight, shared_bulk_pool, yield_if_hot_in_flight};
use mev_selector_vm::runtime::RevmBlockContext;
use num_bigint::BigInt;

use super::effective_mid::{
    BlockSourceAnchor, CANONICAL_MAINNET_WETH_ADDR, DEFAULT_EFFECTIVE_WETH_INPUT_WEI,
    EffectiveMidRow, EffectiveMidStatus, RawTokenRate, compare_rates, is_partial_fill_quote_u256,
    u256_to_bigint,
};
use super::state_backend::{LiveMdbxStateBackend, PinnedRevmExecutor, PinnedStateProvider};
use super::{IncrementalPricingOutcome, build_next_block_snapshot};
use crate::touch::{BlockTouchMatchResult, BlockTouchSet};

const NATIVE_ETH_ENTRY_ADDR: Address = Address::ZERO;

/// Zero-allocation conversion of `U256` to IEEE-754 `f64`.
#[inline]
fn u256_to_f64(v: U256) -> f64 {
    let limbs = v.as_limbs();
    let mut acc = limbs[3] as f64;
    acc = acc * 18_446_744_073_709_551_616.0 + (limbs[2] as f64);
    acc = acc * 18_446_744_073_709_551_616.0 + (limbs[1] as f64);
    acc * 18_446_744_073_709_551_616.0 + (limbs[0] as f64)
}

/// Zero-allocation stack rate for single-leg `(amount_out, amount_in)` edges with precomputed `f64`
/// fast-path ratio and exact stack `U512` cross-multiplication tie-breaker (1:1 with `compare_rates`).
#[derive(Debug, Clone, Copy)]
struct FastEdgeRate {
    approx_f64: f64,
    num: U256,
    den: U256,
}

impl FastEdgeRate {
    #[inline]
    fn new(num: U256, den: U256) -> Self {
        let nf = u256_to_f64(num);
        let df = u256_to_f64(den);
        let approx_f64 = if df > 0.0 { nf / df } else { f64::NAN };
        Self {
            approx_f64,
            num,
            den,
        }
    }

    #[inline]
    fn cmp_exact(&self, other: &Self) -> Ordering {
        if self.approx_f64.is_finite() && other.approx_f64.is_finite() {
            let diff = self.approx_f64 - other.approx_f64;
            let tol = (self.approx_f64 + other.approx_f64) * 1e-11;
            if diff > tol {
                return Ordering::Greater;
            }
            if diff < -tol {
                return Ordering::Less;
            }
        }
        (U512::from(self.num) * U512::from(other.den))
            .cmp(&(U512::from(other.num) * U512::from(self.den)))
    }

    #[inline]
    fn to_raw_token_rate(self) -> RawTokenRate {
        RawTokenRate {
            num: u256_to_bigint(self.num),
            den: u256_to_bigint(self.den),
        }
    }
}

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
            amount_spent_raw: outcome.amount_spent,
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

/// O(dirty) per-block undo delta recorded for same-height & multi-block Reorg rollback.
/// Eliminates cloning the full 95k-row pricing table on every block cutover (R-28).
#[derive(Debug, Clone)]
struct HistoricalBlockState {
    block_number: u64,
    block_hash: B256,
    parent_hash: B256,
    /// LIFO undo entries `(edge_id, prior_row_opt)` for every row mutated in this block.
    prev_rows: Vec<(String, Option<EffectiveMidRow>)>,
    /// LIFO undo entries `(edge_id, was_disabled_before)` for every disabled flag mutated.
    prev_disabled: Vec<(String, bool)>,
    /// Exact `token_to_weth_ratios` before this block (size = O(unique_tokens), never O(edges)).
    prev_token_to_weth_ratios: BTreeMap<Address, (U256, U256)>,
    dirty_edge_ids_applied: BTreeSet<String>,
}

/// Complete L0 incremental pricing engine managing:
/// - Immutable cross-block `Arc<StaticTopology>` (zero-copy reused via `ArcSwap<BlockSnapshot>`)
/// - Per-block O(dirty) incremental repricing driven by `BlockTouchSet` + dynamic `force_refresh_keys` (cap 2,048)
/// - Immutable L0 `continuation_identity` (verified unchanged after every update — R-25)
/// - `<99%` partial-fill rejection & O(dirty + unique_pairs) exact rational `token_to_weth_ratios` (`(U256, U256)`)
/// - Same-height & shallow Reorg O(dirty) undo rollback (`Hash-A -> Hash-B`) cleanly restoring ancestor state.
pub struct L0PricingEngine {
    config: L0PricingConfig,
    continuation_identity: String,
    persisted_touched_fingerprint: B256,
    snapshot_store: Arc<BlockSnapshotStore>,
    topology: Arc<StaticTopology>,
    pricing_state_key_by_edge_id: BTreeMap<String, String>,
    /// One-time inverted index `lowercase(state_resource_key) -> topology edge indices` (O(touched_keys)!).
    edges_by_state_key: HashMap<String, Vec<usize>>,
    rows: BTreeMap<String, EffectiveMidRow>,
    disabled_edge_ids: BTreeSet<String>,
    token_to_weth_ratios: BTreeMap<Address, (U256, U256)>,
    /// Incremental active quoted non-disabled edges by directed `(token_in, token_out)` pair.
    pair_edges: HashMap<(Address, Address), HashMap<String, FastEdgeRate>>,
    /// Reverse index `edge_id -> active (token_in, token_out)` for O(1) updates & removals.
    edge_active_pair: HashMap<String, (Address, Address)>,
    /// Current exact winning `(edge_id, FastEdgeRate)` per directed `(token_in, token_out)` pair.
    pair_best: HashMap<(Address, Address), (String, FastEdgeRate)>,
    /// Active quoted non-disabled edge IDs touching `NATIVE_ETH_ENTRY_ADDR` (O(1) `touches_eth`).
    native_eth_edges: HashSet<String>,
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
        let token_to_weth_ratios: BTreeMap<Address, (U256, U256)> = initial_snapshot
            .quote_overlay
            .token_to_weth_ratios
            .iter()
            .filter_map(|(&tok, rate)| rate.as_u256_pair().map(|pair| (tok, pair)))
            .collect();

        // Build one-time inverted index from lowercase state resource key -> topology edge indices.
        let mut edges_by_state_key: HashMap<String, Vec<usize>> =
            HashMap::with_capacity(topology.edges.len().min(65_536));
        for (idx, rec) in topology.edges.iter().enumerate() {
            let sk = pricing_state_key_by_edge_id
                .get(&rec.edge_id)
                .map(|s| s.to_ascii_lowercase())
                .unwrap_or_else(|| rec.state_resource_key.to_ascii_lowercase());
            edges_by_state_key.entry(sk).or_default().push(idx);
        }

        let mut rows = BTreeMap::new();
        let mut pair_edges: HashMap<(Address, Address), HashMap<String, FastEdgeRate>> =
            HashMap::new();
        let mut edge_active_pair: HashMap<String, (Address, Address)> =
            HashMap::with_capacity(initial_snapshot.quote_overlay.quotes.len());
        let mut pair_best: HashMap<(Address, Address), (String, FastEdgeRate)> = HashMap::new();
        let mut native_eth_edges: HashSet<String> = HashSet::new();

        for (edge_id, q) in &initial_snapshot.quote_overlay.quotes {
            if let Some(&idx) = topology.edge_index_by_id.get(edge_id) {
                let rec = &topology.edges[idx];
                let mid = if !q.amount_in_raw.is_zero() {
                    let nf = u256_to_f64(q.amount_out_raw);
                    let df = u256_to_f64(q.amount_in_raw);
                    (df > 0.0 && (nf / df).is_finite()).then_some(nf / df)
                } else {
                    None
                };
                let status = if q.amount_out_raw.is_zero() {
                    EffectiveMidStatus::NoOutput
                } else {
                    EffectiveMidStatus::Quoted
                };
                if status == EffectiveMidStatus::Quoted
                    && !disabled_edge_ids.contains(edge_id)
                    && !q.amount_in_raw.is_zero()
                    && !q.amount_out_raw.is_zero()
                {
                    if rec.token_in == NATIVE_ETH_ENTRY_ADDR
                        || rec.token_out == NATIVE_ETH_ENTRY_ADDR
                    {
                        native_eth_edges.insert(edge_id.clone());
                    }
                    if rec.token_in != rec.token_out {
                        let pair = (rec.token_in, rec.token_out);
                        let rate = FastEdgeRate::new(q.amount_out_raw, q.amount_in_raw);
                        match pair_best.get_mut(&pair) {
                            Some((best_id, best_rate)) => {
                                if rate.cmp_exact(best_rate) == Ordering::Greater {
                                    *best_id = edge_id.clone();
                                    *best_rate = rate;
                                }
                            }
                            None => {
                                pair_best.insert(pair, (edge_id.clone(), rate));
                            }
                        }
                        pair_edges
                            .entry(pair)
                            .or_default()
                            .insert(edge_id.clone(), rate);
                        edge_active_pair.insert(edge_id.clone(), pair);
                    }
                }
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
                        status,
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
        let history = VecDeque::with_capacity(config.max_reorg_history_blocks.max(2));
        let snapshot_store = Arc::new(BlockSnapshotStore::new(initial_snapshot));
        Self {
            config,
            continuation_identity,
            persisted_touched_fingerprint,
            snapshot_store,
            topology,
            pricing_state_key_by_edge_id,
            edges_by_state_key,
            rows,
            disabled_edge_ids,
            token_to_weth_ratios,
            pair_edges,
            edge_active_pair,
            pair_best,
            native_eth_edges,
            execution_epoch,
            graph_generation,
            history,
        }
    }

    /// Synchronizes the incremental directed pair-rate index for a single mutated `edge_id` in O(1)
    /// (recording a pair into `dirty_pairs` ONLY if the current pair maximum dropped or was removed).
    fn sync_rate_index_for_edge(
        &mut self,
        edge_id: &str,
        dirty_pairs: &mut HashSet<(Address, Address)>,
    ) {
        let active_entry = if !self.disabled_edge_ids.contains(edge_id) {
            self.rows.get(edge_id).and_then(|row| {
                if row.status != EffectiveMidStatus::Quoted {
                    return None;
                }
                let a_in = row.amount_in?;
                let a_out = row.amount_out?;
                if a_in.is_zero() || a_out.is_zero() {
                    return None;
                }
                Some((row.token_in, row.token_out, a_in, a_out))
            })
        } else {
            None
        };

        if let Some((token_in, token_out, a_in, a_out)) = active_entry {
            if token_in == NATIVE_ETH_ENTRY_ADDR || token_out == NATIVE_ETH_ENTRY_ADDR {
                self.native_eth_edges.insert(edge_id.to_string());
            } else {
                self.native_eth_edges.remove(edge_id);
            }

            if token_in == token_out {
                self.remove_edge_from_pair_index(edge_id, dirty_pairs);
                return;
            }

            let new_pair = (token_in, token_out);
            if let Some(&old_pair) = self.edge_active_pair.get(edge_id) {
                if old_pair != new_pair {
                    self.remove_edge_from_pair_index(edge_id, dirty_pairs);
                }
            }

            let new_rate = FastEdgeRate::new(a_out, a_in);
            self.pair_edges
                .entry(new_pair)
                .or_default()
                .insert(edge_id.to_string(), new_rate);
            self.edge_active_pair.insert(edge_id.to_string(), new_pair);

            match self.pair_best.get_mut(&new_pair) {
                None => {
                    self.pair_best
                        .insert(new_pair, (edge_id.to_string(), new_rate));
                }
                Some((best_id, best_rate)) => match new_rate.cmp_exact(best_rate) {
                    Ordering::Greater => {
                        *best_id = edge_id.to_string();
                        *best_rate = new_rate;
                    }
                    Ordering::Equal => {
                        if best_id == edge_id {
                            *best_rate = new_rate;
                        }
                    }
                    Ordering::Less => {
                        if best_id == edge_id {
                            dirty_pairs.insert(new_pair);
                        }
                    }
                },
            }
        } else {
            self.native_eth_edges.remove(edge_id);
            self.remove_edge_from_pair_index(edge_id, dirty_pairs);
        }
    }

    fn remove_edge_from_pair_index(
        &mut self,
        edge_id: &str,
        dirty_pairs: &mut HashSet<(Address, Address)>,
    ) {
        if let Some(old_pair) = self.edge_active_pair.remove(edge_id) {
            if let Some(bucket) = self.pair_edges.get_mut(&old_pair) {
                bucket.remove(edge_id);
                if bucket.is_empty() {
                    self.pair_edges.remove(&old_pair);
                }
            }
            if self
                .pair_best
                .get(&old_pair)
                .is_some_and(|(bid, _)| bid == edge_id)
            {
                self.pair_best.remove(&old_pair);
                dirty_pairs.insert(old_pair);
            }
        }
    }

    /// Re-elects the exact winning edge for any pair whose prior maximum dropped or was removed.
    fn flush_dirty_pairs(&mut self, dirty_pairs: &HashSet<(Address, Address)>) {
        for &pair in dirty_pairs {
            let Some(bucket) = self.pair_edges.get(&pair) else {
                self.pair_best.remove(&pair);
                continue;
            };
            let mut best: Option<(&String, FastEdgeRate)> = None;
            for (eid, &rate) in bucket {
                match best {
                    None => best = Some((eid, rate)),
                    Some((cur_id, cur_rate)) => match rate.cmp_exact(&cur_rate) {
                        Ordering::Greater => best = Some((eid, rate)),
                        Ordering::Equal if eid < cur_id => best = Some((eid, rate)),
                        _ => {}
                    },
                }
            }
            if let Some((bid, brate)) = best {
                self.pair_best.insert(pair, (bid.clone(), brate));
            } else {
                self.pair_best.remove(&pair);
            }
        }
    }

    fn set_row_recorded(
        &mut self,
        edge_id: String,
        row: EffectiveMidRow,
        undo_rows: &mut Vec<(String, Option<EffectiveMidRow>)>,
        dirty_pairs: &mut HashSet<(Address, Address)>,
    ) {
        let prev = self.rows.insert(edge_id.clone(), row);
        undo_rows.push((edge_id.clone(), prev));
        self.sync_rate_index_for_edge(&edge_id, dirty_pairs);
    }

    fn insert_disabled_recorded(
        &mut self,
        edge_id: String,
        undo_disabled: &mut Vec<(String, bool)>,
        dirty_pairs: &mut HashSet<(Address, Address)>,
    ) {
        let was_disabled = !self.disabled_edge_ids.insert(edge_id.clone());
        undo_disabled.push((edge_id.clone(), was_disabled));
        self.sync_rate_index_for_edge(&edge_id, dirty_pairs);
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
        for leg in touch_set
            .fallback_legs
            .iter()
            .chain(touch_set.passive_edge_ids.iter())
            .chain(touch_set.invalidated_legs.iter())
        {
            if self.topology.edge_index_by_id.contains_key(leg) {
                dirty.insert(leg.clone());
            }
        }
        if !touch_set.fallback_managers.is_empty()
            || !touch_set.invalidated_managers.is_empty()
            || !touch_set.passive_state_resource_keys.is_empty()
        {
            for sk_raw in &touch_set.passive_state_resource_keys {
                let sk = sk_raw.to_ascii_lowercase();
                if let Some(indices) = self.edges_by_state_key.get(&sk) {
                    for &idx in indices {
                        dirty.insert(self.topology.edges[idx].edge_id.clone());
                    }
                }
            }
            for mgr in touch_set
                .fallback_managers
                .iter()
                .chain(touch_set.invalidated_managers.iter())
            {
                if let Some(indices) = self.topology.edges_by_pool.get(mgr) {
                    for &idx in indices {
                        dirty.insert(self.topology.edges[idx].edge_id.clone());
                    }
                }
                let sk = format!("{mgr:#x}");
                if let Some(indices) = self.edges_by_state_key.get(&sk) {
                    for &idx in indices {
                        dirty.insert(self.topology.edges[idx].edge_id.clone());
                    }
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

    /// Recomputes exact rational `token_to_weth_ratios` over the incremental `pair_best` directed
    /// token-pair table using `effective_mid::compare_rates` (O(unique_pairs), ZERO full-table
    /// 95k-row scan and ZERO per-row `format!("{:#x}")` allocations — 100% bit-exact parity with
    /// `token_to_weth_u256_ratios`).
    pub fn recompute_token_to_weth_ratios(&mut self) -> BTreeMap<Address, (U256, U256)> {
        // Round 0: pure zero-allocation FastEdgeRate directly into {WETH, NATIVE_ETH}.
        let mut marks_u256: BTreeMap<Address, (U256, U256)> =
            BTreeMap::from([(self.config.weth_address, (U256::from(1u8), U256::from(1u8)))]);
        let mut frontier: HashSet<Address> = HashSet::from([self.config.weth_address]);
        if self.config.weth_address == CANONICAL_MAINNET_WETH_ADDR
            && !self.native_eth_edges.is_empty()
        {
            marks_u256.insert(NATIVE_ETH_ENTRY_ADDR, (U256::from(1u8), U256::from(1u8)));
            frontier.insert(NATIVE_ETH_ENTRY_ADDR);
        }

        let mut r0_cands: HashMap<Address, FastEdgeRate> = HashMap::new();
        for (&(from, to), &(_, rate)) in &self.pair_best {
            if !frontier.contains(&to) || marks_u256.contains_key(&from) {
                continue;
            }
            match r0_cands.get_mut(&from) {
                Some(prev) => {
                    if rate.cmp_exact(prev) == Ordering::Greater {
                        *prev = rate;
                    }
                }
                None => {
                    r0_cands.insert(from, rate);
                }
            }
        }

        frontier.clear();
        let mut r0_big_tails: HashMap<Address, RawTokenRate> = HashMap::new();
        for (tok, best) in r0_cands {
            frontier.insert(tok);
            marks_u256.insert(tok, (best.num, best.den));
            r0_big_tails.insert(tok, best.to_raw_token_rate());
        }

        // Rounds 1..2: multi-hop rational propagation (only when unreached tokens exist in frontier).
        if !frontier.is_empty() {
            let mut marks_big = r0_big_tails;
            for _ in 1..3 {
                let mut cands: BTreeMap<Address, RawTokenRate> = BTreeMap::new();
                for (&(from, to), &(_, rate)) in &self.pair_best {
                    if !frontier.contains(&to) || marks_u256.contains_key(&from) {
                        continue;
                    }
                    let Some(tail) = marks_big.get(&to) else {
                        continue;
                    };
                    let rate_big = rate.to_raw_token_rate();
                    let cand = RawTokenRate {
                        num: &rate_big.num * &tail.num,
                        den: &rate_big.den * &tail.den,
                    };
                    match cands.get(&from) {
                        Some(prev) if compare_rates(&cand, prev) != Ordering::Greater => {}
                        _ => {
                            cands.insert(from, cand);
                        }
                    }
                }
                if cands.is_empty() {
                    break;
                }
                frontier.clear();
                for (tok, best) in cands {
                    frontier.insert(tok);
                    if let Some(pair) = best.to_u256_pair() {
                        marks_u256.insert(tok, pair);
                    } else {
                        let g = num_integer::Integer::gcd(&best.num, &best.den);
                        let reduced = if g > BigInt::from(1u8) {
                            RawTokenRate {
                                num: &best.num / &g,
                                den: &best.den / &g,
                            }
                        } else {
                            best.clone()
                        };
                        if let Some(pair) = reduced.to_u256_pair() {
                            marks_u256.insert(tok, pair);
                        }
                    }
                    marks_big.insert(tok, best);
                }
            }
        }

        self.token_to_weth_ratios = marks_u256.clone();
        marks_u256
    }

    /// Executes an incremental L0 pricing update for canonical block `input.header`.
    /// If `input.header.number` equals the current head number with a DIFFERENT `block_hash`,
    /// automatically executes O(dirty) same-height Reorg rollback (`Hash-A -> Hash-B`)!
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
        let mut dirty_pairs: HashSet<(Address, Address)> = HashSet::new();

        // Detect same-height or deeper Reorg (`Hash-A -> Hash-B`): unwind ONLY O(dirty) undo
        // deltas from orphaned blocks to common ancestor whose hash matches `parent_hash`!
        let is_reorg = (input.header.number == current_snap.block_number
            && input.header.hash != current_snap.block_hash)
            || (input.header.number < current_snap.block_number)
            || (input.header.number == current_snap.block_number.saturating_add(1)
                && input.header.parent_hash != current_snap.block_hash
                && current_snap.block_hash != B256::ZERO);
        if is_reorg {
            let mut unwound_any = false;
            while let Some(top) = self.history.back() {
                let should_unwind = top.block_number >= input.header.number
                    || (top.block_number.saturating_add(1) == input.header.number
                        && top.block_hash != input.header.parent_hash
                        && top.parent_hash != B256::ZERO);
                if !should_unwind {
                    break;
                }
                if let Some(orphaned) = self.history.pop_back() {
                    unwound_any = true;
                    for (eid, prev_opt) in orphaned.prev_rows.into_iter().rev() {
                        match prev_opt {
                            Some(prev_row) => {
                                self.rows.insert(eid.clone(), prev_row);
                            }
                            None => {
                                self.rows.remove(&eid);
                            }
                        }
                        self.sync_rate_index_for_edge(&eid, &mut dirty_pairs);
                    }
                    for (eid, was_disabled) in orphaned.prev_disabled.into_iter().rev() {
                        if was_disabled {
                            self.disabled_edge_ids.insert(eid.clone());
                        } else {
                            self.disabled_edge_ids.remove(&eid);
                        }
                        self.sync_rate_index_for_edge(&eid, &mut dirty_pairs);
                    }
                    self.token_to_weth_ratios = orphaned.prev_token_to_weth_ratios;
                    reorg_invalidated_edges.extend(orphaned.dirty_edge_ids_applied);
                }
            }
            if !unwound_any {
                let orphan_hash = current_snap.block_hash;
                for (edge_id, row) in &self.rows {
                    if row.quoted_at.as_ref().is_some_and(|a| a.hash == orphan_hash) {
                        reorg_invalidated_edges.insert(edge_id.clone());
                    }
                }
                for eid in &reorg_invalidated_edges {
                    self.rows.remove(eid);
                    self.sync_rate_index_for_edge(eid, &mut dirty_pairs);
                }
            }
        }

        // Snapshot compact O(unique_tokens) ratios before mutating rows in this block.
        let ratios_before_block = self.token_to_weth_ratios.clone();
        let mut undo_rows: Vec<(String, Option<EffectiveMidRow>)> = Vec::new();
        let mut undo_disabled: Vec<(String, bool)> = Vec::new();

        let resolved_fr = resolve_dynamic_force_refresh_inputs(
            &input.force_refresh_keys,
            &self.topology,
            Some(&self.pricing_state_key_by_edge_id),
            MAX_DYNAMIC_FORCE_REFRESH_EDGE_IDS,
        );

        let mut dirty_edges = self.collect_dirty_edges(&input.touch_set, &resolved_fr);
        dirty_edges.extend(reorg_invalidated_edges);

        // Apply run-local disabled edges before probing (recorded in O(dirty) undo log).
        for disabled_id in &input.disabled_edge_ids {
            self.insert_disabled_recorded(
                disabled_id.clone(),
                &mut undo_disabled,
                &mut dirty_pairs,
            );
            if let Some(&idx) = self.topology.edge_index_by_id.get(disabled_id) {
                let rec = &self.topology.edges[idx];
                self.set_row_recorded(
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
                    &mut undo_rows,
                    &mut dirty_pairs,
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
                        self.insert_disabled_recorded(
                            req.edge_id.clone(),
                            &mut undo_disabled,
                            &mut dirty_pairs,
                        );
                        self.set_row_recorded(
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
                            &mut undo_rows,
                            &mut dirty_pairs,
                        );
                        continue;
                    }
                    if res.unsupported {
                        self.set_row_recorded(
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
                            &mut undo_rows,
                            &mut dirty_pairs,
                        );
                        continue;
                    }
                    // Reject partial fills (< 99% spent beyond 1-wei rounding) 1:1 with TS.
                    let partial_fill =
                        is_partial_fill_quote_u256(Some(res.amount_in_raw), res.amount_spent_raw);
                    match res.amount_out_raw {
                        Some(out_wei) if !out_wei.is_zero() && !partial_fill => {
                            let nf = u256_to_f64(out_wei);
                            let df = u256_to_f64(res.amount_in_raw);
                            let mid = (df > 0.0 && (nf / df).is_finite()).then_some(nf / df);
                            repriced_quotes.insert(
                                req.edge_id.clone(),
                                EdgeQuoteEntry {
                                    amount_in_raw: res.amount_in_raw,
                                    amount_out_raw: out_wei,
                                },
                            );
                            self.set_row_recorded(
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
                                &mut undo_rows,
                                &mut dirty_pairs,
                            );
                        }
                        Some(out_wei) if out_wei.is_zero() => {
                            self.set_row_recorded(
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
                                &mut undo_rows,
                                &mut dirty_pairs,
                            );
                        }
                        _ => {
                            self.set_row_recorded(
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
                                &mut undo_rows,
                                &mut dirty_pairs,
                            );
                        }
                    }
                }
                Err(_) => {
                    self.set_row_recorded(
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
                        &mut undo_rows,
                        &mut dirty_pairs,
                    );
                }
            }
        }

        self.flush_dirty_pairs(&dirty_pairs);
        let ratios = self.recompute_token_to_weth_ratios();

        let changed_edge_ids: BTreeSet<String> = repriced_quotes.keys().cloned().collect();
        let mut removed_edge_ids: BTreeSet<String> = BTreeSet::new();
        for eid in dirty_edges.iter().chain(input.disabled_edge_ids.iter()) {
            if !changed_edge_ids.contains(eid) {
                removed_edge_ids.insert(eid.clone());
            }
        }

        let overlay_quotes: ShardedQuoteMap = match self.config.overlay_publish_mode {
            OverlayPublishMode::IncrementalDelta => {
                ShardedQuoteMap::from_btree_map(&repriced_quotes)
            }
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

        let overlay_ratios: BTreeMap<Address, TokenMarkRate> = ratios
            .into_iter()
            .filter_map(|(tok, (num, den))| {
                TokenMarkRate::from_u256(num, den).map(|rate| (tok, rate))
            })
            .collect();

        let next_overlay = Arc::new(QuoteOverlay {
            block_number: input.header.number,
            block_hash: input.header.hash,
            quotes: overlay_quotes,
            changed_edge_ids,
            removed_edge_ids,
            disabled_edge_ids: self.disabled_edge_ids.clone(),
            token_to_weth_ratios: overlay_ratios,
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

        // Record O(dirty) undo delta for future same-height / shallow Reorg rollback (ZERO full-table clone!).
        self.history.push_back(HistoricalBlockState {
            block_number: input.header.number,
            block_hash: input.header.hash,
            parent_hash: input.header.parent_hash,
            prev_rows: undo_rows,
            prev_disabled: undo_disabled,
            prev_token_to_weth_ratios: ratios_before_block,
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
