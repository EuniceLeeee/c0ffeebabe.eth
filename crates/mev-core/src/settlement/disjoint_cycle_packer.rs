//! Pure deterministic port of `listener/src/searcher/execution/disjoint-cycle-packer.ts`
//! (`0x16 TRY_SUBSCRIPT` multi-cycle packing, conflict-resource disjointness, Gate 1 EIP-3529
//! refund-evaporation & 1.3x OOG headroom, Gate 2 primary-alone worst-case gas survival guard,
//! and Gate 3 strict Pareto dominance).
//!
//! Hard invariants: `#![forbid(unsafe_code)]`, ZERO `serde_json::Value`, ZERO `napi`,
//! ZERO `SystemTime::now()`, ZERO runtime `.unwrap()`/`.expect()`.

#![forbid(unsafe_code)]

use std::collections::{BTreeMap, HashSet};

pub use mev_graph_enum::econ_rules::{
    FlashloanBorrowUsage, PackCompatibilityLedger, PropAmmLegUsage, MAX_SHARED_PROP_AMM_PACK,
};

use super::coinbase_bribe::{
    BOTVM_PROFIT_DELTA_GUARD_OPCODE, DYNAMIC_WETH_SWEEP_GAS_OVERHEAD, WETH_ADDR_BYTES,
    WETH_ADDRESS_HEX, WETH_ADDRESS_LOWER, WethSweepEncodingMode, bigint_to_be_fixed,
    build_execute_calldata_hex, build_raw_execute_calldata_hex, decode_botvm_execute_script,
    uint24_to_bytes, unwrap_top_level_profit_delta_guard,
};
use super::execution_settlement::{
    ExecutionPaymentInput, MultiCycleSurvivalConstraint, SettledExecutionDecision,
    WethPaymentInput, WethPaymentPlan, encode_weth_payment, settle_verified_execution,
};
use num_bigint::BigInt;

pub const MAX_PACKED_DISJOINT_CYCLES: usize = 4;
pub const MAX_PACKED_TOTAL_INNER_GAS: u64 = 8_000_000;
const MAX_SUBSCRIPT_GAS_CAP: u64 = 15_000_000;
const MIN_PRIMARY_SUBSCRIPT_GAS_CAP: u64 = 100_000;
const MIN_SECONDARY_SUBSCRIPT_GAS_CAP: u64 = 80_000;
const WORST_CASE_0X17_POST_HOOK_GAS: u64 = 68_000;
const BATCH_PROBE_COLD_INNER_ALLOWANCE: u64 = 20_000;
const PER_SUBSCRIPT_DISPATCH_OVERHEAD: u64 = 8_000;
pub const BOTVM_TRY_SUBSCRIPT_OPCODE: u8 = 0x16;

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

pub fn compute_tx_intrinsic_gas(calldata_hex: &str) -> u64 {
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
    21_000 + zero_bytes * 4 + non_zero_bytes * 16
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

pub fn ensure_child_weth_profit_delta_guard(execute_calldata_hex: &str) -> Result<Vec<u8>, String> {
    let orig_script = decode_botvm_execute_script(execute_calldata_hex)?;
    let inner = match unwrap_top_level_profit_delta_guard(&orig_script, Some(WETH_ADDRESS_HEX)) {
        Some(u) => u.inner_script,
        None => orig_script,
    };
    encode_weth_profit_delta_guard_v4(&BigInt::from(1u8), &inner)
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

    let mut ledger = PackCompatibilityLedger::new();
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
    if selected.len() < 2 {
        return Err("Error: buildPackedMultiCyclePayload requires >= 2 disjoint cycles".into());
    }
    let mut children = Vec::with_capacity(selected.len());
    let mut merged_edge_ids = Vec::new();
    let mut seen_edges = HashSet::new();
    let mut total_amount_in_weth = BigInt::from(0u8);
    let mut secondary_extra_oog_burn = BigInt::from(0u8);

    for (i, cand) in selected.iter().enumerate() {
        let estimated_inner_gas = estimate_candidate_inner_gas(
            &cand.gas_used,
            cand.pre_refund_inner_gas_used.as_ref(),
            cand.standalone_tx_gas_measured,
            &cand.execute_calldata_hex,
        );
        let gas_limit = compute_child_subscript_gas_limit(&estimated_inner_gas, i == 0);
        let script = ensure_child_weth_profit_delta_guard(&cand.execute_calldata_hex)?;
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
    if next_base_fee <= &zero {
        return false;
    }
    let (Some(primary), Some(first_child)) = (payload.selected.first(), payload.children.first())
    else {
        return false;
    };
    let packed_intrinsic = BigInt::from(compute_tx_intrinsic_gas(
        &payload.packed_execute_calldata_hex,
    ));
    let per_disp = BigInt::from(PER_SUBSCRIPT_DISPATCH_OVERHEAD);
    let primary_peak_inner = &first_child.estimated_inner_gas + &per_disp;
    let secondary_caps_sum = payload
        .children
        .iter()
        .skip(1)
        .fold(zero.clone(), |acc, ch| {
            acc + BigInt::from(ch.gas_limit) + &per_disp
        });
    let post_hook = BigInt::from(WORST_CASE_0X17_POST_HOOK_GAS);
    let worst_oog_by_caps =
        &packed_intrinsic + &primary_peak_inner + &secondary_caps_sum + &post_hook;
    let oog_safe_total_floor_lower =
        (&worst_oog_by_caps * BigInt::from(10u8) + BigInt::from(12u8)) / BigInt::from(13u8);
    let min_worst_primary_alone_gas =
        &oog_safe_total_floor_lower + &payload.secondary_extra_oog_burn;
    let eff_min_net = if min_net_profit_wei > &zero {
        min_net_profit_wei.clone()
    } else {
        one.clone()
    };
    let min_primary_required_gross =
        &min_worst_primary_alone_gas * next_base_fee + &eff_min_net + &one;
    primary.gross_profit_weth >= min_primary_required_gross
}

pub fn evaluate_packed_multi_cycle_settlement(
    input: &EvaluatePackedMultiCycleInput,
) -> Result<Option<EvaluatedPackedMultiCycleResult>, String> {
    let zero = BigInt::from(0u8);
    let one = BigInt::from(1u8);
    if input.packed_gross_weth <= zero
        || input.packed_billed_tx_gas <= zero
        || input.next_base_fee <= zero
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

    // Gate 1: secondary EIP-3529 refund evaporation + 1.3x outer gasLimit OOG headroom.
    let secondary_evaporable_refund = if joint_realized_refund > primary_refund {
        &joint_realized_refund - &primary_refund
    } else {
        zero.clone()
    };
    let base_safe_raw_swap_gas = &input.packed_billed_tx_gas + &secondary_evaporable_refund;
    let Some(first_child) = input.payload.children.first() else {
        return Ok(None);
    };
    let primary_peak_inner = &first_child.estimated_inner_gas + &per_disp;
    let secondary_caps_sum = input
        .payload
        .children
        .iter()
        .skip(1)
        .fold(zero.clone(), |acc, ch| {
            acc + BigInt::from(ch.gas_limit) + &per_disp
        });
    let post_hook = BigInt::from(WORST_CASE_0X17_POST_HOOK_GAS);
    let worst_oog_by_delta =
        &packed_pre_refund_tx_gas + &input.payload.secondary_extra_oog_burn + &post_hook;
    let worst_oog_by_caps =
        &packed_intrinsic_gas + &primary_peak_inner + &secondary_caps_sum + &post_hook;
    let worst_oog_outer = if worst_oog_by_caps > worst_oog_by_delta {
        worst_oog_by_caps
    } else {
        worst_oog_by_delta
    };
    let oog_safe_total_floor =
        (&worst_oog_outer * BigInt::from(10u8) + BigInt::from(12u8)) / BigInt::from(13u8);
    let dyn_overhead = BigInt::from(DYNAMIC_WETH_SWEEP_GAS_OVERHEAD);
    let min_raw_for_oog = if oog_safe_total_floor > dyn_overhead {
        &oog_safe_total_floor - &dyn_overhead
    } else {
        zero.clone()
    };
    let safe_packed_raw_swap_gas = if base_safe_raw_swap_gas >= min_raw_for_oog {
        base_safe_raw_swap_gas
    } else {
        min_raw_for_oog
    };

    // Gate 2: primary cycle 1 standalone profit survives BOTH early secondary revert AND OOG burn!
    let eff_min_net = if input.min_net_profit_wei > zero {
        input.min_net_profit_wei.clone()
    } else {
        one.clone()
    };
    let peak_sum = &primary_peak_inner + &secondary_caps_sum;
    let worst_extra_inner = if peak_sum > resolved_pre_refund_inner_gas {
        &peak_sum - &resolved_pre_refund_inner_gas
    } else {
        input.payload.secondary_extra_oog_burn.clone()
    };
    let eff_extra_oog = if worst_extra_inner > input.payload.secondary_extra_oog_burn {
        worst_extra_inner
    } else {
        input.payload.secondary_extra_oog_burn.clone()
    };
    let worst_primary_alone_gas_units = &safe_packed_raw_swap_gas + &dyn_overhead + &eff_extra_oog;
    let min_primary_required_gross =
        &worst_primary_alone_gas_units * &input.next_base_fee + &eff_min_net + &one;
    if primary.gross_profit_weth < min_primary_required_gross {
        return Ok(None);
    }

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
            }),
        },
    };
    let Some(decision) = settle_verified_execution(&settle_inp)? else {
        return Ok(None);
    };
    let Some(weth_payment) = decision.weth_payment.clone() else {
        return Ok(None);
    };
    if weth_payment.selection.dynamic_share_sweep.is_none() {
        return Ok(None);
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

        // 3 same-direction PropAMM cycles pack cleanly; 4th cycle, opposite direction, and shared public pool rejected!
        let cands = vec![
            mk(0, &["univ3:a"], vec![prop_fwd.clone()], None, 50),
            mk(1, &["univ3:a"], vec![prop_fwd.clone()], None, 48), // shared public pool -> reject
            mk(2, &["univ4:b"], vec![prop_rev], None, 47),         // opposite PropAMM dir -> reject
            mk(3, &["univ4:b"], vec![prop_fwd.clone()], None, 40), // 2nd same-dir -> accept
            mk(4, &["sushi:c"], vec![prop_fwd.clone()], None, 35), // 3rd same-dir -> accept
            mk(5, &["curve:d"], vec![prop_fwd.clone()], None, 30), // 4th same-dir -> reject (>3)
        ];
        let sel = select_disjoint_weth_cycles(true, true, true, &cands, Some(0))
            .expect("3-cycle same-dir PropAMM pack");
        let idxs: Vec<i64> = sel.iter().map(|c| c.cycle_index).collect();
        assert_eq!(idxs, vec![0, 3, 4]);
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
}
