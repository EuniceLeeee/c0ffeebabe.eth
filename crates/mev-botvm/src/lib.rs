//! Wave R3 Unified BotVM Bytecode Compiler, Static Lowering, Dynamic V4 Compiler,
//! Route Compiler (`P0-03`), and R-27 Single-Flight `CycleTemplateCache` (`crates/mev-botvm`).
//!
//! Pure-Rust, zero N-API, `#![forbid(unsafe_code)]`, zero raw `SystemTime::now()` (injected
//! `RuntimeClock`), zero runtime `.unwrap()`/`.expect()`, with all 5 core pure units verified
//! 1:1 against frozen TS `729c7db1` via `/rust-anything gate`:
//! - `amount_rounding` (`amount-rounding.ts`)
//! - `encoder` (`encoder.ts`)
//! - `runtime_amount_program` (`runtime-amount-program.ts`)
//! - `static_lowering` (`botvm-static-lowering.ts`)
//! - `v4_dynamic_compiler` (`botvm-v4-dynamic-compiler.ts`)

#![forbid(unsafe_code)]

pub mod adapters;
pub mod amount_rounding;
pub mod botvm_execution_optimizer;
pub mod botvm_executor;
pub mod chunk_compiler;
pub mod claim_exit_planner;
pub mod compiler;
pub mod constants;
pub mod encoder;
pub mod execution_policy;
pub mod route_compiler;
pub mod runtime_amount_program;
pub mod static_lowering;
pub mod template_cache;
pub mod types;
pub mod v4_dynamic_compiler;

use alloy_primitives::{Address, Bytes, U256};
use mev_contracts::{EntryMode, StaticEdgeRecord};
use serde::{Deserialize, Serialize};

pub use amount_rounding::{
    assert_execution_rounding, assert_execution_rounding_u256, execution_input_matches,
    execution_output_matches, minimum_execution_output, read_execution_rounding_flag,
    resolve_blockscan_execution_rounding, round_amount_step, AmountRoundingMode,
    MAX_EXECUTION_ROUNDING_RAW_UNITS,
};
pub use botvm_execution_optimizer::{
    build_lowered_botvm_candidates, warm_plan_allowances, warm_plan_static_calls,
    BotVmExecutionEntry, BuildLoweredCandidatesInput, LoweredBotVmCandidate,
};
pub use botvm_executor::{
    build_execute_calldata, build_execute_calldata_bytes, build_raw_execute_calldata,
    build_raw_execute_calldata_bytes, can_use_raw_execute_calldata,
    fork_botvm_runtime_receipt_from_json, load_botvm_runtime_code_from_path,
    patch_botvm_runtime_artifact_json, run_final_sim_with_lowering, BotVmRuntimeCode,
    BotVmSimulationResult, FinalSimLoweringMode, FinalSimLoweringOutcome, ForkBotVmRuntimeReceipt,
};
pub use chunk_compiler::{
    build_chunked_execution_leg, compile_chunked_cycle_execution,
    compile_chunked_cycle_execution_with_mode, compile_chunked_cycle_from_legs,
    extract_cycle_legs_from_compiler, splice_abi_dynamic_bytes_param,
    split_amount_exact_conservation, try_build_hoisted_chunked_execution_leg,
    try_decompose_leading_push_transfer, ChunkCompileMode, CompiledChunkedCycle,
    ExtractedCycleLegs, InlineCallTemplate, InlineReturnFloor, PushTransferDecomposition,
    MAX_BLACKBOX_CHUNKS, MIN_BLACKBOX_CHUNKS,
};
pub use claim_exit_planner::{
    assemble_claim_execution_plan, build_claim_exit_plan, exit_edges_from_block_snapshot,
    select_claim_exit_paths, value_token_in_weth_from_block_snapshot,
    AssembleClaimExecutionPlanInput, AssembledClaimExecutionPlan, ClaimBuiltPlan,
    ClaimCompiledExitLeg, ClaimExitCandidate, ExitScreenEdge,
};
pub use compiler::{
    assert_subscript_calldata, build_subscript_calldata, build_subscript_calldata_bytes,
    compile_node, compile_plan, root_has_profit_tail_legs,
};
pub use encoder::{
    address_to_bytes, bytes_to_hex, checked_uint256_add_one, concat_bytes,
    decode_botvm_execute_script, decode_botvm_execute_script_hex, encode_assert_balance_gte,
    encode_call, encode_call_cb, encode_call_value, encode_clear_field1, encode_clear_state,
    encode_dyn_call_v4, encode_dyn_cb_neg_int_v4, encode_dyn_cb_uint_v4, encode_dyn_const_v4,
    encode_dyn_delta_bal_v4, encode_dyn_snap_bal_v4, encode_dynamic_weth_sweep_v5,
    encode_fast_weth_sweep_v3, encode_native_coinbase_sweep_v2, encode_profit_delta_guard_v4,
    encode_return, encode_set_field2, encode_set_field3, encode_try_subscripts_v4,
    encode_weth_unwrap, encode_wrap_native_delta, hex_to_bytes,
    supports_botvm_native_coinbase_sweep, supports_botvm_v3_fast_opcodes,
    supports_botvm_v4_dynamic_opcodes, supports_botvm_v4_try_subscripts,
    supports_botvm_v5_dynamic_sweep, uint128_to_bytes, uint16_to_bytes, uint24_to_bytes,
    uint256_to_bytes, uint96_to_bytes, unwrap_top_level_profit_delta_guard, DynCallV4Input,
    V4_DYN_CAP_DEBT_BY_AMT, V4_DYN_CAP_RET_NEG_INT, V4_DYN_CAP_RET_UINT, V4_DYN_HAS_CB,
    V4_DYN_LOAD_CB_DEBT, V4_DYN_PATCH_1, V4_DYN_PATCH_2, V4_DYN_USE_VALUE,
};
pub use execution_policy::{
    effective_input_path_hops, formal_input_path_hops, has_preparatory_flash_seed,
    normalize_effective_entry_tokens, resolve_effective_input_path_hops,
    resolve_execution_leg_optimization, rule_for_purpose, CompiledExecutionLeg,
    ExecutionLegPurpose, ExecutionLegPurposeRule, ExecutionLegSession,
    LiveCandidateExecutionOptimization, DEFAULT_EFFECTIVE_INPUT_PATH_HOPS,
};
pub use route_compiler::{
    build_prop_amm_r2_probe_specs_with_audit, compute_exact_token_to_weth_ratio,
    derive_probe_amount, extract_parametric_template, hash_runtime_legs, BackrunRouteCompiler,
    BuildPropAmmR2ProbeSpecsInput, CompileCycleTemplateInput, CompiledCycleTemplateOnly,
    CompiledQuoteProbeItem, CycleFlashRotationCandidate, ExtractedParametricTemplate,
    FundingChoice, RouteEdgeDescriptor, DEFAULT_QUOTE_PROBE_WETH, MIN_NON_DUST_FLASH_WETH,
};
pub use runtime_amount_program::BotVmRuntimeAmountProgram;
pub use template_cache::{
    canonical_cycle_route_key, parse_biguint_strict, parse_u256_strict,
    patch_cycle_template_bytes, patch_cycle_template_bytes_checked, prewarm_active_legs_background,
    BackgroundPrewarmReport, CachedCycleTemplate, ColdWaitOutcomeKind, CompiledCycleTemplateEntry,
    CycleTemplateCache, CycleTemplateCacheStats, CycleTemplateKey, SingleFlightOutcome,
    TemplateLegCacheability, TemplateLookupFilter, TokenValuationRatio,
};
pub use types::{
    AdapterDescriptor, AdapterEdgeKind, BribePaymentMode, ExecutionAssetKind, ExecutionAssets,
    NativeSides, PlanFragment, ResolvedParam, ResolvedPlan, ResolvedPlanNode,
};

/// Parametric cycle bytecode template wired to `mev-contracts` types (R-27 Single-Flight cacheable).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompiledBotVmTemplate {
    pub route_key: String,
    pub edge_ids: Vec<String>,
    pub executor_address: Address,
    pub profit_token: Address,
    pub template_bytes: Bytes,
    pub patch_offsets_u128: Vec<u32>,
    pub patch_offsets_u256: Vec<u32>,
    pub min_return_offsets_u256: Vec<u32>,
    pub max_amount_in: U256,
    pub cacheable: bool,
    pub dynamic_rfq: bool,
}

/// Compiler input skeleton referencing `mev-contracts::StaticEdgeRecord`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RouteCompileRequest {
    pub entry_mode: EntryMode,
    pub executor_address: Address,
    pub edges: Vec<StaticEdgeRecord>,
    pub rounding: AmountRoundingMode,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rounding_floor_and_ceil_exact_u256() {
        let amt = U256::from(105u64);
        let step = U256::from(10u64);
        assert_eq!(
            round_amount_step(amt, step, AmountRoundingMode::Floor),
            U256::from(100u64)
        );
        assert_eq!(
            round_amount_step(amt, step, AmountRoundingMode::Ceil),
            U256::from(110u64)
        );
        assert_eq!(
            round_amount_step(U256::from(100u64), step, AmountRoundingMode::Ceil),
            U256::from(100u64)
        );
    }
}
