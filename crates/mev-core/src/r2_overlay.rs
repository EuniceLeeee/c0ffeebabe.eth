//! Stage 2B — Pure-Rust Canonical State-Stream R2 Overlay Coordinator over Lock-Free
//! `ArcSwap<BlockSnapshot>` (`mev-core::r2_overlay`).
//!
//! Deliverables & Invariants:
//! 1. **Atomic Block Transition & Lock-Free `ArcSwap<BlockSnapshot>` Lifecycle (`P0-01` / R-10 / R-28)**:
//!    - `on_new_head(head, clock)`: immediately invalidates old `execution_epoch` (rejecting
//!      stale-epoch frames & same-height `Hash-A -> Hash-B` reorg frames), cancels active frames,
//!      clears intra-block temporary state, and returns a read-only snapshot of the prior block's
//!      bounded `force_refresh_keys` (cap `2,048`, held solely by Rust `SingleLegSelfHealer`) so L0
//!      pricing runs with them BEFORE publishing the new block context.
//!    - `commit_block_snapshot(next_snapshot, meta)`: single atomic lock-free `ArcSwap::store`
//!      reusing `Arc<StaticTopology>` zero-copy across blocks (`Arc::ptr_eq`), advancing self-heal
//!      while preserving cross-block bounded `force_refresh_keys`.
//!    - Zero 7-level `RwLock` deadlock surface (R-18): hot readers load `Arc<BlockSnapshot>` and
//!      registered R2 probes completely lock-free via `ArcSwap::load_full()`.
//! 2. **Stage 2B.1** (`edge_expansion`): `pricedAddresses`/`stateDiffAddresses` expansion over
//!    `Arc<StaticTopology>` (178k edges), standby PropAMM wake ONLY on `pricedAddresses` (R-13),
//!    `fallbackOnly` singleton manager exclusion, `r2Cap == 0`, zero poisoning of healthy public pools.
//! 3. **Stage 2B.2** (`probe_exec`): R2 probes strictly on `HOT_POOL` (`HighPriority`, R-29),
//!    witness cache preserving complete `touched_accounts` (R-06), `ExecFact` negative-cache gate
//!    (R-05), R2/R3a override separation (R-12), `stale_tip:` -> `preempted` (R-23), pure-Rust
//!    `StartupPrefixBatchProbe` compiler (`mev-selector-vm`), and offline SQLite state seeder.
//! 4. **Stage 2B.3** (`quote_versions`): monotonic `QuoteVersionTracker` with `0`-sentinel (R-07),
//!    used-edge-only wave pinning (R-08), keepalive/withdraw/disconnect semantics (R-09), `< 1 µs`
//!    read-only validation, and guarded Bucket B `GuardedOverlayStore` (R-14).
//! 5. **Stage 2B.4** (`self_healer`): detached `DetachedSelfHealCoordinator` + read-lock
//!    `FrozenClosureTable` bound-refresh hook (R-22).

#![forbid(unsafe_code)]

pub mod edge_expansion;
pub mod probe_exec;
pub mod quote_versions;
pub mod self_healer;

use std::collections::{BTreeSet, HashMap};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};

use alloy_primitives::{Address, B256, U256};
use arc_swap::ArcSwap;
use mev_contracts::{
    BlockHeaderSummary, BlockSnapshot, BlockSnapshotStore, EdgeOwnershipTracker, ForceRefreshSnapshot,
    PriorBlockSelfHealSummary, PropAmmR2ProbeSpec, R2ProbeRegistrationAudit,
    RefreshedBaseQuoteEntry, RuntimeClock, StreamFrameSnapshot,
};
use mev_graph_enum::joint_dfs::JointDfsSessionHandle;
use mev_graph_enum::unified::UnifiedEnumTable;
use mev_revm::exec_facts::{
    OverlayFreshnessQuery, PropAmmPublishInput, PropAmmPublishedOverlay, PublishOverlayOutcome,
    WitnessCacheEpochToken,
};
use mev_revm::revm_core::{hot_pool_threads, RevmCoreInner};
use mev_revm::revm_types::{WireBundleId, WireMdbxAccountOverride, WireTargetEnv};

pub use edge_expansion::{
    compute_effective_disabled_edges_r13, expand_frame_edges, is_excluded_expansion_address,
    ExpandedFrameEdges, StateStreamAddressIndex, DEFAULT_MAX_R2_PROBE_EDGES,
};
pub use probe_exec::{
    build_batch_probe_owner_code, build_batch_recorder_code, build_botvm_execute_calldata,
    classify_r2_probe_error, compile_selector_leg_runtime_program,
    compile_startup_prefix_batch_probe, compute_runtime_settlement_flow_hash,
    encode_startup_batch_single_item, merge_r2_overrides_with_state_diff,
    parse_canonical_hex_diff, resolve_aligned_fee_recipient,
    resolve_canonical_fee_recipient_address, split_r2_and_r3a_overrides,
    CompiledStartupPrefixProbe, OfflineFixtureHeader, OfflineSqliteBlockSnapshot,
    OfflineSqliteSeedStats, OfflineSqliteStateFixture, R2ProbeBatchError, R2ProbeBatchOutput, R2ProbeBatchRequest,
    R2ProbeExecutor, R2ProbeFailureClass, RegisteredProbeEntry, SimRejectScope,
    SplitProbeOverrides, StartupPrefixLegSpec, BATCH_PROBE_RUN_BATCH_SELECTOR,
    BOTVM_EXECUTE_SELECTOR,
};
pub use quote_versions::{
    compute_contract_slots_digest_b256, ActiveSharedContractVersion, ActiveVenueVersion,
    AuthoritativeExecutionContext, GuardedOverlayStore, QuoteDependencyInvalidReason,
    QuoteDependencySet, QuoteDependencyValidationRequest, QuoteSnapshotRejectReason,
    QuoteVersionTracker, UNTOUCHED_SHARED_STATE_VERSION_SENTINEL,
};
pub use self_healer::{
    compute_quote_deviation_bps, ClosureBoundRefreshOutcome, DetachedSelfHealCoordinator,
    DetachedSelfHealReport, DetachedSelfHealVerifyInput, SingleLegProbeOutcome,
    SingleLegSelfHealer, DEFAULT_FORCE_REFRESH_CLEAN_BLOCKS_EVICT, DEFAULT_SELF_HEAL_DRIFT_BPS,
    DEFAULT_SELF_HEAL_MIN_SPREAD_BPS, FORCE_REFRESH_LIST_CAP, SELF_HEAL_FORCE_REFRESH_CAP,
};

#[inline]
fn lock_unpoisoned<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

#[inline]
fn normalize_stream_key(stream_name: &str) -> String {
    stream_name.trim().to_ascii_lowercase()
}

/// Read-only transition receipt returned by [`R2OverlayCoordinator::on_new_head`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NewHeadTransition {
    pub execution_epoch: u64,
    pub head_number: u64,
    pub head_hash: B256,
    pub invalidated_at_ms: u64,
    pub cancelled_in_flight_frames: usize,
    /// Read-only snapshot of prior block's bounded `force_refresh_keys` (cap `2,048`) so L0
    /// incremental pricing runs with them BEFORE publishing the new block context!
    pub force_refresh_keys: ForceRefreshSnapshot,
}

/// Explicit probe-table replacement semantics for [`R2OverlayCoordinator::commit_block_snapshot`] (`P0-10`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProbeCommitPolicy {
    /// Atomically replace the entire `registered_probes` table with the candidate map (even when
    /// empty, clearing stale probes from the previous block!).
    ReplaceAll,
    /// Merge parsed candidate probes into the current block's `registered_probes` map.
    MergeExisting,
    /// Preserve the current `registered_probes` map untouched.
    PreserveExisting,
    /// Atomically apply an incremental delta patch (`removals` + `upserts`) over the previous
    /// bundle's `registered_probes`, reusing unchanged `Arc<RegisteredProbeEntry>` values
    /// zero-copy and publishing via ONE atomic `ArcSwap::store` (`U3-1` Item #6).
    DeltaPatch {
        upserts: Vec<PropAmmR2ProbeSpec>,
        removals: Vec<String>,
    },
}

enum ResolvedProbeCommitPolicy {
    ReplaceAll,
    MergeExisting,
    PreserveExisting,
    DeltaPatch { removals: Vec<String> },
}

/// Optional metadata supplied to [`R2OverlayCoordinator::commit_block_snapshot`].
#[derive(Debug, Clone, Default)]
pub struct CommitSnapshotMeta {
    pub refreshed_quotes: Vec<RefreshedBaseQuoteEntry>,
    pub block_touched_state_keys: Vec<String>,
    pub is_authority_refresh: bool,
    pub incremental_quotes: bool,
    pub prop_amm_r2_probes: Vec<PropAmmR2ProbeSpec>,
    pub pre_commit_failed_probes: Vec<(String, String)>,
    /// Explicit probe-table update policy (`P0-10`).
    /// When `None`: non-authority block commits default to [`ProbeCommitPolicy::ReplaceAll`]
    /// (explicitly replacing even when `prop_amm_r2_probes` is empty!), while same-block
    /// `is_authority_refresh` defaults to `MergeExisting` when probes are supplied or
    /// `PreserveExisting` when empty.
    pub probe_commit_policy: Option<ProbeCommitPolicy>,
}

/// Result returned by [`R2OverlayCoordinator::commit_block_snapshot`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommitSnapshotOutcome {
    pub execution_epoch: u64,
    pub self_heal_epoch: u64,
    pub block_number: u64,
    pub block_hash: B256,
    pub graph_generation: u64,
    /// `true` iff `Arc::ptr_eq(&prev.static_topology, &next.static_topology)` (zero-copy R-28!).
    pub static_topology_ptr_reused: bool,
    pub prior_block_self_heal_summary: PriorBlockSelfHealSummary,
    pub probe_audit: R2ProbeRegistrationAudit,
}

/// RAII guard unregistering an active frame's preemption cancel flag on drop.
pub struct ActiveFrameCancelGuard<'a> {
    registry: &'a Mutex<Vec<(u64, Arc<AtomicBool>)>>,
    token_id: u64,
}

impl Drop for ActiveFrameCancelGuard<'_> {
    fn drop(&mut self) {
        lock_unpoisoned(self.registry).retain(|(id, _)| *id != self.token_id);
    }
}

/// Single lock-free atomic publication bundle pairing canonical [`BlockSnapshot`],
/// registered R2 probes, and authoritative `execution_epoch` (`P0-10`).
///
/// Every hot-path reader loads ONE `Arc<CommittedBlockBundle>` via
/// [`R2OverlayCoordinator::current_committed_bundle`] so a lock-free reader can NEVER observe
/// a mixed `(G1 snapshot, G2 probes)` pair across a block cutover or same-block authority refresh.
#[derive(Debug, Clone)]
pub struct CommittedBlockBundle {
    pub snapshot: Arc<BlockSnapshot>,
    pub registered_probes: Arc<HashMap<String, Arc<RegisteredProbeEntry>>>,
    pub execution_epoch: u64,
}

#[derive(Debug, Default)]
struct HeadTransitionGuard {
    current_epoch: u64,
    pending_head: Option<(u64, B256)>,
}

/// Pure-Rust Stage 2B State-Stream R2 Overlay Coordinator over lock-free
/// `ArcSwap<CommittedBlockBundle>` (`P0-10`).
///
/// Zero 7-level `RwLock` deadlock surface (ADR-006 / R-18):
/// - Hot readers load the atomic [`CommittedBlockBundle`] (`current_committed_bundle`,
///   `current_snapshot`, `load_registered_probes`) completely lock-free via `ArcSwap::load_full()`.
/// - `on_new_head`, `commit_block_snapshot`, and `register_probes` serialize bundle transitions
///   under a single independent transition guard that NEVER nests with hot-reader locks!
pub struct R2OverlayCoordinator {
    snapshots: Arc<BlockSnapshotStore>,
    transition_guard: Mutex<HeadTransitionGuard>,
    current_execution_epoch: AtomicU64,
    context_committed: AtomicBool,
    next_cancel_id: AtomicU64,
    active_cancels: Mutex<Vec<(u64, Arc<AtomicBool>)>>,
    /// Single atomic lock-free publication bundle `(snapshot, registered_probes, execution_epoch)` (`P0-10`).
    committed_bundle: ArcSwap<CommittedBlockBundle>,
    /// Per-stream `EdgeOwnershipTracker` for P0-06 / R-13 `suppressed_ever_priced_diff_edge_ids`.
    ownership_trackers: Mutex<HashMap<String, EdgeOwnershipTracker>>,
    /// Stage 2B.2 R2 probe executor (`HOT_POOL` `HighPriority` + witness/reject caches).
    probe_executor: Option<R2ProbeExecutor>,
    /// Stage 2B.3 Guarded Bucket B `OverlayStore` + authoritative per-stream `QuoteVersionTracker`.
    overlay_store: Arc<GuardedOverlayStore>,
    /// Stage 2B.4 Detached `SingleLegSelfHealer` + read-lock `FrozenClosureTable` bound-refresh hook.
    self_healer: DetachedSelfHealCoordinator,
}

impl R2OverlayCoordinator {
    /// Creates a coordinator backed by `snapshots` (preserves Wave R0-B constructor signature).
    pub fn new(snapshots: Arc<BlockSnapshotStore>) -> Self {
        let initial = snapshots.load();
        let init_epoch = initial.execution_epoch;
        let revm_core = RevmCoreInner::new_memory_only_inproc(hot_pool_threads())
            .ok()
            .map(Arc::new);
        Self::build(snapshots, init_epoch, revm_core)
    }

    /// Creates a coordinator with an explicit `Arc<RevmCoreInner>` (MDBX or offline SQLite seeded).
    pub fn with_revm(snapshots: Arc<BlockSnapshotStore>, revm_core: Arc<RevmCoreInner>) -> Self {
        let initial = snapshots.load();
        let init_epoch = initial.execution_epoch;
        Self::build(snapshots, init_epoch, Some(revm_core))
    }

    fn build(
        snapshots: Arc<BlockSnapshotStore>,
        init_epoch: u64,
        revm_core: Option<Arc<RevmCoreInner>>,
    ) -> Self {
        let initial = snapshots.load();
        let overlay_store = GuardedOverlayStore::new();
        if init_epoch > 0 {
            overlay_store.set_execution_context_all(
                initial.block_hash,
                initial.graph_generation,
                init_epoch,
            );
        }
        let committed_bundle = ArcSwap::from_pointee(CommittedBlockBundle {
            snapshot: Arc::clone(&initial),
            registered_probes: Arc::new(HashMap::new()),
            execution_epoch: init_epoch,
        });
        Self {
            snapshots,
            transition_guard: Mutex::new(HeadTransitionGuard {
                current_epoch: init_epoch,
                pending_head: None,
            }),
            current_execution_epoch: AtomicU64::new(init_epoch),
            context_committed: AtomicBool::new(init_epoch > 0),
            next_cancel_id: AtomicU64::new(1),
            active_cancels: Mutex::new(Vec::new()),
            committed_bundle,
            ownership_trackers: Mutex::new(HashMap::new()),
            probe_executor: revm_core.map(R2ProbeExecutor::new),
            overlay_store: Arc::new(overlay_store),
            self_healer: DetachedSelfHealCoordinator::with_defaults(),
        }
    }

    /// Lock-free hot-path load of the single atomic `(snapshot, registered_probes, execution_epoch)`
    /// publication bundle (`P0-10`).
    #[inline]
    pub fn current_committed_bundle(&self) -> Arc<CommittedBlockBundle> {
        self.committed_bundle.load_full()
    }

    /// Lock-free hot-path load of the active canonical `Arc<BlockSnapshot>` from the atomic bundle.
    #[inline]
    pub fn current_snapshot(&self) -> Arc<BlockSnapshot> {
        Arc::clone(&self.committed_bundle.load().snapshot)
    }

    /// Low-level atomic snapshot publish (test-only; ZERO production path may bypass validated
    /// [`Self::commit_block_snapshot`] — `P0-10`).
    #[cfg(test)]
    #[inline]
    pub fn publish_snapshot(&self, next: Arc<BlockSnapshot>) -> Arc<BlockSnapshot> {
        let mut g = lock_unpoisoned(&self.transition_guard);
        let prev_bundle = self.committed_bundle.load_full();
        self.overlay_store.set_execution_context_all(
            next.block_hash,
            next.graph_generation,
            next.execution_epoch,
        );
        self.committed_bundle.store(Arc::new(CommittedBlockBundle {
            snapshot: Arc::clone(&next),
            registered_probes: Arc::clone(&prev_bundle.registered_probes),
            execution_epoch: next.execution_epoch,
        }));
        let prev = self.snapshots.publish(Arc::clone(&next));
        g.current_epoch = g.current_epoch.max(next.execution_epoch);
        g.pending_head = None;
        self.current_execution_epoch
            .store(next.execution_epoch, Ordering::Release);
        self.context_committed.store(true, Ordering::Release);
        prev
    }

    #[inline]
    pub fn current_execution_epoch(&self) -> u64 {
        self.current_execution_epoch.load(Ordering::Acquire)
    }

    #[inline]
    pub fn current_self_heal_epoch(&self) -> u64 {
        self.self_healer.current_epoch()
    }

    #[inline]
    pub fn is_context_committed(&self) -> bool {
        self.context_committed.load(Ordering::Acquire)
    }

    #[inline]
    pub fn overlay_store(&self) -> &GuardedOverlayStore {
        self.overlay_store.as_ref()
    }

    /// Returns a shared `Arc<GuardedOverlayStore>` handle so WS State-Stream ingress syncs
    /// directly into the single authoritative quote-version tracker (`P0-09`).
    #[inline]
    pub fn overlay_store_arc(&self) -> Arc<GuardedOverlayStore> {
        Arc::clone(&self.overlay_store)
    }

    #[inline]
    pub fn self_healer(&self) -> &DetachedSelfHealCoordinator {
        &self.self_healer
    }

    #[inline]
    pub fn probe_executor(&self) -> Option<&R2ProbeExecutor> {
        self.probe_executor.as_ref()
    }

    /// Lock-free read of the current registered R2 probe table from the atomic bundle (`P0-10`).
    #[inline]
    pub fn load_registered_probes(&self) -> Arc<HashMap<String, Arc<RegisteredProbeEntry>>> {
        Arc::clone(&self.committed_bundle.load().registered_probes)
    }

    /// Lock-free count of currently registered R2 probes in the atomic bundle (`P0-10`).
    #[inline]
    pub fn registered_probe_count(&self) -> usize {
        self.committed_bundle.load().registered_probes.len()
    }

    /// Registers an in-flight frame's cancel flag so `on_new_head` preempts it in `< 0.5 ms` (R-21).
    pub fn register_active_frame_cancel(&self, flag: Arc<AtomicBool>) -> ActiveFrameCancelGuard<'_> {
        let token_id = self.next_cancel_id.fetch_add(1, Ordering::Relaxed);
        lock_unpoisoned(&self.active_cancels).push((token_id, flag));
        ActiveFrameCancelGuard {
            registry: &self.active_cancels,
            token_id,
        }
    }

    /// Deliverable 1 (`P0-01` / R-10): Unified block transition Phase 1 (`on_new_head`).
    ///
    /// - Immediately invalidates the old `execution_epoch` (advancing monotonically so stale-epoch
    ///   frames AND same-height `Hash-A -> Hash-B` reorg frames are rejected fail-closed);
    /// - Cancels all active in-flight frames immediately via `Arc<AtomicBool>`;
    /// - Clears intra-block temporary state (`overlay_store`, `sim_reject_cache`, `ownership_trackers`);
    /// - Returns a read-only snapshot of prior block's bounded `force_refresh_keys` (cap `2,048`,
    ///   held solely by Rust `SingleLegSelfHealer`) so L0 pricing runs with them BEFORE
    ///   `commit_block_snapshot` publishes the new block context!
    pub fn on_new_head(
        &self,
        head: &BlockHeaderSummary,
        clock: &dyn RuntimeClock,
    ) -> NewHeadTransition {
        let invalidated_at_ms = clock.now_unix_ms();
        let next_epoch = {
            let mut g = lock_unpoisoned(&self.transition_guard);
            let next = g.current_epoch.saturating_add(1).max(1);
            g.current_epoch = next;
            g.pending_head = Some((head.number, head.hash));
            self.context_committed.store(false, Ordering::Release);
            self.current_execution_epoch.store(next, Ordering::Release);
            next
        };

        let flags: Vec<Arc<AtomicBool>> = lock_unpoisoned(&self.active_cancels)
            .iter()
            .map(|(_, f)| Arc::clone(f))
            .collect();
        let cancelled_in_flight_frames = flags.len();
        for f in flags {
            f.store(true, Ordering::Release);
        }

        let _ = self.overlay_store.clear_for_new_head(next_epoch);
        if let Some(ref pe) = self.probe_executor {
            pe.clear_for_new_head();
        }
        for tracker in lock_unpoisoned(&self.ownership_trackers).values_mut() {
            tracker.clear();
        }

        NewHeadTransition {
            execution_epoch: next_epoch,
            head_number: head.number,
            head_hash: head.hash,
            invalidated_at_ms,
            cancelled_in_flight_frames,
            force_refresh_keys: self.self_healer.force_refresh_snapshot(),
        }
    }

    /// Deliverable 1 + `P0-10` (`P0-01` / R-10 / R-28): Atomic block transition Phase 2 (`commit_block_snapshot`).
    ///
    /// - Parses and constructs candidate `registered_probes` completely lock-free into a local map
    ///   BEFORE acquiring `transition_guard` (ZERO shared-state writes prior to validation!);
    /// - Inside `transition_guard`, validates `execution_epoch`, `pending_head`, `(block_number,
    ///   block_hash)`, and `is_authority_refresh` FIRST — late/stale commits return `Err` with
    ///   literally ZERO side effects on `registered_probes`, `BlockSnapshot`, `self_healer`, or
    ///   `overlay_store` (`P0-10`);
    /// - ONLY AFTER ALL CHECKS PASS, atomically publishes BOTH `registered_probes` (with explicit
    ///   replacement semantics even when empty!) AND `BlockSnapshot` via lock-free `ArcSwap::store`
    ///   verifying zero-copy `Arc<StaticTopology>` pointer reuse (`Arc::ptr_eq`).
    pub fn commit_block_snapshot(
        &self,
        next_snapshot: Arc<BlockSnapshot>,
        meta: CommitSnapshotMeta,
    ) -> Result<CommitSnapshotOutcome, String> {
        // Step 1 (`P0-10`): Parse and construct candidate probe map completely lock-free BEFORE
        // acquiring `transition_guard`, producing ZERO shared-state writes.
        let (candidate_probes, probe_audit, probe_policy) = match meta.probe_commit_policy {
            Some(ProbeCommitPolicy::DeltaPatch { upserts, removals }) => {
                let (parsed, audit) = if !upserts.is_empty() {
                    Self::parse_candidate_probes(&upserts, &meta.pre_commit_failed_probes)
                } else {
                    Self::parse_candidate_probes(
                        &meta.prop_amm_r2_probes,
                        &meta.pre_commit_failed_probes,
                    )
                };
                (
                    parsed,
                    audit,
                    ResolvedProbeCommitPolicy::DeltaPatch { removals },
                )
            }
            other => {
                let (parsed, audit) = Self::parse_candidate_probes(
                    &meta.prop_amm_r2_probes,
                    &meta.pre_commit_failed_probes,
                );
                let resolved = match other {
                    Some(ProbeCommitPolicy::ReplaceAll) => ResolvedProbeCommitPolicy::ReplaceAll,
                    Some(ProbeCommitPolicy::MergeExisting) => {
                        ResolvedProbeCommitPolicy::MergeExisting
                    }
                    Some(ProbeCommitPolicy::PreserveExisting) => {
                        ResolvedProbeCommitPolicy::PreserveExisting
                    }
                    Some(ProbeCommitPolicy::DeltaPatch { removals, .. }) => {
                        ResolvedProbeCommitPolicy::DeltaPatch { removals }
                    }
                    None => {
                        if meta.is_authority_refresh {
                            if parsed.is_empty() && meta.pre_commit_failed_probes.is_empty() {
                                ResolvedProbeCommitPolicy::PreserveExisting
                            } else {
                                ResolvedProbeCommitPolicy::MergeExisting
                            }
                        } else {
                            ResolvedProbeCommitPolicy::ReplaceAll
                        }
                    }
                };
                (parsed, audit, resolved)
            }
        };

        let (committed_epoch, self_heal_epoch, sh_summary, ptr_reused) = {
            let mut g = lock_unpoisoned(&self.transition_guard);
            let current_committed = self.context_committed.load(Ordering::Acquire);
            let prev_bundle = self.committed_bundle.load_full();
            let prev_loaded = &prev_bundle.snapshot;

            // Step 2 (`P0-10`): Validate ALL epoch, pending_head, hash, and authority checks
            // BEFORE mutating ANY shared state!
            if g.current_epoch > 0
                && (next_snapshot.execution_epoch == 0
                    || next_snapshot.execution_epoch < g.current_epoch)
            {
                return Err(format!(
                    "commit_block_snapshot: stale execution_epoch={} < current={}",
                    next_snapshot.execution_epoch, g.current_epoch
                ));
            }
            if let Some((expected_num, expected_hash)) = g.pending_head {
                if next_snapshot.block_number != expected_num
                    || next_snapshot.block_hash != expected_hash
                {
                    return Err(format!(
                        "commit_block_snapshot: head mismatch expected={expected_num}/{expected_hash:#x} got={}/{:#x}",
                        next_snapshot.block_number, next_snapshot.block_hash
                    ));
                }
            } else if current_committed
                && !meta.is_authority_refresh
                && g.current_epoch > 0
                && next_snapshot.execution_epoch == g.current_epoch
                && (prev_loaded.block_number != next_snapshot.block_number
                    || prev_loaded.block_hash != next_snapshot.block_hash)
            {
                return Err(format!(
                    "commit_block_snapshot: conflicting head at committed epoch={} active={}/{:#x} got={}/{:#x}",
                    g.current_epoch,
                    prev_loaded.block_number,
                    prev_loaded.block_hash,
                    next_snapshot.block_number,
                    next_snapshot.block_hash
                ));
            }
            if meta.is_authority_refresh {
                if !current_committed
                    || g.pending_head.is_some()
                    || prev_loaded.block_number != next_snapshot.block_number
                    || prev_loaded.block_hash != next_snapshot.block_hash
                {
                    return Err(
                        "commit_block_snapshot: authority_refresh rejected for invalidated or mismatched head"
                            .into(),
                    );
                }
                if next_snapshot.graph_generation < prev_loaded.graph_generation {
                    return Err(format!(
                        "commit_block_snapshot: stale authority_refresh graph_generation={} < current={}",
                        next_snapshot.graph_generation, prev_loaded.graph_generation
                    ));
                }
            }

            // Step 3: ALL checks passed — advance state and atomically publish
            // `(snapshot, registered_probes, execution_epoch)` as ONE `CommittedBlockBundle`!
            let (sh_summary, sh_epoch) = self.self_healer.on_commit_block(
                next_snapshot.block_number,
                next_snapshot.block_hash,
                &meta.refreshed_quotes,
                &meta.block_touched_state_keys,
                meta.is_authority_refresh,
                meta.incremental_quotes,
            );

            if let Some(ref pe) = self.probe_executor {
                pe.advance_block_scope(next_snapshot.block_hash, next_snapshot.graph_generation);
            }
            if !meta.is_authority_refresh {
                let _ = self.overlay_store.inner_store().clear_overlay(None);
                for tracker in lock_unpoisoned(&self.ownership_trackers).values_mut() {
                    tracker.clear();
                }
            }
            let next_epoch = g.current_epoch.max(next_snapshot.execution_epoch);
            self.overlay_store.set_execution_context_all(
                next_snapshot.block_hash,
                next_snapshot.graph_generation,
                next_epoch,
            );

            let next_probes: Arc<HashMap<String, Arc<RegisteredProbeEntry>>> = match probe_policy {
                ResolvedProbeCommitPolicy::ReplaceAll => Arc::new(candidate_probes),
                ResolvedProbeCommitPolicy::MergeExisting => {
                    let mut merged = HashMap::with_capacity(
                        prev_bundle
                            .registered_probes
                            .len()
                            .saturating_add(candidate_probes.len()),
                    );
                    for (eid, entry) in prev_bundle.registered_probes.iter() {
                        merged.insert(eid.clone(), Arc::clone(entry));
                    }
                    for (eid, entry) in candidate_probes {
                        merged.insert(eid, entry);
                    }
                    Arc::new(merged)
                }
                ResolvedProbeCommitPolicy::PreserveExisting => {
                    Arc::clone(&prev_bundle.registered_probes)
                }
                ResolvedProbeCommitPolicy::DeltaPatch { removals } => {
                    if candidate_probes.is_empty() && removals.is_empty() {
                        Arc::clone(&prev_bundle.registered_probes)
                    } else {
                        let mut patched = HashMap::with_capacity(
                            prev_bundle
                                .registered_probes
                                .len()
                                .saturating_add(candidate_probes.len()),
                        );
                        for (eid, entry) in prev_bundle.registered_probes.iter() {
                            patched.insert(eid.clone(), Arc::clone(entry));
                        }
                        for eid in &removals {
                            patched.remove(eid);
                        }
                        for (eid, entry) in candidate_probes {
                            patched.insert(eid, entry);
                        }
                        Arc::new(patched)
                    }
                }
            };

            // Single atomic lock-free ArcSwap::store publishing snapshot + probes + epoch together (`P0-10`)!
            self.committed_bundle.store(Arc::new(CommittedBlockBundle {
                snapshot: Arc::clone(&next_snapshot),
                registered_probes: next_probes,
                execution_epoch: next_epoch,
            }));

            let prev = self.snapshots.publish(Arc::clone(&next_snapshot));
            let ptr_reused = Arc::ptr_eq(&prev.static_topology, &next_snapshot.static_topology);

            g.current_epoch = next_epoch;
            g.pending_head = None;
            self.current_execution_epoch
                .store(next_epoch, Ordering::Release);
            self.context_committed.store(true, Ordering::Release);

            (next_epoch, sh_epoch, sh_summary, ptr_reused)
        };

        Ok(CommitSnapshotOutcome {
            execution_epoch: committed_epoch,
            self_heal_epoch,
            block_number: next_snapshot.block_number,
            block_hash: next_snapshot.block_hash,
            graph_generation: next_snapshot.graph_generation,
            static_topology_ptr_reused: ptr_reused,
            prior_block_self_heal_summary: sh_summary,
            probe_audit,
        })
    }

    fn parse_candidate_probes(
        specs: &[PropAmmR2ProbeSpec],
        pre_failed: &[(String, String)],
    ) -> (
        HashMap<String, Arc<RegisteredProbeEntry>>,
        R2ProbeRegistrationAudit,
    ) {
        let mut audit = R2ProbeRegistrationAudit {
            failed_edges: pre_failed.len() as u32,
            failed_reasons: pre_failed.to_vec(),
            ..R2ProbeRegistrationAudit::default()
        };
        let mut parsed = HashMap::with_capacity(specs.len());
        for spec in specs {
            match RegisteredProbeEntry::from_spec(spec) {
                Ok(entry) => {
                    audit.succeeded_edges = audit.succeeded_edges.saturating_add(1);
                    parsed.insert(spec.edge_id.clone(), Arc::new(entry));
                }
                Err(reason) => {
                    audit.failed_edges = audit.failed_edges.saturating_add(1);
                    audit.failed_reasons.push((spec.edge_id.clone(), reason));
                }
            }
        }
        audit.target_edges = audit.succeeded_edges.saturating_add(audit.failed_edges);
        (parsed, audit)
    }

    /// Atomically validates ALL 4 task bundle identity fields (`block_number`, `block_hash`,
    /// `graph_generation`, `execution_epoch`) against [`Self::current_committed_bundle`],
    /// returning `None` on ANY mismatch or uncommitted context (`P0-06`).
    pub fn validate_task_bundle(
        &self,
        expected_block: u64,
        expected_hash: B256,
        expected_gen: u64,
        expected_epoch: u64,
    ) -> Option<Arc<CommittedBlockBundle>> {
        if !self.is_context_committed() {
            return None;
        }
        let cur_epoch = self.current_execution_epoch();
        if cur_epoch != expected_epoch {
            return None;
        }
        let bundle = self.current_committed_bundle();
        if bundle.execution_epoch != expected_epoch
            || bundle.snapshot.execution_epoch != expected_epoch
            || bundle.snapshot.block_number != expected_block
            || bundle.snapshot.block_hash != expected_hash
            || bundle.snapshot.graph_generation != expected_gen
        {
            return None;
        }
        if !self.is_context_committed() || self.current_execution_epoch() != cur_epoch {
            return None;
        }
        Some(bundle)
    }

    /// Convenience helper validating whether a frame's `(execution_epoch, head_number, head_hash)`
    /// matches the currently committed canonical block context (rejecting stale-epoch and
    /// same-height reorg frames fail-closed — R-10 / `P0-10`).
    ///
    /// Returns the atomic [`Arc<CommittedBlockBundle>`] containing same-generation
    /// `(snapshot, registered_probes, execution_epoch)` so subsequent calls to
    /// [`Self::expand_frame_edges`] and [`Self::collect_wave_dependency_addresses`] strictly use
    /// probes from the EXACT same generation as the validated snapshot even across a concurrent
    /// intra-block authority refresh (`G1 -> G2`).
    pub fn validate_frame_context(
        &self,
        execution_epoch: u64,
        parent_block: u64,
        parent_hash: B256,
    ) -> Result<Arc<CommittedBlockBundle>, &'static str> {
        if !self.is_context_committed() {
            return Err("execution_context_invalidated_or_uncommitted");
        }
        let cur_epoch = self.current_execution_epoch();
        if execution_epoch != cur_epoch {
            return Err("stale_execution_epoch");
        }
        let bundle = self.current_committed_bundle();
        if bundle.execution_epoch != cur_epoch || bundle.snapshot.execution_epoch != cur_epoch {
            return Err("snapshot_epoch_superseded");
        }
        if bundle.snapshot.block_number != parent_block || bundle.snapshot.block_hash != parent_hash {
            return Err("stale_or_reorged_parent_head");
        }
        if !self.is_context_committed() || self.current_execution_epoch() != cur_epoch {
            return Err("execution_context_invalidated_or_uncommitted");
        }
        Ok(bundle)
    }

    /// Lock-free hot-read compatible R2 probe registration (copy-on-write `ArcSwap::store`
    /// updating [`CommittedBlockBundle`] atomically, zero contention with hot readers — R-18!).
    pub fn register_probes(&self, specs: &[PropAmmR2ProbeSpec]) -> R2ProbeRegistrationAudit {
        self.register_probes_with_pre_failed(specs, &[], false)
    }

    /// Lock-checked cold-probe registration bound to `expected_block_hash` (`P0-5`).
    ///
    /// Parses candidate probe specs completely lock-free BEFORE acquiring `self.transition_guard`,
    /// then checks `prev_bundle.snapshot.block_hash == expected_block_hash` (and that no newer
    /// `pending_head` transition is already active for a different block hash) INSIDE
    /// `self.transition_guard` before atomically updating `self.committed_bundle`. Returns `None`
    /// with ZERO modifications to `self.committed_bundle` if the head already advanced or reorged!
    pub fn register_probes_for_block(
        &self,
        expected_block_hash: B256,
        specs: &[PropAmmR2ProbeSpec],
    ) -> Option<R2ProbeRegistrationAudit> {
        let (parsed, audit) = Self::parse_candidate_probes(specs, &[]);
        let guard = lock_unpoisoned(&self.transition_guard);
        if let Some((_, pending_hash)) = guard.pending_head {
            if pending_hash != expected_block_hash {
                return None;
            }
        }
        let prev_bundle = self.committed_bundle.load_full();
        if prev_bundle.snapshot.block_hash != expected_block_hash {
            return None;
        }
        if parsed.is_empty() {
            return Some(audit);
        }
        let mut cloned = HashMap::with_capacity(
            prev_bundle
                .registered_probes
                .len()
                .saturating_add(parsed.len()),
        );
        for (eid, entry) in prev_bundle.registered_probes.iter() {
            cloned.insert(eid.clone(), Arc::clone(entry));
        }
        for (eid, entry) in parsed {
            cloned.insert(eid, entry);
        }
        self.committed_bundle.store(Arc::new(CommittedBlockBundle {
            snapshot: Arc::clone(&prev_bundle.snapshot),
            registered_probes: Arc::new(cloned),
            execution_epoch: prev_bundle.execution_epoch,
        }));
        Some(audit)
    }

    fn register_probes_with_pre_failed(
        &self,
        specs: &[PropAmmR2ProbeSpec],
        pre_failed: &[(String, String)],
        replace_existing: bool,
    ) -> R2ProbeRegistrationAudit {
        let (parsed, audit) = Self::parse_candidate_probes(specs, pre_failed);
        let _write_guard = lock_unpoisoned(&self.transition_guard);
        let prev_bundle = self.committed_bundle.load_full();
        let next_map = if replace_existing {
            parsed
        } else {
            let mut cloned = HashMap::with_capacity(
                prev_bundle
                    .registered_probes
                    .len()
                    .saturating_add(parsed.len()),
            );
            for (eid, entry) in prev_bundle.registered_probes.iter() {
                cloned.insert(eid.clone(), Arc::clone(entry));
            }
            for (eid, entry) in parsed {
                cloned.insert(eid, entry);
            }
            cloned
        };
        self.committed_bundle.store(Arc::new(CommittedBlockBundle {
            snapshot: Arc::clone(&prev_bundle.snapshot),
            registered_probes: Arc::new(next_map),
            execution_epoch: prev_bundle.execution_epoch,
        }));
        audit
    }

    /// Stage 2B.1 convenience entry point expanding one frame's `pricedAddresses` / `stateDiffAddresses`
    /// using the coordinator's per-stream `EdgeOwnershipTracker` and the caller's validated
    /// same-generation [`CommittedBlockBundle`] (`P0-10`: ZERO cross-call `G1 + G2` mix).
    pub fn expand_frame_edges(
        &self,
        bundle: &CommittedBlockBundle,
        index: &StateStreamAddressIndex,
        snapshot: &StreamFrameSnapshot,
        base_quotes: &HashMap<String, (U256, U256)>,
        max_probe_edges: usize,
    ) -> ExpandedFrameEdges {
        let probes = &bundle.registered_probes;
        let stream_key = normalize_stream_key(&snapshot.stream_name);
        let mut trackers = lock_unpoisoned(&self.ownership_trackers);
        let tracker = trackers.entry(stream_key).or_default();
        edge_expansion::expand_frame_edges(
            index,
            tracker,
            snapshot,
            base_quotes,
            max_probe_edges,
            |eid| probes.contains_key(eid),
        )
    }

    /// Stage 2B.3 guarded Bucket B overlay publication (R-14).
    pub fn publish_overlay_guarded(
        &self,
        input: PropAmmPublishInput,
        expected_witness_epoch: WitnessCacheEpochToken,
        cancel_flag: &AtomicBool,
        clock: &dyn RuntimeClock,
    ) -> PublishOverlayOutcome {
        self.overlay_store.publish_overlay_guarded(
            input,
            expected_witness_epoch,
            cancel_flag,
            || {
                if self.is_context_committed() {
                    self.current_execution_epoch()
                } else {
                    0
                }
            },
            clock,
        )
    }

    /// Stage 2B.3 secondary-validated Bucket B overlay read for Public Mempool / MEV-Blocker consumers (R-14).
    pub fn read_fresh_overlay_validated(
        &self,
        stream_opt: Option<&str>,
        query: &OverlayFreshnessQuery,
    ) -> Option<Arc<PropAmmPublishedOverlay>> {
        if !self.is_context_committed() {
            return None;
        }
        let exec_epoch = self.current_execution_epoch();
        self.overlay_store
            .read_fresh_overlay_validated(stream_opt, query, exec_epoch)
    }

    /// Stage 2B.4 + `P0-06` + R-22 single-authority [`UnifiedEnumTable`] bound-refresh hook.
    pub fn refresh_unified_enum_table_bounds(
        &self,
        table: &UnifiedEnumTable,
    ) -> ClosureBoundRefreshOutcome {
        self.self_healer
            .refresh_unified_enum_table_bounds(table, self.current_self_heal_epoch())
    }

    /// Stage 2B.4 + `B2`: Dispatches detached single-leg self-heal verification strictly on
    /// `BULK_POOL` (`revm_core.run_single_leg_reprobe_bulk`) for suspected R3a-reverting edge IDs,
    /// reading registered probes completely lock-free from the caller's validated
    /// [`CommittedBlockBundle`] (ZERO locks held across REVM calls — R-18 / R-03 / R-22 / R-25).
    ///
    /// Confirmed-reverting legs are immediately disabled for the current block, entered into
    /// bounded cross-block `force_refresh_keys` (cap `2,048`) for `H+1` L0 refresh, and trigger a
    /// read-lock `UnifiedEnumTable::refresh_upper_bounds_on_bulk_pool` update.
    #[allow(clippy::too_many_arguments)]
    pub fn dispatch_detached_self_heal_for_table(
        &self,
        bundle: &CommittedBlockBundle,
        revm_core: &RevmCoreInner,
        unified_table: &UnifiedEnumTable,
        chain_id: u64,
        target_env: WireTargetEnv,
        owner_address: Address,
        suspected_edge_ids: &BTreeSet<String>,
        base_r2_overrides: &[WireMdbxAccountOverride],
        required_code_bundle_ids: &[WireBundleId],
        default_recorder_code_bundle_id: Option<WireBundleId>,
        harness_addresses: &[Address],
        drift_threshold_bps: u64,
    ) -> Result<DetachedSelfHealReport, String> {
        let sh_epoch = self.current_self_heal_epoch();
        if suspected_edge_ids.is_empty() {
            return Ok(DetachedSelfHealReport {
                scheduled_edge_ids: Vec::new(),
                missing_probe_edge_ids: Vec::new(),
                disabled_edge_ids: self.self_healer.current_disabled_edges(sh_epoch),
                passive_refreshed_quotes: self.self_healer.current_passive_refreshed_quotes(sh_epoch),
                force_refresh_snapshot: self.self_healer.force_refresh_snapshot(),
                needs_closure_bound_refresh: false,
                closure_bounds_refreshed: false,
            });
        }
        let input = DetachedSelfHealVerifyInput {
            chain_id,
            parent_hash: bundle.snapshot.block_hash,
            target_env,
            owner_address,
            expected_self_heal_epoch: sh_epoch,
            suspected_edge_ids,
            single_leg_probes: bundle.registered_probes.as_ref(),
            base_quotes: unified_table.base_quotes(),
            base_r2_overrides,
            required_code_bundle_ids,
            default_recorder_code_bundle_id,
            harness_addresses,
            drift_threshold_bps: drift_threshold_bps.max(1),
        };
        self.self_healer
            .verify_suspected_edges_detached_for_unified_table(revm_core, &input, unified_table)
    }

    /// Stage 2B.4 R-22 read-lock `FrozenClosureTable` bound-refresh hook.
    pub fn refresh_frozen_closure_bounds(
        &self,
        session: &JointDfsSessionHandle,
        edge_slot_map: &HashMap<String, u32>,
        base_quotes: &HashMap<String, (U256, U256)>,
    ) -> ClosureBoundRefreshOutcome {
        self.self_healer.refresh_frozen_closure_bounds(
            session,
            edge_slot_map,
            base_quotes,
            self.current_self_heal_epoch(),
        )
    }

    /// Collects all unique dependency addresses for a wave's used edges (topology pool/tokens/resources
    /// and complete R2 `touched_accounts` from witness cache hits — R-06/R-07/R-08), reading strictly
    /// from the caller's validated same-generation [`CommittedBlockBundle`] (`P0-10`).
    pub fn collect_wave_dependency_addresses(
        &self,
        bundle: &CommittedBlockBundle,
        edge_ids: &[String],
        touched_accounts_by_edge: &HashMap<String, Vec<Address>>,
    ) -> BTreeSet<Address> {
        let topo = &bundle.snapshot.static_topology;
        let probes = &bundle.registered_probes;
        let mut addrs = BTreeSet::new();
        for eid in edge_ids {
            if let Some(reg) = probes.get(eid) {
                addrs.insert(reg.pool_address);
                addrs.insert(reg.token_in);
                addrs.insert(reg.token_out);
            }
            if let Some(&idx) = topo.edge_index_by_id.get(eid) {
                let rec = &topo.edges[idx];
                addrs.insert(rec.pool_address);
                addrs.insert(rec.token_in);
                addrs.insert(rec.token_out);
                if let Some(a) = mev_revm::exec_facts::parse_address_strict(&rec.instance_key) {
                    addrs.insert(a);
                }
                for cr in &rec.conflict_resources {
                    if let Some(a) = mev_revm::exec_facts::parse_address_strict(cr) {
                        addrs.insert(a);
                    }
                }
            }
            if let Some(touched) = touched_accounts_by_edge.get(eid) {
                addrs.extend(touched.iter().copied());
            }
        }
        addrs
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use mev_contracts::{QuoteOverlay, ShardedQuoteMap, StaticTopology};

    #[test]
    fn p0_06_validate_task_bundle_enforces_all_four_fields_atomically() {
        let topo = StaticTopology::build(1, "r2-p0-06", B256::repeat_byte(0x33), Vec::new());
        let snap = Arc::new(BlockSnapshot {
            execution_epoch: 7,
            graph_generation: 12,
            block_number: 500,
            block_hash: B256::repeat_byte(0x50),
            parent_hash: B256::repeat_byte(0x49),
            timestamp_sec: 1_798_200_000,
            base_fee_per_gas_wei: 10_000_000_000,
            next_base_fee_wei: 10_000_000_000,
            gas_limit: 36_000_000,
            gas_used: 18_000_000,
            static_topology: topo,
            quote_overlay: Arc::new(QuoteOverlay {
                block_number: 500,
                block_hash: B256::repeat_byte(0x50),
                quotes: ShardedQuoteMap::new(),
                ..QuoteOverlay::default()
            }),
        });
        let store = Arc::new(BlockSnapshotStore::new(Arc::clone(&snap)));
        let coord = R2OverlayCoordinator::new(store);

        assert!(coord
            .validate_task_bundle(500, B256::repeat_byte(0x50), 12, 7)
            .is_some());
        assert!(coord
            .validate_task_bundle(501, B256::repeat_byte(0x50), 12, 7)
            .is_none());
        assert!(coord
            .validate_task_bundle(500, B256::repeat_byte(0x51), 12, 7)
            .is_none());
        assert!(coord
            .validate_task_bundle(500, B256::repeat_byte(0x50), 13, 7)
            .is_none());
        assert!(coord
            .validate_task_bundle(500, B256::repeat_byte(0x50), 12, 8)
            .is_none());
    }

    fn make_test_probe_spec(edge_id: &str, pool_byte: u8, amount_in_wei: u128) -> PropAmmR2ProbeSpec {
        let pool = Address::repeat_byte(pool_byte);
        let owner = Address::repeat_byte(0xee);
        let tok_in = Address::repeat_byte(0xaa);
        let tok_out = Address::repeat_byte(0xbb);
        PropAmmR2ProbeSpec {
            edge_id: edge_id.to_string(),
            protocol: mev_contracts::ProbeProtocol::StartupPrefixBatchProbe,
            from: format!("{owner:#x}"),
            to: format!("{owner:#x}"),
            data_hex: "0xba7c0000".to_string(),
            gas_limit: 1_500_000,
            amount_in_raw: amount_in_wei.to_string(),
            pool_address: format!("{pool:#x}"),
            instance_key: format!("0x9908fc8b:{pool:#x}"),
            token_in: format!("{tok_in:#x}"),
            token_out: format!("{tok_out:#x}"),
            recorder_address: Some(format!("{:#x}", Address::repeat_byte(0xdd))),
            diagnostic_key_hex: None,
            diagnostic_flow_hashes: vec![
                format!("{:#x}", B256::repeat_byte(0x11)),
                format!("{:#x}", B256::repeat_byte(0x22)),
            ],
            is_standby: false,
            slot_index: Some(u32::from(pool_byte)),
            conflict_resources: vec![format!("{pool:#x}")],
        }
    }

    fn make_test_snap(
        topo: &Arc<StaticTopology>,
        epoch: u64,
        gen: u64,
        block_number: u64,
        block_hash: B256,
        parent_hash: B256,
    ) -> Arc<BlockSnapshot> {
        Arc::new(BlockSnapshot {
            execution_epoch: epoch,
            graph_generation: gen,
            block_number,
            block_hash,
            parent_hash,
            timestamp_sec: 1_798_200_000 + block_number,
            base_fee_per_gas_wei: 10_000_000_000,
            next_base_fee_wei: 10_000_000_000,
            gas_limit: 36_000_000,
            gas_used: 18_000_000,
            static_topology: Arc::clone(topo),
            quote_overlay: Arc::new(QuoteOverlay {
                block_number,
                block_hash,
                quotes: ShardedQuoteMap::new(),
                ..QuoteOverlay::default()
            }),
        })
    }

    #[test]
    fn u3_delta_patch_matches_replace_all_reuses_unchanged_arcs_and_preserves_cold_entries() {
        let topo = StaticTopology::build(1, "u3-delta-patch", B256::repeat_byte(0x44), Vec::new());
        let h100 = B256::repeat_byte(0x10);
        let h101 = B256::repeat_byte(0x11);
        let clock = mev_contracts::VirtualClock::new(1_798_200_100_000);

        let init_a = make_test_snap(&topo, 1, 1, 100, h100, B256::ZERO);
        let init_b = make_test_snap(&topo, 1, 1, 100, h100, B256::ZERO);
        let coord_delta = R2OverlayCoordinator::new(Arc::new(BlockSnapshotStore::new(init_a)));
        let coord_replace = R2OverlayCoordinator::new(Arc::new(BlockSnapshotStore::new(init_b)));

        let p_keep = make_test_probe_spec("edge:keep", 0x01, 20_000_000_000_000_000);
        let p_update_v1 = make_test_probe_spec("edge:update", 0x02, 20_000_000_000_000_000);
        let p_remove = make_test_probe_spec("edge:remove", 0x03, 20_000_000_000_000_000);
        let p_cold = make_test_probe_spec("edge:cold-c62", 0x04, 20_000_000_000_000_000);

        // Initial seed on both coordinators + C6.2 cold-compiled dynamic probe via register_probes.
        let initial_specs = vec![p_keep.clone(), p_update_v1.clone(), p_remove.clone()];
        coord_delta.register_probes(&initial_specs);
        coord_replace.register_probes(&initial_specs);
        coord_delta.register_probes(std::slice::from_ref(&p_cold));
        coord_replace.register_probes(std::slice::from_ref(&p_cold));

        let before_delta = coord_delta.load_registered_probes();
        let keep_arc_before = Arc::clone(&before_delta["edge:keep"]);
        let cold_arc_before = Arc::clone(&before_delta["edge:cold-c62"]);

        // Block 101 transition on both coordinators.
        let hdr101 = BlockHeaderSummary {
            number: 101,
            hash: h101,
            parent_hash: h100,
            timestamp_sec: 1_798_200_112,
            base_fee_per_gas_wei: 10_000_000_000,
            gas_limit: 36_000_000,
            gas_used: 18_000_000,
            slot: None,
        };
        let t_delta = coord_delta.on_new_head(&hdr101, &clock);
        let t_replace = coord_replace.on_new_head(&hdr101, &clock);

        let p_update_v2 = make_test_probe_spec("edge:update", 0x02, 50_000_000_000_000_000);
        let p_new = make_test_probe_spec("edge:new", 0x05, 30_000_000_000_000_000);

        // Stale epoch DeltaPatch must fail closed with ZERO side effects (`P0-10`).
        let stale_snap = make_test_snap(&topo, 1, 2, 101, h101, h100);
        assert!(coord_delta
            .commit_block_snapshot(
                stale_snap,
                CommitSnapshotMeta {
                    probe_commit_policy: Some(ProbeCommitPolicy::DeltaPatch {
                        upserts: vec![p_new.clone()],
                        removals: vec!["edge:keep".to_string()],
                    }),
                    ..CommitSnapshotMeta::default()
                },
            )
            .is_err());
        assert!(Arc::ptr_eq(&before_delta, &coord_delta.load_registered_probes()));

        // Commit block 101 via DeltaPatch vs ReplaceAll.
        let snap101_delta = make_test_snap(&topo, t_delta.execution_epoch, 2, 101, h101, h100);
        let snap101_replace = make_test_snap(&topo, t_replace.execution_epoch, 2, 101, h101, h100);

        coord_delta
            .commit_block_snapshot(
                snap101_delta,
                CommitSnapshotMeta {
                    probe_commit_policy: Some(ProbeCommitPolicy::DeltaPatch {
                        upserts: vec![p_update_v2.clone(), p_new.clone()],
                        removals: vec!["edge:remove".to_string()],
                    }),
                    ..CommitSnapshotMeta::default()
                },
            )
            .expect("delta patch commit");

        coord_replace
            .commit_block_snapshot(
                snap101_replace,
                CommitSnapshotMeta {
                    prop_amm_r2_probes: vec![
                        p_keep.clone(),
                        p_update_v2.clone(),
                        p_cold.clone(),
                        p_new.clone(),
                    ],
                    probe_commit_policy: Some(ProbeCommitPolicy::ReplaceAll),
                    ..CommitSnapshotMeta::default()
                },
            )
            .expect("replace all commit");

        let after_delta = coord_delta.load_registered_probes();
        let after_replace = coord_replace.load_registered_probes();

        // Exact key-set and field-by-field equivalence with ReplaceAll.
        let keys_delta: BTreeSet<&String> = after_delta.keys().collect();
        let keys_replace: BTreeSet<&String> = after_replace.keys().collect();
        assert_eq!(keys_delta, keys_replace);
        assert_eq!(after_delta.len(), 4);
        assert!(!after_delta.contains_key("edge:remove"));
        for k in keys_delta {
            let a = &after_delta[k];
            let b = &after_replace[k];
            assert_eq!(a.pool_address, b.pool_address);
            assert_eq!(a.instance_key, b.instance_key);
            assert_eq!(a.token_in, b.token_in);
            assert_eq!(a.token_out, b.token_out);
            assert_eq!(a.slot_index, b.slot_index);
            assert_eq!(a.validated.expected_funding_amount, b.validated.expected_funding_amount);
            assert_eq!(a.validated.calldata, b.validated.calldata);
        }

        // Unchanged static AND cold-compiled C6.2 entries MUST reuse exact Arc pointers zero-copy!
        assert!(Arc::ptr_eq(&keep_arc_before, &after_delta["edge:keep"]));
        assert!(Arc::ptr_eq(&cold_arc_before, &after_delta["edge:cold-c62"]));
        assert_eq!(
            after_delta["edge:update"].validated.expected_funding_amount,
            U256::from(50_000_000_000_000_000u128)
        );

        // Empty DeltaPatch (0 upserts, 0 removals) reuses the exact outer Arc<HashMap>!
        let h102 = B256::repeat_byte(0x12);
        let hdr102 = BlockHeaderSummary {
            number: 102,
            hash: h102,
            parent_hash: h101,
            timestamp_sec: 1_798_200_124,
            base_fee_per_gas_wei: 10_000_000_000,
            gas_limit: 36_000_000,
            gas_used: 18_000_000,
            slot: None,
        };
        let t_delta2 = coord_delta.on_new_head(&hdr102, &clock);
        let snap102 = make_test_snap(&topo, t_delta2.execution_epoch, 3, 102, h102, h101);
        coord_delta
            .commit_block_snapshot(
                snap102,
                CommitSnapshotMeta {
                    probe_commit_policy: Some(ProbeCommitPolicy::DeltaPatch {
                        upserts: Vec::new(),
                        removals: Vec::new(),
                    }),
                    ..CommitSnapshotMeta::default()
                },
            )
            .expect("empty delta patch commit");
        assert!(Arc::ptr_eq(&after_delta, &coord_delta.load_registered_probes()));
    }

    #[test]
    fn p0_5_register_probes_for_block_rejects_stale_and_reorged_heads_atomically() {
        let topo = StaticTopology::build(1, "p0-5-probes-for-block", B256::repeat_byte(0x55), Vec::new());
        let h100 = B256::repeat_byte(0x10);
        let h101 = B256::repeat_byte(0x11);
        let h101_reorg = B256::repeat_byte(0x21);
        let h_stale = B256::repeat_byte(0x99);
        let clock = mev_contracts::VirtualClock::new(1_798_200_200_000);

        let init = make_test_snap(&topo, 1, 1, 100, h100, B256::ZERO);
        let coord = R2OverlayCoordinator::new(Arc::new(BlockSnapshotStore::new(init)));

        let p_seed = make_test_probe_spec("edge:seed", 0x01, 20_000_000_000_000_000);
        let p_cold_100 = make_test_probe_spec("edge:cold-100", 0x02, 25_000_000_000_000_000);
        let p_cold_stale = make_test_probe_spec("edge:cold-stale", 0x03, 30_000_000_000_000_000);
        let p_cold_101 = make_test_probe_spec("edge:cold-101", 0x04, 35_000_000_000_000_000);
        let p_cold_reorg = make_test_probe_spec("edge:cold-reorg", 0x05, 40_000_000_000_000_000);

        // Existing register_probes remains backward-compatible.
        let seed_audit = coord.register_probes(std::slice::from_ref(&p_seed));
        assert_eq!(seed_audit.succeeded_edges, 1);
        let seed_arc_before = Arc::clone(&coord.load_registered_probes()["edge:seed"]);

        // 1. Matching block hash (h100) succeeds atomically and preserves existing Arc entries zero-copy.
        let audit_100 = coord
            .register_probes_for_block(h100, std::slice::from_ref(&p_cold_100))
            .expect("matching block_hash probe registration must succeed");
        assert_eq!(audit_100.succeeded_edges, 1);
        let bundle_after_100 = coord.current_committed_bundle();
        assert!(bundle_after_100.registered_probes.contains_key("edge:cold-100"));
        assert!(Arc::ptr_eq(
            &seed_arc_before,
            &bundle_after_100.registered_probes["edge:seed"]
        ));

        // 2. Stale/mismatched block hash returns None without modifying committed_bundle.
        assert!(coord
            .register_probes_for_block(h_stale, std::slice::from_ref(&p_cold_stale))
            .is_none());
        let bundle_after_stale = coord.current_committed_bundle();
        assert!(Arc::ptr_eq(&bundle_after_100, &bundle_after_stale));
        assert!(!bundle_after_stale.registered_probes.contains_key("edge:cold-stale"));

        // 3. During on_new_head(101, h101) transition (before commit), stale h100 registration is rejected.
        let hdr101 = BlockHeaderSummary {
            number: 101,
            hash: h101,
            parent_hash: h100,
            timestamp_sec: 1_798_200_212,
            base_fee_per_gas_wei: 10_000_000_000,
            gas_limit: 36_000_000,
            gas_used: 18_000_000,
            slot: None,
        };
        let tr101 = coord.on_new_head(&hdr101, &clock);
        assert!(coord
            .register_probes_for_block(h100, std::slice::from_ref(&p_cold_stale))
            .is_none());
        assert!(Arc::ptr_eq(&bundle_after_100, &coord.current_committed_bundle()));

        // 4. After committing block 101 (h101), h100 registration returns None while h101 succeeds.
        let snap101 = make_test_snap(&topo, tr101.execution_epoch, 2, 101, h101, h100);
        coord
            .commit_block_snapshot(
                snap101,
                CommitSnapshotMeta {
                    probe_commit_policy: Some(ProbeCommitPolicy::PreserveExisting),
                    ..CommitSnapshotMeta::default()
                },
            )
            .expect("commit 101");
        let bundle_101_pre = coord.current_committed_bundle();
        assert!(coord
            .register_probes_for_block(h100, std::slice::from_ref(&p_cold_stale))
            .is_none());
        assert!(Arc::ptr_eq(&bundle_101_pre, &coord.current_committed_bundle()));

        let audit_101 = coord
            .register_probes_for_block(h101, std::slice::from_ref(&p_cold_101))
            .expect("matching h101 registration must succeed");
        assert_eq!(audit_101.succeeded_edges, 1);
        assert!(coord.load_registered_probes().contains_key("edge:cold-101"));

        // 5. Same-height reorg (h101 -> h101_reorg): old fork h101 rejected, new fork h101_reorg succeeds.
        let hdr101_reorg = BlockHeaderSummary {
            number: 101,
            hash: h101_reorg,
            parent_hash: h100,
            timestamp_sec: 1_798_200_213,
            base_fee_per_gas_wei: 10_000_000_000,
            gas_limit: 36_000_000,
            gas_used: 18_000_000,
            slot: None,
        };
        let tr_reorg = coord.on_new_head(&hdr101_reorg, &clock);
        let snap101_reorg =
            make_test_snap(&topo, tr_reorg.execution_epoch, 3, 101, h101_reorg, h100);
        coord
            .commit_block_snapshot(
                snap101_reorg,
                CommitSnapshotMeta {
                    probe_commit_policy: Some(ProbeCommitPolicy::ReplaceAll),
                    ..CommitSnapshotMeta::default()
                },
            )
            .expect("commit reorg 101");
        let bundle_reorg_pre = coord.current_committed_bundle();
        assert!(coord
            .register_probes_for_block(h101, std::slice::from_ref(&p_cold_stale))
            .is_none());
        assert!(Arc::ptr_eq(&bundle_reorg_pre, &coord.current_committed_bundle()));

        let audit_reorg = coord
            .register_probes_for_block(h101_reorg, std::slice::from_ref(&p_cold_reorg))
            .expect("matching reorg block_hash registration must succeed");
        assert_eq!(audit_reorg.succeeded_edges, 1);
        assert!(coord.load_registered_probes().contains_key("edge:cold-reorg"));
        assert!(!coord.load_registered_probes().contains_key("edge:cold-stale"));
    }
}
