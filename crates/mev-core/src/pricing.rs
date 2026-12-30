//! Wave R2 L0 `effective-mid` incremental pricing, `price-continuation`, pinned Reth/SQLite
//! state backends, EIP-7702 block activity, and R-25 two-block force-refresh (`mev-core::pricing`).
//!
//! Hard invariants:
//! - `#![forbid(unsafe_code)]`
//! - ZERO `napi` dependencies
//! - ZERO raw `SystemTime::now()` calls (all time reads route via `mev_contracts::RuntimeClock`)
//! - 3 pure deterministic core modules (`effective_mid`, `continuation`, `block_activity`)
//!   verified 1:1 against frozen TS `729c7db1` via `/rust-anything gate` with 0 loosenings.

#![forbid(unsafe_code)]

pub mod block_activity;
pub mod continuation;
pub mod coordinator;
pub mod effective_mid;
pub mod historical_rpc;
pub mod rpc_utils;
pub mod state_backend;
pub mod v8_codec;

use std::collections::BTreeSet;
use std::sync::Arc;

use alloy_primitives::B256;
use mev_contracts::{BlockSnapshot, QuoteOverlay};

pub use block_activity::{
    EMPTY_UNCLES_HASH, EthereumBlockActivity, MAINNET_CHAIN_ID, OSAKA_ADDITIONAL_PRECOMPILE,
    OSAKA_TIME_SEC, PRAGUE_TIME_SEC, SECP256K1_HALF_ORDER, SECP256K1_ORDER, SYSTEM_ADDRESSES,
    TypedBlockTransaction, TypedEip7702Authorization, TypedEthereumBlockEnvelope,
    eip7702_authorization_sighash, ethereum_block_activity_coverage, recover_eip7702_authority,
};
pub use continuation::{
    BaselinePointerRef, ContinuationBaselineStreamSummary, ContinuationDeltaRecord,
    ContinuationEpochMeta, EXIT_CONTINUATION_MISMATCH, HeadDeltaPointerRef, JournalEnvelope,
    JournalPointer, LIVE_AUTO_CONTINUATION_MAX_LAG_BLOCKS, PricingKernelContext,
    VerifiedContinuationDirectoryReport, continuation_identity_from_json, encode_journal_envelope,
    extract_verified_row_program_binding, is_positive_decimal_int, live_continuation_enabled,
    live_continuation_files, read_continuation_delta, read_journal_envelope,
    reconcile_continuation_auxiliary, resolve_coherent_baseline_program_binding, sha256_hex,
    stream_verify_continuation_baseline, verify_continuation_directory,
};
pub use coordinator::{
    admit_l0_probe_outcome, build_token_to_weth_ratios, resolve_dynamic_force_refresh_inputs,
    BlockPricingInput, ColdStartMultiHopOutcome, EdgeProbeRequest, EdgeProbeResult, L0EdgeQuoter,
    L0PricingApplyError, L0PricingConfig, L0PricingEngine, L0ProbeAdmission, MdbxSingleLegQuoter,
    OverlayPublishMode, RebaselineContext, ResolvedForceRefreshInputs, RevmSingleLegQuoter,
    DEFAULT_COLD_START_MAX_HOPS, MAX_DYNAMIC_FORCE_REFRESH_EDGE_IDS,
};
pub use effective_mid::{
    BlockSourceAnchor, CANONICAL_MAINNET_WETH_ADDR, CanonicalSource,
    DEFAULT_EFFECTIVE_INPUT_PATH_HOPS, DEFAULT_EFFECTIVE_WETH_INPUT_WEI,
    DEFAULT_REFERENCE_WETH_INPUT_WEI,
    EffectiveExecutionVerification, EffectiveMidRow, EffectiveMidStatus, PairStatRow,
    PairStatsSummary, PathStep, RateEdgeSpec, RawTokenRate, bigint_to_u256,
    canonical_mainnet_weth, compare_rates, decimal_str_to_ratio, effective_input_path_hops,
    effective_mid_pair_statistics, effective_mid_row_carried, fast_positive_ratio_float,
    formal_input_path_hops, gas_reference_input_with_spread_str, has_preparatory_flash_seed,
    is_partial_fill_quote, is_partial_fill_quote_u256, keccak256_utf8_hex, native_eth_entry_token,
    normalize_effective_entry_tokens, resolve_effective_amount_cascade,
    token_to_weth_references_from_rates, token_to_weth_u256_ratios, u256_to_bigint,
};
pub use historical_rpc::{
    LoopbackRethHistoricalStateReader, DEFAULT_HISTORICAL_RPC_TIMEOUT,
    DEFAULT_LOOPBACK_RETH_RPC_URL,
};
pub use rpc_utils::{
    ALCHEMY_DEFAULT_CU_RATE, AlchemyMethodCounter, AlchemyRpcMeter, AlchemyRpcMeterSnapshot,
    AlchemyWsEventKind, DEFAULT_RPC_GZIP_LEVEL, DEFAULT_RPC_GZIP_MAX_RATIO,
    DEFAULT_RPC_GZIP_MIN_BYTES, GzipJsonRpcClient, GzipRpcConfig, PreparedRpcBody,
    RpcErrorCategory, RpcErrorInfo, alchemy_cu_rate_for_method, classify_rpc_error,
    is_loopback_rpc_url, is_reth_evm_halt_error, is_reth_execution_failure,
    parse_gzip_rpc_enabled, prepare_gzip_json_rpc_body, should_gzip_rpc_url,
};
pub use state_backend::{
    classify_pricing_error_message, is_transient_mdbx_seqlock_error, parse_typed_infra_error,
    LiveMdbxStateBackend, OverlayStateDb, PinnedAccountState, PinnedCallCacheKey,
    PinnedRevmExecutor, PinnedSingleLegQuote, PinnedStateProvider, PoolStateCache,
    PricingErrorClass, PricingStateError,
};
pub use v8_codec::{
    ContinuationFileRoundtripSummary, V8_WIRE_VERSION_15, V8_WIRE_VERSION_TAG, V8Graph, V8Object,
    V8StreamStats, V8Token, V8Value, frame_continuation_payload, read_continuation_v8_graph,
    stream_parse_v8, stream_verify_and_roundtrip_continuation_file, unframe_continuation_bytes,
    verify_framed_stream, write_v8_token,
};

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct IncrementalPricingOutcome {
    pub block_number: u64,
    pub block_hash: B256,
    pub repriced_edge_count: usize,
    pub force_refreshed_edge_ids: BTreeSet<String>,
    /// R-25 invariant: dynamic self-heal force-refreshes MUST NEVER mutate L0 continuation fingerprint.
    pub continuation_identity_unchanged: bool,
}

/// Publishes a new per-block `QuoteOverlay` while reusing `Arc<StaticTopology>` zero-copy (R-28).
#[allow(clippy::too_many_arguments)]
pub fn build_next_block_snapshot(
    prev: &BlockSnapshot,
    execution_epoch: u64,
    graph_generation: u64,
    block_number: u64,
    block_hash: B256,
    parent_hash: B256,
    timestamp_sec: u64,
    base_fee_per_gas_wei: u128,
    next_base_fee_wei: u128,
    gas_limit: u64,
    gas_used: u64,
    overlay: Arc<QuoteOverlay>,
) -> Arc<BlockSnapshot> {
    Arc::new(prev.advance_with_overlay(
        execution_epoch,
        graph_generation,
        block_number,
        block_hash,
        parent_hash,
        timestamp_sec,
        base_fee_per_gas_wei,
        next_base_fee_wei,
        gas_limit,
        gas_used,
        overlay,
    ))
}
