//! Unified BotVM action adapters, registry, execution asset boundary, and runtime program matching.
//! Ports `listener/src/adapters/{erc20,assert-balance,wrap,actual-amount-flow,morpho-flash,
//! balancer-flash,registry,index}.ts`, `execution-asset-boundary.ts`, `runtime-program-match.ts`,
//! and `runtime-settlement.ts`.

#![forbid(unsafe_code)]

use crate::amount_rounding::assert_execution_rounding;
use crate::constants::{
    ADDR_BALANCER_VAULT, ADDR_MORPHO, ADDR_WETH, BALANCER_VAULT_LOWER, MORPHO_LOWER, WETH_LOWER,
    ZERO_ADDR_LOWER,
};
use crate::encoder::{
    address_to_bytes, concat_bytes, encode_assert_balance_gte, encode_call, encode_call_value,
    encode_clear_state, encode_set_field2, encode_weth_unwrap, hex_to_bytes, uint24_to_bytes,
    uint256_to_bytes,
};
use crate::runtime_amount_program::{
    checksum_address, encode_runtime_amount_flow, encode_runtime_claim_exit_flow,
    runtime_program_script, runtime_settlement_flow_hash, CallPatchSpec, MathOp,
    RuntimeAmountProgram, RuntimeCallSpec, RuntimeFlowLeg, RuntimeFlowRequest,
};
use crate::types::{
    AdapterDescriptor, AdapterEdgeKind, ExecutionAssetKind, ExecutionAssets, NativeSides,
    ResolvedParam, ResolvedPlanNode,
};
use alloy_primitives::Address;
use indexmap::IndexMap;
use num_bigint::{BigInt, Sign};
use std::collections::BTreeSet;
use std::sync::Arc;

const APPROVE_SELECTOR: [u8; 4] = [0x09, 0x5e, 0xa7, 0xb3];
const TRANSFER_SELECTOR: [u8; 4] = [0xa9, 0x05, 0x9c, 0xbb];
const WETH_DEPOSIT_SELECTOR: [u8; 4] = [0xd0, 0xe3, 0x0d, 0xb0];
const WETH_WITHDRAW_SELECTOR: [u8; 4] = [0x2e, 0x1a, 0x7d, 0x4d];
const MORPHO_FLASH_SELECTOR: [u8; 4] = [0xe0, 0x23, 0x2b, 0x42];
const BALANCER_FLASH_SELECTOR: [u8; 4] = [0x5c, 0x38, 0x44, 0x9e];

pub const MORPHO_FIELD2_OFFSET: usize = 100;

fn max_u256() -> BigInt {
    (BigInt::from(1u8) << 256) - 1u8
}

fn read_u24(bytes: &[u8], at: usize) -> Option<usize> {
    let b = bytes.get(at..at + 3)?;
    Some(((b[0] as usize) << 16) | ((b[1] as usize) << 8) | (b[2] as usize))
}

fn abi_encode_morpho_flash_loan(
    token: &str,
    assets: &BigInt,
    inner_script: &[u8],
) -> Result<Vec<u8>, String> {
    let tok = address_to_bytes(token)?;
    let amt = uint256_to_bytes(assets)?;
    let padded_len = (inner_script.len() + 31) & !31;
    let mut out = vec![0u8; 4 + 32 * 4 + padded_len];
    out[0..4].copy_from_slice(&MORPHO_FLASH_SELECTOR);
    out[16..36].copy_from_slice(&tok);
    out[36..68].copy_from_slice(&amt);
    // bytes offset = 0x60
    out[99] = 0x60;
    let len_be = uint256_to_bytes(&BigInt::from(inner_script.len()))?;
    out[100..132].copy_from_slice(&len_be);
    if !inner_script.is_empty() {
        out[132..132 + inner_script.len()].copy_from_slice(inner_script);
    }
    Ok(out)
}

fn abi_encode_balancer_flash_loan(
    recipient: &str,
    tokens: &[String],
    amounts: &[BigInt],
    user_data: &[u8],
) -> Result<Vec<u8>, String> {
    if tokens.len() != amounts.len() {
        return Err("balancer flash loan tokens/amounts length mismatch".to_string());
    }
    let rec = address_to_bytes(recipient)?;
    let n = tokens.len();
    let tok_off: usize = 128; // 4 * 32 head words
    let amt_off: usize = tok_off + 32 + n * 32;
    let data_off: usize = amt_off + 32 + n * 32;
    let padded_data = (user_data.len() + 31) & !31;
    let mut out = vec![0u8; 4 + data_off + 32 + padded_data];

    out[0..4].copy_from_slice(&BALANCER_FLASH_SELECTOR);
    out[16..36].copy_from_slice(&rec);
    out[36..68].copy_from_slice(&uint256_to_bytes(&BigInt::from(tok_off))?);
    out[68..100].copy_from_slice(&uint256_to_bytes(&BigInt::from(amt_off))?);
    out[100..132].copy_from_slice(&uint256_to_bytes(&BigInt::from(data_off))?);

    let mut pos = 4 + tok_off;
    out[pos..pos + 32].copy_from_slice(&uint256_to_bytes(&BigInt::from(n))?);
    pos += 32;
    for t in tokens {
        let tb = address_to_bytes(t)?;
        out[pos + 12..pos + 32].copy_from_slice(&tb);
        pos += 32;
    }

    out[pos..pos + 32].copy_from_slice(&uint256_to_bytes(&BigInt::from(n))?);
    pos += 32;
    for a in amounts {
        out[pos..pos + 32].copy_from_slice(&uint256_to_bytes(a)?);
        pos += 32;
    }

    out[pos..pos + 32].copy_from_slice(&uint256_to_bytes(&BigInt::from(user_data.len()))?);
    pos += 32;
    if !user_data.is_empty() {
        out[pos..pos + user_data.len()].copy_from_slice(user_data);
    }
    Ok(out)
}

pub fn balancer_flash_field2_offset(token_count: usize) -> usize {
    260 + 96 * token_count
}

pub trait ActionAdapter: Send + Sync {
    fn id(&self) -> &str;
    fn is_wrapper(&self) -> bool;
    fn descriptor(&self) -> AdapterDescriptor;
    fn encode(
        &self,
        node: &ResolvedPlanNode,
        executor: &str,
        inner_script: &[u8],
    ) -> Result<Vec<u8>, String>;
    fn match_trace(&self, target: &str, selector: &str) -> bool;
}

pub struct Erc20ApproveAdapter;
impl ActionAdapter for Erc20ApproveAdapter {
    fn id(&self) -> &str {
        "erc20-approve"
    }
    fn is_wrapper(&self) -> bool {
        false
    }
    fn descriptor(&self) -> AdapterDescriptor {
        AdapterDescriptor {
            adapter_id: "erc20-approve".to_string(),
            lineage: "erc20-infra".to_string(),
            edge_kind: None,
            action: "approve".to_string(),
            can_send_value: false,
            leaves_standing_position_default: false,
        }
    }
    fn encode(
        &self,
        node: &ResolvedPlanNode,
        executor: &str,
        inner: &[u8],
    ) -> Result<Vec<u8>, String> {
        let spender = node
            .get_str("spender")
            .filter(|s| !s.is_empty())
            .unwrap_or(executor);
        let amount = node.get_bigint("amount").unwrap_or(&node.amount);
        if let Some(min_allow) = node.params.get("minimumAllowance") {
            let minimum = min_allow
                .as_bigint()
                .ok_or_else(|| "invalid conditional ERC20 allowance".to_string())?;
            let zero = BigInt::from(0u8);
            let target_addr = checksum_address(&node.target)?.0;
            let spender_addr = checksum_address(spender)?.0;
            if minimum <= &zero
                || amount < minimum
                || amount > &max_u256()
                || !node.children.is_empty()
                || !inner.is_empty()
                || target_addr == Address::ZERO
                || spender_addr == Address::ZERO
            {
                return Err("invalid conditional ERC20 allowance".to_string());
            }
            return Ok(concat_bytes(&[
                &[0x0a],
                &address_to_bytes(&node.target)?,
                &address_to_bytes(spender)?,
                &uint256_to_bytes(minimum)?,
                &uint256_to_bytes(amount)?,
            ]));
        }
        let _ = checksum_address(spender)?;
        if amount.sign() == Sign::Minus || amount > &max_u256() {
            return Err("invalid ERC20 approve amount".to_string());
        }
        let payload = concat_bytes(&[
            &APPROVE_SELECTOR,
            &[0u8; 12],
            &address_to_bytes(spender)?,
            &uint256_to_bytes(amount)?,
        ]);
        encode_call(&node.target, &payload)
    }
    fn match_trace(&self, _target: &str, selector: &str) -> bool {
        selector.eq_ignore_ascii_case("0x095ea7b3")
    }
}

pub struct Erc20TransferAdapter;
impl ActionAdapter for Erc20TransferAdapter {
    fn id(&self) -> &str {
        "erc20-transfer"
    }
    fn is_wrapper(&self) -> bool {
        false
    }
    fn descriptor(&self) -> AdapterDescriptor {
        AdapterDescriptor {
            adapter_id: "erc20-transfer".to_string(),
            lineage: "erc20-infra".to_string(),
            edge_kind: None,
            action: "transfer".to_string(),
            can_send_value: false,
            leaves_standing_position_default: false,
        }
    }
    fn encode(
        &self,
        node: &ResolvedPlanNode,
        executor: &str,
        _inner: &[u8],
    ) -> Result<Vec<u8>, String> {
        let to = node
            .get_str("to")
            .filter(|s| !s.is_empty())
            .unwrap_or(executor);
        let amount = node.get_bigint("amount").unwrap_or(&node.amount);
        let _ = checksum_address(to)?;
        if amount.sign() == Sign::Minus || amount > &max_u256() {
            return Err("invalid ERC20 transfer amount".to_string());
        }
        let payload = concat_bytes(&[
            &TRANSFER_SELECTOR,
            &[0u8; 12],
            &address_to_bytes(to)?,
            &uint256_to_bytes(amount)?,
        ]);
        encode_call(&node.target, &payload)
    }
    fn match_trace(&self, _target: &str, selector: &str) -> bool {
        selector.eq_ignore_ascii_case("0xa9059cbb")
    }
}

pub struct AssertBalanceAdapter;
impl ActionAdapter for AssertBalanceAdapter {
    fn id(&self) -> &str {
        "assert-balance"
    }
    fn is_wrapper(&self) -> bool {
        false
    }
    fn descriptor(&self) -> AdapterDescriptor {
        AdapterDescriptor {
            adapter_id: "assert-balance".to_string(),
            lineage: "erc20-infra".to_string(),
            edge_kind: None,
            action: "guard".to_string(),
            can_send_value: false,
            leaves_standing_position_default: false,
        }
    }
    fn encode(
        &self,
        node: &ResolvedPlanNode,
        _executor: &str,
        _inner: &[u8],
    ) -> Result<Vec<u8>, String> {
        encode_assert_balance_gte(&node.target, &node.amount)
    }
    fn match_trace(&self, _target: &str, _selector: &str) -> bool {
        false
    }
}

pub struct WethWithdrawAdapter;
impl ActionAdapter for WethWithdrawAdapter {
    fn id(&self) -> &str {
        "weth-withdraw"
    }
    fn is_wrapper(&self) -> bool {
        false
    }
    fn descriptor(&self) -> AdapterDescriptor {
        AdapterDescriptor {
            adapter_id: "weth-withdraw".to_string(),
            lineage: "weth".to_string(),
            edge_kind: Some(AdapterEdgeKind::Protocol),
            action: "unwrap".to_string(),
            can_send_value: false,
            leaves_standing_position_default: false,
        }
    }
    fn encode(
        &self,
        _node: &ResolvedPlanNode,
        _executor: &str,
        _inner: &[u8],
    ) -> Result<Vec<u8>, String> {
        Ok(encode_weth_unwrap())
    }
    fn match_trace(&self, _target: &str, selector: &str) -> bool {
        selector.eq_ignore_ascii_case("0x2e1a7d4d")
    }
}

pub struct WethDepositValueAdapter;
impl ActionAdapter for WethDepositValueAdapter {
    fn id(&self) -> &str {
        "weth-deposit-value"
    }
    fn is_wrapper(&self) -> bool {
        false
    }
    fn descriptor(&self) -> AdapterDescriptor {
        AdapterDescriptor {
            adapter_id: "weth-deposit-value".to_string(),
            lineage: "weth".to_string(),
            edge_kind: Some(AdapterEdgeKind::Protocol),
            action: "wrap".to_string(),
            can_send_value: true,
            leaves_standing_position_default: false,
        }
    }
    fn encode(
        &self,
        node: &ResolvedPlanNode,
        _executor: &str,
        _inner: &[u8],
    ) -> Result<Vec<u8>, String> {
        encode_call_value(&format!("{ADDR_WETH:#x}"), &node.amount, &WETH_DEPOSIT_SELECTOR)
    }
    fn match_trace(&self, _target: &str, selector: &str) -> bool {
        selector.eq_ignore_ascii_case("0xd0e30db0")
    }
}

pub struct WethWithdrawAmountAdapter;
impl ActionAdapter for WethWithdrawAmountAdapter {
    fn id(&self) -> &str {
        "weth-withdraw-amount"
    }
    fn is_wrapper(&self) -> bool {
        false
    }
    fn descriptor(&self) -> AdapterDescriptor {
        AdapterDescriptor {
            adapter_id: "weth-withdraw-amount".to_string(),
            lineage: "weth".to_string(),
            edge_kind: Some(AdapterEdgeKind::Protocol),
            action: "unwrap".to_string(),
            can_send_value: false,
            leaves_standing_position_default: false,
        }
    }
    fn encode(
        &self,
        node: &ResolvedPlanNode,
        _executor: &str,
        _inner: &[u8],
    ) -> Result<Vec<u8>, String> {
        let payload = concat_bytes(&[&WETH_WITHDRAW_SELECTOR, &uint256_to_bytes(&node.amount)?]);
        encode_call(&format!("{ADDR_WETH:#x}"), &payload)
    }
    fn match_trace(&self, _target: &str, selector: &str) -> bool {
        selector.eq_ignore_ascii_case("0x2e1a7d4d")
    }
}

pub struct MorphoFlashAdapter;
impl ActionAdapter for MorphoFlashAdapter {
    fn id(&self) -> &str {
        "morpho-flash"
    }
    fn is_wrapper(&self) -> bool {
        true
    }
    fn descriptor(&self) -> AdapterDescriptor {
        AdapterDescriptor {
            adapter_id: "morpho-flash".to_string(),
            lineage: "morpho".to_string(),
            edge_kind: None,
            action: "flash".to_string(),
            can_send_value: false,
            leaves_standing_position_default: false,
        }
    }
    fn encode(
        &self,
        node: &ResolvedPlanNode,
        _executor: &str,
        inner_script: &[u8],
    ) -> Result<Vec<u8>, String> {
        let cd = abi_encode_morpho_flash_loan(&node.token_in, &node.amount, inner_script)?;
        let target = if node.target.is_empty() {
            format!("{ADDR_MORPHO:#x}")
        } else {
            node.target.clone()
        };
        Ok(concat_bytes(&[
            &encode_set_field2(MORPHO_FIELD2_OFFSET as f64)?,
            &encode_call(&target, &cd)?,
            &encode_clear_state(),
        ]))
    }
    fn match_trace(&self, target: &str, selector: &str) -> bool {
        target.eq_ignore_ascii_case(MORPHO_LOWER) && selector.eq_ignore_ascii_case("0xe0232b42")
    }
}

pub struct BalancerFlashAdapter;
impl ActionAdapter for BalancerFlashAdapter {
    fn id(&self) -> &str {
        "balancer-flash"
    }
    fn is_wrapper(&self) -> bool {
        true
    }
    fn descriptor(&self) -> AdapterDescriptor {
        AdapterDescriptor {
            adapter_id: "balancer-flash".to_string(),
            lineage: "balancer".to_string(),
            edge_kind: None,
            action: "flash".to_string(),
            can_send_value: false,
            leaves_standing_position_default: false,
        }
    }
    fn encode(
        &self,
        node: &ResolvedPlanNode,
        executor: &str,
        inner_script: &[u8],
    ) -> Result<Vec<u8>, String> {
        let tokens: Vec<String> = node
            .params
            .get("tokens")
            .and_then(ResolvedParam::as_strings)
            .map(|s| s.to_vec())
            .unwrap_or_else(|| vec![node.token_in.clone()]);
        let amounts: Vec<BigInt> = node
            .params
            .get("amounts")
            .and_then(ResolvedParam::as_bigints)
            .map(|a| a.to_vec())
            .unwrap_or_else(|| vec![node.amount.clone()]);
        let field2 = balancer_flash_field2_offset(tokens.len());
        let cd = abi_encode_balancer_flash_loan(executor, &tokens, &amounts, inner_script)?;
        let target = if node.target.is_empty() {
            format!("{ADDR_BALANCER_VAULT:#x}")
        } else {
            node.target.clone()
        };
        Ok(concat_bytes(&[
            &encode_set_field2(field2 as f64)?,
            &encode_call(&target, &cd)?,
            &encode_clear_state(),
        ]))
    }
    fn match_trace(&self, target: &str, selector: &str) -> bool {
        target.eq_ignore_ascii_case(BALANCER_VAULT_LOWER)
            && selector.eq_ignore_ascii_case("0x5c38449e")
    }
}

fn parse_legs_json_param(s: &str) -> Result<Vec<RuntimeFlowLeg>, String> {
    let val: serde_json::Value =
        serde_json::from_str(s).map_err(|e| format!("invalid legs JSON: {e}"))?;
    let arr = val
        .as_array()
        .ok_or_else(|| "legs param must be JSON array".to_string())?;
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        let obj = item
            .as_object()
            .ok_or_else(|| "leg item must be object".to_string())?;
        let token_in = obj
            .get("tokenIn")
            .and_then(serde_json::Value::as_str)
            .ok_or_else(|| "leg missing tokenIn".to_string())?
            .to_string();
        let token_out = obj
            .get("tokenOut")
            .and_then(serde_json::Value::as_str)
            .ok_or_else(|| "leg missing tokenOut".to_string())?
            .to_string();
        let prog_hex = obj
            .get("program")
            .and_then(serde_json::Value::as_str)
            .ok_or_else(|| "leg missing program".to_string())?;
        let input_mode = obj
            .get("inputMode")
            .and_then(serde_json::Value::as_str)
            .map(ToString::to_string);
        out.push(RuntimeFlowLeg {
            token_in,
            token_out,
            program: hex_to_bytes(prog_hex)?,
            input_mode,
        });
    }
    Ok(out)
}

pub struct RuntimeAmountFlowAdapter;
impl ActionAdapter for RuntimeAmountFlowAdapter {
    fn id(&self) -> &str {
        "runtime-amount-flow"
    }
    fn is_wrapper(&self) -> bool {
        false
    }
    fn descriptor(&self) -> AdapterDescriptor {
        AdapterDescriptor {
            adapter_id: "runtime-amount-flow".to_string(),
            lineage: "erc20-infra".to_string(),
            edge_kind: None,
            action: "flow".to_string(),
            can_send_value: false,
            leaves_standing_position_default: false,
        }
    }
    fn encode(
        &self,
        node: &ResolvedPlanNode,
        executor: &str,
        inner: &[u8],
    ) -> Result<Vec<u8>, String> {
        if !node.children.is_empty() || !inner.is_empty() {
            return Err("runtime flow shape".to_string());
        }
        let legs_str = node
            .get_str("legs")
            .ok_or_else(|| "runtime flow missing legs".to_string())?;
        let legs = parse_legs_json_param(legs_str)?;
        let minimum_return = node
            .get_bigint("minimumReturn")
            .ok_or_else(|| "runtime flow missing minimumReturn".to_string())?;
        let zero = BigInt::from(0u8);
        let tolerance = node.get_bigint("quoteToleranceRawUnits").unwrap_or(&zero);
        let settlement_bytes = match node.get_str("settlementProgram") {
            Some(h) => Some(hex_to_bytes(h)?),
            None => None,
        };
        let settlement_encoding = node.get_str("settlementEncoding");
        encode_runtime_amount_flow(&RuntimeFlowRequest {
            executor,
            token_in: &node.token_in,
            token_out: &node.token_out,
            amount: &node.amount,
            minimum_return,
            tolerance,
            legs: &legs,
            settlement_program: settlement_bytes.as_deref(),
            settlement_encoding,
        })
    }
    fn match_trace(&self, _target: &str, _selector: &str) -> bool {
        false
    }
}

pub struct RuntimeClaimExitFlowAdapter;
impl ActionAdapter for RuntimeClaimExitFlowAdapter {
    fn id(&self) -> &str {
        "runtime-claim-exit-flow"
    }
    fn is_wrapper(&self) -> bool {
        false
    }
    fn descriptor(&self) -> AdapterDescriptor {
        AdapterDescriptor {
            adapter_id: "runtime-claim-exit-flow".to_string(),
            lineage: "erc20-infra".to_string(),
            edge_kind: None,
            action: "claim-exit".to_string(),
            can_send_value: false,
            leaves_standing_position_default: false,
        }
    }
    fn encode(
        &self,
        node: &ResolvedPlanNode,
        executor: &str,
        inner: &[u8],
    ) -> Result<Vec<u8>, String> {
        if !node.children.is_empty() || !inner.is_empty() {
            return Err("runtime claim exit shape".to_string());
        }
        let claim_hex = node
            .get_str("claimProgram")
            .ok_or_else(|| "runtime claim exit missing claimProgram".to_string())?;
        let claim_prog = hex_to_bytes(claim_hex)?;
        let exit_legs = match node.get_str("exitLegs") {
            Some(s) => parse_legs_json_param(s)?,
            None => Vec::new(),
        };
        let minimum_return = node
            .get_bigint("minimumReturn")
            .ok_or_else(|| "runtime claim exit missing minimumReturn".to_string())?;
        let zero = BigInt::from(0u8);
        let tolerance = node.get_bigint("quoteToleranceRawUnits").unwrap_or(&zero);
        encode_runtime_claim_exit_flow(
            executor,
            &node.token_in,
            &node.token_out,
            minimum_return,
            tolerance,
            &claim_prog,
            &exit_legs,
        )
    }
    fn match_trace(&self, _target: &str, _selector: &str) -> bool {
        false
    }
}

pub struct ActualAmountCaseAdapter;
impl ActionAdapter for ActualAmountCaseAdapter {
    fn id(&self) -> &str {
        "actual-amount-case"
    }
    fn is_wrapper(&self) -> bool {
        true
    }
    fn descriptor(&self) -> AdapterDescriptor {
        AdapterDescriptor {
            adapter_id: "actual-amount-case".to_string(),
            lineage: "erc20-infra".to_string(),
            edge_kind: None,
            action: "guard".to_string(),
            can_send_value: false,
            leaves_standing_position_default: false,
        }
    }
    fn encode(
        &self,
        node: &ResolvedPlanNode,
        _executor: &str,
        inner: &[u8],
    ) -> Result<Vec<u8>, String> {
        let quote = node
            .get_bigint("quotedAmountOut")
            .ok_or_else(|| "invalid amount-flow exact case".to_string())?;
        let quote_prefix = node.get_str("mode") == Some("quote-prefix");
        let zero = BigInt::from(0u8);
        let one = BigInt::from(1u8);
        let min_q = if quote_prefix { &zero } else { &one };
        if node.amount <= zero
            || quote <= min_q
            || inner.is_empty()
            || (quote_prefix && (node.amount > max_u256() || quote > &max_u256()))
        {
            return Err("invalid amount-flow exact case".to_string());
        }
        Ok(concat_bytes(&[
            &uint256_to_bytes(&node.amount)?,
            &uint256_to_bytes(quote)?,
            &uint24_to_bytes(inner.len())?,
            inner,
        ]))
    }
    fn match_trace(&self, _target: &str, _selector: &str) -> bool {
        false
    }
}

pub struct ActualAmountStepAdapter;
impl ActionAdapter for ActualAmountStepAdapter {
    fn id(&self) -> &str {
        "actual-amount-step"
    }
    fn is_wrapper(&self) -> bool {
        true
    }
    fn descriptor(&self) -> AdapterDescriptor {
        AdapterDescriptor {
            adapter_id: "actual-amount-step".to_string(),
            lineage: "erc20-infra".to_string(),
            edge_kind: None,
            action: "guard".to_string(),
            can_send_value: false,
            leaves_standing_position_default: false,
        }
    }
    fn encode(
        &self,
        node: &ResolvedPlanNode,
        _executor: &str,
        inner: &[u8],
    ) -> Result<Vec<u8>, String> {
        if node.children.is_empty()
            || node.children.len() > 255
            || node
                .children
                .iter()
                .any(|c| c.adapter_id != "actual-amount-case")
        {
            return Err("invalid amount-flow records".to_string());
        }
        let mut seen = BTreeSet::new();
        for c in &node.children {
            if !seen.insert(c.amount.clone()) {
                return Err("invalid amount-flow token or duplicate input".to_string());
            }
        }
        if node.token_in.eq_ignore_ascii_case(&node.token_out) {
            return Err("invalid amount-flow token or duplicate input".to_string());
        }
        let mut records: Vec<Vec<u8>> = Vec::with_capacity(node.children.len());
        let mut at = 0usize;
        let mut base: Option<&[u8]> = None;
        for _ in &node.children {
            if at + 67 > inner.len() {
                return Err("truncated amount-flow case".to_string());
            }
            let size =
                read_u24(inner, at + 64).ok_or_else(|| "truncated amount-flow case".to_string())?;
            let end = at
                .checked_add(67)
                .and_then(|v| v.checked_add(size))
                .ok_or_else(|| "invalid amount-flow case size".to_string())?;
            if size == 0 || end > inner.len() {
                return Err("invalid amount-flow case size".to_string());
            }
            let script = &inner[at + 67..end];
            let base_slice = *base.get_or_insert(script);
            let mut patch_bytes = Vec::new();
            if base_slice.len() == script.len() {
                let mut i = 0usize;
                while i < script.len() {
                    if base_slice[i] == script[i] {
                        i += 1;
                        continue;
                    }
                    let start = i;
                    i += 1;
                    while i < script.len() && i - start < 255 && base_slice[i] != script[i] {
                        i += 1;
                    }
                    patch_bytes.extend_from_slice(&uint24_to_bytes(start)?);
                    patch_bytes.push((i - start) as u8);
                    patch_bytes.extend_from_slice(&script[start..i]);
                }
            }
            let compact = base_slice.len() == script.len() && patch_bytes.len() < script.len();
            let body: &[u8] = if compact { &patch_bytes } else { script };
            records.push(concat_bytes(&[
                &inner[at..at + 64],
                &[u8::from(compact)],
                &uint24_to_bytes(body.len())?,
                body,
            ]));
            at = end;
        }
        if at != inner.len() {
            return Err("trailing amount-flow records".to_string());
        }
        let base_slice = base.ok_or_else(|| "empty amount-flow step".to_string())?;
        let mut section = concat_bytes(&[&uint24_to_bytes(base_slice.len())?, base_slice]);
        for r in &records {
            section.extend_from_slice(r);
        }
        Ok(concat_bytes(&[
            &address_to_bytes(&node.token_in)?,
            &address_to_bytes(&node.token_out)?,
            &[node.children.len() as u8],
            &uint24_to_bytes(section.len())?,
            &section,
        ]))
    }
    fn match_trace(&self, _target: &str, _selector: &str) -> bool {
        false
    }
}

pub struct ActualAmountFlowAdapter;
impl ActionAdapter for ActualAmountFlowAdapter {
    fn id(&self) -> &str {
        "actual-amount-flow"
    }
    fn is_wrapper(&self) -> bool {
        true
    }
    fn descriptor(&self) -> AdapterDescriptor {
        AdapterDescriptor {
            adapter_id: "actual-amount-flow".to_string(),
            lineage: "erc20-infra".to_string(),
            edge_kind: None,
            action: "guard".to_string(),
            can_send_value: false,
            leaves_standing_position_default: false,
        }
    }
    fn encode(
        &self,
        node: &ResolvedPlanNode,
        _executor: &str,
        inner: &[u8],
    ) -> Result<Vec<u8>, String> {
        if node.children.is_empty()
            || node.children.len() > 6
            || node
                .children
                .iter()
                .any(|c| c.adapter_id != "actual-amount-step")
        {
            return Err("invalid amount-flow records".to_string());
        }
        let mode = node.get_str("mode");
        let quote_prefix = mode == Some("quote-prefix");
        let tol_expected = if quote_prefix {
            BigInt::from(0u8)
        } else {
            BigInt::from(1u8)
        };
        if (mode.is_some() && !quote_prefix)
            || node.amount <= BigInt::from(0u8)
            || node.get_bigint("toleranceRawUnits") != Some(&tol_expected)
            || node.children[0].children.len() != 1
            || node.children[0].children[0].amount != node.amount
            || !node.children[0]
                .token_in
                .eq_ignore_ascii_case(&node.token_in)
            || (!quote_prefix
                && !node
                    .children
                    .last()
                    .is_some_and(|last| last.token_out.eq_ignore_ascii_case(&node.token_in)))
        {
            return Err("invalid amount-flow root".to_string());
        }
        for i in 1..node.children.len() {
            if !node.children[i - 1]
                .token_out
                .eq_ignore_ascii_case(&node.children[i].token_in)
            {
                return Err("disconnected amount-flow".to_string());
            }
        }
        let tol_byte: u8 = if quote_prefix { 0 } else { 1 };
        let payload = concat_bytes(&[
            &uint256_to_bytes(&node.amount)?,
            &[tol_byte, node.children.len() as u8],
            inner,
        ]);
        Ok(concat_bytes(&[
            &[0x09],
            &uint24_to_bytes(payload.len())?,
            &payload,
        ]))
    }
    fn match_trace(&self, _target: &str, _selector: &str) -> bool {
        false
    }
}

/// Validates and resolves native ETH sides (`execution-asset-boundary.ts`).
pub fn execution_native_sides(
    token_in: &str,
    token_out: &str,
    execution_assets: Option<ExecutionAssets>,
) -> Result<Option<NativeSides>, String> {
    let Some(assets) = execution_assets else {
        return Ok(None);
    };
    let input = assets.input == ExecutionAssetKind::Native;
    let output = assets.output == ExecutionAssetKind::Native;
    if !input && !output {
        return Ok(None);
    }
    let in_addr = checksum_address(token_in)?.0;
    let out_addr = checksum_address(token_out)?.0;
    if (input && output) || in_addr == out_addr {
        return Err("execution native graph binding".to_string());
    }
    let native_side_addr = if input { in_addr } else { out_addr };
    if native_side_addr != ADDR_WETH {
        return Err("execution native graph binding".to_string());
    }
    Ok(Some(NativeSides { input, output }))
}

pub struct ExecutionAssetBoundaryAdapter;
impl ActionAdapter for ExecutionAssetBoundaryAdapter {
    fn id(&self) -> &str {
        "execution-asset-boundary"
    }
    fn is_wrapper(&self) -> bool {
        true
    }
    fn descriptor(&self) -> AdapterDescriptor {
        AdapterDescriptor {
            adapter_id: "execution-asset-boundary".to_string(),
            lineage: "erc20-infra".to_string(),
            edge_kind: None,
            action: "guard".to_string(),
            can_send_value: true,
            leaves_standing_position_default: false,
        }
    }
    fn encode(
        &self,
        node: &ResolvedPlanNode,
        executor: &str,
        inner: &[u8],
    ) -> Result<Vec<u8>, String> {
        let target_addr = checksum_address(&node.target)?.0;
        let exec_addr = checksum_address(executor)?.0;
        let min_out = node
            .get_bigint("minAmountOut")
            .ok_or_else(|| "execution asset envelope node".to_string())?;
        let native_in = node
            .get_bool("nativeInput")
            .ok_or_else(|| "execution asset envelope node".to_string())?;
        let native_out = node
            .get_bool("nativeOutput")
            .ok_or_else(|| "execution asset envelope node".to_string())?;
        if target_addr != exec_addr
            || node.children.is_empty()
            || inner.is_empty()
            || node.amount <= BigInt::from(0u8)
            || node.amount > max_u256()
        {
            return Err("execution asset envelope node".to_string());
        }
        let sides = execution_native_sides(
            &node.token_in,
            &node.token_out,
            Some(ExecutionAssets {
                input: if native_in {
                    ExecutionAssetKind::Native
                } else {
                    ExecutionAssetKind::Erc20
                },
                output: if native_out {
                    ExecutionAssetKind::Native
                } else {
                    ExecutionAssetKind::Erc20
                },
            }),
        )?
        .ok_or_else(|| "execution asset envelope".to_string())?;
        let tol = node.get_bigint("inputToleranceRawUnits");
        if let Some(t) = tol {
            assert_execution_rounding(t)?;
        }
        let bal_cd = concat_bytes(&[&[0x70, 0xa0, 0x82, 0x31], &[0u8; 12], exec_addr.as_slice()]);
        let weth_hex = WETH_LOWER;
        let mut p = RuntimeAmountProgram::new();
        p.native_balance(13)?;
        p.call(
            &node.token_in,
            &bal_cd,
            &RuntimeCallSpec {
                is_static: true,
                ..RuntimeCallSpec::default()
            },
        )?
        .load(1, 0)?
        .math(MathOp::Sub, 2, 1, 0)?
        .call(
            &node.token_out,
            &bal_cd,
            &RuntimeCallSpec {
                is_static: true,
                ..RuntimeCallSpec::default()
            },
        )?
        .load(3, 0)?;
        if sides.input {
            let wd_cd = concat_bytes(&[&WETH_WITHDRAW_SELECTOR, &[0u8; 32]]);
            p.call(
                weth_hex,
                &wd_cd,
                &RuntimeCallSpec {
                    patches: vec![CallPatchSpec { offset: 4, reg: 0 }],
                    ..RuntimeCallSpec::default()
                },
            )?;
        }
        let sub_cd = crate::compiler::build_subscript_calldata_bytes(inner)?;
        p.call(executor, &sub_cd, &RuntimeCallSpec::default())?;
        if sides.output {
            p.native_balance(14)?
                .math(MathOp::Sub, 14, 14, 13)?
                .call(
                    weth_hex,
                    &WETH_DEPOSIT_SELECTOR,
                    &RuntimeCallSpec {
                        value_reg: Some(14),
                        ..RuntimeCallSpec::default()
                    },
                )?;
        }
        p.native_balance(14)?.equal(14, 13)?;
        p.call(
            &node.token_in,
            &bal_cd,
            &RuntimeCallSpec {
                is_static: true,
                ..RuntimeCallSpec::default()
            },
        )?
        .load(4, 0)?
        .math(MathOp::Sub, 4, 4, 2)?;
        if let Some(t) = tol {
            p.constant(5, t)?
                .math(MathOp::Sub, 5, 5, 4)?
                .math(MathOp::Sub, 5, 0, 4)?
                .constant(6, &BigInt::from(1u8))?
                .math(MathOp::Sub, 5, 5, 6)?;
        }
        p.call(
            &node.token_out,
            &bal_cd,
            &RuntimeCallSpec {
                is_static: true,
                ..RuntimeCallSpec::default()
            },
        )?
        .load(4, 0)?
        .math(MathOp::Sub, 4, 4, 3)?
        .constant(5, min_out)?
        .math(MathOp::Sub, 4, 4, 5)?;
        runtime_program_script(&p.bytes()?, &node.amount)
    }
    fn match_trace(&self, _target: &str, _selector: &str) -> bool {
        false
    }
}

/// Canonical BotVM adapter registry (`listener/src/adapters/registry.ts` + `index.ts`).
pub struct AdapterRegistry {
    adapters: IndexMap<String, Arc<dyn ActionAdapter>>,
}

impl Default for AdapterRegistry {
    fn default() -> Self {
        Self::production_default()
    }
}

impl AdapterRegistry {
    pub fn empty() -> Self {
        Self {
            adapters: IndexMap::new(),
        }
    }

    pub fn production_default() -> Self {
        let mut reg = Self::empty();
        let built_ins: Vec<Arc<dyn ActionAdapter>> = vec![
            Arc::new(Erc20ApproveAdapter),
            Arc::new(Erc20TransferAdapter),
            Arc::new(AssertBalanceAdapter),
            Arc::new(WethWithdrawAdapter),
            Arc::new(WethDepositValueAdapter),
            Arc::new(WethWithdrawAmountAdapter),
            Arc::new(MorphoFlashAdapter),
            Arc::new(BalancerFlashAdapter),
            Arc::new(RuntimeAmountFlowAdapter),
            Arc::new(RuntimeClaimExitFlowAdapter),
            Arc::new(ActualAmountCaseAdapter),
            Arc::new(ActualAmountStepAdapter),
            Arc::new(ActualAmountFlowAdapter),
            Arc::new(ExecutionAssetBoundaryAdapter),
        ];
        for a in built_ins {
            let _ = reg.register(a);
        }
        reg
    }

    pub fn register(&mut self, adapter: Arc<dyn ActionAdapter>) -> Result<(), String> {
        let id = adapter.id().to_string();
        if self.adapters.contains_key(&id) {
            return Err(format!("adapter already registered: {id}"));
        }
        let desc = adapter.descriptor();
        if desc.adapter_id != id {
            return Err(format!(
                "adapter {id} descriptor id mismatch: {}",
                desc.adapter_id
            ));
        }
        self.adapters.insert(id, adapter);
        Ok(())
    }

    pub fn get(&self, id: &str) -> Result<&Arc<dyn ActionAdapter>, String> {
        self.adapters
            .get(id)
            .ok_or_else(|| format!("unknown adapter: {id}"))
    }

    pub fn contains(&self, id: &str) -> bool {
        self.adapters.contains_key(id)
    }

    pub fn match_call(&self, target: &str, selector: &str) -> Option<&Arc<dyn ActionAdapter>> {
        self.adapters
            .values()
            .find(|a| a.match_trace(target, selector))
    }

    pub fn classify_call(&self, target: &str, selector: &str) -> Option<AdapterDescriptor> {
        self.match_call(target, selector).map(|a| a.descriptor())
    }

    pub fn list_descriptors(&self) -> Vec<AdapterDescriptor> {
        self.adapters.values().map(|a| a.descriptor()).collect()
    }
}

/// Ports `listener/src/searcher/simulator/runtime-program-match.ts`.
pub fn runtime_program_matches_call(
    program: &[u8],
    call_type: Option<&str>,
    call_to: Option<&str>,
    call_input: &[u8],
) -> bool {
    if program.len() < 2 || program[0] != 1 || program.len() > 65_536 {
        return false;
    }
    let mut ip = 1usize;
    let mut matched = false;
    let mut count = 0usize;
    while ip < program.len() {
        count += 1;
        if count > 128 {
            return false;
        }
        let op = program[ip];
        ip += 1;
        if op == 1 {
            if ip + 29 > program.len() {
                return false;
            }
            let target_hex = format!("0x{}", hex::encode(&program[ip..ip + 20]));
            let mode = program[ip + 20];
            let patches = program[ip + 28] as usize;
            ip += 29;
            if ip + patches * 4 + 3 > program.len() {
                return false;
            }
            let mut patch_offsets = Vec::with_capacity(patches);
            for i in 0..patches {
                let Some(off) = read_u24(program, ip + i * 4) else {
                    return false;
                };
                patch_offsets.push(off);
            }
            ip += patches * 4;
            let Some(size) = read_u24(program, ip) else {
                return false;
            };
            ip += 3;
            if ip + size > program.len()
                || patch_offsets
                    .iter()
                    .any(|&off| off < 4 || off.saturating_add(32) > size)
            {
                return false;
            }
            if mode == 0
                && call_type == Some("CALL")
                && call_to.is_some_and(|t| t.eq_ignore_ascii_case(&target_hex))
                && call_input.len() == size
            {
                let mut wildcard = vec![false; size];
                for off in patch_offsets {
                    for slot in &mut wildcard[off..off + 32] {
                        *slot = true;
                    }
                }
                if call_input
                    .iter()
                    .enumerate()
                    .all(|(j, &b)| wildcard[j] || b == program[ip + j])
                {
                    matched = true;
                }
            }
            ip += size;
            continue;
        }
        let size = match op {
            0 => 33usize,
            2 | 6 | 7 => 4,
            3 => 2,
            4 => 73,
            5 => 1,
            _ => return false,
        };
        if ip + size > program.len() {
            return false;
        }
        ip += size;
    }
    matched
}

/// Computes the deterministic settlement flow hash (`listener/src/searcher/simulator/runtime-settlement.ts`).
pub fn compute_runtime_settlement_flow_hash(
    amount: &BigInt,
    minimum_return: &BigInt,
    legs: &[RuntimeFlowLeg],
) -> Result<String, String> {
    runtime_settlement_flow_hash(amount, minimum_return, legs)
}

/// Checks whether a token address is the native ETH sentinel (`address(0)`).
pub fn is_native_eth_sentinel(token: &str) -> bool {
    token.eq_ignore_ascii_case(ZERO_ADDR_LOWER)
}
