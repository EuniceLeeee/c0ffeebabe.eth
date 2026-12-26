//! Stage 2B.4 — Intra-Block Detached `SingleLegSelfHealer` & Read-Lock `FrozenClosureTable`
//! Bound-Refresh Hook (R-03, R-10, R-22).
//!
//! Composes directly with the authoritative Rust `hot_pipeline::SingleLegSelfHealer` (cap `2,048`,
//! zero TS mirror) and exposes:
//! - Single-leg verification strictly detached from flashloan / multi-hop cycle execution, running
//!   background probes on `BULK_POOL` (yielding when `HOT_IN_FLIGHT > 0` per R-03);
//! - Emission of:
//!   * `disabled_edge_ids` (block-local confirmed self-reverts, NEVER killing proven-positive healthy pools);
//!   * Intra-block `passive` refreshed `(amount_in, amount_out)` quotes (on live drift `> 10 bps`);
//!   * Cross-block bounded `force_refresh_keys` (`ForceRefreshSnapshot`, hard cap `2,048`);
//! - Read-lock `FrozenClosureTable` bound-refresh trigger (`refresh_frozen_closure_bounds` — R-22):
//!   acquires ONLY `session_arc.read()` (ZERO hot-thread write-lock stall!) and atomically swaps
//!   the refreshed `FrozenClosureTable` pointer when self-heal disables or downgrades a high-spread edge.

#![forbid(unsafe_code)]

use std::collections::{BTreeSet, HashMap, HashSet};
use std::sync::{Arc, RwLockReadGuard};

use alloy_primitives::{Address, B256, U256, U512};
use mev_contracts::{
    ForceRefreshSnapshot, PriorBlockSelfHealSummary, RefreshedBaseQuoteEntry,
    SINGLE_LEG_SELF_HEAL_FORCE_REFRESH_CAP,
};
use mev_graph_enum::deadline_grid_abi::{decode_solidity_revert_bytes, SolidityRevertDecoded};
use mev_graph_enum::joint_dfs::JointDfsSessionHandle;
use mev_revm::exec_facts::{dispatch_probe_return, BatchProbeOutcome};
use mev_revm::revm_core::{RevmCoreInner, BULK_POOL_THREADS};
use mev_revm::revm_types::{
    WireBundleId, WireMdbxAccountOverride, WireMdbxDirtyEdgeReq, WireTargetEnv,
};
use num_bigint::BigUint;

use crate::hot_pipeline::{
    compute_quote_deviation_bps, SingleLegProbeOutcome, SingleLegSelfHealer,
    DEFAULT_FORCE_REFRESH_CLEAN_BLOCKS_EVICT, DEFAULT_SELF_HEAL_DRIFT_BPS,
};
use crate::r2_overlay::probe_exec::RegisteredProbeEntry;

/// Hard cap on cross-block `force_refresh_keys` held solely by Rust `SingleLegSelfHealer`.
pub const SELF_HEAL_FORCE_REFRESH_CAP: usize = SINGLE_LEG_SELF_HEAL_FORCE_REFRESH_CAP;

#[inline]
fn read_unpoisoned<T>(rw: &std::sync::RwLock<T>) -> RwLockReadGuard<'_, T> {
    rw.read().unwrap_or_else(|p| p.into_inner())
}

#[inline]
fn u256_to_biguint(v: U256) -> BigUint {
    BigUint::from_bytes_be(&v.to_be_bytes::<32>())
}

/// Input parameters for a detached single-leg self-heal verification run on `BULK_POOL`.
pub struct DetachedSelfHealVerifyInput<'a> {
    pub chain_id: u64,
    pub parent_hash: B256,
    pub target_env: WireTargetEnv,
    pub owner_address: Address,
    pub expected_self_heal_epoch: u64,
    pub suspected_edge_ids: &'a BTreeSet<String>,
    pub single_leg_probes: &'a HashMap<String, RegisteredProbeEntry>,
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

/// Outcome of the R-22 read-lock `FrozenClosureTable` bound-refresh trigger.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ClosureBoundRefreshOutcome {
    pub disabled_slot_count: usize,
    pub downgraded_slot_count: usize,
    pub refreshed: bool,
}

/// Pure-Rust Stage 2B.4 detached single-leg self-heal coordinator wrapping `SingleLegSelfHealer`.
pub struct DetachedSelfHealCoordinator {
    healer: Arc<SingleLegSelfHealer>,
    drift_threshold_bps: u64,
}

impl DetachedSelfHealCoordinator {
    pub fn new(healer: Arc<SingleLegSelfHealer>, drift_threshold_bps: u64) -> Self {
        Self {
            healer,
            drift_threshold_bps: drift_threshold_bps.max(1),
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
        }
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
    /// or unit test) and returns `true` iff a `FrozenClosureTable` bound refresh is required (R-22).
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
    pub fn verify_suspected_edges_detached(
        &self,
        revm_core: &RevmCoreInner,
        input: &DetachedSelfHealVerifyInput<'_>,
        joint_session: Option<&JointDfsSessionHandle>,
        edge_slot_map: Option<&HashMap<String, u32>>,
    ) -> Result<DetachedSelfHealReport, String> {
        let sh_epoch = input.expected_self_heal_epoch;
        let drift_bps = input.drift_threshold_bps.max(1);
        let mut to_probe: Vec<(String, RegisteredProbeEntry)> = Vec::new();
        let mut missing_probe_edge_ids = Vec::new();

        for eid in input.suspected_edge_ids {
            let Some(reg) = input.single_leg_probes.get(eid) else {
                self.healer.record_missing_probe_edge(eid, sh_epoch);
                missing_probe_edge_ids.push(eid.clone());
                continue;
            };
            if self.healer.claim_probe_slot(eid, sh_epoch) {
                to_probe.push((eid.clone(), reg.clone()));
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

            let resp = revm_core.run_single_leg_reprobe_bulk(&req)?;
            if resp.ok {
                for ((eid, reg), det) in to_probe.iter().zip(resp.results.iter()) {
                    let wire = &det.wire;
                    let outcome = if !wire.ok {
                        SingleLegProbeOutcome::InconclusiveOrHealthy {
                            reason: wire.error.clone().unwrap_or_else(|| "probe_not_ok".into()),
                        }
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
                                    let dev = compute_quote_deviation_bps(oi, oo, amount_in, amount_out);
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
        }

        let mut closure_bounds_refreshed = false;
        if needs_closure_refresh {
            if let (Some(session), Some(slot_map)) = (joint_session, edge_slot_map) {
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

    /// R-22 Closure-Bound Refresh Hook: acquires ONLY `session.read()` (read-lock on
    /// `JointDfsSessionHandle` — ZERO hot-thread write-lock stall!) and atomically swaps
    /// the recomputed `FrozenClosureTable` pointer masking disabled slots and clamping
    /// downward-drifted edges.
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
            if let (Some(&sl), Some((oi, oo))) = (edge_slot_map.get(&eid), base_quotes.get(&eid).copied()) {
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
