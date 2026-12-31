//! Pure deterministic port of `listener/src/searcher/execution/disjoint-cycle-packer.ts`
//! (`0x16 TRY_SUBSCRIPT` multi-cycle packing, pair-scoped independent-oracle PropAMM + public
//! conflict-resource disjointness, Gate 1 EIP-3529 refund-evaporation & 1.3x OOG headroom,
//! Gate 2 primary worst-case OOG + secondary standalone/compact-sibling survival guard, and
//! Gate 3 strict Pareto dominance).
//!
//! Hard invariants: `#![forbid(unsafe_code)]`, ZERO `serde_json::Value`, ZERO `napi`,
//! ZERO `SystemTime::now()`, ZERO runtime `.unwrap()`/`.expect()`.

#![forbid(unsafe_code)]

use std::collections::{BTreeMap, HashSet};

pub use mev_graph_enum::econ_rules::{
    FlashloanBorrowUsage, PackCompatibilityLedger, PropAmmLegUsage, MAX_SHARED_PROP_AMM_PACK,
};

use super::coinbase_bribe::{
    BOTVM_PROFIT_DELTA_GUARD_OPCODE, DYNAMIC_WETH_SWEEP_GAS_OVERHEAD, MAX_UINT96, WETH_ADDR_BYTES,
    WETH_ADDRESS_HEX, WETH_ADDRESS_LOWER, WethSweepEncodingMode, bigint_to_be_fixed,
    build_execute_calldata_hex, build_raw_execute_calldata_hex, decode_botvm_execute_script,
    dynamic_0x17_min_distributable_wei, evaluate_dynamic_0x17_onchain_payout, uint24_to_bytes,
    unwrap_top_level_profit_delta_guard,
};
use super::execution_settlement::{
    ChildStandaloneSurvivalConstraint, ExecutionPaymentInput, MultiCycleSurvivalConstraint,
    PackedDynamic0x17Override, SettledExecutionDecision, WethPaymentInput, WethPaymentPlan,
    encode_weth_payment, settle_verified_execution,
};
use num_bigint::BigInt;

pub const MAX_PACKED_DISJOINT_CYCLES: usize = 8;
pub const MAX_PACKED_TOTAL_INNER_GAS: u64 = 8_000_000;
const MAX_SUBSCRIPT_GAS_CAP: u64 = 15_000_000;
const MIN_PRIMARY_SUBSCRIPT_GAS_CAP: u64 = 100_000;
const MIN_SECONDARY_SUBSCRIPT_GAS_CAP: u64 = 80_000;
const WORST_CASE_0X17_POST_HOOK_GAS: u64 = 68_000;
const BATCH_PROBE_COLD_INNER_ALLOWANCE: u64 = 20_000;
const PER_SUBSCRIPT_DISPATCH_OVERHEAD: u64 = 8_000;
/// Realistic early-revert gas allowance for a compact/homogeneous sibling cycle when checking
/// Secondary `c_i` (`i >= 1`) Gate 2 survival (`~100k` gas + `8k` dispatch = `108k` gas).
///
/// Mainnet empirical early-revert gas across unlanded/stale PropAMM cycles (`Wilbrr` 72k–94k,
/// `ElZorro` 79k–86k, `Goliath` inactive pair 108k, `Bebop` 124k–133k, `Tempest` 148k) sits
/// around `~100k` gas. Applying this realistic early-revert bound to compact/comparable siblings
/// rejects thin secondaries paired with comparable-gas siblings (`CL-26735302`) while avoiding
/// forcing a compact secondary (`~161k` gas) to absorb a heavy heterogeneous primary's entire
/// `1.25x + 35k` OOG cap (`26737452`: `c0` `709.6k` inner / `922k` cap vs `c1` `161.3k` inner).
const SECONDARY_COMPACT_SIBLING_EARLY_REVERT_GAS: u64 = 100_000;
/// Ratio above which a sibling cycle (`sibling.estimated_inner_gas >= 2 * c_i.estimated_inner_gas`)
/// is treated as a heavy heterogeneous sibling for Secondary `c_i` (`i >= 1`) Gate 2 survival:
/// dynamic `0x17` guarantees zero-loss atomic revert if the heavy sibling burns beyond `c_i`'s
/// headroom, while `C14.1 ②b` (`slot1`) independently submits `c_i` standalone on the same nonce.
const HETEROGENEOUS_HEAVY_SIBLING_INNER_GAS_MULTIPLIER: u64 = 2;
/// Conservative upper bound on BotVM v5 opcode `0x17` wrapper gas executed OUTSIDE the
/// `[g_pre, g_post]` `gasleft()` bracket (entry dispatch + `onlyOwner` + cold pre-WETH
/// `balanceOf` ~5.8k + warm post-WETH `balanceOf` ~0.6k + `0x17` math & `TSTORE` ~0.7k +
/// dirty-slot `WETH.withdraw` ~9.1k + warm `coinbase.call` ~6.8k..9.1k + warm `owner.call`
/// ~6.8k = ~29.8k..32.2k gas). Covering `33_000` gas outside `[g_pre, g_post]` ensures
/// `actual_tx_gas <= max(floor7623_0x17_upper, outer_0x17_gas + innerUsed)` unconditionally
/// under every survival subset, even with 100% EIP-3529 gas-refund evaporation.
pub const PACKED_0X17_WRAPPER_GAS_OVERHEAD: u64 = 33_000;
pub const BOTVM_TRY_SUBSCRIPT_OPCODE: u8 = 0x16;
/// Conservative warm-storage gas floor fraction (85%) applied to each `0x16 TRY_SUBSCRIPT`
/// child's `0x15 PROFIT_DELTA_GUARD` `minProfit` (`max(1, floor(0.85 * estimated_inner_gas) * bf)`).
/// Protects genuinely net-positive children even under -15% mid-block storage warming while
/// reverting net-negative bleeders (e.g. `P07` child[0] earning only 51.6% of its gas cost).
pub const CHILD_0X15_WARM_GAS_FLOOR_PCT: u64 = 85;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum MultiCyclePackingMode {
    Off,
    On,
}

impl MultiCyclePackingMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Off => "off",
            Self::On => "on",
        }
    }
}

pub fn parse_multi_cycle_packing_mode(raw: Option<&str>) -> Result<MultiCyclePackingMode, String> {
    let Some(s) = raw else {
        return Ok(MultiCyclePackingMode::Off);
    };
    let trimmed = s.trim();
    if trimmed.is_empty() {
        return Ok(MultiCyclePackingMode::Off);
    }
    match trimmed.to_ascii_lowercase().as_str() {
        "on" | "1" | "true" => Ok(MultiCyclePackingMode::On),
        "off" | "0" | "false" => Ok(MultiCyclePackingMode::Off),
        _ => Err(format!(
            "Error: invalid SEARCHER_MULTI_CYCLE_PACKING={s:?} (expected off or on)"
        )),
    }
}

pub fn is_multi_cycle_packing_enabled(raw: Option<&str>) -> Result<bool, String> {
    Ok(parse_multi_cycle_packing_mode(raw)? == MultiCyclePackingMode::On)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PackableCycleCandidate {
    pub cycle_index: i64,
    pub edge_ids: Vec<String>,
    /// Public (non-PropAMM) write-conflict resources (incl. Curve `extraResourcePools` & shared
    /// vaults, strictly excluding read-only `edgeRec.resources`).
    pub conflict_resources: Vec<String>,
    /// Directed PropAMM leg usages (`U2`: up to [`MAX_SHARED_PROP_AMM_PACK`] = 3 cycles may share
    /// the same PropAMM pool ONLY in the exact same `(pool_key, token_in -> token_out)` direction
    /// under mutually disjoint public pools).
    pub prop_amm_legs: Vec<PropAmmLegUsage>,
    /// Optional flashloan borrow usage for cumulative shared flashloan borrow-cap checks (`U2`).
    pub flashloan_borrow: Option<FlashloanBorrowUsage>,
    pub profit_token: String,
    pub amount_in_weth: BigInt,
    pub gross_profit_weth: BigInt,
    pub est_net_wei: BigInt,
    pub gas_used: BigInt,
    pub pre_refund_inner_gas_used: Option<BigInt>,
    pub standalone_tx_gas_measured: Option<bool>,
    pub execute_calldata_hex: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PackedSubscriptChild {
    pub gas_limit: u64,
    pub script: Vec<u8>,
    pub estimated_inner_gas: BigInt,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PackedMultiCyclePayload {
    pub selected: Vec<PackableCycleCandidate>,
    pub children: Vec<PackedSubscriptChild>,
    pub packed_script: Vec<u8>,
    pub packed_script_hex: String,
    pub packed_execute_calldata_hex: String,
    pub merged_edge_ids: Vec<String>,
    pub total_amount_in_weth: BigInt,
    pub secondary_extra_oog_burn: BigInt,
}

pub fn state_resource_sets_overlap(a: &[String], b: &[String]) -> bool {
    let set: HashSet<&str> = a.iter().map(String::as_str).collect();
    b.iter().any(|k| set.contains(k.as_str()))
}

fn count_calldata_zero_and_nonzero_bytes(calldata_hex: &str) -> (u64, u64) {
    let clean = calldata_hex
        .strip_prefix("0x")
        .or_else(|| calldata_hex.strip_prefix("0X"))
        .unwrap_or(calldata_hex);
    let units: Vec<u16> = clean.encode_utf16().collect();
    let byte_len = units.len() / 2;
    let mut zero_bytes = 0u64;
    let mut non_zero_bytes = 0u64;
    let zero_u16 = u16::from(b'0');
    for i in 0..byte_len {
        if units[i * 2] == zero_u16 && units[i * 2 + 1] == zero_u16 {
            zero_bytes += 1;
        } else {
            non_zero_bytes += 1;
        }
    }
    (zero_bytes, non_zero_bytes)
}

pub fn compute_tx_intrinsic_gas(calldata_hex: &str) -> u64 {
    let (zero_bytes, non_zero_bytes) = count_calldata_zero_and_nonzero_bytes(calldata_hex);
    21_000 + zero_bytes * 4 + non_zero_bytes * 16
}

/// Exact EIP-7623 (Pectra/Prague/Osaka) calldata floor gas:
/// `21_000 + 10 * (zero_bytes + 4 * non_zero_bytes)`.
pub fn compute_tx_eip7623_floor_gas(calldata_hex: &str) -> u64 {
    let (zero_bytes, non_zero_bytes) = count_calldata_zero_and_nonzero_bytes(calldata_hex);
    21_000 + zero_bytes * 10 + non_zero_bytes * 40
}

/// Dynamic `0x17` gas parameterization for a packed `0x16` multi-cycle bundle.
///
/// Deployed BotVM v5 opcode `0x17` (`scripts/assemble-botvm-v5.mjs`) computes:
///   `effectiveGasUnits(innerUsed) = base_billed_gas + max(0, innerUsed - expected_inner_gas)`
///                                 `= max(base_billed_gas, (base_billed_gas - expected_inner_gas) + innerUsed)`.
///
/// Setting `base_billed_gas = max(outer_0x17_gas, floor7623_0x17_upper)` and
/// `expected_inner_gas = base_billed_gas - outer_0x17_gas` gives the exact algebraic identity:
///   `effectiveGasUnits(innerUsed) == max(floor7623_0x17_upper, outer_0x17_gas + innerUsed)`
/// for ALL `innerUsed >= 0`! Thus:
/// - Surviving single cycles pay ONLY their realized gas (`outer_0x17_gas + innerUsed`), eliminating
///   the locked full-pack `gas_budget_floor_wei` / `base_billed_gas` over-tax;
/// - Full packs and OOG-burn subsets automatically scale up via `0x17`'s live `gasleft()` bracket;
/// - Zero-loss holds unconditionally under every survival subset and 100% EIP-3529 refund evaporation.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Packed0x17GasProfile {
    pub intrinsic_0x17_upper: u64,
    pub floor7623_0x17_upper: u64,
    pub outer_0x17_gas: u64,
    pub base_billed_gas: u64,
    pub expected_inner_gas: u64,
}

pub fn compute_packed_0x17_dynamic_gas_profile(
    packed_execute_calldata_hex: &str,
    use_raw_entry: Option<bool>,
) -> Packed0x17GasProfile {
    let raw_sel_hex =
        mev_botvm::encoder::bytes_to_hex(&mev_botvm::constants::BOTVM_EXECUTE_RAW_SELECTOR);
    let resolved_raw = use_raw_entry.unwrap_or_else(|| {
        packed_execute_calldata_hex
            .get(..10)
            .is_some_and(|p| p.eq_ignore_ascii_case(&raw_sel_hex))
    });

    // Construct exact worst-case 0x17 calldata (31 all-0xff nonzero header bytes replacing any 0x15
    // wrapper) so both EIP-2028 intrinsic gas and EIP-7623 calldata floor gas are exact upper
    // bounds for any concrete `(floor, baseBilledGas, expectedInnerGas, minNet, shareBps)` header.
    let (intrinsic_0x17_upper, floor7623_0x17_upper) =
        match decode_botvm_execute_script(packed_execute_calldata_hex) {
            Ok(decoded) => {
                let inner =
                    match unwrap_top_level_profit_delta_guard(&decoded, Some(WETH_ADDRESS_HEX)) {
                        Some(u) => u.inner_script,
                        None => decoded,
                    };
                let mut worst_script = Vec::with_capacity(31 + inner.len());
                worst_script.extend_from_slice(&[0xffu8; 31]);
                worst_script.extend_from_slice(&inner);
                let worst_cd = if resolved_raw {
                    build_raw_execute_calldata_hex(&worst_script)
                } else {
                    build_execute_calldata_hex(&worst_script)
                };
                (
                    compute_tx_intrinsic_gas(&worst_cd),
                    compute_tx_eip7623_floor_gas(&worst_cd),
                )
            }
            Err(_) => (
                compute_tx_intrinsic_gas(packed_execute_calldata_hex).saturating_add(128),
                compute_tx_eip7623_floor_gas(packed_execute_calldata_hex).saturating_add(320),
            ),
        };

    let outer_0x17_gas = intrinsic_0x17_upper.saturating_add(PACKED_0X17_WRAPPER_GAS_OVERHEAD);
    let base_billed_gas = outer_0x17_gas.max(floor7623_0x17_upper);
    let expected_inner_gas = base_billed_gas.saturating_sub(outer_0x17_gas);
    Packed0x17GasProfile {
        intrinsic_0x17_upper,
        floor7623_0x17_upper,
        outer_0x17_gas,
        base_billed_gas,
        expected_inner_gas,
    }
}

/// Evaluates `0x17`'s exact on-chain `effectiveGasUnits` for a packed `0x16` bundle given
/// realized inner gas `actual_inner_gas`:
///   `base_billed_gas + max(0, actual_inner_gas - expected_inner_gas)`.
pub fn compute_packed_0x17_effective_gas(
    profile: &Packed0x17GasProfile,
    actual_inner_gas: &BigInt,
) -> BigInt {
    let base_bi = BigInt::from(profile.base_billed_gas);
    let exp_bi = BigInt::from(profile.expected_inner_gas);
    if actual_inner_gas > &exp_bi {
        base_bi + (actual_inner_gas - &exp_bi)
    } else {
        base_bi
    }
}

/// Computes worst-case `0x16` inner gas (`innerUsed = g_pre - g_post`) when ONLY child `child_idx`
/// survives on-chain and EVERY sibling child `j != child_idx` burns its entire subscript `gas_limit`
/// via OOG.
pub fn compute_child_worst_case_inner_alone(
    payload: &PackedMultiCyclePayload,
    child_idx: usize,
    resolved_pre_refund_inner_gas: Option<&BigInt>,
) -> Option<BigInt> {
    let child = payload.children.get(child_idx)?;
    let zero = BigInt::from(0u8);
    let per_disp = BigInt::from(PER_SUBSCRIPT_DISPATCH_OVERHEAD);
    let child_peak_inner = &child.estimated_inner_gas + &per_disp;
    let mut other_caps_sum = zero.clone();
    let mut other_extra_oog_burn = zero;
    for (j, sibling) in payload.children.iter().enumerate() {
        if j == child_idx {
            continue;
        }
        let sib_cap = BigInt::from(sibling.gas_limit);
        other_caps_sum += &sib_cap + &per_disp;
        if sib_cap > sibling.estimated_inner_gas {
            other_extra_oog_burn += sib_cap - &sibling.estimated_inner_gas;
        }
    }
    let worst_by_caps = child_peak_inner + other_caps_sum;
    match resolved_pre_refund_inner_gas {
        Some(revm_inner) => {
            let worst_by_revm = revm_inner + other_extra_oog_burn;
            Some(if worst_by_revm > worst_by_caps {
                worst_by_revm
            } else {
                worst_by_caps
            })
        }
        None => Some(worst_by_caps),
    }
}

/// Computes the principled C14.2 Gate 2 required `0x16` inner gas for a Secondary child `c_i`
/// (`child_idx >= 1`). Returns `None` for `child_idx == 0` (Primary `c0` MUST ALWAYS use strict
/// worst-case OOG [`compute_child_worst_case_inner_alone`]) or out-of-bounds indices.
///
/// ## 4-State Dominance Proof `(c0, c1) ∈ {0, 1}²` with `slot0 (0x16)` + `slot1 (standalone c1)`
///
/// 1. **State `(1, 1)` (`c0` and `c1` both succeed)**:
///    `slot0 (0x16 + dynamic 0x17)` captures `gross(c0) + gross(c1)` over a single tx intrinsic
///    and single `0x17` sweep; Gate 3 enforces `packed_bid > primary_single_bid` and
///    `packed_net >= primary_single_net` (e.g. `26737452`: `+105 µE` / `+41.7%` bid lift).
/// 2. **State `(1, 0)` (`c0` succeeds, `c1` fails via early revert OR full OOG burn)**:
///    Primary `c0` (`i == 0`) retains strict worst-case OOG Gate 2 AND Gate 1 reserves `1.3x`
///    outer `gasLimit` headroom across all children's worst-case caps, so `slot0` ALWAYS lands
///    `c0` cleanly with `owner_net >= min_net_profit_wei` (zero loss) and dynamic `0x17` bills
///    only realized gas (zero locked-floor bid tax on early revert).
/// 3. **State `(0, 1)` (`c0` fails, `c1` succeeds)**:
///    - If `c0` reverts within `c1`'s gas headroom, dynamic `0x17` lands `c1` directly inside
///      `slot0` with `owner_net >= min_net_profit_wei` (zero loss).
///    - If a heavy heterogeneous `c0` burns more gas than `c1` can cover (e.g. `26737452` `c0`
///      `922k` cap vs `c1` `228 µE`), BotVM v5 `0x17` atomically reverts `"min profit"` at 0 wei
///      private-builder cost (zero loss, outer gas guaranteed by Gate 1) while `C14.1 ②b`
///      (`slot1`) independently submits standalone `c1` on the same EOA nonce!
/// 4. **State `(0, 0)` (both fail)**:
///    `0x16` reverts `"no successful group"` at 0 wei private-builder cost.
///
/// Therefore Secondary `c_i` (`i >= 1`) enforces:
/// - **(a) Strict standalone `0x17` viability** (`c_i.estimated_inner_gas + PER_SUBSCRIPT_DISPATCH_OVERHEAD`),
///   rejecting negative or micro-margin dust;
/// - **(b) Realistic early-revert survival for compact/homogeneous siblings**
///   (`sibling.estimated_inner_gas < 2 * c_i.estimated_inner_gas`), adding
///   `min(sibling.estimated_inner_gas, 100_000) + PER_SUBSCRIPT_DISPATCH_OVERHEAD` per compact
///   sibling so thin secondaries paired with comparable-gas siblings (`CL-26735302`) are still
///   rejected while genuinely profitable heterogeneous packs (`26737452`) are admitted cleanly.
pub fn compute_secondary_gate2_required_inner(
    payload: &PackedMultiCyclePayload,
    child_idx: usize,
) -> Option<BigInt> {
    if child_idx == 0 {
        return None;
    }
    let child = payload.children.get(child_idx)?;
    let zero = BigInt::from(0u8);
    let per_disp = BigInt::from(PER_SUBSCRIPT_DISPATCH_OVERHEAD);
    let early_rev_cap = BigInt::from(SECONDARY_COMPACT_SIBLING_EARLY_REVERT_GAS);
    let heavy_threshold =
        &child.estimated_inner_gas * BigInt::from(HETEROGENEOUS_HEAVY_SIBLING_INNER_GAS_MULTIPLIER);
    let mut required_inner = &child.estimated_inner_gas + &per_disp;
    for (j, sibling) in payload.children.iter().enumerate() {
        if j == child_idx {
            continue;
        }
        if child.estimated_inner_gas > zero && sibling.estimated_inner_gas >= heavy_threshold {
            continue;
        }
        let sib_early_rev = if sibling.estimated_inner_gas < early_rev_cap {
            &sibling.estimated_inner_gas
        } else {
            &early_rev_cap
        };
        required_inner += sib_early_rev + &per_disp;
    }
    Some(required_inner)
}

/// Canonical pair-scoped conflict token `(pool_key, sorted_token_pair)` for a PropAMM leg.
///
/// Multi-pair independent-oracle PropAMM routers (e.g., `Goliath 0x4367985a` exposing separate
/// per-pair oracle contracts for `WETH/USDC` vs `WETH/USDT` behind one router address) emit the
/// same coarse `pool_key` across all pairs. Scoping the router's own `pool_key` by the unordered
/// sorted token pair `(min(token_in, token_out), max(token_in, token_out))` allows disjoint pairs
/// on the same router to pack independently (`26737134`: `Goliath:WETH/USDT` + `Goliath:WETH/USDC`)
/// while mapping both directions of the SAME pair (`WETH->USDT` and `USDT->WETH`) onto the exact
/// same conflict token.
pub fn pair_scoped_prop_amm_pool_key(
    pool_key: &str,
    token_in: alloy_primitives::Address,
    token_out: alloy_primitives::Address,
) -> String {
    let (t0, t1) = if token_in <= token_out {
        (token_in, token_out)
    } else {
        (token_out, token_in)
    };
    format!("{pool_key}|pair:{t0:#x}:{t1:#x}")
}

fn scope_prop_amm_legs_by_pair(legs: &[PropAmmLegUsage]) -> Vec<PropAmmLegUsage> {
    legs.iter()
        .map(|leg| {
            if leg.pool_key.is_empty() || leg.token_in == leg.token_out {
                return leg.clone();
            }
            let scoped_key =
                pair_scoped_prop_amm_pool_key(&leg.pool_key, leg.token_in, leg.token_out);
            let write_conflict_resources = leg
                .write_conflict_resources
                .iter()
                .map(|wr| {
                    if wr.eq_ignore_ascii_case(&leg.pool_key) {
                        scoped_key.clone()
                    } else {
                        wr.clone()
                    }
                })
                .collect();
            PropAmmLegUsage {
                pool_key: scoped_key,
                token_in: leg.token_in,
                token_out: leg.token_out,
                write_conflict_resources,
            }
        })
        .collect()
}

/// Pair-scoped wrapper over [`PackCompatibilityLedger`] preserving every `U2` invariant while
/// allowing independent-oracle multi-pair PropAMM routers to pack across distinct sorted pairs:
/// - Public-pool `conflict_resources` (UniV2/V3/V4/Curve/Balancer/shared vaults) remain strictly
///   mutually exclusive and never collide with raw PropAMM router keys;
/// - Same-pair PropAMM legs share the identical pair-scoped key: opposite directions are strictly
///   rejected and same-direction sharing remains capped at [`MAX_SHARED_PROP_AMM_PACK`] (`= 3`);
/// - Any non-router shared write resource (`wr != pool_key`, e.g. shared liquidity vault) stays
///   un-scoped and strictly conflicts across distinct pairs/pools;
/// - Cumulative flashloan borrow caps remain enforced identically via `PackCompatibilityLedger`.
#[derive(Debug, Default)]
struct PairScopedPackLedger {
    inner: PackCompatibilityLedger,
    claimed_public: HashSet<String>,
    claimed_raw_prop_pools: HashSet<String>,
    claimed_non_self_prop_wrs: HashSet<String>,
}

impl PairScopedPackLedger {
    fn new() -> Self {
        Self::default()
    }

    fn can_admit(
        &self,
        public_conflict_resources: &[String],
        prop_amm_legs: &[PropAmmLegUsage],
        flashloan: Option<&FlashloanBorrowUsage>,
    ) -> bool {
        for r in public_conflict_resources {
            if !r.is_empty() && self.claimed_raw_prop_pools.contains(r.as_str()) {
                return false;
            }
        }
        for leg in prop_amm_legs {
            if leg.pool_key.is_empty() || leg.token_in == leg.token_out {
                return false;
            }
            if self.claimed_public.contains(leg.pool_key.as_str())
                || self.claimed_non_self_prop_wrs.contains(leg.pool_key.as_str())
            {
                return false;
            }
            for wr in &leg.write_conflict_resources {
                if !wr.is_empty()
                    && !wr.eq_ignore_ascii_case(&leg.pool_key)
                    && self.claimed_raw_prop_pools.contains(wr.as_str())
                {
                    return false;
                }
            }
        }
        let scoped_legs = scope_prop_amm_legs_by_pair(prop_amm_legs);
        self.inner
            .can_admit(public_conflict_resources, &scoped_legs, flashloan)
    }

    fn try_admit(
        &mut self,
        public_conflict_resources: &[String],
        prop_amm_legs: &[PropAmmLegUsage],
        flashloan: Option<&FlashloanBorrowUsage>,
    ) -> bool {
        if !self.can_admit(public_conflict_resources, prop_amm_legs, flashloan) {
            return false;
        }
        let scoped_legs = scope_prop_amm_legs_by_pair(prop_amm_legs);
        if !self
            .inner
            .try_admit(public_conflict_resources, &scoped_legs, flashloan)
        {
            return false;
        }
        for r in public_conflict_resources {
            if !r.is_empty() {
                self.claimed_public.insert(r.clone());
            }
        }
        for leg in prop_amm_legs {
            if !leg.pool_key.is_empty() {
                self.claimed_raw_prop_pools.insert(leg.pool_key.clone());
            }
            for wr in &leg.write_conflict_resources {
                if !wr.is_empty() && !wr.eq_ignore_ascii_case(&leg.pool_key) {
                    self.claimed_non_self_prop_wrs.insert(wr.clone());
                }
            }
        }
        true
    }
}

pub fn estimate_candidate_inner_gas(
    gas_used: &BigInt,
    pre_refund_inner_gas_used: Option<&BigInt>,
    standalone_tx_gas_measured: Option<bool>,
    execute_calldata_hex: &str,
) -> BigInt {
    let zero = BigInt::from(0u8);
    if let Some(pre) = pre_refund_inner_gas_used {
        if pre > &zero {
            return if standalone_tx_gas_measured.unwrap_or(false) {
                pre.clone()
            } else {
                pre + BigInt::from(BATCH_PROBE_COLD_INNER_ALLOWANCE)
            };
        }
    }
    let intrinsic = BigInt::from(compute_tx_intrinsic_gas(execute_calldata_hex));
    if standalone_tx_gas_measured.unwrap_or(false) {
        let net_exec = if gas_used > &intrinsic {
            gas_used - &intrinsic
        } else {
            gas_used.clone()
        };
        return (net_exec * BigInt::from(5u8) + BigInt::from(3u8)) / BigInt::from(4u8);
    }
    let base_tx = BigInt::from(21_000u64);
    if gas_used > &base_tx {
        gas_used - &base_tx
    } else {
        gas_used.clone()
    }
}

pub fn compute_child_subscript_gas_limit(inner_gas: &BigInt, is_primary: bool) -> u64 {
    let zero = BigInt::from(0u8);
    let min_sec = BigInt::from(MIN_SECONDARY_SUBSCRIPT_GAS_CAP);
    let safe_inner = if inner_gas > &zero {
        inner_gas
    } else {
        &min_sec
    };
    let padded = if is_primary {
        (safe_inner * BigInt::from(125u64)) / BigInt::from(100u64) + BigInt::from(35_000u64)
    } else {
        (safe_inner * BigInt::from(120u64)) / BigInt::from(100u64) + BigInt::from(25_000u64)
    };
    let floor = BigInt::from(if is_primary {
        MIN_PRIMARY_SUBSCRIPT_GAS_CAP
    } else {
        MIN_SECONDARY_SUBSCRIPT_GAS_CAP
    });
    let max_cap = BigInt::from(MAX_SUBSCRIPT_GAS_CAP);
    let clamped = if padded < floor {
        floor
    } else if padded > max_cap {
        max_cap
    } else {
        padded
    };
    u64::try_from(&clamped).unwrap_or(MAX_SUBSCRIPT_GAS_CAP)
}

fn encode_weth_profit_delta_guard_v4(min_profit: &BigInt, inner: &[u8]) -> Result<Vec<u8>, String> {
    if min_profit <= &BigInt::from(0u8) {
        return Err("Error: PROFIT_DELTA_GUARD minProfit must be positive".into());
    }
    if inner.is_empty() {
        return Err("Error: PROFIT_DELTA_GUARD innerScript empty".into());
    }
    let mp12 = bigint_to_be_fixed::<12>(min_profit)?;
    let mut out = Vec::with_capacity(33 + inner.len());
    out.push(BOTVM_PROFIT_DELTA_GUARD_OPCODE);
    out.extend_from_slice(&WETH_ADDR_BYTES);
    out.extend_from_slice(&mp12);
    out.extend_from_slice(inner);
    Ok(out)
}

pub fn ensure_child_weth_profit_delta_guard_with_min_profit(
    execute_calldata_hex: &str,
    min_profit: &BigInt,
) -> Result<Vec<u8>, String> {
    let orig_script = decode_botvm_execute_script(execute_calldata_hex)?;
    let inner = match unwrap_top_level_profit_delta_guard(&orig_script, Some(WETH_ADDRESS_HEX)) {
        Some(u) => u.inner_script,
        None => orig_script,
    };
    let one = BigInt::from(1u8);
    let max96 = BigInt::from(MAX_UINT96);
    let clamped = min_profit.clone().clamp(one, max96);
    encode_weth_profit_delta_guard_v4(&clamped, &inner)
}

pub fn ensure_child_weth_profit_delta_guard(execute_calldata_hex: &str) -> Result<Vec<u8>, String> {
    ensure_child_weth_profit_delta_guard_with_min_profit(execute_calldata_hex, &BigInt::from(1u8))
}

pub fn select_disjoint_weth_cycles(
    multi_cycle_packing_enabled: bool,
    v5_dynamic_sweep: bool,
    v4_try_subscripts: bool,
    candidates: &[PackableCycleCandidate],
    primary_cycle_index: Option<i64>,
) -> Option<Vec<PackableCycleCandidate>> {
    if !multi_cycle_packing_enabled
        || !v5_dynamic_sweep
        || !v4_try_subscripts
        || candidates.len() < 2
    {
        return None;
    }
    let zero = BigInt::from(0u8);
    let mut best_by_cycle: BTreeMap<i64, PackableCycleCandidate> = BTreeMap::new();
    for cand in candidates {
        if !cand.profit_token.eq_ignore_ascii_case(WETH_ADDRESS_LOWER)
            || cand.gross_profit_weth <= zero
            || cand.est_net_wei <= zero
            || (cand.conflict_resources.is_empty() && cand.prop_amm_legs.is_empty())
        {
            continue;
        }
        let replace = match best_by_cycle.get(&cand.cycle_index) {
            None => true,
            Some(prev) => {
                cand.est_net_wei > prev.est_net_wei
                    || (cand.est_net_wei == prev.est_net_wei
                        && cand.gross_profit_weth > prev.gross_profit_weth)
            }
        };
        if replace {
            best_by_cycle.insert(cand.cycle_index, cand.clone());
        }
    }
    if best_by_cycle.len() < 2 {
        return None;
    }

    let mut sorted: Vec<PackableCycleCandidate> = best_by_cycle.into_values().collect();
    sorted.sort_by(|a, b| {
        if let Some(prim) = primary_cycle_index {
            let a_is = a.cycle_index == prim;
            let b_is = b.cycle_index == prim;
            if a_is != b_is {
                return if a_is {
                    std::cmp::Ordering::Less
                } else {
                    std::cmp::Ordering::Greater
                };
            }
        }
        b.est_net_wei
            .cmp(&a.est_net_wei)
            .then_with(|| b.gross_profit_weth.cmp(&a.gross_profit_weth))
            .then_with(|| a.cycle_index.cmp(&b.cycle_index))
    });

    let primary = sorted.first()?.clone();
    if primary_cycle_index.is_some_and(|p| primary.cycle_index != p) {
        return None;
    }
    let max_total = BigInt::from(MAX_PACKED_TOTAL_INNER_GAS);
    let mut total_inner_gas = estimate_candidate_inner_gas(
        &primary.gas_used,
        primary.pre_refund_inner_gas_used.as_ref(),
        primary.standalone_tx_gas_measured,
        &primary.execute_calldata_hex,
    );
    if total_inner_gas <= zero || total_inner_gas > max_total {
        return None;
    }

    let mut ledger = PairScopedPackLedger::new();
    if !ledger.try_admit(
        &primary.conflict_resources,
        &primary.prop_amm_legs,
        primary.flashloan_borrow.as_ref(),
    ) {
        return None;
    }

    let mut selected = vec![primary];

    for cand in sorted.into_iter().skip(1) {
        if selected.len() >= MAX_PACKED_DISJOINT_CYCLES {
            break;
        }
        if !ledger.can_admit(
            &cand.conflict_resources,
            &cand.prop_amm_legs,
            cand.flashloan_borrow.as_ref(),
        ) {
            continue;
        }
        let cand_inner_gas = estimate_candidate_inner_gas(
            &cand.gas_used,
            cand.pre_refund_inner_gas_used.as_ref(),
            cand.standalone_tx_gas_measured,
            &cand.execute_calldata_hex,
        );
        if cand_inner_gas <= zero || (&total_inner_gas + &cand_inner_gas) > max_total {
            continue;
        }
        if !ledger.try_admit(
            &cand.conflict_resources,
            &cand.prop_amm_legs,
            cand.flashloan_borrow.as_ref(),
        ) {
            continue;
        }
        total_inner_gas += cand_inner_gas;
        selected.push(cand);
    }

    (selected.len() >= 2).then_some(selected)
}

pub fn build_packed_multi_cycle_payload(
    selected: &[PackableCycleCandidate],
    prefer_raw_entry: bool,
) -> Result<PackedMultiCyclePayload, String> {
    build_packed_multi_cycle_payload_with_base_fee(selected, prefer_raw_entry, None)
}

pub fn build_packed_multi_cycle_payload_with_base_fee(
    selected: &[PackableCycleCandidate],
    prefer_raw_entry: bool,
    next_base_fee_wei: Option<&BigInt>,
) -> Result<PackedMultiCyclePayload, String> {
    if selected.len() < 2 {
        return Err("Error: buildPackedMultiCyclePayload requires >= 2 disjoint cycles".into());
    }
    let zero = BigInt::from(0u8);
    let one = BigInt::from(1u8);
    let mut children = Vec::with_capacity(selected.len());
    let mut merged_edge_ids = Vec::new();
    let mut seen_edges = HashSet::new();
    let mut total_amount_in_weth = zero.clone();
    let mut secondary_extra_oog_burn = zero.clone();

    for (i, cand) in selected.iter().enumerate() {
        let estimated_inner_gas = estimate_candidate_inner_gas(
            &cand.gas_used,
            cand.pre_refund_inner_gas_used.as_ref(),
            cand.standalone_tx_gas_measured,
            &cand.execute_calldata_hex,
        );
        let gas_limit = compute_child_subscript_gas_limit(&estimated_inner_gas, i == 0);
        let script = match next_base_fee_wei {
            Some(bf) if bf > &zero && estimated_inner_gas > zero => {
                let floor_gas = ((&estimated_inner_gas
                    * BigInt::from(CHILD_0X15_WARM_GAS_FLOOR_PCT))
                    / BigInt::from(100u64))
                .max(one.clone());
                let child_min_profit = (floor_gas * bf).max(one.clone());
                ensure_child_weth_profit_delta_guard_with_min_profit(
                    &cand.execute_calldata_hex,
                    &child_min_profit,
                )?
            }
            _ => ensure_child_weth_profit_delta_guard(&cand.execute_calldata_hex)?,
        };
        total_amount_in_weth += &cand.amount_in_weth;
        if i > 0 {
            let cap_big = BigInt::from(gas_limit);
            if cap_big > estimated_inner_gas {
                secondary_extra_oog_burn += cap_big - &estimated_inner_gas;
            }
        }
        for eid in &cand.edge_ids {
            if seen_edges.insert(eid.clone()) {
                merged_edge_ids.push(eid.clone());
            }
        }
        children.push(PackedSubscriptChild {
            gas_limit,
            script,
            estimated_inner_gas,
        });
    }

    let mut try_inner = Vec::new();
    try_inner.push(BOTVM_TRY_SUBSCRIPT_OPCODE);
    for ch in &children {
        if ch.gas_limit == 0 || ch.script.is_empty() {
            return Err("Error: TRY_SUBSCRIPT needs positive gas and a nonempty script".into());
        }
        let gl3 = uint24_to_bytes(ch.gas_limit as usize)?;
        let sl3 = uint24_to_bytes(ch.script.len())?;
        try_inner.extend_from_slice(&gl3);
        try_inner.extend_from_slice(&sl3);
        try_inner.extend_from_slice(&ch.script);
    }
    let packed_script = encode_weth_profit_delta_guard_v4(&BigInt::from(1u8), &try_inner)?;
    let packed_script_hex = format!("0x{}", hex::encode(&packed_script));
    let packed_execute_calldata_hex = if prefer_raw_entry {
        build_raw_execute_calldata_hex(&packed_script)
    } else {
        build_execute_calldata_hex(&packed_script)
    };

    Ok(PackedMultiCyclePayload {
        selected: selected.to_vec(),
        children,
        packed_script,
        packed_script_hex,
        packed_execute_calldata_hex,
        merged_edge_ids,
        total_amount_in_weth,
        secondary_extra_oog_burn,
    })
}

#[derive(Debug, Clone)]
pub struct EvaluatePackedMultiCycleInput {
    pub payload: PackedMultiCyclePayload,
    pub packed_gross_weth: BigInt,
    pub packed_billed_tx_gas: BigInt,
    pub packed_pre_refund_inner_gas: Option<BigInt>,
    pub pre_weth_balance: Option<BigInt>,
    pub primary_single_bid_wei: BigInt,
    pub primary_single_net_wei: BigInt,
    pub next_base_fee: BigInt,
    pub min_net_profit_wei: BigInt,
    pub bribe_bps: BigInt,
    pub wallet_balance: BigInt,
    pub wallet_floor_wei: Option<BigInt>,
    pub executor_address: String,
    pub owner_address: String,
    pub native_sweep_supported: bool,
    pub fast_v3_sweep_supported: bool,
    pub use_raw_entry: Option<bool>,
    pub primary_single_input: Option<WethPaymentInput>,
}

#[derive(Debug, Clone)]
pub struct EvaluatedPackedMultiCycleResult {
    pub payload: PackedMultiCyclePayload,
    pub decision: SettledExecutionDecision,
    pub weth_payment: WethPaymentPlan,
    pub sweep_calldata_hex: String,
    pub sweep_mode: WethSweepEncodingMode,
    pub safe_packed_raw_swap_gas: BigInt,
    pub secondary_evaporable_refund: BigInt,
    pub resolved_pre_refund_inner_gas: BigInt,
}

pub fn passes_gate2_pre_revm_lower_bound(
    payload: &PackedMultiCyclePayload,
    next_base_fee: &BigInt,
    min_net_profit_wei: &BigInt,
) -> bool {
    let zero = BigInt::from(0u8);
    let one = BigInt::from(1u8);
    if next_base_fee <= &zero
        || payload.selected.len() < 2
        || payload.selected.len() != payload.children.len()
    {
        return false;
    }
    let profile = compute_packed_0x17_dynamic_gas_profile(&payload.packed_execute_calldata_hex, None);
    let eff_floor_wei = BigInt::from(profile.base_billed_gas) * next_base_fee;
    let eff_min_net = if min_net_profit_wei > &zero {
        min_net_profit_wei.clone()
    } else {
        one.clone()
    };
    let req_dist = &eff_min_net + &one;

    // Gate 2 pre-REVM exact necessary condition:
    // - Primary `c0` (`i == 0`): strict worst-case OOG burn of ALL sibling secondaries so Primary
    //   ALWAYS survives on-chain `0x17` even if every secondary hits its subscript gas cap.
    // - Secondary `c_i` (`i >= 1`): strict standalone `0x17` viability + realistic early-revert
    //   survival for compact siblings (exempting heavy heterogeneous primaries covered by atomic
    //   `0x17` zero-loss revert + `C14.1 ②b` standalone `slot1`).
    for (i, cand) in payload.selected.iter().enumerate() {
        let Some(required_inner_i) = (if i == 0 {
            compute_child_worst_case_inner_alone(payload, 0, None)
        } else {
            compute_secondary_gate2_required_inner(payload, i)
        }) else {
            return false;
        };
        let required_0x17_gas_i = compute_packed_0x17_effective_gas(&profile, &required_inner_i);
        let dyn_cost_wei = &required_0x17_gas_i * next_base_fee;
        let eff_cost_wei = if dyn_cost_wei > eff_floor_wei {
            dyn_cost_wei
        } else {
            eff_floor_wei.clone()
        };
        let min_required_gross = eff_cost_wei + &req_dist;
        if cand.gross_profit_weth < min_required_gross {
            return false;
        }
    }
    true
}

pub fn evaluate_packed_multi_cycle_settlement(
    input: &EvaluatePackedMultiCycleInput,
) -> Result<Option<EvaluatedPackedMultiCycleResult>, String> {
    let zero = BigInt::from(0u8);
    if input.packed_gross_weth <= zero
        || input.packed_billed_tx_gas <= zero
        || input.next_base_fee <= zero
        || input.payload.selected.len() < 2
        || input.payload.selected.len() != input.payload.children.len()
    {
        return Ok(None);
    }
    let Some(primary) = input.payload.selected.first() else {
        return Ok(None);
    };
    if input.packed_gross_weth <= primary.gross_profit_weth {
        return Ok(None);
    }

    let packed_intrinsic_gas = BigInt::from(compute_tx_intrinsic_gas(
        &input.payload.packed_execute_calldata_hex,
    ));
    let per_disp = BigInt::from(PER_SUBSCRIPT_DISPATCH_OVERHEAD);
    let fallback_child_inner_sum = input
        .payload
        .children
        .iter()
        .fold(zero.clone(), |acc, ch| acc + &ch.estimated_inner_gas)
        + BigInt::from(input.payload.children.len() as u64) * &per_disp;

    let eip3529_upper =
        (&input.packed_billed_tx_gas * BigInt::from(5u8) + BigInt::from(3u8)) / BigInt::from(4u8);
    let max_exec_from_billed = if eip3529_upper > packed_intrinsic_gas {
        &eip3529_upper - &packed_intrinsic_gas
    } else {
        zero.clone()
    };
    let resolved_pre_refund_inner_gas = match &input.packed_pre_refund_inner_gas {
        Some(v) if v > &zero => v.clone(),
        _ => {
            if fallback_child_inner_sum > max_exec_from_billed {
                fallback_child_inner_sum
            } else {
                max_exec_from_billed
            }
        }
    };

    let packed_pre_refund_tx_gas = &packed_intrinsic_gas + &resolved_pre_refund_inner_gas;
    let joint_realized_refund = if packed_pre_refund_tx_gas > input.packed_billed_tx_gas {
        &packed_pre_refund_tx_gas - &input.packed_billed_tx_gas
    } else {
        zero.clone()
    };

    let mut primary_refund = zero.clone();
    if primary.standalone_tx_gas_measured.unwrap_or(false) {
        if let Some(ref pre_ref) = primary.pre_refund_inner_gas_used {
            if pre_ref > &zero {
                let p_pre =
                    BigInt::from(compute_tx_intrinsic_gas(&primary.execute_calldata_hex)) + pre_ref;
                if p_pre > primary.gas_used {
                    primary_refund = p_pre - &primary.gas_used;
                }
            }
        }
    }

    // Dynamic `0x17` profile: `base_billed_gas = max(outer_0x17_gas, floor7623_0x17_upper)`,
    // `expected_inner_gas = base_billed_gas - outer_0x17_gas`, `gas_budget_floor_wei = base_billed_gas * next_base_fee`.
    // Eliminates the locked full-pack floor tax on surviving single cycles while guaranteeing
    // `effectiveGasUnits(innerUsed) == max(floor7623_0x17_upper, outer_0x17_gas + innerUsed) >= actual_tx_gas`
    // under every survival subset (including 100% EIP-3529 refund evaporation).
    let profile = compute_packed_0x17_dynamic_gas_profile(
        &input.payload.packed_execute_calldata_hex,
        input.use_raw_entry,
    );
    let packed_0x17_floor_wei = BigInt::from(profile.base_billed_gas) * &input.next_base_fee;

    // Compute:
    // 1. Gate 1 worst-case OOG inner gas across EVERY child `i = 0..k-1` so outer `gasLimit`
    //    ALWAYS retains `1.3x` OOG headroom even if any heavy sibling burns its full subscript cap;
    // 2. Gate 2 required survival inner & 0x17 gas:
    //    - Primary `c0` (`i == 0`): strict worst-case OOG of all secondary children;
    //    - Secondary `c_i` (`i >= 1`): strict standalone viability + realistic early-revert
    //      survival for compact siblings (admitting heterogeneous packs like `26737452`).
    let mut required_inner_per_child: Vec<BigInt> =
        Vec::with_capacity(input.payload.selected.len());
    let mut child_survivals: Vec<ChildStandaloneSurvivalConstraint> =
        Vec::with_capacity(input.payload.selected.len());
    let mut max_worst_inner_alone = zero.clone();
    for (i, cand) in input.payload.selected.iter().enumerate() {
        let Some(worst_inner_alone_i) = compute_child_worst_case_inner_alone(
            &input.payload,
            i,
            Some(&resolved_pre_refund_inner_gas),
        ) else {
            return Ok(None);
        };
        if worst_inner_alone_i > max_worst_inner_alone {
            max_worst_inner_alone = worst_inner_alone_i.clone();
        }
        let required_inner_i = if i == 0 {
            worst_inner_alone_i
        } else {
            let Some(sec_req) = compute_secondary_gate2_required_inner(&input.payload, i) else {
                return Ok(None);
            };
            sec_req
        };
        let required_0x17_gas_i = compute_packed_0x17_effective_gas(&profile, &required_inner_i);
        required_inner_per_child.push(required_inner_i);
        child_survivals.push(ChildStandaloneSurvivalConstraint {
            cycle_index: cand.cycle_index,
            gross_profit_weth: cand.gross_profit_weth.clone(),
            worst_alone_gas_units: required_0x17_gas_i,
        });
    }

    // Gate 1: EIP-3529 refund evaporation + 1.3x outer gasLimit OOG headroom across ALL survival
    // subsets (primary-alone OR any secondary-alone) + full-pack `0x17` conservative alignment.
    let secondary_evaporable_refund = if joint_realized_refund > primary_refund {
        &joint_realized_refund - &primary_refund
    } else {
        zero.clone()
    };
    let base_safe_raw_swap_gas = &input.packed_billed_tx_gas + &secondary_evaporable_refund;
    let post_hook = BigInt::from(WORST_CASE_0X17_POST_HOOK_GAS);
    let worst_oog_outer = &packed_intrinsic_gas + &max_worst_inner_alone + &post_hook;
    let oog_safe_total_floor =
        (&worst_oog_outer * BigInt::from(10u8) + BigInt::from(12u8)) / BigInt::from(13u8);
    let dyn_overhead = BigInt::from(DYNAMIC_WETH_SWEEP_GAS_OVERHEAD);
    let min_raw_for_oog = if oog_safe_total_floor > dyn_overhead {
        &oog_safe_total_floor - &dyn_overhead
    } else {
        zero.clone()
    };
    let full_0x17_effective_gas =
        compute_packed_0x17_effective_gas(&profile, &resolved_pre_refund_inner_gas);
    let min_raw_for_0x17_full = if full_0x17_effective_gas > dyn_overhead {
        &full_0x17_effective_gas - &dyn_overhead
    } else {
        zero.clone()
    };
    let mut safe_packed_raw_swap_gas = if base_safe_raw_swap_gas >= min_raw_for_oog {
        base_safe_raw_swap_gas
    } else {
        min_raw_for_oog
    };
    if min_raw_for_0x17_full > safe_packed_raw_swap_gas {
        safe_packed_raw_swap_gas = min_raw_for_0x17_full;
    }

    // Gate 2: Primary `c0` (`i == 0`) must survive full worst-case OOG burn of ALL sibling
    // secondaries, and every Secondary `c_i` (`i >= 1`) must pass strict standalone viability plus
    // realistic early-revert survival for compact siblings (and >= `gas_budget_floor_wei + req_dist`).
    let req_dist = dynamic_0x17_min_distributable_wei(&input.min_net_profit_wei, &input.bribe_bps);
    for child in &child_survivals {
        let dyn_cost_wei = &child.worst_alone_gas_units * &input.next_base_fee;
        let eff_cost_wei = if dyn_cost_wei > packed_0x17_floor_wei {
            dyn_cost_wei
        } else {
            packed_0x17_floor_wei.clone()
        };
        let min_child_required_gross = eff_cost_wei + &req_dist;
        if child.gross_profit_weth < min_child_required_gross {
            return Ok(None);
        }
    }

    let worst_primary_alone_gas_units = child_survivals
        .first()
        .map(|c| c.worst_alone_gas_units.clone())
        .unwrap_or_else(|| full_0x17_effective_gas.clone());

    let settle_inp = ExecutionPaymentInput {
        profit_token: WETH_ADDRESS_HEX.into(),
        weth_input: WethPaymentInput {
            raw_swap_gas_used: safe_packed_raw_swap_gas.clone(),
            next_base_fee: input.next_base_fee.clone(),
            gross_profit_weth: input.packed_gross_weth.clone(),
            simulated_profit_weth: None,
            min_net_profit_wei: input.min_net_profit_wei.clone(),
            bribe_bps: input.bribe_bps.clone(),
            wallet_balance: input.wallet_balance.clone(),
            wallet_floor_wei: input.wallet_floor_wei.clone(),
            pre_weth_balance: input.pre_weth_balance.clone(),
            execute_calldata_hex: input.payload.packed_execute_calldata_hex.clone(),
            native_sweep_supported: input.native_sweep_supported,
            fast_v3_sweep_supported: input.fast_v3_sweep_supported,
            dynamic_share_sweep_supported: Some(true),
            prefer_dynamic_share_sweep: Some(true),
            pre_refund_inner_gas_used: Some(resolved_pre_refund_inner_gas.clone()),
            share_bps: None,
            allow_priority_fee_auto_select: Some(false),
            use_raw_entry: input.use_raw_entry,
            require_dynamic_share_sweep: Some(true),
            multi_cycle_survival: Some(MultiCycleSurvivalConstraint {
                primary_gross_profit_weth: primary.gross_profit_weth.clone(),
                worst_primary_alone_gas_units,
                primary_single_input: input.primary_single_input.clone().map(Box::new),
                child_survivals,
                packed_0x17_override: Some(PackedDynamic0x17Override {
                    gas_budget_floor_wei: packed_0x17_floor_wei,
                    base_billed_gas: BigInt::from(profile.base_billed_gas),
                    expected_inner_gas: BigInt::from(profile.expected_inner_gas),
                }),
            }),
        },
    };
    let Some(decision) = settle_verified_execution(&settle_inp)? else {
        return Ok(None);
    };
    let Some(weth_payment) = decision.weth_payment.clone() else {
        return Ok(None);
    };
    let Some(ref dyn_params) = weth_payment.selection.dynamic_share_sweep else {
        return Ok(None);
    };

    // Defense-in-depth: explicitly verify exact on-chain `0x17` survival for Primary `c0` under
    // worst-case secondary OOG burn + early revert, and for every Secondary `c_i` under its
    // Gate 2 required survival bound + standalone early-revert execution!
    for ((cand, child_payload), required_inner_i) in input
        .payload
        .selected
        .iter()
        .zip(input.payload.children.iter())
        .zip(required_inner_per_child.iter())
    {
        if evaluate_dynamic_0x17_onchain_payout(
            dyn_params,
            &cand.gross_profit_weth,
            &input.next_base_fee,
            required_inner_i,
        )
        .is_none()
        {
            return Ok(None);
        }
        let early_revert_inner_i = &child_payload.estimated_inner_gas + &per_disp;
        if evaluate_dynamic_0x17_onchain_payout(
            dyn_params,
            &cand.gross_profit_weth,
            &input.next_base_fee,
            &early_revert_inner_i,
        )
        .is_none()
        {
            return Ok(None);
        }
    }

    // Gate 3: Strict Pareto dominance.
    if decision.coinbase_bid_wei <= input.primary_single_bid_wei
        || decision.expected_net_profit_wei < input.primary_single_net_wei
    {
        return Ok(None);
    }

    let sweep = encode_weth_payment(&weth_payment, &input.executor_address, &input.owner_address)?;
    if sweep.mode != WethSweepEncodingMode::V5Dynamic0x17 {
        return Ok(None);
    }

    Ok(Some(EvaluatedPackedMultiCycleResult {
        payload: input.payload.clone(),
        decision,
        weth_payment,
        sweep_calldata_hex: sweep.calldata_hex,
        sweep_mode: sweep.mode,
        safe_packed_raw_swap_gas,
        secondary_evaporable_refund,
        resolved_pre_refund_inner_gas,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pack_disjoint_and_gate2_survival_guard() {
        let cd = build_raw_execute_calldata_hex(&[0x04, 0x05]);
        let c1 = PackableCycleCandidate {
            cycle_index: 0,
            edge_ids: vec!["e1".into(), "e2".into()],
            conflict_resources: vec!["pool:a".into()],
            prop_amm_legs: Vec::new(),
            flashloan_borrow: None,
            profit_token: WETH_ADDRESS_HEX.into(),
            amount_in_weth: BigInt::from(10u64).pow(18),
            gross_profit_weth: BigInt::from(500_000_000_000_000u64),
            est_net_wei: BigInt::from(400_000_000_000_000u64),
            gas_used: BigInt::from(300_000u64),
            pre_refund_inner_gas_used: Some(BigInt::from(280_000u64)),
            standalone_tx_gas_measured: Some(true),
            execute_calldata_hex: cd.clone(),
        };
        let c2 = PackableCycleCandidate {
            cycle_index: 1,
            edge_ids: vec!["e3".into(), "e4".into()],
            conflict_resources: vec!["pool:b".into()],
            prop_amm_legs: Vec::new(),
            flashloan_borrow: None,
            profit_token: WETH_ADDRESS_HEX.into(),
            amount_in_weth: BigInt::from(10u64).pow(18),
            gross_profit_weth: BigInt::from(350_000_000_000_000u64),
            est_net_wei: BigInt::from(280_000_000_000_000u64),
            gas_used: BigInt::from(250_000u64),
            pre_refund_inner_gas_used: Some(BigInt::from(230_000u64)),
            standalone_tx_gas_measured: Some(true),
            execute_calldata_hex: cd,
        };
        let sel = select_disjoint_weth_cycles(true, true, true, &[c1.clone(), c2.clone()], Some(0))
            .expect("2 disjoint cycles");
        let payload = build_packed_multi_cycle_payload(&sel, true).expect("packed 0x16");
        assert_eq!(payload.packed_script[0], BOTVM_PROFIT_DELTA_GUARD_OPCODE);
        assert_eq!(payload.packed_script[33], BOTVM_TRY_SUBSCRIPT_OPCODE);
    }

    #[test]
    fn u2_shared_prop_amm_direction_cap3_public_conflict_and_flashloan_cap() {
        use alloy_primitives::{address, U256};

        let weth = address!("c02aaa39b223fe8d0a0e5c4f27ead9083c756cc2");
        let usdc = address!("a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48");
        let cd = build_raw_execute_calldata_hex(&[0x04, 0x05]);

        let prop_fwd = PropAmmLegUsage {
            pool_key: "prop:metric-1".into(),
            token_in: usdc,
            token_out: weth,
            write_conflict_resources: vec!["prop:metric-1".into(), "vault:metric-1".into()],
        };
        let prop_rev = PropAmmLegUsage {
            pool_key: "prop:metric-1".into(),
            token_in: weth,
            token_out: usdc,
            write_conflict_resources: vec!["prop:metric-1".into(), "vault:metric-1".into()],
        };

        let mk = |idx: i64,
                  pub_res: &[&str],
                  prop_legs: Vec<PropAmmLegUsage>,
                  fl_borrow: Option<FlashloanBorrowUsage>,
                  gross_eth_milli: u64| PackableCycleCandidate {
            cycle_index: idx,
            edge_ids: vec![format!("pub-{idx}"), "prop-leg".into()],
            conflict_resources: pub_res.iter().map(|s| (*s).to_string()).collect(),
            prop_amm_legs: prop_legs,
            flashloan_borrow: fl_borrow,
            profit_token: WETH_ADDRESS_HEX.into(),
            amount_in_weth: BigInt::from(10u64).pow(18),
            gross_profit_weth: BigInt::from(gross_eth_milli) * BigInt::from(10u64).pow(15),
            est_net_wei: BigInt::from(gross_eth_milli.saturating_sub(2))
                * BigInt::from(10u64).pow(15),
            gas_used: BigInt::from(180_000u64),
            pre_refund_inner_gas_used: Some(BigInt::from(160_000u64)),
            standalone_tx_gas_measured: Some(true),
            execute_calldata_hex: cd.clone(),
        };

        // Up to MAX_SHARED_PROP_AMM_PACK (=7) same-direction PropAMM cycles pack cleanly;
        // 8th cycle, opposite direction, and shared public pool rejected!
        let cands = vec![
            mk(0, &["univ3:a"], vec![prop_fwd.clone()], None, 50),
            mk(1, &["univ3:a"], vec![prop_fwd.clone()], None, 48), // shared public pool -> reject
            mk(2, &["univ4:b"], vec![prop_rev], None, 47),         // opposite PropAMM dir -> reject
            mk(3, &["univ4:b"], vec![prop_fwd.clone()], None, 40), // 2nd same-dir -> accept
            mk(4, &["sushi:c"], vec![prop_fwd.clone()], None, 35), // 3rd same-dir -> accept
            mk(5, &["curve:d"], vec![prop_fwd.clone()], None, 30), // 4th same-dir -> accept
            mk(6, &["bal:e"], vec![prop_fwd.clone()], None, 28),   // 5th same-dir -> accept
            mk(7, &["ekubo:f"], vec![prop_fwd.clone()], None, 26), // 6th same-dir -> accept
            mk(8, &["mave:g"], vec![prop_fwd.clone()], None, 24),  // 7th same-dir -> accept
            mk(9, &["fluid:h"], vec![prop_fwd.clone()], None, 22), // 8th same-dir -> reject (>7)
        ];
        let sel = select_disjoint_weth_cycles(true, true, true, &cands, Some(0))
            .expect("7-cycle same-dir PropAMM pack");
        let idxs: Vec<i64> = sel.iter().map(|c| c.cycle_index).collect();
        assert_eq!(idxs, vec![0, 3, 4, 5, 6, 7, 8]);
        assert_eq!(sel.len(), MAX_SHARED_PROP_AMM_PACK);

        // Cumulative shared flashloan borrow cap: 60 + 40 = 100 PASS; + 10 = 110 > 100 REJECT!
        let eth = U256::from(1_000_000_000_000_000_000u128);
        let cap = U256::from(100u128) * eth;
        let fl = |amt: u128| {
            Some(FlashloanBorrowUsage {
                provider_key: "morpho-flash:morpho-v1".into(),
                borrow_token: weth,
                borrow_amount_in: U256::from(amt) * eth,
                available_borrow_cap: Some(cap),
            })
        };
        let fl_cands = vec![
            mk(0, &["univ3:a"], vec![prop_fwd.clone()], fl(60), 50),
            mk(1, &["univ4:b"], vec![prop_fwd.clone()], fl(40), 40),
            mk(2, &["sushi:c"], vec![prop_fwd], fl(10), 35), // 60+40+10 = 110 > 100 -> reject!
        ];
        let sel_fl = select_disjoint_weth_cycles(true, true, true, &fl_cands, Some(0))
            .expect("2-cycle within cap");
        let fl_idxs: Vec<i64> = sel_fl.iter().map(|c| c.cycle_index).collect();
        assert_eq!(fl_idxs, vec![0, 1]);

        // Gate 2 pre-REVM lower bound must pass at 10 gwei (ample primary profit) and reject at 300 gwei!
        let payload = build_packed_multi_cycle_payload(&sel_fl, true).expect("payload");
        assert!(passes_gate2_pre_revm_lower_bound(
            &payload,
            &BigInt::from(10_000_000_000u64),
            &BigInt::from(1_000_000_000_000u64),
        ));
        assert!(!passes_gate2_pre_revm_lower_bound(
            &payload,
            &BigInt::from(300_000_000_000u64),
            &BigInt::from(1_000_000_000_000u64),
        ));
    }

    #[test]
    fn c14_1_pack_gate2_rejects_secondary_standalone_min_profit_revert() {
        // Reproduce CL-26735302 CF-3C exact numbers:
        // - base_fee = 0.1 gwei (100_000_000 wei/gas)
        // - min_net_profit_wei = 1.00 µE (1_000_000_000_000 wei)
        // - Primary c0: 80.00 µE, 190k gas (165k inner -> gas_limit = 241_250)
        // - Weak Secondary c1: 31.65 µE, 180k gas (155k inner -> gas_limit = 211_000)
        //   c1 is individually profitable (~10 µE net standalone), AND Primary c0 easily survives
        //   c1's worst-case OOG (~46 µE + 1 µE < 80 µE), so the old primary-only Gate 2 accepted
        //   [c0, c1]! However, if c0 fails and only c1 survives under worst-case c0 OOG (~47.5 µE),
        //   c1's 31.65 µE reverts `"min profit"` inside deployed BotVM v5 0x17!
        // - Safe Secondary c2: 60.00 µE, 180k gas (155k inner -> survives even worst-case c0 OOG!)
        let cd = build_raw_execute_calldata_hex(&[0x04, 0x05]);
        let bf = BigInt::from(100_000_000u64); // 0.1 gwei
        let min_net = BigInt::from(1_000_000_000_000u64); // 1.00 µE
        let ueth = |hundredths_micro_eth: u64| BigInt::from(hundredths_micro_eth) * BigInt::from(10_000_000_000u64);

        let c0 = PackableCycleCandidate {
            cycle_index: 0,
            edge_ids: vec!["e0".into()],
            conflict_resources: vec!["pool:primary".into()],
            prop_amm_legs: Vec::new(),
            flashloan_borrow: None,
            profit_token: WETH_ADDRESS_HEX.into(),
            amount_in_weth: BigInt::from(10u64).pow(18),
            gross_profit_weth: ueth(8_000), // 80.00 µE
            est_net_wei: ueth(6_100),
            gas_used: BigInt::from(190_000u64),
            pre_refund_inner_gas_used: Some(BigInt::from(165_000u64)),
            standalone_tx_gas_measured: Some(true),
            execute_calldata_hex: cd.clone(),
        };
        let c1_unsafe = PackableCycleCandidate {
            cycle_index: 1,
            edge_ids: vec!["e1".into()],
            conflict_resources: vec!["pool:sec-weak".into()],
            prop_amm_legs: Vec::new(),
            flashloan_borrow: None,
            profit_token: WETH_ADDRESS_HEX.into(),
            amount_in_weth: BigInt::from(10u64).pow(18),
            gross_profit_weth: ueth(3_165), // 31.65 µE (exact CL-26735302!)
            est_net_wei: ueth(1_365),
            gas_used: BigInt::from(180_000u64),
            pre_refund_inner_gas_used: Some(BigInt::from(155_000u64)),
            standalone_tx_gas_measured: Some(true),
            execute_calldata_hex: cd.clone(),
        };
        let c2_safe = PackableCycleCandidate {
            cycle_index: 2,
            edge_ids: vec!["e2".into()],
            conflict_resources: vec!["pool:sec-safe".into()],
            prop_amm_legs: Vec::new(),
            flashloan_borrow: None,
            profit_token: WETH_ADDRESS_HEX.into(),
            amount_in_weth: BigInt::from(10u64).pow(18),
            gross_profit_weth: ueth(6_000), // 60.00 µE (survives worst-case c0 OOG!)
            est_net_wei: ueth(4_200),
            gas_used: BigInt::from(180_000u64),
            pre_refund_inner_gas_used: Some(BigInt::from(155_000u64)),
            standalone_tx_gas_measured: Some(true),
            execute_calldata_hex: cd,
        };

        // 1. Unsafe secondary c1 (31.65 µE) MUST be rejected by BOTH Gate 2 pre-check AND full evaluator!
        let payload_unsafe =
            build_packed_multi_cycle_payload(&[c0.clone(), c1_unsafe.clone()], true)
                .expect("payload unsafe");
        assert!(
            !passes_gate2_pre_revm_lower_bound(&payload_unsafe, &bf, &min_net),
            "Gate 2 pre-REVM check MUST reject secondary c1 (31.65 µE) that cannot survive alone under c0 OOG!"
        );
        let eval_unsafe = evaluate_packed_multi_cycle_settlement(&EvaluatePackedMultiCycleInput {
            payload: payload_unsafe,
            packed_gross_weth: ueth(11_165), // 80.00 + 31.65 µE
            packed_billed_tx_gas: BigInt::from(370_000u64),
            packed_pre_refund_inner_gas: Some(BigInt::from(345_000u64)),
            pre_weth_balance: Some(BigInt::from(0u8)),
            primary_single_bid_wei: ueth(5_750),
            primary_single_net_wei: min_net.clone(),
            next_base_fee: bf.clone(),
            min_net_profit_wei: min_net.clone(),
            bribe_bps: BigInt::from(9_900u64),
            wallet_balance: BigInt::from(10_000_000_000_000_000_000u128),
            wallet_floor_wei: None,
            executor_address: "0xc02fc3e648d963f146f60bceb3c5a5488eb333e9".into(),
            owner_address: "0xb8578b6de173c8554ff0390db5a7effa567dda3c".into(),
            native_sweep_supported: true,
            fast_v3_sweep_supported: true,
            use_raw_entry: Some(true),
            primary_single_input: None,
        })
        .expect("eval unsafe ok");
        assert!(
            eval_unsafe.is_none(),
            "evaluate_packed_multi_cycle_settlement MUST reject CL-26735302 secondary 31.65 µE!"
        );

        // 2. Safe secondary c2 (60.00 µE) MUST PASS Gate 2 AND survive on-chain 0x17 under ALL
        //    survival subsets (full pack, c0 alone early-revert/OOG, c2 alone early-revert/OOG)!
        let payload_safe =
            build_packed_multi_cycle_payload(&[c0.clone(), c2_safe.clone()], true)
                .expect("payload safe");
        assert!(passes_gate2_pre_revm_lower_bound(&payload_safe, &bf, &min_net));
        let eval_safe = evaluate_packed_multi_cycle_settlement(&EvaluatePackedMultiCycleInput {
            payload: payload_safe.clone(),
            packed_gross_weth: ueth(14_000), // 80.00 + 60.00 µE
            packed_billed_tx_gas: BigInt::from(370_000u64),
            packed_pre_refund_inner_gas: Some(BigInt::from(345_000u64)),
            pre_weth_balance: Some(BigInt::from(0u8)),
            primary_single_bid_wei: ueth(5_750),
            primary_single_net_wei: min_net.clone(),
            next_base_fee: bf.clone(),
            min_net_profit_wei: min_net.clone(),
            bribe_bps: BigInt::from(9_900u64),
            wallet_balance: BigInt::from(10_000_000_000_000_000_000u128),
            wallet_floor_wei: None,
            executor_address: "0xc02fc3e648d963f146f60bceb3c5a5488eb333e9".into(),
            owner_address: "0xb8578b6de173c8554ff0390db5a7effa567dda3c".into(),
            native_sweep_supported: true,
            fast_v3_sweep_supported: true,
            use_raw_entry: Some(true),
            primary_single_input: None,
        })
        .expect("eval safe ok")
        .expect("safe secondary 60 µE MUST pack cleanly");

        let dyn_params = eval_safe
            .weth_payment
            .selection
            .dynamic_share_sweep
            .as_ref()
            .expect("0x17 params");
        let worst_c2_alone = compute_child_worst_case_inner_alone(
            &payload_safe,
            1,
            Some(&BigInt::from(345_000u64)),
        )
        .expect("worst c2 inner");
        let (bid_c2_oog, owner_c2_oog) = evaluate_dynamic_0x17_onchain_payout(
            dyn_params,
            &c2_safe.gross_profit_weth,
            &bf,
            &worst_c2_alone,
        )
        .expect("safe secondary c2 MUST survive 0x17 even under worst-case c0 OOG");
        let profile = compute_packed_0x17_dynamic_gas_profile(
            &payload_safe.packed_execute_calldata_hex,
            Some(true),
        );
        let max_tx_gas_c2_oog = compute_packed_0x17_effective_gas(&profile, &worst_c2_alone);
        assert!(bid_c2_oog > BigInt::from(0u8));
        assert!(
            owner_c2_oog >= &max_tx_gas_c2_oog * &bf + &min_net,
            "zero-loss violated for secondary-only OOG survival"
        );

        // 3. Adding unsafe c1 as 3rd child onto safe [c0, c2_safe] MUST also be rejected!
        let payload_3_poisoned =
            build_packed_multi_cycle_payload(&[c0, c2_safe, c1_unsafe], true)
                .expect("3-cycle payload");
        assert!(
            !passes_gate2_pre_revm_lower_bound(&payload_3_poisoned, &bf, &min_net),
            "3rd child c1 (31.65 µE) failing Gate 2 MUST be rejected instead of poisoning [c0, c2_safe]!"
        );
    }

    #[test]
    fn c14_1_pack_floor_does_not_tax_surviving_primary() {
        // Two hefty disjoint cycles at 0.2 gwei base fee (each ~220k gas => ~44 µE per cycle,
        // right in the -23..-64 µETH silent bid tax range when gas_budget_floor_wei / base_billed_gas
        // were locked to the full packed multi-cycle gas!).
        let cd = build_raw_execute_calldata_hex(&[0x04, 0x05, 0x06, 0x07]);
        let bf = BigInt::from(200_000_000u64); // 0.2 gwei
        let min_net = BigInt::from(1_000_000_000_000u64); // 1.00 µE
        let ueth = |micro_eth: u64| BigInt::from(micro_eth) * BigInt::from(1_000_000_000_000u64);

        let c0 = PackableCycleCandidate {
            cycle_index: 0,
            edge_ids: vec!["e0".into()],
            conflict_resources: vec!["pool:a".into()],
            prop_amm_legs: Vec::new(),
            flashloan_borrow: None,
            profit_token: WETH_ADDRESS_HEX.into(),
            amount_in_weth: BigInt::from(10u64).pow(18),
            gross_profit_weth: ueth(160), // 160 µE
            est_net_wei: ueth(116),
            gas_used: BigInt::from(220_000u64),
            pre_refund_inner_gas_used: Some(BigInt::from(200_000u64)),
            standalone_tx_gas_measured: Some(true),
            execute_calldata_hex: cd.clone(),
        };
        let c1 = PackableCycleCandidate {
            cycle_index: 1,
            edge_ids: vec!["e1".into()],
            conflict_resources: vec!["pool:b".into()],
            prop_amm_legs: Vec::new(),
            flashloan_borrow: None,
            profit_token: WETH_ADDRESS_HEX.into(),
            amount_in_weth: BigInt::from(10u64).pow(18),
            gross_profit_weth: ueth(140), // 140 µE
            est_net_wei: ueth(96),
            gas_used: BigInt::from(220_000u64),
            pre_refund_inner_gas_used: Some(BigInt::from(200_000u64)),
            standalone_tx_gas_measured: Some(true),
            execute_calldata_hex: cd.clone(),
        };

        // Primary single settlement baseline
        let primary_single_weth_in = WethPaymentInput {
            raw_swap_gas_used: BigInt::from(220_000u64),
            next_base_fee: bf.clone(),
            gross_profit_weth: c0.gross_profit_weth.clone(),
            simulated_profit_weth: None,
            min_net_profit_wei: min_net.clone(),
            bribe_bps: BigInt::from(9_900u64),
            wallet_balance: BigInt::from(10_000_000_000_000_000_000u128),
            wallet_floor_wei: None,
            pre_weth_balance: Some(BigInt::from(0u8)),
            execute_calldata_hex: cd,
            native_sweep_supported: true,
            fast_v3_sweep_supported: true,
            dynamic_share_sweep_supported: Some(true),
            prefer_dynamic_share_sweep: Some(true),
            pre_refund_inner_gas_used: Some(BigInt::from(200_000u64)),
            share_bps: None,
            allow_priority_fee_auto_select: Some(false),
            use_raw_entry: Some(true),
            require_dynamic_share_sweep: Some(true),
            multi_cycle_survival: None,
        };
        let primary_dec = settle_verified_execution(&ExecutionPaymentInput {
            profit_token: WETH_ADDRESS_HEX.into(),
            weth_input: primary_single_weth_in.clone(),
        })
        .expect("primary ok")
        .expect("primary settled");

        let payload = build_packed_multi_cycle_payload(&[c0.clone(), c1.clone()], true)
            .expect("packed payload");
        let packed_billed = BigInt::from(440_000u64);
        let packed_inner = BigInt::from(416_000u64);
        let eval = evaluate_packed_multi_cycle_settlement(&EvaluatePackedMultiCycleInput {
            payload: payload.clone(),
            packed_gross_weth: ueth(300), // 160 + 140 µE
            packed_billed_tx_gas: packed_billed.clone(),
            packed_pre_refund_inner_gas: Some(packed_inner.clone()),
            pre_weth_balance: Some(BigInt::from(0u8)),
            primary_single_bid_wei: primary_dec.coinbase_bid_wei.clone(),
            primary_single_net_wei: primary_dec.expected_net_profit_wei.clone(),
            next_base_fee: bf.clone(),
            min_net_profit_wei: min_net.clone(),
            bribe_bps: BigInt::from(9_900u64),
            wallet_balance: BigInt::from(10_000_000_000_000_000_000u128),
            wallet_floor_wei: None,
            executor_address: "0xc02fc3e648d963f146f60bceb3c5a5488eb333e9".into(),
            owner_address: "0xb8578b6de173c8554ff0390db5a7effa567dda3c".into(),
            native_sweep_supported: true,
            fast_v3_sweep_supported: true,
            use_raw_entry: Some(true),
            primary_single_input: Some(primary_single_weth_in),
        })
        .expect("packed ok")
        .expect("packed settled");

        let dyn_params = eval
            .weth_payment
            .selection
            .dynamic_share_sweep
            .as_ref()
            .expect("0x17 params");
        let profile = compute_packed_0x17_dynamic_gas_profile(
            &payload.packed_execute_calldata_hex,
            Some(true),
        );

        // 1. Dynamic 0x17 floor MUST NOT be locked to full multi-cycle packed gas!
        let old_locked_packed_gas = &packed_billed + BigInt::from(DYNAMIC_WETH_SWEEP_GAS_OVERHEAD);
        let old_locked_floor_wei = &old_locked_packed_gas * &bf;
        assert!(
            dyn_params.gas_budget_floor_wei < old_locked_floor_wei,
            "gas_budget_floor_wei ({}) must be strictly below full packed gas cost ({})",
            dyn_params.gas_budget_floor_wei,
            old_locked_floor_wei
        );
        assert!(
            dyn_params.base_billed_gas < old_locked_packed_gas,
            "base_billed_gas ({}) must not lock full packed gas ({})",
            dyn_params.base_billed_gas,
            old_locked_packed_gas
        );

        // 2. When ONLY Primary c0 survives and Secondary c1 reverts early (~12k gas -> innerUsed = 220k),
        //    0x17 MUST NOT tax Primary by c1's unspent ~200k swap gas!
        let primary_only_inner = BigInt::from(220_000u64);
        let (new_p_bid, new_p_owner) = evaluate_dynamic_0x17_onchain_payout(
            dyn_params,
            &c0.gross_profit_weth,
            &bf,
            &primary_only_inner,
        )
        .expect("primary-only survives");

        let old_locked_params = super::super::coinbase_bribe::DynamicWethSweepParams {
            gas_budget_floor_wei: old_locked_floor_wei,
            base_billed_gas: old_locked_packed_gas,
            expected_inner_gas: packed_inner.clone(),
            min_net_profit_wei: min_net.clone(),
            share_bps: BigInt::from(9_900u64),
        };
        let (old_p_bid, _) = evaluate_dynamic_0x17_onchain_payout(
            &old_locked_params,
            &c0.gross_profit_weth,
            &bf,
            &primary_only_inner,
        )
        .expect("old locked survives");

        let bid_tax_eliminated = &new_p_bid - &old_p_bid;
        assert!(
            bid_tax_eliminated >= ueth(35),
            "expected >= 35 µETH silent bid tax eliminated for surviving primary, got {} wei",
            bid_tax_eliminated
        );
        // Zero-loss on primary-only early-revert survival (even with 0 refund!)
        let max_p_only_gas = compute_packed_0x17_effective_gas(&profile, &primary_only_inner);
        assert!(new_p_owner >= &max_p_only_gas * &bf + &min_net);

        // 3. Full pack (both c0 + c1 land): dynamic 0x17 STILL strictly beats primary single bid
        //    AND guarantees zero-loss under full packed gas!
        let (full_bid, full_owner) = evaluate_dynamic_0x17_onchain_payout(
            dyn_params,
            &ueth(300),
            &bf,
            &packed_inner,
        )
        .expect("full pack survives");
        assert!(
            full_bid > primary_dec.coinbase_bid_wei,
            "full pack 0x17 bid ({full_bid}) must strictly exceed primary single bid ({})",
            primary_dec.coinbase_bid_wei
        );
        assert!(
            full_bid >= eval.decision.coinbase_bid_wei,
            "on-chain 0x17 full pack bid must be >= planned decision bid"
        );
        let max_full_gas = compute_packed_0x17_effective_gas(&profile, &packed_inner);
        assert!(full_owner >= &max_full_gas * &bf + &min_net);

        // 4. Zero-loss across ALL remaining survival subsets (primary+c1_OOG, c1+c0_early_revert, c1+c0_OOG)!
        for (label, gross, inner) in [
            (
                "primary_with_c1_oog",
                &c0.gross_profit_weth,
                compute_child_worst_case_inner_alone(&payload, 0, Some(&packed_inner)).unwrap(),
            ),
            (
                "secondary_with_c0_early_revert",
                &c1.gross_profit_weth,
                BigInt::from(220_000u64),
            ),
            (
                "secondary_with_c0_oog",
                &c1.gross_profit_weth,
                compute_child_worst_case_inner_alone(&payload, 1, Some(&packed_inner)).unwrap(),
            ),
        ] {
            let (bid, owner) =
                evaluate_dynamic_0x17_onchain_payout(dyn_params, gross, &bf, &inner)
                    .unwrap_or_else(|| panic!("{label} must survive on-chain 0x17"));
            let max_gas = compute_packed_0x17_effective_gas(&profile, &inner);
            assert!(bid > BigInt::from(0u8), "{label} bid > 0");
            assert!(
                owner >= &max_gas * &bf + &min_net,
                "{label}: owner payout {owner} must cover max gas cost {} + min_net {min_net}",
                &max_gas * &bf
            );
        }
    }

    #[test]
    fn c14_2_gate2_admits_26737452_heterogeneous_and_rejects_dust() {
        // Exact 26737452 seq=1914 heterogeneous pack parameters from dryrun-c14-1 CQ2:
        // - base_fee = 715_396_907 wei (0.7154 gwei), min_net = 1.00 µE
        // - Primary c0 (Metric:0xc31d + V4:0x8366b1): 764_644 gas, 709_644 inner, 799.67 µE gross
        // - Secondary c1 (0xe0554a47 + ElZorro): 216_305 gas, 161_305 inner, 228.26 µE gross
        //   (+105 µE marginal profit / +41.7% bid lift, standalone net > 0!)
        // - Dust Secondary c2_dust: 161_305 inner, 140.00 µE gross (< standalone 0x17 cost) -> REJECT!
        let cd = build_raw_execute_calldata_hex(&[0x04, 0x05, 0x06, 0x07]);
        let bf = BigInt::from(715_396_907u64);
        let min_net = BigInt::from(1_000_000_000_000u64);

        let c0 = PackableCycleCandidate {
            cycle_index: 0,
            edge_ids: vec!["metric-c31d".into(), "v4-8366b1".into()],
            conflict_resources: vec!["v4:0x8366b1".into(), "metric:0xc31d".into()],
            prop_amm_legs: Vec::new(),
            flashloan_borrow: None,
            profit_token: WETH_ADDRESS_HEX.into(),
            amount_in_weth: BigInt::from(10u64).pow(18),
            gross_profit_weth: BigInt::from(799_665_235_484_780u64),
            est_net_wei: BigInt::from(252_000_000_000_000u64),
            gas_used: BigInt::from(764_644u64),
            pre_refund_inner_gas_used: Some(BigInt::from(709_644u64)),
            standalone_tx_gas_measured: Some(true),
            execute_calldata_hex: cd.clone(),
        };
        let c1 = PackableCycleCandidate {
            cycle_index: 1,
            edge_ids: vec!["univ3-e055".into(), "elzorro".into()],
            conflict_resources: vec!["univ3:0xe055".into(), "elzorro".into()],
            prop_amm_legs: Vec::new(),
            flashloan_borrow: None,
            profit_token: WETH_ADDRESS_HEX.into(),
            amount_in_weth: BigInt::from(10u64).pow(18),
            gross_profit_weth: BigInt::from(228_259_186_475_806u64),
            est_net_wei: BigInt::from(73_000_000_000_000u64),
            gas_used: BigInt::from(216_305u64),
            pre_refund_inner_gas_used: Some(BigInt::from(161_305u64)),
            standalone_tx_gas_measured: Some(true),
            execute_calldata_hex: cd.clone(),
        };
        let c2_dust = PackableCycleCandidate {
            cycle_index: 2,
            edge_ids: vec!["dust-1".into()],
            conflict_resources: vec!["pool:dust".into()],
            prop_amm_legs: Vec::new(),
            flashloan_borrow: None,
            profit_token: WETH_ADDRESS_HEX.into(),
            amount_in_weth: BigInt::from(10u64).pow(18),
            gross_profit_weth: BigInt::from(140_000_000_000_000u64), // 140 µE < ~163 µE standalone
            est_net_wei: BigInt::from(1_000_000_000_000u64),
            gas_used: BigInt::from(216_305u64),
            pre_refund_inner_gas_used: Some(BigInt::from(161_305u64)),
            standalone_tx_gas_measured: Some(true),
            execute_calldata_hex: cd.clone(),
        };

        let payload =
            build_packed_multi_cycle_payload(&[c0.clone(), c1.clone()], true).expect("payload");
        assert!(
            passes_gate2_pre_revm_lower_bound(&payload, &bf, &min_net),
            "C14.2 Gate 2 MUST admit 26737452 heterogeneous [c0 (709k), c1 (161k)] pack!"
        );
        // Primary c0 still enforces strict worst-case OOG of c1, while secondary c1 uses
        // standalone inner gas because c0 (709k) >= 2 * c1 (161k).
        assert_eq!(
            compute_secondary_gate2_required_inner(&payload, 1),
            Some(BigInt::from(161_305u64 + PER_SUBSCRIPT_DISPATCH_OVERHEAD))
        );
        assert!(compute_secondary_gate2_required_inner(&payload, 0).is_none());

        let primary_single_in = WethPaymentInput {
            raw_swap_gas_used: BigInt::from(700_000u64),
            next_base_fee: bf.clone(),
            gross_profit_weth: c0.gross_profit_weth.clone(),
            simulated_profit_weth: None,
            min_net_profit_wei: min_net.clone(),
            bribe_bps: BigInt::from(9_900u64),
            wallet_balance: BigInt::from(10_000_000_000_000_000_000u128),
            wallet_floor_wei: None,
            pre_weth_balance: Some(BigInt::from(0u8)),
            execute_calldata_hex: cd,
            native_sweep_supported: true,
            fast_v3_sweep_supported: true,
            dynamic_share_sweep_supported: Some(true),
            prefer_dynamic_share_sweep: Some(true),
            pre_refund_inner_gas_used: Some(BigInt::from(709_644u64)),
            share_bps: None,
            allow_priority_fee_auto_select: Some(false),
            use_raw_entry: Some(true),
            require_dynamic_share_sweep: Some(true),
            multi_cycle_survival: None,
        };
        let primary_dec = settle_verified_execution(&ExecutionPaymentInput {
            profit_token: WETH_ADDRESS_HEX.into(),
            weth_input: primary_single_in.clone(),
        })
        .expect("primary ok")
        .expect("primary settled");

        let packed_gross = &c0.gross_profit_weth + &c1.gross_profit_weth;
        let eval = evaluate_packed_multi_cycle_settlement(&EvaluatePackedMultiCycleInput {
            payload: payload.clone(),
            packed_gross_weth: packed_gross,
            packed_billed_tx_gas: BigInt::from(900_000u64),
            packed_pre_refund_inner_gas: Some(BigInt::from(886_949u64)),
            pre_weth_balance: Some(BigInt::from(0u8)),
            primary_single_bid_wei: primary_dec.coinbase_bid_wei.clone(),
            primary_single_net_wei: primary_dec.expected_net_profit_wei.clone(),
            next_base_fee: bf.clone(),
            min_net_profit_wei: min_net.clone(),
            bribe_bps: BigInt::from(9_900u64),
            wallet_balance: BigInt::from(10_000_000_000_000_000_000u128),
            wallet_floor_wei: None,
            executor_address: "0xc02fc3e648d963f146f60bceb3c5a5488eb333e9".into(),
            owner_address: "0xb8578b6de173c8554ff0390db5a7effa567dda3c".into(),
            native_sweep_supported: true,
            fast_v3_sweep_supported: true,
            use_raw_entry: Some(true),
            primary_single_input: Some(primary_single_in),
        })
        .expect("eval ok")
        .expect("26737452 heterogeneous pack MUST settle!");
        assert!(
            eval.decision.coinbase_bid_wei > primary_dec.coinbase_bid_wei,
            "packed bid ({}) must strictly exceed primary bid ({})",
            eval.decision.coinbase_bid_wei,
            primary_dec.coinbase_bid_wei
        );
        // Primary c0 MUST still survive even worst-case c1 OOG burn on-chain!
        let dyn_params = eval
            .weth_payment
            .selection
            .dynamic_share_sweep
            .as_ref()
            .expect("0x17 params");
        let worst_c0 = compute_child_worst_case_inner_alone(
            &payload,
            0,
            Some(&BigInt::from(886_949u64)),
        )
        .expect("worst c0");
        assert!(
            evaluate_dynamic_0x17_onchain_payout(dyn_params, &c0.gross_profit_weth, &bf, &worst_c0)
                .is_some(),
            "Primary c0 MUST survive worst-case c1 OOG burn!"
        );

        // Dust secondary (140 µE < standalone 0x17 cost) MUST be rejected!
        let payload_dust =
            build_packed_multi_cycle_payload(&[c0, c2_dust], true).expect("dust payload");
        assert!(
            !passes_gate2_pre_revm_lower_bound(&payload_dust, &bf, &min_net),
            "dust secondary below standalone 0x17 viability MUST be rejected!"
        );
    }

    #[test]
    fn c14_2_pair_scoped_prop_amm_router_packing_and_strict_conflicts() {
        use alloy_primitives::address;

        let weth = address!("c02aaa39b223fe8d0a0e5c4f27ead9083c756cc2");
        let usdc = address!("a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48");
        let usdt = address!("dac17f958d2ee523a2206206994597c13d831ec7");
        let goliath_router = "1:0x4367985a63063fc970b009c6e599e9225181f551";
        let cd = build_raw_execute_calldata_hex(&[0x04, 0x05]);

        let mk_leg = |tin, tout, extra_wr: Option<&str>| {
            let mut wr = vec![goliath_router.to_string()];
            if let Some(e) = extra_wr {
                wr.push(e.to_string());
            }
            PropAmmLegUsage {
                pool_key: goliath_router.to_string(),
                token_in: tin,
                token_out: tout,
                write_conflict_resources: wr,
            }
        };
        let mk = |idx: i64, pub_pool: &str, leg: PropAmmLegUsage, gross_micro: u64| {
            PackableCycleCandidate {
                cycle_index: idx,
                edge_ids: vec![format!("pub-{idx}"), format!("goliath-{idx}")],
                conflict_resources: vec![pub_pool.to_string()],
                prop_amm_legs: vec![leg],
                flashloan_borrow: None,
                profit_token: WETH_ADDRESS_HEX.into(),
                amount_in_weth: BigInt::from(10u64).pow(18),
                gross_profit_weth: BigInt::from(gross_micro) * BigInt::from(1_000_000_000_000u64),
                est_net_wei: BigInt::from(gross_micro.saturating_sub(80))
                    * BigInt::from(1_000_000_000_000u64),
                gas_used: BigInt::from(219_000u64),
                pre_refund_inner_gas_used: Some(BigInt::from(180_000u64)),
                standalone_tx_gas_measured: Some(true),
                execute_calldata_hex: cd.clone(),
            }
        };

        // Distinct sorted pairs on Goliath router (WETH/USDT + WETH/USDC) across 4 disjoint public
        // pools pack cleanly (26737134), while opposite-direction WETH/USDT and shared public pool
        // are strictly rejected!
        let cands = vec![
            mk(0, "univ3:0x11b8", mk_leg(weth, usdt, None), 3_575),
            mk(1, "univ3:0xba9a", mk_leg(usdt, weth, None), 2_000), // same pair opposite dir -> REJECT
            mk(2, "univ3:0x11b8", mk_leg(weth, usdc, None), 1_900), // shared public pool -> REJECT
            mk(3, "univ3:0xba9a", mk_leg(weth, usdt, None), 1_000), // 2nd same-dir WETH/USDT -> ACCEPT
            mk(4, "univ3:0xd661", mk_leg(weth, usdc, None), 935),   // distinct pair WETH/USDC -> ACCEPT
            mk(5, "univ3:0x88e6", mk_leg(weth, usdc, None), 720),   // 2nd same-dir WETH/USDC -> ACCEPT
        ];
        let sel = select_disjoint_weth_cycles(true, true, true, &cands, Some(0))
            .expect("4-cycle multi-pair Goliath pack");
        let idxs: Vec<i64> = sel.iter().map(|c| c.cycle_index).collect();
        assert_eq!(idxs, vec![0, 3, 4, 5]);

        // Shared non-router write-conflict vault across distinct pairs MUST still conflict!
        let shared_vault_cands = vec![
            mk(0, "univ3:0x11b8", mk_leg(weth, usdt, Some("vault:shared")), 3_575),
            mk(1, "univ3:0xd661", mk_leg(weth, usdc, Some("vault:shared")), 935),
        ];
        assert!(
            select_disjoint_weth_cycles(true, true, true, &shared_vault_cands, Some(0)).is_none(),
            "explicit shared vault write-conflict across distinct pairs MUST still conflict!"
        );

        // Public-vs-PropAMM collision on raw router key MUST still conflict!
        let raw_pub_conflict = vec![
            mk(0, "univ3:0x11b8", mk_leg(weth, usdt, None), 3_575),
            PackableCycleCandidate {
                cycle_index: 1,
                edge_ids: vec!["pub-router".into()],
                conflict_resources: vec![goliath_router.to_string()],
                prop_amm_legs: Vec::new(),
                flashloan_borrow: None,
                profit_token: WETH_ADDRESS_HEX.into(),
                amount_in_weth: BigInt::from(10u64).pow(18),
                gross_profit_weth: BigInt::from(900u64) * BigInt::from(1_000_000_000_000u64),
                est_net_wei: BigInt::from(800u64) * BigInt::from(1_000_000_000_000u64),
                gas_used: BigInt::from(200_000u64),
                pre_refund_inner_gas_used: Some(BigInt::from(170_000u64)),
                standalone_tx_gas_measured: Some(true),
                execute_calldata_hex: cd,
            },
        ];
        assert!(
            select_disjoint_weth_cycles(true, true, true, &raw_pub_conflict, Some(0)).is_none(),
            "public conflict_resource matching raw PropAMM router key MUST conflict!"
        );
    }

    #[test]
    fn r002_fix4a_child_0x15_net_profit_floor_drops_p07_bleeder_and_preserves_legacy_api() {
        let base_fee = BigInt::from(214_895_181u64); // exact block 26750950 baseFee
        let raw_inner = vec![0x04, 0x05, 0x07];
        let existing_1wei_guard =
            encode_weth_profit_delta_guard_v4(&BigInt::from(1u8), &raw_inner).expect("guard");
        let cd_with_guard = build_raw_execute_calldata_hex(&existing_1wei_guard);
        let cd_without_guard = build_raw_execute_calldata_hex(&raw_inner);

        // 1. Clamping behavior on ensure_child_weth_profit_delta_guard_with_min_profit:
        //    <= 0 clamps to 1 wei; > MAX_UINT96 clamps to MAX_UINT96; existing 0x15 is replaced.
        let clamped_lo =
            ensure_child_weth_profit_delta_guard_with_min_profit(&cd_with_guard, &BigInt::from(0u8))
                .expect("clamp lo");
        let unwrapped_lo =
            unwrap_top_level_profit_delta_guard(&clamped_lo, Some(WETH_ADDRESS_HEX))
                .expect("unwrap lo");
        assert_eq!(unwrapped_lo.min_profit, BigInt::from(1u8));
        assert_eq!(unwrapped_lo.inner_script, raw_inner);

        let over_u96 = BigInt::from(MAX_UINT96) + BigInt::from(42u64);
        let clamped_hi =
            ensure_child_weth_profit_delta_guard_with_min_profit(&cd_without_guard, &over_u96)
                .expect("clamp hi");
        let unwrapped_hi =
            unwrap_top_level_profit_delta_guard(&clamped_hi, Some(WETH_ADDRESS_HEX))
                .expect("unwrap hi");
        assert_eq!(unwrapped_hi.min_profit, BigInt::from(MAX_UINT96));
        assert_eq!(unwrapped_hi.inner_script, raw_inner);

        // 2. Exact P07 (26750950:178) 3-child pack:
        //    - child[0] (bleeder): 345_710 inner gas -> floor = floor(0.85 * 345_710) * bf = 63.15 µE
        //      (strictly exceeds child[0]'s realized +37.2 µE so 0x15 reverts child[0] inside 0x16!)
        //    - child[1] (healthy): 473_696 inner gas -> floor = 86.53 µE << realized 493.36 µE
        //    - child[2] (healthy): 476_421 inner gas -> floor = 87.02 µE << realized 339.37 µE
        let mk_child = |idx: i64, pool: &str, est_inner: u64, gross_wei: u64, cd: &str| {
            PackableCycleCandidate {
                cycle_index: idx,
                edge_ids: vec![format!("p07-e-{idx}")],
                conflict_resources: vec![pool.to_string()],
                prop_amm_legs: Vec::new(),
                flashloan_borrow: None,
                profit_token: WETH_ADDRESS_HEX.into(),
                amount_in_weth: BigInt::from(10u64).pow(18),
                gross_profit_weth: BigInt::from(gross_wei),
                est_net_wei: BigInt::from(gross_wei / 2),
                gas_used: BigInt::from(est_inner + 25_000),
                pre_refund_inner_gas_used: Some(BigInt::from(est_inner)),
                standalone_tx_gas_measured: Some(true),
                execute_calldata_hex: cd.to_string(),
            }
        };
        let c0 = mk_child(0, "pool:p07-c0", 345_710, 200_000_000_000_000, &cd_with_guard);
        let c1 = mk_child(1, "pool:p07-c1", 473_696, 493_364_553_865_600, &cd_without_guard);
        let c2 = mk_child(2, "pool:p07-c2", 476_421, 339_369_518_720_115, &cd_with_guard);
        let selected = vec![c0, c1, c2];

        // Legacy signature preserves 1-wei per-child 0x15 guard identically.
        let legacy_payload =
            build_packed_multi_cycle_payload(&selected, true).expect("legacy packed payload");
        for ch in &legacy_payload.children {
            let unwrapped = unwrap_top_level_profit_delta_guard(&ch.script, Some(WETH_ADDRESS_HEX))
                .expect("child wrapped with 0x15");
            assert_eq!(unwrapped.min_profit, BigInt::from(1u8));
        }

        // Zero base fee also falls back cleanly to 1 wei.
        let zero_bf_payload = build_packed_multi_cycle_payload_with_base_fee(
            &selected,
            true,
            Some(&BigInt::from(0u8)),
        )
        .expect("zero bf payload");
        for ch in &zero_bf_payload.children {
            let unwrapped = unwrap_top_level_profit_delta_guard(&ch.script, Some(WETH_ADDRESS_HEX))
                .expect("child wrapped with 0x15");
            assert_eq!(unwrapped.min_profit, BigInt::from(1u8));
        }

        // Base-fee-aware builder embeds exact `floor(0.85 * estimated_inner_gas) * base_fee` per child!
        let bf_payload =
            build_packed_multi_cycle_payload_with_base_fee(&selected, true, Some(&base_fee))
                .expect("bf packed payload");

        // Outer packed_script 0x15 stays at 1 wei wrapping 0x16 TRY_SUBSCRIPT.
        let outer =
            unwrap_top_level_profit_delta_guard(&bf_payload.packed_script, Some(WETH_ADDRESS_HEX))
                .expect("outer 0x15");
        assert_eq!(outer.min_profit, BigInt::from(1u8));
        assert_eq!(outer.inner_script[0], BOTVM_TRY_SUBSCRIPT_OPCODE);

        // Parse each child back out of the encoded 0x16 TRY_SUBSCRIPT stream and verify exact 0x15 floors.
        let expected_inners = [345_710u64, 473_696u64, 476_421u64];
        let mut ip = 1usize;
        let mut decoded_min_profits = Vec::new();
        while ip < outer.inner_script.len() {
            let sl = ((outer.inner_script[ip + 3] as usize) << 16)
                | ((outer.inner_script[ip + 4] as usize) << 8)
                | (outer.inner_script[ip + 5] as usize);
            let ch_script = &outer.inner_script[ip + 6..ip + 6 + sl];
            let unwrapped = unwrap_top_level_profit_delta_guard(ch_script, Some(WETH_ADDRESS_HEX))
                .expect("0x16 child must start with 0x15");
            assert_eq!(unwrapped.inner_script, raw_inner);
            decoded_min_profits.push(unwrapped.min_profit);
            ip += 6 + sl;
        }
        assert_eq!(decoded_min_profits.len(), 3);
        for (idx, (&est_inner, actual_mp)) in expected_inners
            .iter()
            .zip(decoded_min_profits.iter())
            .enumerate()
        {
            let expected_floor_gas = (est_inner * CHILD_0X15_WARM_GAS_FLOOR_PCT) / 100;
            let expected_mp = BigInt::from(expected_floor_gas) * &base_fee;
            assert_eq!(
                actual_mp, &expected_mp,
                "child[{idx}] 0x15 minProfit must equal floor(0.85 * est_inner) * next_base_fee"
            );
        }

        // Exact P07 mid-block discrimination check:
        let p07_child0_realized = BigInt::from(37_200_000_000_000u64); // +37.2 µE (< 72.1 µE gas)
        let p07_child1_realized = BigInt::from(493_364_553_865_600u64); // +493.36 µE
        let p07_child2_realized = BigInt::from(339_369_518_720_115u64); // +339.37 µE
        assert!(
            p07_child0_realized < decoded_min_profits[0],
            "net-negative P07 child[0] ({p07_child0_realized}) MUST revert against 0x15 floor ({})",
            decoded_min_profits[0]
        );
        assert!(
            p07_child1_realized >= decoded_min_profits[1]
                && p07_child2_realized >= decoded_min_profits[2],
            "healthy P07 siblings child[1] & child[2] MUST pass their 0x15 floors"
        );
    }
}
