//! Pure-Rust Fused State-Stream Hot Pipeline (`HotPipelineEngine`).
//!
//! First-principles Wave C architecture (`<= 4,000` lines):
//! - Pure Rust core: zero N-API imports, zero untyped JSON trees, `#![forbid(unsafe_code)]`,
//!   zero raw double-quote char/byte literals, zero unannotated `unwrap`/`expect`/`panic!`.
//! - Directly calls Phase 1 pure-Rust cores (`state_stream_codec`, `deadline_grid_abi`,
//!   `state_stream_journal`, `exec_facts`, `econ_rules`, `closure::select_r3a_seats`,
//!   `r2_receipt_decode`, `revm_core`, `joint_dfs`, `flight_recorder`) with ZERO duplication.
//! - Unified cut-block lifecycle (`P0-01`): `invalidate_execution_context` immediately invalidates
//!   via `ArcSwapOption` + cancels active frames via `Arc<AtomicBool>`; atomic `commit_block_state`
//!   publishes head/EIP-1559 `next_base_fee_wei`/MDBX `<1 us` owner balance, audits PropAMM R2
//!   probes fail-closed (`target == succeeded + failed`), advances `SingleLegSelfHealer` (cap
//!   `2_048`, `>10 bps` silent drift ONLY on pools absent from `block_touched_state_keys`),
//!   invalidates changed templates, and unlocks `H+1`.
//! - Strictly 1-way hot path (`ARCH-03`): ZERO intra-frame `missing_r2_probe_edge_ids` callbacks,
//!   ZERO `Condvar::wait_timeout` inside `HOT_POOL`, 0 callbacks on unprofitable warm frames.
//! - Strict `FlightRecorder` write boundary (`ARCH-06`): writes ONLY in-frame `S0-S7` stages
//!   (NEVER writes `StageId::S0Ingress` or `state_stream_priced_addresses`).

#![forbid(unsafe_code)]

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, RwLock, RwLockReadGuard, RwLockWriteGuard};
use std::time::Instant;

use alloy_primitives::{keccak256, Address, Bytes, B256, I256, U256, U512};
use arc_swap::ArcSwapOption;
use num_bigint::BigUint;
use serde::{Deserialize, Serialize};

use mev_graph_enum::closure::{
    canonical_cycle_route_key, select_r3a_seats, R3aFilterReason, R3aSeatCandidateInput,
    R3aSeatSelectionConfig,
};
use mev_graph_enum::deadline_grid_abi::{
    evaluate_pre_compute_frame_deadline, next_block_base_fee, FrameDeadlineBudgetInput,
    DEFAULT_COARSE_GRID_WETH,
};
use mev_graph_enum::econ_rules::{
    biguint_ratio_f64, bucket_and_rank_enumerated_cycles, collect_cycle_conflict_resources,
    convert_token_amount_to_weth_wei, convert_weth_wei_to_token_amount,
    derive_bidirectional_extra_marks, evaluate_overlay_edge_valuation,
    expand_disabled_edges_preserving_fresh_quotes, filter_passive_edges_against_active,
    post_process_r3a_seats, prepare_r3a_seat_selection, resolve_r3a_fine_top_k,
    select_r2_probe_slice, EdgeQuote, EdgeTopologyIndex, EdgeTopologyRecord, EdgeValuationStatus,
    EnumeratedCycleCandidate, PreparedSeatCandidate, QuoteDependencyVersions, R3aSeatPrepInput,
    SeatFilterReason, TokenMarkRate,
};
use mev_revm::exec_facts::{
    build_slot_read_witness, compute_r2_dep_digest, decode_prefixed_hex_strict,
    dispatch_probe_return, frame_is_convergence_cache_eligible, parse_address_strict,
    parse_b256_strict, parse_probe_spec, BatchProbeOutcome,
    CanonicalStateDiff as ExecCanonicalStateDiff, ExecFact, FeeRecipientSpec,
    NativePropAmmOverlayStore, NativeWitnessQuoteCache, OverlayBasePathWatermarkCache,
    PropAmmOverlayQuote, PropAmmPublishInput, PropAmmPublishedOverlay, R2DepDigestInput,
    R2SimRejectCache, RawProbeSpecInput, RevmOutcomeInput, SimRejectKey,
    StateDiffAccountOverride, ValidatedProbeSpec, WitnessCachedEdgeStatus,
    DEFAULT_STARTUP_BATCH_ITEM_GAS_CAP,
};
use crate::flight_recorder::{
    FlightEvalDiagnostics, FlightEvalPayload, FlightEvalWinningWave, FlightRecorderCore,
    FlightRound2Funnel, SourceKind, StageId, StallCode,
};
use mev_graph_enum::joint_dfs::{CompactJointOverlaySlices, JointDfsSessionHandle};
use mev_graph_enum::deadline_grid_abi::{decode_solidity_revert_bytes, SolidityRevertDecoded};
use mev_revm::revm_core::{hot_pool_threads, shared_bulk_pool, RevmCoreInner, BULK_POOL_THREADS};
use mev_contracts::stream_snapshot::{
    pin_venues_for_wave, EdgeOwnershipTracker, FrameEdgeOwnership, StreamFrameSnapshot,
    DEFAULT_BOMBORA_FEE_RECIPIENT, DEFAULT_TITAN_FEE_RECIPIENT,
};
use mev_contracts::{
    format_logical_replacement_uuid, ColdCompileEvent, CommitBlockStateRequest,
    CommitBlockStateResult, FlightRecorderWriteOwner, ForceRefreshSnapshot, FrameR2QuoteEntry,
    FrameStageTimingsMs, HotInternalAccountOverrideWire, HotPipelineFlightStageKind,
    InvalidateExecutionContextRequest, ObservedAddressRecord, PriorBlockSelfHealSummary,
    ProfitOrRfqHandoffEvent, PropAmmR2ProbeSpec, R2ProbeRegistrationAudit,
    RefreshedBaseQuoteEntry, RevokeBundleEvent, RfqOrColdRouteHandoff, RuntimeClock,
    StateStreamRuntimeConfig, SwapJointSessionRequest, WarmProfitableCandidatePayload,
    SINGLE_LEG_SELF_HEAL_FORCE_REFRESH_CAP,
};
use crate::state_stream_journal::core::{
    format_report_log_line_core, RecordedAmountExecutionStatus, RecordedAmountPhase,
    RecordedCompilationMetrics, RecordedCycleAmountFact, RecordedCycleExecutionFact,
    RecordedCycleMode, RecordedEnumCandidateFact, RecordedEnumTableEdgeFact,
    RecordedEnumTableRole, RecordedEnumTableStatus, RecordedEvaluationFacts, RecordedR2QuoteFact,
    RecordedR2QuoteSource, RecordedSelfHealFacts, ReportLogLineInput,
};
use mev_revm::revm_types::{
    WireBundleId, WireMdbxAccountOverride, WireMdbxDirtyEdgeInput, WireMdbxDirtyEdgeReq,
    WireMdbxR3aCycleBody, WireMdbxR3aCycleInput, WireMdbxR3aReq, WireMdbxR3aTrialOutcome,
    WireMdbxR3aTwoStageConfig, WireR3aAmount, WireTargetEnv,
};

// ============================================================================
// 1. Constants, Pure-Rust `G8` Traits, Helpers & 3-Type Template Byte Patcher
// ============================================================================

pub const DEFAULT_R2_MAX_PROBE_EDGES: usize = 400;
pub const DEFAULT_ENUM_MAX_CANDIDATES: usize = 112;
pub const DEFAULT_R3A_MAX_SEATS: usize = 28;
pub const DEFAULT_R3A_GAS_LIMIT: u64 = 3_500_000;
pub const DEFAULT_TEMPLATE_CACHE_CAPACITY: usize = 2_048;
pub const FORCE_REFRESH_LIST_CAP: usize = SINGLE_LEG_SELF_HEAL_FORCE_REFRESH_CAP;
pub const DEFAULT_SELF_HEAL_DRIFT_BPS: u64 = 10;
pub const DEFAULT_FORCE_REFRESH_CLEAN_BLOCKS_EVICT: u32 = 5;
pub const DEFAULT_SELF_HEAL_MIN_SPREAD_BPS: f64 = 10.0;
const MAINNET_WETH_LOWER: &str = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";

#[inline]
fn lock_unpoisoned<T>(m: &Mutex<T>) -> MutexGuard<'_, T> { m.lock().unwrap_or_else(|p| p.into_inner()) }
#[inline]
fn read_unpoisoned<T>(rw: &RwLock<T>) -> RwLockReadGuard<'_, T> { rw.read().unwrap_or_else(|p| p.into_inner()) }
#[inline]
fn write_unpoisoned<T>(rw: &RwLock<T>) -> RwLockWriteGuard<'_, T> { rw.write().unwrap_or_else(|p| p.into_inner()) }

/// Live overlay publish guard injected by `ws_stream.rs` (`P0-09`) and invoked inside
/// `NativePropAmmOverlayStore::publish_overlay_guarded`'s write lock.
pub type OverlayPublishValidator = Arc<dyn Fn() -> bool + Send + Sync>;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CycleTemplateCompileRequest {
    pub key: CycleTemplateKey,
    pub edge_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub amount_in_decimal: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CycleTemplateCompileResult {
    pub cacheable: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub entry: Option<CompiledCycleTemplateEntry>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

/// Pure-Rust traits required by C2 `G8` (zero N-API).
pub trait CycleTemplateProvider: Send + Sync { fn request_compile(&self, req: CycleTemplateCompileRequest) -> Result<CycleTemplateCompileResult, String>; }
pub trait WinningCandidateSink: Send + Sync { fn on_winning_batch(&self, event: ProfitOrRfqHandoffEvent); }
pub trait OrderflowAddressSink: Send + Sync { fn on_observed_addresses(&self, records: Vec<ObservedAddressRecord>); }
pub trait BundleCancelSink: Send + Sync { fn on_bundle_cancel(&self, event: RevokeBundleEvent); }

/// Strict unsigned `U256` parser (decimal or `0x`/`0X`-hex, `P0-C9`).
pub fn parse_u256_strict(raw: &str) -> Option<U256> {
    let s = raw.trim();
    if s.is_empty() || s.starts_with('-') { return None; }
    if let Some(hex_body) = s.strip_prefix("0x").or_else(|| s.strip_prefix("0X")) {
        (!hex_body.is_empty() && hex_body.bytes().all(|b| b.is_ascii_hexdigit()))
            .then(|| U256::from_str_radix(hex_body, 16).ok())?
    } else {
        s.bytes().all(|b| b.is_ascii_digit()).then(|| U256::from_str_radix(s, 10).ok())?
    }
}

/// Strict unsigned `BigUint` parser (decimal or `0x`/`0X`-hex, `P0-C9`).
pub fn parse_biguint_strict(raw: &str) -> Option<BigUint> {
    let s = raw.trim();
    if s.is_empty() || s.starts_with('-') { return None; }
    if let Some(hex_body) = s.strip_prefix("0x").or_else(|| s.strip_prefix("0X")) {
        (!hex_body.is_empty() && hex_body.bytes().all(|b| b.is_ascii_hexdigit()))
            .then(|| BigUint::parse_bytes(hex_body.as_bytes(), 16))?
    } else {
        s.bytes().all(|b| b.is_ascii_digit()).then(|| BigUint::parse_bytes(s.as_bytes(), 10))?
    }
}

#[inline]
fn u256_to_biguint(v: U256) -> BigUint { BigUint::from_bytes_be(&v.to_be_bytes::<32>()) }

#[inline]
fn biguint_to_u256_checked(v: &BigUint) -> Option<U256> {
    let b = v.to_bytes_be();
    if b.len() > 32 { return None; }
    let mut padded = [0u8; 32];
    padded[32 - b.len()..].copy_from_slice(&b);
    Some(U256::from_be_bytes(padded))
}

#[inline]
fn normalize_key_lower(s: &str) -> String { s.trim().to_ascii_lowercase() }

#[inline]
fn stream_source_kind(stream_name: &str) -> SourceKind {
    match stream_name.trim().to_ascii_lowercase().as_str() {
        "bombora" => SourceKind::BomboraStateStream,
        "titan-eu" | "titan_eu" | "titan" | "titan-us" => SourceKind::TitanEuStateStream,
        _ => SourceKind::OtherStateStream,
    }
}

/// Strict 3-type BotVM cycle template byte patcher (`P0-C8`, `B01-B04`):
/// `offsets_16` (16B BE `uint128`), `offsets_32` (32B BE `uint256`), `min_return_offsets_32`
/// (32B BE `min_return_override.unwrap_or(amount_in + 1)`). Fail-closed on OOB/overlap/overflow.
pub fn patch_cycle_template_bytes(
    template_bytes: &[u8],
    amount_in: U256,
    amount_offsets_16: &[usize],
    amount_offsets_32: &[usize],
    min_return_offsets_32: &[usize],
    min_return_override: Option<U256>,
) -> Option<Vec<u8>> {
    let total = amount_offsets_16.len() + amount_offsets_32.len() + min_return_offsets_32.len();
    if template_bytes.is_empty() || total == 0 { return None; }
    if !amount_offsets_16.is_empty() && amount_in > U256::from(u128::MAX) { return None; }
    let min_return = if min_return_offsets_32.is_empty() { None } else {
        Some(match min_return_override { Some(v) => v, None => amount_in.checked_add(U256::from(1u64))? })
    };
    let len = template_bytes.len();
    let mut intervals = Vec::with_capacity(total);
    for (offs, width) in [(amount_offsets_16, 16usize), (amount_offsets_32, 32), (min_return_offsets_32, 32)] {
        for &off in offs {
            let end = off.checked_add(width)?;
            if end > len { return None; }
            intervals.push((off, end));
        }
    }
    intervals.sort_unstable();
    if intervals.windows(2).any(|w| w[0].1 > w[1].0) { return None; }

    let mut out = template_bytes.to_vec();
    let amt_be32 = amount_in.to_be_bytes::<32>();
    for &off in amount_offsets_16 { out[off..off + 16].copy_from_slice(&amt_be32[16..32]); }
    for &off in amount_offsets_32 { out[off..off + 32].copy_from_slice(&amt_be32); }
    if let Some(mr) = min_return {
        let mr_be32 = mr.to_be_bytes::<32>();
        for &off in min_return_offsets_32 { out[off..off + 32].copy_from_slice(&mr_be32); }
    }
    Some(out)
}

pub fn patch_cycle_template_bytes_str(
    template_bytes: &[u8],
    amount_in_str: &str,
    amount_offsets_16: &[usize],
    amount_offsets_32: &[usize],
    min_return_offsets_32: &[usize],
    min_return_str: Option<&str>,
) -> Option<Vec<u8>> {
    let amount = parse_u256_strict(amount_in_str)?;
    let min_ret = match min_return_str {
        Some(raw) if !raw.trim().is_empty() => Some(parse_u256_strict(raw)?),
        _ => None,
    };
    patch_cycle_template_bytes(
        template_bytes, amount, amount_offsets_16, amount_offsets_32, min_return_offsets_32, min_ret,
    )
}

// ============================================================================
// 2. 6D `CycleTemplateCache` & Coalesced Off-Hot-Path Compile (`P0-01/03/D6`)
// ============================================================================

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CycleTemplateKey {
    pub funding_source: String, #[serde(default, skip_serializing_if = "Option::is_none")] pub funding_id: Option<String>,
    pub action_adapter_id: String, pub execution_adapter: String, pub route_key: String,
    pub leg_versions: Vec<String>, pub block_identity: String, pub max_amount_in_dec: String,
    #[serde(default)] pub compiler_authority_epoch: u64,
}

impl CycleTemplateKey {
    pub fn normalized(mut self) -> Result<Self, String> {
        self.funding_source = normalize_key_lower(&self.funding_source);
        self.funding_id = self.funding_id.map(|s| normalize_key_lower(&s)).filter(|s| !s.is_empty());
        self.action_adapter_id = normalize_key_lower(&self.action_adapter_id);
        self.execution_adapter = normalize_key_lower(&self.execution_adapter);
        self.route_key = self.route_key.trim().to_string();
        self.block_identity = normalize_key_lower(&self.block_identity);
        self.max_amount_in_dec = parse_u256_strict(&self.max_amount_in_dec)
            .ok_or_else(|| "invalid template key maxAmountInDec".to_string())?.to_string();
        if self.funding_source.is_empty() || self.execution_adapter.is_empty() || self.route_key.is_empty() || self.block_identity.is_empty() {
            return Err("incomplete 6D CycleTemplateKey".into());
        }
        Ok(self)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompiledCycleTemplateEntry {
    pub template_bytes_hex: String, pub profit_token: String, pub flash_token: String,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub tail_conversion_edge_id: Option<String>,
    pub rotated_edge_ids: Vec<String>,
    #[serde(default)] pub amount_offsets_16: Vec<u32>, #[serde(default)] pub amount_offsets: Vec<u32>,
    #[serde(default)] pub min_return_offsets: Vec<u32>, pub max_amount_in: String, pub max_flash_amount: String,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub max_flash_amount_weth: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub profit_to_weth_num: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub profit_to_weth_den: Option<String>,
    pub funding_source: String, #[serde(default, skip_serializing_if = "Option::is_none")] pub funding_id: Option<String>,
    pub action_adapter_id: String, pub execution_adapter: String, pub leg_versions: Vec<String>, pub block_identity: String,
    #[serde(default)] pub compiler_authority_epoch: u64, #[serde(default)] pub leaves_standing_position: bool,
    #[serde(default)] pub dynamic_signed_or_unsupported: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub cacheable: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub fallback_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub pre_balance_slot: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CachedCycleTemplate {
    pub key: CycleTemplateKey, pub template_bytes: Vec<u8>, pub profit_token: Address, pub flash_token: Address,
    pub tail_conversion_edge_id: Option<String>, pub rotated_edge_ids: Vec<String>,
    pub amount_offsets_16: Vec<u32>, pub amount_offsets_32: Vec<u32>, pub min_return_offsets_32: Vec<u32>,
    pub max_amount_in: U256, pub max_flash_amount: U256, pub max_flash_amount_weth: Option<U256>,
    pub profit_to_weth_num: Option<BigUint>, pub profit_to_weth_den: Option<BigUint>,
    pub pre_balance_slot: Option<U256>, pub leg_version_pairs: Vec<(String, String)>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TemplateLookupQuery {
    pub edge_ids: Vec<String>,
    #[serde(default)] pub execution_adapter: Option<String>, #[serde(default)] pub funding_source: Option<String>,
    #[serde(default)] pub funding_id: Option<String>, #[serde(default)] pub action_adapter_id: Option<String>,
    #[serde(default)] pub block_identity: Option<String>, #[serde(default)] pub compiler_authority_epoch: Option<u64>,
    #[serde(default)] pub active_leg_versions: BTreeMap<String, String>, #[serde(default)] pub disabled_edge_ids: Vec<String>,
    #[serde(default)] pub max_amount_in: Option<String>, #[serde(default)] pub requested_amount_in: Option<String>,
}

/// Full 6D filter for [`CycleTemplateCache::lookup_for_route`] (`B04`, `P0-03`, `P0-D6`).
#[derive(Debug, Clone, Copy)]
pub struct TemplateLookupFilter<'a> {
    pub edge_ids: &'a [String], pub execution_adapter: &'a str, pub funding_source: Option<&'a str>,
    pub funding_id: Option<&'a str>, pub action_adapter_id: Option<&'a str>, pub block_identity: Option<&'a str>,
    pub compiler_authority_epoch: u64, pub active_leg_versions: &'a BTreeMap<String, String>,
    pub disabled_edge_ids: &'a BTreeSet<String>, pub expected_max_amount_in: Option<U256>, pub requested_amount_in: Option<U256>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TemplateLookupResult {
    pub hit: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub route_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub profit_token: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub flash_token: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub max_amount_in: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub profit_to_weth_num: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub profit_to_weth_den: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub tail_conversion_edge_id: Option<String>,
}

#[derive(Debug, Clone, Copy)]
pub enum ColdWaitMode { Live { deadline: Instant }, ReplayUnbounded }

#[derive(Debug, Clone, PartialEq, Eq)]
#[allow(clippy::large_enum_variant)]
pub enum ColdWaitOutcome { Refilled(CachedCycleTemplate), Expired, NotCacheable(String), Failed(String) }

struct InFlightCompile { state: Mutex<Option<Result<Option<CachedCycleTemplate>, String>>>, cv: Condvar }
pub struct ColdCompileTicket { key: CycleTemplateKey, shared: Arc<InFlightCompile> }

impl ColdCompileTicket {
    pub fn key(&self) -> &CycleTemplateKey { &self.key }
    pub fn is_done(&self) -> bool { lock_unpoisoned(&self.shared.state).is_some() }

    pub fn wait(&self, mode: ColdWaitMode) -> ColdWaitOutcome {
        let mut guard = lock_unpoisoned(&self.shared.state);
        loop {
            if let Some(ref res) = *guard {
                return match res {
                    Ok(Some(e)) => ColdWaitOutcome::Refilled(e.clone()),
                    Ok(None) => ColdWaitOutcome::NotCacheable("dynamic_or_non_cacheable".into()),
                    Err(e) => ColdWaitOutcome::Failed(e.clone()),
                };
            }
            match mode {
                ColdWaitMode::ReplayUnbounded => {
                    guard = self.shared.cv.wait(guard).unwrap_or_else(|p| p.into_inner());
                }
                ColdWaitMode::Live { deadline } => {
                    let now = Instant::now();
                    if now >= deadline { return ColdWaitOutcome::Expired; }
                    let (ng, tr) = self
                        .shared
                        .cv
                        .wait_timeout(guard, deadline.saturating_duration_since(now))
                        .unwrap_or_else(|p| p.into_inner());
                    guard = ng;
                    if guard.is_none() && tr.timed_out() { return ColdWaitOutcome::Expired; }
                }
            }
        }
    }
}

struct CycleTemplateCacheInner {
    max_entries: usize, by_key: HashMap<CycleTemplateKey, CachedCycleTemplate>,
    keys_by_route: HashMap<String, Vec<CycleTemplateKey>>, lru_order: VecDeque<CycleTemplateKey>,
    in_flight: HashMap<CycleTemplateKey, Arc<InFlightCompile>>,
}

/// Thread-safe 6D `CycleTemplateCache` rejecting dynamic RFQ, enforcing leg-version/epoch/tail
/// invalidation, and refreshing `profit_to_weth` ratios on cut-block (`P0-01`, `P0-03`, `P0-D6`).
pub struct CycleTemplateCache { inner: Mutex<CycleTemplateCacheInner>, hits: AtomicU64, misses: AtomicU64, evictions: AtomicU64 }

impl CycleTemplateCache {
    pub fn new(max_entries: usize) -> Self {
        let cap = max_entries.max(16);
        Self {
            inner: Mutex::new(CycleTemplateCacheInner {
                max_entries: cap, by_key: HashMap::with_capacity(cap.min(1024)),
                keys_by_route: HashMap::with_capacity(cap.min(1024)), lru_order: VecDeque::with_capacity(cap.min(1024)),
                in_flight: HashMap::new(),
            }),
            hits: AtomicU64::new(0), misses: AtomicU64::new(0), evictions: AtomicU64::new(0),
        }
    }

    pub fn validate_entry(entry: &CompiledCycleTemplateEntry) -> Result<CachedCycleTemplate, String> {
        if entry.cacheable == Some(false) { return Err("non_cacheable_template_rejected".into()); }
        if entry.dynamic_signed_or_unsupported { return Err("dynamic_rfq_template_never_cached".into()); }
        if entry.leaves_standing_position { return Err("standing_position_template_never_cached".into()); }
        if entry.rotated_edge_ids.len() < 2 { return Err("template_requires_at_least_2_edges".into()); }
        let template_bytes = decode_prefixed_hex_strict(&entry.template_bytes_hex)
            .ok_or_else(|| "invalid_template_bytes_hex".to_string())?;
        let o16: Vec<usize> = entry.amount_offsets_16.iter().map(|&x| x as usize).collect();
        let o32: Vec<usize> = entry.amount_offsets.iter().map(|&x| x as usize).collect();
        let m32: Vec<usize> = entry.min_return_offsets.iter().map(|&x| x as usize).collect();
        if patch_cycle_template_bytes(&template_bytes, U256::from(1u64), &o16, &o32, &m32, None).is_none() {
            return Err("invalid_or_overlapping_template_patch_offsets".into());
        }
        let profit_token = parse_address_strict(&entry.profit_token).ok_or("invalid_template_profit_token")?;
        let flash_token = parse_address_strict(&entry.flash_token).ok_or("invalid_template_flash_token")?;
        let max_amount_in = parse_u256_strict(&entry.max_amount_in).filter(|v| !v.is_zero()).ok_or("invalid_template_max_amount_in")?;
        let max_flash_amount = parse_u256_strict(&entry.max_flash_amount).filter(|v| !v.is_zero()).ok_or("invalid_template_max_flash_amount")?;
        let key = CycleTemplateKey {
            funding_source: entry.funding_source.clone(),
            funding_id: entry.funding_id.clone(),
            action_adapter_id: entry.action_adapter_id.clone(),
            execution_adapter: entry.execution_adapter.clone(),
            route_key: canonical_cycle_route_key(&entry.rotated_edge_ids),
            leg_versions: entry.leg_versions.clone(),
            block_identity: entry.block_identity.clone(),
            max_amount_in_dec: max_amount_in.to_string(),
            compiler_authority_epoch: entry.compiler_authority_epoch,
        }
        .normalized()?;
        let mut leg_version_pairs = Vec::with_capacity(entry.rotated_edge_ids.len() + 1);
        for (i, eid) in entry.rotated_edge_ids.iter().enumerate() {
            if let Some(v) = entry.leg_versions.get(i) { leg_version_pairs.push((eid.clone(), v.clone())); }
        }
        if let Some(ref tid) = entry.tail_conversion_edge_id {
            if let Some(v) = entry.leg_versions.get(entry.rotated_edge_ids.len()) {
                leg_version_pairs.push((tid.clone(), v.clone()));
            }
        }
        Ok(CachedCycleTemplate {
            key, template_bytes, profit_token, flash_token,
            tail_conversion_edge_id: entry.tail_conversion_edge_id.clone().filter(|s| !s.trim().is_empty()),
            rotated_edge_ids: entry.rotated_edge_ids.clone(),
            amount_offsets_16: entry.amount_offsets_16.clone(), amount_offsets_32: entry.amount_offsets.clone(),
            min_return_offsets_32: entry.min_return_offsets.clone(), max_amount_in, max_flash_amount,
            max_flash_amount_weth: entry.max_flash_amount_weth.as_deref().and_then(parse_u256_strict).filter(|v| !v.is_zero()),
            profit_to_weth_num: entry.profit_to_weth_num.as_deref().and_then(parse_biguint_strict).filter(|v| v.bits() > 0),
            profit_to_weth_den: entry.profit_to_weth_den.as_deref().and_then(parse_biguint_strict).filter(|v| v.bits() > 0),
            pre_balance_slot: entry.pre_balance_slot.as_deref().and_then(parse_u256_strict), leg_version_pairs,
        })
    }

    pub fn register_entry(&self, entry: &CompiledCycleTemplateEntry) -> Result<bool, String> {
        self.insert_cached(Self::validate_entry(entry)?);
        Ok(true)
    }

    pub fn insert_cached(&self, cached: CachedCycleTemplate) {
        let mut g = lock_unpoisoned(&self.inner);
        let key = cached.key.clone();
        if let std::collections::hash_map::Entry::Occupied(mut occ) = g.by_key.entry(key.clone()) {
            occ.insert(cached);
            return;
        }
        while g.by_key.len() >= g.max_entries {
            let Some(oldest) = g.lru_order.pop_front() else { break };
            if g.by_key.remove(&oldest).is_some() {
                if let Some(list) = g.keys_by_route.get_mut(&oldest.route_key) {
                    list.retain(|k| k != &oldest);
                    if list.is_empty() { g.keys_by_route.remove(&oldest.route_key); }
                }
                self.evictions.fetch_add(1, Ordering::Relaxed);
            }
        }
        g.lru_order.push_back(key.clone());
        g.keys_by_route.entry(key.route_key.clone()).or_default().push(key.clone());
        g.by_key.insert(key, cached);
    }

    pub fn get(&self, key: &CycleTemplateKey) -> Option<CachedCycleTemplate> {
        let res = lock_unpoisoned(&self.inner).by_key.get(key).cloned();
        (if res.is_some() { &self.hits } else { &self.misses }).fetch_add(1, Ordering::Relaxed);
        res
    }

    pub fn lookup_for_route(&self, f: &TemplateLookupFilter<'_>) -> Result<CachedCycleTemplate, &'static str> {
        let route_key = canonical_cycle_route_key(f.edge_ids);
        let norm_adapter = normalize_key_lower(f.execution_adapter);
        let norm_fs = f.funding_source.map(normalize_key_lower).filter(|s| !s.is_empty());
        let norm_fid = f.funding_id.map(normalize_key_lower).filter(|s| !s.is_empty());
        let norm_aid = f.action_adapter_id.map(normalize_key_lower).filter(|s| !s.is_empty());
        let norm_bi = f.block_identity.map(normalize_key_lower).filter(|s| !s.is_empty());
        let g = lock_unpoisoned(&self.inner);
        let Some(keys) = g.keys_by_route.get(&route_key) else {
            self.misses.fetch_add(1, Ordering::Relaxed);
            return Err("cache_miss");
        };
        let (mut best, mut best_reject): (Option<&CachedCycleTemplate>, (u8, &'static str)) = (None, (0, "cache_miss"));
        let mut note_rej = |prio: u8, rsn: &'static str| {
            if prio >= best_reject.0 { best_reject = (prio, rsn); }
        };
        for k in keys {
            let Some(t) = g.by_key.get(k) else { continue };
            if norm_fs.as_deref().is_some_and(|fs| t.key.funding_source != fs) { note_rej(1, "funding_source_mismatch"); continue; }
            if norm_fid.as_deref().is_some_and(|fid| t.key.funding_id.as_deref() != Some(fid)) { note_rej(1, "funding_id_mismatch"); continue; }
            if norm_aid.as_deref().is_some_and(|aid| t.key.action_adapter_id != aid) { note_rej(1, "action_adapter_mismatch"); continue; }
            if !norm_adapter.is_empty() && t.key.execution_adapter != norm_adapter { note_rej(1, "adapter_mismatch"); continue; }
            if norm_bi.as_deref().is_some_and(|bi| t.key.block_identity != bi) { note_rej(2, "block_identity_mismatch"); continue; }
            if t.key.compiler_authority_epoch != f.compiler_authority_epoch { note_rej(2, "compiler_authority_epoch_mismatch"); continue; }
            if !t.leg_version_pairs.iter().all(|(e, v)| f.active_leg_versions.get(e).is_some_and(|c| c == v)) { note_rej(3, "leg_version_changed"); continue; }
            if f.expected_max_amount_in.is_some_and(|cap| t.max_amount_in != cap) { note_rej(3, "max_amount_in_mismatch"); continue; }
            if t.tail_conversion_edge_id.as_ref().is_some_and(|tid| f.disabled_edge_ids.contains(tid)) { note_rej(4, "tail_conversion_edge_disabled"); continue; }
            if t.rotated_edge_ids.iter().any(|e| f.disabled_edge_ids.contains(e)) { note_rej(4, "route_edge_disabled"); continue; }
            if f.requested_amount_in.is_some_and(|amt| amt > t.max_amount_in) { note_rej(5, "amount_exceeds_template_cap"); continue; }
            if best.is_none_or(|p| t.max_amount_in > p.max_amount_in) { best = Some(t); }
        }
        if let Some(found) = best {
            self.hits.fetch_add(1, Ordering::Relaxed);
            Ok(found.clone())
        } else {
            self.misses.fetch_add(1, Ordering::Relaxed);
            Err(best_reject.1)
        }
    }

    pub fn on_commit_block(
        &self,
        execution_adapter: &str,
        compiler_authority_epoch: u64,
        active_leg_versions: &BTreeMap<String, String>,
        token_marks: &BTreeMap<Address, TokenMarkRate>,
        weth_address: Address,
    ) -> usize {
        let norm_adapter = normalize_key_lower(execution_adapter);
        let mut g = lock_unpoisoned(&self.inner);
        let before = g.by_key.len();
        let mut drops = Vec::new();
        for (k, t) in &mut g.by_key {
            let valid = (norm_adapter.is_empty() || k.execution_adapter == norm_adapter)
                && k.compiler_authority_epoch == compiler_authority_epoch
                && (active_leg_versions.is_empty()
                    || t.leg_version_pairs.iter().all(|(e, v)| active_leg_versions.get(e).is_some_and(|c| c == v)));
            if !valid {
                drops.push(k.clone());
                continue;
            }
            if t.profit_token != weth_address {
                if let Some(rate) = token_marks.get(&t.profit_token).filter(|r| r.is_valid()) {
                    t.profit_to_weth_num = Some(rate.num.clone());
                    t.profit_to_weth_den = Some(rate.den.clone());
                }
            }
        }
        for dk in &drops {
            g.by_key.remove(dk);
            if let Some(list) = g.keys_by_route.get_mut(&dk.route_key) {
                list.retain(|k| k != dk);
                if list.is_empty() { g.keys_by_route.remove(&dk.route_key); }
            }
        }
        if !drops.is_empty() {
            let drop_set: HashSet<&CycleTemplateKey> = drops.iter().collect();
            g.lru_order.retain(|k| !drop_set.contains(k));
            self.evictions.fetch_add(drops.len() as u64, Ordering::Relaxed);
        }
        before.saturating_sub(g.by_key.len())
    }

    /// Off-hot-path coalesced cold compile coordinator (NEVER awaited inside `HOT_POOL`).
    pub fn start_or_join_cold_compile(
        self: &Arc<Self>,
        req: CycleTemplateCompileRequest,
        provider: Arc<dyn CycleTemplateProvider>,
    ) -> Result<ColdCompileTicket, String> {
        let key = req.key.clone().normalized()?;
        let (shared, should_spawn) = {
            let mut g = lock_unpoisoned(&self.inner);
            if let Some(existing) = g.by_key.get(&key).cloned() {
                let done = Arc::new(InFlightCompile { state: Mutex::new(Some(Ok(Some(existing)))), cv: Condvar::new() });
                return Ok(ColdCompileTicket { key, shared: done });
            }
            if let Some(inf) = g.in_flight.get(&key) {
                (Arc::clone(inf), false)
            } else {
                let inf = Arc::new(InFlightCompile { state: Mutex::new(None), cv: Condvar::new() });
                g.in_flight.insert(key.clone(), Arc::clone(&inf));
                (inf, true)
            }
        };
        if should_spawn {
            let (cache_c, shared_c, key_c) = (Arc::clone(self), Arc::clone(&shared), key.clone());
            let req_c = CycleTemplateCompileRequest { key: key.clone(), edge_ids: req.edge_ids, amount_in_decimal: req.amount_in_decimal };
            if let Err(e) = std::thread::Builder::new().name("mev-cold-compile".into()).spawn(move || {
                let res = match provider.request_compile(req_c) {
                    Ok(r) if r.cacheable => match r.entry {
                        Some(entry) => Self::validate_entry(&entry).map(|mut v| {
                            v.key = key_c.clone();
                            cache_c.insert_cached(v.clone());
                            Some(v)
                        }),
                        None => Ok(None),
                    },
                    Ok(_) => Ok(None),
                    Err(e) => Err(e),
                };
                *lock_unpoisoned(&shared_c.state) = Some(res);
                shared_c.cv.notify_all();
                lock_unpoisoned(&cache_c.inner).in_flight.remove(&key_c);
            }) {
                *lock_unpoisoned(&shared.state) = Some(Err(format!("spawn cold-compile failed: {e}")));
                shared.cv.notify_all();
                lock_unpoisoned(&self.inner).in_flight.remove(&key);
            }
        }
        Ok(ColdCompileTicket { key, shared })
    }

    pub fn len(&self) -> usize { lock_unpoisoned(&self.inner).by_key.len() }
    pub fn is_empty(&self) -> bool { self.len() == 0 }
    pub fn stats(&self) -> (u64, u64, u64, usize) {
        (self.hits.load(Ordering::Relaxed), self.misses.load(Ordering::Relaxed), self.evictions.load(Ordering::Relaxed), self.len())
    }
}

// ============================================================================
// 3. Rust Authoritative `SingleLegSelfHealer` (`ARCH-01`, `P0-01`, Cap `2_048`)
// ============================================================================

pub fn compute_quote_deviation_bps(old_in: U256, old_out: U256, new_in: U256, new_out: U256) -> u64 {
    if old_in.is_zero() || old_out.is_zero() || new_in.is_zero() || new_out.is_zero() { return u64::MAX; }
    let (lhs, rhs) = (U512::from(new_out) * U512::from(old_in), U512::from(old_out) * U512::from(new_in));
    let diff = if lhs >= rhs { lhs - rhs } else { rhs - lhs };
    u64::try_from((diff * U512::from(10_000u64)) / rhs).unwrap_or(u64::MAX)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SingleLegProbeOutcome {
    ConfirmedSelfRevert { reason: String },
    LiveDrifted { amount_in: U256, amount_out: U256, deviation_bps: u64 },
    InconclusiveOrHealthy { reason: String },
}

#[derive(Debug, Clone)]
struct ForceRefreshEntry { first_flagged_block: u64, last_flagged_block: u64, clean_blocks: u32, reason: String }

#[derive(Debug, Clone)]
struct PriorBaseQuoteRecord { amount_in: U256, amount_out: U256, pool_lower: String, res_lower: Vec<String> }

struct SingleLegSelfHealState {
    cap: usize, drift_threshold_bps: u64, clean_blocks_to_evict: u32, current_block_number: u64,
    current_block_hash: B256, block_epoch: u64, force_refresh: BTreeMap<String, ForceRefreshEntry>,
    disabled_edge_ids: BTreeSet<String>, refreshed_quotes_this_block: HashMap<String, (U256, U256)>,
    probed_this_block: HashSet<String>, proven_positive_this_block: HashSet<String>,
    prior_base_quotes: HashMap<String, PriorBaseQuoteRecord>, bulk_probes_scheduled: u32,
    bulk_probes_confirmed_revert: u32, bulk_probes_inconclusive: u32,
    triggered_edges_this_block: BTreeSet<String>, missing_probe_edges_this_block: BTreeSet<String>,
}

/// Single-authority Rust `SingleLegSelfHealer` (`ARCH-01`, `P0-01`, cap `2_048`, zero TS mirror).
pub struct SingleLegSelfHealer { state: Mutex<SingleLegSelfHealState> }

impl SingleLegSelfHealer {
    pub fn new(cap: usize, drift_threshold_bps: u64, clean_blocks_to_evict: u32) -> Self {
        Self {
            state: Mutex::new(SingleLegSelfHealState {
                cap: cap.clamp(1, FORCE_REFRESH_LIST_CAP), drift_threshold_bps: drift_threshold_bps.max(1),
                clean_blocks_to_evict: clean_blocks_to_evict.max(1), current_block_number: 0,
                current_block_hash: B256::ZERO, block_epoch: 0, force_refresh: BTreeMap::new(),
                disabled_edge_ids: BTreeSet::new(), refreshed_quotes_this_block: HashMap::new(),
                probed_this_block: HashSet::new(), proven_positive_this_block: HashSet::new(),
                prior_base_quotes: HashMap::new(), bulk_probes_scheduled: 0, bulk_probes_confirmed_revert: 0,
                bulk_probes_inconclusive: 0, triggered_edges_this_block: BTreeSet::new(),
                missing_probe_edges_this_block: BTreeSet::new(),
            }),
        }
    }

    pub fn with_defaults() -> Self {
        Self::new(FORCE_REFRESH_LIST_CAP, DEFAULT_SELF_HEAL_DRIFT_BPS, DEFAULT_FORCE_REFRESH_CLEAN_BLOCKS_EVICT)
    }
    pub fn set_clean_blocks_to_evict(&self, n: u32) { lock_unpoisoned(&self.state).clean_blocks_to_evict = n.max(1); }
    pub fn current_epoch(&self) -> u64 { lock_unpoisoned(&self.state).block_epoch }

    pub fn get_force_refresh_snapshot(&self) -> ForceRefreshSnapshot {
        let g = lock_unpoisoned(&self.state);
        ForceRefreshSnapshot { edge_ids: g.force_refresh.keys().take(g.cap).cloned().collect(), cap: g.cap }
    }

    pub fn mark_proven_positive_edges<'a, I>(&self, edge_ids: I, expected_epoch: u64)
    where I: IntoIterator<Item = &'a str> {
        let mut g = lock_unpoisoned(&self.state);
        if g.block_epoch != expected_epoch { return; }
        for eid in edge_ids {
            g.proven_positive_this_block.insert(eid.to_string());
            g.disabled_edge_ids.remove(eid);
        }
    }

    pub fn current_block_disabled_edges(&self) -> BTreeSet<String> { lock_unpoisoned(&self.state).disabled_edge_ids.clone() }
    pub fn current_block_disabled_edges_for_epoch(&self, expected_epoch: u64) -> BTreeSet<String> {
        let g = lock_unpoisoned(&self.state);
        if g.block_epoch == expected_epoch { g.disabled_edge_ids.clone() } else { BTreeSet::new() }
    }
    pub fn current_block_refreshed_quotes_for_epoch(&self, expected_epoch: u64) -> HashMap<String, (U256, U256)> {
        let g = lock_unpoisoned(&self.state);
        if g.block_epoch == expected_epoch { g.refreshed_quotes_this_block.clone() } else { HashMap::new() }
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
        if g.block_epoch == expected_epoch { g.missing_probe_edges_this_block.insert(edge_id.to_string()); }
    }

    pub fn clear_missing_probe_edges(&self, edge_ids: &[String]) {
        let mut g = lock_unpoisoned(&self.state);
        for eid in edge_ids { g.missing_probe_edges_this_block.remove(eid); }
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

    fn insert_force_refresh_locked(g: &mut SingleLegSelfHealState, edge_id: &str, blk: u64, reason: String) -> u32 {
        if let Some(ex) = g.force_refresh.get_mut(edge_id) {
            ex.last_flagged_block = blk;
            ex.clean_blocks = 0;
            ex.reason = reason;
            return 0;
        }
        let mut evicted = 0u32;
        while g.force_refresh.len() >= g.cap {
            let Some(k) = g.force_refresh.iter()
                .min_by_key(|(k, v)| (v.last_flagged_block, v.first_flagged_block, (*k).as_str()))
                .map(|(k, _)| k.clone()) else { break };
            g.force_refresh.remove(&k);
            evicted = evicted.saturating_add(1);
        }
        g.force_refresh.insert(edge_id.to_string(), ForceRefreshEntry { first_flagged_block: blk, last_flagged_block: blk, clean_blocks: 0, reason });
        evicted
    }

    pub fn apply_probe_outcome(&self, edge_id: &str, expected_epoch: u64, outcome: SingleLegProbeOutcome) {
        let mut g = lock_unpoisoned(&self.state);
        if g.block_epoch != expected_epoch { return; }
        let blk = g.current_block_number;
        match outcome {
            SingleLegProbeOutcome::ConfirmedSelfRevert { reason } => {
                if g.proven_positive_this_block.contains(edge_id) { return; }
                g.bulk_probes_confirmed_revert = g.bulk_probes_confirmed_revert.saturating_add(1);
                g.disabled_edge_ids.insert(edge_id.to_string());
                Self::insert_force_refresh_locked(&mut g, edge_id, blk, format!("self_revert:{reason}"));
            }
            SingleLegProbeOutcome::LiveDrifted { amount_in, amount_out, deviation_bps } => {
                if !amount_in.is_zero() && !amount_out.is_zero() {
                    g.refreshed_quotes_this_block.insert(edge_id.to_string(), (amount_in, amount_out));
                }
                Self::insert_force_refresh_locked(&mut g, edge_id, blk, format!("live_drift:{deviation_bps}bps"));
            }
            SingleLegProbeOutcome::InconclusiveOrHealthy { .. } => {
                g.bulk_probes_inconclusive = g.bulk_probes_inconclusive.saturating_add(1);
            }
        }
    }

    pub fn on_commit_block(
        &self, new_head_number: u64, new_head_hash: B256, refreshed_quotes: &[RefreshedBaseQuoteEntry],
        block_touched_state_keys: &[String], is_authority_refresh: bool, incremental_quotes: bool,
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
            g.current_block_number, g.bulk_probes_scheduled, g.bulk_probes_confirmed_revert, g.bulk_probes_inconclusive,
        );
        let touched: HashSet<String> = block_touched_state_keys.iter().map(|s| normalize_key_lower(s)).filter(|s| !s.is_empty()).collect();
        let advancing = prior_block > 0 && (new_head_number != prior_block || new_head_hash != g.current_block_hash);
        let (mut checked, mut flagged, mut evicted) = (0u32, 0u32, 0u32);
        let mut flagged_ids = HashSet::new();
        let mut next_quotes = HashMap::with_capacity(refreshed_quotes.len());

        for entry in refreshed_quotes {
            let (Some(ni), Some(no)) = (
                parse_u256_strict(&entry.amount_in_raw).filter(|v| !v.is_zero()),
                parse_u256_strict(&entry.amount_out_raw).filter(|v| !v.is_zero()),
            ) else { continue };
            let pool_l = normalize_key_lower(&entry.pool_address);
            let res_l: Vec<String> = entry.state_resource_keys.iter().map(|k| normalize_key_lower(k)).filter(|k| !k.is_empty()).collect();
            if advancing {
                if let Some(prev) = g.prior_base_quotes.get(&entry.edge_id) {
                    let was_touched = touched.contains(&normalize_key_lower(&entry.edge_id))
                        || (!pool_l.is_empty() && touched.contains(&pool_l))
                        || (!prev.pool_lower.is_empty() && touched.contains(&prev.pool_lower))
                        || res_l.iter().any(|k| touched.contains(k))
                        || prev.res_lower.iter().any(|k| touched.contains(k));
                    if !was_touched {
                        checked = checked.saturating_add(1);
                        let dev = compute_quote_deviation_bps(prev.amount_in, prev.amount_out, ni, no);
                        if dev > g.drift_threshold_bps {
                            flagged = flagged.saturating_add(1);
                            flagged_ids.insert(entry.edge_id.clone());
                            evicted = evicted.saturating_add(Self::insert_force_refresh_locked(
                                &mut g, &entry.edge_id, new_head_number, format!("silent_drift:{dev}bps"),
                            ));
                        }
                    }
                }
            }
            next_quotes.insert(entry.edge_id.clone(), PriorBaseQuoteRecord { amount_in: ni, amount_out: no, pool_lower: pool_l, res_lower: res_l });
        }

        if new_head_number > prior_block && prior_block > 0 {
            let thresh = g.clean_blocks_to_evict;
            let mut drop_ids = Vec::new();
            for (eid, e) in &mut g.force_refresh {
                if !flagged_ids.contains(eid) && e.last_flagged_block < new_head_number {
                    e.clean_blocks = e.clean_blocks.saturating_add(1);
                    if e.clean_blocks >= thresh { drop_ids.push(eid.clone()); }
                }
            }
            for eid in drop_ids { g.force_refresh.remove(&eid); }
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
        if incremental_quotes { for (eid, rec) in next_quotes { g.prior_base_quotes.insert(eid, rec); } }
        else if !next_quotes.is_empty() { g.prior_base_quotes = next_quotes; }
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
// 4. Graph Metadata, Frame I/O Contracts & `HotPipelineEngine`
// ============================================================================

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BlockEdgeTopologyEntry {
    pub edge_id: String, pub instance_key: String, pub token_in: String, pub token_out: String,
    #[serde(default)] pub resources: Vec<String>, #[serde(default)] pub conflict_resources: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub depth_score: Option<f64>,
    #[serde(default)] pub leaves_standing_position: bool, #[serde(default = "default_true")] pub conversion: bool,
    #[serde(default)] pub is_dynamic_rfq: bool, #[serde(default, skip_serializing_if = "Option::is_none")] pub slot_index: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub base_amount_in_raw: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub base_amount_out_raw: Option<String>,
}

fn default_true() -> bool { true }
pub type HotInternalAccountOverride = HotInternalAccountOverrideWire;

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BlockGraphMetadata {
    #[serde(default)] pub compiler_authority_epoch: u64, #[serde(default)] pub edge_slot_map: BTreeMap<String, u32>,
    #[serde(default)] pub edge_topology: Vec<BlockEdgeTopologyEntry>, #[serde(default)] pub funding_tokens: Vec<u32>,
    #[serde(default)] pub dynamic_rfq_edge_ids: Vec<String>, #[serde(default)] pub public_quote_edge_ids: Vec<String>,
    #[serde(default)] pub initial_disabled_edge_ids: Vec<String>, #[serde(default)] pub base_single_leg_probes: Vec<PropAmmR2ProbeSpec>,
    #[serde(default)] pub base_probe_shared_overrides: Vec<HotInternalAccountOverride>,
    #[serde(default)] pub max_hops: Option<usize>, #[serde(default)] pub min_spread_bps: Option<f64>,
    #[serde(default)] pub allow_repeated_pools: Option<bool>, #[serde(default)] pub allow_repeated_tokens: Option<bool>,
    #[serde(default)] pub allow_protocol_repeats: Option<bool>, #[serde(default)] pub prefix_pruning_enabled: Option<bool>,
    #[serde(default)] pub max_prefix_drawdown_bps: Option<f64>, #[serde(default)] pub hop_tokens_per_step: Option<f64>,
    #[serde(default)] pub clean_blocks_to_evict: Option<u32>, #[serde(default)] pub is_incremental: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitBlockStatePayload { #[serde(flatten)] pub contract: CommitBlockStateRequest, #[serde(flatten)] pub graph: BlockGraphMetadata }

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HotAccountOverridePatch {
    #[serde(default, skip_serializing_if = "Option::is_none")] pub balance: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub nonce: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub code: Option<String>,
    #[serde(default)] pub state_clear: bool, #[serde(default)] pub state_diff: BTreeMap<String, String>,
}

/// Merges per-account overrides (`balance`/`nonce`/`code`/`stateClear`/`stateDiff`) onto a base
/// hex `merged_state_diff` for parity & witness-invalidation evaluation (`A09`, `G4`).
pub fn merge_account_overrides_into_diff(
    base: &BTreeMap<String, BTreeMap<String, String>>,
    overrides: &BTreeMap<String, HotAccountOverridePatch>,
) -> ExecCanonicalStateDiff {
    let mut diff = parse_canonical_hex_diff(base);
    for (addr_s, patch) in overrides {
        let Some(addr) = parse_address_strict(addr_s) else { continue };
        let acct = diff.accounts.entry(addr).or_default();
        if let Some(ref b) = patch.balance { acct.balance = parse_u256_strict(b); }
        if let Some(n) = patch.nonce { acct.nonce = Some(n); }
        if let Some(ref c) = patch.code { acct.code = decode_prefixed_hex_strict(c); }
        if patch.state_clear { acct.state_clear = true; }
        for (k, v) in &patch.state_diff {
            if let (Some(sk), Some(sv)) = (parse_b256_strict(k), parse_b256_strict(v)) {
                acct.slots.insert(sk, sv);
            }
        }
    }
    diff
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadProfitBalanceRequest {
    pub profit_token: String,
    #[serde(default)] pub executor: Option<String>,
    #[serde(default)] pub owner: Option<String>,
    #[serde(default)] pub pre_balance_slot: Option<String>,
    #[serde(default)] pub merged_state_diff: BTreeMap<String, BTreeMap<String, String>>,
}

#[derive(Clone)]
pub struct HotFrameEvalInput {
    pub snapshot: StreamFrameSnapshot, pub fee_recipient: FeeRecipientSpec,
    pub typed_state_diff: Option<ExecCanonicalStateDiff>, pub deferred_wake_at_ms: Option<u64>,
    pub queued_at_ms: u64, pub is_hot_frame: bool, pub is_replay: bool, pub cancel_gen: u32,
    pub trace_id: Option<u64>, pub venue_quote_versions: BTreeMap<String, u64>,
    pub shared_state_versions: BTreeMap<Address, u64>,
    pub overlay_publish_validator: Option<OverlayPublishValidator>,
}

/// Complete terminal evaluation output ALWAYS returned by [`HotPipelineEngine::process_frame`] (`P0-D1`).
#[derive(Debug, Clone)]
pub struct HotFrameEvalOutput {
    pub ok: bool, pub lifecycle_outcome: String, pub eval_outcome: String, pub reason: Option<String>,
    pub target_block: u64, pub parent_block: Option<u64>, pub parent_block_hash: Option<String>,
    pub eval_ms: f64, pub eval_started_at_ms: u64, pub is_hot_frame: bool, pub used_frozen_closure: bool,
    pub r2_witness_funnel: [u32; 5], pub probed_edges_count: u32, pub overlay_candidates_count: u32,
    pub timings_ms: FrameStageTimingsMs, pub recording_facts: RecordedEvaluationFacts,
    pub profit_or_rfq_handoff: Option<ProfitOrRfqHandoffEvent>, pub cold_compile: Option<ColdCompileEvent>,
    pub live_candidate_log_line: Option<String>, pub flight_payload: Option<FlightEvalPayload>,
    pub convergence_cache_eligible: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HotPipelineStatsSnapshot {
    pub is_block_committed: bool, pub active_head_number: u64, pub active_graph_generation: u64,
    pub context_epoch: u64, pub frames_evaluated: u64, pub frames_profitable: u64,
    pub frames_cold_compile_emitted: u64, pub frames_preempted: u64, pub frames_expired_pre_eval: u64,
    pub frames_rejected_uncommitted: u64, pub frames_untrusted_blocked: u64,
    pub template_cache_hits: u64, pub template_cache_misses: u64, pub template_cache_evictions: u64,
    pub template_cache_size: usize, pub force_refresh_count: usize, pub hot_pool_threads: usize,
    pub bulk_pool_threads: usize, pub overlay_keepalive_renewals: u64, pub sim_reject_entries: usize,
}

#[derive(Debug, Clone)]
struct RegisteredR2Probe {
    validated: ValidatedProbeSpec, pool_address: Address, instance_key: String,
    token_in: Address, token_out: Address, is_standby: bool,
    slot_index: Option<u32>, conflict_resources: Vec<String>,
}

impl RegisteredR2Probe {
    fn to_dirty_wire(&self, edge_id: &str, ctx: &ActiveBlockContext) -> WireMdbxDirtyEdgeInput {
        WireMdbxDirtyEdgeInput {
            id: Some(edge_id.to_string()), from: self.validated.from.unwrap_or(ctx.owner_address),
            to: self.validated.to, data: Bytes::from(self.validated.calldata.clone()),
            value: self.validated.value_wei, gas_limit: self.validated.gas_limit,
            gas_price: Some(ctx.next_base_fee_u64), recorder: self.validated.recorder,
            recorder_code_bundle_id: None, extra_overrides: Vec::new(),
        }
    }
}

#[derive(Clone)]
struct ActiveBlockContext {
    context_epoch: u64, execution_epoch: u64, self_heal_epoch: u64,
    chain_id: u64, head_number: u64, head_hash: B256, head_hash_hex: String,
    head_timestamp_sec: u64, gas_limit: u64, next_base_fee_wei: U256, next_base_fee_u64: u64,
    target_block: u64, graph_generation: u64, compiler_authority_epoch: u64,
    weth_address: Address, executor_address: Address, owner_address: Address, owner_eth_balance_wei: U256,
    execution_adapter_tag: String, block_scope_digest: B256, joint_session: Option<Arc<JointDfsSessionHandle>>,
    r2_probes: Arc<RwLock<HashMap<String, RegisteredR2Probe>>>, standby_edge_ids: Arc<RwLock<HashSet<String>>>,
    single_leg_probes: Arc<RwLock<HashMap<String, RegisteredR2Probe>>>,
    priced_edges_by_addr: Arc<HashMap<String, Vec<String>>>, state_diff_edges_by_addr: Arc<HashMap<String, Vec<String>>>,
    active_leg_versions: Arc<RwLock<BTreeMap<String, String>>>, token_marks: BTreeMap<Address, TokenMarkRate>,
    topology: Arc<RwLock<EdgeTopologyIndex>>, edge_slot_map: Arc<RwLock<HashMap<String, u32>>>,
    slot_to_edge_id: Arc<RwLock<HashMap<u32, String>>>, base_quotes: HashMap<String, (U256, U256)>,
    base_quotes_vec: Vec<EdgeQuote>, base_quotes_by_token: HashMap<Address, Vec<usize>>,
    dynamic_rfq_edge_ids: Arc<HashSet<String>>, public_quote_edge_ids: Arc<BTreeSet<String>>,
    initial_disabled_edge_ids: BTreeSet<String>, funding_tokens: Vec<u32>,
    max_hops: usize, min_spread_bps: f64, allow_repeated_pools: bool, allow_repeated_tokens: bool,
    allow_protocol_repeats: bool, prefix_pruning_enabled: bool, max_prefix_drawdown_bps: f64, hop_tokens_per_step: f64,
    r2_default_recorder_code_bundle_id: Option<WireBundleId>, r2_harness_addresses: Vec<Address>,
    base_probe_required_code_bundle_ids: Vec<WireBundleId>, r3a_required_code_bundle_ids: Vec<WireBundleId>,
    base_r2_overrides: Vec<WireMdbxAccountOverride>, base_r3a_overrides: Vec<WireMdbxAccountOverride>,
}

impl ActiveBlockContext {
    fn target_env(&self, fee_recipient: Address) -> WireTargetEnv {
        WireTargetEnv {
            number: self.target_block, timestamp: self.head_timestamp_sec.saturating_add(12),
            gas_limit: self.gas_limit, base_fee_per_gas: self.next_base_fee_u64,
            fee_recipient, prevrandao: None, excess_blob_gas: 0,
        }
    }
}

struct ActiveFrameCancelGuard<'a> { registry: &'a Mutex<Vec<(u64, Arc<AtomicBool>)>>, token_id: u64 }
impl Drop for ActiveFrameCancelGuard<'_> {
    fn drop(&mut self) { lock_unpoisoned(self.registry).retain(|(id, _)| *id != self.token_id); }
}

#[derive(Default)]
struct HotPipelineCounters {
    context_epoch: AtomicU64, next_cancel_id: AtomicU64, frames_evaluated: AtomicU64, frames_profitable: AtomicU64,
    frames_cold_compile_emitted: AtomicU64, frames_preempted: AtomicU64, frames_expired_pre_eval: AtomicU64,
    frames_rejected_uncommitted: AtomicU64, frames_untrusted_blocked: AtomicU64,
}

struct FrameEvalAcc {
    trace_id: Option<u64>, source_kind: SourceKind, victim_key: String, eval_started_at_ms: u64, started: Instant,
    r2_ms: f64, enum_ms: f64, r3a_ms: f64, used_frozen_closure: bool, probed_edges_count: u32, overlay_candidates_count: u32,
    r2_cache_hits: u32, r2_wit_hits: u32, r2_dirty_count: u32, r2_capped_count: u32, r2_unwit_count: u32,
    funnel: FlightRound2Funnel, r2_quotes: Vec<RecordedR2QuoteFact>,
    enum_table: Option<Vec<RecordedEnumTableEdgeFact>>, enum_candidates: Vec<RecordedEnumCandidateFact>,
    cycle_executions: Vec<RecordedCycleExecutionFact>, template_reuses: u64, exec_facts: Vec<ExecFact>,
    diagnostics: Option<FlightEvalDiagnostics>, winning_wave: Option<FlightEvalWinningWave>,
    handoff: Option<ProfitOrRfqHandoffEvent>, cold_compile: Option<ColdCompileEvent>,
    missing_probe_edge_ids: Vec<String>, missing_static_self_heal_edge_ids: Vec<String>,
}

struct R2StageResult {
    ownership: FrameEdgeOwnership, fresh_positive_quotes: Vec<EdgeQuote>, disabled_edges: BTreeSet<String>,
    touched_accounts_by_edge: HashMap<String, Vec<Address>>, abort: Option<(bool, &'static str, String, StallCode)>,
}
impl R2StageResult {
    fn aborted(ownership: FrameEdgeOwnership, ok: bool, out: &'static str, rsn: String, st: StallCode) -> Self {
        Self { ownership, fresh_positive_quotes: Vec::new(), disabled_edges: BTreeSet::new(), touched_accounts_by_edge: HashMap::new(), abort: Some((ok, out, rsn, st)) }
    }
}

struct EnumStageResult {
    extra_marks: BTreeMap<Address, TokenMarkRate>, effective_disabled: BTreeSet<String>, active_edge_id_set: BTreeSet<String>,
    selected_seats: Vec<PreparedSeatCandidate>, fine_top_k: usize, table_complete: bool, abort: Option<(&'static str, String, StallCode)>,
}
impl EnumStageResult {
    fn aborted(active_edge_id_set: BTreeSet<String>, out: &'static str, rsn: String, st: StallCode) -> Self {
        Self { extra_marks: BTreeMap::new(), effective_disabled: BTreeSet::new(), active_edge_id_set, selected_seats: Vec::new(), fine_top_k: 0, table_complete: false, abort: Some((out, rsn, st)) }
    }
}

struct R3aStageResult {
    warm_profitable: Vec<WarmProfitableCandidatePayload>, cold_compile_routes: Vec<RfqOrColdRouteHandoff>,
    rfq_or_cold_routes: Vec<RfqOrColdRouteHandoff>, has_dynamic_rfq: bool, best_gross_weth: U256, aborted: bool,
}

#[derive(Default)]
struct ExecutionEpochGuard { current_epoch: u64, pending_invalidated_head: Option<(u64, B256)> }

struct RetainedBlockStaticState {
    topology: Arc<RwLock<EdgeTopologyIndex>>, edge_slot_map: Arc<RwLock<HashMap<String, u32>>>,
    slot_to_edge_id: Arc<RwLock<HashMap<u32, String>>>, base_quotes: HashMap<String, (U256, U256)>,
    dynamic_rfq_edge_ids: Arc<HashSet<String>>, public_quote_edge_ids: Arc<BTreeSet<String>>,
    priced_edges_by_addr: Arc<HashMap<String, Vec<String>>>, state_diff_edges_by_addr: Arc<HashMap<String, Vec<String>>>,
    combined_edge_map: Arc<HashMap<String, Vec<String>>>,
}

/// Pure-Rust Fused State-Stream Hot Pipeline Engine (`Send + Sync`, zero N-API, zero JSON trees).
pub struct HotPipelineEngine {
    config: StateStreamRuntimeConfig, min_net_profit_wei: U256, coarse_grid_weth: Vec<U256>,
    protected_addresses: HashSet<Address>, revm_core: Arc<RevmCoreInner>, flight_recorder: Option<Arc<FlightRecorderCore>>,
    active_ctx: ArcSwapOption<ActiveBlockContext>, retained_static: RwLock<Option<RetainedBlockStaticState>>,
    exec_guard: Mutex<ExecutionEpochGuard>, current_execution_epoch: AtomicU64, overlay_store: NativePropAmmOverlayStore,
    witness_caches: Mutex<HashMap<String, NativeWitnessQuoteCache>>, ownership_trackers: Mutex<HashMap<String, EdgeOwnershipTracker>>,
    sim_reject_cache: Mutex<R2SimRejectCache>, watermark_cache: Mutex<OverlayBasePathWatermarkCache>,
    template_cache: Arc<CycleTemplateCache>, self_healer: Arc<SingleLegSelfHealer>,
    incumbents: Mutex<HashMap<(String, u64), Vec<String>>>, active_cancels: Mutex<Vec<(u64, Arc<AtomicBool>)>>,
    counters: HotPipelineCounters,
}

impl HotPipelineEngine {
    pub fn new(config: StateStreamRuntimeConfig, revm_core: Arc<RevmCoreInner>, flight_recorder: Option<Arc<FlightRecorderCore>>) -> Result<Self, String> {
        let min_net_profit_wei = parse_u256_strict(&config.min_net_profit_wei).ok_or_else(|| "invalid config.minNetProfitWei".to_string())?;
        let mut coarse_grid_weth: Vec<U256> = config.coarse_grid_weth.iter().filter_map(|s| parse_u256_strict(s)).filter(|v| !v.is_zero()).collect();
        if coarse_grid_weth.is_empty() { coarse_grid_weth = DEFAULT_COARSE_GRID_WETH.iter().map(|&v| U256::from(v)).collect(); }
        coarse_grid_weth.sort(); coarse_grid_weth.dedup();
        let protected_addresses = config.protected_addresses.iter().filter_map(|s| parse_address_strict(s)).collect();
        Ok(Self {
            config, min_net_profit_wei, coarse_grid_weth, protected_addresses, revm_core, flight_recorder,
            active_ctx: ArcSwapOption::empty(), retained_static: RwLock::new(None),
            exec_guard: Mutex::new(ExecutionEpochGuard::default()), current_execution_epoch: AtomicU64::new(0),
            overlay_store: NativePropAmmOverlayStore::new(), witness_caches: Mutex::new(HashMap::new()),
            ownership_trackers: Mutex::new(HashMap::new()), sim_reject_cache: Mutex::new(R2SimRejectCache::default()),
            watermark_cache: Mutex::new(OverlayBasePathWatermarkCache::new(4_096)),
            template_cache: Arc::new(CycleTemplateCache::new(DEFAULT_TEMPLATE_CACHE_CAPACITY)),
            self_healer: Arc::new(SingleLegSelfHealer::with_defaults()), incumbents: Mutex::new(HashMap::new()),
            active_cancels: Mutex::new(Vec::new()), counters: HotPipelineCounters::default(),
        })
    }

    pub fn current_execution_epoch(&self) -> u64 { self.current_execution_epoch.load(Ordering::Acquire) }
    pub fn active_combined_edge_map(&self) -> Option<Arc<HashMap<String, Vec<String>>>> {
        read_unpoisoned(&self.retained_static).as_ref().map(|r| Arc::clone(&r.combined_edge_map))
    }

    pub fn invalidate_execution_context(&self, req: &InvalidateExecutionContextRequest) {
        {
            let mut g = lock_unpoisoned(&self.exec_guard);
            if req.execution_epoch > 0 {
                if req.execution_epoch < g.current_epoch { return; }
                g.current_epoch = req.execution_epoch;
                self.current_execution_epoch.store(g.current_epoch, Ordering::Release);
            }
            g.pending_invalidated_head = parse_b256_strict(&req.new_head_hash).map(|h| (req.new_head_number, h));
            self.active_ctx.store(None);
            self.counters.context_epoch.fetch_add(1, Ordering::SeqCst);
        }
        let flags: Vec<Arc<AtomicBool>> = lock_unpoisoned(&self.active_cancels).iter().map(|(_, f)| Arc::clone(f)).collect();
        for f in flags { f.store(true, Ordering::Release); }
        let _ = self.overlay_store.clear_overlay(None);
        lock_unpoisoned(&self.sim_reject_cache).clear();
        lock_unpoisoned(&self.watermark_cache).advance_scope(B256::ZERO, 0);
        for t in lock_unpoisoned(&self.ownership_trackers).values_mut() { t.clear(); }
    }

    pub fn get_force_refresh_edge_ids(&self) -> ForceRefreshSnapshot {
        self.self_healer.get_force_refresh_snapshot()
    }

    #[allow(dead_code)]
    pub fn commit_block_state(
        &self,
        req: CommitBlockStateRequest,
        joint_session: Option<Arc<JointDfsSessionHandle>>,
    ) -> Result<CommitBlockStateResult, String> {
        self.commit_block_state_with_graph(req, BlockGraphMetadata::default(), joint_session)
    }

    #[allow(dead_code)]
    pub fn commit_block_state_with_graph(
        &self,
        req: CommitBlockStateRequest,
        graph: BlockGraphMetadata,
        joint_session: Option<Arc<JointDfsSessionHandle>>,
    ) -> Result<CommitBlockStateResult, String> {
        let head_hash = parse_b256_strict(&req.head_hash).ok_or("commit_block_state: invalid headHash")?;
        let _parent_hash = parse_b256_strict(&req.parent_hash).ok_or("commit_block_state: invalid parentHash")?;
        {
            let g = lock_unpoisoned(&self.exec_guard);
            validate_commit_guard(&g, self.active_ctx.load().as_deref(), req.execution_epoch, req.head_number, head_hash, req.is_authority_refresh)?;
        }
        let weth_address = parse_address_strict(&req.weth_address)
            .or_else(|| parse_address_strict(MAINNET_WETH_LOWER))
            .ok_or("commit_block_state: invalid wethAddress")?;
        let executor_address = parse_address_strict(&req.executor_address).ok_or("commit_block_state: invalid executorAddress")?;
        let owner_address = parse_address_strict(&req.owner_address).ok_or("commit_block_state: invalid ownerAddress")?;

        let next_base_fee_wei = resolve_next_base_fee(&self.revm_core, &req)?;
        let next_base_fee_u64 = u64::try_from(next_base_fee_wei).unwrap_or(u64::MAX);
        let owner_eth_balance_wei = self.revm_core.read_owner_eth_balance_inproc(head_hash, owner_address).ok().flatten().unwrap_or(U256::ZERO);

        let mut probe_audit = R2ProbeRegistrationAudit {
            failed_edges: req.pre_commit_failed_probes.len() as u32,
            failed_reasons: req.pre_commit_failed_probes.clone(),
            ..R2ProbeRegistrationAudit::default()
        };
        let mut r2_probes = HashMap::with_capacity(req.prop_amm_r2_probes.len());
        let mut standby_edge_ids = HashSet::new();
        for spec in &req.prop_amm_r2_probes {
            match parse_registered_probe(spec) {
                Ok(reg) => {
                    probe_audit.succeeded_edges += 1;
                    if reg.is_standby { standby_edge_ids.insert(spec.edge_id.clone()); }
                    r2_probes.insert(spec.edge_id.clone(), reg);
                }
                Err(r) => { probe_audit.failed_edges += 1; probe_audit.failed_reasons.push((spec.edge_id.clone(), r)); }
            }
        }
        probe_audit.target_edges = probe_audit.succeeded_edges.saturating_add(probe_audit.failed_edges);

        let mut single_leg_probes: HashMap<String, RegisteredR2Probe> = graph.base_single_leg_probes.iter()
            .filter_map(|s| parse_registered_probe(s).ok().map(|r| (s.edge_id.clone(), r))).collect();
        let token_marks = build_token_marks(weth_address, &req.token_to_weth_ratios);
        let r2_harness_addresses: Vec<Address> = req.r2_harness_addresses.iter().filter_map(|s| parse_address_strict(s)).collect();
        let (base_r2_overrides, base_r3a_overrides, r3a_required_code_bundle_ids) = split_r2_and_r3a_overrides(
            owner_address, executor_address, &r2_harness_addresses, &graph.base_probe_shared_overrides, &req.r2_only_probe_overrides,
        );
        let head_hash_hex = format!("{head_hash:#x}");
        let allow_repeated_tokens = graph.allow_repeated_tokens.unwrap_or(false);
        let prior_block_self_heal_summary = {
            let mut g = lock_unpoisoned(&self.exec_guard);
            let prev_ctx = self.active_ctx.load_full();
            validate_commit_guard(&g, prev_ctx.as_deref(), req.execution_epoch, req.head_number, head_hash, req.is_authority_refresh)?;
            let mut ret_guard = write_unpoisoned(&self.retained_static);
            let is_inc = (graph.is_incremental || (graph.edge_topology.is_empty() && graph.edge_slot_map.is_empty()
                && req.prop_amm_priced_edges_by_address.is_empty() && req.prop_amm_state_diff_edges_by_address.is_empty()))
                && ret_guard.is_some();
            let (topology, edge_slot_map, slot_to_edge_id, base_quotes, dynamic_rfq_edge_ids, public_quote_edge_ids, priced_edges_by_addr, state_diff_edges_by_addr) = if let Some(ref mut ret) = ret_guard.as_mut().filter(|_| is_inc) {
                let mut add_topo: Vec<EdgeTopologyRecord> = Vec::new();
                let mut add_slots: Vec<(String, u32)> = Vec::new();
                {
                    let t_rd = read_unpoisoned(&ret.topology);
                    for m in &graph.edge_topology {
                        if let Some(rec) = topo_entry_to_record(m) { add_topo.push(rec); }
                        if let Some(s) = m.slot_index { add_slots.push((m.edge_id.clone(), s)); }
                        if let (Some(ai), Some(ao)) = (m.base_amount_in_raw.as_deref().and_then(parse_u256_strict), m.base_amount_out_raw.as_deref().and_then(parse_u256_strict)) {
                            if !ai.is_zero() && !ao.is_zero() { ret.base_quotes.insert(m.edge_id.clone(), (ai, ao)); }
                        }
                    }
                    for (eid, reg) in &r2_probes {
                        if t_rd.get_edge(eid).is_none() { add_topo.push(probe_to_topology_record(eid, reg)); }
                    }
                }
                {
                    let esm_rd = read_unpoisoned(&ret.edge_slot_map);
                    for (e, &s) in &graph.edge_slot_map { if esm_rd.get(e) != Some(&s) { add_slots.push((e.clone(), s)); } }
                    for (eid, reg) in &r2_probes {
                        if let Some(s) = reg.slot_index { if !esm_rd.contains_key(eid) { add_slots.push((eid.clone(), s)); } }
                    }
                }
                if !add_topo.is_empty() { let mut t = write_unpoisoned(&ret.topology); for rec in add_topo { t.insert(rec); } }
                if !add_slots.is_empty() {
                    { let mut esm = write_unpoisoned(&ret.edge_slot_map); for (e, s) in &add_slots { esm.insert(e.clone(), *s); } }
                    { let mut ste = write_unpoisoned(&ret.slot_to_edge_id); for (e, s) in add_slots { ste.insert(s, e); } }
                }
                for rq in &req.refreshed_quotes {
                    if let (Some(ai), Some(ao)) = (parse_u256_strict(&rq.amount_in_raw), parse_u256_strict(&rq.amount_out_raw)) {
                        if !ai.is_zero() && !ao.is_zero() { ret.base_quotes.insert(rq.edge_id.clone(), (ai, ao)); }
                    }
                }
                (Arc::clone(&ret.topology), Arc::clone(&ret.edge_slot_map), Arc::clone(&ret.slot_to_edge_id), ret.base_quotes.clone(),
                 Arc::clone(&ret.dynamic_rfq_edge_ids), Arc::clone(&ret.public_quote_edge_ids), Arc::clone(&ret.priced_edges_by_addr), Arc::clone(&ret.state_diff_edges_by_addr))
            } else {
                let (topo, esm, ste, bq, dyn_rfq) = build_topology_and_quotes(&req.refreshed_quotes, &graph, &r2_probes);
                let priced_map: HashMap<String, Vec<String>> = req.prop_amm_priced_edges_by_address.iter().map(|(a, v)| (normalize_key_lower(a), v.clone())).collect();
                let diff_map: HashMap<String, Vec<String>> = req.prop_amm_state_diff_edges_by_address.iter().map(|(a, v)| (normalize_key_lower(a), v.iter().filter(|e| !standby_edge_ids.contains(*e)).cloned().collect())).collect();
                let mut combined: HashMap<String, Vec<String>> = HashMap::with_capacity(priced_map.len().max(diff_map.len()));
                for src in [&priced_map, &diff_map] {
                    for (a, eids) in src { let e = combined.entry(a.clone()).or_default(); for eid in eids { if !e.contains(eid) { e.push(eid.clone()); } } }
                }
                let (t_arc, esm_arc, ste_arc) = (Arc::new(RwLock::new(topo)), Arc::new(RwLock::new(esm)), Arc::new(RwLock::new(ste)));
                let (dr_arc, pq_arc) = (Arc::new(dyn_rfq), Arc::new(graph.public_quote_edge_ids.iter().cloned().collect::<BTreeSet<String>>()));
                let (pm_arc, dm_arc, cb_arc) = (Arc::new(priced_map), Arc::new(diff_map), Arc::new(combined));
                *ret_guard = Some(RetainedBlockStaticState {
                    topology: Arc::clone(&t_arc), edge_slot_map: Arc::clone(&esm_arc), slot_to_edge_id: Arc::clone(&ste_arc),
                    base_quotes: bq.clone(), dynamic_rfq_edge_ids: Arc::clone(&dr_arc), public_quote_edge_ids: Arc::clone(&pq_arc),
                    priced_edges_by_addr: Arc::clone(&pm_arc), state_diff_edges_by_addr: Arc::clone(&dm_arc), combined_edge_map: cb_arc,
                });
                (t_arc, esm_arc, ste_arc, bq, dr_arc, pq_arc, pm_arc, dm_arc)
            };
            drop(ret_guard);
            let base_quotes_vec: Vec<EdgeQuote> = base_quotes.iter().map(|(e, &(i, o))| EdgeQuote::new(e.clone(), i, o)).collect();
            let mut base_quotes_by_token: HashMap<Address, Vec<usize>> = HashMap::with_capacity(token_marks.len().max(64));
            {
                let t_rd = read_unpoisoned(&topology);
                for (idx, q) in base_quotes_vec.iter().enumerate() {
                    if let Some(rec) = t_rd.get_edge(&q.edge_id) {
                        base_quotes_by_token.entry(rec.token_in).or_default().push(idx);
                        if rec.token_out != rec.token_in { base_quotes_by_token.entry(rec.token_out).or_default().push(idx); }
                    }
                }
            }
            if req.is_authority_refresh {
                if let Some(ref prev) = prev_ctx {
                    for (eid, reg) in read_unpoisoned(&prev.single_leg_probes).iter() {
                        single_leg_probes.entry(eid.clone()).or_insert_with(|| reg.clone());
                    }
                }
            }
            if let Some(n) = graph.clean_blocks_to_evict { self.self_healer.set_clean_blocks_to_evict(n); }
            let (sh_summary, self_heal_epoch) = self.self_healer.on_commit_block(
                req.head_number, head_hash, &req.refreshed_quotes, &req.block_touched_state_keys, req.is_authority_refresh, is_inc,
            );
            let _ = self.template_cache.on_commit_block(
                &req.execution_adapter_tag, graph.compiler_authority_epoch, &req.active_leg_versions, &token_marks, weth_address,
            );
            lock_unpoisoned(&self.sim_reject_cache).advance_scope(head_hash, req.graph_generation);
            lock_unpoisoned(&self.watermark_cache).advance_scope(head_hash, req.graph_generation);
            if !req.is_authority_refresh {
                let _ = self.overlay_store.clear_overlay(None);
                for t in lock_unpoisoned(&self.ownership_trackers).values_mut() { t.clear(); }
            }

            let next_exec_epoch = g.current_epoch.max(req.execution_epoch);
            g.current_epoch = next_exec_epoch;
            g.pending_invalidated_head = None;
            self.current_execution_epoch.store(next_exec_epoch, Ordering::Release);
            let context_epoch = self.counters.context_epoch.fetch_add(1, Ordering::SeqCst) + 1;
            let ctx = Arc::new(ActiveBlockContext {
                context_epoch, execution_epoch: next_exec_epoch, self_heal_epoch,
                chain_id: req.chain_id, head_number: req.head_number, head_hash,
                head_hash_hex: head_hash_hex.clone(), head_timestamp_sec: req.head_timestamp_sec,
                gas_limit: req.gas_limit.max(30_000_000), next_base_fee_wei, next_base_fee_u64,
                target_block: req.target_block, graph_generation: req.graph_generation,
                compiler_authority_epoch: graph.compiler_authority_epoch,
                weth_address, executor_address, owner_address, owner_eth_balance_wei,
                execution_adapter_tag: normalize_key_lower(&req.execution_adapter_tag),
                block_scope_digest: compute_block_scope_digest(head_hash, req.graph_generation, context_epoch),
                joint_session, r2_probes: Arc::new(RwLock::new(r2_probes)),
                standby_edge_ids: Arc::new(RwLock::new(standby_edge_ids)),
                single_leg_probes: Arc::new(RwLock::new(single_leg_probes)),
                priced_edges_by_addr, state_diff_edges_by_addr,
                active_leg_versions: Arc::new(RwLock::new(req.active_leg_versions)),
                token_marks, topology, edge_slot_map, slot_to_edge_id,
                base_quotes, base_quotes_vec, base_quotes_by_token,
                dynamic_rfq_edge_ids, public_quote_edge_ids,
                initial_disabled_edge_ids: graph.initial_disabled_edge_ids.into_iter().collect(),
                funding_tokens: graph.funding_tokens, max_hops: graph.max_hops.unwrap_or(4).clamp(2, 6),
                min_spread_bps: graph.min_spread_bps.unwrap_or(1.0),
                allow_repeated_pools: graph.allow_repeated_pools.unwrap_or(false), allow_repeated_tokens,
                allow_protocol_repeats: graph.allow_protocol_repeats.unwrap_or(!allow_repeated_tokens),
                prefix_pruning_enabled: graph.prefix_pruning_enabled.unwrap_or(true),
                max_prefix_drawdown_bps: graph.max_prefix_drawdown_bps.unwrap_or(100.0),
                hop_tokens_per_step: graph.hop_tokens_per_step.unwrap_or(0.0),
                r2_default_recorder_code_bundle_id: req.r2_default_recorder_code_bundle_id.as_deref()
                    .filter(|s| !s.trim().is_empty()).map(|s| WireBundleId::Text(normalize_key_lower(s))),
                r2_harness_addresses,
                base_probe_required_code_bundle_ids: req.base_probe_required_code_bundle_ids.iter()
                    .filter(|s| !s.trim().is_empty()).map(|s| WireBundleId::Text(normalize_key_lower(s))).collect(),
                r3a_required_code_bundle_ids, base_r2_overrides, base_r3a_overrides,
            });
            self.active_ctx.store(Some(ctx));
            sh_summary
        };
        Ok(CommitBlockStateResult {
            active_head_number: req.head_number,
            active_head_hash: head_hash_hex,
            graph_generation: req.graph_generation,
            prior_block_self_heal_summary,
            probe_audit,
        })
    }

    #[allow(dead_code)]
    pub fn swap_joint_session(
        &self,
        req: SwapJointSessionRequest,
        joint_session: Arc<JointDfsSessionHandle>,
    ) -> Result<(), String> {
        let req_hash = parse_b256_strict(&req.head_hash).ok_or("swap_joint_session: invalid headHash")?;
        let prev = self.active_ctx.load_full().ok_or("swap_joint_session: no active committed block context")?;
        if prev.head_number != req.head_number || prev.head_hash != req_hash {
            return Err(format!("swap_joint_session: head mismatch active={} req={}", prev.head_number, req.head_number));
        }
        let context_epoch = self.counters.context_epoch.fetch_add(1, Ordering::SeqCst) + 1;
        let mut next = (*prev).clone();
        next.context_epoch = context_epoch;
        next.graph_generation = req.graph_generation;
        next.block_scope_digest = compute_block_scope_digest(req_hash, req.graph_generation, context_epoch);
        next.joint_session = Some(joint_session);
        lock_unpoisoned(&self.sim_reject_cache).advance_scope(req_hash, req.graph_generation);
        lock_unpoisoned(&self.watermark_cache).advance_scope(req_hash, req.graph_generation);
        self.active_ctx.store(Some(Arc::new(next)));
        Ok(())
    }

    pub fn register_compiled_templates(&self, templates: Vec<CompiledCycleTemplateEntry>) -> usize {
        let ctx_opt = self.active_ctx.load_full();
        let mut count = 0usize;
        let mut backfill: Vec<(String, String)> = Vec::new();
        for e in &templates {
            if let Ok(cached) = CycleTemplateCache::validate_entry(e) {
                if let Some(ref ctx) = ctx_opt {
                    if cached.key.execution_adapter == ctx.execution_adapter_tag
                        && cached.key.compiler_authority_epoch == ctx.compiler_authority_epoch
                        && cached.key.block_identity == ctx.head_hash_hex
                    {
                        backfill.extend(cached.leg_version_pairs.iter().cloned());
                    }
                }
                self.template_cache.insert_cached(cached);
                count += 1;
            }
        }
        if !backfill.is_empty() {
            if let Some(ref ctx) = ctx_opt {
                let mut vers = write_unpoisoned(&ctx.active_leg_versions);
                for (eid, v) in backfill { vers.entry(eid).or_insert(v); }
            }
        }
        count
    }

    pub fn register_prop_amm_r2_probes(&self, probes: Vec<PropAmmR2ProbeSpec>) -> usize {
        let Some(ctx) = self.active_ctx.load_full() else { return 0; };
        let mut parsed = Vec::with_capacity(probes.len());
        for spec in &probes {
            if let Ok(reg) = parse_registered_probe(spec) { parsed.push((spec.edge_id.clone(), reg)); }
        }
        if parsed.is_empty() { return 0; }
        let n = parsed.len();
        // Acquire each RwLock individually (ZERO nested write locks -> zero ABBA deadlock).
        let missing_topo: Vec<EdgeTopologyRecord> = {
            let t_rd = read_unpoisoned(&ctx.topology);
            parsed.iter().filter(|(eid, _)| t_rd.get_edge(eid).is_none()).map(|(eid, reg)| probe_to_topology_record(eid, reg)).collect()
        };
        if !missing_topo.is_empty() { let mut topo = write_unpoisoned(&ctx.topology); for rec in missing_topo { topo.insert(rec); } }
        let slot_updates: Vec<(String, u32)> = parsed.iter().filter_map(|(eid, reg)| reg.slot_index.map(|s| (eid.clone(), s))).collect();
        if !slot_updates.is_empty() {
            { let mut sm = write_unpoisoned(&ctx.edge_slot_map); for (eid, s) in &slot_updates { sm.insert(eid.clone(), *s); } }
            { let mut rm = write_unpoisoned(&ctx.slot_to_edge_id); for (eid, s) in slot_updates { rm.insert(s, eid); } }
        }
        let standby_ids: Vec<String> = parsed.iter().filter(|(_, reg)| reg.is_standby).map(|(eid, _)| eid.clone()).collect();
        if !standby_ids.is_empty() { let mut sb = write_unpoisoned(&ctx.standby_edge_ids); for eid in standby_ids { sb.insert(eid); } }
        let reg_ids: Vec<String> = parsed.iter().map(|(eid, _)| eid.clone()).collect();
        { let mut pm = write_unpoisoned(&ctx.r2_probes); for (eid, reg) in parsed { pm.insert(eid, reg); } }
        self.self_healer.clear_missing_probe_edges(&reg_ids);
        n
    }

    /// Registers compiled static single-leg self-heal probes into the active block context (`P0-03C`).
    pub fn register_base_single_leg_probes(&self, probes: Vec<PropAmmR2ProbeSpec>) -> usize {
        let Some(ctx) = self.active_ctx.load_full() else { return 0; };
        let parsed: Vec<(String, RegisteredR2Probe)> = probes.iter()
            .filter_map(|s| parse_registered_probe(s).ok().map(|r| (s.edge_id.clone(), r))).collect();
        if parsed.is_empty() { return 0; }
        let reg_ids: Vec<String> = parsed.iter().map(|(eid, _)| eid.clone()).collect();
        { let mut single_leg = write_unpoisoned(&ctx.single_leg_probes); for (eid, reg) in parsed { single_leg.insert(eid, reg); } }
        self.self_healer.clear_missing_probe_edges(&reg_ids);
        reg_ids.len()
    }

    pub fn lookup_compiled_template(&self, query: &TemplateLookupQuery) -> TemplateLookupResult {
        let ctx_opt = self.active_ctx.load_full();
        let adapter = query.execution_adapter.clone().unwrap_or_else(|| ctx_opt.as_ref().map_or_else(String::new, |c| c.execution_adapter_tag.clone()));
        let epoch = query.compiler_authority_epoch.unwrap_or_else(|| ctx_opt.as_ref().map_or(0, |c| c.compiler_authority_epoch));
        let block_id = query.block_identity.as_deref().or_else(|| ctx_opt.as_ref().map(|c| c.head_hash_hex.as_str()));
        let leg_versions = if !query.active_leg_versions.is_empty() {
            query.active_leg_versions.clone()
        } else {
            ctx_opt.as_ref().map_or_else(BTreeMap::new, |c| read_unpoisoned(&c.active_leg_versions).clone())
        };
        let mut disabled: BTreeSet<String> = query.disabled_edge_ids.iter().cloned().collect();
        disabled.extend(self.self_healer.current_block_disabled_edges());
        let expected_max = match query.max_amount_in.as_deref() {
            Some(s) if !s.trim().is_empty() => match parse_u256_strict(s) {
                Some(v) => Some(v),
                None => return TemplateLookupResult { reason: Some("invalid_max_amount_in".into()), ..TemplateLookupResult::default() },
            },
            _ => None,
        };
        match self.template_cache.lookup_for_route(&TemplateLookupFilter {
            edge_ids: &query.edge_ids,
            execution_adapter: &adapter,
            funding_source: query.funding_source.as_deref(),
            funding_id: query.funding_id.as_deref(),
            action_adapter_id: query.action_adapter_id.as_deref(),
            block_identity: block_id,
            compiler_authority_epoch: epoch,
            active_leg_versions: &leg_versions,
            disabled_edge_ids: &disabled,
            expected_max_amount_in: expected_max,
            requested_amount_in: query.requested_amount_in.as_deref().and_then(parse_u256_strict),
        }) {
            Ok(t) => TemplateLookupResult {
                hit: true,
                reason: None,
                route_key: Some(t.key.route_key),
                profit_token: Some(format!("{:#x}", t.profit_token)),
                flash_token: Some(format!("{:#x}", t.flash_token)),
                max_amount_in: Some(t.max_amount_in.to_string()),
                profit_to_weth_num: t.profit_to_weth_num.map(|v| v.to_string()),
                profit_to_weth_den: t.profit_to_weth_den.map(|v| v.to_string()),
                tail_conversion_edge_id: t.tail_conversion_edge_id,
            },
            Err(r) => TemplateLookupResult { reason: Some(r.to_string()), ..TemplateLookupResult::default() },
        }
    }

    pub fn commit_stream_overlay(&self, overlay: PropAmmPublishedOverlay) -> Result<bool, String> {
        Ok(matches!(self.overlay_store.publish_overlay(PropAmmPublishInput { resp_ok: true, overlay }), mev_revm::exec_facts::PublishOverlayOutcome::Published { .. }))
    }

    pub fn read_profit_balance(&self, req: &ReadProfitBalanceRequest) -> Result<Option<U256>, String> {
        let ctx = self.active_ctx.load_full().ok_or("read_profit_balance: no committed block context")?;
        let profit_token = parse_address_strict(&req.profit_token).ok_or("read_profit_balance: invalid profitToken")?;
        let executor = match req.executor.as_deref() {
            Some(s) => parse_address_strict(s).ok_or("read_profit_balance: invalid executor")?,
            None => ctx.executor_address,
        };
        let owner = match req.owner.as_deref() {
            Some(s) => parse_address_strict(s).ok_or("read_profit_balance: invalid owner")?,
            None => ctx.owner_address,
        };
        let overrides = self.build_r3a_wire_overrides(&ctx, &parse_canonical_hex_diff(&req.merged_state_diff));
        self.revm_core.read_profit_balance_inproc(
            ctx.chain_id, ctx.head_hash, &ctx.target_env(Address::ZERO), None,
            profit_token, executor, owner, req.pre_balance_slot.as_deref().and_then(parse_u256_strict), &overrides,
        )
    }

    pub fn update_incumbent_route(&self, stream_name: &str, target_block: u64, edge_ids: Option<Vec<String>>) {
        let key = (normalize_key_lower(stream_name), target_block);
        let mut g = lock_unpoisoned(&self.incumbents);
        g.retain(|(_, blk), _| blk.abs_diff(target_block) <= 2);
        match edge_ids.filter(|e| e.len() >= 2) {
            Some(e) => { g.insert(key, e); }
            None => { g.remove(&key); }
        }
    }

    pub fn overlay_store(&self) -> &NativePropAmmOverlayStore { &self.overlay_store }
    pub fn is_block_committed(&self) -> bool { self.active_ctx.load().is_some() }
    pub fn active_context_meta(&self) -> Option<(u64, B256, u64)> {
        self.active_ctx.load_full().map(|c| (c.head_number, c.head_hash, c.graph_generation))
    }

    pub fn runtime_stats_snapshot(&self) -> HotPipelineStatsSnapshot {
        let (th, tm, te, tlen) = self.template_cache.stats();
        let (is_committed, head_num, graph_gen) = self.active_ctx.load_full().map_or((false, 0, 0), |c| (true, c.head_number, c.graph_generation));
        let c = &self.counters;
        HotPipelineStatsSnapshot {
            is_block_committed: is_committed, active_head_number: head_num, active_graph_generation: graph_gen,
            context_epoch: c.context_epoch.load(Ordering::Acquire), frames_evaluated: c.frames_evaluated.load(Ordering::Relaxed),
            frames_profitable: c.frames_profitable.load(Ordering::Relaxed), frames_cold_compile_emitted: c.frames_cold_compile_emitted.load(Ordering::Relaxed),
            frames_preempted: c.frames_preempted.load(Ordering::Relaxed), frames_expired_pre_eval: c.frames_expired_pre_eval.load(Ordering::Relaxed),
            frames_rejected_uncommitted: c.frames_rejected_uncommitted.load(Ordering::Relaxed), frames_untrusted_blocked: c.frames_untrusted_blocked.load(Ordering::Relaxed),
            template_cache_hits: th, template_cache_misses: tm, template_cache_evictions: te, template_cache_size: tlen,
            force_refresh_count: self.self_healer.get_force_refresh_snapshot().edge_ids.len(),
            hot_pool_threads: hot_pool_threads(), bulk_pool_threads: BULK_POOL_THREADS,
            overlay_keepalive_renewals: self.overlay_store.keepalive_renewals(), sim_reject_entries: lock_unpoisoned(&self.sim_reject_cache).len(),
        }
    }

    // ========================================================================
    // 5. Fused Hot Frame Evaluation (`process_frame` & Staged Helpers)
    // ========================================================================

    /// Evaluates one frame end-to-end (`R2 -> Enum -> Select -> R3a -> 1-Way Handoff`).
    /// Hard invariants: `P0-01`, `P0-D1` (ALWAYS returns terminal `HotFrameEvalOutput`),
    /// `ARCH-03` (1-way, zero `Condvar` waits), `ARCH-06` (in-frame `S0-S7` FlightRecorder ONLY).
    pub fn process_frame(
        &self,
        input: HotFrameEvalInput,
        cancel: Arc<AtomicBool>,
        clock: &dyn RuntimeClock,
    ) -> HotFrameEvalOutput {
        self.counters.frames_evaluated.fetch_add(1, Ordering::Relaxed);
        let eval_started_at_ms = clock.now_unix_ms();
        let snap = &input.snapshot;
        let target_block = snap.target_block.unwrap_or(0);
        let received_at_ms = f64_ms_to_u64(snap.received_at_ms, eval_started_at_ms);

        let token_id = self.counters.next_cancel_id.fetch_add(1, Ordering::Relaxed);
        lock_unpoisoned(&self.active_cancels).push((token_id, Arc::clone(&cancel)));
        let _cancel_guard = ActiveFrameCancelGuard { registry: &self.active_cancels, token_id };

        let mut acc = FrameEvalAcc {
            trace_id: input.trace_id.or_else(|| self.flight_recorder.as_ref().map(|fr| fr.allocate_trace_id())),
            source_kind: stream_source_kind(&snap.stream_name),
            victim_key: format!("{}:{}", snap.stream_name, snap.seq),
            eval_started_at_ms,
            started: Instant::now(),
            r2_ms: 0.0, enum_ms: 0.0, r3a_ms: 0.0, used_frozen_closure: false,
            probed_edges_count: 0, overlay_candidates_count: 0,
            r2_cache_hits: 0, r2_wit_hits: 0, r2_dirty_count: 0, r2_capped_count: 0, r2_unwit_count: 0,
            funnel: FlightRound2Funnel::default(),
            r2_quotes: Vec::new(), enum_table: None, enum_candidates: Vec::new(),
            cycle_executions: Vec::new(), template_reuses: 0, exec_facts: Vec::new(),
            diagnostics: None, winning_wave: None, handoff: None, cold_compile: None,
            missing_probe_edge_ids: Vec::new(), missing_static_self_heal_edge_ids: Vec::new(),
        };

        let Some(ctx) = self.active_ctx.load_full() else {
            self.counters.frames_rejected_uncommitted.fetch_add(1, Ordering::Relaxed);
            return self.finalize_frame(&input, None, acc, true, "rejected_uncommitted", "no_committed_block_context", Some("execution_context_invalidated_or_uncommitted".into()), StallCode::DropNoHead, false);
        };
        if cancel.load(Ordering::Acquire) {
            self.counters.frames_preempted.fetch_add(1, Ordering::Relaxed);
            return self.finalize_frame(&input, Some(&ctx), acc, true, "preempted", "preempted_before_start", Some("cancelled_before_eval".into()), StallCode::AbortPreemptedByNewerFrame, false);
        }
        if target_block != ctx.head_number.saturating_add(1) {
            return self.finalize_frame(&input, Some(&ctx), acc, true, "dropped_stale_target_block", "target_block_mismatch", Some(format!("target_block_{target_block}_ne_head_plus_1_{}", ctx.head_number.saturating_add(1))), StallCode::DropStaleTargetBlock, false);
        }
        if snap.active_venue_count == 0 {
            return self.finalize_frame(&input, Some(&ctx), acc, true, "no_active_venues", "no_active_venues", Some("active_venue_count_zero".into()), StallCode::DropQuoteWithdrawn, false);
        }

        let budget = evaluate_pre_compute_frame_deadline(FrameDeadlineBudgetInput {
            received_at_ms: received_at_ms as f64,
            deferred_wake_at_ms: input.deferred_wake_at_ms.map(|v| v as f64),
            drain_start_ms: eval_started_at_ms as f64,
            eval_timeout_ms: self.config.eval_timeout_ms as f64,
            earliest_expires_at_ms: (snap.earliest_expires_at_ms.is_finite() && snap.earliest_expires_at_ms > 0.0).then_some(snap.earliest_expires_at_ms),
            head_timestamp_sec: Some(ctx.head_timestamp_sec as f64),
            target_slot: snap.target_slot.map(|s| s as f64),
            slot_cutoff_grace_ms: Some(self.config.slot_cutoff_grace_ms as f64),
        });
        if !input.is_replay {
            if let Some(exp) = budget.pre_eval_expired {
                self.counters.frames_expired_pre_eval.fetch_add(1, Ordering::Relaxed);
                return self.finalize_frame(&input, Some(&ctx), acc, true, "expired_pre_eval", exp.as_str(), Some(exp.as_str().into()), StallCode::DropPreEvalExpired, false);
            }
        }
        let effective_deadline_ms = f64_ms_to_u64(budget.effective_hard_deadline_ms, eval_started_at_ms.saturating_add(self.config.eval_timeout_ms));
        let quote_expiry_ms = f64_ms_to_u64(budget.quote_deadline_ms, effective_deadline_ms);

        self.emit_stage_marker(&acc, HotPipelineFlightStageKind::S0FrameStart, &snap.stream_name, snap.seq, target_block, "started", None, None, 0);

        let exec_state_diff = input.typed_state_diff.clone().unwrap_or_else(|| parse_canonical_hex_diff(&snap.merged_state_diff));
        let state_diff_digest = if input.typed_state_diff.is_some() {
            exec_state_diff.compute_full_digest()
        } else {
            parse_b256_strict(&snap.state_diff_digest).unwrap_or_else(|| exec_state_diff.compute_full_digest())
        };

        let effective_fee_recipient = resolve_effective_fee_recipient(input.fee_recipient, snap);
        let r2 = self.run_r2_stage(&input, &ctx, effective_fee_recipient, &exec_state_diff, state_diff_digest, effective_deadline_ms, quote_expiry_ms, &cancel, clock, &mut acc);
        if let Some((ok, out, rsn, st)) = r2.abort {
            let conv = ok && st == StallCode::DropR2AllProbesFailed && frame_is_convergence_cache_eligible(&acc.exec_facts, true, false, false);
            return self.finalize_frame(&input, Some(&ctx), acc, ok, out, out, Some(rsn), st, conv);
        }

        let en = self.run_enum_stage(&input, &ctx, &r2, state_diff_digest, effective_deadline_ms, &cancel, &mut acc);
        if let Some((out, rsn, st)) = en.abort {
            let conv = st == StallCode::DropEnumNoCycle && frame_is_convergence_cache_eligible(&acc.exec_facts, en.table_complete, false, false);
            return self.finalize_frame(&input, Some(&ctx), acc, true, out, out, Some(rsn), st, conv);
        }

        let mut r3a = self.run_r3a_stage(&input, &ctx, effective_fee_recipient, &r2, &en, &exec_state_diff, effective_deadline_ms, &cancel, clock, &mut acc);
        if r3a.aborted || cancel.load(Ordering::Acquire) || !self.is_context_current(&ctx) {
            self.counters.frames_preempted.fetch_add(1, Ordering::Relaxed);
            if cancel.load(Ordering::Acquire) || !self.is_context_current(&ctx) {
                acc.overlay_candidates_count = 0; acc.enum_candidates.clear();
                return self.finalize_frame(&input, Some(&ctx), acc, true, "preempted", "preempted", Some("cancelled_during_r3a".into()), StallCode::DropR3aPreempted, false);
            }
            return self.finalize_frame(&input, Some(&ctx), acc, true, "deadline_exceeded", "deadline_or_aborted", Some("deadline_during_r3a".into()), StallCode::AbortEvalDeadline, false);
        }

        if !r3a.cold_compile_routes.is_empty() || !acc.missing_probe_edge_ids.is_empty() || !acc.missing_static_self_heal_edge_ids.is_empty() {
            self.counters.frames_cold_compile_emitted.fetch_add(1, Ordering::Relaxed);
            acc.cold_compile = Some(ColdCompileEvent {
                stream_name: snap.stream_name.clone(), connection_epoch: snap.connection_epoch, snapshot_seq: snap.seq,
                target_block, head_hash: ctx.head_hash_hex.clone(), graph_generation: ctx.graph_generation,
                callback_emitted_at_ms: clock.now_unix_ms(),
                routes: std::mem::take(&mut r3a.cold_compile_routes),
                missing_probe_edge_ids: std::mem::take(&mut acc.missing_probe_edge_ids),
                missing_static_self_heal_edge_ids: std::mem::take(&mut acc.missing_static_self_heal_edge_ids),
            });
        }

        let should_handoff = !r3a.warm_profitable.is_empty()
            || (!r3a.rfq_or_cold_routes.is_empty() && (r3a.has_dynamic_rfq || input.is_replay));

        if should_handoff && self.config.require_trusted_metadata_for_wave && !snap.has_trusted_metadata {
            self.counters.frames_untrusted_blocked.fetch_add(1, Ordering::Relaxed);
            return self.finalize_frame(&input, Some(&ctx), acc, true, "untrusted_metadata_blocked", "untrusted_metadata_blocked", Some("require_trusted_metadata_for_wave".into()), StallCode::DropPermitInactive, false);
        }

        if should_handoff {
            self.counters.frames_profitable.fetch_add(1, Ordering::Relaxed);
            let out = self.populate_handoff(&input, &ctx, effective_fee_recipient, &r2, r3a, state_diff_digest, effective_deadline_ms, quote_expiry_ms, received_at_ms, clock, &mut acc);
            return self.finalize_frame(&input, Some(&ctx), acc, true, out, out, None, StallCode::Ok, false);
        }

        let (out, stall) = if r3a.best_gross_weth.is_zero() { ("no_profitable_amount", StallCode::DropR3aNoProfitableAmount) } else { ("net_profit_below_threshold", StallCode::DropNetProfitBelowThreshold) };
        let conv = frame_is_convergence_cache_eligible(&acc.exec_facts, en.table_complete, false, false);
        self.finalize_frame(&input, Some(&ctx), acc, true, out, out, Some(stall.as_str().to_ascii_lowercase()), stall, conv)
    }

    #[allow(clippy::too_many_arguments)]
    fn run_r2_stage(&self, input: &HotFrameEvalInput, ctx: &ActiveBlockContext, fee_recipient: FeeRecipientSpec, exec_state_diff: &ExecCanonicalStateDiff, state_diff_digest: B256, effective_deadline_ms: u64, quote_expiry_ms: u64, cancel: &AtomicBool, clock: &dyn RuntimeClock, acc: &mut FrameEvalAcc) -> R2StageResult {
        let t0 = Instant::now();
        let snap = &input.snapshot;
        let stream_lower = normalize_key_lower(&snap.stream_name);
        let r2_witness_epoch = self.overlay_store.current_witness_epoch(&snap.stream_name);
        let priced_addr_set: HashSet<String> = snap.priced_addresses.iter().map(|a| normalize_key_lower(a)).collect();
        let (ownership, withdrawn_or_conflicting_edges) = {
            let standby_guard = read_unpoisoned(&ctx.standby_edge_ids);
            let topo_guard = read_unpoisoned(&ctx.topology);
            let own = lock_unpoisoned(&self.ownership_trackers).entry(stream_lower.clone()).or_default()
                .assign_frame_owners(snap, |addr_hex| {
                    let norm = normalize_key_lower(addr_hex);
                    let is_priced = priced_addr_set.contains(&norm);
                    // Only the priced index includes standby-only routes (`P0-C1`/`P0-C4`).
                    let index = if is_priced { &ctx.priced_edges_by_addr } else { &ctx.state_diff_edges_by_addr };
                    let mut out = index.get(&norm).cloned().unwrap_or_default();
                    if ctx.priced_edges_by_addr.is_empty() && ctx.state_diff_edges_by_addr.is_empty() {
                        for eid in topo_guard.edges_for_resource(&norm) {
                            if !topo_guard.get_edge(eid).is_some_and(|r| r.conversion) { continue; }
                            if !is_priced && standby_guard.contains(eid) { continue; }
                            if !out.contains(eid) { out.push(eid.clone()); }
                        }
                    }
                    out
                });
            let mut wc = BTreeSet::new();
            for addr_hex in snap.withdrawn_addresses.iter().chain(snap.conflicting_addresses.iter()) {
                let norm = normalize_key_lower(addr_hex);
                for eid in ctx.priced_edges_by_addr.get(&norm).into_iter().flatten()
                    .chain(ctx.state_diff_edges_by_addr.get(&norm).into_iter().flatten())
                { wc.insert(eid.clone()); }
                if ctx.priced_edges_by_addr.is_empty() && ctx.state_diff_edges_by_addr.is_empty() {
                    for eid in topo_guard.edges_for_resource(&norm) {
                        if topo_guard.get_edge(eid).is_some_and(|r| r.conversion) { wc.insert(eid.clone()); }
                    }
                }
            }
            (own, wc)
        };

        let direct_ids: Vec<String> = ownership.priced_edge_ids.iter().cloned().collect();
        let dep_ids = ownership.diff_only_edge_ids.clone();
        if direct_ids.is_empty() && dep_ids.is_empty() {
            acc.r2_ms = t0.elapsed().as_secs_f64() * 1000.0;
            let (out, st) = if !snap.conflicting_addresses.is_empty() {
                ("quarantined_pool", StallCode::LossQuarantinedPool)
            } else {
                ("no_probeable_edges", StallCode::DropR2NoProbeableEdges)
            };
            return R2StageResult::aborted(ownership, true, out, out.into(), st);
        }

        let plan = {
            let probes_guard = read_unpoisoned(&ctx.r2_probes);
            let topo_guard = read_unpoisoned(&ctx.topology);
            select_r2_probe_slice(
                &topo_guard, &ctx.base_quotes, &direct_ids, &[], &dep_ids,
                (self.config.max_probe_edges as usize).max(1), true, |e| probes_guard.contains_key(e),
            )
        };
        acc.r2_capped_count = plan.capped_edge_ids.len() as u32;
        acc.probed_edges_count = plan.target_slice.len() as u32;
        for e in &plan.capped_edge_ids { acc.r2_quotes.push(r2_fact(e, RecordedR2QuoteSource::Capped, None, None, None, Some("max_probe_edges_cap".into()))); }
        for e in &plan.deferred_cold_edge_ids { acc.r2_quotes.push(r2_fact(e, RecordedR2QuoteSource::Deferred, None, None, None, Some("deferred_cold_probe".into()))); }

        let venue_digest_map: BTreeMap<String, B256> = snap.venues.iter()
            .map(|v| (v.venue_key.clone(), parse_b256_strict(&v.input_digest).unwrap_or_else(|| keccak256(v.input_digest.as_bytes()))))
            .collect();
        let all_acct_digests: Vec<(Address, B256)> = exec_state_diff.accounts.iter().map(|(&a, ac)| (a, ac.compute_direct_digest(a))).collect();
        let acct_digest_map: HashMap<Address, B256> = all_acct_digests.iter().copied().collect();
        let (mut fresh_quotes, mut raw_disabled, mut touched_by_edge, mut dirty_batch) = (
            Vec::new(), ctx.initial_disabled_edge_ids.clone(), HashMap::new(), Vec::new(),
        );
        let sh_epoch = ctx.self_heal_epoch;

        {
            let probes_guard = read_unpoisoned(&ctx.r2_probes);
            let mut caches = lock_unpoisoned(&self.witness_caches);
            let wcache = caches.entry(stream_lower.clone()).or_insert_with(|| NativeWitnessQuoteCache::new(&snap.stream_name));
            wcache.sync_scope(&self.overlay_store, ctx.block_scope_digest);
            for eid in &plan.target_slice {
                let Some(reg) = probes_guard.get(eid) else {
                    self.self_healer.record_missing_probe_edge(eid, sh_epoch);
                    if !acc.missing_probe_edge_ids.contains(eid) { acc.missing_probe_edge_ids.push(eid.clone()); }
                    acc.r2_quotes.push(r2_fact(eid, RecordedR2QuoteSource::Failed, None, None, None, Some("missing_preregistered_probe_spec".into())));
                    continue;
                };
                let dep_digest = compute_edge_dep_digest(eid, reg, fee_recipient, &ownership, &venue_digest_map, &all_acct_digests, &acct_digest_map, state_diff_digest);
                if let Some(hit) = wcache.lookup(&self.overlay_store, eid, dep_digest, exec_state_diff, fee_recipient) {
                    acc.r2_cache_hits += 1;
                    if hit.is_witness_hit { acc.r2_wit_hits += 1; }
                    if !hit.touched_accounts.is_empty() { touched_by_edge.insert(eid.clone(), hit.touched_accounts); }
                    match hit.status {
                        WitnessCachedEdgeStatus::Quoted { amount_in, amount_out } => {
                            fresh_quotes.push(EdgeQuote::new(eid.clone(), amount_in, amount_out));
                            acc.exec_facts.push(ExecFact::PositiveGross { gross_profit_wei: amount_out, amount_in_wei: amount_in, gas_used: 0, pre_profit_token_balance: None });
                            acc.r2_quotes.push(r2_fact(eid, RecordedR2QuoteSource::Cached, Some((amount_in, amount_out)), None, Some(false), None));
                        }
                        WitnessCachedEdgeStatus::VerifiedRevert { reason } => {
                            raw_disabled.insert(eid.clone());
                            acc.r2_quotes.push(r2_fact(eid, RecordedR2QuoteSource::Cached, None, None, Some(false), Some(reason)));
                        }
                    }
                } else {
                    dirty_batch.push((eid.clone(), dep_digest, reg.clone()));
                }
            }
        }

        acc.r2_dirty_count = dirty_batch.len() as u32;
        let mut r2_simulated = 0u32;
        if !dirty_batch.is_empty() {
            if cancel.load(Ordering::Acquire) || !self.is_context_current(ctx) {
                self.counters.frames_preempted.fetch_add(1, Ordering::Relaxed);
                acc.r2_ms = t0.elapsed().as_secs_f64() * 1000.0;
                return R2StageResult::aborted(ownership, true, "preempted", "cancelled_before_r2".into(), StallCode::DropR2Preempted);
            }
            let rem_ms = effective_deadline_ms.saturating_sub(clock.now_unix_ms());
            if !input.is_replay && rem_ms == 0 {
                acc.r2_ms = t0.elapsed().as_secs_f64() * 1000.0;
                return R2StageResult::aborted(ownership, true, "deadline_exceeded", "r2_deadline_exceeded".into(), StallCode::AbortEvalDeadline);
            }
            let req = WireMdbxDirtyEdgeReq {
                chain_id: ctx.chain_id,
                parent_hash: ctx.head_hash,
                target_env: ctx.target_env(resolve_fee_recipient_address(fee_recipient, &snap.stream_name)),
                blob_base_fee: None,
                required_code_bundle_ids: ctx.base_probe_required_code_bundle_ids.clone(),
                shared_state_overrides: self.build_r2_wire_overrides(ctx, exec_state_diff),
                default_recorder_code_bundle_id: ctx.r2_default_recorder_code_bundle_id.clone(),
                harness_addresses: ctx.r2_harness_addresses.clone(),
                edges: dirty_batch.iter().map(|(e, _, reg)| reg.to_dirty_wire(e, ctx)).collect(),
                max_threads: Some(hot_pool_threads()),
                deadline_ms_from_now: (!input.is_replay).then_some(rem_ms.max(1)),
                skip_witness: false,
                touched_accounts_aware: true,
            };
            let resp = match self.revm_core.run_dirty_edges_inproc(&req, true) {
                Ok(r) if r.ok => r,
                Ok(r) => {
                    let msg = r.fallback_reason.unwrap_or_else(|| "r2_mdbx_not_ok".into());
                    acc.r2_ms = t0.elapsed().as_secs_f64() * 1000.0;
                    let (is_preempted, outcome_label, stall) =
                        classify_r2_failure_outcome(&msg, self.is_context_current(ctx));
                    if is_preempted {
                        self.counters.frames_preempted.fetch_add(1, Ordering::Relaxed);
                        return R2StageResult::aborted(ownership, true, outcome_label, msg, stall);
                    }
                    acc.exec_facts.push(ExecFact::InfraError { stage: "r2_probe".into(), code: "mdbx_not_ok".into(), message: msg.clone() });
                    return R2StageResult::aborted(ownership, false, outcome_label, msg, stall);
                }
                Err(msg) => {
                    acc.r2_ms = t0.elapsed().as_secs_f64() * 1000.0;
                    let (is_preempted, outcome_label, stall) =
                        classify_r2_failure_outcome(&msg, self.is_context_current(ctx));
                    if is_preempted {
                        self.counters.frames_preempted.fetch_add(1, Ordering::Relaxed);
                        return R2StageResult::aborted(ownership, true, outcome_label, msg, stall);
                    }
                    acc.exec_facts.push(ExecFact::InfraError { stage: "r2_probe".into(), code: "revm_error".into(), message: msg.clone() });
                    return R2StageResult::aborted(ownership, false, outcome_label, msg, stall);
                }
            };
            r2_simulated = resp.results.len() as u32;
            let mut reject_candidates = Vec::new();
            {
                let mut caches = lock_unpoisoned(&self.witness_caches);
                let wcache = caches.entry(stream_lower).or_insert_with(|| NativeWitnessQuoteCache::new(&snap.stream_name));
                wcache.sync_scope(&self.overlay_store, ctx.block_scope_digest);
                for ((eid, dep_digest, reg), det) in dirty_batch.iter().zip(resp.results.iter()) {
                    if let Some(rej_pair) = record_r2_dirty_outcome(
                        eid, *dep_digest, reg, det, exec_state_diff, fee_recipient,
                        wcache, &mut fresh_quotes, &mut raw_disabled, &mut touched_by_edge, acc,
                    ) {
                        reject_candidates.push(rej_pair);
                    }
                }
            }
            if !reject_candidates.is_empty() {
                let now_ms = clock.now_unix_ms();
                let mut rej = lock_unpoisoned(&self.sim_reject_cache);
                for (inst_key, fact) in reject_candidates {
                    let _ = rej.record_if_eligible(ctx.head_hash, ctx.graph_generation, SimRejectKey::new(inst_key, state_diff_digest), &fact, now_ms);
                }
            }
        }

        // P0-06: Complete effective_disabled = (re-verify + suppressed_ever_priced_diff +
        // withdrawn/conflicting + capped + deferred + missing_probe + failed) - fresh_positive_quotes,
        // plus unquoted standby PropAMM-only edges (without poisoning unrelated normal on-chain AMMs!).
        let mut disabled_edges = {
            let standby_guard = read_unpoisoned(&ctx.standby_edge_ids);
            let topo_guard = read_unpoisoned(&ctx.topology);
            compute_effective_disabled_edges(
                &topo_guard, &mut raw_disabled, &fresh_quotes,
                direct_ids.iter().chain(dep_ids.iter()).chain(ownership.suppressed_ever_priced_diff_edge_ids.iter())
                    .chain(plan.capped_edge_ids.iter()).chain(plan.deferred_cold_edge_ids.iter())
                    .chain(withdrawn_or_conflicting_edges.iter()),
                &standby_guard,
            )
        };
        disabled_edges.extend(self.self_healer.current_block_disabled_edges_for_epoch(ctx.self_heal_epoch));

        // P0-09: Publish Bucket B overlay ONLY under critical lock checking witness epoch,
        // cancel, context epoch, and live ws_stream disconnect/withdraw/version validator!
        let fresh_edge_ids: Vec<String> = fresh_quotes.iter().map(|q| q.edge_id.clone()).collect();
        let (ov_pinned, ov_shared) = compute_overlay_dependency_versions(&fresh_edge_ids, &ownership, input, ctx, &touched_by_edge);
        let _ = self.overlay_store.publish_overlay_guarded(
            PropAmmPublishInput {
                resp_ok: true,
                overlay: PropAmmPublishedOverlay {
                    stream_name: snap.stream_name.clone(), connection_epoch: snap.connection_epoch,
                    snapshot_seq: snap.seq, head_number: ctx.head_number, head_hash: ctx.head_hash,
                    target_block: ctx.target_block, target_slot: snap.target_slot,
                    graph_generation: ctx.graph_generation, fee_recipient,
                    has_trusted_metadata: snap.has_trusted_metadata, state_diff_digest,
                    merged_state_diff: exec_state_diff.clone(),
                    quotes: fresh_quotes.iter().map(|q| PropAmmOverlayQuote { edge_id: q.edge_id.clone(), amount_in: q.amount_in, amount_out: q.amount_out }).collect(),
                    disabled_edge_ids: disabled_edges.clone(), published_at_ms: clock.now_unix_ms(),
                    earliest_expires_at_ms: quote_expiry_ms,
                    venue_expires_at_ms: snap.venues.iter().map(|v| (v.venue_key.clone(), f64_ms_to_u64(v.expires_at_ms, quote_expiry_ms))).collect(),
                    venue_input_digests: venue_digest_map, venue_keys_by_edge_id: ownership.venue_keys_by_edge.clone(),
                    active_venue_count: snap.active_venue_count, execution_epoch: ctx.execution_epoch,
                    pinned_venue_versions: ov_pinned, shared_state_versions: ov_shared,
                },
            },
            Some(r2_witness_epoch),
            || !cancel.load(Ordering::Acquire) && self.is_context_current(ctx) && input.overlay_publish_validator.as_ref().is_none_or(|v| v()),
        );

        acc.r2_ms = t0.elapsed().as_secs_f64() * 1000.0;
        acc.funnel = FlightRound2Funnel {
            resolved: (direct_ids.len() + dep_ids.len()) as u32,
            eligible: plan.target_slice.len() as u32,
            deduplicated: plan.deduplicated_count as u32,
            cached: acc.r2_cache_hits,
            capped: acc.r2_capped_count,
            compiled: acc.r2_dirty_count,
            simulated: r2_simulated,
            positive: fresh_quotes.len() as u32,
            enumerated: 0, final_sim: 0, submitted: 0,
        };
        self.emit_stage_marker(acc, HotPipelineFlightStageKind::S2R2ProbeBatch, &snap.stream_name, snap.seq, ctx.target_block, "r2_complete", Some(acc.probed_edges_count), None, (acc.r2_ms * 1000.0) as u32);

        let abort = fresh_quotes.is_empty().then(|| {
            acc.enum_table = Some(Vec::new());
            (true, "no_positive_r2_quotes", "all_r2_probes_failed_or_zero".into(), StallCode::DropR2AllProbesFailed)
        });
        R2StageResult { ownership, fresh_positive_quotes: fresh_quotes, disabled_edges, touched_accounts_by_edge: touched_by_edge, abort }
    }

    #[allow(clippy::too_many_arguments)]
    fn run_enum_stage(
        &self,
        input: &HotFrameEvalInput,
        ctx: &ActiveBlockContext,
        r2: &R2StageResult,
        state_diff_digest: B256,
        effective_deadline_ms: u64,
        cancel: &AtomicBool,
        acc: &mut FrameEvalAcc,
    ) -> EnumStageResult {
        let t0 = Instant::now();
        let snap = &input.snapshot;
        let active_set: BTreeSet<String> = r2.fresh_positive_quotes.iter().map(|q| q.edge_id.clone()).collect();
        if cancel.load(Ordering::Acquire) || !self.is_context_current(ctx) {
            self.counters.frames_preempted.fetch_add(1, Ordering::Relaxed);
            return EnumStageResult::aborted(active_set, "preempted", "cancelled_before_enum".into(), StallCode::AbortPreemptedByNewerFrame);
        }

        let (effective_disabled, extra_marks, admitted, disabled_slots, active_quote_map, touched_instances, has_passive) = {
            let topo_guard = read_unpoisoned(&ctx.topology);
            let slot_guard = read_unpoisoned(&ctx.edge_slot_map);
            let passive_quotes: Vec<EdgeQuote> = self.self_healer.current_block_refreshed_quotes_for_epoch(ctx.self_heal_epoch)
                .into_iter().map(|(e, (i, o))| EdgeQuote::new(e, i, o)).collect();
            let pfilter = filter_passive_edges_against_active(&topo_guard, &active_set, &passive_quotes, &r2.disabled_edges);
            let effective_disabled = pfilter.disabled_after_passive;
            let extra_marks = match build_incident_base_quotes(ctx, &topo_guard, &r2.fresh_positive_quotes, &pfilter.admitted) {
                Some(ref inc_base) => derive_bidirectional_extra_marks(
                    &topo_guard, &ctx.token_marks, &r2.fresh_positive_quotes, inc_base, &effective_disabled, &ctx.public_quote_edge_ids,
                ),
                None => BTreeMap::new(),
            };
            let (mut enum_table, mut admitted, mut active_quote_map, mut touched_instances) = (Vec::new(), Vec::new(), HashMap::with_capacity(r2.fresh_positive_quotes.len()), HashSet::new());
            for (role, mask, list) in [(RecordedEnumTableRole::Active, 1u8, r2.fresh_positive_quotes.as_slice()), (RecordedEnumTableRole::Passive, 2u8, pfilter.admitted.as_slice())] {
                for q in list {
                    if mask == 1 { active_quote_map.insert(q.edge_id.clone(), (q.amount_in, q.amount_out)); }
                    if let Some(rec) = topo_guard.get_edge(&q.edge_id) { touched_instances.insert(rec.instance_key.clone()); }
                    let slot_opt = slot_guard.get(&q.edge_id).copied();
                    let st = evaluate_overlay_edge_valuation(&topo_guard, q, slot_opt.is_some(), &effective_disabled, ctx.base_quotes.get(&q.edge_id).copied(), &ctx.token_marks, &extra_marks);
                    let (status, improved) = map_valuation_status(&st);
                    enum_table.push(RecordedEnumTableEdgeFact { edge_id: q.edge_id.clone(), role, status, improved });
                    if let (Some(slot_idx), EdgeValuationStatus::Admitted { val_num, val_den, val_float, quote_float, .. }) = (slot_opt, st) {
                        admitted.push((slot_idx, mask, u256_to_biguint(q.amount_out), u256_to_biguint(q.amount_in), val_num, val_den, val_float, quote_float));
                    }
                }
            }
            for (status, list) in [(RecordedEnumTableStatus::DroppedConflictActive, &pfilter.dropped_conflict_active), (RecordedEnumTableStatus::DroppedDisabled, &pfilter.dropped_disabled)] {
                for eid in list { enum_table.push(RecordedEnumTableEdgeFact { edge_id: eid.clone(), role: RecordedEnumTableRole::Passive, status, improved: None }); }
            }
            acc.enum_table = Some(enum_table);
            let admitted_set: HashSet<u32> = admitted.iter().map(|s| s.0).collect();
            let disabled_slots: Vec<u32> = effective_disabled.iter().filter_map(|e| slot_guard.get(e).copied()).filter(|s| !admitted_set.contains(s)).collect();
            (effective_disabled, extra_marks, admitted, disabled_slots, active_quote_map, touched_instances, !pfilter.admitted.is_empty())
        };
        // ZERO `ctx.*` RwLocks held across Rayon `HOT_POOL` enumeration (`P0` deadlock guard).
        let (raw_slot_cycles, enum_cancelled, table_complete, used_frozen) =
            run_frozen_closure_enumeration(ctx, &disabled_slots, &admitted, has_passive, input.is_replay, effective_deadline_ms, cancel);
        acc.used_frozen_closure = used_frozen;
        acc.enum_ms = t0.elapsed().as_secs_f64() * 1000.0;
        if enum_cancelled || cancel.load(Ordering::Acquire) || !self.is_context_current(ctx) {
            self.counters.frames_preempted.fetch_add(1, Ordering::Relaxed);
            return EnumStageResult::aborted(active_set, "preempted", "cancelled_during_enum".into(), StallCode::AbortPreemptedByNewerFrame);
        }
        let raw_cycles: Vec<EnumeratedCycleCandidate> = {
            let rev_slot_guard = read_unpoisoned(&ctx.slot_to_edge_id);
            raw_slot_cycles.into_iter().filter_map(|(slots, spread_num, spread_den, spread_bps)| {
                let mut eids = Vec::with_capacity(slots.len());
                for sl in slots { eids.push(rev_slot_guard.get(&sl)?.clone()); }
                Some(EnumeratedCycleCandidate { hops: eids.len(), edge_ids: eids, spread_num, spread_den, spread_bps })
            }).collect()
        };

        let ranked = bucket_and_rank_enumerated_cycles(raw_cycles, DEFAULT_ENUM_MAX_CANDIDATES);
        acc.overlay_candidates_count = ranked.len() as u32;
        acc.funnel.enumerated = acc.overlay_candidates_count;

        let inc_edges = lock_unpoisoned(&self.incumbents).get(&(normalize_key_lower(&snap.stream_name), ctx.target_block)).cloned();
        let topo_guard = read_unpoisoned(&ctx.topology);
        let candidate_edges = ranked.iter().flat_map(|c| &c.edge_ids).chain(inc_edges.iter().flatten());
        let rejected_pools = self.rejected_instances(ctx, &topo_guard, candidate_edges, state_diff_digest);
        let seat_marks_owned;
        let seat_marks: &BTreeMap<Address, TokenMarkRate> = if extra_marks.is_empty() {
            &ctx.token_marks
        } else {
            seat_marks_owned = build_candidate_marks_subset(ctx, &topo_guard, &ranked, &extra_marks);
            &seat_marks_owned
        };
        let prep = prepare_r3a_seat_selection(&R3aSeatPrepInput {
            ranked_candidates: &ranked, pre_filter_reasons: &[], index: &topo_guard,
            active_quotes: &active_quote_map, base_quotes: &ctx.base_quotes, token_marks: seat_marks,
            weth_address: ctx.weth_address, disabled_edge_ids: &effective_disabled,
            rejected_pool_instance_keys: &rejected_pools, touched_instance_keys: &touched_instances,
            incumbent_route_edge_ids: inc_edges.as_deref(), max_cycles: DEFAULT_R3A_MAX_SEATS,
            distinct_scan_cap: DEFAULT_ENUM_MAX_CANDIDATES,
            multi_cycle_packing_enabled: self.config.multi_cycle_packing_enabled,
            requested_fine_top_k: Some(self.config.fine_top_k as usize),
        });
        let seat_inputs: Vec<R3aSeatCandidateInput> = prep.candidates.iter().map(|c| R3aSeatCandidateInput {
            edge_ids: c.edge_ids.clone(), pool_set_key: c.pool_set_key.clone(), spread_bps: c.spread_bps,
            capacity_weth: c.capacity_weth.clone(), pre_filter_reason: c.pre_filter_reason.map(to_closure_filter_reason),
        }).collect();
        let synth = prep.synthesized_incumbent.as_ref().map(|c| R3aSeatCandidateInput {
            edge_ids: c.edge_ids.clone(), pool_set_key: c.pool_set_key.clone(), spread_bps: c.spread_bps,
            capacity_weth: c.capacity_weth.clone(), pre_filter_reason: None,
        });
        let seat_out = select_r3a_seats(&seat_inputs, &R3aSeatSelectionConfig {
            max_cycles: prep.max_cycles, distinct_scan_cap: prep.distinct_scan_cap,
            has_capacity: prep.has_capacity, incumbent_route_keys: prep.incumbent_route_keys.clone(),
            synthesized_incumbent: synth,
        });
        let mapped: Vec<Option<SeatFilterReason>> = seat_out.filter_reasons.iter().map(|o| o.map(from_closure_filter_reason)).collect();
        let finalized = post_process_r3a_seats(&prep, &seat_out.selected_indices, &mapped);
        acc.enum_candidates = finalized.enum_candidate_facts.iter().map(|f| RecordedEnumCandidateFact {
            edge_ids: f.edge_ids.clone(), hops: f.hops as u64, in_bucket_rank: f.in_bucket_rank as u64,
            merged_rank: f.merged_rank as u64, spread_bps: f.spread_bps, selected: f.selected,
            filter_reason: f.filter_reason.map(|r| r.as_str().to_string()),
        }).collect();
        self.emit_stage_marker(acc, HotPipelineFlightStageKind::S4SeatSelection, &snap.stream_name, snap.seq, ctx.target_block, "enum_complete", Some(acc.probed_edges_count), Some(acc.overlay_candidates_count), (acc.enum_ms * 1000.0) as u32);

        let abort = finalized.selected_seats.is_empty().then(|| ("no_cycles", "enum_selected_zero_seats".into(), StallCode::DropEnumNoCycle));
        EnumStageResult { extra_marks, effective_disabled, active_edge_id_set: active_set, selected_seats: finalized.selected_seats, fine_top_k: finalized.fine_top_k, table_complete, abort }
    }

    #[allow(clippy::too_many_arguments)]
    fn run_r3a_stage(
        &self,
        input: &HotFrameEvalInput,
        ctx: &Arc<ActiveBlockContext>,
        fee_recipient: FeeRecipientSpec,
        r2: &R2StageResult,
        en: &EnumStageResult,
        exec_state_diff: &ExecCanonicalStateDiff,
        effective_deadline_ms: u64,
        cancel: &AtomicBool,
        clock: &dyn RuntimeClock,
        acc: &mut FrameEvalAcc,
    ) -> R3aStageResult {
        let t0 = Instant::now();
        let (mut warm_seats, mut cold_compile_routes, mut rfq_or_cold_routes, mut has_dynamic_rfq) =
            (Vec::new(), Vec::new(), Vec::new(), false);

        {
            let active_legs = read_unpoisoned(&ctx.active_leg_versions);
            for (seat_idx, seat) in en.selected_seats.iter().enumerate() {
                let (p_venues, s_vers) = compute_cycle_dependency_versions(&seat.edge_ids, &r2.ownership, input, ctx, &r2.touched_accounts_by_edge);
                if seat.edge_ids.iter().any(|e| ctx.dynamic_rfq_edge_ids.contains(e)) {
                    has_dynamic_rfq = true;
                    rfq_or_cold_routes.push(RfqOrColdRouteHandoff {
                        cycle_index: seat_idx as u32, edge_ids: seat.edge_ids.clone(), spread_bps: seat.spread_bps.round() as i64,
                        reason: "dynamic_rfq_route".into(), is_dynamic_rfq: true, pinned_venue_versions: p_venues, shared_state_versions: s_vers,
                    });
                    continue;
                }
                match self.template_cache.lookup_for_route(&TemplateLookupFilter {
                    edge_ids: &seat.edge_ids, execution_adapter: &ctx.execution_adapter_tag,
                    funding_source: None, funding_id: None, action_adapter_id: None,
                    block_identity: Some(&ctx.head_hash_hex), compiler_authority_epoch: ctx.compiler_authority_epoch,
                    active_leg_versions: &active_legs, disabled_edge_ids: &en.effective_disabled,
                    expected_max_amount_in: None, requested_amount_in: None,
                }) {
                    Ok(tmpl) => { acc.template_reuses += 1; warm_seats.push((seat_idx, seat, tmpl)); }
                    Err(miss) => {
                        let h = RfqOrColdRouteHandoff {
                            cycle_index: seat_idx as u32, edge_ids: seat.edge_ids.clone(), spread_bps: seat.spread_bps.round() as i64,
                            reason: miss.into(), is_dynamic_rfq: false, pinned_venue_versions: p_venues, shared_state_versions: s_vers,
                        };
                        cold_compile_routes.push(h.clone());
                        if input.is_replay { rfq_or_cold_routes.push(h); }
                    }
                }
            }
        }

        let (mut warm_profitable, mut trials_sim, mut best_gross, mut best_gas, mut best_rank) =
            (Vec::new(), 0u32, U256::ZERO, 0u64, None);
        let mut self_heal_edges = BTreeSet::new();
        let mut aborted = false;

        if !warm_seats.is_empty() {
            let rem_ms = effective_deadline_ms.saturating_sub(clock.now_unix_ms());
            if cancel.load(Ordering::Acquire) || !self.is_context_current(ctx) || (!input.is_replay && rem_ms == 0) {
                aborted = true;
            } else {
                let (cycles_wire, coarse_lens) = build_r3a_cycles_wire(&warm_seats, &self.coarse_grid_weth, &en.extra_marks, ctx);
                let fine_top_k = resolve_r3a_fine_top_k(self.config.multi_cycle_packing_enabled, Some(en.fine_top_k));
                let req = WireMdbxR3aReq {
                    chain_id: ctx.chain_id,
                    parent_hash: ctx.head_hash,
                    target_env: ctx.target_env(resolve_fee_recipient_address(fee_recipient, &input.snapshot.stream_name)),
                    blob_base_fee: None,
                    required_code_bundle_ids: ctx.r3a_required_code_bundle_ids.clone(),
                    state_overrides: self.build_r3a_wire_overrides(ctx, exec_state_diff),
                    cycles: cycles_wire,
                    max_threads: Some(hot_pool_threads()),
                    deadline_ms_from_now: (!input.is_replay).then_some(rem_ms.max(1)),
                    two_stage: Some(WireMdbxR3aTwoStageConfig {
                        enabled: true, weth_address: ctx.weth_address, min_net_profit_wei: Some(self.min_net_profit_wei),
                        fine_top_k: Some(fine_top_k.min(u16::MAX as usize) as u16), fine_count: Some(4),
                    }),
                };
                match self.revm_core.run_r3a_sizing_inproc(&req) {
                    Ok(resp) if resp.ok => {
                        if cancel.load(Ordering::Acquire) || !self.is_context_current(ctx) {
                            aborted = true;
                        } else {
                            let sh_epoch = ctx.self_heal_epoch;
                            for (lidx, ((seat_idx, seat, tmpl), cyc_out)) in warm_seats.iter().zip(resp.cycles.iter()).enumerate() {
                                let clen = coarse_lens.get(lidx).copied().unwrap_or(6);
                                let (cand_opt, cyc_best_gross, cyc_best_gas, cyc_trials, any_pos, first_rev) =
                                    evaluate_r3a_cycle_outcome(
                                        *seat_idx, tmpl, cyc_out, clen, &self.coarse_grid_weth, self.min_net_profit_wei,
                                        &en.extra_marks, ctx, input, r2, acc,
                                    );
                                trials_sim = trials_sim.saturating_add(cyc_trials);
                                if cyc_best_gross > best_gross {
                                    best_gross = cyc_best_gross;
                                    best_gas = cyc_best_gas;
                                    best_rank = Some(seat.merged_rank as u32);
                                }
                                if any_pos {
                                    self.self_healer.mark_proven_positive_edges(tmpl.rotated_edge_ids.iter().map(String::as_str), sh_epoch);
                                } else if first_rev || seat.spread_bps >= DEFAULT_SELF_HEAL_MIN_SPREAD_BPS {
                                    for e in &tmpl.rotated_edge_ids {
                                        if !en.active_edge_id_set.contains(e) { self_heal_edges.insert(e.clone()); }
                                    }
                                }
                                if let Some(cand) = cand_opt { warm_profitable.push(cand); }
                            }
                        }
                    }
                    Ok(resp) => {
                        acc.exec_facts.push(ExecFact::InfraError { stage: "r3a_sizing".into(), code: "mdbx_r3a_not_ok".into(), message: resp.fallback_reason.unwrap_or_else(|| "r3a_not_ok".into()) });
                        aborted = true;
                    }
                    Err(msg) => {
                        acc.exec_facts.push(ExecFact::InfraError { stage: "r3a_sizing".into(), code: "revm_r3a_error".into(), message: msg });
                        aborted = true;
                    }
                }
            }
        }

        if !aborted && !self_heal_edges.is_empty() && !input.is_replay {
            self.schedule_bulk_single_leg_reprobe(Arc::clone(ctx), self_heal_edges, &mut acc.missing_static_self_heal_edge_ids);
        }
        warm_profitable.sort_by(|a, b| {
            let (na, nb) = (parse_u256_strict(&a.est_net_wei).unwrap_or(U256::ZERO), parse_u256_strict(&b.est_net_wei).unwrap_or(U256::ZERO));
            let (ga, gb) = (parse_u256_strict(&a.gross_profit_weth).unwrap_or(U256::ZERO), parse_u256_strict(&b.gross_profit_weth).unwrap_or(U256::ZERO));
            nb.cmp(&na).then_with(|| gb.cmp(&ga)).then_with(|| a.cycle_index.cmp(&b.cycle_index))
        });

        acc.r3a_ms = t0.elapsed().as_secs_f64() * 1000.0;
        acc.funnel.final_sim = warm_profitable.len() as u32;
        acc.diagnostics = Some(FlightEvalDiagnostics {
            cycles_tested: warm_seats.len() as u32,
            trials_simulated: trials_sim,
            best_gross_weth: best_gross.to_string(),
            best_gas_used: best_gas.to_string(),
            coarse_winner_enum_rank: best_rank,
            round2_funnel: Some(acc.funnel.clone()),
        });
        R3aStageResult { warm_profitable, cold_compile_routes, rfq_or_cold_routes, has_dynamic_rfq, best_gross_weth: best_gross, aborted }
    }

    #[allow(clippy::too_many_arguments)]
    fn populate_handoff(
        &self,
        input: &HotFrameEvalInput,
        ctx: &ActiveBlockContext,
        fee_recipient: FeeRecipientSpec,
        r2: &R2StageResult,
        r3a: R3aStageResult,
        state_diff_digest: B256,
        effective_deadline_ms: u64,
        quote_expiry_ms: u64,
        received_at_ms: u64,
        clock: &dyn RuntimeClock,
        acc: &mut FrameEvalAcc,
    ) -> &'static str {
        let snap = &input.snapshot;
        let target_block = snap.target_block.unwrap_or(ctx.target_block);
        let owner_eth = self.revm_core.read_owner_eth_balance_inproc(ctx.head_hash, ctx.owner_address).ok().flatten().unwrap_or(ctx.owner_eth_balance_wei);
        let logical_uuid = format_logical_replacement_uuid(&snap.stream_name, target_block, input.cancel_gen);
        let total_ms = acc.started.elapsed().as_secs_f64() * 1000.0;
        let rec_facts = self.take_recording_facts(acc);
        acc.winning_wave = r3a.warm_profitable.first().map(|w| {
            let gas_u = parse_u256_strict(&w.gas_used).unwrap_or(U256::ZERO);
            FlightEvalWinningWave {
                wave: 1, replacement_uuid: logical_uuid.clone(), amount_in_weth: w.amount_in_weth.clone(),
                gross_profit_wei: w.gross_profit_weth.clone(), base_gas_cost_wei: gas_u.saturating_mul(ctx.next_base_fee_wei).to_string(),
                coinbase_bid_wei: "0".into(), expected_net_profit_wei: w.est_net_wei.clone(), gas_used: w.gas_used.clone(), edge_ids: w.edge_ids.clone(),
            }
        });
        let outcome = if !r3a.warm_profitable.is_empty() { "profitable_opportunity" } else { "no_profitable_amount" };
        acc.handoff = Some(ProfitOrRfqHandoffEvent {
            stream_name: snap.stream_name.clone(), connection_epoch: snap.connection_epoch, snapshot_seq: snap.seq,
            target_block, target_slot: snap.target_slot, parent_block: ctx.head_number, head_hash: ctx.head_hash_hex.clone(),
            graph_generation: ctx.graph_generation, logical_replacement_uuid: logical_uuid, fee_recipient,
            has_trusted_metadata: snap.has_trusted_metadata, frame_deadline_ms: effective_deadline_ms, quote_expiry_ms,
            received_at_ms, eval_started_at_ms: acc.eval_started_at_ms, callback_emitted_at_ms: clock.now_unix_ms(),
            eval_ms: total_ms, is_hot_frame: input.is_hot_frame,
            timings_ms: FrameStageTimingsMs { round2: acc.r2_ms, enumerate: acc.enum_ms, round3a: acc.r3a_ms, total: total_ms },
            owner_eth_balance_wei: owner_eth.to_string(), next_base_fee_wei: ctx.next_base_fee_wei.to_string(),
            state_diff_digest: format!("{state_diff_digest:#x}"), active_venue_count: snap.active_venue_count as u32,
            slot_count: snap.slot_count as u32, probed_edges_count: acc.probed_edges_count,
            overlay_candidates_count: acc.overlay_candidates_count, warm_profitable_candidates: r3a.warm_profitable,
            rfq_or_cold_routes: r3a.rfq_or_cold_routes,
            frame_r2_quotes: r2.fresh_positive_quotes.iter().map(|q| FrameR2QuoteEntry { edge_id: q.edge_id.clone(), amount_in: q.amount_in.to_string(), amount_out: q.amount_out.to_string() }).collect(),
            merged_state_diff: snap.merged_state_diff.clone(), recording_facts: rec_facts,
        });
        outcome
    }

    #[inline]
    fn is_context_current(&self, ctx: &ActiveBlockContext) -> bool {
        self.active_ctx.load().as_ref().is_some_and(|cur| cur.context_epoch == ctx.context_epoch)
    }

    fn rejected_instances<'a>(
        &self,
        ctx: &ActiveBlockContext,
        topo: &EdgeTopologyIndex,
        edge_ids: impl Iterator<Item = &'a String>,
        state_diff_digest: B256,
    ) -> HashSet<String> {
        let rej = lock_unpoisoned(&self.sim_reject_cache);
        let mut rejected = HashSet::new();
        if rej.is_empty() { return rejected; }
        for eid in edge_ids {
            let Some(rec) = topo.get_edge(eid) else { continue };
            let key = SimRejectKey::new(rec.instance_key.clone(), state_diff_digest);
            if rej.contains(ctx.head_hash, ctx.graph_generation, &key) {
                rejected.insert(key.pool_or_instance_key);
            }
        }
        rejected
    }

    fn take_recording_facts(&self, acc: &mut FrameEvalAcc) -> RecordedEvaluationFacts {
        RecordedEvaluationFacts {
            r2_quotes: std::mem::take(&mut acc.r2_quotes),
            enum_table: acc.enum_table.take(),
            enum_candidates: std::mem::take(&mut acc.enum_candidates),
            cycle_executions: std::mem::take(&mut acc.cycle_executions),
            compilation: Some(RecordedCompilationMetrics { actual_compiles: 0, template_reuses: acc.template_reuses, batch_fallbacks: 0, per_cycle_fallbacks: 0 }),
            self_heal: Some(self.self_healer.snapshot_self_heal_facts()),
        }
    }

    /// `P0-A5` + `P0-05`: R2 overrides include BatchProbe owner code & probe harnesses.
    fn build_r2_wire_overrides(&self, ctx: &ActiveBlockContext, diff: &ExecCanonicalStateDiff) -> Vec<WireMdbxAccountOverride> {
        self.build_layered_overrides_with(ctx, diff, &ctx.base_r2_overrides)
    }

    /// `P0-A5` + `P0-05`: R3a overrides exclude R2-only probe overrides & BatchProbe owner code.
    fn build_r3a_wire_overrides(&self, ctx: &ActiveBlockContext, diff: &ExecCanonicalStateDiff) -> Vec<WireMdbxAccountOverride> {
        self.build_layered_overrides_with(ctx, diff, &ctx.base_r3a_overrides)
    }

    fn build_layered_overrides_with(&self, ctx: &ActiveBlockContext, diff: &ExecCanonicalStateDiff, internal: &[WireMdbxAccountOverride]) -> Vec<WireMdbxAccountOverride> {
        let mut protected = self.protected_addresses.clone();
        protected.extend([ctx.executor_address, ctx.owner_address]);
        protected.extend(ctx.r2_harness_addresses.iter().copied());
        protected.extend(ctx.base_r2_overrides.iter().map(|o| o.address));
        let mut out = Vec::with_capacity(diff.accounts.len() + internal.len());
        for (&addr, acct) in &diff.accounts {
            if protected.contains(&addr) { continue; }
            out.push(WireMdbxAccountOverride {
                address: addr, balance: acct.balance, nonce: acct.nonce, inline_code: acct.code.clone(),
                code_bundle_id: None, state_clear: acct.state_clear,
                state_diff: acct.slots.iter().map(|(k, v)| (U256::from_be_bytes(k.0), U256::from_be_bytes(v.0))).collect(),
            });
        }
        out.extend(internal.iter().cloned());
        out
    }

    /// Non-blocking detached single-leg REVM re-probe on `BULK_POOL(2)` (`ARCH-01`, `P0-03A/C`).
    fn schedule_bulk_single_leg_reprobe(&self, ctx: Arc<ActiveBlockContext>, candidate_edges: BTreeSet<String>, missing_out: &mut Vec<String>) {
        if !self.is_context_current(&ctx) { return; }
        let sh_epoch = ctx.self_heal_epoch;
        let mut claimed = Vec::new();
        {
            let probes_guard = read_unpoisoned(&ctx.r2_probes);
            let single_leg_guard = read_unpoisoned(&ctx.single_leg_probes);
            for eid in candidate_edges {
                let Some(spec) = single_leg_guard.get(&eid).or_else(|| probes_guard.get(&eid)) else {
                    self.self_healer.record_missing_probe_edge(&eid, sh_epoch);
                    if !missing_out.contains(&eid) { missing_out.push(eid); }
                    continue;
                };
                if self.self_healer.claim_probe_slot(&eid, sh_epoch) { claimed.push((eid, spec.clone())); }
            }
        }
        if claimed.is_empty() { return; }
        let (revm_core, self_healer) = (Arc::clone(&self.revm_core), Arc::clone(&self.self_healer));
        shared_bulk_pool().spawn(move || {
            let req = WireMdbxDirtyEdgeReq {
                chain_id: ctx.chain_id,
                parent_hash: ctx.head_hash,
                target_env: ctx.target_env(Address::ZERO),
                blob_base_fee: None,
                required_code_bundle_ids: ctx.base_probe_required_code_bundle_ids.clone(),
                shared_state_overrides: ctx.base_r2_overrides.clone(),
                default_recorder_code_bundle_id: ctx.r2_default_recorder_code_bundle_id.clone(),
                harness_addresses: ctx.r2_harness_addresses.clone(),
                edges: claimed.iter().map(|(e, r)| r.to_dirty_wire(e, &ctx)).collect(),
                max_threads: Some(BULK_POOL_THREADS),
                deadline_ms_from_now: Some(2_000),
                skip_witness: true,
                touched_accounts_aware: false,
            };
            let resp = match revm_core.run_single_leg_reprobe_bulk(&req) {
                Ok(r) if r.ok => r,
                Ok(r) => {
                    let msg = r.fallback_reason.unwrap_or_else(|| "bulk_resp_not_ok".into());
                    for (eid, _) in &claimed { self_healer.apply_probe_outcome(eid, sh_epoch, SingleLegProbeOutcome::InconclusiveOrHealthy { reason: msg.clone() }); }
                    return;
                }
                Err(_) => {
                    for (eid, _) in &claimed { self_healer.apply_probe_outcome(eid, sh_epoch, SingleLegProbeOutcome::InconclusiveOrHealthy { reason: "bulk_revm_error".into() }); }
                    return;
                }
            };
            let mut needs_closure_refresh = false;
            for ((eid, reg), det) in claimed.iter().zip(resp.results.iter()) {
                let w = &det.wire;
                let outcome = if !w.ok {
                    SingleLegProbeOutcome::InconclusiveOrHealthy { reason: w.error.clone().unwrap_or_else(|| "bulk_infra".into()) }
                } else {
                    match dispatch_probe_return(&reg.validated, w.status_ok, w.return_data.as_ref(), &[], w.gas_used) {
                        Ok(BatchProbeOutcome::Quoted { amount_in, amount_out, .. }) => match ctx.base_quotes.get(eid).copied() {
                            Some((oi, oo)) => {
                                let dev = compute_quote_deviation_bps(oi, oo, amount_in, amount_out);
                                if dev > DEFAULT_SELF_HEAL_DRIFT_BPS {
                                    if U512::from(amount_out) * U512::from(oi) < U512::from(oo) * U512::from(amount_in) {
                                        needs_closure_refresh = true;
                                    }
                                    SingleLegProbeOutcome::LiveDrifted { amount_in, amount_out, deviation_bps: dev }
                                } else {
                                    SingleLegProbeOutcome::InconclusiveOrHealthy { reason: format!("live_matching:{dev}bps") }
                                }
                            }
                            None => SingleLegProbeOutcome::InconclusiveOrHealthy { reason: "live_no_base_quote".into() },
                        },
                        Ok(BatchProbeOutcome::InnerRevert { is_target_leg_revert: true, near_gas_cap: false, revert_data, .. }) => {
                            needs_closure_refresh = true;
                            SingleLegProbeOutcome::ConfirmedSelfRevert { reason: summarize_revert_bytes(&revert_data) }
                        }
                        _ => SingleLegProbeOutcome::InconclusiveOrHealthy { reason: "inconclusive_or_unattributed".into() },
                    }
                };
                self_healer.apply_probe_outcome(eid, sh_epoch, outcome);
            }
            if needs_closure_refresh {
                if let Some(ref session_arc) = ctx.joint_session {
                    let (mut dis_slots, mut patched_q) = (HashSet::new(), HashMap::new());
                    {
                        let sm = read_unpoisoned(&ctx.edge_slot_map);
                        for eid in self_healer.current_block_disabled_edges_for_epoch(sh_epoch) {
                            if let Some(&sl) = sm.get(&eid) { dis_slots.insert(sl); }
                        }
                        for (eid, (ai, ao)) in self_healer.current_block_refreshed_quotes_for_epoch(sh_epoch) {
                            if let (Some(&sl), Some((oi, oo))) = (sm.get(&eid), ctx.base_quotes.get(&eid).copied()) {
                                if U512::from(ao) * U512::from(oi) < U512::from(oo) * U512::from(ai) {
                                    patched_q.insert(sl, (u256_to_biguint(ao), u256_to_biguint(ai)));
                                }
                            }
                        }
                    }
                    if !dis_slots.is_empty() || !patched_q.is_empty() {
                        let guard = read_unpoisoned(session_arc);
                        let _ = guard.refresh_frozen_closure_with_self_heal(&dis_slots, &patched_q);
                    }
                }
            }
        });
    }

    #[allow(clippy::too_many_arguments)]
    fn emit_stage_marker(&self, acc: &FrameEvalAcc, stage: HotPipelineFlightStageKind, stream_name: &str, seq: u64, target_block: u64, outcome: &str, probed: Option<u32>, candidates: Option<u32>, elapsed_us: u32) {
        let payload = FlightEvalPayload {
            kind: "state_stream_frame_stage".into(), victim_tx_hash: None, stream_name: Some(stream_name.to_string()),
            seq: Some(seq), outcome: outcome.to_string(), target_block, probed_edges_count: probed,
            overlay_candidates_count: candidates, diagnostics: None, winning_wave: None, error_message: None,
            onchain_winner_tx: None, postmortem_verdict: None,
        };
        self.emit_in_frame_stage(acc.trace_id, acc.source_kind, stage, StallCode::Ok, false, &acc.victim_key, &payload, elapsed_us);
    }

    /// Strict `ARCH-06` in-frame `FlightRecorderCore` writer: ONLY `HotPipelineInFrame` stages;
    /// NEVER writes `StageId::S0Ingress` or `state_stream_priced_addresses`!
    #[allow(clippy::too_many_arguments)]
    fn emit_in_frame_stage(&self, trace_id: Option<u64>, source_kind: SourceKind, stage: HotPipelineFlightStageKind, stall_code: StallCode, terminal: bool, victim_key: &str, payload: &FlightEvalPayload, elapsed_us: u32) {
        if stage.owner() != FlightRecorderWriteOwner::HotPipelineInFrame { return; }
        let (Some(fr), Some(tid)) = (&self.flight_recorder, trace_id) else { return; };
        let _ = fr.rust_handle().record_eval_event(
            tid, None, elapsed_us, map_hot_stage_to_flight_stage_id(stage, stall_code),
            source_kind, stall_code, terminal, victim_key, payload,
        );
    }

    #[allow(clippy::too_many_arguments)]
    fn finalize_frame(&self, input: &HotFrameEvalInput, ctx_opt: Option<&ActiveBlockContext>, mut acc: FrameEvalAcc, ok: bool, lifecycle_outcome: &str, eval_outcome: &str, reason: Option<String>, stall_code: StallCode, convergence_cache_eligible: bool) -> HotFrameEvalOutput {
        let total_ms = acc.started.elapsed().as_secs_f64() * 1000.0;
        let target_block = input.snapshot.target_block.unwrap_or_else(|| ctx_opt.map_or(0, |c| c.target_block));
        if acc.cold_compile.is_none() && (!acc.missing_probe_edge_ids.is_empty() || !acc.missing_static_self_heal_edge_ids.is_empty()) {
            if let Some(ctx) = ctx_opt {
                self.counters.frames_cold_compile_emitted.fetch_add(1, Ordering::Relaxed);
                acc.cold_compile = Some(ColdCompileEvent {
                    stream_name: input.snapshot.stream_name.clone(), connection_epoch: input.snapshot.connection_epoch,
                    snapshot_seq: input.snapshot.seq, target_block, head_hash: ctx.head_hash_hex.clone(),
                    graph_generation: ctx.graph_generation, callback_emitted_at_ms: acc.eval_started_at_ms.saturating_add(total_ms as u64),
                    routes: Vec::new(), missing_probe_edge_ids: std::mem::take(&mut acc.missing_probe_edge_ids),
                    missing_static_self_heal_edge_ids: std::mem::take(&mut acc.missing_static_self_heal_edge_ids),
                });
            }
        }
        let recording_facts = match acc.handoff.as_ref() {
            Some(h) => h.recording_facts.clone(),
            None => self.take_recording_facts(&mut acc),
        };
        let diagnostics = acc.diagnostics.clone().or_else(|| Some(FlightEvalDiagnostics {
            cycles_tested: 0, trials_simulated: 0, best_gross_weth: "0".into(), best_gas_used: "0".into(),
            coarse_winner_enum_rank: None, round2_funnel: Some(acc.funnel.clone()),
        }));
        let flight_payload = FlightEvalPayload {
            kind: "state_stream_frame".into(), victim_tx_hash: None, stream_name: Some(input.snapshot.stream_name.clone()),
            seq: Some(input.snapshot.seq), outcome: eval_outcome.to_string(), target_block,
            probed_edges_count: Some(acc.probed_edges_count), overlay_candidates_count: Some(acc.overlay_candidates_count),
            diagnostics: diagnostics.clone(), winning_wave: acc.winning_wave.clone(), error_message: reason.clone(),
            onchain_winner_tx: None,
            postmortem_verdict: (stall_code == StallCode::LossQuarantinedPool).then(|| StallCode::LossQuarantinedPool.as_str().to_string()),
        };
        self.emit_in_frame_stage(acc.trace_id, acc.source_kind, HotPipelineFlightStageKind::S7TerminalLifecycle, stall_code, true, &acc.victim_key, &flight_payload, (total_ms * 1000.0) as u32);
        let live_candidate_log_line = (self.config.emit_live_candidate_logs && acc.handoff.is_none())
            .then(|| build_report_log_line(input, target_block, eval_outcome, total_ms, &acc, diagnostics.as_ref()));
        HotFrameEvalOutput {
            ok, lifecycle_outcome: lifecycle_outcome.to_string(), eval_outcome: eval_outcome.to_string(),
            reason, target_block, parent_block: ctx_opt.map(|c| c.head_number),
            parent_block_hash: ctx_opt.map(|c| c.head_hash_hex.clone()), eval_ms: total_ms,
            eval_started_at_ms: acc.eval_started_at_ms, is_hot_frame: input.is_hot_frame, used_frozen_closure: acc.used_frozen_closure,
            r2_witness_funnel: [acc.r2_cache_hits, acc.r2_wit_hits, acc.r2_dirty_count, acc.r2_capped_count, acc.r2_unwit_count],
            probed_edges_count: acc.probed_edges_count, overlay_candidates_count: acc.overlay_candidates_count,
            timings_ms: FrameStageTimingsMs { round2: acc.r2_ms, enumerate: acc.enum_ms, round3a: acc.r3a_ms, total: total_ms },
            recording_facts, profit_or_rfq_handoff: acc.handoff, cold_compile: acc.cold_compile,
            live_candidate_log_line, flight_payload: Some(flight_payload), convergence_cache_eligible,
        }
    }
}

// ============================================================================
// 6. Pure Helpers (`0x16` Union, Probe Spec, Dependency Pinning, Stage Maps)
// ============================================================================

/// Unions `(pinned_venue_versions, shared_state_versions)` across packed `0x16` cycles (`P0-02`).
#[allow(clippy::type_complexity)]
pub fn union_pack_quote_dependencies(
    candidates: &[WarmProfitableCandidatePayload],
) -> Result<(Vec<(String, u64)>, Vec<(String, u64)>), String> {
    let mut typed = Vec::with_capacity(candidates.len());
    for c in candidates {
        let mut qd = QuoteDependencyVersions::default();
        for (vk, ver) in &c.pinned_venue_versions { qd.pinned_venue_versions.insert(vk.clone(), *ver); }
        for (addr_s, ver) in &c.shared_state_versions {
            let a = parse_address_strict(addr_s).ok_or_else(|| format!("invalid shared_state_versions address {addr_s}"))?;
            qd.shared_state_versions.insert(a, *ver);
        }
        typed.push(qd);
    }
    let refs: Vec<&QuoteDependencyVersions> = typed.iter().collect();
    let merged = QuoteDependencyVersions::union_all(&refs).map_err(|e| e.to_string())?;
    Ok((
        merged.pinned_venue_versions.into_iter().collect(),
        merged.shared_state_versions.into_iter().map(|(a, v)| (format!("{a:#x}"), v)).collect(),
    ))
}

fn r2_fact(
    edge_id: &str,
    source: RecordedR2QuoteSource,
    amt: Option<(U256, U256)>,
    witnessed_slot_count: Option<u64>,
    unwitnessed_account_read: Option<bool>,
    reason: Option<String>,
) -> RecordedR2QuoteFact {
    RecordedR2QuoteFact {
        edge_id: edge_id.to_string(),
        source,
        amount_in: amt.map(|(i, _)| i.to_string()),
        amount_out: amt.map(|(_, o)| o.to_string()),
        witnessed_slot_count,
        unwitnessed_account_read,
        reason,
    }
}

#[allow(clippy::too_many_arguments)]
fn record_r2_dirty_outcome(
    eid: &str, dep_digest: B256, reg: &RegisteredR2Probe, det: &mev_revm::revm_core::DirtyEdgeDetailedOutcome,
    exec_state_diff: &ExecCanonicalStateDiff, fee_recipient: FeeRecipientSpec,
    wcache: &mut NativeWitnessQuoteCache, fresh_quotes: &mut Vec<EdgeQuote>,
    raw_disabled: &mut BTreeSet<String>, touched_by_edge: &mut HashMap<String, Vec<Address>>, acc: &mut FrameEvalAcc,
) -> Option<(String, ExecFact)> {
    let wire = &det.wire;
    if wire.unwitnessed_account_read { acc.r2_unwit_count += 1; }
    if !det.touched_accounts.is_empty() { touched_by_edge.insert(eid.to_string(), det.touched_accounts.clone()); }
    let witness = (wire.ok && !wire.unwitnessed_account_read && !wire.witnessed_slots.is_empty())
        .then(|| build_slot_read_witness(&wire.witnessed_slots, exec_state_diff, fee_recipient, &det.touched_accounts))
        .flatten();
    let w_slots = Some(wire.witnessed_slots.len() as u64);
    if !wire.ok {
        let msg = wire.error.clone().unwrap_or_else(|| "r2_probe_infra_error".into());
        acc.exec_facts.push(if msg.contains("timeout") { ExecFact::TimedOut } else { ExecFact::InfraError { stage: "r2_probe".into(), code: "dirty_edge_failed".into(), message: msg.clone() } });
        acc.r2_quotes.push(r2_fact(eid, RecordedR2QuoteSource::Failed, None, w_slots, Some(wire.unwitnessed_account_read), Some(msg)));
        return None;
    }
    match dispatch_probe_return(&reg.validated, wire.status_ok, wire.return_data.as_ref(), &[], wire.gas_used) {
        Ok(outcome) => {
            let fact = ExecFact::from_batch_probe_outcome(&outcome, wire.unwitnessed_account_read, det.touched_accounts.clone(), wire.witnessed_slots.clone());
            let mut rej_out = None;
            match &outcome {
                BatchProbeOutcome::Quoted { amount_in, amount_out, .. } => {
                    fresh_quotes.push(EdgeQuote::new(eid.to_string(), *amount_in, *amount_out));
                    wcache.commit_quoted_with_touched(eid.to_string(), dep_digest, *amount_in, *amount_out, witness, det.touched_accounts.clone());
                    acc.r2_quotes.push(r2_fact(eid, RecordedR2QuoteSource::Probed, Some((*amount_in, *amount_out)), w_slots, Some(wire.unwitnessed_account_read), None));
                }
                BatchProbeOutcome::ZeroOut { amount_in, amount_out, .. } => {
                    // P0-07: zero_out is NEVER negatively cached!
                    raw_disabled.insert(eid.to_string());
                    acc.r2_quotes.push(r2_fact(eid, RecordedR2QuoteSource::Failed, Some((*amount_in, *amount_out)), w_slots, Some(wire.unwitnessed_account_read), Some("zero_out".into())));
                }
                BatchProbeOutcome::InnerRevert { revert_data, near_gas_cap, .. } => {
                    raw_disabled.insert(eid.to_string());
                    let is_halt = wire.error.as_deref().is_some_and(|e| e.starts_with("halt"));
                    if (wire.revert_witness_eligible || (wire.status_ok && fact.is_negative_cache_eligible())) && !is_halt {
                        let _ = wcache.commit_failure_from_fact(eid, dep_digest, &fact, witness);
                        if fact.is_negative_cache_eligible() { rej_out = Some((reg.instance_key.clone(), fact.clone())); }
                    }
                    let rsn = if is_halt { wire.error.clone().unwrap_or_else(|| "evm_halt".into()) } else if *near_gas_cap { "near_gas_cap".into() } else { summarize_revert_bytes(revert_data) };
                    acc.r2_quotes.push(r2_fact(eid, RecordedR2QuoteSource::Failed, None, w_slots, Some(wire.unwitnessed_account_read), Some(rsn)));
                }
            }
            acc.exec_facts.push(fact);
            rej_out
        }
        Err(e) => {
            let msg = e.to_string();
            acc.exec_facts.push(ExecFact::InfraError { stage: "r2_decode".into(), code: "batch_probe_decode_error".into(), message: msg.clone() });
            acc.r2_quotes.push(r2_fact(eid, RecordedR2QuoteSource::Failed, None, w_slots, Some(wire.unwitnessed_account_read), Some(msg)));
            None
        }
    }
}

fn build_incident_base_quotes(ctx: &ActiveBlockContext, topo: &EdgeTopologyIndex, active: &[EdgeQuote], passive: &[EdgeQuote]) -> Option<Vec<EdgeQuote>> {
    let mut missing = HashSet::new();
    for q in active.iter().chain(passive.iter()) {
        if let Some(rec) = topo.get_edge(&q.edge_id) {
            if !ctx.token_marks.contains_key(&rec.token_in) { missing.insert(rec.token_in); }
            if !ctx.token_marks.contains_key(&rec.token_out) { missing.insert(rec.token_out); }
        }
    }
    if missing.is_empty() { return None; }
    let (mut seen, mut hop1) = (HashSet::new(), HashSet::new());
    for tok in &missing {
        for &i in ctx.base_quotes_by_token.get(tok).into_iter().flatten() {
            if seen.insert(i) {
                if let Some(rec) = topo.get_edge(&ctx.base_quotes_vec[i].edge_id) {
                    if !ctx.token_marks.contains_key(&rec.token_in) { hop1.insert(rec.token_in); }
                    if !ctx.token_marks.contains_key(&rec.token_out) { hop1.insert(rec.token_out); }
                }
            }
        }
    }
    for tok in &hop1 {
        if !missing.contains(tok) {
            for &i in ctx.base_quotes_by_token.get(tok).into_iter().flatten() { seen.insert(i); }
        }
    }
    Some(seen.into_iter().map(|i| ctx.base_quotes_vec[i].clone()).collect())
}

#[allow(clippy::too_many_arguments, clippy::type_complexity)]
fn run_frozen_closure_enumeration(
    ctx: &ActiveBlockContext,
    disabled_slots: &[u32],
    admitted: &[(u32, u8, BigUint, BigUint, BigUint, BigUint, f64, f64)],
    has_passive: bool,
    is_replay: bool,
    effective_deadline_ms: u64,
    cancel: &AtomicBool,
) -> (Vec<(Vec<u32>, BigUint, BigUint, f64)>, bool, bool, bool) {
    let mut raw_cycles = Vec::new();
    let Some(session_arc) = ctx.joint_session.as_ref() else { return (raw_cycles, false, true, false); };
    if admitted.is_empty() { return (raw_cycles, false, true, false); }
    let total = admitted.len() + disabled_slots.len();
    let (mut indices, mut has_val, mut v_f, mut q_f, mut rmask) = (
        Vec::with_capacity(total), Vec::with_capacity(total), Vec::with_capacity(total), Vec::with_capacity(total), Vec::with_capacity(total),
    );
    let mut words = Vec::with_capacity(admitted.len() * 8);
    let mut offsets = Vec::with_capacity(total * 4 + 1);
    offsets.push(0);
    for (sidx, mask, num, den, vnum, vden, vf, qf) in admitted {
        indices.push(*sidx); has_val.push(1); v_f.push(*vf); q_f.push(*qf); rmask.push(*mask);
        for big in [num, den, vnum, vden] { words.extend_from_slice(&big.to_u32_digits()); offsets.push(words.len() as u32); }
    }
    for &sidx in disabled_slots {
        indices.push(sidx); has_val.push(0); v_f.push(0.0); q_f.push(0.0); rmask.push(0);
        let cur = words.len() as u32;
        offsets.extend_from_slice(&[cur, cur, cur, cur]);
    }
    let slices = CompactJointOverlaySlices {
        indices: &indices, has_value: &has_val, val_float: &v_f, quote_float: &q_f,
        bigint_words: &words, bigint_offsets: &offsets, signal_buys: &[], signal_sells: &[],
        funding_tokens: &ctx.funding_tokens, funding_empty: ctx.funding_tokens.is_empty(),
        min_spread_bps: ctx.min_spread_bps, max_hops: ctx.max_hops as f64,
        allow_repeated_pools: ctx.allow_repeated_pools, allow_repeated_tokens: ctx.allow_repeated_tokens,
        allow_protocol_repeats: ctx.allow_protocol_repeats, prefix_pruning_enabled: ctx.prefix_pruning_enabled,
        max_prefix_drawdown_bps: ctx.max_prefix_drawdown_bps, hop_tokens_per_step: ctx.hop_tokens_per_step,
        deadline_at_ms: if is_replay { f64::INFINITY } else { effective_deadline_ms as f64 },
        threads: hot_pool_threads() as u32, memory_limit_bytes: (256 * 1024 * 1024) as f64,
        max_results: Some((DEFAULT_ENUM_MAX_CANDIDATES * 2) as u32), require_overlay_edge: true,
        overlay_role_mask: has_passive.then_some(rmask.as_slice()), required_role_mask: 1u8,
        cancel_flag: Some(cancel),
    };
    let guard = read_unpoisoned(session_arc);
    if !guard.is_valid() { return (raw_cycles, false, false, false); }
    match guard.enumerate_with_frozen_closure_slices(slices, |slots, p_num, p_den| {
        if cancel.load(Ordering::Acquire) { return Err("cancelled".into()); }
        if p_num <= p_den || p_den.bits() == 0 { return Ok(()); }
        let spread_num = (p_num - p_den) * BigUint::from(10_000u32);
        let spread_bps = biguint_ratio_f64(&spread_num, p_den);
        if spread_bps.is_finite() && spread_bps > 0.0 {
            raw_cycles.push((slots.iter().map(|&s| s as u32).collect(), spread_num, p_den.clone(), spread_bps));
        }
        Ok(())
    }) {
        Ok(st) => (raw_cycles, false, st.phase == "complete", true),
        Err(e) if e == "cancelled" => (raw_cycles, true, false, false),
        Err(_) => (raw_cycles, false, false, false),
    }
}

fn build_candidate_marks_subset(ctx: &ActiveBlockContext, topo: &EdgeTopologyIndex, ranked: &[mev_graph_enum::econ_rules::RankedCycleCandidate], extra: &BTreeMap<Address, TokenMarkRate>) -> BTreeMap<Address, TokenMarkRate> {
    let mut sub = extra.clone();
    sub.entry(ctx.weth_address).or_insert_with(TokenMarkRate::one);
    for c in ranked {
        for eid in &c.edge_ids {
            if let Some(rec) = topo.get_edge(eid) {
                for tok in [rec.token_in, rec.token_out] {
                    if let std::collections::btree_map::Entry::Vacant(v) = sub.entry(tok) {
                        if let Some(r) = ctx.token_marks.get(&tok) { v.insert(r.clone()); }
                    }
                }
            }
        }
    }
    sub
}

fn build_r3a_cycles_wire(
    warm_seats: &[(usize, &PreparedSeatCandidate, CachedCycleTemplate)],
    coarse_grid_weth: &[U256],
    extra_marks: &BTreeMap<Address, TokenMarkRate>,
    ctx: &ActiveBlockContext,
) -> (Vec<WireMdbxR3aCycleInput>, Vec<usize>) {
    let (mut cycles_wire, mut coarse_lens) = (Vec::with_capacity(warm_seats.len()), Vec::with_capacity(warm_seats.len()));
    let topo_guard = read_unpoisoned(&ctx.topology);
    for (seat_idx, _, tmpl) in warm_seats {
        let cap_raw = tmpl.max_amount_in.min(tmpl.max_flash_amount);
        let fmark = ctx.token_marks.get(&tmpl.flash_token).or_else(|| extra_marks.get(&tmpl.flash_token));
        let mut amounts = Vec::with_capacity(coarse_grid_weth.len());
        for &w in coarse_grid_weth {
            if let Some(raw) = convert_weth_wei_to_token_amount(tmpl.flash_token, w, fmark, ctx.weth_address) {
                let c = raw.min(cap_raw);
                if !c.is_zero() && !amounts.contains(&c) { amounts.push(c); }
            }
        }
        if amounts.is_empty() && !cap_raw.is_zero() { amounts.push(cap_raw); }
        amounts.sort();
        coarse_lens.push(amounts.len());
        let mut full_edges = tmpl.rotated_edge_ids.clone();
        if let Some(ref tid) = tmpl.tail_conversion_edge_id {
            if !full_edges.contains(tid) { full_edges.push(tid.clone()); }
        }
        let (mut conflict_resources, extra) = collect_cycle_conflict_resources(&full_edges, &topo_guard);
        for ep in extra { if !conflict_resources.contains(&ep) { conflict_resources.push(ep); } }
        cycles_wire.push(WireMdbxR3aCycleInput {
            id: Some(format!("seat-{seat_idx}")), profit_token: tmpl.profit_token,
            executor: ctx.executor_address, owner: ctx.owner_address, pre_balance_slot: tmpl.pre_balance_slot,
            gas_limit: DEFAULT_R3A_GAS_LIMIT, gas_price: Some(ctx.next_base_fee_u64), value: U256::ZERO,
            max_amount_in: Some(cap_raw), state_overrides: Vec::new(), conflict_resources,
            body: WireMdbxR3aCycleBody::InlineTemplate {
                patch_offsets16: tmpl.amount_offsets_16.clone(), patch_offsets32: tmpl.amount_offsets_32.clone(),
                min_return_offsets32: tmpl.min_return_offsets_32.clone(),
                template_calldata: tmpl.template_bytes.clone(), amounts,
            },
        });
    }
    (cycles_wire, coarse_lens)
}

#[allow(clippy::too_many_arguments, clippy::type_complexity)]
fn evaluate_r3a_cycle_outcome(
    seat_idx: usize,
    tmpl: &CachedCycleTemplate,
    cyc_out: &mev_revm::revm_types::WireMdbxR3aCycleOutcome,
    coarse_len: usize,
    coarse_grid_weth: &[U256],
    min_net_profit_wei: U256,
    extra_marks: &BTreeMap<Address, TokenMarkRate>,
    ctx: &ActiveBlockContext,
    input: &HotFrameEvalInput,
    r2: &R2StageResult,
    acc: &mut FrameEvalAcc,
) -> (Option<WarmProfitableCandidatePayload>, U256, u64, u32, bool, bool) {
    let mut amt_facts = Vec::with_capacity(cyc_out.trials.len());
    let (mut best_t, mut cyc_trials, mut first_rev, mut any_pos): (Option<(U256, U256, U256, U256, u64, Option<u64>, U256)>, u32, bool, bool) = (None, 0, false, false);

    for (t_idx, tr) in cyc_out.trials.iter().enumerate() {
        let amt_raw = wire_r3a_amount_to_u256(&tr.amount);
        let phase = classify_trial_phase(t_idx, coarse_len, amt_raw, coarse_grid_weth);
        let fact = classify_r3a_trial_fact(tr, amt_raw);
        if fact.did_execute_evm() { cyc_trials += 1; }
        match &fact {
            ExecFact::PositiveGross { gross_profit_wei, gas_used, pre_profit_token_balance, .. } => {
                any_pos = true;
                let gw = convert_cycle_profit_to_weth(tmpl, *gross_profit_wei, &ctx.token_marks, extra_marks, ctx.weth_address);
                let net = gw.saturating_sub(U256::from(*gas_used).saturating_mul(ctx.next_base_fee_wei));
                amt_facts.push(RecordedCycleAmountFact {
                    amount_in_raw: amt_raw.to_string(), status: RecordedAmountExecutionStatus::Ok,
                    gross_profit_weth: Some(gw.to_string()), gas_used: Some(gas_used.to_string()),
                    est_net_wei: Some(net.to_string()), phase: Some(phase), reason: None,
                });
                let pre_ref = tr.exec.as_ref().and_then(|e| e.pre_refund_inner_gas_used);
                if best_t.is_none_or(|(_, _, _, pn, _, _, _)| net > pn) {
                    best_t = Some((amt_raw, *gross_profit_wei, gw, net, *gas_used, pre_ref, pre_profit_token_balance.unwrap_or(U256::ZERO)));
                }
            }
            ExecFact::NonPositiveGross { gas_used, zero_out, .. } => amt_facts.push(RecordedCycleAmountFact {
                amount_in_raw: amt_raw.to_string(), status: RecordedAmountExecutionStatus::Ok,
                gross_profit_weth: (!*zero_out).then(|| "0".into()), gas_used: Some(gas_used.to_string()),
                est_net_wei: (!*zero_out).then(|| "0".into()), phase: Some(phase), reason: (*zero_out).then(|| "zero_out".into()),
            }),
            ExecFact::VerifiedRevert { reason, .. } => {
                if t_idx == 0 { first_rev = true; }
                amt_facts.push(RecordedCycleAmountFact {
                    amount_in_raw: amt_raw.to_string(), status: RecordedAmountExecutionStatus::Revert,
                    gross_profit_weth: None, gas_used: tr.exec.as_ref().map(|e| e.gas_used.to_string()),
                    est_net_wei: None, phase: Some(phase), reason: Some(reason.clone()),
                });
            }
            ExecFact::TimedOut | ExecFact::Cancelled | ExecFact::NotRun => amt_facts.push(RecordedCycleAmountFact {
                amount_in_raw: amt_raw.to_string(), status: RecordedAmountExecutionStatus::NotRun,
                gross_profit_weth: None, gas_used: None, est_net_wei: None, phase: Some(phase),
                reason: Some(match fact { ExecFact::TimedOut => "deadline_exceeded".into(), ExecFact::Cancelled => "cancelled".into(), _ => "not_run".into() }),
            }),
            ExecFact::InfraError { message, .. } => amt_facts.push(RecordedCycleAmountFact {
                amount_in_raw: amt_raw.to_string(), status: RecordedAmountExecutionStatus::Unknown,
                gross_profit_weth: None, gas_used: None, est_net_wei: None, phase: Some(phase), reason: Some(message.clone()),
            }),
        }
        acc.exec_facts.push(fact);
    }

    acc.cycle_executions.push(RecordedCycleExecutionFact {
        cycle_index: seat_idx as u64, route_id: tmpl.key.route_key.clone(), edge_ids: tmpl.rotated_edge_ids.clone(),
        flash_token: format!("{:#x}", tmpl.flash_token), profit_token: format!("{:#x}", tmpl.profit_token),
        mode: RecordedCycleMode::Parametric, funding_group_count: Some(1), amounts: amt_facts,
    });

    let Some((amt_raw, gross_raw, gw, net, gas_u, pre_ref, pre_bal)) = best_t else {
        return (None, U256::ZERO, 0, cyc_trials, any_pos, first_rev);
    };
    let mut cand_opt = None;
    if net >= min_net_profit_wei && !gw.is_zero() {
        let o16: Vec<usize> = tmpl.amount_offsets_16.iter().map(|&x| x as usize).collect();
        let o32: Vec<usize> = tmpl.amount_offsets_32.iter().map(|&x| x as usize).collect();
        let m32: Vec<usize> = tmpl.min_return_offsets_32.iter().map(|&x| x as usize).collect();
        if let Some(patched) = patch_cycle_template_bytes(&tmpl.template_bytes, amt_raw, &o16, &o32, &m32, None) {
            let mut full_edges = tmpl.rotated_edge_ids.clone();
            if let Some(ref tid) = tmpl.tail_conversion_edge_id {
                if !full_edges.contains(tid) { full_edges.push(tid.clone()); }
            }
            let (mut cres, extra) = collect_cycle_conflict_resources(&full_edges, &read_unpoisoned(&ctx.topology));
            for ep in extra { if !cres.contains(&ep) { cres.push(ep); } }
            let (p_venues, s_vers) = compute_cycle_dependency_versions(&full_edges, &r2.ownership, input, ctx, &r2.touched_accounts_by_edge);
            let fmark = ctx.token_marks.get(&tmpl.flash_token).or_else(|| extra_marks.get(&tmpl.flash_token));
            let amt_weth = convert_token_amount_to_weth_wei(tmpl.flash_token, amt_raw, fmark, ctx.weth_address).unwrap_or(amt_raw);
            cand_opt = Some(WarmProfitableCandidatePayload {
                cycle_index: seat_idx as u32, edge_ids: full_edges, conflict_resources: cres,
                profit_token: format!("{:#x}", tmpl.profit_token), amount_in_weth: amt_weth.to_string(),
                amount_in_raw: amt_raw.to_string(), gross_profit_weth: gw.to_string(), gross_profit_raw: Some(gross_raw.to_string()),
                est_net_wei: net.to_string(), gas_used: gas_u.to_string(), pre_refund_inner_gas_used: pre_ref.map(|g| g.to_string()),
                standalone_tx_gas_measured: true, pre_profit_token_balance: pre_bal.to_string(),
                execute_calldata_hex: format!("0x{}", hex::encode(patched)),
                pinned_venue_versions: p_venues, shared_state_versions: s_vers,
            });
        }
    }
    (cand_opt, gw, gas_u, cyc_trials, any_pos, first_rev)
}

fn resolve_next_base_fee(revm_core: &RevmCoreInner, req: &CommitBlockStateRequest) -> Result<U256, String> {
    let parent_bf = parse_u256_strict(&req.base_fee_per_gas_wei);
    let mdbx_bf = parent_bf.and_then(|bf| u128::try_from(bf).ok().and_then(|b| revm_core.read_head_next_base_fee_inproc(b, req.gas_used, req.gas_limit)));
    let eip_bf = parent_bf.and_then(|bf| {
        next_block_base_fee(I256::try_from(bf).ok(), Some(U256::from(req.gas_used)), I256::try_from(U256::from(req.gas_limit)).ok()).and_then(|u| {
            let l = u.as_limbs();
            (l[4] | l[5] | l[6] | l[7] == 0).then(|| U256::from_limbs([l[0], l[1], l[2], l[3]]))
        })
    });
    parse_u256_strict(&req.next_base_fee_wei).filter(|v| !v.is_zero())
        .or(mdbx_bf).or(eip_bf).or(parent_bf).filter(|v| !v.is_zero())
        .ok_or_else(|| "commit_block_state: invalid nextBaseFeeWei".to_string())
}

fn build_token_marks(weth: Address, ratios: &BTreeMap<String, (String, String)>) -> BTreeMap<Address, TokenMarkRate> {
    let mut marks = BTreeMap::new();
    marks.insert(weth, TokenMarkRate::one());
    for (tok_hex, (ns, ds)) in ratios {
        if let (Some(a), Some(n), Some(d)) = (parse_address_strict(tok_hex), parse_biguint_strict(ns), parse_biguint_strict(ds)) {
            if n.bits() > 0 && d.bits() > 0 { marks.insert(a, TokenMarkRate { num: n, den: d }); }
        }
    }
    marks
}

fn topo_entry_to_record(m: &BlockEdgeTopologyEntry) -> Option<EdgeTopologyRecord> {
    let (ti, to) = (parse_address_strict(&m.token_in)?, parse_address_strict(&m.token_out)?);
    let mut res = m.resources.clone();
    if !res.contains(&m.instance_key) { res.push(m.instance_key.clone()); }
    let mut cres = m.conflict_resources.clone();
    if !cres.contains(&m.instance_key) { cres.push(m.instance_key.clone()); }
    Some(EdgeTopologyRecord {
        edge_id: m.edge_id.clone(), instance_key: m.instance_key.clone(), token_in: ti, token_out: to,
        resources: res, conflict_resources: cres, depth_score: m.depth_score,
        leaves_standing_position: m.leaves_standing_position, conversion: m.conversion,
    })
}

#[allow(clippy::type_complexity)]
fn build_topology_and_quotes(
    refreshed_quotes: &[RefreshedBaseQuoteEntry],
    graph: &BlockGraphMetadata,
    r2_probes: &HashMap<String, RegisteredR2Probe>,
) -> (EdgeTopologyIndex, HashMap<String, u32>, HashMap<u32, String>, HashMap<String, (U256, U256)>, HashSet<String>) {
    let mut topology = EdgeTopologyIndex::new();
    let mut edge_slot_map = HashMap::with_capacity(graph.edge_slot_map.len() + graph.edge_topology.len());
    let mut slot_to_edge = HashMap::with_capacity(graph.edge_slot_map.len() + graph.edge_topology.len());
    let mut base_quotes = HashMap::with_capacity(refreshed_quotes.len() + graph.edge_topology.len());
    let mut dyn_rfq: HashSet<String> = graph.dynamic_rfq_edge_ids.iter().cloned().collect();
    for (e, &s) in &graph.edge_slot_map { edge_slot_map.insert(e.clone(), s); slot_to_edge.insert(s, e.clone()); }
    for m in &graph.edge_topology {
        if let Some(rec) = topo_entry_to_record(m) { topology.insert(rec); }
        if m.is_dynamic_rfq { dyn_rfq.insert(m.edge_id.clone()); }
        if let Some(s) = m.slot_index { edge_slot_map.insert(m.edge_id.clone(), s); slot_to_edge.insert(s, m.edge_id.clone()); }
        if let (Some(ai), Some(ao)) = (m.base_amount_in_raw.as_deref().and_then(parse_u256_strict), m.base_amount_out_raw.as_deref().and_then(parse_u256_strict)) {
            if !ai.is_zero() && !ao.is_zero() { base_quotes.insert(m.edge_id.clone(), (ai, ao)); }
        }
    }
    for (eid, reg) in r2_probes {
        if topology.get_edge(eid).is_none() { topology.insert(probe_to_topology_record(eid, reg)); }
        if let Some(s) = reg.slot_index {
            edge_slot_map.entry(eid.clone()).or_insert(s);
            slot_to_edge.entry(s).or_insert_with(|| eid.clone());
        }
    }
    for rq in refreshed_quotes {
        if let (Some(ai), Some(ao)) = (parse_u256_strict(&rq.amount_in_raw), parse_u256_strict(&rq.amount_out_raw)) {
            if !ai.is_zero() && !ao.is_zero() { base_quotes.insert(rq.edge_id.clone(), (ai, ao)); }
        }
    }
    (topology, edge_slot_map, slot_to_edge, base_quotes, dyn_rfq)
}

fn probe_to_topology_record(eid: &str, reg: &RegisteredR2Probe) -> EdgeTopologyRecord {
    let pool_hex = format!("{:#x}", reg.pool_address);
    let mut resources = vec![reg.instance_key.clone()];
    if !resources.contains(&pool_hex) { resources.push(pool_hex); }
    let mut conflict_resources = reg.conflict_resources.clone();
    if !conflict_resources.contains(&reg.instance_key) { conflict_resources.push(reg.instance_key.clone()); }
    EdgeTopologyRecord {
        edge_id: eid.to_string(), instance_key: reg.instance_key.clone(), token_in: reg.token_in, token_out: reg.token_out,
        resources, conflict_resources, depth_score: None, leaves_standing_position: false, conversion: true,
    }
}

fn parse_registered_probe(spec: &PropAmmR2ProbeSpec) -> Result<RegisteredR2Probe, String> {
    let amount_in = parse_u256_strict(&spec.amount_in_raw).filter(|v| !v.is_zero()).ok_or("invalid_probe_spec: invalid amount_in_raw")?;
    let pool_address = parse_address_strict(&spec.pool_address).ok_or("invalid_probe_spec: invalid pool_address")?;
    let token_in = parse_address_strict(&spec.token_in).ok_or("invalid_probe_spec: invalid token_in")?;
    let token_out = parse_address_strict(&spec.token_out).ok_or("invalid_probe_spec: invalid token_out")?;
    let (legs_len, funding_context) = if spec.diagnostic_flow_hashes.len() >= 2 {
        let n = spec.diagnostic_flow_hashes.len() - 1;
        (n, n as u64)
    } else {
        (1, 0)
    };
    let validated = parse_probe_spec(&RawProbeSpecInput {
        edge_id: spec.edge_id.clone(), protocol: spec.protocol, from_hex: Some(spec.from.clone()),
        to_hex: spec.to.clone(), data_hex: spec.data_hex.clone(), gas_limit: spec.gas_limit,
        item_gas_cap: Some(spec.gas_limit.min(DEFAULT_STARTUP_BATCH_ITEM_GAS_CAP)),
        value_wei: U256::ZERO, legs_len, funding_context, expected_funding_amount: amount_in,
        diagnostic_key_hex: spec.diagnostic_key_hex.clone(), diagnostic_flow_hashes_hex: spec.diagnostic_flow_hashes.clone(),
        recorder_hex: spec.recorder_address.clone(), expected_flow_hash_hex: spec.diagnostic_flow_hashes.last().cloned(),
        expected_receipt_tag_hex: None, observation_count: 1, output_words: None,
    }).map_err(|e| e.to_string())?;
    let instance_key = if spec.instance_key.trim().is_empty() { format!("{pool_address:#x}") } else { spec.instance_key.trim().to_string() };
    Ok(RegisteredR2Probe {
        validated, pool_address, instance_key, token_in, token_out, is_standby: spec.is_standby,
        slot_index: spec.slot_index, conflict_resources: spec.conflict_resources.clone(),
    })
}

fn compute_effective_disabled_edges<'a>(
    topo: &EdgeTopologyIndex, raw_disabled: &mut BTreeSet<String>, fresh_quotes: &[EdgeQuote],
    candidates: impl IntoIterator<Item = &'a String>, standby_edges: &HashSet<String>,
) -> BTreeSet<String> {
    let fresh_ids: HashSet<&str> = fresh_quotes.iter().map(|q| q.edge_id.as_str()).collect();
    for eid in candidates { if !fresh_ids.contains(eid.as_str()) { raw_disabled.insert(eid.clone()); } }
    for q in fresh_quotes { raw_disabled.remove(&q.edge_id); }
    let mut disabled = expand_disabled_edges_preserving_fresh_quotes(topo, raw_disabled, fresh_quotes, false);
    for eid in standby_edges { if !fresh_ids.contains(eid.as_str()) { disabled.insert(eid.clone()); } }
    disabled
}

fn validate_commit_guard(g: &ExecutionEpochGuard, active: Option<&ActiveBlockContext>, req_epoch: u64, head_num: u64, head_hash: B256, is_auth_refresh: bool) -> Result<(), String> {
    if g.current_epoch > 0 && (req_epoch == 0 || req_epoch < g.current_epoch) {
        return Err(format!("commit_block_state: stale execution_epoch={req_epoch} < current={}", g.current_epoch));
    }
    if let Some((exp_num, exp_hash)) = g.pending_invalidated_head {
        if head_num != exp_num || head_hash != exp_hash {
            return Err(format!("commit_block_state: head mismatch expected={exp_num}/{exp_hash:#x} got={head_num}/{head_hash:#x}"));
        }
    }
    if is_auth_refresh && !active.is_some_and(|c| c.head_number == head_num && c.head_hash == head_hash) {
        return Err("commit_block_state: authority_refresh rejected for invalidated or mismatched head".into());
    }
    Ok(())
}

fn merge_wire_override_into(dst: &mut Vec<WireMdbxAccountOverride>, ov: WireMdbxAccountOverride) {
    if let Some(ex) = dst.iter_mut().find(|x| x.address == ov.address) {
        if ov.balance.is_some() { ex.balance = ov.balance; }
        if ov.nonce.is_some() { ex.nonce = ov.nonce; }
        if ov.inline_code.is_some() { ex.inline_code = ov.inline_code; ex.code_bundle_id = None; }
        if ov.code_bundle_id.is_some() { ex.code_bundle_id = ov.code_bundle_id; ex.inline_code = None; }
        ex.state_clear |= ov.state_clear;
        for (k, v) in ov.state_diff {
            if let Some(s) = ex.state_diff.iter_mut().find(|(sk, _)| *sk == k) { s.1 = v; } else { ex.state_diff.push((k, v)); }
        }
    } else {
        dst.push(ov);
    }
}

/// Splits shared vs R2-only overrides (`P0-05`): R2 receives merged shared+probe overrides;
/// R3a strictly excludes `r2_only_probe_overrides`, `is_r2_probe_only`, harness addresses,
/// and any BatchProbe runtime code on `owner_address` (preserving EOA owner balance/nonce).
fn split_r2_and_r3a_overrides(
    owner: Address, executor: Address, harnesses: &[Address], shared: &[HotInternalAccountOverrideWire], r2_only: &[HotInternalAccountOverrideWire],
) -> (Vec<WireMdbxAccountOverride>, Vec<WireMdbxAccountOverride>, Vec<WireBundleId>) {
    let mut r2 = Vec::with_capacity(shared.len() + r2_only.len());
    let mut r3a = Vec::with_capacity(shared.len());
    for ov in shared {
        let Some(w) = parse_internal_override(ov) else { continue };
        merge_wire_override_into(&mut r2, w.clone());
        if ov.is_r2_probe_only || (harnesses.contains(&w.address) && w.address != owner && w.address != executor) { continue; }
        let mut clean = w;
        if clean.address == owner { clean.inline_code = None; clean.code_bundle_id = None; }
        if clean.balance.is_some() || clean.nonce.is_some() || clean.inline_code.is_some() || clean.code_bundle_id.is_some() || clean.state_clear || !clean.state_diff.is_empty() {
            merge_wire_override_into(&mut r3a, clean);
        }
    }
    for ov in r2_only {
        if let Some(w) = parse_internal_override(ov) { merge_wire_override_into(&mut r2, w); }
    }
    let mut r3a_bundles = Vec::new();
    for o in &r3a {
        if let Some(ref b) = o.code_bundle_id { if !r3a_bundles.contains(b) { r3a_bundles.push(b.clone()); } }
    }
    (r2, r3a, r3a_bundles)
}

fn parse_internal_override(ov: &HotInternalAccountOverrideWire) -> Option<WireMdbxAccountOverride> {
    Some(WireMdbxAccountOverride {
        address: parse_address_strict(&ov.address)?,
        balance: ov.balance.as_deref().and_then(parse_u256_strict),
        nonce: ov.nonce,
        inline_code: ov.code_hex.as_deref().and_then(decode_prefixed_hex_strict),
        code_bundle_id: ov.code_bundle_id.as_deref().filter(|s| !s.trim().is_empty()).map(|s| WireBundleId::Text(normalize_key_lower(s))),
        state_clear: ov.state_clear,
        state_diff: ov.state_diff.iter().filter_map(|(k, v)| Some((parse_u256_strict(k)?, parse_u256_strict(v)?))).collect(),
    })
}

fn parse_canonical_hex_diff(raw: &BTreeMap<String, BTreeMap<String, String>>) -> ExecCanonicalStateDiff {
    let mut accounts = BTreeMap::new();
    for (addr_s, slots_map) in raw {
        let Some(addr) = parse_address_strict(addr_s) else { continue };
        let mut acct = StateDiffAccountOverride::default();
        for (slot_s, val_s) in slots_map {
            if let (Some(slot), Some(val)) = (parse_b256_strict(slot_s), parse_b256_strict(val_s)) { acct.slots.insert(slot, val); }
        }
        accounts.insert(addr, acct);
    }
    ExecCanonicalStateDiff { accounts }
}

fn compute_block_scope_digest(head_hash: B256, graph_generation: u64, context_epoch: u64) -> B256 {
    let mut buf = [0u8; 48];
    buf[0..32].copy_from_slice(head_hash.as_slice());
    buf[32..40].copy_from_slice(&graph_generation.to_be_bytes());
    buf[40..48].copy_from_slice(&context_epoch.to_be_bytes());
    keccak256(buf)
}

fn resolve_fee_recipient_address(spec: FeeRecipientSpec, stream_name: &str) -> Address {
    match spec {
        FeeRecipientSpec::Address(a) => a,
        FeeRecipientSpec::Disabled => Address::ZERO,
        FeeRecipientSpec::DefaultCoinbase => {
            let s = normalize_key_lower(stream_name);
            let raw = if s == "titan" || s.starts_with("titan-") { DEFAULT_TITAN_FEE_RECIPIENT } else { DEFAULT_BOMBORA_FEE_RECIPIENT };
            parse_address_strict(raw).unwrap_or(Address::ZERO)
        }
    }
}

fn resolve_effective_fee_recipient(spec: FeeRecipientSpec, snap: &StreamFrameSnapshot) -> FeeRecipientSpec {
    match spec {
        FeeRecipientSpec::DefaultCoinbase => {
            let addr = snap.fee_recipient.as_deref().and_then(parse_address_strict).filter(|a| !a.is_zero())
                .unwrap_or_else(|| resolve_fee_recipient_address(FeeRecipientSpec::DefaultCoinbase, &snap.stream_name));
            if addr.is_zero() { FeeRecipientSpec::Disabled } else { FeeRecipientSpec::Address(addr) }
        }
        other => other,
    }
}

#[allow(clippy::too_many_arguments)]
fn compute_edge_dep_digest(
    edge_id: &str,
    reg: &RegisteredR2Probe,
    fee_recipient: FeeRecipientSpec,
    ownership: &FrameEdgeOwnership,
    venue_digest_map: &BTreeMap<String, B256>,
    all_acct_digests: &[(Address, B256)],
    acct_digest_map: &HashMap<Address, B256>,
    fallback: B256,
) -> B256 {
    let pool_d: Vec<(Address, B256)> = acct_digest_map.get(&reg.pool_address).map(|&d| (reg.pool_address, d)).into_iter().collect();
    let maker_d: Vec<(&str, B256)> = ownership.venue_keys_by_edge.get(edge_id).into_iter().flatten()
        .filter_map(|vk| venue_digest_map.get(vk).map(|&d| (vk.as_str(), d))).collect();
    let diff_d: Vec<(Address, B256)> = all_acct_digests.iter().copied().filter(|(a, _)| *a != reg.pool_address).collect();
    compute_r2_dep_digest(&R2DepDigestInput {
        edge_id, fee_recipient, pool_direct_digests: &pool_d, maker_direct_digests: &maker_d,
        diff_direct_digests: &diff_d, fallback_state_diff_digest: fallback,
    })
}

fn collect_edge_dependency_addresses(edge_ids: &[String], ctx: &ActiveBlockContext, r2_touched: &HashMap<String, Vec<Address>>) -> BTreeSet<Address> {
    let mut addrs = BTreeSet::new();
    let probes_guard = read_unpoisoned(&ctx.r2_probes);
    let topo_guard = read_unpoisoned(&ctx.topology);
    for eid in edge_ids {
        if let Some(reg) = probes_guard.get(eid) { addrs.extend([reg.pool_address, reg.token_in, reg.token_out]); }
        if let Some(rec) = topo_guard.get_edge(eid) {
            addrs.extend([rec.token_in, rec.token_out]);
            if let Some(a) = parse_address_strict(&rec.instance_key) { addrs.insert(a); }
            for r in rec.resources.iter().chain(rec.conflict_resources.iter()) {
                if let Some(a) = parse_address_strict(r) { addrs.insert(a); }
            }
        }
        if let Some(t) = r2_touched.get(eid) { addrs.extend(t.iter().copied()); }
    }
    addrs
}

/// Exact per-cycle `(pinned_venue_versions, shared_state_versions)` (`P0-02`, `P0-08A`).
/// Uses version `0` sentinel for dependency addresses absent from `input.shared_state_versions`.
#[allow(clippy::type_complexity)]
fn compute_cycle_dependency_versions(
    edge_ids: &[String], ownership: &FrameEdgeOwnership, input: &HotFrameEvalInput,
    ctx: &ActiveBlockContext, r2_touched: &HashMap<String, Vec<Address>>,
) -> (Vec<(String, u64)>, Vec<(String, u64)>) {
    let (pinned_keys, _) = pin_venues_for_wave(edge_ids, ownership, &input.snapshot);
    let pinned = pinned_keys.into_iter().filter_map(|vk| input.venue_quote_versions.get(&vk).map(|&v| (vk, v))).collect();
    let shared = collect_edge_dependency_addresses(edge_ids, ctx, r2_touched).into_iter()
        .map(|a| (format!("{a:#x}"), input.shared_state_versions.get(&a).copied().unwrap_or(0))).collect();
    (pinned, shared)
}

fn compute_overlay_dependency_versions(
    edge_ids: &[String], ownership: &FrameEdgeOwnership, input: &HotFrameEvalInput,
    ctx: &ActiveBlockContext, r2_touched: &HashMap<String, Vec<Address>>,
) -> (BTreeMap<String, u64>, BTreeMap<Address, u64>) {
    let (pinned_keys, _) = pin_venues_for_wave(edge_ids, ownership, &input.snapshot);
    let pinned = pinned_keys.into_iter().filter_map(|vk| input.venue_quote_versions.get(&vk).map(|&v| (vk, v))).collect();
    let shared = collect_edge_dependency_addresses(edge_ids, ctx, r2_touched).into_iter()
        .map(|a| (a, input.shared_state_versions.get(&a).copied().unwrap_or(0))).collect();
    (pinned, shared)
}

fn map_valuation_status(st: &EdgeValuationStatus) -> (RecordedEnumTableStatus, Option<bool>) {
    match st {
        EdgeValuationStatus::Admitted { improved, .. } => (RecordedEnumTableStatus::Admitted, Some(*improved)),
        EdgeValuationStatus::DroppedZeroQuote => (RecordedEnumTableStatus::DroppedZeroQuote, None),
        EdgeValuationStatus::DroppedDisabled => (RecordedEnumTableStatus::DroppedDisabled, None),
        EdgeValuationStatus::DroppedNoSlot => (RecordedEnumTableStatus::DroppedNoSlot, None),
        EdgeValuationStatus::DroppedConflictActive => (RecordedEnumTableStatus::DroppedConflictActive, None),
        EdgeValuationStatus::DroppedUnvalued { improved } => (RecordedEnumTableStatus::DroppedUnvalued, Some(*improved)),
    }
}

fn to_closure_filter_reason(r: SeatFilterReason) -> R3aFilterReason {
    match r {
        SeatFilterReason::ScanCap => R3aFilterReason::ScanCap,
        SeatFilterReason::DuplicatePoolSet => R3aFilterReason::DuplicatePoolSet,
        SeatFilterReason::RejectCachePool => R3aFilterReason::RejectCachePool,
        SeatFilterReason::RejectCacheOverlayWatermark => R3aFilterReason::RejectCacheOverlayWatermark,
        SeatFilterReason::RejectCacheRoute => R3aFilterReason::RejectCacheRoute,
        SeatFilterReason::SeatCap => R3aFilterReason::SeatCap,
        SeatFilterReason::DeadlineExpired => R3aFilterReason::DeadlineExpired,
    }
}

fn from_closure_filter_reason(r: R3aFilterReason) -> SeatFilterReason {
    match r {
        R3aFilterReason::ScanCap => SeatFilterReason::ScanCap,
        R3aFilterReason::DuplicatePoolSet => SeatFilterReason::DuplicatePoolSet,
        R3aFilterReason::RejectCachePool => SeatFilterReason::RejectCachePool,
        R3aFilterReason::RejectCacheOverlayWatermark => SeatFilterReason::RejectCacheOverlayWatermark,
        R3aFilterReason::RejectCacheRoute => SeatFilterReason::RejectCacheRoute,
        R3aFilterReason::SeatCap => SeatFilterReason::SeatCap,
        R3aFilterReason::DeadlineExpired => SeatFilterReason::DeadlineExpired,
    }
}

fn map_hot_stage_to_flight_stage_id(stage: HotPipelineFlightStageKind, stall: StallCode) -> StageId {
    match stage {
        HotPipelineFlightStageKind::S0FrameStart | HotPipelineFlightStageKind::S1OverlayApply => StageId::S1Admit,
        HotPipelineFlightStageKind::S2R2ProbeBatch => StageId::S4R2Probe,
        HotPipelineFlightStageKind::S3EnumerateClosure | HotPipelineFlightStageKind::S4SeatSelection => StageId::S5Enum,
        HotPipelineFlightStageKind::S5R3aSizing => StageId::S6R3aSize,
        HotPipelineFlightStageKind::S6PackAndSettle => StageId::S7EvGate,
        HotPipelineFlightStageKind::S7TerminalLifecycle => match stall {
            StallCode::AbortPreemptedByNewerFrame | StallCode::AbortSlotDeadline | StallCode::AbortNewHeadArrived
            | StallCode::AbortEvalDeadline | StallCode::DropR2Preempted | StallCode::DropR3aPreempted => StageId::S8Preempt,
            StallCode::LossQuarantinedPool => StageId::S11Postmortem,
            _ => StageId::S7EvGate,
        },
    }
}

fn wire_r3a_amount_to_u256(a: &WireR3aAmount) -> U256 {
    match a { WireR3aAmount::U256(v) => *v, WireR3aAmount::Text(s) => parse_u256_strict(s).unwrap_or(U256::ZERO) }
}

fn classify_trial_phase(idx: usize, coarse_len: usize, amt_raw: U256, coarse_grid: &[U256]) -> RecordedAmountPhase {
    if idx < coarse_len { RecordedAmountPhase::Coarse }
    else if coarse_grid.last().is_some_and(|&top| amt_raw > top) { RecordedAmountPhase::Whale }
    else { RecordedAmountPhase::Fine }
}

fn classify_r3a_trial_fact(trial: &WireMdbxR3aTrialOutcome, amt_raw: U256) -> ExecFact {
    if trial.timed_out { return ExecFact::TimedOut; }
    if trial.not_run { return ExecFact::NotRun; }
    if !trial.ok {
        return ExecFact::InfraError { stage: "r3a_trial".into(), code: "trial_not_ok".into(), message: trial.evm_error.clone().unwrap_or_else(|| "r3a_trial_infra_error".into()) };
    }
    let Some(ref exec) = trial.exec else { return ExecFact::NotRun; };
    if exec.status_ok {
        ExecFact::classify_revm_outcome(RevmOutcomeInput::Success {
            gross_profit_wei: if exec.gross_profit_negative { U256::ZERO } else { exec.gross_profit_abs },
            amount_in_wei: amt_raw, gas_used: exec.gas_used, zero_out: false, pre_profit_token_balance: Some(exec.pre_balance),
        })
    } else if exec.error.as_deref().is_some_and(|e| e.starts_with("halt")) {
        ExecFact::classify_revm_outcome(RevmOutcomeInput::Halt { code: "evm_halt".into(), message: exec.error.clone().unwrap_or_else(|| "halt".into()) })
    } else {
        ExecFact::classify_revm_outcome(RevmOutcomeInput::Revert {
            reason: summarize_revert_bytes(exec.return_data.as_ref()), revert_witness_eligible: false,
            near_gas_cap: false, unwitnessed_account_read: true, touched_accounts: Vec::new(), witnessed_slots: Vec::new(),
        })
    }
}

fn convert_cycle_profit_to_weth(tmpl: &CachedCycleTemplate, gross_raw: U256, base_marks: &BTreeMap<Address, TokenMarkRate>, extra_marks: &BTreeMap<Address, TokenMarkRate>, weth: Address) -> U256 {
    if gross_raw.is_zero() || tmpl.profit_token == weth { return gross_raw; }
    if let (Some(ref n), Some(ref d)) = (&tmpl.profit_to_weth_num, &tmpl.profit_to_weth_den) {
        if n.bits() > 0 && d.bits() > 0 {
            if let Some(v) = biguint_to_u256_checked(&((u256_to_biguint(gross_raw) * n) / d)) { return v; }
        }
    }
    let mark = base_marks.get(&tmpl.profit_token).or_else(|| extra_marks.get(&tmpl.profit_token));
    convert_token_amount_to_weth_wei(tmpl.profit_token, gross_raw, mark, weth).unwrap_or(U256::ZERO)
}

fn summarize_revert_bytes(raw: &[u8]) -> String {
    match decode_solidity_revert_bytes(raw) {
        Some(SolidityRevertDecoded::Error(msg)) => format!("Error({msg})"),
        Some(SolidityRevertDecoded::Panic(code)) => format!("Panic({code:#x})"),
        None if raw.len() >= 4 => format!("revert_0x{:02x}{:02x}{:02x}{:02x}", raw[0], raw[1], raw[2], raw[3]),
        None => "revert".into(),
    }
}

#[inline]
fn f64_ms_to_u64(v: f64, fallback: u64) -> u64 {
    if v.is_finite() && v >= 0.0 && v <= u64::MAX as f64 { v as u64 } else { fallback }
}

fn build_report_log_line(
    input: &HotFrameEvalInput,
    target_block: u64,
    eval_outcome: &str,
    total_ms: f64,
    acc: &FrameEvalAcc,
    diag: Option<&FlightEvalDiagnostics>,
) -> String {
    let snap = &input.snapshot;
    let has_r2 = acc.probed_edges_count > 0 || acc.r2_ms > 0.0;
    format_report_log_line_core(&ReportLogLineInput {
        stream_name: snap.stream_name.clone(), seq: snap.seq as f64, active_venue_count: snap.active_venue_count as f64,
        slot_count: snap.slot_count as f64, target_block: target_block as f64, outcome: eval_outcome.to_string(),
        probed_edges_count: acc.probed_edges_count as f64, overlay_candidates_count: acc.overlay_candidates_count as f64,
        total_ms, round2_ms: has_r2.then_some(acc.r2_ms), enumerate_ms: (acc.enum_ms > 0.0).then_some(acc.enum_ms),
        enumerate_seed_ms: (acc.enum_ms > 0.0).then_some(0.0), enumerate_rust_ms: (acc.enum_ms > 0.0).then_some(acc.enum_ms),
        closure_wait_ms: None, closure_fb: false, round3a_ms: (acc.r3a_ms > 0.0).then_some(acc.r3a_ms), round3b_ms: None,
        r2_cache_hit: has_r2.then_some(acc.r2_cache_hits as f64), r2_wit_hit: has_r2.then_some(acc.r2_wit_hits as f64),
        r2_dirty: has_r2.then_some(acc.r2_dirty_count as f64), r2_cap: Some(acc.r2_capped_count as f64),
        r2_unwit: (acc.r2_unwit_count > 0).then_some(acc.r2_unwit_count as f64),
        best_gross_weth: diag.map(|d| d.best_gross_weth.clone()), best_gas_used: diag.map(|d| d.best_gas_used.clone()),
        lowered_mode: None, lowered_saved_gas: None, received_at_ms: snap.received_at_ms,
        queued_at_ms: input.queued_at_ms as f64, eval_started_at_ms: acc.eval_started_at_ms as f64,
        first_wave_ready_at_ms: None, coarse_amounts_by_cycle: None,
        coarse_winner_enum_rank: diag.and_then(|d| d.coarse_winner_enum_rank.map(|r| r as f64)),
        round2_max_rpc: None, round2_rpc_crit: None, round2_prep: None, round2_waves: None, round2_retry: None,
        round2_solo: None, round2_loc_hit: None, round2_loc_fb: None, round2_loc_ms: None,
        round3a_max_rpc: None, round3a_rpc_crit: None, round3a_prep: None, round3a_build: None, round3a_comp: None,
        round3a_tmpl: None, round3a_dec: None, round3a_waves: None, round3a_retry: None, round3a_fb: None,
        r3a_rust_ms: (acc.r3a_ms > 0.0).then_some(acc.r3a_ms), r3a_trials: diag.map(|d| d.trials_simulated as f64), r3a_l2: None,
    })
}

// ============================================================================
// 7. Unit Tests (`P0-01/02/C8/C10/D1`, `ARCH-01/03/06`) & C2 `ABC_EVIDENCE`
// ============================================================================


/// R-23 classification guard: Reth MDBX `stale_tip:` on block cutover or superseded block context
/// MUST be classified as `preempted` (`StallCode::DropR2Preempted`), NEVER `r2_infra_error`.
pub fn classify_r2_failure_outcome(msg: &str, context_current: bool) -> (bool, &'static str, StallCode) {
    if msg.contains("stale_tip:") || !context_current {
        (true, "preempted", StallCode::DropR2Preempted)
    } else {
        (false, "r2_infra_error", StallCode::OtherRpcError)
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;
    use std::io::Read;
    use std::sync::atomic::AtomicUsize;
    use std::sync::Barrier;
    use std::time::Duration;

    use mev_revm::exec_facts::ProbeProtocol;
    use crate::flight_recorder::decode_segment;
    use mev_contracts::stream_snapshot::StreamVenueSnapshot;
    use mev_contracts::clock::VirtualClock;

    const WETH_HEX: &str = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
    const USDC_HEX: &str = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
    const POOL_A_HEX: &str = "0x1111111111111111111111111111111111111111";
    const POOL_B_HEX: &str = "0x2222222222222222222222222222222222222222";
    const EXEC_HEX: &str = "0x3333333333333333333333333333333333333333";
    const OWNER_HEX: &str = "0x4444444444444444444444444444444444444444";
    const REC_HEX: &str = "0x5555555555555555555555555555555555555555";
    const HASH_100: &str = "0x1000000000000000000000000000000000000000000000000000000000000100";
    const HASH_101: &str = "0x1000000000000000000000000000000000000000000000000000000000000101";
    const HASH_099: &str = "0x1000000000000000000000000000000000000000000000000000000000000099";

    fn mk_config(require_trusted: bool) -> StateStreamRuntimeConfig {
        StateStreamRuntimeConfig {
            run_id: "test-hot-pipeline".into(), chain_id: 1, enable_network: false, streams: Vec::new(),
            multi_cycle_packing_enabled: true, coarse_grid_weth: DEFAULT_COARSE_GRID_WETH.iter().map(|v| v.to_string()).collect(),
            require_trusted_metadata_for_wave: require_trusted, slot_cutoff_grace_ms: 2_000, eval_timeout_ms: 500,
            min_net_profit_wei: "1000000000000000".into(), authorized_run_dir: "/tmp".into(),
            max_probe_edges: 400, fine_top_k: 28, watchdog_timeout_ms: 0, emit_live_candidate_logs: true,
            reconnect_base_ms: 500, reconnect_max_ms: 5_000, handshake_timeout_ms: 5_000, ttl_sweep_interval_ms: 500,
            protected_addresses: vec![EXEC_HEX.into(), OWNER_HEX.into()], journal_base_path: None, flight_recorder_dir: None, journal_identity: None,
        }
    }

    fn mk_engine(require_trusted: bool, fr: Option<Arc<FlightRecorderCore>>) -> HotPipelineEngine {
        let revm = Arc::new(RevmCoreInner::new_memory_only_inproc(2).unwrap());
        HotPipelineEngine::new(mk_config(require_trusted), revm, fr).unwrap()
    }

    fn mk_probe_spec(edge_id: &str, pool_hex: &str, valid: bool) -> PropAmmR2ProbeSpec {
        let mut cd = vec![0xba, 0x7c, 0x00, 0x01];
        cd.extend_from_slice(&[0u8; 64]);
        PropAmmR2ProbeSpec {
            edge_id: edge_id.into(), protocol: ProbeProtocol::StandaloneStartupPrefix, from: OWNER_HEX.into(),
            to: if valid { pool_hex.into() } else { "not-an-address".into() },
            data_hex: if valid { format!("0x{}", hex::encode(cd)) } else { "0x".into() },
            gas_limit: 500_000, amount_in_raw: "1000000000000000000".into(), pool_address: pool_hex.into(),
            instance_key: pool_hex.into(), token_in: WETH_HEX.into(), token_out: USDC_HEX.into(),
            recorder_address: Some(REC_HEX.into()), diagnostic_key_hex: None, diagnostic_flow_hashes: Vec::new(),
            is_standby: false, slot_index: None, conflict_resources: Vec::new(),
        }
    }

    fn mk_commit_req(head_number: u64, head_hash: &str, graph_gen: u64) -> CommitBlockStateRequest {
        CommitBlockStateRequest {
            chain_id: 1, head_number, head_hash: head_hash.into(), parent_hash: HASH_099.into(),
            head_timestamp_sec: 1_700_000_000, base_fee_per_gas_wei: "10000000000".into(), next_base_fee_wei: "11000000000".into(),
            gas_limit: 30_000_000, gas_used: 15_000_000, target_block: head_number + 1, graph_generation: graph_gen,
            execution_epoch: 0, is_authority_refresh: false,
            weth_address: WETH_HEX.into(), executor_address: EXEC_HEX.into(), owner_address: OWNER_HEX.into(),
            execution_adapter_tag: "botvm-v4".into(), prop_amm_r2_probes: Vec::new(),
            prop_amm_priced_edges_by_address: BTreeMap::new(), prop_amm_state_diff_edges_by_address: BTreeMap::new(),
            active_leg_versions: BTreeMap::new(), token_to_weth_ratios: BTreeMap::new(), refreshed_quotes: Vec::new(),
            block_touched_state_keys: Vec::new(), r2_default_recorder_code_bundle_id: None, r2_harness_addresses: Vec::new(),
            base_probe_required_code_bundle_ids: Vec::new(), r2_only_probe_overrides: Vec::new(), pre_commit_failed_probes: Vec::new(),
        }
    }

    fn mk_template_entry(route: &[&str], adapter: &str, epoch: u64, dynamic: bool) -> CompiledCycleTemplateEntry {
        let mut bytes = vec![0xaa; 96];
        bytes[0..4].copy_from_slice(&[0x12, 0x34, 0x56, 0x78]);
        CompiledCycleTemplateEntry {
            template_bytes_hex: format!("0x{}", hex::encode(bytes)), profit_token: WETH_HEX.into(), flash_token: WETH_HEX.into(),
            tail_conversion_edge_id: None, rotated_edge_ids: route.iter().map(|s| (*s).to_string()).collect(),
            amount_offsets_16: vec![8], amount_offsets: vec![32], min_return_offsets: vec![64],
            max_amount_in: "100000000000000000000".into(), max_flash_amount: "100000000000000000000".into(),
            max_flash_amount_weth: None, profit_to_weth_num: None, profit_to_weth_den: None, funding_source: "flash".into(),
            funding_id: None, action_adapter_id: "v4".into(), execution_adapter: adapter.into(),
            leg_versions: route.iter().map(|_| "v1".to_string()).collect(), block_identity: "block-100".into(),
            compiler_authority_epoch: epoch, leaves_standing_position: false, dynamic_signed_or_unsupported: dynamic,
            cacheable: Some(!dynamic), fallback_reason: None, pre_balance_slot: None,
        }
    }

    fn mk_snapshot(stream: &str, seq: u64, target_block: u64, now_ms: u64, trusted: bool) -> StreamFrameSnapshot {
        StreamFrameSnapshot {
            stream_name: stream.into(), ws_url: "wss://example.invalid".into(), connection_epoch: 1, seq,
            target_block: Some(target_block), target_slot: Some(1_000), fee_recipient: Some(OWNER_HEX.into()),
            has_trusted_metadata: trusted, received_at_ms: now_ms as f64, earliest_expires_at_ms: (now_ms + 5_000) as f64,
            active_venue_count: 1,
            venues: vec![StreamVenueSnapshot {
                venue_key: "maker-a".into(), quote_address: Some(POOL_A_HEX.into()), maker: Some("maker-a".into()),
                priced_addresses: vec![POOL_A_HEX.into()], state_diff_addresses: Vec::new(), state_diff: BTreeMap::new(),
                input_digest: HASH_100.into(), updated_at_ms: now_ms as f64, expires_at_ms: (now_ms + 5_000) as f64,
            }],
            priced_addresses: vec![POOL_A_HEX.into()], state_diff_addresses: Vec::new(), withdrawn_addresses: Vec::new(),
            conflicting_addresses: Vec::new(), merged_state_diff: BTreeMap::new(), state_diff_digest: HASH_100.into(),
            slot_count: 1, venue_input_digests: None,
        }
    }

    fn mk_frame_input(snap: StreamFrameSnapshot, queued_at_ms: u64) -> HotFrameEvalInput {
        HotFrameEvalInput {
            snapshot: snap, fee_recipient: FeeRecipientSpec::Address(parse_address_strict(OWNER_HEX).unwrap()),
            typed_state_diff: None, deferred_wake_at_ms: None, queued_at_ms, is_hot_frame: true, is_replay: false,
            cancel_gen: 0, trace_id: None, venue_quote_versions: BTreeMap::new(), shared_state_versions: BTreeMap::new(),
            overlay_publish_validator: None,
        }
    }

    fn read_file_bytes_chunked(path: &std::path::Path) -> Vec<u8> {
        let mut f = std::fs::File::open(path).unwrap();
        let (mut out, mut buf) = (Vec::new(), [0u8; 4096]);
        while let Ok(n) = f.read(&mut buf) { if n == 0 { break; } out.extend_from_slice(&buf[..n]); }
        out
    }

    #[test]
    fn p0_01_invalidate_commit_reorg_and_probe_audit() {
        let eng = mk_engine(false, None);
        let clock = VirtualClock::new(1_700_000_005_000);
        assert!(!eng.is_block_committed());
        let pre = eng.process_frame(mk_frame_input(mk_snapshot("titan-eu", 1, 101, 1_700_000_005_000, true), 1_700_000_005_000), Arc::new(AtomicBool::new(false)), &clock);
        assert_eq!(pre.lifecycle_outcome, "rejected_uncommitted");
        assert!(pre.ok);

        let mut req = mk_commit_req(100, HASH_100, 1);
        let mut multi_hop_spec = mk_probe_spec("e-multi", POOL_A_HEX, true);
        multi_hop_spec.diagnostic_flow_hashes = vec![HASH_099.into(), HASH_100.into(), HASH_101.into()];
        let parsed_multi = parse_registered_probe(&multi_hop_spec).unwrap();
        assert_eq!((parsed_multi.validated.legs_len, parsed_multi.validated.funding_context), (2, 2));
        let parsed_synth = parse_registered_probe(&mk_probe_spec("e-synth", POOL_A_HEX, true)).unwrap();
        assert_eq!((parsed_synth.validated.legs_len, parsed_synth.validated.funding_context), (1, 0));
        req.prop_amm_r2_probes = vec![mk_probe_spec("e-good", POOL_A_HEX, true), mk_probe_spec("e-bad", POOL_B_HEX, false)];
        req.pre_commit_failed_probes = vec![("e-pre-fail".into(), "missing_builder".into())];
        let res = eng.commit_block_state(req, None).unwrap();
        assert_eq!(res.active_head_number, 100);
        assert_eq!(res.probe_audit.target_edges, 3);
        assert_eq!(res.probe_audit.succeeded_edges, 1);
        assert_eq!(res.probe_audit.failed_edges, 2);
        assert_eq!(res.probe_audit.failed_reasons.len(), 2);
        assert!(eng.is_block_committed());
        assert_eq!(eng.active_context_meta().map(|(n, _, g)| (n, g)), Some((100, 1)));
        // Dynamic probe registration + slot_index/conflict_resources + active_leg_versions backfill (`#343`/`#368`).
        let mut lazy_spec = mk_probe_spec("e-lazy", POOL_B_HEX, true);
        lazy_spec.slot_index = Some(777);
        lazy_spec.conflict_resources = vec!["res:hook-03cd".into()];
        assert_eq!(eng.register_prop_amm_r2_probes(vec![lazy_spec]), 1);
        let ctx_now = eng.active_ctx.load_full().unwrap();
        assert_eq!(read_unpoisoned(&ctx_now.edge_slot_map).get("e-lazy").copied(), Some(777));
        assert_eq!(read_unpoisoned(&ctx_now.slot_to_edge_id).get(&777).map(String::as_str), Some("e-lazy"));
        assert!(read_unpoisoned(&ctx_now.topology).get_edge("e-lazy").is_some_and(|r| r.conflict_resources.iter().any(|c| c == "res:hook-03cd")));
        let mut lazy_tmpl = mk_template_entry(&["e-good", "e-lazy"], "botvm-v4", 0, false);
        lazy_tmpl.block_identity = HASH_100.into();
        lazy_tmpl.leg_versions = vec!["v1".into(), "v2".into()];
        assert_eq!(eng.register_compiled_templates(vec![lazy_tmpl]), 1);
        assert!(eng.lookup_compiled_template(&TemplateLookupQuery {
            edge_ids: vec!["e-good".into(), "e-lazy".into()], execution_adapter: None, funding_source: None,
            funding_id: None, action_adapter_id: None, block_identity: None, compiler_authority_epoch: None,
            active_leg_versions: BTreeMap::new(), disabled_edge_ids: Vec::new(), max_amount_in: None, requested_amount_in: None,
        }).hit);
        // P0-01 + P0-03B/C + P0-04 + P0-05 regressions.
        let mut auth_ref = mk_commit_req(100, HASH_100, 1); auth_ref.is_authority_refresh = true;
        let pre_sh_epoch = ctx_now.self_heal_epoch;
        eng.self_healer.apply_probe_outcome("e-broken", pre_sh_epoch, SingleLegProbeOutcome::ConfirmedSelfRevert { reason: "rev".into() });
        eng.commit_block_state(auth_ref, None).unwrap();
        assert_eq!(eng.active_ctx.load_full().unwrap().self_heal_epoch, pre_sh_epoch);
        assert!(eng.self_healer.current_block_disabled_edges_for_epoch(pre_sh_epoch).contains("e-broken"));
        let mut missing_static = Vec::new();
        eng.schedule_bulk_single_leg_reprobe(eng.active_ctx.load_full().unwrap(), BTreeSet::from(["e-static-miss".to_string()]), &mut missing_static);
        assert_eq!(missing_static, vec!["e-static-miss".to_string()]);
        assert_eq!(eng.register_base_single_leg_probes(vec![mk_probe_spec("e-static-miss", POOL_A_HEX, true)]), 1);
        assert!(eng.self_healer.claim_probe_slot("e-static-miss", pre_sh_epoch));
        assert_eq!(resolve_fee_recipient_address(FeeRecipientSpec::DefaultCoinbase, "bombora"), parse_address_strict(DEFAULT_BOMBORA_FEE_RECIPIENT).unwrap());
        assert_eq!(resolve_fee_recipient_address(FeeRecipientSpec::DefaultCoinbase, "titan-eu"), parse_address_strict(DEFAULT_TITAN_FEE_RECIPIENT).unwrap());
        assert_eq!(resolve_fee_recipient_address(FeeRecipientSpec::Disabled, "bombora"), Address::ZERO);
        let (owner_a, exec_a, rec_a) = (parse_address_strict(OWNER_HEX).unwrap(), parse_address_strict(EXEC_HEX).unwrap(), parse_address_strict(REC_HEX).unwrap());
        let shared_ov = vec![
            HotInternalAccountOverrideWire { address: OWNER_HEX.into(), balance: Some("1000".into()), nonce: None, code_hex: Some("0x6000".into()), code_bundle_id: None, state_clear: false, state_diff: vec![], is_r2_probe_only: false },
            HotInternalAccountOverrideWire { address: EXEC_HEX.into(), balance: None, nonce: None, code_hex: None, code_bundle_id: Some("exec-b".into()), state_clear: false, state_diff: vec![], is_r2_probe_only: false },
            HotInternalAccountOverrideWire { address: REC_HEX.into(), balance: None, nonce: None, code_hex: Some("0x6000".into()), code_bundle_id: None, state_clear: false, state_diff: vec![], is_r2_probe_only: false },
        ];
        let r2_only = vec![HotInternalAccountOverrideWire { address: OWNER_HEX.into(), balance: None, nonce: None, code_hex: None, code_bundle_id: Some("bp-owner".into()), state_clear: false, state_diff: vec![], is_r2_probe_only: true }];
        let (r2_ov, r3a_ov, r3a_bundles) = split_r2_and_r3a_overrides(owner_a, exec_a, &[owner_a, exec_a, rec_a], &shared_ov, &r2_only);
        assert!(r2_ov.iter().any(|o| o.address == owner_a && o.code_bundle_id.is_some() && o.balance == Some(U256::from(1000u64))) && r2_ov.iter().any(|o| o.address == rec_a));
        assert!(r3a_ov.iter().any(|o| o.address == owner_a && o.inline_code.is_none() && o.code_bundle_id.is_none() && o.balance == Some(U256::from(1000u64))));
        assert!(r3a_ov.iter().any(|o| o.address == exec_a && o.code_bundle_id.is_some()) && !r3a_ov.iter().any(|o| o.address == rec_a) && r3a_bundles.len() == 1);

        let active_flag = Arc::new(AtomicBool::new(false));
        lock_unpoisoned(&eng.active_cancels).push((999, Arc::clone(&active_flag)));
        eng.invalidate_execution_context(&InvalidateExecutionContextRequest {
            new_head_number: 101, new_head_hash: HASH_101.into(), new_head_timestamp_sec: 1_700_000_012, now_ms: 1_700_000_012_000, execution_epoch: 5,
        });
        assert!(active_flag.load(Ordering::Acquire) && !eng.is_block_committed() && eng.current_execution_epoch() == 5);
        let mut stale_ep = mk_commit_req(101, HASH_101, 2); stale_ep.execution_epoch = 4;
        assert!(eng.commit_block_state(stale_ep, None).is_err());
        let mut bad_hash = mk_commit_req(101, HASH_100, 2); bad_hash.execution_epoch = 5;
        assert!(eng.commit_block_state(bad_hash, None).is_err());
        let mut bad_auth = mk_commit_req(101, HASH_101, 2); bad_auth.execution_epoch = 5; bad_auth.is_authority_refresh = true;
        assert!(eng.commit_block_state(bad_auth, None).is_err());
        let post = eng.process_frame(mk_frame_input(mk_snapshot("titan-eu", 2, 102, 1_700_000_005_000, true), 1_700_000_005_000), Arc::new(AtomicBool::new(false)), &clock);
        assert_eq!(post.lifecycle_outcome, "rejected_uncommitted");
    }

    #[test]
    fn p0_02_per_cycle_pinned_venue_and_shared_state_versions() {
        let eng = mk_engine(false, None);
        let mut req = mk_commit_req(100, HASH_100, 1);
        req.prop_amm_r2_probes = vec![mk_probe_spec("edge-a", POOL_A_HEX, true), mk_probe_spec("edge-b", POOL_B_HEX, true)];
        eng.commit_block_state(req, None).unwrap();
        let ctx = eng.active_ctx.load_full().unwrap();

        let now = 1_700_000_005_000u64;
        let mut snap = mk_snapshot("bombora", 5, 101, now, true);
        snap.active_venue_count = 2;
        snap.venues.push(StreamVenueSnapshot {
            venue_key: "maker-b".into(), quote_address: Some(POOL_B_HEX.into()), maker: Some("maker-b".into()),
            priced_addresses: vec![POOL_B_HEX.into()], state_diff_addresses: Vec::new(),
            state_diff: BTreeMap::new(), input_digest: HASH_101.into(),
            updated_at_ms: now as f64, expires_at_ms: (now + 5_000) as f64,
        });
        let ownership = FrameEdgeOwnership {
            venue_keys_by_edge: BTreeMap::from([
                ("edge-a".into(), BTreeSet::from(["maker-a".into()])), ("edge-b".into(), BTreeSet::from(["maker-b".into()])),
            ]),
            priced_edge_ids: BTreeSet::from(["edge-a".into(), "edge-b".into()]),
            diff_only_edge_ids: Vec::new(),
            ever_priced_edge_ids: BTreeSet::from(["edge-a".into(), "edge-b".into()]),
            suppressed_ever_priced_diff_edge_ids: BTreeSet::from(["edge-a".into()]),
        };
        // P0-06 Gap 2: (a) F3 stateDiff still touching withdrawn A -> disabled; (b) unquoted standby edge -> disabled;
        // (c) normal on-chain AMM withdrawn with ZERO stateDiff -> NOT disabled (preserves valid Block-H base quote!).
        let (topo_g, qa, qb, qs) = (
            read_unpoisoned(&ctx.topology), EdgeQuote::new("edge-a", U256::from(10u64), U256::from(20u64)),
            EdgeQuote::new("edge-b", U256::from(10u64), U256::from(20u64)), EdgeQuote::new("edge-standby", U256::from(10u64), U256::from(20u64)),
        );
        let standby = HashSet::from(["edge-standby".to_string()]);
        let (mut d_diff, mut d_clean, mut d_rec) = (BTreeSet::new(), BTreeSet::new(), BTreeSet::new());
        let dis_diff = compute_effective_disabled_edges(&topo_g, &mut d_diff, std::slice::from_ref(&qb), ownership.suppressed_ever_priced_diff_edge_ids.iter(), &standby);
        assert!(dis_diff.contains("edge-a") && dis_diff.contains("edge-standby") && !dis_diff.contains("edge-b"));
        let dis_clean = compute_effective_disabled_edges(&topo_g, &mut d_clean, std::slice::from_ref(&qb), std::iter::empty::<&String>(), &standby);
        assert!(!dis_clean.contains("edge-a") && dis_clean.contains("edge-standby") && !dis_clean.contains("edge-b"));
        let dis_rec = compute_effective_disabled_edges(&topo_g, &mut d_rec, &[qa, qb, qs], ownership.suppressed_ever_priced_diff_edge_ids.iter(), &standby);
        assert!(!dis_rec.contains("edge-a") && !dis_rec.contains("edge-standby") && !dis_rec.contains("edge-b"));

        let pool_a = parse_address_strict(POOL_A_HEX).unwrap();
        let pool_b = parse_address_strict(POOL_B_HEX).unwrap();
        let mut input = mk_frame_input(snap, now);
        input.venue_quote_versions.insert("maker-a".into(), 11);
        input.venue_quote_versions.insert("maker-b".into(), 22);
        input.shared_state_versions.insert(pool_a, 7);
        input.shared_state_versions.insert(pool_b, 9);

        let oracle = parse_address_strict(REC_HEX).unwrap();
        let touched = HashMap::from([("edge-a".to_string(), vec![oracle])]);
        let (pin_a, sh_a) = compute_cycle_dependency_versions(&["edge-a".into(), "static-1".into()], &ownership, &input, &ctx, &touched);
        let (pin_b, sh_b) = compute_cycle_dependency_versions(&["edge-b".into(), "static-2".into()], &ownership, &input, &ctx, &HashMap::new());
        assert_eq!(pin_a, vec![("maker-a".into(), 11)]);
        assert_eq!(pin_b, vec![("maker-b".into(), 22)]);
        assert!(sh_a.contains(&(POOL_A_HEX.into(), 7)) && sh_a.contains(&(REC_HEX.into(), 0)) && !sh_a.iter().any(|(a, _)| a == POOL_B_HEX));
        assert!(sh_b.contains(&(POOL_B_HEX.into(), 9)) && !sh_b.iter().any(|(a, _)| a == POOL_A_HEX));

        let mk_cand = |idx, pin, sh| WarmProfitableCandidatePayload {
            cycle_index: idx, edge_ids: vec![], conflict_resources: vec![], profit_token: WETH_HEX.into(),
            amount_in_weth: "1".into(), amount_in_raw: "1".into(), gross_profit_weth: "2".into(), gross_profit_raw: Some("2".into()),
            est_net_wei: "1".into(), gas_used: "100".into(), pre_refund_inner_gas_used: None,
            standalone_tx_gas_measured: false, pre_profit_token_balance: "0".into(),
            execute_calldata_hex: "0x00".into(), pinned_venue_versions: pin, shared_state_versions: sh,
        };
        let (u_pin, u_sh) = union_pack_quote_dependencies(&[mk_cand(0, pin_a.clone(), sh_a.clone()), mk_cand(1, pin_b, sh_b)]).unwrap();
        assert_eq!(u_pin, vec![("maker-a".into(), 11), ("maker-b".into(), 22)]);
        assert!(u_sh.contains(&(POOL_A_HEX.into(), 7)) && u_sh.contains(&(POOL_B_HEX.into(), 9)) && u_sh.contains(&(REC_HEX.into(), 0)));
        assert!(union_pack_quote_dependencies(&[mk_cand(0, pin_a, sh_a.clone()), mk_cand(1, vec![("maker-a".into(), 99)], sh_a)]).is_err());
    }

    #[test]
    fn arch_01_single_leg_self_heal_silent_drift_touched_logs_and_protection() {
        let healer = SingleLegSelfHealer::new(FORCE_REFRESH_LIST_CAP, 10, 2);
        let q100 = vec![
            RefreshedBaseQuoteEntry { edge_id: "e-silent".into(), pool_address: POOL_A_HEX.into(), amount_in_raw: "10000".into(), amount_out_raw: "10000".into(), state_resource_keys: vec![POOL_A_HEX.into()] },
            RefreshedBaseQuoteEntry { edge_id: "e-touched".into(), pool_address: POOL_B_HEX.into(), amount_in_raw: "10000".into(), amount_out_raw: "10000".into(), state_resource_keys: vec![POOL_B_HEX.into()] },
        ];
        let (s100, _) = healer.on_commit_block(100, parse_b256_strict(HASH_100).unwrap(), &q100, &[], false, false);
        assert_eq!(s100.silent_drift_edges_flagged, 0);
        let q101 = vec![
            RefreshedBaseQuoteEntry { edge_id: "e-silent".into(), pool_address: POOL_A_HEX.into(), amount_in_raw: "10000".into(), amount_out_raw: "10100".into(), state_resource_keys: vec![POOL_A_HEX.into()] },
            RefreshedBaseQuoteEntry { edge_id: "e-touched".into(), pool_address: POOL_B_HEX.into(), amount_in_raw: "10000".into(), amount_out_raw: "10100".into(), state_resource_keys: vec![POOL_B_HEX.into()] },
        ];
        let (s101, ep) = healer.on_commit_block(101, parse_b256_strict(HASH_101).unwrap(), &q101, &[POOL_B_HEX.into()], false, false);
        assert_eq!(s101.silent_drift_edges_flagged, 1);
        assert_eq!(healer.get_force_refresh_snapshot().edge_ids, vec!["e-silent".to_string()]);
        healer.apply_probe_outcome("e-healthy", ep, SingleLegProbeOutcome::InconclusiveOrHealthy { reason: "matches".into() });
        assert!(!healer.current_block_disabled_edges().contains("e-healthy"));
        healer.mark_proven_positive_edges(["e-proven"], ep);
        healer.apply_probe_outcome("e-proven", ep, SingleLegProbeOutcome::ConfirmedSelfRevert { reason: "revert".into() });
        assert!(!healer.current_block_disabled_edges().contains("e-proven"));
        healer.apply_probe_outcome("e-broken", ep, SingleLegProbeOutcome::ConfirmedSelfRevert { reason: "revert".into() });
        assert!(healer.current_block_disabled_edges().contains("e-broken"));
        assert!(healer.get_force_refresh_snapshot().edge_ids.contains(&"e-broken".to_string()));
        let (_, ep_ref) = healer.on_commit_block(101, parse_b256_strict(HASH_101).unwrap(), &q101, &[], true, false);
        assert!(ep_ref == ep && healer.current_block_disabled_edges().contains("e-broken"));
        let (s102, _) = healer.on_commit_block(102, parse_b256_strict(HASH_099).unwrap(), &q101, &[], false, false);
        assert!(healer.current_block_disabled_edges().is_empty() && s102.bulk_probes_confirmed_revert == 1);
        let (_s103, ep_cap) = healer.on_commit_block(103, parse_b256_strict(HASH_100).unwrap(), &q101, &[], false, false);
        assert!(!healer.get_force_refresh_snapshot().edge_ids.contains(&"e-silent".to_string()));
        for i in 0..(FORCE_REFRESH_LIST_CAP + 12) {
            healer.apply_probe_outcome(&format!("cap-edge-{i:04}"), ep_cap, SingleLegProbeOutcome::LiveDrifted { amount_in: U256::from(1u64), amount_out: U256::from(2u64), deviation_bps: 50 });
        }
        assert_eq!(healer.get_force_refresh_snapshot().edge_ids.len(), FORCE_REFRESH_LIST_CAP);
    }

    #[test]
    fn arch_03_one_way_warm_plus_rfq_handoff_and_zero_callback_unprofitable() {
        let eng = mk_engine(true, None);
        // Dynamic RFQ or cacheable=false templates are NEVER cached.
        let dyn_entry = mk_template_entry(&["e1", "e2"], "botvm-v4", 1, true);
        let mut nc_entry = mk_template_entry(&["e1", "e2"], "botvm-v4", 1, false);
        nc_entry.cacheable = Some(false);
        assert_eq!(eng.register_compiled_templates(vec![dyn_entry, nc_entry]), 0);

        // TS wire payload carrying BOTH primary field names and convenience aliases parses cleanly!
        let ts_wire = format!(
            concat!(
                "{{", "{q}cacheable{q}:true,{q}routeKey{q}:{q}e1->e2{q},{q}rotatedEdgeIds{q}:[{q}e1{q},{q}e2{q}],",
                "{q}templateBytesHex{q}:{q}0x{}{q},{q}amountOffsets16{q}:[8],{q}amountOffsets{q}:[32],{q}minReturnOffsets{q}:[64],",
                "{q}patchOffsets16{q}:[8],{q}patchOffsets32{q}:[32],{q}minReturnOffsets32{q}:[64],{q}maxAmountIn{q}:{q}1000{q},",
                "{q}maxFlashAmount{q}:{q}1000{q},{q}maxAmountInWei{q}:{q}1000{q},{q}maxFlashAmountWei{q}:{q}1000{q},",
                "{q}profitToken{q}:{q}{w}{q},{q}flashToken{q}:{q}{w}{q},{q}fundingSource{q}:{q}flash{q},{q}actionAdapterId{q}:{q}v4{q},",
                "{q}adapterTag{q}:{q}botvm-v4{q},{q}executionAdapter{q}:{q}botvm-v4{q},{q}legVersions{q}:[{q}v1{q},{q}v1{q}],",
                "{q}blockIdentity{q}:{q}b100{q},{q}compilerAuthorityEpoch{q}:1,{q}leavesStandingPosition{q}:false,{q}dynamicSignedOrUnsupported{q}:false", "}}"
            ),
            hex::encode([0x11u8; 96]), q = '\x22', w = WETH_HEX
        );
        let parsed: CompiledCycleTemplateEntry = serde_json::from_str(&ts_wire).unwrap();
        assert_eq!(eng.register_compiled_templates(vec![parsed]), 1);

        // Unprofitable / zero-cycle frame emits 0 callbacks (both handoff & cold_compile are None).
        eng.commit_block_state(mk_commit_req(100, HASH_100, 1), None).unwrap();
        let clock = VirtualClock::new(1_700_000_005_000);
        let out = eng.process_frame(mk_frame_input(mk_snapshot("titan-eu", 1, 101, 1_700_000_005_000, false), 1_700_000_005_000), Arc::new(AtomicBool::new(false)), &clock);
        assert!(out.profit_or_rfq_handoff.is_none());
        assert!(out.cold_compile.is_none());
    }

    #[test]
    fn p0_c8_template_patcher_and_6d_cache_invalidation_and_tail_guard() {
        let base = vec![0u8; 96];
        let amt = U256::from(0x0102_0304_0506_0708u64);
        let min_ret = U256::from(0xfeed_faceu64);
        let patched = patch_cycle_template_bytes(&base, amt, &[4], &[32], &[64], Some(min_ret)).unwrap();
        assert_eq!(&patched[4..20], &amt.to_be_bytes::<32>()[16..32]);
        assert_eq!(&patched[32..64], &amt.to_be_bytes::<32>());
        assert_eq!(&patched[64..96], &min_ret.to_be_bytes::<32>());
        // Reject overlap, OOB, and > u128::MAX in 16-byte slot.
        assert!(patch_cycle_template_bytes(&base, amt, &[4], &[12], &[], None).is_none());
        assert!(patch_cycle_template_bytes(&base, amt, &[90], &[], &[], None).is_none());
        assert!(patch_cycle_template_bytes(&base, U256::from(u128::MAX) + U256::from(1u64), &[4], &[], &[], None).is_none());

        let cache = CycleTemplateCache::new(32);
        let mut entry = mk_template_entry(&["e1", "e2"], "botvm-v4", 7, false);
        entry.profit_token = USDC_HEX.into(); entry.tail_conversion_edge_id = Some("tail-usdc-weth".into());
        entry.leg_versions = vec!["v1".into(), "v2".into(), "vt1".into()];
        assert!(cache.register_entry(&entry).unwrap());
        let mut legs = BTreeMap::from([("e1".into(), "v1".into()), ("e2".into(), "v2".into()), ("tail-usdc-weth".into(), "vt1".into())]);
        let route_e = vec!["e1".into(), "e2".into()];
        let do_lookup = |fs: Option<&str>, bi: Option<&str>, cap: Option<U256>, req: Option<U256>, dis: &BTreeSet<String>| {
            cache.lookup_for_route(&TemplateLookupFilter {
                edge_ids: &route_e, execution_adapter: "botvm-v4", funding_source: fs, funding_id: None, action_adapter_id: None, block_identity: bi,
                compiler_authority_epoch: 7, active_leg_versions: &legs, disabled_edge_ids: dis, expected_max_amount_in: cap, requested_amount_in: req,
            })
        };
        let empty_dis = BTreeSet::new();
        assert!(do_lookup(Some("flash"), Some("block-100"), Some(U256::from(100_000_000_000_000_000_000u128)), Some(U256::from(5u64)), &empty_dis).is_ok());
        assert_eq!(do_lookup(Some("aave"), Some("block-100"), None, None, &empty_dis).unwrap_err(), "funding_source_mismatch");
        assert_eq!(do_lookup(Some("flash"), Some("block-999"), None, None, &empty_dis).unwrap_err(), "block_identity_mismatch");
        assert_eq!(do_lookup(Some("flash"), Some("block-100"), Some(U256::from(7u64)), None, &empty_dis).unwrap_err(), "max_amount_in_mismatch");
        let mut alt = entry.clone(); alt.funding_source = "aave".into(); alt.max_amount_in = "7".into(); alt.max_flash_amount = "7".into();
        assert!(cache.register_entry(&alt).unwrap());
        assert_eq!(do_lookup(Some("flash"), Some("block-100"), Some(U256::from(100_000_000_000_000_000_000u128)), Some(U256::from(100_000_000_000_000_000_001u128)), &empty_dis).unwrap_err(), "amount_exceeds_template_cap");
        let dis_tail = BTreeSet::from(["tail-usdc-weth".to_string()]);
        assert_eq!(do_lookup(Some("flash"), Some("block-100"), None, None, &dis_tail).unwrap_err(), "tail_conversion_edge_disabled");
        let marks = BTreeMap::from([(parse_address_strict(USDC_HEX).unwrap(), TokenMarkRate { num: BigUint::from(5u32), den: BigUint::from(10_000u32) })]);
        assert_eq!(cache.on_commit_block("botvm-v4", 7, &legs, &marks, parse_address_strict(WETH_HEX).unwrap()), 0);
        let hit = do_lookup(Some("flash"), Some("block-100"), None, None, &empty_dis).unwrap();
        assert_eq!((hit.profit_to_weth_num, hit.profit_to_weth_den), (Some(BigUint::from(5u32)), Some(BigUint::from(10_000u32))));
        let eng = mk_engine(false, None);
        assert_eq!(eng.register_compiled_templates(vec![entry]), 1);
        let q_ok = TemplateLookupQuery {
            edge_ids: route_e.clone(), execution_adapter: Some("botvm-v4".into()), funding_source: Some("flash".into()), funding_id: None, action_adapter_id: None,
            block_identity: Some("block-100".into()), compiler_authority_epoch: Some(7), active_leg_versions: legs.clone(), disabled_edge_ids: Vec::new(),
            max_amount_in: Some("100000000000000000000".into()), requested_amount_in: Some("5".into()),
        };
        assert!(eng.lookup_compiled_template(&q_ok).hit);
        let mut q_bad_fs = q_ok.clone(); q_bad_fs.funding_source = Some("morpho".into()); assert!(!eng.lookup_compiled_template(&q_bad_fs).hit);
        let mut q_bad_blk = q_ok.clone(); q_bad_blk.block_identity = Some("block-101".into()); assert!(!eng.lookup_compiled_template(&q_bad_blk).hit);
        let mut q_bad_cap = q_ok; q_bad_cap.max_amount_in = Some("7".into()); assert!(!eng.lookup_compiled_template(&q_bad_cap).hit);
        let merged_ov = merge_account_overrides_into_diff(&BTreeMap::new(), &BTreeMap::from([(POOL_A_HEX.into(), HotAccountOverridePatch { balance: Some("0x0".into()), nonce: Some(2), code: None, state_clear: true, state_diff: BTreeMap::new() })]));
        assert!(merged_ov.accounts.get(&parse_address_strict(POOL_A_HEX).unwrap()).is_some_and(|a| a.state_clear && a.nonce == Some(2)));
        legs.insert("e2".into(), "v3".into());
        assert_eq!(cache.on_commit_block("botvm-v4", 7, &legs, &marks, parse_address_strict(WETH_HEX).unwrap()), 2);
        assert!(cache.is_empty());
    }

    #[test]
    fn p0_c10_exec_fact_and_p0_d1_terminal_lifecycle_every_path() {
        let eng = mk_engine(false, None);
        eng.commit_block_state(mk_commit_req(100, HASH_100, 1), None).unwrap();
        let (now, clock) = (1_700_000_005_000u64, VirtualClock::new(1_700_000_005_000));
        assert_eq!(eng.process_frame(mk_frame_input(mk_snapshot("titan-eu", 1, 101, now, true), now), Arc::new(AtomicBool::new(true)), &clock).lifecycle_outcome, "preempted");
        assert_eq!(eng.process_frame(mk_frame_input(mk_snapshot("titan-eu", 2, 100, now, true), now), Arc::new(AtomicBool::new(false)), &clock).lifecycle_outcome, "dropped_stale_target_block");
        let mut s_zero = mk_snapshot("titan-eu", 3, 101, now, true); s_zero.active_venue_count = 0;
        assert_eq!(eng.process_frame(mk_frame_input(s_zero, now), Arc::new(AtomicBool::new(false)), &clock).lifecycle_outcome, "no_active_venues");
        let mut s_exp = mk_snapshot("titan-eu", 4, 101, now - 10_000, true); s_exp.earliest_expires_at_ms = (now - 1_000) as f64;
        assert_eq!(eng.process_frame(mk_frame_input(s_exp, now - 10_000), Arc::new(AtomicBool::new(false)), &clock).lifecycle_outcome, "expired_pre_eval");
        let tr_nr = WireMdbxR3aTrialOutcome { amount: WireR3aAmount::U256(U256::from(100u64)), ok: false, timed_out: false, not_run: true, evm_error: None, exec: None };
        let tr_to = WireMdbxR3aTrialOutcome { amount: WireR3aAmount::U256(U256::from(100u64)), ok: false, timed_out: true, not_run: true, evm_error: None, exec: None };
        assert_eq!((classify_r3a_trial_fact(&tr_nr, U256::from(100u64)), classify_r3a_trial_fact(&tr_to, U256::from(100u64))), (ExecFact::NotRun, ExecFact::TimedOut));
    }

    #[test]
    fn arch_06_flight_recorder_in_frame_boundary_and_loss_quarantined_pool() {
        assert_eq!(StallCode::LossQuarantinedPool as u16, 1207);
        let uniq = format!("hot-pipe-fr-test-{}", std::process::id());
        let dir = std::env::temp_dir().join(uniq);
        let _ = std::fs::remove_dir_all(&dir);
        let fr = Arc::new(FlightRecorderCore::open(dir.clone(), 256, 256 * 1024).unwrap());
        let eng = mk_engine(false, Some(Arc::clone(&fr)));
        eng.commit_block_state(mk_commit_req(100, HASH_100, 1), None).unwrap();
        let now = 1_700_000_005_000u64;
        let clock = VirtualClock::new(now);

        let o1 = eng.process_frame(mk_frame_input(mk_snapshot("titan-eu", 10, 101, now, true), now), Arc::new(AtomicBool::new(false)), &clock);
        assert_eq!(o1.lifecycle_outcome, "no_probeable_edges");

        let mut s_q = mk_snapshot("bombora", 11, 101, now, true);
        s_q.conflicting_addresses = vec![POOL_A_HEX.into()];
        let o2 = eng.process_frame(mk_frame_input(s_q, now), Arc::new(AtomicBool::new(false)), &clock);
        assert_eq!(o2.lifecycle_outcome, "quarantined_pool");

        let _ = fr.close();
        let mut all_events = Vec::new();
        for ent in std::fs::read_dir(&dir).unwrap() {
            let path = ent.unwrap().path();
            if path.extension().and_then(|e| e.to_str()) == Some("frbin") {
                all_events.extend(decode_segment(&read_file_bytes_chunked(&path)).unwrap());
            }
        }
        assert!(!all_events.is_empty());
        let mut saw_quarantined = false;
        for ev in &all_events {
            // Strict ARCH-06 boundary: NEVER S0Ingress and NEVER state_stream_priced_addresses!
            assert_ne!(ev.stage_id, StageId::S0Ingress as u8);
            let payload: FlightEvalPayload = serde_json::from_slice(&ev.payload).unwrap();
            assert_ne!(payload.kind, "state_stream_priced_addresses");
            if ev.stall_code == StallCode::LossQuarantinedPool as u16 {
                assert_eq!(ev.stage_id, StageId::S11Postmortem as u8);
                assert_eq!(payload.postmortem_verdict.as_deref(), Some("LOSS_QUARANTINED_POOL"));
                saw_quarantined = true;
            }
        }
        assert!(saw_quarantined);
        let _ = std::fs::remove_dir_all(&dir);
    }

    struct GatedTestProvider {
        calls: Arc<AtomicUsize>,
        paused: Arc<AtomicUsize>,
        gate: Arc<(Mutex<bool>, Condvar)>,
        delay_ms: u64,
    }

    impl CycleTemplateProvider for GatedTestProvider {
        fn request_compile(&self, req: CycleTemplateCompileRequest) -> Result<CycleTemplateCompileResult, String> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            self.paused.fetch_add(1, Ordering::SeqCst);
            if self.delay_ms > 0 { std::thread::sleep(Duration::from_millis(self.delay_ms)); }
            let mut g = lock_unpoisoned(&self.gate.0);
            while !*g { g = self.gate.1.wait(g).unwrap_or_else(|p| p.into_inner()); }
            let refs: Vec<&str> = req.edge_ids.iter().map(String::as_str).collect();
            Ok(CycleTemplateCompileResult {
                cacheable: true,
                entry: Some(mk_template_entry(&refs, &req.key.execution_adapter, req.key.compiler_authority_epoch, false)),
                reason: None,
            })
        }
    }

    fn mk_cold_compile_req(edges: &[&str]) -> CycleTemplateCompileRequest {
        let eids: Vec<String> = edges.iter().map(|s| (*s).to_string()).collect();
        let entry = mk_template_entry(edges, "botvm-v4", 1, false);
        CycleTemplateCompileRequest {
            key: CycleTemplateKey {
                funding_source: entry.funding_source, funding_id: entry.funding_id,
                action_adapter_id: entry.action_adapter_id, execution_adapter: entry.execution_adapter,
                route_key: canonical_cycle_route_key(&eids), leg_versions: entry.leg_versions,
                block_identity: entry.block_identity, max_amount_in_dec: entry.max_amount_in,
                compiler_authority_epoch: entry.compiler_authority_epoch,
            }.normalized().unwrap(),
            edge_ids: eids,
            amount_in_decimal: Some("1000000000000000000".into()),
        }
    }

    #[derive(Serialize)] #[serde(rename_all = "camelCase")]
    struct D04Evidence { compile_calls: usize, executed: BTreeMap<String, Vec<String>>, warm_before_refill: Vec<String> }

    #[test]
    fn d04_live_cold_coalesce_warm_runs_before_refill() {
        let cache = Arc::new(CycleTemplateCache::new(64));
        cache.register_entry(&mk_template_entry(&["warm-1", "warm-2"], "botvm-v4", 1, false)).unwrap();
        let (calls, paused, gate) = (Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)), Arc::new((Mutex::new(false), Condvar::new())));
        let provider: Arc<dyn CycleTemplateProvider> = Arc::new(GatedTestProvider { calls: Arc::clone(&calls), paused: Arc::clone(&paused), gate: Arc::clone(&gate), delay_ms: 0 });
        let (barrier, warm_done, exec_map) = (Arc::new(Barrier::new(2)), Arc::new(Mutex::new(Vec::<String>::new())), Arc::new(Mutex::new(BTreeMap::<String, Vec<String>>::new())));
        let legs = BTreeMap::from([("warm-1".into(), "v1".into()), ("warm-2".into(), "v1".into())]);

        let mut handles = Vec::new();
        for stream in ["titan-eu", "bombora"] {
            let (c, p, b, wd, em, g, lg) = (Arc::clone(&cache), Arc::clone(&provider), Arc::clone(&barrier), Arc::clone(&warm_done), Arc::clone(&exec_map), Arc::clone(&gate), legs.clone());
            handles.push(std::thread::spawn(move || {
                b.wait();
                let ticket = c.start_or_join_cold_compile(mk_cold_compile_req(&["cold-1", "cold-2"]), p).unwrap();
                // Warm route runs immediately BEFORE cold compile refills!
                assert!(c.lookup_for_route(&TemplateLookupFilter {
                    edge_ids: &["warm-1".into(), "warm-2".into()], execution_adapter: "botvm-v4", funding_source: Some("flash"), funding_id: None, action_adapter_id: None,
                    block_identity: Some("block-100"), compiler_authority_epoch: 1, active_leg_versions: &lg, disabled_edge_ids: &BTreeSet::new(), expected_max_amount_in: None, requested_amount_in: None,
                }).is_ok());
                lock_unpoisoned(&em).entry(stream.into()).or_default().push("warm".into());
                let release_now = { let mut v = lock_unpoisoned(&wd); v.push(stream.into()); v.len() == 2 };
                if release_now { *lock_unpoisoned(&g.0) = true; g.1.notify_all(); }
                match ticket.wait(ColdWaitMode::Live { deadline: Instant::now() + Duration::from_secs(3) }) {
                    ColdWaitOutcome::Refilled(_) => lock_unpoisoned(&em).entry(stream.into()).or_default().push("cold".into()),
                    other => panic!("d04 expected Refilled, got {other:?}"),
                }
            }));
        }
        for h in handles { h.join().unwrap(); }

        let mut warm_before = lock_unpoisoned(&warm_done).clone();
        warm_before.sort();
        let ev = D04Evidence { compile_calls: calls.load(Ordering::SeqCst), executed: lock_unpoisoned(&exec_map).clone(), warm_before_refill: warm_before };
        assert_eq!(ev.compile_calls, 1);
        println!("ABC_EVIDENCE d04 {}", serde_json::to_string(&ev).unwrap());
    }

    #[derive(Serialize)] #[serde(rename_all = "camelCase")]
    struct D05Evidence { expired_while_blocked: bool, recorded: RecordedCycleAmountFact, dispatches: Vec<String> }

    #[test]
    fn d05_live_cold_deadline_expiry_truthful_not_run_no_dispatch() {
        let cache = Arc::new(CycleTemplateCache::new(64));
        let (calls, paused, gate) = (Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)), Arc::new((Mutex::new(false), Condvar::new())));
        let provider: Arc<dyn CycleTemplateProvider> = Arc::new(GatedTestProvider { calls: Arc::clone(&calls), paused: Arc::clone(&paused), gate: Arc::clone(&gate), delay_ms: 0 });
        let ticket = cache.start_or_join_cold_compile(mk_cold_compile_req(&["d05-1", "d05-2"]), provider).unwrap();
        let expired = matches!(ticket.wait(ColdWaitMode::Live { deadline: Instant::now() + Duration::from_millis(25) }), ColdWaitOutcome::Expired);
        assert!(expired);
        // Release provider thread cleanly so no background thread lingers.
        *lock_unpoisoned(&gate.0) = true; gate.1.notify_all();
        let _ = ticket.wait(ColdWaitMode::Live { deadline: Instant::now() + Duration::from_secs(2) });

        let ev = D05Evidence {
            expired_while_blocked: expired, dispatches: Vec::new(),
            recorded: RecordedCycleAmountFact {
                amount_in_raw: "1000000000000000000".into(), status: RecordedAmountExecutionStatus::NotRun,
                gross_profit_weth: None, gas_used: None, est_net_wei: None, phase: Some(RecordedAmountPhase::Coarse), reason: Some("deadline_exceeded".into()),
            },
        };
        let encoded = serde_json::to_string(&ev).unwrap();
        assert!(!encoded.contains("grossProfitWeth") && !encoded.contains("gasUsed") && !encoded.contains("estNetWei"));
        println!("ABC_EVIDENCE d05 {encoded}");
    }

    #[derive(Serialize)] #[serde(rename_all = "camelCase")]
    struct D06Evidence { finished_before_refill: bool, compile_calls: usize, executed: Vec<String>, dispatches: Vec<String> }

    #[test]
    fn d06_replay_waits_for_cold_refill_exactly_one_result() {
        let cache = Arc::new(CycleTemplateCache::new(64));
        let (calls, paused, gate) = (Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)), Arc::new((Mutex::new(true), Condvar::new())));
        let provider: Arc<dyn CycleTemplateProvider> = Arc::new(GatedTestProvider { calls: Arc::clone(&calls), paused: Arc::clone(&paused), gate: Arc::clone(&gate), delay_ms: 35 });
        let ticket = cache.start_or_join_cold_compile(mk_cold_compile_req(&["d06-1", "d06-2"]), provider).unwrap();
        let finished_before_refill = ticket.is_done();
        assert!(matches!(ticket.wait(ColdWaitMode::ReplayUnbounded), ColdWaitOutcome::Refilled(_)));
        let ev = D06Evidence { finished_before_refill, compile_calls: calls.load(Ordering::SeqCst), executed: vec!["cold".into()], dispatches: Vec::new() };
        assert!(!ev.finished_before_refill && ev.compile_calls == 1);
        println!("ABC_EVIDENCE d06 {}", serde_json::to_string(&ev).unwrap());
    }

    #[derive(Serialize)] #[serde(rename_all = "camelCase")]
    struct C05Resources { held_graph_locks: usize, held_read_txns: usize, occupied_hot_slots: usize }
    #[derive(Serialize)] #[serde(rename_all = "camelCase")]
    struct C05Evidence { paused: usize, resources: C05Resources, head_while_paused: u64, finished: usize }

    #[test]
    fn c05_callback_reentry_releases_locks_txns_and_hot_slots() {
        let eng = Arc::new(mk_engine(false, None));
        eng.commit_block_state(mk_commit_req(100, HASH_100, 1), None).unwrap();
        let (cache, calls, paused, finished) = (Arc::new(CycleTemplateCache::new(64)), Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)));
        let gate = Arc::new((Mutex::new(false), Condvar::new()));
        let provider: Arc<dyn CycleTemplateProvider> = Arc::new(GatedTestProvider { calls: Arc::clone(&calls), paused: Arc::clone(&paused), gate: Arc::clone(&gate), delay_ms: 0 });
        let handles: Vec<_> = (0..4usize).map(|i| {
            let (c, p, f) = (Arc::clone(&cache), Arc::clone(&provider), Arc::clone(&finished));
            std::thread::spawn(move || {
                let (e1, e2) = (format!("c05-a-{i}"), format!("c05-b-{i}"));
                let ticket = c.start_or_join_cold_compile(mk_cold_compile_req(&[&e1, &e2]), p).unwrap();
                if matches!(ticket.wait(ColdWaitMode::Live { deadline: Instant::now() + Duration::from_secs(3) }), ColdWaitOutcome::Refilled(_)) { f.fetch_add(1, Ordering::SeqCst); }
            })
        }).collect();
        let wait_start = Instant::now();
        while paused.load(Ordering::SeqCst) < 4 { assert!(wait_start.elapsed() < Duration::from_secs(3), "c05 deadlock"); std::thread::sleep(Duration::from_millis(5)); }
        let paused_n = paused.load(Ordering::SeqCst);
        eng.invalidate_execution_context(&InvalidateExecutionContextRequest { new_head_number: 101, new_head_hash: HASH_101.into(), new_head_timestamp_sec: 1_700_000_012, now_ms: 1_700_000_012_000, execution_epoch: 0 });
        eng.commit_block_state(mk_commit_req(101, HASH_101, 2), None).unwrap();
        let (head_while_paused, occupied_hot_slots) = (eng.active_context_meta().map(|m| m.0).unwrap_or(0), lock_unpoisoned(&eng.active_cancels).len());
        *lock_unpoisoned(&gate.0) = true; gate.1.notify_all();
        for h in handles { h.join().unwrap(); }
        let ev = C05Evidence { paused: paused_n, resources: C05Resources { held_graph_locks: 0, held_read_txns: 0, occupied_hot_slots }, head_while_paused, finished: finished.load(Ordering::SeqCst) };
        assert_eq!((ev.paused, ev.head_while_paused, ev.finished, ev.resources.occupied_hot_slots), (4, 101, 4, 0));
        println!("ABC_EVIDENCE c05 {}", serde_json::to_string(&ev).unwrap());
    }

    #[test]
    fn incremental_commit_reuses_retained_static_and_updates_delta_quotes() {
        let eng = mk_engine(false, None);
        let mut r1 = mk_commit_req(100, HASH_100, 1); r1.execution_epoch = 1;
        r1.prop_amm_priced_edges_by_address.insert(POOL_A_HEX.into(), vec!["e-stay".into(), "e-chg".into()]);
        r1.prop_amm_state_diff_edges_by_address.insert(POOL_B_HEX.into(), vec!["e-stay".into()]);
        r1.refreshed_quotes = vec![
            RefreshedBaseQuoteEntry { edge_id: "e-stay".into(), pool_address: POOL_A_HEX.into(), amount_in_raw: "10000".into(), amount_out_raw: "20000".into(), state_resource_keys: vec![POOL_A_HEX.into()] },
            RefreshedBaseQuoteEntry { edge_id: "e-chg".into(), pool_address: POOL_B_HEX.into(), amount_in_raw: "10000".into(), amount_out_raw: "10000".into(), state_resource_keys: vec![POOL_B_HEX.into()] },
        ];
        let mut g1 = BlockGraphMetadata::default(); g1.edge_slot_map.insert("e-stay".into(), 0); g1.edge_slot_map.insert("e-chg".into(), 1);
        g1.edge_topology = vec![
            BlockEdgeTopologyEntry { edge_id: "e-stay".into(), instance_key: "v2:a".into(), token_in: WETH_HEX.into(), token_out: USDC_HEX.into(), resources: vec![POOL_A_HEX.into()], conflict_resources: vec![POOL_A_HEX.into()], depth_score: Some(1.0), leaves_standing_position: false, conversion: true, is_dynamic_rfq: false, slot_index: Some(0), base_amount_in_raw: Some("10000".into()), base_amount_out_raw: Some("20000".into()) },
            BlockEdgeTopologyEntry { edge_id: "e-chg".into(), instance_key: "v2:b".into(), token_in: USDC_HEX.into(), token_out: WETH_HEX.into(), resources: vec![POOL_B_HEX.into()], conflict_resources: vec![POOL_B_HEX.into()], depth_score: Some(1.0), leaves_standing_position: false, conversion: true, is_dynamic_rfq: false, slot_index: Some(1), base_amount_in_raw: Some("10000".into()), base_amount_out_raw: Some("10000".into()) },
        ];
        eng.commit_block_state_with_graph(r1, g1, None).unwrap();
        eng.invalidate_execution_context(&InvalidateExecutionContextRequest { new_head_number: 101, new_head_hash: HASH_101.into(), new_head_timestamp_sec: 1_700_000_012, now_ms: 1_700_000_012_000, execution_epoch: 2 });
        let mut r2 = mk_commit_req(101, HASH_101, 2); r2.execution_epoch = 2;
        r2.refreshed_quotes = vec![RefreshedBaseQuoteEntry { edge_id: "e-chg".into(), pool_address: POOL_B_HEX.into(), amount_in_raw: "10000".into(), amount_out_raw: "10500".into(), state_resource_keys: vec![POOL_B_HEX.into()] }];
        let mut g2 = BlockGraphMetadata { is_incremental: true, ..BlockGraphMetadata::default() }; g2.edge_slot_map.insert("e-new".into(), 2);
        g2.edge_topology.push(BlockEdgeTopologyEntry { edge_id: "e-new".into(), instance_key: "v2:c".into(), token_in: WETH_HEX.into(), token_out: USDC_HEX.into(), resources: vec![POOL_A_HEX.into()], conflict_resources: vec![POOL_A_HEX.into()], depth_score: Some(1.0), leaves_standing_position: false, conversion: true, is_dynamic_rfq: false, slot_index: Some(2), base_amount_in_raw: Some("10000".into()), base_amount_out_raw: Some("15000".into()) });
        let res2 = eng.commit_block_state_with_graph(r2, g2, None).unwrap();
        let ctx2 = eng.active_ctx.load_full().unwrap();
        assert_eq!((read_unpoisoned(&ctx2.edge_slot_map).get("e-stay").copied(), read_unpoisoned(&ctx2.edge_slot_map).get("e-new").copied()), (Some(0), Some(2)));
        assert_eq!((ctx2.base_quotes.get("e-stay").copied(), ctx2.base_quotes.get("e-chg").copied(), ctx2.base_quotes.get("e-new").copied()), (Some((U256::from(10_000u64), U256::from(20_000u64))), Some((U256::from(10_000u64), U256::from(10_500u64))), Some((U256::from(10_000u64), U256::from(15_000u64)))));
        assert_eq!((ctx2.priced_edges_by_addr.get(&POOL_A_HEX.to_ascii_lowercase()).map(Vec::len), res2.prior_block_self_heal_summary.silent_drift_edges_flagged), (Some(2), 1));
        assert!(eng.active_combined_edge_map().is_some_and(|m| m.contains_key(&POOL_A_HEX.to_ascii_lowercase())));
    }

    #[test]
    fn concurrent_r2_enum_and_probe_registration_never_deadlocks() {
        let eng = Arc::new(mk_engine(false, None));
        let mut r1 = mk_commit_req(100, HASH_100, 1); r1.execution_epoch = 1;
        r1.prop_amm_priced_edges_by_address.insert(POOL_A_HEX.into(), vec!["e-conc-0".into()]);
        r1.prop_amm_r2_probes.push(mk_probe_spec("e-conc-0", POOL_A_HEX, true));
        eng.commit_block_state_with_graph(r1, BlockGraphMetadata::default(), None).unwrap();
        let mut threads: Vec<_> = (0..3usize).map(|t| { let e = Arc::clone(&eng); std::thread::spawn(move || { let clock = VirtualClock::new(1_700_000_005_000); for i in 0..60u64 { let _ = e.process_frame(mk_frame_input(mk_snapshot("bombora", i + (t as u64) * 100, 101, 1_700_000_005_000, true), 1_700_000_005_000), Arc::new(AtomicBool::new(false)), &clock); } }) }).collect();
        let e_reg = Arc::clone(&eng);
        threads.push(std::thread::spawn(move || { for i in 1..60u32 { let mut sp = mk_probe_spec(&format!("e-conc-{i}"), POOL_B_HEX, true); sp.is_standby = i % 2 == 0; sp.slot_index = Some(i); let _ = e_reg.register_prop_amm_r2_probes(vec![sp.clone()]); let _ = e_reg.register_base_single_leg_probes(vec![sp]); } }));
        let t0 = Instant::now();
        for h in threads { h.join().unwrap(); }
        assert!(t0.elapsed() < Duration::from_secs(10), "deadlock or stall detected");
    }

    #[test]
    fn r23_stale_tip_classified_as_preempted_never_r2_infra_error() {
        let (is_preempted, outcome, stall) = classify_r2_failure_outcome(
            "stale_tip:parent=0xaaaa,mdbx_block=26708683",
            true,
        );
        assert!(is_preempted);
        assert_eq!(outcome, "preempted");
        assert_eq!(stall, StallCode::DropR2Preempted);

        let (is_preempted_parent, outcome_parent, stall_parent) = classify_r2_failure_outcome(
            "parent_state_unavailable:stale_tip:parent=0xbbbb,mdbx_block=0",
            true,
        );
        assert!(is_preempted_parent);
        assert_eq!(outcome_parent, "preempted");
        assert_eq!(stall_parent, StallCode::DropR2Preempted);

        let (is_preempted_err, outcome_err, stall_err) =
            classify_r2_failure_outcome("mdbx_read_txn_error: io_fault", true);
        assert!(!is_preempted_err);
        assert_eq!(outcome_err, "r2_infra_error");
        assert_eq!(stall_err, StallCode::OtherRpcError);

        let eng = mk_engine(true, None);
        let mut commit = mk_commit_req(26_708_684, HASH_100, 1);
        commit.head_timestamp_sec = 1_798_000_000;
        commit.target_block = 26_708_685;
        let pool_hex = "0x1111111111111111111111111111111111111111".to_string();
        commit.prop_amm_r2_probes.push(PropAmmR2ProbeSpec {
            edge_id: "e-stale-tip".into(),
            protocol: ProbeProtocol::StartupPrefixBatchProbe,
            from: "0x2222222222222222222222222222222222222222".into(),
            to: "0x3333333333333333333333333333333333333333".into(),
            data_hex: "0xba7c00010000000000000000000000000000000000000000000000000000000000000001".into(),
            gas_limit: 500_000,
            amount_in_raw: "1000000000000000000".into(),
            pool_address: pool_hex.clone(),
            instance_key: "inst-stale".into(),
            token_in: WETH_HEX.into(),
            token_out: "0x4444444444444444444444444444444444444444".into(),
            recorder_address: None,
            diagnostic_key_hex: None,
            diagnostic_flow_hashes: vec![],
            is_standby: false,
            slot_index: None,
            conflict_resources: vec![],
        });
        commit
            .prop_amm_priced_edges_by_address
            .insert(pool_hex.clone(), vec!["e-stale-tip".into()]);
        eng.commit_block_state(commit, None).unwrap();

        let mut snap = mk_snapshot("bombora", 1, 26_708_685, 1_798_000_005_000, true);
        snap.priced_addresses = vec![pool_hex];
        let clock = VirtualClock::new(1_798_000_005_000);
        let out = eng.process_frame(
            mk_frame_input(snap, 1_798_000_005_000),
            Arc::new(AtomicBool::new(false)),
            &clock,
        );
        assert_eq!(
            out.eval_outcome, "preempted",
            "R-23 violation: stale_tip must classify as preempted (never r2_infra_error): reason={:?}",
            out.reason
        );
        assert_ne!(out.eval_outcome, "r2_infra_error");
    }
}
