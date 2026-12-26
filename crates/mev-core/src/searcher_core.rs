//! Unified concurrent `SearcherCore` harness wired identically across `live | replay | accept`
//! entrypoints via frozen `mev-contracts` traits (`BlockFeed`, `OrderflowFeed`, `WaveSink`,
//! `TelemetryAndJournal`, `RuntimeClock`, `BlockSnapshotStore`) and Wave R2/R3 L0/R2 pricing &
//! overlay coordinators (`D2`).
//!
//! All 7 opportunity origins (`BlockScan` + all 6 `OrderflowStreamKind`s including `Claim`) flow
//! concurrently through ONE `evaluate_opportunity_task(&OpportunityTask)` pipeline sharing the
//! exact same lock-free `Arc<BlockSnapshot>`, `RuntimeClock`, `WaveSink`, and `TelemetryAndJournal`.

#![forbid(unsafe_code)]

use std::collections::{BTreeMap, BTreeSet};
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
use crate::r2_overlay::{CommitSnapshotMeta, R2OverlayCoordinator};
use crate::touch::BlockTouchSet;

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

/// Summary returned by a bounded `SearcherCore` harness run.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SearcherRunSummary {
    pub entry_mode: EntryMode,
    pub block_events_processed: u64,
    pub reorgs_processed: u64,
    pub snapshots_committed: u64,
    pub static_topology_ptr_reused_all: bool,
    pub orderflow_events_processed: u64,
    pub opportunity_tasks_dispatched: u64,
    pub dispatched_by_source: BTreeMap<OpportunitySource, u64>,
    pub final_execution_epoch: u64,
    pub shutdown_phases: Vec<ShutdownPhase>,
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
        let mut opportunity_tasks_dispatched = 0u64;
        let mut dispatched_by_source: BTreeMap<OpportunitySource, u64> = BTreeMap::new();
        let mut next_task_id = 1u64;

        let mut block_done = false;
        let mut orderflow_done = false;
        let dry_run = self.safety_config.dry_run;

        while !block_done || !orderflow_done {
            tokio::select! {
                biased;
                block_ev = self.block_feed.next_event(self.clock.as_ref()), if !block_done => {
                    match block_ev {
                        Some(BlockEvent::NewHead { header, .. }) => {
                            let _ = self
                                .block_feed
                                .invalidate_context("new_head", self.clock.as_ref());
                            let t0_ms = self.clock.now_unix_ms();
                            let transition =
                                self.r2_overlay.on_new_head(&header, self.clock.as_ref());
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
                            let _ = self.evaluate_opportunity_task(&task, evaluator)?;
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
                            let _ = self.evaluate_opportunity_task(&task, evaluator)?;
                            opportunity_tasks_dispatched += 1;
                            *dispatched_by_source.entry(task.source).or_insert(0) += 1;
                        }
                        Some(BlockEvent::PricingReady { snapshot, .. }) => {
                            let published = Arc::clone(&snapshot);
                            self.r2_overlay.publish_snapshot(snapshot);
                            snapshots_committed += 1;
                            block_events_processed += 1;

                            let now_ms = self.clock.now_unix_ms();
                            let task = Self::build_block_scan_task(
                                next_task_id,
                                published,
                                now_ms,
                                dry_run,
                            );
                            next_task_id = next_task_id.saturating_add(1);
                            let _ = self.evaluate_opportunity_task(&task, evaluator)?;
                            opportunity_tasks_dispatched += 1;
                            *dispatched_by_source.entry(task.source).or_insert(0) += 1;
                        }
                        Some(BlockEvent::EndOfStream { .. }) | None => {
                            block_done = true;
                            if self.entry_mode == EntryMode::Live {
                                self.orderflow_feed.stop_ingress();
                            }
                        }
                    }
                }
                of_ev = self.orderflow_feed.next_event(self.clock.as_ref()), if !orderflow_done => {
                    match of_ev {
                        Some(ev) => {
                            orderflow_events_processed += 1;
                            let snapshot = self.r2_overlay.current_snapshot();
                            let task = Self::normalize_orderflow_event(
                                next_task_id,
                                ev,
                                snapshot,
                                dry_run,
                            );
                            next_task_id = next_task_id.saturating_add(1);
                            let _ = self.evaluate_opportunity_task(&task, evaluator)?;
                            opportunity_tasks_dispatched += 1;
                            *dispatched_by_source.entry(task.source).or_insert(0) += 1;
                        }
                        None => {
                            orderflow_done = true;
                        }
                    }
                }
            }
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
            opportunity_tasks_dispatched,
            dispatched_by_source,
            final_execution_epoch: self
                .r2_overlay
                .current_execution_epoch()
                .max(self.block_feed.current_execution_epoch()),
            shutdown_phases,
        })
    }

    /// Single unified hot-path dispatch entry point (`D2`) invoked identically for `BlockScan`
    /// and all 6 orderflow backrun modes (`StateStream`, `PublicMempool`, `MevBlocker`, `Servo`,
    /// `MevShare`, `Claim`).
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
        let ctx = OpportunityEvalContext {
            entry_mode: self.entry_mode,
            clock: self.clock.as_ref(),
            r2_overlay: self.r2_overlay.as_ref(),
            wave_sink: self.wave_sink.as_ref(),
            telemetry: self.telemetry.as_ref(),
        };
        evaluator.evaluate_opportunity_task(task, &ctx)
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
    /// unified [`OpportunityTask`] referencing the current lock-free `Arc<BlockSnapshot>`.
    pub fn normalize_orderflow_event(
        task_id: u64,
        event: OrderflowEvent,
        snapshot: Arc<BlockSnapshot>,
        dry_run: bool,
    ) -> OpportunityTask {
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

        let target_block = event
            .target_block
            .or_else(|| Some(snapshot.block_number.saturating_add(1)));

        OpportunityTask {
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
        }
    }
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
}
