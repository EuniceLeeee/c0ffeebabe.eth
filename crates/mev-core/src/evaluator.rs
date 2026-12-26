//! Single Unified Production Opportunity Evaluator (`mev-core::evaluator`).
//!
//! Single canonical evaluation pipeline (`D2`) — ALL 7 opportunity origins flow
//! identically through ONE [`UnifiedOpportunityEvaluator`] wired into `SearcherCore`:
//! - **`BlockScan`, `StateStream`, `PublicMempool`, `MevBlocker`, `Servo`, `MevShare`**:
//!   `CommittedBlockBundle` (single lock-free `ArcSwap` view) -> `UnifiedEnumTable` ->
//!   `UnifiedSeedPlanner` (`seeds.rs`) -> `UnifiedEnumKernel` (`closure.rs`) ->
//!   `UnifiedSeatSelector` (`selector.rs`, Option A R-24 `224 -> 112 -> 28`) ->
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

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};

use alloy_primitives::{keccak256, Address, Bytes, B256, U256};
use alloy_rlp::{Encodable, Header};
use indexmap::IndexMap;
use mev_botvm::adapters::AdapterRegistry;
use mev_botvm::claim_exit_planner::{
    exit_edges_from_block_snapshot, select_claim_exit_paths,
    value_token_in_weth_from_block_snapshot, ClaimCompiledExitLeg,
};
use mev_botvm::execution_policy::{CompiledExecutionLeg, ExecutionLegSession};
use mev_botvm::template_cache::{
    canonical_cycle_route_key, CachedCycleTemplate, CycleTemplateCache, CycleTemplateKey,
};
use mev_botvm::types::BribePaymentMode as BotVmBribeMode;
use mev_botvm::{BackrunRouteCompiler, CompileCycleTemplateInput, FundingChoice, RouteEdgeDescriptor};
use mev_contracts::{
    format_logical_replacement_uuid, BlockSnapshot, FeeRecipientSpec, FrameEdgeOwnership,
    HotPoolTier, OpportunitySource, OpportunityTask, OrderflowPayload,
    RecordedAmountExecutionStatus, RecordedAmountPhase, RecordedCycleAmountFact,
    RecordedCycleExecutionFact, RecordedCycleMode, RecordedEnumCandidateFact,
    RecordedEvaluationFacts, RecordedR2QuoteFact, RuntimeClock, StreamFrameSnapshot,
    WaveDisposition, WaveDispositionKind,
};
use mev_graph_enum::econ_rules::{collect_cycle_conflict_resources, EdgeQuote};
use mev_graph_enum::{
    FrameOverlayInput, UnifiedEnumKernel, UnifiedEnumMode, UnifiedEnumQuery,
    UnifiedEnumTable, UnifiedSeatSelectionRequest, UnifiedSeatSelector, DEFAULT_UNIFIED_MAX_HOPS,
    DEFAULT_UNIFIED_MAX_SEATS, DEFAULT_UNIFIED_RAW_SEARCH_CAP, DEFAULT_UNIFIED_SCAN_CAP,
};
use mev_revm::exec_facts::{
    parse_address_strict, parse_b256_strict, CanonicalStateDiff, OverlayFreshnessQuery,
};
use mev_revm::revm_core::RevmCoreInner;
use mev_revm::revm_types::{
    WireBundleId, WireMdbxAccountOverride, WireMdbxDirtyEdgeInput, WireMdbxDirtyEdgeReq,
    WireMdbxR2CallInput, WireMdbxR2EnvelopeInput, WireMdbxR2Req, WireTargetEnv,
};
use mev_revm::try_acquire_hot_pool_permit;
use mev_selector_vm::declarative_execution::{
    encode_declarative_call, fast_balance_of_calldata, hex_to_bytes_strict, runtime_program_script,
    DeclarativeExecutionOptions, RuntimeAmountProgram, RuntimeCallOptions, RuntimeMathOp,
};
use mev_selector_vm::declarative_values::DeclVal;
use mev_selector_vm::definition::SelectorNativeCatalog;
use mev_selector_vm::domains::{build_declarative_claim_proof_request, ClaimProofRequestInput};
use mev_selector_vm::request_program::{
    AdapterRequestResult, CanonicalSource, NativeDelta, ObservedEffects, RequestResultCompletion,
    TokenDelta, TrustedTransportProvenance,
};
use mev_selector_vm::runtime::CompiledSelectorProgramRuntime;
use num_bigint::{BigInt, BigUint};
use secp256k1::ecdsa::{RecoverableSignature, RecoveryId};
use secp256k1::{Message, Secp256k1};
use serde_json::Value;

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
    bigint_to_u256_checked, resolve_wave_dependencies_from_frame, u256_to_bigint,
    SettlementAndPacker, SettlementConfig, SettlementExecutionContext, SettledWaveResult,
    WaveDependencyVersions,
};
use crate::sizing::{
    evaluate_claim_opportunity, merge_r3a_overrides_with_state_diff_r12, ClaimOpportunityInput,
    ClaimProofVerificationInput, SizingCycleInput, SizingCycleSource, SizingEngine,
    SizingEngineConfig, SizingRequest, SizingTrialPhase, COARSE_WETH_AMOUNTS_WEI,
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
        }
    }
}

/// Pluggable R2 quote acquisition boundary for State-Stream frames (default live path runs
/// `R2OverlayCoordinator::expand_frame_edges` + `R2ProbeExecutor` on `HOT_POOL`; offline replay
/// harnesses may supply pre-recorded or offline-probed R2 quotes).
pub trait FrameR2QuoteProvider: Send + Sync {
    fn resolve_frame_r2_quotes(
        &self,
        bundle: &CommittedBlockBundle,
        frame: &StreamFrameSnapshot,
        table: &UnifiedEnumTable,
        ctx: &OpportunityEvalContext<'_>,
    ) -> Result<FrameR2QuoteBundle, String>;
}

/// Optional pre-sizing REVM state seeder invoked right before [`SizingEngine::size_and_settle`]
/// (no-op in live MDBX mode; in offline SQLite replay mode, demand-seeds `RevmCoreInner` from
/// `state-snapshot-*.sqlite` with 0 Alchemy CU!).
pub trait PreSizingStateSeeder: Send + Sync {
    #[allow(clippy::too_many_arguments)]
    fn seed_before_sizing(
        &self,
        parent_block: u64,
        parent_hash: B256,
        target_env: &WireTargetEnv,
        r3a_overrides: &[WireMdbxAccountOverride],
        revm_core: &RevmCoreInner,
        seed_inputs: &[WireMdbxDirtyEdgeInput],
        seed_addresses: &[Address],
    ) -> Result<(), String>;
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
}

// ============================================================================
// B3: Backrun R1 Victim-Tx Simulator (`PublicMempool`, `MevBlocker`, `Servo`, `MevShare`)
// ============================================================================

/// Outcome of Stage R1 victim transaction / bundle / hint simulation.
#[derive(Debug, Clone, Default)]
pub struct VictimTxR1Outcome {
    /// Whether R1 decoding / infrastructure simulation succeeded.
    pub ok: bool,
    /// Whether the simulated victim tx(s) succeeded on-chain (not reverted).
    pub status: bool,
    /// Aggregate gas consumed by the simulated victim tx(s).
    pub gas_used: u64,
    /// Post-victim state diff flowing into both R2 probes and R3a sizing (`merge_r3a_overrides_with_state_diff_r12`).
    pub state_diff: CanonicalStateDiff,
    /// Addresses touched during victim simulation or extracted from victim hints (`to`, `from`, pools, log emitters).
    pub touched_addresses: Vec<Address>,
    /// Emitted logs (from victim EVM execution or MEV-Share / MEV-Blocker hints) for `TouchIndex::match_block_logs`.
    pub logs: Vec<RawEthLog>,
    /// Structured reason when `!ok` or `!status` (e.g., `"victim_reverted"`, `"hot_pool_rejected:HighPriorityActive"`).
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
    pub deadline_ms_from_now: Option<u64>,
    pub cancel_flag: &'a AtomicBool,
}

/// Pluggable R1 victim-tx / hint / bundle simulator for the 4 non-StateStream backrun modes
/// (`PublicMempool`, `MevBlocker`, `Servo`, `MevShare`).
pub trait VictimTxR1Simulator: Send + Sync {
    fn simulate_victim_r1(&self, req: &VictimTxR1Request<'_>) -> Result<VictimTxR1Outcome, String>;
}

/// Decoded Ethereum transaction fields extracted from raw EIP-2718 / legacy RLP bytes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DecodedVictimTx {
    pub tx_type: u8,
    pub from: Address,
    pub to: Option<Address>,
    pub data: Bytes,
    pub value: U256,
    pub gas_limit: u64,
    pub gas_price: Option<u64>,
    pub access_list_addresses: Vec<Address>,
}

fn rlp_next_item<'a>(buf: &mut &'a [u8]) -> Result<(Header, &'a [u8], &'a [u8]), String> {
    let start = *buf;
    let header = Header::decode(buf).map_err(|e| format!("rlp header decode failed: {e}"))?;
    if buf.len() < header.payload_length {
        return Err("rlp item truncated".to_string());
    }
    let (payload, rest) = buf.split_at(header.payload_length);
    let raw_len = start.len().saturating_sub(rest.len());
    let raw_item = &start[..raw_len];
    *buf = rest;
    Ok((header, payload, raw_item))
}

fn rlp_next_bytes<'a>(buf: &mut &'a [u8]) -> Result<&'a [u8], String> {
    let (hdr, payload, _) = rlp_next_item(buf)?;
    if hdr.list {
        return Err("expected rlp byte string, got list".to_string());
    }
    Ok(payload)
}

fn rlp_bytes_to_u64(bytes: &[u8]) -> Result<u64, String> {
    if bytes.len() > 8 {
        return Err("rlp integer overflows u64".to_string());
    }
    let mut acc = 0u64;
    for &b in bytes {
        acc = (acc << 8) | u64::from(b);
    }
    Ok(acc)
}

fn rlp_bytes_to_u256(bytes: &[u8]) -> Result<U256, String> {
    if bytes.len() > 32 {
        return Err("rlp integer overflows u256".to_string());
    }
    let mut padded = [0u8; 32];
    padded[32 - bytes.len()..].copy_from_slice(bytes);
    Ok(U256::from_be_bytes(padded))
}

fn rlp_parse_access_list_addresses(mut payload: &[u8]) -> Vec<Address> {
    let mut out = Vec::new();
    while !payload.is_empty() {
        let Ok((hdr, mut entry_buf, _)) = rlp_next_item(&mut payload) else {
            break;
        };
        if !hdr.list {
            continue;
        }
        if let Ok(addr_bytes) = rlp_next_bytes(&mut entry_buf) {
            if addr_bytes.len() == 20 {
                out.push(Address::from_slice(addr_bytes));
            }
        }
    }
    out
}

fn recover_eth_sender_from_sig(sighash: B256, y_parity: u8, r: U256, s: U256) -> Option<Address> {
    if y_parity > 1 || r.is_zero() || s.is_zero() {
        return None;
    }
    let rec_id = RecoveryId::try_from(i32::from(y_parity)).ok()?;
    let mut compact = [0u8; 64];
    compact[..32].copy_from_slice(&r.to_be_bytes::<32>());
    compact[32..].copy_from_slice(&s.to_be_bytes::<32>());
    let rec_sig = RecoverableSignature::from_compact(&compact, rec_id).ok()?;
    let pubkey = Secp256k1::verification_only()
        .recover_ecdsa(Message::from_digest(sighash.0), &rec_sig)
        .ok()?;
    let hash = keccak256(&pubkey.serialize_uncompressed()[1..]);
    Some(Address::from_slice(&hash[12..]))
}

/// Decodes a raw signed EIP-2718 (legacy, EIP-2930, EIP-1559, EIP-4844, EIP-7702) transaction
/// using pure-Rust `alloy_rlp` + `secp256k1` (ZERO `unsafe`, ZERO `.unwrap()`).
pub fn decode_raw_eip2718_tx(
    raw_tx: &[u8],
    fallback_from: Option<Address>,
    fallback_to: Option<Address>,
) -> Result<DecodedVictimTx, String> {
    if raw_tx.is_empty() {
        return Err("empty raw_tx bytes".to_string());
    }
    let first = raw_tx[0];
    if first >= 0xc0 {
        // Legacy RLP list: [nonce, gasPrice, gasLimit, to, value, data, v, r, s]
        let mut cursor = raw_tx;
        let (outer, mut body, _) = rlp_next_item(&mut cursor)?;
        if !outer.list {
            return Err("legacy raw_tx is not an RLP list".to_string());
        }
        let (_, _, nonce_raw) = rlp_next_item(&mut body)?;
        let (gp_hdr, gp_bytes, gp_raw) = rlp_next_item(&mut body)?;
        if gp_hdr.list {
            return Err("legacy tx gasPrice must be bytes".to_string());
        }
        let gas_price = rlp_bytes_to_u64(gp_bytes).ok();
        let (gl_hdr, gl_bytes, gl_raw) = rlp_next_item(&mut body)?;
        if gl_hdr.list {
            return Err("legacy tx gasLimit must be bytes".to_string());
        }
        let gas_limit = rlp_bytes_to_u64(gl_bytes)?.max(21_000);
        let (to_hdr, to_bytes, to_raw) = rlp_next_item(&mut body)?;
        if to_hdr.list {
            return Err("legacy tx to must be bytes".to_string());
        }
        let to = match to_bytes.len() {
            0 => fallback_to,
            20 => Some(Address::from_slice(to_bytes)),
            _ => return Err("invalid legacy tx to address length".to_string()),
        };
        let (val_hdr, val_bytes, val_raw) = rlp_next_item(&mut body)?;
        if val_hdr.list {
            return Err("legacy tx value must be bytes".to_string());
        }
        let value = rlp_bytes_to_u256(val_bytes)?;
        let (data_hdr, data_bytes, data_raw) = rlp_next_item(&mut body)?;
        if data_hdr.list {
            return Err("legacy tx data must be bytes".to_string());
        }
        let data = Bytes::copy_from_slice(data_bytes);

        let recovered = if !body.is_empty() {
            let v_val = rlp_bytes_to_u64(rlp_next_bytes(&mut body)?).ok();
            let r_val = rlp_next_bytes(&mut body)
                .and_then(rlp_bytes_to_u256)
                .ok();
            let s_val = rlp_next_bytes(&mut body)
                .and_then(rlp_bytes_to_u256)
                .ok();
            match (v_val, r_val, s_val) {
                (Some(v), Some(r), Some(s)) => {
                    let (y_parity, chain_id_opt) = if v >= 35 {
                        (((v - 35) % 2) as u8, Some((v - 35) / 2))
                    } else if v == 27 || v == 28 {
                        ((v - 27) as u8, None)
                    } else {
                        ((v & 1) as u8, None)
                    };
                    let mut unsigned_payload = Vec::with_capacity(
                        nonce_raw.len()
                            + gp_raw.len()
                            + gl_raw.len()
                            + to_raw.len()
                            + val_raw.len()
                            + data_raw.len()
                            + 16,
                    );
                    unsigned_payload.extend_from_slice(nonce_raw);
                    unsigned_payload.extend_from_slice(gp_raw);
                    unsigned_payload.extend_from_slice(gl_raw);
                    unsigned_payload.extend_from_slice(to_raw);
                    unsigned_payload.extend_from_slice(val_raw);
                    unsigned_payload.extend_from_slice(data_raw);
                    if let Some(cid) = chain_id_opt {
                        cid.encode(&mut unsigned_payload);
                        0u8.encode(&mut unsigned_payload);
                        0u8.encode(&mut unsigned_payload);
                    }
                    let hdr = Header {
                        list: true,
                        payload_length: unsigned_payload.len(),
                    };
                    let mut encoded = Vec::with_capacity(hdr.length() + unsigned_payload.len());
                    hdr.encode(&mut encoded);
                    encoded.extend_from_slice(&unsigned_payload);
                    recover_eth_sender_from_sig(keccak256(&encoded), y_parity, r, s)
                }
                _ => None,
            }
        } else {
            None
        };

        let from = recovered
            .or_else(|| fallback_from.filter(|a| !a.is_zero()))
            .ok_or_else(|| "unable to recover legacy victim tx sender".to_string())?;
        return Ok(DecodedVictimTx {
            tx_type: 0,
            from,
            to,
            data,
            value,
            gas_limit,
            gas_price,
            access_list_addresses: Vec::new(),
        });
    }

    // Typed EIP-2718 transaction (`0x01`, `0x02`, `0x03`, `0x04`).
    let tx_type = first;
    if !matches!(tx_type, 1..=4) {
        return Err(format!("unsupported EIP-2718 tx type: 0x{tx_type:02x}"));
    }
    let mut cursor = &raw_tx[1..];
    let (outer, mut body, _) = rlp_next_item(&mut cursor)?;
    if !outer.list {
        return Err(format!("typed tx 0x{tx_type:02x} payload is not an RLP list"));
    }
    let (_, _, cid_raw) = rlp_next_item(&mut body)?;
    let (_, _, nonce_raw) = rlp_next_item(&mut body)?;
    let mut unsigned_items: Vec<&[u8]> = vec![cid_raw, nonce_raw];

    let gas_price = if tx_type == 1 {
        let (gp_hdr, gp_bytes, gp_raw) = rlp_next_item(&mut body)?;
        if gp_hdr.list {
            return Err("eip2930 gasPrice must be bytes".to_string());
        }
        unsigned_items.push(gp_raw);
        rlp_bytes_to_u64(gp_bytes).ok()
    } else {
        let (_, _, prio_raw) = rlp_next_item(&mut body)?;
        let (mf_hdr, mf_bytes, mf_raw) = rlp_next_item(&mut body)?;
        if mf_hdr.list {
            return Err("eip1559 maxFeePerGas must be bytes".to_string());
        }
        unsigned_items.push(prio_raw);
        unsigned_items.push(mf_raw);
        rlp_bytes_to_u64(mf_bytes).ok()
    };

    let (gl_hdr, gl_bytes, gl_raw) = rlp_next_item(&mut body)?;
    if gl_hdr.list {
        return Err("typed tx gasLimit must be bytes".to_string());
    }
    let gas_limit = rlp_bytes_to_u64(gl_bytes)?.max(21_000);
    unsigned_items.push(gl_raw);

    let (to_hdr, to_bytes, to_raw) = rlp_next_item(&mut body)?;
    if to_hdr.list {
        return Err("typed tx to must be bytes".to_string());
    }
    let to = match to_bytes.len() {
        0 => fallback_to,
        20 => Some(Address::from_slice(to_bytes)),
        _ => return Err("invalid typed tx to address length".to_string()),
    };
    unsigned_items.push(to_raw);

    let (val_hdr, val_bytes, val_raw) = rlp_next_item(&mut body)?;
    if val_hdr.list {
        return Err("typed tx value must be bytes".to_string());
    }
    let value = rlp_bytes_to_u256(val_bytes)?;
    unsigned_items.push(val_raw);

    let (data_hdr, data_bytes, data_raw) = rlp_next_item(&mut body)?;
    if data_hdr.list {
        return Err("typed tx data must be bytes".to_string());
    }
    let data = Bytes::copy_from_slice(data_bytes);
    unsigned_items.push(data_raw);

    let (al_hdr, al_payload, al_raw) = rlp_next_item(&mut body)?;
    if !al_hdr.list {
        return Err("typed tx accessList must be list".to_string());
    }
    let access_list_addresses = rlp_parse_access_list_addresses(al_payload);
    unsigned_items.push(al_raw);

    if tx_type == 3 {
        let (_, _, max_blob_raw) = rlp_next_item(&mut body)?;
        let (_, _, blob_hashes_raw) = rlp_next_item(&mut body)?;
        unsigned_items.push(max_blob_raw);
        unsigned_items.push(blob_hashes_raw);
    } else if tx_type == 4 {
        let (_, _, auth_list_raw) = rlp_next_item(&mut body)?;
        unsigned_items.push(auth_list_raw);
    }

    let recovered = if !body.is_empty() {
        let yp = rlp_next_bytes(&mut body)
            .and_then(rlp_bytes_to_u64)
            .ok()
            .and_then(|v| u8::try_from(v).ok());
        let r_val = rlp_next_bytes(&mut body)
            .and_then(rlp_bytes_to_u256)
            .ok();
        let s_val = rlp_next_bytes(&mut body)
            .and_then(rlp_bytes_to_u256)
            .ok();
        match (yp, r_val, s_val) {
            (Some(y_parity), Some(r), Some(s)) => {
                let payload_len: usize = unsigned_items.iter().map(|s| s.len()).sum();
                let hdr = Header {
                    list: true,
                    payload_length: payload_len,
                };
                let mut preimage = Vec::with_capacity(1 + hdr.length() + payload_len);
                preimage.push(tx_type);
                hdr.encode(&mut preimage);
                for item in &unsigned_items {
                    preimage.extend_from_slice(item);
                }
                recover_eth_sender_from_sig(keccak256(&preimage), y_parity, r, s)
            }
            _ => None,
        }
    } else {
        None
    };

    let from = recovered
        .or_else(|| fallback_from.filter(|a| !a.is_zero()))
        .ok_or_else(|| format!("unable to recover typed tx 0x{tx_type:02x} sender"))?;

    Ok(DecodedVictimTx {
        tx_type,
        from,
        to,
        data,
        value,
        gas_limit,
        gas_price,
        access_list_addresses,
    })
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
    touched_addresses: BTreeSet<Address>,
    logs: Vec<RawEthLog>,
    state_diff: CanonicalStateDiff,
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
                    } else if let Some(raw) = parse_hex_bytes_opt(s) {
                        if raw.len() >= 16 {
                            if let Ok(dec) = decode_raw_eip2718_tx(&raw, None, None) {
                                if let Some(to) = dec.to {
                                    out.touched_addresses.insert(to);
                                    for &a in &dec.access_list_addresses {
                                        out.touched_addresses.insert(a);
                                    }
                                    out.calls.push(ExtractedVictimCall {
                                        from: dec.from,
                                        to,
                                        data: dec.data,
                                        value: dec.value,
                                        gas_limit: dec.gas_limit,
                                        gas_price: dec.gas_price,
                                        raw_tx: Some(raw),
                                        access_list_addresses: dec.access_list_addresses,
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
            // Check raw signed tx fields first.
            for raw_key in [
                "rawTx",
                "raw_tx",
                "rawTransaction",
                "signedTx",
                "signedTransaction",
                "tx",
            ] {
                if let Some(s) = obj.get(raw_key).and_then(Value::as_str) {
                    if let Some(raw) = parse_hex_bytes_opt(s) {
                        if raw.len() >= 16 {
                            let fb_from = obj
                                .get("from")
                                .and_then(Value::as_str)
                                .and_then(parse_address_strict);
                            let fb_to = obj
                                .get("to")
                                .and_then(Value::as_str)
                                .and_then(parse_address_strict);
                            if let Ok(dec) = decode_raw_eip2718_tx(&raw, fb_from, fb_to) {
                                if let Some(to) = dec.to {
                                    out.touched_addresses.insert(to);
                                    for &a in &dec.access_list_addresses {
                                        out.touched_addresses.insert(a);
                                    }
                                    out.calls.push(ExtractedVictimCall {
                                        from: dec.from,
                                        to,
                                        data: dec.data,
                                        value: dec.value,
                                        gas_limit: dec.gas_limit,
                                        gas_price: dec.gas_price,
                                        raw_tx: Some(raw),
                                        access_list_addresses: dec.access_list_addresses,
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

            // Nested bundle/tx arrays (`txs`, `transactions`, `bundle`, `body`).
            for arr_key in ["txs", "transactions", "bundle", "body"] {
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
/// `PublicMempool` / `MevBlocker` so mempool spam NEVER starves `StateStream` / `Servo` / `MevShare`).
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

    /// Executes one decoded/raw victim transaction against `self.revm_core` on `bee6ae33`.
    ///
    /// **Merge hook for `@integrator-2` (`w4c-revm-unify`)**: once `RevmCoreInner::simulate_victim_tx_inproc`
    /// is merged from `wt/w4c-revm-unify`, replace the body below with a 5-line delegation to
    /// `self.revm_core.simulate_victim_tx_inproc(&WireVictimTxSimReq { ... })`, mapping
    /// `WireVictimTxSimOutcome` (`state_diff`, `touched_addresses`, `logs`, `status`, `gas_used`)
    /// directly into [`VictimTxR1Outcome`]!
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
        deadline_ms_from_now: Option<u64>,
    ) -> Result<VictimTxR1Outcome, String> {
        let _ = raw_tx_opt; // Ready merge hook for `WireVictimTxSimReq::raw_tx` in `w4c-revm-unify`.
        let wire_req = WireMdbxDirtyEdgeReq {
            chain_id,
            parent_hash,
            target_env: target_env.clone(),
            blob_base_fee: None,
            required_code_bundle_ids: Vec::new(),
            shared_state_overrides: base_overrides.to_vec(),
            default_recorder_code_bundle_id: None,
            harness_addresses: Vec::new(),
            edges: vec![WireMdbxDirtyEdgeInput {
                id: Some("victim-r1".to_string()),
                from,
                to,
                data,
                value,
                gas_limit: gas_limit.max(21_000),
                gas_price: Some(gas_price.unwrap_or(target_env.base_fee_per_gas)),
                recorder: None,
                recorder_code_bundle_id: None,
                extra_overrides: Vec::new(),
            }],
            max_threads: Some(1),
            deadline_ms_from_now,
            skip_witness: false,
            touched_accounts_aware: true,
        };
        let resp = self.revm_core.run_dirty_edges_inproc(&wire_req, true)?;
        if !resp.ok {
            return Ok(VictimTxR1Outcome {
                ok: false,
                status: false,
                reason: Some(
                    resp.fallback_reason
                        .unwrap_or_else(|| "victim_r1_revm_not_ok".to_string()),
                ),
                ..VictimTxR1Outcome::default()
            });
        }
        let Some(det) = resp.results.into_iter().next() else {
            return Ok(VictimTxR1Outcome {
                ok: false,
                status: false,
                reason: Some("victim_r1_empty_result".to_string()),
                ..VictimTxR1Outcome::default()
            });
        };
        let mut touched = BTreeSet::new();
        touched.insert(to);
        for a in det.touched_accounts {
            touched.insert(a);
        }
        for (a, _) in &det.wire.witnessed_slots {
            touched.insert(*a);
        }
        let ok = det.wire.ok;
        let status = det.wire.ok && det.wire.status_ok;
        let reason = if !ok {
            Some(
                det.wire
                    .error
                    .unwrap_or_else(|| "victim_r1_exec_error".to_string()),
            )
        } else if !status {
            Some("victim_reverted".to_string())
        } else {
            None
        };
        Ok(VictimTxR1Outcome {
            ok,
            status,
            gas_used: det.wire.gas_used,
            state_diff: CanonicalStateDiff::default(),
            touched_addresses: touched.into_iter().collect(),
            logs: Vec::new(),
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
                reason: Some("cancelled_before_victim_r1".to_string()),
                ..VictimTxR1Outcome::default()
            });
        }

        // R-29: Enforce HotPoolTier admission BEFORE simulating victim tx (for PublicMempool /
        // MevBlocker, `BestEffortMempool` sheds immediately whenever HighPriority is active or
        // saturated so mempool spam NEVER starves StateStream / Servo / MevShare!).
        let _hot_permit = match try_acquire_hot_pool_permit(req.hot_pool_tier) {
            Ok(p) => p,
            Err(rej) => {
                return Ok(VictimTxR1Outcome {
                    ok: false,
                    status: false,
                    reason: Some(format!("hot_pool_rejected:{rej:?}")),
                    ..VictimTxR1Outcome::default()
                });
            }
        };

        match req.payload {
            OrderflowPayload::PublicMempool {
                from, to, raw_tx, ..
            } => {
                let decoded = match decode_raw_eip2718_tx(raw_tx.as_ref(), Some(*from), *to) {
                    Ok(d) => d,
                    Err(_) => {
                        return Ok(VictimTxR1Outcome {
                            ok: false,
                            status: false,
                            reason: Some("victim_raw_tx_decode_failed".to_string()),
                            ..VictimTxR1Outcome::default()
                        });
                    }
                };
                let Some(target_to) = decoded.to else {
                    return Ok(VictimTxR1Outcome {
                        ok: true,
                        status: true,
                        reason: Some("victim_contract_creation_ignored".to_string()),
                        ..VictimTxR1Outcome::default()
                    });
                };
                let mut out = self.simulate_single_victim_call_inproc(
                    req.chain_id,
                    req.parent_hash,
                    req.target_env,
                    req.base_overrides,
                    decoded.from,
                    target_to,
                    decoded.data,
                    decoded.value,
                    decoded.gas_limit,
                    decoded.gas_price,
                    Some(raw_tx),
                    req.deadline_ms_from_now,
                )?;
                let mut touched: BTreeSet<Address> = out.touched_addresses.into_iter().collect();
                touched.insert(target_to);
                for a in decoded.access_list_addresses {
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

        if parsed.calls.is_empty() {
            return Ok(VictimTxR1Outcome {
                ok: true,
                status: true,
                gas_used: 0,
                state_diff: parsed.state_diff,
                touched_addresses: parsed.touched_addresses.into_iter().collect(),
                logs: parsed.logs,
                reason: None,
            });
        }

        let mut agg_gas = 0u64;
        let mut agg_diff = parsed.state_diff;
        let mut agg_touched = parsed.touched_addresses;
        let mut agg_logs = parsed.logs;

        for call in &parsed.calls {
            if req.cancel_flag.load(Ordering::Acquire) {
                return Ok(VictimTxR1Outcome {
                    ok: false,
                    status: false,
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
                    gas_used: agg_gas,
                    state_diff: agg_diff,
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

        let (claim_program_bytes, _prog_id) = compile_claim_runtime_program(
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

        // Build isolated proof envelope over `RevmCoreInner` (0 Alchemy CU) measuring:
        // [pre ETH balance, pre ERC20 balances..., claim execute(script), post ETH balance, post ERC20 balances...]
        let mut bal_of_exec_cd = Vec::with_capacity(36);
        bal_of_exec_cd.extend_from_slice(&[0x70, 0xa0, 0x82, 0x31]);
        bal_of_exec_cd.extend_from_slice(&[0u8; 12]);
        bal_of_exec_cd.extend_from_slice(self.executor_address.as_slice());
        let bal_of_exec_bytes = Bytes::from(bal_of_exec_cd);

        let mut eth_probe_cd = [0u8; 32];
        eth_probe_cd[12..32].copy_from_slice(self.executor_address.as_slice());
        let eth_probe_bytes = Bytes::copy_from_slice(&eth_probe_cd);

        let target_env = UnifiedOpportunityEvaluator::build_target_env_for_snapshot(
            snapshot,
            target_block,
            None,
            "claim",
        );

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
        let resp = self.revm_core.execute_r2_probes_core(&r2_req)?;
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

        let surplus_bi = if inst.token_out.is_zero() {
            native_delta_bi.clone()
        } else {
            primary_erc20_delta.ok_or_else(|| "missing primary token_out delta".to_string())?
        };
        let surplus_amount = bigint_to_u256_checked(&surplus_bi)
            .filter(|v| !v.is_zero())
            .ok_or_else(|| format!("non-positive claim surplus: {surplus_bi}"))?;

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
            natural_surplus: surplus_amount,
            quoted_surplus: surplus_amount,
            rounding_raw_units: U256::ZERO,
            allow_sibling_positive_inflow: true,
        };

        let claim_token = if inst.token_out.is_zero() {
            self.weth_address
        } else {
            inst.token_out
        };
        let claim_token_hex = format!("{claim_token:#x}");

        // Pre-compile exit legs for all candidate exit paths selected from canonical `BlockSnapshot`.
        let exit_edges = exit_edges_from_block_snapshot(snapshot, None);
        let candidates = select_claim_exit_paths(
            &claim_token_hex,
            &surplus_bi,
            &self.settlement_tokens,
            &exit_edges,
            self.configured_bribe_mode,
            self.max_exit_candidates,
            |tok, amt| value_token_in_weth_from_block_snapshot(snapshot, tok, amt),
        );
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
            surplus_amount,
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
    pub wallet_balance_wei: Option<U256>,
    pub funding_tokens: Vec<Address>,
    pub emit_l08_priced_addresses: bool,
    pub max_cached_enum_tables: usize,
    /// Maximum suspected all-revert edge IDs dispatched to `SingleLegSelfHealer` per frame.
    pub max_self_heal_suspected_edges_per_frame: usize,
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
            enum_threads: 4,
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
            verify_final_sweep_on_revm: false,
            default_gas_limit: 5_000_000,
            base_r2_overrides: Vec::new(),
            base_r3a_overrides: Vec::new(),
            forbidden_r2_harness_addresses: Vec::new(),
            required_code_bundle_ids: Vec::new(),
            wallet_balance_wei: None,
            funding_tokens: vec![WETH_ADDRESS],
            emit_l08_priced_addresses: false,
            max_cached_enum_tables: 32,
            max_self_heal_suspected_edges_per_frame: 16,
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

/// Structured summary of evaluated tasks for `gap-report-v2.json` aggregation (`B4`).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct EvaluatorGapReportSummary {
    pub total_tasks: u64,
    pub evaluated_tasks: u64,
    pub cancelled_tasks: u64,
    pub profitable_waves: u64,
    pub submitted_total: u64,
    pub we_won_count: u64,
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
        || lbl == "claim_no_provider"
        || lbl == "claim_unmatched"
        || lbl == "victim_raw_tx_decode_failed"
        || lbl == "victim_reverted"
        || lbl == "victim_no_touched_edges"
        || lbl == "victim_r1_failed"
        || lbl == "victim_r2_no_quotes"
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
    pub waves_submitted: AtomicU64,
    pub records: Mutex<Vec<UnifiedEvalRecord>>,
}

impl UnifiedEvaluatorMetrics {
    pub fn snapshot_records(&self) -> Vec<UnifiedEvalRecord> {
        self.records
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone()
    }

    /// Computes full structured gap-report counters directly from all evaluated task records (`B4`).
    pub fn gap_report_summary(&self) -> EvaluatorGapReportSummary {
        let records = self.snapshot_records();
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
            summary.evaluated_tasks = summary.evaluated_tasks.saturating_add(1);
            if rec.profitable {
                summary.profitable_waves = summary.profitable_waves.saturating_add(1);
                summary.submitted_total = summary.submitted_total.saturating_add(1);
                let accepted = matches!(
                    rec.disposition_kind,
                    Some(WaveDispositionKind::Submitted | WaveDispositionKind::DryRunSignedReady)
                );
                if accepted {
                    summary.we_won_count = summary.we_won_count.saturating_add(1);
                } else {
                    summary.missed_or_non_profitable =
                        summary.missed_or_non_profitable.saturating_add(1);
                }
            } else {
                summary.missed_or_non_profitable =
                    summary.missed_or_non_profitable.saturating_add(1);
            }
        }
        summary
    }

    /// Returns `(atomic_denominator, submitted_total, we_won_count)` matching the trailing 3 `u64`
    /// arguments of [`UnifiedTelemetrySink::write_gap_report_v2`] (`B4`).
    pub fn build_gap_report_inputs(&self) -> (u64, u64, u64) {
        let s = self.gap_report_summary();
        (s.evaluated_tasks, s.submitted_total, s.we_won_count)
    }

    /// Builds `(opportunities, non_adapted_or_unresolved)` matching the exact input types of
    /// [`UnifiedTelemetrySink::write_wide_cap_2000_recall`] (`B4`).
    pub fn build_wide_cap_recall_inputs(
        &self,
    ) -> (Vec<WideCapRecallOpportunity>, Vec<WideCapNonAdaptedEntry>) {
        let records = self.snapshot_records();
        let mut frames_per_block: HashMap<u64, u64> = HashMap::new();
        for rec in &records {
            *frames_per_block.entry(rec.target_block).or_insert(0) += 1;
        }
        let mut opportunities = Vec::new();
        let mut non_adapted = Vec::new();
        for (idx, rec) in records.iter().enumerate() {
            let tx_hash = format!(
                "{:#x}",
                keccak256(format!(
                    "{}:{}:{}:{}",
                    rec.stream_name, rec.target_block, rec.seq, rec.task_id
                ))
            );
            if is_unresolved_or_non_adapted_outcome(rec) {
                non_adapted.push(WideCapNonAdaptedEntry {
                    block_number: rec.target_block,
                    tx_hash,
                    reason: rec.outcome_label.clone(),
                    total_builder_payment_ueth: 0.0,
                });
                continue;
            }
            let submitted = rec.profitable
                && matches!(
                    rec.disposition_kind,
                    Some(WaveDispositionKind::Submitted | WaveDispositionKind::DryRunSignedReady)
                );
            let gap_verdict = if submitted {
                "WE_WON"
            } else if rec.sized_cycle_count > 0 {
                "LOSS_NO_POSITIVE_EV"
            } else {
                "LOSS_FILTERED_OR_TIMEOUT"
            };
            let pipeline_stage_verdict = if submitted {
                "WE_WON"
            } else if rec.sized_cycle_count > 0 {
                "SIMULATED_NOT_PROFITABLE"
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
            let blockers = if submitted {
                Vec::new()
            } else {
                vec![rec.outcome_label.clone()]
            };
            opportunities.push(WideCapRecallOpportunity {
                block_number: rec.target_block,
                tx_hash,
                tx_index: u32::try_from(idx).unwrap_or(u32::MAX),
                block_builder: rec.stream_name.clone(),
                total_builder_payment_wei: rec.coinbase_bid_wei.to_string(),
                total_builder_payment_ueth: bid_ueth,
                gap_verdict: gap_verdict.to_string(),
                pipeline_stage_verdict: pipeline_stage_verdict.to_string(),
                pipeline_stage_detail: rec.outcome_label.clone(),
                directional_legs_count: u32::try_from(rec.winning_edge_ids.len()).unwrap_or(0),
                evaluated_frames_in_block,
                matched_frame: Some(WideCapMatchedFrame {
                    stream_name: rec.stream_name.clone(),
                    connection_epoch: 1,
                    seq: rec.seq,
                    same_builder_stream: rec.source == OpportunitySource::StateStream,
                    eval_outcome: rec.outcome_label.clone(),
                    eval_ms: rec.eval_ms as f64,
                    used_frozen_closure: true,
                }),
                rank_in_2000: (rec.enum_cycles_found > 0).then_some(1),
                dfs_rank_in_2000: (rec.enum_cycles_found > 0).then_some(1),
                rank_in_112: (rec.selected_seat_count > 0).then_some(1),
                in_bucket_rank: (rec.selected_seat_count > 0).then_some(1),
                seat_in_28: (rec.selected_seat_count > 0).then_some(1),
                spread_bps: None,
                r2_all_prop_amm_legs_valid: rec.enum_cycles_found > 0,
                enum_table_all_prop_amm_legs_admitted: rec.enum_cycles_found > 0,
                r3a_executed: rec.sized_cycle_count > 0,
                r3a_pos_gross: !rec.gross_profit_wei.is_zero(),
                r3a_pos_est_net: !rec.net_profit_wei.is_zero(),
                submitted,
                our_bid_wei: rec.coinbase_bid_wei.to_string(),
                wide_cap_replayed: true,
                wide_cap_used_frozen_closure: true,
                wide_cap_total_candidates: u32::try_from(rec.enum_cycles_found)
                    .unwrap_or(u32::MAX),
                blockers,
            });
        }
        (opportunities, non_adapted)
    }
}

type EnumTableCacheKey = (u64, B256, u64);
/// Shared per-block seat template cache key (`(block_hash, seat_edge_ids)`).
pub type SeatTemplateCacheKey = (B256, Vec<String>);
/// Shared per-block seat template cache entry (`(cached_template, optional_custom_coarse_amounts)`).
pub type SeatTemplateCacheMap =
    HashMap<SeatTemplateCacheKey, Option<(CachedCycleTemplate, Option<Vec<U256>>)>>;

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
    pre_sizing_seeder: Option<Arc<dyn PreSizingStateSeeder>>,
    claim_provider: Option<Arc<dyn ClaimOpportunityProvider>>,
    enum_table_cache: Mutex<HashMap<EnumTableCacheKey, Arc<UnifiedEnumTable>>>,
    precomputed_tables_by_block: Mutex<HashMap<u64, Arc<UnifiedEnumTable>>>,
    seat_template_cache: Arc<RwLock<SeatTemplateCacheMap>>,
    last_synced_marks_block: AtomicU64,
    metrics: Arc<UnifiedEvaluatorMetrics>,
    next_trace_id: AtomicU64,
    next_nonce: AtomicU64,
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
            pre_sizing_seeder: None,
            claim_provider: None,
            enum_table_cache: Mutex::new(HashMap::new()),
            precomputed_tables_by_block: Mutex::new(HashMap::new()),
            seat_template_cache: Arc::new(RwLock::new(HashMap::new())),
            last_synced_marks_block: AtomicU64::new(0),
            metrics: Arc::new(UnifiedEvaluatorMetrics::default()),
            next_trace_id: AtomicU64::new(100),
            next_nonce: AtomicU64::new(1),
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

    pub fn with_pre_sizing_seeder(mut self, seeder: Arc<dyn PreSizingStateSeeder>) -> Self {
        self.pre_sizing_seeder = Some(seeder);
        self
    }

    pub fn with_claim_provider(mut self, provider: Arc<dyn ClaimOpportunityProvider>) -> Self {
        self.claim_provider = Some(provider);
        self
    }

    pub fn with_shared_seat_template_cache(
        mut self,
        cache: Arc<RwLock<SeatTemplateCacheMap>>,
    ) -> Self {
        self.seat_template_cache = cache;
        self
    }

    pub fn seat_template_cache(&self) -> Arc<RwLock<SeatTemplateCacheMap>> {
        Arc::clone(&self.seat_template_cache)
    }

    pub fn with_starting_nonce(self, nonce: u64) -> Self {
        self.next_nonce.store(nonce, Ordering::Release);
        self
    }

    pub fn insert_precomputed_enum_table(&self, block_number: u64, table: Arc<UnifiedEnumTable>) {
        self.precomputed_tables_by_block
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .insert(block_number, table);
    }

    pub fn config(&self) -> &UnifiedEvaluatorConfig {
        &self.config
    }

    pub fn metrics(&self) -> &Arc<UnifiedEvaluatorMetrics> {
        &self.metrics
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

    fn resolve_committed_bundle(
        &self,
        task: &OpportunityTask,
        ctx: &OpportunityEvalContext<'_>,
    ) -> Arc<CommittedBlockBundle> {
        let cur = ctx.r2_overlay.current_committed_bundle();
        if cur.snapshot.block_number == task.block_snapshot.block_number
            && cur.snapshot.block_hash == task.block_snapshot.block_hash
            && cur.snapshot.graph_generation == task.block_snapshot.graph_generation
        {
            return cur;
        }
        Arc::new(CommittedBlockBundle {
            snapshot: Arc::clone(&task.block_snapshot),
            registered_probes: Arc::clone(&cur.registered_probes),
            execution_epoch: task.block_snapshot.execution_epoch,
        })
    }

    fn get_or_build_enum_table(
        &self,
        snapshot: &BlockSnapshot,
    ) -> Result<Arc<UnifiedEnumTable>, String> {
        if let Some(tbl) = self
            .precomputed_tables_by_block
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .get(&snapshot.block_number)
            .cloned()
        {
            return Ok(tbl);
        }
        let key: EnumTableCacheKey = (
            snapshot.block_number,
            snapshot.block_hash,
            snapshot.graph_generation,
        );
        {
            let guard = self
                .enum_table_cache
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            if let Some(tbl) = guard.get(&key) {
                return Ok(Arc::clone(tbl));
            }
        }
        let built = Arc::new(UnifiedEnumTable::from_block_snapshot(
            snapshot,
            self.config.weth_address,
            true,
        )?);
        let mut guard = self
            .enum_table_cache
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        if guard.len() >= self.config.max_cached_enum_tables.max(1) {
            guard.clear();
        }
        guard.insert(key, Arc::clone(&built));
        Ok(built)
    }

    fn default_r2_quotes_for_frame(
        &self,
        bundle: &CommittedBlockBundle,
        frame: &StreamFrameSnapshot,
        table: &UnifiedEnumTable,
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
        let state_diff = parse_canonical_hex_diff(&frame.merged_state_diff);
        let r2_overrides =
            merge_r2_overrides_with_state_diff(&self.config.base_r2_overrides, &state_diff);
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
            exec_state_diff: &state_diff,
            state_diff_digest,
            target_edge_ids: &expanded.registered_probe_edge_ids,
            probes: &bundle.registered_probes,
            base_r2_overrides: &r2_overrides,
            required_code_bundle_ids: &self.config.required_code_bundle_ids,
            default_recorder_code_bundle_id: None,
            harness_addresses: &self.config.forbidden_r2_harness_addresses,
            deadline_ms_from_now: Some(remaining_ms),
            is_replay: ctx.entry_mode != mev_contracts::EntryMode::Live,
        };
        match probe_exec.execute_batch_on_hot_pool(
            &req,
            ctx.r2_overlay.overlay_store().inner_store(),
            cancel_flag.as_ref(),
            || {
                ctx.r2_overlay.is_context_committed()
                    && ctx.r2_overlay.current_execution_epoch() == bundle.execution_epoch
            },
            ctx.clock,
        ) {
            Ok(batch_out) => {
                out.r2_probed_count = batch_out.dirty_probed as usize;
                out.active_quotes = batch_out.fresh_positive_quotes;
                for eid in batch_out.failed_edge_ids {
                    out.raw_disabled_edge_ids.insert(eid);
                }
                out.touched_accounts_by_edge = batch_out.touched_accounts_by_edge;
                out.r2_quote_facts = batch_out.recorded_quotes;
                Ok(out)
            }
            Err(_) => Ok(out),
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
        let effective_tier = if task.source == OpportunitySource::PublicMempool {
            HotPoolTier::BestEffortMempool
        } else {
            task.tier
        };

        let r1 = self.victim_tx_simulator.simulate_victim_r1(&VictimTxR1Request {
            source: task.source,
            chain_id: self.config.chain_id,
            parent_block: bundle.snapshot.block_number,
            parent_hash: bundle.snapshot.block_hash,
            target_env: &target_env,
            payload,
            base_overrides: &self.config.base_r3a_overrides,
            hot_pool_tier: effective_tier,
            deadline_ms_from_now: Some(remaining_ms),
            cancel_flag: &task.cancel_token,
        })?;

        if !r1.ok || !r1.status {
            let reason = r1.reason.unwrap_or_else(|| {
                if !r1.ok {
                    "victim_r1_failed".to_string()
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

        // Read fresh Bucket B passive overlay quotes for secondary freshness context.
        let mut passive_by_eid: HashMap<String, (U256, U256)> = HashMap::new();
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
                passive_by_eid.insert(q.edge_id.clone(), (q.amount_in, q.amount_out));
                out.passive_quotes
                    .push(EdgeQuote::new(q.edge_id.clone(), q.amount_in, q.amount_out));
            }
        }

        // Split candidate edges into registered R2 probes (lock-free read from `CommittedBlockBundle`)
        // vs non-probe-registered public edges.
        let max_probes = self.config.max_r2_probe_edges.max(1);
        let mut registered_targets: Vec<String> = Vec::new();
        let mut non_probe_targets: Vec<String> = Vec::new();
        for eid in candidate_edges {
            if bundle.registered_probes.contains_key(&eid) {
                if registered_targets.len() < max_probes {
                    registered_targets.push(eid);
                } else {
                    out.r2_cap_hits = out.r2_cap_hits.saturating_add(1);
                }
            } else {
                non_probe_targets.push(eid);
            }
        }

        // Execute R2 probes against the post-victim `effective_state_diff` on `HOT_POOL`
        // (ZERO locks held across REVM calls; R-29 BestEffortMempool check for PublicMempool!).
        if !registered_targets.is_empty() {
            if let Some(probe_exec) = ctx.r2_overlay.probe_executor() {
                let best_effort_permit = if effective_tier == HotPoolTier::BestEffortMempool {
                    match try_acquire_hot_pool_permit(HotPoolTier::BestEffortMempool) {
                        Ok(p) => Some(p),
                        Err(rej) => {
                            return Ok(Err(format!("hot_pool_rejected:{rej:?}")));
                        }
                    }
                } else {
                    None
                };
                // Release best-effort permit right before `execute_batch_on_hot_pool` enters
                // `HOT_POOL`, after confirming HighPriority is idle & best-effort is unsaturated.
                drop(best_effort_permit);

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
                    earliest_expires_at_ms: now_ms.saturating_add(5_000) as f64,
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
                let r2_overrides = merge_r2_overrides_with_state_diff(
                    &self.config.base_r2_overrides,
                    &effective_state_diff,
                );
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
                    base_r2_overrides: &r2_overrides,
                    required_code_bundle_ids: &self.config.required_code_bundle_ids,
                    default_recorder_code_bundle_id: None,
                    harness_addresses: &self.config.forbidden_r2_harness_addresses,
                    deadline_ms_from_now: Some(rem_r2_ms),
                    is_replay: ctx.entry_mode != mev_contracts::EntryMode::Live,
                };
                if let Ok(batch_out) = probe_exec.execute_batch_on_hot_pool(
                    &req,
                    ctx.r2_overlay.overlay_store().inner_store(),
                    task.cancel_token.as_ref(),
                    || {
                        ctx.r2_overlay.is_context_committed()
                            && ctx.r2_overlay.current_execution_epoch() == bundle.execution_epoch
                    },
                    ctx.clock,
                ) {
                    out.r2_probed_count = batch_out.dirty_probed as usize;
                    out.active_quotes = batch_out.fresh_positive_quotes;
                    for eid in batch_out.failed_edge_ids {
                        out.raw_disabled_edge_ids.insert(eid);
                    }
                    out.touched_accounts_by_edge = batch_out.touched_accounts_by_edge;
                    out.r2_quote_facts = batch_out.recorded_quotes;
                }
            }
        }

        // Anchor non-probe-registered victim-touched edges (e.g. MEV-Share hint pools or public
        // pools without a PropAMM R2 probe) into `active_quotes` using Bucket B or base quotes so
        // `UnifiedEnumKernel::enumerate` runs in `OverlayAnchored` mode anchored on the victim!
        let mut active_eids: HashSet<String> = out
            .active_quotes
            .iter()
            .map(|q| q.edge_id.clone())
            .collect();
        for eid in non_probe_targets {
            if active_eids.contains(&eid)
                || out.raw_disabled_edge_ids.contains(&eid)
                || table.is_base_disabled_or_standby(&eid)
            {
                continue;
            }
            if let Some(&(ai, ao)) = passive_by_eid
                .get(&eid)
                .or_else(|| table.base_quotes().get(&eid))
            {
                if !ai.is_zero() && !ao.is_zero() {
                    active_eids.insert(eid.clone());
                    out.active_quotes.push(EdgeQuote::new(eid, ai, ao));
                }
            }
        }

        if out.active_quotes.is_empty() && out.passive_quotes.is_empty() {
            return Ok(Err("victim_r2_no_quotes".to_string()));
        }

        Ok(Ok((out, effective_state_diff)))
    }

    fn effective_timestamps(
        &self,
        task_received_at_ms: u64,
        frame_opt: Option<&StreamFrameSnapshot>,
        clock: &dyn RuntimeClock,
    ) -> (u64, u64, u64, u64) {
        let eval_started_at_ms = clock.now_unix_ms();
        // If `task_received_at_ms` is within 60s behind `clock.now_unix_ms()` (live or already
        // rebased clock), preserve exact queue delay; if replaying historical timestamps under
        // `RebasedWall1xClock` / `SystemClock`, rebase relative TTL cleanly against `eval_started_at_ms`.
        let received_at_ms = if task_received_at_ms > 0
            && task_received_at_ms <= eval_started_at_ms
            && eval_started_at_ms.saturating_sub(task_received_at_ms) <= 60_000
        {
            task_received_at_ms
        } else {
            eval_started_at_ms
        };
        let quote_expiry_ms = if let Some(fr) = frame_opt {
            if fr.earliest_expires_at_ms > fr.received_at_ms && fr.received_at_ms > 0.0 {
                let ttl = (fr.earliest_expires_at_ms - fr.received_at_ms).round() as u64;
                received_at_ms.saturating_add(ttl.clamp(500, 60_000))
            } else {
                received_at_ms.saturating_add(5_000)
            }
        } else {
            received_at_ms.saturating_add(5_000)
        };
        let frame_deadline_ms = received_at_ms.saturating_add(self.config.eval_budget_ms);
        (
            received_at_ms,
            eval_started_at_ms,
            quote_expiry_ms,
            frame_deadline_ms,
        )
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

    #[allow(clippy::too_many_arguments)]
    fn submit_and_record_settled_wave(
        &self,
        ctx: &OpportunityEvalContext<'_>,
        winner: &SettledWaveResult,
        trace_id: i64,
        parent_block: u64,
        parent_block_hash: B256,
        stream_name: &str,
        connection_epoch: u64,
        seq: u64,
        received_at_ms: u64,
        eval_started_at_ms: u64,
        r2_ms: f64,
        enum_ms: f64,
        r3a_ms: f64,
        r2_probed_count: usize,
        r2_cap_hits: usize,
        cycles_evaluated: usize,
        r3a_trials: usize,
        recording_facts: RecordedEvaluationFacts,
        is_state_stream: bool,
    ) -> Result<WaveDisposition, String> {
        let total_ms = ctx
            .clock
            .now_unix_ms()
            .saturating_sub(eval_started_at_ms)
            .max(1) as f64;

        let staged_log = StateStreamLogRecord {
            stream_name: stream_name.to_string(),
            connection_epoch,
            target_block: winner.wave_candidate.target_block,
            seq,
            outcome: StateStreamEvalOutcome::ProfitableOpportunity,
            venues: 1,
            slots: 1,
            probed: u32::try_from(r2_probed_count).unwrap_or(u32::MAX),
            cycles: u32::try_from(cycles_evaluated).unwrap_or(u32::MAX),
            r2_cap: u32::try_from(r2_cap_hits).unwrap_or(u32::MAX),
            r2_ms,
            enum_ms,
            r3a_ms,
            r3a_build_ms: 0.1,
            r3a_rust_ms: r3a_ms,
            total_ms,
            closure_fallback: false,
            received_at_ms,
            queued_at_ms: received_at_ms,
            eval_started_at_ms,
            first_wave_ready_at_ms: None,
            r2_cache_hit: Some(0),
            r2_wit_hit: Some(0),
            r2_dirty: Some(u32::try_from(r2_probed_count).unwrap_or(u32::MAX)),
            r2_loc_hit: None,
            r2_loc_ms: None,
            r3a_trials: Some(u32::try_from(r3a_trials).unwrap_or(u32::MAX)),
            best_gross_wei: Some(winner.wave_candidate.gross_profit_wei.to_string()),
            gas_used: Some(winner.wave_candidate.gas_limit),
            reason: None,
        };

        // 1. Submit wave through unified `WaveSink` (pre-sign `< 1 µs` validator -> real `fast_sign`
        //    stamping `first_wave_ready_at_ms` strictly POST-SIGN -> post-sign check -> Stage 6.5 safety!).
        let disp = ctx.wave_sink.submit_wave(&winner.wave_candidate, ctx.clock);

        // 2. Stage profitable frame on `UnifiedTelemetrySink` (if present for State-Stream) right
        //    before calling `record_wave_disposition` so `record_wave_disposition` remains the SOLE
        //    writer of terminal profitable `frame_lifecycle`, `frame_submitted_mark`, and `S9_SIGN_WIRE`!
        if is_state_stream {
            if let Some(ref sink) = self.telemetry_sink {
                let mut log_rec = staged_log;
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
                    amount_in_weth: winner.economics.gross_profit_wei.to_string(),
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
                let _ = sink.stage_profitable_frame_for_disposition(PendingProfitableFrame {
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
                });
            }
        }

        // 3. Record terminal disposition via `TelemetryAndJournal::record_wave_disposition`.
        ctx.telemetry.record_wave_disposition(&disp)?;
        self.metrics.waves_submitted.fetch_add(1, Ordering::Relaxed);
        Ok(disp)
    }

    #[allow(clippy::too_many_arguments)]
    fn emit_non_profitable_state_stream_completion(
        &self,
        trace_id: i64,
        stream_name: &str,
        connection_epoch: u64,
        seq: u64,
        target_block: u64,
        parent_block: u64,
        parent_block_hash: B256,
        received_at_ms: u64,
        eval_started_at_ms: u64,
        outcome: StateStreamEvalOutcome,
        reason: Option<String>,
        r2_ms: f64,
        enum_ms: f64,
        r3a_ms: f64,
        r2_probed: usize,
        r2_cap: usize,
        cycles: usize,
        r3a_trials: usize,
        recording_facts: RecordedEvaluationFacts,
        clock: &dyn RuntimeClock,
    ) {
        let Some(ref sink) = self.telemetry_sink else {
            return;
        };
        let total_ms = clock
            .now_unix_ms()
            .saturating_sub(eval_started_at_ms)
            .max(1) as f64;
        let _ = sink.record_state_stream_frame_complete(&FrameCompletionRecord {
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
                venues: 1,
                slots: 1,
                probed: u32::try_from(r2_probed).unwrap_or(u32::MAX),
                cycles: u32::try_from(cycles).unwrap_or(u32::MAX),
                r2_cap: u32::try_from(r2_cap).unwrap_or(u32::MAX),
                r2_ms,
                enum_ms,
                r3a_ms,
                r3a_build_ms: 0.0,
                r3a_rust_ms: r3a_ms,
                total_ms,
                closure_fallback: false,
                received_at_ms,
                queued_at_ms: received_at_ms,
                eval_started_at_ms,
                first_wave_ready_at_ms: None,
                r2_cache_hit: Some(0),
                r2_wit_hit: Some(0),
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
        });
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
        let nonce = self.next_nonce.fetch_add(1, Ordering::Relaxed);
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

        let claim_outcome = evaluate_claim_opportunity(
            &claim_input,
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
            let disp = self.submit_and_record_settled_wave(
                ctx,
                &winner,
                trace_id,
                bundle.snapshot.block_number,
                bundle.snapshot.block_hash,
                "claim",
                1,
                task.task_id,
                received_at_ms,
                eval_started_at_ms,
                0.0,
                0.0,
                ctx.clock
                    .now_unix_ms()
                    .saturating_sub(eval_started_at_ms) as f64,
                0,
                0,
                claim_outcome.evaluated_candidates.len(),
                claim_outcome.evaluated_candidates.len(),
                empty_recording_facts(),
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

    /// Evaluates one unified [`OpportunityTask`] (ALL 7 sources) and returns both the
    /// [`OpportunityEvalOutcome`] and detailed [`UnifiedEvalRecord`].
    pub fn evaluate_opportunity_task_detailed(
        &self,
        task: &OpportunityTask,
        ctx: &OpportunityEvalContext<'_>,
    ) -> Result<(OpportunityEvalOutcome, UnifiedEvalRecord), String> {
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
        let connection_epoch = frame_opt.map(|f| f.connection_epoch).unwrap_or(1);
        let seq = frame_opt.map(|f| f.seq).unwrap_or(task.task_id);

        let bundle = self.resolve_committed_bundle(task, ctx);
        let target_block = task
            .target_block
            .unwrap_or_else(|| bundle.snapshot.block_number.saturating_add(1));
        let (received_at_ms, eval_started_at_ms, mut quote_expiry_ms, mut frame_deadline_ms) =
            self.effective_timestamps(task.received_at_ms, frame_opt, ctx.clock);

        // Emit frame ingress telemetry on `UnifiedTelemetrySink` when handling State-Stream frames.
        if let (Some(frame), Some(sink)) = (frame_opt, self.telemetry_sink.as_ref()) {
            let mut ingress_snap = frame.clone();
            ingress_snap.received_at_ms = received_at_ms as f64;
            ingress_snap.earliest_expires_at_ms = quote_expiry_ms as f64;
            let _ = sink.record_state_stream_frame_ingress(
                trace_id,
                &ingress_snap,
                &frame.ws_url,
                bundle.snapshot.block_number,
                &format!("{:#x}", bundle.snapshot.block_hash),
                self.config.emit_l08_priced_addresses,
            );
        }

        // Pre-flight R-21 cancellation check.
        if task.cancel_token.load(Ordering::Acquire) {
            self.metrics.cancelled_tasks.fetch_add(1, Ordering::Relaxed);
            if is_state_stream {
                self.emit_non_profitable_state_stream_completion(
                    trace_id,
                    &stream_name,
                    connection_epoch,
                    seq,
                    target_block,
                    bundle.snapshot.block_number,
                    bundle.snapshot.block_hash,
                    received_at_ms,
                    eval_started_at_ms,
                    StateStreamEvalOutcome::DeadlineOrAborted,
                    Some("cancelled_before_eval".to_string()),
                    0.0,
                    0.0,
                    0.0,
                    0,
                    0,
                    0,
                    0,
                    empty_recording_facts(),
                    ctx.clock,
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
            self.metrics
                .records
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .push(rec.clone());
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
            self.metrics
                .records
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .push(rec.clone());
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
        let table = self.get_or_build_enum_table(&bundle.snapshot)?;
        if table.edge_count() == 0 {
            if is_state_stream {
                self.emit_non_profitable_state_stream_completion(
                    trace_id,
                    &stream_name,
                    connection_epoch,
                    seq,
                    target_block,
                    bundle.snapshot.block_number,
                    bundle.snapshot.block_hash,
                    received_at_ms,
                    eval_started_at_ms,
                    StateStreamEvalOutcome::NoOverlayCycles,
                    Some("empty_topology".to_string()),
                    0.0,
                    0.0,
                    0.0,
                    0,
                    0,
                    0,
                    0,
                    empty_recording_facts(),
                    ctx.clock,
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
            self.metrics
                .records
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .push(rec.clone());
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
        let is_victim_backrun = matches!(
            task.source,
            OpportunitySource::PublicMempool
                | OpportunitySource::MevBlocker
                | OpportunitySource::Servo
                | OpportunitySource::MevShare
        );
        let (mut r2_bundle, effective_state_diff) = if let Some(frame) = frame_opt {
            let b = if let Some(ref provider) = self.r2_quote_provider {
                provider.resolve_frame_r2_quotes(&bundle, frame, &table, ctx)?
            } else {
                self.default_r2_quotes_for_frame(
                    &bundle,
                    frame,
                    &table,
                    ctx,
                    frame_deadline_ms,
                    &task.cancel_token,
                )?
            };
            let mut sd = parse_canonical_hex_diff(&frame.merged_state_diff);
            if let Some(ref task_ov) = task.state_diff_overlay {
                merge_canonical_state_diffs(&mut sd, &parse_canonical_hex_diff(task_ov));
            }
            (b, sd)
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
                    self.metrics
                        .records
                        .lock()
                        .unwrap_or_else(|p| p.into_inner())
                        .push(rec.clone());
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

        let sh_epoch = ctx.r2_overlay.current_self_heal_epoch();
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

        let (cycles, active_quote_map, effective_disabled) =
            if is_state_stream
                || is_victim_backrun
                || !r2_bundle.active_quotes.is_empty()
                || !r2_bundle.passive_quotes.is_empty()
            {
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
            let required_role_mask = if !r2_bundle.active_quotes.is_empty() {
                1
            } else {
                3
            };
            let enum_res = UnifiedEnumKernel::enumerate(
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
            )?;
            let mut active_map = HashMap::with_capacity(ov.admitted_edges.len());
            for adm in &ov.admitted_edges {
                active_map.insert(adm.edge_id.clone(), (adm.amount_in, adm.amount_out));
            }
            (enum_res.cycles, active_map, ov.effective_disabled)
        } else {
            let enum_res = UnifiedEnumKernel::enumerate(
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
            )?;
            (
                enum_res.cycles,
                HashMap::new(),
                BTreeSet::new(),
            )
        };
        let enum_ms = ctx.clock.now_unix_ms().saturating_sub(enum_t0) as f64;
        let enum_cycles_found = cycles.len();

        if cycles.is_empty() {
            let was_cancelled = task.cancel_token.load(Ordering::Acquire);
            if is_state_stream {
                self.emit_non_profitable_state_stream_completion(
                    trace_id,
                    &stream_name,
                    connection_epoch,
                    seq,
                    target_block,
                    bundle.snapshot.block_number,
                    bundle.snapshot.block_hash,
                    received_at_ms,
                    eval_started_at_ms,
                    if was_cancelled {
                        StateStreamEvalOutcome::DeadlineOrAborted
                    } else {
                        StateStreamEvalOutcome::NoOverlayCycles
                    },
                    Some(if was_cancelled {
                        "cancelled_in_enum".to_string()
                    } else {
                        "no_cycles".to_string()
                    }),
                    r2_ms,
                    enum_ms,
                    0.0,
                    r2_bundle.r2_probed_count,
                    r2_bundle.r2_cap_hits,
                    0,
                    0,
                    RecordedEvaluationFacts {
                        r2_quotes: r2_bundle.r2_quote_facts,
                        ..empty_recording_facts()
                    },
                    ctx.clock,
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
            self.metrics
                .records
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .push(rec.clone());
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

        // Step 4: Unified 28-seat selection (`UnifiedSeatSelector::select`, Option A R-24 `224 -> 112 -> 28`)!
        let empty_marks = BTreeMap::new();
        let empty_rejected = HashSet::new();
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
            extra_marks: &empty_marks,
            weth_address: self.config.weth_address,
            disabled_edge_ids: &effective_disabled,
            rejected_pool_instance_keys: &empty_rejected,
            touched_instance_keys: &touched_instance_keys,
            incumbent_route_edge_ids: None,
            max_cycles: self.config.max_seats,
            distinct_scan_cap: self.config.scan_cap,
            multi_cycle_packing_enabled: self.config.multi_cycle_packing_enabled,
            requested_fine_top_k: None,
            use_two_sided_capacity: true,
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
                self.emit_non_profitable_state_stream_completion(
                    trace_id,
                    &stream_name,
                    connection_epoch,
                    seq,
                    target_block,
                    bundle.snapshot.block_number,
                    bundle.snapshot.block_hash,
                    received_at_ms,
                    eval_started_at_ms,
                    StateStreamEvalOutcome::NoOverlayCycles,
                    Some(reason.to_string()),
                    r2_ms,
                    enum_ms,
                    0.0,
                    r2_bundle.r2_probed_count,
                    r2_bundle.r2_cap_hits,
                    enum_candidate_count,
                    0,
                    RecordedEvaluationFacts {
                        r2_quotes: r2_bundle.r2_quote_facts,
                        enum_candidates: enum_candidate_facts,
                        ..empty_recording_facts()
                    },
                    ctx.clock,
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
            self.metrics
                .records
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .push(rec.clone());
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
        // build R-12 clean `r3a_overrides`, optionally demand-seed offline SQLite state, and run
        // unified `SizingEngine::size_and_settle` (`6-pt coarse + 4-pt fine + whale + 0x16 + 0x17`)!
        let mut r3a_t0 = ctx.clock.now_unix_ms();
        let Some(compiler) = self.route_compiler.as_ref() else {
            return Err("internal: missing route_compiler".to_string());
        };

        // Sync live block token-to-WETH valuation marks for configured `funding_tokens` ONLY
        // (~10-50 tokens, < 5 µs instead of iterating all 35k long-tail tokens on the hot path!).
        let prev_synced = self.last_synced_marks_block.load(Ordering::Acquire);
        if prev_synced != bundle.snapshot.block_number {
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
            if !ratios.is_empty() {
                compiler.sync_token_valuation_ratios(&ratios);
            }
            self.last_synced_marks_block
                .store(bundle.snapshot.block_number, Ordering::Release);
            let mut sc = self
                .seat_template_cache
                .write()
                .unwrap_or_else(|p| p.into_inner());
            if sc.len() > 2_048 {
                sc.clear();
            }
        }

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
        let mut seed_inputs: Vec<WireMdbxDirtyEdgeInput> = Vec::new();
        let mut seed_addresses: BTreeSet<Address> = BTreeSet::from([
            self.config.executor_address,
            self.config.owner_address,
            self.config.weth_address,
        ]);

        // Add WETH.balanceOf(executor) seed input when offline SQLite seeder is attached.
        if self.pre_sizing_seeder.is_some() {
            let mut bal_of_cd = vec![0x70, 0xa0, 0x82, 0x31];
            bal_of_cd.extend_from_slice(&[0u8; 12]);
            bal_of_cd.extend_from_slice(self.config.executor_address.as_slice());
            seed_inputs.push(WireMdbxDirtyEdgeInput {
                id: Some("weth-bal-seed".to_string()),
                from: self.config.owner_address,
                to: self.config.weth_address,
                data: Bytes::from(bal_of_cd),
                value: U256::ZERO,
                gas_limit: 200_000,
                gas_price: Some(target_env.base_fee_per_gas),
                recorder: None,
                recorder_code_bundle_id: None,
                extra_overrides: Vec::new(),
            });
        }

        // Helper to select a direct `token -> WETH` conversion tail edge for non-WETH cycles.
        let best_weth_tail_for = |flash_tok: Address, cycle_edges: &[String]| -> Option<String> {
            if flash_tok == self.config.weth_address {
                return None;
            }
            let cycle_set: HashSet<&str> = cycle_edges.iter().map(String::as_str).collect();
            let mut best: Option<(String, U256)> = None;
            for rec in &bundle.snapshot.static_topology.edges {
                if rec.token_in != flash_tok
                    || rec.token_out != self.config.weth_address
                    || cycle_set.contains(rec.edge_id.as_str())
                    || effective_disabled.contains(&rec.edge_id)
                    || (table.is_base_disabled_or_standby(&rec.edge_id)
                        && !active_quote_map.contains_key(&rec.edge_id))
                {
                    continue;
                }
                if let Some(&(ai, ao)) = active_quote_map
                    .get(&rec.edge_id)
                    .or_else(|| table.base_quotes().get(&rec.edge_id))
                {
                    if !ai.is_zero() && !ao.is_zero() {
                        let better = best.as_ref().is_none_or(|(_, prev_ao)| ao > *prev_ao);
                        if better {
                            best = Some((rec.edge_id.clone(), ao));
                        }
                    }
                }
            }
            best.map(|(eid, _)| eid)
        };

        for (seat_idx, seat) in selected_seats.iter().enumerate() {
            if task.cancel_token.load(Ordering::Acquire) {
                break;
            }
            let seat_cache_key: SeatTemplateCacheKey =
                (bundle.snapshot.block_hash, seat.edge_ids.clone());
            // Fast path when `pre_sizing_seeder` is not attached (live MDBX / warmed replay):
            // check `seat_template_cache` BEFORE touching `best_weth_tail_for` or `compile_cycle_template_only`!
            if self.pre_sizing_seeder.is_none() {
                let cached_hit = {
                    self.seat_template_cache
                        .read()
                        .unwrap_or_else(|p| p.into_inner())
                        .get(&seat_cache_key)
                        .cloned()
                };
                if let Some(hit) = cached_hit {
                    let Some((cached_tpl, seat_custom_coarse_u256)) = hit else {
                        continue;
                    };
                    let (mut conflict_resources, extra_conflict_resources) =
                        collect_cycle_conflict_resources(&seat.edge_ids, table.topology_index());
                    conflict_resources.extend(extra_conflict_resources);
                    let dependencies = if let Some(frame) = frame_opt {
                        let dep_addrs = ctx.r2_overlay.collect_wave_dependency_addresses(
                            &bundle,
                            &seat.edge_ids,
                            &r2_bundle.touched_accounts_by_edge,
                        );
                        ctx.r2_overlay
                            .overlay_store()
                            .with_tracker(&frame.stream_name, |tracker| {
                                resolve_wave_dependencies_from_frame(
                                    &seat.edge_ids,
                                    &r2_bundle.ownership,
                                    frame,
                                    &dep_addrs,
                                    tracker,
                                )
                            })
                            .flatten()
                            .unwrap_or_default()
                    } else {
                        WaveDependencyVersions::default()
                    };
                    let pre_balance_slot =
                        (cached_tpl.profit_token == self.config.weth_address).then_some(exec_weth_slot);
                    sizing_cycles.push(SizingCycleInput {
                        cycle_index: seat_idx as u32,
                        source: SizingCycleSource::CachedTemplate(Box::new(cached_tpl)),
                        conflict_resources,
                        dependencies,
                        pre_balance_slot,
                        gas_limit: Some(self.config.default_gas_limit),
                        standalone_tx_gas_measured: true,
                        custom_coarse_amounts: seat_custom_coarse_u256,
                        per_cycle_overrides: Vec::new(),
                    });
                    continue;
                }
            }

            // Detect whether this seat touches WETH or requires non-WETH flash + WETH profit tail.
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
            let (seat_amounts_bi, seat_custom_coarse_u256, seat_tail_eid) = if seat_touches_weth {
                (coarse_bigints.clone(), None, None)
            } else {
                let first_rot = compiler
                    .resolve_cycle_flash_rotations(&seat.edge_ids, 1)
                    .into_iter()
                    .next();
                if let Some(rot) = first_rot {
                    let scaled_bi: Vec<BigInt> = COARSE_WETH_AMOUNTS_WEI
                        .iter()
                        .filter_map(|&w| {
                            compiler.weth_to_token_amount(&rot.flash_token, &BigInt::from(w))
                        })
                        .filter(|a| a > &BigInt::from(0u8))
                        .collect();
                    let scaled_u256: Vec<U256> = scaled_bi
                        .iter()
                        .filter_map(crate::settlement::bigint_to_u256_checked)
                        .collect();
                    let flash_addr = rot.flash_token.parse::<Address>().ok();
                    let tail = flash_addr.and_then(|fa| best_weth_tail_for(fa, &seat.edge_ids));
                    let custom = (!scaled_u256.is_empty()).then_some(scaled_u256);
                    (
                        if scaled_bi.is_empty() {
                            coarse_bigints.clone()
                        } else {
                            scaled_bi
                        },
                        custom,
                        tail,
                    )
                } else {
                    (coarse_bigints.clone(), None, None)
                }
            };

            let compiled_opt = compiler.compile_cycle_template_only(&CompileCycleTemplateInput {
                edge_ids: seat.edge_ids.clone(),
                source_block_hash: block_hash_hex.clone(),
                compiler_authority_epoch,
                already_rotated: Some(false),
                known_max_flash_amount: Some(default_flash.clone()),
                known_max_flash_amount_weth: Some(default_flash.clone()),
                probe_amount_in: None,
                probe_amount_in_weth: None,
                amounts: seat_amounts_bi,
                profit_tail_edge_id: seat_tail_eid.clone(),
            });
            let resolved_pair = compiled_opt.and_then(|compiled_tpl| {
                let cache_entry = compiled_tpl.to_cache_entry();
                let _ = compiler.template_cache.register_entry(&cache_entry);
                let tpl_key = CycleTemplateKey {
                    funding_source: compiled_tpl.funding_source.clone(),
                    funding_id: compiled_tpl.funding_id.clone(),
                    action_adapter_id: compiled_tpl.action_adapter_id.clone(),
                    execution_adapter: compiled_tpl.execution_adapter.clone(),
                    route_key: canonical_cycle_route_key(&compiled_tpl.rotated_edge_ids),
                    leg_versions: compiled_tpl.leg_versions.clone(),
                    block_identity: compiled_tpl.block_identity.clone(),
                    max_amount_in_dec: compiled_tpl.max_amount_in.to_string(),
                    compiler_authority_epoch,
                };
                compiler
                    .template_cache
                    .get(&tpl_key)
                    .map(|ct| (compiled_tpl, ct))
            });
            self.seat_template_cache
                .write()
                .unwrap_or_else(|p| p.into_inner())
                .insert(
                    seat_cache_key,
                    resolved_pair
                        .as_ref()
                        .map(|(_, ct)| (ct.clone(), seat_custom_coarse_u256.clone())),
                );
            let Some((compiled_tpl, cached_tpl)) = resolved_pair else {
                continue;
            };
            if self.pre_sizing_seeder.is_some() {
                if cached_tpl.profit_token != self.config.weth_address {
                    let mut p_bal_cd = vec![0x70, 0xa0, 0x82, 0x31];
                    p_bal_cd.extend_from_slice(&[0u8; 12]);
                    p_bal_cd.extend_from_slice(self.config.executor_address.as_slice());
                    seed_inputs.push(WireMdbxDirtyEdgeInput {
                        id: Some(format!("tok-bal-{:#x}", cached_tpl.profit_token)),
                        from: self.config.owner_address,
                        to: cached_tpl.profit_token,
                        data: Bytes::from(p_bal_cd),
                        value: U256::ZERO,
                        gas_limit: 200_000,
                        gas_price: Some(target_env.base_fee_per_gas),
                        recorder: None,
                        recorder_code_bundle_id: None,
                        extra_overrides: Vec::new(),
                    });
                    seed_addresses.insert(cached_tpl.profit_token);
                }
                for eid in seat.edge_ids.iter().chain(seat_tail_eid.iter()) {
                    if let Some(&eidx) = bundle.snapshot.static_topology.edge_index_by_id.get(eid) {
                        let rec = &bundle.snapshot.static_topology.edges[eidx];
                        seed_addresses.insert(rec.pool_address);
                        seed_addresses.insert(rec.token_in);
                        seed_addresses.insert(rec.token_out);
                    }
                }
                let seed_amts: Vec<BigInt> = match &seat_custom_coarse_u256 {
                    Some(v) => v
                        .iter()
                        .map(|&a| crate::settlement::u256_to_bigint(a))
                        .collect(),
                    None => COARSE_WETH_AMOUNTS_WEI
                        .iter()
                        .map(|&a| BigInt::from(a))
                        .collect(),
                };
                for amt_bi in &seed_amts {
                    if let Ok(cd) = compiled_tpl.patch_for_amount(amt_bi, None) {
                        seed_inputs.push(WireMdbxDirtyEdgeInput {
                            id: Some(format!("s{seat_idx}-{amt_bi}")),
                            from: self.config.owner_address,
                            to: self.config.executor_address,
                            data: Bytes::from(cd),
                            value: U256::ZERO,
                            gas_limit: self.config.default_gas_limit,
                            gas_price: Some(target_env.base_fee_per_gas),
                            recorder: None,
                            recorder_code_bundle_id: None,
                            extra_overrides: Vec::new(),
                        });
                    }
                }
            }

            let (mut conflict_resources, extra_conflict_resources) =
                collect_cycle_conflict_resources(&seat.edge_ids, table.topology_index());
            conflict_resources.extend(extra_conflict_resources);
            let dependencies = if let Some(frame) = frame_opt {
                let dep_addrs = ctx.r2_overlay.collect_wave_dependency_addresses(
                    &bundle,
                    &seat.edge_ids,
                    &r2_bundle.touched_accounts_by_edge,
                );
                ctx.r2_overlay
                    .overlay_store()
                    .with_tracker(&frame.stream_name, |tracker| {
                        resolve_wave_dependencies_from_frame(
                            &seat.edge_ids,
                            &r2_bundle.ownership,
                            frame,
                            &dep_addrs,
                            tracker,
                        )
                    })
                    .flatten()
                    .unwrap_or_default()
            } else {
                WaveDependencyVersions::default()
            };

            let pre_balance_slot =
                (cached_tpl.profit_token == self.config.weth_address).then_some(exec_weth_slot);
            sizing_cycles.push(SizingCycleInput {
                cycle_index: seat_idx as u32,
                source: SizingCycleSource::CachedTemplate(Box::new(cached_tpl)),
                conflict_resources,
                dependencies,
                pre_balance_slot,
                gas_limit: Some(self.config.default_gas_limit),
                standalone_tx_gas_measured: true,
                custom_coarse_amounts: seat_custom_coarse_u256,
                per_cycle_overrides: Vec::new(),
            });
        }

        if sizing_cycles.is_empty() {
            let r3a_ms = ctx.clock.now_unix_ms().saturating_sub(r3a_t0) as f64;
            if is_state_stream {
                self.emit_non_profitable_state_stream_completion(
                    trace_id,
                    &stream_name,
                    connection_epoch,
                    seq,
                    target_block,
                    bundle.snapshot.block_number,
                    bundle.snapshot.block_hash,
                    received_at_ms,
                    eval_started_at_ms,
                    StateStreamEvalOutcome::NoProfitableAmount,
                    Some("no_compiled_cycles".to_string()),
                    r2_ms,
                    enum_ms,
                    r3a_ms,
                    r2_bundle.r2_probed_count,
                    r2_bundle.r2_cap_hits,
                    enum_candidate_count,
                    0,
                    RecordedEvaluationFacts {
                        r2_quotes: r2_bundle.r2_quote_facts,
                        enum_candidates: enum_candidate_facts,
                        ..empty_recording_facts()
                    },
                    ctx.clock,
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
                outcome_label: "no_compiled_cycles".to_string(),
            };
            self.metrics
                .records
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .push(rec.clone());
            return Ok((
                OpportunityEvalOutcome {
                    evaluated: true,
                    skipped_cancelled: false,
                    waves_submitted: 0,
                    reason: Some("no_compiled_cycles".to_string()),
                },
                rec,
            ));
        }

        // Optional offline SQLite demand-seeding (0 Alchemy CU).
        // Shift offline replay deadlines by SQLite disk-seeding duration so offline fixture I/O
        // never prematurely trips the live evaluation deadline (no-op in live MDBX mode).
        if let Some(ref seeder) = self.pre_sizing_seeder {
            let seed_t0 = ctx.clock.now_unix_ms();
            let addrs: Vec<Address> = seed_addresses.into_iter().collect();
            seeder.seed_before_sizing(
                bundle.snapshot.block_number,
                bundle.snapshot.block_hash,
                &target_env,
                &r3a_overrides,
                &self.revm_core,
                &seed_inputs,
                &addrs,
            )?;
            let seed_elapsed = ctx.clock.now_unix_ms().saturating_sub(seed_t0);
            frame_deadline_ms = frame_deadline_ms.saturating_add(seed_elapsed);
            quote_expiry_ms = quote_expiry_ms.saturating_add(seed_elapsed);
            r3a_t0 = r3a_t0.saturating_add(seed_elapsed);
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
        let nonce = self.next_nonce.fetch_add(1, Ordering::Relaxed);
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

        let sized_settled = self.sizing_engine.size_and_settle(
            &sizing_req,
            &settlement_ctx,
            Some(table.topology_index()),
            ctx.clock,
        )?;
        let r3a_ms = ctx.clock.now_unix_ms().saturating_sub(r3a_t0) as f64;
        let sized_cycle_count = sized_settled.sizing.cycles.len();
        let total_r3a_trials: usize = sized_settled
            .sizing
            .cycles
            .iter()
            .map(|c| c.trials.len())
            .sum();

        // B2: Collect R3a proven-positive edges vs all-reverting suspected edges for `SingleLegSelfHealer`.
        let sizing_cancelled = sized_settled.sizing.cancelled
            || sized_settled
                .settlement
                .as_ref()
                .is_some_and(|s| s.cancelled);
        let mut suspected_self_heal_edges: BTreeSet<String> = BTreeSet::new();
        if !sizing_cancelled && !task.cancel_token.load(Ordering::Acquire) {
            let cur_sh_epoch = ctx.r2_overlay.current_self_heal_epoch();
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
                ctx.r2_overlay.self_healer().mark_proven_positive(
                    proven_positive_edges.iter().map(String::as_str),
                    cur_sh_epoch,
                );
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
                            if !proven_positive_edges.contains(eid) {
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
                flash_token: format!("{:#x}", self.config.weth_address),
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
            if is_state_stream {
                self.emit_non_profitable_state_stream_completion(
                    trace_id,
                    &stream_name,
                    connection_epoch,
                    seq,
                    target_block,
                    bundle.snapshot.block_number,
                    bundle.snapshot.block_hash,
                    received_at_ms,
                    eval_started_at_ms,
                    StateStreamEvalOutcome::DeadlineOrAborted,
                    Some("cancelled_in_sizing".to_string()),
                    r2_ms,
                    enum_ms,
                    r3a_ms,
                    r2_bundle.r2_probed_count,
                    r2_bundle.r2_cap_hits,
                    enum_candidate_count,
                    total_r3a_trials,
                    recording_facts,
                    ctx.clock,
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
            self.metrics
                .records
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .push(rec.clone());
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
            let disp = self.submit_and_record_settled_wave(
                ctx,
                &winner,
                trace_id,
                bundle.snapshot.block_number,
                bundle.snapshot.block_hash,
                &stream_name,
                connection_epoch,
                seq,
                received_at_ms,
                eval_started_at_ms,
                r2_ms,
                enum_ms,
                r3a_ms,
                r2_bundle.r2_probed_count,
                r2_bundle.r2_cap_hits,
                enum_candidate_count,
                total_r3a_trials,
                recording_facts,
                is_state_stream,
            )?;
            if !suspected_self_heal_edges.is_empty() {
                let _ = ctx.r2_overlay.dispatch_detached_self_heal_for_table(
                    &bundle,
                    &self.revm_core,
                    &table,
                    self.config.chain_id,
                    target_env_for_heal,
                    self.config.owner_address,
                    &suspected_self_heal_edges,
                    &self.config.base_r2_overrides,
                    &self.config.required_code_bundle_ids,
                    None,
                    &self.config.forbidden_r2_harness_addresses,
                    DEFAULT_SELF_HEAL_DRIFT_BPS,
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
            self.metrics
                .records
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .push(rec.clone());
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

        // B2: Non-winning frame with all-reverting candidate cycles -> dispatch detached single-leg
        // self-heal verification strictly on `BULK_POOL` (updates block-local disabled set,
        // cross-block `force_refresh_keys` cap 2,048, and `UnifiedEnumTable` bounds!).
        if !suspected_self_heal_edges.is_empty() {
            if let Ok(sh_report) = ctx.r2_overlay.dispatch_detached_self_heal_for_table(
                &bundle,
                &self.revm_core,
                &table,
                self.config.chain_id,
                target_env_for_heal,
                self.config.owner_address,
                &suspected_self_heal_edges,
                &self.config.base_r2_overrides,
                &self.config.required_code_bundle_ids,
                None,
                &self.config.forbidden_r2_harness_addresses,
                DEFAULT_SELF_HEAL_DRIFT_BPS,
            ) {
                let sh_facts = ctx.r2_overlay.self_healer().healer().snapshot_self_heal_facts();
                if !sh_report.scheduled_edge_ids.is_empty()
                    || !sh_report.missing_probe_edge_ids.is_empty()
                {
                    recording_facts.self_heal = Some(sh_facts);
                }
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
            self.emit_non_profitable_state_stream_completion(
                trace_id,
                &stream_name,
                connection_epoch,
                seq,
                target_block,
                bundle.snapshot.block_number,
                bundle.snapshot.block_hash,
                received_at_ms,
                eval_started_at_ms,
                ss_outcome,
                None,
                r2_ms,
                enum_ms,
                r3a_ms,
                r2_bundle.r2_probed_count,
                r2_bundle.r2_cap_hits,
                enum_candidate_count,
                total_r3a_trials,
                recording_facts,
                ctx.clock,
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
            cancelled: false,
            gross_profit_wei: U256::ZERO,
            net_profit_wei: U256::ZERO,
            coinbase_bid_wei: U256::ZERO,
            optimal_amount_in_raw: U256::ZERO,
            gas_used: 0,
            winning_edge_ids: Vec::new(),
            disposition_kind: None,
            eval_ms: ctx.clock.now_unix_ms().saturating_sub(eval_started_at_ms),
            outcome_label: ss_outcome.as_str().to_string(),
        };
        self.metrics
            .records
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .push(rec.clone());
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

    use std::path::PathBuf;
    use std::sync::atomic::AtomicBool;

    use alloy_primitives::{address, b256};
    use mev_botvm::runtime_amount_program::BotVmRuntimeAmountProgram;
    use mev_contracts::{
        BlockSnapshotStore, EdgeQuoteEntry, EntryMode, QuoteDependencyCheckRequest,
        QuoteDependencyCheckResult, QuoteOverlay, RevokeOrReplaceOutcome, RevokeOrReplaceRequest,
        RunDirContract, SignedWavePayload, StaticEdgeRecord, StaticTopology, TelemetryAndJournal,
        TokenMarkRate, VirtualClock, WaveCandidate, WaveChannelKind, WaveSink,
    };
    use mev_revm::exec_facts::StateDiffAccountOverride;
    use mev_revm::revm_core::hot_pool_threads;
    use mev_revm::state_db::{decode_compact_bytecode, encode_compact_bytecode, RethAccount};
    use mev_selector_vm::definition::{
        LoadedSelectorProgram, SelectorFamilyDomain, SelectorNativeFamilyBundle,
    };
    use secp256k1::SecretKey;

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

    /// Serializes tests that touch the process-global `SHARED_HOT_POOL_DISPATCHER` / `HOT_IN_FLIGHT`.
    static HOT_POOL_TEST_LOCK: Mutex<()> = Mutex::new(());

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
        let _hot_test_guard = HOT_POOL_TEST_LOCK
            .lock()
            .unwrap_or_else(|p| p.into_inner());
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
            1,
            1_000_000_000,
            20_000_000_000,
            200_000,
            pool_a1,
            U256::ZERO,
            &[0xde, 0xad, 0xbe, 0xef],
        )?;

        // Verify pure-Rust EIP-2718 decoder recovers exact sender, target, and calldata!
        let decoded = decode_raw_eip2718_tx(&ok_raw_tx, None, None)?;
        assert_eq!(decoded.tx_type, 2);
        assert_eq!(decoded.from, victim_sender);
        assert_eq!(decoded.to, Some(pool_a1));
        assert_eq!(decoded.data.as_ref(), &[0x11, 0x11, 0x11, 0x11]);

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

        // 1. PublicMempool (REAL signed EIP-1559 tx -> RevmVictimTxR1Simulator -> TouchIndex -> OverlayAnchored).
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
            pm_ok_rec.enum_cycles_found, 1,
            "PublicMempool OverlayAnchored must find ONLY victim-touched Cycle 1 (got {} / {})",
            pm_ok_rec.enum_cycles_found, pm_ok_rec.outcome_label
        );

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

        // 4. MevBlocker hint JSON with rawTx -> OverlayAnchored finds ONLY Cycle 1.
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
        assert_eq!(
            mb_rec.enum_cycles_found, 1,
            "MevBlocker must run R1 -> TouchIndex -> OverlayAnchored (got {})",
            mb_rec.outcome_label
        );

        // 5. Servo bundle JSON array -> OverlayAnchored finds ONLY Cycle 1; reverting Servo bundle -> victim_reverted!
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
        assert_eq!(servo_ok_rec.enum_cycles_found, 1);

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

        // 6. MevShare hint logs JSON -> TouchIndex::match_block_logs -> OverlayAnchored finds ONLY Cycle 1!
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
            ms_ok_rec.enum_cycles_found, 1,
            "MevShare hint must enter OverlayAnchored on POOL_A1 (got {})",
            ms_ok_rec.outcome_label
        );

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
        let _hot_test_guard = HOT_POOL_TEST_LOCK
            .lock()
            .unwrap_or_else(|p| p.into_inner());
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
        let hop_diag_slot = U256::from_be_bytes(keccak256(b"BotVM.runtime.hop.diagnostic.key.v1").0);
        let mut compiled_probe = compile_startup_prefix_batch_probe(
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
        )?;
        compiled_probe.spec.diagnostic_key_hex = Some(format!("{diag_key:#x}"));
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
        let _hot_test_guard = HOT_POOL_TEST_LOCK
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        let clock = VirtualClock::new(1_798_222_000_000);
        let (botvm_code, weth_code, botvm_slots) = load_botvm_and_weth_from_sqlite()?;

        let claim_token = address!("6000000000000000000000000000000000000001");
        let claim_target = address!("6000000000000000000000000000000000000002");
        let exit_pool = address!("6000000000000000000000000000000000000003");
        let claim_surplus = U256::from(1_000_000_000_000_000_000u128);
        let exit_weth_out = U256::from(80_000_000_000_000_000u128); // 0.08 WETH

        let erc20_code = build_test_erc20_code();
        let claim_target_code = build_test_erc20_payout_code(claim_token, claim_surplus);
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
        assert_eq!(summary.evaluated_tasks, 3);
        assert_eq!(summary.cancelled_tasks, 1);
        assert_eq!(summary.submitted_total, 1);
        assert_eq!(summary.we_won_count, 1);
        assert_eq!(summary.missed_or_non_profitable, 2);
        assert_eq!(summary.scan_wall_ms, 67);
        assert_eq!(summary.first_block, Some(26_708_684));
        assert_eq!(summary.last_block, Some(26_708_685));

        let (atomic_den, submitted_tot, won_cnt) = metrics.build_gap_report_inputs();
        assert_eq!((atomic_den, submitted_tot, won_cnt), (3, 1, 1));

        let (opps, non_adapted) = metrics.build_wide_cap_recall_inputs();
        assert_eq!(opps.len(), 2, "2 adapted evaluated records (1 won + 1 simulated-not-profitable)");
        assert_eq!(non_adapted.len(), 2, "2 unresolved records (victim_reverted + cancelled)");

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
            atomic_den,
            submitted_tot,
            won_cnt,
        )?;
        gap_written.verify_stage0_invariants()?;
        let gap_loaded = GapReportV2::from_json_file(&run_dir.join("gap-report-v2.json"))?;
        assert_eq!(gap_loaded.summary.atomic_denominator, 3);
        assert_eq!(gap_loaded.summary.submitted_total, 1);
        assert_eq!(gap_loaded.summary.we_won_count, 1);

        let recall_written = sink.write_wide_cap_2000_recall(
            None,
            summary.first_block.unwrap_or(26_708_684),
            summary.last_block.unwrap_or(26_708_685),
            opps,
            non_adapted,
        )?;
        assert_eq!(recall_written.totals.adapted_on_chain_prop_amm_count, 2);
        assert_eq!(recall_written.totals.found_in_2000_count, 2);
        assert_eq!(recall_written.totals.seated_in_28_count, 2);
        assert_eq!(recall_written.totals.submitted_count, 1);
        assert_eq!(recall_written.totals.non_adapted_or_unresolved_count, 2);
        let recall_loaded =
            WideCap2000RecallReport::from_json_file(&run_dir.join("wide-cap-2000-recall.json"))?;
        assert_eq!(recall_loaded.totals.submitted_count, 1);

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
        let _hot_test_guard = HOT_POOL_TEST_LOCK
            .lock()
            .unwrap_or_else(|p| p.into_inner());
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
}
