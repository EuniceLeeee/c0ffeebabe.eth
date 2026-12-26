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
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};

use alloy_primitives::{keccak256, Address, Bytes, B256, U256};
use indexmap::IndexMap;
use mev_botvm::adapters::AdapterRegistry;
use mev_botvm::claim_exit_planner::{
    exit_edges_from_block_snapshot, select_claim_exit_paths,
    value_token_in_weth_from_block_snapshot,
};
use mev_botvm::execution_policy::{CompiledExecutionLeg, ExecutionLegSession};
use mev_botvm::template_cache::{
    canonical_cycle_route_key, CachedCycleTemplate, CycleTemplateCache, CycleTemplateKey,
};
use mev_botvm::types::BribePaymentMode as BotVmBribeMode;
use mev_botvm::{BackrunRouteCompiler, CompileCycleTemplateInput, FundingChoice, RouteEdgeDescriptor};
use mev_contracts::{
    format_logical_replacement_uuid, BlockSnapshot, FeeRecipientSpec, FrameEdgeOwnership,
    OpportunitySource, OpportunityTask, OrderflowPayload, RecordedAmountExecutionStatus,
    RecordedAmountPhase, RecordedCycleAmountFact, RecordedCycleExecutionFact, RecordedCycleMode,
    RecordedEnumCandidateFact, RecordedEvaluationFacts, RecordedR2QuoteFact, RuntimeClock,
    StreamFrameSnapshot, WaveDisposition, WaveDispositionKind,
};
use mev_graph_enum::econ_rules::{collect_cycle_conflict_resources, EdgeQuote};
use mev_graph_enum::{
    FrameOverlayInput, UnifiedEnumKernel, UnifiedEnumMode, UnifiedEnumQuery,
    UnifiedEnumTable, UnifiedSeatSelectionRequest, UnifiedSeatSelector, DEFAULT_UNIFIED_MAX_HOPS,
    DEFAULT_UNIFIED_MAX_SEATS, DEFAULT_UNIFIED_RAW_SEARCH_CAP, DEFAULT_UNIFIED_SCAN_CAP,
};
use mev_revm::exec_facts::{CanonicalStateDiff, OverlayFreshnessQuery};
use mev_revm::revm_core::RevmCoreInner;
use mev_revm::revm_types::{
    WireBundleId, WireMdbxAccountOverride, WireMdbxDirtyEdgeInput, WireTargetEnv,
};
use mev_selector_vm::declarative_execution::DeclarativeExecutionOptions;
use mev_selector_vm::declarative_values::DeclVal;
use mev_selector_vm::definition::SelectorNativeCatalog;
use mev_selector_vm::runtime::CompiledSelectorProgramRuntime;
use num_bigint::{BigInt, BigUint};

use crate::r2_overlay::{
    merge_r2_overrides_with_state_diff, parse_canonical_hex_diff, resolve_aligned_fee_recipient,
    resolve_canonical_fee_recipient_address, CommittedBlockBundle, R2ProbeBatchRequest,
    StateStreamAddressIndex, DEFAULT_MAX_R2_PROBE_EDGES,
};
use crate::ready::{LoadedReadyRuntime, ProgramBindingEntry, ReadyEdgeMeta, WETH_ADDRESS};
use crate::searcher_core::{
    OpportunityEvalContext, OpportunityEvalOutcome, OpportunityEvaluator,
};
use crate::settlement::{
    resolve_wave_dependencies_from_frame, SettlementAndPacker, SettlementConfig,
    SettlementExecutionContext, SettledWaveResult, WaveDependencyVersions,
};
use crate::sizing::{
    evaluate_claim_opportunity, merge_r3a_overrides_with_state_diff_r12, ClaimOpportunityInput,
    SizingCycleInput, SizingCycleSource, SizingEngine, SizingEngineConfig, SizingRequest,
    SizingTrialPhase, COARSE_WETH_AMOUNTS_WEI,
};
use crate::telemetry::{
    format_utc_iso8601_ms, new_run_uuid, FrameCompletionRecord, PendingProfitableFrame,
    StateStreamEvalOutcome, StateStreamLogRecord, StateStreamShadowRecord, UnifiedTelemetrySink,
};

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
        Self {
            config,
            revm_core,
            sizing_engine,
            route_compiler,
            leg_session,
            selector_catalog,
            adapter_registry: Arc::new(AdapterRegistry::production_default()),
            address_index: None,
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

        // Step 2: Resolve R2 overlay quotes (State-Stream frame probes or Bucket B passive overlay).
        let r2_t0 = ctx.clock.now_unix_ms();
        let r2_bundle = if let Some(frame) = frame_opt {
            if let Some(ref provider) = self.r2_quote_provider {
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
            }
        } else if matches!(
            task.source,
            OpportunitySource::PublicMempool | OpportunitySource::MevBlocker
        ) {
            let mut b = FrameR2QuoteBundle::default();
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
                    b.passive_quotes
                        .push(EdgeQuote::new(q.edge_id.clone(), q.amount_in, q.amount_out));
                }
            }
            b
        } else {
            FrameR2QuoteBundle::default()
        };
        let r2_ms = ctx.clock.now_unix_ms().saturating_sub(r2_t0) as f64;

        let self_heal_disabled = ctx.r2_overlay.self_healer().force_refresh_snapshot();
        let self_heal_disabled_set: BTreeSet<String> =
            self_heal_disabled.edge_ids.into_iter().collect();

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
        let frame_state_diff: CanonicalStateDiff = frame_opt
            .map(|fr| parse_canonical_hex_diff(&fr.merged_state_diff))
            .unwrap_or_default();
        let r3a_overrides = merge_r3a_overrides_with_state_diff_r12(
            &self.config.base_r3a_overrides,
            &frame_state_diff,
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
        let recording_facts = RecordedEvaluationFacts {
            r2_quotes: r2_bundle.r2_quote_facts,
            enum_table: None,
            enum_candidates: enum_candidate_facts,
            cycle_executions: cycle_exec_facts,
            compilation: None,
            self_heal: None,
        };

        if sized_settled.sizing.cancelled
            || sized_settled
                .settlement
                .as_ref()
                .is_some_and(|s| s.cancelled)
        {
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
        // exclusively via `TelemetryAndJournal::record_wave_disposition`!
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
