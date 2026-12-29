//! Stage 2B.4 — Standalone Authoritative `SingleLegSelfHealer`, Detached Coordinator,
//! & Single-Authority `UnifiedEnumTable` Bound-Refresh Hook (`D5`, `P0-06`, R-03, R-10, R-22).
//!
//! Standalone detached self-heal coordinator:
//! - Owns the single authoritative Rust [`SingleLegSelfHealer`] preserving ALL live optimizations:
//!   * `2,048` hard cap on cross-block `force_refresh_keys` with deterministic oldest-flagged eviction;
//!   * `2 bps` silent drift detection strictly on pools absent from `block_touched_state_keys`;
//!   * Clean-block eviction (`5` clean blocks by default);
//!   * Never killing proven-positive healthy pools in the current block;
//!   * Same-block `is_authority_refresh` preservation of per-block self-heal state & epoch;
//! - Executes detached single-leg verification strictly on `BULK_POOL` (yielding whenever
//!   `HOT_IN_FLIGHT > 0` per R-03, detached from flashloan / multi-hop cycle execution);
//! - Directly refreshes the SINGLE authoritative [`UnifiedEnumTable`] via
//!   `UnifiedEnumTable::refresh_upper_bounds_on_bulk_pool(&disabled, &downgraded)` on `BULK_POOL`
//!   under read-lock only (fixing `P0-06` and preserving R-22 zero hot-thread write-lock stall!).

#![forbid(unsafe_code)]

use std::borrow::Borrow;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::sync::mpsc;
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, RwLockReadGuard};

use alloy_primitives::{Address, B256, U256, U512};
use mev_contracts::{
    BlockSnapshot, ForceRefreshSnapshot, PriorBlockSelfHealSummary, RefreshedBaseQuoteEntry,
    SINGLE_LEG_SELF_HEAL_FORCE_REFRESH_CAP,
};
use mev_graph_enum::deadline_grid_abi::{decode_solidity_revert_bytes, SolidityRevertDecoded};
use mev_graph_enum::joint_dfs::JointDfsSessionHandle;
use mev_graph_enum::unified::UnifiedEnumTable;
use mev_revm::exec_facts::{dispatch_probe_return, BatchProbeOutcome};
use mev_revm::revm_core::RevmCoreInner;
use mev_revm::revm_types::{
    WireBundleId, WireMdbxAccountOverride, WireMdbxDirtyEdgeReq, WireTargetEnv,
};
use mev_revm::{resolved_machine_compute_budget, with_flat_exec_hint, FlatExecHint};
use num_bigint::BigUint;

use crate::r2_overlay::probe_exec::RegisteredProbeEntry;
use crate::state_stream_journal::core::RecordedSelfHealFacts;

/// Hard cap on cross-block `force_refresh_keys` held solely by Rust [`SingleLegSelfHealer`].
pub const SELF_HEAL_FORCE_REFRESH_CAP: usize = SINGLE_LEG_SELF_HEAL_FORCE_REFRESH_CAP;
/// Canonical alias for the bounded force-refresh cap (`2,048` cap).
pub const FORCE_REFRESH_LIST_CAP: usize = SINGLE_LEG_SELF_HEAL_FORCE_REFRESH_CAP;
/// Default silent-drift threshold (`2 bps`) for flagging drifted/untouched pools into `force_refresh`.
pub const DEFAULT_SELF_HEAL_DRIFT_BPS: u64 = 2;
/// Maximum relative principal deviation (`20%`) allowed when comparing a live non-WETH
/// funding-prefix probe (`amount_in != base_quote.amount_in`) against the frozen L0 unit rate.
/// Differences strictly above this guard stay classified as `principal_mismatch` to prevent large
/// size jumps from being mistaken for pool drift due to AMM slippage (`R2-P0-2`).
pub const DEFAULT_SELF_HEAL_PRINCIPAL_TOLERANCE_PCT: u64 = 20;
/// Default number of consecutive clean blocks before evicting an edge from `force_refresh`.
pub const DEFAULT_FORCE_REFRESH_CLEAN_BLOCKS_EVICT: u32 = 5;
/// Default minimum spread (bps) for self-heal prioritization.
pub const DEFAULT_SELF_HEAL_MIN_SPREAD_BPS: f64 = 10.0;
/// Maximum concurrent truly-detached `BULK_POOL` self-heal jobs allowed per self-heal epoch.
/// Prevents duplicate all-revert frames on hot threads from piling up redundant jobs on `BULK_POOL`.
pub const DEFAULT_MAX_DETACHED_SELF_HEAL_IN_FLIGHT_PER_EPOCH: usize = 2;

/// Optional callback invoked on `mev-heal-coord` when detached self-heal detects edges missing
/// preregistered R2 probe specs (e.g., forwarding to `cold_probe_compiler.enqueue_missing_probes`).
pub type MissingProbesCallback = Arc<dyn Fn(Arc<BlockSnapshot>, Vec<String>) + Send + Sync>;

type SelfHealCoordJob = Box<dyn FnOnce() + Send + 'static>;

/// Process-wide lightweight single-threaded background coordinator (`mev-heal-coord`) for
/// detached self-heal orchestration (`C12.2C`).
///
/// CRITICAL NO-NESTING INVARIANT:
/// `mev-heal-coord` is NEVER a `mev-bulk-*` or `mev-hot-*` `FlatComputePool` worker!
/// It sits outside `FlatComputePool` and submits single-leg REVM reprobes and closure refreshes
/// as flat non-nesting `BackgroundBulk` / `BulkMaintenance` steps onto `FlatComputePool::Bulk`,
/// guaranteeing ZERO `NestedSubmissionForbidden` and ZERO deadlock even at `HOT=1, BULK=1`!
fn shared_self_heal_coord_tx() -> &'static mpsc::Sender<SelfHealCoordJob> {
    static TX: OnceLock<mpsc::Sender<SelfHealCoordJob>> = OnceLock::new();
    TX.get_or_init(|| {
        let (tx, rx) = mpsc::channel::<SelfHealCoordJob>();
        std::thread::Builder::new()
            .name("mev-heal-coord".to_string())
            .spawn(move || {
                while let Ok(job) = rx.recv() {
                    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(job));
                }
            })
            .expect("failed to spawn mev-heal-coord background dispatcher thread");
        tx
    })
}

#[inline]
fn lock_unpoisoned<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

#[inline]
fn read_unpoisoned<T>(rw: &std::sync::RwLock<T>) -> RwLockReadGuard<'_, T> {
    rw.read().unwrap_or_else(|p| p.into_inner())
}

#[inline]
fn normalize_key_lower(s: &str) -> String {
    s.trim().to_ascii_lowercase()
}

#[inline]
fn parse_u256_strict(raw: &str) -> Option<U256> {
    let s = raw.trim();
    if s.is_empty() || s.starts_with('-') {
        return None;
    }
    if let Some(hex_body) = s.strip_prefix("0x").or_else(|| s.strip_prefix("0X")) {
        (!hex_body.is_empty() && hex_body.bytes().all(|b| b.is_ascii_hexdigit()))
            .then(|| U256::from_str_radix(hex_body, 16).ok())?
    } else {
        s.bytes()
            .all(|b| b.is_ascii_digit())
            .then(|| U256::from_str_radix(s, 10).ok())?
    }
}

#[inline]
fn u256_to_biguint(v: U256) -> BigUint {
    BigUint::from_bytes_be(&v.to_be_bytes::<32>())
}

// ============================================================================
// 1. Standalone Authoritative `SingleLegSelfHealer` (`D5`, `ARCH-01`, `P0-01`)
// ============================================================================

/// Exact integer deviation in basis points between `(old_in, old_out)` and `(new_in, new_out)`.
pub fn compute_quote_deviation_bps(
    old_in: U256,
    old_out: U256,
    new_in: U256,
    new_out: U256,
) -> u64 {
    if old_in.is_zero() || old_out.is_zero() || new_in.is_zero() || new_out.is_zero() {
        return u64::MAX;
    }
    let lhs = U512::from(new_out) * U512::from(old_in);
    let rhs = U512::from(old_out) * U512::from(new_in);
    let diff = if lhs >= rhs { lhs - rhs } else { rhs - lhs };
    u64::try_from((diff * U512::from(10_000u64)) / rhs).unwrap_or(u64::MAX)
}

/// Classification of one detached single-leg verification probe result.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SingleLegProbeOutcome {
    ConfirmedSelfRevert {
        reason: String,
    },
    LiveDrifted {
        amount_in: U256,
        amount_out: U256,
        deviation_bps: u64,
    },
    InconclusiveOrHealthy {
        reason: String,
    },
}

/// Authoritative atomic snapshot of per-block self-heal state `(block_epoch, self_heal_rev,
/// disabled_edge_ids, refreshed_quotes)` captured together before launching closure refresh (`C12.0`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SelfHealBlockSnapshot {
    pub block_epoch: u64,
    pub self_heal_rev: u64,
    pub disabled_edge_ids: BTreeSet<String>,
    pub refreshed_quotes: HashMap<String, (U256, U256)>,
}

/// Concise structured outcome counters for [`SingleLegSelfHealer`] (`C12.0`).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct SelfHealOutcomeCounters {
    pub triggered: u64,
    pub missing_probe: u64,
    pub skipped_proven: u64,
    pub in_flight: u64,
    pub infra_err: u64,
    pub stale: u64,
    pub healthy: u64,
    pub amount_mismatch: u64,
    pub drifted: u64,
    pub confirmed_revert: u64,
    pub closure_refreshed: u64,
}

impl SelfHealOutcomeCounters {
    /// Formats a single-line structured summary of all self-heal counters.
    pub fn format_summary(&self) -> String {
        format!(
            "triggered={} missing_probe={} skipped_proven={} in_flight={} infra_err={} stale={} healthy={} amount_mismatch={} drifted={} confirmed_revert={} closure_refreshed={}",
            self.triggered,
            self.missing_probe,
            self.skipped_proven,
            self.in_flight,
            self.infra_err,
            self.stale,
            self.healthy,
            self.amount_mismatch,
            self.drifted,
            self.confirmed_revert,
            self.closure_refreshed,
        )
    }
}

#[derive(Debug, Clone)]
struct ForceRefreshEntry {
    first_flagged_block: u64,
    last_flagged_block: u64,
    clean_blocks: u32,
    #[allow(dead_code)]
    reason: String,
}

#[derive(Debug, Clone)]
struct PriorBaseQuoteRecord {
    amount_in: U256,
    amount_out: U256,
    pool_lower: String,
    res_lower: Vec<String>,
}

struct SingleLegSelfHealState {
    cap: usize,
    drift_threshold_bps: u64,
    clean_blocks_to_evict: u32,
    current_block_number: u64,
    current_block_hash: B256,
    block_epoch: u64,
    /// Monotonic revision incremented on every new block commit AND every state-mutating
    /// `apply_probe_outcome` / `mark_proven_positive` (`C12.0`).
    self_heal_rev: u64,
    force_refresh: BTreeMap<String, ForceRefreshEntry>,
    disabled_edge_ids: BTreeSet<String>,
    refreshed_quotes_this_block: HashMap<String, (U256, U256)>,
    /// Edges currently being reprobed on `BULK_POOL` (prevents duplicate concurrent claims without
    /// burning `probed_this_block` on infra/cancel/stale failures — `C12.0`).
    in_flight_edges: HashSet<String>,
    /// Edges that completed a definitive business outcome (`Healthy / LiveDrifted /
    /// ConfirmedSelfRevert`) in the current block (`C12.0`).
    probed_this_block: HashSet<String>,
    proven_positive_this_block: HashSet<String>,
    prior_base_quotes: HashMap<String, PriorBaseQuoteRecord>,
    bulk_probes_scheduled: u32,
    bulk_probes_confirmed_revert: u32,
    bulk_probes_inconclusive: u32,
    triggered_edges_this_block: BTreeSet<String>,
    missing_probe_edges_this_block: BTreeSet<String>,
    counters: SelfHealOutcomeCounters,
}

/// Single-authority Rust `SingleLegSelfHealer` (`D5`, `ARCH-01`, `P0-01`, cap `2,048`, zero TS mirror).
pub struct SingleLegSelfHealer {
    state: Mutex<SingleLegSelfHealState>,
}

impl SingleLegSelfHealer {
    pub fn new(cap: usize, drift_threshold_bps: u64, clean_blocks_to_evict: u32) -> Self {
        Self {
            state: Mutex::new(SingleLegSelfHealState {
                cap: cap.clamp(1, FORCE_REFRESH_LIST_CAP),
                drift_threshold_bps: drift_threshold_bps.max(1),
                clean_blocks_to_evict: clean_blocks_to_evict.max(1),
                current_block_number: 0,
                current_block_hash: B256::ZERO,
                block_epoch: 0,
                self_heal_rev: 0,
                force_refresh: BTreeMap::new(),
                disabled_edge_ids: BTreeSet::new(),
                refreshed_quotes_this_block: HashMap::new(),
                in_flight_edges: HashSet::new(),
                probed_this_block: HashSet::new(),
                proven_positive_this_block: HashSet::new(),
                prior_base_quotes: HashMap::new(),
                bulk_probes_scheduled: 0,
                bulk_probes_confirmed_revert: 0,
                bulk_probes_inconclusive: 0,
                triggered_edges_this_block: BTreeSet::new(),
                missing_probe_edges_this_block: BTreeSet::new(),
                counters: SelfHealOutcomeCounters::default(),
            }),
        }
    }

    pub fn with_defaults() -> Self {
        Self::new(
            FORCE_REFRESH_LIST_CAP,
            DEFAULT_SELF_HEAL_DRIFT_BPS,
            DEFAULT_FORCE_REFRESH_CLEAN_BLOCKS_EVICT,
        )
    }

    pub fn set_clean_blocks_to_evict(&self, n: u32) {
        lock_unpoisoned(&self.state).clean_blocks_to_evict = n.max(1);
    }

    pub fn current_epoch(&self) -> u64 {
        lock_unpoisoned(&self.state).block_epoch
    }

    pub fn current_rev(&self) -> u64 {
        lock_unpoisoned(&self.state).self_heal_rev
    }

    pub fn outcome_counters(&self) -> SelfHealOutcomeCounters {
        lock_unpoisoned(&self.state).counters
    }

    /// Atomically snapshots `(block_epoch, self_heal_rev, disabled_edge_ids, refreshed_quotes)`
    /// for `expected_epoch`, returning `None` if `block_epoch != expected_epoch` (`C12.0`).
    pub fn snapshot_for_epoch(&self, expected_epoch: u64) -> Option<SelfHealBlockSnapshot> {
        let g = lock_unpoisoned(&self.state);
        if g.block_epoch != expected_epoch {
            return None;
        }
        Some(SelfHealBlockSnapshot {
            block_epoch: g.block_epoch,
            self_heal_rev: g.self_heal_rev,
            disabled_edge_ids: g.disabled_edge_ids.clone(),
            refreshed_quotes: g.refreshed_quotes_this_block.clone(),
        })
    }

    pub fn get_force_refresh_snapshot(&self) -> ForceRefreshSnapshot {
        let g = lock_unpoisoned(&self.state);
        ForceRefreshSnapshot {
            edge_ids: g.force_refresh.keys().take(g.cap).cloned().collect(),
            cap: g.cap,
        }
    }

    pub fn mark_proven_positive_edges<'a, I>(&self, edge_ids: I, expected_epoch: u64)
    where
        I: IntoIterator<Item = &'a str>,
    {
        let _ = self.mark_proven_positive_edges_returning_removed(edge_ids, expected_epoch);
    }

    /// Protects `edge_ids` as proven-positive for `expected_epoch`, removes any previously
    /// disabled edges from `disabled_edge_ids`, increments monotonic `self_heal_rev`, and returns
    /// the number of edges actively removed from `disabled_edge_ids` (`C12.0`).
    pub fn mark_proven_positive_edges_returning_removed<'a, I>(
        &self,
        edge_ids: I,
        expected_epoch: u64,
    ) -> usize
    where
        I: IntoIterator<Item = &'a str>,
    {
        let mut g = lock_unpoisoned(&self.state);
        if g.block_epoch != expected_epoch {
            g.counters.stale = g.counters.stale.saturating_add(1);
            return 0;
        }
        let mut removed_disabled = 0usize;
        let mut any_changed = false;
        for eid in edge_ids {
            if g.proven_positive_this_block.insert(eid.to_string()) {
                any_changed = true;
            }
            if g.disabled_edge_ids.remove(eid) {
                removed_disabled = removed_disabled.saturating_add(1);
                any_changed = true;
            }
        }
        if any_changed {
            g.self_heal_rev = g.self_heal_rev.saturating_add(1);
        }
        removed_disabled
    }

    pub fn current_block_disabled_edges(&self) -> BTreeSet<String> {
        lock_unpoisoned(&self.state).disabled_edge_ids.clone()
    }

    pub fn current_block_disabled_edges_for_epoch(&self, expected_epoch: u64) -> BTreeSet<String> {
        let g = lock_unpoisoned(&self.state);
        if g.block_epoch == expected_epoch {
            g.disabled_edge_ids.clone()
        } else {
            BTreeSet::new()
        }
    }

    pub fn current_block_refreshed_quotes_for_epoch(
        &self,
        expected_epoch: u64,
    ) -> HashMap<String, (U256, U256)> {
        let g = lock_unpoisoned(&self.state);
        if g.block_epoch == expected_epoch {
            g.refreshed_quotes_this_block.clone()
        } else {
            HashMap::new()
        }
    }

    pub fn snapshot_self_heal_facts(&self) -> RecordedSelfHealFacts {
        let g = lock_unpoisoned(&self.state);
        RecordedSelfHealFacts {
            triggered_edges: g.triggered_edges_this_block.iter().cloned().collect(),
            missing_probe_edges: g.missing_probe_edges_this_block.iter().cloned().collect(),
            force_refresh_count: Some(g.force_refresh.len() as u64),
            epoch: Some(g.block_epoch),
        }
    }

    pub fn record_missing_probe_edge(&self, edge_id: &str, expected_epoch: u64) {
        let mut g = lock_unpoisoned(&self.state);
        if g.block_epoch == expected_epoch {
            if g.missing_probe_edges_this_block.insert(edge_id.to_string()) {
                g.counters.missing_probe = g.counters.missing_probe.saturating_add(1);
            }
        } else {
            g.counters.stale = g.counters.stale.saturating_add(1);
        }
    }

    pub fn clear_missing_probe_edges(&self, edge_ids: &[String]) {
        let mut g = lock_unpoisoned(&self.state);
        for eid in edge_ids {
            g.missing_probe_edges_this_block.remove(eid);
        }
    }

    /// Claims a temporary `in_flight_edges` slot for `edge_id` at `expected_epoch` (`C12.0`).
    /// Does NOT burn `probed_this_block` until a definitive business outcome is recorded!
    pub fn claim_probe_slot(&self, edge_id: &str, expected_epoch: u64) -> bool {
        let mut g = lock_unpoisoned(&self.state);
        if g.block_epoch != expected_epoch {
            g.counters.stale = g.counters.stale.saturating_add(1);
            return false;
        }
        if g.proven_positive_this_block.contains(edge_id) {
            g.counters.skipped_proven = g.counters.skipped_proven.saturating_add(1);
            return false;
        }
        if g.in_flight_edges.contains(edge_id) {
            g.counters.in_flight = g.counters.in_flight.saturating_add(1);
            return false;
        }
        if g.probed_this_block.contains(edge_id) {
            return false;
        }
        g.in_flight_edges.insert(edge_id.to_string());
        g.triggered_edges_this_block.insert(edge_id.to_string());
        g.bulk_probes_scheduled = g.bulk_probes_scheduled.saturating_add(1);
        g.counters.triggered = g.counters.triggered.saturating_add(1);
        true
    }

    /// Releases `edge_ids` from `in_flight_edges` without burning `probed_this_block` (used when
    /// a reprobe aborts due to infra error, cancellation, timeout, or stale epoch — `C12.0`).
    pub fn release_in_flight_edges(&self, edge_ids: &[String], expected_epoch: u64) {
        let mut g = lock_unpoisoned(&self.state);
        if g.block_epoch != expected_epoch {
            return;
        }
        for eid in edge_ids {
            g.in_flight_edges.remove(eid);
        }
    }

    #[inline]
    pub fn is_edge_in_flight(&self, edge_id: &str, expected_epoch: u64) -> bool {
        let g = lock_unpoisoned(&self.state);
        g.block_epoch == expected_epoch && g.in_flight_edges.contains(edge_id)
    }

    #[inline]
    pub fn is_edge_probed(&self, edge_id: &str, expected_epoch: u64) -> bool {
        let g = lock_unpoisoned(&self.state);
        g.block_epoch == expected_epoch && g.probed_this_block.contains(edge_id)
    }

    pub(crate) fn record_infra_err_counter(&self) {
        let mut g = lock_unpoisoned(&self.state);
        g.counters.infra_err = g.counters.infra_err.saturating_add(1);
    }

    pub(crate) fn record_stale_counter(&self) {
        let mut g = lock_unpoisoned(&self.state);
        g.counters.stale = g.counters.stale.saturating_add(1);
    }

    pub(crate) fn record_closure_refreshed_counter(&self) {
        let mut g = lock_unpoisoned(&self.state);
        g.counters.closure_refreshed = g.counters.closure_refreshed.saturating_add(1);
    }

    fn insert_force_refresh_locked(
        g: &mut SingleLegSelfHealState,
        edge_id: &str,
        blk: u64,
        reason: String,
    ) -> u32 {
        if let Some(ex) = g.force_refresh.get_mut(edge_id) {
            ex.last_flagged_block = blk;
            ex.clean_blocks = 0;
            ex.reason = reason;
            return 0;
        }
        let mut evicted = 0u32;
        while g.force_refresh.len() >= g.cap {
            let Some(k) = g
                .force_refresh
                .iter()
                .min_by_key(|(k, v)| (v.last_flagged_block, v.first_flagged_block, (*k).as_str()))
                .map(|(k, _)| k.clone())
            else {
                break;
            };
            g.force_refresh.remove(&k);
            evicted = evicted.saturating_add(1);
        }
        g.force_refresh.insert(
            edge_id.to_string(),
            ForceRefreshEntry {
                first_flagged_block: blk,
                last_flagged_block: blk,
                clean_blocks: 0,
                reason,
            },
        );
        evicted
    }

    pub fn apply_probe_outcome(
        &self,
        edge_id: &str,
        expected_epoch: u64,
        outcome: SingleLegProbeOutcome,
    ) {
        let mut g = lock_unpoisoned(&self.state);
        if g.block_epoch != expected_epoch {
            g.counters.stale = g.counters.stale.saturating_add(1);
            return;
        }
        g.in_flight_edges.remove(edge_id);
        let blk = g.current_block_number;
        match outcome {
            SingleLegProbeOutcome::ConfirmedSelfRevert { reason } => {
                if g.proven_positive_this_block.contains(edge_id) {
                    g.counters.skipped_proven = g.counters.skipped_proven.saturating_add(1);
                    return;
                }
                g.probed_this_block.insert(edge_id.to_string());
                g.bulk_probes_confirmed_revert = g.bulk_probes_confirmed_revert.saturating_add(1);
                g.counters.confirmed_revert = g.counters.confirmed_revert.saturating_add(1);
                g.disabled_edge_ids.insert(edge_id.to_string());
                g.self_heal_rev = g.self_heal_rev.saturating_add(1);
                Self::insert_force_refresh_locked(
                    &mut g,
                    edge_id,
                    blk,
                    format!("self_revert:{reason}"),
                );
            }
            SingleLegProbeOutcome::LiveDrifted {
                amount_in,
                amount_out,
                deviation_bps,
            } => {
                g.probed_this_block.insert(edge_id.to_string());
                g.counters.drifted = g.counters.drifted.saturating_add(1);
                if !amount_in.is_zero() && !amount_out.is_zero() {
                    g.refreshed_quotes_this_block
                        .insert(edge_id.to_string(), (amount_in, amount_out));
                    g.self_heal_rev = g.self_heal_rev.saturating_add(1);
                }
                Self::insert_force_refresh_locked(
                    &mut g,
                    edge_id,
                    blk,
                    format!("live_drift:{deviation_bps}bps"),
                );
            }
            SingleLegProbeOutcome::InconclusiveOrHealthy { reason } => {
                g.bulk_probes_inconclusive = g.bulk_probes_inconclusive.saturating_add(1);
                let lower = reason.to_ascii_lowercase();
                if lower.starts_with("live_matching:") || lower == "healthy" {
                    g.probed_this_block.insert(edge_id.to_string());
                    g.counters.healthy = g.counters.healthy.saturating_add(1);
                } else if lower.starts_with("principal_mismatch") {
                    g.counters.amount_mismatch = g.counters.amount_mismatch.saturating_add(1);
                } else if is_revm_infra_reason(&reason) {
                    g.counters.infra_err = g.counters.infra_err.saturating_add(1);
                } else if lower.contains("stale")
                    || lower.contains("timeout")
                    || lower.contains("cancel")
                {
                    g.counters.stale = g.counters.stale.saturating_add(1);
                }
            }
        }
    }

    pub fn on_commit_block(
        &self,
        new_head_number: u64,
        new_head_hash: B256,
        refreshed_quotes: &[RefreshedBaseQuoteEntry],
        block_touched_state_keys: &[String],
        is_authority_refresh: bool,
        incremental_quotes: bool,
    ) -> (PriorBlockSelfHealSummary, u64) {
        let mut g = lock_unpoisoned(&self.state);
        // P0-03B: same-block authority refresh preserves per-block self-heal state & epoch.
        if is_authority_refresh
            && g.current_block_number > 0
            && g.current_block_number == new_head_number
            && g.current_block_hash == new_head_hash
        {
            return (
                PriorBlockSelfHealSummary {
                    prior_block_number: g.current_block_number,
                    active_force_refresh_count: g.force_refresh.len() as u32,
                    ..PriorBlockSelfHealSummary::default()
                },
                g.block_epoch,
            );
        }
        let (prior_block, prior_sched, prior_rev, prior_inc) = (
            g.current_block_number,
            g.bulk_probes_scheduled,
            g.bulk_probes_confirmed_revert,
            g.bulk_probes_inconclusive,
        );
        let touched: HashSet<String> = block_touched_state_keys
            .iter()
            .map(|s| normalize_key_lower(s))
            .filter(|s| !s.is_empty())
            .collect();
        let advancing = prior_block > 0
            && (new_head_number != prior_block || new_head_hash != g.current_block_hash);
        let (mut checked, mut flagged, mut evicted) = (0u32, 0u32, 0u32);
        let mut flagged_ids = HashSet::new();
        let mut next_quotes = HashMap::with_capacity(refreshed_quotes.len());

        for entry in refreshed_quotes {
            let (Some(ni), Some(no)) = (
                parse_u256_strict(&entry.amount_in_raw).filter(|v| !v.is_zero()),
                parse_u256_strict(&entry.amount_out_raw).filter(|v| !v.is_zero()),
            ) else {
                continue;
            };
            let pool_l = normalize_key_lower(&entry.pool_address);
            let res_l: Vec<String> = entry
                .state_resource_keys
                .iter()
                .map(|k| normalize_key_lower(k))
                .filter(|k| !k.is_empty())
                .collect();
            if advancing {
                if let Some(prev) = g.prior_base_quotes.get(&entry.edge_id) {
                    let was_touched = touched.contains(&normalize_key_lower(&entry.edge_id))
                        || (!pool_l.is_empty() && touched.contains(&pool_l))
                        || (!prev.pool_lower.is_empty() && touched.contains(&prev.pool_lower))
                        || res_l.iter().any(|k| touched.contains(k))
                        || prev.res_lower.iter().any(|k| touched.contains(k));
                    if !was_touched {
                        checked = checked.saturating_add(1);
                        let dev =
                            compute_quote_deviation_bps(prev.amount_in, prev.amount_out, ni, no);
                        if dev >= g.drift_threshold_bps {
                            flagged = flagged.saturating_add(1);
                            flagged_ids.insert(entry.edge_id.clone());
                            evicted = evicted.saturating_add(Self::insert_force_refresh_locked(
                                &mut g,
                                &entry.edge_id,
                                new_head_number,
                                format!("silent_drift:{dev}bps"),
                            ));
                        }
                    }
                }
            }
            next_quotes.insert(
                entry.edge_id.clone(),
                PriorBaseQuoteRecord {
                    amount_in: ni,
                    amount_out: no,
                    pool_lower: pool_l,
                    res_lower: res_l,
                },
            );
        }

        if new_head_number > prior_block && prior_block > 0 {
            let thresh = g.clean_blocks_to_evict;
            let mut drop_ids = Vec::new();
            for (eid, e) in &mut g.force_refresh {
                // Preserve edges flagged during `prior_block` (or `new_head_number`) across
                // `on_commit_block(new_head_number)` so an edge flagged in block `B` — including
                // detached probes finishing after `on_new_head(B+1)` snapshotted `force_refresh` —
                // is never prematurely evicted before L0 cutover drains it.
                if !flagged_ids.contains(eid) && e.last_flagged_block < prior_block {
                    e.clean_blocks = e.clean_blocks.saturating_add(1);
                    if e.clean_blocks >= thresh {
                        drop_ids.push(eid.clone());
                    }
                }
            }
            for eid in drop_ids {
                g.force_refresh.remove(&eid);
            }
        }

        g.disabled_edge_ids.clear();
        g.refreshed_quotes_this_block.clear();
        g.in_flight_edges.clear();
        g.probed_this_block.clear();
        g.proven_positive_this_block.clear();
        g.bulk_probes_scheduled = 0;
        g.bulk_probes_confirmed_revert = 0;
        g.bulk_probes_inconclusive = 0;
        g.triggered_edges_this_block.clear();
        g.missing_probe_edges_this_block.clear();
        if incremental_quotes {
            for (eid, rec) in next_quotes {
                g.prior_base_quotes.insert(eid, rec);
            }
        } else if !next_quotes.is_empty() {
            g.prior_base_quotes = next_quotes;
        }
        g.current_block_number = new_head_number;
        g.current_block_hash = new_head_hash;
        g.block_epoch = g.block_epoch.saturating_add(1);
        g.self_heal_rev = g.self_heal_rev.saturating_add(1);

        (
            PriorBlockSelfHealSummary {
                prior_block_number: prior_block,
                silent_drift_edges_checked: checked,
                silent_drift_edges_flagged: flagged,
                bulk_probes_scheduled: prior_sched,
                bulk_probes_confirmed_revert: prior_rev,
                bulk_probes_inconclusive: prior_inc,
                active_force_refresh_count: g.force_refresh.len() as u32,
                evicted_oldest_count: evicted,
            },
            g.block_epoch,
        )
    }
}

// ============================================================================
// 2. Detached Self-Heal Coordinator & Single `UnifiedEnumTable` Refresh (`P0-06`)
// ============================================================================

/// Input parameters for a detached single-leg self-heal verification run on `BULK_POOL`.
pub struct DetachedSelfHealVerifyInput<'a, P = RegisteredProbeEntry> {
    pub chain_id: u64,
    pub parent_hash: B256,
    pub target_env: WireTargetEnv,
    pub owner_address: Address,
    pub expected_self_heal_epoch: u64,
    pub suspected_edge_ids: &'a BTreeSet<String>,
    pub single_leg_probes: &'a HashMap<String, P>,
    pub base_quotes: &'a HashMap<String, (U256, U256)>,
    pub base_r2_overrides: &'a [WireMdbxAccountOverride],
    pub required_code_bundle_ids: &'a [WireBundleId],
    pub default_recorder_code_bundle_id: Option<WireBundleId>,
    pub harness_addresses: &'a [Address],
    pub drift_threshold_bps: u64,
}

/// Result of a detached single-leg verification pass (no flashloan involved).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DetachedSelfHealReport {
    pub scheduled_edge_ids: Vec<String>,
    pub missing_probe_edge_ids: Vec<String>,
    pub disabled_edge_ids: BTreeSet<String>,
    pub passive_refreshed_quotes: HashMap<String, (U256, U256)>,
    pub force_refresh_snapshot: ForceRefreshSnapshot,
    pub needs_closure_bound_refresh: bool,
    pub closure_bounds_refreshed: bool,
}

/// Outcome of the R-22 / `P0-06` read-lock bound-refresh trigger.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ClosureBoundRefreshOutcome {
    pub disabled_slot_count: usize,
    pub downgraded_slot_count: usize,
    pub refreshed: bool,
}

#[inline]
fn is_revm_infra_reason(reason: &str) -> bool {
    let lower = reason.to_ascii_lowercase();
    lower.contains("mdbx")
        || lower.contains("thread_policy")
        || lower.contains("mdbxthreadpolicy")
        || lower.contains("strictpoolonly")
        || lower.contains("infra_error")
        || lower.contains("state_db")
        || lower.contains("read_txn")
        || lower.contains("state unavailable")
}

#[derive(Default)]
struct DetachedSelfHealRuntimeState {
    in_flight_by_epoch: HashMap<u64, usize>,
    last_infra_error: Option<(u64, String)>,
}

/// RAII guard decrementing the per-epoch detached self-heal in-flight count on exit/panic.
pub(crate) struct DetachedSelfHealInFlightGuard {
    detached_runtime: Arc<Mutex<DetachedSelfHealRuntimeState>>,
    epoch: u64,
}

impl Drop for DetachedSelfHealInFlightGuard {
    fn drop(&mut self) {
        let mut g = lock_unpoisoned(&self.detached_runtime);
        if let Some(cnt) = g.in_flight_by_epoch.get_mut(&self.epoch) {
            *cnt = cnt.saturating_sub(1);
            if *cnt == 0 {
                g.in_flight_by_epoch.remove(&self.epoch);
            }
        }
    }
}

/// Pure-Rust Stage 2B.4 detached single-leg self-heal coordinator wrapping [`SingleLegSelfHealer`].
#[derive(Clone)]
pub struct DetachedSelfHealCoordinator {
    healer: Arc<SingleLegSelfHealer>,
    drift_threshold_bps: u64,
    detached_runtime: Arc<Mutex<DetachedSelfHealRuntimeState>>,
}

impl DetachedSelfHealCoordinator {
    pub fn new(healer: Arc<SingleLegSelfHealer>, drift_threshold_bps: u64) -> Self {
        Self {
            healer,
            drift_threshold_bps: drift_threshold_bps.max(1),
            detached_runtime: Arc::new(Mutex::new(DetachedSelfHealRuntimeState::default())),
        }
    }

    pub fn with_defaults() -> Self {
        Self {
            healer: Arc::new(SingleLegSelfHealer::new(
                SELF_HEAL_FORCE_REFRESH_CAP,
                DEFAULT_SELF_HEAL_DRIFT_BPS,
                DEFAULT_FORCE_REFRESH_CLEAN_BLOCKS_EVICT,
            )),
            drift_threshold_bps: DEFAULT_SELF_HEAL_DRIFT_BPS,
            detached_runtime: Arc::new(Mutex::new(DetachedSelfHealRuntimeState::default())),
        }
    }

    /// Number of currently running detached `BULK_POOL` self-heal jobs for `epoch`.
    #[inline]
    pub fn detached_in_flight_for_epoch(&self, epoch: u64) -> usize {
        lock_unpoisoned(&self.detached_runtime)
            .in_flight_by_epoch
            .get(&epoch)
            .copied()
            .unwrap_or(0)
    }

    /// Returns the most recent fatal infrastructure error observed on a detached `BULK_POOL`
    /// self-heal job `(self_heal_epoch, error_message)`, if any.
    #[inline]
    pub fn last_detached_infra_error(&self) -> Option<(u64, String)> {
        lock_unpoisoned(&self.detached_runtime)
            .last_infra_error
            .clone()
    }

    /// Takes and clears the most recent fatal infrastructure error observed on a detached
    /// `BULK_POOL` self-heal job, if any.
    #[inline]
    pub fn take_last_detached_infra_error(&self) -> Option<(u64, String)> {
        lock_unpoisoned(&self.detached_runtime)
            .last_infra_error
            .take()
    }

    pub(crate) fn try_acquire_detached_slot(
        &self,
        expected_epoch: u64,
        max_in_flight: usize,
    ) -> Option<DetachedSelfHealInFlightGuard> {
        let cap = max_in_flight.max(1);
        let mut g = lock_unpoisoned(&self.detached_runtime);
        let cur = g
            .in_flight_by_epoch
            .get(&expected_epoch)
            .copied()
            .unwrap_or(0);
        if cur >= cap {
            return None;
        }
        g.in_flight_by_epoch
            .insert(expected_epoch, cur.saturating_add(1));
        Some(DetachedSelfHealInFlightGuard {
            detached_runtime: Arc::clone(&self.detached_runtime),
            epoch: expected_epoch,
        })
    }

    pub(crate) fn record_detached_infra_error(&self, epoch: u64, error: String) {
        let mut g = lock_unpoisoned(&self.detached_runtime);
        g.last_infra_error = Some((epoch, error));
    }

    #[inline]
    pub fn healer(&self) -> &Arc<SingleLegSelfHealer> {
        &self.healer
    }

    #[inline]
    pub fn current_epoch(&self) -> u64 {
        self.healer.current_epoch()
    }

    #[inline]
    pub fn current_rev(&self) -> u64 {
        self.healer.current_rev()
    }

    #[inline]
    pub fn outcome_counters(&self) -> SelfHealOutcomeCounters {
        self.healer.outcome_counters()
    }

    #[inline]
    pub fn snapshot_for_epoch(&self, expected_epoch: u64) -> Option<SelfHealBlockSnapshot> {
        self.healer.snapshot_for_epoch(expected_epoch)
    }

    #[inline]
    pub fn force_refresh_snapshot(&self) -> ForceRefreshSnapshot {
        self.healer.get_force_refresh_snapshot()
    }

    #[inline]
    pub fn current_disabled_edges(&self, expected_epoch: u64) -> BTreeSet<String> {
        self.healer
            .current_block_disabled_edges_for_epoch(expected_epoch)
    }

    #[inline]
    pub fn current_passive_refreshed_quotes(
        &self,
        expected_epoch: u64,
    ) -> HashMap<String, (U256, U256)> {
        self.healer
            .current_block_refreshed_quotes_for_epoch(expected_epoch)
    }

    /// Protects edges proven positive in the current block from ever being killed by self-heal.
    pub fn mark_proven_positive<'a, I>(&self, edge_ids: I, expected_epoch: u64)
    where
        I: IntoIterator<Item = &'a str>,
    {
        self.healer
            .mark_proven_positive_edges(edge_ids, expected_epoch);
    }

    /// Protects edges proven positive in `expected_epoch`, returning how many previously disabled
    /// edges were actively removed (so the caller can trigger closure restoration back to base).
    pub fn mark_proven_positive_returning_removed<'a, I>(
        &self,
        edge_ids: I,
        expected_epoch: u64,
    ) -> usize
    where
        I: IntoIterator<Item = &'a str>,
    {
        self.healer
            .mark_proven_positive_edges_returning_removed(edge_ids, expected_epoch)
    }

    /// Applies an explicit single-leg verification outcome directly (e.g. from custom probe driver
    /// or unit test) and returns `true` iff a bound refresh is required (`P0-06` / R-22).
    pub fn record_single_leg_outcome(
        &self,
        edge_id: &str,
        expected_epoch: u64,
        base_quote: Option<(U256, U256)>,
        outcome: SingleLegProbeOutcome,
    ) -> bool {
        let needs_closure_refresh = match &outcome {
            SingleLegProbeOutcome::ConfirmedSelfRevert { .. } => true,
            SingleLegProbeOutcome::LiveDrifted {
                amount_in,
                amount_out,
                ..
            } => base_quote.is_some_and(|(oi, oo)| {
                U512::from(*amount_out) * U512::from(oi) < U512::from(oo) * U512::from(*amount_in)
            }),
            SingleLegProbeOutcome::InconclusiveOrHealthy { .. } => false,
        };
        self.healer
            .apply_probe_outcome(edge_id, expected_epoch, outcome);
        needs_closure_refresh
    }

    /// Executes detached single-leg verification strictly on `BULK_POOL` (detached from flashloan
    /// and yielding whenever `HOT_IN_FLIGHT > 0` per R-03), emits `disabled_edge_ids`, intra-block
    /// `passive` refreshed quotes, and bounded `force_refresh_keys` (cap `2,048`), and triggers
    /// read-lock `FrozenClosureTable` bound refresh (R-22) when any edge is disabled or downgraded.
    pub fn verify_suspected_edges_detached<P: Borrow<RegisteredProbeEntry>>(
        &self,
        revm_core: &RevmCoreInner,
        input: &DetachedSelfHealVerifyInput<'_, P>,
        joint_session: Option<&JointDfsSessionHandle>,
        edge_slot_map: Option<&HashMap<String, u32>>,
    ) -> Result<DetachedSelfHealReport, String> {
        self.verify_suspected_edges_detached_inner(
            revm_core,
            input,
            None,
            joint_session,
            edge_slot_map,
        )
    }

    /// TRUE non-blocking detached self-heal launcher (`C10` Rebuttal 1, hardened in `C12.0`,
    /// migrated to flat non-nesting `mev-heal-coord` + `FlatComputePool::Bulk` in `C12.2C`):
    ///
    /// Strictly enforces the caller's frozen `expected_epoch` (`bundle.self_heal_epoch`, NEVER
    /// re-reading live global `self.current_epoch()`!), acquires a bounded per-epoch concurrency
    /// slot (`<= 2` active jobs per epoch), dispatches the reprobe + `apply_probe_outcome` +
    /// `refresh_unified_enum_table_bounds` pipeline onto the lightweight `mev-heal-coord`
    /// coordinator thread (which submits flat non-nesting `BackgroundBulk` work onto
    /// `FlatComputePool::Bulk`), and returns `()` to the calling thread in `< 10 µs`!
    #[allow(clippy::too_many_arguments)]
    pub fn spawn_verify_suspected_edges_detached_for_unified_table(
        &self,
        expected_epoch: u64,
        snapshot: Arc<BlockSnapshot>,
        registered_probes: Arc<HashMap<String, Arc<RegisteredProbeEntry>>>,
        revm_core: Arc<RevmCoreInner>,
        unified_table: Arc<UnifiedEnumTable>,
        chain_id: u64,
        target_env: WireTargetEnv,
        owner_address: Address,
        suspected_edge_ids: BTreeSet<String>,
        base_r2_overrides: Vec<WireMdbxAccountOverride>,
        required_code_bundle_ids: Vec<WireBundleId>,
        default_recorder_code_bundle_id: Option<WireBundleId>,
        harness_addresses: Vec<Address>,
        drift_threshold_bps: u64,
        on_missing_probes: Option<MissingProbesCallback>,
    ) {
        if suspected_edge_ids.is_empty() {
            return;
        }
        if self.current_epoch() != expected_epoch {
            self.healer.record_stale_counter();
            return;
        }
        let Some(in_flight_guard) = self.try_acquire_detached_slot(
            expected_epoch,
            DEFAULT_MAX_DETACHED_SELF_HEAL_IN_FLIGHT_PER_EPOCH,
        ) else {
            return;
        };
        let coordinator = self.clone();
        let _ = shared_self_heal_coord_tx().send(Box::new(move || {
            let _in_flight_guard = in_flight_guard;
            if coordinator.current_epoch() != expected_epoch {
                coordinator.healer.record_stale_counter();
                return;
            }
            let input = DetachedSelfHealVerifyInput {
                chain_id,
                parent_hash: snapshot.block_hash,
                target_env,
                owner_address,
                expected_self_heal_epoch: expected_epoch,
                suspected_edge_ids: &suspected_edge_ids,
                single_leg_probes: registered_probes.as_ref(),
                base_quotes: unified_table.base_quotes(),
                base_r2_overrides: &base_r2_overrides,
                required_code_bundle_ids: &required_code_bundle_ids,
                default_recorder_code_bundle_id,
                harness_addresses: &harness_addresses,
                drift_threshold_bps: drift_threshold_bps.max(1),
            };
            match coordinator.verify_suspected_edges_detached_for_unified_table(
                revm_core.as_ref(),
                &input,
                unified_table.as_ref(),
            ) {
                Ok(report) => {
                    if !report.missing_probe_edge_ids.is_empty()
                        && coordinator.current_epoch() == expected_epoch
                    {
                        if let Some(cb) = on_missing_probes {
                            cb(snapshot, report.missing_probe_edge_ids);
                        }
                    }
                }
                Err(err) => {
                    if coordinator.current_epoch() != expected_epoch
                        || err.starts_with("stale_tip:")
                    {
                        return;
                    }
                    if err.starts_with("revm_infra_error:") || is_revm_infra_reason(&err) {
                        coordinator.record_detached_infra_error(expected_epoch, err);
                    }
                }
            }
        }));
    }

    /// Non-blocking detached closure bound restoration launcher (`C12.2C`): dispatches
    /// `refresh_unified_enum_table_bounds` onto `mev-heal-coord` (NEVER a `mev-bulk-*` worker,
    /// ZERO Rayon and ZERO nested `FlatComputePool` submission!).
    pub fn spawn_refresh_unified_enum_table_bounds_detached(
        &self,
        unified_table: Arc<UnifiedEnumTable>,
        expected_epoch: u64,
    ) {
        if self.current_epoch() != expected_epoch {
            self.healer.record_stale_counter();
            return;
        }
        let coordinator = self.clone();
        let _ = shared_self_heal_coord_tx().send(Box::new(move || {
            if coordinator.current_epoch() != expected_epoch {
                coordinator.healer.record_stale_counter();
                return;
            }
            let _ = coordinator.refresh_unified_enum_table_bounds(&unified_table, expected_epoch);
        }));
    }

    /// `P0-06` unified variant: runs detached single-leg verification strictly on `BULK_POOL` and,
    /// when any edge is disabled or downgraded, directly refreshes the SINGLE authoritative
    /// [`UnifiedEnumTable`] via `UnifiedEnumTable::refresh_upper_bounds_on_bulk_pool`!
    pub fn verify_suspected_edges_detached_for_unified_table<P: Borrow<RegisteredProbeEntry>>(
        &self,
        revm_core: &RevmCoreInner,
        input: &DetachedSelfHealVerifyInput<'_, P>,
        unified_table: &UnifiedEnumTable,
    ) -> Result<DetachedSelfHealReport, String> {
        self.verify_suspected_edges_detached_inner(
            revm_core,
            input,
            Some(unified_table),
            None,
            None,
        )
    }

    fn verify_suspected_edges_detached_inner<P: Borrow<RegisteredProbeEntry>>(
        &self,
        revm_core: &RevmCoreInner,
        input: &DetachedSelfHealVerifyInput<'_, P>,
        unified_table: Option<&UnifiedEnumTable>,
        joint_session: Option<&JointDfsSessionHandle>,
        edge_slot_map: Option<&HashMap<String, u32>>,
    ) -> Result<DetachedSelfHealReport, String> {
        let sh_epoch = input.expected_self_heal_epoch;
        if self.current_epoch() != sh_epoch {
            self.healer.record_stale_counter();
            return Ok(DetachedSelfHealReport {
                scheduled_edge_ids: Vec::new(),
                missing_probe_edge_ids: Vec::new(),
                disabled_edge_ids: BTreeSet::new(),
                passive_refreshed_quotes: HashMap::new(),
                force_refresh_snapshot: self.force_refresh_snapshot(),
                needs_closure_bound_refresh: false,
                closure_bounds_refreshed: false,
            });
        }
        let drift_bps = input.drift_threshold_bps.max(1);
        let mut to_probe: Vec<(String, &RegisteredProbeEntry)> = Vec::new();
        let mut missing_probe_edge_ids = Vec::new();

        for eid in input.suspected_edge_ids {
            let Some(reg_entry) = input.single_leg_probes.get(eid) else {
                self.healer.record_missing_probe_edge(eid, sh_epoch);
                missing_probe_edge_ids.push(eid.clone());
                continue;
            };
            if self.healer.claim_probe_slot(eid, sh_epoch) {
                to_probe.push((eid.clone(), reg_entry.borrow()));
            }
        }

        let scheduled_edge_ids: Vec<String> = to_probe.iter().map(|(e, _)| e.clone()).collect();
        // RAII guard releasing all claimed `in_flight_edges` on any early error, cancellation,
        // timeout, or panic so the block NEVER permanently burns its probe slot (`C12.0`).
        struct InFlightEdgesReleaseGuard<'a> {
            healer: &'a SingleLegSelfHealer,
            epoch: u64,
            edges: Vec<String>,
        }
        impl Drop for InFlightEdgesReleaseGuard<'_> {
            fn drop(&mut self) {
                if !self.edges.is_empty() {
                    self.healer.release_in_flight_edges(&self.edges, self.epoch);
                }
            }
        }
        let _in_flight_release_guard = InFlightEdgesReleaseGuard {
            healer: self.healer.as_ref(),
            epoch: sh_epoch,
            edges: scheduled_edge_ids.clone(),
        };

        let mut needs_closure_refresh = false;

        if !to_probe.is_empty() {
            let req = WireMdbxDirtyEdgeReq {
                chain_id: input.chain_id,
                parent_hash: input.parent_hash,
                target_env: input.target_env.clone(),
                blob_base_fee: None,
                required_code_bundle_ids: input.required_code_bundle_ids.to_vec(),
                shared_state_overrides: input.base_r2_overrides.to_vec(),
                default_recorder_code_bundle_id: input.default_recorder_code_bundle_id.clone(),
                harness_addresses: input.harness_addresses.to_vec(),
                edges: to_probe
                    .iter()
                    .map(|(eid, reg)| {
                        reg.to_dirty_wire(
                            eid,
                            input.owner_address,
                            input.target_env.base_fee_per_gas,
                        )
                    })
                    .collect(),
                max_threads: Some(resolved_machine_compute_budget().bulk_threads),
                deadline_ms_from_now: Some(500),
                skip_witness: true,
                touched_accounts_aware: false,
            };

            // P0-02 / R-29 / C12.2C: Execute detached self-heal MDBX/REVM calls flatly via
            // `RevmCoreInner::run_single_leg_reprobe_bulk` (which dispatches onto
            // `FlatComputePool::Bulk` (`mev-bulk-*`, `BackgroundBulk` / `BulkMaintenance`,
            // `BulkYieldPolicy`, `MdbxThreadPolicy::StrictPoolOnly`) with ZERO outer Rayon
            // `.install()` and ZERO nested pool submission!).
            let resp = with_flat_exec_hint(FlatExecHint::bulk(), || {
                revm_core.run_single_leg_reprobe_bulk(&req)
            })
            .map_err(|e| {
                if e.contains("stale_tip") {
                    self.healer.record_stale_counter();
                    format!("stale_tip:self_heal:{e}")
                } else {
                    self.healer.record_infra_err_counter();
                    format!("revm_infra_error:self_heal:{e}")
                }
            })?;

            if resp.stale_tip {
                self.healer.record_stale_counter();
                let detail = resp
                    .fallback_reason
                    .as_deref()
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or("stale_tip");
                return Err(format!("stale_tip:self_heal:{detail}"));
            }
            if resp.cancelled {
                self.healer.record_stale_counter();
                return Ok(DetachedSelfHealReport {
                    scheduled_edge_ids,
                    missing_probe_edge_ids,
                    disabled_edge_ids: self.current_disabled_edges(sh_epoch),
                    passive_refreshed_quotes: self.current_passive_refreshed_quotes(sh_epoch),
                    force_refresh_snapshot: self.force_refresh_snapshot(),
                    needs_closure_bound_refresh: false,
                    closure_bounds_refreshed: false,
                });
            }
            if !resp.ok {
                self.healer.record_infra_err_counter();
                let detail = resp
                    .fallback_reason
                    .as_deref()
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or("self_heal_reprobe_not_ok");
                return Err(format!("revm_infra_error:self_heal:{detail}"));
            }

            for ((eid, reg), det) in to_probe.iter().zip(resp.results.iter()) {
                let wire = &det.wire;
                let outcome = if !wire.ok {
                    let err_msg = wire
                        .error
                        .clone()
                        .unwrap_or_else(|| "probe_not_ok".into());
                    if is_revm_infra_reason(&err_msg) {
                        self.healer.record_infra_err_counter();
                        return Err(format!("revm_infra_error:self_heal:{eid}:{err_msg}"));
                    }
                    SingleLegProbeOutcome::InconclusiveOrHealthy { reason: err_msg }
                } else {
                    match dispatch_probe_return(
                        &reg.validated,
                        wire.status_ok,
                        wire.return_data.as_ref(),
                        &[],
                        wire.gas_used,
                    ) {
                        Ok(decoded) => {
                            let (cls, refresh) = classify_single_leg_probe_outcome(
                                reg,
                                input.base_quotes.get(eid).copied(),
                                drift_bps,
                                &decoded,
                            );
                            if refresh {
                                needs_closure_refresh = true;
                            }
                            cls
                        }
                        Err(_) => SingleLegProbeOutcome::InconclusiveOrHealthy {
                            reason: "inconclusive_or_unattributed".into(),
                        },
                    }
                };
                self.healer.apply_probe_outcome(eid, sh_epoch, outcome);
            }
        }

        let mut closure_bounds_refreshed = false;
        if needs_closure_refresh {
            if let Some(table) = unified_table {
                let res = self.refresh_unified_enum_table_bounds(table, sh_epoch);
                closure_bounds_refreshed = res.refreshed;
            } else if let (Some(session), Some(slot_map)) = (joint_session, edge_slot_map) {
                let res = self.refresh_frozen_closure_bounds(
                    session,
                    slot_map,
                    input.base_quotes,
                    sh_epoch,
                );
                closure_bounds_refreshed = res.refreshed;
            }
        }

        Ok(DetachedSelfHealReport {
            scheduled_edge_ids,
            missing_probe_edge_ids,
            disabled_edge_ids: self.current_disabled_edges(sh_epoch),
            passive_refreshed_quotes: self.current_passive_refreshed_quotes(sh_epoch),
            force_refresh_snapshot: self.force_refresh_snapshot(),
            needs_closure_bound_refresh: needs_closure_refresh,
            closure_bounds_refreshed,
        })
    }

    /// `P0-06` + `R-03` + `R-22` + `C12.0`: Atomically snapshots `(block_epoch, self_heal_rev,
    /// disabled, downgraded)` and refreshes the SINGLE authoritative [`UnifiedEnumTable`] directly
    /// on `BULK_POOL` (yielding briefly while `HOT_IN_FLIGHT > 0`, read-lock only on the underlying
    /// session, ZERO hot-thread write-lock stall!) via
    /// `UnifiedEnumTable::refresh_upper_bounds_on_bulk_pool_snapshot`, supporting empty-set base
    /// closure restoration when the last disabled edge is removed!
    pub fn refresh_unified_enum_table_bounds(
        &self,
        table: &UnifiedEnumTable,
        expected_epoch: u64,
    ) -> ClosureBoundRefreshOutcome {
        let Some(snap) = self.healer.snapshot_for_epoch(expected_epoch) else {
            self.healer.record_stale_counter();
            return ClosureBoundRefreshOutcome::default();
        };
        let mut downgraded: HashMap<String, (U256, U256)> = HashMap::new();
        for (eid, (ai, ao)) in &snap.refreshed_quotes {
            if let Some((oi, oo)) = table.base_quote(eid) {
                if U512::from(*ao) * U512::from(oi) < U512::from(oo) * U512::from(*ai) {
                    downgraded.insert(eid.clone(), (*ai, *ao));
                }
            }
        }

        let disabled_slot_count = snap
            .disabled_edge_ids
            .iter()
            .filter(|eid| table.edge_slot(eid).is_some())
            .count();
        let downgraded_slot_count = downgraded
            .keys()
            .filter(|eid| table.edge_slot(eid).is_some())
            .count();

        // C12.2C: Scope `FlatExecHint::bulk()` (`BackgroundBulk` / `BulkMaintenance`) and invoke
        // `refresh_upper_bounds_on_bulk_pool_snapshot` directly from the coordinator thread
        // (`mev-heal-coord` / caller) with ZERO outer `shared_bulk_pool().install(...)` and ZERO
        // nested `FlatComputePool` submission! Replaces effective closure state from the
        // authoritative versioned snapshot (even when empty, restoring the base closure when the
        // last disabled edge is removed — `C12.0`!).
        let refreshed = if self.current_epoch() != expected_epoch {
            self.healer.record_stale_counter();
            false
        } else {
            with_flat_exec_hint(FlatExecHint::bulk(), || {
                table.refresh_upper_bounds_on_bulk_pool_snapshot(
                    snap.block_epoch,
                    snap.self_heal_rev,
                    &snap.disabled_edge_ids,
                    &downgraded,
                )
            })
        };
        if refreshed {
            self.healer.record_closure_refreshed_counter();
        }

        ClosureBoundRefreshOutcome {
            disabled_slot_count,
            downgraded_slot_count,
            refreshed,
        }
    }

    /// Legacy R-22 session-level bound-refresh hook retained for direct `JointDfsSessionHandle`
    /// callers; updated in `C12.0` to use atomic versioned snapshot replacement (supporting
    /// empty-set base restoration and rejecting stale `(block_epoch, self_heal_rev)`!).
    pub fn refresh_frozen_closure_bounds(
        &self,
        session: &JointDfsSessionHandle,
        edge_slot_map: &HashMap<String, u32>,
        base_quotes: &HashMap<String, (U256, U256)>,
        expected_epoch: u64,
    ) -> ClosureBoundRefreshOutcome {
        let Some(snap) = self.healer.snapshot_for_epoch(expected_epoch) else {
            self.healer.record_stale_counter();
            return ClosureBoundRefreshOutcome::default();
        };
        let mut disabled_slots = HashSet::new();
        let mut patched_quotes = HashMap::new();

        for eid in &snap.disabled_edge_ids {
            if let Some(&sl) = edge_slot_map.get(eid) {
                disabled_slots.insert(sl);
            }
        }
        for (eid, (ai, ao)) in &snap.refreshed_quotes {
            if let (Some(&sl), Some((oi, oo))) =
                (edge_slot_map.get(eid), base_quotes.get(eid).copied())
            {
                if U512::from(*ao) * U512::from(oi) < U512::from(oo) * U512::from(*ai) {
                    patched_quotes.insert(sl, (u256_to_biguint(*ao), u256_to_biguint(*ai)));
                }
            }
        }

        let disabled_slot_count = disabled_slots.len();
        let downgraded_slot_count = patched_quotes.len();

        // Strict R-22 read-lock only: NEVER acquires `session.write()`!
        let guard = read_unpoisoned(session);
        let refreshed = guard.refresh_frozen_closure_with_self_heal_snapshot(
            snap.block_epoch,
            snap.self_heal_rev,
            &disabled_slots,
            &patched_quotes,
        );
        if refreshed {
            self.healer.record_closure_refreshed_counter();
        }
        ClosureBoundRefreshOutcome {
            disabled_slot_count,
            downgraded_slot_count,
            refreshed,
        }
    }

    /// Advances cross-block self-heal state on atomic block commit:
    /// - Detects silent drift (`>= drift_threshold_bps` on edges untouched in `block_touched_state_keys`);
    /// - Preserves cross-block bounded `force_refresh_keys` (cap `2,048`) and evicts clean edges;
    /// - Clears intra-block temporary disabled/refreshed/probed state (unless `is_authority_refresh`);
    /// - Advances monotonic `self_heal_epoch`.
    pub fn on_commit_block(
        &self,
        new_head_number: u64,
        new_head_hash: B256,
        refreshed_quotes: &[RefreshedBaseQuoteEntry],
        block_touched_state_keys: &[String],
        is_authority_refresh: bool,
        incremental_quotes: bool,
    ) -> (PriorBlockSelfHealSummary, u64) {
        let _ = self.drift_threshold_bps;
        self.healer.on_commit_block(
            new_head_number,
            new_head_hash,
            refreshed_quotes,
            block_touched_state_keys,
            is_authority_refresh,
            incremental_quotes,
        )
    }
}

#[inline]
fn within_principal_tolerance(probe_in: U256, base_in: U256) -> bool {
    if probe_in.is_zero() || base_in.is_zero() {
        return false;
    }
    if probe_in == base_in {
        return true;
    }
    let diff = if probe_in >= base_in {
        probe_in - base_in
    } else {
        base_in - probe_in
    };
    U512::from(diff) * U512::from(100u64)
        <= U512::from(base_in) * U512::from(DEFAULT_SELF_HEAL_PRINCIPAL_TOLERANCE_PCT)
}

/// Pure single-leg probe outcome classifier (`C12.0`, hardened in `C14.3` / `R2-P0-2`):
/// - Enforces the **principal-tolerance guard**: compares live unit exchange rate against frozen
///   L0 `base_quote` whenever `|amount_in - oi| <= 20% * oi` (`DEFAULT_SELF_HEAL_PRINCIPAL_TOLERANCE_PCT`),
///   covering non-WETH `StartupPrefixBatchProbe` live prefix drift while keeping `> 20%` size jumps
///   classified as `InconclusiveOrHealthy { reason: "principal_mismatch:..." }` (so AMM slippage at
///   materially different probe sizes is NEVER mistaken for drift).
///   * When `amount_in != oi` (within `<= 20%`), ONLY adverse unit-rate drift (`downgraded && dev >= drift_threshold`)
///     emits `LiveDrifted` with `needs_closure_refresh = true`, preventing smaller prefix probes from
///     inflating base quotes.
/// - Enforces the **prefix-interference guard**: when a probe used a funding prefix
///   (`legs_len > 1 || funding_context > 0`) and reverted without cleanly isolating a target-leg
///   pool revert free of prefix/funding interference, returns `InconclusiveOrHealthy` rather than
///   falsely disabling the edge!
///
/// Returns `(outcome, needs_closure_refresh)`.
pub fn classify_single_leg_probe_outcome(
    reg: &RegisteredProbeEntry,
    base_quote: Option<(U256, U256)>,
    drift_bps: u64,
    decoded: &BatchProbeOutcome,
) -> (SingleLegProbeOutcome, bool) {
    let drift_threshold = drift_bps.max(1);
    match decoded {
        BatchProbeOutcome::Quoted {
            amount_in,
            amount_out,
            ..
        } => match base_quote {
            Some((oi, oo)) => {
                if oi.is_zero() || oo.is_zero() || !within_principal_tolerance(*amount_in, oi) {
                    (
                        SingleLegProbeOutcome::InconclusiveOrHealthy {
                            reason: format!(
                                "principal_mismatch:probe_in={amount_in},base_in={oi}"
                            ),
                        },
                        false,
                    )
                } else if amount_out.is_zero() {
                    (
                        SingleLegProbeOutcome::InconclusiveOrHealthy {
                            reason: "zero_out".into(),
                        },
                        false,
                    )
                } else {
                    let dev = compute_quote_deviation_bps(oi, oo, *amount_in, *amount_out);
                    let downgraded = U512::from(*amount_out) * U512::from(oi)
                        < U512::from(oo) * U512::from(*amount_in);
                    let same_principal = *amount_in == oi;
                    if dev >= drift_threshold && (downgraded || same_principal) {
                        (
                            SingleLegProbeOutcome::LiveDrifted {
                                amount_in: *amount_in,
                                amount_out: *amount_out,
                                deviation_bps: dev,
                            },
                            downgraded,
                        )
                    } else {
                        (
                            SingleLegProbeOutcome::InconclusiveOrHealthy {
                                reason: format!("live_matching:{dev}bps"),
                            },
                            false,
                        )
                    }
                }
            }
            None => (
                SingleLegProbeOutcome::InconclusiveOrHealthy {
                    reason: "principal_mismatch:missing_base_quote".into(),
                },
                false,
            ),
        },
        BatchProbeOutcome::InnerRevert {
            is_target_leg_revert,
            near_gas_cap,
            decoded_failure,
            revert_data,
            ..
        } => {
            let has_funding_prefix =
                reg.validated.legs_len > 1 || reg.validated.funding_context > 0;
            if *is_target_leg_revert && !*near_gas_cap {
                if has_funding_prefix {
                    let target_hop = reg.validated.legs_len.saturating_sub(1);
                    let cleanly_isolated = decoded_failure.as_ref().is_some_and(|f| {
                        f.hop >= 0
                            && (f.hop as usize) == target_hop
                            && f.call_target == reg.pool_address
                            && !is_prefix_interference_revert_bytes(&f.reason)
                    });
                    if cleanly_isolated {
                        (
                            SingleLegProbeOutcome::ConfirmedSelfRevert {
                                reason: summarize_revert_bytes(revert_data),
                            },
                            true,
                        )
                    } else {
                        (
                            SingleLegProbeOutcome::InconclusiveOrHealthy {
                                reason: "prefix_interference_inconclusive".into(),
                            },
                            false,
                        )
                    }
                } else {
                    (
                        SingleLegProbeOutcome::ConfirmedSelfRevert {
                            reason: summarize_revert_bytes(revert_data),
                        },
                        true,
                    )
                }
            } else {
                (
                    SingleLegProbeOutcome::InconclusiveOrHealthy {
                        reason: if has_funding_prefix {
                            "prefix_or_unattributed_revert".into()
                        } else {
                            "inconclusive_or_unattributed".into()
                        },
                    },
                    false,
                )
            }
        }
        BatchProbeOutcome::ZeroOut { .. } => (
            SingleLegProbeOutcome::InconclusiveOrHealthy {
                reason: "zero_out".into(),
            },
            false,
        ),
    }
}

fn is_prefix_interference_revert_bytes(raw: &[u8]) -> bool {
    if raw.is_empty() {
        return true;
    }
    match decode_solidity_revert_bytes(raw) {
        Some(SolidityRevertDecoded::Error(msg)) => {
            let l = msg.to_ascii_lowercase();
            l == "stf"
                || l.contains("insufficient_input")
                || l.contains("insufficient input")
                || l.contains("insufficient balance")
                || l.contains("transfer amount exceeds balance")
                || l.contains("transfer_from_failed")
                || l.contains("transfer failed")
                || l.contains("allowance")
        }
        _ => false,
    }
}

fn summarize_revert_bytes(raw: &[u8]) -> String {
    match decode_solidity_revert_bytes(raw) {
        Some(SolidityRevertDecoded::Error(msg)) => format!("Error({msg})"),
        Some(SolidityRevertDecoded::Panic(code)) => format!("Panic({code:#x})"),
        None if raw.len() >= 4 => {
            format!(
                "revert_0x{:02x}{:02x}{:02x}{:02x}",
                raw[0], raw[1], raw[2], raw[3]
            )
        }
        None => "revert".into(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn p0_02_self_healer_classifies_mdbx_and_infra_errors_strictly() {
        assert!(is_revm_infra_reason("MdbxThreadPolicy::StrictPoolOnly"));
        assert!(is_revm_infra_reason("mdbx_read_txn_error: failed"));
        assert!(is_revm_infra_reason("infra_error: state_db unavailable"));
        assert!(!is_revm_infra_reason("revert: insufficient liquidity"));
        assert!(!is_revm_infra_reason("stale_tip: head moved"));
    }

    #[test]
    fn c12_0_self_heal_amount_mismatch_inconclusive() {
        use alloy_primitives::address;
        use mev_contracts::{ProbeProtocol, PropAmmR2ProbeSpec};
        use mev_revm::exec_facts::DecodedHopFailure;

        let pool = address!("4444444444444444444444444444444444444444");
        let weth = address!("c02aaa39b223fe8d0a0e5c4f27ead9083c756cc2");
        let usdc = address!("a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48");
        let owner = address!("b8578b6de173c8554ff0390db5a7effa567dda3c");

        let single_spec = PropAmmR2ProbeSpec {
            edge_id: "edge:slippage".into(),
            protocol: ProbeProtocol::StartupPrefixBatchProbe,
            from: format!("{owner:#x}"),
            to: format!("{owner:#x}"),
            data_hex: "0xba7c00001234".into(),
            gas_limit: 500_000,
            amount_in_raw: "2000".into(),
            pool_address: format!("{pool:#x}"),
            instance_key: format!("v2:{pool:#x}"),
            token_in: format!("{weth:#x}"),
            token_out: format!("{usdc:#x}"),
            recorder_address: None,
            diagnostic_key_hex: None,
            diagnostic_flow_hashes: Vec::new(),
            is_standby: false,
            slot_index: Some(0),
            conflict_resources: Vec::new(),
        };
        let single_reg = RegisteredProbeEntry::from_spec(&single_spec).expect("valid single reg");

        // 1. Same-principal guard: probe returned valid quote with `amount_in = 2000 != oi = 1000`
        //    -> MUST classify as `InconclusiveOrHealthy { reason: "principal_mismatch:..." }` and
        //    NEVER overwrite base quote or trigger closure refresh!
        let base_quote = Some((U256::from(1_000u64), U256::from(1_200u64)));
        let mismatched_decoded = BatchProbeOutcome::Quoted {
            amount_in: U256::from(2_000u64),
            amount_out: U256::from(1_800u64), // lower effective price due to AMM slippage at 2x size!
            gas_used: 80_000,
            receipts: Vec::new(),
        };
        let (outcome_mismatch, needs_refresh) =
            classify_single_leg_probe_outcome(&single_reg, base_quote, 10, &mismatched_decoded);
        assert!(!needs_refresh);
        assert!(
            matches!(
                &outcome_mismatch,
                SingleLegProbeOutcome::InconclusiveOrHealthy { reason }
                    if reason.starts_with("principal_mismatch")
            ),
            "mismatched principal must record InconclusiveOrHealthy(principal_mismatch), got {outcome_mismatch:?}"
        );

        let healer = SingleLegSelfHealer::with_defaults();
        let (_, ep) = healer.on_commit_block(200, B256::repeat_byte(0xc1), &[], &[], false, false);
        let rev_before = healer.current_rev();
        assert!(healer.claim_probe_slot("edge:slippage", ep));
        healer.apply_probe_outcome("edge:slippage", ep, outcome_mismatch);
        assert!(
            healer.current_block_refreshed_quotes_for_epoch(ep).is_empty(),
            "principal mismatch MUST NEVER overwrite base quote"
        );
        assert!(healer.current_block_disabled_edges_for_epoch(ep).is_empty());
        assert_eq!(healer.current_rev(), rev_before);
        assert_eq!(healer.outcome_counters().amount_mismatch, 1);
        assert_eq!(healer.outcome_counters().drifted, 0);

        // 2. Prefix-interference guard: multi-hop funding prefix (`legs_len == 2, funding_context == 1`)
        //    reverting with empty/STF/non-pool target MUST record `InconclusiveOrHealthy`, NEVER disable!
        let prefixed_spec = PropAmmR2ProbeSpec {
            diagnostic_flow_hashes: vec![
                format!("{:#x}", B256::repeat_byte(0x01)),
                format!("{:#x}", B256::repeat_byte(0x02)),
                format!("{:#x}", B256::repeat_byte(0x03)),
            ],
            ..single_spec.clone()
        };
        let prefixed_reg =
            RegisteredProbeEntry::from_spec(&prefixed_spec).expect("valid prefixed reg");
        assert_eq!(prefixed_reg.validated.legs_len, 2);
        let prefix_interfered_revert = BatchProbeOutcome::InnerRevert {
            gas_used: 120_000,
            revert_data: Vec::new(),
            decoded_failure: Some(DecodedHopFailure {
                hop: 1,
                call_target: pool,
                reason: Vec::new(), // empty revert reason on prefixed probe cannot rule out prefix underfunding!
            }),
            near_gas_cap: false,
            is_target_leg_revert: true,
        };
        let (prefix_outcome, prefix_refresh) = classify_single_leg_probe_outcome(
            &prefixed_reg,
            base_quote,
            10,
            &prefix_interfered_revert,
        );
        assert!(!prefix_refresh);
        assert!(
            matches!(prefix_outcome, SingleLegProbeOutcome::InconclusiveOrHealthy { .. }),
            "prefixed revert without clean pool isolation must be InconclusiveOrHealthy, got {prefix_outcome:?}"
        );

        // 3. `in_flight_edges` vs `probed_this_block`: infra error releases `in_flight_edges`
        //    WITHOUT permanently burning `probed_this_block`!
        assert!(healer.claim_probe_slot("edge:infra", ep));
        assert!(healer.is_edge_in_flight("edge:infra", ep));
        assert!(!healer.is_edge_probed("edge:infra", ep));

        // Duplicate concurrent claim while in-flight is rejected and counted as `in_flight`.
        assert!(!healer.claim_probe_slot("edge:infra", ep));
        assert_eq!(healer.outcome_counters().in_flight, 1);

        // Infra failure releases `in_flight_edges` without inserting into `probed_this_block`.
        healer.apply_probe_outcome(
            "edge:infra",
            ep,
            SingleLegProbeOutcome::InconclusiveOrHealthy {
                reason: "revm_infra_error:mdbx_read_txn_error".into(),
            },
        );
        assert!(!healer.is_edge_in_flight("edge:infra", ep));
        assert!(
            !healer.is_edge_probed("edge:infra", ep),
            "infra error MUST NOT burn probed_this_block slot"
        );
        assert_eq!(healer.outcome_counters().infra_err, 1);

        // Same block can re-claim and complete with a definitive business outcome (`Healthy`)!
        assert!(
            healer.claim_probe_slot("edge:infra", ep),
            "released edge must be re-claimable after infra error"
        );
        healer.apply_probe_outcome(
            "edge:infra",
            ep,
            SingleLegProbeOutcome::InconclusiveOrHealthy {
                reason: "live_matching:0bps".into(),
            },
        );
        assert!(!healer.is_edge_in_flight("edge:infra", ep));
        assert!(
            healer.is_edge_probed("edge:infra", ep),
            "definitive Healthy outcome must record probed_this_block"
        );
        assert!(!healer.claim_probe_slot("edge:infra", ep));
        assert_eq!(healer.outcome_counters().healthy, 1);

        let summary = healer.outcome_counters().format_summary();
        for key in [
            "triggered=",
            "missing_probe=",
            "skipped_proven=",
            "in_flight=",
            "infra_err=",
            "stale=",
            "healthy=",
            "amount_mismatch=",
            "drifted=",
            "confirmed_revert=",
            "closure_refreshed=",
        ] {
            assert!(summary.contains(key), "summary missing {key}: {summary}");
        }
    }

    /// `C12.2C` mandatory regression test:
    /// 1. Constructs isolated **`HOT=1, BULK=1`** `FlatComputePool`s sharing a single
    ///    [`mev_revm::HotActivityTracker`] + `RevmCoreInner::with_custom_flat_pools(strict_db, hot1, bulk1)`.
    /// 2. Launches detached self-heal (`spawn_verify_suspected_edges_detached_for_unified_table`)
    ///    concurrently with flat cutover L0 probe chunk execution (`execute_flat_probe_chunks_on_pool`)
    ///    while `hot1` is actively running — proving:
    ///    - Self-heal dispatches via `mev-heal-coord` -> `bulk1` (`mev-bulk-0`, `StrictPoolOnly`!)
    ///      with ZERO deadlock and ZERO `NestedSubmissionForbidden` (`nested_reject_count == 0`);
    ///    - Cutover executes on `hot1` (`mev-hot-0`) and falls back cleanly to `bulk1` (`mev-bulk-0`)
    ///      with deterministic order and `nested_reject_count == 0`;
    ///    - `C12.0` frozen `(block_epoch, rev)` CAS & empty-set closure restoration via
    ///      `spawn_refresh_unified_enum_table_bounds_detached` complete cleanly with ZERO deadlock!
    /// 3. Source-level guard: ZERO production `shared_hot_pool()`, `shared_bulk_pool()`, or
    ///    `par_iter` in ALL 5 `C12.2C` cutover/heal allowlisted files!
    #[test]
    fn c12_2c_cutover_and_self_heal_run_flat_zero_rayon_and_hot1_bulk1_no_deadlock() {
        use alloy_primitives::address;
        use mev_contracts::{
            ComputePoolKind, ComputePriorityTier, EdgeQuoteEntry, ProbeProtocol,
            PropAmmR2ProbeSpec, QuoteOverlay, ShardedQuoteMap, StaticEdgeRecord, StaticTopology,
            TokenMarkRate,
        };
        use mev_revm::state_db::{
            decode_compact_bytecode, encode_compact_bytecode, RethAccount, StateDb, StateDbConfig,
        };
        use mev_revm::{BulkYieldPolicy, FlatComputePool, HotActivityTracker};
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::time::{Duration, Instant};

        use crate::pricing::coordinator::{
            EdgeProbeRequest, EdgeProbeResult, FlatL0BatchExecutor, L0PricingEngine,
        };

        let _hot_test_guard = crate::HOT_POOL_TEST_LOCK.blocking_lock();

        let tracker = HotActivityTracker::new();
        let bulk_policy = BulkYieldPolicy {
            max_yield_slice_ms: 1,
            min_progress_interval_ms: 5,
        };
        let hot1 = FlatComputePool::new_custom_with_bulk_policy(
            "mev-hot-",
            ComputePoolKind::Hot,
            1,
            Arc::clone(&tracker),
            bulk_policy,
        );
        let bulk1 = FlatComputePool::new_custom_with_bulk_policy(
            "mev-bulk-",
            ComputePoolKind::Bulk,
            1,
            Arc::clone(&tracker),
            bulk_policy,
        );

        let bh = B256::repeat_byte(0xc2);
        let weth = address!("c02aaa39b223fe8d0a0e5c4f27ead9083c756cc2");
        let usdc = address!("a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48");
        let pool_a = address!("1111111111111111111111111111111111111111");
        let pool_b = address!("2222222222222222222222222222222222222222");
        let owner = address!("b8578b6de173c8554ff0390db5a7effa567dda3c");

        // Seed `StrictPoolOnly` memory `StateDb` bound to `HOT=1, BULK=1` pools!
        let stop_bc = decode_compact_bytecode(&encode_compact_bytecode(&[0x00u8])).expect("bc");
        let stop_ch = stop_bc.hash_slow();
        let strict_db = Arc::new(StateDb::new_memory_only(StateDbConfig::production_strict()));
        strict_db.seed_verified_block_state(
            26_740_000,
            bh,
            [
                (
                    owner,
                    Some(
                        RethAccount {
                            nonce: 1,
                            balance: U256::from(10_000_000_000_000_000_000u128),
                            code_hash: stop_ch,
                        }
                        .to_account_info(),
                    ),
                ),
                (
                    pool_a,
                    Some(
                        RethAccount {
                            nonce: 1,
                            balance: U256::ZERO,
                            code_hash: stop_ch,
                        }
                        .to_account_info(),
                    ),
                ),
            ],
            Vec::new(),
            [(stop_ch, stop_bc)],
            &[],
        );
        let revm_core = Arc::new(
            RevmCoreInner::with_custom_flat_pools(
                Arc::clone(&strict_db),
                Arc::clone(&hot1),
                Arc::clone(&bulk1),
            )
            .expect("RevmCoreInner with HOT=1, BULK=1"),
        );

        let one_eth = U256::from(1_000_000_000_000_000_000u128);
        let topo = StaticTopology::build(
            1,
            "c12-2c-hot1-bulk1-fp",
            bh,
            vec![
                StaticEdgeRecord {
                    edge_id: "edge:a".into(),
                    pool_address: pool_a,
                    instance_key: format!("v2:{pool_a:#x}"),
                    token_in: weth,
                    token_out: usdc,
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
                    edge_id: "edge:b".into(),
                    pool_address: pool_b,
                    instance_key: format!("v2:{pool_b:#x}"),
                    token_in: usdc,
                    token_out: weth,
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
        let mut quotes = ShardedQuoteMap::new();
        quotes.insert(
            "edge:a".into(),
            EdgeQuoteEntry {
                amount_in_raw: one_eth,
                amount_out_raw: U256::from(2_000_000_000u64),
            },
        );
        quotes.insert(
            "edge:b".into(),
            EdgeQuoteEntry {
                amount_in_raw: U256::from(2_000_000_000u64),
                amount_out_raw: U256::from(1_100_000_000_000_000_000u128),
            },
        );
        let mut ratios = BTreeMap::new();
        ratios.insert(weth, TokenMarkRate::one());
        ratios.insert(
            usdc,
            TokenMarkRate::from_u128(500_000_000_000_000_000, 1_000_000_000).expect("ratio"),
        );
        let snap = Arc::new(BlockSnapshot {
            execution_epoch: 1,
            graph_generation: 1,
            block_number: 26_740_000,
            block_hash: bh,
            parent_hash: B256::ZERO,
            timestamp_sec: 1_798_550_000,
            base_fee_per_gas_wei: 10_000_000_000,
            next_base_fee_wei: 10_000_000_000,
            gas_limit: 36_000_000,
            gas_used: 18_000_000,
            static_topology: topo,
            quote_overlay: Arc::new(QuoteOverlay {
                block_number: 26_740_000,
                block_hash: bh,
                quotes,
                token_to_weth_ratios: ratios,
                ..QuoteOverlay::default()
            }),
        });
        let table =
            Arc::new(UnifiedEnumTable::from_block_snapshot(&snap, weth, true).expect("enum table"));

        let sh_coord = DetachedSelfHealCoordinator::with_defaults();
        let (_, ep) = sh_coord.on_commit_block(26_740_000, bh, &[], &[], false, false);

        let probe_spec = PropAmmR2ProbeSpec {
            edge_id: "edge:a".into(),
            protocol: ProbeProtocol::StartupPrefixBatchProbe,
            from: format!("{owner:#x}"),
            to: format!("{owner:#x}"),
            data_hex: "0xba7c00001234".into(),
            gas_limit: 500_000,
            amount_in_raw: one_eth.to_string(),
            pool_address: format!("{pool_a:#x}"),
            instance_key: format!("v2:{pool_a:#x}"),
            token_in: format!("{weth:#x}"),
            token_out: format!("{usdc:#x}"),
            recorder_address: None,
            diagnostic_key_hex: None,
            diagnostic_flow_hashes: Vec::new(),
            is_standby: false,
            slot_index: Some(0),
            conflict_resources: Vec::new(),
        };
        let reg_entry =
            Arc::new(RegisteredProbeEntry::from_spec(&probe_spec).expect("valid probe entry"));
        let mut reg_map = HashMap::new();
        reg_map.insert("edge:a".to_string(), reg_entry);
        let reg_probes = Arc::new(reg_map);

        let target_env = WireTargetEnv {
            number: 26_740_001,
            timestamp: 1_798_550_012,
            base_fee_per_gas: 10_000_000_000,
            gas_limit: 36_000_000,
            fee_recipient: Address::ZERO,
            prevrandao: Some(B256::repeat_byte(0x01)),
            excess_blob_gas: 0,
        };

        // 1. Hold `hot1` busy while launching detached self-heal onto `mev-heal-coord` -> `bulk1`!
        let release_hot = Arc::new(AtomicBool::new(false));
        let hot_entered = Arc::new(AtomicBool::new(false));
        let rel_h = Arc::clone(&release_hot);
        let ent_h = Arc::clone(&hot_entered);
        let hot1_bg = Arc::clone(&hot1);
        let hot_blocker = std::thread::spawn(move || {
            hot1_bg
                .run_single(
                    mev_revm::FlatJobSpec::new(
                        "c12-2c-hot1-active-window",
                        ComputePriorityTier::HighPriority,
                        mev_contracts::ComputeStage::R2,
                    ),
                    Arc::new(AtomicBool::new(false)),
                    move || {
                        ent_h.store(true, Ordering::Release);
                        let cap = Instant::now() + Duration::from_secs(3);
                        while !rel_h.load(Ordering::Acquire) && Instant::now() < cap {
                            std::thread::sleep(Duration::from_millis(2));
                        }
                        std::thread::current().name().unwrap_or("").to_string()
                    },
                )
                .expect("hot1 active job")
        });
        while !hot_entered.load(Ordering::Acquire) {
            std::thread::yield_now();
        }

        // Dispatch detached self-heal while `hot1` is occupied (`HOT=1, BULK=1`)!
        let dispatch_t0 = Instant::now();
        sh_coord.spawn_verify_suspected_edges_detached_for_unified_table(
            ep,
            Arc::clone(&snap),
            Arc::clone(&reg_probes),
            Arc::clone(&revm_core),
            Arc::clone(&table),
            1,
            target_env,
            owner,
            BTreeSet::from(["edge:a".to_string()]),
            Vec::new(),
            Vec::new(),
            None,
            Vec::new(),
            10,
            None,
        );
        assert!(
            dispatch_t0.elapsed() < Duration::from_millis(50),
            "detached self-heal dispatch via mev-heal-coord MUST return immediately"
        );

        // Self-heal MUST make forward progress & finish on `bulk1` EVEN WHILE `hot1` is occupied
        // (`BulkYieldPolicy` minimum progress guarantee — ZERO deadlock on HOT=1, BULK=1!).
        let wait_deadline = Instant::now() + Duration::from_secs(5);
        while sh_coord.detached_in_flight_for_epoch(ep) > 0 && Instant::now() < wait_deadline {
            std::thread::sleep(Duration::from_millis(5));
        }
        assert_eq!(
            sh_coord.detached_in_flight_for_epoch(ep),
            0,
            "detached self-heal MUST finish cleanly on HOT=1, BULK=1 without deadlock!"
        );
        assert_eq!(
            sh_coord.last_detached_infra_error(),
            None,
            "StrictPoolOnly self-heal reprobe on bulk1 MUST NOT fail with thread-policy/infra error: {:?}",
            sh_coord.last_detached_infra_error()
        );
        assert_eq!(hot1.nested_reject_count(), 0);
        assert_eq!(bulk1.nested_reject_count(), 0);

        release_hot.store(true, Ordering::Release);
        let hot_tname = hot_blocker.join().expect("join hot1 blocker");
        assert!(hot_tname.starts_with("mev-hot-"));

        // 2. Run flat cutover L0 chunks on BOTH `hot1` (`CriticalCutover`) and `bulk1`
        //    (`BackgroundBulk`), verifying exact deterministic order & worker thread prefixes.
        let mk_reqs = || {
            (0..8usize)
                .map(|i| EdgeProbeRequest {
                    edge_id: format!("cutover-e-{i}"),
                    instance_key: format!("pool-{i}"),
                    pool_address: pool_a,
                    token_in: weth,
                    token_out: usdc,
                    amount_in_raw: U256::from((i as u64) + 1),
                    block_number: 26_740_001,
                    block_hash: bh,
                })
                .collect::<Vec<_>>()
        };
        let hot_threads = Arc::new(Mutex::new(Vec::<String>::new()));
        let ht_c = Arc::clone(&hot_threads);
        let hot_exec: FlatL0BatchExecutor = Arc::new(move |chunk: &[EdgeProbeRequest]| {
            let tn = std::thread::current().name().unwrap_or("").to_string();
            ht_c.lock().unwrap().push(tn);
            chunk
                .iter()
                .map(|r| {
                    Ok(EdgeProbeResult {
                        amount_in_raw: r.amount_in_raw,
                        amount_out_raw: Some(r.amount_in_raw * U256::from(2u64)),
                        amount_spent_raw: Some(r.amount_in_raw),
                        evm_revert_observed: false,
                        unsupported: false,
                        disable_for_run: false,
                        gas_used: 0,
                    })
                })
                .collect()
        });
        let hot_out = L0PricingEngine::execute_flat_probe_chunks_on_pool(
            &hot1,
            ComputePriorityTier::CriticalCutover,
            "c12-2c-cutover-hot1",
            mk_reqs(),
            hot_exec,
        );
        assert_eq!(hot_out.len(), 8);
        for (i, (req, res)) in hot_out.iter().enumerate() {
            assert_eq!(req.edge_id, format!("cutover-e-{i}"));
            assert_eq!(
                res.as_ref().unwrap().amount_out_raw,
                Some(U256::from(((i as u64) + 1) * 2))
            );
        }
        assert!(hot_threads
            .lock()
            .unwrap()
            .iter()
            .all(|n| n.starts_with("mev-hot-")));

        let bulk_threads = Arc::new(Mutex::new(Vec::<String>::new()));
        let bt_c = Arc::clone(&bulk_threads);
        let bulk_exec: FlatL0BatchExecutor = Arc::new(move |chunk: &[EdgeProbeRequest]| {
            let tn = std::thread::current().name().unwrap_or("").to_string();
            bt_c.lock().unwrap().push(tn);
            chunk
                .iter()
                .map(|r| {
                    Ok(EdgeProbeResult {
                        amount_in_raw: r.amount_in_raw,
                        amount_out_raw: Some(r.amount_in_raw * U256::from(3u64)),
                        amount_spent_raw: Some(r.amount_in_raw),
                        evm_revert_observed: false,
                        unsupported: false,
                        disable_for_run: false,
                        gas_used: 0,
                    })
                })
                .collect()
        });
        let bulk_out = L0PricingEngine::execute_flat_probe_chunks_on_pool(
            &bulk1,
            ComputePriorityTier::BackgroundBulk,
            "c12-2c-cutover-bulk1",
            mk_reqs(),
            bulk_exec,
        );
        assert_eq!(bulk_out.len(), 8);
        assert!(bulk_threads
            .lock()
            .unwrap()
            .iter()
            .all(|n| n.starts_with("mev-bulk-")));
        assert_eq!(hot1.nested_reject_count(), 0);
        assert_eq!(bulk1.nested_reject_count(), 0);

        // 3. Verify C12.0 frozen `(block_epoch, rev)` CAS & empty-set closure restoration via
        //    detached `mev-heal-coord`!
        let slot_a = table.edge_slot("edge:a").expect("slot_a");
        assert!(sh_coord.record_single_leg_outcome(
            "edge:a",
            ep,
            table.base_quote("edge:a"),
            SingleLegProbeOutcome::ConfirmedSelfRevert {
                reason: "Error(STALE)".into(),
            },
        ));
        let dis_out = sh_coord.refresh_unified_enum_table_bounds(&table, ep);
        assert!(dis_out.refreshed);
        assert!(table.is_self_heal_slot_disabled(slot_a));
        let rev_after_disable = sh_coord.current_rev();
        assert_eq!(
            table.published_self_heal_version(),
            Some((ep, rev_after_disable))
        );

        let removed = sh_coord.mark_proven_positive_returning_removed(["edge:a"], ep);
        assert_eq!(removed, 1);
        let expected_rev = sh_coord.current_rev();
        sh_coord.spawn_refresh_unified_enum_table_bounds_detached(Arc::clone(&table), ep);
        let restore_deadline = Instant::now() + Duration::from_secs(5);
        while table.published_self_heal_version() != Some((ep, expected_rev))
            && Instant::now() < restore_deadline
        {
            std::thread::sleep(Duration::from_millis(5));
        }
        assert_eq!(
            table.published_self_heal_version(),
            Some((ep, expected_rev)),
            "detached closure restoration must publish updated (ep, rev)"
        );
        assert!(
            !table.is_self_heal_slot_disabled(slot_a),
            "empty-set closure restoration must clear disabled edge:a"
        );

        // 4. Source-level guard: ZERO production `shared_hot_pool()`, `shared_bulk_pool()`, or
        //    `par_iter` calls in ALL 5 `C12.2C` cutover/heal allowlisted files!
        let workspace_root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .and_then(std::path::Path::parent)
            .expect("workspace root");
        for rel in [
            "crates/mev-core/src/pricing/state_backend.rs",
            "crates/mev-core/src/pricing/coordinator.rs",
            "crates/mev-core/src/r2_overlay/self_healer.rs",
            "crates/mev-core/src/evaluator.rs",
            "crates/mev-bin/src/bootstrap.rs",
        ] {
            let text = std::fs::read_to_string(workspace_root.join(rel))
                .unwrap_or_else(|e| panic!("read {rel}: {e}"));
            let lines: Vec<&str> = text.lines().collect();
            for (idx, line) in lines.iter().enumerate() {
                let trimmed = line.trim();
                if trimmed.starts_with("#[cfg(test)]") {
                    let next_non_empty = lines[idx + 1..]
                        .iter()
                        .map(|l| l.trim())
                        .find(|l| !l.is_empty() && !l.starts_with("//") && !l.starts_with("#["));
                    if trimmed.contains("mod ")
                        || next_non_empty.is_some_and(|n| n.starts_with("mod "))
                    {
                        break;
                    }
                    continue;
                }
                if trimmed.starts_with("//") {
                    continue;
                }
                assert!(
                    !trimmed.contains("shared_hot_pool()")
                        && !trimmed.contains("shared_bulk_pool()")
                        && !trimmed.contains("par_iter")
                        && !trimmed.contains("par_chunks"),
                    "C12.2C forbidden Rayon call in production {rel}:{}: {trimmed}",
                    idx + 1
                );
            }
        }
    }

    #[test]
    fn c14_3_self_healer_detects_non_weth_prefix_drift_curve_twocrypto_152bps() {
        use alloy_primitives::address;
        use mev_contracts::{ProbeProtocol, PropAmmR2ProbeSpec};

        let pool = address!("3333333333333333333333333333333333333333");
        let token_in = address!("2222222222222222222222222222222222222222");
        let token_out = address!("1111111111111111111111111111111111111111");
        let owner = address!("b8578b6de173c8554ff0390db5a7effa567dda3c");

        let spec = PropAmmR2ProbeSpec {
            edge_id: "edge:non-weth-twocrypto-ramp".into(),
            protocol: ProbeProtocol::StartupPrefixBatchProbe,
            from: format!("{owner:#x}"),
            to: format!("{owner:#x}"),
            data_hex: "0xba7c00001234".into(),
            gas_limit: 500_000,
            amount_in_raw: "100000".into(),
            pool_address: format!("{pool:#x}"),
            instance_key: format!("curve-twocrypto:{pool:#x}"),
            token_in: format!("{token_in:#x}"),
            token_out: format!("{token_out:#x}"),
            recorder_address: None,
            diagnostic_key_hex: None,
            diagnostic_flow_hashes: vec![
                format!("{:#x}", B256::repeat_byte(0x11)),
                format!("{:#x}", B256::repeat_byte(0x22)),
                format!("{:#x}", B256::repeat_byte(0x33)),
            ],
            is_standby: false,
            slot_index: Some(0),
            conflict_resources: Vec::new(),
        };
        let reg = RegisteredProbeEntry::from_spec(&spec).expect("valid prefixed reg");
        assert_eq!(reg.validated.legs_len, 2);

        // Frozen L0 quote: oi = 100_000, oo = 100e18.
        // Live funding-prefix probe delivers +1.5% different amount_in = 101_500 and -152 bps
        // lower unit output rate (99.9572e18 instead of 101.5e18).
        let oi = U256::from(100_000u64);
        let oo = U256::from(100_000_000_000_000_000_000u128);
        let probe_in = U256::from(101_500u64);
        let probe_out = U256::from(99_957_200_000_000_000_000u128);
        let decoded = BatchProbeOutcome::Quoted {
            amount_in: probe_in,
            amount_out: probe_out,
            gas_used: 145_000,
            receipts: Vec::new(),
        };

        let (outcome, needs_refresh) = classify_single_leg_probe_outcome(
            &reg,
            Some((oi, oo)),
            DEFAULT_SELF_HEAL_DRIFT_BPS,
            &decoded,
        );
        assert!(needs_refresh, "downgraded -152 bps non-WETH drift must refresh closure");
        assert_eq!(
            outcome,
            SingleLegProbeOutcome::LiveDrifted {
                amount_in: probe_in,
                amount_out: probe_out,
                deviation_bps: 152,
            }
        );

        let healer = SingleLegSelfHealer::with_defaults();
        let (_, ep53) = healer.on_commit_block(53, B256::repeat_byte(0x53), &[], &[], false, false);
        assert!(healer.claim_probe_slot(&spec.edge_id, ep53));
        healer.apply_probe_outcome(&spec.edge_id, ep53, outcome);

        assert_eq!(
            healer
                .current_block_refreshed_quotes_for_epoch(ep53)
                .get(&spec.edge_id),
            Some(&(probe_in, probe_out)),
            "in-block refreshed quote must record the live downgraded (amount_in, amount_out)"
        );
        assert!(
            healer
                .get_force_refresh_snapshot()
                .edge_ids
                .contains(&spec.edge_id),
            "drifted non-WETH edge must enter force_refresh for next block L0 cutover"
        );
        assert_eq!(healer.outcome_counters().drifted, 1);
        assert_eq!(healer.outcome_counters().amount_mismatch, 0);

        // Verify `force_refresh` survives `on_commit_block(54)` even with `clean_blocks_to_evict = 1`
        // (protecting detached probes completing after `on_new_head(54)` from premature eviction).
        healer.set_clean_blocks_to_evict(1);
        let (_, _ep54) =
            healer.on_commit_block(54, B256::repeat_byte(0x54), &[], &[], false, false);
        assert!(
            healer
                .get_force_refresh_snapshot()
                .edge_ids
                .contains(&spec.edge_id),
            "force_refresh flagged in block 53 must survive on_commit_block(54) for L0 cutover"
        );
        let (_, _ep55) =
            healer.on_commit_block(55, B256::repeat_byte(0x55), &[], &[], false, false);
        assert!(
            !healer
                .get_force_refresh_snapshot()
                .edge_ids
                .contains(&spec.edge_id),
            "clean edge must evict cleanly on subsequent clean block after draining"
        );

        // Smaller prefix input (-1.5%) with slightly HIGHER unit rate must NOT inflate base quote.
        let upward_prefixed = BatchProbeOutcome::Quoted {
            amount_in: U256::from(98_500u64),
            amount_out: U256::from(99_000_000_000_000_000_000u128),
            gas_used: 145_000,
            receipts: Vec::new(),
        };
        let (up_outcome, up_refresh) = classify_single_leg_probe_outcome(
            &reg,
            Some((oi, oo)),
            DEFAULT_SELF_HEAL_DRIFT_BPS,
            &upward_prefixed,
        );
        assert!(!up_refresh);
        assert!(
            matches!(
                up_outcome,
                SingleLegProbeOutcome::InconclusiveOrHealthy { ref reason }
                    if reason.starts_with("live_matching:")
            ),
            "non-downgraded mismatched-principal prefix probe must not inflate quote, got {up_outcome:?}"
        );
    }

    #[test]
    fn c14_3_self_healer_detects_3bps_adverse_drift_v4_0xdd5df92b() {
        use alloy_primitives::address;
        use mev_contracts::{
            EdgeQuoteEntry, ProbeProtocol, PropAmmR2ProbeSpec, QuoteOverlay, ShardedQuoteMap,
            StaticEdgeRecord, StaticTopology, TokenMarkRate,
        };

        assert_eq!(
            DEFAULT_SELF_HEAL_DRIFT_BPS, 2,
            "default self-heal drift threshold must catch >= 2 bps adverse drift"
        );

        let pool_v4 = address!("5555555555555555555555555555555555555555");
        let pool_rev = address!("6666666666666666666666666666666666666666");
        let usdc = address!("a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48");
        let weth = address!("c02aaa39b223fe8d0a0e5c4f27ead9083c756cc2");
        let owner = address!("b8578b6de173c8554ff0390db5a7effa567dda3c");

        let spec = PropAmmR2ProbeSpec {
            edge_id: "edge:v4-usdc-weth-3bps".into(),
            protocol: ProbeProtocol::StartupPrefixBatchProbe,
            from: format!("{owner:#x}"),
            to: format!("{owner:#x}"),
            data_hex: "0xba7c00001234".into(),
            gas_limit: 500_000,
            amount_in_raw: "50000000".into(),
            pool_address: format!("{pool_v4:#x}"),
            instance_key: format!("v4:{pool_v4:#x}"),
            token_in: format!("{usdc:#x}"),
            token_out: format!("{weth:#x}"),
            recorder_address: None,
            diagnostic_key_hex: None,
            diagnostic_flow_hashes: vec![
                format!("{:#x}", B256::repeat_byte(0x41)),
                format!("{:#x}", B256::repeat_byte(0x42)),
                format!("{:#x}", B256::repeat_byte(0x43)),
            ],
            is_standby: false,
            slot_index: Some(0),
            conflict_resources: Vec::new(),
        };
        let reg = RegisteredProbeEntry::from_spec(&spec).expect("valid v4 reg");

        // Frozen L0 quote: 50_000_000 USDC -> 0.02 WETH.
        // Live prefix delivers +0.5% USDC (50_250_000), and live output has -3 bps adverse drift
        // (20_093_970_000_000_000 vs 20_100_000_000_000_000 at frozen L0 rate).
        let oi = U256::from(50_000_000u64);
        let oo = U256::from(20_000_000_000_000_000u64);
        let probe_in = U256::from(50_250_000u64);
        let probe_out = U256::from(20_093_970_000_000_000u64);
        let decoded_3bps = BatchProbeOutcome::Quoted {
            amount_in: probe_in,
            amount_out: probe_out,
            gas_used: 110_000,
            receipts: Vec::new(),
        };

        let (outcome_3bps, needs_refresh) = classify_single_leg_probe_outcome(
            &reg,
            Some((oi, oo)),
            DEFAULT_SELF_HEAL_DRIFT_BPS,
            &decoded_3bps,
        );
        assert!(needs_refresh, "+3 bps adverse drift must trigger closure refresh");
        assert_eq!(
            outcome_3bps,
            SingleLegProbeOutcome::LiveDrifted {
                amount_in: probe_in,
                amount_out: probe_out,
                deviation_bps: 3,
            }
        );

        // 1 bps noise (< 2 bps default threshold) stays healthy (`live_matching:1bps`).
        let decoded_1bps = BatchProbeOutcome::Quoted {
            amount_in: probe_in,
            amount_out: U256::from(20_097_990_000_000_000u64),
            gas_used: 110_000,
            receipts: Vec::new(),
        };
        let (outcome_1bps, refresh_1bps) = classify_single_leg_probe_outcome(
            &reg,
            Some((oi, oo)),
            DEFAULT_SELF_HEAL_DRIFT_BPS,
            &decoded_1bps,
        );
        assert!(!refresh_1bps);
        assert_eq!(
            outcome_1bps,
            SingleLegProbeOutcome::InconclusiveOrHealthy {
                reason: "live_matching:1bps".into(),
            }
        );

        // Verify downstream UnifiedEnumTable closure bound refresh consumes the downgraded
        // non-WETH `(probe_in != oi, probe_out)` ratio cleanly and enters `force_refresh`.
        let bh = B256::repeat_byte(0x66);
        let topo = StaticTopology::build(
            1,
            "c14-3-v4-3bps-fp",
            bh,
            vec![
                StaticEdgeRecord {
                    edge_id: spec.edge_id.clone(),
                    pool_address: pool_v4,
                    instance_key: spec.instance_key.clone(),
                    token_in: usdc,
                    token_out: weth,
                    state_resource_key: format!("{pool_v4:#x}"),
                    conflict_resources: vec![format!("{pool_v4:#x}")],
                    is_standby: false,
                    is_protocol: false,
                    conversion: true,
                    leaves_standing_position: false,
                    slot_kind: "swap".into(),
                    protocol_action: None,
                    edge_kind: "swap".into(),
                },
                StaticEdgeRecord {
                    edge_id: "edge:weth-usdc-base".into(),
                    pool_address: pool_rev,
                    instance_key: format!("v3:{pool_rev:#x}"),
                    token_in: weth,
                    token_out: usdc,
                    state_resource_key: format!("{pool_rev:#x}"),
                    conflict_resources: vec![format!("{pool_rev:#x}")],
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
        let mut quotes = ShardedQuoteMap::new();
        quotes.insert(
            spec.edge_id.clone(),
            EdgeQuoteEntry {
                amount_in_raw: oi,
                amount_out_raw: oo,
            },
        );
        quotes.insert(
            "edge:weth-usdc-base".into(),
            EdgeQuoteEntry {
                amount_in_raw: oo,
                amount_out_raw: U256::from(50_020_000u64),
            },
        );
        let mut ratios = BTreeMap::new();
        ratios.insert(weth, TokenMarkRate::one());
        ratios.insert(
            usdc,
            TokenMarkRate::from_u128(20_000_000_000_000_000, 50_000_000).expect("usdc mark"),
        );
        let snap = BlockSnapshot {
            execution_epoch: 1,
            graph_generation: 1,
            block_number: 66,
            block_hash: bh,
            parent_hash: B256::ZERO,
            timestamp_sec: 1_798_550_066,
            base_fee_per_gas_wei: 10_000_000_000,
            next_base_fee_wei: 10_000_000_000,
            gas_limit: 36_000_000,
            gas_used: 18_000_000,
            static_topology: topo,
            quote_overlay: Arc::new(QuoteOverlay {
                block_number: 66,
                block_hash: bh,
                quotes,
                token_to_weth_ratios: ratios,
                ..QuoteOverlay::default()
            }),
        };
        let table = UnifiedEnumTable::from_block_snapshot(&snap, weth, true).expect("enum table");
        let before_closure = table.ensure_closure(true).expect("initial closure");

        let coord = DetachedSelfHealCoordinator::with_defaults();
        let (_, ep66) = coord.on_commit_block(66, bh, &[], &[], false, false);
        assert!(coord.record_single_leg_outcome(
            &spec.edge_id,
            ep66,
            table.base_quote(&spec.edge_id),
            outcome_3bps,
        ));
        let bound_out = coord.refresh_unified_enum_table_bounds(&table, ep66);
        assert!(bound_out.refreshed);
        assert_eq!(bound_out.downgraded_slot_count, 1);
        let after_closure = table.load_closure().expect("refreshed closure");
        assert!(
            !Arc::ptr_eq(&before_closure, &after_closure),
            "downgraded non-WETH 3bps drift must atomically update UnifiedEnumTable closure bounds"
        );
        assert!(coord
            .force_refresh_snapshot()
            .edge_ids
            .contains(&spec.edge_id));
    }

    #[test]
    fn c14_3_self_healer_preserves_principal_mismatch_guard_above_20pct() {
        use alloy_primitives::address;
        use mev_contracts::{ProbeProtocol, PropAmmR2ProbeSpec};

        let pool = address!("7777777777777777777777777777777777777777");
        let token_in = address!("a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48");
        let token_out = address!("c02aaa39b223fe8d0a0e5c4f27ead9083c756cc2");
        let owner = address!("b8578b6de173c8554ff0390db5a7effa567dda3c");

        let spec = PropAmmR2ProbeSpec {
            edge_id: "edge:principal-guard".into(),
            protocol: ProbeProtocol::StartupPrefixBatchProbe,
            from: format!("{owner:#x}"),
            to: format!("{owner:#x}"),
            data_hex: "0xba7c00001234".into(),
            gas_limit: 500_000,
            amount_in_raw: "2000".into(),
            pool_address: format!("{pool:#x}"),
            instance_key: format!("v3:{pool:#x}"),
            token_in: format!("{token_in:#x}"),
            token_out: format!("{token_out:#x}"),
            recorder_address: None,
            diagnostic_key_hex: None,
            diagnostic_flow_hashes: Vec::new(),
            is_standby: false,
            slot_index: Some(0),
            conflict_resources: Vec::new(),
        };
        let reg = RegisteredProbeEntry::from_spec(&spec).expect("valid reg");
        let base_quote = Some((U256::from(1_000u64), U256::from(1_200u64)));

        // > 20% principal deviations (2x, +21%, -21%) MUST stay InconclusiveOrHealthy("principal_mismatch:...").
        for (probe_in, probe_out, label) in [
            (2_000u64, 1_800u64, "2x"),
            (1_210u64, 1_200u64, "+21%"),
            (790u64, 800u64, "-21%"),
        ] {
            let decoded = BatchProbeOutcome::Quoted {
                amount_in: U256::from(probe_in),
                amount_out: U256::from(probe_out),
                gas_used: 80_000,
                receipts: Vec::new(),
            };
            let (outcome, needs_refresh) = classify_single_leg_probe_outcome(
                &reg,
                base_quote,
                DEFAULT_SELF_HEAL_DRIFT_BPS,
                &decoded,
            );
            assert!(
                !needs_refresh,
                "{label} principal jump must NOT trigger closure refresh"
            );
            assert!(
                matches!(
                    &outcome,
                    SingleLegProbeOutcome::InconclusiveOrHealthy { reason }
                        if reason.starts_with("principal_mismatch:")
                ),
                "{label} principal jump must classify as principal_mismatch, got {outcome:?}"
            );
        }

        // Exact +/-20% boundaries with adverse unit-rate drift ARE within tolerance.
        for (probe_in, probe_out, label) in [
            (1_200u64, 1_300u64, "+20%"),
            (800u64, 900u64, "-20%"),
        ] {
            let decoded = BatchProbeOutcome::Quoted {
                amount_in: U256::from(probe_in),
                amount_out: U256::from(probe_out),
                gas_used: 80_000,
                receipts: Vec::new(),
            };
            let (outcome, needs_refresh) = classify_single_leg_probe_outcome(
                &reg,
                base_quote,
                DEFAULT_SELF_HEAL_DRIFT_BPS,
                &decoded,
            );
            assert!(needs_refresh, "{label} boundary with adverse drift must refresh");
            assert!(
                matches!(outcome, SingleLegProbeOutcome::LiveDrifted { .. }),
                "{label} boundary with adverse drift must classify as LiveDrifted, got {outcome:?}"
            );
        }

        // Applying a 2x mismatch outcome must leave force_refresh and refreshed quotes empty.
        let healer = SingleLegSelfHealer::with_defaults();
        let (_, ep) = healer.on_commit_block(300, B256::repeat_byte(0xaa), &[], &[], false, false);
        let decoded_2x = BatchProbeOutcome::Quoted {
            amount_in: U256::from(2_000u64),
            amount_out: U256::from(1_800u64),
            gas_used: 80_000,
            receipts: Vec::new(),
        };
        let (outcome_2x, _) = classify_single_leg_probe_outcome(
            &reg,
            base_quote,
            DEFAULT_SELF_HEAL_DRIFT_BPS,
            &decoded_2x,
        );
        assert!(healer.claim_probe_slot(&spec.edge_id, ep));
        healer.apply_probe_outcome(&spec.edge_id, ep, outcome_2x);
        assert!(healer.get_force_refresh_snapshot().edge_ids.is_empty());
        assert!(healer.current_block_refreshed_quotes_for_epoch(ep).is_empty());
        assert_eq!(healer.outcome_counters().amount_mismatch, 1);
        assert_eq!(healer.outcome_counters().drifted, 0);
    }
}
