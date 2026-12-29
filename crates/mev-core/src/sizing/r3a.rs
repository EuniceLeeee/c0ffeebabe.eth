//! Unified Pure-Rust R3a Sizing Engine (`mev-core::sizing::r3a`).
//!
//! Shared across BlockScan, ALL 5 Swap Backrun modes (`StateStream`, `PublicMempool`,
//! `MevBlocker`, `Servo`, `MevShare`), and Claim:
//! - 6-point coarse WETH grid `[0.01, 0.06, 0.35, 2, 11, 64]` WETH + 4-point 1e12 fixed-point
//!   parabolic fine refinement + `> 64 WETH` whale extrapolation (`mev_contracts::build_whale_extrapolation_grid`);
//! - Conflict-aware fine selection (`mev_graph_enum::econ_rules::{resolve_r3a_fine_top_k,
//!   collect_cycle_conflict_resources}` — Top 3 + up to 3 conflict-disjoint partners for Rank #1 & #2);
//! - `mev_botvm::BackrunRouteCompiler` + `CycleTemplateCache` (25-thread Single-Flight, 6D invalidation);
//! - R-12 strict separation of `base_r2_overrides` (BatchProbe harness) vs `base_r3a_overrides`
//!   (real EOA zero-code on `owner` + real executor, ZERO harness leak);
//! - R-21 `< 1 ms` `cancel_flag` abort checked before template resolution, between every coarse/fine
//!   chunk, before whale extrapolation, and before settlement!
//!
//! Hard invariants:
//! - `#![forbid(unsafe_code)]`
//! - ZERO `napi`
//! - ZERO raw `SystemTime::now()` (all time via `RuntimeClock`)
//! - ZERO runtime `.unwrap()` / `.expect()`

#![forbid(unsafe_code)]

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::hash::{Hash, Hasher};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use alloy_primitives::{Address, Bytes, B256, U256, U512};
use mev_botvm::{
    canonical_cycle_route_key, patch_cycle_template_bytes, BackrunRouteCompiler,
    CachedCycleTemplate, ColdWaitOutcomeKind, CompileCycleTemplateInput, CycleTemplateKey,
};
use mev_contracts::{
    normalize_exec_lane_priority, ComputePriorityTier, HotInternalAccountOverrideWire,
    OpportunitySource, RuntimeClock, DEFAULT_EXEC_LANE_PRIORITY, DEFAULT_STREAM_WEIGHT,
    EXEC_LANE_DEEP_TAIL, EXEC_LANE_FAST_PATH,
};
use mev_graph_enum::econ_rules::{
    collect_cycle_conflict_resources, resolve_r3a_fine_top_k, EdgeTopologyIndex,
    FlashloanBorrowUsage, PackCompatibilityLedger, PropAmmLegUsage,
};
use mev_revm::exec_facts::CanonicalStateDiff;
use mev_revm::revm_core::{R3aFrameSession, RevmCoreInner};
use mev_revm::revm_types::{
    WireBundleId, WireMdbxAccountOverride, WireMdbxR3aCycleBody, WireMdbxR3aCycleInput,
    WireMdbxR3aPrunedStage, WireMdbxR3aReq, WireMdbxR3aResp, WireMdbxR3aTrialOutcome,
    WireMdbxR3aTwoStageConfig, WireR3aAmount, WireR3aExplicitCall, WireTargetEnv,
};
use num_bigint::{BigInt, BigUint};

use crate::r2_overlay::{split_r2_and_r3a_overrides, SplitProbeOverrides};
use crate::ready::WETH_ADDRESS;
use crate::settlement::{
    assert_r3a_overrides_clean, bigint_to_u256_checked, u256_to_bigint, SettlementAndPacker,
    SettlementCandidateInput, SettlementComputeContext, SettlementExecutionContext,
    WaveDependencyVersions, WaveSettlementOutcome,
};
use crate::sizing::SizingCandidateResult;

/// Canonical 6-point coarse WETH sizing grid (`0.01, 0.06, 0.35, 2, 11, 64` WETH in wei).
pub const COARSE_WETH_AMOUNTS_WEI: [u128; 6] = [
    10_000_000_000_000_000,
    60_000_000_000_000_000,
    350_000_000_000_000_000,
    2_000_000_000_000_000_000,
    11_000_000_000_000_000_000,
    64_000_000_000_000_000_000,
];

/// Default parabolic fine-search probe count (matches Stage 0 `7C-v5`).
pub const DEFAULT_FINE_PROBE_COUNT: usize = 4;

/// Maximum bounded adaptive upper-wall doubling steps (`2x`, `4x`) explored past the coarse
/// ceiling when profit is still strictly rising (`C14.4` `R3-P0-4`).
pub const ADAPTIVE_UPPER_MAX_DOUBLING_STEPS: usize = 2;

/// Safe upper ceiling for WETH adaptive upper-wall extension (`256 WETH` = `4 * 64 WETH`).
pub const ADAPTIVE_UPPER_SAFE_MAX_WETH_WEI: u128 = 256_000_000_000_000_000_000;

/// Fixed-point denominator (`1e12`) used by 3-point & zero-anchored parabolic vertex estimation.
const R3A_PARABOLIC_SCALE: u64 = 1_000_000_000_000;

/// Phase tag for every simulated trial point.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SizingTrialPhase {
    Coarse,
    Fine,
    Whale,
    WhaleFine,
}

/// Configuration for [`SizingEngine`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SizingEngineConfig {
    pub weth_address: Address,
    pub min_net_profit_wei: U256,
    pub multi_cycle_packing_enabled: bool,
    pub requested_fine_top_k: Option<usize>,
    pub fine_probe_count: usize,
    /// Maximum cycles per coarse REVM dispatch (`usize::MAX` default = ONE flat work-stealing
    /// batch with Top-4+LPT ordering and in-REVM `cancel_flag`, eliminating legacy 7-barrier stalls).
    pub coarse_chunk_size: usize,
    /// Maximum cycles per fine REVM dispatch (`usize::MAX` default = ONE flat fine batch).
    pub fine_chunk_size: usize,
    pub default_gas_limit: u64,
    pub max_threads: Option<usize>,
    pub enable_whale_extrapolation: bool,
    /// Wait deadline budget for Single-Flight template compilation on cold cache misses.
    pub single_flight_wait_ms: u64,
}

impl Default for SizingEngineConfig {
    fn default() -> Self {
        Self {
            weth_address: WETH_ADDRESS,
            min_net_profit_wei: U256::from(1_000_000_000_000u64),
            multi_cycle_packing_enabled: true,
            requested_fine_top_k: None,
            fine_probe_count: DEFAULT_FINE_PROBE_COUNT,
            coarse_chunk_size: usize::MAX,
            fine_chunk_size: usize::MAX,
            default_gas_limit: 5_000_000,
            max_threads: None,
            enable_whale_extrapolation: true,
            single_flight_wait_ms: 25,
        }
    }
}

/// R-12 strict separation helper building verified clean `base_r3a_overrides` from shared +
/// `r2_only` account overrides (real EOA zero-code on `owner`, real executor bytecode, ZERO R2
/// BatchProbe / recorder harness leak!).
pub fn build_r3a_overrides_r12_clean(
    owner: Address,
    executor: Address,
    harness_addresses: &[Address],
    shared: &[HotInternalAccountOverrideWire],
    r2_only: &[HotInternalAccountOverrideWire],
) -> Result<SplitProbeOverrides, String> {
    let split = split_r2_and_r3a_overrides(owner, executor, harness_addresses, shared, r2_only);
    let non_owner_harnesses: Vec<Address> = harness_addresses
        .iter()
        .copied()
        .filter(|&a| a != owner && a != executor)
        .collect();
    assert_r3a_overrides_clean(&split.base_r3a_overrides, owner, &non_owner_harnesses)?;
    Ok(split)
}

/// Merges an untrusted external `CanonicalStateDiff` (e.g., PropAMM frame diff or victim post-tx
/// diff) into strictly R-12 clean `base_r3a_overrides` while protecting `owner`, `executor`, and
/// all R2 harness addresses from code injection or hijack!
pub fn merge_r3a_overrides_with_state_diff_r12(
    base_r3a_overrides: &[WireMdbxAccountOverride],
    state_diff: &CanonicalStateDiff,
    owner: Address,
    executor: Address,
    forbidden_harness_addresses: &[Address],
) -> Result<Vec<WireMdbxAccountOverride>, String> {
    assert_r3a_overrides_clean(base_r3a_overrides, owner, forbidden_harness_addresses)?;
    if state_diff.accounts.is_empty() {
        return Ok(base_r3a_overrides.to_vec());
    }
    let mut out = Vec::with_capacity(base_r3a_overrides.len() + state_diff.accounts.len());
    out.extend_from_slice(base_r3a_overrides);
    let mut addr_to_idx: HashMap<Address, usize> = HashMap::with_capacity(out.len() + state_diff.accounts.len());
    for (idx, ov) in out.iter().enumerate() {
        addr_to_idx.entry(ov.address).or_insert(idx);
    }
    for (addr, acc_ov) in &state_diff.accounts {
        if *addr == owner || *addr == executor || forbidden_harness_addresses.contains(addr) {
            continue;
        }
        let mut storage: Vec<(U256, U256)> = acc_ov
            .slots
            .iter()
            .map(|(k, v)| (U256::from_be_bytes(k.0), U256::from_be_bytes(v.0)))
            .collect();
        storage.sort_by_key(|(k, _)| *k);
        if let Some(&idx) = addr_to_idx.get(addr) {
            let existing = &mut out[idx];
            if let Some(bal) = acc_ov.balance {
                existing.balance = Some(bal);
            }
            if let Some(nonce) = acc_ov.nonce {
                existing.nonce = Some(nonce);
            }
            if let Some(ref code) = acc_ov.code {
                existing.inline_code = Some(code.clone());
                existing.code_bundle_id = None;
            }
            if existing.state_diff.is_empty() {
                existing.state_diff = storage;
            } else {
                for (slot, val) in storage {
                    if let Some(slot_entry) = existing.state_diff.iter_mut().find(|(k, _)| *k == slot) {
                        slot_entry.1 = val;
                    } else {
                        existing.state_diff.push((slot, val));
                    }
                }
            }
        } else {
            let new_idx = out.len();
            out.push(WireMdbxAccountOverride {
                address: *addr,
                balance: acc_ov.balance,
                nonce: acc_ov.nonce,
                inline_code: acc_ov.code.clone(),
                code_bundle_id: None,
                state_clear: false,
                state_diff: storage,
            });
            addr_to_idx.insert(*addr, new_idx);
        }
    }
    // `base_r3a_overrides` was verified clean above and the loop strictly excludes `owner`,
    // `executor`, and every `forbidden_harness_addresses` entry, so `out` is guaranteed R-12 clean.
    Ok(out)
}

/// Source of executable template or explicit calls for a single cycle entering [`SizingEngine`].
#[derive(Debug, Clone)]
pub enum SizingCycleSource {
    /// Already compiled & validated parametric template (e.g. from `CycleTemplateCache`).
    CachedTemplate(Box<CachedCycleTemplate>),
    /// Compile lazily through `BackrunRouteCompiler` + 25-thread Single-Flight 6D
    /// `CycleTemplateCache`.
    CompileViaRouteCompiler {
        edge_ids: Vec<String>,
        funding_source: String,
        funding_id: Option<String>,
        action_adapter_id: String,
        profit_tail_edge_id: Option<String>,
        known_max_flash_amount: Option<U256>,
        known_max_flash_amount_weth: Option<U256>,
        amounts: Vec<U256>,
    },
    /// Explicit pre-built `(amount_in_raw, calldata)` trial calls (e.g. non-parametric or Claim).
    ExplicitCalls {
        edge_ids: Vec<String>,
        profit_token: Address,
        profit_to_weth_num: Option<BigUint>,
        profit_to_weth_den: Option<BigUint>,
        trials: Vec<(U256, Bytes)>,
    },
}

/// Single candidate cycle entering [`SizingEngine::size_cycles`].
#[derive(Debug, Clone)]
pub struct SizingCycleInput {
    pub cycle_index: u32,
    pub source: SizingCycleSource,
    /// Non-PropAMM write-conflict resource keys (`primary_pools ∪ extra_resource_pools`,
    /// strictly excluding read-only `edgeRec.resources`). When both `conflict_resources` and
    /// `prop_amm_legs` are empty and an `EdgeTopologyIndex` is provided on `SizingRequest`,
    /// populated automatically via `mev_graph_enum::econ_rules::collect_cycle_conflict_resources`.
    pub conflict_resources: Vec<String>,
    /// Directed PropAMM leg usages (`U2`: enables same-direction `<= 3` shared PropAMM packing
    /// and conflict-aware fine-search partner selection under mutually disjoint public pools).
    pub prop_amm_legs: Vec<PropAmmLegUsage>,
    pub dependencies: WaveDependencyVersions,
    pub pre_balance_slot: Option<U256>,
    pub gas_limit: Option<u64>,
    pub standalone_tx_gas_measured: bool,
    /// Optional explicit coarse grid overriding [`COARSE_WETH_AMOUNTS_WEI`].
    pub custom_coarse_amounts: Option<Vec<U256>>,
    pub per_cycle_overrides: Vec<WireMdbxAccountOverride>,
}

/// `C12.2B` / `C12.3C` priority-tier, stream-weight, and continuous-FIFO lane (`FastPath > DeepTail`)
/// execution context carried into R3a sizing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct R3aExecutionContext {
    pub priority_tier: ComputePriorityTier,
    pub stream_weight: u32,
    pub exec_lane_priority: u8,
}

impl Default for R3aExecutionContext {
    fn default() -> Self {
        Self {
            priority_tier: ComputePriorityTier::HighPriority,
            stream_weight: DEFAULT_STREAM_WEIGHT,
            exec_lane_priority: DEFAULT_EXEC_LANE_PRIORITY,
        }
    }
}

impl R3aExecutionContext {
    #[inline]
    pub fn new(priority_tier: ComputePriorityTier, stream_weight: u32) -> Self {
        Self {
            priority_tier,
            stream_weight: stream_weight.max(1),
            exec_lane_priority: DEFAULT_EXEC_LANE_PRIORITY,
        }
    }

    #[inline]
    pub const fn with_exec_lane_priority(mut self, exec_lane_priority: u8) -> Self {
        self.exec_lane_priority = normalize_exec_lane_priority(exec_lane_priority);
        self
    }

    #[inline]
    pub const fn fast_path(mut self) -> Self {
        self.exec_lane_priority = EXEC_LANE_FAST_PATH;
        self
    }

    #[inline]
    pub const fn deep_tail(mut self) -> Self {
        self.exec_lane_priority = EXEC_LANE_DEEP_TAIL;
        self
    }

    #[inline]
    pub fn for_source_and_stream(source: OpportunitySource, stream_name: &str) -> Self {
        let sched = crate::scheduler::shared_compute_scheduler();
        Self::new(
            sched.tier_for_opportunity(source),
            sched.stream_weights().weight_for(stream_name),
        )
    }
}

/// Mode controlling `run_full_coarse_grid` policy during incremental per-hop sizing (`C12.3C-2`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum R3aCoarseGridPolicy {
    /// Authoritative final seat list (`0..total_seats`): uses exact `P0-01`
    /// `c10_seat_run_full_coarse_grid(orig_idx, total_seats)`.
    AuthoritativeFinal,
    /// Intermediate hop (`hop < max_hops`): forces `run_full_coarse_grid = false` so every seat
    /// matches the `28`-seat (and non-tail `< 28`) coarse cache key with zero wasted REVM trials.
    IntermediateForceFalse,
}

/// Canonical per-hop R3a seat cache key (`C12.3C-2`), keyed by
/// `(canonical_cycle_route_key, run_full_coarse_grid)` so `P0-01` parity holds for all `1..=28`
/// final seat counts with zero duplicate REVM trials.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct R3aCompletedSeatKey {
    pub route_key: String,
    pub run_full_coarse_grid: bool,
}

/// Cached Stage 2 parabolic fine-refinement output for a completed `!had_timeout` seat.
#[derive(Debug, Clone)]
pub struct CachedFineResult {
    pub x_vertex: Option<U256>,
    pub fine_probes: Vec<U256>,
    pub fine_trials: Vec<SizingTrialRecord>,
}

/// Cached Stage 3 whale extrapolation + whale fine output for a completed `!had_timeout` seat.
#[derive(Debug, Clone)]
pub struct CachedWhaleResult {
    pub whale_triggered: bool,
    pub whale_eff_cap: Option<U256>,
    pub whale_probes: Vec<U256>,
    pub whale_trials: Vec<SizingTrialRecord>,
}

/// Cached completed (`!had_timeout`) R3a sizing entry reused across streaming hops `2..=6`
/// (caches ALL completed seats, including all-revert / coarse-rejected seats!).
#[derive(Debug, Clone)]
pub struct CompletedSeatEntry {
    pub coarse_trials: Vec<SizingTrialRecord>,
    pub coarse_pruned_stage: Option<WireMdbxR3aPrunedStage>,
    pub fine_cache: Option<CachedFineResult>,
    pub whale_with_fine_cache: Option<CachedWhaleResult>,
    pub whale_without_fine_cache: Option<CachedWhaleResult>,
}

impl CompletedSeatEntry {
    #[inline]
    fn is_full_grid_equivalent(&self) -> bool {
        !self.coarse_trials.is_empty() && self.coarse_trials.iter().all(|t| !t.not_run)
    }
}

/// Per-frame streaming R3a completed-seat cache shared across hops `2 -> 3 -> 4 -> 5 -> 6`
/// (`C12.3C-2`), eliminating duplicate REVM trials while preserving `0 wei` bit-exact final parity.
#[derive(Debug, Clone, Default)]
pub struct R3aPerHopSeatCache {
    pub completed: HashMap<R3aCompletedSeatKey, CompletedSeatEntry>,
    pub coarse_revm_dispatches: usize,
    pub coarse_cache_hits: usize,
    pub fine_revm_dispatches: usize,
    pub fine_cache_hits: usize,
    pub whale_revm_dispatches: usize,
    pub whale_cache_hits: usize,
}

impl R3aPerHopSeatCache {
    #[inline]
    pub fn contains_completed_route(&self, route_key: &str, run_full_coarse_grid: bool) -> bool {
        self.resolve_cached_key(route_key, run_full_coarse_grid)
            .is_some()
    }

    #[inline]
    fn resolve_cached_key(
        &self,
        route_key: &str,
        run_full_coarse_grid: bool,
    ) -> Option<R3aCompletedSeatKey> {
        let exact = R3aCompletedSeatKey {
            route_key: route_key.to_string(),
            run_full_coarse_grid,
        };
        if self.completed.contains_key(&exact) {
            return Some(exact);
        }
        if run_full_coarse_grid {
            let fallback = R3aCompletedSeatKey {
                route_key: route_key.to_string(),
                run_full_coarse_grid: false,
            };
            if self
                .completed
                .get(&fallback)
                .is_some_and(CompletedSeatEntry::is_full_grid_equivalent)
            {
                return Some(fallback);
            }
        }
        None
    }
}

/// Unified R3a sizing request shared by BlockScan, ALL 5 Swap Backrun modes, and Claim.
#[derive(Debug, Clone)]
pub struct SizingRequest {
    pub source: OpportunitySource,
    pub chain_id: u64,
    pub parent_hash: B256,
    pub compiler_authority_epoch: u64,
    pub target_env: WireTargetEnv,
    pub blob_base_fee: Option<u128>,
    pub executor_address: Address,
    pub owner_address: Address,
    pub base_r3a_overrides: Vec<WireMdbxAccountOverride>,
    pub forbidden_r2_harness_addresses: Vec<Address>,
    pub required_code_bundle_ids: Vec<WireBundleId>,
    pub cycles: Vec<SizingCycleInput>,
    pub deadline_ms: u64,
    pub cancel_flag: Arc<AtomicBool>,
}

impl SizingRequest {
    #[inline]
    pub fn is_cancelled_or_expired(&self, clock: &dyn RuntimeClock) -> bool {
        if self.cancel_flag.load(Ordering::Acquire) {
            return true;
        }
        self.deadline_ms > 0 && clock.now_unix_ms() >= self.deadline_ms
    }

    #[inline]
    fn remaining_budget_ms(&self, clock: &dyn RuntimeClock) -> Option<u64> {
        if self.deadline_ms == 0 {
            return None;
        }
        let now = clock.now_unix_ms();
        Some(self.deadline_ms.saturating_sub(now).max(1))
    }
}

/// Detailed record of a single simulated amount point.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SizingTrialRecord {
    pub amount_in_raw: U256,
    pub phase: SizingTrialPhase,
    pub ok: bool,
    pub status: bool,
    pub timed_out: bool,
    pub not_run: bool,
    pub gross_profit_negative: bool,
    pub gross_profit_abs: U256,
    pub gas_used: u64,
    pub pre_refund_inner_gas_used: Option<u64>,
    pub pre_balance: U256,
    pub post_balance: U256,
    pub evm_error: Option<String>,
}

/// Complete sizing output for a single cycle.
#[derive(Debug, Clone)]
pub struct SizedCycleReport {
    pub cycle_index: u32,
    pub edge_ids: Vec<String>,
    pub flash_token: Address,
    pub profit_token: Address,
    pub optimal_amount_in_raw: U256,
    pub gross_profit_raw: U256,
    pub gross_profit_weth: U256,
    pub gas_used: u64,
    pub pre_balance: U256,
    pub post_balance: U256,
    pub execute_calldata_hex: Option<String>,
    pub conflict_resources: Vec<String>,
    pub fine_selected: bool,
    pub x_vertex: Option<U256>,
    pub fine_probes: Vec<U256>,
    pub whale_triggered: bool,
    pub whale_eff_cap: Option<U256>,
    pub whale_probes: Vec<U256>,
    pub pruned_stage: Option<WireMdbxR3aPrunedStage>,
    pub trials: Vec<SizingTrialRecord>,
    pub candidate_result: Option<SizingCandidateResult>,
    pub settlement_input: Option<SettlementCandidateInput>,
}

/// Aggregate result returned by [`SizingEngine::size_cycles`].
#[derive(Debug, Clone)]
pub struct SizingOutcome {
    pub source: OpportunitySource,
    pub cancelled: bool,
    pub stale_tip: bool,
    pub elapsed_ms: u64,
    pub coarse_chunks_run: usize,
    pub fine_chunks_run: usize,
    pub whale_cycles_run: usize,
    pub template_cache_hits: usize,
    pub template_cache_misses: usize,
    pub fine_top_k_resolved: usize,
    pub selected_fine_cycle_indices: Vec<u32>,
    /// Executed trials observed across R3a coarse/fine/whale batches prior to cancellation (`C12.3A`).
    pub executed_trials_before_cancel: u32,
    /// Aggregated R3a CPU time (us) accrued before cancellation (`C12.3A`).
    pub pre_cancel_cpu_us: u64,
    /// Aggregated R3a CPU time (us) accrued after cancellation fired (`C12.3A`).
    pub post_cancel_cpu_us: u64,
    pub cycles: Vec<SizedCycleReport>,
    pub best_candidates: Vec<SizingCandidateResult>,
    pub settlement_inputs: Vec<SettlementCandidateInput>,
}

/// Pure-observability accumulator for executed trials and pre/post-cancel CPU across R3a batches (`C12.3A`).
#[derive(Debug, Clone, Copy, Default)]
struct R3aCancelObsAcc {
    executed_trials_before_cancel: u32,
    pre_cancel_cpu_us: u64,
    post_cancel_cpu_us: u64,
}

impl R3aCancelObsAcc {
    fn record_batch_response(&mut self, resp: &WireMdbxR3aResp, was_cancelled: bool) {
        let visible_executed: u32 = resp
            .cycles
            .iter()
            .flat_map(|c| c.trials.iter())
            .filter(|t| !t.not_run && !t.timed_out)
            .count()
            .try_into()
            .unwrap_or(u32::MAX);
        // C12.3A: Prefer authoritative `mev-revm` `WireMdbxR3aResp` cancel observability
        // (`executed_trials_before_cancel`, `pre_cancel_cpu_us`, `post_cancel_cpu_us`), which
        // remain populated even when a cancelled batch returns early with empty `cycles`.
        let batch_trials = if resp.executed_trials_before_cancel > 0 {
            resp.executed_trials_before_cancel
        } else {
            visible_executed
        };
        self.executed_trials_before_cancel = self
            .executed_trials_before_cancel
            .saturating_add(batch_trials);
        if resp.pre_cancel_cpu_us > 0 || resp.post_cancel_cpu_us > 0 {
            self.pre_cancel_cpu_us = self
                .pre_cancel_cpu_us
                .saturating_add(resp.pre_cancel_cpu_us);
            self.post_cancel_cpu_us = self
                .post_cancel_cpu_us
                .saturating_add(resp.post_cancel_cpu_us);
        } else {
            let batch_exec_us = if resp.exec_ms.is_finite() && resp.exec_ms > 0.0 {
                (resp.exec_ms * 1_000.0).round() as u64
            } else {
                0
            };
            if was_cancelled {
                self.post_cancel_cpu_us = self.post_cancel_cpu_us.saturating_add(batch_exec_us);
            } else {
                self.pre_cancel_cpu_us = self.pre_cancel_cpu_us.saturating_add(batch_exec_us);
            }
        }
    }
}

/// Combined outcome of [`SizingEngine::size_and_settle`].
#[derive(Debug, Clone)]
pub struct SizeAndSettleOutcome {
    pub sizing: SizingOutcome,
    pub settlement: Option<WaveSettlementOutcome>,
}

// ============================================================================
// Exact Fixed-Point U512 Parabolic Vertex & 4-Point Guided Probe Selector
// ============================================================================

#[inline]
fn u512_to_u256(v: U512) -> Option<U256> {
    let limbs = v.as_limbs();
    if limbs[4] != 0 || limbs[5] != 0 || limbs[6] != 0 || limbs[7] != 0 {
        None
    } else {
        Some(U256::from_limbs([limbs[0], limbs[1], limbs[2], limbs[3]]))
    }
}

#[inline]
fn mul_floor_div_u256(a: U256, num: U256, den: U256) -> Option<U256> {
    if den.is_zero() {
        return None;
    }
    u512_to_u256((U512::from(a) * U512::from(num)) / U512::from(den))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct SignedU256 {
    negative: bool,
    abs: U256,
}

impl SignedU256 {
    fn diff(pos: U256, sub: U256) -> Self {
        if pos >= sub {
            Self {
                negative: false,
                abs: pos - sub,
            }
        } else {
            Self {
                negative: true,
                abs: sub - pos,
            }
        }
    }

    #[inline]
    fn is_strictly_positive(&self) -> bool {
        !self.negative && !self.abs.is_zero()
    }
}

impl Ord for SignedU256 {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        match (self.negative, other.negative) {
            (false, true) => std::cmp::Ordering::Greater,
            (true, false) => std::cmp::Ordering::Less,
            (false, false) => self.abs.cmp(&other.abs),
            (true, true) => other.abs.cmp(&self.abs),
        }
    }
}

impl PartialOrd for SignedU256 {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

/// Exact 1e12 fixed-point concave parabolic vertex + interior peak profit estimator
/// matching `mev-revm` and Stage 0 `7C-v5` bit-for-bit.
pub fn estimate_parabolic_vertex_and_peak_u256(
    positives: &[(U256, U256)],
    cur_lo: U256,
    cur_hi: U256,
    cur_best: U256,
) -> Option<(U256, U256)> {
    if cur_hi <= cur_lo.saturating_add(U256::from(1u64))
        || cur_best.is_zero()
        || positives.len() < 2
    {
        return None;
    }
    let pos_best_idx = positives.iter().position(|(a, _)| *a == cur_best)?;
    let s = U512::from(R3A_PARABOLIC_SCALE);
    let s_sq = s * s;
    let two = U512::from(2u64);

    // Case 1: 3-point interior parabola bracketing `pos_best_idx`.
    if pos_best_idx > 0 && pos_best_idx + 1 < positives.len() {
        let (x0, y0) = positives[pos_best_idx - 1];
        let (x1, y1) = positives[pos_best_idx];
        let (x2, y2) = positives[pos_best_idx + 1];
        let x0w = U512::from(x0);
        let x1w = U512::from(x1);
        let x2w = U512::from(x2);
        let y0w = U512::from(y0);
        let y1w = U512::from(y1);
        let y2w = U512::from(y2);
        if x1w > x0w && x2w > x1w && y1w > U512::ZERO {
            let dx0 = ((x1w - x0w) * s) / x2w;
            let dx2 = ((x2w - x1w) * s) / x2w;
            let dy10 = s.saturating_sub((y0w * s) / y1w);
            let dy12 = s.saturating_sub((y2w * s) / y1w);
            let denom = two * (dx0 * dy12 + dx2 * dy10);
            if denom > s {
                let term_a = dx0 * dx0 * dy12;
                let term_b = dx2 * dx2 * dy10;
                let x1s = (x1w * s) / x2w;
                let (diff_t, delta, cand_w) = if term_a >= term_b {
                    let diff_t = term_a - term_b;
                    let delta = (diff_t + denom / two) / denom;
                    let cw = if x1s > delta {
                        Some((x2w * (x1s - delta)) / s)
                    } else {
                        None
                    };
                    (diff_t, delta, cw)
                } else {
                    let diff_t = term_b - term_a;
                    let delta = (diff_t + denom / two) / denom;
                    (diff_t, delta, Some((x2w * (x1s + delta)) / s))
                };
                if let Some(cw) = cand_w {
                    if let Some(cand) = u512_to_u256(cw) {
                        if cand > cur_lo && cand < cur_hi {
                            let extra_den = two * dx0 * dx2 * (dx0 + dx2) * s;
                            let y_peak = if !extra_den.is_zero() {
                                y1w.checked_mul(diff_t)
                                    .and_then(|v| v.checked_mul(delta))
                                    .and_then(|num| u512_to_u256(num / extra_den))
                                    .map(|extra| y1.saturating_add(extra))
                                    .unwrap_or(y1)
                            } else {
                                y1
                            };
                            return Some((cand, y_peak.max(y1)));
                        }
                    }
                }
            }
        }
    }

    // Case 2: Zero-anchored AMM parabola through `(0, 0), (x1, y1), (x2, y2)`.
    let ((x1, y1), (x2, y2)) = if pos_best_idx > 0 {
        (positives[pos_best_idx - 1], positives[pos_best_idx])
    } else {
        (positives[0], positives[1])
    };
    let scale_y = y1.max(y2);
    if x1.is_zero() || x2 <= x1 || scale_y.is_zero() {
        return None;
    }
    let x1w = U512::from(x1);
    let x2w = U512::from(x2);
    let y1w = U512::from(y1);
    let y2w = U512::from(y2);
    let syw = U512::from(scale_y);

    let x1s = (x1w * s) / x2w;
    if x1s > U512::ZERO && x1s < s {
        let y1s = (y1w * s) / syw;
        let y2s = (y2w * s) / syw;
        let term_a = y1s * s;
        let term_b = y2s * x1s;
        if term_a > term_b + x1s {
            let denom = two * (term_a - term_b);
            let num2 = y1s * s_sq - y2s * (x1s * x1s);
            let delta = (num2 + denom / two) / denom;
            let cand_w = (x2w * delta) / s;
            if let Some(cand) = u512_to_u256(cand_w) {
                if cand > cur_lo && cand < cur_hi {
                    let y_den = two * s_sq * x1s * (s - x1s);
                    let y_peak = if !y_den.is_zero() {
                        syw.checked_mul(num2)
                            .and_then(|v| v.checked_mul(delta))
                            .and_then(|num| u512_to_u256(num / y_den))
                            .unwrap_or(scale_y)
                    } else {
                        scale_y
                    };
                    return Some((cand, y_peak.max(scale_y)));
                }
            }
        }
    }
    None
}

/// Signed zero-anchored parabola when 1 positive coarse point is followed by a clean non-positive point.
pub fn estimate_signed_zero_anchored_peak_u256(
    x1: U256,
    y1: U256,
    x2: U256,
    neg_y2_abs: U256,
    cur_lo: U256,
    cur_hi: U256,
) -> Option<(U256, U256)> {
    if cur_hi <= cur_lo.saturating_add(U256::from(1u64))
        || x1.is_zero()
        || y1.is_zero()
        || x2 <= x1
    {
        return None;
    }
    let scale_y = y1.max(neg_y2_abs);
    if scale_y.is_zero() {
        return None;
    }
    let s = U512::from(R3A_PARABOLIC_SCALE);
    let s_sq = s * s;
    let two = U512::from(2u64);
    let x1w = U512::from(x1);
    let x2w = U512::from(x2);
    let y1w = U512::from(y1);
    let y2w = U512::from(neg_y2_abs);
    let syw = U512::from(scale_y);

    let x1s = (x1w * s) / x2w;
    if x1s == U512::ZERO || x1s >= s {
        return None;
    }
    let y1s = (y1w * s) / syw;
    if y1s < U512::from(1_000u64) {
        return None;
    }
    let y2n = (y2w * s) / syw;
    let denom = two * (y1s * s + y2n * x1s);
    if denom == U512::ZERO {
        return None;
    }
    let num2 = y1s * s_sq + y2n * (x1s * x1s);
    let delta = (num2 + denom / two) / denom;
    let cand = u512_to_u256((x2w * delta) / s)?;
    if cand > cur_lo && cand < cur_hi {
        let y_den = two * s_sq * x1s * (s - x1s);
        let y_peak = if !y_den.is_zero() {
            syw.checked_mul(num2)
                .and_then(|v| v.checked_mul(delta))
                .and_then(|num| u512_to_u256(num / y_den))
                .unwrap_or(y1)
        } else {
            y1
        };
        return Some((cand, y_peak.max(y1)));
    }
    None
}

/// Parabolic-guided + parallel-section 4-point fine-probe selector (exact match to `mev-revm`
/// and Stage 0 `7C-v5`).
pub fn select_parabolic_guided_probes_u256(
    positives: &[(U256, U256)],
    evaluated: &HashSet<U256>,
    cur_lo: U256,
    cur_hi: U256,
    cur_best: U256,
    fine_count: usize,
    vertex_override: Option<U256>,
) -> (Option<U256>, Vec<U256>) {
    if fine_count == 0 || cur_hi <= cur_lo.saturating_add(U256::from(1u64)) {
        return (None, Vec::new());
    }
    let mut chosen = Vec::with_capacity(fine_count);
    let try_add = |x: U256, chosen: &mut Vec<U256>| {
        if x > cur_lo
            && x < cur_hi
            && !evaluated.contains(&x)
            && !chosen.contains(&x)
            && chosen.len() < fine_count
        {
            chosen.push(x);
        }
    };

    let wide_right = U512::from(cur_hi) >= U512::from(cur_best) * U512::from(4u64);
    let hi_is_positive = positives.iter().any(|(a, _)| *a == cur_hi);
    let best_is_highest_positive = positives.last().is_some_and(|(a, _)| *a == cur_best);
    let x_vertex = vertex_override
        .filter(|&v| v > cur_lo && v < cur_hi)
        .or_else(|| {
            estimate_parabolic_vertex_and_peak_u256(positives, cur_lo, cur_hi, cur_best)
                .map(|(v, _)| v)
        });

    if let Some(v) = x_vertex {
        try_add(v, &mut chosen);
        if let Some(v_lo) = mul_floor_div_u256(v, U256::from(88u64), U256::from(100u64)) {
            try_add(v_lo, &mut chosen);
        }
        // C14.4 (`26738058 seq=1119`): When `cur_hi` is a wide revert cliff (`!hi_is_positive`
        // && `wide_right`) and parabolic `v` sits far above `1.45 * cur_best`, replace the
        // riskiest upper-wing probe (`1.12 * v`, closest to the revert cliff) with a geometric
        // near-right cliff probe (`1.45 * cur_best`) at ZERO extra REVM trials!
        let near_right_cliff = if !hi_is_positive && wide_right && v > cur_best {
            mul_floor_div_u256(cur_best, U256::from(145u64), U256::from(100u64)).filter(|&nr| {
                nr > cur_best
                    && nr < cur_hi
                    && U512::from(v) * U512::from(100u64) > U512::from(nr) * U512::from(115u64)
            })
        } else {
            None
        };
        if let Some(nr) = near_right_cliff {
            try_add(nr, &mut chosen);
        } else if let Some(v_hi) = mul_floor_div_u256(v, U256::from(112u64), U256::from(100u64)) {
            try_add(v_hi, &mut chosen);
        }
        if v < cur_best && cur_hi > cur_best {
            let right_span = cur_hi - cur_best;
            let step = if wide_right {
                right_span / U256::from(6u64)
            } else {
                right_span / U256::from(3u64)
            };
            try_add(cur_best.saturating_add(step), &mut chosen);
        } else if cur_best > cur_lo {
            let left_span = cur_best - cur_lo;
            try_add(
                cur_lo.saturating_add(left_span / U256::from(2u64)),
                &mut chosen,
            );
        }
    } else if cur_lo < cur_best && cur_best < cur_hi && wide_right && fine_count >= 4 {
        if positives.len() == 1 && !hi_is_positive {
            let left_span = cur_best - cur_lo;
            let right_span = cur_hi - cur_best;
            try_add(
                cur_lo.saturating_add(left_span / U256::from(2u64)),
                &mut chosen,
            );
            try_add(
                cur_best.saturating_add(right_span / U256::from(8u64)),
                &mut chosen,
            );
            try_add(
                cur_best.saturating_add(right_span / U256::from(4u64)),
                &mut chosen,
            );
            if let Some(s7) = mul_floor_div_u256(right_span, U256::from(7u64), U256::from(16u64)) {
                try_add(cur_best.saturating_add(s7), &mut chosen);
            }
        } else if !hi_is_positive && best_is_highest_positive && positives.len() >= 2 {
            // Profit rose monotonically into a wide revert cliff (`cur_hi >= 4 * cur_best`):
            // devote 1 probe left + 3 right probes including `1.45 * cur_best` (zero extra trials!).
            let left_span = cur_best - cur_lo;
            let right_span = cur_hi - cur_best;
            try_add(
                cur_lo.saturating_add(left_span / U256::from(2u64)),
                &mut chosen,
            );
            if let Some(nr) = mul_floor_div_u256(cur_best, U256::from(145u64), U256::from(100u64)) {
                try_add(nr, &mut chosen);
            }
            try_add(
                cur_best.saturating_add(right_span / U256::from(6u64)),
                &mut chosen,
            );
            try_add(
                cur_best.saturating_add(right_span / U256::from(2u64)),
                &mut chosen,
            );
        }
    }

    if chosen.len() < fine_count {
        if cur_lo < cur_best && cur_best < cur_hi && fine_count >= 4 {
            let left_span = cur_best - cur_lo;
            let right_span = cur_hi - cur_best;
            if !hi_is_positive && best_is_highest_positive && !wide_right && positives.len() >= 2 {
                // Tight revert cliff right above a monotonically rising optimum (e.g. `2x` upper
                // extension reverted): probe `left/2` + `(right/3, right/2, 2*right/3)`.
                try_add(
                    cur_lo.saturating_add(left_span / U256::from(2u64)),
                    &mut chosen,
                );
                try_add(
                    cur_best.saturating_add(right_span / U256::from(3u64)),
                    &mut chosen,
                );
                try_add(
                    cur_best.saturating_add(right_span / U256::from(2u64)),
                    &mut chosen,
                );
                if let Some(r2) = mul_floor_div_u256(right_span, U256::from(2u64), U256::from(3u64))
                {
                    try_add(cur_best.saturating_add(r2), &mut chosen);
                }
            } else {
                try_add(
                    cur_lo.saturating_add(left_span / U256::from(3u64)),
                    &mut chosen,
                );
                if let Some(l2) = mul_floor_div_u256(left_span, U256::from(2u64), U256::from(3u64))
                {
                    try_add(cur_lo.saturating_add(l2), &mut chosen);
                }
                if wide_right {
                    try_add(
                        cur_best.saturating_add(right_span / U256::from(6u64)),
                        &mut chosen,
                    );
                    try_add(
                        cur_best.saturating_add(right_span / U256::from(2u64)),
                        &mut chosen,
                    );
                } else {
                    try_add(
                        cur_best.saturating_add(right_span / U256::from(3u64)),
                        &mut chosen,
                    );
                    if let Some(r2) =
                        mul_floor_div_u256(right_span, U256::from(2u64), U256::from(3u64))
                    {
                        try_add(cur_best.saturating_add(r2), &mut chosen);
                    }
                }
            }
        }
        if chosen.len() < fine_count {
            let span = cur_hi - cur_lo;
            let parts = U256::from((fine_count + 1) as u64);
            for k in 1..=fine_count {
                if chosen.len() >= fine_count {
                    break;
                }
                if let Some(step) = mul_floor_div_u256(span, U256::from(k as u64), parts) {
                    try_add(cur_lo.saturating_add(step), &mut chosen);
                }
            }
        }
        if chosen.len() < fine_count
            && (cur_hi - cur_lo) <= U256::from((fine_count * 4 + 4) as u64)
        {
            let mut x = cur_lo.saturating_add(U256::from(1u64));
            while x < cur_hi && chosen.len() < fine_count {
                try_add(x, &mut chosen);
                x = x.saturating_add(U256::from(1u64));
            }
        }
    }

    (x_vertex, chosen)
}

// ============================================================================
// Conflict-Aware Fine-Search Selection (Top 3 + up to 3 Disjoint Partners)
// ============================================================================

/// Candidate descriptor entering conflict-aware fine selection.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FineSelectionCandidate {
    pub index: usize,
    pub conflict_resources: Vec<String>,
    pub prop_amm_legs: Vec<PropAmmLegUsage>,
}

/// Lossless conflict-aware fine-search selector (`0x16` multi-cycle pack preserving, U2-aware):
/// - Resolves `fine_top_k` via `mev_graph_enum::econ_rules::resolve_r3a_fine_top_k`;
/// - When `fine_top_k <= 3` or no candidate carries conflict/PropAMM metadata, selects `..fine_top_k`;
/// - Otherwise ALWAYS selects overall Top 3 candidates (`rank < 3`), PLUS greedily selects up to
///   3 pack-compatible partners for Rank #1 (and up to 3 for Rank #2 if its conflict/PropAMM
///   signature differs from Rank #1) within `rank < fine_top_k` using [`PackCompatibilityLedger`]
///   (mutually disjoint public pools + up to `MAX_SHARED_PROP_AMM_PACK = 3` same-direction PropAMM)!
pub fn select_conflict_aware_fine_candidates(
    sorted_candidates: &[FineSelectionCandidate],
    multi_cycle_packing_enabled: bool,
    requested_fine_top_k: Option<usize>,
) -> (usize, Vec<usize>) {
    let fine_top_k = resolve_r3a_fine_top_k(multi_cycle_packing_enabled, requested_fine_top_k);
    if fine_top_k == 0 || sorted_candidates.is_empty() {
        return (fine_top_k, Vec::new());
    }
    let pool_cap = fine_top_k.min(sorted_candidates.len());
    let top_slice = &sorted_candidates[..pool_cap];
    let has_conflict_meta = top_slice
        .iter()
        .any(|c| !c.conflict_resources.is_empty() || !c.prop_amm_legs.is_empty());
    if fine_top_k <= 3 || !has_conflict_meta {
        return (fine_top_k, top_slice.iter().map(|c| c.index).collect());
    }

    let mut selected = Vec::with_capacity(top_slice.len().min(9));
    let mut selected_set = HashSet::with_capacity(top_slice.len().min(9));
    let mut push_unique = |idx: usize| {
        if selected_set.insert(idx) {
            selected.push(idx);
        }
    };

    for cand in top_slice.iter().take(3) {
        push_unique(cand.index);
    }

    let mut add_pack_partners = |anchor_pos: usize| {
        let mut ledger = PackCompatibilityLedger::new();
        let anchor = &top_slice[anchor_pos];
        if !ledger.try_admit(&anchor.conflict_resources, &anchor.prop_amm_legs, None) {
            return;
        }
        let mut partners_added = 0usize;
        for (pos, cand) in top_slice.iter().enumerate() {
            if pos == anchor_pos {
                continue;
            }
            if !ledger.try_admit(&cand.conflict_resources, &cand.prop_amm_legs, None) {
                continue;
            }
            push_unique(cand.index);
            partners_added += 1;
            if partners_added >= 3 {
                break;
            }
        }
    };

    add_pack_partners(0);
    if top_slice.len() >= 2 {
        let r1_set: HashSet<&str> = top_slice[0]
            .conflict_resources
            .iter()
            .map(String::as_str)
            .collect();
        let r2_set: HashSet<&str> = top_slice[1]
            .conflict_resources
            .iter()
            .map(String::as_str)
            .collect();
        if r1_set != r2_set || top_slice[0].prop_amm_legs != top_slice[1].prop_amm_legs {
            add_pack_partners(1);
        }
    }

    (fine_top_k, selected)
}

/// Builds the sorted positive coarse trial grid for a cycle, capped to `max_amount_in` and `u128::MAX`
/// when 16-byte patch offsets are present.
pub fn build_coarse_amounts_for_cycle(
    is_weth: bool,
    max_amount_in: Option<U256>,
    has_16b_offsets: bool,
    custom_coarse_amounts: Option<&[U256]>,
) -> Vec<U256> {
    let mut cap = max_amount_in.filter(|m| !m.is_zero()).unwrap_or(U256::MAX);
    if has_16b_offsets {
        cap = cap.min(U256::from(u128::MAX));
    }
    let raw: Vec<U256> = if let Some(custom) = custom_coarse_amounts {
        custom.to_vec()
    } else if is_weth {
        COARSE_WETH_AMOUNTS_WEI.iter().map(|&v| U256::from(v)).collect()
    } else if cap < U256::MAX && cap >= U256::from(64u64) {
        vec![
            (cap / U256::from(6400u64)).max(U256::from(1u64)),
            (cap / U256::from(1000u64)).max(U256::from(1u64)),
            (cap / U256::from(180u64)).max(U256::from(1u64)),
            (cap / U256::from(32u64)).max(U256::from(1u64)),
            (cap / U256::from(6u64)).max(U256::from(1u64)),
            cap,
        ]
    } else {
        COARSE_WETH_AMOUNTS_WEI.iter().map(|&v| U256::from(v)).collect()
    };

    let mut set = BTreeSet::new();
    for amt in raw {
        if !amt.is_zero() && amt <= cap {
            set.insert(amt);
        }
    }
    if set.is_empty() && !cap.is_zero() && cap < U256::MAX {
        set.insert(cap);
    }
    set.into_iter().collect()
}

// ============================================================================
// Internal Prepared Cycle Representation & Helpers
// ============================================================================

fn format_funding_provider_key(funding_source: &str, funding_id: Option<&str>) -> Option<String> {
    let src = funding_source.trim();
    if src.is_empty() {
        return None;
    }
    match funding_id.map(str::trim).filter(|s| !s.is_empty()) {
        Some(id) => Some(format!(
            "{}:{}",
            src.to_ascii_lowercase(),
            id.to_ascii_lowercase()
        )),
        None => Some(src.to_ascii_lowercase()),
    }
}

struct PreparedSizingCycle {
    cycle_index: u32,
    edge_ids: Vec<String>,
    profit_token: Address,
    profit_to_weth_num: Option<BigUint>,
    profit_to_weth_den: Option<BigUint>,
    conflict_resources: Vec<String>,
    prop_amm_legs: Vec<PropAmmLegUsage>,
    flashloan_provider_key: Option<String>,
    flash_token: Address,
    max_flash_amount: Option<U256>,
    dependencies: WaveDependencyVersions,
    pre_balance_slot: Option<U256>,
    gas_limit: u64,
    standalone_tx_gas_measured: bool,
    per_cycle_overrides: Vec<WireMdbxAccountOverride>,
    template: Option<PreparedTemplateBody>,
    explicit_trials: Option<Vec<(U256, Bytes)>>,
    coarse_amounts: Vec<U256>,
    max_amount_in: Option<U256>,
}

struct PreparedTemplateBody {
    template_bytes: Vec<u8>,
    p16: Vec<u32>,
    p32: Vec<u32>,
    min32: Vec<u32>,
}

impl PreparedTemplateBody {
    fn patch_hex(&self, amount_in: U256) -> Option<String> {
        let p16: Vec<usize> = self.p16.iter().map(|&x| x as usize).collect();
        let p32: Vec<usize> = self.p32.iter().map(|&x| x as usize).collect();
        let m32: Vec<usize> = self.min32.iter().map(|&x| x as usize).collect();
        let bytes = patch_cycle_template_bytes(&self.template_bytes, amount_in, &p16, &p32, &m32, None)?;
        Some(format!("0x{}", hex::encode(&bytes)))
    }
}

/// Computes the C11 flat-batch execution order for coarse R3a sizing:
/// - Keeps Seats `0..4.min(n)` FIRST in original priority order (so incumbent + top-spread 2-hop
///   seats ALWAYS finish first even if cancelled mid-R3a!);
/// - LPT-sorts ONLY remaining seats `4..n` descending by hop count (`edge_ids.len()`), tie-breaking
///   deterministically by original seat index so 6-hop stragglers start early with zero tail stalls.
pub fn build_top4_lpt_seat_order(hop_counts: &[usize]) -> Vec<usize> {
    let n = hop_counts.len();
    let mut order: Vec<usize> = (0..n).collect();
    if n > 4 {
        order[4..].sort_by(|&a, &b| hop_counts[b].cmp(&hop_counts[a]).then_with(|| a.cmp(&b)));
    }
    order
}

#[derive(PartialEq, Eq)]
struct HashableAccountOverrides<'a>(&'a [WireMdbxAccountOverride]);

impl Hash for HashableAccountOverrides<'_> {
    fn hash<H: Hasher>(&self, state: &mut H) {
        self.0.len().hash(state);
        for ov in self.0 {
            ov.address.hash(state);
            ov.balance.hash(state);
            ov.nonce.hash(state);
            ov.inline_code.hash(state);
            match &ov.code_bundle_id {
                None => 0u8.hash(state),
                Some(WireBundleId::Hash(h)) => {
                    1u8.hash(state);
                    h.hash(state);
                }
                Some(WireBundleId::Text(s)) => {
                    2u8.hash(state);
                    s.hash(state);
                }
            }
            ov.state_clear.hash(state);
            ov.state_diff.hash(state);
        }
    }
}

#[derive(PartialEq, Eq, Hash)]
enum R3aExecBodyDedupKey<'a> {
    InlineTemplate {
        template_bytes: &'a [u8],
        p16: &'a [u32],
        p32: &'a [u32],
        min32: &'a [u32],
        amounts: &'a [U256],
    },
    ExplicitCalls(&'a [(U256, Bytes)]),
    Empty,
}

/// Exact byte-for-byte EVM execution identity key for lossless cross-seat deduplication (`C11`).
///
/// Two seats sharing an identical `R3aExecDedupKey` execute the exact same deterministic EVM
/// transactions against the exact same immutable `(parent_hash, target_env, base_r3a_overrides)`
/// snapshot, producing bit-for-bit identical `WireMdbxR3aTrialOutcome`s (`0 wei` exact) while
/// preserving every seat's distinct `cycle_index`, `edge_ids`, `conflict_resources`,
/// `prop_amm_legs`, and `dependencies`!
#[derive(PartialEq, Eq, Hash)]
struct R3aExecDedupKey<'a> {
    body: R3aExecBodyDedupKey<'a>,
    profit_token: Address,
    pre_balance_slot: Option<U256>,
    gas_limit: u64,
    gas_price: u64,
    value: U256,
    max_amount_in: Option<U256>,
    per_cycle_overrides: HashableAccountOverrides<'a>,
    /// `P0-01`: Seats whose coarse scan mode differs (`run_full_coarse_grid`) MUST NOT deduplicate!
    run_full_coarse_grid: bool,
}

impl<'a> R3aExecDedupKey<'a> {
    fn for_coarse(
        p: &'a PreparedSizingCycle,
        base_fee_per_gas: u64,
        run_full_coarse_grid: bool,
    ) -> Self {
        let body = if let Some(ref tpl) = p.template {
            R3aExecBodyDedupKey::InlineTemplate {
                template_bytes: tpl.template_bytes.as_slice(),
                p16: tpl.p16.as_slice(),
                p32: tpl.p32.as_slice(),
                min32: tpl.min32.as_slice(),
                amounts: p.coarse_amounts.as_slice(),
            }
        } else if let Some(ref calls) = p.explicit_trials {
            R3aExecBodyDedupKey::ExplicitCalls(calls.as_slice())
        } else {
            R3aExecBodyDedupKey::Empty
        };
        Self {
            body,
            profit_token: p.profit_token,
            pre_balance_slot: p.pre_balance_slot,
            gas_limit: p.gas_limit,
            gas_price: base_fee_per_gas,
            value: U256::ZERO,
            max_amount_in: p.coarse_amounts.last().copied(),
            per_cycle_overrides: HashableAccountOverrides(p.per_cycle_overrides.as_slice()),
            run_full_coarse_grid,
        }
    }

    fn for_fine(
        p: &'a PreparedSizingCycle,
        probes: &'a [U256],
        base_fee_per_gas: u64,
    ) -> Self {
        let body = if let Some(ref tpl) = p.template {
            R3aExecBodyDedupKey::InlineTemplate {
                template_bytes: tpl.template_bytes.as_slice(),
                p16: tpl.p16.as_slice(),
                p32: tpl.p32.as_slice(),
                min32: tpl.min32.as_slice(),
                amounts: probes,
            }
        } else if let Some(ref calls) = p.explicit_trials {
            R3aExecBodyDedupKey::ExplicitCalls(calls.as_slice())
        } else {
            R3aExecBodyDedupKey::Empty
        };
        Self {
            body,
            profit_token: p.profit_token,
            pre_balance_slot: p.pre_balance_slot,
            gas_limit: p.gas_limit,
            gas_price: base_fee_per_gas,
            value: U256::ZERO,
            max_amount_in: p.max_amount_in,
            per_cycle_overrides: HashableAccountOverrides(p.per_cycle_overrides.as_slice()),
            run_full_coarse_grid: false,
        }
    }
}

/// Exact `C10` 4-seat chunk tail parity predicate (`P0-01`):
/// In `C10` (`coarse_chunk_size = 4`), a seat at `orig_idx` ran with `run_full_coarse_grid = true`
/// iff its 4-seat chunk `[chunk_start .. min(chunk_start + 4, total_seats))` had length `<= 2`.
#[inline]
pub(crate) fn c10_seat_run_full_coarse_grid(orig_idx: usize, total_seats: usize) -> bool {
    let c10_chunk_start = (orig_idx / 4) * 4;
    let c10_chunk_len = (c10_chunk_start + 4).min(total_seats) - c10_chunk_start;
    c10_chunk_len <= 2
}

fn convert_trial_outcome(
    out: &WireMdbxR3aTrialOutcome,
    phase: SizingTrialPhase,
) -> SizingTrialRecord {
    let amount_in_raw = match &out.amount {
        WireR3aAmount::U256(a) => *a,
        WireR3aAmount::Text(s) => s
            .strip_prefix("0x")
            .and_then(|h| U256::from_str_radix(h, 16).ok())
            .or_else(|| U256::from_str_radix(s, 10).ok())
            .unwrap_or(U256::ZERO),
    };
    let (
        status,
        gross_profit_negative,
        gross_profit_abs,
        gas_used,
        pre_refund_inner_gas_used,
        pre_balance,
        post_balance,
    ) = match out.exec.as_ref() {
        Some(ex) => (
            ex.status_ok,
            ex.gross_profit_negative,
            ex.gross_profit_abs,
            ex.gas_used,
            ex.pre_refund_inner_gas_used,
            ex.pre_balance,
            ex.post_balance,
        ),
        None => (false, false, U256::ZERO, 0, None, U256::ZERO, U256::ZERO),
    };
    SizingTrialRecord {
        amount_in_raw,
        phase,
        ok: out.ok,
        status,
        timed_out: out.timed_out,
        not_run: out.not_run,
        gross_profit_negative,
        gross_profit_abs,
        gas_used,
        pre_refund_inner_gas_used,
        pre_balance,
        post_balance,
        evm_error: out.evm_error.clone(),
    }
}

fn is_positive_trial(t: &SizingTrialRecord) -> bool {
    t.ok && t.status && !t.timed_out && !t.not_run && !t.gross_profit_negative && !t.gross_profit_abs.is_zero()
}

fn is_clean_non_positive_trial(t: &SizingTrialRecord) -> bool {
    t.ok && t.status && !t.timed_out && !t.not_run && (t.gross_profit_negative || t.gross_profit_abs.is_zero())
}

fn value_profit_in_weth(
    profit_token: Address,
    weth_address: Address,
    raw_profit: U256,
    num: Option<&BigUint>,
    den: Option<&BigUint>,
) -> U256 {
    if raw_profit.is_zero() {
        return U256::ZERO;
    }
    if profit_token == weth_address {
        return raw_profit;
    }
    let (Some(n), Some(d)) = (num, den) else {
        return U256::ZERO;
    };
    if d == &BigUint::from(0u8) {
        return U256::ZERO;
    }
    let raw_bi = u256_to_bigint(raw_profit);
    let valued = (raw_bi * BigInt::from(n.clone())) / BigInt::from(d.clone());
    bigint_to_u256_checked(&valued).unwrap_or(U256::ZERO)
}

/// Computes signed net profit in WETH (or raw profit units when no WETH conversion ratio is
/// supplied) for adaptive upper-wall monotonic-rise gating (`C14.4` `R3-P0-4`).
fn trial_net_profit_signed(
    tr: &SizingTrialRecord,
    profit_token: Address,
    weth_address: Address,
    profit_to_weth_num: Option<&BigUint>,
    profit_to_weth_den: Option<&BigUint>,
    base_fee_per_gas: u64,
) -> SignedU256 {
    if !is_positive_trial(tr) {
        return SignedU256 {
            negative: true,
            abs: U256::from(tr.gas_used).saturating_mul(U256::from(base_fee_per_gas)),
        };
    }
    let can_value_weth = profit_token == weth_address
        || (profit_to_weth_num.is_some()
            && profit_to_weth_den.is_some_and(|d| d != &BigUint::from(0u8)));
    if can_value_weth {
        let gross_weth = value_profit_in_weth(
            profit_token,
            weth_address,
            tr.gross_profit_abs,
            profit_to_weth_num,
            profit_to_weth_den,
        );
        let gas_cost = U256::from(tr.gas_used).saturating_mul(U256::from(base_fee_per_gas));
        SignedU256::diff(gross_weth, gas_cost)
    } else {
        SignedU256 {
            negative: false,
            abs: tr.gross_profit_abs,
        }
    }
}

/// Pure planner for bounded adaptive upper-wall sizing extension (`C14.4` `R3-P0-4`).
///
/// Triggers ONLY when the highest evaluated probe point `a_max` is strictly best AND strictly
/// rising over the previous evaluated point `a_prev` (`net(a_max) > net(a_prev)` with
/// `net(a_max) > 0` and `gross(a_max) > gross(a_prev) > 0`), guaranteeing **ZERO extra REVM
/// trials** on frames where profit peaks below `a_max`. Returns `(Some(upper_cap), steps)` with
/// up to [`ADAPTIVE_UPPER_MAX_DOUBLING_STEPS`] (`2`) doubling steps (`2x`, `4x`), capped at
/// `effective_cap` and `256 WETH` (or `4x` non-WETH equivalent ceiling).
#[allow(clippy::too_many_arguments)]
pub fn plan_adaptive_upper_extension_steps(
    trials: &[SizingTrialRecord],
    flash_token: Address,
    profit_token: Address,
    weth_address: Address,
    profit_to_weth_num: Option<&BigUint>,
    profit_to_weth_den: Option<&BigUint>,
    base_fee_per_gas: u64,
    effective_cap: Option<U256>,
) -> (Option<U256>, Vec<U256>) {
    let mut by_amt: BTreeMap<U256, &SizingTrialRecord> = BTreeMap::new();
    for tr in trials {
        if tr.not_run || tr.timed_out || tr.amount_in_raw.is_zero() {
            continue;
        }
        by_amt
            .entry(tr.amount_in_raw)
            .and_modify(|prev| {
                if is_positive_trial(tr)
                    && (!is_positive_trial(prev) || tr.gross_profit_abs > prev.gross_profit_abs)
                {
                    *prev = tr;
                }
            })
            .or_insert(tr);
    }
    if by_amt.len() < 2 {
        return (None, Vec::new());
    }

    let mut best_amt = U256::ZERO;
    let mut best_gross = U256::ZERO;
    for (&amt, &tr) in &by_amt {
        if is_positive_trial(tr) && tr.gross_profit_abs > best_gross {
            best_gross = tr.gross_profit_abs;
            best_amt = amt;
        }
    }
    if best_gross.is_zero() {
        return (None, Vec::new());
    }

    let mut rev = by_amt.iter().rev();
    let Some((&a_max, &tr_max)) = rev.next() else {
        return (None, Vec::new());
    };
    let Some((&_a_prev, &tr_prev)) = rev.next() else {
        return (None, Vec::new());
    };

    // Must peak at the upper wall `a_max` and strictly rise from positive `a_prev` to net-positive `a_max`.
    if best_amt != a_max
        || !is_positive_trial(tr_max)
        || !is_positive_trial(tr_prev)
        || tr_max.gross_profit_abs <= tr_prev.gross_profit_abs
    {
        return (None, Vec::new());
    }
    let net_max = trial_net_profit_signed(
        tr_max,
        profit_token,
        weth_address,
        profit_to_weth_num,
        profit_to_weth_den,
        base_fee_per_gas,
    );
    let net_prev = trial_net_profit_signed(
        tr_prev,
        profit_token,
        weth_address,
        profit_to_weth_num,
        profit_to_weth_den,
        base_fee_per_gas,
    );
    if !net_max.is_strictly_positive() || net_max <= net_prev {
        return (None, Vec::new());
    }

    let quad_max = a_max.saturating_mul(U256::from(4u64));
    let safe_max = if flash_token == weth_address {
        quad_max.min(U256::from(ADAPTIVE_UPPER_SAFE_MAX_WETH_WEI))
    } else {
        quad_max
    };
    let upper_cap = match effective_cap.filter(|m| !m.is_zero()) {
        Some(cap) => cap.min(safe_max),
        None => safe_max,
    };
    if upper_cap <= a_max {
        return (None, Vec::new());
    }

    let mut steps = Vec::with_capacity(ADAPTIVE_UPPER_MAX_DOUBLING_STEPS);
    let mut cur = a_max;
    for _ in 0..ADAPTIVE_UPPER_MAX_DOUBLING_STEPS {
        let next = cur.saturating_mul(U256::from(2u64)).min(upper_cap);
        if next <= cur {
            break;
        }
        steps.push(next);
        cur = next;
        if cur >= upper_cap {
            break;
        }
    }
    if steps.is_empty() {
        (None, Vec::new())
    } else {
        (Some(upper_cap), steps)
    }
}

fn compute_conservative_gas_floor_wei(
    trials: &[SizingTrialRecord],
    best_idx: usize,
    best_gas_used: u64,
    basefee: u64,
    min_net_profit_wei: U256,
) -> U256 {
    let mut min_gas = best_gas_used;
    for (idx, tr) in trials.iter().enumerate() {
        if idx <= best_idx && is_positive_trial(tr) && tr.gas_used > 0 && tr.gas_used < min_gas {
            min_gas = tr.gas_used;
        }
    }
    let gas_cost = U256::from(min_gas).saturating_mul(U256::from(basefee));
    gas_cost.saturating_add(min_net_profit_wei)
}

fn compute_concave_upper_bound(trials: &[SizingTrialRecord], best_idx: usize) -> Option<U256> {
    if best_idx >= trials.len() || !is_positive_trial(&trials[best_idx]) {
        return None;
    }
    let x_b = trials[best_idx].amount_in_raw;
    let y_b = trials[best_idx].gross_profit_abs;
    if x_b.is_zero() || y_b.is_zero() {
        return None;
    }
    let x_hi = if best_idx + 1 < trials.len() && !trials[best_idx + 1].not_run {
        trials[best_idx + 1].amount_in_raw
    } else {
        x_b
    };
    if x_hi <= x_b {
        return Some(y_b);
    }
    if best_idx > 0 && is_positive_trial(&trials[best_idx - 1]) {
        let x_l = trials[best_idx - 1].amount_in_raw;
        let y_l = trials[best_idx - 1].gross_profit_abs;
        if x_b > x_l && y_b > y_l {
            let slope_num = U512::from(y_b - y_l) * U512::from(x_hi - x_b);
            let slope_den = U512::from(x_b - x_l);
            if let Some(extra) = u512_to_u256(slope_num / slope_den) {
                return Some(y_b.saturating_add(extra));
            }
        }
    }
    u512_to_u256((U512::from(y_b) * U512::from(x_hi)) / U512::from(x_b)).or(Some(y_b))
}

struct FineBracketPlan {
    cur_lo: U256,
    cur_hi: U256,
    cur_best: U256,
    evaluated: HashSet<U256>,
    positives: Vec<(U256, U256)>,
    vertex_and_peak: Option<(U256, U256)>,
}

fn build_fine_bracket_plan(trials: &[SizingTrialRecord]) -> Option<FineBracketPlan> {
    let mut best_idx = None;
    let mut best_gross = U256::ZERO;
    for (idx, tr) in trials.iter().enumerate() {
        if is_positive_trial(tr) && tr.gross_profit_abs > best_gross {
            best_gross = tr.gross_profit_abs;
            best_idx = Some(idx);
        }
    }
    let best_idx = best_idx?;
    let cur_best = trials[best_idx].amount_in_raw;
    let cur_lo = if best_idx > 0 {
        trials[best_idx - 1].amount_in_raw
    } else {
        U256::ZERO
    };
    let cur_hi = if best_idx + 1 < trials.len() {
        trials[best_idx + 1].amount_in_raw
    } else {
        cur_best
    };
    if cur_hi <= cur_lo.saturating_add(U256::from(1u64)) {
        return None;
    }

    let mut evaluated = HashSet::new();
    let mut by_amt: BTreeMap<U256, U256> = BTreeMap::new();
    for tr in trials {
        if !tr.not_run {
            evaluated.insert(tr.amount_in_raw);
        }
        if is_positive_trial(tr) {
            by_amt
                .entry(tr.amount_in_raw)
                .and_modify(|prev| {
                    if tr.gross_profit_abs > *prev {
                        *prev = tr.gross_profit_abs;
                    }
                })
                .or_insert(tr.gross_profit_abs);
        }
    }
    let positives: Vec<(U256, U256)> = by_amt.into_iter().collect();
    let mut vertex_and_peak =
        estimate_parabolic_vertex_and_peak_u256(&positives, cur_lo, cur_hi, cur_best);
    if vertex_and_peak.is_none()
        && positives.len() == 1
        && best_idx + 1 < trials.len()
        && is_clean_non_positive_trial(&trials[best_idx + 1])
    {
        let neg_abs = if trials[best_idx + 1].gross_profit_negative {
            trials[best_idx + 1].gross_profit_abs
        } else {
            U256::ZERO
        };
        vertex_and_peak = estimate_signed_zero_anchored_peak_u256(
            cur_best,
            best_gross,
            trials[best_idx + 1].amount_in_raw,
            neg_abs,
            cur_lo,
            cur_hi,
        );
    }

    Some(FineBracketPlan {
        cur_lo,
        cur_hi,
        cur_best,
        evaluated,
        positives,
        vertex_and_peak,
    })
}

#[inline]
fn is_r3a_revm_infra_reason(reason: &str) -> bool {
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

/// P0-02 fail-closed classifier ensuring `ok == false`, `MdbxThreadPolicy`, `mdbx_read_txn_error`,
/// and `infra_error` NEVER silently degrade into "no profitable candidate" (distinct from
/// `stale_tip` and ordinary EVM reverts).
fn classify_r3a_resp_infra_error(stage: &str, resp: &WireMdbxR3aResp) -> Result<(), String> {
    if resp.stale_tip {
        return Ok(());
    }
    if !resp.ok {
        let detail = resp
            .fallback_reason
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("revm_r3a_not_ok");
        return Err(format!("revm_infra_error:{stage}:{detail}"));
    }
    for cyc in &resp.cycles {
        for tr in &cyc.trials {
            if !tr.ok {
                if let Some(ref err) = tr.evm_error {
                    if is_r3a_revm_infra_reason(err) {
                        return Err(format!("revm_infra_error:{stage}:{err}"));
                    }
                }
            }
        }
    }
    Ok(())
}

/// Unified Pure-Rust R3a `SizingEngine` shared across BlockScan, ALL 5 Swap Backrun modes, and Claim.
pub struct SizingEngine {
    config: SizingEngineConfig,
    revm_core: Arc<RevmCoreInner>,
    route_compiler: Option<Arc<BackrunRouteCompiler>>,
    settlement_packer: SettlementAndPacker,
}

impl SizingEngine {
    pub fn new(
        config: SizingEngineConfig,
        revm_core: Arc<RevmCoreInner>,
        route_compiler: Option<Arc<BackrunRouteCompiler>>,
        settlement_packer: SettlementAndPacker,
    ) -> Self {
        Self {
            config,
            revm_core,
            route_compiler,
            settlement_packer,
        }
    }

    pub fn config(&self) -> &SizingEngineConfig {
        &self.config
    }

    pub fn revm_core(&self) -> &Arc<RevmCoreInner> {
        &self.revm_core
    }

    pub fn route_compiler(&self) -> Option<&Arc<BackrunRouteCompiler>> {
        self.route_compiler.as_ref()
    }

    pub fn settlement_packer(&self) -> &SettlementAndPacker {
        &self.settlement_packer
    }

    /// Single R3a REVM execution dispatch boundary (`P0-02` + `P1-01`):
    /// - Checks `cancel_flag` immediately before AND after REVM dispatch;
    /// - Clean integration hook for `revm_core.run_r3a_sizing_inproc_with_cancel(wire_req, Some(cancel_flag))`
    ///   once `wt/a2-mdbx-r1` merges;
    /// - Fails closed with `Err("revm_infra_error:...")` on ANY non-stale-tip `ok == false` /
    ///   MDBX / `MdbxThreadPolicy` / infra error (NEVER silently degrades to empty candidates!).
    fn dispatch_r3a_wire_req(
        &self,
        stage: &str,
        wire_req: &WireMdbxR3aReq,
        session: Option<&R3aFrameSession>,
        exec_ctx: R3aExecutionContext,
        cancel_flag: &AtomicBool,
        obs: &mut R3aCancelObsAcc,
    ) -> Result<Option<WireMdbxR3aResp>, String> {
        if cancel_flag.load(Ordering::Acquire) {
            return Ok(None);
        }
        // C12.2B + C12.3C: Invoke REVM R3a sizing directly WITHOUT outer Rayon `.install(...)`
        // nesting (preserving warm per-frame `R3aFrameSession` reuse across Coarse -> Fine ->
        // Whale -> Settlement and frozen `run_full_coarse_grid` 0-wei semantics!) while carrying
        // exact `(priority_tier, exec_lane_priority, ComputeStage::R3a, stream_weight)` into
        // `FlatComputePool`.
        let r3a_hint = mev_revm::FlatExecHint::r3a()
            .with_tier(exec_ctx.priority_tier)
            .with_stream_weight(exec_ctx.stream_weight)
            .with_exec_lane_priority(exec_ctx.exec_lane_priority);
        let resp = mev_revm::with_flat_exec_hint(r3a_hint, || {
            if let Some(sess) = session {
                self.revm_core
                    .run_r3a_sizing_on_session(sess, wire_req, Some(cancel_flag))
            } else {
                self.revm_core
                    .run_r3a_sizing_inproc_with_cancel(wire_req, Some(cancel_flag))
            }
        })
        .map_err(|e| format!("revm_infra_error:{stage}:{e}"))?;
        let was_cancelled = resp.cancelled
            || cancel_flag.load(Ordering::Acquire)
            || resp
                .fallback_reason
                .as_deref()
                .is_some_and(|r| r.contains("cancel"));
        obs.record_batch_response(&resp, was_cancelled);
        if was_cancelled {
            return Ok(None);
        }
        if !resp.stale_tip {
            classify_r3a_resp_infra_error(stage, &resp)?;
        }
        Ok(Some(resp))
    }

    /// Runs the full R3a sizing pipeline:
    /// 1. R-12 override verification + R-21 pre-flight cancel check;
    /// 2. Template resolution via `BackrunRouteCompiler` + `CycleTemplateCache` (25-thread Single-Flight, 6D);
    /// 3. Stage 1: chunked 6-point coarse grid with revert-cliff stop & concave EV gate (cancel-checked per chunk);
    /// 4. Stage 2: conflict-aware fine selection (`resolve_r3a_fine_top_k` + Top 3 + disjoint partners) +
    ///    chunked 4-point parabolic fine refinement (cancel-checked per chunk);
    /// 5. Stage 3: `> 64 WETH` whale extrapolation (`mev_contracts::build_whale_extrapolation_grid`) +
    ///    whale parabolic refinement (cancel-checked per cycle).
    pub fn size_cycles(
        &self,
        req: &SizingRequest,
        topology_index: Option<&EdgeTopologyIndex>,
        clock: &dyn RuntimeClock,
    ) -> Result<SizingOutcome, String> {
        self.size_cycles_with_session(req, topology_index, None, clock)
    }

    /// Session-aware variant of [`Self::size_cycles`] reusing an externally opened
    /// [`R3aFrameSession`] across Coarse -> Fine -> Whale (and allowing callers to share the exact
    /// same session with [`SettlementAndPacker::settle_and_pack_wave_with_session`], `C11`).
    pub fn size_cycles_with_session(
        &self,
        req: &SizingRequest,
        topology_index: Option<&EdgeTopologyIndex>,
        external_session: Option<&R3aFrameSession>,
        clock: &dyn RuntimeClock,
    ) -> Result<SizingOutcome, String> {
        let exec_ctx = R3aExecutionContext::for_source_and_stream(req.source, "");
        self.size_cycles_with_session_and_context(
            req,
            topology_index,
            external_session,
            exec_ctx,
            clock,
        )
    }

    /// `C12.2B` session- and priority/stream-weight-aware variant of [`Self::size_cycles`]
    /// reusing an externally opened [`R3aFrameSession`] across Coarse -> Fine -> Whale without
    /// outer Rayon `.install(...)` nesting.
    pub fn size_cycles_with_session_and_context(
        &self,
        req: &SizingRequest,
        topology_index: Option<&EdgeTopologyIndex>,
        external_session: Option<&R3aFrameSession>,
        exec_ctx: R3aExecutionContext,
        clock: &dyn RuntimeClock,
    ) -> Result<SizingOutcome, String> {
        self.size_cycles_with_session_context_and_cache(
            req,
            topology_index,
            external_session,
            exec_ctx,
            R3aCoarseGridPolicy::AuthoritativeFinal,
            None,
            clock,
        )
    }

    /// `C12.3C-2` streaming per-hop variant of [`Self::size_cycles_with_session_and_context`]
    /// supporting cross-hop [`R3aPerHopSeatCache`] reuse (zero duplicate REVM trials across
    /// `h = 2 -> 3 -> 4 -> 5 -> 6`), explicit [`R3aCoarseGridPolicy`] (`P0-01` exact parity for
    /// all `1..=28` final seat counts), and `FastPath > DeepTail` lane tagging via `exec_ctx`.
    #[allow(clippy::too_many_arguments)]
    pub fn size_cycles_with_session_context_and_cache(
        &self,
        req: &SizingRequest,
        topology_index: Option<&EdgeTopologyIndex>,
        external_session: Option<&R3aFrameSession>,
        exec_ctx: R3aExecutionContext,
        coarse_policy: R3aCoarseGridPolicy,
        mut seat_cache: Option<&mut R3aPerHopSeatCache>,
        clock: &dyn RuntimeClock,
    ) -> Result<SizingOutcome, String> {
        let started_ms = clock.now_unix_ms();
        let fine_top_k_resolved = resolve_r3a_fine_top_k(
            self.config.multi_cycle_packing_enabled,
            self.config.requested_fine_top_k,
        );

        let mut cancel_obs = R3aCancelObsAcc::default();
        let make_cancelled = |coarse_chunks_run,
                              fine_chunks_run,
                              whale_cycles_run,
                              template_cache_hits,
                              template_cache_misses,
                              obs: R3aCancelObsAcc| SizingOutcome {
            source: req.source,
            cancelled: true,
            stale_tip: false,
            elapsed_ms: clock.now_unix_ms().saturating_sub(started_ms),
            coarse_chunks_run,
            fine_chunks_run,
            whale_cycles_run,
            template_cache_hits,
            template_cache_misses,
            fine_top_k_resolved,
            selected_fine_cycle_indices: Vec::new(),
            executed_trials_before_cancel: obs.executed_trials_before_cancel,
            pre_cancel_cpu_us: obs.pre_cancel_cpu_us,
            post_cancel_cpu_us: obs.post_cancel_cpu_us,
            cycles: Vec::new(),
            best_candidates: Vec::new(),
            settlement_inputs: Vec::new(),
        };

        // R-21 immediate pre-flight cancel check (< 1 ms)
        if req.is_cancelled_or_expired(clock) {
            return Ok(make_cancelled(0, 0, 0, 0, 0, cancel_obs));
        }

        // R-12 strict separation check — fail closed if ANY R2 harness leaked into R3a!
        assert_r3a_overrides_clean(
            &req.base_r3a_overrides,
            req.owner_address,
            &req.forbidden_r2_harness_addresses,
        )?;
        for cyc in &req.cycles {
            if !cyc.per_cycle_overrides.is_empty() {
                assert_r3a_overrides_clean(
                    &cyc.per_cycle_overrides,
                    req.owner_address,
                    &req.forbidden_r2_harness_addresses,
                )?;
            }
        }

        // Phase 0: Resolve cycle templates (via BackrunRouteCompiler + Single-Flight 6D CycleTemplateCache).
        let mut prepared: Vec<PreparedSizingCycle> = Vec::with_capacity(req.cycles.len());
        let mut template_cache_hits = 0usize;
        let mut template_cache_misses = 0usize;

        for cyc in &req.cycles {
            if req.is_cancelled_or_expired(clock) {
                return Ok(make_cancelled(
                    0,
                    0,
                    0,
                    template_cache_hits,
                    template_cache_misses,
                    cancel_obs,
                ));
            }
            let mut conflict_resources = cyc.conflict_resources.clone();
            let prop_amm_legs = cyc.prop_amm_legs.clone();
            match &cyc.source {
                SizingCycleSource::CachedTemplate(tpl) => {
                    template_cache_hits += 1;
                    if conflict_resources.is_empty() && prop_amm_legs.is_empty() {
                        if let Some(idx) = topology_index {
                            let mut all_edges = tpl.rotated_edge_ids.clone();
                            if let Some(ref tail) = tpl.tail_conversion_edge_id {
                                all_edges.push(tail.clone());
                            }
                            let (p, e) = collect_cycle_conflict_resources(&all_edges, idx);
                            conflict_resources = p.into_iter().chain(e).collect();
                        }
                    }
                    let is_weth = tpl.profit_token == self.config.weth_address;
                    let coarse = build_coarse_amounts_for_cycle(
                        is_weth,
                        Some(tpl.max_amount_in),
                        !tpl.amount_offsets_16.is_empty(),
                        cyc.custom_coarse_amounts.as_deref(),
                    );
                    prepared.push(PreparedSizingCycle {
                        cycle_index: cyc.cycle_index,
                        edge_ids: tpl.rotated_edge_ids.clone(),
                        profit_token: tpl.profit_token,
                        profit_to_weth_num: tpl.profit_to_weth_num.clone(),
                        profit_to_weth_den: tpl.profit_to_weth_den.clone(),
                        conflict_resources,
                        prop_amm_legs,
                        flashloan_provider_key: format_funding_provider_key(
                            &tpl.key.funding_source,
                            tpl.key.funding_id.as_deref(),
                        ),
                        flash_token: tpl.flash_token,
                        max_flash_amount: (!tpl.max_flash_amount.is_zero())
                            .then_some(tpl.max_flash_amount),
                        dependencies: cyc.dependencies.clone(),
                        pre_balance_slot: cyc.pre_balance_slot.or(tpl.pre_balance_slot),
                        gas_limit: cyc.gas_limit.unwrap_or(self.config.default_gas_limit),
                        standalone_tx_gas_measured: cyc.standalone_tx_gas_measured,
                        per_cycle_overrides: cyc.per_cycle_overrides.clone(),
                        template: Some(PreparedTemplateBody {
                            template_bytes: tpl.template_bytes.clone(),
                            p16: tpl.amount_offsets_16.clone(),
                            p32: tpl.amount_offsets_32.clone(),
                            min32: tpl.min_return_offsets_32.clone(),
                        }),
                        explicit_trials: None,
                        coarse_amounts: coarse,
                        max_amount_in: Some(tpl.max_amount_in),
                    });
                }
                SizingCycleSource::CompileViaRouteCompiler {
                    edge_ids,
                    funding_source,
                    funding_id,
                    action_adapter_id,
                    profit_tail_edge_id,
                    known_max_flash_amount,
                    known_max_flash_amount_weth,
                    amounts,
                } => {
                    let Some(compiler) = self.route_compiler.as_ref() else {
                        continue;
                    };
                    let leg_versions_map = compiler.get_active_leg_versions();
                    let leg_versions: Vec<String> = edge_ids
                        .iter()
                        .map(|eid| {
                            let ver = leg_versions_map
                                .get(eid)
                                .map(String::as_str)
                                .unwrap_or("v0");
                            format!("{eid}:{ver}")
                        })
                        .collect();
                    let key = CycleTemplateKey {
                        funding_source: funding_source.clone(),
                        funding_id: funding_id.clone(),
                        action_adapter_id: action_adapter_id.clone(),
                        execution_adapter: compiler.execution_adapter_tag(),
                        route_key: canonical_cycle_route_key(edge_ids),
                        leg_versions,
                        block_identity: format!("{:#x}", req.parent_hash),
                        max_amount_in_dec: known_max_flash_amount
                            .unwrap_or(U256::from(u128::MAX))
                            .to_string(),
                        compiler_authority_epoch: req.compiler_authority_epoch,
                    };
                    let compile_input = CompileCycleTemplateInput {
                        edge_ids: edge_ids.clone(),
                        source_block_hash: format!("{:#x}", req.parent_hash),
                        compiler_authority_epoch: req.compiler_authority_epoch,
                        already_rotated: Some(false),
                        known_max_flash_amount: known_max_flash_amount.map(u256_to_bigint),
                        known_max_flash_amount_weth: known_max_flash_amount_weth
                            .map(u256_to_bigint),
                        probe_amount_in: None,
                        probe_amount_in_weth: None,
                        amounts: amounts.iter().copied().map(u256_to_bigint).collect(),
                        profit_tail_edge_id: profit_tail_edge_id.clone(),
                    };
                    let wait_deadline = if self.config.single_flight_wait_ms > 0 {
                        Some(clock.now_unix_ms().saturating_add(self.config.single_flight_wait_ms))
                    } else {
                        None
                    };
                    let resolved = match compiler.compile_or_get_cached_template(
                        key,
                        &compile_input,
                        clock,
                        wait_deadline,
                    ) {
                        Ok(out) => match out.kind {
                            ColdWaitOutcomeKind::Hit | ColdWaitOutcomeKind::CoalescedPeer => {
                                template_cache_hits += 1;
                                out.template
                            }
                            ColdWaitOutcomeKind::CompiledLeader => {
                                template_cache_misses += 1;
                                out.template
                            }
                            ColdWaitOutcomeKind::NotCacheable | ColdWaitOutcomeKind::Expired => {
                                template_cache_misses += 1;
                                None
                            }
                        },
                        Err(_) => {
                            template_cache_misses += 1;
                            None
                        }
                    };
                    let Some(tpl) = resolved else {
                        continue;
                    };
                    if conflict_resources.is_empty() && prop_amm_legs.is_empty() {
                        if let Some(idx) = topology_index {
                            let mut all_edges = tpl.rotated_edge_ids.clone();
                            if let Some(ref tail) = tpl.tail_conversion_edge_id {
                                all_edges.push(tail.clone());
                            }
                            let (p, e) = collect_cycle_conflict_resources(&all_edges, idx);
                            conflict_resources = p.into_iter().chain(e).collect();
                        }
                    }
                    let is_weth = tpl.profit_token == self.config.weth_address;
                    let coarse = build_coarse_amounts_for_cycle(
                        is_weth,
                        Some(tpl.max_amount_in),
                        !tpl.amount_offsets_16.is_empty(),
                        cyc.custom_coarse_amounts.as_deref(),
                    );
                    prepared.push(PreparedSizingCycle {
                        cycle_index: cyc.cycle_index,
                        edge_ids: tpl.rotated_edge_ids.clone(),
                        profit_token: tpl.profit_token,
                        profit_to_weth_num: tpl.profit_to_weth_num.clone(),
                        profit_to_weth_den: tpl.profit_to_weth_den.clone(),
                        conflict_resources,
                        prop_amm_legs,
                        flashloan_provider_key: format_funding_provider_key(
                            &tpl.key.funding_source,
                            tpl.key.funding_id.as_deref(),
                        ),
                        flash_token: tpl.flash_token,
                        max_flash_amount: (!tpl.max_flash_amount.is_zero())
                            .then_some(tpl.max_flash_amount),
                        dependencies: cyc.dependencies.clone(),
                        pre_balance_slot: cyc.pre_balance_slot.or(tpl.pre_balance_slot),
                        gas_limit: cyc.gas_limit.unwrap_or(self.config.default_gas_limit),
                        standalone_tx_gas_measured: cyc.standalone_tx_gas_measured,
                        per_cycle_overrides: cyc.per_cycle_overrides.clone(),
                        template: Some(PreparedTemplateBody {
                            template_bytes: tpl.template_bytes.clone(),
                            p16: tpl.amount_offsets_16.clone(),
                            p32: tpl.amount_offsets_32.clone(),
                            min32: tpl.min_return_offsets_32.clone(),
                        }),
                        explicit_trials: None,
                        coarse_amounts: coarse,
                        max_amount_in: Some(tpl.max_amount_in),
                    });
                }
                SizingCycleSource::ExplicitCalls {
                    edge_ids,
                    profit_token,
                    profit_to_weth_num,
                    profit_to_weth_den,
                    trials,
                } => {
                    if trials.is_empty() {
                        continue;
                    }
                    if conflict_resources.is_empty() && prop_amm_legs.is_empty() {
                        if let Some(idx) = topology_index {
                            let (p, e) = collect_cycle_conflict_resources(edge_ids, idx);
                            conflict_resources = p.into_iter().chain(e).collect();
                        }
                    }
                    let coarse: Vec<U256> = trials.iter().map(|(a, _)| *a).collect();
                    prepared.push(PreparedSizingCycle {
                        cycle_index: cyc.cycle_index,
                        edge_ids: edge_ids.clone(),
                        profit_token: *profit_token,
                        profit_to_weth_num: profit_to_weth_num.clone(),
                        profit_to_weth_den: profit_to_weth_den.clone(),
                        conflict_resources,
                        prop_amm_legs,
                        flashloan_provider_key: None,
                        flash_token: *profit_token,
                        max_flash_amount: None,
                        dependencies: cyc.dependencies.clone(),
                        pre_balance_slot: cyc.pre_balance_slot,
                        gas_limit: cyc.gas_limit.unwrap_or(self.config.default_gas_limit),
                        standalone_tx_gas_measured: cyc.standalone_tx_gas_measured,
                        per_cycle_overrides: cyc.per_cycle_overrides.clone(),
                        template: None,
                        explicit_trials: Some(trials.clone()),
                        coarse_amounts: coarse,
                        max_amount_in: None,
                    });
                }
            }
        }

        if prepared.is_empty() {
            return Ok(SizingOutcome {
                source: req.source,
                cancelled: false,
                stale_tip: false,
                elapsed_ms: clock.now_unix_ms().saturating_sub(started_ms),
                coarse_chunks_run: 0,
                fine_chunks_run: 0,
                whale_cycles_run: 0,
                template_cache_hits,
                template_cache_misses,
                fine_top_k_resolved,
                selected_fine_cycle_indices: Vec::new(),
                executed_trials_before_cancel: 0,
                pre_cancel_cpu_us: 0,
                post_cancel_cpu_us: 0,
                cycles: Vec::new(),
                best_candidates: Vec::new(),
                settlement_inputs: Vec::new(),
            });
        }

        // C11: Reuse caller-provided `R3aFrameSession` or open ONE per-frame session here to
        // share verified MDBX read mode, `Arc<L0Overlay>`, precomputed balances, and warm
        // `Arc<FrameReadSnapshot>` across Coarse -> Fine -> Whale!
        if req.is_cancelled_or_expired(clock) {
            return Ok(make_cancelled(
                0,
                0,
                0,
                template_cache_hits,
                template_cache_misses,
                cancel_obs,
            ));
        }
        let owned_session = if external_session.is_none() {
            Some(
                self.revm_core
                    .open_r3a_frame_session(
                        req.chain_id,
                        req.parent_hash,
                        &req.target_env,
                        req.blob_base_fee,
                        &req.required_code_bundle_ids,
                        &req.base_r3a_overrides,
                        None,
                    )
                    .map_err(|e| format!("revm_infra_error:open_r3a_session:{e}"))?,
            )
        } else {
            None
        };
        let active_session = external_session.or(owned_session.as_ref());

        // Stage 1: Flat 6-point Coarse Grid with Top-4 Priority + LPT Ordering & Exact
        // Compiled-Template / Calldata Deduplication (`C11`, 0 wei exact, in-REVM `cancel_flag`).
        let mut coarse_trials: Vec<Vec<SizingTrialRecord>> = vec![Vec::new(); prepared.len()];
        let mut pruned_stages: Vec<Option<WireMdbxR3aPrunedStage>> = vec![None; prepared.len()];
        let mut stale_tip = false;
        let mut coarse_chunks_run = 0usize;

        let hop_counts: Vec<usize> = prepared.iter().map(|p| p.edge_ids.len()).collect();
        let exec_order = build_top4_lpt_seat_order(&hop_counts);

        let seat_run_full: Vec<bool> = (0..prepared.len())
            .map(|orig_idx| match coarse_policy {
                R3aCoarseGridPolicy::AuthoritativeFinal => {
                    c10_seat_run_full_coarse_grid(orig_idx, prepared.len())
                }
                R3aCoarseGridPolicy::IntermediateForceFalse => false,
            })
            .collect();
        let mut seat_cache_keys: Vec<R3aCompletedSeatKey> = Vec::with_capacity(prepared.len());
        let mut coarse_cached = vec![false; prepared.len()];
        for orig_idx in 0..prepared.len() {
            let route_key = canonical_cycle_route_key(&prepared[orig_idx].edge_ids);
            let run_full = seat_run_full[orig_idx];
            if let Some(cache) = seat_cache.as_deref_mut() {
                if let Some(hit_key) = cache.resolve_cached_key(&route_key, run_full) {
                    if let Some(entry) = cache.completed.get(&hit_key) {
                        coarse_trials[orig_idx] = entry.coarse_trials.clone();
                        pruned_stages[orig_idx] = entry.coarse_pruned_stage;
                        coarse_cached[orig_idx] = true;
                        cache.coarse_cache_hits = cache.coarse_cache_hits.saturating_add(1);
                        seat_cache_keys.push(hit_key);
                        continue;
                    }
                }
            }
            seat_cache_keys.push(R3aCompletedSeatKey {
                route_key,
                run_full_coarse_grid: run_full,
            });
        }

        struct CoarseDedupGroup {
            leader_idx: usize,
            run_full_coarse_grid: bool,
            member_indices: Vec<usize>,
        }
        let mut coarse_groups: Vec<CoarseDedupGroup> = Vec::with_capacity(prepared.len());
        {
            let mut key_to_group: HashMap<R3aExecDedupKey<'_>, usize> =
                HashMap::with_capacity(prepared.len());
            for orig_idx in exec_order {
                if coarse_cached[orig_idx] {
                    continue;
                }
                let run_full_coarse_grid = seat_run_full[orig_idx];
                let key = R3aExecDedupKey::for_coarse(
                    &prepared[orig_idx],
                    req.target_env.base_fee_per_gas,
                    run_full_coarse_grid,
                );
                if let Some(&group_pos) = key_to_group.get(&key) {
                    coarse_groups[group_pos].member_indices.push(orig_idx);
                } else {
                    let group_pos = coarse_groups.len();
                    coarse_groups.push(CoarseDedupGroup {
                        leader_idx: orig_idx,
                        run_full_coarse_grid,
                        member_indices: vec![orig_idx],
                    });
                    key_to_group.insert(key, group_pos);
                }
            }
        }

        let coarse_chunk_size = self.config.coarse_chunk_size.max(1);
        for group_chunk in coarse_groups.chunks(coarse_chunk_size) {
            if req.is_cancelled_or_expired(clock) {
                return Ok(make_cancelled(
                    coarse_chunks_run,
                    0,
                    0,
                    template_cache_hits,
                    template_cache_misses,
                    cancel_obs,
                ));
            }
            let mut wire_cycles = Vec::with_capacity(group_chunk.len());
            for group in group_chunk {
                if req.cancel_flag.load(Ordering::Acquire) {
                    return Ok(make_cancelled(
                        coarse_chunks_run,
                        0,
                        0,
                        template_cache_hits,
                        template_cache_misses,
                        cancel_obs,
                    ));
                }
                let p = &prepared[group.leader_idx];
                let top_coarse = p.coarse_amounts.last().copied();
                let body = if let Some(ref tpl) = p.template {
                    WireMdbxR3aCycleBody::InlineTemplate {
                        patch_offsets16: tpl.p16.clone(),
                        patch_offsets32: tpl.p32.clone(),
                        min_return_offsets32: tpl.min32.clone(),
                        template_calldata: tpl.template_bytes.clone(),
                        amounts: p.coarse_amounts.clone(),
                    }
                } else if let Some(ref calls) = p.explicit_trials {
                    let mut explicit_calls = Vec::with_capacity(calls.len());
                    for (amt, data) in calls {
                        if req.cancel_flag.load(Ordering::Acquire) {
                            return Ok(make_cancelled(
                                coarse_chunks_run,
                                0,
                                0,
                                template_cache_hits,
                                template_cache_misses,
                                cancel_obs,
                            ));
                        }
                        explicit_calls.push(WireR3aExplicitCall {
                            amount: Some(WireR3aAmount::U256(*amt)),
                            data: data.clone(),
                            value: Some(U256::ZERO),
                            gas_limit: Some(p.gas_limit),
                            gas_price: Some(req.target_env.base_fee_per_gas),
                        });
                    }
                    WireMdbxR3aCycleBody::ExplicitCalls(explicit_calls)
                } else {
                    WireMdbxR3aCycleBody::Empty
                };

                wire_cycles.push(WireMdbxR3aCycleInput {
                    id: Some(format!("cyc-{}", p.cycle_index)),
                    profit_token: p.profit_token,
                    executor: req.executor_address,
                    owner: req.owner_address,
                    pre_balance_slot: p.pre_balance_slot,
                    gas_limit: p.gas_limit,
                    gas_price: Some(req.target_env.base_fee_per_gas),
                    value: U256::ZERO,
                    // Cap Stage 1 to `top_coarse` so whale runs explicitly in Stage 3 (cancel-checked!).
                    max_amount_in: top_coarse,
                    state_overrides: p.per_cycle_overrides.clone(),
                    conflict_resources: p.conflict_resources.clone(),
                    run_full_coarse_grid: Some(group.run_full_coarse_grid),
                    body,
                });
            }

            let wire_req = WireMdbxR3aReq {
                chain_id: req.chain_id,
                parent_hash: req.parent_hash,
                target_env: req.target_env.clone(),
                blob_base_fee: req.blob_base_fee,
                required_code_bundle_ids: req.required_code_bundle_ids.clone(),
                state_overrides: req.base_r3a_overrides.clone(),
                cycles: wire_cycles,
                max_threads: self.config.max_threads,
                deadline_ms_from_now: req.remaining_budget_ms(clock),
                two_stage: Some(WireMdbxR3aTwoStageConfig {
                    enabled: true,
                    weth_address: self.config.weth_address,
                    min_net_profit_wei: Some(self.config.min_net_profit_wei),
                    fine_top_k: Some(0),
                    fine_count: Some(0),
                }),
            };

            let Some(resp) = self.dispatch_r3a_wire_req(
                "coarse",
                &wire_req,
                active_session,
                exec_ctx,
                req.cancel_flag.as_ref(),
                &mut cancel_obs,
            )?
            else {
                return Ok(make_cancelled(
                    coarse_chunks_run,
                    0,
                    0,
                    template_cache_hits,
                    template_cache_misses,
                    cancel_obs,
                ));
            };
            coarse_chunks_run += 1;

            if resp.stale_tip {
                stale_tip = true;
                break;
            }
            if let Some(cache) = seat_cache.as_deref_mut() {
                cache.coarse_revm_dispatches = cache
                    .coarse_revm_dispatches
                    .saturating_add(group_chunk.len());
            }
            for (group, cyc_out) in group_chunk.iter().zip(resp.cycles.iter()) {
                if req.cancel_flag.load(Ordering::Acquire) {
                    return Ok(make_cancelled(
                        coarse_chunks_run,
                        0,
                        0,
                        template_cache_hits,
                        template_cache_misses,
                        cancel_obs,
                    ));
                }
                let mut converted = Some(
                    cyc_out
                        .trials
                        .iter()
                        .map(|t| convert_trial_outcome(t, SizingTrialPhase::Coarse))
                        .collect::<Vec<_>>(),
                );
                let pruned = cyc_out.two_stage.as_ref().and_then(|ts| ts.pruned_stage);
                let last_pos = group.member_indices.len().saturating_sub(1);
                for (pos, &orig_idx) in group.member_indices.iter().enumerate() {
                    if orig_idx >= prepared.len() {
                        continue;
                    }
                    pruned_stages[orig_idx] = pruned;
                    if pos == last_pos {
                        coarse_trials[orig_idx] = converted.take().unwrap_or_default();
                    } else if let Some(ref c) = converted {
                        coarse_trials[orig_idx] = c.clone();
                    }
                    if let Some(cache) = seat_cache.as_deref_mut() {
                        let had_timeout = coarse_trials[orig_idx].iter().any(|t| t.timed_out);
                        if !had_timeout {
                            cache
                                .completed
                                .entry(seat_cache_keys[orig_idx].clone())
                                .or_insert_with(|| CompletedSeatEntry {
                                    coarse_trials: coarse_trials[orig_idx].clone(),
                                    coarse_pruned_stage: pruned_stages[orig_idx],
                                    fine_cache: None,
                                    whale_with_fine_cache: None,
                                    whale_without_fine_cache: None,
                                });
                        }
                    }
                }
            }
        }

        if stale_tip {
            return Ok(SizingOutcome {
                source: req.source,
                cancelled: false,
                stale_tip: true,
                elapsed_ms: clock.now_unix_ms().saturating_sub(started_ms),
                coarse_chunks_run,
                fine_chunks_run: 0,
                whale_cycles_run: 0,
                template_cache_hits,
                template_cache_misses,
                fine_top_k_resolved,
                selected_fine_cycle_indices: Vec::new(),
                executed_trials_before_cancel: cancel_obs.executed_trials_before_cancel,
                pre_cancel_cpu_us: cancel_obs.pre_cancel_cpu_us,
                post_cancel_cpu_us: cancel_obs.post_cancel_cpu_us,
                cycles: Vec::new(),
                best_candidates: Vec::new(),
                settlement_inputs: Vec::new(),
            });
        }

        // Stage 2: Conflict-Aware Fine Top-K Selection + Chunked 4-Point Parabolic Fine Refinement.
        if req.is_cancelled_or_expired(clock) {
            return Ok(make_cancelled(
                coarse_chunks_run,
                0,
                0,
                template_cache_hits,
                template_cache_misses,
                cancel_obs,
            ));
        }

        let mut fine_plans: Vec<Option<FineBracketPlan>> =
            (0..prepared.len()).map(|_| None).collect();
        let mut weth_ev_ranked: Vec<(usize, SignedU256, U256)> = Vec::new();
        let mut non_weth_fine_indices: Vec<usize> = Vec::new();

        for idx in 0..prepared.len() {
            if pruned_stages[idx].is_some() || prepared[idx].template.is_none() {
                continue;
            }
            let Some(plan) = build_fine_bracket_plan(&coarse_trials[idx]) else {
                continue;
            };
            let best_coarse_idx = coarse_trials[idx]
                .iter()
                .enumerate()
                .filter(|(_, t)| is_positive_trial(t))
                .max_by_key(|(_, t)| t.gross_profit_abs)
                .map(|(i, _)| i);
            let Some(best_ci) = best_coarse_idx else {
                continue;
            };
            let best_gross = coarse_trials[idx][best_ci].gross_profit_abs;
            let best_gas = coarse_trials[idx][best_ci].gas_used;
            let is_weth = prepared[idx].profit_token == self.config.weth_address;
            if is_weth {
                let gas_floor = compute_conservative_gas_floor_wei(
                    &coarse_trials[idx],
                    best_ci,
                    best_gas,
                    req.target_env.base_fee_per_gas,
                    self.config.min_net_profit_wei,
                );
                let u_concave = compute_concave_upper_bound(&coarse_trials[idx], best_ci);
                if let Some(u) = u_concave {
                    if u < gas_floor {
                        pruned_stages[idx] = Some(WireMdbxR3aPrunedStage::StageBEv);
                        continue;
                    }
                }
                let est_peak = plan
                    .vertex_and_peak
                    .map(|(_, yp)| match u_concave {
                        Some(u) => yp.min(u),
                        None => yp,
                    })
                    .unwrap_or(best_gross);
                let rank_gross = best_gross.max(est_peak);
                let ev_rank = SignedU256::diff(rank_gross, gas_floor);
                weth_ev_ranked.push((idx, ev_rank, best_gross));
                fine_plans[idx] = Some(plan);
            } else {
                non_weth_fine_indices.push(idx);
                fine_plans[idx] = Some(plan);
            }
        }

        weth_ev_ranked.sort_by(|(ia, eva, ga), (ib, evb, gb)| {
            evb.cmp(eva)
                .then_with(|| gb.cmp(ga))
                .then_with(|| ia.cmp(ib))
        });

        let sorted_weth_meta: Vec<FineSelectionCandidate> = weth_ev_ranked
            .iter()
            .map(|&(idx, _, _)| FineSelectionCandidate {
                index: idx,
                conflict_resources: prepared[idx].conflict_resources.clone(),
                prop_amm_legs: prepared[idx].prop_amm_legs.clone(),
            })
            .collect();

        let (_, picked_weth) = select_conflict_aware_fine_candidates(
            &sorted_weth_meta,
            self.config.multi_cycle_packing_enabled,
            self.config.requested_fine_top_k,
        );
        let picked_weth_set: HashSet<usize> = picked_weth.iter().copied().collect();
        for &(idx, _, _) in &weth_ev_ranked {
            if !picked_weth_set.contains(&idx) {
                pruned_stages[idx] = Some(WireMdbxR3aPrunedStage::StageBTopk);
            }
        }

        let mut selected_for_fine: Vec<usize> =
            Vec::with_capacity(non_weth_fine_indices.len() + picked_weth.len());
        selected_for_fine.extend(non_weth_fine_indices);
        selected_for_fine.extend(picked_weth);

        let selected_fine_cycle_indices: Vec<u32> = selected_for_fine
            .iter()
            .map(|&idx| prepared[idx].cycle_index)
            .collect();

        let mut fine_selected_flags = vec![false; prepared.len()];
        let mut x_vertices: Vec<Option<U256>> = vec![None; prepared.len()];
        let mut fine_probes_by_cycle: Vec<Vec<U256>> = vec![Vec::new(); prepared.len()];
        let mut fine_trials: Vec<Vec<SizingTrialRecord>> = vec![Vec::new(); prepared.len()];
        let mut fine_chunks_run = 0usize;

        if self.config.fine_probe_count > 0 && !selected_for_fine.is_empty() {
            let mut planned_fine_jobs: Vec<(usize, Vec<U256>)> = Vec::new();
            for &idx in &selected_for_fine {
                if req.cancel_flag.load(Ordering::Acquire) {
                    return Ok(make_cancelled(
                        coarse_chunks_run,
                        fine_chunks_run,
                        0,
                        template_cache_hits,
                        template_cache_misses,
                        cancel_obs,
                    ));
                }
                fine_selected_flags[idx] = true;
                if let Some(cache) = seat_cache.as_deref_mut() {
                    if let Some(fc) = cache
                        .completed
                        .get(&seat_cache_keys[idx])
                        .and_then(|e| e.fine_cache.as_ref())
                    {
                        x_vertices[idx] = fc.x_vertex;
                        fine_probes_by_cycle[idx] = fc.fine_probes.clone();
                        fine_trials[idx] = fc.fine_trials.clone();
                        cache.fine_cache_hits = cache.fine_cache_hits.saturating_add(1);
                        continue;
                    }
                }
                let Some(plan) = fine_plans[idx].take() else {
                    continue;
                };
                let (x_vertex, probes) = select_parabolic_guided_probes_u256(
                    &plan.positives,
                    &plan.evaluated,
                    plan.cur_lo,
                    plan.cur_hi,
                    plan.cur_best,
                    self.config.fine_probe_count,
                    plan.vertex_and_peak.map(|(v, _)| v),
                );
                x_vertices[idx] = x_vertex;
                if !probes.is_empty() {
                    fine_probes_by_cycle[idx] = probes.clone();
                    planned_fine_jobs.push((idx, probes));
                } else if let Some(cache) = seat_cache.as_deref_mut() {
                    if let Some(entry) = cache.completed.get_mut(&seat_cache_keys[idx]) {
                        entry.fine_cache = Some(CachedFineResult {
                            x_vertex,
                            fine_probes: Vec::new(),
                            fine_trials: Vec::new(),
                        });
                    }
                }
            }

            struct FineDedupGroup {
                leader_job_pos: usize,
                member_seat_indices: Vec<usize>,
            }
            let mut fine_groups: Vec<FineDedupGroup> = Vec::with_capacity(planned_fine_jobs.len());
            {
                let mut key_to_group: HashMap<R3aExecDedupKey<'_>, usize> =
                    HashMap::with_capacity(planned_fine_jobs.len());
                for (job_pos, (seat_idx, probes)) in planned_fine_jobs.iter().enumerate() {
                    let p = &prepared[*seat_idx];
                    if p.template.is_none() && p.explicit_trials.is_none() {
                        continue;
                    }
                    let key = R3aExecDedupKey::for_fine(
                        p,
                        probes.as_slice(),
                        req.target_env.base_fee_per_gas,
                    );
                    if let Some(&group_pos) = key_to_group.get(&key) {
                        fine_groups[group_pos].member_seat_indices.push(*seat_idx);
                    } else {
                        let group_pos = fine_groups.len();
                        fine_groups.push(FineDedupGroup {
                            leader_job_pos: job_pos,
                            member_seat_indices: vec![*seat_idx],
                        });
                        key_to_group.insert(key, group_pos);
                    }
                }
            }

            let fine_chunk_size = self.config.fine_chunk_size.max(1);
            for group_chunk in fine_groups.chunks(fine_chunk_size) {
                if req.is_cancelled_or_expired(clock) {
                    return Ok(make_cancelled(
                        coarse_chunks_run,
                        fine_chunks_run,
                        0,
                        template_cache_hits,
                        template_cache_misses,
                        cancel_obs,
                    ));
                }
                let mut wire_cycles = Vec::with_capacity(group_chunk.len());
                let mut dispatched_groups: Vec<&FineDedupGroup> =
                    Vec::with_capacity(group_chunk.len());
                for group in group_chunk {
                    if req.cancel_flag.load(Ordering::Acquire) {
                        return Ok(make_cancelled(
                            coarse_chunks_run,
                            fine_chunks_run,
                            0,
                            template_cache_hits,
                            template_cache_misses,
                            cancel_obs,
                        ));
                    }
                    let (idx, ref probes) = planned_fine_jobs[group.leader_job_pos];
                    let p = &prepared[idx];
                    let Some(ref tpl) = p.template else {
                        continue;
                    };
                    dispatched_groups.push(group);
                    wire_cycles.push(WireMdbxR3aCycleInput {
                        id: Some(format!("fine-{}", p.cycle_index)),
                        profit_token: p.profit_token,
                        executor: req.executor_address,
                        owner: req.owner_address,
                        pre_balance_slot: p.pre_balance_slot,
                        gas_limit: p.gas_limit,
                        gas_price: Some(req.target_env.base_fee_per_gas),
                        value: U256::ZERO,
                        max_amount_in: p.max_amount_in,
                        state_overrides: p.per_cycle_overrides.clone(),
                        conflict_resources: p.conflict_resources.clone(),
                        run_full_coarse_grid: None,
                        body: WireMdbxR3aCycleBody::InlineTemplate {
                            patch_offsets16: tpl.p16.clone(),
                            patch_offsets32: tpl.p32.clone(),
                            min_return_offsets32: tpl.min32.clone(),
                            template_calldata: tpl.template_bytes.clone(),
                            amounts: probes.clone(),
                        },
                    });
                }
                if wire_cycles.is_empty() {
                    continue;
                }
                let wire_req = WireMdbxR3aReq {
                    chain_id: req.chain_id,
                    parent_hash: req.parent_hash,
                    target_env: req.target_env.clone(),
                    blob_base_fee: req.blob_base_fee,
                    required_code_bundle_ids: req.required_code_bundle_ids.clone(),
                    state_overrides: req.base_r3a_overrides.clone(),
                    cycles: wire_cycles,
                    max_threads: self.config.max_threads,
                    deadline_ms_from_now: req.remaining_budget_ms(clock),
                    two_stage: None,
                };
                let Some(resp) = self.dispatch_r3a_wire_req(
                    "fine",
                    &wire_req,
                    active_session,
                    exec_ctx,
                    req.cancel_flag.as_ref(),
                    &mut cancel_obs,
                )?
                else {
                    return Ok(make_cancelled(
                        coarse_chunks_run,
                        fine_chunks_run,
                        0,
                        template_cache_hits,
                        template_cache_misses,
                        cancel_obs,
                    ));
                };
                fine_chunks_run += 1;
                if resp.stale_tip {
                    stale_tip = true;
                    break;
                }
                if let Some(cache) = seat_cache.as_deref_mut() {
                    cache.fine_revm_dispatches = cache
                        .fine_revm_dispatches
                        .saturating_add(dispatched_groups.len());
                }
                for (group, cyc_out) in dispatched_groups.iter().zip(resp.cycles.iter()) {
                    if req.cancel_flag.load(Ordering::Acquire) {
                        return Ok(make_cancelled(
                            coarse_chunks_run,
                            fine_chunks_run,
                            0,
                            template_cache_hits,
                            template_cache_misses,
                            cancel_obs,
                        ));
                    }
                    let mut converted = Some(
                        cyc_out
                            .trials
                            .iter()
                            .map(|t| convert_trial_outcome(t, SizingTrialPhase::Fine))
                            .collect::<Vec<_>>(),
                    );
                    let last_pos = group.member_seat_indices.len().saturating_sub(1);
                    for (pos, &member_idx) in group.member_seat_indices.iter().enumerate() {
                        if pos == last_pos {
                            fine_trials[member_idx] = converted.take().unwrap_or_default();
                        } else if let Some(ref c) = converted {
                            fine_trials[member_idx] = c.clone();
                        }
                        if let Some(cache) = seat_cache.as_deref_mut() {
                            let had_timeout = fine_trials[member_idx].iter().any(|t| t.timed_out);
                            if !had_timeout {
                                if let Some(entry) =
                                    cache.completed.get_mut(&seat_cache_keys[member_idx])
                                {
                                    entry.fine_cache = Some(CachedFineResult {
                                        x_vertex: x_vertices[member_idx],
                                        fine_probes: fine_probes_by_cycle[member_idx].clone(),
                                        fine_trials: fine_trials[member_idx].clone(),
                                    });
                                }
                            }
                        }
                    }
                }
            }
        }

        if stale_tip {
            return Ok(SizingOutcome {
                source: req.source,
                cancelled: false,
                stale_tip: true,
                elapsed_ms: clock.now_unix_ms().saturating_sub(started_ms),
                coarse_chunks_run,
                fine_chunks_run,
                whale_cycles_run: 0,
                template_cache_hits,
                template_cache_misses,
                fine_top_k_resolved,
                selected_fine_cycle_indices,
                executed_trials_before_cancel: cancel_obs.executed_trials_before_cancel,
                pre_cancel_cpu_us: cancel_obs.pre_cancel_cpu_us,
                post_cancel_cpu_us: cancel_obs.post_cancel_cpu_us,
                cycles: Vec::new(),
                best_candidates: Vec::new(),
                settlement_inputs: Vec::new(),
            });
        }

        // Stage 3: Bounded Adaptive Upper Sizing Extension (`C14.4` `R3-P0-4`: up to 2 sequential
        // doubling steps `2x`, `4x` past `64 WETH` / equivalent non-WETH coarse ceiling when
        // monotonically rising at the upper wall, stopping immediately on revert or profit drop,
        // with ZERO extra trials when profit peaks below the upper wall!) + Parabolic Refinement
        // (R-21 cancel-checked before every step!).
        let mut whale_triggered = vec![false; prepared.len()];
        let mut whale_eff_caps: Vec<Option<U256>> = vec![None; prepared.len()];
        let mut whale_probes_by_cycle: Vec<Vec<U256>> = vec![Vec::new(); prepared.len()];
        let mut whale_trials: Vec<Vec<SizingTrialRecord>> = vec![Vec::new(); prepared.len()];
        let mut whale_cycles_run = 0usize;

        if self.config.enable_whale_extrapolation {
            for idx in 0..prepared.len() {
                if req.is_cancelled_or_expired(clock) {
                    return Ok(make_cancelled(
                        coarse_chunks_run,
                        fine_chunks_run,
                        whale_cycles_run,
                        template_cache_hits,
                        template_cache_misses,
                        cancel_obs,
                    ));
                }
                if pruned_stages[idx].is_some() {
                    continue;
                }
                let p = &prepared[idx];
                let Some(ref tpl) = p.template else {
                    continue;
                };
                let used_fine = fine_selected_flags[idx];
                if let Some(cache) = seat_cache.as_deref_mut() {
                    if let Some(wc) = cache.completed.get(&seat_cache_keys[idx]).and_then(|e| {
                        if used_fine {
                            e.whale_with_fine_cache.as_ref()
                        } else {
                            e.whale_without_fine_cache.as_ref()
                        }
                    }) {
                        whale_triggered[idx] = wc.whale_triggered;
                        whale_eff_caps[idx] = wc.whale_eff_cap;
                        whale_probes_by_cycle[idx] = wc.whale_probes.clone();
                        whale_trials[idx] = wc.whale_trials.clone();
                        cache.whale_cache_hits = cache.whale_cache_hits.saturating_add(1);
                        continue;
                    }
                }
                let all_so_far: Vec<SizingTrialRecord> = coarse_trials[idx]
                    .iter()
                    .chain(fine_trials[idx].iter())
                    .cloned()
                    .collect();
                let store_whale_cache = |cache_opt: &mut Option<&mut R3aPerHopSeatCache>,
                                         key: &R3aCompletedSeatKey,
                                         used_fine_flag: bool,
                                         res: CachedWhaleResult| {
                    if let Some(cache) = cache_opt.as_deref_mut() {
                        if let Some(entry) = cache.completed.get_mut(key) {
                            if used_fine_flag {
                                entry.whale_with_fine_cache = Some(res);
                            } else {
                                entry.whale_without_fine_cache = Some(res);
                            }
                        }
                    }
                };
                let effective_cap = if !tpl.p16.is_empty() {
                    p.max_amount_in.map(|m| m.min(U256::from(u128::MAX)))
                } else {
                    p.max_amount_in
                };
                let (eff_cap_opt, planned_steps) = plan_adaptive_upper_extension_steps(
                    &all_so_far,
                    p.flash_token,
                    p.profit_token,
                    self.config.weth_address,
                    p.profit_to_weth_num.as_ref(),
                    p.profit_to_weth_den.as_ref(),
                    req.target_env.base_fee_per_gas,
                    effective_cap,
                );
                let seen: HashSet<U256> = all_so_far
                    .iter()
                    .filter(|t| !t.not_run)
                    .map(|t| t.amount_in_raw)
                    .collect();
                let adaptive_steps: Vec<U256> = planned_steps
                    .into_iter()
                    .filter(|a| !seen.contains(a))
                    .collect();
                let Some(upper_cap) = eff_cap_opt.filter(|_| !adaptive_steps.is_empty()) else {
                    store_whale_cache(
                        &mut seat_cache,
                        &seat_cache_keys[idx],
                        used_fine,
                        CachedWhaleResult {
                            whale_triggered: false,
                            whale_eff_cap: None,
                            whale_probes: Vec::new(),
                            whale_trials: Vec::new(),
                        },
                    );
                    continue;
                };

                // Anchor previous best (at `a_max`) to stop immediately if a doubling probe
                // reverts or fails to strictly improve net & gross profit!
                let Some(anchor_tr) = all_so_far
                    .iter()
                    .filter(|t| is_positive_trial(t))
                    .max_by_key(|t| t.gross_profit_abs)
                else {
                    continue;
                };
                let mut prev_best_gross = anchor_tr.gross_profit_abs;
                let mut prev_best_net = trial_net_profit_signed(
                    anchor_tr,
                    p.profit_token,
                    self.config.weth_address,
                    p.profit_to_weth_num.as_ref(),
                    p.profit_to_weth_den.as_ref(),
                    req.target_env.base_fee_per_gas,
                );

                whale_triggered[idx] = true;
                whale_eff_caps[idx] = Some(upper_cap);
                let mut cycle_counted = false;

                for step_amt in adaptive_steps {
                    if req.is_cancelled_or_expired(clock) {
                        return Ok(make_cancelled(
                            coarse_chunks_run,
                            fine_chunks_run,
                            whale_cycles_run,
                            template_cache_hits,
                            template_cache_misses,
                            cancel_obs,
                        ));
                    }
                    let wire_req = WireMdbxR3aReq {
                        chain_id: req.chain_id,
                        parent_hash: req.parent_hash,
                        target_env: req.target_env.clone(),
                        blob_base_fee: req.blob_base_fee,
                        required_code_bundle_ids: req.required_code_bundle_ids.clone(),
                        state_overrides: req.base_r3a_overrides.clone(),
                        cycles: vec![WireMdbxR3aCycleInput {
                            id: Some(format!("whale-{}", p.cycle_index)),
                            profit_token: p.profit_token,
                            executor: req.executor_address,
                            owner: req.owner_address,
                            pre_balance_slot: p.pre_balance_slot,
                            gas_limit: p.gas_limit,
                            gas_price: Some(req.target_env.base_fee_per_gas),
                            value: U256::ZERO,
                            max_amount_in: Some(upper_cap),
                            state_overrides: p.per_cycle_overrides.clone(),
                            conflict_resources: p.conflict_resources.clone(),
                            run_full_coarse_grid: None,
                            body: WireMdbxR3aCycleBody::InlineTemplate {
                                patch_offsets16: tpl.p16.clone(),
                                patch_offsets32: tpl.p32.clone(),
                                min_return_offsets32: tpl.min32.clone(),
                                template_calldata: tpl.template_bytes.clone(),
                                amounts: vec![step_amt],
                            },
                        }],
                        max_threads: self.config.max_threads,
                        deadline_ms_from_now: req.remaining_budget_ms(clock),
                        two_stage: None,
                    };
                    let Some(resp) = self.dispatch_r3a_wire_req(
                        "whale",
                        &wire_req,
                        active_session,
                        exec_ctx,
                        req.cancel_flag.as_ref(),
                        &mut cancel_obs,
                    )?
                    else {
                        return Ok(make_cancelled(
                            coarse_chunks_run,
                            fine_chunks_run,
                            whale_cycles_run,
                            template_cache_hits,
                            template_cache_misses,
                            cancel_obs,
                        ));
                    };
                    if !cycle_counted {
                        whale_cycles_run += 1;
                        cycle_counted = true;
                    }
                    if resp.stale_tip {
                        stale_tip = true;
                        break;
                    }
                    if let Some(cache) = seat_cache.as_deref_mut() {
                        cache.whale_revm_dispatches =
                            cache.whale_revm_dispatches.saturating_add(1);
                    }
                    whale_probes_by_cycle[idx].push(step_amt);
                    let mut step_improved = false;
                    if let Some(cyc_out) = resp.cycles.first() {
                        for tr_wire in &cyc_out.trials {
                            let rec = convert_trial_outcome(tr_wire, SizingTrialPhase::Whale);
                            if is_positive_trial(&rec) {
                                let step_net = trial_net_profit_signed(
                                    &rec,
                                    p.profit_token,
                                    self.config.weth_address,
                                    p.profit_to_weth_num.as_ref(),
                                    p.profit_to_weth_den.as_ref(),
                                    req.target_env.base_fee_per_gas,
                                );
                                if step_net > prev_best_net
                                    && rec.gross_profit_abs > prev_best_gross
                                {
                                    prev_best_net = step_net;
                                    prev_best_gross = rec.gross_profit_abs;
                                    step_improved = true;
                                }
                            }
                            whale_trials[idx].push(rec);
                        }
                    }
                    // Stop immediately if this doubling probe reverted, timed out, or profit dropped!
                    if !step_improved {
                        break;
                    }
                }
                if stale_tip {
                    break;
                }

                // Parabolic whale fine refinement over the extended bracket (R-21 cancel-checked!).
                if self.config.fine_probe_count > 0 && !req.is_cancelled_or_expired(clock) {
                    let mut combined: Vec<SizingTrialRecord> = coarse_trials[idx]
                        .iter()
                        .chain(fine_trials[idx].iter())
                        .chain(whale_trials[idx].iter())
                        .filter(|t| !t.not_run)
                        .cloned()
                        .collect();
                    combined.sort_by_key(|t| t.amount_in_raw);
                    if let Some(w_plan) = build_fine_bracket_plan(&combined) {
                        let (_, w_probes) = select_parabolic_guided_probes_u256(
                            &w_plan.positives,
                            &w_plan.evaluated,
                            w_plan.cur_lo,
                            w_plan.cur_hi,
                            w_plan.cur_best,
                            self.config.fine_probe_count,
                            w_plan.vertex_and_peak.map(|(v, _)| v),
                        );
                        if !w_probes.is_empty() {
                            whale_probes_by_cycle[idx].extend(w_probes.iter().copied());
                            let wf_req = WireMdbxR3aReq {
                                chain_id: req.chain_id,
                                parent_hash: req.parent_hash,
                                target_env: req.target_env.clone(),
                                blob_base_fee: req.blob_base_fee,
                                required_code_bundle_ids: req.required_code_bundle_ids.clone(),
                                state_overrides: req.base_r3a_overrides.clone(),
                                cycles: vec![WireMdbxR3aCycleInput {
                                    id: Some(format!("whale-fine-{}", p.cycle_index)),
                                    profit_token: p.profit_token,
                                    executor: req.executor_address,
                                    owner: req.owner_address,
                                    pre_balance_slot: p.pre_balance_slot,
                                    gas_limit: p.gas_limit,
                                    gas_price: Some(req.target_env.base_fee_per_gas),
                                    value: U256::ZERO,
                                    max_amount_in: Some(upper_cap),
                                    state_overrides: p.per_cycle_overrides.clone(),
                                    conflict_resources: p.conflict_resources.clone(),
                                    run_full_coarse_grid: None,
                                    body: WireMdbxR3aCycleBody::InlineTemplate {
                                        patch_offsets16: tpl.p16.clone(),
                                        patch_offsets32: tpl.p32.clone(),
                                        min_return_offsets32: tpl.min32.clone(),
                                        template_calldata: tpl.template_bytes.clone(),
                                        amounts: w_probes,
                                    },
                                }],
                                max_threads: self.config.max_threads,
                                deadline_ms_from_now: req.remaining_budget_ms(clock),
                                two_stage: None,
                            };
                            let Some(wf_resp) = self.dispatch_r3a_wire_req(
                                "whale_fine",
                                &wf_req,
                                active_session,
                                exec_ctx,
                                req.cancel_flag.as_ref(),
                                &mut cancel_obs,
                            )?
                            else {
                                return Ok(make_cancelled(
                                    coarse_chunks_run,
                                    fine_chunks_run,
                                    whale_cycles_run,
                                    template_cache_hits,
                                    template_cache_misses,
                                    cancel_obs,
                                ));
                            };
                            if wf_resp.stale_tip {
                                stale_tip = true;
                                break;
                            }
                            if let Some(wf_out) = wf_resp.cycles.first() {
                                whale_trials[idx].extend(wf_out.trials.iter().map(|t| {
                                    convert_trial_outcome(t, SizingTrialPhase::WhaleFine)
                                }));
                            }
                        }
                    }
                }
                if !stale_tip
                    && !req.is_cancelled_or_expired(clock)
                    && !whale_trials[idx].iter().any(|t| t.timed_out)
                {
                    store_whale_cache(
                        &mut seat_cache,
                        &seat_cache_keys[idx],
                        used_fine,
                        CachedWhaleResult {
                            whale_triggered: whale_triggered[idx],
                            whale_eff_cap: whale_eff_caps[idx],
                            whale_probes: whale_probes_by_cycle[idx].clone(),
                            whale_trials: whale_trials[idx].clone(),
                        },
                    );
                }
            }
        }

        // Assemble final cycle reports, `SizingCandidateResult`s, and `SettlementCandidateInput`s.
        let mut reports = Vec::with_capacity(prepared.len());
        let mut best_candidates = Vec::new();
        let mut settlement_inputs = Vec::new();

        for (idx, p) in prepared.into_iter().enumerate() {
            let mut all_trials = Vec::with_capacity(
                coarse_trials[idx].len() + fine_trials[idx].len() + whale_trials[idx].len(),
            );
            all_trials.extend(coarse_trials[idx].iter().cloned());
            all_trials.extend(fine_trials[idx].iter().cloned());
            all_trials.extend(whale_trials[idx].iter().cloned());

            let best = all_trials
                .iter()
                .filter(|t| is_positive_trial(t))
                .max_by(|a, b| {
                    a.gross_profit_abs
                        .cmp(&b.gross_profit_abs)
                        .then_with(|| b.gas_used.cmp(&a.gas_used))
                })
                .cloned();

            let (
                optimal_amount_in_raw,
                gross_profit_raw,
                gross_profit_weth,
                gas_used,
                pre_balance,
                post_balance,
                execute_calldata_hex,
                candidate_result,
                settlement_input,
            ) = if let Some(b) = best {
                let gross_weth = value_profit_in_weth(
                    p.profit_token,
                    self.config.weth_address,
                    b.gross_profit_abs,
                    p.profit_to_weth_num.as_ref(),
                    p.profit_to_weth_den.as_ref(),
                );
                let calldata_hex = if let Some(ref tpl) = p.template {
                    tpl.patch_hex(b.amount_in_raw)
                } else if let Some(ref explicit) = p.explicit_trials {
                    explicit
                        .iter()
                        .find(|(a, _)| *a == b.amount_in_raw)
                        .map(|(_, data)| format!("0x{}", hex::encode(data)))
                } else {
                    None
                };
                let cand_res = SizingCandidateResult {
                    cycle_index: p.cycle_index,
                    optimal_amount_in_raw: b.amount_in_raw,
                    gross_profit_wei: gross_weth,
                    gas_used: b.gas_used,
                };
                let settle_inp = calldata_hex.as_ref().and_then(|cd| {
                    if gross_weth.is_zero() {
                        return None;
                    }
                    Some(SettlementCandidateInput {
                        cycle_index: p.cycle_index,
                        edge_ids: p.edge_ids.clone(),
                        profit_token: p.profit_token,
                        amount_in_raw: b.amount_in_raw,
                        gross_profit_weth: gross_weth,
                        simulated_profit_weth: Some(gross_weth),
                        raw_swap_gas_used: b.gas_used,
                        pre_refund_inner_gas_used: b.pre_refund_inner_gas_used,
                        standalone_tx_gas_measured: p.standalone_tx_gas_measured,
                        pre_weth_balance: (p.profit_token == self.config.weth_address)
                            .then_some(b.pre_balance),
                        pre_balance_slot: p.pre_balance_slot,
                        execute_calldata_hex: cd.clone(),
                        conflict_resources: p.conflict_resources.clone(),
                        prop_amm_legs: p.prop_amm_legs.clone(),
                        flashloan_borrow: p.flashloan_provider_key.as_ref().map(|provider_key| {
                            FlashloanBorrowUsage {
                                provider_key: provider_key.clone(),
                                borrow_token: p.flash_token,
                                borrow_amount_in: b.amount_in_raw,
                                available_borrow_cap: p.max_flash_amount,
                            }
                        }),
                        dependencies: p.dependencies.clone(),
                    })
                });
                (
                    b.amount_in_raw,
                    b.gross_profit_abs,
                    gross_weth,
                    b.gas_used,
                    b.pre_balance,
                    b.post_balance,
                    calldata_hex,
                    Some(cand_res),
                    settle_inp,
                )
            } else {
                (
                    U256::ZERO,
                    U256::ZERO,
                    U256::ZERO,
                    0,
                    U256::ZERO,
                    U256::ZERO,
                    None,
                    None,
                    None,
                )
            };

            if let Some(ref cr) = candidate_result {
                best_candidates.push(cr.clone());
            }
            if let Some(ref si) = settlement_input {
                settlement_inputs.push(si.clone());
            }

            reports.push(SizedCycleReport {
                cycle_index: p.cycle_index,
                edge_ids: p.edge_ids,
                flash_token: p.flash_token,
                profit_token: p.profit_token,
                optimal_amount_in_raw,
                gross_profit_raw,
                gross_profit_weth,
                gas_used,
                pre_balance,
                post_balance,
                execute_calldata_hex,
                conflict_resources: p.conflict_resources,
                fine_selected: fine_selected_flags[idx],
                x_vertex: x_vertices[idx],
                fine_probes: fine_probes_by_cycle[idx].clone(),
                whale_triggered: whale_triggered[idx],
                whale_eff_cap: whale_eff_caps[idx],
                whale_probes: whale_probes_by_cycle[idx].clone(),
                pruned_stage: pruned_stages[idx],
                trials: all_trials,
                candidate_result,
                settlement_input,
            });
        }

        best_candidates.sort_by(|a, b| {
            b.gross_profit_wei
                .cmp(&a.gross_profit_wei)
                .then_with(|| a.cycle_index.cmp(&b.cycle_index))
        });

        Ok(SizingOutcome {
            source: req.source,
            cancelled: false,
            stale_tip,
            elapsed_ms: clock.now_unix_ms().saturating_sub(started_ms),
            coarse_chunks_run,
            fine_chunks_run,
            whale_cycles_run,
            template_cache_hits,
            template_cache_misses,
            fine_top_k_resolved,
            selected_fine_cycle_indices,
            executed_trials_before_cancel: cancel_obs.executed_trials_before_cancel,
            pre_cancel_cpu_us: cancel_obs.pre_cancel_cpu_us,
            post_cancel_cpu_us: cancel_obs.post_cancel_cpu_us,
            cycles: reports,
            best_candidates,
            settlement_inputs,
        })
    }

    /// Unified R3a sizing + `0x16`/`0x17` settlement & packing pipeline emitting canonical
    /// [`mev_contracts::WaveCandidate`].
    pub fn size_and_settle(
        &self,
        sizing_req: &SizingRequest,
        settlement_ctx: &SettlementExecutionContext,
        topology_index: Option<&EdgeTopologyIndex>,
        clock: &dyn RuntimeClock,
    ) -> Result<SizeAndSettleOutcome, String> {
        let same_session_env = sizing_req.chain_id == settlement_ctx.chain_id
            && sizing_req.parent_hash == settlement_ctx.head_hash
            && sizing_req.target_env == settlement_ctx.target_env
            && sizing_req.blob_base_fee == settlement_ctx.blob_base_fee
            && sizing_req.required_code_bundle_ids == settlement_ctx.required_code_bundle_ids
            && sizing_req.base_r3a_overrides == settlement_ctx.base_r3a_overrides;
        let frame_session = if !sizing_req.cycles.is_empty()
            && !sizing_req.is_cancelled_or_expired(clock)
        {
            assert_r3a_overrides_clean(
                &sizing_req.base_r3a_overrides,
                sizing_req.owner_address,
                &sizing_req.forbidden_r2_harness_addresses,
            )?;
            let session_owner = if same_session_env && settlement_ctx.wallet_balance_wei.is_none() {
                Some(settlement_ctx.owner_address)
            } else {
                None
            };
            Some(
                self.revm_core
                    .open_r3a_frame_session(
                        sizing_req.chain_id,
                        sizing_req.parent_hash,
                        &sizing_req.target_env,
                        sizing_req.blob_base_fee,
                        &sizing_req.required_code_bundle_ids,
                        &sizing_req.base_r3a_overrides,
                        session_owner,
                    )
                    .map_err(|e| format!("revm_infra_error:open_r3a_session:{e}"))?,
            )
        } else {
            None
        };
        let exec_ctx = R3aExecutionContext::for_source_and_stream(
            sizing_req.source,
            &settlement_ctx.stream_name,
        );
        let sizing = self.size_cycles_with_session_and_context(
            sizing_req,
            topology_index,
            frame_session.as_ref(),
            exec_ctx,
            clock,
        )?;
        if sizing.cancelled || sizing.stale_tip || sizing.settlement_inputs.is_empty() {
            return Ok(SizeAndSettleOutcome {
                sizing,
                settlement: None,
            });
        }
        let settlement_session = if same_session_env {
            frame_session.as_ref()
        } else {
            None
        };
        let settle_compute =
            SettlementComputeContext::new(exec_ctx.priority_tier, exec_ctx.stream_weight);
        let settled = self
            .settlement_packer
            .settle_and_pack_wave_with_session_and_compute(
                Some(self.revm_core.as_ref()),
                settlement_session,
                settlement_ctx,
                settle_compute,
                &sizing.settlement_inputs,
                clock,
            )?;
        Ok(SizeAndSettleOutcome {
            sizing,
            settlement: Some(settled),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use mev_revm::revm_types::WireMdbxR3aCycleOutcome;

    #[test]
    fn p0_02_r3a_never_swallows_not_ok_or_mdbx_thread_policy_infra_errors() {
        // 1. `ok = false` with `MdbxThreadPolicy` MUST return explicit `Err("revm_infra_error:...")`.
        let thread_policy_resp = WireMdbxR3aResp {
            ok: false,
            stale_tip: false,
            cancelled: false,
            state_masking_active: false,
            fallback_reason: Some("MdbxThreadPolicy::StrictPoolOnly violation".to_string()),
            missing_code_bundle_ids: Vec::new(),
            cycles: Vec::new(),
            l2_mdbx_reads: 0,
            exec_ms: 0.1,
            ..Default::default()
        };
        let err = classify_r3a_resp_infra_error("coarse", &thread_policy_resp)
            .expect_err("ok=false with MdbxThreadPolicy must fail closed");
        assert!(err.starts_with("revm_infra_error:coarse:"));
        assert!(err.contains("MdbxThreadPolicy"));

        // 2. `stale_tip = true` stays cleanly distinguished from `revm_infra_error`!
        let stale_resp = WireMdbxR3aResp {
            ok: false,
            stale_tip: true,
            cancelled: false,
            state_masking_active: false,
            fallback_reason: Some("stale_tip:parent_mismatch".to_string()),
            missing_code_bundle_ids: Vec::new(),
            cycles: Vec::new(),
            l2_mdbx_reads: 0,
            exec_ms: 0.1,
            ..Default::default()
        };
        assert!(classify_r3a_resp_infra_error("coarse", &stale_resp).is_ok());

        // 3. Per-trial `mdbx_read_txn_error` MUST fail closed as `revm_infra_error`, while ordinary
        //    EVM revert trial remains normal Ok!
        let trial_mdbx_resp = WireMdbxR3aResp {
            ok: true,
            stale_tip: false,
            cancelled: false,
            state_masking_active: false,
            fallback_reason: None,
            missing_code_bundle_ids: Vec::new(),
            cycles: vec![WireMdbxR3aCycleOutcome {
                id: Some("cyc-0".to_string()),
                ok: true,
                trials: vec![WireMdbxR3aTrialOutcome {
                    amount: WireR3aAmount::U256(U256::from(100u64)),
                    ok: false,
                    timed_out: false,
                    not_run: false,
                    evm_error: Some("mdbx_read_txn_error: reader slots full".to_string()),
                    exec: None,
                }],
                two_stage: None,
            }],
            l2_mdbx_reads: 0,
            exec_ms: 0.1,
            ..Default::default()
        };
        let trial_err = classify_r3a_resp_infra_error("fine", &trial_mdbx_resp)
            .expect_err("mdbx_read_txn_error inside trial must fail closed");
        assert!(trial_err.starts_with("revm_infra_error:fine:"));

        let normal_revert_resp = WireMdbxR3aResp {
            ok: true,
            stale_tip: false,
            cancelled: false,
            state_masking_active: false,
            fallback_reason: None,
            missing_code_bundle_ids: Vec::new(),
            cycles: vec![WireMdbxR3aCycleOutcome {
                id: Some("cyc-0".to_string()),
                ok: true,
                trials: vec![WireMdbxR3aTrialOutcome {
                    amount: WireR3aAmount::U256(U256::from(100u64)),
                    ok: false,
                    timed_out: false,
                    not_run: false,
                    evm_error: Some("revert: insufficient output amount".to_string()),
                    exec: None,
                }],
                two_stage: None,
            }],
            l2_mdbx_reads: 0,
            exec_ms: 0.1,
            ..Default::default()
        };
        assert!(classify_r3a_resp_infra_error("coarse", &normal_revert_resp).is_ok());
    }

    #[test]
    fn c12_3a_r3a_cancel_obs_propagates_wire_resp_fields_into_sizing_outcome() {
        let mut acc = R3aCancelObsAcc::default();
        // Batch 1 completes normally with authoritative `mev-revm` CPU/trial counts.
        let batch1 = WireMdbxR3aResp {
            ok: true,
            cancelled: false,
            executed_trials_before_cancel: 6,
            pre_cancel_cpu_us: 1_820,
            post_cancel_cpu_us: 0,
            exec_ms: 0.9,
            ..Default::default()
        };
        acc.record_batch_response(&batch1, false);
        // Batch 2 aborts early on cancel with empty `cycles` but real pre/post-cancel CPU & trials!
        let batch2 = WireMdbxR3aResp {
            ok: false,
            cancelled: true,
            fallback_reason: Some("cancelled".to_string()),
            cycles: Vec::new(),
            executed_trials_before_cancel: 4,
            pre_cancel_cpu_us: 1_240,
            post_cancel_cpu_us: 95,
            exec_ms: 0.5,
            ..Default::default()
        };
        acc.record_batch_response(&batch2, true);

        let outcome = SizingOutcome {
            source: OpportunitySource::StateStream,
            cancelled: true,
            stale_tip: false,
            elapsed_ms: 2,
            coarse_chunks_run: 2,
            fine_chunks_run: 0,
            whale_cycles_run: 0,
            template_cache_hits: 0,
            template_cache_misses: 0,
            fine_top_k_resolved: 0,
            selected_fine_cycle_indices: Vec::new(),
            executed_trials_before_cancel: acc.executed_trials_before_cancel,
            pre_cancel_cpu_us: acc.pre_cancel_cpu_us,
            post_cancel_cpu_us: acc.post_cancel_cpu_us,
            cycles: Vec::new(),
            best_candidates: Vec::new(),
            settlement_inputs: Vec::new(),
        };
        let causal = mev_contracts::CausalStageTelemetry {
            r3a_cancelled_trials_executed: outcome.executed_trials_before_cancel,
            r3a_pre_cancel_cpu_us: outcome.pre_cancel_cpu_us,
            r3a_post_cancel_cpu_us: outcome.post_cancel_cpu_us,
            ..Default::default()
        };
        assert_eq!(causal.r3a_cancelled_trials_executed, 10);
        assert_eq!(causal.r3a_pre_cancel_cpu_us, 3_060);
        assert_eq!(causal.r3a_post_cancel_cpu_us, 95);
    }

    #[test]
    fn c11_top4_lpt_seat_ordering_preserves_top4_and_sorts_remaining_by_hops() {
        // Seats 0..4 have low hop counts (2, 2, 3, 2); seats 4..10 have mixed 2..6 hop counts.
        // Guardrail #3: Seats 0..4 MUST remain at positions 0..4 in exact priority order, while
        // seats 4..10 are LPT-sorted descending by hop count with deterministic index tie-break!
        let hops = [2, 2, 3, 2, 2, 6, 4, 6, 3, 5];
        let order = build_top4_lpt_seat_order(&hops);
        assert_eq!(order, vec![0, 1, 2, 3, 5, 7, 9, 6, 8, 4]);

        // Small inputs (<= 4 seats) remain untouched.
        assert_eq!(build_top4_lpt_seat_order(&[2, 6, 4]), vec![0, 1, 2]);
        assert_eq!(build_top4_lpt_seat_order(&[2, 6, 4, 5]), vec![0, 1, 2, 3]);
    }

    #[test]
    fn c11_flat_top4_lpt_and_template_dedup_bit_exact_0_wei_parity_and_strict_pool_only() {
        let _hot_test_guard = crate::HOT_POOL_TEST_LOCK.blocking_lock();
        use alloy_primitives::{address, b256, KECCAK256_EMPTY};
        use mev_contracts::VirtualClock;
        use mev_revm::state_db::{decode_compact_bytecode, encode_compact_bytecode, RethAccount};
        use mev_revm::{MdbxThreadPolicy, StateDb, StateDbConfig};

        let owner = address!("1111111111111111111111111111111111111111");
        let executor = address!("2222222222222222222222222222222222222222");
        let weth = WETH_ADDRESS;
        let parent_hash = b256!("7777777777777777777777777777777777777777777777777777777777777777");
        let bal_slot = U256::ZERO;

        // Mock WETH contract: reads `delta = CALLDATALOAD(0)` and writes `SSTORE(0, SLOAD(0) + delta)`.
        let mock_weth_code = vec![
            0x60, 0x00, 0x35, // PUSH1 0; CALLDATALOAD -> [delta]
            0x60, 0x00, 0x54, // PUSH1 0; SLOAD -> [delta, prev]
            0x01, // ADD -> [prev + delta]
            0x60, 0x00, 0x55, // PUSH1 0; SSTORE
            0x00, // STOP
        ];

        // Mock executor contract:
        //   tag = CALLDATALOAD(0)  (distinct per unique template; 0 -> always revert)
        //   x   = CALLDATALOAD(32) (patched amount_in at offset 32)
        //   lin = (x * tag) / 100
        //   xs  = x / 10^9
        //   quad = (xs * xs) / 20_000
        //   if lin <= quad: REVERT
        //   profit = lin - quad
        //   CALL mock WETH with MSTORE(0, profit)
        let mut exec_code = Vec::new();
        // [x] = CALLDATALOAD(32)
        exec_code.extend_from_slice(&[0x60, 0x20, 0x35]);
        // [x, tag] = CALLDATALOAD(0)
        exec_code.extend_from_slice(&[0x60, 0x00, 0x35]);
        // lin = (x * tag) / 100 -> [x, lin]
        exec_code.extend_from_slice(&[0x81, 0x02]); // DUP2; MUL -> [x, x*tag]
        exec_code.extend_from_slice(&[0x60, 0x64, 0x90, 0x04]); // PUSH1 100; SWAP1; DIV -> [x, lin]
        // xs = x / 10^9 -> [x, lin, xs]
        exec_code.extend_from_slice(&[0x63, 0x3b, 0x9a, 0xca, 0x00, 0x82, 0x04]); // PUSH4 1e9; DUP3; DIV
        // quad = (xs * xs) / 20_000 -> [x, lin, quad]
        exec_code.extend_from_slice(&[0x80, 0x02]); // DUP1; MUL
        exec_code.extend_from_slice(&[0x61, 0x4e, 0x20, 0x90, 0x04]); // PUSH2 20000; SWAP1; DIV
        // Check quad < lin (if lin <= quad -> revert): stack [x, lin, quad]
        exec_code.extend_from_slice(&[0x81, 0x81, 0x11]); // DUP2(lin); DUP2(quad); GT -> (quad > lin)? no: GT checks top > second => lin > quad? Wait: stack is [..., lin, quad, lin, quad] -> GT computes (top > next) = (quad > lin)!
        // Let's use explicit DUP2(lin), DUP2(quad), LT => top < next => quad < lin!
        // Rewrite cleanly: pop last 3 bytes and compute (quad >= lin) via ISZERO(LT(quad, lin)):
        exec_code.truncate(exec_code.len() - 3);
        exec_code.extend_from_slice(&[0x81, 0x81, 0x10, 0x15]); // DUP2(lin); DUP2(quad); LT(quad < lin); ISZERO => 1 iff quad >= lin
        let revert_pc_placeholder = exec_code.len() + 1;
        exec_code.extend_from_slice(&[0x60, 0x00, 0x57]); // PUSH1 revert_pc; JUMPI
        // profit = lin - quad: stack [x, lin, quad] -> SWAP1 -> [x, quad, lin] -> SUB(lin - quad)
        exec_code.extend_from_slice(&[0x90, 0x03]); // [x, profit]
        // MSTORE(0, profit)
        exec_code.extend_from_slice(&[0x60, 0x00, 0x52]); // [x]
        // CALL(gas, weth, 0, 0, 32, 0, 0)
        exec_code.extend_from_slice(&[0x60, 0x00, 0x60, 0x00, 0x60, 0x20, 0x60, 0x00, 0x60, 0x00]);
        exec_code.push(0x73);
        exec_code.extend_from_slice(weth.as_slice());
        exec_code.extend_from_slice(&[0x5a, 0xf1, 0x00]); // GAS; CALL; STOP
        let revert_pc = exec_code.len() as u8;
        exec_code[revert_pc_placeholder] = revert_pc;
        exec_code.push(0x5b); // JUMPDEST
        exec_code.extend_from_slice(&[0x60, 0x00, 0x60, 0x00, 0xfd]); // REVERT

        let weth_bc = decode_compact_bytecode(&encode_compact_bytecode(&mock_weth_code)).unwrap();
        let weth_ch = weth_bc.hash_slow();
        let exec_bc = decode_compact_bytecode(&encode_compact_bytecode(&exec_code)).unwrap();
        let exec_ch = exec_bc.hash_slow();

        // Enforce `MdbxThreadPolicy::StrictPoolOnly`!
        let state_db = Arc::new(StateDb::new_memory_only(
            StateDbConfig::production_strict(),
        ));
        state_db.seed_verified_block_state(
            100,
            parent_hash,
            [
                (
                    owner,
                    Some(
                        RethAccount {
                            nonce: 1,
                            balance: U256::from(10_000_000_000_000_000_000u128),
                            code_hash: KECCAK256_EMPTY,
                        }
                        .to_account_info(),
                    ),
                ),
                (
                    executor,
                    Some(
                        RethAccount {
                            nonce: 1,
                            balance: U256::ZERO,
                            code_hash: exec_ch,
                        }
                        .to_account_info(),
                    ),
                ),
                (
                    weth,
                    Some(
                        RethAccount {
                            nonce: 1,
                            balance: U256::ZERO,
                            code_hash: weth_ch,
                        }
                        .to_account_info(),
                    ),
                ),
            ],
            vec![((weth, bal_slot), U256::from(1_000_000_000_000_000_000u128))],
            [(weth_ch, weth_bc), (exec_ch, exec_bc)],
            &[],
        );
        let revm = Arc::new(
            RevmCoreInner::new_inproc(Arc::clone(&state_db), 4).expect("strict revm core"),
        );

        let mk_tpl_cycle = |cycle_index: u32,
                            tag: u64,
                            hops: usize,
                            pool_key: &str,
                            venue_ver: u64|
         -> SizingCycleInput {
            let mut tpl_bytes = vec![0u8; 64];
            tpl_bytes[24..32].copy_from_slice(&tag.to_be_bytes());
            let edge_ids: Vec<String> = (0..hops)
                .map(|h| format!("e-{cycle_index}-{h}"))
                .collect();
            let mut deps = WaveDependencyVersions::default();
            deps.pinned_venue_versions
                .insert(format!("v-{cycle_index}"), venue_ver);
            let tpl = CachedCycleTemplate {
                key: CycleTemplateKey {
                    funding_source: "flash".to_string(),
                    funding_id: Some("aave".to_string()),
                    action_adapter_id: "botvm".to_string(),
                    execution_adapter: "v5".to_string(),
                    route_key: format!("rk-{cycle_index}"),
                    leg_versions: Vec::new(),
                    block_identity: format!("{parent_hash:#x}"),
                    max_amount_in_dec: "64000000000000000000".to_string(),
                    compiler_authority_epoch: 1,
                },
                rotated_edge_ids: edge_ids,
                flash_token: weth,
                profit_token: weth,
                profit_to_weth_num: None,
                profit_to_weth_den: None,
                tail_conversion_edge_id: None,
                max_flash_amount: U256::from(64_000_000_000_000_000_000u128),
                max_flash_amount_weth: Some(U256::from(64_000_000_000_000_000_000u128)),
                max_amount_in: U256::from(64_000_000_000_000_000_000u128),
                pre_balance_slot: Some(bal_slot),
                template_bytes: tpl_bytes,
                amount_offsets_16: Vec::new(),
                amount_offsets_32: vec![32],
                min_return_offsets_32: Vec::new(),
                leg_version_pairs: Vec::new(),
            };
            SizingCycleInput {
                cycle_index,
                source: SizingCycleSource::CachedTemplate(Box::new(tpl)),
                conflict_resources: vec![pool_key.to_string()],
                prop_amm_legs: Vec::new(),
                dependencies: deps,
                pre_balance_slot: Some(bal_slot),
                gas_limit: Some(500_000),
                standalone_tx_gas_measured: true,
                custom_coarse_amounts: None,
                per_cycle_overrides: Vec::new(),
            }
        };

        // 10 seats mixing 2/3/4/6 hops AND 4 exact duplicate templates with distinct conflict
        // pools & dependencies (seats 0&5 share tag=5, seats 1&7 share tag=3, seats 4&8 share tag=4,
        // seats 6&9 share tag=0 reverting)!
        let cycles = vec![
            mk_tpl_cycle(0, 5, 2, "pool:0", 10),
            mk_tpl_cycle(1, 3, 2, "pool:1", 11),
            mk_tpl_cycle(2, 6, 3, "pool:2", 12),
            mk_tpl_cycle(3, 2, 2, "pool:3", 13),
            mk_tpl_cycle(4, 4, 2, "pool:4", 14),
            mk_tpl_cycle(5, 5, 6, "pool:5", 15), // dup of seat 0 with 6 hops & distinct pool/deps
            mk_tpl_cycle(6, 0, 4, "pool:6", 16), // always revert
            mk_tpl_cycle(7, 3, 6, "pool:7", 17), // dup of seat 1 with 6 hops & distinct pool/deps
            mk_tpl_cycle(8, 4, 5, "pool:8", 18), // dup of seat 4 with 5 hops & distinct pool/deps
            mk_tpl_cycle(9, 0, 6, "pool:9", 19), // dup of seat 6 (revert)
        ];

        let target_env = WireTargetEnv {
            number: 101,
            timestamp: 1_798_500_000,
            gas_limit: 30_000_000,
            base_fee_per_gas: 1_000_000_000,
            fee_recipient: Address::repeat_byte(0xfe),
            prevrandao: None,
            excess_blob_gas: 0,
        };
        let req = SizingRequest {
            source: OpportunitySource::StateStream,
            chain_id: 1,
            parent_hash,
            compiler_authority_epoch: 1,
            target_env,
            blob_base_fee: None,
            executor_address: executor,
            owner_address: owner,
            base_r3a_overrides: Vec::new(),
            forbidden_r2_harness_addresses: Vec::new(),
            required_code_bundle_ids: Vec::new(),
            cycles,
            deadline_ms: 1_798_500_010_000,
            cancel_flag: Arc::new(AtomicBool::new(false)),
        };

        // Run from a `mev-coord-r3a` thread to prove `MdbxThreadPolicy::StrictPoolOnly` passes!
        let revm_c = Arc::clone(&revm);
        let req_flat = req.clone();
        let req_chunked = req.clone();
        let mut req_single_dup_seat = req;
        req_single_dup_seat.cycles = vec![req_single_dup_seat.cycles[5].clone()];
        let (flat_out, chunked_out, standalone_seat5_out) = std::thread::Builder::new()
            .name("mev-coord-r3a".to_string())
            .spawn(move || {
                // Verify direct StrictPoolOnly check fails on `mev-coord-r3a`!
                assert!(mev_revm::assert_mdbx_ro_thread_allowed(
                    MdbxThreadPolicy::StrictPoolOnly
                )
                .is_err());

                let clock = VirtualClock::new(1_798_500_000_000);
                let flat_engine = SizingEngine::new(
                    SizingEngineConfig::default(),
                    Arc::clone(&revm_c),
                    None,
                    crate::settlement::SettlementAndPacker::new(
                        crate::settlement::SettlementConfig::default(),
                    ),
                );
                let chunked_engine = SizingEngine::new(
                    SizingEngineConfig {
                        coarse_chunk_size: 4,
                        fine_chunk_size: 2,
                        ..SizingEngineConfig::default()
                    },
                    revm_c,
                    None,
                    crate::settlement::SettlementAndPacker::new(
                        crate::settlement::SettlementConfig::default(),
                    ),
                );
                let flat = flat_engine
                    .size_cycles(&req_flat, None, &clock)
                    .expect("flat Top-4+LPT dedup sizing must succeed under StrictPoolOnly");
                let chunked = chunked_engine
                    .size_cycles(&req_chunked, None, &clock)
                    .expect("chunked baseline sizing must succeed under StrictPoolOnly");
                let standalone_seat5 = flat_engine
                    .size_cycles(&req_single_dup_seat, None, &clock)
                    .expect("standalone seat 5 sizing must succeed under StrictPoolOnly");
                (flat, chunked, standalone_seat5)
            })
            .expect("spawn mev-coord-r3a")
            .join()
            .expect("join mev-coord-r3a");

        // Flat batch ran in 1 coarse dispatch + 1 fine dispatch!
        assert_eq!(flat_out.coarse_chunks_run, 1);
        assert_eq!(flat_out.fine_chunks_run, 1);
        assert!(chunked_out.coarse_chunks_run >= 2);
        assert_eq!(flat_out.cycles.len(), 10);
        assert_eq!(flat_out.cycles.len(), chunked_out.cycles.len());
        assert_eq!(
            flat_out.selected_fine_cycle_indices,
            chunked_out.selected_fine_cycle_indices
        );
        assert_eq!(flat_out.best_candidates, chunked_out.best_candidates);
        assert_eq!(flat_out.settlement_inputs, chunked_out.settlement_inputs);

        // Bit-exact `0 wei` parity across EVERY seat (including all 4 duplicate-template seats)
        // while preserving distinct `cycle_index`, `edge_ids`, `conflict_resources`, `dependencies`!
        for (f, c) in flat_out.cycles.iter().zip(chunked_out.cycles.iter()) {
            assert_eq!(f.cycle_index, c.cycle_index);
            assert_eq!(f.edge_ids, c.edge_ids);
            assert_eq!(f.optimal_amount_in_raw, c.optimal_amount_in_raw);
            assert_eq!(f.gross_profit_raw, c.gross_profit_raw);
            assert_eq!(f.gross_profit_weth, c.gross_profit_weth);
            assert_eq!(f.gas_used, c.gas_used);
            assert_eq!(f.fine_selected, c.fine_selected);
            assert_eq!(f.x_vertex, c.x_vertex);
            assert_eq!(f.fine_probes, c.fine_probes);
            assert_eq!(f.conflict_resources, c.conflict_resources);
            assert_eq!(f.pruned_stage, c.pruned_stage);
            assert_eq!(f.trials, c.trials);
        }
        // Duplicate-template seats 0 & 5 MUST produce identical profit & gas while preserving
        // their distinct `edge_ids`, `conflict_resources`, and `dependencies`!
        assert!(!flat_out.cycles[0].gross_profit_weth.is_zero());
        assert_eq!(
            flat_out.cycles[0].gross_profit_weth,
            flat_out.cycles[5].gross_profit_weth
        );
        assert_eq!(flat_out.cycles[0].conflict_resources, vec!["pool:0"]);
        assert_eq!(flat_out.cycles[5].conflict_resources, vec!["pool:5"]);
        assert_eq!(flat_out.cycles[5].edge_ids.len(), 6);
        // Standalone un-deduplicated seat 5 MUST match deduplicated seat 5 bit-for-bit (`0 wei` exact)!
        let s5_ref = &standalone_seat5_out.cycles[0];
        assert_eq!(flat_out.cycles[5].optimal_amount_in_raw, s5_ref.optimal_amount_in_raw);
        assert_eq!(flat_out.cycles[5].gross_profit_weth, s5_ref.gross_profit_weth);
        assert_eq!(flat_out.cycles[5].gas_used, s5_ref.gas_used);
        assert_eq!(flat_out.cycles[5].x_vertex, s5_ref.x_vertex);
        assert_eq!(flat_out.cycles[5].fine_probes, s5_ref.fine_probes);
    }

    #[test]
    fn c11_p0_01_run_full_coarse_grid_decoupled_parity_1_to_28_and_n6_non_monotonic() {
        let _hot_test_guard = crate::HOT_POOL_TEST_LOCK.blocking_lock();
        use alloy_primitives::{address, keccak256, KECCAK256_EMPTY};
        use mev_contracts::VirtualClock;
        use mev_revm::state_db::{
            decode_compact_bytecode, encode_compact_bytecode, RethAccount, StateDb, StateDbConfig,
        };

        // 1. Verify exact C10 4-chunk tail parity predicate across ALL seat counts `1..=28`!
        for n in 1..=28usize {
            let mut expected = vec![false; n];
            let seats: Vec<usize> = (0..n).collect();
            for chunk in seats.chunks(4) {
                let c10_flag = chunk.len() <= 2;
                for &idx in chunk {
                    expected[idx] = c10_flag;
                }
            }
            for (idx, &exp) in expected.iter().enumerate() {
                assert_eq!(
                    c10_seat_run_full_coarse_grid(idx, n),
                    exp,
                    "P0-01 mismatch at n={n}, orig_idx={idx}"
                );
            }
        }

        // 2. Build mock WETH + non-monotonic executor contract:
        //    - x == 0.01 WETH (COARSE_WETH_AMOUNTS_WEI[0]): profit = +1e15 wei (`+1`)
        //    - x == 0.06 WETH (COARSE_WETH_AMOUNTS_WEI[1]): REVERT (`-1` dip!)
        //    - x == 0.35 WETH (COARSE_WETH_AMOUNTS_WEI[2]): profit = +10e15 wei (`+10` peak!)
        //    - any other x: REVERT
        let owner = address!("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
        let executor = address!("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
        let weth = WETH_ADDRESS;
        let parent_hash = B256::repeat_byte(0x91);

        let mut slot_key_bytes = [0u8; 64];
        slot_key_bytes[12..32].copy_from_slice(executor.as_slice());
        slot_key_bytes[63] = 3;
        let bal_slot = U256::from_be_bytes(keccak256(slot_key_bytes).0);

        let mut mock_weth_code = Vec::new();
        mock_weth_code.push(0x7f);
        mock_weth_code.extend_from_slice(&bal_slot.to_be_bytes::<32>());
        mock_weth_code.extend_from_slice(&[0x54, 0x60, 0x00, 0x35, 0x01]);
        mock_weth_code.push(0x7f);
        mock_weth_code.extend_from_slice(&bal_slot.to_be_bytes::<32>());
        mock_weth_code.extend_from_slice(&[0x55, 0x00]);

        let amt0 = COARSE_WETH_AMOUNTS_WEI[0]; // 0.01 WETH
        let amt2 = COARSE_WETH_AMOUNTS_WEI[2]; // 0.35 WETH
        let p_small: u128 = 1_000_000_000_000_000; // +1e15 (+1)
        let p_big: u128 = 10_000_000_000_000_000; // +10e15 (+10)

        let mut exec_code = Vec::new();
        // Load x = CALLDATALOAD(32)
        exec_code.extend_from_slice(&[0x60, 0x20, 0x35]);
        // Check x == amt0 -> jump to pay_small
        exec_code.push(0x80); // DUP1
        exec_code.push(0x6f);
        exec_code.extend_from_slice(&amt0.to_be_bytes());
        exec_code.push(0x14); // EQ
        let jump_small_ph = exec_code.len() + 1;
        exec_code.extend_from_slice(&[0x60, 0x00, 0x57]); // PUSH1 small_pc; JUMPI
        // Check x == amt2 -> jump to pay_big
        exec_code.push(0x80); // DUP1
        exec_code.push(0x6f);
        exec_code.extend_from_slice(&amt2.to_be_bytes());
        exec_code.push(0x14); // EQ
        let jump_big_ph = exec_code.len() + 1;
        exec_code.extend_from_slice(&[0x60, 0x00, 0x57]); // PUSH1 big_pc; JUMPI
        // Otherwise REVERT (e.g. amt1 = 0.06 WETH -> `-1` dip!)
        exec_code.extend_from_slice(&[0x60, 0x00, 0x60, 0x00, 0xfd]);

        let small_pc = exec_code.len() as u8;
        exec_code[jump_small_ph] = small_pc;
        exec_code.push(0x5b); // JUMPDEST
        exec_code.push(0x6f);
        exec_code.extend_from_slice(&p_small.to_be_bytes());
        let jump_pay_ph = exec_code.len() + 1;
        exec_code.extend_from_slice(&[0x60, 0x00, 0x56]); // PUSH1 pay_pc; JUMP

        let big_pc = exec_code.len() as u8;
        exec_code[jump_big_ph] = big_pc;
        exec_code.push(0x5b); // JUMPDEST
        exec_code.push(0x6f);
        exec_code.extend_from_slice(&p_big.to_be_bytes());

        let pay_pc = exec_code.len() as u8;
        exec_code[jump_pay_ph] = pay_pc;
        exec_code.push(0x5b); // JUMPDEST
        exec_code.extend_from_slice(&[0x60, 0x00, 0x52]); // MSTORE(0, profit)
        exec_code.extend_from_slice(&[0x60, 0x00, 0x60, 0x00, 0x60, 0x20, 0x60, 0x00, 0x60, 0x00]);
        exec_code.push(0x73);
        exec_code.extend_from_slice(weth.as_slice());
        exec_code.extend_from_slice(&[0x5a, 0xf1, 0x00]); // GAS; CALL; STOP

        let weth_bc = decode_compact_bytecode(&encode_compact_bytecode(&mock_weth_code)).unwrap();
        let weth_ch = weth_bc.hash_slow();
        let exec_bc = decode_compact_bytecode(&encode_compact_bytecode(&exec_code)).unwrap();
        let exec_ch = exec_bc.hash_slow();

        let state_db = Arc::new(StateDb::new_memory_only(
            StateDbConfig::production_strict(),
        ));
        state_db.seed_verified_block_state(
            100,
            parent_hash,
            [
                (
                    owner,
                    Some(
                        RethAccount {
                            nonce: 1,
                            balance: U256::from(10_000_000_000_000_000_000u128),
                            code_hash: KECCAK256_EMPTY,
                        }
                        .to_account_info(),
                    ),
                ),
                (
                    executor,
                    Some(
                        RethAccount {
                            nonce: 1,
                            balance: U256::ZERO,
                            code_hash: exec_ch,
                        }
                        .to_account_info(),
                    ),
                ),
                (
                    weth,
                    Some(
                        RethAccount {
                            nonce: 1,
                            balance: U256::ZERO,
                            code_hash: weth_ch,
                        }
                        .to_account_info(),
                    ),
                ),
            ],
            vec![((weth, bal_slot), U256::from(1_000_000_000_000_000_000u128))],
            [(weth_ch, weth_bc), (exec_ch, exec_bc)],
            &[],
        );
        let revm = Arc::new(
            RevmCoreInner::new_inproc(Arc::clone(&state_db), 4).expect("strict revm core"),
        );

        // Identical non-monotonic `+1 -> -1 -> +10` template on EVERY seat (tests both per-seat
        // `run_full_coarse_grid` AND `R3aExecDedupKey` separation between chunk-0 and tail seats!).
        let mk_non_mono_cycle = move |cycle_index: u32| -> SizingCycleInput {
            let tpl = CachedCycleTemplate {
                key: CycleTemplateKey {
                    funding_source: "flash".to_string(),
                    funding_id: Some("aave".to_string()),
                    action_adapter_id: "botvm".to_string(),
                    execution_adapter: "v5".to_string(),
                    route_key: format!("rk-nm-{cycle_index}"),
                    leg_versions: Vec::new(),
                    block_identity: format!("{parent_hash:#x}"),
                    max_amount_in_dec: "64000000000000000000".to_string(),
                    compiler_authority_epoch: 1,
                },
                rotated_edge_ids: vec![format!("e-nm-{cycle_index}-0"), format!("e-nm-{cycle_index}-1")],
                flash_token: weth,
                profit_token: weth,
                profit_to_weth_num: None,
                profit_to_weth_den: None,
                tail_conversion_edge_id: None,
                max_flash_amount: U256::from(64_000_000_000_000_000_000u128),
                max_flash_amount_weth: Some(U256::from(64_000_000_000_000_000_000u128)),
                max_amount_in: U256::from(64_000_000_000_000_000_000u128),
                pre_balance_slot: Some(bal_slot),
                template_bytes: vec![0u8; 64],
                amount_offsets_16: Vec::new(),
                amount_offsets_32: vec![32],
                min_return_offsets_32: Vec::new(),
                leg_version_pairs: Vec::new(),
            };
            SizingCycleInput {
                cycle_index,
                source: SizingCycleSource::CachedTemplate(Box::new(tpl)),
                conflict_resources: vec![format!("pool-nm:{cycle_index}")],
                prop_amm_legs: Vec::new(),
                dependencies: WaveDependencyVersions::default(),
                pre_balance_slot: Some(bal_slot),
                gas_limit: Some(500_000),
                standalone_tx_gas_measured: true,
                custom_coarse_amounts: None,
                per_cycle_overrides: Vec::new(),
            }
        };

        let target_env = WireTargetEnv {
            number: 101,
            timestamp: 1_798_200_012,
            gas_limit: 30_000_000,
            base_fee_per_gas: 10_000_000_000,
            fee_recipient: Address::ZERO,
            prevrandao: None,
            excess_blob_gas: 0,
        };

        let revm_t = Arc::clone(&revm);
        std::thread::Builder::new()
            .name("mev-coord-p0-01".to_string())
            .spawn(move || {
                let clock = VirtualClock::new(1_798_200_012_000);
                let flat_engine = SizingEngine::new(
                    SizingEngineConfig {
                        coarse_chunk_size: usize::MAX,
                        fine_chunk_size: usize::MAX,
                        fine_probe_count: 0,
                        enable_whale_extrapolation: false,
                        ..SizingEngineConfig::default()
                    },
                    Arc::clone(&revm_t),
                    None,
                    crate::settlement::SettlementAndPacker::new(
                        crate::settlement::SettlementConfig::default(),
                    ),
                );
                let c10_engine = SizingEngine::new(
                    SizingEngineConfig {
                        coarse_chunk_size: 4,
                        fine_chunk_size: 2,
                        fine_probe_count: 0,
                        enable_whale_extrapolation: false,
                        ..SizingEngineConfig::default()
                    },
                    revm_t,
                    None,
                    crate::settlement::SettlementAndPacker::new(
                        crate::settlement::SettlementConfig::default(),
                    ),
                );

                // Specifically test N=6 (where seats 0..4 early-stop at +1 and seats 4..6 scan full
                // grid past the -1 dip to find +10!) PLUS representative seat counts across 1..=28!
                for &n in &[1usize, 2, 3, 4, 5, 6, 7, 8, 9, 10, 14, 16, 26, 28] {
                    let cycles: Vec<SizingCycleInput> =
                        (0..n).map(|i| mk_non_mono_cycle(i as u32)).collect();
                    let req = SizingRequest {
                        source: OpportunitySource::StateStream,
                        chain_id: 1,
                        parent_hash,
                        compiler_authority_epoch: 1,
                        target_env: target_env.clone(),
                        blob_base_fee: None,
                        executor_address: executor,
                        owner_address: owner,
                        base_r3a_overrides: Vec::new(),
                        forbidden_r2_harness_addresses: Vec::new(),
                        required_code_bundle_ids: Vec::new(),
                        cycles,
                        deadline_ms: u64::MAX,
                        cancel_flag: Arc::new(AtomicBool::new(false)),
                    };
                    let flat = flat_engine
                        .size_cycles(&req, None, &clock)
                        .expect("flat sizing must succeed");
                    let c10 = c10_engine
                        .size_cycles(&req, None, &clock)
                        .expect("c10 chunked sizing must succeed");
                    assert_eq!(flat.cycles.len(), n, "n={n}");
                    assert_eq!(flat.best_candidates, c10.best_candidates, "n={n}");
                    assert_eq!(flat.settlement_inputs, c10.settlement_inputs, "n={n}");
                    for (f, c) in flat.cycles.iter().zip(c10.cycles.iter()) {
                        assert_eq!(f.optimal_amount_in_raw, c.optimal_amount_in_raw, "n={n} seat={}", f.cycle_index);
                        assert_eq!(f.gross_profit_weth, c.gross_profit_weth, "n={n} seat={}", f.cycle_index);
                        assert_eq!(f.trials, c.trials, "n={n} seat={}", f.cycle_index);
                    }
                    if n == 6 {
                        // Seats 0..4 (C10 chunk len=4 -> run_full_coarse_grid=false): stop at +1 (1e15)!
                        for cyc in flat.cycles.iter().take(4) {
                            assert_eq!(cyc.gross_profit_weth, U256::from(p_small));
                            assert_eq!(cyc.optimal_amount_in_raw, U256::from(amt0));
                        }
                        // Seats 4 & 5 (C10 tail chunk len=2 -> run_full_coarse_grid=true): scan past
                        // the -1 revert dip and recover +10 (10e15) at 0.35 WETH, matching C10 bit-for-bit!
                        for cyc in flat.cycles.iter().skip(4).take(2) {
                            assert_eq!(cyc.gross_profit_weth, U256::from(p_big));
                            assert_eq!(cyc.optimal_amount_in_raw, U256::from(amt2));
                        }
                    }
                }
            })
            .expect("spawn mev-coord-p0-01")
            .join()
            .expect("join mev-coord-p0-01");
    }

    #[test]
    fn c12_3b_sizing_engine_recovers_mid_tier_preserves_whales_and_prunes_3_hard_reverts() {
        let _hot_test_guard = crate::HOT_POOL_TEST_LOCK.blocking_lock();
        use alloy_primitives::{address, keccak256, KECCAK256_EMPTY};
        use mev_contracts::VirtualClock;
        use mev_revm::state_db::{
            decode_compact_bytecode, encode_compact_bytecode, RethAccount, StateDb, StateDbConfig,
        };

        // Verify canonical 6-point WETH grid remains intact (`[0.01, 0.06, 0.35, 2, 11, 64]` WETH).
        assert_eq!(
            COARSE_WETH_AMOUNTS_WEI,
            [
                10_000_000_000_000_000,
                60_000_000_000_000_000,
                350_000_000_000_000_000,
                2_000_000_000_000_000_000,
                11_000_000_000_000_000_000,
                64_000_000_000_000_000_000,
            ]
        );

        let owner = address!("1212121212121212121212121212121212121212");
        let executor = address!("3434343434343434343434343434343434343434");
        let weth = WETH_ADDRESS;
        let parent_hash = B256::repeat_byte(0x3b);

        let mut slot_key_bytes = [0u8; 64];
        slot_key_bytes[12..32].copy_from_slice(executor.as_slice());
        slot_key_bytes[63] = 3;
        let bal_slot = U256::from_be_bytes(keccak256(slot_key_bytes).0);

        // Mock WETH: adds CALLDATALOAD(0) to `bal_slot`.
        let mut mock_weth_code = Vec::new();
        mock_weth_code.push(0x7f);
        mock_weth_code.extend_from_slice(&bal_slot.to_be_bytes::<32>());
        mock_weth_code.extend_from_slice(&[0x54, 0x60, 0x00, 0x35, 0x01]);
        mock_weth_code.push(0x7f);
        mock_weth_code.extend_from_slice(&bal_slot.to_be_bytes::<32>());
        mock_weth_code.extend_from_slice(&[0x55, 0x00]);

        // Table-driven mock executor keyed by `slot = CALLDATALOAD(0) + CALLDATALOAD(32)`:
        //   val == 0 -> REVERT (AuthenticRevert)
        //   val == 1 -> STOP with 0 profit (clean NonPositive)
        //   val >= 2 -> CALL mock WETH with `val` profit (Positive)
        let mut exec_code = Vec::new();
        // val = SLOAD(CALLDATALOAD(0) + CALLDATALOAD(32))
        exec_code.extend_from_slice(&[0x60, 0x00, 0x35, 0x60, 0x20, 0x35, 0x01, 0x54]);
        // if val == 0 -> revert
        exec_code.extend_from_slice(&[0x80, 0x15, 0x61, 0x00, 0x00, 0x57]);
        let j_rev = exec_code.len() - 3;
        // if val == 1 -> stop (clean NonPositive)
        exec_code.extend_from_slice(&[0x80, 0x60, 0x01, 0x14, 0x61, 0x00, 0x00, 0x57]);
        let j_zero = exec_code.len() - 3;
        // Positive: MSTORE(0, val); CALL(gas, weth, 0, 0, 32, 0, 0); STOP
        exec_code.extend_from_slice(&[
            0x60, 0x00, 0x52, 0x60, 0x00, 0x60, 0x00, 0x60, 0x20, 0x60, 0x00, 0x60, 0x00, 0x73,
        ]);
        exec_code.extend_from_slice(weth.as_slice());
        exec_code.extend_from_slice(&[0x5a, 0xf1, 0x00]);
        let off_zero = exec_code.len();
        exec_code.extend_from_slice(&[0x5b, 0x50, 0x00]); // JUMPDEST; POP; STOP
        let off_rev = exec_code.len();
        exec_code.extend_from_slice(&[0x5b, 0x60, 0x00, 0x60, 0x00, 0xfd]); // JUMPDEST; REVERT
        exec_code[j_rev] = (off_rev >> 8) as u8;
        exec_code[j_rev + 1] = (off_rev & 0xff) as u8;
        exec_code[j_zero] = (off_zero >> 8) as u8;
        exec_code[j_zero + 1] = (off_zero & 0xff) as u8;

        let weth_bc = decode_compact_bytecode(&encode_compact_bytecode(&mock_weth_code)).unwrap();
        let weth_ch = weth_bc.hash_slow();
        let exec_bc = decode_compact_bytecode(&encode_compact_bytecode(&exec_code)).unwrap();
        let exec_ch = exec_bc.hash_slow();

        let p_mid = U256::from(300_000_000_000_000u128); // +300 uETH
        let p_whale = U256::from(5_000_000_000_000_000u128); // +5000 uETH
        let tag_codex = U256::from(1u64) << 200;
        let tag_whale = U256::from(2u64) << 200;
        let tag_dead = U256::from(3u64) << 200;
        let tag_decoy = U256::from(4u64) << 200;

        let mut storages = vec![((weth, bal_slot), U256::from(1_000_000_000_000_000_000u128))];
        // Seat 0 (Codex mid-tier): 0.01=rev, 0.06=+300 uETH, 0.35/2/11/64=rev
        storages.push(((executor, tag_codex + U256::from(COARSE_WETH_AMOUNTS_WEI[1])), p_mid));
        // Seat 1 (Whale): 0.01/0.06/0.35=NonPos (1), 2=NonPos (1), 64=+5000 uETH
        for idx in [0usize, 1, 2, 3] {
            storages.push((
                (executor, tag_whale + U256::from(COARSE_WETH_AMOUNTS_WEI[idx])),
                U256::from(1u64),
            ));
        }
        storages.push(((executor, tag_whale + U256::from(COARSE_WETH_AMOUNTS_WEI[5])), p_whale));
        // Seat 2 (3-hard-revert dead): 0.01/0.06/0.35=rev (0), sentinel +5000 uETH at 2 & 64 WETH must NOT execute!
        storages.push(((executor, tag_dead + U256::from(COARSE_WETH_AMOUNTS_WEI[3])), p_whale));
        storages.push(((executor, tag_dead + U256::from(COARSE_WETH_AMOUNTS_WEI[5])), p_whale));
        // Seat 3 (Decoy so total_seats=4 -> `run_full_coarse_grid=false` for all 4 seats under P0-01!)
        storages.push(((executor, tag_decoy + U256::from(COARSE_WETH_AMOUNTS_WEI[0])), p_mid));

        let state_db = Arc::new(StateDb::new_memory_only(StateDbConfig::production_strict()));
        state_db.seed_verified_block_state(
            100,
            parent_hash,
            [
                (
                    owner,
                    Some(
                        RethAccount {
                            nonce: 1,
                            balance: U256::from(10_000_000_000_000_000_000u128),
                            code_hash: KECCAK256_EMPTY,
                        }
                        .to_account_info(),
                    ),
                ),
                (
                    executor,
                    Some(
                        RethAccount {
                            nonce: 1,
                            balance: U256::ZERO,
                            code_hash: exec_ch,
                        }
                        .to_account_info(),
                    ),
                ),
                (
                    weth,
                    Some(
                        RethAccount {
                            nonce: 1,
                            balance: U256::ZERO,
                            code_hash: weth_ch,
                        }
                        .to_account_info(),
                    ),
                ),
            ],
            storages,
            [(weth_ch, weth_bc), (exec_ch, exec_bc)],
            &[],
        );
        let revm = Arc::new(
            RevmCoreInner::new_inproc(Arc::clone(&state_db), 4).expect("strict revm core"),
        );

        let mk_cycle = |cycle_index: u32, tag: U256| -> SizingCycleInput {
            let mut tpl_bytes = vec![0u8; 64];
            tpl_bytes[0..32].copy_from_slice(&tag.to_be_bytes::<32>());
            let tpl = CachedCycleTemplate {
                key: CycleTemplateKey {
                    funding_source: "flash".to_string(),
                    funding_id: Some("aave".to_string()),
                    action_adapter_id: "botvm".to_string(),
                    execution_adapter: "v5".to_string(),
                    route_key: format!("rk-3b-{cycle_index}"),
                    leg_versions: Vec::new(),
                    block_identity: format!("{parent_hash:#x}"),
                    max_amount_in_dec: "64000000000000000000".to_string(),
                    compiler_authority_epoch: 1,
                },
                rotated_edge_ids: vec![format!("e-3b-{cycle_index}-0"), format!("e-3b-{cycle_index}-1")],
                flash_token: weth,
                profit_token: weth,
                profit_to_weth_num: None,
                profit_to_weth_den: None,
                tail_conversion_edge_id: None,
                max_flash_amount: U256::from(COARSE_WETH_AMOUNTS_WEI[5]),
                max_flash_amount_weth: Some(U256::from(COARSE_WETH_AMOUNTS_WEI[5])),
                max_amount_in: U256::from(COARSE_WETH_AMOUNTS_WEI[5]),
                pre_balance_slot: Some(bal_slot),
                template_bytes: tpl_bytes,
                amount_offsets_16: Vec::new(),
                amount_offsets_32: vec![32],
                min_return_offsets_32: Vec::new(),
                leg_version_pairs: Vec::new(),
            };
            SizingCycleInput {
                cycle_index,
                source: SizingCycleSource::CachedTemplate(Box::new(tpl)),
                conflict_resources: vec![format!("pool-3b:{cycle_index}")],
                prop_amm_legs: Vec::new(),
                dependencies: WaveDependencyVersions::default(),
                pre_balance_slot: Some(bal_slot),
                gas_limit: Some(500_000),
                standalone_tx_gas_measured: true,
                custom_coarse_amounts: None,
                per_cycle_overrides: Vec::new(),
            }
        };

        let req = SizingRequest {
            source: OpportunitySource::StateStream,
            chain_id: 1,
            parent_hash,
            compiler_authority_epoch: 1,
            target_env: WireTargetEnv {
                number: 101,
                timestamp: 1_798_800_500,
                gas_limit: 30_000_000,
                base_fee_per_gas: 1_000_000_000,
                fee_recipient: Address::ZERO,
                prevrandao: None,
                excess_blob_gas: 0,
            },
            blob_base_fee: None,
            executor_address: executor,
            owner_address: owner,
            base_r3a_overrides: Vec::new(),
            forbidden_r2_harness_addresses: Vec::new(),
            required_code_bundle_ids: Vec::new(),
            cycles: vec![
                mk_cycle(0, tag_codex),
                mk_cycle(1, tag_whale),
                mk_cycle(2, tag_dead),
                mk_cycle(3, tag_decoy),
            ],
            deadline_ms: u64::MAX,
            cancel_flag: Arc::new(AtomicBool::new(false)),
        };

        let out = std::thread::Builder::new()
            .name("mev-coord-c12-3b".to_string())
            .spawn(move || {
                let clock = VirtualClock::new(1_798_800_500_000);
                let engine = SizingEngine::new(
                    SizingEngineConfig {
                        fine_probe_count: 0,
                        enable_whale_extrapolation: false,
                        ..SizingEngineConfig::default()
                    },
                    revm,
                    None,
                    crate::settlement::SettlementAndPacker::new(
                        crate::settlement::SettlementConfig::default(),
                    ),
                );
                engine.size_cycles(&req, None, &clock).expect("sizing must succeed")
            })
            .expect("spawn mev-coord-c12-3b")
            .join()
            .expect("join mev-coord-c12-3b");

        assert_eq!(out.cycles.len(), 4);
        // Seat 0: Codex 0.06 WETH mid-tier winner recovered; 2/11/64 WETH skipped!
        assert_eq!(out.cycles[0].pruned_stage, None);
        assert_eq!(out.cycles[0].optimal_amount_in_raw, U256::from(COARSE_WETH_AMOUNTS_WEI[1]));
        assert_eq!(out.cycles[0].gross_profit_weth, p_mid);
        assert!(out.cycles[0].trials[..3].iter().all(|t| !t.not_run));
        assert!(out.cycles[0].trials[3..].iter().all(|t| t.not_run));

        // Seat 1: NonPositive [0.01, 0.06, 0.35] triggers whale fallback and catches 64 WETH!
        assert_eq!(out.cycles[1].pruned_stage, None);
        assert_eq!(out.cycles[1].optimal_amount_in_raw, U256::from(COARSE_WETH_AMOUNTS_WEI[5]));
        assert_eq!(out.cycles[1].gross_profit_weth, p_whale);

        // Seat 2: 3 hard reverts `[0.01, 0.06, 0.35]` prune at StageA without executing 2/11/64 WETH!
        assert_eq!(out.cycles[2].pruned_stage, Some(WireMdbxR3aPrunedStage::StageA));
        assert_eq!(out.cycles[2].gross_profit_weth, U256::ZERO);
        assert!(out.cycles[2].trials[..3].iter().all(|t| !t.not_run));
        assert!(out.cycles[2].trials[3..].iter().all(|t| t.not_run));
    }

    #[test]
    fn c14_4_r3a_adaptive_upper_extension_exceeds_64_weth_when_monotonic_26738713() {
        let _hot_test_guard = crate::HOT_POOL_TEST_LOCK.blocking_lock();
        use alloy_primitives::{address, keccak256, KECCAK256_EMPTY};
        use mev_contracts::VirtualClock;
        use mev_revm::state_db::{
            decode_compact_bytecode, encode_compact_bytecode, RethAccount, StateDb, StateDbConfig,
        };

        let owner = address!("4141414141414141414141414141414141414141");
        let executor = address!("5252525252525252525252525252525252525252");
        let weth = WETH_ADDRESS;
        let usdc = address!("a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48");
        let parent_hash = B256::repeat_byte(0xc4);

        let mut slot_key_bytes = [0u8; 64];
        slot_key_bytes[12..32].copy_from_slice(executor.as_slice());
        slot_key_bytes[63] = 3;
        let bal_slot = U256::from_be_bytes(keccak256(slot_key_bytes).0);

        // Mock WETH: adds CALLDATALOAD(0) to `bal_slot`.
        let mut mock_weth_code = Vec::new();
        mock_weth_code.push(0x7f);
        mock_weth_code.extend_from_slice(&bal_slot.to_be_bytes::<32>());
        mock_weth_code.extend_from_slice(&[0x54, 0x60, 0x00, 0x35, 0x01]);
        mock_weth_code.push(0x7f);
        mock_weth_code.extend_from_slice(&bal_slot.to_be_bytes::<32>());
        mock_weth_code.extend_from_slice(&[0x55, 0x00]);

        // Parameterized quadratic mock executor:
        //   calldata[0..32]   = lin_num   (linear coeff numerator)
        //   calldata[32..64]  = x         (patched `amount_in_raw`)
        //   calldata[64..96]  = quad_den  (quadratic denominator on `(x / scale)^2`)
        //   calldata[96..128] = scale     (divisor before squaring)
        //   calldata[128..160]= hard_cap  (revert if x > hard_cap)
        // Computes:
        //   if x > hard_cap -> REVERT
        //   lin = (x * lin_num) / 1_000_000
        //   xs  = x / scale
        //   quad = (xs * xs) / quad_den
        //   if quad >= lin -> REVERT
        //   profit = lin - quad -> CALL mock WETH
        let mut exec_code = Vec::new();
        // x = CALLDATALOAD(32)
        exec_code.extend_from_slice(&[0x60, 0x20, 0x35]); // [x]
        // Check x > hard_cap (CALLDATALOAD(128)) -> revert
        exec_code.extend_from_slice(&[0x60, 0x80, 0x35, 0x81, 0x11]); // [x, x > hard_cap]
        let j_rev_cap = exec_code.len() + 1;
        exec_code.extend_from_slice(&[0x61, 0x00, 0x00, 0x57]); // PUSH2 rev_pc; JUMPI
        // lin = (x * CALLDATALOAD(0)) / 1_000_000 -> [x, lin]
        exec_code.extend_from_slice(&[0x80, 0x60, 0x00, 0x35, 0x02]); // [x, x*lin_num]
        exec_code.extend_from_slice(&[0x62, 0x0f, 0x42, 0x40, 0x90, 0x04]); // PUSH3 1e6; SWAP1; DIV -> [x, lin]
        // xs = x / CALLDATALOAD(96) -> [x, lin, xs]
        exec_code.extend_from_slice(&[0x60, 0x60, 0x35, 0x82, 0x04]); // [x, lin, xs]
        // quad = (xs * xs) / CALLDATALOAD(64) -> [x, lin, quad]
        exec_code.extend_from_slice(&[0x80, 0x02, 0x60, 0x40, 0x35, 0x90, 0x04]);
        // if !(quad < lin) -> revert
        exec_code.extend_from_slice(&[0x81, 0x81, 0x10, 0x15]); // DUP2(lin), DUP2(quad), LT(quad<lin), ISZERO
        let j_rev_neg = exec_code.len() + 1;
        exec_code.extend_from_slice(&[0x61, 0x00, 0x00, 0x57]); // PUSH2 rev_pc; JUMPI
        // profit = lin - quad
        exec_code.extend_from_slice(&[0x90, 0x03]); // [x, profit]
        exec_code.extend_from_slice(&[
            0x60, 0x00, 0x52, // MSTORE(0, profit)
            0x60, 0x00, 0x60, 0x00, 0x60, 0x20, 0x60, 0x00, 0x60, 0x00, 0x73,
        ]);
        exec_code.extend_from_slice(weth.as_slice());
        exec_code.extend_from_slice(&[0x5a, 0xf1, 0x00]); // GAS; CALL; STOP
        let rev_pc = exec_code.len();
        exec_code.extend_from_slice(&[0x5b, 0x60, 0x00, 0x60, 0x00, 0xfd]); // JUMPDEST; REVERT
        exec_code[j_rev_cap] = (rev_pc >> 8) as u8;
        exec_code[j_rev_cap + 1] = (rev_pc & 0xff) as u8;
        exec_code[j_rev_neg] = (rev_pc >> 8) as u8;
        exec_code[j_rev_neg + 1] = (rev_pc & 0xff) as u8;

        let weth_bc = decode_compact_bytecode(&encode_compact_bytecode(&mock_weth_code)).unwrap();
        let weth_ch = weth_bc.hash_slow();
        let exec_bc = decode_compact_bytecode(&encode_compact_bytecode(&exec_code)).unwrap();
        let exec_ch = exec_bc.hash_slow();

        let state_db = Arc::new(StateDb::new_memory_only(StateDbConfig::production_strict()));
        state_db.seed_verified_block_state(
            26_738_712,
            parent_hash,
            [
                (
                    owner,
                    Some(
                        RethAccount {
                            nonce: 1,
                            balance: U256::from(10_000_000_000_000_000_000u128),
                            code_hash: KECCAK256_EMPTY,
                        }
                        .to_account_info(),
                    ),
                ),
                (
                    executor,
                    Some(
                        RethAccount {
                            nonce: 1,
                            balance: U256::ZERO,
                            code_hash: exec_ch,
                        }
                        .to_account_info(),
                    ),
                ),
                (
                    weth,
                    Some(
                        RethAccount {
                            nonce: 1,
                            balance: U256::ZERO,
                            code_hash: weth_ch,
                        }
                        .to_account_info(),
                    ),
                ),
            ],
            vec![((weth, bal_slot), U256::from(1_000_000_000_000_000_000u128))],
            [(weth_ch, weth_bc), (exec_ch, exec_bc)],
            &[],
        );
        let revm = Arc::new(
            RevmCoreInner::new_inproc(Arc::clone(&state_db), 4).expect("strict revm core"),
        );

        let mk_quad_cycle = |cycle_index: u32,
                             flash_token: Address,
                             max_amount_in: U256,
                             custom_coarse: Option<Vec<U256>>,
                             lin_num: u128,
                             quad_den: u128,
                             scale: u128,
                             hard_cap: u128|
         -> SizingCycleInput {
            let mut tpl_bytes = vec![0u8; 160];
            tpl_bytes[0..32].copy_from_slice(&U256::from(lin_num).to_be_bytes::<32>());
            tpl_bytes[64..96].copy_from_slice(&U256::from(quad_den).to_be_bytes::<32>());
            tpl_bytes[96..128].copy_from_slice(&U256::from(scale).to_be_bytes::<32>());
            tpl_bytes[128..160].copy_from_slice(&U256::from(hard_cap).to_be_bytes::<32>());
            let tpl = CachedCycleTemplate {
                key: CycleTemplateKey {
                    funding_source: "flash".to_string(),
                    funding_id: Some("morpho".to_string()),
                    action_adapter_id: "botvm".to_string(),
                    execution_adapter: "v5".to_string(),
                    route_key: format!("rk-c14-4-{cycle_index}"),
                    leg_versions: Vec::new(),
                    block_identity: format!("{parent_hash:#x}"),
                    max_amount_in_dec: max_amount_in.to_string(),
                    compiler_authority_epoch: 1,
                },
                rotated_edge_ids: vec![format!("e-c14-4-{cycle_index}-0"), format!("e-c14-4-{cycle_index}-1")],
                flash_token,
                profit_token: weth,
                profit_to_weth_num: None,
                profit_to_weth_den: None,
                tail_conversion_edge_id: (flash_token != weth).then(|| "e-tail-weth".to_string()),
                max_flash_amount: max_amount_in,
                max_flash_amount_weth: Some(U256::from(1_000_000_000_000_000_000_000u128)),
                max_amount_in,
                pre_balance_slot: Some(bal_slot),
                template_bytes: tpl_bytes,
                amount_offsets_16: Vec::new(),
                amount_offsets_32: vec![32],
                min_return_offsets_32: Vec::new(),
                leg_version_pairs: Vec::new(),
            };
            SizingCycleInput {
                cycle_index,
                source: SizingCycleSource::CachedTemplate(Box::new(tpl)),
                conflict_resources: vec![format!("pool-c14-4:{cycle_index}")],
                prop_amm_legs: Vec::new(),
                dependencies: WaveDependencyVersions::default(),
                pre_balance_slot: Some(bal_slot),
                gas_limit: Some(500_000),
                standalone_tx_gas_measured: true,
                custom_coarse_amounts: custom_coarse,
                per_cycle_overrides: Vec::new(),
            }
        };

        // Seat 0: Normal frame peaking at ~2 WETH (< 64 WETH) -> MUST run ZERO adaptive trials!
        //   profit(x) = x/100 - (x/1e9)^2 / 400 => peak at x = 2 WETH (0.01 WETH), 11W/64W revert!
        let seat_normal = mk_quad_cycle(
            0,
            weth,
            U256::from(1_000_000_000_000_000_000_000u128),
            None,
            10_000,
            400,
            1_000_000_000,
            u128::MAX,
        );

        // Seat 1: Exact `26738713 tx[230]` non-WETH USDC flashloan + WETH profit tail!
        //   Coarse = [15.35, 92.08, 537.15, 3069.44, 16881.94, 98222.18] USDC (0.01..64 WETH)
        //   profit(u_usdc) = u * 6.83e9 - u^2 * 21_907 (in wei, u = x_raw / 1e6):
        //     lin = x_raw * 6_830_000_000 / 1_000_000 = x_raw * 6_830
        //     xs  = x_raw / 1_000  => xs^2 = x_raw^2 / 1e6 => quad = xs^2 * 21_907 / 1e6 = xs^2 / 45
        //     Exact peak: x_raw ≈ 153_675_000_000 (~$153.7k / ~100W) -> ~525 uETH vs 456 uETH @ 64W!
        let usdc_coarse_713: Vec<U256> = vec![
            U256::from(15_347_215u128),
            U256::from(92_083_290u128),
            U256::from(537_152_525u128),
            U256::from(3_069_443_000u128),
            U256::from(16_881_936_500u128),
            U256::from(98_222_176_000u128),
        ];
        let seat_26738713 = mk_quad_cycle(
            1,
            usdc,
            U256::from(10_000_000_000_000u128), // $10M Morpho USDC flash cap
            Some(usdc_coarse_713),
            6_830_000_000,
            45,
            1_000,
            u128::MAX,
        );

        // Seat 2: Monotonically rising WETH curve peaking at 256 WETH -> extends 128W & 256W!
        //   profit(x) = x/100 - (x/1e9)^2 / 51200 => peak at 256 WETH = 1.28 WETH!
        let seat_weth_256 = mk_quad_cycle(
            2,
            weth,
            U256::from(2_048_000_000_000_000_000_000u128),
            None,
            10_000,
            51_200,
            1_000_000_000,
            u128::MAX,
        );

        // Seat 3: Monotonically rising WETH curve with hard revert cliff at 90 WETH ->
        //   128W (2x) REVERTS -> MUST stop immediately WITHOUT ever probing 256W (4x)!
        let seat_weth_cliff_90 = mk_quad_cycle(
            3,
            weth,
            U256::from(2_048_000_000_000_000_000_000u128),
            None,
            10_000,
            51_200,
            1_000_000_000,
            90_000_000_000_000_000_000u128,
        );

        // Seat 4: Exact `26738058 seq=1119` USDC curve with 4,579 USDC inventory cliff above
        //   3,049 USDC (`coarse = [15.25, 91.48, 533.62, 3049.23, 16770.77 (REV), 97575.39]`)!
        //   profit(x_raw) = x_raw * 10_660_000 - (x_raw / 1000)^2 / 1456 (peaks right at cliff ~4,579 USDC = ~34 mE!)
        let usdc_coarse_058: Vec<U256> = vec![
            U256::from(15_246_155u128),
            U256::from(91_476_927u128),
            U256::from(533_615_409u128),
            U256::from(3_049_230_911u128),
            U256::from(16_770_770_010u128),
            U256::from(97_575_389_152u128),
        ];
        let seat_26738058_cliff = mk_quad_cycle(
            4,
            usdc,
            U256::from(10_000_000_000_000u128),
            Some(usdc_coarse_058),
            10_660_000_000_000,
            1_456,
            1_000,
            4_579_000_000u128,
        );

        // Seat 5: `26738058 seq=1119` Variant B (coarse upper wall ends at `3,049.23 USDC` with
        //   higher flash cap): adaptive Step 1 probes `2x = 6,098.46 USDC` (REVERTS at 4,579 cliff)
        //   -> stops immediately without probing `4x`, then `WhaleFine` refines `(3049, 6098)` to
        //   `~4,500 USDC` (`> 33 mE`)!
        let usdc_coarse_058_wall: Vec<U256> = vec![
            U256::from(15_246_155u128),
            U256::from(91_476_927u128),
            U256::from(533_615_409u128),
            U256::from(3_049_230_911u128),
        ];
        let seat_26738058_wall = mk_quad_cycle(
            5,
            usdc,
            U256::from(10_000_000_000_000u128),
            Some(usdc_coarse_058_wall),
            10_660_000_000_000,
            1_456,
            1_000,
            4_579_000_000u128,
        );

        let mk_req = |cycle: SizingCycleInput| SizingRequest {
            source: OpportunitySource::StateStream,
            chain_id: 1,
            parent_hash,
            compiler_authority_epoch: 1,
            target_env: WireTargetEnv {
                number: 26_738_713,
                timestamp: 1_798_580_460,
                gas_limit: 30_000_000,
                base_fee_per_gas: 89_352_174, // real block 26738713 basefee (~0.0894 gwei)
                fee_recipient: Address::ZERO,
                prevrandao: None,
                excess_blob_gas: 0,
            },
            blob_base_fee: None,
            executor_address: executor,
            owner_address: owner,
            base_r3a_overrides: Vec::new(),
            forbidden_r2_harness_addresses: Vec::new(),
            required_code_bundle_ids: Vec::new(),
            cycles: vec![cycle],
            deadline_ms: u64::MAX,
            cancel_flag: Arc::new(AtomicBool::new(false)),
        };

        let req_norm = mk_req(seat_normal);
        let req_713 = mk_req(seat_26738713);
        let req_256 = mk_req(seat_weth_256);
        let req_cliff90 = mk_req(seat_weth_cliff_90);
        let req_058_cliff = mk_req(seat_26738058_cliff);
        let req_058_wall = mk_req(seat_26738058_wall);

        let (out_norm, out_713, out_256, out_cliff90, out_058_cliff, out_058_wall) =
            std::thread::Builder::new()
                .name("mev-coord-c14-4-r3a".to_string())
                .spawn(move || {
                    let clock = VirtualClock::new(1_798_580_460_000);
                    let engine = SizingEngine::new(
                        SizingEngineConfig {
                            enable_whale_extrapolation: true,
                            ..SizingEngineConfig::default()
                        },
                        revm,
                        None,
                        crate::settlement::SettlementAndPacker::new(
                            crate::settlement::SettlementConfig::default(),
                        ),
                    );
                    (
                        engine.size_cycles(&req_norm, None, &clock).expect("norm"),
                        engine.size_cycles(&req_713, None, &clock).expect("713"),
                        engine.size_cycles(&req_256, None, &clock).expect("256"),
                        engine.size_cycles(&req_cliff90, None, &clock).expect("cliff90"),
                        engine.size_cycles(&req_058_cliff, None, &clock).expect("058_cliff"),
                        engine.size_cycles(&req_058_wall, None, &clock).expect("058_wall"),
                    )
                })
                .expect("spawn mev-coord-c14-4-r3a")
                .join()
                .expect("join mev-coord-c14-4-r3a");

        // 1. Normal frame (peak < 64 WETH): ZERO extra adaptive/whale REVM trials!
        assert_eq!(out_norm.whale_cycles_run, 0);
        let r_norm = &out_norm.cycles[0];
        assert!(!r_norm.whale_triggered, "peak < 64 WETH MUST NOT trigger adaptive upper extension");
        assert!(r_norm.whale_probes.is_empty());
        assert!(
            !r_norm
                .trials
                .iter()
                .any(|t| matches!(t.phase, SizingTrialPhase::Whale | SizingTrialPhase::WhaleFine)),
            "normal frame MUST execute ZERO whale/adaptive REVM trials"
        );
        assert_eq!(r_norm.optimal_amount_in_raw, U256::from(2_000_000_000_000_000_000u128));

        // 2. `26738713 tx[230]` USDC flash + WETH tail: extends past 64W ($98.2k) to 128W ($196.4k),
        //    stops at 256W ($392.9k) drop/revert, and refines onto ~$150k (~98W) (> 520 uETH vs 456 uETH @ 64W)!
        assert_eq!(out_713.whale_cycles_run, 1);
        let r_713 = &out_713.cycles[0];
        assert!(
            r_713.whale_triggered,
            "26738713 USDC monotonically rising at 64W ($98.2k) MUST trigger adaptive upper extension"
        );
        let whale_amts_713: Vec<U256> = r_713
            .trials
            .iter()
            .filter(|t| t.phase == SizingTrialPhase::Whale)
            .map(|t| t.amount_in_raw)
            .collect();
        assert_eq!(
            whale_amts_713,
            vec![
                U256::from(98_222_176_000u128 * 2),
                U256::from(98_222_176_000u128 * 4),
            ]
        );
        assert!(
            r_713.optimal_amount_in_raw > U256::from(130_000_000_000u128)
                && r_713.optimal_amount_in_raw < U256::from(180_000_000_000u128),
            "26738713 optimal USDC size must land near ~$150k (~98W), got {}",
            r_713.optimal_amount_in_raw
        );
        assert!(
            r_713.gross_profit_weth > U256::from(520_000_000_000_000u128),
            "26738713 extended gross profit must exceed 520 uETH (vs 456 uETH @ 64W cap), got {}",
            r_713.gross_profit_weth
        );

        // 3. WETH monotonic to 256 WETH: probes 128W and 256W, hits exact 256 WETH = 1.28 WETH!
        assert_eq!(out_256.whale_cycles_run, 1);
        let r_256 = &out_256.cycles[0];
        assert!(r_256.whale_triggered);
        let whale_amts_256: Vec<U256> = r_256
            .trials
            .iter()
            .filter(|t| t.phase == SizingTrialPhase::Whale)
            .map(|t| t.amount_in_raw)
            .collect();
        assert_eq!(
            whale_amts_256,
            vec![
                U256::from(128_000_000_000_000_000_000u128),
                U256::from(256_000_000_000_000_000_000u128),
            ]
        );
        assert_eq!(r_256.optimal_amount_in_raw, U256::from(256_000_000_000_000_000_000u128));
        assert_eq!(r_256.gross_profit_weth, U256::from(1_280_000_000_000_000_000u128));

        // 4. WETH cliff at 90 WETH: 128W reverts -> MUST stop immediately WITHOUT probing 256W!
        assert_eq!(out_cliff90.whale_cycles_run, 1);
        let r_cliff90 = &out_cliff90.cycles[0];
        assert!(r_cliff90.whale_triggered);
        let whale_amts_90: Vec<U256> = r_cliff90
            .trials
            .iter()
            .filter(|t| t.phase == SizingTrialPhase::Whale)
            .map(|t| t.amount_in_raw)
            .collect();
        assert_eq!(
            whale_amts_90,
            vec![U256::from(128_000_000_000_000_000_000u128)],
            "MUST stop immediately after 128W reverts without probing 256W!"
        );
        assert!(
            r_cliff90.optimal_amount_in_raw > U256::from(64_000_000_000_000_000_000u128)
                && r_cliff90.optimal_amount_in_raw <= U256::from(90_000_000_000_000_000_000u128),
            "WhaleFine must refine interior peak between 64W and 90W cliff, got {}",
            r_cliff90.optimal_amount_in_raw
        );

        // 5. `26738058 seq=1119` (4,579 USDC inventory cliff above 3,049 USDC):
        //    (a) Full grid (16,770 USDC reverts): ZERO extra Stage 3 trials, near-right cliff
        //        fine probe captures ~4,421 USDC (> 32 mE vs 26.1 mE @ 3,049 USDC)!
        assert_eq!(out_058_cliff.whale_cycles_run, 0);
        let r_058 = &out_058_cliff.cycles[0];
        assert!(!r_058.whale_triggered, "16,770 USDC already reverted so Stage 3 runs 0 extra trials");
        assert!(
            r_058.optimal_amount_in_raw > U256::from(4_000_000_000u128)
                && r_058.optimal_amount_in_raw <= U256::from(4_579_000_000u128),
            "26738058 must capture near-cliff size > 4,000 USDC (<= 4,579 USDC), got {}",
            r_058.optimal_amount_in_raw
        );
        assert!(
            r_058.gross_profit_weth > U256::from(32_000_000_000_000_000u128),
            "26738058 gross profit must jump from 26.1 mE to > 32 mE, got {}",
            r_058.gross_profit_weth
        );

        //    (b) Upper-wall grid ending at 3,049 USDC: adaptive Step 1 probes 2x = 6,098 USDC (REV),
        //        stops immediately without 4x, and WhaleFine refines to ~4,500 USDC (> 33 mE)!
        assert_eq!(out_058_wall.whale_cycles_run, 1);
        let r_058_w = &out_058_wall.cycles[0];
        assert!(r_058_w.whale_triggered);
        let whale_amts_058: Vec<U256> = r_058_w
            .trials
            .iter()
            .filter(|t| t.phase == SizingTrialPhase::Whale)
            .map(|t| t.amount_in_raw)
            .collect();
        assert_eq!(
            whale_amts_058,
            vec![U256::from(3_049_230_911u128 * 2)],
            "MUST stop immediately after 2x (6,098 USDC) reverts without probing 4x!"
        );
        assert!(
            r_058_w.optimal_amount_in_raw > U256::from(4_300_000_000u128)
                && r_058_w.optimal_amount_in_raw <= U256::from(4_579_000_000u128),
            "26738058 upper-wall extension must refine near ~4,500 USDC, got {}",
            r_058_w.optimal_amount_in_raw
        );
        assert!(
            r_058_w.gross_profit_weth > U256::from(33_000_000_000_000_000u128),
            "26738058 upper-wall gross profit must exceed 33 mE, got {}",
            r_058_w.gross_profit_weth
        );
    }
}
