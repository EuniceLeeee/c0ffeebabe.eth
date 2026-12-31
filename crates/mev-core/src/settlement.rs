//! Wave R4 unified `0x16` disjoint cycle packer & `0x17` coinbase bribe settlement (`mev-core::settlement`).
//!
//! Wraps the 3 `/rust-anything`-gated zero-JSON pure deterministic cores:
//! - [`coinbase_bribe`] (`listener/src/shared/coinbase-bribe.ts`)
//! - [`execution_settlement`] (`listener/src/searcher/execution/execution-settlement.ts`)
//! - [`disjoint_cycle_packer`] (`listener/src/searcher/execution/disjoint-cycle-packer.ts`)
//!
//! Orchestrates single-cycle settlement, `0x16 TRY_SUBSCRIPT` multi-cycle packing, local MDBX/SQLite
//! REVM whole-bundle verification (R-12 clean, R-21 cancel-checked), `0x17` dynamic share sweep +
//! Gate 2 primary-alone worst-case gas survival guard, exact per-wave `(pinned_venue_versions,
//! shared_state_versions)` dependency union (`R-07`, `R-08`), and canonical
//! [`mev_contracts::WaveCandidate`] emission.
//!
//! Hard invariants:
//! - `#![forbid(unsafe_code)]`
//! - ZERO `napi`
//! - ZERO raw `SystemTime::now()` (all timestamps via injected `RuntimeClock`)
//! - ZERO runtime `.unwrap()` / `.expect()`

#![forbid(unsafe_code)]

pub mod coinbase_bribe;
pub mod disjoint_cycle_packer;
pub mod execution_settlement;
pub mod scale_down;

use std::collections::{BTreeMap, BTreeSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, RwLock};

use alloy_primitives::{Address, Bytes, B256, U256};
use mev_contracts::{
    pin_venues_for_wave, ComputePriorityTier, ComputeStage, FrameEdgeOwnership, QuoteOverlay,
    RuntimeClock, StreamFrameSnapshot, TokenMarkRate, WaveCandidate, DEFAULT_STREAM_WEIGHT,
};
use mev_revm::compute_pool::{shared_flat_hot_pool, FlatJobSpec};
use mev_revm::revm_core::{R3aFrameSession, RevmCoreInner};
use mev_revm::revm_types::{
    WireBundleId, WireEthBalanceSnapshot, WireMdbxAccountOverride, WireMdbxR3aCycleBody,
    WireMdbxR3aCycleInput, WireMdbxR3aReq, WireR3aAmount, WireR3aExplicitCall, WireTargetEnv,
};
use num_bigint::{BigInt, BigUint, Sign};

use crate::r2_overlay::{QuoteDependencySet, QuoteVersionTracker};

pub use coinbase_bribe::{
    evaluate_dynamic_0x17_onchain_payout, BribePaymentMode, DynamicWethSweepParams,
    OptimalWethSweepCalldata, WethSweepEncodingMode,
};
pub use disjoint_cycle_packer::{
    build_packed_multi_cycle_payload_with_base_fee, compute_secondary_gate2_required_inner,
    ensure_child_weth_profit_delta_guard_with_min_profit, pair_scoped_prop_amm_pool_key,
    EvaluatePackedMultiCycleInput, EvaluatedPackedMultiCycleResult, FlashloanBorrowUsage,
    MultiCyclePackingMode, PackCompatibilityLedger, PackableCycleCandidate, Packed0x17GasProfile,
    PackedMultiCyclePayload, PropAmmLegUsage, CHILD_0X15_WARM_GAS_FLOOR_PCT,
    MAX_PACKED_DISJOINT_CYCLES, MAX_SHARED_PROP_AMM_PACK, PACKED_0X17_WRAPPER_GAS_OVERHEAD,
};
pub use execution_settlement::{
    ChildStandaloneSurvivalConstraint, ExecutionPayment, ExecutionPaymentInput,
    MultiCycleSurvivalConstraint, PackedDynamic0x17Override, SettledExecutionDecision,
    VerifiedSettlementOutcome, VerifiedSettlementRejection, WethPaymentInput, WethPaymentPlan,
    BRIBE_WALLET_RESERVE,
};
pub use scale_down::{
    check_scale_down_eligibility, compute_scaled_amount_checked,
    evaluate_scale_down_fallback_wave, evaluate_scale_down_fallback_wave_detailed,
    should_emit_scale_down_rung, ScaleDownEvalInput, ScaleDownLadderConfig,
    ScaleDownRungEvaluation, ScaleDownRungOutcome, ScaleDownRungSummary, ScaleDownSkipReason,
    ScaleDownTemplateSource, DEFAULT_SCALE_DOWN_BPS, DEFAULT_SCALE_DOWN_ENABLED,
    DEFAULT_SCALE_DOWN_MIN_PRIMARY_GROSS_WEI, DEFAULT_SCALE_DOWN_MIN_SCALED_RATIO_BPS,
    ENV_SCALE_DOWN_BPS, ENV_SCALE_DOWN_ENABLED, ENV_SCALE_DOWN_MIN_GROSS_WEI, SCALE_DOWN_BPS_MAX,
    SCALE_DOWN_BPS_MIN,
};

/// Canonical settled wave economics summary preserved across Wave R1–R4 contracts.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SettledWaveEconomics {
    pub gross_profit_wei: U256,
    pub base_gas_cost_wei: U256,
    pub coinbase_bid_wei: U256,
    pub expected_net_profit_wei: U256,
}

/// Converts unsigned `U256` to `BigInt` losslessly.
#[inline]
pub fn u256_to_bigint(v: U256) -> BigInt {
    BigInt::from_bytes_be(Sign::Plus, &v.to_be_bytes::<32>())
}

/// Checked conversion from non-negative `BigInt` to `U256` (returns `None` on negative or >256 bits).
#[inline]
pub fn bigint_to_u256_checked(v: &BigInt) -> Option<U256> {
    if v.sign() == Sign::Minus {
        return None;
    }
    let (_, be) = v.to_bytes_be();
    if be.len() > 32 {
        return None;
    }
    let mut buf = [0u8; 32];
    buf[32 - be.len()..].copy_from_slice(&be);
    Some(U256::from_be_bytes(buf))
}

/// Checked conversion from non-negative `BigInt` to `u128`.
#[inline]
pub fn bigint_to_u128_checked(v: &BigInt) -> Option<u128> {
    if v.sign() == Sign::Minus {
        return None;
    }
    u128::try_from(v).ok()
}

/// Checked conversion from non-negative `BigInt` to `u64`.
#[inline]
pub fn bigint_to_u64_checked(v: &BigInt) -> Option<u64> {
    if v.sign() == Sign::Minus {
        return None;
    }
    u64::try_from(v).ok()
}

/// Exact per-wave pinned venue and shared-state version map (`R-07`, `R-08`).
///
/// Preserves `0` sentinel for untouched shared-state addresses so a later write to that address
/// invalidates the wave before signing (`R-07`).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct WaveDependencyVersions {
    pub pinned_venue_versions: BTreeMap<String, u64>,
    pub shared_state_versions: BTreeMap<String, u64>,
}

/// Canonical sorted `(pinned_venue_versions, shared_state_versions)` vector pair.
pub type WaveDependencyVersionVecs = (Vec<(String, u64)>, Vec<(String, u64)>);

impl WaveDependencyVersions {
    /// Builds canonical lowercase-keyed dependency versions from a [`QuoteDependencySet`].
    pub fn from_quote_dependency_set(deps: &QuoteDependencySet) -> Self {
        let mut pinned_venue_versions = BTreeMap::new();
        for (vk, &ver) in &deps.pinned_venue_versions {
            pinned_venue_versions.insert(vk.clone(), ver);
        }
        let mut shared_state_versions = BTreeMap::new();
        for (addr, &ver) in &deps.shared_state_versions {
            shared_state_versions.insert(format!("{addr:#x}"), ver);
        }
        Self {
            pinned_venue_versions,
            shared_state_versions,
        }
    }

    /// Computes exact deterministic union across one or more cycles (taking the max version per
    /// key while preserving `0` sentinels on untouched shared-state addresses).
    pub fn union_all<'a, I>(items: I) -> Self
    where
        I: IntoIterator<Item = &'a Self>,
    {
        let mut pinned_venue_versions = BTreeMap::<String, u64>::new();
        let mut shared_state_versions = BTreeMap::<String, u64>::new();
        for dep in items {
            for (vk, &ver) in &dep.pinned_venue_versions {
                pinned_venue_versions
                    .entry(vk.clone())
                    .and_modify(|prev| {
                        if ver > *prev {
                            *prev = ver;
                        }
                    })
                    .or_insert(ver);
            }
            for (addr, &ver) in &dep.shared_state_versions {
                let norm = addr.trim().to_ascii_lowercase();
                shared_state_versions
                    .entry(norm)
                    .and_modify(|prev| {
                        if ver > *prev {
                            *prev = ver;
                        }
                    })
                    .or_insert(ver);
            }
        }
        Self {
            pinned_venue_versions,
            shared_state_versions,
        }
    }

    /// Fail-closed exact deterministic union across one or more cycles (`P0-02`, `R-07`, `R-08`).
    ///
    /// Preserves `0` sentinels on untouched shared-state addresses and returns `None` if two
    /// cycles pin conflicting versions for the same venue key or shared-state address.
    pub fn try_union_all<'a, I>(items: I) -> Option<Self>
    where
        I: IntoIterator<Item = &'a Self>,
    {
        let mut pinned_venue_versions = BTreeMap::<String, u64>::new();
        let mut shared_state_versions = BTreeMap::<String, u64>::new();
        for dep in items {
            for (vk, &ver) in &dep.pinned_venue_versions {
                match pinned_venue_versions.get(vk) {
                    Some(&prev) if prev != ver => return None,
                    Some(_) => {}
                    None => {
                        pinned_venue_versions.insert(vk.clone(), ver);
                    }
                }
            }
            for (addr, &ver) in &dep.shared_state_versions {
                let norm = addr.trim().to_ascii_lowercase();
                match shared_state_versions.get(&norm) {
                    Some(&prev) if prev != ver => return None,
                    Some(_) => {}
                    None => {
                        shared_state_versions.insert(norm, ver);
                    }
                }
            }
        }
        Some(Self {
            pinned_venue_versions,
            shared_state_versions,
        })
    }

    /// Converts to canonical sorted `(pinned_venue_versions, shared_state_versions)` vectors for
    /// [`WaveCandidate`].
    pub fn to_sorted_vecs(&self) -> WaveDependencyVersionVecs {
        (
            self.pinned_venue_versions
                .iter()
                .map(|(k, &v)| (k.clone(), v))
                .collect(),
            self.shared_state_versions
                .iter()
                .map(|(k, &v)| (k.clone(), v))
                .collect(),
        )
    }
}

/// Pins ONLY the makers and shared-state addresses used by `winning_edge_ids` (`P0-A3`, `R-07`,
/// `R-08`) against the authoritative [`StreamQuoteVersionTracker`].
pub fn resolve_wave_dependencies_from_frame(
    winning_edge_ids: &[String],
    ownership: &FrameEdgeOwnership,
    snapshot: &StreamFrameSnapshot,
    used_dependency_addresses: &BTreeSet<Address>,
    tracker: &QuoteVersionTracker,
) -> Option<WaveDependencyVersions> {
    let (pinned_keys, _digests) = pin_venues_for_wave(winning_edge_ids, ownership, snapshot);
    let dep_set = tracker.snapshot_dependencies_for_keys(&pinned_keys, used_dependency_addresses)?;
    Some(WaveDependencyVersions::from_quote_dependency_set(&dep_set))
}

/// R-12 fail-closed check: verifies `base_r3a_overrides` carries ZERO bytecode on `owner` and
/// ZERO R2 harness addresses before executing any settlement or packed-bundle REVM verification.
pub fn assert_r3a_overrides_clean(
    overrides: &[WireMdbxAccountOverride],
    owner: Address,
    forbidden_harness_addresses: &[Address],
) -> Result<(), String> {
    for ov in overrides {
        if ov.address == owner && (ov.inline_code.is_some() || ov.code_bundle_id.is_some()) {
            return Err(format!(
                "r12_harness_leak: owner {owner:#x} carries non-EOA bytecode in R3a/settlement overrides"
            ));
        }
        if ov.address != owner && forbidden_harness_addresses.contains(&ov.address) {
            return Err(format!(
                "r12_harness_leak: R2 harness address {:#x} leaked into R3a/settlement overrides",
                ov.address
            ));
        }
    }
    Ok(())
}

/// Configuration for [`SettlementAndPacker`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SettlementConfig {
    pub bribe_bps: u64,
    pub min_net_profit_wei: U256,
    pub wallet_floor_wei: Option<U256>,
    pub native_sweep_supported: bool,
    pub fast_v3_sweep_supported: bool,
    pub dynamic_share_sweep_supported: bool,
    pub prefer_dynamic_share_sweep: bool,
    pub allow_priority_fee_auto_select: bool,
    pub use_raw_entry: bool,
    pub multi_cycle_packing_enabled: bool,
    pub max_packed_cycles: usize,
    /// When `true` (default), packed `0x16` bundles MUST pass local MDBX/SQLite REVM whole-bundle
    /// verification before Gate 1/2/3 settlement acceptance.
    pub require_revm_verification_for_packed: bool,
    /// When `true`, also runs local REVM verification on the final `0x17`/`0x12`/`0x10`/`0x08`
    /// payment-wrapped calldata to assert on-chain execution succeeds cleanly.
    pub verify_final_sweep_on_revm: bool,
    pub verification_gas_limit: u64,
    /// Optional exact rational token->WETH mark rates (`P0-11`) used to re-value final measured
    /// non-WETH asset deltas when block-scoped marks are not separately attached.
    pub token_marks: BTreeMap<Address, TokenMarkRate>,
}

impl Default for SettlementConfig {
    fn default() -> Self {
        Self {
            bribe_bps: 9_900,
            min_net_profit_wei: U256::from(1_000_000_000_000u64), // 1e12 wei (0.000001 ETH)
            wallet_floor_wei: Some(U256::from(BRIBE_WALLET_RESERVE)),
            native_sweep_supported: true,
            fast_v3_sweep_supported: true,
            dynamic_share_sweep_supported: true,
            prefer_dynamic_share_sweep: true,
            allow_priority_fee_auto_select: true,
            use_raw_entry: true,
            multi_cycle_packing_enabled: true,
            max_packed_cycles: MAX_PACKED_DISJOINT_CYCLES,
            require_revm_verification_for_packed: true,
            verify_final_sweep_on_revm: true,
            verification_gas_limit: 12_000_000,
            token_marks: BTreeMap::new(),
        }
    }
}

/// Single sized profitable candidate entering [`SettlementAndPacker`] (from BlockScan, any of the
/// 5 Swap Backrun modes, or Claim).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SettlementCandidateInput {
    pub cycle_index: u32,
    pub edge_ids: Vec<String>,
    pub profit_token: Address,
    pub amount_in_raw: U256,
    /// Gross profit denominated in WETH wei (exact WETH delta for WETH profit tokens, or exact
    /// ratio-valued WETH equivalent for non-WETH tokens).
    pub gross_profit_weth: U256,
    /// Optional simulated WETH profit cap (enforces `gross_profit_weth <= simulated_profit_weth`).
    pub simulated_profit_weth: Option<U256>,
    pub raw_swap_gas_used: u64,
    pub pre_refund_inner_gas_used: Option<u64>,
    pub standalone_tx_gas_measured: bool,
    pub pre_weth_balance: Option<U256>,
    pub pre_balance_slot: Option<U256>,
    pub execute_calldata_hex: String,
    /// Complete normalized non-PropAMM write-conflict resource keys (`primary_pools ∪
    /// extra_resource_pools`, incl. Curve `extraResourcePools` & shared vaults, excluding
    /// read-only `edgeRec.resources`).
    pub conflict_resources: Vec<String>,
    /// Directed PropAMM leg usages (`U2`: up to `MAX_SHARED_PROP_AMM_PACK = 3` same-direction
    /// cycles may share the same PropAMM pool under mutually disjoint public pools).
    pub prop_amm_legs: Vec<PropAmmLegUsage>,
    /// Optional flashloan borrow usage for cumulative shared flashloan borrow-cap checks (`U2`).
    pub flashloan_borrow: Option<FlashloanBorrowUsage>,
    /// Per-candidate pinned venue & shared-state version dependencies (`R-07`, `R-08`).
    pub dependencies: WaveDependencyVersions,
}

/// `C12.2B` priority-tier and config-driven stream-weight execution metadata for Settlement
/// (additive so existing [`SettlementExecutionContext`] struct literals stay 100% compatible).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SettlementComputeContext {
    pub priority_tier: ComputePriorityTier,
    pub stream_weight: u32,
}

impl Default for SettlementComputeContext {
    fn default() -> Self {
        Self {
            priority_tier: ComputePriorityTier::HighPriority,
            stream_weight: DEFAULT_STREAM_WEIGHT,
        }
    }
}

impl SettlementComputeContext {
    #[inline]
    pub fn new(priority_tier: ComputePriorityTier, stream_weight: u32) -> Self {
        Self {
            priority_tier,
            stream_weight: stream_weight.max(1),
        }
    }

    #[inline]
    pub fn from_stream_name(stream_name: &str) -> Self {
        let stream_weight = crate::scheduler::shared_compute_scheduler()
            .stream_weights()
            .weight_for(stream_name);
        Self::new(ComputePriorityTier::HighPriority, stream_weight)
    }
}

#[cfg(test)]
static LAST_BALANCE_LOOKUP_THREAD: std::sync::Mutex<(String, bool)> =
    std::sync::Mutex::new((String::new(), false));

#[cfg(test)]
pub(crate) fn last_balance_lookup_thread_for_test() -> (String, bool) {
    LAST_BALANCE_LOOKUP_THREAD
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone()
}

/// Execution and wave-identity context passed to [`SettlementAndPacker`].
#[derive(Debug, Clone)]
pub struct SettlementExecutionContext {
    pub chain_id: u64,
    pub stream_name: String,
    pub connection_epoch: u64,
    pub seq: u64,
    pub target_block: u64,
    pub parent_block: u64,
    pub head_hash: B256,
    pub graph_generation: u64,
    pub execution_epoch: u64,
    pub logical_replacement_uuid: String,
    pub cancel_gen: u32,
    pub revision: u64,
    pub wave_index: u32,
    pub executor_address: Address,
    pub owner_address: Address,
    pub nonce: u64,
    pub next_base_fee_wei: u128,
    /// If `None` and `revm_core` is supplied, read live via `read_owner_eth_balance_inproc`.
    pub wallet_balance_wei: Option<U256>,
    pub target_env: WireTargetEnv,
    pub blob_base_fee: Option<u128>,
    /// Strictly R-12 clean overrides (real EOA zero-code on `owner`, real executor bytecode, ZERO
    /// R2 harnesses).
    pub base_r3a_overrides: Vec<WireMdbxAccountOverride>,
    pub forbidden_r2_harness_addresses: Vec<Address>,
    pub required_code_bundle_ids: Vec<WireBundleId>,
    pub quote_expiry_ms: u64,
    pub frame_deadline_ms: u64,
    pub received_at_ms: u64,
    pub eval_started_at_ms: u64,
    pub cancel_flag: Option<Arc<AtomicBool>>,
}

impl SettlementExecutionContext {
    #[inline]
    pub fn is_cancelled_or_expired(&self, clock: &dyn RuntimeClock) -> bool {
        if self
            .cancel_flag
            .as_ref()
            .is_some_and(|f| f.load(Ordering::Acquire))
        {
            return true;
        }
        self.frame_deadline_ms > 0 && clock.now_unix_ms() >= self.frame_deadline_ms
    }

    #[inline]
    pub fn resolved_stream_weight(&self) -> u32 {
        crate::scheduler::shared_compute_scheduler()
            .stream_weights()
            .weight_for(&self.stream_name)
    }
}

/// Result of settling a single candidate via [`execution_settlement::evaluate_verified_settlement`].
#[derive(Debug, Clone)]
pub struct SettledSingleCandidate {
    pub candidate_idx: usize,
    pub decision: SettledExecutionDecision,
    pub weth_input: WethPaymentInput,
    pub final_calldata_hex: String,
    pub sweep_mode: Option<WethSweepEncodingMode>,
    pub economics: SettledWaveEconomics,
    pub on_chain_floor_payout_wei: Option<U256>,
}

/// Result of local MDBX/SQLite REVM whole-bundle verification.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PackedBundleVerificationResult {
    pub ok: bool,
    pub stale_tip: bool,
    pub gross_profit_wei: U256,
    pub pre_balance: U256,
    pub post_balance: U256,
    pub gas_used: u64,
    pub pre_refund_inner_gas_used: Option<u64>,
    pub evm_error: Option<String>,
}

struct FinalTxVerificationWithEth {
    verification: PackedBundleVerificationResult,
    eth_balances: Option<WireEthBalanceSnapshot>,
}
/// Whether the winning settled wave is a single cycle or a `0x16 TRY_SUBSCRIPT` packed bundle.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WaveSettlementWinnerKind {
    SingleCycle,
    PackedMultiCycle0x16,
}

/// Complete settled winner containing canonical [`WaveCandidate`] + economics + verification proofs.
#[derive(Debug, Clone)]
pub struct SettledWaveResult {
    pub kind: WaveSettlementWinnerKind,
    pub economics: SettledWaveEconomics,
    /// Winning input size in raw flash/input units (`cand.amount_in_raw` for single-cycle waves,
    /// `packed_res.payload.total_amount_in_weth` for packed `0x16` multi-cycle waves).
    pub optimal_amount_in_raw: U256,
    pub wave_candidate: WaveCandidate,
    pub bribe_mode: BribePaymentMode,
    pub sweep_mode: Option<WethSweepEncodingMode>,
    pub selected_cycle_indices: Vec<u32>,
    pub packed_cycle_count: usize,
    pub packed_verification: Option<PackedBundleVerificationResult>,
    pub final_sweep_verification: Option<PackedBundleVerificationResult>,
    pub on_chain_floor_payout_wei: Option<U256>,
    pub packed_safe_raw_swap_gas: Option<u64>,
    pub secondary_evaporable_refund: Option<u64>,
    /// C15.2: Black-box multi-chunk count (`Some(N)` when `N >= 2` beat single-call execution).
    pub chunk_count: Option<u8>,
    /// C15.1: Same-nonce scale-down safety rung basis points (`Some(3500)` for 35% fallback rung).
    pub scale_down_bps: Option<u16>,
}

/// Top-level outcome returned by [`SettlementAndPacker::settle_and_pack_wave`].
#[derive(Debug, Clone)]
pub struct WaveSettlementOutcome {
    pub winner: Option<SettledWaveResult>,
    pub cancelled: bool,
    pub rejected_reason: Option<String>,
    pub packed_attempted: bool,
    pub packed_revm_verified: bool,
    pub packed_rejected_reason: Option<String>,
}

fn decode_hex_calldata(hex_str: &str) -> Result<Bytes, String> {
    let body = hex_str
        .strip_prefix("0x")
        .or_else(|| hex_str.strip_prefix("0X"))
        .ok_or_else(|| format!("invalid calldata hex (missing 0x prefix): {hex_str}"))?;
    let raw = hex::decode(body).map_err(|e| format!("invalid calldata hex: {e}"))?;
    Ok(Bytes::from(raw))
}

fn compute_gas_limit_for_decision(decision: &SettledExecutionDecision) -> Option<u64> {
    if let Some(ref wp) = decision.weth_payment {
        let gl = bigint_to_u64_checked(&wp.selection.gas_limit)?;
        return (gl > 0).then_some(gl);
    }
    let total = bigint_to_u64_checked(&decision.total_gas_used)?;
    if total == 0 {
        return None;
    }
    let scaled = total.checked_mul(13)?.checked_add(9)? / 10;
    let floor = total.checked_add(25_000)?;
    Some(scaled.max(floor))
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct NarrowedSettlementDecisionEconomics {
    base_gas_cost_wei: U256,
    coinbase_bid_wei: U256,
    expected_net_profit_wei: U256,
    max_priority_fee_per_gas_wei: u128,
    max_fee_per_gas_wei: u128,
    gas_limit: u64,
}

/// Fail-closed BigInt -> native narrowing for all settlement economic parameters (`P1-08`).
/// Returns `None` on ANY negative/overflowing conversion instead of substituting zero!
fn narrow_settlement_decision_economics(
    decision: &SettledExecutionDecision,
    next_base_fee_wei: u128,
) -> Option<NarrowedSettlementDecisionEconomics> {
    let base_gas_cost_wei = bigint_to_u256_checked(&decision.base_gas_cost_wei)?;
    let coinbase_bid_wei = bigint_to_u256_checked(&decision.coinbase_bid_wei)?;
    let expected_net_profit_wei = bigint_to_u256_checked(&decision.expected_net_profit_wei)?;
    let max_priority_fee_per_gas_wei = bigint_to_u128_checked(&decision.max_priority_fee_per_gas)?;
    let max_fee_per_gas_wei = next_base_fee_wei.checked_add(max_priority_fee_per_gas_wei)?;
    let gas_limit = compute_gas_limit_for_decision(decision)?;
    Some(NarrowedSettlementDecisionEconomics {
        base_gas_cost_wei,
        coinbase_bid_wei,
        expected_net_profit_wei,
        max_priority_fee_per_gas_wei,
        max_fee_per_gas_wei,
        gas_limit,
    })
}

fn evaluate_0x17_floor_payout(
    weth_payment: Option<&WethPaymentPlan>,
    gross_profit_wei: U256,
    actual_inner_gas: u64,
    next_base_fee_wei: u128,
) -> Option<U256> {
    let plan = weth_payment?;
    let dyn_params = plan.selection.dynamic_share_sweep.as_ref()?;
    let gross_bi = u256_to_bigint(gross_profit_wei);
    let inner_bi = BigInt::from(actual_inner_gas);
    let bf_bi = BigInt::from(next_base_fee_wei);
    let (coinbase_payout_wei, _owner_payout_wei) = coinbase_bribe::evaluate_dynamic_0x17_onchain_payout(
        dyn_params, &gross_bi, &bf_bi, &inner_bi,
    )?;
    bigint_to_u256_checked(&coinbase_payout_wei)
}

/// Exact floor-division rational conversion of raw non-WETH token amount to WETH wei (`P0-11`).
/// Returns `None` if the mark is invalid (`num == 0 || den == 0`) or the result overflows `U256`.
pub fn value_token_amount_in_weth_exact(raw_amount: U256, mark: &TokenMarkRate) -> Option<U256> {
    if !mark.is_valid() {
        return None;
    }
    if raw_amount.is_zero() {
        return Some(U256::ZERO);
    }
    let raw_bu = BigUint::from_bytes_be(&raw_amount.to_be_bytes::<32>());
    let weth_bu = (raw_bu * &mark.num) / &mark.den;
    let be = weth_bu.to_bytes_be();
    if be.len() > 32 {
        return None;
    }
    let mut buf = [0u8; 32];
    buf[32 - be.len()..].copy_from_slice(&be);
    Some(U256::from_be_bytes(buf))
}

#[derive(Debug, Clone)]
enum BlockTokenMarksSource {
    Overlay(Arc<QuoteOverlay>),
    Map(Arc<BTreeMap<Address, TokenMarkRate>>),
}

impl BlockTokenMarksSource {
    #[inline]
    fn get(&self, token: &Address) -> Option<&TokenMarkRate> {
        match self {
            Self::Overlay(ov) => ov.token_to_weth_ratios.get(token),
            Self::Map(map) => map.get(token),
        }
    }

    #[inline]
    fn same_arc(&self, other: &Self) -> bool {
        match (self, other) {
            (Self::Overlay(a), Self::Overlay(b)) => Arc::ptr_eq(a, b),
            (Self::Map(a), Self::Map(b)) => Arc::ptr_eq(a, b),
            _ => false,
        }
    }

    #[cfg(test)]
    fn ptr_eq_map(&self, other: &Arc<BTreeMap<Address, TokenMarkRate>>) -> bool {
        matches!(self, Self::Map(m) if Arc::ptr_eq(m, other))
    }

    #[cfg(test)]
    fn ptr_eq_overlay(&self, other: &Arc<QuoteOverlay>) -> bool {
        matches!(self, Self::Overlay(ov) if Arc::ptr_eq(ov, other))
    }
}

#[derive(Debug, Clone)]
struct BlockScopedTokenMarks {
    block_number: Option<u64>,
    head_hash: B256,
    graph_generation: u64,
    marks: BlockTokenMarksSource,
}

/// Pure-Rust unified `0x16` / `0x17` settlement and multi-cycle packing engine.
#[derive(Debug, Clone)]
pub struct SettlementAndPacker {
    config: SettlementConfig,
    block_token_marks: Arc<RwLock<Option<BlockScopedTokenMarks>>>,
}

impl SettlementAndPacker {
    pub fn new(config: SettlementConfig) -> Self {
        Self {
            config,
            block_token_marks: Arc::new(RwLock::new(None)),
        }
    }

    pub fn config(&self) -> &SettlementConfig {
        &self.config
    }

    /// Attaches exact token->WETH mark rates to this packer's static config (primarily for tests).
    pub fn with_token_marks(mut self, token_marks: BTreeMap<Address, TokenMarkRate>) -> Self {
        self.config.token_marks = token_marks;
        self
    }

    fn set_block_token_marks_source_monotonic(
        &self,
        block_number: u64,
        head_hash: B256,
        graph_generation: u64,
        marks: BlockTokenMarksSource,
    ) {
        // Fast-path read check: steady-state frames in the same block with identical `Arc` avoid
        // taking a write lock altogether (`C12.3A` Dedup `#7`).
        {
            let r = self
                .block_token_marks
                .read()
                .unwrap_or_else(|e| e.into_inner());
            if let Some(ref existing) = *r {
                if existing.block_number > Some(block_number) {
                    return;
                }
                if existing.block_number == Some(block_number)
                    && existing.head_hash == head_hash
                    && (existing.graph_generation > graph_generation
                        || (existing.graph_generation == graph_generation
                            && existing.marks.same_arc(&marks)))
                {
                    return;
                }
            }
        }
        let mut guard = self
            .block_token_marks
            .write()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(ref existing) = *guard {
            if existing.block_number > Some(block_number) {
                return;
            }
            if existing.block_number == Some(block_number)
                && existing.head_hash == head_hash
                && existing.graph_generation > graph_generation
            {
                return;
            }
        }
        *guard = Some(BlockScopedTokenMarks {
            block_number: Some(block_number),
            head_hash,
            graph_generation,
            marks,
        });
    }

    /// Publishes block-number, block-hash, and graph-generation bound token->WETH marks zero-copy
    /// directly via `Arc<QuoteOverlay>` (`C12.3A` Dedup `#7`: `O(1)` `Arc::clone`, ZERO map clones),
    /// enforcing the exact monotonic block/generation guard (while accepting same-height reorgs).
    pub fn set_block_quote_overlay_marks(
        &self,
        block_number: u64,
        head_hash: B256,
        graph_generation: u64,
        quote_overlay: Arc<QuoteOverlay>,
    ) {
        self.set_block_token_marks_source_monotonic(
            block_number,
            head_hash,
            graph_generation,
            BlockTokenMarksSource::Overlay(quote_overlay),
        );
    }

    /// Publishes block-number, block-hash, and graph-generation bound token->WETH marks zero-clone
    /// via `Arc` (`P0-5`), enforcing a monotonic guard so stale concurrent tasks from an older
    /// block or an older graph generation on the same `(block_number, head_hash)` NEVER overwrite
    /// newer marks! Same-height reorgs (`existing.head_hash != head_hash`) are accepted cleanly.
    pub fn set_block_token_marks_arc(
        &self,
        block_number: u64,
        head_hash: B256,
        graph_generation: u64,
        marks: Arc<BTreeMap<Address, TokenMarkRate>>,
    ) {
        self.set_block_token_marks_source_monotonic(
            block_number,
            head_hash,
            graph_generation,
            BlockTokenMarksSource::Map(marks),
        );
    }

    /// Publishes block-hash & graph-generation bound token->WETH marks (`P0-11`, `P1-04`) so
    /// final REVM verification re-values measured non-WETH deltas strictly from the active block's
    /// marks (never reusing stale marks from another block/generation!).
    pub fn set_block_token_marks(
        &self,
        head_hash: B256,
        graph_generation: u64,
        marks: BTreeMap<Address, TokenMarkRate>,
    ) {
        let mut guard = self
            .block_token_marks
            .write()
            .unwrap_or_else(|e| e.into_inner());
        *guard = Some(BlockScopedTokenMarks {
            block_number: None,
            head_hash,
            graph_generation,
            marks: BlockTokenMarksSource::Map(Arc::new(marks)),
        });
    }

    fn resolve_token_mark(
        &self,
        ctx: &SettlementExecutionContext,
        token: Address,
    ) -> Option<TokenMarkRate> {
        {
            let guard = self
                .block_token_marks
                .read()
                .unwrap_or_else(|e| e.into_inner());
            if let Some(ref scoped) = *guard {
                if scoped.head_hash == ctx.head_hash
                    && scoped.graph_generation == ctx.graph_generation
                {
                    if let Some(mark) = scoped.marks.get(&token).filter(|m| m.is_valid()) {
                        return Some(mark.clone());
                    }
                    // Active block marks were explicitly bound for this (head_hash, generation):
                    // if this token is absent from the active block's marks, fail closed unless
                    // static config marks also specify it.
                }
            }
        }
        self.config
            .token_marks
            .get(&token)
            .filter(|m| m.is_valid())
            .cloned()
    }

    /// Resolves effective wallet ETH balance from `ctx.wallet_balance_wei`, warm
    /// [`R3aFrameSession::owner_eth_balance_wei`], or live REVM read.
    ///
    /// C12.2B (`MdbxThreadPolicy::StrictPoolOnly`): Live REVM/MDBX balance reads dispatch via
    /// `shared_flat_hot_pool().run_single(...)` (`mev-hot-*`, `ComputeStage::Settlement`) without
    /// touching Rayon!
    pub fn resolve_wallet_balance(
        &self,
        revm_core: Option<&RevmCoreInner>,
        ctx: &SettlementExecutionContext,
    ) -> Option<BigInt> {
        self.resolve_wallet_balance_with_session(revm_core, None, ctx)
    }

    pub fn resolve_wallet_balance_with_session(
        &self,
        revm_core: Option<&RevmCoreInner>,
        session: Option<&R3aFrameSession>,
        ctx: &SettlementExecutionContext,
    ) -> Option<BigInt> {
        self.resolve_wallet_balance_with_session_and_compute(
            revm_core,
            session,
            ctx,
            SettlementComputeContext::from_stream_name(&ctx.stream_name),
        )
    }

    /// `C12.2B` compute-context-aware wallet ETH balance resolver dispatching live reads via
    /// `shared_flat_hot_pool().run_single(...)` (`ComputeStage::Settlement`, configured
    /// `stream_weight`, cooperative `cancel_flag`) with ZERO Rayon nesting!
    pub fn resolve_wallet_balance_with_session_and_compute(
        &self,
        revm_core: Option<&RevmCoreInner>,
        session: Option<&R3aFrameSession>,
        ctx: &SettlementExecutionContext,
        compute_ctx: SettlementComputeContext,
    ) -> Option<BigInt> {
        if let Some(bal) = ctx.wallet_balance_wei {
            return Some(u256_to_bigint(bal));
        }
        if let Some(bal_u256) = session.and_then(|s| s.owner_eth_balance_wei()) {
            return Some(u256_to_bigint(bal_u256));
        }
        let revm = revm_core?;
        // C12.2B: Dispatch via `shared_flat_hot_pool().run_single(...)` (`ComputeStage::Settlement`,
        // configured `stream_weight`, cooperative `cancel_flag`) so `StrictPoolOnly` holds on
        // `mev-hot-*` with ZERO Rayon `.install()`! Execute inline if already on a flat hot worker
        // to avoid `NestedSubmissionForbidden`.
        let settle_hint = mev_revm::FlatExecHint::settlement()
            .with_tier(compute_ctx.priority_tier)
            .with_stream_weight(compute_ctx.stream_weight);
        let pool = shared_flat_hot_pool();
        let bal_u256 = if pool.is_current_thread_in_pool() {
            #[cfg(test)]
            {
                let name = std::thread::current().name().unwrap_or("").to_string();
                *LAST_BALANCE_LOOKUP_THREAD
                    .lock()
                    .unwrap_or_else(|e| e.into_inner()) = (name, true);
            }
            mev_revm::with_flat_exec_hint(settle_hint, || {
                revm.read_owner_eth_balance_inproc(ctx.head_hash, ctx.owner_address)
            })
            .ok()??
        } else {
            let state_db = Arc::clone(revm.state_db());
            let head_hash = ctx.head_hash;
            let owner_address = ctx.owner_address;
            let cancel = ctx
                .cancel_flag
                .clone()
                .unwrap_or_else(|| Arc::new(AtomicBool::new(false)));
            let spec = FlatJobSpec::new(
                "settlement_read_owner_eth_balance",
                compute_ctx.priority_tier,
                ComputeStage::Settlement,
            )
            .with_stream(ctx.stream_name.as_str(), compute_ctx.stream_weight);
            pool.run_single(spec, cancel, move || {
                #[cfg(test)]
                {
                    let name = std::thread::current().name().unwrap_or("").to_string();
                    let in_flat = shared_flat_hot_pool().is_current_thread_in_pool();
                    *LAST_BALANCE_LOOKUP_THREAD
                        .lock()
                        .unwrap_or_else(|e| e.into_inner()) = (name, in_flat);
                }
                let reader = RevmCoreInner::new_inproc(state_db, 1).ok()?;
                reader
                    .read_owner_eth_balance_inproc(head_hash, owner_address)
                    .ok()?
            })
            .ok()??
        };
        Some(u256_to_bigint(bal_u256))
    }

    /// Settles a single candidate via `/rust-anything`-gated `execution_settlement` + `coinbase_bribe`.
    pub fn settle_single_candidate(
        &self,
        candidate_idx: usize,
        ctx: &SettlementExecutionContext,
        cand: &SettlementCandidateInput,
        wallet_balance: Option<&BigInt>,
    ) -> Result<Option<SettledSingleCandidate>, String> {
        let weth_input = WethPaymentInput {
            raw_swap_gas_used: BigInt::from(cand.raw_swap_gas_used),
            next_base_fee: BigInt::from(ctx.next_base_fee_wei),
            gross_profit_weth: u256_to_bigint(cand.gross_profit_weth),
            simulated_profit_weth: cand.simulated_profit_weth.map(u256_to_bigint),
            min_net_profit_wei: u256_to_bigint(self.config.min_net_profit_wei),
            bribe_bps: BigInt::from(self.config.bribe_bps),
            wallet_balance: wallet_balance.cloned().unwrap_or_else(|| BigInt::from(0u8)),
            wallet_floor_wei: self.config.wallet_floor_wei.map(u256_to_bigint),
            pre_weth_balance: cand.pre_weth_balance.map(u256_to_bigint),
            execute_calldata_hex: cand.execute_calldata_hex.clone(),
            native_sweep_supported: self.config.native_sweep_supported,
            fast_v3_sweep_supported: self.config.fast_v3_sweep_supported,
            dynamic_share_sweep_supported: Some(self.config.dynamic_share_sweep_supported),
            prefer_dynamic_share_sweep: Some(self.config.prefer_dynamic_share_sweep),
            pre_refund_inner_gas_used: cand.pre_refund_inner_gas_used.map(BigInt::from),
            share_bps: None,
            allow_priority_fee_auto_select: Some(self.config.allow_priority_fee_auto_select),
            use_raw_entry: Some(self.config.use_raw_entry),
            require_dynamic_share_sweep: Some(false),
            multi_cycle_survival: None,
        };
        let payment_input = ExecutionPaymentInput {
            profit_token: format!("{:#x}", cand.profit_token),
            weth_input: weth_input.clone(),
        };

        let outcome =
            execution_settlement::evaluate_verified_settlement(&payment_input, wallet_balance)?;
        let VerifiedSettlementOutcome::Ok(decision_box) = outcome else {
            return Ok(None);
        };
        let decision = *decision_box;

        let (final_calldata_hex, sweep_mode) = if let Some(ref wp) = decision.weth_payment {
            let encoded = execution_settlement::encode_weth_payment(
                wp,
                &format!("{:#x}", ctx.executor_address),
                &format!("{:#x}", ctx.owner_address),
            )?;
            (encoded.calldata_hex, Some(encoded.mode))
        } else {
            (cand.execute_calldata_hex.clone(), None)
        };

        // P1-08: Fail-closed narrowing on EVERY economic BigInt -> U256/u128/u64 conversion!
        let Some(narrowed) =
            narrow_settlement_decision_economics(&decision, ctx.next_base_fee_wei)
        else {
            return Ok(None);
        };

        let expected_inner = cand
            .pre_refund_inner_gas_used
            .unwrap_or(cand.raw_swap_gas_used);
        let on_chain_floor_payout_wei = evaluate_0x17_floor_payout(
            decision.weth_payment.as_ref(),
            cand.gross_profit_weth,
            expected_inner,
            ctx.next_base_fee_wei,
        );

        let economics = SettledWaveEconomics {
            gross_profit_wei: cand.gross_profit_weth,
            base_gas_cost_wei: narrowed.base_gas_cost_wei,
            coinbase_bid_wei: narrowed.coinbase_bid_wei,
            expected_net_profit_wei: narrowed.expected_net_profit_wei,
        };

        Ok(Some(SettledSingleCandidate {
            candidate_idx,
            decision,
            weth_input,
            final_calldata_hex,
            sweep_mode,
            economics,
            on_chain_floor_payout_wei,
        }))
    }

    /// Executes local MDBX/SQLite REVM verification for pre-sweep calldata (e.g. packed `0x16`
    /// bundle or Claim exit path) using exact `gas_limit` (never inflating positive caller gas
    /// limit to `verification_gas_limit`) and fail-closed `u64` gas-price conversion (`P0-11`/`P1-08`).
    #[allow(clippy::too_many_arguments)]
    pub fn verify_calldata_on_revm(
        &self,
        revm_core: &RevmCoreInner,
        ctx: &SettlementExecutionContext,
        calldata_hex: &str,
        profit_token: Address,
        pre_balance_slot: Option<U256>,
        gas_limit: u64,
        clock: &dyn RuntimeClock,
    ) -> Result<PackedBundleVerificationResult, String> {
        self.verify_calldata_on_revm_checked(
            revm_core,
            None,
            ctx,
            SettlementComputeContext::from_stream_name(&ctx.stream_name),
            calldata_hex,
            profit_token,
            pre_balance_slot,
            gas_limit,
            clock,
            false,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn verify_calldata_on_revm_checked(
        &self,
        revm_core: &RevmCoreInner,
        session: Option<&R3aFrameSession>,
        ctx: &SettlementExecutionContext,
        compute_ctx: SettlementComputeContext,
        calldata_hex: &str,
        profit_token: Address,
        pre_balance_slot: Option<U256>,
        gas_limit: u64,
        clock: &dyn RuntimeClock,
        r12_already_checked: bool,
    ) -> Result<PackedBundleVerificationResult, String> {
        let exact_gas_limit = if gas_limit > 0 {
            gas_limit
        } else {
            self.config.verification_gas_limit
        };
        self.verify_final_tx_on_revm_with_eth_checked(
            revm_core,
            session,
            ctx,
            compute_ctx,
            calldata_hex,
            profit_token,
            pre_balance_slot,
            exact_gas_limit,
            ctx.next_base_fee_wei,
            clock,
            r12_already_checked,
        )
        .map(|res| res.verification)
    }

    /// Executes local MDBX/SQLite REVM verification replicating the EXACT final signed transaction:
    /// - EXACT final tx `calldata_hex` (`0x17`/`0x12`/`0x10`/`0x08` or raw execute);
    /// - EXACT final tx `exact_gas_limit` (NEVER inflated to config cap!);
    /// - EXACT final `exact_max_fee_per_gas_wei` as tx `gas_price` (NOT bare `base_fee`, failing
    ///   closed on `u64` narrowing overflow!);
    /// - Verifies `ok && status_ok && gas_used > 0 && gas_used <= exact_gas_limit` (`P0-11`, `P1-08`).
    #[allow(clippy::too_many_arguments)]
    pub fn verify_final_tx_on_revm(
        &self,
        revm_core: &RevmCoreInner,
        ctx: &SettlementExecutionContext,
        calldata_hex: &str,
        profit_token: Address,
        pre_balance_slot: Option<U256>,
        exact_gas_limit: u64,
        exact_max_fee_per_gas_wei: u128,
        clock: &dyn RuntimeClock,
    ) -> Result<PackedBundleVerificationResult, String> {
        self.verify_final_tx_on_revm_with_eth(
            revm_core,
            ctx,
            calldata_hex,
            profit_token,
            pre_balance_slot,
            exact_gas_limit,
            exact_max_fee_per_gas_wei,
            clock,
        )
        .map(|res| res.verification)
    }

    #[allow(clippy::too_many_arguments)]
    fn verify_final_tx_on_revm_with_eth(
        &self,
        revm_core: &RevmCoreInner,
        ctx: &SettlementExecutionContext,
        calldata_hex: &str,
        profit_token: Address,
        pre_balance_slot: Option<U256>,
        exact_gas_limit: u64,
        exact_max_fee_per_gas_wei: u128,
        clock: &dyn RuntimeClock,
    ) -> Result<FinalTxVerificationWithEth, String> {
        self.verify_final_tx_on_revm_with_eth_checked(
            revm_core,
            None,
            ctx,
            SettlementComputeContext::from_stream_name(&ctx.stream_name),
            calldata_hex,
            profit_token,
            pre_balance_slot,
            exact_gas_limit,
            exact_max_fee_per_gas_wei,
            clock,
            false,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn verify_final_tx_on_revm_with_eth_checked(
        &self,
        revm_core: &RevmCoreInner,
        session: Option<&R3aFrameSession>,
        ctx: &SettlementExecutionContext,
        compute_ctx: SettlementComputeContext,
        calldata_hex: &str,
        profit_token: Address,
        pre_balance_slot: Option<U256>,
        exact_gas_limit: u64,
        exact_max_fee_per_gas_wei: u128,
        clock: &dyn RuntimeClock,
        r12_already_checked: bool,
    ) -> Result<FinalTxVerificationWithEth, String> {
        if ctx.is_cancelled_or_expired(clock) {
            return Err("cancelled_or_deadline_expired".to_string());
        }
        if !r12_already_checked {
            assert_r3a_overrides_clean(
                &ctx.base_r3a_overrides,
                ctx.owner_address,
                &ctx.forbidden_r2_harness_addresses,
            )?;
        }
        if exact_gas_limit == 0 {
            return Ok(FinalTxVerificationWithEth {
                verification: PackedBundleVerificationResult {
                    ok: false,
                    stale_tip: false,
                    gross_profit_wei: U256::ZERO,
                    pre_balance: U256::ZERO,
                    post_balance: U256::ZERO,
                    gas_used: 0,
                    pre_refund_inner_gas_used: None,
                    evm_error: Some("final_tx_zero_gas_limit".to_string()),
                },
                eth_balances: None,
            });
        }
        let Ok(tx_gas_price_u64) = u64::try_from(exact_max_fee_per_gas_wei) else {
            return Ok(FinalTxVerificationWithEth {
                verification: PackedBundleVerificationResult {
                    ok: false,
                    stale_tip: false,
                    gross_profit_wei: U256::ZERO,
                    pre_balance: U256::ZERO,
                    post_balance: U256::ZERO,
                    gas_used: 0,
                    pre_refund_inner_gas_used: None,
                    evm_error: Some("final_tx_max_fee_per_gas_overflow_u64".to_string()),
                },
                eth_balances: None,
            });
        };
        let calldata = decode_hex_calldata(calldata_hex)?;
        let remaining_ms = if ctx.frame_deadline_ms > 0 {
            Some(
                ctx.frame_deadline_ms
                    .saturating_sub(clock.now_unix_ms())
                    .max(1),
            )
        } else {
            None
        };

        let req = WireMdbxR3aReq {
            chain_id: ctx.chain_id,
            parent_hash: ctx.head_hash,
            target_env: ctx.target_env.clone(),
            blob_base_fee: ctx.blob_base_fee,
            required_code_bundle_ids: ctx.required_code_bundle_ids.clone(),
            state_overrides: ctx.base_r3a_overrides.clone(),
            cycles: vec![WireMdbxR3aCycleInput {
                id: Some("packed_bundle_verify".to_string()),
                profit_token,
                executor: ctx.executor_address,
                owner: ctx.owner_address,
                pre_balance_slot,
                gas_limit: exact_gas_limit,
                gas_price: Some(tx_gas_price_u64),
                value: U256::ZERO,
                max_amount_in: None,
                state_overrides: Vec::new(),
                conflict_resources: Vec::new(),
                run_full_coarse_grid: None,
                body: WireMdbxR3aCycleBody::ExplicitCalls(vec![WireR3aExplicitCall {
                    amount: Some(WireR3aAmount::Text("final_tx".to_string())),
                    data: calldata,
                    value: Some(U256::ZERO),
                    gas_limit: Some(exact_gas_limit),
                    gas_price: Some(tx_gas_price_u64),
                }]),
            }],
            max_threads: Some(1),
            deadline_ms_from_now: remaining_ms,
            two_stage: None,
        };

        // C12.2B: Call REVM final-tx verification directly WITHOUT outer Rayon `.install(...)`
        // nesting, carrying exact `(priority_tier, ComputeStage::Settlement, stream_weight)` into
        // `FlatComputePool` while reusing the warm per-frame `R3aFrameSession`!
        let settle_hint = mev_revm::FlatExecHint::settlement()
            .with_tier(compute_ctx.priority_tier)
            .with_stream_weight(compute_ctx.stream_weight);
        let fused = mev_revm::with_flat_exec_hint(settle_hint, || {
            if let Some(sess) = session {
                revm_core.verify_final_tx_on_session(sess, &req, ctx.cancel_flag.as_deref())
            } else {
                revm_core.run_final_tx_verify_inproc_with_cancel(&req, ctx.cancel_flag.as_deref())
            }
        })
        .map_err(|e| format!("revm_infra_error:settlement_verify:{e}"))?;
        let resp = fused.r3a;

        if resp.cancelled {
            return Err("cancelled_or_deadline_expired".to_string());
        }

        if !resp.ok || resp.stale_tip {
            return Ok(FinalTxVerificationWithEth {
                verification: PackedBundleVerificationResult {
                    ok: false,
                    stale_tip: resp.stale_tip,
                    gross_profit_wei: U256::ZERO,
                    pre_balance: U256::ZERO,
                    post_balance: U256::ZERO,
                    gas_used: 0,
                    pre_refund_inner_gas_used: None,
                    evm_error: resp.fallback_reason.or_else(|| {
                        Some(if resp.stale_tip {
                            "stale_tip".to_string()
                        } else {
                            "revm_infra_error:settlement_verify_not_ok".to_string()
                        })
                    }),
                },
                eth_balances: None,
            });
        }

        let Some(trial) = resp.cycles.first().and_then(|c| c.trials.first()) else {
            return Ok(FinalTxVerificationWithEth {
                verification: PackedBundleVerificationResult {
                    ok: false,
                    stale_tip: false,
                    gross_profit_wei: U256::ZERO,
                    pre_balance: U256::ZERO,
                    post_balance: U256::ZERO,
                    gas_used: 0,
                    pre_refund_inner_gas_used: None,
                    evm_error: Some("missing_verification_trial".to_string()),
                },
                eth_balances: None,
            });
        };

        if trial.not_run && trial.evm_error.as_deref() == Some("cancelled") {
            return Err("cancelled_or_deadline_expired".to_string());
        }

        let Some(exec) = trial.exec.as_ref() else {
            return Ok(FinalTxVerificationWithEth {
                verification: PackedBundleVerificationResult {
                    ok: false,
                    stale_tip: false,
                    gross_profit_wei: U256::ZERO,
                    pre_balance: U256::ZERO,
                    post_balance: U256::ZERO,
                    gas_used: 0,
                    pre_refund_inner_gas_used: None,
                    evm_error: trial
                        .evm_error
                        .clone()
                        .or_else(|| Some("verification_no_exec_fields".to_string())),
                },
                eth_balances: None,
            });
        };

        let gas_within_limit = exec.gas_used > 0 && exec.gas_used <= exact_gas_limit;
        let ok = trial.ok && exec.status_ok && !exec.gross_profit_negative && gas_within_limit;
        let gross_profit_wei = if exec.gross_profit_negative {
            U256::ZERO
        } else {
            exec.gross_profit_abs
        };
        Ok(FinalTxVerificationWithEth {
            verification: PackedBundleVerificationResult {
                ok,
                stale_tip: false,
                gross_profit_wei,
                pre_balance: exec.pre_balance,
                post_balance: exec.post_balance,
                gas_used: exec.gas_used,
                pre_refund_inner_gas_used: exec.pre_refund_inner_gas_used,
                evm_error: if ok {
                    None
                } else if !gas_within_limit {
                    Some(format!(
                        "final_tx_gas_used_exceeds_limit:gas_used={}>gas_limit={exact_gas_limit}",
                        exec.gas_used
                    ))
                } else {
                    trial
                        .evm_error
                        .clone()
                        .or_else(|| exec.error.clone())
                        .or_else(|| Some("packed_bundle_reverted".to_string()))
                },
            },
            eth_balances: if ok { fused.eth_balances } else { None },
        })
    }

    /// Computes exact post-execution net ETH/WETH wealth delta across our controlled balance sheet
    /// (`owner` ETH + `executor` ETH + `executor` residual WETH) strictly from the single fused
    /// final REVM execution (`P0-11`, Item #5), with ZERO duplicate REVM call and ZERO fallback
    /// to pre-sweep `expected_gross_weth`.
    #[inline]
    fn compute_swept_final_net_profit_wei(
        eth: WireEthBalanceSnapshot,
        exec_weth_delta: U256,
    ) -> Result<U256, String> {
        // Exact conservation across our controlled balance sheet AFTER both coinbase bribe AND
        // exact tx gas (`gas_used * exact_max_fee_per_gas_wei` already deducted from `owner`):
        // net = (post_owner_eth - pre_owner_eth) + (post_exec_eth - pre_exec_eth) + exec_weth_delta.
        let owner_eth_net_delta_bi =
            u256_to_bigint(eth.post_owner_eth) - u256_to_bigint(eth.pre_owner_eth);
        let exec_eth_delta_bi = u256_to_bigint(eth.post_exec_eth) - u256_to_bigint(eth.pre_exec_eth);
        let exec_weth_delta_bi = u256_to_bigint(exec_weth_delta);
        let measured_net_bi = owner_eth_net_delta_bi + exec_eth_delta_bi + exec_weth_delta_bi;
        match bigint_to_u256_checked(&measured_net_bi) {
            Some(net_wei) => Ok(net_wei),
            None => Err("final_tx_measured_net_profit_negative_after_gas".to_string()),
        }
    }

    /// Verifies post-execution final tx REVM result & measured net profit strictly from actual
    /// post-execution asset deltas measured by the single fused final REVM execution (NEVER falling
    /// back to pre-sweep `expected_gross_weth`!), against exact final tx `gas_limit`,
    /// `max_fee_per_gas_wei`, and `min_net_profit_wei` (`P0-11`, `P1-08`, Item #5).
    #[cfg(test)]
    #[allow(clippy::too_many_arguments, clippy::type_complexity)]
    fn verify_final_tx_and_net_profit(
        &self,
        revm_core: Option<&RevmCoreInner>,
        ctx: &SettlementExecutionContext,
        final_calldata_hex: &str,
        profit_token: Address,
        pre_balance_slot: Option<U256>,
        sweep_mode: Option<WethSweepEncodingMode>,
        exact_gas_limit: u64,
        exact_max_fee_per_gas_wei: u128,
        clock: &dyn RuntimeClock,
    ) -> Result<Result<(Option<PackedBundleVerificationResult>, Option<U256>), String>, String> {
        self.verify_final_tx_and_net_profit_checked(
            revm_core,
            None,
            ctx,
            SettlementComputeContext::from_stream_name(&ctx.stream_name),
            final_calldata_hex,
            profit_token,
            pre_balance_slot,
            sweep_mode,
            exact_gas_limit,
            exact_max_fee_per_gas_wei,
            clock,
            false,
        )
    }

    #[allow(clippy::too_many_arguments, clippy::type_complexity)]
    fn verify_final_tx_and_net_profit_checked(
        &self,
        revm_core: Option<&RevmCoreInner>,
        session: Option<&R3aFrameSession>,
        ctx: &SettlementExecutionContext,
        compute_ctx: SettlementComputeContext,
        final_calldata_hex: &str,
        profit_token: Address,
        pre_balance_slot: Option<U256>,
        sweep_mode: Option<WethSweepEncodingMode>,
        exact_gas_limit: u64,
        exact_max_fee_per_gas_wei: u128,
        clock: &dyn RuntimeClock,
        r12_already_checked: bool,
    ) -> Result<Result<(Option<PackedBundleVerificationResult>, Option<U256>), String>, String> {
        if !self.config.verify_final_sweep_on_revm {
            return Ok(Ok((None, None)));
        }
        let Some(revm) = revm_core else {
            return Ok(Err(
                "final_tx_revm_verification_required_but_revm_unavailable".to_string(),
            ));
        };
        let verified = self.verify_final_tx_on_revm_with_eth_checked(
            revm,
            session,
            ctx,
            compute_ctx,
            final_calldata_hex,
            profit_token,
            pre_balance_slot,
            exact_gas_limit,
            exact_max_fee_per_gas_wei,
            clock,
            r12_already_checked,
        )?;
        let v = verified.verification;
        if !v.ok {
            return Ok(Err(v
                .evm_error
                .unwrap_or_else(|| "final_tx_revm_verification_failed".to_string())));
        }
        if v.gas_used == 0 || v.gas_used > exact_gas_limit {
            return Ok(Err(format!(
                "final_tx_gas_used_out_of_bounds:gas_used={} gas_limit={exact_gas_limit}",
                v.gas_used
            )));
        }
        let Some(actual_tx_gas_cost_wei) =
            U256::from(v.gas_used).checked_mul(U256::from(exact_max_fee_per_gas_wei))
        else {
            return Ok(Err("final_tx_gas_cost_overflow".to_string()));
        };

        let is_weth = format!("{profit_token:#x}")
            .eq_ignore_ascii_case(coinbase_bribe::WETH_ADDRESS_LOWER);
        let measured_net = match sweep_mode {
            Some(
                WethSweepEncodingMode::V5Dynamic0x17
                | WethSweepEncodingMode::V3Fast0x12
                | WethSweepEncodingMode::V2Native0x10
                | WethSweepEncodingMode::LegacyTipper,
            ) => {
                let Some(eth) = verified.eth_balances else {
                    return Ok(Err("final_tx_missing_eth_balance_snapshot".to_string()));
                };
                match Self::compute_swept_final_net_profit_wei(eth, v.gross_profit_wei) {
                    Ok(net) => net,
                    Err(reason) => return Ok(Err(reason)),
                }
            }
            Some(WethSweepEncodingMode::PriorityFee0x08) | None => {
                let actual_final_gross_weth = if is_weth {
                    v.gross_profit_wei
                } else {
                    if v.gross_profit_wei.is_zero() {
                        return Ok(Err("final_tx_non_weth_zero_measured_profit".to_string()));
                    }
                    let Some(mark) = self.resolve_token_mark(ctx, profit_token) else {
                        return Ok(Err(format!(
                            "final_tx_non_weth_missing_token_mark:{profit_token:#x}"
                        )));
                    };
                    let Some(valued) =
                        value_token_amount_in_weth_exact(v.gross_profit_wei, &mark)
                    else {
                        return Ok(Err(
                            "final_tx_non_weth_mark_valuation_overflow".to_string(),
                        ));
                    };
                    if valued.is_zero() {
                        return Ok(Err("final_tx_non_weth_zero_valued_weth".to_string()));
                    }
                    valued
                };
                let Some(net) = actual_final_gross_weth.checked_sub(actual_tx_gas_cost_wei) else {
                    return Ok(Err(
                        "final_tx_measured_net_profit_negative_after_gas".to_string(),
                    ));
                };
                net
            }
        };

        if measured_net < self.config.min_net_profit_wei {
            return Ok(Err(format!(
                "final_tx_measured_net_below_min:{measured_net}<{}",
                self.config.min_net_profit_wei
            )));
        }
        Ok(Ok((Some(v), Some(measured_net))))
    }

    /// Runs [`Self::verify_final_tx_and_net_profit`] at `initial_gas_limit`, and ONLY when a
    /// zero-priority-fee (`CoinbaseTransfer`) tx reverts at tight `1.3x` `gas_limit` (e.g., pools
    /// or Uniswap V4 hooks asserting `require(gasleft() >= MIN_GAS, "IG")`), probes bounded higher
    /// `gas_limit` steps strictly covered by `wallet_balance >= gl * max_fee + wallet_floor`.
    ///
    /// Returns `(verification_result, measured_net_opt, exact_verified_gas_limit)` so the caller
    /// ALWAYS signs the EXACT `gas_limit` verified on REVM (`P0-11` never bypassed or inflated
    /// without signing!).
    #[cfg(test)]
    #[allow(clippy::too_many_arguments, clippy::type_complexity)]
    fn verify_final_tx_with_gas_limit_headroom(
        &self,
        revm_core: Option<&RevmCoreInner>,
        ctx: &SettlementExecutionContext,
        final_calldata_hex: &str,
        profit_token: Address,
        pre_balance_slot: Option<U256>,
        sweep_mode: Option<WethSweepEncodingMode>,
        initial_gas_limit: u64,
        exact_max_fee_per_gas_wei: u128,
        exact_max_priority_fee_per_gas_wei: u128,
        wallet_balance: Option<&BigInt>,
        clock: &dyn RuntimeClock,
    ) -> Result<Result<(Option<PackedBundleVerificationResult>, Option<U256>, u64), String>, String>
    {
        self.verify_final_tx_with_gas_limit_headroom_checked(
            revm_core,
            None,
            ctx,
            SettlementComputeContext::from_stream_name(&ctx.stream_name),
            final_calldata_hex,
            profit_token,
            pre_balance_slot,
            sweep_mode,
            initial_gas_limit,
            exact_max_fee_per_gas_wei,
            exact_max_priority_fee_per_gas_wei,
            wallet_balance,
            clock,
            false,
        )
    }

    #[allow(clippy::too_many_arguments, clippy::type_complexity)]
    fn verify_final_tx_with_gas_limit_headroom_checked(
        &self,
        revm_core: Option<&RevmCoreInner>,
        session: Option<&R3aFrameSession>,
        ctx: &SettlementExecutionContext,
        compute_ctx: SettlementComputeContext,
        final_calldata_hex: &str,
        profit_token: Address,
        pre_balance_slot: Option<U256>,
        sweep_mode: Option<WethSweepEncodingMode>,
        initial_gas_limit: u64,
        exact_max_fee_per_gas_wei: u128,
        exact_max_priority_fee_per_gas_wei: u128,
        wallet_balance: Option<&BigInt>,
        clock: &dyn RuntimeClock,
        r12_already_checked: bool,
    ) -> Result<Result<(Option<PackedBundleVerificationResult>, Option<U256>, u64), String>, String>
    {
        let initial_err = match self.verify_final_tx_and_net_profit_checked(
            revm_core,
            session,
            ctx,
            compute_ctx,
            final_calldata_hex,
            profit_token,
            pre_balance_slot,
            sweep_mode,
            initial_gas_limit,
            exact_max_fee_per_gas_wei,
            clock,
            r12_already_checked,
        )? {
            Ok((v_opt, net_opt)) => return Ok(Ok((v_opt, net_opt, initial_gas_limit))),
            Err(err) => err,
        };

        // Never escalate gas_limit when REVM verification is off/unavailable, when priority fee
        // > 0 (where higher gas_limit raises worst-case priority-fee burn), or when failure was
        // an economic / overflow / payout-floor rejection rather than an EVM revert/OOG.
        let is_evm_revert_or_oog = initial_err == "revert"
            || initial_err.starts_with("halt:")
            || initial_err.starts_with("final_tx_gas_used_exceeds_limit:");
        if !self.config.verify_final_sweep_on_revm
            || revm_core.is_none()
            || exact_max_priority_fee_per_gas_wei > 0
            || !is_evm_revert_or_oog
        {
            return Ok(Err(initial_err));
        }

        let Some(wallet_u256) = wallet_balance.and_then(bigint_to_u256_checked) else {
            return Ok(Err(initial_err));
        };
        let reserve = U256::from(execution_settlement::BRIBE_WALLET_RESERVE);
        let effective_wallet_floor = self
            .config
            .wallet_floor_wei
            .map(|f| f.max(reserve))
            .unwrap_or(reserve);
        let max_escalated_gl = self
            .config
            .verification_gas_limit
            .min(ctx.target_env.gas_limit.max(initial_gas_limit))
            .min(5_000_000);
        if initial_gas_limit >= max_escalated_gl {
            return Ok(Err(initial_err));
        }

        let raw_steps = [
            initial_gas_limit.saturating_mul(16).saturating_add(9) / 10,
            initial_gas_limit.saturating_mul(22).saturating_add(9) / 10,
            initial_gas_limit.saturating_mul(30).saturating_add(9) / 10,
            max_escalated_gl,
        ];
        let mut prev_gl = initial_gas_limit;
        for step in raw_steps {
            let cand_gl = step.min(max_escalated_gl);
            if cand_gl <= prev_gl {
                continue;
            }
            prev_gl = cand_gl;
            let Some(worst_gas_cost) =
                U256::from(cand_gl).checked_mul(U256::from(exact_max_fee_per_gas_wei))
            else {
                break;
            };
            let Some(required_wallet) = worst_gas_cost.checked_add(effective_wallet_floor) else {
                break;
            };
            if wallet_u256 < required_wallet {
                break;
            }
            if let Ok((v_opt, net_opt)) = self.verify_final_tx_and_net_profit_checked(
                revm_core,
                session,
                ctx,
                compute_ctx,
                final_calldata_hex,
                profit_token,
                pre_balance_slot,
                sweep_mode,
                cand_gl,
                exact_max_fee_per_gas_wei,
                clock,
                r12_already_checked,
            )? {
                return Ok(Ok((v_opt, net_opt, cand_gl)));
            }
        }
        Ok(Err(initial_err))
    }

    /// Settles single candidates, attempts `0x16 TRY_SUBSCRIPT` multi-cycle packing + local REVM
    /// whole-bundle verification + Gate 1/2/3 + `0x17` dynamic share sweep when beneficial, unions
    /// exact per-wave `(pinned_venue_versions, shared_state_versions)`, and emits canonical
    /// [`WaveCandidate`].
    pub fn settle_and_pack_wave(
        &self,
        revm_core: Option<&RevmCoreInner>,
        ctx: &SettlementExecutionContext,
        candidates: &[SettlementCandidateInput],
        clock: &dyn RuntimeClock,
    ) -> Result<WaveSettlementOutcome, String> {
        self.settle_and_pack_wave_with_session(revm_core, None, ctx, candidates, clock)
    }

    /// Session-aware variant of [`Self::settle_and_pack_wave`] reusing the frame's warm
    /// [`R3aFrameSession`] and pre-read `owner` ETH balance across strictly dependency-ordered
    /// serial `0x16 -> economics -> 0x17 -> final REVM` settlement (`C11`, zero speculative
    /// redundant REVM work!).
    pub fn settle_and_pack_wave_with_session(
        &self,
        revm_core: Option<&RevmCoreInner>,
        session: Option<&R3aFrameSession>,
        ctx: &SettlementExecutionContext,
        candidates: &[SettlementCandidateInput],
        clock: &dyn RuntimeClock,
    ) -> Result<WaveSettlementOutcome, String> {
        self.settle_and_pack_wave_with_session_and_compute(
            revm_core,
            session,
            ctx,
            SettlementComputeContext::from_stream_name(&ctx.stream_name),
            candidates,
            clock,
        )
    }

    /// `C12.2B` compute-context-aware settlement entrypoint carrying explicit
    /// `(priority_tier, stream_weight)` into balance reads and `0x16`/`0x17` final REVM
    /// verification with ZERO outer Rayon `.install(...)` nesting.
    pub fn settle_and_pack_wave_with_session_and_compute(
        &self,
        revm_core: Option<&RevmCoreInner>,
        session: Option<&R3aFrameSession>,
        ctx: &SettlementExecutionContext,
        compute_ctx: SettlementComputeContext,
        candidates: &[SettlementCandidateInput],
        clock: &dyn RuntimeClock,
    ) -> Result<WaveSettlementOutcome, String> {
        self.settle_and_pack_wave_with_session_and_compute_and_resizer(
            revm_core,
            session,
            ctx,
            compute_ctx,
            candidates,
            clock,
            None::<fn(&SettlementCandidateInput, U256) -> Option<String>>,
        )
    }

    /// Additive `R001` variant of [`Self::settle_and_pack_wave_with_session_and_compute`] that
    /// accepts an optional child-resizer closure `recompile_child_at_amount(&cand, scaled_amount)`
    /// (returning `None` for already-chunked cycles). When adding the 2nd/3rd+ same-maker cycle to
    /// a `0x16` bundle fails to lift profit due to cumulative slippage on a shared PropAMM pool,
    /// retries once at 50% residual size on the warm [`R3aFrameSession`] and admits the child ONLY
    /// when real sequential REVM marginal net profit is strictly `> 0`.
    #[allow(clippy::too_many_arguments)]
    pub fn settle_and_pack_wave_with_session_and_compute_and_resizer<F>(
        &self,
        revm_core: Option<&RevmCoreInner>,
        session: Option<&R3aFrameSession>,
        ctx: &SettlementExecutionContext,
        compute_ctx: SettlementComputeContext,
        candidates: &[SettlementCandidateInput],
        clock: &dyn RuntimeClock,
        mut recompile_child_at_amount: Option<F>,
    ) -> Result<WaveSettlementOutcome, String>
    where
        F: FnMut(&SettlementCandidateInput, U256) -> Option<String>,
    {
        if ctx.is_cancelled_or_expired(clock) {
            return Ok(WaveSettlementOutcome {
                winner: None,
                cancelled: true,
                rejected_reason: Some("cancelled_or_deadline_expired".to_string()),
                packed_attempted: false,
                packed_revm_verified: false,
                packed_rejected_reason: None,
            });
        }
        assert_r3a_overrides_clean(
            &ctx.base_r3a_overrides,
            ctx.owner_address,
            &ctx.forbidden_r2_harness_addresses,
        )?;
        if candidates.is_empty() {
            return Ok(WaveSettlementOutcome {
                winner: None,
                cancelled: false,
                rejected_reason: Some("no_candidates".to_string()),
                packed_attempted: false,
                packed_revm_verified: false,
                packed_rejected_reason: None,
            });
        }

        let wallet_balance = self.resolve_wallet_balance_with_session_and_compute(
            revm_core,
            session,
            ctx,
            compute_ctx,
        );
        if wallet_balance.is_none() {
            return Ok(WaveSettlementOutcome {
                winner: None,
                cancelled: false,
                rejected_reason: Some("wallet_balance_unavailable".to_string()),
                packed_attempted: false,
                packed_revm_verified: false,
                packed_rejected_reason: None,
            });
        }

        // 1. Settle all individual candidates and rank descending by `(coinbase_bid, expected_net)`.
        let mut settled_singles: Vec<SettledSingleCandidate> = Vec::new();
        for (idx, cand) in candidates.iter().enumerate() {
            if ctx.is_cancelled_or_expired(clock) {
                return Ok(WaveSettlementOutcome {
                    winner: None,
                    cancelled: true,
                    rejected_reason: Some("cancelled_or_deadline_expired".to_string()),
                    packed_attempted: false,
                    packed_revm_verified: false,
                    packed_rejected_reason: None,
                });
            }
            if let Some(settled) =
                self.settle_single_candidate(idx, ctx, cand, wallet_balance.as_ref())?
            {
                settled_singles.push(settled);
            }
        }

        if settled_singles.is_empty() {
            return Ok(WaveSettlementOutcome {
                winner: None,
                cancelled: false,
                rejected_reason: Some("no_affordable_payment".to_string()),
                packed_attempted: false,
                packed_revm_verified: false,
                packed_rejected_reason: None,
            });
        }
        settled_singles.sort_by(|a, b| {
            b.economics
                .coinbase_bid_wei
                .cmp(&a.economics.coinbase_bid_wei)
                .then_with(|| {
                    b.economics
                        .expected_net_profit_wei
                        .cmp(&a.economics.expected_net_profit_wei)
                })
                .then_with(|| a.candidate_idx.cmp(&b.candidate_idx))
        });
        let primary_settled = &settled_singles[0];

        let primary_cand = &candidates[primary_settled.candidate_idx];
        let weth_addr_lower = coinbase_bribe::WETH_ADDRESS_LOWER;
        let primary_is_weth = format!("{:#x}", primary_cand.profit_token)
            .eq_ignore_ascii_case(weth_addr_lower);

        // 2. Attempt `0x16 TRY_SUBSCRIPT` disjoint multi-cycle packing when enabled & WETH v5.
        let mut packed_attempted = false;
        let mut packed_revm_verified = false;
        let mut packed_rejected_reason: Option<String> = None;

        if self.config.multi_cycle_packing_enabled
            && self.config.dynamic_share_sweep_supported
            && primary_is_weth
            && candidates.len() >= 2
        {
            if ctx.is_cancelled_or_expired(clock) {
                return Ok(WaveSettlementOutcome {
                    winner: None,
                    cancelled: true,
                    rejected_reason: Some("cancelled_or_deadline_expired".to_string()),
                    packed_attempted: false,
                    packed_revm_verified: false,
                    packed_rejected_reason: None,
                });
            }

            let base_fee_bi = BigInt::from(ctx.next_base_fee_wei);
            let packable: Vec<PackableCycleCandidate> = candidates
                .iter()
                .enumerate()
                .filter(|(_, c)| {
                    format!("{:#x}", c.profit_token).eq_ignore_ascii_case(weth_addr_lower)
                })
                .filter_map(|(idx, c)| {
                    let cycle_index = i64::try_from(idx).ok()?;
                    let gross_bi = u256_to_bigint(c.gross_profit_weth);
                    let gas_cost_bi = BigInt::from(c.raw_swap_gas_used) * &base_fee_bi;
                    let est_net_wei = if gross_bi > gas_cost_bi {
                        &gross_bi - &gas_cost_bi
                    } else {
                        BigInt::from(0u8)
                    };
                    Some(PackableCycleCandidate {
                        cycle_index,
                        profit_token: format!("{:#x}", c.profit_token),
                        edge_ids: c.edge_ids.clone(),
                        execute_calldata_hex: c.execute_calldata_hex.clone(),
                        gross_profit_weth: gross_bi,
                        est_net_wei,
                        gas_used: BigInt::from(c.raw_swap_gas_used),
                        pre_refund_inner_gas_used: c.pre_refund_inner_gas_used.map(BigInt::from),
                        standalone_tx_gas_measured: Some(c.standalone_tx_gas_measured),
                        amount_in_weth: u256_to_bigint(c.amount_in_raw),
                        conflict_resources: c.conflict_resources.clone(),
                        prop_amm_legs: c.prop_amm_legs.clone(),
                        flashloan_borrow: c.flashloan_borrow.clone(),
                    })
                })
                .collect();

            let max_cycles = self
                .config
                .max_packed_cycles
                .clamp(2, MAX_PACKED_DISJOINT_CYCLES);
            let primary_idx_i64 = i64::try_from(primary_settled.candidate_idx).ok();
            let mut selected = disjoint_cycle_packer::select_disjoint_weth_cycles(
                self.config.multi_cycle_packing_enabled,
                self.config.dynamic_share_sweep_supported,
                true,
                &packable,
                primary_idx_i64,
            )
            .unwrap_or_default();
            if selected.len() > max_cycles {
                selected.truncate(max_cycles);
            }

            if selected.len() >= 2 {
                packed_attempted = true;

                let mut accepted_pack: Vec<PackableCycleCandidate> = vec![selected[0].clone()];
                let mut best_packed_winner: Option<SettledWaveResult> = None;
                let mut last_reject_reason: Option<String> = None;

                enum PackStepOutcome {
                    Accepted(Vec<PackableCycleCandidate>, Box<SettledWaveResult>),
                    Cancelled(String),
                    StaleTip,
                    NoRevmBackend,
                    SlippageOrNoImprovement(String),
                    HardReject(String),
                }

                let try_pack_step = |cur_accepted: &[PackableCycleCandidate],
                                     cur_best: Option<&SettledWaveResult>,
                                     trial_cand: &PackableCycleCandidate,
                                     require_strict_marginal_net: bool,
                                     packed_revm_verified_flag: &mut bool|
                 -> Result<PackStepOutcome, String> {
                    if ctx.is_cancelled_or_expired(clock) {
                        return Ok(PackStepOutcome::Cancelled(
                            "cancelled_before_pack_step".to_string(),
                        ));
                    }
                    let mut trial_selected = Vec::with_capacity(cur_accepted.len() + 1);
                    trial_selected.extend(cur_accepted.iter().cloned());
                    trial_selected.push(trial_cand.clone());

                    let payload = match disjoint_cycle_packer::build_packed_multi_cycle_payload_with_base_fee(
                        &trial_selected,
                        self.config.use_raw_entry,
                        Some(&base_fee_bi),
                    ) {
                        Ok(p) => p,
                        Err(e) => {
                            return Ok(PackStepOutcome::HardReject(format!(
                                "pack_payload_error: {e}"
                            )));
                        }
                    };

                    // Exact mathematical necessary condition for C14.2 Gate 2 (Primary worst-case
                    // OOG survival + Secondary standalone/compact-sibling survival): avoids burning
                    // REVM verification latency on packs guaranteed to fail Gate 2 (ZERO relaxation!).
                    if !disjoint_cycle_packer::passes_gate2_pre_revm_lower_bound(
                        &payload,
                        &base_fee_bi,
                        &u256_to_bigint(self.config.min_net_profit_wei),
                    ) {
                        return Ok(PackStepOutcome::HardReject(
                            "packed_failed_gate2_precheck".to_string(),
                        ));
                    }

                    let sim_result = match revm_core {
                        Some(revm) => {
                            let ver_res = self.verify_calldata_on_revm_checked(
                                revm,
                                session,
                                ctx,
                                compute_ctx,
                                &payload.packed_execute_calldata_hex,
                                primary_cand.profit_token,
                                primary_cand.pre_balance_slot,
                                self.config.verification_gas_limit,
                                clock,
                                true,
                            );
                            match ver_res {
                                Ok(res) => Some(res),
                                Err(e) => {
                                    if e == "cancelled_or_deadline_expired" {
                                        return Ok(PackStepOutcome::Cancelled(
                                            "cancelled_during_revm_verify".to_string(),
                                        ));
                                    }
                                    return Ok(PackStepOutcome::HardReject(format!(
                                        "revm_verify_error: {e}"
                                    )));
                                }
                            }
                        }
                        None => {
                            if self.config.require_revm_verification_for_packed {
                                return Ok(PackStepOutcome::NoRevmBackend);
                            } else {
                                let sum_gross: U256 = trial_selected
                                    .iter()
                                    .filter_map(|s| bigint_to_u256_checked(&s.gross_profit_weth))
                                    .fold(U256::ZERO, U256::saturating_add);
                                let sum_gas: u64 = trial_selected
                                    .iter()
                                    .filter_map(|s| bigint_to_u64_checked(&s.gas_used))
                                    .fold(0u64, u64::saturating_add);
                                let pre_bal = primary_cand.pre_weth_balance.unwrap_or(U256::ZERO);
                                Some(PackedBundleVerificationResult {
                                    ok: !sum_gross.is_zero(),
                                    stale_tip: false,
                                    gross_profit_wei: sum_gross,
                                    pre_balance: pre_bal,
                                    post_balance: pre_bal.saturating_add(sum_gross),
                                    gas_used: sum_gas,
                                    pre_refund_inner_gas_used: None,
                                    evm_error: None,
                                })
                            }
                        }
                    };

                    let Some(ver) = sim_result else {
                        return Ok(PackStepOutcome::HardReject(
                            "revm_verify_none".to_string(),
                        ));
                    };
                    if ver.stale_tip {
                        return Ok(PackStepOutcome::StaleTip);
                    }
                    if !ver.ok || ver.gross_profit_wei.is_zero() {
                        return Ok(PackStepOutcome::SlippageOrNoImprovement(
                            ver.evm_error
                                .clone()
                                .unwrap_or_else(|| "packed_revm_failed".to_string()),
                        ));
                    }

                    *packed_revm_verified_flag =
                        *packed_revm_verified_flag || revm_core.is_some();
                    let eval_inp = EvaluatePackedMultiCycleInput {
                        payload,
                        packed_gross_weth: u256_to_bigint(ver.gross_profit_wei),
                        packed_billed_tx_gas: BigInt::from(ver.gas_used),
                        packed_pre_refund_inner_gas: ver
                            .pre_refund_inner_gas_used
                            .map(BigInt::from),
                        pre_weth_balance: Some(u256_to_bigint(ver.pre_balance)),
                        primary_single_bid_wei: primary_settled.decision.coinbase_bid_wei.clone(),
                        primary_single_net_wei: primary_settled
                            .decision
                            .expected_net_profit_wei
                            .clone(),
                        next_base_fee: BigInt::from(ctx.next_base_fee_wei),
                        min_net_profit_wei: u256_to_bigint(self.config.min_net_profit_wei),
                        bribe_bps: BigInt::from(self.config.bribe_bps),
                        wallet_balance: wallet_balance
                            .clone()
                            .unwrap_or_else(|| BigInt::from(0u8)),
                        wallet_floor_wei: self.config.wallet_floor_wei.map(u256_to_bigint),
                        executor_address: format!("{:#x}", ctx.executor_address),
                        owner_address: format!("{:#x}", ctx.owner_address),
                        native_sweep_supported: self.config.native_sweep_supported,
                        fast_v3_sweep_supported: self.config.fast_v3_sweep_supported,
                        use_raw_entry: Some(self.config.use_raw_entry),
                        primary_single_input: Some(primary_settled.weth_input.clone()),
                    };

                    let Some(packed_res) =
                        disjoint_cycle_packer::evaluate_packed_multi_cycle_settlement(&eval_inp)?
                    else {
                        return Ok(PackStepOutcome::SlippageOrNoImprovement(
                            "packed_failed_gate1_gate2_or_gate3".to_string(),
                        ));
                    };

                    // P1-08: Fail-closed narrowing BEFORE final REVM verification!
                    let (Some(narrowed), Some(resolved_inner)) = (
                        narrow_settlement_decision_economics(
                            &packed_res.decision,
                            ctx.next_base_fee_wei,
                        ),
                        bigint_to_u64_checked(&packed_res.resolved_pre_refund_inner_gas),
                    ) else {
                        return Ok(PackStepOutcome::HardReject(
                            "packed_economic_narrowing_overflow".to_string(),
                        ));
                    };

                    // P0-02: Fail-closed exact union of `(pinned_venue_versions, shared_state_versions)`
                    // strictly over `trial_selected` BEFORE final REVM verification.
                    let selected_indices: Vec<usize> = packed_res
                        .payload
                        .selected
                        .iter()
                        .filter_map(|s| usize::try_from(s.cycle_index).ok())
                        .filter(|&i| i < candidates.len())
                        .collect();
                    if selected_indices.len() != trial_selected.len() {
                        return Ok(PackStepOutcome::HardReject(
                            "packed_selected_index_mismatch".to_string(),
                        ));
                    }
                    let Some(deps_union) = WaveDependencyVersions::try_union_all(
                        selected_indices.iter().map(|&i| &candidates[i].dependencies),
                    ) else {
                        return Ok(PackStepOutcome::HardReject(
                            "packed_quote_version_conflict".to_string(),
                        ));
                    };

                    // P0-11: Mandatory final REVM verification on EXACT final `0x17` calldata,
                    // EXACT `gas_limit`, and EXACT `max_fee_per_gas_wei` + post-exec net profit!
                    let (final_ver, measured_packed_net, resolved_packed_gl) = match self
                        .verify_final_tx_with_gas_limit_headroom_checked(
                            revm_core,
                            session,
                            ctx,
                            compute_ctx,
                            &packed_res.sweep_calldata_hex,
                            primary_cand.profit_token,
                            primary_cand.pre_balance_slot,
                            Some(packed_res.sweep_mode),
                            narrowed.gas_limit,
                            narrowed.max_fee_per_gas_wei,
                            narrowed.max_priority_fee_per_gas_wei,
                            wallet_balance.as_ref(),
                            clock,
                            true,
                        ) {
                        Ok(Ok(triple)) => triple,
                        Ok(Err(err_reason)) => {
                            return Ok(PackStepOutcome::SlippageOrNoImprovement(err_reason));
                        }
                        Err(e) if e == "cancelled_or_deadline_expired" => {
                            return Ok(PackStepOutcome::Cancelled(
                                "cancelled_during_final_verify".to_string(),
                            ));
                        }
                        Err(e) => return Err(e),
                    };

                    let verified_net_wei = measured_packed_net
                        .map(|m| narrowed.expected_net_profit_wei.min(m))
                        .unwrap_or(narrowed.expected_net_profit_wei);

                    // U2 Guard 3: ONLY accept/replace if actual REVM-verified gross/bid/net
                    // strictly dominate BOTH primary single-cycle AND any prior accepted prefix!
                    // For a 50% scale-down retry, require STRICT positive marginal net profit
                    // (`verified_net_wei > prev_net`)!
                    let beats_primary = ver.gross_profit_wei
                        > primary_settled.economics.gross_profit_wei
                        && narrowed.coinbase_bid_wei > primary_settled.economics.coinbase_bid_wei
                        && if require_strict_marginal_net {
                            verified_net_wei > primary_settled.economics.expected_net_profit_wei
                        } else {
                            verified_net_wei >= primary_settled.economics.expected_net_profit_wei
                        };
                    let beats_prev = cur_best.is_none_or(|prev| {
                        ver.gross_profit_wei > prev.economics.gross_profit_wei
                            && narrowed.coinbase_bid_wei > prev.economics.coinbase_bid_wei
                            && if require_strict_marginal_net {
                                verified_net_wei > prev.economics.expected_net_profit_wei
                            } else {
                                verified_net_wei >= prev.economics.expected_net_profit_wei
                            }
                    });
                    if !beats_primary || !beats_prev {
                        return Ok(PackStepOutcome::SlippageOrNoImprovement(
                            "packed_revm_net_or_bid_no_improvement".to_string(),
                        ));
                    }

                    let selected_cycle_indices: Vec<u32> = selected_indices
                        .iter()
                        .map(|&i| candidates[i].cycle_index)
                        .collect();
                    let (pinned_venue_versions, shared_state_versions) =
                        deps_union.to_sorted_vecs();
                    let calldata = decode_hex_calldata(&packed_res.sweep_calldata_hex)?;
                    let on_chain_floor_payout_wei = evaluate_0x17_floor_payout(
                        Some(&packed_res.weth_payment),
                        ver.gross_profit_wei,
                        resolved_inner,
                        ctx.next_base_fee_wei,
                    );
                    let economics = SettledWaveEconomics {
                        gross_profit_wei: ver.gross_profit_wei,
                        base_gas_cost_wei: narrowed.base_gas_cost_wei,
                        coinbase_bid_wei: narrowed.coinbase_bid_wei,
                        expected_net_profit_wei: verified_net_wei,
                    };
                    let wave_candidate = WaveCandidate {
                        stream_name: ctx.stream_name.clone(),
                        connection_epoch: ctx.connection_epoch,
                        seq: ctx.seq,
                        target_block: ctx.target_block,
                        parent_block: ctx.parent_block,
                        head_hash: ctx.head_hash,
                        graph_generation: ctx.graph_generation,
                        execution_epoch: ctx.execution_epoch,
                        logical_replacement_uuid: ctx.logical_replacement_uuid.clone(),
                        cancel_gen: ctx.cancel_gen,
                        revision: ctx.revision,
                        wave_index: ctx.wave_index,
                        edge_ids: packed_res.payload.merged_edge_ids.clone(),
                        executor_address: ctx.executor_address,
                        profit_token: primary_cand.profit_token,
                        gross_profit_wei: economics.gross_profit_wei,
                        net_profit_wei: economics.expected_net_profit_wei,
                        coinbase_bid_wei: economics.coinbase_bid_wei,
                        gas_limit: resolved_packed_gl,
                        max_fee_per_gas_wei: narrowed.max_fee_per_gas_wei,
                        max_priority_fee_per_gas_wei: narrowed.max_priority_fee_per_gas_wei,
                        nonce: ctx.nonce,
                        calldata,
                        pinned_venue_versions,
                        shared_state_versions,
                        quote_expiry_ms: ctx.quote_expiry_ms,
                        frame_deadline_ms: ctx.frame_deadline_ms,
                        received_at_ms: ctx.received_at_ms,
                        eval_started_at_ms: ctx.eval_started_at_ms,
                    };
                    let packed_amount_in_raw =
                        bigint_to_u256_checked(&packed_res.payload.total_amount_in_weth)
                            .unwrap_or(primary_cand.amount_in_raw);
                    Ok(PackStepOutcome::Accepted(
                        trial_selected,
                        Box::new(SettledWaveResult {
                            kind: WaveSettlementWinnerKind::PackedMultiCycle0x16,
                            economics,
                            optimal_amount_in_raw: packed_amount_in_raw,
                            wave_candidate,
                            bribe_mode: packed_res.decision.bribe_mode,
                            sweep_mode: Some(packed_res.sweep_mode),
                            selected_cycle_indices,
                            packed_cycle_count: packed_res.payload.selected.len(),
                            packed_verification: Some(ver),
                            final_sweep_verification: final_ver,
                            on_chain_floor_payout_wei,
                            packed_safe_raw_swap_gas: bigint_to_u64_checked(
                                &packed_res.safe_packed_raw_swap_gas,
                            ),
                            secondary_evaporable_refund: bigint_to_u64_checked(
                                &packed_res.secondary_evaporable_refund,
                            ),
                            chunk_count: None,
                            scale_down_bps: None,
                        }),
                    ))
                };

                for next_cand in selected.iter().skip(1) {
                    match try_pack_step(
                        &accepted_pack,
                        best_packed_winner.as_ref(),
                        next_cand,
                        false,
                        &mut packed_revm_verified,
                    )? {
                        PackStepOutcome::Accepted(new_pack, winner) => {
                            accepted_pack = new_pack;
                            best_packed_winner = Some(*winner);
                        }
                        PackStepOutcome::Cancelled(reason) => {
                            return Ok(WaveSettlementOutcome {
                                winner: None,
                                cancelled: true,
                                rejected_reason: Some("cancelled_or_deadline_expired".to_string()),
                                packed_attempted: true,
                                packed_revm_verified,
                                packed_rejected_reason: Some(reason),
                            });
                        }
                        PackStepOutcome::StaleTip => {
                            last_reject_reason = Some("stale_tip".to_string());
                            break;
                        }
                        PackStepOutcome::NoRevmBackend => {
                            last_reject_reason =
                                Some("revm_backend_unavailable_for_packed".to_string());
                            break;
                        }
                        PackStepOutcome::HardReject(reason) => {
                            last_reject_reason = Some(reason);
                        }
                        PackStepOutcome::SlippageOrNoImprovement(reason) => {
                            last_reject_reason = Some(reason);
                            // R001 Cut 3: When a 2nd/3rd+ same-maker unchunked child fails to lift
                            // net profit due to cumulative slippage on a shared PropAMM pool, try
                            // ONE 50% residual scale-down recompile on the warm `R3aFrameSession`
                            // and admit ONLY if real sequential REVM marginal net profit is `> 0`.
                            if revm_core.is_some() && !ctx.is_cancelled_or_expired(clock) {
                                if let Some(ref mut resizer) = recompile_child_at_amount {
                                    if let Some(orig_cand) = usize::try_from(next_cand.cycle_index)
                                        .ok()
                                        .and_then(|i| candidates.get(i))
                                    {
                                        let half_amount = orig_cand.amount_in_raw / U256::from(2u64);
                                        if !half_amount.is_zero()
                                            && half_amount < orig_cand.amount_in_raw
                                        {
                                            if let Some(scaled_cd_hex) =
                                                resizer(orig_cand, half_amount)
                                            {
                                                if scaled_cd_hex != next_cand.execute_calldata_hex {
                                                    let mut scaled_cand = next_cand.clone();
                                                    scaled_cand.execute_calldata_hex =
                                                        scaled_cd_hex;
                                                    scaled_cand.amount_in_weth =
                                                        u256_to_bigint(half_amount);
                                                    let half_gross =
                                                        &next_cand.gross_profit_weth / BigInt::from(2u8);
                                                    let gas_cost =
                                                        &next_cand.gas_used * &base_fee_bi;
                                                    scaled_cand.gross_profit_weth =
                                                        half_gross.clone();
                                                    scaled_cand.est_net_wei =
                                                        if half_gross > gas_cost {
                                                            half_gross - gas_cost
                                                        } else {
                                                            BigInt::from(0u8)
                                                        };
                                                    match try_pack_step(
                                                        &accepted_pack,
                                                        best_packed_winner.as_ref(),
                                                        &scaled_cand,
                                                        true,
                                                        &mut packed_revm_verified,
                                                    )? {
                                                        PackStepOutcome::Accepted(
                                                            new_pack,
                                                            winner,
                                                        ) => {
                                                            accepted_pack = new_pack;
                                                            best_packed_winner = Some(*winner);
                                                        }
                                                        PackStepOutcome::Cancelled(c_reason) => {
                                                            return Ok(WaveSettlementOutcome {
                                                                winner: None,
                                                                cancelled: true,
                                                                rejected_reason: Some(
                                                                    "cancelled_or_deadline_expired"
                                                                        .to_string(),
                                                                ),
                                                                packed_attempted: true,
                                                                packed_revm_verified,
                                                                packed_rejected_reason: Some(
                                                                    c_reason,
                                                                ),
                                                            });
                                                        }
                                                        PackStepOutcome::StaleTip => {
                                                            last_reject_reason =
                                                                Some("stale_tip".to_string());
                                                            break;
                                                        }
                                                        PackStepOutcome::NoRevmBackend
                                                        | PackStepOutcome::HardReject(_)
                                                        | PackStepOutcome::SlippageOrNoImprovement(
                                                            _,
                                                        ) => {}
                                                    }
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }

                if let Some(winner) = best_packed_winner {
                    return Ok(WaveSettlementOutcome {
                        winner: Some(winner),
                        cancelled: false,
                        rejected_reason: None,
                        packed_attempted: true,
                        packed_revm_verified,
                        packed_rejected_reason: None,
                    });
                }
                packed_rejected_reason = last_reject_reason;
            }
        }

        // 3. Emit highest-bidding REVM-verified single-cycle winner with P1-08 fail-closed
        //    narrowing AND P0-11 mandatory final REVM verification matching exact calldata, exact
        //    signed `gas_limit`, and exact `max_fee_per_gas_wei`!
        let mut first_reject_reason: Option<String> = None;
        for settled_single in settled_singles {
            if ctx.is_cancelled_or_expired(clock) {
                return Ok(WaveSettlementOutcome {
                    winner: None,
                    cancelled: true,
                    rejected_reason: Some("cancelled_or_deadline_expired".to_string()),
                    packed_attempted,
                    packed_revm_verified,
                    packed_rejected_reason,
                });
            }
            let cand = &candidates[settled_single.candidate_idx];
            let Some(narrowed_single) = narrow_settlement_decision_economics(
                &settled_single.decision,
                ctx.next_base_fee_wei,
            ) else {
                first_reject_reason
                    .get_or_insert_with(|| "single_economic_narrowing_overflow".to_string());
                continue;
            };

            let single_verify_res = self.verify_final_tx_with_gas_limit_headroom_checked(
                revm_core,
                session,
                ctx,
                compute_ctx,
                &settled_single.final_calldata_hex,
                cand.profit_token,
                cand.pre_balance_slot,
                settled_single.sweep_mode,
                narrowed_single.gas_limit,
                narrowed_single.max_fee_per_gas_wei,
                narrowed_single.max_priority_fee_per_gas_wei,
                wallet_balance.as_ref(),
                clock,
                true,
            );
            let (final_sweep_verification, measured_single_net, resolved_single_gl) =
                match single_verify_res {
                Ok(Ok(triple)) => triple,
                Ok(Err(err_reason)) => {
                    first_reject_reason.get_or_insert(err_reason);
                    continue;
                }
                Err(e) if e == "cancelled_or_deadline_expired" => {
                    return Ok(WaveSettlementOutcome {
                        winner: None,
                        cancelled: true,
                        rejected_reason: Some(e),
                        packed_attempted,
                        packed_revm_verified,
                        packed_rejected_reason,
                    });
                }
                Err(e) => return Err(e),
            };

            let calldata = decode_hex_calldata(&settled_single.final_calldata_hex)?;
            let (pinned_venue_versions, shared_state_versions) =
                cand.dependencies.to_sorted_vecs();
            let verified_single_net = measured_single_net
                .map(|m| narrowed_single.expected_net_profit_wei.min(m))
                .unwrap_or(narrowed_single.expected_net_profit_wei);
            let mut single_economics = settled_single.economics;
            single_economics.expected_net_profit_wei = verified_single_net;

            let wave_candidate = WaveCandidate {
                stream_name: ctx.stream_name.clone(),
                connection_epoch: ctx.connection_epoch,
                seq: ctx.seq,
                target_block: ctx.target_block,
                parent_block: ctx.parent_block,
                head_hash: ctx.head_hash,
                graph_generation: ctx.graph_generation,
                execution_epoch: ctx.execution_epoch,
                logical_replacement_uuid: ctx.logical_replacement_uuid.clone(),
                cancel_gen: ctx.cancel_gen,
                revision: ctx.revision,
                wave_index: ctx.wave_index,
                edge_ids: cand.edge_ids.clone(),
                executor_address: ctx.executor_address,
                profit_token: cand.profit_token,
                gross_profit_wei: single_economics.gross_profit_wei,
                net_profit_wei: verified_single_net,
                coinbase_bid_wei: narrowed_single.coinbase_bid_wei,
                gas_limit: resolved_single_gl,
                max_fee_per_gas_wei: narrowed_single.max_fee_per_gas_wei,
                max_priority_fee_per_gas_wei: narrowed_single.max_priority_fee_per_gas_wei,
                nonce: ctx.nonce,
                calldata,
                pinned_venue_versions,
                shared_state_versions,
                quote_expiry_ms: ctx.quote_expiry_ms,
                frame_deadline_ms: ctx.frame_deadline_ms,
                received_at_ms: ctx.received_at_ms,
                eval_started_at_ms: ctx.eval_started_at_ms,
            };

            return Ok(WaveSettlementOutcome {
                winner: Some(SettledWaveResult {
                    kind: WaveSettlementWinnerKind::SingleCycle,
                    economics: single_economics,
                    optimal_amount_in_raw: cand.amount_in_raw,
                    wave_candidate,
                    bribe_mode: settled_single.decision.bribe_mode,
                    sweep_mode: settled_single.sweep_mode,
                    selected_cycle_indices: vec![cand.cycle_index],
                    packed_cycle_count: 1,
                    packed_verification: None,
                    final_sweep_verification,
                    on_chain_floor_payout_wei: settled_single.on_chain_floor_payout_wei,
                    packed_safe_raw_swap_gas: None,
                    secondary_evaporable_refund: None,
                    chunk_count: None,
                    scale_down_bps: None,
                }),
                cancelled: false,
                rejected_reason: None,
                packed_attempted,
                packed_revm_verified,
                packed_rejected_reason,
            });
        }

        Ok(WaveSettlementOutcome {
            winner: None,
            cancelled: false,
            rejected_reason: Some(
                first_reject_reason
                    .unwrap_or_else(|| "final_tx_revm_verification_failed".to_string()),
            ),
            packed_attempted,
            packed_revm_verified,
            packed_rejected_reason,
        })
    }

    /// Settles and P0-11 REVM-verifies a `C15.2` [`crate::sizing::ChunkedCycleWinner`] through
    /// `settle_chunked_cycle_winner` (`V5Dynamic0x17`), returning a complete [`SettledWaveResult`]
    /// stamped with `chunk_count = Some(chunk_winner.chunk_count as u8)`.
    ///
    /// Fails closed (`Ok(None)`) on cancellation, missing wallet balance, non-positive/below-floor
    /// net profit, or P0-11 final REVM verification rejection so the unchunked winner is NEVER
    /// jeopardized; propagates `Err` only on R-12 safety or fatal REVM infrastructure errors.
    #[allow(clippy::too_many_arguments)]
    pub fn settle_and_verify_chunked_cycle_winner(
        &self,
        revm_core: Option<&RevmCoreInner>,
        session: Option<&R3aFrameSession>,
        ctx: &SettlementExecutionContext,
        compute_ctx: SettlementComputeContext,
        primary_candidate: &SettlementCandidateInput,
        chunk_winner: &crate::sizing::ChunkedCycleWinner,
        clock: &dyn RuntimeClock,
    ) -> Result<Option<SettledWaveResult>, String> {
        if ctx.is_cancelled_or_expired(clock) {
            return Ok(None);
        }
        assert_r3a_overrides_clean(
            &ctx.base_r3a_overrides,
            ctx.owner_address,
            &ctx.forbidden_r2_harness_addresses,
        )?;
        if chunk_winner.chunk_count < 2 {
            return Ok(None);
        }
        let Some(wallet_balance) = self.resolve_wallet_balance_with_session_and_compute(
            revm_core,
            session,
            ctx,
            compute_ctx,
        ) else {
            return Ok(None);
        };
        let Some(wallet_u256) = bigint_to_u256_checked(&wallet_balance) else {
            return Ok(None);
        };
        let min_net_u128 = u128::try_from(self.config.min_net_profit_wei).unwrap_or(u128::MAX);
        let executor_hex = format!("{:#x}", ctx.executor_address);
        let owner_hex = format!("{:#x}", ctx.owner_address);
        let settled_chunk = match crate::sizing::settle_chunked_cycle_winner(
            chunk_winner,
            &executor_hex,
            &owner_hex,
            ctx.next_base_fee_wei,
            self.config.bribe_bps,
            min_net_u128,
            wallet_u256,
            Some(chunk_winner.pre_balance),
        ) {
            Ok(Some(s)) => s,
            Ok(None) | Err(_) => return Ok(None),
        };
        let Some(narrowed) = narrow_settlement_decision_economics(
            &settled_chunk.decision,
            ctx.next_base_fee_wei,
        ) else {
            return Ok(None);
        };
        if narrowed.expected_net_profit_wei < self.config.min_net_profit_wei {
            return Ok(None);
        }
        if let Some(floor) = self.config.wallet_floor_wei {
            let Some(worst_gas) =
                U256::from(narrowed.gas_limit).checked_mul(U256::from(narrowed.max_fee_per_gas_wei))
            else {
                return Ok(None);
            };
            let Some(needed) = worst_gas.checked_add(floor) else {
                return Ok(None);
            };
            if wallet_u256 < needed {
                return Ok(None);
            }
        }

        let (final_sweep_verification, measured_net, resolved_gas_limit) = match self
            .verify_final_tx_with_gas_limit_headroom_checked(
                revm_core,
                session,
                ctx,
                compute_ctx,
                &settled_chunk.sweep_calldata_hex,
                primary_candidate.profit_token,
                primary_candidate.pre_balance_slot,
                Some(settled_chunk.sweep_mode),
                narrowed.gas_limit,
                narrowed.max_fee_per_gas_wei,
                narrowed.max_priority_fee_per_gas_wei,
                Some(&wallet_balance),
                clock,
                true,
            ) {
            Ok(Ok(triple)) => triple,
            Ok(Err(_)) => return Ok(None),
            Err(e) if e == "cancelled_or_deadline_expired" => return Ok(None),
            Err(e) => return Err(e),
        };

        let verified_net_wei = measured_net
            .map(|m| narrowed.expected_net_profit_wei.min(m))
            .unwrap_or(narrowed.expected_net_profit_wei);
        if verified_net_wei < self.config.min_net_profit_wei {
            return Ok(None);
        }
        let Ok(calldata) = decode_hex_calldata(&settled_chunk.sweep_calldata_hex) else {
            return Ok(None);
        };
        let expected_inner = chunk_winner
            .pre_refund_inner_gas_used
            .unwrap_or(chunk_winner.gas_used);
        let on_chain_floor_payout_wei = evaluate_0x17_floor_payout(
            settled_chunk.decision.weth_payment.as_ref(),
            U256::from(chunk_winner.gross_profit_wei),
            expected_inner,
            ctx.next_base_fee_wei,
        );
        let (pinned_venue_versions, shared_state_versions) =
            primary_candidate.dependencies.to_sorted_vecs();
        let economics = SettledWaveEconomics {
            gross_profit_wei: U256::from(chunk_winner.gross_profit_wei),
            base_gas_cost_wei: narrowed.base_gas_cost_wei,
            coinbase_bid_wei: narrowed.coinbase_bid_wei,
            expected_net_profit_wei: verified_net_wei,
        };
        let wave_candidate = WaveCandidate {
            stream_name: ctx.stream_name.clone(),
            connection_epoch: ctx.connection_epoch,
            seq: ctx.seq,
            target_block: ctx.target_block,
            parent_block: ctx.parent_block,
            head_hash: ctx.head_hash,
            graph_generation: ctx.graph_generation,
            execution_epoch: ctx.execution_epoch,
            logical_replacement_uuid: ctx.logical_replacement_uuid.clone(),
            cancel_gen: ctx.cancel_gen,
            revision: ctx.revision,
            wave_index: ctx.wave_index,
            edge_ids: primary_candidate.edge_ids.clone(),
            executor_address: ctx.executor_address,
            profit_token: primary_candidate.profit_token,
            gross_profit_wei: economics.gross_profit_wei,
            net_profit_wei: verified_net_wei,
            coinbase_bid_wei: economics.coinbase_bid_wei,
            gas_limit: resolved_gas_limit,
            max_fee_per_gas_wei: narrowed.max_fee_per_gas_wei,
            max_priority_fee_per_gas_wei: narrowed.max_priority_fee_per_gas_wei,
            nonce: ctx.nonce,
            calldata,
            pinned_venue_versions,
            shared_state_versions,
            quote_expiry_ms: ctx.quote_expiry_ms,
            frame_deadline_ms: ctx.frame_deadline_ms,
            received_at_ms: ctx.received_at_ms,
            eval_started_at_ms: ctx.eval_started_at_ms,
        };
        let chunk_count_u8 = u8::try_from(chunk_winner.chunk_count).unwrap_or(u8::MAX);
        Ok(Some(SettledWaveResult {
            kind: WaveSettlementWinnerKind::SingleCycle,
            economics,
            optimal_amount_in_raw: chunk_winner.total_amount_in,
            wave_candidate,
            bribe_mode: settled_chunk.decision.bribe_mode,
            sweep_mode: Some(settled_chunk.sweep_mode),
            selected_cycle_indices: vec![primary_candidate.cycle_index],
            packed_cycle_count: 1,
            packed_verification: None,
            final_sweep_verification,
            on_chain_floor_payout_wei,
            packed_safe_raw_swap_gas: None,
            secondary_evaporable_refund: None,
            chunk_count: Some(chunk_count_u8),
            scale_down_bps: None,
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use alloy_primitives::{address, KECCAK256_EMPTY};
    use mev_contracts::VirtualClock;
    use mev_revm::revm_core::{hot_pool_threads, RevmCoreInner};
    use mev_revm::state_db::{decode_compact_bytecode, encode_compact_bytecode, RethAccount};

    const TEST_OWNER: Address = address!("b8578b6de173c8554ff0390db5a7effa567dda3c");
    const TEST_EXECUTOR: Address = address!("c02fc3e648d963f146f60bceb3c5a5488eb333e9");
    const TEST_WETH: Address = address!("c02aaa39b223fe8d0a0e5c4f27ead9083c756cc2");
    const TEST_COINBASE: Address = address!("95222290dd7278aa3ddd389cc1e1d165cc4bafe5");
    const TEST_PARENT_HASH: B256 = B256::repeat_byte(0x42);

    fn mk_test_ctx(base_fee: u128, wallet_wei: U256) -> SettlementExecutionContext {
        SettlementExecutionContext {
            chain_id: 1,
            stream_name: "bombora".to_string(),
            connection_epoch: 1,
            seq: 1,
            target_block: 101,
            parent_block: 100,
            head_hash: TEST_PARENT_HASH,
            graph_generation: 1,
            execution_epoch: 1,
            logical_replacement_uuid: "uuid-1".to_string(),
            cancel_gen: 0,
            revision: 1,
            wave_index: 0,
            executor_address: TEST_EXECUTOR,
            owner_address: TEST_OWNER,
            nonce: 0,
            next_base_fee_wei: base_fee,
            wallet_balance_wei: Some(wallet_wei),
            target_env: WireTargetEnv {
                number: 101,
                timestamp: 1_798_200_120,
                gas_limit: 36_000_000,
                base_fee_per_gas: u64::try_from(base_fee).unwrap_or(u64::MAX),
                fee_recipient: TEST_COINBASE,
                prevrandao: None,
                excess_blob_gas: 0,
            },
            blob_base_fee: None,
            base_r3a_overrides: Vec::new(),
            forbidden_r2_harness_addresses: Vec::new(),
            required_code_bundle_ids: Vec::new(),
            quote_expiry_ms: 1_798_200_600_000,
            frame_deadline_ms: 1_798_200_600_000,
            received_at_ms: 1_798_200_500_000,
            eval_started_at_ms: 1_798_200_500_001,
            cancel_flag: None,
        }
    }

    fn seed_revm_with_executor_code(code: Vec<u8>) -> RevmCoreInner {
        let revm = RevmCoreInner::new_memory_only_inproc(hot_pool_threads())
            .expect("init memory revm");
        let compact = encode_compact_bytecode(&code);
        let bc = decode_compact_bytecode(&compact).expect("decode bytecode");
        let code_hash = bc.hash_slow();
        let owner_acct = RethAccount {
            balance: U256::from(10_000_000_000_000_000_000u128),
            nonce: 1,
            code_hash: KECCAK256_EMPTY,
        }
        .to_account_info();
        let exec_acct = RethAccount {
            balance: U256::ZERO,
            nonce: 1,
            code_hash,
        }
        .to_account_info();
        revm.state_db().seed_verified_block_state(
            100,
            TEST_PARENT_HASH,
            [(TEST_OWNER, Some(owner_acct)), (TEST_EXECUTOR, Some(exec_acct))],
            [],
            [(code_hash, bc)],
            &[],
        );
        revm
    }

    #[test]
    fn p0_11_and_p1_08_default_verifies_final_0x17_rejects_revert_oog_missing_revm_and_overflow() {
        let _hot_test_guard = crate::HOT_POOL_TEST_LOCK.blocking_lock();
        // 1. P0-11 default config MUST have `verify_final_sweep_on_revm == true`!
        let cfg = SettlementConfig::default();
        assert!(
            cfg.verify_final_sweep_on_revm,
            "P0-11: SettlementConfig::default().verify_final_sweep_on_revm MUST be true"
        );

        let clock = VirtualClock::new(1_798_200_500_010);
        let packer = SettlementAndPacker::new(cfg);
        let ctx = mk_test_ctx(10_000_000_000, U256::from(10_000_000_000_000_000_000u128));
        let raw_cd = coinbase_bribe::build_raw_execute_calldata_hex(&[0x04, 0x05]);
        let cand = SettlementCandidateInput {
            cycle_index: 0,
            edge_ids: vec!["e-1".to_string()],
            profit_token: TEST_WETH,
            amount_in_raw: U256::from(100_000_000_000_000_000u128),
            gross_profit_weth: U256::from(50_000_000_000_000_000u128),
            simulated_profit_weth: Some(U256::from(50_000_000_000_000_000u128)),
            raw_swap_gas_used: 90_000,
            pre_refund_inner_gas_used: Some(70_000),
            standalone_tx_gas_measured: true,
            pre_weth_balance: Some(U256::from(1_000_000_000_000_000u64)),
            pre_balance_slot: None,
            execute_calldata_hex: raw_cd.clone(),
            conflict_resources: vec!["pool:1".to_string()],
            prop_amm_legs: Vec::new(),
            flashloan_borrow: None,
            dependencies: WaveDependencyVersions::default(),
        };

        // 2. P0-11 fail-closed when REVM is unavailable (`None`) under default config!
        let no_revm_out = packer
            .settle_and_pack_wave(None, &ctx, std::slice::from_ref(&cand), &clock)
            .expect("no-revm settles cleanly to rejection");
        assert!(no_revm_out.winner.is_none());
        assert!(no_revm_out
            .rejected_reason
            .as_deref()
            .is_some_and(|r| r.contains("revm_unavailable")));

        // 3. P0-11 rejects reverting executor bytecode on final `0x17` sweep verification!
        // Bytecode: PUSH1 0; PUSH1 0; REVERT (`0x60006000fd`)
        let reverting_revm = seed_revm_with_executor_code(vec![0x60, 0x00, 0x60, 0x00, 0xfd]);
        let rev_out = packer
            .settle_and_pack_wave(Some(&reverting_revm), &ctx, std::slice::from_ref(&cand), &clock)
            .expect("reverting final 0x17 must reject cleanly");
        assert!(
            rev_out.winner.is_none(),
            "P0-11: reverting final 0x17 sweep MUST reject candidate!"
        );

        // 4. P0-11 enforces EXACT `gas_limit` (NEVER inflated to 12M): an OOG loop (infinite JUMPDEST/JUMP)
        //    under tight gas_limit MUST fail verification even though config.verification_gas_limit is 12M!
        // Bytecode: JUMPDEST; PUSH1 0; JUMP (`0x5b600056`)
        let oog_revm = seed_revm_with_executor_code(vec![0x5b, 0x60, 0x00, 0x56]);
        let oog_ver = packer
            .verify_final_tx_on_revm(
                &oog_revm,
                &ctx,
                &raw_cd,
                TEST_WETH,
                None,
                50_000,
                15_000_000_000, // exact max_fee_per_gas_wei > base_fee!
                &clock,
            )
            .expect("oog verify returns structured failure");
        assert!(!oog_ver.ok, "OOG under exact gas_limit must fail");

        // 5. P0-11 & P1-08: `max_fee_per_gas_wei` overflowing `u64` MUST fail closed (NO `.unwrap_or(...)`!)
        let overflow_ver = packer
            .verify_final_tx_on_revm(
                &reverting_revm,
                &ctx,
                &raw_cd,
                TEST_WETH,
                None,
                100_000,
                u128::from(u64::MAX) + 1,
                &clock,
            )
            .expect("overflow verify fails closed");
        assert!(!overflow_ver.ok);
        assert_eq!(
            overflow_ver.evm_error.as_deref(),
            Some("final_tx_max_fee_per_gas_overflow_u64")
        );

        // 6. P1-08: `narrow_settlement_decision_economics` MUST reject negative / >u128 / >u64 / >U256
        //    values with `None` instead of substituting `0`!
        let bad_decision = SettledExecutionDecision {
            payment: ExecutionPayment {
                weth_payment: None,
                bribe_mode: BribePaymentMode::GasPriorityFee,
                total_gas_used: BigInt::from(100_000u64),
                base_gas_cost_wei: BigInt::from(1_000u64),
                coinbase_bid_wei: BigInt::from(0u8),
                expected_net_profit_wei: BigInt::from(5_000u64),
                max_priority_fee_per_gas: BigInt::from(u128::MAX) + BigInt::from(1u8),
            },
            weth_payment: None,
            bribe_mode: BribePaymentMode::GasPriorityFee,
            total_gas_used: BigInt::from(100_000u64),
            base_gas_cost_wei: BigInt::from(1_000u64),
            coinbase_bid_wei: BigInt::from(0u8),
            expected_net_profit_wei: BigInt::from(5_000u64),
            max_priority_fee_per_gas: BigInt::from(u128::MAX) + BigInt::from(1u8),
        };
        assert!(
            narrow_settlement_decision_economics(&bad_decision, 10_000_000_000).is_none(),
            "P1-08: BigInt -> u128 overflow MUST return None (fail-closed), NEVER 0!"
        );
        let mut neg_net_decision = bad_decision;
        neg_net_decision.max_priority_fee_per_gas = BigInt::from(1_000u64);
        neg_net_decision.expected_net_profit_wei = BigInt::from(-1i64);
        assert!(
            narrow_settlement_decision_economics(&neg_net_decision, 10_000_000_000).is_none(),
            "P1-08: negative BigInt -> U256 MUST return None (fail-closed), NEVER 0!"
        );
        let mut overflow_gas_decision = neg_net_decision;
        overflow_gas_decision.expected_net_profit_wei = BigInt::from(5_000u64);
        overflow_gas_decision.total_gas_used = BigInt::from(u64::MAX);
        assert!(
            narrow_settlement_decision_economics(&overflow_gas_decision, 10_000_000_000).is_none(),
            "P1-08: gas_limit u64 overflow MUST return None (fail-closed)!"
        );
    }

    fn seed_revm_with_executor_and_token_mint(
        exec_code: Vec<u8>,
        token_addr: Address,
        token_slot: U256,
        minted_amount: U256,
    ) -> RevmCoreInner {
        let revm = RevmCoreInner::new_memory_only_inproc(hot_pool_threads())
            .expect("init memory revm");
        // Token contract: stores `minted_amount` into `token_slot` whenever called, and returns it on staticcall.
        // Bytecode:
        //   PUSH32 minted_amount; PUSH32 token_slot; SSTORE; STOP
        let mut token_code = Vec::with_capacity(68);
        token_code.push(0x7f); // PUSH32 minted_amount
        token_code.extend_from_slice(&minted_amount.to_be_bytes::<32>());
        token_code.push(0x7f); // PUSH32 token_slot
        token_code.extend_from_slice(&token_slot.to_be_bytes::<32>());
        token_code.push(0x55); // SSTORE
        token_code.push(0x00); // STOP

        let exec_bc = decode_compact_bytecode(&encode_compact_bytecode(&exec_code))
            .expect("decode exec bytecode");
        let exec_code_hash = exec_bc.hash_slow();
        let tok_bc = decode_compact_bytecode(&encode_compact_bytecode(&token_code))
            .expect("decode token bytecode");
        let tok_code_hash = tok_bc.hash_slow();
        let owner_acct = RethAccount {
            balance: U256::from(10_000_000_000_000_000_000u128),
            nonce: 1,
            code_hash: KECCAK256_EMPTY,
        }
        .to_account_info();
        let exec_acct = RethAccount {
            balance: U256::ZERO,
            nonce: 1,
            code_hash: exec_code_hash,
        }
        .to_account_info();
        let tok_acct = RethAccount {
            balance: U256::ZERO,
            nonce: 1,
            code_hash: tok_code_hash,
        }
        .to_account_info();
        revm.state_db().seed_verified_block_state(
            100,
            TEST_PARENT_HASH,
            [
                (TEST_OWNER, Some(owner_acct)),
                (TEST_EXECUTOR, Some(exec_acct)),
                (token_addr, Some(tok_acct)),
            ],
            [],
            [(exec_code_hash, exec_bc), (tok_code_hash, tok_bc)],
            &[],
        );
        revm
    }

    fn append_executor_calling_token_code(code: &mut Vec<u8>, token_addr: Address) {
        // CALL(gas, token_addr, 0, 0, 0, 0, 0); if success -> STOP, else REVERT
        code.extend_from_slice(&[0x5f, 0x5f, 0x5f, 0x5f, 0x5f, 0x73]);
        code.extend_from_slice(token_addr.as_slice());
        // GAS; CALL; PUSH1 ok_pc; JUMPI; PUSH0; PUSH0; REVERT; JUMPDEST; STOP
        code.extend_from_slice(&[0x5a, 0xf1]);
        let ok_pc = (code.len() + 6) as u8;
        code.extend_from_slice(&[0x60, ok_pc, 0x57, 0x5f, 0x5f, 0xfd, 0x5b, 0x00]);
    }

    fn build_executor_calling_token_code(token_addr: Address) -> Vec<u8> {
        let mut code = Vec::with_capacity(40);
        append_executor_calling_token_code(&mut code, token_addr);
        code
    }

    #[test]
    fn p0_11_gas_limit_headroom_escalation_verifies_exact_signed_gas_limit_and_enforces_wallet_floor(
    ) {
        let _hot_test_guard = crate::HOT_POOL_TEST_LOCK.blocking_lock();
        // Real EVM bytecode requiring `gasleft() >= 250_000` (`0x03d090`), reverting otherwise,
        // and when satisfied calling `TEST_WETH` to realize real measured profit on-chain
        // (reproduces mainnet pool/hook `"IG"` gasleft() checks when 1.3x gas_limit is too tight):
        //   00: 5a          GAS
        //   01: 62 03d090   PUSH3 250000
        //   05: 10          LT        (stack: 250000 < gasleft() ? 1 : 0)
        //   06: 60 0c       PUSH1 0x0c (ok_dest)
        //   08: 57          JUMPI
        //   09: 5f 5f fd    PUSH0 PUSH0 REVERT
        //   0c: 5b          JUMPDEST
        //   0d: CALL(gas, TEST_WETH, 0, 0, 0, 0, 0) -> ok -> STOP
        let mut gasleft_guard_bc = vec![
            0x5a, 0x62, 0x03, 0xd0, 0x90, 0x10, 0x60, 0x0c, 0x57, 0x5f, 0x5f, 0xfd, 0x5b,
        ];
        append_executor_calling_token_code(&mut gasleft_guard_bc, TEST_WETH);
        let revm = seed_revm_with_executor_and_token_mint(
            gasleft_guard_bc,
            TEST_WETH,
            U256::from(1u64),
            U256::from(50_000_000_000_000_000u128),
        );
        let clock = VirtualClock::new(1_798_200_500_010);
        let packer = SettlementAndPacker::new(SettlementConfig::default());
        let raw_cd = coinbase_bribe::build_raw_execute_calldata_hex(&[0x04, 0x05]);
        // raw_swap_gas_used = 120_000 -> total = 145_000 -> 1.3x = 188_500 (< 250_000 -> reverts!)
        // 2.2x = 414_700 (> 250_000 -> succeeds and is signed directly into WaveCandidate.gas_limit!).
        let cand = SettlementCandidateInput {
            cycle_index: 0,
            edge_ids: vec!["e-ig".to_string()],
            profit_token: TEST_WETH,
            amount_in_raw: U256::from(100_000_000_000_000_000u128),
            gross_profit_weth: U256::from(50_000_000_000_000_000u128),
            simulated_profit_weth: Some(U256::from(50_000_000_000_000_000u128)),
            raw_swap_gas_used: 120_000,
            pre_refund_inner_gas_used: Some(120_000),
            standalone_tx_gas_measured: true,
            pre_weth_balance: Some(U256::ZERO),
            pre_balance_slot: Some(U256::from(1u64)),
            execute_calldata_hex: raw_cd,
            conflict_resources: vec!["pool:ig".to_string()],
            prop_amm_legs: Vec::new(),
            flashloan_borrow: None,
            dependencies: WaveDependencyVersions::default(),
        };

        // 1. Funded wallet in CoinbaseTransfer (0x17, priority_fee = 0) escalates gas_limit cleanly
        //    and emits the EXACT REVM-verified `gas_limit` on `WaveCandidate`!
        let ctx_funded = mk_test_ctx(10_000_000_000, U256::from(10_000_000_000_000_000_000u128));
        let ok_out = packer
            .settle_and_pack_wave(Some(&revm), &ctx_funded, std::slice::from_ref(&cand), &clock)
            .expect("settle_and_pack_wave succeeds");
        let winner = ok_out
            .winner
            .expect("P0-11 headroom escalation must recover gasleft()-guarded tx");
        assert!(
            winner.wave_candidate.gas_limit > 250_000,
            "WaveCandidate must carry the exact escalated gas_limit verified on REVM, got {}",
            winner.wave_candidate.gas_limit
        );
        assert_eq!(winner.wave_candidate.max_priority_fee_per_gas_wei, 0);
        assert!(winner.final_sweep_verification.is_some());

        // 2. Wallet that can cover 1.3x (188_500 * 10 gwei + 5e14 reserve = 2.385e15) but CANNOT
        //    cover escalated 2.2x (414_700 * 10 gwei + 5e14 = 4.647e15) MUST fail closed!
        let ctx_tight_wallet = mk_test_ctx(10_000_000_000, U256::from(2_500_000_000_000_000u128));
        let tight_out = packer
            .settle_and_pack_wave(
                Some(&revm),
                &ctx_tight_wallet,
                std::slice::from_ref(&cand),
                &clock,
            )
            .expect("tight wallet rejects cleanly");
        assert!(
            tight_out.winner.is_none(),
            "P0-11: MUST fail closed when wallet cannot cover escalated gas_limit + reserve!"
        );
    }

    #[test]
    fn p0_11_rejects_actual_final_gross_below_gas_cost_for_both_weth_and_non_weth_and_missing_mark()
    {
        let _hot_test_guard = crate::HOT_POOL_TEST_LOCK.blocking_lock();
        // Deterministic Astra Round 2 P0-11 counterexample scaled into valid EVM gas units:
        // - Pre-sweep expected gross = 100 units (1_000_000_000 wei, i.e., 100 * 10_000_000 wei)
        // - Final REVM actual measured gross = 10 units (100_000_000 wei, i.e., 10 * 10_000_000 wei)
        // - Final REVM actual gas cost >= 20 units (>= 200_000_000 wei; ~46k gas * 5_000 wei/gas = ~230_000_000 wei)
        // -> Using pre-sweep expected gross would falsely compute net > 0,
        //    whereas TRUE measured net = actual(10) - gas(>=20) < 0 -> MUST BE REJECTED!
        let clock = VirtualClock::new(1_798_200_500_010);
        let raw_cd = coinbase_bribe::build_raw_execute_calldata_hex(&[0x04, 0x05]);
        let unit = 10_000_000u128; // 1 unit = 1e7 wei
        let expected_100 = U256::from(100u128 * unit);
        let actual_10 = U256::from(10u128 * unit);
        let base_fee = 5_000u128; // ~46k gas * 5_000 = ~230_000_000 wei (> 20 units = 200_000_000 wei)
        let wallet = U256::from(10_000_000_000_000_000_000u128);
        let ctx = mk_test_ctx(base_fee, wallet);

        // 1. WETH swept mode (`V5Dynamic0x17`): expected=100, actual REVM=10, gas>=20 -> REJECTED!
        let weth_revm_10 = seed_revm_with_executor_and_token_mint(
            build_executor_calling_token_code(TEST_WETH),
            TEST_WETH,
            U256::from(1u64),
            actual_10,
        );
        let packer_weth_0x17 = SettlementAndPacker::new(SettlementConfig {
            min_net_profit_wei: U256::from(1u64),
            verify_final_sweep_on_revm: true,
            ..SettlementConfig::default()
        });
        let weth_cand = SettlementCandidateInput {
            cycle_index: 0,
            edge_ids: vec!["e-weth-shortfall".to_string()],
            profit_token: TEST_WETH,
            amount_in_raw: U256::from(1_000_000_000u64),
            gross_profit_weth: expected_100,
            simulated_profit_weth: Some(expected_100),
            raw_swap_gas_used: 60_000,
            pre_refund_inner_gas_used: Some(60_000),
            standalone_tx_gas_measured: true,
            pre_weth_balance: Some(U256::ZERO),
            pre_balance_slot: Some(U256::from(1u64)),
            execute_calldata_hex: raw_cd.clone(),
            conflict_resources: vec!["pool:weth".to_string()],
            prop_amm_legs: Vec::new(),
            flashloan_borrow: None,
            dependencies: WaveDependencyVersions::default(),
        };
        let weth_ver_check = packer_weth_0x17
            .verify_final_tx_on_revm(
                &weth_revm_10,
                &ctx,
                &raw_cd,
                TEST_WETH,
                Some(U256::from(1u64)),
                100_000,
                base_fee,
                &clock,
            )
            .expect("verify weth raw");
        assert!(weth_ver_check.ok);
        assert_eq!(weth_ver_check.gross_profit_wei, actual_10);

        let out_weth_0x17 = packer_weth_0x17
            .settle_and_pack_wave(Some(&weth_revm_10), &ctx, std::slice::from_ref(&weth_cand), &clock)
            .expect("0x17 shortfall rejects cleanly");
        assert!(
            out_weth_0x17.winner.is_none(),
            "P0-11 (WETH 0x17): actual gross 10 < gas >=20 MUST BE REJECTED despite expected=100!"
        );
        assert_eq!(
            out_weth_0x17.rejected_reason.as_deref(),
            Some("final_tx_measured_net_profit_negative_after_gas"),
            "unexpected reason: {:?}",
            out_weth_0x17.rejected_reason
        );

        // 2. WETH unswept mode (`PriorityFee0x08` / `None`): expected=100, actual REVM=10, gas>=20 -> REJECTED!
        let packer_weth_pf = SettlementAndPacker::new(SettlementConfig {
            min_net_profit_wei: U256::from(1u64),
            native_sweep_supported: false,
            fast_v3_sweep_supported: false,
            dynamic_share_sweep_supported: false,
            prefer_dynamic_share_sweep: false,
            allow_priority_fee_auto_select: true,
            verify_final_sweep_on_revm: true,
            ..SettlementConfig::default()
        });
        let out_weth_pf = packer_weth_pf
            .settle_and_pack_wave(Some(&weth_revm_10), &ctx, std::slice::from_ref(&weth_cand), &clock)
            .expect("priority-fee WETH shortfall rejects cleanly");
        assert!(
            out_weth_pf.winner.is_none(),
            "P0-11 (WETH unswept): actual gross 10 < gas >=20 MUST BE REJECTED despite expected=100!"
        );
        assert_eq!(
            out_weth_pf.rejected_reason.as_deref(),
            Some("final_tx_measured_net_profit_negative_after_gas")
        );

        // 3. Non-WETH with exact 1:1 mark: expected=100, actual REVM=10 (non-zero!), gas>=20 -> REJECTED!
        let non_weth_tok = address!("a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48");
        let non_weth_revm_10 = seed_revm_with_executor_and_token_mint(
            build_executor_calling_token_code(non_weth_tok),
            non_weth_tok,
            U256::from(2u64),
            actual_10,
        );
        let mut marks = BTreeMap::new();
        marks.insert(non_weth_tok, TokenMarkRate::one());
        let packer_non_weth_marked = SettlementAndPacker::new(SettlementConfig {
            min_net_profit_wei: U256::from(1u64),
            verify_final_sweep_on_revm: true,
            ..SettlementConfig::default()
        })
        .with_token_marks(marks.clone());
        let non_weth_cand = SettlementCandidateInput {
            cycle_index: 0,
            edge_ids: vec!["e-non-weth-shortfall".to_string()],
            profit_token: non_weth_tok,
            amount_in_raw: U256::from(1_000_000_000u64),
            gross_profit_weth: expected_100,
            simulated_profit_weth: Some(expected_100),
            raw_swap_gas_used: 60_000,
            pre_refund_inner_gas_used: Some(60_000),
            standalone_tx_gas_measured: true,
            pre_weth_balance: None,
            pre_balance_slot: Some(U256::from(2u64)),
            execute_calldata_hex: raw_cd.clone(),
            conflict_resources: vec!["pool:nonweth".to_string()],
            prop_amm_legs: Vec::new(),
            flashloan_borrow: None,
            dependencies: WaveDependencyVersions::default(),
        };
        let non_weth_ver_check = packer_non_weth_marked
            .verify_final_tx_on_revm(
                &non_weth_revm_10,
                &ctx,
                &raw_cd,
                non_weth_tok,
                Some(U256::from(2u64)),
                100_000,
                base_fee,
                &clock,
            )
            .expect("verify non-weth raw");
        assert!(non_weth_ver_check.ok);
        assert_eq!(
            non_weth_ver_check.gross_profit_wei, actual_10,
            "REVM MUST measure exact non-zero actual_10 raw delta (proving rejection is from net<0, not zero-delta!)"
        );
        let out_non_weth_shortfall = packer_non_weth_marked
            .settle_and_pack_wave(
                Some(&non_weth_revm_10),
                &ctx,
                std::slice::from_ref(&non_weth_cand),
                &clock,
            )
            .expect("non-WETH shortfall rejects cleanly");
        assert!(
            out_non_weth_shortfall.winner.is_none(),
            "P0-11 (non-WETH): actual gross 10 < gas >=20 MUST BE REJECTED despite expected=100!"
        );
        assert_eq!(
            out_non_weth_shortfall.rejected_reason.as_deref(),
            Some("final_tx_measured_net_profit_negative_after_gas")
        );

        // 4. Non-WETH with MISSING mark: even when actual delta is HUGE (1000 units), MUST FAIL CLOSED!
        let non_weth_revm_big = seed_revm_with_executor_and_token_mint(
            build_executor_calling_token_code(non_weth_tok),
            non_weth_tok,
            U256::from(2u64),
            U256::from(1_000u128 * unit),
        );
        let packer_non_weth_no_mark = SettlementAndPacker::new(SettlementConfig {
            min_net_profit_wei: U256::from(1u64),
            verify_final_sweep_on_revm: true,
            ..SettlementConfig::default()
        });
        let out_no_mark = packer_non_weth_no_mark
            .settle_and_pack_wave(
                Some(&non_weth_revm_big),
                &ctx,
                std::slice::from_ref(&non_weth_cand),
                &clock,
            )
            .expect("missing mark fails closed cleanly");
        assert!(
            out_no_mark.winner.is_none(),
            "P0-11 (non-WETH): missing token mark MUST fail closed!"
        );
        assert!(
            out_no_mark
                .rejected_reason
                .as_deref()
                .is_some_and(|r| r.starts_with("final_tx_non_weth_missing_token_mark:")),
            "unexpected missing-mark reason: {:?}",
            out_no_mark.rejected_reason
        );

        // 5. Non-WETH with valid block-scoped mark AND sufficient actual delta -> ACCEPTED!
        packer_non_weth_no_mark.set_block_token_marks(ctx.head_hash, ctx.graph_generation, marks);
        let out_non_weth_ok = packer_non_weth_no_mark
            .settle_and_pack_wave(
                Some(&non_weth_revm_big),
                &ctx,
                std::slice::from_ref(&non_weth_cand),
                &clock,
            )
            .expect("non-WETH with valid mark & real surplus succeeds");
        assert!(
            out_non_weth_ok.winner.is_some(),
            "P0-11 (non-WETH): valid mark + positive measured net MUST succeed, got {:?}",
            out_non_weth_ok.rejected_reason
        );

        // 6. P1-01: pre-set cancel_flag aborts final REVM verification cleanly (`cancelled = true`, `winner = None`)!
        let cancel_flag = Arc::new(AtomicBool::new(true));
        let mut ctx_cancelled = ctx;
        ctx_cancelled.cancel_flag = Some(Arc::clone(&cancel_flag));
        let ver_cancel = packer_non_weth_no_mark.verify_final_tx_on_revm(
            &non_weth_revm_big,
            &ctx_cancelled,
            &raw_cd,
            non_weth_tok,
            Some(U256::from(2u64)),
            100_000,
            base_fee,
            &clock,
        );
        assert_eq!(
            ver_cancel.err().as_deref(),
            Some("cancelled_or_deadline_expired"),
            "P1-01: cancel_flag MUST abort final REVM verification cleanly"
        );
        let settle_cancel = packer_non_weth_no_mark
            .settle_and_pack_wave(
                Some(&non_weth_revm_big),
                &ctx_cancelled,
                std::slice::from_ref(&non_weth_cand),
                &clock,
            )
            .expect("P1-01: cancelled settle_and_pack_wave returns Ok(cancelled=true), never Err");
        assert!(settle_cancel.cancelled && settle_cancel.winner.is_none());
    }

    #[test]
    fn u3_item5_fused_final_tx_verify_zero_wei_parity_vs_legacy_two_call() {
        let _hot_test_guard = crate::HOT_POOL_TEST_LOCK.blocking_lock();
        use mev_revm::revm_types::{WireVictimCallInput, WireVictimTxSimReq};

        // Explicit legacy two-call reference implementation (Call #1 `run_r3a_sizing_inproc_with_cancel`
        // + 2x `read_owner_eth_balance_inproc` + Call #2 `simulate_victim_tx_inproc`) used strictly
        // as an oracle to prove 0-wei / 0-gas mathematical identity of fused Item #5.
        #[allow(clippy::too_many_arguments, clippy::type_complexity)]
        fn legacy_two_call_verify_and_net(
            packer: &SettlementAndPacker,
            revm: &RevmCoreInner,
            ctx: &SettlementExecutionContext,
            final_calldata_hex: &str,
            profit_token: Address,
            pre_balance_slot: Option<U256>,
            sweep_mode: Option<WethSweepEncodingMode>,
            exact_gas_limit: u64,
            exact_max_fee_per_gas_wei: u128,
            clock: &dyn RuntimeClock,
        ) -> Result<(PackedBundleVerificationResult, U256), String> {
            let calldata = decode_hex_calldata(final_calldata_hex)?;
            let tx_gas_price_u64 = u64::try_from(exact_max_fee_per_gas_wei)
                .map_err(|_| "final_tx_max_fee_per_gas_overflow_u64".to_string())?;
            let req = WireMdbxR3aReq {
                chain_id: ctx.chain_id,
                parent_hash: ctx.head_hash,
                target_env: ctx.target_env.clone(),
                blob_base_fee: ctx.blob_base_fee,
                required_code_bundle_ids: ctx.required_code_bundle_ids.clone(),
                state_overrides: ctx.base_r3a_overrides.clone(),
                cycles: vec![WireMdbxR3aCycleInput {
                    id: Some("legacy_verify".to_string()),
                    profit_token,
                    executor: ctx.executor_address,
                    owner: ctx.owner_address,
                    pre_balance_slot,
                    gas_limit: exact_gas_limit,
                    gas_price: Some(tx_gas_price_u64),
                    value: U256::ZERO,
                    max_amount_in: None,
                    state_overrides: Vec::new(),
                    conflict_resources: Vec::new(),
                    run_full_coarse_grid: None,
                    body: WireMdbxR3aCycleBody::ExplicitCalls(vec![WireR3aExplicitCall {
                        amount: Some(WireR3aAmount::Text("final_tx".to_string())),
                        data: calldata.clone(),
                        value: Some(U256::ZERO),
                        gas_limit: Some(exact_gas_limit),
                        gas_price: Some(tx_gas_price_u64),
                    }]),
                }],
                max_threads: Some(1),
                deadline_ms_from_now: None,
                two_stage: None,
            };
            let resp = revm.run_r3a_sizing_inproc_with_cancel(&req, ctx.cancel_flag.as_deref())?;
            if !resp.ok {
                return Err(resp.fallback_reason.unwrap_or_else(|| "not_ok".to_string()));
            }
            let trial = &resp.cycles[0].trials[0];
            let exec = trial
                .exec
                .as_ref()
                .ok_or_else(|| trial.evm_error.clone().unwrap_or_else(|| "no_exec".to_string()))?;
            let gas_ok = exec.gas_used > 0 && exec.gas_used <= exact_gas_limit;
            let ok = trial.ok && exec.status_ok && !exec.gross_profit_negative && gas_ok;
            let v = PackedBundleVerificationResult {
                ok,
                stale_tip: false,
                gross_profit_wei: if exec.gross_profit_negative {
                    U256::ZERO
                } else {
                    exec.gross_profit_abs
                },
                pre_balance: exec.pre_balance,
                post_balance: exec.post_balance,
                gas_used: exec.gas_used,
                pre_refund_inner_gas_used: exec.pre_refund_inner_gas_used,
                evm_error: if ok {
                    None
                } else {
                    exec.error.clone().or_else(|| trial.evm_error.clone())
                },
            };
            if !v.ok {
                return Err(v.evm_error.unwrap_or_else(|| "reverted".to_string()));
            }
            let resolve_pre = |addr: Address| -> Result<U256, String> {
                if let Some(bal) = ctx
                    .base_r3a_overrides
                    .iter()
                    .rev()
                    .find(|ov| ov.address == addr && ov.balance.is_some())
                    .and_then(|ov| ov.balance)
                {
                    return Ok(bal);
                }
                Ok(revm
                    .read_owner_eth_balance_inproc(ctx.head_hash, addr)?
                    .unwrap_or(U256::ZERO))
            };
            let is_weth = format!("{profit_token:#x}")
                .eq_ignore_ascii_case(coinbase_bribe::WETH_ADDRESS_LOWER);
            let measured_net = match sweep_mode {
                Some(
                    WethSweepEncodingMode::V5Dynamic0x17
                    | WethSweepEncodingMode::V3Fast0x12
                    | WethSweepEncodingMode::V2Native0x10
                    | WethSweepEncodingMode::LegacyTipper,
                ) => {
                    let pre_owner = resolve_pre(ctx.owner_address)?;
                    let pre_exec = resolve_pre(ctx.executor_address)?;
                    let sim = revm.simulate_victim_tx_inproc(&WireVictimTxSimReq {
                        chain_id: ctx.chain_id,
                        parent_hash: ctx.head_hash,
                        target_env: ctx.target_env.clone(),
                        blob_base_fee: ctx.blob_base_fee,
                        raw_tx: Bytes::new(),
                        call_input: Some(WireVictimCallInput {
                            from: ctx.owner_address,
                            to: Some(ctx.executor_address),
                            data: calldata,
                            value: U256::ZERO,
                            gas_limit: exact_gas_limit,
                            gas_price: Some(exact_max_fee_per_gas_wei),
                            nonce: None,
                        }),
                        base_overrides: ctx.base_r3a_overrides.clone(),
                        enforce_hot_pool_tier: None,
                    })?;
                    if !sim.ok || !sim.status || sim.reverted {
                        return Err(sim.revert_reason.unwrap_or_else(|| "sim_reverted".to_string()));
                    }
                    let post_owner = sim
                        .state_diff
                        .accounts
                        .get(&ctx.owner_address)
                        .and_then(|a| a.balance)
                        .unwrap_or(pre_owner);
                    let post_exec = sim
                        .state_diff
                        .accounts
                        .get(&ctx.executor_address)
                        .and_then(|a| a.balance)
                        .unwrap_or(pre_exec);
                    let net_bi = (u256_to_bigint(post_owner) - u256_to_bigint(pre_owner))
                        + (u256_to_bigint(post_exec) - u256_to_bigint(pre_exec))
                        + u256_to_bigint(v.gross_profit_wei);
                    bigint_to_u256_checked(&net_bi)
                        .ok_or_else(|| "final_tx_measured_net_profit_negative_after_gas".to_string())?
                }
                Some(WethSweepEncodingMode::PriorityFee0x08) | None => {
                    let gas_cost = U256::from(v.gas_used) * U256::from(exact_max_fee_per_gas_wei);
                    let gross_weth = if is_weth {
                        v.gross_profit_wei
                    } else {
                        let mark = packer
                            .resolve_token_mark(ctx, profit_token)
                            .ok_or_else(|| "missing_mark".to_string())?;
                        value_token_amount_in_weth_exact(v.gross_profit_wei, &mark)
                            .ok_or_else(|| "mark_overflow".to_string())?
                    };
                    gross_weth.checked_sub(gas_cost).ok_or_else(|| {
                        "final_tx_measured_net_profit_negative_after_gas".to_string()
                    })?
                }
            };
            if measured_net < packer.config.min_net_profit_wei {
                return Err(format!(
                    "final_tx_measured_net_below_min:{measured_net}<{}",
                    packer.config.min_net_profit_wei
                ));
            }
            let _ = clock;
            Ok((v, measured_net))
        }

        // Helper: build bytecode that pays `coinbase_bribe` to COINBASE, pays `owner_payout` to
        // CALLER, and calls `token_addr` (minting residual token profit).
        fn build_sweeping_executor_code(
            coinbase_bribe: U256,
            owner_payout: U256,
            token_addr: Address,
            min_gasleft: Option<u32>,
        ) -> Vec<u8> {
            let mut code = Vec::new();
            if let Some(min_g) = min_gasleft {
                // GAS; PUSH4 min_g; LT; PUSH2 ok_pc; JUMPI; PUSH0; PUSH0; REVERT; JUMPDEST
                code.push(0x5a); // GAS
                code.push(0x63); // PUSH4
                code.extend_from_slice(&min_g.to_be_bytes());
                code.push(0x10); // LT (min_g < gasleft)
                let ok_pc = (code.len() + 7) as u16;
                code.push(0x61); // PUSH2
                code.extend_from_slice(&ok_pc.to_be_bytes());
                code.push(0x57); // JUMPI
                code.extend_from_slice(&[0x5f, 0x5f, 0xfd, 0x5b]); // PUSH0 PUSH0 REVERT JUMPDEST
            }
            // Send `coinbase_bribe` to COINBASE: CALL(gas, COINBASE, bribe, 0, 0, 0, 0); POP
            if !coinbase_bribe.is_zero() {
                code.extend_from_slice(&[0x5f, 0x5f, 0x5f, 0x5f]); // retLen, retOff, argsLen, argsOff
                code.push(0x7f); // PUSH32 value
                code.extend_from_slice(&coinbase_bribe.to_be_bytes::<32>());
                code.push(0x41); // COINBASE
                code.extend_from_slice(&[0x5a, 0xf1, 0x50]); // GAS, CALL, POP
            }
            // Send `owner_payout` to CALLER: CALL(gas, CALLER, owner_payout, 0, 0, 0, 0); POP
            if !owner_payout.is_zero() {
                code.extend_from_slice(&[0x5f, 0x5f, 0x5f, 0x5f]);
                code.push(0x7f);
                code.extend_from_slice(&owner_payout.to_be_bytes::<32>());
                code.push(0x33); // CALLER
                code.extend_from_slice(&[0x5a, 0xf1, 0x50]);
            }
            // Call `token_addr` to mint residual token profit and STOP
            append_executor_calling_token_code(&mut code, token_addr);
            code
        }

        // Helper: build ERC20-like token contract whose `balanceOf(address)` (`0x70a08231`) returns
        // SLOAD(slot_idx), and any other call stores `post_val` into `slot_idx`.
        fn build_balanceof_token_code(slot_idx: u8, post_val: U256) -> Vec<u8> {
            // 00: PUSH0; CALLDATALOAD; PUSH1 224; SHR; PUSH4 0x70a08231; EQ; PUSH1 bal_pc; JUMPI
            //     PUSH32 post_val; PUSH1 slot_idx; SSTORE; STOP
            // bal_pc: JUMPDEST; PUSH1 slot_idx; SLOAD; PUSH0; MSTORE; PUSH1 32; PUSH0; RETURN
            let mut code = vec![0x5f, 0x35, 0x60, 0xe0, 0x1c, 0x63, 0x70, 0xa0, 0x82, 0x31, 0x14];
            let bal_pc = (code.len() + 3 + 33 + 2 + 2) as u8;
            code.extend_from_slice(&[0x60, bal_pc, 0x57]);
            code.push(0x7f);
            code.extend_from_slice(&post_val.to_be_bytes::<32>());
            code.extend_from_slice(&[0x60, slot_idx, 0x55, 0x00]);
            assert_eq!(code.len(), bal_pc as usize);
            code.extend_from_slice(&[0x5b, 0x60, slot_idx, 0x54, 0x5f, 0x52, 0x60, 0x20, 0x5f, 0xf3]);
            code
        }

        fn seed_custom_revm(
            owner_eth: U256,
            exec_eth: U256,
            exec_code: Vec<u8>,
            token_addr: Address,
            token_code: Vec<u8>,
            extra_storage: Vec<((Address, U256), U256)>,
        ) -> RevmCoreInner {
            let revm = RevmCoreInner::new_memory_only_inproc(hot_pool_threads())
                .expect("init memory revm");
            let exec_bc = decode_compact_bytecode(&encode_compact_bytecode(&exec_code)).unwrap();
            let exec_ch = exec_bc.hash_slow();
            let tok_bc = decode_compact_bytecode(&encode_compact_bytecode(&token_code)).unwrap();
            let tok_ch = tok_bc.hash_slow();
            let owner_acct = RethAccount {
                balance: owner_eth,
                nonce: 1,
                code_hash: KECCAK256_EMPTY,
            }
            .to_account_info();
            let exec_acct = RethAccount {
                balance: exec_eth,
                nonce: 1,
                code_hash: exec_ch,
            }
            .to_account_info();
            let tok_acct = RethAccount {
                balance: U256::ZERO,
                nonce: 1,
                code_hash: tok_ch,
            }
            .to_account_info();
            revm.state_db().seed_verified_block_state(
                100,
                TEST_PARENT_HASH,
                [
                    (TEST_OWNER, Some(owner_acct)),
                    (TEST_EXECUTOR, Some(exec_acct)),
                    (token_addr, Some(tok_acct)),
                ],
                extra_storage,
                [(exec_ch, exec_bc), (tok_ch, tok_bc)],
                &[],
            );
            revm
        }

        let clock = VirtualClock::new(1_798_200_500_010);
        let raw_cd = coinbase_bribe::build_raw_execute_calldata_hex(&[0x17, 0x01, 0x02]);
        let one_eth = U256::from(1_000_000_000_000_000_000u128);
        let base_fee = 10_000_000_000u128; // 10 gwei

        // Case 1: WETH `V5Dynamic0x17` sweep paying coinbase bribe + owner ETH payout + residual WETH,
        //         WITH an `L0Overlay` balance override on `executor`!
        {
            let bribe = U256::from(30_000_000_000_000_000u128); // 0.03 ETH to coinbase
            let owner_payout = U256::from(15_000_000_000_000_000u128); // 0.015 ETH to owner
            let residual_weth = U256::from(60_000_000_000_000_000u128); // 0.06 WETH minted
            let exec_code = build_sweeping_executor_code(bribe, owner_payout, TEST_WETH, None);
            let tok_code = build_balanceof_token_code(1, residual_weth);
            // Base executor ETH = 0.05 ETH, overridden via L0 to 0.10 ETH (must honor L0 override!).
            let revm = seed_custom_revm(
                one_eth * U256::from(5u64),
                U256::from(50_000_000_000_000_000u128),
                exec_code,
                TEST_WETH,
                tok_code,
                vec![],
            );
            let mut ctx = mk_test_ctx(base_fee, one_eth * U256::from(5u64));
            ctx.base_r3a_overrides.push(WireMdbxAccountOverride {
                address: TEST_EXECUTOR,
                balance: Some(U256::from(100_000_000_000_000_000u128)),
                nonce: None,
                inline_code: None,
                code_bundle_id: None,
                state_clear: false,
                state_diff: Vec::new(),
            });
            let packer = SettlementAndPacker::new(SettlementConfig {
                min_net_profit_wei: U256::from(1u64),
                verify_final_sweep_on_revm: true,
                ..SettlementConfig::default()
            });
            let fused = packer
                .verify_final_tx_and_net_profit(
                    Some(&revm),
                    &ctx,
                    &raw_cd,
                    TEST_WETH,
                    Some(U256::from(1u64)),
                    Some(WethSweepEncodingMode::V5Dynamic0x17),
                    250_000,
                    base_fee,
                    &clock,
                )
                .unwrap()
                .expect("case 1 fused must accept");
            let legacy = legacy_two_call_verify_and_net(
                &packer,
                &revm,
                &ctx,
                &raw_cd,
                TEST_WETH,
                Some(U256::from(1u64)),
                Some(WethSweepEncodingMode::V5Dynamic0x17),
                250_000,
                base_fee,
                &clock,
            )
            .expect("case 1 legacy must accept");
            assert_eq!(fused.0.as_ref().unwrap(), &legacy.0, "case 1 verification mismatch");
            assert_eq!(fused.1.unwrap(), legacy.1, "case 1 measured_net must be 0-wei identical");
            // Sanity check exact conservation: net = residual_weth - bribe - gas_used * base_fee
            // (owner_payout transfers from exec to owner -> cancels out in combined balance sheet!)
            let expected_exact = residual_weth - bribe - U256::from(legacy.0.gas_used) * U256::from(base_fee);
            assert_eq!(fused.1.unwrap(), expected_exact);
        }

        // Case 2: Non-WETH / `pre_balance_slot = None` (`balanceOf` fallback triggering `db.commit(res_and_state.state)`!)
        //         Verify BOTH swept mode (capturing post ETH BEFORE `db.commit`) AND PriorityFee0x08 mode!
        {
            let non_weth_tok = address!("a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48");
            let pre_tok = U256::from(1_000_000_000_000_000u128);
            let post_tok = U256::from(80_000_000_000_000_000u128);
            let bribe = U256::from(10_000_000_000_000_000u128);
            let exec_code = build_sweeping_executor_code(bribe, U256::ZERO, non_weth_tok, None);
            let tok_code = build_balanceof_token_code(7, post_tok);
            let revm = seed_custom_revm(
                one_eth * U256::from(5u64),
                U256::from(50_000_000_000_000_000u128),
                exec_code,
                non_weth_tok,
                tok_code,
                vec![((non_weth_tok, U256::from(7u64)), pre_tok)],
            );
            let ctx = mk_test_ctx(base_fee, one_eth * U256::from(5u64));
            let mut marks = BTreeMap::new();
            marks.insert(non_weth_tok, TokenMarkRate::one());
            let packer = SettlementAndPacker::new(SettlementConfig {
                min_net_profit_wei: U256::from(1u64),
                verify_final_sweep_on_revm: true,
                ..SettlementConfig::default()
            })
            .with_token_marks(marks);

            for mode in [
                Some(WethSweepEncodingMode::V5Dynamic0x17),
                Some(WethSweepEncodingMode::PriorityFee0x08),
            ] {
                let fused = packer
                    .verify_final_tx_and_net_profit(
                        Some(&revm),
                        &ctx,
                        &raw_cd,
                        non_weth_tok,
                        None, // forces `db.commit(res_and_state.state)` + `balanceOf` staticcall!
                        mode,
                        300_000,
                        base_fee,
                        &clock,
                    )
                    .unwrap()
                    .expect("case 2 fused must accept");
                let legacy = legacy_two_call_verify_and_net(
                    &packer,
                    &revm,
                    &ctx,
                    &raw_cd,
                    non_weth_tok,
                    None,
                    mode,
                    300_000,
                    base_fee,
                    &clock,
                )
                .expect("case 2 legacy must accept");
                assert_eq!(fused.0.as_ref().unwrap(), &legacy.0, "case 2 ({mode:?}) verification mismatch");
                assert_eq!(fused.1.unwrap(), legacy.1, "case 2 ({mode:?}) measured_net 0-wei mismatch");
                assert_eq!(fused.0.as_ref().unwrap().gross_profit_wei, post_tok - pre_tok);
            }
        }

        // Case 3: Gas-headroom escalation (`gasleft() >= 250_000`) -> exact 0-wei & exact gas_limit parity!
        {
            let bribe = U256::from(5_000_000_000_000_000u128);
            let minted = U256::from(50_000_000_000_000_000u128);
            let exec_code = build_sweeping_executor_code(bribe, U256::ZERO, TEST_WETH, Some(250_000));
            let tok_code = build_balanceof_token_code(1, minted);
            let revm = seed_custom_revm(
                one_eth * U256::from(5u64),
                U256::from(20_000_000_000_000_000u128),
                exec_code,
                TEST_WETH,
                tok_code,
                vec![],
            );
            let ctx = mk_test_ctx(base_fee, one_eth * U256::from(5u64));
            let wallet_bi = u256_to_bigint(one_eth * U256::from(5u64));
            let packer = SettlementAndPacker::new(SettlementConfig {
                min_net_profit_wei: U256::from(1u64),
                verify_final_sweep_on_revm: true,
                ..SettlementConfig::default()
            });
            let (fused_v_opt, fused_net_opt, escalated_gl) = packer
                .verify_final_tx_with_gas_limit_headroom(
                    Some(&revm),
                    &ctx,
                    &raw_cd,
                    TEST_WETH,
                    Some(U256::from(1u64)),
                    Some(WethSweepEncodingMode::V5Dynamic0x17),
                    188_500, // reverts on gasleft() < 250_000 -> escalates!
                    base_fee,
                    0,
                    Some(&wallet_bi),
                    &clock,
                )
                .unwrap()
                .expect("case 3 headroom escalation must succeed");
            assert!(escalated_gl > 250_000);
            let legacy = legacy_two_call_verify_and_net(
                &packer,
                &revm,
                &ctx,
                &raw_cd,
                TEST_WETH,
                Some(U256::from(1u64)),
                Some(WethSweepEncodingMode::V5Dynamic0x17),
                escalated_gl,
                base_fee,
                &clock,
            )
            .expect("case 3 legacy at escalated_gl must succeed");
            assert_eq!(fused_v_opt.unwrap(), legacy.0);
            assert_eq!(fused_net_opt.unwrap(), legacy.1);
        }

        // Case 4: Self-destructing executor (`SELFDESTRUCT` to dead address vs `SELFDESTRUCT` to `CALLER`):
        //         Tests exact `is_selfdestructed() -> U256::ZERO` accounting!
        {
            // 4a: Executor sends its 0.05 ETH balance to 0xdead via SELFDESTRUCT -> net is negative -> REJECT!
            //     Bytecode: PUSH20 0xdead; SELFDESTRUCT (`0x73 <20B> 0xff`)
            let dead = Address::repeat_byte(0xde);
            let mut sd_dead_code = vec![0x73];
            sd_dead_code.extend_from_slice(dead.as_slice());
            sd_dead_code.push(0xff);
            let tok_code = build_balanceof_token_code(1, U256::ZERO);
            let revm_dead = seed_custom_revm(
                one_eth * U256::from(5u64),
                U256::from(50_000_000_000_000_000u128),
                sd_dead_code,
                TEST_WETH,
                tok_code.clone(),
                vec![],
            );
            let ctx = mk_test_ctx(base_fee, one_eth * U256::from(5u64));
            let packer = SettlementAndPacker::new(SettlementConfig {
                min_net_profit_wei: U256::from(1u64),
                verify_final_sweep_on_revm: true,
                ..SettlementConfig::default()
            });
            let fused_dead = packer
                .verify_final_tx_and_net_profit(
                    Some(&revm_dead),
                    &ctx,
                    &raw_cd,
                    TEST_WETH,
                    Some(U256::from(1u64)),
                    Some(WethSweepEncodingMode::V5Dynamic0x17),
                    150_000,
                    base_fee,
                    &clock,
                )
                .unwrap();
            let legacy_dead = legacy_two_call_verify_and_net(
                &packer,
                &revm_dead,
                &ctx,
                &raw_cd,
                TEST_WETH,
                Some(U256::from(1u64)),
                Some(WethSweepEncodingMode::V5Dynamic0x17),
                150_000,
                base_fee,
                &clock,
            );
            assert!(fused_dead.is_err() && legacy_dead.is_err());
            assert_eq!(fused_dead.unwrap_err(), legacy_dead.unwrap_err());

            // 4b: Executor mints 0.05 WETH then `CALLER; SELFDESTRUCT` (transfers its 0.02 ETH to owner).
            //     In Prague (EIP-6780), existing contract SELFDESTRUCT transfers ETH to beneficiary
            //     and zeroes executor balance without destroying code; both fused and legacy MUST match 0 wei!
            let mut sd_owner_code = build_executor_calling_token_code(TEST_WETH);
            assert_eq!(sd_owner_code.pop(), Some(0x00)); // replace STOP with CALLER; SELFDESTRUCT
            sd_owner_code.extend_from_slice(&[0x33, 0xff]);
            let minted = U256::from(50_000_000_000_000_000u128);
            let revm_sd_owner = seed_custom_revm(
                one_eth * U256::from(5u64),
                U256::from(20_000_000_000_000_000u128),
                sd_owner_code,
                TEST_WETH,
                build_balanceof_token_code(1, minted),
                vec![],
            );
            let fused_sd = packer
                .verify_final_tx_and_net_profit(
                    Some(&revm_sd_owner),
                    &ctx,
                    &raw_cd,
                    TEST_WETH,
                    Some(U256::from(1u64)),
                    Some(WethSweepEncodingMode::V5Dynamic0x17),
                    200_000,
                    base_fee,
                    &clock,
                )
                .unwrap()
                .expect("case 4b fused must accept");
            let legacy_sd = legacy_two_call_verify_and_net(
                &packer,
                &revm_sd_owner,
                &ctx,
                &raw_cd,
                TEST_WETH,
                Some(U256::from(1u64)),
                Some(WethSweepEncodingMode::V5Dynamic0x17),
                200_000,
                base_fee,
                &clock,
            )
            .expect("case 4b legacy must accept");
            assert_eq!(fused_sd.0.unwrap(), legacy_sd.0);
            assert_eq!(fused_sd.1.unwrap(), legacy_sd.1);
        }

        // Case 5: Owner ETH balance strictly below `gas_limit * max_fee` -> BOTH fused & legacy MUST reject!
        {
            let minted = U256::from(50_000_000_000_000_000u128);
            let revm_poor = seed_custom_revm(
                U256::from(1_000u64), // way below 200_000 * 10 gwei = 2e15 wei!
                U256::ZERO,
                build_executor_calling_token_code(TEST_WETH),
                TEST_WETH,
                build_balanceof_token_code(1, minted),
                vec![],
            );
            let ctx_poor = mk_test_ctx(base_fee, U256::from(1_000u64));
            let packer = SettlementAndPacker::new(SettlementConfig {
                min_net_profit_wei: U256::from(1u64),
                verify_final_sweep_on_revm: true,
                ..SettlementConfig::default()
            });
            let fused_poor = packer
                .verify_final_tx_and_net_profit(
                    Some(&revm_poor),
                    &ctx_poor,
                    &raw_cd,
                    TEST_WETH,
                    Some(U256::from(1u64)),
                    Some(WethSweepEncodingMode::V5Dynamic0x17),
                    200_000,
                    base_fee,
                    &clock,
                )
                .unwrap();
            let legacy_poor = legacy_two_call_verify_and_net(
                &packer,
                &revm_poor,
                &ctx_poor,
                &raw_cd,
                TEST_WETH,
                Some(U256::from(1u64)),
                Some(WethSweepEncodingMode::V5Dynamic0x17),
                200_000,
                base_fee,
                &clock,
            );
            assert!(
                fused_poor.is_err() && legacy_poor.is_err(),
                "balance-below-gas MUST fail closed identically in fused and legacy"
            );
            assert_eq!(fused_poor.unwrap_err(), legacy_poor.unwrap_err());
        }
    }

    #[test]
    fn p0_5_set_block_token_marks_arc_enforces_monotonic_guard_and_zero_clone_storage() {
        let tok = address!("a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48");
        let h100 = B256::repeat_byte(0x10);
        let h101 = B256::repeat_byte(0x11);
        let h101_reorg = B256::repeat_byte(0x21);
        let h102 = B256::repeat_byte(0x12);

        let mk_marks = |num: u64| -> Arc<BTreeMap<Address, TokenMarkRate>> {
            let mut m = BTreeMap::new();
            m.insert(
                tok,
                TokenMarkRate::from_u256(U256::from(num), U256::from(1_000u64)).unwrap(),
            );
            Arc::new(m)
        };

        let packer = SettlementAndPacker::new(SettlementConfig::default());

        // 1. Initial Arc publication stores the exact Arc pointer zero-clone.
        let m101_g2 = mk_marks(200);
        packer.set_block_token_marks_arc(101, h101, 2, Arc::clone(&m101_g2));
        {
            let g = packer.block_token_marks.read().unwrap();
            let scoped = g.as_ref().expect("marks stored");
            assert_eq!(scoped.block_number, Some(101));
            assert_eq!(scoped.head_hash, h101);
            assert_eq!(scoped.graph_generation, 2);
            assert!(scoped.marks.ptr_eq_map(&m101_g2));
        }

        // 2. Monotonic block-number guard: older block 100 MUST be ignored even with higher gen!
        let m100_stale = mk_marks(100);
        packer.set_block_token_marks_arc(100, h100, 99, Arc::clone(&m100_stale));
        {
            let g = packer.block_token_marks.read().unwrap();
            let scoped = g.as_ref().unwrap();
            assert_eq!(scoped.block_number, Some(101));
            assert_eq!(scoped.head_hash, h101);
            assert_eq!(scoped.graph_generation, 2);
            assert!(scoped.marks.ptr_eq_map(&m101_g2));
        }

        // 3. Monotonic generation guard: same (block 101, h101) with older gen=1 MUST be ignored!
        let m101_g1_stale = mk_marks(150);
        packer.set_block_token_marks_arc(101, h101, 1, Arc::clone(&m101_g1_stale));
        {
            let g = packer.block_token_marks.read().unwrap();
            let scoped = g.as_ref().unwrap();
            assert_eq!(scoped.graph_generation, 2);
            assert!(scoped.marks.ptr_eq_map(&m101_g2));
        }

        // 4. Same (block 101, h101) with newer gen=3 MUST be accepted zero-clone!
        let m101_g3 = mk_marks(300);
        packer.set_block_token_marks_arc(101, h101, 3, Arc::clone(&m101_g3));
        {
            let g = packer.block_token_marks.read().unwrap();
            let scoped = g.as_ref().unwrap();
            assert_eq!(scoped.graph_generation, 3);
            assert!(scoped.marks.ptr_eq_map(&m101_g3));
        }

        // 5. Same-height reorg (block 101, h101_reorg) MUST be accepted even if gen resets!
        let m101_reorg = mk_marks(310);
        packer.set_block_token_marks_arc(101, h101_reorg, 1, Arc::clone(&m101_reorg));
        {
            let g = packer.block_token_marks.read().unwrap();
            let scoped = g.as_ref().unwrap();
            assert_eq!(scoped.block_number, Some(101));
            assert_eq!(scoped.head_hash, h101_reorg);
            assert_eq!(scoped.graph_generation, 1);
            assert!(scoped.marks.ptr_eq_map(&m101_reorg));
        }

        // 6. Newer block 102 MUST be accepted zero-clone!
        let m102 = mk_marks(400);
        packer.set_block_token_marks_arc(102, h102, 1, Arc::clone(&m102));
        {
            let g = packer.block_token_marks.read().unwrap();
            let scoped = g.as_ref().unwrap();
            assert_eq!(scoped.block_number, Some(102));
            assert_eq!(scoped.head_hash, h102);
            assert!(scoped.marks.ptr_eq_map(&m102));
        }

        // 7. Legacy set_block_token_marks still works and resolves cleanly via Arc wrapper.
        let mut legacy_map = BTreeMap::new();
        let legacy_rate = TokenMarkRate::from_u256(U256::from(500u64), U256::from(1_000u64)).unwrap();
        legacy_map.insert(tok, legacy_rate.clone());
        let h103 = B256::repeat_byte(0x13);
        packer.set_block_token_marks(h103, 7, legacy_map);
        let mut ctx_103 = mk_test_ctx(10_000_000_000, U256::from(1_000_000_000_000_000_000u128));
        ctx_103.head_hash = h103;
        ctx_103.graph_generation = 7;
        assert_eq!(packer.resolve_token_mark(&ctx_103, tok), Some(legacy_rate));
    }

    #[test]
    fn c12_3a_settlement_uses_zero_copy_quote_overlay_token_marks() {
        let tok_usdc = address!("a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48");
        let tok_missing = address!("6b175474e89094c44da98b954eedeac495271d0f");
        let h200 = B256::repeat_byte(0x20);
        let h201 = B256::repeat_byte(0x21);
        let h201_reorg = B256::repeat_byte(0x22);
        let h202 = B256::repeat_byte(0x23);

        let mk_overlay = |blk: u64, hash: B256, num: u64| -> Arc<QuoteOverlay> {
            let mut ov = QuoteOverlay {
                block_number: blk,
                block_hash: hash,
                ..QuoteOverlay::default()
            };
            ov.token_to_weth_ratios.insert(
                tok_usdc,
                TokenMarkRate::from_u256(U256::from(num), U256::from(1_000u64)).unwrap(),
            );
            Arc::new(ov)
        };

        let packer = SettlementAndPacker::new(SettlementConfig::default());

        // 1. Publish Arc<QuoteOverlay> zero-copy: stored directly via Arc::ptr_eq with ZERO map clones!
        let ov201_g2 = mk_overlay(201, h201, 250);
        packer.set_block_quote_overlay_marks(201, h201, 2, Arc::clone(&ov201_g2));
        {
            let g = packer.block_token_marks.read().unwrap();
            let scoped = g.as_ref().expect("overlay marks stored");
            assert_eq!(scoped.block_number, Some(201));
            assert_eq!(scoped.head_hash, h201);
            assert_eq!(scoped.graph_generation, 2);
            assert!(
                scoped.marks.ptr_eq_overlay(&ov201_g2),
                "C12.3A Dedup #7: BlockScopedTokenMarks MUST hold the exact Arc<QuoteOverlay> pointer zero-copy!"
            );
        }

        // Exact token mark resolution for matching (head_hash, graph_generation), fail-closed for mismatched block/gen or missing token.
        let mut ctx_201_g2 = mk_test_ctx(10_000_000_000, U256::from(1_000_000_000_000_000_000u128));
        ctx_201_g2.head_hash = h201;
        ctx_201_g2.graph_generation = 2;
        assert_eq!(
            packer.resolve_token_mark(&ctx_201_g2, tok_usdc),
            Some(TokenMarkRate::from_u256(U256::from(250u64), U256::from(1_000u64)).unwrap())
        );
        assert_eq!(packer.resolve_token_mark(&ctx_201_g2, tok_missing), None);

        let mut ctx_stale = ctx_201_g2.clone();
        ctx_stale.graph_generation = 1;
        assert_eq!(
            packer.resolve_token_mark(&ctx_stale, tok_usdc),
            None,
            "mismatched graph_generation must not resolve active block overlay marks"
        );

        // 2. Repeated same-Arc publication stays pointer-identical (read-lock fast path).
        packer.set_block_quote_overlay_marks(201, h201, 2, Arc::clone(&ov201_g2));
        assert!(packer
            .block_token_marks
            .read()
            .unwrap()
            .as_ref()
            .unwrap()
            .marks
            .ptr_eq_overlay(&ov201_g2));

        // 3. Monotonic guards reject older block 200 and older gen 1 on same (201, h201).
        let ov200_stale = mk_overlay(200, h200, 100);
        packer.set_block_quote_overlay_marks(200, h200, 99, Arc::clone(&ov200_stale));
        assert!(packer
            .block_token_marks
            .read()
            .unwrap()
            .as_ref()
            .unwrap()
            .marks
            .ptr_eq_overlay(&ov201_g2));

        let ov201_g1_stale = mk_overlay(201, h201, 150);
        packer.set_block_quote_overlay_marks(201, h201, 1, Arc::clone(&ov201_g1_stale));
        assert!(packer
            .block_token_marks
            .read()
            .unwrap()
            .as_ref()
            .unwrap()
            .marks
            .ptr_eq_overlay(&ov201_g2));

        // 4. Same-height reorg (201, h201_reorg) and newer block 202 advance cleanly zero-copy!
        let ov201_reorg = mk_overlay(201, h201_reorg, 310);
        packer.set_block_quote_overlay_marks(201, h201_reorg, 1, Arc::clone(&ov201_reorg));
        assert!(packer
            .block_token_marks
            .read()
            .unwrap()
            .as_ref()
            .unwrap()
            .marks
            .ptr_eq_overlay(&ov201_reorg));

        let ov202 = mk_overlay(202, h202, 420);
        packer.set_block_quote_overlay_marks(202, h202, 1, Arc::clone(&ov202));
        assert!(packer
            .block_token_marks
            .read()
            .unwrap()
            .as_ref()
            .unwrap()
            .marks
            .ptr_eq_overlay(&ov202));
        let mut ctx_202 = ctx_201_g2;
        ctx_202.head_hash = h202;
        ctx_202.graph_generation = 1;
        assert_eq!(
            packer.resolve_token_mark(&ctx_202, tok_usdc),
            Some(TokenMarkRate::from_u256(U256::from(420u64), U256::from(1_000u64)).unwrap())
        );
    }

    #[test]
    fn c11_parallel_0x16_0x17_settlement_bit_exact_0_wei_vs_serial_and_strict_pool_only() {
        let _hot_test_guard = crate::HOT_POOL_TEST_LOCK.blocking_lock();
        use alloy_primitives::KECCAK256_EMPTY;
        use mev_contracts::VirtualClock;
        use mev_revm::revm_core::hot_pool_threads;
        use mev_revm::state_db::{decode_compact_bytecode, encode_compact_bytecode, RethAccount};
        use mev_revm::{MdbxThreadPolicy, StateDb, StateDbConfig};

        let one_eth = U256::from(1_000_000_000_000_000_000u128);
        let base_fee = 1_000_000_000u128; // 1 gwei
        let weth_slot = U256::from(1u64);

        // Mock WETH contract: reads `delta = CALLDATALOAD(0)` and writes `SSTORE(1, SLOAD(1) + delta)`.
        let mock_weth_code = vec![
            0x60, 0x00, 0x35, // PUSH1 0; CALLDATALOAD
            0x60, 0x01, 0x54, // PUSH1 1; SLOAD
            0x01, // ADD
            0x60, 0x01, 0x55, // PUSH1 1; SSTORE
            0x00, // STOP
        ];

        // Mock executor contract whose profit depends on `CALLDATASIZE` so single cycles,
        // 2-cycle `0x16` packs, and 3-cycle `0x16` packs produce distinct strictly increasing
        // profits (and reverts if `CALLDATASIZE > revert_threshold` to test pack rejection!):
        //   profit = CALLDATASIZE * 1_000_000_000_000_000 (0.001 WETH per calldata byte)
        //   pays `profit / 2` to COINBASE and mints `profit` WETH on mock WETH.
        let build_size_scaled_executor = |revert_above_len: Option<u32>| -> Vec<u8> {
            let mut code = Vec::new();
            if let Some(max_len) = revert_above_len {
                // if CALLDATASIZE > max_len -> REVERT
                code.push(0x36); // CALLDATASIZE
                code.push(0x63); // PUSH4 max_len
                code.extend_from_slice(&max_len.to_be_bytes());
                code.push(0x10); // LT (max_len < CALLDATASIZE)
                let rev_pc = (code.len() + 4) as u8;
                code.extend_from_slice(&[0x60, rev_pc, 0x57, 0x60, 0x00]); // PUSH1 rev_pc; JUMPI; skip
                // Rewrite cleanly with explicit JUMP over revert:
                code.truncate(code.len() - 5);
                let ok_pc = (code.len() + 7) as u8;
                code.extend_from_slice(&[
                    0x15, // +0: ISZERO -> 1 iff CALLDATASIZE <= max_len
                    0x60, ok_pc, 0x57, // +1..+3: PUSH1 ok_pc; JUMPI
                    0x5f, 0x5f, 0xfd, // +4..+6: PUSH0; PUSH0; REVERT
                    0x5b, // +7: JUMPDEST (ok_pc)
                ]);
            }
            // profit = CALLDATASIZE * 1_000_000_000_000_000 (1e15 wei/byte)
            code.push(0x36); // CALLDATASIZE
            code.push(0x67); // PUSH8 1e15
            code.extend_from_slice(&1_000_000_000_000_000u64.to_be_bytes());
            code.push(0x02); // MUL -> [profit]
            // MSTORE(0, profit)
            code.extend_from_slice(&[0x60, 0x00, 0x52]);
            // CALL(gas, TEST_WETH, 0, 0, 32, 0, 0)
            code.extend_from_slice(&[0x60, 0x00, 0x60, 0x00, 0x60, 0x20, 0x60, 0x00, 0x60, 0x00]);
            code.push(0x73);
            code.extend_from_slice(TEST_WETH.as_slice());
            code.extend_from_slice(&[0x5a, 0xf1, 0x00]); // GAS; CALL; STOP
            code
        };

        let seed_strict_revm = |exec_code: Vec<u8>| -> Arc<RevmCoreInner> {
            let db = Arc::new(StateDb::new_memory_only(
                StateDbConfig::production_strict(),
            ));
            let exec_bc = decode_compact_bytecode(&encode_compact_bytecode(&exec_code)).unwrap();
            let exec_ch = exec_bc.hash_slow();
            let weth_bc =
                decode_compact_bytecode(&encode_compact_bytecode(&mock_weth_code)).unwrap();
            let weth_ch = weth_bc.hash_slow();
            db.seed_verified_block_state(
                100,
                TEST_PARENT_HASH,
                [
                    (
                        TEST_OWNER,
                        Some(
                            RethAccount {
                                balance: one_eth * U256::from(5u64),
                                nonce: 1,
                                code_hash: KECCAK256_EMPTY,
                            }
                            .to_account_info(),
                        ),
                    ),
                    (
                        TEST_EXECUTOR,
                        Some(
                            RethAccount {
                                balance: one_eth * U256::from(2u64),
                                nonce: 1,
                                code_hash: exec_ch,
                            }
                            .to_account_info(),
                        ),
                    ),
                    (
                        TEST_WETH,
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
                vec![((TEST_WETH, weth_slot), one_eth)],
                [(exec_ch, exec_bc), (weth_ch, weth_bc)],
                &[],
            );
            Arc::new(RevmCoreInner::new_inproc(db, hot_pool_threads()).expect("strict revm"))
        };

        let mk_cand = |idx: u32, payload_len: usize, gross_wei: u128, pool: &str| {
            let mut body = vec![0xaa; payload_len];
            body[0] = (idx as u8).wrapping_add(1);
            let cd = coinbase_bribe::build_raw_execute_calldata_hex(&body);
            let mut deps = WaveDependencyVersions::default();
            deps.pinned_venue_versions.insert(format!("venue-{idx}"), idx as u64 + 1);
            SettlementCandidateInput {
                cycle_index: idx,
                edge_ids: vec![format!("e-{idx}-a"), format!("e-{idx}-b")],
                profit_token: TEST_WETH,
                amount_in_raw: one_eth,
                gross_profit_weth: U256::from(gross_wei),
                simulated_profit_weth: Some(U256::from(gross_wei)),
                raw_swap_gas_used: 120_000,
                pre_refund_inner_gas_used: Some(100_000),
                standalone_tx_gas_measured: true,
                pre_weth_balance: Some(one_eth),
                pre_balance_slot: Some(weth_slot),
                execute_calldata_hex: cd,
                conflict_resources: vec![pool.to_string()],
                prop_amm_legs: Vec::new(),
                flashloan_borrow: None,
                dependencies: deps,
            }
        };

        // 3 mutually disjoint candidates -> `selected.len() == 3` triggers parallel Core 0 (`c0+c1`),
        // Core 1 (`primary_single`), and Core 2 (`c0+c1+c2`)!
        let candidates = vec![
            mk_cand(0, 40, 60_000_000_000_000_000, "pool:a"),
            mk_cand(1, 38, 50_000_000_000_000_000, "pool:b"),
            mk_cand(2, 36, 40_000_000_000_000_000, "pool:c"),
        ];

        // Case A: All 3 cycles pack cleanly (`0x16` 3-cycle winner).
        // Case B: Packed `0x16`+`0x17` calldata exceeds `revert_above_len` -> reverts -> falls back to `primary_single`!
        for (case_label, revert_above, expect_kind) in [
            ("3cycle_packed_winner", None, WaveSettlementWinnerKind::PackedMultiCycle0x16),
            ("pack_rejected_single_fallback", Some(100u32), WaveSettlementWinnerKind::SingleCycle),
        ] {
            let revm = seed_strict_revm(build_size_scaled_executor(revert_above));
            let cands_cloned = candidates.clone();

            // Run strictly from a `mev-coord-settle` thread with `wallet_balance_wei: None`
            // so BOTH `resolve_wallet_balance` AND parallel `0x16`/`0x17` REVM verifications
            // prove 100% `MdbxThreadPolicy::StrictPoolOnly` compliance!
            let (par_out, ser_out) = std::thread::Builder::new()
                .name("mev-coord-settle".to_string())
                .spawn(move || {
                    assert!(mev_revm::assert_mdbx_ro_thread_allowed(
                        MdbxThreadPolicy::StrictPoolOnly
                    )
                    .is_err());
                    let clock = VirtualClock::new(1_798_200_500_010);
                    let mut ctx = mk_test_ctx(base_fee, U256::ZERO);
                    ctx.wallet_balance_wei = None; // Force live `resolve_wallet_balance`!
                    let packer = SettlementAndPacker::new(SettlementConfig {
                        min_net_profit_wei: U256::from(1_000_000_000_000u64),
                        verify_final_sweep_on_revm: true,
                        require_revm_verification_for_packed: true,
                        multi_cycle_packing_enabled: true,
                        ..SettlementConfig::default()
                    });
                    let session = revm
                        .open_r3a_frame_session(
                            ctx.chain_id,
                            ctx.head_hash,
                            &ctx.target_env,
                            ctx.blob_base_fee,
                            &ctx.required_code_bundle_ids,
                            &ctx.base_r3a_overrides,
                            Some(ctx.owner_address),
                        )
                        .expect("open_r3a_frame_session must succeed under StrictPoolOnly");
                    let par = packer
                        .settle_and_pack_wave_with_session(
                            Some(revm.as_ref()),
                            Some(&session),
                            &ctx,
                            &cands_cloned,
                            &clock,
                        )
                        .expect("session settlement must succeed under StrictPoolOnly");
                    let ser = packer
                        .settle_and_pack_wave(
                            Some(revm.as_ref()),
                            &ctx,
                            &cands_cloned,
                            &clock,
                        )
                        .expect("baseline settlement must succeed under StrictPoolOnly");
                    (par, ser)
                })
                .expect("spawn mev-coord-settle")
                .join()
                .expect("join mev-coord-settle");

            assert_eq!(par_out.cancelled, ser_out.cancelled, "{case_label}");
            assert_eq!(par_out.rejected_reason, ser_out.rejected_reason, "{case_label}");
            assert_eq!(par_out.packed_attempted, ser_out.packed_attempted, "{case_label}");
            assert_eq!(
                par_out.packed_revm_verified, ser_out.packed_revm_verified,
                "{case_label}"
            );
            assert_eq!(
                par_out.packed_rejected_reason, ser_out.packed_rejected_reason,
                "{case_label}"
            );
            let pw = par_out
                .winner
                .as_ref()
                .unwrap_or_else(|| panic!("{case_label}: expected winner, got {par_out:?}"));
            let sw = ser_out
                .winner
                .as_ref()
                .unwrap_or_else(|| panic!("{case_label}: expected serial winner"));
            assert_eq!(pw.kind, expect_kind, "{case_label}");
            assert_eq!(pw.kind, sw.kind, "{case_label}");
            assert_eq!(pw.economics, sw.economics, "{case_label}: 0 wei exact economics");
            assert_eq!(
                pw.selected_cycle_indices, sw.selected_cycle_indices,
                "{case_label}"
            );
            assert_eq!(pw.packed_cycle_count, sw.packed_cycle_count, "{case_label}");
            assert_eq!(pw.wave_candidate, sw.wave_candidate, "{case_label}: bit-exact WaveCandidate");
        }
    }

    #[test]
    fn r002_fix4a_settlement_0x16_embeds_per_child_0x15_net_profit_floor_in_emitted_calldata() {
        let clock = VirtualClock::new(1_798_200_500_010);
        let base_fee: u128 = 214_895_181; // exact block 26750950 (P07) baseFee
        let one_eth = U256::from(1_000_000_000_000_000_000u128);
        let ctx = mk_test_ctx(base_fee, one_eth * U256::from(5u64));
        let packer = SettlementAndPacker::new(SettlementConfig {
            bribe_bps: 9_900,
            min_net_profit_wei: U256::from(1_000_000_000_000u64),
            multi_cycle_packing_enabled: true,
            require_revm_verification_for_packed: false,
            verify_final_sweep_on_revm: false,
            ..SettlementConfig::default()
        });
        let raw_cd_0 = coinbase_bribe::build_raw_execute_calldata_hex(&[0x04, 0x05]);
        let raw_cd_1 = coinbase_bribe::build_raw_execute_calldata_hex(&[0x04, 0x07]);
        let mk_cand = |idx: u32, pool: &str, est_inner: u64, gross_wei: u128, cd: String| {
            SettlementCandidateInput {
                cycle_index: idx,
                edge_ids: vec![format!("p07-e-{idx}")],
                profit_token: TEST_WETH,
                amount_in_raw: one_eth,
                gross_profit_weth: U256::from(gross_wei),
                simulated_profit_weth: Some(U256::from(gross_wei)),
                raw_swap_gas_used: est_inner + 25_000,
                pre_refund_inner_gas_used: Some(est_inner),
                standalone_tx_gas_measured: true,
                pre_weth_balance: Some(U256::ZERO),
                pre_balance_slot: None,
                execute_calldata_hex: cd,
                conflict_resources: vec![pool.to_string()],
                prop_amm_legs: Vec::new(),
                flashloan_borrow: None,
                dependencies: WaveDependencyVersions::default(),
            }
        };
        let c0 = mk_cand(0, "pool:p07-a", 345_710, 493_364_553_865_600, raw_cd_0);
        let c1 = mk_cand(1, "pool:p07-b", 473_696, 339_369_518_720_115, raw_cd_1);

        let out = packer
            .settle_and_pack_wave(None, &ctx, &[c0, c1], &clock)
            .expect("packed wave settles cleanly");
        let winner = out.winner.expect("expected packed 0x16 winner");
        assert_eq!(winner.kind, WaveSettlementWinnerKind::PackedMultiCycle0x16);
        assert_eq!(winner.sweep_mode, Some(WethSweepEncodingMode::V5Dynamic0x17));

        // Decode emitted 0x17 -> 0x16 -> per-child 0x15 floors directly from WaveCandidate.calldata!
        let cd_hex = format!("0x{}", hex::encode(&winner.wave_candidate.calldata));
        let script = coinbase_bribe::decode_botvm_execute_script(&cd_hex).expect("decode script");
        assert_eq!(script[0], coinbase_bribe::BOTVM_DYNAMIC_WETH_SWEEP_OPCODE);
        let try_sub = &script[31..];
        assert_eq!(try_sub[0], disjoint_cycle_packer::BOTVM_TRY_SUBSCRIPT_OPCODE);

        let mut ip = 1usize;
        let mut child_floors = Vec::new();
        while ip < try_sub.len() {
            let sl = ((try_sub[ip + 3] as usize) << 16)
                | ((try_sub[ip + 4] as usize) << 8)
                | (try_sub[ip + 5] as usize);
            let ch = &try_sub[ip + 6..ip + 6 + sl];
            let unwrapped = coinbase_bribe::unwrap_top_level_profit_delta_guard(
                ch,
                Some(coinbase_bribe::WETH_ADDRESS_HEX),
            )
            .expect("each 0x16 child must carry a 0x15 WETH profit-delta guard");
            child_floors.push(unwrapped.min_profit);
            ip += 6 + sl;
        }
        assert_eq!(child_floors.len(), 2);
        let exp0 = BigInt::from((345_710u64 * CHILD_0X15_WARM_GAS_FLOOR_PCT) / 100)
            * BigInt::from(base_fee);
        let exp1 = BigInt::from((473_696u64 * CHILD_0X15_WARM_GAS_FLOOR_PCT) / 100)
            * BigInt::from(base_fee);
        assert_eq!(child_floors[0], exp0);
        assert_eq!(child_floors[1], exp1);
        // Net-negative P07 child (+37.2 µE < 63.15 µE floor) is strictly below its embedded 0x15 guard!
        assert!(BigInt::from(37_200_000_000_000u64) < child_floors[0]);
    }
}
