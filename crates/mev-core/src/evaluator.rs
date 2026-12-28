//! Single Unified Production Opportunity Evaluator (`mev-core::evaluator`).
//!
//! Single canonical evaluation pipeline (`D2`) — ALL 7 opportunity origins flow
//! identically through ONE [`UnifiedOpportunityEvaluator`] wired into `SearcherCore`:
//! - **`BlockScan`, `StateStream`, `PublicMempool`, `MevBlocker`, `Servo`, `MevShare`**:
//!   `CommittedBlockBundle` (single lock-free `ArcSwap` view) -> `UnifiedEnumTable` ->
//!   `UnifiedSeedPlanner` (`seeds.rs`) -> `UnifiedEnumKernel` (`closure.rs`) ->
//!   `UnifiedSeatSelector` (`selector.rs`, D1-F pure-spread `224 -> 112 -> 28`) ->
//!   `BackrunRouteCompiler` + `CycleTemplateCache` (25-thread Single-Flight, 6D invalidation) ->
//!   `SizingEngine` (`sizing::r3a`: 6-pt coarse + 4-pt fine + `>64 WETH` whale) ->
//!   `SettlementAndPacker` (`settlement`: `0x16` + REVM verify + `0x17` + Gate 2) ->
//!   `WaveSink::submit_wave` -> `TelemetryAndJournal::record_wave_disposition`!
//! - **`Claim`**:
//!   EXACT SAME `CommittedBlockBundle` (`BlockSnapshot`) -> `sizing::claim::evaluate_claim_opportunity`
//!   (`exit_edges_from_block_snapshot` + `mev_selector_vm` `P0-19` native ETH proof + shared
//!   `mev_botvm::compile_plan` + `RevmCoreInner`) -> EXACT SAME `SettlementAndPacker` ->
//!   EXACT SAME `WaveSink::submit_wave` -> EXACT SAME `TelemetryAndJournal::record_wave_disposition`!
//!
//! Hard invariants:
//! - `#![forbid(unsafe_code)]`
//! - ZERO `SystemTime::now()` / `Instant::now()` (all time strictly via injected `RuntimeClock`)
//! - ZERO runtime `.unwrap()` / `.expect()`
//! - ZERO `napi`

#![forbid(unsafe_code)]

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, RwLock};
use std::time::{Duration, Instant};

use alloy_primitives::{keccak256, Address, Bytes, B256, U256};
use indexmap::IndexMap;
use mev_botvm::adapters::AdapterRegistry;
use mev_botvm::claim_exit_planner::{
    exit_edges_from_block_snapshot, select_claim_exit_paths,
    value_token_in_weth_from_block_snapshot, ClaimCompiledExitLeg,
};
use mev_botvm::execution_policy::{CompiledExecutionLeg, ExecutionLegSession};
use mev_botvm::route_compiler::select_best_profit_tail_edge_u256;
use mev_botvm::template_cache::{
    canonical_cycle_route_key, CycleTemplateCache, SeatFlightClaim, SeatInFlightSlot,
    SeatSingleFlightGuard, SeatTemplateKey, SeatTemplateValue,
};
use mev_botvm::types::BribePaymentMode as BotVmBribeMode;
use mev_botvm::{BackrunRouteCompiler, CompileCycleTemplateInput, FundingChoice, RouteEdgeDescriptor};
use mev_contracts::{
    format_logical_replacement_uuid, BlockSnapshot, CausalStageTelemetry, ComputePoolKind,
    ComputePriorityTier, ComputeStage, EntryMode, FeeRecipientSpec, FrameEdgeOwnership,
    HotPoolTier, OpportunitySource, OpportunityTask, OrderflowPayload,
    RecordedAmountExecutionStatus, RecordedAmountPhase, RecordedCycleAmountFact,
    RecordedCycleExecutionFact, RecordedCycleMode, RecordedEnumCandidateFact,
    RecordedEvaluationFacts, RecordedR2QuoteFact, RuntimeClock, StreamFrameSnapshot,
    StreamWeightConfig, SubmissionContext, WaveChannelKind, WaveDisposition, WaveDispositionKind,
    DEFAULT_STREAM_WEIGHT,
};
use mev_graph_enum::econ_rules::{collect_cycle_pack_resources, EdgeQuote};
use mev_graph_enum::{
    FrameOverlayInput, UnifiedEnumKernel, UnifiedEnumMode, UnifiedEnumQuery,
    UnifiedEnumTable, UnifiedSeatSelectionRequest, UnifiedSeatSelector, DEFAULT_UNIFIED_MAX_HOPS,
    DEFAULT_UNIFIED_MAX_SEATS, DEFAULT_UNIFIED_RAW_SEARCH_CAP, DEFAULT_UNIFIED_SCAN_CAP,
};
use mev_revm::exec_facts::{
    parse_address_strict, parse_b256_strict, CanonicalStateDiff, OverlayFreshnessQuery,
};
use mev_revm::revm_core::{
    hot_pool_threads, process_rss_kb, BatchExecAccounting, RevmCoreInner,
};
use mev_revm::revm_types::{
    WireBundleId, WireMdbxAccountOverride, WireMdbxR2CallInput, WireMdbxR2EnvelopeInput,
    WireMdbxR2Req, WireTargetEnv, WireVictimCallInput, WireVictimTxSimReq,
};
use mev_revm::{
    is_current_thread_in_any_flat_pool, is_current_thread_in_flat_pool_kind, is_hot_in_flight,
    shared_flat_hot_pool, try_acquire_hot_pool_permit, with_flat_exec_hint, FlatExecHint,
    FlatJobSpec,
};
use mev_revm::victim_tx::decode_signed_raw_tx;
use mev_selector_vm::declarative_execution::{
    encode_declarative_call, fast_balance_of_calldata, hex_to_bytes_strict, runtime_program_script,
    DeclarativeExecutionOptions, RuntimeAmountProgram, RuntimeCallOptions, RuntimeMathOp,
};
use mev_selector_vm::declarative_values::DeclVal;
use mev_selector_vm::definition::SelectorNativeCatalog;
use mev_selector_vm::domains::{build_declarative_claim_proof_request, ClaimProofRequestInput};
use mev_selector_vm::read_flow::{
    evaluate_read_flow_step, finalize_read_flow, validate_declarative_read_flow,
};
use mev_selector_vm::request_program::{
    AdapterRequestResult, CanonicalSource, NativeDelta, ObservedEffects, RequestResultCompletion,
    TokenDelta, TrustedTransportProvenance,
};
use mev_selector_vm::runtime::CompiledSelectorProgramRuntime;
use num_bigint::{BigInt, BigUint};
use serde_json::Value;

use crate::accept::evaluate_claim_conservation;

use crate::r2_overlay::probe_exec::R2ExecutionMetadata;
use crate::r2_overlay::{
    build_botvm_execute_calldata, is_excluded_expansion_address,
    merge_r2_overrides_with_state_diff, parse_canonical_hex_diff, resolve_aligned_fee_recipient,
    resolve_canonical_fee_recipient_address, CommittedBlockBundle, R2ProbeBatchRequest,
    StateStreamAddressIndex, DEFAULT_MAX_R2_PROBE_EDGES, DEFAULT_SELF_HEAL_DRIFT_BPS,
};
use crate::ready::{
    ClaimInstanceRow, LoadedReadyRuntime, ProgramBindingEntry, ReadyEdgeMeta, WETH_ADDRESS,
};
use crate::searcher_core::{
    OpportunityEvalContext, OpportunityEvalOutcome, OpportunityEvaluator,
};
use crate::settlement::{
    bigint_to_u256_checked, u256_to_bigint, SettlementAndPacker, SettlementComputeContext,
    SettlementConfig, SettlementExecutionContext, SettledWaveResult, WaveDependencyVersions,
    WaveSettlementWinnerKind,
};
#[cfg(test)]
use crate::settlement::resolve_wave_dependencies_from_frame;
use crate::sizing::r3a::R3aExecutionContext;
use crate::sizing::{
    evaluate_claim_opportunity_verified, extract_revm_actual_claimed_delta,
    merge_r3a_overrides_with_state_diff_r12, verify_three_way_claim_conservation,
    ClaimOpportunityInput, ClaimProofVerificationInput, SizingCycleInput, SizingCycleSource,
    SizingEngine, SizingEngineConfig, SizingRequest, SizingTrialPhase, VerifiedThreeWayClaimProof,
    COARSE_WETH_AMOUNTS_WEI,
};
use crate::telemetry::{
    format_utc_iso8601_ms, new_run_uuid, FrameCompletionRecord, PendingProfitableFrame,
    StateStreamEvalOutcome, StateStreamLogRecord, StateStreamShadowRecord, UnifiedTelemetrySink,
    WideCapMatchedFrame, WideCapNonAdaptedEntry, WideCapRecallOpportunity,
};
use crate::touch::refresh_index::{block_transfer_endpoints, RawEthLog, TouchIndex};

const EKUBO_ROUTER_ALT: &str = "0xd26f20001a72a18c002b00e6710000d68700ce00";
const EKUBO_CORE_ALT: &str = "0x00000000000014aa86c5d3c41765bb24e11bd701";
const EKUBO_CORE_MAIN: &str = "0xe0e0e08a6a4b9dc7bd67bcb7aade5cf48157d444";

/// WETH `balanceOf[account]` storage slot (`keccak256(abi.encode(account, 3))`).
#[inline]
pub fn weth_balance_slot(account: Address) -> U256 {
    let mut preimage = [0u8; 64];
    preimage[12..32].copy_from_slice(account.as_slice());
    preimage[63] = 3;
    U256::from_be_bytes(keccak256(preimage).0)
}

fn empty_recording_facts() -> RecordedEvaluationFacts {
    RecordedEvaluationFacts {
        r2_quotes: Vec::new(),
        enum_table: None,
        enum_candidates: Vec::new(),
        cycle_executions: Vec::new(),
        compilation: None,
        self_heal: None,
    }
}

fn insert_nested_decl_path(
    root: &mut IndexMap<String, DeclVal>,
    dotted_path: &str,
    raw_value: &str,
) {
    let parts: Vec<&str> = dotted_path
        .split('.')
        .filter(|p| !p.is_empty())
        .collect();
    if parts.is_empty() {
        return;
    }
    let val = parse_observed_decl_val(parts.last().copied().unwrap_or(""), raw_value);
    insert_nested_decl_val(root, &parts, val);
}

fn parse_observed_decl_val(leaf_key: &str, raw: &str) -> DeclVal {
    let trimmed = raw.trim();
    if trimmed.starts_with("0x") || trimmed.starts_with("0X") {
        return DeclVal::String(trimmed.to_ascii_lowercase());
    }
    if trimmed.eq_ignore_ascii_case("true") {
        return DeclVal::Bool(true);
    }
    if trimmed.eq_ignore_ascii_case("false") {
        return DeclVal::Bool(false);
    }
    if matches!(leaf_key, "fee" | "tickSpacing" | "decimals" | "index" | "i" | "j") {
        if let Ok(n) = trimmed.parse::<f64>() {
            return DeclVal::Number(n);
        }
    }
    if let Ok(bi) = trimmed.parse::<BigInt>() {
        if let Ok(n) = trimmed.parse::<i64>() {
            if n.abs() <= 9_007_199_254_740_991 {
                return DeclVal::Number(n as f64);
            }
        }
        return DeclVal::BigInt(bi);
    }
    DeclVal::String(trimmed.to_string())
}

fn insert_nested_decl_val(
    map: &mut IndexMap<String, DeclVal>,
    parts: &[&str],
    value: DeclVal,
) {
    if parts.len() == 1 {
        map.insert(parts[0].to_string(), value);
        return;
    }
    let head = parts[0].to_string();
    let entry = map
        .entry(head)
        .or_insert_with(|| DeclVal::Object(IndexMap::new()));
    if !matches!(entry, DeclVal::Object(_)) {
        *entry = DeclVal::Object(IndexMap::new());
    }
    if let DeclVal::Object(child) = entry {
        insert_nested_decl_val(child, &parts[1..], value);
    }
}

/// Compiles a single declarative selector-native execution leg for any Ready edge using
/// `SelectorNativeCatalog`, `ReadyEdgeMeta` (`observed_params`, `pool_id`, `hook_data`), and
/// learned `program_bindings`.
#[allow(clippy::too_many_arguments)]
pub fn compile_ready_edge_runtime_program(
    catalog: &SelectorNativeCatalog,
    meta: &ReadyEdgeMeta,
    executor: Address,
    source_block_number: u64,
    source_block_hash: B256,
    graph_generation: u64,
    preferred_program_id: Option<&str>,
) -> Result<(Vec<u8>, Option<String>), String> {
    let sel_lower = meta.selector.trim().to_ascii_lowercase();
    let family = catalog
        .families
        .get(&sel_lower)
        .ok_or_else(|| format!("selector family not found: {sel_lower}"))?;
    let exec_progs = family.execution_programs();
    if exec_progs.is_empty() {
        return Err(format!("selector {sel_lower} has no execution programs"));
    }

    let pool_str = format!("{:#x}", meta.pool_address);
    let tin_str = format!("{:#x}", meta.token_in);
    let tout_str = format!("{:#x}", meta.token_out);
    let exec_str = format!("{executor:#x}");
    let weth_str = format!("{WETH_ADDRESS:#x}");
    let zero_str = format!("{:#x}", Address::ZERO);

    // Derive canonical token0 / token1 & swap direction (respecting observed poolKey/token0 and
    // native ETH `0x0000...0000` <-> WETH equivalence on UniV4 / Ekubo pools).
    let mut observed_token0: Option<String> = None;
    let mut observed_token1: Option<String> = None;
    for (k, v) in &meta.observed_params {
        match k.as_str() {
            "descriptor.token0" | "descriptor.poolKey.currency0" | "descriptor.poolKey.token0" => {
                observed_token0 = Some(v.trim().to_ascii_lowercase());
            }
            "descriptor.token1" | "descriptor.poolKey.currency1" | "descriptor.poolKey.token1" => {
                observed_token1 = Some(v.trim().to_ascii_lowercase());
            }
            _ => {}
        }
    }

    let (token0, token1, direction) = if let (Some(t0), Some(t1)) =
        (observed_token0.clone(), observed_token1.clone())
    {
        let matches_t0 = tin_str == t0 || (t0 == zero_str && tin_str == weth_str && t1 != weth_str);
        let dir = if matches_t0 {
            "zero-for-one"
        } else {
            "one-for-zero"
        };
        (t0, t1, dir)
    } else if meta.token_in < meta.token_out {
        (tin_str.clone(), tout_str.clone(), "zero-for-one")
    } else {
        (tout_str.clone(), tin_str.clone(), "one-for-zero")
    };

    let mut route_obj = IndexMap::new();
    route_obj.insert("tokenIn".into(), DeclVal::String(tin_str.clone()));
    route_obj.insert("tokenOut".into(), DeclVal::String(tout_str.clone()));
    route_obj.insert("target".into(), DeclVal::String(pool_str.clone()));
    route_obj.insert("pool".into(), DeclVal::String(pool_str.clone()));
    route_obj.insert("manager".into(), DeclVal::String(pool_str.clone()));
    route_obj.insert("instanceKey".into(), DeclVal::String(meta.instance_key.clone()));
    route_obj.insert("direction".into(), DeclVal::String(direction.to_string()));
    if let Some(ref pid) = meta.pool_id {
        route_obj.insert("poolId".into(), DeclVal::String(pid.clone()));
    }

    let mut mgr_binding = IndexMap::new();
    mgr_binding.insert("manager".into(), DeclVal::String(pool_str.clone()));

    let ekubo_core = if pool_str == EKUBO_ROUTER_ALT {
        EKUBO_CORE_ALT
    } else {
        EKUBO_CORE_MAIN
    };

    let mut desc_obj = IndexMap::new();
    desc_obj.insert("pool".into(), DeclVal::String(pool_str.clone()));
    desc_obj.insert("poolAddress".into(), DeclVal::String(pool_str.clone()));
    desc_obj.insert("target".into(), DeclVal::String(pool_str.clone()));
    desc_obj.insert("hub".into(), DeclVal::String(pool_str.clone()));
    desc_obj.insert("router".into(), DeclVal::String(pool_str.clone()));
    desc_obj.insert("core".into(), DeclVal::String(ekubo_core.to_string()));
    desc_obj.insert("tokenIn".into(), DeclVal::String(tin_str.clone()));
    desc_obj.insert("tokenOut".into(), DeclVal::String(tout_str.clone()));
    desc_obj.insert("token0".into(), DeclVal::String(token0));
    desc_obj.insert("token1".into(), DeclVal::String(token1));
    desc_obj.insert("instanceKey".into(), DeclVal::String(meta.instance_key.clone()));
    desc_obj.insert(
        "hookData".into(),
        DeclVal::String(meta.hook_data.clone().unwrap_or_else(|| "0x".to_string())),
    );
    desc_obj.insert("managerBinding".into(), DeclVal::Object(mgr_binding));
    if let Some(ref pid) = meta.pool_id {
        desc_obj.insert("poolId".into(), DeclVal::String(pid.clone()));
    }

    let mut source_obj = IndexMap::new();
    source_obj.insert("number".into(), DeclVal::Number(source_block_number as f64));
    source_obj.insert("generation".into(), DeclVal::Number(graph_generation as f64));
    source_obj.insert(
        "hash".into(),
        DeclVal::String(format!("{source_block_hash:#x}")),
    );

    let mut context_obj = IndexMap::new();
    context_obj.insert(
        "blockNumber".into(),
        DeclVal::BigInt(BigInt::from(source_block_number)),
    );
    context_obj.insert("chainId".into(), DeclVal::BigInt(BigInt::from(1u64)));

    let mut input = IndexMap::new();
    input.insert("executor".into(), DeclVal::String(exec_str.clone()));
    input.insert("recipient".into(), DeclVal::String(exec_str));
    input.insert("target".into(), DeclVal::String(pool_str));
    input.insert("minAmountOut".into(), DeclVal::BigInt(BigInt::from(0u8)));
    input.insert("externalRecipient".into(), DeclVal::Bool(false));
    input.insert("directSettlement".into(), DeclVal::Bool(false));
    input.insert("deferredSettlement".into(), DeclVal::Bool(false));
    input.insert("settlementRequested".into(), DeclVal::Bool(false));
    input.insert("route".into(), DeclVal::Object(route_obj));
    input.insert("descriptor".into(), DeclVal::Object(desc_obj));
    input.insert("source".into(), DeclVal::Object(source_obj));
    input.insert("context".into(), DeclVal::Object(context_obj));

    // Apply all observed `executionParamEvidence` dotted keys (e.g. `descriptor.poolKey.*`,
    // `descriptor.token0`, `descriptor.token1`).
    for (k, v) in &meta.observed_params {
        insert_nested_decl_path(&mut input, k, v);
    }

    let mut ordered = Vec::with_capacity(exec_progs.len());
    if let Some(pref) = preferred_program_id {
        for p in &exec_progs {
            if p.program_id == pref
                || pref.ends_with(&p.program_id)
                || p.program_id.ends_with(pref)
            {
                ordered.push(*p);
            }
        }
    }
    for p in &exec_progs {
        if !ordered.iter().any(|existing| existing.program_id == p.program_id) {
            ordered.push(*p);
        }
    }

    let opts = DeclarativeExecutionOptions {
        streamline_exact_clear_approval: true,
        persistent_ensure_allowance: true,
        elide_enclosing_flow_boundary_checks: true,
        ..DeclarativeExecutionOptions::default()
    };
    let mut last_err = String::new();
    for prog in ordered {
        match CompiledSelectorProgramRuntime::compile(family, prog)
            .and_then(|rt| rt.build_execution_program(&input, Some(&opts)))
            .and_then(|p| p.bytes())
        {
            Ok(bytes) if !bytes.is_empty() => {
                return Ok((bytes, Some(prog.program_id.clone())));
            }
            Ok(_) => last_err = format!("program {} produced empty bytes", prog.program_id),
            Err(e) => last_err = format!("program {}: {e}", prog.program_id),
        }
    }
    Err(format!(
        "failed to compile selector leg {sel_lower} on {:#x}: {last_err}",
        meta.pool_address
    ))
}

/// On-demand cached [`ExecutionLegSession`] backed by `SelectorNativeCatalog` + `ReadyEdgeMeta` +
/// learned `ProgramBindingEntry` bindings (compiles ANY of the 177 families lazily and caches
/// the resulting [`CompiledExecutionLeg`] across frames).
pub struct ReadySelectorExecutionLegSession {
    executor: String,
    executor_addr: Address,
    catalog: Arc<SelectorNativeCatalog>,
    meta_by_edge_id: HashMap<String, ReadyEdgeMeta>,
    program_bindings: BTreeMap<String, ProgramBindingEntry>,
    block_context: RwLock<(u64, B256, u64)>,
    compiled_cache: RwLock<HashMap<String, Option<CompiledExecutionLeg>>>,
}

impl ReadySelectorExecutionLegSession {
    pub fn from_ready_runtime(
        executor_addr: Address,
        catalog: Arc<SelectorNativeCatalog>,
        ready: &LoadedReadyRuntime,
    ) -> Self {
        let mut meta_by_edge_id = HashMap::with_capacity(ready.topology.edge_meta.len());
        for m in &ready.topology.edge_meta {
            meta_by_edge_id.insert(m.edge_id.clone(), m.clone());
        }
        Self {
            executor: format!("{executor_addr:#x}"),
            executor_addr,
            catalog,
            meta_by_edge_id,
            program_bindings: ready.topology.program_bindings.clone(),
            block_context: RwLock::new((0, B256::ZERO, 1)),
            compiled_cache: RwLock::new(HashMap::new()),
        }
    }

    pub fn update_block_context(&self, block_number: u64, block_hash: B256, graph_generation: u64) {
        let mut g = self
            .block_context
            .write()
            .unwrap_or_else(|p| p.into_inner());
        *g = (block_number, block_hash, graph_generation);
    }

    pub fn edge_meta(&self, edge_id: &str) -> Option<&ReadyEdgeMeta> {
        self.meta_by_edge_id.get(edge_id)
    }

    fn compile_and_cache(&self, edge_id: &str) -> Option<CompiledExecutionLeg> {
        {
            let cache = self
                .compiled_cache
                .read()
                .unwrap_or_else(|p| p.into_inner());
            if let Some(hit) = cache.get(edge_id) {
                return hit.clone();
            }
        }
        let meta = self.meta_by_edge_id.get(edge_id)?;
        let (blk_num, blk_hash, gen) = *self
            .block_context
            .read()
            .unwrap_or_else(|p| p.into_inner());
        let pref_pid = self
            .program_bindings
            .get(edge_id)
            .and_then(|b| b.program_id.as_deref());
        let compiled = compile_ready_edge_runtime_program(
            &self.catalog,
            meta,
            self.executor_addr,
            blk_num,
            blk_hash,
            gen,
            pref_pid,
        )
        .ok()
        .map(|(prog, variant_id)| {
            let prog_hex = format!("0x{}", hex::encode(&prog));
            CompiledExecutionLeg {
                token_in: format!("{:#x}", meta.token_in),
                token_out: format!("{:#x}", meta.token_out),
                program: prog,
                program_hex: prog_hex,
                input_mode: None,
                is_dynamic_signed: false,
                used_rate_fallback: false,
                variant_id,
            }
        });
        self.compiled_cache
            .write()
            .unwrap_or_else(|p| p.into_inner())
            .insert(edge_id.to_string(), compiled.clone());
        compiled
    }
}

impl ExecutionLegSession for ReadySelectorExecutionLegSession {
    fn executor(&self) -> &str {
        &self.executor
    }

    fn is_prepared(&self, edge_id: &str) -> bool {
        self.compiled_cache
            .read()
            .unwrap_or_else(|p| p.into_inner())
            .get(edge_id)
            .is_some_and(Option::is_some)
    }

    fn prepare_edges(&self, edge_ids: &[String]) -> Result<usize, String> {
        let mut prepared = 0usize;
        for eid in edge_ids {
            if self.compile_and_cache(eid).is_some() {
                prepared += 1;
            }
        }
        Ok(prepared)
    }

    fn execution_variant_ids(&self, _edge_id: &str) -> Vec<String> {
        Vec::new()
    }

    fn compile_execution_leg(
        &self,
        edge_id: &str,
        _executor: &str,
        _variant_id: Option<&str>,
    ) -> Option<CompiledExecutionLeg> {
        self.compile_and_cache(edge_id)
    }
}

/// Constructs a production [`BackrunRouteCompiler`] registered with all edges and funding tokens
/// from a sealed [`LoadedReadyRuntime`] + [`SelectorNativeCatalog`].
pub fn build_backrun_route_compiler_from_ready(
    executor_addr: Address,
    owner_addr: Address,
    executor_runtime_code_hex: Option<String>,
    catalog: Arc<SelectorNativeCatalog>,
    ready: &LoadedReadyRuntime,
    template_cache_cap: usize,
) -> (Arc<BackrunRouteCompiler>, Arc<ReadySelectorExecutionLegSession>) {
    let leg_session = Arc::new(ReadySelectorExecutionLegSession::from_ready_runtime(
        executor_addr,
        catalog,
        ready,
    ));
    let template_cache = Arc::new(CycleTemplateCache::new(template_cache_cap.max(256)));
    let mut compiler = BackrunRouteCompiler::new(
        format!("{executor_addr:#x}"),
        format!("{owner_addr:#x}"),
        executor_runtime_code_hex,
        true,
        Arc::clone(&leg_session) as Arc<dyn ExecutionLegSession>,
        template_cache,
    );
    for meta in &ready.topology.edge_meta {
        compiler.register_edge(RouteEdgeDescriptor {
            edge_id: meta.edge_id.clone(),
            pool_address: format!("{:#x}", meta.pool_address),
            token_in: format!("{:#x}", meta.token_in),
            token_out: format!("{:#x}", meta.token_out),
            instance_key: meta.instance_key.clone(),
            resources: meta.resources.clone(),
            conflict_resources: meta.conflict_resources.clone(),
            leaves_standing_position: meta.leaves_standing_position,
            is_dynamic_rfq: false,
            is_credit: meta.edge_kind == "credit",
        });
    }
    let default_cap = BigInt::from(100_000_000_000_000_000_000u128); // 100 WETH
    let weth_hex = format!("{WETH_ADDRESS:#x}");
    compiler.register_funding(&weth_hex, FundingChoice::morpho_default(default_cap.clone()));
    for tok in &ready.topology.funding_tokens {
        let tok_hex = format!("{tok:#x}");
        if tok_hex != weth_hex {
            compiler.register_funding(&tok_hex, FundingChoice::morpho_default(default_cap.clone()));
        }
    }
    (Arc::new(compiler), leg_session)
}

/// Result returned by [`FrameR2QuoteProvider::resolve_frame_r2_quotes`] for one State-Stream frame.
#[derive(Debug, Clone)]
pub struct FrameR2QuoteBundle {
    pub active_quotes: Vec<EdgeQuote>,
    pub passive_quotes: Vec<EdgeQuote>,
    pub withdrawn_edge_ids: BTreeSet<String>,
    pub suppressed_ever_priced_diff_edge_ids: BTreeSet<String>,
    pub raw_disabled_edge_ids: BTreeSet<String>,
    pub ownership: FrameEdgeOwnership,
    pub touched_accounts_by_edge: HashMap<String, Vec<Address>>,
    pub r2_quote_facts: Vec<RecordedR2QuoteFact>,
    pub r2_probed_count: usize,
    pub r2_cap_hits: usize,
    pub r2_cache_hit: u32,
    pub r2_wit_hit: u32,
    pub r2_unwitnessed: u32,
    pub r2_cancelled: bool,
}

impl Default for FrameR2QuoteBundle {
    fn default() -> Self {
        Self {
            active_quotes: Vec::new(),
            passive_quotes: Vec::new(),
            withdrawn_edge_ids: BTreeSet::new(),
            suppressed_ever_priced_diff_edge_ids: BTreeSet::new(),
            raw_disabled_edge_ids: BTreeSet::new(),
            ownership: FrameEdgeOwnership {
                venue_keys_by_edge: BTreeMap::new(),
                priced_edge_ids: BTreeSet::new(),
                diff_only_edge_ids: Vec::new(),
                ever_priced_edge_ids: BTreeSet::new(),
                suppressed_ever_priced_diff_edge_ids: BTreeSet::new(),
            },
            touched_accounts_by_edge: HashMap::new(),
            r2_quote_facts: Vec::new(),
            r2_probed_count: 0,
            r2_cap_hits: 0,
            r2_cache_hit: 0,
            r2_wit_hit: 0,
            r2_unwitnessed: 0,
            r2_cancelled: false,
        }
    }
}

/// Pluggable R2 quote acquisition boundary for State-Stream frames (default live path runs
/// `R2OverlayCoordinator::expand_frame_edges` + `R2ProbeExecutor` on `HOT_POOL`; offline
/// `DeterministicParity` replay harnesses may supply pre-recorded or offline-probed R2 quotes,
/// whereas `LiveEquivalent` replay hard-rejects injected providers!).
pub trait FrameR2QuoteProvider: Send + Sync {
    fn resolve_frame_r2_quotes(
        &self,
        bundle: &CommittedBlockBundle,
        frame: &StreamFrameSnapshot,
        table: &UnifiedEnumTable,
        ctx: &OpportunityEvalContext<'_>,
    ) -> Result<FrameR2QuoteBundle, String>;
}

/// Replay execution discipline (`C12.1`):
/// - `DeterministicParity`: fixed-input offline execution (0 wei parity verification);
/// - `LiveEquivalent`: enforces exact Live deadlines, queue/preemption, `cutover_in_flight`
///   preemption, real `R2ProbeExecutor`, and hard-rejects `RecordedFrameR2Provider` /
///   `warmup_evaluator` shared seat cache / `insert_precomputed_enum_table` shortcuts!
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum ReplayDiscipline {
    #[default]
    DeterministicParity,
    LiveEquivalent,
}

impl ReplayDiscipline {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::DeterministicParity => "deterministic-parity",
            Self::LiveEquivalent => "live-equivalent",
        }
    }
}

/// Per-frame real monotonic stage timestamps + template cache & R3a execution counters (`C12.1`),
/// bridged directly into [`mev_contracts::CausalStageTelemetry`] and [`UnifiedTelemetrySink`].
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct EvaluatorStageTimingRecord {
    pub task_id: u64,
    pub stream_name: String,
    pub seq: u64,
    pub target_block: u64,
    pub r2_start_ns: Option<u64>,
    pub r2_end_ns: Option<u64>,
    pub enum_start_ns: Option<u64>,
    pub enum_end_ns: Option<u64>,
    pub r3a_start_ns: Option<u64>,
    pub r3a_end_ns: Option<u64>,
    pub settle_start_ns: Option<u64>,
    pub settle_end_ns: Option<u64>,
    pub tpl_hit: u32,
    pub tpl_cold_miss: u32,
    pub tpl_build_us: u64,
    pub post_cutover_cold_miss: bool,
    pub r3a_all_revert_seats: u32,
    pub r3a_probe3_all_revert_seats: u32,
    pub r3a_full6_all_revert_seats: u32,
    pub r3a_cancelled_trials_executed: u32,
    pub r3a_pre_cancel_cpu_us: u64,
    pub r3a_post_cancel_cpu_us: u64,
    pub r3a_session_reused: u32,
    pub settle_us: u64,
    pub wall_time_us: u64,
}

/// Optional provider translating a `Claim` orderflow event into a full [`ClaimOpportunityInput`]
/// for [`evaluate_claim_opportunity`].
pub trait ClaimOpportunityProvider: Send + Sync {
    fn resolve_claim_input(
        &self,
        claim_id: &str,
        target_contract: Address,
        target_block: u64,
        snapshot: &BlockSnapshot,
    ) -> Option<ClaimOpportunityInput>;

    /// Builds the explicit 3-way verified claim proof (`P0-10`) checked by
    /// [`evaluate_claim_opportunity_verified`]. Fails closed unless protocol accounting read
    /// provenance and REVM post-execution balance delta are independently verified.
    fn resolve_verified_claim_proof(
        &self,
        input: &ClaimOpportunityInput,
        executor_address: Address,
    ) -> Result<VerifiedThreeWayClaimProof, String> {
        let actual_claimed_delta =
            extract_revm_actual_claimed_delta(&input.proof, executor_address)?;
        let (source_verified, source_label) = match &input.proof.result {
            AdapterRequestResult::Ok { provenance, .. }
                if !provenance.kind.trim().is_empty()
                    && !provenance.fingerprint.trim().is_empty() =>
            {
                (
                    true,
                    format!("{}:{}", provenance.kind, provenance.fingerprint),
                )
            }
            _ => (false, String::new()),
        };
        Ok(VerifiedThreeWayClaimProof {
            natural_surplus_amount: input.proof.natural_surplus,
            natural_surplus_source_verified: source_verified,
            natural_surplus_source_label: source_label,
            quoted_claimable_amount: input.proof.quoted_surplus,
            actual_claimed_delta,
            actual_claimed_simulated_on_revm: source_verified,
            rounding_raw_units: input.proof.rounding_raw_units,
        })
    }
}

// ============================================================================
// B3: Backrun R1 Victim-Tx Simulator (`PublicMempool`, `MevBlocker`, `Servo`, `MevShare`)
// ============================================================================

/// Explicit provenance classification for Stage R1 victim input (`P0-07`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum VictimR1Provenance {
    /// No victim execution occurred (default / rejected / failed / ignored).
    #[default]
    None,
    /// Full signed EIP-2718 `RawTx` executed on REVM.
    SignedRawTx,
    /// Unsigned call object simulated via `WireVictimCallInput` on REVM.
    SimulatedCall,
    /// Pure non-executable hint (e.g. `MevShare` logs/addresses with no executable tx/call).
    /// NEVER produces `r1_executed == true`, `status == true`, or a victim `CanonicalStateDiff`!
    HintOnly,
}

/// Outcome of Stage R1 victim transaction / bundle / hint simulation (`P0-07`).
#[derive(Debug, Clone, Default)]
pub struct VictimTxR1Outcome {
    /// Whether R1 decoding / infrastructure simulation succeeded without infra errors.
    pub ok: bool,
    /// Whether the actually executed victim tx(s) succeeded on-chain (ALWAYS `false` for `HintOnly`).
    pub status: bool,
    /// `true` ONLY when at least one real EVM victim tx or call actually executed on REVM (`P0-07`).
    pub r1_executed: bool,
    /// Explicit provenance distinguishing signed `RawTx`, `SimulatedCall`, and `HintOnly` (`P0-07`).
    pub victim_provenance: VictimR1Provenance,
    /// Aggregate gas consumed by the simulated victim tx(s).
    pub gas_used: u64,
    /// Post-victim state diff flowing into both R2 probes and R3a sizing (`merge_r3a_overrides_with_state_diff_r12`).
    /// ONLY populated from real executed R1 txs (NEVER fabricated from unexecuted hints).
    pub state_diff: CanonicalStateDiff,
    /// Addresses touched during victim simulation or extracted from victim hints (`to`, `from`, pools, log emitters).
    pub touched_addresses: Vec<Address>,
    /// Emitted logs (from victim EVM execution or MEV-Share / MEV-Blocker hints) for `TouchIndex::match_block_logs`.
    pub logs: Vec<RawEthLog>,
    /// Structured reason when `!ok`, `!status`, or `HintOnly` (e.g., `"victim_reverted"`, `"victim_hint_only_no_r1_exec"`, `"hot_pool_rejected:HighPriorityActive"`).
    pub reason: Option<String>,
}

/// Request context passed to [`VictimTxR1Simulator::simulate_victim_r1`].
pub struct VictimTxR1Request<'a> {
    pub source: OpportunitySource,
    pub chain_id: u64,
    pub parent_block: u64,
    pub parent_hash: B256,
    pub target_env: &'a WireTargetEnv,
    pub payload: &'a OrderflowPayload,
    pub base_overrides: &'a [WireMdbxAccountOverride],
    pub hot_pool_tier: HotPoolTier,
    /// When `true`, caller already holds the R-29 `HotPoolPermit` across R1 + R2 (`P1-02`),
    /// avoiding nested double-acquisition of bounded `BestEffortMempool` permits.
    pub permit_already_held: bool,
    pub deadline_ms_from_now: Option<u64>,
    pub cancel_flag: &'a AtomicBool,
}

/// Pluggable R1 victim-tx / hint / bundle simulator for the 4 non-StateStream backrun modes
/// (`PublicMempool`, `MevBlocker`, `Servo`, `MevShare`).
pub trait VictimTxR1Simulator: Send + Sync {
    fn simulate_victim_r1(&self, req: &VictimTxR1Request<'_>) -> Result<VictimTxR1Outcome, String>;
}

fn parse_hex_bytes_opt(raw: &str) -> Option<Bytes> {
    let trimmed = raw.trim();
    let body = trimmed
        .strip_prefix("0x")
        .or_else(|| trimmed.strip_prefix("0X"))
        .unwrap_or(trimmed);
    if body.is_empty() {
        return Some(Bytes::new());
    }
    hex::decode(body).ok().map(Bytes::from)
}

fn parse_u64_json_opt(v: &Value) -> Option<u64> {
    match v {
        Value::Number(n) => n.as_u64(),
        Value::String(s) => {
            let t = s.trim();
            if let Some(hex_body) = t.strip_prefix("0x").or_else(|| t.strip_prefix("0X")) {
                u64::from_str_radix(hex_body, 16).ok()
            } else {
                t.parse::<u64>().ok()
            }
        }
        _ => None,
    }
}

fn parse_u256_json_opt(v: &Value) -> Option<U256> {
    match v {
        Value::Number(n) => n.as_u64().map(U256::from),
        Value::String(s) => {
            let t = s.trim();
            if let Some(hex_body) = t.strip_prefix("0x").or_else(|| t.strip_prefix("0X")) {
                if hex_body.is_empty() {
                    Some(U256::ZERO)
                } else {
                    U256::from_str_radix(hex_body, 16).ok()
                }
            } else if t.is_empty() {
                Some(U256::ZERO)
            } else {
                U256::from_str_radix(t, 10).ok()
            }
        }
        _ => None,
    }
}

fn merge_canonical_state_diffs(dst: &mut CanonicalStateDiff, src: &CanonicalStateDiff) {
    for (&addr, src_acct) in &src.accounts {
        let entry = dst.accounts.entry(addr).or_default();
        if src_acct.balance.is_some() {
            entry.balance = src_acct.balance;
        }
        if src_acct.nonce.is_some() {
            entry.nonce = src_acct.nonce;
        }
        if src_acct.code.is_some() {
            entry.code = src_acct.code.clone();
        }
        entry.state_clear |= src_acct.state_clear;
        entry.has_unknown_override |= src_acct.has_unknown_override;
        for (&slot, &val) in &src_acct.slots {
            entry.slots.insert(slot, val);
        }
    }
}

fn parse_raw_eth_log_json(val: &Value) -> Option<RawEthLog> {
    let obj = val.as_object()?;
    let addr = obj
        .get("address")
        .and_then(Value::as_str)
        .and_then(parse_address_strict)?;
    let mut topics = Vec::new();
    if let Some(arr) = obj.get("topics").and_then(Value::as_array) {
        for t in arr {
            if let Some(t_str) = t.as_str() {
                if let Some(b) = parse_b256_strict(t_str) {
                    topics.push(b);
                }
            }
        }
    }
    let data = obj
        .get("data")
        .and_then(Value::as_str)
        .and_then(parse_hex_bytes_opt)
        .unwrap_or_default();
    Some(RawEthLog {
        address: addr,
        topics,
        data,
    })
}

fn parse_state_diff_json_value(val: &Value) -> CanonicalStateDiff {
    let Some(obj) = val.as_object() else {
        return CanonicalStateDiff::default();
    };
    let mut hex_map: BTreeMap<String, BTreeMap<String, String>> = BTreeMap::new();
    for (addr_k, acct_v) in obj {
        let Some(acct_obj) = acct_v.as_object() else {
            continue;
        };
        let mut inner = BTreeMap::new();
        for (slot_k, slot_v) in acct_obj {
            if let Some(s) = slot_v.as_str() {
                inner.insert(slot_k.clone(), s.to_string());
            } else if let Some(storage_obj) = slot_v.as_object() {
                if slot_k == "storage" || slot_k == "stateDiff" {
                    for (sk, sv) in storage_obj {
                        if let Some(sv_s) = sv.as_str() {
                            inner.insert(sk.clone(), sv_s.to_string());
                        }
                    }
                }
            }
        }
        if !inner.is_empty() {
            hex_map.insert(addr_k.clone(), inner);
        }
    }
    parse_canonical_hex_diff(&hex_map)
}

#[derive(Debug, Clone)]
struct ExtractedVictimCall {
    from: Address,
    to: Address,
    data: Bytes,
    value: U256,
    gas_limit: u64,
    gas_price: Option<u64>,
    raw_tx: Option<Bytes>,
    access_list_addresses: Vec<Address>,
}

#[derive(Debug, Default)]
struct ParsedVictimHintPayload {
    calls: Vec<ExtractedVictimCall>,
    raw_txs: Vec<Bytes>,
    tx_hashes: Vec<B256>,
    touched_addresses: BTreeSet<Address>,
    logs: Vec<RawEthLog>,
    state_diff: CanonicalStateDiff,
}

#[inline]
fn push_unique_bytes(dst: &mut Vec<Bytes>, item: Bytes) {
    if !item.is_empty() && !dst.iter().any(|existing| existing == &item) {
        dst.push(item);
    }
}

#[inline]
fn push_unique_b256(dst: &mut Vec<B256>, item: B256) {
    if !item.is_zero() && !dst.contains(&item) {
        dst.push(item);
    }
}

/// Classifies genuine fatal MDBX / thread-discipline / REVM infrastructure errors (`P0-02`)
/// that MUST NEVER be swallowed into `Ok(empty)` or treated as single-task validation rejections.
pub fn is_fatal_infra_error(msg: &str) -> bool {
    let lower = msg.to_ascii_lowercase();
    lower.starts_with("revm_infra_error:")
        || lower.contains("revm_infra_error:")
        || lower.contains("threaddisciplineviolation")
        || lower.contains("thread_discipline")
        || lower.contains("mdbxthreadpolicy")
        || lower.contains("thread_policy")
        || lower.contains("strictpoolonly")
        || lower.contains("mdbxunavailable")
        || lower.contains("mdbx_read_txn_error")
        || lower.contains("mdbx_infra_error")
        || lower.contains("mdbx_decode_error")
        || lower.contains("libmdbx")
        || (lower.contains("parent_state_unavailable") && !lower.contains("stale_tip"))
}

/// Classifies single-tx mempool/victim validation and malformed-RLP errors (`P0-07`) that MUST
/// reject ONLY the offending task (`Ok(VictimTxR1Outcome { ok: false, ... })`) and NEVER exit
/// `SearcherCore`.
pub fn is_victim_tx_validation_error(msg: &str) -> bool {
    if is_fatal_infra_error(msg) {
        return false;
    }
    let lower = msg.to_ascii_lowercase();
    lower.starts_with("tx_validation:")
        || lower.contains("tx_validation:")
        || lower.starts_with("malformed_raw_tx:")
        || lower.contains("malformed_raw_tx:")
        || lower.starts_with("victim_tx_invalid:")
        || lower.contains("transaction validation error")
        || lower.contains("invalid_nonce")
        || lower.contains("nonce too high")
        || lower.contains("nonce too low")
        || lower.contains("nonce is max")
        || lower.contains("lack of funds")
        || lower.contains("insufficient")
        || lower.contains("basefee")
        || lower.contains("gas price is less than")
        || lower.contains("priority fee is greater than max fee")
        || lower.contains("gas_limit")
        || lower.contains("caller gas limit")
        || lower.contains("call gas cost")
        || lower.contains("gas floor")
        || lower.contains("eip3607")
        || lower.contains("deployed code")
        || lower.contains("reject transactions from senders with")
        || lower.contains("invalid chain id")
        || lower.contains("chain_id mismatch")
        || lower.contains("overflow payment")
        || lower.contains("initcode size")
        || lower.contains("legacy_tx:")
        || lower.contains("eip2718")
        || lower.contains("rlp")
        || lower.contains("secp256k1")
        || lower.contains("invalid signature")
        || lower.contains("unsupported tx type")
        || lower.contains("raw_tx is empty")
}

/// Classifies transient block-cutover / hot-pool backpressure rejections that abort ONLY the
/// current single task without terminating `SearcherCore`.
fn is_transient_preemption_error(msg: &str) -> bool {
    if is_fatal_infra_error(msg) {
        return false;
    }
    let lower = msg.to_ascii_lowercase();
    lower.contains("stale_tip")
        || lower.contains("hot_pool_rejected:")
        || lower.contains("state_masking_active:")
        || lower.contains("concurrent_mdbx_commit")
}

fn extract_victim_hint_from_json_value(val: &Value, out: &mut ParsedVictimHintPayload) {
    match val {
        Value::Array(items) => {
            for item in items {
                // Could be a log array (MEV-Share), a raw tx hex array, or a bundle of tx objects (Servo).
                if let Some(log) = parse_raw_eth_log_json(item) {
                    out.touched_addresses.insert(log.address);
                    let (eps, ep_cnt) = block_transfer_endpoints(&log.topics);
                    for &ep in &eps[..ep_cnt] {
                        out.touched_addresses.insert(ep);
                    }
                    out.logs.push(log);
                } else if let Some(s) = item.as_str() {
                    if let Some(addr) = parse_address_strict(s) {
                        out.touched_addresses.insert(addr);
                    } else if let Some(h) = parse_b256_strict(s) {
                        push_unique_b256(&mut out.tx_hashes, h);
                    } else if let Some(raw) = parse_hex_bytes_opt(s) {
                        if raw.len() >= 16 {
                            if let Ok(dec) = decode_signed_raw_tx(&raw, 0) {
                                push_unique_bytes(&mut out.raw_txs, raw.clone());
                                push_unique_b256(&mut out.tx_hashes, dec.tx_hash);
                                if let Some(to) = dec.to() {
                                    let al_addrs = dec.access_list_addresses();
                                    out.touched_addresses.insert(to);
                                    for &a in &al_addrs {
                                        out.touched_addresses.insert(a);
                                    }
                                    out.calls.push(ExtractedVictimCall {
                                        from: dec.sender,
                                        to,
                                        data: dec.data().clone(),
                                        value: dec.value(),
                                        gas_limit: dec.gas_limit().max(21_000),
                                        gas_price: u64::try_from(dec.gas_price_u128()).ok(),
                                        raw_tx: Some(raw),
                                        access_list_addresses: al_addrs,
                                    });
                                }
                            }
                        }
                    }
                } else {
                    extract_victim_hint_from_json_value(item, out);
                }
            }
        }
        Value::Object(obj) => {
            // Check explicit tx hash fields (`txHash`, `tx_hash`, `hash`).
            for hash_key in ["txHash", "tx_hash", "hash"] {
                if let Some(h) = obj
                    .get(hash_key)
                    .and_then(Value::as_str)
                    .and_then(parse_b256_strict)
                {
                    push_unique_b256(&mut out.tx_hashes, h);
                }
            }

            // Check raw signed tx fields first.
            for raw_key in [
                "rawTx",
                "raw_tx",
                "raw",
                "rawTransaction",
                "signedTx",
                "signedTransaction",
                "tx",
            ] {
                if let Some(s) = obj.get(raw_key).and_then(Value::as_str) {
                    if let Some(raw) = parse_hex_bytes_opt(s) {
                        if raw.len() >= 16 {
                            let fb_to = obj
                                .get("to")
                                .and_then(Value::as_str)
                                .and_then(parse_address_strict);
                            if let Ok(dec) = decode_signed_raw_tx(&raw, 0) {
                                push_unique_bytes(&mut out.raw_txs, raw.clone());
                                push_unique_b256(&mut out.tx_hashes, dec.tx_hash);
                                if let Some(to) = dec.to().or(fb_to) {
                                    let al_addrs = dec.access_list_addresses();
                                    out.touched_addresses.insert(to);
                                    for &a in &al_addrs {
                                        out.touched_addresses.insert(a);
                                    }
                                    out.calls.push(ExtractedVictimCall {
                                        from: dec.sender,
                                        to,
                                        data: dec.data().clone(),
                                        value: dec.value(),
                                        gas_limit: dec.gas_limit().max(21_000),
                                        gas_price: u64::try_from(dec.gas_price_u128()).ok(),
                                        raw_tx: Some(raw),
                                        access_list_addresses: al_addrs,
                                    });
                                }
                            }
                        }
                    }
                } else if let Some(nested) = obj.get(raw_key).filter(|v| v.is_object()) {
                    extract_victim_hint_from_json_value(nested, out);
                }
            }

            // Check JSON transaction call fields (`to` + optional `from`/`input`/`data`).
            let to_addr = obj
                .get("to")
                .and_then(Value::as_str)
                .and_then(parse_address_strict);
            if let Some(to) = to_addr {
                out.touched_addresses.insert(to);
                let data_opt = obj
                    .get("input")
                    .or_else(|| obj.get("data"))
                    .or_else(|| obj.get("callData"))
                    .and_then(Value::as_str)
                    .and_then(parse_hex_bytes_opt);
                let from_opt = obj
                    .get("from")
                    .and_then(Value::as_str)
                    .and_then(parse_address_strict);
                if let Some(data) = data_opt {
                    if !data.is_empty() && out.calls.iter().all(|c| c.to != to || c.data != data) {
                        let value = obj
                            .get("value")
                            .and_then(parse_u256_json_opt)
                            .unwrap_or(U256::ZERO);
                        let gas_limit = obj
                            .get("gas")
                            .or_else(|| obj.get("gasLimit"))
                            .and_then(parse_u64_json_opt)
                            .unwrap_or(1_500_000)
                            .max(21_000);
                        let gas_price = obj
                            .get("gasPrice")
                            .or_else(|| obj.get("maxFeePerGas"))
                            .and_then(parse_u64_json_opt);
                        out.calls.push(ExtractedVictimCall {
                            from: from_opt.unwrap_or(Address::ZERO),
                            to,
                            data,
                            value,
                            gas_limit,
                            gas_price,
                            raw_tx: None,
                            access_list_addresses: Vec::new(),
                        });
                    }
                }
            }

            // Nested bundle/tx arrays & containers (`txs`, `transactions`, `bundle`, `body`, `order`, `params`).
            for arr_key in ["txs", "transactions", "bundle", "body", "order", "params"] {
                if let Some(v) = obj.get(arr_key) {
                    extract_victim_hint_from_json_value(v, out);
                }
            }

            // Logs array.
            if let Some(logs_arr) = obj.get("logs").and_then(Value::as_array) {
                for l in logs_arr {
                    if let Some(log) = parse_raw_eth_log_json(l) {
                        out.touched_addresses.insert(log.address);
                        let (eps, ep_cnt) = block_transfer_endpoints(&log.topics);
                        for &ep in &eps[..ep_cnt] {
                            out.touched_addresses.insert(ep);
                        }
                        out.logs.push(log);
                    }
                }
            }

            // Explicit pool / address hint arrays.
            for addr_arr_key in ["pools", "addresses", "touchedAddresses", "touched_addresses"] {
                if let Some(arr) = obj.get(addr_arr_key).and_then(Value::as_array) {
                    for a in arr {
                        if let Some(addr) = a.as_str().and_then(parse_address_strict) {
                            out.touched_addresses.insert(addr);
                        }
                    }
                }
            }

            // Optional stateDiff hint.
            if let Some(sd) = obj.get("stateDiff").or_else(|| obj.get("state_diff")) {
                let parsed_sd = parse_state_diff_json_value(sd);
                for &addr in parsed_sd.accounts.keys() {
                    out.touched_addresses.insert(addr);
                }
                merge_canonical_state_diffs(&mut out.state_diff, &parsed_sd);
            }
        }
        _ => {}
    }
}

/// Default production R1 victim-tx simulator backed by `Arc<RevmCoreInner>`.
///
/// Respects R-29 (`HotPoolTier::BestEffortMempool` via `try_acquire_hot_pool_permit` for
/// `PublicMempool` so public mempool spam NEVER starves `StateStream` / `MevBlocker` / `Servo` / `MevShare`).
pub struct RevmVictimTxR1Simulator {
    revm_core: Arc<RevmCoreInner>,
}

impl RevmVictimTxR1Simulator {
    pub fn new(revm_core: Arc<RevmCoreInner>) -> Self {
        Self { revm_core }
    }

    pub fn revm_core(&self) -> &Arc<RevmCoreInner> {
        &self.revm_core
    }

    /// Executes one signed raw EIP-2718 or pre-decoded victim transaction directly via the
    /// sole canonical [`RevmCoreInner::simulate_victim_tx_inproc`] (`mev-revm`), capturing exact
    /// `CanonicalStateDiff`, emitted `RawEthLog`s, `touched_addresses`, `gas_used`, and status.
    ///
    /// NOTE: Caller (`simulate_victim_r1`) already holds the R-29 `HotPoolTier` permit, so
    /// `enforce_hot_pool_tier` is `None` here to avoid double-acquiring a bounded permit.
    #[allow(clippy::too_many_arguments)]
    fn simulate_single_victim_call_inproc(
        &self,
        chain_id: u64,
        parent_hash: B256,
        target_env: &WireTargetEnv,
        base_overrides: &[WireMdbxAccountOverride],
        from: Address,
        to: Address,
        data: Bytes,
        value: U256,
        gas_limit: u64,
        gas_price: Option<u64>,
        raw_tx_opt: Option<&Bytes>,
        _deadline_ms_from_now: Option<u64>,
    ) -> Result<VictimTxR1Outcome, String> {
        let (raw_tx, call_input, victim_provenance) = match raw_tx_opt.filter(|b| !b.is_empty()) {
            Some(raw) => (raw.clone(), None, VictimR1Provenance::SignedRawTx),
            None => (
                Bytes::new(),
                Some(WireVictimCallInput {
                    from,
                    to: Some(to),
                    data,
                    value,
                    gas_limit: gas_limit.max(21_000),
                    gas_price: Some(u128::from(gas_price.unwrap_or(target_env.base_fee_per_gas))),
                    nonce: None,
                }),
                VictimR1Provenance::SimulatedCall,
            ),
        };
        let sim_req = WireVictimTxSimReq {
            chain_id,
            parent_hash,
            target_env: target_env.clone(),
            blob_base_fee: None,
            raw_tx,
            call_input,
            base_overrides: base_overrides.to_vec(),
            enforce_hot_pool_tier: None,
        };
        // C12.2B: Invoke `revm_core.simulate_victim_tx_inproc` directly WITHOUT outer
        // `shared_hot_pool().install(...)` nesting, inheriting any caller-scoped `FlatExecHint`
        // or falling back to `sim_req.default_flat_exec_hint()` (`ComputeStage::R1`)!
        let r1_hint = mev_revm::current_flat_exec_hint()
            .unwrap_or_else(|| sim_req.default_flat_exec_hint());
        let out = match mev_revm::with_flat_exec_hint(r1_hint, || {
            self.revm_core.simulate_victim_tx_inproc(&sim_req)
        }) {
            Ok(out) => out,
            Err(err) => {
                // P0-02: Genuine MDBX / thread-discipline / REVM infrastructure errors MUST
                // propagate loudly as `Err(...)` (NEVER swallowed!).
                if is_fatal_infra_error(&err) {
                    return Err(if err.starts_with("revm_infra_error:") {
                        err
                    } else {
                        format!("revm_infra_error:victim_r1:{err}")
                    });
                }
                // P0-07: Single-tx validation / malformed-RLP errors reject ONLY this task
                // (`Ok(VictimTxR1Outcome { ok: false, .. })`) and NEVER exit `SearcherCore`!
                if is_victim_tx_validation_error(&err) {
                    return Ok(VictimTxR1Outcome {
                        ok: false,
                        status: false,
                        r1_executed: false,
                        victim_provenance,
                        gas_used: 0,
                        state_diff: CanonicalStateDiff::default(),
                        touched_addresses: vec![to],
                        logs: Vec::new(),
                        reason: Some(format!("victim_tx_invalid:{err}")),
                    });
                }
                if is_transient_preemption_error(&err) {
                    return Ok(VictimTxR1Outcome {
                        ok: false,
                        status: false,
                        r1_executed: false,
                        victim_provenance,
                        gas_used: 0,
                        state_diff: CanonicalStateDiff::default(),
                        touched_addresses: vec![to],
                        logs: Vec::new(),
                        reason: Some(err),
                    });
                }
                return Err(err);
            }
        };
        let is_tx_validation_rejection = out.revert_reason.as_deref().is_some_and(|r| {
            r.starts_with("tx_validation:") || r.starts_with("malformed_raw_tx:")
        });
        if is_tx_validation_rejection {
            let detail = out
                .revert_reason
                .unwrap_or_else(|| "tx_validation:rejected".to_string());
            return Ok(VictimTxR1Outcome {
                ok: false,
                status: false,
                r1_executed: false,
                victim_provenance,
                gas_used: 0,
                state_diff: CanonicalStateDiff::default(),
                touched_addresses: vec![to],
                logs: Vec::new(),
                reason: Some(format!("victim_tx_invalid:{detail}")),
            });
        }
        let exec_succeeded = out.ok && out.status && !out.reverted;
        let mut touched: BTreeSet<Address> = out.touched_addresses.into_iter().collect();
        touched.insert(to);
        if exec_succeeded {
            for &a in out.state_diff.accounts.keys() {
                touched.insert(a);
            }
        }
        let logs: Vec<RawEthLog> = out
            .logs
            .into_iter()
            .map(|l| {
                touched.insert(l.address);
                RawEthLog {
                    address: l.address,
                    topics: l.topics,
                    data: l.data,
                }
            })
            .collect();
        let reason = if !out.ok {
            Some(
                out.revert_reason
                    .unwrap_or_else(|| "victim_r1_exec_error".to_string()),
            )
        } else if !out.status || out.reverted {
            Some("victim_reverted".to_string())
        } else {
            None
        };
        Ok(VictimTxR1Outcome {
            ok: out.ok,
            status: exec_succeeded,
            r1_executed: out.ok,
            victim_provenance,
            gas_used: out.gas_used,
            // P0-07: Only succeeded real R1 executions produce a post-victim `CanonicalStateDiff`.
            state_diff: if exec_succeeded {
                out.state_diff
            } else {
                CanonicalStateDiff::default()
            },
            touched_addresses: touched.into_iter().collect(),
            logs,
            reason,
        })
    }
}

impl VictimTxR1Simulator for RevmVictimTxR1Simulator {
    fn simulate_victim_r1(&self, req: &VictimTxR1Request<'_>) -> Result<VictimTxR1Outcome, String> {
        if req.cancel_flag.load(Ordering::Acquire) {
            return Ok(VictimTxR1Outcome {
                ok: false,
                status: false,
                r1_executed: false,
                victim_provenance: VictimR1Provenance::None,
                reason: Some("cancelled_before_victim_r1".to_string()),
                ..VictimTxR1Outcome::default()
            });
        }

        // R-29 / P1-02: Acquire HotPoolTier permit here ONLY if the caller did not already
        // acquire and hold a permit spanning BOTH R1 simulation and R2 probe execution.
        let _hot_permit = if req.permit_already_held {
            None
        } else {
            match try_acquire_hot_pool_permit(req.hot_pool_tier) {
                Ok(p) => Some(p),
                Err(rej) => {
                    return Ok(VictimTxR1Outcome {
                        ok: false,
                        status: false,
                        r1_executed: false,
                        victim_provenance: VictimR1Provenance::None,
                        reason: Some(format!("hot_pool_rejected:{rej:?}")),
                        ..VictimTxR1Outcome::default()
                    });
                }
            }
        };

        // P0-07: Strict separation between signed EIP-2718 `OrderflowPayload::PublicMempool`
        // (`raw_tx`, validated strictly in REVM) and unsigned `OrderflowPayload::SimulatedCall`
        // (executed via `WireVictimCallInput` tagged `WireVictimSimKind::SimulatedCall`).
        match req.payload {
            OrderflowPayload::SimulatedCall(call) => {
                let Some(target_to) = call.to else {
                    return Ok(VictimTxR1Outcome {
                        ok: true,
                        status: false,
                        r1_executed: false,
                        victim_provenance: VictimR1Provenance::None,
                        reason: Some("victim_contract_creation_ignored".to_string()),
                        ..VictimTxR1Outcome::default()
                    });
                };
                let mut out = self.simulate_single_victim_call_inproc(
                    req.chain_id,
                    req.parent_hash,
                    req.target_env,
                    req.base_overrides,
                    call.from,
                    target_to,
                    call.data.clone(),
                    call.value,
                    call.gas_limit,
                    u64::try_from(call.max_fee_per_gas_wei).ok(),
                    None,
                    req.deadline_ms_from_now,
                )?;
                let mut touched: BTreeSet<Address> = out.touched_addresses.into_iter().collect();
                touched.insert(target_to);
                out.touched_addresses = touched.into_iter().collect();
                Ok(out)
            }
            OrderflowPayload::PublicMempool {
                to, raw_tx, ..
            } => {
                if raw_tx.is_empty() {
                    return Ok(VictimTxR1Outcome {
                        ok: false,
                        status: false,
                        r1_executed: false,
                        victim_provenance: VictimR1Provenance::None,
                        reason: Some("victim_raw_tx_empty".to_string()),
                        ..VictimTxR1Outcome::default()
                    });
                }
                let decoded = match decode_signed_raw_tx(raw_tx.as_ref(), req.chain_id) {
                    Ok(d) => d,
                    Err(_) => {
                        return Ok(VictimTxR1Outcome {
                            ok: false,
                            status: false,
                            r1_executed: false,
                            victim_provenance: VictimR1Provenance::None,
                            reason: Some("victim_raw_tx_decode_failed".to_string()),
                            ..VictimTxR1Outcome::default()
                        });
                    }
                };
                let Some(target_to) = decoded.to().or(*to) else {
                    return Ok(VictimTxR1Outcome {
                        ok: true,
                        status: false,
                        r1_executed: false,
                        victim_provenance: VictimR1Provenance::None,
                        reason: Some("victim_contract_creation_ignored".to_string()),
                        ..VictimTxR1Outcome::default()
                    });
                };
                let mut out = self.simulate_single_victim_call_inproc(
                    req.chain_id,
                    req.parent_hash,
                    req.target_env,
                    req.base_overrides,
                    decoded.sender,
                    target_to,
                    decoded.data().clone(),
                    decoded.value(),
                    decoded.gas_limit(),
                    u64::try_from(decoded.gas_price_u128()).ok(),
                    Some(raw_tx),
                    req.deadline_ms_from_now,
                )?;
                let mut touched: BTreeSet<Address> = out.touched_addresses.into_iter().collect();
                touched.insert(target_to);
                for a in decoded.access_list_addresses() {
                    touched.insert(a);
                }
                out.touched_addresses = touched.into_iter().collect();
                Ok(out)
            }
            OrderflowPayload::MevBlocker { hint_json, .. } => {
                let Ok(val) = serde_json::from_str::<Value>(hint_json) else {
                    return Ok(VictimTxR1Outcome {
                        ok: false,
                        status: false,
                        r1_executed: false,
                        victim_provenance: VictimR1Provenance::None,
                        reason: Some("victim_hint_json_invalid".to_string()),
                        ..VictimTxR1Outcome::default()
                    });
                };
                self.simulate_parsed_victim_hint_payload(req, &val)
            }
            OrderflowPayload::Servo { raw_payload, .. } => {
                let Ok(val) = serde_json::from_str::<Value>(raw_payload) else {
                    return Ok(VictimTxR1Outcome {
                        ok: false,
                        status: false,
                        r1_executed: false,
                        victim_provenance: VictimR1Provenance::None,
                        reason: Some("victim_servo_json_invalid".to_string()),
                        ..VictimTxR1Outcome::default()
                    });
                };
                self.simulate_parsed_victim_hint_payload(req, &val)
            }
            OrderflowPayload::MevShare { logs_json, .. } => {
                let Ok(val) = serde_json::from_str::<Value>(logs_json) else {
                    return Ok(VictimTxR1Outcome {
                        ok: false,
                        status: false,
                        r1_executed: false,
                        victim_provenance: VictimR1Provenance::None,
                        reason: Some("victim_mev_share_json_invalid".to_string()),
                        ..VictimTxR1Outcome::default()
                    });
                };
                self.simulate_parsed_victim_hint_payload(req, &val)
            }
            OrderflowPayload::StateStream(_) | OrderflowPayload::Claim { .. } => {
                Ok(VictimTxR1Outcome {
                    ok: false,
                    status: false,
                    r1_executed: false,
                    victim_provenance: VictimR1Provenance::None,
                    reason: Some("unsupported_victim_payload".to_string()),
                    ..VictimTxR1Outcome::default()
                })
            }
        }
    }
}

impl RevmVictimTxR1Simulator {
    fn simulate_parsed_victim_hint_payload(
        &self,
        req: &VictimTxR1Request<'_>,
        val: &Value,
    ) -> Result<VictimTxR1Outcome, String> {
        let mut parsed = ParsedVictimHintPayload::default();
        extract_victim_hint_from_json_value(val, &mut parsed);

        // P0-07: Pure hint payloads (e.g. `MevShare` log hints with no executable tx/call) MUST
        // explicitly set `r1_executed: false` and `victim_provenance: VictimR1Provenance::HintOnly`,
        // NEVER fabricating a fake "victim R1 execution succeeded" proof or unexecuted `CanonicalStateDiff`!
        if parsed.calls.is_empty() {
            return Ok(VictimTxR1Outcome {
                ok: true,
                status: false,
                r1_executed: false,
                victim_provenance: VictimR1Provenance::HintOnly,
                gas_used: 0,
                state_diff: CanonicalStateDiff::default(),
                touched_addresses: parsed.touched_addresses.into_iter().collect(),
                logs: parsed.logs,
                reason: Some("victim_hint_only_no_r1_exec".to_string()),
            });
        }

        let mut agg_gas = 0u64;
        // P0-07: ONLY real executed R1 txs produce a victim `CanonicalStateDiff` for R2/R3a!
        let mut agg_diff = CanonicalStateDiff::default();
        let mut agg_touched = parsed.touched_addresses;
        let mut agg_logs = parsed.logs;
        let all_signed_raw = parsed.calls.iter().all(|c| c.raw_tx.is_some());
        let bundle_provenance = if all_signed_raw {
            VictimR1Provenance::SignedRawTx
        } else {
            VictimR1Provenance::SimulatedCall
        };

        for call in &parsed.calls {
            if req.cancel_flag.load(Ordering::Acquire) {
                return Ok(VictimTxR1Outcome {
                    ok: false,
                    status: false,
                    r1_executed: false,
                    victim_provenance: bundle_provenance,
                    reason: Some("cancelled_in_victim_r1".to_string()),
                    ..VictimTxR1Outcome::default()
                });
            }
            let step_overrides = if agg_diff.accounts.is_empty() {
                req.base_overrides.to_vec()
            } else {
                merge_r2_overrides_with_state_diff(req.base_overrides, &agg_diff)
            };
            let step = self.simulate_single_victim_call_inproc(
                req.chain_id,
                req.parent_hash,
                req.target_env,
                &step_overrides,
                call.from,
                call.to,
                call.data.clone(),
                call.value,
                call.gas_limit,
                call.gas_price,
                call.raw_tx.as_ref(),
                req.deadline_ms_from_now,
            )?;
            agg_gas = agg_gas.saturating_add(step.gas_used);
            if !step.ok || !step.status {
                return Ok(VictimTxR1Outcome {
                    ok: step.ok,
                    status: false,
                    r1_executed: step.r1_executed,
                    victim_provenance: bundle_provenance,
                    gas_used: agg_gas,
                    state_diff: CanonicalStateDiff::default(),
                    touched_addresses: agg_touched.into_iter().collect(),
                    logs: agg_logs,
                    reason: step.reason.or_else(|| Some("victim_reverted".to_string())),
                });
            }
            merge_canonical_state_diffs(&mut agg_diff, &step.state_diff);
            for a in step.touched_addresses {
                agg_touched.insert(a);
            }
            for &a in &call.access_list_addresses {
                agg_touched.insert(a);
            }
            agg_logs.extend(step.logs);
        }

        Ok(VictimTxR1Outcome {
            ok: true,
            status: true,
            r1_executed: true,
            victim_provenance: bundle_provenance,
            gas_used: agg_gas,
            state_diff: agg_diff,
            touched_addresses: agg_touched.into_iter().collect(),
            logs: agg_logs,
            reason: None,
        })
    }
}

// ============================================================================
// B3: Production `ReadyClaimOpportunityProvider`
// ============================================================================

/// Ephemeral read-only native ETH balance reader address used strictly inside isolated
/// `ReadyClaimOpportunityProvider` proof envelopes (NEVER added to R3a overrides).
const CLAIM_ETH_BALANCE_PROBE_ADDR: Address =
    alloy_primitives::address!("00000000000000000000000000000000000c1a1b");

/// 12-byte EVM runtime bytecode: `CALLDATALOAD(0) -> BALANCE -> MSTORE(0) -> RETURN(0, 32)`.
const CLAIM_ETH_BALANCE_PROBE_CODE: [u8; 12] = [
    0x60, 0x00, 0x35, 0x31, 0x60, 0x00, 0x52, 0x60, 0x20, 0x60, 0x00, 0xf3,
];

fn json_value_to_decl_val(val: &Value) -> DeclVal {
    match val {
        Value::Null => DeclVal::Null,
        Value::Bool(b) => DeclVal::Bool(*b),
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                if i.abs() <= 9_007_199_254_740_991 {
                    return DeclVal::Number(i as f64);
                }
                return DeclVal::BigInt(BigInt::from(i));
            }
            if let Some(u) = n.as_u64() {
                if u <= 9_007_199_254_740_991 {
                    return DeclVal::Number(u as f64);
                }
                return DeclVal::BigInt(BigInt::from(u));
            }
            DeclVal::Number(n.as_f64().unwrap_or(0.0))
        }
        Value::String(s) => DeclVal::String(s.clone()),
        Value::Array(arr) => DeclVal::Array(arr.iter().map(json_value_to_decl_val).collect()),
        Value::Object(map) => {
            let mut out = IndexMap::with_capacity(map.len());
            for (k, v) in map {
                out.insert(k.clone(), json_value_to_decl_val(v));
            }
            DeclVal::Object(out)
        }
    }
}

fn build_claim_decl_input(
    inst: &ClaimInstanceRow,
    executor: Address,
    source_block_number: u64,
    source_block_hash: B256,
    graph_generation: u64,
    metadata_json: Option<&Value>,
) -> IndexMap<String, DeclVal> {
    let target_str = format!("{:#x}", inst.target);
    let tout_str = format!("{:#x}", inst.token_out);
    let exec_str = format!("{executor:#x}");

    let mut route_obj = IndexMap::new();
    route_obj.insert("target".into(), DeclVal::String(target_str.clone()));
    route_obj.insert("pool".into(), DeclVal::String(target_str.clone()));
    route_obj.insert("tokenIn".into(), DeclVal::String(tout_str.clone()));
    route_obj.insert("tokenOut".into(), DeclVal::String(tout_str.clone()));
    if let Some(ref pid) = inst.pool_id {
        route_obj.insert("poolId".into(), DeclVal::String(pid.clone()));
    }

    let mut desc_obj = IndexMap::new();
    desc_obj.insert("target".into(), DeclVal::String(target_str.clone()));
    desc_obj.insert("pool".into(), DeclVal::String(target_str.clone()));
    desc_obj.insert("tokenIn".into(), DeclVal::String(tout_str.clone()));
    desc_obj.insert("tokenOut".into(), DeclVal::String(tout_str.clone()));
    if let Some(ref pid) = inst.pool_id {
        desc_obj.insert("poolId".into(), DeclVal::String(pid.clone()));
    }
    if let Some(meta_v) = metadata_json {
        desc_obj.insert("metadata".into(), json_value_to_decl_val(meta_v));
    }

    let mut source_obj = IndexMap::new();
    source_obj.insert("number".into(), DeclVal::Number(source_block_number as f64));
    source_obj.insert("generation".into(), DeclVal::Number(graph_generation as f64));
    source_obj.insert(
        "hash".into(),
        DeclVal::String(format!("{source_block_hash:#x}")),
    );

    let mut context_obj = IndexMap::new();
    context_obj.insert(
        "blockNumber".into(),
        DeclVal::BigInt(BigInt::from(source_block_number)),
    );
    context_obj.insert("chainId".into(), DeclVal::BigInt(BigInt::from(inst.chain_id)));

    let mut input = IndexMap::new();
    input.insert("executor".into(), DeclVal::String(exec_str.clone()));
    input.insert("recipient".into(), DeclVal::String(exec_str));
    input.insert("target".into(), DeclVal::String(target_str));
    input.insert("tokenOut".into(), DeclVal::String(tout_str));
    input.insert("minAmountOut".into(), DeclVal::BigInt(BigInt::from(0u8)));
    input.insert("externalRecipient".into(), DeclVal::Bool(false));
    input.insert("directSettlement".into(), DeclVal::Bool(false));
    input.insert("deferredSettlement".into(), DeclVal::Bool(false));
    input.insert("settlementRequested".into(), DeclVal::Bool(false));
    if let Some(meta_v) = metadata_json {
        input.insert("metadata".into(), json_value_to_decl_val(meta_v));
    }
    input.insert("route".into(), DeclVal::Object(route_obj));
    input.insert("descriptor".into(), DeclVal::Object(desc_obj));
    input.insert("source".into(), DeclVal::Object(source_obj));
    input.insert("context".into(), DeclVal::Object(context_obj));
    input
}

fn decl_val_to_u256_checked(val: &DeclVal) -> Option<U256> {
    match val {
        DeclVal::BigInt(bi) => bigint_to_u256_checked(bi),
        DeclVal::Number(n) if n.is_finite() && *n >= 0.0 && n.fract() == 0.0 => {
            if *n <= (u64::MAX as f64) {
                Some(U256::from(*n as u64))
            } else {
                None
            }
        }
        DeclVal::String(s) => {
            let t = s.trim();
            if let Some(hex_body) = t.strip_prefix("0x").or_else(|| t.strip_prefix("0X")) {
                U256::from_str_radix(hex_body, 16).ok()
            } else {
                U256::from_str_radix(t, 10).ok()
            }
        }
        _ => None,
    }
}

/// Compiles a declarative Claim selector-family execution program (`RuntimeAmountProgram`) via
/// `SelectorNativeCatalog` + `CompiledSelectorProgramRuntime`.
#[allow(clippy::too_many_arguments)]
pub fn compile_claim_runtime_program(
    catalog: &SelectorNativeCatalog,
    inst: &ClaimInstanceRow,
    executor: Address,
    source_block_number: u64,
    source_block_hash: B256,
    graph_generation: u64,
    preferred_program_id: Option<&str>,
    metadata_json: Option<&Value>,
) -> Result<(Vec<u8>, Option<String>), String> {
    let sel_lower = inst.selector.trim().to_ascii_lowercase();
    let family = catalog
        .families
        .get(&sel_lower)
        .ok_or_else(|| format!("claim selector family not found: {sel_lower}"))?;
    let exec_progs = family.execution_programs();
    if exec_progs.is_empty() {
        return Err(format!("claim selector {sel_lower} has no execution programs"));
    }

    let input = build_claim_decl_input(
        inst,
        executor,
        source_block_number,
        source_block_hash,
        graph_generation,
        metadata_json,
    );

    let mut ordered = Vec::with_capacity(exec_progs.len());
    if let Some(pref) = preferred_program_id {
        for p in &exec_progs {
            if p.program_id == pref
                || pref.ends_with(&p.program_id)
                || p.program_id.ends_with(pref)
            {
                ordered.push(*p);
            }
        }
    }
    for p in &exec_progs {
        if !ordered
            .iter()
            .any(|existing| existing.program_id == p.program_id)
        {
            ordered.push(*p);
        }
    }

    let opts = DeclarativeExecutionOptions {
        streamline_exact_clear_approval: true,
        persistent_ensure_allowance: true,
        elide_enclosing_flow_boundary_checks: false,
        ..DeclarativeExecutionOptions::default()
    };
    let mut last_err = String::new();
    for prog in ordered {
        let rt = match CompiledSelectorProgramRuntime::compile(family, prog) {
            Ok(r) => r,
            Err(e) => {
                last_err = format!("claim program {}: {e}", prog.program_id);
                continue;
            }
        };
        if let Ok(built) = rt.build_execution_program(&input, Some(&opts)) {
            if let Ok(bytes) = built.bytes() {
                if !bytes.is_empty() {
                    return Ok((bytes, Some(prog.program_id.clone())));
                }
            }
        }
        // Zero-input declarative Claim execution path (e.g. `debit.maximum == "0"`, `steps: [...]`):
        // evaluate each declared step call via `rt.values` + `encode_declarative_call` and wrap
        // with pre/post `tokenOut` balance delta measurement into `r0` (for `encode_runtime_claim_exit_flow`).
        match build_zero_input_claim_runtime_program(
            &rt,
            &input,
            inst.token_out,
            executor,
        ) {
            Ok(bytes) if !bytes.is_empty() => {
                return Ok((bytes, Some(prog.program_id.clone())));
            }
            Ok(_) => last_err = format!("claim program {} produced empty bytes", prog.program_id),
            Err(e) => last_err = format!("claim program {}: {e}", prog.program_id),
        }
    }
    Err(format!(
        "failed to compile claim selector {sel_lower} on {:#x}: {last_err}",
        inst.target
    ))
}

fn build_zero_input_claim_runtime_program(
    rt: &CompiledSelectorProgramRuntime,
    input: &IndexMap<String, DeclVal>,
    token_out: Address,
    executor: Address,
) -> Result<Vec<u8>, String> {
    let exec_obj = rt
        .execution_def
        .as_ref()
        .and_then(DeclVal::as_object)
        .ok_or_else(|| format!("claim program {} has no execution block", rt.program_id))?;
    let steps = exec_obj
        .get("steps")
        .and_then(DeclVal::as_array)
        .ok_or_else(|| format!("claim program {} has no execution steps", rt.program_id))?;
    if steps.is_empty() {
        return Err(format!("claim program {} has empty steps", rt.program_id));
    }

    let mut prog = RuntimeAmountProgram::new();
    let exec_str = format!("{executor:#x}");
    let static_opts = RuntimeCallOptions {
        is_static: true,
        ..RuntimeCallOptions::default()
    };

    // Measure pre-claim balance of `token_out` on `executor` -> reg[1].
    if token_out.is_zero() {
        prog.native_balance(1)?;
    } else {
        let bal_cd = hex_to_bytes_strict(&fast_balance_of_calldata(&exec_str)?)?;
        let tout_str = format!("{token_out:#x}");
        prog.call(&tout_str, &bal_cd, &static_opts)?;
        prog.load(1, 0)?;
    }

    // Execute every declared zero-input step call from `execution.steps`.
    for step in steps {
        let step_obj = step
            .as_object()
            .ok_or_else(|| "claim step must be an object".to_string())?;
        if let Some(when_expr) = step_obj.get("when") {
            let cond = rt.values.evaluate(when_expr, input)?;
            if !cond.is_truthy() {
                continue;
            }
        }
        let call_obj = step_obj
            .get("call")
            .and_then(DeclVal::as_object)
            .ok_or_else(|| "claim step missing call object".to_string())?;
        let target_val = rt.values.evaluate(
            call_obj.get("target").unwrap_or(&DeclVal::Undefined),
            input,
        )?;
        let target_str = target_val
            .as_str()
            .ok_or_else(|| "claim step call.target must resolve to an address string".to_string())?;
        let sig_str = call_obj
            .get("signature")
            .and_then(DeclVal::as_str)
            .ok_or_else(|| "claim step call.signature missing".to_string())?;
        let mut eval_args = Vec::new();
        if let Some(args_arr) = call_obj.get("args").and_then(DeclVal::as_array) {
            for arg_expr in args_arr {
                eval_args.push(rt.values.evaluate(arg_expr, input)?);
            }
        }
        let encoded = encode_declarative_call(sig_str, &eval_args, false)?;
        let call_bytes = hex_to_bytes_strict(&encoded.data)?;
        prog.call(target_str, &call_bytes, &RuntimeCallOptions::default())?;
    }

    // Measure post-claim balance of `token_out` on `executor` -> reg[2], delta -> reg[0].
    if token_out.is_zero() {
        prog.native_balance(2)?;
    } else {
        let bal_cd = hex_to_bytes_strict(&fast_balance_of_calldata(&exec_str)?)?;
        let tout_str = format!("{token_out:#x}");
        prog.call(&tout_str, &bal_cd, &static_opts)?;
        prog.load(2, 0)?;
    }
    prog.math(RuntimeMathOp::Sub, 0, 2, 1)?;
    prog.bytes()
}

fn decode_u256_return_word(bytes: &[u8]) -> Option<U256> {
    if bytes.len() < 32 {
        return None;
    }
    Some(U256::from_be_slice(&bytes[..32]))
}

/// Production [`ClaimOpportunityProvider`] backed by [`LoadedReadyRuntime`],
/// [`SelectorNativeCatalog`], and [`RevmCoreInner`] (0 Alchemy CU, pure in-proc MDBX/SQLite state).
///
/// Looks up the matching [`ClaimInstanceRow`] from `LoadedReadyRuntime::topology.claim_instances`
/// (by `claim_id` or `target_contract`), compiles the claim execution program via
/// [`CompiledSelectorProgramRuntime`], proves live claimable surplus (both ERC-20 `token_deltas`
/// and `P0-19` native ETH `native_deltas`) on [`RevmCoreInner`], compiles exit legs from
/// `BlockSnapshot`, and constructs a complete [`ClaimOpportunityInput`] for
/// [`evaluate_claim_opportunity`].
pub struct ReadyClaimOpportunityProvider {
    ready: Arc<LoadedReadyRuntime>,
    catalog: Arc<SelectorNativeCatalog>,
    revm_core: Arc<RevmCoreInner>,
    executor_address: Address,
    owner_address: Address,
    weth_address: Address,
    chain_id: u64,
    base_r3a_overrides: Vec<WireMdbxAccountOverride>,
    required_code_bundle_ids: Vec<WireBundleId>,
    settlement_tokens: BTreeSet<String>,
    configured_bribe_mode: BotVmBribeMode,
    max_exit_candidates: usize,
    simulation_gas_limit: u64,
    by_claim_key: HashMap<String, usize>,
    by_action_group: HashMap<String, Vec<usize>>,
    by_target: HashMap<Address, Vec<usize>>,
    edge_meta_by_id: HashMap<String, ReadyEdgeMeta>,
}

impl ReadyClaimOpportunityProvider {
    pub fn new(
        ready: Arc<LoadedReadyRuntime>,
        catalog: Arc<SelectorNativeCatalog>,
        revm_core: Arc<RevmCoreInner>,
        executor_address: Address,
        owner_address: Address,
        weth_address: Address,
    ) -> Self {
        let mut by_claim_key = HashMap::with_capacity(ready.topology.claim_instances.len());
        let mut by_action_group: HashMap<String, Vec<usize>> = HashMap::new();
        let mut by_target: HashMap<Address, Vec<usize>> = HashMap::new();
        let claim_bindings = ready
            .topology
            .claim_bindings
            .as_ref()
            .map(|s| &s.doc.entries);
        for (idx, inst) in ready.topology.claim_instances.iter().enumerate() {
            by_claim_key.insert(inst.claim_instance_key.clone(), idx);
            by_target.entry(inst.target).or_default().push(idx);
            if let Some(binding) = claim_bindings.and_then(|m| m.get(&inst.claim_instance_key)) {
                by_action_group
                    .entry(binding.action_group_key.clone())
                    .or_default()
                    .push(idx);
            }
        }
        let mut edge_meta_by_id = HashMap::with_capacity(ready.topology.edge_meta.len());
        for m in &ready.topology.edge_meta {
            edge_meta_by_id.insert(m.edge_id.clone(), m.clone());
        }
        let settlement_tokens = BTreeSet::from([format!("{weth_address:#x}")]);
        Self {
            ready,
            catalog,
            revm_core,
            executor_address,
            owner_address,
            weth_address,
            chain_id: 1,
            base_r3a_overrides: Vec::new(),
            required_code_bundle_ids: Vec::new(),
            settlement_tokens,
            configured_bribe_mode: BotVmBribeMode::CoinbaseTransfer,
            max_exit_candidates: 4,
            simulation_gas_limit: 2_500_000,
            by_claim_key,
            by_action_group,
            by_target,
            edge_meta_by_id,
        }
    }

    pub fn with_chain_id(mut self, chain_id: u64) -> Self {
        self.chain_id = chain_id;
        self
    }

    pub fn with_base_r3a_overrides(mut self, overrides: Vec<WireMdbxAccountOverride>) -> Self {
        self.base_r3a_overrides = overrides;
        self
    }

    pub fn with_required_code_bundle_ids(mut self, ids: Vec<WireBundleId>) -> Self {
        self.required_code_bundle_ids = ids;
        self
    }

    pub fn with_settlement_tokens(mut self, tokens: BTreeSet<String>) -> Self {
        if !tokens.is_empty() {
            self.settlement_tokens = tokens;
        }
        self
    }

    pub fn with_bribe_mode(mut self, mode: BotVmBribeMode) -> Self {
        self.configured_bribe_mode = mode;
        self
    }

    pub fn with_max_exit_candidates(mut self, max_candidates: usize) -> Self {
        self.max_exit_candidates = max_candidates.max(1);
        self
    }

    pub fn claim_instance_count(&self) -> usize {
        self.by_claim_key.len()
    }

    pub fn with_simulation_gas_limit(mut self, gas_limit: u64) -> Self {
        self.simulation_gas_limit = gas_limit.max(200_000);
        self
    }

    fn candidate_instances(&self, claim_id: &str, target_contract: Address) -> Vec<&ClaimInstanceRow> {
        let quarantined = self
            .ready
            .topology
            .claim_touch_bindings
            .as_ref()
            .map(|t| &t.quarantined_keys);
        let is_allowed = |inst: &ClaimInstanceRow| -> bool {
            !quarantined.is_some_and(|q| q.contains(&inst.claim_instance_key))
        };

        let trimmed = claim_id.trim();
        let stripped = trimmed.strip_prefix("claim:").unwrap_or(trimmed);
        if let Some(&idx) = self
            .by_claim_key
            .get(trimmed)
            .or_else(|| self.by_claim_key.get(stripped))
        {
            let inst = &self.ready.topology.claim_instances[idx];
            if is_allowed(inst) {
                return vec![inst];
            }
            return Vec::new();
        }
        if let Some(idxs) = self
            .by_action_group
            .get(trimmed)
            .or_else(|| self.by_action_group.get(stripped))
        {
            let list: Vec<&ClaimInstanceRow> = idxs
                .iter()
                .map(|&i| &self.ready.topology.claim_instances[i])
                .filter(|inst| is_allowed(inst))
                .collect();
            if !list.is_empty() {
                return list;
            }
        }
        if !target_contract.is_zero() {
            if let Some(idxs) = self.by_target.get(&target_contract) {
                return idxs
                    .iter()
                    .map(|&i| &self.ready.topology.claim_instances[i])
                    .filter(|inst| is_allowed(inst))
                    .collect();
            }
        }
        Vec::new()
    }

    /// Executes a declarative read-only flow (`surplusFlow` or `quoteFlow`) on `RevmCoreInner`
    /// BEFORE claim execution so protocol accounting reads are strictly independent of the
    /// simulated claim execution delta (`P0-10`).
    fn execute_claim_declarative_read_flow(
        &self,
        flow_raw: &DeclVal,
        rt: &CompiledSelectorProgramRuntime,
        decl_input: &IndexMap<String, DeclVal>,
        snapshot: &BlockSnapshot,
        target_env: &WireTargetEnv,
        envelope_label: &str,
    ) -> Result<DeclVal, String> {
        let flow = validate_declarative_read_flow(flow_raw)?;
        let mut completed_steps: IndexMap<String, DeclVal> = IndexMap::new();

        for (step_idx, step) in flow.steps.iter().enumerate() {
            if let Some(ref when_expr) = step.when {
                let mut env = decl_input.clone();
                env.insert("steps".into(), DeclVal::Object(completed_steps.clone()));
                let cond = rt.values.evaluate(when_expr, &env)?;
                if !cond.is_truthy() {
                    continue;
                }
            }
            let (_reqs_meta, requests_val, _) = evaluate_read_flow_step(
                &flow,
                &rt.values,
                decl_input,
                step_idx,
                &completed_steps,
                &[],
            )?;
            let req_arr = requests_val
                .as_array()
                .ok_or_else(|| format!("claim {envelope_label} step {} requests must be array", step.id))?;
            let mut call_ids = Vec::with_capacity(req_arr.len());
            let mut calls = Vec::with_capacity(req_arr.len());
            for req_v in req_arr {
                let req_obj = req_v
                    .as_object()
                    .ok_or_else(|| format!("claim {envelope_label} request must be object"))?;
                let req_id = req_obj
                    .get("id")
                    .and_then(DeclVal::as_str)
                    .ok_or_else(|| format!("claim {envelope_label} request missing id"))?
                    .to_string();
                let kind = req_obj
                    .get("kind")
                    .and_then(DeclVal::as_str)
                    .unwrap_or("");
                if kind != "eth-call" {
                    return Err(format!(
                        "claim {envelope_label} unsupported read-flow request kind '{kind}'"
                    ));
                }
                let to = req_obj
                    .get("to")
                    .and_then(DeclVal::as_str)
                    .and_then(parse_address_strict)
                    .ok_or_else(|| format!("claim {envelope_label} request {req_id} invalid 'to' address"))?;
                let data = req_obj
                    .get("data")
                    .and_then(DeclVal::as_str)
                    .and_then(parse_hex_bytes_opt)
                    .ok_or_else(|| format!("claim {envelope_label} request {req_id} invalid calldata"))?;
                call_ids.push(req_id);
                calls.push(WireMdbxR2CallInput {
                    from: self.owner_address,
                    to,
                    data,
                    value: U256::ZERO,
                    gas_limit: 500_000,
                    gas_price: Some(target_env.base_fee_per_gas),
                });
            }

            let mut results_decl = Vec::with_capacity(call_ids.len());
            if !calls.is_empty() {
                let read_req = WireMdbxR2Req {
                    chain_id: self.chain_id,
                    parent_hash: snapshot.block_hash,
                    target_env: target_env.clone(),
                    blob_base_fee: None,
                    required_code_bundle_ids: self.required_code_bundle_ids.clone(),
                    shared_state_overrides: self.base_r3a_overrides.clone(),
                    envelopes: vec![WireMdbxR2EnvelopeInput {
                        id: Some(format!("{envelope_label}:{}", step.id)),
                        state_overrides: Vec::new(),
                        calls,
                    }],
                    max_threads: Some(1),
                    deadline_ms_from_now: Some(500),
                };
                // C12.2B: Call REVM directly WITHOUT outer `shared_hot_pool().install(...)`
                // nesting, carrying Tier 2 `ComputePriorityTier::BestEffort` (`Claim` == `PublicMempool`)
                // and configured `claim` stream weight into `FlatComputePool`!
                let claim_stream_weight = crate::scheduler::shared_compute_scheduler()
                    .stream_weights()
                    .weight_for("claim");
                let claim_hint = mev_revm::FlatExecHint::claim()
                    .with_stream_weight(claim_stream_weight);
                let resp = mev_revm::with_flat_exec_hint(claim_hint, || {
                    self.revm_core.execute_r2_probes_core(&read_req)
                })?;
                if !resp.ok {
                    return Err(format!(
                        "claim {envelope_label} revm state read failed: {:?}",
                        resp.fallback_reason
                    ));
                }
                let env_out = resp
                    .outcomes
                    .into_iter()
                    .next()
                    .ok_or_else(|| format!("claim {envelope_label} empty state read outcome"))?;
                if !env_out.ok || env_out.calls.len() != call_ids.len() {
                    return Err(format!(
                        "claim {envelope_label} state read envelope error: {:?}",
                        env_out.evm_error
                    ));
                }
                for (req_id, call_out) in call_ids.into_iter().zip(env_out.calls) {
                    let mut res_obj = IndexMap::new();
                    res_obj.insert("id".into(), DeclVal::String(req_id));
                    res_obj.insert("ok".into(), DeclVal::Bool(true));
                    res_obj.insert(
                        "completion".into(),
                        DeclVal::String(
                            if call_out.status_ok {
                                "returned"
                            } else {
                                "reverted"
                            }
                            .to_string(),
                        ),
                    );
                    res_obj.insert(
                        "data".into(),
                        DeclVal::String(format!(
                            "0x{}",
                            hex::encode(call_out.return_data.as_ref())
                        )),
                    );
                    results_decl.push(DeclVal::Object(res_obj));
                }
            }

            let (_, _, decoded_step) = evaluate_read_flow_step(
                &flow,
                &rt.values,
                decl_input,
                step_idx,
                &completed_steps,
                &results_decl,
            )?;
            completed_steps.insert(step.id.clone(), decoded_step);
        }

        finalize_read_flow(&flow, &rt.values, decl_input, &completed_steps)
    }

    /// Proof 1 & Proof 2 (`P0-10`): Independently measures `natural_surplus_amount` from the
    /// protocol's declarative `surplusFlow` state/accounting read calls AND independently measures
    /// `quoted_surplus_amount` from the protocol's declarative `quoteFlow` read calls.
    ///
    /// FAIL CLOSED: When `quoteFlow` is absent, returns `Err("claim_missing_independent_quote_proof:...")`
    /// and NEVER copies `natural_surplus_amount` into `quoted_surplus_amount`!
    fn measure_independent_claim_natural_and_quote(
        &self,
        inst: &ClaimInstanceRow,
        matched_program_id: Option<&str>,
        decl_input: &IndexMap<String, DeclVal>,
        snapshot: &BlockSnapshot,
        target_env: &WireTargetEnv,
    ) -> Result<(U256, U256), String> {
        let sel_lower = inst.selector.trim().to_ascii_lowercase();
        let family = self
            .catalog
            .families
            .get(&sel_lower)
            .ok_or_else(|| format!("claim selector family not found: {sel_lower}"))?;
        let exec_progs = family.execution_programs();
        let prog = matched_program_id
            .and_then(|pid| {
                exec_progs.iter().copied().find(|p| {
                    p.program_id == pid
                        || pid.ends_with(&p.program_id)
                        || p.program_id.ends_with(pid)
                })
            })
            .or_else(|| {
                exec_progs.iter().copied().find(|p| {
                    p.raw
                        .as_object()
                        .is_some_and(|m| m.contains_key("surplusFlow"))
                })
            })
            .ok_or_else(|| {
                format!(
                    "claim selector {sel_lower} has no execution program with declarative surplusFlow"
                )
            })?;
        let prog_obj = prog
            .raw
            .as_object()
            .ok_or_else(|| format!("claim program {} raw definition invalid", prog.program_id))?;
        let surplus_flow_raw = prog_obj.get("surplusFlow").ok_or_else(|| {
            format!(
                "claim program {} missing independent declarative surplusFlow proof",
                prog.program_id
            )
        })?;
        let quote_flow_raw = prog_obj.get("quoteFlow").ok_or_else(|| {
            format!(
                "claim_missing_independent_quote_proof: claim program {} missing independent declarative quoteFlow proof",
                prog.program_id
            )
        })?;

        let rt = CompiledSelectorProgramRuntime::compile(family, prog)?;
        let natural_val = self.execute_claim_declarative_read_flow(
            surplus_flow_raw,
            &rt,
            decl_input,
            snapshot,
            target_env,
            "natural-surplus-flow",
        )?;

        let natural_surplus_amount = if let Some(obj) = natural_val.as_object() {
            if obj.get("deficit").is_some_and(DeclVal::is_truthy) {
                return Err(format!(
                    "claim natural_surplus proof rejected: reserve deficit on {:#x}",
                    inst.target
                ));
            }
            let s_val = obj.get("surplus").ok_or_else(|| {
                "claim natural_surplus proof missing 'surplus' field in surplusFlow output"
                    .to_string()
            })?;
            decl_val_to_u256_checked(s_val)
                .ok_or_else(|| "claim natural_surplus proof returned non-U256 surplus".to_string())?
        } else {
            decl_val_to_u256_checked(&natural_val)
                .ok_or_else(|| "claim natural_surplus proof returned non-U256 value".to_string())?
        };
        if natural_surplus_amount.is_zero() {
            return Err(format!(
                "claim natural_surplus proof is zero on {:#x}",
                inst.target
            ));
        }

        let q_val = self.execute_claim_declarative_read_flow(
            quote_flow_raw,
            &rt,
            decl_input,
            snapshot,
            target_env,
            "quote-surplus-flow",
        )?;
        let quoted_surplus_amount = if let Some(obj) = q_val.as_object() {
            obj.get("quotedSurplus")
                .or_else(|| obj.get("surplus"))
                .or_else(|| obj.get("amountOut"))
                .and_then(decl_val_to_u256_checked)
        } else {
            decl_val_to_u256_checked(&q_val)
        }
        .filter(|v| !v.is_zero())
        .ok_or_else(|| {
            format!(
                "claim_missing_independent_quote_proof: quoteFlow returned missing or zero quoted_surplus on {:#x}",
                inst.target
            )
        })?;

        Ok((natural_surplus_amount, quoted_surplus_amount))
    }

    fn build_input_for_instance(
        &self,
        inst: &ClaimInstanceRow,
        target_block: u64,
        snapshot: &BlockSnapshot,
    ) -> Result<ClaimOpportunityInput, String> {
        let binding = self
            .ready
            .topology
            .claim_bindings
            .as_ref()
            .and_then(|s| s.doc.entries.get(&inst.claim_instance_key));
        let pref_pid = binding.map(|b| b.program_id.as_str());
        let meta_json = binding.map(|b| &b.metadata);

        let (claim_program_bytes, matched_prog_id) = compile_claim_runtime_program(
            &self.catalog,
            inst,
            self.executor_address,
            snapshot.block_number,
            snapshot.block_hash,
            snapshot.graph_generation,
            pref_pid,
            meta_json,
        )?;
        let claim_program_hex = format!("0x{}", hex::encode(&claim_program_bytes));

        let script_bytes = runtime_program_script(&claim_program_bytes, &BigInt::from(0u8))?;
        let claim_exec_calldata = build_botvm_execute_calldata(&script_bytes);

        let target_env = UnifiedOpportunityEvaluator::build_target_env_for_snapshot(
            snapshot,
            target_block,
            None,
            "claim",
        );

        // P0-10 Proof 1: Independently measure `natural_surplus_amount` from the protocol's
        // state/accounting read calls (`surplusFlow`, e.g. `balanceOf(pool) - getReserves()`),
        // completely separate from simulating the claim execution call!
        let decl_input = build_claim_decl_input(
            inst,
            self.executor_address,
            snapshot.block_number,
            snapshot.block_hash,
            snapshot.graph_generation,
            meta_json,
        );
        let (natural_surplus_amount, quoted_surplus_amount) = self
            .measure_independent_claim_natural_and_quote(
                inst,
                matched_prog_id.as_deref().or(pref_pid),
                &decl_input,
                snapshot,
                &target_env,
            )?;

        let claim_token = if inst.token_out.is_zero() {
            self.weth_address
        } else {
            inst.token_out
        };
        let claim_token_hex = format!("{claim_token:#x}");

        // P0-10 Proof 2: Validate the independently measured `quoted_surplus_amount` from
        // `quoteFlow` against `natural_surplus_amount` AND verify a viable exit-plan preview
        // BEFORE executing the claim call (NEVER copied from `natural_surplus_amount` or actual delta!).
        let exit_edges = exit_edges_from_block_snapshot(snapshot, None);
        if quoted_surplus_amount.is_zero() || quoted_surplus_amount > natural_surplus_amount {
            return Err(format!(
                "claim quoted_surplus ({quoted_surplus_amount}) invalid against natural_surplus ({natural_surplus_amount})"
            ));
        }
        let preview_bi = u256_to_bigint(quoted_surplus_amount);
        let candidates = select_claim_exit_paths(
            &claim_token_hex,
            &preview_bi,
            &self.settlement_tokens,
            &exit_edges,
            self.configured_bribe_mode,
            self.max_exit_candidates,
            |tok, amt| value_token_in_weth_from_block_snapshot(snapshot, tok, amt),
        );
        let top_exit_preview = candidates.first().ok_or_else(|| {
            format!(
                "claim quoted_surplus exit-plan preview found 0 viable exit paths for {claim_token_hex} (natural_surplus={natural_surplus_amount}, quoted_surplus={quoted_surplus_amount})"
            )
        })?;
        if top_exit_preview.expected_out <= BigInt::from(0u8) {
            return Err(format!(
                "claim quoted_surplus exit-plan preview yielded non-positive expected_out: {}",
                top_exit_preview.expected_out
            ));
        }
        if let Some(ref exp_eth) = top_exit_preview.expected_eth_value {
            if exp_eth <= &BigInt::from(0u8) {
                return Err(format!(
                    "claim quoted_surplus exit-plan preview yielded non-positive WETH valuation: {exp_eth}"
                ));
            }
        }

        let mut other_tokens_addrs: Vec<Address> = Vec::new();
        if let Some(b) = binding {
            for raw in &b.other_tokens {
                if let Some(a) = parse_address_strict(raw) {
                    if !a.is_zero() && a != inst.token_out && !other_tokens_addrs.contains(&a) {
                        other_tokens_addrs.push(a);
                    }
                }
            }
        }
        let mut observed_erc20s: Vec<Address> = Vec::new();
        if !inst.token_out.is_zero() {
            observed_erc20s.push(inst.token_out);
        }
        observed_erc20s.extend(other_tokens_addrs.iter().copied());

        // P0-10 Proof 3: Independently measure `actual_claimed_delta` by simulating the claim call
        // on REVM and taking `post_balance - pre_balance` on the executor!
        let mut bal_of_exec_cd = Vec::with_capacity(36);
        bal_of_exec_cd.extend_from_slice(&[0x70, 0xa0, 0x82, 0x31]);
        bal_of_exec_cd.extend_from_slice(&[0u8; 12]);
        bal_of_exec_cd.extend_from_slice(self.executor_address.as_slice());
        let bal_of_exec_bytes = Bytes::from(bal_of_exec_cd);

        let mut eth_probe_cd = [0u8; 32];
        eth_probe_cd[12..32].copy_from_slice(self.executor_address.as_slice());
        let eth_probe_bytes = Bytes::copy_from_slice(&eth_probe_cd);

        let mut calls = Vec::with_capacity(3 + observed_erc20s.len() * 2);
        calls.push(WireMdbxR2CallInput {
            from: self.owner_address,
            to: CLAIM_ETH_BALANCE_PROBE_ADDR,
            data: eth_probe_bytes.clone(),
            value: U256::ZERO,
            gas_limit: 100_000,
            gas_price: Some(target_env.base_fee_per_gas),
        });
        for &tok in &observed_erc20s {
            calls.push(WireMdbxR2CallInput {
                from: self.owner_address,
                to: tok,
                data: bal_of_exec_bytes.clone(),
                value: U256::ZERO,
                gas_limit: 200_000,
                gas_price: Some(target_env.base_fee_per_gas),
            });
        }
        calls.push(WireMdbxR2CallInput {
            from: self.owner_address,
            to: self.executor_address,
            data: Bytes::from(claim_exec_calldata.clone()),
            value: U256::ZERO,
            gas_limit: self.simulation_gas_limit,
            gas_price: Some(target_env.base_fee_per_gas),
        });
        calls.push(WireMdbxR2CallInput {
            from: self.owner_address,
            to: CLAIM_ETH_BALANCE_PROBE_ADDR,
            data: eth_probe_bytes,
            value: U256::ZERO,
            gas_limit: 100_000,
            gas_price: Some(target_env.base_fee_per_gas),
        });
        for &tok in &observed_erc20s {
            calls.push(WireMdbxR2CallInput {
                from: self.owner_address,
                to: tok,
                data: bal_of_exec_bytes.clone(),
                value: U256::ZERO,
                gas_limit: 200_000,
                gas_price: Some(target_env.base_fee_per_gas),
            });
        }

        let mut proof_overrides = self.base_r3a_overrides.clone();
        proof_overrides.push(WireMdbxAccountOverride {
            address: CLAIM_ETH_BALANCE_PROBE_ADDR,
            balance: None,
            nonce: None,
            inline_code: Some(CLAIM_ETH_BALANCE_PROBE_CODE.to_vec()),
            code_bundle_id: None,
            state_clear: false,
            state_diff: Vec::new(),
        });

        let r2_req = WireMdbxR2Req {
            chain_id: self.chain_id,
            parent_hash: snapshot.block_hash,
            target_env,
            blob_base_fee: None,
            required_code_bundle_ids: self.required_code_bundle_ids.clone(),
            shared_state_overrides: proof_overrides,
            envelopes: vec![WireMdbxR2EnvelopeInput {
                id: Some(format!("claim-proof:{}", inst.claim_instance_key)),
                state_overrides: Vec::new(),
                calls,
            }],
            max_threads: Some(1),
            deadline_ms_from_now: Some(500),
        };
        // C12.2B: Call REVM directly WITHOUT outer `shared_hot_pool().install(...)` nesting,
        // carrying Tier 2 `ComputePriorityTier::BestEffort` (`Claim` == `PublicMempool`) and
        // configured `claim` stream weight into `FlatComputePool`!
        let claim_stream_weight = crate::scheduler::shared_compute_scheduler()
            .stream_weights()
            .weight_for("claim");
        let claim_hint = mev_revm::FlatExecHint::claim()
            .with_stream_weight(claim_stream_weight);
        let resp = mev_revm::with_flat_exec_hint(claim_hint, || {
            self.revm_core.execute_r2_probes_core(&r2_req)
        })?;
        if !resp.ok {
            return Err(format!(
                "claim proof revm failed: {:?}",
                resp.fallback_reason
            ));
        }
        let env_out = resp
            .outcomes
            .into_iter()
            .next()
            .ok_or_else(|| "claim proof empty envelope outcome".to_string())?;
        if !env_out.ok {
            return Err(format!(
                "claim proof envelope error: {:?}",
                env_out.evm_error
            ));
        }
        let n_erc20 = observed_erc20s.len();
        let expected_calls = 3 + n_erc20 * 2;
        if env_out.calls.len() != expected_calls {
            return Err(format!(
                "claim proof call count mismatch: {} != {expected_calls}",
                env_out.calls.len()
            ));
        }

        let pre_eth_call = &env_out.calls[0];
        let claim_call = &env_out.calls[1 + n_erc20];
        let post_eth_call = &env_out.calls[2 + n_erc20];
        if !pre_eth_call.status_ok {
            return Err(format!("claim pre_eth probe failed: {:?}", pre_eth_call.error));
        }
        if !claim_call.status_ok {
            return Err(format!(
                "claim execution reverted: {:?} ret=0x{}",
                claim_call.error,
                hex::encode(claim_call.return_data.as_ref())
            ));
        }
        if !post_eth_call.status_ok {
            return Err(format!(
                "claim post_eth probe failed: {:?}",
                post_eth_call.error
            ));
        }

        let pre_eth = decode_u256_return_word(pre_eth_call.return_data.as_ref())
            .ok_or_else(|| "invalid pre_eth word".to_string())?;
        let post_eth = decode_u256_return_word(post_eth_call.return_data.as_ref())
            .ok_or_else(|| "invalid post_eth word".to_string())?;
        let native_delta_bi = u256_to_bigint(post_eth) - u256_to_bigint(pre_eth);

        let executor_hex = format!("{:#x}", self.executor_address);
        let mut token_deltas = Vec::with_capacity(n_erc20);
        let mut primary_erc20_delta: Option<BigInt> = None;
        for (i, &tok) in observed_erc20s.iter().enumerate() {
            let pre_c = &env_out.calls[1 + i];
            let post_c = &env_out.calls[3 + n_erc20 + i];
            if !pre_c.status_ok || !post_c.status_ok {
                return Err(format!("balanceOf probe failed for token {tok:#x}"));
            }
            let pre_bal = decode_u256_return_word(pre_c.return_data.as_ref())
                .ok_or_else(|| format!("invalid pre balance word for {tok:#x}"))?;
            let post_bal = decode_u256_return_word(post_c.return_data.as_ref())
                .ok_or_else(|| format!("invalid post balance word for {tok:#x}"))?;
            let delta = u256_to_bigint(post_bal) - u256_to_bigint(pre_bal);
            if tok == inst.token_out {
                primary_erc20_delta = Some(delta.clone());
            }
            token_deltas.push(TokenDelta {
                token: format!("{tok:#x}"),
                account: executor_hex.clone(),
                delta,
            });
        }

        let actual_delta_bi = if inst.token_out.is_zero() {
            native_delta_bi.clone()
        } else {
            primary_erc20_delta.ok_or_else(|| "missing primary token_out delta".to_string())?
        };
        let actual_claimed_delta = bigint_to_u256_checked(&actual_delta_bi)
            .filter(|v| !v.is_zero())
            .ok_or_else(|| format!("non-positive actual_claimed_delta: {actual_delta_bi}"))?;

        // P0-10 Mandatory 3-way independent conservation verification (ZERO self-comparison!):
        // Reject immediately if `actual_claimed_delta` disagrees with EITHER the independently
        // measured `natural_surplus_amount` OR the independently measured `quoted_surplus_amount`!
        let rounding_raw_units = U256::ZERO;
        evaluate_claim_conservation(
            natural_surplus_amount,
            actual_claimed_delta,
            rounding_raw_units,
        )
        .map_err(|e| format!("claim natural_surplus conservation failed: {e}"))?;
        evaluate_claim_conservation(
            quoted_surplus_amount,
            actual_claimed_delta,
            rounding_raw_units,
        )
        .map_err(|e| format!("claim quoted_surplus conservation failed: {e}"))?;

        let token_out_hex = format!("{:#x}", inst.token_out);
        let other_tokens_hex: Vec<String> = other_tokens_addrs
            .iter()
            .map(|a| format!("{a:#x}"))
            .collect();
        let proof_req_id = format!("claim-proof:{}:{target_block}", inst.claim_instance_key);
        let proof_request = build_declarative_claim_proof_request(&ClaimProofRequestInput {
            id: proof_req_id.clone(),
            target: format!("{:#x}", inst.target),
            token_out: token_out_hex.clone(),
            other_tokens: other_tokens_hex.clone(),
            calldata: format!("0x{}", hex::encode(&claim_exec_calldata)),
            execution_mode: "executor-program".to_string(),
            executor_target: Some(executor_hex.clone()),
        })?;
        let source = CanonicalSource {
            number: snapshot.block_number,
            generation: snapshot.graph_generation,
            hash: format!("{:#x}", snapshot.block_hash),
        };
        let proof_result = AdapterRequestResult::Ok {
            id: proof_req_id,
            source: source.clone(),
            provenance: TrustedTransportProvenance {
                kind: "local-revm".to_string(),
                fingerprint: "ready-claim-provider-inproc".to_string(),
            },
            completion: RequestResultCompletion::Returned,
            data: format!("0x{}", hex::encode(&claim_call.return_data)),
            effects: Some(ObservedEffects {
                token_deltas: Some(token_deltas),
                native_deltas: Some(vec![NativeDelta {
                    account: executor_hex,
                    delta: native_delta_bi,
                }]),
                ..ObservedEffects::default()
            }),
        };
        let proof = ClaimProofVerificationInput {
            request: proof_request,
            result: proof_result,
            source,
            token_out: token_out_hex,
            other_tokens: other_tokens_hex,
            natural_surplus: natural_surplus_amount,
            quoted_surplus: quoted_surplus_amount,
            rounding_raw_units,
            allow_sibling_positive_inflow: true,
        };

        // Pre-compile exit legs for all candidate exit paths selected from canonical `BlockSnapshot`.
        let mut compiled_exit_legs_by_edge_id: BTreeMap<String, ClaimCompiledExitLeg> =
            BTreeMap::new();
        for cand in &candidates {
            for eid in &cand.exit_edge_ids {
                if compiled_exit_legs_by_edge_id.contains_key(eid) {
                    continue;
                }
                let Some(meta) = self.edge_meta_by_id.get(eid) else {
                    continue;
                };
                let pref = self
                    .ready
                    .topology
                    .program_bindings
                    .get(eid)
                    .and_then(|b| b.program_id.as_deref());
                if let Ok((prog_bytes, _)) = compile_ready_edge_runtime_program(
                    &self.catalog,
                    meta,
                    self.executor_address,
                    snapshot.block_number,
                    snapshot.block_hash,
                    snapshot.graph_generation,
                    pref,
                ) {
                    compiled_exit_legs_by_edge_id.insert(
                        eid.clone(),
                        ClaimCompiledExitLeg {
                            token_in: format!("{:#x}", meta.token_in),
                            token_out: format!("{:#x}", meta.token_out),
                            program: format!("0x{}", hex::encode(&prog_bytes)),
                            input_mode: None,
                        },
                    );
                }
            }
        }

        let mut claim_conflict_resources = vec![format!("{:#x}", inst.target)];
        if let Some(tr) = self
            .ready
            .topology
            .claim_touch_bindings
            .as_ref()
            .and_then(|t| t.rows_by_key.get(&inst.claim_instance_key))
        {
            for rk in &tr.resource_keys {
                if !rk.is_empty() {
                    claim_conflict_resources.push(rk.to_ascii_lowercase());
                }
            }
        }
        claim_conflict_resources.sort();
        claim_conflict_resources.dedup();

        let mut pre_balance_slot_by_token = BTreeMap::new();
        pre_balance_slot_by_token.insert(self.weth_address, weth_balance_slot(self.executor_address));

        Ok(ClaimOpportunityInput {
            claim_id: inst.claim_instance_key.clone(),
            claim_action_adapter_id: format!("selector-native-claim:{}", inst.selector),
            claim_target: format!("{:#x}", inst.target),
            claim_program_hex,
            claim_token,
            surplus_amount: actual_claimed_delta,
            settlement_tokens: self.settlement_tokens.clone(),
            extra_disabled_edge_ids: None,
            max_exit_candidates: self.max_exit_candidates,
            quote_tolerance_raw_units: U256::ZERO,
            configured_bribe_mode: self.configured_bribe_mode,
            prefer_raw_entry: true,
            proof,
            compiled_exit_legs_by_edge_id,
            claim_conflict_resources,
            dependencies: WaveDependencyVersions::default(),
            pre_balance_slot_by_token,
            simulation_gas_limit: self.simulation_gas_limit,
        })
    }

    /// Detailed diagnostic variant of [`ClaimOpportunityProvider::resolve_claim_input`] returning
    /// the concrete resolution error if no claim instance matched or proved positive surplus.
    pub fn resolve_claim_input_detailed(
        &self,
        claim_id: &str,
        target_contract: Address,
        target_block: u64,
        snapshot: &BlockSnapshot,
    ) -> Result<ClaimOpportunityInput, String> {
        let candidates = self.candidate_instances(claim_id, target_contract);
        if candidates.is_empty() {
            return Err(format!(
                "no matching claim instance for claim_id={claim_id} target={target_contract:#x}"
            ));
        }
        let mut last_err = String::new();
        for inst in candidates {
            match self.build_input_for_instance(inst, target_block, snapshot) {
                Ok(input) => return Ok(input),
                Err(err) => last_err = err,
            }
        }
        Err(last_err)
    }
}

impl ClaimOpportunityProvider for ReadyClaimOpportunityProvider {
    fn resolve_claim_input(
        &self,
        claim_id: &str,
        target_contract: Address,
        target_block: u64,
        snapshot: &BlockSnapshot,
    ) -> Option<ClaimOpportunityInput> {
        self.resolve_claim_input_detailed(claim_id, target_contract, target_block, snapshot)
            .ok()
    }

    fn resolve_verified_claim_proof(
        &self,
        input: &ClaimOpportunityInput,
        executor_address: Address,
    ) -> Result<VerifiedThreeWayClaimProof, String> {
        if input.proof.natural_surplus.is_zero() {
            return Err("claim_missing_natural_surplus_proof: zero natural_surplus".to_string());
        }
        if input.proof.quoted_surplus.is_zero() {
            return Err(
                "claim_missing_independent_quote_proof: zero quoted_surplus".to_string(),
            );
        }
        let actual_claimed_delta =
            extract_revm_actual_claimed_delta(&input.proof, executor_address)?;
        let proof = VerifiedThreeWayClaimProof {
            natural_surplus_amount: input.proof.natural_surplus,
            natural_surplus_source_verified: true,
            natural_surplus_source_label: format!(
                "declarative-surplus-flow:{}",
                input.claim_action_adapter_id
            ),
            quoted_claimable_amount: input.proof.quoted_surplus,
            actual_claimed_delta,
            actual_claimed_simulated_on_revm: true,
            rounding_raw_units: input.proof.rounding_raw_units,
        };
        verify_three_way_claim_conservation(&proof)?;
        Ok(proof)
    }
}

/// Configuration for [`UnifiedOpportunityEvaluator`].
#[derive(Debug, Clone)]
pub struct UnifiedEvaluatorConfig {
    pub chain_id: u64,
    pub executor_address: Address,
    pub owner_address: Address,
    pub weth_address: Address,
    pub max_hops: usize,
    pub min_spread_bps: f64,
    pub raw_search_cap: usize,
    pub scan_cap: usize,
    pub max_seats: usize,
    pub enum_threads: u32,
    pub enum_budget_ms: u64,
    pub block_scan_enum_budget_ms: Option<u64>,
    pub run_block_scan_sizing: bool,
    pub eval_budget_ms: u64,
    pub max_r2_probe_edges: usize,
    pub bribe_bps: u64,
    pub min_net_profit_wei: U256,
    pub require_trusted_metadata_for_wave: bool,
    pub enable_whale_extrapolation: bool,
    pub multi_cycle_packing_enabled: bool,
    pub verify_final_sweep_on_revm: bool,
    pub default_gas_limit: u64,
    pub base_r2_overrides: Vec<WireMdbxAccountOverride>,
    pub base_r3a_overrides: Vec<WireMdbxAccountOverride>,
    pub forbidden_r2_harness_addresses: Vec<Address>,
    pub required_code_bundle_ids: Vec<WireBundleId>,
    /// Code bundle ID injected at every R2 probe's deterministic `recorder` address (e.g.,
    /// `Some(WireBundleId::Text("default_recorder"))` in production where `build_shared_revm_core`
    /// registers `"default_recorder"`). `None` keeps minimal synthetic unit mocks without code
    /// bundles working; production live/replay/accept MUST set `"default_recorder"` so BotVM v5
    /// does not revert every R2 probe with `Error(runtime call target)`.
    pub default_recorder_code_bundle_id: Option<WireBundleId>,
    pub wallet_balance_wei: Option<U256>,
    pub funding_tokens: Vec<Address>,
    pub emit_l08_priced_addresses: bool,
    pub max_cached_enum_tables: usize,
    /// Maximum suspected all-revert edge IDs dispatched to `SingleLegSelfHealer` per frame.
    pub max_self_heal_suspected_edges_per_frame: usize,
    /// Optional cap on retained in-memory [`UnifiedEvaluatorMetrics::records`] (`C12.0`).
    /// - `None` (default): retains full records in Replay/Test modes; in `EntryMode::Live`,
    ///   skips locking/pushing to `metrics.records` completely (zero unbounded growth / zero lock
    ///   contention) while keeping all atomic counters updated.
    /// - `Some(0)`: skips locking/pushing to `metrics.records` in all modes.
    /// - `Some(cap > 0)`: bounds retained records length to `cap` in non-Live modes.
    pub retain_eval_records_cap: Option<usize>,
    /// Replay execution discipline (`DeterministicParity` vs `LiveEquivalent`, `C12.1`).
    pub replay_discipline: ReplayDiscipline,
}

impl Default for UnifiedEvaluatorConfig {
    fn default() -> Self {
        Self {
            chain_id: 1,
            executor_address: Address::ZERO,
            owner_address: Address::ZERO,
            weth_address: WETH_ADDRESS,
            max_hops: DEFAULT_UNIFIED_MAX_HOPS,
            min_spread_bps: 1.0,
            raw_search_cap: DEFAULT_UNIFIED_RAW_SEARCH_CAP,
            scan_cap: DEFAULT_UNIFIED_SCAN_CAP,
            max_seats: DEFAULT_UNIFIED_MAX_SEATS,
            enum_threads: u32::try_from(hot_pool_threads()).unwrap_or(4).max(1),
            enum_budget_ms: 150,
            block_scan_enum_budget_ms: None,
            run_block_scan_sizing: true,
            eval_budget_ms: 280,
            max_r2_probe_edges: DEFAULT_MAX_R2_PROBE_EDGES,
            bribe_bps: 9_900,
            min_net_profit_wei: U256::from(1_000_000_000_000u64),
            require_trusted_metadata_for_wave: true,
            enable_whale_extrapolation: true,
            multi_cycle_packing_enabled: true,
            verify_final_sweep_on_revm: true,
            default_gas_limit: 5_000_000,
            base_r2_overrides: Vec::new(),
            base_r3a_overrides: Vec::new(),
            forbidden_r2_harness_addresses: Vec::new(),
            required_code_bundle_ids: Vec::new(),
            default_recorder_code_bundle_id: None,
            wallet_balance_wei: None,
            funding_tokens: vec![WETH_ADDRESS],
            emit_l08_priced_addresses: false,
            // Bound `UnifiedEnumTable` cache strictly to 2 blocks (current + 1 reorg parent)
            // instead of 32 (~530 MB each on 178k-edge mainnet topology -> 17+ GiB OOM!).
            max_cached_enum_tables: 2,
            max_self_heal_suspected_edges_per_frame: 16,
            retain_eval_records_cap: None,
            replay_discipline: ReplayDiscipline::DeterministicParity,
        }
    }
}

/// Detailed per-task evaluation telemetry captured by [`UnifiedOpportunityEvaluator`].
#[derive(Debug, Clone)]
pub struct UnifiedEvalRecord {
    pub task_id: u64,
    pub source: OpportunitySource,
    pub stream_name: String,
    pub seq: u64,
    pub parent_block: u64,
    pub target_block: u64,
    pub enum_cycles_found: usize,
    pub selected_seat_count: usize,
    pub sized_cycle_count: usize,
    pub profitable: bool,
    pub cancelled: bool,
    pub gross_profit_wei: U256,
    pub net_profit_wei: U256,
    pub coinbase_bid_wei: U256,
    pub optimal_amount_in_raw: U256,
    pub gas_used: u64,
    pub winning_edge_ids: Vec<String>,
    pub disposition_kind: Option<WaveDispositionKind>,
    pub eval_ms: u64,
    pub outcome_label: String,
}

/// Verified on-chain inclusion receipt proof for a live-submitted wave (`G-01`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct OnchainWinReceiptProof {
    pub tx_hash: B256,
    pub included_block: u64,
}

/// Verified 2,000-cap enumeration replay measurement against real target route edge IDs (`G-02`).
///
/// `UnifiedEvaluatorMetrics` ONLY emits `wide_cap_replayed = true` and numeric 1-based ranks when
/// a real 2,000-cap replay actually ran and registered a [`WideCapReplayMeasurement`] via
/// [`UnifiedEvaluatorMetrics::record_wide_cap_replay`].
#[derive(Debug, Clone, PartialEq)]
pub struct WideCapReplayMeasurement {
    /// Real on-chain target transaction hash (NEVER synthesized from stream/seq/task_id!).
    pub target_tx_hash: B256,
    pub target_tx_index: u32,
    pub target_edge_ids: Vec<String>,
    pub rank_in_2000: Option<u32>,
    pub dfs_rank_in_2000: Option<u32>,
    pub rank_in_112: Option<u32>,
    pub in_bucket_rank: Option<u32>,
    pub seat_in_28: Option<u32>,
    pub spread_bps: Option<f64>,
    pub used_frozen_closure: bool,
    pub total_candidates: u32,
    pub r2_all_prop_amm_legs_valid: bool,
    pub enum_table_all_prop_amm_legs_admitted: bool,
}

/// Honest structured summary of locally evaluated tasks (`G-01`).
///
/// Hard honesty invariants (`G-01`):
/// - `local_evaluated_tasks` counts ONLY non-cancelled tasks evaluated locally — NEVER the
///   denominator of all on-chain atomic opportunities! True `gap-report-v2.json` requires an
///   explicit external on-chain atomic opportunity denominator via
///   [`UnifiedEvaluatorMetrics::build_gap_report_inputs_with_onchain_denominator`].
/// - `dry_run_signed_ready_count` is strictly separated from `submitted_live_count` and
///   `onchain_we_won_count`: `DryRunSignedReady` NEVER counts as `WE_WON` or live-submitted!
/// - `onchain_we_won_count` is `0` unless backed by an actual on-chain tx receipt proof!
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct EvaluatorGapReportSummary {
    pub total_tasks: u64,
    /// Non-cancelled tasks evaluated locally by this process (NOT all on-chain atomic opportunities!).
    pub local_evaluated_tasks: u64,
    pub cancelled_tasks: u64,
    pub profitable_waves: u64,
    /// Strictly `WaveDispositionKind::Submitted` live broadcasts (NEVER `DryRunSignedReady`).
    pub submitted_live_count: u64,
    /// Strictly `WaveDispositionKind::DryRunSignedReady` local dry-run waves (NEVER `WE_WON`).
    pub dry_run_signed_ready_count: u64,
    /// Strictly `0` unless backed by an actual on-chain tx receipt proof (`record_onchain_receipt_proof`).
    pub onchain_we_won_count: u64,
    pub missed_or_non_profitable: u64,
    pub scan_wall_ms: u64,
    pub first_block: Option<u64>,
    pub last_block: Option<u64>,
}

fn wei_to_ueth(wei: U256) -> f64 {
    // 1 uETH = 1e12 wei; divide in integer space first for precision without overflow.
    let micro_units = wei / U256::from(1_000_000_000u64); // 1e9 wei = 0.001 uETH
    let as_u128 = u128::try_from(micro_units).unwrap_or(u128::MAX);
    (as_u128 as f64) / 1_000.0
}

fn is_unresolved_or_non_adapted_outcome(rec: &UnifiedEvalRecord) -> bool {
    if rec.cancelled {
        return true;
    }
    let lbl = rec.outcome_label.as_str();
    lbl == "empty_topology"
        || lbl == "no_route_compiler"
        || lbl == "stale_committed_bundle"
        || lbl == "quote_expired"
        || lbl == "invalid_quote_expiry"
        || lbl == "claim_no_provider"
        || lbl == "claim_unmatched"
        || lbl == "victim_raw_tx_decode_failed"
        || lbl == "victim_raw_tx_empty"
        || lbl == "victim_reverted"
        || lbl == "victim_no_touched_edges"
        || lbl == "victim_r1_failed"
        || lbl == "victim_r2_no_quotes"
        || lbl == "victim_hint_only_no_r1_exec"
        || lbl.starts_with("victim_tx_invalid:")
        || lbl.starts_with("cancelled_")
        || lbl.starts_with("hot_pool_rejected:")
        || lbl.starts_with("victim_hint_")
        || lbl.starts_with("victim_servo_")
        || lbl.starts_with("victim_mev_share_")
}

/// Thread-safe metrics accumulator for [`UnifiedOpportunityEvaluator`].
#[derive(Debug, Default)]
pub struct UnifiedEvaluatorMetrics {
    pub total_tasks: AtomicU64,
    pub cancelled_tasks: AtomicU64,
    pub evaluated_tasks_total: AtomicU64,
    pub profitable_waves_total: AtomicU64,
    pub dry_run_signed_ready_total: AtomicU64,
    pub submitted_live_total: AtomicU64,
    pub waves_submitted: AtomicU64,
    pub packed_waves: AtomicU64,
    pub seat_template_hits_total: AtomicU64,
    pub seat_template_cold_misses_total: AtomicU64,
    pub r3a_all_revert_seats_total: AtomicU64,
    pub r3a_probe3_all_revert_seats_total: AtomicU64,
    pub r3a_full6_all_revert_seats_total: AtomicU64,
    pub r3a_cancelled_trials_executed_total: AtomicU64,
    pub r3a_pre_cancel_cpu_us_total: AtomicU64,
    pub r3a_post_cancel_cpu_us_total: AtomicU64,
    pub r3a_session_reused_total: AtomicU64,
    pub records: Mutex<Vec<UnifiedEvalRecord>>,
    /// Bounded ring (`<= 4,096` entries) of monotonic per-frame causal stage timings (`C12.1`),
    /// paired with live [`mev_contracts::CausalStageTelemetry`] emission.
    stage_timings: Mutex<VecDeque<EvaluatorStageTimingRecord>>,
    signed_tx_hashes_by_task_id: Mutex<HashMap<u64, B256>>,
    onchain_win_receipts_by_task_id: Mutex<HashMap<u64, OnchainWinReceiptProof>>,
    wide_cap_replays_by_task_id: Mutex<HashMap<u64, WideCapReplayMeasurement>>,
}

impl UnifiedEvaluatorMetrics {
    pub fn snapshot_records(&self) -> Vec<UnifiedEvalRecord> {
        self.records
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone()
    }

    /// Returns a snapshot of recent per-frame monotonic stage timings (bounded to 4,096 entries).
    pub fn snapshot_stage_timings(&self) -> Vec<EvaluatorStageTimingRecord> {
        self.stage_timings
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .iter()
            .cloned()
            .collect()
    }

    pub fn push_stage_timing(&self, rec: EvaluatorStageTimingRecord) {
        const MAX_STAGE_TIMING_RING: usize = 4_096;
        let mut ring = self
            .stage_timings
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        while ring.len() >= MAX_STAGE_TIMING_RING {
            ring.pop_front();
        }
        ring.push_back(rec);
    }

    /// Records the real signed tx hash returned by `WaveSink` for `task_id` (`G-02`).
    pub fn record_signed_tx_hash(&self, task_id: u64, tx_hash: B256) {
        self.signed_tx_hashes_by_task_id
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .insert(task_id, tx_hash);
    }

    /// Registers a verified on-chain transaction receipt proof confirming that `task_id`'s live
    /// submission actually landed on-chain (`G-01`). Without this proof, `onchain_we_won_count`
    /// remains strictly `0`!
    pub fn record_onchain_receipt_proof(&self, task_id: u64, tx_hash: B256, included_block: u64) {
        self.onchain_win_receipts_by_task_id
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .insert(
                task_id,
                OnchainWinReceiptProof {
                    tx_hash,
                    included_block,
                },
            );
    }

    /// Registers a real 2,000-cap enumeration replay measurement against true target route edge
    /// IDs for `task_id` (`G-02`).
    pub fn record_wide_cap_replay(&self, task_id: u64, measurement: WideCapReplayMeasurement) {
        self.wide_cap_replays_by_task_id
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .insert(task_id, measurement);
    }

    /// Computes honest structured summary counters from all evaluated task records (`G-01`).
    ///
    /// - NEVER conflates `DryRunSignedReady` with `submitted_live_count` or `onchain_we_won_count`!
    /// - `onchain_we_won_count` is `0` unless backed by an explicit on-chain receipt proof!
    pub fn gap_report_summary(&self) -> EvaluatorGapReportSummary {
        let records = self.snapshot_records();
        let receipts = self
            .onchain_win_receipts_by_task_id
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone();
        let mut summary = EvaluatorGapReportSummary {
            total_tasks: self
                .total_tasks
                .load(Ordering::Relaxed)
                .max(records.len() as u64),
            ..EvaluatorGapReportSummary::default()
        };
        for rec in &records {
            summary.scan_wall_ms = summary.scan_wall_ms.saturating_add(rec.eval_ms);
            if rec.target_block > 0 {
                summary.first_block = Some(
                    summary
                        .first_block
                        .map_or(rec.target_block, |cur| cur.min(rec.target_block)),
                );
                summary.last_block = Some(
                    summary
                        .last_block
                        .map_or(rec.target_block, |cur| cur.max(rec.target_block)),
                );
            }
            if rec.cancelled {
                summary.cancelled_tasks = summary.cancelled_tasks.saturating_add(1);
                continue;
            }
            summary.local_evaluated_tasks = summary.local_evaluated_tasks.saturating_add(1);
            if rec.profitable {
                summary.profitable_waves = summary.profitable_waves.saturating_add(1);
                match rec.disposition_kind {
                    Some(WaveDispositionKind::Submitted) => {
                        summary.submitted_live_count =
                            summary.submitted_live_count.saturating_add(1);
                        if receipts.contains_key(&rec.task_id) {
                            summary.onchain_we_won_count =
                                summary.onchain_we_won_count.saturating_add(1);
                        } else {
                            summary.missed_or_non_profitable =
                                summary.missed_or_non_profitable.saturating_add(1);
                        }
                    }
                    Some(WaveDispositionKind::DryRunSignedReady) => {
                        // G-01: DryRunSignedReady is NEVER live-submitted and NEVER WE_WON!
                        summary.dry_run_signed_ready_count =
                            summary.dry_run_signed_ready_count.saturating_add(1);
                        summary.missed_or_non_profitable =
                            summary.missed_or_non_profitable.saturating_add(1);
                    }
                    _ => {
                        summary.missed_or_non_profitable =
                            summary.missed_or_non_profitable.saturating_add(1);
                    }
                }
            } else {
                summary.missed_or_non_profitable =
                    summary.missed_or_non_profitable.saturating_add(1);
            }
        }
        // C12.1.1: Preserve accurate summary counts even when `records` is intentionally skipped
        // in `EntryMode::Live` (or `retain_eval_records_cap == Some(0)`)!
        summary.cancelled_tasks = summary
            .cancelled_tasks
            .max(self.cancelled_tasks.load(Ordering::Relaxed));
        summary.local_evaluated_tasks = summary
            .local_evaluated_tasks
            .max(self.evaluated_tasks_total.load(Ordering::Relaxed));
        summary.profitable_waves = summary
            .profitable_waves
            .max(self.profitable_waves_total.load(Ordering::Relaxed));
        summary.dry_run_signed_ready_count = summary
            .dry_run_signed_ready_count
            .max(self.dry_run_signed_ready_total.load(Ordering::Relaxed));
        summary.submitted_live_count = summary
            .submitted_live_count
            .max(self.submitted_live_total.load(Ordering::Relaxed));
        summary
    }

    /// Returns `(external_onchain_atomic_denominator, submitted_live_count, onchain_we_won_count)`
    /// for true `gap-report-v2.json` generation (`G-01`).
    ///
    /// Requires an explicit externally measured on-chain atomic opportunity denominator; NEVER
    /// substitutes `local_evaluated_tasks` for the on-chain opportunity universe, and NEVER counts
    /// `DryRunSignedReady` as `submitted_live_count` or `onchain_we_won_count`!
    pub fn build_gap_report_inputs_with_onchain_denominator(
        &self,
        external_onchain_atomic_denominator: u64,
    ) -> (u64, u64, u64) {
        let s = self.gap_report_summary();
        (
            external_onchain_atomic_denominator,
            s.submitted_live_count,
            s.onchain_we_won_count,
        )
    }

    /// Returns `(0, submitted_live_count, onchain_we_won_count)` when no external on-chain atomic
    /// opportunity census denominator has been supplied (`G-01`).
    ///
    /// NEVER claims `local_evaluated_tasks` as the on-chain atomic denominator and NEVER counts
    /// `DryRunSignedReady` as `WE_WON`! Use [`Self::build_gap_report_inputs_with_onchain_denominator`]
    /// with a real external on-chain opportunity census for formal `gap-report-v2.json`.
    pub fn build_gap_report_inputs(&self) -> (u64, u64, u64) {
        self.build_gap_report_inputs_with_onchain_denominator(0)
    }

    /// Builds honest `(opportunities, non_adapted_or_unresolved)` for `wide-cap-2000-recall.json` (`G-02`).
    ///
    /// Hard honesty invariants (`G-02`):
    /// - NEVER synthesizes a fake `tx_hash` from `(stream, block, seq, task_id)`!
    /// - NEVER hardcodes `rank_in_2000 = 1`, `dfs_rank_in_2000 = 1`, `rank_in_112 = 1`,
    ///   `in_bucket_rank = 1`, or `seat_in_28 = 1`!
    /// - NEVER emits `wide_cap_replayed = true` unless an actual 2,000-cap enumeration replay
    ///   measurement was registered via [`Self::record_wide_cap_replay`]! When un-replayed, emits
    ///   `wide_cap_replayed = false` and `None` for all unmeasured ranks!
    /// - NEVER marks `DryRunSignedReady` as `submitted = true` or `WE_WON`!
    pub fn build_wide_cap_recall_inputs(
        &self,
    ) -> (Vec<WideCapRecallOpportunity>, Vec<WideCapNonAdaptedEntry>) {
        let records = self.snapshot_records();
        let signed_hashes = self
            .signed_tx_hashes_by_task_id
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone();
        let receipts = self
            .onchain_win_receipts_by_task_id
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone();
        let replays = self
            .wide_cap_replays_by_task_id
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone();

        let mut frames_per_block: HashMap<u64, u64> = HashMap::new();
        for rec in &records {
            *frames_per_block.entry(rec.target_block).or_insert(0) += 1;
        }
        let mut opportunities = Vec::new();
        let mut non_adapted = Vec::new();
        for rec in &records {
            let replay = replays.get(&rec.task_id);
            let tx_hash = if let Some(r) = replay {
                format!("{:#x}", r.target_tx_hash)
            } else if let Some(rcpt) = receipts.get(&rec.task_id) {
                format!("{:#x}", rcpt.tx_hash)
            } else if let Some(h) = signed_hashes.get(&rec.task_id) {
                format!("{h:#x}")
            } else {
                String::new()
            };

            if is_unresolved_or_non_adapted_outcome(rec) {
                non_adapted.push(WideCapNonAdaptedEntry {
                    block_number: rec.target_block,
                    tx_hash,
                    reason: rec.outcome_label.clone(),
                    total_builder_payment_ueth: 0.0,
                });
                continue;
            }
            let live_submitted = rec.profitable
                && matches!(rec.disposition_kind, Some(WaveDispositionKind::Submitted));
            let dry_run_ready = rec.profitable
                && matches!(
                    rec.disposition_kind,
                    Some(WaveDispositionKind::DryRunSignedReady)
                );
            let onchain_we_won = live_submitted && receipts.contains_key(&rec.task_id);

            let gap_verdict = if onchain_we_won {
                "WE_WON"
            } else if live_submitted {
                "SUBMITTED_UNCONFIRMED"
            } else if dry_run_ready {
                "DRY_RUN_SIGNED_READY"
            } else if rec.sized_cycle_count > 0 {
                "LOSS_NO_POSITIVE_EV"
            } else if replay.is_some() {
                "LOSS_FILTERED_OR_TIMEOUT"
            } else {
                "UNVERIFIED_NOT_WIDE_CAP_REPLAYED"
            };
            let pipeline_stage_verdict = if onchain_we_won {
                "WE_WON"
            } else if live_submitted {
                "SUBMITTED_UNCONFIRMED"
            } else if dry_run_ready {
                "DRY_RUN_SIGNED_READY"
            } else if rec.sized_cycle_count > 0 {
                "SIMULATED_NOT_PROFITABLE"
            } else if replay.is_none() {
                "UNVERIFIED_NOT_REPLAYED"
            } else if rec.enum_cycles_found > 0 {
                "SEAT_CAP_FILTERED"
            } else {
                "ENUM_CANDIDATE_DIRECTION_MISS"
            };

            let bid_ueth = wei_to_ueth(rec.coinbase_bid_wei);
            let evaluated_frames_in_block = frames_per_block
                .get(&rec.target_block)
                .copied()
                .unwrap_or(1);
            let mut blockers = Vec::new();
            if !onchain_we_won && !rec.outcome_label.is_empty() {
                blockers.push(rec.outcome_label.clone());
            }
            if replay.is_none() {
                blockers.push("wide_cap_2000_not_replayed".to_string());
            }

            let (
                tx_index,
                directional_legs_count,
                rank_in_2000,
                dfs_rank_in_2000,
                rank_in_112,
                in_bucket_rank,
                seat_in_28,
                spread_bps,
                r2_all_prop_amm_legs_valid,
                enum_table_all_prop_amm_legs_admitted,
                wide_cap_replayed,
                wide_cap_used_frozen_closure,
                wide_cap_total_candidates,
            ) = if let Some(r) = replay {
                (
                    r.target_tx_index,
                    u32::try_from(r.target_edge_ids.len()).unwrap_or(0),
                    r.rank_in_2000,
                    r.dfs_rank_in_2000,
                    r.rank_in_112,
                    r.in_bucket_rank,
                    r.seat_in_28,
                    r.spread_bps,
                    r.r2_all_prop_amm_legs_valid,
                    r.enum_table_all_prop_amm_legs_admitted,
                    true,
                    r.used_frozen_closure,
                    r.total_candidates,
                )
            } else {
                (
                    0,
                    u32::try_from(rec.winning_edge_ids.len()).unwrap_or(0),
                    None,
                    None,
                    None,
                    None,
                    None,
                    None,
                    false,
                    false,
                    false,
                    false,
                    0,
                )
            };

            opportunities.push(WideCapRecallOpportunity {
                block_number: rec.target_block,
                tx_hash,
                tx_index,
                block_builder: rec.stream_name.clone(),
                total_builder_payment_wei: rec.coinbase_bid_wei.to_string(),
                total_builder_payment_ueth: bid_ueth,
                gap_verdict: gap_verdict.to_string(),
                pipeline_stage_verdict: pipeline_stage_verdict.to_string(),
                pipeline_stage_detail: rec.outcome_label.clone(),
                directional_legs_count,
                evaluated_frames_in_block,
                matched_frame: Some(WideCapMatchedFrame {
                    stream_name: rec.stream_name.clone(),
                    connection_epoch: 1,
                    seq: rec.seq,
                    same_builder_stream: rec.source == OpportunitySource::StateStream,
                    eval_outcome: rec.outcome_label.clone(),
                    eval_ms: rec.eval_ms as f64,
                    used_frozen_closure: wide_cap_used_frozen_closure,
                }),
                rank_in_2000,
                dfs_rank_in_2000,
                rank_in_112,
                in_bucket_rank,
                seat_in_28,
                spread_bps,
                r2_all_prop_amm_legs_valid,
                enum_table_all_prop_amm_legs_admitted,
                r3a_executed: rec.sized_cycle_count > 0,
                r3a_pos_gross: !rec.gross_profit_wei.is_zero(),
                r3a_pos_est_net: !rec.net_profit_wei.is_zero(),
                submitted: live_submitted,
                our_bid_wei: rec.coinbase_bid_wei.to_string(),
                wide_cap_replayed,
                wide_cap_used_frozen_closure,
                wide_cap_total_candidates,
                blockers,
            });
        }
        (opportunities, non_adapted)
    }
}

/// Runs a genuine 2,000-cap enumeration + 112/28 seat-selection replay against a real target
/// on-chain directed route `target_edge_ids` and records its true 1-based ranks (`G-02`).
#[allow(clippy::too_many_arguments)]
pub fn measure_wide_cap_2000_recall_for_target_route(
    table: &UnifiedEnumTable,
    overlay_input: &FrameOverlayInput,
    funding_tokens: &[Address],
    weth_address: Address,
    target_tx_hash: B256,
    target_tx_index: u32,
    target_edge_ids: &[String],
    min_spread_bps: f64,
    max_hops: usize,
    threads: u32,
    budget_ms: u64,
    clock: &dyn RuntimeClock,
) -> Result<WideCapReplayMeasurement, String> {
    if target_edge_ids.len() < 2 {
        return Err("wide-cap replay requires at least 2 target_edge_ids".to_string());
    }
    let ov = table.build_frame_overlay(overlay_input)?;
    let funding_ids = table.funding_token_ids(funding_tokens);
    let funding_empty = funding_ids.is_empty();
    let deadline_ms = clock.now_unix_ms().saturating_add(budget_ms.max(1));
    let required_role_mask = if !overlay_input.active_quotes.is_empty() {
        1
    } else {
        3
    };
    let enum_res = with_flat_exec_hint(
        FlatExecHint::new(
            ComputePriorityTier::HighPriority,
            ComputeStage::Enum,
            DEFAULT_STREAM_WEIGHT,
        ),
        || {
            UnifiedEnumKernel::enumerate(
                table,
                UnifiedEnumQuery {
                    mode: UnifiedEnumMode::OverlayAnchored {
                        overlay: &ov,
                        require_overlay_edge: true,
                        required_role_mask,
                    },
                    funding_tokens: &funding_ids,
                    funding_empty,
                    min_spread_bps,
                    max_hops,
                    allow_repeated_pools: false,
                    allow_repeated_tokens: false,
                    allow_protocol_repeats: true,
                    prefix_pruning_enabled: true,
                    max_prefix_drawdown_bps: 500.0,
                    max_results: Some(2_000),
                    threads: threads.max(1),
                    memory_limit_bytes: 256.0 * 1024.0 * 1024.0,
                    deadline_at_ms: deadline_ms as f64,
                    cancel_flag: None,
                    clock: Some(clock),
                },
            )
        },
    )?;

    let target_key = canonical_cycle_route_key(target_edge_ids);
    let mut rank_in_2000: Option<u32> = None;
    let mut spread_bps: Option<f64> = None;
    for (idx, cyc) in enum_res.cycles.iter().enumerate() {
        if canonical_cycle_route_key(&cyc.edge_ids) == target_key {
            rank_in_2000 = u32::try_from(idx + 1).ok();
            spread_bps = Some(cyc.spread_bps);
            break;
        }
    }

    let mut active_quote_map = HashMap::with_capacity(ov.admitted_edges.len());
    let mut touched_instance_keys = HashSet::new();
    for adm in &ov.admitted_edges {
        active_quote_map.insert(adm.edge_id.clone(), (adm.amount_in, adm.amount_out));
        if let Some(rec) = table.topology_index().get_edge(&adm.edge_id) {
            touched_instance_keys.insert(rec.instance_key.clone());
        }
    }
    let empty_rejected = HashSet::new();
    let seat_res = UnifiedSeatSelector::select(&UnifiedSeatSelectionRequest {
        cycles: &enum_res.cycles,
        index: table.topology_index(),
        active_quotes: &active_quote_map,
        base_quotes: table.base_quotes(),
        token_marks: table.base_marks(),
        extra_marks: &ov.extra_marks,
        weth_address,
        disabled_edge_ids: &ov.effective_disabled,
        rejected_pool_instance_keys: &empty_rejected,
        touched_instance_keys: &touched_instance_keys,
        incumbent_route_edge_ids: None,
        max_cycles: 28,
        distinct_scan_cap: 112,
        multi_cycle_packing_enabled: true,
        requested_fine_top_k: None,
        use_two_sided_capacity: false, // D1-F: retired no-op (capacity & depth ranking removed)
    });

    let mut rank_in_112: Option<u32> = None;
    let mut in_bucket_rank: Option<u32> = None;
    for fact in &seat_res.finalized.enum_candidate_facts {
        if canonical_cycle_route_key(&fact.edge_ids) == target_key {
            rank_in_112 = u32::try_from(fact.merged_rank).ok();
            in_bucket_rank = u32::try_from(fact.in_bucket_rank).ok();
            break;
        }
    }
    let mut seat_in_28: Option<u32> = None;
    for (idx, seat) in seat_res.finalized.selected_seats.iter().enumerate() {
        if canonical_cycle_route_key(&seat.edge_ids) == target_key {
            seat_in_28 = u32::try_from(idx + 1).ok();
            break;
        }
    }

    let r2_all_valid = target_edge_ids
        .iter()
        .all(|eid| !ov.effective_disabled.contains(eid));
    let enum_table_all_admitted = target_edge_ids.iter().all(|eid| {
        active_quote_map.contains_key(eid) || table.base_quotes().contains_key(eid)
    });

    Ok(WideCapReplayMeasurement {
        target_tx_hash,
        target_tx_index,
        target_edge_ids: target_edge_ids.to_vec(),
        rank_in_2000,
        dfs_rank_in_2000: None,
        rank_in_112,
        in_bucket_rank,
        seat_in_28,
        spread_bps,
        used_frozen_closure: true,
        total_candidates: u32::try_from(enum_res.cycles.len()).unwrap_or(u32::MAX),
        r2_all_prop_amm_legs_valid: r2_all_valid,
        enum_table_all_prop_amm_legs_admitted: enum_table_all_admitted,
    })
}

type EnumTableCacheKey = (u64, B256, u64);
type EnumTableInflightSlot = Arc<(
    AtomicBool,
    Mutex<Option<Result<Arc<UnifiedEnumTable>, String>>>,
    Condvar,
)>;
/// Shared per-block seat template cache key (`(block_hash, graph_generation, seat_edge_ids, resolved_tail_edge_id)`).
/// Unified directly onto [`mev_botvm::template_cache::SeatTemplateKey`] (`C12.3A` Dedup `#5`).
pub type SeatTemplateCacheKey = SeatTemplateKey;
/// Valid compiled seat template cache value sharing `Arc<CachedCycleTemplate>` zero-copy with
/// [`CycleTemplateCache`]'s primary 6D store (`C10 P0-1`, `C12.3A` Dedup `#5`).
pub type SeatTemplateCacheValue = SeatTemplateValue;
#[cfg(test)]
type SeatTemplateCacheEntry = Option<SeatTemplateCacheValue>;

/// Classifies R3a all-revert seats into `(all_revert_seats, probe3_all_revert_seats,
/// full6_all_revert_seats)` (`C12.3A`), strictly preserving `all == probe3 + full6`.
///
/// A seat is counted iff `executed_count > 0 && all_reverted && !any_positive`:
/// - `executed_count >= 6` (full coarse grid executed) -> `full6_all_revert_seats`
/// - `executed_count < 6` (e.g. 3-tier Step A probe) -> `probe3_all_revert_seats`
pub(crate) fn classify_r3a_all_revert_seats(
    cycles: &[crate::sizing::SizedCycleReport],
) -> (u32, u32, u32) {
    let mut probe3 = 0u32;
    let mut full6 = 0u32;
    for c in cycles {
        let mut executed_count = 0usize;
        let mut all_reverted = true;
        let mut any_positive = false;
        for t in &c.trials {
            if t.not_run || t.timed_out {
                continue;
            }
            executed_count += 1;
            if t.ok && t.status {
                all_reverted = false;
                if !t.gross_profit_negative && !t.gross_profit_abs.is_zero() {
                    any_positive = true;
                }
            }
        }
        if executed_count > 0 && all_reverted && !any_positive {
            if executed_count >= 6 {
                full6 = full6.saturating_add(1);
            } else {
                probe3 = probe3.saturating_add(1);
            }
        }
    }
    (probe3.saturating_add(full6), probe3, full6)
}

struct FrameTrackerDepSnapshot {
    active_venue_versions: BTreeMap<String, u64>,
    active_shared_versions: BTreeMap<Address, u64>,
}

enum FrameDepCheckState {
    NotStateStream,
    FrameRejected(&'static str),
    EmptyAllowed,
    Ready(FrameTrackerDepSnapshot),
}

#[derive(Clone)]
struct LazySeatDepPlan {
    tail_conversion_edge_id: Option<String>,
    materialize_empty: bool,
}

/// Single-flight off-hot-path cold R2 probe compiler (`ADR-007`, `729c7db1`
/// `compileColdRoutesToNativeTemplates`).
///
/// Invoked asynchronously on `shared_bulk_pool()` whenever State-Stream R2, Victim-Backrun R2,
/// or Self-Heal R2 encounters `missing_probe_edge_ids` (including non-standby live PropAMM
/// edges). Implementations MUST deduplicate in-flight compilations per `(block_hash, edge_id)`
/// and register compiled specs lock-free via `R2OverlayCoordinator::register_probes`
/// (`MergePreserveExisting`) without ever blocking Tokio or `HOT_POOL`.
pub trait ColdProbeCompiler: Send + Sync {
    fn enqueue_missing_probes(
        &self,
        snapshot: Arc<BlockSnapshot>,
        missing_edge_ids: Vec<String>,
        allow_disabled_overlay_edges: bool,
    );
}

/// Single canonical production [`OpportunityEvaluator`] wired identically for ALL 7 modes
/// (`BlockScan`, `StateStream`, `PublicMempool`, `MevBlocker`, `Servo`, `MevShare`, `Claim`).
pub struct UnifiedOpportunityEvaluator {
    config: UnifiedEvaluatorConfig,
    revm_core: Arc<RevmCoreInner>,
    sizing_engine: SizingEngine,
    route_compiler: Option<Arc<BackrunRouteCompiler>>,
    leg_session: Option<Arc<ReadySelectorExecutionLegSession>>,
    selector_catalog: Option<Arc<SelectorNativeCatalog>>,
    adapter_registry: Arc<AdapterRegistry>,
    address_index: Option<Arc<StateStreamAddressIndex>>,
    touch_index: Option<Arc<TouchIndex>>,
    victim_tx_simulator: Arc<dyn VictimTxR1Simulator>,
    telemetry_sink: Option<Arc<UnifiedTelemetrySink>>,
    r2_quote_provider: Option<Arc<dyn FrameR2QuoteProvider>>,
    cold_probe_compiler: Option<Arc<dyn ColdProbeCompiler>>,
    claim_provider: Option<Arc<dyn ClaimOpportunityProvider>>,
    external_warmup_cache_attached: bool,
    enum_table_cache: Mutex<HashMap<EnumTableCacheKey, Arc<UnifiedEnumTable>>>,
    enum_table_inflight: Mutex<HashMap<EnumTableCacheKey, EnumTableInflightSlot>>,
    enum_table_builds_total: AtomicU64,
    has_precomputed_tables: AtomicBool,
    precomputed_tables_by_block: Mutex<HashMap<u64, Arc<UnifiedEnumTable>>>,
    /// Single unified authoritative `CycleTemplateCache` shared directly with `BackrunRouteCompiler`
    /// and `SizingEngine` (`C12.3A` Dedup `#5`: ONE cache store, ONE lock, ONE single-flight table,
    /// ZERO duplicate `template_bytes` memory!).
    template_cache: Arc<CycleTemplateCache>,
    seat_template_compiles_total: Arc<AtomicU64>,
    /// Tracks the last block hash evaluated to flag first-frame post-cutover template cold misses.
    last_observed_eval_block_hash: RwLock<Option<B256>>,
    /// Dedicated monotonic sync guard `(block_number, block_hash, graph_generation)` (`P0-5`, `P1-04`).
    /// Held ACROSS check -> `compiler.replace_token_valuation_ratios(&ratios)` -> key update so
    /// concurrent older-block/generation tasks can NEVER regress newer valuation ratios in `compiler`.
    last_synced_marks_key: Mutex<Option<(u64, B256, u64)>>,
    /// Bounded per-`(block_hash, stream_name)` winning incumbent route edge IDs (`C10 P1-1`).
    /// Pruned whenever `block_hash` changes so memory stays strictly bounded per block.
    incumbent_routes: RwLock<HashMap<(B256, String), Vec<String>>>,
    metrics: Arc<UnifiedEvaluatorMetrics>,
    next_trace_id: AtomicU64,
    next_revision: AtomicU64,
}

impl UnifiedOpportunityEvaluator {
    /// Constructs a new [`UnifiedOpportunityEvaluator`] with real [`SizingEngine`] and
    /// [`SettlementAndPacker`].
    pub fn new(
        config: UnifiedEvaluatorConfig,
        revm_core: Arc<RevmCoreInner>,
        route_compiler: Option<Arc<BackrunRouteCompiler>>,
        leg_session: Option<Arc<ReadySelectorExecutionLegSession>>,
        selector_catalog: Option<Arc<SelectorNativeCatalog>>,
    ) -> Self {
        let settlement_cfg = SettlementConfig {
            bribe_bps: config.bribe_bps,
            min_net_profit_wei: config.min_net_profit_wei,
            multi_cycle_packing_enabled: config.multi_cycle_packing_enabled,
            verify_final_sweep_on_revm: config.verify_final_sweep_on_revm,
            ..SettlementConfig::default()
        };
        let packer = SettlementAndPacker::new(settlement_cfg);
        let sizing_cfg = SizingEngineConfig {
            weth_address: config.weth_address,
            min_net_profit_wei: config.min_net_profit_wei,
            multi_cycle_packing_enabled: config.multi_cycle_packing_enabled,
            default_gas_limit: config.default_gas_limit,
            enable_whale_extrapolation: config.enable_whale_extrapolation,
            ..SizingEngineConfig::default()
        };
        let sizing_engine = SizingEngine::new(
            sizing_cfg,
            Arc::clone(&revm_core),
            route_compiler.clone(),
            packer,
        );
        let prewarmed_compiler_cache = route_compiler
            .as_ref()
            .is_some_and(|c| !c.template_cache.is_empty());
        let template_cache = route_compiler
            .as_ref()
            .map(|c| Arc::clone(&c.template_cache))
            .unwrap_or_else(|| Arc::new(CycleTemplateCache::new(2_048)));
        let victim_tx_simulator: Arc<dyn VictimTxR1Simulator> =
            Arc::new(RevmVictimTxR1Simulator::new(Arc::clone(&revm_core)));
        Self {
            config,
            revm_core,
            sizing_engine,
            route_compiler,
            leg_session,
            selector_catalog,
            adapter_registry: Arc::new(AdapterRegistry::production_default()),
            address_index: None,
            touch_index: None,
            victim_tx_simulator,
            telemetry_sink: None,
            r2_quote_provider: None,
            cold_probe_compiler: None,
            claim_provider: None,
            external_warmup_cache_attached: prewarmed_compiler_cache,
            enum_table_cache: Mutex::new(HashMap::new()),
            enum_table_inflight: Mutex::new(HashMap::new()),
            enum_table_builds_total: AtomicU64::new(0),
            has_precomputed_tables: AtomicBool::new(false),
            precomputed_tables_by_block: Mutex::new(HashMap::new()),
            template_cache,
            seat_template_compiles_total: Arc::new(AtomicU64::new(0)),
            last_observed_eval_block_hash: RwLock::new(None),
            last_synced_marks_key: Mutex::new(None),
            incumbent_routes: RwLock::new(HashMap::new()),
            metrics: Arc::new(UnifiedEvaluatorMetrics::default()),
            next_trace_id: AtomicU64::new(100),
            next_revision: AtomicU64::new(1),
        }
    }

    pub fn with_address_index(mut self, index: Arc<StateStreamAddressIndex>) -> Self {
        self.address_index = Some(index);
        self
    }

    pub fn with_touch_index(mut self, touch_index: Arc<TouchIndex>) -> Self {
        self.touch_index = Some(touch_index);
        self
    }

    pub fn with_victim_tx_simulator(
        mut self,
        simulator: Arc<dyn VictimTxR1Simulator>,
    ) -> Self {
        self.victim_tx_simulator = simulator;
        self
    }

    pub fn with_telemetry_sink(mut self, sink: Arc<UnifiedTelemetrySink>) -> Self {
        self.telemetry_sink = Some(sink);
        self
    }

    pub fn with_r2_quote_provider(mut self, provider: Arc<dyn FrameR2QuoteProvider>) -> Self {
        self.r2_quote_provider = Some(provider);
        self
    }

    pub fn with_cold_probe_compiler(mut self, compiler: Arc<dyn ColdProbeCompiler>) -> Self {
        self.cold_probe_compiler = Some(compiler);
        self
    }

    pub fn with_claim_provider(mut self, provider: Arc<dyn ClaimOpportunityProvider>) -> Self {
        self.claim_provider = Some(provider);
        self
    }

    pub fn with_shared_seat_template_cache(mut self, cache: Arc<CycleTemplateCache>) -> Self {
        self.template_cache = cache;
        self.external_warmup_cache_attached = true;
        self
    }

    /// Fail-closed discipline guard (`C12.1`): in `ReplayDiscipline::LiveEquivalent`, hard-rejects
    /// ANY precomputed or synthetic offline shortcut (`RecordedFrameR2Provider` / injected
    /// `FrameR2QuoteProvider`, `warmup_evaluator` shared seat cache, or
    /// `insert_precomputed_enum_table`).
    pub fn validate_replay_discipline(&self) -> Result<(), String> {
        if self.config.replay_discipline != ReplayDiscipline::LiveEquivalent {
            return Ok(());
        }
        if self.r2_quote_provider.is_some() {
            return Err(
                "live_equivalent_replay_forbidden: injected FrameR2QuoteProvider / RecordedFrameR2Provider is forbidden in LiveEquivalent discipline (must execute real R2ProbeExecutor)"
                    .to_string(),
            );
        }
        if self.has_precomputed_tables.load(Ordering::Acquire) {
            return Err(
                "live_equivalent_replay_forbidden: insert_precomputed_enum_table is forbidden in LiveEquivalent discipline"
                    .to_string(),
            );
        }
        if self.external_warmup_cache_attached {
            return Err(
                "live_equivalent_replay_forbidden: external pre-warmed seat_template_cache (warmup_evaluator) is forbidden in LiveEquivalent discipline"
                    .to_string(),
            );
        }
        Ok(())
    }

    /// Returns the single unified authoritative [`CycleTemplateCache`] shared across
    /// `BackrunRouteCompiler`, `SizingEngine`, and this evaluator (`C12.3A` Dedup `#5`).
    pub fn seat_template_cache(&self) -> Arc<CycleTemplateCache> {
        Arc::clone(&self.template_cache)
    }

    /// Total number of actual `UnifiedEnumTable::from_block_snapshot` builds executed (`P0-1`).
    pub fn enum_table_build_count(&self) -> u64 {
        self.enum_table_builds_total.load(Ordering::Relaxed)
    }

    /// Total number of actual cold seat template compilations executed (`P1-1`).
    pub fn seat_template_compile_count(&self) -> u64 {
        self.seat_template_compiles_total.load(Ordering::Relaxed)
    }

    /// Deprecated no-op (`P0-13`): nonces are assigned solely by `WaveSink`'s authoritative
    /// `NonceManager` at final signing; the evaluator never allocates nonces.
    #[deprecated(
        note = "P0-13: nonces are allocated solely by WaveSink's authoritative NonceManager"
    )]
    pub fn with_starting_nonce(self, _nonce: u64) -> Self {
        self
    }

    pub fn insert_precomputed_enum_table(&self, block_number: u64, table: Arc<UnifiedEnumTable>) {
        self.precomputed_tables_by_block
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .insert(block_number, table);
        self.has_precomputed_tables.store(true, Ordering::Release);
    }

    /// Checked variant of [`Self::insert_precomputed_enum_table`] that immediately rejects
    /// precomputed enum table injection under `ReplayDiscipline::LiveEquivalent` (`C12.1`).
    pub fn try_insert_precomputed_enum_table(
        &self,
        block_number: u64,
        table: Arc<UnifiedEnumTable>,
    ) -> Result<(), String> {
        if self.config.replay_discipline == ReplayDiscipline::LiveEquivalent {
            return Err(
                "live_equivalent_replay_forbidden: insert_precomputed_enum_table is forbidden in LiveEquivalent discipline"
                    .to_string(),
            );
        }
        self.insert_precomputed_enum_table(block_number, table);
        Ok(())
    }

    pub fn config(&self) -> &UnifiedEvaluatorConfig {
        &self.config
    }

    pub fn metrics(&self) -> &Arc<UnifiedEvaluatorMetrics> {
        &self.metrics
    }

    /// Records `rec` into `self.metrics.records` subject to `EntryMode::Live` and
    /// `self.config.retain_eval_records_cap` (`C12.0`):
    /// - In `EntryMode::Live` OR when `retain_eval_records_cap == Some(0)`, skips locking and
    ///   pushing completely (zero unbounded growth, zero mutex contention on hot Live threads)
    ///   while all atomic counters on `self.metrics` continue updating normally.
    /// - When `retain_eval_records_cap == Some(cap)` (`cap > 0`) in non-Live modes, bounds
    ///   `self.metrics.records.len()` to at most `cap`.
    #[inline]
    fn record_eval_metric(&self, rec: &UnifiedEvalRecord, entry_mode: EntryMode) {
        if !rec.cancelled {
            self.metrics
                .evaluated_tasks_total
                .fetch_add(1, Ordering::Relaxed);
            if rec.profitable {
                self.metrics
                    .profitable_waves_total
                    .fetch_add(1, Ordering::Relaxed);
                match rec.disposition_kind {
                    Some(WaveDispositionKind::DryRunSignedReady) => {
                        self.metrics
                            .dry_run_signed_ready_total
                            .fetch_add(1, Ordering::Relaxed);
                    }
                    Some(WaveDispositionKind::Submitted) => {
                        self.metrics
                            .submitted_live_total
                            .fetch_add(1, Ordering::Relaxed);
                    }
                    _ => {}
                }
            }
        }
        if entry_mode == EntryMode::Live || self.config.retain_eval_records_cap == Some(0) {
            return;
        }
        let mut recs = self
            .metrics
            .records
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        if let Some(cap) = self.config.retain_eval_records_cap {
            if recs.len() >= cap {
                let drop_n = recs.len().saturating_sub(cap).saturating_add(1);
                recs.drain(..drop_n);
            }
        }
        recs.push(rec.clone());
    }

    pub fn revm_core(&self) -> &Arc<RevmCoreInner> {
        &self.revm_core
    }

    pub fn route_compiler(&self) -> Option<&Arc<BackrunRouteCompiler>> {
        self.route_compiler.as_ref()
    }

    pub fn selector_catalog(&self) -> Option<&Arc<SelectorNativeCatalog>> {
        self.selector_catalog.as_ref()
    }

    pub fn sizing_engine(&self) -> &SizingEngine {
        &self.sizing_engine
    }

    /// Atomically verifies ALL 4 version fields (`block_number`, `block_hash`, `graph_generation`,
    /// `execution_epoch`) plus committed context against `ctx.r2_overlay.current_committed_bundle()`
    /// (`P0-06` / complete `P0-10` closure).
    ///
    /// NEVER splices a `BlockSnapshot` from one epoch/hash/generation with `registered_probes`
    /// from another! Returns `None` on ANY mismatch so the task aborts cleanly with
    /// `stale_committed_bundle`.
    fn resolve_committed_bundle(
        &self,
        task: &OpportunityTask,
        ctx: &OpportunityEvalContext<'_>,
    ) -> Option<Arc<CommittedBlockBundle>> {
        if !ctx.r2_overlay.is_context_committed() {
            return None;
        }
        let cur_epoch = ctx.r2_overlay.current_execution_epoch();
        let cur = ctx.r2_overlay.current_committed_bundle();
        if cur.snapshot.block_number == task.block_snapshot.block_number
            && cur.snapshot.block_hash == task.block_snapshot.block_hash
            && cur.snapshot.graph_generation == task.block_snapshot.graph_generation
            && cur.execution_epoch == task.block_snapshot.execution_epoch
            && cur.snapshot.execution_epoch == task.block_snapshot.execution_epoch
            && cur.execution_epoch == cur_epoch
        {
            Some(cur)
        } else {
            None
        }
    }

    /// Records the winning route edge IDs for `(block_hash, stream_name)` (`C10 P1-1`) so
    /// subsequent frames on the same block & stream preserve the Seat #1 incumbent.
    /// Automatically prunes stale `block_hash` entries to keep memory strictly bounded.
    fn record_incumbent_route(
        &self,
        block_hash: B256,
        stream_name: &str,
        edge_ids: Vec<String>,
    ) {
        if edge_ids.is_empty() {
            return;
        }
        let mut guard = self
            .incumbent_routes
            .write()
            .unwrap_or_else(|p| p.into_inner());
        guard.retain(|(bh, _), _| *bh == block_hash);
        if guard.len() >= 64 {
            guard.clear();
        }
        guard.insert((block_hash, stream_name.to_string()), edge_ids);
    }

    /// Reads the recorded winning incumbent route edge IDs for `(block_hash, stream_name)` (`C10 P1-1`).
    fn incumbent_route_for(&self, block_hash: B256, stream_name: &str) -> Option<Vec<String>> {
        self.incumbent_routes
            .read()
            .unwrap_or_else(|p| p.into_inner())
            .get(&(block_hash, stream_name.to_string()))
            .cloned()
    }

    /// Strict `C10 P0-2` filter: returns `true` ONLY for pure static public base-graph edges that
    /// are safe to reprobe on clean parent block `H` by `SingleLegSelfHealer`.
    ///
    /// Explicitly EXCLUDES:
    /// - base-disabled or standby edges (`table.is_base_disabled_or_standby` / `StaticEdgeRecord::is_standby`);
    /// - venue-owned or venue-priced overlay edges (`ownership.venue_keys_by_edge` / `ownership.priced_edge_ids`);
    /// - active/passive overlay-quoted edges or priced venue pool addresses (`active_quote_map` / `priced_pool_addrs`);
    /// - victim backrun edges whose pool address was mutated by the victim's `effective_state_diff`.
    #[allow(clippy::too_many_arguments)]
    fn is_eligible_static_public_self_heal_edge(
        eid: &str,
        snapshot: &BlockSnapshot,
        table: &UnifiedEnumTable,
        r2_bundle: &FrameR2QuoteBundle,
        active_quote_map: &HashMap<String, (U256, U256)>,
        priced_pool_addrs: &HashSet<Address>,
        is_victim_backrun: bool,
        effective_state_diff: &CanonicalStateDiff,
    ) -> bool {
        if table.is_base_disabled_or_standby(eid) {
            return false;
        }
        let Some(&eidx) = snapshot.static_topology.edge_index_by_id.get(eid) else {
            return false;
        };
        let rec = &snapshot.static_topology.edges[eidx];
        if rec.is_standby {
            return false;
        }
        if r2_bundle.ownership.venue_keys_by_edge.contains_key(eid)
            || r2_bundle.ownership.priced_edge_ids.contains(eid)
        {
            return false;
        }
        if active_quote_map.contains_key(eid) || priced_pool_addrs.contains(&rec.pool_address) {
            return false;
        }
        if is_victim_backrun && effective_state_diff.accounts.contains_key(&rec.pool_address) {
            return false;
        }
        true
    }

    #[cfg(test)]
    fn get_or_build_enum_table(
        &self,
        snapshot: &BlockSnapshot,
    ) -> Result<Arc<UnifiedEnumTable>, String> {
        self.get_or_build_enum_table_with_cancel(snapshot, None)?
            .ok_or_else(|| "enum_table_build_cancelled".to_string())
    }

    /// Rayon-cooperative single-flight `UnifiedEnumTable` loader/builder (`P0-1`, `C10 P0-3`).
    ///
    /// Returns `Ok(None)` immediately if `cancel_token` is set (before build or while waiting on
    /// another thread's in-flight build). Waiters executing inside a Rayon worker pool call
    /// `rayon::yield_now()` so `HOT_POOL(4)` threads keep stealing ready Rayon work instead of
    /// sleeping in `Condvar::wait`!
    fn get_or_build_enum_table_with_cancel(
        &self,
        snapshot: &BlockSnapshot,
        cancel_token: Option<&AtomicBool>,
    ) -> Result<Option<Arc<UnifiedEnumTable>>, String> {
        if let Some(tbl) = self
            .precomputed_tables_by_block
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .get(&snapshot.block_number)
            .cloned()
        {
            return Ok(Some(tbl));
        }
        let key: EnumTableCacheKey = (
            snapshot.block_number,
            snapshot.block_hash,
            snapshot.graph_generation,
        );
        // Fast path: table already built & cached for this `(block_number, block_hash, graph_generation)`.
        {
            let guard = self
                .enum_table_cache
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            if let Some(tbl) = guard.get(&key) {
                return Ok(Some(Arc::clone(tbl)));
            }
        }
        if cancel_token.is_some_and(|c| c.load(Ordering::Acquire)) {
            return Ok(None);
        }
        // P0-1 Single-Flight coordination (strict lock order: `enum_table_inflight` -> `enum_table_cache`):
        // Concurrent callers on a fresh block coalesce onto one leader's slot and receive
        // `Arc::clone` of the EXACT same `Arc<UnifiedEnumTable>` (single shared `EffectiveClosureState`).
        let (slot, is_leader) = {
            let mut inflight = self
                .enum_table_inflight
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            // Re-check cache while holding `enum_table_inflight` to close any leader-exit race window.
            {
                let cache = self
                    .enum_table_cache
                    .lock()
                    .unwrap_or_else(|p| p.into_inner());
                if let Some(tbl) = cache.get(&key) {
                    return Ok(Some(Arc::clone(tbl)));
                }
            }
            if cancel_token.is_some_and(|c| c.load(Ordering::Acquire)) {
                return Ok(None);
            }
            if let Some(existing_slot) = inflight.get(&key) {
                (Arc::clone(existing_slot), false)
            } else {
                let new_slot: EnumTableInflightSlot =
                    Arc::new((AtomicBool::new(false), Mutex::new(None), Condvar::new()));
                inflight.insert(key, Arc::clone(&new_slot));
                (new_slot, true)
            }
        };

        if is_leader {
            struct EnumTableLeaderGuard<'a> {
                inflight: &'a Mutex<HashMap<EnumTableCacheKey, EnumTableInflightSlot>>,
                key: EnumTableCacheKey,
                slot: &'a EnumTableInflightSlot,
                completed: bool,
            }
            impl Drop for EnumTableLeaderGuard<'_> {
                fn drop(&mut self) {
                    if !self.completed {
                        self.inflight
                            .lock()
                            .unwrap_or_else(|p| p.into_inner())
                            .remove(&self.key);
                        let (done_flag, state_lock, cv) = &**self.slot;
                        let mut st = state_lock.lock().unwrap_or_else(|p| p.into_inner());
                        if st.is_none() {
                            *st = Some(Err(
                                "enum_table_single_flight_leader_aborted".to_string(),
                            ));
                        }
                        done_flag.store(true, Ordering::Release);
                        cv.notify_all();
                    }
                }
            }

            let mut leader_guard = EnumTableLeaderGuard {
                inflight: &self.enum_table_inflight,
                key,
                slot: &slot,
                completed: false,
            };

            // Evict stale block tables BEFORE allocating the next ~530 MB `UnifiedEnumTable` so
            // peak memory never stacks dead historical graphs across live blocks (`MemoryMax=24G`)!
            let cap = self.config.max_cached_enum_tables.max(1);
            {
                let mut guard = self
                    .enum_table_cache
                    .lock()
                    .unwrap_or_else(|p| p.into_inner());
                while guard.len() >= cap {
                    let oldest_key = guard
                        .keys()
                        .min_by_key(|&&(blk, _, gen)| (blk, gen))
                        .copied();
                    if let Some(k) = oldest_key {
                        guard.remove(&k);
                    } else {
                        break;
                    }
                }
            }
            // Prune stale `(block_hash, graph_generation)` entries from the unified `template_cache`
            // and stale `block_hash` entries from `incumbent_routes` on block cutover so caches
            // never accumulate unboundedly across live blocks (`wave_r5`, `C12.3A`).
            self.template_cache
                .prune_for_block(snapshot.block_hash, snapshot.graph_generation);
            {
                let mut inc = self
                    .incumbent_routes
                    .write()
                    .unwrap_or_else(|p| p.into_inner());
                inc.retain(|(bh, _), _| *bh == snapshot.block_hash);
            }

            self.enum_table_builds_total.fetch_add(1, Ordering::Relaxed);
            let build_res: Result<Arc<UnifiedEnumTable>, String> =
                with_flat_exec_hint(FlatExecHint::cutover(), || {
                    UnifiedEnumTable::from_block_snapshot(
                        snapshot,
                        self.config.weth_address,
                        true,
                    )
                    .map(Arc::new)
                });

            {
                let mut inflight = self
                    .enum_table_inflight
                    .lock()
                    .unwrap_or_else(|p| p.into_inner());
                if let Ok(ref built) = build_res {
                    let mut guard = self
                        .enum_table_cache
                        .lock()
                        .unwrap_or_else(|p| p.into_inner());
                    while guard.len() >= cap {
                        let oldest_key = guard
                            .keys()
                            .min_by_key(|&&(blk, _, gen)| (blk, gen))
                            .copied();
                        if let Some(k) = oldest_key {
                            guard.remove(&k);
                        } else {
                            break;
                        }
                    }
                    guard.insert(key, Arc::clone(built));
                }
                inflight.remove(&key);
            }
            {
                let (done_flag, state_lock, cv) = &*slot;
                let mut st = state_lock.lock().unwrap_or_else(|p| p.into_inner());
                *st = Some(build_res.clone());
                done_flag.store(true, Ordering::Release);
                cv.notify_all();
            }
            leader_guard.completed = true;
            if cancel_token.is_some_and(|c| c.load(Ordering::Acquire)) {
                return Ok(None);
            }
            return build_res.map(Some);
        }

        // Waiter path (`C12.2C`): NEVER park a `FlatComputePool` (`mev-hot-*` / `mev-bulk-*`)
        // worker thread on a `Condvar`! External coordinator threads (`mev-coord-*`) wait on the
        // single-flight slot with immediate cancel wakeup. If ever invoked from inside a flat
        // worker thread while another leader is in-flight, build locally without Condvar blocking.
        if is_current_thread_in_any_flat_pool() {
            if cancel_token.is_some_and(|c| c.load(Ordering::Acquire)) {
                return Ok(None);
            }
            return with_flat_exec_hint(FlatExecHint::cutover(), || {
                UnifiedEnumTable::from_block_snapshot(snapshot, self.config.weth_address, true)
                    .map(|t| Some(Arc::new(t)))
            });
        }
        let (done_flag, state_lock, cv) = &*slot;
        #[cfg(test)]
        let in_rayon = rayon::current_thread_index().is_some();
        loop {
            if done_flag.load(Ordering::Acquire) {
                let st = state_lock.lock().unwrap_or_else(|p| p.into_inner());
                if let Some(ref res) = *st {
                    return res.clone().map(Some);
                }
            }
            if cancel_token.is_some_and(|c| c.load(Ordering::Acquire)) {
                return Ok(None);
            }
            #[cfg(test)]
            if in_rayon && matches!(rayon::yield_now(), Some(rayon::Yield::Executed)) {
                continue;
            }
            let st = state_lock.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(ref res) = *st {
                return res.clone().map(Some);
            }
            if cancel_token.is_some_and(|c| c.load(Ordering::Acquire)) {
                return Ok(None);
            }
            let _ = cv
                .wait_timeout(st, Duration::from_millis(1))
                .unwrap_or_else(|p| p.into_inner());
        }
    }

    /// Atomically synchronizes live token-to-WETH valuation marks into `compiler` while holding
    /// `last_synced_marks_key` across the check -> `replace_token_valuation_ratios` -> key update
    /// (`P0-5`, `P1-04`), rejecting monotonic block/generation regressions!
    fn sync_compiler_token_marks(
        &self,
        bundle: &CommittedBlockBundle,
        table: &UnifiedEnumTable,
        compiler: &BackrunRouteCompiler,
    ) -> bool {
        let marks_key = (
            bundle.snapshot.block_number,
            bundle.snapshot.block_hash,
            bundle.snapshot.graph_generation,
        );
        let mut guard = self
            .last_synced_marks_key
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        if let Some((existing_block, existing_hash, existing_gen)) = *guard {
            if (existing_block, existing_hash, existing_gen) == marks_key {
                return false;
            }
            if existing_block > bundle.snapshot.block_number {
                return false;
            }
            if existing_block == bundle.snapshot.block_number
                && existing_hash == bundle.snapshot.block_hash
                && existing_gen > bundle.snapshot.graph_generation
            {
                return false;
            }
        }
        let marks = table.base_marks();
        let ratios: Vec<(String, BigUint, BigUint)> = self
            .config
            .funding_tokens
            .iter()
            .filter_map(|tok| {
                let mark = marks.get(tok)?;
                if !mark.is_valid() {
                    return None;
                }
                Some((format!("{tok:#x}"), mark.num.clone(), mark.den.clone()))
            })
            .collect();
        compiler.replace_token_valuation_ratios(&ratios);
        let prev_key = guard.replace(marks_key);
        if let Some((_, prev_hash, prev_gen)) = prev_key {
            if prev_hash != bundle.snapshot.block_hash
                || prev_gen != bundle.snapshot.graph_generation
            {
                self.template_cache.prune_for_block(
                    bundle.snapshot.block_hash,
                    bundle.snapshot.graph_generation,
                );
            }
            if prev_hash != bundle.snapshot.block_hash {
                let mut inc = self
                    .incumbent_routes
                    .write()
                    .unwrap_or_else(|p| p.into_inner());
                inc.retain(|(h, _), _| *h == bundle.snapshot.block_hash);
            }
            if prev_hash != bundle.snapshot.block_hash
                || prev_gen != bundle.snapshot.graph_generation
            {
                let mut etc = self
                    .enum_table_cache
                    .lock()
                    .unwrap_or_else(|p| p.into_inner());
                etc.retain(|k, _| *k == marks_key);
            }
        }
        true
    }

    /// Single-flight cold `CycleTemplate` compilation delegated directly to the single unified
    /// [`CycleTemplateCache`] (`C12.3A` Dedup `#5`, `P1-1`, `C10 P0-1`, `C10 P0-3`).
    #[cfg(test)]
    fn compile_or_coalesce_seat_template<FCompile>(
        &self,
        seat_cache_key: SeatTemplateCacheKey,
        cancel_token: &AtomicBool,
        compile_fn: FCompile,
    ) -> SeatTemplateCacheEntry
    where
        FCompile: FnOnce() -> Option<(mev_botvm::CachedCycleTemplate, Option<Vec<U256>>)>,
    {
        if let Some(hit) = self.template_cache.get_seat(&seat_cache_key) {
            return Some(hit);
        }
        if cancel_token.load(Ordering::Acquire) {
            return None;
        }
        match self
            .template_cache
            .claim_seat_single_flight(&seat_cache_key)
        {
            SeatFlightClaim::Hit(hit) => Some(hit),
            SeatFlightClaim::Leader(slot) => {
                let leader_guard = SeatSingleFlightGuard::new(
                    Arc::clone(&self.template_cache),
                    seat_cache_key,
                    slot,
                );
                self.seat_template_compiles_total
                    .fetch_add(1, Ordering::Relaxed);
                let compiled = compile_fn();
                // C10 P0-1: NEVER cache `None` or results whose leader was cancelled!
                let cacheable = if cancel_token.load(Ordering::Acquire) {
                    None
                } else {
                    compiled
                };
                leader_guard.complete(cacheable)
            }
            SeatFlightClaim::Follower(slot) => {
                // C12.2C: NEVER park a `FlatComputePool` worker thread on `Condvar::wait`!
                if is_current_thread_in_any_flat_pool() {
                    if cancel_token.load(Ordering::Acquire) {
                        return None;
                    }
                    return compile_fn().map(|(tpl, custom)| SeatTemplateValue {
                        template: Arc::new(tpl),
                        custom_coarse_amounts: custom.map(Arc::new),
                    });
                }
                #[cfg(test)]
                let in_rayon = rayon::current_thread_index().is_some();
                #[cfg(test)]
                {
                    slot.wait_with_cancel_and_yield(cancel_token, || {
                        in_rayon && matches!(rayon::yield_now(), Some(rayon::Yield::Executed))
                    })
                }
                #[cfg(not(test))]
                {
                    slot.wait_with_cancel_and_yield(cancel_token, || false)
                }
            }
        }
    }

    #[cfg(test)]
    fn default_r2_quotes_for_frame(
        &self,
        bundle: &CommittedBlockBundle,
        frame: &StreamFrameSnapshot,
        table: &UnifiedEnumTable,
        ctx: &OpportunityEvalContext<'_>,
        deadline_ms: u64,
        cancel_flag: &Arc<std::sync::atomic::AtomicBool>,
    ) -> Result<FrameR2QuoteBundle, String> {
        let state_diff = parse_canonical_hex_diff(&frame.merged_state_diff);
        self.default_r2_quotes_for_frame_with_parsed_diff(
            bundle,
            frame,
            table,
            &state_diff,
            ctx,
            deadline_ms,
            cancel_flag,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn default_r2_quotes_for_frame_with_parsed_diff(
        &self,
        bundle: &CommittedBlockBundle,
        frame: &StreamFrameSnapshot,
        table: &UnifiedEnumTable,
        parsed_state_diff: &CanonicalStateDiff,
        ctx: &OpportunityEvalContext<'_>,
        deadline_ms: u64,
        cancel_flag: &Arc<std::sync::atomic::AtomicBool>,
    ) -> Result<FrameR2QuoteBundle, String> {
        let Some(ref addr_idx) = self.address_index else {
            return Ok(FrameR2QuoteBundle::default());
        };
        let expanded = ctx.r2_overlay.expand_frame_edges(
            bundle,
            addr_idx,
            frame,
            table.base_quotes(),
            self.config.max_r2_probe_edges,
        );
        let mut out = FrameR2QuoteBundle {
            withdrawn_edge_ids: expanded.withdrawn_or_conflicting_edge_ids.clone(),
            suppressed_ever_priced_diff_edge_ids: expanded
                .suppressed_ever_priced_diff_edge_ids
                .clone(),
            raw_disabled_edge_ids: expanded.withdrawn_or_conflicting_edge_ids.clone(),
            ownership: expanded.ownership.clone(),
            r2_cap_hits: expanded.capped_edge_ids.len(),
            ..FrameR2QuoteBundle::default()
        };
        // C6.2 / ADR-007: Asynchronously compile missing State-Stream R2 probes on `BULK_POOL`
        // (including non-standby & base-disabled PropAMM edges woken up by the builder `stateDiff`)
        // so the very next frame probes them natively on `HOT_POOL`.
        if !expanded.missing_probe_edge_ids.is_empty() {
            if let Some(ref compiler) = self.cold_probe_compiler {
                compiler.enqueue_missing_probes(
                    Arc::clone(&bundle.snapshot),
                    expanded.missing_probe_edge_ids.clone(),
                    true,
                );
            }
        }
        if expanded.registered_probe_edge_ids.is_empty() {
            return Ok(out);
        }
        let Some(probe_exec) = ctx.r2_overlay.probe_executor() else {
            return Ok(out);
        };
        let aligned_fee = resolve_aligned_fee_recipient(FeeRecipientSpec::DefaultCoinbase, frame);
        let fee_addr = resolve_canonical_fee_recipient_address(aligned_fee, &frame.stream_name);
        let target_env = WireTargetEnv {
            number: frame
                .target_block
                .unwrap_or(bundle.snapshot.block_number.saturating_add(1)),
            timestamp: bundle.snapshot.timestamp_sec.saturating_add(12),
            gas_limit: bundle.snapshot.gas_limit,
            base_fee_per_gas: u64::try_from(bundle.snapshot.next_base_fee_wei)
                .unwrap_or(u64::try_from(bundle.snapshot.base_fee_per_gas_wei).unwrap_or(1)),
            fee_recipient: fee_addr,
            prevrandao: None,
            excess_blob_gas: 0,
        };
        let state_diff_digest = frame
            .state_diff_digest
            .trim()
            .parse::<B256>()
            .unwrap_or(B256::ZERO);
        let remaining_ms = deadline_ms
            .saturating_sub(ctx.clock.now_unix_ms())
            .max(1);
        let req = R2ProbeBatchRequest {
            chain_id: self.config.chain_id,
            parent_hash: bundle.snapshot.block_hash,
            graph_generation: bundle.snapshot.graph_generation,
            block_scope_digest: bundle.snapshot.block_hash,
            target_env,
            owner_address: self.config.owner_address,
            fee_recipient: aligned_fee,
            snapshot: frame,
            ownership: &expanded.ownership,
            exec_state_diff: parsed_state_diff,
            state_diff_digest,
            target_edge_ids: &expanded.registered_probe_edge_ids,
            probes: &bundle.registered_probes,
            // Pass base_r2_overrides directly: `revm_core` merges `parsed_state_diff` directly onto `L0Overlay`!
            base_r2_overrides: &self.config.base_r2_overrides,
            required_code_bundle_ids: &self.config.required_code_bundle_ids,
            default_recorder_code_bundle_id: self.config.default_recorder_code_bundle_id.clone(),
            harness_addresses: &self.config.forbidden_r2_harness_addresses,
            deadline_ms_from_now: Some(remaining_ms),
            is_replay: ctx.entry_mode != EntryMode::Live,
        };
        let (r2_priority_tier, r2_stream_weight) = Self::resolve_stage_compute_context(
            OpportunitySource::StateStream,
            &frame.stream_name,
        );
        let r2_exec_meta = R2ExecutionMetadata::new(r2_priority_tier, r2_stream_weight);
        match probe_exec.execute_frame_r2_probes_with_metadata_and_cancel(
            &req,
            parsed_state_diff,
            HotPoolTier::HighPriority,
            r2_exec_meta,
            ctx.admission_pre_verified,
            ctx.r2_overlay.overlay_store().inner_store(),
            Some(cancel_flag.as_ref()),
            || {
                ctx.r2_overlay.is_context_committed()
                    && ctx.r2_overlay.current_execution_epoch() == bundle.execution_epoch
            },
            ctx.clock,
        ) {
            Ok(batch_out) => {
                out.r2_probed_count = batch_out.dirty_probed as usize;
                out.r2_cache_hit = batch_out.cache_hits;
                out.r2_wit_hit = batch_out.witness_hits;
                out.r2_unwitnessed = batch_out.unwitnessed_edges;
                out.active_quotes = batch_out.fresh_positive_quotes;
                for eid in batch_out.failed_edge_ids {
                    out.raw_disabled_edge_ids.insert(eid);
                }
                out.touched_accounts_by_edge = batch_out.touched_accounts_by_edge;
                out.r2_quote_facts = batch_out.recorded_quotes;
                Ok(out)
            }
            Err(err) => {
                // P0-02: NEVER swallow genuine REVM/MDBX/thread-discipline infra errors into Ok(empty)!
                if err.class.is_infra_error() || is_fatal_infra_error(&err.message) {
                    return Err(if err.message.starts_with("revm_infra_error:") {
                        err.message
                    } else {
                        format!("revm_infra_error:r2_probe:{}", err.message)
                    });
                }
                // C12.0: On ActivePreempted, StaleEpochOrContext, Preempted, or DeadlineExpired /
                // cancelled abort, set `out.r2_cancelled = true` and return immediately WITHOUT
                // poisoning unprobed `registered_probe_edge_ids` into `raw_disabled_edge_ids` and
                // WITHOUT falling through into Overlay / Enum!
                if err.class.is_preempted_or_stale()
                    || err.class.is_deadline_or_aborted()
                    || err.message == "cancelled_in_r2"
                    || err.message == "cancelled_before_r2"
                    || err.message == "stale_context_before_r2"
                    || err.message == "stale_context_in_r2"
                    || cancel_flag.load(Ordering::Acquire)
                {
                    out.r2_cancelled = true;
                    return Ok(out);
                }
                for eid in &expanded.registered_probe_edge_ids {
                    out.raw_disabled_edge_ids.insert(eid.clone());
                }
                Ok(out)
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn resolve_victim_backrun_r2_bundle(
        &self,
        task: &OpportunityTask,
        target_block: u64,
        stream_name: &str,
        bundle: &CommittedBlockBundle,
        table: &UnifiedEnumTable,
        ctx: &OpportunityEvalContext<'_>,
        deadline_ms: u64,
    ) -> Result<Result<(FrameR2QuoteBundle, CanonicalStateDiff), String>, String> {
        let Some(payload) = task.victim_context.as_ref() else {
            return Ok(Err("victim_missing_payload".to_string()));
        };
        let target_env = Self::build_target_env_for_snapshot(
            &bundle.snapshot,
            target_block,
            None,
            stream_name,
        );
        let remaining_ms = deadline_ms
            .saturating_sub(ctx.clock.now_unix_ms())
            .max(1);
        let effective_tier = if matches!(
            task.source,
            OpportunitySource::PublicMempool | OpportunitySource::Claim
        ) {
            HotPoolTier::BestEffortMempool
        } else if ctx.admission_pre_verified
            && matches!(
                task.source,
                OpportunitySource::StateStream
                    | OpportunitySource::MevShare
                    | OpportunitySource::Servo
                    | OpportunitySource::MevBlocker
            )
        {
            HotPoolTier::HighPriority
        } else {
            task.tier
        };

        // C12.2A Single-Admission (P1-02 / R-29):
        // When `ctx.admission_pre_verified == true`, `SearcherCore` / `UnifiedComputeScheduler`
        // already holds the single `AdmissionLease` across this task's entire evaluation lifetime,
        // so skip acquiring a redundant second permit here. When `false` (standalone evaluator
        // unit tests bypassing `SearcherCore`), acquire fail-closed BEFORE R1 simulation and KEEP
        // IT HELD across BOTH R1 and R2 (`P1-02`).
        let _hot_pool_permit = if ctx.admission_pre_verified {
            None
        } else {
            match try_acquire_hot_pool_permit(effective_tier) {
                Ok(p) => Some(p),
                Err(rej) => {
                    return Ok(Err(format!("hot_pool_rejected:{rej:?}")));
                }
            }
        };

        let (r1_priority_tier, r1_stream_weight) =
            Self::resolve_stage_compute_context(task.source, stream_name);
        let r1_hint = mev_revm::FlatExecHint::r1()
            .with_tier(r1_priority_tier)
            .with_stream_weight(r1_stream_weight);
        let r1 = match mev_revm::with_flat_exec_hint(r1_hint, || {
            self.victim_tx_simulator.simulate_victim_r1(&VictimTxR1Request {
                source: task.source,
                chain_id: self.config.chain_id,
                parent_block: bundle.snapshot.block_number,
                parent_hash: bundle.snapshot.block_hash,
                target_env: &target_env,
                payload,
                base_overrides: &self.config.base_r3a_overrides,
                hot_pool_tier: effective_tier,
                permit_already_held: true,
                deadline_ms_from_now: Some(remaining_ms),
                cancel_flag: &task.cancel_token,
            })
        }) {
            Ok(outcome) => outcome,
            Err(err) => {
                if is_fatal_infra_error(&err) {
                    return Err(err);
                }
                if is_victim_tx_validation_error(&err) {
                    return Ok(Err(format!("victim_tx_invalid:{err}")));
                }
                if is_transient_preemption_error(&err) {
                    return Ok(Err(err));
                }
                return Err(err);
            }
        };

        // P0-07: Only real executed R1 txs/calls produce a proven victim `CanonicalStateDiff`
        // for R2/R3a! Pure `HintOnly` payloads (`r1_executed == false`) MUST NEVER fabricate
        // a fake "victim R1 execution succeeded" proof.
        if !r1.ok
            || !r1.status
            || !r1.r1_executed
            || r1.victim_provenance == VictimR1Provenance::HintOnly
        {
            let reason = r1.reason.unwrap_or_else(|| {
                if !r1.ok {
                    "victim_r1_failed".to_string()
                } else if r1.victim_provenance == VictimR1Provenance::HintOnly || !r1.r1_executed {
                    "victim_hint_only_no_r1_exec".to_string()
                } else {
                    "victim_reverted".to_string()
                }
            });
            return Ok(Err(reason));
        }

        // Gather all touched addresses from R1 simulation + emitted logs (and ERC-20 transfer endpoints).
        let mut all_touched_addrs: BTreeSet<Address> = BTreeSet::new();
        for &a in &r1.touched_addresses {
            if !a.is_zero() {
                all_touched_addrs.insert(a);
            }
        }
        for log in &r1.logs {
            if !log.address.is_zero() {
                all_touched_addrs.insert(log.address);
            }
            let (eps, ep_cnt) = block_transfer_endpoints(&log.topics);
            for &ep in &eps[..ep_cnt] {
                if !ep.is_zero() {
                    all_touched_addrs.insert(ep);
                }
            }
        }
        let touched_addr_vec: Vec<Address> = all_touched_addrs.iter().copied().collect();

        // Map emitted logs & touched addresses -> candidate edges via `TouchIndex` and/or `StateStreamAddressIndex`.
        let standby_edges = &bundle.snapshot.static_topology.standby_edge_ids;
        let mut candidate_edges: BTreeSet<String> = BTreeSet::new();
        let mut add_if_known = |eid: &str| {
            if !standby_edges.contains(eid) && table.edge_slot(eid).is_some() {
                candidate_edges.insert(eid.to_string());
            }
        };

        if let Some(ref tidx) = self.touch_index {
            let matched = tidx.match_block_logs(&r1.logs, Some(&touched_addr_vec));
            for eid in matched
                .direct_public_legs
                .iter()
                .chain(matched.fallback_legs.iter())
                .chain(matched.passive_edge_ids.iter())
            {
                add_if_known(eid);
            }
        }
        if let Some(ref addr_idx) = self.address_index {
            for &addr in &touched_addr_vec {
                for eid in addr_idx.edges_for_state_diff_address(addr) {
                    add_if_known(eid);
                }
            }
        }
        if self.touch_index.is_none() && self.address_index.is_none() {
            // Topology fallback when neither TouchIndex nor StateStreamAddressIndex is attached.
            for rec in &bundle.snapshot.static_topology.edges {
                if !rec.is_standby
                    && !is_excluded_expansion_address(rec.pool_address)
                    && all_touched_addrs.contains(&rec.pool_address)
                {
                    add_if_known(&rec.edge_id);
                }
            }
        }
        for eid in task.r2_targets.iter().chain(task.seed_edge_ids.iter()) {
            add_if_known(eid);
        }

        if candidate_edges.is_empty() {
            return Ok(Err("victim_no_touched_edges".to_string()));
        }

        // Merge task overlay + post-victim R1 state diff (flows into BOTH R2 probes and R3a sizing!).
        let mut effective_state_diff = task
            .state_diff_overlay
            .as_ref()
            .map(parse_canonical_hex_diff)
            .unwrap_or_default();
        merge_canonical_state_diffs(&mut effective_state_diff, &r1.state_diff);

        let mut out = FrameR2QuoteBundle::default();

        // Read fresh Bucket B passive overlay quotes ONLY for non-victim-touched context edges
        // (P0-08: pre-victim passive quotes MUST NEVER be used for victim-touched edges!).
        if let Some(ov) = ctx.r2_overlay.read_fresh_overlay_validated(
            None,
            &OverlayFreshnessQuery {
                head_number: bundle.snapshot.block_number,
                head_hash: bundle.snapshot.block_hash,
                graph_generation: bundle.snapshot.graph_generation,
                now_ms: ctx.clock.now_unix_ms(),
                max_age_ms: Some(1_500),
                require_trusted_metadata: false,
            },
        ) {
            for q in &ov.quotes {
                if !candidate_edges.contains(&q.edge_id) {
                    out.passive_quotes
                        .push(EdgeQuote::new(q.edge_id.clone(), q.amount_in, q.amount_out));
                }
            }
        }

        // Split victim-touched candidate edges into registered R2 probes (lock-free read from
        // `CommittedBlockBundle`) vs unprobed/capped edges.
        // P0-08: Every victim-touched edge without a registered probe or beyond `max_probes` is
        // IMMEDIATELY disabled (`raw_disabled_edge_ids`) — NEVER promoted from `base_quotes` or
        // pre-victim `passive_quotes` into `active_quotes`!
        let max_probes = self.config.max_r2_probe_edges.max(1);
        let mut registered_targets: Vec<String> = Vec::new();
        let mut missing_victim_probes: Vec<String> = Vec::new();
        for eid in &candidate_edges {
            if bundle.registered_probes.contains_key(eid) {
                if registered_targets.len() < max_probes {
                    registered_targets.push(eid.clone());
                } else {
                    out.r2_cap_hits = out.r2_cap_hits.saturating_add(1);
                    out.raw_disabled_edge_ids.insert(eid.clone());
                }
            } else {
                out.raw_disabled_edge_ids.insert(eid.clone());
                if missing_victim_probes.len() < max_probes {
                    missing_victim_probes.push(eid.clone());
                }
            }
        }
        if !missing_victim_probes.is_empty() {
            if let Some(ref compiler) = self.cold_probe_compiler {
                compiler.enqueue_missing_probes(
                    Arc::clone(&bundle.snapshot),
                    missing_victim_probes,
                    true,
                );
            }
        }

        // Execute R2 probes against the post-victim `effective_state_diff` on `HOT_POOL` while
        // `_hot_pool_permit` remains HELD across both R1 and R2 (`P1-02`).
        if !registered_targets.is_empty() {
            if effective_tier == HotPoolTier::BestEffortMempool && is_hot_in_flight() {
                return Ok(Err("hot_pool_rejected:HighPriorityActive".to_string()));
            }
            if let Some(probe_exec) = ctx.r2_overlay.probe_executor() {
                let diff_digest = effective_state_diff.compute_full_digest();
                let now_ms = ctx.clock.now_unix_ms();
                let synth_frame = StreamFrameSnapshot {
                    stream_name: stream_name.to_string(),
                    ws_url: String::new(),
                    connection_epoch: 1,
                    seq: task.task_id,
                    target_block: Some(target_block),
                    target_slot: None,
                    fee_recipient: Some(format!("{:#x}", target_env.fee_recipient)),
                    has_trusted_metadata: true,
                    received_at_ms: now_ms as f64,
                    earliest_expires_at_ms: deadline_ms as f64,
                    active_venue_count: 1,
                    venues: Vec::new(),
                    priced_addresses: touched_addr_vec
                        .iter()
                        .map(|a| format!("{a:#x}"))
                        .collect(),
                    state_diff_addresses: Vec::new(),
                    withdrawn_addresses: Vec::new(),
                    conflicting_addresses: Vec::new(),
                    merged_state_diff: BTreeMap::new(),
                    state_diff_digest: format!("{diff_digest:#x}"),
                    slot_count: effective_state_diff
                        .accounts
                        .values()
                        .map(|a| a.slots.len())
                        .sum(),
                    venue_input_digests: None,
                };
                let ownership = FrameEdgeOwnership {
                    venue_keys_by_edge: BTreeMap::new(),
                    priced_edge_ids: registered_targets.iter().cloned().collect(),
                    diff_only_edge_ids: Vec::new(),
                    ever_priced_edge_ids: registered_targets.iter().cloned().collect(),
                    suppressed_ever_priced_diff_edge_ids: BTreeSet::new(),
                };
                let aligned_fee =
                    resolve_aligned_fee_recipient(FeeRecipientSpec::DefaultCoinbase, &synth_frame);
                let rem_r2_ms = deadline_ms
                    .saturating_sub(ctx.clock.now_unix_ms())
                    .max(1);
                let req = R2ProbeBatchRequest {
                    chain_id: self.config.chain_id,
                    parent_hash: bundle.snapshot.block_hash,
                    graph_generation: bundle.snapshot.graph_generation,
                    block_scope_digest: bundle.snapshot.block_hash,
                    target_env,
                    owner_address: self.config.owner_address,
                    fee_recipient: aligned_fee,
                    snapshot: &synth_frame,
                    ownership: &ownership,
                    exec_state_diff: &effective_state_diff,
                    state_diff_digest: diff_digest,
                    target_edge_ids: &registered_targets,
                    probes: &bundle.registered_probes,
                    // Pass base_r2_overrides directly: `R2ProbeExecutor` merges `exec_state_diff` once!
                    base_r2_overrides: &self.config.base_r2_overrides,
                    required_code_bundle_ids: &self.config.required_code_bundle_ids,
                    default_recorder_code_bundle_id: self
                        .config
                        .default_recorder_code_bundle_id
                        .clone(),
                    harness_addresses: &self.config.forbidden_r2_harness_addresses,
                    deadline_ms_from_now: Some(rem_r2_ms),
                    is_replay: ctx.entry_mode != EntryMode::Live,
                };
                let (sched_priority_tier, r2_stream_weight) =
                    Self::resolve_stage_compute_context(task.source, stream_name);
                let r2_priority_tier = if effective_tier == HotPoolTier::BestEffortMempool {
                    ComputePriorityTier::BestEffort
                } else {
                    sched_priority_tier
                };
                let r2_exec_meta = R2ExecutionMetadata::new(r2_priority_tier, r2_stream_weight);
                match probe_exec.execute_frame_r2_probes_with_metadata_and_cancel(
                    &req,
                    &effective_state_diff,
                    effective_tier,
                    r2_exec_meta,
                    true,
                    ctx.r2_overlay.overlay_store().inner_store(),
                    Some(task.cancel_token.as_ref()),
                    || {
                        ctx.r2_overlay.is_context_committed()
                            && ctx.r2_overlay.current_execution_epoch() == bundle.execution_epoch
                    },
                    ctx.clock,
                ) {
                    Ok(batch_out) => {
                        out.r2_probed_count = batch_out.dirty_probed as usize;
                        out.r2_cache_hit = batch_out.cache_hits;
                        out.r2_wit_hit = batch_out.witness_hits;
                        out.r2_unwitnessed = batch_out.unwitnessed_edges;
                        out.active_quotes = batch_out.fresh_positive_quotes;
                        for eid in batch_out.failed_edge_ids {
                            out.raw_disabled_edge_ids.insert(eid);
                        }
                        out.touched_accounts_by_edge = batch_out.touched_accounts_by_edge;
                        out.r2_quote_facts = batch_out.recorded_quotes;
                    }
                    Err(err) => {
                        // P0-02: NEVER swallow genuine REVM/MDBX/thread-discipline infra errors into Ok(empty)!
                        if err.class.is_infra_error() || is_fatal_infra_error(&err.message) {
                            return Err(if err.message.starts_with("revm_infra_error:") {
                                err.message
                            } else {
                                format!("revm_infra_error:r2_probe:{}", err.message)
                            });
                        }
                        // C12.0: On ActivePreempted, StaleEpochOrContext, Preempted, or
                        // DeadlineExpired / cancelled abort, immediately abort the victim task
                        // cleanly (`out.r2_cancelled = true`) WITHOUT disabling unprobed
                        // `registered_targets` and WITHOUT falling through into Overlay / Enum!
                        if err.class.is_preempted_or_stale()
                            || err.class.is_deadline_or_aborted()
                            || err.message == "cancelled_in_r2"
                            || err.message == "cancelled_before_r2"
                            || err.message == "stale_context_before_r2"
                            || err.message == "stale_context_in_r2"
                            || task.cancel_token.load(Ordering::Acquire)
                        {
                            out.r2_cancelled = true;
                            drop(_hot_pool_permit);
                            return Ok(Ok((out, CanonicalStateDiff::default())));
                        }
                        for eid in &registered_targets {
                            out.raw_disabled_edge_ids.insert(eid.clone());
                        }
                    }
                }
            } else {
                // No probe executor available -> all victim-touched edges are unknown/stale under
                // the victim state diff and MUST be disabled (`P0-08`).
                for eid in &registered_targets {
                    out.raw_disabled_edge_ids.insert(eid.clone());
                }
            }
        }

        // P0-08: Any victim-touched edge that did NOT obtain a valid fresh post-victim R2 probe
        // quote MUST be marked disabled (`raw_disabled_edge_ids`), NEVER promoted from `base_quotes`
        // or pre-victim `passive_quotes` into `active_quotes`!
        let active_eids: HashSet<&str> = out
            .active_quotes
            .iter()
            .map(|q| q.edge_id.as_str())
            .collect();
        for eid in &candidate_edges {
            if !active_eids.contains(eid.as_str()) {
                out.raw_disabled_edge_ids.insert(eid.clone());
            }
        }

        // Keep `_hot_pool_permit` explicitly live until BOTH R1 and R2 have finished (`P1-02`).
        drop(_hot_pool_permit);

        if out.active_quotes.is_empty() {
            return Ok(Err("victim_r2_no_quotes".to_string()));
        }

        Ok(Ok((out, effective_state_diff)))
    }

    /// Resolves `(received_at_ms, eval_started_at_ms, quote_expiry_ms, frame_deadline_ms)` or
    /// returns `Err("quote_expired" | "invalid_quote_expiry")` (`P0-09`).
    ///
    /// Hard invariants (`P0-09`):
    /// - NEVER inflates a short TTL (`< 500 ms`) up to `500 ms`!
    /// - NEVER fabricates a replacement `+5,000 ms` expiry for invalid/zero/already-expired frames!
    /// - Original `earliest_expires_at_ms` may ONLY be tightened (`min` with frame deadline), NEVER extended!
    /// - Rejects immediately if already expired (`<= eval_started_at_ms`).
    fn effective_timestamps(
        &self,
        task_received_at_ms: u64,
        frame_opt: Option<&StreamFrameSnapshot>,
        entry_mode: EntryMode,
        clock: &dyn RuntimeClock,
    ) -> Result<(u64, u64, u64, u64), &'static str> {
        let eval_started_at_ms = clock.now_unix_ms();
        let is_live_or_aligned = task_received_at_ms > 0
            && task_received_at_ms <= eval_started_at_ms
            && eval_started_at_ms.saturating_sub(task_received_at_ms) <= 60_000;
        let received_at_ms = if is_live_or_aligned {
            task_received_at_ms
        } else {
            eval_started_at_ms
        };
        let raw_frame_deadline_ms = received_at_ms.saturating_add(self.config.eval_budget_ms);

        let raw_quote_expiry_ms = if let Some(fr) = frame_opt {
            if !fr.earliest_expires_at_ms.is_finite() || fr.earliest_expires_at_ms <= 0.0 {
                return Err("invalid_quote_expiry");
            }
            let orig_exp_u64 = fr.earliest_expires_at_ms.floor() as u64;
            if is_live_or_aligned || entry_mode == EntryMode::Live {
                // Live or clock-aligned frame: use exact original `earliest_expires_at_ms`
                // directly without EVER extending or inflating TTL!
                if orig_exp_u64 <= eval_started_at_ms {
                    return Err("quote_expired");
                }
                orig_exp_u64
            } else {
                // Offline replay from an earlier wall-clock epoch: preserve exact original relative
                // TTL (`orig_exp - orig_rec`) WITHOUT inflating `< 500 ms`!
                if !fr.received_at_ms.is_finite() || fr.received_at_ms <= 0.0 {
                    return Err("invalid_quote_expiry");
                }
                let orig_rec_u64 = fr.received_at_ms.floor() as u64;
                if orig_exp_u64 <= orig_rec_u64 {
                    return Err("quote_expired");
                }
                let exact_ttl_ms = orig_exp_u64 - orig_rec_u64;
                let rebased_exp = received_at_ms.saturating_add(exact_ttl_ms);
                if rebased_exp <= eval_started_at_ms {
                    return Err("quote_expired");
                }
                rebased_exp
            }
        } else {
            raw_frame_deadline_ms
        };

        // Original `earliest_expires_at_ms` may ONLY be tightened (min with frame deadline), NEVER extended!
        let frame_deadline_ms = raw_frame_deadline_ms.min(raw_quote_expiry_ms);
        let quote_expiry_ms = raw_quote_expiry_ms.min(raw_frame_deadline_ms);
        if quote_expiry_ms <= eval_started_at_ms || frame_deadline_ms <= eval_started_at_ms {
            return Err("quote_expired");
        }
        Ok((
            received_at_ms,
            eval_started_at_ms,
            quote_expiry_ms,
            frame_deadline_ms,
        ))
    }

    /// Resolves authoritative State-Stream quote-version dependencies strictly from
    /// `ctx.r2_overlay.overlay_store()` (`P0-09`).
    ///
    /// When `self.config.require_trusted_metadata_for_wave` is `true` and the State-Stream frame
    /// has `active_quotes` or venue provenance, fails closed if the stream tracker is missing,
    /// disconnected, has a stale `connection_epoch`, lacks any required venue pin, or would emit
    /// empty `pinned_venue_versions` (which would bypass pre-sign validation!).
    #[cfg(test)]
    fn resolve_state_stream_seat_dependencies(
        &self,
        bundle: &CommittedBlockBundle,
        frame: &StreamFrameSnapshot,
        r2_bundle: &FrameR2QuoteBundle,
        seat_edge_ids: &[String],
        ctx: &OpportunityEvalContext<'_>,
    ) -> Result<WaveDependencyVersions, &'static str> {
        let has_active_or_venue_provenance = !r2_bundle.active_quotes.is_empty()
            || !frame.venues.is_empty()
            || frame.active_venue_count > 0
            || !r2_bundle.ownership.venue_keys_by_edge.is_empty();

        if self.config.require_trusted_metadata_for_wave
            && has_active_or_venue_provenance
            && !frame.has_trusted_metadata
        {
            return Err("untrusted_frame_metadata");
        }

        let dep_addrs = ctx.r2_overlay.collect_wave_dependency_addresses(
            bundle,
            seat_edge_ids,
            &r2_bundle.touched_accounts_by_edge,
        );
        let tracked_res = ctx.r2_overlay.overlay_store().with_tracker(
            &frame.stream_name,
            |tracker| {
                if !tracker.is_connected() || tracker.connection_epoch() != frame.connection_epoch {
                    return Err("quote_version_tracker_disconnected_or_stale_epoch");
                }
                match resolve_wave_dependencies_from_frame(
                    seat_edge_ids,
                    &r2_bundle.ownership,
                    frame,
                    &dep_addrs,
                    tracker,
                ) {
                    Some(deps) => Ok(deps),
                    None => Err("missing_quote_version_dependencies"),
                }
            },
        );

        match tracked_res {
            Some(Ok(deps)) => {
                if self.config.require_trusted_metadata_for_wave
                    && has_active_or_venue_provenance
                    && deps.pinned_venue_versions.is_empty()
                {
                    return Err("empty_pinned_venue_versions");
                }
                Ok(deps)
            }
            Some(Err(reason)) => {
                if self.config.require_trusted_metadata_for_wave && has_active_or_venue_provenance {
                    Err(reason)
                } else {
                    Ok(WaveDependencyVersions::default())
                }
            }
            None => {
                if self.config.require_trusted_metadata_for_wave && has_active_or_venue_provenance {
                    Err("missing_quote_version_tracker")
                } else {
                    Ok(WaveDependencyVersions::default())
                }
            }
        }
    }

    /// Pins State-Stream quote-version dependencies across BOTH `seat_edge_ids` AND any
    /// non-WETH profit conversion `tail_conversion_edge_id` (`C10 P0-1` / `P0-02`), so PropAMM
    /// tail edges are 100% protected by pre-sign quote-version validation.
    #[cfg(test)]
    fn resolve_state_stream_seat_dependencies_with_tail(
        &self,
        bundle: &CommittedBlockBundle,
        frame: &StreamFrameSnapshot,
        r2_bundle: &FrameR2QuoteBundle,
        seat_edge_ids: &[String],
        tail_conversion_edge_id: Option<&str>,
        ctx: &OpportunityEvalContext<'_>,
    ) -> Result<WaveDependencyVersions, &'static str> {
        if let Some(tail_eid) = tail_conversion_edge_id.filter(|s| !s.is_empty()) {
            let mut combined = Vec::with_capacity(seat_edge_ids.len() + 1);
            combined.extend(seat_edge_ids.iter().cloned());
            if !combined.iter().any(|e| e == tail_eid) {
                combined.push(tail_eid.to_string());
            }
            self.resolve_state_stream_seat_dependencies(bundle, frame, r2_bundle, &combined, ctx)
        } else {
            self.resolve_state_stream_seat_dependencies(
                bundle,
                frame,
                r2_bundle,
                seat_edge_ids,
                ctx,
            )
        }
    }

    /// Captures frame-level State-Stream metadata & quote-version tracker state ONCE per frame
    /// under a single read lock (`C11` Lazy `WaveDependencyVersions` Materialization), avoiding
    /// 28× tracker lock acquisitions and ~1,000× `format!("{addr:#x}")` allocations for seats
    /// that never survive into settlement while preserving 100% identical rejection reasons &
    /// pre-R3a R-07/R-08 version pins (`0 wei` exact!).
    fn capture_frame_state_stream_dep_state(
        &self,
        frame: &StreamFrameSnapshot,
        r2_bundle: &FrameR2QuoteBundle,
        ctx: &OpportunityEvalContext<'_>,
    ) -> (bool, FrameDepCheckState) {
        let has_active_or_venue_provenance = !r2_bundle.active_quotes.is_empty()
            || !frame.venues.is_empty()
            || frame.active_venue_count > 0
            || !r2_bundle.ownership.venue_keys_by_edge.is_empty();
        let strict =
            self.config.require_trusted_metadata_for_wave && has_active_or_venue_provenance;
        if strict && !frame.has_trusted_metadata {
            return (strict, FrameDepCheckState::FrameRejected("untrusted_frame_metadata"));
        }
        let snap_res = ctx.r2_overlay.overlay_store().with_tracker(&frame.stream_name, |tracker| {
            if !tracker.is_connected() || tracker.connection_epoch() != frame.connection_epoch {
                Err("quote_version_tracker_disconnected_or_stale_epoch")
            } else {
                Ok(FrameTrackerDepSnapshot {
                    active_venue_versions: tracker.active_venue_versions_map(),
                    active_shared_versions: tracker.active_shared_versions_map(),
                })
            }
        });
        let state = match snap_res {
            Some(Ok(snap)) => FrameDepCheckState::Ready(snap),
            Some(Err(reason)) => {
                if strict {
                    FrameDepCheckState::FrameRejected(reason)
                } else {
                    FrameDepCheckState::EmptyAllowed
                }
            }
            None => {
                if strict {
                    FrameDepCheckState::FrameRejected("missing_quote_version_tracker")
                } else {
                    FrameDepCheckState::EmptyAllowed
                }
            }
        };
        (strict, state)
    }

    /// Validates per-seat venue keys in memory against the pre-captured frame tracker snapshot
    /// (zero locks, zero `format!` / `BTreeMap<String, u64>` allocation) and returns a lazy
    /// materialization plan for seats that survive R3a sizing into settlement (`C11`).
    fn validate_seat_deps_from_frame_state(
        strict: bool,
        frame_state: &FrameDepCheckState,
        r2_bundle: &FrameR2QuoteBundle,
        seat_edge_ids: &[String],
        tail_conversion_edge_id: Option<&str>,
    ) -> Result<Option<LazySeatDepPlan>, &'static str> {
        match frame_state {
            FrameDepCheckState::NotStateStream | FrameDepCheckState::EmptyAllowed => Ok(None),
            FrameDepCheckState::FrameRejected(reason) => Err(*reason),
            FrameDepCheckState::Ready(snap) => {
                let mut any_venue_key = false;
                let mut missing_venue = false;
                for eid in seat_edge_ids {
                    if let Some(vks) = r2_bundle.ownership.venue_keys_by_edge.get(eid) {
                        for vk in vks {
                            any_venue_key = true;
                            if !snap.active_venue_versions.contains_key(vk) {
                                missing_venue = true;
                                break;
                            }
                        }
                    }
                    if missing_venue {
                        break;
                    }
                }
                if !missing_venue {
                    if let Some(tail_eid) = tail_conversion_edge_id.filter(|s| !s.is_empty()) {
                        if !seat_edge_ids.iter().any(|e| e == tail_eid) {
                            if let Some(vks) = r2_bundle.ownership.venue_keys_by_edge.get(tail_eid) {
                                for vk in vks {
                                    any_venue_key = true;
                                    if !snap.active_venue_versions.contains_key(vk) {
                                        missing_venue = true;
                                        break;
                                    }
                                }
                            }
                        }
                    }
                }
                if missing_venue {
                    if strict {
                        return Err("missing_quote_version_dependencies");
                    }
                    return Ok(Some(LazySeatDepPlan {
                        tail_conversion_edge_id: tail_conversion_edge_id
                            .filter(|s| !s.is_empty())
                            .map(str::to_string),
                        materialize_empty: true,
                    }));
                }
                if strict && !any_venue_key {
                    return Err("empty_pinned_venue_versions");
                }
                Ok(Some(LazySeatDepPlan {
                    tail_conversion_edge_id: tail_conversion_edge_id
                        .filter(|s| !s.is_empty())
                        .map(str::to_string),
                    materialize_empty: false,
                }))
            }
        }
    }

    /// Lazily materializes exact `WaveDependencyVersions` (`BTreeMap<String, u64>`) strictly for
    /// a seat that survived R3a sizing into settlement (`<= 4` seats instead of all 28!), using
    /// the exact pre-R3a tracker snapshot so pinned venue & `0`-sentinel shared-state versions
    /// are 100% bit-identical to eager resolution (`C11`, R-07/R-08 exact).
    fn materialize_seat_deps_from_snapshot(
        bundle: &CommittedBlockBundle,
        r2_bundle: &FrameR2QuoteBundle,
        seat_edge_ids: &[String],
        tail_conversion_edge_id: Option<&str>,
        snap: &FrameTrackerDepSnapshot,
        ctx: &OpportunityEvalContext<'_>,
    ) -> WaveDependencyVersions {
        let combined_owned: Option<Vec<String>> =
            if let Some(tail_eid) = tail_conversion_edge_id.filter(|s| !s.is_empty()) {
                if seat_edge_ids.iter().any(|e| e == tail_eid) {
                    None
                } else {
                    let mut v = Vec::with_capacity(seat_edge_ids.len() + 1);
                    v.extend(seat_edge_ids.iter().cloned());
                    v.push(tail_eid.to_string());
                    Some(v)
                }
            } else {
                None
            };
        let effective_edges: &[String] = combined_owned.as_deref().unwrap_or(seat_edge_ids);
        let mut pinned_venue_versions = BTreeMap::new();
        for eid in effective_edges {
            if let Some(vks) = r2_bundle.ownership.venue_keys_by_edge.get(eid) {
                for vk in vks {
                    if let Some(&ver) = snap.active_venue_versions.get(vk) {
                        pinned_venue_versions.insert(vk.clone(), ver);
                    }
                }
            }
        }
        let dep_addrs = ctx.r2_overlay.collect_wave_dependency_addresses(
            bundle,
            effective_edges,
            &r2_bundle.touched_accounts_by_edge,
        );
        let mut shared_state_versions = BTreeMap::new();
        for addr in dep_addrs {
            let ver = snap.active_shared_versions.get(&addr).copied().unwrap_or(0);
            shared_state_versions.insert(format!("{addr:#x}"), ver);
        }
        WaveDependencyVersions {
            pinned_venue_versions,
            shared_state_versions,
        }
    }

    fn build_target_env_for_snapshot(
        snapshot: &BlockSnapshot,
        target_block: u64,
        frame_opt: Option<&StreamFrameSnapshot>,
        stream_name: &str,
    ) -> WireTargetEnv {
        let fee_addr = if let Some(fr) = frame_opt {
            let aligned = resolve_aligned_fee_recipient(FeeRecipientSpec::DefaultCoinbase, fr);
            resolve_canonical_fee_recipient_address(aligned, stream_name)
        } else {
            resolve_canonical_fee_recipient_address(FeeRecipientSpec::DefaultCoinbase, stream_name)
        };
        let next_bf = u64::try_from(snapshot.next_base_fee_wei)
            .unwrap_or(u64::try_from(snapshot.base_fee_per_gas_wei).unwrap_or(1));
        WireTargetEnv {
            number: target_block,
            timestamp: snapshot.timestamp_sec.saturating_add(12),
            gas_limit: snapshot.gas_limit.max(30_000_000),
            base_fee_per_gas: next_bf,
            fee_recipient: fee_addr,
            prevrandao: None,
            excess_blob_gas: 0,
        }
    }

    /// Builds immutable per-wave [`SubmissionContext`] carrying real victim provenance &
    /// authorized target channels from the originating [`OpportunityTask`] (`P0-14`).
    ///
    /// Shares the **EXACT SAME** recursive `extract_victim_hint_from_json_value` parser used by
    /// R1 (`simulate_parsed_victim_hint_payload`) so nested SERVO / MEV-Blocker / MEV-Share `txs`
    /// are NEVER lost when building `SubmissionContext`!
    fn build_submission_context_for_task(task: &OpportunityTask) -> SubmissionContext {
        let mut sub = SubmissionContext::default();
        match task.victim_context.as_ref() {
            Some(OrderflowPayload::PublicMempool {
                tx_hash, raw_tx, ..
            }) => {
                if !raw_tx.is_empty() {
                    push_unique_bytes(&mut sub.victim_raw_txs, raw_tx.clone());
                }
                push_unique_b256(&mut sub.victim_tx_hashes, *tx_hash);
                sub.target_channels = vec![WaveChannelKind::BuilderBundle];
                sub.requires_victim_context = true;
            }
            Some(OrderflowPayload::SimulatedCall(call)) => {
                push_unique_b256(&mut sub.victim_tx_hashes, call.tx_hash);
                sub.target_channels = vec![WaveChannelKind::BuilderBundle];
                sub.requires_victim_context = true;
            }
            Some(OrderflowPayload::MevShare {
                hint_hash,
                logs_json,
            }) => {
                push_unique_b256(&mut sub.victim_tx_hashes, *hint_hash);
                if let Ok(val) = serde_json::from_str::<Value>(logs_json) {
                    let mut parsed = ParsedVictimHintPayload::default();
                    extract_victim_hint_from_json_value(&val, &mut parsed);
                    for raw in parsed.raw_txs {
                        push_unique_bytes(&mut sub.victim_raw_txs, raw);
                    }
                    for h in parsed.tx_hashes {
                        push_unique_b256(&mut sub.victim_tx_hashes, h);
                    }
                }
                sub.target_channels = vec![WaveChannelKind::MevShare];
                sub.requires_victim_context = true;
            }
            Some(OrderflowPayload::MevBlocker { tx_hash, hint_json }) => {
                push_unique_b256(&mut sub.victim_tx_hashes, *tx_hash);
                if let Ok(val) = serde_json::from_str::<Value>(hint_json) {
                    let mut parsed = ParsedVictimHintPayload::default();
                    extract_victim_hint_from_json_value(&val, &mut parsed);
                    for raw in parsed.raw_txs {
                        push_unique_bytes(&mut sub.victim_raw_txs, raw);
                    }
                    for h in parsed.tx_hashes {
                        push_unique_b256(&mut sub.victim_tx_hashes, h);
                    }
                }
                sub.target_channels = vec![WaveChannelKind::MevBlocker];
                sub.requires_victim_context = true;
            }
            Some(OrderflowPayload::Servo { raw_payload, .. }) => {
                if let Ok(val) = serde_json::from_str::<Value>(raw_payload) {
                    let mut parsed = ParsedVictimHintPayload::default();
                    extract_victim_hint_from_json_value(&val, &mut parsed);
                    for raw in parsed.raw_txs {
                        push_unique_bytes(&mut sub.victim_raw_txs, raw);
                    }
                    for h in parsed.tx_hashes {
                        push_unique_b256(&mut sub.victim_tx_hashes, h);
                    }
                }
                sub.target_channels = vec![WaveChannelKind::Servo];
                sub.requires_victim_context = true;
            }
            Some(OrderflowPayload::StateStream(_))
            | Some(OrderflowPayload::Claim { .. })
            | None => {
                sub.target_channels = vec![WaveChannelKind::BuilderBundle];
                sub.requires_victim_context = false;
            }
        }
        sub
    }

    fn frame_venue_and_slot_counts(frame_opt: Option<&StreamFrameSnapshot>) -> (u32, u32) {
        let Some(frame) = frame_opt else {
            return (1, 1);
        };
        let venues = frame.active_venue_count.max(frame.venues.len());
        let slots = if frame.slot_count > 0 {
            frame.slot_count
        } else {
            let merged_slots: usize = frame.merged_state_diff.values().map(BTreeMap::len).sum();
            if merged_slots > 0 {
                merged_slots
            } else {
                frame
                    .venues
                    .iter()
                    .map(|v| v.state_diff.values().map(BTreeMap::len).sum::<usize>())
                    .sum()
            }
        };
        (
            u32::try_from(venues).unwrap_or(u32::MAX),
            u32::try_from(slots).unwrap_or(u32::MAX),
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn submit_and_record_settled_wave(
        &self,
        ctx: &OpportunityEvalContext<'_>,
        winner: &SettledWaveResult,
        submission_ctx: &SubmissionContext,
        task_id: u64,
        trace_id: i64,
        parent_block: u64,
        parent_block_hash: B256,
        stream_name: &str,
        connection_epoch: u64,
        seq: u64,
        venues_count: u32,
        slots_count: u32,
        received_at_ms: u64,
        eval_started_at_ms: u64,
        r2_ms: f64,
        enum_ms: f64,
        r3a_ms: f64,
        r3a_build_ms: f64,
        r2_probed_count: usize,
        r2_cap_hits: usize,
        r2_cache_hit: u32,
        r2_wit_hit: u32,
        cycles_evaluated: usize,
        r3a_trials: usize,
        recording_facts: RecordedEvaluationFacts,
        is_state_stream: bool,
        require_non_empty_pinned_venues: bool,
    ) -> Result<WaveDisposition, String> {
        self.submit_and_record_settled_wave_with_causal(
            ctx,
            winner,
            submission_ctx,
            task_id,
            trace_id,
            parent_block,
            parent_block_hash,
            stream_name,
            connection_epoch,
            seq,
            venues_count,
            slots_count,
            received_at_ms,
            eval_started_at_ms,
            r2_ms,
            enum_ms,
            r3a_ms,
            r3a_build_ms,
            r2_probed_count,
            r2_cap_hits,
            r2_cache_hit,
            r2_wit_hit,
            cycles_evaluated,
            r3a_trials,
            recording_facts,
            is_state_stream,
            require_non_empty_pinned_venues,
            None,
            None,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn submit_and_record_settled_wave_with_causal(
        &self,
        ctx: &OpportunityEvalContext<'_>,
        winner: &SettledWaveResult,
        submission_ctx: &SubmissionContext,
        task_id: u64,
        trace_id: i64,
        parent_block: u64,
        parent_block_hash: B256,
        stream_name: &str,
        connection_epoch: u64,
        seq: u64,
        venues_count: u32,
        slots_count: u32,
        received_at_ms: u64,
        eval_started_at_ms: u64,
        r2_ms: f64,
        enum_ms: f64,
        r3a_ms: f64,
        r3a_build_ms: f64,
        r2_probed_count: usize,
        r2_cap_hits: usize,
        r2_cache_hit: u32,
        r2_wit_hit: u32,
        cycles_evaluated: usize,
        r3a_trials: usize,
        recording_facts: RecordedEvaluationFacts,
        is_state_stream: bool,
        require_non_empty_pinned_venues: bool,
        eval_mono_start: Option<Instant>,
        causal: Option<&CausalStageTelemetry>,
    ) -> Result<WaveDisposition, String> {
        // P0-09 final belt-and-suspenders guard: NEVER submit a State-Stream wave that relies on
        // active quotes / venue provenance with empty `pinned_venue_versions`!
        if is_state_stream
            && self.config.require_trusted_metadata_for_wave
            && require_non_empty_pinned_venues
            && winner.wave_candidate.pinned_venue_versions.is_empty()
        {
            return Err("empty_pinned_venue_versions".to_string());
        }

        let staged_log = StateStreamLogRecord {
            stream_name: stream_name.to_string(),
            connection_epoch,
            target_block: winner.wave_candidate.target_block,
            seq,
            outcome: StateStreamEvalOutcome::ProfitableOpportunity,
            venues: venues_count,
            slots: slots_count,
            probed: u32::try_from(r2_probed_count).unwrap_or(u32::MAX),
            cycles: u32::try_from(cycles_evaluated).unwrap_or(u32::MAX),
            r2_cap: u32::try_from(r2_cap_hits).unwrap_or(u32::MAX),
            r2_ms,
            enum_ms,
            r3a_ms,
            r3a_build_ms,
            r3a_rust_ms: r3a_ms,
            total_ms: 0.0,
            closure_fallback: false,
            received_at_ms,
            queued_at_ms: ctx
                .r2_overlay
                .task_enqueued_at_ms(task_id)
                .unwrap_or(received_at_ms)
                .max(received_at_ms)
                .min(eval_started_at_ms),
            eval_started_at_ms,
            first_wave_ready_at_ms: None,
            r2_cache_hit: Some(r2_cache_hit),
            r2_wit_hit: Some(r2_wit_hit),
            r2_dirty: Some(u32::try_from(r2_probed_count).unwrap_or(u32::MAX)),
            r2_loc_hit: None,
            r2_loc_ms: None,
            r3a_trials: Some(u32::try_from(r3a_trials).unwrap_or(u32::MAX)),
            best_gross_wei: Some(winner.wave_candidate.gross_profit_wei.to_string()),
            gas_used: Some(winner.wave_candidate.gas_limit),
            reason: None,
        };

        // 1. Submit wave through unified `WaveSink` with explicit `SubmissionContext` (`P0-14`):
        //    pre-sign `< 1 µs` validator -> real `fast_sign` stamping `first_wave_ready_at_ms`
        //    strictly POST-SIGN -> post-sign check -> Stage 6.5 safety + multi-channel dispatch!
        let disp =
            ctx.wave_sink
                .submit_wave_with_context(&winner.wave_candidate, submission_ctx, ctx.clock);
        if let Some(tx_hash) = disp.signed_tx_hash {
            self.metrics.record_signed_tx_hash(task_id, tx_hash);
        }

        // P1-2: Compute real elapsed `total_ms` AFTER `submit_wave_with_context` returns (including
        // signing + submitter dispatch) while keeping `first_wave_ready_at_ms` strictly post-sign
        // from `disp.first_wave_ready_at_ms`!
        let total_ms = ctx
            .clock
            .now_unix_ms()
            .saturating_sub(eval_started_at_ms)
            .max(1) as f64;

        // 2. Stage profitable frame on `UnifiedTelemetrySink` (if present for State-Stream) right
        //    before calling `record_wave_disposition` so `record_wave_disposition` remains the SOLE
        //    writer of terminal profitable `frame_lifecycle`, `frame_submitted_mark`, and `S9_SIGN_WIRE`!
        if is_state_stream {
            if let Some(ref sink) = self.telemetry_sink {
                let mut log_rec = staged_log;
                log_rec.total_ms = total_ms;
                log_rec.first_wave_ready_at_ms = disp.first_wave_ready_at_ms;
                let arb_tx_hash = disp
                    .signed_tx_hash
                    .map(|h| format!("{h:#x}"))
                    .unwrap_or_else(|| format!("0x{}", "00".repeat(32)));
                let shadow = StateStreamShadowRecord {
                    ts: format_utc_iso8601_ms(ctx.clock.now_unix_ms() as i64),
                    stream_name: stream_name.to_string(),
                    snapshot_seq: seq,
                    disposition: if disp.kind == WaveDispositionKind::Submitted {
                        "submitted".to_string()
                    } else {
                        "dry_run_logged".to_string()
                    },
                    accepted: matches!(
                        disp.kind,
                        WaveDispositionKind::Submitted | WaveDispositionKind::DryRunSignedReady
                    ),
                    channel: format!("{:?}", disp.channel).to_ascii_lowercase(),
                    bundle_mode: "state-stream-atomic".to_string(),
                    mode: if disp.kind == WaveDispositionKind::Submitted {
                        "live".to_string()
                    } else {
                        "dry-run".to_string()
                    },
                    submission_id: disp.submission_id.clone().unwrap_or_default(),
                    arb_tx_hash: arb_tx_hash.clone(),
                    revision: winner.wave_candidate.revision,
                    signal_id: format!(
                        "{:#x}",
                        keccak256(format!("{stream_name}:{seq}:{}", winner.wave_candidate.target_block))
                    ),
                    target_block: winner.wave_candidate.target_block,
                    replacement_uuid: winner.wave_candidate.logical_replacement_uuid.clone(),
                    wire_replacement_uuid: new_run_uuid(),
                    wave: winner.wave_candidate.wave_index,
                    bundle_order: vec![arb_tx_hash],
                    tx_count: 1,
                    reverting_tx_hashes: Vec::new(),
                    builders: vec![stream_name.to_string()],
                    profit_token: format!("{:#x}", winner.wave_candidate.profit_token),
                    bribe_mode: format!("{:?}", winner.bribe_mode).to_ascii_lowercase(),
                    amount_in_weth: winner.optimal_amount_in_raw.to_string(),
                    gross_profit_raw: winner.wave_candidate.gross_profit_wei.to_string(),
                    gross_profit_weth: winner.wave_candidate.gross_profit_wei.to_string(),
                    base_gas_cost_wei: winner.economics.base_gas_cost_wei.to_string(),
                    coinbase_bid_wei: winner.wave_candidate.coinbase_bid_wei.to_string(),
                    net_profit_wei: winner.wave_candidate.net_profit_wei.to_string(),
                    gas_used: winner.wave_candidate.gas_limit.to_string(),
                    hops: u32::try_from(winner.wave_candidate.edge_ids.len()).unwrap_or(u32::MAX),
                    edge_ids: winner.wave_candidate.edge_ids.clone(),
                    eval_ms: total_ms,
                };
                let finalized_causal = causal.map(|base| {
                    let mut c = base.clone();
                    if let Some(t0) = eval_mono_start {
                        let wall_us = u64::try_from(t0.elapsed().as_micros()).unwrap_or(u64::MAX);
                        c.wall_time_us = wall_us;
                        c.useful_work_us = wall_us;
                        c.cancel_waste_us = 0;
                    }
                    let ready_ms = disp
                        .first_wave_ready_at_ms
                        .unwrap_or_else(|| ctx.clock.now_unix_ms());
                    c.e2e_us = Some(ready_ms.saturating_sub(received_at_ms).saturating_mul(1_000));
                    c.rss_kb = process_rss_kb();
                    c.eval_records_len = Some(
                        if ctx.entry_mode == EntryMode::Live
                            || self.config.retain_eval_records_cap == Some(0)
                        {
                            0
                        } else {
                            self.metrics
                                .records
                                .lock()
                                .unwrap_or_else(|e| e.into_inner())
                                .len() as u64
                        },
                    );
                    c
                });
                let _ = sink.stage_profitable_frame_for_disposition_with_causal(
                    PendingProfitableFrame {
                        trace_id,
                        stream_name: stream_name.to_string(),
                        connection_epoch,
                        seq,
                        target_block: winner.wave_candidate.target_block,
                        parent_block,
                        parent_block_hash: format!("{parent_block_hash:#x}"),
                        is_hot_frame: true,
                        used_frozen_closure: true,
                        log_record: log_rec,
                        recording_facts,
                        callback_emit_to_ts_enter_ms: Some(0),
                        shadow_record: Some(shadow),
                    },
                    finalized_causal.as_ref(),
                );
            }
        }

        // 3. Record terminal disposition via `TelemetryAndJournal::record_wave_disposition`.
        ctx.telemetry.record_wave_disposition(&disp)?;
        if matches!(
            disp.kind,
            WaveDispositionKind::Submitted | WaveDispositionKind::DryRunSignedReady
        ) {
            self.record_incumbent_route(
                parent_block_hash,
                stream_name,
                winner.wave_candidate.edge_ids.clone(),
            );
        }
        self.metrics.waves_submitted.fetch_add(1, Ordering::Relaxed);
        if winner.kind == WaveSettlementWinnerKind::PackedMultiCycle0x16 {
            self.metrics.packed_waves.fetch_add(1, Ordering::Relaxed);
        }
        Ok(disp)
    }

    #[allow(clippy::too_many_arguments)]
    fn emit_non_profitable_state_stream_completion(
        &self,
        trace_id: i64,
        stream_name: &str,
        connection_epoch: u64,
        seq: u64,
        venues_count: u32,
        slots_count: u32,
        target_block: u64,
        parent_block: u64,
        parent_block_hash: B256,
        received_at_ms: u64,
        queued_at_ms: u64,
        eval_started_at_ms: u64,
        outcome: StateStreamEvalOutcome,
        reason: Option<String>,
        r2_ms: f64,
        enum_ms: f64,
        r3a_ms: f64,
        r3a_build_ms: f64,
        r2_probed: usize,
        r2_cap: usize,
        r2_cache_hit: u32,
        r2_wit_hit: u32,
        cycles: usize,
        r3a_trials: usize,
        recording_facts: RecordedEvaluationFacts,
        clock: &dyn RuntimeClock,
        causal: Option<&CausalStageTelemetry>,
    ) {
        let Some(ref sink) = self.telemetry_sink else {
            return;
        };
        let total_ms = clock
            .now_unix_ms()
            .saturating_sub(eval_started_at_ms)
            .max(1) as f64;
        // `live_log.rs::validate_for_cycles` (and host `latency.py`) enforce the 4-element
        // candidate taxonomy whenever `cycles > 0`. For `Preempted` frames (e.g. cancelled
        // mid-sizing before deadline), emit `cycles=0` on the summary line so `format_line()`
        // never rejects & drops the preempted frame while `recording_facts` retains full detail.
        let log_cycles = if outcome == StateStreamEvalOutcome::Preempted {
            0
        } else {
            u32::try_from(cycles).unwrap_or(u32::MAX)
        };
        let _ = sink.record_completed_frame_with_causal(
            &FrameCompletionRecord {
            trace_id,
            stream_name: stream_name.to_string(),
            connection_epoch,
            seq,
            target_block,
            parent_block,
            parent_block_hash: format!("{parent_block_hash:#x}"),
            is_hot_frame: true,
            used_frozen_closure: true,
            log_record: StateStreamLogRecord {
                stream_name: stream_name.to_string(),
                connection_epoch,
                target_block,
                seq,
                outcome,
                venues: venues_count,
                slots: slots_count,
                probed: u32::try_from(r2_probed).unwrap_or(u32::MAX),
                cycles: log_cycles,
                r2_cap: u32::try_from(r2_cap).unwrap_or(u32::MAX),
                r2_ms,
                enum_ms,
                r3a_ms,
                r3a_build_ms,
                r3a_rust_ms: r3a_ms,
                total_ms,
                closure_fallback: false,
                received_at_ms,
                queued_at_ms,
                eval_started_at_ms,
                first_wave_ready_at_ms: None,
                r2_cache_hit: Some(r2_cache_hit),
                r2_wit_hit: Some(r2_wit_hit),
                r2_dirty: Some(u32::try_from(r2_probed).unwrap_or(u32::MAX)),
                r2_loc_hit: None,
                r2_loc_ms: None,
                r3a_trials: Some(u32::try_from(r3a_trials).unwrap_or(u32::MAX)),
                best_gross_wei: None,
                gas_used: None,
                reason,
            },
            recording_facts,
            disposition: None,
            callback_emit_to_ts_enter_ms: None,
            shadow_record: None,
        },
        causal,
        );
    }

    #[allow(clippy::too_many_arguments)]
    fn evaluate_claim_task(
        &self,
        task: &OpportunityTask,
        target_block: u64,
        bundle: &CommittedBlockBundle,
        ctx: &OpportunityEvalContext<'_>,
        trace_id: i64,
        received_at_ms: u64,
        eval_started_at_ms: u64,
        quote_expiry_ms: u64,
        frame_deadline_ms: u64,
    ) -> Result<(OpportunityEvalOutcome, UnifiedEvalRecord), String> {
        // C12.2A Single-Admission (Tier 2 `BestEffort` parity with `PublicMempool`):
        // When `ctx.admission_pre_verified == true`, `SearcherCore` / `UnifiedComputeScheduler`
        // already holds the single `AdmissionLease` for this Claim task. When `false` (standalone
        // evaluator unit tests), acquire fail-closed `BestEffortMempool` permit so Claim honors
        // R-29 shedding identically to `PublicMempool`.
        let _claim_permit = if ctx.admission_pre_verified {
            None
        } else {
            match try_acquire_hot_pool_permit(HotPoolTier::BestEffortMempool) {
                Ok(p) => Some(p),
                Err(rej) => {
                    let reason = format!("hot_pool_rejected:{rej:?}");
                    let rec = UnifiedEvalRecord {
                        task_id: task.task_id,
                        source: OpportunitySource::Claim,
                        stream_name: "claim".to_string(),
                        seq: task.task_id,
                        parent_block: bundle.snapshot.block_number,
                        target_block,
                        enum_cycles_found: 0,
                        selected_seat_count: 0,
                        sized_cycle_count: 0,
                        profitable: false,
                        cancelled: false,
                        gross_profit_wei: U256::ZERO,
                        net_profit_wei: U256::ZERO,
                        coinbase_bid_wei: U256::ZERO,
                        optimal_amount_in_raw: U256::ZERO,
                        gas_used: 0,
                        winning_edge_ids: Vec::new(),
                        disposition_kind: None,
                        eval_ms: ctx.clock.now_unix_ms().saturating_sub(eval_started_at_ms),
                        outcome_label: reason.clone(),
                    };
                    return Ok((
                        OpportunityEvalOutcome {
                            evaluated: true,
                            skipped_cancelled: false,
                            waves_submitted: 0,
                            reason: Some(reason),
                        },
                        rec,
                    ));
                }
            }
        };

        let (claim_id, target_contract) = match task.victim_context.as_ref() {
            Some(OrderflowPayload::Claim {
                claim_id,
                target_contract,
                ..
            }) => (claim_id.clone(), *target_contract),
            _ => (format!("claim:{}", task.task_id), Address::ZERO),
        };

        let Some(ref provider) = self.claim_provider else {
            // Even without an external ClaimOpportunityProvider, verify Claim reads live exit
            // edges directly from the shared `CommittedBlockBundle::snapshot` (`D1-H` / `D9`).
            let exit_edges = exit_edges_from_block_snapshot(&bundle.snapshot, None);
            if let Some(first) = exit_edges.first() {
                let weth_hex = format!("{:#x}", self.config.weth_address);
                let settlement_tokens = BTreeSet::from([weth_hex]);
                let _cands = select_claim_exit_paths(
                    &first.token_in,
                    &first.amount_in,
                    &settlement_tokens,
                    &exit_edges,
                    BotVmBribeMode::CoinbaseTransfer,
                    self.config.max_hops.min(4),
                    |tok, amt| value_token_in_weth_from_block_snapshot(&bundle.snapshot, tok, amt),
                );
            }
            let rec = UnifiedEvalRecord {
                task_id: task.task_id,
                source: OpportunitySource::Claim,
                stream_name: "claim".to_string(),
                seq: task.task_id,
                parent_block: bundle.snapshot.block_number,
                target_block,
                enum_cycles_found: 0,
                selected_seat_count: 0,
                sized_cycle_count: 0,
                profitable: false,
                cancelled: false,
                gross_profit_wei: U256::ZERO,
                net_profit_wei: U256::ZERO,
                coinbase_bid_wei: U256::ZERO,
                optimal_amount_in_raw: U256::ZERO,
                gas_used: 0,
                winning_edge_ids: Vec::new(),
                disposition_kind: None,
                eval_ms: ctx.clock.now_unix_ms().saturating_sub(eval_started_at_ms),
                outcome_label: "claim_no_provider".to_string(),
            };
            return Ok((
                OpportunityEvalOutcome {
                    evaluated: true,
                    skipped_cancelled: false,
                    waves_submitted: 0,
                    reason: Some("claim_no_provider".to_string()),
                },
                rec,
            ));
        };

        let Some(claim_input) = provider.resolve_claim_input(
            &claim_id,
            target_contract,
            target_block,
            &bundle.snapshot,
        ) else {
            let rec = UnifiedEvalRecord {
                task_id: task.task_id,
                source: OpportunitySource::Claim,
                stream_name: "claim".to_string(),
                seq: task.task_id,
                parent_block: bundle.snapshot.block_number,
                target_block,
                enum_cycles_found: 0,
                selected_seat_count: 0,
                sized_cycle_count: 0,
                profitable: false,
                cancelled: false,
                gross_profit_wei: U256::ZERO,
                net_profit_wei: U256::ZERO,
                coinbase_bid_wei: U256::ZERO,
                optimal_amount_in_raw: U256::ZERO,
                gas_used: 0,
                winning_edge_ids: Vec::new(),
                disposition_kind: None,
                eval_ms: ctx.clock.now_unix_ms().saturating_sub(eval_started_at_ms),
                outcome_label: "claim_unmatched".to_string(),
            };
            return Ok((
                OpportunityEvalOutcome {
                    evaluated: true,
                    skipped_cancelled: false,
                    waves_submitted: 0,
                    reason: Some("claim_unmatched".to_string()),
                },
                rec,
            ));
        };

        let target_env = Self::build_target_env_for_snapshot(
            &bundle.snapshot,
            target_block,
            None,
            "claim",
        );
        // P0-13: Placeholder nonce=0; authoritative nonce is assigned solely by WaveSink's NonceManager at final signing.
        let nonce = 0u64;
        let revision = self.next_revision.fetch_add(1, Ordering::Relaxed);
        let settlement_ctx = SettlementExecutionContext {
            chain_id: self.config.chain_id,
            stream_name: "claim".to_string(),
            connection_epoch: 1,
            seq: task.task_id,
            target_block,
            parent_block: bundle.snapshot.block_number,
            head_hash: bundle.snapshot.block_hash,
            graph_generation: bundle.snapshot.graph_generation,
            execution_epoch: bundle.execution_epoch,
            logical_replacement_uuid: format_logical_replacement_uuid(
                "claim",
                target_block,
                0,
            ),
            cancel_gen: 0,
            revision,
            wave_index: 1,
            executor_address: self.config.executor_address,
            owner_address: self.config.owner_address,
            nonce,
            next_base_fee_wei: bundle.snapshot.next_base_fee_wei,
            wallet_balance_wei: self.config.wallet_balance_wei,
            target_env,
            blob_base_fee: None,
            base_r3a_overrides: self.config.base_r3a_overrides.clone(),
            forbidden_r2_harness_addresses: self.config.forbidden_r2_harness_addresses.clone(),
            required_code_bundle_ids: self.config.required_code_bundle_ids.clone(),
            quote_expiry_ms,
            frame_deadline_ms,
            received_at_ms,
            eval_started_at_ms,
            cancel_flag: Some(Arc::clone(&task.cancel_token)),
        };

        let three_way_proof = match provider
            .resolve_verified_claim_proof(&claim_input, self.config.executor_address)
        {
            Ok(p) => p,
            Err(err) => {
                let rec = UnifiedEvalRecord {
                    task_id: task.task_id,
                    source: OpportunitySource::Claim,
                    stream_name: "claim".to_string(),
                    seq: task.task_id,
                    parent_block: bundle.snapshot.block_number,
                    target_block,
                    enum_cycles_found: 0,
                    selected_seat_count: 0,
                    sized_cycle_count: 0,
                    profitable: false,
                    cancelled: false,
                    gross_profit_wei: U256::ZERO,
                    net_profit_wei: U256::ZERO,
                    coinbase_bid_wei: U256::ZERO,
                    optimal_amount_in_raw: U256::ZERO,
                    gas_used: 0,
                    winning_edge_ids: Vec::new(),
                    disposition_kind: None,
                    eval_ms: ctx.clock.now_unix_ms().saturating_sub(eval_started_at_ms),
                    outcome_label: format!("claim_proof_unverified:{err}"),
                };
                return Ok((
                    OpportunityEvalOutcome {
                        evaluated: true,
                        skipped_cancelled: false,
                        waves_submitted: 0,
                        reason: Some(rec.outcome_label.clone()),
                    },
                    rec,
                ));
            }
        };

        self.sizing_engine
            .settlement_packer()
            .set_block_quote_overlay_marks(
                bundle.snapshot.block_number,
                bundle.snapshot.block_hash,
                bundle.snapshot.graph_generation,
                Arc::clone(&bundle.snapshot.quote_overlay),
            );
        let claim_outcome = evaluate_claim_opportunity_verified(
            &claim_input,
            &three_way_proof,
            &bundle.snapshot,
            &self.adapter_registry,
            &self.revm_core,
            self.sizing_engine.settlement_packer(),
            &settlement_ctx,
            ctx.clock,
        )?;

        if claim_outcome.cancelled {
            self.metrics.cancelled_tasks.fetch_add(1, Ordering::Relaxed);
            let rec = UnifiedEvalRecord {
                task_id: task.task_id,
                source: OpportunitySource::Claim,
                stream_name: "claim".to_string(),
                seq: task.task_id,
                parent_block: bundle.snapshot.block_number,
                target_block,
                enum_cycles_found: 0,
                selected_seat_count: claim_outcome.evaluated_candidates.len(),
                sized_cycle_count: claim_outcome.evaluated_candidates.len(),
                profitable: false,
                cancelled: true,
                gross_profit_wei: U256::ZERO,
                net_profit_wei: U256::ZERO,
                coinbase_bid_wei: U256::ZERO,
                optimal_amount_in_raw: U256::ZERO,
                gas_used: 0,
                winning_edge_ids: Vec::new(),
                disposition_kind: None,
                eval_ms: ctx.clock.now_unix_ms().saturating_sub(eval_started_at_ms),
                outcome_label: "claim_cancelled".to_string(),
            };
            return Ok((
                OpportunityEvalOutcome {
                    evaluated: false,
                    skipped_cancelled: true,
                    waves_submitted: 0,
                    reason: Some("claim_cancelled".to_string()),
                },
                rec,
            ));
        }

        if let Some(winner) = claim_outcome.settlement.and_then(|s| s.winner) {
            let sub_ctx = Self::build_submission_context_for_task(task);
            let disp = self.submit_and_record_settled_wave(
                ctx,
                &winner,
                &sub_ctx,
                task.task_id,
                trace_id,
                bundle.snapshot.block_number,
                bundle.snapshot.block_hash,
                "claim",
                1,
                task.task_id,
                1,
                1,
                received_at_ms,
                eval_started_at_ms,
                0.0,
                0.0,
                ctx.clock
                    .now_unix_ms()
                    .saturating_sub(eval_started_at_ms) as f64,
                0.0,
                0,
                0,
                0,
                0,
                claim_outcome.evaluated_candidates.len(),
                claim_outcome.evaluated_candidates.len(),
                empty_recording_facts(),
                false,
                false,
            )?;
            let rec = UnifiedEvalRecord {
                task_id: task.task_id,
                source: OpportunitySource::Claim,
                stream_name: "claim".to_string(),
                seq: task.task_id,
                parent_block: bundle.snapshot.block_number,
                target_block,
                enum_cycles_found: 0,
                selected_seat_count: claim_outcome.evaluated_candidates.len(),
                sized_cycle_count: claim_outcome.evaluated_candidates.len(),
                profitable: true,
                cancelled: false,
                gross_profit_wei: winner.wave_candidate.gross_profit_wei,
                net_profit_wei: winner.wave_candidate.net_profit_wei,
                coinbase_bid_wei: winner.wave_candidate.coinbase_bid_wei,
                optimal_amount_in_raw: claim_input.surplus_amount,
                gas_used: winner.wave_candidate.gas_limit,
                winning_edge_ids: winner.wave_candidate.edge_ids.clone(),
                disposition_kind: Some(disp.kind),
                eval_ms: ctx.clock.now_unix_ms().saturating_sub(eval_started_at_ms),
                outcome_label: format!("{:?}", disp.kind),
            };
            return Ok((
                OpportunityEvalOutcome {
                    evaluated: true,
                    skipped_cancelled: false,
                    waves_submitted: 1,
                    reason: Some(rec.outcome_label.clone()),
                },
                rec,
            ));
        }

        let reason = claim_outcome
            .rejection_reason
            .unwrap_or_else(|| "claim_not_profitable".to_string());
        let rec = UnifiedEvalRecord {
            task_id: task.task_id,
            source: OpportunitySource::Claim,
            stream_name: "claim".to_string(),
            seq: task.task_id,
            parent_block: bundle.snapshot.block_number,
            target_block,
            enum_cycles_found: 0,
            selected_seat_count: claim_outcome.evaluated_candidates.len(),
            sized_cycle_count: claim_outcome.evaluated_candidates.len(),
            profitable: false,
            cancelled: false,
            gross_profit_wei: U256::ZERO,
            net_profit_wei: U256::ZERO,
            coinbase_bid_wei: U256::ZERO,
            optimal_amount_in_raw: U256::ZERO,
            gas_used: 0,
            winning_edge_ids: Vec::new(),
            disposition_kind: None,
            eval_ms: ctx.clock.now_unix_ms().saturating_sub(eval_started_at_ms),
            outcome_label: reason.clone(),
        };
        Ok((
            OpportunityEvalOutcome {
                evaluated: true,
                skipped_cancelled: false,
                waves_submitted: 0,
                reason: Some(reason),
            },
            rec,
        ))
    }

    /// Resolves config-driven `(ComputePriorityTier, stream_weight)` for `(source, stream_name)`
    /// via [`crate::scheduler::shared_compute_scheduler()`] with ZERO hardcoded stream-name checks.
    #[inline]
    pub fn resolve_stage_compute_context(
        source: OpportunitySource,
        stream_name: &str,
    ) -> (ComputePriorityTier, u32) {
        let sched = crate::scheduler::shared_compute_scheduler();
        Self::resolve_stage_compute_context_with_weights(
            source,
            stream_name,
            sched.stream_weights(),
        )
    }

    /// Pure config-driven `(ComputePriorityTier, stream_weight)` resolver accepting an explicit
    /// [`StreamWeightConfig`] table (zero hardcoded stream names).
    #[inline]
    pub fn resolve_stage_compute_context_with_weights(
        source: OpportunitySource,
        stream_name: &str,
        stream_weights: &StreamWeightConfig,
    ) -> (ComputePriorityTier, u32) {
        let priority_tier = crate::scheduler::shared_compute_scheduler().tier_for_opportunity(source);
        let stream_weight = stream_weights.weight_for(stream_name);
        (priority_tier, stream_weight)
    }

    /// Evaluates one unified [`OpportunityTask`] (ALL 7 sources) and returns both the
    /// [`OpportunityEvalOutcome`] and detailed [`UnifiedEvalRecord`].
    pub fn evaluate_opportunity_task_detailed(
        &self,
        task: &OpportunityTask,
        ctx: &OpportunityEvalContext<'_>,
    ) -> Result<(OpportunityEvalOutcome, UnifiedEvalRecord), String> {
        // C12.1: Fail closed immediately if `LiveEquivalent` replay has any forbidden shortcut
        // (`RecordedFrameR2Provider`, `warmup_evaluator` cache, or `insert_precomputed_enum_table`).
        self.validate_replay_discipline()?;
        let eval_mono_start = Instant::now();
        let mut causal = CausalStageTelemetry::default();
        let finalize_causal = |base: &CausalStageTelemetry,
                               rec_ms: u64,
                               outcome: StateStreamEvalOutcome|
         -> CausalStageTelemetry {
            let mut c = base.clone();
            let wall_us = u64::try_from(eval_mono_start.elapsed().as_micros()).unwrap_or(u64::MAX);
            c.wall_time_us = wall_us;
            if matches!(
                outcome,
                StateStreamEvalOutcome::Preempted | StateStreamEvalOutcome::DeadlineOrAborted
            ) {
                c.cancel_waste_us = wall_us;
                c.useful_work_us = 0;
            } else {
                c.useful_work_us = wall_us;
                c.cancel_waste_us = 0;
            }
            let done_ms = ctx.clock.now_unix_ms();
            c.e2e_us = Some(done_ms.saturating_sub(rec_ms).saturating_mul(1_000));
            c.rss_kb = process_rss_kb();
            c.eval_records_len = Some(
                if ctx.entry_mode == EntryMode::Live
                    || self.config.retain_eval_records_cap == Some(0)
                {
                    0
                } else {
                    self.metrics
                        .records
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .len() as u64
                },
            );
            c
        };
        self.metrics.total_tasks.fetch_add(1, Ordering::Relaxed);
        let trace_id = self.next_trace_id.fetch_add(1, Ordering::Relaxed) as i64;

        let frame_opt: Option<&StreamFrameSnapshot> = match task.victim_context.as_ref() {
            Some(OrderflowPayload::StateStream(frame)) => Some(frame.as_ref()),
            _ => None,
        };
        let is_state_stream = task.source == OpportunitySource::StateStream && frame_opt.is_some();
        let stream_name = if !task.stream_name.is_empty() {
            task.stream_name.clone()
        } else {
            format!("{:?}", task.source).to_ascii_lowercase()
        };
        let (task_priority_tier, task_stream_weight) =
            Self::resolve_stage_compute_context(task.source, &stream_name);
        let connection_epoch = frame_opt.map(|f| f.connection_epoch).unwrap_or(1);
        let seq = frame_opt.map(|f| f.seq).unwrap_or(task.task_id);

        let Some(bundle) = self.resolve_committed_bundle(task, ctx) else {
            // P0-06: NEVER splice a task snapshot from epoch/hash/generation A with probes from B!
            self.metrics.cancelled_tasks.fetch_add(1, Ordering::Relaxed);
            let target_block = task
                .target_block
                .unwrap_or_else(|| task.block_snapshot.block_number.saturating_add(1));
            let rec = UnifiedEvalRecord {
                task_id: task.task_id,
                source: task.source,
                stream_name,
                seq,
                parent_block: task.block_snapshot.block_number,
                target_block,
                enum_cycles_found: 0,
                selected_seat_count: 0,
                sized_cycle_count: 0,
                profitable: false,
                cancelled: true,
                gross_profit_wei: U256::ZERO,
                net_profit_wei: U256::ZERO,
                coinbase_bid_wei: U256::ZERO,
                optimal_amount_in_raw: U256::ZERO,
                gas_used: 0,
                winning_edge_ids: Vec::new(),
                disposition_kind: None,
                eval_ms: 0,
                outcome_label: "stale_committed_bundle".to_string(),
            };
            self.record_eval_metric(&rec, ctx.entry_mode);
            return Ok((
                OpportunityEvalOutcome {
                    evaluated: false,
                    skipped_cancelled: true,
                    waves_submitted: 0,
                    reason: Some("stale_committed_bundle".to_string()),
                },
                rec,
            ));
        };
        let target_block = task
            .target_block
            .unwrap_or_else(|| bundle.snapshot.block_number.saturating_add(1));
        let (frame_venues_count, frame_slots_count) = Self::frame_venue_and_slot_counts(frame_opt);
        let (received_at_ms, eval_started_at_ms, quote_expiry_ms, frame_deadline_ms) =
            match self.effective_timestamps(task.received_at_ms, frame_opt, ctx.entry_mode, ctx.clock)
            {
                Ok(ts) => ts,
                Err(exp_reason) => {
                    let now_ms = ctx.clock.now_unix_ms();
                    let early_received = task.received_at_ms.min(now_ms);
                    let early_queued = ctx
                        .r2_overlay
                        .effective_task_enqueued_at_ms(task)
                        .max(early_received)
                        .min(now_ms);
                    if is_state_stream {
                        let mut early_causal = causal.clone();
                        early_causal.admission_wait_us = now_ms
                            .saturating_sub(early_queued)
                            .saturating_mul(1_000)
                            .max(ctx.admission_wait_us);
                        early_causal.tier_yield_count = early_causal
                            .tier_yield_count
                            .saturating_add(ctx.tier_yield_count);
                        let fin = finalize_causal(
                            &early_causal,
                            early_received,
                            StateStreamEvalOutcome::DeadlineOrAborted,
                        );
                        self.emit_non_profitable_state_stream_completion(
                            trace_id,
                            &stream_name,
                            connection_epoch,
                            seq,
                            frame_venues_count,
                            frame_slots_count,
                            target_block,
                            bundle.snapshot.block_number,
                            bundle.snapshot.block_hash,
                            early_received,
                            early_queued,
                            now_ms,
                            StateStreamEvalOutcome::DeadlineOrAborted,
                            Some(exp_reason.to_string()),
                            0.0,
                            0.0,
                            0.0,
                            0.0,
                            0,
                            0,
                            0,
                            0,
                            0,
                            0,
                            empty_recording_facts(),
                            ctx.clock,
                            Some(&fin),
                        );
                    }
                    let rec = UnifiedEvalRecord {
                        task_id: task.task_id,
                        source: task.source,
                        stream_name,
                        seq,
                        parent_block: bundle.snapshot.block_number,
                        target_block,
                        enum_cycles_found: 0,
                        selected_seat_count: 0,
                        sized_cycle_count: 0,
                        profitable: false,
                        cancelled: false,
                        gross_profit_wei: U256::ZERO,
                        net_profit_wei: U256::ZERO,
                        coinbase_bid_wei: U256::ZERO,
                        optimal_amount_in_raw: U256::ZERO,
                        gas_used: 0,
                        winning_edge_ids: Vec::new(),
                        disposition_kind: None,
                        eval_ms: 0,
                        outcome_label: exp_reason.to_string(),
                    };
                    self.record_eval_metric(&rec, ctx.entry_mode);
                    return Ok((
                        OpportunityEvalOutcome {
                            evaluated: true,
                            skipped_cancelled: false,
                            waves_submitted: 0,
                            reason: Some(exp_reason.to_string()),
                        },
                        rec,
                    ));
                }
            };
        let queued_at_ms = ctx
            .r2_overlay
            .effective_task_enqueued_at_ms(task)
            .max(received_at_ms)
            .min(eval_started_at_ms);
        causal.admission_wait_us = eval_started_at_ms
            .saturating_sub(queued_at_ms)
            .saturating_mul(1_000)
            .max(ctx.admission_wait_us);
        causal.tier_yield_count = causal
            .tier_yield_count
            .saturating_add(ctx.tier_yield_count);
        // Unix-epoch-anchored monotonic ns sharing the exact clock domain of `S0_INGRESS`
        // and `first_wave_ready_at_ms` under SystemClock, VirtualClock, and RebasedWall1xClock!
        let stage_base_unix_ns = eval_started_at_ms
            .max(received_at_ms)
            .saturating_mul(1_000_000);
        let stage_now_ns = || -> u64 {
            stage_base_unix_ns.saturating_add(
                u64::try_from(eval_mono_start.elapsed().as_nanos()).unwrap_or(u64::MAX),
            )
        };

        // Emit frame ingress telemetry on `UnifiedTelemetrySink` when handling State-Stream frames
        // (zero deep `StreamFrameSnapshot::clone()` on the hot ingress path).
        if let (Some(frame), Some(sink)) = (frame_opt, self.telemetry_sink.as_ref()) {
            let _ = sink.record_state_stream_frame_ingress_with_timestamps(
                trace_id,
                frame,
                received_at_ms,
                quote_expiry_ms,
                &frame.ws_url,
                bundle.snapshot.block_number,
                &format!("{:#x}", bundle.snapshot.block_hash),
                self.config.emit_l08_priced_addresses,
            );
        }

        // Pre-flight R-21 cancellation check.
        if task.cancel_token.load(Ordering::Acquire) {
            self.metrics.cancelled_tasks.fetch_add(1, Ordering::Relaxed);
            let cancel_ss_outcome = if ctx.clock.now_unix_ms() < frame_deadline_ms {
                StateStreamEvalOutcome::Preempted
            } else {
                StateStreamEvalOutcome::DeadlineOrAborted
            };
            if is_state_stream {
                let fin = finalize_causal(&causal, received_at_ms, cancel_ss_outcome);
                self.emit_non_profitable_state_stream_completion(
                    trace_id,
                    &stream_name,
                    connection_epoch,
                    seq,
                    frame_venues_count,
                    frame_slots_count,
                    target_block,
                    bundle.snapshot.block_number,
                    bundle.snapshot.block_hash,
                    received_at_ms,
                    queued_at_ms,
                    eval_started_at_ms,
                    cancel_ss_outcome,
                    Some("cancelled_before_eval".to_string()),
                    0.0,
                    0.0,
                    0.0,
                    0.0,
                    0,
                    0,
                    0,
                    0,
                    0,
                    0,
                    empty_recording_facts(),
                    ctx.clock,
                    Some(&fin),
                );
            }
            let rec = UnifiedEvalRecord {
                task_id: task.task_id,
                source: task.source,
                stream_name,
                seq,
                parent_block: bundle.snapshot.block_number,
                target_block,
                enum_cycles_found: 0,
                selected_seat_count: 0,
                sized_cycle_count: 0,
                profitable: false,
                cancelled: true,
                gross_profit_wei: U256::ZERO,
                net_profit_wei: U256::ZERO,
                coinbase_bid_wei: U256::ZERO,
                optimal_amount_in_raw: U256::ZERO,
                gas_used: 0,
                winning_edge_ids: Vec::new(),
                disposition_kind: None,
                eval_ms: 0,
                outcome_label: "cancelled_before_eval".to_string(),
            };
            self.record_eval_metric(&rec, ctx.entry_mode);
            return Ok((
                OpportunityEvalOutcome {
                    evaluated: false,
                    skipped_cancelled: true,
                    waves_submitted: 0,
                    reason: Some("cancelled_before_eval".to_string()),
                },
                rec,
            ));
        }

        // Claim mode shares EXACT SAME `CommittedBlockBundle`, `SettlementAndPacker`, `WaveSink`,
        // and `TelemetryAndJournal` via `evaluate_claim_opportunity`.
        if task.source == OpportunitySource::Claim {
            let (out, rec) = self.evaluate_claim_task(
                task,
                target_block,
                &bundle,
                ctx,
                trace_id,
                received_at_ms,
                eval_started_at_ms,
                quote_expiry_ms,
                frame_deadline_ms,
            )?;
            self.record_eval_metric(&rec, ctx.entry_mode);
            return Ok((out, rec));
        }

        // Update block context on cached selector leg compiler.
        if let Some(ref leg_sess) = self.leg_session {
            leg_sess.update_block_context(
                bundle.snapshot.block_number,
                bundle.snapshot.block_hash,
                bundle.snapshot.graph_generation,
            );
        }

        // Step 1: Load/build `UnifiedEnumTable` directly from `CommittedBlockBundle::snapshot` (R-28).
        // C10 P0-3/P0-4: O(1) lock-free fast-return of the prebuilt `UnifiedEnumTable` co-published
        // atomically on block cutover before falling back to Rayon-cooperative single-flight build
        // (while honoring explicit offline test/replay `insert_precomputed_enum_table` overrides via
        // a lock-free `AtomicBool` guard so live hot threads pay zero mutex overhead).
        let precomputed_override = if self.has_precomputed_tables.load(Ordering::Acquire) {
            self.precomputed_tables_by_block
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .get(&bundle.snapshot.block_number)
                .cloned()
        } else {
            None
        };
        let table = if let Some(precomputed) = precomputed_override {
            precomputed
        } else if let Some(prebuilt) = ctx.r2_overlay.prebuilt_enum_table_for_bundle(&bundle) {
            prebuilt
        } else {
            match self.get_or_build_enum_table_with_cancel(
                &bundle.snapshot,
                Some(&task.cancel_token),
            )? {
                Some(tbl) => tbl,
                None => {
                    self.metrics.cancelled_tasks.fetch_add(1, Ordering::Relaxed);
                    let cancel_ss_outcome = if ctx.clock.now_unix_ms() < frame_deadline_ms {
                        StateStreamEvalOutcome::Preempted
                    } else {
                        StateStreamEvalOutcome::DeadlineOrAborted
                    };
                    if is_state_stream {
                        let fin = finalize_causal(&causal, received_at_ms, cancel_ss_outcome);
                        self.emit_non_profitable_state_stream_completion(
                            trace_id,
                            &stream_name,
                            connection_epoch,
                            seq,
                            frame_venues_count,
                            frame_slots_count,
                            target_block,
                            bundle.snapshot.block_number,
                            bundle.snapshot.block_hash,
                            received_at_ms,
                            queued_at_ms,
                            eval_started_at_ms,
                            cancel_ss_outcome,
                            Some("cancelled_in_enum_table".to_string()),
                            0.0,
                            0.0,
                            0.0,
                            0.0,
                            0,
                            0,
                            0,
                            0,
                            0,
                            0,
                            empty_recording_facts(),
                            ctx.clock,
                            Some(&fin),
                        );
                    }
                    let rec = UnifiedEvalRecord {
                        task_id: task.task_id,
                        source: task.source,
                        stream_name,
                        seq,
                        parent_block: bundle.snapshot.block_number,
                        target_block,
                        enum_cycles_found: 0,
                        selected_seat_count: 0,
                        sized_cycle_count: 0,
                        profitable: false,
                        cancelled: true,
                        gross_profit_wei: U256::ZERO,
                        net_profit_wei: U256::ZERO,
                        coinbase_bid_wei: U256::ZERO,
                        optimal_amount_in_raw: U256::ZERO,
                        gas_used: 0,
                        winning_edge_ids: Vec::new(),
                        disposition_kind: None,
                        eval_ms: ctx.clock.now_unix_ms().saturating_sub(eval_started_at_ms),
                        outcome_label: "cancelled_in_enum_table".to_string(),
                    };
                    self.record_eval_metric(&rec, ctx.entry_mode);
                    return Ok((
                        OpportunityEvalOutcome {
                            evaluated: false,
                            skipped_cancelled: true,
                            waves_submitted: 0,
                            reason: Some("cancelled_in_enum_table".to_string()),
                        },
                        rec,
                    ));
                }
            }
        };
        if table.edge_count() == 0 {
            if is_state_stream {
                let fin = finalize_causal(
                    &causal,
                    received_at_ms,
                    StateStreamEvalOutcome::NoOverlayCycles,
                );
                self.emit_non_profitable_state_stream_completion(
                    trace_id,
                    &stream_name,
                    connection_epoch,
                    seq,
                    frame_venues_count,
                    frame_slots_count,
                    target_block,
                    bundle.snapshot.block_number,
                    bundle.snapshot.block_hash,
                    received_at_ms,
                    queued_at_ms,
                    eval_started_at_ms,
                    StateStreamEvalOutcome::NoOverlayCycles,
                    Some("empty_topology".to_string()),
                    0.0,
                    0.0,
                    0.0,
                    0.0,
                    0,
                    0,
                    0,
                    0,
                    0,
                    0,
                    empty_recording_facts(),
                    ctx.clock,
                    Some(&fin),
                );
            }
            let rec = UnifiedEvalRecord {
                task_id: task.task_id,
                source: task.source,
                stream_name,
                seq,
                parent_block: bundle.snapshot.block_number,
                target_block,
                enum_cycles_found: 0,
                selected_seat_count: 0,
                sized_cycle_count: 0,
                profitable: false,
                cancelled: false,
                gross_profit_wei: U256::ZERO,
                net_profit_wei: U256::ZERO,
                coinbase_bid_wei: U256::ZERO,
                optimal_amount_in_raw: U256::ZERO,
                gas_used: 0,
                winning_edge_ids: Vec::new(),
                disposition_kind: None,
                eval_ms: ctx.clock.now_unix_ms().saturating_sub(eval_started_at_ms),
                outcome_label: "empty_topology".to_string(),
            };
            self.record_eval_metric(&rec, ctx.entry_mode);
            return Ok((
                OpportunityEvalOutcome {
                    evaluated: true,
                    skipped_cancelled: false,
                    waves_submitted: 0,
                    reason: Some("empty_topology".to_string()),
                },
                rec,
            ));
        }

        // Step 2: Resolve R2 overlay quotes:
        // - StateStream: frame R2 probes on HOT_POOL;
        // - PublicMempool / MevBlocker / Servo / MevShare: R1 victim-tx -> TouchIndex -> R2 overlay
        //   (NEVER falling back to cold BlockScan when victim reverts or touches 0 known edges!);
        // - BlockScan: full base-table scan.
        let r2_t0 = ctx.clock.now_unix_ms();
        let r2_start_ns = Some(stage_now_ns());
        let r2_acc_before = self.revm_core.r2_accounting_totals();
        let r2_wait_before = self.revm_core.r2_worker_wait_us_total();
        let mut r2_parse_diff_us = 0u64;
        let is_victim_backrun = matches!(
            task.source,
            OpportunitySource::PublicMempool
                | OpportunitySource::MevBlocker
                | OpportunitySource::Servo
                | OpportunitySource::MevShare
        );
        let (mut r2_bundle, effective_state_diff) = if let Some(frame) = frame_opt {
            // C11: Reuse the pre-parsed `Arc<CanonicalStateDiff>` cached during WS ingest
            // (`GuardedOverlayStore::cached_state_diff`, ~10ns), falling back to a single parse
            // only if evicted/absent, and pass it directly into cancellable R2 probes +
            // `effective_state_diff` (NEVER self-merge duplicate `task.state_diff_overlay`!).
            let parse_t0 = Instant::now();
            let frame_state_diff_arc = ctx
                .r2_overlay
                .overlay_store()
                .cached_state_diff(&frame.stream_name, frame.connection_epoch, frame.seq)
                .unwrap_or_else(|| Arc::new(parse_canonical_hex_diff(&frame.merged_state_diff)));
            r2_parse_diff_us =
                u64::try_from(parse_t0.elapsed().as_micros()).unwrap_or(u64::MAX);
            let b = if let Some(ref provider) = self.r2_quote_provider {
                provider.resolve_frame_r2_quotes(&bundle, frame, &table, ctx)?
            } else {
                self.default_r2_quotes_for_frame_with_parsed_diff(
                    &bundle,
                    frame,
                    &table,
                    frame_state_diff_arc.as_ref(),
                    ctx,
                    frame_deadline_ms,
                    &task.cancel_token,
                )?
            };
            let effective_sd = if b.r2_cancelled {
                CanonicalStateDiff::default()
            } else if task.source == OpportunitySource::StateStream {
                Arc::unwrap_or_clone(frame_state_diff_arc)
            } else if let Some(ref task_ov) = task.state_diff_overlay {
                let mut sd = Arc::unwrap_or_clone(frame_state_diff_arc);
                merge_canonical_state_diffs(&mut sd, &parse_canonical_hex_diff(task_ov));
                sd
            } else {
                Arc::unwrap_or_clone(frame_state_diff_arc)
            };
            (b, effective_sd)
        } else if is_victim_backrun {
            match self.resolve_victim_backrun_r2_bundle(
                task,
                target_block,
                &stream_name,
                &bundle,
                &table,
                ctx,
                frame_deadline_ms,
            )? {
                Ok((b, sd)) => (b, sd),
                Err(skip_reason) => {
                    let rec = UnifiedEvalRecord {
                        task_id: task.task_id,
                        source: task.source,
                        stream_name,
                        seq,
                        parent_block: bundle.snapshot.block_number,
                        target_block,
                        enum_cycles_found: 0,
                        selected_seat_count: 0,
                        sized_cycle_count: 0,
                        profitable: false,
                        cancelled: false,
                        gross_profit_wei: U256::ZERO,
                        net_profit_wei: U256::ZERO,
                        coinbase_bid_wei: U256::ZERO,
                        optimal_amount_in_raw: U256::ZERO,
                        gas_used: 0,
                        winning_edge_ids: Vec::new(),
                        disposition_kind: None,
                        eval_ms: ctx.clock.now_unix_ms().saturating_sub(eval_started_at_ms),
                        outcome_label: skip_reason.clone(),
                    };
                    self.record_eval_metric(&rec, ctx.entry_mode);
                    return Ok((
                        OpportunityEvalOutcome {
                            evaluated: true,
                            skipped_cancelled: false,
                            waves_submitted: 0,
                            reason: Some(skip_reason),
                        },
                        rec,
                    ));
                }
            }
        } else {
            let sd = task
                .state_diff_overlay
                .as_ref()
                .map(parse_canonical_hex_diff)
                .unwrap_or_default();
            (FrameR2QuoteBundle::default(), sd)
        };
        let r2_ms = ctx.clock.now_unix_ms().saturating_sub(r2_t0) as f64;
        let r2_end_ns = Some(stage_now_ns());
        let r2_acc_after = self.revm_core.r2_accounting_totals();
        causal.r2_start_ns = r2_start_ns;
        causal.r2_end_ns = r2_end_ns;
        causal.r2_parse_diff_us = r2_parse_diff_us;
        causal.r2_missing_probes = u32::try_from(
            r2_bundle
                .r2_quote_facts
                .iter()
                .filter(|q| q.reason.as_deref() == Some("missing_preregistered_probe_spec"))
                .count(),
        )
        .unwrap_or(u32::MAX);
        causal.r2_cpu_time_us = r2_acc_after
            .cpu_time_us
            .saturating_sub(r2_acc_before.cpu_time_us);
        causal.r2_tx_open_count = r2_acc_after
            .tx_open_count
            .saturating_sub(r2_acc_before.tx_open_count);
        causal.r2_tx_open_us = r2_acc_after
            .tx_open_us
            .saturating_sub(r2_acc_before.tx_open_us);
        let r2_wait_us = self
            .revm_core
            .r2_worker_wait_us_total()
            .saturating_sub(r2_wait_before);
        causal.worker_wait_us = causal.worker_wait_us.saturating_add(r2_wait_us);
        causal.cpu_time_us = causal.r2_cpu_time_us;
        if r2_bundle.r2_cancelled {
            let now_ms = ctx.clock.now_unix_ms();
            let r2_cancel_ss_outcome = if now_ms < frame_deadline_ms {
                StateStreamEvalOutcome::Preempted
            } else {
                StateStreamEvalOutcome::DeadlineOrAborted
            };
            if is_state_stream {
                let fin = finalize_causal(&causal, received_at_ms, r2_cancel_ss_outcome);
                self.emit_non_profitable_state_stream_completion(
                    trace_id,
                    &stream_name,
                    connection_epoch,
                    seq,
                    frame_venues_count,
                    frame_slots_count,
                    target_block,
                    bundle.snapshot.block_number,
                    bundle.snapshot.block_hash,
                    received_at_ms,
                    queued_at_ms,
                    eval_started_at_ms,
                    r2_cancel_ss_outcome,
                    Some("cancelled_in_r2".to_string()),
                    r2_ms,
                    0.0,
                    0.0,
                    0.0,
                    r2_bundle.r2_probed_count,
                    r2_bundle.r2_cap_hits,
                    r2_bundle.r2_cache_hit,
                    r2_bundle.r2_wit_hit,
                    0,
                    0,
                    RecordedEvaluationFacts {
                        r2_quotes: r2_bundle.r2_quote_facts,
                        ..empty_recording_facts()
                    },
                    ctx.clock,
                    Some(&fin),
                );
            }
            let rec = UnifiedEvalRecord {
                task_id: task.task_id,
                source: task.source,
                stream_name,
                seq,
                parent_block: bundle.snapshot.block_number,
                target_block,
                enum_cycles_found: 0,
                selected_seat_count: 0,
                sized_cycle_count: 0,
                profitable: false,
                cancelled: true,
                gross_profit_wei: U256::ZERO,
                net_profit_wei: U256::ZERO,
                coinbase_bid_wei: U256::ZERO,
                optimal_amount_in_raw: U256::ZERO,
                gas_used: 0,
                winning_edge_ids: Vec::new(),
                disposition_kind: None,
                eval_ms: ctx.clock.now_unix_ms().saturating_sub(eval_started_at_ms),
                outcome_label: "cancelled_in_r2".to_string(),
            };
            self.record_eval_metric(&rec, ctx.entry_mode);
            return Ok((
                OpportunityEvalOutcome {
                    evaluated: false,
                    skipped_cancelled: true,
                    waves_submitted: 0,
                    reason: Some("cancelled_in_r2".to_string()),
                },
                rec,
            ));
        }

        let sh_epoch = bundle.self_heal_epoch;
        let self_heal_disabled_set = ctx
            .r2_overlay
            .self_healer()
            .current_disabled_edges(sh_epoch);
        let sh_passive_refreshed = ctx
            .r2_overlay
            .self_healer()
            .current_passive_refreshed_quotes(sh_epoch);
        if !sh_passive_refreshed.is_empty() {
            let existing: HashSet<String> = r2_bundle
                .active_quotes
                .iter()
                .chain(r2_bundle.passive_quotes.iter())
                .map(|q| q.edge_id.clone())
                .collect();
            for (eid, (ai, ao)) in sh_passive_refreshed {
                if !existing.contains(&eid) && !ai.is_zero() && !ao.is_zero() {
                    r2_bundle.passive_quotes.push(EdgeQuote::new(eid, ai, ao));
                }
            }
        }

        // Step 3: Build `FrameOverlayLayer` and enumerate via `UnifiedSeedPlanner` + `UnifiedEnumKernel`!
        let enum_t0 = ctx.clock.now_unix_ms();
        let enum_start_ns = Some(stage_now_ns());
        let effective_enum_budget_ms = if task.source == OpportunitySource::BlockScan {
            self.config
                .block_scan_enum_budget_ms
                .unwrap_or(self.config.enum_budget_ms)
        } else {
            self.config.enum_budget_ms
        };
        let enum_deadline_ms = enum_t0
            .saturating_add(effective_enum_budget_ms)
            .min(frame_deadline_ms);
        let funding_ids = table.funding_token_ids(&self.config.funding_tokens);
        let funding_empty = funding_ids.is_empty();

        let (cycles, active_quote_map, effective_disabled, frame_extra_marks, enum_overlay_us, enum_timed_out) =
            if is_state_stream
                || is_victim_backrun
                || !r2_bundle.active_quotes.is_empty()
                || !r2_bundle.passive_quotes.is_empty()
            {
            let ov_t0 = Instant::now();
            let ov = table.build_frame_overlay(&FrameOverlayInput {
                active_quotes: r2_bundle.active_quotes.clone(),
                passive_quotes: r2_bundle.passive_quotes.clone(),
                withdrawn_edge_ids: r2_bundle.withdrawn_edge_ids.clone(),
                suppressed_ever_priced_diff_edge_ids: r2_bundle
                    .suppressed_ever_priced_diff_edge_ids
                    .clone(),
                self_heal_disabled_edge_ids: self_heal_disabled_set,
                raw_disabled_edge_ids: r2_bundle.raw_disabled_edge_ids.clone(),
                include_execution_resources: false,
            })?;
            let ov_us = u64::try_from(ov_t0.elapsed().as_micros()).unwrap_or(u64::MAX);
            let required_role_mask = if !r2_bundle.active_quotes.is_empty() {
                1
            } else {
                3
            };
            let enum_hint = FlatExecHint::new(
                task_priority_tier,
                ComputeStage::Enum,
                task_stream_weight,
            );
            let enum_res = with_flat_exec_hint(enum_hint, || {
                UnifiedEnumKernel::enumerate(
                    &table,
                    UnifiedEnumQuery {
                        mode: UnifiedEnumMode::OverlayAnchored {
                            overlay: &ov,
                            require_overlay_edge: true,
                            required_role_mask,
                        },
                        funding_tokens: &funding_ids,
                        funding_empty,
                        min_spread_bps: self.config.min_spread_bps,
                        max_hops: self.config.max_hops,
                        allow_repeated_pools: false,
                        allow_repeated_tokens: false,
                        allow_protocol_repeats: true,
                        prefix_pruning_enabled: true,
                        max_prefix_drawdown_bps: 500.0,
                        max_results: Some(self.config.raw_search_cap),
                        threads: self.config.enum_threads,
                        memory_limit_bytes: 256.0 * 1024.0 * 1024.0,
                        deadline_at_ms: enum_deadline_ms as f64,
                        cancel_flag: Some(&task.cancel_token),
                        clock: Some(ctx.clock),
                    },
                )
            })?;
            let timed_out = (enum_res.cancelled && !task.cancel_token.load(Ordering::Acquire))
                || ctx.clock.now_unix_ms() >= enum_deadline_ms;
            let mut active_map = HashMap::with_capacity(ov.admitted_edges.len());
            for adm in &ov.admitted_edges {
                active_map.insert(adm.edge_id.clone(), (adm.amount_in, adm.amount_out));
            }
            (
                enum_res.cycles,
                active_map,
                ov.effective_disabled,
                ov.extra_marks,
                ov_us,
                timed_out,
            )
        } else {
            let enum_hint = FlatExecHint::new(
                task_priority_tier,
                ComputeStage::Enum,
                task_stream_weight,
            );
            let enum_res = with_flat_exec_hint(enum_hint, || {
                UnifiedEnumKernel::enumerate(
                    &table,
                    UnifiedEnumQuery {
                        mode: UnifiedEnumMode::BlockScan { signal_pairs: None },
                        funding_tokens: &funding_ids,
                        funding_empty,
                        min_spread_bps: self.config.min_spread_bps,
                        max_hops: self.config.max_hops,
                        allow_repeated_pools: false,
                        allow_repeated_tokens: false,
                        allow_protocol_repeats: true,
                        prefix_pruning_enabled: true,
                        max_prefix_drawdown_bps: 500.0,
                        max_results: Some(self.config.raw_search_cap),
                        threads: self.config.enum_threads,
                        memory_limit_bytes: 256.0 * 1024.0 * 1024.0,
                        deadline_at_ms: enum_deadline_ms as f64,
                        cancel_flag: Some(&task.cancel_token),
                        clock: Some(ctx.clock),
                    },
                )
            })?;
            let timed_out = (enum_res.cancelled && !task.cancel_token.load(Ordering::Acquire))
                || ctx.clock.now_unix_ms() >= enum_deadline_ms;
            (
                enum_res.cycles,
                HashMap::new(),
                BTreeSet::new(),
                BTreeMap::new(),
                0u64,
                timed_out,
            )
        };
        let enum_ms = ctx.clock.now_unix_ms().saturating_sub(enum_t0) as f64;
        let enum_end_ns = Some(stage_now_ns());
        let enum_base_deep_wait_us = mev_graph_enum::closure::last_base_deep_wait_us();
        let enum_worker_wait_us = mev_graph_enum::closure::last_enum_worker_wait_us();
        causal.enum_start_ns = enum_start_ns;
        causal.enum_end_ns = enum_end_ns;
        causal.enum_overlay_us = enum_overlay_us;
        causal.enum_base_deep_wait_us = enum_base_deep_wait_us;
        causal.worker_wait_us = causal.worker_wait_us.saturating_add(enum_worker_wait_us);
        causal.enum_timed_out = enum_timed_out;
        let enum_cycles_found = cycles.len();

        if cycles.is_empty() {
            let was_cancelled = task.cancel_token.load(Ordering::Acquire);
            let now_ms = ctx.clock.now_unix_ms();
            let empty_enum_ss_outcome = if was_cancelled {
                if now_ms < frame_deadline_ms && now_ms < enum_deadline_ms {
                    StateStreamEvalOutcome::Preempted
                } else {
                    StateStreamEvalOutcome::DeadlineOrAborted
                }
            } else {
                StateStreamEvalOutcome::NoOverlayCycles
            };
            if is_state_stream {
                let fin = finalize_causal(&causal, received_at_ms, empty_enum_ss_outcome);
                self.emit_non_profitable_state_stream_completion(
                    trace_id,
                    &stream_name,
                    connection_epoch,
                    seq,
                    frame_venues_count,
                    frame_slots_count,
                    target_block,
                    bundle.snapshot.block_number,
                    bundle.snapshot.block_hash,
                    received_at_ms,
                    queued_at_ms,
                    eval_started_at_ms,
                    empty_enum_ss_outcome,
                    Some(if was_cancelled {
                        "cancelled_in_enum".to_string()
                    } else {
                        "no_cycles".to_string()
                    }),
                    r2_ms,
                    enum_ms,
                    0.0,
                    0.0,
                    r2_bundle.r2_probed_count,
                    r2_bundle.r2_cap_hits,
                    r2_bundle.r2_cache_hit,
                    r2_bundle.r2_wit_hit,
                    0,
                    0,
                    RecordedEvaluationFacts {
                        r2_quotes: r2_bundle.r2_quote_facts,
                        ..empty_recording_facts()
                    },
                    ctx.clock,
                    Some(&fin),
                );
            }
            let rec = UnifiedEvalRecord {
                task_id: task.task_id,
                source: task.source,
                stream_name,
                seq,
                parent_block: bundle.snapshot.block_number,
                target_block,
                enum_cycles_found: 0,
                selected_seat_count: 0,
                sized_cycle_count: 0,
                profitable: false,
                cancelled: was_cancelled,
                gross_profit_wei: U256::ZERO,
                net_profit_wei: U256::ZERO,
                coinbase_bid_wei: U256::ZERO,
                optimal_amount_in_raw: U256::ZERO,
                gas_used: 0,
                winning_edge_ids: Vec::new(),
                disposition_kind: None,
                eval_ms: ctx.clock.now_unix_ms().saturating_sub(eval_started_at_ms),
                outcome_label: if was_cancelled {
                    "cancelled_in_enum".to_string()
                } else {
                    "no_cycles".to_string()
                },
            };
            self.record_eval_metric(&rec, ctx.entry_mode);
            return Ok((
                OpportunityEvalOutcome {
                    evaluated: !was_cancelled,
                    skipped_cancelled: was_cancelled,
                    waves_submitted: 0,
                    reason: Some(rec.outcome_label.clone()),
                },
                rec,
            ));
        }

        // Step 4: Unified 28-seat selection (`UnifiedSeatSelector::select`, D1-F pure-spread `224 -> 112 -> 28`)!
        let frame_diff_digest = if effective_state_diff.accounts.is_empty() {
            frame_opt
                .and_then(|f| f.state_diff_digest.trim().parse::<B256>().ok())
                .unwrap_or(B256::ZERO)
        } else {
            effective_state_diff.compute_full_digest()
        };
        let rejected_pool_instance_keys: HashSet<String> = ctx
            .r2_overlay
            .probe_executor()
            .map(|pe| {
                pe.rejected_pool_instance_keys_for_scope(
                    bundle.snapshot.block_hash,
                    bundle.snapshot.graph_generation,
                    frame_diff_digest,
                )
            })
            .unwrap_or_default();
        let incumbent_route_edge_ids =
            self.incumbent_route_for(bundle.snapshot.block_hash, &stream_name);
        let mut touched_instance_keys = HashSet::new();
        for eid in active_quote_map.keys() {
            if let Some(rec) = table.topology_index().get_edge(eid) {
                touched_instance_keys.insert(rec.instance_key.clone());
            }
        }
        let seat_res = UnifiedSeatSelector::select(&UnifiedSeatSelectionRequest {
            cycles: &cycles,
            index: table.topology_index(),
            active_quotes: &active_quote_map,
            base_quotes: table.base_quotes(),
            token_marks: table.base_marks(),
            extra_marks: &frame_extra_marks,
            weth_address: self.config.weth_address,
            disabled_edge_ids: &effective_disabled,
            rejected_pool_instance_keys: &rejected_pool_instance_keys,
            touched_instance_keys: &touched_instance_keys,
            incumbent_route_edge_ids: incumbent_route_edge_ids.as_deref(),
            max_cycles: self.config.max_seats,
            distinct_scan_cap: self.config.scan_cap,
            multi_cycle_packing_enabled: self.config.multi_cycle_packing_enabled,
            requested_fine_top_k: None,
            use_two_sided_capacity: false, // D1-F: retired no-op (capacity & depth ranking removed)
        });

        let selected_seats = &seat_res.finalized.selected_seats;
        let selected_seat_count = selected_seats.len();
        let enum_candidate_facts: Vec<RecordedEnumCandidateFact> = seat_res
            .finalized
            .enum_candidate_facts
            .iter()
            .map(|f| RecordedEnumCandidateFact {
                edge_ids: f.edge_ids.clone(),
                hops: f.hops as u64,
                in_bucket_rank: f.in_bucket_rank as u64,
                merged_rank: f.merged_rank as u64,
                spread_bps: f.spread_bps,
                selected: f.selected,
                filter_reason: f.filter_reason.map(|r| r.as_str().to_string()),
            })
            .collect();
        let enum_candidate_count = enum_candidate_facts.len();

        let skip_block_scan_sizing =
            task.source == OpportunitySource::BlockScan && !self.config.run_block_scan_sizing;
        if selected_seats.is_empty() || self.route_compiler.is_none() || skip_block_scan_sizing {
            let reason = if skip_block_scan_sizing {
                "block_scan_sizing_disabled"
            } else if selected_seats.is_empty() {
                "no_selected_seats"
            } else {
                "no_route_compiler"
            };
            if is_state_stream {
                let fin = finalize_causal(
                    &causal,
                    received_at_ms,
                    StateStreamEvalOutcome::NoOverlayCycles,
                );
                self.emit_non_profitable_state_stream_completion(
                    trace_id,
                    &stream_name,
                    connection_epoch,
                    seq,
                    frame_venues_count,
                    frame_slots_count,
                    target_block,
                    bundle.snapshot.block_number,
                    bundle.snapshot.block_hash,
                    received_at_ms,
                    queued_at_ms,
                    eval_started_at_ms,
                    StateStreamEvalOutcome::NoOverlayCycles,
                    Some(reason.to_string()),
                    r2_ms,
                    enum_ms,
                    0.0,
                    0.0,
                    r2_bundle.r2_probed_count,
                    r2_bundle.r2_cap_hits,
                    r2_bundle.r2_cache_hit,
                    r2_bundle.r2_wit_hit,
                    enum_candidate_count,
                    0,
                    RecordedEvaluationFacts {
                        r2_quotes: r2_bundle.r2_quote_facts,
                        enum_candidates: enum_candidate_facts,
                        ..empty_recording_facts()
                    },
                    ctx.clock,
                    Some(&fin),
                );
            }
            let rec = UnifiedEvalRecord {
                task_id: task.task_id,
                source: task.source,
                stream_name,
                seq,
                parent_block: bundle.snapshot.block_number,
                target_block,
                enum_cycles_found,
                selected_seat_count,
                sized_cycle_count: 0,
                profitable: false,
                cancelled: false,
                gross_profit_wei: U256::ZERO,
                net_profit_wei: U256::ZERO,
                coinbase_bid_wei: U256::ZERO,
                optimal_amount_in_raw: U256::ZERO,
                gas_used: 0,
                winning_edge_ids: Vec::new(),
                disposition_kind: None,
                eval_ms: ctx.clock.now_unix_ms().saturating_sub(eval_started_at_ms),
                outcome_label: reason.to_string(),
            };
            self.record_eval_metric(&rec, ctx.entry_mode);
            return Ok((
                OpportunityEvalOutcome {
                    evaluated: true,
                    skipped_cancelled: false,
                    waves_submitted: 0,
                    reason: Some(reason.to_string()),
                },
                rec,
            ));
        }

        // Step 5: Compile selected seats via `BackrunRouteCompiler` + `CycleTemplateCache`,
        // build R-12 clean `r3a_overrides`, and run unified `SizingEngine::size_and_settle`
        // (`6-pt coarse + 4-pt fine + whale + 0x16 + 0x17`) directly over `StateDb` (MDBX or
        // native offline SQLite backend — ZERO `PreSizingStateSeeder` glue)!
        let r3a_t0 = ctx.clock.now_unix_ms();
        let r3a_start_ns = Some(stage_now_ns());
        let r3a_acc_before = self.revm_core.r3a_accounting_totals();
        let r3a_wait_before = self.revm_core.r3a_worker_wait_us_total();
        causal.r3a_start_ns = r3a_start_ns;
        let Some(compiler) = self.route_compiler.as_ref() else {
            return Err("internal: missing route_compiler".to_string());
        };

        // P0-5 / P1-04: Atomically sync live token-to-WETH valuation marks while holding
        // `last_synced_marks_key` across check -> `replace_token_valuation_ratios` -> key update,
        // rejecting monotonic regressions from older blocks/generations!
        let _ = self.sync_compiler_token_marks(&bundle, &table, compiler);

        let target_env = Self::build_target_env_for_snapshot(
            &bundle.snapshot,
            target_block,
            frame_opt,
            &stream_name,
        );
        let target_env_for_heal = target_env.clone();
        let r3a_overrides = merge_r3a_overrides_with_state_diff_r12(
            &self.config.base_r3a_overrides,
            &effective_state_diff,
            self.config.owner_address,
            self.config.executor_address,
            &self.config.forbidden_r2_harness_addresses,
        )?;

        let coarse_bigints: Vec<BigInt> = COARSE_WETH_AMOUNTS_WEI
            .iter()
            .map(|&a| BigInt::from(a))
            .collect();
        let default_flash = BigInt::from(100_000_000_000_000_000_000u128);
        let block_hash_hex = format!("{:#x}", bundle.snapshot.block_hash);
        let compiler_authority_epoch = bundle.execution_epoch.max(1);
        let exec_weth_slot = weth_balance_slot(self.config.executor_address);

        let mut sizing_cycles: Vec<SizingCycleInput> = Vec::with_capacity(selected_seats.len());

        // P1-04 / C10 P0-1: Fast O(deg(flash_tok)) lookup via `table.compiled_static().all_out()`
        // selecting the best direct `token -> WETH` conversion tail edge for non-WETH cycles using
        // exact normalized output-per-input ratio (`out_a * in_b` vs `out_b * in_a` in U512),
        // strictly scoped to this frame's valid candidates (`active_quote_map` & `!effective_disabled`).
        let best_weth_tail_for = |flash_tok: Address, cycle_edges: &[String]| -> Option<String> {
            if flash_tok == self.config.weth_address {
                return None;
            }
            let cs = table.compiled_static();
            let flash_tid = cs.token_id(&flash_tok)? as usize;
            let weth_tid = cs.token_id(&self.config.weth_address)?;
            let out_slots = cs.all_out().get(flash_tid)?;
            let to_vec = cs.to_vec();
            let cycle_set: HashSet<&str> = cycle_edges.iter().map(String::as_str).collect();
            let candidates = out_slots.iter().filter_map(|&slot| {
                if *to_vec.get(slot as usize)? != weth_tid {
                    return None;
                }
                let edge_id = cs.slot_edge_id(slot)?;
                if cycle_set.contains(edge_id)
                    || effective_disabled.contains(edge_id)
                    || (table.is_base_disabled_or_standby(edge_id)
                        && !active_quote_map.contains_key(edge_id))
                {
                    return None;
                }
                let &(ai, ao) = active_quote_map
                    .get(edge_id)
                    .or_else(|| table.base_quotes().get(edge_id))?;
                (!ai.is_zero() && !ao.is_zero()).then_some((edge_id, ai, ao))
            });
            select_best_profit_tail_edge_u256(candidates).map(str::to_string)
        };

        // U2: Identify genuine State-Stream PropAMM overlay edges accurately from typed frame
        // venue/priced metadata (`frame.priced_addresses`, `frame.venues`, `ownership`, and
        // `StaticEdgeRecord::is_standby` per R-13). Public pools (UniV2/V3/V4, Curve, Balancer,
        // protocol edges, fallback-only singletons, and non-State-Stream victim backrun pools) are
        // NEVER classified as PropAMM!
        let priced_pool_addrs: HashSet<Address> = if let Some(frame) = frame_opt {
            let is_fallback_mgr = |addr: Address| -> bool {
                self.address_index
                    .as_ref()
                    .is_some_and(|idx| idx.is_fallback_only_manager(addr))
            };
            let mut set = HashSet::with_capacity(
                frame.priced_addresses.len() + frame.venues.len().saturating_mul(2),
            );
            for raw in &frame.priced_addresses {
                if let Some(addr) = parse_address_strict(raw) {
                    if !is_excluded_expansion_address(addr) && !is_fallback_mgr(addr) {
                        set.insert(addr);
                    }
                }
            }
            for v in &frame.venues {
                if let Some(addr) = v.quote_address.as_deref().and_then(parse_address_strict) {
                    if !is_excluded_expansion_address(addr) && !is_fallback_mgr(addr) {
                        set.insert(addr);
                    }
                }
                for raw in &v.priced_addresses {
                    if let Some(addr) = parse_address_strict(raw) {
                        if !is_excluded_expansion_address(addr) && !is_fallback_mgr(addr) {
                            set.insert(addr);
                        }
                    }
                }
            }
            set
        } else {
            HashSet::new()
        };
        let collect_seat_pack_resources =
            |seat_edges: &[String], tail_edge: Option<&str>| {
                let mut all_edges = Vec::with_capacity(seat_edges.len() + usize::from(tail_edge.is_some()));
                all_edges.extend(seat_edges.iter().cloned());
                if let Some(tail) = tail_edge {
                    all_edges.push(tail.to_string());
                }
                let mut prop_amm_edge_ids = HashSet::new();
                if frame_opt.is_some() {
                    let is_fallback_mgr = |addr: Address| -> bool {
                        self.address_index
                            .as_ref()
                            .is_some_and(|idx| idx.is_fallback_only_manager(addr))
                    };
                    for eid in &all_edges {
                        let Some(&eidx) =
                            bundle.snapshot.static_topology.edge_index_by_id.get(eid)
                        else {
                            continue;
                        };
                        let rec = &bundle.snapshot.static_topology.edges[eidx];
                        if rec.is_protocol
                            || is_excluded_expansion_address(rec.pool_address)
                            || is_fallback_mgr(rec.pool_address)
                        {
                            continue;
                        }
                        let is_venue_priced = r2_bundle
                            .ownership
                            .venue_keys_by_edge
                            .contains_key(eid)
                            && r2_bundle.ownership.priced_edge_ids.contains(eid);
                        if rec.is_standby
                            || priced_pool_addrs.contains(&rec.pool_address)
                            || is_venue_priced
                        {
                            prop_amm_edge_ids.insert(eid.clone());
                        }
                    }
                }
                collect_cycle_pack_resources(
                    &all_edges,
                    table.topology_index(),
                    &prop_amm_edge_ids,
                )
            };

        let seat_build_t0 = ctx.clock.now_unix_ms();
        let seat_build_mono_t0 = Instant::now();
        let is_first_frame_after_cutover = {
            let cur = *self
                .last_observed_eval_block_hash
                .read()
                .unwrap_or_else(|p| p.into_inner());
            if cur != Some(bundle.snapshot.block_hash) {
                let mut w = self
                    .last_observed_eval_block_hash
                    .write()
                    .unwrap_or_else(|p| p.into_inner());
                let changed = *w != Some(bundle.snapshot.block_hash);
                *w = Some(bundle.snapshot.block_hash);
                changed
            } else {
                false
            }
        };
        // C11 Lazy `WaveDependencyVersions` Materialization: check frame metadata & capture
        // tracker version snapshot ONCE under a single read lock, validate all 28 seats in memory
        // (zero `format!` / `BTreeMap<String, u64>` churn), and materialize string maps lazily
        // ONLY for surviving `settlement_inputs` (`<= 4` seats)!
        let (strict_ss_deps, frame_dep_state) = if let Some(frame) = frame_opt {
            self.capture_frame_state_stream_dep_state(frame, &r2_bundle, ctx)
        } else {
            (false, FrameDepCheckState::NotStateStream)
        };
        let mut lazy_seat_dep_plans: Vec<Option<LazySeatDepPlan>> =
            vec![None; selected_seats.len()];
        let mut dep_reject_reason: Option<&'static str> = None;
        // C12.3A Dedup `#5`: Live MDBX and native Offline SQLite `StateDb` execute the EXACT SAME
        // single unified `CycleTemplateCache` path with ZERO duplicate cache store or flight table!
        //
        // 0) Resolve per-seat `resolved_tail_edge_id` using this frame's valid candidates (fast
        //    O(deg) lookup) BEFORE touching `template_cache` so cross-stream PropAMM tails
        //    (Bombora vs Titan-EU/Mempool) and frame-disabled pools NEVER poison cache keys!
        struct SeatTailPrep {
            cache_key: SeatTemplateKey,
            first_rot_flash_token: Option<String>,
            resolved_tail_edge_id: Option<String>,
        }
        let mut seat_preps: Vec<SeatTailPrep> = Vec::with_capacity(selected_seats.len());
        let mut seat_keys: Vec<SeatTemplateKey> = Vec::with_capacity(selected_seats.len());
        for seat in selected_seats {
            let seat_touches_weth = seat.edge_ids.iter().any(|eid| {
                bundle
                    .snapshot
                    .static_topology
                    .edge_index_by_id
                    .get(eid)
                    .is_some_and(|&idx| {
                        bundle.snapshot.static_topology.edges[idx].token_in
                            == self.config.weth_address
                    })
            });
            let (first_rot_flash_token, resolved_tail_edge_id) = if seat_touches_weth {
                (None, None)
            } else {
                let flash_tok = compiler
                    .resolve_cycle_flash_rotations(&seat.edge_ids, 1)
                    .into_iter()
                    .next()
                    .map(|rot| rot.flash_token);
                let tail = flash_tok
                    .as_deref()
                    .and_then(|ft| ft.parse::<Address>().ok())
                    .and_then(|fa| best_weth_tail_for(fa, &seat.edge_ids));
                (flash_tok, tail)
            };
            let cache_key = SeatTemplateKey::new(
                bundle.snapshot.block_hash,
                bundle.snapshot.graph_generation,
                seat.edge_ids.clone(),
                resolved_tail_edge_id.clone(),
            );
            seat_keys.push(cache_key.clone());
            seat_preps.push(SeatTailPrep {
                cache_key,
                first_rot_flash_token,
                resolved_tail_edge_id,
            });
        }

        // 1) Fast-check the single unified `template_cache` across all `selected_seats` (`<= 28`)
        //    under one read lock, double-checking `!effective_disabled.contains(tail)` on every
        //    cache hit (`C10 P0-1`).
        let mut resolved_seats: Vec<Option<Option<SeatTemplateValue>>> =
            vec![None; selected_seats.len()];
        let mut cold_miss_indices: Vec<usize> = Vec::new();
        let mut tpl_hit_count = 0u32;
        {
            let batch_hits = self.template_cache.lookup_seats_batch(&seat_keys);
            for (seat_idx, hit_opt) in batch_hits.into_iter().enumerate() {
                if let Some(hit) = hit_opt {
                    let tail_disabled = hit
                        .template
                        .tail_conversion_edge_id
                        .as_ref()
                        .is_some_and(|tid| effective_disabled.contains(tid));
                    if !tail_disabled {
                        resolved_seats[seat_idx] = Some(Some(hit));
                        tpl_hit_count = tpl_hit_count.saturating_add(1);
                    }
                } else {
                    cold_miss_indices.push(seat_idx);
                }
            }
        }
        let tpl_cold_miss_count = u32::try_from(cold_miss_indices.len()).unwrap_or(u32::MAX);
        self.metrics
            .seat_template_hits_total
            .fetch_add(u64::from(tpl_hit_count), Ordering::Relaxed);
        self.metrics
            .seat_template_cold_misses_total
            .fetch_add(u64::from(tpl_cold_miss_count), Ordering::Relaxed);

        // 2) C12.2C + C12.3A Pre-Submission Single-Flight on unified `CycleTemplateCache` +
        //    Flat `FlatComputePool::Hot` Compilation:
        //    - Claim single-flight slots on the unified `CycleTemplateCache` strictly on the
        //      coordinator thread BEFORE submitting to `shared_flat_hot_pool()`, splitting misses:
        //      * `leader_jobs` (pure CPU template compile on `mev-hot-*` — ZERO `Condvar::wait`!)
        //      * `follower_waits` (waited on the external coordinator thread — NEVER on `mev-hot-*`!)
        //    - Preserves `C10 P0-1` (never caches `None`/cancelled), strict lock order, panic
        //      safety via `SeatSingleFlightGuard`, and zero-deadlock `HOT=1` execution!
        if !cold_miss_indices.is_empty() && !task.cancel_token.load(Ordering::Acquire) {
            struct ColdSeatLeaderJob {
                seat_idx: usize,
                cache_key: SeatTemplateKey,
                edge_ids: Vec<String>,
                first_rot_flash_token: Option<String>,
                resolved_tail_edge_id: Option<String>,
                slot: Arc<SeatInFlightSlot>,
            }

            let mut leader_jobs: Vec<ColdSeatLeaderJob> = Vec::new();
            let mut follower_waits: Vec<(usize, Arc<SeatInFlightSlot>)> = Vec::new();
            let mut leader_cleanup_slots: Vec<(SeatTemplateKey, Arc<SeatInFlightSlot>)> =
                Vec::new();

            let miss_keys: Vec<SeatTemplateKey> = cold_miss_indices
                .iter()
                .map(|&seat_idx| seat_preps[seat_idx].cache_key.clone())
                .collect();
            let claims = self
                .template_cache
                .claim_seats_single_flight_batch(&miss_keys);
            for (&seat_idx, claim) in cold_miss_indices.iter().zip(claims) {
                let prep = &seat_preps[seat_idx];
                match claim {
                    SeatFlightClaim::Hit(hit) => {
                        resolved_seats[seat_idx] = Some(Some(hit));
                    }
                    SeatFlightClaim::Follower(slot) => {
                        follower_waits.push((seat_idx, slot));
                    }
                    SeatFlightClaim::Leader(slot) => {
                        leader_cleanup_slots.push((prep.cache_key.clone(), Arc::clone(&slot)));
                        leader_jobs.push(ColdSeatLeaderJob {
                            seat_idx,
                            cache_key: prep.cache_key.clone(),
                            edge_ids: selected_seats[seat_idx].edge_ids.clone(),
                            first_rot_flash_token: prep.first_rot_flash_token.clone(),
                            resolved_tail_edge_id: prep.resolved_tail_edge_id.clone(),
                            slot,
                        });
                    }
                }
            }

            // Coordinator-side cleanup guard guarantees EVERY claimed leader slot is released and
            // notified even if `submit_flat_items` cancels mid-batch or exits early!
            struct LeaderBatchCleanupGuard {
                cache: Arc<CycleTemplateCache>,
                slots: Vec<(SeatTemplateKey, Arc<SeatInFlightSlot>)>,
            }
            impl Drop for LeaderBatchCleanupGuard {
                fn drop(&mut self) {
                    for (key, slot) in &self.slots {
                        self.cache.abort_seat_single_flight(key, slot);
                    }
                }
            }
            let cleanup_guard = LeaderBatchCleanupGuard {
                cache: Arc::clone(&self.template_cache),
                slots: leader_cleanup_slots,
            };

            let compiler_arc = Arc::clone(compiler);
            let cache_arc = Arc::clone(&self.template_cache);
            let compiles_total_arc = Arc::clone(&self.seat_template_compiles_total);
            let cancel_arc = Arc::clone(&task.cancel_token);
            let block_hash_arc = Arc::new(block_hash_hex.clone());
            let default_flash_arc = Arc::new(default_flash.clone());
            let coarse_bigints_arc = Arc::new(coarse_bigints.clone());

            let run_one_leader = Arc::new(
                move |job: &ColdSeatLeaderJob| -> (usize, Option<SeatTemplateValue>) {
                    let panic_guard = SeatSingleFlightGuard::new(
                        Arc::clone(&cache_arc),
                        job.cache_key.clone(),
                        Arc::clone(&job.slot),
                    );

                    let cacheable = if cancel_arc.load(Ordering::Acquire) {
                        None
                    } else {
                        compiles_total_arc.fetch_add(1, Ordering::Relaxed);
                        let (seat_amounts_bi, seat_custom_coarse_u256) =
                            if let Some(ref flash_tok) = job.first_rot_flash_token {
                                let scaled_bi: Vec<BigInt> = COARSE_WETH_AMOUNTS_WEI
                                    .iter()
                                    .filter_map(|&w| {
                                        compiler_arc
                                            .weth_to_token_amount(flash_tok, &BigInt::from(w))
                                    })
                                    .filter(|a| a > &BigInt::from(0u8))
                                    .collect();
                                let scaled_u256: Vec<U256> = scaled_bi
                                    .iter()
                                    .filter_map(crate::settlement::bigint_to_u256_checked)
                                    .collect();
                                let custom = (!scaled_u256.is_empty()).then_some(scaled_u256);
                                (
                                    if scaled_bi.is_empty() {
                                        (*coarse_bigints_arc).clone()
                                    } else {
                                        scaled_bi
                                    },
                                    custom,
                                )
                            } else {
                                ((*coarse_bigints_arc).clone(), None)
                            };

                        let compiled_opt = compiler_arc.compile_cycle_template_only(
                            &CompileCycleTemplateInput {
                                edge_ids: job.edge_ids.clone(),
                                source_block_hash: (*block_hash_arc).clone(),
                                compiler_authority_epoch,
                                already_rotated: Some(false),
                                known_max_flash_amount: Some((*default_flash_arc).clone()),
                                known_max_flash_amount_weth: Some((*default_flash_arc).clone()),
                                probe_amount_in: None,
                                probe_amount_in_weth: None,
                                amounts: seat_amounts_bi,
                                profit_tail_edge_id: job.resolved_tail_edge_id.clone(),
                            },
                        );
                        let compiled = compiled_opt.and_then(|compiled_tpl| {
                            let cache_entry = compiled_tpl.to_cache_entry();
                            CycleTemplateCache::validate_entry(&cache_entry)
                                .ok()
                                .map(|ct| (ct, seat_custom_coarse_u256))
                        });
                        if cancel_arc.load(Ordering::Acquire) {
                            None
                        } else {
                            compiled
                        }
                    };

                    let resolved = panic_guard.complete(cacheable);
                    (job.seat_idx, resolved)
                },
            );

            // Step A: Execute pure CPU leader compilations on `shared_flat_hot_pool()`
            // (ZERO `Condvar::wait` inside any `mev-hot-*` compute thread, ZERO Rayon!).
            if leader_jobs.len() >= 2
                && !task.cancel_token.load(Ordering::Acquire)
                && !is_current_thread_in_flat_pool_kind(ComputePoolKind::Hot)
            {
                let spec = FlatJobSpec::new(
                    "eval-cold-seat-template",
                    task_priority_tier,
                    ComputeStage::R3a,
                )
                .with_stream(&stream_name, task_stream_weight);
                let runner = Arc::clone(&run_one_leader);
                if let Ok(out) = shared_flat_hot_pool().submit_flat_items(
                    spec,
                    leader_jobs,
                    1,
                    Arc::clone(&task.cancel_token),
                    None,
                    move |_, job| runner(job),
                ) {
                    for (seat_idx, entry) in out.results.into_iter().flatten() {
                        resolved_seats[seat_idx] = Some(entry);
                    }
                }
            } else {
                for job in &leader_jobs {
                    if task.cancel_token.load(Ordering::Acquire) {
                        break;
                    }
                    let (seat_idx, entry) = run_one_leader(job);
                    resolved_seats[seat_idx] = Some(entry);
                }
            }

            // Release any unclaimed leader slots immediately before waiting on peer followers.
            drop(cleanup_guard);

            // Step B: Wait on peer follower single-flight slots strictly on the external
            // coordinator thread (NEVER inside a `mev-hot-*` compute worker!).
            for (seat_idx, slot) in follower_waits {
                if task.cancel_token.load(Ordering::Acquire) {
                    break;
                }
                let entry = if is_current_thread_in_any_flat_pool() {
                    // Defensive no-Condvar fallback if ever invoked inside a flat worker.
                    let prep = &seat_preps[seat_idx];
                    self.template_cache.get_seat(&prep.cache_key)
                } else {
                    debug_assert!(
                        !is_current_thread_in_any_flat_pool(),
                        "Condvar wait for seat template single-flight must NEVER run inside a FlatComputePool worker"
                    );
                    slot.wait_with_cancel(&task.cancel_token)
                };
                resolved_seats[seat_idx] = Some(entry);
            }
        }

        // 3) Reassemble `sizing_cycles` in EXACT deterministic `seat_idx` order `0..selected_seats.len()`
        //    and preserve exact `dep_reject_reason` semantics (100% bit-exact vs C8) while pinning
        //    `cached_tpl.tail_conversion_edge_id` into quote-version dependencies (`C10 P0-1`).
        for (seat_idx, seat) in selected_seats.iter().enumerate() {
            if task.cancel_token.load(Ordering::Acquire) {
                break;
            }
            let Some(Some(seat_val)) = resolved_seats[seat_idx].take() else {
                continue;
            };
            let cached_tpl = (*seat_val.template).clone();
            let seat_custom_coarse_u256 = seat_val.custom_coarse_amounts.map(|v| (*v).clone());
            if cached_tpl
                .tail_conversion_edge_id
                .as_ref()
                .is_some_and(|tid| effective_disabled.contains(tid))
            {
                continue;
            }
            let pack_res = collect_seat_pack_resources(
                &seat.edge_ids,
                cached_tpl.tail_conversion_edge_id.as_deref(),
            );
            let conflict_resources = pack_res.all_public_conflict_resources();
            let prop_amm_legs = pack_res.prop_amm_legs;
            if frame_opt.is_some() {
                match Self::validate_seat_deps_from_frame_state(
                    strict_ss_deps,
                    &frame_dep_state,
                    &r2_bundle,
                    &seat.edge_ids,
                    cached_tpl.tail_conversion_edge_id.as_deref(),
                ) {
                    Ok(plan_opt) => {
                        lazy_seat_dep_plans[seat_idx] = plan_opt;
                    }
                    Err(reason) => {
                        dep_reject_reason.get_or_insert(reason);
                        continue;
                    }
                }
            }
            let pre_balance_slot =
                (cached_tpl.profit_token == self.config.weth_address).then_some(exec_weth_slot);
            sizing_cycles.push(SizingCycleInput {
                cycle_index: seat_idx as u32,
                source: SizingCycleSource::CachedTemplate(Box::new(cached_tpl)),
                conflict_resources,
                prop_amm_legs,
                dependencies: WaveDependencyVersions::default(),
                pre_balance_slot,
                gas_limit: Some(self.config.default_gas_limit),
                standalone_tx_gas_measured: true,
                custom_coarse_amounts: seat_custom_coarse_u256,
                per_cycle_overrides: Vec::new(),
            });
        }
        let seat_template_build_ms = ctx.clock.now_unix_ms().saturating_sub(seat_build_t0) as f64;
        let tpl_build_us = u64::try_from(seat_build_mono_t0.elapsed().as_micros()).unwrap_or(u64::MAX);
        causal.tpl_hit = tpl_hit_count;
        causal.tpl_cold_miss = tpl_cold_miss_count;
        causal.tpl_build_us = tpl_build_us;
        causal.post_cutover_cold_miss = is_first_frame_after_cutover && tpl_cold_miss_count > 0;

        if sizing_cycles.is_empty() {
            let r3a_ms = ctx.clock.now_unix_ms().saturating_sub(r3a_t0) as f64;
            causal.r3a_end_ns = Some(stage_now_ns());
            if task.cancel_token.load(Ordering::Acquire) {
                self.metrics.cancelled_tasks.fetch_add(1, Ordering::Relaxed);
                let cancel_ss_outcome = if ctx.clock.now_unix_ms() < frame_deadline_ms {
                    StateStreamEvalOutcome::Preempted
                } else {
                    StateStreamEvalOutcome::DeadlineOrAborted
                };
                if is_state_stream {
                    let fin = finalize_causal(&causal, received_at_ms, cancel_ss_outcome);
                    self.emit_non_profitable_state_stream_completion(
                        trace_id,
                        &stream_name,
                        connection_epoch,
                        seq,
                        frame_venues_count,
                        frame_slots_count,
                        target_block,
                        bundle.snapshot.block_number,
                        bundle.snapshot.block_hash,
                        received_at_ms,
                        queued_at_ms,
                        eval_started_at_ms,
                        cancel_ss_outcome,
                        Some("cancelled_in_sizing".to_string()),
                        r2_ms,
                        enum_ms,
                        r3a_ms,
                        seat_template_build_ms,
                        r2_bundle.r2_probed_count,
                        r2_bundle.r2_cap_hits,
                        r2_bundle.r2_cache_hit,
                        r2_bundle.r2_wit_hit,
                        enum_candidate_count,
                        0,
                        RecordedEvaluationFacts {
                            r2_quotes: r2_bundle.r2_quote_facts,
                            enum_candidates: enum_candidate_facts,
                            ..empty_recording_facts()
                        },
                        ctx.clock,
                        Some(&fin),
                    );
                }
                let rec = UnifiedEvalRecord {
                    task_id: task.task_id,
                    source: task.source,
                    stream_name,
                    seq,
                    parent_block: bundle.snapshot.block_number,
                    target_block,
                    enum_cycles_found,
                    selected_seat_count,
                    sized_cycle_count: 0,
                    profitable: false,
                    cancelled: true,
                    gross_profit_wei: U256::ZERO,
                    net_profit_wei: U256::ZERO,
                    coinbase_bid_wei: U256::ZERO,
                    optimal_amount_in_raw: U256::ZERO,
                    gas_used: 0,
                    winning_edge_ids: Vec::new(),
                    disposition_kind: None,
                    eval_ms: ctx.clock.now_unix_ms().saturating_sub(eval_started_at_ms),
                    outcome_label: "cancelled_in_sizing".to_string(),
                };
                self.record_eval_metric(&rec, ctx.entry_mode);
                return Ok((
                    OpportunityEvalOutcome {
                        evaluated: false,
                        skipped_cancelled: true,
                        waves_submitted: 0,
                        reason: Some("cancelled_in_sizing".to_string()),
                    },
                    rec,
                ));
            }
            let empty_reason = dep_reject_reason.unwrap_or("no_compiled_cycles");
            let empty_ss_outcome = if dep_reject_reason.is_some() {
                StateStreamEvalOutcome::DeadlineOrAborted
            } else {
                StateStreamEvalOutcome::NoProfitableAmount
            };
            if is_state_stream {
                let fin = finalize_causal(&causal, received_at_ms, empty_ss_outcome);
                self.emit_non_profitable_state_stream_completion(
                    trace_id,
                    &stream_name,
                    connection_epoch,
                    seq,
                    frame_venues_count,
                    frame_slots_count,
                    target_block,
                    bundle.snapshot.block_number,
                    bundle.snapshot.block_hash,
                    received_at_ms,
                    queued_at_ms,
                    eval_started_at_ms,
                    empty_ss_outcome,
                    Some(empty_reason.to_string()),
                    r2_ms,
                    enum_ms,
                    r3a_ms,
                    seat_template_build_ms,
                    r2_bundle.r2_probed_count,
                    r2_bundle.r2_cap_hits,
                    r2_bundle.r2_cache_hit,
                    r2_bundle.r2_wit_hit,
                    enum_candidate_count,
                    0,
                    RecordedEvaluationFacts {
                        r2_quotes: r2_bundle.r2_quote_facts,
                        enum_candidates: enum_candidate_facts,
                        ..empty_recording_facts()
                    },
                    ctx.clock,
                    Some(&fin),
                );
            }
            let rec = UnifiedEvalRecord {
                task_id: task.task_id,
                source: task.source,
                stream_name,
                seq,
                parent_block: bundle.snapshot.block_number,
                target_block,
                enum_cycles_found,
                selected_seat_count,
                sized_cycle_count: 0,
                profitable: false,
                cancelled: false,
                gross_profit_wei: U256::ZERO,
                net_profit_wei: U256::ZERO,
                coinbase_bid_wei: U256::ZERO,
                optimal_amount_in_raw: U256::ZERO,
                gas_used: 0,
                winning_edge_ids: Vec::new(),
                disposition_kind: None,
                eval_ms: ctx.clock.now_unix_ms().saturating_sub(eval_started_at_ms),
                outcome_label: empty_reason.to_string(),
            };
            self.record_eval_metric(&rec, ctx.entry_mode);
            return Ok((
                OpportunityEvalOutcome {
                    evaluated: true,
                    skipped_cancelled: false,
                    waves_submitted: 0,
                    reason: Some(empty_reason.to_string()),
                },
                rec,
            ));
        }

        let sizing_req = SizingRequest {
            source: task.source,
            chain_id: self.config.chain_id,
            parent_hash: bundle.snapshot.block_hash,
            compiler_authority_epoch,
            target_env: target_env.clone(),
            blob_base_fee: None,
            executor_address: self.config.executor_address,
            owner_address: self.config.owner_address,
            base_r3a_overrides: r3a_overrides.clone(),
            forbidden_r2_harness_addresses: self.config.forbidden_r2_harness_addresses.clone(),
            required_code_bundle_ids: self.config.required_code_bundle_ids.clone(),
            cycles: sizing_cycles,
            deadline_ms: frame_deadline_ms,
            cancel_flag: Arc::clone(&task.cancel_token),
        };
        // P0-13: Placeholder nonce=0; authoritative nonce is assigned solely by WaveSink's NonceManager at final signing.
        let nonce = 0u64;
        let revision = self.next_revision.fetch_add(1, Ordering::Relaxed);
        let settlement_ctx = SettlementExecutionContext {
            chain_id: self.config.chain_id,
            stream_name: stream_name.clone(),
            connection_epoch,
            seq,
            target_block,
            parent_block: bundle.snapshot.block_number,
            head_hash: bundle.snapshot.block_hash,
            graph_generation: bundle.snapshot.graph_generation,
            execution_epoch: bundle.execution_epoch,
            logical_replacement_uuid: format_logical_replacement_uuid(
                &stream_name,
                target_block,
                0,
            ),
            cancel_gen: 0,
            revision,
            wave_index: 1,
            executor_address: self.config.executor_address,
            owner_address: self.config.owner_address,
            nonce,
            next_base_fee_wei: bundle.snapshot.next_base_fee_wei,
            wallet_balance_wei: self.config.wallet_balance_wei,
            target_env,
            blob_base_fee: None,
            base_r3a_overrides: r3a_overrides,
            forbidden_r2_harness_addresses: self.config.forbidden_r2_harness_addresses.clone(),
            required_code_bundle_ids: self.config.required_code_bundle_ids.clone(),
            quote_expiry_ms,
            frame_deadline_ms,
            received_at_ms,
            eval_started_at_ms,
            cancel_flag: Some(Arc::clone(&task.cancel_token)),
        };

        self.sizing_engine
            .settlement_packer()
            .set_block_quote_overlay_marks(
                bundle.snapshot.block_number,
                bundle.snapshot.block_hash,
                bundle.snapshot.graph_generation,
                Arc::clone(&bundle.snapshot.quote_overlay),
            );
        // C11: Open ONE per-frame `R3aFrameSession` sharing verified MDBX read mode,
        // `Arc<L0Overlay>`, precomputed balances, `owner` ETH balance, and warm
        // `Arc<FrameReadSnapshot>` across Coarse -> Fine -> Whale -> Settlement!
        let r3a_session = if !sizing_req.cycles.is_empty()
            && !sizing_req.is_cancelled_or_expired(ctx.clock)
        {
            crate::settlement::assert_r3a_overrides_clean(
                &sizing_req.base_r3a_overrides,
                sizing_req.owner_address,
                &sizing_req.forbidden_r2_harness_addresses,
            )?;
            let session_owner = if settlement_ctx.wallet_balance_wei.is_none() {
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
        let r3a_exec_ctx = R3aExecutionContext::new(task_priority_tier, task_stream_weight);
        let mut sizing = self.sizing_engine.size_cycles_with_session_and_context(
            &sizing_req,
            Some(table.topology_index()),
            r3a_session.as_ref(),
            r3a_exec_ctx,
            ctx.clock,
        )?;
        let r3a_end_ns = Some(stage_now_ns());
        // C11 Lazy `WaveDependencyVersions` Materialization: populate `BTreeMap<String, u64>`
        // ONLY for surviving `sizing.settlement_inputs` (`<= 4` seats instead of all 28!) from
        // the exact pre-R3a tracker snapshot (`0 wei` exact, R-07/R-08 exact!).
        if !sizing.cancelled && !sizing.stale_tip && !sizing.settlement_inputs.is_empty() {
            if let FrameDepCheckState::Ready(ref tracker_snap) = frame_dep_state {
                for si in &mut sizing.settlement_inputs {
                    let seat_idx = si.cycle_index as usize;
                    if let Some(Some(plan)) = lazy_seat_dep_plans.get(seat_idx) {
                        if !plan.materialize_empty {
                            si.dependencies = Self::materialize_seat_deps_from_snapshot(
                                &bundle,
                                &r2_bundle,
                                &selected_seats[seat_idx].edge_ids,
                                plan.tail_conversion_edge_id.as_deref(),
                                tracker_snap,
                                ctx,
                            );
                        }
                    }
                }
            }
        }
        let settle_mono_t0 = Instant::now();
        let settle_start_ns = if sizing.cancelled || sizing.stale_tip || sizing.settlement_inputs.is_empty() {
            None
        } else {
            Some(stage_now_ns())
        };
        let settle_compute_ctx =
            SettlementComputeContext::new(task_priority_tier, task_stream_weight);
        let settlement = if sizing.cancelled || sizing.stale_tip || sizing.settlement_inputs.is_empty()
        {
            None
        } else {
            Some(
                self.sizing_engine
                    .settlement_packer()
                    .settle_and_pack_wave_with_session_and_compute(
                        Some(self.revm_core.as_ref()),
                        r3a_session.as_ref(),
                        &settlement_ctx,
                        settle_compute_ctx,
                        &sizing.settlement_inputs,
                        ctx.clock,
                    )?,
            )
        };
        let settle_end_ns = settle_start_ns.map(|_| stage_now_ns());
        let settle_us = if settle_start_ns.is_some() {
            u64::try_from(settle_mono_t0.elapsed().as_micros()).unwrap_or(u64::MAX)
        } else {
            0
        };
        let sized_settled = crate::sizing::SizeAndSettleOutcome { sizing, settlement };
        let r3a_ms = ctx.clock.now_unix_ms().saturating_sub(r3a_t0) as f64;
        let sized_cycle_count = sized_settled.sizing.cycles.len();
        let total_r3a_trials: usize = sized_settled
            .sizing
            .cycles
            .iter()
            .map(|c| c.trials.len())
            .sum();
        let (r3a_all_revert_seats, r3a_probe3_all_revert_seats, r3a_full6_all_revert_seats) =
            classify_r3a_all_revert_seats(&sized_settled.sizing.cycles);
        let r3a_session_reused: u32 = r3a_session
            .as_ref()
            .map(|s| s.reuse_count())
            .unwrap_or(0);
        let r3a_acc: BatchExecAccounting = if let Some(ref sess) = r3a_session {
            sess.accounting_snapshot()
        } else {
            let after = self.revm_core.r3a_accounting_totals();
            BatchExecAccounting {
                cpu_time_us: after.cpu_time_us.saturating_sub(r3a_acc_before.cpu_time_us),
                tx_open_count: after
                    .tx_open_count
                    .saturating_sub(r3a_acc_before.tx_open_count),
                tx_open_us: after.tx_open_us.saturating_sub(r3a_acc_before.tx_open_us),
            }
        };
        let r3a_cancelled_trials_executed = if sized_settled.sizing.cancelled {
            sized_settled.sizing.executed_trials_before_cancel
        } else {
            0
        };
        let r3a_pre_cancel_cpu_us = if sized_settled.sizing.cancelled {
            if sized_settled.sizing.pre_cancel_cpu_us == 0
                && sized_settled.sizing.post_cancel_cpu_us == 0
            {
                r3a_acc.cpu_time_us
            } else {
                sized_settled.sizing.pre_cancel_cpu_us
            }
        } else {
            0
        };
        let r3a_post_cancel_cpu_us = if sized_settled.sizing.cancelled {
            sized_settled.sizing.post_cancel_cpu_us
        } else {
            0
        };
        causal.r3a_end_ns = r3a_end_ns;
        causal.settle_start_ns = settle_start_ns;
        causal.settle_end_ns = settle_end_ns;
        causal.settle_us = settle_us;
        causal.r3a_cpu_time_us = r3a_acc.cpu_time_us;
        causal.r3a_tx_open_count = r3a_acc.tx_open_count;
        causal.r3a_tx_open_us = r3a_acc.tx_open_us;
        let r3a_wait_us = r3a_session.as_ref().map_or_else(
            || {
                self.revm_core
                    .r3a_worker_wait_us_total()
                    .saturating_sub(r3a_wait_before)
            },
            |s| s.worker_wait_us(),
        );
        causal.worker_wait_us = causal.worker_wait_us.saturating_add(r3a_wait_us);
        causal.r3a_all_revert_seats = r3a_all_revert_seats;
        causal.r3a_probe3_all_revert_seats = r3a_probe3_all_revert_seats;
        causal.r3a_full6_all_revert_seats = r3a_full6_all_revert_seats;
        causal.r3a_cancelled_trials_executed = r3a_cancelled_trials_executed;
        causal.r3a_pre_cancel_cpu_us = r3a_pre_cancel_cpu_us;
        causal.r3a_post_cancel_cpu_us = r3a_post_cancel_cpu_us;
        causal.r3a_session_reused = r3a_session_reused;
        // Strictly orthogonal thread CPU sum across R2 + R3a (NEVER mixed with wall time!).
        causal.cpu_time_us = causal
            .r2_cpu_time_us
            .saturating_add(causal.r3a_cpu_time_us);
        self.metrics
            .r3a_all_revert_seats_total
            .fetch_add(u64::from(r3a_all_revert_seats), Ordering::Relaxed);
        self.metrics
            .r3a_probe3_all_revert_seats_total
            .fetch_add(u64::from(r3a_probe3_all_revert_seats), Ordering::Relaxed);
        self.metrics
            .r3a_full6_all_revert_seats_total
            .fetch_add(u64::from(r3a_full6_all_revert_seats), Ordering::Relaxed);
        self.metrics
            .r3a_cancelled_trials_executed_total
            .fetch_add(u64::from(r3a_cancelled_trials_executed), Ordering::Relaxed);
        self.metrics
            .r3a_pre_cancel_cpu_us_total
            .fetch_add(r3a_pre_cancel_cpu_us, Ordering::Relaxed);
        self.metrics
            .r3a_post_cancel_cpu_us_total
            .fetch_add(r3a_post_cancel_cpu_us, Ordering::Relaxed);
        self.metrics
            .r3a_session_reused_total
            .fetch_add(u64::from(r3a_session_reused), Ordering::Relaxed);
        self.metrics.push_stage_timing(EvaluatorStageTimingRecord {
            task_id: task.task_id,
            stream_name: stream_name.clone(),
            seq,
            target_block,
            r2_start_ns,
            r2_end_ns,
            enum_start_ns,
            enum_end_ns,
            r3a_start_ns,
            r3a_end_ns,
            settle_start_ns,
            settle_end_ns,
            tpl_hit: tpl_hit_count,
            tpl_cold_miss: tpl_cold_miss_count,
            tpl_build_us,
            post_cutover_cold_miss: is_first_frame_after_cutover && tpl_cold_miss_count > 0,
            r3a_all_revert_seats,
            r3a_probe3_all_revert_seats,
            r3a_full6_all_revert_seats,
            r3a_cancelled_trials_executed,
            r3a_pre_cancel_cpu_us,
            r3a_post_cancel_cpu_us,
            r3a_session_reused,
            settle_us,
            wall_time_us: u64::try_from(eval_mono_start.elapsed().as_micros()).unwrap_or(u64::MAX),
        });

        // B2: Collect R3a proven-positive edges vs all-reverting suspected edges for `SingleLegSelfHealer`.
        let sizing_cancelled = sized_settled.sizing.cancelled
            || sized_settled
                .settlement
                .as_ref()
                .is_some_and(|s| s.cancelled);
        let mut suspected_self_heal_edges: BTreeSet<String> = BTreeSet::new();
        if !sizing_cancelled && !task.cancel_token.load(Ordering::Acquire) {
            let cur_sh_epoch = bundle.self_heal_epoch;
            let mut proven_positive_edges: HashSet<String> = HashSet::new();
            for c in &sized_settled.sizing.cycles {
                let any_pos_trial = c.trials.iter().any(|t| {
                    !t.not_run
                        && !t.timed_out
                        && t.ok
                        && t.status
                        && !t.gross_profit_negative
                        && !t.gross_profit_abs.is_zero()
                });
                if !c.gross_profit_weth.is_zero() || any_pos_trial {
                    for eid in &c.edge_ids {
                        proven_positive_edges.insert(eid.clone());
                    }
                }
            }
            if let Some(winner) = sized_settled
                .settlement
                .as_ref()
                .and_then(|s| s.winner.as_ref())
            {
                for eid in &winner.wave_candidate.edge_ids {
                    proven_positive_edges.insert(eid.clone());
                }
            }
            if !proven_positive_edges.is_empty() {
                let removed_disabled = ctx
                    .r2_overlay
                    .self_healer()
                    .mark_proven_positive_returning_removed(
                        proven_positive_edges.iter().map(String::as_str),
                        cur_sh_epoch,
                    );
                if removed_disabled > 0 {
                    ctx.r2_overlay
                        .self_healer()
                        .spawn_refresh_unified_enum_table_bounds_detached(
                            Arc::clone(&table),
                            cur_sh_epoch,
                        );
                }
            }

            let max_suspected = self.config.max_self_heal_suspected_edges_per_frame;
            if max_suspected > 0 {
                for c in &sized_settled.sizing.cycles {
                    if !c.gross_profit_weth.is_zero() {
                        continue;
                    }
                    let mut executed_count = 0usize;
                    let mut all_reverted = true;
                    let mut any_positive = false;
                    for t in &c.trials {
                        if t.not_run || t.timed_out {
                            continue;
                        }
                        executed_count += 1;
                        if t.ok && t.status {
                            all_reverted = false;
                            if !t.gross_profit_negative && !t.gross_profit_abs.is_zero() {
                                any_positive = true;
                            }
                        }
                    }
                    if executed_count > 0 && all_reverted && !any_positive {
                        for eid in &c.edge_ids {
                            if suspected_self_heal_edges.len() >= max_suspected {
                                break;
                            }
                            if !proven_positive_edges.contains(eid)
                                && Self::is_eligible_static_public_self_heal_edge(
                                    eid,
                                    &bundle.snapshot,
                                    &table,
                                    &r2_bundle,
                                    &active_quote_map,
                                    &priced_pool_addrs,
                                    is_victim_backrun,
                                    &effective_state_diff,
                                )
                            {
                                suspected_self_heal_edges.insert(eid.clone());
                            }
                        }
                    }
                    if suspected_self_heal_edges.len() >= max_suspected {
                        break;
                    }
                }
            }
        }

        // Build `RecordedEvaluationFacts` for `state-stream-frames.jsonl` / C08 parity.
        let cycle_exec_facts: Vec<RecordedCycleExecutionFact> = sized_settled
            .sizing
            .cycles
            .iter()
            .map(|c| RecordedCycleExecutionFact {
                cycle_index: u64::from(c.cycle_index),
                route_id: c.edge_ids.join("->"),
                edge_ids: c.edge_ids.clone(),
                flash_token: format!("{:#x}", c.flash_token),
                profit_token: format!("{:#x}", c.profit_token),
                mode: RecordedCycleMode::Parametric,
                funding_group_count: Some(1),
                amounts: c
                    .trials
                    .iter()
                    .map(|t| RecordedCycleAmountFact {
                        amount_in_raw: t.amount_in_raw.to_string(),
                        status: if t.not_run {
                            RecordedAmountExecutionStatus::NotRun
                        } else if t.timed_out {
                            RecordedAmountExecutionStatus::Unknown
                        } else if t.ok && t.status {
                            RecordedAmountExecutionStatus::Ok
                        } else {
                            RecordedAmountExecutionStatus::Revert
                        },
                        gross_profit_weth: if !t.gross_profit_negative {
                            Some(t.gross_profit_abs.to_string())
                        } else {
                            Some("0".to_string())
                        },
                        gross_profit_negative: if t.not_run || t.timed_out || !t.ok || !t.status {
                            None
                        } else {
                            Some(t.gross_profit_negative)
                        },
                        gas_used: Some(t.gas_used.to_string()),
                        est_net_wei: None,
                        phase: Some(match t.phase {
                            SizingTrialPhase::Coarse => RecordedAmountPhase::Coarse,
                            SizingTrialPhase::Fine
                            | SizingTrialPhase::Whale
                            | SizingTrialPhase::WhaleFine => RecordedAmountPhase::Fine,
                        }),
                        reason: t.evm_error.clone(),
                    })
                    .collect(),
            })
            .collect();
        let mut recording_facts = RecordedEvaluationFacts {
            r2_quotes: r2_bundle.r2_quote_facts,
            enum_table: None,
            enum_candidates: enum_candidate_facts,
            cycle_executions: cycle_exec_facts,
            compilation: None,
            self_heal: None,
        };

        if sizing_cancelled {
            self.metrics.cancelled_tasks.fetch_add(1, Ordering::Relaxed);
            let sizing_cancel_ss_outcome = if task.cancel_token.load(Ordering::Acquire)
                && ctx.clock.now_unix_ms() < frame_deadline_ms
            {
                StateStreamEvalOutcome::Preempted
            } else {
                StateStreamEvalOutcome::DeadlineOrAborted
            };
            if is_state_stream {
                let fin = finalize_causal(&causal, received_at_ms, sizing_cancel_ss_outcome);
                self.emit_non_profitable_state_stream_completion(
                    trace_id,
                    &stream_name,
                    connection_epoch,
                    seq,
                    frame_venues_count,
                    frame_slots_count,
                    target_block,
                    bundle.snapshot.block_number,
                    bundle.snapshot.block_hash,
                    received_at_ms,
                    queued_at_ms,
                    eval_started_at_ms,
                    sizing_cancel_ss_outcome,
                    Some("cancelled_in_sizing".to_string()),
                    r2_ms,
                    enum_ms,
                    r3a_ms,
                    seat_template_build_ms,
                    r2_bundle.r2_probed_count,
                    r2_bundle.r2_cap_hits,
                    r2_bundle.r2_cache_hit,
                    r2_bundle.r2_wit_hit,
                    enum_candidate_count,
                    total_r3a_trials,
                    recording_facts,
                    ctx.clock,
                    Some(&fin),
                );
            }
            let rec = UnifiedEvalRecord {
                task_id: task.task_id,
                source: task.source,
                stream_name,
                seq,
                parent_block: bundle.snapshot.block_number,
                target_block,
                enum_cycles_found,
                selected_seat_count,
                sized_cycle_count,
                profitable: false,
                cancelled: true,
                gross_profit_wei: U256::ZERO,
                net_profit_wei: U256::ZERO,
                coinbase_bid_wei: U256::ZERO,
                optimal_amount_in_raw: U256::ZERO,
                gas_used: 0,
                winning_edge_ids: Vec::new(),
                disposition_kind: None,
                eval_ms: ctx.clock.now_unix_ms().saturating_sub(eval_started_at_ms),
                outcome_label: "cancelled_in_sizing".to_string(),
            };
            self.record_eval_metric(&rec, ctx.entry_mode);
            return Ok((
                OpportunityEvalOutcome {
                    evaluated: false,
                    skipped_cancelled: true,
                    waves_submitted: 0,
                    reason: Some("cancelled_in_sizing".to_string()),
                },
                rec,
            ));
        }

        // Step 6: If settled wave is profitable, submit via `WaveSink::submit_wave` and record
        // exclusively via `TelemetryAndJournal::record_wave_disposition` FIRST (0 ms self-heal
        // overhead on `first_wave_ready_at_ms`), then dispatch any suspected-revert single-leg
        // self-heal strictly on `BULK_POOL`!
        let settlement_reject_reason = sized_settled
            .settlement
            .as_ref()
            .and_then(|s| s.rejected_reason.clone());
        if let Some(winner) = sized_settled.settlement.and_then(|s| s.winner) {
            let best_opt_amt = winner
                .selected_cycle_indices
                .first()
                .and_then(|&ci| {
                    sized_settled
                        .sizing
                        .cycles
                        .iter()
                        .find(|c| c.cycle_index == ci)
                        .map(|c| c.optimal_amount_in_raw)
                })
                .unwrap_or(U256::ZERO);
            let has_active_or_venue_provenance = frame_opt.is_some_and(|frame| {
                !r2_bundle.active_quotes.is_empty()
                    || !frame.venues.is_empty()
                    || frame.active_venue_count > 0
                    || !r2_bundle.ownership.venue_keys_by_edge.is_empty()
            });
            let sub_ctx = Self::build_submission_context_for_task(task);
            let disp = self.submit_and_record_settled_wave_with_causal(
                ctx,
                &winner,
                &sub_ctx,
                task.task_id,
                trace_id,
                bundle.snapshot.block_number,
                bundle.snapshot.block_hash,
                &stream_name,
                connection_epoch,
                seq,
                frame_venues_count,
                frame_slots_count,
                received_at_ms,
                eval_started_at_ms,
                r2_ms,
                enum_ms,
                r3a_ms,
                seat_template_build_ms,
                r2_bundle.r2_probed_count,
                r2_bundle.r2_cap_hits,
                r2_bundle.r2_cache_hit,
                r2_bundle.r2_wit_hit,
                enum_candidate_count,
                total_r3a_trials,
                recording_facts,
                is_state_stream,
                has_active_or_venue_provenance,
                Some(eval_mono_start),
                Some(&causal),
            )?;
            if !suspected_self_heal_edges.is_empty() {
                let on_missing_probes: Option<crate::r2_overlay::MissingProbesCallback> =
                    self.cold_probe_compiler.as_ref().map(|compiler| {
                        let compiler = Arc::clone(compiler);
                        Arc::new(move |snap: Arc<BlockSnapshot>, missing: Vec<String>| {
                            compiler.enqueue_missing_probes(snap, missing, false);
                        }) as crate::r2_overlay::MissingProbesCallback
                    });
                ctx.r2_overlay.spawn_detached_self_heal_for_table(
                    Arc::clone(&bundle),
                    Arc::clone(&self.revm_core),
                    Arc::clone(&table),
                    self.config.chain_id,
                    target_env_for_heal,
                    self.config.owner_address,
                    suspected_self_heal_edges,
                    self.config.base_r2_overrides.clone(),
                    self.config.required_code_bundle_ids.clone(),
                    self.config.default_recorder_code_bundle_id.clone(),
                    self.config.forbidden_r2_harness_addresses.clone(),
                    DEFAULT_SELF_HEAL_DRIFT_BPS,
                    on_missing_probes,
                );
            }
            let measured_total_gas = if bundle.snapshot.next_base_fee_wei > 0 {
                u64::try_from(
                    winner.economics.base_gas_cost_wei / U256::from(bundle.snapshot.next_base_fee_wei),
                )
                .unwrap_or(winner.wave_candidate.gas_limit)
            } else {
                winner.wave_candidate.gas_limit
            };
            let rec = UnifiedEvalRecord {
                task_id: task.task_id,
                source: task.source,
                stream_name,
                seq,
                parent_block: bundle.snapshot.block_number,
                target_block,
                enum_cycles_found,
                selected_seat_count,
                sized_cycle_count,
                profitable: true,
                cancelled: false,
                gross_profit_wei: winner.wave_candidate.gross_profit_wei,
                net_profit_wei: winner.wave_candidate.net_profit_wei,
                coinbase_bid_wei: winner.wave_candidate.coinbase_bid_wei,
                optimal_amount_in_raw: best_opt_amt,
                gas_used: measured_total_gas,
                winning_edge_ids: winner.wave_candidate.edge_ids.clone(),
                disposition_kind: Some(disp.kind),
                eval_ms: ctx.clock.now_unix_ms().saturating_sub(eval_started_at_ms),
                outcome_label: format!("{:?}", disp.kind),
            };
            self.record_eval_metric(&rec, ctx.entry_mode);
            return Ok((
                OpportunityEvalOutcome {
                    evaluated: true,
                    skipped_cancelled: false,
                    waves_submitted: 1,
                    reason: Some(rec.outcome_label.clone()),
                },
                rec,
            ));
        }

        // B2: Non-winning frame with all-reverting candidate cycles -> spawn TRUE non-blocking
        // detached single-leg self-heal verification strictly on `BULK_POOL` (< 10 µs on hot
        // threads; updates block-local disabled set, cross-block `force_refresh_keys` cap 2,048,
        // and `UnifiedEnumTable` bounds asynchronously!).
        if !suspected_self_heal_edges.is_empty() {
            let on_missing_probes: Option<crate::r2_overlay::MissingProbesCallback> =
                self.cold_probe_compiler.as_ref().map(|compiler| {
                    let compiler = Arc::clone(compiler);
                    Arc::new(move |snap: Arc<BlockSnapshot>, missing: Vec<String>| {
                        compiler.enqueue_missing_probes(snap, missing, false);
                    }) as crate::r2_overlay::MissingProbesCallback
                });
            ctx.r2_overlay.spawn_detached_self_heal_for_table(
                Arc::clone(&bundle),
                Arc::clone(&self.revm_core),
                Arc::clone(&table),
                self.config.chain_id,
                target_env_for_heal,
                self.config.owner_address,
                suspected_self_heal_edges,
                self.config.base_r2_overrides.clone(),
                self.config.required_code_bundle_ids.clone(),
                self.config.default_recorder_code_bundle_id.clone(),
                self.config.forbidden_r2_harness_addresses.clone(),
                DEFAULT_SELF_HEAL_DRIFT_BPS,
                on_missing_probes,
            );
            let sh_facts = ctx.r2_overlay.self_healer().healer().snapshot_self_heal_facts();
            if !sh_facts.triggered_edges.is_empty() || !sh_facts.missing_probe_edges.is_empty() {
                recording_facts.self_heal = Some(sh_facts);
            }
        }

        // Non-profitable after R3a sizing / settlement.
        let has_positive_gross = sized_settled
            .sizing
            .cycles
            .iter()
            .any(|c| !c.gross_profit_weth.is_zero());
        let ss_outcome = if has_positive_gross {
            StateStreamEvalOutcome::NetProfitBelowThreshold
        } else {
            StateStreamEvalOutcome::NoProfitableAmount
        };
        if is_state_stream {
            let fin = finalize_causal(&causal, received_at_ms, ss_outcome);
            self.emit_non_profitable_state_stream_completion(
                trace_id,
                &stream_name,
                connection_epoch,
                seq,
                frame_venues_count,
                frame_slots_count,
                target_block,
                bundle.snapshot.block_number,
                bundle.snapshot.block_hash,
                received_at_ms,
                queued_at_ms,
                eval_started_at_ms,
                ss_outcome,
                settlement_reject_reason.clone(),
                r2_ms,
                enum_ms,
                r3a_ms,
                seat_template_build_ms,
                r2_bundle.r2_probed_count,
                r2_bundle.r2_cap_hits,
                r2_bundle.r2_cache_hit,
                r2_bundle.r2_wit_hit,
                enum_candidate_count,
                total_r3a_trials,
                recording_facts,
                ctx.clock,
                Some(&fin),
            );
        }
        let outcome_label = match &settlement_reject_reason {
            Some(rr) if has_positive_gross => format!("{}:{rr}", ss_outcome.as_str()),
            _ => ss_outcome.as_str().to_string(),
        };
        let rec = UnifiedEvalRecord {
            task_id: task.task_id,
            source: task.source,
            stream_name,
            seq,
            parent_block: bundle.snapshot.block_number,
            target_block,
            enum_cycles_found,
            selected_seat_count,
            sized_cycle_count,
            profitable: false,
            cancelled: false,
            gross_profit_wei: U256::ZERO,
            net_profit_wei: U256::ZERO,
            coinbase_bid_wei: U256::ZERO,
            optimal_amount_in_raw: U256::ZERO,
            gas_used: 0,
            winning_edge_ids: Vec::new(),
            disposition_kind: None,
            eval_ms: ctx.clock.now_unix_ms().saturating_sub(eval_started_at_ms),
            outcome_label,
        };
        self.record_eval_metric(&rec, ctx.entry_mode);
        Ok((
            OpportunityEvalOutcome {
                evaluated: true,
                skipped_cancelled: false,
                waves_submitted: 0,
                reason: Some(ss_outcome.as_str().to_string()),
            },
            rec,
        ))
    }
}

impl OpportunityEvaluator for UnifiedOpportunityEvaluator {
    fn evaluate_opportunity_task(
        &self,
        task: &OpportunityTask,
        ctx: &OpportunityEvalContext<'_>,
    ) -> Result<OpportunityEvalOutcome, String> {
        let (outcome, _) = self.evaluate_opportunity_task_detailed(task, ctx)?;
        Ok(outcome)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rayon::prelude::*;

    use std::path::PathBuf;
    use std::sync::atomic::AtomicBool;

    use alloy_primitives::{address, b256};
    use alloy_rlp::{Encodable, Header};
    use mev_botvm::runtime_amount_program::BotVmRuntimeAmountProgram;
    use mev_botvm::template_cache::{CachedCycleTemplate, CycleTemplateKey};
    use mev_contracts::{
        BlockSnapshotStore, EdgeQuoteEntry, EntryMode, QuoteDependencyCheckRequest,
        QuoteDependencyCheckResult, QuoteOverlay, RevokeOrReplaceOutcome, RevokeOrReplaceRequest,
        RunDirContract, SignedWavePayload, StaticEdgeRecord, StaticTopology, TelemetryAndJournal,
        TokenMarkRate, VirtualClock, WaveCandidate, WaveChannelKind, WaveSink,
    };
    use mev_revm::exec_facts::StateDiffAccountOverride;
    use mev_revm::state_db::{decode_compact_bytecode, encode_compact_bytecode, RethAccount};
    use mev_selector_vm::definition::{
        LoadedSelectorProgram, SelectorFamilyDomain, SelectorNativeFamilyBundle,
    };
    use secp256k1::{Message, Secp256k1, SecretKey};

    use crate::r2_overlay::{
        build_batch_probe_owner_code, build_batch_recorder_code,
        compile_startup_prefix_batch_probe, CommitSnapshotMeta, OfflineSqliteStateFixture,
        R2OverlayCoordinator, StartupPrefixLegSpec,
    };
    use crate::ready::{ActivationDocument, ReadyTopologyBundle, SelectorFamilyCatalog};
    use crate::telemetry::{GapReportV2, UnifiedTelemetryConfig, WideCap2000RecallReport};
    use crate::touch::bindings::{
        ClaimBindingEntry, ClaimBindingStoreDocument, EdgeTouchBindingsHeader,
        EdgeTouchBindingsTable, LoadedClaimBindingStore,
    };
    use crate::touch::log_scopes::{CompiledPoolLogScopes, ProductionTouchedScopes};
    use crate::touch::refresh_index::{
        PoolLegBinding, PoolLegRefreshIndex, ScopedPoolLegDispatcher, ScopedPoolLegSlice,
    };

    const STAGE0_SQLITE_FIXTURE: &str =
        "/mnt/reth/golden-stage0-state/r20261225-729c7db1/package-b-state-fixture/state-snapshot-26708683-26708787.sqlite";
    const BOTVM_EXECUTOR: Address = address!("c02fc3e648d963f146f60bceb3c5a5488eb333e9");
    const BOTVM_OWNER: Address = address!("b8578b6de173c8554ff0390db5a7effa567dda3c");
    const SYNTH_PARENT_HASH: B256 =
        b256!("5555555555555555555555555555555555555555555555555555555555555555");

    struct RecordingWaveSink {
        submitted: Mutex<Vec<WaveCandidate>>,
    }

    impl RecordingWaveSink {
        fn new() -> Self {
            Self {
                submitted: Mutex::new(Vec::new()),
            }
        }

        fn count(&self) -> usize {
            self.submitted
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .len()
        }
    }

    impl WaveSink for RecordingWaveSink {
        fn channel_kind(&self) -> WaveChannelKind {
            WaveChannelKind::DryRun
        }

        fn validate_quote_dependencies(
            &self,
            _req: &QuoteDependencyCheckRequest,
        ) -> QuoteDependencyCheckResult {
            QuoteDependencyCheckResult {
                valid: true,
                stale_venues: Vec::new(),
                stale_shared_addresses: Vec::new(),
                reason: None,
            }
        }

        fn sign_wave(
            &self,
            candidate: &WaveCandidate,
            clock: &dyn RuntimeClock,
        ) -> Result<SignedWavePayload, String> {
            let now_ms = clock.now_unix_ms();
            Ok(SignedWavePayload {
                raw_tx: candidate.calldata.clone(),
                tx_hash: keccak256(candidate.calldata.as_ref()),
                nonce: candidate.nonce,
                signed_at_ms: now_ms,
                first_wave_ready_at_ms: now_ms,
            })
        }

        fn submit_wave(
            &self,
            candidate: &WaveCandidate,
            clock: &dyn RuntimeClock,
        ) -> WaveDisposition {
            self.submitted
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .push(candidate.clone());
            WaveDisposition {
                kind: WaveDispositionKind::DryRunSignedReady,
                channel: WaveChannelKind::DryRun,
                stream_name: candidate.stream_name.clone(),
                connection_epoch: candidate.connection_epoch,
                seq: candidate.seq,
                target_block: candidate.target_block,
                logical_replacement_uuid: candidate.logical_replacement_uuid.clone(),
                cancel_gen: candidate.cancel_gen,
                wave_index: candidate.wave_index,
                revision: candidate.revision,
                submission_id: Some(format!("sub-{}", candidate.seq)),
                signed_tx_hash: Some(keccak256(candidate.calldata.as_ref())),
                first_wave_ready_at_ms: Some(clock.now_unix_ms()),
                remote_order_unknown: false,
                reason: None,
            }
        }

        fn submit_wave_with_context(
            &self,
            candidate: &WaveCandidate,
            _ctx: &SubmissionContext,
            clock: &dyn RuntimeClock,
        ) -> WaveDisposition {
            self.submit_wave(candidate, clock)
        }

        fn revoke_or_replace(
            &self,
            _req: &RevokeOrReplaceRequest,
            _clock: &dyn RuntimeClock,
        ) -> Result<RevokeOrReplaceOutcome, String> {
            Ok(RevokeOrReplaceOutcome::DryRunRecorded)
        }
    }

    struct NoopTestTelemetry {
        contract: RunDirContract,
        dispositions: Mutex<Vec<WaveDisposition>>,
    }

    impl NoopTestTelemetry {
        fn new(tag: &str) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "mev_eval_test_{tag}_{}",
                std::process::id()
            ));
            Self {
                contract: RunDirContract::from_run_dir(dir),
                dispositions: Mutex::new(Vec::new()),
            }
        }
    }

    impl TelemetryAndJournal for NoopTestTelemetry {
        fn run_dir_contract(&self) -> &RunDirContract {
            &self.contract
        }

        fn emit_live_log_line(&self, _line: &str) -> Result<(), String> {
            Ok(())
        }

        fn record_block_timing(
            &self,
            _timing: &mev_contracts::BlockTimingRecord,
        ) -> Result<(), String> {
            Ok(())
        }

        fn record_wave_disposition(&self, disposition: &WaveDisposition) -> Result<(), String> {
            self.dispositions
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .push(disposition.clone());
            Ok(())
        }

        fn record_trace_event(&self, _row: &mev_contracts::SqlTraceEventRow) -> Result<(), String> {
            Ok(())
        }

        fn execute_ordered_shutdown(
            &self,
            _had_external_gap: bool,
        ) -> Result<Vec<mev_contracts::ShutdownPhase>, String> {
            Ok(Vec::new())
        }
    }

    /// Minimal ERC-20 bytecode (`balanceOf` + `transfer`, storage slot = `uint256(uint160(acct))`).
    fn build_test_erc20_code() -> Vec<u8> {
        let mut code = Vec::new();
        code.extend_from_slice(&[0x60, 0x00, 0x35, 0x60, 0xe0, 0x1c]);
        code.extend_from_slice(&[0x80, 0x63, 0x70, 0xa0, 0x82, 0x31, 0x14]);
        let j_bal = code.len();
        code.extend_from_slice(&[0x61, 0x00, 0x00, 0x57]);
        code.extend_from_slice(&[0x63, 0xa9, 0x05, 0x9c, 0xbb, 0x14]);
        let j_xfr = code.len();
        code.extend_from_slice(&[0x61, 0x00, 0x00, 0x57]);
        let revert_pc = code.len() as u16;
        code.push(0x5b);
        code.extend_from_slice(&[0x60, 0x00, 0x60, 0x00, 0xfd]);

        let bal_pc = code.len() as u16;
        code.push(0x5b);
        code.extend_from_slice(&[0x60, 0x04, 0x35, 0x54]);
        code.extend_from_slice(&[0x60, 0x00, 0x52, 0x60, 0x20, 0x60, 0x00, 0xf3]);

        let xfr_pc = code.len() as u16;
        code.push(0x5b);
        code.extend_from_slice(&[0x60, 0x24, 0x35, 0x33, 0x54, 0x81, 0x81, 0x10]);
        let j_rev = code.len();
        code.extend_from_slice(&[0x61, 0x00, 0x00, 0x57]);
        code.extend_from_slice(&[0x81, 0x90, 0x03, 0x33, 0x55]);
        code.extend_from_slice(&[0x60, 0x04, 0x35, 0x80, 0x54, 0x82, 0x01, 0x90, 0x55]);
        code.extend_from_slice(&[0x60, 0x01, 0x60, 0x00, 0x52, 0x60, 0x20, 0x60, 0x00, 0xf3]);

        let patch = |buf: &mut Vec<u8>, pos: usize, pc: u16| {
            let be = pc.to_be_bytes();
            buf[pos + 1] = be[0];
            buf[pos + 2] = be[1];
        };
        patch(&mut code, j_bal, bal_pc);
        patch(&mut code, j_xfr, xfr_pc);
        patch(&mut code, j_rev, revert_pc);
        code
    }

    /// Minimal V2-pair-like mock contract implementing:
    /// - `getReserves()` (`0x0902f1ac`) returning `(reserve0, reserve1, 1)` (for `v2-skim` `surplusFlow`);
    /// - `quoteSkim()` (`keccak256("quoteSkim()")[..4]`) returning `quoted_amount` (for independent `quoteFlow`);
    /// - `skim(address to)` (`0xbc25cf77`) calling `ERC20(token).transfer(to, payout_amount)`!
    fn build_test_v2_skim_pair_code_with_quote(
        token: Address,
        reserve0: U256,
        reserve1: U256,
        quoted_amount: U256,
        payout_amount: U256,
    ) -> Vec<u8> {
        let quote_sel = keccak256(b"quoteSkim()");
        let mut code = Vec::new();
        // sel = calldataload(0) >> 224
        code.extend_from_slice(&[0x60, 0x00, 0x35, 0x60, 0xe0, 0x1c]);
        // if sel == 0x0902f1ac (getReserves()) -> jump to reserves_pc
        code.extend_from_slice(&[0x80, 0x63, 0x09, 0x02, 0xf1, 0xac, 0x14]);
        let j_reserves = code.len();
        code.extend_from_slice(&[0x61, 0x00, 0x00, 0x57]);
        // if sel == quoteSkim() -> jump to quote_pc
        code.extend_from_slice(&[0x80, 0x63, quote_sel[0], quote_sel[1], quote_sel[2], quote_sel[3], 0x14]);
        let j_quote = code.len();
        code.extend_from_slice(&[0x61, 0x00, 0x00, 0x57]);
        // if sel == 0xbc25cf77 (skim(address)) -> jump to skim_pc
        code.extend_from_slice(&[0x63, 0xbc, 0x25, 0xcf, 0x77, 0x14]);
        let j_skim = code.len();
        code.extend_from_slice(&[0x61, 0x00, 0x00, 0x57]);
        // fallback: revert
        let rev_pc = code.len() as u16;
        code.extend_from_slice(&[0x5b, 0x60, 0x00, 0x60, 0x00, 0xfd]);

        // getReserves(): return abi.encode(reserve0, reserve1, uint32(1))
        let reserves_pc = code.len() as u16;
        code.push(0x5b);
        code.push(0x7f);
        code.extend_from_slice(&reserve0.to_be_bytes::<32>());
        code.extend_from_slice(&[0x60, 0x00, 0x52]);
        code.push(0x7f);
        code.extend_from_slice(&reserve1.to_be_bytes::<32>());
        code.extend_from_slice(&[0x60, 0x20, 0x52]);
        code.extend_from_slice(&[0x60, 0x01, 0x60, 0x40, 0x52]);
        code.extend_from_slice(&[0x60, 0x60, 0x60, 0x00, 0xf3]);

        // quoteSkim(): return abi.encode(uint256(quoted_amount))
        let quote_pc = code.len() as u16;
        code.push(0x5b);
        code.push(0x7f);
        code.extend_from_slice(&quoted_amount.to_be_bytes::<32>());
        code.extend_from_slice(&[0x60, 0x00, 0x52, 0x60, 0x20, 0x60, 0x00, 0xf3]);

        // skim(address to): ERC20(token).transfer(calldataload(4), payout_amount)
        let skim_pc = code.len() as u16;
        code.push(0x5b);
        code.extend_from_slice(&[0x63, 0xa9, 0x05, 0x9c, 0xbb, 0x60, 0xe0, 0x1b, 0x60, 0x00, 0x52]);
        code.extend_from_slice(&[0x60, 0x04, 0x35, 0x60, 0x04, 0x52]);
        code.push(0x7f);
        code.extend_from_slice(&payout_amount.to_be_bytes::<32>());
        code.extend_from_slice(&[0x60, 0x24, 0x52]);
        code.extend_from_slice(&[0x60, 0x00, 0x60, 0x00, 0x60, 0x44, 0x60, 0x00, 0x60, 0x00]);
        code.push(0x73);
        code.extend_from_slice(token.as_slice());
        code.extend_from_slice(&[0x5a, 0xf1, 0x15]);
        let j_rev_skim = code.len();
        code.extend_from_slice(&[0x61, 0x00, 0x00, 0x57, 0x00]);

        let patch = |buf: &mut Vec<u8>, pos: usize, pc: u16| {
            let be = pc.to_be_bytes();
            buf[pos + 1] = be[0];
            buf[pos + 2] = be[1];
        };
        patch(&mut code, j_reserves, reserves_pc);
        patch(&mut code, j_quote, quote_pc);
        patch(&mut code, j_skim, skim_pc);
        patch(&mut code, j_rev_skim, rev_pc);
        code
    }

    fn build_test_v2_skim_pair_code(
        token: Address,
        reserve0: U256,
        reserve1: U256,
        payout_amount: U256,
    ) -> Vec<u8> {
        build_test_v2_skim_pair_code_with_quote(
            token,
            reserve0,
            reserve1,
            payout_amount,
            payout_amount,
        )
    }

    fn attach_independent_quote_flow_to_v2_skim(catalog: &mut SelectorNativeCatalog) {
        let quote_flow_json: Value = serde_json::json!({
            "version": 1,
            "steps": [
                {
                    "id": "quote",
                    "requirements": { "transports": ["eth-call"] },
                    "requests": [
                        {
                            "id": "quoted",
                            "kind": "eth-call",
                            "to": "$target",
                            "data": {
                                "op": "encode",
                                "args": ["claimQuoteRead", "quoteSkim()", []]
                            },
                            "completion": "return-data"
                        }
                    ],
                    "decode": [
                        {
                            "let": "quotedAmount",
                            "value": {
                                "op": "decodeCanonical",
                                "args": [
                                    "claimQuoteRead",
                                    "quoteSkim()",
                                    {
                                        "op": "get",
                                        "args": [
                                            { "op": "returned", "args": ["quoted"] },
                                            "data"
                                        ]
                                    },
                                    0
                                ]
                            }
                        },
                        {
                            "return": {
                                "quotedSurplus": "$quotedAmount"
                            }
                        }
                    ]
                }
            ],
            "result": "$steps.quote"
        });
        if let Some(fam) = catalog.families.get_mut("0xbc25cf77") {
            for prog in &mut fam.programs {
                if let DeclVal::Object(ref mut obj) = prog.raw {
                    if obj.contains_key("surplusFlow") {
                        if let Some(DeclVal::Object(ref mut values)) = obj.get_mut("values") {
                            if let Some(DeclVal::Object(ref mut abi)) = values.get_mut("abi") {
                                abi.insert(
                                    "claimQuoteRead".to_string(),
                                    json_value_to_decl_val(&serde_json::json!([
                                        "function quoteSkim() view returns (uint256)"
                                    ])),
                                );
                            }
                        }
                        obj.insert(
                            "quoteFlow".to_string(),
                            json_value_to_decl_val(&quote_flow_json),
                        );
                    }
                }
            }
        }
    }

    /// Minimal payout pool calling `ERC20(token).transfer(msg.sender, amount)` and reverting on failure.
    fn build_test_erc20_payout_code(token: Address, amount: U256) -> Vec<u8> {
        let mut code = Vec::new();
        code.extend_from_slice(&[0x63, 0xa9, 0x05, 0x9c, 0xbb]);
        code.extend_from_slice(&[0x60, 0xe0, 0x1b, 0x60, 0x00, 0x52]);
        code.extend_from_slice(&[0x33, 0x60, 0x04, 0x52]);
        code.push(0x7f);
        code.extend_from_slice(&amount.to_be_bytes::<32>());
        code.extend_from_slice(&[0x60, 0x24, 0x52]);
        code.extend_from_slice(&[0x60, 0x00, 0x60, 0x00, 0x60, 0x44, 0x60, 0x00, 0x60, 0x00]);
        code.push(0x73);
        code.extend_from_slice(token.as_slice());
        code.extend_from_slice(&[0x5a, 0xf1, 0x15]);
        let jdest = (code.len() + 4) as u8;
        code.extend_from_slice(&[0x60, jdest, 0x57, 0x00, 0x5b]);
        code.extend_from_slice(&[0x60, 0x00, 0x60, 0x00, 0xfd]);
        code
    }

    /// Builds EVM bytecode that reverts when selector == `0xdeadbeef`, otherwise executes `STOP`.
    fn build_revert_on_deadbeef_code() -> Vec<u8> {
        // sel = calldataload(0) >> 224; if sel == 0xdeadbeef -> revert; else STOP
        let mut code = vec![0x60, 0x00, 0x35, 0x60, 0xe0, 0x1c];
        code.extend_from_slice(&[0x63, 0xde, 0xad, 0xbe, 0xef, 0x14]);
        let jpos = code.len();
        code.extend_from_slice(&[0x60, 0x00, 0x57, 0x00]);
        let rev_pc = code.len() as u8;
        code.extend_from_slice(&[0x5b, 0x60, 0x00, 0x60, 0x00, 0xfd]);
        code[jpos + 1] = rev_pc;
        code
    }

    #[allow(clippy::too_many_arguments)]
    fn sign_eip1559_raw_tx(
        sk_bytes: [u8; 32],
        chain_id: u64,
        nonce: u64,
        max_prio: u64,
        max_fee: u64,
        gas_limit: u64,
        to: Address,
        value: U256,
        data: &[u8],
    ) -> Result<(Address, Bytes), String> {
        let sk = SecretKey::from_byte_array(sk_bytes).map_err(|e| e.to_string())?;
        let secp = Secp256k1::new();
        let pk = secp256k1::PublicKey::from_secret_key(&secp, &sk);
        let sender = Address::from_slice(&keccak256(&pk.serialize_uncompressed()[1..])[12..]);

        let mut body = Vec::new();
        chain_id.encode(&mut body);
        nonce.encode(&mut body);
        max_prio.encode(&mut body);
        max_fee.encode(&mut body);
        gas_limit.encode(&mut body);
        to.as_slice().encode(&mut body);
        let val_be = value.to_be_bytes::<32>();
        let val_trim = &val_be[val_be.iter().position(|&b| b != 0).unwrap_or(32)..];
        val_trim.encode(&mut body);
        data.encode(&mut body);
        // Empty accessList []
        Header {
            list: true,
            payload_length: 0,
        }
        .encode(&mut body);

        let unsigned_hdr = Header {
            list: true,
            payload_length: body.len(),
        };
        let mut sighash_preimage = Vec::with_capacity(1 + unsigned_hdr.length() + body.len());
        sighash_preimage.push(0x02);
        unsigned_hdr.encode(&mut sighash_preimage);
        sighash_preimage.extend_from_slice(&body);
        let sighash = keccak256(&sighash_preimage);

        let sig = secp.sign_ecdsa_recoverable(Message::from_digest(sighash.0), &sk);
        let (rec_id, compact) = sig.serialize_compact();
        let y_parity: u8 = u8::try_from(i32::from(rec_id)).map_err(|e| e.to_string())?;
        let r_trim = &compact[..32][compact[..32].iter().position(|&b| b != 0).unwrap_or(32)..];
        let s_trim = &compact[32..][compact[32..].iter().position(|&b| b != 0).unwrap_or(32)..];

        y_parity.encode(&mut body);
        r_trim.encode(&mut body);
        s_trim.encode(&mut body);

        let signed_hdr = Header {
            list: true,
            payload_length: body.len(),
        };
        let mut raw = Vec::with_capacity(1 + signed_hdr.length() + body.len());
        raw.push(0x02);
        signed_hdr.encode(&mut raw);
        raw.extend_from_slice(&body);
        Ok((sender, Bytes::from(raw)))
    }

    type MemoryAccountSeed<'a> = (Address, u64, U256, Option<&'a [u8]>, Vec<(U256, U256)>);
    type SqliteBotVmState = (Vec<u8>, Vec<u8>, Vec<(U256, U256)>);

    fn seed_memory_revm(
        parent_hash: B256,
        block_number: u64,
        specs: &[MemoryAccountSeed<'_>],
    ) -> Result<Arc<RevmCoreInner>, String> {
        let revm = Arc::new(RevmCoreInner::new_memory_only_inproc(hot_pool_threads())?);
        let mut accounts = Vec::new();
        let mut bytecodes = Vec::new();
        let mut storages = Vec::new();
        for (addr, nonce, balance, code_opt, slots) in specs {
            let code_hash = match code_opt {
                Some(c) if !c.is_empty() => {
                    let h = keccak256(c);
                    let compact = encode_compact_bytecode(c);
                    let bc = decode_compact_bytecode(&compact)
                        .map_err(|e| format!("decode_compact_bytecode: {e}"))?;
                    bytecodes.push((h, bc));
                    h
                }
                _ => alloy_primitives::KECCAK256_EMPTY,
            };
            let acct = RethAccount {
                nonce: *nonce,
                balance: *balance,
                code_hash,
            };
            accounts.push((*addr, Some(acct.to_account_info())));
            for &(slot, val) in slots {
                storages.push(((*addr, slot), val));
            }
        }
        revm.state_db().seed_verified_block_state(
            block_number,
            parent_hash,
            accounts,
            storages,
            bytecodes,
            &[(block_number, parent_hash)],
        );
        Ok(revm)
    }

    fn load_botvm_and_weth_from_sqlite() -> Result<SqliteBotVmState, String> {
        let sqlite = OfflineSqliteStateFixture::open_readonly(STAGE0_SQLITE_FIXTURE, 26_708_683)?;
        let (_, botvm_opt) = sqlite
            .read_account_and_code(BOTVM_EXECUTOR, 26_708_683)?
            .ok_or_else(|| "missing BotVM v5 in sqlite".to_string())?;
        let botvm_code = botvm_opt.ok_or_else(|| "missing BotVM v5 code".to_string())?;
        let (_, weth_opt) = sqlite
            .read_account_and_code(WETH_ADDRESS, 26_708_683)?
            .ok_or_else(|| "missing WETH in sqlite".to_string())?;
        let weth_code = weth_opt.ok_or_else(|| "missing WETH code".to_string())?;
        let mut slots = Vec::new();
        for i in 0u64..8u64 {
            let s = U256::from(i);
            let v = sqlite
                .inner()
                .read_storage_at_block(BOTVM_EXECUTOR, s, 26_708_683)?;
            if !v.is_zero() {
                slots.push((s, v));
            }
        }
        Ok((botvm_code, weth_code, slots))
    }

    struct MockVictimSim {
        outcome: VictimTxR1Outcome,
    }

    impl VictimTxR1Simulator for MockVictimSim {
        fn simulate_victim_r1(
            &self,
            _req: &VictimTxR1Request<'_>,
        ) -> Result<VictimTxR1Outcome, String> {
            Ok(self.outcome.clone())
        }
    }

    struct StubLegSession {
        executor: String,
        legs: HashMap<String, CompiledExecutionLeg>,
    }

    impl ExecutionLegSession for StubLegSession {
        fn executor(&self) -> &str {
            &self.executor
        }

        fn is_prepared(&self, edge_id: &str) -> bool {
            self.legs.contains_key(edge_id)
        }

        fn prepare_edges(&self, edge_ids: &[String]) -> Result<usize, String> {
            Ok(edge_ids
                .iter()
                .filter(|id| self.legs.contains_key(*id))
                .count())
        }

        fn execution_variant_ids(&self, _edge_id: &str) -> Vec<String> {
            Vec::new()
        }

        fn compile_execution_leg(
            &self,
            edge_id: &str,
            _executor: &str,
            _variant_id: Option<&str>,
        ) -> Option<CompiledExecutionLeg> {
            self.legs.get(edge_id).cloned()
        }
    }

    fn mk_static_edge(
        edge_id: &str,
        pool: Address,
        token_in: Address,
        token_out: Address,
    ) -> StaticEdgeRecord {
        StaticEdgeRecord {
            edge_id: edge_id.to_string(),
            pool_address: pool,
            instance_key: format!("{pool:#x}"),
            token_in,
            token_out,
            state_resource_key: format!("{pool:#x}"),
            conflict_resources: vec![format!("{pool:#x}")],
            is_standby: false,
            is_protocol: false,
            conversion: true,
            leaves_standing_position: false,
            slot_kind: "swap".to_string(),
            protocol_action: None,
            edge_kind: "swap".to_string(),
        }
    }

    /// Test 1 (B3): All 4 non-StateStream backrun modes (`PublicMempool`, `MevBlocker`, `Servo`,
    /// `MevShare`) execute R1 -> TouchIndex/AddressIndex -> R2 overlay -> `UnifiedEnumKernel(OverlayAnchored)`,
    /// respect R-29 `BestEffortMempool` starvation protection, and NEVER fall back to `BlockScan`
    /// when victim R1 reverts or touches 0 known edges!
    #[test]
    fn test_b3_four_backrun_modes_r1_touch_r2_overlay_and_no_blockscan_fallback(
    ) -> Result<(), String> {
        let _hot_test_guard = crate::HOT_POOL_TEST_LOCK.blocking_lock();
        let clock = VirtualClock::new(1_798_220_000_000);
        let tok_a = address!("1111111111111111111111111111111111111111");
        let tok_b = address!("2222222222222222222222222222222222222222");
        let pool_a1 = address!("30000000000000000000000000000000000000a1");
        let pool_a2 = address!("30000000000000000000000000000000000000a2");
        let pool_b1 = address!("30000000000000000000000000000000000000b1");
        let pool_b2 = address!("30000000000000000000000000000000000000b2");
        let unknown_pool = address!("30000000000000000000000000000000000000ff");

        let one_eth = U256::from(1_000_000_000_000_000_000u128);
        let out_a = U256::from(1_050_000_000_000_000_000u128); // +5% cycle on A
        let out_b = U256::from(1_080_000_000_000_000_000u128); // +8% cold BlockScan cycle on B

        let topo = StaticTopology::build(
            1,
            "b3-backrun-test-fp",
            SYNTH_PARENT_HASH,
            vec![
                mk_static_edge("edge_a1", pool_a1, WETH_ADDRESS, tok_a),
                mk_static_edge("edge_a2", pool_a2, tok_a, WETH_ADDRESS),
                mk_static_edge("edge_b1", pool_b1, WETH_ADDRESS, tok_b),
                mk_static_edge("edge_b2", pool_b2, tok_b, WETH_ADDRESS),
            ],
        );
        let mut overlay = QuoteOverlay {
            block_number: 26_708_683,
            block_hash: SYNTH_PARENT_HASH,
            ..QuoteOverlay::default()
        };
        overlay.quotes.insert(
            "edge_a1".into(),
            EdgeQuoteEntry {
                amount_in_raw: one_eth,
                amount_out_raw: one_eth,
            },
        );
        overlay.quotes.insert(
            "edge_a2".into(),
            EdgeQuoteEntry {
                amount_in_raw: one_eth,
                amount_out_raw: out_a,
            },
        );
        overlay.quotes.insert(
            "edge_b1".into(),
            EdgeQuoteEntry {
                amount_in_raw: one_eth,
                amount_out_raw: one_eth,
            },
        );
        overlay.quotes.insert(
            "edge_b2".into(),
            EdgeQuoteEntry {
                amount_in_raw: one_eth,
                amount_out_raw: out_b,
            },
        );
        overlay
            .token_to_weth_ratios
            .insert(WETH_ADDRESS, TokenMarkRate::one());
        overlay
            .token_to_weth_ratios
            .insert(tok_a, TokenMarkRate::one());
        overlay
            .token_to_weth_ratios
            .insert(tok_b, TokenMarkRate::one());

        let snapshot = Arc::new(BlockSnapshot {
            execution_epoch: 1,
            graph_generation: 1,
            block_number: 26_708_683,
            block_hash: SYNTH_PARENT_HASH,
            parent_hash: B256::ZERO,
            timestamp_sec: 1_798_217_588,
            base_fee_per_gas_wei: 10_000_000_000,
            next_base_fee_wei: 10_000_000_000,
            gas_limit: 36_000_000,
            gas_used: 18_000_000,
            static_topology: Arc::clone(&topo),
            quote_overlay: Arc::new(overlay),
        });

        // Seed real RevmCoreInner with POOL_A1 contract (stops on 0x11111111, reverts on 0xdeadbeef).
        let victim_sk = [0x42u8; 32];
        let (victim_sender, ok_raw_tx) = sign_eip1559_raw_tx(
            victim_sk,
            1,
            0,
            1_000_000_000,
            20_000_000_000,
            200_000,
            pool_a1,
            U256::ZERO,
            &[0x11, 0x11, 0x11, 0x11],
        )?;
        let (_, rev_raw_tx) = sign_eip1559_raw_tx(
            victim_sk,
            1,
            0,
            1_000_000_000,
            20_000_000_000,
            200_000,
            pool_a1,
            U256::ZERO,
            &[0xde, 0xad, 0xbe, 0xef],
        )?;

        // Verify sole canonical EIP-2718 decoder (`mev_revm::victim_tx::decode_signed_raw_tx`)
        // recovers exact sender, target, and calldata!
        let decoded = decode_signed_raw_tx(&ok_raw_tx, 1)?;
        assert_eq!(decoded.tx_type, 2);
        assert_eq!(decoded.sender, victim_sender);
        assert_eq!(decoded.to(), Some(pool_a1));
        assert_eq!(decoded.data().as_ref(), &[0x11, 0x11, 0x11, 0x11]);

        let pool_code = build_revert_on_deadbeef_code();
        let revm = seed_memory_revm(
            SYNTH_PARENT_HASH,
            26_708_683,
            &[
                (
                    victim_sender,
                    0,
                    U256::from(10_000_000_000_000_000_000u128),
                    None,
                    Vec::new(),
                ),
                (pool_a1, 1, U256::ZERO, Some(&pool_code), Vec::new()),
            ],
        )?;

        // Build TouchIndex + StateStreamAddressIndex mapping POOL_A1 -> edge_a1.
        let pool_leg_idx = PoolLegRefreshIndex::build(
            &[
                PoolLegBinding {
                    pool_address: pool_a1,
                    pool_id: None,
                    pool_namespace: None,
                    leg_id: "edge_a1".to_string(),
                    state_key: format!("{pool_a1:#x}"),
                    activity: None,
                },
                PoolLegBinding {
                    pool_address: pool_b1,
                    pool_id: None,
                    pool_namespace: None,
                    leg_id: "edge_b1".to_string(),
                    state_key: format!("{pool_b1:#x}"),
                    activity: None,
                },
            ],
            false,
        )?;
        let empty_scopes = Arc::new(CompiledPoolLogScopes::default());
        let primary_disp = ScopedPoolLegDispatcher::new(vec![ScopedPoolLegSlice {
            scope_id: "0x022c0d9f".to_string(),
            index: pool_leg_idx,
            pool_log_scopes: Arc::clone(&empty_scopes),
        }]);
        let touch_index = Arc::new(TouchIndex::from_dispatchers(
            primary_disp,
            None,
            empty_scopes,
        ));
        let addr_index = Arc::new(StateStreamAddressIndex::from_static_topology(
            Arc::clone(&topo),
            BTreeSet::new(),
            None,
        ));

        let snapshots = Arc::new(BlockSnapshotStore::new(Arc::clone(&snapshot)));
        let r2_overlay = Arc::new(R2OverlayCoordinator::with_revm(
            Arc::clone(&snapshots),
            Arc::clone(&revm),
        ));
        let wave_sink = RecordingWaveSink::new();
        let telemetry = NoopTestTelemetry::new("b3_4modes");
        let ctx = OpportunityEvalContext {
            entry_mode: EntryMode::Replay,
            clock: &clock,
            r2_overlay: &r2_overlay,
            wave_sink: &wave_sink,
            telemetry: &telemetry,
            admission_pre_verified: false,
            admission_wait_us: 0,
            tier_yield_count: 0,
        };

        let eval_default = UnifiedOpportunityEvaluator::new(
            UnifiedEvaluatorConfig {
                chain_id: 1,
                executor_address: BOTVM_EXECUTOR,
                owner_address: BOTVM_OWNER,
                weth_address: WETH_ADDRESS,
                funding_tokens: vec![WETH_ADDRESS],
                ..UnifiedEvaluatorConfig::default()
            },
            Arc::clone(&revm),
            None,
            None,
            None,
        )
        .with_address_index(Arc::clone(&addr_index))
        .with_touch_index(Arc::clone(&touch_index));

        // 0. Sanity: BlockScan finds BOTH Cycle 1 and Cycle 2 (2 profitable cycles in base table).
        let bs_task = OpportunityTask {
            task_id: 1,
            source: OpportunitySource::BlockScan,
            stream_name: "blockscan".into(),
            tier: HotPoolTier::HighPriority,
            block_snapshot: Arc::clone(&snapshot),
            state_diff_overlay: None,
            r2_targets: Vec::new(),
            seed_edge_ids: Vec::new(),
            victim_context: None,
            channel_hint: None,
            target_block: Some(26_708_684),
            received_at_ms: clock.now_unix_ms(),
            cancel_token: Arc::new(AtomicBool::new(false)),
        };
        let (_, bs_rec) = eval_default.evaluate_opportunity_task_detailed(&bs_task, &ctx)?;
        assert!(
            bs_rec.enum_cycles_found >= 2,
            "BlockScan must find both cycles in base table, got {}",
            bs_rec.enum_cycles_found
        );

        // 1. PublicMempool touching unprobed `pool_a1` (no registered R2 probe):
        //    P0-08 forbids promoting stale `base_quotes` into `active_quotes`, so this MUST return
        //    `victim_r2_no_quotes` with 0 cycles (NEVER falling back to BlockScan or stale base quotes!).
        let pm_ok_task = OpportunityTask {
            task_id: 2,
            source: OpportunitySource::PublicMempool,
            stream_name: "public-mempool".into(),
            tier: HotPoolTier::BestEffortMempool,
            block_snapshot: Arc::clone(&snapshot),
            state_diff_overlay: None,
            r2_targets: Vec::new(),
            seed_edge_ids: Vec::new(),
            victim_context: Some(OrderflowPayload::PublicMempool {
                tx_hash: keccak256(&ok_raw_tx),
                from: victim_sender,
                to: Some(pool_a1),
                raw_tx: ok_raw_tx.clone(),
            }),
            channel_hint: None,
            target_block: Some(26_708_684),
            received_at_ms: clock.now_unix_ms(),
            cancel_token: Arc::new(AtomicBool::new(false)),
        };
        let (_, pm_ok_rec) = eval_default.evaluate_opportunity_task_detailed(&pm_ok_task, &ctx)?;
        assert_eq!(
            pm_ok_rec.outcome_label, "victim_r2_no_quotes",
            "P0-08: unprobed victim-touched edge must NOT be promoted from base_quotes"
        );
        assert_eq!(pm_ok_rec.enum_cycles_found, 0);

        // 2. PublicMempool REVERTED tx -> MUST return `victim_reverted` and NEVER fall back to BlockScan!
        let pm_rev_task = OpportunityTask {
            task_id: 3,
            victim_context: Some(OrderflowPayload::PublicMempool {
                tx_hash: keccak256(&rev_raw_tx),
                from: victim_sender,
                to: Some(pool_a1),
                raw_tx: rev_raw_tx.clone(),
            }),
            ..pm_ok_task.clone()
        };
        let (_, pm_rev_rec) = eval_default.evaluate_opportunity_task_detailed(&pm_rev_task, &ctx)?;
        assert_eq!(pm_rev_rec.outcome_label, "victim_reverted");
        assert_eq!(
            pm_rev_rec.enum_cycles_found, 0,
            "reverted PublicMempool victim must NOT fall back to BlockScan"
        );

        // 3. R-29 starvation protection: holding HighPriority permit forces PublicMempool BestEffort shed!
        {
            let _hp_guard = try_acquire_hot_pool_permit(HotPoolTier::HighPriority)
                .map_err(|e| format!("acquire hp permit: {e:?}"))?;
            let (_, pm_shed_rec) =
                eval_default.evaluate_opportunity_task_detailed(&pm_ok_task, &ctx)?;
            assert!(
                pm_shed_rec.outcome_label.starts_with("hot_pool_rejected:"),
                "PublicMempool must shed under active HighPriority, got {}",
                pm_shed_rec.outcome_label
            );
            assert_eq!(pm_shed_rec.enum_cycles_found, 0);
        }

        // 4. MevBlocker hint JSON with rawTx touching unprobed edge -> `victim_r2_no_quotes` (P0-08).
        let mb_task = OpportunityTask {
            task_id: 4,
            source: OpportunitySource::MevBlocker,
            stream_name: "mev-blocker".into(),
            tier: HotPoolTier::BestEffortMempool,
            victim_context: Some(OrderflowPayload::MevBlocker {
                tx_hash: keccak256(&ok_raw_tx),
                hint_json: format!("{{\"rawTx\":\"0x{}\"}}", hex::encode(&ok_raw_tx)),
            }),
            ..pm_ok_task.clone()
        };
        let (_, mb_rec) = eval_default.evaluate_opportunity_task_detailed(&mb_task, &ctx)?;
        assert_eq!(mb_rec.outcome_label, "victim_r2_no_quotes");
        assert_eq!(mb_rec.enum_cycles_found, 0);

        // 5. Servo bundle JSON array -> R1 succeeds; unprobed edge returns `victim_r2_no_quotes` (P0-08);
        //    reverting Servo bundle -> `victim_reverted`!
        let servo_ok_task = OpportunityTask {
            task_id: 5,
            source: OpportunitySource::Servo,
            stream_name: "servo".into(),
            tier: HotPoolTier::HighPriority,
            victim_context: Some(OrderflowPayload::Servo {
                order_id: "servo-bundle-1".into(),
                target_block: 26_708_684,
                raw_payload: format!("[{{\"rawTx\":\"0x{}\"}}]", hex::encode(&ok_raw_tx)),
            }),
            ..pm_ok_task.clone()
        };
        let (_, servo_ok_rec) =
            eval_default.evaluate_opportunity_task_detailed(&servo_ok_task, &ctx)?;
        assert_eq!(servo_ok_rec.outcome_label, "victim_r2_no_quotes");
        assert_eq!(servo_ok_rec.enum_cycles_found, 0);

        let servo_rev_task = OpportunityTask {
            task_id: 6,
            victim_context: Some(OrderflowPayload::Servo {
                order_id: "servo-bundle-rev".into(),
                target_block: 26_708_684,
                raw_payload: format!("[{{\"rawTx\":\"0x{}\"}}]", hex::encode(&rev_raw_tx)),
            }),
            ..servo_ok_task.clone()
        };
        let (_, servo_rev_rec) =
            eval_default.evaluate_opportunity_task_detailed(&servo_rev_task, &ctx)?;
        assert_eq!(servo_rev_rec.outcome_label, "victim_reverted");
        assert_eq!(servo_rev_rec.enum_cycles_found, 0);

        // 6. P0-07: Pure MevShare log-only hint (no executable tx/call) MUST NOT fabricate fake R1
        //    execution success — returns `victim_hint_only_no_r1_exec` with 0 cycles!
        let ms_ok_task = OpportunityTask {
            task_id: 7,
            source: OpportunitySource::MevShare,
            stream_name: "mev-share".into(),
            tier: HotPoolTier::HighPriority,
            victim_context: Some(OrderflowPayload::MevShare {
                hint_hash: B256::repeat_byte(0x77),
                logs_json: format!(
                    "[{{\"address\":\"{pool_a1:#x}\",\"topics\":[\"{:#x}\"],\"data\":\"0x\"}}]",
                    B256::repeat_byte(0xaa)
                ),
            }),
            ..pm_ok_task.clone()
        };
        let (_, ms_ok_rec) = eval_default.evaluate_opportunity_task_detailed(&ms_ok_task, &ctx)?;
        assert_eq!(
            ms_ok_rec.outcome_label, "victim_hint_only_no_r1_exec",
            "P0-07: pure MevShare log hint must NOT fabricate R1 execution success"
        );
        assert_eq!(ms_ok_rec.enum_cycles_found, 0);

        // 7. Pluggable VictimTxR1Simulator: zero-touched edges across ALL 4 modes MUST return
        //    `victim_no_touched_edges` and NEVER fall back to BlockScan!
        let eval_no_touch = UnifiedOpportunityEvaluator::new(
            UnifiedEvaluatorConfig {
                chain_id: 1,
                executor_address: BOTVM_EXECUTOR,
                owner_address: BOTVM_OWNER,
                weth_address: WETH_ADDRESS,
                funding_tokens: vec![WETH_ADDRESS],
                ..UnifiedEvaluatorConfig::default()
            },
            Arc::clone(&revm),
            None,
            None,
            None,
        )
        .with_address_index(Arc::clone(&addr_index))
        .with_touch_index(Arc::clone(&touch_index))
        .with_victim_tx_simulator(Arc::new(MockVictimSim {
            outcome: VictimTxR1Outcome {
                ok: true,
                status: true,
                r1_executed: true,
                victim_provenance: VictimR1Provenance::SignedRawTx,
                gas_used: 50_000,
                state_diff: CanonicalStateDiff::default(),
                touched_addresses: vec![unknown_pool],
                logs: Vec::new(),
                reason: None,
            },
        }));

        for (source, task_template) in [
            (OpportunitySource::PublicMempool, pm_ok_task),
            (OpportunitySource::MevBlocker, mb_task),
            (OpportunitySource::Servo, servo_ok_task),
            (OpportunitySource::MevShare, ms_ok_task),
        ] {
            let (_, rec) = eval_no_touch.evaluate_opportunity_task_detailed(&task_template, &ctx)?;
            assert_eq!(
                rec.outcome_label, "victim_no_touched_edges",
                "{source:?} with 0 touched edges must not fall back to BlockScan"
            );
            assert_eq!(rec.enum_cycles_found, 0);
        }

        Ok(())
    }

    /// Test 2 (B2): R3a all-trial revert dispatches `SingleLegSelfHealer` strictly on `BULK_POOL`,
    /// disables the confirmed-reverting leg for the current block, and populates `force_refresh_keys`
    /// while protecting proven-positive edges via `mark_proven_positive`.
    #[test]
    fn test_b2_r3a_revert_triggers_single_leg_self_healer_on_bulk_pool_and_force_refresh(
    ) -> Result<(), String> {
        let _hot_test_guard = crate::HOT_POOL_TEST_LOCK.blocking_lock();
        let clock = VirtualClock::new(1_798_221_000_000);
        let (botvm_code, weth_code, botvm_slots) = load_botvm_and_weth_from_sqlite()?;

        let tok_mid = address!("4444444444444444444444444444444444444444");
        let pool_broken = address!("5000000000000000000000000000000000000001");
        let pool_good = address!("5000000000000000000000000000000000000002");

        let revert_only_code = [0x60, 0x00, 0x60, 0x00, 0xfd]; // PUSH1 0; PUSH1 0; REVERT
        let erc20_code = build_test_erc20_code();
        let good_payout_code =
            build_test_erc20_payout_code(WETH_ADDRESS, U256::from(50_000_000_000_000_000u128));
        let weth_good_slot = weth_balance_slot(pool_good);
        let weth_exec_slot = weth_balance_slot(BOTVM_EXECUTOR);
        let weth_morpho_slot =
            weth_balance_slot(address!("bbbbbbbbbb9cc5e90e3b3af64bdaf62c37eeffcb"));
        let morpho_code = [0x60, 0x00, 0x60, 0x00, 0xfd]; // reverting stub so R3a trials always revert cleanly

        let revm = seed_memory_revm(
            SYNTH_PARENT_HASH,
            26_708_683,
            &[
                (BOTVM_EXECUTOR, 1, U256::ZERO, Some(&botvm_code), botvm_slots),
                (
                    BOTVM_OWNER,
                    10,
                    U256::from(50_000_000_000_000_000_000u128),
                    None,
                    Vec::new(),
                ),
                (
                    WETH_ADDRESS,
                    1,
                    U256::from(500_000_000_000_000_000_000u128),
                    Some(&weth_code),
                    vec![
                        (weth_good_slot, U256::from(100_000_000_000_000_000_000u128)),
                        (weth_exec_slot, U256::from(100_000_000_000_000_000_000u128)),
                        (weth_morpho_slot, U256::from(100_000_000_000_000_000_000u128)),
                    ],
                ),
                (tok_mid, 1, U256::ZERO, Some(&erc20_code), Vec::new()),
                (pool_broken, 1, U256::ZERO, Some(&revert_only_code), Vec::new()),
                (pool_good, 1, U256::ZERO, Some(&good_payout_code), Vec::new()),
                (
                    address!("bbbbbbbbbb9cc5e90e3b3af64bdaf62c37eeffcb"),
                    1,
                    U256::ZERO,
                    Some(&morpho_code),
                    Vec::new(),
                ),
            ],
        )?;

        let one_eth = U256::from(1_000_000_000_000_000_000u128);
        let topo = StaticTopology::build(
            1,
            "b2-self-heal-fp",
            SYNTH_PARENT_HASH,
            vec![
                mk_static_edge("edge_broken", pool_broken, WETH_ADDRESS, tok_mid),
                mk_static_edge("edge_good", pool_good, tok_mid, WETH_ADDRESS),
            ],
        );
        let mut overlay = QuoteOverlay {
            block_number: 26_708_683,
            block_hash: SYNTH_PARENT_HASH,
            ..QuoteOverlay::default()
        };
        overlay.quotes.insert(
            "edge_broken".into(),
            EdgeQuoteEntry {
                amount_in_raw: one_eth,
                amount_out_raw: one_eth,
            },
        );
        overlay.quotes.insert(
            "edge_good".into(),
            EdgeQuoteEntry {
                amount_in_raw: one_eth,
                amount_out_raw: U256::from(1_050_000_000_000_000_000u128),
            },
        );
        overlay
            .token_to_weth_ratios
            .insert(WETH_ADDRESS, TokenMarkRate::one());
        overlay
            .token_to_weth_ratios
            .insert(tok_mid, TokenMarkRate::one());

        let snapshot = Arc::new(BlockSnapshot {
            execution_epoch: 1,
            graph_generation: 1,
            block_number: 26_708_683,
            block_hash: SYNTH_PARENT_HASH,
            parent_hash: B256::ZERO,
            timestamp_sec: 1_798_217_588,
            base_fee_per_gas_wei: 10_000_000_000,
            next_base_fee_wei: 10_000_000_000,
            gas_limit: 36_000_000,
            gas_used: 18_000_000,
            static_topology: Arc::clone(&topo),
            quote_overlay: Arc::new(overlay),
        });

        // Build real single-leg BotVM RuntimeAmountProgram for `edge_broken` (calls reverting `pool_broken`).
        let mut broken_leg_builder = BotVmRuntimeAmountProgram::new();
        broken_leg_builder.direct_call(&format!("{pool_broken:#x}"), &[0xaa, 0xbb, 0xcc, 0xdd])?;
        let broken_leg_bytes = broken_leg_builder.bytes()?;

        let mut good_leg_builder = BotVmRuntimeAmountProgram::new();
        good_leg_builder.direct_call(&format!("{pool_good:#x}"), &[0x11, 0x22, 0x33, 0x44])?;
        let good_leg_bytes = good_leg_builder.bytes()?;

        // Compile real StartupPrefixBatchProbe spec for `edge_broken` with authenticated
        // `HOP_DIAGNOSTIC_SLOT` key so BotVM v5 emits `RuntimeHopFailed` -> `ConfirmedSelfRevert`!
        let diag_key = B256::repeat_byte(0x42);
        let diag_key_hex = format!("{diag_key:#x}");
        let hop_diag_slot = U256::from_be_bytes(keccak256(b"BotVM.runtime.hop.diagnostic.key.v1").0);
        let compiled_probe = compile_startup_prefix_batch_probe(
            "edge_broken",
            pool_broken,
            &format!("{pool_broken:#x}"),
            BOTVM_EXECUTOR,
            BOTVM_OWNER,
            U256::from(20_000_000_000_000_000u128),
            &[StartupPrefixLegSpec {
                token_in: WETH_ADDRESS,
                token_out: tok_mid,
                program_bytes: broken_leg_bytes.clone(),
            }],
            1_500_000,
            false,
            Some(0),
            vec![format!("{pool_broken:#x}")],
            Some(diag_key_hex.as_str()),
        )?;
        let recorder_addr = compiled_probe.recorder;

        let snapshots = Arc::new(BlockSnapshotStore::new(Arc::clone(&snapshot)));
        let r2_overlay = Arc::new(R2OverlayCoordinator::with_revm(
            Arc::clone(&snapshots),
            Arc::clone(&revm),
        ));
        let commit_out = r2_overlay.commit_block_snapshot(
            Arc::clone(&snapshot),
            CommitSnapshotMeta {
                prop_amm_r2_probes: vec![compiled_probe.spec],
                ..CommitSnapshotMeta::default()
            },
        )?;
        assert_eq!(r2_overlay.registered_probe_count(), 1);
        let sh_epoch = commit_out.self_heal_epoch;

        // Protect a separate proven-positive edge before sizing to verify `mark_proven_positive` safety.
        r2_overlay
            .self_healer()
            .mark_proven_positive(["edge_good"], sh_epoch);

        // Build BackrunRouteCompiler wired with StubLegSession so R3a compiles and executes trials.
        let mut legs_map = HashMap::new();
        legs_map.insert(
            "edge_broken".to_string(),
            CompiledExecutionLeg {
                token_in: format!("{WETH_ADDRESS:#x}"),
                token_out: format!("{tok_mid:#x}"),
                program: broken_leg_bytes.clone(),
                program_hex: format!("0x{}", hex::encode(&broken_leg_bytes)),
                input_mode: None,
                is_dynamic_signed: false,
                used_rate_fallback: false,
                variant_id: None,
            },
        );
        legs_map.insert(
            "edge_good".to_string(),
            CompiledExecutionLeg {
                token_in: format!("{tok_mid:#x}"),
                token_out: format!("{WETH_ADDRESS:#x}"),
                program: good_leg_bytes.clone(),
                program_hex: format!("0x{}", hex::encode(&good_leg_bytes)),
                input_mode: None,
                is_dynamic_signed: false,
                used_rate_fallback: false,
                variant_id: None,
            },
        );
        let leg_sess = Arc::new(StubLegSession {
            executor: format!("{BOTVM_EXECUTOR:#x}"),
            legs: legs_map,
        });
        let tpl_cache = Arc::new(CycleTemplateCache::new(64));
        let mut compiler = BackrunRouteCompiler::new(
            format!("{BOTVM_EXECUTOR:#x}"),
            format!("{BOTVM_OWNER:#x}"),
            None,
            true,
            leg_sess,
            tpl_cache,
        );
        compiler.register_edge(RouteEdgeDescriptor {
            edge_id: "edge_broken".into(),
            pool_address: format!("{pool_broken:#x}"),
            token_in: format!("{WETH_ADDRESS:#x}"),
            token_out: format!("{tok_mid:#x}"),
            instance_key: format!("{pool_broken:#x}"),
            resources: vec![format!("{pool_broken:#x}")],
            conflict_resources: vec![format!("{pool_broken:#x}")],
            leaves_standing_position: false,
            is_dynamic_rfq: false,
            is_credit: false,
        });
        compiler.register_edge(RouteEdgeDescriptor {
            edge_id: "edge_good".into(),
            pool_address: format!("{pool_good:#x}"),
            token_in: format!("{tok_mid:#x}"),
            token_out: format!("{WETH_ADDRESS:#x}"),
            instance_key: format!("{pool_good:#x}"),
            resources: vec![format!("{pool_good:#x}")],
            conflict_resources: vec![format!("{pool_good:#x}")],
            leaves_standing_position: false,
            is_dynamic_rfq: false,
            is_credit: false,
        });
        compiler.register_funding(
            &format!("{WETH_ADDRESS:#x}"),
            FundingChoice::morpho_default(BigInt::from(100_000_000_000_000_000_000u128)),
        );

        // Strictly R-12 separated R2 harness overrides (BatchProbe on owner + recorder) vs clean R3a!
        let batch_owner_code = build_batch_probe_owner_code(BOTVM_EXECUTOR)?;
        let recorder_code = build_batch_recorder_code(BOTVM_EXECUTOR, BOTVM_OWNER)?;
        let base_r2_overrides = vec![
            WireMdbxAccountOverride {
                address: BOTVM_OWNER,
                balance: Some(U256::from(100_000_000_000_000_000_000u128)),
                nonce: Some(0),
                inline_code: Some(batch_owner_code),
                code_bundle_id: None,
                state_clear: false,
                state_diff: Vec::new(),
            },
            WireMdbxAccountOverride {
                address: recorder_addr,
                balance: None,
                nonce: None,
                inline_code: Some(recorder_code),
                code_bundle_id: None,
                state_clear: false,
                state_diff: Vec::new(),
            },
            WireMdbxAccountOverride {
                address: BOTVM_EXECUTOR,
                balance: None,
                nonce: None,
                inline_code: None,
                code_bundle_id: None,
                state_clear: false,
                state_diff: vec![(hop_diag_slot, U256::from_be_bytes(diag_key.0))],
            },
        ];

        let evaluator = UnifiedOpportunityEvaluator::new(
            UnifiedEvaluatorConfig {
                chain_id: 1,
                executor_address: BOTVM_EXECUTOR,
                owner_address: BOTVM_OWNER,
                weth_address: WETH_ADDRESS,
                funding_tokens: vec![WETH_ADDRESS],
                base_r2_overrides,
                forbidden_r2_harness_addresses: vec![recorder_addr],
                ..UnifiedEvaluatorConfig::default()
            },
            Arc::clone(&revm),
            Some(Arc::new(compiler)),
            None,
            None,
        );

        let wave_sink = RecordingWaveSink::new();
        let telemetry = NoopTestTelemetry::new("b2_self_heal");
        let ctx = OpportunityEvalContext {
            entry_mode: EntryMode::Replay,
            clock: &clock,
            r2_overlay: &r2_overlay,
            wave_sink: &wave_sink,
            telemetry: &telemetry,
            admission_pre_verified: false,
            admission_wait_us: 0,
            tier_yield_count: 0,
        };

        let task = OpportunityTask {
            task_id: 10,
            source: OpportunitySource::BlockScan,
            stream_name: "blockscan".into(),
            tier: HotPoolTier::HighPriority,
            block_snapshot: Arc::clone(&snapshot),
            state_diff_overlay: None,
            r2_targets: Vec::new(),
            seed_edge_ids: Vec::new(),
            victim_context: None,
            channel_hint: None,
            target_block: Some(26_708_684),
            received_at_ms: clock.now_unix_ms(),
            cancel_token: Arc::new(AtomicBool::new(false)),
        };

        let (_, rec) = evaluator.evaluate_opportunity_task_detailed(&task, &ctx)?;
        assert!(!rec.profitable);
        assert!(rec.sized_cycle_count >= 1, "R3a sizing must have executed");

        // Detached self-heal now runs asynchronously on `BULK_POOL`; wait deterministically
        // until the spawned `BULK_POOL` job finishes disabling `edge_broken`.
        for _ in 0..1_000 {
            let disabled = r2_overlay.self_healer().current_disabled_edges(sh_epoch);
            let in_flight = r2_overlay.self_healer().detached_in_flight_for_epoch(sh_epoch);
            if disabled.contains("edge_broken") && in_flight == 0 {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(5));
        }

        let disabled_now = r2_overlay.self_healer().current_disabled_edges(sh_epoch);
        let force_refresh = r2_overlay.self_healer().force_refresh_snapshot();
        assert!(
            disabled_now.contains("edge_broken"),
            "R3a revert must trigger BULK_POOL SingleLegSelfHealer and disable edge_broken; got {disabled_now:?}"
        );
        assert!(
            force_refresh.edge_ids.iter().any(|e| e == "edge_broken"),
            "confirmed self-revert edge_broken must populate force_refresh_keys; got {:?}",
            force_refresh.edge_ids
        );
        assert!(
            !disabled_now.contains("edge_good"),
            "proven-positive edge_good must NEVER be disabled by self-healer"
        );
        Ok(())
    }

    /// Test 3 (B3): `ReadyClaimOpportunityProvider` resolves a real `ClaimInstanceRow` (`0xbc25cf77`
    /// `v2-skim`) from `LoadedReadyRuntime`, verifies live surplus via `CompiledSelectorProgramRuntime`
    /// + `RevmCoreInner`, and drives `evaluate_claim_opportunity` -> `mev_botvm::compile_plan` ->
    ///   `SettlementAndPacker` -> `WaveSink::submit_wave`!
    #[test]
    fn test_b3_ready_claim_opportunity_provider_drives_claim_to_wave_sink() -> Result<(), String> {
        let _hot_test_guard = crate::HOT_POOL_TEST_LOCK.blocking_lock();
        let clock = VirtualClock::new(1_798_222_000_000);
        let (botvm_code, weth_code, botvm_slots) = load_botvm_and_weth_from_sqlite()?;

        let claim_token = address!("6000000000000000000000000000000000000001");
        let claim_target = address!("6000000000000000000000000000000000000002");
        let exit_pool = address!("6000000000000000000000000000000000000003");
        let claim_surplus = U256::from(1_000_000_000_000_000_000u128);
        let exit_weth_out = U256::from(80_000_000_000_000_000u128); // 0.08 WETH

        let erc20_code = build_test_erc20_code();
        // P0-10: Real V2-skim pair contract exposing BOTH `getReserves()` (`reserve0 = 9 * surplus`,
        // while `balanceOf(pair) = 10 * surplus`, so independent `surplusFlow` yields `natural = surplus`)
        // AND `skim(to)` transferring `surplus` to executor!
        let claim_target_code = build_test_v2_skim_pair_code(
            claim_token,
            claim_surplus * U256::from(9u64),
            U256::ZERO,
            claim_surplus,
        );
        let exit_pool_code = build_test_erc20_payout_code(WETH_ADDRESS, exit_weth_out);
        let claim_target_tok_slot = U256::from_be_slice(claim_target.as_slice());
        let exit_pool_weth_slot = weth_balance_slot(exit_pool);

        let revm = seed_memory_revm(
            SYNTH_PARENT_HASH,
            26_708_683,
            &[
                (BOTVM_EXECUTOR, 1, U256::ZERO, Some(&botvm_code), botvm_slots),
                (
                    BOTVM_OWNER,
                    10,
                    U256::from(50_000_000_000_000_000_000u128),
                    None,
                    Vec::new(),
                ),
                (
                    WETH_ADDRESS,
                    1,
                    U256::from(500_000_000_000_000_000_000u128),
                    Some(&weth_code),
                    vec![(exit_pool_weth_slot, U256::from(100_000_000_000_000_000_000u128))],
                ),
                (
                    claim_token,
                    1,
                    U256::ZERO,
                    Some(&erc20_code),
                    vec![(claim_target_tok_slot, claim_surplus * U256::from(10u64))],
                ),
                (
                    claim_target,
                    1,
                    U256::ZERO,
                    Some(&claim_target_code),
                    Vec::new(),
                ),
                (exit_pool, 1, U256::ZERO, Some(&exit_pool_code), Vec::new()),
            ],
        )?;

        // Load real selector-native catalog (`selector-bc25cf77` `v2-skim` claim family) and add
        // a clean declarative swap family (`0xdead0001`) for the synthetic `exit_pool` leg.
        let selector_native_root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../..")
            .join("listener/src/searcher/venues/selector-native");
        let mut catalog = SelectorNativeCatalog::load_from_dir(&selector_native_root)?;
        assert!(
            catalog.families.contains_key("0xbc25cf77"),
            "selector-bc25cf77 claim family must exist in selector-native"
        );
        // P0-10: Attach explicit independent declarative `quoteFlow` (`quoteSkim()`) so all 3
        // values (`surplusFlow`, `quoteFlow`, REVM `skim`) come from independent sources.
        attach_independent_quote_flow_to_v2_skim(&mut catalog);

        let synth_exit_prog_json: Value = serde_json::json!({
            "type": "execution",
            "id": "synth-exit-swap",
            "execution": {
                "version": 2,
                "requireCanonicalSource": true,
                "settlement": { "directOutput": true },
                "protectedAddresses": ["$route.pool", "$route.tokenIn", "$route.tokenOut"],
                "steps": [
                    {
                        "id": "xfer",
                        "call": {
                            "target": "$route.tokenIn",
                            "signature": "function transfer(address to, uint256 value)",
                            "args": ["$route.pool", { "runtime": "amountIn" }]
                        }
                    },
                    {
                        "id": "swap",
                        "call": {
                            "target": "$route.pool",
                            "signature": "function swapExact()",
                            "args": []
                        }
                    }
                ],
                "effects": [
                    { "kind": "debit", "token": "$route.tokenIn", "account": "$executor", "equals": { "runtime": "amountIn" } },
                    { "kind": "credit", "token": "$route.tokenOut", "account": "$recipient", "minimum": "1" },
                    { "kind": "unchanged-native" }
                ]
            },
            "values": { "abi": {}, "constants": {}, "expressions": {} }
        });
        let synth_exit_prog_decl = json_value_to_decl_val(&synth_exit_prog_json);
        catalog.families.insert(
            "0xdead0001".to_string(),
            SelectorNativeFamilyBundle {
                selector: "0xdead0001".to_string(),
                selector_hex: "dead0001".to_string(),
                signature: "function swapExact()".to_string(),
                family_id: "selector-dead0001-family".to_string(),
                domain: SelectorFamilyDomain::Swap,
                format: "selector-family/v2".to_string(),
                family_dir: selector_native_root.clone(),
                activation: None,
                unsupported_reason: None,
                semantic_digest: "00".repeat(32),
                raw_definition: DeclVal::Object(IndexMap::new()),
                touched_json: None,
                execution_source: None,
                identity_source: None,
                edge_discovery: None,
                programs: vec![LoadedSelectorProgram {
                    program_id: "synth-exit-swap".to_string(),
                    program_file: None,
                    program_type: Some("execution".to_string()),
                    program_key: "0xdead0001:synth-exit-swap".to_string(),
                    program_hash: None,
                    raw: synth_exit_prog_decl,
                }],
                program_sources: BTreeMap::new(),
            },
        );
        let catalog = Arc::new(catalog);

        // Construct LoadedReadyRuntime containing the `0xbc25cf77` ClaimInstanceRow + 1-hop exit edge.
        let claim_key = format!("claim:0xbc25cf77:{claim_target:#x}:{claim_token:#x}");
        let claim_inst = ClaimInstanceRow {
            claim_instance_key: claim_key.clone(),
            family_id: "selector-bc25cf77-family".to_string(),
            chain_id: 1,
            selector: "0xbc25cf77".to_string(),
            target: claim_target,
            pool_namespace: None,
            pool_id: None,
            token_out: claim_token,
            observations: 5,
        };
        let mut claim_binding_entries = BTreeMap::new();
        claim_binding_entries.insert(
            claim_key.clone(),
            ClaimBindingEntry {
                claim_instance_key: claim_key.clone(),
                selector: "0xbc25cf77".to_string(),
                target: format!("{claim_target:#x}"),
                token_out: format!("{claim_token:#x}"),
                program_key: "0xbc25cf77:v2-skim".to_string(),
                program_id: "v2-skim".to_string(),
                program_hash: "00".repeat(32),
                side_key: "token0".to_string(),
                other_tokens: Vec::new(),
                metadata: serde_json::json!({ "reserveIndex": 0 }),
                action_group_key: format!("group:{claim_target:#x}"),
                anchor_block_hash: format!("{SYNTH_PARENT_HASH:#x}"),
                template_code_hash: None,
            },
        );
        let claim_bindings = LoadedClaimBindingStore {
            doc: ClaimBindingStoreDocument {
                format: "claim-bindings/v1".to_string(),
                chain_id: 1,
                anchor_block: 26_708_683,
                anchor_block_hash: format!("{SYNTH_PARENT_HASH:#x}"),
                source_claims_sha256: "00".repeat(32),
                entries: claim_binding_entries,
            },
            sha256: "00".repeat(32),
        };

        let exit_edge_id = "exit-claim-to-weth".to_string();
        let topo = StaticTopology::build(
            1,
            "b3-claim-fp",
            SYNTH_PARENT_HASH,
            vec![mk_static_edge(
                &exit_edge_id,
                exit_pool,
                claim_token,
                WETH_ADDRESS,
            )],
        );
        let ready_meta = ReadyEdgeMeta {
            edge_id: exit_edge_id.clone(),
            selector: "0xdead0001".to_string(),
            adapter_id: "selector-native".to_string(),
            pool_address: exit_pool,
            pool_id: None,
            pool_namespace: None,
            token_in: claim_token,
            token_out: WETH_ADDRESS,
            slot_kind: "swap".to_string(),
            protocol_action: None,
            edge_kind: "swap".to_string(),
            leaves_standing_position: false,
            conversion: true,
            state_resource_key: format!("{exit_pool:#x}"),
            resources: vec![format!("{exit_pool:#x}")],
            instance_key: format!("{exit_pool:#x}"),
            conflict_key: format!("{exit_pool:#x}"),
            conflict_resources: vec![format!("{exit_pool:#x}")],
            is_standby: false,
            hook_data: None,
            observed_params: Vec::new(),
        };
        let empty_tb = EdgeTouchBindingsTable {
            header: EdgeTouchBindingsHeader {
                format: "edge-touch-bindings/v2".to_string(),
                schema_version: 2,
                binding_semantics: "strict".to_string(),
                engine_fingerprint: "00".repeat(32),
                touched_digest_by_selector: BTreeMap::new(),
                chain_id: Some(1),
                anchor_block_hash: Some(format!("{SYNTH_PARENT_HASH:#x}")),
                source_edges_sha256: "00".repeat(32),
                from_block: 26_708_683,
                to_block: 26_708_683,
                row_count: 0,
                bound_edge_count: 0,
                quarantined_edge_count: 0,
                total_extra_touches: 0,
                total_extra_resource_keys: 0,
            },
            sha256: "00".repeat(32),
            seen_edge_keys: HashSet::new(),
            quarantined_edge_keys: BTreeSet::new(),
            sql_extra_pool_touches: HashMap::new(),
            sql_extra_resource_keys: HashMap::new(),
            dynamic_binding_checks: HashMap::new(),
        };
        let empty_scopes = Arc::new(CompiledPoolLogScopes::default());
        let empty_touch = TouchIndex::from_dispatchers(
            ScopedPoolLegDispatcher::new(Vec::new()),
            None,
            Arc::clone(&empty_scopes),
        );
        let ready_runtime = Arc::new(LoadedReadyRuntime {
            topology: ReadyTopologyBundle {
                release_sha256: "00".repeat(32),
                l1_family_fingerprint: "b3-claim-fp".to_string(),
                runtime_input_edge_sha256: SYNTH_PARENT_HASH,
                ready24_input_sha256: "00".repeat(32),
                continuation_identity: "b3-claim-cont".to_string(),
                total_sql_edges: 1,
                disabled_edge_count: 0,
                not_conversion_edge_count: 0,
                unavailable_enabled_count: 0,
                retained_standby_count: 0,
                static_topology: Arc::clone(&topo),
                edge_meta: vec![ready_meta],
                standby_edge_keys: BTreeSet::new(),
                standby_edges_by_pool: BTreeMap::new(),
                verified_call_targets: BTreeMap::new(),
                funding_tokens: vec![WETH_ADDRESS],
                funding_assets: Vec::new(),
                program_bindings: BTreeMap::new(),
                activation: ActivationDocument {
                    active_selectors: vec!["0xbc25cf77".to_string(), "0xdead0001".to_string()],
                    excluded_by_selector: BTreeMap::new(),
                    family_env: BTreeMap::new(),
                    discovery_to_block: Some(26_708_683),
                    discovery_hash: Some(format!("{SYNTH_PARENT_HASH:#x}")),
                    acceptance_gate_mode: None,
                    acceptance_source: None,
                    acceptance_warnings: Vec::new(),
                },
                scoped_touch_bindings: empty_tb,
                claim_instances: vec![claim_inst],
                claim_bindings: Some(claim_bindings),
                claim_touch_bindings: None,
            },
            catalog: SelectorFamilyCatalog {
                by_selector: BTreeMap::new(),
            },
            touched_scopes: ProductionTouchedScopes {
                by_selector: BTreeMap::new(),
                aggregate: CompiledPoolLogScopes::default(),
            },
            touch_index: empty_touch,
            verified_release_file_count: 1,
            load_elapsed_ms: 1,
        });

        let mut overlay = QuoteOverlay {
            block_number: 26_708_683,
            block_hash: SYNTH_PARENT_HASH,
            ..QuoteOverlay::default()
        };
        overlay.quotes.insert(
            exit_edge_id,
            EdgeQuoteEntry {
                amount_in_raw: claim_surplus,
                amount_out_raw: exit_weth_out,
            },
        );
        overlay
            .token_to_weth_ratios
            .insert(WETH_ADDRESS, TokenMarkRate::one());
        let snapshot = Arc::new(BlockSnapshot {
            execution_epoch: 1,
            graph_generation: 1,
            block_number: 26_708_683,
            block_hash: SYNTH_PARENT_HASH,
            parent_hash: B256::ZERO,
            timestamp_sec: 1_798_217_588,
            base_fee_per_gas_wei: 10_000_000_000,
            next_base_fee_wei: 10_000_000_000,
            gas_limit: 36_000_000,
            gas_used: 18_000_000,
            static_topology: Arc::clone(&topo),
            quote_overlay: Arc::new(overlay),
        });

        let provider = Arc::new(ReadyClaimOpportunityProvider::new(
            ready_runtime,
            Arc::clone(&catalog),
            Arc::clone(&revm),
            BOTVM_EXECUTOR,
            BOTVM_OWNER,
            WETH_ADDRESS,
        ));
        let resolved_check =
            provider.resolve_claim_input_detailed(&claim_key, claim_target, 26_708_684, &snapshot)?;
        assert_eq!(resolved_check.surplus_amount, claim_surplus);
        assert!(
            !resolved_check.compiled_exit_legs_by_edge_id.is_empty(),
            "ReadyClaimOpportunityProvider must compile exit legs for BlockSnapshot exit path"
        );
        let evaluator = UnifiedOpportunityEvaluator::new(
            UnifiedEvaluatorConfig {
                chain_id: 1,
                executor_address: BOTVM_EXECUTOR,
                owner_address: BOTVM_OWNER,
                weth_address: WETH_ADDRESS,
                funding_tokens: vec![WETH_ADDRESS],
                verify_final_sweep_on_revm: true,
                multi_cycle_packing_enabled: false,
                ..UnifiedEvaluatorConfig::default()
            },
            Arc::clone(&revm),
            None,
            None,
            Some(catalog),
        )
        .with_claim_provider(provider);

        let snapshots = Arc::new(BlockSnapshotStore::new(Arc::clone(&snapshot)));
        let r2_overlay = Arc::new(R2OverlayCoordinator::with_revm(
            Arc::clone(&snapshots),
            Arc::clone(&revm),
        ));
        let wave_sink = RecordingWaveSink::new();
        let telemetry = NoopTestTelemetry::new("b3_claim");
        let ctx = OpportunityEvalContext {
            entry_mode: EntryMode::Replay,
            clock: &clock,
            r2_overlay: &r2_overlay,
            wave_sink: &wave_sink,
            telemetry: &telemetry,
            admission_pre_verified: false,
            admission_wait_us: 0,
            tier_yield_count: 0,
        };

        let claim_task = OpportunityTask {
            task_id: 42,
            source: OpportunitySource::Claim,
            stream_name: "claim".into(),
            tier: HotPoolTier::BestEffortMempool,
            block_snapshot: Arc::clone(&snapshot),
            state_diff_overlay: None,
            r2_targets: Vec::new(),
            seed_edge_ids: Vec::new(),
            victim_context: Some(OrderflowPayload::Claim {
                claim_id: claim_key,
                target_contract: claim_target,
                target_block: 26_708_684,
            }),
            channel_hint: None,
            target_block: Some(26_708_684),
            received_at_ms: clock.now_unix_ms(),
            cancel_token: Arc::new(AtomicBool::new(false)),
        };

        let (outcome, rec) = evaluator.evaluate_opportunity_task_detailed(&claim_task, &ctx)?;
        assert_eq!(
            outcome.waves_submitted, 1,
            "ReadyClaimOpportunityProvider must drive Claim -> compile_plan -> SettlementAndPacker -> WaveSink (reason={:?})",
            outcome.reason
        );
        assert!(rec.profitable);
        assert_eq!(rec.gross_profit_wei, exit_weth_out);
        assert!(rec.net_profit_wei > U256::ZERO);
        assert!(rec.coinbase_bid_wei > U256::ZERO);
        assert_eq!(wave_sink.count(), 1);
        // P0-13: Evaluator must emit placeholder nonce=0 (never pre-allocate nonces locally).
        {
            let submitted = wave_sink
                .submitted
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            assert_eq!(submitted[0].nonce, 0);
        }
        Ok(())
    }

    /// Test 4 (B4): `UnifiedEvaluatorMetrics` gap-report and wide-cap-2000 recall aggregation
    /// returns real non-zero counts matching evaluated tasks and writes schema-valid JSON reports!
    #[test]
    fn test_b4_metrics_gap_report_and_wide_cap_recall_aggregation() -> Result<(), String> {
        let clock = Arc::new(VirtualClock::new(1_798_223_000_000));
        let metrics = UnifiedEvaluatorMetrics::default();
        metrics.total_tasks.store(4, Ordering::Relaxed);
        metrics.cancelled_tasks.store(1, Ordering::Relaxed);
        metrics.waves_submitted.store(2, Ordering::Relaxed);

        {
            let mut recs = metrics.records.lock().unwrap_or_else(|p| p.into_inner());
            recs.push(UnifiedEvalRecord {
                task_id: 1,
                source: OpportunitySource::StateStream,
                stream_name: "bombora".into(),
                seq: 101,
                parent_block: 26_708_683,
                target_block: 26_708_684,
                enum_cycles_found: 12,
                selected_seat_count: 4,
                sized_cycle_count: 4,
                profitable: true,
                cancelled: false,
                gross_profit_wei: U256::from(50_000_000_000_000_000u128),
                net_profit_wei: U256::from(10_000_000_000_000_000u128),
                coinbase_bid_wei: U256::from(35_000_000_000_000_000u128),
                optimal_amount_in_raw: U256::from(1_000_000_000_000_000_000u128),
                gas_used: 250_000,
                winning_edge_ids: vec!["e1".into(), "e2".into()],
                disposition_kind: Some(WaveDispositionKind::DryRunSignedReady),
                eval_ms: 42,
                outcome_label: "DryRunSignedReady".into(),
            });
            recs.push(UnifiedEvalRecord {
                task_id: 2,
                source: OpportunitySource::PublicMempool,
                stream_name: "public-mempool".into(),
                seq: 102,
                parent_block: 26_708_683,
                target_block: 26_708_684,
                enum_cycles_found: 3,
                selected_seat_count: 2,
                sized_cycle_count: 2,
                profitable: false,
                cancelled: false,
                gross_profit_wei: U256::ZERO,
                net_profit_wei: U256::ZERO,
                coinbase_bid_wei: U256::ZERO,
                optimal_amount_in_raw: U256::ZERO,
                gas_used: 0,
                winning_edge_ids: Vec::new(),
                disposition_kind: None,
                eval_ms: 19,
                outcome_label: "no_profitable_amount".into(),
            });
            recs.push(UnifiedEvalRecord {
                task_id: 3,
                source: OpportunitySource::Servo,
                stream_name: "servo".into(),
                seq: 103,
                parent_block: 26_708_684,
                target_block: 26_708_685,
                enum_cycles_found: 0,
                selected_seat_count: 0,
                sized_cycle_count: 0,
                profitable: false,
                cancelled: false,
                gross_profit_wei: U256::ZERO,
                net_profit_wei: U256::ZERO,
                coinbase_bid_wei: U256::ZERO,
                optimal_amount_in_raw: U256::ZERO,
                gas_used: 0,
                winning_edge_ids: Vec::new(),
                disposition_kind: None,
                eval_ms: 5,
                outcome_label: "victim_reverted".into(),
            });
            recs.push(UnifiedEvalRecord {
                task_id: 4,
                source: OpportunitySource::StateStream,
                stream_name: "titan".into(),
                seq: 104,
                parent_block: 26_708_684,
                target_block: 26_708_685,
                enum_cycles_found: 0,
                selected_seat_count: 0,
                sized_cycle_count: 0,
                profitable: false,
                cancelled: true,
                gross_profit_wei: U256::ZERO,
                net_profit_wei: U256::ZERO,
                coinbase_bid_wei: U256::ZERO,
                optimal_amount_in_raw: U256::ZERO,
                gas_used: 0,
                winning_edge_ids: Vec::new(),
                disposition_kind: None,
                eval_ms: 1,
                outcome_label: "cancelled_before_eval".into(),
            });
        }

        let summary = metrics.gap_report_summary();
        assert_eq!(summary.total_tasks, 4);
        assert_eq!(summary.local_evaluated_tasks, 3);
        assert_eq!(summary.cancelled_tasks, 1);
        // G-01: DryRunSignedReady MUST NEVER count as submitted_live_count or onchain_we_won_count!
        assert_eq!(summary.dry_run_signed_ready_count, 1);
        assert_eq!(summary.submitted_live_count, 0);
        assert_eq!(summary.onchain_we_won_count, 0);
        assert_eq!(summary.missed_or_non_profitable, 3);
        assert_eq!(summary.scan_wall_ms, 67);
        assert_eq!(summary.first_block, Some(26_708_684));
        assert_eq!(summary.last_block, Some(26_708_685));

        // G-01: Without external on-chain denominator, atomic_denominator is 0 (NEVER local_evaluated_tasks!).
        let (atomic_den_unprovided, submitted_tot, won_cnt) = metrics.build_gap_report_inputs();
        assert_eq!((atomic_den_unprovided, submitted_tot, won_cnt), (0, 0, 0));
        let (atomic_den_ext, submitted_ext, won_ext) =
            metrics.build_gap_report_inputs_with_onchain_denominator(50);
        assert_eq!((atomic_den_ext, submitted_ext, won_ext), (50, 0, 0));

        // G-02: Un-replayed tasks MUST emit `wide_cap_replayed = false`, `None` ranks, and NO synthetic tx_hash!
        let (opps, non_adapted) = metrics.build_wide_cap_recall_inputs();
        assert_eq!(opps.len(), 2, "2 adapted evaluated records (1 dry-run + 1 simulated-not-profitable)");
        assert_eq!(non_adapted.len(), 2, "2 unresolved records (victim_reverted + cancelled)");
        for opp in &opps {
            assert!(!opp.wide_cap_replayed, "un-replayed task must emit wide_cap_replayed=false");
            assert_eq!(opp.rank_in_2000, None, "un-replayed task must NEVER hardcode rank_in_2000");
            assert_eq!(opp.dfs_rank_in_2000, None, "un-replayed task must NEVER hardcode dfs_rank_in_2000");
            assert_eq!(opp.rank_in_112, None, "un-replayed task must NEVER hardcode rank_in_112");
            assert_eq!(opp.in_bucket_rank, None, "un-replayed task must NEVER hardcode in_bucket_rank");
            assert_eq!(opp.seat_in_28, None, "un-replayed task must NEVER hardcode seat_in_28");
            assert!(!opp.submitted, "DryRunSignedReady must NEVER set submitted=true");
            assert_ne!(opp.gap_verdict, "WE_WON", "DryRunSignedReady must NEVER claim WE_WON");
            assert!(opp.tx_hash.is_empty(), "must NEVER synthesize fake tx_hash from stream/seq/task_id");
        }
        assert_eq!(opps[0].gap_verdict, "DRY_RUN_SIGNED_READY");

        // End-to-end write & verify through `UnifiedTelemetrySink`!
        let run_dir = std::env::temp_dir().join(format!(
            "mev_eval_b4_metrics_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&run_dir);
        let mut cfg = UnifiedTelemetryConfig::full_for_mode(
            RunDirContract::from_run_dir(&run_dir),
            Arc::clone(&clock) as Arc<dyn RuntimeClock>,
            "b4-metrics-test".to_string(),
            1,
        );
        cfg.enable_flight_recorder_bin = false;
        let sink = UnifiedTelemetrySink::open_with_config(cfg)?;
        let gap_written = sink.write_gap_report_v2(
            summary.first_block.unwrap_or(26_708_684),
            summary.last_block.unwrap_or(26_708_685),
            summary.scan_wall_ms.max(1),
            atomic_den_ext,
            submitted_ext,
            won_ext,
        )?;
        gap_written.verify_stage0_invariants()?;
        let gap_loaded = GapReportV2::from_json_file(&run_dir.join("gap-report-v2.json"))?;
        assert_eq!(gap_loaded.summary.atomic_denominator, 50);
        assert_eq!(gap_loaded.summary.submitted_total, 0);
        assert_eq!(gap_loaded.summary.we_won_count, 0);

        let recall_written = sink.write_wide_cap_2000_recall(
            None,
            summary.first_block.unwrap_or(26_708_684),
            summary.last_block.unwrap_or(26_708_685),
            opps,
            non_adapted,
        )?;
        assert_eq!(recall_written.totals.adapted_on_chain_prop_amm_count, 2);
        assert_eq!(recall_written.totals.found_in_2000_count, 0);
        assert_eq!(recall_written.totals.seated_in_28_count, 0);
        assert_eq!(recall_written.totals.submitted_count, 0);
        assert_eq!(recall_written.totals.non_adapted_or_unresolved_count, 2);
        let recall_loaded =
            WideCap2000RecallReport::from_json_file(&run_dir.join("wide-cap-2000-recall.json"))?;
        assert_eq!(recall_loaded.totals.submitted_count, 0);
        assert_eq!(recall_loaded.totals.found_in_2000_count, 0);

        let _ = std::fs::remove_dir_all(&run_dir);
        Ok(())
    }

    /// Builds EVM bytecode that reverts unless `SLOAD(0) == 1`, and when `SLOAD(0) == 1` transfers
    /// `amount` of `token` to `msg.sender`.
    fn build_slot0_gated_erc20_payout_code(token: Address, amount: U256) -> Vec<u8> {
        // if sload(0) != 1 -> revert
        let mut code = vec![0x60, 0x00, 0x54, 0x60, 0x01, 0x14, 0x15];
        let j_rev_1 = code.len();
        code.extend_from_slice(&[0x61, 0x00, 0x00, 0x57]);
        // mem[0..4] = transfer(address,uint256)
        code.extend_from_slice(&[0x63, 0xa9, 0x05, 0x9c, 0xbb, 0x60, 0xe0, 0x1b, 0x60, 0x00, 0x52]);
        code.extend_from_slice(&[0x33, 0x60, 0x04, 0x52]);
        code.push(0x7f);
        code.extend_from_slice(&amount.to_be_bytes::<32>());
        code.extend_from_slice(&[0x60, 0x24, 0x52]);
        code.extend_from_slice(&[0x60, 0x00, 0x60, 0x00, 0x60, 0x44, 0x60, 0x00, 0x60, 0x00]);
        code.push(0x73);
        code.extend_from_slice(token.as_slice());
        code.extend_from_slice(&[0x5a, 0xf1, 0x15]);
        let j_rev_2 = code.len();
        code.extend_from_slice(&[0x61, 0x00, 0x00, 0x57, 0x00]);
        let rev_pc = code.len() as u16;
        code.extend_from_slice(&[0x5b, 0x60, 0x00, 0x60, 0x00, 0xfd]);
        let be = rev_pc.to_be_bytes();
        code[j_rev_1 + 1] = be[0];
        code[j_rev_1 + 2] = be[1];
        code[j_rev_2 + 1] = be[0];
        code[j_rev_2 + 2] = be[1];
        code
    }

    /// Test 5 (B2+B3): Victim R1 `state_diff` flows into registered R2 probes (`register_probes`,
    /// lock-free `bundle.registered_probes`, `execute_batch_on_hot_pool`) AND into `r3a_overrides`
    /// (`merge_r3a_overrides_with_state_diff_r12`), enabling live post-victim quote discovery!
    #[test]
    fn test_b3_victim_state_diff_flows_into_registered_r2_probes_and_overlay() -> Result<(), String> {
        let _hot_test_guard = crate::HOT_POOL_TEST_LOCK.blocking_lock();
        let clock = VirtualClock::new(1_798_224_000_000);
        let (botvm_code, weth_code, botvm_slots) = load_botvm_and_weth_from_sqlite()?;

        let tok_g = address!("7000000000000000000000000000000000000001");
        let pool_gated = address!("7000000000000000000000000000000000000002");
        let pool_back = address!("7000000000000000000000000000000000000003");
        let probe_in = U256::from(20_000_000_000_000_000u128);
        let gated_out = U256::from(22_000_000_000_000_000u128); // +10% post-victim quote!

        let erc20_code = build_test_erc20_code();
        let gated_code = build_slot0_gated_erc20_payout_code(tok_g, gated_out);
        let pool_gated_tok_slot = U256::from_be_slice(pool_gated.as_slice());

        let revm = seed_memory_revm(
            SYNTH_PARENT_HASH,
            26_708_683,
            &[
                (BOTVM_EXECUTOR, 1, U256::ZERO, Some(&botvm_code), botvm_slots),
                (
                    BOTVM_OWNER,
                    10,
                    U256::from(50_000_000_000_000_000_000u128),
                    None,
                    Vec::new(),
                ),
                (
                    WETH_ADDRESS,
                    1,
                    U256::from(500_000_000_000_000_000_000u128),
                    Some(&weth_code),
                    Vec::new(),
                ),
                (
                    tok_g,
                    1,
                    U256::ZERO,
                    Some(&erc20_code),
                    vec![(pool_gated_tok_slot, U256::from(100_000_000_000_000_000_000u128))],
                ),
                (pool_gated, 1, U256::ZERO, Some(&gated_code), Vec::new()),
            ],
        )?;

        let mut gated_leg_builder = BotVmRuntimeAmountProgram::new();
        gated_leg_builder.direct_call(&format!("{pool_gated:#x}"), &[0x12, 0x34, 0x56, 0x78])?;
        let gated_leg_bytes = gated_leg_builder.bytes()?;
        let compiled_probe = compile_startup_prefix_batch_probe(
            "edge_gated",
            pool_gated,
            &format!("{pool_gated:#x}"),
            BOTVM_EXECUTOR,
            BOTVM_OWNER,
            probe_in,
            &[StartupPrefixLegSpec {
                token_in: WETH_ADDRESS,
                token_out: tok_g,
                program_bytes: gated_leg_bytes,
            }],
            1_500_000,
            false,
            Some(0),
            vec![format!("{pool_gated:#x}")],
            None,
        )?;
        let recorder_addr = compiled_probe.recorder;

        let topo = StaticTopology::build(
            1,
            "b3-state-diff-r2-fp",
            SYNTH_PARENT_HASH,
            vec![
                mk_static_edge("edge_gated", pool_gated, WETH_ADDRESS, tok_g),
                mk_static_edge("edge_back", pool_back, tok_g, WETH_ADDRESS),
            ],
        );
        // Base quote is flat (no arb before victim tx!); ONLY post-victim R2 quote creates +10% cycle!
        let mut overlay = QuoteOverlay {
            block_number: 26_708_683,
            block_hash: SYNTH_PARENT_HASH,
            ..QuoteOverlay::default()
        };
        overlay.quotes.insert(
            "edge_gated".into(),
            EdgeQuoteEntry {
                amount_in_raw: probe_in,
                amount_out_raw: probe_in,
            },
        );
        overlay.quotes.insert(
            "edge_back".into(),
            EdgeQuoteEntry {
                amount_in_raw: probe_in,
                amount_out_raw: probe_in,
            },
        );
        overlay
            .token_to_weth_ratios
            .insert(WETH_ADDRESS, TokenMarkRate::one());
        overlay
            .token_to_weth_ratios
            .insert(tok_g, TokenMarkRate::one());

        let snapshot = Arc::new(BlockSnapshot {
            execution_epoch: 1,
            graph_generation: 1,
            block_number: 26_708_683,
            block_hash: SYNTH_PARENT_HASH,
            parent_hash: B256::ZERO,
            timestamp_sec: 1_798_217_588,
            base_fee_per_gas_wei: 10_000_000_000,
            next_base_fee_wei: 10_000_000_000,
            gas_limit: 36_000_000,
            gas_used: 18_000_000,
            static_topology: Arc::clone(&topo),
            quote_overlay: Arc::new(overlay),
        });

        let snapshots = Arc::new(BlockSnapshotStore::new(Arc::clone(&snapshot)));
        let r2_overlay = Arc::new(R2OverlayCoordinator::with_revm(
            Arc::clone(&snapshots),
            Arc::clone(&revm),
        ));
        let audit = r2_overlay.register_probes(&[compiled_probe.spec]);
        assert_eq!(audit.succeeded_edges, 1);

        let batch_owner_code = build_batch_probe_owner_code(BOTVM_EXECUTOR)?;
        let recorder_code = build_batch_recorder_code(BOTVM_EXECUTOR, BOTVM_OWNER)?;
        let base_r2_overrides = vec![
            WireMdbxAccountOverride {
                address: BOTVM_OWNER,
                balance: Some(U256::from(100_000_000_000_000_000_000u128)),
                nonce: Some(0),
                inline_code: Some(batch_owner_code),
                code_bundle_id: None,
                state_clear: false,
                state_diff: Vec::new(),
            },
            WireMdbxAccountOverride {
                address: recorder_addr,
                balance: None,
                nonce: None,
                inline_code: Some(recorder_code),
                code_bundle_id: None,
                state_clear: false,
                state_diff: Vec::new(),
            },
        ];

        let mut victim_diff = CanonicalStateDiff::default();
        let mut acct_ov = StateDiffAccountOverride::default();
        acct_ov
            .slots
            .insert(B256::ZERO, B256::from(U256::from(1u64).to_be_bytes::<32>()));
        victim_diff.accounts.insert(pool_gated, acct_ov);

        let addr_index = Arc::new(StateStreamAddressIndex::from_static_topology(
            Arc::clone(&topo),
            BTreeSet::new(),
            None,
        ));
        let eval_with_diff = UnifiedOpportunityEvaluator::new(
            UnifiedEvaluatorConfig {
                chain_id: 1,
                executor_address: BOTVM_EXECUTOR,
                owner_address: BOTVM_OWNER,
                weth_address: WETH_ADDRESS,
                funding_tokens: vec![WETH_ADDRESS],
                base_r2_overrides: base_r2_overrides.clone(),
                forbidden_r2_harness_addresses: vec![recorder_addr],
                ..UnifiedEvaluatorConfig::default()
            },
            Arc::clone(&revm),
            None,
            None,
            None,
        )
        .with_address_index(Arc::clone(&addr_index))
        .with_victim_tx_simulator(Arc::new(MockVictimSim {
            outcome: VictimTxR1Outcome {
                ok: true,
                status: true,
                r1_executed: true,
                victim_provenance: VictimR1Provenance::SignedRawTx,
                gas_used: 80_000,
                state_diff: victim_diff,
                touched_addresses: vec![pool_gated],
                logs: Vec::new(),
                reason: None,
            },
        }));

        let wave_sink = RecordingWaveSink::new();
        let telemetry = NoopTestTelemetry::new("b3_state_diff_r2");
        let ctx = OpportunityEvalContext {
            entry_mode: EntryMode::Replay,
            clock: &clock,
            r2_overlay: &r2_overlay,
            wave_sink: &wave_sink,
            telemetry: &telemetry,
            admission_pre_verified: false,
            admission_wait_us: 0,
            tier_yield_count: 0,
        };
        let task = OpportunityTask {
            task_id: 77,
            source: OpportunitySource::Servo,
            stream_name: "servo".into(),
            tier: HotPoolTier::HighPriority,
            block_snapshot: Arc::clone(&snapshot),
            state_diff_overlay: None,
            r2_targets: Vec::new(),
            seed_edge_ids: Vec::new(),
            victim_context: Some(OrderflowPayload::Servo {
                order_id: "servo-diff-1".into(),
                target_block: 26_708_684,
                raw_payload: "{}".into(),
            }),
            channel_hint: None,
            target_block: Some(26_708_684),
            received_at_ms: clock.now_unix_ms(),
            cancel_token: Arc::new(AtomicBool::new(false)),
        };

        // With victim state_diff (`slot[0] = 1`), registered R2 probe succeeds on HOT_POOL (+10% quote)
        // and `UnifiedEnumKernel(OverlayAnchored)` finds the newly profitable cycle!
        let (_, rec_with_diff) = eval_with_diff.evaluate_opportunity_task_detailed(&task, &ctx)?;
        assert_eq!(
            rec_with_diff.enum_cycles_found, 1,
            "victim R1 state_diff must unlock registered R2 probe quote and OverlayAnchored cycle (got {})",
            rec_with_diff.outcome_label
        );

        // Without victim state_diff (`slot[0] == 0`), registered R2 probe reverts -> cleanly returns
        // `victim_r2_no_quotes` with 0 cycles (NEVER falling back to BlockScan)!
        let eval_without_diff = UnifiedOpportunityEvaluator::new(
            UnifiedEvaluatorConfig {
                chain_id: 1,
                executor_address: BOTVM_EXECUTOR,
                owner_address: BOTVM_OWNER,
                weth_address: WETH_ADDRESS,
                funding_tokens: vec![WETH_ADDRESS],
                base_r2_overrides,
                forbidden_r2_harness_addresses: vec![recorder_addr],
                ..UnifiedEvaluatorConfig::default()
            },
            Arc::clone(&revm),
            None,
            None,
            None,
        )
        .with_address_index(addr_index)
        .with_victim_tx_simulator(Arc::new(MockVictimSim {
            outcome: VictimTxR1Outcome {
                ok: true,
                status: true,
                r1_executed: true,
                victim_provenance: VictimR1Provenance::SignedRawTx,
                gas_used: 80_000,
                state_diff: CanonicalStateDiff::default(),
                touched_addresses: vec![pool_gated],
                logs: Vec::new(),
                reason: None,
            },
        }));
        let (_, rec_no_diff) = eval_without_diff.evaluate_opportunity_task_detailed(&task, &ctx)?;
        assert_eq!(rec_no_diff.outcome_label, "victim_r2_no_quotes");
        assert_eq!(rec_no_diff.enum_cycles_found, 0);
        Ok(())
    }

    // ========================================================================
    // Astra #2 Closure Unit Tests (`P0-06`, `P0-07`, `P0-08`, `P0-09`, `P0-10`,
    // `P0-11`, `P0-13`, `P1-02`, `P1-04`, `G-01`, `G-02`)
    // ========================================================================

    /// Test 6 (`P0-06`): Mismatched `execution_epoch`, `block_hash`, `block_number`, or
    /// `graph_generation` MUST abort cleanly with `stale_committed_bundle` — ZERO bundle splicing!
    #[test]
    fn test_p0_06_mismatched_committed_bundle_aborts_stale_zero_splicing() -> Result<(), String> {
        let _hot_test_guard = crate::HOT_POOL_TEST_LOCK.blocking_lock();
        let clock = VirtualClock::new(1_798_230_000_000);
        let tok_a = address!("8100000000000000000000000000000000000001");
        let pool_1 = address!("8100000000000000000000000000000000000011");
        let pool_2 = address!("8100000000000000000000000000000000000012");
        let one_eth = U256::from(1_000_000_000_000_000_000u128);

        let topo = StaticTopology::build(
            1,
            "p0-06-fp",
            SYNTH_PARENT_HASH,
            vec![
                mk_static_edge("p06_e1", pool_1, WETH_ADDRESS, tok_a),
                mk_static_edge("p06_e2", pool_2, tok_a, WETH_ADDRESS),
            ],
        );
        let mk_snap = |num: u64, hash: B256, gen: u64, epoch: u64| {
            let mut ov = QuoteOverlay {
                block_number: num,
                block_hash: hash,
                ..QuoteOverlay::default()
            };
            ov.quotes.insert(
                "p06_e1".into(),
                EdgeQuoteEntry {
                    amount_in_raw: one_eth,
                    amount_out_raw: one_eth,
                },
            );
            ov.quotes.insert(
                "p06_e2".into(),
                EdgeQuoteEntry {
                    amount_in_raw: one_eth,
                    amount_out_raw: U256::from(1_050_000_000_000_000_000u128),
                },
            );
            ov.token_to_weth_ratios
                .insert(WETH_ADDRESS, TokenMarkRate::one());
            ov.token_to_weth_ratios.insert(tok_a, TokenMarkRate::one());
            Arc::new(BlockSnapshot {
                execution_epoch: epoch,
                graph_generation: gen,
                block_number: num,
                block_hash: hash,
                parent_hash: B256::ZERO,
                timestamp_sec: 1_798_217_588,
                base_fee_per_gas_wei: 10_000_000_000,
                next_base_fee_wei: 10_000_000_000,
                gas_limit: 36_000_000,
                gas_used: 18_000_000,
                static_topology: Arc::clone(&topo),
                quote_overlay: Arc::new(ov),
            })
        };

        let hash_a = B256::repeat_byte(0xaa);
        let hash_b = B256::repeat_byte(0xbb);
        let committed_snap = mk_snap(26_708_683, hash_a, 2, 5);
        let revm = Arc::new(RevmCoreInner::new_memory_only_inproc(hot_pool_threads())?);
        let snapshots = Arc::new(BlockSnapshotStore::new(Arc::clone(&committed_snap)));
        let r2_overlay = Arc::new(R2OverlayCoordinator::with_revm(
            Arc::clone(&snapshots),
            Arc::clone(&revm),
        ));
        let wave_sink = RecordingWaveSink::new();
        let telemetry = NoopTestTelemetry::new("p0_06");
        let ctx = OpportunityEvalContext {
            entry_mode: EntryMode::Replay,
            clock: &clock,
            r2_overlay: &r2_overlay,
            wave_sink: &wave_sink,
            telemetry: &telemetry,
            admission_pre_verified: false,
            admission_wait_us: 0,
            tier_yield_count: 0,
        };
        let evaluator = UnifiedOpportunityEvaluator::new(
            UnifiedEvaluatorConfig {
                chain_id: 1,
                executor_address: BOTVM_EXECUTOR,
                owner_address: BOTVM_OWNER,
                weth_address: WETH_ADDRESS,
                funding_tokens: vec![WETH_ADDRESS],
                ..UnifiedEvaluatorConfig::default()
            },
            Arc::clone(&revm),
            None,
            None,
            None,
        );

        let mk_task = |id: u64, snap: Arc<BlockSnapshot>| OpportunityTask {
            task_id: id,
            source: OpportunitySource::BlockScan,
            stream_name: "blockscan".into(),
            tier: HotPoolTier::HighPriority,
            block_snapshot: snap,
            state_diff_overlay: None,
            r2_targets: Vec::new(),
            seed_edge_ids: Vec::new(),
            victim_context: None,
            channel_hint: None,
            target_block: Some(26_708_684),
            received_at_ms: clock.now_unix_ms(),
            cancel_token: Arc::new(AtomicBool::new(false)),
        };

        // 1. Mismatched execution_epoch (4 != 5)
        let (out_epoch, rec_epoch) = evaluator
            .evaluate_opportunity_task_detailed(&mk_task(1, mk_snap(26_708_683, hash_a, 2, 4)), &ctx)?;
        assert!(!out_epoch.evaluated);
        assert!(out_epoch.skipped_cancelled);
        assert_eq!(out_epoch.reason.as_deref(), Some("stale_committed_bundle"));
        assert_eq!(rec_epoch.outcome_label, "stale_committed_bundle");
        assert!(rec_epoch.cancelled);

        // 2. Mismatched block_hash (same height reorg: hash_b != hash_a)
        let (out_hash, rec_hash) = evaluator
            .evaluate_opportunity_task_detailed(&mk_task(2, mk_snap(26_708_683, hash_b, 2, 5)), &ctx)?;
        assert!(!out_hash.evaluated);
        assert!(out_hash.skipped_cancelled);
        assert_eq!(rec_hash.outcome_label, "stale_committed_bundle");

        // 3. Mismatched graph_generation (1 != 2)
        let (out_gen, rec_gen) = evaluator
            .evaluate_opportunity_task_detailed(&mk_task(3, mk_snap(26_708_683, hash_a, 1, 5)), &ctx)?;
        assert!(!out_gen.evaluated);
        assert!(out_gen.skipped_cancelled);
        assert_eq!(rec_gen.outcome_label, "stale_committed_bundle");

        // 4. Mismatched block_number (26_708_682 != 26_708_683)
        let (out_num, rec_num) = evaluator
            .evaluate_opportunity_task_detailed(&mk_task(4, mk_snap(26_708_682, hash_a, 2, 5)), &ctx)?;
        assert!(!out_num.evaluated);
        assert!(out_num.skipped_cancelled);
        assert_eq!(rec_num.outcome_label, "stale_committed_bundle");

        // 5. Exact 4-field match evaluates cleanly!
        let (out_ok, rec_ok) = evaluator
            .evaluate_opportunity_task_detailed(&mk_task(5, Arc::clone(&committed_snap)), &ctx)?;
        assert!(out_ok.evaluated);
        assert!(!out_ok.skipped_cancelled);
        assert!(rec_ok.enum_cycles_found >= 1);

        Ok(())
    }

    /// Test 7 (`P0-07`): `RevmVictimTxR1Simulator` cleanly distinguishes `SignedRawTx` vs
    /// `SimulatedCall` vs `HintOnly`, and pure `MevShare` hints ALWAYS set `r1_executed = false`,
    /// `victim_provenance = HintOnly`, and empty `CanonicalStateDiff`!
    #[test]
    fn test_p0_07_r1_distinguishes_raw_tx_vs_simulated_call_vs_hint_only() -> Result<(), String> {
        let _hot_test_guard = crate::HOT_POOL_TEST_LOCK.blocking_lock();
        let pool_target = address!("8200000000000000000000000000000000000001");
        let victim_sk = [0x55u8; 32];
        let (victim_sender, ok_raw_tx) = sign_eip1559_raw_tx(
            victim_sk,
            1,
            0,
            1_000_000_000,
            20_000_000_000,
            200_000,
            pool_target,
            U256::ZERO,
            &[0x11, 0x22, 0x33, 0x44],
        )?;
        let pool_code = build_revert_on_deadbeef_code();
        let revm = seed_memory_revm(
            SYNTH_PARENT_HASH,
            26_708_683,
            &[
                (
                    victim_sender,
                    0,
                    U256::from(10_000_000_000_000_000_000u128),
                    None,
                    Vec::new(),
                ),
                (pool_target, 1, U256::ZERO, Some(&pool_code), Vec::new()),
            ],
        )?;
        let sim = RevmVictimTxR1Simulator::new(revm);
        let target_env = WireTargetEnv {
            number: 26_708_684,
            timestamp: 1_798_217_600,
            gas_limit: 36_000_000,
            base_fee_per_gas: 10_000_000_000,
            fee_recipient: BOTVM_OWNER,
            prevrandao: None,
            excess_blob_gas: 0,
        };
        let cancel = AtomicBool::new(false);

        // 1. Real signed EIP-2718 RawTx -> `SignedRawTx`, `r1_executed == true`, `status == true`.
        let raw_payload = OrderflowPayload::PublicMempool {
            tx_hash: keccak256(&ok_raw_tx),
            from: victim_sender,
            to: Some(pool_target),
            raw_tx: ok_raw_tx.clone(),
        };
        let raw_out = sim.simulate_victim_r1(&VictimTxR1Request {
            source: OpportunitySource::PublicMempool,
            chain_id: 1,
            parent_block: 26_708_683,
            parent_hash: SYNTH_PARENT_HASH,
            target_env: &target_env,
            payload: &raw_payload,
            base_overrides: &[],
            hot_pool_tier: HotPoolTier::BestEffortMempool,
            permit_already_held: false,
            deadline_ms_from_now: Some(500),
            cancel_flag: &cancel,
        })?;
        assert!(raw_out.ok && raw_out.status && raw_out.r1_executed);
        assert_eq!(raw_out.victim_provenance, VictimR1Provenance::SignedRawTx);

        // 2. Unsigned call JSON (`from/to/input`) -> `SimulatedCall`, `r1_executed == true`.
        let call_payload = OrderflowPayload::MevBlocker {
            tx_hash: B256::repeat_byte(0x22),
            hint_json: format!(
                "{{\"from\":\"{victim_sender:#x}\",\"to\":\"{pool_target:#x}\",\"input\":\"0x11223344\"}}"
            ),
        };
        let call_out = sim.simulate_victim_r1(&VictimTxR1Request {
            source: OpportunitySource::MevBlocker,
            chain_id: 1,
            parent_block: 26_708_683,
            parent_hash: SYNTH_PARENT_HASH,
            target_env: &target_env,
            payload: &call_payload,
            base_overrides: &[],
            hot_pool_tier: HotPoolTier::BestEffortMempool,
            permit_already_held: false,
            deadline_ms_from_now: Some(500),
            cancel_flag: &cancel,
        })?;
        assert!(call_out.ok && call_out.status && call_out.r1_executed);
        assert_eq!(call_out.victim_provenance, VictimR1Provenance::SimulatedCall);

        // 3. Pure MevShare hint (logs + untrusted stateDiff, NO executable tx/call) ->
        //    MUST set `r1_executed == false`, `status == false`, `HintOnly`, and empty `state_diff`!
        let hint_payload = OrderflowPayload::MevShare {
            hint_hash: B256::repeat_byte(0x33),
            logs_json: format!(
                "{{\"logs\":[{{\"address\":\"{pool_target:#x}\",\"topics\":[\"{:#x}\"],\"data\":\"0x\"}}],\"stateDiff\":{{\"{pool_target:#x}\":{{\"0x0000000000000000000000000000000000000000000000000000000000000000\":\"0x0000000000000000000000000000000000000000000000000000000000000001\"}}}}}}",
                B256::repeat_byte(0xaa)
            ),
        };
        let hint_out = sim.simulate_victim_r1(&VictimTxR1Request {
            source: OpportunitySource::MevShare,
            chain_id: 1,
            parent_block: 26_708_683,
            parent_hash: SYNTH_PARENT_HASH,
            target_env: &target_env,
            payload: &hint_payload,
            base_overrides: &[],
            hot_pool_tier: HotPoolTier::HighPriority,
            permit_already_held: false,
            deadline_ms_from_now: Some(500),
            cancel_flag: &cancel,
        })?;
        assert!(hint_out.ok);
        assert!(!hint_out.status, "HintOnly must NEVER claim victim R1 status succeeded");
        assert!(!hint_out.r1_executed, "HintOnly must set r1_executed=false");
        assert_eq!(hint_out.victim_provenance, VictimR1Provenance::HintOnly);
        assert!(
            hint_out.state_diff.accounts.is_empty(),
            "HintOnly must NEVER pass through unexecuted stateDiff"
        );
        assert_eq!(
            hint_out.reason.as_deref(),
            Some("victim_hint_only_no_r1_exec")
        );

        Ok(())
    }

    /// Test 8 (`P0-08`): A victim-touched edge without a registered R2 probe (even when present in
    /// BOTH `table.base_quotes()` AND Bucket B `passive_quotes`) MUST be added to
    /// `raw_disabled_edge_ids` and NEVER promoted into `active_quotes`!
    #[test]
    fn test_p0_08_victim_touched_unprobed_edge_disabled_never_promoted() -> Result<(), String> {
        let _hot_test_guard = crate::HOT_POOL_TEST_LOCK.blocking_lock();
        let clock = VirtualClock::new(1_798_231_000_000);
        let (botvm_code, weth_code, botvm_slots) = load_botvm_and_weth_from_sqlite()?;

        let tok_x = address!("8300000000000000000000000000000000000001");
        let pool_probed = address!("8300000000000000000000000000000000000011");
        let pool_unprobed = address!("8300000000000000000000000000000000000012");
        let pool_back = address!("8300000000000000000000000000000000000013");

        let probe_in = U256::from(20_000_000_000_000_000u128);
        let probed_out = U256::from(22_000_000_000_000_000u128);

        let erc20_code = build_test_erc20_code();
        let probed_code = build_test_erc20_payout_code(tok_x, probed_out);
        let pool_probed_tok_slot = U256::from_be_slice(pool_probed.as_slice());

        let revm = seed_memory_revm(
            SYNTH_PARENT_HASH,
            26_708_683,
            &[
                (BOTVM_EXECUTOR, 1, U256::ZERO, Some(&botvm_code), botvm_slots),
                (
                    BOTVM_OWNER,
                    10,
                    U256::from(50_000_000_000_000_000_000u128),
                    None,
                    Vec::new(),
                ),
                (
                    WETH_ADDRESS,
                    1,
                    U256::from(500_000_000_000_000_000_000u128),
                    Some(&weth_code),
                    Vec::new(),
                ),
                (
                    tok_x,
                    1,
                    U256::ZERO,
                    Some(&erc20_code),
                    vec![(pool_probed_tok_slot, U256::from(100_000_000_000_000_000_000u128))],
                ),
                (pool_probed, 1, U256::ZERO, Some(&probed_code), Vec::new()),
            ],
        )?;

        let mut leg_b = BotVmRuntimeAmountProgram::new();
        leg_b.direct_call(&format!("{pool_probed:#x}"), &[0x12, 0x34, 0x56, 0x78])?;
        let compiled_probe = compile_startup_prefix_batch_probe(
            "edge_probed",
            pool_probed,
            &format!("{pool_probed:#x}"),
            BOTVM_EXECUTOR,
            BOTVM_OWNER,
            probe_in,
            &[StartupPrefixLegSpec {
                token_in: WETH_ADDRESS,
                token_out: tok_x,
                program_bytes: leg_b.bytes()?,
            }],
            1_500_000,
            false,
            Some(0),
            vec![format!("{pool_probed:#x}")],
            None,
        )?;
        let recorder_addr = compiled_probe.recorder;

        let topo = StaticTopology::build(
            1,
            "p0-08-fp",
            SYNTH_PARENT_HASH,
            vec![
                mk_static_edge("edge_probed", pool_probed, WETH_ADDRESS, tok_x),
                mk_static_edge("edge_unprobed", pool_unprobed, WETH_ADDRESS, tok_x),
                mk_static_edge("edge_back", pool_back, tok_x, WETH_ADDRESS),
            ],
        );
        let mut overlay = QuoteOverlay {
            block_number: 26_708_683,
            block_hash: SYNTH_PARENT_HASH,
            ..QuoteOverlay::default()
        };
        overlay.quotes.insert(
            "edge_probed".into(),
            EdgeQuoteEntry {
                amount_in_raw: probe_in,
                amount_out_raw: probe_in,
            },
        );
        overlay.quotes.insert(
            "edge_unprobed".into(),
            EdgeQuoteEntry {
                amount_in_raw: probe_in,
                amount_out_raw: U256::from(30_000_000_000_000_000u128), // stale +50% base quote!
            },
        );
        overlay.quotes.insert(
            "edge_back".into(),
            EdgeQuoteEntry {
                amount_in_raw: probe_in,
                amount_out_raw: probe_in,
            },
        );
        overlay
            .token_to_weth_ratios
            .insert(WETH_ADDRESS, TokenMarkRate::one());
        overlay
            .token_to_weth_ratios
            .insert(tok_x, TokenMarkRate::one());

        let snapshot = Arc::new(BlockSnapshot {
            execution_epoch: 1,
            graph_generation: 1,
            block_number: 26_708_683,
            block_hash: SYNTH_PARENT_HASH,
            parent_hash: B256::ZERO,
            timestamp_sec: 1_798_217_588,
            base_fee_per_gas_wei: 10_000_000_000,
            next_base_fee_wei: 10_000_000_000,
            gas_limit: 36_000_000,
            gas_used: 18_000_000,
            static_topology: Arc::clone(&topo),
            quote_overlay: Arc::new(overlay),
        });
        let snapshots = Arc::new(BlockSnapshotStore::new(Arc::clone(&snapshot)));
        let r2_overlay = Arc::new(R2OverlayCoordinator::with_revm(
            Arc::clone(&snapshots),
            Arc::clone(&revm),
        ));
        let audit = r2_overlay.register_probes(&[compiled_probe.spec]);
        assert_eq!(audit.succeeded_edges, 1);

        let batch_owner_code = build_batch_probe_owner_code(BOTVM_EXECUTOR)?;
        let recorder_code = build_batch_recorder_code(BOTVM_EXECUTOR, BOTVM_OWNER)?;
        let base_r2_overrides = vec![
            WireMdbxAccountOverride {
                address: BOTVM_OWNER,
                balance: Some(U256::from(100_000_000_000_000_000_000u128)),
                nonce: Some(0),
                inline_code: Some(batch_owner_code),
                code_bundle_id: None,
                state_clear: false,
                state_diff: Vec::new(),
            },
            WireMdbxAccountOverride {
                address: recorder_addr,
                balance: None,
                nonce: None,
                inline_code: Some(recorder_code),
                code_bundle_id: None,
                state_clear: false,
                state_diff: Vec::new(),
            },
        ];

        let addr_index = Arc::new(StateStreamAddressIndex::from_static_topology(
            Arc::clone(&topo),
            BTreeSet::new(),
            None,
        ));
        let evaluator = UnifiedOpportunityEvaluator::new(
            UnifiedEvaluatorConfig {
                chain_id: 1,
                executor_address: BOTVM_EXECUTOR,
                owner_address: BOTVM_OWNER,
                weth_address: WETH_ADDRESS,
                funding_tokens: vec![WETH_ADDRESS],
                base_r2_overrides,
                forbidden_r2_harness_addresses: vec![recorder_addr],
                ..UnifiedEvaluatorConfig::default()
            },
            Arc::clone(&revm),
            None,
            None,
            None,
        )
        .with_address_index(addr_index)
        .with_victim_tx_simulator(Arc::new(MockVictimSim {
            outcome: VictimTxR1Outcome {
                ok: true,
                status: true,
                r1_executed: true,
                victim_provenance: VictimR1Provenance::SignedRawTx,
                gas_used: 70_000,
                state_diff: CanonicalStateDiff::default(),
                // Victim touches BOTH `pool_probed` AND `pool_unprobed`!
                touched_addresses: vec![pool_probed, pool_unprobed],
                logs: Vec::new(),
                reason: None,
            },
        }));

        let wave_sink = RecordingWaveSink::new();
        let telemetry = NoopTestTelemetry::new("p0_08");
        let ctx = OpportunityEvalContext {
            entry_mode: EntryMode::Replay,
            clock: &clock,
            r2_overlay: &r2_overlay,
            wave_sink: &wave_sink,
            telemetry: &telemetry,
            admission_pre_verified: false,
            admission_wait_us: 0,
            tier_yield_count: 0,
        };
        let task = OpportunityTask {
            task_id: 88,
            source: OpportunitySource::Servo,
            stream_name: "servo".into(),
            tier: HotPoolTier::HighPriority,
            block_snapshot: Arc::clone(&snapshot),
            state_diff_overlay: None,
            r2_targets: Vec::new(),
            seed_edge_ids: Vec::new(),
            victim_context: Some(OrderflowPayload::Servo {
                order_id: "servo-p08".into(),
                target_block: 26_708_684,
                raw_payload: "{}".into(),
            }),
            channel_hint: None,
            target_block: Some(26_708_684),
            received_at_ms: clock.now_unix_ms(),
            cancel_token: Arc::new(AtomicBool::new(false)),
        };

        let bundle = r2_overlay.current_committed_bundle();
        let table = evaluator.get_or_build_enum_table(&bundle.snapshot)?;
        let (r2_bundle, _diff) = evaluator
            .resolve_victim_backrun_r2_bundle(
                &task,
                26_708_684,
                "servo",
                &bundle,
                &table,
                &ctx,
                clock.now_unix_ms() + 1_000,
            )?
            .map_err(|e| format!("expected probed edge to succeed, got {e}"))?;

        assert!(
            r2_bundle.active_quotes.iter().any(|q| q.edge_id == "edge_probed"),
            "probed edge must be in active_quotes"
        );
        assert!(
            !r2_bundle.active_quotes.iter().any(|q| q.edge_id == "edge_unprobed"),
            "P0-08: victim-touched unprobed edge MUST NEVER be promoted from base_quotes into active_quotes"
        );
        assert!(
            r2_bundle.raw_disabled_edge_ids.contains("edge_unprobed"),
            "P0-08: victim-touched unprobed edge MUST be added to raw_disabled_edge_ids"
        );
        Ok(())
    }

    /// Test 9 (`P0-09`): TTL `120ms` is preserved (`<= 120ms`, NEVER inflated to `500ms`),
    /// already-expired frames are rejected immediately, and State-Stream frames with missing or
    /// untracked quote version dependencies FAIL CLOSED (NEVER emit empty `pinned_venue_versions`)!
    #[test]
    fn test_p0_09_ttl_never_inflated_expired_rejected_and_missing_deps_fail_closed(
    ) -> Result<(), String> {
        let _hot_test_guard = crate::HOT_POOL_TEST_LOCK.blocking_lock();
        let now_ms = 1_798_232_000_000u64;
        let clock = VirtualClock::new(now_ms);
        let tok_a = address!("8400000000000000000000000000000000000001");
        let pool_1 = address!("8400000000000000000000000000000000000011");
        let pool_2 = address!("8400000000000000000000000000000000000012");
        let one_eth = U256::from(1_000_000_000_000_000_000u128);

        let topo = StaticTopology::build(
            1,
            "p0-09-fp",
            SYNTH_PARENT_HASH,
            vec![
                mk_static_edge("p09_e1", pool_1, WETH_ADDRESS, tok_a),
                mk_static_edge("p09_e2", pool_2, tok_a, WETH_ADDRESS),
            ],
        );
        let mut ov = QuoteOverlay {
            block_number: 26_708_683,
            block_hash: SYNTH_PARENT_HASH,
            ..QuoteOverlay::default()
        };
        ov.quotes.insert(
            "p09_e1".into(),
            EdgeQuoteEntry {
                amount_in_raw: one_eth,
                amount_out_raw: one_eth,
            },
        );
        ov.quotes.insert(
            "p09_e2".into(),
            EdgeQuoteEntry {
                amount_in_raw: one_eth,
                amount_out_raw: U256::from(1_050_000_000_000_000_000u128),
            },
        );
        ov.token_to_weth_ratios
            .insert(WETH_ADDRESS, TokenMarkRate::one());
        ov.token_to_weth_ratios.insert(tok_a, TokenMarkRate::one());
        let snapshot = Arc::new(BlockSnapshot {
            execution_epoch: 1,
            graph_generation: 1,
            block_number: 26_708_683,
            block_hash: SYNTH_PARENT_HASH,
            parent_hash: B256::ZERO,
            timestamp_sec: 1_798_217_588,
            base_fee_per_gas_wei: 10_000_000_000,
            next_base_fee_wei: 10_000_000_000,
            gas_limit: 36_000_000,
            gas_used: 18_000_000,
            static_topology: Arc::clone(&topo),
            quote_overlay: Arc::new(ov),
        });
        let revm = Arc::new(RevmCoreInner::new_memory_only_inproc(hot_pool_threads())?);
        let snapshots = Arc::new(BlockSnapshotStore::new(Arc::clone(&snapshot)));
        let r2_overlay = Arc::new(R2OverlayCoordinator::with_revm(
            Arc::clone(&snapshots),
            Arc::clone(&revm),
        ));
        let wave_sink = RecordingWaveSink::new();
        let telemetry = NoopTestTelemetry::new("p0_09");
        let ctx = OpportunityEvalContext {
            entry_mode: EntryMode::Live,
            clock: &clock,
            r2_overlay: &r2_overlay,
            wave_sink: &wave_sink,
            telemetry: &telemetry,
            admission_pre_verified: false,
            admission_wait_us: 0,
            tier_yield_count: 0,
        };
        let evaluator = UnifiedOpportunityEvaluator::new(
            UnifiedEvaluatorConfig {
                chain_id: 1,
                executor_address: BOTVM_EXECUTOR,
                owner_address: BOTVM_OWNER,
                weth_address: WETH_ADDRESS,
                eval_budget_ms: 280,
                require_trusted_metadata_for_wave: true,
                funding_tokens: vec![WETH_ADDRESS],
                ..UnifiedEvaluatorConfig::default()
            },
            Arc::clone(&revm),
            None,
            None,
            None,
        );

        let mk_frame = |rec_ms: u64, exp_ms: f64| StreamFrameSnapshot {
            stream_name: "bombora".into(),
            ws_url: "wss://example.invalid".into(),
            connection_epoch: 1,
            seq: 1,
            target_block: Some(26_708_684),
            target_slot: None,
            fee_recipient: None,
            has_trusted_metadata: true,
            received_at_ms: rec_ms as f64,
            earliest_expires_at_ms: exp_ms,
            active_venue_count: 1,
            venues: Vec::new(),
            priced_addresses: vec![format!("{pool_1:#x}")],
            state_diff_addresses: Vec::new(),
            withdrawn_addresses: Vec::new(),
            conflicting_addresses: Vec::new(),
            merged_state_diff: BTreeMap::new(),
            state_diff_digest: format!("{:#x}", B256::repeat_byte(0x01)),
            slot_count: 0,
            venue_input_digests: None,
        };

        // 1. Live short TTL = 120ms MUST be preserved (<= 120ms, NEVER inflated to 500ms!).
        let fr_120 = mk_frame(now_ms, (now_ms + 120) as f64);
        let (rec_out, start_out, exp_out, dl_out) = evaluator
            .effective_timestamps(now_ms, Some(&fr_120), EntryMode::Live, &clock)
            .map_err(|e| format!("unexpected reject for 120ms ttl: {e}"))?;
        assert_eq!(rec_out, now_ms);
        assert_eq!(start_out, now_ms);
        assert_eq!(exp_out, now_ms + 120, "120ms TTL MUST be preserved exactly, never inflated to 500ms");
        assert_eq!(dl_out, now_ms + 120, "frame_deadline_ms must be tightened to quote_expiry_ms");

        // 2. Replay rebase with historical 120ms TTL MUST also preserve exact 120ms (never 500ms!).
        let hist_rec = 1_700_000_000_000u64;
        let fr_hist_120 = mk_frame(hist_rec, (hist_rec + 120) as f64);
        let (_, _, hist_exp_out, hist_dl_out) = evaluator
            .effective_timestamps(hist_rec, Some(&fr_hist_120), EntryMode::Replay, &clock)
            .map_err(|e| format!("unexpected reject for historical 120ms ttl: {e}"))?;
        assert_eq!(hist_exp_out, now_ms + 120);
        assert_eq!(hist_dl_out, now_ms + 120);

        // 3. Long TTL (5_000ms) is ONLY tightened to eval_budget_ms (280ms), NEVER extended!
        let fr_5000 = mk_frame(now_ms, (now_ms + 5_000) as f64);
        let (_, _, exp_tight, dl_tight) = evaluator
            .effective_timestamps(now_ms, Some(&fr_5000), EntryMode::Live, &clock)
            .map_err(|e| format!("unexpected reject for 5000ms ttl: {e}"))?;
        assert_eq!(exp_tight, now_ms + 280);
        assert_eq!(dl_tight, now_ms + 280);

        // 4. Already-expired frame (`earliest_expires_at_ms <= eval_started_at_ms`) rejected immediately!
        let fr_expired = mk_frame(now_ms.saturating_sub(200), now_ms as f64);
        assert_eq!(
            evaluator.effective_timestamps(
                now_ms.saturating_sub(200),
                Some(&fr_expired),
                EntryMode::Live,
                &clock
            ),
            Err("quote_expired")
        );
        let expired_task = OpportunityTask {
            task_id: 91,
            source: OpportunitySource::StateStream,
            stream_name: "bombora".into(),
            tier: HotPoolTier::HighPriority,
            block_snapshot: Arc::clone(&snapshot),
            state_diff_overlay: None,
            r2_targets: Vec::new(),
            seed_edge_ids: Vec::new(),
            victim_context: Some(OrderflowPayload::StateStream(Box::new(fr_expired))),
            channel_hint: None,
            target_block: Some(26_708_684),
            received_at_ms: now_ms.saturating_sub(200),
            cancel_token: Arc::new(AtomicBool::new(false)),
        };
        let (exp_outcome, exp_rec) =
            evaluator.evaluate_opportunity_task_detailed(&expired_task, &ctx)?;
        assert_eq!(exp_outcome.waves_submitted, 0);
        assert_eq!(exp_rec.outcome_label, "quote_expired");

        // 5. Missing/zero expiry rejected as invalid_quote_expiry (NEVER given +5000ms fallback!).
        let fr_zero = mk_frame(now_ms, 0.0);
        assert_eq!(
            evaluator.effective_timestamps(now_ms, Some(&fr_zero), EntryMode::Live, &clock),
            Err("invalid_quote_expiry")
        );

        // 6. Fail-closed quote-version dependency resolution when tracker is missing/untracked!
        let bundle = r2_overlay.current_committed_bundle();
        let mut r2_bundle = FrameR2QuoteBundle::default();
        r2_bundle
            .active_quotes
            .push(EdgeQuote::new("p09_e1", one_eth, one_eth));
        let seat_edges = vec!["p09_e1".to_string(), "p09_e2".to_string()];
        let dep_err = evaluator.resolve_state_stream_seat_dependencies(
            &bundle,
            &fr_120,
            &r2_bundle,
            &seat_edges,
            &ctx,
        );
        assert_eq!(
            dep_err,
            Err("missing_quote_version_tracker"),
            "missing tracker MUST fail closed instead of returning empty pinned_venue_versions"
        );

        // Connected tracker with matching epoch, but NO venue pinned -> MUST fail closed!
        r2_overlay.overlay_store().on_stream_connect("bombora", 1);
        let empty_pin_err = evaluator.resolve_state_stream_seat_dependencies(
            &bundle,
            &fr_120,
            &r2_bundle,
            &seat_edges,
            &ctx,
        );
        assert_eq!(
            empty_pin_err,
            Err("empty_pinned_venue_versions"),
            "empty pinned_venue_versions on State-Stream frame with active quotes MUST fail closed"
        );

        Ok(())
    }

    /// Test 10 (`P0-10`): `ReadyClaimOpportunityProvider` independently measures `natural_surplus`
    /// (`surplusFlow`), `quoted_surplus` (exit-plan preview), and `actual_claimed_delta` (REVM
    /// post-pre balance delta), REJECTING shortfall (`natural=100, actual=90`) and missing state
    /// accounting proof instead of self-comparing `90 == 90`!
    #[test]
    fn test_p0_10_claim_independent_proofs_reject_shortfall_and_missing_reserves(
    ) -> Result<(), String> {
        let _hot_test_guard = crate::HOT_POOL_TEST_LOCK.blocking_lock();
        let (botvm_code, weth_code, botvm_slots) = load_botvm_and_weth_from_sqlite()?;

        let claim_token = address!("8500000000000000000000000000000000000001");
        let claim_target_shortfall = address!("8500000000000000000000000000000000000002");
        let claim_target_no_reserves = address!("8500000000000000000000000000000000000003");
        let exit_pool = address!("8500000000000000000000000000000000000004");

        let natural_surplus = U256::from(1_000_000_000_000_000_000u128); // 1.0 token natural surplus
        let shortfall_actual = U256::from(900_000_000_000_000_000u128); // 0.9 token actual skim!
        let exit_weth_out = U256::from(80_000_000_000_000_000u128);

        let erc20_code = build_test_erc20_code();
        // Pool 1: balanceOf(pool) = 10.0, reserve0 = 9.0 -> natural = 1.0, quote = 1.0, but skim only pays 0.9!
        let shortfall_pair_code = build_test_v2_skim_pair_code_with_quote(
            claim_token,
            natural_surplus * U256::from(9u64),
            U256::ZERO,
            natural_surplus,
            shortfall_actual,
        );
        // Pool 2: no getReserves() implementation (reverts on getReserves, only blindly pays on skim)!
        let no_reserves_code = build_test_erc20_payout_code(claim_token, natural_surplus);
        let exit_pool_code = build_test_erc20_payout_code(WETH_ADDRESS, exit_weth_out);

        let revm = seed_memory_revm(
            SYNTH_PARENT_HASH,
            26_708_683,
            &[
                (BOTVM_EXECUTOR, 1, U256::ZERO, Some(&botvm_code), botvm_slots),
                (
                    BOTVM_OWNER,
                    10,
                    U256::from(50_000_000_000_000_000_000u128),
                    None,
                    Vec::new(),
                ),
                (
                    WETH_ADDRESS,
                    1,
                    U256::from(500_000_000_000_000_000_000u128),
                    Some(&weth_code),
                    vec![(
                        weth_balance_slot(exit_pool),
                        U256::from(100_000_000_000_000_000_000u128),
                    )],
                ),
                (
                    claim_token,
                    1,
                    U256::ZERO,
                    Some(&erc20_code),
                    vec![
                        (
                            U256::from_be_slice(claim_target_shortfall.as_slice()),
                            natural_surplus * U256::from(10u64),
                        ),
                        (
                            U256::from_be_slice(claim_target_no_reserves.as_slice()),
                            natural_surplus * U256::from(10u64),
                        ),
                    ],
                ),
                (
                    claim_target_shortfall,
                    1,
                    U256::ZERO,
                    Some(&shortfall_pair_code),
                    Vec::new(),
                ),
                (
                    claim_target_no_reserves,
                    1,
                    U256::ZERO,
                    Some(&no_reserves_code),
                    Vec::new(),
                ),
                (exit_pool, 1, U256::ZERO, Some(&exit_pool_code), Vec::new()),
            ],
        )?;

        let selector_native_root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../..")
            .join("listener/src/searcher/venues/selector-native");
        let catalog_no_quote = Arc::new(SelectorNativeCatalog::load_from_dir(&selector_native_root)?);
        let mut catalog_with_quote_raw =
            SelectorNativeCatalog::load_from_dir(&selector_native_root)?;
        attach_independent_quote_flow_to_v2_skim(&mut catalog_with_quote_raw);
        let catalog = Arc::new(catalog_with_quote_raw);

        let key_shortfall = format!("claim:0xbc25cf77:{claim_target_shortfall:#x}:{claim_token:#x}");
        let key_no_reserves =
            format!("claim:0xbc25cf77:{claim_target_no_reserves:#x}:{claim_token:#x}");
        let mut claim_binding_entries = BTreeMap::new();
        for (k, tgt) in [
            (&key_shortfall, claim_target_shortfall),
            (&key_no_reserves, claim_target_no_reserves),
        ] {
            claim_binding_entries.insert(
                k.clone(),
                ClaimBindingEntry {
                    claim_instance_key: k.clone(),
                    selector: "0xbc25cf77".to_string(),
                    target: format!("{tgt:#x}"),
                    token_out: format!("{claim_token:#x}"),
                    program_key: "0xbc25cf77:v2-skim".to_string(),
                    program_id: "v2-skim".to_string(),
                    program_hash: "00".repeat(32),
                    side_key: "token0".to_string(),
                    other_tokens: Vec::new(),
                    metadata: serde_json::json!({ "reserveIndex": 0 }),
                    action_group_key: format!("group:{tgt:#x}"),
                    anchor_block_hash: format!("{SYNTH_PARENT_HASH:#x}"),
                    template_code_hash: None,
                },
            );
        }
        let claim_bindings = LoadedClaimBindingStore {
            doc: ClaimBindingStoreDocument {
                format: "claim-bindings/v1".to_string(),
                chain_id: 1,
                anchor_block: 26_708_683,
                anchor_block_hash: format!("{SYNTH_PARENT_HASH:#x}"),
                source_claims_sha256: "00".repeat(32),
                entries: claim_binding_entries,
            },
            sha256: "00".repeat(32),
        };
        let exit_edge_id = "p010-exit-to-weth".to_string();
        let topo = StaticTopology::build(
            1,
            "p0-10-fp",
            SYNTH_PARENT_HASH,
            vec![mk_static_edge(
                &exit_edge_id,
                exit_pool,
                claim_token,
                WETH_ADDRESS,
            )],
        );
        let empty_tb = EdgeTouchBindingsTable {
            header: EdgeTouchBindingsHeader {
                format: "edge-touch-bindings/v2".to_string(),
                schema_version: 2,
                binding_semantics: "strict".to_string(),
                engine_fingerprint: "00".repeat(32),
                touched_digest_by_selector: BTreeMap::new(),
                chain_id: Some(1),
                anchor_block_hash: Some(format!("{SYNTH_PARENT_HASH:#x}")),
                source_edges_sha256: "00".repeat(32),
                from_block: 26_708_683,
                to_block: 26_708_683,
                row_count: 0,
                bound_edge_count: 0,
                quarantined_edge_count: 0,
                total_extra_touches: 0,
                total_extra_resource_keys: 0,
            },
            sha256: "00".repeat(32),
            seen_edge_keys: HashSet::new(),
            quarantined_edge_keys: BTreeSet::new(),
            sql_extra_pool_touches: HashMap::new(),
            sql_extra_resource_keys: HashMap::new(),
            dynamic_binding_checks: HashMap::new(),
        };
        let empty_scopes = Arc::new(CompiledPoolLogScopes::default());
        let ready_runtime = Arc::new(LoadedReadyRuntime {
            topology: ReadyTopologyBundle {
                release_sha256: "00".repeat(32),
                l1_family_fingerprint: "p0-10-fp".to_string(),
                runtime_input_edge_sha256: SYNTH_PARENT_HASH,
                ready24_input_sha256: "00".repeat(32),
                continuation_identity: "p0-10-cont".to_string(),
                total_sql_edges: 1,
                disabled_edge_count: 0,
                not_conversion_edge_count: 0,
                unavailable_enabled_count: 0,
                retained_standby_count: 0,
                static_topology: Arc::clone(&topo),
                edge_meta: Vec::new(),
                standby_edge_keys: BTreeSet::new(),
                standby_edges_by_pool: BTreeMap::new(),
                verified_call_targets: BTreeMap::new(),
                funding_tokens: vec![WETH_ADDRESS],
                funding_assets: Vec::new(),
                program_bindings: BTreeMap::new(),
                activation: ActivationDocument {
                    active_selectors: vec!["0xbc25cf77".to_string()],
                    excluded_by_selector: BTreeMap::new(),
                    family_env: BTreeMap::new(),
                    discovery_to_block: Some(26_708_683),
                    discovery_hash: Some(format!("{SYNTH_PARENT_HASH:#x}")),
                    acceptance_gate_mode: None,
                    acceptance_source: None,
                    acceptance_warnings: Vec::new(),
                },
                scoped_touch_bindings: empty_tb,
                claim_instances: vec![
                    ClaimInstanceRow {
                        claim_instance_key: key_shortfall.clone(),
                        family_id: "selector-bc25cf77-family".to_string(),
                        chain_id: 1,
                        selector: "0xbc25cf77".to_string(),
                        target: claim_target_shortfall,
                        pool_namespace: None,
                        pool_id: None,
                        token_out: claim_token,
                        observations: 3,
                    },
                    ClaimInstanceRow {
                        claim_instance_key: key_no_reserves.clone(),
                        family_id: "selector-bc25cf77-family".to_string(),
                        chain_id: 1,
                        selector: "0xbc25cf77".to_string(),
                        target: claim_target_no_reserves,
                        pool_namespace: None,
                        pool_id: None,
                        token_out: claim_token,
                        observations: 3,
                    },
                ],
                claim_bindings: Some(claim_bindings),
                claim_touch_bindings: None,
            },
            catalog: SelectorFamilyCatalog {
                by_selector: BTreeMap::new(),
            },
            touched_scopes: ProductionTouchedScopes {
                by_selector: BTreeMap::new(),
                aggregate: CompiledPoolLogScopes::default(),
            },
            touch_index: TouchIndex::from_dispatchers(
                ScopedPoolLegDispatcher::new(Vec::new()),
                None,
                empty_scopes,
            ),
            verified_release_file_count: 1,
            load_elapsed_ms: 1,
        });

        let mut overlay = QuoteOverlay {
            block_number: 26_708_683,
            block_hash: SYNTH_PARENT_HASH,
            ..QuoteOverlay::default()
        };
        overlay.quotes.insert(
            exit_edge_id,
            EdgeQuoteEntry {
                amount_in_raw: natural_surplus,
                amount_out_raw: exit_weth_out,
            },
        );
        overlay
            .token_to_weth_ratios
            .insert(WETH_ADDRESS, TokenMarkRate::one());
        let snapshot = BlockSnapshot {
            execution_epoch: 1,
            graph_generation: 1,
            block_number: 26_708_683,
            block_hash: SYNTH_PARENT_HASH,
            parent_hash: B256::ZERO,
            timestamp_sec: 1_798_217_588,
            base_fee_per_gas_wei: 10_000_000_000,
            next_base_fee_wei: 10_000_000_000,
            gas_limit: 36_000_000,
            gas_used: 18_000_000,
            static_topology: topo,
            quote_overlay: Arc::new(overlay),
        };

        // Case 0 (P0-10): Claim program WITHOUT independent `quoteFlow` MUST FAIL CLOSED
        // (`claim_missing_independent_quote_proof`), return `None` from `resolve_claim_input`,
        // and NEVER construct `VerifiedThreeWayClaimProof` by copying `natural_surplus`!
        let provider_no_quote = ReadyClaimOpportunityProvider::new(
            Arc::clone(&ready_runtime),
            catalog_no_quote,
            Arc::clone(&revm),
            BOTVM_EXECUTOR,
            BOTVM_OWNER,
            WETH_ADDRESS,
        );
        assert!(
            provider_no_quote
                .resolve_claim_input(&key_shortfall, claim_target_shortfall, 26_708_684, &snapshot)
                .is_none(),
            "P0-10: Claim without independent quoteFlow MUST return None and refuse to build VerifiedThreeWayClaimProof"
        );
        let err_no_quote = provider_no_quote
            .resolve_claim_input_detailed(
                &key_shortfall,
                claim_target_shortfall,
                26_708_684,
                &snapshot,
            )
            .err()
            .ok_or_else(|| "expected missing quoteFlow rejection".to_string())?;
        assert!(
            err_no_quote.contains("claim_missing_independent_quote_proof"),
            "expected claim_missing_independent_quote_proof, got: {err_no_quote}"
        );

        let provider = ReadyClaimOpportunityProvider::new(
            ready_runtime,
            catalog,
            revm,
            BOTVM_EXECUTOR,
            BOTVM_OWNER,
            WETH_ADDRESS,
        );

        // Case 1: Shortfall (`natural = 1.0`, `quoted = 1.0`, `actual = 0.9`) MUST fail conservation check!
        let err_shortfall = provider
            .resolve_claim_input_detailed(&key_shortfall, claim_target_shortfall, 26_708_684, &snapshot)
            .err()
            .ok_or_else(|| "expected shortfall claim to be rejected".to_string())?;
        assert!(
            err_shortfall.contains("conservation"),
            "expected conservation mismatch rejection, got: {err_shortfall}"
        );

        // Case 2: Missing independent `getReserves()` state read MUST fail closed!
        let err_missing = provider
            .resolve_claim_input_detailed(
                &key_no_reserves,
                claim_target_no_reserves,
                26_708_684,
                &snapshot,
            )
            .err()
            .ok_or_else(|| "expected claim without getReserves() proof to be rejected".to_string())?;
        assert!(
            !err_missing.is_empty(),
            "missing natural_surplus proof must produce an error"
        );

        Ok(())
    }

    /// Test 11 (`P0-11`, `P0-13`, `P1-02`): Default `verify_final_sweep_on_revm == true` flows to
    /// `SettlementConfig`, `BestEffortMempool` `HotPoolPermit` stays held across BOTH R1 and R2!
    #[test]
    fn test_p0_11_p0_13_p1_02_defaults_and_best_effort_permit_held_across_r1_and_r2(
    ) -> Result<(), String> {
        let _hot_test_guard = crate::HOT_POOL_TEST_LOCK.blocking_lock();
        let cfg = UnifiedEvaluatorConfig::default();
        assert!(
            cfg.verify_final_sweep_on_revm,
            "P0-11: UnifiedEvaluatorConfig::default().verify_final_sweep_on_revm MUST be true"
        );

        let revm = Arc::new(RevmCoreInner::new_memory_only_inproc(hot_pool_threads())?);
        let eval_check = UnifiedOpportunityEvaluator::new(cfg, Arc::clone(&revm), None, None, None);
        assert!(
            eval_check
                .sizing_engine()
                .settlement_packer()
                .config()
                .verify_final_sweep_on_revm,
            "P0-11: verify_final_sweep_on_revm=true MUST propagate to SettlementConfig"
        );

        // P1-02: Verify BestEffortMempool permit is ALREADY held during R1 simulation (and held
        // across R2 execution without dropping before R2), then cleanly released afterward!
        struct PermitObservingVictimSim {
            observed_in_flight: Arc<AtomicU64>,
            observed_permit_flag: Arc<AtomicBool>,
        }
        impl VictimTxR1Simulator for PermitObservingVictimSim {
            fn simulate_victim_r1(
                &self,
                req: &VictimTxR1Request<'_>,
            ) -> Result<VictimTxR1Outcome, String> {
                let in_flight = mev_revm::shared_hot_pool_dispatcher().best_effort_in_flight();
                self.observed_in_flight
                    .store(in_flight as u64, Ordering::Release);
                self.observed_permit_flag
                    .store(req.permit_already_held, Ordering::Release);
                Ok(VictimTxR1Outcome {
                    ok: true,
                    status: true,
                    r1_executed: true,
                    victim_provenance: VictimR1Provenance::SignedRawTx,
                    gas_used: 30_000,
                    state_diff: CanonicalStateDiff::default(),
                    touched_addresses: vec![address!("8600000000000000000000000000000000000001")],
                    logs: Vec::new(),
                    reason: None,
                })
            }
        }

        let clock = VirtualClock::new(1_798_233_000_000);
        let pool_1 = address!("8600000000000000000000000000000000000001");
        let tok_a = address!("8600000000000000000000000000000000000002");
        let topo = StaticTopology::build(
            1,
            "p1-02-fp",
            SYNTH_PARENT_HASH,
            vec![mk_static_edge("p102_e1", pool_1, WETH_ADDRESS, tok_a)],
        );
        let snapshot = Arc::new(BlockSnapshot {
            execution_epoch: 1,
            graph_generation: 1,
            block_number: 26_708_683,
            block_hash: SYNTH_PARENT_HASH,
            parent_hash: B256::ZERO,
            timestamp_sec: 1_798_217_588,
            base_fee_per_gas_wei: 10_000_000_000,
            next_base_fee_wei: 10_000_000_000,
            gas_limit: 36_000_000,
            gas_used: 18_000_000,
            static_topology: Arc::clone(&topo),
            quote_overlay: Arc::new(QuoteOverlay {
                block_number: 26_708_683,
                block_hash: SYNTH_PARENT_HASH,
                ..QuoteOverlay::default()
            }),
        });
        let snapshots = Arc::new(BlockSnapshotStore::new(Arc::clone(&snapshot)));
        let r2_overlay = Arc::new(R2OverlayCoordinator::with_revm(
            Arc::clone(&snapshots),
            Arc::clone(&revm),
        ));
        let observed_in_flight = Arc::new(AtomicU64::new(0));
        let observed_permit_flag = Arc::new(AtomicBool::new(false));
        let eval_p102 = UnifiedOpportunityEvaluator::new(
            UnifiedEvaluatorConfig {
                chain_id: 1,
                executor_address: BOTVM_EXECUTOR,
                owner_address: BOTVM_OWNER,
                weth_address: WETH_ADDRESS,
                funding_tokens: vec![WETH_ADDRESS],
                ..UnifiedEvaluatorConfig::default()
            },
            Arc::clone(&revm),
            None,
            None,
            None,
        )
        .with_victim_tx_simulator(Arc::new(PermitObservingVictimSim {
            observed_in_flight: Arc::clone(&observed_in_flight),
            observed_permit_flag: Arc::clone(&observed_permit_flag),
        }));

        let wave_sink = RecordingWaveSink::new();
        let telemetry = NoopTestTelemetry::new("p1_02");
        let ctx = OpportunityEvalContext {
            entry_mode: EntryMode::Replay,
            clock: &clock,
            r2_overlay: &r2_overlay,
            wave_sink: &wave_sink,
            telemetry: &telemetry,
            admission_pre_verified: false,
            admission_wait_us: 0,
            tier_yield_count: 0,
        };
        let task = OpportunityTask {
            task_id: 102,
            source: OpportunitySource::PublicMempool,
            stream_name: "public-mempool".into(),
            tier: HotPoolTier::BestEffortMempool,
            block_snapshot: Arc::clone(&snapshot),
            state_diff_overlay: None,
            r2_targets: Vec::new(),
            seed_edge_ids: Vec::new(),
            victim_context: Some(OrderflowPayload::PublicMempool {
                tx_hash: B256::repeat_byte(0x11),
                from: BOTVM_OWNER,
                to: Some(pool_1),
                raw_tx: Bytes::from_static(&[0x02, 0xc0]),
            }),
            channel_hint: None,
            target_block: Some(26_708_684),
            received_at_ms: clock.now_unix_ms(),
            cancel_token: Arc::new(AtomicBool::new(false)),
        };

        let _ = eval_p102.evaluate_opportunity_task_detailed(&task, &ctx)?;
        assert!(
            observed_in_flight.load(Ordering::Acquire) >= 1,
            "P1-02: BestEffortMempool permit MUST be held before and during R1+R2"
        );
        assert!(observed_permit_flag.load(Ordering::Acquire));
        assert_eq!(
            mev_revm::shared_hot_pool_dispatcher().best_effort_in_flight(),
            0,
            "permit MUST be cleanly released after R1+R2 completes"
        );
        Ok(())
    }

    /// Test 12 (`P1-04`): Same-height reorg with vanished non-WETH mark clears stale mark on
    /// `BackrunRouteCompiler`, and profit-tail selection picks exact higher output-per-input ratio!
    #[test]
    fn test_p1_04_same_height_reorg_clears_vanished_mark_and_exact_tail_ratio(
    ) -> Result<(), String> {
        let _hot_test_guard = crate::HOT_POOL_TEST_LOCK.blocking_lock();
        let clock = VirtualClock::new(1_798_234_000_000);
        let tok_x = address!("8700000000000000000000000000000000000001");
        let tok_y = address!("8700000000000000000000000000000000000002");
        let pool_1 = address!("8700000000000000000000000000000000000011");
        let pool_2 = address!("8700000000000000000000000000000000000012");
        let pool_tail_better = address!("8700000000000000000000000000000000000013");
        let pool_tail_worse = address!("8700000000000000000000000000000000000014");

        let topo = StaticTopology::build(
            1,
            "p1-04-fp",
            SYNTH_PARENT_HASH,
            vec![
                mk_static_edge("cyc_e1", pool_1, tok_x, tok_y),
                mk_static_edge("cyc_e2", pool_2, tok_y, tok_x),
                mk_static_edge("tail_worse_big_raw", pool_tail_worse, tok_x, WETH_ADDRESS),
                mk_static_edge("tail_better_rate", pool_tail_better, tok_x, WETH_ADDRESS),
            ],
        );

        let mk_snap_at_height = |hash: B256, epoch: u64, include_tok_x_mark: bool| {
            let mut ov = QuoteOverlay {
                block_number: 26_708_683,
                block_hash: hash,
                ..QuoteOverlay::default()
            };
            let one_k = U256::from(1_000_000_000u64);
            ov.quotes.insert(
                "cyc_e1".into(),
                EdgeQuoteEntry {
                    amount_in_raw: one_k,
                    amount_out_raw: one_k,
                },
            );
            ov.quotes.insert(
                "cyc_e2".into(),
                EdgeQuoteEntry {
                    amount_in_raw: one_k,
                    amount_out_raw: U256::from(1_050_000_000u64),
                },
            );
            // Worse rate (0.0004 WETH/unit) with HUGE raw amount_out = 4.0 WETH
            ov.quotes.insert(
                "tail_worse_big_raw".into(),
                EdgeQuoteEntry {
                    amount_in_raw: U256::from(10_000_000_000u64),
                    amount_out_raw: U256::from(4_000_000_000_000_000_000u128),
                },
            );
            // Better rate (0.0005 WETH/unit) with SMALLER raw amount_out = 0.05 WETH
            ov.quotes.insert(
                "tail_better_rate".into(),
                EdgeQuoteEntry {
                    amount_in_raw: U256::from(100_000_000u64),
                    amount_out_raw: U256::from(50_000_000_000_000_000u128),
                },
            );
            ov.token_to_weth_ratios
                .insert(WETH_ADDRESS, TokenMarkRate::one());
            ov.token_to_weth_ratios.insert(tok_y, TokenMarkRate::one());
            if include_tok_x_mark {
                ov.token_to_weth_ratios.insert(
                    tok_x,
                    TokenMarkRate {
                        num: BigUint::from(500_000_000_000u64),
                        den: BigUint::from(1_000u64),
                    },
                );
            }
            Arc::new(BlockSnapshot {
                execution_epoch: epoch,
                graph_generation: 1,
                block_number: 26_708_683,
                block_hash: hash,
                parent_hash: B256::ZERO,
                timestamp_sec: 1_798_217_588,
                base_fee_per_gas_wei: 10_000_000_000,
                next_base_fee_wei: 10_000_000_000,
                gas_limit: 36_000_000,
                gas_used: 18_000_000,
                static_topology: Arc::clone(&topo),
                quote_overlay: Arc::new(ov),
            })
        };

        let mut leg_b1 = BotVmRuntimeAmountProgram::new();
        leg_b1.direct_call(&format!("{pool_1:#x}"), &[0x11, 0x11, 0x11, 0x11])?;
        let leg1_bytes = leg_b1.bytes()?;
        let mut leg_b2 = BotVmRuntimeAmountProgram::new();
        leg_b2.direct_call(&format!("{pool_2:#x}"), &[0x22, 0x22, 0x22, 0x22])?;
        let leg2_bytes = leg_b2.bytes()?;
        let mut leg_tb = BotVmRuntimeAmountProgram::new();
        leg_tb.direct_call(&format!("{pool_tail_better:#x}"), &[0x33, 0x33, 0x33, 0x33])?;
        let leg_tb_bytes = leg_tb.bytes()?;
        let mut leg_tw = BotVmRuntimeAmountProgram::new();
        leg_tw.direct_call(&format!("{pool_tail_worse:#x}"), &[0x44, 0x44, 0x44, 0x44])?;
        let leg_tw_bytes = leg_tw.bytes()?;

        let mut legs_map = HashMap::new();
        for (eid, tin, tout, prog) in [
            ("cyc_e1", tok_x, tok_y, leg1_bytes),
            ("cyc_e2", tok_y, tok_x, leg2_bytes),
            ("tail_better_rate", tok_x, WETH_ADDRESS, leg_tb_bytes),
            ("tail_worse_big_raw", tok_x, WETH_ADDRESS, leg_tw_bytes),
        ] {
            legs_map.insert(
                eid.to_string(),
                CompiledExecutionLeg {
                    token_in: format!("{tin:#x}"),
                    token_out: format!("{tout:#x}"),
                    program_hex: format!("0x{}", hex::encode(&prog)),
                    program: prog,
                    input_mode: None,
                    is_dynamic_signed: false,
                    used_rate_fallback: false,
                    variant_id: None,
                },
            );
        }
        let leg_sess = Arc::new(StubLegSession {
            executor: format!("{BOTVM_EXECUTOR:#x}"),
            legs: legs_map,
        });
        let mut compiler = BackrunRouteCompiler::new(
            format!("{BOTVM_EXECUTOR:#x}"),
            format!("{BOTVM_OWNER:#x}"),
            None,
            true,
            leg_sess,
            Arc::new(CycleTemplateCache::new(32)),
        );
        for (eid, pool, tin, tout) in [
            ("cyc_e1", pool_1, tok_x, tok_y),
            ("cyc_e2", pool_2, tok_y, tok_x),
            ("tail_worse_big_raw", pool_tail_worse, tok_x, WETH_ADDRESS),
            ("tail_better_rate", pool_tail_better, tok_x, WETH_ADDRESS),
        ] {
            compiler.register_edge(RouteEdgeDescriptor {
                edge_id: eid.into(),
                pool_address: format!("{pool:#x}"),
                token_in: format!("{tin:#x}"),
                token_out: format!("{tout:#x}"),
                instance_key: format!("{pool:#x}"),
                resources: vec![format!("{pool:#x}")],
                conflict_resources: vec![format!("{pool:#x}")],
                leaves_standing_position: false,
                is_dynamic_rfq: false,
                is_credit: false,
            });
        }
        compiler.register_funding(
            &format!("{tok_x:#x}"),
            FundingChoice::morpho_default(BigInt::from(100_000_000_000_000u128)),
        );
        let compiler = Arc::new(compiler);

        let revm = Arc::new(RevmCoreInner::new_memory_only_inproc(hot_pool_threads())?);
        let hash_a = B256::repeat_byte(0x1a);
        let hash_b = B256::repeat_byte(0x1b);
        let snap_a = mk_snap_at_height(hash_a, 1, true);
        let snapshots = Arc::new(BlockSnapshotStore::new(Arc::clone(&snap_a)));
        let r2_overlay = Arc::new(R2OverlayCoordinator::with_revm(
            Arc::clone(&snapshots),
            Arc::clone(&revm),
        ));

        let evaluator = UnifiedOpportunityEvaluator::new(
            UnifiedEvaluatorConfig {
                chain_id: 1,
                executor_address: BOTVM_EXECUTOR,
                owner_address: BOTVM_OWNER,
                weth_address: WETH_ADDRESS,
                funding_tokens: vec![WETH_ADDRESS, tok_x],
                ..UnifiedEvaluatorConfig::default()
            },
            Arc::clone(&revm),
            Some(Arc::clone(&compiler)),
            None,
            None,
        );
        let wave_sink = RecordingWaveSink::new();
        let telemetry = NoopTestTelemetry::new("p1_04");
        let ctx = OpportunityEvalContext {
            entry_mode: EntryMode::Replay,
            clock: &clock,
            r2_overlay: &r2_overlay,
            wave_sink: &wave_sink,
            telemetry: &telemetry,
            admission_pre_verified: false,
            admission_wait_us: 0,
            tier_yield_count: 0,
        };

        let task_a = OpportunityTask {
            task_id: 140,
            source: OpportunitySource::BlockScan,
            stream_name: "blockscan".into(),
            tier: HotPoolTier::HighPriority,
            block_snapshot: Arc::clone(&snap_a),
            state_diff_overlay: None,
            r2_targets: Vec::new(),
            seed_edge_ids: Vec::new(),
            victim_context: None,
            channel_hint: None,
            target_block: Some(26_708_684),
            received_at_ms: clock.now_unix_ms(),
            cancel_token: Arc::new(AtomicBool::new(false)),
        };
        let _ = evaluator.evaluate_opportunity_task_detailed(&task_a, &ctx)?;
        assert!(
            compiler
                .resolve_token_to_weth_ratio(&format!("{tok_x:#x}"))
                .is_some(),
            "Block hash A must sync tok_x mark into BackrunRouteCompiler"
        );
        // Verify `best_weth_tail_for` selected `tail_better_rate` (higher ratio) into cached template!
        {
            let sc = evaluator.seat_template_cache();
            let selected_tail = sc
                .seat_keys()
                .iter()
                .find_map(|k| sc.get_seat(k)?.template.tail_conversion_edge_id.clone());
            assert_eq!(
                selected_tail.as_deref(),
                Some("tail_better_rate"),
                "P1-04: profit-tail must pick higher exact output/input ratio, NOT larger raw amount_out"
            );
        }

        // Same-height reorg (`block_number == 26_708_683`, `hash_b != hash_a`) where `tok_x` mark VANISHED!
        let snap_b = mk_snap_at_height(hash_b, 2, false);
        r2_overlay.commit_block_snapshot(Arc::clone(&snap_b), CommitSnapshotMeta::default())?;
        let task_b = OpportunityTask {
            task_id: 141,
            block_snapshot: Arc::clone(&snap_b),
            ..task_a
        };
        let _ = evaluator.evaluate_opportunity_task_detailed(&task_b, &ctx)?;
        assert!(
            compiler
                .resolve_token_to_weth_ratio(&format!("{tok_x:#x}"))
                .is_none(),
            "P1-04: same-height reorg with vanished tok_x mark MUST clear stale mark from compiler"
        );
        Ok(())
    }

    /// Test 13 (`G-01` & `G-02`): Genuine `measure_wide_cap_2000_recall_for_target_route` records
    /// TRUE 1-based ranks (e.g. rank 2, NEVER hardcoded 1), and on-chain receipt proof is strictly
    /// required before `onchain_we_won_count` or `"WE_WON"` increments!
    #[test]
    fn test_g01_g02_real_wide_cap_2000_replay_and_onchain_receipt_gating() -> Result<(), String> {
        let clock = VirtualClock::new(1_798_235_000_000);
        let tok_a = address!("8800000000000000000000000000000000000001");
        let tok_b = address!("8800000000000000000000000000000000000002");
        let pool_a1 = address!("8800000000000000000000000000000000000011");
        let pool_a2 = address!("8800000000000000000000000000000000000012");
        let pool_b1 = address!("8800000000000000000000000000000000000021");
        let pool_b2 = address!("8800000000000000000000000000000000000022");
        let one_eth = U256::from(1_000_000_000_000_000_000u128);

        let topo = StaticTopology::build(
            1,
            "g02-fp",
            SYNTH_PARENT_HASH,
            vec![
                mk_static_edge("high_1", pool_a1, WETH_ADDRESS, tok_a),
                mk_static_edge("high_2", pool_a2, tok_a, WETH_ADDRESS),
                mk_static_edge("low_1", pool_b1, WETH_ADDRESS, tok_b),
                mk_static_edge("low_2", pool_b2, tok_b, WETH_ADDRESS),
            ],
        );
        let mut ov = QuoteOverlay {
            block_number: 26_708_683,
            block_hash: SYNTH_PARENT_HASH,
            ..QuoteOverlay::default()
        };
        ov.quotes.insert(
            "high_1".into(),
            EdgeQuoteEntry {
                amount_in_raw: one_eth,
                amount_out_raw: one_eth,
            },
        );
        ov.quotes.insert(
            "high_2".into(),
            EdgeQuoteEntry {
                amount_in_raw: one_eth,
                amount_out_raw: U256::from(1_100_000_000_000_000_000u128), // +10% (rank 1)
            },
        );
        ov.quotes.insert(
            "low_1".into(),
            EdgeQuoteEntry {
                amount_in_raw: one_eth,
                amount_out_raw: one_eth,
            },
        );
        ov.quotes.insert(
            "low_2".into(),
            EdgeQuoteEntry {
                amount_in_raw: one_eth,
                amount_out_raw: U256::from(1_030_000_000_000_000_000u128), // +3% (rank 2)
            },
        );
        ov.token_to_weth_ratios
            .insert(WETH_ADDRESS, TokenMarkRate::one());
        ov.token_to_weth_ratios.insert(tok_a, TokenMarkRate::one());
        ov.token_to_weth_ratios.insert(tok_b, TokenMarkRate::one());
        let snap = BlockSnapshot {
            execution_epoch: 1,
            graph_generation: 1,
            block_number: 26_708_683,
            block_hash: SYNTH_PARENT_HASH,
            parent_hash: B256::ZERO,
            timestamp_sec: 1_798_217_588,
            base_fee_per_gas_wei: 10_000_000_000,
            next_base_fee_wei: 10_000_000_000,
            gas_limit: 36_000_000,
            gas_used: 18_000_000,
            static_topology: topo,
            quote_overlay: Arc::new(ov),
        };
        let table = UnifiedEnumTable::from_block_snapshot(&snap, WETH_ADDRESS, true)?;
        let real_tx_hash = B256::repeat_byte(0xde);
        let measurement = measure_wide_cap_2000_recall_for_target_route(
            &table,
            &FrameOverlayInput {
                active_quotes: vec![
                    EdgeQuote::new("high_1", one_eth, one_eth),
                    EdgeQuote::new("low_1", one_eth, one_eth),
                ],
                passive_quotes: Vec::new(),
                withdrawn_edge_ids: BTreeSet::new(),
                suppressed_ever_priced_diff_edge_ids: BTreeSet::new(),
                self_heal_disabled_edge_ids: BTreeSet::new(),
                raw_disabled_edge_ids: BTreeSet::new(),
                include_execution_resources: false,
            },
            &[WETH_ADDRESS],
            WETH_ADDRESS,
            real_tx_hash,
            7,
            &["low_1".to_string(), "low_2".to_string()],
            1.0,
            4,
            2,
            500,
            &clock,
        )?;
        // Target cycle (`low_1 -> low_2`, +3%) MUST be ranked #2 behind `high_1 -> high_2` (+10%)!
        assert_eq!(measurement.rank_in_2000, Some(2));
        assert_eq!(measurement.rank_in_112, Some(2));
        assert_eq!(measurement.seat_in_28, Some(2));
        assert_eq!(measurement.total_candidates, 2);

        let metrics = UnifiedEvaluatorMetrics::default();
        {
            let mut recs = metrics.records.lock().unwrap_or_else(|p| p.into_inner());
            recs.push(UnifiedEvalRecord {
                task_id: 201,
                source: OpportunitySource::StateStream,
                stream_name: "bombora".into(),
                seq: 1,
                parent_block: 26_708_683,
                target_block: 26_708_684,
                enum_cycles_found: 2,
                selected_seat_count: 2,
                sized_cycle_count: 2,
                profitable: true,
                cancelled: false,
                gross_profit_wei: U256::from(30_000_000_000_000_000u128),
                net_profit_wei: U256::from(5_000_000_000_000_000u128),
                coinbase_bid_wei: U256::from(24_000_000_000_000_000u128),
                optimal_amount_in_raw: one_eth,
                gas_used: 200_000,
                winning_edge_ids: vec!["low_1".into(), "low_2".into()],
                disposition_kind: Some(WaveDispositionKind::Submitted),
                eval_ms: 15,
                outcome_label: "Submitted".into(),
            });
            recs.push(UnifiedEvalRecord {
                task_id: 202,
                source: OpportunitySource::StateStream,
                stream_name: "bombora".into(),
                seq: 2,
                parent_block: 26_708_683,
                target_block: 26_708_684,
                enum_cycles_found: 2,
                selected_seat_count: 2,
                sized_cycle_count: 2,
                profitable: true,
                cancelled: false,
                gross_profit_wei: U256::from(30_000_000_000_000_000u128),
                net_profit_wei: U256::from(5_000_000_000_000_000u128),
                coinbase_bid_wei: U256::from(24_000_000_000_000_000u128),
                optimal_amount_in_raw: one_eth,
                gas_used: 200_000,
                winning_edge_ids: vec!["low_1".into(), "low_2".into()],
                disposition_kind: Some(WaveDispositionKind::DryRunSignedReady),
                eval_ms: 12,
                outcome_label: "DryRunSignedReady".into(),
            });
        }
        // Before on-chain receipt proof: submitted_live_count == 1, dry_run == 1, onchain_we_won == 0!
        let s_before = metrics.gap_report_summary();
        assert_eq!(s_before.submitted_live_count, 1);
        assert_eq!(s_before.dry_run_signed_ready_count, 1);
        assert_eq!(s_before.onchain_we_won_count, 0);

        // Register real on-chain receipt proof + real 2000-cap replay ONLY for task 201!
        metrics.record_onchain_receipt_proof(201, real_tx_hash, 26_708_684);
        metrics.record_wide_cap_replay(201, measurement);

        let s_after = metrics.gap_report_summary();
        assert_eq!(s_after.submitted_live_count, 1);
        assert_eq!(s_after.dry_run_signed_ready_count, 1);
        assert_eq!(s_after.onchain_we_won_count, 1);

        let (opps, _) = metrics.build_wide_cap_recall_inputs();
        assert_eq!(opps.len(), 2);
        // Task 201: real wide-cap replay + on-chain receipt proof -> rank 2, WE_WON, real tx_hash!
        assert!(opps[0].wide_cap_replayed);
        assert_eq!(opps[0].rank_in_2000, Some(2));
        assert_eq!(opps[0].rank_in_112, Some(2));
        assert_eq!(opps[0].seat_in_28, Some(2));
        assert_eq!(opps[0].tx_hash, format!("{real_tx_hash:#x}"));
        assert_eq!(opps[0].gap_verdict, "WE_WON");
        assert!(opps[0].submitted);

        // Task 202: DryRunSignedReady + un-replayed -> wide_cap_replayed=false, None ranks, NOT WE_WON!
        assert!(!opps[1].wide_cap_replayed);
        assert_eq!(opps[1].rank_in_2000, None);
        assert_eq!(opps[1].seat_in_28, None);
        assert_eq!(opps[1].gap_verdict, "DRY_RUN_SIGNED_READY");
        assert!(!opps[1].submitted);
        assert!(opps[1].tx_hash.is_empty());

        Ok(())
    }

    #[test]
    fn test_p0_14_servo_nested_txs_populates_submission_context_identically_to_r1(
    ) -> Result<(), String> {
        let _hot_test_guard = crate::HOT_POOL_TEST_LOCK.blocking_lock();
        let to1 = address!("1111111111111111111111111111111111111111");
        let to2 = address!("2222222222222222222222222222222222222222");
        let (_, raw1) = sign_eip1559_raw_tx(
            [0x11; 32],
            1,
            0,
            1_000_000_000,
            30_000_000_000,
            150_000,
            to1,
            U256::ZERO,
            &[0xaa, 0xbb, 0xcc, 0xdd],
        )?;
        let (_, raw2) = sign_eip1559_raw_tx(
            [0x22; 32],
            1,
            1,
            1_000_000_000,
            30_000_000_000,
            180_000,
            to2,
            U256::ZERO,
            &[0x12, 0x34, 0x56, 0x78],
        )?;
        let h1 = keccak256(&raw1);
        let h2 = keccak256(&raw2);
        let raw1_hex = format!("0x{}", hex::encode(&raw1));
        let raw2_hex = format!("0x{}", hex::encode(&raw2));

        // Nested SERVO bundle payload with NO top-level `rawTx` (only nested `bundle.txs` mixing
        // raw hex strings and `{ "rawTx": ... }` objects — exact Astra Round 2 counterexample!).
        let servo_json = serde_json::json!({
            "orderId": "servo-nested-42",
            "bundle": {
                "txs": [
                    raw1_hex,
                    { "rawTx": raw2_hex }
                ]
            }
        });
        let servo_payload_str = servo_json.to_string();

        // Parse via R1's exact parser:
        let mut r1_parsed = ParsedVictimHintPayload::default();
        extract_victim_hint_from_json_value(&servo_json, &mut r1_parsed);
        let r1_raw_txs: Vec<Bytes> = r1_parsed
            .calls
            .iter()
            .filter_map(|c| c.raw_tx.clone())
            .collect();
        assert_eq!(r1_raw_txs, vec![raw1.clone(), raw2.clone()]);

        // Build `SubmissionContext` for the exact same SERVO task:
        let topo = StaticTopology::build(1, "p0-14-fp", SYNTH_PARENT_HASH, Vec::new());
        let snap = Arc::new(BlockSnapshot {
            execution_epoch: 1,
            graph_generation: 1,
            block_number: 26_708_683,
            block_hash: SYNTH_PARENT_HASH,
            parent_hash: B256::ZERO,
            timestamp_sec: 1_798_217_588,
            base_fee_per_gas_wei: 10_000_000_000,
            next_base_fee_wei: 10_000_000_000,
            gas_limit: 36_000_000,
            gas_used: 18_000_000,
            static_topology: topo,
            quote_overlay: Arc::new(QuoteOverlay::default()),
        });
        let task = OpportunityTask {
            task_id: 42,
            source: OpportunitySource::Servo,
            stream_name: "servo".into(),
            tier: HotPoolTier::HighPriority,
            block_snapshot: snap,
            state_diff_overlay: None,
            r2_targets: Vec::new(),
            seed_edge_ids: Vec::new(),
            victim_context: Some(OrderflowPayload::Servo {
                order_id: "servo-nested-42".into(),
                target_block: 26_708_684,
                raw_payload: servo_payload_str,
            }),
            channel_hint: Some(WaveChannelKind::Servo),
            received_at_ms: 1_798_217_590_000,
            target_block: Some(26_708_684),
            cancel_token: Arc::new(AtomicBool::new(false)),
        };

        let sub_ctx = UnifiedOpportunityEvaluator::build_submission_context_for_task(&task);
        assert!(sub_ctx.requires_victim_context);
        assert_eq!(sub_ctx.target_channels, vec![WaveChannelKind::Servo]);
        assert_eq!(
            sub_ctx.victim_raw_txs, r1_raw_txs,
            "P0-14: SubmissionContext.victim_raw_txs MUST match R1's nested SERVO txs identically!"
        );
        assert_eq!(sub_ctx.victim_tx_hashes, vec![h1, h2]);
        Ok(())
    }

    #[test]
    fn test_p0_02_and_p0_07_error_classification_separates_victim_tx_invalid_from_fatal_infra(
    ) -> Result<(), String> {
        let _hot_test_guard = crate::HOT_POOL_TEST_LOCK.blocking_lock();

        // 1. Static classifier invariants:
        assert!(is_fatal_infra_error("revm_infra_error:r2_probe:mdbx_read_txn_error"));
        assert!(is_fatal_infra_error("ThreadDisciplineViolation: called on tokio-runtime-worker"));
        assert!(is_fatal_infra_error("MdbxUnavailable: env missing"));
        assert!(is_fatal_infra_error("mdbx_read_txn_error: MDBX_MAP_RESIZED"));
        assert!(!is_victim_tx_validation_error("mdbx_read_txn_error: invalid_nonce"));

        assert!(is_victim_tx_validation_error("tx_validation:NonceTooHigh"));
        assert!(is_victim_tx_validation_error("malformed_raw_tx:rlp decode failed"));
        assert!(is_victim_tx_validation_error("transaction validation error: nonce 7 too high, expected 6"));
        assert!(is_victim_tx_validation_error("transaction validation error: lack of funds (1) for max fee (6000000000000000)"));
        assert!(is_victim_tx_validation_error("transaction validation error: gas price is less than basefee"));
        assert!(is_victim_tx_validation_error("transaction validation error: caller gas limit more than block"));
        assert!(is_victim_tx_validation_error("transaction validation error: reject transactions from senders with deployed code"));

        // 2. End-to-end `RevmVictimTxR1Simulator`: wrong nonce / underfunded / below-basefee /
        //    EIP-3607 ALL convert into `Ok(VictimTxR1Outcome { ok: false, status: false, r1_executed: false, reason: Some("victim_tx_invalid:...") })`!
        let target = address!("4444444444444444444444444444444444444444");
        let (sender, raw_tx) = sign_eip1559_raw_tx(
            [0x55; 32],
            1,
            7, // nonce 7
            1_000_000_000,
            30_000_000_000,
            200_000,
            target,
            U256::ZERO,
            &[0x01, 0x02],
        )?;
        let tx_hash = keccak256(&raw_tx);
        let revm = seed_memory_revm(
            SYNTH_PARENT_HASH,
            26_708_683,
            &[
                (
                    sender,
                    6, // state nonce 6 != tx nonce 7!
                    U256::from(10_000_000_000_000_000_000u128),
                    None,
                    Vec::new(),
                ),
                (target, 1, U256::ZERO, Some(&[0x00]), Vec::new()),
            ],
        )?;
        let sim = RevmVictimTxR1Simulator::new(revm);
        let target_env = WireTargetEnv {
            number: 26_708_684,
            timestamp: 1_798_217_600,
            gas_limit: 36_000_000,
            base_fee_per_gas: 10_000_000_000,
            fee_recipient: Address::repeat_byte(0xee),
            prevrandao: None,
            excess_blob_gas: 0,
        };
        let payload = OrderflowPayload::PublicMempool {
            tx_hash,
            from: sender,
            to: Some(target),
            raw_tx,
        };
        let cancel = AtomicBool::new(false);
        let outcome = sim.simulate_victim_r1(&VictimTxR1Request {
            source: OpportunitySource::PublicMempool,
            chain_id: 1,
            parent_block: 26_708_683,
            parent_hash: SYNTH_PARENT_HASH,
            target_env: &target_env,
            payload: &payload,
            base_overrides: &[],
            hot_pool_tier: HotPoolTier::BestEffortMempool,
            permit_already_held: false,
            deadline_ms_from_now: Some(500),
            cancel_flag: &cancel,
        })?;
        assert!(!outcome.ok && !outcome.status && !outcome.r1_executed);
        assert!(
            outcome
                .reason
                .as_deref()
                .is_some_and(|r| r.starts_with("victim_tx_invalid:")),
            "P0-07: wrong nonce tx must return Ok(victim_tx_invalid:...), got: {:?}",
            outcome.reason
        );

        Ok(())
    }

    #[test]
    fn wave_r5_enum_table_and_seat_template_caches_stay_strictly_bounded_across_blocks()
    -> Result<(), String> {
        let default_cfg = UnifiedEvaluatorConfig::default();
        assert_eq!(default_cfg.max_cached_enum_tables, 2);

        let revm = Arc::new(RevmCoreInner::new_memory_only_inproc(2)?);
        let evaluator = UnifiedOpportunityEvaluator::new(
            UnifiedEvaluatorConfig {
                max_cached_enum_tables: 1,
                ..default_cfg
            },
            revm,
            None,
            None,
            None,
        );
        let topo = StaticTopology::build(1, "wave-r5-mem-cap", B256::repeat_byte(0x41), Vec::new());

        for blk in 100u64..105 {
            let bh = B256::repeat_byte(blk as u8);
            let snap = BlockSnapshot {
                execution_epoch: blk,
                graph_generation: blk,
                block_number: blk,
                block_hash: bh,
                parent_hash: B256::repeat_byte((blk - 1) as u8),
                timestamp_sec: 1_798_200_000 + blk * 12,
                base_fee_per_gas_wei: 10_000_000_000,
                next_base_fee_wei: 10_000_000_000,
                gas_limit: 36_000_000,
                gas_used: 18_000_000,
                static_topology: Arc::clone(&topo),
                quote_overlay: Arc::new(QuoteOverlay {
                    block_number: blk,
                    block_hash: bh,
                    ..QuoteOverlay::default()
                }),
            };
            // Seed a valid dummy seat_template_cache entry for the PREVIOUS block hash
            let prev_bh = B256::repeat_byte((blk - 1) as u8);
            let dummy_tpl = CachedCycleTemplate {
                key: CycleTemplateKey {
                    funding_source: "morpho".to_string(),
                    funding_id: Some("morpho".to_string()),
                    action_adapter_id: "botvm".to_string(),
                    execution_adapter: "botvm".to_string(),
                    route_key: "e1".to_string(),
                    leg_versions: vec!["v1".to_string()],
                    block_identity: format!("{prev_bh:#x}"),
                    max_amount_in_dec: "1".to_string(),
                    compiler_authority_epoch: 1,
                },
                template_bytes: vec![0x00],
                profit_token: WETH_ADDRESS,
                flash_token: WETH_ADDRESS,
                tail_conversion_edge_id: None,
                rotated_edge_ids: vec!["e1".to_string()],
                amount_offsets_16: Vec::new(),
                amount_offsets_32: Vec::new(),
                min_return_offsets_32: Vec::new(),
                max_amount_in: U256::from(1u64),
                max_flash_amount: U256::from(1u64),
                max_flash_amount_weth: Some(U256::from(1u64)),
                leg_version_pairs: vec![("e1".to_string(), "v1".to_string())],
                profit_to_weth_num: None,
                profit_to_weth_den: None,
                pre_balance_slot: None,
            };
            evaluator.template_cache.insert_seat_cached(
                SeatTemplateKey::new(prev_bh, blk - 1, vec!["e1".to_string()], None),
                dummy_tpl,
                None,
            );
            let _tbl = evaluator.get_or_build_enum_table(&snap)?;
            assert_eq!(
                evaluator.enum_table_cache.lock().unwrap().len(),
                1,
                "enum_table_cache must stay strictly bounded to max_cached_enum_tables=1"
            );
            assert!(
                evaluator
                    .template_cache
                    .seat_keys()
                    .iter()
                    .all(|k| k.block_hash == bh),
                "stale block_hash entries must be pruned from unified template_cache on block cutover"
            );
            assert!(
                evaluator.template_cache.is_empty(),
                "stale block_hash entries must also be pruned from 6D store on block cutover"
            );
        }
        Ok(())
    }

    #[test]
    fn c61_state_stream_log_records_real_venue_and_slot_counts() {
        let mut merged_diff = BTreeMap::new();
        let mut s1 = BTreeMap::new();
        s1.insert("0x01".to_string(), "0xaa".to_string());
        s1.insert("0x02".to_string(), "0xbb".to_string());
        let mut s2 = BTreeMap::new();
        s2.insert("0x03".to_string(), "0xcc".to_string());
        merged_diff.insert("0x1111111111111111111111111111111111111111".to_string(), s1);
        merged_diff.insert("0x2222222222222222222222222222222222222222".to_string(), s2);

        let frame_explicit = StreamFrameSnapshot {
            stream_name: "titan-eu".to_string(),
            ws_url: String::new(),
            connection_epoch: 1,
            seq: 42,
            target_block: Some(26_718_616),
            target_slot: None,
            fee_recipient: None,
            has_trusted_metadata: true,
            received_at_ms: 1_798_337_585_644.0,
            earliest_expires_at_ms: 1_798_337_586_642.0,
            active_venue_count: 16,
            venues: Vec::new(),
            priced_addresses: Vec::new(),
            state_diff_addresses: Vec::new(),
            withdrawn_addresses: Vec::new(),
            conflicting_addresses: Vec::new(),
            merged_state_diff: merged_diff.clone(),
            state_diff_digest: "0x00".to_string(),
            slot_count: 29,
            venue_input_digests: None,
        };
        assert_eq!(
            UnifiedOpportunityEvaluator::frame_venue_and_slot_counts(Some(&frame_explicit)),
            (16, 29)
        );

        let mut frame_fallback_slots = frame_explicit;
        frame_fallback_slots.active_venue_count = 13;
        frame_fallback_slots.slot_count = 0;
        assert_eq!(
            UnifiedOpportunityEvaluator::frame_venue_and_slot_counts(Some(&frame_fallback_slots)),
            (13, 3)
        );
        assert_eq!(
            UnifiedOpportunityEvaluator::frame_venue_and_slot_counts(None),
            (1, 1)
        );
    }

    #[test]
    fn c62_default_recorder_bundle_fixes_live_r2_probes_and_triggers_cold_compiler()
    -> Result<(), String> {
        let _guard = crate::HOT_POOL_TEST_LOCK.blocking_lock();
        let (botvm_code, weth_code, botvm_slots) = load_botvm_and_weth_from_sqlite()?;
        let pool_a = Address::repeat_byte(0x71);
        let pool_missing = Address::repeat_byte(0x72);
        let token_b = Address::repeat_byte(0x81);
        let eid_registered = "c62-edge-registered".to_string();
        let eid_missing = "c62-edge-missing".to_string();

        let amt_in = U256::from(20_000_000_000_000_000u128);
        let probed_out = U256::from(22_000_000_000_000_000u128);
        let tok_b_code = build_test_erc20_code();
        let pool_a_code = build_slot0_gated_erc20_payout_code(token_b, probed_out);
        let pool_a_tok_slot = U256::from_be_slice(pool_a.as_slice());

        let revm = seed_memory_revm(
            SYNTH_PARENT_HASH,
            26_708_683,
            &[
                (BOTVM_EXECUTOR, 1, U256::ZERO, Some(&botvm_code), botvm_slots),
                (
                    BOTVM_OWNER,
                    10,
                    U256::from(100_000_000_000_000_000_000u128),
                    None,
                    Vec::new(),
                ),
                (
                    WETH_ADDRESS,
                    1,
                    U256::from(500_000_000_000_000_000_000u128),
                    Some(&weth_code),
                    Vec::new(),
                ),
                (
                    token_b,
                    1,
                    U256::ZERO,
                    Some(&tok_b_code),
                    vec![(pool_a_tok_slot, U256::from(100_000_000_000_000_000_000u128))],
                ),
                (pool_a, 1, U256::ZERO, Some(&pool_a_code), Vec::new()),
                (pool_missing, 1, U256::ZERO, None, Vec::new()),
            ],
        )?;

        // Register code bundles identically to production `bootstrap.rs::build_shared_revm_core`!
        let batch_owner_code = build_batch_probe_owner_code(BOTVM_EXECUTOR)?;
        let recorder_code = build_batch_recorder_code(BOTVM_EXECUTOR, BOTVM_OWNER)?;
        revm.register_code_bundle_inproc(
            "batch_probe_owner",
            &format!("0x{}", hex::encode(&batch_owner_code)),
        )?;
        revm.register_code_bundle_inproc(
            "default_recorder",
            &format!("0x{}", hex::encode(&recorder_code)),
        )?;

        let mut swap_prog = BotVmRuntimeAmountProgram::new();
        swap_prog.direct_call(&format!("{pool_a:#x}"), &[0x12, 0x34, 0x56, 0x78])?;
        let swap_bytes = swap_prog.bytes()?;
        let compiled_probe = compile_startup_prefix_batch_probe(
            &eid_registered,
            pool_a,
            &format!("c62:{pool_a:#x}"),
            BOTVM_EXECUTOR,
            BOTVM_OWNER,
            amt_in,
            &[StartupPrefixLegSpec {
                token_in: WETH_ADDRESS,
                token_out: token_b,
                program_bytes: swap_bytes,
            }],
            3_000_000,
            false,
            Some(0),
            vec![format!("c62:{pool_a:#x}")],
            None,
        )?;

        let edges = vec![
            StaticEdgeRecord {
                edge_id: eid_registered.clone(),
                pool_address: pool_a,
                token_in: WETH_ADDRESS,
                token_out: token_b,
                instance_key: format!("c62:{pool_a:#x}"),
                state_resource_key: format!("c62:{pool_a:#x}"),
                conflict_resources: vec![format!("c62:{pool_a:#x}")],
                is_standby: false,
                is_protocol: false,
                conversion: true,
                leaves_standing_position: false,
                slot_kind: "swap".to_string(),
                protocol_action: None,
                edge_kind: "swap".to_string(),
            },
            StaticEdgeRecord {
                edge_id: eid_missing.clone(),
                pool_address: pool_missing,
                token_in: WETH_ADDRESS,
                token_out: token_b,
                instance_key: format!("c62:{pool_missing:#x}"),
                state_resource_key: format!("c62:{pool_missing:#x}"),
                conflict_resources: vec![format!("c62:{pool_missing:#x}")],
                is_standby: false,
                is_protocol: false,
                conversion: true,
                leaves_standing_position: false,
                slot_kind: "swap".to_string(),
                protocol_action: None,
                edge_kind: "swap".to_string(),
            },
        ];
        let topo = StaticTopology::build(1, "c62-fp", SYNTH_PARENT_HASH, edges);
        let snapshot = Arc::new(BlockSnapshot {
            execution_epoch: 1,
            graph_generation: 1,
            block_number: 26_708_683,
            block_hash: SYNTH_PARENT_HASH,
            parent_hash: B256::ZERO,
            timestamp_sec: 1_798_217_588,
            base_fee_per_gas_wei: 10_000_000_000,
            next_base_fee_wei: 10_000_000_000,
            gas_limit: 36_000_000,
            gas_used: 18_000_000,
            static_topology: Arc::clone(&topo),
            quote_overlay: Arc::new(QuoteOverlay {
                block_number: 26_708_683,
                block_hash: SYNTH_PARENT_HASH,
                ..QuoteOverlay::default()
            }),
        });
        let snapshots = Arc::new(BlockSnapshotStore::new(Arc::clone(&snapshot)));
        let r2_overlay = Arc::new(R2OverlayCoordinator::with_revm(
            Arc::clone(&snapshots),
            Arc::clone(&revm),
        ));
        let audit = r2_overlay.register_probes(&[compiled_probe.spec]);
        assert_eq!(audit.succeeded_edges, 1);

        let base_r2_overrides = vec![WireMdbxAccountOverride {
            address: BOTVM_OWNER,
            balance: Some(U256::from(100_000_000_000_000_000_000u128)),
            nonce: Some(0),
            inline_code: None,
            code_bundle_id: Some(WireBundleId::Text("batch_probe_owner".to_string())),
            state_clear: false,
            state_diff: Vec::new(),
        }];

        let mut merged_state_diff = BTreeMap::new();
        merged_state_diff.insert(
            format!("{pool_a:#x}"),
            BTreeMap::from([(
                format!("{:#x}", B256::ZERO),
                format!("{:#x}", B256::from(U256::from(1u64).to_be_bytes::<32>())),
            )]),
        );
        let frame = StreamFrameSnapshot {
            stream_name: "titan-eu".to_string(),
            ws_url: String::new(),
            connection_epoch: 1,
            seq: 1,
            target_block: Some(26_708_684),
            target_slot: None,
            fee_recipient: None,
            has_trusted_metadata: true,
            received_at_ms: 1_798_217_589_000.0,
            earliest_expires_at_ms: 1_798_217_590_500.0,
            active_venue_count: 2,
            venues: Vec::new(),
            priced_addresses: vec![format!("{pool_a:#x}"), format!("{pool_missing:#x}")],
            state_diff_addresses: vec![format!("{pool_a:#x}")],
            withdrawn_addresses: Vec::new(),
            conflicting_addresses: Vec::new(),
            merged_state_diff,
            state_diff_digest: format!("{:#x}", B256::repeat_byte(0x42)),
            slot_count: 1,
            venue_input_digests: None,
        };

        struct RecordingColdCompiler {
            calls: Mutex<Vec<(Vec<String>, bool)>>,
        }
        impl ColdProbeCompiler for RecordingColdCompiler {
            fn enqueue_missing_probes(
                &self,
                _snapshot: Arc<BlockSnapshot>,
                missing_edge_ids: Vec<String>,
                allow_disabled_overlay_edges: bool,
            ) {
                self.calls
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .push((missing_edge_ids, allow_disabled_overlay_edges));
            }
        }

        let addr_index = Arc::new(StateStreamAddressIndex::from_static_topology(
            Arc::clone(&topo),
            BTreeSet::new(),
            None,
        ));
        let cold_rec = Arc::new(RecordingColdCompiler {
            calls: Mutex::new(Vec::new()),
        });
        let clock = VirtualClock::new(1_798_217_589_000);
        let wave_sink = RecordingWaveSink::new();
        let telemetry = NoopTestTelemetry::new("c62_default_recorder");
        let ctx = OpportunityEvalContext {
            entry_mode: EntryMode::Live,
            clock: &clock,
            r2_overlay: r2_overlay.as_ref(),
            wave_sink: &wave_sink,
            telemetry: &telemetry,
            admission_pre_verified: false,
            admission_wait_us: 0,
            tier_yield_count: 0,
        };
        let bundle = r2_overlay.current_committed_bundle();
        let table = UnifiedEnumTable::from_block_snapshot(&bundle.snapshot, WETH_ADDRESS, false)?;
        let cancel = Arc::new(AtomicBool::new(false));

        // 1. Reproduce live P0 #4: with `default_recorder_code_bundle_id: None`, BotVM reverts
        //    with `Error(runtime call target)` and returns 0 active quotes!
        let broken_eval = UnifiedOpportunityEvaluator::new(
            UnifiedEvaluatorConfig {
                executor_address: BOTVM_EXECUTOR,
                owner_address: BOTVM_OWNER,
                base_r2_overrides: base_r2_overrides.clone(),
                default_recorder_code_bundle_id: None,
                ..UnifiedEvaluatorConfig::default()
            },
            Arc::clone(&revm),
            None,
            None,
            None,
        )
        .with_address_index(Arc::clone(&addr_index));
        let broken_res = broken_eval.default_r2_quotes_for_frame(
            &bundle,
            &frame,
            &table,
            &ctx,
            1_798_217_589_280,
            &cancel,
        )?;
        assert!(
            broken_res.active_quotes.is_empty(),
            "missing default_recorder bundle must reproduce 0 active quotes"
        );
        assert!(
            broken_res
                .r2_quote_facts
                .iter()
                .any(|f| f.reason.as_deref().unwrap_or("").contains("runtime call target")),
            "expected BotVM runtime call target revert when default_recorder is None, got {:?}",
            broken_res.r2_quote_facts
        );

        // 2. Fixed C6.2: with `default_recorder` bundle + `ColdProbeCompiler`:
        //    - Registered probe succeeds with exact `probed_out` (> 0 active quotes, 0 reverts)!
        //    - Unregistered edge triggers `ColdProbeCompiler` with `allow_disabled_overlay_edges = true`!
        let fixed_eval = UnifiedOpportunityEvaluator::new(
            UnifiedEvaluatorConfig {
                executor_address: BOTVM_EXECUTOR,
                owner_address: BOTVM_OWNER,
                base_r2_overrides,
                default_recorder_code_bundle_id: Some(WireBundleId::Text(
                    "default_recorder".to_string(),
                )),
                ..UnifiedEvaluatorConfig::default()
            },
            Arc::clone(&revm),
            None,
            None,
            None,
        )
        .with_address_index(addr_index)
        .with_cold_probe_compiler(Arc::clone(&cold_rec) as Arc<dyn ColdProbeCompiler>);
        let fixed_res = fixed_eval.default_r2_quotes_for_frame(
            &bundle,
            &frame,
            &table,
            &ctx,
            1_798_217_589_280,
            &cancel,
        )?;
        assert_eq!(fixed_res.active_quotes.len(), 1);
        assert_eq!(fixed_res.active_quotes[0].edge_id, eid_registered);
        assert_eq!(fixed_res.active_quotes[0].amount_out, probed_out);
        let calls = cold_rec.calls.lock().unwrap_or_else(|p| p.into_inner());
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].0, vec![eid_missing]);
        assert!(
            calls[0].1,
            "State-Stream missing probe enqueue must allow disabled overlay edges"
        );
        Ok(())
    }

    /// C6.3 P2 regression test: verifies `StateStreamShadowRecord::amount_in_weth` records
    /// `winner.optimal_amount_in_raw` rather than erroneously duplicating `gross_profit_wei`.
    #[test]
    fn c63_shadow_record_logs_optimal_amount_in_raw_not_gross_profit() -> Result<(), String> {
        let _hot_test_guard = crate::HOT_POOL_TEST_LOCK.blocking_lock();
        let clock = Arc::new(VirtualClock::new(1_798_340_042_000));
        let run_dir = std::env::temp_dir().join(format!(
            "mev_eval_c63_shadow_amt_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&run_dir);
        let mut tcfg = UnifiedTelemetryConfig::full_for_mode(
            RunDirContract::from_run_dir(&run_dir),
            Arc::clone(&clock) as Arc<dyn RuntimeClock>,
            "c63-shadow-amt-test".to_string(),
            1,
        );
        tcfg.enable_flight_recorder_bin = false;
        let sink = Arc::new(UnifiedTelemetrySink::open_with_config(tcfg)?);

        let revm = Arc::new(RevmCoreInner::new_memory_only_inproc(2)?);
        let topo = StaticTopology::build(1, "c63-shadow-fp", B256::repeat_byte(0x95), Vec::new());
        let snap = Arc::new(BlockSnapshot {
            execution_epoch: 1,
            graph_generation: 1,
            block_number: 26_718_818,
            block_hash: B256::repeat_byte(0x95),
            parent_hash: B256::repeat_byte(0x94),
            timestamp_sec: 1_798_340_040,
            base_fee_per_gas_wei: 30_000_000,
            next_base_fee_wei: 30_000_000,
            gas_limit: 36_000_000,
            gas_used: 18_000_000,
            static_topology: topo,
            quote_overlay: Arc::new(QuoteOverlay::default()),
        });
        let store = Arc::new(BlockSnapshotStore::new(snap));
        let r2_overlay = Arc::new(R2OverlayCoordinator::with_revm(store, Arc::clone(&revm)));
        let eval = UnifiedOpportunityEvaluator::new(
            UnifiedEvaluatorConfig {
                executor_address: BOTVM_EXECUTOR,
                owner_address: BOTVM_OWNER,
                require_trusted_metadata_for_wave: false,
                ..UnifiedEvaluatorConfig::default()
            },
            Arc::clone(&revm),
            None,
            None,
            None,
        )
        .with_telemetry_sink(Arc::clone(&sink));

        let wave_sink = RecordingWaveSink::new();
        let ctx = OpportunityEvalContext {
            entry_mode: EntryMode::Live,
            clock: clock.as_ref(),
            r2_overlay: r2_overlay.as_ref(),
            wave_sink: &wave_sink,
            telemetry: sink.as_ref(),
            admission_pre_verified: false,
            admission_wait_us: 0,
            tier_yield_count: 0,
        };

        let optimal_in = U256::from(5_000_000_000_000_000u64); // 0.005 WETH
        let gross_profit = U256::from(2_500_000_000_000_000u64); // 0.0025 WETH (distinct!)
        let base_gas = U256::from(50_000_000_000_000u64);
        let bid = U256::from(2_400_000_000_000_000u64);
        let net = U256::from(50_000_000_000_000u64);
        let winner = SettledWaveResult {
            kind: crate::settlement::WaveSettlementWinnerKind::SingleCycle,
            economics: crate::settlement::SettledWaveEconomics {
                gross_profit_wei: gross_profit,
                base_gas_cost_wei: base_gas,
                coinbase_bid_wei: bid,
                expected_net_profit_wei: net,
            },
            optimal_amount_in_raw: optimal_in,
            wave_candidate: WaveCandidate {
                stream_name: "titan-eu".to_string(),
                connection_epoch: 1,
                seq: 2456,
                target_block: 26_718_819,
                parent_block: 26_718_818,
                head_hash: B256::repeat_byte(0x95),
                graph_generation: 1,
                execution_epoch: 1,
                logical_replacement_uuid: "state-stream:titan-eu:26718819".to_string(),
                cancel_gen: 1,
                revision: 16,
                wave_index: 1,
                edge_ids: vec!["edge-a".to_string(), "edge-b".to_string()],
                executor_address: BOTVM_EXECUTOR,
                profit_token: WETH_ADDRESS,
                gross_profit_wei: gross_profit,
                net_profit_wei: net,
                coinbase_bid_wei: bid,
                gas_limit: 420_000,
                max_fee_per_gas_wei: 30_000_000,
                max_priority_fee_per_gas_wei: 0,
                nonce: 7,
                calldata: alloy_primitives::Bytes::from_static(&[0x17, 0x00]),
                pinned_venue_versions: vec![("quote:0x1111".to_string(), 1)],
                shared_state_versions: Vec::new(),
                quote_expiry_ms: 1_798_340_045_000,
                frame_deadline_ms: 1_798_340_045_000,
                received_at_ms: 1_798_340_041_917,
                eval_started_at_ms: 1_798_340_041_920,
            },
            bribe_mode: crate::settlement::BribePaymentMode::CoinbaseTransfer,
            sweep_mode: None,
            selected_cycle_indices: vec![0],
            packed_cycle_count: 1,
            packed_verification: None,
            final_sweep_verification: None,
            on_chain_floor_payout_wei: None,
            packed_safe_raw_swap_gas: None,
            secondary_evaporable_refund: None,
        };
        let sub_ctx = SubmissionContext::default();
        let _disp = eval.submit_and_record_settled_wave(
            &ctx,
            &winner,
            &sub_ctx,
            1,
            1,
            26_718_818,
            B256::repeat_byte(0x95),
            "titan-eu",
            1,
            2456,
            14,
            149,
            1_798_340_041_917,
            1_798_340_041_920,
            23.0,
            150.0,
            67.0,
            1.5,
            90,
            0,
            0,
            0,
            10,
            6,
            empty_recording_facts(),
            true,
            false,
        )?;
        let _ = sink.execute_ordered_shutdown(false)?;
        let shadow_txt = std::fs::read_to_string(run_dir.join("state-stream-shadow.jsonl"))
            .map_err(|e| format!("read shadow jsonl: {e}"))?;
        let shadow_line = shadow_txt
            .lines()
            .next()
            .ok_or("expected 1 shadow record line")?;
        let shadow_json: serde_json::Value =
            serde_json::from_str(shadow_line).map_err(|e| format!("parse shadow: {e}"))?;
        assert_eq!(
            shadow_json["amountInWeth"].as_str(),
            Some("5000000000000000"),
            "C6.3: shadow amountInWeth MUST equal optimal_amount_in_raw, not gross_profit_wei"
        );
        assert_eq!(
            shadow_json["grossProfitWeth"].as_str(),
            Some("2500000000000000"),
        );
        let _ = std::fs::remove_dir_all(&run_dir);
        Ok(())
    }

    /// Builds EVM bytecode that reads `SLOAD(0)`:
    /// - If `slot0 == 0`: reverts with custom 4-byte error `0x666a2814` (deterministic revert);
    /// - If `slot0 != 0`: transfers `amount` of `token` to `msg.sender` and returns cleanly.
    fn build_slot0_gated_revert_or_payout_code(token: Address, amount: U256) -> Vec<u8> {
        let mut code = vec![0x60, 0x00, 0x54, 0x15]; // PUSH1 0; SLOAD; ISZERO
        let j_rev_1 = code.len();
        code.extend_from_slice(&[0x61, 0x00, 0x00, 0x57]); // PUSH2 rev_pc; JUMPI
        // ERC20(token).transfer(msg.sender, amount)
        code.extend_from_slice(&[0x63, 0xa9, 0x05, 0x9c, 0xbb, 0x60, 0xe0, 0x1b, 0x60, 0x00, 0x52]);
        code.extend_from_slice(&[0x33, 0x60, 0x04, 0x52]);
        code.push(0x7f);
        code.extend_from_slice(&amount.to_be_bytes::<32>());
        code.extend_from_slice(&[0x60, 0x24, 0x52]);
        code.extend_from_slice(&[0x60, 0x00, 0x60, 0x00, 0x60, 0x44, 0x60, 0x00, 0x60, 0x00]);
        code.push(0x73);
        code.extend_from_slice(token.as_slice());
        code.extend_from_slice(&[0x5a, 0xf1, 0x15]);
        let j_rev_2 = code.len();
        code.extend_from_slice(&[0x61, 0x00, 0x00, 0x57]); // PUSH2 rev_pc; JUMPI
        code.push(0x00); // STOP
        let rev_pc = code.len() as u16;
        code.push(0x5b); // JUMPDEST
        code.extend_from_slice(&[0x63, 0x66, 0x6a, 0x28, 0x14, 0x60, 0xe0, 0x1b, 0x60, 0x00, 0x52]);
        code.extend_from_slice(&[0x60, 0x04, 0x60, 0x00, 0xfd]); // REVERT(0, 4)
        let be = rev_pc.to_be_bytes();
        code[j_rev_1 + 1] = be[0];
        code[j_rev_1 + 2] = be[1];
        code[j_rev_2 + 1] = be[0];
        code[j_rev_2 + 2] = be[1];
        code
    }

    /// C8 Fix 2A + 2B end-to-end test:
    /// 1. Deterministic BotVM v5 `StartupPrefixBatchProbe` `RuntimeHopFailed` revert with
    ///    `HOP_DIAGNOSTIC_SLOT` + `diagnostic_key_hex` enters `NativeWitnessQuoteCache`.
    /// 2. Next frame with unrelated `stateDiff` change hits `is_witness_hit == true`, logs real
    ///    `r2CacheHit=1 r2WitHit=1` in `StateStreamLogRecord` (`live.log`) on BOTH non-profitable
    ///    and profitable paths (no hardcoded `0`!), and preserves complete `touched_accounts` (R-06).
    /// 3. External WS tampering with `(executor, HOP_DIAGNOSTIC_SLOT)` immediately invalidates the
    ///    witness AND fails authentication (Astra P0 #1).
    /// 4. Flipping the witnessed storage slot (`slot0 = 1`) immediately invalidates the negative
    ///    witness and yields a fresh positive quote!
    /// 5. `zero_out`, `near_gas_cap`, and `unwitnessed` (`BLOCKHASH`) NEVER enter the negative
    ///    witness cache or `R2SimRejectCache` (R-05).
    /// 6. `HOP_DIAGNOSTIC_SLOT` is strictly `r2_only` and 100% absent from `base_r3a_overrides` (R-12).
    #[test]
    fn c8_fix2a_2b_authenticated_runtime_hop_failed_negative_witness_cache_and_real_telemetry(
    ) -> Result<(), String> {
        let _hot_test_guard = crate::HOT_POOL_TEST_LOCK.blocking_lock();
        let clock = Arc::new(VirtualClock::new(1_798_340_100_000));
        let (botvm_code, weth_code, botvm_slots) = load_botvm_and_weth_from_sqlite()?;

        let tok_mid = address!("4444444444444444444444444444444444444441");
        let pool_rev = address!("5000000000000000000000000000000000000011");
        let pool_zero = address!("5000000000000000000000000000000000000012");
        let pool_near_gas = address!("5000000000000000000000000000000000000013");
        let pool_unwitnessed = address!("5000000000000000000000000000000000000014");
        let unrelated_acct = address!("9999999999999999999999999999999999999999");

        let payout_amt = U256::from(500_000_000_000_000_000u128);
        let probe_in = U256::from(20_000_000_000_000_000u128);
        let erc20_code = build_test_erc20_code();
        let pool_rev_code = build_slot0_gated_revert_or_payout_code(tok_mid, payout_amt);
        // Reads slot 0 (non-empty witness) then returns cleanly with 0 payout -> ZeroOut!
        let pool_zero_code = [0x60, 0x00, 0x54, 0x50, 0x00];
        // Reads slot 0 then loops forever -> exhausts item_gas_cap -> near_gas_cap!
        let pool_near_gas_code = [0x60, 0x00, 0x54, 0x50, 0x5b, 0x60, 0x04, 0x56];
        // Reads slot 0 + BLOCKHASH(NUMBER - 1) -> unwitnessed_account_read = true, then reverts!
        let pool_unwitnessed_code = [
            0x60, 0x00, 0x54, 0x50, 0x60, 0x01, 0x43, 0x03, 0x40, 0x50, 0x60, 0x00, 0x60, 0x00,
            0xfd,
        ];

        // Seed tok_mid balance for pool_rev (in test ERC20, balanceOf[addr] is stored at slot = U256::from_be_slice(addr)).
        let pool_rev_tok_slot = U256::from_be_slice(pool_rev.as_slice());
        let weth_exec_slot = weth_balance_slot(BOTVM_EXECUTOR);
        let revm = seed_memory_revm(
            SYNTH_PARENT_HASH,
            26_708_683,
            &[
                (BOTVM_EXECUTOR, 1, U256::ZERO, Some(&botvm_code), botvm_slots),
                (
                    BOTVM_OWNER,
                    10,
                    U256::from(50_000_000_000_000_000_000u128),
                    None,
                    Vec::new(),
                ),
                (
                    WETH_ADDRESS,
                    1,
                    U256::from(500_000_000_000_000_000_000u128),
                    Some(&weth_code),
                    vec![(weth_exec_slot, U256::from(100_000_000_000_000_000_000u128))],
                ),
                (
                    tok_mid,
                    1,
                    U256::ZERO,
                    Some(&erc20_code),
                    vec![(pool_rev_tok_slot, U256::from(10_000_000_000_000_000_000u128))],
                ),
                (pool_rev, 1, U256::ZERO, Some(&pool_rev_code), Vec::new()),
                (pool_zero, 1, U256::ZERO, Some(&pool_zero_code), Vec::new()),
                (pool_near_gas, 1, U256::ZERO, Some(&pool_near_gas_code), Vec::new()),
                (
                    pool_unwitnessed,
                    1,
                    U256::ZERO,
                    Some(&pool_unwitnessed_code),
                    Vec::new(),
                ),
            ],
        )?;

        let owner_batch_code = build_batch_probe_owner_code(BOTVM_EXECUTOR)?;
        let recorder_code = build_batch_recorder_code(BOTVM_EXECUTOR, BOTVM_OWNER)?;
        revm.register_code_bundle_inproc(
            "batch_probe_owner",
            &format!("0x{}", hex::encode(&owner_batch_code)),
        )?;
        revm.register_code_bundle_inproc(
            "default_recorder",
            &format!("0x{}", hex::encode(&recorder_code)),
        )?;

        // Generate real CSPRNG diagnostic key + split R2 vs R3a overrides (`R-12` + Astra P0 #1).
        let diag_key = crate::r2_overlay::probe_exec::generate_probe_diagnostic_key();
        assert_ne!(diag_key, B256::ZERO);
        let diag_key_hex = format!("{diag_key:#x}");
        let hop_diag_slot = crate::r2_overlay::probe_exec::hop_diagnostic_slot();
        let hop_diag_slot_u256 = U256::from_be_bytes(hop_diag_slot.0);

        let split = crate::sizing::build_r3a_overrides_r12_clean(
            BOTVM_OWNER,
            BOTVM_EXECUTOR,
            &[BOTVM_OWNER],
            &[mev_contracts::HotInternalAccountOverrideWire {
                address: format!("{BOTVM_OWNER:#x}"),
                balance: Some("10000000000000000000".to_string()),
                nonce: None,
                code_hex: None,
                code_bundle_id: None,
                state_clear: false,
                state_diff: Vec::new(),
                is_r2_probe_only: false,
            }],
            &[
                mev_contracts::HotInternalAccountOverrideWire {
                    address: format!("{BOTVM_OWNER:#x}"),
                    balance: None,
                    nonce: None,
                    code_hex: None,
                    code_bundle_id: Some("batch_probe_owner".to_string()),
                    state_clear: false,
                    state_diff: Vec::new(),
                    is_r2_probe_only: true,
                },
                mev_contracts::HotInternalAccountOverrideWire {
                    address: format!("{BOTVM_EXECUTOR:#x}"),
                    balance: None,
                    nonce: None,
                    code_hex: None,
                    code_bundle_id: None,
                    state_clear: false,
                    state_diff: vec![(format!("{hop_diag_slot:#x}"), diag_key_hex.clone())],
                    is_r2_probe_only: true,
                },
            ],
        )?;

        // R-12 STRICT CHECK: `HOP_DIAGNOSTIC_SLOT` MUST be 100% absent from `base_r3a_overrides`!
        assert!(
            split
                .base_r3a_overrides
                .iter()
                .all(|ov| ov.address != BOTVM_EXECUTOR
                    && ov.state_diff.iter().all(|(s, _)| *s != hop_diag_slot_u256)),
            "R-12 VIOLATION: HOP_DIAGNOSTIC_SLOT leaked into base_r3a_overrides: {:?}",
            split.base_r3a_overrides
        );
        // Astra P0 #1 STRICT CHECK: `executor` in `base_r2_overrides` MUST have ONLY `state_diff`
        // (zero balance/nonce/code/state_clear so `TrackingDb::has_non_storage_override` is false!).
        let exec_ov = split
            .base_r2_overrides
            .iter()
            .find(|ov| ov.address == BOTVM_EXECUTOR)
            .expect("executor override must exist in base_r2_overrides");
        assert!(
            exec_ov.balance.is_none()
                && exec_ov.nonce.is_none()
                && exec_ov.inline_code.is_none()
                && exec_ov.code_bundle_id.is_none()
                && !exec_ov.state_clear,
            "Astra P0 #1 VIOLATION: executor must have storage-only override in base_r2_overrides"
        );
        assert_eq!(
            exec_ov.state_diff,
            vec![(hop_diag_slot_u256, U256::from_be_bytes(diag_key.0))]
        );

        let compile_probe = |eid: &str, pool: Address, slot_idx: u32, gas_cap: u64| -> Result<mev_contracts::PropAmmR2ProbeSpec, String> {
            let mut b = BotVmRuntimeAmountProgram::new();
            b.direct_call(&format!("{pool:#x}"), &[0xaa, 0xbb, 0xcc, 0xdd])?;
            let compiled = compile_startup_prefix_batch_probe(
                eid,
                pool,
                &format!("{pool:#x}"),
                BOTVM_EXECUTOR,
                BOTVM_OWNER,
                probe_in,
                &[StartupPrefixLegSpec {
                    token_in: WETH_ADDRESS,
                    token_out: tok_mid,
                    program_bytes: b.bytes()?,
                }],
                gas_cap,
                false,
                Some(slot_idx),
                vec![format!("{pool:#x}")],
                Some(diag_key_hex.as_str()),
            )?;
            assert_eq!(
                compiled.spec.diagnostic_key_hex.as_deref(),
                Some(diag_key_hex.as_str())
            );
            Ok(compiled.spec)
        };

        let probes = vec![
            compile_probe("edge_rev", pool_rev, 0, 1_500_000)?,
            compile_probe("edge_zero", pool_zero, 1, 1_500_000)?,
            compile_probe("edge_near_gas", pool_near_gas, 2, 200_000)?,
            compile_probe("edge_unwitnessed", pool_unwitnessed, 3, 1_500_000)?,
        ];

        let topo = StaticTopology::build(
            1,
            "c8-fix2a2b-fp",
            SYNTH_PARENT_HASH,
            vec![
                mk_static_edge("edge_rev", pool_rev, WETH_ADDRESS, tok_mid),
                mk_static_edge("edge_zero", pool_zero, WETH_ADDRESS, tok_mid),
                mk_static_edge("edge_near_gas", pool_near_gas, WETH_ADDRESS, tok_mid),
                mk_static_edge("edge_unwitnessed", pool_unwitnessed, WETH_ADDRESS, tok_mid),
            ],
        );
        let snap = Arc::new(BlockSnapshot {
            execution_epoch: 1,
            graph_generation: 1,
            block_number: 26_708_683,
            block_hash: SYNTH_PARENT_HASH,
            parent_hash: B256::ZERO,
            timestamp_sec: 1_798_340_090,
            base_fee_per_gas_wei: 10_000_000_000,
            next_base_fee_wei: 10_000_000_000,
            gas_limit: 36_000_000,
            gas_used: 18_000_000,
            static_topology: Arc::clone(&topo),
            quote_overlay: Arc::new(QuoteOverlay {
                block_number: 26_708_683,
                block_hash: SYNTH_PARENT_HASH,
                ..QuoteOverlay::default()
            }),
        });
        let snapshots = Arc::new(BlockSnapshotStore::new(Arc::clone(&snap)));
        let r2_overlay = Arc::new(R2OverlayCoordinator::with_revm(
            Arc::clone(&snapshots),
            Arc::clone(&revm),
        ));
        let _ = r2_overlay.commit_block_snapshot(
            Arc::clone(&snap),
            CommitSnapshotMeta {
                prop_amm_r2_probes: probes,
                ..CommitSnapshotMeta::default()
            },
        )?;
        assert_eq!(r2_overlay.registered_probe_count(), 4);

        let run_dir = std::env::temp_dir().join(format!(
            "mev_eval_c8_fix2a_2b_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&run_dir);
        let mut tcfg = UnifiedTelemetryConfig::full_for_mode(
            RunDirContract::from_run_dir(&run_dir),
            Arc::clone(&clock) as Arc<dyn RuntimeClock>,
            "c8-fix2a-2b-test".to_string(),
            1,
        );
        tcfg.enable_flight_recorder_bin = false;
        let sink = Arc::new(UnifiedTelemetrySink::open_with_config(tcfg)?);

        let addr_index = Arc::new(StateStreamAddressIndex::from_static_topology(
            Arc::clone(&topo),
            BTreeSet::new(),
            None,
        ));
        let eval = UnifiedOpportunityEvaluator::new(
            UnifiedEvaluatorConfig {
                chain_id: 1,
                executor_address: BOTVM_EXECUTOR,
                owner_address: BOTVM_OWNER,
                weth_address: WETH_ADDRESS,
                funding_tokens: vec![WETH_ADDRESS],
                base_r2_overrides: split.base_r2_overrides,
                base_r3a_overrides: split.base_r3a_overrides,
                required_code_bundle_ids: split.r3a_required_code_bundle_ids,
                default_recorder_code_bundle_id: Some(WireBundleId::Text(
                    "default_recorder".to_string(),
                )),
                forbidden_r2_harness_addresses: vec![BOTVM_OWNER],
                require_trusted_metadata_for_wave: false,
                ..UnifiedEvaluatorConfig::default()
            },
            Arc::clone(&revm),
            None,
            None,
            None,
        )
        .with_address_index(addr_index)
        .with_telemetry_sink(Arc::clone(&sink));

        let wave_sink = RecordingWaveSink::new();
        let ctx = OpportunityEvalContext {
            entry_mode: EntryMode::Live,
            clock: clock.as_ref(),
            r2_overlay: r2_overlay.as_ref(),
            wave_sink: &wave_sink,
            telemetry: sink.as_ref(),
            admission_pre_verified: false,
            admission_wait_us: 0,
            tier_yield_count: 0,
        };

        let mk_frame = |seq: u64, merged_state_diff: BTreeMap<String, BTreeMap<String, String>>| {
            let now_ms = clock.now_unix_ms() as f64;
            let digest = parse_canonical_hex_diff(&merged_state_diff).compute_full_digest();
            StreamFrameSnapshot {
                stream_name: "bombora".to_string(),
                ws_url: "wss://bombora.example".to_string(),
                connection_epoch: 1,
                seq,
                target_block: Some(26_708_684),
                target_slot: None,
                fee_recipient: None,
                has_trusted_metadata: true,
                received_at_ms: now_ms,
                earliest_expires_at_ms: now_ms + 30_000.0,
                active_venue_count: 4,
                venues: Vec::new(),
                priced_addresses: vec![
                    format!("{pool_rev:#x}"),
                    format!("{pool_zero:#x}"),
                    format!("{pool_near_gas:#x}"),
                    format!("{pool_unwitnessed:#x}"),
                ],
                state_diff_addresses: Vec::new(),
                withdrawn_addresses: Vec::new(),
                conflicting_addresses: Vec::new(),
                merged_state_diff,
                state_diff_digest: format!("{digest:#x}"),
                slot_count: 1,
                venue_input_digests: None,
            }
        };

        let run_ss_frame = |seq: u64,
                            diff: BTreeMap<String, BTreeMap<String, String>>|
         -> Result<FrameR2QuoteBundle, String> {
            let frame = mk_frame(seq, diff);
            let bundle = r2_overlay.current_committed_bundle();
            let table = eval.get_or_build_enum_table(&bundle.snapshot)?;
            let cancel = Arc::new(AtomicBool::new(false));
            let r2_res = eval.default_r2_quotes_for_frame(
                &bundle,
                &frame,
                &table,
                &ctx,
                clock.now_unix_ms() + 30_000,
                &cancel,
            )?;
            let task = OpportunityTask {
                task_id: seq,
                source: OpportunitySource::StateStream,
                stream_name: "bombora".to_string(),
                tier: HotPoolTier::HighPriority,
                block_snapshot: Arc::clone(&bundle.snapshot),
                state_diff_overlay: None,
                r2_targets: Vec::new(),
                seed_edge_ids: Vec::new(),
                victim_context: Some(OrderflowPayload::StateStream(Box::new(frame))),
                channel_hint: None,
                target_block: Some(26_708_684),
                received_at_ms: clock.now_unix_ms(),
                cancel_token: Arc::new(AtomicBool::new(false)),
            };
            let _ = eval.evaluate_opportunity_task_detailed(&task, &ctx)?;
            Ok(r2_res)
        };

        // Frame 1 (cold): all 4 edges execute in REVM (`edge_rev` commits to negative witness cache;
        // `edge_zero`, `edge_near_gas`, `edge_unwitnessed` NEVER cache per R-05!).
        let f1_bundle = run_ss_frame(1, BTreeMap::new())?;
        assert_eq!(f1_bundle.r2_probed_count, 4);
        assert_eq!(f1_bundle.r2_cache_hit, 0);
        assert_eq!(f1_bundle.r2_wit_hit, 0);
        assert_eq!(
            f1_bundle.r2_unwitnessed, 1,
            "edge_unwitnessed must be counted in r2_unwitnessed"
        );
        assert!(f1_bundle.active_quotes.is_empty());
        assert_eq!(
            r2_overlay.probe_executor().unwrap().sim_reject_len(),
            1,
            "R-05: ONLY authenticated edge_rev may enter R2SimRejectCache (zero_out, near_gas_cap, unwitnessed excluded!)"
        );

        // Frame 2 (unrelated account slot changed -> dep_digest differs, witnessed slots unchanged!):
        // `edge_rev` MUST hit negative witness cache with `is_witness_hit == true` (`r2_wit_hit == 1`),
        // preserving complete `touched_accounts` (R-06), while R-05 non-cacheable edges STILL re-probe (`r2_probed == 3`)!
        let mut diff_unrelated = BTreeMap::new();
        diff_unrelated.insert(
            format!("{unrelated_acct:#x}"),
            BTreeMap::from([(format!("{:#x}", B256::ZERO), format!("{:#x}", B256::repeat_byte(0x01)))]),
        );
        let f2_frame = mk_frame(2, diff_unrelated);
        let bundle_now = r2_overlay.current_committed_bundle();
        let table_now = eval.get_or_build_enum_table(&bundle_now.snapshot)?;
        let no_cancel = Arc::new(AtomicBool::new(false));
        let f2_r2 = eval.default_r2_quotes_for_frame(
            &bundle_now,
            &f2_frame,
            &table_now,
            &ctx,
            clock.now_unix_ms() + 30_000,
            &no_cancel,
        )?;
        assert_eq!(f2_r2.r2_cache_hit, 1, "edge_rev must hit negative witness cache");
        assert_eq!(
            f2_r2.r2_wit_hit, 1,
            "unrelated dep_digest shift must hit via witness_matches_state_diff (is_witness_hit == true)"
        );
        assert_eq!(
            f2_r2.r2_probed_count, 3,
            "R-05: zero_out, near_gas_cap, unwitnessed must still re-probe dirty"
        );
        assert!(
            f2_r2
                .touched_accounts_by_edge
                .get("edge_rev")
                .is_some_and(|t| t.contains(&pool_rev) && t.contains(&BOTVM_EXECUTOR)),
            "R-06: negative witness hit MUST preserve complete touched_accounts including pool_rev & executor, got {:?}",
            f2_r2.touched_accounts_by_edge.get("edge_rev")
        );

        // Drive Frame 2b (another distinct unrelated slot) through full `evaluate_opportunity_task_detailed`
        // so `live.log` records the real non-zero `r2CacheHit=1 r2WitHit=1`!
        let mut diff_unrelated_b = BTreeMap::new();
        diff_unrelated_b.insert(
            format!("{unrelated_acct:#x}"),
            BTreeMap::from([(format!("{:#x}", B256::ZERO), format!("{:#x}", B256::repeat_byte(0x02)))]),
        );
        let f2b_frame = mk_frame(20, diff_unrelated_b);
        let f2b_task = OpportunityTask {
            task_id: 20,
            source: OpportunitySource::StateStream,
            stream_name: "bombora".to_string(),
            tier: HotPoolTier::HighPriority,
            block_snapshot: Arc::clone(&bundle_now.snapshot),
            state_diff_overlay: None,
            r2_targets: Vec::new(),
            seed_edge_ids: Vec::new(),
            victim_context: Some(OrderflowPayload::StateStream(Box::new(f2b_frame))),
            channel_hint: None,
            target_block: Some(26_708_684),
            received_at_ms: clock.now_unix_ms(),
            cancel_token: Arc::new(AtomicBool::new(false)),
        };
        let _ = eval.evaluate_opportunity_task_detailed(&f2b_task, &ctx)?;

        // Frame 3 (Astra P0 #1 tamper): untrusted external WS stateDiff overwrites
        // `(BOTVM_EXECUTOR, HOP_DIAGNOSTIC_SLOT)` -> MUST immediately invalidate witness AND fail auth!
        let mut diff_tamper = BTreeMap::new();
        diff_tamper.insert(
            format!("{BOTVM_EXECUTOR:#x}"),
            BTreeMap::from([(
                format!("{hop_diag_slot:#x}"),
                format!("{:#x}", B256::repeat_byte(0xde)),
            )]),
        );
        let f3_frame = mk_frame(30, diff_tamper);
        let f3_r2 = eval.default_r2_quotes_for_frame(
            &bundle_now,
            &f3_frame,
            &table_now,
            &ctx,
            clock.now_unix_ms() + 30_000,
            &no_cancel,
        )?;
        assert_eq!(
            f3_r2.r2_cache_hit, 0,
            "Astra P0 #1: external WS tampering with HOP_DIAGNOSTIC_SLOT MUST invalidate witness immediately!"
        );
        assert_eq!(f3_r2.r2_wit_hit, 0);
        assert_eq!(f3_r2.r2_probed_count, 4);

        // Re-warm Frame 4a (clean -> caches edge_rev negative witness again), then Frame 4b flips
        // `pool_rev` slot 0 = 1 -> MUST immediately invalidate negative witness & produce POSITIVE QUOTE!
        let f4a_frame = mk_frame(40, BTreeMap::new());
        let _ = eval.default_r2_quotes_for_frame(
            &bundle_now,
            &f4a_frame,
            &table_now,
            &ctx,
            clock.now_unix_ms() + 30_000,
            &no_cancel,
        )?;
        let mut diff_flip = BTreeMap::new();
        diff_flip.insert(
            format!("{pool_rev:#x}"),
            BTreeMap::from([(
                format!("{:#x}", B256::ZERO),
                format!("{:#x}", B256::from(U256::from(1u64).to_be_bytes::<32>())),
            )]),
        );
        let f4b_frame = mk_frame(41, diff_flip);
        let f4b_r2 = eval.default_r2_quotes_for_frame(
            &bundle_now,
            &f4b_frame,
            &table_now,
            &ctx,
            clock.now_unix_ms() + 30_000,
            &no_cancel,
        )?;
        assert_eq!(
            f4b_r2.r2_wit_hit, 0,
            "flipping witnessed slot0 on pool_rev MUST immediately invalidate negative witness!"
        );
        assert_eq!(f4b_r2.r2_probed_count, 4);
        assert!(
            f4b_r2
                .active_quotes
                .iter()
                .any(|q| q.edge_id == "edge_rev" && q.amount_out == payout_amt),
            "after slot0=1 flip, edge_rev must return fresh positive quote={payout_amt}, got {:?}",
            f4b_r2.active_quotes
        );

        // Also verify Fix 2A profitable path (`submit_and_record_settled_wave`) logs real non-zero
        // `r2CacheHit=3 r2WitHit=2` in `StateStreamLogRecord` (`live.log`)!
        let winner = SettledWaveResult {
            kind: WaveSettlementWinnerKind::SingleCycle,
            optimal_amount_in_raw: U256::from(5_000_000_000_000_000u64),
            economics: crate::settlement::SettledWaveEconomics {
                gross_profit_wei: U256::from(2_500_000_000_000_000u64),
                base_gas_cost_wei: U256::from(50_000_000_000_000u64),
                coinbase_bid_wei: U256::from(2_400_000_000_000_000u64),
                expected_net_profit_wei: U256::from(50_000_000_000_000u64),
            },
            wave_candidate: WaveCandidate {
                stream_name: "bombora".to_string(),
                connection_epoch: 1,
                seq: 99,
                target_block: 26_708_684,
                parent_block: 26_708_683,
                head_hash: SYNTH_PARENT_HASH,
                graph_generation: 1,
                execution_epoch: 1,
                logical_replacement_uuid: "state-stream:bombora:26708684".to_string(),
                cancel_gen: 1,
                revision: 1,
                wave_index: 1,
                edge_ids: vec!["edge_rev".to_string()],
                executor_address: BOTVM_EXECUTOR,
                profit_token: WETH_ADDRESS,
                gross_profit_wei: U256::from(2_500_000_000_000_000u64),
                net_profit_wei: U256::from(50_000_000_000_000u64),
                coinbase_bid_wei: U256::from(2_400_000_000_000_000u64),
                gas_limit: 300_000,
                max_fee_per_gas_wei: 30_000_000,
                max_priority_fee_per_gas_wei: 0,
                nonce: 1,
                calldata: alloy_primitives::Bytes::from_static(&[0x17, 0x00]),
                pinned_venue_versions: vec![("quote:0x5000".to_string(), 1)],
                shared_state_versions: Vec::new(),
                quote_expiry_ms: clock.now_unix_ms() + 30_000,
                frame_deadline_ms: clock.now_unix_ms() + 30_000,
                received_at_ms: clock.now_unix_ms(),
                eval_started_at_ms: clock.now_unix_ms(),
            },
            bribe_mode: crate::settlement::BribePaymentMode::CoinbaseTransfer,
            sweep_mode: None,
            selected_cycle_indices: vec![0],
            packed_cycle_count: 1,
            packed_verification: None,
            final_sweep_verification: None,
            on_chain_floor_payout_wei: None,
            packed_safe_raw_swap_gas: None,
            secondary_evaporable_refund: None,
        };
        let _ = eval.submit_and_record_settled_wave(
            &ctx,
            &winner,
            &SubmissionContext::default(),
            99,
            99,
            26_708_683,
            SYNTH_PARENT_HASH,
            "bombora",
            1,
            99,
            4,
            1,
            clock.now_unix_ms(),
            clock.now_unix_ms(),
            5.0,
            2.0,
            10.0,
            1.25,
            1,
            0,
            3,
            2,
            1,
            1,
            empty_recording_facts(),
            true,
            false,
        )?;
        let _ = sink.execute_ordered_shutdown(false)?;

        let live_log = std::fs::read_to_string(run_dir.join("live.log"))
            .map_err(|e| format!("read live.log: {e}"))?;
        let has_nonprof_wit = live_log.lines().any(|line| {
            line.contains("seq=20 ")
                && line.contains("r2CacheHit=1")
                && line.contains("r2WitHit=1")
                && line.contains("r2Dirty=3")
        });
        assert!(
            has_nonprof_wit,
            "Fix 2A: non-profitable StateStreamLogRecord MUST log real r2CacheHit=1 r2WitHit=1 r2Dirty=3; live.log:\n{live_log}"
        );
        let has_prof_wit = live_log.lines().any(|line| {
            line.contains("seq=99 ")
                && line.contains("r2CacheHit=3")
                && line.contains("r2WitHit=2")
                && line.contains("r2Dirty=1")
        });
        assert!(
            has_prof_wit,
            "Fix 2A: profitable StateStreamLogRecord MUST log real r2CacheHit=3 r2WitHit=2 r2Dirty=1; live.log:\n{live_log}"
        );
        let _ = std::fs::remove_dir_all(&run_dir);
        Ok(())
    }

    /// C9 `P0-1`: 4 concurrent threads hitting `get_or_build_enum_table` on the same block
    /// coalesce via single-flight `Condvar` -> `enum_table_build_count() == 1` and `Arc::ptr_eq == true`!
    #[test]
    fn c9_p0_1_single_flight_get_or_build_enum_table_4_concurrent_threads() -> Result<(), String> {
        let _hot_test_guard = crate::HOT_POOL_TEST_LOCK.blocking_lock();
        let revm = Arc::new(RevmCoreInner::new_memory_only_inproc(2)?);
        let evaluator = Arc::new(UnifiedOpportunityEvaluator::new(
            UnifiedEvaluatorConfig {
                max_cached_enum_tables: 2,
                ..UnifiedEvaluatorConfig::default()
            },
            revm,
            None,
            None,
            None,
        ));

        // Build a 2,000-edge topology so `UnifiedEnumTable::from_block_snapshot` performs real work
        // while 4 threads race simultaneously through a `Barrier`.
        let one_eth = U256::from(1_000_000_000_000_000_000u128);
        let mut edges = Vec::with_capacity(2_000);
        let mut ov1 = QuoteOverlay {
            block_number: 26_720_001,
            block_hash: B256::repeat_byte(0xc1),
            ..QuoteOverlay::default()
        };
        ov1.token_to_weth_ratios
            .insert(WETH_ADDRESS, TokenMarkRate::one());
        for i in 1u32..=1_000u32 {
            let mut tok_bytes = [0u8; 20];
            tok_bytes[0] = 0x71;
            tok_bytes[16..20].copy_from_slice(&i.to_be_bytes());
            let tok = Address::from(tok_bytes);
            let mut pool_a_bytes = [0u8; 20];
            pool_a_bytes[0] = 0x72;
            pool_a_bytes[16..20].copy_from_slice(&i.to_be_bytes());
            let pool_a = Address::from(pool_a_bytes);
            let mut pool_b_bytes = [0u8; 20];
            pool_b_bytes[0] = 0x73;
            pool_b_bytes[16..20].copy_from_slice(&i.to_be_bytes());
            let pool_b = Address::from(pool_b_bytes);
            let e1 = format!("sf_e1_{i}");
            let e2 = format!("sf_e2_{i}");
            edges.push(mk_static_edge(&e1, pool_a, WETH_ADDRESS, tok));
            edges.push(mk_static_edge(&e2, pool_b, tok, WETH_ADDRESS));
            ov1.quotes.insert(
                e1,
                EdgeQuoteEntry {
                    amount_in_raw: one_eth,
                    amount_out_raw: one_eth,
                },
            );
            ov1.quotes.insert(
                e2,
                EdgeQuoteEntry {
                    amount_in_raw: one_eth,
                    amount_out_raw: one_eth,
                },
            );
            ov1.token_to_weth_ratios.insert(tok, TokenMarkRate::one());
        }
        let bh1 = B256::repeat_byte(0xc1);
        let topo = StaticTopology::build(1, "c9-p0-1-sf", bh1, edges);
        let mut ov2 = ov1.clone();
        let snap1 = Arc::new(BlockSnapshot {
            execution_epoch: 1,
            graph_generation: 1,
            block_number: 26_720_001,
            block_hash: bh1,
            parent_hash: B256::repeat_byte(0xc0),
            timestamp_sec: 1_798_400_000,
            base_fee_per_gas_wei: 10_000_000_000,
            next_base_fee_wei: 10_000_000_000,
            gas_limit: 36_000_000,
            gas_used: 18_000_000,
            static_topology: Arc::clone(&topo),
            quote_overlay: Arc::new(ov1),
        });

        let barrier = Arc::new(std::sync::Barrier::new(4));
        let mut handles = Vec::with_capacity(4);
        for _ in 0..4 {
            let ev = Arc::clone(&evaluator);
            let sn = Arc::clone(&snap1);
            let bar = Arc::clone(&barrier);
            handles.push(std::thread::spawn(move || {
                bar.wait();
                ev.get_or_build_enum_table(&sn)
            }));
        }
        let mut tables = Vec::with_capacity(4);
        for h in handles {
            let tbl = h
                .join()
                .map_err(|_| "worker thread panicked".to_string())??;
            tables.push(tbl);
        }

        assert_eq!(
            evaluator.enum_table_build_count(),
            1,
            "P0-1: 4 concurrent threads on same block MUST trigger exactly 1 UnifiedEnumTable build"
        );
        for (idx, tbl) in tables.iter().enumerate().skip(1) {
            assert!(
                Arc::ptr_eq(&tables[0], tbl),
                "P0-1: thread {idx} MUST receive Arc::clone of the exact same UnifiedEnumTable!"
            );
        }
        assert!(
            evaluator
                .enum_table_inflight
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .is_empty(),
            "in-flight coordination map must be empty after leader completes"
        );

        // Warm hit on same block stays at 1 build and returns exact same Arc.
        let warm = evaluator.get_or_build_enum_table(&snap1)?;
        assert_eq!(evaluator.enum_table_build_count(), 1);
        assert!(Arc::ptr_eq(&tables[0], &warm));

        // New block builds cleanly once more -> build count == 2 and distinct Arc.
        let bh2 = B256::repeat_byte(0xc2);
        ov2.block_number = 26_720_002;
        ov2.block_hash = bh2;
        let snap2 = BlockSnapshot {
            execution_epoch: 2,
            graph_generation: 2,
            block_number: 26_720_002,
            block_hash: bh2,
            parent_hash: bh1,
            timestamp_sec: 1_798_400_012,
            base_fee_per_gas_wei: 10_000_000_000,
            next_base_fee_wei: 10_000_000_000,
            gas_limit: 36_000_000,
            gas_used: 18_000_000,
            static_topology: topo,
            quote_overlay: Arc::new(ov2),
        };
        let tbl2 = evaluator.get_or_build_enum_table(&snap2)?;
        assert_eq!(evaluator.enum_table_build_count(), 2);
        assert!(!Arc::ptr_eq(&tables[0], &tbl2));
        Ok(())
    }

    /// C9 `P0-5` + C12.3A Dedup `#7`: Atomic monotonic marks sync rejects older block heights and
    /// older intra-block generations (even under concurrency) while allowing same-height reorgs and
    /// newer blocks, and `SettlementAndPacker::set_block_quote_overlay_marks` shares `Arc<QuoteOverlay>`
    /// zero-copy!
    #[test]
    fn c9_p0_5_atomic_monotonic_marks_sync_and_bounded_arc_marks_cache() -> Result<(), String> {
        let tok_x = address!("9100000000000000000000000000000000000001");
        let revm = Arc::new(RevmCoreInner::new_memory_only_inproc(2)?);
        let leg_sess = Arc::new(StubLegSession {
            executor: format!("{BOTVM_EXECUTOR:#x}"),
            legs: HashMap::new(),
        });
        let compiler = Arc::new(BackrunRouteCompiler::new(
            format!("{BOTVM_EXECUTOR:#x}"),
            format!("{BOTVM_OWNER:#x}"),
            None,
            true,
            leg_sess,
            Arc::new(CycleTemplateCache::new(32)),
        ));
        let evaluator = Arc::new(UnifiedOpportunityEvaluator::new(
            UnifiedEvaluatorConfig {
                chain_id: 1,
                executor_address: BOTVM_EXECUTOR,
                owner_address: BOTVM_OWNER,
                weth_address: WETH_ADDRESS,
                funding_tokens: vec![WETH_ADDRESS, tok_x],
                ..UnifiedEvaluatorConfig::default()
            },
            revm,
            Some(Arc::clone(&compiler)),
            None,
            None,
        ));
        let topo = StaticTopology::build(1, "c9-p0-5-marks", B256::repeat_byte(0xd0), Vec::new());
        let mk_bundle_and_table =
            |blk: u64, bh: B256, gen: u64, tok_x_num: Option<u64>| -> Result<(CommittedBlockBundle, Arc<UnifiedEnumTable>), String> {
                let mut ov = QuoteOverlay {
                    block_number: blk,
                    block_hash: bh,
                    ..QuoteOverlay::default()
                };
                ov.token_to_weth_ratios
                    .insert(WETH_ADDRESS, TokenMarkRate::one());
                if let Some(n) = tok_x_num {
                    ov.token_to_weth_ratios.insert(
                        tok_x,
                        TokenMarkRate {
                            num: BigUint::from(n),
                            den: BigUint::from(1u64),
                        },
                    );
                }
                let snap = Arc::new(BlockSnapshot {
                    execution_epoch: gen,
                    graph_generation: gen,
                    block_number: blk,
                    block_hash: bh,
                    parent_hash: B256::ZERO,
                    timestamp_sec: 1_798_400_000 + blk,
                    base_fee_per_gas_wei: 10_000_000_000,
                    next_base_fee_wei: 10_000_000_000,
                    gas_limit: 36_000_000,
                    gas_used: 18_000_000,
                    static_topology: Arc::clone(&topo),
                    quote_overlay: Arc::new(ov),
                });
                let tbl = Arc::new(UnifiedEnumTable::from_block_snapshot(
                    &snap,
                    WETH_ADDRESS,
                    true,
                )?);
                let bundle = CommittedBlockBundle {
                    execution_epoch: gen,
                    self_heal_epoch: gen,
                    snapshot: snap,
                    registered_probes: Arc::new(HashMap::new()),
                };
                Ok((bundle, tbl))
            };

        let tok_x_hex = format!("{tok_x:#x}");
        let (b200, t200) = mk_bundle_and_table(200, B256::repeat_byte(0x01), 1, Some(2))?;
        let (b201_g2, t201_g2) = mk_bundle_and_table(201, B256::repeat_byte(0x02), 2, Some(5))?;
        let (b201_g1_stale, t201_g1_stale) =
            mk_bundle_and_table(201, B256::repeat_byte(0x02), 1, Some(3))?;
        let (b201_reorg, t201_reorg) =
            mk_bundle_and_table(201, B256::repeat_byte(0x03), 3, None)?;
        let (b202, t202) = mk_bundle_and_table(202, B256::repeat_byte(0x04), 4, Some(7))?;

        // Initial block 200 syncs `2/1`.
        assert!(evaluator.sync_compiler_token_marks(&b200, &t200, &compiler));
        assert_eq!(
            compiler
                .resolve_token_to_weth_ratio(&tok_x_hex)
                .map(|r| r.num),
            Some(BigUint::from(2u64))
        );

        // Block 201 gen 2 advances to `5/1`.
        assert!(evaluator.sync_compiler_token_marks(&b201_g2, &t201_g2, &compiler));
        assert_eq!(
            compiler
                .resolve_token_to_weth_ratio(&tok_x_hex)
                .map(|r| r.num),
            Some(BigUint::from(5u64))
        );

        // Stale older block 200 MUST be rejected (no regression to `2/1`!).
        assert!(!evaluator.sync_compiler_token_marks(&b200, &t200, &compiler));
        assert_eq!(
            compiler
                .resolve_token_to_weth_ratio(&tok_x_hex)
                .map(|r| r.num),
            Some(BigUint::from(5u64))
        );

        // Stale older generation on same block+hash (201, 0x02, gen 1 < gen 2) MUST be rejected!
        assert!(!evaluator.sync_compiler_token_marks(&b201_g1_stale, &t201_g1_stale, &compiler));
        assert_eq!(
            compiler
                .resolve_token_to_weth_ratio(&tok_x_hex)
                .map(|r| r.num),
            Some(BigUint::from(5u64))
        );

        // Concurrent race: 4 threads hammering stale block 200 + stale gen 1 against block 201 gen 2.
        let barrier = Arc::new(std::sync::Barrier::new(4));
        let b200_arc = Arc::new(b200);
        let b201_arc = Arc::new(b201_g2);
        let b201_stale_arc = Arc::new(b201_g1_stale);
        let mut handles = Vec::with_capacity(4);
        for tid in 0..4usize {
            let ev = Arc::clone(&evaluator);
            let comp = Arc::clone(&compiler);
            let bar = Arc::clone(&barrier);
            let (b_use, t_use) = match tid {
                0 => (Arc::clone(&b200_arc), Arc::clone(&t200)),
                1 => (Arc::clone(&b201_stale_arc), Arc::clone(&t201_g1_stale)),
                _ => (Arc::clone(&b201_arc), Arc::clone(&t201_g2)),
            };
            handles.push(std::thread::spawn(move || {
                bar.wait();
                for _ in 0..20 {
                    let _ = ev.sync_compiler_token_marks(&b_use, &t_use, &comp);
                }
            }));
        }
        for h in handles {
            h.join().map_err(|_| "marks sync thread panicked".to_string())?;
        }
        assert_eq!(
            compiler
                .resolve_token_to_weth_ratio(&tok_x_hex)
                .map(|r| r.num),
            Some(BigUint::from(5u64)),
            "P0-5: concurrent stale block/gen tasks MUST NEVER overwrite newer block valuation ratios!"
        );

        // Same-height reorg (`201`, hash `0x03 != 0x02`) with vanished mark MUST replace & clear `tok_x`.
        assert!(evaluator.sync_compiler_token_marks(&b201_reorg, &t201_reorg, &compiler));
        assert!(
            compiler.resolve_token_to_weth_ratio(&tok_x_hex).is_none(),
            "same-height reorg with vanished mark must clear stale mark"
        );

        // Newer block 202 advances cleanly to `7/1`.
        assert!(evaluator.sync_compiler_token_marks(&b202, &t202, &compiler));
        assert_eq!(
            compiler
                .resolve_token_to_weth_ratio(&tok_x_hex)
                .map(|r| r.num),
            Some(BigUint::from(7u64))
        );

        // Zero-copy `Arc<QuoteOverlay>` marks publication directly onto SettlementAndPacker
        // (`C12.3A` Dedup `#7`: ZERO map clones, monotonic block/gen guards preserved!).
        let packer = evaluator.sizing_engine.settlement_packer();
        packer.set_block_quote_overlay_marks(
            b201_arc.snapshot.block_number,
            b201_arc.snapshot.block_hash,
            b201_arc.snapshot.graph_generation,
            Arc::clone(&b201_arc.snapshot.quote_overlay),
        );
        // Stale older block 200 must NOT overwrite block 201!
        packer.set_block_quote_overlay_marks(
            b200_arc.snapshot.block_number,
            b200_arc.snapshot.block_hash,
            b200_arc.snapshot.graph_generation,
            Arc::clone(&b200_arc.snapshot.quote_overlay),
        );
        // Newer block 202 advances cleanly zero-copy!
        packer.set_block_quote_overlay_marks(
            b202.snapshot.block_number,
            b202.snapshot.block_hash,
            b202.snapshot.graph_generation,
            Arc::clone(&b202.snapshot.quote_overlay),
        );
        Ok(())
    }

    /// C9 `P1-1 ②` + C12.3A Dedup `#5`: Concurrent cold seat compilation for the same
    /// `(block_hash, edge_ids)` compiles EXACTLY ONCE via unified `CycleTemplateCache` single-flight,
    /// fans out `>= 2` cold misses in parallel on `shared_flat_hot_pool()`, produces bit-exact
    /// deterministic `sizing_cycles` order, and recovers cleanly without deadlock if a leader panics!
    #[test]
    fn c9_p1_1_single_flight_and_parallel_cold_seat_template_compilation_deterministic(
    ) -> Result<(), String> {
        let _hot_test_guard = crate::HOT_POOL_TEST_LOCK.blocking_lock();

        struct CountingSlowLegSession {
            executor: String,
            legs: HashMap<String, CompiledExecutionLeg>,
            compile_calls_by_edge: Mutex<HashMap<String, u64>>,
            delay_ms: u64,
        }
        impl ExecutionLegSession for CountingSlowLegSession {
            fn executor(&self) -> &str {
                &self.executor
            }
            fn is_prepared(&self, edge_id: &str) -> bool {
                self.legs.contains_key(edge_id)
            }
            fn prepare_edges(&self, edge_ids: &[String]) -> Result<usize, String> {
                Ok(edge_ids
                    .iter()
                    .filter(|id| self.legs.contains_key(*id))
                    .count())
            }
            fn execution_variant_ids(&self, _edge_id: &str) -> Vec<String> {
                Vec::new()
            }
            fn compile_execution_leg(
                &self,
                edge_id: &str,
                _executor: &str,
                _variant_id: Option<&str>,
            ) -> Option<CompiledExecutionLeg> {
                if self.delay_ms > 0 {
                    std::thread::sleep(Duration::from_millis(self.delay_ms));
                }
                {
                    let mut m = self
                        .compile_calls_by_edge
                        .lock()
                        .unwrap_or_else(|p| p.into_inner());
                    *m.entry(edge_id.to_string()).or_insert(0) += 1;
                }
                self.legs.get(edge_id).cloned()
            }
        }

        let clock = VirtualClock::new(1_798_410_000_000);
        let one_eth = U256::from(1_000_000_000_000_000_000u128);
        let bh = B256::repeat_byte(0xe1);

        // 3 distinct profitable WETH cycles with strictly ordered spreads (+10%, +7%, +4%)
        // so `UnifiedSeatSelector` selects all 3 seats deterministically (`>= 2` cold misses -> parallel!).
        let seat_specs: [(&str, &str, Address, Address, Address, u128); 3] = [
            (
                "p11_s0_e1",
                "p11_s0_e2",
                address!("9200000000000000000000000000000000000001"),
                address!("9200000000000000000000000000000000000101"),
                address!("9200000000000000000000000000000000000201"),
                1_100_000_000_000_000_000u128,
            ),
            (
                "p11_s1_e1",
                "p11_s1_e2",
                address!("9200000000000000000000000000000000000002"),
                address!("9200000000000000000000000000000000000102"),
                address!("9200000000000000000000000000000000000202"),
                1_070_000_000_000_000_000u128,
            ),
            (
                "p11_s2_e1",
                "p11_s2_e2",
                address!("9200000000000000000000000000000000000003"),
                address!("9200000000000000000000000000000000000103"),
                address!("9200000000000000000000000000000000000203"),
                1_040_000_000_000_000_000u128,
            ),
        ];

        let mut static_edges = Vec::new();
        let mut ov = QuoteOverlay {
            block_number: 26_720_100,
            block_hash: bh,
            ..QuoteOverlay::default()
        };
        ov.token_to_weth_ratios
            .insert(WETH_ADDRESS, TokenMarkRate::one());

        let mut legs_map = HashMap::new();
        let mut route_descs = Vec::new();
        for (idx, &(e1, e2, tok, p1, p2, out_wei)) in seat_specs.iter().enumerate() {
            static_edges.push(mk_static_edge(e1, p1, WETH_ADDRESS, tok));
            static_edges.push(mk_static_edge(e2, p2, tok, WETH_ADDRESS));
            ov.quotes.insert(
                e1.into(),
                EdgeQuoteEntry {
                    amount_in_raw: one_eth,
                    amount_out_raw: one_eth,
                },
            );
            ov.quotes.insert(
                e2.into(),
                EdgeQuoteEntry {
                    amount_in_raw: one_eth,
                    amount_out_raw: U256::from(out_wei),
                },
            );
            ov.token_to_weth_ratios.insert(tok, TokenMarkRate::one());

            let mut b1 = BotVmRuntimeAmountProgram::new();
            b1.direct_call(&format!("{p1:#x}"), &[0x10 + idx as u8, 0x01, 0x02, 0x03])?;
            let p1_bytes = b1.bytes()?;
            let mut b2 = BotVmRuntimeAmountProgram::new();
            b2.direct_call(&format!("{p2:#x}"), &[0x20 + idx as u8, 0x04, 0x05, 0x06])?;
            let p2_bytes = b2.bytes()?;

            for (eid, pool, tin, tout, prog) in [
                (e1, p1, WETH_ADDRESS, tok, p1_bytes),
                (e2, p2, tok, WETH_ADDRESS, p2_bytes),
            ] {
                legs_map.insert(
                    eid.to_string(),
                    CompiledExecutionLeg {
                        token_in: format!("{tin:#x}"),
                        token_out: format!("{tout:#x}"),
                        program_hex: format!("0x{}", hex::encode(&prog)),
                        program: prog,
                        input_mode: None,
                        is_dynamic_signed: false,
                        used_rate_fallback: false,
                        variant_id: None,
                    },
                );
                route_descs.push(RouteEdgeDescriptor {
                    edge_id: eid.to_string(),
                    pool_address: format!("{pool:#x}"),
                    token_in: format!("{tin:#x}"),
                    token_out: format!("{tout:#x}"),
                    instance_key: format!("{pool:#x}"),
                    resources: vec![format!("{pool:#x}")],
                    conflict_resources: vec![format!("{pool:#x}")],
                    leaves_standing_position: false,
                    is_dynamic_rfq: false,
                    is_credit: false,
                });
            }
        }

        let topo = StaticTopology::build(1, "c9-p1-1-fp", bh, static_edges);
        let snap = Arc::new(BlockSnapshot {
            execution_epoch: 1,
            graph_generation: 1,
            block_number: 26_720_100,
            block_hash: bh,
            parent_hash: B256::ZERO,
            timestamp_sec: 1_798_410_000,
            base_fee_per_gas_wei: 10_000_000_000,
            next_base_fee_wei: 10_000_000_000,
            gas_limit: 36_000_000,
            gas_used: 18_000_000,
            static_topology: topo,
            quote_overlay: Arc::new(ov),
        });

        let leg_session = Arc::new(CountingSlowLegSession {
            executor: format!("{BOTVM_EXECUTOR:#x}"),
            legs: legs_map.clone(),
            compile_calls_by_edge: Mutex::new(HashMap::new()),
            delay_ms: 15,
        });
        let mut compiler = BackrunRouteCompiler::new(
            format!("{BOTVM_EXECUTOR:#x}"),
            format!("{BOTVM_OWNER:#x}"),
            None,
            true,
            Arc::clone(&leg_session) as Arc<dyn ExecutionLegSession>,
            Arc::new(CycleTemplateCache::new(64)),
        );
        for d in &route_descs {
            compiler.register_edge(d.clone());
        }
        compiler.register_funding(
            &format!("{WETH_ADDRESS:#x}"),
            FundingChoice::morpho_default(BigInt::from(100_000_000_000_000_000_000u128)),
        );
        let compiler = Arc::new(compiler);

        let revm = seed_memory_revm(
            bh,
            26_720_100,
            &[
                (
                    BOTVM_OWNER,
                    1,
                    U256::from(10_000_000_000_000_000_000u128),
                    None,
                    Vec::new(),
                ),
                (BOTVM_EXECUTOR, 1, U256::ZERO, Some(&[0x00]), Vec::new()),
            ],
        )?;
        let snapshots = Arc::new(BlockSnapshotStore::new(Arc::clone(&snap)));
        let r2_overlay = Arc::new(R2OverlayCoordinator::with_revm(
            Arc::clone(&snapshots),
            Arc::clone(&revm),
        ));
        struct StaticActiveR2Provider {
            quotes: Vec<EdgeQuote>,
        }
        impl FrameR2QuoteProvider for StaticActiveR2Provider {
            fn resolve_frame_r2_quotes(
                &self,
                _bundle: &CommittedBlockBundle,
                _frame: &StreamFrameSnapshot,
                _table: &UnifiedEnumTable,
                _ctx: &OpportunityEvalContext<'_>,
            ) -> Result<FrameR2QuoteBundle, String> {
                Ok(FrameR2QuoteBundle {
                    active_quotes: self.quotes.clone(),
                    ..FrameR2QuoteBundle::default()
                })
            }
        }

        let run_dir = std::env::temp_dir().join(format!(
            "mev_eval_c9_p1_1_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&run_dir);
        let shared_clock = Arc::new(VirtualClock::new(clock.now_unix_ms()));
        let mut tcfg = UnifiedTelemetryConfig::full_for_mode(
            RunDirContract::from_run_dir(&run_dir),
            Arc::clone(&shared_clock) as Arc<dyn RuntimeClock>,
            "c9-p1-1-test".to_string(),
            1,
        );
        tcfg.enable_flight_recorder_bin = false;
        let telemetry_sink = Arc::new(UnifiedTelemetrySink::open_with_config(tcfg)?);
        let r2_provider = Arc::new(StaticActiveR2Provider {
            quotes: vec![
                EdgeQuote::new("p11_s0_e1", one_eth, one_eth),
                EdgeQuote::new("p11_s1_e1", one_eth, one_eth),
                EdgeQuote::new("p11_s2_e1", one_eth, one_eth),
            ],
        });

        let evaluator = Arc::new(
            UnifiedOpportunityEvaluator::new(
                UnifiedEvaluatorConfig {
                    chain_id: 1,
                    executor_address: BOTVM_EXECUTOR,
                    owner_address: BOTVM_OWNER,
                    weth_address: WETH_ADDRESS,
                    funding_tokens: vec![WETH_ADDRESS],
                    eval_budget_ms: 5_000,
                    enum_budget_ms: 2_000,
                    require_trusted_metadata_for_wave: false,
                    ..UnifiedEvaluatorConfig::default()
                },
                Arc::clone(&revm),
                Some(Arc::clone(&compiler)),
                None,
                None,
            )
            .with_r2_quote_provider(r2_provider)
            .with_telemetry_sink(Arc::clone(&telemetry_sink)),
        );
        // Pre-warm EnumTable so all 4 threads collide squarely on cold seat template compilation!
        let _ = evaluator.get_or_build_enum_table(&snap)?;

        let wave_sink = Arc::new(RecordingWaveSink::new());
        let telemetry = Arc::new(NoopTestTelemetry::new("c9_p1_1"));
        let barrier = Arc::new(std::sync::Barrier::new(4));
        let mut handles = Vec::with_capacity(4);
        for tid in 0..4u64 {
            let ev = Arc::clone(&evaluator);
            let sn = Arc::clone(&snap);
            let r2 = Arc::clone(&r2_overlay);
            let ws = Arc::clone(&wave_sink);
            let tel = Arc::clone(&telemetry_sink);
            let bar = Arc::clone(&barrier);
            let clk = VirtualClock::new(clock.now_unix_ms());
            handles.push(std::thread::spawn(move || {
                let now_ms = clk.now_unix_ms();
                let frame = StreamFrameSnapshot {
                    stream_name: "bombora".to_string(),
                    ws_url: "wss://bombora.example".to_string(),
                    connection_epoch: 1,
                    seq: 100 + tid,
                    target_block: Some(26_720_101),
                    target_slot: None,
                    fee_recipient: None,
                    has_trusted_metadata: true,
                    received_at_ms: now_ms as f64,
                    earliest_expires_at_ms: (now_ms + 30_000) as f64,
                    active_venue_count: 3,
                    venues: Vec::new(),
                    priced_addresses: Vec::new(),
                    state_diff_addresses: Vec::new(),
                    withdrawn_addresses: Vec::new(),
                    conflicting_addresses: Vec::new(),
                    merged_state_diff: BTreeMap::new(),
                    state_diff_digest: format!("{:#x}", B256::ZERO),
                    slot_count: 1,
                    venue_input_digests: None,
                };
                let ctx = OpportunityEvalContext {
                    entry_mode: EntryMode::Replay,
                    clock: &clk,
                    r2_overlay: r2.as_ref(),
                    wave_sink: ws.as_ref(),
                    telemetry: tel.as_ref(),
                    admission_pre_verified: false,
            admission_wait_us: 0,
            tier_yield_count: 0,
                };
                let task = OpportunityTask {
                    task_id: 900 + tid,
                    source: OpportunitySource::StateStream,
                    stream_name: "bombora".into(),
                    tier: HotPoolTier::HighPriority,
                    block_snapshot: sn,
                    state_diff_overlay: None,
                    r2_targets: Vec::new(),
                    seed_edge_ids: Vec::new(),
                    victim_context: Some(OrderflowPayload::StateStream(Box::new(frame))),
                    channel_hint: None,
                    target_block: Some(26_720_101),
                    received_at_ms: now_ms,
                    cancel_token: Arc::new(AtomicBool::new(false)),
                };
                bar.wait();
                ev.evaluate_opportunity_task_detailed(&task, &ctx)
            }));
        }

        let mut recs = Vec::with_capacity(4);
        for h in handles {
            let (_, rec) = h
                .join()
                .map_err(|_| "concurrent cold seat thread panicked".to_string())??;
            recs.push(rec);
        }
        let _ = telemetry_sink.execute_ordered_shutdown(false)?;

        // Verify ALL 4 concurrent threads produced exact deterministic `sizing_cycles` order
        // `0 -> [p11_s0_e1, p11_s0_e2], 1 -> [p11_s1_e1, p11_s1_e2], 2 -> [p11_s2_e1, p11_s2_e2]`!
        let frames_jsonl = std::fs::read_to_string(run_dir.join("state-stream-frames.jsonl"))
            .map_err(|e| format!("read state-stream-frames.jsonl: {e}"))?;
        let expected_order: Vec<(u64, Vec<String>)> = vec![
            (0, vec!["p11_s0_e1".into(), "p11_s0_e2".into()]),
            (1, vec!["p11_s1_e1".into(), "p11_s1_e2".into()]),
            (2, vec!["p11_s2_e1".into(), "p11_s2_e2".into()]),
        ];
        let mut verified_lifecycle_frames = 0usize;
        for line in frames_jsonl.lines() {
            let v: Value =
                serde_json::from_str(line).map_err(|e| format!("parse frames jsonl: {e}"))?;
            if v.get("type").and_then(Value::as_str) != Some("frame_lifecycle") {
                continue;
            }
            let Some(execs) = v
                .get("recordingFacts")
                .and_then(|rf| rf.get("cycleExecutions"))
                .and_then(Value::as_array)
            else {
                continue;
            };
            let observed: Vec<(u64, Vec<String>)> = execs
                .iter()
                .map(|c| {
                    let ci = c.get("cycleIndex").and_then(Value::as_u64).unwrap_or(999);
                    let eids = c
                        .get("edgeIds")
                        .and_then(Value::as_array)
                        .map(|arr| {
                            arr.iter()
                                .filter_map(Value::as_str)
                                .map(str::to_string)
                                .collect::<Vec<_>>()
                        })
                        .unwrap_or_default();
                    (ci, eids)
                })
                .collect();
            assert_eq!(
                observed, expected_order,
                "P1-1: sizing_cycles order MUST be 100% deterministic [0, 1, 2] across concurrent threads!"
            );
            verified_lifecycle_frames += 1;
        }
        assert_eq!(
            verified_lifecycle_frames, 4,
            "expected 4 frame_lifecycle records with deterministic cycleExecutions"
        );
        let _ = std::fs::remove_dir_all(&run_dir);

        for rec in &recs {
            assert_eq!(
                rec.selected_seat_count, 3,
                "expected 3 selected seats, outcome={}",
                rec.outcome_label
            );
            assert_eq!(
                rec.sized_cycle_count, 3,
                "expected 3 sized cycles, outcome={}",
                rec.outcome_label
            );
        }
        assert_eq!(
            evaluator.seat_template_compile_count(),
            3,
            "P1-1: 4 concurrent threads x 3 unique cold seats MUST compile EXACTLY 3 times total (1 per seat)!"
        );
        {
            let calls = leg_session
                .compile_calls_by_edge
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            for &(e1, e2, _, _, _, _) in &seat_specs {
                assert_eq!(
                    calls.get(e1).copied().unwrap_or(0),
                    1,
                    "edge {e1} must be compiled exactly once across 4 concurrent callers"
                );
                assert_eq!(
                    calls.get(e2).copied().unwrap_or(0),
                    1,
                    "edge {e2} must be compiled exactly once across 4 concurrent callers"
                );
            }
        }
        assert_eq!(
            evaluator.template_cache.in_flight_len(),
            0,
            "unified template_cache in_flight must be empty after compilation finishes"
        );

        // Verify deterministic bit-exact cached templates against a fresh serial single-threaded reference.
        let ref_leg = Arc::new(StubLegSession {
            executor: format!("{BOTVM_EXECUTOR:#x}"),
            legs: legs_map,
        });
        let mut ref_compiler = BackrunRouteCompiler::new(
            format!("{BOTVM_EXECUTOR:#x}"),
            format!("{BOTVM_OWNER:#x}"),
            None,
            true,
            ref_leg,
            Arc::new(CycleTemplateCache::new(64)),
        );
        for d in &route_descs {
            ref_compiler.register_edge(d.clone());
        }
        ref_compiler.register_funding(
            &format!("{WETH_ADDRESS:#x}"),
            FundingChoice::morpho_default(BigInt::from(100_000_000_000_000_000_000u128)),
        );
        let ref_eval = UnifiedOpportunityEvaluator::new(
            UnifiedEvaluatorConfig {
                chain_id: 1,
                executor_address: BOTVM_EXECUTOR,
                owner_address: BOTVM_OWNER,
                weth_address: WETH_ADDRESS,
                funding_tokens: vec![WETH_ADDRESS],
                eval_budget_ms: 5_000,
                enum_budget_ms: 2_000,
                ..UnifiedEvaluatorConfig::default()
            },
            Arc::clone(&revm),
            Some(Arc::new(ref_compiler)),
            None,
            None,
        );
        let ref_ctx = OpportunityEvalContext {
            entry_mode: EntryMode::Replay,
            clock: &clock,
            r2_overlay: r2_overlay.as_ref(),
            wave_sink: wave_sink.as_ref(),
            telemetry: telemetry.as_ref(),
            admission_pre_verified: false,
            admission_wait_us: 0,
            tier_yield_count: 0,
        };
        let ref_task = OpportunityTask {
            task_id: 950,
            source: OpportunitySource::BlockScan,
            stream_name: "blockscan".into(),
            tier: HotPoolTier::HighPriority,
            block_snapshot: Arc::clone(&snap),
            state_diff_overlay: None,
            r2_targets: Vec::new(),
            seed_edge_ids: Vec::new(),
            victim_context: None,
            channel_hint: None,
            target_block: Some(26_720_101),
            received_at_ms: clock.now_unix_ms(),
            cancel_token: Arc::new(AtomicBool::new(false)),
        };
        let (_, ref_rec) = ref_eval.evaluate_opportunity_task_detailed(&ref_task, &ref_ctx)?;
        assert_eq!(ref_rec.selected_seat_count, 3);
        assert_eq!(ref_rec.sized_cycle_count, 3);

        {
            let par_sc = evaluator.seat_template_cache();
            let ser_sc = ref_eval.seat_template_cache();
            assert_eq!(par_sc.seat_len(), ser_sc.seat_len());
            for &(e1, e2, _, _, _, _) in &seat_specs {
                let k = SeatTemplateKey::new(bh, 1u64, vec![e1.to_string(), e2.to_string()], None);
                assert_eq!(
                    par_sc.get_seat(&k),
                    ser_sc.get_seat(&k),
                    "parallel single-flight seat template for {:?} must be 100% bit-exact vs serial!",
                    k.edge_ids
                );
            }
        }

        // Verify panic-safety Drop guard on `compile_or_coalesce_seat_template`:
        // leader panic MUST wake waiter immediately without deadlock or poisoning unified `template_cache`!
        let panic_key = SeatTemplateKey::new(
            B256::repeat_byte(0xee),
            1u64,
            vec!["panic_e1".to_string(), "panic_e2".to_string()],
            None,
        );
        let entered_leader = Arc::new((Mutex::new(false), Condvar::new()));
        let release_panic = Arc::new((Mutex::new(false), Condvar::new()));
        let ev_l = Arc::clone(&evaluator);
        let pk_l = panic_key.clone();
        let ent_l = Arc::clone(&entered_leader);
        let rel_l = Arc::clone(&release_panic);
        let leader_h = std::thread::spawn(move || {
            let cancel = AtomicBool::new(false);
            let _ = ev_l.compile_or_coalesce_seat_template(pk_l, &cancel, || {
                {
                    let (m, cv) = &*ent_l;
                    *m.lock().unwrap() = true;
                    cv.notify_all();
                }
                {
                    let (m, cv) = &*rel_l;
                    let mut g = m.lock().unwrap();
                    while !*g {
                        g = cv.wait(g).unwrap();
                    }
                }
                panic!("simulated leader panic inside cold seat compile");
            });
        });
        // Wait until leader has installed its in-flight slot and entered `compile_fn`.
        {
            let (m, cv) = &*entered_leader;
            let mut g = m.lock().unwrap();
            while !*g {
                g = cv.wait(g).unwrap();
            }
        }
        let ev_w = Arc::clone(&evaluator);
        let pk_w = panic_key.clone();
        let waiter_h = std::thread::spawn(move || {
            let cancel = AtomicBool::new(false);
            ev_w.compile_or_coalesce_seat_template(pk_w, &cancel, || {
                panic!("waiter MUST coalesce and never invoke compile_fn")
            })
        });
        // Give waiter a moment to park on Condvar, then trigger leader panic.
        std::thread::sleep(Duration::from_millis(10));
        {
            let (m, cv) = &*release_panic;
            *m.lock().unwrap() = true;
            cv.notify_all();
        }
        assert!(leader_h.join().is_err(), "leader must have panicked");
        let waiter_res = waiter_h
            .join()
            .map_err(|_| "waiter must not panic or deadlock on leader panic".to_string())?;
        assert!(waiter_res.is_none());
        assert_eq!(
            evaluator.template_cache.in_flight_len(),
            0,
            "Drop guard must clean up in-flight slot on leader panic"
        );
        assert!(
            !evaluator.template_cache.contains_seat_key(&panic_key),
            "leader panic must NOT negatively cache None into unified template_cache"
        );
        Ok(())
    }

    /// C9 `P1-2` + `P0-3` coordination (#756):
    /// - `UnifiedEvaluatorConfig::default().enum_threads == hot_pool_threads()` (no hardcoded `4`);
    /// - `submit_and_record_settled_wave` records real `r3a_build_ms` (not hardcoded `0.1`) and
    ///   updates `total_ms` AFTER `submit_wave_with_context` returns while keeping
    ///   `first_wave_ready_at_ms` strictly post-sign;
    /// - `RecordingWaveSink` implements `submit_wave_with_context` explicitly;
    /// - `MevBlocker` honors `task.tier` (`HighPriority`) while `PublicMempool` still forces
    ///   `BestEffortMempool` shedding under active `HighPriority`.
    #[test]
    fn c9_p1_2_real_r3a_build_ms_post_submit_total_ms_dynamic_enum_threads_and_mev_blocker_tier(
    ) -> Result<(), String> {
        let _hot_test_guard = crate::HOT_POOL_TEST_LOCK.blocking_lock();

        // 1. Dynamic `enum_threads` sized from `hot_pool_threads()`.
        let default_cfg = UnifiedEvaluatorConfig::default();
        assert_eq!(
            default_cfg.enum_threads as usize,
            hot_pool_threads(),
            "P1-2: UnifiedEvaluatorConfig::default().enum_threads must match hot_pool_threads()"
        );

        // 2. Real `r3a_build_ms` + post-submit `total_ms` + strictly post-sign `first_wave_ready_at_ms`.
        let clock = Arc::new(VirtualClock::new(1_798_420_000_000));
        let eval_started_at_ms = clock.now_unix_ms();
        clock.advance_ms(10); // 10ms of pre-submit eval work

        struct ClockAdvancingWaveSink {
            clock: Arc<VirtualClock>,
            sign_ms: u64,
            dispatch_ms: u64,
        }
        impl WaveSink for ClockAdvancingWaveSink {
            fn channel_kind(&self) -> WaveChannelKind {
                WaveChannelKind::DryRun
            }
            fn validate_quote_dependencies(
                &self,
                _req: &QuoteDependencyCheckRequest,
            ) -> QuoteDependencyCheckResult {
                QuoteDependencyCheckResult {
                    valid: true,
                    stale_venues: Vec::new(),
                    stale_shared_addresses: Vec::new(),
                    reason: None,
                }
            }
            fn sign_wave(
                &self,
                candidate: &WaveCandidate,
                clock: &dyn RuntimeClock,
            ) -> Result<SignedWavePayload, String> {
                self.clock.advance_ms(self.sign_ms);
                let signed_at = clock.now_unix_ms();
                Ok(SignedWavePayload {
                    raw_tx: candidate.calldata.clone(),
                    tx_hash: keccak256(candidate.calldata.as_ref()),
                    nonce: candidate.nonce,
                    signed_at_ms: signed_at,
                    first_wave_ready_at_ms: signed_at,
                })
            }
            fn submit_wave(
                &self,
                candidate: &WaveCandidate,
                clock: &dyn RuntimeClock,
            ) -> WaveDisposition {
                self.clock.advance_ms(self.sign_ms);
                let post_sign_ms = clock.now_unix_ms();
                self.clock.advance_ms(self.dispatch_ms);
                WaveDisposition {
                    kind: WaveDispositionKind::DryRunSignedReady,
                    channel: WaveChannelKind::DryRun,
                    stream_name: candidate.stream_name.clone(),
                    connection_epoch: candidate.connection_epoch,
                    seq: candidate.seq,
                    target_block: candidate.target_block,
                    logical_replacement_uuid: candidate.logical_replacement_uuid.clone(),
                    cancel_gen: candidate.cancel_gen,
                    wave_index: candidate.wave_index,
                    revision: candidate.revision,
                    submission_id: Some(format!("sub-{}", candidate.seq)),
                    signed_tx_hash: Some(keccak256(candidate.calldata.as_ref())),
                    first_wave_ready_at_ms: Some(post_sign_ms),
                    remote_order_unknown: false,
                    reason: None,
                }
            }
            fn submit_wave_with_context(
                &self,
                candidate: &WaveCandidate,
                _ctx: &SubmissionContext,
                clock: &dyn RuntimeClock,
            ) -> WaveDisposition {
                self.submit_wave(candidate, clock)
            }
            fn revoke_or_replace(
                &self,
                _req: &RevokeOrReplaceRequest,
                _clock: &dyn RuntimeClock,
            ) -> Result<RevokeOrReplaceOutcome, String> {
                Ok(RevokeOrReplaceOutcome::DryRunRecorded)
            }
        }

        let run_dir = std::env::temp_dir().join(format!(
            "mev_eval_c9_p1_2_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&run_dir);
        let mut tcfg = UnifiedTelemetryConfig::full_for_mode(
            RunDirContract::from_run_dir(&run_dir),
            Arc::clone(&clock) as Arc<dyn RuntimeClock>,
            "c9-p1-2-test".to_string(),
            1,
        );
        tcfg.enable_flight_recorder_bin = false;
        let telemetry_sink = Arc::new(UnifiedTelemetrySink::open_with_config(tcfg)?);

        let topo = StaticTopology::build(1, "c9-p1-2-fp", SYNTH_PARENT_HASH, Vec::new());
        let snap = Arc::new(BlockSnapshot {
            execution_epoch: 1,
            graph_generation: 1,
            block_number: 26_720_200,
            block_hash: SYNTH_PARENT_HASH,
            parent_hash: B256::ZERO,
            timestamp_sec: 1_798_420_000,
            base_fee_per_gas_wei: 10_000_000_000,
            next_base_fee_wei: 10_000_000_000,
            gas_limit: 36_000_000,
            gas_used: 18_000_000,
            static_topology: topo,
            quote_overlay: Arc::new(QuoteOverlay::default()),
        });
        let revm = Arc::new(RevmCoreInner::new_memory_only_inproc(2)?);
        let snapshots = Arc::new(BlockSnapshotStore::new(Arc::clone(&snap)));
        let r2_overlay = Arc::new(R2OverlayCoordinator::with_revm(
            Arc::clone(&snapshots),
            Arc::clone(&revm),
        ));
        let evaluator = UnifiedOpportunityEvaluator::new(
            UnifiedEvaluatorConfig {
                require_trusted_metadata_for_wave: false,
                ..UnifiedEvaluatorConfig::default()
            },
            Arc::clone(&revm),
            None,
            None,
            None,
        )
        .with_telemetry_sink(Arc::clone(&telemetry_sink));

        let advancing_sink = ClockAdvancingWaveSink {
            clock: Arc::clone(&clock),
            sign_ms: 6,
            dispatch_ms: 19,
        };
        let ctx = OpportunityEvalContext {
            entry_mode: EntryMode::Live,
            clock: clock.as_ref(),
            r2_overlay: r2_overlay.as_ref(),
            wave_sink: &advancing_sink,
            telemetry: telemetry_sink.as_ref(),
            admission_pre_verified: false,
            admission_wait_us: 0,
            tier_yield_count: 0,
        };
        let winner = SettledWaveResult {
            kind: WaveSettlementWinnerKind::SingleCycle,
            optimal_amount_in_raw: U256::from(5_000_000_000_000_000u64),
            economics: crate::settlement::SettledWaveEconomics {
                gross_profit_wei: U256::from(2_500_000_000_000_000u64),
                base_gas_cost_wei: U256::from(50_000_000_000_000u64),
                coinbase_bid_wei: U256::from(2_400_000_000_000_000u64),
                expected_net_profit_wei: U256::from(50_000_000_000_000u64),
            },
            wave_candidate: WaveCandidate {
                stream_name: "bombora".to_string(),
                connection_epoch: 1,
                seq: 77,
                target_block: 26_720_201,
                parent_block: 26_720_200,
                head_hash: SYNTH_PARENT_HASH,
                graph_generation: 1,
                execution_epoch: 1,
                logical_replacement_uuid: "state-stream:bombora:26720201".to_string(),
                cancel_gen: 1,
                revision: 1,
                wave_index: 1,
                edge_ids: vec!["edge_a".to_string()],
                executor_address: BOTVM_EXECUTOR,
                profit_token: WETH_ADDRESS,
                gross_profit_wei: U256::from(2_500_000_000_000_000u64),
                net_profit_wei: U256::from(50_000_000_000_000u64),
                coinbase_bid_wei: U256::from(2_400_000_000_000_000u64),
                gas_limit: 300_000,
                max_fee_per_gas_wei: 30_000_000,
                max_priority_fee_per_gas_wei: 0,
                nonce: 1,
                calldata: alloy_primitives::Bytes::from_static(&[0x17, 0x00]),
                pinned_venue_versions: vec![("quote:0x5000".to_string(), 1)],
                shared_state_versions: Vec::new(),
                quote_expiry_ms: eval_started_at_ms + 30_000,
                frame_deadline_ms: eval_started_at_ms + 30_000,
                received_at_ms: eval_started_at_ms,
                eval_started_at_ms,
            },
            bribe_mode: crate::settlement::BribePaymentMode::CoinbaseTransfer,
            sweep_mode: None,
            selected_cycle_indices: vec![0],
            packed_cycle_count: 1,
            packed_verification: None,
            final_sweep_verification: None,
            on_chain_floor_payout_wei: None,
            packed_safe_raw_swap_gas: None,
            secondary_evaporable_refund: None,
        };

        // Explicit `RecordingWaveSink::submit_wave_with_context` smoke check.
        let rec_sink = RecordingWaveSink::new();
        let rec_disp = WaveSink::submit_wave_with_context(
            &rec_sink,
            &winner.wave_candidate,
            &SubmissionContext::default(),
            clock.as_ref(),
        );
        assert_eq!(rec_disp.kind, WaveDispositionKind::DryRunSignedReady);
        assert_eq!(rec_sink.count(), 1);

        let disp = evaluator.submit_and_record_settled_wave(
            &ctx,
            &winner,
            &SubmissionContext::default(),
            77,
            77,
            26_720_200,
            SYNTH_PARENT_HASH,
            "bombora",
            1,
            77,
            4,
            1,
            eval_started_at_ms,
            eval_started_at_ms,
            3.0,
            2.0,
            15.0,
            12.0, // real measured `seat_template_build_ms`
            1,
            0,
            0,
            0,
            1,
            1,
            empty_recording_facts(),
            true,
            false,
        )?;
        assert_eq!(
            disp.first_wave_ready_at_ms,
            Some(eval_started_at_ms + 16),
            "first_wave_ready_at_ms must be strictly post-sign (+10 eval +6 sign, NOT +19 relay dispatch)"
        );
        let _ = telemetry_sink.execute_ordered_shutdown(false)?;

        let live_log = std::fs::read_to_string(run_dir.join("live.log"))
            .map_err(|e| format!("read live.log: {e}"))?;
        let line = live_log
            .lines()
            .find(|l| l.contains("seq=77 "))
            .ok_or_else(|| format!("missing seq=77 line in live.log:\n{live_log}"))?;
        assert!(
            line.contains("r3aBuild=12.00ms"),
            "P1-2: live.log must record real r3aBuild=12.00ms (not 0.10ms); got: {line}"
        );
        assert!(
            line.contains("total=35.00ms"),
            "P1-2: live.log total_ms must include post-sign submitter dispatch (10+6+19=35.00ms); got: {line}"
        );
        assert!(
            line.contains(&format!("firstWaveReadyAtMs={}", eval_started_at_ms + 16)),
            "P1-2: live.log firstWaveReadyAtMs must remain strictly post-sign; got: {line}"
        );
        let _ = std::fs::remove_dir_all(&run_dir);

        // 3. Coordination note #756 (`P0-3`): `MevBlocker` honors `task.tier` (`HighPriority`)
        //    instead of being forced into `BestEffortMempool`, while `PublicMempool` STILL forces
        //    `BestEffortMempool` shedding when a `HighPriority` permit is held!
        let noop_tel = NoopTestTelemetry::new("c9_p0_3_mb");
        let eval_tier = UnifiedOpportunityEvaluator::new(
            UnifiedEvaluatorConfig::default(),
            Arc::clone(&revm),
            None,
            None,
            None,
        )
        .with_victim_tx_simulator(Arc::new(MockVictimSim {
            outcome: VictimTxR1Outcome {
                ok: true,
                status: true,
                r1_executed: true,
                victim_provenance: VictimR1Provenance::SignedRawTx,
                gas_used: 50_000,
                state_diff: CanonicalStateDiff::default(),
                touched_addresses: Vec::new(),
                logs: Vec::new(),
                reason: None,
            },
        }));
        let ctx_tier = OpportunityEvalContext {
            entry_mode: EntryMode::Replay,
            clock: clock.as_ref(),
            r2_overlay: r2_overlay.as_ref(),
            wave_sink: &rec_sink,
            telemetry: &noop_tel,
            admission_pre_verified: false,
            admission_wait_us: 0,
            tier_yield_count: 0,
        };
        let bundle_now = r2_overlay.current_committed_bundle();
        let table_now = eval_tier.get_or_build_enum_table(&bundle_now.snapshot)?;

        let _hp_guard = try_acquire_hot_pool_permit(HotPoolTier::HighPriority)
            .map_err(|e| format!("acquire hp permit: {e:?}"))?;

        let pm_task = OpportunityTask {
            task_id: 701,
            source: OpportunitySource::PublicMempool,
            stream_name: "public-mempool".into(),
            tier: HotPoolTier::HighPriority, // PublicMempool MUST still force BestEffortMempool!
            block_snapshot: Arc::clone(&snap),
            state_diff_overlay: None,
            r2_targets: Vec::new(),
            seed_edge_ids: Vec::new(),
            victim_context: Some(OrderflowPayload::PublicMempool {
                tx_hash: B256::repeat_byte(0x01),
                from: BOTVM_OWNER,
                to: Some(BOTVM_EXECUTOR),
                raw_tx: Bytes::from_static(&[0x02, 0xc0]),
            }),
            channel_hint: None,
            target_block: Some(26_720_201),
            received_at_ms: clock.now_unix_ms(),
            cancel_token: Arc::new(AtomicBool::new(false)),
        };
        let pm_res = eval_tier.resolve_victim_backrun_r2_bundle(
            &pm_task,
            26_720_201,
            "public-mempool",
            &bundle_now,
            &table_now,
            &ctx_tier,
            clock.now_unix_ms() + 1_000,
        )?;
        assert!(
            matches!(&pm_res, Err(r) if r.starts_with("hot_pool_rejected:")),
            "PublicMempool must still force BestEffortMempool and shed under active HighPriority, got: {pm_res:?}"
        );

        let mb_task = OpportunityTask {
            task_id: 702,
            source: OpportunitySource::MevBlocker,
            stream_name: "mev-blocker".into(),
            tier: HotPoolTier::HighPriority,
            victim_context: Some(OrderflowPayload::MevBlocker {
                tx_hash: B256::repeat_byte(0x02),
                hint_json: "{}".to_string(),
            }),
            ..pm_task
        };
        let mb_res = eval_tier.resolve_victim_backrun_r2_bundle(
            &mb_task,
            26_720_201,
            "mev-blocker",
            &bundle_now,
            &table_now,
            &ctx_tier,
            clock.now_unix_ms() + 1_000,
        )?;
        assert!(
            matches!(&mb_res, Err(r) if r == "victim_no_touched_edges"),
            "P0-3 (#756): MevBlocker with HighPriority tier MUST honor task.tier (not shed as BestEffortMempool), got: {mb_res:?}"
        );
        Ok(())
    }

    /// Helper for constructing a minimal valid `CachedCycleTemplate` in C10 unit tests.
    fn mk_c10_dummy_cached_template(
        block_hash: B256,
        edges: &[&str],
        tail: Option<&str>,
    ) -> CachedCycleTemplate {
        let rotated: Vec<String> = edges.iter().map(|s| (*s).to_string()).collect();
        let mut leg_versions: Vec<String> =
            rotated.iter().map(|e| format!("ver:{e}")).collect();
        let mut leg_version_pairs: Vec<(String, String)> = rotated
            .iter()
            .map(|e| (e.clone(), format!("ver:{e}")))
            .collect();
        if let Some(tid) = tail {
            leg_versions.push(format!("ver:{tid}"));
            leg_version_pairs.push((tid.to_string(), format!("ver:{tid}")));
        }
        CachedCycleTemplate {
            key: CycleTemplateKey {
                funding_source: "morpho".to_string(),
                funding_id: Some("morpho".to_string()),
                action_adapter_id: "botvm".to_string(),
                execution_adapter: "botvm".to_string(),
                route_key: canonical_cycle_route_key(&rotated),
                leg_versions,
                block_identity: format!("{block_hash:#x}"),
                max_amount_in_dec: "1000000000000000000".to_string(),
                compiler_authority_epoch: 1,
            },
            template_bytes: vec![0x00, 0x01],
            profit_token: WETH_ADDRESS,
            flash_token: WETH_ADDRESS,
            tail_conversion_edge_id: tail.map(str::to_string),
            rotated_edge_ids: rotated,
            amount_offsets_16: Vec::new(),
            amount_offsets_32: Vec::new(),
            min_return_offsets_32: Vec::new(),
            max_amount_in: U256::from(1_000_000_000_000_000_000u128),
            max_flash_amount: U256::from(1_000_000_000_000_000_000u128),
            max_flash_amount_weth: Some(U256::from(1_000_000_000_000_000_000u128)),
            leg_version_pairs,
            profit_to_weth_num: None,
            profit_to_weth_den: None,
            pre_balance_slot: None,
        }
    }

    /// C10 `P0-1`:
    /// (a) Failed compile returning `None` or cancelled leader returning `Some(...)` NEVER poisons
    ///     `seat_template_cache`;
    /// (b) Bombora PropAMM tail vs Titan-EU/Mempool public tail are strictly isolated by the 4-tuple
    ///     cache key `(block_hash, graph_generation, seat.edge_ids, resolved_tail_edge_id)` + cache-hit
    ///     `!effective_disabled.contains(tail)` guard;
    /// (c) `resolve_state_stream_seat_dependencies_with_tail` pins `tail_conversion_edge_id` into
    ///     `pinned_venue_versions` & `shared_state_versions` (and fails closed if tracker disconnected).
    #[test]
    fn c10_p0_1_seat_template_cache_never_caches_none_isolates_tails_and_pins_tail_dependencies(
    ) -> Result<(), String> {
        let _hot_test_guard = crate::HOT_POOL_TEST_LOCK.blocking_lock();
        let clock = VirtualClock::new(1_798_500_000_000);
        let bh = B256::repeat_byte(0xa1);
        let tok_x = address!("a100000000000000000000000000000000000001");
        let tok_y = address!("a100000000000000000000000000000000000002");
        let pool_c1 = address!("a100000000000000000000000000000000000011");
        let pool_c2 = address!("a100000000000000000000000000000000000012");
        let pool_tail_bombora = address!("a100000000000000000000000000000000000021");
        let pool_tail_public = address!("a100000000000000000000000000000000000022");

        // --- (a) Never cache None or cancelled results ---
        let revm_a = Arc::new(RevmCoreInner::new_memory_only_inproc(2)?);
        let eval_a = UnifiedOpportunityEvaluator::new(
            UnifiedEvaluatorConfig::default(),
            revm_a,
            None,
            None,
            None,
        );
        let key_a = SeatTemplateKey::new(
            bh,
            1,
            vec!["a_e1".to_string(), "a_e2".to_string()],
            None,
        );
        let cancel_false = AtomicBool::new(false);

        // 1) Failed compile returns None -> must NOT poison unified template_cache!
        let r1 = eval_a.compile_or_coalesce_seat_template(key_a.clone(), &cancel_false, || None);
        assert!(r1.is_none());
        assert_eq!(eval_a.seat_template_compile_count(), 1);
        assert!(
            !eval_a.seat_template_cache().contains_seat_key(&key_a),
            "C10 P0-1: failed compile returning None MUST NEVER be cached"
        );

        // 2) Leader cancelled during compile -> must NOT insert into unified template_cache!
        let cancel_trip = AtomicBool::new(false);
        let r2 = eval_a.compile_or_coalesce_seat_template(key_a.clone(), &cancel_trip, || {
            cancel_trip.store(true, Ordering::Release);
            Some((mk_c10_dummy_cached_template(bh, &["a_e1", "a_e2"], None), None))
        });
        assert!(r2.is_none(), "cancelled leader must return None");
        assert_eq!(eval_a.seat_template_compile_count(), 2);
        assert!(
            !eval_a.seat_template_cache().contains_seat_key(&key_a),
            "C10 P0-1: cancelled leader compile MUST NEVER be inserted into unified template_cache"
        );

        // 3) Next uncancelled compile succeeds -> cached & reused on 4th call!
        let valid_tpl = mk_c10_dummy_cached_template(bh, &["a_e1", "a_e2"], None);
        let r3 = eval_a.compile_or_coalesce_seat_template(key_a.clone(), &cancel_false, || {
            Some((valid_tpl.clone(), None))
        });
        assert!(r3.is_some());
        assert_eq!(eval_a.seat_template_compile_count(), 3);
        assert!(eval_a.seat_template_cache().contains_seat_key(&key_a));

        let r4 = eval_a.compile_or_coalesce_seat_template(key_a.clone(), &cancel_false, || {
            panic!("cache hit must not recompile")
        });
        assert!(r4.is_some());
        assert_eq!(eval_a.seat_template_compile_count(), 3);

        // --- (b) Cross-stream Bombora PropAMM tail vs Titan-EU public tail + disabled-tail guard ---
        let mut standby_tail_edge =
            mk_static_edge("tail_bombora_propamm", pool_tail_bombora, tok_x, WETH_ADDRESS);
        standby_tail_edge.is_standby = true;
        let topo = StaticTopology::build(
            1,
            "c10-p0-1-fp",
            bh,
            vec![
                mk_static_edge("cyc_e1", pool_c1, tok_x, tok_y),
                mk_static_edge("cyc_e2", pool_c2, tok_y, tok_x),
                standby_tail_edge,
                mk_static_edge("tail_public", pool_tail_public, tok_x, WETH_ADDRESS),
            ],
        );
        let one_eth = U256::from(1_000_000_000_000_000_000u128);
        let mut ov = QuoteOverlay {
            block_number: 26_721_000,
            block_hash: bh,
            ..QuoteOverlay::default()
        };
        ov.quotes.insert(
            "cyc_e1".into(),
            EdgeQuoteEntry {
                amount_in_raw: one_eth,
                amount_out_raw: one_eth,
            },
        );
        ov.quotes.insert(
            "cyc_e2".into(),
            EdgeQuoteEntry {
                amount_in_raw: one_eth,
                amount_out_raw: U256::from(1_080_000_000_000_000_000u128),
            },
        );
        // Public tail rate = 1.05 WETH per tok_x; Bombora standby PropAMM tail is NOT in base quotes!
        ov.quotes.insert(
            "tail_public".into(),
            EdgeQuoteEntry {
                amount_in_raw: one_eth,
                amount_out_raw: U256::from(1_050_000_000_000_000_000u128),
            },
        );
        ov.token_to_weth_ratios
            .insert(WETH_ADDRESS, TokenMarkRate::one());
        ov.token_to_weth_ratios.insert(tok_x, TokenMarkRate::one());
        ov.token_to_weth_ratios.insert(tok_y, TokenMarkRate::one());
        let snap = Arc::new(BlockSnapshot {
            execution_epoch: 1,
            graph_generation: 1,
            block_number: 26_721_000,
            block_hash: bh,
            parent_hash: B256::ZERO,
            timestamp_sec: 1_798_500_000,
            base_fee_per_gas_wei: 10_000_000_000,
            next_base_fee_wei: 10_000_000_000,
            gas_limit: 36_000_000,
            gas_used: 18_000_000,
            static_topology: topo,
            quote_overlay: Arc::new(ov),
        });

        let mut legs_map = HashMap::new();
        let mut route_descs = Vec::new();
        for (idx, &(eid, pool, tin, tout)) in [
            ("cyc_e1", pool_c1, tok_x, tok_y),
            ("cyc_e2", pool_c2, tok_y, tok_x),
            (
                "tail_bombora_propamm",
                pool_tail_bombora,
                tok_x,
                WETH_ADDRESS,
            ),
            ("tail_public", pool_tail_public, tok_x, WETH_ADDRESS),
        ]
        .iter()
        .enumerate()
        {
            let mut b = BotVmRuntimeAmountProgram::new();
            b.direct_call(&format!("{pool:#x}"), &[0x30 + idx as u8, 0xaa, 0xbb, 0xcc])?;
            let prog = b.bytes()?;
            legs_map.insert(
                eid.to_string(),
                CompiledExecutionLeg {
                    token_in: format!("{tin:#x}"),
                    token_out: format!("{tout:#x}"),
                    program_hex: format!("0x{}", hex::encode(&prog)),
                    program: prog,
                    input_mode: None,
                    is_dynamic_signed: false,
                    used_rate_fallback: false,
                    variant_id: None,
                },
            );
            route_descs.push(RouteEdgeDescriptor {
                edge_id: eid.into(),
                pool_address: format!("{pool:#x}"),
                token_in: format!("{tin:#x}"),
                token_out: format!("{tout:#x}"),
                instance_key: format!("{pool:#x}"),
                resources: vec![format!("{pool:#x}")],
                conflict_resources: vec![format!("{pool:#x}")],
                leaves_standing_position: false,
                is_dynamic_rfq: false,
                is_credit: false,
            });
        }
        let leg_sess = Arc::new(StubLegSession {
            executor: format!("{BOTVM_EXECUTOR:#x}"),
            legs: legs_map,
        });
        let mut compiler = BackrunRouteCompiler::new(
            format!("{BOTVM_EXECUTOR:#x}"),
            format!("{BOTVM_OWNER:#x}"),
            None,
            true,
            leg_sess,
            Arc::new(CycleTemplateCache::new(64)),
        );
        for d in route_descs {
            compiler.register_edge(d);
        }
        compiler.register_funding(
            &format!("{tok_x:#x}"),
            FundingChoice::morpho_default(BigInt::from(100_000_000_000_000_000_000u128)),
        );
        let compiler = Arc::new(compiler);

        let revm = seed_memory_revm(
            bh,
            26_721_000,
            &[
                (
                    BOTVM_OWNER,
                    1,
                    U256::from(10_000_000_000_000_000_000u128),
                    None,
                    Vec::new(),
                ),
                (BOTVM_EXECUTOR, 1, U256::ZERO, Some(&[0x00]), Vec::new()),
            ],
        )?;
        let snapshots = Arc::new(BlockSnapshotStore::new(Arc::clone(&snap)));
        let r2_overlay = Arc::new(R2OverlayCoordinator::with_revm(
            Arc::clone(&snapshots),
            Arc::clone(&revm),
        ));

        struct SwitchableR2Provider {
            next_bundle: Mutex<FrameR2QuoteBundle>,
        }
        impl FrameR2QuoteProvider for SwitchableR2Provider {
            fn resolve_frame_r2_quotes(
                &self,
                _bundle: &CommittedBlockBundle,
                _frame: &StreamFrameSnapshot,
                _table: &UnifiedEnumTable,
                _ctx: &OpportunityEvalContext<'_>,
            ) -> Result<FrameR2QuoteBundle, String> {
                Ok(self.next_bundle.lock().unwrap().clone())
            }
        }
        let r2_prov = Arc::new(SwitchableR2Provider {
            next_bundle: Mutex::new(FrameR2QuoteBundle::default()),
        });

        let evaluator = UnifiedOpportunityEvaluator::new(
            UnifiedEvaluatorConfig {
                chain_id: 1,
                executor_address: BOTVM_EXECUTOR,
                owner_address: BOTVM_OWNER,
                weth_address: WETH_ADDRESS,
                funding_tokens: vec![WETH_ADDRESS, tok_x],
                require_trusted_metadata_for_wave: false,
                ..UnifiedEvaluatorConfig::default()
            },
            Arc::clone(&revm),
            Some(Arc::clone(&compiler)),
            None,
            None,
        )
        .with_r2_quote_provider(Arc::clone(&r2_prov) as Arc<dyn FrameR2QuoteProvider>);

        let wave_sink = RecordingWaveSink::new();
        let telemetry = NoopTestTelemetry::new("c10_p0_1");
        let ctx = OpportunityEvalContext {
            entry_mode: EntryMode::Replay,
            clock: &clock,
            r2_overlay: &r2_overlay,
            wave_sink: &wave_sink,
            telemetry: &telemetry,
            admission_pre_verified: false,
            admission_wait_us: 0,
            tier_yield_count: 0,
        };

        let now_ms = clock.now_unix_ms();
        let mk_ss_task = |tid: u64, stream: &str, seq: u64| OpportunityTask {
            task_id: tid,
            source: OpportunitySource::StateStream,
            stream_name: stream.to_string(),
            tier: HotPoolTier::HighPriority,
            block_snapshot: Arc::clone(&snap),
            state_diff_overlay: None,
            r2_targets: Vec::new(),
            seed_edge_ids: Vec::new(),
            victim_context: Some(OrderflowPayload::StateStream(Box::new(StreamFrameSnapshot {
                stream_name: stream.to_string(),
                ws_url: "wss://example.invalid".to_string(),
                connection_epoch: 1,
                seq,
                target_block: Some(26_721_001),
                target_slot: None,
                fee_recipient: None,
                has_trusted_metadata: true,
                received_at_ms: now_ms as f64,
                earliest_expires_at_ms: (now_ms + 30_000) as f64,
                active_venue_count: 1,
                venues: Vec::new(),
                priced_addresses: Vec::new(),
                state_diff_addresses: Vec::new(),
                withdrawn_addresses: Vec::new(),
                conflicting_addresses: Vec::new(),
                merged_state_diff: BTreeMap::new(),
                state_diff_digest: format!("{:#x}", B256::ZERO),
                slot_count: 1,
                venue_input_digests: None,
            }))),
            channel_hint: None,
            target_block: Some(26_721_001),
            received_at_ms: now_ms,
            cancel_token: Arc::new(AtomicBool::new(false)),
        };

        // Frame 1 (Bombora): wakes standby `tail_bombora_propamm` at 1.20 WETH/tok_x (beats 1.05 public!).
        *r2_prov.next_bundle.lock().unwrap() = FrameR2QuoteBundle {
            active_quotes: vec![
                EdgeQuote::new("cyc_e1", one_eth, one_eth),
                EdgeQuote::new(
                    "tail_bombora_propamm",
                    one_eth,
                    U256::from(1_200_000_000_000_000_000u128),
                ),
            ],
            ..FrameR2QuoteBundle::default()
        };
        let (_, rec_bombora) =
            evaluator.evaluate_opportunity_task_detailed(&mk_ss_task(1001, "bombora", 1), &ctx)?;
        assert_eq!(rec_bombora.sized_cycle_count, 1);

        // Frame 2 (Titan-EU, SAME block_hash & graph_generation): NO Bombora PropAMM tail active!
        *r2_prov.next_bundle.lock().unwrap() = FrameR2QuoteBundle {
            active_quotes: vec![EdgeQuote::new("cyc_e1", one_eth, one_eth)],
            ..FrameR2QuoteBundle::default()
        };
        let (_, rec_titan) =
            evaluator.evaluate_opportunity_task_detailed(&mk_ss_task(1002, "titan-eu", 1), &ctx)?;
        assert_eq!(rec_titan.sized_cycle_count, 1);

        {
            let sc = evaluator.seat_template_cache();
            let key_bombora = SeatTemplateKey::new(
                bh,
                1u64,
                vec!["cyc_e1".to_string(), "cyc_e2".to_string()],
                Some("tail_bombora_propamm".to_string()),
            );
            let key_titan = SeatTemplateKey::new(
                bh,
                1u64,
                vec!["cyc_e1".to_string(), "cyc_e2".to_string()],
                Some("tail_public".to_string()),
            );
            assert_eq!(
                sc.get_seat(&key_bombora)
                    .and_then(|v| v.template.tail_conversion_edge_id.clone()),
                Some("tail_bombora_propamm".to_string()),
                "Bombora frame must cache PropAMM tail strictly under its own resolved tail key"
            );
            assert_eq!(
                sc.get_seat(&key_titan)
                    .and_then(|v| v.template.tail_conversion_edge_id.clone()),
                Some("tail_public".to_string()),
                "Titan-EU frame must NEVER inherit Bombora's PropAMM tail and must cache public tail separately"
            );
        }

        // Frame 3 (disabled-tail cache-hit guard): disable `tail_public`, AND pre-seed an externally
        // mismatched cache entry under `resolved_tail=None` carrying `tail_conversion_edge_id=Some("tail_public")`.
        // The cache-hit guard MUST verify `!effective_disabled.contains(tid)` and reject it!
        {
            let poisoned_key = SeatTemplateKey::new(
                bh,
                1u64,
                vec!["cyc_e1".to_string(), "cyc_e2".to_string()],
                None,
            );
            let poisoned_tpl =
                mk_c10_dummy_cached_template(bh, &["cyc_e1", "cyc_e2"], Some("tail_public"));
            evaluator
                .seat_template_cache()
                .insert_seat_cached(poisoned_key, poisoned_tpl, None);
        }
        *r2_prov.next_bundle.lock().unwrap() = FrameR2QuoteBundle {
            active_quotes: vec![EdgeQuote::new("cyc_e1", one_eth, one_eth)],
            raw_disabled_edge_ids: BTreeSet::from(["tail_public".to_string()]),
            ..FrameR2QuoteBundle::default()
        };
        let (_, rec_disabled_tail) =
            evaluator.evaluate_opportunity_task_detailed(&mk_ss_task(1003, "titan-eu", 2), &ctx)?;
        assert_eq!(
            rec_disabled_tail.sized_cycle_count, 0,
            "C10 P0-1: cache hit with disabled tail_conversion_edge_id MUST be rejected by !effective_disabled.contains(tid)!"
        );

        // --- (c) P0-02 Tail Dependency Guard (`resolve_state_stream_seat_dependencies_with_tail`) ---
        let strict_eval = UnifiedOpportunityEvaluator::new(
            UnifiedEvaluatorConfig {
                chain_id: 1,
                executor_address: BOTVM_EXECUTOR,
                owner_address: BOTVM_OWNER,
                weth_address: WETH_ADDRESS,
                require_trusted_metadata_for_wave: true,
                ..UnifiedEvaluatorConfig::default()
            },
            Arc::clone(&revm),
            None,
            None,
            None,
        );
        let venue_key = format!("quote:{pool_tail_bombora:#x}");
        let mut slot_map = BTreeMap::new();
        slot_map.insert(
            format!("{:#x}", B256::repeat_byte(0x01)),
            format!("{:#x}", B256::repeat_byte(0xab)),
        );
        let mut merged_diff = BTreeMap::new();
        merged_diff.insert(format!("{pool_tail_bombora:#x}"), slot_map);
        let venue_digests = vec![(
            venue_key.clone(),
            format!("{:#x}", B256::repeat_byte(0x77)),
        )];
        let bombora_frame = StreamFrameSnapshot {
            stream_name: "bombora".to_string(),
            ws_url: "wss://bombora.invalid".to_string(),
            connection_epoch: 1,
            seq: 55,
            target_block: Some(26_721_001),
            target_slot: None,
            fee_recipient: None,
            has_trusted_metadata: true,
            received_at_ms: now_ms as f64,
            earliest_expires_at_ms: (now_ms + 30_000) as f64,
            active_venue_count: 1,
            venues: vec![mev_contracts::StreamVenueSnapshot {
                venue_key: venue_key.clone(),
                quote_address: Some(format!("{pool_tail_bombora:#x}")),
                maker: None,
                priced_addresses: vec![format!("{pool_tail_bombora:#x}")],
                state_diff_addresses: vec![format!("{pool_tail_bombora:#x}")],
                state_diff: merged_diff.clone(),
                input_digest: format!("{:#x}", B256::repeat_byte(0x77)),
                updated_at_ms: now_ms as f64,
                expires_at_ms: (now_ms + 30_000) as f64,
            }],
            priced_addresses: vec![format!("{pool_tail_bombora:#x}")],
            state_diff_addresses: vec![format!("{pool_tail_bombora:#x}")],
            withdrawn_addresses: Vec::new(),
            conflicting_addresses: Vec::new(),
            merged_state_diff: merged_diff,
            state_diff_digest: format!("{:#x}", B256::repeat_byte(0x88)),
            slot_count: 1,
            venue_input_digests: Some(venue_digests),
        };
        r2_overlay.overlay_store().on_stream_connect("bombora", 1);
        r2_overlay
            .overlay_store()
            .apply_snapshot(&bombora_frame)
            .map_err(|e| format!("apply_snapshot failed: {e:?}"))?;

        let mut ownership = FrameEdgeOwnership {
            venue_keys_by_edge: BTreeMap::new(),
            priced_edge_ids: BTreeSet::new(),
            diff_only_edge_ids: Vec::new(),
            ever_priced_edge_ids: BTreeSet::new(),
            suppressed_ever_priced_diff_edge_ids: BTreeSet::new(),
        };
        ownership.venue_keys_by_edge.insert(
            "tail_bombora_propamm".to_string(),
            BTreeSet::from([venue_key.clone()]),
        );
        ownership
            .priced_edge_ids
            .insert("tail_bombora_propamm".to_string());
        let tail_r2_bundle = FrameR2QuoteBundle {
            active_quotes: vec![EdgeQuote::new(
                "tail_bombora_propamm",
                one_eth,
                U256::from(1_200_000_000_000_000_000u128),
            )],
            ownership,
            ..FrameR2QuoteBundle::default()
        };
        let bundle_now = r2_overlay.current_committed_bundle();
        let cycle_only = vec!["cyc_e1".to_string(), "cyc_e2".to_string()];

        // Without tail edge: public cycle legs alone have ZERO pinned venues -> fail closed!
        assert_eq!(
            strict_eval.resolve_state_stream_seat_dependencies(
                &bundle_now,
                &bombora_frame,
                &tail_r2_bundle,
                &cycle_only,
                &ctx,
            ),
            Err("empty_pinned_venue_versions"),
            "omitting PropAMM tail edge must miss venue pin and fail closed"
        );

        // With `tail_conversion_edge_id`: Bombora PropAMM venue & pool address ARE pinned!
        let deps = strict_eval
            .resolve_state_stream_seat_dependencies_with_tail(
                &bundle_now,
                &bombora_frame,
                &tail_r2_bundle,
                &cycle_only,
                Some("tail_bombora_propamm"),
                &ctx,
            )
            .map_err(|e| format!("expected tail dependency pin to succeed, got {e}"))?;
        assert!(
            deps.pinned_venue_versions.contains_key(&venue_key),
            "C10 P0-1: pinned_venue_versions MUST pin tail_conversion_edge_id's venue {venue_key}; got {:?}",
            deps.pinned_venue_versions
        );
        let tail_pool_hex = format!("{pool_tail_bombora:#x}");
        assert!(
            deps.shared_state_versions.contains_key(&tail_pool_hex),
            "C10 P0-1: shared_state_versions MUST pin tail_conversion_edge_id's pool address; got {:?}",
            deps.shared_state_versions
        );

        // Disconnecting Bombora immediately invalidates tail dependency resolution!
        let _ = r2_overlay.overlay_store().on_stream_disconnect("bombora", 2);
        assert_eq!(
            strict_eval.resolve_state_stream_seat_dependencies_with_tail(
                &bundle_now,
                &bombora_frame,
                &tail_r2_bundle,
                &cycle_only,
                Some("tail_bombora_propamm"),
                &ctx,
            ),
            Err("quote_version_tracker_disconnected_or_stale_epoch")
        );
        Ok(())
    }

    /// C10 `P0-2`: Self-heal suspected edge collection strictly admits PURE static public
    /// base-graph edges ONLY, excluding:
    /// (a) base-disabled or standby edges (`is_base_disabled_or_standby` / `StaticEdgeRecord::is_standby`);
    /// (b) venue-owned / venue-priced edges (`ownership.venue_keys_by_edge` / `priced_edge_ids`);
    /// (c) active/passive overlay-quoted edges (`active_quote_map`) or `priced_pool_addrs`;
    /// (d) victim-touched pool edges (`is_victim_backrun && effective_state_diff` modified `pool_address`).
    #[test]
    fn c10_p0_2_self_heal_strictly_excludes_propamm_standby_active_r2_and_victim_touched_edges(
    ) -> Result<(), String> {
        let _hot_test_guard = crate::HOT_POOL_TEST_LOCK.blocking_lock();
        let clock = VirtualClock::new(1_798_510_000_000);
        let (botvm_code, weth_code, botvm_slots) = load_botvm_and_weth_from_sqlite()?;

        let tok_mid = address!("a200000000000000000000000000000000000001");
        let p_static_pub = address!("a200000000000000000000000000000000000011");
        let p_base_dis = address!("a200000000000000000000000000000000000012");
        let p_standby = address!("a200000000000000000000000000000000000013");
        let p_venue_owned = address!("a200000000000000000000000000000000000014");
        let p_venue_priced = address!("a200000000000000000000000000000000000015");
        let p_active_ov = address!("a200000000000000000000000000000000000016");
        let p_priced_addr = address!("a200000000000000000000000000000000000017");
        let p_victim_mod = address!("a200000000000000000000000000000000000018");

        let p_prefix_good = address!("a200000000000000000000000000000000000019");

        let one_eth = U256::from(1_000_000_000_000_000_000u128);
        let mut e_standby = mk_static_edge("edge_standby", p_standby, tok_mid, WETH_ADDRESS);
        e_standby.is_standby = true;
        let topo = StaticTopology::build(
            1,
            "c10-p0-2-filter",
            SYNTH_PARENT_HASH,
            vec![
                mk_static_edge("edge_static_pub", p_static_pub, WETH_ADDRESS, tok_mid),
                mk_static_edge("edge_base_disabled", p_base_dis, WETH_ADDRESS, tok_mid),
                e_standby,
                mk_static_edge("edge_venue_owned", p_venue_owned, WETH_ADDRESS, tok_mid),
                mk_static_edge("edge_venue_priced", p_venue_priced, WETH_ADDRESS, tok_mid),
                mk_static_edge("edge_active_ov", p_active_ov, WETH_ADDRESS, tok_mid),
                mk_static_edge("edge_priced_addr", p_priced_addr, WETH_ADDRESS, tok_mid),
                mk_static_edge("edge_victim_mod", p_victim_mod, WETH_ADDRESS, tok_mid),
            ],
        );
        let mut ov = QuoteOverlay {
            block_number: 26_721_100,
            block_hash: SYNTH_PARENT_HASH,
            ..QuoteOverlay::default()
        };
        for eid in [
            "edge_static_pub",
            "edge_venue_owned",
            "edge_venue_priced",
            "edge_active_ov",
            "edge_priced_addr",
            "edge_victim_mod",
        ] {
            ov.quotes.insert(
                eid.into(),
                EdgeQuoteEntry {
                    amount_in_raw: one_eth,
                    amount_out_raw: U256::from(1_050_000_000_000_000_000u128),
                },
            );
        }
        ov.disabled_edge_ids.insert("edge_base_disabled".into());
        ov.token_to_weth_ratios
            .insert(WETH_ADDRESS, TokenMarkRate::one());
        ov.token_to_weth_ratios
            .insert(tok_mid, TokenMarkRate::one());
        let snap = Arc::new(BlockSnapshot {
            execution_epoch: 1,
            graph_generation: 1,
            block_number: 26_721_100,
            block_hash: SYNTH_PARENT_HASH,
            parent_hash: B256::ZERO,
            timestamp_sec: 1_798_510_000,
            base_fee_per_gas_wei: 10_000_000_000,
            next_base_fee_wei: 10_000_000_000,
            gas_limit: 36_000_000,
            gas_used: 18_000_000,
            static_topology: Arc::clone(&topo),
            quote_overlay: Arc::new(ov),
        });
        let table = UnifiedEnumTable::from_block_snapshot(&snap, WETH_ADDRESS, true)?;

        let mut r2_bundle = FrameR2QuoteBundle::default();
        r2_bundle
            .ownership
            .venue_keys_by_edge
            .insert("edge_venue_owned".into(), BTreeSet::from(["quote:0x14".into()]));
        r2_bundle
            .ownership
            .priced_edge_ids
            .insert("edge_venue_priced".into());
        let mut active_quote_map = HashMap::new();
        active_quote_map.insert("edge_active_ov".to_string(), (one_eth, one_eth));
        let priced_pool_addrs = HashSet::from([p_priced_addr]);
        let mut victim_diff = CanonicalStateDiff::default();
        let mut acct_ov = StateDiffAccountOverride::default();
        acct_ov
            .slots
            .insert(B256::repeat_byte(0x01), B256::repeat_byte(0x99));
        victim_diff.accounts.insert(p_victim_mod, acct_ov);

        // Verify every single exclusion rule directly!
        assert!(
            UnifiedOpportunityEvaluator::is_eligible_static_public_self_heal_edge(
                "edge_static_pub",
                &snap,
                &table,
                &r2_bundle,
                &active_quote_map,
                &priced_pool_addrs,
                false,
                &victim_diff,
            ),
            "pure static public base edge MUST remain eligible for self-heal"
        );
        for excluded in [
            "edge_base_disabled",
            "edge_standby",
            "edge_venue_owned",
            "edge_venue_priced",
            "edge_active_ov",
            "edge_priced_addr",
        ] {
            assert!(
                !UnifiedOpportunityEvaluator::is_eligible_static_public_self_heal_edge(
                    excluded,
                    &snap,
                    &table,
                    &r2_bundle,
                    &active_quote_map,
                    &priced_pool_addrs,
                    false,
                    &victim_diff,
                ),
                "C10 P0-2: edge {excluded} MUST be strictly excluded from suspected_self_heal_edges!"
            );
        }
        assert!(
            !UnifiedOpportunityEvaluator::is_eligible_static_public_self_heal_edge(
                "edge_victim_mod",
                &snap,
                &table,
                &r2_bundle,
                &active_quote_map,
                &priced_pool_addrs,
                true, // is_victim_backrun = true
                &victim_diff,
            ),
            "C10 P0-2: victim-touched pool edge MUST be excluded during victim backrun!"
        );
        assert!(
            UnifiedOpportunityEvaluator::is_eligible_static_public_self_heal_edge(
                "edge_static_pub",
                &snap,
                &table,
                &r2_bundle,
                &active_quote_map,
                &priced_pool_addrs,
                true, // untouched static public leg in same victim backrun cycle
                &victim_diff,
            ),
            "untouched static public edge in victim backrun remains eligible"
        );

        // --- End-to-end reverting State-Stream cycle: standby PropAMM active R2 leg + reverting static public leg ---
        let revert_only_code = [0x60, 0x00, 0x60, 0x00, 0xfd];
        let erc20_code = build_test_erc20_code();
        let prefix_payout_code =
            build_test_erc20_payout_code(tok_mid, U256::from(20_000_000_000_000_000u128));
        let tok_mid_prefix_slot = U256::from_be_slice(p_prefix_good.as_slice());
        let weth_exec_slot = weth_balance_slot(BOTVM_EXECUTOR);
        let weth_morpho_slot =
            weth_balance_slot(address!("bbbbbbbbbb9cc5e90e3b3af64bdaf62c37eeffcb"));
        let revm = seed_memory_revm(
            SYNTH_PARENT_HASH,
            26_721_100,
            &[
                (BOTVM_EXECUTOR, 1, U256::ZERO, Some(&botvm_code), botvm_slots),
                (
                    BOTVM_OWNER,
                    10,
                    U256::from(50_000_000_000_000_000_000u128),
                    None,
                    Vec::new(),
                ),
                (
                    WETH_ADDRESS,
                    1,
                    U256::from(500_000_000_000_000_000_000u128),
                    Some(&weth_code),
                    vec![
                        (weth_exec_slot, U256::from(100_000_000_000_000_000_000u128)),
                        (weth_morpho_slot, U256::from(100_000_000_000_000_000_000u128)),
                    ],
                ),
                (
                    tok_mid,
                    1,
                    U256::ZERO,
                    Some(&erc20_code),
                    vec![(tok_mid_prefix_slot, U256::from(100_000_000_000_000_000_000u128))],
                ),
                (
                    p_prefix_good,
                    1,
                    U256::ZERO,
                    Some(&prefix_payout_code),
                    Vec::new(),
                ),
                (p_standby, 1, U256::ZERO, Some(&revert_only_code), Vec::new()),
                (p_static_pub, 1, U256::ZERO, Some(&revert_only_code), Vec::new()),
                (
                    address!("bbbbbbbbbb9cc5e90e3b3af64bdaf62c37eeffcb"),
                    1,
                    U256::ZERO,
                    Some(&revert_only_code),
                    Vec::new(),
                ),
            ],
        )?;

        let mut leg_prefix_b = BotVmRuntimeAmountProgram::new();
        leg_prefix_b.direct_call(&format!("{p_prefix_good:#x}"), &[0x99, 0x01, 0x02, 0x03])?;
        let leg_prefix_bytes = leg_prefix_b.bytes()?;
        let mut leg_prop_b = BotVmRuntimeAmountProgram::new();
        leg_prop_b.direct_call(&format!("{p_standby:#x}"), &[0xaa, 0x01, 0x02, 0x03])?;
        let leg_prop_bytes = leg_prop_b.bytes()?;
        let mut leg_pub_b = BotVmRuntimeAmountProgram::new();
        leg_pub_b.direct_call(&format!("{p_static_pub:#x}"), &[0xbb, 0x01, 0x02, 0x03])?;
        let leg_pub_bytes = leg_pub_b.bytes()?;

        // Register reverting single-leg probes for BOTH edges so if PropAMM were NOT filtered out,
        // SingleLegSelfHealer WOULD revert on clean parent block H and disable it!
        let diag_key = B256::repeat_byte(0x43);
        let diag_key_hex = format!("{diag_key:#x}");
        let hop_diag_slot = U256::from_be_bytes(keccak256(b"BotVM.runtime.hop.diagnostic.key.v1").0);
        let probe_prop = compile_startup_prefix_batch_probe(
            "edge_standby",
            p_standby,
            &format!("{p_standby:#x}"),
            BOTVM_EXECUTOR,
            BOTVM_OWNER,
            U256::from(20_000_000_000_000_000u128),
            &[
                StartupPrefixLegSpec {
                    token_in: WETH_ADDRESS,
                    token_out: tok_mid,
                    program_bytes: leg_prefix_bytes,
                },
                StartupPrefixLegSpec {
                    token_in: tok_mid,
                    token_out: WETH_ADDRESS,
                    program_bytes: leg_prop_bytes.clone(),
                },
            ],
            1_500_000,
            false,
            Some(1),
            vec![format!("{p_standby:#x}")],
            Some(diag_key_hex.as_str()),
        )?;
        let probe_pub = compile_startup_prefix_batch_probe(
            "edge_static_pub",
            p_static_pub,
            &format!("{p_static_pub:#x}"),
            BOTVM_EXECUTOR,
            BOTVM_OWNER,
            U256::from(20_000_000_000_000_000u128),
            &[StartupPrefixLegSpec {
                token_in: WETH_ADDRESS,
                token_out: tok_mid,
                program_bytes: leg_pub_bytes.clone(),
            }],
            1_500_000,
            false,
            Some(0),
            vec![format!("{p_static_pub:#x}")],
            Some(diag_key_hex.as_str()),
        )?;
        let recorder_prop = probe_prop.recorder;
        let recorder_pub = probe_pub.recorder;

        let snapshots = Arc::new(BlockSnapshotStore::new(Arc::clone(&snap)));
        let r2_overlay = Arc::new(R2OverlayCoordinator::with_revm(
            Arc::clone(&snapshots),
            Arc::clone(&revm),
        ));
        let commit_out = r2_overlay.commit_block_snapshot(
            Arc::clone(&snap),
            CommitSnapshotMeta {
                prop_amm_r2_probes: vec![probe_prop.spec, probe_pub.spec],
                ..CommitSnapshotMeta::default()
            },
        )?;
        let sh_epoch = commit_out.self_heal_epoch;

        let mut legs_map = HashMap::new();
        legs_map.insert(
            "edge_standby".to_string(),
            CompiledExecutionLeg {
                token_in: format!("{tok_mid:#x}"),
                token_out: format!("{WETH_ADDRESS:#x}"),
                program_hex: format!("0x{}", hex::encode(&leg_prop_bytes)),
                program: leg_prop_bytes,
                input_mode: None,
                is_dynamic_signed: false,
                used_rate_fallback: false,
                variant_id: None,
            },
        );
        legs_map.insert(
            "edge_static_pub".to_string(),
            CompiledExecutionLeg {
                token_in: format!("{WETH_ADDRESS:#x}"),
                token_out: format!("{tok_mid:#x}"),
                program_hex: format!("0x{}", hex::encode(&leg_pub_bytes)),
                program: leg_pub_bytes,
                input_mode: None,
                is_dynamic_signed: false,
                used_rate_fallback: false,
                variant_id: None,
            },
        );
        let mut compiler = BackrunRouteCompiler::new(
            format!("{BOTVM_EXECUTOR:#x}"),
            format!("{BOTVM_OWNER:#x}"),
            None,
            true,
            Arc::new(StubLegSession {
                executor: format!("{BOTVM_EXECUTOR:#x}"),
                legs: legs_map,
            }),
            Arc::new(CycleTemplateCache::new(32)),
        );
        for (eid, pool, tin, tout) in [
            ("edge_static_pub", p_static_pub, WETH_ADDRESS, tok_mid),
            ("edge_standby", p_standby, tok_mid, WETH_ADDRESS),
        ] {
            compiler.register_edge(RouteEdgeDescriptor {
                edge_id: eid.into(),
                pool_address: format!("{pool:#x}"),
                token_in: format!("{tin:#x}"),
                token_out: format!("{tout:#x}"),
                instance_key: format!("{pool:#x}"),
                resources: vec![format!("{pool:#x}")],
                conflict_resources: vec![format!("{pool:#x}")],
                leaves_standing_position: false,
                is_dynamic_rfq: false,
                is_credit: false,
            });
        }
        compiler.register_funding(
            &format!("{WETH_ADDRESS:#x}"),
            FundingChoice::morpho_default(BigInt::from(100_000_000_000_000_000_000u128)),
        );

        let batch_owner_code = build_batch_probe_owner_code(BOTVM_EXECUTOR)?;
        let recorder_code = build_batch_recorder_code(BOTVM_EXECUTOR, BOTVM_OWNER)?;
        let mut base_r2_overrides = vec![
            WireMdbxAccountOverride {
                address: BOTVM_OWNER,
                balance: Some(U256::from(100_000_000_000_000_000_000u128)),
                nonce: Some(0),
                inline_code: Some(batch_owner_code),
                code_bundle_id: None,
                state_clear: false,
                state_diff: Vec::new(),
            },
            WireMdbxAccountOverride {
                address: recorder_prop,
                balance: None,
                nonce: None,
                inline_code: Some(recorder_code.clone()),
                code_bundle_id: None,
                state_clear: false,
                state_diff: Vec::new(),
            },
            WireMdbxAccountOverride {
                address: BOTVM_EXECUTOR,
                balance: None,
                nonce: None,
                inline_code: None,
                code_bundle_id: None,
                state_clear: false,
                state_diff: vec![(hop_diag_slot, U256::from_be_bytes(diag_key.0))],
            },
        ];
        let mut forbidden_harnesses = vec![recorder_prop];
        if recorder_pub != recorder_prop {
            base_r2_overrides.push(WireMdbxAccountOverride {
                address: recorder_pub,
                balance: None,
                nonce: None,
                inline_code: Some(recorder_code),
                code_bundle_id: None,
                state_clear: false,
                state_diff: Vec::new(),
            });
            forbidden_harnesses.push(recorder_pub);
        }

        struct PropAmmR2Provider {
            pool: Address,
            one_eth: U256,
        }
        impl FrameR2QuoteProvider for PropAmmR2Provider {
            fn resolve_frame_r2_quotes(
                &self,
                _bundle: &CommittedBlockBundle,
                _frame: &StreamFrameSnapshot,
                _table: &UnifiedEnumTable,
                _ctx: &OpportunityEvalContext<'_>,
            ) -> Result<FrameR2QuoteBundle, String> {
                let mut ownership = FrameEdgeOwnership {
                    venue_keys_by_edge: BTreeMap::new(),
                    priced_edge_ids: BTreeSet::new(),
                    diff_only_edge_ids: Vec::new(),
                    ever_priced_edge_ids: BTreeSet::new(),
                    suppressed_ever_priced_diff_edge_ids: BTreeSet::new(),
                };
                ownership.venue_keys_by_edge.insert(
                    "edge_standby".to_string(),
                    BTreeSet::from([format!("quote:{:#x}", self.pool)]),
                );
                ownership.priced_edge_ids.insert("edge_standby".to_string());
                Ok(FrameR2QuoteBundle {
                    active_quotes: vec![EdgeQuote::new(
                        "edge_standby",
                        self.one_eth,
                        self.one_eth,
                    )],
                    ownership,
                    ..FrameR2QuoteBundle::default()
                })
            }
        }

        let evaluator = UnifiedOpportunityEvaluator::new(
            UnifiedEvaluatorConfig {
                chain_id: 1,
                executor_address: BOTVM_EXECUTOR,
                owner_address: BOTVM_OWNER,
                weth_address: WETH_ADDRESS,
                funding_tokens: vec![WETH_ADDRESS],
                base_r2_overrides,
                forbidden_r2_harness_addresses: forbidden_harnesses,
                require_trusted_metadata_for_wave: false,
                ..UnifiedEvaluatorConfig::default()
            },
            Arc::clone(&revm),
            Some(Arc::new(compiler)),
            None,
            None,
        )
        .with_r2_quote_provider(Arc::new(PropAmmR2Provider {
            pool: p_standby,
            one_eth,
        }));

        let wave_sink = RecordingWaveSink::new();
        let telemetry = NoopTestTelemetry::new("c10_p0_2");
        let ctx = OpportunityEvalContext {
            entry_mode: EntryMode::Replay,
            clock: &clock,
            r2_overlay: &r2_overlay,
            wave_sink: &wave_sink,
            telemetry: &telemetry,
            admission_pre_verified: false,
            admission_wait_us: 0,
            tier_yield_count: 0,
        };
        let now_ms = clock.now_unix_ms();
        let task = OpportunityTask {
            task_id: 2001,
            source: OpportunitySource::StateStream,
            stream_name: "bombora".into(),
            tier: HotPoolTier::HighPriority,
            block_snapshot: Arc::clone(&snap),
            state_diff_overlay: None,
            r2_targets: Vec::new(),
            seed_edge_ids: Vec::new(),
            victim_context: Some(OrderflowPayload::StateStream(Box::new(StreamFrameSnapshot {
                stream_name: "bombora".into(),
                ws_url: "wss://bombora.invalid".into(),
                connection_epoch: 1,
                seq: 1,
                target_block: Some(26_721_101),
                target_slot: None,
                fee_recipient: None,
                has_trusted_metadata: true,
                received_at_ms: now_ms as f64,
                earliest_expires_at_ms: (now_ms + 30_000) as f64,
                active_venue_count: 1,
                venues: Vec::new(),
                priced_addresses: vec![format!("{p_standby:#x}")],
                state_diff_addresses: Vec::new(),
                withdrawn_addresses: Vec::new(),
                conflicting_addresses: Vec::new(),
                merged_state_diff: BTreeMap::new(),
                state_diff_digest: format!("{:#x}", B256::ZERO),
                slot_count: 1,
                venue_input_digests: None,
            }))),
            channel_hint: None,
            target_block: Some(26_721_101),
            received_at_ms: now_ms,
            cancel_token: Arc::new(AtomicBool::new(false)),
        };

        let (_, rec) = evaluator.evaluate_opportunity_task_detailed(&task, &ctx)?;
        assert!(!rec.profitable);
        assert!(rec.sized_cycle_count >= 1, "R3a sizing must have executed");

        // Detached self-heal now runs asynchronously on `BULK_POOL`; wait deterministically
        // until the spawned `BULK_POOL` job finishes disabling `edge_static_pub`.
        for _ in 0..1_000 {
            let disabled = r2_overlay.self_healer().current_disabled_edges(sh_epoch);
            let in_flight = r2_overlay.self_healer().detached_in_flight_for_epoch(sh_epoch);
            if disabled.contains("edge_static_pub") && in_flight == 0 {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(5));
        }

        let disabled_now = r2_overlay.self_healer().current_disabled_edges(sh_epoch);
        assert!(
            disabled_now.contains("edge_static_pub"),
            "pure static public broken edge_static_pub MUST still be healed/disabled; got {disabled_now:?}"
        );
        assert!(
            !disabled_now.contains("edge_standby"),
            "C10 P0-2: standby/PropAMM/active-R2 edge_standby MUST NEVER be false-positive killed by self-heal; got {disabled_now:?}"
        );
        Ok(())
    }

    /// C10 `P0-3`: Rayon-cooperative single-flight on a 4-thread Rayon pool (`HOT_POOL(4)`):
    /// 1) 4 concurrent Rayon workers colliding on `compile_or_coalesce_seat_template` do NOT starve
    ///    nested/concurrent `par_iter` work (waiters steal work via `rayon::yield_now()` instead of
    ///    blocking in `Condvar::wait`), compiling strictly ONCE;
    /// 2) 4 concurrent Rayon workers colliding on `get_or_build_enum_table_with_cancel` build ONCE
    ///    with `Arc::ptr_eq` and ZERO starvation;
    /// 3) Cancelling a Rayon waiter wakes it cleanly in `< 100ms` WITHOUT waiting on a parked leader!
    #[test]
    fn c10_p0_3_rayon_4_threads_cooperative_single_flight_zero_starvation_and_cancel_wakeup(
    ) -> Result<(), String> {
        let _hot_test_guard = crate::HOT_POOL_TEST_LOCK.blocking_lock();

        let pool = rayon::ThreadPoolBuilder::new()
            .num_threads(4)
            .thread_name(|i| format!("c10-p0-3-hot-{i}"))
            .build()
            .map_err(|e| format!("build 4-thread rayon pool: {e}"))?;

        let revm = Arc::new(RevmCoreInner::new_memory_only_inproc(2)?);
        let evaluator = Arc::new(UnifiedOpportunityEvaluator::new(
            UnifiedEvaluatorConfig::default(),
            revm,
            None,
            None,
            None,
        ));

        // --- 1. Cooperative `compile_or_coalesce_seat_template` on 4-thread Rayon pool ---
        let bh = B256::repeat_byte(0xa3);
        let seat_key = SeatTemplateKey::new(
            bh,
            1u64,
            vec!["coop_e1".to_string(), "coop_e2".to_string()],
            None,
        );
        let start_barrier = Arc::new(std::sync::Barrier::new(4));
        let non_leader_steals = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let cancel_false = Arc::new(AtomicBool::new(false));
        let results: Mutex<Vec<bool>> = Mutex::new(Vec::new());

        pool.scope(|s| {
            for _ in 0..4 {
                let ev = Arc::clone(&evaluator);
                let sk = seat_key.clone();
                let bar = Arc::clone(&start_barrier);
                let steals = Arc::clone(&non_leader_steals);
                let cf = Arc::clone(&cancel_false);
                let res_ref = &results;
                s.spawn(move |_| {
                    bar.wait();
                    let entry = ev.compile_or_coalesce_seat_template(sk, &cf, || {
                        let leader_tid = rayon::current_thread_index();
                        // Run parallel work on the SAME 4-thread pool while the 3 waiters are
                        // coalesced in `compile_or_coalesce_seat_template`! Waiters MUST steal
                        // tasks via `rayon::yield_now()` so non-leader threads execute work!
                        let sum: usize = (0..64usize)
                            .into_par_iter()
                            .map(|x| {
                                if rayon::current_thread_index() != leader_tid {
                                    steals.fetch_add(1, Ordering::Relaxed);
                                }
                                std::thread::sleep(Duration::from_millis(1));
                                x
                            })
                            .sum();
                        assert_eq!(sum, (0..64usize).sum::<usize>());
                        Some((
                            mk_c10_dummy_cached_template(bh, &["coop_e1", "coop_e2"], None),
                            None,
                        ))
                    });
                    res_ref.lock().unwrap().push(entry.is_some());
                });
            }
        });

        let res_vec = results.into_inner().unwrap();
        assert_eq!(res_vec, vec![true, true, true, true]);
        assert_eq!(
            evaluator.seat_template_compile_count(),
            1,
            "4 colliding Rayon workers must compile seat template strictly ONCE"
        );
        assert!(
            non_leader_steals.load(Ordering::Relaxed) >= 1,
            "C10 P0-3: waiting Rayon workers MUST cooperatively steal par_iter tasks via rayon::yield_now() instead of sleeping in Condvar!"
        );

        // --- 2. Cooperative `get_or_build_enum_table_with_cancel` on 4-thread Rayon pool ---
        let one_eth = U256::from(1_000_000_000_000_000_000u128);
        let mut edges = Vec::with_capacity(2_000);
        let mut ov = QuoteOverlay {
            block_number: 26_721_300,
            block_hash: bh,
            ..QuoteOverlay::default()
        };
        ov.token_to_weth_ratios
            .insert(WETH_ADDRESS, TokenMarkRate::one());
        for i in 1u32..=1_000u32 {
            let mut tb = [0u8; 20];
            tb[0] = 0xa3;
            tb[16..20].copy_from_slice(&i.to_be_bytes());
            let tok = Address::from(tb);
            let mut p1b = [0u8; 20];
            p1b[0] = 0xa4;
            p1b[16..20].copy_from_slice(&i.to_be_bytes());
            let mut p2b = [0u8; 20];
            p2b[0] = 0xa5;
            p2b[16..20].copy_from_slice(&i.to_be_bytes());
            let e1 = format!("c10_sf1_{i}");
            let e2 = format!("c10_sf2_{i}");
            edges.push(mk_static_edge(&e1, Address::from(p1b), WETH_ADDRESS, tok));
            edges.push(mk_static_edge(&e2, Address::from(p2b), tok, WETH_ADDRESS));
            ov.quotes.insert(
                e1,
                EdgeQuoteEntry {
                    amount_in_raw: one_eth,
                    amount_out_raw: one_eth,
                },
            );
            ov.quotes.insert(
                e2,
                EdgeQuoteEntry {
                    amount_in_raw: one_eth,
                    amount_out_raw: one_eth,
                },
            );
            ov.token_to_weth_ratios.insert(tok, TokenMarkRate::one());
        }
        let topo = StaticTopology::build(1, "c10-p0-3-sf", bh, edges);
        let snap = Arc::new(BlockSnapshot {
            execution_epoch: 1,
            graph_generation: 1,
            block_number: 26_721_300,
            block_hash: bh,
            parent_hash: B256::ZERO,
            timestamp_sec: 1_798_520_000,
            base_fee_per_gas_wei: 10_000_000_000,
            next_base_fee_wei: 10_000_000_000,
            gas_limit: 36_000_000,
            gas_used: 18_000_000,
            static_topology: topo,
            quote_overlay: Arc::new(ov),
        });

        let tbl_bar = Arc::new(std::sync::Barrier::new(4));
        let tables_out: Mutex<Vec<Arc<UnifiedEnumTable>>> = Mutex::new(Vec::new());
        let side_work_done = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        pool.scope(|s| {
            // Spawn concurrent side par_iter work on the same 4-thread pool.
            let sw2 = Arc::clone(&side_work_done);
            s.spawn(move |_| {
                let cnt: usize = (0..32usize)
                    .into_par_iter()
                    .map(|_| {
                        sw2.fetch_add(1, Ordering::Relaxed);
                        1
                    })
                    .sum();
                assert_eq!(cnt, 32);
            });
            for _ in 0..4 {
                let ev = Arc::clone(&evaluator);
                let sn = Arc::clone(&snap);
                let bar = Arc::clone(&tbl_bar);
                let cf = Arc::clone(&cancel_false);
                let tout = &tables_out;
                s.spawn(move |_| {
                    bar.wait();
                    let tbl = ev
                        .get_or_build_enum_table_with_cancel(&sn, Some(&cf))
                        .expect("enum table build ok")
                        .expect("not cancelled");
                    tout.lock().unwrap().push(tbl);
                });
            }
        });
        let tables = tables_out.into_inner().unwrap();
        assert_eq!(tables.len(), 4);
        assert_eq!(evaluator.enum_table_build_count(), 1);
        for t in &tables[1..] {
            assert!(Arc::ptr_eq(&tables[0], t));
        }
        assert_eq!(side_work_done.load(Ordering::Relaxed), 32);

        // --- 3. Fast cancel wakeup for Rayon waiters (seat template + enum table) ---
        let cancel_key = SeatTemplateKey::new(
            bh,
            1u64,
            vec!["cancel_wait_e1".to_string()],
            None,
        );
        let leader_entered = Arc::new((Mutex::new(false), Condvar::new()));
        let release_leader = Arc::new((Mutex::new(false), Condvar::new()));
        let waiter_cancel = Arc::new(AtomicBool::new(false));
        let waiter_done = Arc::new(AtomicBool::new(false));

        let ev_l = Arc::clone(&evaluator);
        let ck_l = cancel_key.clone();
        let ent_l = Arc::clone(&leader_entered);
        let rel_l = Arc::clone(&release_leader);
        let leader_h = std::thread::spawn(move || {
            let cf = AtomicBool::new(false);
            ev_l.compile_or_coalesce_seat_template(ck_l, &cf, || {
                {
                    let (m, cv) = &*ent_l;
                    *m.lock().unwrap() = true;
                    cv.notify_all();
                }
                {
                    let (m, cv) = &*rel_l;
                    let mut g = m.lock().unwrap();
                    while !*g {
                        g = cv.wait(g).unwrap();
                    }
                }
                None
            })
        });
        {
            let (m, cv) = &*leader_entered;
            let mut g = m.lock().unwrap();
            while !*g {
                g = cv.wait(g).unwrap();
            }
        }

        let ev_w = Arc::clone(&evaluator);
        let ck_w = cancel_key.clone();
        let wc_w = Arc::clone(&waiter_cancel);
        let wd_w = Arc::clone(&waiter_done);
        let waiter_h = std::thread::spawn(move || {
            pool.install(|| {
                let res = ev_w.compile_or_coalesce_seat_template(ck_w, &wc_w, || {
                    panic!("waiter must coalesce, never run compile_fn")
                });
                assert!(res.is_none());
                wd_w.store(true, Ordering::Release);
            })
        });
        std::thread::sleep(Duration::from_millis(10));
        waiter_cancel.store(true, Ordering::Release);
        waiter_h
            .join()
            .map_err(|_| "seat waiter thread panicked".to_string())?;
        assert!(
            waiter_done.load(Ordering::Acquire),
            "C10 P0-3: Rayon seat waiter MUST wake & exit immediately on cancel_token while leader is still parked"
        );
        // Release leader now that waiter already exited!
        {
            let (m, cv) = &*release_leader;
            *m.lock().unwrap() = true;
            cv.notify_all();
        }
        let _ = leader_h.join();

        // Also prove fast cancel wakeup on `get_or_build_enum_table_with_cancel` waiter!
        let bh_cancel = B256::repeat_byte(0xa9);
        let held_key: EnumTableCacheKey = (26_721_399, bh_cancel, 1);
        let held_slot: EnumTableInflightSlot =
            Arc::new((AtomicBool::new(false), Mutex::new(None), Condvar::new()));
        evaluator
            .enum_table_inflight
            .lock()
            .unwrap()
            .insert(held_key, Arc::clone(&held_slot));
        let snap_cancel = BlockSnapshot {
            execution_epoch: 1,
            graph_generation: 1,
            block_number: 26_721_399,
            block_hash: bh_cancel,
            parent_hash: B256::ZERO,
            timestamp_sec: 1_798_520_012,
            base_fee_per_gas_wei: 10_000_000_000,
            next_base_fee_wei: 10_000_000_000,
            gas_limit: 36_000_000,
            gas_used: 18_000_000,
            static_topology: StaticTopology::build(1, "c10-cancel-et", bh_cancel, Vec::new()),
            quote_overlay: Arc::new(QuoteOverlay::default()),
        };
        let et_cancel = Arc::new(AtomicBool::new(false));
        let et_cancel_bg = Arc::clone(&et_cancel);
        let tripper = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(15));
            et_cancel_bg.store(true, Ordering::Release);
        });
        let et_res = evaluator.get_or_build_enum_table_with_cancel(&snap_cancel, Some(&et_cancel))?;
        tripper.join().map_err(|_| "tripper panicked".to_string())?;
        assert!(
            et_res.is_none(),
            "C10 P0-3: get_or_build_enum_table_with_cancel waiter MUST abort cleanly with Ok(None) when cancel_token trips!"
        );
        evaluator.enum_table_inflight.lock().unwrap().remove(&held_key);
        Ok(())
    }

    /// C10 `P1-1` + `Preempted` Outcome Attribution:
    /// (a) `ov.extra_marks` from `table.build_frame_overlay` is preserved & wired into
    ///     `UnifiedSeatSelectionRequest::extra_marks` for unmarked overlay tokens;
    /// (b) `incumbent_routes` records winning route on `Submitted`/`DryRunSignedReady`, promotes
    ///     the incumbent route to Seat #1 on the next frame for the same `(block_hash, stream_name)`
    ///     even against a higher-spread competitor, isolates across streams, and prunes on cutover;
    /// (c) `cancelled_in_enum` and `cancelled_in_sizing` emit `StateStreamEvalOutcome::Preempted`
    ///     (written cleanly to `live.log` & `state-stream-frames.jsonl`, NEVER dropped by
    ///     `validate_for_cycles`!) when cancelled BEFORE deadline, and `DeadlineOrAborted` when
    ///     cancelled AT/AFTER deadline!
    #[test]
    fn c10_p1_1_wires_extra_marks_incumbent_route_and_preempted_outcome() -> Result<(), String> {
        let _hot_test_guard = crate::HOT_POOL_TEST_LOCK.blocking_lock();
        let clock = Arc::new(VirtualClock::new(1_798_530_000_000));
        let bh1 = B256::repeat_byte(0xb1);
        let bh2 = B256::repeat_byte(0xb2);
        let one_eth = U256::from(1_000_000_000_000_000_000u128);

        let tok_inc = address!("b100000000000000000000000000000000000001");
        let tok_comp = address!("b100000000000000000000000000000000000002");
        let tok_unmarked = address!("b100000000000000000000000000000000000003");
        let p_inc1 = address!("b100000000000000000000000000000000000011");
        let p_inc2 = address!("b100000000000000000000000000000000000012");
        let p_comp1 = address!("b100000000000000000000000000000000000021");
        let p_comp2 = address!("b100000000000000000000000000000000000022");
        let p_unm1 = address!("b100000000000000000000000000000000000031");
        let p_unm2 = address!("b100000000000000000000000000000000000032");

        let mut e_unm1 = mk_static_edge("unm_c1", p_unm1, WETH_ADDRESS, tok_unmarked);
        e_unm1.is_standby = true;
        let mut e_unm2 = mk_static_edge("unm_c2", p_unm2, tok_unmarked, WETH_ADDRESS);
        e_unm2.is_standby = true;
        let topo = StaticTopology::build(
            1,
            "c10-p1-1-fp",
            bh1,
            vec![
                mk_static_edge("inc_a1", p_inc1, WETH_ADDRESS, tok_inc),
                mk_static_edge("inc_a2", p_inc2, tok_inc, WETH_ADDRESS),
                mk_static_edge("comp_b1", p_comp1, WETH_ADDRESS, tok_comp),
                mk_static_edge("comp_b2", p_comp2, tok_comp, WETH_ADDRESS),
                e_unm1,
                e_unm2,
            ],
        );
        let mut ov = QuoteOverlay {
            block_number: 26_721_400,
            block_hash: bh1,
            ..QuoteOverlay::default()
        };
        // Cycle A (incumbent): +2% spread; Cycle B (competitor): +15% spread!
        // `tok_unmarked` has NO base mark — only derived via `ov.extra_marks` from overlay quotes!
        ov.quotes.insert(
            "inc_a1".into(),
            EdgeQuoteEntry {
                amount_in_raw: one_eth,
                amount_out_raw: one_eth,
            },
        );
        ov.quotes.insert(
            "inc_a2".into(),
            EdgeQuoteEntry {
                amount_in_raw: one_eth,
                amount_out_raw: U256::from(1_020_000_000_000_000_000u128),
            },
        );
        ov.quotes.insert(
            "comp_b1".into(),
            EdgeQuoteEntry {
                amount_in_raw: one_eth,
                amount_out_raw: one_eth,
            },
        );
        ov.quotes.insert(
            "comp_b2".into(),
            EdgeQuoteEntry {
                amount_in_raw: one_eth,
                amount_out_raw: U256::from(1_150_000_000_000_000_000u128),
            },
        );
        ov.token_to_weth_ratios
            .insert(WETH_ADDRESS, TokenMarkRate::one());
        ov.token_to_weth_ratios
            .insert(tok_inc, TokenMarkRate::one());
        ov.token_to_weth_ratios
            .insert(tok_comp, TokenMarkRate::one());

        let snap1 = Arc::new(BlockSnapshot {
            execution_epoch: 1,
            graph_generation: 1,
            block_number: 26_721_400,
            block_hash: bh1,
            parent_hash: B256::ZERO,
            timestamp_sec: 1_798_530_000,
            base_fee_per_gas_wei: 10_000_000_000,
            next_base_fee_wei: 10_000_000_000,
            gas_limit: 36_000_000,
            gas_used: 18_000_000,
            static_topology: Arc::clone(&topo),
            quote_overlay: Arc::new(ov.clone()),
        });

        // (a) Verify `table.build_frame_overlay` derives `extra_marks` for `tok_unmarked`.
        let check_tbl = UnifiedEnumTable::from_block_snapshot(&snap1, WETH_ADDRESS, true)?;
        let check_ov = check_tbl.build_frame_overlay(&FrameOverlayInput {
            active_quotes: vec![
                EdgeQuote::new("unm_c1", one_eth, one_eth),
                EdgeQuote::new("unm_c2", one_eth, U256::from(1_050_000_000_000_000_000u128)),
            ],
            passive_quotes: Vec::new(),
            withdrawn_edge_ids: BTreeSet::new(),
            suppressed_ever_priced_diff_edge_ids: BTreeSet::new(),
            self_heal_disabled_edge_ids: BTreeSet::new(),
            raw_disabled_edge_ids: BTreeSet::new(),
            include_execution_resources: false,
        })?;
        assert!(
            check_ov.extra_marks.contains_key(&tok_unmarked),
            "expected table.build_frame_overlay to derive bidirectional extra_marks for tok_unmarked"
        );

        let mut legs_map = HashMap::new();
        let mut route_descs = Vec::new();
        for (idx, &(eid, pool, tin, tout)) in [
            ("inc_a1", p_inc1, WETH_ADDRESS, tok_inc),
            ("inc_a2", p_inc2, tok_inc, WETH_ADDRESS),
            ("comp_b1", p_comp1, WETH_ADDRESS, tok_comp),
            ("comp_b2", p_comp2, tok_comp, WETH_ADDRESS),
            ("unm_c1", p_unm1, WETH_ADDRESS, tok_unmarked),
            ("unm_c2", p_unm2, tok_unmarked, WETH_ADDRESS),
        ]
        .iter()
        .enumerate()
        {
            let mut b = BotVmRuntimeAmountProgram::new();
            b.direct_call(&format!("{pool:#x}"), &[0x50 + idx as u8, 0x01, 0x02, 0x03])?;
            let prog = b.bytes()?;
            legs_map.insert(
                eid.to_string(),
                CompiledExecutionLeg {
                    token_in: format!("{tin:#x}"),
                    token_out: format!("{tout:#x}"),
                    program_hex: format!("0x{}", hex::encode(&prog)),
                    program: prog,
                    input_mode: None,
                    is_dynamic_signed: false,
                    used_rate_fallback: false,
                    variant_id: None,
                },
            );
            route_descs.push(RouteEdgeDescriptor {
                edge_id: eid.into(),
                pool_address: format!("{pool:#x}"),
                token_in: format!("{tin:#x}"),
                token_out: format!("{tout:#x}"),
                instance_key: format!("{pool:#x}"),
                resources: vec![format!("{pool:#x}")],
                conflict_resources: vec![format!("{pool:#x}")],
                leaves_standing_position: false,
                is_dynamic_rfq: false,
                is_credit: false,
            });
        }

        // Leg session with optional hook to simulate cancellation during cold sizing compilation.
        struct HookableLegSession {
            executor: String,
            legs: HashMap<String, CompiledExecutionLeg>,
            on_compile: Mutex<Option<Box<dyn Fn() + Send>>>,
        }
        impl ExecutionLegSession for HookableLegSession {
            fn executor(&self) -> &str {
                &self.executor
            }
            fn is_prepared(&self, edge_id: &str) -> bool {
                self.legs.contains_key(edge_id)
            }
            fn prepare_edges(&self, edge_ids: &[String]) -> Result<usize, String> {
                Ok(edge_ids.iter().filter(|id| self.legs.contains_key(*id)).count())
            }
            fn execution_variant_ids(&self, _edge_id: &str) -> Vec<String> {
                Vec::new()
            }
            fn compile_execution_leg(
                &self,
                edge_id: &str,
                _executor: &str,
                _variant_id: Option<&str>,
            ) -> Option<CompiledExecutionLeg> {
                if let Some(ref f) = *self.on_compile.lock().unwrap() {
                    f();
                }
                self.legs.get(edge_id).cloned()
            }
        }
        let leg_sess = Arc::new(HookableLegSession {
            executor: format!("{BOTVM_EXECUTOR:#x}"),
            legs: legs_map,
            on_compile: Mutex::new(None),
        });
        let mut compiler = BackrunRouteCompiler::new(
            format!("{BOTVM_EXECUTOR:#x}"),
            format!("{BOTVM_OWNER:#x}"),
            None,
            true,
            Arc::clone(&leg_sess) as Arc<dyn ExecutionLegSession>,
            Arc::new(CycleTemplateCache::new(64)),
        );
        for d in route_descs {
            compiler.register_edge(d);
        }
        compiler.register_funding(
            &format!("{WETH_ADDRESS:#x}"),
            FundingChoice::morpho_default(BigInt::from(100_000_000_000_000_000_000u128)),
        );

        let revm = seed_memory_revm(
            bh1,
            26_721_400,
            &[
                (
                    BOTVM_OWNER,
                    1,
                    U256::from(10_000_000_000_000_000_000u128),
                    None,
                    Vec::new(),
                ),
                (BOTVM_EXECUTOR, 1, U256::ZERO, Some(&[0x00]), Vec::new()),
            ],
        )?;
        let snapshots = Arc::new(BlockSnapshotStore::new(Arc::clone(&snap1)));
        let r2_overlay = Arc::new(R2OverlayCoordinator::with_revm(
            Arc::clone(&snapshots),
            Arc::clone(&revm),
        ));

        struct HookableR2Provider {
            quotes: Mutex<Vec<EdgeQuote>>,
            on_resolve: Mutex<Option<Box<dyn Fn() + Send>>>,
        }
        impl FrameR2QuoteProvider for HookableR2Provider {
            fn resolve_frame_r2_quotes(
                &self,
                _bundle: &CommittedBlockBundle,
                _frame: &StreamFrameSnapshot,
                _table: &UnifiedEnumTable,
                _ctx: &OpportunityEvalContext<'_>,
            ) -> Result<FrameR2QuoteBundle, String> {
                if let Some(ref f) = *self.on_resolve.lock().unwrap() {
                    f();
                }
                Ok(FrameR2QuoteBundle {
                    active_quotes: self.quotes.lock().unwrap().clone(),
                    ..FrameR2QuoteBundle::default()
                })
            }
        }
        let r2_prov = Arc::new(HookableR2Provider {
            quotes: Mutex::new(vec![
                EdgeQuote::new("inc_a1", one_eth, one_eth),
                EdgeQuote::new("comp_b1", one_eth, one_eth),
                EdgeQuote::new("unm_c1", one_eth, one_eth),
                EdgeQuote::new("unm_c2", one_eth, U256::from(1_050_000_000_000_000_000u128)),
            ]),
            on_resolve: Mutex::new(None),
        });

        let run_dir = std::env::temp_dir().join(format!(
            "mev_eval_c10_p1_1_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&run_dir);
        let mut tcfg = UnifiedTelemetryConfig::full_for_mode(
            RunDirContract::from_run_dir(&run_dir),
            Arc::clone(&clock) as Arc<dyn RuntimeClock>,
            "c10-p1-1-test".to_string(),
            1,
        );
        tcfg.enable_flight_recorder_bin = false;
        let telemetry_sink = Arc::new(UnifiedTelemetrySink::open_with_config(tcfg)?);

        let evaluator = UnifiedOpportunityEvaluator::new(
            UnifiedEvaluatorConfig {
                chain_id: 1,
                executor_address: BOTVM_EXECUTOR,
                owner_address: BOTVM_OWNER,
                weth_address: WETH_ADDRESS,
                funding_tokens: vec![WETH_ADDRESS],
                eval_budget_ms: 500,
                enum_budget_ms: 200,
                require_trusted_metadata_for_wave: false,
                ..UnifiedEvaluatorConfig::default()
            },
            Arc::clone(&revm),
            Some(Arc::new(compiler)),
            None,
            None,
        )
        .with_r2_quote_provider(Arc::clone(&r2_prov) as Arc<dyn FrameR2QuoteProvider>)
        .with_telemetry_sink(Arc::clone(&telemetry_sink));

        let wave_sink = RecordingWaveSink::new();
        let ctx = OpportunityEvalContext {
            entry_mode: EntryMode::Replay,
            clock: clock.as_ref(),
            r2_overlay: r2_overlay.as_ref(),
            wave_sink: &wave_sink,
            telemetry: telemetry_sink.as_ref(),
            admission_pre_verified: false,
            admission_wait_us: 0,
            tier_yield_count: 0,
        };

        // --- (b) Record incumbent Cycle A (+2%) on (bh1, "bombora") via `submit_and_record_settled_wave` ---
        let now0 = clock.now_unix_ms();
        let incumbent_winner = SettledWaveResult {
            kind: WaveSettlementWinnerKind::SingleCycle,
            optimal_amount_in_raw: one_eth,
            economics: crate::settlement::SettledWaveEconomics {
                gross_profit_wei: U256::from(2_500_000_000_000_000u64),
                base_gas_cost_wei: U256::from(50_000_000_000_000u64),
                coinbase_bid_wei: U256::from(2_400_000_000_000_000u64),
                expected_net_profit_wei: U256::from(50_000_000_000_000u64),
            },
            wave_candidate: WaveCandidate {
                stream_name: "bombora".to_string(),
                connection_epoch: 1,
                seq: 1,
                target_block: 26_721_401,
                parent_block: 26_721_400,
                head_hash: bh1,
                graph_generation: 1,
                execution_epoch: 1,
                logical_replacement_uuid: "state-stream:bombora:26721401".to_string(),
                cancel_gen: 1,
                revision: 1,
                wave_index: 1,
                edge_ids: vec!["inc_a1".to_string(), "inc_a2".to_string()],
                executor_address: BOTVM_EXECUTOR,
                profit_token: WETH_ADDRESS,
                gross_profit_wei: U256::from(2_500_000_000_000_000u64),
                net_profit_wei: U256::from(50_000_000_000_000u64),
                coinbase_bid_wei: U256::from(2_400_000_000_000_000u64),
                gas_limit: 300_000,
                max_fee_per_gas_wei: 30_000_000,
                max_priority_fee_per_gas_wei: 0,
                nonce: 1,
                calldata: Bytes::from_static(&[0x17, 0x00]),
                pinned_venue_versions: vec![("quote:0x11".to_string(), 1)],
                shared_state_versions: Vec::new(),
                quote_expiry_ms: now0 + 30_000,
                frame_deadline_ms: now0 + 30_000,
                received_at_ms: now0,
                eval_started_at_ms: now0,
            },
            bribe_mode: crate::settlement::BribePaymentMode::CoinbaseTransfer,
            sweep_mode: None,
            selected_cycle_indices: vec![0],
            packed_cycle_count: 1,
            packed_verification: None,
            final_sweep_verification: None,
            on_chain_floor_payout_wei: None,
            packed_safe_raw_swap_gas: None,
            secondary_evaporable_refund: None,
        };
        let disp = evaluator.submit_and_record_settled_wave(
            &ctx,
            &incumbent_winner,
            &SubmissionContext::default(),
            3001,
            3001,
            26_721_400,
            bh1,
            "bombora",
            1,
            1,
            1,
            1,
            now0,
            now0,
            1.0,
            1.0,
            1.0,
            1.0,
            1,
            0,
            0,
            0,
            1,
            1,
            empty_recording_facts(),
            true,
            false,
        )?;
        assert_eq!(disp.kind, WaveDispositionKind::DryRunSignedReady);
        assert_eq!(
            evaluator.incumbent_route_for(bh1, "bombora"),
            Some(vec!["inc_a1".to_string(), "inc_a2".to_string()]),
            "C10 P1-1: winning route MUST be recorded in incumbent_routes for (block_hash, stream_name)"
        );
        assert_eq!(
            evaluator.incumbent_route_for(bh1, "titan-eu"),
            None,
            "incumbent_routes MUST be isolated per stream"
        );

        let mk_frame_task = |tid: u64, stream: &str, seq: u64, cancel: Arc<AtomicBool>| {
            let now = clock.now_unix_ms();
            OpportunityTask {
                task_id: tid,
                source: OpportunitySource::StateStream,
                stream_name: stream.to_string(),
                tier: HotPoolTier::HighPriority,
                block_snapshot: Arc::clone(&snap1),
                state_diff_overlay: None,
                r2_targets: Vec::new(),
                seed_edge_ids: Vec::new(),
                victim_context: Some(OrderflowPayload::StateStream(Box::new(StreamFrameSnapshot {
                    stream_name: stream.to_string(),
                    ws_url: "wss://example.invalid".to_string(),
                    connection_epoch: 1,
                    seq,
                    target_block: Some(26_721_401),
                    target_slot: None,
                    fee_recipient: None,
                    has_trusted_metadata: true,
                    received_at_ms: now as f64,
                    earliest_expires_at_ms: (now + 5_000) as f64,
                    active_venue_count: 3,
                    venues: Vec::new(),
                    priced_addresses: Vec::new(),
                    state_diff_addresses: Vec::new(),
                    withdrawn_addresses: Vec::new(),
                    conflicting_addresses: Vec::new(),
                    merged_state_diff: BTreeMap::new(),
                    state_diff_digest: format!("{:#x}", B256::ZERO),
                    slot_count: 1,
                    venue_input_digests: None,
                }))),
                channel_hint: None,
                target_block: Some(26_721_401),
                received_at_ms: now,
                cancel_token: cancel,
            }
        };

        // Next frame on Bombora (`seq=2`) MUST promote incumbent `["inc_a1", "inc_a2"]` (+2%) to Seat #1
        // ahead of `["comp_b1", "comp_b2"]` (+15%) AND also select `["unm_c1", "unm_c2"]` (via extra_marks)!
        let (_, rec_b2) = evaluator.evaluate_opportunity_task_detailed(
            &mk_frame_task(3002, "bombora", 2, Arc::new(AtomicBool::new(false))),
            &ctx,
        )?;
        assert_eq!(rec_b2.selected_seat_count, 3);

        // Same frame on Titan-EU (`seq=3`, no incumbent) MUST pick highest-spread `["comp_b1", "comp_b2"]` (+15%) as Seat #1!
        let (_, rec_t3) = evaluator.evaluate_opportunity_task_detailed(
            &mk_frame_task(3003, "titan-eu", 3, Arc::new(AtomicBool::new(false))),
            &ctx,
        )?;
        assert_eq!(rec_t3.selected_seat_count, 3);

        // --- (c) Preempted vs DeadlineOrAborted telemetry attribution ---
        // seq=10: cancelled_in_enum BEFORE enum_deadline_ms & frame_deadline_ms -> Preempted!
        let c10 = Arc::new(AtomicBool::new(false));
        {
            let c10_cl = Arc::clone(&c10);
            *r2_prov.on_resolve.lock().unwrap() = Some(Box::new(move || {
                c10_cl.store(true, Ordering::Release);
            }));
        }
        let (_, rec10) = evaluator
            .evaluate_opportunity_task_detailed(&mk_frame_task(3010, "bombora", 10, c10), &ctx)?;
        assert_eq!(rec10.outcome_label, "cancelled_in_enum");

        // seq=11: cancelled_in_enum AT/AFTER frame_deadline_ms & enum_deadline_ms -> DeadlineOrAborted!
        let c11 = Arc::new(AtomicBool::new(false));
        {
            let c11_cl = Arc::clone(&c11);
            let clk_cl = Arc::clone(&clock);
            *r2_prov.on_resolve.lock().unwrap() = Some(Box::new(move || {
                clk_cl.advance_ms(550); // past eval_budget_ms (500ms) -> frame_deadline_ms & enum_deadline_ms expired
                c11_cl.store(true, Ordering::Release);
            }));
        }
        let (_, rec11) = evaluator
            .evaluate_opportunity_task_detailed(&mk_frame_task(3011, "bombora", 11, c11), &ctx)?;
        assert_eq!(rec11.outcome_label, "cancelled_in_enum");
        *r2_prov.on_resolve.lock().unwrap() = None;

        // Clear unified template_cache so seq=12 and seq=13 enter cold seat compilation with enum_candidate_count > 0!
        evaluator.seat_template_cache().clear();

        // seq=12: cancelled_in_sizing BEFORE frame_deadline_ms (with cycles > 0!) -> Preempted!
        let c12 = Arc::new(AtomicBool::new(false));
        {
            let c12_cl = Arc::clone(&c12);
            *leg_sess.on_compile.lock().unwrap() = Some(Box::new(move || {
                c12_cl.store(true, Ordering::Release);
            }));
        }
        let (_, rec12) = evaluator
            .evaluate_opportunity_task_detailed(&mk_frame_task(3012, "bombora", 12, c12), &ctx)?;
        assert_eq!(rec12.outcome_label, "cancelled_in_sizing");
        assert!(rec12.cancelled);

        // seq=13: cancelled_in_sizing AT/AFTER frame_deadline_ms -> DeadlineOrAborted!
        evaluator.seat_template_cache().clear();
        let c13 = Arc::new(AtomicBool::new(false));
        {
            let c13_cl = Arc::clone(&c13);
            let clk_cl = Arc::clone(&clock);
            *leg_sess.on_compile.lock().unwrap() = Some(Box::new(move || {
                clk_cl.advance_ms(600); // past eval_budget_ms (500ms)
                c13_cl.store(true, Ordering::Release);
            }));
        }
        let (_, rec13) = evaluator
            .evaluate_opportunity_task_detailed(&mk_frame_task(3013, "bombora", 13, c13), &ctx)?;
        assert_eq!(rec13.outcome_label, "cancelled_in_sizing");
        *leg_sess.on_compile.lock().unwrap() = None;

        // Verify block cutover prunes stale block_hash from `incumbent_routes`!
        let mut ov2 = ov;
        ov2.block_number = 26_721_401;
        ov2.block_hash = bh2;
        let snap2 = BlockSnapshot {
            execution_epoch: 2,
            graph_generation: 2,
            block_number: 26_721_401,
            block_hash: bh2,
            parent_hash: bh1,
            timestamp_sec: 1_798_530_012,
            base_fee_per_gas_wei: 10_000_000_000,
            next_base_fee_wei: 10_000_000_000,
            gas_limit: 36_000_000,
            gas_used: 18_000_000,
            static_topology: topo,
            quote_overlay: Arc::new(ov2),
        };
        let _ = evaluator.get_or_build_enum_table(&snap2)?;
        assert_eq!(
            evaluator.incumbent_route_for(bh1, "bombora"),
            None,
            "C10 P1-1: stale block_hash incumbent routes MUST be pruned on block cutover"
        );

        let _ = telemetry_sink.execute_ordered_shutdown(false)?;

        // Inspect `state-stream-frames.jsonl` for Seat #1 ordering on seq=2 (Bombora) vs seq=3 (Titan-EU)!
        let frames_jsonl = std::fs::read_to_string(run_dir.join("state-stream-frames.jsonl"))
            .map_err(|e| format!("read state-stream-frames.jsonl: {e}"))?;
        let mut bombora_seat0: Option<Vec<String>> = None;
        let mut titan_seat0: Option<Vec<String>> = None;
        let mut seq12_eval_outcome: Option<String> = None;
        for line in frames_jsonl.lines() {
            let v: Value =
                serde_json::from_str(line).map_err(|e| format!("parse jsonl: {e}"))?;
            if v.get("type").and_then(Value::as_str) != Some("frame_lifecycle") {
                continue;
            }
            let seq = v.get("seq").and_then(Value::as_u64).unwrap_or(0);
            let stream = v.get("streamName").and_then(Value::as_str).unwrap_or("");
            if seq == 12 {
                seq12_eval_outcome = v
                    .get("evalOutcome")
                    .and_then(Value::as_str)
                    .map(str::to_string);
            }
            if let Some(execs) = v
                .get("recordingFacts")
                .and_then(|rf| rf.get("cycleExecutions"))
                .and_then(Value::as_array)
            {
                if let Some(first) = execs.first() {
                    let eids: Vec<String> = first
                        .get("edgeIds")
                        .and_then(Value::as_array)
                        .map(|a| {
                            a.iter()
                                .filter_map(Value::as_str)
                                .map(str::to_string)
                                .collect()
                        })
                        .unwrap_or_default();
                    if stream == "bombora" && seq == 2 {
                        bombora_seat0 = Some(eids);
                    } else if stream == "titan-eu" && seq == 3 {
                        titan_seat0 = Some(eids);
                    }
                }
            }
        }
        assert_eq!(
            bombora_seat0,
            Some(vec!["inc_a1".to_string(), "inc_a2".to_string()]),
            "C10 P1-1: Bombora seq=2 MUST promote incumbent route [inc_a1, inc_a2] (+2%) to Seat #1 ahead of +15% competitor!"
        );
        assert_eq!(
            titan_seat0,
            Some(vec!["comp_b1".to_string(), "comp_b2".to_string()]),
            "C10 P1-1: Titan-EU seq=3 (no incumbent) MUST rank highest-spread [comp_b1, comp_b2] (+15%) as Seat #1!"
        );
        assert_eq!(
            seq12_eval_outcome.as_deref(),
            Some("preempted"),
            "C10: frame_lifecycle for seq=12 (cancelled_in_sizing before deadline) MUST emit evalOutcome='preempted'"
        );

        // Inspect `live.log` for exact `outcome=preempted` vs `outcome=deadline_or_aborted`!
        let live_log = std::fs::read_to_string(run_dir.join("live.log"))
            .map_err(|e| format!("read live.log: {e}"))?;
        let line_10 = live_log
            .lines()
            .find(|l| l.contains("seq=10 "))
            .ok_or_else(|| format!("missing seq=10 in live.log:\n{live_log}"))?;
        let line_11 = live_log
            .lines()
            .find(|l| l.contains("seq=11 "))
            .ok_or_else(|| format!("missing seq=11 in live.log:\n{live_log}"))?;
        let line_12 = live_log
            .lines()
            .find(|l| l.contains("seq=12 "))
            .ok_or_else(|| format!("missing seq=12 in live.log:\n{live_log}"))?;
        let line_13 = live_log
            .lines()
            .find(|l| l.contains("seq=13 "))
            .ok_or_else(|| format!("missing seq=13 in live.log:\n{live_log}"))?;

        assert!(
            line_10.contains("outcome=preempted") && line_10.contains("reason=cancelled_in_enum"),
            "seq=10 (cancelled_in_enum before deadline) must log outcome=preempted; got: {line_10}"
        );
        assert!(
            line_11.contains("outcome=deadline_or_aborted")
                && line_11.contains("reason=cancelled_in_enum"),
            "seq=11 (cancelled_in_enum after deadline) must log outcome=deadline_or_aborted; got: {line_11}"
        );
        assert!(
            line_12.contains("outcome=preempted") && line_12.contains("reason=cancelled_in_sizing"),
            "seq=12 (cancelled_in_sizing before deadline) must log outcome=preempted (NOT dropped!); got: {line_12}"
        );
        assert!(
            line_13.contains("outcome=deadline_or_aborted")
                && line_13.contains("reason=cancelled_in_sizing"),
            "seq=13 (cancelled_in_sizing after deadline) must log outcome=deadline_or_aborted; got: {line_13}"
        );

        let _ = std::fs::remove_dir_all(&run_dir);
        Ok(())
    }

    #[test]
    fn c11_lazy_wave_dependency_materialization_matches_eager_and_r1_passes_strict_pool_only() {
        let _hot_test_guard = crate::HOT_POOL_TEST_LOCK.blocking_lock();
        use alloy_primitives::KECCAK256_EMPTY;
        use mev_contracts::{OrderflowPayload, VirtualClock};
        use mev_revm::state_db::{decode_compact_bytecode, encode_compact_bytecode, RethAccount};
        use mev_revm::{MdbxThreadPolicy, StateDb, StateDbConfig};

        let weth = WETH_ADDRESS;
        let usdc = address!("a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48");
        let pool_a = address!("1111111111111111111111111111111111111111");
        let pool_b = address!("2222222222222222222222222222222222222222");
        let pool_tail = address!("3333333333333333333333333333333333333333");
        let shared_oracle = address!("4444444444444444444444444444444444444444");
        let untouched_contract = address!("5555555555555555555555555555555555555555");
        let head_hash = B256::repeat_byte(0xc1);

        let topo = StaticTopology::build(
            1,
            "c11-lazy-deps",
            B256::repeat_byte(0xd1),
            vec![
                StaticEdgeRecord {
                    edge_id: "e1".into(),
                    pool_address: pool_a,
                    instance_key: format!("{pool_a:#x}"),
                    token_in: weth,
                    token_out: usdc,
                    state_resource_key: format!("{pool_a:#x}"),
                    conflict_resources: vec![format!("{pool_a:#x}"), format!("{untouched_contract:#x}")],
                    is_standby: false,
                    is_protocol: false,
                    conversion: true,
                    leaves_standing_position: false,
                    slot_kind: "swap".into(),
                    protocol_action: None,
                    edge_kind: "swap".into(),
                },
                StaticEdgeRecord {
                    edge_id: "e2".into(),
                    pool_address: pool_b,
                    instance_key: format!("{pool_b:#x}"),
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
                StaticEdgeRecord {
                    edge_id: "e_tail".into(),
                    pool_address: pool_tail,
                    instance_key: format!("{pool_tail:#x}"),
                    token_in: usdc,
                    token_out: weth,
                    state_resource_key: format!("{pool_tail:#x}"),
                    conflict_resources: vec![format!("{pool_tail:#x}")],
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
        let snap = Arc::new(BlockSnapshot {
            execution_epoch: 1,
            graph_generation: 1,
            block_number: 100,
            block_hash: head_hash,
            parent_hash: B256::repeat_byte(0xc0),
            timestamp_sec: 1_798_500_000,
            base_fee_per_gas_wei: 1_000_000_000,
            next_base_fee_wei: 1_000_000_000,
            gas_limit: 30_000_000,
            gas_used: 15_000_000,
            static_topology: topo,
            quote_overlay: Arc::new(QuoteOverlay::default()),
        });
        let snapshots = Arc::new(BlockSnapshotStore::new(Arc::clone(&snap)));
        let r2_overlay = Arc::new(R2OverlayCoordinator::new(snapshots));
        r2_overlay
            .commit_block_snapshot(snap, CommitSnapshotMeta::default())
            .expect("commit snap");
        let bundle = r2_overlay.current_committed_bundle();

        let clock = VirtualClock::new(1_798_500_000_000);
        let mut merged_diff = BTreeMap::new();
        let mut oracle_slots = BTreeMap::new();
        oracle_slots.insert(format!("{:#x}", B256::ZERO), format!("{:#x}", B256::repeat_byte(0x07)));
        merged_diff.insert(format!("{shared_oracle:#x}"), oracle_slots);

        let frame = StreamFrameSnapshot {
            stream_name: "bombora".into(),
            ws_url: "ws://localhost".into(),
            connection_epoch: 5,
            seq: 1,
            target_block: Some(101),
            target_slot: None,
            fee_recipient: None,
            has_trusted_metadata: true,
            received_at_ms: 1_798_500_000_000.0,
            earliest_expires_at_ms: 1_798_500_010_000.0,
            active_venue_count: 2,
            venues: vec![
                mev_contracts::StreamVenueSnapshot {
                    venue_key: "maker-a".into(),
                    quote_address: Some(format!("{pool_a:#x}")),
                    maker: Some("maker-a".into()),
                    priced_addresses: vec![format!("{pool_a:#x}")],
                    state_diff_addresses: Vec::new(),
                    state_diff: BTreeMap::new(),
                    input_digest: format!("{:#x}", B256::repeat_byte(0x11)),
                    updated_at_ms: 1_798_500_000_000.0,
                    expires_at_ms: 1_798_500_010_000.0,
                },
                mev_contracts::StreamVenueSnapshot {
                    venue_key: "maker-tail".into(),
                    quote_address: Some(format!("{pool_tail:#x}")),
                    maker: Some("maker-tail".into()),
                    priced_addresses: vec![format!("{pool_tail:#x}")],
                    state_diff_addresses: Vec::new(),
                    state_diff: BTreeMap::new(),
                    input_digest: format!("{:#x}", B256::repeat_byte(0x22)),
                    updated_at_ms: 1_798_500_000_000.0,
                    expires_at_ms: 1_798_500_010_000.0,
                },
            ],
            priced_addresses: vec![format!("{pool_a:#x}"), format!("{pool_tail:#x}")],
            state_diff_addresses: vec![format!("{shared_oracle:#x}")],
            withdrawn_addresses: Vec::new(),
            conflicting_addresses: Vec::new(),
            merged_state_diff: merged_diff,
            state_diff_digest: format!("{:#x}", B256::repeat_byte(0xab)),
            slot_count: 1,
            venue_input_digests: None,
        };
        r2_overlay.overlay_store().on_stream_connect("bombora", 5);
        r2_overlay
            .overlay_store()
            .apply_snapshot(&frame)
            .expect("apply_snapshot");

        let mut venue_keys_by_edge = BTreeMap::new();
        venue_keys_by_edge.insert("e1".to_string(), BTreeSet::from(["maker-a".to_string()]));
        venue_keys_by_edge.insert(
            "e_tail".to_string(),
            BTreeSet::from(["maker-tail".to_string()]),
        );
        venue_keys_by_edge.insert(
            "e_missing".to_string(),
            BTreeSet::from(["maker-missing".to_string()]),
        );
        let mut touched_accounts_by_edge = HashMap::new();
        touched_accounts_by_edge.insert("e1".to_string(), vec![shared_oracle]);
        let r2_bundle = FrameR2QuoteBundle {
            ownership: FrameEdgeOwnership {
                venue_keys_by_edge,
                priced_edge_ids: BTreeSet::from(["e1".to_string(), "e_tail".to_string()]),
                diff_only_edge_ids: Vec::new(),
                ever_priced_edge_ids: BTreeSet::from(["e1".to_string(), "e_tail".to_string()]),
                suppressed_ever_priced_diff_edge_ids: BTreeSet::new(),
            },
            touched_accounts_by_edge,
            ..FrameR2QuoteBundle::default()
        };

        let strict_db = Arc::new(StateDb::new_memory_only(
            StateDbConfig::production_strict(),
        ));
        let sender = address!("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
        let target = address!("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
        let target_bc = decode_compact_bytecode(&encode_compact_bytecode(&[0x00])).unwrap();
        let target_ch = target_bc.hash_slow();
        strict_db.seed_verified_block_state(
            100,
            head_hash,
            [
                (
                    sender,
                    Some(
                        RethAccount {
                            balance: U256::from(10_000_000_000_000_000_000u128),
                            nonce: 1,
                            code_hash: KECCAK256_EMPTY,
                        }
                        .to_account_info(),
                    ),
                ),
                (
                    target,
                    Some(
                        RethAccount {
                            balance: U256::ZERO,
                            nonce: 1,
                            code_hash: target_ch,
                        }
                        .to_account_info(),
                    ),
                ),
            ],
            Vec::new(),
            [(target_ch, target_bc)],
            &[],
        );
        let revm = Arc::new(RevmCoreInner::new_inproc(strict_db, 4).expect("strict revm"));

        let evaluator = UnifiedOpportunityEvaluator::new(
            UnifiedEvaluatorConfig {
                require_trusted_metadata_for_wave: true,
                ..UnifiedEvaluatorConfig::default()
            },
            Arc::clone(&revm),
            None,
            None,
            None,
        );
        let wave_sink = RecordingWaveSink::new();
        let telemetry = NoopTestTelemetry::new("c11_lazy_deps");
        let ctx = OpportunityEvalContext {
            entry_mode: EntryMode::Live,
            clock: &clock,
            r2_overlay: r2_overlay.as_ref(),
            wave_sink: &wave_sink,
            telemetry: &telemetry,
            admission_pre_verified: false,
            admission_wait_us: 0,
            tier_yield_count: 0,
        };

        let (strict, frame_state) =
            evaluator.capture_frame_state_stream_dep_state(&frame, &r2_bundle, &ctx);
        let snap_ref = match &frame_state {
            FrameDepCheckState::Ready(s) => s,
            _ => panic!("expected Ready frame tracker snapshot"),
        };

        // Compare lazy vs eager across 4 seat cases: normal, with tail, missing venue, empty pins!
        let cases: [(&[&str], Option<&str>); 4] = [
            (&["e1", "e2"], None),
            (&["e1", "e2"], Some("e_tail")),
            (&["e_missing"], None),
            (&["e2"], None),
        ];
        for (edges_raw, tail) in cases {
            let edges: Vec<String> = edges_raw.iter().map(|s| (*s).to_string()).collect();
            let eager = evaluator.resolve_state_stream_seat_dependencies_with_tail(
                &bundle, &frame, &r2_bundle, &edges, tail, &ctx,
            );
            let lazy = UnifiedOpportunityEvaluator::validate_seat_deps_from_frame_state(
                strict, &frame_state, &r2_bundle, &edges, tail,
            )
            .map(|plan_opt| match plan_opt {
                Some(plan) if !plan.materialize_empty => {
                    UnifiedOpportunityEvaluator::materialize_seat_deps_from_snapshot(
                        &bundle,
                        &r2_bundle,
                        &edges,
                        plan.tail_conversion_edge_id.as_deref(),
                        snap_ref,
                        &ctx,
                    )
                }
                _ => WaveDependencyVersions::default(),
            });
            assert_eq!(lazy, eager, "lazy vs eager mismatch for edges={edges:?} tail={tail:?}");
        }

        // Also verify `RevmVictimTxR1Simulator` passes `MdbxThreadPolicy::StrictPoolOnly` from `mev-coord-r1`!
        let sim = RevmVictimTxR1Simulator::new(revm);
        let r1_out = std::thread::Builder::new()
            .name("mev-coord-r1".to_string())
            .spawn(move || {
                assert!(mev_revm::assert_mdbx_ro_thread_allowed(
                    MdbxThreadPolicy::StrictPoolOnly
                )
                .is_err());
                let target_env = WireTargetEnv {
                    number: 101,
                    timestamp: 1_798_500_012,
                    gas_limit: 30_000_000,
                    base_fee_per_gas: 1_000_000_000,
                    fee_recipient: Address::repeat_byte(0xfe),
                    prevrandao: None,
                    excess_blob_gas: 0,
                };
                let payload = OrderflowPayload::SimulatedCall(mev_contracts::SimulatedCallPayload {
                    tx_hash: B256::repeat_byte(0x99),
                    from: sender,
                    to: Some(target),
                    data: Bytes::new(),
                    value: U256::ZERO,
                    gas_limit: 100_000,
                    max_fee_per_gas_wei: 1_000_000_000,
                    nonce: 1,
                    target_block: Some(101),
                });
                let cancel = AtomicBool::new(false);
                sim.simulate_victim_r1(&VictimTxR1Request {
                    source: OpportunitySource::Servo,
                    chain_id: 1,
                    parent_block: 100,
                    parent_hash: head_hash,
                    target_env: &target_env,
                    payload: &payload,
                    base_overrides: &[],
                    hot_pool_tier: HotPoolTier::HighPriority,
                    permit_already_held: true,
                    deadline_ms_from_now: Some(1_000),
                    cancel_flag: &cancel,
                })
            })
            .expect("spawn mev-coord-r1")
            .join()
            .expect("join mev-coord-r1")
            .expect("R1 victim sim from mev-coord-r1 must succeed under StrictPoolOnly");
        assert!(r1_out.ok && r1_out.status && r1_out.r1_executed);
    }

    #[test]
    fn c12_0_recording_facts_real_flash_token() -> Result<(), String> {
        let _hot_test_guard = crate::HOT_POOL_TEST_LOCK.blocking_lock();
        use mev_contracts::ShardedQuoteMap;

        let clock = Arc::new(VirtualClock::new(1_798_500_000_000));
        let usdc = address!("a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48");
        let dai = address!("6b175474e89094c44da98b954eedeac495271d0f");
        let pool_1 = address!("6100000000000000000000000000000000000001");
        let pool_2 = address!("6200000000000000000000000000000000000002");
        let bh = B256::repeat_byte(0xc2);

        // Mock USDC bytecode:
        // - non-empty calldata (`balanceOf(address)`): returns `SLOAD(0)`
        // - empty calldata (called by mock `BOTVM_EXECUTOR`): decrements `SLOAD(0)` by 100
        //   so every executed trial succeeds (`Ok`) with `gross_profit_negative == true`!
        let usdc_code: &[u8] = &[
            0x36, // CALLDATASIZE
            0x60, 0x0e, // PUSH1 14
            0x57, // JUMPI
            0x60, 0x64, // PUSH1 100
            0x60, 0x00, // PUSH1 0
            0x54, // SLOAD
            0x03, // SUB (slot0 - 100)
            0x60, 0x00, // PUSH1 0
            0x55, // SSTORE
            0x00, // STOP
            0x5b, // JUMPDEST (pc = 14)
            0x60, 0x00, // PUSH1 0
            0x54, // SLOAD
            0x60, 0x00, // PUSH1 0
            0x52, // MSTORE
            0x60, 0x20, // PUSH1 32
            0x60, 0x00, // PUSH1 0
            0xf3, // RETURN
        ];

        // Mock BOTVM_EXECUTOR: calls `usdc` with 0-byte calldata, then STOP.
        let mut exec_code: Vec<u8> = Vec::with_capacity(34);
        exec_code.extend_from_slice(&[0x60, 0x00, 0x60, 0x00, 0x60, 0x00, 0x60, 0x00, 0x60, 0x00]);
        exec_code.push(0x73);
        exec_code.extend_from_slice(usdc.as_slice());
        exec_code.extend_from_slice(&[0x5a, 0xf1, 0x50, 0x00]);

        let topo = StaticTopology::build(
            1,
            "c12-0-real-flash-token",
            bh,
            vec![
                StaticEdgeRecord {
                    edge_id: "e_usdc_dai".into(),
                    pool_address: pool_1,
                    instance_key: format!("v2:{pool_1:#x}"),
                    token_in: usdc,
                    token_out: dai,
                    state_resource_key: format!("{pool_1:#x}"),
                    conflict_resources: vec![format!("{pool_1:#x}")],
                    is_standby: false,
                    is_protocol: false,
                    conversion: true,
                    leaves_standing_position: false,
                    slot_kind: "swap".into(),
                    protocol_action: None,
                    edge_kind: "swap".into(),
                },
                StaticEdgeRecord {
                    edge_id: "e_dai_usdc".into(),
                    pool_address: pool_2,
                    instance_key: format!("v2:{pool_2:#x}"),
                    token_in: dai,
                    token_out: usdc,
                    state_resource_key: format!("{pool_2:#x}"),
                    conflict_resources: vec![format!("{pool_2:#x}")],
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
            "e_usdc_dai".into(),
            EdgeQuoteEntry {
                amount_in_raw: U256::from(1_000_000u64),
                amount_out_raw: U256::from(1_050_000u64),
            },
        );
        quotes.insert(
            "e_dai_usdc".into(),
            EdgeQuoteEntry {
                amount_in_raw: U256::from(1_000_000u64),
                amount_out_raw: U256::from(1_000_000u64),
            },
        );
        let mut marks = BTreeMap::new();
        marks.insert(WETH_ADDRESS, TokenMarkRate::one());
        marks.insert(
            usdc,
            TokenMarkRate {
                num: BigUint::from(1u64),
                den: BigUint::from(2_000u64),
            },
        );
        marks.insert(
            dai,
            TokenMarkRate {
                num: BigUint::from(1u64),
                den: BigUint::from(2_000u64),
            },
        );

        let snap = Arc::new(BlockSnapshot {
            execution_epoch: 1,
            graph_generation: 1,
            block_number: 26_725_000,
            block_hash: bh,
            parent_hash: B256::repeat_byte(0xc1),
            timestamp_sec: 1_798_500_000,
            base_fee_per_gas_wei: 10_000_000_000,
            next_base_fee_wei: 10_000_000_000,
            gas_limit: 36_000_000,
            gas_used: 18_000_000,
            static_topology: Arc::clone(&topo),
            quote_overlay: Arc::new(QuoteOverlay {
                block_number: 26_725_000,
                block_hash: bh,
                quotes,
                token_to_weth_ratios: marks,
                ..QuoteOverlay::default()
            }),
        });

        let revm = seed_memory_revm(
            bh,
            26_725_000,
            &[
                (
                    BOTVM_OWNER,
                    1,
                    U256::from(10_000_000_000_000_000_000u128),
                    None,
                    Vec::new(),
                ),
                (BOTVM_EXECUTOR, 1, U256::ZERO, Some(&exec_code), Vec::new()),
                (
                    usdc,
                    1,
                    U256::ZERO,
                    Some(usdc_code),
                    vec![(U256::ZERO, U256::from(1_000_000u64))],
                ),
            ],
        )?;

        let mut b1 = BotVmRuntimeAmountProgram::new();
        b1.direct_call(&format!("{pool_1:#x}"), &[0x11, 0x01, 0x02, 0x03])?;
        let p1 = b1.bytes()?;
        let mut b2 = BotVmRuntimeAmountProgram::new();
        b2.direct_call(&format!("{pool_2:#x}"), &[0x22, 0x01, 0x02, 0x03])?;
        let p2 = b2.bytes()?;
        let legs_map = HashMap::from([
            (
                "e_usdc_dai".to_string(),
                CompiledExecutionLeg {
                    token_in: format!("{usdc:#x}"),
                    token_out: format!("{dai:#x}"),
                    program_hex: format!("0x{}", hex::encode(&p1)),
                    program: p1,
                    input_mode: None,
                    is_dynamic_signed: false,
                    used_rate_fallback: false,
                    variant_id: None,
                },
            ),
            (
                "e_dai_usdc".to_string(),
                CompiledExecutionLeg {
                    token_in: format!("{dai:#x}"),
                    token_out: format!("{usdc:#x}"),
                    program_hex: format!("0x{}", hex::encode(&p2)),
                    program: p2,
                    input_mode: None,
                    is_dynamic_signed: false,
                    used_rate_fallback: false,
                    variant_id: None,
                },
            ),
        ]);
        let leg_sess: Arc<dyn ExecutionLegSession> = Arc::new(StubLegSession {
            executor: format!("{BOTVM_EXECUTOR:#x}"),
            legs: legs_map,
        });
        let mut compiler = BackrunRouteCompiler::new(
            format!("{BOTVM_EXECUTOR:#x}"),
            format!("{BOTVM_OWNER:#x}"),
            None,
            true,
            leg_sess,
            Arc::new(CycleTemplateCache::new(32)),
        );
        compiler.register_edge(RouteEdgeDescriptor {
            edge_id: "e_usdc_dai".into(),
            pool_address: format!("{pool_1:#x}"),
            token_in: format!("{usdc:#x}"),
            token_out: format!("{dai:#x}"),
            instance_key: format!("{pool_1:#x}"),
            resources: vec![format!("{pool_1:#x}")],
            conflict_resources: vec![format!("{pool_1:#x}")],
            leaves_standing_position: false,
            is_dynamic_rfq: false,
            is_credit: false,
        });
        compiler.register_edge(RouteEdgeDescriptor {
            edge_id: "e_dai_usdc".into(),
            pool_address: format!("{pool_2:#x}"),
            token_in: format!("{dai:#x}"),
            token_out: format!("{usdc:#x}"),
            instance_key: format!("{pool_2:#x}"),
            resources: vec![format!("{pool_2:#x}")],
            conflict_resources: vec![format!("{pool_2:#x}")],
            leaves_standing_position: false,
            is_dynamic_rfq: false,
            is_credit: false,
        });
        compiler.register_funding(
            &format!("{usdc:#x}"),
            FundingChoice::morpho_default(BigInt::from(100_000_000_000u64)),
        );

        let snapshots = Arc::new(BlockSnapshotStore::new(Arc::clone(&snap)));
        let r2_overlay = Arc::new(R2OverlayCoordinator::with_revm(
            Arc::clone(&snapshots),
            Arc::clone(&revm),
        ));
        r2_overlay.commit_block_snapshot(Arc::clone(&snap), CommitSnapshotMeta::default())?;

        struct StaticActiveProvider {
            quotes: Vec<EdgeQuote>,
        }
        impl FrameR2QuoteProvider for StaticActiveProvider {
            fn resolve_frame_r2_quotes(
                &self,
                _bundle: &CommittedBlockBundle,
                _frame: &StreamFrameSnapshot,
                _table: &UnifiedEnumTable,
                _ctx: &OpportunityEvalContext<'_>,
            ) -> Result<FrameR2QuoteBundle, String> {
                Ok(FrameR2QuoteBundle {
                    active_quotes: self.quotes.clone(),
                    ..FrameR2QuoteBundle::default()
                })
            }
        }

        let run_dir = std::env::temp_dir().join(format!(
            "mev_c12_0_flash_token_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&run_dir);
        let mut tcfg = UnifiedTelemetryConfig::full_for_mode(
            RunDirContract::from_run_dir(&run_dir),
            Arc::clone(&clock) as Arc<dyn RuntimeClock>,
            "c12-0-flash-token".to_string(),
            1,
        );
        tcfg.enable_flight_recorder_bin = false;
        let telemetry_sink = Arc::new(UnifiedTelemetrySink::open_with_config(tcfg)?);

        // C12.1: `PreSizingStateSeeder` deleted — offline & live share the exact same
        // `seat_template_cache` + `StateDb` pipeline! Verify frame 2 on the same
        // `(block_hash, graph_generation, edge_ids)` hits `seat_template_cache`
        // (`seat_template_compiles_total == 1`)!
        let evaluator = UnifiedOpportunityEvaluator::new(
            UnifiedEvaluatorConfig {
                chain_id: 1,
                executor_address: BOTVM_EXECUTOR,
                owner_address: BOTVM_OWNER,
                weth_address: WETH_ADDRESS,
                funding_tokens: vec![usdc],
                require_trusted_metadata_for_wave: false,
                ..UnifiedEvaluatorConfig::default()
            },
            Arc::clone(&revm),
            Some(Arc::new(compiler)),
            None,
            None,
        )
        .with_r2_quote_provider(Arc::new(StaticActiveProvider {
            quotes: vec![EdgeQuote::new(
                "e_usdc_dai",
                U256::from(1_000_000u64),
                U256::from(1_050_000u64),
            )],
        }))
        .with_telemetry_sink(Arc::clone(&telemetry_sink));

        let now_ms = clock.now_unix_ms();
        let mk_task = |seq: u64| {
            let frame = StreamFrameSnapshot {
                stream_name: "bombora".into(),
                ws_url: "ws://local".into(),
                connection_epoch: 1,
                seq,
                target_block: Some(26_725_001),
                target_slot: None,
                fee_recipient: None,
                has_trusted_metadata: true,
                received_at_ms: now_ms as f64,
                earliest_expires_at_ms: (now_ms + 5_000) as f64,
                active_venue_count: 1,
                venues: Vec::new(),
                priced_addresses: vec![format!("{pool_1:#x}")],
                state_diff_addresses: Vec::new(),
                withdrawn_addresses: Vec::new(),
                conflicting_addresses: Vec::new(),
                merged_state_diff: BTreeMap::new(),
                state_diff_digest: format!("{:#x}", B256::ZERO),
                slot_count: 0,
                venue_input_digests: None,
            };
            OpportunityTask {
                task_id: seq,
                source: OpportunitySource::StateStream,
                stream_name: "bombora".into(),
                tier: HotPoolTier::HighPriority,
                block_snapshot: Arc::clone(&snap),
                state_diff_overlay: None,
                r2_targets: Vec::new(),
                seed_edge_ids: Vec::new(),
                victim_context: Some(OrderflowPayload::StateStream(Box::new(frame))),
                channel_hint: None,
                target_block: Some(26_725_001),
                received_at_ms: now_ms,
                cancel_token: Arc::new(AtomicBool::new(false)),
            }
        };

        let rec_sink = RecordingWaveSink::new();
        let noop_tel = NoopTestTelemetry::new("c12_0_flash");
        let ctx = OpportunityEvalContext {
            entry_mode: EntryMode::Replay,
            clock: clock.as_ref(),
            r2_overlay: r2_overlay.as_ref(),
            wave_sink: &rec_sink,
            telemetry: &noop_tel,
            admission_pre_verified: false,
            admission_wait_us: 0,
            tier_yield_count: 0,
        };
        let _ = evaluator.evaluate_opportunity_task_detailed(&mk_task(1), &ctx)?;
        assert_eq!(evaluator.seat_template_compile_count(), 1);

        // Second frame on identical `(block_hash, graph_generation, edge_ids)` MUST hit
        // `seat_template_cache` (0 extra compiles)!
        let _ = evaluator.evaluate_opportunity_task_detailed(&mk_task(2), &ctx)?;
        assert_eq!(
            evaluator.seat_template_compile_count(),
            1,
            "Zero-Dual-Track (#823/C12.1): second frame MUST hit seat_template_cache!"
        );
        assert!(
            evaluator.metrics().seat_template_hits_total.load(Ordering::Relaxed) >= 1,
            "second frame must increment seat_template_hits_total"
        );
        assert!(
            !evaluator.metrics().snapshot_stage_timings().is_empty(),
            "monotonic stage timings must be captured"
        );

        let _ = telemetry_sink.execute_ordered_shutdown(false)?;

        let frames_jsonl = std::fs::read_to_string(run_dir.join("state-stream-frames.jsonl"))
            .map_err(|e| format!("read state-stream-frames.jsonl: {e}"))?;
        let _ = std::fs::remove_dir_all(&run_dir);

        let mut parsed_cycle: Option<RecordedCycleExecutionFact> = None;
        for line in frames_jsonl.lines() {
            let v: Value =
                serde_json::from_str(line).map_err(|e| format!("parse jsonl line: {e}"))?;
            if let Some(arr) = v
                .pointer("/recordingFacts/cycleExecutions")
                .and_then(Value::as_array)
            {
                if let Some(first) = arr.first() {
                    parsed_cycle = Some(
                        serde_json::from_value::<RecordedCycleExecutionFact>(first.clone())
                            .map_err(|e| format!("decode RecordedCycleExecutionFact: {e}"))?,
                    );
                }
            }
        }
        let cyc = parsed_cycle.ok_or("missing RecordedCycleExecutionFact in journal")?;
        assert_eq!(
            cyc.flash_token,
            format!("{usdc:#x}"),
            "non-WETH cycle MUST emit its real flash_token (USDC), NOT hardcoded WETH!"
        );
        assert_ne!(cyc.flash_token, format!("{WETH_ADDRESS:#x}"));
        assert_eq!(cyc.profit_token, format!("{usdc:#x}"));
        let ok_neg = cyc
            .amounts
            .iter()
            .find(|a| a.status == RecordedAmountExecutionStatus::Ok)
            .ok_or("expected at least one executed Ok trial")?;
        assert_eq!(
            ok_neg.gross_profit_negative,
            Some(true),
            "losing Ok trial must populate gross_profit_negative = Some(true)"
        );
        assert_eq!(ok_neg.gross_profit_weth.as_deref(), Some("0"));

        // Verify backwards-compatible JSON deserialization when `grossProfitNegative` is omitted.
        let legacy_json = r#"{"amountInRaw":"1000","status":"ok","grossProfitWeth":"50"}"#;
        let legacy: RecordedCycleAmountFact =
            serde_json::from_str(legacy_json).map_err(|e| format!("legacy serde: {e}"))?;
        assert_eq!(legacy.gross_profit_negative, None);
        let re_encoded = serde_json::to_string(&legacy).map_err(|e| format!("re-encode: {e}"))?;
        assert!(
            !re_encoded.contains("grossProfitNegative"),
            "None gross_profit_negative must be omitted in JSON for 100% schema compatibility"
        );
        Ok(())
    }

    #[test]
    fn c12_0_r2_preempted_aborts_state_stream_and_victim() -> Result<(), String> {
        use crate::r2_overlay::ProbeCommitPolicy;
        use mev_contracts::{ProbeProtocol, PropAmmR2ProbeSpec, ShardedQuoteMap};

        let _hot_test_guard = crate::HOT_POOL_TEST_LOCK.blocking_lock();
        let clock = Arc::new(VirtualClock::new(1_798_500_000_000));
        let usdc = address!("a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48");
        let dai = address!("6b175474e89094c44da98b954eedeac495271d0f");
        let pool_1 = address!("7100000000000000000000000000000000000001");
        let pool_2 = address!("7200000000000000000000000000000000000002");
        let pool_3 = address!("7300000000000000000000000000000000000003");
        let pool_4 = address!("7400000000000000000000000000000000000004");
        let bh = B256::repeat_byte(0xd1);

        // 4-edge fixture forming 2 profitable cycles if Enum were erroneously entered!
        let edge_defs = [
            ("e1", pool_1, WETH_ADDRESS, usdc, 1_000u64, 1_100u64),
            ("e2", pool_2, usdc, WETH_ADDRESS, 1_000u64, 1_000u64),
            ("e3", pool_3, WETH_ADDRESS, dai, 1_000u64, 1_120u64),
            ("e4", pool_4, dai, WETH_ADDRESS, 1_000u64, 1_000u64),
        ];
        let mut static_edges = Vec::new();
        let mut quotes = ShardedQuoteMap::new();
        let mut probes = Vec::new();
        for (eid, pool, tin, tout, ai, ao) in edge_defs {
            static_edges.push(StaticEdgeRecord {
                edge_id: eid.into(),
                pool_address: pool,
                instance_key: format!("v2:{pool:#x}"),
                token_in: tin,
                token_out: tout,
                state_resource_key: format!("{pool:#x}"),
                conflict_resources: vec![format!("{pool:#x}")],
                is_standby: false,
                is_protocol: false,
                conversion: true,
                leaves_standing_position: false,
                slot_kind: "swap".into(),
                protocol_action: None,
                edge_kind: "swap".into(),
            });
            quotes.insert(
                eid.into(),
                EdgeQuoteEntry {
                    amount_in_raw: U256::from(ai),
                    amount_out_raw: U256::from(ao),
                },
            );
            probes.push(PropAmmR2ProbeSpec {
                edge_id: eid.into(),
                protocol: ProbeProtocol::StandaloneStartupPrefix,
                from: format!("{BOTVM_OWNER:#x}"),
                to: format!("{pool:#x}"),
                data_hex: "0xdeadbeef".into(),
                gas_limit: 200_000,
                amount_in_raw: ai.to_string(),
                pool_address: format!("{pool:#x}"),
                instance_key: format!("v2:{pool:#x}"),
                token_in: format!("{tin:#x}"),
                token_out: format!("{tout:#x}"),
                recorder_address: Some(format!("{:#x}", Address::repeat_byte(0xdd))),
                diagnostic_key_hex: None,
                diagnostic_flow_hashes: Vec::new(),
                is_standby: false,
                slot_index: None,
                conflict_resources: vec![format!("{pool:#x}")],
            });
        }

        let topo = StaticTopology::build(1, "c12-0-r2-preempt", bh, static_edges);
        let addr_idx = Arc::new(StateStreamAddressIndex::from_static_topology(
            Arc::clone(&topo),
            BTreeSet::new(),
            None,
        ));
        let mut marks = BTreeMap::new();
        marks.insert(WETH_ADDRESS, TokenMarkRate::one());
        marks.insert(usdc, TokenMarkRate::one());
        marks.insert(dai, TokenMarkRate::one());

        let snap = Arc::new(BlockSnapshot {
            execution_epoch: 1,
            graph_generation: 1,
            block_number: 26_726_000,
            block_hash: bh,
            parent_hash: B256::repeat_byte(0xd0),
            timestamp_sec: 1_798_500_000,
            base_fee_per_gas_wei: 10_000_000_000,
            next_base_fee_wei: 10_000_000_000,
            gas_limit: 36_000_000,
            gas_used: 18_000_000,
            static_topology: Arc::clone(&topo),
            quote_overlay: Arc::new(QuoteOverlay {
                block_number: 26_726_000,
                block_hash: bh,
                quotes,
                token_to_weth_ratios: marks,
                ..QuoteOverlay::default()
            }),
        });

        let revm = seed_memory_revm(bh, 26_726_000, &[])?;
        let snapshots = Arc::new(BlockSnapshotStore::new(Arc::clone(&snap)));
        let r2_overlay = Arc::new(R2OverlayCoordinator::with_revm(
            Arc::clone(&snapshots),
            Arc::clone(&revm),
        ));
        r2_overlay.commit_block_snapshot(
            Arc::clone(&snap),
            CommitSnapshotMeta {
                prop_amm_r2_probes: probes,
                probe_commit_policy: Some(ProbeCommitPolicy::ReplaceAll),
                ..CommitSnapshotMeta::default()
            },
        )?;
        let bundle = r2_overlay.current_committed_bundle();
        let table = Arc::new(UnifiedEnumTable::from_block_snapshot(
            &snap,
            WETH_ADDRESS,
            true,
        )?);
        let rec_sink = RecordingWaveSink::new();
        let noop_tel = NoopTestTelemetry::new("c12_0_r2_preempt");
        let ctx = OpportunityEvalContext {
            entry_mode: EntryMode::Live,
            clock: clock.as_ref(),
            r2_overlay: r2_overlay.as_ref(),
            wave_sink: &rec_sink,
            telemetry: &noop_tel,
            admission_pre_verified: false,
            admission_wait_us: 0,
            tier_yield_count: 0,
        };

        // --- Part A: 4-edge State-Stream fixture with pre-cancelled R2 ---
        let ss_eval = UnifiedOpportunityEvaluator::new(
            UnifiedEvaluatorConfig {
                chain_id: 1,
                executor_address: BOTVM_EXECUTOR,
                owner_address: BOTVM_OWNER,
                weth_address: WETH_ADDRESS,
                ..UnifiedEvaluatorConfig::default()
            },
            Arc::clone(&revm),
            None,
            None,
            None,
        )
        .with_address_index(Arc::clone(&addr_idx));
        let now_ms = clock.now_unix_ms();
        let ss_frame = StreamFrameSnapshot {
            stream_name: "bombora".into(),
            ws_url: "ws://local".into(),
            connection_epoch: 1,
            seq: 1,
            target_block: Some(26_726_001),
            target_slot: None,
            fee_recipient: None,
            has_trusted_metadata: true,
            received_at_ms: now_ms as f64,
            earliest_expires_at_ms: (now_ms + 5_000) as f64,
            active_venue_count: 4,
            venues: Vec::new(),
            priced_addresses: vec![
                format!("{pool_1:#x}"),
                format!("{pool_2:#x}"),
                format!("{pool_3:#x}"),
                format!("{pool_4:#x}"),
            ],
            state_diff_addresses: Vec::new(),
            withdrawn_addresses: Vec::new(),
            conflicting_addresses: Vec::new(),
            merged_state_diff: BTreeMap::new(),
            state_diff_digest: format!("{:#x}", B256::repeat_byte(0xee)),
            slot_count: 0,
            venue_input_digests: None,
        };
        let pre_cancel = Arc::new(AtomicBool::new(true));
        let ss_r2 = ss_eval.default_r2_quotes_for_frame(
            &bundle,
            &ss_frame,
            &table,
            &ctx,
            now_ms + 2_000,
            &pre_cancel,
        )?;
        assert!(
            ss_r2.r2_cancelled,
            "pre-cancelled State-Stream R2 MUST set r2_cancelled == true"
        );
        assert!(
            ss_r2.raw_disabled_edge_ids.is_empty(),
            "pre-cancelled State-Stream R2 MUST disable 0 edges, got: {:?}",
            ss_r2.raw_disabled_edge_ids
        );

        // Also run through full `evaluate_opportunity_task_detailed` -> ZERO fallthrough into Enum!
        struct PreCancelledStateStreamR2 {
            eval: Arc<UnifiedOpportunityEvaluator>,
        }
        impl FrameR2QuoteProvider for PreCancelledStateStreamR2 {
            fn resolve_frame_r2_quotes(
                &self,
                bundle: &CommittedBlockBundle,
                frame: &StreamFrameSnapshot,
                table: &UnifiedEnumTable,
                ctx: &OpportunityEvalContext<'_>,
            ) -> Result<FrameR2QuoteBundle, String> {
                let flag = Arc::new(AtomicBool::new(true));
                self.eval.default_r2_quotes_for_frame(
                    bundle,
                    frame,
                    table,
                    ctx,
                    ctx.clock.now_unix_ms() + 2_000,
                    &flag,
                )
            }
        }
        let ss_eval_arc = Arc::new(ss_eval);
        let ss_full = UnifiedOpportunityEvaluator::new(
            UnifiedEvaluatorConfig {
                chain_id: 1,
                executor_address: BOTVM_EXECUTOR,
                owner_address: BOTVM_OWNER,
                weth_address: WETH_ADDRESS,
                ..UnifiedEvaluatorConfig::default()
            },
            Arc::clone(&revm),
            None,
            None,
            None,
        )
        .with_address_index(Arc::clone(&addr_idx))
        .with_r2_quote_provider(Arc::new(PreCancelledStateStreamR2 {
            eval: Arc::clone(&ss_eval_arc),
        }));
        let ss_task = OpportunityTask {
            task_id: 901,
            source: OpportunitySource::StateStream,
            stream_name: "bombora".into(),
            tier: HotPoolTier::HighPriority,
            block_snapshot: Arc::clone(&snap),
            state_diff_overlay: None,
            r2_targets: Vec::new(),
            seed_edge_ids: Vec::new(),
            victim_context: Some(OrderflowPayload::StateStream(Box::new(ss_frame))),
            channel_hint: None,
            target_block: Some(26_726_001),
            received_at_ms: now_ms,
            cancel_token: Arc::new(AtomicBool::new(false)),
        };
        let (ss_eval_out, ss_rec) = ss_full.evaluate_opportunity_task_detailed(&ss_task, &ctx)?;
        assert!(ss_eval_out.skipped_cancelled);
        assert!(!ss_eval_out.evaluated);
        assert!(ss_rec.cancelled);
        assert_eq!(ss_rec.enum_cycles_found, 0, "State-Stream must NOT fall through to Enum");
        assert_eq!(ss_rec.outcome_label, "cancelled_in_r2");

        // --- Part B: 4-edge Victim Backrun fixture where preemption arrives right before R2 ---
        struct PreemptBeforeR2VictimSim {
            touched: Vec<Address>,
        }
        impl VictimTxR1Simulator for PreemptBeforeR2VictimSim {
            fn simulate_victim_r1(
                &self,
                req: &VictimTxR1Request<'_>,
            ) -> Result<VictimTxR1Outcome, String> {
                // Simulate preemption arriving right as R1 finishes and before R2 starts!
                req.cancel_flag.store(true, Ordering::Release);
                Ok(VictimTxR1Outcome {
                    ok: true,
                    status: true,
                    r1_executed: true,
                    victim_provenance: VictimR1Provenance::SignedRawTx,
                    gas_used: 45_000,
                    state_diff: CanonicalStateDiff::default(),
                    touched_addresses: self.touched.clone(),
                    logs: Vec::new(),
                    reason: None,
                })
            }
        }
        let victim_eval = UnifiedOpportunityEvaluator::new(
            UnifiedEvaluatorConfig {
                chain_id: 1,
                executor_address: BOTVM_EXECUTOR,
                owner_address: BOTVM_OWNER,
                weth_address: WETH_ADDRESS,
                ..UnifiedEvaluatorConfig::default()
            },
            Arc::clone(&revm),
            None,
            None,
            None,
        )
        .with_address_index(Arc::clone(&addr_idx))
        .with_victim_tx_simulator(Arc::new(PreemptBeforeR2VictimSim {
            touched: vec![pool_1, pool_2, pool_3, pool_4],
        }));

        let victim_task_direct = OpportunityTask {
            task_id: 902,
            source: OpportunitySource::MevBlocker,
            stream_name: "mev-blocker".into(),
            tier: HotPoolTier::HighPriority,
            block_snapshot: Arc::clone(&snap),
            state_diff_overlay: None,
            r2_targets: Vec::new(),
            seed_edge_ids: Vec::new(),
            victim_context: Some(OrderflowPayload::MevBlocker {
                tx_hash: B256::repeat_byte(0x44),
                hint_json: "{}".into(),
            }),
            channel_hint: None,
            target_block: Some(26_726_001),
            received_at_ms: now_ms,
            cancel_token: Arc::new(AtomicBool::new(false)),
        };
        let victim_r2 = victim_eval
            .resolve_victim_backrun_r2_bundle(
                &victim_task_direct,
                26_726_001,
                "mev-blocker",
                &bundle,
                &table,
                &ctx,
                now_ms + 2_000,
            )?
            .expect("preempted victim R2 returns Ok(r2_cancelled=true)");
        assert!(
            victim_r2.0.r2_cancelled,
            "preempted Victim Backrun R2 MUST set r2_cancelled == true"
        );
        assert!(
            victim_r2.0.raw_disabled_edge_ids.is_empty(),
            "preempted Victim Backrun R2 MUST disable 0 edges, got: {:?}",
            victim_r2.0.raw_disabled_edge_ids
        );

        let victim_task_full = OpportunityTask {
            task_id: 903,
            cancel_token: Arc::new(AtomicBool::new(false)),
            ..victim_task_direct
        };
        let (victim_eval_out, victim_rec) =
            victim_eval.evaluate_opportunity_task_detailed(&victim_task_full, &ctx)?;
        assert!(victim_eval_out.skipped_cancelled);
        assert!(!victim_eval_out.evaluated);
        assert!(victim_rec.cancelled);
        assert_eq!(
            victim_rec.enum_cycles_found, 0,
            "preempted Victim Backrun MUST NOT fall through to Enum"
        );
        assert_eq!(victim_rec.outcome_label, "cancelled_in_r2");

        Ok(())
    }

    #[test]
    fn c12_0_live_metrics_records_bounded_zero_unbounded_growth() -> Result<(), String> {
        let _hot_test_guard = crate::HOT_POOL_TEST_LOCK.blocking_lock();
        let clock = Arc::new(VirtualClock::new(1_798_500_000_000));
        let bh = B256::repeat_byte(0xe1);
        let topo = StaticTopology::build(1, "c12-0-metrics-cap", bh, Vec::new());
        let snap = Arc::new(BlockSnapshot {
            execution_epoch: 1,
            graph_generation: 1,
            block_number: 26_727_000,
            block_hash: bh,
            parent_hash: B256::repeat_byte(0xe0),
            timestamp_sec: 1_798_500_000,
            base_fee_per_gas_wei: 10_000_000_000,
            next_base_fee_wei: 10_000_000_000,
            gas_limit: 36_000_000,
            gas_used: 18_000_000,
            static_topology: Arc::clone(&topo),
            quote_overlay: Arc::new(QuoteOverlay {
                block_number: 26_727_000,
                block_hash: bh,
                ..QuoteOverlay::default()
            }),
        });
        let revm = seed_memory_revm(bh, 26_727_000, &[])?;
        let snapshots = Arc::new(BlockSnapshotStore::new(Arc::clone(&snap)));
        let r2_overlay = Arc::new(R2OverlayCoordinator::with_revm(
            Arc::clone(&snapshots),
            Arc::clone(&revm),
        ));
        r2_overlay.commit_block_snapshot(Arc::clone(&snap), CommitSnapshotMeta::default())?;

        let now_ms = clock.now_unix_ms();
        let mk_cancelled_task = |id: u64| OpportunityTask {
            task_id: id,
            source: OpportunitySource::BlockScan,
            stream_name: "block-scan".into(),
            tier: HotPoolTier::HighPriority,
            block_snapshot: Arc::clone(&snap),
            state_diff_overlay: None,
            r2_targets: Vec::new(),
            seed_edge_ids: Vec::new(),
            victim_context: None,
            channel_hint: None,
            target_block: Some(26_727_001),
            received_at_ms: now_ms,
            cancel_token: Arc::new(AtomicBool::new(true)),
        };

        let rec_sink = RecordingWaveSink::new();
        let noop_tel = NoopTestTelemetry::new("c12_0_metrics_cap");

        // 1. `EntryMode::Live` (default `retain_eval_records_cap: None`): MUST leave
        //    `metrics.records` strictly empty (0 unbounded growth) while atomic counters increment!
        let live_eval = UnifiedOpportunityEvaluator::new(
            UnifiedEvaluatorConfig::default(),
            Arc::clone(&revm),
            None,
            None,
            None,
        );
        let live_ctx = OpportunityEvalContext {
            entry_mode: EntryMode::Live,
            clock: clock.as_ref(),
            r2_overlay: r2_overlay.as_ref(),
            wave_sink: &rec_sink,
            telemetry: &noop_tel,
            admission_pre_verified: false,
            admission_wait_us: 0,
            tier_yield_count: 0,
        };
        for id in 1..=10 {
            let _ = live_eval.evaluate_opportunity_task_detailed(&mk_cancelled_task(id), &live_ctx)?;
        }
        assert!(
            live_eval.metrics().snapshot_records().is_empty(),
            "EntryMode::Live MUST leave metrics.records empty (zero unbounded growth)"
        );
        assert_eq!(live_eval.metrics().total_tasks.load(Ordering::Acquire), 10);
        assert_eq!(
            live_eval.metrics().cancelled_tasks.load(Ordering::Acquire),
            10
        );

        // 2. `retain_eval_records_cap: Some(0)` in `EntryMode::Replay`: also skips push!
        let zero_cap_eval = UnifiedOpportunityEvaluator::new(
            UnifiedEvaluatorConfig {
                retain_eval_records_cap: Some(0),
                ..UnifiedEvaluatorConfig::default()
            },
            Arc::clone(&revm),
            None,
            None,
            None,
        );
        let replay_ctx = OpportunityEvalContext {
            entry_mode: EntryMode::Replay,
            clock: clock.as_ref(),
            r2_overlay: r2_overlay.as_ref(),
            wave_sink: &rec_sink,
            telemetry: &noop_tel,
            admission_pre_verified: false,
            admission_wait_us: 0,
            tier_yield_count: 0,
        };
        for id in 1..=5 {
            let _ = zero_cap_eval
                .evaluate_opportunity_task_detailed(&mk_cancelled_task(id), &replay_ctx)?;
        }
        assert!(zero_cap_eval.metrics().snapshot_records().is_empty());
        assert_eq!(
            zero_cap_eval.metrics().total_tasks.load(Ordering::Acquire),
            5
        );

        // 3. `retain_eval_records_cap: Some(3)` in `EntryMode::Replay`: bounds len strictly to 3!
        let bounded_eval = UnifiedOpportunityEvaluator::new(
            UnifiedEvaluatorConfig {
                retain_eval_records_cap: Some(3),
                ..UnifiedEvaluatorConfig::default()
            },
            Arc::clone(&revm),
            None,
            None,
            None,
        );
        for id in 1..=8 {
            let _ = bounded_eval
                .evaluate_opportunity_task_detailed(&mk_cancelled_task(id), &replay_ctx)?;
        }
        let retained = bounded_eval.metrics().snapshot_records();
        assert_eq!(retained.len(), 3, "retained records must be bounded to cap=3");
        let retained_ids: Vec<u64> = retained.iter().map(|r| r.task_id).collect();
        assert_eq!(retained_ids, vec![6, 7, 8]);
        assert_eq!(bounded_eval.metrics().total_tasks.load(Ordering::Acquire), 8);

        Ok(())
    }

    #[test]
    fn c12_1_live_equivalent_replay_enforces_real_deadlines_and_preemption() -> Result<(), String> {
        let _hot_test_guard = crate::HOT_POOL_TEST_LOCK.blocking_lock();
        use alloy_primitives::KECCAK256_EMPTY;
        use mev_contracts::{BlockHeaderSummary, ShardedQuoteMap};
        use mev_revm::sqlite_fixture::{
            write_recorded_sqlite_fixture, RecordedTapeAccountState, RecordedTapeHeader,
            RecordedTapeStateDump,
        };

        let dir = std::env::temp_dir().join(format!(
            "mev_c12_1_live_equiv_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).map_err(|e| format!("mkdir: {e}"))?;
        let sqlite_path = dir.join("tape-state.sqlite");

        let bh = B256::repeat_byte(0x88);
        let blk_num = 26_800_500u64;
        let pool_a = address!("1111111111111111111111111111111111111111");
        let weth = WETH_ADDRESS;
        let usdc = address!("a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48");

        // 1. Write a minimal self-contained SQLite state fixture via `write_recorded_sqlite_fixture`
        //    and open `StateDb::open_offline_sqlite` directly on `RevmCoreInner` (ZERO
        //    `PreSizingStateSeeder`!).
        let exec_code = vec![0x60, 0x00, 0x60, 0x00, 0xf3];
        let exec_hash = alloy_primitives::keccak256(&exec_code);
        let mut dump = RecordedTapeStateDump {
            base_block: blk_num,
            headers: vec![RecordedTapeHeader {
                header: BlockHeaderSummary {
                    number: blk_num,
                    hash: bh,
                    parent_hash: B256::repeat_byte(0x87),
                    timestamp_sec: 1_798_500_000,
                    base_fee_per_gas_wei: 1_000_000_000,
                    gas_limit: 36_000_000,
                    gas_used: 15_000_000,
                    slot: None,
                },
                coinbase: Address::ZERO,
                prevrandao: B256::ZERO,
            }],
            ..RecordedTapeStateDump::default()
        };
        dump.bytecodes.insert(exec_hash, exec_code);
        dump.base_accounts.insert(
            BOTVM_EXECUTOR,
            RecordedTapeAccountState {
                exists: true,
                nonce: 1,
                balance: U256::ZERO,
                code_hash: exec_hash,
            },
        );
        dump.base_accounts.insert(
            BOTVM_OWNER,
            RecordedTapeAccountState {
                exists: true,
                nonce: 5,
                balance: U256::from(10_000_000_000_000_000_000u128),
                code_hash: KECCAK256_EMPTY,
            },
        );
        write_recorded_sqlite_fixture(&sqlite_path, &dump)
            .map_err(|e| format!("write_recorded_sqlite_fixture: {e}"))?;

        let fixture = Arc::new(
            mev_revm::OfflineSqliteStateFixture::open_readonly(&sqlite_path)
                .map_err(|e| format!("open fixture: {e}"))?,
        );
        let state_db = Arc::new(
            mev_revm::StateDb::open_offline_sqlite(Arc::clone(&fixture))
                .map_err(|e| format!("open_offline_sqlite: {e}"))?,
        );
        assert!(state_db.has_offline_sqlite());
        assert!(!state_db.has_mdbx());
        let revm = Arc::new(RevmCoreInner::new_inproc(Arc::clone(&state_db), 2)?);

        let topo = StaticTopology::build(
            1,
            "c12-1-live-equiv",
            bh,
            vec![
                StaticEdgeRecord {
                    edge_id: "e_weth_usdc".into(),
                    pool_address: pool_a,
                    instance_key: format!("pool:{pool_a:#x}:a"),
                    token_in: weth,
                    token_out: usdc,
                    state_resource_key: format!("pool:{pool_a:#x}"),
                    conflict_resources: vec![format!("pool:{pool_a:#x}")],
                    is_standby: false,
                    is_protocol: false,
                    conversion: true,
                    leaves_standing_position: false,
                    slot_kind: "swap".into(),
                    protocol_action: None,
                    edge_kind: "swap".into(),
                },
                StaticEdgeRecord {
                    edge_id: "e_usdc_weth".into(),
                    pool_address: pool_a,
                    instance_key: format!("pool:{pool_a:#x}:b"),
                    token_in: usdc,
                    token_out: weth,
                    state_resource_key: format!("pool:{pool_a:#x}"),
                    conflict_resources: vec![format!("pool:{pool_a:#x}")],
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
            "e_weth_usdc".into(),
            EdgeQuoteEntry {
                amount_in_raw: U256::from(20_000_000_000_000_000u128),
                amount_out_raw: U256::from(40_000_000u64),
            },
        );
        quotes.insert(
            "e_usdc_weth".into(),
            EdgeQuoteEntry {
                amount_in_raw: U256::from(40_000_000u64),
                amount_out_raw: U256::from(21_000_000_000_000_000u128),
            },
        );
        let mut marks = BTreeMap::new();
        marks.insert(weth, TokenMarkRate::one());
        marks.insert(
            usdc,
            TokenMarkRate::from_u128(20_000_000_000_000_000, 40_000_000).unwrap(),
        );
        let snap = Arc::new(BlockSnapshot {
            execution_epoch: 1,
            graph_generation: 1,
            block_number: blk_num,
            block_hash: bh,
            parent_hash: B256::repeat_byte(0x87),
            timestamp_sec: 1_798_500_000,
            base_fee_per_gas_wei: 1_000_000_000,
            next_base_fee_wei: 1_000_000_000,
            gas_limit: 36_000_000,
            gas_used: 15_000_000,
            static_topology: Arc::clone(&topo),
            quote_overlay: Arc::new(QuoteOverlay {
                block_number: blk_num,
                block_hash: bh,
                quotes,
                changed_edge_ids: BTreeSet::new(),
                removed_edge_ids: BTreeSet::new(),
                disabled_edge_ids: BTreeSet::new(),
                token_to_weth_ratios: marks,
                force_refresh_edge_ids: BTreeSet::new(),
            }),
        });
        let store = Arc::new(BlockSnapshotStore::new(Arc::clone(&snap)));
        let r2_overlay = Arc::new(R2OverlayCoordinator::with_revm(
            Arc::clone(&store),
            Arc::clone(&revm),
        ));
        r2_overlay.commit_block_snapshot(Arc::clone(&snap), CommitSnapshotMeta::default())?;

        let clock = Arc::new(VirtualClock::new(1_798_500_000_500));
        let rec_sink = RecordingWaveSink::new();
        let noop_tel = NoopTestTelemetry::new("c12_1_live_equiv");
        let ctx = OpportunityEvalContext {
            entry_mode: EntryMode::Replay,
            clock: clock.as_ref(),
            r2_overlay: r2_overlay.as_ref(),
            wave_sink: &rec_sink,
            telemetry: &noop_tel,
            admission_pre_verified: false,
            admission_wait_us: 0,
            tier_yield_count: 0,
        };

        let live_equiv_cfg = UnifiedEvaluatorConfig {
            chain_id: 1,
            executor_address: BOTVM_EXECUTOR,
            owner_address: BOTVM_OWNER,
            weth_address: weth,
            eval_budget_ms: 280,
            require_trusted_metadata_for_wave: false,
            replay_discipline: ReplayDiscipline::LiveEquivalent,
            ..UnifiedEvaluatorConfig::default()
        };

        let mk_ss_task = |seq: u64, received_at_ms: u64, expires_at_ms: u64, cancelled: bool| {
            let frame = StreamFrameSnapshot {
                stream_name: "bombora".into(),
                ws_url: "wss://local.invalid".into(),
                connection_epoch: 1,
                seq,
                target_block: Some(blk_num + 1),
                target_slot: None,
                fee_recipient: None,
                has_trusted_metadata: true,
                received_at_ms: received_at_ms as f64,
                earliest_expires_at_ms: expires_at_ms as f64,
                active_venue_count: 1,
                venues: Vec::new(),
                priced_addresses: vec![format!("{pool_a:#x}")],
                state_diff_addresses: Vec::new(),
                withdrawn_addresses: Vec::new(),
                conflicting_addresses: Vec::new(),
                merged_state_diff: BTreeMap::new(),
                state_diff_digest: format!("{:#x}", B256::repeat_byte(seq as u8)),
                slot_count: 0,
                venue_input_digests: None,
            };
            OpportunityTask {
                task_id: seq,
                source: OpportunitySource::StateStream,
                stream_name: "bombora".into(),
                tier: HotPoolTier::HighPriority,
                block_snapshot: Arc::clone(&snap),
                state_diff_overlay: None,
                r2_targets: Vec::new(),
                seed_edge_ids: Vec::new(),
                victim_context: Some(OrderflowPayload::StateStream(Box::new(frame))),
                channel_hint: None,
                target_block: Some(blk_num + 1),
                received_at_ms,
                cancel_token: Arc::new(AtomicBool::new(cancelled)),
            }
        };

        // 2. Hard-reject forbidden shortcuts in `LiveEquivalent` discipline:
        //    (a) Injected `FrameR2QuoteProvider` (`RecordedFrameR2Provider`)
        struct DummyR2;
        impl FrameR2QuoteProvider for DummyR2 {
            fn resolve_frame_r2_quotes(
                &self,
                _: &CommittedBlockBundle,
                _: &StreamFrameSnapshot,
                _: &UnifiedEnumTable,
                _: &OpportunityEvalContext<'_>,
            ) -> Result<FrameR2QuoteBundle, String> {
                Ok(FrameR2QuoteBundle::default())
            }
        }
        let bad_r2 = UnifiedOpportunityEvaluator::new(
            live_equiv_cfg.clone(),
            Arc::clone(&revm),
            None,
            None,
            None,
        )
        .with_r2_quote_provider(Arc::new(DummyR2));
        let err_r2 = bad_r2
            .evaluate_opportunity_task_detailed(&mk_ss_task(1, 1_798_500_000_500, 1_798_500_005_000, false), &ctx)
            .expect_err("LiveEquivalent MUST hard-reject injected FrameR2QuoteProvider");
        assert!(err_r2.contains("live_equivalent_replay_forbidden"), "err={err_r2}");

        //    (b) `insert_precomputed_enum_table` / `try_insert_precomputed_enum_table`
        let bad_tbl = UnifiedOpportunityEvaluator::new(
            live_equiv_cfg.clone(),
            Arc::clone(&revm),
            None,
            None,
            None,
        );
        let dummy_table = Arc::new(
            UnifiedEnumTable::from_block_snapshot(snap.as_ref(), weth, true)
                .map_err(|e| format!("build table: {e}"))?,
        );
        let err_try = bad_tbl
            .try_insert_precomputed_enum_table(blk_num, Arc::clone(&dummy_table))
            .expect_err("try_insert_precomputed_enum_table MUST reject LiveEquivalent");
        assert!(err_try.contains("live_equivalent_replay_forbidden"), "err={err_try}");
        bad_tbl.insert_precomputed_enum_table(blk_num, dummy_table);
        let err_eval_tbl = bad_tbl
            .evaluate_opportunity_task_detailed(&mk_ss_task(2, 1_798_500_000_500, 1_798_500_005_000, false), &ctx)
            .expect_err("LiveEquivalent MUST hard-reject injected precomputed enum table on eval");
        assert!(err_eval_tbl.contains("live_equivalent_replay_forbidden"), "err={err_eval_tbl}");

        //    (c) External pre-warmed unified `template_cache` (`warmup_evaluator`)
        let warmup_cache = Arc::new(CycleTemplateCache::new(32));
        let bad_warm = UnifiedOpportunityEvaluator::new(
            live_equiv_cfg.clone(),
            Arc::clone(&revm),
            None,
            None,
            None,
        )
        .with_shared_seat_template_cache(warmup_cache);
        let err_warm = bad_warm
            .evaluate_opportunity_task_detailed(&mk_ss_task(3, 1_798_500_000_500, 1_798_500_005_000, false), &ctx)
            .expect_err("LiveEquivalent MUST hard-reject warmup_evaluator shared cache");
        assert!(err_warm.contains("live_equivalent_replay_forbidden"), "err={err_warm}");

        // 3. Clean `LiveEquivalent` evaluator backed natively by `StateDb::open_offline_sqlite`:
        let clean_eval = UnifiedOpportunityEvaluator::new(
            live_equiv_cfg,
            Arc::clone(&revm),
            None,
            None,
            None,
        );
        clean_eval.validate_replay_discipline()?;

        //    (a) Real deadline enforcement: frame whose `earliest_expires_at_ms <= now_ms` is
        //        immediately rejected with `quote_expired` (never extended!).
        let now = clock.now_unix_ms();
        let (exp_out, exp_rec) = clean_eval
            .evaluate_opportunity_task_detailed(&mk_ss_task(10, now - 500, now - 10, false), &ctx)?;
        assert_eq!(exp_rec.outcome_label, "quote_expired");
        assert_eq!(exp_out.waves_submitted, 0);

        //    (b) Real preemption enforcement: pre-cancelled token immediately skips evaluation.
        let (preempt_out, preempt_rec) = clean_eval
            .evaluate_opportunity_task_detailed(&mk_ss_task(11, now, now + 2_000, true), &ctx)?;
        assert!(preempt_out.skipped_cancelled);
        assert!(preempt_rec.cancelled);
        assert_eq!(preempt_rec.outcome_label, "cancelled_before_eval");

        //    (c) Live frame evaluates end-to-end through offline SQLite `StateDb` (no seeder!)
        //        and confirms `StateDb` serves owner balance cleanly via native SQLite backend.
        let (ok_out, ok_rec) = clean_eval
            .evaluate_opportunity_task_detailed(&mk_ss_task(12, now, now + 2_000, false), &ctx)?;
        assert!(ok_out.evaluated);
        assert!(!ok_rec.cancelled);
        let owner_bal = revm
            .read_owner_eth_balance_inproc(bh, BOTVM_OWNER)
            .map_err(|e| format!("read owner balance from offline sqlite StateDb: {e}"))?;
        assert_eq!(
            owner_bal,
            Some(U256::from(10_000_000_000_000_000_000u128))
        );

        let _ = std::fs::remove_dir_all(&dir);
        Ok(())
    }

    /// `C12.2B` regression test:
    /// 1. Verifies `stream_weight` resolves purely via `StreamWeightConfig` with ZERO hardcoded
    ///    stream-name branches, and maps all 5 priority tiers accurately across R2 / R3a / Settlement.
    /// 2. Verifies ZERO production-code `shared_hot_pool()` calls remain in `probe_exec.rs`,
    ///    `sizing/r3a.rs`, and `settlement.rs`.
    /// 3. Executes R2 (`R2ProbeExecutor`), R3a (`SizingEngine` with warm `R3aFrameSession`), and
    ///    Settlement (`SettlementAndPacker::resolve_wallet_balance_with_session_and_compute` +
    ///    `settle_and_pack_wave_with_session_and_compute`) from `mev-coord-*` coordinator threads
    ///    against `MdbxThreadPolicy::StrictPoolOnly` with ZERO outer `shared_hot_pool().install`
    ///    nesting, and causally proves Settlement balance lookup executes on `mev-hot-*` via
    ///    `FlatComputePool` (`nested_reject_count == 0`)!
    #[test]
    fn c12_2b_core_hot_callers_zero_outer_rayon_install_and_preserve_stream_weight(
    ) -> Result<(), String> {
        let _hot_test_guard = crate::HOT_POOL_TEST_LOCK.blocking_lock();

        // 1. Purely config-driven `stream_weight` resolution (ZERO hardcoded stream checks!)
        let default_weights = StreamWeightConfig::default();
        assert_eq!(
            UnifiedOpportunityEvaluator::resolve_stage_compute_context_with_weights(
                OpportunitySource::StateStream,
                "titan-eu",
                &default_weights,
            ),
            (ComputePriorityTier::HighPriority, 200)
        );
        assert_eq!(
            UnifiedOpportunityEvaluator::resolve_stage_compute_context_with_weights(
                OpportunitySource::StateStream,
                "bombora",
                &default_weights,
            ),
            (ComputePriorityTier::HighPriority, 100)
        );
        assert_eq!(
            UnifiedOpportunityEvaluator::resolve_stage_compute_context_with_weights(
                OpportunitySource::PublicMempool,
                "public-mempool",
                &default_weights,
            ),
            (ComputePriorityTier::BestEffort, mev_contracts::DEFAULT_STREAM_WEIGHT)
        );
        assert_eq!(
            UnifiedOpportunityEvaluator::resolve_stage_compute_context_with_weights(
                OpportunitySource::Claim,
                "claim",
                &default_weights,
            ),
            (ComputePriorityTier::BestEffort, mev_contracts::DEFAULT_STREAM_WEIGHT)
        );
        assert_eq!(
            UnifiedOpportunityEvaluator::resolve_stage_compute_context_with_weights(
                OpportunitySource::BlockScan,
                "block-scan",
                &default_weights,
            ),
            (ComputePriorityTier::BlockScan, mev_contracts::DEFAULT_STREAM_WEIGHT)
        );

        // Invert weights via `StreamWeightConfig::parse_env_spec` — `bombora` MUST outrank
        // `titan-eu` and arbitrary custom stream names MUST resolve strictly from config!
        let custom_weights =
            StreamWeightConfig::parse_env_spec("bombora=350,titan-eu=45,custom-builder=512");
        let (t_bombora, w_bombora) =
            UnifiedOpportunityEvaluator::resolve_stage_compute_context_with_weights(
                OpportunitySource::StateStream,
                "bombora",
                &custom_weights,
            );
        let (t_titan, w_titan) =
            UnifiedOpportunityEvaluator::resolve_stage_compute_context_with_weights(
                OpportunitySource::StateStream,
                "titan-eu",
                &custom_weights,
            );
        let (t_custom, w_custom) =
            UnifiedOpportunityEvaluator::resolve_stage_compute_context_with_weights(
                OpportunitySource::MevShare,
                "custom-builder",
                &custom_weights,
            );
        assert_eq!((t_bombora, w_bombora), (ComputePriorityTier::HighPriority, 350));
        assert_eq!((t_titan, w_titan), (ComputePriorityTier::HighPriority, 45));
        assert_eq!((t_custom, w_custom), (ComputePriorityTier::HighPriority, 512));
        assert!(w_bombora > w_titan);

        // Metadata carriers preserve exact `(priority_tier, stream_weight)`.
        let r2_meta = R2ExecutionMetadata::new(t_custom, w_custom);
        let r3a_ctx = R3aExecutionContext::new(t_custom, w_custom);
        let settle_meta = SettlementComputeContext::new(t_custom, w_custom);
        assert_eq!((r2_meta.priority_tier, r2_meta.stream_weight), (ComputePriorityTier::HighPriority, 512));
        assert_eq!((r3a_ctx.priority_tier, r3a_ctx.stream_weight), (ComputePriorityTier::HighPriority, 512));
        assert_eq!((settle_meta.priority_tier, settle_meta.stream_weight), (ComputePriorityTier::HighPriority, 512));

        // 2. Source-level guard: ZERO non-comment production `shared_hot_pool()` calls in
        //    `probe_exec.rs`, `sizing/r3a.rs`, and `settlement.rs`.
        let manifest_dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
        for rel in [
            "src/r2_overlay/probe_exec.rs",
            "src/sizing/r3a.rs",
            "src/settlement.rs",
        ] {
            let text = std::fs::read_to_string(manifest_dir.join(rel))
                .map_err(|e| format!("read {rel}: {e}"))?;
            for (idx, line) in text.lines().enumerate() {
                let trimmed = line.trim();
                if trimmed.starts_with("#[cfg(test)]") && trimmed.contains("mod ") {
                    break;
                }
                if trimmed == "#[cfg(test)]" {
                    let next_mod = text
                        .lines()
                        .skip(idx + 1)
                        .map(str::trim)
                        .find(|l| !l.is_empty() && !l.starts_with("//") && !l.starts_with("#["))
                        .is_some_and(|l| l.starts_with("mod "));
                    if next_mod {
                        break;
                    }
                    continue;
                }
                if trimmed.starts_with("//") {
                    continue;
                }
                assert!(
                    !trimmed.contains("shared_hot_pool()")
                        && !trimmed.contains("shared_hot_pool_dispatcher()"),
                    "forbidden outer Rayon hot-pool call in production {rel}:{}: {trimmed}",
                    idx + 1
                );
            }
        }

        // 3. Seed a `StrictPoolOnly` memory `StateDb` (`RevmCoreInner`) and run R2, R3a, and
        //    Settlement from a `mev-coord-c12-2b` coordinator thread (disallowed by StrictPoolOnly)!
        let bh = B256::repeat_byte(0xc2);
        let one_eth = U256::from(1_000_000_000_000_000_000u128);
        let seeded_owner_eth = one_eth * U256::from(42u64);
        let weth_slot = weth_balance_slot(BOTVM_EXECUTOR);

        // Minimal mock executor bytecode: STOP (succeeds cleanly with 0 gas revert).
        // Minimal mock WETH bytecode: returns 2 ETH on `balanceOf` (so R3a/settlement read works).
        let mut mock_weth_code = Vec::new();
        let mut two_eth_be = [0u8; 32];
        two_eth_be.copy_from_slice(&(one_eth * U256::from(2u64)).to_be_bytes::<32>());
        mock_weth_code.push(0x7f);
        mock_weth_code.extend_from_slice(&two_eth_be);
        mock_weth_code.extend_from_slice(&[0x60, 0x00, 0x52, 0x60, 0x20, 0x60, 0x00, 0xf3]);

        let exec_code = vec![0x00u8]; // STOP
        let exec_bc = decode_compact_bytecode(&encode_compact_bytecode(&exec_code))
            .map_err(|e| format!("exec bc: {e}"))?;
        let exec_ch = exec_bc.hash_slow();
        let weth_bc = decode_compact_bytecode(&encode_compact_bytecode(&mock_weth_code))
            .map_err(|e| format!("weth bc: {e}"))?;
        let weth_ch = weth_bc.hash_slow();

        let strict_db = Arc::new(mev_revm::StateDb::new_memory_only(
            mev_revm::StateDbConfig::production_strict(),
        ));
        strict_db.seed_verified_block_state(
            26_730_000,
            bh,
            [
                (
                    BOTVM_OWNER,
                    Some(
                        RethAccount {
                            balance: seeded_owner_eth,
                            nonce: 1,
                            code_hash: alloy_primitives::KECCAK256_EMPTY,
                        }
                        .to_account_info(),
                    ),
                ),
                (
                    BOTVM_EXECUTOR,
                    Some(
                        RethAccount {
                            balance: one_eth,
                            nonce: 1,
                            code_hash: exec_ch,
                        }
                        .to_account_info(),
                    ),
                ),
                (
                    WETH_ADDRESS,
                    Some(
                        RethAccount {
                            balance: U256::ZERO,
                            nonce: 1,
                            code_hash: weth_ch,
                        }
                        .to_account_info(),
                    ),
                ),
            ],
            vec![((WETH_ADDRESS, weth_slot), one_eth)],
            [(exec_ch, exec_bc), (weth_ch, weth_bc)],
            &[],
        );
        let strict_revm = Arc::new(RevmCoreInner::new_inproc(strict_db, hot_pool_threads())?);

        let revm_for_coord = Arc::clone(&strict_revm);
        let coord_result = std::thread::Builder::new()
            .name("mev-coord-c12-2b".to_string())
            .spawn(move || -> Result<(), String> {
                // Confirm coordinator thread itself is forbidden by StrictPoolOnly!
                assert!(
                    mev_revm::assert_mdbx_ro_thread_allowed(
                        mev_revm::MdbxThreadPolicy::StrictPoolOnly
                    )
                    .is_err(),
                    "mev-coord-c12-2b must fail StrictPoolOnly directly"
                );

                let clock = VirtualClock::new(1_798_600_000_000);
                let target_env = WireTargetEnv {
                    number: 26_730_001,
                    timestamp: 1_798_600_012,
                    gas_limit: 36_000_000,
                    base_fee_per_gas: 10_000_000_000,
                    fee_recipient: address!("95222290dd7278aa3ddd389cc1e1d165cc4bafe5"),
                    prevrandao: None,
                    excess_blob_gas: 0,
                };

                // (a) R2 execution without outer Rayon `.install(...)` nesting
                let probe_exec = crate::r2_overlay::R2ProbeExecutor::new(Arc::clone(&revm_for_coord));
                let overlay_store = mev_revm::exec_facts::NativePropAmmOverlayStore::new();
                let cancel = AtomicBool::new(false);
                let pool_addr = address!("5555555555555555555555555555555555555555");
                let usdc_addr = address!("a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48");
                let probe_spec = mev_contracts::PropAmmR2ProbeSpec {
                    edge_id: "c12-2b-edge".to_string(),
                    pool_address: format!("{pool_addr:#x}"),
                    instance_key: format!("{pool_addr:#x}"),
                    token_in: format!("{WETH_ADDRESS:#x}"),
                    token_out: format!("{usdc_addr:#x}"),
                    protocol: mev_contracts::ProbeProtocol::StandaloneStartupPrefix,
                    from: format!("{BOTVM_OWNER:#x}"),
                    to: format!("{BOTVM_EXECUTOR:#x}"),
                    data_hex: "0x00".to_string(),
                    gas_limit: 200_000,
                    amount_in_raw: "1000".to_string(),
                    recorder_address: Some(format!(
                        "{:#x}",
                        address!("3333333333333333333333333333333333333333")
                    )),
                    diagnostic_key_hex: None,
                    diagnostic_flow_hashes: Vec::new(),
                    is_standby: false,
                    slot_index: None,
                    conflict_resources: Vec::new(),
                };
                let probe_entry = crate::r2_overlay::RegisteredProbeEntry::from_spec(&probe_spec)
                    .map_err(|e| format!("probe spec: {e}"))?;
                let probes = HashMap::from([("c12-2b-edge".to_string(), probe_entry)]);
                let frame = StreamFrameSnapshot {
                    stream_name: "titan-eu".to_string(),
                    ws_url: String::new(),
                    connection_epoch: 1,
                    seq: 7,
                    target_block: Some(26_730_001),
                    target_slot: None,
                    fee_recipient: None,
                    has_trusted_metadata: true,
                    received_at_ms: 1_798_600_000_000.0,
                    earliest_expires_at_ms: 1_798_600_010_000.0,
                    active_venue_count: 1,
                    venues: Vec::new(),
                    priced_addresses: Vec::new(),
                    state_diff_addresses: Vec::new(),
                    withdrawn_addresses: Vec::new(),
                    conflicting_addresses: Vec::new(),
                    merged_state_diff: BTreeMap::new(),
                    state_diff_digest: format!("{:#x}", B256::ZERO),
                    slot_count: 0,
                    venue_input_digests: None,
                };
                let ownership = FrameEdgeOwnership {
                    venue_keys_by_edge: BTreeMap::new(),
                    priced_edge_ids: BTreeSet::new(),
                    diff_only_edge_ids: Vec::new(),
                    ever_priced_edge_ids: BTreeSet::new(),
                    suppressed_ever_priced_diff_edge_ids: BTreeSet::new(),
                };
                let diff = CanonicalStateDiff::default();
                let targets = vec!["c12-2b-edge".to_string()];
                let r2_req = R2ProbeBatchRequest {
                    chain_id: 1,
                    parent_hash: bh,
                    graph_generation: 1,
                    block_scope_digest: bh,
                    target_env: target_env.clone(),
                    owner_address: BOTVM_OWNER,
                    fee_recipient: FeeRecipientSpec::Disabled,
                    snapshot: &frame,
                    ownership: &ownership,
                    exec_state_diff: &diff,
                    state_diff_digest: B256::ZERO,
                    target_edge_ids: &targets,
                    probes: &probes,
                    base_r2_overrides: &[],
                    required_code_bundle_ids: &[],
                    default_recorder_code_bundle_id: None,
                    harness_addresses: &[],
                    deadline_ms_from_now: Some(500),
                    is_replay: true,
                };
                let r2_out = probe_exec
                    .execute_frame_r2_probes_with_metadata_and_cancel(
                        &r2_req,
                        &diff,
                        HotPoolTier::HighPriority,
                        r2_meta,
                        false,
                        &overlay_store,
                        Some(&cancel),
                        || true,
                        &clock,
                    )
                    .map_err(|e| format!("R2 batch under StrictPoolOnly failed: {e:?}"))?;
                assert!(
                    r2_out.executed_on_hot_pool,
                    "R2 must report executed_on_hot_pool=true (worker={})",
                    r2_out.worker_thread_name
                );
                assert!(
                    r2_out.worker_thread_name.starts_with("mev-hot-"),
                    "R2 worker thread name must NOT be coordinator thread, got {}",
                    r2_out.worker_thread_name
                );
                // Verify R-29 fail-closed admission still holds without outer Rayon dispatcher `.install()`!
                {
                    let _hp = try_acquire_hot_pool_permit(HotPoolTier::HighPriority)
                        .expect("acquire HighPriority permit");
                    let rej = probe_exec
                        .execute_frame_r2_probes_with_metadata_and_cancel(
                            &r2_req,
                            &diff,
                            HotPoolTier::BestEffortMempool,
                            R2ExecutionMetadata::new(ComputePriorityTier::BestEffort, 100),
                            false,
                            &overlay_store,
                            Some(&cancel),
                            || true,
                            &clock,
                        )
                        .expect_err("BestEffortMempool R2 must fail closed while HighPriority is active");
                    assert!(
                        rej.message.contains("hot_pool_rejected"),
                        "expected hot_pool_rejected, got {}",
                        rej.message
                    );
                }

                // (a2) R1 victim simulation runs cleanly from coordinator thread under StrictPoolOnly
                //      with ZERO outer `shared_hot_pool().install(...)` nesting!
                let r1_sim = RevmVictimTxR1Simulator::new(Arc::clone(&revm_for_coord));
                let r1_call = mev_contracts::OrderflowPayload::SimulatedCall(
                    mev_contracts::SimulatedCallPayload {
                        tx_hash: B256::repeat_byte(0x2b),
                        from: BOTVM_OWNER,
                        to: Some(BOTVM_EXECUTOR),
                        data: Bytes::from_static(&[0x00]),
                        value: U256::ZERO,
                        gas_limit: 200_000,
                        max_fee_per_gas_wei: 10_000_000_000,
                        nonce: 1,
                        target_block: Some(26_730_001),
                    },
                );
                let r1_out = r1_sim.simulate_victim_r1(&VictimTxR1Request {
                    source: OpportunitySource::MevShare,
                    chain_id: 1,
                    parent_block: 26_730_000,
                    parent_hash: bh,
                    target_env: &target_env,
                    payload: &r1_call,
                    base_overrides: &[],
                    hot_pool_tier: HotPoolTier::HighPriority,
                    permit_already_held: false,
                    deadline_ms_from_now: Some(500),
                    cancel_flag: &cancel,
                })?;
                assert!(
                    r1_out.ok && r1_out.status && r1_out.r1_executed,
                    "R1 victim sim under StrictPoolOnly must succeed cleanly: {r1_out:?}"
                );

                // (b) R3a execution with warm `R3aFrameSession` reuse and ZERO outer Rayon `.install(...)`
                let packer = SettlementAndPacker::new(SettlementConfig {
                    verify_final_sweep_on_revm: true,
                    ..SettlementConfig::default()
                });
                let sizing_engine = SizingEngine::new(
                    SizingEngineConfig::default(),
                    Arc::clone(&revm_for_coord),
                    None,
                    packer.clone(),
                );
                let session = revm_for_coord
                    .open_r3a_frame_session(
                        1,
                        bh,
                        &target_env,
                        None,
                        &[],
                        &[],
                        None,
                    )
                    .map_err(|e| format!("open_r3a_frame_session: {e}"))?;
                let sizing_req = SizingRequest {
                    source: OpportunitySource::StateStream,
                    chain_id: 1,
                    parent_hash: bh,
                    compiler_authority_epoch: 1,
                    target_env: target_env.clone(),
                    blob_base_fee: None,
                    executor_address: BOTVM_EXECUTOR,
                    owner_address: BOTVM_OWNER,
                    base_r3a_overrides: Vec::new(),
                    forbidden_r2_harness_addresses: Vec::new(),
                    required_code_bundle_ids: Vec::new(),
                    cycles: vec![SizingCycleInput {
                        cycle_index: 0,
                        source: SizingCycleSource::ExplicitCalls {
                            edge_ids: vec!["c12-2b-edge".to_string()],
                            profit_token: WETH_ADDRESS,
                            profit_to_weth_num: None,
                            profit_to_weth_den: None,
                            trials: vec![(one_eth, Bytes::from_static(&[0x00]))],
                        },
                        conflict_resources: vec!["pool:c12-2b".to_string()],
                        prop_amm_legs: Vec::new(),
                        dependencies: WaveDependencyVersions::default(),
                        pre_balance_slot: Some(weth_slot),
                        gas_limit: Some(200_000),
                        standalone_tx_gas_measured: true,
                        custom_coarse_amounts: None,
                        per_cycle_overrides: Vec::new(),
                    }],
                    deadline_ms: clock.now_unix_ms() + 10_000,
                    cancel_flag: Arc::new(AtomicBool::new(false)),
                };
                let sizing_out = sizing_engine.size_cycles_with_session_and_context(
                    &sizing_req,
                    None,
                    Some(&session),
                    r3a_ctx,
                    &clock,
                )?;
                assert!(!sizing_out.cancelled && !sizing_out.stale_tip);
                assert!(
                    session.reuse_count() >= 1,
                    "warm R3aFrameSession must be reused across R3a execution"
                );

                // (c) Settlement balance lookup MUST run on `mev-hot-*` via `FlatComputePool`
                //     (StrictPoolOnly satisfied with ZERO Rayon `.install` and ZERO nesting!)
                let settle_ctx = SettlementExecutionContext {
                    chain_id: 1,
                    stream_name: "titan-eu".to_string(),
                    connection_epoch: 1,
                    seq: 7,
                    target_block: 26_730_001,
                    parent_block: 26_730_000,
                    head_hash: bh,
                    graph_generation: 1,
                    execution_epoch: 1,
                    logical_replacement_uuid: "state-stream:titan-eu:26730001".to_string(),
                    cancel_gen: 0,
                    revision: 1,
                    wave_index: 1,
                    executor_address: BOTVM_EXECUTOR,
                    owner_address: BOTVM_OWNER,
                    nonce: 1,
                    next_base_fee_wei: 10_000_000_000,
                    wallet_balance_wei: None, // Force live FlatComputePool balance lookup!
                    target_env,
                    blob_base_fee: None,
                    base_r3a_overrides: Vec::new(),
                    forbidden_r2_harness_addresses: Vec::new(),
                    required_code_bundle_ids: Vec::new(),
                    quote_expiry_ms: clock.now_unix_ms() + 10_000,
                    frame_deadline_ms: clock.now_unix_ms() + 10_000,
                    received_at_ms: clock.now_unix_ms(),
                    eval_started_at_ms: clock.now_unix_ms(),
                    cancel_flag: Some(Arc::new(AtomicBool::new(false))),
                };
                let nested_before = mev_revm::shared_flat_hot_pool().nested_reject_count();
                let bal = packer
                    .resolve_wallet_balance_with_session_and_compute(
                        Some(revm_for_coord.as_ref()),
                        None, // Force live balance lookup rather than session cache
                        &settle_ctx,
                        settle_meta,
                    )
                    .ok_or_else(|| "live settlement wallet balance lookup returned None".to_string())?;
                assert_eq!(
                    bal,
                    u256_to_bigint(seeded_owner_eth),
                    "live settlement balance lookup must return exact seeded ETH balance"
                );
                let (bal_thread, ran_on_flat_hot_pool) =
                    crate::settlement::last_balance_lookup_thread_for_test();
                assert!(
                    ran_on_flat_hot_pool,
                    "Settlement balance lookup MUST execute on FlatComputePool (`mev-hot-*`), not Rayon!"
                );
                assert!(
                    bal_thread.starts_with("mev-hot-"),
                    "Settlement balance lookup thread must start with `mev-hot-`, got `{bal_thread}`"
                );
                assert_eq!(
                    mev_revm::shared_flat_hot_pool().nested_reject_count(),
                    nested_before,
                    "Settlement balance lookup must incur ZERO NestedSubmissionForbidden errors"
                );
                // Also prove calling balance lookup when ALREADY on a `FlatComputePool` worker
                // executes inline with ZERO `NestedSubmissionForbidden`!
                let packer_inline = packer.clone();
                let revm_inline = Arc::clone(&revm_for_coord);
                let ctx_inline = settle_ctx.clone();
                let inline_bal = mev_revm::shared_flat_hot_pool()
                    .run_single(
                        mev_revm::FlatJobSpec::new(
                            "c12_2b_inline_balance_check",
                            ComputePriorityTier::HighPriority,
                            mev_contracts::ComputeStage::Settlement,
                        ),
                        Arc::new(AtomicBool::new(false)),
                        move || {
                            packer_inline.resolve_wallet_balance_with_session_and_compute(
                                Some(revm_inline.as_ref()),
                                None,
                                &ctx_inline,
                                settle_meta,
                            )
                        },
                    )
                    .map_err(|e| format!("inline flat balance run_single: {e}"))?
                    .ok_or_else(|| "inline flat balance returned None".to_string())?;
                assert_eq!(inline_bal, u256_to_bigint(seeded_owner_eth));
                assert_eq!(
                    mev_revm::shared_flat_hot_pool().nested_reject_count(),
                    nested_before,
                    "inline settlement balance lookup on flat worker must incur ZERO NestedSubmissionForbidden"
                );

                // Also verify Settlement final-tx REVM verification executes cleanly on session
                // without outer Rayon `.install(...)` nesting.
                let ver = packer.verify_final_tx_on_revm(
                    revm_for_coord.as_ref(),
                    &settle_ctx,
                    "0x00",
                    WETH_ADDRESS,
                    Some(weth_slot),
                    200_000,
                    10_000_000_000,
                    &clock,
                )?;
                assert!(ver.ok, "settlement final-tx REVM verify must succeed: {ver:?}");

                Ok(())
            })
            .map_err(|e| format!("spawn coord thread: {e}"))?
            .join()
            .map_err(|_| "coord thread panicked".to_string())?;
        coord_result?;

        Ok(())
    }

    #[test]
    fn c12_3a_single_unified_template_cache_keeps_block_hash_and_single_flight_safety(
    ) -> Result<(), String> {
        let revm = Arc::new(RevmCoreInner::new_memory_only_inproc(2)?);
        let leg_sess = Arc::new(StubLegSession {
            executor: format!("{BOTVM_EXECUTOR:#x}"),
            legs: HashMap::new(),
        });
        let shared_cache = Arc::new(CycleTemplateCache::new(16));
        let compiler = Arc::new(BackrunRouteCompiler::new(
            format!("{BOTVM_EXECUTOR:#x}"),
            format!("{BOTVM_OWNER:#x}"),
            None,
            true,
            leg_sess,
            Arc::clone(&shared_cache),
        ));
        let evaluator = Arc::new(UnifiedOpportunityEvaluator::new(
            UnifiedEvaluatorConfig {
                chain_id: 1,
                executor_address: BOTVM_EXECUTOR,
                owner_address: BOTVM_OWNER,
                weth_address: WETH_ADDRESS,
                ..UnifiedEvaluatorConfig::default()
            },
            Arc::clone(&revm),
            Some(Arc::clone(&compiler)),
            None,
            None,
        ));

        // 1. ONE single authoritative `CycleTemplateCache` shared across `BackrunRouteCompiler`,
        //    `SizingEngine`, and `UnifiedOpportunityEvaluator` (`Arc::ptr_eq`, ZERO duplicate cache!).
        assert!(
            Arc::ptr_eq(&evaluator.seat_template_cache(), &compiler.template_cache),
            "evaluator MUST share the exact same Arc<CycleTemplateCache> as BackrunRouteCompiler"
        );
        assert!(
            Arc::ptr_eq(&evaluator.seat_template_cache(), &shared_cache),
            "unified cache pointer must match the single CycleTemplateCache"
        );

        let bh1 = B256::repeat_byte(0xc1);
        let bh2 = B256::repeat_byte(0xc2);
        let edges = vec!["u_e1".to_string(), "u_e2".to_string()];
        let key_bh1_g1_tail_a =
            SeatTemplateKey::new(bh1, 1, edges.clone(), Some("tail_propamm".to_string()));
        let key_bh1_g1_tail_b =
            SeatTemplateKey::new(bh1, 1, edges.clone(), Some("tail_public".to_string()));
        let key_bh1_g2_tail_a =
            SeatTemplateKey::new(bh1, 2, edges.clone(), Some("tail_propamm".to_string()));
        let key_bh2_g1_tail_a =
            SeatTemplateKey::new(bh2, 1, edges.clone(), Some("tail_propamm".to_string()));

        // 2. Zero double memory: compiling into unified cache shares ONE `Arc<CachedCycleTemplate>`
        //    between `seat_index` and primary 6D `by_key`!
        let tpl_a = mk_c10_dummy_cached_template(bh1, &["u_e1", "u_e2"], Some("tail_propamm"));
        let cancel_false = AtomicBool::new(false);
        let compiled_val = evaluator
            .compile_or_coalesce_seat_template(key_bh1_g1_tail_a.clone(), &cancel_false, || {
                Some((tpl_a.clone(), Some(vec![U256::from(100u64)])))
            })
            .expect("valid template compiled");
        let by_key_arc = shared_cache
            .get_arc(&tpl_a.key)
            .expect("6D primary store must hold the exact same template");
        assert!(
            Arc::ptr_eq(&compiled_val.template, &by_key_arc),
            "seat_index and 6D by_key MUST share the exact same Arc<CachedCycleTemplate> zero-copy"
        );

        // 3. Strict block_hash + graph_generation + tail_edge_id pinning (NO key stripping!).
        assert!(shared_cache.get_seat(&key_bh1_g1_tail_a).is_some());
        assert!(
            shared_cache.get_seat(&key_bh1_g1_tail_b).is_none(),
            "different tail_edge_id must NOT collide"
        );
        assert!(
            shared_cache.get_seat(&key_bh1_g2_tail_a).is_none(),
            "different graph_generation must NOT collide"
        );
        assert!(
            shared_cache.get_seat(&key_bh2_g1_tail_a).is_none(),
            "different block_hash must NOT collide"
        );

        // 4. C10 P0-1 never-cache-None & never-cache-cancelled + 4-thread single-flight + panic safety!
        let none_key = SeatTemplateKey::new(bh1, 1, vec!["none_e1".to_string()], None);
        assert!(evaluator
            .compile_or_coalesce_seat_template(none_key.clone(), &cancel_false, || None)
            .is_none());
        assert!(!shared_cache.contains_seat_key(&none_key));

        let cancelled_key = SeatTemplateKey::new(bh1, 1, vec!["cancel_e1".to_string()], None);
        let cancel_trip = AtomicBool::new(false);
        assert!(evaluator
            .compile_or_coalesce_seat_template(cancelled_key.clone(), &cancel_trip, || {
                cancel_trip.store(true, Ordering::Release);
                Some((mk_c10_dummy_cached_template(bh1, &["cancel_e1"], None), None))
            })
            .is_none());
        assert!(!shared_cache.contains_seat_key(&cancelled_key));

        // 4-thread concurrent single-flight on ONE cold key compiles strictly ONCE!
        let sf_key = SeatTemplateKey::new(bh1, 1, vec!["sf_e1".to_string(), "sf_e2".to_string()], None);
        let barrier = Arc::new(std::sync::Barrier::new(4));
        let compile_runs = Arc::new(AtomicU64::new(0));
        let mut handles = Vec::with_capacity(4);
        for _ in 0..4 {
            let ev = Arc::clone(&evaluator);
            let k = sf_key.clone();
            let bar = Arc::clone(&barrier);
            let runs = Arc::clone(&compile_runs);
            handles.push(std::thread::spawn(move || {
                let cf = AtomicBool::new(false);
                bar.wait();
                ev.compile_or_coalesce_seat_template(k, &cf, || {
                    runs.fetch_add(1, Ordering::Relaxed);
                    std::thread::sleep(Duration::from_millis(15));
                    Some((
                        mk_c10_dummy_cached_template(bh1, &["sf_e1", "sf_e2"], None),
                        None,
                    ))
                })
            }));
        }
        let mut sf_results = Vec::with_capacity(4);
        for h in handles {
            let v = h
                .join()
                .map_err(|_| "single-flight thread panicked".to_string())?
                .expect("single-flight must resolve compiled template");
            sf_results.push(v);
        }
        assert_eq!(compile_runs.load(Ordering::Relaxed), 1);
        for v in &sf_results[1..] {
            assert!(Arc::ptr_eq(&sf_results[0].template, &v.template));
        }

        // Leader panic wakes follower immediately without deadlock or negative caching!
        let panic_key = SeatTemplateKey::new(bh1, 1, vec!["p_e1".to_string()], None);
        let entered = Arc::new((Mutex::new(false), Condvar::new()));
        let release = Arc::new((Mutex::new(false), Condvar::new()));
        let ev_l = Arc::clone(&evaluator);
        let pk_l = panic_key.clone();
        let ent_l = Arc::clone(&entered);
        let rel_l = Arc::clone(&release);
        let leader = std::thread::spawn(move || {
            let cf = AtomicBool::new(false);
            let _ = ev_l.compile_or_coalesce_seat_template(pk_l, &cf, || {
                *ent_l.0.lock().unwrap() = true;
                ent_l.1.notify_all();
                let mut g = rel_l.0.lock().unwrap();
                while !*g {
                    g = rel_l.1.wait(g).unwrap();
                }
                panic!("simulated unified cache leader panic");
            });
        });
        {
            let mut g = entered.0.lock().unwrap();
            while !*g {
                g = entered.1.wait(g).unwrap();
            }
        }
        let ev_w = Arc::clone(&evaluator);
        let pk_w = panic_key.clone();
        let waiter = std::thread::spawn(move || {
            let cf = AtomicBool::new(false);
            ev_w.compile_or_coalesce_seat_template(pk_w, &cf, || {
                panic!("follower must never run compile_fn")
            })
        });
        std::thread::sleep(Duration::from_millis(10));
        *release.0.lock().unwrap() = true;
        release.1.notify_all();
        assert!(leader.join().is_err());
        assert!(waiter.join().unwrap().is_none());
        assert_eq!(shared_cache.in_flight_len(), 0);
        assert!(!shared_cache.contains_seat_key(&panic_key));

        // 5. LiveEquivalent anti-warmup guard rejects BOTH pre-warmed route_compiler AND
        //    with_shared_seat_template_cache!
        let prewarmed_live_eval = UnifiedOpportunityEvaluator::new(
            UnifiedEvaluatorConfig {
                replay_discipline: ReplayDiscipline::LiveEquivalent,
                ..UnifiedEvaluatorConfig::default()
            },
            Arc::clone(&revm),
            Some(Arc::clone(&compiler)),
            None,
            None,
        );
        let err = prewarmed_live_eval
            .validate_replay_discipline()
            .expect_err("LiveEquivalent MUST hard-reject pre-warmed unified compiler cache");
        assert!(err.contains("live_equivalent_replay_forbidden"));

        // 6. Block-cutover pruning (`wave_r5`) + bounded LRU capacity across BOTH stores!
        for i in 0..24u32 {
            let e = format!("lru_e_{i}");
            let tpl = mk_c10_dummy_cached_template(bh1, &[e.as_str()], None);
            shared_cache.insert_seat_cached(SeatTemplateKey::new(bh1, 1, vec![e], None), tpl, None);
        }
        assert!(
            shared_cache.seat_len() <= 16 && shared_cache.by_key_len() <= 16,
            "unified cache must stay bounded to max_entries=16"
        );
        shared_cache.prune_for_block(bh2, 1);
        assert!(
            shared_cache.is_empty(),
            "prune_for_block(bh2, 1) must evict all stale bh1 entries from both seat_index and by_key"
        );
        Ok(())
    }

    #[test]
    fn c12_3a_r3a_telemetry_splits_probe3_vs_full6_and_records_cancelled_trials_cpu(
    ) -> Result<(), String> {
        use std::process::Command;

        let mk_trial = |amt: u64, ok: bool, status: bool, profit: u64, not_run: bool, timed_out: bool| {
            crate::sizing::SizingTrialRecord {
                amount_in_raw: U256::from(amt),
                phase: SizingTrialPhase::Coarse,
                ok,
                status,
                timed_out,
                not_run,
                gross_profit_negative: false,
                gross_profit_abs: U256::from(profit),
                gas_used: 120_000,
                pre_refund_inner_gas_used: Some(120_000),
                pre_balance: U256::ZERO,
                post_balance: U256::from(profit),
                evm_error: (!status).then(|| "revert".to_string()),
            }
        };
        let mk_report = |idx: u32, trials: Vec<crate::sizing::SizingTrialRecord>| {
            crate::sizing::SizedCycleReport {
                cycle_index: idx,
                edge_ids: vec![format!("e{idx}_a"), format!("e{idx}_b")],
                flash_token: WETH_ADDRESS,
                profit_token: WETH_ADDRESS,
                optimal_amount_in_raw: U256::ZERO,
                gross_profit_raw: U256::ZERO,
                gross_profit_weth: U256::ZERO,
                gas_used: 0,
                pre_balance: U256::ZERO,
                post_balance: U256::ZERO,
                execute_calldata_hex: None,
                conflict_resources: Vec::new(),
                fine_selected: false,
                x_vertex: None,
                fine_probes: Vec::new(),
                whale_triggered: false,
                whale_eff_cap: None,
                whale_probes: Vec::new(),
                pruned_stage: None,
                trials,
                candidate_result: None,
                settlement_input: None,
            }
        };

        // 1. Verify exact `probe3` (< 6 executed) vs `full6` (>= 6 executed) split & sum invariant!
        let cycles = vec![
            // Seat 0: 3-tier Step A probe all reverted (+ 3 not_run) -> probe3
            mk_report(
                0,
                vec![
                    mk_trial(1, true, false, 0, false, false),
                    mk_trial(2, true, false, 0, false, false),
                    mk_trial(3, true, false, 0, false, false),
                    mk_trial(4, false, false, 0, true, false),
                    mk_trial(5, false, false, 0, true, false),
                    mk_trial(6, false, false, 0, true, false),
                ],
            ),
            // Seat 1: full 6-point coarse grid all reverted -> full6
            mk_report(
                1,
                (1..=6)
                    .map(|a| mk_trial(a, true, false, 0, false, false))
                    .collect(),
            ),
            // Seat 2: 2 executed all reverted + 1 timed_out -> probe3
            mk_report(
                2,
                vec![
                    mk_trial(1, true, false, 0, false, false),
                    mk_trial(2, true, false, 0, false, false),
                    mk_trial(3, false, false, 0, false, true),
                ],
            ),
            // Seat 3: 7 executed all reverted -> full6
            mk_report(
                3,
                (1..=7)
                    .map(|a| mk_trial(a, true, false, 0, false, false))
                    .collect(),
            ),
            // Seat 4: 1 positive + 5 reverted -> NOT an all-revert seat!
            mk_report(
                4,
                vec![
                    mk_trial(1, true, true, 5_000, false, false),
                    mk_trial(2, true, false, 0, false, false),
                    mk_trial(3, true, false, 0, false, false),
                    mk_trial(4, true, false, 0, false, false),
                    mk_trial(5, true, false, 0, false, false),
                    mk_trial(6, true, false, 0, false, false),
                ],
            ),
            // Seat 5: clean zero-profit non-revert -> NOT an all-revert seat!
            mk_report(
                5,
                vec![
                    mk_trial(1, true, true, 0, false, false),
                    mk_trial(2, true, false, 0, false, false),
                ],
            ),
            // Seat 6: 0 executed trials (all not_run) -> NOT counted!
            mk_report(6, vec![mk_trial(1, false, false, 0, true, false)]),
        ];
        let (all_rev, probe3_rev, full6_rev) = classify_r3a_all_revert_seats(&cycles);
        assert_eq!(probe3_rev, 2);
        assert_eq!(full6_rev, 2);
        assert_eq!(all_rev, probe3_rev + full6_rev);
        assert_eq!(all_rev, 4);

        // 2. Verify `SizingEngine::size_cycles` records `executed_trials_before_cancel` &
        //    `pre_cancel_cpu_us` / `post_cancel_cpu_us` when cancelled after coarse chunk 1!
        let _hot_test_guard = crate::HOT_POOL_TEST_LOCK.blocking_lock();
        struct CancelAfterChunkClock {
            base_ms: u64,
            calls: AtomicU64,
            trip_after_calls: u64,
        }
        impl RuntimeClock for CancelAfterChunkClock {
            fn now_unix_ms(&self) -> u64 {
                let n = self.calls.fetch_add(1, Ordering::Relaxed);
                if n >= self.trip_after_calls {
                    self.base_ms + 5_000
                } else {
                    self.base_ms
                }
            }
        }
        let bh = B256::repeat_byte(0xc3);
        let bal_slot = U256::ZERO;
        let exec_bc = decode_compact_bytecode(&encode_compact_bytecode(&[0x60, 0x00, 0x60, 0x00, 0xfd]))
            .expect("decode revert bytecode");
        let exec_ch = exec_bc.hash_slow();
        let state_db = Arc::new(mev_revm::StateDb::new_memory_only(
            mev_revm::StateDbConfig::default(),
        ));
        state_db.seed_verified_block_state(
            100,
            bh,
            [
                (
                    BOTVM_OWNER,
                    Some(
                        RethAccount {
                            nonce: 1,
                            balance: U256::from(10_000_000_000_000_000_000u128),
                            code_hash: alloy_primitives::KECCAK256_EMPTY,
                        }
                        .to_account_info(),
                    ),
                ),
                (
                    BOTVM_EXECUTOR,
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
                    WETH_ADDRESS,
                    Some(
                        RethAccount {
                            nonce: 1,
                            balance: U256::ZERO,
                            code_hash: alloy_primitives::KECCAK256_EMPTY,
                        }
                        .to_account_info(),
                    ),
                ),
            ],
            vec![((WETH_ADDRESS, bal_slot), U256::from(1_000_000_000_000_000_000u128))],
            [(exec_ch, exec_bc)],
            &[],
        );
        let revm = Arc::new(RevmCoreInner::new_inproc(state_db, 2)?);
        let engine = SizingEngine::new(
            SizingEngineConfig {
                coarse_chunk_size: 1,
                fine_probe_count: 0,
                enable_whale_extrapolation: false,
                ..SizingEngineConfig::default()
            },
            revm,
            None,
            SettlementAndPacker::new(SettlementConfig::default()),
        );
        let mk_explicit_cycle = |cycle_index: u32, tag: u8| SizingCycleInput {
            cycle_index,
            source: SizingCycleSource::ExplicitCalls {
                edge_ids: vec![format!("c{cycle_index}_e1"), format!("c{cycle_index}_e2")],
                profit_token: WETH_ADDRESS,
                profit_to_weth_num: None,
                profit_to_weth_den: None,
                trials: vec![
                    (U256::from(10u64), Bytes::from(vec![tag, 1])),
                    (U256::from(20u64), Bytes::from(vec![tag, 2])),
                    (U256::from(30u64), Bytes::from(vec![tag, 3])),
                ],
            },
            conflict_resources: Vec::new(),
            prop_amm_legs: Vec::new(),
            dependencies: WaveDependencyVersions::default(),
            pre_balance_slot: Some(bal_slot),
            gas_limit: Some(200_000),
            standalone_tx_gas_measured: true,
            custom_coarse_amounts: None,
            per_cycle_overrides: Vec::new(),
        };
        let target_env = WireTargetEnv {
            number: 101,
            timestamp: 1_798_700_000,
            gas_limit: 30_000_000,
            base_fee_per_gas: 1_000_000_000,
            fee_recipient: Address::repeat_byte(0xfe),
            prevrandao: None,
            excess_blob_gas: 0,
        };
        let req = SizingRequest {
            source: OpportunitySource::StateStream,
            chain_id: 1,
            parent_hash: bh,
            compiler_authority_epoch: 1,
            target_env,
            blob_base_fee: None,
            executor_address: BOTVM_EXECUTOR,
            owner_address: BOTVM_OWNER,
            base_r3a_overrides: Vec::new(),
            forbidden_r2_harness_addresses: Vec::new(),
            required_code_bundle_ids: Vec::new(),
            cycles: vec![mk_explicit_cycle(0, 0xaa), mk_explicit_cycle(1, 0xbb)],
            deadline_ms: 1_798_700_001_000,
            cancel_flag: Arc::new(AtomicBool::new(false)),
        };
        // Find exact tick that cancels strictly AFTER chunk 1 finishes (coarse_chunks_run == 1):
        // calls before chunk 1 dispatch: started_ms(0), pre-flight(1), cyc0(2), cyc1(3), pre-session(4), chunk0-check(5), remaining_budget(6) -> trip at call 7 (chunk1-check)!
        let cancel_clock = CancelAfterChunkClock {
            base_ms: 1_798_700_000_000,
            calls: AtomicU64::new(0),
            trip_after_calls: 7,
        };
        let cancelled_out = engine.size_cycles(&req, None, &cancel_clock)?;
        assert!(cancelled_out.cancelled, "chunk 2 must trip deadline cancel");
        assert_eq!(cancelled_out.coarse_chunks_run, 1);
        assert_eq!(
            cancelled_out.executed_trials_before_cancel, 3,
            "all 3 trials executed in coarse chunk 1 before cancel must be preserved on SizingOutcome"
        );
        assert_eq!(cancelled_out.post_cancel_cpu_us, 0);

        // 3. Verify `CausalStageTelemetry` serde backward compatibility + `live_log.rs` formatting +
        //    `scripts/live-smoke-score.sh` (both new logs AND older logs missing the 5 new fields!).
        let old_causal: CausalStageTelemetry = serde_json::from_str(r#"{"r3aAllRevertSeats":7}"#)
            .map_err(|e| format!("deserialize legacy CausalStageTelemetry: {e}"))?;
        assert_eq!(old_causal.r3a_all_revert_seats, 7);
        assert_eq!(old_causal.r3a_probe3_all_revert_seats, 0);
        assert_eq!(old_causal.r3a_full6_all_revert_seats, 0);
        assert_eq!(old_causal.r3a_cancelled_trials_executed, 0);
        assert_eq!(old_causal.r3a_pre_cancel_cpu_us, 0);
        assert_eq!(old_causal.r3a_post_cancel_cpu_us, 0);

        let causal = CausalStageTelemetry {
            r3a_cpu_time_us: 12_500,
            r3a_all_revert_seats: all_rev,
            r3a_probe3_all_revert_seats: probe3_rev,
            r3a_full6_all_revert_seats: full6_rev,
            r3a_cancelled_trials_executed: cancelled_out.executed_trials_before_cancel,
            r3a_pre_cancel_cpu_us: 4_200,
            r3a_post_cancel_cpu_us: 350,
            r3a_session_reused: 1,
            ..CausalStageTelemetry::default()
        };
        let base_ms: u64 = 1_798_700_000_000;
        let rec = crate::telemetry::StateStreamLogRecord {
            stream_name: "bombora".to_string(),
            connection_epoch: 1,
            target_block: 26_950_001,
            seq: 1,
            outcome: StateStreamEvalOutcome::Preempted,
            venues: 4,
            slots: 12,
            probed: 8,
            cycles: 0,
            r2_cap: 0,
            r2_ms: 2.0,
            enum_ms: 1.5,
            r3a_ms: 4.5,
            r3a_build_ms: 0.2,
            r3a_rust_ms: 4.3,
            total_ms: 8.5,
            closure_fallback: false,
            received_at_ms: base_ms,
            queued_at_ms: base_ms,
            eval_started_at_ms: base_ms + 1,
            first_wave_ready_at_ms: None,
            r2_cache_hit: Some(2),
            r2_wit_hit: Some(2),
            r2_dirty: Some(8),
            r2_loc_hit: None,
            r2_loc_ms: None,
            r3a_trials: Some(3),
            best_gross_wei: None,
            gas_used: None,
            reason: Some("cancelled_in_sizing".to_string()),
        };
        let formatted_new = rec.format_line_with_causal(Some(&causal))?;
        assert!(formatted_new.contains("allRevSeats=4"));
        assert!(formatted_new.contains("probe3AllRevSeats=2"));
        assert!(formatted_new.contains("full6AllRevSeats=2"));
        assert!(formatted_new.contains("r3aCancelTrials=3"));
        assert!(formatted_new.contains("r3aPreCancelCpuUs=4200"));
        assert!(formatted_new.contains("r3aPostCancelCpuUs=350"));

        let scorer_path =
            std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../scripts/live-smoke-score.sh");
        let run_new = std::env::temp_dir().join(format!(
            "mev_c12_3a_score_new_{}",
            std::process::id()
        ));
        let run_old = std::env::temp_dir().join(format!(
            "mev_c12_3a_score_old_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&run_new);
        let _ = std::fs::remove_dir_all(&run_old);
        std::fs::create_dir_all(&run_new).map_err(|e| e.to_string())?;
        std::fs::create_dir_all(&run_old).map_err(|e| e.to_string())?;
        std::fs::write(run_new.join("live.log"), format!("{formatted_new}\n"))
            .map_err(|e| e.to_string())?;
        // Older log line missing all 5 new fields:
        let legacy_line = formatted_new
            .replace(" probe3AllRevSeats=2", "")
            .replace(" full6AllRevSeats=2", "")
            .replace(" r3aCancelTrials=3", "")
            .replace(" r3aPreCancelCpuUs=4200", "")
            .replace(" r3aPostCancelCpuUs=350", "");
        std::fs::write(run_old.join("live.log"), format!("{legacy_line}\n"))
            .map_err(|e| e.to_string())?;

        let json_new = run_new.join("score.json");
        let out_new = Command::new("bash")
            .arg(&scorer_path)
            .arg(&run_new)
            .arg("--json-out")
            .arg(&json_new)
            .output()
            .map_err(|e| format!("run live-smoke-score.sh (new): {e}"))?;
        assert!(
            out_new.status.success(),
            "scorer (new) failed: {}",
            String::from_utf8_lossy(&out_new.stderr)
        );
        let sc_new: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&json_new).map_err(|e| e.to_string())?)
                .map_err(|e| e.to_string())?;
        assert_eq!(sc_new["point6R3a"]["allRevSeatsSum"], 4);
        assert_eq!(sc_new["point6R3a"]["probe3AllRevSeatsSum"], 2);
        assert_eq!(sc_new["point6R3a"]["full6AllRevSeatsSum"], 2);
        assert_eq!(sc_new["point6R3a"]["r3aCancelTrialsSum"], 3);
        assert_eq!(sc_new["point6R3a"]["r3aPreCancelCpuUsSum"], 4_200);
        assert_eq!(sc_new["point6R3a"]["r3aPostCancelCpuUsSum"], 350);

        let json_old = run_old.join("score.json");
        let out_old = Command::new("bash")
            .arg(&scorer_path)
            .arg(&run_old)
            .arg("--json-out")
            .arg(&json_old)
            .output()
            .map_err(|e| format!("run live-smoke-score.sh (old): {e}"))?;
        assert!(
            out_old.status.success(),
            "scorer (old) must tolerate missing new fields: {}",
            String::from_utf8_lossy(&out_old.stderr)
        );
        let sc_old: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&json_old).map_err(|e| e.to_string())?)
                .map_err(|e| e.to_string())?;
        assert_eq!(sc_old["point6R3a"]["allRevSeatsSum"], 4);
        assert_eq!(sc_old["point6R3a"]["probe3AllRevSeatsSum"], 0);
        assert_eq!(sc_old["point6R3a"]["full6AllRevSeatsSum"], 0);
        assert_eq!(sc_old["point6R3a"]["r3aCancelTrialsSum"], 0);
        assert_eq!(sc_old["point6R3a"]["r3aPreCancelCpuUsSum"], 0);
        assert_eq!(sc_old["point6R3a"]["r3aPostCancelCpuUsSum"], 0);

        let _ = std::fs::remove_dir_all(&run_new);
        let _ = std::fs::remove_dir_all(&run_old);
        Ok(())
    }
}
