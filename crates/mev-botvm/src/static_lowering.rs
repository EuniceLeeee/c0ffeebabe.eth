//! Pure deterministic port of `listener/src/shared/executor/botvm-static-lowering.ts`.
//! Zero JSON, zero N-API, zero `unsafe`, zero raw `SystemTime::now()`.

#![forbid(unsafe_code)]

use num_bigint::{BigInt, Sign};
use std::collections::{BTreeMap, BTreeSet};

const TRANSFER_TOPIC: &str = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const WETH_DEPOSIT_TOPIC: &str =
    "0xe1fffcc4923d04b559f4d29a8bfc6cda04eb5b0d3c460751c2402c5c5cc9109c";
const WETH_WITHDRAWAL_TOPIC: &str =
    "0x7fcf532c15f0a6db0bd6d0e038bea71d30d808c7d98cb3bf7268a95bf5081b65";
const WETH_ADDRESS: &str = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
const ZERO_ADDRESS: &str = "0x0000000000000000000000000000000000000000";
const UNIV4_POOL_MANAGER: &str = "0x000000000004444c5dc75cb358380d2e3de08a90";
const MORPHO_ADDRESS: &str = "0xbbbbbbbbbb9cc5e90e3b3af64bdaf62c37eeffcb";

const MAX_U256_BYTES: [u8; 32] = [0xff; 32];

fn max_u256() -> BigInt {
    BigInt::from_bytes_be(Sign::Plus, &MAX_U256_BYTES)
}

fn max_u96() -> BigInt {
    (BigInt::from(1u8) << 96u32) - BigInt::from(1u8)
}

fn mask_128() -> BigInt {
    (BigInt::from(1u8) << 128u32) - BigInt::from(1u8)
}

fn is_ignored_dynamic_static_selector(sel: &str) -> bool {
    matches!(sel, "0x70a08231" | "0xdd62ed3e" | "0x0902f1ac")
}

fn is_immutable_static_call_selector(sel: &str) -> bool {
    matches!(
        sel,
        "0xc6610657"
            | "0x23746eb8"
            | "0xb9947eb0"
            | "0xb739953e"
            | "0x5d6362bb"
            | "0x4010f777"
            | "0xb7791bf2"
            | "0xbcdb4dad"
            | "0x313ce567"
            | "0xc55dae63"
            | "0xb16a19de"
            | "0x7535d246"
            | "0x93d9d94c"
            | "0x2a943945"
            | "0x0fc63d10"
            | "0x5f64b55b"
            | "0x22be3de1"
            | "0x2c8ce6bc"
            | "0xa5a4dcf7"
            | "0xa77576ef"
            | "0x308d1b6d"
    )
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PlanStaticCallSpec {
    pub target: String,
    pub data: String,
    pub immutable: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StaticLoweringSimLog {
    pub address: String,
    pub topics: Vec<String>,
    pub data: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LoweredHopAmounts {
    pub token_in: String,
    pub token_out: String,
    pub amount_in: BigInt,
    pub amount_out: BigInt,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StaticLoweringResult {
    pub script: Vec<u8>,
    pub script_hex: String,
    pub lowered_legs: usize,
    pub fallback_legs: usize,
    pub hop_amounts: Vec<LoweredHopAmounts>,
    pub omitted_allowances: usize,
    pub emitted_allowances: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedFlowLeg {
    pub token_in: String,
    pub token_out: String,
    pub program: Vec<u8>,
    pub input_mode: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClaimExitAmounts {
    pub claimed_amount: BigInt,
    pub exit_hop_amounts: Vec<LoweredHopAmounts>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AllowancePair {
    pub token: String,
    pub spender: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BotVmCallTraceFrame {
    pub call_type: String,
    pub from: String,
    pub to: Option<String>,
    pub value: Option<BigInt>,
    pub input: Vec<u8>,
    pub output: Vec<u8>,
    pub calls: Vec<BotVmCallTraceFrame>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LoweredCallTreeResult {
    pub script: Vec<u8>,
    pub script_hex: String,
    pub call_count: usize,
    pub callback_count: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FusedUniV4Result {
    pub script: Vec<u8>,
    pub fused_count: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MorphoBypassMode {
    UniV3Flash,
    UniV4Flash,
    UniV2Flash,
    UniV4Netted,
    UniV3LastFlash,
    UniV4LastFlash,
}

impl MorphoBypassMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::UniV3Flash => "univ3-flash",
            Self::UniV4Flash => "univ4-flash",
            Self::UniV2Flash => "univ2-flash",
            Self::UniV4Netted => "univ4-netted",
            Self::UniV3LastFlash => "univ3-last-flash",
            Self::UniV4LastFlash => "univ4-last-flash",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MorphoBypassResult {
    pub script: Vec<u8>,
    pub script_hex: String,
    pub mode: MorphoBypassMode,
}

/// Typed representation of a `ResolvedPlanNode` for zero-JSON lowering.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LoweringPlanNode {
    pub adapter_id: String,
    pub target: String,
    pub token_in: String,
    pub token_out: String,
    pub amount: BigInt,
    pub legs: Option<Vec<ParsedFlowLeg>>,
    pub has_settlement_program: bool,
    pub claim_program: Option<Vec<u8>>,
    pub exit_legs: Option<Vec<ParsedFlowLeg>>,
    pub minimum_return: Option<BigInt>,
    pub spender: Option<String>,
    pub minimum_allowance: Option<BigInt>,
    pub param_amount: Option<BigInt>,
    pub to: Option<String>,
    pub children: Vec<LoweringPlanNode>,
}

// ─── Byte Helpers ──────────────────────────────────────────────────────────

pub fn hex_to_bytes_lenient(s: &str) -> Vec<u8> {
    let clean = s
        .strip_prefix("0x")
        .or_else(|| s.strip_prefix("0X"))
        .unwrap_or(s);
    hex::decode(clean).unwrap_or_default()
}

pub fn bytes_to_hex(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(2 + bytes.len() * 2);
    out.push_str("0x");
    out.push_str(&hex::encode(bytes));
    out
}

fn concat_slices(parts: &[&[u8]]) -> Vec<u8> {
    let total: usize = parts.iter().map(|p| p.len()).sum();
    let mut out = Vec::with_capacity(total);
    for p in parts {
        out.extend_from_slice(p);
    }
    out
}

fn read_u16(buf: &[u8], off: usize) -> usize {
    ((buf[off] as usize) << 8) | (buf[off + 1] as usize)
}

fn read_u24(buf: &[u8], off: usize) -> usize {
    ((buf[off] as usize) << 16) | ((buf[off + 1] as usize) << 8) | (buf[off + 2] as usize)
}

fn read_u96(buf: &[u8], off: usize) -> BigInt {
    BigInt::from_bytes_be(Sign::Plus, &buf[off..off + 12])
}

fn read_u256(buf: &[u8], off: usize) -> BigInt {
    BigInt::from_bytes_be(Sign::Plus, &buf[off..off + 32])
}

fn u256_to_usize(v: &BigInt) -> Option<usize> {
    if v.sign() == Sign::Minus {
        return None;
    }
    let digits = v.to_u64_digits().1;
    match digits.as_slice() {
        [] => Some(0),
        [lo] if *lo < (1u64 << 53) => usize::try_from(*lo).ok(),
        _ => None,
    }
}

fn read_address_hex(buf: &[u8], off: usize) -> String {
    bytes_to_hex(&buf[off..off + 20])
}

fn selector_of(data: &[u8]) -> String {
    if data.len() < 4 {
        "0x".to_string()
    } else {
        bytes_to_hex(&data[..4])
    }
}

fn u16_be(n: usize) -> Option<[u8; 2]> {
    if n > 0xffff {
        return None;
    }
    Some([((n >> 8) & 0xff) as u8, (n & 0xff) as u8])
}

fn u24_be(n: usize) -> Option<[u8; 3]> {
    if n > 0x00ff_ffff {
        return None;
    }
    Some([
        ((n >> 16) & 0xff) as u8,
        ((n >> 8) & 0xff) as u8,
        (n & 0xff) as u8,
    ])
}

fn bigint_to_fixed_be<const N: usize>(v: &BigInt) -> Option<[u8; N]> {
    if v.sign() == Sign::Minus {
        return None;
    }
    let (_, raw) = v.to_bytes_be();
    if raw.len() > N {
        return None;
    }
    let mut out = [0u8; N];
    out[N - raw.len()..].copy_from_slice(&raw);
    Some(out)
}

fn addr_20(addr: &str) -> Result<[u8; 20], String> {
    let clean = addr.strip_prefix("0x").unwrap_or(addr);
    if !clean.len().is_multiple_of(2) {
        return Err(format!("odd hex length: {}", clean.len()));
    }
    let bytes = hex::decode(clean).map_err(|e| format!("invalid hex: {e}"))?;
    if bytes.len() != 20 {
        return Err(format!("address must be 20 bytes, got {}", bytes.len()));
    }
    let mut out = [0u8; 20];
    out.copy_from_slice(&bytes);
    Ok(out)
}

fn encode_call(target: &str, data: &[u8]) -> Option<Vec<u8>> {
    let addr = addr_20(target).ok()?;
    let len = u24_be(data.len())?;
    Some(concat_slices(&[&[0x00], &addr, &len, data]))
}

fn encode_call_value(target: &str, value: &BigInt, data: &[u8]) -> Option<Vec<u8>> {
    if value.sign() == Sign::Minus || value > &max_u96() {
        return None;
    }
    let addr = addr_20(target).ok()?;
    let val = bigint_to_fixed_be::<12>(value)?;
    let len = u24_be(data.len())?;
    Some(concat_slices(&[&[0x01], &addr, &val, &len, data]))
}

fn encode_set_field2(offset: usize) -> Option<Vec<u8>> {
    let off = u24_be(offset)?;
    Some(concat_slices(&[&[0x02], &off]))
}

fn encode_return(data: &[u8]) -> Option<Vec<u8>> {
    let len = u24_be(data.len())?;
    Some(concat_slices(&[&[0x03], &len, data]))
}

fn encode_clear_state() -> Vec<u8> {
    vec![0x05]
}

fn encode_assert_balance_gte(token: &str, threshold: &BigInt) -> Option<Vec<u8>> {
    let tok = addr_20(token).ok()?;
    let thr = bigint_to_fixed_be::<32>(threshold)?;
    Some(concat_slices(&[&[0x08], &tok, &thr]))
}

fn encode_call_cb(field2: usize, target: &str, data: &[u8]) -> Option<Vec<u8>> {
    if field2 == 0 || field2 > 0xffff || data.len() > 0xffff {
        return None;
    }
    let f2 = u16_be(field2)?;
    let addr = addr_20(target).ok()?;
    let len = u16_be(data.len())?;
    Some(concat_slices(&[&[0x11], &f2, &addr, &len, data]))
}

fn encode_runtime_program_script(program: &[u8], amount: &BigInt) -> Option<Vec<u8>> {
    let amt = bigint_to_fixed_be::<32>(amount)?;
    let len = u24_be(program.len())?;
    Some(concat_slices(&[&[0x0e], &amt, &len, program]))
}

/// Encode BotVM v2 opcode `0x0a ENSURE_ALLOWANCE` (105 bytes).
pub fn encode_ensure_allowance(
    token: &str,
    spender: &str,
    minimum: &BigInt,
    grant: Option<&BigInt>,
) -> Result<Vec<u8>, String> {
    let min_b = bigint_to_fixed_be::<32>(minimum).ok_or_else(|| {
        if minimum.sign() == Sign::Minus {
            format!("uint256 negative: {minimum}")
        } else {
            format!("uint256 overflow: {minimum}")
        }
    })?;
    let g_bytes = match grant {
        Some(g) => bigint_to_fixed_be::<32>(g).ok_or_else(|| {
            if g.sign() == Sign::Minus {
                format!("uint256 negative: {g}")
            } else {
                format!("uint256 overflow: {g}")
            }
        })?,
        None => MAX_U256_BYTES,
    };
    let tok = addr_20(token)?;
    let sp = addr_20(spender)?;
    Ok(concat_slices(&[&[0x0a], &tok, &sp, &min_b, &g_bytes]))
}

// ─── Log Extraction ────────────────────────────────────────────────────────

fn topic_address(topic: &str) -> Option<String> {
    let body = topic.strip_prefix("0x")?;
    if body.len() != 64 || !body.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    Some(format!("0x{}", body[24..].to_lowercase()))
}

fn parse_log_u256(data: &str) -> Option<BigInt> {
    let body = data.strip_prefix("0x")?;
    if body.len() != 64 || !body.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let bytes = hex::decode(body).ok()?;
    Some(BigInt::from_bytes_be(Sign::Plus, &bytes))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum FlowEventKind {
    Credit,
    Debit,
}

struct FlowTokenEvent {
    kind: FlowEventKind,
    token: String,
    amount: BigInt,
}

fn extract_executor_token_events(
    logs: &[StaticLoweringSimLog],
    executor_lower: &str,
) -> Vec<FlowTokenEvent> {
    let zero = BigInt::from(0u8);
    let mut events = Vec::new();
    for log in logs {
        let addr = log.address.to_lowercase();
        if addr.is_empty() {
            continue;
        }
        let Some(t0_raw) = log.topics.first() else {
            continue;
        };
        let t0 = t0_raw.to_lowercase();
        if t0.is_empty() {
            continue;
        }
        if t0 == TRANSFER_TOPIC && log.topics.len() >= 3 {
            let (Some(from), Some(to), Some(amt)) = (
                topic_address(&log.topics[1]),
                topic_address(&log.topics[2]),
                parse_log_u256(&log.data),
            ) else {
                continue;
            };
            if amt <= zero || from == to {
                continue;
            }
            if from == executor_lower {
                events.push(FlowTokenEvent {
                    kind: FlowEventKind::Debit,
                    token: addr.clone(),
                    amount: amt.clone(),
                });
            }
            if to == executor_lower {
                events.push(FlowTokenEvent {
                    kind: FlowEventKind::Credit,
                    token: addr,
                    amount: amt,
                });
            }
        } else if t0 == WETH_DEPOSIT_TOPIC && addr == WETH_ADDRESS && log.topics.len() >= 2 {
            let (Some(dst), Some(amt)) = (topic_address(&log.topics[1]), parse_log_u256(&log.data))
            else {
                continue;
            };
            if dst == executor_lower && amt > zero {
                events.push(FlowTokenEvent {
                    kind: FlowEventKind::Debit,
                    token: ZERO_ADDRESS.to_string(),
                    amount: amt.clone(),
                });
                events.push(FlowTokenEvent {
                    kind: FlowEventKind::Credit,
                    token: WETH_ADDRESS.to_string(),
                    amount: amt,
                });
            }
        } else if t0 == WETH_WITHDRAWAL_TOPIC && addr == WETH_ADDRESS && log.topics.len() >= 2 {
            let (Some(src), Some(amt)) = (topic_address(&log.topics[1]), parse_log_u256(&log.data))
            else {
                continue;
            };
            if src == executor_lower && amt > zero {
                events.push(FlowTokenEvent {
                    kind: FlowEventKind::Debit,
                    token: WETH_ADDRESS.to_string(),
                    amount: amt.clone(),
                });
                events.push(FlowTokenEvent {
                    kind: FlowEventKind::Credit,
                    token: ZERO_ADDRESS.to_string(),
                    amount: amt,
                });
            }
        }
    }
    events
}

pub fn extract_claim_exit_hop_amounts_from_sim_logs(
    claim_token: &str,
    settlement_token: &str,
    exit_legs: &[ParsedFlowLeg],
    net_profit: &BigInt,
    executor: &str,
    logs: &[StaticLoweringSimLog],
) -> Option<ClaimExitAmounts> {
    let zero = BigInt::from(0u8);
    if net_profit <= &zero || exit_legs.len() > 4 {
        return None;
    }
    let exec = executor.to_lowercase();
    let claim_tok = claim_token.to_lowercase();
    let settle_tok = settlement_token.to_lowercase();
    let events = extract_executor_token_events(logs, &exec);

    if exit_legs.is_empty() {
        if claim_tok != settle_tok {
            return None;
        }
        if claim_tok != ZERO_ADDRESS {
            let mut sum = BigInt::from(0u8);
            for ev in &events {
                if ev.kind == FlowEventKind::Credit && ev.token == claim_tok {
                    sum += &ev.amount;
                }
            }
            if &sum != net_profit {
                return None;
            }
        }
        return Some(ClaimExitAmounts {
            claimed_amount: net_profit.clone(),
            exit_hop_amounts: Vec::new(),
        });
    }

    if claim_tok == ZERO_ADDRESS {
        return None;
    }
    let claim_idx = events.iter().position(|ev| {
        ev.kind == FlowEventKind::Credit && ev.token == claim_tok && ev.amount > zero
    })?;
    let claimed_amount = events[claim_idx].amount.clone();
    let mut cursor = claim_idx + 1;
    let mut cur_in = claimed_amount.clone();
    let mut exit_hop_amounts = Vec::with_capacity(exit_legs.len());

    for (i, leg) in exit_legs.iter().enumerate() {
        let tok_in = leg.token_in.to_lowercase();
        let tok_out = leg.token_out.to_lowercase();
        if i == 0 && tok_in != claim_tok {
            return None;
        }
        if i + 1 == exit_legs.len() {
            if tok_out != settle_tok {
                return None;
            }
            if tok_out != ZERO_ADDRESS {
                let matched = events[cursor..].iter().any(|ev| {
                    ev.kind == FlowEventKind::Credit
                        && ev.token == tok_out
                        && &ev.amount == net_profit
                });
                if !matched {
                    let mut sum = BigInt::from(0u8);
                    for ev in &events[cursor..] {
                        if ev.kind == FlowEventKind::Credit && ev.token == tok_out {
                            sum += &ev.amount;
                        }
                    }
                    if &sum != net_profit {
                        return None;
                    }
                }
            }
            exit_hop_amounts.push(LoweredHopAmounts {
                token_in: tok_in,
                token_out: tok_out,
                amount_in: cur_in,
                amount_out: net_profit.clone(),
            });
            break;
        }

        let rel_idx = events[cursor..]
            .iter()
            .position(|ev| ev.kind == FlowEventKind::Credit && ev.token == tok_out)?;
        let matched_idx = cursor + rel_idx;
        let out_amt = events[matched_idx].amount.clone();
        if out_amt <= zero {
            return None;
        }
        exit_hop_amounts.push(LoweredHopAmounts {
            token_in: tok_in,
            token_out: tok_out,
            amount_in: cur_in,
            amount_out: out_amt.clone(),
        });
        cursor = matched_idx + 1;
        cur_in = out_amt;
    }

    Some(ClaimExitAmounts {
        claimed_amount,
        exit_hop_amounts,
    })
}

pub fn extract_hop_amounts_from_sim_logs(
    legs: &[ParsedFlowLeg],
    flash_amount: &BigInt,
    net_profit: &BigInt,
    executor: &str,
    has_flash_loan_wrapper: bool,
    logs: &[StaticLoweringSimLog],
) -> Option<Vec<LoweredHopAmounts>> {
    let zero = BigInt::from(0u8);
    if legs.is_empty() || flash_amount <= &zero || net_profit < &zero {
        return None;
    }
    let exec = executor.to_lowercase();
    let flash_token = legs[0].token_in.to_lowercase();
    let events = extract_executor_token_events(logs, &exec);

    let mut cursor = 0usize;
    if has_flash_loan_wrapper {
        let idx = events.iter().position(|ev| {
            ev.kind == FlowEventKind::Credit
                && ev.token == flash_token
                && &ev.amount == flash_amount
        })?;
        cursor = idx + 1;
    }

    let mut result = Vec::with_capacity(legs.len());
    let mut cur_in = flash_amount.clone();
    for (i, leg) in legs.iter().enumerate() {
        let tok_in = leg.token_in.to_lowercase();
        let tok_out = leg.token_out.to_lowercase();
        if i + 1 == legs.len() {
            let expected_last_out = flash_amount + net_profit;
            if expected_last_out <= zero {
                return None;
            }
            if tok_out != ZERO_ADDRESS {
                let matched = events[cursor..].iter().any(|ev| {
                    ev.kind == FlowEventKind::Credit
                        && ev.token == tok_out
                        && ev.amount == expected_last_out
                });
                if !matched {
                    let mut sum = BigInt::from(0u8);
                    for ev in &events[cursor..] {
                        if ev.kind == FlowEventKind::Credit && ev.token == tok_out {
                            sum += &ev.amount;
                        }
                    }
                    if sum != expected_last_out {
                        return None;
                    }
                }
            }
            result.push(LoweredHopAmounts {
                token_in: tok_in,
                token_out: tok_out,
                amount_in: cur_in,
                amount_out: expected_last_out,
            });
            break;
        }

        let rel_idx = events[cursor..]
            .iter()
            .position(|ev| ev.kind == FlowEventKind::Credit && ev.token == tok_out)?;
        let matched_idx = cursor + rel_idx;
        let out_amt = events[matched_idx].amount.clone();
        if out_amt <= zero {
            return None;
        }
        result.push(LoweredHopAmounts {
            token_in: tok_in,
            token_out: tok_out,
            amount_in: cur_in,
            amount_out: out_amt.clone(),
        });
        cursor = matched_idx + 1;
        cur_in = out_amt;
    }

    Some(result)
}

// ─── ABI Splicing & Symbolic Program Lowering ──────────────────────────────

fn splice_trailing_abi_bytes(
    calldata: &[u8],
    outgoing_offset: usize,
    replacement: &[u8],
) -> Option<Vec<u8>> {
    if outgoing_offset < 36 || outgoing_offset > calldata.len() {
        return None;
    }
    let orig_len = u256_to_usize(&read_u256(calldata, outgoing_offset - 32))?;
    let orig_padded = (orig_len + 31) & !31;
    let orig_end = outgoing_offset.checked_add(orig_padded)?;
    let new_padded = (replacement.len() + 31) & !31;
    let pad = vec![0u8; new_padded - replacement.len()];
    let new_len_word = bigint_to_fixed_be::<32>(&BigInt::from(replacement.len()))?;
    if orig_end == calldata.len() {
        return Some(concat_slices(&[
            &calldata[..outgoing_offset - 32],
            &new_len_word,
            replacement,
            &pad,
        ]));
    }
    if orig_end + 32 > calldata.len() {
        return None;
    }
    let target_rel = BigInt::from(outgoing_offset - 36);
    let next_rel = BigInt::from(orig_end - 4);
    let max_head_words = 12usize.min((outgoing_offset - 36) / 32);
    for w in 0..max_head_words.saturating_sub(1) {
        if read_u256(calldata, 4 + w * 32) != target_rel {
            continue;
        }
        if read_u256(calldata, 4 + (w + 1) * 32) != next_rel {
            continue;
        }
        let tail_len = u256_to_usize(&read_u256(calldata, orig_end))?;
        let tail_padded = (tail_len + 31) & !31;
        if orig_end + 32 + tail_padded != calldata.len() {
            return None;
        }
        let delta = BigInt::from(new_padded) - BigInt::from(orig_padded);
        let updated_next_rel = &next_rel + &delta;
        if updated_next_rel < BigInt::from(32u8) {
            return None;
        }
        let mut prefix = calldata[..outgoing_offset - 32].to_vec();
        prefix[4 + (w + 1) * 32..4 + (w + 2) * 32]
            .copy_from_slice(&bigint_to_fixed_be::<32>(&updated_next_rel)?);
        return Some(concat_slices(&[
            &prefix,
            &new_len_word,
            replacement,
            &pad,
            &calldata[orig_end..],
        ]));
    }
    None
}

struct LowerCounters {
    omitted_allowances: usize,
    emitted_allowances: usize,
}

struct SymbolicLowerCtx<'a> {
    amount_in: BigInt,
    amount_out: BigInt,
    warm_allowances: Option<&'a BTreeSet<String>>,
    resolved_static_calls: Option<&'a BTreeMap<String, String>>,
    callback_calldata: Option<&'a BTreeMap<usize, BigInt>>,
    depth: usize,
}

fn eval_math_op(kind: u8, a: &BigInt, b: &BigInt) -> Option<BigInt> {
    let mask = max_u256();
    let zero = BigInt::from(0u8);
    match kind {
        0 => {
            let v = a + b;
            (v <= mask).then_some(v)
        }
        1 => (a >= b).then(|| a - b),
        2 => {
            let v = a * b;
            (v <= mask).then_some(v)
        }
        3 => (b > &zero).then(|| a / b),
        4 => {
            if b <= &BigInt::from(255u8) {
                let shift = u256_to_usize(b)?;
                Some(a >> shift)
            } else {
                None
            }
        }
        5 => Some(a & b),
        6 => {
            if (a >> 255usize) == zero {
                let two256 = BigInt::from(1u8) << 256u32;
                Some((two256 - a) & mask)
            } else {
                None
            }
        }
        7 => Some(BigInt::from(u8::from(a == b))),
        8 => Some(if a <= b { a.clone() } else { b.clone() }),
        _ => None,
    }
}

fn signed_neg_u256(v: &BigInt) -> BigInt {
    let two256 = BigInt::from(1u8) << 256u32;
    let mask = max_u256();
    (two256 - (v & &mask)) & mask
}

fn lower_runtime_amount_program(
    program: &[u8],
    ctx: &SymbolicLowerCtx<'_>,
    counters: &mut LowerCounters,
) -> Option<Vec<u8>> {
    if ctx.depth > 4 || program.len() < 2 || program[0] != 1 {
        return None;
    }

    let mut regs: [Option<BigInt>; 16] = std::array::from_fn(|_| Some(BigInt::from(0u8)));
    regs[0] = Some(ctx.amount_in.clone());

    let mut emitted: Vec<Vec<u8>> = Vec::new();
    let mut last_ret_word0: Option<BigInt> = None;
    let mut last_ret_word1: Option<BigInt> = None;
    let mut last_ret_bytes: Option<Vec<u8>> = None;

    let mut p = 1usize;
    let mut instr = 0usize;
    while p < program.len() {
        instr += 1;
        if instr > 128 {
            return None;
        }
        let op = program[p];
        p += 1;

        match op {
            0 => {
                if p + 33 > program.len() {
                    return None;
                }
                let dst = program[p] as usize;
                p += 1;
                if dst > 15 {
                    return None;
                }
                regs[dst] = Some(read_u256(program, p));
                p += 32;
            }
            2 => {
                if p + 4 > program.len() {
                    return None;
                }
                let kind = program[p];
                let dst = program[p + 1] as usize;
                let a = program[p + 2] as usize;
                let b = program[p + 3] as usize;
                p += 4;
                if dst > 15 || a > 15 || b > 15 {
                    return None;
                }
                match (&regs[a], &regs[b]) {
                    (Some(va), Some(vb)) => {
                        regs[dst] = Some(eval_math_op(kind, va, vb)?);
                    }
                    _ => {
                        regs[dst] = None;
                    }
                }
            }
            3 => {
                if p + 2 > program.len() {
                    return None;
                }
                let a = program[p] as usize;
                let b = program[p + 1] as usize;
                p += 2;
                if a > 15 || b > 15 {
                    return None;
                }
                if let (Some(va), Some(vb)) = (&regs[a], &regs[b]) {
                    if va != vb {
                        return None;
                    }
                }
            }
            4 => {
                if p + 73 > program.len() {
                    return None;
                }
                let token = read_address_hex(program, p);
                let spender = read_address_hex(program, p + 20);
                let amt_reg = program[p + 40] as usize;
                let grant = read_u256(program, p + 41);
                p += 73;
                if amt_reg > 15 {
                    return None;
                }
                let req = regs[amt_reg].as_ref()?;
                if req <= &BigInt::from(0u8) {
                    return None;
                }
                let key = format!("{}:{}", token.to_lowercase(), spender.to_lowercase());
                if ctx.warm_allowances.is_some_and(|w| w.contains(&key)) {
                    counters.omitted_allowances += 1;
                } else {
                    emitted
                        .push(encode_ensure_allowance(&token, &spender, req, Some(&grant)).ok()?);
                    counters.emitted_allowances += 1;
                }
            }
            5 => {
                if p + 1 > program.len() {
                    return None;
                }
                let dst = program[p] as usize;
                p += 1;
                if dst > 15 {
                    return None;
                }
                regs[dst] = None;
            }
            6 => {
                if p + 4 > program.len() {
                    return None;
                }
                let dst = program[p] as usize;
                let offset = read_u24(program, p + 1);
                p += 4;
                if dst > 15 {
                    return None;
                }
                if let Some(ref rb) = last_ret_bytes {
                    if offset + 32 <= rb.len() {
                        regs[dst] = Some(read_u256(rb, offset));
                    } else if offset == 0 {
                        regs[dst] = last_ret_word0.clone();
                    } else if offset == 32 {
                        regs[dst] = last_ret_word1.clone();
                    } else {
                        regs[dst] = None;
                    }
                } else if offset == 0 {
                    regs[dst] = last_ret_word0.clone();
                } else if offset == 32 {
                    regs[dst] = last_ret_word1.clone();
                } else {
                    regs[dst] = None;
                }
            }
            7 => {
                if p + 4 > program.len() {
                    return None;
                }
                let dst = program[p] as usize;
                let offset = read_u24(program, p + 1);
                p += 4;
                if dst > 15 {
                    return None;
                }
                regs[dst] = ctx.callback_calldata.and_then(|m| m.get(&offset).cloned());
            }
            8 => {
                if p + 6 > program.len() {
                    return None;
                }
                let in_reg = program[p] as usize;
                let out_reg = program[p + 1] as usize;
                let read_only = program[p + 2];
                let len = read_u24(program, p + 3);
                p += 6;
                if p + len > program.len() || in_reg > 15 || out_reg > 15 {
                    return None;
                }
                let sub = &program[p..p + len];
                p += len;
                if read_only == 1 {
                    regs[out_reg] = None;
                    continue;
                }
                let in_val = regs[in_reg].as_ref()?.clone();
                let sub_ctx = SymbolicLowerCtx {
                    amount_in: in_val.clone(),
                    amount_out: ctx.amount_out.clone(),
                    warm_allowances: ctx.warm_allowances,
                    resolved_static_calls: ctx.resolved_static_calls,
                    callback_calldata: ctx.callback_calldata,
                    depth: ctx.depth + 1,
                };
                let lowered_sub = lower_runtime_amount_program(sub, &sub_ctx, counters)?;
                emitted.push(lowered_sub);
                regs[out_reg] = Some(in_val);
            }
            9 => {
                if p + 33 > program.len() {
                    return None;
                }
                p += 33;
            }
            10 => {
                if p + 23 > program.len() {
                    return None;
                }
                let target = read_address_hex(program, p);
                let len = read_u24(program, p + 20);
                p += 23;
                if p + len > program.len() {
                    return None;
                }
                let data = &program[p..p + len];
                p += len;
                emitted.push(encode_call(&target, data)?);
                last_ret_word0 = None;
                last_ret_word1 = None;
                last_ret_bytes = None;
            }
            11 => {
                if p + 36 > program.len() {
                    return None;
                }
                p += 36;
            }
            1 => {
                if p + 29 > program.len() {
                    return None;
                }
                let target = read_address_hex(program, p);
                let mode = program[p + 20];
                let value_reg = program[p + 21];
                let incoming = read_u24(program, p + 22);
                let outgoing = read_u24(program, p + 25);
                let patch_count = program[p + 28] as usize;
                p += 29;
                if mode == 2 {
                    return None;
                }
                if p + patch_count * 4 + 3 > program.len() {
                    return None;
                }
                let mut patches = Vec::with_capacity(patch_count);
                for _ in 0..patch_count {
                    let offset = read_u24(program, p);
                    let reg = program[p + 3] as usize;
                    p += 4;
                    if reg > 15 {
                        return None;
                    }
                    patches.push((offset, reg));
                }
                let len = read_u24(program, p);
                p += 3;
                if p + len > program.len() {
                    return None;
                }
                let raw_cd = &program[p..p + len];
                p += len;

                if mode == 1 {
                    last_ret_word0 = None;
                    last_ret_word1 = None;
                    last_ret_bytes = None;
                    if patches.is_empty() {
                        if let Some(resolved_map) = ctx.resolved_static_calls {
                            if !resolved_map.is_empty() {
                                let key =
                                    format!("{}:{}", target.to_lowercase(), bytes_to_hex(raw_cd));
                                if let Some(res_hex) = resolved_map.get(&key) {
                                    if let Some(body) = res_hex.strip_prefix("0x") {
                                        if !body.is_empty()
                                            && body.len().is_multiple_of(2)
                                            && body.bytes().all(|b| b.is_ascii_hexdigit())
                                        {
                                            let ret_bytes = hex_to_bytes_lenient(res_hex);
                                            if ret_bytes.len() >= 32 {
                                                last_ret_word0 = Some(read_u256(&ret_bytes, 0));
                                                last_ret_word1 = (ret_bytes.len() >= 64)
                                                    .then(|| read_u256(&ret_bytes, 32));
                                                last_ret_bytes = Some(ret_bytes);
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                    continue;
                }

                let call_val = if value_reg == 255 {
                    BigInt::from(0u8)
                } else {
                    regs[value_reg as usize].as_ref()?.clone()
                };
                let sel = selector_of(raw_cd);

                if incoming == 0 {
                    let mut patched = raw_cd.to_vec();
                    for &(off, reg) in &patches {
                        if off < 4 || off + 32 > patched.len() {
                            return None;
                        }
                        let v = match &regs[reg] {
                            Some(val) => val.clone(),
                            None => {
                                if sel == "0x022c0d9f"
                                    && patches.len() == 1
                                    && (off == 4 || off == 36)
                                {
                                    ctx.amount_out.clone()
                                } else {
                                    return None;
                                }
                            }
                        };
                        patched[off..off + 32].copy_from_slice(&bigint_to_fixed_be::<32>(&v)?);
                    }
                    if call_val == BigInt::from(0u8) {
                        emitted.push(encode_call(&target, &patched)?);
                    } else {
                        emitted.push(encode_call_value(&target, &call_val, &patched)?);
                    }

                    last_ret_bytes = None;
                    if sel == "0xf3cd914c" && patched.len() >= 228 {
                        let zero_for_one = read_u256(&patched, 4 + 5 * 32) != BigInt::from(0u8);
                        let m128 = mask_128();
                        let two128 = BigInt::from(1u8) << 128u32;
                        let neg_in = (&two128 - (&ctx.amount_in & &m128)) & &m128;
                        let pos_out = &ctx.amount_out & &m128;
                        let (d0, d1) = if zero_for_one {
                            (neg_in, pos_out)
                        } else {
                            (pos_out, neg_in)
                        };
                        last_ret_word0 = Some((d0 << 128u32) | d1);
                        last_ret_word1 = None;
                    } else if sel == "0x11da60b4" {
                        last_ret_word0 = Some(ctx.amount_in.clone());
                        last_ret_word1 = None;
                    } else {
                        last_ret_word0 = None;
                        last_ret_word1 = None;
                    }
                } else {
                    if outgoing < 36 || outgoing > raw_cd.len() {
                        return None;
                    }
                    let script_len = u256_to_usize(&read_u256(raw_cd, outgoing - 32))?;
                    if outgoing + script_len > raw_cd.len() {
                        return None;
                    }
                    let mut patched = raw_cd.to_vec();
                    for &(off, reg) in &patches {
                        if off < 4 || off + 32 > patched.len() {
                            return None;
                        }
                        let v = regs[reg].as_ref()?;
                        patched[off..off + 32].copy_from_slice(&bigint_to_fixed_be::<32>(v)?);
                    }
                    let nested = &patched[outgoing..outgoing + script_len];
                    if nested.len() < 38 || nested[0] != 0x0e {
                        return None;
                    }
                    let inner_len = read_u24(nested, 33);
                    if 36 + inner_len > nested.len() {
                        return None;
                    }
                    let inner_prog = &nested[36..36 + inner_len];
                    let trailing = &nested[36 + inner_len..];
                    if !trailing.is_empty() {
                        if trailing.len() < 4 || trailing[0] != 0x03 {
                            return None;
                        }
                        let ret_len = read_u24(trailing, 1);
                        if 4 + ret_len != trailing.len() {
                            return None;
                        }
                    }

                    let mut cb_cd = BTreeMap::new();
                    if (sel == "0x128acb08" || sel == "0xe24f0884") && patched.len() >= 100 {
                        let zfo = read_u256(&patched, 36) != BigInt::from(0u8);
                        let neg_out = signed_neg_u256(&ctx.amount_out);
                        if zfo {
                            cb_cd.insert(4, ctx.amount_in.clone());
                            cb_cd.insert(36, neg_out);
                        } else {
                            cb_cd.insert(4, neg_out);
                            cb_cd.insert(36, ctx.amount_in.clone());
                        }
                    } else if sel == "0x24b31a0c" && patched.len() >= 100 {
                        let zfo = read_u256(&patched, 68) != BigInt::from(0u8);
                        let neg_out = signed_neg_u256(&ctx.amount_out);
                        if zfo {
                            cb_cd.insert(4, ctx.amount_in.clone());
                            cb_cd.insert(36, neg_out);
                        } else {
                            cb_cd.insert(4, neg_out);
                            cb_cd.insert(36, ctx.amount_in.clone());
                        }
                    } else if sel == "0x2ec31fbc" && patched.len() >= 132 {
                        cb_cd.insert(4, read_u256(&patched, 4));
                        cb_cd.insert(36, read_u256(&patched, 36));
                        cb_cd.insert(68, ctx.amount_in.clone());
                        cb_cd.insert(100, ctx.amount_out.clone());
                    }

                    let cb_ctx = SymbolicLowerCtx {
                        amount_in: ctx.amount_in.clone(),
                        amount_out: ctx.amount_out.clone(),
                        warm_allowances: ctx.warm_allowances,
                        resolved_static_calls: ctx.resolved_static_calls,
                        callback_calldata: Some(&cb_cd),
                        depth: ctx.depth + 1,
                    };
                    let lowered_inner =
                        lower_runtime_amount_program(inner_prog, &cb_ctx, counters)?;
                    let clear = encode_clear_state();
                    let lowered_cb = concat_slices(&[&clear, &lowered_inner, trailing]);
                    let spliced = splice_trailing_abi_bytes(&patched, outgoing, &lowered_cb)?;
                    emitted.push(encode_set_field2(incoming)?);
                    if call_val == BigInt::from(0u8) {
                        emitted.push(encode_call(&target, &spliced)?);
                    } else {
                        emitted.push(encode_call_value(&target, &call_val, &spliced)?);
                    }
                    emitted.push(encode_clear_state());
                    last_ret_word0 = None;
                    last_ret_word1 = None;
                    last_ret_bytes = None;
                }
            }
            _ => return None,
        }
    }

    let refs: Vec<&[u8]> = emitted.iter().map(Vec::as_slice).collect();
    Some(concat_slices(&refs))
}

struct OuterFundingCall<'a> {
    provider: String,
    incoming_offset: usize,
    outgoing_offset: usize,
    call_data: &'a [u8],
}

fn parse_outer_funding_call(compiled_root: &[u8]) -> Option<OuterFundingCall<'_>> {
    if compiled_root.len() < 40 || compiled_root[0] != 0x0e {
        return None;
    }
    let prog_len = read_u24(compiled_root, 33);
    if 36 + prog_len != compiled_root.len() {
        return None;
    }
    let prog = &compiled_root[36..];
    if prog.len() < 2 || prog[0] != 1 {
        return None;
    }
    let mut p = 1usize;
    while p < prog.len() {
        let op = prog[p];
        p += 1;
        if op == 9 {
            if p + 33 > prog.len() {
                return None;
            }
            p += 33;
            continue;
        }
        if op == 1 {
            if p + 29 > prog.len() {
                return None;
            }
            let provider = read_address_hex(prog, p);
            let mode = prog[p + 20];
            let value_reg = prog[p + 21];
            let incoming_offset = read_u24(prog, p + 22);
            let outgoing_offset = read_u24(prog, p + 25);
            let patch_count = prog[p + 28];
            p += 29;
            if mode != 0
                || value_reg != 255
                || incoming_offset == 0
                || outgoing_offset < 36
                || patch_count != 0
            {
                return None;
            }
            if p + 3 > prog.len() {
                return None;
            }
            let len = read_u24(prog, p);
            p += 3;
            if p + len != prog.len() {
                return None;
            }
            return Some(OuterFundingCall {
                provider,
                incoming_offset,
                outgoing_offset,
                call_data: &prog[p..p + len],
            });
        }
        return None;
    }
    None
}

pub struct LowerPlanRequest<'a> {
    pub root: &'a LoweringPlanNode,
    pub compiled_root_script: &'a [u8],
    pub executor: &'a str,
    pub net_profit: &'a BigInt,
    pub logs: &'a [StaticLoweringSimLog],
    pub warm_allowances: Option<&'a BTreeSet<String>>,
    pub resolved_static_calls: Option<&'a BTreeMap<String, String>>,
    pub pre_profit_token_balance: Option<&'a BigInt>,
}

pub fn lower_resolved_plan_to_direct_script(
    req: &LowerPlanRequest<'_>,
) -> Option<StaticLoweringResult> {
    let (
        root,
        compiled_root_script,
        executor,
        net_profit,
        logs,
        warm_allowances,
        resolved_static_calls,
        pre_profit_token_balance,
    ) = (
        req.root,
        req.compiled_root_script,
        req.executor,
        req.net_profit,
        req.logs,
        req.warm_allowances,
        req.resolved_static_calls,
        req.pre_profit_token_balance,
    );
    let zero = BigInt::from(0u8);
    if net_profit <= &zero {
        return None;
    }

    if root.adapter_id == "runtime-claim-exit-flow" {
        let claim_prog = root.claim_program.as_ref()?;
        let exit_legs = root.exit_legs.as_ref()?;
        if !root.children.is_empty() || root.amount != zero || exit_legs.len() > 4 {
            return None;
        }
        let settle_tok = root.token_out.to_lowercase();
        let pre_bal = pre_profit_token_balance?;
        if settle_tok == ZERO_ADDRESS || pre_bal < &zero {
            return None;
        }
        let min_ret = root
            .minimum_return
            .clone()
            .unwrap_or_else(|| BigInt::from(1u8));
        if min_ret < BigInt::from(1u8) || net_profit < &min_ret {
            return None;
        }
        let min_post = pre_bal + &min_ret;
        if min_post > max_u256() {
            return None;
        }
        let claim_amts = extract_claim_exit_hop_amounts_from_sim_logs(
            &root.token_in,
            &root.token_out,
            exit_legs,
            net_profit,
            executor,
            logs,
        )?;
        let mut counters = LowerCounters {
            omitted_allowances: 0,
            emitted_allowances: 0,
        };
        let mut chunks: Vec<Vec<u8>> = Vec::new();
        let mut lowered_legs = 0usize;
        let mut fallback_legs = 0usize;

        let claim_ctx = SymbolicLowerCtx {
            amount_in: BigInt::from(0u8),
            amount_out: claim_amts.claimed_amount.clone(),
            warm_allowances,
            resolved_static_calls,
            callback_calldata: None,
            depth: 0,
        };
        match lower_runtime_amount_program(claim_prog, &claim_ctx, &mut counters) {
            Some(lowered) if !lowered.is_empty() => {
                chunks.push(lowered);
                lowered_legs += 1;
            }
            _ => {
                chunks.push(encode_runtime_program_script(claim_prog, &zero)?);
                fallback_legs += 1;
            }
        }

        for (i, leg) in exit_legs.iter().enumerate() {
            let amts = &claim_amts.exit_hop_amounts[i];
            let ctx = SymbolicLowerCtx {
                amount_in: amts.amount_in.clone(),
                amount_out: amts.amount_out.clone(),
                warm_allowances,
                resolved_static_calls,
                callback_calldata: None,
                depth: 0,
            };
            match lower_runtime_amount_program(&leg.program, &ctx, &mut counters) {
                Some(lowered) if !lowered.is_empty() => {
                    chunks.push(lowered);
                    lowered_legs += 1;
                }
                _ => {
                    chunks.push(encode_runtime_program_script(
                        &leg.program,
                        &amts.amount_in,
                    )?);
                    fallback_legs += 1;
                }
            }
        }
        if lowered_legs == 0 {
            return None;
        }
        chunks.push(encode_assert_balance_gte(&root.token_out, &min_post)?);
        let refs: Vec<&[u8]> = chunks.iter().map(Vec::as_slice).collect();
        let raw_script = concat_slices(&refs);
        let fused = fuse_consecutive_univ4_unlocks(&raw_script, executor);
        let mut hop_amounts = Vec::with_capacity(1 + claim_amts.exit_hop_amounts.len());
        hop_amounts.push(LoweredHopAmounts {
            token_in: root.token_in.to_lowercase(),
            token_out: root.token_in.to_lowercase(),
            amount_in: BigInt::from(0u8),
            amount_out: claim_amts.claimed_amount,
        });
        hop_amounts.extend(claim_amts.exit_hop_amounts);
        let script_hex = bytes_to_hex(&fused.script);
        return Some(StaticLoweringResult {
            script: fused.script,
            script_hex,
            lowered_legs,
            fallback_legs,
            hop_amounts,
            omitted_allowances: counters.omitted_allowances,
            emitted_allowances: counters.emitted_allowances,
        });
    }

    let is_direct_flow = root.adapter_id == "runtime-amount-flow";
    let flow_node = if is_direct_flow {
        root
    } else {
        root.children
            .iter()
            .find(|c| c.adapter_id == "runtime-amount-flow")?
    };
    if flow_node.has_settlement_program {
        return None;
    }
    let legs = flow_node.legs.as_ref()?;
    if legs.is_empty() || legs.len() > 6 {
        return None;
    }

    let hop_amounts = extract_hop_amounts_from_sim_logs(
        legs,
        &flow_node.amount,
        net_profit,
        executor,
        !is_direct_flow,
        logs,
    )?;
    if hop_amounts.len() != legs.len() {
        return None;
    }

    let mut counters = LowerCounters {
        omitted_allowances: 0,
        emitted_allowances: 0,
    };
    let mut lowered_hop_chunks: Vec<Vec<u8>> = Vec::with_capacity(legs.len());
    let mut lowered_legs = 0usize;
    let mut fallback_legs = 0usize;

    for (i, leg) in legs.iter().enumerate() {
        let amts = &hop_amounts[i];
        let ctx = SymbolicLowerCtx {
            amount_in: amts.amount_in.clone(),
            amount_out: amts.amount_out.clone(),
            warm_allowances,
            resolved_static_calls,
            callback_calldata: None,
            depth: 0,
        };
        match lower_runtime_amount_program(&leg.program, &ctx, &mut counters) {
            Some(lowered) if !lowered.is_empty() => {
                lowered_hop_chunks.push(lowered);
                lowered_legs += 1;
            }
            _ => {
                lowered_hop_chunks.push(encode_runtime_program_script(
                    &leg.program,
                    &amts.amount_in,
                )?);
                fallback_legs += 1;
            }
        }
    }

    if is_direct_flow {
        if lowered_legs == 0 {
            return None;
        }
        let refs: Vec<&[u8]> = lowered_hop_chunks.iter().map(Vec::as_slice).collect();
        let raw_script = concat_slices(&refs);
        let fused = fuse_consecutive_univ4_unlocks(&raw_script, executor);
        let script_hex = bytes_to_hex(&fused.script);
        return Some(StaticLoweringResult {
            script: fused.script,
            script_hex,
            lowered_legs,
            fallback_legs,
            hop_amounts,
            omitted_allowances: counters.omitted_allowances,
            emitted_allowances: counters.emitted_allowances,
        });
    }

    let outer = parse_outer_funding_call(compiled_root_script)?;
    let mut repayment_chunks: Vec<Vec<u8>> = Vec::new();
    for child in &root.children {
        if std::ptr::eq(child, flow_node) || child.adapter_id == "assert-balance" {
            continue;
        }
        if child.adapter_id == "erc20-approve" {
            let spender = child.spender.as_deref().unwrap_or("").to_lowercase();
            let token = child.target.to_lowercase();
            if spender.is_empty() || token.is_empty() {
                return None;
            }
            let min_allow = child.minimum_allowance.as_ref().unwrap_or(&child.amount);
            let grant = child.param_amount.as_ref();
            if warm_allowances.is_some_and(|w| w.contains(&format!("{token}:{spender}"))) {
                counters.omitted_allowances += 1;
            } else {
                repayment_chunks
                    .push(encode_ensure_allowance(&token, &spender, min_allow, grant).ok()?);
                counters.emitted_allowances += 1;
            }
        } else if child.adapter_id == "erc20-transfer" {
            let to = child.to.as_deref().unwrap_or("");
            let amt = child.param_amount.as_ref().unwrap_or(&child.amount);
            if to.is_empty() || amt <= &zero {
                return None;
            }
            let to_bytes = addr_20(to).ok()?;
            let amt_bytes = bigint_to_fixed_be::<32>(amt)?;
            let xfer_data =
                concat_slices(&[&[0xa9, 0x05, 0x9c, 0xbb], &[0u8; 12], &to_bytes, &amt_bytes]);
            repayment_chunks.push(encode_call(&child.target, &xfer_data)?);
        } else {
            return None;
        }
    }

    let clear = encode_clear_state();
    let mut inner_refs: Vec<&[u8]> =
        Vec::with_capacity(1 + lowered_hop_chunks.len() + repayment_chunks.len());
    inner_refs.push(&clear);
    for c in &lowered_hop_chunks {
        inner_refs.push(c);
    }
    for c in &repayment_chunks {
        inner_refs.push(c);
    }
    let inner_payload = concat_slices(&inner_refs);
    let spliced_outer =
        splice_trailing_abi_bytes(outer.call_data, outer.outgoing_offset, &inner_payload)?;
    let set_f2 = encode_set_field2(outer.incoming_offset)?;
    let outer_call = encode_call(&outer.provider, &spliced_outer)?;
    let raw_script = concat_slices(&[&set_f2, &outer_call, &clear]);
    let fused = fuse_consecutive_univ4_unlocks(&raw_script, executor);
    if fused.script.len() >= compiled_root_script.len() {
        return None;
    }
    let script_hex = bytes_to_hex(&fused.script);
    Some(StaticLoweringResult {
        script: fused.script,
        script_hex,
        lowered_legs,
        fallback_legs,
        hop_amounts,
        omitted_allowances: counters.omitted_allowances,
        emitted_allowances: counters.emitted_allowances,
    })
}

// ─── Allowance & Static Call Collectors ────────────────────────────────────

pub fn collect_plan_allowance_pairs(root: &LoweringPlanNode) -> Vec<AllowancePair> {
    let mut seen = BTreeSet::new();
    let mut out = Vec::new();
    let mut add = |tok_raw: &str, sp_raw: &str| {
        let token = tok_raw.to_lowercase();
        let spender = sp_raw.to_lowercase();
        let key = format!("{token}:{spender}");
        if seen.insert(key) {
            out.push(AllowancePair { token, spender });
        }
    };

    fn scan_prog(prog: &[u8], depth: usize, add: &mut impl FnMut(&str, &str)) {
        if depth > 4 || prog.len() < 2 || prog[0] != 1 {
            return;
        }
        let mut p = 1usize;
        let mut instr = 0usize;
        while p < prog.len() && instr < 128 {
            instr += 1;
            let op = prog[p];
            p += 1;
            match op {
                0 | 9 => p += 33,
                2 | 6 | 7 => p += 4,
                3 => p += 2,
                4 => {
                    if p + 73 > prog.len() {
                        return;
                    }
                    add(&read_address_hex(prog, p), &read_address_hex(prog, p + 20));
                    p += 73;
                }
                5 => p += 1,
                8 => {
                    if p + 6 > prog.len() {
                        return;
                    }
                    let len = read_u24(prog, p + 3);
                    p += 6;
                    if p + len > prog.len() {
                        return;
                    }
                    scan_prog(&prog[p..p + len], depth + 1, add);
                    p += len;
                }
                10 => {
                    if p + 23 > prog.len() {
                        return;
                    }
                    p += 23 + read_u24(prog, p + 20);
                }
                11 => p += 36,
                1 => {
                    if p + 29 > prog.len() {
                        return;
                    }
                    let mode = prog[p + 20];
                    let pc = prog[p + 28] as usize;
                    p += 29 + if mode == 2 { 3 } else { 0 } + pc * 4;
                    if p + 3 > prog.len() {
                        return;
                    }
                    p += 3 + read_u24(prog, p);
                }
                _ => return,
            }
        }
    }

    fn visit(node: &LoweringPlanNode, add: &mut impl FnMut(&str, &str)) {
        if node.adapter_id == "erc20-approve" {
            if let Some(ref sp) = node.spender {
                if !sp.is_empty() {
                    add(&node.target, sp);
                }
            }
        } else if node.adapter_id == "runtime-amount-flow" {
            if let Some(ref legs) = node.legs {
                for leg in legs {
                    scan_prog(&leg.program, 0, add);
                }
            }
        } else if node.adapter_id == "runtime-claim-exit-flow" {
            if let Some(ref cp) = node.claim_program {
                scan_prog(cp, 0, add);
            }
            if let Some(ref legs) = node.exit_legs {
                for leg in legs {
                    scan_prog(&leg.program, 0, add);
                }
            }
        }
        for c in &node.children {
            visit(c, add);
        }
    }

    visit(root, &mut add);
    out
}

pub fn collect_needed_plan_static_calls(
    root: &LoweringPlanNode,
    executor: &str,
    net_profit: &BigInt,
    logs: &[StaticLoweringSimLog],
    warm_allowances: Option<&BTreeSet<String>>,
    resolved_static_calls: Option<&BTreeMap<String, String>>,
) -> Vec<PlanStaticCallSpec> {
    if net_profit <= &BigInt::from(0u8) {
        return Vec::new();
    }
    let (legs, hop_amounts): (Vec<ParsedFlowLeg>, Vec<LoweredHopAmounts>) =
        if root.adapter_id == "runtime-claim-exit-flow" {
            let (Some(claim_prog), Some(exit_legs)) = (&root.claim_program, &root.exit_legs) else {
                return Vec::new();
            };
            if exit_legs.len() > 4 {
                return Vec::new();
            }
            let Some(ca) = extract_claim_exit_hop_amounts_from_sim_logs(
                &root.token_in,
                &root.token_out,
                exit_legs,
                net_profit,
                executor,
                logs,
            ) else {
                return Vec::new();
            };
            let mut ls = Vec::with_capacity(1 + exit_legs.len());
            ls.push(ParsedFlowLeg {
                token_in: root.token_in.clone(),
                token_out: root.token_in.clone(),
                program: claim_prog.clone(),
                input_mode: None,
            });
            ls.extend(exit_legs.iter().cloned());
            let mut ha = Vec::with_capacity(1 + ca.exit_hop_amounts.len());
            ha.push(LoweredHopAmounts {
                token_in: root.token_in.to_lowercase(),
                token_out: root.token_in.to_lowercase(),
                amount_in: BigInt::from(0u8),
                amount_out: ca.claimed_amount,
            });
            ha.extend(ca.exit_hop_amounts);
            (ls, ha)
        } else {
            let is_direct = root.adapter_id == "runtime-amount-flow";
            let Some(flow_node) = (if is_direct {
                Some(root)
            } else {
                root.children
                    .iter()
                    .find(|c| c.adapter_id == "runtime-amount-flow")
            }) else {
                return Vec::new();
            };
            if flow_node.has_settlement_program {
                return Vec::new();
            }
            let Some(legs) = &flow_node.legs else {
                return Vec::new();
            };
            if legs.is_empty() || legs.len() > 6 {
                return Vec::new();
            }
            let Some(ha) = extract_hop_amounts_from_sim_logs(
                legs,
                &flow_node.amount,
                net_profit,
                executor,
                !is_direct,
                logs,
            ) else {
                return Vec::new();
            };
            (legs.clone(), ha)
        };

    if hop_amounts.len() != legs.len() {
        return Vec::new();
    }

    let mut seen = BTreeSet::new();
    let mut needed = Vec::new();

    fn scan_static(
        prog: &[u8],
        depth: usize,
        resolved: Option<&BTreeMap<String, String>>,
        seen: &mut BTreeSet<String>,
        needed: &mut Vec<PlanStaticCallSpec>,
    ) {
        if depth > 4 || prog.len() < 2 || prog[0] != 1 {
            return;
        }
        let mut p = 1usize;
        let mut instr = 0usize;
        while p < prog.len() && instr < 128 {
            instr += 1;
            let op = prog[p];
            p += 1;
            match op {
                0 | 9 => p += 33,
                2 | 6 | 7 => p += 4,
                3 => p += 2,
                4 => p += 73,
                5 => p += 1,
                8 => {
                    if p + 6 > prog.len() {
                        return;
                    }
                    let len = read_u24(prog, p + 3);
                    p += 6;
                    if p + len > prog.len() {
                        return;
                    }
                    scan_static(&prog[p..p + len], depth + 1, resolved, seen, needed);
                    p += len;
                }
                10 => {
                    if p + 23 > prog.len() {
                        return;
                    }
                    p += 23 + read_u24(prog, p + 20);
                }
                11 => p += 36,
                1 => {
                    if p + 29 > prog.len() {
                        return;
                    }
                    let target = read_address_hex(prog, p).to_lowercase();
                    let mode = prog[p + 20];
                    let pc = prog[p + 28] as usize;
                    p += 29 + if mode == 2 { 3 } else { 0 } + pc * 4;
                    if p + 3 > prog.len() {
                        return;
                    }
                    let dlen = read_u24(prog, p);
                    p += 3;
                    if p + dlen > prog.len() {
                        return;
                    }
                    let raw_data = &prog[p..p + dlen];
                    p += dlen;
                    if mode == 1 && pc == 0 && dlen >= 4 {
                        let sel = selector_of(raw_data);
                        if !is_ignored_dynamic_static_selector(&sel) {
                            let data = bytes_to_hex(raw_data);
                            let key = format!("{target}:{data}");
                            if !seen.contains(&key)
                                && !resolved.is_some_and(|m| m.contains_key(&key))
                            {
                                seen.insert(key);
                                needed.push(PlanStaticCallSpec {
                                    target,
                                    data,
                                    immutable: is_immutable_static_call_selector(&sel),
                                });
                            }
                        }
                    }
                }
                _ => return,
            }
        }
    }

    for (i, leg) in legs.iter().enumerate() {
        let amts = &hop_amounts[i];
        let mut counters = LowerCounters {
            omitted_allowances: 0,
            emitted_allowances: 0,
        };
        let ctx = SymbolicLowerCtx {
            amount_in: amts.amount_in.clone(),
            amount_out: amts.amount_out.clone(),
            warm_allowances,
            resolved_static_calls,
            callback_calldata: None,
            depth: 0,
        };
        let lowered = lower_runtime_amount_program(&leg.program, &ctx, &mut counters);
        if lowered.as_ref().is_none_or(Vec::is_empty) {
            scan_static(
                &leg.program,
                0,
                resolved_static_calls,
                &mut seen,
                &mut needed,
            );
        }
    }
    needed
}

// ─── Call-Tree Lowering ────────────────────────────────────────────────────

fn find_abi_bytes_match(outer_cd: &[u8], cb_cd: &[u8]) -> Option<(usize, usize)> {
    if outer_cd.len() < 68 || cb_cd.len() < 68 {
        return None;
    }
    let max_cb = 8usize.min((cb_cd.len() - 4) / 32);
    for w in 0..max_cb {
        let rel = u256_to_usize(&read_u256(cb_cd, 4 + w * 32))?;
        if rel < 32 || (rel & 31) != 0 {
            continue;
        }
        let len_pos = 4 + rel;
        if len_pos + 32 > cb_cd.len() {
            continue;
        }
        let Some(cb_len) = u256_to_usize(&read_u256(cb_cd, len_pos)) else {
            continue;
        };
        let incoming = len_pos + 32;
        if cb_len < 2 || incoming + cb_len > cb_cd.len() {
            continue;
        }
        let cb_bytes = &cb_cd[incoming..incoming + cb_len];

        let max_out = 10usize.min((outer_cd.len() - 4) / 32);
        for ow in 0..max_out {
            let Some(o_rel) = u256_to_usize(&read_u256(outer_cd, 4 + ow * 32)) else {
                continue;
            };
            if o_rel < 32 || (o_rel & 31) != 0 {
                continue;
            }
            let o_len_pos = 4 + o_rel;
            if o_len_pos + 32 > outer_cd.len() {
                continue;
            }
            let Some(o_len) = u256_to_usize(&read_u256(outer_cd, o_len_pos)) else {
                continue;
            };
            let outgoing = o_len_pos + 32;
            let o_padded = (o_len + 31) & !31;
            if o_len != cb_len || outgoing + o_padded != outer_cd.len() {
                continue;
            }
            if cb_bytes == &outer_cd[outgoing..outgoing + o_len] {
                return Some((outgoing, incoming));
            }
        }
    }
    None
}

fn find_nested_executor_callback<'a>(
    calls: &'a [BotVmCallTraceFrame],
    exec_lower: &str,
) -> Option<&'a BotVmCallTraceFrame> {
    for c in calls {
        if c.call_type == "CALL"
            && c.to
                .as_deref()
                .is_some_and(|t| t.to_lowercase() == exec_lower)
            && c.input.len() > 4
        {
            return Some(c);
        }
        if let Some(deeper) = find_nested_executor_callback(&c.calls, exec_lower) {
            return Some(deeper);
        }
    }
    None
}

pub fn lower_call_tree_to_direct_script(
    trace: &BotVmCallTraceFrame,
    executor: &str,
    warm_allowances: Option<&BTreeSet<String>>,
) -> Option<LoweredCallTreeResult> {
    let exec_lower = executor.to_lowercase();
    if trace.to.as_deref()?.to_lowercase() != exec_lower {
        return None;
    }

    let mut call_count = 0usize;
    let mut callback_count = 0usize;

    fn lower_frame(
        frame: &BotVmCallTraceFrame,
        depth: usize,
        exec_lower: &str,
        warm: Option<&BTreeSet<String>>,
        call_count: &mut usize,
        callback_count: &mut usize,
    ) -> Option<Vec<u8>> {
        if depth > 6 {
            return None;
        }
        let zero = BigInt::from(0u8);
        let one = BigInt::from(1u8);
        let mut chunks: Vec<Vec<u8>> = Vec::new();
        for child in &frame.calls {
            if child.from.to_lowercase() != exec_lower || child.call_type != "CALL" {
                continue;
            }
            let Some(ref to_raw) = child.to else {
                continue;
            };
            let target = to_raw.to_lowercase();
            if target.is_empty() || target == exec_lower {
                continue;
            }
            let raw_in = &child.input;
            let value = child.value.as_ref().unwrap_or(&zero);
            if let Some(cb) = find_nested_executor_callback(&child.calls, exec_lower) {
                let (outgoing, incoming) = find_abi_bytes_match(raw_in, &cb.input)?;
                let inner_ops =
                    lower_frame(cb, depth + 1, exec_lower, warm, call_count, callback_count)?;
                let clear = encode_clear_state();
                let ret_chunk = if !cb.output.is_empty() {
                    encode_return(&cb.output)?
                } else {
                    Vec::new()
                };
                let lowered_cb = concat_slices(&[&clear, &inner_ops, &ret_chunk]);
                let spliced = splice_trailing_abi_bytes(raw_in, outgoing, &lowered_cb)?;
                chunks.push(encode_set_field2(incoming)?);
                if value == &zero {
                    chunks.push(encode_call(&target, &spliced)?);
                } else {
                    chunks.push(encode_call_value(&target, value, &spliced)?);
                }
                chunks.push(encode_clear_state());
                *call_count += 1;
                *callback_count += 1;
            } else {
                if value == &zero && raw_in.len() == 68 && raw_in[0..4] == [0x09, 0x5e, 0xa7, 0xb3]
                {
                    let spender = read_address_hex(raw_in, 16);
                    let grant = read_u256(raw_in, 36);
                    if grant > zero {
                        if !warm.is_some_and(|w| {
                            w.contains(&format!("{target}:{}", spender.to_lowercase()))
                        }) {
                            chunks.push(
                                encode_ensure_allowance(&target, &spender, &one, Some(&grant))
                                    .ok()?,
                            );
                            *call_count += 1;
                        }
                        continue;
                    }
                }
                if value == &zero {
                    chunks.push(encode_call(&target, raw_in)?);
                } else {
                    chunks.push(encode_call_value(&target, value, raw_in)?);
                }
                *call_count += 1;
            }
        }
        let refs: Vec<&[u8]> = chunks.iter().map(Vec::as_slice).collect();
        Some(concat_slices(&refs))
    }

    let raw_script = lower_frame(
        trace,
        0,
        &exec_lower,
        warm_allowances,
        &mut call_count,
        &mut callback_count,
    )?;
    if raw_script.is_empty() {
        return None;
    }
    let fused = fuse_consecutive_univ4_unlocks(&raw_script, executor);
    let script_hex = bytes_to_hex(&fused.script);
    Some(LoweredCallTreeResult {
        script: fused.script,
        script_hex,
        call_count,
        callback_count: callback_count.saturating_sub(fused.fused_count),
    })
}

// ─── Direct-Script AST & Peephole Optimizers ───────────────────────────────

#[derive(Debug, Clone)]
enum DirectOp {
    Call {
        target: String,
        data: Vec<u8>,
        value: BigInt,
    },
    SetField2 {
        offset: usize,
    },
    ClearState,
    Return {
        data: Vec<u8>,
    },
    CallCb {
        field2: usize,
        target: String,
        data: Vec<u8>,
    },
    EnsureAllowance {
        token: String,
        spender: String,
        raw: Vec<u8>,
    },
    Raw {
        bytes: Vec<u8>,
    },
}

fn parse_direct_script_ops(script: &[u8]) -> Option<Vec<DirectOp>> {
    let mut ops = Vec::new();
    let mut ip = 0usize;
    let mut count = 0usize;
    while ip < script.len() {
        count += 1;
        if count > 256 {
            return None;
        }
        let op = script[ip];
        ip += 1;
        match op {
            0x00 => {
                if ip + 23 > script.len() {
                    return None;
                }
                let target = read_address_hex(script, ip).to_lowercase();
                let len = read_u24(script, ip + 20);
                ip += 23;
                if ip + len > script.len() {
                    return None;
                }
                ops.push(DirectOp::Call {
                    target,
                    data: script[ip..ip + len].to_vec(),
                    value: BigInt::from(0u8),
                });
                ip += len;
            }
            0x01 => {
                if ip + 35 > script.len() {
                    return None;
                }
                let target = read_address_hex(script, ip).to_lowercase();
                let value = read_u96(script, ip + 20);
                let len = read_u24(script, ip + 32);
                ip += 35;
                if ip + len > script.len() {
                    return None;
                }
                ops.push(DirectOp::Call {
                    target,
                    data: script[ip..ip + len].to_vec(),
                    value,
                });
                ip += len;
            }
            0x02 => {
                if ip + 3 > script.len() {
                    return None;
                }
                ops.push(DirectOp::SetField2 {
                    offset: read_u24(script, ip),
                });
                ip += 3;
            }
            0x03 => {
                if ip + 3 > script.len() {
                    return None;
                }
                let len = read_u24(script, ip);
                ip += 3;
                if ip + len > script.len() {
                    return None;
                }
                ops.push(DirectOp::Return {
                    data: script[ip..ip + len].to_vec(),
                });
                ip += len;
            }
            0x04 => ops.push(DirectOp::Raw {
                bytes: script[ip - 1..ip].to_vec(),
            }),
            0x05 => ops.push(DirectOp::ClearState),
            0x08 => {
                if ip + 52 > script.len() {
                    return None;
                }
                ops.push(DirectOp::Raw {
                    bytes: script[ip - 1..ip + 52].to_vec(),
                });
                ip += 52;
            }
            0x0a => {
                if ip + 104 > script.len() {
                    return None;
                }
                ops.push(DirectOp::EnsureAllowance {
                    token: read_address_hex(script, ip).to_lowercase(),
                    spender: read_address_hex(script, ip + 20).to_lowercase(),
                    raw: script[ip - 1..ip + 104].to_vec(),
                });
                ip += 104;
            }
            0x0e => {
                if ip + 35 > script.len() {
                    return None;
                }
                let len = read_u24(script, ip + 32);
                if ip + 35 + len > script.len() {
                    return None;
                }
                ops.push(DirectOp::Raw {
                    bytes: script[ip - 1..ip + 35 + len].to_vec(),
                });
                ip += 35 + len;
            }
            0x11 => {
                if ip + 24 > script.len() {
                    return None;
                }
                let field2 = read_u16(script, ip);
                let target = read_address_hex(script, ip + 2).to_lowercase();
                let len = read_u16(script, ip + 22);
                ip += 24;
                if field2 == 0 || ip + len > script.len() {
                    return None;
                }
                ops.push(DirectOp::CallCb {
                    field2,
                    target,
                    data: script[ip..ip + len].to_vec(),
                });
                ip += len;
            }
            _ => return None,
        }
    }
    Some(ops)
}

fn encode_direct_script_ops(ops: &[DirectOp]) -> Option<Vec<u8>> {
    let mut parts: Vec<Vec<u8>> = Vec::with_capacity(ops.len());
    let zero = BigInt::from(0u8);
    for op in ops {
        match op {
            DirectOp::Call {
                target,
                data,
                value,
            } => {
                if value == &zero {
                    parts.push(encode_call(target, data)?);
                } else {
                    parts.push(encode_call_value(target, value, data)?);
                }
            }
            DirectOp::SetField2 { offset } => parts.push(encode_set_field2(*offset)?),
            DirectOp::ClearState => parts.push(encode_clear_state()),
            DirectOp::Return { data } => parts.push(encode_return(data)?),
            DirectOp::CallCb {
                field2,
                target,
                data,
            } => parts.push(encode_call_cb(*field2, target, data)?),
            DirectOp::EnsureAllowance { raw, .. } => parts.push(raw.clone()),
            DirectOp::Raw { bytes } => parts.push(bytes.clone()),
        }
    }
    let refs: Vec<&[u8]> = parts.iter().map(Vec::as_slice).collect();
    Some(concat_slices(&refs))
}

fn find_trailing_abi_bytes(calldata: &[u8]) -> Option<(usize, &[u8])> {
    if calldata.len() < 68 {
        return None;
    }
    let max_words = 10usize.min((calldata.len() - 4) / 32);
    for w in (0..max_words).rev() {
        let Some(rel) = u256_to_usize(&read_u256(calldata, 4 + w * 32)) else {
            continue;
        };
        if rel < 32 || (rel & 31) != 0 {
            continue;
        }
        let len_pos = 4 + rel;
        if len_pos + 32 > calldata.len() {
            continue;
        }
        let Some(len) = u256_to_usize(&read_u256(calldata, len_pos)) else {
            continue;
        };
        let outgoing = len_pos + 32;
        let padded = (len + 31) & !31;
        if len > 0 && outgoing + padded == calldata.len() {
            return Some((outgoing, &calldata[outgoing..outgoing + len]));
        }
    }
    for w in 0..max_words.saturating_sub(1) {
        let Some(rel) = u256_to_usize(&read_u256(calldata, 4 + w * 32)) else {
            continue;
        };
        if rel < 32 || (rel & 31) != 0 {
            continue;
        }
        let len_pos = 4 + rel;
        if len_pos + 32 > calldata.len() {
            continue;
        }
        let Some(len) = u256_to_usize(&read_u256(calldata, len_pos)) else {
            continue;
        };
        let outgoing = len_pos + 32;
        let padded = (len + 31) & !31;
        let end_pos = outgoing + padded;
        if len == 0 || end_pos + 32 > calldata.len() {
            continue;
        }
        let Some(next_rel) = u256_to_usize(&read_u256(calldata, 4 + (w + 1) * 32)) else {
            continue;
        };
        if next_rel != end_pos - 4 {
            continue;
        }
        let Some(tail_len) = u256_to_usize(&read_u256(calldata, end_pos)) else {
            continue;
        };
        let tail_padded = (tail_len + 31) & !31;
        if end_pos + 32 + tail_padded == calldata.len() {
            return Some((outgoing, &calldata[outgoing..outgoing + len]));
        }
    }
    None
}

#[derive(Clone)]
struct ParsedCallbackBlock {
    start_idx: usize,
    end_idx: usize,
    field2: usize,
    target: String,
    data: Vec<u8>,
    value: BigInt,
    is_call_cb: bool,
}

fn match_callback_block_at(ops: &[DirectOp], i: usize) -> Option<ParsedCallbackBlock> {
    match ops.get(i)? {
        DirectOp::CallCb {
            field2,
            target,
            data,
        } => Some(ParsedCallbackBlock {
            start_idx: i,
            end_idx: i + 1,
            field2: *field2,
            target: target.clone(),
            data: data.clone(),
            value: BigInt::from(0u8),
            is_call_cb: true,
        }),
        DirectOp::SetField2 { offset } if i + 2 < ops.len() => {
            if let (
                DirectOp::Call {
                    target,
                    data,
                    value,
                },
                DirectOp::ClearState,
            ) = (&ops[i + 1], &ops[i + 2])
            {
                Some(ParsedCallbackBlock {
                    start_idx: i,
                    end_idx: i + 3,
                    field2: *offset,
                    target: target.clone(),
                    data: data.clone(),
                    value: value.clone(),
                    is_call_cb: false,
                })
            } else {
                None
            }
        }
        _ => None,
    }
}

fn rebuild_callback_block(block: &ParsedCallbackBlock, new_data: Vec<u8>) -> Vec<DirectOp> {
    if block.is_call_cb
        && block.value == BigInt::from(0u8)
        && block.field2 <= 0xffff
        && new_data.len() <= 0xffff
    {
        return vec![DirectOp::CallCb {
            field2: block.field2,
            target: block.target.clone(),
            data: new_data,
        }];
    }
    vec![
        DirectOp::SetField2 {
            offset: block.field2,
        },
        DirectOp::Call {
            target: block.target.clone(),
            data: new_data,
            value: block.value.clone(),
        },
        DirectOp::ClearState,
    ]
}

#[derive(Clone)]
struct UniV4Take {
    currency: String,
    recipient: String,
    amount: BigInt,
    op: DirectOp,
}

#[derive(Clone)]
struct UniV4Settle {
    currency: String,
    amount: BigInt,
    ops: Vec<DirectOp>,
}

struct DecomposedUniV4Unlock {
    block: ParsedCallbackBlock,
    outgoing_offset: usize,
    had_leading_clear: bool,
    trailing_return: Option<Vec<u8>>,
    swaps: Vec<DirectOp>,
    takes: Vec<UniV4Take>,
    settles: Vec<UniV4Settle>,
}

fn encode_univ4_take_op(currency: &str, recipient: &str, amount: &BigInt) -> Option<DirectOp> {
    let cur = addr_20(currency).ok()?;
    let rec = addr_20(recipient).ok()?;
    let amt = bigint_to_fixed_be::<32>(amount)?;
    let data = concat_slices(&[
        &[0x0b, 0x0d, 0x9c, 0x09],
        &[0u8; 12],
        &cur,
        &[0u8; 12],
        &rec,
        &amt,
    ]);
    Some(DirectOp::Call {
        target: UNIV4_POOL_MANAGER.to_string(),
        data,
        value: BigInt::from(0u8),
    })
}

fn decompose_univ4_unlock(block: &ParsedCallbackBlock) -> Option<DecomposedUniV4Unlock> {
    let zero = BigInt::from(0u8);
    if block.target != UNIV4_POOL_MANAGER || block.value != zero {
        return None;
    }
    if selector_of(&block.data) != "0x48c89491" {
        return None;
    }
    let (outgoing_offset, payload) = find_trailing_abi_bytes(&block.data)?;
    if outgoing_offset != 68 {
        return None;
    }
    let inner = parse_direct_script_ops(payload)?;
    if inner.is_empty() {
        return None;
    }
    let mut start = 0usize;
    let mut had_leading_clear = false;
    if matches!(inner[0], DirectOp::ClearState) {
        had_leading_clear = true;
        start = 1;
    }
    let mut end = inner.len();
    let mut trailing_return = None;
    if end > start {
        if let DirectOp::Return { data } = &inner[end - 1] {
            trailing_return = Some(data.clone());
            end -= 1;
        }
    }

    let mut swaps = Vec::new();
    let mut takes = Vec::new();
    let mut settles = Vec::new();
    let mut i = start;
    while i < end {
        let DirectOp::Call {
            target,
            data,
            value,
        } = &inner[i]
        else {
            return None;
        };
        let sel = selector_of(data);
        if target == UNIV4_POOL_MANAGER && value == &zero && sel == "0xf3cd914c" {
            swaps.push(inner[i].clone());
            i += 1;
        } else if target == UNIV4_POOL_MANAGER
            && value == &zero
            && sel == "0x0b0d9c09"
            && data.len() == 100
        {
            let currency = read_address_hex(data, 16).to_lowercase();
            let recipient = read_address_hex(data, 48).to_lowercase();
            let amount = read_u256(data, 68);
            if amount <= zero {
                return None;
            }
            takes.push(UniV4Take {
                currency,
                recipient,
                amount,
                op: inner[i].clone(),
            });
            i += 1;
        } else if target == UNIV4_POOL_MANAGER
            && value > &zero
            && sel == "0x11da60b4"
            && data.len() == 4
        {
            settles.push(UniV4Settle {
                currency: ZERO_ADDRESS.to_string(),
                amount: value.clone(),
                ops: vec![inner[i].clone()],
            });
            i += 1;
        } else if target == UNIV4_POOL_MANAGER
            && value == &zero
            && sel == "0xa5841194"
            && data.len() == 36
            && i + 2 < end
        {
            let currency = read_address_hex(data, 16).to_lowercase();
            let (
                DirectOp::Call {
                    target: x_target,
                    data: x_data,
                    value: x_val,
                },
                DirectOp::Call {
                    target: s_target,
                    data: s_data,
                    value: s_val,
                },
            ) = (&inner[i + 1], &inner[i + 2])
            else {
                return None;
            };
            if x_target != &currency
                || x_val != &zero
                || selector_of(x_data) != "0xa9059cbb"
                || x_data.len() != 68
                || read_address_hex(x_data, 16).to_lowercase() != UNIV4_POOL_MANAGER
            {
                return None;
            }
            let amount = read_u256(x_data, 36);
            if amount <= zero
                || s_target != UNIV4_POOL_MANAGER
                || s_val != &zero
                || selector_of(s_data) != "0x11da60b4"
                || s_data.len() != 4
            {
                return None;
            }
            settles.push(UniV4Settle {
                currency,
                amount,
                ops: vec![inner[i].clone(), inner[i + 1].clone(), inner[i + 2].clone()],
            });
            i += 3;
        } else {
            return None;
        }
    }
    if swaps.is_empty() {
        return None;
    }
    Some(DecomposedUniV4Unlock {
        block: block.clone(),
        outgoing_offset,
        had_leading_clear,
        trailing_return,
        swaps,
        takes,
        settles,
    })
}

fn rebuild_univ4_unlock_block(
    d: &DecomposedUniV4Unlock,
    extra_middle: &[DirectOp],
) -> Option<Vec<DirectOp>> {
    let mut inner = Vec::new();
    if d.had_leading_clear {
        inner.push(DirectOp::ClearState);
    }
    inner.extend(d.swaps.iter().cloned());
    for t in &d.takes {
        inner.push(t.op.clone());
    }
    inner.extend(extra_middle.iter().cloned());
    for s in &d.settles {
        inner.extend(s.ops.iter().cloned());
    }
    if let Some(ref ret) = d.trailing_return {
        inner.push(DirectOp::Return { data: ret.clone() });
    }
    let encoded_inner = encode_direct_script_ops(&inner)?;
    let spliced = splice_trailing_abi_bytes(&d.block.data, d.outgoing_offset, &encoded_inner)?;
    Some(rebuild_callback_block(&d.block, spliced))
}

pub fn fuse_consecutive_univ4_unlocks(script: &[u8], executor: &str) -> FusedUniV4Result {
    let exec_lower = executor.to_lowercase();
    let mut total_fused = 0usize;

    fn optimize_ops(
        ops: Vec<DirectOp>,
        depth: usize,
        exec_lower: &str,
        total_fused: &mut usize,
    ) -> Vec<DirectOp> {
        if depth > 5 {
            return ops;
        }
        let mut recursed = Vec::new();
        let mut i = 0usize;
        while i < ops.len() {
            if let Some(cb) = match_callback_block_at(&ops, i) {
                if cb.target != UNIV4_POOL_MANAGER {
                    let mut replaced = false;
                    if let Some((outgoing, payload)) = find_trailing_abi_bytes(&cb.data) {
                        if let Some(inner_ops) = parse_direct_script_ops(payload) {
                            if !inner_ops.is_empty() {
                                let opt_inner =
                                    optimize_ops(inner_ops, depth + 1, exec_lower, total_fused);
                                if let Some(enc_inner) = encode_direct_script_ops(&opt_inner) {
                                    if enc_inner.as_slice() != payload {
                                        if let Some(spliced) = splice_trailing_abi_bytes(
                                            &cb.data, outgoing, &enc_inner,
                                        ) {
                                            recursed.extend(rebuild_callback_block(&cb, spliced));
                                            replaced = true;
                                        }
                                    }
                                }
                            }
                        }
                    }
                    if !replaced {
                        recursed.extend(ops[cb.start_idx..cb.end_idx].iter().cloned());
                    }
                    i = cb.end_idx;
                    continue;
                }
            }
            recursed.push(ops[i].clone());
            i += 1;
        }

        let mut out = Vec::new();
        let mut idx = 0usize;
        while idx < recursed.len() {
            let Some(cb_a) = match_callback_block_at(&recursed, idx) else {
                out.push(recursed[idx].clone());
                idx += 1;
                continue;
            };
            let Some(mut cur) = decompose_univ4_unlock(&cb_a) else {
                out.push(recursed[idx].clone());
                idx += 1;
                continue;
            };

            let mut next_idx = cb_a.end_idx;
            let mut merged_any = false;

            while next_idx < recursed.len() {
                let Some(cb_b) = match_callback_block_at(&recursed, next_idx) else {
                    break;
                };
                let Some(dec_b) = decompose_univ4_unlock(&cb_b) else {
                    break;
                };
                let mut match_pair = None;
                'outer: for (ti, t) in cur.takes.iter().enumerate() {
                    if t.recipient != exec_lower {
                        continue;
                    }
                    for (si, s) in dec_b.settles.iter().enumerate() {
                        if s.currency == t.currency && s.amount == t.amount {
                            match_pair = Some((ti, si));
                            break 'outer;
                        }
                    }
                }
                let Some((mti, msi)) = match_pair else {
                    break;
                };

                let mut next_takes: Vec<UniV4Take> = cur
                    .takes
                    .iter()
                    .enumerate()
                    .filter(|(ti, _)| *ti != mti)
                    .map(|(_, t)| t.clone())
                    .collect();
                next_takes.extend(dec_b.takes);

                let mut next_settles: Vec<UniV4Settle> = dec_b
                    .settles
                    .iter()
                    .enumerate()
                    .filter(|(si, _)| *si != msi)
                    .map(|(_, s)| s.clone())
                    .collect();
                next_settles.extend(cur.settles);

                let mut netted_takes = Vec::new();
                let mut used_settles = BTreeSet::new();
                for t in next_takes {
                    let mut netted = false;
                    if t.recipient == exec_lower {
                        for (si, s) in next_settles.iter().enumerate() {
                            if used_settles.contains(&si) {
                                continue;
                            }
                            if s.currency == t.currency {
                                if t.amount > s.amount {
                                    let diff = &t.amount - &s.amount;
                                    if let Some(op) =
                                        encode_univ4_take_op(&t.currency, &t.recipient, &diff)
                                    {
                                        netted_takes.push(UniV4Take {
                                            currency: t.currency.clone(),
                                            recipient: t.recipient.clone(),
                                            amount: diff,
                                            op,
                                        });
                                        used_settles.insert(si);
                                        netted = true;
                                        break;
                                    }
                                } else if t.amount == s.amount {
                                    used_settles.insert(si);
                                    netted = true;
                                    break;
                                }
                            }
                        }
                    }
                    if !netted {
                        netted_takes.push(t);
                    }
                }
                let netted_settles: Vec<UniV4Settle> = next_settles
                    .into_iter()
                    .enumerate()
                    .filter(|(si, _)| !used_settles.contains(si))
                    .map(|(_, s)| s)
                    .collect();

                let mut new_swaps = cur.swaps;
                new_swaps.extend(dec_b.swaps);
                cur = DecomposedUniV4Unlock {
                    block: cur.block,
                    outgoing_offset: cur.outgoing_offset,
                    had_leading_clear: cur.had_leading_clear,
                    trailing_return: cur.trailing_return.or(dec_b.trailing_return),
                    swaps: new_swaps,
                    takes: netted_takes,
                    settles: netted_settles,
                };
                next_idx = cb_b.end_idx;
                merged_any = true;
                *total_fused += 1;
            }

            if merged_any {
                if let Some(rebuilt) = rebuild_univ4_unlock_block(&cur, &[]) {
                    out.extend(rebuilt);
                    idx = next_idx;
                    continue;
                }
            }
            out.extend(recursed[cb_a.start_idx..cb_a.end_idx].iter().cloned());
            idx = cb_a.end_idx;
        }
        out
    }

    let Some(parsed) = parse_direct_script_ops(script) else {
        return FusedUniV4Result {
            script: script.to_vec(),
            fused_count: 0,
        };
    };
    let optimized = optimize_ops(parsed, 0, &exec_lower, &mut total_fused);
    if total_fused == 0 {
        return FusedUniV4Result {
            script: script.to_vec(),
            fused_count: 0,
        };
    }
    match encode_direct_script_ops(&optimized) {
        Some(encoded) => FusedUniV4Result {
            script: encoded,
            fused_count: total_fused,
        },
        None => FusedUniV4Result {
            script: script.to_vec(),
            fused_count: 0,
        },
    }
}

fn ops_mention_address(ops: &[DirectOp], target_lower: &str, depth: usize) -> bool {
    if depth > 5 {
        return true;
    }
    for op in ops {
        match op {
            DirectOp::Call { target, data, .. } | DirectOp::CallCb { target, data, .. } => {
                if target == target_lower {
                    return true;
                }
                if let Some((_, payload)) = find_trailing_abi_bytes(data) {
                    if let Some(inner) = parse_direct_script_ops(payload) {
                        if ops_mention_address(&inner, target_lower, depth + 1) {
                            return true;
                        }
                    }
                }
            }
            DirectOp::EnsureAllowance { token, spender, .. } => {
                if token == target_lower || spender == target_lower {
                    return true;
                }
            }
            DirectOp::Raw { bytes } => {
                let needle = target_lower.strip_prefix("0x").unwrap_or(target_lower);
                if hex::encode(bytes).contains(needle) {
                    return true;
                }
            }
            _ => {}
        }
    }
    false
}

fn is_morpho_repayment_op(op: &DirectOp, flash_token: &str, flash_amt: &BigInt) -> bool {
    match op {
        DirectOp::EnsureAllowance { token, spender, .. } => {
            token == flash_token && spender == MORPHO_ADDRESS
        }
        DirectOp::Call {
            target,
            data,
            value,
        } if value == &BigInt::from(0u8) && target == flash_token => {
            let sel = selector_of(data);
            if sel == "0x095ea7b3" && data.len() == 68 {
                return read_address_hex(data, 16).to_lowercase() == MORPHO_ADDRESS;
            }
            if sel == "0xa9059cbb" && data.len() == 68 {
                return read_address_hex(data, 16).to_lowercase() == MORPHO_ADDRESS
                    && &read_u256(data, 36) == flash_amt;
            }
            false
        }
        _ => false,
    }
}

pub fn try_bypass_morpho_via_first_hop_flash_swap(
    script: &[u8],
    executor: &str,
) -> Option<MorphoBypassResult> {
    let exec_lower = executor.to_lowercase();
    let zero = BigInt::from(0u8);
    let top_ops = parse_direct_script_ops(script)?;
    if top_ops.is_empty() {
        return None;
    }

    let morpho_block = match_callback_block_at(&top_ops, 0)?;
    if morpho_block.end_idx != top_ops.len()
        || morpho_block.target != MORPHO_ADDRESS
        || morpho_block.value != zero
        || selector_of(&morpho_block.data) != "0xe0232b42"
        || morpho_block.data.len() < 132
    {
        return None;
    }

    let flash_token = read_address_hex(&morpho_block.data, 16).to_lowercase();
    let flash_amt = read_u256(&morpho_block.data, 36);
    if flash_amt <= zero {
        return None;
    }
    let (m_out, m_payload) = find_trailing_abi_bytes(&morpho_block.data)?;
    if m_out != 132 {
        return None;
    }

    let cb_ops_raw = parse_direct_script_ops(m_payload)?;
    if cb_ops_raw.is_empty() {
        return None;
    }
    let mut body_start = usize::from(matches!(cb_ops_raw[0], DirectOp::ClearState));
    let mut body_end = cb_ops_raw.len();
    while body_end > body_start
        && is_morpho_repayment_op(&cb_ops_raw[body_end - 1], &flash_token, &flash_amt)
    {
        body_end -= 1;
    }
    while body_start < body_end
        && is_morpho_repayment_op(&cb_ops_raw[body_start], &flash_token, &flash_amt)
    {
        body_start += 1;
    }
    let body = &cb_ops_raw[body_start..body_end];
    if body.is_empty() {
        return None;
    }

    if let Some(first_cb) = match_callback_block_at(body, 0) {
        let rest_ops = &body[first_cb.end_idx..];
        if ops_mention_address(rest_ops, MORPHO_ADDRESS, 0) {
            return None;
        }
        if let Some(u4) = decompose_univ4_unlock(&first_cb) {
            if rest_ops.is_empty() && u4.settles.is_empty() {
                let out = encode_direct_script_ops(&body[..first_cb.end_idx])?;
                let hex = bytes_to_hex(&out);
                return Some(MorphoBypassResult {
                    script: out,
                    script_hex: hex,
                    mode: MorphoBypassMode::UniV4Netted,
                });
            }
            if !rest_ops.is_empty()
                && u4.settles.len() == 1
                && u4.settles[0].currency == flash_token
                && u4.settles[0].amount == flash_amt
                && !ops_mention_address(rest_ops, UNIV4_POOL_MANAGER, 0)
            {
                let rebuilt = rebuild_univ4_unlock_block(&u4, rest_ops)?;
                let out = encode_direct_script_ops(&rebuilt)?;
                let hex = bytes_to_hex(&out);
                return Some(MorphoBypassResult {
                    script: out,
                    script_hex: hex,
                    mode: MorphoBypassMode::UniV4Flash,
                });
            }
        }

        if !rest_ops.is_empty()
            && first_cb.value == zero
            && selector_of(&first_cb.data) == "0x128acb08"
            && first_cb.data.len() >= 196
            && !ops_mention_address(rest_ops, &first_cb.target, 0)
        {
            let recipient = read_address_hex(&first_cb.data, 16).to_lowercase();
            let amt_spec = read_u256(&first_cb.data, 68);
            if recipient == exec_lower && amt_spec == flash_amt && (&amt_spec >> 255usize) == zero {
                if let Some((v3_out, v3_payload)) = find_trailing_abi_bytes(&first_cb.data) {
                    if v3_out == 196 {
                        if let Some(v3_cb_ops) = parse_direct_script_ops(v3_payload) {
                            if !v3_cb_ops.is_empty() {
                                let v3_start =
                                    usize::from(matches!(v3_cb_ops[0], DirectOp::ClearState));
                                let v3_body = &v3_cb_ops[v3_start..];
                                if v3_body.len() == 1 {
                                    if let DirectOp::Call {
                                        target,
                                        data,
                                        value,
                                    } = &v3_body[0]
                                    {
                                        if target == &flash_token
                                            && value == &zero
                                            && selector_of(data) == "0xa9059cbb"
                                            && data.len() == 68
                                            && read_address_hex(data, 16).to_lowercase()
                                                == first_cb.target
                                            && read_u256(data, 36) == flash_amt
                                        {
                                            let mut new_cb = Vec::with_capacity(2 + rest_ops.len());
                                            new_cb.push(DirectOp::ClearState);
                                            new_cb.extend(rest_ops.iter().cloned());
                                            new_cb.push(v3_body[0].clone());
                                            let spliced = splice_trailing_abi_bytes(
                                                &first_cb.data,
                                                v3_out,
                                                &encode_direct_script_ops(&new_cb)?,
                                            )?;
                                            let out = encode_direct_script_ops(
                                                &rebuild_callback_block(&first_cb, spliced),
                                            )?;
                                            let hex = bytes_to_hex(&out);
                                            return Some(MorphoBypassResult {
                                                script: out,
                                                script_hex: hex,
                                                mode: MorphoBypassMode::UniV3Flash,
                                            });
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

    // Case D: UniV2 Hop 0
    if body.len() >= 3 {
        if let (
            DirectOp::Call {
                target: t0,
                data: d0,
                value: v0,
            },
            DirectOp::Call {
                target: t1,
                data: d1,
                value: v1,
            },
        ) = (&body[0], &body[1])
        {
            if v0 == &zero
                && v1 == &zero
                && t0 == &flash_token
                && selector_of(d0) == "0xa9059cbb"
                && d0.len() == 68
                && read_u256(d0, 36) == flash_amt
            {
                let pool0 = read_address_hex(d0, 16).to_lowercase();
                let rest_ops = &body[2..];
                if t1 == &pool0
                    && selector_of(d1) == "0x022c0d9f"
                    && d1.len() == 164
                    && read_address_hex(d1, 80).to_lowercase() == exec_lower
                    && read_u256(d1, 100) == BigInt::from(128u32)
                    && read_u256(d1, 132) == zero
                    && !ops_mention_address(rest_ops, &pool0, 0)
                    && !ops_mention_address(rest_ops, MORPHO_ADDRESS, 0)
                {
                    let mut cb_ops = Vec::with_capacity(2 + rest_ops.len());
                    cb_ops.push(DirectOp::ClearState);
                    cb_ops.extend(rest_ops.iter().cloned());
                    cb_ops.push(body[0].clone());
                    let spliced =
                        splice_trailing_abi_bytes(d1, 164, &encode_direct_script_ops(&cb_ops)?)?;
                    let out = encode_direct_script_ops(&[
                        DirectOp::SetField2 { offset: 164 },
                        DirectOp::Call {
                            target: pool0,
                            data: spliced,
                            value: zero,
                        },
                        DirectOp::ClearState,
                    ])?;
                    let hex = bytes_to_hex(&out);
                    return Some(MorphoBypassResult {
                        script: out,
                        script_hex: hex,
                        mode: MorphoBypassMode::UniV2Flash,
                    });
                }
            }
        }
    }

    // Cases E & F: Last-hop flash swap bypass
    let mut last_block = None;
    let mut i = 0usize;
    while i < body.len() {
        if let Some(cb) = match_callback_block_at(body, i) {
            if cb.end_idx == body.len() {
                last_block = Some(cb.clone());
            }
            i = cb.end_idx;
        } else {
            i += 1;
        }
    }
    if let Some(lb) = last_block {
        if lb.start_idx > 0 {
            let prev_ops = &body[..lb.start_idx];
            if !ops_mention_address(prev_ops, MORPHO_ADDRESS, 0) {
                if lb.value == zero
                    && selector_of(&lb.data) == "0x128acb08"
                    && lb.data.len() >= 196
                    && !ops_mention_address(prev_ops, &lb.target, 0)
                {
                    let recipient = read_address_hex(&lb.data, 16).to_lowercase();
                    let amt_spec = read_u256(&lb.data, 68);
                    if recipient == exec_lower
                        && amt_spec > zero
                        && (&amt_spec >> 255usize) == zero
                    {
                        if let Some((v3_out, v3_payload)) = find_trailing_abi_bytes(&lb.data) {
                            if v3_out == 196 {
                                if let Some(v3_cb_ops) = parse_direct_script_ops(v3_payload) {
                                    if !v3_cb_ops.is_empty() {
                                        let v3_start = usize::from(matches!(
                                            v3_cb_ops[0],
                                            DirectOp::ClearState
                                        ));
                                        let v3_body = &v3_cb_ops[v3_start..];
                                        if !v3_body.is_empty()
                                            && !ops_mention_address(v3_body, MORPHO_ADDRESS, 0)
                                        {
                                            if let DirectOp::Call {
                                                target,
                                                data,
                                                value,
                                            } = &v3_body[v3_body.len() - 1]
                                            {
                                                if target != &flash_token
                                                    && value == &zero
                                                    && selector_of(data) == "0xa9059cbb"
                                                    && data.len() == 68
                                                    && read_address_hex(data, 16).to_lowercase()
                                                        == lb.target
                                                {
                                                    let mut new_cb = Vec::with_capacity(
                                                        1 + prev_ops.len() + v3_body.len(),
                                                    );
                                                    new_cb.push(DirectOp::ClearState);
                                                    new_cb.extend(prev_ops.iter().cloned());
                                                    new_cb.extend(v3_body.iter().cloned());
                                                    if let Some(spliced) = splice_trailing_abi_bytes(
                                                        &lb.data,
                                                        v3_out,
                                                        &encode_direct_script_ops(&new_cb)?,
                                                    ) {
                                                        let out = encode_direct_script_ops(
                                                            &rebuild_callback_block(&lb, spliced),
                                                        )?;
                                                        let hex = bytes_to_hex(&out);
                                                        return Some(MorphoBypassResult {
                                                            script: out,
                                                            script_hex: hex,
                                                            mode: MorphoBypassMode::UniV3LastFlash,
                                                        });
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

                if let Some(u4_last) = decompose_univ4_unlock(&lb) {
                    if !ops_mention_address(prev_ops, UNIV4_POOL_MANAGER, 0)
                        && u4_last.takes.iter().any(|t| {
                            t.currency == flash_token
                                && t.recipient == exec_lower
                                && t.amount >= flash_amt
                        })
                    {
                        if let Some(rebuilt) = rebuild_univ4_unlock_block(&u4_last, prev_ops) {
                            let out = encode_direct_script_ops(&rebuilt)?;
                            let hex = bytes_to_hex(&out);
                            return Some(MorphoBypassResult {
                                script: out,
                                script_hex: hex,
                                mode: MorphoBypassMode::UniV4LastFlash,
                            });
                        }
                    }
                }
            }
        }
    }

    None
}

pub fn compress_direct_script_for_v3(script: &[u8]) -> Vec<u8> {
    fn compress_ops(ops: Vec<DirectOp>, strip_leading_clear: bool, depth: usize) -> Vec<DirectOp> {
        if depth > 6 {
            return ops;
        }
        let zero = BigInt::from(0u8);
        let start = usize::from(
            strip_leading_clear && !ops.is_empty() && matches!(ops[0], DirectOp::ClearState),
        );
        let mut out = Vec::new();
        let mut i = start;
        while i < ops.len() {
            if let Some(cb) = match_callback_block_at(&ops, i) {
                if cb.value == zero && cb.field2 >= 1 && cb.field2 <= 0xffff {
                    let mut new_data = cb.data.clone();
                    if let Some((outgoing, payload)) = find_trailing_abi_bytes(&cb.data) {
                        if let Some(inner_ops) = parse_direct_script_ops(payload) {
                            if !inner_ops.is_empty() {
                                let comp_inner = compress_ops(inner_ops, true, depth + 1);
                                if let Some(enc_inner) = encode_direct_script_ops(&comp_inner) {
                                    if let Some(spliced) =
                                        splice_trailing_abi_bytes(&cb.data, outgoing, &enc_inner)
                                    {
                                        new_data = spliced;
                                    }
                                }
                            }
                        }
                    }
                    if new_data.len() <= 0xffff {
                        out.push(DirectOp::CallCb {
                            field2: cb.field2,
                            target: cb.target,
                            data: new_data,
                        });
                    } else {
                        out.extend(rebuild_callback_block(&cb, new_data));
                    }
                    i = cb.end_idx;
                    continue;
                }
            }
            out.push(ops[i].clone());
            i += 1;
        }
        out
    }

    let Some(parsed) = parse_direct_script_ops(script) else {
        return script.to_vec();
    };
    encode_direct_script_ops(&compress_ops(parsed, false, 0)).unwrap_or_else(|| script.to_vec())
}
