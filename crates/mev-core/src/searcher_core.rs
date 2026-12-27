//! Unified concurrent `SearcherCore` harness wired identically across `live | replay | accept`
//! entrypoints via frozen `mev-contracts` traits (`BlockFeed`, `OrderflowFeed`, `WaveSink`,
//! `TelemetryAndJournal`, `RuntimeClock`, `BlockSnapshotStore`) and Wave R2/R3 L0/R2 pricing &
//! overlay coordinators (`D2`).
//!
//! All 7 opportunity origins (`BlockScan` + all 6 `OrderflowStreamKind`s including `Claim`) flow
//! concurrently through ONE `evaluate_opportunity_task(&OpportunityTask)` pipeline sharing the
//! exact same lock-free `Arc<BlockSnapshot>`, `RuntimeClock`, `WaveSink`, and `TelemetryAndJournal`.

#![forbid(unsafe_code)]

use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::fmt;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use alloy_primitives::{Address, B256, I256, U256};
use mev_contracts::whale_grid::next_block_base_fee;
use mev_contracts::{
    BlockEvent, BlockFeed, BlockHeaderSummary, BlockSnapshot, BlockSnapshotStore,
    BlockTimingRecord, EntryMode, ForceRefreshSnapshot, LiveSafetyConfig, OpportunitySource,
    OpportunityTask, OrderflowEvent, OrderflowFeed, OrderflowPayload, QuoteOverlay, RuntimeClock,
    ShutdownPhase, TelemetryAndJournal, WaveChannelKind, WaveSink,
};

use crate::pricing::{build_next_block_snapshot, BlockPricingInput, L0EdgeQuoter, L0PricingEngine};
use crate::r2_overlay::{CommitSnapshotMeta, CommitSnapshotOutcome, R2OverlayCoordinator};
use crate::touch::BlockTouchSet;

/// Explicit target-block binding validation error for orderflow normalization and dispatch (`N03`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OrderflowTargetBindingError {
    /// Outer `OrderflowEvent::target_block` and protocol payload `target_block` are both present
    /// and disagree (fail-closed mismatch).
    TargetBlockMismatch {
        outer_target_block: u64,
        payload_target_block: u64,
    },
    /// Target block `T` is at or behind the current snapshot (`snapshot.block_number >= T`);
    /// evaluating against a future snapshot is forbidden.
    TargetBlockInPast {
        target_block: u64,
        snapshot_block: u64,
    },
}

impl OrderflowTargetBindingError {
    pub const fn reason_code(&self) -> &'static str {
        match self {
            Self::TargetBlockMismatch { .. } => "target_block_mismatch",
            Self::TargetBlockInPast { .. } => "target_block_in_past",
        }
    }
}

impl fmt::Display for OrderflowTargetBindingError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::TargetBlockMismatch {
                outer_target_block,
                payload_target_block,
            } => write!(
                f,
                "target_block_mismatch: outer={outer_target_block} payload={payload_target_block}"
            ),
            Self::TargetBlockInPast {
                target_block,
                snapshot_block,
            } => write!(
                f,
                "target_block_in_past: target_block={target_block} snapshot_block={snapshot_block}"
            ),
        }
    }
}

impl std::error::Error for OrderflowTargetBindingError {}

/// Extracts the protocol-embedded `target_block` from any [`OrderflowPayload`] variant (`N03`).
pub fn extract_payload_target_block(payload: &OrderflowPayload) -> Option<u64> {
    match payload {
        OrderflowPayload::StateStream(frame) => frame.target_block,
        OrderflowPayload::SimulatedCall(call) => call.target_block,
        OrderflowPayload::Servo { target_block, .. } => Some(*target_block),
        OrderflowPayload::Claim { target_block, .. } => Some(*target_block),
        OrderflowPayload::PublicMempool { .. }
        | OrderflowPayload::MevBlocker { .. }
        | OrderflowPayload::MevShare { .. } => None,
    }
}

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

/// Shared runtime services supplied identically to every [`OpportunityTask`] evaluation (`D2`),
/// guaranteeing `BlockScan` and all 6 backrun modes (`StateStream`, `PublicMempool`, `MevBlocker`,
/// `Servo`, `MevShare`, `Claim`) share the exact same `RuntimeClock`, `R2OverlayCoordinator`,
/// `WaveSink`, and `TelemetryAndJournal`.
pub struct OpportunityEvalContext<'a> {
    pub entry_mode: EntryMode,
    pub clock: &'a dyn RuntimeClock,
    pub r2_overlay: &'a R2OverlayCoordinator,
    pub wave_sink: &'a dyn WaveSink,
    pub telemetry: &'a dyn TelemetryAndJournal,
}

/// Result of evaluating a single unified [`OpportunityTask`].
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct OpportunityEvalOutcome {
    pub evaluated: bool,
    pub skipped_cancelled: bool,
    pub waves_submitted: u64,
    pub reason: Option<String>,
}

/// Pluggable opportunity evaluator hook invoked identically through ONE
/// [`SearcherCore::evaluate_opportunity_task`] pipeline for `BlockScan` and all 6 orderflow modes
/// including `Claim` (`D2`).
pub trait OpportunityEvaluator: Send + Sync {
    fn evaluate_opportunity_task(
        &self,
        task: &OpportunityTask,
        ctx: &OpportunityEvalContext<'_>,
    ) -> Result<OpportunityEvalOutcome, String>;
}

/// Alias trait matching `D2` `OpportunityTaskSink` / `OpportunityEvaluator` naming.
pub trait OpportunityTaskSink: OpportunityEvaluator {}
impl<T: OpportunityEvaluator + ?Sized> OpportunityTaskSink for T {}

/// Default no-op evaluator preserving zero breaking changes for existing bootstrap/smoke harnesses.
#[derive(Debug, Clone, Copy, Default)]
pub struct NoopOpportunityEvaluator;

impl OpportunityEvaluator for NoopOpportunityEvaluator {
    fn evaluate_opportunity_task(
        &self,
        _task: &OpportunityTask,
        _ctx: &OpportunityEvalContext<'_>,
    ) -> Result<OpportunityEvalOutcome, String> {
        Ok(OpportunityEvalOutcome {
            evaluated: true,
            skipped_cancelled: false,
            waves_submitted: 0,
            reason: None,
        })
    }
}

/// Runs synchronous CPU/REVM work inside `tokio::task::block_in_place` when executing on a
/// multi-threaded Tokio worker so Tokio's signal reactor (`SIGTERM`/`SIGINT`) and live WS/SSE
/// I/O tasks are NEVER starved during block pricing or opportunity evaluation.
#[inline]
fn run_blocking_off_tokio_io<R, F: FnOnce() -> R>(f: F) -> R {
    match tokio::runtime::Handle::try_current() {
        Ok(h) if h.runtime_flavor() == tokio::runtime::RuntimeFlavor::MultiThread => {
            tokio::task::block_in_place(f)
        }
        _ => f(),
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
    pub stale_orderflow_events_skipped: u64,
    pub stale_pricing_ready_rejected: u64,
    pub opportunity_tasks_dispatched: u64,
    pub dispatched_by_source: BTreeMap<OpportunitySource, u64>,
    pub final_execution_epoch: u64,
    pub shutdown_phases: Vec<ShutdownPhase>,
    /// P0-15: Number of farther-future buffered events evicted to make room for nearer `H+1` traffic.
    pub future_buffer_evicted: u64,
    /// P0-15: Number of future events dropped because the future buffer was full at `>= H_farthest`.
    pub future_buffer_overflow: u64,
    /// P0-15: Number of future events (`target_block > last_snapshot + 1`) explicitly dropped on block EOS.
    pub dropped_after_block_eos: u64,
    /// P0-15: `true` whenever any future-buffer eviction/overflow occurred (`data_incomplete`).
    pub data_incomplete: bool,
}

/// Core pure-Rust searcher runtime parameterized strictly by `mev-contracts` traits and Wave R2/R3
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
    /// Drives the concurrent Live-First `tokio::select!` event loop with the default
    /// [`NoopOpportunityEvaluator`] (preserving 100% compatibility with existing bootstrap callers).
    pub async fn run_until_complete(&mut self) -> Result<SearcherRunSummary, String> {
        self.run_until_complete_with_evaluator(&NoopOpportunityEvaluator)
            .await
    }

    /// Drives the concurrent Live-First `tokio::select!` event loop over `block_feed` and
    /// `orderflow_feed`, coordinating:
    /// - `BlockFeed -> R2OverlayCoordinator::on_new_head -> BlockHeadPricer ->
    ///   R2OverlayCoordinator::commit_block_snapshot -> BlockScan OpportunityTask`;
    /// - `OrderflowFeed` across all 6 modes (`StateStream`, `PublicMempool`, `MevBlocker`,
    ///   `Servo`, `MevShare`, `Claim`) normalized into [`OpportunityTask`] referencing the exact
    ///   same lock-free `Arc<BlockSnapshot>`, `RuntimeClock`, `WaveSink`, and `TelemetryAndJournal`;
    /// - Single unified [`Self::evaluate_opportunity_task`] pipeline for all 7 sources;
    /// - Exact 5-step Stage 6.5.4 ordered shutdown sequence on exit.
    pub async fn run_until_complete_with_evaluator(
        &mut self,
        evaluator: &dyn OpportunityEvaluator,
    ) -> Result<SearcherRunSummary, String> {
        self.safety_config
            .validate()
            .map_err(|e| format!("LiveSafetyConfig validation failed: {e}"))?;

        let mut block_events_processed = 0u64;
        let mut reorgs_processed = 0u64;
        let mut snapshots_committed = 0u64;
        let mut static_topology_ptr_reused_all = true;
        let mut orderflow_events_processed = 0u64;
        let mut stale_orderflow_events_skipped = 0u64;
        let mut stale_pricing_ready_rejected = 0u64;
        let mut opportunity_tasks_dispatched = 0u64;
        let mut dispatched_by_source: BTreeMap<OpportunitySource, u64> = BTreeMap::new();
        let mut future_buffer_evicted = 0u64;
        let mut future_buffer_overflow = 0u64;
        let mut dropped_after_block_eos = 0u64;
        let mut data_incomplete = false;
        let mut next_task_id = 1u64;

        let mut block_done = false;
        let mut orderflow_done = false;
        let dry_run = self.safety_config.dry_run;
        // P0-15 (N03 complete closure): Per-target-block prioritized `BTreeMap<u64, VecDeque<OrderflowEvent>>`
        // (plus bounded untargeted queue while uncommitted). When full and a nearer height arrives,
        // evicts from `H_farthest` so distant-future bursts NEVER starve `H+1`!
        let mut pending_future_by_target: BTreeMap<u64, VecDeque<OrderflowEvent>> = BTreeMap::new();
        let mut pending_untargeted_orderflow: VecDeque<OrderflowEvent> = VecDeque::new();
        let mut pending_future_count: usize = 0;
        const MAX_PENDING_FUTURE_ORDERFLOW: usize = 1_024;

        while !block_done || !orderflow_done || pending_future_count > 0 {
            // Yield once per iteration in Live mode so the outer `tokio::select!`
            // (`run_with_ordered_sigterm_shutdown`) ALWAYS observes `SIGTERM`/`SIGINT` promptly
            // even when live orderflow / block queues are continuously non-empty!
            if self.entry_mode == EntryMode::Live {
                tokio::task::yield_now().await;
            }

            // P0-15: Drain ALL buffered future orderflow events whose target block is genuinely
            // valid for the current committed snapshot (`<= current_block + 1`) strictly BEFORE
            // advancing to the next block. NEVER unlock `target_block > current_block + 1` on EOS!
            if pending_future_count > 0 {
                let current_snap = self.r2_overlay.current_snapshot();
                let current_block = current_snap.block_number;
                let max_ready_tb = current_block.saturating_add(1);
                let committed = self.r2_overlay.is_context_committed();

                if committed {
                    while let Some(ev) = pending_untargeted_orderflow.pop_front() {
                        pending_future_count = pending_future_count.saturating_sub(1);
                        self.dispatch_ready_orderflow_event(
                            ev,
                            Arc::clone(&current_snap),
                            dry_run,
                            evaluator,
                            &mut next_task_id,
                            &mut stale_orderflow_events_skipped,
                            &mut opportunity_tasks_dispatched,
                            &mut dispatched_by_source,
                        )?;
                    }

                    while let Some(first_tb) = pending_future_by_target.keys().next().copied() {
                        if first_tb > max_ready_tb {
                            break;
                        }
                        if let Some(mut bucket) = pending_future_by_target.remove(&first_tb) {
                            while let Some(ev) = bucket.pop_front() {
                                pending_future_count = pending_future_count.saturating_sub(1);
                                self.dispatch_ready_orderflow_event(
                                    ev,
                                    Arc::clone(&current_snap),
                                    dry_run,
                                    evaluator,
                                    &mut next_task_id,
                                    &mut stale_orderflow_events_skipped,
                                    &mut opportunity_tasks_dispatched,
                                    &mut dispatched_by_source,
                                )?;
                            }
                        }
                    }
                }

                // P0-15 Bug 2: Once `block_feed` has ended (`block_done = true`), NO newer parent
                // block will ever arrive. Explicitly drop and count any remaining buffered events
                // (`target_block > current_block + 1` or uncommitted untargeted) instead of
                // mis-binding them onto the stale last snapshot!
                if block_done && pending_future_count > 0 {
                    let min_dropped_tb = pending_future_by_target.keys().next().copied();
                    let dropped_now = pending_future_count as u64;
                    pending_future_by_target.clear();
                    pending_untargeted_orderflow.clear();
                    pending_future_count = 0;
                    dropped_after_block_eos = dropped_after_block_eos.saturating_add(dropped_now);
                    let _ = self.telemetry.emit_live_log_line(&format!(
                        "[searcher/orderflow-eos] dropped_after_block_eos={dropped_now} total_dropped_after_block_eos={dropped_after_block_eos} last_snapshot_block={current_block} min_dropped_target_block={min_dropped_tb:?}"
                    ));
                }
            }

            if self.entry_mode == EntryMode::Live && block_done && orderflow_done {
                break;
            }

            // P0-15 Bug 1: In finite Replay/Accept mode, keep draining immediately-ready orderflow
            // WITHOUT pausing reads when the future buffer is full — ready `H+1` events dispatch
            // immediately, while nearer future events evict `H_farthest` instead of starving `H+1`!
            if self.entry_mode != EntryMode::Live {
                while !orderflow_done {
                    let ready_of = tokio::select! {
                        biased;
                        ev = self.orderflow_feed.next_event(self.clock.as_ref()) => Some(ev),
                        _ = std::future::ready(()) => None,
                    };
                    match ready_of {
                        None => break,
                        Some(None) => {
                            orderflow_done = true;
                            break;
                        }
                        Some(Some(ev)) => {
                            orderflow_events_processed += 1;
                            let resolved_tb = Self::resolve_orderflow_target_block(&ev)
                                .map_err(|e| e.to_string())?;
                            let snapshot = self.r2_overlay.current_snapshot();
                            let committed = self.r2_overlay.is_context_committed();
                            // G-03: Persist lossless victim payload provenance (`orderflow-journal/payloads.jsonl`)
                            // whenever non-StateStream victim orderflow is admitted in live or replay runs!
                            let _ = self.telemetry.record_orderflow_payload_provenance_event(
                                snapshot.block_number,
                                &ev,
                            );
                            if Self::is_orderflow_ready_for_snapshot(
                                resolved_tb,
                                snapshot.block_number,
                                committed,
                            ) {
                                self.dispatch_ready_orderflow_event(
                                    ev,
                                    snapshot,
                                    dry_run,
                                    evaluator,
                                    &mut next_task_id,
                                    &mut stale_orderflow_events_skipped,
                                    &mut opportunity_tasks_dispatched,
                                    &mut dispatched_by_source,
                                )?;
                            } else if block_done {
                                // P0-15 Bug 2: Block feed ended — NEVER bind future event (`> H+1`)
                                // onto stale last snapshot `H`! Drop & count explicitly.
                                dropped_after_block_eos = dropped_after_block_eos.saturating_add(1);
                                let _ = self.telemetry.emit_live_log_line(&format!(
                                    "[searcher/orderflow-eos] dropped_after_block_eos=1 total_dropped_after_block_eos={dropped_after_block_eos} last_snapshot_block={} target_block={resolved_tb:?}",
                                    snapshot.block_number
                                ));
                            } else {
                                let buf_res = Self::buffer_future_orderflow_event(
                                    ev,
                                    resolved_tb,
                                    &mut pending_future_by_target,
                                    &mut pending_untargeted_orderflow,
                                    &mut pending_future_count,
                                    MAX_PENDING_FUTURE_ORDERFLOW,
                                );
                                match buf_res {
                                    FutureBufferInsertOutcome::Buffered => {}
                                    FutureBufferInsertOutcome::EvictedFarthest => {
                                        future_buffer_evicted =
                                            future_buffer_evicted.saturating_add(1);
                                        data_incomplete = true;
                                    }
                                    FutureBufferInsertOutcome::OverflowDropped => {
                                        future_buffer_overflow =
                                            future_buffer_overflow.saturating_add(1);
                                        data_incomplete = true;
                                        let _ = self.telemetry.emit_live_log_line(&format!(
                                            "[searcher/orderflow-buffer] data_incomplete=true future_buffer_overflow={future_buffer_overflow} target_block={resolved_tb:?}"
                                        ));
                                    }
                                }
                            }
                        }
                    }
                }
            }

            if block_done && orderflow_done && pending_future_count == 0 {
                break;
            }
            if block_done && pending_future_count > 0 {
                continue;
            }

            enum NextFeedEvent {
                Block(Option<BlockEvent>),
                Orderflow(Option<OrderflowEvent>),
            }

            let next_ev = if self.entry_mode == EntryMode::Live {
                // Live mode retains strict block-head preemption priority over orderflow.
                tokio::select! {
                    biased;
                    block_ev = self.block_feed.next_event(self.clock.as_ref()), if !block_done => {
                        NextFeedEvent::Block(block_ev)
                    }
                    of_ev = self.orderflow_feed.next_event(self.clock.as_ref()), if !orderflow_done => {
                        NextFeedEvent::Orderflow(of_ev)
                    }
                }
            } else {
                // Finite Replay / Accept mode polls fairly (NO `biased;` block starvation!) and
                // NEVER pauses orderflow polling when future buffer is full (`P0-15` Bug 1).
                tokio::select! {
                    block_ev = self.block_feed.next_event(self.clock.as_ref()), if !block_done => {
                        NextFeedEvent::Block(block_ev)
                    }
                    of_ev = self.orderflow_feed.next_event(self.clock.as_ref()), if !orderflow_done => {
                        NextFeedEvent::Orderflow(of_ev)
                    }
                }
            };

            match next_ev {
                NextFeedEvent::Block(block_ev) => match block_ev {
                    Some(BlockEvent::NewHead { header, .. }) => {
                        let _ = self
                            .block_feed
                            .invalidate_context("new_head", self.clock.as_ref());
                        let t0_ms = self.clock.now_unix_ms();
                        let transition =
                            self.r2_overlay.on_new_head(&header, self.clock.as_ref());
                        let prev = self.r2_overlay.current_snapshot();
                        let priced = run_blocking_off_tokio_io(|| {
                            self.block_pricer.price_block(
                                &HeadPricingRequest {
                                    prev_snapshot: &prev,
                                    header: &header,
                                    execution_epoch: transition.execution_epoch,
                                    is_reorg: false,
                                    replaced_hash: None,
                                    force_refresh_keys: &transition.force_refresh_keys,
                                },
                                self.clock.as_ref(),
                            )
                        })?;
                        let committed_snap = Arc::clone(&priced.next_snapshot);
                        let commit = self
                            .r2_overlay
                            .commit_block_snapshot(priced.next_snapshot, priced.commit_meta)?;
                        static_topology_ptr_reused_all &= commit.static_topology_ptr_reused;
                        snapshots_committed += 1;
                        block_events_processed += 1;

                        let now_ms = self.clock.now_unix_ms();
                        let wall_ms = now_ms.saturating_sub(t0_ms) as f64;
                        let _ = self.telemetry.record_block_timing(&BlockTimingRecord {
                            phase: "publication-observer".to_string(),
                            status: "returned".to_string(),
                            source_block: header.number,
                            wall_ms,
                        });

                        let task = Self::build_block_scan_task(
                            next_task_id,
                            committed_snap,
                            now_ms,
                            dry_run,
                        );
                        next_task_id = next_task_id.saturating_add(1);
                        let _ = run_blocking_off_tokio_io(|| {
                            self.evaluate_opportunity_task(&task, evaluator)
                        })?;
                        opportunity_tasks_dispatched += 1;
                        *dispatched_by_source.entry(task.source).or_insert(0) += 1;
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
                        let transition =
                            self.r2_overlay.on_new_head(&new_head, self.clock.as_ref());
                        let prev = self.r2_overlay.current_snapshot();
                        let priced = run_blocking_off_tokio_io(|| {
                            self.block_pricer.price_block(
                                &HeadPricingRequest {
                                    prev_snapshot: &prev,
                                    header: &new_head,
                                    execution_epoch: transition.execution_epoch,
                                    is_reorg: true,
                                    replaced_hash: Some(old_head_hash),
                                    force_refresh_keys: &transition.force_refresh_keys,
                                },
                                self.clock.as_ref(),
                            )
                        })?;
                        let committed_snap = Arc::clone(&priced.next_snapshot);
                        let commit = self
                            .r2_overlay
                            .commit_block_snapshot(priced.next_snapshot, priced.commit_meta)?;
                        static_topology_ptr_reused_all &= commit.static_topology_ptr_reused;
                        snapshots_committed += 1;
                        reorgs_processed += 1;
                        block_events_processed += 1;

                        let now_ms = self.clock.now_unix_ms();
                        let wall_ms = now_ms.saturating_sub(t0_ms) as f64;
                        let _ = self.telemetry.record_block_timing(&BlockTimingRecord {
                            phase: "publication-observer".to_string(),
                            status: "returned".to_string(),
                            source_block: new_head.number,
                            wall_ms,
                        });

                        let task = Self::build_block_scan_task(
                            next_task_id,
                            committed_snap,
                            now_ms,
                            dry_run,
                        );
                        next_task_id = next_task_id.saturating_add(1);
                        let _ = run_blocking_off_tokio_io(|| {
                            self.evaluate_opportunity_task(&task, evaluator)
                        })?;
                        opportunity_tasks_dispatched += 1;
                        *dispatched_by_source.entry(task.source).or_insert(0) += 1;
                    }
                    Some(BlockEvent::PricingReady {
                        snapshot,
                        execution_epoch,
                        observer_wall_ms,
                        ..
                    }) => {
                        // P0-10: Route PricingReady strictly through validated
                        // `R2OverlayCoordinator::commit_block_snapshot` (NEVER raw `publish_snapshot`!).
                        let block_num = snapshot.block_number;
                        let committed_snap = Arc::clone(&snapshot);
                        match self.commit_pricing_ready_snapshot(snapshot, execution_epoch) {
                            Ok(commit) => {
                                static_topology_ptr_reused_all &= commit.static_topology_ptr_reused;
                                snapshots_committed += 1;
                                block_events_processed += 1;

                                let now_ms = self.clock.now_unix_ms();
                                let _ = self.telemetry.record_block_timing(&BlockTimingRecord {
                                    phase: "pricing-ready-commit".to_string(),
                                    status: "returned".to_string(),
                                    source_block: block_num,
                                    wall_ms: observer_wall_ms,
                                });
                                let task = Self::build_block_scan_task(
                                    next_task_id,
                                    committed_snap,
                                    now_ms,
                                    dry_run,
                                );
                                next_task_id = next_task_id.saturating_add(1);
                                let _ = self.evaluate_opportunity_task(&task, evaluator)?;
                                opportunity_tasks_dispatched += 1;
                                *dispatched_by_source.entry(task.source).or_insert(0) += 1;
                            }
                            Err(_reject_err) => {
                                stale_pricing_ready_rejected += 1;
                                let _ = self.telemetry.record_block_timing(&BlockTimingRecord {
                                    phase: "pricing-ready-commit".to_string(),
                                    status: "rejected_stale".to_string(),
                                    source_block: block_num,
                                    wall_ms: observer_wall_ms,
                                });
                            }
                        }
                    }
                    Some(BlockEvent::EndOfStream { .. }) | None => {
                        block_done = true;
                        if self.entry_mode == EntryMode::Live {
                            self.orderflow_feed.stop_ingress();
                        }
                    }
                },
                NextFeedEvent::Orderflow(of_ev) => match of_ev {
                    Some(ev) => {
                        orderflow_events_processed += 1;
                        let resolved_tb = Self::resolve_orderflow_target_block(&ev)
                            .map_err(|e| e.to_string())?;
                        let snapshot = self.r2_overlay.current_snapshot();
                        let committed = self.r2_overlay.is_context_committed();
                        // G-03: Persist lossless victim payload provenance (`orderflow-journal/payloads.jsonl`)
                        // whenever non-StateStream victim orderflow is admitted in live or replay runs!
                        let _ = self
                            .telemetry
                            .record_orderflow_payload_provenance_event(snapshot.block_number, &ev);
                        if Self::is_orderflow_ready_for_snapshot(
                            resolved_tb,
                            snapshot.block_number,
                            committed,
                        ) {
                            self.dispatch_ready_orderflow_event(
                                ev,
                                snapshot,
                                dry_run,
                                evaluator,
                                &mut next_task_id,
                                &mut stale_orderflow_events_skipped,
                                &mut opportunity_tasks_dispatched,
                                &mut dispatched_by_source,
                            )?;
                        } else if block_done {
                            // P0-15 Bug 2: Block feed ended — NEVER bind future events (`> H+1`)
                            // onto stale last snapshot `H`!
                            dropped_after_block_eos = dropped_after_block_eos.saturating_add(1);
                            let _ = self.telemetry.emit_live_log_line(&format!(
                                "[searcher/orderflow-eos] dropped_after_block_eos=1 total_dropped_after_block_eos={dropped_after_block_eos} last_snapshot_block={} target_block={resolved_tb:?}",
                                snapshot.block_number
                            ));
                        } else {
                            let buf_res = Self::buffer_future_orderflow_event(
                                ev,
                                resolved_tb,
                                &mut pending_future_by_target,
                                &mut pending_untargeted_orderflow,
                                &mut pending_future_count,
                                MAX_PENDING_FUTURE_ORDERFLOW,
                            );
                            match buf_res {
                                FutureBufferInsertOutcome::Buffered => {}
                                FutureBufferInsertOutcome::EvictedFarthest => {
                                    future_buffer_evicted = future_buffer_evicted.saturating_add(1);
                                    data_incomplete = true;
                                }
                                FutureBufferInsertOutcome::OverflowDropped => {
                                    future_buffer_overflow =
                                        future_buffer_overflow.saturating_add(1);
                                    data_incomplete = true;
                                    let _ = self.telemetry.emit_live_log_line(&format!(
                                        "[searcher/orderflow-buffer] data_incomplete=true future_buffer_overflow={future_buffer_overflow} target_block={resolved_tb:?}"
                                    ));
                                }
                            }
                        }
                    }
                    None => {
                        orderflow_done = true;
                    }
                },
            }
        }

        self.orderflow_feed.stop_ingress();
        let shutdown_phases = self.telemetry.execute_ordered_shutdown(data_incomplete)?;

        Ok(SearcherRunSummary {
            entry_mode: self.entry_mode,
            block_events_processed,
            reorgs_processed,
            snapshots_committed,
            static_topology_ptr_reused_all,
            orderflow_events_processed,
            stale_orderflow_events_skipped,
            stale_pricing_ready_rejected,
            opportunity_tasks_dispatched,
            dispatched_by_source,
            final_execution_epoch: self
                .r2_overlay
                .current_execution_epoch()
                .max(self.block_feed.current_execution_epoch()),
            shutdown_phases,
            future_buffer_evicted,
            future_buffer_overflow,
            dropped_after_block_eos,
            data_incomplete,
        })
    }

    #[inline]
    fn is_orderflow_ready_for_snapshot(
        resolved_target_block: Option<u64>,
        current_snapshot_block: u64,
        context_committed: bool,
    ) -> bool {
        if !context_committed {
            return false;
        }
        match resolved_target_block {
            Some(tb) => tb <= current_snapshot_block.saturating_add(1),
            None => true,
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn dispatch_ready_orderflow_event(
        &self,
        ev: OrderflowEvent,
        snapshot: Arc<BlockSnapshot>,
        dry_run: bool,
        evaluator: &dyn OpportunityEvaluator,
        next_task_id: &mut u64,
        stale_orderflow_events_skipped: &mut u64,
        opportunity_tasks_dispatched: &mut u64,
        dispatched_by_source: &mut BTreeMap<OpportunitySource, u64>,
    ) -> Result<(), String> {
        match Self::normalize_orderflow_event(*next_task_id, ev, snapshot, dry_run) {
            Ok(task) => {
                *next_task_id = next_task_id.saturating_add(1);
                let outcome = self.evaluate_opportunity_task(&task, evaluator)?;
                if matches!(
                    outcome.reason.as_deref(),
                    Some("target_block_in_past" | "stale_committed_bundle")
                ) {
                    *stale_orderflow_events_skipped += 1;
                } else {
                    *opportunity_tasks_dispatched += 1;
                    *dispatched_by_source.entry(task.source).or_insert(0) += 1;
                }
                Ok(())
            }
            Err(OrderflowTargetBindingError::TargetBlockInPast { .. }) => {
                *stale_orderflow_events_skipped += 1;
                Ok(())
            }
            Err(err @ OrderflowTargetBindingError::TargetBlockMismatch { .. }) => {
                Err(err.to_string())
            }
        }
    }

    /// P0-15 prioritized future-orderflow buffer insertion:
    /// - When below `max_cap`: inserts directly into `by_target[tb]` (or `untargeted`).
    /// - When at `max_cap` and `tb < H_farthest` (or untargeted while `by_target` non-empty):
    ///   evicts one item from `H_farthest` so distant-future bursts NEVER starve `H+1`!
    /// - When at `max_cap` and `tb >= H_farthest`: rejects new farthest-or-beyond item with
    ///   `OverflowDropped` (recording `data_incomplete / future_buffer_overflow`).
    fn buffer_future_orderflow_event(
        ev: OrderflowEvent,
        resolved_tb: Option<u64>,
        by_target: &mut BTreeMap<u64, VecDeque<OrderflowEvent>>,
        untargeted: &mut VecDeque<OrderflowEvent>,
        total_buffered: &mut usize,
        max_cap: usize,
    ) -> FutureBufferInsertOutcome {
        if max_cap == 0 {
            return FutureBufferInsertOutcome::OverflowDropped;
        }
        let mut evicted_farthest = false;
        if *total_buffered >= max_cap {
            let farthest_key = by_target.keys().next_back().copied();
            let can_evict = match (resolved_tb, farthest_key) {
                (Some(tb), Some(h_farthest)) => tb < h_farthest,
                (None, Some(_)) => true,
                _ => false,
            };
            if !can_evict {
                return FutureBufferInsertOutcome::OverflowDropped;
            }
            if let Some(last_key) = farthest_key {
                if let Some(q) = by_target.get_mut(&last_key) {
                    if q.pop_back().is_some() {
                        *total_buffered = total_buffered.saturating_sub(1);
                        evicted_farthest = true;
                    }
                    if q.is_empty() {
                        by_target.remove(&last_key);
                    }
                }
            }
            if !evicted_farthest {
                return FutureBufferInsertOutcome::OverflowDropped;
            }
        }
        match resolved_tb {
            Some(tb) => {
                by_target.entry(tb).or_default().push_back(ev);
                *total_buffered = total_buffered.saturating_add(1);
            }
            None => {
                untargeted.push_back(ev);
                *total_buffered = total_buffered.saturating_add(1);
            }
        }
        if evicted_farthest {
            FutureBufferInsertOutcome::EvictedFarthest
        } else {
            FutureBufferInsertOutcome::Buffered
        }
    }

    /// Routes `BlockEvent::PricingReady` strictly through validated
    /// [`R2OverlayCoordinator::commit_block_snapshot`] (`P0-10`), rejecting stale or mismatched
    /// epochs/heads fail-closed without mutating `CommittedBlockBundle`.
    pub fn commit_pricing_ready_snapshot(
        &self,
        snapshot: Arc<BlockSnapshot>,
        execution_epoch: u64,
    ) -> Result<CommitSnapshotOutcome, String> {
        if execution_epoch == 0
            || snapshot.execution_epoch == 0
            || snapshot.execution_epoch != execution_epoch
        {
            return Err(format!(
                "pricing_ready: invalid or mismatched execution_epoch event={execution_epoch} snapshot={}",
                snapshot.execution_epoch
            ));
        }
        let prev = self.r2_overlay.current_snapshot();
        let is_authority_refresh = self.r2_overlay.is_context_committed()
            && prev.block_number == snapshot.block_number
            && prev.block_hash == snapshot.block_hash
            && prev.execution_epoch == snapshot.execution_epoch;
        self.r2_overlay.commit_block_snapshot(
            snapshot,
            CommitSnapshotMeta {
                incremental_quotes: true,
                is_authority_refresh,
                ..CommitSnapshotMeta::default()
            },
        )
    }

    /// Resolves the canonical target block for an [`OrderflowEvent`] (`N03`):
    /// - Inherits protocol payload `target_block` (`Servo`, `Claim`, `StateStream`) when outer
    ///   `event.target_block` is `None`;
    /// - Fails closed with [`OrderflowTargetBindingError::TargetBlockMismatch`] when BOTH outer
    ///   and payload `target_block` are present and disagree.
    pub fn resolve_orderflow_target_block(
        event: &OrderflowEvent,
    ) -> Result<Option<u64>, OrderflowTargetBindingError> {
        let payload_tb = extract_payload_target_block(&event.payload);
        match (event.target_block, payload_tb) {
            (Some(outer), Some(inner)) if outer != inner => {
                Err(OrderflowTargetBindingError::TargetBlockMismatch {
                    outer_target_block: outer,
                    payload_target_block: inner,
                })
            }
            (Some(outer), _) => Ok(Some(outer)),
            (None, Some(inner)) => Ok(Some(inner)),
            (None, None) => Ok(None),
        }
    }

    /// Single unified hot-path dispatch entry point (`D2` + `N03`) invoked identically for
    /// `BlockScan` and all 6 orderflow backrun modes (`StateStream`, `PublicMempool`,
    /// `MevBlocker`, `Servo`, `MevShare`, `Claim`).
    pub fn evaluate_opportunity_task(
        &self,
        task: &OpportunityTask,
        evaluator: &dyn OpportunityEvaluator,
    ) -> Result<OpportunityEvalOutcome, String> {
        if task.cancel_token.load(Ordering::Acquire) {
            return Ok(OpportunityEvalOutcome {
                evaluated: false,
                skipped_cancelled: true,
                waves_submitted: 0,
                reason: Some("task_cancelled_pre_eval".to_string()),
            });
        }
        // N03: Enforce outer-vs-payload target_block consistency and historical snapshot safety.
        let payload_tb = task
            .victim_context
            .as_ref()
            .and_then(extract_payload_target_block);
        let effective_tb = match (task.target_block, payload_tb) {
            (Some(outer), Some(inner)) if outer != inner => {
                return Err(OrderflowTargetBindingError::TargetBlockMismatch {
                    outer_target_block: outer,
                    payload_target_block: inner,
                }
                .to_string());
            }
            (Some(outer), _) => Some(outer),
            (None, Some(inner)) => Some(inner),
            (None, None) => None,
        };
        if let Some(tb) = effective_tb {
            if task.block_snapshot.block_number >= tb {
                return Ok(OpportunityEvalOutcome {
                    evaluated: false,
                    skipped_cancelled: false,
                    waves_submitted: 0,
                    reason: Some("target_block_in_past".to_string()),
                });
            }
        }
        // P0-06: Atomically validate ALL 4 committed bundle identity fields
        // (`block_number`, `block_hash`, `graph_generation`, `execution_epoch`) before invoking
        // `evaluator`, cancelling any stale/superseded task immediately!
        if self
            .r2_overlay
            .validate_task_bundle(
                task.block_snapshot.block_number,
                task.block_snapshot.block_hash,
                task.block_snapshot.graph_generation,
                task.block_snapshot.execution_epoch,
            )
            .is_none()
        {
            task.cancel_token.store(true, Ordering::Release);
            return Ok(OpportunityEvalOutcome {
                evaluated: false,
                skipped_cancelled: true,
                waves_submitted: 0,
                reason: Some("stale_committed_bundle".to_string()),
            });
        }
        let ctx = OpportunityEvalContext {
            entry_mode: self.entry_mode,
            clock: self.clock.as_ref(),
            r2_overlay: self.r2_overlay.as_ref(),
            wave_sink: self.wave_sink.as_ref(),
            telemetry: self.telemetry.as_ref(),
        };
        match evaluator.evaluate_opportunity_task(task, &ctx) {
            Ok(outcome) => Ok(outcome),
            Err(err) => {
                // P0-07: Single-task victim tx validation errors MUST NEVER terminate `SearcherCore`,
                // whereas genuine infrastructure errors (`revm_infra_error:*`, `ThreadDisciplineViolation`,
                // `MdbxUnavailable`, `mdbx_read_txn_error`) and all other fatal errors propagate as `Err`!
                if !crate::evaluator::is_fatal_infra_error(&err)
                    && (err.starts_with("victim_tx_invalid:")
                        || err.starts_with("tx_validation:")
                        || err.starts_with("malformed_raw_tx:"))
                {
                    Ok(OpportunityEvalOutcome {
                        evaluated: true,
                        skipped_cancelled: false,
                        waves_submitted: 0,
                        reason: Some(if err.starts_with("victim_tx_invalid:") {
                            err
                        } else {
                            format!("victim_tx_invalid:{err}")
                        }),
                    })
                } else {
                    Err(err)
                }
            }
        }
    }

    /// Constructs the canonical `BlockScan` [`OpportunityTask`] on every committed [`BlockSnapshot`]:
    /// `state_diff_overlay: None`, `seed_edge_ids` sourced directly from
    /// `snapshot.quote_overlay.changed_edge_ids`.
    pub fn build_block_scan_task(
        task_id: u64,
        snapshot: Arc<BlockSnapshot>,
        received_at_ms: u64,
        dry_run: bool,
    ) -> OpportunityTask {
        let seed_edge_ids: Vec<String> = snapshot
            .quote_overlay
            .changed_edge_ids
            .iter()
            .cloned()
            .collect();
        let target_block = Some(snapshot.block_number.saturating_add(1));
        OpportunityTask {
            task_id,
            source: OpportunitySource::BlockScan,
            stream_name: "block-scan".to_string(),
            tier: OpportunitySource::BlockScan.hot_pool_tier(),
            block_snapshot: snapshot,
            state_diff_overlay: None,
            r2_targets: Vec::new(),
            seed_edge_ids,
            victim_context: None,
            channel_hint: Some(if dry_run {
                WaveChannelKind::DryRun
            } else {
                WaveChannelKind::BuilderBundle
            }),
            target_block,
            received_at_ms,
            cancel_token: Arc::new(AtomicBool::new(false)),
        }
    }

    /// Normalizes any [`OrderflowEvent`] across all 6 streams (including `Claim`) into the single
    /// unified [`OpportunityTask`] referencing the current lock-free `Arc<BlockSnapshot>`,
    /// enforcing target-block inheritance, outer-vs-payload mismatch rejection, and historical
    /// snapshot safety (`N03`).
    pub fn normalize_orderflow_event(
        task_id: u64,
        event: OrderflowEvent,
        snapshot: Arc<BlockSnapshot>,
        dry_run: bool,
    ) -> Result<OpportunityTask, OrderflowTargetBindingError> {
        let resolved_tb = Self::resolve_orderflow_target_block(&event)?;
        let target_block = match resolved_tb {
            Some(tb) => {
                if snapshot.block_number >= tb {
                    return Err(OrderflowTargetBindingError::TargetBlockInPast {
                        target_block: tb,
                        snapshot_block: snapshot.block_number,
                    });
                }
                Some(tb)
            }
            None => Some(snapshot.block_number.saturating_add(1)),
        };

        let source = OpportunitySource::from(event.stream_kind);
        let mut r2_targets_set: BTreeSet<String> = BTreeSet::new();
        let mut seed_edges_set: BTreeSet<String> = BTreeSet::new();

        let state_diff_overlay = match &event.payload {
            OrderflowPayload::StateStream(frame) => {
                for addr in frame
                    .priced_addresses
                    .iter()
                    .chain(frame.state_diff_addresses.iter())
                {
                    let lower = addr.trim().to_ascii_lowercase();
                    if !lower.is_empty() {
                        r2_targets_set.insert(lower.clone());
                        if let Ok(parsed) = lower.parse::<Address>() {
                            collect_topology_edges_for_pool(&snapshot, parsed, &mut seed_edges_set);
                        }
                    }
                }
                (!frame.merged_state_diff.is_empty()).then(|| frame.merged_state_diff.clone())
            }
            OrderflowPayload::PublicMempool { to, .. } => {
                if let Some(target_addr) = to {
                    r2_targets_set.insert(format!("{target_addr:#x}"));
                    collect_topology_edges_for_pool(&snapshot, *target_addr, &mut seed_edges_set);
                }
                None
            }
            OrderflowPayload::SimulatedCall(call) => {
                if let Some(target_addr) = call.to {
                    r2_targets_set.insert(format!("{target_addr:#x}"));
                    collect_topology_edges_for_pool(&snapshot, target_addr, &mut seed_edges_set);
                }
                None
            }
            OrderflowPayload::Claim {
                target_contract, ..
            } => {
                r2_targets_set.insert(format!("{target_contract:#x}"));
                collect_topology_edges_for_pool(&snapshot, *target_contract, &mut seed_edges_set);
                None
            }
            OrderflowPayload::MevBlocker { .. }
            | OrderflowPayload::Servo { .. }
            | OrderflowPayload::MevShare { .. } => None,
        };

        let channel_hint = Some(if dry_run {
            WaveChannelKind::DryRun
        } else {
            match source {
                OpportunitySource::MevBlocker => WaveChannelKind::MevBlocker,
                OpportunitySource::Servo => WaveChannelKind::Servo,
                OpportunitySource::MevShare => WaveChannelKind::MevShare,
                OpportunitySource::BlockScan
                | OpportunitySource::StateStream
                | OpportunitySource::PublicMempool
                | OpportunitySource::Claim => WaveChannelKind::BuilderBundle,
            }
        });

        Ok(OpportunityTask {
            task_id,
            source,
            stream_name: event.stream_name,
            tier: event.tier,
            block_snapshot: snapshot,
            state_diff_overlay,
            r2_targets: r2_targets_set.into_iter().collect(),
            seed_edge_ids: seed_edges_set.into_iter().collect(),
            victim_context: Some(event.payload),
            channel_hint,
            target_block,
            received_at_ms: event.received_at_ms,
            cancel_token: event.cancel_token,
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum FutureBufferInsertOutcome {
    Buffered,
    EvictedFarthest,
    OverflowDropped,
}

fn collect_topology_edges_for_pool(
    snapshot: &BlockSnapshot,
    pool: Address,
    out: &mut BTreeSet<String>,
) {
    if let Some(indices) = snapshot.static_topology.edges_by_pool.get(&pool) {
        for &idx in indices {
            if let Some(rec) = snapshot.static_topology.edges.get(idx) {
                out.insert(rec.edge_id.clone());
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, AtomicUsize};
    use std::sync::Mutex;

    use alloy_primitives::{address, Bytes};
    use mev_contracts::{
        BlockFeedSource, BoxFuture, EdgeQuoteEntry, HotPoolTier, OrderflowStreamKind,
        QuoteDependencyCheckRequest, QuoteDependencyCheckResult, RevokeOrReplaceOutcome,
        RevokeOrReplaceRequest, RunDirContract, ShardedQuoteMap, SignedWavePayload,
        SqlTraceEventRow, StaticEdgeRecord, StaticTopology, StreamFrameSnapshot, VirtualClock,
        WaveCandidate, WaveDisposition, WaveDispositionKind,
    };
    use tokio::sync::mpsc;

    const WETH: Address = address!("c02aaa39b223fe8d0a0e5c4f27ead9083c756cc2");
    const USDC: Address = address!("a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48");
    const POOL_A: Address = address!("1111111111111111111111111111111111111111");
    const CLAIM_TARGET: Address = address!("2222222222222222222222222222222222222222");

    struct ChannelBlockFeed {
        rx: mpsc::Receiver<BlockEvent>,
        epoch: AtomicU64,
    }

    impl BlockFeed for ChannelBlockFeed {
        fn source_kind(&self) -> BlockFeedSource {
            BlockFeedSource::ReplayDisk
        }

        fn current_execution_epoch(&self) -> u64 {
            self.epoch.load(Ordering::Acquire)
        }

        fn invalidate_context(&self, _reason: &str, _clock: &dyn RuntimeClock) -> u64 {
            self.epoch.fetch_add(1, Ordering::AcqRel) + 1
        }

        fn next_event<'a>(
            &'a mut self,
            _clock: &'a dyn RuntimeClock,
        ) -> BoxFuture<'a, Option<BlockEvent>> {
            Box::pin(async move { self.rx.recv().await })
        }
    }

    struct ChannelOrderflowFeed {
        rx: mpsc::Receiver<OrderflowEvent>,
        stopped: AtomicBool,
    }

    impl OrderflowFeed for ChannelOrderflowFeed {
        fn subscribed_streams(&self) -> Vec<OrderflowStreamKind> {
            vec![
                OrderflowStreamKind::StateStream,
                OrderflowStreamKind::PublicMempool,
                OrderflowStreamKind::MevBlocker,
                OrderflowStreamKind::Servo,
                OrderflowStreamKind::MevShare,
                OrderflowStreamKind::Claim,
            ]
        }

        fn next_event<'a>(
            &'a mut self,
            _clock: &'a dyn RuntimeClock,
        ) -> BoxFuture<'a, Option<OrderflowEvent>> {
            Box::pin(async move {
                if self.stopped.load(Ordering::Acquire) {
                    return None;
                }
                self.rx.recv().await
            })
        }

        fn stop_ingress(&self) {
            self.stopped.store(true, Ordering::Release);
        }
    }

    struct MockWaveSink {
        tag: AtomicUsize,
    }

    impl WaveSink for MockWaveSink {
        fn channel_kind(&self) -> WaveChannelKind {
            WaveChannelKind::DryRun
        }

        fn validate_quote_dependencies(
            &self,
            _req: &QuoteDependencyCheckRequest,
        ) -> QuoteDependencyCheckResult {
            QuoteDependencyCheckResult::ok()
        }

        fn sign_wave(
            &self,
            _candidate: &WaveCandidate,
            clock: &dyn RuntimeClock,
        ) -> Result<SignedWavePayload, String> {
            let now = clock.now_unix_ms();
            Ok(SignedWavePayload {
                raw_tx: Bytes::from_static(&[0x02]),
                tx_hash: B256::repeat_byte(0xab),
                nonce: 1,
                signed_at_ms: now,
                first_wave_ready_at_ms: now,
            })
        }

        fn submit_wave(
            &self,
            candidate: &WaveCandidate,
            clock: &dyn RuntimeClock,
        ) -> WaveDisposition {
            let _ = self.tag.fetch_add(1, Ordering::Relaxed);
            WaveDisposition {
                stream_name: candidate.stream_name.clone(),
                connection_epoch: candidate.connection_epoch,
                seq: candidate.seq,
                target_block: candidate.target_block,
                logical_replacement_uuid: candidate.logical_replacement_uuid.clone(),
                cancel_gen: candidate.cancel_gen,
                revision: candidate.revision,
                wave_index: candidate.wave_index,
                channel: WaveChannelKind::DryRun,
                kind: WaveDispositionKind::DryRunSignedReady,
                first_wave_ready_at_ms: Some(clock.now_unix_ms()),
                signed_tx_hash: Some(B256::repeat_byte(0xab)),
                submission_id: Some("dry-1".to_string()),
                reason: None,
                remote_order_unknown: false,
            }
        }

        fn revoke_or_replace(
            &self,
            _req: &RevokeOrReplaceRequest,
            _clock: &dyn RuntimeClock,
        ) -> Result<RevokeOrReplaceOutcome, String> {
            Ok(RevokeOrReplaceOutcome::DryRunRecorded)
        }
    }

    #[derive(Default)]
    struct MockTelemetry {
        timings: Mutex<Vec<BlockTimingRecord>>,
        shutdown_called: AtomicBool,
    }

    impl TelemetryAndJournal for MockTelemetry {
        fn run_dir_contract(&self) -> &RunDirContract {
            static CONTRACT: std::sync::OnceLock<RunDirContract> = std::sync::OnceLock::new();
            CONTRACT.get_or_init(|| RunDirContract::from_run_dir("/tmp/d2-unity-test"))
        }

        fn emit_live_log_line(&self, _line: &str) -> Result<(), String> {
            Ok(())
        }

        fn record_block_timing(&self, timing: &BlockTimingRecord) -> Result<(), String> {
            self.timings
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .push(timing.clone());
            Ok(())
        }

        fn record_wave_disposition(&self, _disposition: &WaveDisposition) -> Result<(), String> {
            Ok(())
        }

        fn record_trace_event(&self, _row: &SqlTraceEventRow) -> Result<(), String> {
            Ok(())
        }

        fn execute_ordered_shutdown(&self, _had_gap: bool) -> Result<Vec<ShutdownPhase>, String> {
            self.shutdown_called.store(true, Ordering::Release);
            Ok(ShutdownPhase::ORDERED_SEQUENCE.to_vec())
        }
    }

    fn mk_safety_config() -> LiveSafetyConfig {
        LiveSafetyConfig {
            chain_id: 1,
            dry_run: true,
            broadcast_enabled: false,
            max_single_tx_eth_wei: U256::from(1_000_000_000_000_000_000u128),
            min_owner_eth_balance_wei: U256::from(100_000_000_000_000_000u128),
            max_gas_price_wei: U256::from(500_000_000_000u128),
            min_net_profit_wei: U256::from(1u64),
            require_pending_bounded_live_session: false,
            require_coinbase_tipper_deployed: false,
            enforce_standing_position_safety: true,
            require_trusted_metadata_for_wave: false,
            executor_address: address!("c02fc3e648d963f146f60bceb3c5a5488eb333e9"),
            owner_address: address!("b8578b6de173c8554ff0390db5a7effa567dda3c"),
            coinbase_tipper_address: address!("3333333333333333333333333333333333333333"),
            authorized_run_dir: "/tmp/d2-unity-test".to_string(),
            protected_addresses: vec![WETH],
        }
    }

    struct ChangedEdgePricer {
        changed_by_block: BTreeMap<u64, BTreeSet<String>>,
    }

    impl BlockHeadPricer for ChangedEdgePricer {
        fn price_block(
            &mut self,
            req: &HeadPricingRequest<'_>,
            _clock: &dyn RuntimeClock,
        ) -> Result<HeadPricingResult, String> {
            let changed = self
                .changed_by_block
                .get(&req.header.number)
                .cloned()
                .unwrap_or_default();
            let mut quotes = req.prev_snapshot.quote_overlay.quotes.clone();
            for eid in &changed {
                quotes.insert(
                    eid.clone(),
                    EdgeQuoteEntry {
                        amount_in_raw: U256::from(1_000u64),
                        amount_out_raw: U256::from(1_100u64),
                    },
                );
            }
            let next_overlay = Arc::new(QuoteOverlay {
                block_number: req.header.number,
                block_hash: req.header.hash,
                quotes,
                changed_edge_ids: changed,
                removed_edge_ids: BTreeSet::new(),
                disabled_edge_ids: BTreeSet::new(),
                token_to_weth_ratios: BTreeMap::new(),
                force_refresh_edge_ids: BTreeSet::new(),
            });
            let next_snapshot = build_next_block_snapshot(
                req.prev_snapshot,
                req.execution_epoch,
                req.prev_snapshot.graph_generation.saturating_add(1),
                req.header.number,
                req.header.hash,
                req.header.parent_hash,
                req.header.timestamp_sec,
                req.header.base_fee_per_gas_wei,
                compute_next_base_fee_wei(req.header),
                req.header.gas_limit,
                req.header.gas_used,
                next_overlay,
            );
            Ok(HeadPricingResult {
                next_snapshot,
                commit_meta: CommitSnapshotMeta::default(),
                repriced_edge_count: 1,
            })
        }
    }

    #[derive(Clone)]
    struct RecordedTaskObservation {
        source: OpportunitySource,
        block_number: u64,
        snapshot_ptr_matches_current: bool,
        topo_ptr_matches_expected: bool,
        wave_sink_ptr_matches: bool,
        telemetry_ptr_matches: bool,
        clock_ptr_matches: bool,
        has_state_diff_overlay: bool,
        seed_edge_ids: Vec<String>,
        r2_targets: Vec<String>,
        tier: HotPoolTier,
    }

    struct RecordingEvaluator {
        expected_topo: Arc<StaticTopology>,
        expected_clock_ptr: usize,
        expected_wave_sink_ptr: usize,
        expected_telemetry_ptr: usize,
        observed: Mutex<Vec<RecordedTaskObservation>>,
    }

    impl OpportunityEvaluator for RecordingEvaluator {
        fn evaluate_opportunity_task(
            &self,
            task: &OpportunityTask,
            ctx: &OpportunityEvalContext<'_>,
        ) -> Result<OpportunityEvalOutcome, String> {
            let current_snap = ctx.r2_overlay.current_snapshot();
            let clock_ptr = (ctx.clock as *const dyn RuntimeClock) as *const () as usize;
            let sink_ptr = (ctx.wave_sink as *const dyn WaveSink) as *const () as usize;
            let tel_ptr = (ctx.telemetry as *const dyn TelemetryAndJournal) as *const () as usize;

            self.observed
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .push(RecordedTaskObservation {
                    source: task.source,
                    block_number: task.block_snapshot.block_number,
                    snapshot_ptr_matches_current: Arc::ptr_eq(&task.block_snapshot, &current_snap),
                    topo_ptr_matches_expected: Arc::ptr_eq(
                        &task.block_snapshot.static_topology,
                        &self.expected_topo,
                    ),
                    wave_sink_ptr_matches: sink_ptr == self.expected_wave_sink_ptr,
                    telemetry_ptr_matches: tel_ptr == self.expected_telemetry_ptr,
                    clock_ptr_matches: clock_ptr == self.expected_clock_ptr,
                    has_state_diff_overlay: task.state_diff_overlay.is_some(),
                    seed_edge_ids: task.seed_edge_ids.clone(),
                    r2_targets: task.r2_targets.clone(),
                    tier: task.tier,
                });
            Ok(OpportunityEvalOutcome {
                evaluated: true,
                skipped_cancelled: false,
                waves_submitted: 0,
                reason: None,
            })
        }
    }

    fn mk_header(number: u64, hash_byte: u8, parent_byte: u8) -> BlockHeaderSummary {
        BlockHeaderSummary {
            number,
            hash: B256::repeat_byte(hash_byte),
            parent_hash: B256::repeat_byte(parent_byte),
            timestamp_sec: 1_798_200_000 + number * 12,
            base_fee_per_gas_wei: 10_000_000_000,
            gas_limit: 36_000_000,
            gas_used: 18_000_000,
            slot: Some(10_000 + number),
        }
    }

    #[tokio::test]
    async fn d2_concurrent_searcher_core_unifies_blockscan_and_all_six_orderflow_modes_including_claim()
    {
        let topo = StaticTopology::build(
            1,
            "d2-unity-fp",
            B256::repeat_byte(0x55),
            vec![
                StaticEdgeRecord {
                    edge_id: "edge-pool-a".into(),
                    pool_address: POOL_A,
                    instance_key: format!("{POOL_A:#x}"),
                    token_in: WETH,
                    token_out: USDC,
                    state_resource_key: format!("{POOL_A:#x}"),
                    conflict_resources: vec![format!("{POOL_A:#x}")],
                    is_standby: false,
                    is_protocol: false,
                    conversion: true,
                    leaves_standing_position: false,
                    slot_kind: "swap".into(),
                    protocol_action: None,
                    edge_kind: "swap".into(),
                },
                StaticEdgeRecord {
                    edge_id: "edge-claim-target".into(),
                    pool_address: CLAIM_TARGET,
                    instance_key: format!("{CLAIM_TARGET:#x}"),
                    token_in: WETH,
                    token_out: USDC,
                    state_resource_key: format!("{CLAIM_TARGET:#x}"),
                    conflict_resources: vec![format!("{CLAIM_TARGET:#x}")],
                    is_standby: false,
                    is_protocol: false,
                    conversion: true,
                    leaves_standing_position: false,
                    slot_kind: "claim".into(),
                    protocol_action: None,
                    edge_kind: "claim".into(),
                },
            ],
        );

        let initial_snap = Arc::new(BlockSnapshot {
            execution_epoch: 0,
            graph_generation: 0,
            block_number: 99,
            block_hash: B256::repeat_byte(0x09),
            parent_hash: B256::ZERO,
            timestamp_sec: 1_798_200_000,
            base_fee_per_gas_wei: 10_000_000_000,
            next_base_fee_wei: 10_000_000_000,
            gas_limit: 36_000_000,
            gas_used: 18_000_000,
            static_topology: Arc::clone(&topo),
            quote_overlay: Arc::new(QuoteOverlay {
                block_number: 99,
                block_hash: B256::repeat_byte(0x09),
                quotes: ShardedQuoteMap::new(),
                ..QuoteOverlay::default()
            }),
        });

        let clock: Arc<dyn RuntimeClock> = Arc::new(VirtualClock::new(1_798_200_500_000));
        let snapshots = Arc::new(BlockSnapshotStore::new(Arc::clone(&initial_snap)));
        let r2_overlay = Arc::new(R2OverlayCoordinator::new(Arc::clone(&snapshots)));
        let wave_sink: Arc<dyn WaveSink> = Arc::new(MockWaveSink {
            tag: AtomicUsize::new(0),
        });
        let telemetry: Arc<dyn TelemetryAndJournal> = Arc::new(MockTelemetry::default());

        let (block_tx, block_rx) = mpsc::channel::<BlockEvent>(16);
        let (of_tx, of_rx) = mpsc::channel::<OrderflowEvent>(16);

        // Interleave blocks and ALL 6 OrderflowStreamKinds CONCURRENTLY across block boundaries!
        let producer = tokio::spawn(async move {
            let h100 = mk_header(100, 0x10, 0x09);
            let h101 = mk_header(101, 0x11, 0x10);
            let _ = block_tx
                .send(BlockEvent::NewHead {
                    header: h100,
                    source: BlockFeedSource::BeaconSse,
                    execution_epoch: 1,
                    received_at_ms: 1_798_200_500_000,
                })
                .await;
            tokio::time::sleep(std::time::Duration::from_millis(15)).await;

            // Emit 3 orderflow events DURING block 100 (proving concurrent tokio::select! before block 101 arrives!)
            let mut ss_diff = BTreeMap::new();
            ss_diff.insert(
                format!("{POOL_A:#x}"),
                BTreeMap::from([(format!("{:#x}", B256::ZERO), format!("{:#x}", B256::repeat_byte(0x42)))]),
            );
            let ss_frame = StreamFrameSnapshot {
                stream_name: "bombora".into(),
                ws_url: "wss://bombora.local".into(),
                connection_epoch: 1,
                seq: 1,
                target_block: Some(101),
                target_slot: Some(10_101),
                fee_recipient: None,
                has_trusted_metadata: true,
                received_at_ms: 1_798_200_500_100.0,
                earliest_expires_at_ms: 1_798_200_505_000.0,
                active_venue_count: 1,
                venues: Vec::new(),
                priced_addresses: vec![format!("{POOL_A:#x}")],
                state_diff_addresses: vec![format!("{POOL_A:#x}")],
                withdrawn_addresses: Vec::new(),
                conflicting_addresses: Vec::new(),
                merged_state_diff: ss_diff,
                state_diff_digest: "0x01".into(),
                slot_count: 1,
                venue_input_digests: None,
            };

            let block100_events = vec![
                OrderflowEvent {
                    stream_kind: OrderflowStreamKind::StateStream,
                    stream_name: "bombora".into(),
                    tier: OrderflowStreamKind::StateStream.hot_pool_tier(),
                    connection_epoch: 1,
                    seq: 1,
                    target_block: Some(101),
                    received_at_ms: 1_798_200_500_100,
                    payload: OrderflowPayload::StateStream(Box::new(ss_frame)),
                    cancel_token: Arc::new(AtomicBool::new(false)),
                },
                OrderflowEvent {
                    stream_kind: OrderflowStreamKind::PublicMempool,
                    stream_name: "mempool".into(),
                    tier: OrderflowStreamKind::PublicMempool.hot_pool_tier(),
                    connection_epoch: 1,
                    seq: 2,
                    target_block: Some(101),
                    received_at_ms: 1_798_200_500_150,
                    payload: OrderflowPayload::PublicMempool {
                        tx_hash: B256::repeat_byte(0x21),
                        from: address!("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"),
                        to: Some(POOL_A),
                        raw_tx: Bytes::from_static(&[0x02, 0xf8]),
                    },
                    cancel_token: Arc::new(AtomicBool::new(false)),
                },
                OrderflowEvent {
                    stream_kind: OrderflowStreamKind::MevBlocker,
                    stream_name: "mev-blocker".into(),
                    tier: OrderflowStreamKind::MevBlocker.hot_pool_tier(),
                    connection_epoch: 1,
                    seq: 3,
                    target_block: Some(101),
                    received_at_ms: 1_798_200_500_200,
                    payload: OrderflowPayload::MevBlocker {
                        tx_hash: B256::repeat_byte(0x22),
                        hint_json: "{}".into(),
                    },
                    cancel_token: Arc::new(AtomicBool::new(false)),
                },
            ];
            for ev in block100_events {
                let _ = of_tx.send(ev).await;
            }
            tokio::time::sleep(std::time::Duration::from_millis(15)).await;

            // Advance to block 101!
            let _ = block_tx
                .send(BlockEvent::NewHead {
                    header: h101,
                    source: BlockFeedSource::RethNewHeads,
                    execution_epoch: 2,
                    received_at_ms: 1_798_200_512_000,
                })
                .await;
            tokio::time::sleep(std::time::Duration::from_millis(15)).await;

            // Emit remaining 3 orderflow modes (Servo, MevShare, AND Claim!) DURING block 101!
            let block101_events = vec![
                OrderflowEvent {
                    stream_kind: OrderflowStreamKind::Servo,
                    stream_name: "servo".into(),
                    tier: OrderflowStreamKind::Servo.hot_pool_tier(),
                    connection_epoch: 1,
                    seq: 4,
                    target_block: Some(102),
                    received_at_ms: 1_798_200_512_100,
                    payload: OrderflowPayload::Servo {
                        order_id: "servo-1".into(),
                        target_block: 102,
                        raw_payload: "{}".into(),
                    },
                    cancel_token: Arc::new(AtomicBool::new(false)),
                },
                OrderflowEvent {
                    stream_kind: OrderflowStreamKind::MevShare,
                    stream_name: "mev-share".into(),
                    tier: OrderflowStreamKind::MevShare.hot_pool_tier(),
                    connection_epoch: 1,
                    seq: 5,
                    target_block: Some(102),
                    received_at_ms: 1_798_200_512_150,
                    payload: OrderflowPayload::MevShare {
                        hint_hash: B256::repeat_byte(0x33),
                        logs_json: "[]".into(),
                    },
                    cancel_token: Arc::new(AtomicBool::new(false)),
                },
                OrderflowEvent {
                    stream_kind: OrderflowStreamKind::Claim,
                    stream_name: "claim-stream".into(),
                    tier: OrderflowStreamKind::Claim.hot_pool_tier(),
                    connection_epoch: 1,
                    seq: 6,
                    target_block: Some(102),
                    received_at_ms: 1_798_200_512_200,
                    payload: OrderflowPayload::Claim {
                        claim_id: "claim-001".into(),
                        target_contract: CLAIM_TARGET,
                        target_block: 102,
                    },
                    cancel_token: Arc::new(AtomicBool::new(false)),
                },
            ];
            for ev in block101_events {
                let _ = of_tx.send(ev).await;
            }
            tokio::time::sleep(std::time::Duration::from_millis(15)).await;

            let _ = block_tx
                .send(BlockEvent::EndOfStream {
                    reason: "d2_test_complete".into(),
                })
                .await;
            drop(block_tx);
            drop(of_tx);
        });

        let evaluator = RecordingEvaluator {
            expected_topo: Arc::clone(&topo),
            expected_clock_ptr: (clock.as_ref() as *const dyn RuntimeClock) as *const () as usize,
            expected_wave_sink_ptr: (wave_sink.as_ref() as *const dyn WaveSink) as *const ()
                as usize,
            expected_telemetry_ptr: (telemetry.as_ref() as *const dyn TelemetryAndJournal)
                as *const () as usize,
            observed: Mutex::new(Vec::new()),
        };

        let pricer = ChangedEdgePricer {
            changed_by_block: BTreeMap::from([
                (100, BTreeSet::from(["edge-pool-a".to_string()])),
                (101, BTreeSet::from(["edge-claim-target".to_string()])),
            ]),
        };

        let mut core = SearcherCore {
            entry_mode: EntryMode::Replay,
            safety_config: mk_safety_config(),
            clock: Arc::clone(&clock),
            snapshots: Arc::clone(&snapshots),
            r2_overlay: Arc::clone(&r2_overlay),
            block_pricer: Box::new(pricer),
            block_feed: Box::new(ChannelBlockFeed {
                rx: block_rx,
                epoch: AtomicU64::new(0),
            }),
            orderflow_feed: Box::new(ChannelOrderflowFeed {
                rx: of_rx,
                stopped: AtomicBool::new(false),
            }),
            wave_sink: Arc::clone(&wave_sink),
            telemetry: Arc::clone(&telemetry),
        };

        let summary = core
            .run_until_complete_with_evaluator(&evaluator)
            .await
            .expect("concurrent D2 run must succeed");
        producer.await.expect("producer joined");

        assert_eq!(summary.block_events_processed, 2);
        assert_eq!(summary.snapshots_committed, 2);
        assert_eq!(summary.orderflow_events_processed, 6);
        assert_eq!(summary.opportunity_tasks_dispatched, 8);
        assert!(summary.static_topology_ptr_reused_all);
        assert_eq!(
            summary.shutdown_phases,
            ShutdownPhase::ORDERED_SEQUENCE.to_vec()
        );

        // Verify ALL 7 OpportunitySource variants (BlockScan + all 6 OrderflowStreamKinds incl. Claim)
        // flowed through the SINGLE OpportunityTask pipeline!
        assert_eq!(
            summary.dispatched_by_source.get(&OpportunitySource::BlockScan),
            Some(&2)
        );
        for src in [
            OpportunitySource::StateStream,
            OpportunitySource::PublicMempool,
            OpportunitySource::MevBlocker,
            OpportunitySource::Servo,
            OpportunitySource::MevShare,
            OpportunitySource::Claim,
        ] {
            assert_eq!(
                summary.dispatched_by_source.get(&src),
                Some(&1),
                "missing D2 dispatch for {src:?}"
            );
        }

        let obs = evaluator
            .observed
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone();
        assert_eq!(obs.len(), 8);

        // Verify concurrency/interleaving: first 3 orderflow events were evaluated on Block 100
        // BEFORE Block 101 arrived; remaining 3 (including Claim!) were evaluated on Block 101!
        let sources_and_blocks: Vec<(OpportunitySource, u64)> =
            obs.iter().map(|o| (o.source, o.block_number)).collect();
        assert_eq!(
            sources_and_blocks,
            vec![
                (OpportunitySource::BlockScan, 100),
                (OpportunitySource::StateStream, 100),
                (OpportunitySource::PublicMempool, 100),
                (OpportunitySource::MevBlocker, 100),
                (OpportunitySource::BlockScan, 101),
                (OpportunitySource::Servo, 101),
                (OpportunitySource::MevShare, 101),
                (OpportunitySource::Claim, 101),
            ]
        );

        // Every single task shares pointer-identical Arc<BlockSnapshot>, Arc<StaticTopology>,
        // RuntimeClock, WaveSink, and TelemetryAndJournal!
        for item in &obs {
            assert!(item.snapshot_ptr_matches_current);
            assert!(item.topo_ptr_matches_expected);
            assert!(item.clock_ptr_matches);
            assert!(item.wave_sink_ptr_matches);
            assert!(item.telemetry_ptr_matches);
        }

        // BlockScan tasks carry `state_diff_overlay: None` and `seed_edge_ids` from `changed_edge_ids`.
        assert!(!obs[0].has_state_diff_overlay);
        assert_eq!(obs[0].seed_edge_ids, vec!["edge-pool-a".to_string()]);
        assert_eq!(obs[0].tier, HotPoolTier::HighPriority);

        // StateStream carries `state_diff_overlay: Some(...)` and R2 targets.
        assert!(obs[1].has_state_diff_overlay);
        assert_eq!(obs[1].seed_edge_ids, vec!["edge-pool-a".to_string()]);
        assert_eq!(obs[1].tier, HotPoolTier::HighPriority);

        // Claim carries `r2_targets` + `seed_edge_ids` mapped from `target_contract` and BestEffort tier.
        assert!(!obs[7].has_state_diff_overlay);
        assert_eq!(obs[7].r2_targets, vec![format!("{CLAIM_TARGET:#x}")]);
        assert_eq!(obs[7].seed_edge_ids, vec!["edge-claim-target".to_string()]);
        assert_eq!(obs[7].tier, HotPoolTier::BestEffortMempool);
    }

    #[tokio::test]
    async fn d2_default_noop_run_until_complete_preserves_backwards_compatibility() {
        let topo = StaticTopology::build(1, "fp", B256::ZERO, Vec::new());
        let init = Arc::new(BlockSnapshot {
            execution_epoch: 0,
            graph_generation: 0,
            block_number: 10,
            block_hash: B256::repeat_byte(0x01),
            parent_hash: B256::ZERO,
            timestamp_sec: 1_798_000_000,
            base_fee_per_gas_wei: 10_000_000_000,
            next_base_fee_wei: 10_000_000_000,
            gas_limit: 36_000_000,
            gas_used: 18_000_000,
            static_topology: Arc::clone(&topo),
            quote_overlay: Arc::new(QuoteOverlay::default()),
        });
        let clock: Arc<dyn RuntimeClock> = Arc::new(VirtualClock::new(1_798_000_000_000));
        let snapshots = Arc::new(BlockSnapshotStore::new(init));
        let r2_overlay = Arc::new(R2OverlayCoordinator::new(Arc::clone(&snapshots)));
        let (btx, brx) = mpsc::channel(4);
        let (_otx, orx) = mpsc::channel(4);
        drop(_otx);
        let _ = btx
            .send(BlockEvent::NewHead {
                header: mk_header(11, 0x02, 0x01),
                source: BlockFeedSource::AcceptAnchor,
                execution_epoch: 1,
                received_at_ms: 1_798_000_000_000,
            })
            .await;
        let _ = btx
            .send(BlockEvent::EndOfStream {
                reason: "done".into(),
            })
            .await;
        drop(btx);

        let mut core = SearcherCore {
            entry_mode: EntryMode::Accept,
            safety_config: mk_safety_config(),
            clock,
            snapshots,
            r2_overlay,
            block_pricer: Box::new(ZeroCopyOverlayCarryPricer),
            block_feed: Box::new(ChannelBlockFeed {
                rx: brx,
                epoch: AtomicU64::new(0),
            }),
            orderflow_feed: Box::new(ChannelOrderflowFeed {
                rx: orx,
                stopped: AtomicBool::new(false),
            }),
            wave_sink: Arc::new(MockWaveSink {
                tag: AtomicUsize::new(0),
            }),
            telemetry: Arc::new(MockTelemetry::default()),
        };

        // Existing `run_until_complete()` (no evaluator argument) works unchanged!
        let summary = core
            .run_until_complete()
            .await
            .expect("default noop run_until_complete");
        assert_eq!(summary.block_events_processed, 1);
        assert_eq!(summary.opportunity_tasks_dispatched, 1);
        assert_eq!(summary.shutdown_phases.len(), 5);
    }

    struct ReadyQueueBlockFeed {
        events: VecDeque<BlockEvent>,
        yield_before_pop: bool,
        epoch: AtomicU64,
    }

    impl BlockFeed for ReadyQueueBlockFeed {
        fn source_kind(&self) -> BlockFeedSource {
            BlockFeedSource::ReplayDisk
        }

        fn current_execution_epoch(&self) -> u64 {
            self.epoch.load(Ordering::Acquire)
        }

        fn invalidate_context(&self, _reason: &str, _clock: &dyn RuntimeClock) -> u64 {
            self.epoch.fetch_add(1, Ordering::AcqRel) + 1
        }

        fn next_event<'a>(
            &'a mut self,
            _clock: &'a dyn RuntimeClock,
        ) -> BoxFuture<'a, Option<BlockEvent>> {
            Box::pin(async move {
                if self.events.is_empty() {
                    return None;
                }
                if self.yield_before_pop {
                    tokio::task::yield_now().await;
                }
                self.events.pop_front()
            })
        }
    }

    struct ReadyQueueOrderflowFeed {
        events: VecDeque<OrderflowEvent>,
        stopped: AtomicBool,
    }

    impl OrderflowFeed for ReadyQueueOrderflowFeed {
        fn subscribed_streams(&self) -> Vec<OrderflowStreamKind> {
            vec![
                OrderflowStreamKind::StateStream,
                OrderflowStreamKind::Servo,
                OrderflowStreamKind::Claim,
            ]
        }

        fn next_event<'a>(
            &'a mut self,
            _clock: &'a dyn RuntimeClock,
        ) -> BoxFuture<'a, Option<OrderflowEvent>> {
            Box::pin(async move {
                if self.stopped.load(Ordering::Acquire) {
                    return None;
                }
                self.events.pop_front()
            })
        }

        fn stop_ingress(&self) {
            self.stopped.store(true, Ordering::Release);
        }
    }

    struct TargetBindingRecorder {
        records: Mutex<Vec<(OpportunitySource, u64, Option<u64>)>>,
    }

    impl OpportunityEvaluator for TargetBindingRecorder {
        fn evaluate_opportunity_task(
            &self,
            task: &OpportunityTask,
            _ctx: &OpportunityEvalContext<'_>,
        ) -> Result<OpportunityEvalOutcome, String> {
            self.records
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .push((task.source, task.block_snapshot.block_number, task.target_block));
            Ok(OpportunityEvalOutcome {
                evaluated: true,
                skipped_cancelled: false,
                waves_submitted: 0,
                reason: None,
            })
        }
    }

    fn mk_snap_at(topo: Arc<StaticTopology>, block_number: u64, hash_byte: u8, epoch: u64, gen: u64) -> Arc<BlockSnapshot> {
        Arc::new(BlockSnapshot {
            execution_epoch: epoch,
            graph_generation: gen,
            block_number,
            block_hash: B256::repeat_byte(hash_byte),
            parent_hash: B256::repeat_byte(hash_byte.saturating_sub(1)),
            timestamp_sec: 1_798_200_000 + block_number * 12,
            base_fee_per_gas_wei: 10_000_000_000,
            next_base_fee_wei: 10_000_000_000,
            gas_limit: 36_000_000,
            gas_used: 18_000_000,
            static_topology: topo,
            quote_overlay: Arc::new(QuoteOverlay {
                block_number,
                block_hash: B256::repeat_byte(hash_byte),
                quotes: ShardedQuoteMap::new(),
                ..QuoteOverlay::default()
            }),
        })
    }

    #[tokio::test]
    async fn n03_sequential_and_event_overlap_replay_binds_orderflow_to_parent_h_not_h_plus_1() {
        // Astra N03 exact counterexample: block queue [H=200, H+1=201, EOS] and immediately-ready
        // orderflow event targeting target_block = H+1 = 201 -> MUST bind to snapshot.block_number == 200!
        for yield_before_pop in [false, true] {
            let topo = StaticTopology::build(1, "n03-fp", B256::repeat_byte(0x71), Vec::new());
            let init = mk_snap_at(Arc::clone(&topo), 199, 0x10, 0, 0);
            let clock: Arc<dyn RuntimeClock> = Arc::new(VirtualClock::new(1_798_200_500_000));
            let snapshots = Arc::new(BlockSnapshotStore::new(init));
            let r2_overlay = Arc::new(R2OverlayCoordinator::new(Arc::clone(&snapshots)));

            let h200 = mk_header(200, 0x20, 0x10);
            let h201 = mk_header(201, 0x21, 0x20);
            let block_feed = ReadyQueueBlockFeed {
                events: VecDeque::from(vec![
                    BlockEvent::NewHead {
                        header: h200,
                        source: BlockFeedSource::ReplayDisk,
                        execution_epoch: 1,
                        received_at_ms: 1_798_200_500_000,
                    },
                    BlockEvent::NewHead {
                        header: h201,
                        source: BlockFeedSource::ReplayDisk,
                        execution_epoch: 2,
                        received_at_ms: 1_798_200_512_000,
                    },
                    BlockEvent::EndOfStream {
                        reason: "replay_blocks_exhausted".into(),
                    },
                ]),
                yield_before_pop,
                epoch: AtomicU64::new(0),
            };
            let orderflow_feed = ReadyQueueOrderflowFeed {
                events: VecDeque::from(vec![OrderflowEvent {
                    stream_kind: OrderflowStreamKind::Servo,
                    stream_name: "servo".into(),
                    tier: OrderflowStreamKind::Servo.hot_pool_tier(),
                    connection_epoch: 1,
                    seq: 1,
                    target_block: Some(201),
                    received_at_ms: 1_798_200_500_100,
                    payload: OrderflowPayload::Servo {
                        order_id: "servo-n03".into(),
                        target_block: 201,
                        raw_payload: "{}".into(),
                    },
                    cancel_token: Arc::new(AtomicBool::new(false)),
                }]),
                stopped: AtomicBool::new(false),
            };

            let recorder = TargetBindingRecorder {
                records: Mutex::new(Vec::new()),
            };
            let mut core = SearcherCore {
                entry_mode: EntryMode::Replay,
                safety_config: mk_safety_config(),
                clock,
                snapshots,
                r2_overlay,
                block_pricer: Box::new(ZeroCopyOverlayCarryPricer),
                block_feed: Box::new(block_feed),
                orderflow_feed: Box::new(orderflow_feed),
                wave_sink: Arc::new(MockWaveSink {
                    tag: AtomicUsize::new(0),
                }),
                telemetry: Arc::new(MockTelemetry::default()),
            };

            let summary = core
                .run_until_complete_with_evaluator(&recorder)
                .await
                .expect("N03 sequential/event-overlap replay must succeed");
            assert_eq!(summary.block_events_processed, 2);
            assert_eq!(summary.orderflow_events_processed, 1);
            assert_eq!(summary.stale_orderflow_events_skipped, 0);

            let recs = recorder.records.lock().unwrap_or_else(|p| p.into_inner()).clone();
            assert_eq!(
                recs,
                vec![
                    (OpportunitySource::BlockScan, 200, Some(201)),
                    (OpportunitySource::Servo, 200, Some(201)),
                    (OpportunitySource::BlockScan, 201, Some(202)),
                ],
                "N03 VIOLATION (yield={yield_before_pop}): orderflow targeting H+1=201 MUST bind to snapshot H=200 (NEVER H+1=201)!"
            );
        }
    }

    #[tokio::test]
    async fn n03_target_block_payload_preservation_mismatch_and_future_snapshot_rejection() {
        let topo = StaticTopology::build(1, "n03-bind", B256::repeat_byte(0x72), Vec::new());
        let snap_200 = mk_snap_at(Arc::clone(&topo), 200, 0x20, 1, 1);
        let snap_205 = mk_snap_at(Arc::clone(&topo), 205, 0x25, 2, 2);
        let snap_206 = mk_snap_at(Arc::clone(&topo), 206, 0x26, 3, 3);

        // 1. Claim & Servo & StateStream with outer target_block = None MUST preserve payload target_block
        //    (NEVER overwrite with snapshot.block_number + 1 = 201!).
        let claim_outer_none = OrderflowEvent {
            stream_kind: OrderflowStreamKind::Claim,
            stream_name: "claim".into(),
            tier: OrderflowStreamKind::Claim.hot_pool_tier(),
            connection_epoch: 1,
            seq: 1,
            target_block: None,
            received_at_ms: 1_798_200_500_000,
            payload: OrderflowPayload::Claim {
                claim_id: "claim-205".into(),
                target_contract: CLAIM_TARGET,
                target_block: 205,
            },
            cancel_token: Arc::new(AtomicBool::new(false)),
        };
        let claim_task =
            SearcherCore::normalize_orderflow_event(1, claim_outer_none.clone(), Arc::clone(&snap_200), true)
                .expect("Claim outer=None must inherit payload target_block=205");
        assert_eq!(claim_task.target_block, Some(205));
        assert_eq!(claim_task.block_snapshot.block_number, 200);

        let servo_outer_none = OrderflowEvent {
            stream_kind: OrderflowStreamKind::Servo,
            stream_name: "servo".into(),
            tier: OrderflowStreamKind::Servo.hot_pool_tier(),
            connection_epoch: 1,
            seq: 2,
            target_block: None,
            received_at_ms: 1_798_200_500_010,
            payload: OrderflowPayload::Servo {
                order_id: "servo-206".into(),
                target_block: 206,
                raw_payload: "{}".into(),
            },
            cancel_token: Arc::new(AtomicBool::new(false)),
        };
        let servo_task =
            SearcherCore::normalize_orderflow_event(2, servo_outer_none.clone(), Arc::clone(&snap_200), true)
                .expect("Servo outer=None must inherit payload target_block=206");
        assert_eq!(servo_task.target_block, Some(206));

        let ss_outer_none = OrderflowEvent {
            stream_kind: OrderflowStreamKind::StateStream,
            stream_name: "bombora".into(),
            tier: OrderflowStreamKind::StateStream.hot_pool_tier(),
            connection_epoch: 1,
            seq: 3,
            target_block: None,
            received_at_ms: 1_798_200_500_020,
            payload: OrderflowPayload::StateStream(Box::new(StreamFrameSnapshot {
                stream_name: "bombora".into(),
                ws_url: "wss://bombora.local".into(),
                connection_epoch: 1,
                seq: 3,
                target_block: Some(207),
                target_slot: None,
                fee_recipient: None,
                has_trusted_metadata: true,
                received_at_ms: 1_798_200_500_020.0,
                earliest_expires_at_ms: 1_798_200_505_000.0,
                active_venue_count: 1,
                venues: Vec::new(),
                priced_addresses: Vec::new(),
                state_diff_addresses: Vec::new(),
                withdrawn_addresses: Vec::new(),
                conflicting_addresses: Vec::new(),
                merged_state_diff: BTreeMap::new(),
                state_diff_digest: "0x01".into(),
                slot_count: 0,
                venue_input_digests: None,
            })),
            cancel_token: Arc::new(AtomicBool::new(false)),
        };
        let ss_task =
            SearcherCore::normalize_orderflow_event(3, ss_outer_none, Arc::clone(&snap_200), true)
                .expect("StateStream outer=None must inherit payload target_block=207");
        assert_eq!(ss_task.target_block, Some(207));

        // 2. Outer vs payload target_block mismatch MUST fail closed!
        let mut claim_mismatch = claim_outer_none.clone();
        claim_mismatch.target_block = Some(201);
        assert_eq!(
            SearcherCore::normalize_orderflow_event(4, claim_mismatch.clone(), Arc::clone(&snap_200), true)
                .expect_err("outer=201 vs payload=205 must fail closed"),
            OrderflowTargetBindingError::TargetBlockMismatch {
                outer_target_block: 201,
                payload_target_block: 205,
            }
        );

        // 3. Historical target vs future snapshot (snapshot.block_number >= T) MUST be rejected as TargetBlockInPast!
        assert_eq!(
            SearcherCore::normalize_orderflow_event(5, claim_outer_none.clone(), Arc::clone(&snap_205), true)
                .expect_err("snapshot == T must be rejected as target_block_in_past"),
            OrderflowTargetBindingError::TargetBlockInPast {
                target_block: 205,
                snapshot_block: 205,
            }
        );
        assert_eq!(
            SearcherCore::normalize_orderflow_event(6, claim_outer_none.clone(), Arc::clone(&snap_206), true)
                .expect_err("snapshot > T must be rejected as target_block_in_past"),
            OrderflowTargetBindingError::TargetBlockInPast {
                target_block: 205,
                snapshot_block: 206,
            }
        );

        // 4. End-to-end SearcherCore check:
        //    (a) Stale event targeting 205 when snapshot is already 205 is cleanly skipped (never evaluated);
        //    (b) Valid Claim/Servo with outer=None preserve payload target_block (207/208);
        //    (c) Direct evaluate_opportunity_task also rejects mismatch and skips future-snapshot tasks.
        let clock: Arc<dyn RuntimeClock> = Arc::new(VirtualClock::new(1_798_200_500_000));
        let snapshots = Arc::new(BlockSnapshotStore::new(Arc::clone(&snap_205)));
        let r2_overlay = Arc::new(R2OverlayCoordinator::new(Arc::clone(&snapshots)));
        let recorder = TargetBindingRecorder {
            records: Mutex::new(Vec::new()),
        };

        let mut claim_future_valid_h_plus_1 = claim_outer_none.clone();
        claim_future_valid_h_plus_1.payload = OrderflowPayload::Claim {
            claim_id: "claim-206".into(),
            target_contract: CLAIM_TARGET,
            target_block: 206,
        };
        let mut core = SearcherCore {
            entry_mode: EntryMode::Replay,
            safety_config: mk_safety_config(),
            clock: Arc::clone(&clock),
            snapshots: Arc::clone(&snapshots),
            r2_overlay: Arc::clone(&r2_overlay),
            block_pricer: Box::new(ZeroCopyOverlayCarryPricer),
            block_feed: Box::new(ReadyQueueBlockFeed {
                events: VecDeque::from(vec![BlockEvent::EndOfStream {
                    reason: "eos".into(),
                }]),
                yield_before_pop: false,
                epoch: AtomicU64::new(2),
            }),
            orderflow_feed: Box::new(ReadyQueueOrderflowFeed {
                events: VecDeque::from(vec![claim_outer_none, claim_future_valid_h_plus_1]),
                stopped: AtomicBool::new(false),
            }),
            wave_sink: Arc::new(MockWaveSink {
                tag: AtomicUsize::new(0),
            }),
            telemetry: Arc::new(MockTelemetry::default()),
        };

        // Direct evaluate_opportunity_task guards:
        let mut stale_direct = claim_task.clone();
        stale_direct.block_snapshot = Arc::clone(&snap_205);
        let stale_out = core
            .evaluate_opportunity_task(&stale_direct, &recorder)
            .expect("stale direct eval returns skipped outcome");
        assert!(!stale_out.evaluated);
        assert_eq!(stale_out.reason.as_deref(), Some("target_block_in_past"));

        let mut mismatch_direct = claim_task;
        mismatch_direct.target_block = Some(201);
        assert!(core
            .evaluate_opportunity_task(&mismatch_direct, &recorder)
            .is_err());

        let summary = core
            .run_until_complete_with_evaluator(&recorder)
            .await
            .expect("replay run with stale + valid Claim events");
        assert_eq!(summary.orderflow_events_processed, 2);
        assert_eq!(summary.stale_orderflow_events_skipped, 1);
        assert_eq!(summary.opportunity_tasks_dispatched, 1);

        let recs = recorder.records.lock().unwrap_or_else(|p| p.into_inner()).clone();
        assert_eq!(recs, vec![(OpportunitySource::Claim, 205, Some(206))]);

        // Mismatch inside run_until_complete_with_evaluator MUST fail closed with Err!
        let mut core_bad = SearcherCore {
            entry_mode: EntryMode::Replay,
            safety_config: mk_safety_config(),
            clock,
            snapshots,
            r2_overlay,
            block_pricer: Box::new(ZeroCopyOverlayCarryPricer),
            block_feed: Box::new(ReadyQueueBlockFeed {
                events: VecDeque::from(vec![BlockEvent::EndOfStream {
                    reason: "eos".into(),
                }]),
                yield_before_pop: false,
                epoch: AtomicU64::new(2),
            }),
            orderflow_feed: Box::new(ReadyQueueOrderflowFeed {
                events: VecDeque::from(vec![claim_mismatch]),
                stopped: AtomicBool::new(false),
            }),
            wave_sink: Arc::new(MockWaveSink {
                tag: AtomicUsize::new(0),
            }),
            telemetry: Arc::new(MockTelemetry::default()),
        };
        let err = core_bad
            .run_until_complete_with_evaluator(&NoopOpportunityEvaluator)
            .await
            .expect_err("outer vs payload mismatch must fail closed");
        assert!(err.contains("target_block_mismatch"), "unexpected err: {err}");
    }

    #[tokio::test]
    async fn p0_10_pricing_ready_routes_through_validated_commit_and_rejects_stale() {
        let topo = StaticTopology::build(1, "p0-10-pr", B256::repeat_byte(0x88), Vec::new());
        let init = mk_snap_at(Arc::clone(&topo), 100, 0x10, 0, 0);
        let clock: Arc<dyn RuntimeClock> = Arc::new(VirtualClock::new(1_798_200_500_000));
        let snapshots = Arc::new(BlockSnapshotStore::new(init));
        let r2_overlay = Arc::new(R2OverlayCoordinator::new(Arc::clone(&snapshots)));

        let h101 = mk_header(101, 0x20, 0x10);
        let snap_101_stale_ep0 = mk_snap_at(Arc::clone(&topo), 101, 0x20, 0, 1);
        let snap_101_wrong_hash = mk_snap_at(Arc::clone(&topo), 101, 0x2f, 1, 2);
        let snap_101_auth_g2 = mk_snap_at(Arc::clone(&topo), 101, 0x20, 1, 2);
        let snap_101_stale_g1 = mk_snap_at(Arc::clone(&topo), 101, 0x20, 1, 1);
        let snap_102_valid = mk_snap_at(Arc::clone(&topo), 102, 0x30, 2, 3);
        let snap_101_late_ep1 = mk_snap_at(Arc::clone(&topo), 101, 0x20, 1, 4);

        let block_feed = ReadyQueueBlockFeed {
            events: VecDeque::from(vec![
                // Commit Block 101 via NewHead -> epoch=1, graph_generation=1
                BlockEvent::NewHead {
                    header: h101,
                    source: BlockFeedSource::BeaconSse,
                    execution_epoch: 1,
                    received_at_ms: 1_798_200_500_000,
                },
                // 1. Stale epoch=0 PricingReady -> REJECTED
                BlockEvent::PricingReady {
                    snapshot: snap_101_stale_ep0,
                    execution_epoch: 0,
                    observer_wall_ms: 1.0,
                    endpoint_prewarm_ms: 0.1,
                },
                // 2. Conflicting hash PricingReady at same epoch=1 -> REJECTED
                BlockEvent::PricingReady {
                    snapshot: snap_101_wrong_hash,
                    execution_epoch: 1,
                    observer_wall_ms: 1.0,
                    endpoint_prewarm_ms: 0.1,
                },
                // 3. Valid same-block authority refresh G1 -> G2 at epoch=1 -> ACCEPTED
                BlockEvent::PricingReady {
                    snapshot: snap_101_auth_g2,
                    execution_epoch: 1,
                    observer_wall_ms: 1.0,
                    endpoint_prewarm_ms: 0.1,
                },
                // 4. Stale authority refresh rolling back G2 -> G1 -> REJECTED
                BlockEvent::PricingReady {
                    snapshot: snap_101_stale_g1,
                    execution_epoch: 1,
                    observer_wall_ms: 1.0,
                    endpoint_prewarm_ms: 0.1,
                },
                // 5. Valid new block 102 at epoch=2 -> ACCEPTED
                BlockEvent::PricingReady {
                    snapshot: snap_102_valid,
                    execution_epoch: 2,
                    observer_wall_ms: 1.0,
                    endpoint_prewarm_ms: 0.1,
                },
                // 6. Late stale PricingReady from epoch=1 after epoch=2 committed -> REJECTED
                BlockEvent::PricingReady {
                    snapshot: snap_101_late_ep1,
                    execution_epoch: 1,
                    observer_wall_ms: 1.0,
                    endpoint_prewarm_ms: 0.1,
                },
                BlockEvent::EndOfStream {
                    reason: "done".into(),
                },
            ]),
            yield_before_pop: false,
            epoch: AtomicU64::new(0),
        };

        let recorder = TargetBindingRecorder {
            records: Mutex::new(Vec::new()),
        };
        let mut core = SearcherCore {
            entry_mode: EntryMode::Replay,
            safety_config: mk_safety_config(),
            clock,
            snapshots: Arc::clone(&snapshots),
            r2_overlay: Arc::clone(&r2_overlay),
            block_pricer: Box::new(ZeroCopyOverlayCarryPricer),
            block_feed: Box::new(block_feed),
            orderflow_feed: Box::new(ReadyQueueOrderflowFeed {
                events: VecDeque::new(),
                stopped: AtomicBool::new(false),
            }),
            wave_sink: Arc::new(MockWaveSink {
                tag: AtomicUsize::new(0),
            }),
            telemetry: Arc::new(MockTelemetry::default()),
        };

        let summary = core
            .run_until_complete_with_evaluator(&recorder)
            .await
            .expect("PricingReady validation run must succeed");
        assert_eq!(summary.snapshots_committed, 3);
        assert_eq!(summary.block_events_processed, 3);
        assert_eq!(summary.stale_pricing_ready_rejected, 4);
        assert!(summary.static_topology_ptr_reused_all);

        let final_bundle = r2_overlay.current_committed_bundle();
        assert_eq!(final_bundle.snapshot.block_number, 102);
        assert_eq!(final_bundle.snapshot.block_hash, B256::repeat_byte(0x30));
        assert_eq!(final_bundle.execution_epoch, 2);
        assert_eq!(final_bundle.snapshot.graph_generation, 3);

        // Verify direct `commit_pricing_ready_snapshot` rejects stale epoch=1 with explicit Err!
        let stale_direct = mk_snap_at(Arc::clone(&topo), 101, 0x20, 1, 5);
        assert!(core.commit_pricing_ready_snapshot(stale_direct, 1).is_err());

        let recs = recorder.records.lock().unwrap_or_else(|p| p.into_inner()).clone();
        assert_eq!(
            recs,
            vec![
                (OpportunitySource::BlockScan, 101, Some(102)),
                (OpportunitySource::BlockScan, 101, Some(102)),
                (OpportunitySource::BlockScan, 102, Some(103)),
            ]
        );
    }

    #[tokio::test]
    async fn n03_astra_out_of_order_future_buffer_no_head_of_line_blocking() {
        // Astra N03 exact counterexample:
        // Initial snapshot `199`, block queue `[200, 201, EOS]`,
        // orderflow queue `[Servo target=202, Claim target=201]` ->
        // `Claim (201)` MUST NOT be head-of-line blocked by `Servo (202)` and MUST evaluate
        // against snapshot `200` (NEVER dropped as past!), while `Servo (202)` evaluates
        // against snapshot `201`!
        for yield_before_pop in [false, true] {
            let topo = StaticTopology::build(1, "n03-hol-fp", B256::repeat_byte(0x73), Vec::new());
            let init = mk_snap_at(Arc::clone(&topo), 199, 0x10, 0, 0);
            let clock: Arc<dyn RuntimeClock> = Arc::new(VirtualClock::new(1_798_200_500_000));
            let snapshots = Arc::new(BlockSnapshotStore::new(init));
            let r2_overlay = Arc::new(R2OverlayCoordinator::new(Arc::clone(&snapshots)));

            let h200 = mk_header(200, 0x20, 0x10);
            let h201 = mk_header(201, 0x21, 0x20);
            let block_feed = ReadyQueueBlockFeed {
                events: VecDeque::from(vec![
                    BlockEvent::NewHead {
                        header: h200,
                        source: BlockFeedSource::ReplayDisk,
                        execution_epoch: 1,
                        received_at_ms: 1_798_200_500_000,
                    },
                    BlockEvent::NewHead {
                        header: h201,
                        source: BlockFeedSource::ReplayDisk,
                        execution_epoch: 2,
                        received_at_ms: 1_798_200_512_000,
                    },
                    BlockEvent::EndOfStream {
                        reason: "replay_blocks_exhausted".into(),
                    },
                ]),
                yield_before_pop,
                epoch: AtomicU64::new(0),
            };
            let orderflow_feed = ReadyQueueOrderflowFeed {
                events: VecDeque::from(vec![
                    OrderflowEvent {
                        stream_kind: OrderflowStreamKind::Servo,
                        stream_name: "servo".into(),
                        tier: OrderflowStreamKind::Servo.hot_pool_tier(),
                        connection_epoch: 1,
                        seq: 1,
                        target_block: Some(202),
                        received_at_ms: 1_798_200_500_050,
                        payload: OrderflowPayload::Servo {
                            order_id: "servo-202".into(),
                            target_block: 202,
                            raw_payload: "{}".into(),
                        },
                        cancel_token: Arc::new(AtomicBool::new(false)),
                    },
                    OrderflowEvent {
                        stream_kind: OrderflowStreamKind::Claim,
                        stream_name: "claim".into(),
                        tier: OrderflowStreamKind::Claim.hot_pool_tier(),
                        connection_epoch: 1,
                        seq: 2,
                        target_block: Some(201),
                        received_at_ms: 1_798_200_500_060,
                        payload: OrderflowPayload::Claim {
                            claim_id: "claim-201".into(),
                            target_contract: CLAIM_TARGET,
                            target_block: 201,
                        },
                        cancel_token: Arc::new(AtomicBool::new(false)),
                    },
                ]),
                stopped: AtomicBool::new(false),
            };

            let recorder = TargetBindingRecorder {
                records: Mutex::new(Vec::new()),
            };
            let mut core = SearcherCore {
                entry_mode: EntryMode::Replay,
                safety_config: mk_safety_config(),
                clock,
                snapshots,
                r2_overlay,
                block_pricer: Box::new(ZeroCopyOverlayCarryPricer),
                block_feed: Box::new(block_feed),
                orderflow_feed: Box::new(orderflow_feed),
                wave_sink: Arc::new(MockWaveSink {
                    tag: AtomicUsize::new(0),
                }),
                telemetry: Arc::new(MockTelemetry::default()),
            };

            let summary = core
                .run_until_complete_with_evaluator(&recorder)
                .await
                .expect("N03 out-of-order future buffer run must succeed");
            assert_eq!(summary.block_events_processed, 2);
            assert_eq!(summary.orderflow_events_processed, 2);
            assert_eq!(
                summary.stale_orderflow_events_skipped, 0,
                "N03 VIOLATION (yield={yield_before_pop}): Claim (201) was dropped as past!"
            );

            let recs = recorder.records.lock().unwrap_or_else(|p| p.into_inner()).clone();
            assert_eq!(
                recs,
                vec![
                    (OpportunitySource::BlockScan, 200, Some(201)),
                    (OpportunitySource::Claim, 200, Some(201)),
                    (OpportunitySource::BlockScan, 201, Some(202)),
                    (OpportunitySource::Servo, 201, Some(202)),
                ],
                "N03 VIOLATION (yield={yield_before_pop}): Claim(201) MUST evaluate against snapshot 200 and Servo(202) against snapshot 201!"
            );
        }

        // Also test live async arrival where Block 200 is ALREADY committed BEFORE
        // `[Servo(202), Claim(201)]` arrive asynchronously on the orderflow channel!
        let topo = StaticTopology::build(1, "n03-hol-async", B256::repeat_byte(0x74), Vec::new());
        let init = mk_snap_at(Arc::clone(&topo), 199, 0x10, 0, 0);
        let clock: Arc<dyn RuntimeClock> = Arc::new(VirtualClock::new(1_798_200_500_000));
        let snapshots = Arc::new(BlockSnapshotStore::new(init));
        let r2_overlay = Arc::new(R2OverlayCoordinator::new(Arc::clone(&snapshots)));
        let (btx, brx) = mpsc::channel(8);
        let (otx, orx) = mpsc::channel(8);

        let producer = tokio::spawn(async move {
            let _ = btx
                .send(BlockEvent::NewHead {
                    header: mk_header(200, 0x20, 0x10),
                    source: BlockFeedSource::ReplayDisk,
                    execution_epoch: 1,
                    received_at_ms: 1_798_200_500_000,
                })
                .await;
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            // Servo(202) arrives FIRST, then Claim(201) arrives right behind it while Block 200 is active!
            let _ = otx
                .send(OrderflowEvent {
                    stream_kind: OrderflowStreamKind::Servo,
                    stream_name: "servo".into(),
                    tier: OrderflowStreamKind::Servo.hot_pool_tier(),
                    connection_epoch: 1,
                    seq: 1,
                    target_block: None, // also verifies payload target_block inheritance!
                    received_at_ms: 1_798_200_500_050,
                    payload: OrderflowPayload::Servo {
                        order_id: "servo-202-async".into(),
                        target_block: 202,
                        raw_payload: "{}".into(),
                    },
                    cancel_token: Arc::new(AtomicBool::new(false)),
                })
                .await;
            let _ = otx
                .send(OrderflowEvent {
                    stream_kind: OrderflowStreamKind::Claim,
                    stream_name: "claim".into(),
                    tier: OrderflowStreamKind::Claim.hot_pool_tier(),
                    connection_epoch: 1,
                    seq: 2,
                    target_block: None, // also verifies payload target_block inheritance!
                    received_at_ms: 1_798_200_500_060,
                    payload: OrderflowPayload::Claim {
                        claim_id: "claim-201-async".into(),
                        target_contract: CLAIM_TARGET,
                        target_block: 201,
                    },
                    cancel_token: Arc::new(AtomicBool::new(false)),
                })
                .await;
            tokio::time::sleep(std::time::Duration::from_millis(15)).await;
            let _ = btx
                .send(BlockEvent::NewHead {
                    header: mk_header(201, 0x21, 0x20),
                    source: BlockFeedSource::ReplayDisk,
                    execution_epoch: 2,
                    received_at_ms: 1_798_200_512_000,
                })
                .await;
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            let _ = btx
                .send(BlockEvent::EndOfStream {
                    reason: "eos".into(),
                })
                .await;
            drop(btx);
            drop(otx);
        });

        let recorder = TargetBindingRecorder {
            records: Mutex::new(Vec::new()),
        };
        let mut core = SearcherCore {
            entry_mode: EntryMode::Replay,
            safety_config: mk_safety_config(),
            clock,
            snapshots,
            r2_overlay,
            block_pricer: Box::new(ZeroCopyOverlayCarryPricer),
            block_feed: Box::new(ChannelBlockFeed {
                rx: brx,
                epoch: AtomicU64::new(0),
            }),
            orderflow_feed: Box::new(ChannelOrderflowFeed {
                rx: orx,
                stopped: AtomicBool::new(false),
            }),
            wave_sink: Arc::new(MockWaveSink {
                tag: AtomicUsize::new(0),
            }),
            telemetry: Arc::new(MockTelemetry::default()),
        };
        let summary = core
            .run_until_complete_with_evaluator(&recorder)
            .await
            .expect("async N03 out-of-order run must succeed");
        producer.await.expect("producer joined");
        assert_eq!(summary.stale_orderflow_events_skipped, 0);
        let recs = recorder.records.lock().unwrap_or_else(|p| p.into_inner()).clone();
        assert_eq!(
            recs,
            vec![
                (OpportunitySource::BlockScan, 200, Some(201)),
                (OpportunitySource::Claim, 200, Some(201)),
                (OpportunitySource::BlockScan, 201, Some(202)),
                (OpportunitySource::Servo, 201, Some(202)),
            ]
        );
    }

    #[tokio::test]
    async fn p0_06_evaluate_opportunity_task_cancels_on_any_4_field_bundle_mismatch() {
        let topo = StaticTopology::build(1, "p0-06-sc", B256::repeat_byte(0x91), Vec::new());
        let snap_active = mk_snap_at(Arc::clone(&topo), 200, 0x20, 5, 10);
        let clock: Arc<dyn RuntimeClock> = Arc::new(VirtualClock::new(1_798_200_500_000));
        let snapshots = Arc::new(BlockSnapshotStore::new(Arc::clone(&snap_active)));
        let r2_overlay = Arc::new(R2OverlayCoordinator::new(Arc::clone(&snapshots)));
        let recorder = TargetBindingRecorder {
            records: Mutex::new(Vec::new()),
        };

        let core = SearcherCore {
            entry_mode: EntryMode::Replay,
            safety_config: mk_safety_config(),
            clock,
            snapshots,
            r2_overlay,
            block_pricer: Box::new(ZeroCopyOverlayCarryPricer),
            block_feed: Box::new(ReadyQueueBlockFeed {
                events: VecDeque::new(),
                yield_before_pop: false,
                epoch: AtomicU64::new(5),
            }),
            orderflow_feed: Box::new(ReadyQueueOrderflowFeed {
                events: VecDeque::new(),
                stopped: AtomicBool::new(false),
            }),
            wave_sink: Arc::new(MockWaveSink {
                tag: AtomicUsize::new(0),
            }),
            telemetry: Arc::new(MockTelemetry::default()),
        };

        // 1. Exact 4-field match evaluates cleanly.
        let ok_task = SearcherCore::build_block_scan_task(1, Arc::clone(&snap_active), 1, true);
        let ok_res = core
            .evaluate_opportunity_task(&ok_task, &recorder)
            .expect("matching bundle must evaluate");
        assert!(ok_res.evaluated && !ok_res.skipped_cancelled);

        // 2. Mismatch on ANY single one of (block_number, block_hash, graph_generation, execution_epoch)
        //    MUST immediately cancel `task.cancel_token` and skip evaluator!
        let stale_snaps = [
            mk_snap_at(Arc::clone(&topo), 199, 0x20, 5, 10), // block_number mismatch
            mk_snap_at(Arc::clone(&topo), 200, 0x2f, 5, 10), // block_hash mismatch
            mk_snap_at(Arc::clone(&topo), 200, 0x20, 5, 9),  // graph_generation mismatch
            mk_snap_at(Arc::clone(&topo), 200, 0x20, 4, 10), // execution_epoch mismatch
        ];
        for (i, stale_snap) in stale_snaps.into_iter().enumerate() {
            let task = SearcherCore::build_block_scan_task(10 + i as u64, stale_snap, 1, true);
            let out = core
                .evaluate_opportunity_task(&task, &recorder)
                .expect("stale bundle returns cancelled outcome");
            assert!(!out.evaluated, "stale case {i} must NOT evaluate");
            assert!(out.skipped_cancelled, "stale case {i} must mark skipped_cancelled");
            assert_eq!(out.reason.as_deref(), Some("stale_committed_bundle"));
            assert!(
                task.cancel_token.load(Ordering::Acquire),
                "stale case {i} must flip task.cancel_token immediately"
            );
        }
        assert_eq!(
            recorder.records.lock().unwrap_or_else(|p| p.into_inner()).len(),
            1,
            "evaluator must ONLY have been invoked once for the valid bundle"
        );
    }

    #[tokio::test]
    async fn p0_15_bug1_1024_events_for_202_never_starve_201_and_bug2_eos_at_200_drops_205() {
        // Part A (Bug 1): Current snapshot 200; 1,024 events for target 202 arrive FIRST,
        // followed by 1 event for target 201. Target 201 MUST NEVER be starved and MUST
        // evaluate against snapshot 200 (both when starting at 200 AND when starting at 199)!
        for start_committed_at_200 in [true, false] {
            let topo = StaticTopology::build(1, "p0-15-bug1", B256::repeat_byte(0xa1), Vec::new());
            let (init_snap, block_events) = if start_committed_at_200 {
                (
                    mk_snap_at(Arc::clone(&topo), 200, 0x20, 1, 1),
                    vec![
                        BlockEvent::NewHead {
                            header: mk_header(201, 0x21, 0x20),
                            source: BlockFeedSource::ReplayDisk,
                            execution_epoch: 2,
                            received_at_ms: 1_798_200_512_000,
                        },
                        BlockEvent::EndOfStream {
                            reason: "eos".into(),
                        },
                    ],
                )
            } else {
                (
                    mk_snap_at(Arc::clone(&topo), 199, 0x10, 0, 0),
                    vec![
                        BlockEvent::NewHead {
                            header: mk_header(200, 0x20, 0x10),
                            source: BlockFeedSource::ReplayDisk,
                            execution_epoch: 1,
                            received_at_ms: 1_798_200_500_000,
                        },
                        BlockEvent::NewHead {
                            header: mk_header(201, 0x21, 0x20),
                            source: BlockFeedSource::ReplayDisk,
                            execution_epoch: 2,
                            received_at_ms: 1_798_200_512_000,
                        },
                        BlockEvent::EndOfStream {
                            reason: "eos".into(),
                        },
                    ],
                )
            };

            let mut of_events = VecDeque::with_capacity(1_025);
            for seq in 1..=1_024u64 {
                of_events.push_back(OrderflowEvent {
                    stream_kind: OrderflowStreamKind::Servo,
                    stream_name: "servo".into(),
                    tier: OrderflowStreamKind::Servo.hot_pool_tier(),
                    connection_epoch: 1,
                    seq,
                    target_block: Some(202),
                    received_at_ms: 1_798_200_500_000 + seq,
                    payload: OrderflowPayload::Servo {
                        order_id: format!("servo-202-{seq}"),
                        target_block: 202,
                        raw_payload: "{}".into(),
                    },
                    cancel_token: Arc::new(AtomicBool::new(false)),
                });
            }
            of_events.push_back(OrderflowEvent {
                stream_kind: OrderflowStreamKind::Claim,
                stream_name: "claim".into(),
                tier: OrderflowStreamKind::Claim.hot_pool_tier(),
                connection_epoch: 1,
                seq: 1_025,
                target_block: Some(201),
                received_at_ms: 1_798_200_502_000,
                payload: OrderflowPayload::Claim {
                    claim_id: "claim-201-after-1024-future".into(),
                    target_contract: CLAIM_TARGET,
                    target_block: 201,
                },
                cancel_token: Arc::new(AtomicBool::new(false)),
            });

            let clock: Arc<dyn RuntimeClock> = Arc::new(VirtualClock::new(1_798_200_500_000));
            let snapshots = Arc::new(BlockSnapshotStore::new(init_snap));
            let r2_overlay = Arc::new(R2OverlayCoordinator::new(Arc::clone(&snapshots)));
            let recorder = TargetBindingRecorder {
                records: Mutex::new(Vec::new()),
            };
            let mut core = SearcherCore {
                entry_mode: EntryMode::Replay,
                safety_config: mk_safety_config(),
                clock,
                snapshots,
                r2_overlay,
                block_pricer: Box::new(ZeroCopyOverlayCarryPricer),
                block_feed: Box::new(ReadyQueueBlockFeed {
                    events: VecDeque::from(block_events),
                    yield_before_pop: false,
                    epoch: AtomicU64::new(if start_committed_at_200 { 1 } else { 0 }),
                }),
                orderflow_feed: Box::new(ReadyQueueOrderflowFeed {
                    events: of_events,
                    stopped: AtomicBool::new(false),
                }),
                wave_sink: Arc::new(MockWaveSink {
                    tag: AtomicUsize::new(0),
                }),
                telemetry: Arc::new(MockTelemetry::default()),
            };

            let summary = core
                .run_until_complete_with_evaluator(&recorder)
                .await
                .expect("P0-15 Bug 1 replay must succeed");
            assert_eq!(
                summary.stale_orderflow_events_skipped, 0,
                "start_200={start_committed_at_200}: target 201 MUST NOT be skipped as past!"
            );
            let recs = recorder.records.lock().unwrap_or_else(|p| p.into_inner()).clone();
            assert!(
                recs.contains(&(OpportunitySource::Claim, 200, Some(201))),
                "P0-15 Bug 1 VIOLATION (start_200={start_committed_at_200}): Claim(201) was starved and did NOT bind to snapshot 200!"
            );
            let servo_on_201 = recs
                .iter()
                .filter(|&&(s, blk, tb)| s == OpportunitySource::Servo && blk == 201 && tb == Some(202))
                .count();
            assert!(
                servo_on_201 >= 1_023,
                "expected >= 1023 Servo(202) events bound to snapshot 201, got {servo_on_201}"
            );
            if !start_committed_at_200 {
                // When buffered before NewHead(200), 201 evicted 1 farthest 202 event and flagged data_incomplete!
                assert_eq!(summary.future_buffer_evicted, 1);
                assert!(summary.data_incomplete);
            }
        }

        // Part B (Bug 2): Block feed ends at 200 (EOS) while orderflow has BOTH target 201 (valid H+1)
        // AND target 205 (future > H+1). Event 201 MUST bind to 200; Event 205 MUST be dropped and
        // counted in `dropped_after_block_eos`, NEVER bound to stale parent 200!
        let topo = StaticTopology::build(1, "p0-15-bug2", B256::repeat_byte(0xa2), Vec::new());
        let init_199 = mk_snap_at(Arc::clone(&topo), 199, 0x10, 0, 0);
        let clock: Arc<dyn RuntimeClock> = Arc::new(VirtualClock::new(1_798_200_500_000));
        let snapshots = Arc::new(BlockSnapshotStore::new(init_199));
        let r2_overlay = Arc::new(R2OverlayCoordinator::new(Arc::clone(&snapshots)));
        let recorder = TargetBindingRecorder {
            records: Mutex::new(Vec::new()),
        };

        let mut core_eos = SearcherCore {
            entry_mode: EntryMode::Replay,
            safety_config: mk_safety_config(),
            clock,
            snapshots,
            r2_overlay,
            block_pricer: Box::new(ZeroCopyOverlayCarryPricer),
            block_feed: Box::new(ReadyQueueBlockFeed {
                events: VecDeque::from(vec![
                    BlockEvent::NewHead {
                        header: mk_header(200, 0x20, 0x10),
                        source: BlockFeedSource::ReplayDisk,
                        execution_epoch: 1,
                        received_at_ms: 1_798_200_500_000,
                    },
                    BlockEvent::EndOfStream {
                        reason: "eos_at_200".into(),
                    },
                ]),
                yield_before_pop: false,
                epoch: AtomicU64::new(0),
            }),
            orderflow_feed: Box::new(ReadyQueueOrderflowFeed {
                events: VecDeque::from(vec![
                    OrderflowEvent {
                        stream_kind: OrderflowStreamKind::Servo,
                        stream_name: "servo".into(),
                        tier: OrderflowStreamKind::Servo.hot_pool_tier(),
                        connection_epoch: 1,
                        seq: 1,
                        target_block: Some(205),
                        received_at_ms: 1_798_200_500_050,
                        payload: OrderflowPayload::Servo {
                            order_id: "servo-future-205".into(),
                            target_block: 205,
                            raw_payload: "{}".into(),
                        },
                        cancel_token: Arc::new(AtomicBool::new(false)),
                    },
                    OrderflowEvent {
                        stream_kind: OrderflowStreamKind::Claim,
                        stream_name: "claim".into(),
                        tier: OrderflowStreamKind::Claim.hot_pool_tier(),
                        connection_epoch: 1,
                        seq: 2,
                        target_block: Some(201),
                        received_at_ms: 1_798_200_500_060,
                        payload: OrderflowPayload::Claim {
                            claim_id: "claim-valid-201".into(),
                            target_contract: CLAIM_TARGET,
                            target_block: 201,
                        },
                        cancel_token: Arc::new(AtomicBool::new(false)),
                    },
                ]),
                stopped: AtomicBool::new(false),
            }),
            wave_sink: Arc::new(MockWaveSink {
                tag: AtomicUsize::new(0),
            }),
            telemetry: Arc::new(MockTelemetry::default()),
        };

        let eos_summary = core_eos
            .run_until_complete_with_evaluator(&recorder)
            .await
            .expect("P0-15 Bug 2 EOS run must succeed cleanly");
        assert_eq!(
            eos_summary.dropped_after_block_eos, 1,
            "P0-15 Bug 2: future target=205 MUST be dropped and counted after EOS at 200"
        );
        let eos_recs = recorder.records.lock().unwrap_or_else(|p| p.into_inner()).clone();
        assert_eq!(
            eos_recs,
            vec![
                (OpportunitySource::BlockScan, 200, Some(201)),
                (OpportunitySource::Claim, 200, Some(201)),
            ],
            "P0-15 Bug 2 VIOLATION: future event targeting 205 MUST NEVER bind to last snapshot 200!"
        );
    }

    #[tokio::test]
    async fn g03_and_p0_07_searcher_core_persists_lossless_orderflow_payload_provenance_jsonl() {
        let dir = std::env::temp_dir().join(format!(
            "mev_g03_searcher_core_provenance_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("mkdir g03 temp dir");

        let clock = Arc::new(VirtualClock::new(1_798_200_900_000));
        let mut tcfg = crate::telemetry::UnifiedTelemetryConfig::full_for_entry_mode(
            EntryMode::Replay,
            RunDirContract::from_run_dir(&dir),
            Arc::clone(&clock) as Arc<dyn RuntimeClock>,
            "g03-provenance-test".to_string(),
            1,
        );
        tcfg.enable_flight_recorder_bin = false;
        let telemetry = Arc::new(
            crate::telemetry::UnifiedTelemetrySink::open_with_config(tcfg)
                .expect("open unified telemetry"),
        );

        let topo = StaticTopology::build(
            1,
            "g03-fp",
            B256::repeat_byte(0x99),
            vec![StaticEdgeRecord {
                edge_id: "edge-pool-a".into(),
                pool_address: POOL_A,
                instance_key: format!("{POOL_A:#x}"),
                token_in: WETH,
                token_out: USDC,
                state_resource_key: format!("{POOL_A:#x}"),
                conflict_resources: vec![format!("{POOL_A:#x}")],
                is_standby: false,
                is_protocol: false,
                conversion: true,
                leaves_standing_position: false,
                slot_kind: "swap".into(),
                protocol_action: None,
                edge_kind: "swap".into(),
            }],
        );
        let init_snap = Arc::new(BlockSnapshot {
            execution_epoch: 0,
            graph_generation: 0,
            block_number: 299,
            block_hash: B256::repeat_byte(0x01),
            parent_hash: B256::ZERO,
            timestamp_sec: 1_798_200_888,
            base_fee_per_gas_wei: 10_000_000_000,
            next_base_fee_wei: 10_000_000_000,
            gas_limit: 36_000_000,
            gas_used: 18_000_000,
            static_topology: Arc::clone(&topo),
            quote_overlay: Arc::new(QuoteOverlay::default()),
        });
        let snapshots = Arc::new(BlockSnapshotStore::new(init_snap));
        let r2_overlay = Arc::new(R2OverlayCoordinator::new(Arc::clone(&snapshots)));
        let sim_hash = B256::repeat_byte(0x77);
        let raw_hash = B256::repeat_byte(0x78);

        let mut core = SearcherCore {
            entry_mode: EntryMode::Replay,
            safety_config: mk_safety_config(),
            clock: Arc::clone(&clock) as Arc<dyn RuntimeClock>,
            snapshots,
            r2_overlay,
            block_pricer: Box::new(ZeroCopyOverlayCarryPricer),
            block_feed: Box::new(ReadyQueueBlockFeed {
                events: VecDeque::from(vec![
                    BlockEvent::NewHead {
                        header: mk_header(300, 0x30, 0x01),
                        source: BlockFeedSource::ReplayDisk,
                        execution_epoch: 1,
                        received_at_ms: 1_798_200_900_000,
                    },
                    BlockEvent::EndOfStream {
                        reason: "done".into(),
                    },
                ]),
                yield_before_pop: false,
                epoch: AtomicU64::new(0),
            }),
            orderflow_feed: Box::new(ReadyQueueOrderflowFeed {
                events: VecDeque::from(vec![
                    OrderflowEvent {
                        stream_kind: OrderflowStreamKind::PublicMempool,
                        stream_name: "public-mempool".into(),
                        tier: HotPoolTier::BestEffortMempool,
                        connection_epoch: 1,
                        seq: 1,
                        target_block: Some(301),
                        received_at_ms: 1_798_200_900_010,
                        payload: OrderflowPayload::SimulatedCall(
                            mev_contracts::SimulatedCallPayload {
                                tx_hash: sim_hash,
                                from: Address::repeat_byte(0xaa),
                                to: Some(POOL_A),
                                data: alloy_primitives::Bytes::from_static(&[0xde, 0xad, 0xbe, 0xef]),
                                value: U256::ZERO,
                                gas_limit: 200_000,
                                max_fee_per_gas_wei: 20_000_000_000,
                                nonce: 3,
                                target_block: Some(301),
                            },
                        ),
                        cancel_token: Arc::new(AtomicBool::new(false)),
                    },
                    OrderflowEvent {
                        stream_kind: OrderflowStreamKind::PublicMempool,
                        stream_name: "public-mempool".into(),
                        tier: HotPoolTier::BestEffortMempool,
                        connection_epoch: 1,
                        seq: 2,
                        target_block: Some(301),
                        received_at_ms: 1_798_200_900_020,
                        payload: OrderflowPayload::PublicMempool {
                            tx_hash: raw_hash,
                            from: Address::repeat_byte(0xbb),
                            to: Some(POOL_A),
                            raw_tx: alloy_primitives::Bytes::from_static(&[0x02, 0xf8, 0x01, 0x02]),
                        },
                        cancel_token: Arc::new(AtomicBool::new(false)),
                    },
                ]),
                stopped: AtomicBool::new(false),
            }),
            wave_sink: Arc::new(MockWaveSink {
                tag: AtomicUsize::new(0),
            }),
            telemetry: Arc::clone(&telemetry) as Arc<dyn TelemetryAndJournal>,
        };

        let summary = core
            .run_until_complete_with_evaluator(&NoopOpportunityEvaluator)
            .await
            .expect("G-03 run must complete");
        assert_eq!(summary.orderflow_events_processed, 2);
        assert_eq!(
            summary
                .dispatched_by_source
                .get(&OpportunitySource::PublicMempool)
                .copied(),
            Some(2)
        );

        let payloads_path = dir.join("orderflow-journal").join("payloads.jsonl");
        let text = std::fs::read_to_string(&payloads_path)
            .expect("G-03 payloads.jsonl must be written on non-StateStream victim admission");
        let lines: Vec<&str> = text.lines().collect();
        assert_eq!(lines.len(), 2, "expected 2 provenance lines: {text}");
        assert!(
            lines[0].contains("\"schemaVersion\":1")
                && lines[0].contains("\"streamSource\":\"public-mempool\"")
                && lines[0].contains("\"observedAtMs\":")
                && lines[0].contains("\"simulatedCall\":")
                && lines[0].contains("0xdeadbeef"),
            "unexpected canonical line 0: {}",
            lines[0]
        );
        assert!(
            lines[1].contains("\"schemaVersion\":1")
                && lines[1].contains("\"streamSource\":\"public-mempool\"")
                && lines[1].contains("\"rawTxHex\":\"0x02f80102\""),
            "unexpected canonical line 1: {}",
            lines[1]
        );

        let parsed = crate::telemetry::read_orderflow_payload_provenance_jsonl(&payloads_path)
            .expect("parse canonical payloads.jsonl");
        assert_eq!(parsed.len(), 2);
        assert!(parsed[0].simulated_call.is_some());
        assert_eq!(parsed[1].raw_tx_hex.as_deref(), Some("0x02f80102"));

        // G-03: 48-byte binary orderflow journal MUST have matching 1:1 TxAdmitted entries!
        let journal_dir = dir.join("orderflow-journal");
        let integrity = crate::telemetry::read_orderflow_journal_dir(&journal_dir)
            .expect("read 48B binary orderflow journal");
        let admitted_hashes: Vec<[u8; 32]> = integrity
            .records
            .iter()
            .filter_map(|r| match r {
                crate::telemetry::OrderflowJournalRecord::TxAdmitted { hash, .. } => Some(*hash),
                _ => None,
            })
            .collect();
        assert_eq!(
            admitted_hashes,
            vec![sim_hash.0, raw_hash.0],
            "G-03: 48B binary journal and payloads.jsonl must stay 1:1 in lockstep"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn p0_07_invalid_victim_tx_rejects_single_task_and_subsequent_valid_task_succeeds_while_infra_err_propagates(
    ) {
        use crate::evaluator::VictimTxR1Simulator;
        use alloy_rlp::{Encodable, Header};
        use mev_revm::revm_core::{hot_pool_threads, RevmCoreInner};
        use mev_revm::state_db::{decode_compact_bytecode, encode_compact_bytecode, RethAccount};
        use secp256k1::{Message, Secp256k1, SecretKey};

        let sign_eip1559 = |sk_bytes: [u8; 32],
                            nonce: u64,
                            max_fee: u128,
                            to: Address,
                            data: &[u8]|
         -> (Address, B256, alloy_primitives::Bytes) {
            let secp = Secp256k1::new();
            let sk = SecretKey::from_byte_array(sk_bytes).expect("sk");
            let pk = secp256k1::PublicKey::from_secret_key(&secp, &sk);
            let uncompressed = pk.serialize_uncompressed();
            let sender = Address::from_slice(&alloy_primitives::keccak256(&uncompressed[1..])[12..]);

            let mut fields = Vec::new();
            1u64.encode(&mut fields); // chain_id
            nonce.encode(&mut fields);
            1_000_000_000u128.encode(&mut fields); // max_priority_fee
            max_fee.encode(&mut fields); // max_fee
            200_000u64.encode(&mut fields); // gas_limit
            to.as_slice().encode(&mut fields);
            let zero_bytes: &[u8] = &[];
            zero_bytes.encode(&mut fields); // value = 0
            data.encode(&mut fields);
            Header {
                list: true,
                payload_length: 0,
            }
            .encode(&mut fields); // empty access_list

            let mut unsigned_payload = Vec::new();
            unsigned_payload.push(0x02);
            Header {
                list: true,
                payload_length: fields.len(),
            }
            .encode(&mut unsigned_payload);
            unsigned_payload.extend_from_slice(&fields);
            let sighash = alloy_primitives::keccak256(&unsigned_payload);
            let sig = secp.sign_ecdsa_recoverable(
                Message::from_digest(sighash.0),
                &sk,
            );
            let (recid, sig_bytes) = sig.serialize_compact();
            let mut signed_fields = fields;
            let y_parity = u8::try_from(i32::from(recid)).expect("recid");
            y_parity.encode(&mut signed_fields);
            let r_trim = &sig_bytes[0..32]
                [sig_bytes[0..32].iter().position(|&b| b != 0).unwrap_or(32)..];
            let s_trim = &sig_bytes[32..64]
                [sig_bytes[32..64].iter().position(|&b| b != 0).unwrap_or(32)..];
            r_trim.encode(&mut signed_fields);
            s_trim.encode(&mut signed_fields);
            let mut raw = Vec::new();
            raw.push(0x02);
            Header {
                list: true,
                payload_length: signed_fields.len(),
            }
            .encode(&mut raw);
            raw.extend_from_slice(&signed_fields);
            let tx_hash = alloy_primitives::keccak256(&raw);
            (sender, tx_hash, alloy_primitives::Bytes::from(raw))
        };

        let parent_hash = B256::repeat_byte(0x55);
        // Simple contract that succeeds with STOP (`0x00`) and emits a LOG1 so R1 touches POOL_A!
        // Bytecode: PUSH32 0x11..11; PUSH1 0; PUSH1 0; LOG1; STOP
        let mut pool_code = vec![0x7f];
        pool_code.extend_from_slice(&[0x11; 32]);
        pool_code.extend_from_slice(&[0x60, 0x00, 0x60, 0x00, 0xa1, 0x00]);
        let pool_bc = decode_compact_bytecode(&encode_compact_bytecode(&pool_code)).unwrap();
        let pool_code_hash = pool_bc.hash_slow();

        let (sender, bad_hash, bad_raw) =
            sign_eip1559([0x33; 32], 7, 30_000_000_000, POOL_A, &[0x12, 0x34]); // nonce 7 != state nonce 6!
        let (_, good_hash, good_raw) =
            sign_eip1559([0x33; 32], 6, 30_000_000_000, POOL_A, &[0x56, 0x78]); // nonce 6 == state nonce 6!

        let revm = Arc::new(
            RevmCoreInner::new_memory_only_inproc(hot_pool_threads()).expect("memory revm"),
        );
        let sender_acct = RethAccount {
            balance: U256::from(10_000_000_000_000_000_000u128),
            nonce: 6,
            code_hash: alloy_primitives::KECCAK256_EMPTY,
        }
        .to_account_info();
        let pool_acct = RethAccount {
            balance: U256::ZERO,
            nonce: 1,
            code_hash: pool_code_hash,
        }
        .to_account_info();
        revm.state_db().seed_verified_block_state(
            400,
            parent_hash,
            [(sender, Some(sender_acct)), (POOL_A, Some(pool_acct))],
            [],
            [(pool_code_hash, pool_bc)],
            &[(400, parent_hash)],
        );

        struct RealR1BackedEvaluator {
            sim: crate::evaluator::RevmVictimTxR1Simulator,
            outcomes: Mutex<Vec<(u64, bool, Option<String>)>>,
        }
        impl OpportunityEvaluator for RealR1BackedEvaluator {
            fn evaluate_opportunity_task(
                &self,
                task: &OpportunityTask,
                _ctx: &OpportunityEvalContext<'_>,
            ) -> Result<OpportunityEvalOutcome, String> {
                let Some(payload) = task.victim_context.as_ref() else {
                    return Ok(OpportunityEvalOutcome {
                        evaluated: true,
                        skipped_cancelled: false,
                        waves_submitted: 0,
                        reason: Some("block_scan_ok".to_string()),
                    });
                };
                let target_env = mev_revm::revm_types::WireTargetEnv {
                    number: task.block_snapshot.block_number + 1,
                    timestamp: task.block_snapshot.timestamp_sec + 12,
                    gas_limit: task.block_snapshot.gas_limit,
                    base_fee_per_gas: task.block_snapshot.next_base_fee_wei as u64,
                    fee_recipient: Address::repeat_byte(0xee),
                    prevrandao: None,
                    excess_blob_gas: 0,
                };
                let r1 = self.sim.simulate_victim_r1(&crate::evaluator::VictimTxR1Request {
                    source: task.source,
                    chain_id: 1,
                    parent_block: task.block_snapshot.block_number,
                    parent_hash: task.block_snapshot.block_hash,
                    target_env: &target_env,
                    payload,
                    base_overrides: &[],
                    hot_pool_tier: HotPoolTier::BestEffortMempool,
                    permit_already_held: false,
                    deadline_ms_from_now: Some(500),
                    cancel_flag: &task.cancel_token,
                })?;
                self.outcomes
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .push((task.task_id, r1.ok && r1.status && r1.r1_executed, r1.reason.clone()));
                Ok(OpportunityEvalOutcome {
                    evaluated: true,
                    skipped_cancelled: false,
                    waves_submitted: u64::from(r1.ok && r1.status && r1.r1_executed),
                    reason: r1.reason.or_else(|| Some("r1_succeeded".to_string())),
                })
            }
        }

        let topo = StaticTopology::build(
            1,
            "p0-07-fp",
            parent_hash,
            vec![StaticEdgeRecord {
                edge_id: "edge-pool-a".into(),
                pool_address: POOL_A,
                instance_key: format!("{POOL_A:#x}"),
                token_in: WETH,
                token_out: USDC,
                state_resource_key: format!("{POOL_A:#x}"),
                conflict_resources: vec![format!("{POOL_A:#x}")],
                is_standby: false,
                is_protocol: false,
                conversion: true,
                leaves_standing_position: false,
                slot_kind: "swap".into(),
                protocol_action: None,
                edge_kind: "swap".into(),
            }],
        );
        let init_snap = Arc::new(BlockSnapshot {
            execution_epoch: 0,
            graph_generation: 0,
            block_number: 399,
            block_hash: B256::repeat_byte(0x44),
            parent_hash: B256::ZERO,
            timestamp_sec: 1_798_201_000,
            base_fee_per_gas_wei: 10_000_000_000,
            next_base_fee_wei: 10_000_000_000,
            gas_limit: 36_000_000,
            gas_used: 18_000_000,
            static_topology: Arc::clone(&topo),
            quote_overlay: Arc::new(QuoteOverlay::default()),
        });
        let snapshots = Arc::new(BlockSnapshotStore::new(init_snap));
        let r2_overlay = Arc::new(R2OverlayCoordinator::new(Arc::clone(&snapshots)));
        let clock = Arc::new(VirtualClock::new(1_798_201_012_000));

        let mut core = SearcherCore {
            entry_mode: EntryMode::Replay,
            safety_config: mk_safety_config(),
            clock: Arc::clone(&clock) as Arc<dyn RuntimeClock>,
            snapshots,
            r2_overlay,
            block_pricer: Box::new(ZeroCopyOverlayCarryPricer),
            block_feed: Box::new(ReadyQueueBlockFeed {
                events: VecDeque::from(vec![
                    BlockEvent::NewHead {
                        header: mk_header(400, 0x55, 0x44),
                        source: BlockFeedSource::ReplayDisk,
                        execution_epoch: 1,
                        received_at_ms: 1_798_201_012_000,
                    },
                    BlockEvent::EndOfStream {
                        reason: "done".into(),
                    },
                ]),
                yield_before_pop: false,
                epoch: AtomicU64::new(0),
            }),
            orderflow_feed: Box::new(ReadyQueueOrderflowFeed {
                events: VecDeque::from(vec![
                    OrderflowEvent {
                        stream_kind: OrderflowStreamKind::PublicMempool,
                        stream_name: "public-mempool".into(),
                        tier: HotPoolTier::BestEffortMempool,
                        connection_epoch: 1,
                        seq: 1,
                        target_block: Some(401),
                        received_at_ms: 1_798_201_012_010,
                        payload: OrderflowPayload::PublicMempool {
                            tx_hash: bad_hash,
                            from: sender,
                            to: Some(POOL_A),
                            raw_tx: bad_raw,
                        },
                        cancel_token: Arc::new(AtomicBool::new(false)),
                    },
                    OrderflowEvent {
                        stream_kind: OrderflowStreamKind::PublicMempool,
                        stream_name: "public-mempool".into(),
                        tier: HotPoolTier::BestEffortMempool,
                        connection_epoch: 1,
                        seq: 2,
                        target_block: Some(401),
                        received_at_ms: 1_798_201_012_020,
                        payload: OrderflowPayload::PublicMempool {
                            tx_hash: good_hash,
                            from: sender,
                            to: Some(POOL_A),
                            raw_tx: good_raw,
                        },
                        cancel_token: Arc::new(AtomicBool::new(false)),
                    },
                ]),
                stopped: AtomicBool::new(false),
            }),
            wave_sink: Arc::new(MockWaveSink {
                tag: AtomicUsize::new(0),
            }),
            telemetry: Arc::new(MockTelemetry::default()),
        };

        let eval = RealR1BackedEvaluator {
            sim: crate::evaluator::RevmVictimTxR1Simulator::new(Arc::clone(&revm)),
            outcomes: Mutex::new(Vec::new()),
        };

        let summary = core
            .run_until_complete_with_evaluator(&eval)
            .await
            .expect("P0-07: ONE invalid nonce victim tx MUST NOT terminate SearcherCore!");
        assert_eq!(summary.orderflow_events_processed, 2);
        let outcomes = eval.outcomes.lock().unwrap_or_else(|p| p.into_inner()).clone();
        assert_eq!(outcomes.len(), 2, "both invalid and subsequent valid tasks must execute");
        assert!(
            !outcomes[0].1
                && outcomes[0]
                    .2
                    .as_deref()
                    .is_some_and(|r| r.starts_with("victim_tx_invalid:")),
            "first (bad nonce) task must be cleanly rejected as victim_tx_invalid, got: {:?}",
            outcomes[0]
        );
        assert!(
            outcomes[1].1 && outcomes[1].2.is_none(),
            "second (valid nonce) task MUST STILL execute and succeed after bad tx! got: {:?}",
            outcomes[1]
        );

        // Companion P0-02 check: genuine fatal infra error MUST STILL propagate out of SearcherCore as Err!
        struct FatalInfraEvaluator;
        impl OpportunityEvaluator for FatalInfraEvaluator {
            fn evaluate_opportunity_task(
                &self,
                _task: &OpportunityTask,
                _ctx: &OpportunityEvalContext<'_>,
            ) -> Result<OpportunityEvalOutcome, String> {
                Err("revm_infra_error:mdbx_read_txn_error:MDBX_MAP_RESIZED".to_string())
            }
        }
        let fatal_task = SearcherCore::build_block_scan_task(
            999,
            core.r2_overlay.current_snapshot(),
            1_798_201_012_030,
            true,
        );
        let fatal_err = core
            .evaluate_opportunity_task(&fatal_task, &FatalInfraEvaluator)
            .expect_err("P0-02: fatal revm_infra_error MUST propagate out of SearcherCore!");
        assert!(fatal_err.starts_with("revm_infra_error:"));
    }
}
