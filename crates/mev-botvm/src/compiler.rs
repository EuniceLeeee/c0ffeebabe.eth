//! Plan Tree Compiler (`listener/src/compiler.ts`) and `execSubscript(bytes)` entry helpers
//! (`listener/src/shared/executor/botvm-program-entry.ts`).

#![forbid(unsafe_code)]

use crate::adapters::AdapterRegistry;
use crate::constants::BOTVM_SUBSCRIPT_SELECTOR;
use crate::encoder::{bytes_to_hex, hex_to_bytes, uint256_to_bytes};
use crate::types::{ResolvedParam, ResolvedPlanNode};
use crate::v4_dynamic_compiler::{
    compile_resolved_plan_for_botvm_v4, LegInputMode, V4CompileOptions, V4FlowLeg, V4PlanNode,
};
use num_bigint::BigInt;

/// Encodes `execSubscript(bytes)` calldata (`0xb699a475` + canonical ABI bytes).
pub fn build_subscript_calldata_bytes(script: &[u8]) -> Result<Vec<u8>, String> {
    if script.is_empty() {
        return Err("executor program is empty".to_string());
    }
    let padded_len = (script.len() + 31) & !31;
    let mut out = vec![0u8; 4 + 32 + 32 + padded_len];
    out[0..4].copy_from_slice(&BOTVM_SUBSCRIPT_SELECTOR);
    out[35] = 0x20;
    out[36..68].copy_from_slice(&uint256_to_bytes(&BigInt::from(script.len()))?);
    out[68..68 + script.len()].copy_from_slice(script);
    Ok(out)
}

pub fn build_subscript_calldata(script: &[u8]) -> Result<String, String> {
    Ok(bytes_to_hex(&build_subscript_calldata_bytes(script)?))
}

pub fn assert_subscript_calldata(data_hex: &str) -> Result<Vec<u8>, String> {
    let raw = hex_to_bytes(data_hex).map_err(|_| "invalid executor program entry".to_string())?;
    if raw.len() < 68 || raw[0..4] != BOTVM_SUBSCRIPT_SELECTOR {
        return Err("invalid executor program entry".to_string());
    }
    let mut off_ok = raw[35] == 0x20;
    for &b in &raw[4..35] {
        if b != 0 {
            off_ok = false;
            break;
        }
    }
    if !off_ok || raw[36..60].iter().any(|&b| b != 0) {
        return Err("invalid executor program entry".to_string());
    }
    let len = u64::from_be_bytes([
        raw[60], raw[61], raw[62], raw[63], raw[64], raw[65], raw[66], raw[67],
    ]);
    let len_usize = usize::try_from(len).map_err(|_| "invalid executor program entry".to_string())?;
    if len_usize == 0 {
        return Err("invalid executor program entry".to_string());
    }
    let script = raw
        .get(68..68 + len_usize)
        .ok_or_else(|| "invalid executor program entry".to_string())?;
    let canonical = build_subscript_calldata_bytes(script)?;
    if canonical != raw {
        return Err("invalid executor program entry".to_string());
    }
    Ok(script.to_vec())
}

pub fn root_has_profit_tail_legs(node: &ResolvedPlanNode) -> bool {
    if node.adapter_id == "runtime-amount-flow" && node.params.contains_key("profitTailLegs") {
        return true;
    }
    node.children.iter().any(root_has_profit_tail_legs)
}

fn parse_v4_flow_legs_json(s: &str) -> Option<Vec<V4FlowLeg>> {
    let val: serde_json::Value = serde_json::from_str(s).ok()?;
    let arr = val.as_array()?;
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        let m = item.as_object()?;
        let token_in = m.get("tokenIn")?.as_str()?.to_string();
        let token_out = m.get("tokenOut")?.as_str()?.to_string();
        let prog_hex = m.get("program")?.as_str()?;
        let program = hex_to_bytes(prog_hex).ok()?;
        let input_mode = match m.get("inputMode") {
            None | Some(serde_json::Value::Null) => None,
            Some(serde_json::Value::String(s)) if s == "maximum" => Some(LegInputMode::Maximum),
            _ => return None,
        };
        out.push(V4FlowLeg {
            token_in,
            token_out,
            program,
            input_mode,
        });
    }
    Some(out)
}

pub fn to_v4_plan_node(node: &ResolvedPlanNode) -> V4PlanNode {
    let (legs, legs_present_invalid) = match node.params.get("legs") {
        None => (None, false),
        Some(ResolvedParam::String(s)) => match parse_v4_flow_legs_json(s) {
            Some(v) => (Some(v), false),
            None => (None, true),
        },
        Some(_) => (None, true),
    };
    let (profit_tail_legs, profit_tail_present_invalid) = match node.params.get("profitTailLegs") {
        None => (None, false),
        Some(ResolvedParam::String(s)) => match parse_v4_flow_legs_json(s) {
            Some(v) => (Some(v), false),
            None => (None, true),
        },
        Some(_) => (None, true),
    };
    let (quote_tolerance_raw_units, quote_tolerance_invalid) =
        match node.params.get("quoteToleranceRawUnits") {
            None => (None, false),
            Some(ResolvedParam::BigInt(b)) => (Some(b.clone()), false),
            Some(_) => (None, true),
        };
    V4PlanNode {
        adapter_id: node.adapter_id.clone(),
        target: node.target.clone(),
        token_in: node.token_in.clone(),
        token_out: node.token_out.clone(),
        amount: node.amount.clone(),
        legs,
        legs_present_invalid,
        has_settlement_program: node.params.contains_key("settlementProgram"),
        quote_tolerance_raw_units,
        quote_tolerance_invalid,
        minimum_return: node.get_bigint("minimumReturn").cloned(),
        profit_tail_legs,
        profit_tail_present_invalid,
        spender: node.get_str("spender").map(ToString::to_string),
        minimum_allowance: node.get_bigint("minimumAllowance").cloned(),
        param_amount: node.get_bigint("amount").cloned(),
        to: node.get_str("to").map(ToString::to_string),
        children: node.children.iter().map(to_v4_plan_node).collect(),
    }
}

/// Compile a `ResolvedPlanNode` tree into packed BotVM opcode bytes using the production
/// `AdapterRegistry`, attempting BotVM v4 dynamic compilation when enabled or required by
/// `profitTailLegs`.
pub fn compile_plan(
    root: &ResolvedPlanNode,
    executor: &str,
    registry: &AdapterRegistry,
    options: Option<&V4CompileOptions<'_>>,
) -> Result<Vec<u8>, String> {
    if options.is_some() || root_has_profit_tail_legs(root) {
        let default_opts = V4CompileOptions {
            force_botvm_v4: true,
            ..V4CompileOptions::default()
        };
        let eff_opts = options.unwrap_or(&default_opts);
        let v4_root = to_v4_plan_node(root);
        let dummy_outer = build_dummy_outer_plan_node(root);
        if let Some(v4_bytes) = compile_resolved_plan_for_botvm_v4(
            &v4_root,
            executor,
            |_dummy_v4, exec| compile_node(&dummy_outer, exec, registry),
            eff_opts,
        ) {
            return Ok(v4_bytes);
        }
    }
    compile_node(root, executor, registry)
}

fn build_dummy_outer_plan_node(root: &ResolvedPlanNode) -> ResolvedPlanNode {
    let flow_idx = root
        .children
        .iter()
        .position(|c| c.adapter_id == "runtime-amount-flow");
    let mut cloned = root.clone();
    if let Some(idx) = flow_idx {
        let c = &root.children[idx];
        cloned.children[idx] = ResolvedPlanNode {
            adapter_id: "skip".to_string(),
            target: c.target.clone(),
            token_in: c.token_in.clone(),
            token_out: c.token_out.clone(),
            amount: BigInt::from(0u8),
            params: indexmap::IndexMap::new(),
            children: Vec::new(),
        };
    }
    cloned
}

/// Post-order DFS compilation of a `ResolvedPlanNode` tree (`compileNode`).
pub fn compile_node(
    node: &ResolvedPlanNode,
    executor: &str,
    registry: &AdapterRegistry,
) -> Result<Vec<u8>, String> {
    if node.adapter_id == "skip" {
        return Ok(Vec::new());
    }
    let adapter = registry.get(&node.adapter_id)?;
    if !adapter.is_wrapper() || node.children.is_empty() {
        return adapter.encode(node, executor, &[]).map_err(|e| {
            let prefix: String = node.target.chars().take(12).collect();
            format!("adapter {} target={prefix} failed: {e}", node.adapter_id)
        });
    }
    let mut inner_script = Vec::new();
    for child in &node.children {
        if child.adapter_id == "skip" {
            continue;
        }
        let part = compile_node(child, executor, registry)?;
        inner_script.extend_from_slice(&part);
    }
    adapter.encode(node, executor, &inner_script).map_err(|e| {
        let prefix: String = node.target.chars().take(12).collect();
        format!(
            "adapter {} target={prefix} wrapper failed: {e}",
            node.adapter_id
        )
    })
}
