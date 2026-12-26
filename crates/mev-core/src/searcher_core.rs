//! Unified `SearcherCore` harness wired identically across `live | replay | accept` entrypoints
//! via frozen `mev-contracts` traits (`BlockFeed`, `OrderflowFeed`, `WaveSink`, `TelemetryAndJournal`,
//! `RuntimeClock`, `BlockSnapshotStore`) and Wave R2 L0/R2 pricing & overlay coordinators.

#![forbid(unsafe_code)]

use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

use alloy_primitives::{B256, I256, U256};
use mev_contracts::whale_grid::next_block_base_fee;

fn compute_next_base_fee_wei(header: &BlockHeaderSummary) -> u128 {
    next_block_base_fee(
        Some(I256::from_raw(U256::from(header.base_fee_per_gas_wei))),
        Some(U256::from(header.gas_used)),
        Some(I256::from_raw(U256::from(header.gas_limit))),
    )
    .and_then(|v| {
        let limbs = v.as_limbs();
        if limbs[2..8].iter().all(|&l| l == 0) {
            Some(u128::from(limbs[0]) | (u128::from(limbs[1]) << 64))
        } else {
            None
        }
    })
    .unwrap_or(header.base_fee_per_gas_wei)
}
use mev_contracts::{
    BlockEvent, BlockFeed, BlockHeaderSummary, BlockSnapshot, BlockSnapshotStore,
    BlockTimingRecord, EntryMode, ForceRefreshSnapshot, LiveSafetyConfig, OrderflowFeed,
    QuoteOverlay, RuntimeClock, ShutdownPhase, TelemetryAndJournal, WaveSink,
};

use crate::pricing::{
    build_next_block_snapshot, BlockPricingInput, L0EdgeQuoter, L0PricingEngine,
};
use crate::r2_overlay::{CommitSnapshotMeta, R2OverlayCoordinator};
use crate::touch::BlockTouchSet;

/// Context supplied to [`BlockHeadPricer::price_block`] after `R2OverlayCoordinator::on_new_head`
/// has invalidated the previous execution epoch and captured the prior block's bounded R-25
/// `force_refresh_keys` snapshot.
pub struct HeadPricingRequest<'a> {
    pub prev_snapshot: &'a BlockSnapshot,
    pub header: &'a BlockHeaderSummary,
    pub execution_epoch: u64,
    pub is_reorg: bool,
    pub replaced_hash: Option<B256>,
    pub force_refresh_keys: &'a ForceRefreshSnapshot,
}

/// Output produced by [`BlockHeadPricer::price_block`] for atomic publication via
/// [`R2OverlayCoordinator::commit_block_snapshot`].
pub struct HeadPricingResult {
    pub next_snapshot: Arc<BlockSnapshot>,
    pub commit_meta: CommitSnapshotMeta,
    pub repriced_edge_count: usize,
}

/// Pluggable L0 incremental block pricing boundary invoked inside `SearcherCore` on every
/// canonical `BlockEvent::NewHead` and `BlockEvent::Reorg`.
pub trait BlockHeadPricer: Send + Sync {
    fn price_block(
        &mut self,
        req: &HeadPricingRequest<'_>,
        clock: &dyn RuntimeClock,
    ) -> Result<HeadPricingResult, String>;
}

/// Zero-copy carry pricer advancing `BlockSnapshot` metadata while reusing `Arc<StaticTopology>`
/// and `Arc<QuoteOverlay>` (used by lightweight smoke/bootstrap harnesses without an attached
/// REVM/SQLite quoter).
pub struct ZeroCopyOverlayCarryPricer;

impl BlockHeadPricer for ZeroCopyOverlayCarryPricer {
    fn price_block(
        &mut self,
        req: &HeadPricingRequest<'_>,
        _clock: &dyn RuntimeClock,
    ) -> Result<HeadPricingResult, String> {
        let next_gen = req.prev_snapshot.graph_generation.saturating_add(1);
        let next_base_fee = compute_next_base_fee_wei(req.header);
        let next_overlay = Arc::new(QuoteOverlay {
            block_number: req.header.number,
            block_hash: req.header.hash,
            quotes: req.prev_snapshot.quote_overlay.quotes.clone(),
            changed_edge_ids: BTreeSet::new(),
            removed_edge_ids: BTreeSet::new(),
            disabled_edge_ids: req.prev_snapshot.quote_overlay.disabled_edge_ids.clone(),
            token_to_weth_ratios: req.prev_snapshot.quote_overlay.token_to_weth_ratios.clone(),
            force_refresh_edge_ids: req
                .force_refresh_keys
                .edge_ids
                .iter()
                .cloned()
                .collect(),
        });
        let next_snapshot = build_next_block_snapshot(
            req.prev_snapshot,
            req.execution_epoch,
            next_gen,
            req.header.number,
            req.header.hash,
            req.header.parent_hash,
            req.header.timestamp_sec,
            req.header.base_fee_per_gas_wei,
            next_base_fee,
            req.header.gas_limit,
            req.header.gas_used,
            next_overlay,
        );
        Ok(HeadPricingResult {
            next_snapshot,
            commit_meta: CommitSnapshotMeta {
                incremental_quotes: true,
                ..CommitSnapshotMeta::default()
            },
            repriced_edge_count: 0,
        })
    }
}

/// Real Wave R2 end-to-end [`BlockHeadPricer`] connecting [`L0PricingEngine`] + any [`L0EdgeQuoter`]
/// directly into `SearcherCore` with R-25 bounded `force_refresh_keys` forwarding and same-height
/// Reorg rollback.
pub struct L0EngineBlockPricer<Q: L0EdgeQuoter> {
    pub engine: L0PricingEngine,
    pub quoter: Q,
    pub touch_sets_by_block: BTreeMap<u64, BlockTouchSet>,
    pub amount_in_overrides: BTreeMap<String, U256>,
    pub last_continuation_identity_unchanged: bool,
    pub total_repriced_edges: usize,
}

impl<Q: L0EdgeQuoter> L0EngineBlockPricer<Q> {
    pub fn new(engine: L0PricingEngine, quoter: Q) -> Self {
        Self {
            engine,
            quoter,
            touch_sets_by_block: BTreeMap::new(),
            amount_in_overrides: BTreeMap::new(),
            last_continuation_identity_unchanged: true,
            total_repriced_edges: 0,
        }
    }
}

impl<Q: L0EdgeQuoter> BlockHeadPricer for L0EngineBlockPricer<Q> {
    fn price_block(
        &mut self,
        req: &HeadPricingRequest<'_>,
        clock: &dyn RuntimeClock,
    ) -> Result<HeadPricingResult, String> {
        let touch_set = self
            .touch_sets_by_block
            .get(&req.header.number)
            .cloned()
            .unwrap_or_default();
        let next_base_fee = compute_next_base_fee_wei(req.header);
        let input = BlockPricingInput {
            header: req.header.clone(),
            next_base_fee_wei: next_base_fee,
            touch_set,
            force_refresh_keys: req.force_refresh_keys.edge_ids.clone(),
            disabled_edge_ids: BTreeSet::new(),
            amount_in_overrides: self.amount_in_overrides.clone(),
        };
        let (outcome, engine_snap) =
            self.engine
                .apply_block_update(&input, &self.quoter, clock)?;
        self.last_continuation_identity_unchanged &= outcome.continuation_identity_unchanged;
        self.total_repriced_edges += outcome.repriced_edge_count;

        // Align `execution_epoch` with `R2OverlayCoordinator::on_new_head` while preserving
        // zero-copy `Arc<StaticTopology>` and `Arc<QuoteOverlay>` from `L0PricingEngine`.
        let aligned_snap = Arc::new(BlockSnapshot {
            execution_epoch: req.execution_epoch,
            graph_generation: engine_snap.graph_generation,
            block_number: engine_snap.block_number,
            block_hash: engine_snap.block_hash,
            parent_hash: engine_snap.parent_hash,
            timestamp_sec: engine_snap.timestamp_sec,
            base_fee_per_gas_wei: engine_snap.base_fee_per_gas_wei,
            next_base_fee_wei: engine_snap.next_base_fee_wei,
            gas_limit: engine_snap.gas_limit,
            gas_used: engine_snap.gas_used,
            static_topology: Arc::clone(&engine_snap.static_topology),
            quote_overlay: Arc::clone(&engine_snap.quote_overlay),
        });

        Ok(HeadPricingResult {
            next_snapshot: aligned_snap,
            commit_meta: CommitSnapshotMeta {
                incremental_quotes: true,
                is_authority_refresh: false,
                ..CommitSnapshotMeta::default()
            },
            repriced_edge_count: outcome.repriced_edge_count,
        })
    }
}

/// Summary returned by a bounded `SearcherCore` harness run.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SearcherRunSummary {
    pub entry_mode: EntryMode,
    pub block_events_processed: u64,
    pub reorgs_processed: u64,
    pub snapshots_committed: u64,
    pub static_topology_ptr_reused_all: bool,
    pub orderflow_events_processed: u64,
    pub final_execution_epoch: u64,
    pub shutdown_phases: Vec<ShutdownPhase>,
}

/// Core pure-Rust searcher runtime parameterized strictly by `mev-contracts` traits and Wave R2
/// L0 pricing + lock-free `R2OverlayCoordinator` (`ArcSwap<BlockSnapshot>`).
pub struct SearcherCore {
    pub entry_mode: EntryMode,
    pub safety_config: LiveSafetyConfig,
    pub clock: Arc<dyn RuntimeClock>,
    pub snapshots: Arc<BlockSnapshotStore>,
    pub r2_overlay: Arc<R2OverlayCoordinator>,
    pub block_pricer: Box<dyn BlockHeadPricer>,
    pub block_feed: Box<dyn BlockFeed>,
    pub orderflow_feed: Box<dyn OrderflowFeed>,
    pub wave_sink: Arc<dyn WaveSink>,
    pub telemetry: Arc<dyn TelemetryAndJournal>,
}

impl SearcherCore {
    /// Drives the Live-First event loop until finite feed completion or explicit shutdown,
    /// coordinating `BlockFeed -> R2OverlayCoordinator::on_new_head -> BlockHeadPricer ->
    /// R2OverlayCoordinator::commit_block_snapshot` on every head/reorg and executing the exact
    /// 5-step Stage 6.5.4 ordered shutdown sequence on exit.
    pub async fn run_until_complete(&mut self) -> Result<SearcherRunSummary, String> {
        self.safety_config
            .validate()
            .map_err(|e| format!("LiveSafetyConfig validation failed: {e}"))?;

        let mut block_events_processed = 0u64;
        let mut reorgs_processed = 0u64;
        let mut snapshots_committed = 0u64;
        let mut static_topology_ptr_reused_all = true;
        let mut orderflow_events_processed = 0u64;

        loop {
            match self.block_feed.next_event(self.clock.as_ref()).await {
                Some(BlockEvent::NewHead { header, .. }) => {
                    let _ = self
                        .block_feed
                        .invalidate_context("new_head", self.clock.as_ref());
                    let t0_ms = self.clock.now_unix_ms();
                    let transition = self.r2_overlay.on_new_head(&header, self.clock.as_ref());
                    let prev = self.r2_overlay.current_snapshot();
                    let priced = self.block_pricer.price_block(
                        &HeadPricingRequest {
                            prev_snapshot: &prev,
                            header: &header,
                            execution_epoch: transition.execution_epoch,
                            is_reorg: false,
                            replaced_hash: None,
                            force_refresh_keys: &transition.force_refresh_keys,
                        },
                        self.clock.as_ref(),
                    )?;
                    let commit = self
                        .r2_overlay
                        .commit_block_snapshot(priced.next_snapshot, priced.commit_meta)?;
                    static_topology_ptr_reused_all &= commit.static_topology_ptr_reused;
                    snapshots_committed += 1;
                    block_events_processed += 1;

                    let wall_ms = self.clock.now_unix_ms().saturating_sub(t0_ms) as f64;
                    let _ = self.telemetry.record_block_timing(&BlockTimingRecord {
                        phase: "publication-observer".to_string(),
                        status: "returned".to_string(),
                        source_block: header.number,
                        wall_ms,
                    });
                }
                Some(BlockEvent::Reorg {
                    old_head_hash,
                    new_head,
                    ..
                }) => {
                    let _ = self
                        .block_feed
                        .invalidate_context("reorg", self.clock.as_ref());
                    let t0_ms = self.clock.now_unix_ms();
                    let transition = self.r2_overlay.on_new_head(&new_head, self.clock.as_ref());
                    let prev = self.r2_overlay.current_snapshot();
                    let priced = self.block_pricer.price_block(
                        &HeadPricingRequest {
                            prev_snapshot: &prev,
                            header: &new_head,
                            execution_epoch: transition.execution_epoch,
                            is_reorg: true,
                            replaced_hash: Some(old_head_hash),
                            force_refresh_keys: &transition.force_refresh_keys,
                        },
                        self.clock.as_ref(),
                    )?;
                    let commit = self
                        .r2_overlay
                        .commit_block_snapshot(priced.next_snapshot, priced.commit_meta)?;
                    static_topology_ptr_reused_all &= commit.static_topology_ptr_reused;
                    snapshots_committed += 1;
                    reorgs_processed += 1;
                    block_events_processed += 1;

                    let wall_ms = self.clock.now_unix_ms().saturating_sub(t0_ms) as f64;
                    let _ = self.telemetry.record_block_timing(&BlockTimingRecord {
                        phase: "publication-observer".to_string(),
                        status: "returned".to_string(),
                        source_block: new_head.number,
                        wall_ms,
                    });
                }
                Some(BlockEvent::PricingReady { snapshot, .. }) => {
                    self.r2_overlay.publish_snapshot(snapshot);
                    snapshots_committed += 1;
                    block_events_processed += 1;
                }
                Some(BlockEvent::EndOfStream { .. }) | None => break,
            }
        }

        while let Some(_ev) = self.orderflow_feed.next_event(self.clock.as_ref()).await {
            orderflow_events_processed += 1;
        }

        self.orderflow_feed.stop_ingress();
        let shutdown_phases = self.telemetry.execute_ordered_shutdown(false)?;

        Ok(SearcherRunSummary {
            entry_mode: self.entry_mode,
            block_events_processed,
            reorgs_processed,
            snapshots_committed,
            static_topology_ptr_reused_all,
            orderflow_events_processed,
            final_execution_epoch: self
                .r2_overlay
                .current_execution_epoch()
                .max(self.block_feed.current_execution_epoch()),
            shutdown_phases,
        })
    }
}
