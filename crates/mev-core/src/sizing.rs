//! Wave R4 unified R3a coarse + fine + whale sizing engine & Claim Sizing Unity (`mev-core::sizing`).
//!
//! Shared across BlockScan, ALL 5 Swap Backrun modes (`StateStream`, `PublicMempool`,
//! `MevBlocker`, `Servo`, `MevShare`), and `Claim`:
//! - [`r3a`]: 6-point coarse + 4-point parabolic fine + `> 64 WETH` whale extrapolation
//!   (`mev_contracts::build_whale_extrapolation_grid`), conflict-aware fine selection
//!   (`resolve_r3a_fine_top_k` + `collect_cycle_conflict_resources`), `BackrunRouteCompiler` +
//!   `CycleTemplateCache` (25-thread Single-Flight, 6D invalidation), R-12 strict override
//!   separation, and R-21 `< 1 ms` `cancel_flag` abort;
//! - [`claim`]: `evaluate_claim_opportunity()` reading shared `BlockSnapshot` via
//!   `mev_botvm::claim_exit_planner::exit_edges_from_block_snapshot`, verifying Claim via
//!   `mev_selector_vm::domains::verify_declarative_claim_proof` (`P0-19` native ETH proof
//!   mandatory), compiling via shared `mev_botvm::compile_plan`, and settling via the exact same
//!   [`crate::settlement::SettlementAndPacker`].
//!
//! Hard invariants:
//! - `#![forbid(unsafe_code)]`
//! - ZERO `napi`
//! - ZERO raw `SystemTime::now()` (all time via `RuntimeClock`)
//! - ZERO runtime `.unwrap()` / `.expect()`

#![forbid(unsafe_code)]

pub mod chunk_probe;
pub mod claim;
pub mod r3a;

use alloy_primitives::U256;

pub use chunk_probe::{
    optimize_blackbox_chunked_cycle, settle_chunked_cycle_winner, signed_net_profit_wei,
    simulate_chunked_calldata_on_revm, BlackBoxChunkConfig, BlackBoxChunkProbeInput,
    ChunkProbeSimResult, ChunkedCycleWinner, RevmChunkSimContext, SettledChunkedCycle,
    DEFAULT_BLACKBOX_CHUNK_MAX_CHUNKS, DEFAULT_BLACKBOX_CHUNK_MAX_GAS,
    DEFAULT_BLACKBOX_CHUNK_MIN_GROSS_WEI, DEFAULT_BLACKBOX_CHUNK_MIN_IMPROVEMENT_WEI,
};

pub use claim::{
    evaluate_claim_opportunity, evaluate_claim_opportunity_verified,
    extract_revm_actual_claimed_delta, verify_three_way_claim_conservation, ClaimExitCandidateEval,
    ClaimOpportunityInput, ClaimProofVerificationInput, ClaimSizingOutcome,
    VerifiedThreeWayClaimProof,
};
pub use r3a::{
    build_coarse_amounts_for_cycle, build_r3a_overrides_r12_clean,
    estimate_parabolic_vertex_and_peak_u256, estimate_signed_zero_anchored_peak_u256,
    merge_r3a_overrides_with_state_diff_r12, select_conflict_aware_fine_candidates,
    select_parabolic_guided_probes_u256, FineSelectionCandidate, SizeAndSettleOutcome,
    SizedCycleReport, SizingCycleInput, SizingCycleSource, SizingEngine, SizingEngineConfig,
    SizingOutcome, SizingRequest, SizingTrialPhase, SizingTrialRecord, COARSE_WETH_AMOUNTS_WEI,
    DEFAULT_FINE_PROBE_COUNT,
};

/// Canonical per-cycle sizing result preserved across Wave R1–R4 contracts.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SizingCandidateResult {
    pub cycle_index: u32,
    pub optimal_amount_in_raw: U256,
    pub gross_profit_wei: U256,
    pub gas_used: u64,
}
