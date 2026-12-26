//! Zero-JSON, strongly-typed Rust core for `listener/src/shared/executor/botvm-v4-dynamic-compiler.ts`.

#![forbid(unsafe_code)]

use num_bigint::{BigInt, Sign};
use std::collections::{BTreeMap, BTreeSet};

pub const ZERO_ADDR_LOWER: &str = "0x0000000000000000000000000000000000000000";
pub const WETH_MAINNET_LOWER: &str = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
pub const BOTVM_V4_DYNAMIC_OPCODES_MAGIC_HEX: &str = "424f54564d563415";
const BOTVM_SUBSCRIPT_SELECTOR: [u8; 4] = [0xb6, 0x99, 0xa4, 0x75]; // keccak256("execSubscript(bytes)")[..4]
const BOTVM_EXECUTE_SELECTOR: [u8; 4] = [0x09, 0xc5, 0xea, 0xbe];
const BOTVM_EXECUTE_RAW_SELECTOR: [u8; 4] = [0x06, 0x1c, 0xf1, 0x94];

pub const V4_DYN_HAS_CB: u8 = 0x01;
pub const V4_DYN_USE_VALUE: u8 = 0x02;
pub const V4_DYN_PATCH_1: u8 = 0x04;
pub const V4_DYN_PATCH_2: u8 = 0x08;
pub const V4_DYN_CAP_RET_UINT: u8 = 0x10;
pub const V4_DYN_CAP_RET_NEG_INT: u8 = 0x20;
pub const V4_DYN_LOAD_CB_DEBT: u8 = 0x40;
pub const V4_DYN_CAP_DEBT_BY_AMT: u8 = 0x80;

const MAX_UINT96: u128 = (1u128 << 96) - 1;
const TWO_POW_120: u128 = 1u128 << 120;

fn max_u256() -> BigInt {
    (BigInt::from(1u8) << 256) - 1u8
}

fn two_pow_255() -> BigInt {
    BigInt::from(1u8) << 255
}

fn max_u128_bi() -> BigInt {
    BigInt::from(u128::MAX)
}

fn max_u96_bi() -> BigInt {
    BigInt::from(MAX_UINT96)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LegInputMode {
    Maximum,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct V4FlowLeg {
    pub token_in: String,
    pub token_out: String,
    pub program: Vec<u8>,
    pub input_mode: Option<LegInputMode>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct V4PlanNode {
    pub adapter_id: String,
    pub target: String,
    pub token_in: String,
    pub token_out: String,
    pub amount: BigInt,
    pub legs: Option<Vec<V4FlowLeg>>,
    pub legs_present_invalid: bool,
    pub has_settlement_program: bool,
    pub quote_tolerance_raw_units: Option<BigInt>,
    pub quote_tolerance_invalid: bool,
    pub minimum_return: Option<BigInt>,
    pub profit_tail_legs: Option<Vec<V4FlowLeg>>,
    pub profit_tail_present_invalid: bool,
    pub spender: Option<String>,
    pub minimum_allowance: Option<BigInt>,
    pub param_amount: Option<BigInt>,
    pub to: Option<String>,
    pub children: Vec<V4PlanNode>,
}

#[derive(Debug, Clone, Default)]
pub struct V4CompileOptions<'a> {
    pub executor_runtime_code: Option<&'a str>,
    pub warm_allowances: Option<&'a BTreeSet<String>>,
    pub force_botvm_v4: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BotVmV4ParametricTemplate {
    pub template_calldata: Vec<u8>,
    pub patch_offsets_16: Vec<usize>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParametricTrial {
    pub amount_in: BigInt,
    pub calldata: Vec<u8>,
}

pub fn hex_to_bytes_strict(hex_str: &str) -> Result<Vec<u8>, String> {
    let body = hex_str
        .strip_prefix("0x")
        .or_else(|| hex_str.strip_prefix("0X"))
        .unwrap_or(hex_str);
    if !body.len().is_multiple_of(2) {
        return Err(format!("Error: odd hex length: {}", body.len()));
    }
    hex::decode(body).map_err(|_| "Error: invalid hex".to_string())
}

pub fn bytes_to_hex(bytes: &[u8]) -> String {
    format!("0x{}", hex::encode(bytes))
}

fn address_to_bytes(addr: &str) -> Option<[u8; 20]> {
    let body = addr
        .strip_prefix("0x")
        .or_else(|| addr.strip_prefix("0X"))
        .unwrap_or(addr);
    if body.len() != 40 {
        return None;
    }
    let b = hex::decode(body).ok()?;
    let mut out = [0u8; 20];
    out.copy_from_slice(&b);
    Some(out)
}

fn uint256_to_bytes(v: &BigInt) -> Option<[u8; 32]> {
    if v.sign() == Sign::Minus || v > &max_u256() {
        return None;
    }
    let (_, be) = v.to_bytes_be();
    if be.len() > 32 {
        return None;
    }
    let mut out = [0u8; 32];
    out[32 - be.len()..].copy_from_slice(&be);
    Some(out)
}

fn uint128_to_bytes(v: &BigInt) -> Option<[u8; 16]> {
    if v.sign() == Sign::Minus || v > &max_u128_bi() {
        return None;
    }
    let (_, be) = v.to_bytes_be();
    if be.len() > 16 {
        return None;
    }
    let mut out = [0u8; 16];
    out[16 - be.len()..].copy_from_slice(&be);
    Some(out)
}

fn uint96_to_bytes(v: &BigInt) -> Option<[u8; 12]> {
    if v.sign() == Sign::Minus || v > &max_u96_bi() {
        return None;
    }
    let (_, be) = v.to_bytes_be();
    if be.len() > 12 {
        return None;
    }
    let mut out = [0u8; 12];
    out[12 - be.len()..].copy_from_slice(&be);
    Some(out)
}

fn push_u16(out: &mut Vec<u8>, v: usize) {
    out.push(((v >> 8) & 0xff) as u8);
    out.push((v & 0xff) as u8);
}

fn push_u24(out: &mut Vec<u8>, v: usize) {
    out.push(((v >> 16) & 0xff) as u8);
    out.push(((v >> 8) & 0xff) as u8);
    out.push((v & 0xff) as u8);
}

fn read_u24(buf: &[u8], off: usize) -> Option<usize> {
    let b = buf.get(off..off + 3)?;
    Some(((b[0] as usize) << 16) | ((b[1] as usize) << 8) | (b[2] as usize))
}

fn read_u256(buf: &[u8], off: usize) -> Option<BigInt> {
    let slice = buf.get(off..off + 32)?;
    Some(BigInt::from_bytes_be(Sign::Plus, slice))
}

fn read_u256_as_usize(buf: &[u8], off: usize) -> Option<usize> {
    let slice = buf.get(off..off + 32)?;
    if slice[..24].iter().any(|&b| b != 0) {
        return None;
    }
    let mut v: u64 = 0;
    for &b in &slice[24..32] {
        v = (v << 8) | u64::from(b);
    }
    usize::try_from(v).ok()
}

fn read_address_hex(buf: &[u8], off: usize) -> Option<String> {
    let slice = buf.get(off..off + 20)?;
    Some(format!("0x{}", hex::encode(slice)))
}

fn selector_bytes(buf: &[u8]) -> Option<[u8; 4]> {
    let s = buf.get(0..4)?;
    Some([s[0], s[1], s[2], s[3]])
}

fn encode_call(target: &str, data: &[u8]) -> Option<Vec<u8>> {
    if data.len() > 0x00ff_ffff {
        return None;
    }
    let addr = address_to_bytes(target)?;
    let mut out = Vec::with_capacity(24 + data.len());
    out.push(0x00);
    out.extend_from_slice(&addr);
    push_u24(&mut out, data.len());
    out.extend_from_slice(data);
    Some(out)
}

fn encode_call_value(target: &str, value: &BigInt, data: &[u8]) -> Option<Vec<u8>> {
    if data.len() > 0x00ff_ffff {
        return None;
    }
    let addr = address_to_bytes(target)?;
    let val = uint96_to_bytes(value)?;
    let mut out = Vec::with_capacity(36 + data.len());
    out.push(0x01);
    out.extend_from_slice(&addr);
    out.extend_from_slice(&val);
    push_u24(&mut out, data.len());
    out.extend_from_slice(data);
    Some(out)
}

fn encode_call_cb(field2: usize, target: &str, data: &[u8]) -> Option<Vec<u8>> {
    if field2 > 0xffff || data.len() > 0xffff {
        return None;
    }
    let addr = address_to_bytes(target)?;
    let mut out = Vec::with_capacity(25 + data.len());
    out.push(0x11);
    push_u16(&mut out, field2);
    out.extend_from_slice(&addr);
    push_u16(&mut out, data.len());
    out.extend_from_slice(data);
    Some(out)
}

fn encode_assert_balance_gte(token: &str, min_bal: &BigInt) -> Option<Vec<u8>> {
    let addr = address_to_bytes(token)?;
    let min = uint256_to_bytes(min_bal)?;
    let mut out = Vec::with_capacity(53);
    out.push(0x08);
    out.extend_from_slice(&addr);
    out.extend_from_slice(&min);
    Some(out)
}

fn encode_ensure_allowance_op(
    token: &str,
    spender: &str,
    min_allowance: &BigInt,
    grant: &BigInt,
) -> Option<Vec<u8>> {
    let tok = address_to_bytes(token)?;
    let sp = address_to_bytes(spender)?;
    let min = uint256_to_bytes(min_allowance)?;
    let gr = uint256_to_bytes(grant)?;
    let mut out = Vec::with_capacity(105);
    out.push(0x0a);
    out.extend_from_slice(&tok);
    out.extend_from_slice(&sp);
    out.extend_from_slice(&min);
    out.extend_from_slice(&gr);
    Some(out)
}

fn encode_dyn_call_v4(
    flags: u8,
    field2: usize,
    target: &str,
    patch1: usize,
    patch2: usize,
    ret_off: usize,
    payload: &[u8],
) -> Option<Vec<u8>> {
    if payload.len() > 0xffff
        || field2 > 0xffff
        || patch1 > 0xffff
        || patch2 > 0xffff
        || ret_off > 0xffff
    {
        return None;
    }
    if (flags & V4_DYN_HAS_CB) != 0 && field2 < 1 {
        return None;
    }
    let addr = address_to_bytes(target)?;
    let mut out = Vec::with_capacity(32 + payload.len());
    out.push(0x13);
    out.push(flags);
    push_u16(&mut out, field2);
    out.extend_from_slice(&addr);
    push_u16(&mut out, patch1);
    push_u16(&mut out, patch2);
    push_u16(&mut out, ret_off);
    push_u16(&mut out, payload.len());
    out.extend_from_slice(payload);
    Some(out)
}

fn encode_dyn_snap_bal_v4(token: &str) -> Option<Vec<u8>> {
    let addr = address_to_bytes(token)?;
    let mut out = Vec::with_capacity(22);
    out.push(0x14);
    out.push(0x00);
    out.extend_from_slice(&addr);
    Some(out)
}

fn encode_dyn_delta_bal_v4(token: &str) -> Option<Vec<u8>> {
    let addr = address_to_bytes(token)?;
    let mut out = Vec::with_capacity(22);
    out.push(0x14);
    out.push(0x01);
    out.extend_from_slice(&addr);
    Some(out)
}

fn encode_dyn_cb_neg_int_v4(cd_off: usize) -> Option<Vec<u8>> {
    if cd_off > 0xffff {
        return None;
    }
    let mut out = Vec::with_capacity(4);
    out.push(0x14);
    out.push(0x02);
    push_u16(&mut out, cd_off);
    Some(out)
}

fn encode_dyn_cb_uint_v4(cd_off: usize) -> Option<Vec<u8>> {
    if cd_off > 0xffff {
        return None;
    }
    let mut out = Vec::with_capacity(4);
    out.push(0x14);
    out.push(0x03);
    push_u16(&mut out, cd_off);
    Some(out)
}

fn encode_dyn_const_v4(val: &BigInt) -> Option<Vec<u8>> {
    let b = uint128_to_bytes(val)?;
    let mut out = Vec::with_capacity(18);
    out.push(0x14);
    out.push(0x04);
    out.extend_from_slice(&b);
    Some(out)
}

fn encode_profit_delta_guard_v4(
    token: &str,
    min_profit: &BigInt,
    inner_script: &[u8],
) -> Option<Vec<u8>> {
    let addr = address_to_bytes(token)?;
    let min = uint96_to_bytes(min_profit)?;
    let mut out = Vec::with_capacity(33 + inner_script.len());
    out.push(0x15);
    out.extend_from_slice(&addr);
    out.extend_from_slice(&min);
    out.extend_from_slice(inner_script);
    Some(out)
}

fn runtime_program_script(program: &[u8], seed_amount: &BigInt) -> Option<Vec<u8>> {
    if program.len() > 0x00ff_ffff {
        return None;
    }
    let amt = uint256_to_bytes(seed_amount)?;
    let mut out = Vec::with_capacity(36 + program.len());
    out.push(0x0e);
    out.extend_from_slice(&amt);
    push_u24(&mut out, program.len());
    out.extend_from_slice(program);
    Some(out)
}

fn build_erc20_transfer_calldata(to: &str, amount: &BigInt) -> Option<Vec<u8>> {
    let addr = address_to_bytes(to)?;
    let amt = uint256_to_bytes(amount)?;
    let mut out = Vec::with_capacity(68);
    out.extend_from_slice(&[0xa9, 0x05, 0x9c, 0xbb]);
    out.extend_from_slice(&[0u8; 12]);
    out.extend_from_slice(&addr);
    out.extend_from_slice(&amt);
    Some(out)
}

fn encode_compact_cb_debt_pay_v4(
    pay_token: &str,
    pay_recipient: &str,
    callback_caller_pool: &str,
    debt_cd_off: usize,
    cap_by_dyn_amt: bool,
) -> Option<Vec<u8>> {
    if debt_cd_off <= 0xff {
        let flags: u8 = if cap_by_dyn_amt { 0x80 } else { 0x00 };
        let tok = address_to_bytes(pay_token)?;
        if pay_recipient.to_lowercase() == callback_caller_pool.to_lowercase() {
            let mut out = Vec::with_capacity(24);
            out.extend_from_slice(&[0x14, 0x05, flags, debt_cd_off as u8]);
            out.extend_from_slice(&tok);
            return Some(out);
        }
        let rec = address_to_bytes(pay_recipient)?;
        let mut out = Vec::with_capacity(44);
        out.extend_from_slice(&[0x14, 0x06, flags, debt_cd_off as u8]);
        out.extend_from_slice(&tok);
        out.extend_from_slice(&rec);
        return Some(out);
    }
    let flags = V4_DYN_LOAD_CB_DEBT
        | if cap_by_dyn_amt {
            V4_DYN_CAP_DEBT_BY_AMT
        } else {
            0
        }
        | V4_DYN_PATCH_1;
    let payload = build_erc20_transfer_calldata(pay_recipient, &BigInt::from(0u8))?;
    encode_dyn_call_v4(flags, 0, pay_token, 36, 0, debt_cd_off, &payload)
}

fn splice_trailing_abi_bytes(
    call_data: &[u8],
    outgoing_offset: usize,
    new_payload: &[u8],
) -> Option<Vec<u8>> {
    if outgoing_offset < 36 || outgoing_offset > call_data.len() {
        return None;
    }
    let old_len = read_u256_as_usize(call_data, outgoing_offset - 32)?;
    if outgoing_offset.checked_add(old_len)? > call_data.len() {
        return None;
    }
    let old_padded_end = outgoing_offset.checked_add((old_len + 31) & !31)?;
    if old_padded_end != call_data.len() {
        return None;
    }
    let new_padded_len = (new_payload.len() + 31) & !31;
    let mut out = vec![0u8; outgoing_offset + new_padded_len];
    out[..outgoing_offset - 32].copy_from_slice(&call_data[..outgoing_offset - 32]);
    let len_bytes = uint256_to_bytes(&BigInt::from(new_payload.len()))?;
    out[outgoing_offset - 32..outgoing_offset].copy_from_slice(&len_bytes);
    out[outgoing_offset..outgoing_offset + new_payload.len()].copy_from_slice(new_payload);
    Some(out)
}

#[derive(Debug, Clone)]
enum SymVal {
    Const(BigInt),
    InAmt,
    RetWord { call_idx: usize, ret_off: usize },
    OnesCompRet { call_idx: usize, ret_off: usize },
    NegRetWord { call_idx: usize, ret_off: usize },
    OutBalBefore,
    OutBalAfter,
    OutBalDelta,
    CbWord { cd_off: usize },
    OnesCompCb { cd_off: usize },
    NegCbWord { cd_off: usize },
    Unknown,
}

fn eval_const_math(kind: u8, a: &BigInt, b: &BigInt) -> Option<BigInt> {
    let max = max_u256();
    match kind {
        0 => {
            let r = a + b;
            (r <= max).then_some(r)
        }
        1 => (a >= b).then(|| a - b),
        2 => {
            let r = a * b;
            (r <= max).then_some(r)
        }
        3 => (b.sign() != Sign::NoSign).then(|| a / b),
        4 => {
            if b >= &BigInt::from(256u16) {
                Some(BigInt::from(0u8))
            } else {
                let shift = usize::try_from(b).ok()?;
                Some(a >> shift)
            }
        }
        5 => Some(a & b),
        6 => {
            if a.sign() == Sign::NoSign {
                Some(BigInt::from(0u8))
            } else if a < &two_pow_255() {
                Some(&max - a + 1u8)
            } else {
                None
            }
        }
        7 => Some(BigInt::from(u8::from(a == b))),
        8 => Some(if a < b { a.clone() } else { b.clone() }),
        _ => None,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CbCaptureMode {
    NegInt,
    Uint,
}

#[derive(Debug, Clone)]
struct CreditCbCapture {
    mode: CbCaptureMode,
    cd_off: usize,
}

#[derive(Debug, Clone)]
struct CallbackInnerSummary {
    pay_token: String,
    pay_recipient: String,
    debt_cd_off: Option<usize>,
    credit_cb_capture: Option<CreditCbCapture>,
}

fn analyze_callback_inner_program(
    inner_prog: &[u8],
    expected_token_in_lower: &str,
    seeded_regs: &BTreeMap<usize, SymVal>,
) -> Option<CallbackInnerSummary> {
    if inner_prog.len() < 2 || inner_prog[0] != 1 {
        return None;
    }
    let max = max_u256();
    let one = BigInt::from(1u8);
    let zero = BigInt::from(0u8);

    let mut regs: Vec<SymVal> = (0..16)
        .map(|idx| {
            seeded_regs.get(&idx).cloned().unwrap_or_else(|| {
                if idx == 0 {
                    SymVal::InAmt
                } else {
                    SymVal::Const(zero.clone())
                }
            })
        })
        .collect();

    let mut verified_neg_cb = BTreeSet::<usize>::new();
    let mut verified_pos_cb = BTreeSet::<usize>::new();
    let mut payment: Option<(String, String, Option<usize>)> = None;

    let mut p = 1usize;
    let mut steps = 0usize;
    while p < inner_prog.len() {
        steps += 1;
        if steps > 128 {
            return None;
        }
        let op = inner_prog[p];
        p += 1;
        match op {
            0 => {
                if p + 33 > inner_prog.len() {
                    return None;
                }
                let dst = inner_prog[p] as usize;
                let v = read_u256(inner_prog, p + 1)?;
                p += 33;
                if dst > 15 {
                    return None;
                }
                if !seeded_regs.contains_key(&dst) {
                    regs[dst] = SymVal::Const(v);
                }
            }
            2 => {
                if p + 4 > inner_prog.len() {
                    return None;
                }
                let kind = inner_prog[p];
                let dst = inner_prog[p + 1] as usize;
                let a = inner_prog[p + 2] as usize;
                let b = inner_prog[p + 3] as usize;
                p += 4;
                if dst > 15 || a > 15 || b > 15 {
                    return None;
                }
                let va = regs[a].clone();
                let vb = regs[b].clone();
                regs[dst] = match (kind, &va, &vb) {
                    (_, SymVal::Const(ca), SymVal::Const(cb)) => {
                        eval_const_math(kind, ca, cb).map_or(SymVal::Unknown, SymVal::Const)
                    }
                    (0, SymVal::OnesCompCb { cd_off }, SymVal::Const(cb)) if *cb == one => {
                        SymVal::NegCbWord { cd_off: *cd_off }
                    }
                    (0, SymVal::Const(ca), SymVal::OnesCompCb { cd_off }) if *ca == one => {
                        SymVal::NegCbWord { cd_off: *cd_off }
                    }
                    (0, SymVal::InAmt, SymVal::Const(cb)) if *cb == zero => SymVal::InAmt,
                    (0, SymVal::Const(ca), SymVal::InAmt) if *ca == zero => SymVal::InAmt,
                    (1, SymVal::Const(ca), SymVal::CbWord { cd_off }) if *ca == max => {
                        SymVal::OnesCompCb { cd_off: *cd_off }
                    }
                    (6, SymVal::CbWord { cd_off }, _) => SymVal::NegCbWord { cd_off: *cd_off },
                    _ => {
                        if kind == 1 {
                            if let (SymVal::NegCbWord { cd_off }, SymVal::Const(ref cb)) =
                                (&va, &vb)
                            {
                                if *cb == one {
                                    verified_neg_cb.insert(*cd_off);
                                }
                            } else if let (SymVal::CbWord { cd_off }, SymVal::Const(ref cb)) =
                                (&va, &vb)
                            {
                                if *cb == one && *cd_off >= 4 {
                                    verified_pos_cb.insert(*cd_off);
                                }
                            }
                        }
                        SymVal::Unknown
                    }
                };
            }
            3 => {
                if p + 2 > inner_prog.len() {
                    return None;
                }
                p += 2;
            }
            5 => {
                if p + 1 > inner_prog.len() {
                    return None;
                }
                let dst = inner_prog[p] as usize;
                p += 1;
                if dst > 15 {
                    return None;
                }
                regs[dst] = SymVal::Unknown;
            }
            6 => {
                if p + 4 > inner_prog.len() {
                    return None;
                }
                let dst = inner_prog[p] as usize;
                p += 4;
                if dst > 15 {
                    return None;
                }
                regs[dst] = SymVal::Unknown;
            }
            7 => {
                if p + 4 > inner_prog.len() {
                    return None;
                }
                let dst = inner_prog[p] as usize;
                let cd_off = read_u24(inner_prog, p + 1)?;
                p += 4;
                if dst > 15 {
                    return None;
                }
                regs[dst] = SymVal::CbWord { cd_off };
            }
            9 => {
                if p + 33 > inner_prog.len() {
                    return None;
                }
                p += 33;
            }
            11 => {
                if p + 36 > inner_prog.len() {
                    return None;
                }
                p += 36;
            }
            1 => {
                if p + 29 > inner_prog.len() {
                    return None;
                }
                let target = read_address_hex(inner_prog, p)?;
                let mode = inner_prog[p + 20];
                let value_reg = inner_prog[p + 21];
                let incoming = read_u24(inner_prog, p + 22)?;
                let patch_count = inner_prog[p + 28] as usize;
                p += 29;
                if mode == 2 {
                    return None;
                }
                if p + patch_count * 4 + 3 > inner_prog.len() {
                    return None;
                }
                let mut patches = Vec::with_capacity(patch_count);
                for _ in 0..patch_count {
                    patches.push((read_u24(inner_prog, p)?, inner_prog[p + 3] as usize));
                    p += 4;
                }
                let len = read_u24(inner_prog, p)?;
                p += 3;
                if p + len > inner_prog.len() {
                    return None;
                }
                let data = &inner_prog[p..p + len];
                p += len;
                if mode == 1 {
                    continue;
                }
                if payment.is_some() || incoming != 0 || value_reg != 255 {
                    return None;
                }
                if target != expected_token_in_lower
                    || len != 68
                    || selector_bytes(data) != Some([0xa9, 0x05, 0x9c, 0xbb])
                {
                    return None;
                }
                let pay_recipient = read_address_hex(data, 16)?;
                if patches.len() != 1 || patches[0].0 != 36 || patches[0].1 > 15 {
                    return None;
                }
                match &regs[patches[0].1] {
                    SymVal::CbWord { cd_off } => {
                        payment = Some((target, pay_recipient, Some(*cd_off)));
                    }
                    SymVal::InAmt | SymVal::Const(_) => {
                        payment = Some((target, pay_recipient, None));
                    }
                    _ => return None,
                }
            }
            _ => return None,
        }
    }

    let (pay_token, pay_recipient, debt_cd_off) = payment?;
    let neg_candidates: Vec<usize> = verified_neg_cb
        .into_iter()
        .filter(|&off| Some(off) != debt_cd_off && (4..=0xffff).contains(&off))
        .collect();
    let credit_cb_capture = if neg_candidates.len() == 1 {
        Some(CreditCbCapture {
            mode: CbCaptureMode::NegInt,
            cd_off: neg_candidates[0],
        })
    } else {
        let pos_candidates: Vec<usize> = verified_pos_cb
            .into_iter()
            .filter(|&off| Some(off) != debt_cd_off && (4..=0xffff).contains(&off))
            .collect();
        if pos_candidates.len() == 1 {
            Some(CreditCbCapture {
                mode: CbCaptureMode::Uint,
                cd_off: pos_candidates[0],
            })
        } else {
            None
        }
    };

    Some(CallbackInnerSummary {
        pay_token,
        pay_recipient,
        debt_cd_off,
        credit_cb_capture,
    })
}

#[derive(Debug, Clone)]
enum CallEthValue {
    Const(BigInt),
    InAmt,
}

#[derive(Debug, Clone)]
enum AnalyzedActionStep {
    Allowance {
        token: String,
        spender: String,
        min_amount: BigInt,
        grant: BigInt,
    },
    DirectCall {
        target: String,
        value: CallEthValue,
        dyn_patches: Vec<usize>,
        payload: Vec<u8>,
        is_push_transfer_to: Option<String>,
    },
    CallbackCall {
        target: String,
        incoming_offset: usize,
        outgoing_offset: usize,
        outer_dyn_patches: Vec<usize>,
        outer_patched_calldata: Vec<u8>,
        cb_summary: CallbackInnerSummary,
    },
}

#[derive(Debug, Clone, Copy)]
enum ReturnCapture {
    Uint { step_idx: usize, ret_off: usize },
    NegInt { step_idx: usize, ret_off: usize },
    DeltaBal,
}

#[derive(Debug, Clone)]
struct AnalyzedLegPlan {
    token_in_lower: String,
    token_out_lower: String,
    input_mode: Option<LegInputMode>,
    is_first_hop: bool,
    fixed_first_hop_amount: BigInt,
    steps: Vec<AnalyzedActionStep>,
    return_capture: ReturnCapture,
    can_act_as_hop0_flash_swap: bool,
    drop_leading_push_transfer: bool,
}

fn find_single_executor_recipient_word_offset(
    payload: &[u8],
    max_exclusive_offset: usize,
    executor_lower: &str,
    forbidden_offsets: &[usize],
) -> Option<usize> {
    let exec_bytes = address_to_bytes(executor_lower)?;
    let mut found: Option<usize> = None;
    let limit = max_exclusive_offset.min(payload.len());
    let mut off = 4usize;
    while off + 32 <= limit {
        if !forbidden_offsets.contains(&off)
            && payload[off..off + 12].iter().all(|&b| b == 0)
            && payload[off + 12..off + 32] == exec_bytes
        {
            if found.is_some() {
                return None;
            }
            found = Some(off);
        }
        off += 32;
    }
    found
}

struct LegAnalyzer<'a> {
    token_in_lower: String,
    token_out_lower: String,
    executor_lower: &'a str,
    input_mode: Option<LegInputMode>,
    is_first_hop: bool,
    fixed_first_hop_amount: BigInt,
    warm_allowances: Option<&'a BTreeSet<String>>,
    regs: Vec<SymVal>,
    steps: Vec<AnalyzedActionStep>,
    verified_uint_returns: BTreeMap<usize, usize>,
    verified_neg_int_returns: BTreeMap<usize, usize>,
    hint_uint_returns: BTreeMap<usize, usize>,
    hint_neg_int_returns: BTreeMap<usize, usize>,
    action_call_count: usize,
    last_call_was_out_bal_static: bool,
    last_action_step_idx: Option<usize>,
}

impl<'a> LegAnalyzer<'a> {
    fn run_sub(&mut self, buf: &[u8], depth: usize) -> bool {
        if depth > 3 || buf.len() < 2 || buf[0] != 1 {
            return false;
        }
        let max = max_u256();
        let tp255 = two_pow_255();
        let max_u128 = max_u128_bi();
        let max_u96 = max_u96_bi();
        let zero = BigInt::from(0u8);
        let one = BigInt::from(1u8);

        let mut p = 1usize;
        let mut count = 0usize;
        while p < buf.len() {
            count += 1;
            if count > 128 {
                return false;
            }
            let op = buf[p];
            p += 1;
            match op {
                0 => {
                    if p + 33 > buf.len() {
                        return false;
                    }
                    let dst = buf[p] as usize;
                    let Some(v) = read_u256(buf, p + 1) else {
                        return false;
                    };
                    p += 33;
                    if dst > 15 {
                        return false;
                    }
                    self.regs[dst] = SymVal::Const(v);
                }
                2 => {
                    if p + 4 > buf.len() {
                        return false;
                    }
                    let kind = buf[p];
                    let dst = buf[p + 1] as usize;
                    let a = buf[p + 2] as usize;
                    let b = buf[p + 3] as usize;
                    p += 4;
                    if dst > 15 || a > 15 || b > 15 {
                        return false;
                    }
                    let va = self.regs[a].clone();
                    let vb = self.regs[b].clone();
                    self.regs[dst] = match (kind, &va, &vb) {
                        (_, SymVal::Const(ca), SymVal::Const(cb)) => {
                            let Some(r) = eval_const_math(kind, ca, cb) else {
                                return false;
                            };
                            SymVal::Const(r)
                        }
                        (0 | 1, SymVal::InAmt, SymVal::Const(cb)) if *cb == zero => SymVal::InAmt,
                        (0, SymVal::Const(ca), SymVal::InAmt) if *ca == zero => SymVal::InAmt,
                        (2 | 3, SymVal::InAmt, SymVal::Const(cb)) if *cb == one => SymVal::InAmt,
                        (2, SymVal::Const(ca), SymVal::InAmt) if *ca == one => SymVal::InAmt,
                        (5, SymVal::InAmt, SymVal::Const(cb)) if *cb == max => SymVal::InAmt,
                        (1, SymVal::Const(ca), SymVal::RetWord { call_idx, ret_off })
                            if *ca == max =>
                        {
                            SymVal::OnesCompRet {
                                call_idx: *call_idx,
                                ret_off: *ret_off,
                            }
                        }
                        (0, SymVal::OnesCompRet { call_idx, ret_off }, SymVal::Const(cb))
                            if *cb == one =>
                        {
                            SymVal::NegRetWord {
                                call_idx: *call_idx,
                                ret_off: *ret_off,
                            }
                        }
                        (0, SymVal::Const(ca), SymVal::OnesCompRet { call_idx, ret_off })
                            if *ca == one =>
                        {
                            SymVal::NegRetWord {
                                call_idx: *call_idx,
                                ret_off: *ret_off,
                            }
                        }
                        (6, SymVal::RetWord { call_idx, ret_off }, _) => SymVal::NegRetWord {
                            call_idx: *call_idx,
                            ret_off: *ret_off,
                        },
                        (1, SymVal::OutBalAfter, SymVal::OutBalBefore) => SymVal::OutBalDelta,
                        _ => {
                            if kind == 1 {
                                if let (
                                    SymVal::RetWord { call_idx, ret_off },
                                    SymVal::Const(cb),
                                ) = (va, vb)
                                {
                                    if cb == tp255 {
                                        self.verified_neg_int_returns.insert(call_idx, ret_off);
                                    }
                                }
                            }
                            SymVal::Unknown
                        }
                    };
                }
                3 => {
                    if p + 2 > buf.len() {
                        return false;
                    }
                    let a = buf[p] as usize;
                    let b = buf[p + 1] as usize;
                    p += 2;
                    if a > 15 || b > 15 {
                        return false;
                    }
                    match (&self.regs[a], &self.regs[b]) {
                        (SymVal::Const(ca), SymVal::Const(cb)) if ca != cb => return false,
                        (SymVal::OutBalDelta, SymVal::RetWord { call_idx, ret_off })
                        | (SymVal::RetWord { call_idx, ret_off }, SymVal::OutBalDelta) => {
                            self.verified_uint_returns.insert(*call_idx, *ret_off);
                        }
                        (SymVal::OutBalDelta, SymVal::NegRetWord { call_idx, ret_off })
                        | (SymVal::NegRetWord { call_idx, ret_off }, SymVal::OutBalDelta) => {
                            self.verified_neg_int_returns.insert(*call_idx, *ret_off);
                        }
                        _ => {}
                    }
                }
                4 => {
                    if p + 73 > buf.len() {
                        return false;
                    }
                    let Some(token) = read_address_hex(buf, p) else {
                        return false;
                    };
                    let Some(spender) = read_address_hex(buf, p + 20) else {
                        return false;
                    };
                    let amount_reg = buf[p + 40] as usize;
                    let Some(grant) = read_u256(buf, p + 41) else {
                        return false;
                    };
                    p += 73;
                    if amount_reg > 15 {
                        return false;
                    }
                    let key = format!("{token}:{spender}");
                    if !self.warm_allowances.is_some_and(|w| w.contains(&key)) {
                        match &self.regs[amount_reg] {
                            SymVal::Const(v) => {
                                if v <= &zero {
                                    return false;
                                }
                                self.steps.push(AnalyzedActionStep::Allowance {
                                    token,
                                    spender,
                                    min_amount: v.clone(),
                                    grant,
                                });
                            }
                            SymVal::InAmt if grant >= max_u128 => {
                                self.steps.push(AnalyzedActionStep::Allowance {
                                    token,
                                    spender,
                                    min_amount: BigInt::from(TWO_POW_120),
                                    grant,
                                });
                            }
                            _ => return false,
                        }
                    }
                }
                5 => {
                    if p + 1 > buf.len() {
                        return false;
                    }
                    let dst = buf[p] as usize;
                    p += 1;
                    if dst > 15 {
                        return false;
                    }
                    self.regs[dst] = if self.token_out_lower == ZERO_ADDR_LOWER {
                        if self.action_call_count == 0 {
                            SymVal::OutBalBefore
                        } else {
                            SymVal::OutBalAfter
                        }
                    } else {
                        SymVal::Unknown
                    };
                }
                6 => {
                    if p + 4 > buf.len() {
                        return false;
                    }
                    let dst = buf[p] as usize;
                    let Some(offset) = read_u24(buf, p + 1) else {
                        return false;
                    };
                    p += 4;
                    if dst > 15 {
                        return false;
                    }
                    self.regs[dst] = if self.last_call_was_out_bal_static {
                        if self.action_call_count == 0 {
                            SymVal::OutBalBefore
                        } else {
                            SymVal::OutBalAfter
                        }
                    } else if offset <= 0xffff {
                        if let Some(call_idx) = self.last_action_step_idx {
                            SymVal::RetWord {
                                call_idx,
                                ret_off: offset,
                            }
                        } else {
                            SymVal::Unknown
                        }
                    } else {
                        SymVal::Unknown
                    };
                }
                7 => return false,
                8 => {
                    if p + 6 > buf.len() {
                        return false;
                    }
                    let in_reg = buf[p] as usize;
                    let out_reg = buf[p + 1] as usize;
                    let read_only = buf[p + 2];
                    let Some(len) = read_u24(buf, p + 3) else {
                        return false;
                    };
                    p += 6;
                    if p + len > buf.len() || in_reg > 15 || out_reg > 15 {
                        return false;
                    }
                    let sub = &buf[p..p + len];
                    p += len;
                    if read_only == 1 {
                        self.regs[out_reg] = SymVal::Unknown;
                        continue;
                    }
                    let saved_in = self.regs[in_reg].clone();
                    if !matches!(saved_in, SymVal::Const(_) | SymVal::InAmt) {
                        return false;
                    }
                    let snapshot = self.regs.clone();
                    self.regs[0] = saved_in;
                    for slot in self.regs.iter_mut().skip(1) {
                        *slot = SymVal::Const(zero.clone());
                    }
                    if !self.run_sub(sub, depth + 1) {
                        return false;
                    }
                    let sub_out = self.regs[0].clone();
                    self.regs = snapshot;
                    self.regs[out_reg] = sub_out;
                }
                9 => {
                    if p + 33 > buf.len() {
                        return false;
                    }
                    p += 33;
                }
                10 => {
                    if p + 23 > buf.len() {
                        return false;
                    }
                    let Some(target) = read_address_hex(buf, p) else {
                        return false;
                    };
                    let Some(len) = read_u24(buf, p + 20) else {
                        return false;
                    };
                    p += 23;
                    if p + len > buf.len() || len > 0xffff {
                        return false;
                    }
                    let payload = buf[p..p + len].to_vec();
                    p += len;
                    let step_idx = self.steps.len();
                    self.steps.push(AnalyzedActionStep::DirectCall {
                        target,
                        value: CallEthValue::Const(zero.clone()),
                        dyn_patches: Vec::new(),
                        payload,
                        is_push_transfer_to: None,
                    });
                    self.action_call_count += 1;
                    self.last_call_was_out_bal_static = false;
                    self.last_action_step_idx = Some(step_idx);
                }
                11 => {
                    if p + 36 > buf.len() {
                        return false;
                    }
                    let neg = buf[p];
                    let Some(off) = read_u24(buf, p + 1) else {
                        return false;
                    };
                    let Some(min) = read_u256(buf, p + 4) else {
                        return false;
                    };
                    p += 36;
                    if off <= 0xffff && min <= one {
                        if let Some(step_idx) = self.last_action_step_idx {
                            if neg == 1 {
                                self.hint_neg_int_returns.insert(step_idx, off);
                            } else {
                                self.hint_uint_returns.insert(step_idx, off);
                            }
                        }
                    }
                }
                1 => {
                    if p + 29 > buf.len() {
                        return false;
                    }
                    let Some(target) = read_address_hex(buf, p) else {
                        return false;
                    };
                    let mode = buf[p + 20];
                    let value_reg = buf[p + 21];
                    let Some(incoming) = read_u24(buf, p + 22) else {
                        return false;
                    };
                    let Some(outgoing) = read_u24(buf, p + 25) else {
                        return false;
                    };
                    let patch_count = buf[p + 28] as usize;
                    p += 29;
                    if mode == 2 || p + patch_count * 4 + 3 > buf.len() {
                        return false;
                    }
                    let mut patches = Vec::with_capacity(patch_count);
                    for _ in 0..patch_count {
                        let Some(offset) = read_u24(buf, p) else {
                            return false;
                        };
                        let reg = buf[p + 3] as usize;
                        p += 4;
                        if reg > 15 {
                            return false;
                        }
                        patches.push((offset, reg));
                    }
                    let Some(len) = read_u24(buf, p) else {
                        return false;
                    };
                    p += 3;
                    if p + len > buf.len() {
                        return false;
                    }
                    let raw_calldata = &buf[p..p + len];
                    p += len;

                    if mode == 1 {
                        self.last_action_step_idx = None;
                        self.last_call_was_out_bal_static = patches.is_empty()
                            && target == self.token_out_lower
                            && len == 36
                            && selector_bytes(raw_calldata) == Some([0x70, 0xa0, 0x82, 0x31])
                            && read_address_hex(raw_calldata, 16).as_deref()
                                == Some(self.executor_lower);
                        continue;
                    }

                    self.last_call_was_out_bal_static = false;
                    let call_val = if value_reg == 255 {
                        CallEthValue::Const(zero.clone())
                    } else if (value_reg as usize) <= 15 {
                        match &self.regs[value_reg as usize] {
                            SymVal::Const(v) => CallEthValue::Const(v.clone()),
                            SymVal::InAmt => CallEthValue::InAmt,
                            _ => return false,
                        }
                    } else {
                        return false;
                    };

                    if incoming == 0 {
                        if len > 0xffff {
                            return false;
                        }
                        let mut patched = raw_calldata.to_vec();
                        let mut dyn_patches = Vec::<usize>::new();
                        for (offset, reg) in patches {
                            if offset < 4 || offset + 32 > patched.len() || offset > 0xffff {
                                return false;
                            }
                            match &self.regs[reg] {
                                SymVal::Const(v) => {
                                    let Some(b) = uint256_to_bytes(v) else {
                                        return false;
                                    };
                                    patched[offset..offset + 32].copy_from_slice(&b);
                                }
                                SymVal::InAmt => {
                                    patched[offset..offset + 32].fill(0);
                                    if !dyn_patches.contains(&offset) {
                                        dyn_patches.push(offset);
                                    }
                                }
                                _ => return false,
                            }
                        }
                        if dyn_patches.len() > 2 {
                            return false;
                        }
                        if let CallEthValue::Const(ref v) = call_val {
                            if v > &max_u96 {
                                return false;
                            }
                        }

                        let is_push_transfer_to = if target == self.token_in_lower
                            && matches!(&call_val, CallEthValue::Const(v) if *v == zero)
                            && patched.len() == 68
                            && selector_bytes(&patched) == Some([0xa9, 0x05, 0x9c, 0xbb])
                            && if self.is_first_hop {
                                dyn_patches.is_empty()
                                    && read_u256(&patched, 36).as_ref()
                                        == Some(&self.fixed_first_hop_amount)
                            } else {
                                dyn_patches.len() == 1 && dyn_patches[0] == 36
                            } {
                            read_address_hex(&patched, 16)
                        } else {
                            None
                        };

                        let step_idx = self.steps.len();
                        self.steps.push(AnalyzedActionStep::DirectCall {
                            target,
                            value: call_val,
                            dyn_patches,
                            payload: patched,
                            is_push_transfer_to,
                        });
                        self.action_call_count += 1;
                        self.last_action_step_idx = Some(step_idx);
                    } else {
                        if !matches!(&call_val, CallEthValue::Const(v) if *v == zero) {
                            return false;
                        }
                        if incoming > 0xffff || outgoing < 36 || outgoing > raw_calldata.len() {
                            return false;
                        }
                        let Some(script_len) = read_u256_as_usize(raw_calldata, outgoing - 32)
                        else {
                            return false;
                        };
                        if script_len < 38 || outgoing + script_len > raw_calldata.len() {
                            return false;
                        }
                        let mut patched = raw_calldata.to_vec();
                        let mut outer_dyn_patches = Vec::<usize>::new();
                        let mut seeded_inner_regs = BTreeMap::<usize, SymVal>::new();

                        for (offset, reg) in patches {
                            if offset < 4 || offset + 32 > patched.len() {
                                return false;
                            }
                            let pv = self.regs[reg].clone();
                            if !matches!(pv, SymVal::Const(_) | SymVal::InAmt) {
                                return false;
                            }
                            if offset < outgoing - 32 {
                                match pv {
                                    SymVal::Const(v) => {
                                        let Some(b) = uint256_to_bytes(&v) else {
                                            return false;
                                        };
                                        patched[offset..offset + 32].copy_from_slice(&b);
                                    }
                                    SymVal::InAmt => {
                                        if offset > 0xffff {
                                            return false;
                                        }
                                        patched[offset..offset + 32].fill(0);
                                        if !outer_dyn_patches.contains(&offset) {
                                            outer_dyn_patches.push(offset);
                                        }
                                    }
                                    _ => return false,
                                }
                            } else if offset >= outgoing {
                                let rel = offset - outgoing;
                                if rel == 1 {
                                    seeded_inner_regs.insert(0, pv.clone());
                                } else if rel >= 38 {
                                    let inner_val_off = rel - 36;
                                    if inner_val_off >= 2
                                        && patched.get(outgoing + 36 + inner_val_off - 2)
                                            == Some(&0)
                                    {
                                        if let Some(&dst_reg) =
                                            patched.get(outgoing + 36 + inner_val_off - 1)
                                        {
                                            if dst_reg <= 15 {
                                                seeded_inner_regs
                                                    .insert(dst_reg as usize, pv.clone());
                                            }
                                        }
                                    }
                                }
                                if let SymVal::Const(v) = pv {
                                    let Some(b) = uint256_to_bytes(&v) else {
                                        return false;
                                    };
                                    patched[offset..offset + 32].copy_from_slice(&b);
                                }
                            } else {
                                return false;
                            }
                        }

                        if outer_dyn_patches.len() > 1 {
                            return false;
                        }
                        let nested_script = &patched[outgoing..outgoing + script_len];
                        if nested_script.first() != Some(&0x0e) {
                            return false;
                        }
                        let Some(inner_prog_len) = read_u24(nested_script, 33) else {
                            return false;
                        };
                        if 36 + inner_prog_len != nested_script.len() {
                            return false;
                        }
                        let inner_prog = &nested_script[36..36 + inner_prog_len];
                        let Some(cb_summary) = analyze_callback_inner_program(
                            inner_prog,
                            &self.token_in_lower,
                            &seeded_inner_regs,
                        ) else {
                            return false;
                        };
                        if self.input_mode == Some(LegInputMode::Maximum)
                            && cb_summary.debt_cd_off.is_none()
                        {
                            return false;
                        }

                        let step_idx = self.steps.len();
                        self.steps.push(AnalyzedActionStep::CallbackCall {
                            target,
                            incoming_offset: incoming,
                            outgoing_offset: outgoing,
                            outer_dyn_patches,
                            outer_patched_calldata: patched,
                            cb_summary,
                        });
                        self.action_call_count += 1;
                        self.last_action_step_idx = Some(step_idx);
                    }
                }
                _ => return false,
            }
        }
        true
    }
}

fn analyze_leg_for_botvm_v4(
    leg: &V4FlowLeg,
    executor_lower: &str,
    is_first_hop: bool,
    fixed_first_hop_amount: &BigInt,
    warm_allowances: Option<&BTreeSet<String>>,
) -> Option<AnalyzedLegPlan> {
    if leg.program.len() < 2 || leg.program[0] != 1 {
        return None;
    }
    let zero = BigInt::from(0u8);
    let mut regs = vec![SymVal::Const(zero); 16];
    regs[0] = if is_first_hop {
        SymVal::Const(fixed_first_hop_amount.clone())
    } else {
        SymVal::InAmt
    };
    let mut analyzer = LegAnalyzer {
        token_in_lower: leg.token_in.to_lowercase(),
        token_out_lower: leg.token_out.to_lowercase(),
        executor_lower,
        input_mode: leg.input_mode,
        is_first_hop,
        fixed_first_hop_amount: fixed_first_hop_amount.clone(),
        warm_allowances,
        regs,
        steps: Vec::new(),
        verified_uint_returns: BTreeMap::new(),
        verified_neg_int_returns: BTreeMap::new(),
        hint_uint_returns: BTreeMap::new(),
        hint_neg_int_returns: BTreeMap::new(),
        action_call_count: 0,
        last_call_was_out_bal_static: false,
        last_action_step_idx: None,
    };
    if !analyzer.run_sub(&leg.program, 0) || analyzer.action_call_count == 0 {
        return None;
    }
    let last_call_step_idx = analyzer
        .steps
        .iter()
        .rposition(|s| !matches!(s, AnalyzedActionStep::Allowance { .. }))?;

    let return_capture =
        if let Some(&ret_off) = analyzer.verified_uint_returns.get(&last_call_step_idx) {
            ReturnCapture::Uint {
                step_idx: last_call_step_idx,
                ret_off,
            }
        } else if let Some(&ret_off) = analyzer.verified_neg_int_returns.get(&last_call_step_idx) {
            ReturnCapture::NegInt {
                step_idx: last_call_step_idx,
                ret_off,
            }
        } else if analyzer.action_call_count == 1 {
            if let Some(&ret_off) = analyzer.hint_neg_int_returns.get(&last_call_step_idx) {
                ReturnCapture::NegInt {
                    step_idx: last_call_step_idx,
                    ret_off,
                }
            } else if let Some(&ret_off) = analyzer.hint_uint_returns.get(&last_call_step_idx) {
                if matches!(
                    &analyzer.steps[last_call_step_idx],
                    AnalyzedActionStep::DirectCall {
                        is_push_transfer_to: None,
                        ..
                    }
                ) {
                    ReturnCapture::Uint {
                        step_idx: last_call_step_idx,
                        ret_off,
                    }
                } else {
                    ReturnCapture::DeltaBal
                }
            } else {
                ReturnCapture::DeltaBal
            }
        } else {
            ReturnCapture::DeltaBal
        };

    let can_act_as_hop0_flash_swap = analyzer.steps.len() == 1
        && match &analyzer.steps[0] {
            AnalyzedActionStep::CallbackCall { cb_summary, .. } => {
                (leg.input_mode.is_none()
                    || (leg.input_mode == Some(LegInputMode::Maximum)
                        && cb_summary.debt_cd_off.is_some()))
                    && analyzer.token_in_lower != ZERO_ADDR_LOWER
                    && analyzer.token_out_lower != ZERO_ADDR_LOWER
                    && cb_summary.credit_cb_capture.is_some()
            }
            _ => false,
        };

    Some(AnalyzedLegPlan {
        token_in_lower: analyzer.token_in_lower,
        token_out_lower: analyzer.token_out_lower,
        input_mode: leg.input_mode,
        is_first_hop,
        fixed_first_hop_amount: fixed_first_hop_amount.clone(),
        steps: analyzer.steps,
        return_capture,
        can_act_as_hop0_flash_swap,
        drop_leading_push_transfer: false,
    })
}

pub fn is_hop0_exact_in_flash_capable_program(
    program: &[u8],
    executor: &str,
    input_mode: Option<LegInputMode>,
) -> bool {
    let exec_lower = executor.to_lowercase();
    let mut probe_token_in = "0x00000000000000000000000000000000000000aa".to_string();

    if program.len() >= 2 {
        let mut p = 1usize;
        while p < program.len() {
            let op = program[p];
            p += 1;
            match op {
                0 | 9 => p += 33,
                2 | 6 | 7 => p += 4,
                3 => p += 2,
                4 => p += 73,
                5 => p += 1,
                8 => {
                    let Some(l) = read_u24(program, p + 3) else {
                        break;
                    };
                    p += 6 + l;
                }
                10 => {
                    let Some(l) = read_u24(program, p + 20) else {
                        break;
                    };
                    p += 23 + l;
                }
                11 => p += 36,
                1 => {
                    if p + 29 > program.len() {
                        break;
                    }
                    let mode = program[p + 20];
                    let Some(inc) = read_u24(program, p + 22) else {
                        break;
                    };
                    let Some(out) = read_u24(program, p + 25) else {
                        break;
                    };
                    let pc = program[p + 28] as usize;
                    p += 29 + if mode == 2 { 3 } else { 0 } + pc * 4;
                    let Some(len) = read_u24(program, p) else {
                        break;
                    };
                    p += 3;
                    if mode == 0 && inc > 0 && out >= 36 && out <= len {
                        let Some(cd) = program.get(p..p + len) else {
                            return false;
                        };
                        let Some(s_len) = read_u256_as_usize(cd, out - 32) else {
                            return false;
                        };
                        if s_len >= 38 && out + s_len <= cd.len() && cd.get(out) == Some(&0x0e) {
                            let inner = &cd[out + 36..out + s_len];
                            let mut ip = 1usize;
                            while ip < inner.len() {
                                let iop = inner[ip];
                                ip += 1;
                                match iop {
                                    0 | 9 => ip += 33,
                                    2 | 6 | 7 => ip += 4,
                                    3 => ip += 2,
                                    4 => ip += 73,
                                    5 => ip += 1,
                                    8 => {
                                        let Some(l) = read_u24(inner, ip + 3) else {
                                            break;
                                        };
                                        ip += 6 + l;
                                    }
                                    10 => {
                                        let Some(l) = read_u24(inner, ip + 20) else {
                                            break;
                                        };
                                        ip += 23 + l;
                                    }
                                    11 => ip += 36,
                                    1 => {
                                        if ip + 29 > inner.len() {
                                            break;
                                        }
                                        let imode = inner[ip + 20];
                                        let ipc = inner[ip + 28] as usize;
                                        let Some(itarget) = read_address_hex(inner, ip) else {
                                            break;
                                        };
                                        ip += 29 + if imode == 2 { 3 } else { 0 } + ipc * 4;
                                        let Some(ilen) = read_u24(inner, ip) else {
                                            break;
                                        };
                                        ip += 3 + ilen;
                                        if imode == 0 {
                                            probe_token_in = itarget;
                                            break;
                                        }
                                    }
                                    _ => break,
                                }
                            }
                        }
                    }
                    p += len;
                }
                _ => break,
            }
        }
    }

    let leg = V4FlowLeg {
        token_in: probe_token_in,
        token_out: "0x00000000000000000000000000000000000000bb".to_string(),
        program: program.to_vec(),
        input_mode,
    };
    analyze_leg_for_botvm_v4(&leg, &exec_lower, true, &BigInt::from(1_000_000u64), None)
        .is_some_and(|a| a.can_act_as_hop0_flash_swap)
}

fn emit_analyzed_leg(analyzed: &AnalyzedLegPlan, capture_output: bool) -> Option<Vec<u8>> {
    let mut out = Vec::<u8>::new();
    let need_delta_bal =
        capture_output && matches!(analyzed.return_capture, ReturnCapture::DeltaBal);
    if need_delta_bal {
        out.extend_from_slice(&encode_dyn_snap_bal_v4(&analyzed.token_out_lower)?);
    }

    let zero = BigInt::from(0u8);
    let max_u128 = max_u128_bi();

    for (s_idx, step) in analyzed.steps.iter().enumerate() {
        if s_idx == 0
            && analyzed.drop_leading_push_transfer
            && matches!(
                step,
                AnalyzedActionStep::DirectCall {
                    is_push_transfer_to: Some(_),
                    ..
                }
            )
        {
            continue;
        }
        match step {
            AnalyzedActionStep::Allowance {
                token,
                spender,
                min_amount,
                grant,
            } => {
                out.extend_from_slice(&encode_ensure_allowance_op(
                    token, spender, min_amount, grant,
                )?);
            }
            AnalyzedActionStep::DirectCall {
                target,
                value,
                dyn_patches,
                payload,
                ..
            } => {
                let attach_cap = if capture_output {
                    match analyzed.return_capture {
                        ReturnCapture::Uint { step_idx, ret_off } if step_idx == s_idx => {
                            Some((V4_DYN_CAP_RET_UINT, ret_off))
                        }
                        ReturnCapture::NegInt { step_idx, ret_off } if step_idx == s_idx => {
                            Some((V4_DYN_CAP_RET_NEG_INT, ret_off))
                        }
                        _ => None,
                    }
                } else {
                    None
                };
                let cap_flag = attach_cap.map_or(0u8, |(f, _)| f);
                let ret_off = attach_cap.map_or(0usize, |(_, o)| o);
                let use_dyn_val = matches!(value, CallEthValue::InAmt);

                if !use_dyn_val && dyn_patches.is_empty() && cap_flag == 0 {
                    if let CallEthValue::Const(v) = value {
                        if *v == zero {
                            out.extend_from_slice(&encode_call(target, payload)?);
                        } else {
                            out.extend_from_slice(&encode_call_value(target, v, payload)?);
                        }
                    }
                } else if !use_dyn_val && matches!(value, CallEthValue::Const(v) if *v > zero) {
                    return None;
                } else {
                    let mut flags = cap_flag | if use_dyn_val { V4_DYN_USE_VALUE } else { 0 };
                    let mut patch1 = 0usize;
                    let mut patch2 = 0usize;
                    if let Some(&p1) = dyn_patches.first() {
                        flags |= V4_DYN_PATCH_1;
                        patch1 = p1;
                    }
                    if let Some(&p2) = dyn_patches.get(1) {
                        flags |= V4_DYN_PATCH_2;
                        patch2 = p2;
                    }
                    out.extend_from_slice(&encode_dyn_call_v4(
                        flags, 0, target, patch1, patch2, ret_off, payload,
                    )?);
                }
            }
            AnalyzedActionStep::CallbackCall {
                target,
                incoming_offset,
                outgoing_offset,
                outer_dyn_patches,
                outer_patched_calldata,
                cb_summary,
            } => {
                let mut patch2 = 0usize;
                let mut use_outer_patch2 = false;
                let cb_bytes = if let Some(debt_cd_off) = (analyzed.input_mode
                    == Some(LegInputMode::Maximum))
                .then_some(cb_summary.debt_cd_off)
                .flatten()
                {
                    let pay_op = encode_compact_cb_debt_pay_v4(
                        &cb_summary.pay_token,
                        &cb_summary.pay_recipient,
                        target,
                        debt_cd_off,
                        true,
                    )?;
                    if analyzed.is_first_hop {
                        let capped = if analyzed.fixed_first_hop_amount <= max_u128 {
                            &analyzed.fixed_first_hop_amount
                        } else {
                            &max_u128
                        };
                        let mut v = encode_dyn_const_v4(capped)?;
                        v.extend_from_slice(&pay_op);
                        v
                    } else {
                        pay_op
                    }
                } else if analyzed.is_first_hop {
                    let cd = build_erc20_transfer_calldata(
                        &cb_summary.pay_recipient,
                        &analyzed.fixed_first_hop_amount,
                    )?;
                    encode_call(&cb_summary.pay_token, &cd)?
                } else {
                    let cd = build_erc20_transfer_calldata(&cb_summary.pay_recipient, &zero)?;
                    patch2 = outgoing_offset + 60;
                    use_outer_patch2 = true;
                    encode_call(&cb_summary.pay_token, &cd)?
                };

                let spliced =
                    splice_trailing_abi_bytes(outer_patched_calldata, *outgoing_offset, &cb_bytes)?;
                if spliced.len() > 0xffff {
                    return None;
                }

                let attach_cap = if capture_output {
                    match analyzed.return_capture {
                        ReturnCapture::Uint { step_idx, ret_off } if step_idx == s_idx => {
                            Some((V4_DYN_CAP_RET_UINT, ret_off))
                        }
                        ReturnCapture::NegInt { step_idx, ret_off } if step_idx == s_idx => {
                            Some((V4_DYN_CAP_RET_NEG_INT, ret_off))
                        }
                        _ => None,
                    }
                } else {
                    None
                };
                let cap_flag = attach_cap.map_or(0u8, |(f, _)| f);
                let ret_off = attach_cap.map_or(0usize, |(_, o)| o);

                let mut flags = V4_DYN_HAS_CB | cap_flag;
                let mut patch1 = 0usize;
                if outer_dyn_patches.len() == 1 {
                    flags |= V4_DYN_PATCH_1;
                    patch1 = outer_dyn_patches[0];
                }
                if use_outer_patch2 {
                    if patch2 > 0xffff {
                        return None;
                    }
                    flags |= V4_DYN_PATCH_2;
                }
                if flags == V4_DYN_HAS_CB {
                    out.extend_from_slice(&encode_call_cb(*incoming_offset, target, &spliced)?);
                } else {
                    out.extend_from_slice(&encode_dyn_call_v4(
                        flags,
                        *incoming_offset,
                        target,
                        patch1,
                        if use_outer_patch2 { patch2 } else { 0 },
                        ret_off,
                        &spliced,
                    )?);
                }
            }
        }
    }

    if need_delta_bal {
        out.extend_from_slice(&encode_dyn_delta_bal_v4(&analyzed.token_out_lower)?);
    }
    Some(out)
}

fn apply_pool_to_pool_direct_piping(
    analyzed_legs: &mut [Option<AnalyzedLegPlan>],
    executor_lower: &str,
    hop0_is_outer_flash: bool,
) {
    if analyzed_legs.len() < 2 {
        return;
    }
    for i in 0..analyzed_legs.len() - 1 {
        if i == 0 && hop0_is_outer_flash {
            continue;
        }
        let (left, right) = analyzed_legs.split_at_mut(i + 1);
        let (Some(cur), Some(next)) = (&mut left[i], &mut right[0]) else {
            continue;
        };
        let step_idx = match cur.return_capture {
            ReturnCapture::Uint { step_idx, .. } | ReturnCapture::NegInt { step_idx, .. } => {
                step_idx
            }
            ReturnCapture::DeltaBal => continue,
        };
        if cur.token_out_lower == ZERO_ADDR_LOWER || cur.token_out_lower != next.token_in_lower {
            continue;
        }
        let Some(AnalyzedActionStep::DirectCall {
            is_push_transfer_to: Some(push_rec),
            ..
        }) = next.steps.first()
        else {
            continue;
        };
        let push_receiver = push_rec.to_lowercase();
        let Some(push_bytes) = address_to_bytes(&push_receiver) else {
            continue;
        };
        if push_receiver == cur.token_in_lower
            || push_receiver == cur.token_out_lower
            || push_receiver == ZERO_ADDR_LOWER
        {
            continue;
        }
        match &mut cur.steps[step_idx] {
            AnalyzedActionStep::Allowance { .. } => continue,
            AnalyzedActionStep::DirectCall {
                target,
                dyn_patches,
                payload,
                is_push_transfer_to,
                ..
            } => {
                if is_push_transfer_to.is_some() || push_receiver == *target {
                    continue;
                }
                if let Some(rec_off) = find_single_executor_recipient_word_offset(
                    payload,
                    payload.len(),
                    executor_lower,
                    dyn_patches,
                ) {
                    payload[rec_off + 12..rec_off + 32].copy_from_slice(&push_bytes);
                    next.drop_leading_push_transfer = true;
                }
            }
            AnalyzedActionStep::CallbackCall {
                target,
                outgoing_offset,
                outer_dyn_patches,
                outer_patched_calldata,
                ..
            } => {
                if push_receiver == *target {
                    continue;
                }
                if let Some(rec_off) = find_single_executor_recipient_word_offset(
                    outer_patched_calldata,
                    outgoing_offset.saturating_sub(32),
                    executor_lower,
                    outer_dyn_patches,
                ) {
                    outer_patched_calldata[rec_off + 12..rec_off + 32].copy_from_slice(&push_bytes);
                    next.drop_leading_push_transfer = true;
                }
            }
        }
    }
}

fn leg_mentions_address(
    leg: &V4FlowLeg,
    analyzed: Option<&AnalyzedLegPlan>,
    addr_lower: &str,
) -> bool {
    if let Some(a) = analyzed {
        for s in &a.steps {
            match s {
                AnalyzedActionStep::Allowance { token, spender, .. }
                    if token == addr_lower || spender == addr_lower =>
                {
                    return true;
                }
                AnalyzedActionStep::DirectCall {
                    target,
                    is_push_transfer_to,
                    ..
                } if target == addr_lower || is_push_transfer_to.as_deref() == Some(addr_lower) => {
                    return true;
                }
                AnalyzedActionStep::CallbackCall {
                    target, cb_summary, ..
                } if target == addr_lower || cb_summary.pay_recipient == addr_lower => {
                    return true;
                }
                _ => {}
            }
        }
        return false;
    }
    let needle = addr_lower.strip_prefix("0x").unwrap_or(addr_lower);
    hex::encode(&leg.program).contains(needle)
}

struct OuterFundingWrapper {
    provider: String,
    incoming_offset: usize,
    outgoing_offset: usize,
    call_data: Vec<u8>,
    repayment_chunks: Vec<Vec<u8>>,
}

fn parse_outer_funding_wrapper(
    root: &V4PlanNode,
    flow_child_idx: Option<usize>,
    legacy_outer_script: &[u8],
    warm_allowances: Option<&BTreeSet<String>>,
) -> Option<OuterFundingWrapper> {
    let max_u256_val = max_u256();
    let zero = BigInt::from(0u8);
    let mut repayment_chunks = Vec::<Vec<u8>>::new();

    for (idx, child) in root.children.iter().enumerate() {
        if Some(idx) == flow_child_idx
            || child.adapter_id == "assert-balance"
            || child.adapter_id == "skip"
        {
            continue;
        }
        if child.adapter_id == "erc20-approve" {
            let spender = child.spender.as_deref().unwrap_or("").to_lowercase();
            let token = child.target.to_lowercase();
            if spender.is_empty() || token.is_empty() {
                return None;
            }
            let min_allow = child.minimum_allowance.as_ref().unwrap_or(&child.amount);
            let grant = child.param_amount.as_ref().unwrap_or(&max_u256_val);
            let key = format!("{token}:{spender}");
            if !warm_allowances.is_some_and(|w| w.contains(&key)) {
                repayment_chunks.push(encode_ensure_allowance_op(
                    &token, &spender, min_allow, grant,
                )?);
            }
        } else if child.adapter_id == "erc20-transfer" {
            let to = child.to.as_deref().unwrap_or("");
            let amt = child.param_amount.as_ref().unwrap_or(&child.amount);
            if to.is_empty() || amt <= &zero {
                return None;
            }
            let cd = build_erc20_transfer_calldata(to, amt)?;
            repayment_chunks.push(encode_call(&child.target, &cd)?);
        } else {
            return None;
        }
    }

    // Case 1: selector-native-funding wrapper (0x0e [amount:32] [len:3] [0x01, optional 0x09, 0x01 CALL(...)])
    if legacy_outer_script.len() >= 40 && legacy_outer_script[0] == 0x0e {
        let prog_len = read_u24(legacy_outer_script, 33)?;
        if 36 + prog_len == legacy_outer_script.len() {
            let prog = &legacy_outer_script[36..];
            if prog.len() >= 2 && prog[0] == 1 {
                let mut p = 1usize;
                while p < prog.len() {
                    let op = prog[p];
                    p += 1;
                    if op == 9 {
                        if p + 33 > prog.len() {
                            break;
                        }
                        p += 33;
                        continue;
                    }
                    if op == 1 && p + 29 <= prog.len() {
                        let provider = read_address_hex(prog, p)?;
                        let mode = prog[p + 20];
                        let value_reg = prog[p + 21];
                        let incoming_offset = read_u24(prog, p + 22)?;
                        let outgoing_offset = read_u24(prog, p + 25)?;
                        let patch_count = prog[p + 28];
                        p += 29;
                        if mode == 0
                            && value_reg == 255
                            && incoming_offset > 0
                            && outgoing_offset >= 36
                            && patch_count == 0
                            && p + 3 <= prog.len()
                        {
                            let len = read_u24(prog, p)?;
                            p += 3;
                            if p + len == prog.len() {
                                return Some(OuterFundingWrapper {
                                    provider,
                                    incoming_offset,
                                    outgoing_offset,
                                    call_data: prog[p..p + len].to_vec(),
                                    repayment_chunks,
                                });
                            }
                        }
                    }
                    break;
                }
            }
        }
    }

    // Case 2: legacy direct wrapper [0x02 SET_FIELD2(f2:3)] [0x00 CALL(provider:20, len:3, data:len)] [0x05 CLEAR_STATE]
    if legacy_outer_script.len() >= 29
        && legacy_outer_script[0] == 0x02
        && legacy_outer_script[4] == 0x00
        && legacy_outer_script[legacy_outer_script.len() - 1] == 0x05
    {
        let incoming_offset = read_u24(legacy_outer_script, 1)?;
        let provider = read_address_hex(legacy_outer_script, 5)?;
        let len = read_u24(legacy_outer_script, 25)?;
        if 28 + len + 1 == legacy_outer_script.len()
            && incoming_offset > 0
            && incoming_offset <= 0xffff
        {
            let call_data = &legacy_outer_script[28..28 + len];
            let mut head = 4usize;
            while head + 32 <= call_data.len().min(260) {
                if let Some(rel) = read_u256_as_usize(call_data, head) {
                    if rel >= 32 && rel <= call_data.len() {
                        let out_off = 4 + rel + 32;
                        if out_off >= 36 && out_off <= call_data.len() {
                            if let Some(b_len) = read_u256_as_usize(call_data, out_off - 32) {
                                if out_off.checked_add((b_len + 31) & !31) == Some(call_data.len())
                                {
                                    return Some(OuterFundingWrapper {
                                        provider,
                                        incoming_offset,
                                        outgoing_offset: out_off,
                                        call_data: call_data.to_vec(),
                                        repayment_chunks,
                                    });
                                }
                            }
                        }
                    }
                }
                head += 32;
            }
        }
    }

    None
}

fn script_contains_v4_dynamic_ops(buf: &[u8], depth: usize) -> bool {
    if depth > 2 || buf.is_empty() {
        return false;
    }
    let mut pos = if buf[0] == 0x12 && buf.len() > 37 {
        37
    } else if buf[0] == 0x17 && buf.len() > 31 {
        31
    } else if buf[0] == 0x10 && buf.len() > 25 {
        25
    } else {
        0
    };
    let max = max_u256();

    while pos < buf.len() {
        match buf[pos] {
            0x13..=0x15 => return true,
            0x00 => {
                let Some(len) = read_u24(buf, pos + 21) else {
                    return false;
                };
                if pos + 24 > buf.len() {
                    return false;
                }
                pos += 24 + len;
            }
            0x01 => {
                let Some(len) = read_u24(buf, pos + 33) else {
                    return false;
                };
                if pos + 36 > buf.len() {
                    return false;
                }
                pos += 36 + len;
            }
            0x02 | 0x04 => pos += 4,
            0x03 => {
                let Some(len) = read_u24(buf, pos + 1) else {
                    return false;
                };
                if pos + 4 > buf.len() {
                    return false;
                }
                pos += 4 + len;
            }
            0x05 => pos += 1,
            0x08 => pos += 53,
            0x0a => pos += 105,
            0x0e => {
                if pos + 36 > buf.len() {
                    return false;
                }
                if read_u256(buf, pos + 1).as_ref() == Some(&max) {
                    return true;
                }
                let Some(len) = read_u24(buf, pos + 33) else {
                    return false;
                };
                pos += 36 + len;
            }
            0x11 => {
                if pos + 25 > buf.len() {
                    return false;
                }
                let len = ((buf[pos + 23] as usize) << 8) | (buf[pos + 24] as usize);
                if pos + 25 + len > buf.len() {
                    return false;
                }
                let call_data = &buf[pos + 25..pos + 25 + len];
                let mut head = 4usize;
                while head + 32 <= call_data.len().min(260) {
                    if let Some(rel) = read_u256_as_usize(call_data, head) {
                        if rel >= 32 && rel <= call_data.len() {
                            let out_off = 4 + rel + 32;
                            if out_off >= 36 && out_off <= call_data.len() {
                                if let Some(b_len) = read_u256_as_usize(call_data, out_off - 32) {
                                    if b_len > 0
                                        && out_off + b_len <= call_data.len()
                                        && script_contains_v4_dynamic_ops(
                                            &call_data[out_off..out_off + b_len],
                                            depth + 1,
                                        )
                                    {
                                        return true;
                                    }
                                }
                            }
                        }
                    }
                    head += 32;
                }
                pos += 25 + len;
            }
            _ => return false,
        }
    }
    false
}

fn decode_botvm_execute_script_bytes(buf: &[u8]) -> Option<&[u8]> {
    if buf.len() < 4 {
        return None;
    }
    let sel = [buf[0], buf[1], buf[2], buf[3]];
    if sel == BOTVM_EXECUTE_RAW_SELECTOR {
        return Some(&buf[4..]);
    }
    if sel == BOTVM_EXECUTE_SELECTOR {
        let args = &buf[4..];
        let rel = read_u256_as_usize(args, 0)?;
        let len = read_u256_as_usize(args, rel)?;
        let start = rel.checked_add(32)?;
        let end = start.checked_add(len)?;
        return args.get(start..end);
    }
    None
}

pub fn is_botvm_v4_compact_dynamic_script(bytes: &[u8], check_execute_selector: bool) -> bool {
    let script = if check_execute_selector
        && bytes.len() >= 4
        && (bytes[0..4] == BOTVM_EXECUTE_SELECTOR || bytes[0..4] == BOTVM_EXECUTE_RAW_SELECTOR)
    {
        let Some(decoded) = decode_botvm_execute_script_bytes(bytes) else {
            return false;
        };
        decoded
    } else {
        bytes
    };
    script_contains_v4_dynamic_ops(script, 0)
}

pub fn supports_botvm_v4_dynamic_opcodes(runtime_code_hex: Option<&str>) -> bool {
    runtime_code_hex.is_some_and(|code| {
        code.to_lowercase()
            .contains(BOTVM_V4_DYNAMIC_OPCODES_MAGIC_HEX)
    })
}

fn encode_exec_subscript_calldata(cycle_core: &[u8]) -> Option<Vec<u8>> {
    let padded_len = (cycle_core.len() + 31) & !31;
    let mut out = vec![0u8; 4 + 32 + 32 + padded_len];
    out[..4].copy_from_slice(&BOTVM_SUBSCRIPT_SELECTOR);
    out[35] = 0x20;
    let len_bytes = uint256_to_bytes(&BigInt::from(cycle_core.len()))?;
    out[36..68].copy_from_slice(&len_bytes);
    out[68..68 + cycle_core.len()].copy_from_slice(cycle_core);
    Some(out)
}

fn build_balance_of_calldata(account_bytes: [u8; 20]) -> Vec<u8> {
    let mut out = Vec::with_capacity(36);
    out.extend_from_slice(&[0x70, 0xa0, 0x82, 0x31]);
    out.extend_from_slice(&[0u8; 12]);
    out.extend_from_slice(&account_bytes);
    out
}

fn push_rap_static_call(prog: &mut Vec<u8>, target: &str, calldata: &[u8]) -> Option<()> {
    let addr = address_to_bytes(target)?;
    prog.push(1);
    prog.extend_from_slice(&addr);
    prog.extend_from_slice(&[1, 255, 0, 0, 0, 0, 0, 0, 0]);
    push_u24(prog, calldata.len());
    prog.extend_from_slice(calldata);
    Some(())
}

fn push_rap_direct_call(prog: &mut Vec<u8>, target: &str, calldata: &[u8]) -> Option<()> {
    let addr = address_to_bytes(target)?;
    prog.push(10);
    prog.extend_from_slice(&addr);
    push_u24(prog, calldata.len());
    prog.extend_from_slice(calldata);
    Some(())
}

pub fn compile_resolved_plan_for_botvm_v4<F>(
    root: &V4PlanNode,
    executor: &str,
    mut compile_legacy_node: F,
    options: &V4CompileOptions<'_>,
) -> Option<Vec<u8>>
where
    F: FnMut(&V4PlanNode, &str) -> Result<Vec<u8>, String>,
{
    let enabled =
        options.force_botvm_v4 || supports_botvm_v4_dynamic_opcodes(options.executor_runtime_code);
    if !enabled {
        return None;
    }

    let is_direct_flow = root.adapter_id == "runtime-amount-flow";
    let (flow_node, flow_child_idx) = if is_direct_flow {
        (root, None)
    } else {
        let idx = root
            .children
            .iter()
            .position(|c| c.adapter_id == "runtime-amount-flow")?;
        (&root.children[idx], Some(idx))
    };

    let zero = BigInt::from(0u8);
    let one = BigInt::from(1u8);
    let max_u128 = max_u128_bi();
    let max_u96 = max_u96_bi();
    let max_u256_val = max_u256();

    if !flow_node.children.is_empty() || flow_node.amount <= zero {
        return None;
    }
    if flow_node.legs_present_invalid || flow_node.has_settlement_program {
        return None;
    }
    let legs = flow_node.legs.as_ref()?;
    if flow_node.quote_tolerance_invalid {
        return None;
    }
    if let Some(ref tol) = flow_node.quote_tolerance_raw_units {
        if tol < &zero {
            return None;
        }
    }

    let flash_token_lower = flow_node.token_in.to_lowercase();
    if flow_node.token_out.to_lowercase() != flash_token_lower {
        return None;
    }
    let flash_amount = &flow_node.amount;
    let minimum_return = flow_node.minimum_return.as_ref()?;
    if minimum_return < flash_amount {
        return None;
    }
    let raw_min_profit = if minimum_return > flash_amount {
        minimum_return - flash_amount
    } else {
        one.clone()
    };

    if legs.len() < 2 || legs.len() > 6 {
        return None;
    }

    let mut cursor_tok = flash_token_lower.clone();
    for leg in legs {
        let in_low = leg.token_in.to_lowercase();
        let out_low = leg.token_out.to_lowercase();
        if in_low != cursor_tok || in_low == out_low {
            return None;
        }
        cursor_tok = out_low;
    }
    if cursor_tok != flash_token_lower {
        return None;
    }

    if flow_node.profit_tail_present_invalid {
        return None;
    }
    let profit_tail_leg: Option<&V4FlowLeg> = match flow_node.profit_tail_legs.as_ref() {
        None => None,
        Some(parsed_tail) => {
            if flash_token_lower == WETH_MAINNET_LOWER || parsed_tail.len() != 1 {
                return None;
            }
            let t0 = &parsed_tail[0];
            if t0.token_in.to_lowercase() != flash_token_lower
                || t0.token_out.to_lowercase() != WETH_MAINNET_LOWER
            {
                return None;
            }
            Some(t0)
        }
    };

    let executor_lower = executor.to_lowercase();
    let mut analyzed_legs: Vec<Option<AnalyzedLegPlan>> = legs
        .iter()
        .enumerate()
        .map(|(idx, leg)| {
            analyze_leg_for_botvm_v4(
                leg,
                &executor_lower,
                idx == 0,
                flash_amount,
                options.warm_allowances,
            )
        })
        .collect();
    let analyzed_tail = profit_tail_leg.and_then(|tail| {
        analyze_leg_for_botvm_v4(tail, &executor_lower, false, &zero, options.warm_allowances)
    });

    let hop0_target = analyzed_legs
        .first()
        .and_then(|a| a.as_ref())
        .filter(|h0| h0.can_act_as_hop0_flash_swap)
        .and_then(|h0| match h0.steps.first() {
            Some(AnalyzedActionStep::CallbackCall { target, .. }) => Some(target.clone()),
            _ => None,
        });

    let can_use_hop0_flash_swap = if let Some(ref h0_target) = hop0_target {
        flash_amount <= &max_u128
            && (profit_tail_leg.is_some() || raw_min_profit <= max_u96)
            && legs.iter().enumerate().skip(1).all(|(idx, leg)| {
                !leg_mentions_address(leg, analyzed_legs[idx].as_ref(), h0_target)
            })
            && profit_tail_leg
                .is_none_or(|t| !leg_mentions_address(t, analyzed_tail.as_ref(), h0_target))
    } else {
        false
    };

    apply_pool_to_pool_direct_piping(&mut analyzed_legs, &executor_lower, can_use_hop0_flash_swap);

    let mut cycle_uses_dyn_base_slot = false;
    let emit_hop_chunk = |idx: usize, cycle_uses_dyn_base: &mut bool| -> Option<Vec<u8>> {
        let leg = &legs[idx];
        let is_last = idx == legs.len() - 1;
        if let Some(ref analyzed) = analyzed_legs[idx] {
            if let Some(emitted) = emit_analyzed_leg(analyzed, !is_last) {
                if !is_last && matches!(analyzed.return_capture, ReturnCapture::DeltaBal) {
                    *cycle_uses_dyn_base = true;
                }
                return Some(emitted);
            }
        }
        let seed_amt = if idx == 0 {
            flash_amount
        } else {
            &max_u256_val
        };
        if is_last {
            return runtime_program_script(&leg.program, seed_amt);
        }
        *cycle_uses_dyn_base = true;
        let mut v = encode_dyn_snap_bal_v4(&leg.token_out)?;
        v.extend_from_slice(&runtime_program_script(&leg.program, seed_amt)?);
        v.extend_from_slice(&encode_dyn_delta_bal_v4(&leg.token_out)?);
        Some(v)
    };

    let wrap_with_optional_weth_tail =
        |cycle_core: &[u8], uses_dyn_base: bool| -> Option<Vec<u8>> {
            let tail = profit_tail_leg?;
            if !uses_dyn_base {
                let tail_chunk = analyzed_tail
                    .as_ref()
                    .and_then(|t| emit_analyzed_leg(t, false))
                    .or_else(|| runtime_program_script(&tail.program, &max_u256_val))?;
                let mut converted = encode_dyn_snap_bal_v4(&flow_node.token_in)?;
                converted.extend_from_slice(cycle_core);
                converted.extend_from_slice(&encode_dyn_delta_bal_v4(&flow_node.token_in)?);
                converted.extend_from_slice(&tail_chunk);
                return encode_profit_delta_guard_v4(WETH_MAINNET_LOWER, &one, &converted);
            }
            let exec_bytes = address_to_bytes(&executor_lower)?;
            let bal_cd = build_balance_of_calldata(exec_bytes);
            let sub_cd = encode_exec_subscript_calldata(cycle_core)?;
            let mut prog = vec![1u8];
            push_rap_static_call(&mut prog, &flow_node.token_in, &bal_cd)?;
            prog.extend_from_slice(&[6, 1, 0, 0, 0]);
            push_rap_direct_call(&mut prog, &executor_lower, &sub_cd)?;
            push_rap_static_call(&mut prog, &flow_node.token_in, &bal_cd)?;
            prog.extend_from_slice(&[6, 2, 0, 0, 0]);
            prog.extend_from_slice(&[2, 1, 3, 2, 1]);
            prog.push(0);
            prog.push(4);
            prog.extend_from_slice(&uint256_to_bytes(&one)?);
            prog.extend_from_slice(&[2, 1, 4, 3, 4]);
            prog.extend_from_slice(&[8, 3, 5, 0]);
            push_u24(&mut prog, tail.program.len());
            prog.extend_from_slice(&tail.program);
            let wrapped = runtime_program_script(&prog, &one)?;
            encode_profit_delta_guard_v4(WETH_MAINNET_LOWER, &one, &wrapped)
        };

    if can_use_hop0_flash_swap {
        if let Some(ref hop0) = analyzed_legs[0] {
            if let Some(AnalyzedActionStep::CallbackCall {
                target,
                incoming_offset,
                outgoing_offset,
                outer_patched_calldata,
                cb_summary,
                ..
            }) = hop0.steps.first()
            {
                if let Some(ref credit_cap) = cb_summary.credit_cb_capture {
                    let mut hop0_cb_script = match credit_cap.mode {
                        CbCaptureMode::NegInt => encode_dyn_cb_neg_int_v4(credit_cap.cd_off)?,
                        CbCaptureMode::Uint => encode_dyn_cb_uint_v4(credit_cap.cd_off)?,
                    };
                    for i in 1..legs.len() {
                        hop0_cb_script
                            .extend_from_slice(&emit_hop_chunk(i, &mut cycle_uses_dyn_base_slot)?);
                    }
                    if let Some(debt_cd_off) = (hop0.input_mode == Some(LegInputMode::Maximum))
                        .then_some(cb_summary.debt_cd_off)
                        .flatten()
                    {
                        hop0_cb_script.extend_from_slice(&encode_dyn_const_v4(flash_amount)?);
                        hop0_cb_script.extend_from_slice(&encode_compact_cb_debt_pay_v4(
                            &cb_summary.pay_token,
                            &cb_summary.pay_recipient,
                            target,
                            debt_cd_off,
                            true,
                        )?);
                    } else {
                        let repay_cd =
                            build_erc20_transfer_calldata(&cb_summary.pay_recipient, flash_amount)?;
                        hop0_cb_script
                            .extend_from_slice(&encode_call(&cb_summary.pay_token, &repay_cd)?);
                    }

                    if let Some(spliced_hop0) = splice_trailing_abi_bytes(
                        outer_patched_calldata,
                        *outgoing_offset,
                        &hop0_cb_script,
                    ) {
                        if spliced_hop0.len() <= 0xffff {
                            let hop0_call = encode_call_cb(*incoming_offset, target, &spliced_hop0)?;
                            if profit_tail_leg.is_some() {
                                return wrap_with_optional_weth_tail(
                                    &hop0_call,
                                    cycle_uses_dyn_base_slot,
                                );
                            }
                            return encode_profit_delta_guard_v4(
                                &flow_node.token_in,
                                &raw_min_profit,
                                &hop0_call,
                            );
                        }
                    }
                    cycle_uses_dyn_base_slot = false;
                }
            }
        }
    }

    let mut all_hop_bytes = Vec::<u8>::new();
    for i in 0..legs.len() {
        all_hop_bytes.extend_from_slice(&emit_hop_chunk(i, &mut cycle_uses_dyn_base_slot)?);
    }

    if is_direct_flow {
        if profit_tail_leg.is_some() {
            return wrap_with_optional_weth_tail(&all_hop_bytes, cycle_uses_dyn_base_slot);
        }
        if raw_min_profit <= max_u96 {
            return encode_profit_delta_guard_v4(
                &flow_node.token_in,
                &raw_min_profit,
                &all_hop_bytes,
            );
        }
        return None;
    }

    let dummy_outer_root = V4PlanNode {
        adapter_id: root.adapter_id.clone(),
        target: root.target.clone(),
        token_in: root.token_in.clone(),
        token_out: root.token_out.clone(),
        amount: root.amount.clone(),
        legs: root.legs.clone(),
        legs_present_invalid: root.legs_present_invalid,
        has_settlement_program: root.has_settlement_program,
        quote_tolerance_raw_units: root.quote_tolerance_raw_units.clone(),
        quote_tolerance_invalid: root.quote_tolerance_invalid,
        minimum_return: root.minimum_return.clone(),
        profit_tail_legs: root.profit_tail_legs.clone(),
        profit_tail_present_invalid: root.profit_tail_present_invalid,
        spender: root.spender.clone(),
        minimum_allowance: root.minimum_allowance.clone(),
        param_amount: root.param_amount.clone(),
        to: root.to.clone(),
        children: root
            .children
            .iter()
            .enumerate()
            .map(|(idx, c)| {
                if Some(idx) == flow_child_idx {
                    V4PlanNode {
                        adapter_id: "skip".to_string(),
                        target: c.target.clone(),
                        token_in: c.token_in.clone(),
                        token_out: c.token_out.clone(),
                        amount: zero.clone(),
                        legs: None,
                        legs_present_invalid: false,
                        has_settlement_program: false,
                        quote_tolerance_raw_units: None,
                        quote_tolerance_invalid: false,
                        minimum_return: None,
                        profit_tail_legs: None,
                        profit_tail_present_invalid: false,
                        spender: None,
                        minimum_allowance: None,
                        param_amount: None,
                        to: None,
                        children: Vec::new(),
                    }
                } else {
                    c.clone()
                }
            })
            .collect(),
    };

    let legacy_outer_script = compile_legacy_node(&dummy_outer_root, executor).ok()?;
    let outer = parse_outer_funding_wrapper(
        root,
        flow_child_idx,
        &legacy_outer_script,
        options.warm_allowances,
    )?;
    if outer.incoming_offset > 0xffff {
        return None;
    }

    if profit_tail_leg.is_some() {
        let mut inner_cb_body = all_hop_bytes;
        for chunk in &outer.repayment_chunks {
            inner_cb_body.extend_from_slice(chunk);
        }
        let spliced_outer =
            splice_trailing_abi_bytes(&outer.call_data, outer.outgoing_offset, &inner_cb_body)?;
        if spliced_outer.len() > 0xffff {
            return None;
        }
        let outer_call_cb = encode_call_cb(outer.incoming_offset, &outer.provider, &spliced_outer)?;
        return wrap_with_optional_weth_tail(&outer_call_cb, cycle_uses_dyn_base_slot);
    }

    let use_top_delta_guard = raw_min_profit <= max_u96;
    let mut inner_cb_body = all_hop_bytes;
    if !use_top_delta_guard {
        let threshold = flash_amount + &raw_min_profit;
        inner_cb_body
            .extend_from_slice(&encode_assert_balance_gte(&flow_node.token_in, &threshold)?);
    }
    for chunk in &outer.repayment_chunks {
        inner_cb_body.extend_from_slice(chunk);
    }
    let spliced_outer =
        splice_trailing_abi_bytes(&outer.call_data, outer.outgoing_offset, &inner_cb_body)?;
    if spliced_outer.len() > 0xffff {
        return None;
    }
    let outer_call_cb = encode_call_cb(outer.incoming_offset, &outer.provider, &spliced_outer)?;
    if use_top_delta_guard {
        encode_profit_delta_guard_v4(&flow_node.token_in, &raw_min_profit, &outer_call_cb)
    } else {
        Some(outer_call_cb)
    }
}

pub fn apply_botvm_v4_parametric_patches(
    template_calldata: &[u8],
    patch_offsets_16: &[usize],
    amount_in: &BigInt,
) -> Result<Vec<u8>, String> {
    let zero = BigInt::from(0u8);
    if amount_in <= &zero || amount_in > &max_u128_bi() {
        return Err(format!(
            "Error: parametric amountIn out of uint128 range: {amount_in}"
        ));
    }
    let amt16 = uint128_to_bytes(amount_in)
        .ok_or_else(|| format!("Error: parametric amountIn out of uint128 range: {amount_in}"))?;
    let mut out = template_calldata.to_vec();
    for &off in patch_offsets_16 {
        let Some(end) = off.checked_add(16) else {
            return Err("Error: patch offset overflow".to_string());
        };
        if end > out.len() {
            return Err("Error: patch offset out of bounds".to_string());
        }
        out[off..end].copy_from_slice(&amt16);
    }
    Ok(out)
}

pub fn extract_botvm_v4_parametric_template<F>(
    max_amount_in: Option<&BigInt>,
    mut compile_amount_to_calldata: F,
    verified_trials: &[ParametricTrial],
) -> Option<BotVmV4ParametricTemplate>
where
    F: FnMut(&BigInt) -> Option<Vec<u8>>,
{
    if verified_trials.len() < 2 {
        return None;
    }
    let zero = BigInt::from(0u8);
    let one = BigInt::from(1u8);
    let two = BigInt::from(2u8);
    let three = BigInt::from(3u8);
    let max_u128 = max_u128_bi();

    let max_cap = match max_amount_in {
        Some(m) if m > &zero => {
            if m > &max_u128 {
                max_u128.clone()
            } else {
                m.clone()
            }
        }
        _ => max_u128.clone(),
    };
    if max_cap < three {
        return None;
    }

    let mut sorted_trials: Vec<&ParametricTrial> = verified_trials.iter().collect();
    sorted_trials.sort_by(|a, b| a.amount_in.cmp(&b.amount_in));

    let mut probe_a: Option<BigInt> = None;
    let mut cd_a: Option<Vec<u8>> = None;
    for t in &sorted_trials {
        if t.amount_in >= two {
            let neighbor = &t.amount_in ^ &one;
            if neighbor <= max_cap {
                probe_a = Some(t.amount_in.clone());
                cd_a = Some(t.calldata.clone());
                break;
            }
        }
    }
    let (probe_a, cd_a) = match (probe_a, cd_a) {
        (Some(pa), Some(ca)) => (pa, ca),
        _ => {
            let ca = compile_amount_to_calldata(&two)?;
            (two, ca)
        }
    };
    let probe_b = &probe_a ^ &one;
    if probe_b <= zero || probe_b > max_cap {
        return None;
    }
    let cd_b = compile_amount_to_calldata(&probe_b)?;

    if cd_a.len() < 20 || cd_a.len() != cd_b.len() || 68 + cd_a.len() > 0xfd00 {
        return None;
    }

    let bytes_a16 = uint128_to_bytes(&probe_a)?;
    let bytes_b16 = uint128_to_bytes(&probe_b)?;
    let mut patch_offsets_16 = Vec::<usize>::new();

    for i in 0..cd_a.len() {
        if cd_a[i] == cd_b[i] {
            continue;
        }
        if i < 15 {
            return None;
        }
        let off16 = i - 15;
        if off16 + 16 > cd_a.len() || off16 > 0xffff {
            return None;
        }
        if let Some(&last) = patch_offsets_16.last() {
            if off16 < last + 16 {
                return None;
            }
        }
        if cd_a[off16..off16 + 16] != bytes_a16 || cd_b[off16..off16 + 16] != bytes_b16 {
            return None;
        }
        patch_offsets_16.push(off16);
    }

    if patch_offsets_16.is_empty() || patch_offsets_16.len() > 16 {
        return None;
    }

    let mut template_calldata = cd_a;
    for &off in &patch_offsets_16 {
        template_calldata[off..off + 16].fill(0);
    }

    for trial in verified_trials {
        if trial.amount_in <= zero || trial.amount_in > max_u128 {
            return None;
        }
        if trial.calldata.len() != template_calldata.len() {
            return None;
        }
        let patched = apply_botvm_v4_parametric_patches(
            &template_calldata,
            &patch_offsets_16,
            &trial.amount_in,
        )
        .ok()?;
        if patched != trial.calldata {
            return None;
        }
    }

    Some(BotVmV4ParametricTemplate {
        template_calldata,
        patch_offsets_16,
    })
}
