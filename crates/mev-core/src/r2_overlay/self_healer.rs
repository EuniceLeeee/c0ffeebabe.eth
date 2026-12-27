//! Stage 2B.4 — Standalone Authoritative `SingleLegSelfHealer`, Detached Coordinator,
//! & Single-Authority `UnifiedEnumTable` Bound-Refresh Hook (`D5`, `P0-06`, R-03, R-10, R-22).
//!
//! Standalone detached self-heal coordinator:
//! - Owns the single authoritative Rust [`SingleLegSelfHealer`] preserving ALL live optimizations:
//!   * `2,048` hard cap on cross-block `force_refresh_keys` with deterministic oldest-flagged eviction;
//!   * `10 bps` silent drift detection strictly on pools absent from `block_touched_state_keys`;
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
use std::sync::{Arc, Mutex, MutexGuard, RwLockReadGuard};

use alloy_primitives::{Address, B256, U256, U512};
use mev_contracts::{
    BlockSnapshot, ForceRefreshSnapshot, PriorBlockSelfHealSummary, RefreshedBaseQuoteEntry,
    SINGLE_LEG_SELF_HEAL_FORCE_REFRESH_CAP,
};
use mev_graph_enum::deadline_grid_abi::{decode_solidity_revert_bytes, SolidityRevertDecoded};
use mev_graph_enum::joint_dfs::JointDfsSessionHandle;
use mev_graph_enum::unified::UnifiedEnumTable;
use mev_revm::exec_facts::{dispatch_probe_return, BatchProbeOutcome};
use mev_revm::revm_core::{is_hot_in_flight, shared_bulk_pool, RevmCoreInner, BULK_POOL_THREADS};
use mev_revm::revm_types::{
    WireBundleId, WireMdbxAccountOverride, WireMdbxDirtyEdgeReq, WireTargetEnv,
};
use num_bigint::BigUint;

use crate::r2_overlay::probe_exec::RegisteredProbeEntry;
use crate::state_stream_journal::core::RecordedSelfHealFacts;

/// Hard cap on cross-block `force_refresh_keys` held solely by Rust [`SingleLegSelfHealer`].
pub const SELF_HEAL_FORCE_REFRESH_CAP: usize = SINGLE_LEG_SELF_HEAL_FORCE_REFRESH_CAP;
/// Canonical alias for the bounded force-refresh cap (`2,048` cap).
pub const FORCE_REFRESH_LIST_CAP: usize = SINGLE_LEG_SELF_HEAL_FORCE_REFRESH_CAP;
/// Default silent-drift threshold (`10 bps`) for flagging untouched pools into `force_refresh`.
pub const DEFAULT_SELF_HEAL_DRIFT_BPS: u64 = 10;
/// Default number of consecutive clean blocks before evicting an edge from `force_refresh`.
pub const DEFAULT_FORCE_REFRESH_CLEAN_BLOCKS_EVICT: u32 = 5;
/// Default minimum spread (bps) for self-heal prioritization.
pub const DEFAULT_SELF_HEAL_MIN_SPREAD_BPS: f64 = 10.0;
/// Maximum concurrent truly-detached `BULK_POOL` self-heal jobs allowed per self-heal epoch.
/// Prevents duplicate all-revert frames on hot threads from piling up redundant jobs on `BULK_POOL`.
pub const DEFAULT_MAX_DETACHED_SELF_HEAL_IN_FLIGHT_PER_EPOCH: usize = 2;

/// Optional callback invoked on `BULK_POOL` when detached self-heal detects edges missing
/// preregistered R2 probe specs (e.g., forwarding to `cold_probe_compiler.enqueue_missing_probes`).
pub type MissingProbesCallback = Arc<dyn Fn(Arc<BlockSnapshot>, Vec<String>) + Send + Sync>;

/// Bounded yield passes on `BULK_POOL` when `HOT_IN_FLIGHT > 0` before refreshing closure bounds.
const MAX_BULK_HOT_YIELD_SPINS: usize = 16;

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
    force_refresh: BTreeMap<String, ForceRefreshEntry>,
    disabled_edge_ids: BTreeSet<String>,
    refreshed_quotes_this_block: HashMap<String, (U256, U256)>,
    probed_this_block: HashSet<String>,
    proven_positive_this_block: HashSet<String>,
    prior_base_quotes: HashMap<String, PriorBaseQuoteRecord>,
    bulk_probes_scheduled: u32,
    bulk_probes_confirmed_revert: u32,
    bulk_probes_inconclusive: u32,
    triggered_edges_this_block: BTreeSet<String>,
    missing_probe_edges_this_block: BTreeSet<String>,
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
                force_refresh: BTreeMap::new(),
                disabled_edge_ids: BTreeSet::new(),
                refreshed_quotes_this_block: HashMap::new(),
                probed_this_block: HashSet::new(),
                proven_positive_this_block: HashSet::new(),
                prior_base_quotes: HashMap::new(),
                bulk_probes_scheduled: 0,
                bulk_probes_confirmed_revert: 0,
                bulk_probes_inconclusive: 0,
                triggered_edges_this_block: BTreeSet::new(),
                missing_probe_edges_this_block: BTreeSet::new(),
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
        let mut g = lock_unpoisoned(&self.state);
        if g.block_epoch != expected_epoch {
            return;
        }
        for eid in edge_ids {
            g.proven_positive_this_block.insert(eid.to_string());
            g.disabled_edge_ids.remove(eid);
        }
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
            g.missing_probe_edges_this_block.insert(edge_id.to_string());
        }
    }

    pub fn clear_missing_probe_edges(&self, edge_ids: &[String]) {
        let mut g = lock_unpoisoned(&self.state);
        for eid in edge_ids {
            g.missing_probe_edges_this_block.remove(eid);
        }
    }

    pub fn claim_probe_slot(&self, edge_id: &str, expected_epoch: u64) -> bool {
        let mut g = lock_unpoisoned(&self.state);
        if g.block_epoch != expected_epoch
            || g.proven_positive_this_block.contains(edge_id)
            || g.probed_this_block.contains(edge_id)
        {
            return false;
        }
        g.probed_this_block.insert(edge_id.to_string());
        g.triggered_edges_this_block.insert(edge_id.to_string());
        g.bulk_probes_scheduled = g.bulk_probes_scheduled.saturating_add(1);
        true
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
            return;
        }
        let blk = g.current_block_number;
        match outcome {
            SingleLegProbeOutcome::ConfirmedSelfRevert { reason } => {
                if g.proven_positive_this_block.contains(edge_id) {
                    return;
                }
                g.bulk_probes_confirmed_revert = g.bulk_probes_confirmed_revert.saturating_add(1);
                g.disabled_edge_ids.insert(edge_id.to_string());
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
                if !amount_in.is_zero() && !amount_out.is_zero() {
                    g.refreshed_quotes_this_block
                        .insert(edge_id.to_string(), (amount_in, amount_out));
                }
                Self::insert_force_refresh_locked(
                    &mut g,
                    edge_id,
                    blk,
                    format!("live_drift:{deviation_bps}bps"),
                );
            }
            SingleLegProbeOutcome::InconclusiveOrHealthy { .. } => {
                g.bulk_probes_inconclusive = g.bulk_probes_inconclusive.saturating_add(1);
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
                        if dev > g.drift_threshold_bps {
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
                if !flagged_ids.contains(eid) && e.last_flagged_block < new_head_number {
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

    /// TRUE non-blocking detached self-heal launcher (`C10` Rebuttal 1):
    ///
    /// Immediately acquires a bounded per-epoch concurrency slot (`<= 2` active jobs per epoch),
    /// spawns the entire MDBX/REVM reprobe + `apply_probe_outcome` + `refresh_unified_enum_table_bounds`
    /// pipeline onto `shared_bulk_pool().spawn(move || ...)`, and returns `()` to the calling
    /// `mev-hot-*` thread in `< 10 µs` with ZERO blocking!
    #[allow(clippy::too_many_arguments)]
    pub fn spawn_verify_suspected_edges_detached_for_unified_table(
        &self,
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
        let expected_epoch = self.current_epoch();
        let Some(in_flight_guard) = self.try_acquire_detached_slot(
            expected_epoch,
            DEFAULT_MAX_DETACHED_SELF_HEAL_IN_FLIGHT_PER_EPOCH,
        ) else {
            return;
        };
        let coordinator = self.clone();
        shared_bulk_pool().spawn(move || {
            let _in_flight_guard = in_flight_guard;
            if coordinator.current_epoch() != expected_epoch {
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
        });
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
                max_threads: Some(BULK_POOL_THREADS),
                deadline_ms_from_now: Some(500),
                skip_witness: true,
                touched_accounts_aware: false,
            };

            // P0-02 / R-29: Execute detached self-heal MDBX/REVM calls strictly inside `BULK_POOL`
            // (yielding while HOT_IN_FLIGHT > 0 per R-03) and NEVER silently swallow `ok = false`,
            // `MdbxThreadPolicy`, `mdbx_read_txn_error`, or `infra_error` into an empty report!
            let resp = shared_bulk_pool().install(|| {
                for _ in 0..MAX_BULK_HOT_YIELD_SPINS {
                    if !is_hot_in_flight() {
                        break;
                    }
                    std::thread::yield_now();
                }
                revm_core.run_single_leg_reprobe_bulk(&req)
            })
            .map_err(|e| {
                if e.contains("stale_tip") {
                    format!("stale_tip:self_heal:{e}")
                } else {
                    format!("revm_infra_error:self_heal:{e}")
                }
            })?;

            if resp.stale_tip {
                let detail = resp
                    .fallback_reason
                    .as_deref()
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or("stale_tip");
                return Err(format!("stale_tip:self_heal:{detail}"));
            }
            if !resp.ok {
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
                        Ok(BatchProbeOutcome::Quoted {
                            amount_in,
                            amount_out,
                            ..
                        }) => match input.base_quotes.get(eid).copied() {
                            Some((oi, oo)) => {
                                let dev = compute_quote_deviation_bps(
                                    oi, oo, amount_in, amount_out,
                                );
                                if dev > drift_bps {
                                    if U512::from(amount_out) * U512::from(oi)
                                        < U512::from(oo) * U512::from(amount_in)
                                    {
                                        needs_closure_refresh = true;
                                    }
                                    SingleLegProbeOutcome::LiveDrifted {
                                        amount_in,
                                        amount_out,
                                        deviation_bps: dev,
                                    }
                                } else {
                                    SingleLegProbeOutcome::InconclusiveOrHealthy {
                                        reason: format!("live_matching:{dev}bps"),
                                    }
                                }
                            }
                            None => SingleLegProbeOutcome::LiveDrifted {
                                amount_in,
                                amount_out,
                                deviation_bps: u64::MAX,
                            },
                        },
                        Ok(BatchProbeOutcome::InnerRevert {
                            is_target_leg_revert: true,
                            near_gas_cap: false,
                            revert_data,
                            ..
                        }) => {
                            needs_closure_refresh = true;
                            SingleLegProbeOutcome::ConfirmedSelfRevert {
                                reason: summarize_revert_bytes(&revert_data),
                            }
                        }
                        _ => SingleLegProbeOutcome::InconclusiveOrHealthy {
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

    /// `P0-06` + `R-03` + `R-22`: Refreshes the SINGLE authoritative [`UnifiedEnumTable`] directly
    /// on `BULK_POOL` (yielding briefly while `HOT_IN_FLIGHT > 0`, read-lock only on the underlying
    /// session, ZERO hot-thread write-lock stall!) by calling
    /// `UnifiedEnumTable::refresh_upper_bounds_on_bulk_pool(&disabled, &downgraded)`.
    pub fn refresh_unified_enum_table_bounds(
        &self,
        table: &UnifiedEnumTable,
        expected_epoch: u64,
    ) -> ClosureBoundRefreshOutcome {
        let disabled = self.current_disabled_edges(expected_epoch);
        let mut downgraded: HashMap<String, (U256, U256)> = HashMap::new();
        for (eid, (ai, ao)) in self.current_passive_refreshed_quotes(expected_epoch) {
            if let Some((oi, oo)) = table.base_quote(&eid) {
                if U512::from(ao) * U512::from(oi) < U512::from(oo) * U512::from(ai) {
                    downgraded.insert(eid, (ai, ao));
                }
            }
        }

        let disabled_slot_count = disabled
            .iter()
            .filter(|eid| table.edge_slot(eid).is_some())
            .count();
        let downgraded_slot_count = downgraded
            .keys()
            .filter(|eid| table.edge_slot(eid).is_some())
            .count();

        if disabled_slot_count == 0 && downgraded_slot_count == 0 {
            return ClosureBoundRefreshOutcome::default();
        }

        // Dispatch strictly onto `BULK_POOL`, yielding while `HOT_IN_FLIGHT > 0` (R-03),
        // and update the single authoritative `UnifiedEnumTable` (fixing `P0-06`!).
        let refreshed = shared_bulk_pool().install(|| {
            for _ in 0..MAX_BULK_HOT_YIELD_SPINS {
                if !is_hot_in_flight() {
                    break;
                }
                std::thread::yield_now();
            }
            table.refresh_upper_bounds_on_bulk_pool(&disabled, &downgraded)
        });

        ClosureBoundRefreshOutcome {
            disabled_slot_count,
            downgraded_slot_count,
            refreshed,
        }
    }

    /// Legacy R-22 session-level bound-refresh hook retained for direct `JointDfsSessionHandle`
    /// callers; prefer [`Self::refresh_unified_enum_table_bounds`] for `P0-06` single-table authority.
    pub fn refresh_frozen_closure_bounds(
        &self,
        session: &JointDfsSessionHandle,
        edge_slot_map: &HashMap<String, u32>,
        base_quotes: &HashMap<String, (U256, U256)>,
        expected_epoch: u64,
    ) -> ClosureBoundRefreshOutcome {
        let mut disabled_slots = HashSet::new();
        let mut patched_quotes = HashMap::new();

        for eid in self.current_disabled_edges(expected_epoch) {
            if let Some(&sl) = edge_slot_map.get(&eid) {
                disabled_slots.insert(sl);
            }
        }
        for (eid, (ai, ao)) in self.current_passive_refreshed_quotes(expected_epoch) {
            if let (Some(&sl), Some((oi, oo))) =
                (edge_slot_map.get(&eid), base_quotes.get(&eid).copied())
            {
                if U512::from(ao) * U512::from(oi) < U512::from(oo) * U512::from(ai) {
                    patched_quotes.insert(sl, (u256_to_biguint(ao), u256_to_biguint(ai)));
                }
            }
        }

        let disabled_slot_count = disabled_slots.len();
        let downgraded_slot_count = patched_quotes.len();
        if disabled_slot_count == 0 && downgraded_slot_count == 0 {
            return ClosureBoundRefreshOutcome {
                disabled_slot_count: 0,
                downgraded_slot_count: 0,
                refreshed: false,
            };
        }

        // Strict R-22 read-lock only: NEVER acquires `session.write()`!
        let guard = read_unpoisoned(session);
        let refreshed =
            guard.refresh_frozen_closure_with_self_heal(&disabled_slots, &patched_quotes);
        ClosureBoundRefreshOutcome {
            disabled_slot_count,
            downgraded_slot_count,
            refreshed,
        }
    }

    /// Advances cross-block self-heal state on atomic block commit:
    /// - Detects silent drift (`> drift_threshold_bps` on edges untouched in `block_touched_state_keys`);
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
}
