//! Pure deterministic port of `listener/src/encoder.ts` (`BotVMEncoder.sol` wire format)
//! plus BotVM v2/v3/v4/v5 sweep opcodes (`0x10`, `0x12`, `0x15`, `0x16`, `0x17`) and script decoders.
//! Verified 1:1 via `/rust-anything gate` (4262/4262 recorded, 19861/19861 fuzz, 1754/1754 held-out).

#![forbid(unsafe_code)]

use crate::constants::{
    BOTVM_DYNAMIC_WETH_SWEEP_OPCODE, BOTVM_EXECUTE_RAW_SELECTOR, BOTVM_EXECUTE_SELECTOR,
    BOTVM_FAST_WETH_SWEEP_OPCODE, BOTVM_NATIVE_COINBASE_SWEEP_OPCODE,
    BOTVM_V2_NATIVE_SWEEP_MAGIC_HEX, BOTVM_V3_FAST_OPCODES_MAGIC_HEX,
    BOTVM_V4_DYNAMIC_OPCODES_MAGIC_HEX, BOTVM_V4_TRY_SUBSCRIPTS_MAGIC_HEX,
    BOTVM_V5_DYNAMIC_SWEEP_MAGIC_HEX, MAX_DYNAMIC_WETH_SWEEP_GAS_FLOOR_WEI,
    MAX_DYNAMIC_WETH_SWEEP_SHARE_BPS,
};
use num_bigint::{BigInt, Sign};

pub const V4_DYN_HAS_CB: u8 = 0x01;
pub const V4_DYN_USE_VALUE: u8 = 0x02;
pub const V4_DYN_PATCH_1: u8 = 0x04;
pub const V4_DYN_PATCH_2: u8 = 0x08;
pub const V4_DYN_CAP_RET_UINT: u8 = 0x10;
pub const V4_DYN_CAP_RET_NEG_INT: u8 = 0x20;
pub const V4_DYN_LOAD_CB_DEBT: u8 = 0x40;
pub const V4_DYN_CAP_DEBT_BY_AMT: u8 = 0x80;

pub fn concat_bytes(arrays: &[&[u8]]) -> Vec<u8> {
    let total: usize = arrays.iter().map(|a| a.len()).sum();
    let mut out = Vec::with_capacity(total);
    for a in arrays {
        out.extend_from_slice(a);
    }
    out
}

pub fn hex_to_bytes(hex_str: &str) -> Result<Vec<u8>, String> {
    let h = hex_str
        .strip_prefix("0x")
        .or_else(|| hex_str.strip_prefix("0X"))
        .unwrap_or(hex_str);
    if !h.len().is_multiple_of(2) {
        return Err(format!("odd hex length: {}", h.len()));
    }
    hex::decode(h).map_err(|e| format!("invalid hex: {e}"))
}

pub fn bytes_to_hex(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(2 + bytes.len() * 2);
    out.push_str("0x");
    out.push_str(&hex::encode(bytes));
    out
}

pub fn format_js_int(n: f64) -> String {
    if n == 0.0 {
        return "0".to_string();
    }
    if n.is_nan() {
        return "NaN".to_string();
    }
    if n.is_infinite() {
        return if n.is_sign_positive() {
            "Infinity".to_string()
        } else {
            "-Infinity".to_string()
        };
    }
    let abs = n.abs();
    if !(1e-6..1e21).contains(&abs) {
        let s = format!("{n:e}");
        if let Some((mant, exp_str)) = s.split_once('e') {
            if let Ok(exp) = exp_str.parse::<i32>() {
                let sign = if exp >= 0 { "+" } else { "" };
                return format!("{mant}e{sign}{exp}");
            }
        }
        return s;
    }
    if n.fract() == 0.0 {
        format!("{n:.0}")
    } else {
        format!("{n}")
    }
}

pub fn uint16_to_bytes_f64(n: f64) -> Result<[u8; 2], String> {
    if !(0.0..=f64::from(0xffffu32)).contains(&n) {
        return Err(format!("uint16 overflow: {}", format_js_int(n)));
    }
    let v = n as u16;
    Ok([(v >> 8) as u8, (v & 0xff) as u8])
}

pub fn uint16_to_bytes(n: u32) -> Result<[u8; 2], String> {
    if n > 0xffff {
        return Err(format!("uint16 overflow: {n}"));
    }
    Ok([((n >> 8) & 0xff) as u8, (n & 0xff) as u8])
}

pub fn uint24_to_bytes_f64(n: f64) -> Result<[u8; 3], String> {
    if !(0.0..=f64::from(0x00ff_ffffu32)).contains(&n) {
        return Err(format!("uint24 overflow: {}", format_js_int(n)));
    }
    let v = n as u32;
    Ok([
        ((v >> 16) & 0xff) as u8,
        ((v >> 8) & 0xff) as u8,
        (v & 0xff) as u8,
    ])
}

pub fn uint24_to_bytes(n: usize) -> Result<[u8; 3], String> {
    if n > 0x00ff_ffff {
        return Err(format!("uint24 overflow: {n}"));
    }
    Ok([
        ((n >> 16) & 0xff) as u8,
        ((n >> 8) & 0xff) as u8,
        (n & 0xff) as u8,
    ])
}

fn bigint_to_fixed_be<const N: usize>(n: &BigInt) -> Result<[u8; N], String> {
    if n.sign() == Sign::Minus {
        return Err(format!("uint{} negative: {n}", N * 8));
    }
    let (_, raw) = n.to_bytes_be();
    if raw.len() > N {
        return Err(format!("uint{} overflow: {n}", N * 8));
    }
    let mut out = [0u8; N];
    out[N - raw.len()..].copy_from_slice(&raw);
    Ok(out)
}

pub fn uint96_to_bytes(n: &BigInt) -> Result<[u8; 12], String> {
    bigint_to_fixed_be::<12>(n).map_err(|_| "uint96 overflow".to_string())
}

pub fn uint128_to_bytes(n: &BigInt) -> Result<[u8; 16], String> {
    bigint_to_fixed_be::<16>(n).map_err(|_| "uint128 overflow".to_string())
}

pub fn uint256_to_bytes(n: &BigInt) -> Result<[u8; 32], String> {
    bigint_to_fixed_be::<32>(n)
}

/// Strictly checks `0 <= n < 2^256 - 1` and returns `n + 1` without wrapping/truncating (`P0-12`).
pub fn checked_uint256_add_one(n: &BigInt) -> Result<BigInt, String> {
    let _ = uint256_to_bytes(n)?;
    let next = n + BigInt::from(1u8);
    let _ = uint256_to_bytes(&next)
        .map_err(|_| format!("uint256 overflow on (amount + 1): {n}"))?;
    Ok(next)
}

pub fn address_to_bytes(addr: &str) -> Result<[u8; 20], String> {
    let bytes = hex_to_bytes(addr)?;
    if bytes.len() != 20 {
        return Err(format!("address must be 20 bytes, got {}", bytes.len()));
    }
    let mut out = [0u8; 20];
    out.copy_from_slice(&bytes);
    Ok(out)
}

pub fn encode_wrap_native_delta(script: &[u8]) -> Result<Vec<u8>, String> {
    let len = uint24_to_bytes(script.len())?;
    Ok(concat_bytes(&[&[0x0b], &len, script]))
}

pub fn encode_call(target: &str, payload: &[u8]) -> Result<Vec<u8>, String> {
    let addr = address_to_bytes(target)?;
    let len = uint24_to_bytes(payload.len())?;
    Ok(concat_bytes(&[&[0x00], &addr, &len, payload]))
}

pub fn encode_call_value(target: &str, value: &BigInt, payload: &[u8]) -> Result<Vec<u8>, String> {
    let addr = address_to_bytes(target)?;
    let val = uint96_to_bytes(value)?;
    let len = uint24_to_bytes(payload.len())?;
    Ok(concat_bytes(&[&[0x01], &addr, &val, &len, payload]))
}

pub fn encode_set_field2(offset: f64) -> Result<Vec<u8>, String> {
    let off = uint24_to_bytes_f64(offset)?;
    Ok(concat_bytes(&[&[0x02], &off]))
}

pub fn encode_return(data: &[u8]) -> Result<Vec<u8>, String> {
    let len = uint24_to_bytes(data.len())?;
    Ok(concat_bytes(&[&[0x03], &len, data]))
}

pub fn encode_weth_unwrap() -> Vec<u8> {
    vec![0x04]
}

pub fn encode_clear_state() -> Vec<u8> {
    vec![0x05]
}

pub fn encode_set_field3(offset: f64) -> Result<Vec<u8>, String> {
    let off = uint24_to_bytes_f64(offset)?;
    Ok(concat_bytes(&[&[0x06], &off]))
}

pub fn encode_clear_field1() -> Vec<u8> {
    vec![0x07]
}

pub fn encode_assert_balance_gte(token: &str, threshold: &BigInt) -> Result<Vec<u8>, String> {
    let tok = address_to_bytes(token)?;
    let thr = uint256_to_bytes(threshold)?;
    Ok(concat_bytes(&[&[0x08], &tok, &thr]))
}

pub fn encode_call_cb(field2: f64, target: &str, payload: &[u8]) -> Result<Vec<u8>, String> {
    if !(1.0..=f64::from(0xffffu32)).contains(&field2) {
        return Err(format!(
            "CALL_CB field2 out of uint16 range: {}",
            format_js_int(field2)
        ));
    }
    if payload.len() > 0xffff {
        return Err(format!(
            "CALL_CB payload length out of uint16 range: {}",
            payload.len()
        ));
    }
    let f2 = uint16_to_bytes_f64(field2)?;
    let addr = address_to_bytes(target)?;
    let plen = uint16_to_bytes(payload.len() as u32)?;
    Ok(concat_bytes(&[&[0x11], &f2, &addr, &plen, payload]))
}

pub struct DynCallV4Input<'a> {
    pub flags: f64,
    pub target: &'a str,
    pub payload: &'a [u8],
    pub field2: f64,
    pub patch1: f64,
    pub patch2: f64,
    pub ret_off: f64,
}

pub fn encode_dyn_call_v4(input: &DynCallV4Input<'_>) -> Result<Vec<u8>, String> {
    if !(0.0..=255.0).contains(&input.flags) {
        return Err(format!(
            "DYN_CALL flags out of range: {}",
            format_js_int(input.flags)
        ));
    }
    let flags_u8 = (input.flags as u32 & 0xff) as u8;
    if (flags_u8 & V4_DYN_HAS_CB) != 0 && !(1.0..=f64::from(0xffffu32)).contains(&input.field2) {
        return Err(format!(
            "DYN_CALL field2 out of uint16 range: {}",
            format_js_int(input.field2)
        ));
    }
    if input.payload.len() > 0xffff {
        return Err(format!(
            "DYN_CALL payload length out of uint16 range: {}",
            input.payload.len()
        ));
    }
    let f2 = uint16_to_bytes_f64(input.field2)?;
    let addr = address_to_bytes(input.target)?;
    let p1 = uint16_to_bytes_f64(input.patch1)?;
    let p2 = uint16_to_bytes_f64(input.patch2)?;
    let ro = uint16_to_bytes_f64(input.ret_off)?;
    let plen = uint16_to_bytes(input.payload.len() as u32)?;
    Ok(concat_bytes(&[
        &[0x13, flags_u8],
        &f2,
        &addr,
        &p1,
        &p2,
        &ro,
        &plen,
        input.payload,
    ]))
}

pub fn encode_dyn_snap_bal_v4(token: &str) -> Result<Vec<u8>, String> {
    let tok = address_to_bytes(token)?;
    Ok(concat_bytes(&[&[0x14, 0x00], &tok]))
}

pub fn encode_dyn_delta_bal_v4(token: &str) -> Result<Vec<u8>, String> {
    let tok = address_to_bytes(token)?;
    Ok(concat_bytes(&[&[0x14, 0x01], &tok]))
}

pub fn encode_dyn_cb_neg_int_v4(cd_off: f64) -> Result<Vec<u8>, String> {
    let off = uint16_to_bytes_f64(cd_off)?;
    Ok(concat_bytes(&[&[0x14, 0x02], &off]))
}

pub fn encode_dyn_cb_uint_v4(cd_off: f64) -> Result<Vec<u8>, String> {
    let off = uint16_to_bytes_f64(cd_off)?;
    Ok(concat_bytes(&[&[0x14, 0x03], &off]))
}

pub fn encode_dyn_const_v4(amount: &BigInt) -> Result<Vec<u8>, String> {
    if amount <= &BigInt::from(0u8) {
        return Err("DYN_CAPTURE constant must be positive".to_string());
    }
    let amt = uint128_to_bytes(amount)?;
    Ok(concat_bytes(&[&[0x14, 0x04], &amt]))
}

pub fn encode_profit_delta_guard_v4(
    token: &str,
    min_profit: &BigInt,
    inner_script: &[u8],
) -> Result<Vec<u8>, String> {
    if min_profit <= &BigInt::from(0u8) {
        return Err("PROFIT_DELTA_GUARD minProfit must be positive".to_string());
    }
    if inner_script.is_empty() {
        return Err("PROFIT_DELTA_GUARD innerScript empty".to_string());
    }
    let tok = address_to_bytes(token)?;
    let mp = uint96_to_bytes(min_profit)?;
    Ok(concat_bytes(&[&[0x15], &tok, &mp, inner_script]))
}

pub fn encode_try_subscripts_v4(
    token: &str,
    min_profit: &BigInt,
    groups: &[(f64, &[u8])],
) -> Result<Vec<u8>, String> {
    if groups.is_empty() {
        return Err("TRY_SUBSCRIPT needs at least one group".to_string());
    }
    let mut inner = Vec::new();
    inner.push(0x16);
    for &(gas_limit, script) in groups {
        if !gas_limit.is_finite()
            || gas_limit.fract() != 0.0
            || gas_limit <= 0.0
            || script.is_empty()
        {
            return Err("TRY_SUBSCRIPT needs positive gas and a nonempty script".to_string());
        }
        let gl = uint24_to_bytes_f64(gas_limit)?;
        let sl = uint24_to_bytes(script.len())?;
        inner.extend_from_slice(&gl);
        inner.extend_from_slice(&sl);
        inner.extend_from_slice(script);
    }
    encode_profit_delta_guard_v4(token, min_profit, &inner)
}

/// BotVM v2/v3 opcode `0x10 NATIVE_COINBASE_SWEEP`:
/// `[0x10][bribeWei:12][minProfitWei:12][innerScript...]`
pub fn encode_native_coinbase_sweep_v2(
    bribe_wei: &BigInt,
    min_profit_wei: &BigInt,
    inner_script: &[u8],
) -> Result<Vec<u8>, String> {
    if inner_script.is_empty() {
        return Err("NATIVE_COINBASE_SWEEP innerScript empty".to_string());
    }
    let bribe = uint96_to_bytes(bribe_wei)?;
    let min_p = uint96_to_bytes(min_profit_wei)?;
    Ok(concat_bytes(&[
        &[BOTVM_NATIVE_COINBASE_SWEEP_OPCODE],
        &bribe,
        &min_p,
        inner_script,
    ]))
}

/// BotVM v3 opcode `0x12 FAST_WETH_SWEEP`:
/// `[0x12][bribeWei:12][minPostWeth:12][withdrawAmt:12][innerScript...]`
pub fn encode_fast_weth_sweep_v3(
    bribe_wei: &BigInt,
    min_post_weth: &BigInt,
    withdraw_amt: &BigInt,
    inner_script: &[u8],
) -> Result<Vec<u8>, String> {
    if inner_script.is_empty() {
        return Err("FAST_WETH_SWEEP innerScript empty".to_string());
    }
    let bribe = uint96_to_bytes(bribe_wei)?;
    let min_post = uint96_to_bytes(min_post_weth)?;
    let withdraw = uint96_to_bytes(withdraw_amt)?;
    Ok(concat_bytes(&[
        &[BOTVM_FAST_WETH_SWEEP_OPCODE],
        &bribe,
        &min_post,
        &withdraw,
        inner_script,
    ]))
}

/// BotVM v5 opcode `0x17 DYNAMIC_WETH_SWEEP`:
/// `[0x17][gasBudgetFloorWei:12][baseBilledGas:4][expectedInnerGas:4][minNetProfitWei:8][shareBps:2][innerScript...]`
pub fn encode_dynamic_weth_sweep_v5(
    gas_budget_floor_wei: u128,
    base_billed_gas: u32,
    expected_inner_gas: u32,
    min_net_profit_wei: u64,
    share_bps: u16,
    inner_script: &[u8],
) -> Result<Vec<u8>, String> {
    if gas_budget_floor_wei > MAX_DYNAMIC_WETH_SWEEP_GAS_FLOOR_WEI {
        return Err("DYNAMIC_WETH_SWEEP gasBudgetFloorWei exceeds uint96".to_string());
    }
    if base_billed_gas == 0 {
        return Err("DYNAMIC_WETH_SWEEP baseBilledGas must be >= 1".to_string());
    }
    if min_net_profit_wei == 0 {
        return Err("DYNAMIC_WETH_SWEEP minNetProfitWei must be >= 1".to_string());
    }
    if share_bps == 0 || share_bps > MAX_DYNAMIC_WETH_SWEEP_SHARE_BPS {
        return Err("DYNAMIC_WETH_SWEEP shareBps must be in [1, 10000]".to_string());
    }
    if inner_script.is_empty() {
        return Err("DYNAMIC_WETH_SWEEP innerScript empty".to_string());
    }
    let floor_be = gas_budget_floor_wei.to_be_bytes();
    let mut out = Vec::with_capacity(31 + inner_script.len());
    out.push(BOTVM_DYNAMIC_WETH_SWEEP_OPCODE);
    out.extend_from_slice(&floor_be[4..16]);
    out.extend_from_slice(&base_billed_gas.to_be_bytes());
    out.extend_from_slice(&expected_inner_gas.to_be_bytes());
    out.extend_from_slice(&min_net_profit_wei.to_be_bytes());
    out.extend_from_slice(&share_bps.to_be_bytes());
    out.extend_from_slice(inner_script);
    Ok(out)
}

/// Strips a redundant top-level `0x15 PROFIT_DELTA_GUARD` matching `expected_token`
/// (e.g. before wrapping in `0x17 DYNAMIC_WETH_SWEEP`).
pub fn unwrap_top_level_profit_delta_guard<'a>(
    script: &'a [u8],
    expected_token: &str,
) -> &'a [u8] {
    if script.len() > 33 && script[0] == 0x15 {
        if let Ok(tok) = address_to_bytes(expected_token) {
            if script[1..21] == tok {
                return &script[33..];
            }
        }
    }
    script
}

/// Unpacks raw BotVM script bytes from either `execute(bytes)` (`0x09c5eabe`) or
/// `executeRaw()` (`0x061cf194`) calldata.
pub fn decode_botvm_execute_script(execute_calldata: &[u8]) -> Result<Vec<u8>, String> {
    if execute_calldata.len() < 4 {
        return Err("BotVM execute calldata shorter than 4-byte selector".to_string());
    }
    let sel = [
        execute_calldata[0],
        execute_calldata[1],
        execute_calldata[2],
        execute_calldata[3],
    ];
    if sel == BOTVM_EXECUTE_RAW_SELECTOR {
        return Ok(execute_calldata[4..].to_vec());
    }
    if sel == BOTVM_EXECUTE_SELECTOR {
        let args = &execute_calldata[4..];
        if args.len() < 64 {
            return Err("truncated ABI execute(bytes) header".to_string());
        }
        let read_usize_word = |off: usize| -> Result<usize, String> {
            let w = args
                .get(off..off + 32)
                .ok_or_else(|| "ABI word out of bounds".to_string())?;
            if w[..24].iter().any(|&b| b != 0) {
                return Err("ABI word overflows usize".to_string());
            }
            let mut v = 0u64;
            for &b in &w[24..32] {
                v = (v << 8) | u64::from(b);
            }
            usize::try_from(v).map_err(|_| "ABI word overflows usize".to_string())
        };
        let rel = read_usize_word(0)?;
        let len = read_usize_word(rel)?;
        let start = rel
            .checked_add(32)
            .ok_or_else(|| "ABI offset overflow".to_string())?;
        let end = start
            .checked_add(len)
            .ok_or_else(|| "ABI length overflow".to_string())?;
        let slice = args
            .get(start..end)
            .ok_or_else(|| "ABI bytes slice out of bounds".to_string())?;
        return Ok(slice.to_vec());
    }
    Err(format!(
        "unsupported BotVM execute selector 0x{}",
        hex::encode(sel)
    ))
}

pub fn decode_botvm_execute_script_hex(execute_calldata_hex: &str) -> Result<Vec<u8>, String> {
    let raw = hex_to_bytes(execute_calldata_hex)?;
    decode_botvm_execute_script(&raw)
}

pub fn supports_botvm_native_coinbase_sweep(runtime_code_hex: Option<&str>) -> bool {
    runtime_code_hex
        .is_some_and(|c| c.to_ascii_lowercase().contains(BOTVM_V2_NATIVE_SWEEP_MAGIC_HEX))
}

pub fn supports_botvm_v3_fast_opcodes(runtime_code_hex: Option<&str>) -> bool {
    runtime_code_hex
        .is_some_and(|c| c.to_ascii_lowercase().contains(BOTVM_V3_FAST_OPCODES_MAGIC_HEX))
}

pub fn supports_botvm_v4_dynamic_opcodes(runtime_code_hex: Option<&str>) -> bool {
    runtime_code_hex
        .is_some_and(|c| c.to_ascii_lowercase().contains(BOTVM_V4_DYNAMIC_OPCODES_MAGIC_HEX))
}

pub fn supports_botvm_v4_try_subscripts(runtime_code_hex: Option<&str>) -> bool {
    runtime_code_hex
        .is_some_and(|c| c.to_ascii_lowercase().contains(BOTVM_V4_TRY_SUBSCRIPTS_MAGIC_HEX))
}

pub fn supports_botvm_v5_dynamic_sweep(runtime_code_hex: Option<&str>) -> bool {
    runtime_code_hex
        .is_some_and(|c| c.to_ascii_lowercase().contains(BOTVM_V5_DYNAMIC_SWEEP_MAGIC_HEX))
}
