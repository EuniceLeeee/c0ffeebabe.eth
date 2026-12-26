//! Pure deterministic port of `listener/src/searcher/execution/disjoint-cycle-packer.ts`
//! (`0x16 TRY_SUBSCRIPT` multi-cycle packing, conflict-resource disjointness, Gate 1 EIP-3529
//! refund-evaporation & 1.3x OOG headroom, Gate 2 primary-alone worst-case gas survival guard,
//! and Gate 3 strict Pareto dominance).
//!
//! Hard invariants: `#![forbid(unsafe_code)]`, ZERO `serde_json::Value`, ZERO `napi`,
//! ZERO `SystemTime::now()`, ZERO runtime `.unwrap()`/`.expect()`.

#![forbid(unsafe_code)]

use std::collections::{BTreeMap, HashSet};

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
    pub conflict_resources: Vec<String>,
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
            || cand.conflict_resources.is_empty()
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

    let mut selected = vec![primary.clone()];
    let mut claimed_resources = primary.conflict_resources.clone();

    for cand in sorted.into_iter().skip(1) {
        if selected.len() >= MAX_PACKED_DISJOINT_CYCLES {
            break;
        }
        if state_resource_sets_overlap(&claimed_resources, &cand.conflict_resources) {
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
        claimed_resources.extend(cand.conflict_resources.iter().cloned());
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
}
