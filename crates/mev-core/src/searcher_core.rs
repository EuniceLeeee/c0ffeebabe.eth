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
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex, Weak};
use std::time::{Duration, Instant};

use alloy_primitives::{keccak256, Address, B256, I256, U256};
use mev_contracts::whale_grid::next_block_base_fee;
use mev_contracts::{
    BlockEvent, BlockFeed, BlockHeaderSummary, BlockSnapshot, BlockSnapshotStore,
    BlockTimingRecord, ComputePoolError, ComputePriorityTier, ComputeStage, EntryMode,
    ForceRefreshSnapshot, HotPoolTier, LiveSafetyConfig, OpportunitySource, OpportunityTask,
    OrderflowEvent, OrderflowFeed, OrderflowPayload, QuoteOverlay, RuntimeClock, ShutdownPhase,
    SourceExecutionProfileTable, TelemetryAndJournal, WaveChannelKind, WaveSink,
};
use mev_graph_enum::unified::UnifiedEnumTable;
use mev_revm::{hot_pool_threads, shared_hot_pool_dispatcher, HotPoolPermit};
#[cfg(test)]
use mev_revm::shared_hot_pool;
use tokio::sync::Notify;

use crate::pricing::{build_next_block_snapshot, BlockPricingInput, L0EdgeQuoter, L0PricingEngine};
use crate::r2_overlay::{CommitSnapshotMeta, CommitSnapshotOutcome, R2OverlayCoordinator};
use crate::scheduler::{
    shared_compute_scheduler, AdmissionLease, AdmissionRequest, CancellationScope,
    UnifiedComputeScheduler,
};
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

/// 7-segment block-cutover timing breakdown (`C12.1`), matching
/// [`mev_contracts::CutoverSegmentTelemetry`] 1:1.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct CutoverSegmentTimings {
    pub block_number: u64,
    pub mdbx_wait_us: u64,
    pub get_logs_us: u64,
    pub l0_price_us: u64,
    pub enum_table_us: u64,
    pub probe_refresh_us: u64,
    pub publish_us: u64,
    pub total_us: u64,
    pub superseded: bool,
}

impl CutoverSegmentTimings {
    /// Converts directly into the canonical [`mev_contracts::CutoverSegmentTelemetry`] contract.
    #[inline]
    pub fn to_telemetry(&self) -> mev_contracts::CutoverSegmentTelemetry {
        mev_contracts::CutoverSegmentTelemetry {
            block_number: self.block_number,
            mdbx_wait_us: self.mdbx_wait_us,
            get_logs_us: self.get_logs_us,
            l0_price_us: self.l0_price_us,
            enum_table_us: self.enum_table_us,
            probe_refresh_us: self.probe_refresh_us,
            publish_us: self.publish_us,
            total_us: self.total_us,
            superseded: self.superseded,
        }
    }

    /// Formats the canonical Point 1 `[searcher/cutover-segments]` log line via `live_log`.
    pub fn format_log_line(&self) -> String {
        crate::telemetry::format_cutover_segments_line(&self.to_telemetry())
    }
}

/// Runtime dispatch & termination options for [`SearcherCore::run_until_complete_with_options`].
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct SearcherRunOptions {
    pub async_hot_pool_dispatch: bool,
    pub allow_cutover_preemption: bool,
    /// Optional deterministic stop cap on committed blocks (`--max-blocks <N>`).
    /// When `Some(n)` (`n > 0`), once `n` blocks have committed and the next head arrives,
    /// `SearcherCore` stops ingress cleanly and executes orderly 5-step shutdown!
    pub max_blocks: Option<u64>,
    /// When `true` (deterministic replay mode), disables wall-clock (`Instant`) queue expiry
    /// checks so pending tasks are never dropped based on host CPU speed. Live and Wall1x keep
    /// `false` (exact live deadline behavior).
    pub disable_wall_deadlines: bool,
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

    /// Optional per-block [`UnifiedEnumTable`] cutover builder (`C12.3C-2` `P5`), invoked inside
    /// `execute_cutover_work` under the active cutover `FlatExecHint` right after `price_block`
    /// succeeds (only when `next_snapshot.quote_overlay.quotes` is non-empty and the cutover
    /// `execution_epoch` is still current).
    ///
    /// Returning `Some(Ok(table))` uses the pricer's built table directly; returning `None` falls
    /// back to `SearcherCore`'s default builder (which attempts `P5`
    /// [`UnifiedEnumTable::rebuild_next_block_from_prev`] from
    /// `r2_overlay.current_prebuilt_enum_table()` when static topology matches, or full
    /// [`UnifiedEnumTable::from_block_snapshot`]).
    fn prepare_snapshot_enum_table(
        &mut self,
        _next_snapshot: &BlockSnapshot,
        _allow_protocol_repeats: bool,
    ) -> Option<Result<Arc<UnifiedEnumTable>, String>> {
        None
    }

    /// Invoked ONLY after `R2OverlayCoordinator::commit_block_snapshot*` actually commits the
    /// snapshot (`C12.0`). Never called when a cutover is superseded and discarded or rejected,
    /// allowing stateful pricers to keep incremental `DeltaPatch` and `P5` `UnifiedEnumTable`
    /// baselines aligned with the last actually committed bundle.
    fn on_snapshot_committed(&mut self, _block_hash: B256, _graph_generation: u64) {}

    /// Invoked when an uncommitted cutover candidate is superseded/discarded or fails to commit
    /// (`C12.3C-2`), allowing stateful pricers to drop any uncommitted candidate
    /// `UnifiedEnumTable` immediately while keeping the last committed baseline untouched.
    fn on_snapshot_discarded(&mut self) {}

    /// Optional per-segment monotonic timing breakdown from the most recent `price_block` call
    /// (`mdbx_wait_us`, `get_logs_us`, `l0_price_us`, `probe_refresh_us`) (`C12.1`).
    fn last_cutover_segment_timings(&self) -> Option<CutoverSegmentTimings> {
        None
    }
}

/// Private fail-closed ZST sentinel occupying `SearcherCore::block_pricer` strictly while
/// `run_event_loop` owns the active pricer inside its local `Option<Box<dyn BlockHeadPricer>>`
/// single-flight slot (`C12.0`: zero heap allocation and NEVER constructs `ZeroCopyOverlayCarryPricer`
/// at runtime!). Always restored before `run_event_loop` returns.
struct CheckedOutPricerSentinel;

impl BlockHeadPricer for CheckedOutPricerSentinel {
    fn price_block(
        &mut self,
        _req: &HeadPricingRequest<'_>,
        _clock: &dyn RuntimeClock,
    ) -> Result<HeadPricingResult, String> {
        Err("fatal_invariant: block_pricer is checked out by single-flight cutover".to_string())
    }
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
    /// `C12.2A` single-admission flag:
    /// - `true` when `SearcherCore` / `UnifiedEvalDispatcher` already verified admission via
    ///   `UnifiedComputeScheduler` and holds the single `AdmissionLease` for this task's entire
    ///   evaluation lifetime (prevents duplicate permit acquire/release inside `evaluator.rs`).
    /// - `false` on standalone / direct evaluator calls bypassing `SearcherCore`, preserving
    ///   fail-closed R-29 permit acquisition inside `evaluator.rs`.
    pub admission_pre_verified: bool,
    /// `C12.2A` actual microseconds spent waiting for `UnifiedComputeScheduler` admission before
    /// evaluation started (`0` when immediately admitted or in `SerialDrain` mode).
    pub admission_wait_us: u64,
    /// `C12.2A` number of priority tier yields experienced by this task before execution began.
    pub tier_yield_count: u32,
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

    /// Optional per-source execution profile table (`C13-2`) propagated automatically into
    /// `UnifiedDispatchCore` so table-driven per-source `queue_deadline_ms` stays aligned with
    /// the evaluator's profile table without duplicating config.
    fn source_execution_profiles(&self) -> Option<SourceExecutionProfileTable> {
        None
    }

    /// Unconditionally invoked on every incoming [`OpportunityTask`] BEFORE any tier admission,
    /// short-queueing, or R-29 shedding logic so `PublicMempool` senders are always captured for
    /// downstream `MEV-Share` sender recovery.
    fn observe_incoming_task(&self, _task: &OpportunityTask) {}

    /// Unconditionally invoked on every incoming [`OrderflowEvent`] at ingress BEFORE target-block
    /// buffering or admission so `PublicMempool` senders are retained even if buffered or shed.
    fn observe_incoming_orderflow_event(&self, _event: &OrderflowEvent) {}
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

const DEFAULT_ASYNC_DRAIN_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Clone)]
struct SharedEvalRuntime {
    entry_mode: EntryMode,
    clock: Arc<dyn RuntimeClock>,
    r2_overlay: Arc<R2OverlayCoordinator>,
    wave_sink: Arc<dyn WaveSink>,
    telemetry: Arc<dyn TelemetryAndJournal>,
}

#[allow(clippy::too_many_arguments)]
fn evaluate_opportunity_task_inner<E: OpportunityEvaluator + ?Sized>(
    entry_mode: EntryMode,
    clock: &dyn RuntimeClock,
    r2_overlay: &R2OverlayCoordinator,
    wave_sink: &dyn WaveSink,
    telemetry: &dyn TelemetryAndJournal,
    task: &OpportunityTask,
    evaluator: &E,
    admission_pre_verified: bool,
    admission_wait_us: u64,
    tier_yield_count: u32,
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
    if r2_overlay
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
        entry_mode,
        clock,
        r2_overlay,
        wave_sink,
        telemetry,
        admission_pre_verified,
        admission_wait_us,
        tier_yield_count,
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

/// Execution mode for the single unified [`UnifiedEvalDispatcher`] (`C12.2A`).
///
/// Replaces the legacy dual-track inline-vs-async dispatch split with ONE unified admission,
/// cancellation, bundle validation, evaluation, accounting, and wave-submission path.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DispatchExecutionMode {
    /// Deterministic sequential drain (`run_until_complete`, `run_until_complete_with_evaluator`,
    /// `DeterministicParity`, and sequential unit tests): executes every admitted task through
    /// the unified dispatcher and drains it to completion before polling the next event.
    SerialDrain,
    /// Full concurrent live / live-equivalent dispatch (`EntryMode::Live`, `Wall1x` /
    /// `LiveEquivalent`): executes admitted tasks concurrently across persistent per-slot
    /// `mev-coord-*` coordinator threads with `LatestWins` per-stream preemption, single-flight
    /// non-blocking block cutover, and bounded-yield 5-tier scheduling.
    ConcurrentLive,
}

/// Separate per-source Tier 2 (`BestEffort`: `PublicMempool` & `Claim`) admission & R-29 shedding
/// telemetry (`C12.2A`).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct BestEffortTierMetricsSnapshot {
    pub mempool_admitted: u64,
    pub mempool_dropped_r29: u64,
    pub claim_admitted: u64,
    pub claim_dropped_r29: u64,
    pub total_dropped_r29: u64,
}

/// Per-stream concurrency slot key isolating `StateStream:bombora`, `StateStream:titan-eu`,
/// `BlockScan`, `MevShare`, and `Servo` so no stream can ever stall or cross-cancel another (`R-20`).
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
struct DispatchSlotKey {
    source: OpportunitySource,
    stream_name: String,
}

impl DispatchSlotKey {
    fn for_task(task: &OpportunityTask) -> Self {
        let normalized_name = match task.source {
            OpportunitySource::StateStream => {
                let trimmed = task.stream_name.trim().to_ascii_lowercase();
                if trimmed.is_empty() {
                    "state-stream".to_string()
                } else {
                    trimmed
                }
            }
            OpportunitySource::BlockScan => "block-scan".to_string(),
            OpportunitySource::MevShare => "mev-share".to_string(),
            OpportunitySource::Servo => "servo".to_string(),
            OpportunitySource::PublicMempool => "public-mempool".to_string(),
            OpportunitySource::MevBlocker => "mev-blocker".to_string(),
            OpportunitySource::Claim => "claim".to_string(),
        };
        Self {
            source: task.source,
            stream_name: normalized_name,
        }
    }
}

const DEFAULT_INDEPENDENT_SOURCE_QUEUE_CAP: usize = 64;
const DEFAULT_INDEPENDENT_QUEUE_DEADLINE_MS: u64 = 12_000;
/// Bounded FIFO short queue capacity for `PublicMempool` tasks arriving while Tier 1 is active
/// (`R001` Cut 4): drained automatically on Tier-1 idle gaps without ever contending with Tier 1.
pub const PUBLIC_MEMPOOL_SHORT_QUEUE_CAP: usize = 32;
/// Bounded FIFO short queue TTL (ms) measured strictly via `&dyn RuntimeClock` (`R001` Cut 4).
pub const PUBLIC_MEMPOOL_SHORT_QUEUE_TTL_MS: u64 = 2_000;
/// Block-scoped maximum total age (ms) for victim orderflow tasks (`MevShare`, `Servo`,
/// `MevBlocker`, `PublicMempool`) before queue expiry rejects them as stale (`FIX-R2-3`).
/// Preserves victims buffered across normal `~1s` single-flight block cutovers while rejecting
/// genuinely ancient (`>= 4s`) tasks. Aligned with `evaluator.rs::VICTIM_ORDERFLOW_MAX_AGE_MS`.
pub const VICTIM_ORDERFLOW_MAX_AGE_MS: u64 = 4_000;
/// Minimum wall/clock run duration (ms) a same-`target_block` `StateStream` frame receives before
/// a newly arriving successor triggers hard cancellation, preventing 1-2 ms `cancelled_in_r2` churn
/// when frame deadline headroom still exceeds [`STATE_STREAM_PREEMPT_MIN_REMAINING_DEADLINE_MS`].
const STATE_STREAM_MIN_RUN_BEFORE_PREEMPT_MS: u64 = 8;
const STATE_STREAM_PREEMPT_MIN_REMAINING_DEADLINE_MS: u64 = 40;

#[derive(Debug, Clone, PartialEq, Eq)]
enum VictimIdentityKey {
    Hash(B256),
    ServoOrder(String),
    Claim {
        claim_id: String,
        target_contract: Address,
        target_block: u64,
    },
}

fn extract_victim_identity(task: &OpportunityTask) -> Option<VictimIdentityKey> {
    match task.victim_context.as_ref()? {
        OrderflowPayload::MevShare { hint_hash, .. } => Some(VictimIdentityKey::Hash(*hint_hash)),
        OrderflowPayload::MevBlocker { tx_hash, .. } => Some(VictimIdentityKey::Hash(*tx_hash)),
        OrderflowPayload::Servo { order_id, .. } => {
            let trimmed = order_id.trim();
            (!trimmed.is_empty()).then(|| VictimIdentityKey::ServoOrder(trimmed.to_string()))
        }
        OrderflowPayload::Claim {
            claim_id,
            target_contract,
            target_block,
        } => {
            let trimmed = claim_id.trim();
            (!trimmed.is_empty()).then(|| VictimIdentityKey::Claim {
                claim_id: trimmed.to_string(),
                target_contract: *target_contract,
                target_block: *target_block,
            })
        }
        OrderflowPayload::SimulatedCall(call) => Some(VictimIdentityKey::Hash(call.tx_hash)),
        OrderflowPayload::PublicMempool { tx_hash, .. } => Some(VictimIdentityKey::Hash(*tx_hash)),
        OrderflowPayload::StateStream(_) => None,
    }
}

#[inline]
const fn is_independent_tier1_source(source: OpportunitySource) -> bool {
    matches!(
        source,
        OpportunitySource::MevShare | OpportunitySource::Servo | OpportunitySource::MevBlocker
    )
}

struct PendingDispatch {
    task: OpportunityTask,
    block_number: u64,
    block_hash: B256,
    graph_generation: u64,
    execution_epoch: u64,
    victim_identity: Option<VictimIdentityKey>,
    enqueued_at: Instant,
    deadline_at_ms: u64,
}

struct PendingPublicMempoolDispatch {
    task: OpportunityTask,
    block_number: u64,
    block_hash: B256,
    graph_generation: u64,
    execution_epoch: u64,
    victim_tx_hash: Option<B256>,
    enqueued_at_ms: u64,
}

fn extract_public_mempool_victim_tx_hash(task: &OpportunityTask) -> Option<B256> {
    match task.victim_context.as_ref()? {
        OrderflowPayload::PublicMempool {
            tx_hash, raw_tx, ..
        } => {
            if !tx_hash.is_zero() {
                Some(*tx_hash)
            } else if !raw_tx.is_empty() {
                Some(keccak256(raw_tx))
            } else {
                None
            }
        }
        OrderflowPayload::SimulatedCall(call) => {
            (!call.tx_hash.is_zero()).then_some(call.tx_hash)
        }
        _ => None,
    }
}

#[derive(Default)]
struct PerStreamSlot {
    in_flight_active: bool,
    latest_pending: Option<PendingDispatch>,
    pending_fifo: VecDeque<PendingDispatch>,
    active_cancel: Option<Arc<AtomicBool>>,
    active_block_hash: Option<B256>,
    active_graph_generation: Option<u64>,
    active_execution_epoch: Option<u64>,
    active_target_block: Option<u64>,
    active_started_at: Option<Instant>,
    active_started_clock_ms: Option<u64>,
    active_frame_deadline_ms: Option<u64>,
}

impl PerStreamSlot {
    #[inline]
    fn clear_active(&mut self) {
        self.in_flight_active = false;
        self.active_cancel = None;
        self.active_block_hash = None;
        self.active_graph_generation = None;
        self.active_execution_epoch = None;
        self.active_target_block = None;
        self.active_started_at = None;
        self.active_started_clock_ms = None;
        self.active_frame_deadline_ms = None;
    }
}

struct ActiveBestEffortEntry {
    task_id: u64,
    cancel_token: Arc<AtomicBool>,
    block_hash: B256,
    graph_generation: u64,
    execution_epoch: u64,
}

#[derive(Default)]
struct AsyncDispatchStats {
    stale_orderflow_events_skipped: u64,
    opportunity_tasks_dispatched: u64,
    dispatched_by_source: BTreeMap<OpportunitySource, u64>,
    first_fatal_error: Option<String>,
}

/// Independent Tier 1 (`HighPriority`) non-StateStream sources served in bounded round-robin FIFO.
/// `Claim` intentionally lives in Tier 2 (`BestEffort`) alongside `PublicMempool` (`C12.2A`).
const INDEPENDENT_TIER1_SOURCES_RR: [OpportunitySource; 3] = [
    OpportunitySource::MevShare,
    OpportunitySource::Servo,
    OpportunitySource::MevBlocker,
];

#[inline]
fn default_independent_max_in_flight() -> usize {
    (hot_pool_threads() / 4).max(1)
}

#[inline]
fn default_independent_defer_state_stream_threshold() -> Option<usize> {
    Some((hot_pool_threads() / 2).max(2))
}

struct LiveDispatchInner {
    slots: BTreeMap<DispatchSlotKey, PerStreamSlot>,
    best_effort_active: Vec<ActiveBestEffortEntry>,
    public_mempool_pending_fifo: VecDeque<PendingPublicMempoolDispatch>,
    in_flight_total: usize,
    state_stream_in_flight: usize,
    /// `P0-02` + `C12.2A`: Tracks the latest `(block_number, block_hash)` on which `BlockScan`
    /// has already yielded behind at least ONE completed higher-tier (Tier 1 or Tier 2) task.
    /// `BlockScan` defers behind Tier 1 & Tier 2 AT MOST ONCE per block, NEVER starving
    /// indefinitely under continuous overlapping Tier 1 or Tier 2 traffic!
    block_scan_yielded_block: Option<(u64, B256)>,
    independent_in_flight: usize,
    independent_rr_cursor: usize,
    best_effort_in_flight: usize,
    shutting_down: bool,
    stats: AsyncDispatchStats,
}

impl LiveDispatchInner {
    #[inline]
    fn tier1_in_flight(&self) -> usize {
        self.state_stream_in_flight
            .saturating_add(self.independent_in_flight)
    }

    #[inline]
    fn higher_than_block_scan_in_flight(&self) -> usize {
        self.tier1_in_flight()
            .saturating_add(self.best_effort_in_flight)
    }
}

enum CoordJobKind {
    Slot {
        key: DispatchSlotKey,
        is_state_stream: bool,
        is_independent_tier1: bool,
        is_block_scan: bool,
    },
    BestEffort {
        task_id: u64,
        source: OpportunitySource,
    },
}

/// Single held admission guard attached to a [`CoordJob`] across the task's entire evaluation
/// lifetime (`C12.2A`):
/// - Holds the canonical RAII [`AdmissionLease`] from `UnifiedComputeScheduler` (lazy pool binding:
///   ZERO `FlatComputePool` OS threads spawned during Sub-Commit A);
/// - If Tier 1 `max_concurrent_tier1_frames` is temporarily saturated on the async event loop,
///   carries `deferred_tier1_req` for blocking priority-ordered acquisition on the dedicated
///   `mev-coord-*` OS thread (never blocking Tokio);
/// - Holds the Sub-Commit A bridge `legacy_hot_permit` keeping `HOT_IN_FLIGHT` synchronized while
///   REVM/Enum/SelfHeal remain on Rayon until Sub-Commit B/C retires runtime Rayon pools.
#[derive(Default)]
struct HeldTaskAdmission {
    lease: Option<AdmissionLease>,
    deferred_tier1_req: Option<AdmissionRequest>,
    legacy_hot_permit: Option<HotPoolPermit<'static>>,
    tier_yield_count: u32,
    is_chained_lease: bool,
}

impl HeldTaskAdmission {
    #[inline]
    fn admission_wait_us(&self) -> u64 {
        if self.is_chained_lease {
            0
        } else {
            self.lease.as_ref().map_or(0, |l| l.admission_wait_us())
        }
    }
}

struct CoordJob {
    kind: CoordJobKind,
    task: OpportunityTask,
    admission: HeldTaskAdmission,
}

#[derive(Default)]
struct CoordWorkerInbox {
    queue: VecDeque<CoordJob>,
    shutdown: bool,
}

struct CoordWorker {
    inbox: Arc<(Mutex<CoordWorkerInbox>, Condvar)>,
    join_handle: Option<std::thread::JoinHandle<()>>,
}

struct CoordWorkersState {
    slot_workers: BTreeMap<DispatchSlotKey, CoordWorker>,
    best_effort_inbox: Arc<(Mutex<CoordWorkerInbox>, Condvar)>,
    best_effort_handles: Vec<std::thread::JoinHandle<()>>,
    shut_down: bool,
}

impl CoordWorkersState {
    fn new() -> Self {
        Self {
            slot_workers: BTreeMap::new(),
            best_effort_inbox: Arc::new((Mutex::new(CoordWorkerInbox::default()), Condvar::new())),
            best_effort_handles: Vec::new(),
            shut_down: false,
        }
    }
}

fn slot_coord_thread_name(key: &DispatchSlotKey) -> String {
    let raw = key.stream_name.trim();
    let sanitized: String = raw
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c.to_ascii_lowercase()
            } else {
                '-'
            }
        })
        .collect();
    if sanitized.is_empty() {
        "mev-coord-slot".to_string()
    } else {
        format!("mev-coord-{sanitized}")
    }
}

/// Sized adapter allowing any `Arc<E>` (`E: OpportunityEvaluator + ?Sized + 'static`) to coerce
/// cleanly to `Arc<dyn OpportunityEvaluator>` under `#![forbid(unsafe_code)]`.
struct ArcEvaluatorAdapter<E: OpportunityEvaluator + ?Sized>(Arc<E>);

impl<E: OpportunityEvaluator + ?Sized> OpportunityEvaluator for ArcEvaluatorAdapter<E> {
    fn evaluate_opportunity_task(
        &self,
        task: &OpportunityTask,
        ctx: &OpportunityEvalContext<'_>,
    ) -> Result<OpportunityEvalOutcome, String> {
        self.0.evaluate_opportunity_task(task, ctx)
    }

    fn source_execution_profiles(&self) -> Option<SourceExecutionProfileTable> {
        self.0.source_execution_profiles()
    }

    fn observe_incoming_task(&self, task: &OpportunityTask) {
        self.0.observe_incoming_task(task);
    }

    fn observe_incoming_orderflow_event(&self, event: &OrderflowEvent) {
        self.0.observe_incoming_orderflow_event(event);
    }
}

/// Non-generic unified dispatch state shared identically by [`DispatchExecutionMode::SerialDrain`]
/// and [`DispatchExecutionMode::ConcurrentLive`] (`C12.2A`).
///
/// Owns all 5-tier table-driven admission via [`UnifiedComputeScheduler`] + [`AdmissionLease`],
/// per-source R-29 metrics, cancellation, bundle validation, evaluation, and result-accounting in
/// ONE code path (ZERO dual-track!).
struct UnifiedDispatchCore {
    mode: DispatchExecutionMode,
    runtime: SharedEvalRuntime,
    scheduler: Arc<UnifiedComputeScheduler>,
    source_profiles: SourceExecutionProfileTable,
    inner: Mutex<LiveDispatchInner>,
    drained_cv: Condvar,
    drained_notify: Notify,
    fatal_flag: AtomicBool,
    fatal_notify: Notify,
    tier1_active_atomic: AtomicUsize,
    best_effort_dropped_r29: AtomicU64,
    best_effort_mempool_dropped_r29: AtomicU64,
    best_effort_claim_dropped_r29: AtomicU64,
    best_effort_mempool_admitted: AtomicU64,
    best_effort_claim_admitted: AtomicU64,
    independent_queue_overflow_dropped: AtomicU64,
    best_effort_max_in_flight: usize,
    independent_max_in_flight: usize,
    independent_defer_state_stream_threshold: Option<usize>,
    independent_queue_cap: usize,
    independent_queue_deadline_override_ms: Option<u64>,
    disable_wall_deadlines: bool,
}

impl UnifiedDispatchCore {
    fn new_with_source_profiles(
        mode: DispatchExecutionMode,
        runtime: SharedEvalRuntime,
        source_profiles: SourceExecutionProfileTable,
        disable_wall_deadlines: bool,
    ) -> Arc<Self> {
        Arc::new(
            Self::build_with_options(
                mode,
                runtime,
                SourceExecutionProfileTable::default(),
                DEFAULT_INDEPENDENT_SOURCE_QUEUE_CAP,
                None,
                default_independent_max_in_flight(),
                default_independent_defer_state_stream_threshold(),
                disable_wall_deadlines,
            )
            .with_source_profiles(source_profiles),
        )
    }

    #[cfg(test)]
    fn new_with_limits(
        mode: DispatchExecutionMode,
        runtime: SharedEvalRuntime,
        independent_queue_cap: usize,
        independent_queue_deadline_ms: u64,
        independent_max_in_flight: usize,
        independent_defer_state_stream_threshold: Option<usize>,
    ) -> Arc<Self> {
        Arc::new(Self::build_with_options(
            mode,
            runtime,
            SourceExecutionProfileTable::default(),
            independent_queue_cap,
            Some(independent_queue_deadline_ms.max(1)),
            independent_max_in_flight,
            independent_defer_state_stream_threshold,
            false,
        ))
    }

    #[allow(clippy::too_many_arguments)]
    fn build_with_options(
        mode: DispatchExecutionMode,
        runtime: SharedEvalRuntime,
        source_profiles: SourceExecutionProfileTable,
        independent_queue_cap: usize,
        independent_queue_deadline_override_ms: Option<u64>,
        independent_max_in_flight: usize,
        independent_defer_state_stream_threshold: Option<usize>,
        disable_wall_deadlines: bool,
    ) -> Self {
        let best_effort_max_in_flight = shared_hot_pool_dispatcher()
            .config()
            .best_effort_max_in_flight
            .max(1);
        let effective_disable_wall_deadlines =
            disable_wall_deadlines && runtime.entry_mode != EntryMode::Live;
        let scheduler = Arc::clone(shared_compute_scheduler());
        Self {
            mode,
            runtime,
            scheduler,
            source_profiles,
            inner: Mutex::new(LiveDispatchInner {
                slots: BTreeMap::new(),
                best_effort_active: Vec::new(),
                public_mempool_pending_fifo: VecDeque::new(),
                in_flight_total: 0,
                state_stream_in_flight: 0,
                block_scan_yielded_block: None,
                independent_in_flight: 0,
                independent_rr_cursor: 0,
                best_effort_in_flight: 0,
                shutting_down: false,
                stats: AsyncDispatchStats::default(),
            }),
            drained_cv: Condvar::new(),
            drained_notify: Notify::new(),
            fatal_flag: AtomicBool::new(false),
            fatal_notify: Notify::new(),
            tier1_active_atomic: AtomicUsize::new(0),
            best_effort_dropped_r29: AtomicU64::new(0),
            best_effort_mempool_dropped_r29: AtomicU64::new(0),
            best_effort_claim_dropped_r29: AtomicU64::new(0),
            best_effort_mempool_admitted: AtomicU64::new(0),
            best_effort_claim_admitted: AtomicU64::new(0),
            independent_queue_overflow_dropped: AtomicU64::new(0),
            best_effort_max_in_flight,
            independent_max_in_flight: independent_max_in_flight.max(1),
            independent_defer_state_stream_threshold,
            independent_queue_cap: independent_queue_cap.max(1),
            independent_queue_deadline_override_ms,
            disable_wall_deadlines: effective_disable_wall_deadlines,
        }
    }

    fn with_source_profiles(mut self, source_profiles: SourceExecutionProfileTable) -> Self {
        self.source_profiles = source_profiles;
        self
    }

    /// Resolves the table-driven queue expiry deadline for `source` (`C13-2`), preserving any
    /// explicit custom limit injected via `new_with_limits` for existing tests.
    #[inline]
    fn effective_queue_deadline_ms(&self, source: OpportunitySource) -> u64 {
        if let Some(override_ms) = self.independent_queue_deadline_override_ms {
            return override_ms.max(1);
        }
        let profile_deadline_ms = self.source_profiles.profile_for(source).queue_deadline_ms;
        if profile_deadline_ms > 0 {
            profile_deadline_ms
        } else {
            DEFAULT_INDEPENDENT_QUEUE_DEADLINE_MS
        }
    }

    #[inline]
    fn record_best_effort_drop(&self, source: OpportunitySource) {
        self.best_effort_dropped_r29.fetch_add(1, Ordering::Relaxed);
        match source {
            OpportunitySource::PublicMempool => {
                self.best_effort_mempool_dropped_r29
                    .fetch_add(1, Ordering::Relaxed);
            }
            OpportunitySource::Claim => {
                self.best_effort_claim_dropped_r29
                    .fetch_add(1, Ordering::Relaxed);
            }
            _ => {}
        }
    }

    #[inline]
    fn record_best_effort_admitted(&self, source: OpportunitySource) {
        match source {
            OpportunitySource::PublicMempool => {
                self.best_effort_mempool_admitted
                    .fetch_add(1, Ordering::Relaxed);
            }
            OpportunitySource::Claim => {
                self.best_effort_claim_admitted
                    .fetch_add(1, Ordering::Relaxed);
            }
            _ => {}
        }
    }

    #[cfg(test)]
    fn best_effort_metrics(&self) -> BestEffortTierMetricsSnapshot {
        BestEffortTierMetricsSnapshot {
            mempool_admitted: self.best_effort_mempool_admitted.load(Ordering::Acquire),
            mempool_dropped_r29: self.best_effort_mempool_dropped_r29.load(Ordering::Acquire),
            claim_admitted: self.best_effort_claim_admitted.load(Ordering::Acquire),
            claim_dropped_r29: self.best_effort_claim_dropped_r29.load(Ordering::Acquire),
            total_dropped_r29: self.best_effort_dropped_r29.load(Ordering::Acquire),
        }
    }

    #[inline]
    fn build_scheduler_request(&self, task: &OpportunityTask) -> AdmissionRequest {
        let scope = CancellationScope::with_token(
            self.scheduler.current_block_epoch(),
            Arc::clone(&task.cancel_token),
            None,
        );
        AdmissionRequest::for_opportunity(
            task.source,
            task.stream_name.clone(),
            ComputeStage::R1,
            scope,
        )
    }

    /// Acquires ONE [`HeldTaskAdmission`] (`AdmissionLease` + Sub-Commit A bridge `HotPoolPermit`)
    /// for a Tier 1 (`HighPriority`) or Tier 3 (`BlockScan`) task in `ConcurrentLive` mode.
    ///
    /// Never blocks the Tokio event loop: if Tier 1 `max_concurrent_tier1_frames` is temporarily
    /// saturated, stores `deferred_tier1_req` for blocking priority-ordered acquisition on the
    /// dedicated `mev-coord-*` OS thread.
    fn acquire_slot_admission(
        &self,
        task: &OpportunityTask,
        is_tier1: bool,
        is_block_scan: bool,
        tier_yield_count: u32,
    ) -> HeldTaskAdmission {
        if self.mode != DispatchExecutionMode::ConcurrentLive {
            return HeldTaskAdmission {
                tier_yield_count,
                ..HeldTaskAdmission::default()
            };
        }
        let req = self.build_scheduler_request(task);
        if is_tier1 {
            let (lease, deferred_tier1_req) = match self.scheduler.try_acquire_lease(req.clone()) {
                Ok(lease) => (Some(lease), None),
                Err(ComputePoolError::RejectedByTier(_)) => (None, Some(req)),
                Err(_) => (None, None),
            };
            let legacy_hot_permit = shared_hot_pool_dispatcher()
                .try_acquire(HotPoolTier::HighPriority)
                .ok();
            HeldTaskAdmission {
                lease,
                deferred_tier1_req,
                legacy_hot_permit,
                tier_yield_count,
                is_chained_lease: false,
            }
        } else if is_block_scan {
            // Non-blocking lease acquisition honors `UnifiedDispatchCore`'s bounded 1-yield
            // anti-starvation without deadlocking behind an active Tier 1 barrier.
            let lease = self.scheduler.try_acquire_lease(req).ok();
            HeldTaskAdmission {
                lease,
                deferred_tier1_req: None,
                legacy_hot_permit: None,
                tier_yield_count,
                is_chained_lease: false,
            }
        } else {
            HeldTaskAdmission {
                tier_yield_count,
                ..HeldTaskAdmission::default()
            }
        }
    }

    #[inline]
    fn build_slot_coord_job(
        &self,
        key: DispatchSlotKey,
        task: OpportunityTask,
        tier_yield_count: u32,
    ) -> CoordJob {
        let is_state_stream = key.source == OpportunitySource::StateStream;
        let is_independent_tier1 = is_independent_tier1_source(key.source);
        let is_block_scan = key.source == OpportunitySource::BlockScan;
        // Acquire ONE unified `AdmissionLease` (plus Sub-Commit A bridge `HighPriority` permit)
        // BEFORE handing off for any Tier 1 task (`StateStream`, `MevShare`, `Servo`, `MevBlocker`)
        // so `HOT_IN_FLIGHT > 0` and scheduler Tier 1 active count become visible immediately
        // (zero wakeup race against Tier 2 `BestEffort` or `BULK_POOL`).
        let admission = self.acquire_slot_admission(
            &task,
            is_state_stream || is_independent_tier1,
            is_block_scan,
            tier_yield_count,
        );
        CoordJob {
            kind: CoordJobKind::Slot {
                key,
                is_state_stream,
                is_independent_tier1,
                is_block_scan,
            },
            task,
            admission,
        }
    }

    #[inline]
    fn can_launch_independent_locked(&self, inner: &LiveDispatchInner) -> bool {
        if inner.shutting_down || self.fatal_flag.load(Ordering::Acquire) {
            return false;
        }
        if inner.independent_in_flight >= self.independent_max_in_flight {
            return false;
        }
        if let Some(thresh) = self.independent_defer_state_stream_threshold {
            if inner.state_stream_in_flight >= thresh {
                return false;
            }
        }
        true
    }

    /// Round-robin pops ready independent Tier 1 FIFO tasks (`MevShare`, `Servo`, `MevBlocker`)
    /// while both combined concurrency (`< independent_max_in_flight`) and `StateStream`
    /// headroom (`state_stream_in_flight < defer_threshold`) permit (`C10`/`C12.2A`).
    fn pop_ready_independent_tasks_locked(
        &self,
        inner: &mut LiveDispatchInner,
    ) -> Vec<(DispatchSlotKey, OpportunityTask)> {
        let mut ready = Vec::new();
        let cur_epoch = self.runtime.r2_overlay.current_execution_epoch();
        let now_ms = self.runtime.clock.now_unix_ms();

        while self.can_launch_independent_locked(inner) {
            let mut launched_one = false;
            for offset in 0..INDEPENDENT_TIER1_SOURCES_RR.len() {
                let idx =
                    (inner.independent_rr_cursor + offset) % INDEPENDENT_TIER1_SOURCES_RR.len();
                let src = INDEPENDENT_TIER1_SOURCES_RR[idx];
                let key = DispatchSlotKey {
                    source: src,
                    stream_name: match src {
                        OpportunitySource::MevShare => "mev-share",
                        OpportunitySource::Servo => "servo",
                        OpportunitySource::MevBlocker => "mev-blocker",
                        _ => continue,
                    }
                    .to_string(),
                };
                let Some(slot) = inner.slots.get_mut(&key) else {
                    continue;
                };
                if slot.in_flight_active || slot.pending_fifo.is_empty() {
                    continue;
                }
                let mut pruned_stale = 0u64;
                let mut picked: Option<OpportunityTask> = None;
                while let Some(pending) = slot.pending_fifo.pop_front() {
                    if pending.task.cancel_token.load(Ordering::Acquire) {
                        continue;
                    }
                    if self.is_pending_stale_or_expired(&pending, cur_epoch, now_ms) {
                        pending.task.cancel_token.store(true, Ordering::Release);
                        pruned_stale = pruned_stale.saturating_add(1);
                        continue;
                    }
                    slot.in_flight_active = true;
                    slot.active_cancel = Some(Arc::clone(&pending.task.cancel_token));
                    slot.active_block_hash = Some(pending.block_hash);
                    slot.active_graph_generation = Some(pending.graph_generation);
                    slot.active_execution_epoch = Some(pending.execution_epoch);
                    picked = Some(pending.task);
                    break;
                }
                inner.stats.stale_orderflow_events_skipped = inner
                    .stats
                    .stale_orderflow_events_skipped
                    .saturating_add(pruned_stale);
                if let Some(task) = picked {
                    inner.independent_in_flight = inner.independent_in_flight.saturating_add(1);
                    inner.in_flight_total = inner.in_flight_total.saturating_add(1);
                    self.tier1_active_atomic.fetch_add(1, Ordering::AcqRel);
                    inner.independent_rr_cursor = (idx + 1) % INDEPENDENT_TIER1_SOURCES_RR.len();
                    ready.push((key, task));
                    launched_one = true;
                    break;
                }
            }
            if !launched_one {
                break;
            }
        }
        ready
    }

    #[inline]
    fn is_victim_task_past_max_age(task_received_at_ms: u64, now_ms: u64) -> bool {
        if task_received_at_ms > 0 && task_received_at_ms <= now_ms {
            let age_ms = now_ms.saturating_sub(task_received_at_ms);
            (VICTIM_ORDERFLOW_MAX_AGE_MS..=60_000).contains(&age_ms)
        } else {
            false
        }
    }

    #[inline]
    fn compute_independent_deadline_ms(
        &self,
        source: OpportunitySource,
        task_received_at_ms: u64,
    ) -> u64 {
        if self.disable_wall_deadlines {
            return u64::MAX;
        }
        let now_ms = self.runtime.clock.now_unix_ms();
        let queue_deadline_ms = self.effective_queue_deadline_ms(source);
        let enqueue_deadline_ms = now_ms.saturating_add(queue_deadline_ms);
        if task_received_at_ms > 0
            && task_received_at_ms <= now_ms
            && now_ms.saturating_sub(task_received_at_ms) <= 60_000
        {
            // Anchor FIFO queue wait budget to enqueue time `now_ms` so normal ~1s single-flight
            // block-cutover buffering never pre-expires victims, while capping total victim age at
            // `VICTIM_ORDERFLOW_MAX_AGE_MS` (`FIX-R2-3`).
            let max_age_ms = VICTIM_ORDERFLOW_MAX_AGE_MS.max(queue_deadline_ms);
            let max_age_deadline_ms = task_received_at_ms.saturating_add(max_age_ms);
            enqueue_deadline_ms.min(max_age_deadline_ms)
        } else {
            enqueue_deadline_ms
        }
    }

    #[inline]
    fn is_pending_stale_or_expired(
        &self,
        pending: &PendingDispatch,
        cur_epoch: u64,
        now_ms: u64,
    ) -> bool {
        if pending.task.cancel_token.load(Ordering::Acquire) {
            return true;
        }
        if pending.execution_epoch < cur_epoch
            || self
                .runtime
                .r2_overlay
                .validate_task_bundle(
                    pending.block_number,
                    pending.block_hash,
                    pending.graph_generation,
                    pending.execution_epoch,
                )
                .is_none()
        {
            return true;
        }
        if self.disable_wall_deadlines {
            return false;
        }
        let source_deadline_ms = self.effective_queue_deadline_ms(pending.task.source);
        now_ms >= pending.deadline_at_ms
            || pending.enqueued_at.elapsed() >= Duration::from_millis(source_deadline_ms)
    }

    #[inline]
    fn has_fatal_error(&self) -> bool {
        self.fatal_flag.load(Ordering::Acquire)
    }

    async fn wait_fatal_error(&self) {
        loop {
            let notified = self.fatal_notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if self.fatal_flag.load(Ordering::Acquire) {
                return;
            }
            notified.await;
        }
    }

    /// Unified single-admission classifier & gate (`C12.2A`) shared by BOTH
    /// [`DispatchExecutionMode::SerialDrain`] and [`DispatchExecutionMode::ConcurrentLive`],
    /// routed strictly through [`UnifiedComputeScheduler::tier_for_opportunity`] + single RAII
    /// [`AdmissionLease`]:
    /// - Tier 1 `HighPriority`: `StateStream` (per-stream `LatestWins`, ZERO cross-stream cancel),
    ///   plus `MevShare` / `Servo` / `MevBlocker` (bounded per-source FIFO with dedup & deadline
    ///   pruning); holds ONE `AdmissionLease` for the entire task evaluation;
    /// - Tier 2 `BestEffort`: `PublicMempool` AND `Claim` at the EXACT SAME TIER (R-29 `< 500 ns`
    ///   shedding behind any active Tier 1 task with separate per-source metrics; acquires and
    ///   HOLDS ONE `AdmissionLease` for the entire evaluation — ZERO drop-and-reacquire);
    /// - Tier 3 `BlockScan`: strictly AFTER BOTH Tier 1 and Tier 2 (defers when Tier 1 OR Tier 2
    ///   is in flight, subject to bounded 1-yield anti-starvation per block; cancels immediately
    ///   on new head).
    fn admit_task(&self, task: OpportunityTask) -> Option<CoordJob> {
        match self.scheduler.tier_for_opportunity(task.source) {
            ComputePriorityTier::HighPriority => {
                if task.source == OpportunitySource::StateStream {
                    self.admit_state_stream_slot(task)
                } else {
                    self.admit_independent_tier1_task(task)
                }
            }
            ComputePriorityTier::BestEffort => self.admit_best_effort_task(task),
            ComputePriorityTier::BlockScan
            | ComputePriorityTier::CriticalCutover
            | ComputePriorityTier::BackgroundBulk => self.admit_block_scan_slot(task),
        }
    }

    #[inline]
    fn mark_block_scan_yielded_if_deferred_locked(
        inner: &mut LiveDispatchInner,
        completed_bn: u64,
        completed_bh: B256,
    ) {
        let key = DispatchSlotKey {
            source: OpportunitySource::BlockScan,
            stream_name: "block-scan".to_string(),
        };
        let is_deferred_for_block = inner.slots.get(&key).is_some_and(|slot| {
            slot.latest_pending
                .as_ref()
                .is_some_and(|p| p.block_number == completed_bn && p.block_hash == completed_bh)
        });
        if is_deferred_for_block
            && inner
                .block_scan_yielded_block
                .is_none_or(|(prev_bn, _)| completed_bn >= prev_bn)
        {
            inner.block_scan_yielded_block = Some((completed_bn, completed_bh));
        }
    }

    /// Admits `BlockScan` (Tier 3) strictly behind BOTH Tier 1 (`HighPriority`) AND Tier 2
    /// (`BestEffort`: `PublicMempool` & `Claim`), subject to bounded 1-yield anti-starvation per
    /// block (`C11` + `P0-02` + `C12.2A`).
    fn admit_block_scan_slot(&self, task: OpportunityTask) -> Option<CoordJob> {
        let key = DispatchSlotKey::for_task(&task);
        let block_number = task.block_snapshot.block_number;
        let block_hash = task.block_snapshot.block_hash;
        let graph_generation = task.block_snapshot.graph_generation;
        let execution_epoch = task.block_snapshot.execution_epoch;

        let task_to_run = {
            let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            if inner.shutting_down || self.fatal_flag.load(Ordering::Acquire) {
                task.cancel_token.store(true, Ordering::Release);
                return None;
            }
            let defer_behind_higher_tier = inner.higher_than_block_scan_in_flight() > 0
                && inner.block_scan_yielded_block != Some((block_number, block_hash));
            let slot = inner.slots.entry(key.clone()).or_default();
            if slot.in_flight_active || defer_behind_higher_tier {
                if slot.in_flight_active {
                    if let Some(ref active_cancel) = slot.active_cancel {
                        active_cancel.store(true, Ordering::Release);
                    }
                }
                let pending = PendingDispatch {
                    task,
                    block_number,
                    block_hash,
                    graph_generation,
                    execution_epoch,
                    victim_identity: None,
                    enqueued_at: Instant::now(),
                    deadline_at_ms: u64::MAX,
                };
                if let Some(old_pending) = slot.latest_pending.replace(pending) {
                    old_pending.task.cancel_token.store(true, Ordering::Release);
                }
                None
            } else {
                slot.in_flight_active = true;
                slot.active_cancel = Some(Arc::clone(&task.cancel_token));
                slot.active_block_hash = Some(block_hash);
                slot.active_graph_generation = Some(graph_generation);
                slot.active_execution_epoch = Some(execution_epoch);
                inner.in_flight_total = inner.in_flight_total.saturating_add(1);
                Some(task)
            }
        };

        task_to_run.map(|t| self.build_slot_coord_job(key, t, 0))
    }

    /// Pops any deferred Tier 3 `BlockScan` task held in its slot's `latest_pending` once EITHER
    /// BOTH Tier 1 and Tier 2 are idle (`higher_than_block_scan_in_flight() == 0`) OR `BlockScan`
    /// has already yielded once on that block (`block_scan_yielded_block == Some((bn, bh))`).
    fn pop_deferred_block_scan_locked(
        &self,
        inner: &mut LiveDispatchInner,
    ) -> Option<(DispatchSlotKey, OpportunityTask)> {
        if inner.shutting_down || self.fatal_flag.load(Ordering::Acquire) {
            return None;
        }
        let key = DispatchSlotKey {
            source: OpportunitySource::BlockScan,
            stream_name: "block-scan".to_string(),
        };
        let higher_tier_idle = inner.higher_than_block_scan_in_flight() == 0;
        let yielded_block = inner.block_scan_yielded_block;
        let slot = inner.slots.get_mut(&key)?;
        if slot.in_flight_active {
            return None;
        }
        let can_launch = {
            let pending = slot.latest_pending.as_ref()?;
            higher_tier_idle || yielded_block == Some((pending.block_number, pending.block_hash))
        };
        if !can_launch {
            return None;
        }
        let pending = slot.latest_pending.take()?;
        if pending.task.cancel_token.load(Ordering::Acquire) {
            return None;
        }
        slot.in_flight_active = true;
        slot.active_cancel = Some(Arc::clone(&pending.task.cancel_token));
        slot.active_block_hash = Some(pending.block_hash);
        slot.active_graph_generation = Some(pending.graph_generation);
        slot.active_execution_epoch = Some(pending.execution_epoch);
        inner.in_flight_total = inner.in_flight_total.saturating_add(1);
        Some((key, pending.task))
    }

    #[inline]
    fn compute_state_stream_frame_deadline_ms(&self, task: &OpportunityTask, now_ms: u64) -> u64 {
        if self.disable_wall_deadlines {
            return u64::MAX;
        }
        let eval_budget_ms = self
            .source_profiles
            .profile_for(OpportunitySource::StateStream)
            .eval_budget_ms;
        let received_base = if task.received_at_ms > 0
            && task.received_at_ms <= now_ms
            && now_ms.saturating_sub(task.received_at_ms) <= 60_000
        {
            task.received_at_ms
        } else {
            now_ms
        };
        let raw_deadline = if eval_budget_ms > 0 {
            received_base.saturating_add(eval_budget_ms)
        } else {
            u64::MAX
        };
        let quote_expiry = match task.victim_context.as_ref() {
            Some(OrderflowPayload::StateStream(fr))
                if fr.earliest_expires_at_ms.is_finite() && fr.earliest_expires_at_ms > 0.0 =>
            {
                fr.earliest_expires_at_ms.floor() as u64
            }
            _ => u64::MAX,
        };
        raw_deadline.min(quote_expiry)
    }

    #[inline]
    fn is_public_mempool_pending_stale_or_expired(
        &self,
        pending: &PendingPublicMempoolDispatch,
        cur_epoch: u64,
        now_ms: u64,
    ) -> (bool, bool) {
        if pending.task.cancel_token.load(Ordering::Acquire) {
            return (true, false);
        }
        if pending.execution_epoch < cur_epoch
            || self
                .runtime
                .r2_overlay
                .validate_task_bundle(
                    pending.block_number,
                    pending.block_hash,
                    pending.graph_generation,
                    pending.execution_epoch,
                )
                .is_none()
        {
            return (true, false);
        }
        if !self.disable_wall_deadlines
            && (now_ms.saturating_sub(pending.enqueued_at_ms) >= PUBLIC_MEMPOOL_SHORT_QUEUE_TTL_MS
                || Self::is_victim_task_past_max_age(pending.task.received_at_ms, now_ms))
        {
            return (true, true);
        }
        (false, false)
    }

    fn prune_public_mempool_fifo_locked(
        &self,
        inner: &mut LiveDispatchInner,
        cur_epoch: u64,
        now_ms: u64,
    ) {
        let mut idx = 0usize;
        let mut pruned_stale = 0u64;
        while idx < inner.public_mempool_pending_fifo.len() {
            let (drop_it, is_ttl_expired) = self.is_public_mempool_pending_stale_or_expired(
                &inner.public_mempool_pending_fifo[idx],
                cur_epoch,
                now_ms,
            );
            if drop_it {
                if let Some(removed) = inner.public_mempool_pending_fifo.remove(idx) {
                    removed.task.cancel_token.store(true, Ordering::Release);
                    if is_ttl_expired {
                        self.record_best_effort_drop(OpportunitySource::PublicMempool);
                    } else {
                        pruned_stale = pruned_stale.saturating_add(1);
                    }
                }
            } else {
                idx += 1;
            }
        }
        inner.stats.stale_orderflow_events_skipped = inner
            .stats
            .stale_orderflow_events_skipped
            .saturating_add(pruned_stale);
    }

    fn enqueue_public_mempool_short_queue_locked(
        &self,
        inner: &mut LiveDispatchInner,
        task: OpportunityTask,
    ) -> bool {
        if inner.shutting_down || self.fatal_flag.load(Ordering::Acquire) {
            task.cancel_token.store(true, Ordering::Release);
            self.record_best_effort_drop(OpportunitySource::PublicMempool);
            return false;
        }
        let cur_epoch = self.runtime.r2_overlay.current_execution_epoch();
        let now_ms = self.runtime.clock.now_unix_ms();
        self.prune_public_mempool_fifo_locked(inner, cur_epoch, now_ms);

        let victim_tx_hash = extract_public_mempool_victim_tx_hash(&task);
        if victim_tx_hash.is_some()
            && inner
                .public_mempool_pending_fifo
                .iter()
                .any(|p| p.victim_tx_hash == victim_tx_hash)
        {
            task.cancel_token.store(true, Ordering::Release);
            return false;
        }
        if !self.disable_wall_deadlines
            && Self::is_victim_task_past_max_age(task.received_at_ms, now_ms)
        {
            task.cancel_token.store(true, Ordering::Release);
            self.record_best_effort_drop(OpportunitySource::PublicMempool);
            return false;
        }
        if inner.public_mempool_pending_fifo.len() >= PUBLIC_MEMPOOL_SHORT_QUEUE_CAP {
            task.cancel_token.store(true, Ordering::Release);
            self.record_best_effort_drop(OpportunitySource::PublicMempool);
            return false;
        }
        let block_number = task.block_snapshot.block_number;
        let block_hash = task.block_snapshot.block_hash;
        let graph_generation = task.block_snapshot.graph_generation;
        let execution_epoch = task.block_snapshot.execution_epoch;
        inner
            .public_mempool_pending_fifo
            .push_back(PendingPublicMempoolDispatch {
                task,
                block_number,
                block_hash,
                graph_generation,
                execution_epoch,
                victim_tx_hash,
                enqueued_at_ms: now_ms,
            });
        true
    }

    /// Drains queued `PublicMempool` short-queue entries strictly during Tier-1 idle gaps
    /// (`tier1_in_flight() == 0 && tier1_active_atomic == 0`), holding ONE `AdmissionLease` +
    /// `HotPoolPermit(BestEffortMempool)` per launched task (caller MUST release its own Tier 1
    /// or Tier 2 `admission` BEFORE calling!).
    fn pop_ready_public_mempool_locked(&self, inner: &mut LiveDispatchInner) -> Vec<CoordJob> {
        if self.mode != DispatchExecutionMode::ConcurrentLive
            || inner.shutting_down
            || self.fatal_flag.load(Ordering::Acquire)
            || inner.tier1_in_flight() > 0
            || self.tier1_active_atomic.load(Ordering::Acquire) > 0
            || inner.public_mempool_pending_fifo.is_empty()
        {
            return Vec::new();
        }
        let cur_epoch = self.runtime.r2_overlay.current_execution_epoch();
        let now_ms = self.runtime.clock.now_unix_ms();
        self.prune_public_mempool_fifo_locked(inner, cur_epoch, now_ms);

        let mut launched = Vec::new();
        while inner.best_effort_in_flight < self.best_effort_max_in_flight
            && !inner.public_mempool_pending_fifo.is_empty()
            && inner.tier1_in_flight() == 0
            && self.tier1_active_atomic.load(Ordering::Acquire) == 0
        {
            let Some(front) = inner.public_mempool_pending_fifo.front() else {
                break;
            };
            let sched_req = self.build_scheduler_request(&front.task);
            let Ok(lease) = self.scheduler.try_acquire_lease(sched_req) else {
                break;
            };
            let Ok(permit) =
                shared_hot_pool_dispatcher().try_acquire(HotPoolTier::BestEffortMempool)
            else {
                drop(lease);
                break;
            };
            let Some(pending) = inner.public_mempool_pending_fifo.pop_front() else {
                drop(permit);
                drop(lease);
                break;
            };
            let task = pending.task;
            let task_id = task.task_id;
            inner.best_effort_in_flight = inner.best_effort_in_flight.saturating_add(1);
            inner.in_flight_total = inner.in_flight_total.saturating_add(1);
            inner.best_effort_active.push(ActiveBestEffortEntry {
                task_id,
                cancel_token: Arc::clone(&task.cancel_token),
                block_hash: pending.block_hash,
                graph_generation: pending.graph_generation,
                execution_epoch: pending.execution_epoch,
            });
            self.record_best_effort_admitted(OpportunitySource::PublicMempool);
            launched.push(CoordJob {
                kind: CoordJobKind::BestEffort {
                    task_id,
                    source: OpportunitySource::PublicMempool,
                },
                task,
                admission: HeldTaskAdmission {
                    lease: Some(lease),
                    deferred_tier1_req: None,
                    legacy_hot_permit: Some(permit),
                    tier_yield_count: 0,
                    is_chained_lease: false,
                },
            });
        }
        launched
    }

    fn admit_state_stream_slot(&self, mut task: OpportunityTask) -> Option<CoordJob> {
        task.tier = HotPoolTier::HighPriority;
        let key = DispatchSlotKey::for_task(&task);
        let block_number = task.block_snapshot.block_number;
        let block_hash = task.block_snapshot.block_hash;
        let graph_generation = task.block_snapshot.graph_generation;
        let execution_epoch = task.block_snapshot.execution_epoch;
        let now_ms = self.runtime.clock.now_unix_ms();
        let frame_deadline_ms = self.compute_state_stream_frame_deadline_ms(&task, now_ms);

        let task_to_run = {
            let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            if inner.shutting_down || self.fatal_flag.load(Ordering::Acquire) {
                task.cancel_token.store(true, Ordering::Release);
                return None;
            }
            let slot = inner.slots.entry(key.clone()).or_default();
            if slot.in_flight_active {
                // R001 Cut 2: The incoming frame is already published to the overlay store (0 quote
                // loss). If the active same-`target_block` StateStream task has been running `< 8ms`
                // and still has `> 40ms` before `frame_deadline_ms`, coalesce into `latest_pending`
                // WITHOUT aborting the in-flight R2 mid-flight (eliminates 1-2ms `cancelled_in_r2`
                // churn!).
                let same_target_block =
                    slot.active_target_block.is_some() && slot.active_target_block == task.target_block;
                let wall_elapsed_ms = slot.active_started_at.map_or(u64::MAX, |t| {
                    u64::try_from(t.elapsed().as_millis()).unwrap_or(u64::MAX)
                });
                let clock_elapsed_ms = slot
                    .active_started_clock_ms
                    .map_or(wall_elapsed_ms, |s| now_ms.saturating_sub(s));
                let run_ms = wall_elapsed_ms.max(clock_elapsed_ms);
                let remaining_deadline_ms = slot
                    .active_frame_deadline_ms
                    .map_or(0, |dl| dl.saturating_sub(now_ms));
                let defer_cancel = same_target_block
                    && run_ms < STATE_STREAM_MIN_RUN_BEFORE_PREEMPT_MS
                    && remaining_deadline_ms > STATE_STREAM_PREEMPT_MIN_REMAINING_DEADLINE_MS;
                if !defer_cancel {
                    // Zero cross-stream cancel: touch ONLY this stream slot's own cancel token!
                    if let Some(ref active_cancel) = slot.active_cancel {
                        active_cancel.store(true, Ordering::Release);
                    }
                }
                let pending = PendingDispatch {
                    task,
                    block_number,
                    block_hash,
                    graph_generation,
                    execution_epoch,
                    victim_identity: None,
                    enqueued_at: Instant::now(),
                    deadline_at_ms: frame_deadline_ms,
                };
                if let Some(old_pending) = slot.latest_pending.replace(pending) {
                    old_pending.task.cancel_token.store(true, Ordering::Release);
                }
                None
            } else {
                slot.in_flight_active = true;
                slot.active_cancel = Some(Arc::clone(&task.cancel_token));
                slot.active_block_hash = Some(block_hash);
                slot.active_graph_generation = Some(graph_generation);
                slot.active_execution_epoch = Some(execution_epoch);
                slot.active_target_block = task.target_block;
                slot.active_started_at = Some(Instant::now());
                slot.active_started_clock_ms = Some(now_ms);
                slot.active_frame_deadline_ms = Some(frame_deadline_ms);
                inner.in_flight_total = inner.in_flight_total.saturating_add(1);
                inner.state_stream_in_flight = inner.state_stream_in_flight.saturating_add(1);
                self.tier1_active_atomic.fetch_add(1, Ordering::AcqRel);
                Some(task)
            }
        };

        task_to_run.map(|t| self.build_slot_coord_job(key, t, 0))
    }

    /// Admits independent Tier 1 (`HighPriority`) sources (`MevShare`, `Servo`, `MevBlocker`)
    /// through a per-source bounded FIFO queue (`P0-3` + `C12.2A`):
    /// - Never overwrites distinct queued victims with a 1-slot `replace()`;
    /// - Deduplicates identical victim identities already queued;
    /// - Prunes stale/expired entries before declaring genuine capacity overflow;
    /// - Holds ONE `HighPriority` permit across evaluation so Tier 2 (`PublicMempool` & `Claim`)
    ///   never contends with active Tier 1 victims.
    fn admit_independent_tier1_task(&self, mut task: OpportunityTask) -> Option<CoordJob> {
        // In `ConcurrentLive`, promote any legacy `BestEffortMempool`-tagged Tier 1 source
        // (`MevBlocker`) to `HighPriority` so downstream evaluators never misclassify it; in
        // `SerialDrain`, preserve `task.tier == task.source.hot_pool_tier()` for D1-H contract
        // parity (`d1_architecture_contract.rs:572`).
        if self.mode == DispatchExecutionMode::ConcurrentLive
            && task.tier == HotPoolTier::BestEffortMempool
        {
            task.tier = HotPoolTier::HighPriority;
        }
        let key = DispatchSlotKey::for_task(&task);
        let block_number = task.block_snapshot.block_number;
        let block_hash = task.block_snapshot.block_hash;
        let graph_generation = task.block_snapshot.graph_generation;
        let execution_epoch = task.block_snapshot.execution_epoch;
        let victim_identity = extract_victim_identity(&task);
        let deadline_at_ms =
            self.compute_independent_deadline_ms(task.source, task.received_at_ms);

        let task_to_run = {
            let mut inner_guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            let inner = &mut *inner_guard;
            if inner.shutting_down || self.fatal_flag.load(Ordering::Acquire) {
                task.cancel_token.store(true, Ordering::Release);
                return None;
            }
            let can_launch_now = self.can_launch_independent_locked(inner);
            let slot = inner.slots.entry(key.clone()).or_default();
            let must_queue =
                slot.in_flight_active || !slot.pending_fifo.is_empty() || !can_launch_now;
            if must_queue {
                if victim_identity.is_some()
                    && slot
                        .pending_fifo
                        .iter()
                        .any(|p| p.victim_identity == victim_identity)
                {
                    task.cancel_token.store(true, Ordering::Release);
                    return None;
                }
                if slot.pending_fifo.len() >= self.independent_queue_cap {
                    let cur_epoch = self.runtime.r2_overlay.current_execution_epoch();
                    let now_ms = self.runtime.clock.now_unix_ms();
                    let mut idx = 0usize;
                    let mut pruned_stale = 0u64;
                    while idx < slot.pending_fifo.len() {
                        if self.is_pending_stale_or_expired(
                            &slot.pending_fifo[idx],
                            cur_epoch,
                            now_ms,
                        ) {
                            if let Some(removed) = slot.pending_fifo.remove(idx) {
                                if !removed.task.cancel_token.swap(true, Ordering::AcqRel) {
                                    pruned_stale = pruned_stale.saturating_add(1);
                                }
                            }
                        } else {
                            idx += 1;
                        }
                    }
                    inner.stats.stale_orderflow_events_skipped = inner
                        .stats
                        .stale_orderflow_events_skipped
                        .saturating_add(pruned_stale);
                }
                if slot.pending_fifo.len() >= self.independent_queue_cap {
                    task.cancel_token.store(true, Ordering::Release);
                    self.independent_queue_overflow_dropped
                        .fetch_add(1, Ordering::Relaxed);
                    return None;
                }
                slot.pending_fifo.push_back(PendingDispatch {
                    task,
                    block_number,
                    block_hash,
                    graph_generation,
                    execution_epoch,
                    victim_identity,
                    enqueued_at: Instant::now(),
                    deadline_at_ms,
                });
                None
            } else {
                slot.in_flight_active = true;
                slot.active_cancel = Some(Arc::clone(&task.cancel_token));
                slot.active_block_hash = Some(block_hash);
                slot.active_graph_generation = Some(graph_generation);
                slot.active_execution_epoch = Some(execution_epoch);
                inner.independent_in_flight = inner.independent_in_flight.saturating_add(1);
                inner.in_flight_total = inner.in_flight_total.saturating_add(1);
                self.tier1_active_atomic.fetch_add(1, Ordering::AcqRel);
                Some(task)
            }
        };

        task_to_run.map(|t| self.build_slot_coord_job(key, t, 0))
    }

    /// Unified Tier 2 (`BestEffort`: `PublicMempool` AND `Claim` at the EXACT SAME TIER!)
    /// single-admission check & [`AdmissionLease`] hold (`C12.2A`):
    /// - Acquires ONE [`AdmissionLease`] from `UnifiedComputeScheduler` (plus Sub-Commit A bridge
    ///   `HotPoolPermit(BestEffortMempool)`) and KEEPS IT HELD inside [`CoordJob`] across the
    ///   ENTIRE task evaluation (ZERO drop-and-reacquire!);
    /// - Sheds immediately via R-29 whenever ANY Tier 1 (`HighPriority`) task is active or Tier 2
    ///   permits are saturated, recording separate per-source metrics (`PublicMempool` vs `Claim`).
    fn admit_best_effort_task(&self, mut task: OpportunityTask) -> Option<CoordJob> {
        task.tier = HotPoolTier::BestEffortMempool;
        let source = task.source;

        if self.mode == DispatchExecutionMode::ConcurrentLive {
            if self.fatal_flag.load(Ordering::Acquire) {
                task.cancel_token.store(true, Ordering::Release);
                self.record_best_effort_drop(source);
                return None;
            }
            // R-29 + R001 Cut 4: While ANY Tier 1 task is active, NEVER run Tier 2 concurrently.
            // `PublicMempool` enters the bounded FIFO short queue (`cap = 32`, `TTL = 2_000ms` via
            // `&dyn RuntimeClock`, dedup by `victim_tx_hash`) to drain automatically on Tier-1 idle
            // gaps; `Claim` sheds immediately as before.
            if self.tier1_active_atomic.load(Ordering::Acquire) > 0 {
                if source == OpportunitySource::PublicMempool {
                    let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                    if inner.shutting_down
                        || self.fatal_flag.load(Ordering::Acquire)
                        || inner.tier1_in_flight() > 0
                        || !inner.public_mempool_pending_fifo.is_empty()
                    {
                        self.enqueue_public_mempool_short_queue_locked(&mut inner, task);
                        return None;
                    }
                } else {
                    task.cancel_token.store(true, Ordering::Release);
                    self.record_best_effort_drop(source);
                    return None;
                }
            }
            let sched_req = self.build_scheduler_request(&task);
            let Ok(lease) = self.scheduler.try_acquire_lease(sched_req) else {
                task.cancel_token.store(true, Ordering::Release);
                self.record_best_effort_drop(source);
                return None;
            };
            let Ok(permit) =
                shared_hot_pool_dispatcher().try_acquire(HotPoolTier::BestEffortMempool)
            else {
                drop(lease);
                task.cancel_token.store(true, Ordering::Release);
                self.record_best_effort_drop(source);
                return None;
            };

            let mut queued_instead = false;
            let mut task_opt = Some(task);
            let admitted = {
                let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                if inner.shutting_down || self.fatal_flag.load(Ordering::Acquire) {
                    false
                } else if inner.tier1_in_flight() > 0
                    || (source == OpportunitySource::PublicMempool
                        && !inner.public_mempool_pending_fifo.is_empty())
                {
                    if source == OpportunitySource::PublicMempool {
                        if let Some(t) = task_opt.take() {
                            self.enqueue_public_mempool_short_queue_locked(&mut inner, t);
                            queued_instead = true;
                        }
                    }
                    false
                } else if inner.best_effort_in_flight >= self.best_effort_max_in_flight {
                    false
                } else if let Some(t) = task_opt.as_ref() {
                    inner.best_effort_in_flight = inner.best_effort_in_flight.saturating_add(1);
                    inner.in_flight_total = inner.in_flight_total.saturating_add(1);
                    inner.best_effort_active.push(ActiveBestEffortEntry {
                        task_id: t.task_id,
                        cancel_token: Arc::clone(&t.cancel_token),
                        block_hash: t.block_snapshot.block_hash,
                        graph_generation: t.block_snapshot.graph_generation,
                        execution_epoch: t.block_snapshot.execution_epoch,
                    });
                    true
                } else {
                    false
                }
            };

            if !admitted {
                drop(permit);
                drop(lease);
                if !queued_instead {
                    if let Some(t) = task_opt {
                        t.cancel_token.store(true, Ordering::Release);
                    }
                    self.record_best_effort_drop(source);
                }
                return None;
            }

            let Some(task) = task_opt else {
                drop(permit);
                drop(lease);
                return None;
            };
            self.record_best_effort_admitted(source);
            let task_id = task.task_id;
            // Single-admission hold (`C12.2A`): keep `AdmissionLease` (+ bridge permit) HELD in
            // `CoordJob` for the ENTIRE task lifetime; `evaluator.rs` honors
            // `ctx.admission_pre_verified == true` and skips acquiring a redundant second permit!
            Some(CoordJob {
                kind: CoordJobKind::BestEffort { task_id, source },
                task,
                admission: HeldTaskAdmission {
                    lease: Some(lease),
                    deferred_tier1_req: None,
                    legacy_hot_permit: Some(permit),
                    tier_yield_count: 0,
                    is_chained_lease: false,
                },
            })
        } else {
            // `SerialDrain`: runs through the EXACT SAME unified admission, stats, and execution
            // path without cross-contaminating process-global scheduler slots across unrelated
            // parallel tests or shedding deterministic parity tasks.
            let admitted = {
                let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                if inner.shutting_down || self.fatal_flag.load(Ordering::Acquire) {
                    false
                } else {
                    inner.best_effort_in_flight = inner.best_effort_in_flight.saturating_add(1);
                    inner.in_flight_total = inner.in_flight_total.saturating_add(1);
                    inner.best_effort_active.push(ActiveBestEffortEntry {
                        task_id: task.task_id,
                        cancel_token: Arc::clone(&task.cancel_token),
                        block_hash: task.block_snapshot.block_hash,
                        graph_generation: task.block_snapshot.graph_generation,
                        execution_epoch: task.block_snapshot.execution_epoch,
                    });
                    true
                }
            };
            if !admitted {
                task.cancel_token.store(true, Ordering::Release);
                return None;
            }
            self.record_best_effort_admitted(source);
            let task_id = task.task_id;
            Some(CoordJob {
                kind: CoordJobKind::BestEffort { task_id, source },
                task,
                admission: HeldTaskAdmission::default(),
            })
        }
    }

    fn abort_unlaunched_coord_job(&self, job: CoordJob) {
        job.task.cancel_token.store(true, Ordering::Release);
        drop(job.admission);
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        match job.kind {
            CoordJobKind::Slot {
                key,
                is_state_stream,
                is_independent_tier1,
                ..
            } => {
                if let Some(slot) = inner.slots.get_mut(&key) {
                    slot.clear_active();
                }
                inner.in_flight_total = inner.in_flight_total.saturating_sub(1);
                if is_state_stream {
                    inner.state_stream_in_flight = inner.state_stream_in_flight.saturating_sub(1);
                    self.tier1_active_atomic.fetch_sub(1, Ordering::AcqRel);
                }
                if is_independent_tier1 {
                    inner.independent_in_flight = inner.independent_in_flight.saturating_sub(1);
                    self.tier1_active_atomic.fetch_sub(1, Ordering::AcqRel);
                }
            }
            CoordJobKind::BestEffort { task_id, .. } => {
                inner
                    .best_effort_active
                    .retain(|entry| entry.task_id != task_id);
                inner.best_effort_in_flight = inner.best_effort_in_flight.saturating_sub(1);
                inner.in_flight_total = inner.in_flight_total.saturating_sub(1);
            }
        }
        if inner.in_flight_total == 0 {
            self.drained_cv.notify_all();
            self.drained_notify.notify_waiters();
        }
    }

    /// Single unified task execution & completion chain shared 1:1 by BOTH
    /// [`DispatchExecutionMode::SerialDrain`] and [`DispatchExecutionMode::ConcurrentLive`]!
    fn execute_admitted_job_chain<F>(
        self: &Arc<Self>,
        initial_job: CoordJob,
        evaluator: &dyn OpportunityEvaluator,
        mut on_followup: F,
    ) where
        F: FnMut(CoordJob),
    {
        let mut cur_job = initial_job;
        loop {
            match cur_job.kind {
                CoordJobKind::Slot {
                    key,
                    is_state_stream,
                    is_independent_tier1,
                    is_block_scan,
                } => {
                    let task = cur_job.task;
                    let mut admission = cur_job.admission;
                    let mut panic_guard = SlotPanicGuard {
                        shared: Arc::clone(self),
                        key: key.clone(),
                        is_state_stream,
                        is_independent_tier1,
                        armed: true,
                    };

                    // Fulfill any deferred Tier 1 `AdmissionLease` on this dedicated `mev-coord-*`
                    // OS thread in strict Stage Finish-First + configured `stream_weight` order!
                    if let Some(deferred_req) = admission.deferred_tier1_req.take() {
                        match self.scheduler.acquire_lease(deferred_req) {
                            Ok(lease) => {
                                admission.lease = Some(lease);
                                admission.is_chained_lease = false;
                            }
                            Err(ComputePoolError::Cancelled) => {
                                task.cancel_token.store(true, Ordering::Release);
                            }
                            Err(_) => {}
                        }
                    }

                    let admission_wait_us = admission.admission_wait_us();
                    let tier_yield_count = admission.tier_yield_count;
                    let eval_res = evaluate_opportunity_task_inner(
                        self.runtime.entry_mode,
                        self.runtime.clock.as_ref(),
                        self.runtime.r2_overlay.as_ref(),
                        self.runtime.wave_sink.as_ref(),
                        self.runtime.telemetry.as_ref(),
                        &task,
                        evaluator,
                        true,
                        admission_wait_us,
                        tier_yield_count,
                    );

                    let completed_bn = task.block_snapshot.block_number;
                    let completed_bh = task.block_snapshot.block_hash;

                    let (
                        next_same_slot,
                        next_independent_batch,
                        next_deferred_block_scan,
                        next_mempool_batch,
                    ) = {
                        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                        match eval_res {
                            Ok(outcome) => {
                                if matches!(
                                    outcome.reason.as_deref(),
                                    Some("target_block_in_past" | "stale_committed_bundle")
                                ) {
                                    inner.stats.stale_orderflow_events_skipped += 1;
                                } else {
                                    inner.stats.opportunity_tasks_dispatched += 1;
                                    *inner
                                        .stats
                                        .dispatched_by_source
                                        .entry(task.source)
                                        .or_insert(0) += 1;
                                }
                            }
                            Err(err) => {
                                if inner.stats.first_fatal_error.is_none() {
                                    inner.stats.first_fatal_error = Some(err);
                                }
                                self.fatal_flag.store(true, Ordering::Release);
                                self.fatal_notify.notify_waiters();
                            }
                        }

                        let mut same_slot_next: Option<OpportunityTask> = None;
                        let mut independent_next: Vec<(DispatchSlotKey, OpportunityTask)> =
                            Vec::new();
                        let mut deferred_block_scan: Option<(DispatchSlotKey, OpportunityTask)> =
                            None;

                        if inner.shutting_down || self.fatal_flag.load(Ordering::Acquire) {
                            if let Some(slot) = inner.slots.get_mut(&key) {
                                if let Some(pending) = slot.latest_pending.take() {
                                    pending.task.cancel_token.store(true, Ordering::Release);
                                }
                                while let Some(pending) = slot.pending_fifo.pop_front() {
                                    pending.task.cancel_token.store(true, Ordering::Release);
                                }
                                slot.clear_active();
                            }
                            inner.in_flight_total = inner.in_flight_total.saturating_sub(1);
                            if is_state_stream {
                                inner.state_stream_in_flight =
                                    inner.state_stream_in_flight.saturating_sub(1);
                                self.tier1_active_atomic.fetch_sub(1, Ordering::AcqRel);
                            }
                            if is_independent_tier1 {
                                inner.independent_in_flight =
                                    inner.independent_in_flight.saturating_sub(1);
                                self.tier1_active_atomic.fetch_sub(1, Ordering::AcqRel);
                            }
                        } else if is_independent_tier1 {
                            // Release this Tier 1 independent slot first, mark 1-yield progress if
                            // BlockScan was waiting on this block, then round-robin schedule ready
                            // Tier 1 victims and wake deferred BlockScan if eligible!
                            if let Some(slot) = inner.slots.get_mut(&key) {
                                slot.clear_active();
                            }
                            inner.independent_in_flight =
                                inner.independent_in_flight.saturating_sub(1);
                            inner.in_flight_total = inner.in_flight_total.saturating_sub(1);
                            self.tier1_active_atomic.fetch_sub(1, Ordering::AcqRel);
                            Self::mark_block_scan_yielded_if_deferred_locked(
                                &mut inner,
                                completed_bn,
                                completed_bh,
                            );
                            independent_next = self.pop_ready_independent_tasks_locked(&mut inner);
                            deferred_block_scan = self.pop_deferred_block_scan_locked(&mut inner);
                        } else {
                            if is_state_stream {
                                Self::mark_block_scan_yielded_if_deferred_locked(
                                    &mut inner,
                                    completed_bn,
                                    completed_bh,
                                );
                            }
                            let can_chain_same_slot = !is_block_scan
                                || inner.higher_than_block_scan_in_flight() == 0
                                || inner
                                    .slots
                                    .get(&key)
                                    .and_then(|s| s.latest_pending.as_ref())
                                    .is_some_and(|p| {
                                        inner.block_scan_yielded_block
                                            == Some((p.block_number, p.block_hash))
                                    });
                            if can_chain_same_slot {
                                let chain_now_ms = self.runtime.clock.now_unix_ms();
                                same_slot_next = inner.slots.get_mut(&key).and_then(|slot| {
                                    slot.latest_pending.take().and_then(|pending| {
                                        if pending.task.cancel_token.load(Ordering::Acquire) {
                                            None
                                        } else {
                                            slot.active_cancel =
                                                Some(Arc::clone(&pending.task.cancel_token));
                                            slot.active_block_hash = Some(pending.block_hash);
                                            slot.active_graph_generation =
                                                Some(pending.graph_generation);
                                            slot.active_execution_epoch =
                                                Some(pending.execution_epoch);
                                            if is_state_stream {
                                                slot.active_target_block =
                                                    pending.task.target_block;
                                                slot.active_started_at = Some(Instant::now());
                                                slot.active_started_clock_ms = Some(chain_now_ms);
                                                slot.active_frame_deadline_ms = Some(
                                                    self.compute_state_stream_frame_deadline_ms(
                                                        &pending.task,
                                                        chain_now_ms,
                                                    ),
                                                );
                                            }
                                            Some(pending.task)
                                        }
                                    })
                                });
                            }
                            if same_slot_next.is_none() {
                                if let Some(slot) = inner.slots.get_mut(&key) {
                                    slot.clear_active();
                                }
                                inner.in_flight_total = inner.in_flight_total.saturating_sub(1);
                                if is_state_stream {
                                    inner.state_stream_in_flight =
                                        inner.state_stream_in_flight.saturating_sub(1);
                                    self.tier1_active_atomic.fetch_sub(1, Ordering::AcqRel);
                                    // Wake deferred independent Tier 1 FIFO victims immediately now
                                    // that `state_stream_in_flight` decremented (`C10` / `C12.2A`).
                                    independent_next =
                                        self.pop_ready_independent_tasks_locked(&mut inner);
                                }
                            }
                            if is_state_stream {
                                // `P0-02` + `C12.2A`: Wake deferred `BlockScan` immediately upon
                                // the FIRST higher-tier completion on this block — EVEN IF another
                                // stream keeps Tier 1 active (bounded 1-yield anti-starvation)!
                                deferred_block_scan =
                                    self.pop_deferred_block_scan_locked(&mut inner);
                            }
                        }

                        // Release `AdmissionLease` & bridge `HighPriority` permit BEFORE popping
                        // queued `PublicMempool` short-queue tasks or notifying drain waiters when
                        // this slot has no immediately-chained frame.
                        if same_slot_next.is_none() {
                            admission = HeldTaskAdmission::default();
                        }

                        let mempool_next = if same_slot_next.is_none()
                            && independent_next.is_empty()
                            && inner.tier1_in_flight() == 0
                        {
                            self.pop_ready_public_mempool_locked(&mut inner)
                        } else {
                            Vec::new()
                        };

                        if inner.in_flight_total == 0 {
                            self.drained_cv.notify_all();
                            self.drained_notify.notify_waiters();
                        }
                        (
                            same_slot_next,
                            independent_next,
                            deferred_block_scan,
                            mempool_next,
                        )
                    };

                    panic_guard.armed = false;

                    for (ind_key, ind_task) in next_independent_batch {
                        on_followup(self.build_slot_coord_job(ind_key, ind_task, 0));
                    }
                    if let Some((bs_key, bs_task)) = next_deferred_block_scan {
                        on_followup(self.build_slot_coord_job(bs_key, bs_task, 1));
                    }
                    for mp_job in next_mempool_batch {
                        on_followup(mp_job);
                    }
                    if let Some(next_task) = next_same_slot {
                        // Reuse this coordinator loop & active `AdmissionLease` directly with
                        // zero thread spawn and zero `HOT_IN_FLIGHT` flicker!
                        let next_admission = if is_state_stream {
                            if admission.lease.is_some() || admission.legacy_hot_permit.is_some() {
                                admission.is_chained_lease = true;
                                admission.tier_yield_count = 0;
                                if admission.lease.is_none()
                                    && self.mode == DispatchExecutionMode::ConcurrentLive
                                {
                                    let req = self.build_scheduler_request(&next_task);
                                    match self.scheduler.try_acquire_lease(req.clone()) {
                                        Ok(lease) => {
                                            admission.lease = Some(lease);
                                            admission.is_chained_lease = false;
                                        }
                                        Err(ComputePoolError::RejectedByTier(_)) => {
                                            admission.deferred_tier1_req = Some(req);
                                        }
                                        Err(_) => {}
                                    }
                                }
                                admission
                            } else {
                                self.acquire_slot_admission(&next_task, true, false, 0)
                            }
                        } else {
                            self.acquire_slot_admission(&next_task, false, is_block_scan, 0)
                        };
                        cur_job = CoordJob {
                            kind: CoordJobKind::Slot {
                                key,
                                is_state_stream,
                                is_independent_tier1,
                                is_block_scan,
                            },
                            task: next_task,
                            admission: next_admission,
                        };
                        continue;
                    }
                    break;
                }
                CoordJobKind::BestEffort { task_id, source } => {
                    let task = cur_job.task;
                    let admission = cur_job.admission;
                    let mut panic_guard = BestEffortPanicGuard {
                        shared: Arc::clone(self),
                        task_id,
                        armed: true,
                    };

                    // Re-check Tier 1 activity right before evaluation in case a Tier 1 frame
                    // arrived between admission and worker wakeup (R-29 cooperative preemption).
                    let mut requeue_mempool_task: Option<OpportunityTask> = None;
                    let completed_bn = task.block_snapshot.block_number;
                    let completed_bh = task.block_snapshot.block_hash;
                    let eval_res = if self.tier1_active_atomic.load(Ordering::Acquire) > 0 {
                        if source == OpportunitySource::PublicMempool {
                            requeue_mempool_task = Some(task);
                        } else {
                            task.cancel_token.store(true, Ordering::Release);
                            self.record_best_effort_drop(source);
                        }
                        None
                    } else {
                        Some(evaluate_opportunity_task_inner(
                            self.runtime.entry_mode,
                            self.runtime.clock.as_ref(),
                            self.runtime.r2_overlay.as_ref(),
                            self.runtime.wave_sink.as_ref(),
                            self.runtime.telemetry.as_ref(),
                            &task,
                            evaluator,
                            true,
                            admission.admission_wait_us(),
                            admission.tier_yield_count,
                        ))
                    };

                    let (next_deferred_block_scan, next_mempool_batch) = {
                        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                        let ran_to_completion = eval_res.is_some();
                        if let Some(res) = eval_res {
                            match res {
                                Ok(outcome) => {
                                    if matches!(
                                        outcome.reason.as_deref(),
                                        Some("target_block_in_past" | "stale_committed_bundle")
                                    ) {
                                        inner.stats.stale_orderflow_events_skipped += 1;
                                    } else {
                                        inner.stats.opportunity_tasks_dispatched += 1;
                                        *inner
                                            .stats
                                            .dispatched_by_source
                                            .entry(source)
                                            .or_insert(0) += 1;
                                    }
                                }
                                Err(err) => {
                                    if inner.stats.first_fatal_error.is_none() {
                                        inner.stats.first_fatal_error = Some(err);
                                    }
                                    self.fatal_flag.store(true, Ordering::Release);
                                    self.fatal_notify.notify_waiters();
                                }
                            }
                        }
                        inner
                            .best_effort_active
                            .retain(|entry| entry.task_id != task_id);
                        inner.best_effort_in_flight = inner.best_effort_in_flight.saturating_sub(1);
                        inner.in_flight_total = inner.in_flight_total.saturating_sub(1);

                        if let Some(req_task) = requeue_mempool_task {
                            self.enqueue_public_mempool_short_queue_locked(&mut inner, req_task);
                        }

                        // Tier 3 `BlockScan` ranks strictly AFTER Tier 2 (`PublicMempool` &
                        // `Claim`): stamp bounded 1-yield progress when Tier 2 ran and immediately
                        // wake any deferred `BlockScan`!
                        if ran_to_completion {
                            Self::mark_block_scan_yielded_if_deferred_locked(
                                &mut inner,
                                completed_bn,
                                completed_bh,
                            );
                        }
                        let deferred_bs = self.pop_deferred_block_scan_locked(&mut inner);

                        // Drop the single held `AdmissionLease` (+ bridge permit) BEFORE popping
                        // next queued `PublicMempool` tasks or notifying drain waiters!
                        drop(admission);

                        let mempool_next = self.pop_ready_public_mempool_locked(&mut inner);

                        if inner.in_flight_total == 0 {
                            self.drained_cv.notify_all();
                            self.drained_notify.notify_waiters();
                        }
                        (deferred_bs, mempool_next)
                    };
                    panic_guard.armed = false;

                    if let Some((bs_key, bs_task)) = next_deferred_block_scan {
                        on_followup(self.build_slot_coord_job(bs_key, bs_task, 1));
                    }
                    for mp_job in next_mempool_batch {
                        on_followup(mp_job);
                    }
                    break;
                }
            }
        }
    }

    /// Cancels every active and pending task from older execution epochs (`< new_execution_epoch`)
    /// so old-block frames (including Tier 3 `BlockScan` and Tier 2 `PublicMempool` / `Claim`)
    /// abort in `< 1 ms` on `NewHead` / `Reorg` (`R-10`/`R-21`).
    fn cancel_old_epoch_tasks(&self, new_execution_epoch: u64) {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        for slot in inner.slots.values_mut() {
            if slot
                .active_execution_epoch
                .is_some_and(|ep| ep < new_execution_epoch)
            {
                if let Some(ref cancel) = slot.active_cancel {
                    cancel.store(true, Ordering::Release);
                }
            }
            if slot
                .latest_pending
                .as_ref()
                .is_some_and(|p| p.execution_epoch < new_execution_epoch)
            {
                if let Some(stale) = slot.latest_pending.take() {
                    stale.task.cancel_token.store(true, Ordering::Release);
                }
            }
            let mut retained = VecDeque::with_capacity(slot.pending_fifo.len());
            while let Some(pending) = slot.pending_fifo.pop_front() {
                if pending.execution_epoch < new_execution_epoch {
                    pending.task.cancel_token.store(true, Ordering::Release);
                } else {
                    retained.push_back(pending);
                }
            }
            slot.pending_fifo = retained;
        }
        for entry in &inner.best_effort_active {
            if entry.execution_epoch < new_execution_epoch {
                entry.cancel_token.store(true, Ordering::Release);
            }
        }
        let mut retained_mp = VecDeque::with_capacity(inner.public_mempool_pending_fifo.len());
        while let Some(pending) = inner.public_mempool_pending_fifo.pop_front() {
            if pending.execution_epoch < new_execution_epoch {
                pending.task.cancel_token.store(true, Ordering::Release);
            } else {
                retained_mp.push_back(pending);
            }
        }
        inner.public_mempool_pending_fifo = retained_mp;
    }

    /// Cancels every active and pending task whose `(block_hash, graph_generation, execution_epoch)`
    /// no longer matches the committed snapshot (covers `PricingReady` authority refreshes as well).
    fn cancel_stale_bundle_tasks(
        &self,
        current_block_hash: B256,
        current_graph_generation: u64,
        current_execution_epoch: u64,
    ) {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        for slot in inner.slots.values_mut() {
            let active_stale = slot.active_block_hash != Some(current_block_hash)
                || slot.active_graph_generation != Some(current_graph_generation)
                || slot.active_execution_epoch != Some(current_execution_epoch);
            if active_stale {
                if let Some(ref cancel) = slot.active_cancel {
                    cancel.store(true, Ordering::Release);
                }
            }
            if slot.latest_pending.as_ref().is_some_and(|p| {
                p.block_hash != current_block_hash
                    || p.graph_generation != current_graph_generation
                    || p.execution_epoch != current_execution_epoch
            }) {
                if let Some(stale) = slot.latest_pending.take() {
                    stale.task.cancel_token.store(true, Ordering::Release);
                }
            }
            let mut retained = VecDeque::with_capacity(slot.pending_fifo.len());
            while let Some(pending) = slot.pending_fifo.pop_front() {
                if pending.block_hash != current_block_hash
                    || pending.graph_generation != current_graph_generation
                    || pending.execution_epoch != current_execution_epoch
                {
                    pending.task.cancel_token.store(true, Ordering::Release);
                } else {
                    retained.push_back(pending);
                }
            }
            slot.pending_fifo = retained;
        }
        for entry in &inner.best_effort_active {
            if entry.block_hash != current_block_hash
                || entry.graph_generation != current_graph_generation
                || entry.execution_epoch != current_execution_epoch
            {
                entry.cancel_token.store(true, Ordering::Release);
            }
        }
        let mut retained_mp = VecDeque::with_capacity(inner.public_mempool_pending_fifo.len());
        while let Some(pending) = inner.public_mempool_pending_fifo.pop_front() {
            if pending.block_hash != current_block_hash
                || pending.graph_generation != current_graph_generation
                || pending.execution_epoch != current_execution_epoch
            {
                pending.task.cancel_token.store(true, Ordering::Release);
            } else {
                retained_mp.push_back(pending);
            }
        }
        inner.public_mempool_pending_fifo = retained_mp;
    }

    fn cancel_all_pending_and_active(&self) {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.shutting_down = true;
        for slot in inner.slots.values_mut() {
            if let Some(ref cancel) = slot.active_cancel {
                cancel.store(true, Ordering::Release);
            }
            if let Some(pending) = slot.latest_pending.take() {
                pending.task.cancel_token.store(true, Ordering::Release);
            }
            while let Some(pending) = slot.pending_fifo.pop_front() {
                pending.task.cancel_token.store(true, Ordering::Release);
            }
        }
        for entry in &inner.best_effort_active {
            entry.cancel_token.store(true, Ordering::Release);
        }
        while let Some(pending) = inner.public_mempool_pending_fifo.pop_front() {
            pending.task.cancel_token.store(true, Ordering::Release);
        }
    }

    async fn drain_all_on_eof(&self) {
        loop {
            let notified = self.drained_notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            {
                let inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                if inner.in_flight_total == 0 {
                    return;
                }
            }
            notified.await;
        }
    }

    fn cancel_all_and_drain_blocking(&self, timeout: Duration) -> usize {
        self.cancel_all_pending_and_active();
        run_blocking_off_tokio_io(|| {
            let deadline = Instant::now() + timeout;
            let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            while inner.in_flight_total > 0 {
                let now = Instant::now();
                if now >= deadline {
                    return inner.in_flight_total;
                }
                let remaining = deadline.saturating_duration_since(now);
                let (next_inner, wait_res) = self
                    .drained_cv
                    .wait_timeout(inner, remaining)
                    .unwrap_or_else(|e| e.into_inner());
                inner = next_inner;
                if wait_res.timed_out() && inner.in_flight_total > 0 {
                    return inner.in_flight_total;
                }
            }
            0
        })
    }

    fn take_stats(&self) -> AsyncDispatchStats {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        std::mem::take(&mut inner.stats)
    }
}

/// Persistent per-slot `mev-coord-*` coordinator OS thread pool powering
/// [`DispatchExecutionMode::ConcurrentLive`] (`C11` LIFO Stack-Pinning Elimination).
struct ConcurrentCoordWorkers {
    core: Arc<UnifiedDispatchCore>,
    evaluator: Arc<dyn OpportunityEvaluator>,
    coord_workers: Mutex<CoordWorkersState>,
}

impl ConcurrentCoordWorkers {
    fn new(core: Arc<UnifiedDispatchCore>, evaluator: Arc<dyn OpportunityEvaluator>) -> Arc<Self> {
        Arc::new(Self {
            core,
            evaluator,
            coord_workers: Mutex::new(CoordWorkersState::new()),
        })
    }

    fn run_coord_worker_loop(
        weak_workers: Weak<Self>,
        inbox: Arc<(Mutex<CoordWorkerInbox>, Condvar)>,
    ) {
        loop {
            let job = {
                let (lock, cv) = &*inbox;
                let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
                loop {
                    if let Some(j) = guard.queue.pop_front() {
                        break Some(j);
                    }
                    if guard.shutdown {
                        break None;
                    }
                    guard = cv.wait(guard).unwrap_or_else(|e| e.into_inner());
                }
            };
            let Some(job) = job else {
                break;
            };
            let Some(workers) = weak_workers.upgrade() else {
                job.task.cancel_token.store(true, Ordering::Release);
                drop(job.admission);
                break;
            };
            workers
                .core
                .execute_admitted_job_chain(job, workers.evaluator.as_ref(), |followup| {
                    workers.submit_coord_job(followup);
                });
            // Release strong `Arc<Self>` before parking so dropping the last external `Arc`
            // triggers `Drop` cleanly without reference cycles.
            drop(workers);
        }
    }

    fn submit_coord_job(self: &Arc<Self>, job: CoordJob) {
        match &job.kind {
            CoordJobKind::Slot { key, .. } => {
                let key_clone = key.clone();
                self.submit_slot_coord_job(key_clone, job);
            }
            CoordJobKind::BestEffort { .. } => {
                self.submit_best_effort_coord_job(job);
            }
        }
    }

    fn submit_slot_coord_job(self: &Arc<Self>, key: DispatchSlotKey, job: CoordJob) {
        let inbox_opt = {
            let mut workers = self
                .coord_workers
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if workers.shut_down {
                None
            } else {
                let need_spawn = workers
                    .slot_workers
                    .get(&key)
                    .is_none_or(|w| w.join_handle.as_ref().is_none_or(|h| h.is_finished()));
                if need_spawn {
                    if let Some(mut old) = workers.slot_workers.remove(&key) {
                        if let Some(h) = old.join_handle.take() {
                            if h.thread().id() != std::thread::current().id() {
                                let _ = h.join();
                            }
                        }
                    }
                    let inbox = Arc::new((Mutex::new(CoordWorkerInbox::default()), Condvar::new()));
                    let inbox_for_thread = Arc::clone(&inbox);
                    let weak_self = Arc::downgrade(self);
                    let thread_name = slot_coord_thread_name(&key);
                    match std::thread::Builder::new()
                        .name(thread_name)
                        .spawn(move || Self::run_coord_worker_loop(weak_self, inbox_for_thread))
                    {
                        Ok(join_handle) => {
                            workers.slot_workers.insert(
                                key.clone(),
                                CoordWorker {
                                    inbox: Arc::clone(&inbox),
                                    join_handle: Some(join_handle),
                                },
                            );
                            Some(inbox)
                        }
                        Err(_) => None,
                    }
                } else {
                    workers
                        .slot_workers
                        .get(&key)
                        .map(|w| Arc::clone(&w.inbox))
                }
            }
        };

        if let Some(inbox) = inbox_opt {
            let (lock, cv) = &*inbox;
            let mut g = lock.lock().unwrap_or_else(|e| e.into_inner());
            if g.shutdown {
                drop(g);
                self.core.abort_unlaunched_coord_job(job);
            } else {
                g.queue.push_back(job);
                cv.notify_one();
            }
        } else {
            self.core.abort_unlaunched_coord_job(job);
        }
    }

    fn submit_best_effort_coord_job(self: &Arc<Self>, job: CoordJob) {
        let inbox_opt = {
            let mut workers = self
                .coord_workers
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if workers.shut_down {
                None
            } else {
                workers.best_effort_handles.retain(|h| !h.is_finished());
                while workers.best_effort_handles.len() < self.core.best_effort_max_in_flight {
                    let idx = workers.best_effort_handles.len();
                    let inbox_for_thread = Arc::clone(&workers.best_effort_inbox);
                    let weak_self = Arc::downgrade(self);
                    let thread_name = format!("mev-coord-be-{idx}");
                    match std::thread::Builder::new()
                        .name(thread_name)
                        .spawn(move || Self::run_coord_worker_loop(weak_self, inbox_for_thread))
                    {
                        Ok(h) => workers.best_effort_handles.push(h),
                        Err(_) => break,
                    }
                }
                if workers.best_effort_handles.is_empty() {
                    None
                } else {
                    Some(Arc::clone(&workers.best_effort_inbox))
                }
            }
        };

        if let Some(inbox) = inbox_opt {
            let (lock, cv) = &*inbox;
            let mut g = lock.lock().unwrap_or_else(|e| e.into_inner());
            if g.shutdown {
                drop(g);
                self.core.abort_unlaunched_coord_job(job);
            } else {
                g.queue.push_back(job);
                cv.notify_one();
            }
        } else {
            self.core.abort_unlaunched_coord_job(job);
        }
    }

    fn shutdown_workers_blocking(&self) {
        let (inboxes, handles) = {
            let mut workers = self
                .coord_workers
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            workers.shut_down = true;
            let mut inboxes = Vec::with_capacity(workers.slot_workers.len() + 1);
            let mut handles = Vec::with_capacity(
                workers.slot_workers.len() + workers.best_effort_handles.len(),
            );
            for (_, mut w) in std::mem::take(&mut workers.slot_workers) {
                inboxes.push(w.inbox);
                if let Some(h) = w.join_handle.take() {
                    handles.push(h);
                }
            }
            inboxes.push(Arc::clone(&workers.best_effort_inbox));
            handles.extend(std::mem::take(&mut workers.best_effort_handles));
            (inboxes, handles)
        };

        for inbox in inboxes {
            let drained_jobs: Vec<CoordJob> = {
                let (lock, cv) = &*inbox;
                let mut g = lock.lock().unwrap_or_else(|e| e.into_inner());
                g.shutdown = true;
                let drained = g.queue.drain(..).collect();
                cv.notify_all();
                drained
            };
            for dropped in drained_jobs {
                self.core.abort_unlaunched_coord_job(dropped);
            }
        }

        if !handles.is_empty() {
            let cur_id = std::thread::current().id();
            run_blocking_off_tokio_io(|| {
                for handle in handles {
                    if handle.thread().id() != cur_id {
                        let _ = handle.join();
                    }
                }
            });
        }
    }
}

impl Drop for ConcurrentCoordWorkers {
    fn drop(&mut self) {
        self.shutdown_workers_blocking();
    }
}

enum EvalRunner<'a> {
    Serial(&'a dyn OpportunityEvaluator),
    Concurrent(Arc<ConcurrentCoordWorkers>),
}

/// Single unified evaluation dispatcher replacing the legacy dual-track inline/async split
/// (`C12.2A`).
///
/// Both [`DispatchExecutionMode::SerialDrain`] and [`DispatchExecutionMode::ConcurrentLive`]
/// flow through the EXACT SAME [`UnifiedDispatchCore`] admission, 5-tier classification,
/// cancellation, bundle validation, evaluation, accounting, and RAII cancel+drain shutdown path!
struct UnifiedEvalDispatcher<'a> {
    core: Arc<UnifiedDispatchCore>,
    runner: EvalRunner<'a>,
    shutdown_armed: AtomicBool,
}

impl<'a> UnifiedEvalDispatcher<'a> {
    fn new_serial(runtime: SharedEvalRuntime, evaluator: &'a dyn OpportunityEvaluator) -> Self {
        let profiles = evaluator.source_execution_profiles().unwrap_or_default();
        Self::new_serial_with_source_profiles(runtime, evaluator, profiles, false)
    }

    fn new_serial_with_source_profiles(
        runtime: SharedEvalRuntime,
        evaluator: &'a dyn OpportunityEvaluator,
        source_profiles: SourceExecutionProfileTable,
        disable_wall_deadlines: bool,
    ) -> Self {
        let core = UnifiedDispatchCore::new_with_source_profiles(
            DispatchExecutionMode::SerialDrain,
            runtime,
            source_profiles,
            disable_wall_deadlines,
        );
        Self {
            core,
            runner: EvalRunner::Serial(evaluator),
            shutdown_armed: AtomicBool::new(true),
        }
    }

    #[cfg(test)]
    fn new_concurrent<E: OpportunityEvaluator + ?Sized + 'static>(
        runtime: SharedEvalRuntime,
        evaluator: Arc<E>,
    ) -> Self {
        let profiles = evaluator.source_execution_profiles().unwrap_or_default();
        Self::new_concurrent_with_source_profiles(runtime, evaluator, profiles, false)
    }

    fn new_concurrent_with_source_profiles<E: OpportunityEvaluator + ?Sized + 'static>(
        runtime: SharedEvalRuntime,
        evaluator: Arc<E>,
        source_profiles: SourceExecutionProfileTable,
        disable_wall_deadlines: bool,
    ) -> Self {
        let dyn_eval: Arc<dyn OpportunityEvaluator> = Arc::new(ArcEvaluatorAdapter(evaluator));
        let core = UnifiedDispatchCore::new_with_source_profiles(
            DispatchExecutionMode::ConcurrentLive,
            runtime,
            source_profiles,
            disable_wall_deadlines,
        );
        let workers = ConcurrentCoordWorkers::new(Arc::clone(&core), dyn_eval);
        Self {
            core,
            runner: EvalRunner::Concurrent(workers),
            shutdown_armed: AtomicBool::new(true),
        }
    }

    #[cfg(test)]
    fn new_concurrent_with_independent_queue_limits<E: OpportunityEvaluator + ?Sized + 'static>(
        runtime: SharedEvalRuntime,
        evaluator: Arc<E>,
        independent_queue_cap: usize,
        independent_queue_deadline_ms: u64,
    ) -> Self {
        let dyn_eval: Arc<dyn OpportunityEvaluator> = Arc::new(ArcEvaluatorAdapter(evaluator));
        let core = UnifiedDispatchCore::new_with_limits(
            DispatchExecutionMode::ConcurrentLive,
            runtime,
            independent_queue_cap,
            independent_queue_deadline_ms,
            default_independent_max_in_flight(),
            default_independent_defer_state_stream_threshold(),
        );
        let workers = ConcurrentCoordWorkers::new(Arc::clone(&core), dyn_eval);
        Self {
            core,
            runner: EvalRunner::Concurrent(workers),
            shutdown_armed: AtomicBool::new(true),
        }
    }

    #[cfg(test)]
    fn new_concurrent_with_3tier_limits<E: OpportunityEvaluator + ?Sized + 'static>(
        runtime: SharedEvalRuntime,
        evaluator: Arc<E>,
        independent_queue_cap: usize,
        independent_queue_deadline_ms: u64,
        independent_max_in_flight: usize,
        independent_defer_state_stream_threshold: Option<usize>,
    ) -> Self {
        let dyn_eval: Arc<dyn OpportunityEvaluator> = Arc::new(ArcEvaluatorAdapter(evaluator));
        let core = UnifiedDispatchCore::new_with_limits(
            DispatchExecutionMode::ConcurrentLive,
            runtime,
            independent_queue_cap,
            independent_queue_deadline_ms,
            independent_max_in_flight,
            independent_defer_state_stream_threshold,
        );
        let workers = ConcurrentCoordWorkers::new(Arc::clone(&core), dyn_eval);
        Self {
            core,
            runner: EvalRunner::Concurrent(workers),
            shutdown_armed: AtomicBool::new(true),
        }
    }

    #[inline]
    fn mode(&self) -> DispatchExecutionMode {
        self.core.mode
    }

    #[inline]
    fn has_fatal_error(&self) -> bool {
        self.core.has_fatal_error()
    }

    async fn wait_fatal_error(&self) {
        self.core.wait_fatal_error().await;
    }

    fn observe_incoming_task(&self, task: &OpportunityTask) {
        match &self.runner {
            EvalRunner::Serial(evaluator) => evaluator.observe_incoming_task(task),
            EvalRunner::Concurrent(workers) => workers.evaluator.observe_incoming_task(task),
        }
    }

    fn observe_incoming_orderflow_event(&self, event: &OrderflowEvent) {
        match &self.runner {
            EvalRunner::Serial(evaluator) => evaluator.observe_incoming_orderflow_event(event),
            EvalRunner::Concurrent(workers) => {
                workers.evaluator.observe_incoming_orderflow_event(event)
            }
        }
    }

    /// Dispatches one task through the single unified [`UnifiedDispatchCore::admit_task`] gate:
    /// - Unconditionally invokes `observe_incoming_task` BEFORE any admission/queue/shed logic;
    /// - In `SerialDrain`: drains the admitted task (and any woken follow-ups) synchronously to
    ///   completion via `execute_admitted_job_chain` before returning;
    /// - In `ConcurrentLive`: hands the admitted `CoordJob` (with its single held permit) to the
    ///   persistent `mev-coord-*` coordinator worker pool non-blockingly.
    fn dispatch_task(&self, task: OpportunityTask) {
        self.observe_incoming_task(&task);
        let Some(job) = self.core.admit_task(task) else {
            return;
        };
        match &self.runner {
            EvalRunner::Serial(evaluator) => {
                run_blocking_off_tokio_io(|| {
                    let mut queue = VecDeque::new();
                    queue.push_back(job);
                    while let Some(next_job) = queue.pop_front() {
                        self.core
                            .execute_admitted_job_chain(next_job, *evaluator, |followup| {
                                queue.push_back(followup);
                            });
                    }
                });
            }
            EvalRunner::Concurrent(workers) => {
                workers.submit_coord_job(job);
            }
        }
    }

    fn cancel_old_epoch_tasks(&self, new_execution_epoch: u64) {
        self.core.cancel_old_epoch_tasks(new_execution_epoch);
    }

    fn cancel_stale_bundle_tasks(
        &self,
        current_block_hash: B256,
        current_graph_generation: u64,
        current_execution_epoch: u64,
    ) {
        self.core.cancel_stale_bundle_tasks(
            current_block_hash,
            current_graph_generation,
            current_execution_epoch,
        );
    }

    fn cancel_all_pending_and_active(&self) {
        self.core.cancel_all_pending_and_active();
    }

    async fn drain_all_on_eof(&self) {
        self.core.drain_all_on_eof().await;
    }

    fn shutdown(&self) {
        self.core.cancel_all_pending_and_active();
        if let EvalRunner::Concurrent(ref workers) = self.runner {
            workers.shutdown_workers_blocking();
        }
        self.shutdown_armed.store(false, Ordering::Release);
    }

    fn take_stats(&self) -> AsyncDispatchStats {
        self.core.take_stats()
    }

    #[cfg(test)]
    fn best_effort_metrics(&self) -> BestEffortTierMetricsSnapshot {
        self.core.best_effort_metrics()
    }

    #[cfg(test)]
    fn best_effort_dropped_r29(&self) -> u64 {
        self.core.best_effort_dropped_r29.load(Ordering::Acquire)
    }

    #[cfg(test)]
    fn independent_queue_overflow_dropped(&self) -> u64 {
        self.core
            .independent_queue_overflow_dropped
            .load(Ordering::Acquire)
    }
}

impl Drop for UnifiedEvalDispatcher<'_> {
    fn drop(&mut self) {
        if self.shutdown_armed.swap(false, Ordering::AcqRel) {
            let _ = self
                .core
                .cancel_all_and_drain_blocking(DEFAULT_ASYNC_DRAIN_TIMEOUT);
            if let EvalRunner::Concurrent(ref workers) = self.runner {
                workers.shutdown_workers_blocking();
            }
        }
    }
}

struct SlotPanicGuard {
    shared: Arc<UnifiedDispatchCore>,
    key: DispatchSlotKey,
    is_state_stream: bool,
    is_independent_tier1: bool,
    armed: bool,
}

impl Drop for SlotPanicGuard {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        let mut inner = self.shared.inner.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(slot) = inner.slots.get_mut(&self.key) {
            if let Some(pending) = slot.latest_pending.take() {
                pending.task.cancel_token.store(true, Ordering::Release);
            }
            while let Some(pending) = slot.pending_fifo.pop_front() {
                pending.task.cancel_token.store(true, Ordering::Release);
            }
            slot.clear_active();
        }
        inner.in_flight_total = inner.in_flight_total.saturating_sub(1);
        if self.is_state_stream {
            inner.state_stream_in_flight = inner.state_stream_in_flight.saturating_sub(1);
            self.shared
                .tier1_active_atomic
                .fetch_sub(1, Ordering::AcqRel);
        }
        if self.is_independent_tier1 {
            inner.independent_in_flight = inner.independent_in_flight.saturating_sub(1);
            self.shared
                .tier1_active_atomic
                .fetch_sub(1, Ordering::AcqRel);
        }
        if inner.stats.first_fatal_error.is_none() {
            inner.stats.first_fatal_error = Some("evaluator_panicked_on_hot_pool".to_string());
        }
        self.shared.fatal_flag.store(true, Ordering::Release);
        self.shared.fatal_notify.notify_waiters();
        if inner.in_flight_total == 0 {
            self.shared.drained_cv.notify_all();
            self.shared.drained_notify.notify_waiters();
        }
    }
}

struct BestEffortPanicGuard {
    shared: Arc<UnifiedDispatchCore>,
    task_id: u64,
    armed: bool,
}

impl Drop for BestEffortPanicGuard {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        let mut inner = self.shared.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner
            .best_effort_active
            .retain(|entry| entry.task_id != self.task_id);
        inner.best_effort_in_flight = inner.best_effort_in_flight.saturating_sub(1);
        inner.in_flight_total = inner.in_flight_total.saturating_sub(1);
        if inner.stats.first_fatal_error.is_none() {
            inner.stats.first_fatal_error = Some("evaluator_panicked_on_hot_pool".to_string());
        }
        self.shared.fatal_flag.store(true, Ordering::Release);
        self.shared.fatal_notify.notify_waiters();
        if inner.in_flight_total == 0 {
            self.shared.drained_cv.notify_all();
            self.shared.drained_notify.notify_waiters();
        }
    }
}

struct PendingCutoverHead {
    header: BlockHeaderSummary,
    execution_epoch: u64,
    is_reorg: bool,
    replaced_hash: Option<B256>,
    force_refresh_keys: ForceRefreshSnapshot,
    started_at_ms: u64,
    started_mono: Instant,
    dispatch_latency_ms: f64,
}

struct CutoverJobCompletion {
    pricer: Box<dyn BlockHeadPricer>,
    header: BlockHeaderSummary,
    execution_epoch: u64,
    is_reorg: bool,
    started_at_ms: u64,
    started_mono: Instant,
    dispatch_latency_ms: f64,
    segments: CutoverSegmentTimings,
    result: Result<(HeadPricingResult, Option<Arc<UnifiedEnumTable>>), String>,
}

/// Executes ONE single-flight block cutover (`price_block` + prebuilt `UnifiedEnumTable`) shared
/// identically by both [`DispatchExecutionMode::SerialDrain`] and
/// [`DispatchExecutionMode::ConcurrentLive`] (`C12.2A`).
fn execute_cutover_work(
    mut pricer: Box<dyn BlockHeadPricer>,
    prev_snapshot: Arc<BlockSnapshot>,
    req: PendingCutoverHead,
    clock: &dyn RuntimeClock,
    r2_overlay: &R2OverlayCoordinator,
) -> CutoverJobCompletion {
    let price_t0 = Instant::now();
    let priced_res = pricer.price_block(
        &HeadPricingRequest {
            prev_snapshot: &prev_snapshot,
            header: &req.header,
            execution_epoch: req.execution_epoch,
            is_reorg: req.is_reorg,
            replaced_hash: req.replaced_hash,
            force_refresh_keys: &req.force_refresh_keys,
        },
        clock,
    );
    let price_wall_us = u64::try_from(price_t0.elapsed().as_micros()).unwrap_or(u64::MAX);
    let mut segments = pricer
        .last_cutover_segment_timings()
        .unwrap_or_else(|| CutoverSegmentTimings {
            block_number: req.header.number,
            l0_price_us: price_wall_us,
            ..CutoverSegmentTimings::default()
        });
    segments.block_number = req.header.number;
    let result = priced_res.map(|priced| {
        let enum_t0 = Instant::now();
        let prebuilt_table = if !priced.next_snapshot.quote_overlay.quotes.is_empty()
            && r2_overlay.current_execution_epoch() == req.execution_epoch
        {
            let snap_ref = Arc::clone(&priced.next_snapshot);
            let pricer_ref = &mut pricer;
            let build_table = move || {
                if let Some(res) =
                    pricer_ref.prepare_snapshot_enum_table(snap_ref.as_ref(), true)
                {
                    return res.ok();
                }
                // C12.3C-2 `P5` default fallback when a pricer does not override
                // `prepare_snapshot_enum_table`: incrementally reuse the last committed
                // `r2_overlay` table when static topology pointer matches, falling back safely
                // to full `UnifiedEnumTable::from_block_snapshot`.
                if let Some(prev_tbl) = r2_overlay.current_prebuilt_enum_table() {
                    let same_topology = prev_tbl
                        .static_topology()
                        .is_some_and(|t| Arc::ptr_eq(t, &snap_ref.static_topology));
                    if same_topology {
                        if let Ok(rebuilt) = UnifiedEnumTable::rebuild_next_block_from_prev(
                            prev_tbl.as_ref(),
                            snap_ref.as_ref(),
                            true,
                        ) {
                            return Some(Arc::new(rebuilt));
                        }
                    }
                }
                UnifiedEnumTable::from_block_snapshot(
                    snap_ref.as_ref(),
                    crate::ready::WETH_ADDRESS,
                    true,
                )
                .ok()
                .map(Arc::new)
            };
            // C12.2C: During cutover (`!is_context_committed()`), old-block frames were just
            // cancelled and all `mev-hot-*` cores are idle — dispatch flatly onto
            // `shared_flat_hot_pool()` (`CriticalCutover`, `Cutover`); otherwise dispatch onto
            // `shared_flat_bulk_pool()` (`BackgroundBulk`, `Cutover`), with ZERO Rayon pool spawn!
            let table_hint = if !r2_overlay.is_context_committed() {
                mev_revm::FlatExecHint::cutover()
            } else {
                mev_revm::FlatExecHint::bulk().with_stage(ComputeStage::Cutover)
            };
            mev_revm::with_flat_exec_hint(table_hint, build_table)
        } else {
            None
        };
        segments.enum_table_us =
            u64::try_from(enum_t0.elapsed().as_micros()).unwrap_or(u64::MAX);
        (priced, prebuilt_table)
    });
    CutoverJobCompletion {
        pricer,
        header: req.header,
        execution_epoch: req.execution_epoch,
        is_reorg: req.is_reorg,
        started_at_ms: req.started_at_ms,
        started_mono: req.started_mono,
        dispatch_latency_ms: req.dispatch_latency_ms,
        segments,
        result,
    }
}

/// Launches strictly ONE single-flight background block cutover job (`C10 P0-4`), taking ownership
/// of `Box<dyn BlockHeadPricer>` and returning it in [`CutoverJobCompletion`] so the Rust type
/// system guarantees two pricers can NEVER run concurrently.
fn spawn_single_flight_cutover(
    pricer: Box<dyn BlockHeadPricer>,
    prev_snapshot: Arc<BlockSnapshot>,
    req: PendingCutoverHead,
    clock: Arc<dyn RuntimeClock>,
    r2_overlay: Arc<R2OverlayCoordinator>,
    tx: tokio::sync::mpsc::UnboundedSender<CutoverJobCompletion>,
) {
    tokio::task::spawn_blocking(move || {
        let completion =
            execute_cutover_work(pricer, prev_snapshot, req, clock.as_ref(), r2_overlay.as_ref());
        let _ = tx.send(completion);
    });
}

struct EventLoopCounters {
    block_events_processed: u64,
    reorgs_processed: u64,
    snapshots_committed: u64,
    static_topology_ptr_reused_all: bool,
    stale_orderflow_events_skipped: u64,
    next_task_id: u64,
    pricer_slot: Option<Box<dyn BlockHeadPricer>>,
    cutover_in_flight: bool,
    pending_cutover_head: Option<PendingCutoverHead>,
    pending_future_by_target: BTreeMap<u64, VecDeque<OrderflowEvent>>,
    pending_untargeted_orderflow: VecDeque<OrderflowEvent>,
    pending_future_count: usize,
    loop_error: Option<String>,
}

impl SearcherCore {
    fn shared_eval_runtime(&self) -> SharedEvalRuntime {
        SharedEvalRuntime {
            entry_mode: self.entry_mode,
            clock: Arc::clone(&self.clock),
            r2_overlay: Arc::clone(&self.r2_overlay),
            wave_sink: Arc::clone(&self.wave_sink),
            telemetry: Arc::clone(&self.telemetry),
        }
    }

    /// Drives the concurrent Live-First `tokio::select!` event loop with the default
    /// [`NoopOpportunityEvaluator`] (preserving 100% compatibility with existing bootstrap callers).
    pub async fn run_until_complete(&mut self) -> Result<SearcherRunSummary, String> {
        self.run_until_complete_with_evaluator(&NoopOpportunityEvaluator)
            .await
    }

    /// Drives the concurrent Live-First `tokio::select!` event loop with a shared `'static`
    /// evaluator, enabling [`DispatchExecutionMode::ConcurrentLive`] automatically in
    /// `EntryMode::Live` while keeping `EntryMode::Replay` (`Sequential` / `DeterministicParity`)
    /// and `EntryMode::Accept` strictly deterministic via [`DispatchExecutionMode::SerialDrain`].
    pub async fn run_until_complete_with_shared_evaluator<E>(
        &mut self,
        evaluator: Arc<E>,
    ) -> Result<SearcherRunSummary, String>
    where
        E: OpportunityEvaluator + ?Sized + 'static,
    {
        let async_hot_pool_dispatch = self.entry_mode == EntryMode::Live;
        self.run_until_complete_with_shared_evaluator_with_dispatch_mode(
            evaluator,
            async_hot_pool_dispatch,
        )
        .await
    }

    /// Explicit dispatch-mode variant of [`Self::run_until_complete_with_shared_evaluator`],
    /// selecting [`DispatchExecutionMode::ConcurrentLive`] when `async_hot_pool_dispatch == true`
    /// (`EntryMode::Live` & `ReplayTimingMode::Wall1x` / `LiveEquivalent`) or
    /// [`DispatchExecutionMode::SerialDrain`] when `false` (`DeterministicParity` / `Accept`),
    /// both executing through the single unified [`UnifiedEvalDispatcher`].
    pub async fn run_until_complete_with_shared_evaluator_with_dispatch_mode<E>(
        &mut self,
        evaluator: Arc<E>,
        async_hot_pool_dispatch: bool,
    ) -> Result<SearcherRunSummary, String>
    where
        E: OpportunityEvaluator + ?Sized + 'static,
    {
        // C12.0 zero-dual-track: default `allow_cutover_preemption = true` for Live & timed async
        // dispatch (`async_hot_pool_dispatch == true`), `false` only for explicit sequential drain!
        let allow_cutover_preemption =
            self.entry_mode == EntryMode::Live || async_hot_pool_dispatch;
        self.run_until_complete_with_shared_evaluator_policy(
            evaluator,
            async_hot_pool_dispatch,
            allow_cutover_preemption,
        )
        .await
    }

    /// Explicit policy variant driving single-flight cutover preemption strictly from
    /// `allow_cutover_preemption` rather than `entry_mode == EntryMode::Live` (`C12.0`).
    pub async fn run_until_complete_with_shared_evaluator_policy<E>(
        &mut self,
        evaluator: Arc<E>,
        async_hot_pool_dispatch: bool,
        allow_cutover_preemption: bool,
    ) -> Result<SearcherRunSummary, String>
    where
        E: OpportunityEvaluator + ?Sized + 'static,
    {
        self.run_until_complete_with_options(
            evaluator,
            SearcherRunOptions {
                async_hot_pool_dispatch,
                allow_cutover_preemption,
                max_blocks: None,
                disable_wall_deadlines: false,
            },
        )
        .await
    }

    /// Full options variant supporting explicit `async_hot_pool_dispatch`,
    /// `allow_cutover_preemption`, and deterministic `--max-blocks <N>` stop (`C12.1` + `C12.2A`).
    pub async fn run_until_complete_with_options<E>(
        &mut self,
        evaluator: Arc<E>,
        options: SearcherRunOptions,
    ) -> Result<SearcherRunSummary, String>
    where
        E: OpportunityEvaluator + ?Sized + 'static,
    {
        let source_profiles = evaluator.source_execution_profiles().unwrap_or_default();
        self.run_until_complete_with_options_and_source_profiles(
            evaluator,
            options,
            source_profiles,
        )
        .await
    }

    /// Full options variant with an explicit [`SourceExecutionProfileTable`] override for
    /// table-driven per-source queue deadlines (`C13-2`).
    pub async fn run_until_complete_with_options_and_source_profiles<E>(
        &mut self,
        evaluator: Arc<E>,
        options: SearcherRunOptions,
        source_profiles: SourceExecutionProfileTable,
    ) -> Result<SearcherRunSummary, String>
    where
        E: OpportunityEvaluator + ?Sized + 'static,
    {
        let runtime = self.shared_eval_runtime();
        let serial_adapter = ArcEvaluatorAdapter(Arc::clone(&evaluator));
        let dispatcher = if options.async_hot_pool_dispatch {
            UnifiedEvalDispatcher::new_concurrent_with_source_profiles(
                runtime,
                evaluator,
                source_profiles,
                options.disable_wall_deadlines,
            )
        } else {
            UnifiedEvalDispatcher::new_serial_with_source_profiles(
                runtime,
                &serial_adapter,
                source_profiles,
                options.disable_wall_deadlines,
            )
        };
        self.run_event_loop(
            dispatcher,
            options.allow_cutover_preemption,
            options.max_blocks,
        )
        .await
    }

    /// Drives the concurrent Live-First `tokio::select!` event loop over `block_feed` and
    /// `orderflow_feed` using [`DispatchExecutionMode::SerialDrain`] on the single unified
    /// [`UnifiedEvalDispatcher`].
    pub async fn run_until_complete_with_evaluator(
        &mut self,
        evaluator: &dyn OpportunityEvaluator,
    ) -> Result<SearcherRunSummary, String> {
        let runtime = self.shared_eval_runtime();
        let dispatcher = UnifiedEvalDispatcher::new_serial(runtime, evaluator);
        self.run_event_loop(dispatcher, false, None).await
    }

    /// Single unified cutover completion handler shared identically by BOTH
    /// [`DispatchExecutionMode::SerialDrain`] and [`DispatchExecutionMode::ConcurrentLive`].
    fn apply_cutover_completion(
        &self,
        completed: CutoverJobCompletion,
        state: &mut EventLoopCounters,
        dispatcher: &UnifiedEvalDispatcher<'_>,
        cutover_tx: &tokio::sync::mpsc::UnboundedSender<CutoverJobCompletion>,
        dry_run: bool,
        block_done: bool,
    ) {
        // Always restore `pricer_slot` BEFORE inspecting results or launching any coalesced
        // pending head (guarantees single-flight at type level!).
        state.pricer_slot = Some(completed.pricer);
        state.cutover_in_flight = false;

        let current_epoch = self.r2_overlay.current_execution_epoch();
        let is_current =
            completed.execution_epoch == current_epoch && state.pending_cutover_head.is_none();

        if is_current {
            match completed.result {
                Ok((priced, prebuilt_table)) => {
                    let publish_t0 = Instant::now();
                    let committed_snap = Arc::clone(&priced.next_snapshot);
                    match self.r2_overlay.commit_block_snapshot_with_enum_table(
                        priced.next_snapshot,
                        priced.commit_meta,
                        prebuilt_table,
                    ) {
                        Ok(commit) => {
                            let publish_us =
                                u64::try_from(publish_t0.elapsed().as_micros()).unwrap_or(u64::MAX);
                            if let Some(ref mut pricer) = state.pricer_slot {
                                pricer.on_snapshot_committed(
                                    committed_snap.block_hash,
                                    committed_snap.graph_generation,
                                );
                            }
                            state.static_topology_ptr_reused_all &=
                                commit.static_topology_ptr_reused;
                            state.snapshots_committed += 1;
                            if completed.is_reorg {
                                state.reorgs_processed += 1;
                            }
                            state.block_events_processed += 1;

                            let mut segs = completed.segments;
                            segs.publish_us = publish_us;
                            segs.total_us = u64::try_from(completed.started_mono.elapsed().as_micros())
                                .unwrap_or(u64::MAX);
                            segs.superseded = false;
                            let _ = self.telemetry.record_cutover_segments(&segs.to_telemetry());

                            let now_ms = self.clock.now_unix_ms();
                            let wall_ms = now_ms.saturating_sub(completed.started_at_ms) as f64;
                            let _ = self.telemetry.record_block_timing(&BlockTimingRecord {
                                phase: "publication-observer".to_string(),
                                status: "returned".to_string(),
                                source_block: completed.header.number,
                                wall_ms,
                            });
                            let _ = self.telemetry.record_block_timing(&BlockTimingRecord {
                                phase: "cutover-event-loop-dispatch".to_string(),
                                status: "returned".to_string(),
                                source_block: completed.header.number,
                                wall_ms: completed.dispatch_latency_ms,
                            });

                            // In `ConcurrentLive`, flush buffered ready orderflow BEFORE
                            // dispatching Tier 3 `BlockScan` so buffered Tier 1 (`StateStream`
                            // frame_0) and Tier 2 (`PublicMempool` / `Claim`) enter admission
                            // first and `BlockScan` defers cleanly behind them.
                            if dispatcher.mode() == DispatchExecutionMode::ConcurrentLive
                                && state.pending_future_count > 0
                            {
                                if let Err(err) = self.drain_ready_buffered_orderflow(
                                    &mut state.pending_future_by_target,
                                    &mut state.pending_untargeted_orderflow,
                                    &mut state.pending_future_count,
                                    dry_run,
                                    dispatcher,
                                    &mut state.next_task_id,
                                    &mut state.stale_orderflow_events_skipped,
                                ) {
                                    state.loop_error = Some(err);
                                    return;
                                }
                            }

                            let task = Self::build_block_scan_task(
                                state.next_task_id,
                                committed_snap,
                                now_ms,
                                dry_run,
                            );
                            state.next_task_id = state.next_task_id.saturating_add(1);
                            self.r2_overlay
                                .record_task_enqueued_at_ms(task.task_id, now_ms);
                            dispatcher.dispatch_task(task);
                        }
                        Err(err) => {
                            if let Some(ref mut pricer) = state.pricer_slot {
                                pricer.on_snapshot_discarded();
                            }
                            state.loop_error = Some(err);
                            return;
                        }
                    }
                }
                Err(err) => {
                    if let Some(ref mut pricer) = state.pricer_slot {
                        pricer.on_snapshot_discarded();
                    }
                    state.loop_error = Some(err);
                    return;
                }
            }

            if self.entry_mode == EntryMode::Live && block_done {
                self.orderflow_feed.stop_ingress();
            }
        } else {
            // Stale cutover result superseded by a newer `NewHead` or `Reorg`:
            // discard without committing (still surfacing genuine fatal infra errors!).
            if let Some(ref mut pricer) = state.pricer_slot {
                pricer.on_snapshot_discarded();
            }
            if let Err(ref err) = completed.result {
                if crate::evaluator::is_fatal_infra_error(err) {
                    state.loop_error = Some(err.clone());
                    return;
                }
            }
            let mut segs = completed.segments;
            segs.total_us =
                u64::try_from(completed.started_mono.elapsed().as_micros()).unwrap_or(u64::MAX);
            segs.superseded = true;
            let _ = self.telemetry.record_cutover_segments(&segs.to_telemetry());
            let now_ms = self.clock.now_unix_ms();
            let wall_ms = now_ms.saturating_sub(completed.started_at_ms) as f64;
            let _ = self.telemetry.record_block_timing(&BlockTimingRecord {
                phase: "cutover-superseded".to_string(),
                status: "superseded_discarded".to_string(),
                source_block: completed.header.number,
                wall_ms,
            });

            if let Some(next_req) = state.pending_cutover_head.take() {
                let Some(pricer) = state.pricer_slot.take() else {
                    state.loop_error = Some(
                        "fatal_invariant: block_pricer missing on coalesced cutover launch"
                            .to_string(),
                    );
                    return;
                };
                state.cutover_in_flight = true;
                let prev_snapshot = self.r2_overlay.current_snapshot();
                spawn_single_flight_cutover(
                    pricer,
                    prev_snapshot,
                    next_req,
                    Arc::clone(&self.clock),
                    Arc::clone(&self.r2_overlay),
                    cutover_tx.clone(),
                );
            } else if self.entry_mode == EntryMode::Live && block_done {
                self.orderflow_feed.stop_ingress();
            }
        }
    }

    async fn run_event_loop(
        &mut self,
        dispatcher: UnifiedEvalDispatcher<'_>,
        allow_cutover_preemption: bool,
        max_blocks: Option<u64>,
    ) -> Result<SearcherRunSummary, String> {
        self.safety_config
            .validate()
            .map_err(|e| format!("LiveSafetyConfig validation failed: {e}"))?;

        let mut orderflow_events_processed = 0u64;
        let mut stale_pricing_ready_rejected = 0u64;
        let mut future_buffer_evicted = 0u64;
        let mut future_buffer_overflow = 0u64;
        let mut dropped_after_block_eos = 0u64;
        let mut data_incomplete = false;

        let mut block_done = false;
        let mut orderflow_done = false;
        let dry_run = self.safety_config.dry_run;
        const MAX_PENDING_FUTURE_ORDERFLOW: usize = 1_024;

        // C10 P0-4 + C12.0 + C12.2A: Single-flight block cutover channel, coalescing slot, and
        // `Option<Box<dyn BlockHeadPricer>>` ownership slot (NEVER constructs a dummy
        // `ZeroCopyOverlayCarryPricer` at runtime!).
        let (cutover_tx, mut cutover_rx) =
            tokio::sync::mpsc::unbounded_channel::<CutoverJobCompletion>();
        let mut state = EventLoopCounters {
            block_events_processed: 0,
            reorgs_processed: 0,
            snapshots_committed: 0,
            static_topology_ptr_reused_all: true,
            stale_orderflow_events_skipped: 0,
            next_task_id: 1,
            pricer_slot: Some(std::mem::replace(
                &mut self.block_pricer,
                Box::new(CheckedOutPricerSentinel),
            )),
            cutover_in_flight: false,
            pending_cutover_head: None,
            // P0-15 (N03 complete closure): Per-target-block prioritized `BTreeMap<u64, VecDeque<OrderflowEvent>>`
            // (plus bounded untargeted queue while uncommitted). When full and a nearer height arrives,
            // evicts from `H_farthest` so distant-future bursts NEVER starve `H+1`!
            pending_future_by_target: BTreeMap::new(),
            pending_untargeted_orderflow: VecDeque::new(),
            pending_future_count: 0,
            loop_error: None,
        };

        while !block_done
            || !orderflow_done
            || state.pending_future_count > 0
            || state.cutover_in_flight
            || state.pending_cutover_head.is_some()
        {
            if dispatcher.has_fatal_error() || state.loop_error.is_some() {
                break;
            }

            // Yield once per iteration in Live mode so the outer `tokio::select!`
            // (`run_with_ordered_sigterm_shutdown`) ALWAYS observes `SIGTERM`/`SIGINT` promptly
            // even when live orderflow / block queues are continuously non-empty!
            if self.entry_mode == EntryMode::Live {
                tokio::task::yield_now().await;
            }

            let block_pipeline_done =
                block_done && !state.cutover_in_flight && state.pending_cutover_head.is_none();

            // P0-15: Drain ALL buffered future orderflow events whose target block is genuinely
            // valid for the current committed snapshot (`<= current_block + 1`) strictly BEFORE
            // advancing to the next block. NEVER unlock `target_block > current_block + 1` on EOS!
            if state.pending_future_count > 0 {
                if let Err(err) = self.drain_ready_buffered_orderflow(
                    &mut state.pending_future_by_target,
                    &mut state.pending_untargeted_orderflow,
                    &mut state.pending_future_count,
                    dry_run,
                    &dispatcher,
                    &mut state.next_task_id,
                    &mut state.stale_orderflow_events_skipped,
                ) {
                    state.loop_error = Some(err);
                    break;
                }
                if dispatcher.has_fatal_error() {
                    break;
                }

                // P0-15 Bug 2: Once `block_feed` has ended AND all in-flight/pending cutovers have
                // finished (`block_pipeline_done = true`), NO newer parent block will ever arrive.
                // Explicitly drop and count any remaining buffered events (`target_block > H + 1`
                // or uncommitted untargeted) instead of mis-binding them onto the stale snapshot!
                if block_pipeline_done && state.pending_future_count > 0 {
                    let current_block = self.r2_overlay.current_snapshot().block_number;
                    let min_dropped_tb = state.pending_future_by_target.keys().next().copied();
                    let dropped_now = state.pending_future_count as u64;
                    state.pending_future_by_target.clear();
                    state.pending_untargeted_orderflow.clear();
                    state.pending_future_count = 0;
                    dropped_after_block_eos = dropped_after_block_eos.saturating_add(dropped_now);
                    let _ = self.telemetry.emit_live_log_line(&format!(
                        "[searcher/orderflow-eos] dropped_after_block_eos={dropped_now} total_dropped_after_block_eos={dropped_after_block_eos} last_snapshot_block={current_block} min_dropped_target_block={min_dropped_tb:?}"
                    ));
                }
            }

            if self.entry_mode == EntryMode::Live
                && block_pipeline_done
                && orderflow_done
                && state.pending_future_count == 0
            {
                break;
            }

            // P0-15 Bug 1: In finite Replay/Accept mode, keep draining immediately-ready orderflow
            // WITHOUT pausing reads when the future buffer is full — ready `H+1` events dispatch
            // immediately, while nearer future events evict `H_farthest` instead of starving `H+1`!
            if self.entry_mode != EntryMode::Live {
                while !orderflow_done && !dispatcher.has_fatal_error() {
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
                            let resolved_tb = match Self::resolve_orderflow_target_block(&ev) {
                                Ok(tb) => tb,
                                Err(e) => {
                                    state.loop_error = Some(e.to_string());
                                    break;
                                }
                            };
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
                                if let Err(err) = self.dispatch_ready_orderflow_event(
                                    ev,
                                    snapshot,
                                    dry_run,
                                    &dispatcher,
                                    &mut state.next_task_id,
                                    &mut state.stale_orderflow_events_skipped,
                                ) {
                                    state.loop_error = Some(err);
                                    break;
                                }
                            } else if block_pipeline_done {
                                // P0-15 Bug 2: Block pipeline ended — NEVER bind future event (`> H+1`)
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
                                    &mut state.pending_future_by_target,
                                    &mut state.pending_untargeted_orderflow,
                                    &mut state.pending_future_count,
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
                if state.loop_error.is_some() || dispatcher.has_fatal_error() {
                    break;
                }
            }

            if block_pipeline_done && orderflow_done && state.pending_future_count == 0 {
                break;
            }
            if block_pipeline_done && state.pending_future_count > 0 {
                continue;
            }

            enum NextFeedEvent {
                FatalError,
                Block(Option<BlockEvent>),
                CutoverDone(CutoverJobCompletion),
                Orderflow(Option<OrderflowEvent>),
            }

            let next_ev = if allow_cutover_preemption {
                // Preemptive cutover policy (Live & timed async dispatch): block-head arrivals
                // take priority over cutover completion and orderflow so newer heads immediately
                // supersede stale in-flight cutovers!
                tokio::select! {
                    biased;
                    () = dispatcher.wait_fatal_error() => NextFeedEvent::FatalError,
                    block_ev = self.block_feed.next_event(self.clock.as_ref()), if !block_done => {
                        NextFeedEvent::Block(block_ev)
                    }
                    Some(done) = cutover_rx.recv(), if state.cutover_in_flight => {
                        NextFeedEvent::CutoverDone(done)
                    }
                    of_ev = self.orderflow_feed.next_event(self.clock.as_ref()), if !orderflow_done => {
                        NextFeedEvent::Orderflow(of_ev)
                    }
                }
            } else {
                // Explicit sequential drain policy: polls fairly (NO `biased;` block starvation!),
                // NEVER pauses orderflow polling when future buffer is full (`P0-15` Bug 1), and
                // waits for any in-flight historical cutover to commit before advancing `block_feed`.
                tokio::select! {
                    () = dispatcher.wait_fatal_error() => NextFeedEvent::FatalError,
                    block_ev = self.block_feed.next_event(self.clock.as_ref()), if !block_done && !state.cutover_in_flight => {
                        NextFeedEvent::Block(block_ev)
                    }
                    Some(done) = cutover_rx.recv(), if state.cutover_in_flight => {
                        NextFeedEvent::CutoverDone(done)
                    }
                    of_ev = self.orderflow_feed.next_event(self.clock.as_ref()), if !orderflow_done => {
                        NextFeedEvent::Orderflow(of_ev)
                    }
                }
            };

            match next_ev {
                NextFeedEvent::FatalError => break,
                NextFeedEvent::CutoverDone(completed) => {
                    self.apply_cutover_completion(
                        completed,
                        &mut state,
                        &dispatcher,
                        &cutover_tx,
                        dry_run,
                        block_done,
                    );
                    if state.loop_error.is_some() || dispatcher.has_fatal_error() {
                        break;
                    }
                }
                NextFeedEvent::Block(block_ev) => match block_ev {
                    Some(BlockEvent::NewHead { header, .. }) => {
                        if max_blocks.is_some_and(|cap| cap > 0 && state.snapshots_committed >= cap)
                        {
                            block_done = true;
                            orderflow_done = true;
                            state.pending_cutover_head = None;
                            self.orderflow_feed.stop_ingress();
                            let _ = self.telemetry.emit_live_log_line(&format!(
                                "[searcher/max-blocks] reached max_blocks={} snapshots_committed={} next_head={} initiating orderly shutdown",
                                max_blocks.unwrap_or(0),
                                state.snapshots_committed,
                                header.number,
                            ));
                            continue;
                        }
                        let loop_t0 = Instant::now();
                        let _ = self
                            .block_feed
                            .invalidate_context("new_head", self.clock.as_ref());
                        let t0_ms = self.clock.now_unix_ms();
                        let transition =
                            self.r2_overlay.on_new_head(&header, self.clock.as_ref());
                        dispatcher.cancel_old_epoch_tasks(transition.execution_epoch);
                        let dispatch_latency_ms = loop_t0.elapsed().as_secs_f64() * 1_000.0;
                        let req = PendingCutoverHead {
                            header,
                            execution_epoch: transition.execution_epoch,
                            is_reorg: false,
                            replaced_hash: None,
                            force_refresh_keys: transition.force_refresh_keys,
                            started_at_ms: t0_ms,
                            started_mono: loop_t0,
                            dispatch_latency_ms,
                        };
                        match dispatcher.mode() {
                            DispatchExecutionMode::ConcurrentLive => {
                                if state.cutover_in_flight {
                                    state.pending_cutover_head = Some(req);
                                } else {
                                    let Some(pricer) = state.pricer_slot.take() else {
                                        state.loop_error = Some(
                                            "fatal_invariant: block_pricer missing on NewHead cutover launch"
                                                .to_string(),
                                        );
                                        break;
                                    };
                                    state.cutover_in_flight = true;
                                    let prev_snapshot = self.r2_overlay.current_snapshot();
                                    spawn_single_flight_cutover(
                                        pricer,
                                        prev_snapshot,
                                        req,
                                        Arc::clone(&self.clock),
                                        Arc::clone(&self.r2_overlay),
                                        cutover_tx.clone(),
                                    );
                                }
                            }
                            DispatchExecutionMode::SerialDrain => {
                                let Some(pricer) = state.pricer_slot.take() else {
                                    state.loop_error = Some(
                                        "fatal_invariant: block_pricer missing on serial NewHead cutover"
                                            .to_string(),
                                    );
                                    break;
                                };
                                let prev_snapshot = self.r2_overlay.current_snapshot();
                                let completed = run_blocking_off_tokio_io(|| {
                                    execute_cutover_work(
                                        pricer,
                                        prev_snapshot,
                                        req,
                                        self.clock.as_ref(),
                                        self.r2_overlay.as_ref(),
                                    )
                                });
                                self.apply_cutover_completion(
                                    completed,
                                    &mut state,
                                    &dispatcher,
                                    &cutover_tx,
                                    dry_run,
                                    block_done,
                                );
                                if state.loop_error.is_some() || dispatcher.has_fatal_error() {
                                    break;
                                }
                            }
                        }
                    }
                    Some(BlockEvent::Reorg {
                        old_head_hash,
                        new_head,
                        ..
                    }) => {
                        if max_blocks.is_some_and(|cap| cap > 0 && state.snapshots_committed >= cap)
                        {
                            block_done = true;
                            orderflow_done = true;
                            state.pending_cutover_head = None;
                            self.orderflow_feed.stop_ingress();
                            let _ = self.telemetry.emit_live_log_line(&format!(
                                "[searcher/max-blocks] reached max_blocks={} snapshots_committed={} next_reorg={} initiating orderly shutdown",
                                max_blocks.unwrap_or(0),
                                state.snapshots_committed,
                                new_head.number,
                            ));
                            continue;
                        }
                        let loop_t0 = Instant::now();
                        let _ = self
                            .block_feed
                            .invalidate_context("reorg", self.clock.as_ref());
                        let t0_ms = self.clock.now_unix_ms();
                        let transition =
                            self.r2_overlay.on_new_head(&new_head, self.clock.as_ref());
                        dispatcher.cancel_old_epoch_tasks(transition.execution_epoch);
                        let dispatch_latency_ms = loop_t0.elapsed().as_secs_f64() * 1_000.0;
                        let req = PendingCutoverHead {
                            header: new_head,
                            execution_epoch: transition.execution_epoch,
                            is_reorg: true,
                            replaced_hash: Some(old_head_hash),
                            force_refresh_keys: transition.force_refresh_keys,
                            started_at_ms: t0_ms,
                            started_mono: loop_t0,
                            dispatch_latency_ms,
                        };
                        match dispatcher.mode() {
                            DispatchExecutionMode::ConcurrentLive => {
                                if state.cutover_in_flight {
                                    state.pending_cutover_head = Some(req);
                                } else {
                                    let Some(pricer) = state.pricer_slot.take() else {
                                        state.loop_error = Some(
                                            "fatal_invariant: block_pricer missing on Reorg cutover launch"
                                                .to_string(),
                                        );
                                        break;
                                    };
                                    state.cutover_in_flight = true;
                                    let prev_snapshot = self.r2_overlay.current_snapshot();
                                    spawn_single_flight_cutover(
                                        pricer,
                                        prev_snapshot,
                                        req,
                                        Arc::clone(&self.clock),
                                        Arc::clone(&self.r2_overlay),
                                        cutover_tx.clone(),
                                    );
                                }
                            }
                            DispatchExecutionMode::SerialDrain => {
                                let Some(pricer) = state.pricer_slot.take() else {
                                    state.loop_error = Some(
                                        "fatal_invariant: block_pricer missing on serial Reorg cutover"
                                            .to_string(),
                                    );
                                    break;
                                };
                                let prev_snapshot = self.r2_overlay.current_snapshot();
                                let completed = run_blocking_off_tokio_io(|| {
                                    execute_cutover_work(
                                        pricer,
                                        prev_snapshot,
                                        req,
                                        self.clock.as_ref(),
                                        self.r2_overlay.as_ref(),
                                    )
                                });
                                self.apply_cutover_completion(
                                    completed,
                                    &mut state,
                                    &dispatcher,
                                    &cutover_tx,
                                    dry_run,
                                    block_done,
                                );
                                if state.loop_error.is_some() || dispatcher.has_fatal_error() {
                                    break;
                                }
                            }
                        }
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
                                state.static_topology_ptr_reused_all &=
                                    commit.static_topology_ptr_reused;
                                state.snapshots_committed += 1;
                                state.block_events_processed += 1;
                                dispatcher.cancel_stale_bundle_tasks(
                                    committed_snap.block_hash,
                                    committed_snap.graph_generation,
                                    committed_snap.execution_epoch,
                                );

                                let now_ms = self.clock.now_unix_ms();
                                let _ = self.telemetry.record_block_timing(&BlockTimingRecord {
                                    phase: "pricing-ready-commit".to_string(),
                                    status: "returned".to_string(),
                                    source_block: block_num,
                                    wall_ms: observer_wall_ms,
                                });
                                let task = Self::build_block_scan_task(
                                    state.next_task_id,
                                    committed_snap,
                                    now_ms,
                                    dry_run,
                                );
                                state.next_task_id = state.next_task_id.saturating_add(1);
                                self.r2_overlay
                                    .record_task_enqueued_at_ms(task.task_id, now_ms);
                                dispatcher.dispatch_task(task);
                                if dispatcher.has_fatal_error() {
                                    break;
                                }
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
                        if self.entry_mode == EntryMode::Live
                            && !state.cutover_in_flight
                            && state.pending_cutover_head.is_none()
                        {
                            self.orderflow_feed.stop_ingress();
                        }
                    }
                },
                NextFeedEvent::Orderflow(of_ev) => match of_ev {
                    Some(ev) => {
                        orderflow_events_processed += 1;
                        // R001 Cut 4: Unconditionally observe incoming orderflow (e.g. PublicMempool
                        // sender -> `recent_mempool_senders`) BEFORE any target-block buffering,
                        // short-queueing, or R-29 shedding logic!
                        dispatcher.observe_incoming_orderflow_event(&ev);
                        let resolved_tb = match Self::resolve_orderflow_target_block(&ev) {
                            Ok(tb) => tb,
                            Err(e) => {
                                state.loop_error = Some(e.to_string());
                                break;
                            }
                        };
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
                            if let Err(err) = self.dispatch_ready_orderflow_event(
                                ev,
                                snapshot,
                                dry_run,
                                &dispatcher,
                                &mut state.next_task_id,
                                &mut state.stale_orderflow_events_skipped,
                            ) {
                                state.loop_error = Some(err);
                                break;
                            }
                        } else if block_pipeline_done {
                            // P0-15 Bug 2: Block pipeline ended — NEVER bind future events (`> H+1`)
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
                                &mut state.pending_future_by_target,
                                &mut state.pending_untargeted_orderflow,
                                &mut state.pending_future_count,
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

        // Always wait for any in-flight single-flight cutover job to return the real pricer,
        // and restore `self.block_pricer` from `state.pricer_slot` before exiting `run_event_loop`!
        if state.cutover_in_flight {
            if let Some(done) = cutover_rx.recv().await {
                state.pricer_slot = Some(done.pricer);
            }
        }
        if let Some(pricer) = state.pricer_slot.take() {
            self.block_pricer = pricer;
        }

        // Unified EOF drain, shutdown, and stats collection for BOTH `SerialDrain` and
        // `ConcurrentLive` BEFORE calling `stop_ingress()` / `execute_ordered_shutdown`!
        if dispatcher.has_fatal_error() || state.loop_error.is_some() {
            dispatcher.cancel_all_pending_and_active();
        }
        dispatcher.drain_all_on_eof().await;
        dispatcher.shutdown();
        let stats = dispatcher.take_stats();
        let stale_orderflow_events_skipped = state
            .stale_orderflow_events_skipped
            .saturating_add(stats.stale_orderflow_events_skipped);
        let opportunity_tasks_dispatched = stats.opportunity_tasks_dispatched;
        let dispatched_by_source = stats.dispatched_by_source;
        let dispatch_fatal_error = stats.first_fatal_error;

        self.orderflow_feed.stop_ingress();
        if let Some(err) = state.loop_error {
            return Err(err);
        }
        if let Some(fatal_err) = dispatch_fatal_error {
            return Err(fatal_err);
        }
        let shutdown_phases = self.telemetry.execute_ordered_shutdown(data_incomplete)?;

        Ok(SearcherRunSummary {
            entry_mode: self.entry_mode,
            block_events_processed: state.block_events_processed,
            reorgs_processed: state.reorgs_processed,
            snapshots_committed: state.snapshots_committed,
            static_topology_ptr_reused_all: state.static_topology_ptr_reused_all,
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

    #[allow(clippy::too_many_arguments)]
    fn drain_ready_buffered_orderflow(
        &self,
        pending_future_by_target: &mut BTreeMap<u64, VecDeque<OrderflowEvent>>,
        pending_untargeted_orderflow: &mut VecDeque<OrderflowEvent>,
        pending_future_count: &mut usize,
        dry_run: bool,
        dispatcher: &UnifiedEvalDispatcher<'_>,
        next_task_id: &mut u64,
        stale_orderflow_events_skipped: &mut u64,
    ) -> Result<(), String> {
        if *pending_future_count == 0 || !self.r2_overlay.is_context_committed() {
            return Ok(());
        }
        let current_snap = self.r2_overlay.current_snapshot();
        let max_ready_tb = current_snap.block_number.saturating_add(1);

        while !dispatcher.has_fatal_error() {
            let Some(ev) = pending_untargeted_orderflow.pop_front() else {
                break;
            };
            *pending_future_count = pending_future_count.saturating_sub(1);
            self.dispatch_ready_orderflow_event(
                ev,
                Arc::clone(&current_snap),
                dry_run,
                dispatcher,
                next_task_id,
                stale_orderflow_events_skipped,
            )?;
        }

        while !dispatcher.has_fatal_error() {
            let Some(first_tb) = pending_future_by_target.keys().next().copied() else {
                break;
            };
            if first_tb > max_ready_tb {
                break;
            }
            if let Some(mut bucket) = pending_future_by_target.remove(&first_tb) {
                while !dispatcher.has_fatal_error() {
                    let Some(ev) = bucket.pop_front() else {
                        break;
                    };
                    *pending_future_count = pending_future_count.saturating_sub(1);
                    self.dispatch_ready_orderflow_event(
                        ev,
                        Arc::clone(&current_snap),
                        dry_run,
                        dispatcher,
                        next_task_id,
                        stale_orderflow_events_skipped,
                    )?;
                }
            }
        }
        Ok(())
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
        dispatcher: &UnifiedEvalDispatcher<'_>,
        next_task_id: &mut u64,
        stale_orderflow_events_skipped: &mut u64,
    ) -> Result<(), String> {
        match Self::normalize_orderflow_event(*next_task_id, ev, snapshot, dry_run) {
            Ok(task) => {
                *next_task_id = next_task_id.saturating_add(1);
                // C10: Stamp real `enqueued_at_ms` right when the task enters dispatch/evaluation
                // while retaining original wire `task.received_at_ms` unchanged; evaluator reads
                // `ctx.r2_overlay.effective_task_enqueued_at_ms(task)`.
                let enqueued_at_ms = self.clock.now_unix_ms();
                self.r2_overlay
                    .record_task_enqueued_at_ms(task.task_id, enqueued_at_ms);
                dispatcher.dispatch_task(task);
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
        evaluate_opportunity_task_inner(
            self.entry_mode,
            self.clock.as_ref(),
            self.r2_overlay.as_ref(),
            self.wave_sink.as_ref(),
            self.telemetry.as_ref(),
            task,
            evaluator,
            false,
            0,
            0,
        )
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
                // C11: Do NOT clone `frame.merged_state_diff` into `task.state_diff_overlay` for
                // `StateStream` tasks — `frame.merged_state_diff` is already carried inside
                // `task.victim_context` (`OrderflowPayload::StateStream(frame)`), avoiding
                // redundant map cloning, re-parsing, and self-merge!
                None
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
            self.submit_wave_with_context(
                candidate,
                &mev_contracts::SubmissionContext::default(),
                clock,
            )
        }

        fn submit_wave_with_context(
            &self,
            candidate: &WaveCandidate,
            _ctx: &mev_contracts::SubmissionContext,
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

        // StateStream carries `merged_state_diff` directly on `OrderflowPayload::StateStream(frame)`
        // without redundantly cloning it into `task.state_diff_overlay` (`C11`), plus R2 targets.
        assert!(!obs[1].has_state_diff_overlay);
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
        let _hot_test_guard = crate::HOT_POOL_TEST_LOCK.lock().await;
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

    fn mk_ss_orderflow_event(
        stream_name: &str,
        seq: u64,
        target_block: u64,
        received_at_ms: u64,
    ) -> OrderflowEvent {
        let mut diff = BTreeMap::new();
        diff.insert(
            format!("{POOL_A:#x}"),
            BTreeMap::from([(
                format!("0x{:064x}", 1u64),
                format!("0x{:064x}", seq),
            )]),
        );
        OrderflowEvent {
            stream_kind: OrderflowStreamKind::StateStream,
            stream_name: stream_name.to_string(),
            tier: HotPoolTier::HighPriority,
            connection_epoch: 1,
            seq,
            target_block: Some(target_block),
            received_at_ms,
            payload: OrderflowPayload::StateStream(Box::new(StreamFrameSnapshot {
                stream_name: stream_name.to_string(),
                ws_url: format!("wss://{stream_name}.local/ws"),
                connection_epoch: 1,
                seq,
                target_block: Some(target_block),
                target_slot: Some(10_000 + target_block),
                fee_recipient: None,
                has_trusted_metadata: true,
                received_at_ms: received_at_ms as f64,
                earliest_expires_at_ms: (received_at_ms + 5_000) as f64,
                active_venue_count: 1,
                venues: Vec::new(),
                priced_addresses: vec![format!("{POOL_A:#x}")],
                state_diff_addresses: vec![format!("{POOL_A:#x}")],
                withdrawn_addresses: Vec::new(),
                conflicting_addresses: Vec::new(),
                merged_state_diff: diff,
                state_diff_digest: format!("0x{:064x}", seq),
                slot_count: 1,
                venue_input_digests: None,
            })),
            cancel_token: Arc::new(AtomicBool::new(false)),
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn c8_part3_dual_stream_100ms_offset_65ms_live_dispatch_low_queue_ms_zero_cross_cancel_r20_and_clean_drain(
    ) {
        let _hot_test_guard = crate::HOT_POOL_TEST_LOCK.lock().await;
        use crate::telemetry::{
            verify_run_artifacts_manifest, FrameCompletionRecord, StateStreamEvalOutcome,
            StateStreamLogRecord, UnifiedTelemetryConfig, UnifiedTelemetrySink,
        };
        use mev_contracts::{RecordedEvaluationFacts, SystemClock};

        let dir = std::env::temp_dir().join(format!(
            "mev_c8_part3_dual_stream_live_{}_{}",
            std::process::id(),
            SystemClock.now_unix_ms()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("mkdir dual stream temp dir");

        let clock: Arc<dyn RuntimeClock> = Arc::new(SystemClock);
        let mut tcfg = UnifiedTelemetryConfig::full_for_entry_mode(
            EntryMode::Live,
            RunDirContract::from_run_dir(&dir),
            Arc::clone(&clock),
            "c8-part3-dual-stream-live".to_string(),
            1,
        );
        tcfg.enable_flight_recorder_bin = false;
        let telemetry =
            Arc::new(UnifiedTelemetrySink::open_with_config(tcfg).expect("open telemetry sink"));

        let topo = StaticTopology::build(
            1,
            "c8-dual-fp",
            B256::repeat_byte(0xc8),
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
        let init = mk_snap_at(Arc::clone(&topo), 500, 0x10, 0, 0);
        let snapshots = Arc::new(BlockSnapshotStore::new(init));
        let r2_overlay = Arc::new(R2OverlayCoordinator::new(Arc::clone(&snapshots)));

        #[derive(Clone)]
        struct DualStreamFrameRecord {
            stream: String,
            seq: u64,
            queue_ms: u64,
            cancelled: bool,
            on_hot_pool: bool,
        }

        struct DualStreamMeasureEvaluator {
            telemetry: Arc<UnifiedTelemetrySink>,
            work_ms: u64,
            next_trace_id: AtomicU64,
            bombora_active: AtomicUsize,
            bombora_max_active: AtomicUsize,
            titan_active: AtomicUsize,
            titan_max_active: AtomicUsize,
            total_ss_active: AtomicUsize,
            max_total_ss_active: AtomicUsize,
            records: Mutex<Vec<DualStreamFrameRecord>>,
        }

        impl OpportunityEvaluator for DualStreamMeasureEvaluator {
            fn evaluate_opportunity_task(
                &self,
                task: &OpportunityTask,
                ctx: &OpportunityEvalContext<'_>,
            ) -> Result<OpportunityEvalOutcome, String> {
                if task.source != OpportunitySource::StateStream {
                    return Ok(OpportunityEvalOutcome {
                        evaluated: true,
                        skipped_cancelled: false,
                        waves_submitted: 0,
                        reason: Some("non_ss_ok".to_string()),
                    });
                }
                let eval_started_at_ms = ctx.clock.now_unix_ms();
                let queue_ms = eval_started_at_ms.saturating_sub(task.received_at_ms);
                let on_coord = std::thread::current()
                    .name()
                    .is_some_and(|n| n.starts_with("mev-coord-"));
                let inner_on_hot = shared_hot_pool().install(|| {
                    std::thread::current()
                        .name()
                        .is_some_and(|n| n.starts_with("mev-hot-"))
                });
                let on_hot = on_coord && inner_on_hot;
                let is_bombora = task.stream_name == "bombora";
                let (cur_slot, max_slot) = if is_bombora {
                    (&self.bombora_active, &self.bombora_max_active)
                } else {
                    (&self.titan_active, &self.titan_max_active)
                };
                let c = cur_slot.fetch_add(1, Ordering::AcqRel) + 1;
                max_slot.fetch_max(c, Ordering::AcqRel);
                let tot = self.total_ss_active.fetch_add(1, Ordering::AcqRel) + 1;
                self.max_total_ss_active.fetch_max(tot, Ordering::AcqRel);

                let seq = match task.victim_context.as_ref() {
                    Some(OrderflowPayload::StateStream(fr)) => fr.seq,
                    _ => task.task_id,
                };
                let mut cancelled = false;
                let deadline = Instant::now() + Duration::from_millis(self.work_ms);
                while Instant::now() < deadline {
                    if task.cancel_token.load(Ordering::Acquire) {
                        cancelled = true;
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(2));
                }

                cur_slot.fetch_sub(1, Ordering::AcqRel);
                self.total_ss_active.fetch_sub(1, Ordering::AcqRel);

                let trace_id = self.next_trace_id.fetch_add(1, Ordering::Relaxed) as i64;
                let total_ms = ctx
                    .clock
                    .now_unix_ms()
                    .saturating_sub(eval_started_at_ms)
                    .max(1) as f64;
                let outcome = if cancelled {
                    StateStreamEvalOutcome::DeadlineOrAborted
                } else {
                    StateStreamEvalOutcome::NoOverlayCycles
                };
                self.telemetry.record_state_stream_frame_complete(&FrameCompletionRecord {
                    trace_id,
                    stream_name: task.stream_name.clone(),
                    connection_epoch: 1,
                    seq,
                    target_block: task.target_block.unwrap_or(502),
                    parent_block: task.block_snapshot.block_number,
                    parent_block_hash: format!("{:#x}", task.block_snapshot.block_hash),
                    is_hot_frame: true,
                    used_frozen_closure: true,
                    log_record: StateStreamLogRecord {
                        stream_name: task.stream_name.clone(),
                        connection_epoch: 1,
                        target_block: task.target_block.unwrap_or(502),
                        seq,
                        outcome,
                        venues: 1,
                        slots: 1,
                        probed: 1,
                        cycles: 0,
                        r2_cap: 0,
                        r2_ms: 5.0,
                        enum_ms: 5.0,
                        r3a_ms: 0.0,
                        r3a_build_ms: 0.0,
                        r3a_rust_ms: 0.0,
                        total_ms,
                        closure_fallback: false,
                        received_at_ms: task.received_at_ms,
                        queued_at_ms: task.received_at_ms,
                        eval_started_at_ms,
                        first_wave_ready_at_ms: None,
                        r2_cache_hit: Some(0),
                        r2_wit_hit: Some(0),
                        r2_dirty: Some(1),
                        r2_loc_hit: None,
                        r2_loc_ms: None,
                        r3a_trials: Some(0),
                        best_gross_wei: None,
                        gas_used: None,
                        reason: cancelled.then(|| "cancelled_in_enum".to_string()),
                    },
                    recording_facts: RecordedEvaluationFacts {
                        r2_quotes: Vec::new(),
                        enum_table: None,
                        enum_candidates: Vec::new(),
                        cycle_executions: Vec::new(),
                        compilation: None,
                        self_heal: None,
                    },
                    disposition: None,
                    callback_emit_to_ts_enter_ms: None,
                    shadow_record: None,
                })?;

                self.records
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .push(DualStreamFrameRecord {
                        stream: task.stream_name.clone(),
                        seq,
                        queue_ms,
                        cancelled,
                        on_hot_pool: on_hot,
                    });

                Ok(OpportunityEvalOutcome {
                    evaluated: !cancelled,
                    skipped_cancelled: cancelled,
                    waves_submitted: 0,
                    reason: cancelled.then(|| "cancelled_in_enum".to_string()),
                })
            }
        }

        // 70 ms eval on 100 ms cadence (+65 ms phase offset) -> `bombora` and `titan-eu`
        // genuinely overlap concurrently on `shared_hot_pool()`, which previously ping-pong
        // starved both streams (`queueMs = 69/36 ms`, `95.4% cancelled_in_enum`)!
        let evaluator = Arc::new(DualStreamMeasureEvaluator {
            telemetry: Arc::clone(&telemetry),
            work_ms: 70,
            next_trace_id: AtomicU64::new(1),
            bombora_active: AtomicUsize::new(0),
            bombora_max_active: AtomicUsize::new(0),
            titan_active: AtomicUsize::new(0),
            titan_max_active: AtomicUsize::new(0),
            total_ss_active: AtomicUsize::new(0),
            max_total_ss_active: AtomicUsize::new(0),
            records: Mutex::new(Vec::new()),
        });

        let (block_tx, block_rx) = mpsc::channel::<BlockEvent>(16);
        let (of_tx, of_rx) = mpsc::channel::<OrderflowEvent>(64);

        let frames_per_stream = 5u64;
        let clock_prod = Arc::clone(&clock);
        let producer = tokio::spawn(async move {
            let _ = block_tx
                .send(BlockEvent::NewHead {
                    header: mk_header(501, 0x21, 0x10),
                    source: BlockFeedSource::BeaconSse,
                    execution_epoch: 1,
                    received_at_ms: clock_prod.now_unix_ms(),
                })
                .await;
            tokio::time::sleep(Duration::from_millis(25)).await;

            // Spawn two independent 100 ms cadence streams offset by +65 ms!
            let of_b = of_tx.clone();
            let clk_b = Arc::clone(&clock_prod);
            let b_task = tokio::spawn(async move {
                for seq in 1..=frames_per_stream {
                    let ts = clk_b.now_unix_ms();
                    let _ = of_b
                        .send(mk_ss_orderflow_event("bombora", seq, 502, ts))
                        .await;
                    if seq < frames_per_stream {
                        tokio::time::sleep(Duration::from_millis(100)).await;
                    }
                }
            });

            let of_t = of_tx.clone();
            let clk_t = Arc::clone(&clock_prod);
            let t_task = tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(65)).await;
                for seq in 1..=frames_per_stream {
                    let ts = clk_t.now_unix_ms();
                    let _ = of_t
                        .send(mk_ss_orderflow_event("titan-eu", seq, 502, ts))
                        .await;
                    if seq < frames_per_stream {
                        tokio::time::sleep(Duration::from_millis(100)).await;
                    }
                }
            });

            // Mid-run R-20 probe: shared_hot_pool() MUST NOT be LIFO-pinned while dual streams run!
            tokio::time::sleep(Duration::from_millis(120)).await;
            let probe_t0 = Instant::now();
            let probe_val = shared_hot_pool().install(|| 42u32);
            let probe_ms = probe_t0.elapsed().as_secs_f64() * 1000.0;
            assert_eq!(probe_val, 42);
            assert!(
                probe_ms < 50.0,
                "R-20 violation: shared_hot_pool() stalled during sustained dual-stream dispatch: {probe_ms:.2}ms"
            );

            let _ = b_task.await;
            let _ = t_task.await;
            // Wait ~15 ms so the final `titan-eu` frame (seq=5) has been popped from `of_rx`
            // and is actively IN-FLIGHT on `shared_hot_pool()` (~55 ms of work remaining!) when
            // `EndOfStream` arrives (avoiding biased block_feed EOS preempting unread `of_rx`)!
            tokio::time::sleep(Duration::from_millis(15)).await;
            let _ = block_tx
                .send(BlockEvent::EndOfStream {
                    reason: "dual_stream_done".into(),
                })
                .await;
            drop(block_tx);
            drop(of_tx);
        });

        let mut core = SearcherCore {
            entry_mode: EntryMode::Live,
            safety_config: mk_safety_config(),
            clock: Arc::clone(&clock),
            snapshots,
            r2_overlay,
            block_pricer: Box::new(ZeroCopyOverlayCarryPricer),
            block_feed: Box::new(ChannelBlockFeed {
                rx: block_rx,
                epoch: AtomicU64::new(0),
            }),
            orderflow_feed: Box::new(ChannelOrderflowFeed {
                rx: of_rx,
                stopped: AtomicBool::new(false),
            }),
            wave_sink: Arc::new(MockWaveSink {
                tag: AtomicUsize::new(0),
            }),
            telemetry: Arc::clone(&telemetry) as Arc<dyn TelemetryAndJournal>,
        };

        let summary = core
            .run_until_complete_with_shared_evaluator(Arc::clone(&evaluator))
            .await
            .expect("live dual-stream dispatch run must succeed");
        producer.await.expect("producer joined");

        assert_eq!(summary.shutdown_phases, ShutdownPhase::ORDERED_SEQUENCE.to_vec());
        assert_eq!(
            summary.dispatched_by_source.get(&OpportunitySource::StateStream).copied(),
            Some(frames_per_stream * 2),
            "all 10 dual-stream frames (5 bombora + 5 titan-eu) must complete and drain before shutdown"
        );
        assert_eq!(
            evaluator.bombora_max_active.load(Ordering::Acquire),
            1,
            "bombora per-stream concurrency MUST stay strictly <= 1"
        );
        assert_eq!(
            evaluator.titan_max_active.load(Ordering::Acquire),
            1,
            "titan-eu per-stream concurrency MUST stay strictly <= 1"
        );
        assert_eq!(
            evaluator.max_total_ss_active.load(Ordering::Acquire),
            2,
            "bombora & titan-eu MUST overlap concurrently on shared_hot_pool() without blocking each other!"
        );

        let recs = evaluator
            .records
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone();
        assert_eq!(recs.len(), (frames_per_stream * 2) as usize);
        let mut queue_ms_samples: Vec<u64> = Vec::new();
        for rec in &recs {
            assert!(
                rec.on_hot_pool,
                "frame {}:{} MUST coordinate on mev-coord-* and enter mev-hot-* for bounded HOT_POOL work!",
                rec.stream, rec.seq
            );
            assert!(
                !rec.cancelled,
                "ZERO cross-stream cancellations allowed! {}:{} was cancelled!",
                rec.stream, rec.seq
            );
            queue_ms_samples.push(rec.queue_ms);
        }
        queue_ms_samples.sort_unstable();
        let p50_q = queue_ms_samples[queue_ms_samples.len() / 2];
        let max_q = queue_ms_samples.last().copied().unwrap_or(0);
        assert!(
            p50_q < 5 && max_q < 15,
            "dual-stream live queueMs too high (p50={p50_q}ms, max={max_q}ms, samples={queue_ms_samples:?})"
        );

        // Verify clean 5-step shutdown flushed EVERY lifecycle record & manifest (`clean=true, flushErrors=0`)!
        let manifest = verify_run_artifacts_manifest(&dir)
            .expect("manifest must verify cleanly after async EOF drain");
        assert!(!manifest.had_gap);
        assert!(manifest.flush_errors.is_empty());
        assert!(manifest.orderflow_journal.clean);

        let live_log = std::fs::read_to_string(dir.join("live.log")).expect("read live.log");
        let b_lines = live_log.lines().filter(|l| l.contains("stream=bombora")).count();
        let t_lines = live_log.lines().filter(|l| l.contains("stream=titan-eu")).count();
        assert_eq!(b_lines, frames_per_stream as usize);
        assert_eq!(t_lines, frames_per_stream as usize);

        let frames_jsonl = std::fs::read_to_string(dir.join("state-stream-frames.jsonl"))
            .expect("read state-stream-frames.jsonl");
        let lc_count = frames_jsonl
            .lines()
            .filter(|l| l.contains("\"type\":\"frame_lifecycle\""))
            .count();
        assert_eq!(lc_count, (frames_per_stream * 2) as usize);
        assert!(
            frames_jsonl.contains("\"type\":\"recorder_close\""),
            "recorder_close must be written after all in-flight frames drained"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn c8_part3_r29_blockscan_nonblocking_head_cancel_and_mev_share_mempool_flood_never_starve_state_stream(
    ) {
        let _hot_test_guard = crate::HOT_POOL_TEST_LOCK.lock().await;
        use mev_contracts::SystemClock;

        let clock: Arc<dyn RuntimeClock> = Arc::new(SystemClock);
        let topo = StaticTopology::build(1, "c8-r29-fp", B256::repeat_byte(0xc9), Vec::new());
        let init = mk_snap_at(Arc::clone(&topo), 600, 0x10, 0, 0);
        let snapshots = Arc::new(BlockSnapshotStore::new(init));
        let r2_overlay = Arc::new(R2OverlayCoordinator::new(Arc::clone(&snapshots)));

        struct R29FloodEvaluator {
            block_scan_started: AtomicUsize,
            block_scan_cancelled: AtomicUsize,
            mev_share_active: AtomicUsize,
            mev_share_max_active: AtomicUsize,
            mev_share_completed: AtomicUsize,
            mempool_ran_while_ss_active: AtomicUsize,
            mempool_ran_total: AtomicUsize,
            ss_active: AtomicUsize,
            ss_queue_ms: Mutex<Vec<u64>>,
            ss_cancelled_on_new_head: AtomicUsize,
        }

        impl OpportunityEvaluator for R29FloodEvaluator {
            fn evaluate_opportunity_task(
                &self,
                task: &OpportunityTask,
                ctx: &OpportunityEvalContext<'_>,
            ) -> Result<OpportunityEvalOutcome, String> {
                match task.source {
                    OpportunitySource::BlockScan => {
                        self.block_scan_started.fetch_add(1, Ordering::AcqRel);
                        let dl = Instant::now() + Duration::from_millis(120);
                        while Instant::now() < dl {
                            if task.cancel_token.load(Ordering::Acquire) {
                                self.block_scan_cancelled.fetch_add(1, Ordering::AcqRel);
                                return Ok(OpportunityEvalOutcome {
                                    evaluated: false,
                                    skipped_cancelled: true,
                                    waves_submitted: 0,
                                    reason: Some("cancelled_on_new_head".to_string()),
                                });
                            }
                            std::thread::sleep(Duration::from_millis(2));
                        }
                        Ok(OpportunityEvalOutcome {
                            evaluated: true,
                            skipped_cancelled: false,
                            waves_submitted: 0,
                            reason: None,
                        })
                    }
                    OpportunitySource::StateStream => {
                        let q_ms = ctx.clock.now_unix_ms().saturating_sub(task.received_at_ms);
                        self.ss_queue_ms
                            .lock()
                            .unwrap_or_else(|p| p.into_inner())
                            .push(q_ms);
                        self.ss_active.fetch_add(1, Ordering::AcqRel);
                        let dl = Instant::now() + Duration::from_millis(60);
                        let mut cancelled = false;
                        while Instant::now() < dl {
                            if task.cancel_token.load(Ordering::Acquire) {
                                cancelled = true;
                                break;
                            }
                            std::thread::sleep(Duration::from_millis(2));
                        }
                        self.ss_active.fetch_sub(1, Ordering::AcqRel);
                        if cancelled {
                            self.ss_cancelled_on_new_head.fetch_add(1, Ordering::AcqRel);
                        }
                        Ok(OpportunityEvalOutcome {
                            evaluated: !cancelled,
                            skipped_cancelled: cancelled,
                            waves_submitted: 0,
                            reason: cancelled.then(|| "cancelled_on_new_head".to_string()),
                        })
                    }
                    OpportunitySource::MevShare => {
                        let cur = self.mev_share_active.fetch_add(1, Ordering::AcqRel) + 1;
                        self.mev_share_max_active.fetch_max(cur, Ordering::AcqRel);
                        std::thread::sleep(Duration::from_millis(15));
                        self.mev_share_active.fetch_sub(1, Ordering::AcqRel);
                        self.mev_share_completed.fetch_add(1, Ordering::AcqRel);
                        Ok(OpportunityEvalOutcome {
                            evaluated: true,
                            skipped_cancelled: false,
                            waves_submitted: 0,
                            reason: None,
                        })
                    }
                    OpportunitySource::PublicMempool
                    | OpportunitySource::MevBlocker
                    | OpportunitySource::Claim => {
                        self.mempool_ran_total.fetch_add(1, Ordering::AcqRel);
                        if self.ss_active.load(Ordering::Acquire) > 0 {
                            self.mempool_ran_while_ss_active
                                .fetch_add(1, Ordering::AcqRel);
                        }
                        std::thread::sleep(Duration::from_millis(5));
                        Ok(OpportunityEvalOutcome {
                            evaluated: true,
                            skipped_cancelled: false,
                            waves_submitted: 0,
                            reason: None,
                        })
                    }
                    OpportunitySource::Servo => Ok(OpportunityEvalOutcome {
                        evaluated: true,
                        skipped_cancelled: false,
                        waves_submitted: 0,
                        reason: None,
                    }),
                }
            }
        }

        let evaluator = Arc::new(R29FloodEvaluator {
            block_scan_started: AtomicUsize::new(0),
            block_scan_cancelled: AtomicUsize::new(0),
            mev_share_active: AtomicUsize::new(0),
            mev_share_max_active: AtomicUsize::new(0),
            mev_share_completed: AtomicUsize::new(0),
            mempool_ran_while_ss_active: AtomicUsize::new(0),
            mempool_ran_total: AtomicUsize::new(0),
            ss_active: AtomicUsize::new(0),
            ss_queue_ms: Mutex::new(Vec::new()),
            ss_cancelled_on_new_head: AtomicUsize::new(0),
        });

        let (block_tx, block_rx) = mpsc::channel::<BlockEvent>(16);
        let (of_tx, of_rx) = mpsc::channel::<OrderflowEvent>(256);
        let clk = Arc::clone(&clock);
        let producer = tokio::spawn(async move {
            // 1. Emit Block 601 (spawns slow 120 ms BlockScan non-blockingly!).
            let _ = block_tx
                .send(BlockEvent::NewHead {
                    header: mk_header(601, 0x21, 0x10),
                    source: BlockFeedSource::BeaconSse,
                    execution_epoch: 1,
                    received_at_ms: clk.now_unix_ms(),
                })
                .await;
            tokio::time::sleep(Duration::from_millis(10)).await;

            // 2. IMMEDIATELY while slow 120ms BlockScan is running, emit StateStream frame!
            //    It MUST start with queueMs < 5 ms (NOT blocked 120ms behind BlockScan!).
            let _ = of_tx
                .send(mk_ss_orderflow_event("bombora", 1, 602, clk.now_unix_ms()))
                .await;
            // Simultaneously flood MevShare (Tier 1) and 40 PublicMempool (Tier 2) events while
            // StateStream is actively running!
            for seq in 1..=10u64 {
                let _ = of_tx
                    .send(OrderflowEvent {
                        stream_kind: OrderflowStreamKind::MevShare,
                        stream_name: "mev-share".into(),
                        tier: HotPoolTier::HighPriority,
                        connection_epoch: 1,
                        seq,
                        target_block: Some(602),
                        received_at_ms: clk.now_unix_ms(),
                        payload: OrderflowPayload::MevShare {
                            hint_hash: B256::repeat_byte(seq as u8),
                            logs_json: "[]".into(),
                        },
                        cancel_token: Arc::new(AtomicBool::new(false)),
                    })
                    .await;
            }
            for seq in 1..=40u64 {
                let _ = of_tx
                    .send(OrderflowEvent {
                        stream_kind: OrderflowStreamKind::PublicMempool,
                        stream_name: "public-mempool".into(),
                        tier: HotPoolTier::BestEffortMempool,
                        connection_epoch: 1,
                        seq,
                        target_block: Some(602),
                        received_at_ms: clk.now_unix_ms(),
                        payload: OrderflowPayload::PublicMempool {
                            tx_hash: B256::repeat_byte((seq & 0xff) as u8),
                            from: Address::repeat_byte(0x01),
                            to: Some(POOL_A),
                            raw_tx: Bytes::from_static(&[0x02, 0xf8]),
                        },
                        cancel_token: Arc::new(AtomicBool::new(false)),
                    })
                    .await;
            }

            // 3. After 20 ms (while BlockScan(601) AND StateStream(601) are still active),
            //    emit NewHead(602) -> MUST cancel old-block BlockScan & StateStream in < 1 ms!
            tokio::time::sleep(Duration::from_millis(20)).await;
            let _ = block_tx
                .send(BlockEvent::NewHead {
                    header: mk_header(602, 0x22, 0x21),
                    source: BlockFeedSource::BeaconSse,
                    execution_epoch: 2,
                    received_at_ms: clk.now_unix_ms(),
                })
                .await;
            tokio::time::sleep(Duration::from_millis(10)).await;

            // 4. Emit H+1 StateStream frame for Block 602 while BlockScan(602) runs -> queueMs < 5 ms!
            let _ = of_tx
                .send(mk_ss_orderflow_event("titan-eu", 1, 603, clk.now_unix_ms()))
                .await;
            tokio::time::sleep(Duration::from_millis(80)).await;

            let _ = block_tx
                .send(BlockEvent::EndOfStream {
                    reason: "r29_done".into(),
                })
                .await;
            drop(block_tx);
            drop(of_tx);
        });

        let mut core = SearcherCore {
            entry_mode: EntryMode::Live,
            safety_config: mk_safety_config(),
            clock,
            snapshots,
            r2_overlay,
            block_pricer: Box::new(ZeroCopyOverlayCarryPricer),
            block_feed: Box::new(ChannelBlockFeed {
                rx: block_rx,
                epoch: AtomicU64::new(0),
            }),
            orderflow_feed: Box::new(ChannelOrderflowFeed {
                rx: of_rx,
                stopped: AtomicBool::new(false),
            }),
            wave_sink: Arc::new(MockWaveSink {
                tag: AtomicUsize::new(0),
            }),
            telemetry: Arc::new(MockTelemetry::default()),
        };

        let _summary = core
            .run_until_complete_with_shared_evaluator(Arc::clone(&evaluator))
            .await
            .expect("R-29 live flood run must succeed");
        producer.await.expect("producer joined");

        let q_samples = evaluator
            .ss_queue_ms
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone();
        assert_eq!(q_samples.len(), 2, "both StateStream frames must run");
        for &q in &q_samples {
            assert!(
                q < 15,
                "StateStream frame MUST NOT block behind 120ms BlockScan or MevShare/Mempool flood: queueMs={q}ms (all={q_samples:?})"
            );
        }
        assert!(
            evaluator.block_scan_cancelled.load(Ordering::Acquire) >= 1,
            "NewHead(602) MUST cancel stale BlockScan(601) in < 1 ms!"
        );
        assert!(
            evaluator.ss_cancelled_on_new_head.load(Ordering::Acquire) >= 1,
            "NewHead(602) MUST cancel stale StateStream(601) in < 1 ms!"
        );
        assert!(
            evaluator.mev_share_max_active.load(Ordering::Acquire) <= 1,
            "MevShare per-source in-flight concurrency MUST stay <= 1!"
        );
        assert_eq!(
            evaluator.mempool_ran_while_ss_active.load(Ordering::Acquire),
            0,
            "R-29 VIOLATION: PublicMempool MUST drop immediately whenever StateStream is active!"
        );
        assert!(
            evaluator.mempool_ran_total.load(Ordering::Acquire) < 40,
            "R-29 VIOLATION: PublicMempool burst was not non-blockingly dropped while StateStream was active!"
        );

        // Also verify R-29 non-blocking BestEffortMempool drop when `shared_hot_pool_dispatcher()`
        // permits are saturated (even with StateStream idle) completes in microseconds!
        let max_be = shared_hot_pool_dispatcher().config().best_effort_max_in_flight;
        let mut held_permits = Vec::new();
        for _ in 0..max_be {
            if let Ok(p) = shared_hot_pool_dispatcher().try_acquire(HotPoolTier::BestEffortMempool)
            {
                held_permits.push(p);
            }
        }
        assert_eq!(held_permits.len(), max_be);
        let init_sat = mk_snap_at(Arc::clone(&topo), 650, 0x31, 1, 1);
        let snaps_sat = Arc::new(BlockSnapshotStore::new(Arc::clone(&init_sat)));
        let r2_sat = Arc::new(R2OverlayCoordinator::new(Arc::clone(&snaps_sat)));
        let sat_ran = Arc::new(AtomicUsize::new(0));
        struct CountingEval(Arc<AtomicUsize>);
        impl OpportunityEvaluator for CountingEval {
            fn evaluate_opportunity_task(
                &self,
                _task: &OpportunityTask,
                _ctx: &OpportunityEvalContext<'_>,
            ) -> Result<OpportunityEvalOutcome, String> {
                self.0.fetch_add(1, Ordering::AcqRel);
                Ok(OpportunityEvalOutcome {
                    evaluated: true,
                    skipped_cancelled: false,
                    waves_submitted: 0,
                    reason: None,
                })
            }
        }
        let sat_rt = SharedEvalRuntime {
            entry_mode: EntryMode::Live,
            clock: Arc::new(SystemClock),
            r2_overlay: r2_sat,
            wave_sink: Arc::new(MockWaveSink {
                tag: AtomicUsize::new(0),
            }),
            telemetry: Arc::new(MockTelemetry::default()),
        };
        let sat_disp = UnifiedEvalDispatcher::new_concurrent(
            sat_rt,
            Arc::new(CountingEval(Arc::clone(&sat_ran))),
        );
        let drop_t0 = Instant::now();
        for seq in 1..=20u64 {
            let ev = OrderflowEvent {
                stream_kind: OrderflowStreamKind::PublicMempool,
                stream_name: "public-mempool".into(),
                tier: HotPoolTier::BestEffortMempool,
                connection_epoch: 1,
                seq,
                target_block: Some(651),
                received_at_ms: 1_798_500_000_000,
                payload: OrderflowPayload::PublicMempool {
                    tx_hash: B256::repeat_byte(seq as u8),
                    from: Address::repeat_byte(0x01),
                    to: Some(POOL_A),
                    raw_tx: Bytes::from_static(&[0x02, 0xf8]),
                },
                cancel_token: Arc::new(AtomicBool::new(false)),
            };
            let task = SearcherCore::normalize_orderflow_event(seq, ev, Arc::clone(&init_sat), true)
                .expect("normalize mempool task");
            sat_disp.dispatch_task(task);
        }
        let drop_elapsed = drop_t0.elapsed();
        drop(held_permits);
        sat_disp.drain_all_on_eof().await;
        assert_eq!(
            sat_ran.load(Ordering::Acquire),
            0,
            "R-29 VIOLATION: BestEffortMempool MUST drop immediately when HOT_POOL permits are exhausted!"
        );
        assert_eq!(sat_disp.best_effort_dropped_r29(), 20);
        assert_eq!(sat_disp.best_effort_metrics().mempool_dropped_r29, 20);
        assert_eq!(sat_disp.best_effort_metrics().claim_dropped_r29, 0);
        assert!(
            drop_elapsed < Duration::from_millis(5),
            "R-29 drop path must be non-blocking (< 500ns/task), took {drop_elapsed:?} for 20 tasks"
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn c8_part3_sigterm_future_drop_drains_hot_pool_before_ordered_shutdown_and_wall1x_drains_cleanly(
    ) {
        let _hot_test_guard = crate::HOT_POOL_TEST_LOCK.lock().await;
        use crate::telemetry::{
            verify_run_artifacts_manifest, FrameCompletionRecord, StateStreamEvalOutcome,
            StateStreamLogRecord, UnifiedTelemetryConfig, UnifiedTelemetrySink,
        };
        use mev_contracts::{RebasedWall1xClock, RecordedEvaluationFacts, SystemClock};

        // Part A: Simulated SIGTERM dropping `run_until_complete_with_shared_evaluator` mid-flight
        // MUST cancel active tokens and drain ALL in-flight HOT_POOL tasks BEFORE ordered shutdown
        // flushes journals & SQLite (`clean=true, flushErrors=0`)!
        let dir = std::env::temp_dir().join(format!(
            "mev_c8_part3_sigterm_drain_{}_{}",
            std::process::id(),
            SystemClock.now_unix_ms()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("mkdir sigterm dir");

        let clock: Arc<dyn RuntimeClock> = Arc::new(SystemClock);
        let mut tcfg = UnifiedTelemetryConfig::full_for_entry_mode(
            EntryMode::Live,
            RunDirContract::from_run_dir(&dir),
            Arc::clone(&clock),
            "c8-part3-sigterm-drain".to_string(),
            1,
        );
        tcfg.enable_flight_recorder_bin = false;
        let telemetry =
            Arc::new(UnifiedTelemetrySink::open_with_config(tcfg).expect("open telemetry sink"));

        let topo = StaticTopology::build(1, "c8-sigterm-fp", B256::repeat_byte(0xca), Vec::new());
        let init = mk_snap_at(Arc::clone(&topo), 700, 0x10, 0, 0);
        let snapshots = Arc::new(BlockSnapshotStore::new(init));
        let r2_overlay = Arc::new(R2OverlayCoordinator::new(Arc::clone(&snapshots)));

        struct SlowCancelAwareEvaluator {
            telemetry: Arc<UnifiedTelemetrySink>,
            started: AtomicUsize,
            finished: AtomicUsize,
            in_flight_now: AtomicUsize,
            trace_seq: AtomicU64,
        }

        impl OpportunityEvaluator for SlowCancelAwareEvaluator {
            fn evaluate_opportunity_task(
                &self,
                task: &OpportunityTask,
                ctx: &OpportunityEvalContext<'_>,
            ) -> Result<OpportunityEvalOutcome, String> {
                if task.source != OpportunitySource::StateStream {
                    return Ok(OpportunityEvalOutcome {
                        evaluated: true,
                        skipped_cancelled: false,
                        waves_submitted: 0,
                        reason: None,
                    });
                }
                self.in_flight_now.fetch_add(1, Ordering::AcqRel);
                self.started.fetch_add(1, Ordering::AcqRel);
                let eval_started_at_ms = ctx.clock.now_unix_ms();
                let dl = Instant::now() + Duration::from_millis(500);
                let mut cancelled = false;
                while Instant::now() < dl {
                    if task.cancel_token.load(Ordering::Acquire) {
                        cancelled = true;
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(2));
                }
                let seq = match task.victim_context.as_ref() {
                    Some(OrderflowPayload::StateStream(fr)) => fr.seq,
                    _ => task.task_id,
                };
                let trace_id = self.trace_seq.fetch_add(1, Ordering::Relaxed) as i64;
                self.telemetry.record_state_stream_frame_complete(&FrameCompletionRecord {
                    trace_id,
                    stream_name: task.stream_name.clone(),
                    connection_epoch: 1,
                    seq,
                    target_block: task.target_block.unwrap_or(702),
                    parent_block: task.block_snapshot.block_number,
                    parent_block_hash: format!("{:#x}", task.block_snapshot.block_hash),
                    is_hot_frame: true,
                    used_frozen_closure: true,
                    log_record: StateStreamLogRecord {
                        stream_name: task.stream_name.clone(),
                        connection_epoch: 1,
                        target_block: task.target_block.unwrap_or(702),
                        seq,
                        outcome: if cancelled {
                            StateStreamEvalOutcome::DeadlineOrAborted
                        } else {
                            StateStreamEvalOutcome::NoOverlayCycles
                        },
                        venues: 1,
                        slots: 1,
                        probed: 1,
                        cycles: 0,
                        r2_cap: 0,
                        r2_ms: 1.0,
                        enum_ms: 1.0,
                        r3a_ms: 0.0,
                        r3a_build_ms: 0.0,
                        r3a_rust_ms: 0.0,
                        total_ms: 2.0,
                        closure_fallback: false,
                        received_at_ms: task.received_at_ms,
                        queued_at_ms: task.received_at_ms,
                        eval_started_at_ms,
                        first_wave_ready_at_ms: None,
                        r2_cache_hit: Some(0),
                        r2_wit_hit: Some(0),
                        r2_dirty: Some(1),
                        r2_loc_hit: None,
                        r2_loc_ms: None,
                        r3a_trials: Some(0),
                        best_gross_wei: None,
                        gas_used: None,
                        reason: cancelled.then(|| "cancelled_on_sigterm".to_string()),
                    },
                    recording_facts: RecordedEvaluationFacts {
                        r2_quotes: Vec::new(),
                        enum_table: None,
                        enum_candidates: Vec::new(),
                        cycle_executions: Vec::new(),
                        compilation: None,
                        self_heal: None,
                    },
                    disposition: None,
                    callback_emit_to_ts_enter_ms: None,
                    shadow_record: None,
                })?;
                self.in_flight_now.fetch_sub(1, Ordering::AcqRel);
                self.finished.fetch_add(1, Ordering::AcqRel);
                Ok(OpportunityEvalOutcome {
                    evaluated: !cancelled,
                    skipped_cancelled: cancelled,
                    waves_submitted: 0,
                    reason: cancelled.then(|| "cancelled_on_sigterm".to_string()),
                })
            }
        }

        let evaluator = Arc::new(SlowCancelAwareEvaluator {
            telemetry: Arc::clone(&telemetry),
            started: AtomicUsize::new(0),
            finished: AtomicUsize::new(0),
            in_flight_now: AtomicUsize::new(0),
            trace_seq: AtomicU64::new(1),
        });

        let (block_tx, block_rx) = mpsc::channel::<BlockEvent>(16);
        let (of_tx, of_rx) = mpsc::channel::<OrderflowEvent>(16);
        let (sigterm_tx, mut sigterm_rx) = tokio::sync::oneshot::channel::<()>();

        let eval_watch = Arc::clone(&evaluator);
        let clk_prod = Arc::clone(&clock);
        let prod = tokio::spawn(async move {
            let _ = block_tx
                .send(BlockEvent::NewHead {
                    header: mk_header(701, 0x21, 0x10),
                    source: BlockFeedSource::BeaconSse,
                    execution_epoch: 1,
                    received_at_ms: clk_prod.now_unix_ms(),
                })
                .await;
            tokio::time::sleep(Duration::from_millis(15)).await;
            let _ = of_tx
                .send(mk_ss_orderflow_event("bombora", 1, 702, clk_prod.now_unix_ms()))
                .await;
            let _ = of_tx
                .send(mk_ss_orderflow_event("titan-eu", 1, 702, clk_prod.now_unix_ms()))
                .await;
            // Wait until BOTH streams are actively running inside `shared_hot_pool()`!
            let dl = Instant::now() + Duration::from_secs(2);
            while eval_watch.started.load(Ordering::Acquire) < 2 && Instant::now() < dl {
                tokio::time::sleep(Duration::from_millis(2)).await;
            }
            assert_eq!(eval_watch.started.load(Ordering::Acquire), 2);
            // Fire simulated SIGTERM (drops SearcherCore future mid-evaluation)!
            let _ = sigterm_tx.send(());
            // Keep channels open so SearcherCore wouldn't exit on its own.
            tokio::time::sleep(Duration::from_millis(200)).await;
            drop(block_tx);
            drop(of_tx);
        });

        let mut core = SearcherCore {
            entry_mode: EntryMode::Live,
            safety_config: mk_safety_config(),
            clock: Arc::clone(&clock),
            snapshots,
            r2_overlay,
            block_pricer: Box::new(ZeroCopyOverlayCarryPricer),
            block_feed: Box::new(ChannelBlockFeed {
                rx: block_rx,
                epoch: AtomicU64::new(0),
            }),
            orderflow_feed: Box::new(ChannelOrderflowFeed {
                rx: of_rx,
                stopped: AtomicBool::new(false),
            }),
            wave_sink: Arc::new(MockWaveSink {
                tag: AtomicUsize::new(0),
            }),
            telemetry: Arc::clone(&telemetry) as Arc<dyn TelemetryAndJournal>,
        };

        let drop_t0 = Instant::now();
        {
            let workload = core.run_until_complete_with_shared_evaluator(Arc::clone(&evaluator));
            tokio::pin!(workload);
            tokio::select! {
                biased;
                _ = &mut sigterm_rx => {
                    // Dropping `workload` at block exit triggers `LiveDispatchShutdownGuard::drop`!
                }
                res = &mut workload => {
                    panic!("expected SIGTERM branch before workload completion, got {res:?}");
                }
            }
        }
        let drain_elapsed = drop_t0.elapsed();
        assert_eq!(
            evaluator.in_flight_now.load(Ordering::Acquire),
            0,
            "LiveDispatchShutdownGuard MUST drain ALL in-flight HOT_POOL tasks before returning!"
        );
        assert_eq!(
            evaluator.finished.load(Ordering::Acquire),
            2,
            "BOTH bombora & titan-eu in-flight tasks must finish writing lifecycle before shutdown!"
        );
        assert!(
            drain_elapsed < Duration::from_millis(450),
            "SIGTERM cancel+drain took too long (did not cancel 500ms tasks!): {drain_elapsed:?}"
        );

        let report = telemetry
            .execute_ordered_shutdown_with_hooks(false, || {}, |_| Ok(()))
            .expect("Stage 6.5.4 ordered shutdown after SIGTERM drain must succeed");
        assert!(!report.had_gap);
        assert!(report.flush_errors.is_empty());
        assert!(report.orderflow_receipt.as_ref().is_some_and(|r| r.clean));
        verify_run_artifacts_manifest(&dir).expect("manifest verifies cleanly after SIGTERM");

        let live_log = std::fs::read_to_string(dir.join("live.log")).expect("read live.log");
        assert!(live_log.contains("stream=bombora"));
        assert!(live_log.contains("stream=titan-eu"));
        let _ = prod.await;
        let _ = std::fs::remove_dir_all(&dir);

        // Part B: ReplayTimingMode::Wall1x opt-in async HOT_POOL dispatch drains cleanly before EOF!
        let wall_clock: Arc<dyn RuntimeClock> = Arc::new(RebasedWall1xClock::new(1_798_400_000_000, 100));
        let init_w = mk_snap_at(Arc::clone(&topo), 800, 0x10, 0, 0);
        let snaps_w = Arc::new(BlockSnapshotStore::new(init_w));
        let r2_w = Arc::new(R2OverlayCoordinator::new(Arc::clone(&snaps_w)));
        let wall_counter = Arc::new(AtomicUsize::new(0));
        struct Wall1xEval(Arc<AtomicUsize>);
        impl OpportunityEvaluator for Wall1xEval {
            fn evaluate_opportunity_task(
                &self,
                task: &OpportunityTask,
                _ctx: &OpportunityEvalContext<'_>,
            ) -> Result<OpportunityEvalOutcome, String> {
                if task.source == OpportunitySource::StateStream {
                    std::thread::sleep(Duration::from_millis(25));
                    self.0.fetch_add(1, Ordering::AcqRel);
                }
                Ok(OpportunityEvalOutcome {
                    evaluated: true,
                    skipped_cancelled: false,
                    waves_submitted: 0,
                    reason: None,
                })
            }
        }
        let mut core_w = SearcherCore {
            entry_mode: EntryMode::Replay,
            safety_config: mk_safety_config(),
            clock: Arc::clone(&wall_clock),
            snapshots: snaps_w,
            r2_overlay: r2_w,
            block_pricer: Box::new(ZeroCopyOverlayCarryPricer),
            block_feed: Box::new(ReadyQueueBlockFeed {
                events: VecDeque::from(vec![
                    BlockEvent::NewHead {
                        header: mk_header(801, 0x21, 0x10),
                        source: BlockFeedSource::ReplayDisk,
                        execution_epoch: 1,
                        received_at_ms: wall_clock.now_unix_ms(),
                    },
                    BlockEvent::EndOfStream {
                        reason: "wall1x_done".into(),
                    },
                ]),
                yield_before_pop: false,
                epoch: AtomicU64::new(0),
            }),
            orderflow_feed: Box::new(ReadyQueueOrderflowFeed {
                events: VecDeque::from(vec![
                    mk_ss_orderflow_event("bombora", 1, 802, wall_clock.now_unix_ms()),
                    mk_ss_orderflow_event("titan-eu", 1, 802, wall_clock.now_unix_ms()),
                ]),
                stopped: AtomicBool::new(false),
            }),
            wave_sink: Arc::new(MockWaveSink {
                tag: AtomicUsize::new(0),
            }),
            telemetry: Arc::new(MockTelemetry::default()),
        };
        let wall_sum = core_w
            .run_until_complete_with_shared_evaluator_with_dispatch_mode(
                Arc::new(Wall1xEval(Arc::clone(&wall_counter))),
                true,
            )
            .await
            .expect("Wall1x async dispatch must drain cleanly");
        assert_eq!(wall_counter.load(Ordering::Acquire), 2);
        assert_eq!(
            wall_sum
                .dispatched_by_source
                .get(&OpportunitySource::StateStream)
                .copied(),
            Some(2)
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn p0_3_mev_share_distinct_victims_fifo_all_execute_with_dedup_overflow_and_epoch_prune()
    {
        let _hot_test_guard = crate::HOT_POOL_TEST_LOCK.lock().await;
        use mev_contracts::SystemClock;

        let topo = StaticTopology::build(1, "p0-3-ms-fifo", B256::repeat_byte(0xd1), Vec::new());

        // Part A: 3 distinct MevShare victims A, B, C arriving concurrently (plus duplicate B2!)
        // ALL execute in strict FIFO order [A, B, C] (B is NEVER overwritten by C, duplicate B2
        // is skipped without counting as capacity overflow, max active concurrency <= 1).
        let snap_a = mk_snap_at(Arc::clone(&topo), 900, 0x10, 1, 1);
        let snaps_a = Arc::new(BlockSnapshotStore::new(Arc::clone(&snap_a)));
        let r2_a = Arc::new(R2OverlayCoordinator::new(Arc::clone(&snaps_a)));

        struct GatedMevShareEval {
            first_started: AtomicBool,
            release_first: AtomicBool,
            active: AtomicUsize,
            max_active: AtomicUsize,
            executed_hashes: Mutex<Vec<B256>>,
        }

        impl OpportunityEvaluator for GatedMevShareEval {
            fn evaluate_opportunity_task(
                &self,
                task: &OpportunityTask,
                _ctx: &OpportunityEvalContext<'_>,
            ) -> Result<OpportunityEvalOutcome, String> {
                let cur = self.active.fetch_add(1, Ordering::AcqRel) + 1;
                self.max_active.fetch_max(cur, Ordering::AcqRel);
                let hash = match task.victim_context.as_ref() {
                    Some(OrderflowPayload::MevShare { hint_hash, .. }) => *hint_hash,
                    _ => B256::ZERO,
                };
                if !self.first_started.swap(true, Ordering::AcqRel) {
                    let dl = Instant::now() + Duration::from_secs(2);
                    while !self.release_first.load(Ordering::Acquire) && Instant::now() < dl {
                        std::thread::sleep(Duration::from_millis(1));
                    }
                }
                self.executed_hashes
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .push(hash);
                self.active.fetch_sub(1, Ordering::AcqRel);
                Ok(OpportunityEvalOutcome {
                    evaluated: true,
                    skipped_cancelled: false,
                    waves_submitted: 0,
                    reason: None,
                })
            }
        }

        let eval_a = Arc::new(GatedMevShareEval {
            first_started: AtomicBool::new(false),
            release_first: AtomicBool::new(false),
            active: AtomicUsize::new(0),
            max_active: AtomicUsize::new(0),
            executed_hashes: Mutex::new(Vec::new()),
        });
        let clock_a: Arc<dyn RuntimeClock> = Arc::new(SystemClock);
        let rt_a = SharedEvalRuntime {
            entry_mode: EntryMode::Live,
            clock: Arc::clone(&clock_a),
            r2_overlay: Arc::clone(&r2_a),
            wave_sink: Arc::new(MockWaveSink {
                tag: AtomicUsize::new(0),
            }),
            telemetry: Arc::new(MockTelemetry::default()),
        };
        let disp_a = UnifiedEvalDispatcher::new_concurrent(rt_a, Arc::clone(&eval_a));

        let mk_ms_task = |id: u64, hash: B256, snap: Arc<BlockSnapshot>, ts: u64| {
            let ev = OrderflowEvent {
                stream_kind: OrderflowStreamKind::MevShare,
                stream_name: "mev-share".into(),
                tier: OrderflowStreamKind::MevShare.hot_pool_tier(),
                connection_epoch: 1,
                seq: id,
                target_block: Some(snap.block_number + 1),
                received_at_ms: ts,
                payload: OrderflowPayload::MevShare {
                    hint_hash: hash,
                    logs_json: "[]".into(),
                },
                cancel_token: Arc::new(AtomicBool::new(false)),
            };
            SearcherCore::normalize_orderflow_event(id, ev, snap, true).expect("normalize ms")
        };

        let hash_a = B256::repeat_byte(0xa1);
        let hash_b = B256::repeat_byte(0xb2);
        let hash_c = B256::repeat_byte(0xc3);
        let now_a = clock_a.now_unix_ms();

        // Dispatch victim A (starts immediately and blocks on `release_first`).
        disp_a.dispatch_task(mk_ms_task(1, hash_a, Arc::clone(&snap_a), now_a));
        let wait_dl = Instant::now() + Duration::from_secs(2);
        while !eval_a.first_started.load(Ordering::Acquire) && Instant::now() < wait_dl {
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
        assert!(eval_a.first_started.load(Ordering::Acquire));

        // While A is actively running, dispatch B, duplicate B2 (same hint_hash), and C!
        let dup_b2 = mk_ms_task(3, hash_b, Arc::clone(&snap_a), now_a);
        let dup_b2_cancel = Arc::clone(&dup_b2.cancel_token);
        disp_a.dispatch_task(mk_ms_task(2, hash_b, Arc::clone(&snap_a), now_a));
        disp_a.dispatch_task(dup_b2);
        disp_a.dispatch_task(mk_ms_task(4, hash_c, Arc::clone(&snap_a), now_a));

        assert!(
            dup_b2_cancel.load(Ordering::Acquire),
            "duplicate queued victim B2 must be deduplicated cleanly"
        );
        assert_eq!(
            disp_a.independent_queue_overflow_dropped(),
            0,
            "deduplication must NOT increment independent_queue_overflow_dropped"
        );

        // Release A and drain!
        eval_a.release_first.store(true, Ordering::Release);
        disp_a.drain_all_on_eof().await;

        let executed_a = eval_a
            .executed_hashes
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone();
        assert_eq!(
            executed_a,
            vec![hash_a, hash_b, hash_c],
            "P0-3 VIOLATION: all 3 distinct MevShare victims [A, B, C] MUST execute in strict FIFO order (B must NOT be overwritten by C)!"
        );
        assert_eq!(
            eval_a.max_active.load(Ordering::Acquire),
            1,
            "MevShare per-source concurrency MUST stay strictly <= 1"
        );

        // Part B: Capacity overflow (cap = 64 -> 1 active + 64 queued + 5 overflow = 70 distinct victims).
        let eval_b = Arc::new(GatedMevShareEval {
            first_started: AtomicBool::new(false),
            release_first: AtomicBool::new(false),
            active: AtomicUsize::new(0),
            max_active: AtomicUsize::new(0),
            executed_hashes: Mutex::new(Vec::new()),
        });
        let rt_b = SharedEvalRuntime {
            entry_mode: EntryMode::Live,
            clock: Arc::clone(&clock_a),
            r2_overlay: Arc::clone(&r2_a),
            wave_sink: Arc::new(MockWaveSink {
                tag: AtomicUsize::new(0),
            }),
            telemetry: Arc::new(MockTelemetry::default()),
        };
        let disp_b = UnifiedEvalDispatcher::new_concurrent(rt_b, Arc::clone(&eval_b));
        let now_b = clock_a.now_unix_ms();
        disp_b.dispatch_task(mk_ms_task(100, B256::from_slice(&[1u8; 32]), Arc::clone(&snap_a), now_b));
        let wait_dl_b = Instant::now() + Duration::from_secs(2);
        while !eval_b.first_started.load(Ordering::Acquire) && Instant::now() < wait_dl_b {
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
        assert!(eval_b.first_started.load(Ordering::Acquire));

        let overflow_count = 5usize;
        for idx in 1..=(DEFAULT_INDEPENDENT_SOURCE_QUEUE_CAP + overflow_count) {
            let mut h = [0u8; 32];
            h[24..32].copy_from_slice(&(idx as u64 + 1000).to_be_bytes());
            disp_b.dispatch_task(mk_ms_task(
                200 + idx as u64,
                B256::from(h),
                Arc::clone(&snap_a),
                now_b,
            ));
        }
        assert_eq!(
            disp_b.independent_queue_overflow_dropped(),
            overflow_count as u64,
            "genuine capacity overflow beyond cap=64 MUST be counted transparently in independent_queue_overflow_dropped"
        );
        eval_b.release_first.store(true, Ordering::Release);
        disp_b.drain_all_on_eof().await;
        let executed_b = eval_b
            .executed_hashes
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .len();
        assert_eq!(executed_b, 1 + DEFAULT_INDEPENDENT_SOURCE_QUEUE_CAP);

        // Part C: Expired-deadline pruning on pop + cancel_old_epoch_tasks drains queued entries cleanly!
        let vclock = Arc::new(VirtualClock::new(1_798_600_000_000));
        let eval_c = Arc::new(GatedMevShareEval {
            first_started: AtomicBool::new(false),
            release_first: AtomicBool::new(false),
            active: AtomicUsize::new(0),
            max_active: AtomicUsize::new(0),
            executed_hashes: Mutex::new(Vec::new()),
        });
        let rt_c = SharedEvalRuntime {
            entry_mode: EntryMode::Live,
            clock: Arc::clone(&vclock) as Arc<dyn RuntimeClock>,
            r2_overlay: Arc::clone(&r2_a),
            wave_sink: Arc::new(MockWaveSink {
                tag: AtomicUsize::new(0),
            }),
            telemetry: Arc::new(MockTelemetry::default()),
        };
        let disp_c = UnifiedEvalDispatcher::new_concurrent_with_independent_queue_limits(
            rt_c,
            Arc::clone(&eval_c),
            16,
            100, // 100 ms queue deadline
        );
        let t0 = vclock.now_unix_ms();
        let h_first = B256::repeat_byte(0xe1);
        let h_exp = B256::repeat_byte(0xe2);
        let h_fresh = B256::repeat_byte(0xe3);

        disp_c.dispatch_task(mk_ms_task(1, h_first, Arc::clone(&snap_a), t0));
        let wait_dl_c = Instant::now() + Duration::from_secs(2);
        while !eval_c.first_started.load(Ordering::Acquire) && Instant::now() < wait_dl_c {
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
        let t_exp = mk_ms_task(2, h_exp, Arc::clone(&snap_a), t0);
        let t_exp_cancel = Arc::clone(&t_exp.cancel_token);
        disp_c.dispatch_task(t_exp);

        // Advance VirtualClock past t0 + 100ms so `t_exp` is expired, then queue fresh `h_fresh`!
        vclock.advance_ms(250);
        disp_c.dispatch_task(mk_ms_task(3, h_fresh, Arc::clone(&snap_a), vclock.now_unix_ms()));

        eval_c.release_first.store(true, Ordering::Release);
        disp_c.drain_all_on_eof().await;
        assert!(
            t_exp_cancel.load(Ordering::Acquire),
            "expired queued item must be cancelled & pruned on pop"
        );
        let executed_c = eval_c
            .executed_hashes
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone();
        assert_eq!(executed_c, vec![h_first, h_fresh]);

        // Verify cancel_old_epoch_tasks drains & cancels queued FIFO entries from old epochs cleanly!
        let eval_d = Arc::new(GatedMevShareEval {
            first_started: AtomicBool::new(false),
            release_first: AtomicBool::new(false),
            active: AtomicUsize::new(0),
            max_active: AtomicUsize::new(0),
            executed_hashes: Mutex::new(Vec::new()),
        });
        let rt_d = SharedEvalRuntime {
            entry_mode: EntryMode::Live,
            clock: Arc::clone(&clock_a),
            r2_overlay: Arc::clone(&r2_a),
            wave_sink: Arc::new(MockWaveSink {
                tag: AtomicUsize::new(0),
            }),
            telemetry: Arc::new(MockTelemetry::default()),
        };
        let disp_d = UnifiedEvalDispatcher::new_concurrent(rt_d, Arc::clone(&eval_d));
        let now_d = clock_a.now_unix_ms();
        disp_d.dispatch_task(mk_ms_task(1, B256::repeat_byte(0xf1), Arc::clone(&snap_a), now_d));
        let wait_dl_d = Instant::now() + Duration::from_secs(2);
        while !eval_d.first_started.load(Ordering::Acquire) && Instant::now() < wait_dl_d {
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
        let queued_old = mk_ms_task(2, B256::repeat_byte(0xf2), Arc::clone(&snap_a), now_d);
        let queued_old_cancel = Arc::clone(&queued_old.cancel_token);
        disp_d.dispatch_task(queued_old);
        disp_d.cancel_old_epoch_tasks(2);
        assert!(
            queued_old_cancel.load(Ordering::Acquire),
            "cancel_old_epoch_tasks MUST drain and cancel queued independent FIFO items!"
        );
        eval_d.release_first.store(true, Ordering::Release);
        disp_d.drain_all_on_eof().await;
        assert_eq!(
            eval_d
                .executed_hashes
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .as_slice(),
            &[B256::repeat_byte(0xf1)]
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn p0_3_servo_mev_blocker_and_claim_execute_while_state_stream_active_and_public_mempool_sheds_r29(
    ) {
        let _hot_test_guard = crate::HOT_POOL_TEST_LOCK.lock().await;
        use mev_contracts::SystemClock;

        let clock: Arc<dyn RuntimeClock> = Arc::new(SystemClock);
        let topo = StaticTopology::build(1, "p0-3-indep-ss", B256::repeat_byte(0xd2), Vec::new());
        let init = mk_snap_at(Arc::clone(&topo), 950, 0x10, 0, 0);
        let snapshots = Arc::new(BlockSnapshotStore::new(init));
        let r2_overlay = Arc::new(R2OverlayCoordinator::new(Arc::clone(&snapshots)));

        struct IndependentWhileStateStreamEvaluator {
            ss_started: AtomicBool,
            release_ss: AtomicBool,
            ss_active: AtomicUsize,
            ss_completed: AtomicUsize,
            servo_orders: Mutex<Vec<String>>,
            mev_blocker_hashes: Mutex<Vec<B256>>,
            claim_ids: Mutex<Vec<String>>,
            indep_ran_while_ss_active: AtomicUsize,
            mempool_ran_total: AtomicUsize,
            mempool_ran_while_ss_active: AtomicUsize,
        }

        impl OpportunityEvaluator for IndependentWhileStateStreamEvaluator {
            fn evaluate_opportunity_task(
                &self,
                task: &OpportunityTask,
                _ctx: &OpportunityEvalContext<'_>,
            ) -> Result<OpportunityEvalOutcome, String> {
                match task.source {
                    OpportunitySource::BlockScan => Ok(OpportunityEvalOutcome {
                        evaluated: true,
                        skipped_cancelled: false,
                        waves_submitted: 0,
                        reason: None,
                    }),
                    OpportunitySource::StateStream => {
                        self.ss_active.fetch_add(1, Ordering::AcqRel);
                        self.ss_started.store(true, Ordering::Release);
                        let dl = Instant::now() + Duration::from_secs(3);
                        while !self.release_ss.load(Ordering::Acquire) && Instant::now() < dl {
                            std::thread::sleep(Duration::from_millis(1));
                        }
                        self.ss_active.fetch_sub(1, Ordering::AcqRel);
                        self.ss_completed.fetch_add(1, Ordering::AcqRel);
                        Ok(OpportunityEvalOutcome {
                            evaluated: true,
                            skipped_cancelled: false,
                            waves_submitted: 0,
                            reason: None,
                        })
                    }
                    OpportunitySource::Servo => {
                        if self.ss_active.load(Ordering::Acquire) > 0 {
                            self.indep_ran_while_ss_active
                                .fetch_add(1, Ordering::AcqRel);
                        }
                        if let Some(OrderflowPayload::Servo { order_id, .. }) =
                            task.victim_context.as_ref()
                        {
                            self.servo_orders
                                .lock()
                                .unwrap_or_else(|p| p.into_inner())
                                .push(order_id.clone());
                        }
                        Ok(OpportunityEvalOutcome {
                            evaluated: true,
                            skipped_cancelled: false,
                            waves_submitted: 0,
                            reason: None,
                        })
                    }
                    OpportunitySource::MevBlocker => {
                        assert_eq!(
                            task.tier,
                            HotPoolTier::HighPriority,
                            "P0-3: MevBlocker dispatched via independent FIFO queue must not carry BestEffortMempool tier"
                        );
                        if self.ss_active.load(Ordering::Acquire) > 0 {
                            self.indep_ran_while_ss_active
                                .fetch_add(1, Ordering::AcqRel);
                        }
                        if let Some(OrderflowPayload::MevBlocker { tx_hash, .. }) =
                            task.victim_context.as_ref()
                        {
                            self.mev_blocker_hashes
                                .lock()
                                .unwrap_or_else(|p| p.into_inner())
                                .push(*tx_hash);
                        }
                        Ok(OpportunityEvalOutcome {
                            evaluated: true,
                            skipped_cancelled: false,
                            waves_submitted: 0,
                            reason: None,
                        })
                    }
                    OpportunitySource::Claim => {
                        // C12.2A: Claim shares Tier 2 (`BestEffort`) with `PublicMempool`!
                        assert_eq!(
                            task.tier,
                            HotPoolTier::BestEffortMempool,
                            "C12.2A: Claim shares Tier 2 BestEffortMempool with PublicMempool"
                        );
                        if self.ss_active.load(Ordering::Acquire) > 0 {
                            self.indep_ran_while_ss_active
                                .fetch_add(1, Ordering::AcqRel);
                        }
                        if let Some(OrderflowPayload::Claim { claim_id, .. }) =
                            task.victim_context.as_ref()
                        {
                            self.claim_ids
                                .lock()
                                .unwrap_or_else(|p| p.into_inner())
                                .push(claim_id.clone());
                        }
                        Ok(OpportunityEvalOutcome {
                            evaluated: true,
                            skipped_cancelled: false,
                            waves_submitted: 0,
                            reason: None,
                        })
                    }
                    OpportunitySource::PublicMempool => {
                        self.mempool_ran_total.fetch_add(1, Ordering::AcqRel);
                        if self.ss_active.load(Ordering::Acquire) > 0 {
                            self.mempool_ran_while_ss_active
                                .fetch_add(1, Ordering::AcqRel);
                        }
                        Ok(OpportunityEvalOutcome {
                            evaluated: true,
                            skipped_cancelled: false,
                            waves_submitted: 0,
                            reason: None,
                        })
                    }
                    OpportunitySource::MevShare => Ok(OpportunityEvalOutcome {
                        evaluated: true,
                        skipped_cancelled: false,
                        waves_submitted: 0,
                        reason: None,
                    }),
                }
            }
        }

        let evaluator = Arc::new(IndependentWhileStateStreamEvaluator {
            ss_started: AtomicBool::new(false),
            release_ss: AtomicBool::new(false),
            ss_active: AtomicUsize::new(0),
            ss_completed: AtomicUsize::new(0),
            servo_orders: Mutex::new(Vec::new()),
            mev_blocker_hashes: Mutex::new(Vec::new()),
            claim_ids: Mutex::new(Vec::new()),
            indep_ran_while_ss_active: AtomicUsize::new(0),
            mempool_ran_total: AtomicUsize::new(0),
            mempool_ran_while_ss_active: AtomicUsize::new(0),
        });

        let mb_h1 = B256::repeat_byte(0x71);
        let mb_h2 = B256::repeat_byte(0x72);
        let (block_tx, block_rx) = mpsc::channel::<BlockEvent>(16);
        let (of_tx, of_rx) = mpsc::channel::<OrderflowEvent>(128);
        let clk_p = Arc::clone(&clock);
        let eval_p = Arc::clone(&evaluator);

        let producer = tokio::spawn(async move {
            let _ = block_tx
                .send(BlockEvent::NewHead {
                    header: mk_header(951, 0x21, 0x10),
                    source: BlockFeedSource::BeaconSse,
                    execution_epoch: 1,
                    received_at_ms: clk_p.now_unix_ms(),
                })
                .await;
            tokio::time::sleep(Duration::from_millis(10)).await;

            // Start StateStream(bombora) and wait until it is deterministically ACTIVE!
            let _ = of_tx
                .send(mk_ss_orderflow_event("bombora", 1, 952, clk_p.now_unix_ms()))
                .await;
            let dl_ss = Instant::now() + Duration::from_secs(2);
            while !eval_p.ss_started.load(Ordering::Acquire) && Instant::now() < dl_ss {
                tokio::time::sleep(Duration::from_millis(1)).await;
            }
            assert!(eval_p.ss_started.load(Ordering::Acquire));

            // WHILE StateStream is actively running (NOT released yet!), emit:
            // - 2 distinct Servo orders,
            // - 2 distinct MevBlocker victims,
            // - 2 distinct Claim opportunities,
            // - 30 PublicMempool flood txs!
            let now = clk_p.now_unix_ms();
            for (seq, oid) in [(1u64, "servo-a"), (2u64, "servo-b")] {
                let _ = of_tx
                    .send(OrderflowEvent {
                        stream_kind: OrderflowStreamKind::Servo,
                        stream_name: "servo".into(),
                        tier: OrderflowStreamKind::Servo.hot_pool_tier(),
                        connection_epoch: 1,
                        seq,
                        target_block: Some(952),
                        received_at_ms: now,
                        payload: OrderflowPayload::Servo {
                            order_id: oid.into(),
                            target_block: 952,
                            raw_payload: "{}".into(),
                        },
                        cancel_token: Arc::new(AtomicBool::new(false)),
                    })
                    .await;
            }
            for (seq, h) in [(1u64, mb_h1), (2u64, mb_h2)] {
                let _ = of_tx
                    .send(OrderflowEvent {
                        stream_kind: OrderflowStreamKind::MevBlocker,
                        stream_name: "mev-blocker".into(),
                        tier: OrderflowStreamKind::MevBlocker.hot_pool_tier(),
                        connection_epoch: 1,
                        seq,
                        target_block: Some(952),
                        received_at_ms: now,
                        payload: OrderflowPayload::MevBlocker {
                            tx_hash: h,
                            hint_json: "{}".into(),
                        },
                        cancel_token: Arc::new(AtomicBool::new(false)),
                    })
                    .await;
            }
            for (seq, cid) in [(1u64, "claim-a"), (2u64, "claim-b")] {
                let _ = of_tx
                    .send(OrderflowEvent {
                        stream_kind: OrderflowStreamKind::Claim,
                        stream_name: "claim".into(),
                        tier: OrderflowStreamKind::Claim.hot_pool_tier(),
                        connection_epoch: 1,
                        seq,
                        target_block: Some(952),
                        received_at_ms: now,
                        payload: OrderflowPayload::Claim {
                            claim_id: cid.into(),
                            target_contract: CLAIM_TARGET,
                            target_block: 952,
                        },
                        cancel_token: Arc::new(AtomicBool::new(false)),
                    })
                    .await;
            }
            for seq in 1..=30u64 {
                let _ = of_tx
                    .send(OrderflowEvent {
                        stream_kind: OrderflowStreamKind::PublicMempool,
                        stream_name: "public-mempool".into(),
                        tier: OrderflowStreamKind::PublicMempool.hot_pool_tier(),
                        connection_epoch: 1,
                        seq,
                        target_block: Some(952),
                        received_at_ms: now,
                        payload: OrderflowPayload::PublicMempool {
                            tx_hash: B256::repeat_byte((seq & 0xff) as u8),
                            from: Address::repeat_byte(0x01),
                            to: Some(POOL_A),
                            raw_tx: Bytes::from_static(&[0x02, 0xf8]),
                        },
                        cancel_token: Arc::new(AtomicBool::new(false)),
                    })
                    .await;
            }

            // Wait until ALL 4 Tier 1 independent tasks (2 Servo + 2 MevBlocker) complete
            // WHILE StateStream is STILL actively running (Claim & PublicMempool are Tier 2
            // BestEffort and MUST shed via R-29 while Tier 1 StateStream is active)!
            let dl_indep = Instant::now() + Duration::from_secs(2);
            while eval_p.indep_ran_while_ss_active.load(Ordering::Acquire) < 4
                && Instant::now() < dl_indep
            {
                tokio::time::sleep(Duration::from_millis(2)).await;
            }
            // Give the ingress loop a tiny moment to drain Claim + PublicMempool events while SS is active.
            tokio::time::sleep(Duration::from_millis(15)).await;

            // Now release StateStream and wait until Tier 1 is idle!
            eval_p.release_ss.store(true, Ordering::Release);
            let dl_done = Instant::now() + Duration::from_secs(2);
            while eval_p.ss_completed.load(Ordering::Acquire) < 1 && Instant::now() < dl_done {
                tokio::time::sleep(Duration::from_millis(1)).await;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;

            // Once Tier 1 is idle, a fresh Claim opportunity executes immediately on idle cores!
            let _ = of_tx
                .send(OrderflowEvent {
                    stream_kind: OrderflowStreamKind::Claim,
                    stream_name: "claim".into(),
                    tier: OrderflowStreamKind::Claim.hot_pool_tier(),
                    connection_epoch: 1,
                    seq: 3,
                    target_block: Some(952),
                    received_at_ms: clk_p.now_unix_ms(),
                    payload: OrderflowPayload::Claim {
                        claim_id: "claim-idle-after-ss".into(),
                        target_contract: CLAIM_TARGET,
                        target_block: 952,
                    },
                    cancel_token: Arc::new(AtomicBool::new(false)),
                })
                .await;
            let dl_claim = Instant::now() + Duration::from_secs(2);
            while eval_p
                .claim_ids
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .is_empty()
                && Instant::now() < dl_claim
            {
                tokio::time::sleep(Duration::from_millis(1)).await;
            }

            let _ = block_tx
                .send(BlockEvent::EndOfStream {
                    reason: "p0_3_done".into(),
                })
                .await;
            drop(block_tx);
            drop(of_tx);
        });

        let mock_sink = Arc::new(MockWaveSink {
            tag: AtomicUsize::new(0),
        });
        let mut core = SearcherCore {
            entry_mode: EntryMode::Live,
            safety_config: mk_safety_config(),
            clock: Arc::clone(&clock),
            snapshots,
            r2_overlay,
            block_pricer: Box::new(ZeroCopyOverlayCarryPricer),
            block_feed: Box::new(ChannelBlockFeed {
                rx: block_rx,
                epoch: AtomicU64::new(0),
            }),
            orderflow_feed: Box::new(ChannelOrderflowFeed {
                rx: of_rx,
                stopped: AtomicBool::new(false),
            }),
            wave_sink: Arc::clone(&mock_sink) as Arc<dyn WaveSink>,
            telemetry: Arc::new(MockTelemetry::default()),
        };

        let _summary = core
            .run_until_complete_with_shared_evaluator(Arc::clone(&evaluator))
            .await
            .expect("P0-3 live run must succeed");
        producer.await.expect("producer joined");

        assert_eq!(evaluator.ss_completed.load(Ordering::Acquire), 1);
        assert_eq!(
            evaluator
                .servo_orders
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .as_slice(),
            &["servo-a".to_string(), "servo-b".to_string()],
            "Servo distinct orders MUST all execute cleanly in FIFO order while StateStream is active"
        );
        assert_eq!(
            evaluator
                .mev_blocker_hashes
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .as_slice(),
            &[mb_h1, mb_h2],
            "MevBlocker MUST NOT be dropped while StateStream is active and MUST execute in FIFO order"
        );
        assert_eq!(
            evaluator
                .claim_ids
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .as_slice(),
            &["claim-idle-after-ss".to_string()],
            "C12.2A: Claim shares Tier 2 BestEffort with PublicMempool — sheds behind active Tier 1 StateStream and executes immediately once Tier 1 is idle"
        );
        assert_eq!(
            evaluator.indep_ran_while_ss_active.load(Ordering::Acquire),
            4,
            "All 4 Tier 1 Servo/MevBlocker tasks MUST execute even while StateStream is active (and 0 Claim tasks while StateStream is active)!"
        );
        assert_eq!(
            evaluator.mempool_ran_while_ss_active.load(Ordering::Acquire),
            0,
            "R-29 VIOLATION: PublicMempool MUST NEVER execute while StateStream is active!"
        );
        assert_eq!(
            evaluator.mempool_ran_total.load(Ordering::Acquire),
            30,
            "R001 Cut 4: 30 PublicMempool txs (<= cap 32) queued during active StateStream MUST drain automatically once Tier 1 becomes idle!"
        );

        // Verify explicit `MockWaveSink::submit_wave_with_context` through `&dyn WaveSink`.
        let dyn_sink: &dyn WaveSink = mock_sink.as_ref();
        let now_ms = clock.now_unix_ms();
        let disp = dyn_sink.submit_wave_with_context(
            &WaveCandidate {
                stream_name: "mev-blocker".into(),
                connection_epoch: 1,
                seq: 1,
                target_block: 952,
                parent_block: 951,
                head_hash: B256::repeat_byte(0x21),
                graph_generation: 1,
                execution_epoch: 1,
                logical_replacement_uuid: "uuid-1".into(),
                cancel_gen: 0,
                revision: 1,
                wave_index: 0,
                edge_ids: Vec::new(),
                executor_address: Address::repeat_byte(0xee),
                profit_token: WETH,
                gross_profit_wei: U256::from(1_000u64),
                net_profit_wei: U256::from(900u64),
                coinbase_bid_wei: U256::from(100u64),
                gas_limit: 200_000,
                max_fee_per_gas_wei: 10_000_000_000,
                max_priority_fee_per_gas_wei: 1_000_000_000,
                nonce: 1,
                calldata: Bytes::from_static(&[0x16]),
                pinned_venue_versions: Vec::new(),
                shared_state_versions: Vec::new(),
                quote_expiry_ms: now_ms + 500,
                frame_deadline_ms: now_ms + 500,
                received_at_ms: now_ms,
                eval_started_at_ms: now_ms,
            },
            &mev_contracts::SubmissionContext::default(),
            clock.as_ref(),
        );
        assert_eq!(disp.kind, WaveDispositionKind::DryRunSignedReady);
        assert_eq!(mock_sink.tag.load(Ordering::Acquire), 1);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn c10_p0_4_async_cutover_non_blocking_buffers_orderflow_prebuilds_enum_table_and_stamps_enqueued_at_ms(
    ) {
        let _hot_test_guard = crate::HOT_POOL_TEST_LOCK.lock().await;
        use mev_contracts::SystemClock;

        let clock: Arc<dyn RuntimeClock> = Arc::new(SystemClock);
        let pool_a = Address::repeat_byte(0x31);
        let pool_b = Address::repeat_byte(0x32);
        let topo = StaticTopology::build(
            1,
            "c10-async-cutover",
            B256::repeat_byte(0xe1),
            vec![
                StaticEdgeRecord {
                    edge_id: "c10:e1".into(),
                    pool_address: pool_a,
                    instance_key: format!("v2:{pool_a:#x}"),
                    token_in: WETH,
                    token_out: USDC,
                    state_resource_key: format!("{pool_a:#x}"),
                    conflict_resources: vec![format!("{pool_a:#x}")],
                    is_standby: false,
                    is_protocol: false,
                    conversion: true,
                    leaves_standing_position: false,
                    slot_kind: "swap".into(),
                    protocol_action: None,
                    edge_kind: "swap".into(),
                },
                StaticEdgeRecord {
                    edge_id: "c10:e2".into(),
                    pool_address: pool_b,
                    instance_key: format!("v2:{pool_b:#x}"),
                    token_in: USDC,
                    token_out: WETH,
                    state_resource_key: format!("{pool_b:#x}"),
                    conflict_resources: vec![format!("{pool_b:#x}")],
                    is_standby: false,
                    is_protocol: false,
                    conversion: true,
                    leaves_standing_position: false,
                    slot_kind: "swap".into(),
                    protocol_action: None,
                    edge_kind: "swap".into(),
                },
            ],
        );
        let init = mk_snap_at(Arc::clone(&topo), 1_000, 0x10, 0, 0);
        let snapshots = Arc::new(BlockSnapshotStore::new(init));
        let r2_overlay = Arc::new(R2OverlayCoordinator::new(Arc::clone(&snapshots)));

        struct SlowCutoverPricer {
            sleep_ms: u64,
            pricing_started: Arc<AtomicBool>,
            pricing_finished: Arc<AtomicBool>,
        }

        impl BlockHeadPricer for SlowCutoverPricer {
            fn price_block(
                &mut self,
                req: &HeadPricingRequest<'_>,
                _clock: &dyn RuntimeClock,
            ) -> Result<HeadPricingResult, String> {
                self.pricing_started.store(true, Ordering::Release);
                std::thread::sleep(Duration::from_millis(self.sleep_ms));
                let mut quotes = ShardedQuoteMap::new();
                quotes.insert(
                    "c10:e1".into(),
                    EdgeQuoteEntry {
                        amount_in_raw: U256::from(1_000_000_000_000_000_000u128),
                        amount_out_raw: U256::from(2_000_000_000u64),
                    },
                );
                quotes.insert(
                    "c10:e2".into(),
                    EdgeQuoteEntry {
                        amount_in_raw: U256::from(2_000_000_000u64),
                        amount_out_raw: U256::from(1_050_000_000_000_000_000u128),
                    },
                );
                let next_overlay = Arc::new(QuoteOverlay {
                    block_number: req.header.number,
                    block_hash: req.header.hash,
                    quotes,
                    changed_edge_ids: BTreeSet::from(["c10:e1".into()]),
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
                self.pricing_finished.store(true, Ordering::Release);
                Ok(HeadPricingResult {
                    next_snapshot,
                    commit_meta: CommitSnapshotMeta {
                        incremental_quotes: true,
                        ..CommitSnapshotMeta::default()
                    },
                    repriced_edge_count: 2,
                })
            }
        }

        // Instrumented OrderflowFeed tracking exact instant when SearcherCore consumes the H+1 event!
        struct TrackingOrderflowFeed {
            rx: mpsc::Receiver<OrderflowEvent>,
            stopped: AtomicBool,
            consumed_count: Arc<AtomicUsize>,
            consumed_while_pricing: Arc<AtomicBool>,
            pricing_finished: Arc<AtomicBool>,
        }

        impl OrderflowFeed for TrackingOrderflowFeed {
            fn subscribed_streams(&self) -> Vec<OrderflowStreamKind> {
                vec![OrderflowStreamKind::StateStream]
            }

            fn next_event<'a>(
                &'a mut self,
                _clock: &'a dyn RuntimeClock,
            ) -> BoxFuture<'a, Option<OrderflowEvent>> {
                Box::pin(async move {
                    if self.stopped.load(Ordering::Acquire) {
                        return None;
                    }
                    let ev = self.rx.recv().await;
                    if ev.is_some() {
                        if !self.pricing_finished.load(Ordering::Acquire) {
                            self.consumed_while_pricing.store(true, Ordering::Release);
                        }
                        self.consumed_count.fetch_add(1, Ordering::AcqRel);
                    }
                    ev
                })
            }

            fn stop_ingress(&self) {
                self.stopped.store(true, Ordering::Release);
            }
        }

        struct CutoverInspectEval {
            ss_seen: Mutex<Vec<(u64, u64, bool, usize)>>,
            ss_done_count: AtomicUsize,
        }

        impl OpportunityEvaluator for CutoverInspectEval {
            fn evaluate_opportunity_task(
                &self,
                task: &OpportunityTask,
                ctx: &OpportunityEvalContext<'_>,
            ) -> Result<OpportunityEvalOutcome, String> {
                if task.source == OpportunitySource::StateStream {
                    let bundle = ctx.r2_overlay.current_committed_bundle();
                    let prebuilt = ctx.r2_overlay.prebuilt_enum_table_for_bundle(&bundle);
                    let enqueued = ctx.r2_overlay.effective_task_enqueued_at_ms(task);
                    self.ss_seen
                        .lock()
                        .unwrap_or_else(|p| p.into_inner())
                        .push((
                            task.received_at_ms,
                            enqueued,
                            prebuilt.is_some(),
                            prebuilt.as_ref().map_or(0, |t| t.edge_count()),
                        ));
                    self.ss_done_count.fetch_add(1, Ordering::AcqRel);
                }
                Ok(OpportunityEvalOutcome {
                    evaluated: true,
                    skipped_cancelled: false,
                    waves_submitted: 0,
                    reason: None,
                })
            }
        }

        let pricing_started = Arc::new(AtomicBool::new(false));
        let pricing_finished = Arc::new(AtomicBool::new(false));
        let consumed_count = Arc::new(AtomicUsize::new(0));
        let consumed_while_pricing = Arc::new(AtomicBool::new(false));

        let (block_tx, block_rx) = mpsc::channel::<BlockEvent>(16);
        let (of_tx, of_rx) = mpsc::channel::<OrderflowEvent>(16);
        let telemetry = Arc::new(MockTelemetry::default());
        let evaluator = Arc::new(CutoverInspectEval {
            ss_seen: Mutex::new(Vec::new()),
            ss_done_count: AtomicUsize::new(0),
        });

        let clk_p = Arc::clone(&clock);
        let started_p = Arc::clone(&pricing_started);
        let consumed_p = Arc::clone(&consumed_count);
        let eval_p = Arc::clone(&evaluator);

        let producer = tokio::spawn(async move {
            let _ = block_tx
                .send(BlockEvent::NewHead {
                    header: mk_header(1_001, 0x21, 0x10),
                    source: BlockFeedSource::BeaconSse,
                    execution_epoch: 1,
                    received_at_ms: clk_p.now_unix_ms(),
                })
                .await;

            // Wait until the 250ms background `price_block` has definitely started!
            let dl_start = Instant::now() + Duration::from_secs(2);
            while !started_p.load(Ordering::Acquire) && Instant::now() < dl_start {
                tokio::time::sleep(Duration::from_millis(1)).await;
            }
            assert!(started_p.load(Ordering::Acquire));

            // Immediately emit H+1 (target_block=1002) orderflow WHILE `price_block` is sleeping!
            let wire_received_ms = clk_p.now_unix_ms();
            let send_t0 = Instant::now();
            let _ = of_tx
                .send(mk_ss_orderflow_event(
                    "bombora",
                    1,
                    1_002,
                    wire_received_ms,
                ))
                .await;

            // `SearcherCore`'s `tokio::select!` MUST consume `orderflow_feed` in < 80ms
            // (well BEFORE the 250ms `price_block` finishes!).
            let dl_consume = Instant::now() + Duration::from_secs(2);
            while consumed_p.load(Ordering::Acquire) == 0 && Instant::now() < dl_consume {
                tokio::time::sleep(Duration::from_millis(1)).await;
            }
            let consume_elapsed = send_t0.elapsed();
            assert!(
                consume_elapsed < Duration::from_millis(100),
                "P0-4 VIOLATION: SearcherCore event loop was blocked during 250ms price_block (consume took {consume_elapsed:?})!"
            );

            // Wait until buffered H+1 StateStream frame dispatches & completes after cutover commits.
            let dl_eval = Instant::now() + Duration::from_secs(3);
            while eval_p.ss_done_count.load(Ordering::Acquire) == 0 && Instant::now() < dl_eval {
                tokio::time::sleep(Duration::from_millis(2)).await;
            }

            let _ = block_tx
                .send(BlockEvent::EndOfStream {
                    reason: "c10_cutover_done".into(),
                })
                .await;
            drop(block_tx);
            drop(of_tx);
        });

        let mut core = SearcherCore {
            entry_mode: EntryMode::Live,
            safety_config: mk_safety_config(),
            clock: Arc::clone(&clock),
            snapshots,
            r2_overlay: Arc::clone(&r2_overlay),
            block_pricer: Box::new(SlowCutoverPricer {
                sleep_ms: 250,
                pricing_started: Arc::clone(&pricing_started),
                pricing_finished: Arc::clone(&pricing_finished),
            }),
            block_feed: Box::new(ChannelBlockFeed {
                rx: block_rx,
                epoch: AtomicU64::new(0),
            }),
            orderflow_feed: Box::new(TrackingOrderflowFeed {
                rx: of_rx,
                stopped: AtomicBool::new(false),
                consumed_count: Arc::clone(&consumed_count),
                consumed_while_pricing: Arc::clone(&consumed_while_pricing),
                pricing_finished: Arc::clone(&pricing_finished),
            }),
            wave_sink: Arc::new(MockWaveSink {
                tag: AtomicUsize::new(0),
            }),
            telemetry: Arc::clone(&telemetry) as Arc<dyn TelemetryAndJournal>,
        };

        let summary = core
            .run_until_complete_with_shared_evaluator(Arc::clone(&evaluator))
            .await
            .expect("C10 P0-4 async cutover run must succeed");
        producer.await.expect("producer joined");

        assert!(
            consumed_while_pricing.load(Ordering::Acquire),
            "P0-4 VIOLATION: orderflow_feed MUST be consumed WHILE 250ms price_block is still running!"
        );
        assert_eq!(summary.snapshots_committed, 1);

        let seen = evaluator
            .ss_seen
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone();
        assert_eq!(seen.len(), 1);
        let (recv_ms, enqueued_ms, has_prebuilt, edge_count) = seen[0];
        assert!(
            has_prebuilt,
            "P0-3 VIOLATION: async cutover MUST prebuild UnifiedEnumTable on BULK_POOL before commit!"
        );
        assert_eq!(edge_count, 2);
        assert!(
            enqueued_ms >= recv_ms + 150,
            "real enqueued_at_ms ({enqueued_ms}) must reflect post-cutover dispatch after original wire received_at_ms ({recv_ms})"
        );

        let timings = telemetry
            .timings
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone();
        assert!(
            timings
                .iter()
                .any(|t| t.phase == "publication-observer" && t.status == "returned" && t.wall_ms >= 200.0),
            "expected publication-observer total wall_ms >= 200ms, got {timings:?}"
        );
        assert!(
            timings.iter().any(|t| {
                t.phase == "cutover-event-loop-dispatch"
                    && t.status == "returned"
                    && t.wall_ms < 50.0
            }),
            "expected cutover-event-loop-dispatch < 50ms, got {timings:?}"
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn c10_p0_4_async_cutover_single_flight_coalesces_h2_and_reorg_with_zero_stale_commit() {
        let _hot_test_guard = crate::HOT_POOL_TEST_LOCK.lock().await;
        use mev_contracts::SystemClock;

        let clock: Arc<dyn RuntimeClock> = Arc::new(SystemClock);
        let topo = StaticTopology::build(1, "c10-coalesce", B256::repeat_byte(0xe2), Vec::new());
        let init = mk_snap_at(Arc::clone(&topo), 2_000, 0x10, 0, 0);
        let snapshots = Arc::new(BlockSnapshotStore::new(init));
        let r2_overlay = Arc::new(R2OverlayCoordinator::new(Arc::clone(&snapshots)));

        struct GatedCoalescePricer {
            h1_started: Arc<AtomicBool>,
            release_h1: Arc<AtomicBool>,
            active_pricers: Arc<AtomicUsize>,
            max_concurrent_pricers: Arc<AtomicUsize>,
            priced_headers: Arc<Mutex<Vec<(u64, B256, bool)>>>,
        }

        impl BlockHeadPricer for GatedCoalescePricer {
            fn price_block(
                &mut self,
                req: &HeadPricingRequest<'_>,
                clock: &dyn RuntimeClock,
            ) -> Result<HeadPricingResult, String> {
                let cur = self.active_pricers.fetch_add(1, Ordering::AcqRel) + 1;
                self.max_concurrent_pricers
                    .fetch_max(cur, Ordering::AcqRel);
                self.priced_headers
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .push((req.header.number, req.header.hash, req.is_reorg));

                if req.header.number == 2_001 {
                    self.h1_started.store(true, Ordering::Release);
                    let dl = Instant::now() + Duration::from_secs(3);
                    while !self.release_h1.load(Ordering::Acquire) && Instant::now() < dl {
                        std::thread::sleep(Duration::from_millis(1));
                    }
                }
                let res = ZeroCopyOverlayCarryPricer.price_block(req, clock);
                self.active_pricers.fetch_sub(1, Ordering::AcqRel);
                res
            }
        }

        let h1_started = Arc::new(AtomicBool::new(false));
        let release_h1 = Arc::new(AtomicBool::new(false));
        let active_pricers = Arc::new(AtomicUsize::new(0));
        let max_concurrent_pricers = Arc::new(AtomicUsize::new(0));
        let priced_headers = Arc::new(Mutex::new(Vec::new()));

        let (block_tx, block_rx) = mpsc::channel::<BlockEvent>(16);
        let (_of_tx, of_rx) = mpsc::channel::<OrderflowEvent>(16);
        let clk_p = Arc::clone(&clock);
        let h1_started_p = Arc::clone(&h1_started);
        let release_h1_p = Arc::clone(&release_h1);
        let r2_p = Arc::clone(&r2_overlay);

        let h2002_reorg_hash = B256::repeat_byte(0x32);
        let producer = tokio::spawn(async move {
            // 1. Emit H+1 (2001) and wait until background pricer is actively running on 2001.
            let _ = block_tx
                .send(BlockEvent::NewHead {
                    header: mk_header(2_001, 0x21, 0x10),
                    source: BlockFeedSource::BeaconSse,
                    execution_epoch: 1,
                    received_at_ms: clk_p.now_unix_ms(),
                })
                .await;
            let dl_s = Instant::now() + Duration::from_secs(2);
            while !h1_started_p.load(Ordering::Acquire) && Instant::now() < dl_s {
                tokio::time::sleep(Duration::from_millis(1)).await;
            }
            assert!(h1_started_p.load(Ordering::Acquire));

            // 2. While 2001 is STILL pricing, emit H+2 (2002) followed immediately by Reorg(2002')!
            let _ = block_tx
                .send(BlockEvent::NewHead {
                    header: mk_header(2_002, 0x22, 0x21),
                    source: BlockFeedSource::BeaconSse,
                    execution_epoch: 2,
                    received_at_ms: clk_p.now_unix_ms(),
                })
                .await;
            let _ = block_tx
                .send(BlockEvent::Reorg {
                    old_head_hash: B256::repeat_byte(0x22),
                    new_head: mk_header(2_002, 0x32, 0x21),
                    source: BlockFeedSource::BeaconSse,
                    execution_epoch: 3,
                    received_at_ms: clk_p.now_unix_ms(),
                })
                .await;

            // Wait until SearcherCore's `select!` has processed BOTH `on_new_head`s (epoch >= 3)!
            let dl_ep = Instant::now() + Duration::from_secs(2);
            while r2_p.current_execution_epoch() < 3 && Instant::now() < dl_ep {
                tokio::time::sleep(Duration::from_millis(1)).await;
            }
            assert_eq!(r2_p.current_execution_epoch(), 3);
            assert!(
                !r2_p.is_context_committed(),
                "stale 2001 must NEVER commit while 2002' is pending"
            );

            // 3. Release 2001 -> SearcherCore must discard stale 2001, skip superseded 2002,
            //    and immediately launch + commit ONLY Reorg(2002')!
            release_h1_p.store(true, Ordering::Release);

            let dl_commit = Instant::now() + Duration::from_secs(2);
            while (!r2_p.is_context_committed()
                || r2_p.current_snapshot().block_hash != h2002_reorg_hash)
                && Instant::now() < dl_commit
            {
                tokio::time::sleep(Duration::from_millis(1)).await;
            }

            let _ = block_tx
                .send(BlockEvent::EndOfStream {
                    reason: "coalesce_done".into(),
                })
                .await;
            drop(block_tx);
            drop(_of_tx);
        });

        let telemetry = Arc::new(MockTelemetry::default());
        let mut core = SearcherCore {
            entry_mode: EntryMode::Live,
            safety_config: mk_safety_config(),
            clock: Arc::clone(&clock),
            snapshots,
            r2_overlay: Arc::clone(&r2_overlay),
            block_pricer: Box::new(GatedCoalescePricer {
                h1_started: Arc::clone(&h1_started),
                release_h1: Arc::clone(&release_h1),
                active_pricers: Arc::clone(&active_pricers),
                max_concurrent_pricers: Arc::clone(&max_concurrent_pricers),
                priced_headers: Arc::clone(&priced_headers),
            }),
            block_feed: Box::new(ChannelBlockFeed {
                rx: block_rx,
                epoch: AtomicU64::new(0),
            }),
            orderflow_feed: Box::new(ChannelOrderflowFeed {
                rx: of_rx,
                stopped: AtomicBool::new(false),
            }),
            wave_sink: Arc::new(MockWaveSink {
                tag: AtomicUsize::new(0),
            }),
            telemetry: Arc::clone(&telemetry) as Arc<dyn TelemetryAndJournal>,
        };

        let summary = core
            .run_until_complete_with_shared_evaluator(Arc::new(NoopOpportunityEvaluator))
            .await
            .expect("coalesced async cutover run must succeed");
        producer.await.expect("producer joined");

        assert_eq!(
            max_concurrent_pricers.load(Ordering::Acquire),
            1,
            "single-flight VIOLATION: two BlockHeadPricer calls ran concurrently!"
        );
        let priced = priced_headers
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone();
        assert_eq!(
            priced,
            vec![
                (2_001, B256::repeat_byte(0x21), false),
                (2_002, h2002_reorg_hash, true),
            ],
            "superseded intermediate H+2 must be coalesced away so only H+1 and final Reorg(H+2') execute"
        );
        assert_eq!(summary.snapshots_committed, 1);
        assert_eq!(summary.reorgs_processed, 1);
        assert_eq!(r2_overlay.current_snapshot().block_number, 2_002);
        assert_eq!(r2_overlay.current_snapshot().block_hash, h2002_reorg_hash);

        // C10.1 (`abc-live.ts:70` contract): `publication-observer` MUST ONLY emit
        // `status == "returned"`; superseded cutovers MUST emit `phase == "cutover-superseded"`.
        let timings = telemetry
            .timings
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone();
        assert!(
            timings.iter().all(|t| t.phase != "publication-observer" || t.status == "returned"),
            "C10.1 VIOLATION: publication-observer emitted non-returned status (breaks abc-live.ts:70): {timings:?}"
        );
        assert!(
            timings.iter().any(|t| t.phase == "cutover-superseded"
                && t.status == "superseded_discarded"
                && t.source_block == 2_001),
            "expected cutover-superseded timing for superseded block 2001, got {timings:?}"
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn c10_3tier_independent_concurrency_cap_and_state_stream_deferral_zero_drops() {
        let _hot_test_guard = crate::HOT_POOL_TEST_LOCK.lock().await;
        use mev_contracts::SystemClock;

        let clock: Arc<dyn RuntimeClock> = Arc::new(SystemClock);
        let topo = StaticTopology::build(1, "c10-3tier", B256::repeat_byte(0xe3), Vec::new());
        let snap = mk_snap_at(Arc::clone(&topo), 3_000, 0x10, 1, 1);
        let snapshots = Arc::new(BlockSnapshotStore::new(Arc::clone(&snap)));
        let r2_overlay = Arc::new(R2OverlayCoordinator::new(Arc::clone(&snapshots)));

        struct ThreeTierProbeEval {
            bombora_started: AtomicBool,
            titan_started: AtomicBool,
            release_bombora: AtomicBool,
            release_titan: AtomicBool,
            ss_active: AtomicUsize,
            indep_active: AtomicUsize,
            indep_max_active: AtomicUsize,
            indep_started_while_2_ss: AtomicUsize,
            executed: Mutex<Vec<(OpportunitySource, u64)>>,
        }

        impl OpportunityEvaluator for ThreeTierProbeEval {
            fn evaluate_opportunity_task(
                &self,
                task: &OpportunityTask,
                _ctx: &OpportunityEvalContext<'_>,
            ) -> Result<OpportunityEvalOutcome, String> {
                match task.source {
                    OpportunitySource::StateStream => {
                        self.ss_active.fetch_add(1, Ordering::AcqRel);
                        let is_bombora = task.stream_name.eq_ignore_ascii_case("bombora");
                        if is_bombora {
                            self.bombora_started.store(true, Ordering::Release);
                        } else {
                            self.titan_started.store(true, Ordering::Release);
                        }
                        let dl = Instant::now() + Duration::from_secs(3);
                        while Instant::now() < dl {
                            let released = if is_bombora {
                                self.release_bombora.load(Ordering::Acquire)
                            } else {
                                self.release_titan.load(Ordering::Acquire)
                            };
                            if released {
                                break;
                            }
                            std::thread::sleep(Duration::from_millis(1));
                        }
                        self.ss_active.fetch_sub(1, Ordering::AcqRel);
                    }
                    OpportunitySource::MevShare
                    | OpportunitySource::Servo
                    | OpportunitySource::MevBlocker
                    | OpportunitySource::Claim => {
                        let cur = self.indep_active.fetch_add(1, Ordering::AcqRel) + 1;
                        self.indep_max_active.fetch_max(cur, Ordering::AcqRel);
                        if self.ss_active.load(Ordering::Acquire) >= 2 {
                            self.indep_started_while_2_ss
                                .fetch_add(1, Ordering::AcqRel);
                        }
                        // Sleep briefly so any concurrency cap violation overlaps deterministically!
                        std::thread::sleep(Duration::from_millis(10));
                        self.executed
                            .lock()
                            .unwrap_or_else(|p| p.into_inner())
                            .push((task.source, task.task_id));
                        self.indep_active.fetch_sub(1, Ordering::AcqRel);
                    }
                    _ => {}
                }
                Ok(OpportunityEvalOutcome {
                    evaluated: true,
                    skipped_cancelled: false,
                    waves_submitted: 0,
                    reason: None,
                })
            }
        }

        let eval = Arc::new(ThreeTierProbeEval {
            bombora_started: AtomicBool::new(false),
            titan_started: AtomicBool::new(false),
            release_bombora: AtomicBool::new(false),
            release_titan: AtomicBool::new(false),
            ss_active: AtomicUsize::new(0),
            indep_active: AtomicUsize::new(0),
            indep_max_active: AtomicUsize::new(0),
            indep_started_while_2_ss: AtomicUsize::new(0),
            executed: Mutex::new(Vec::new()),
        });
        let rt = SharedEvalRuntime {
            entry_mode: EntryMode::Live,
            clock: Arc::clone(&clock),
            r2_overlay: Arc::clone(&r2_overlay),
            wave_sink: Arc::new(MockWaveSink {
                tag: AtomicUsize::new(0),
            }),
            telemetry: Arc::new(MockTelemetry::default()),
        };
        // Explicit 4-core policy: combined independent Tier 1 cap = 1, defer while >= 2 StateStreams active!
        let dispatcher = UnifiedEvalDispatcher::new_concurrent_with_3tier_limits(
            rt,
            Arc::clone(&eval),
            DEFAULT_INDEPENDENT_SOURCE_QUEUE_CAP,
            DEFAULT_INDEPENDENT_QUEUE_DEADLINE_MS,
            1,
            Some(2),
        );

        let now = clock.now_unix_ms();
        // 1. Start BOTH StateStreams (`bombora` + `titan-eu`) so `state_stream_in_flight == 2`.
        let t_bombora = SearcherCore::normalize_orderflow_event(
            1,
            mk_ss_orderflow_event("bombora", 1, 3_001, now),
            Arc::clone(&snap),
            true,
        )
        .expect("norm bombora");
        let t_titan = SearcherCore::normalize_orderflow_event(
            2,
            mk_ss_orderflow_event("titan-eu", 1, 3_001, now),
            Arc::clone(&snap),
            true,
        )
        .expect("norm titan");
        dispatcher.dispatch_task(t_bombora);
        dispatcher.dispatch_task(t_titan);

        let dl_ss = Instant::now() + Duration::from_secs(2);
        while (!eval.bombora_started.load(Ordering::Acquire)
            || !eval.titan_started.load(Ordering::Acquire))
            && Instant::now() < dl_ss
        {
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
        assert!(eval.bombora_started.load(Ordering::Acquire));
        assert!(eval.titan_started.load(Ordering::Acquire));

        // 2. Dispatch 6 distinct Tier 1 independent victims (2 each across MevShare/Servo/MevBlocker)
        //    PLUS 2 Tier 2 Claim tasks WHILE both StateStreams are active!
        //    Tier 1 independent tasks defer with ZERO drops; Tier 2 Claim sheds via R-29!
        let mut next_id = 10u64;
        for idx in 0..2u8 {
            let ms = SearcherCore::normalize_orderflow_event(
                next_id,
                OrderflowEvent {
                    stream_kind: OrderflowStreamKind::MevShare,
                    stream_name: "mev-share".into(),
                    tier: OrderflowStreamKind::MevShare.hot_pool_tier(),
                    connection_epoch: 1,
                    seq: u64::from(idx + 1),
                    target_block: Some(3_001),
                    received_at_ms: now,
                    payload: OrderflowPayload::MevShare {
                        hint_hash: B256::repeat_byte(0x10 + idx),
                        logs_json: "[]".into(),
                    },
                    cancel_token: Arc::new(AtomicBool::new(false)),
                },
                Arc::clone(&snap),
                true,
            )
            .expect("norm ms");
            next_id += 1;
            dispatcher.dispatch_task(ms);

            let sv = SearcherCore::normalize_orderflow_event(
                next_id,
                OrderflowEvent {
                    stream_kind: OrderflowStreamKind::Servo,
                    stream_name: "servo".into(),
                    tier: OrderflowStreamKind::Servo.hot_pool_tier(),
                    connection_epoch: 1,
                    seq: u64::from(idx + 1),
                    target_block: Some(3_001),
                    received_at_ms: now,
                    payload: OrderflowPayload::Servo {
                        order_id: format!("sv-{idx}"),
                        target_block: 3_001,
                        raw_payload: "{}".into(),
                    },
                    cancel_token: Arc::new(AtomicBool::new(false)),
                },
                Arc::clone(&snap),
                true,
            )
            .expect("norm sv");
            next_id += 1;
            dispatcher.dispatch_task(sv);

            let mb = SearcherCore::normalize_orderflow_event(
                next_id,
                OrderflowEvent {
                    stream_kind: OrderflowStreamKind::MevBlocker,
                    stream_name: "mev-blocker".into(),
                    tier: OrderflowStreamKind::MevBlocker.hot_pool_tier(),
                    connection_epoch: 1,
                    seq: u64::from(idx + 1),
                    target_block: Some(3_001),
                    received_at_ms: now,
                    payload: OrderflowPayload::MevBlocker {
                        tx_hash: B256::repeat_byte(0x20 + idx),
                        hint_json: "{}".into(),
                    },
                    cancel_token: Arc::new(AtomicBool::new(false)),
                },
                Arc::clone(&snap),
                true,
            )
            .expect("norm mb");
            next_id += 1;
            dispatcher.dispatch_task(mb);

            let cl = SearcherCore::normalize_orderflow_event(
                next_id,
                OrderflowEvent {
                    stream_kind: OrderflowStreamKind::Claim,
                    stream_name: "claim".into(),
                    tier: OrderflowStreamKind::Claim.hot_pool_tier(),
                    connection_epoch: 1,
                    seq: u64::from(idx + 1),
                    target_block: Some(3_001),
                    received_at_ms: now,
                    payload: OrderflowPayload::Claim {
                        claim_id: format!("cl-{idx}"),
                        target_contract: CLAIM_TARGET,
                        target_block: 3_001,
                    },
                    cancel_token: Arc::new(AtomicBool::new(false)),
                },
                Arc::clone(&snap),
                true,
            )
            .expect("norm cl");
            next_id += 1;
            dispatcher.dispatch_task(cl);
        }

        // Wait 30ms with BOTH StateStreams still active: ZERO independent Tier 1 tasks may launch,
        // and both Tier 2 Claim tasks shed immediately via R-29!
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert_eq!(
            eval.executed.lock().unwrap_or_else(|p| p.into_inner()).len(),
            0,
            "3-Tier VIOLATION: independent tasks must defer safely while >= 2 StateStreams are active!"
        );
        assert_eq!(dispatcher.independent_queue_overflow_dropped(), 0);
        assert_eq!(dispatcher.best_effort_metrics().claim_dropped_r29, 2);

        // 3. Release `titan-eu` (`state_stream_in_flight` drops 2 -> 1): independent Tier 1 tasks
        //    MUST immediately wake and drain with combined concurrency <= 1 and ZERO drops!
        eval.release_titan.store(true, Ordering::Release);
        let dl_indep = Instant::now() + Duration::from_secs(3);
        while eval.executed.lock().unwrap_or_else(|p| p.into_inner()).len() < 6
            && Instant::now() < dl_indep
        {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        eval.release_bombora.store(true, Ordering::Release);
        dispatcher.drain_all_on_eof().await;

        let executed = eval.executed.lock().unwrap_or_else(|p| p.into_inner()).clone();
        assert_eq!(
            executed.len(),
            6,
            "ALL 6 queued Tier 1 independent victims across MevShare/Servo/MevBlocker MUST execute with ZERO drops!"
        );
        assert_eq!(
            eval.indep_started_while_2_ss.load(Ordering::Acquire),
            0,
            "ZERO independent tasks may start while >= 2 StateStreams are active"
        );
        assert_eq!(
            eval.indep_max_active.load(Ordering::Acquire),
            1,
            "combined independent concurrency across Tier 1 sources MUST stay <= independent_max_in_flight (1)"
        );
        // Verify strict per-source FIFO ordering is preserved for every Tier 1 independent source!
        for src in INDEPENDENT_TIER1_SOURCES_RR {
            let ids: Vec<u64> = executed
                .iter()
                .filter_map(|(s, id)| (*s == src).then_some(*id))
                .collect();
            assert_eq!(ids.len(), 2, "expected 2 executed victims for {src:?}");
            assert!(
                ids[0] < ids[1],
                "per-source FIFO order violated for {src:?}: {ids:?}"
            );
        }
        dispatcher.shutdown();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn c11_coord_threads_eliminate_rayon_lifo_stack_pinning_and_satisfy_strict_pool_only() {
        let _hot_test_guard = crate::HOT_POOL_TEST_LOCK.lock().await;
        use mev_contracts::SystemClock;
        use mev_revm::{
            assert_mdbx_ro_thread_allowed, MdbxThreadPolicy, RevmCoreInner, StateDb, StateDbConfig,
            StateDbError,
        };
        use rayon::prelude::*;

        let clock: Arc<dyn RuntimeClock> = Arc::new(SystemClock);
        let topo = StaticTopology::build(1, "c11-lifo-strict", B256::repeat_byte(0xf1), Vec::new());
        let snap = mk_snap_at(Arc::clone(&topo), 4_000, 0x41, 1, 1);
        let snapshots = Arc::new(BlockSnapshotStore::new(Arc::clone(&snap)));
        let r2_overlay = Arc::new(R2OverlayCoordinator::new(Arc::clone(&snapshots)));

        // Strict production StateDb enforcing `MdbxThreadPolicy::StrictPoolOnly`!
        let strict_db = Arc::new(StateDb::new_memory_only(
            StateDbConfig::production_strict(),
        ));
        let owner = Address::repeat_byte(0xaa);
        strict_db.seed_verified_block_state(
            snap.block_number,
            snap.block_hash,
            [(
                owner,
                Some(
                    mev_revm::state_db::RethAccount {
                        nonce: 1,
                        balance: U256::from(5_000_000_000_000_000_000u128),
                        code_hash: alloy_primitives::KECCAK256_EMPTY,
                    }
                    .to_account_info(),
                ),
            )],
            Vec::new(),
            Vec::new(),
            &[],
        );
        let strict_revm = Arc::new(
            RevmCoreInner::new_inproc(Arc::clone(&strict_db), hot_pool_threads())
                .expect("strict revm core"),
        );

        struct LifoStrictEval {
            revm: Arc<RevmCoreInner>,
            parent_hash: B256,
            owner: Address,
            slow_started: AtomicBool,
            slow_finished: AtomicBool,
            fast_completed_while_slow_active: AtomicUsize,
            fast_thread_ids: Mutex<Vec<std::thread::ThreadId>>,
            coord_names: Mutex<Vec<String>>,
            direct_strict_rejected_count: AtomicUsize,
            hot_strict_ok_count: AtomicUsize,
        }

        impl OpportunityEvaluator for LifoStrictEval {
            fn evaluate_opportunity_task(
                &self,
                task: &OpportunityTask,
                _ctx: &OpportunityEvalContext<'_>,
            ) -> Result<OpportunityEvalOutcome, String> {
                let tname = std::thread::current()
                    .name()
                    .unwrap_or("<unnamed>")
                    .to_string();
                assert!(
                    tname.starts_with("mev-coord-"),
                    "outer frame coordination MUST run on mev-coord-* (off HOT_POOL!), got {tname}"
                );
                self.coord_names
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .push(tname);

                // Guardrail #1: Direct MDBX access on `mev-coord-*` MUST be rejected by StrictPoolOnly!
                let direct_err = assert_mdbx_ro_thread_allowed(MdbxThreadPolicy::StrictPoolOnly);
                assert!(
                    matches!(direct_err, Err(StateDbError::ThreadDisciplineViolation(_))),
                    "mev-coord-* MUST be rejected by MdbxThreadPolicy::StrictPoolOnly, got {direct_err:?}"
                );
                self.direct_strict_rejected_count
                    .fetch_add(1, Ordering::AcqRel);

                // Every bounded parallel compute / MDBX / REVM stage enters `shared_hot_pool().install(...)`!
                let bal = shared_hot_pool().install(|| -> Result<Option<U256>, String> {
                    assert_mdbx_ro_thread_allowed(MdbxThreadPolicy::StrictPoolOnly)
                        .map_err(|e| e.to_string())?;
                    // Bounded fine-grained `par_iter` work inside `HOT_POOL`.
                    let sum: u64 = (0..64u64)
                        .into_par_iter()
                        .map(|x| {
                            assert_mdbx_ro_thread_allowed(MdbxThreadPolicy::StrictPoolOnly)
                                .expect("par_iter worker must be mev-hot-*");
                            x * x
                        })
                        .sum();
                    assert!(sum > 0);
                    self.revm
                        .read_owner_eth_balance_inproc(self.parent_hash, self.owner)
                })?;
                assert_eq!(bal, Some(U256::from(5_000_000_000_000_000_000u128)));
                self.hot_strict_ok_count.fetch_add(1, Ordering::AcqRel);

                if task.stream_name.eq_ignore_ascii_case("titan-eu") {
                    self.slow_started.store(true, Ordering::Release);
                    // Simulate a 180ms heavy stream holding its outer coordinator frame open with
                    // periodic bounded `HOT_POOL` stages. Under legacy `shared_hot_pool().spawn`,
                    // `bombora`'s `par_iter` could LIFO-steal this super-closure onto `bombora`'s stack!
                    for _ in 0..6 {
                        std::thread::sleep(Duration::from_millis(30));
                        let _ = shared_hot_pool().install(|| {
                            (0..32u64).into_par_iter().map(|v| v + 1).sum::<u64>()
                        });
                    }
                    self.slow_finished.store(true, Ordering::Release);
                } else {
                    self.fast_thread_ids
                        .lock()
                        .unwrap_or_else(|p| p.into_inner())
                        .push(std::thread::current().id());
                    let _ = shared_hot_pool().install(|| {
                        (0..64u64).into_par_iter().map(|v| v * 3).sum::<u64>()
                    });
                    if self.slow_started.load(Ordering::Acquire)
                        && !self.slow_finished.load(Ordering::Acquire)
                    {
                        self.fast_completed_while_slow_active
                            .fetch_add(1, Ordering::AcqRel);
                    }
                }

                Ok(OpportunityEvalOutcome {
                    evaluated: true,
                    skipped_cancelled: false,
                    waves_submitted: 0,
                    reason: None,
                })
            }
        }

        let eval = Arc::new(LifoStrictEval {
            revm: strict_revm,
            parent_hash: snap.block_hash,
            owner,
            slow_started: AtomicBool::new(false),
            slow_finished: AtomicBool::new(false),
            fast_completed_while_slow_active: AtomicUsize::new(0),
            fast_thread_ids: Mutex::new(Vec::new()),
            coord_names: Mutex::new(Vec::new()),
            direct_strict_rejected_count: AtomicUsize::new(0),
            hot_strict_ok_count: AtomicUsize::new(0),
        });
        let rt = SharedEvalRuntime {
            entry_mode: EntryMode::Live,
            clock: Arc::clone(&clock),
            r2_overlay: Arc::clone(&r2_overlay),
            wave_sink: Arc::new(MockWaveSink {
                tag: AtomicUsize::new(0),
            }),
            telemetry: Arc::new(MockTelemetry::default()),
        };
        let dispatcher = UnifiedEvalDispatcher::new_concurrent(rt, Arc::clone(&eval));

        let now = clock.now_unix_ms();
        let slow_task = SearcherCore::normalize_orderflow_event(
            1,
            mk_ss_orderflow_event("titan-eu", 1, 4_001, now),
            Arc::clone(&snap),
            true,
        )
        .expect("norm slow");
        dispatcher.dispatch_task(slow_task);

        let dl = Instant::now() + Duration::from_secs(2);
        while !eval.slow_started.load(Ordering::Acquire) && Instant::now() < dl {
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
        assert!(eval.slow_started.load(Ordering::Acquire));

        // Dispatch 3 sequential fast `bombora` frames WHILE `titan-eu` is mid-flight (~180ms)!
        // ALL 3 must complete rapidly (< 80ms total) WITHOUT LIFO stack-pinning under `titan-eu`,
        // AND reuse the exact same persistent `mev-coord-bombora` OS thread!
        let fast_t0 = Instant::now();
        for seq in 1..=3u64 {
            let fast_task = SearcherCore::normalize_orderflow_event(
                10 + seq,
                mk_ss_orderflow_event("bombora", seq, 4_001, clock.now_unix_ms()),
                Arc::clone(&snap),
                true,
            )
            .expect("norm fast");
            dispatcher.dispatch_task(fast_task);
            let step_dl = Instant::now() + Duration::from_secs(2);
            while eval
                .fast_thread_ids
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .len()
                < seq as usize
                && Instant::now() < step_dl
            {
                tokio::time::sleep(Duration::from_millis(1)).await;
            }
        }
        let fast_elapsed = fast_t0.elapsed();
        assert!(
            fast_elapsed < Duration::from_millis(120),
            "LIFO stack-pinning detected: 3 fast bombora frames took {fast_elapsed:?} while titan-eu ran"
        );
        assert_eq!(
            eval.fast_completed_while_slow_active
                .load(Ordering::Acquire),
            3,
            "all 3 fast bombora frames must finish while slow titan-eu frame is still running"
        );

        dispatcher.drain_all_on_eof().await;
        dispatcher.shutdown();

        let tids = eval
            .fast_thread_ids
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone();
        assert_eq!(tids.len(), 3);
        assert!(
            tids.iter().all(|&id| id == tids[0]),
            "zero thread spawn per frame violated: bombora reused different ThreadIds: {tids:?}"
        );
        assert_eq!(eval.direct_strict_rejected_count.load(Ordering::Acquire), 4);
        assert_eq!(eval.hot_strict_ok_count.load(Ordering::Acquire), 4);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn c11_blockscan_defers_behind_buffered_state_stream_frame_0_and_launches_on_completion() {
        let _hot_test_guard = crate::HOT_POOL_TEST_LOCK.lock().await;
        use mev_contracts::SystemClock;

        let clock: Arc<dyn RuntimeClock> = Arc::new(SystemClock);
        let topo = StaticTopology::build(1, "c11-bs-defer", B256::repeat_byte(0xf2), Vec::new());
        let init = mk_snap_at(Arc::clone(&topo), 5_000, 0x10, 0, 0);
        let snapshots = Arc::new(BlockSnapshotStore::new(init));
        let r2_overlay = Arc::new(R2OverlayCoordinator::new(Arc::clone(&snapshots)));

        struct DelayedPricer(Arc<AtomicBool>);
        impl BlockHeadPricer for DelayedPricer {
            fn price_block(
                &mut self,
                req: &HeadPricingRequest<'_>,
                clock: &dyn RuntimeClock,
            ) -> Result<HeadPricingResult, String> {
                self.0.store(true, Ordering::Release);
                std::thread::sleep(Duration::from_millis(60));
                ZeroCopyOverlayCarryPricer.price_block(req, clock)
            }
        }

        struct DeferOrderEval {
            ss_active: AtomicUsize,
            bs_started_while_ss_active: AtomicUsize,
            events: Mutex<Vec<&'static str>>,
        }

        impl OpportunityEvaluator for DeferOrderEval {
            fn evaluate_opportunity_task(
                &self,
                task: &OpportunityTask,
                _ctx: &OpportunityEvalContext<'_>,
            ) -> Result<OpportunityEvalOutcome, String> {
                match task.source {
                    OpportunitySource::StateStream => {
                        self.ss_active.fetch_add(1, Ordering::AcqRel);
                        self.events
                            .lock()
                            .unwrap_or_else(|p| p.into_inner())
                            .push("ss_start");
                        std::thread::sleep(Duration::from_millis(45));
                        self.events
                            .lock()
                            .unwrap_or_else(|p| p.into_inner())
                            .push("ss_end");
                        self.ss_active.fetch_sub(1, Ordering::AcqRel);
                    }
                    OpportunitySource::BlockScan => {
                        if self.ss_active.load(Ordering::Acquire) > 0 {
                            self.bs_started_while_ss_active
                                .fetch_add(1, Ordering::AcqRel);
                        }
                        self.events
                            .lock()
                            .unwrap_or_else(|p| p.into_inner())
                            .push("bs_run");
                    }
                    _ => {}
                }
                Ok(OpportunityEvalOutcome {
                    evaluated: true,
                    skipped_cancelled: false,
                    waves_submitted: 0,
                    reason: None,
                })
            }
        }

        let pricing_started = Arc::new(AtomicBool::new(false));
        let eval = Arc::new(DeferOrderEval {
            ss_active: AtomicUsize::new(0),
            bs_started_while_ss_active: AtomicUsize::new(0),
            events: Mutex::new(Vec::new()),
        });

        let (block_tx, block_rx) = mpsc::channel::<BlockEvent>(16);
        let (of_tx, of_rx) = mpsc::channel::<OrderflowEvent>(16);
        let clk_p = Arc::clone(&clock);
        let ps_p = Arc::clone(&pricing_started);
        let ev_p = Arc::clone(&eval);

        let producer = tokio::spawn(async move {
            let _ = block_tx
                .send(BlockEvent::NewHead {
                    header: mk_header(5_001, 0x21, 0x10),
                    source: BlockFeedSource::BeaconSse,
                    execution_epoch: 1,
                    received_at_ms: clk_p.now_unix_ms(),
                })
                .await;
            let dl = Instant::now() + Duration::from_secs(2);
            while !ps_p.load(Ordering::Acquire) && Instant::now() < dl {
                tokio::time::sleep(Duration::from_millis(1)).await;
            }
            // Buffer StateStream frame_0 during cutover so it launches FIRST on commit!
            let _ = of_tx
                .send(mk_ss_orderflow_event(
                    "bombora",
                    1,
                    5_002,
                    clk_p.now_unix_ms(),
                ))
                .await;
            let dl_done = Instant::now() + Duration::from_secs(3);
            while ev_p.events.lock().unwrap_or_else(|p| p.into_inner()).len() < 3
                && Instant::now() < dl_done
            {
                tokio::time::sleep(Duration::from_millis(2)).await;
            }
            let _ = block_tx
                .send(BlockEvent::EndOfStream {
                    reason: "bs_defer_done".into(),
                })
                .await;
            drop(block_tx);
            drop(of_tx);
        });

        let mut core = SearcherCore {
            entry_mode: EntryMode::Live,
            safety_config: mk_safety_config(),
            clock: Arc::clone(&clock),
            snapshots,
            r2_overlay,
            block_pricer: Box::new(DelayedPricer(Arc::clone(&pricing_started))),
            block_feed: Box::new(ChannelBlockFeed {
                rx: block_rx,
                epoch: AtomicU64::new(0),
            }),
            orderflow_feed: Box::new(ChannelOrderflowFeed {
                rx: of_rx,
                stopped: AtomicBool::new(false),
            }),
            wave_sink: Arc::new(MockWaveSink {
                tag: AtomicUsize::new(0),
            }),
            telemetry: Arc::new(MockTelemetry::default()),
        };

        let summary = core
            .run_until_complete_with_shared_evaluator(Arc::clone(&eval))
            .await
            .expect("BlockScan deferral run must succeed");
        producer.await.expect("producer joined");

        assert_eq!(
            eval.bs_started_while_ss_active.load(Ordering::Acquire),
            0,
            "BlockScan MUST NOT contend with buffered StateStream frame_0!"
        );
        let events = eval.events.lock().unwrap_or_else(|p| p.into_inner()).clone();
        assert_eq!(
            events,
            vec!["ss_start", "ss_end", "bs_run"],
            "BlockScan must defer cleanly behind frame_0 and launch immediately after frame_0 finishes"
        );
        assert_eq!(
            summary
                .dispatched_by_source
                .get(&OpportunitySource::BlockScan)
                .copied(),
            Some(1),
            "BlockScan must still run on 100% of blocks!"
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn c11_p0_02_block_scan_yields_at_most_once_per_block_never_starves_under_continuous_overlap()
    {
        let _hot_test_guard = crate::HOT_POOL_TEST_LOCK.lock().await;
        use mev_contracts::SystemClock;

        let clock: Arc<dyn RuntimeClock> = Arc::new(SystemClock);
        let topo = StaticTopology::build(1, "c11-p0-02-bs", B256::repeat_byte(0xf3), Vec::new());
        let init = mk_snap_at(Arc::clone(&topo), 6_000, 0x10, 0, 0);
        let snapshots = Arc::new(BlockSnapshotStore::new(init));
        let r2_overlay = Arc::new(R2OverlayCoordinator::new(Arc::clone(&snapshots)));

        struct DelayedPricer(Arc<AtomicBool>);
        impl BlockHeadPricer for DelayedPricer {
            fn price_block(
                &mut self,
                req: &HeadPricingRequest<'_>,
                clock: &dyn RuntimeClock,
            ) -> Result<HeadPricingResult, String> {
                self.0.store(true, Ordering::Release);
                std::thread::sleep(Duration::from_millis(60));
                ZeroCopyOverlayCarryPricer.price_block(req, clock)
            }
        }

        // Continuous overlapping dual-stream (`bombora` + `titan-eu`) + chained frames so
        // `ss_active >= 1` continuously while `BlockScan` MUST still launch immediately right
        // after the VERY FIRST `StateStream` frame (`bombora` seq=1) completes!
        struct ContinuousOverlapEval {
            ss_active: AtomicUsize,
            ss_completed: AtomicUsize,
            bs_saw_ss_active: AtomicUsize,
            bs_saw_ss_completed: AtomicUsize,
            bs_done: AtomicBool,
        }

        impl OpportunityEvaluator for ContinuousOverlapEval {
            fn evaluate_opportunity_task(
                &self,
                task: &OpportunityTask,
                _ctx: &OpportunityEvalContext<'_>,
            ) -> Result<OpportunityEvalOutcome, String> {
                match task.source {
                    OpportunitySource::StateStream => {
                        let stream = task.stream_name.as_str();
                        let seq = match task.victim_context.as_ref() {
                            Some(OrderflowPayload::StateStream(f)) => f.seq,
                            _ => 0,
                        };
                        self.ss_active.fetch_add(1, Ordering::AcqRel);
                        let sleep_ms = if stream == "bombora" && seq == 1 {
                            25
                        } else {
                            // Titan-EU seq=1 and Bombora chained seq=2 stay active way past 25ms!
                            140
                        };
                        std::thread::sleep(Duration::from_millis(sleep_ms));
                        self.ss_completed.fetch_add(1, Ordering::AcqRel);
                        self.ss_active.fetch_sub(1, Ordering::AcqRel);
                    }
                    OpportunitySource::BlockScan => {
                        self.bs_saw_ss_active
                            .store(self.ss_active.load(Ordering::Acquire), Ordering::Release);
                        self.bs_saw_ss_completed
                            .store(self.ss_completed.load(Ordering::Acquire), Ordering::Release);
                        self.bs_done.store(true, Ordering::Release);
                    }
                    _ => {}
                }
                Ok(OpportunityEvalOutcome {
                    evaluated: true,
                    skipped_cancelled: false,
                    waves_submitted: 0,
                    reason: None,
                })
            }
        }

        let pricing_started = Arc::new(AtomicBool::new(false));
        let eval = Arc::new(ContinuousOverlapEval {
            ss_active: AtomicUsize::new(0),
            ss_completed: AtomicUsize::new(0),
            bs_saw_ss_active: AtomicUsize::new(0),
            bs_saw_ss_completed: AtomicUsize::new(0),
            bs_done: AtomicBool::new(false),
        });

        let (block_tx, block_rx) = mpsc::channel::<BlockEvent>(16);
        let (of_tx, of_rx) = mpsc::channel::<OrderflowEvent>(32);
        let clk_p = Arc::clone(&clock);
        let ps_p = Arc::clone(&pricing_started);
        let ev_p = Arc::clone(&eval);

        let producer = tokio::spawn(async move {
            let _ = block_tx
                .send(BlockEvent::NewHead {
                    header: mk_header(6_001, 0x31, 0x10),
                    source: BlockFeedSource::BeaconSse,
                    execution_epoch: 1,
                    received_at_ms: clk_p.now_unix_ms(),
                })
                .await;
            let dl = Instant::now() + Duration::from_secs(2);
            while !ps_p.load(Ordering::Acquire) && Instant::now() < dl {
                tokio::time::sleep(Duration::from_millis(1)).await;
            }
            // Buffer BOTH bombora seq=1 (25ms) AND titan-eu seq=1 (140ms) during cutover!
            let _ = of_tx
                .send(mk_ss_orderflow_event(
                    "bombora",
                    1,
                    6_002,
                    clk_p.now_unix_ms(),
                ))
                .await;
            let _ = of_tx
                .send(mk_ss_orderflow_event(
                    "titan-eu",
                    1,
                    6_002,
                    clk_p.now_unix_ms(),
                ))
                .await;
            // Wait until both have started, then enqueue bombora seq=2 (140ms) so bombora chains
            // immediately while titan-eu is ALSO still active (`state_stream_in_flight == 2`)!
            let dl_start = Instant::now() + Duration::from_secs(2);
            while ev_p.ss_active.load(Ordering::Acquire) < 2 && Instant::now() < dl_start {
                tokio::time::sleep(Duration::from_millis(1)).await;
            }
            let _ = of_tx
                .send(mk_ss_orderflow_event(
                    "bombora",
                    2,
                    6_002,
                    clk_p.now_unix_ms(),
                ))
                .await;

            // BlockScan MUST finish while titan-eu (140ms) & bombora seq=2 (140ms) are STILL active!
            let dl_bs = Instant::now() + Duration::from_secs(3);
            while !ev_p.bs_done.load(Ordering::Acquire) && Instant::now() < dl_bs {
                tokio::time::sleep(Duration::from_millis(2)).await;
            }
            let _ = block_tx
                .send(BlockEvent::EndOfStream {
                    reason: "p0_02_overlap_done".into(),
                })
                .await;
            drop(block_tx);
            drop(of_tx);
        });

        let mut core = SearcherCore {
            entry_mode: EntryMode::Live,
            safety_config: mk_safety_config(),
            clock: Arc::clone(&clock),
            snapshots,
            r2_overlay,
            block_pricer: Box::new(DelayedPricer(Arc::clone(&pricing_started))),
            block_feed: Box::new(ChannelBlockFeed {
                rx: block_rx,
                epoch: AtomicU64::new(0),
            }),
            orderflow_feed: Box::new(ChannelOrderflowFeed {
                rx: of_rx,
                stopped: AtomicBool::new(false),
            }),
            wave_sink: Arc::new(MockWaveSink {
                tag: AtomicUsize::new(0),
            }),
            telemetry: Arc::new(MockTelemetry::default()),
        };

        let summary = core
            .run_until_complete_with_shared_evaluator(Arc::clone(&eval))
            .await
            .expect("P0-02 continuous overlap run must succeed");
        producer.await.expect("producer joined");

        assert!(
            eval.bs_done.load(Ordering::Acquire),
            "BlockScan MUST complete on block 6_001!"
        );
        assert!(
            eval.bs_saw_ss_completed.load(Ordering::Acquire) >= 1,
            "BlockScan must yield behind the first StateStream frame completion"
        );
        assert!(
            eval.bs_saw_ss_active.load(Ordering::Acquire) >= 1,
            "P0-02: BlockScan MUST launch immediately after the first StateStream frame completes EVEN WHILE other/chained StateStream frames remain active (ss_active={})!",
            eval.bs_saw_ss_active.load(Ordering::Acquire)
        );
        assert_eq!(
            summary
                .dispatched_by_source
                .get(&OpportunitySource::BlockScan)
                .copied(),
            Some(1)
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn c12_2a_unified_dispatcher_serial_and_concurrent_zero_dual_track() {
        let _hot_test_guard = crate::HOT_POOL_TEST_LOCK.lock().await;
        use mev_contracts::SystemClock;

        let topo = StaticTopology::build(
            1,
            "c12-2a-unified-fp",
            B256::repeat_byte(0xc2),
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

        #[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
        struct UnifiedTaskOutcomeRow {
            source: OpportunitySource,
            block_number: u64,
            target_block: Option<u64>,
            waves_submitted: u64,
            admission_pre_verified: bool,
        }

        struct DeterministicWaveEvaluator {
            outcomes: Mutex<Vec<UnifiedTaskOutcomeRow>>,
            completed_count: AtomicUsize,
        }

        impl OpportunityEvaluator for DeterministicWaveEvaluator {
            fn evaluate_opportunity_task(
                &self,
                task: &OpportunityTask,
                ctx: &OpportunityEvalContext<'_>,
            ) -> Result<OpportunityEvalOutcome, String> {
                let now_ms = ctx.clock.now_unix_ms();
                let candidate = WaveCandidate {
                    stream_name: task.stream_name.clone(),
                    connection_epoch: 1,
                    seq: task.task_id,
                    target_block: task
                        .target_block
                        .unwrap_or(task.block_snapshot.block_number + 1),
                    parent_block: task.block_snapshot.block_number,
                    head_hash: task.block_snapshot.block_hash,
                    graph_generation: task.block_snapshot.graph_generation,
                    execution_epoch: task.block_snapshot.execution_epoch,
                    logical_replacement_uuid: format!("c12-2a-{:?}-{}", task.source, task.task_id),
                    cancel_gen: 0,
                    revision: 1,
                    wave_index: 0,
                    edge_ids: task.seed_edge_ids.clone(),
                    executor_address: Address::repeat_byte(0xee),
                    profit_token: WETH,
                    gross_profit_wei: U256::from(10_000u64),
                    net_profit_wei: U256::from(9_000u64),
                    coinbase_bid_wei: U256::from(1_000u64),
                    gas_limit: 200_000,
                    max_fee_per_gas_wei: 10_000_000_000,
                    max_priority_fee_per_gas_wei: 1_000_000_000,
                    nonce: 0,
                    calldata: Bytes::from_static(&[0x16]),
                    pinned_venue_versions: Vec::new(),
                    shared_state_versions: Vec::new(),
                    quote_expiry_ms: now_ms + 5_000,
                    frame_deadline_ms: now_ms + 5_000,
                    received_at_ms: task.received_at_ms,
                    eval_started_at_ms: now_ms,
                };
                let disp = ctx.wave_sink.submit_wave(&candidate, ctx.clock);
                let waves_submitted = u64::from(disp.kind == WaveDispositionKind::DryRunSignedReady);
                self.outcomes
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .push(UnifiedTaskOutcomeRow {
                        source: task.source,
                        block_number: task.block_snapshot.block_number,
                        target_block: task.target_block,
                        waves_submitted,
                        admission_pre_verified: ctx.admission_pre_verified,
                    });
                self.completed_count.fetch_add(1, Ordering::AcqRel);
                Ok(OpportunityEvalOutcome {
                    evaluated: true,
                    skipped_cancelled: false,
                    waves_submitted,
                    reason: None,
                })
            }
        }

        async fn run_mode_scenario(
            topo: Arc<StaticTopology>,
            async_hot_pool_dispatch: bool,
        ) -> (SearcherRunSummary, Vec<UnifiedTaskOutcomeRow>, usize) {
            let clock: Arc<dyn RuntimeClock> = Arc::new(SystemClock);
            let init = mk_snap_at(Arc::clone(&topo), 10_000, 0x10, 0, 0);
            let snapshots = Arc::new(BlockSnapshotStore::new(init));
            let r2_overlay = Arc::new(R2OverlayCoordinator::new(Arc::clone(&snapshots)));
            let wave_sink = Arc::new(MockWaveSink {
                tag: AtomicUsize::new(0),
            });
            let evaluator = Arc::new(DeterministicWaveEvaluator {
                outcomes: Mutex::new(Vec::new()),
                completed_count: AtomicUsize::new(0),
            });
            let (block_tx, block_rx) = mpsc::channel::<BlockEvent>(16);
            let (of_tx, of_rx) = mpsc::channel::<OrderflowEvent>(32);

            let clk_p = Arc::clone(&clock);
            let eval_p = Arc::clone(&evaluator);
            let producer = tokio::spawn(async move {
                let wait_for = |target: usize| {
                    let ev = Arc::clone(&eval_p);
                    async move {
                        let dl = Instant::now() + Duration::from_secs(3);
                        while ev.completed_count.load(Ordering::Acquire) < target
                            && Instant::now() < dl
                        {
                            tokio::time::sleep(Duration::from_millis(1)).await;
                        }
                        assert_eq!(ev.completed_count.load(Ordering::Acquire), target);
                    }
                };

                // Block 10_001 -> BlockScan + StateStream + MevShare + PublicMempool (paced so
                // Tier 2 enters when Tier 1 is idle, guaranteeing deterministic parity across both modes!).
                let _ = block_tx
                    .send(BlockEvent::NewHead {
                        header: mk_header(10_001, 0x21, 0x10),
                        source: BlockFeedSource::ReplayDisk,
                        execution_epoch: 1,
                        received_at_ms: clk_p.now_unix_ms(),
                    })
                    .await;
                wait_for(1).await;

                let _ = of_tx
                    .send(mk_ss_orderflow_event(
                        "titan-eu",
                        1,
                        10_002,
                        clk_p.now_unix_ms(),
                    ))
                    .await;
                wait_for(2).await;

                let _ = of_tx
                    .send(OrderflowEvent {
                        stream_kind: OrderflowStreamKind::MevShare,
                        stream_name: "mev-share".into(),
                        tier: OrderflowStreamKind::MevShare.hot_pool_tier(),
                        connection_epoch: 1,
                        seq: 2,
                        target_block: Some(10_002),
                        received_at_ms: clk_p.now_unix_ms(),
                        payload: OrderflowPayload::MevShare {
                            hint_hash: B256::repeat_byte(0x41),
                            logs_json: "[]".into(),
                        },
                        cancel_token: Arc::new(AtomicBool::new(false)),
                    })
                    .await;
                wait_for(3).await;

                let _ = of_tx
                    .send(OrderflowEvent {
                        stream_kind: OrderflowStreamKind::PublicMempool,
                        stream_name: "public-mempool".into(),
                        tier: OrderflowStreamKind::PublicMempool.hot_pool_tier(),
                        connection_epoch: 1,
                        seq: 3,
                        target_block: Some(10_002),
                        received_at_ms: clk_p.now_unix_ms(),
                        payload: OrderflowPayload::PublicMempool {
                            tx_hash: B256::repeat_byte(0x42),
                            from: Address::repeat_byte(0x01),
                            to: Some(POOL_A),
                            raw_tx: Bytes::from_static(&[0x02, 0xf8]),
                        },
                        cancel_token: Arc::new(AtomicBool::new(false)),
                    })
                    .await;
                wait_for(4).await;

                // Block 10_002 -> BlockScan + Servo + MevBlocker + Claim!
                let _ = block_tx
                    .send(BlockEvent::NewHead {
                        header: mk_header(10_002, 0x22, 0x21),
                        source: BlockFeedSource::ReplayDisk,
                        execution_epoch: 2,
                        received_at_ms: clk_p.now_unix_ms(),
                    })
                    .await;
                wait_for(5).await;

                let _ = of_tx
                    .send(OrderflowEvent {
                        stream_kind: OrderflowStreamKind::Servo,
                        stream_name: "servo".into(),
                        tier: OrderflowStreamKind::Servo.hot_pool_tier(),
                        connection_epoch: 1,
                        seq: 4,
                        target_block: Some(10_003),
                        received_at_ms: clk_p.now_unix_ms(),
                        payload: OrderflowPayload::Servo {
                            order_id: "servo-unified-1".into(),
                            target_block: 10_003,
                            raw_payload: "{}".into(),
                        },
                        cancel_token: Arc::new(AtomicBool::new(false)),
                    })
                    .await;
                wait_for(6).await;

                let _ = of_tx
                    .send(OrderflowEvent {
                        stream_kind: OrderflowStreamKind::MevBlocker,
                        stream_name: "mev-blocker".into(),
                        tier: OrderflowStreamKind::MevBlocker.hot_pool_tier(),
                        connection_epoch: 1,
                        seq: 5,
                        target_block: Some(10_003),
                        received_at_ms: clk_p.now_unix_ms(),
                        payload: OrderflowPayload::MevBlocker {
                            tx_hash: B256::repeat_byte(0x43),
                            hint_json: "{}".into(),
                        },
                        cancel_token: Arc::new(AtomicBool::new(false)),
                    })
                    .await;
                wait_for(7).await;

                let _ = of_tx
                    .send(OrderflowEvent {
                        stream_kind: OrderflowStreamKind::Claim,
                        stream_name: "claim".into(),
                        tier: OrderflowStreamKind::Claim.hot_pool_tier(),
                        connection_epoch: 1,
                        seq: 6,
                        target_block: Some(10_003),
                        received_at_ms: clk_p.now_unix_ms(),
                        payload: OrderflowPayload::Claim {
                            claim_id: "claim-unified-1".into(),
                            target_contract: CLAIM_TARGET,
                            target_block: 10_003,
                        },
                        cancel_token: Arc::new(AtomicBool::new(false)),
                    })
                    .await;
                wait_for(8).await;

                let _ = block_tx
                    .send(BlockEvent::EndOfStream {
                        reason: "c12_2a_done".into(),
                    })
                    .await;
                drop(block_tx);
                drop(of_tx);
            });

            let mut core = SearcherCore {
                entry_mode: EntryMode::Replay,
                safety_config: mk_safety_config(),
                clock,
                snapshots,
                r2_overlay,
                block_pricer: Box::new(ZeroCopyOverlayCarryPricer),
                block_feed: Box::new(ChannelBlockFeed {
                    rx: block_rx,
                    epoch: AtomicU64::new(0),
                }),
                orderflow_feed: Box::new(ChannelOrderflowFeed {
                    rx: of_rx,
                    stopped: AtomicBool::new(false),
                }),
                wave_sink: Arc::clone(&wave_sink) as Arc<dyn WaveSink>,
                telemetry: Arc::new(MockTelemetry::default()),
            };

            let summary = core
                .run_until_complete_with_options(
                    Arc::clone(&evaluator),
                    SearcherRunOptions {
                        async_hot_pool_dispatch,
                        allow_cutover_preemption: false,
                        max_blocks: None,
                        disable_wall_deadlines: false,
                    },
                )
                .await
                .expect("unified dispatcher scenario must succeed");
            producer.await.expect("producer joined");

            let mut rows = evaluator
                .outcomes
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .clone();
            rows.sort();
            let waves = wave_sink.tag.load(Ordering::Acquire);
            (summary, rows, waves)
        }

        let (serial_sum, serial_rows, serial_waves) =
            run_mode_scenario(Arc::clone(&topo), false).await;
        let (conc_sum, conc_rows, conc_waves) = run_mode_scenario(Arc::clone(&topo), true).await;

        assert_eq!(serial_sum.snapshots_committed, 2);
        assert_eq!(conc_sum.snapshots_committed, 2);
        assert_eq!(serial_sum.block_events_processed, conc_sum.block_events_processed);
        assert_eq!(
            serial_sum.orderflow_events_processed,
            conc_sum.orderflow_events_processed
        );
        assert_eq!(
            serial_sum.stale_orderflow_events_skipped,
            conc_sum.stale_orderflow_events_skipped
        );
        assert_eq!(serial_sum.opportunity_tasks_dispatched, 8);
        assert_eq!(
            serial_sum.opportunity_tasks_dispatched,
            conc_sum.opportunity_tasks_dispatched
        );
        assert_eq!(serial_sum.dispatched_by_source, conc_sum.dispatched_by_source);
        assert_eq!(serial_sum.shutdown_phases, ShutdownPhase::ORDERED_SEQUENCE.to_vec());
        assert_eq!(conc_sum.shutdown_phases, ShutdownPhase::ORDERED_SEQUENCE.to_vec());
        assert_eq!(serial_waves, 8);
        assert_eq!(conc_waves, 8);
        assert_eq!(
            serial_rows, conc_rows,
            "SerialDrain and ConcurrentLive MUST produce identical task outcomes & wave counts via ONE UnifiedEvalDispatcher!"
        );
        assert!(
            serial_rows.iter().all(|r| r.admission_pre_verified),
            "SerialDrain must flow through UnifiedEvalDispatcher single-admission path"
        );
        assert!(
            conc_rows.iter().all(|r| r.admission_pre_verified),
            "ConcurrentLive must flow through UnifiedEvalDispatcher single-admission path"
        );

        // Verify direct `SearcherCore::evaluate_opportunity_task` bypassing `UnifiedEvalDispatcher`
        // leaves `ctx.admission_pre_verified == false` (fail-closed standalone check!).
        let direct_snap = mk_snap_at(Arc::clone(&topo), 10_010, 0x30, 1, 1);
        let direct_snaps = Arc::new(BlockSnapshotStore::new(Arc::clone(&direct_snap)));
        let direct_r2 = Arc::new(R2OverlayCoordinator::new(Arc::clone(&direct_snaps)));
        let direct_eval = DeterministicWaveEvaluator {
            outcomes: Mutex::new(Vec::new()),
            completed_count: AtomicUsize::new(0),
        };
        let direct_core = SearcherCore {
            entry_mode: EntryMode::Replay,
            safety_config: mk_safety_config(),
            clock: Arc::new(SystemClock),
            snapshots: direct_snaps,
            r2_overlay: direct_r2,
            block_pricer: Box::new(ZeroCopyOverlayCarryPricer),
            block_feed: Box::new(ReadyQueueBlockFeed {
                events: VecDeque::new(),
                yield_before_pop: false,
                epoch: AtomicU64::new(1),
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
        let direct_task =
            SearcherCore::build_block_scan_task(99, Arc::clone(&direct_snap), 1_798_500_000_000, true);
        let _ = direct_core
            .evaluate_opportunity_task(&direct_task, &direct_eval)
            .expect("direct eval");
        assert!(
            !direct_eval.outcomes.lock().unwrap_or_else(|p| p.into_inner())[0]
                .admission_pre_verified,
            "direct evaluate_opportunity_task bypassing UnifiedEvalDispatcher must pass admission_pre_verified=false"
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn c12_2a_claim_shares_best_effort_tier_with_mempool_and_blockscan_ranks_after_both() {
        let _hot_test_guard = crate::HOT_POOL_TEST_LOCK.lock().await;
        use crate::evaluator::{UnifiedEvaluatorConfig, UnifiedOpportunityEvaluator};
        use mev_contracts::SystemClock;
        use mev_revm::revm_core::{hot_pool_threads, try_acquire_hot_pool_permit, RevmCoreInner};

        // 1. Verify exact 5-tier user-locked priority ladder via canonical `ComputePriorityTier`
        //    and `UnifiedComputeScheduler` table (ZERO dual active flat pools in Sub-Commit A!).
        let sched = shared_compute_scheduler();
        assert!(ComputePriorityTier::CriticalCutover < ComputePriorityTier::HighPriority);
        assert!(ComputePriorityTier::HighPriority < ComputePriorityTier::BestEffort);
        assert!(ComputePriorityTier::BestEffort < ComputePriorityTier::BlockScan);
        assert!(ComputePriorityTier::BlockScan < ComputePriorityTier::BackgroundBulk);

        for src in [
            OpportunitySource::StateStream,
            OpportunitySource::MevShare,
            OpportunitySource::Servo,
            OpportunitySource::MevBlocker,
        ] {
            assert_eq!(
                sched.tier_for_opportunity(src),
                ComputePriorityTier::HighPriority
            );
        }
        assert_eq!(
            sched.tier_for_opportunity(OpportunitySource::PublicMempool),
            ComputePriorityTier::BestEffort
        );
        assert_eq!(
            sched.tier_for_opportunity(OpportunitySource::Claim),
            ComputePriorityTier::BestEffort
        );
        assert_eq!(
            sched.tier_for_opportunity(OpportunitySource::BlockScan),
            ComputePriorityTier::BlockScan
        );
        // Note (`C12.2B`): `shared_flat_hot_pool()` is now actively used by flat REVM leaves
        // (`revm_core.rs` + `settlement.rs`), so Sub-Commit A's lazy-uninitialized assertion is
        // retired here while preserving full 5-tier scheduler admission & metrics assertions.
        let sched_snap_before = sched.metrics_snapshot();

        let clock: Arc<dyn RuntimeClock> = Arc::new(SystemClock);
        let topo = StaticTopology::build(1, "c12-2a-tier-fp", B256::repeat_byte(0xc3), Vec::new());
        let snap = mk_snap_at(Arc::clone(&topo), 7_000, 0x10, 1, 1);
        let snapshots = Arc::new(BlockSnapshotStore::new(Arc::clone(&snap)));
        let r2_overlay = Arc::new(R2OverlayCoordinator::new(Arc::clone(&snapshots)));

        // 2. Verify Tier 2 (`PublicMempool` & `Claim`) shed behind Tier 1 (`StateStream` AND
        //    independent `MevShare`) with separate per-source metrics, and hold ONE single
        //    `HotPoolPermit` across evaluation when Tier 1 is idle!
        struct TierProbeEval {
            ss_started: AtomicBool,
            release_ss: AtomicBool,
            ms_started: AtomicBool,
            release_ms: AtomicBool,
            ss_active: AtomicUsize,
            ms_active: AtomicUsize,
            be_ran_while_tier1_active: AtomicUsize,
            mempool_ran: AtomicUsize,
            claim_ran: AtomicUsize,
            be_saw_held_permit: AtomicUsize,
            be_saw_pre_verified: AtomicUsize,
        }

        impl OpportunityEvaluator for TierProbeEval {
            fn evaluate_opportunity_task(
                &self,
                task: &OpportunityTask,
                ctx: &OpportunityEvalContext<'_>,
            ) -> Result<OpportunityEvalOutcome, String> {
                match task.source {
                    OpportunitySource::StateStream => {
                        self.ss_active.fetch_add(1, Ordering::AcqRel);
                        self.ss_started.store(true, Ordering::Release);
                        let dl = Instant::now() + Duration::from_secs(3);
                        while !self.release_ss.load(Ordering::Acquire) && Instant::now() < dl {
                            std::thread::sleep(Duration::from_millis(1));
                        }
                        self.ss_active.fetch_sub(1, Ordering::AcqRel);
                    }
                    OpportunitySource::MevShare => {
                        self.ms_active.fetch_add(1, Ordering::AcqRel);
                        self.ms_started.store(true, Ordering::Release);
                        let dl = Instant::now() + Duration::from_secs(3);
                        while !self.release_ms.load(Ordering::Acquire) && Instant::now() < dl {
                            std::thread::sleep(Duration::from_millis(1));
                        }
                        self.ms_active.fetch_sub(1, Ordering::AcqRel);
                    }
                    OpportunitySource::PublicMempool | OpportunitySource::Claim => {
                        assert_eq!(task.tier, HotPoolTier::BestEffortMempool);
                        if self.ss_active.load(Ordering::Acquire) > 0
                            || self.ms_active.load(Ordering::Acquire) > 0
                        {
                            self.be_ran_while_tier1_active
                                .fetch_add(1, Ordering::AcqRel);
                        }
                        if shared_hot_pool_dispatcher().best_effort_in_flight() >= 1 {
                            self.be_saw_held_permit.fetch_add(1, Ordering::AcqRel);
                        }
                        if ctx.admission_pre_verified {
                            self.be_saw_pre_verified.fetch_add(1, Ordering::AcqRel);
                        }
                        if task.source == OpportunitySource::PublicMempool {
                            self.mempool_ran.fetch_add(1, Ordering::AcqRel);
                        } else {
                            self.claim_ran.fetch_add(1, Ordering::AcqRel);
                        }
                    }
                    _ => {}
                }
                Ok(OpportunityEvalOutcome {
                    evaluated: true,
                    skipped_cancelled: false,
                    waves_submitted: 0,
                    reason: None,
                })
            }
        }

        let probe_eval = Arc::new(TierProbeEval {
            ss_started: AtomicBool::new(false),
            release_ss: AtomicBool::new(false),
            ms_started: AtomicBool::new(false),
            release_ms: AtomicBool::new(false),
            ss_active: AtomicUsize::new(0),
            ms_active: AtomicUsize::new(0),
            be_ran_while_tier1_active: AtomicUsize::new(0),
            mempool_ran: AtomicUsize::new(0),
            claim_ran: AtomicUsize::new(0),
            be_saw_held_permit: AtomicUsize::new(0),
            be_saw_pre_verified: AtomicUsize::new(0),
        });
        let rt = SharedEvalRuntime {
            entry_mode: EntryMode::Live,
            clock: Arc::clone(&clock),
            r2_overlay: Arc::clone(&r2_overlay),
            wave_sink: Arc::new(MockWaveSink {
                tag: AtomicUsize::new(0),
            }),
            telemetry: Arc::new(MockTelemetry::default()),
        };
        let disp = UnifiedEvalDispatcher::new_concurrent(rt, Arc::clone(&probe_eval));
        let now = clock.now_unix_ms();

        let mk_mempool = |id: u64, s: &Arc<BlockSnapshot>| {
            SearcherCore::normalize_orderflow_event(
                id,
                OrderflowEvent {
                    stream_kind: OrderflowStreamKind::PublicMempool,
                    stream_name: "public-mempool".into(),
                    tier: HotPoolTier::BestEffortMempool,
                    connection_epoch: 1,
                    seq: id,
                    target_block: Some(s.block_number + 1),
                    received_at_ms: now,
                    payload: OrderflowPayload::PublicMempool {
                        tx_hash: B256::repeat_byte((id & 0xff) as u8),
                        from: Address::repeat_byte(0x01),
                        to: Some(POOL_A),
                        raw_tx: Bytes::from_static(&[0x02, 0xf8]),
                    },
                    cancel_token: Arc::new(AtomicBool::new(false)),
                },
                Arc::clone(s),
                true,
            )
            .expect("norm mempool")
        };
        let mk_claim = |id: u64, s: &Arc<BlockSnapshot>| {
            SearcherCore::normalize_orderflow_event(
                id,
                OrderflowEvent {
                    stream_kind: OrderflowStreamKind::Claim,
                    stream_name: "claim".into(),
                    tier: HotPoolTier::BestEffortMempool,
                    connection_epoch: 1,
                    seq: id,
                    target_block: Some(s.block_number + 1),
                    received_at_ms: now,
                    payload: OrderflowPayload::Claim {
                        claim_id: format!("claim-{id}"),
                        target_contract: CLAIM_TARGET,
                        target_block: s.block_number + 1,
                    },
                    cancel_token: Arc::new(AtomicBool::new(false)),
                },
                Arc::clone(s),
                true,
            )
            .expect("norm claim")
        };

        // 2a. Hold Tier 1 StateStream active -> 5 PublicMempool + 4 Claim MUST ALL shed!
        let ss_task = SearcherCore::normalize_orderflow_event(
            1,
            mk_ss_orderflow_event("titan-eu", 1, 7_001, now),
            Arc::clone(&snap),
            true,
        )
        .expect("norm ss");
        disp.dispatch_task(ss_task);
        let dl = Instant::now() + Duration::from_secs(2);
        while !probe_eval.ss_started.load(Ordering::Acquire) && Instant::now() < dl {
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
        assert!(probe_eval.ss_started.load(Ordering::Acquire));

        for seq in 10..15u64 {
            disp.dispatch_task(mk_mempool(seq, &snap));
        }
        for seq in 20..24u64 {
            disp.dispatch_task(mk_claim(seq, &snap));
        }
        let m1 = disp.best_effort_metrics();
        assert_eq!(m1.mempool_dropped_r29, 0);
        assert_eq!(m1.claim_dropped_r29, 4);
        assert_eq!(m1.total_dropped_r29, 4);
        assert_eq!(m1.mempool_admitted, 0);
        assert_eq!(m1.claim_admitted, 0);

        probe_eval.release_ss.store(true, Ordering::Release);
        disp.drain_all_on_eof().await;
        assert_eq!(probe_eval.mempool_ran.load(Ordering::Acquire), 5);
        assert_eq!(probe_eval.be_ran_while_tier1_active.load(Ordering::Acquire), 0);

        // 2b. Hold Tier 1 MevShare active -> 1 PublicMempool queues + 1 Claim sheds!
        let ms_task = SearcherCore::normalize_orderflow_event(
            30,
            OrderflowEvent {
                stream_kind: OrderflowStreamKind::MevShare,
                stream_name: "mev-share".into(),
                tier: HotPoolTier::HighPriority,
                connection_epoch: 1,
                seq: 30,
                target_block: Some(7_001),
                received_at_ms: now,
                payload: OrderflowPayload::MevShare {
                    hint_hash: B256::repeat_byte(0x55),
                    logs_json: "[]".into(),
                },
                cancel_token: Arc::new(AtomicBool::new(false)),
            },
            Arc::clone(&snap),
            true,
        )
        .expect("norm ms");
        disp.dispatch_task(ms_task);
        let dl_ms = Instant::now() + Duration::from_secs(2);
        while !probe_eval.ms_started.load(Ordering::Acquire) && Instant::now() < dl_ms {
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
        assert!(probe_eval.ms_started.load(Ordering::Acquire));
        disp.dispatch_task(mk_mempool(31, &snap));
        disp.dispatch_task(mk_claim(32, &snap));
        let m2 = disp.best_effort_metrics();
        assert_eq!(m2.mempool_dropped_r29, 0);
        assert_eq!(m2.claim_dropped_r29, 5);
        assert_eq!(m2.total_dropped_r29, 5);

        probe_eval.release_ms.store(true, Ordering::Release);
        disp.drain_all_on_eof().await;
        assert_eq!(probe_eval.mempool_ran.load(Ordering::Acquire), 6);

        // 2c. Now Tier 1 is idle -> BOTH PublicMempool and Claim execute with single held permit!
        disp.dispatch_task(mk_mempool(40, &snap));
        disp.drain_all_on_eof().await;
        disp.dispatch_task(mk_claim(41, &snap));
        disp.drain_all_on_eof().await;

        let m3 = disp.best_effort_metrics();
        assert_eq!(m3.mempool_admitted, 7);
        assert_eq!(m3.claim_admitted, 1);
        assert_eq!(probe_eval.mempool_ran.load(Ordering::Acquire), 7);
        assert_eq!(probe_eval.claim_ran.load(Ordering::Acquire), 1);
        assert_eq!(probe_eval.be_ran_while_tier1_active.load(Ordering::Acquire), 0);
        assert_eq!(
            probe_eval.be_saw_held_permit.load(Ordering::Acquire),
            8,
            "UnifiedEvalDispatcher MUST hold ONE BestEffortMempool permit across evaluation (zero drop-before-eval)!"
        );
        assert_eq!(
            probe_eval.be_saw_pre_verified.load(Ordering::Acquire),
            8,
            "UnifiedEvalDispatcher MUST pass admission_pre_verified=true to evaluator"
        );
        assert_eq!(
            shared_hot_pool_dispatcher().best_effort_in_flight(),
            0,
            "single held BestEffortMempool permit must be cleanly released on drain"
        );
        disp.shutdown();

        // 3. Verify `evaluator.rs` honors `ctx.admission_pre_verified`:
        //    - When `true` (SearcherCore already holds the sole permit on a saturated host),
        //      Claim does NOT self-reject with `hot_pool_rejected:`;
        //    - When `false` (standalone evaluator test), Claim fails closed with `hot_pool_rejected:`.
        {
            let revm = Arc::new(
                RevmCoreInner::new_memory_only_inproc(hot_pool_threads()).expect("memory revm"),
            );
            let ueval = UnifiedOpportunityEvaluator::new(
                UnifiedEvaluatorConfig::default(),
                revm,
                None,
                None,
                None,
            );
            let sink = MockWaveSink {
                tag: AtomicUsize::new(0),
            };
            let tel = MockTelemetry::default();
            let claim_t = mk_claim(50, &snap);

            let max_be = shared_hot_pool_dispatcher()
                .config()
                .best_effort_max_in_flight;
            let mut held = Vec::new();
            for _ in 0..max_be {
                held.push(
                    try_acquire_hot_pool_permit(HotPoolTier::BestEffortMempool)
                        .expect("saturate best effort permits"),
                );
            }
            let ctx_pre = OpportunityEvalContext {
                entry_mode: EntryMode::Live,
                clock: clock.as_ref(),
                r2_overlay: r2_overlay.as_ref(),
                wave_sink: &sink,
                telemetry: &tel,
                admission_pre_verified: true,
                admission_wait_us: 0,
                tier_yield_count: 0,
            };
            let (_, rec_pre) = ueval
                .evaluate_opportunity_task_detailed(&claim_t, &ctx_pre)
                .expect("pre-verified claim eval");
            assert_eq!(
                rec_pre.outcome_label, "claim_no_provider",
                "admission_pre_verified=true MUST skip redundant second permit acquire and NOT self-reject!"
            );

            let ctx_standalone = OpportunityEvalContext {
                admission_pre_verified: false,
                ..ctx_pre
            };
            let (_, rec_sat) = ueval
                .evaluate_opportunity_task_detailed(&claim_t, &ctx_standalone)
                .expect("standalone saturated claim eval");
            assert_eq!(
                rec_sat.outcome_label, "hot_pool_rejected:BestEffortSaturated",
                "standalone Claim with admission_pre_verified=false MUST fail closed when permits are saturated"
            );
            drop(held);

            let _hp = try_acquire_hot_pool_permit(HotPoolTier::HighPriority)
                .expect("acquire HighPriority guard");
            let (_, rec_hp) = ueval
                .evaluate_opportunity_task_detailed(&claim_t, &ctx_standalone)
                .expect("standalone hp-active claim eval");
            assert_eq!(
                rec_hp.outcome_label, "hot_pool_rejected:HighPriorityActive",
                "standalone Claim MUST shed under HighPriorityActive identically to PublicMempool"
            );
        }
        // Verify `UnifiedComputeScheduler` recorded real admitted/shed events while keeping
        // `shared_flat_hot_pool` & `shared_flat_bulk_pool` strictly lazy!
        let sched_snap_after = sched.metrics_snapshot();
        assert!(
            sched_snap_after.tier1_high_priority.admitted
                > sched_snap_before.tier1_high_priority.admitted,
            "UnifiedComputeScheduler must record real Tier 1 AdmissionLease admissions"
        );
        assert!(
            sched_snap_after.public_mempool_admitted > sched_snap_before.public_mempool_admitted
                && sched_snap_after.claim_admitted > sched_snap_before.claim_admitted,
            "UnifiedComputeScheduler must record separate Tier 2 mempool & claim admissions"
        );

        // 4. Verify Tier 3 `BlockScan` ranks strictly AFTER BOTH Tier 2 (`Claim` & `PublicMempool`)
        //    AND Tier 1, never permanently starves under continuous overlap, and cancels immediately
        //    on new head!
        struct BlockScanOrderEval {
            claim_started: AtomicBool,
            release_claim: AtomicBool,
            mempool_started: AtomicBool,
            release_mempool: AtomicBool,
            slow_bs_started: AtomicBool,
            slow_bs_cancelled: AtomicBool,
            ss_active: AtomicUsize,
            ss_completed: AtomicUsize,
            overlap_bs_saw_ss_active: AtomicUsize,
            overlap_bs_done: AtomicBool,
            events: Mutex<Vec<String>>,
        }

        impl OpportunityEvaluator for BlockScanOrderEval {
            fn evaluate_opportunity_task(
                &self,
                task: &OpportunityTask,
                _ctx: &OpportunityEvalContext<'_>,
            ) -> Result<OpportunityEvalOutcome, String> {
                let bn = task.block_snapshot.block_number;
                match task.source {
                    OpportunitySource::Claim => {
                        self.events
                            .lock()
                            .unwrap_or_else(|p| p.into_inner())
                            .push(format!("claim_start:{bn}"));
                        self.claim_started.store(true, Ordering::Release);
                        let dl = Instant::now() + Duration::from_secs(3);
                        while !self.release_claim.load(Ordering::Acquire) && Instant::now() < dl {
                            std::thread::sleep(Duration::from_millis(1));
                        }
                        self.events
                            .lock()
                            .unwrap_or_else(|p| p.into_inner())
                            .push(format!("claim_end:{bn}"));
                    }
                    OpportunitySource::PublicMempool => {
                        self.events
                            .lock()
                            .unwrap_or_else(|p| p.into_inner())
                            .push(format!("mempool_start:{bn}"));
                        self.mempool_started.store(true, Ordering::Release);
                        let dl = Instant::now() + Duration::from_secs(3);
                        while !self.release_mempool.load(Ordering::Acquire) && Instant::now() < dl {
                            std::thread::sleep(Duration::from_millis(1));
                        }
                        self.events
                            .lock()
                            .unwrap_or_else(|p| p.into_inner())
                            .push(format!("mempool_end:{bn}"));
                    }
                    OpportunitySource::StateStream => {
                        let seq = match task.victim_context.as_ref() {
                            Some(OrderflowPayload::StateStream(f)) => f.seq,
                            _ => 0,
                        };
                        self.ss_active.fetch_add(1, Ordering::AcqRel);
                        let sleep_ms = if task.stream_name == "bombora" && seq == 1 {
                            20
                        } else {
                            130
                        };
                        std::thread::sleep(Duration::from_millis(sleep_ms));
                        self.ss_completed.fetch_add(1, Ordering::AcqRel);
                        self.ss_active.fetch_sub(1, Ordering::AcqRel);
                    }
                    OpportunitySource::BlockScan => {
                        if bn == 7_003 {
                            self.overlap_bs_saw_ss_active
                                .store(self.ss_active.load(Ordering::Acquire), Ordering::Release);
                            self.overlap_bs_done.store(true, Ordering::Release);
                        } else if bn == 7_004 {
                            self.slow_bs_started.store(true, Ordering::Release);
                            let dl = Instant::now() + Duration::from_millis(500);
                            while Instant::now() < dl {
                                if task.cancel_token.load(Ordering::Acquire) {
                                    self.slow_bs_cancelled.store(true, Ordering::Release);
                                    return Ok(OpportunityEvalOutcome {
                                        evaluated: false,
                                        skipped_cancelled: true,
                                        waves_submitted: 0,
                                        reason: Some("cancelled_on_new_head".to_string()),
                                    });
                                }
                                std::thread::sleep(Duration::from_millis(1));
                            }
                        } else {
                            self.events
                                .lock()
                                .unwrap_or_else(|p| p.into_inner())
                                .push(format!("bs_run:{bn}"));
                        }
                    }
                    _ => {}
                }
                Ok(OpportunityEvalOutcome {
                    evaluated: true,
                    skipped_cancelled: false,
                    waves_submitted: 0,
                    reason: None,
                })
            }
        }

        let order_eval = Arc::new(BlockScanOrderEval {
            claim_started: AtomicBool::new(false),
            release_claim: AtomicBool::new(false),
            mempool_started: AtomicBool::new(false),
            release_mempool: AtomicBool::new(false),
            slow_bs_started: AtomicBool::new(false),
            slow_bs_cancelled: AtomicBool::new(false),
            ss_active: AtomicUsize::new(0),
            ss_completed: AtomicUsize::new(0),
            overlap_bs_saw_ss_active: AtomicUsize::new(0),
            overlap_bs_done: AtomicBool::new(false),
            events: Mutex::new(Vec::new()),
        });

        let snap_7001 = mk_snap_at(Arc::clone(&topo), 7_001, 0x21, 1, 1);
        let snaps_ord = Arc::new(BlockSnapshotStore::new(Arc::clone(&snap_7001)));
        let r2_ord = Arc::new(R2OverlayCoordinator::new(Arc::clone(&snaps_ord)));
        let rt_ord = SharedEvalRuntime {
            entry_mode: EntryMode::Live,
            clock: Arc::clone(&clock),
            r2_overlay: Arc::clone(&r2_ord),
            wave_sink: Arc::new(MockWaveSink {
                tag: AtomicUsize::new(0),
            }),
            telemetry: Arc::new(MockTelemetry::default()),
        };
        let disp_ord = UnifiedEvalDispatcher::new_concurrent(rt_ord, Arc::clone(&order_eval));

        // 4a. BlockScan(7001) defers strictly behind active Claim(7001)!
        disp_ord.dispatch_task(mk_claim(101, &snap_7001));
        let dl_c = Instant::now() + Duration::from_secs(2);
        while !order_eval.claim_started.load(Ordering::Acquire) && Instant::now() < dl_c {
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
        disp_ord.dispatch_task(SearcherCore::build_block_scan_task(
            102,
            Arc::clone(&snap_7001),
            now,
            true,
        ));
        tokio::time::sleep(Duration::from_millis(25)).await;
        assert_eq!(
            order_eval
                .events
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .as_slice(),
            &["claim_start:7001".to_string()],
            "Tier 3 BlockScan MUST NOT run while Tier 2 Claim is active!"
        );
        order_eval.release_claim.store(true, Ordering::Release);
        disp_ord.drain_all_on_eof().await;
        assert_eq!(
            order_eval
                .events
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .as_slice(),
            &[
                "claim_start:7001".to_string(),
                "claim_end:7001".to_string(),
                "bs_run:7001".to_string(),
            ],
            "Tier 3 BlockScan must execute immediately after Tier 2 Claim completes!"
        );

        // 4b. BlockScan(7002) defers strictly behind active PublicMempool(7002)!
        let hdr_7002 = mk_header(7_002, 0x22, 0x21);
        let tr_7002 = r2_ord.on_new_head(&hdr_7002, clock.as_ref());
        let snap_7002 = mk_snap_at(Arc::clone(&topo), 7_002, 0x22, tr_7002.execution_epoch, 2);
        r2_ord
            .commit_block_snapshot(Arc::clone(&snap_7002), CommitSnapshotMeta::default())
            .expect("commit 7002");
        order_eval
            .events
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clear();
        disp_ord.dispatch_task(mk_mempool(201, &snap_7002));
        let dl_m = Instant::now() + Duration::from_secs(2);
        while !order_eval.mempool_started.load(Ordering::Acquire) && Instant::now() < dl_m {
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
        disp_ord.dispatch_task(SearcherCore::build_block_scan_task(
            202,
            Arc::clone(&snap_7002),
            now,
            true,
        ));
        tokio::time::sleep(Duration::from_millis(25)).await;
        assert_eq!(
            order_eval
                .events
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .as_slice(),
            &["mempool_start:7002".to_string()],
            "Tier 3 BlockScan MUST NOT run while Tier 2 PublicMempool is active!"
        );
        order_eval.release_mempool.store(true, Ordering::Release);
        disp_ord.drain_all_on_eof().await;
        assert_eq!(
            order_eval
                .events
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .as_slice(),
            &[
                "mempool_start:7002".to_string(),
                "mempool_end:7002".to_string(),
                "bs_run:7002".to_string(),
            ],
            "Tier 3 BlockScan must execute immediately after Tier 2 PublicMempool completes!"
        );

        // 4c. Bounded 1-yield anti-starvation on Block 7003 under continuous overlapping Tier 1!
        let hdr_7003 = mk_header(7_003, 0x23, 0x22);
        let tr_7003 = r2_ord.on_new_head(&hdr_7003, clock.as_ref());
        let snap_7003 = mk_snap_at(Arc::clone(&topo), 7_003, 0x23, tr_7003.execution_epoch, 3);
        r2_ord
            .commit_block_snapshot(Arc::clone(&snap_7003), CommitSnapshotMeta::default())
            .expect("commit 7003");
        disp_ord.dispatch_task(
            SearcherCore::normalize_orderflow_event(
                301,
                mk_ss_orderflow_event("bombora", 1, 7_004, now),
                Arc::clone(&snap_7003),
                true,
            )
            .expect("norm b1"),
        );
        disp_ord.dispatch_task(
            SearcherCore::normalize_orderflow_event(
                302,
                mk_ss_orderflow_event("titan-eu", 1, 7_004, now),
                Arc::clone(&snap_7003),
                true,
            )
            .expect("norm t1"),
        );
        let dl_ov = Instant::now() + Duration::from_secs(2);
        while order_eval.ss_active.load(Ordering::Acquire) < 2 && Instant::now() < dl_ov {
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
        disp_ord.dispatch_task(SearcherCore::build_block_scan_task(
            303,
            Arc::clone(&snap_7003),
            now,
            true,
        ));
        disp_ord.dispatch_task(
            SearcherCore::normalize_orderflow_event(
                304,
                mk_ss_orderflow_event("bombora", 2, 7_004, now),
                Arc::clone(&snap_7003),
                true,
            )
            .expect("norm b2"),
        );
        disp_ord.drain_all_on_eof().await;
        assert!(
            order_eval.overlap_bs_done.load(Ordering::Acquire),
            "BlockScan MUST NOT permanently starve under continuous overlapping traffic!"
        );
        assert!(
            order_eval.overlap_bs_saw_ss_active.load(Ordering::Acquire) >= 1,
            "BlockScan must launch via bounded 1-yield anti-starvation even while overlapping streams stay active"
        );

        // 4d. Immediate cancel on new head (Block 7004 -> cancel_old_epoch_tasks)!
        let hdr_7004 = mk_header(7_004, 0x24, 0x23);
        let tr_7004 = r2_ord.on_new_head(&hdr_7004, clock.as_ref());
        let snap_7004 = mk_snap_at(Arc::clone(&topo), 7_004, 0x24, tr_7004.execution_epoch, 4);
        r2_ord
            .commit_block_snapshot(Arc::clone(&snap_7004), CommitSnapshotMeta::default())
            .expect("commit 7004");
        disp_ord.dispatch_task(SearcherCore::build_block_scan_task(
            401,
            Arc::clone(&snap_7004),
            now,
            true,
        ));
        let dl_slow = Instant::now() + Duration::from_secs(2);
        while !order_eval.slow_bs_started.load(Ordering::Acquire) && Instant::now() < dl_slow {
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
        let cancel_t0 = Instant::now();
        disp_ord.cancel_old_epoch_tasks(tr_7004.execution_epoch + 1);
        disp_ord.drain_all_on_eof().await;
        let cancel_elapsed = cancel_t0.elapsed();
        assert!(
            order_eval.slow_bs_cancelled.load(Ordering::Acquire),
            "BlockScan MUST cancel immediately on new head!"
        );
        assert!(
            cancel_elapsed < Duration::from_millis(150),
            "BlockScan new-head cancellation took too long: {cancel_elapsed:?}"
        );
        disp_ord.shutdown();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn c12_3c_searcher_core_cutover_uses_prepare_snapshot_enum_table_and_handles_superseded_discard(
    ) {
        let _hot_test_guard = crate::HOT_POOL_TEST_LOCK.lock().await;
        use mev_contracts::{StaticEdgeRecord, StaticTopology, TokenMarkRate, VirtualClock};

        let clock: Arc<dyn RuntimeClock> = Arc::new(VirtualClock::new(1_798_400_000_000));
        let pool_a = Address::repeat_byte(0x41);
        let pool_b = Address::repeat_byte(0x42);
        let topo = StaticTopology::build(
            1,
            "c12-3c-sc-p5",
            B256::repeat_byte(0xd1),
            vec![
                StaticEdgeRecord {
                    edge_id: "sc:e1".into(),
                    pool_address: pool_a,
                    instance_key: format!("v2:{pool_a:#x}"),
                    token_in: WETH,
                    token_out: USDC,
                    state_resource_key: format!("{pool_a:#x}"),
                    conflict_resources: vec![format!("{pool_a:#x}")],
                    is_standby: false,
                    is_protocol: false,
                    conversion: true,
                    leaves_standing_position: false,
                    slot_kind: "swap".into(),
                    protocol_action: None,
                    edge_kind: "swap".into(),
                },
                StaticEdgeRecord {
                    edge_id: "sc:e2".into(),
                    pool_address: pool_b,
                    instance_key: format!("v2:{pool_b:#x}"),
                    token_in: USDC,
                    token_out: WETH,
                    state_resource_key: format!("{pool_b:#x}"),
                    conflict_resources: vec![format!("{pool_b:#x}")],
                    is_standby: false,
                    is_protocol: false,
                    conversion: true,
                    leaves_standing_position: false,
                    slot_kind: "swap".into(),
                    protocol_action: None,
                    edge_kind: "swap".into(),
                },
            ],
        );

        let init = mk_snap_at(Arc::clone(&topo), 2_000, 0x01, 0, 0);
        let snapshots = Arc::new(BlockSnapshotStore::new(init));
        let r2_overlay = Arc::new(R2OverlayCoordinator::new(Arc::clone(&snapshots)));

        struct CountingP5Pricer {
            committed_table: Option<Arc<UnifiedEnumTable>>,
            pending_table: Option<(B256, u64, Arc<UnifiedEnumTable>)>,
            prepare_calls: Arc<AtomicU64>,
            incremental_calls: Arc<AtomicU64>,
            committed_calls: Arc<AtomicU64>,
            discarded_calls: Arc<AtomicU64>,
            slow_block_number: Option<u64>,
            slow_block_started: Arc<AtomicBool>,
            slow_block_release: Arc<AtomicBool>,
        }

        impl BlockHeadPricer for CountingP5Pricer {
            fn price_block(
                &mut self,
                req: &HeadPricingRequest<'_>,
                _clock: &dyn RuntimeClock,
            ) -> Result<HeadPricingResult, String> {
                if self.slow_block_number == Some(req.header.number) {
                    self.slow_block_started.store(true, Ordering::Release);
                    let dl = Instant::now() + Duration::from_secs(2);
                    while !self.slow_block_release.load(Ordering::Acquire) && Instant::now() < dl {
                        std::thread::sleep(Duration::from_millis(2));
                    }
                }
                let mut quotes = req.prev_snapshot.quote_overlay.quotes.clone();
                let bonus = (req.header.number - 2_000) * 10_000_000_000_000u64;
                quotes.insert(
                    "sc:e1".into(),
                    EdgeQuoteEntry {
                        amount_in_raw: U256::from(1_000_000_000_000_000_000u128),
                        amount_out_raw: U256::from(2_000_000_000u64),
                    },
                );
                quotes.insert(
                    "sc:e2".into(),
                    EdgeQuoteEntry {
                        amount_in_raw: U256::from(2_000_000_000u64),
                        amount_out_raw: U256::from(
                            1_050_000_000_000_000_000u128 + u128::from(bonus),
                        ),
                    },
                );
                let next_overlay = Arc::new(QuoteOverlay {
                    block_number: req.header.number,
                    block_hash: req.header.hash,
                    quotes,
                    changed_edge_ids: BTreeSet::from(["sc:e2".into()]),
                    removed_edge_ids: BTreeSet::new(),
                    disabled_edge_ids: BTreeSet::new(),
                    token_to_weth_ratios: BTreeMap::from([(WETH, TokenMarkRate::one())]),
                    force_refresh_edge_ids: BTreeSet::new(),
                });
                let next_snapshot = build_next_block_snapshot(
                    req.prev_snapshot,
                    req.execution_epoch,
                    req.prev_snapshot.graph_generation + 1,
                    req.header.number,
                    req.header.hash,
                    req.header.parent_hash,
                    req.header.timestamp_sec,
                    req.header.base_fee_per_gas_wei,
                    req.header.base_fee_per_gas_wei,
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

            fn prepare_snapshot_enum_table(
                &mut self,
                next_snapshot: &BlockSnapshot,
                allow_protocol_repeats: bool,
            ) -> Option<Result<Arc<UnifiedEnumTable>, String>> {
                self.prepare_calls.fetch_add(1, Ordering::AcqRel);
                self.pending_table = None;
                let res = if let Some(ref prev) = self.committed_table {
                    self.incremental_calls.fetch_add(1, Ordering::AcqRel);
                    UnifiedEnumTable::rebuild_next_block_from_prev(
                        prev.as_ref(),
                        next_snapshot,
                        allow_protocol_repeats,
                    )
                    .map(Arc::new)
                } else {
                    UnifiedEnumTable::from_block_snapshot(
                        next_snapshot,
                        WETH,
                        allow_protocol_repeats,
                    )
                    .map(Arc::new)
                };
                if let Ok(ref tbl) = res {
                    self.pending_table = Some((
                        next_snapshot.block_hash,
                        next_snapshot.graph_generation,
                        Arc::clone(tbl),
                    ));
                }
                Some(res)
            }

            fn on_snapshot_committed(&mut self, block_hash: B256, graph_generation: u64) {
                self.committed_calls.fetch_add(1, Ordering::AcqRel);
                if let Some((bh, gg, tbl)) = self.pending_table.take() {
                    if bh == block_hash && gg == graph_generation {
                        self.committed_table = Some(tbl);
                    }
                }
            }

            fn on_snapshot_discarded(&mut self) {
                self.discarded_calls.fetch_add(1, Ordering::AcqRel);
                self.pending_table = None;
            }
        }

        let prepare_calls = Arc::new(AtomicU64::new(0));
        let incremental_calls = Arc::new(AtomicU64::new(0));
        let committed_calls = Arc::new(AtomicU64::new(0));
        let discarded_calls = Arc::new(AtomicU64::new(0));
        let slow_started = Arc::new(AtomicBool::new(false));
        let slow_release = Arc::new(AtomicBool::new(false));

        let (block_tx, block_rx) = mpsc::channel::<BlockEvent>(16);
        let (of_tx, of_rx) = mpsc::channel::<OrderflowEvent>(4);
        let slow_started_p = Arc::clone(&slow_started);
        let slow_release_p = Arc::clone(&slow_release);
        let committed_p = Arc::clone(&committed_calls);

        let producer = tokio::spawn(async move {
            let _ = block_tx
                .send(BlockEvent::NewHead {
                    header: mk_header(2_001, 0x02, 0x01),
                    source: BlockFeedSource::ReplayDisk,
                    execution_epoch: 1,
                    received_at_ms: 1_798_400_000_010,
                })
                .await;
            let dl1 = Instant::now() + Duration::from_secs(3);
            while committed_p.load(Ordering::Acquire) < 1 && Instant::now() < dl1 {
                tokio::time::sleep(Duration::from_millis(2)).await;
            }
            let _ = block_tx
                .send(BlockEvent::NewHead {
                    header: mk_header(2_002, 0x03, 0x02),
                    source: BlockFeedSource::ReplayDisk,
                    execution_epoch: 2,
                    received_at_ms: 1_798_400_000_020,
                })
                .await;
            let dl2 = Instant::now() + Duration::from_secs(3);
            while committed_p.load(Ordering::Acquire) < 2 && Instant::now() < dl2 {
                tokio::time::sleep(Duration::from_millis(2)).await;
            }
            // Emit Block 2003 (held inside `price_block`), then supersede it with Block 2004!
            let _ = block_tx
                .send(BlockEvent::NewHead {
                    header: mk_header(2_003, 0x04, 0x03),
                    source: BlockFeedSource::ReplayDisk,
                    execution_epoch: 3,
                    received_at_ms: 1_798_400_000_030,
                })
                .await;
            let dl3 = Instant::now() + Duration::from_secs(3);
            while !slow_started_p.load(Ordering::Acquire) && Instant::now() < dl3 {
                tokio::time::sleep(Duration::from_millis(2)).await;
            }
            let _ = block_tx
                .send(BlockEvent::NewHead {
                    header: mk_header(2_004, 0x05, 0x04),
                    source: BlockFeedSource::ReplayDisk,
                    execution_epoch: 4,
                    received_at_ms: 1_798_400_000_040,
                })
                .await;
            tokio::time::sleep(Duration::from_millis(25)).await;
            slow_release_p.store(true, Ordering::Release);

            let dl4 = Instant::now() + Duration::from_secs(3);
            while committed_p.load(Ordering::Acquire) < 3 && Instant::now() < dl4 {
                tokio::time::sleep(Duration::from_millis(2)).await;
            }
            let _ = block_tx
                .send(BlockEvent::EndOfStream {
                    reason: "c12_3c_p5_done".into(),
                })
                .await;
            drop(block_tx);
            drop(of_tx);
        });

        let telemetry = Arc::new(MockTelemetry::default());
        let mut core = SearcherCore {
            entry_mode: EntryMode::Replay,
            safety_config: mk_safety_config(),
            clock: Arc::clone(&clock),
            snapshots,
            r2_overlay: Arc::clone(&r2_overlay),
            block_pricer: Box::new(CountingP5Pricer {
                committed_table: None,
                pending_table: None,
                prepare_calls: Arc::clone(&prepare_calls),
                incremental_calls: Arc::clone(&incremental_calls),
                committed_calls: Arc::clone(&committed_calls),
                discarded_calls: Arc::clone(&discarded_calls),
                slow_block_number: Some(2_003),
                slow_block_started: Arc::clone(&slow_started),
                slow_block_release: Arc::clone(&slow_release),
            }),
            block_feed: Box::new(ChannelBlockFeed {
                rx: block_rx,
                epoch: AtomicU64::new(0),
            }),
            orderflow_feed: Box::new(ChannelOrderflowFeed {
                rx: of_rx,
                stopped: AtomicBool::new(false),
            }),
            wave_sink: Arc::new(MockWaveSink {
                tag: AtomicUsize::new(0),
            }),
            telemetry: Arc::clone(&telemetry) as Arc<dyn TelemetryAndJournal>,
        };

        let summary = core
            .run_until_complete_with_options(
                Arc::new(NoopOpportunityEvaluator),
                SearcherRunOptions {
                    async_hot_pool_dispatch: true,
                    allow_cutover_preemption: true,
                    max_blocks: None,
                    disable_wall_deadlines: false,
                },
            )
            .await
            .expect("run_until_complete_with_options");
        producer.await.expect("producer join");

        assert_eq!(
            summary.snapshots_committed, 3,
            "blocks 2001, 2002, and 2004 commit while 2003 is superseded"
        );
        assert_eq!(committed_calls.load(Ordering::Acquire), 3);
        assert_eq!(
            discarded_calls.load(Ordering::Acquire),
            1,
            "superseded Block 2003 MUST invoke on_snapshot_discarded exactly once!"
        );
        assert_eq!(
            prepare_calls.load(Ordering::Acquire),
            3,
            "superseded Block 2003 skips wasted enum table build when execution_epoch already advanced; blocks 2001, 2002, 2004 build"
        );
        assert_eq!(
            incremental_calls.load(Ordering::Acquire),
            2,
            "Blocks 2002 and 2004 MUST both execute P5 rebuild_next_block_from_prev from last committed baseline"
        );

        let committed_snap = r2_overlay.current_snapshot();
        assert_eq!(committed_snap.block_number, 2_004);
        let prebuilt = r2_overlay
            .current_prebuilt_enum_table()
            .expect("prebuilt table published for 2004");
        let full_ref =
            UnifiedEnumTable::from_block_snapshot(committed_snap.as_ref(), WETH, true)
                .expect("full ref");
        assert!(
            prebuilt
                .load_closure()
                .expect("prebuilt closure")
                .is_bit_identical(full_ref.load_closure().expect("full closure").as_ref()),
            "SearcherCore P5 prebuilt enum table after superseded cutover MUST be bit-identical to full build"
        );
    }

    #[tokio::test]
    async fn c13_searcher_core_table_driven_queue_deadline_ms() {
        let _hot_test_guard = crate::HOT_POOL_TEST_LOCK.lock().await;
        let vclock = Arc::new(VirtualClock::new(1_799_050_000_000));
        let topo = StaticTopology::build(1, "c13-queue-dl", B256::repeat_byte(0xc5), Vec::new());
        let snap = mk_snap_at(Arc::clone(&topo), 26_728_500, 0xc5, 1, 1);
        let snapshots = Arc::new(BlockSnapshotStore::new(Arc::clone(&snap)));
        let r2 = Arc::new(R2OverlayCoordinator::new(Arc::clone(&snapshots)));
        r2.commit_block_snapshot(Arc::clone(&snap), CommitSnapshotMeta::default())
            .expect("commit snap");

        struct PerSourceGatedEval {
            mev_share_started: AtomicBool,
            servo_started: AtomicBool,
            release: AtomicBool,
            executed: Mutex<Vec<(OpportunitySource, u64)>>,
            profiles: SourceExecutionProfileTable,
        }

        impl OpportunityEvaluator for PerSourceGatedEval {
            fn evaluate_opportunity_task(
                &self,
                task: &OpportunityTask,
                _ctx: &OpportunityEvalContext<'_>,
            ) -> Result<OpportunityEvalOutcome, String> {
                if task.task_id == 1 {
                    self.mev_share_started.store(true, Ordering::Release);
                    let dl = Instant::now() + Duration::from_secs(2);
                    while !self.release.load(Ordering::Acquire) && Instant::now() < dl {
                        std::thread::sleep(Duration::from_millis(1));
                    }
                } else if task.task_id == 2 {
                    self.servo_started.store(true, Ordering::Release);
                    let dl = Instant::now() + Duration::from_secs(2);
                    while !self.release.load(Ordering::Acquire) && Instant::now() < dl {
                        std::thread::sleep(Duration::from_millis(1));
                    }
                }
                self.executed
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .push((task.source, task.task_id));
                Ok(OpportunityEvalOutcome {
                    evaluated: true,
                    skipped_cancelled: false,
                    waves_submitted: 0,
                    reason: None,
                })
            }

            fn source_execution_profiles(&self) -> Option<SourceExecutionProfileTable> {
                Some(self.profiles.clone())
            }
        }

        // Customize Servo queue_deadline_ms = 120ms while MevShare stays at canonical 400ms.
        let mut profiles = SourceExecutionProfileTable::default();
        let mut servo_prof = profiles.profile_for(OpportunitySource::Servo);
        servo_prof.queue_deadline_ms = 120;
        profiles.set_profile(OpportunitySource::Servo, servo_prof);

        let eval = Arc::new(PerSourceGatedEval {
            mev_share_started: AtomicBool::new(false),
            servo_started: AtomicBool::new(false),
            release: AtomicBool::new(false),
            executed: Mutex::new(Vec::new()),
            profiles: profiles.clone(),
        });
        let rt = SharedEvalRuntime {
            entry_mode: EntryMode::Live,
            clock: Arc::clone(&vclock) as Arc<dyn RuntimeClock>,
            r2_overlay: Arc::clone(&r2),
            wave_sink: Arc::new(MockWaveSink {
                tag: AtomicUsize::new(0),
            }),
            telemetry: Arc::new(MockTelemetry::default()),
        };
        let disp = UnifiedEvalDispatcher::new_concurrent(rt, Arc::clone(&eval));
        assert_eq!(
            disp.core.effective_queue_deadline_ms(OpportunitySource::MevShare),
            400
        );
        assert_eq!(
            disp.core.effective_queue_deadline_ms(OpportunitySource::Servo),
            120
        );
        assert_eq!(
            disp.core.effective_queue_deadline_ms(OpportunitySource::MevBlocker),
            400
        );
        assert_eq!(
            disp.core.effective_queue_deadline_ms(OpportunitySource::PublicMempool),
            500
        );

        let mk_ms = |id: u64, h: B256, ts: u64| OpportunityTask {
            task_id: id,
            source: OpportunitySource::MevShare,
            stream_name: "mev-share".into(),
            tier: HotPoolTier::HighPriority,
            block_snapshot: Arc::clone(&snap),
            state_diff_overlay: None,
            r2_targets: Vec::new(),
            seed_edge_ids: Vec::new(),
            victim_context: Some(OrderflowPayload::MevShare {
                hint_hash: h,
                logs_json: "[]".into(),
            }),
            channel_hint: None,
            target_block: Some(26_728_501),
            received_at_ms: ts,
            cancel_token: Arc::new(AtomicBool::new(false)),
        };
        let mk_servo = |id: u64, oid: &str, ts: u64| OpportunityTask {
            task_id: id,
            source: OpportunitySource::Servo,
            stream_name: "servo".into(),
            tier: HotPoolTier::HighPriority,
            block_snapshot: Arc::clone(&snap),
            state_diff_overlay: None,
            r2_targets: Vec::new(),
            seed_edge_ids: Vec::new(),
            victim_context: Some(OrderflowPayload::Servo {
                order_id: oid.into(),
                target_block: 26_728_501,
                raw_payload: "{}".into(),
            }),
            channel_hint: None,
            target_block: Some(26_728_501),
            received_at_ms: ts,
            cancel_token: Arc::new(AtomicBool::new(false)),
        };

        let t0 = vclock.now_unix_ms();
        // Start active MevShare (id=1) and Servo (id=2).
        disp.dispatch_task(mk_ms(1, B256::repeat_byte(0x01), t0));
        disp.dispatch_task(mk_servo(2, "servo-active", t0));
        let wait_dl = Instant::now() + Duration::from_secs(2);
        while !eval.mev_share_started.load(Ordering::Acquire) && Instant::now() < wait_dl {
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
        assert!(eval.mev_share_started.load(Ordering::Acquire));

        // Queue one MevShare victim (id=3, 400ms deadline) and one Servo victim (id=4, 120ms deadline).
        let t_ms_queued = mk_ms(3, B256::repeat_byte(0x03), t0);
        let t_ms_cancel = Arc::clone(&t_ms_queued.cancel_token);
        let t_servo_queued = mk_servo(4, "servo-exp", t0);
        let t_servo_cancel = Arc::clone(&t_servo_queued.cancel_token);
        disp.dispatch_task(t_ms_queued);
        disp.dispatch_task(t_servo_queued);

        // Advance VirtualClock by 200ms: past Servo's 120ms deadline, BEFORE MevShare's 400ms deadline!
        vclock.advance_ms(200);
        eval.release.store(true, Ordering::Release);
        disp.drain_all_on_eof().await;

        assert!(
            t_servo_cancel.load(Ordering::Acquire),
            "Servo queued task must expire & cancel at +200ms (> 120ms table queue_deadline_ms)"
        );
        assert!(
            !t_ms_cancel.load(Ordering::Acquire),
            "MevShare queued task must NOT expire at +200ms (< 400ms table queue_deadline_ms)"
        );
        let executed = eval.executed.lock().unwrap_or_else(|p| p.into_inner()).clone();
        assert!(
            executed.contains(&(OpportunitySource::MevShare, 3)),
            "MevShare queued task (id=3) must execute; executed={executed:?}"
        );
        assert!(
            !executed.contains(&(OpportunitySource::Servo, 4)),
            "Servo expired task (id=4) must be pruned; executed={executed:?}"
        );
    }

    #[tokio::test]
    async fn fix_r2_3_cutover_buffered_victim_queue_deadline_and_stale_expiry() {
        let _hot_test_guard = crate::HOT_POOL_TEST_LOCK.lock().await;
        assert_eq!(VICTIM_ORDERFLOW_MAX_AGE_MS, 4_000);

        let vclock = Arc::new(VirtualClock::new(1_799_060_000_000));
        let topo = StaticTopology::build(1, "fix-r2-3-cutover-dl", B256::repeat_byte(0xc6), Vec::new());
        let snap = mk_snap_at(Arc::clone(&topo), 26_750_914, 0xc6, 1, 1);
        let snapshots = Arc::new(BlockSnapshotStore::new(Arc::clone(&snap)));
        let r2 = Arc::new(R2OverlayCoordinator::new(Arc::clone(&snapshots)));
        r2.commit_block_snapshot(Arc::clone(&snap), CommitSnapshotMeta::default())
            .expect("commit snap");

        struct GateableVictimEval {
            gated_task_id: AtomicU64,
            gated_started: AtomicBool,
            release_gate: AtomicBool,
            executed: Mutex<Vec<(OpportunitySource, u64)>>,
        }

        impl OpportunityEvaluator for GateableVictimEval {
            fn evaluate_opportunity_task(
                &self,
                task: &OpportunityTask,
                _ctx: &OpportunityEvalContext<'_>,
            ) -> Result<OpportunityEvalOutcome, String> {
                if task.task_id == self.gated_task_id.load(Ordering::Acquire) {
                    self.gated_started.store(true, Ordering::Release);
                    let dl = Instant::now() + Duration::from_secs(2);
                    while !self.release_gate.load(Ordering::Acquire) && Instant::now() < dl {
                        std::thread::sleep(Duration::from_millis(1));
                    }
                }
                self.executed
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .push((task.source, task.task_id));
                Ok(OpportunityEvalOutcome {
                    evaluated: true,
                    skipped_cancelled: false,
                    waves_submitted: 0,
                    reason: None,
                })
            }
        }

        let eval = Arc::new(GateableVictimEval {
            gated_task_id: AtomicU64::new(0),
            gated_started: AtomicBool::new(false),
            release_gate: AtomicBool::new(false),
            executed: Mutex::new(Vec::new()),
        });
        let rt = SharedEvalRuntime {
            entry_mode: EntryMode::Live,
            clock: Arc::clone(&vclock) as Arc<dyn RuntimeClock>,
            r2_overlay: Arc::clone(&r2),
            wave_sink: Arc::new(MockWaveSink {
                tag: AtomicUsize::new(0),
            }),
            telemetry: Arc::new(MockTelemetry::default()),
        };
        let disp = UnifiedEvalDispatcher::new_concurrent(rt, Arc::clone(&eval));

        // Canonical table queue deadlines remain 100% unchanged.
        assert_eq!(
            disp.core.effective_queue_deadline_ms(OpportunitySource::MevBlocker),
            400
        );
        assert_eq!(
            disp.core.effective_queue_deadline_ms(OpportunitySource::MevShare),
            400
        );
        assert_eq!(
            disp.core.effective_queue_deadline_ms(OpportunitySource::Servo),
            400
        );
        assert_eq!(
            disp.core.effective_queue_deadline_ms(OpportunitySource::PublicMempool),
            500
        );

        // 1. Direct `compute_independent_deadline_ms` checks across fresh, ~850ms cutover-buffered,
        //    near-cap (3800ms), and stale (>4000ms) ages, plus StateStream untouched verification.
        let t0 = vclock.now_unix_ms();
        assert_eq!(
            disp.core
                .compute_independent_deadline_ms(OpportunitySource::MevBlocker, t0),
            t0 + 400
        );
        vclock.advance_ms(850);
        assert_eq!(
            disp.core
                .compute_independent_deadline_ms(OpportunitySource::MevBlocker, t0),
            t0 + 850 + 400,
            "850ms cutover-buffered victim must anchor FIFO deadline to enqueue time now_ms"
        );
        assert_eq!(
            disp.core
                .compute_independent_deadline_ms(OpportunitySource::MevShare, t0),
            t0 + 850 + 400
        );
        let ss_task = SearcherCore::normalize_orderflow_event(
            99,
            mk_ss_orderflow_event("titan-eu", 1, 26_750_915, t0),
            Arc::clone(&snap),
            true,
        )
        .expect("norm ss");
        assert_eq!(
            disp.core
                .compute_state_stream_frame_deadline_ms(&ss_task, vclock.now_unix_ms()),
            t0 + 280,
            "StateStream deadline anchoring MUST remain 100% untouched"
        );
        // Borderline 3_800ms-old victim caps cleanly at t0 + 4_000ms (200ms remaining, not 400ms).
        assert_eq!(
            disp.core.compute_independent_deadline_ms(
                OpportunitySource::MevBlocker,
                vclock.now_unix_ms().saturating_sub(3_800),
            ),
            vclock.now_unix_ms() + 200
        );
        // Stale 4_500ms-old victim returns a deadline already in the past (expires immediately).
        let stale_recv = vclock.now_unix_ms().saturating_sub(4_500);
        assert_eq!(
            disp.core
                .compute_independent_deadline_ms(OpportunitySource::MevBlocker, stale_recv),
            stale_recv + VICTIM_ORDERFLOW_MAX_AGE_MS
        );
        assert!(
            vclock.now_unix_ms()
                >= disp.core
                    .compute_independent_deadline_ms(OpportunitySource::MevBlocker, stale_recv)
        );

        let mk_mb = |id: u64, h: B256, ts: u64| OpportunityTask {
            task_id: id,
            source: OpportunitySource::MevBlocker,
            stream_name: "mev-blocker".into(),
            tier: HotPoolTier::HighPriority,
            block_snapshot: Arc::clone(&snap),
            state_diff_overlay: None,
            r2_targets: Vec::new(),
            seed_edge_ids: Vec::new(),
            victim_context: Some(OrderflowPayload::MevBlocker {
                tx_hash: h,
                hint_json: "{}".into(),
            }),
            channel_hint: None,
            target_block: Some(26_750_915),
            received_at_ms: ts,
            cancel_token: Arc::new(AtomicBool::new(false)),
        };
        let mk_ms = |id: u64, h: B256, ts: u64| OpportunityTask {
            task_id: id,
            source: OpportunitySource::MevShare,
            stream_name: "mev-share".into(),
            tier: HotPoolTier::HighPriority,
            block_snapshot: Arc::clone(&snap),
            state_diff_overlay: None,
            r2_targets: Vec::new(),
            seed_edge_ids: Vec::new(),
            victim_context: Some(OrderflowPayload::MevShare {
                hint_hash: h,
                logs_json: "[]".into(),
            }),
            channel_hint: None,
            target_block: Some(26_750_915),
            received_at_ms: ts,
            cancel_token: Arc::new(AtomicBool::new(false)),
        };
        let mk_mp = |id: u64, h: B256, ts: u64| OpportunityTask {
            task_id: id,
            source: OpportunitySource::PublicMempool,
            stream_name: "public-mempool".into(),
            tier: HotPoolTier::BestEffortMempool,
            block_snapshot: Arc::clone(&snap),
            state_diff_overlay: None,
            r2_targets: Vec::new(),
            seed_edge_ids: Vec::new(),
            victim_context: Some(OrderflowPayload::PublicMempool {
                tx_hash: h,
                from: Address::repeat_byte(0x01),
                to: Some(POOL_A),
                raw_tx: Bytes::from_static(&[0x02, 0xf8]),
            }),
            channel_hint: None,
            target_block: Some(26_750_915),
            received_at_ms: ts,
            cancel_token: Arc::new(AtomicBool::new(false)),
        };

        // 2. End-to-end Tier-1 FIFO dispatch: victim buffered 850ms across cutover survives +100ms
        //    post-cutover queueing and executes, while 4_500ms-old stale victim expires immediately!
        let t_base = vclock.now_unix_ms();
        eval.gated_task_id.store(1, Ordering::Release);
        eval.gated_started.store(false, Ordering::Release);
        eval.release_gate.store(false, Ordering::Release);
        disp.dispatch_task(mk_mb(1, B256::repeat_byte(0x11), t_base));
        let wait_dl = Instant::now() + Duration::from_secs(2);
        while !eval.gated_started.load(Ordering::Acquire) && Instant::now() < wait_dl {
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
        assert!(eval.gated_started.load(Ordering::Acquire));

        let cutover_victim = mk_mb(2, B256::repeat_byte(0x12), t_base.saturating_sub(850));
        let cutover_cancel = Arc::clone(&cutover_victim.cancel_token);
        let stale_victim = mk_mb(3, B256::repeat_byte(0x13), t_base.saturating_sub(4_500));
        let stale_cancel = Arc::clone(&stale_victim.cancel_token);
        disp.dispatch_task(cutover_victim);
        disp.dispatch_task(stale_victim);

        // Advance +100ms post-cutover (< 400ms FIFO budget for id=2, already expired for id=3).
        vclock.advance_ms(100);
        eval.release_gate.store(true, Ordering::Release);
        disp.drain_all_on_eof().await;

        assert!(
            !cutover_cancel.load(Ordering::Acquire),
            "850ms cutover-buffered MevBlocker victim must NOT be cancelled at +100ms post-cutover"
        );
        assert!(
            stale_cancel.load(Ordering::Acquire),
            "4_500ms-old stale MevBlocker victim must expire & cancel immediately"
        );
        {
            let executed = eval.executed.lock().unwrap_or_else(|p| p.into_inner()).clone();
            assert!(
                executed.contains(&(OpportunitySource::MevBlocker, 2)),
                "cutover-buffered MevBlocker victim (id=2) must execute; executed={executed:?}"
            );
            assert!(
                !executed.contains(&(OpportunitySource::MevBlocker, 3)),
                "stale >4s MevBlocker victim (id=3) must NOT execute; executed={executed:?}"
            );
        }

        // 3. Cutover-buffered victim STILL enforces the post-cutover 400ms FIFO queue deadline!
        let t_part3 = vclock.now_unix_ms();
        eval.gated_task_id.store(4, Ordering::Release);
        eval.gated_started.store(false, Ordering::Release);
        eval.release_gate.store(false, Ordering::Release);
        disp.dispatch_task(mk_mb(4, B256::repeat_byte(0x14), t_part3));
        let wait_dl3 = Instant::now() + Duration::from_secs(2);
        while !eval.gated_started.load(Ordering::Acquire) && Instant::now() < wait_dl3 {
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
        assert!(eval.gated_started.load(Ordering::Acquire));

        let late_victim = mk_mb(5, B256::repeat_byte(0x15), t_part3.saturating_sub(850));
        let late_cancel = Arc::clone(&late_victim.cancel_token);
        disp.dispatch_task(late_victim);
        vclock.advance_ms(450);
        eval.release_gate.store(true, Ordering::Release);
        disp.drain_all_on_eof().await;

        assert!(
            late_cancel.load(Ordering::Acquire),
            "cutover-buffered victim waiting >400ms post-cutover in FIFO must still expire"
        );
        assert!(
            !eval
                .executed
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .contains(&(OpportunitySource::MevBlocker, 5)),
            "post-cutover expired victim (id=5) must NOT execute"
        );

        // 4. Tier-2 PublicMempool short queue preserves 850ms cutover-buffered tx while expiring
        //    both immediately-stale (>4s) and combined-age-stale (3.5s + 0.6s > 4s) txs!
        let t_part4 = vclock.now_unix_ms();
        eval.gated_task_id.store(6, Ordering::Release);
        eval.gated_started.store(false, Ordering::Release);
        eval.release_gate.store(false, Ordering::Release);
        disp.dispatch_task(mk_ms(6, B256::repeat_byte(0x16), t_part4));
        let wait_dl4 = Instant::now() + Duration::from_secs(2);
        while !eval.gated_started.load(Ordering::Acquire) && Instant::now() < wait_dl4 {
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
        assert!(eval.gated_started.load(Ordering::Acquire));

        let mp_cutover = mk_mp(7, B256::repeat_byte(0x71), t_part4.saturating_sub(850));
        let mp_cutover_cancel = Arc::clone(&mp_cutover.cancel_token);
        let mp_stale = mk_mp(8, B256::repeat_byte(0x72), t_part4.saturating_sub(4_500));
        let mp_stale_cancel = Arc::clone(&mp_stale.cancel_token);
        let mp_border = mk_mp(9, B256::repeat_byte(0x73), t_part4.saturating_sub(3_500));
        let mp_border_cancel = Arc::clone(&mp_border.cancel_token);

        disp.dispatch_task(mp_cutover);
        disp.dispatch_task(mp_stale);
        disp.dispatch_task(mp_border);

        assert!(
            !mp_cutover_cancel.load(Ordering::Acquire),
            "850ms cutover-buffered PublicMempool tx must enter short queue"
        );
        assert!(
            mp_stale_cancel.load(Ordering::Acquire),
            "4_500ms-old stale PublicMempool tx must be rejected immediately on short-queue enqueue"
        );
        assert!(
            !mp_border_cancel.load(Ordering::Acquire),
            "3_500ms-old PublicMempool tx enters short queue before crossing 4_000ms max age"
        );

        // Advance +600ms (< 2_000ms short-queue TTL): id=7 total age is 1_450ms (survives),
        // while id=9 total age reaches 4_100ms (>= 4_000ms max age -> pruned!).
        vclock.advance_ms(600);
        eval.release_gate.store(true, Ordering::Release);
        disp.drain_all_on_eof().await;

        assert!(!mp_cutover_cancel.load(Ordering::Acquire));
        assert!(
            mp_border_cancel.load(Ordering::Acquire),
            "PublicMempool tx exceeding 4_000ms total age must expire before draining"
        );
        let executed_final = eval.executed.lock().unwrap_or_else(|p| p.into_inner()).clone();
        assert!(
            executed_final.contains(&(OpportunitySource::PublicMempool, 7)),
            "850ms cutover-buffered PublicMempool tx (id=7) must drain & execute; executed={executed_final:?}"
        );
        assert!(
            !executed_final.contains(&(OpportunitySource::PublicMempool, 8)),
            "immediately stale PublicMempool tx (id=8) must NOT execute"
        );
        assert!(
            !executed_final.contains(&(OpportunitySource::PublicMempool, 9)),
            "combined-age >4s PublicMempool tx (id=9) must NOT execute"
        );
        disp.shutdown();
    }
}
