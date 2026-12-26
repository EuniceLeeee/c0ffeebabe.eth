//! Zero-JSON strongly-typed Declarative Execution Compiler, ABI Call Codec,
//! BotVM RuntimeAmountProgram emitter, Callback Frame / Deferred Execution /
//! Native Asset Boundary / Runtime Math engine.
//!
//! 1:1 port of:
//! - `declarative-call-codec.ts`
//! - `declarative-execution.ts`
//! - `declarative-callback-frames.ts`
//! - `declarative-callback.ts`
//! - `declarative-runtime-math.ts`
//! - `declarative-immutable-topology.ts`
//! - `execution-asset-boundary.ts`
//! - `runtime-execution.ts`
//! - `runtime-amount-program.ts` (program/script/payment encoders)

#![forbid(unsafe_code)]

use crate::declarative_values::{
    CompiledDeclarativeValues, DeclVal, checksum_address, decl_to_dyn_sol,
    encode_packed_byte_slices,
};
use alloy_dyn_abi::{DynSolType, DynSolValue, JsonAbiExt};
use alloy_json_abi::{Error as AbiError, Function as AbiFunction, Param};
use alloy_primitives::keccak256;
use indexmap::{IndexMap, IndexSet};
use num_bigint::{BigInt, Sign};
use std::collections::HashSet;

pub const WETH_MAINNET: &str = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2";
pub const USDT_MAINNET: &str = "0xdAC17F958D2ee523a2206206994597C13D831ec7";
pub const ZERO_ADDRESS: &str = "0x0000000000000000000000000000000000000000";
const CURVE_METAREGISTRY_ADDRESS: &str = "0xf98b45fa17de75fb1ad0e7afd971b0ca00e379fc";
const MAX_PAYLOAD_BYTES: usize = 65_535;
const FORBIDDEN_KEYS: [&str; 3] = ["__proto__", "constructor", "prototype"];

fn max_u256() -> BigInt {
    (BigInt::from(1u8) << 256usize) - BigInt::from(1u8)
}

fn bit255() -> BigInt {
    BigInt::from(1u8) << 255usize
}

fn is_ident(s: &str) -> bool {
    let bytes = s.as_bytes();
    if bytes.is_empty() || !bytes[0].is_ascii_alphabetic() {
        return false;
    }
    bytes[1..].iter().all(|b| b.is_ascii_alphanumeric())
}

fn is_forbidden(s: &str) -> bool {
    FORBIDDEN_KEYS.contains(&s)
}

pub fn is_zero_address_string(value: &DeclVal) -> bool {
    value.as_str() == Some(ZERO_ADDRESS)
}

pub fn fast_lower_address(raw: &str) -> Result<String, String> {
    let b = raw.as_bytes();
    if b.len() == 42 && b[0] == b'0' && b[1] == b'x' {
        let all_lower = b[2..]
            .iter()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(c));
        if all_lower {
            return Ok(raw.to_string());
        }
        let all_upper = b[2..]
            .iter()
            .all(|c| c.is_ascii_digit() || (b'A'..=b'F').contains(c));
        if all_upper {
            return Ok(raw.to_ascii_lowercase());
        }
    }
    Ok(checksum_address(raw)?.to_ascii_lowercase())
}

pub fn fast_same_address(a: &str, b: &str) -> Result<bool, String> {
    Ok(fast_lower_address(a)? == fast_lower_address(b)?)
}

pub fn fast_balance_of_calldata(account: &str) -> Result<String, String> {
    let lower = fast_lower_address(account)?;
    Ok(format!("0x70a08231000000000000000000000000{}", &lower[2..]))
}

pub const FAST_TOTAL_SUPPLY_CALLDATA: &str = "0x18160ddd";

fn fast_transfer_calldata(recipient: &str, amount: &BigInt) -> Result<String, String> {
    let lower = fast_lower_address(recipient)?;
    let amt_hex = encode_u256_word_hex(amount)?;
    Ok(format!(
        "0xa9059cbb000000000000000000000000{}{}",
        &lower[2..],
        amt_hex
    ))
}

fn fast_approve_calldata(spender: &str, amount: &BigInt) -> Result<String, String> {
    let lower = fast_lower_address(spender)?;
    let amt_hex = encode_u256_word_hex(amount)?;
    Ok(format!(
        "0x095ea7b3000000000000000000000000{}{}",
        &lower[2..],
        amt_hex
    ))
}

fn fast_allowance_calldata(owner: &str, spender: &str) -> Result<String, String> {
    let o = fast_lower_address(owner)?;
    let s = fast_lower_address(spender)?;
    Ok(format!(
        "0xdd62ed3e000000000000000000000000{}000000000000000000000000{}",
        &o[2..],
        &s[2..]
    ))
}

fn fast_withdraw_calldata(amount: &BigInt) -> Result<String, String> {
    let amt_hex = encode_u256_word_hex(amount)?;
    Ok(format!("0x2e1a7d4d{amt_hex}"))
}

const FAST_DEPOSIT_CALLDATA: &str = "0xd0e30db0";

fn encode_u256_word_hex(n: &BigInt) -> Result<String, String> {
    let bytes = uint256_to_bytes(n)?;
    Ok(hex::encode(bytes))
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

pub fn uint256_to_bytes(n: &BigInt) -> Result<[u8; 32], String> {
    if n.sign() == Sign::Minus || n > &max_u256() {
        return Err(format!("uint256 out of range: {n}"));
    }
    let raw = n.to_bytes_be().1;
    if raw.len() > 32 {
        return Err(format!("uint256 overflow: {n}"));
    }
    let mut out = [0u8; 32];
    out[32 - raw.len()..].copy_from_slice(&raw);
    Ok(out)
}

pub fn address_to_bytes(addr: &str) -> Result<[u8; 20], String> {
    let h = addr.strip_prefix("0x").unwrap_or(addr);
    if !h.len().is_multiple_of(2) {
        return Err(format!("odd hex length: {}", h.len()));
    }
    let byte_len = h.len() / 2;
    if byte_len != 20 {
        return Err(format!("address must be 20 bytes, got {byte_len}"));
    }
    let raw = hex::decode(h).map_err(|_| "invalid hex address".to_string())?;
    let mut out = [0u8; 20];
    out.copy_from_slice(&raw);
    Ok(out)
}

pub fn hex_to_bytes_strict(s: &str) -> Result<Vec<u8>, String> {
    let body = s
        .strip_prefix("0x")
        .ok_or_else(|| "invalid hex data".to_string())?;
    if !body.len().is_multiple_of(2) || !body.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("invalid hex data".to_string());
    }
    hex::decode(body).map_err(|_| "invalid hex data".to_string())
}

pub fn bytes_to_hex(bytes: &[u8]) -> String {
    format!("0x{}", hex::encode(bytes))
}

pub fn encode_return(data: &[u8]) -> Result<Vec<u8>, String> {
    let len = uint24_to_bytes(data.len())?;
    let mut out = Vec::with_capacity(4 + data.len());
    out.push(0x03);
    out.extend_from_slice(&len);
    out.extend_from_slice(data);
    Ok(out)
}

pub fn runtime_program_script(program: &[u8], amount: &BigInt) -> Result<Vec<u8>, String> {
    let amt = uint256_to_bytes(amount)?;
    let len = uint24_to_bytes(program.len())?;
    let mut out = Vec::with_capacity(1 + 32 + 3 + program.len());
    out.push(0x0e);
    out.extend_from_slice(&amt);
    out.extend_from_slice(&len);
    out.extend_from_slice(program);
    Ok(out)
}

pub fn exec_subscript_calldata(script: &[u8]) -> Vec<u8> {
    // function execSubscript(bytes) -> selector 4 bytes + offset 32 + len 32 + padded bytes
    let selector = &keccak256(b"execSubscript(bytes)")[..4];
    let padded = script.len().div_ceil(32) * 32;
    let mut out = Vec::with_capacity(4 + 32 + 32 + padded);
    out.extend_from_slice(selector);
    let mut off = [0u8; 32];
    off[31] = 32;
    out.extend_from_slice(&off);
    let mut len_word = [0u8; 32];
    let len_be = (script.len() as u64).to_be_bytes();
    len_word[24..].copy_from_slice(&len_be);
    out.extend_from_slice(&len_word);
    out.extend_from_slice(script);
    out.resize(4 + 64 + padded, 0);
    out
}

// ─── Public Runtime Capture Name & ABI Signature Helpers ───────────────────

pub fn assert_public_runtime_capture_name(name: &DeclVal) -> Result<String, String> {
    let Some(s) = name.as_str() else {
        return Err("reserved or invalid public runtime capture name".to_string());
    };
    if !is_ident(s)
        || s.starts_with("frame")
        || s.starts_with("guard")
        || matches!(
            s,
            "__proto__" | "constructor" | "prototype" | "amountIn" | "settlementDebt"
        )
    {
        return Err("reserved or invalid public runtime capture name".to_string());
    }
    Ok(s.to_string())
}

fn is_valid_sol_ident(s: &str) -> bool {
    let bytes = s.as_bytes();
    if bytes.is_empty() {
        return false;
    }
    let first = bytes[0];
    if !(first.is_ascii_alphabetic() || first == b'_' || first == b'$') {
        return false;
    }
    bytes[1..]
        .iter()
        .all(|b| b.is_ascii_alphanumeric() || *b == b'_' || *b == b'$')
}

fn is_valid_sol_leaf_type(base: &str) -> bool {
    match base {
        "address" | "bool" | "string" | "bytes" | "uint" | "int" => true,
        _ if base.starts_with("bytes") => {
            if let Ok(n) = base[5..].parse::<u32>() {
                (1..=32).contains(&n) && !base[5..].starts_with('0')
            } else {
                false
            }
        }
        _ if base.starts_with("uint") => {
            if let Ok(n) = base[4..].parse::<u32>() {
                (8..=256).contains(&n) && n.is_multiple_of(8) && !base[4..].starts_with('0')
            } else {
                false
            }
        }
        _ if base.starts_with("int") => {
            if let Ok(n) = base[3..].parse::<u32>() {
                (8..=256).contains(&n) && n.is_multiple_of(8) && !base[3..].starts_with('0')
            } else {
                false
            }
        }
        _ => false,
    }
}

fn strip_array_suffixes(ty: &str) -> Option<(&str, Vec<Option<usize>>)> {
    let mut cur = ty;
    let mut dims = Vec::new();
    while let Some(without_close) = cur.strip_suffix(']') {
        let open = without_close.rfind('[')?;
        let inner = &without_close[open + 1..];
        if inner.is_empty() {
            dims.push(None);
        } else {
            let len = inner.parse::<usize>().ok()?;
            dims.push(Some(len));
        }
        cur = &without_close[..open];
    }
    dims.reverse();
    Some((cur, dims))
}

fn validate_param_recursive(p: &Param) -> bool {
    let Some((base, _)) = strip_array_suffixes(p.ty.as_str()) else {
        return false;
    };
    if base == "tuple" {
        p.components.iter().all(validate_param_recursive)
    } else {
        is_valid_sol_leaf_type(base)
    }
}

/// Canonical scalar type string (matches ethers ParamType.type: `uint` -> `uint256`, `int` -> `int256`).
fn canonical_param_type(p: &Param) -> String {
    let (base, dims) = match strip_array_suffixes(p.ty.as_str()) {
        Some(v) => v,
        None => return p.ty.clone(),
    };
    let norm_base = match base {
        "uint" => "uint256",
        "int" => "int256",
        other => other,
    };
    let mut out = norm_base.to_string();
    for d in dims {
        match d {
            None => out.push_str("[]"),
            Some(n) => {
                out.push('[');
                out.push_str(&n.to_string());
                out.push(']');
            }
        }
    }
    out
}

fn is_scalar_word_type(ty: &str) -> bool {
    if matches!(ty, "address" | "bool") {
        return true;
    }
    if let Some(rest) = ty.strip_prefix("uint") {
        return rest.is_empty() || rest.bytes().all(|b| b.is_ascii_digit());
    }
    if let Some(rest) = ty.strip_prefix("int") {
        return rest.is_empty() || rest.bytes().all(|b| b.is_ascii_digit());
    }
    if let Some(rest) = ty.strip_prefix("bytes") {
        return !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_digit());
    }
    false
}

fn is_dynamic_param(p: &Param) -> bool {
    let Some((base, dims)) = strip_array_suffixes(p.ty.as_str()) else {
        return false;
    };
    for d in &dims {
        if d.is_none() {
            return true;
        }
    }
    if base == "tuple" {
        p.components.iter().any(is_dynamic_param)
    } else {
        base == "bytes" || base == "string"
    }
}

fn static_param_size(p: &Param) -> usize {
    if is_dynamic_param(p) {
        return 32;
    }
    let Some((base, dims)) = strip_array_suffixes(p.ty.as_str()) else {
        return 32;
    };
    let elem_size = if base == "tuple" {
        p.components.iter().map(static_param_size).sum()
    } else {
        32
    };
    dims.into_iter()
        .fold(elem_size, |acc, d| acc * d.unwrap_or(1))
}

fn param_to_dyn_sol_type(p: &Param) -> Result<DynSolType, String> {
    let Some((base, dims)) = strip_array_suffixes(p.ty.as_str()) else {
        return Err(format!("invalid ABI param type {}", p.ty));
    };
    let mut ty = if base == "tuple" {
        let comps: Vec<DynSolType> = p
            .components
            .iter()
            .map(param_to_dyn_sol_type)
            .collect::<Result<_, _>>()?;
        DynSolType::Tuple(comps)
    } else {
        let norm = match base {
            "uint" => "uint256",
            "int" => "int256",
            other => other,
        };
        DynSolType::parse(norm).map_err(|e| format!("invalid ABI param type {norm}: {e}"))?
    };
    for d in dims {
        ty = match d {
            None => DynSolType::Array(Box::new(ty)),
            Some(n) => DynSolType::FixedArray(Box::new(ty), n),
        };
    }
    Ok(ty)
}

#[derive(Debug, Clone)]
pub struct CompiledCallSignature {
    pub function: AbiFunction,
    pub selector_hex: String,
    pub selector_bytes: [u8; 4],
}

pub fn compiled_call_signature(signature: &str) -> Result<CompiledCallSignature, String> {
    let trimmed = signature.trim();
    if trimmed.is_empty()
        || trimmed.starts_with("event ")
        || trimmed.starts_with("error ")
        || trimmed.starts_with("constructor")
        || trimmed.starts_with("fallback")
        || trimmed.starts_with("receive")
    {
        return Err("declared call requires one function".to_string());
    }
    // ethers Interface([signature]) requires "function " keyword for human-readable functions!
    // Wait: let's check — does ethers accept "swap(uint256)" without "function "?
    // In ethers Fragment.from -> peekKeyword(KwTypes) ONLY accepts keywords:
    // constructor, error, event, fallback, function, receive, struct!
    if !trimmed.starts_with("function")
        || trimmed
            .as_bytes()
            .get(8)
            .is_none_or(|b| !b.is_ascii_whitespace())
    {
        return Err("declared call requires one function".to_string());
    }
    let func = AbiFunction::parse(trimmed)
        .map_err(|_| "declared call requires one function".to_string())?;
    if !is_valid_sol_ident(&func.name)
        || !func.inputs.iter().all(validate_param_recursive)
        || !func.outputs.iter().all(validate_param_recursive)
    {
        return Err("declared call requires one function".to_string());
    }
    let sel = func.selector();
    let selector_bytes: [u8; 4] = sel.0;
    let selector_hex = format!("0x{}", hex::encode(selector_bytes));
    Ok(CompiledCallSignature {
        function: func,
        selector_hex,
        selector_bytes,
    })
}

fn parse_quote_error_signature(signature: &str) -> Result<AbiError, String> {
    let trimmed = signature.trim();
    if !trimmed.starts_with("error")
        || trimmed
            .as_bytes()
            .get(5)
            .is_none_or(|b| !b.is_ascii_whitespace())
    {
        return Err(
            "rollback quote requires a declared custom error containing one uint256".to_string(),
        );
    }
    let err = AbiError::parse(trimmed).map_err(|_| {
        "rollback quote requires a declared custom error containing one uint256".to_string()
    })?;
    if !is_valid_sol_ident(&err.name) || !err.inputs.iter().all(validate_param_recursive) {
        return Err(
            "rollback quote requires a declared custom error containing one uint256".to_string(),
        );
    }
    let sel = format!("0x{}", hex::encode(err.selector().0));
    if sel == "0x4e487b71"
        || sel == "0x08c379a0"
        || err.inputs.len() != 1
        || canonical_param_type(&err.inputs[0]) != "uint256"
    {
        return Err(
            "rollback quote requires a declared custom error containing one uint256".to_string(),
        );
    }
    Ok(err)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CallPatch {
    pub offset: usize,
    pub reference: String,
    pub signed: bool,
    pub bits: Option<u16>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EncodedDeclarativeCall {
    pub data: String,
    pub patches: Vec<CallPatch>,
}

fn is_runtime_ref(v: &DeclVal) -> bool {
    v.as_object().is_some_and(|m| m.contains_key("runtime"))
}

fn scalar_runtime_allowed(ty_str: &str, checked_integers: bool) -> bool {
    if matches!(ty_str, "uint256" | "int256" | "bytes32") {
        return true;
    }
    if !checked_integers {
        return false;
    }
    if ty_str == "bool" {
        return true;
    }
    if let Some(rest) = ty_str.strip_prefix("uint") {
        return rest
            .parse::<u16>()
            .is_ok_and(|b| (8..=256).contains(&b) && b.is_multiple_of(8));
    }
    if let Some(rest) = ty_str.strip_prefix("int") {
        return rest
            .parse::<u16>()
            .is_ok_and(|b| (8..=256).contains(&b) && b.is_multiple_of(8));
    }
    false
}

fn param_runtime_bits(ty_str: &str) -> (bool, u16) {
    if ty_str == "bool" {
        return (false, 1);
    }
    if let Some(rest) = ty_str.strip_prefix("uint")
        && let Ok(b) = rest.parse::<u16>()
    {
        return (false, b);
    }
    if let Some(rest) = ty_str.strip_prefix("int")
        && let Ok(b) = rest.parse::<u16>()
    {
        return (true, b);
    }
    (false, 256)
}

fn tuple_values_for_param<'a>(p: &Param, value: &'a DeclVal) -> Result<Vec<&'a DeclVal>, String> {
    if let Some(arr) = value.as_array() {
        if arr.len() != p.components.len() {
            return Err("declared tuple arity".to_string());
        }
        return Ok(arr.iter().collect());
    }
    let Some(obj) = value.as_object() else {
        return Err("declared tuple fields".to_string());
    };
    if obj.len() != p.components.len() {
        return Err("declared tuple fields".to_string());
    }
    let mut out = Vec::with_capacity(p.components.len());
    for comp in &p.components {
        if comp.name.is_empty() {
            return Err("declared tuple fields".to_string());
        }
        let Some(v) = obj.get(&comp.name) else {
            return Err("declared tuple fields".to_string());
        };
        out.push(v);
    }
    Ok(out)
}

fn placeholder_for_param(
    p: &Param,
    value: &DeclVal,
    checked_integers: bool,
) -> Result<DeclVal, String> {
    let canonical = canonical_param_type(p);
    if is_runtime_ref(value) {
        let obj = value.as_object().ok_or_else(|| {
            "runtime ABI references require uint256 or bytes32 leaves (full-width int256 also supported)".to_string()
        })?;
        if obj.len() != 1
            || obj.get("runtime").and_then(DeclVal::as_str).is_none()
            || !scalar_runtime_allowed(&canonical, checked_integers)
        {
            return Err(
                "runtime ABI references require uint256 or bytes32 leaves (full-width int256 also supported)".to_string(),
            );
        }
        if canonical == "address" {
            return Ok(DeclVal::String(ZERO_ADDRESS.to_string()));
        }
        if canonical == "bool" {
            return Ok(DeclVal::Bool(false));
        }
        if let Some(rest) = canonical.strip_prefix("bytes")
            && let Ok(n) = rest.parse::<usize>()
        {
            return Ok(DeclVal::String(format!("0x{}", "00".repeat(n))));
        }
        return Ok(DeclVal::BigInt(BigInt::from(0u8)));
    }
    let Some((base, dims)) = strip_array_suffixes(p.ty.as_str()) else {
        return Err(format!("invalid ABI param {}", p.ty));
    };
    if !dims.is_empty() {
        let Some(arr) = value.as_array() else {
            return Err("declared array length".to_string());
        };
        let outer_dim = *dims
            .last()
            .ok_or_else(|| "declared array length".to_string())?;
        if let Some(expected) = outer_dim
            && arr.len() != expected
        {
            return Err("declared array length".to_string());
        }
        let child = peel_outer_array_param(p)?;
        let mut out = Vec::with_capacity(arr.len());
        for item in arr {
            out.push(placeholder_for_param(&child, item, checked_integers)?);
        }
        return Ok(DeclVal::Array(out));
    }
    if base == "tuple" {
        let vals = tuple_values_for_param(p, value)?;
        let mut out = Vec::with_capacity(vals.len());
        for (comp, v) in p.components.iter().zip(vals) {
            out.push(placeholder_for_param(comp, v, checked_integers)?);
        }
        return Ok(DeclVal::Array(out));
    }
    if canonical == "bool"
        && let DeclVal::BigInt(bi) = value
    {
        if bi != &BigInt::from(0u8) && bi != &BigInt::from(1u8) {
            return Err("declared bool value out of range".to_string());
        }
        return Ok(DeclVal::Bool(bi == &BigInt::from(1u8)));
    }
    Ok(value.clone())
}

fn peel_outer_array_param(p: &Param) -> Result<Param, String> {
    let without_close =
        p.ty.strip_suffix(']')
            .ok_or_else(|| "not an array param".to_string())?;
    let open = without_close
        .rfind('[')
        .ok_or_else(|| "not an array param".to_string())?;
    let mut child = p.clone();
    child.ty = without_close[..open].to_string();
    Ok(child)
}

fn read_offset_word(bytes: &[u8], at: usize) -> Result<usize, String> {
    if at < 4 || at + 32 > bytes.len() {
        return Err("declared ABI offset bounds".to_string());
    }
    let val = BigInt::from_bytes_be(Sign::Plus, &bytes[at..at + 32]);
    let limit = BigInt::from(bytes.len());
    if val > limit {
        return Err("declared ABI offset exceeds calldata".to_string());
    }
    val.try_into()
        .map_err(|_| "declared ABI offset exceeds calldata".to_string())
}

fn walk_patches_fields(
    params: &[Param],
    values: &[&DeclVal],
    base: usize,
    bytes: &[u8],
    patches: &mut Vec<CallPatch>,
) -> Result<(), String> {
    let mut cursor = base;
    for (p, v) in params.iter().zip(values.iter()) {
        let target_pos = if is_dynamic_param(p) {
            base + read_offset_word(bytes, cursor)?
        } else {
            cursor
        };
        walk_patches_value(p, v, target_pos, bytes, patches)?;
        cursor += static_param_size(p);
    }
    Ok(())
}

fn walk_patches_value(
    p: &Param,
    value: &DeclVal,
    at: usize,
    bytes: &[u8],
    patches: &mut Vec<CallPatch>,
) -> Result<(), String> {
    if is_runtime_ref(value) {
        if at < 4 || at + 32 > bytes.len() {
            return Err("declared ABI patch bounds".to_string());
        }
        let ref_name = value
            .as_object()
            .and_then(|m| m.get("runtime"))
            .and_then(DeclVal::as_str)
            .ok_or_else(|| "invalid runtime reference".to_string())?
            .to_string();
        let canonical = canonical_param_type(p);
        let (signed, bits) = param_runtime_bits(&canonical);
        patches.push(CallPatch {
            offset: at,
            reference: ref_name,
            signed,
            bits: if bits < 256 { Some(bits) } else { None },
        });
        return Ok(());
    }
    let Some((base, dims)) = strip_array_suffixes(p.ty.as_str()) else {
        return Ok(());
    };
    if !dims.is_empty() {
        let Some(arr) = value.as_array() else {
            return Ok(());
        };
        let outer_dim = *dims
            .last()
            .ok_or_else(|| "declared array length".to_string())?;
        let elem_base = if outer_dim.is_none() {
            if read_offset_word(bytes, at)? != arr.len() {
                return Err("declared ABI array length mismatch".to_string());
            }
            at + 32
        } else {
            at
        };
        let child = peel_outer_array_param(p)?;
        let elem_params = vec![child; arr.len()];
        let elem_vals: Vec<&DeclVal> = arr.iter().collect();
        walk_patches_fields(&elem_params, &elem_vals, elem_base, bytes, patches)?;
    } else if base == "tuple" {
        let vals = tuple_values_for_param(p, value)?;
        walk_patches_fields(&p.components, &vals, at, bytes, patches)?;
    }
    Ok(())
}

pub fn encode_declarative_call(
    signature: &str,
    args: &[DeclVal],
    checked_integers: bool,
) -> Result<EncodedDeclarativeCall, String> {
    let compiled = compiled_call_signature(signature)?;
    if args.len() != compiled.function.inputs.len() {
        return Err("declared call arguments".to_string());
    }
    let mut placeholders = Vec::with_capacity(args.len());
    for (p, v) in compiled.function.inputs.iter().zip(args.iter()) {
        placeholders.push(placeholder_for_param(p, v, checked_integers)?);
    }
    let mut dyn_vals = Vec::with_capacity(args.len());
    for (p, pv) in compiled.function.inputs.iter().zip(placeholders.iter()) {
        let dty = param_to_dyn_sol_type(p)?;
        dyn_vals.push(decl_to_dyn_sol(&dty, pv).map_err(|e| {
            if e.starts_with("TypeError:") {
                e
            } else {
                format!("TypeError: {e}")
            }
        })?);
    }
    let raw_bytes = compiled
        .function
        .abi_encode_input(&dyn_vals)
        .map_err(|e| format!("TypeError: ABI encode failed: {e}"))?;
    let mut patches = Vec::new();
    let arg_refs: Vec<&DeclVal> = args.iter().collect();
    walk_patches_fields(
        &compiled.function.inputs,
        &arg_refs,
        4,
        &raw_bytes,
        &mut patches,
    )?;
    let mut seen_offsets = HashSet::new();
    for patch in &patches {
        if !seen_offsets.insert(patch.offset) {
            return Err("duplicate ABI patch offset".to_string());
        }
    }
    Ok(EncodedDeclarativeCall {
        data: bytes_to_hex(&raw_bytes),
        patches,
    })
}

pub fn declarative_static_return_words(outputs: &[Param]) -> Result<Vec<String>, String> {
    fn append(p: &Param, words: &mut Vec<String>) -> Result<(), String> {
        let Some((base, dims)) = strip_array_suffixes(p.ty.as_str()) else {
            return Err("declared return captures require static ABI words".to_string());
        };
        if !dims.is_empty() {
            let outer_dim = *dims
                .last()
                .ok_or_else(|| "declared return captures require static ABI words".to_string())?;
            let Some(len) = outer_dim else {
                return Err("declared return captures require static ABI words".to_string());
            };
            if len > 256 {
                return Err("declared return word limit".to_string());
            }
            let child = peel_outer_array_param(p)?;
            for _ in 0..len {
                append(&child, words)?;
            }
        } else if base == "tuple" {
            for comp in &p.components {
                append(comp, words)?;
            }
        } else {
            let canonical = canonical_param_type(p);
            if is_scalar_word_type(&canonical) {
                words.push(canonical);
            } else {
                return Err("declared return captures require static ABI words".to_string());
            }
        }
        if words.len() > 256 {
            return Err("declared return word limit".to_string());
        }
        Ok(())
    }
    let mut words = Vec::new();
    for out in outputs {
        append(out, &mut words)?;
    }
    Ok(words)
}

pub fn list_static_return_words(signature: &str) -> Result<Vec<String>, String> {
    let compiled = compiled_call_signature(signature)?;
    declarative_static_return_words(&compiled.function.outputs)
}

// ─── DeclarativeRuntimeAmountProgram (Declarative Selector-VM Bytecode Emitter, D9) ──

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RuntimeMathOp {
    Add,
    Sub,
    Mul,
    Div,
    Shr,
    And,
    Neg,
    Eq,
    Min,
}

impl RuntimeMathOp {
    pub fn parse(s: &str) -> Result<Self, String> {
        match s {
            "add" => Ok(Self::Add),
            "sub" => Ok(Self::Sub),
            "mul" => Ok(Self::Mul),
            "div" => Ok(Self::Div),
            "shr" => Ok(Self::Shr),
            "and" => Ok(Self::And),
            "neg" => Ok(Self::Neg),
            "eq" => Ok(Self::Eq),
            "min" => Ok(Self::Min),
            _ => Err(format!("unsupported runtime math operator: {s}")),
        }
    }

    pub fn opcode_index(self) -> u8 {
        match self {
            Self::Add => 0,
            Self::Sub => 1,
            Self::Mul => 2,
            Self::Div => 3,
            Self::Shr => 4,
            Self::And => 5,
            Self::Neg => 6,
            Self::Eq => 7,
            Self::Min => 8,
        }
    }

    pub fn is_quote_allowed(self) -> bool {
        !matches!(self, Self::Neg)
    }
}

#[derive(Debug, Clone, Default)]
pub struct RuntimeCallOptions {
    pub is_static: bool,
    pub value_reg: Option<u8>,
    pub patches: Vec<(usize, u8)>,
    pub callback: Option<(usize, usize)>,
    pub revert_bytes: Option<usize>,
}

/// Declarative Selector-VM builder for single-leg BotVM v1 register programs (`D9`).
///
/// Distinct from `mev_botvm::runtime_amount_program::BotVmRuntimeAmountProgram`
/// (which composes multi-leg BotVM flows and claim-exit scripts inside `mev-botvm`);
/// both emit the identical BotVM v1 wire format (header `0x01`, `<= 128` instructions).
#[derive(Debug, Clone)]
pub struct DeclarativeRuntimeAmountProgram {
    bytes: Vec<u8>,
    count: usize,
}

/// Backward-compatible alias for [`DeclarativeRuntimeAmountProgram`] (`D9`).
pub type RuntimeAmountProgram = DeclarativeRuntimeAmountProgram;

fn check_reg(r: u8) -> Result<u8, String> {
    if r >= 16 {
        return Err("runtime register bounds".to_string());
    }
    Ok(r)
}

impl Default for DeclarativeRuntimeAmountProgram {
    fn default() -> Self {
        Self::new()
    }
}

impl DeclarativeRuntimeAmountProgram {
    pub fn new() -> Self {
        Self {
            bytes: vec![1u8],
            count: 0,
        }
    }

    fn bump_count(&mut self) -> Result<(), String> {
        self.count += 1;
        if self.count > 128 {
            return Err("runtime program instruction limit".to_string());
        }
        Ok(())
    }

    pub fn current_len(&self) -> usize {
        self.bytes.len()
    }

    pub fn constant(&mut self, dst: u8, value: &BigInt) -> Result<&mut Self, String> {
        if value.sign() == Sign::Minus || value > &max_u256() {
            return Err("runtime constant uint256".to_string());
        }
        self.bump_count()?;
        self.bytes.push(0);
        self.bytes.push(check_reg(dst)?);
        self.bytes.extend_from_slice(&uint256_to_bytes(value)?);
        Ok(self)
    }

    pub fn math(&mut self, op: RuntimeMathOp, dst: u8, a: u8, b: u8) -> Result<&mut Self, String> {
        self.bump_count()?;
        self.bytes.extend_from_slice(&[
            2,
            op.opcode_index(),
            check_reg(dst)?,
            check_reg(a)?,
            check_reg(b)?,
        ]);
        Ok(self)
    }

    pub fn equal(&mut self, a: u8, b: u8) -> Result<&mut Self, String> {
        self.bump_count()?;
        self.bytes
            .extend_from_slice(&[3, check_reg(a)?, check_reg(b)?]);
        Ok(self)
    }

    pub fn allowance(
        &mut self,
        token: &str,
        spender: &str,
        amount_reg: u8,
        grant: &BigInt,
    ) -> Result<&mut Self, String> {
        self.bump_count()?;
        self.bytes.push(4);
        self.bytes.extend_from_slice(&address_to_bytes(token)?);
        self.bytes.extend_from_slice(&address_to_bytes(spender)?);
        self.bytes.push(check_reg(amount_reg)?);
        self.bytes.extend_from_slice(&uint256_to_bytes(grant)?);
        Ok(self)
    }

    pub fn native_balance(&mut self, dst: u8) -> Result<&mut Self, String> {
        self.bump_count()?;
        self.bytes.extend_from_slice(&[5, check_reg(dst)?]);
        Ok(self)
    }

    pub fn load(&mut self, dst: u8, offset: usize) -> Result<&mut Self, String> {
        self.bump_count()?;
        self.bytes.push(6);
        self.bytes.push(check_reg(dst)?);
        self.bytes.extend_from_slice(&uint24_to_bytes(offset)?);
        Ok(self)
    }

    pub fn calldata(&mut self, dst: u8, offset: usize) -> Result<&mut Self, String> {
        self.bump_count()?;
        self.bytes.push(7);
        self.bytes.push(check_reg(dst)?);
        self.bytes.extend_from_slice(&uint24_to_bytes(offset)?);
        Ok(self)
    }

    pub fn run(
        &mut self,
        subprogram: &[u8],
        input_reg: u8,
        output_reg: u8,
        read_only: bool,
    ) -> Result<&mut Self, String> {
        if subprogram.len() < 2 || subprogram.len() > 65536 || subprogram[0] != 1 {
            return Err("runtime subprogram shape".to_string());
        }
        self.bump_count()?;
        self.bytes.extend_from_slice(&[
            8,
            check_reg(input_reg)?,
            check_reg(output_reg)?,
            u8::from(read_only),
        ]);
        self.bytes
            .extend_from_slice(&uint24_to_bytes(subprogram.len())?);
        self.bytes.extend_from_slice(subprogram);
        Ok(self)
    }

    pub fn diagnostic_hop(&mut self, index: u8, flow_hash: &[u8; 32]) -> Result<&mut Self, String> {
        if index >= 6 || flow_hash.iter().all(|&b| b == 0) {
            return Err("runtime diagnostic context".to_string());
        }
        self.bump_count()?;
        self.bytes.extend_from_slice(&[9, index]);
        self.bytes.extend_from_slice(flow_hash);
        Ok(self)
    }

    pub fn direct_call(&mut self, target: &str, data: &[u8]) -> Result<&mut Self, String> {
        self.bump_count()?;
        self.bytes.push(10);
        self.bytes.extend_from_slice(&address_to_bytes(target)?);
        self.bytes.extend_from_slice(&uint24_to_bytes(data.len())?);
        self.bytes.extend_from_slice(data);
        Ok(self)
    }

    pub fn returned_floor(
        &mut self,
        offset: usize,
        minimum: &BigInt,
        negative: bool,
    ) -> Result<&mut Self, String> {
        if minimum.sign() == Sign::Minus || minimum > &max_u256() {
            return Err("runtime return floor uint256".to_string());
        }
        self.bump_count()?;
        self.bytes.extend_from_slice(&[11, u8::from(negative)]);
        self.bytes.extend_from_slice(&uint24_to_bytes(offset)?);
        self.bytes.extend_from_slice(&uint256_to_bytes(minimum)?);
        Ok(self)
    }

    pub fn call(
        &mut self,
        target: &str,
        data: &[u8],
        opts: &RuntimeCallOptions,
    ) -> Result<&mut Self, String> {
        if opts.patches.len() > 255
            || opts
                .patches
                .iter()
                .any(|(off, _)| *off < 4 || off.saturating_add(32) > data.len())
        {
            return Err("runtime call patch bounds".to_string());
        }
        if opts.is_static && (opts.value_reg.is_some() || opts.callback.is_some()) {
            return Err("runtime static call configuration".to_string());
        }
        if let Some(rb) = opts.revert_bytes
            && (rb > 65536 || opts.is_static || opts.value_reg.is_some() || opts.callback.is_some())
        {
            return Err("runtime reverted call configuration".to_string());
        }
        let addr_bytes = address_to_bytes(target)?;
        let mode = if opts.revert_bytes.is_some() {
            2u8
        } else if opts.is_static {
            1u8
        } else {
            0u8
        };
        let value_reg = match opts.value_reg {
            None => 255u8,
            Some(r) => check_reg(r)?,
        };
        let (cb_in, cb_out) = opts.callback.unwrap_or((0, 0));
        let cb_in_b = uint24_to_bytes(cb_in)?;
        let cb_out_b = uint24_to_bytes(cb_out)?;
        let mut encoded_patches = Vec::with_capacity(opts.patches.len() * 4);
        for (off, reg) in &opts.patches {
            encoded_patches.extend_from_slice(&uint24_to_bytes(*off)?);
            encoded_patches.push(check_reg(*reg)?);
        }
        let data_len_b = uint24_to_bytes(data.len())?;
        self.bump_count()?;
        self.bytes.push(1);
        self.bytes.extend_from_slice(&addr_bytes);
        self.bytes.push(mode);
        self.bytes.push(value_reg);
        self.bytes.extend_from_slice(&cb_in_b);
        self.bytes.extend_from_slice(&cb_out_b);
        self.bytes.push(opts.patches.len() as u8);
        if let Some(rb) = opts.revert_bytes {
            self.bytes.extend_from_slice(&uint24_to_bytes(rb)?);
        }
        self.bytes.extend_from_slice(&encoded_patches);
        self.bytes.extend_from_slice(&data_len_b);
        self.bytes.extend_from_slice(data);
        Ok(self)
    }

    pub fn bytes(&self) -> Result<Vec<u8>, String> {
        if self.bytes.len() <= 1 || self.bytes.len() > 65536 {
            return Err("runtime program size".to_string());
        }
        Ok(self.bytes.clone())
    }
}

pub fn with_runtime_hop_context(
    index: u8,
    flow_hash: &[u8; 32],
    program: &[u8],
) -> Result<Vec<u8>, String> {
    let mut tag = RuntimeAmountProgram::new();
    tag.diagnostic_hop(index, flow_hash)?;
    let scoped = || -> Result<Vec<u8>, String> {
        let mut t = RuntimeAmountProgram::new();
        t.diagnostic_hop(index, flow_hash)?;
        t.run(program, 0, 0, false)?;
        t.bytes()
    };
    if program.len() < 2 || program.len() > 65536 || program[0] != 1 {
        return scoped();
    }
    let u24 = |at: usize| -> usize {
        (program[at] as usize) * 65536
            + (program[at + 1] as usize) * 256
            + (program[at + 2] as usize)
    };
    let mut count = 0usize;
    let mut cursor = 1usize;
    while cursor < program.len() {
        count += 1;
        if count >= 128 {
            return scoped();
        }
        let opcode = program[cursor];
        let size = match opcode {
            0 => Some(34),
            2 => Some(5),
            3 => Some(3),
            4 => Some(74),
            5 => Some(2),
            6 => Some(5),
            7 => Some(5),
            9 => Some(34),
            11 => Some(37),
            1 => {
                if cursor + 30 > program.len() {
                    return scoped();
                }
                let mode = program[cursor + 21];
                if mode > 2 {
                    return scoped();
                }
                let size_at = cursor
                    + 30
                    + if mode == 2 { 3 } else { 0 }
                    + (program[cursor + 29] as usize) * 4;
                if size_at + 3 > program.len() {
                    return scoped();
                }
                Some(size_at + 3 + u24(size_at) - cursor)
            }
            10 => {
                if cursor + 24 > program.len() {
                    return scoped();
                }
                Some(24 + u24(cursor + 21))
            }
            8 => {
                if cursor + 7 > program.len() {
                    return scoped();
                }
                Some(7 + u24(cursor + 4))
            }
            _ => None,
        };
        let Some(sz) = size else {
            return scoped();
        };
        if cursor + sz > program.len() {
            return scoped();
        }
        cursor += sz;
    }
    let prefix = tag.bytes()?;
    if prefix.len() + program.len() - 1 > 65536 {
        return scoped();
    }
    let mut out = Vec::with_capacity(prefix.len() + program.len() - 1);
    out.extend_from_slice(&prefix);
    out.extend_from_slice(&program[1..]);
    Ok(out)
}

// ─── Declarative Runtime Math Registry ─────────────────────────────────────

#[derive(Debug, Clone)]
pub enum RuntimeMathOperand {
    Input(String),
    Local(String),
    Constant(BigInt),
}

#[derive(Debug, Clone)]
pub struct RuntimeMathModelOp {
    pub name: String,
    pub op: RuntimeMathOp,
    pub left: RuntimeMathOperand,
    pub right: RuntimeMathOperand,
}

#[derive(Debug, Clone)]
pub struct RuntimeMathModel {
    pub id: String,
    pub version: u64,
    pub inputs: Vec<String>,
    pub outputs: Vec<String>,
    pub operations: Vec<RuntimeMathModelOp>,
}

#[derive(Debug, Clone)]
pub struct ExpandedRuntimeMathOperation {
    pub name: String,
    pub op: RuntimeMathOp,
    pub left: DeclVal,
    pub right: DeclVal,
}

#[derive(Debug, Clone, Default)]
pub struct BoundRuntimeMath {
    pub aliases: IndexMap<String, RuntimeMathModel>,
}

impl BoundRuntimeMath {
    pub fn has(&self, alias: &str) -> bool {
        self.aliases.contains_key(alias)
    }

    pub fn expand(
        &self,
        alias: &str,
        bindings: &IndexMap<String, DeclVal>,
        output_names: &IndexMap<String, String>,
        namespace: &str,
    ) -> Result<Vec<ExpandedRuntimeMathOperation>, String> {
        let model = self
            .aliases
            .get(alias)
            .ok_or_else(|| format!("undefined runtime math alias: {alias}"))?;
        if !is_ident(namespace) || is_forbidden(namespace) {
            return Err("invalid runtime math name".to_string());
        }
        if bindings.len() != model.inputs.len()
            || !model.inputs.iter().all(|k| bindings.contains_key(k))
        {
            return Err("missing or unknown runtime math field".to_string());
        }
        if output_names.len() != model.outputs.len()
            || !model.outputs.iter().all(|k| output_names.contains_key(k))
        {
            return Err("missing or unknown runtime math field".to_string());
        }
        let mut occupied = IndexSet::new();
        let mut inputs = IndexMap::new();
        for key in &model.inputs {
            let v = &bindings[key];
            if is_runtime_ref(v) {
                let obj = v
                    .as_object()
                    .ok_or_else(|| "missing or unknown runtime math field".to_string())?;
                if obj.len() != 1 {
                    return Err("missing or unknown runtime math field".to_string());
                }
                let rname = obj
                    .get("runtime")
                    .and_then(DeclVal::as_str)
                    .ok_or_else(|| "invalid runtime math name".to_string())?;
                if !is_ident(rname) || is_forbidden(rname) {
                    return Err("invalid runtime math name".to_string());
                }
                occupied.insert(rname.to_string());
                inputs.insert(key.clone(), make_runtime_ref(rname));
            } else {
                let n = parse_uint_val(v)?;
                inputs.insert(key.clone(), DeclVal::BigInt(n));
            }
        }
        let mut locals = IndexMap::new();
        for (idx, op) in model.operations.iter().enumerate() {
            let target = if model.outputs.contains(&op.name) {
                output_names[&op.name].clone()
            } else {
                format!("{namespace}Local{idx}")
            };
            assert_public_runtime_capture_name(&DeclVal::String(target.clone()))?;
            if !is_ident(&target)
                || matches!(
                    target.as_str(),
                    "amountIn" | "approvalResult" | "allowanceResult"
                )
                || is_effect_capture_name(&target)
            {
                return Err("runtime math cannot write a reserved capture".to_string());
            }
            if !occupied.insert(target.clone()) {
                return Err("runtime math capture alias collision".to_string());
            }
            locals.insert(op.name.clone(), target);
        }
        let mut out = Vec::with_capacity(model.operations.len());
        for op in &model.operations {
            let resolve_op = |operand: &RuntimeMathOperand| -> DeclVal {
                match operand {
                    RuntimeMathOperand::Input(k) => inputs[k].clone(),
                    RuntimeMathOperand::Local(k) => make_runtime_ref(&locals[k]),
                    RuntimeMathOperand::Constant(c) => DeclVal::BigInt(c.clone()),
                }
            };
            out.push(ExpandedRuntimeMathOperation {
                name: locals[&op.name].clone(),
                op: op.op,
                left: resolve_op(&op.left),
                right: resolve_op(&op.right),
            });
        }
        Ok(out)
    }
}

fn is_effect_capture_name(s: &str) -> bool {
    let rest = if let Some(r) = s.strip_prefix("effect") {
        r
    } else {
        return false;
    };
    let digits_end = rest.bytes().take_while(|b| b.is_ascii_digit()).count();
    if digits_end == 0 {
        return false;
    }
    matches!(&rest[digits_end..], "Before" | "After" | "Delta")
}

fn is_step_or_effect_prefix(s: &str) -> bool {
    for pfx in ["effect", "stepEffect"] {
        if let Some(rest) = s.strip_prefix(pfx)
            && rest.as_bytes().first().is_some_and(|b| b.is_ascii_digit())
        {
            return true;
        }
    }
    false
}

fn is_reserved_effect_capture(s: &str) -> bool {
    if s.starts_with("guard") {
        return true;
    }
    if is_effect_capture_name(s) {
        return true;
    }
    if let Some(rest) = s.strip_prefix("stepEffect") {
        let d1 = rest.bytes().take_while(|b| b.is_ascii_digit()).count();
        if d1 > 0
            && let Some(after_x) = rest[d1..].strip_prefix('X')
        {
            let d2 = after_x.bytes().take_while(|b| b.is_ascii_digit()).count();
            if d2 > 0 && matches!(&after_x[d2..], "Before" | "After" | "Delta") {
                return true;
            }
        }
    }
    false
}

// ─── General DeclVal Helpers ───────────────────────────────────────────────

fn make_runtime_ref(name: &str) -> DeclVal {
    let mut m = IndexMap::new();
    m.insert("runtime".to_string(), DeclVal::String(name.to_string()));
    DeclVal::Object(m)
}

fn check_allowed_keys<'a>(
    val: &'a DeclVal,
    allowed: &[&str],
    label: &str,
) -> Result<&'a IndexMap<String, DeclVal>, String> {
    let Some(map) = val.as_object() else {
        return Err(format!("invalid declared {label}"));
    };
    for k in map.keys() {
        if is_forbidden(k) || !allowed.contains(&k.as_str()) {
            return Err(format!("invalid declared {label}"));
        }
    }
    Ok(map)
}

fn check_required_optional_keys<'a>(
    val: &'a DeclVal,
    required: &[&str],
    optional: &[&str],
    forbidden_extra: &[&str],
    err_msg: &str,
) -> Result<&'a IndexMap<String, DeclVal>, String> {
    let Some(map) = val.as_object() else {
        return Err(err_msg.to_string());
    };
    for req in required {
        if !map.contains_key(*req) {
            return Err(err_msg.to_string());
        }
    }
    for k in map.keys() {
        if is_forbidden(k)
            || forbidden_extra.contains(&k.as_str())
            || (!required.contains(&k.as_str()) && !optional.contains(&k.as_str()))
        {
            return Err(err_msg.to_string());
        }
    }
    Ok(map)
}

fn parse_safe_int(val: &DeclVal) -> Option<i64> {
    match val {
        DeclVal::Number(n)
            if n.is_finite() && n.fract() == 0.0 && n.abs() <= 9_007_199_254_740_991.0 =>
        {
            Some(*n as i64)
        }
        _ => None,
    }
}

fn parse_js_bigint(val: &DeclVal) -> Result<BigInt, String> {
    match val {
        DeclVal::BigInt(bi) => Ok(bi.clone()),
        DeclVal::Bool(b) => Ok(BigInt::from(u8::from(*b))),
        DeclVal::Number(n) => {
            if !n.is_finite() || n.fract() != 0.0 || n.abs() > 9_007_199_254_740_991.0 {
                return Err("unsafe declared integer".to_string());
            }
            Ok(BigInt::from(*n as i64))
        }
        DeclVal::String(s) => {
            let t = s.trim();
            if t.is_empty() {
                return Ok(BigInt::from(0u8));
            }
            if let Some(hex_part) = t.strip_prefix("0x").or_else(|| t.strip_prefix("0X")) {
                if hex_part.is_empty() {
                    return Err("SyntaxError: Cannot convert string to a BigInt".to_string());
                }
                BigInt::parse_bytes(hex_part.as_bytes(), 16)
                    .ok_or_else(|| "SyntaxError: Cannot convert string to a BigInt".to_string())
            } else {
                t.parse::<BigInt>()
                    .map_err(|_| "SyntaxError: Cannot convert string to a BigInt".to_string())
            }
        }
        _ => Err("TypeError: Cannot convert value to a BigInt".to_string()),
    }
}

pub fn parse_uint_val(val: &DeclVal) -> Result<BigInt, String> {
    let n = parse_js_bigint(val)?;
    if n.sign() == Sign::Minus || n > max_u256() {
        return Err("declared runtime word is not uint256".to_string());
    }
    Ok(n)
}

fn evaluate_folded_math_op(op: RuntimeMathOp, a: &BigInt, b: &BigInt) -> Result<BigInt, String> {
    let u = |v: BigInt| -> Result<BigInt, String> {
        if v.sign() == Sign::Minus || v > max_u256() {
            return Err("declared runtime word is not uint256".to_string());
        }
        Ok(v)
    };
    match op {
        RuntimeMathOp::Add => u(a + b),
        RuntimeMathOp::Sub => u(a - b),
        RuntimeMathOp::Mul => u(a * b),
        RuntimeMathOp::Div => {
            if b == &BigInt::from(0u8) {
                return Err("folded math division by zero".to_string());
            }
            Ok(a / b)
        }
        RuntimeMathOp::Shr => {
            if b >= &BigInt::from(256u16) {
                return Err("folded math shift bounds".to_string());
            }
            let shift: usize = b
                .try_into()
                .map_err(|_| "folded math shift bounds".to_string())?;
            Ok(a >> shift)
        }
        RuntimeMathOp::And => Ok(a & b),
        RuntimeMathOp::Neg => {
            if a >= &bit255() {
                return Err("folded math signed negation bounds".to_string());
            }
            if a == &BigInt::from(0u8) {
                Ok(BigInt::from(0u8))
            } else {
                Ok((BigInt::from(1u8) << 256usize) - a)
            }
        }
        RuntimeMathOp::Eq => Ok(BigInt::from(u8::from(a == b))),
        RuntimeMathOp::Min => Ok(if a < b { a.clone() } else { b.clone() }),
    }
}

// ─── Callback Payload Layout (declarative-byte-layout.ts) ──────────────────

pub fn validate_callback_payload_layout(raw: &DeclVal) -> Result<(), String> {
    if matches!(raw, DeclVal::Undefined) {
        return Ok(());
    }
    let Some(map) = raw.as_object() else {
        return Err("invalid callback byte layout".to_string());
    };
    if map.get("kind").and_then(DeclVal::as_str) == Some("abi-bytes") {
        if map.len() != 1 {
            return Err("invalid declared byte layout".to_string());
        }
        return Ok(());
    }
    let required = ["kind", "prefixBits", "offsetBits", "prefix", "slices"];
    if map.len() != required.len() || required.iter().any(|k| !map.contains_key(*k)) {
        return Err("invalid declared byte layout".to_string());
    }
    if map.get("kind").and_then(DeclVal::as_str) != Some("packed-slices") {
        return Err("invalid callback byte layout kind".to_string());
    }
    let Some(slices) = map.get("slices").and_then(DeclVal::as_array) else {
        return Err("invalid callback byte layout kind".to_string());
    };
    let pb = parse_safe_int(&map["prefixBits"])
        .ok_or_else(|| "packed byte layout width/count bounds".to_string())?;
    let ob = parse_safe_int(&map["offsetBits"])
        .ok_or_else(|| "packed byte layout width/count bounds".to_string())?;
    let len = slices.len() as i64;
    if !(8..=64).contains(&pb)
        || pb % 8 != 0
        || !matches!(ob, 8 | 16 | 32)
        || !(1..=32).contains(&len)
        || pb + ob * len > 256
    {
        return Err("packed byte layout width/count bounds".to_string());
    }
    let mut payloads = 0usize;
    for slice in slices {
        if let Some(sm) = slice.as_object()
            && sm.contains_key("payload")
        {
            if sm.len() != 1 {
                return Err("invalid declared byte layout".to_string());
            }
            if sm.get("payload").and_then(DeclVal::as_str) != Some("abi-bytes") {
                return Err("callback slice must carry an ABI bytes length".to_string());
            }
            payloads += 1;
        } else if slice.as_str().is_none()
            && slice.as_object().is_none_or(|sm| !sm.contains_key("op"))
        {
            return Err("invalid callback byte slice".to_string());
        }
    }
    if payloads != 1 {
        return Err("callback layout requires exactly one compiler-owned payload".to_string());
    }
    Ok(())
}

pub fn encode_callback_payload(layout: &DeclVal, script: &[u8]) -> Result<(String, usize), String> {
    if script.is_empty() || script.len() > MAX_PAYLOAD_BYTES {
        return Err("callback payload bounds".to_string());
    }
    if matches!(layout, DeclVal::Undefined) {
        return Ok((bytes_to_hex(script), 0));
    }
    validate_callback_payload_layout(layout)?;
    let map = layout
        .as_object()
        .ok_or_else(|| "invalid callback byte layout".to_string())?;
    let wrapped_bytes =
        DynSolValue::Tuple(vec![DynSolValue::Bytes(script.to_vec())]).abi_encode_params();
    if wrapped_bytes.len() > MAX_PAYLOAD_BYTES {
        return Err("callback wrapper bounds".to_string());
    }
    let wrapped_hex = bytes_to_hex(&wrapped_bytes);
    if map.get("kind").and_then(DeclVal::as_str) == Some("abi-bytes") {
        return Ok((wrapped_hex, 64));
    }
    let pb = parse_safe_int(&map["prefixBits"])
        .ok_or_else(|| "packed byte layout width/count bounds".to_string())? as usize;
    let ob = parse_safe_int(&map["offsetBits"])
        .ok_or_else(|| "packed byte layout width/count bounds".to_string())? as usize;
    let raw_slices = map["slices"]
        .as_array()
        .ok_or_else(|| "invalid callback byte layout kind".to_string())?;
    let header_bytes = (pb + ob * raw_slices.len()) / 8;
    let mut offset = header_bytes;
    let mut payload_offset: Option<usize> = None;
    let mut resolved_slices = Vec::with_capacity(raw_slices.len());
    for slice in raw_slices {
        if let Some(sm) = slice.as_object() {
            if !sm.contains_key("payload") {
                return Err("callback byte expression was not resolved".to_string());
            }
            payload_offset = Some(offset + 64);
            offset += wrapped_bytes.len();
            resolved_slices.push(wrapped_hex.clone());
        } else if let Some(s) = slice.as_str() {
            let b = hex_to_bytes_strict(s)
                .map_err(|_| "packed byte slice must be bounded complete hex bytes".to_string())?;
            if b.len() > MAX_PAYLOAD_BYTES {
                return Err("declared byte payload bounds".to_string());
            }
            offset += b.len();
            resolved_slices.push(s.to_string());
        } else {
            return Err("invalid callback byte slice".to_string());
        }
    }
    let prefix = parse_js_bigint(&map["prefix"]).map_err(|_| "invalid byte prefix".to_string())?;
    let data = encode_packed_byte_slices(pb as i64, ob as i64, &prefix, &resolved_slices)?;
    let data_len = (data.len() - 2) / 2;
    let po = payload_offset.ok_or_else(|| "callback layout payload range".to_string())?;
    if po < 32 || po + script.len() > data_len {
        return Err("callback layout payload range".to_string());
    }
    Ok((data, po))
}

// ─── Native Asset Boundary Helpers (execution-asset-boundary.ts) ───────────

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct NativeSides {
    pub input: bool,
    pub output: bool,
}

pub fn execution_native_sides(route: &DeclVal) -> Result<Option<NativeSides>, String> {
    let Some(rmap) = route.as_object() else {
        return Ok(None);
    };
    let Some(assets) = rmap.get("executionAssets") else {
        return Ok(None);
    };
    if matches!(assets, DeclVal::Undefined) {
        return Ok(None);
    }
    let Some(amap) = assets.as_object() else {
        return Err("execution asset declaration".to_string());
    };
    if amap.len() != 2 || !amap.contains_key("input") || !amap.contains_key("output") {
        return Err("execution asset declaration".to_string());
    }
    let inp_s = amap
        .get("input")
        .and_then(DeclVal::as_str)
        .ok_or_else(|| "execution asset declaration".to_string())?;
    let out_s = amap
        .get("output")
        .and_then(DeclVal::as_str)
        .ok_or_else(|| "execution asset declaration".to_string())?;
    if !matches!(inp_s, "erc20" | "native") || !matches!(out_s, "erc20" | "native") {
        return Err("execution asset declaration".to_string());
    }
    let input = inp_s == "native";
    let output = out_s == "native";
    if !input && !output {
        return Ok(None);
    }
    let token_in = rmap
        .get("tokenIn")
        .and_then(DeclVal::as_str)
        .ok_or_else(|| "execution native graph binding".to_string())?;
    let token_out = rmap
        .get("tokenOut")
        .and_then(DeclVal::as_str)
        .ok_or_else(|| "execution native graph binding".to_string())?;
    let cs_in = checksum_address(token_in)?;
    let cs_out = checksum_address(token_out)?;
    if (input && output)
        || cs_in == cs_out
        || (if input { &cs_in } else { &cs_out }) != WETH_MAINNET
    {
        return Err("execution native graph binding".to_string());
    }
    Ok(Some(NativeSides { input, output }))
}

fn direct_native_sides(route: &DeclVal) -> Result<Option<NativeSides>, String> {
    if let Some(legacy) = execution_native_sides(route)? {
        return Ok(Some(legacy));
    }
    let input = route
        .as_object()
        .and_then(|m| m.get("tokenIn"))
        .is_some_and(is_zero_address_string);
    let output = route
        .as_object()
        .and_then(|m| m.get("tokenOut"))
        .is_some_and(is_zero_address_string);
    if !input && !output {
        return Ok(None);
    }
    if input && output {
        return Err("declared conversion requires distinct assets".to_string());
    }
    Ok(Some(NativeSides { input, output }))
}

pub fn runtime_executor(executor: &str, forbidden: &[&str]) -> Result<String, String> {
    let actor = checksum_address(executor)?;
    if actor == ZERO_ADDRESS {
        return Err("runtime invalid executor".to_string());
    }
    for f in forbidden {
        if fast_same_address(f, &actor)? {
            return Err("runtime invalid executor".to_string());
        }
    }
    Ok(actor)
}

// ─── Immutable Topology Static Call Classifier ─────────────────────────────

pub fn is_immutable_topology_static_call(
    call_target: &str,
    route_target: &str,
    signature: &str,
) -> bool {
    let Ok(compiled) = compiled_call_signature(signature) else {
        return false;
    };
    let is_read_only = matches!(
        compiled.function.state_mutability,
        alloy_json_abi::StateMutability::View | alloy_json_abi::StateMutability::Pure
    );
    if !is_read_only {
        return false;
    }
    let sig = compiled.function.signature();
    let is_pool = matches!(
        sig.as_str(),
        "coins(uint256)"
            | "coins(int128)"
            | "underlying_coins(uint256)"
            | "underlying_coins(int128)"
            | "base_pool()"
            | "to18ConversionFactor()"
            | "constantsView()"
            | "getImmutables()"
    );
    let is_meta = matches!(
        sig.as_str(),
        "get_underlying_coins(address)" | "get_registry_handlers_from_pool(address)"
    );
    if !is_pool && !is_meta {
        return false;
    }
    let (Ok(t), Ok(p)) = (
        fast_lower_address(call_target),
        fast_lower_address(route_target),
    ) else {
        return false;
    };
    if is_pool {
        t == p
    } else {
        t == CURVE_METAREGISTRY_ADDRESS
    }
}

// ─── Quote Output Validation ───────────────────────────────────────────────

pub fn validate_declarative_quote_output(raw: &DeclVal) -> Result<(), String> {
    let def = check_allowed_keys(
        raw,
        &["version", "steps", "result", "exports", "nativeBoundary"],
        "quote output",
    )?;
    if let Some(nb) = def.get("nativeBoundary")
        && !matches!(nb, DeclVal::Undefined | DeclVal::Bool(true))
    {
        return Err("invalid quote native boundary".to_string());
    }
    let ver_ok = def
        .get("version")
        .and_then(parse_safe_int)
        .is_some_and(|v| v == 1);
    let Some(steps) = def.get("steps").and_then(DeclVal::as_array) else {
        return Err("declared quote output steps".to_string());
    };
    if !ver_ok || steps.is_empty() || steps.len() > 64 {
        return Err("declared quote output steps".to_string());
    }
    let has_native_boundary = matches!(def.get("nativeBoundary"), Some(DeclVal::Bool(true)));
    if has_native_boundary
        && !steps.iter().any(|s| {
            s.as_object()
                .and_then(|m| m.get("errorSignature"))
                .is_some_and(|v| !matches!(v, DeclVal::Undefined))
        })
    {
        return Err("native quote boundary requires an explicit rollback quote".to_string());
    }
    let result_val = def.get("result").unwrap_or(&DeclVal::Undefined);
    let result_map = check_allowed_keys(result_val, &["runtime"], "quote output result")?;
    let res_name = result_map
        .get("runtime")
        .and_then(DeclVal::as_str)
        .ok_or_else(|| "declared quote output result".to_string())?;
    if !is_ident(res_name) || is_forbidden(res_name) {
        return Err("declared quote output result".to_string());
    }
    let mut ids = IndexSet::new();
    let mut captures = IndexSet::new();
    captures.insert("amountIn".to_string());

    let save_name = |name_val: &DeclVal, captures: &mut IndexSet<String>| -> Result<(), String> {
        let Some(s) = name_val.as_str() else {
            return Err("duplicate or invalid quote runtime capture".to_string());
        };
        if !is_ident(s) || is_forbidden(s) || !captures.insert(s.to_string()) {
            return Err("duplicate or invalid quote runtime capture".to_string());
        }
        Ok(())
    };

    fn check_quote_refs(value: &DeclVal, captures: &IndexSet<String>) -> Result<(), String> {
        if is_runtime_ref(value) {
            let obj = check_allowed_keys(value, &["runtime"], "quote runtime reference")?;
            let r = obj.get("runtime").and_then(DeclVal::as_str).unwrap_or("");
            if !captures.contains(r) {
                return Err("unknown quote runtime capture".to_string());
            }
            return Ok(());
        }
        match value {
            DeclVal::Array(arr) => {
                for item in arr {
                    check_quote_refs(item, captures)?;
                }
            }
            DeclVal::Object(map) => {
                for item in map.values() {
                    check_quote_refs(item, captures)?;
                }
            }
            _ => {}
        }
        Ok(())
    }

    for step in steps {
        let sm = check_allowed_keys(
            step,
            &["id", "call", "static", "errorSignature", "math"],
            "quote output step",
        )?;
        let Some(id) = sm.get("id").and_then(DeclVal::as_str) else {
            return Err("duplicate or invalid quote output step id".to_string());
        };
        if !is_ident(id) || is_forbidden(id) || !ids.insert(id.to_string()) {
            return Err("duplicate or invalid quote output step id".to_string());
        }
        let has_call = sm
            .get("call")
            .is_some_and(|v| !matches!(v, DeclVal::Undefined));
        let has_math = sm
            .get("math")
            .is_some_and(|v| !matches!(v, DeclVal::Undefined));
        if usize::from(has_call) + usize::from(has_math) != 1 {
            return Err(
                "quote output step requires exactly one call or math definition".to_string(),
            );
        }
        if has_call {
            let err_sig = sm
                .get("errorSignature")
                .filter(|v| !matches!(v, DeclVal::Undefined));
            if err_sig.is_none() {
                if !matches!(sm.get("static"), Some(DeclVal::Bool(true))) {
                    return Err("quote output calls must be static".to_string());
                }
            } else {
                if sm
                    .get("static")
                    .is_some_and(|v| !matches!(v, DeclVal::Undefined))
                {
                    return Err("invalid rollback quote mode".to_string());
                }
                let Some(es) = err_sig.and_then(DeclVal::as_str) else {
                    return Err("invalid rollback quote mode".to_string());
                };
                parse_quote_error_signature(es)?;
            }
            let call_val = &sm["call"];
            let cm = check_allowed_keys(
                call_val,
                &["target", "signature", "args", "save", "checks"],
                "quote output call",
            )?;
            if !cm.contains_key("target")
                || !cm.contains_key("signature")
                || !cm.contains_key("args")
            {
                return Err("declared quote output call shape".to_string());
            }
            check_quote_refs(&cm["args"], &captures)?;
            if let Some(save_v) = cm.get("save").filter(|v| !matches!(v, DeclVal::Undefined)) {
                let Some(save_m) = save_v.as_object() else {
                    return Err("quote output call captures".to_string());
                };
                for (cname, idx_v) in save_m {
                    save_name(&DeclVal::String(cname.clone()), &mut captures)?;
                    let Some(idx) = parse_safe_int(idx_v) else {
                        return Err("quote output return index".to_string());
                    };
                    if idx < 0 {
                        return Err("quote output return index".to_string());
                    }
                }
            }
            if let Some(checks_v) = cm.get("checks") {
                check_quote_refs(checks_v, &captures)?;
            }
        } else {
            if sm
                .get("static")
                .is_some_and(|v| !matches!(v, DeclVal::Undefined))
                || sm
                    .get("errorSignature")
                    .is_some_and(|v| !matches!(v, DeclVal::Undefined))
            {
                return Err("quote output math cannot contain call flags".to_string());
            }
            let mm = check_allowed_keys(
                &sm["math"],
                &["model", "inputs", "outputs", "checks"],
                "quote output math",
            )?;
            if !mm.contains_key("model")
                || !mm.contains_key("inputs")
                || !mm.contains_key("outputs")
            {
                return Err("declared quote output math shape".to_string());
            }
            if mm["model"].as_str().is_none() || mm["outputs"].as_object().is_none() {
                return Err("declared quote output math shape".to_string());
            }
            check_quote_refs(&mm["inputs"], &captures)?;
            if let Some(outs) = mm["outputs"].as_object() {
                for out_name in outs.values() {
                    save_name(out_name, &mut captures)?;
                }
            }
            if let Some(checks_v) = mm.get("checks") {
                check_quote_refs(checks_v, &captures)?;
            }
        }
    }
    check_quote_refs(result_val, &captures)?;
    if res_name == "amountIn" {
        return Err("quote output must be a computed result".to_string());
    }
    if let Some(exp_v) = def
        .get("exports")
        .filter(|v| !matches!(v, DeclVal::Undefined))
    {
        let Some(exp_m) = exp_v.as_object() else {
            return Err("invalid declared quote output exports".to_string());
        };
        for (ename, eval) in exp_m {
            if is_forbidden(ename) {
                return Err("invalid declared quote output exports".to_string());
            }
            assert_public_runtime_capture_name(&DeclVal::String(ename.to_string()))?;
            if ename.starts_with("quoteLocal") {
                return Err("private quote export name".to_string());
            }
            let ev_m = check_allowed_keys(eval, &["runtime"], "quote output export")?;
            check_quote_refs(eval, &captures)?;
            let target = ev_m
                .get("runtime")
                .and_then(DeclVal::as_str)
                .ok_or_else(|| "quote export must identify a computed capture".to_string())?;
            if target == "amountIn" {
                return Err("quote export must identify a computed capture".to_string());
            }
        }
    }
    Ok(())
}

// ─── Callback Frame & Deferred Execution Validators ────────────────────────

fn callback_frame_name(v: &DeclVal) -> Result<String, String> {
    let s = assert_public_runtime_capture_name(v)?;
    if s.starts_with("frame") || s == "frameSelector" {
        return Err("invalid callback capture name".to_string());
    }
    Ok(s)
}

fn callback_bytes_argument(signature: &str, index: i64) -> Result<CompiledCallSignature, String> {
    let compiled = compiled_call_signature(signature).map_err(|e| {
        if e == "declared call requires one function" {
            "callback frame requires one function".to_string()
        } else {
            e
        }
    })?;
    if index < 0
        || (index as usize) >= compiled.function.inputs.len()
        || canonical_param_type(&compiled.function.inputs[index as usize]) != "bytes"
    {
        return Err("callback frame payload must be one bytes argument".to_string());
    }
    Ok(compiled)
}

fn callback_selectors(cb: &IndexMap<String, DeclVal>) -> Result<Vec<BigInt>, String> {
    let sig = cb
        .get("signature")
        .and_then(DeclVal::as_str)
        .ok_or_else(|| "invalid callback signature".to_string())?;
    let data_arg = parse_safe_int(cb.get("dataArgument").unwrap_or(&DeclVal::Undefined))
        .ok_or_else(|| "callback frame payload must be one bytes argument".to_string())?;
    let main = callback_bytes_argument(sig, data_arg)?;
    let alts = match cb.get("alternativeSignatures") {
        None | Some(DeclVal::Undefined) => &[][..],
        Some(DeclVal::Array(a)) => a.as_slice(),
        Some(_) => return Err("callback signature alternatives".to_string()),
    };
    if alts.len() > 7 {
        return Err("callback signature alternatives".to_string());
    }
    let sig_layout = |params: &[Param]| -> String {
        params
            .iter()
            .map(|p| p.selector_type().into_owned())
            .collect::<Vec<_>>()
            .join(",")
    };
    let main_in = sig_layout(&main.function.inputs);
    let main_out = sig_layout(&main.function.outputs);
    let mut selectors = vec![main.selector_bytes];
    for alt in alts {
        let Some(alt_s) = alt.as_str() else {
            return Err("invalid callback signature".to_string());
        };
        let alt_fn = callback_bytes_argument(alt_s, data_arg)?;
        if sig_layout(&alt_fn.function.inputs) != main_in
            || sig_layout(&alt_fn.function.outputs) != main_out
        {
            return Err(
                "callback signature alternatives must share the exact ABI layout".to_string(),
            );
        }
        if selectors.contains(&alt_fn.selector_bytes) {
            return Err("duplicate callback selector".to_string());
        }
        selectors.push(alt_fn.selector_bytes);
    }
    Ok(selectors
        .into_iter()
        .map(|s| BigInt::from_bytes_be(Sign::Plus, &s))
        .collect())
}

fn is_callback_frame_scalar(p: &Param) -> bool {
    let c = canonical_param_type(p);
    matches!(c.as_str(), "address" | "bool" | "bytes32")
        || c.strip_prefix("uint")
            .is_some_and(|r| r.bytes().all(|b| b.is_ascii_digit()))
        || c.strip_prefix("int")
            .is_some_and(|r| r.bytes().all(|b| b.is_ascii_digit()))
}

pub fn validate_declarative_callback_frame(raw: &DeclVal, depth: usize) -> Result<(), String> {
    if depth > 4 {
        return Err("callback frame nesting budget".to_string());
    }
    let fb_extra = ["amountIn", "frameSelector"];
    let top = check_required_optional_keys(
        raw,
        &["call", "callback"],
        &[],
        &fb_extra,
        "invalid callback frame definition",
    )?;
    let outer_call = check_required_optional_keys(
        &top["call"],
        &["target", "signature", "args", "dataArgument"],
        &["value", "save", "checks", "dataLayout"],
        &fb_extra,
        "invalid callback frame outer call",
    )?;
    if let Some(dl) = outer_call.get("dataLayout") {
        validate_callback_payload_layout(dl)?;
    }
    if let Some(save_m) = outer_call.get("save").and_then(DeclVal::as_object) {
        for k in save_m.keys() {
            callback_frame_name(&DeclVal::String(k.clone()))?;
        }
    }
    let outer_sig = outer_call
        .get("signature")
        .and_then(DeclVal::as_str)
        .ok_or_else(|| "invalid callback frame outer call".to_string())?;
    let outer_da = parse_safe_int(&outer_call["dataArgument"])
        .ok_or_else(|| "callback frame payload must be one bytes argument".to_string())?;
    let outer = callback_bytes_argument(outer_sig, outer_da)?;
    let Some(outer_args) = outer_call["args"].as_array() else {
        return Err("callback call args must omit payload".to_string());
    };
    if outer_args.len() + 1 != outer.function.inputs.len() {
        return Err("callback call args must omit payload".to_string());
    }
    let cb = check_required_optional_keys(
        &top["callback"],
        &[
            "signature",
            "dataArgument",
            "arguments",
            "captures",
            "steps",
        ],
        &["returns", "alternativeSignatures", "dataLayout"],
        &fb_extra,
        "invalid callback frame body",
    )?;
    if let Some(dl) = cb.get("dataLayout") {
        validate_callback_payload_layout(dl)?;
    }
    let cb_sig = cb
        .get("signature")
        .and_then(DeclVal::as_str)
        .ok_or_else(|| "callback frame requires one function".to_string())?;
    let cb_da = parse_safe_int(&cb["dataArgument"])
        .ok_or_else(|| "callback frame payload must be one bytes argument".to_string())?;
    let incoming = callback_bytes_argument(cb_sig, cb_da)?;
    callback_selectors(cb)?;
    for (idx, p) in incoming.function.inputs.iter().enumerate() {
        if idx as i64 != cb_da && !is_callback_frame_scalar(p) {
            return Err("callback parameters require static scalar fields".to_string());
        }
    }
    let Some(cb_arguments) = cb["arguments"].as_array() else {
        return Err("invalid callback imports".to_string());
    };
    let Some(cb_captures) = cb["captures"].as_object() else {
        return Err("invalid callback imports".to_string());
    };
    let mut names = IndexSet::new();
    names.insert("amountIn".to_string());
    for cap in cb_captures.keys() {
        callback_frame_name(&DeclVal::String(cap.clone()))?;
        if !names.insert(cap.clone()) {
            return Err("duplicate callback capture".to_string());
        }
    }

    fn check_cb_refs(val: &DeclVal, names: &IndexSet<String>) -> Result<(), String> {
        if is_runtime_ref(val) {
            let m = check_required_optional_keys(
                val,
                &["runtime"],
                &[],
                &["amountIn", "frameSelector"],
                "invalid callback frame reference",
            )?;
            let r = m
                .get("runtime")
                .and_then(DeclVal::as_str)
                .ok_or_else(|| "unknown callback runtime capture".to_string())?;
            if !names.contains(r) {
                return Err("unknown callback runtime capture".to_string());
            }
            return Ok(());
        }
        match val {
            DeclVal::Array(a) => {
                for item in a {
                    check_cb_refs(item, names)?;
                }
            }
            DeclVal::Object(m) => {
                for item in m.values() {
                    check_cb_refs(item, names)?;
                }
            }
            _ => {}
        }
        Ok(())
    }

    let check_cb_check = |raw_c: &DeclVal, names: &IndexSet<String>| -> Result<(), String> {
        let m = check_required_optional_keys(
            raw_c,
            &["left", "operator", "right"],
            &[],
            &["amountIn", "frameSelector"],
            "invalid callback frame check",
        )?;
        let op = m.get("operator").and_then(DeclVal::as_str).unwrap_or("");
        if !matches!(op, "eq" | "gte") {
            return Err("invalid callback check operator".to_string());
        }
        check_cb_refs(&m["left"], names)?;
        check_cb_refs(&m["right"], names)?;
        Ok(())
    };

    let mut covered = IndexSet::new();
    covered.insert(cb_da);
    for arg in cb_arguments {
        let am = check_required_optional_keys(
            arg,
            &["index", "name", "encoding"],
            &["equals", "minimum", "maximum"],
            &fb_extra,
            "invalid callback frame argument",
        )?;
        let aname = callback_frame_name(&am["name"])?;
        let Some(aidx) = parse_safe_int(&am["index"]) else {
            return Err("duplicate or invalid callback argument".to_string());
        };
        if aidx < 0
            || covered.contains(&aidx)
            || (aidx as usize) >= incoming.function.inputs.len()
            || names.contains(&aname)
        {
            return Err("duplicate or invalid callback argument".to_string());
        }
        let ty = canonical_param_type(&incoming.function.inputs[aidx as usize]);
        let enc = am.get("encoding").and_then(DeclVal::as_str).unwrap_or("");
        if !matches!(enc, "word" | "positive" | "negative")
            || (ty.starts_with("int") == (enc == "word"))
        {
            return Err("callback signed field requires a declared sign".to_string());
        }
        if matches!(ty.as_str(), "address" | "bool")
            && am
                .get("equals")
                .is_none_or(|v| matches!(v, DeclVal::Undefined))
        {
            return Err("callback address/bool argument must be bound".to_string());
        }
        covered.insert(aidx);
        for key in ["equals", "minimum", "maximum"] {
            if let Some(v) = am.get(key).filter(|v| !matches!(v, DeclVal::Undefined)) {
                check_cb_refs(v, &names)?;
            }
        }
        names.insert(aname);
    }
    if covered.len() != incoming.function.inputs.len() {
        return Err("every callback field must be declared".to_string());
    }
    let Some(cb_steps) = cb["steps"].as_array() else {
        return Err("callback step budget".to_string());
    };
    if cb_steps.is_empty() || cb_steps.len() > 64 {
        return Err("callback step budget".to_string());
    }
    let mut ids = IndexSet::new();
    let validate_cb_call = |raw_c: &DeclVal,
                            names: &mut IndexSet<String>,
                            static_call: bool,
                            frame_call: bool|
     -> Result<(), String> {
        let req: &[&str] = if frame_call {
            &["target", "signature", "args", "dataArgument"]
        } else {
            &["target", "signature", "args"]
        };
        let opt: &[&str] = if frame_call {
            &["value", "save", "checks", "dataLayout"]
        } else {
            &["value", "save", "checks"]
        };
        let cm = check_required_optional_keys(
            raw_c,
            req,
            opt,
            &fb_extra,
            "invalid callback frame call",
        )?;
        if cm["target"].as_str().is_none()
            || cm["signature"].as_str().is_none()
            || cm["args"].as_array().is_none()
            || (static_call
                && cm
                    .get("value")
                    .is_some_and(|v| !matches!(v, DeclVal::Undefined)))
        {
            return Err("invalid callback call declaration".to_string());
        }
        check_cb_refs(&cm["args"], names)?;
        if let Some(v) = cm.get("value") {
            check_cb_refs(v, names)?;
        }
        if let Some(sv) = cm.get("save").filter(|v| !matches!(v, DeclVal::Undefined)) {
            let Some(sm) = sv.as_object() else {
                return Err("invalid callback call captures".to_string());
            };
            let compiled = compiled_call_signature(cm["signature"].as_str().unwrap_or(""))
                .map_err(|e| {
                    if e == "declared call requires one function" {
                        "callback frame requires one function".to_string()
                    } else {
                        e
                    }
                })?;
            for (cap, idx_v) in sm {
                callback_frame_name(&DeclVal::String(cap.clone()))?;
                let Some(idx) = parse_safe_int(idx_v) else {
                    return Err("invalid callback return capture".to_string());
                };
                if names.contains(cap)
                    || idx < 0
                    || (idx as usize) >= compiled.function.outputs.len()
                    || !compiled
                        .function
                        .outputs
                        .iter()
                        .all(is_callback_frame_scalar)
                {
                    return Err("invalid callback return capture".to_string());
                }
                names.insert(cap.clone());
            }
        }
        if let Some(chk) = cm
            .get("checks")
            .filter(|v| !matches!(v, DeclVal::Undefined))
        {
            let Some(arr) = chk.as_array() else {
                return Err("invalid callback call checks".to_string());
            };
            for item in arr {
                check_cb_check(item, names)?;
            }
        }
        Ok(())
    };

    for step in cb_steps {
        let sm = check_required_optional_keys(
            step,
            &["id"],
            &[
                "call",
                "frame",
                "math",
                "check",
                "continuation",
                "nativeBoundary",
                "static",
                "when",
            ],
            &fb_extra,
            "invalid callback frame step",
        )?;
        let sid = callback_frame_name(&sm["id"])?;
        let present = |k: &str| sm.get(k).is_some_and(|v| !matches!(v, DeclVal::Undefined));
        let op_count = usize::from(present("call"))
            + usize::from(present("frame"))
            + usize::from(present("math"))
            + usize::from(present("check"))
            + usize::from(present("continuation"))
            + usize::from(present("nativeBoundary"));
        if !ids.insert(sid) || op_count != 1 {
            return Err("callback step must define one operation".to_string());
        }
        if let Some(w) = sm.get("when").filter(|v| !matches!(v, DeclVal::Undefined))
            && !matches!(
                w,
                DeclVal::Bool(_) | DeclVal::String(_) | DeclVal::Object(_) | DeclVal::Array(_)
            )
        {
            return Err("invalid callback condition".to_string());
        }
        if let Some(st) = sm
            .get("static")
            .filter(|v| !matches!(v, DeclVal::Undefined))
            && (!present("call") || !matches!(st, DeclVal::Bool(_)))
        {
            return Err("invalid callback static flag".to_string());
        }
        if present("call") {
            let is_static = matches!(sm.get("static"), Some(DeclVal::Bool(true)));
            validate_cb_call(&sm["call"], &mut names, is_static, false)?;
        } else if present("frame") {
            if let Some(fm) = sm["frame"].as_object() {
                if let Some(inner_cb) = fm.get("callback").and_then(DeclVal::as_object)
                    && let Some(caps) = inner_cb.get("captures")
                {
                    check_cb_refs(caps, &names)?;
                }
                if let Some(fc) = fm.get("call") {
                    validate_cb_call(fc, &mut names, false, true)?;
                }
            }
            validate_declarative_callback_frame(&sm["frame"], depth + 1)?;
        } else if present("check") {
            check_cb_check(&sm["check"], &names)?;
        } else if present("continuation") {
            let cont = check_required_optional_keys(
                &sm["continuation"],
                &["debt", "output"],
                &[],
                &fb_extra,
                "invalid callback frame continuation",
            )?;
            check_cb_refs(&cont["debt"], &names)?;
            check_cb_refs(&cont["output"], &names)?;
        } else if present("nativeBoundary") {
            let nb = &sm["nativeBoundary"];
            let kind = nb
                .as_object()
                .and_then(|m| m.get("kind"))
                .and_then(DeclVal::as_str)
                .unwrap_or("");
            if !matches!(kind, "wrap-output" | "unwrap-payment") {
                return Err("invalid native callback boundary".to_string());
            }
            let req: &[&str] = if kind == "unwrap-payment" {
                &["kind", "debt"]
            } else {
                &["kind"]
            };
            check_required_optional_keys(
                nb,
                req,
                &[],
                &fb_extra,
                "invalid callback frame native boundary",
            )?;
            check_cb_refs(nb, &names)?;
        } else {
            let mm = check_required_optional_keys(
                &sm["math"],
                &["model", "inputs", "outputs"],
                &["checks"],
                &fb_extra,
                "invalid callback frame math",
            )?;
            if mm["model"].as_str().is_none() || mm["outputs"].as_object().is_none() {
                return Err("invalid callback math".to_string());
            }
            check_cb_refs(&mm["inputs"], &names)?;
            if let Some(outs) = mm["outputs"].as_object() {
                for out_v in outs.values() {
                    let cname = callback_frame_name(out_v)?;
                    if !names.insert(cname) {
                        return Err("duplicate callback math capture".to_string());
                    }
                }
            }
            if let Some(chk) = mm
                .get("checks")
                .filter(|v| !matches!(v, DeclVal::Undefined))
            {
                let Some(arr) = chk.as_array() else {
                    return Err("invalid callback math checks".to_string());
                };
                for item in arr {
                    check_cb_check(item, &names)?;
                }
            }
        }
    }
    if let Some(ret_v) = cb
        .get("returns")
        .filter(|v| !matches!(v, DeclVal::Undefined))
    {
        let rm = check_required_optional_keys(
            ret_v,
            &["types", "values"],
            &[],
            &fb_extra,
            "invalid callback frame return",
        )?;
        let Some(types) = rm["types"].as_array() else {
            return Err("invalid callback return ABI".to_string());
        };
        let Some(vals) = rm["values"].as_array() else {
            return Err("invalid callback return ABI".to_string());
        };
        if types.len() != vals.len() {
            return Err("invalid callback return ABI".to_string());
        }
        fn ensure_static(v: &DeclVal) -> Result<(), String> {
            if is_runtime_ref(v) {
                return Err("callback return must be static ABI data".to_string());
            }
            match v {
                DeclVal::Array(a) => {
                    for item in a {
                        ensure_static(item)?;
                    }
                }
                DeclVal::Object(m) => {
                    for item in m.values() {
                        ensure_static(item)?;
                    }
                }
                _ => {}
            }
            Ok(())
        }
        for v in vals {
            ensure_static(v)?;
        }
        let mut dvals = Vec::with_capacity(types.len());
        for (t, v) in types.iter().zip(vals.iter()) {
            let ts = t
                .as_str()
                .ok_or_else(|| "invalid callback return ABI".to_string())?;
            let dty = DynSolType::parse(ts).map_err(|e| format!("invalid ABI type {ts}: {e}"))?;
            dvals.push(decl_to_dyn_sol(&dty, v)?);
        }
        let encoded = DynSolValue::Tuple(dvals).abi_encode_params();
        if encoded.len() > 4096 {
            return Err("callback return size budget".to_string());
        }
    }
    Ok(())
}

pub fn validate_declarative_deferred_definition(
    spec: &DeclVal,
    steps: Option<&[DeclVal]>,
) -> Result<(), String> {
    let sm = check_required_optional_keys(
        spec,
        &["stepId", "dataArgument", "call", "callback"],
        &["dataLayout"],
        &[],
        "invalid deferred declaration",
    )?;
    if let Some(dl) = sm.get("dataLayout") {
        validate_callback_payload_layout(dl)?;
    }
    let call_m = check_required_optional_keys(
        &sm["call"],
        &["target", "signature", "args"],
        &["save", "checks"],
        &[],
        "invalid deferred declaration",
    )?;
    let cb = check_required_optional_keys(
        &sm["callback"],
        &[
            "signature",
            "dataArgument",
            "debtArgument",
            "outputArgument",
            "expectedDebt",
            "expectedOutput",
            "bindings",
            "payment",
        ],
        &["dataLayout"],
        &[],
        "invalid deferred declaration",
    )?;
    if let Some(dl) = cb.get("dataLayout") {
        validate_callback_payload_layout(dl)?;
    }
    let pay = check_required_optional_keys(
        &cb["payment"],
        &["mode", "recipient"],
        &["requireBool", "verifyAllowance"],
        &[],
        "invalid deferred declaration",
    )?;
    let mode = pay.get("mode").and_then(DeclVal::as_str).unwrap_or("");
    if !matches!(mode, "transfer" | "approve-pull") {
        return Err("unknown deferred payment mode".to_string());
    }
    for k in ["requireBool", "verifyAllowance"] {
        if let Some(v) = pay.get(k).filter(|v| !matches!(v, DeclVal::Undefined))
            && !matches!(v, DeclVal::Bool(_))
        {
            return Err("invalid deferred payment check".to_string());
        }
    }
    if mode == "transfer" && matches!(pay.get("verifyAllowance"), Some(DeclVal::Bool(true))) {
        return Err("transfer settlement has no allowance".to_string());
    }
    let cb_sig = cb
        .get("signature")
        .and_then(DeclVal::as_str)
        .ok_or_else(|| "deferred declaration requires one function".to_string())?;
    let cb_da = parse_safe_int(&cb["dataArgument"])
        .ok_or_else(|| "deferred data argument must be bytes".to_string())?;
    let incoming = compiled_call_signature(cb_sig)
        .map_err(|_| "deferred declaration requires one function".to_string())?;
    if cb_da < 0
        || (cb_da as usize) >= incoming.function.inputs.len()
        || canonical_param_type(&incoming.function.inputs[cb_da as usize]) != "bytes"
    {
        return Err("deferred data argument must be bytes".to_string());
    }
    for (idx, p) in incoming.function.inputs.iter().enumerate() {
        if idx as i64 != cb_da
            && !matches!(
                canonical_param_type(p).as_str(),
                "uint256" | "address" | "bool" | "bytes32"
            )
        {
            return Err("callback arguments require static scalar bindings".to_string());
        }
    }
    let debt_arg = parse_safe_int(&cb["debtArgument"])
        .ok_or_else(|| "callback debt/output must be uint256 arguments".to_string())?;
    let out_arg = parse_safe_int(&cb["outputArgument"])
        .ok_or_else(|| "callback debt/output must be uint256 arguments".to_string())?;
    for idx in [debt_arg, out_arg] {
        if idx < 0
            || (idx as usize) >= incoming.function.inputs.len()
            || canonical_param_type(&incoming.function.inputs[idx as usize]) != "uint256"
        {
            return Err("callback debt/output must be uint256 arguments".to_string());
        }
    }
    if debt_arg == out_arg {
        return Err("callback debt and output must be distinct".to_string());
    }
    let Some(bindings) = cb["bindings"].as_array() else {
        return Err("callback bindings must be an array".to_string());
    };
    let mut covered = IndexSet::new();
    covered.insert(cb_da);
    covered.insert(debt_arg);
    covered.insert(out_arg);
    for binding in bindings {
        let bm = check_required_optional_keys(
            binding,
            &["argument", "equals"],
            &[],
            &[],
            "invalid deferred declaration",
        )?;
        let Some(aidx) = parse_safe_int(&bm["argument"]) else {
            return Err("duplicate or invalid callback binding".to_string());
        };
        if aidx < 0 || (aidx as usize) >= incoming.function.inputs.len() || !covered.insert(aidx) {
            return Err("duplicate or invalid callback binding".to_string());
        }
    }
    if covered.len() != incoming.function.inputs.len() {
        return Err("every callback argument must be bound".to_string());
    }
    let outer_sig = call_m
        .get("signature")
        .and_then(DeclVal::as_str)
        .ok_or_else(|| "deferred declaration requires one function".to_string())?;
    let outer_da = parse_safe_int(&sm["dataArgument"])
        .ok_or_else(|| "deferred data argument must be bytes".to_string())?;
    let outer = compiled_call_signature(outer_sig)
        .map_err(|_| "deferred declaration requires one function".to_string())?;
    if outer_da < 0
        || (outer_da as usize) >= outer.function.inputs.len()
        || canonical_param_type(&outer.function.inputs[outer_da as usize]) != "bytes"
    {
        return Err("deferred data argument must be bytes".to_string());
    }
    let Some(outer_args) = call_m["args"].as_array() else {
        return Err("deferred call args must omit the data argument".to_string());
    };
    if outer_args.len() + 1 != outer.function.inputs.len() {
        return Err("deferred call args must omit the data argument".to_string());
    }
    let Some(step_id) = sm["stepId"].as_str() else {
        return Err("invalid deferred step id".to_string());
    };
    if !is_ident(step_id) {
        return Err("invalid deferred step id".to_string());
    }
    if let Some(steps) = steps {
        let Some(terminal) = steps.last().and_then(DeclVal::as_object) else {
            return Err("deferred callback must replace the terminal call step".to_string());
        };
        let term_eff_nonempty = terminal
            .get("effects")
            .and_then(DeclVal::as_array)
            .is_some_and(|a| !a.is_empty());
        if terminal.get("id").and_then(DeclVal::as_str) != Some(step_id)
            || terminal
                .get("call")
                .is_none_or(|v| matches!(v, DeclVal::Undefined))
            || terminal
                .get("math")
                .is_some_and(|v| !matches!(v, DeclVal::Undefined))
            || matches!(terminal.get("static"), Some(DeclVal::Bool(true)))
            || term_eff_nonempty
        {
            return Err("deferred callback must replace the terminal call step".to_string());
        }
        for step in &steps[..steps.len().saturating_sub(1)] {
            let Some(st) = step.as_object() else {
                return Err("deferred preparation must be read-only calls or math".to_string());
            };
            let has_math = st
                .get("math")
                .is_some_and(|v| !matches!(v, DeclVal::Undefined));
            if !has_math {
                let is_static = matches!(st.get("static"), Some(DeclVal::Bool(true)));
                let has_appr = st
                    .get("approval")
                    .is_some_and(|v| !matches!(v, DeclVal::Undefined));
                let has_eff = st
                    .get("effects")
                    .and_then(DeclVal::as_array)
                    .is_some_and(|a| !a.is_empty());
                if !is_static || has_appr || has_eff {
                    return Err("deferred preparation must be read-only calls or math".to_string());
                }
            }
        }
    }
    Ok(())
}

// ─── Declarative Execution Compiler & Settlement Capabilities ──────────────

#[derive(Debug, Clone, Default)]
pub struct DeclarativeExecutionOptions {
    pub math: Option<BoundRuntimeMath>,
    pub folded_static_call_results: Option<IndexMap<String, String>>,
    pub streamline_exact_clear_approval: bool,
    pub persistent_ensure_allowance: bool,
    pub elide_enclosing_flow_boundary_checks: bool,
    pub credit_runtime_rate: Option<(BigInt, BigInt)>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SettlementCapabilities {
    pub settle_output: bool,
    pub direct_output: bool,
    pub quote_output: bool,
    pub deferred_input: Option<String>,
    pub deferred_debt_input: bool,
}

fn execution_context(
    input: &IndexMap<String, DeclVal>,
    runtime: bool,
) -> IndexMap<String, DeclVal> {
    let mut out = IndexMap::new();
    for (k, v) in input {
        if matches!(k.as_str(), "amountIn" | "quotedAmountOut" | "exactEvidence") {
            continue;
        }
        if runtime && k == "minAmountOut" {
            continue;
        }
        out.insert(k.clone(), v.clone());
    }
    out
}

fn build_step_selection_env(
    input: &IndexMap<String, DeclVal>,
    include_min_amount_out: Option<BigInt>,
) -> IndexMap<String, DeclVal> {
    let settlement = input
        .get("settlement")
        .filter(|v| !matches!(v, DeclVal::Undefined));
    let settlement_kind = settlement
        .and_then(DeclVal::as_object)
        .and_then(|m| m.get("kind"))
        .and_then(DeclVal::as_str);
    let recipient = settlement
        .and_then(DeclVal::as_object)
        .and_then(|m| m.get("recipient"))
        .filter(|v| !matches!(v, DeclVal::Undefined | DeclVal::Null))
        .or_else(|| {
            input
                .get("recipient")
                .filter(|v| !matches!(v, DeclVal::Undefined | DeclVal::Null))
        })
        .or_else(|| input.get("executor"))
        .cloned()
        .unwrap_or(DeclVal::Undefined);
    let executor = input.get("executor").cloned().unwrap_or(DeclVal::Undefined);
    let mut env = execution_context(input, include_min_amount_out.is_none());
    env.insert("recipient".to_string(), recipient.clone());
    if let Some(min_out) = include_min_amount_out {
        env.insert("minAmountOut".to_string(), DeclVal::BigInt(min_out));
    }
    let direct_settlement = matches!(input.get("settlementRequested"), Some(DeclVal::Bool(true)))
        || settlement.is_some();
    let external_recipient =
        recipient.js_to_string().to_lowercase() != executor.js_to_string().to_lowercase();
    let deferred = settlement_kind == Some("deferred-input");
    env.insert(
        "directSettlement".to_string(),
        DeclVal::Bool(direct_settlement),
    );
    env.insert(
        "externalRecipient".to_string(),
        DeclVal::Bool(external_recipient),
    );
    env.insert("fundedSettlement".to_string(), DeclVal::Bool(!deferred));
    env.insert("deferredSettlement".to_string(), DeclVal::Bool(deferred));
    env
}

fn select_execution_steps(
    definition: &DeclVal,
    input: &IndexMap<String, DeclVal>,
    values: Option<&CompiledDeclarativeValues>,
) -> Result<DeclVal, String> {
    let Some(def_map) = definition.as_object() else {
        return Err(
            "TypeError: Cannot read properties of undefined (reading 'settlement')".to_string(),
        );
    };
    let mut def = def_map.clone();
    let env = build_step_selection_env(input, None);
    let settlement_val = def.get("settlement").ok_or_else(|| {
        "TypeError: Cannot read properties of undefined (reading 'directOutputWhen')".to_string()
    })?;
    if let Some(sm) = settlement_val.as_object()
        && let Some(dow) = sm
            .get("directOutputWhen")
            .filter(|v| !matches!(v, DeclVal::Undefined))
    {
        let mut new_sm = sm.clone();
        new_sm.shift_remove("directOutputWhen");
        let enabled = match dow {
            DeclVal::Bool(b) => DeclVal::Bool(*b),
            other => match values {
                Some(v) => v.evaluate(other, &env)?,
                None => DeclVal::Undefined,
            },
        };
        let (DeclVal::Bool(en), Some(DeclVal::Bool(cur_do))) =
            (enabled, new_sm.get("directOutput"))
        else {
            return Err("direct output condition must resolve to boolean".to_string());
        };
        new_sm.insert("directOutput".to_string(), DeclVal::Bool(*cur_do && en));
        def.insert("settlement".to_string(), DeclVal::Object(new_sm));
    }
    let version = def.get("version").and_then(parse_safe_int);
    if version != Some(2) {
        return Ok(DeclVal::Object(def));
    }
    let settlement_kind = input
        .get("settlement")
        .and_then(DeclVal::as_object)
        .and_then(|m| m.get("kind"))
        .and_then(DeclVal::as_str);
    if settlement_kind == Some("deferred-input")
        && let Some(fs_frame) = def
            .get("framedSettlement")
            .and_then(DeclVal::as_object)
            .and_then(|m| m.get("frame"))
            .filter(|v| v.is_truthy())
            .cloned()
    {
        let mut st = IndexMap::new();
        st.insert(
            "id".to_string(),
            DeclVal::String("settlementFrame".to_string()),
        );
        st.insert("frame".to_string(), fs_frame);
        def.insert(
            "steps".to_string(),
            DeclVal::Array(vec![DeclVal::Object(st)]),
        );
    }
    let Some(raw_steps) = def.get("steps").and_then(DeclVal::as_array) else {
        return Err("declared execution steps require a bounded list".to_string());
    };
    if raw_steps.len() > 64 {
        return Err("declared execution steps require a bounded list".to_string());
    }
    let needs_eval = raw_steps.iter().any(|st| {
        st.as_object().is_some_and(|m| {
            m.get("when")
                .is_some_and(|v| !matches!(v, DeclVal::Undefined))
                || m.get("op")
                    .is_some_and(|v| !matches!(v, DeclVal::Undefined))
        })
    });
    if !needs_eval {
        return Ok(DeclVal::Object(def));
    }
    let mut declarations = Vec::new();
    for step in raw_steps {
        let has_op = step
            .as_object()
            .and_then(|m| m.get("op"))
            .is_some_and(|v| !matches!(v, DeclVal::Undefined));
        if !has_op {
            declarations.push(step.clone());
        } else {
            let Some(v) = values else {
                return Err(
                    "execution step projection requires the common value evaluator".to_string(),
                );
            };
            let projected = v.evaluate(step, &env)?;
            let Some(arr) = projected.as_array() else {
                return Err("execution step projection must return a list".to_string());
            };
            declarations.extend(arr.iter().cloned());
        }
    }
    if declarations.len() > 64 {
        return Err("declared execution steps require a bounded list".to_string());
    }
    let mut selected_steps = Vec::new();
    for step in declarations {
        let Some(mut sm) = step.as_object().cloned() else {
            return Err("invalid execution step".to_string());
        };
        if let Some(when_val) = sm.shift_remove("when")
            && !matches!(when_val, DeclVal::Undefined)
        {
            let res = match when_val {
                DeclVal::Bool(b) => DeclVal::Bool(b),
                other => match values {
                    Some(v) => v.evaluate(&other, &env)?,
                    None => DeclVal::Undefined,
                },
            };
            let DeclVal::Bool(keep) = res else {
                return Err("execution step condition must resolve to boolean".to_string());
            };
            if !keep {
                continue;
            }
        }
        selected_steps.push(DeclVal::Object(sm));
    }
    let has_mutating = selected_steps.iter().any(|s| {
        s.as_object().is_some_and(|m| {
            m.get("frame")
                .is_some_and(|v| !matches!(v, DeclVal::Undefined))
                || (m
                    .get("call")
                    .is_some_and(|v| !matches!(v, DeclVal::Undefined))
                    && !matches!(m.get("static"), Some(DeclVal::Bool(true))))
        })
    });
    if settlement_kind != Some("quote-output") && !has_mutating {
        return Err("selected execution requires a state-changing step".to_string());
    }
    def.insert("steps".to_string(), DeclVal::Array(selected_steps));
    Ok(DeclVal::Object(def))
}

fn literal_callback_frame(frame: &DeclVal) -> bool {
    if matches!(frame, DeclVal::Undefined) {
        return false;
    }
    if let Some(s) = frame.as_str()
        && s.starts_with('$')
    {
        return false;
    }
    fn has_expr(v: &DeclVal) -> bool {
        match v {
            DeclVal::Object(m) => m.contains_key("op") || m.values().any(has_expr),
            DeclVal::Array(a) => a.iter().any(has_expr),
            _ => false,
        }
    }
    !has_expr(frame)
}

fn validate_settlement_declaration(definition: &DeclVal) -> Result<(), String> {
    let Some(def) = definition.as_object() else {
        return Err("TypeError: invalid execution definition".to_string());
    };
    let public_name = |v: &DeclVal| -> Result<(), String> {
        let s = assert_public_runtime_capture_name(v)?;
        if s.starts_with("quoteLocal") {
            return Err("reserved runtime capture".to_string());
        }
        Ok(())
    };
    let call_names = |call: &DeclVal| -> Result<(), String> {
        if let Some(save) = call
            .as_object()
            .and_then(|m| m.get("save"))
            .and_then(DeclVal::as_object)
        {
            for k in save.keys() {
                public_name(&DeclVal::String(k.clone()))?;
            }
        }
        Ok(())
    };
    let step_names = |step: &DeclVal| -> Result<(), String> {
        let Some(sm) = step.as_object() else {
            return Ok(());
        };
        if let Some(c) = sm.get("call") {
            call_names(c)?;
        }
        if let Some(outs) = sm
            .get("math")
            .and_then(DeclVal::as_object)
            .and_then(|m| m.get("outputs"))
            .and_then(DeclVal::as_object)
        {
            for v in outs.values() {
                public_name(v)?;
            }
        }
        if let Some(f) = sm.get("frame")
            && literal_callback_frame(f)
        {
            validate_declarative_callback_frame(f, 0)?;
        }
        Ok(())
    };
    if let Some(pf) = def.get("preflight").and_then(DeclVal::as_array) {
        for c in pf {
            call_names(c)?;
        }
    }
    let version = def.get("version").and_then(parse_safe_int);
    if version == Some(1) {
        if let Some(c) = def.get("call") {
            call_names(c)?;
        }
    } else {
        if let Some(steps) = def.get("steps").and_then(DeclVal::as_array) {
            for s in steps {
                step_names(s)?;
            }
        } else {
            return Err(
                "TypeError: Cannot read properties of undefined (reading 'forEach')".to_string(),
            );
        }
        if let Some(qsteps) = def
            .get("quoteOutput")
            .and_then(DeclVal::as_object)
            .and_then(|m| m.get("steps"))
            .and_then(DeclVal::as_array)
        {
            for s in qsteps {
                step_names(s)?;
            }
        }
    }
    let settlement_val = def.get("settlement").unwrap_or(&DeclVal::Undefined);
    let sm = check_allowed_keys(
        settlement_val,
        &["directOutput", "settleOutput"],
        "settlement",
    )?;
    let Some(DeclVal::Bool(direct_out)) = sm.get("directOutput") else {
        return Err("declared settlement capability".to_string());
    };
    if version == Some(2)
        && let Some(steps) = def.get("steps").and_then(DeclVal::as_array)
    {
        for step in steps {
            if let Some(f) = step.as_object().and_then(|m| m.get("frame"))
                && literal_callback_frame(f)
            {
                validate_declarative_callback_frame(f, 0)?;
            }
        }
    }
    if let Some(deliv) = sm
        .get("settleOutput")
        .filter(|v| !matches!(v, DeclVal::Undefined))
    {
        let dm = check_allowed_keys(deliv, &["version", "steps"], "debt delivery")?;
        let dsteps = dm.get("steps").and_then(DeclVal::as_array);
        if version != Some(2)
            || !direct_out
            || dm.get("version").and_then(parse_safe_int) != Some(1)
            || dsteps.is_none_or(|a| a.is_empty() || a.len() > 64)
        {
            return Err("invalid declared debt delivery".to_string());
        }
        for step in dsteps.unwrap_or(&[]) {
            let stm = check_allowed_keys(step, &["id", "call"], "debt delivery step")?;
            if stm.get("id").and_then(DeclVal::as_str).is_none()
                || stm.get("call").is_none_or(|v| !v.is_truthy())
            {
                return Err("debt delivery requires explicit calls".to_string());
            }
            step_names(step)?;
        }
    }
    if version == Some(2) {
        let steps = def.get("steps").and_then(DeclVal::as_array).unwrap_or(&[]);
        let fs = def
            .get("framedSettlement")
            .filter(|v| !matches!(v, DeclVal::Undefined));
        if fs.is_none() {
            fn needs_settlement(v: &DeclVal) -> bool {
                match v {
                    DeclVal::Object(m) => {
                        m.contains_key("continuation")
                            || m.contains_key("nativeBoundary")
                            || m.values().any(needs_settlement)
                    }
                    DeclVal::Array(a) => a.iter().any(needs_settlement),
                    _ => false,
                }
            }
            if steps.iter().any(|s| {
                s.as_object()
                    .and_then(|m| m.get("frame"))
                    .is_some_and(needs_settlement)
            }) {
                return Err(
                    "callback settlement operations require framedSettlement declaration"
                        .to_string(),
                );
            }
        } else if let Some(fs_val) = fs {
            let fsm = check_allowed_keys(
                fs_val,
                &[
                    "version",
                    "recipient",
                    "debtInput",
                    "expectedOutput",
                    "returnedWords",
                    "nativeBoundary",
                    "frame",
                ],
                "framed settlement",
            )?;
            let has_rw = fsm
                .get("returnedWords")
                .is_some_and(|v| !matches!(v, DeclVal::Undefined));
            if has_rw {
                let rw = check_allowed_keys(
                    &fsm["returnedWords"],
                    &["debt", "negativeOutput"],
                    "settlement returned words",
                )?;
                let debt_n = assert_public_runtime_capture_name(
                    rw.get("debt").unwrap_or(&DeclVal::Undefined),
                )?;
                let neg_n = assert_public_runtime_capture_name(
                    rw.get("negativeOutput").unwrap_or(&DeclVal::Undefined),
                )?;
                let has_qo = def
                    .get("quoteOutput")
                    .is_some_and(|v| !matches!(v, DeclVal::Undefined));
                let has_nb = fsm.get("nativeBoundary").is_some_and(|v| v.is_truthy());
                if debt_n == neg_n
                    || fsm.get("recipient").and_then(DeclVal::as_str) != Some("target")
                    || has_qo
                    || has_nb
                {
                    return Err("invalid signed-return settlement witness".to_string());
                }
            }
            let spec_frame = fsm
                .get("frame")
                .filter(|v| !matches!(v, DeclVal::Undefined));
            if let Some(sf) = spec_frame
                && literal_callback_frame(sf)
            {
                validate_declarative_callback_frame(sf, 0)?;
            }
            let term_frame = match spec_frame {
                Some(sf) => Some(sf),
                None => steps
                    .last()
                    .and_then(DeclVal::as_object)
                    .and_then(|m| m.get("frame")),
            };
            let has_eo = fsm
                .get("expectedOutput")
                .is_some_and(|v| !matches!(v, DeclVal::Undefined));
            let nb_ok = fsm
                .get("nativeBoundary")
                .is_none_or(|v| matches!(v, DeclVal::Undefined | DeclVal::Bool(true)));
            let has_deferred = def
                .get("deferred")
                .is_some_and(|v| !matches!(v, DeclVal::Undefined));
            let cb_steps = term_frame
                .and_then(DeclVal::as_object)
                .and_then(|m| m.get("callback"))
                .and_then(DeclVal::as_object)
                .and_then(|m| m.get("steps"))
                .and_then(DeclVal::as_array);
            let cont_count = cb_steps
                .map(|a| {
                    a.iter()
                        .filter(|s| {
                            s.as_object()
                                .and_then(|m| m.get("continuation"))
                                .is_some_and(|v| !matches!(v, DeclVal::Undefined))
                        })
                        .count()
                })
                .unwrap_or(0);
            let nested_frame = cb_steps.is_some_and(|a| {
                a.iter().any(|s| {
                    s.as_object()
                        .and_then(|m| m.get("frame"))
                        .is_some_and(|v| !matches!(v, DeclVal::Undefined))
                })
            });
            let bad_prefix = spec_frame.is_none()
                && steps[..steps.len().saturating_sub(1)].iter().any(|s| {
                    let Some(m) = s.as_object() else {
                        return true;
                    };
                    let has_math = m
                        .get("math")
                        .is_some_and(|v| !matches!(v, DeclVal::Undefined));
                    if has_math {
                        return false;
                    }
                    !matches!(m.get("static"), Some(DeclVal::Bool(true)))
                        || m.get("approval").is_some_and(|v| v.is_truthy())
                        || m.get("effects")
                            .and_then(DeclVal::as_array)
                            .is_some_and(|a| !a.is_empty())
                });
            if fsm.get("version").and_then(parse_safe_int) != Some(1)
                || !matches!(
                    fsm.get("recipient").and_then(DeclVal::as_str),
                    Some("executor" | "target")
                )
                || !matches!(fsm.get("debtInput"), Some(DeclVal::Bool(_)))
                || (has_eo == has_rw)
                || !nb_ok
                || has_deferred
                || term_frame.is_none()
                || cont_count != 1
                || nested_frame
                || bad_prefix
            {
                return Err(
                    "framed settlement requires one terminal callback with one continuation and read-only preparation".to_string(),
                );
            }
        }
        if let Some(d) = def
            .get("deferred")
            .filter(|v| !matches!(v, DeclVal::Undefined))
        {
            validate_declarative_deferred_definition(d, Some(steps))?;
        }
        if let Some(qo) = def
            .get("quoteOutput")
            .filter(|v| !matches!(v, DeclVal::Undefined))
        {
            validate_declarative_quote_output(qo)?;
        }
    }
    Ok(())
}

fn supports_framed_assets(
    def: &IndexMap<String, DeclVal>,
    input: &IndexMap<String, DeclVal>,
) -> Result<bool, String> {
    if def.get("version").and_then(parse_safe_int) != Some(2) {
        return Ok(false);
    }
    let Some(fs) = def.get("framedSettlement").and_then(DeclVal::as_object) else {
        return Ok(false);
    };
    let route = input.get("route").unwrap_or(&DeclVal::Undefined);
    if let Some(legacy) = execution_native_sides(route)? {
        let cb_steps = fs
            .get("frame")
            .or_else(|| {
                def.get("steps")
                    .and_then(DeclVal::as_array)
                    .and_then(|a| a.last())
                    .and_then(DeclVal::as_object)
                    .and_then(|m| m.get("frame"))
            })
            .and_then(DeclVal::as_object)
            .and_then(|m| m.get("callback"))
            .and_then(DeclVal::as_object)
            .and_then(|m| m.get("steps"))
            .and_then(DeclVal::as_array);
        let expected_kind = if legacy.input {
            "unwrap-payment"
        } else {
            "wrap-output"
        };
        let nb_count = cb_steps
            .map(|a| {
                a.iter()
                    .filter(|s| {
                        s.as_object()
                            .and_then(|m| m.get("nativeBoundary"))
                            .and_then(DeclVal::as_object)
                            .and_then(|nb| nb.get("kind"))
                            .and_then(DeclVal::as_str)
                            == Some(expected_kind)
                    })
                    .count()
            })
            .unwrap_or(0);
        return Ok(
            matches!(fs.get("nativeBoundary"), Some(DeclVal::Bool(true)))
                && (!legacy.input
                    || fs.get("recipient").and_then(DeclVal::as_str) == Some("executor"))
                && nb_count == 1,
        );
    }
    let direct = direct_native_sides(route)?;
    Ok(!direct.is_some_and(|d| d.input)
        || fs.get("recipient").and_then(DeclVal::as_str) == Some("executor"))
}

fn supports_quote_assets(
    def: &IndexMap<String, DeclVal>,
    input: &IndexMap<String, DeclVal>,
) -> Result<bool, String> {
    let route = input.get("route").unwrap_or(&DeclVal::Undefined);
    if execution_native_sides(route)?.is_none() {
        return Ok(true);
    }
    Ok(def.get("version").and_then(parse_safe_int) == Some(2)
        && def
            .get("quoteOutput")
            .and_then(DeclVal::as_object)
            .and_then(|m| m.get("nativeBoundary"))
            == Some(&DeclVal::Bool(true)))
}

pub fn supports_declarative_settlement(
    definition: &DeclVal,
    input: &IndexMap<String, DeclVal>,
    values: Option<&CompiledDeclarativeValues>,
) -> Result<bool, String> {
    let selected = select_execution_steps(definition, input, values)?;
    validate_settlement_declaration(&selected)?;
    let def = selected
        .as_object()
        .ok_or_else(|| "invalid execution definition".to_string())?;
    let Some(req) = input
        .get("settlement")
        .filter(|v| !matches!(v, DeclVal::Undefined | DeclVal::Null))
    else {
        return Ok(true);
    };
    let req_m = req
        .as_object()
        .ok_or_else(|| "invalid settlement request".to_string())?;
    let kind = req_m.get("kind").and_then(DeclVal::as_str).unwrap_or("");
    let route = input.get("route").unwrap_or(&DeclVal::Undefined);
    let native = direct_native_sides(route)?;
    let version = def.get("version").and_then(parse_safe_int);
    let sm = def
        .get("settlement")
        .and_then(DeclVal::as_object)
        .ok_or_else(|| "invalid declared settlement".to_string())?;
    if kind == "settle-output" {
        return Ok(version == Some(2)
            && sm
                .get("settleOutput")
                .is_some_and(|v| !matches!(v, DeclVal::Undefined))
            && native.is_none());
    }
    if kind == "quote-output" {
        return Ok(version == Some(2)
            && def
                .get("quoteOutput")
                .is_some_and(|v| !matches!(v, DeclVal::Undefined))
            && supports_quote_assets(def, input)?);
    }
    if kind == "direct-output" {
        let direct_out = matches!(sm.get("directOutput"), Some(DeclVal::Bool(true)));
        let has_qo = version == Some(2)
            && def
                .get("quoteOutput")
                .is_some_and(|v| !matches!(v, DeclVal::Undefined));
        let native_out = native.is_some_and(|n| n.output);
        let recip_ok = if native_out {
            let r = req_m
                .get("recipient")
                .and_then(DeclVal::as_str)
                .unwrap_or("");
            let ex = input
                .get("executor")
                .and_then(DeclVal::as_str)
                .unwrap_or("");
            fast_same_address(r, ex)?
        } else {
            true
        };
        return Ok(direct_out && (!has_qo || supports_quote_assets(def, input)?) && recip_ok);
    }
    if kind == "deferred-input"
        && version == Some(2)
        && let Some(fs) = def.get("framedSettlement").and_then(DeclVal::as_object)
    {
        let pay_in = req_m
            .get("paymentInput")
            .filter(|v| !matches!(v, DeclVal::Undefined));
        let debt_ok = pay_in.is_none()
            || (pay_in.and_then(DeclVal::as_str) == Some("debt")
                && matches!(fs.get("debtInput"), Some(DeclVal::Bool(true))));
        return Ok(supports_framed_assets(def, input)? && debt_ok);
    }
    if kind == "deferred-input"
        && version == Some(2)
        && def
            .get("deferred")
            .is_some_and(|v| !matches!(v, DeclVal::Undefined))
    {
        if native.is_some()
            || req_m
                .get("paymentInput")
                .is_some_and(|v| !matches!(v, DeclVal::Undefined))
        {
            return Ok(false);
        }
        let recip = req_m
            .get("recipient")
            .and_then(DeclVal::as_str)
            .or_else(|| input.get("recipient").and_then(DeclVal::as_str))
            .or_else(|| input.get("executor").and_then(DeclVal::as_str))
            .unwrap_or("");
        let ex = input
            .get("executor")
            .and_then(DeclVal::as_str)
            .unwrap_or("");
        return fast_same_address(recip, ex);
    }
    Ok(false)
}

pub fn declarative_settlement_capabilities(
    definition: &DeclVal,
    input: &IndexMap<String, DeclVal>,
    values: Option<&CompiledDeclarativeValues>,
) -> Result<SettlementCapabilities, String> {
    let selected = select_execution_steps(definition, input, values)?;
    validate_settlement_declaration(&selected)?;
    let def = selected
        .as_object()
        .ok_or_else(|| "invalid execution definition".to_string())?;
    let route = input.get("route").unwrap_or(&DeclVal::Undefined);
    let native = direct_native_sides(route)?;
    let legacy = execution_native_sides(route)?;
    let version = def.get("version").and_then(parse_safe_int);
    let sm = def
        .get("settlement")
        .and_then(DeclVal::as_object)
        .ok_or_else(|| "invalid declared settlement".to_string())?;

    let settle_output = version == Some(2)
        && sm
            .get("settleOutput")
            .is_some_and(|v| !matches!(v, DeclVal::Undefined))
        && native.is_none();

    let has_qo = version == Some(2)
        && def
            .get("quoteOutput")
            .is_some_and(|v| !matches!(v, DeclVal::Undefined));
    let qo_nb = def
        .get("quoteOutput")
        .and_then(DeclVal::as_object)
        .and_then(|m| m.get("nativeBoundary"))
        == Some(&DeclVal::Bool(true));
    let supports_qo = supports_quote_assets(def, input)?;
    let direct_output = matches!(sm.get("directOutput"), Some(DeclVal::Bool(true)))
        && (!legacy.is_some_and(|l| l.output) || (version == Some(2) && qo_nb))
        && (!has_qo || supports_qo);
    let quote_output = has_qo && supports_qo;

    let mut deferred_input = None;
    let mut deferred_debt_input = false;
    if version == Some(2)
        && let Some(fs) = def.get("framedSettlement").and_then(DeclVal::as_object)
        && supports_framed_assets(def, input)?
    {
        let addr_raw = if fs.get("recipient").and_then(DeclVal::as_str) == Some("executor") {
            input
                .get("executor")
                .and_then(DeclVal::as_str)
                .unwrap_or("")
        } else {
            route
                .as_object()
                .and_then(|m| m.get("target"))
                .and_then(DeclVal::as_str)
                .unwrap_or("")
        };
        deferred_input = Some(checksum_address(addr_raw)?);
        deferred_debt_input = matches!(fs.get("debtInput"), Some(DeclVal::Bool(true)));
    }
    if version == Some(2)
        && def
            .get("deferred")
            .is_some_and(|v| !matches!(v, DeclVal::Undefined))
        && native.is_none()
    {
        let ex = input
            .get("executor")
            .and_then(DeclVal::as_str)
            .unwrap_or("");
        deferred_input = Some(checksum_address(ex)?);
    }

    Ok(SettlementCapabilities {
        settle_output,
        direct_output,
        quote_output,
        deferred_input,
        deferred_debt_input,
    })
}

pub fn declarative_input_mode(
    definition: &DeclVal,
    input: &IndexMap<String, DeclVal>,
    values: &CompiledDeclarativeValues,
) -> Result<Option<&'static str>, String> {
    let Some(def) = definition.as_object() else {
        return Ok(None);
    };
    if def.get("version").and_then(parse_safe_int) != Some(2) {
        return Ok(None);
    }
    let env = build_step_selection_env(input, Some(BigInt::from(1u8)));
    let effects = resolve_effects(def, &|e| values.evaluate(e, &env))?;
    let debits: Vec<&DeclVal> = effects
        .iter()
        .filter(|e| {
            e.as_object()
                .and_then(|m| m.get("kind"))
                .and_then(DeclVal::as_str)
                == Some("debit")
        })
        .collect();
    if debits.len() != 1 {
        return Ok(None);
    }
    let dm = debits[0]
        .as_object()
        .ok_or_else(|| "invalid asset effect".to_string())?;
    let eq_amt = dm
        .get("equals")
        .and_then(DeclVal::as_object)
        .and_then(|m| m.get("runtime"))
        .and_then(DeclVal::as_str)
        == Some("amountIn");
    let max_amt = dm
        .get("maximum")
        .and_then(DeclVal::as_object)
        .and_then(|m| m.get("runtime"))
        .and_then(DeclVal::as_str)
        == Some("amountIn");
    if !eq_amt && max_amt {
        Ok(Some("maximum"))
    } else {
        Ok(None)
    }
}

fn resolve_effects(
    def: &IndexMap<String, DeclVal>,
    resolve: &dyn Fn(&DeclVal) -> Result<DeclVal, String>,
) -> Result<Vec<DeclVal>, String> {
    let Some(raw_effects) = def.get("effects").and_then(DeclVal::as_array) else {
        return Err("declared effects must be a bounded array".to_string());
    };
    if raw_effects.len() > 64 {
        return Err("declared effects must be a bounded array".to_string());
    }
    let version = def.get("version").and_then(parse_safe_int);
    let mut effects = Vec::new();
    for effect in raw_effects {
        let value = resolve(effect)?;
        let is_op = effect
            .as_object()
            .and_then(|m| m.get("op"))
            .is_some_and(|v| !matches!(v, DeclVal::Undefined));
        if version == Some(2) && is_op {
            let Some(arr) = value.as_array() else {
                return Err("effect projection must return a list".to_string());
            };
            effects.extend(arr.iter().cloned());
        } else {
            effects.push(value);
        }
    }
    if effects.len() > 64 {
        return Err("declared effects must be a bounded array".to_string());
    }
    let mut out = Vec::new();
    for eff in effects {
        let Some(m) = eff.as_object() else {
            return Err("invalid asset effect".to_string());
        };
        let keep = match m.get("when") {
            None | Some(DeclVal::Undefined) => true,
            Some(w) => w.is_truthy(),
        };
        if keep {
            out.push(eff);
        }
    }
    Ok(out)
}

fn scan_private_and_quote_references(v: &DeclVal) -> Result<bool, String> {
    if is_runtime_ref(v)
        && let Some(rname) = v
            .as_object()
            .and_then(|m| m.get("runtime"))
            .and_then(DeclVal::as_str)
    {
        if rname.starts_with("quoteLocal") {
            return Err("private quote capture requires an explicit export".to_string());
        }
        if rname.starts_with("guard") {
            return Err("private conservation capture is compiler-owned".to_string());
        }
    }
    let mut has_quote = v.as_object().is_some_and(|m| m.contains_key("quoteOutput"));
    match v {
        DeclVal::Array(arr) => {
            for item in arr {
                if scan_private_and_quote_references(item)? {
                    has_quote = true;
                }
            }
        }
        DeclVal::Object(map) => {
            for item in map.values() {
                if scan_private_and_quote_references(item)? {
                    has_quote = true;
                }
            }
        }
        _ => {}
    }
    Ok(has_quote)
}

fn reject_quoted_amounts(v: &DeclVal) -> Result<(), String> {
    match v {
        DeclVal::String(s) => {
            for pfx in ["$amountIn", "$quotedAmountOut", "$exactEvidence"] {
                if s == pfx || s.strip_prefix(pfx).is_some_and(|r| r.starts_with('.')) {
                    return Err(
                        "execution declarations must use invocation-local runtime amounts"
                            .to_string(),
                    );
                }
            }
        }
        DeclVal::Array(arr) => {
            for item in arr {
                reject_quoted_amounts(item)?;
            }
        }
        DeclVal::Object(map) => {
            for item in map.values() {
                reject_quoted_amounts(item)?;
            }
        }
        _ => {}
    }
    Ok(())
}

pub fn assert_declarative_execution_source(source: &DeclVal) -> Result<(), String> {
    let Some(m) = source.as_object() else {
        return Err("declared execution requires canonical source".to_string());
    };
    let num_ok = m
        .get("number")
        .and_then(parse_safe_int)
        .is_some_and(|n| n >= 0);
    let gen_ok = m
        .get("generation")
        .and_then(parse_safe_int)
        .is_some_and(|g| g >= 0);
    let hash_ok = m.get("hash").and_then(DeclVal::as_str).is_some_and(|h| {
        h.len() == 66 && h.starts_with("0x") && h[2..].bytes().all(|b| b.is_ascii_hexdigit())
    });
    if !num_ok || !gen_ok || !hash_ok {
        return Err("declared execution requires canonical source".to_string());
    }
    Ok(())
}

// ─── Execution IR Operations ───────────────────────────────────────────────

#[derive(Debug, Clone)]
struct IrCheck {
    left: DeclVal,
    operator: String,
    right: DeclVal,
}

#[derive(Debug, Clone)]
enum SaveSlot {
    Word(usize),
    ArrayElem { array_index: usize, length: usize },
}

#[derive(Debug, Clone)]
struct IrCall {
    target: String,
    signature: String,
    args: Vec<DeclVal>,
    save: IndexMap<String, SaveSlot>,
    checks: Vec<IrCheck>,
    value: Option<DeclVal>,
}

#[derive(Debug, Clone)]
struct IrConstraint {
    actual: String,
    operator: String,
    value: DeclVal,
}

#[derive(Debug, Clone)]
struct IrFramedSettlement {
    payment_amount: BigInt,
    payment_program: Vec<u8>,
    payment_input_debt: bool,
    executor: String,
    token_in: String,
    token_out: String,
    recipient: String,
    minimum: BigInt,
    full_input: bool,
    expected_output: Option<DeclVal>,
    returned_words: Option<(String, String)>,
    constraints: Vec<IrConstraint>,
    native: Option<NativeSides>,
}

#[derive(Debug, Clone)]
enum IrOp {
    Seed {
        name: String,
        value: DeclVal,
    },
    Argument {
        name: String,
        index: i64,
        ty: String,
        encoding: String,
    },
    Math {
        name: String,
        op: RuntimeMathOp,
        left: DeclVal,
        right: DeclVal,
    },
    Call {
        call: IrCall,
        is_static: bool,
        error_signature: Option<String>,
    },
    Frame {
        spec: DeclVal,
        math: Option<BoundRuntimeMath>,
        depth: usize,
        settlement: Option<IrFramedSettlement>,
    },
    Callback {
        spec: DeclVal,
        executor: String,
        route: DeclVal,
        payment_amount: BigInt,
        payment_program: Vec<u8>,
        payment_input_debt: bool,
        full_input: bool,
    },
    Continuation {
        debt: DeclVal,
        output: DeclVal,
        context: IrFramedSettlement,
        after: bool,
    },
    NativeOpen {
        context: IrFramedSettlement,
    },
    NativeBoundary {
        kind: String,
        debt: Option<DeclVal>,
    },
    NativeClose,
    Check(IrCheck),
    Capture {
        name: String,
        token: Option<String>,
        account: Option<String>,
        supply: bool,
        native: bool,
    },
    Difference {
        name: String,
        left: String,
        right: String,
    },
    Result(DeclVal),
    Allowance {
        token: String,
        spender: String,
    },
    GuardedProgram {
        executor: String,
        bytes: Vec<u8>,
        amount: Option<DeclVal>,
    },
}

fn parse_ir_check(v: &DeclVal) -> Result<IrCheck, String> {
    let m = check_allowed_keys(v, &["left", "operator", "right"], "check")?;
    Ok(IrCheck {
        left: m.get("left").cloned().unwrap_or(DeclVal::Undefined),
        operator: m
            .get("operator")
            .and_then(DeclVal::as_str)
            .unwrap_or("")
            .to_string(),
        right: m.get("right").cloned().unwrap_or(DeclVal::Undefined),
    })
}

fn assert_folded_check(chk: &IrCheck) -> Result<(), String> {
    let left = parse_uint_val(&chk.left)?;
    let right = parse_uint_val(&chk.right)?;
    match chk.operator.as_str() {
        "eq" => {
            if left != right {
                return Err("folded static check failed".to_string());
            }
        }
        "gte" => {
            if left < right {
                return Err("folded static check failed".to_string());
            }
        }
        _ => return Err("unknown declared runtime comparison".to_string()),
    }
    Ok(())
}

fn parse_ir_call(v: &DeclVal, allow_value: bool) -> Result<IrCall, String> {
    let allowed: &[&str] = if allow_value {
        &[
            "target",
            "signature",
            "args",
            "save",
            "checks",
            "when",
            "value",
        ]
    } else {
        &["target", "signature", "args", "save", "checks", "when"]
    };
    let m = check_allowed_keys(v, allowed, "call")?;
    let target = m
        .get("target")
        .and_then(DeclVal::as_str)
        .ok_or_else(|| "invalid declared call".to_string())?
        .to_string();
    let signature = m
        .get("signature")
        .and_then(DeclVal::as_str)
        .ok_or_else(|| "invalid declared call".to_string())?
        .to_string();
    let args = m
        .get("args")
        .and_then(DeclVal::as_array)
        .ok_or_else(|| "declared call arguments".to_string())?
        .to_vec();
    let mut save = IndexMap::new();
    if let Some(sv) = m.get("save").filter(|v| !matches!(v, DeclVal::Undefined)) {
        let sm = sv
            .as_object()
            .ok_or_else(|| "invalid declared call save".to_string())?;
        for (k, slot_v) in sm {
            if let Some(idx) = parse_safe_int(slot_v) {
                if idx < 0 {
                    return Err("declared return word".to_string());
                }
                save.insert(k.clone(), SaveSlot::Word(idx as usize));
            } else {
                let am =
                    check_allowed_keys(slot_v, &["arrayIndex", "length"], "array return capture")?;
                let ai = parse_safe_int(am.get("arrayIndex").unwrap_or(&DeclVal::Undefined))
                    .ok_or_else(|| {
                        "array return capture requires one bounded scalar array".to_string()
                    })?;
                let len = parse_safe_int(am.get("length").unwrap_or(&DeclVal::Undefined))
                    .ok_or_else(|| {
                        "array return capture requires one bounded scalar array".to_string()
                    })?;
                if ai < 0 || len < 0 {
                    return Err(
                        "array return capture requires one bounded scalar array".to_string()
                    );
                }
                save.insert(
                    k.clone(),
                    SaveSlot::ArrayElem {
                        array_index: ai as usize,
                        length: len as usize,
                    },
                );
            }
        }
    }
    let mut checks = Vec::new();
    if let Some(cv) = m.get("checks").filter(|v| !matches!(v, DeclVal::Undefined)) {
        let arr = cv
            .as_array()
            .ok_or_else(|| "invalid declared call checks".to_string())?;
        for c in arr {
            checks.push(parse_ir_check(c)?);
        }
    }
    let value = m
        .get("value")
        .filter(|v| !matches!(v, DeclVal::Undefined))
        .cloned();
    Ok(IrCall {
        target,
        signature,
        args,
        save,
        checks,
        value,
    })
}

fn substitute_folded(v: &DeclVal, folded: &IndexMap<String, BigInt>) -> DeclVal {
    if folded.is_empty() {
        return v.clone();
    }
    if is_runtime_ref(v) {
        if let Some(m) = v.as_object()
            && m.len() == 1
            && let Some(rname) = m.get("runtime").and_then(DeclVal::as_str)
            && let Some(c) = folded.get(rname)
        {
            return DeclVal::BigInt(c.clone());
        }
        return v.clone();
    }
    match v {
        DeclVal::Array(arr) => {
            DeclVal::Array(arr.iter().map(|x| substitute_folded(x, folded)).collect())
        }
        DeclVal::Object(map) => {
            let mut out = IndexMap::with_capacity(map.len());
            for (k, item) in map {
                out.insert(k.clone(), substitute_folded(item, folded));
            }
            DeclVal::Object(out)
        }
        other => other.clone(),
    }
}

struct BuiltQuoteOps {
    ops: Vec<IrOp>,
    result: DeclVal,
    exports: IndexMap<String, DeclVal>,
}

fn build_quote_operations(
    definition: &DeclVal,
    resolved: &dyn Fn(&DeclVal) -> Result<DeclVal, String>,
    options: &DeclarativeExecutionOptions,
) -> Result<BuiltQuoteOps, String> {
    validate_declarative_quote_output(definition)?;
    let def = definition
        .as_object()
        .ok_or_else(|| "invalid declared quote output".to_string())?;
    let mut ops = Vec::new();
    let mut provenance: IndexMap<String, (bool, bool)> = IndexMap::new();
    provenance.insert("amountIn".to_string(), (false, true));
    let qname = |s: &str| -> String {
        if s == "amountIn" {
            s.to_string()
        } else {
            format!("quoteLocal{s}")
        }
    };
    fn check_refs(
        val: &DeclVal,
        prov: &IndexMap<String, (bool, bool)>,
    ) -> Result<(bool, bool), String> {
        if is_runtime_ref(val) {
            let m = check_allowed_keys(val, &["runtime"], "quote runtime reference")?;
            let r = m.get("runtime").and_then(DeclVal::as_str).unwrap_or("");
            let origin = prov
                .get(r)
                .ok_or_else(|| format!("unknown quote runtime capture {r}"))?;
            return Ok(*origin);
        }
        let mut read = false;
        let mut inp = false;
        match val {
            DeclVal::Array(a) => {
                for item in a {
                    let (r, i) = check_refs(item, prov)?;
                    read |= r;
                    inp |= i;
                }
            }
            DeclVal::Object(m) => {
                for item in m.values() {
                    let (r, i) = check_refs(item, prov)?;
                    read |= r;
                    inp |= i;
                }
            }
            _ => {}
        }
        Ok((read, inp))
    }
    fn rename_val(val: &DeclVal) -> DeclVal {
        if is_runtime_ref(val)
            && let Some(r) = val
                .as_object()
                .and_then(|m| m.get("runtime"))
                .and_then(DeclVal::as_str)
        {
            return make_runtime_ref(
                if r == "amountIn" {
                    r.to_string()
                } else {
                    format!("quoteLocal{r}")
                }
                .as_str(),
            );
        }
        match val {
            DeclVal::Array(a) => DeclVal::Array(a.iter().map(rename_val).collect()),
            DeclVal::Object(m) => {
                let mut out = IndexMap::with_capacity(m.len());
                for (k, item) in m {
                    out.insert(k.clone(), rename_val(item));
                }
                DeclVal::Object(out)
            }
            other => other.clone(),
        }
    }

    let steps = def["steps"]
        .as_array()
        .ok_or_else(|| "declared quote output steps".to_string())?;
    for step in steps {
        let sm = step
            .as_object()
            .ok_or_else(|| "invalid declared quote output step".to_string())?;
        if let Some(call_raw) = sm.get("call").filter(|v| !matches!(v, DeclVal::Undefined)) {
            let call_res = resolved(call_raw)?;
            let cm = check_allowed_keys(
                &call_res,
                &["target", "signature", "args", "save", "checks"],
                "quote output call",
            )?;
            let target = cm
                .get("target")
                .and_then(DeclVal::as_str)
                .ok_or_else(|| "declared quote output call shape".to_string())?
                .to_string();
            let signature = cm
                .get("signature")
                .and_then(DeclVal::as_str)
                .ok_or_else(|| "declared quote output call shape".to_string())?
                .to_string();
            let args = cm
                .get("args")
                .and_then(DeclVal::as_array)
                .ok_or_else(|| "declared quote output call shape".to_string())?;
            let (_, has_input) = check_refs(&cm["args"], &provenance)?;
            let mut renamed_save = IndexMap::new();
            if let Some(sv) = cm
                .get("save")
                .filter(|v| !matches!(v, DeclVal::Undefined))
                .and_then(DeclVal::as_object)
            {
                for (cap, idx_v) in sv {
                    if !is_ident(cap) || is_forbidden(cap) || provenance.contains_key(cap) {
                        return Err("duplicate or invalid quote runtime capture".to_string());
                    }
                    provenance.insert(cap.to_string(), (true, has_input));
                    let idx = parse_safe_int(idx_v)
                        .ok_or_else(|| "quote output return index".to_string())?;
                    renamed_save.insert(qname(cap), SaveSlot::Word(idx as usize));
                }
            }
            let renamed_args = args.iter().map(rename_val).collect();
            let is_static = matches!(sm.get("static"), Some(DeclVal::Bool(true)));
            let error_signature = sm
                .get("errorSignature")
                .and_then(DeclVal::as_str)
                .map(|s| s.to_string());
            ops.push(IrOp::Call {
                call: IrCall {
                    target,
                    signature,
                    args: renamed_args,
                    save: renamed_save,
                    checks: Vec::new(),
                    value: None,
                },
                is_static,
                error_signature,
            });
            if let Some(chk_v) = cm
                .get("checks")
                .filter(|v| !matches!(v, DeclVal::Undefined))
            {
                let Some(arr) = chk_v.as_array() else {
                    return Err("quote output checks must be an array".to_string());
                };
                for item in arr {
                    check_refs(item, &provenance)?;
                    ops.push(IrOp::Check(parse_ir_check(&rename_val(item))?));
                }
            }
        } else {
            let Some(math_reg) = &options.math else {
                return Err("runtime math module is undefined".to_string());
            };
            let math_res = resolved(&sm["math"])?;
            let mm = math_res
                .as_object()
                .ok_or_else(|| "declared quote output math shape".to_string())?;
            let model = mm
                .get("model")
                .and_then(DeclVal::as_str)
                .ok_or_else(|| "declared quote output math shape".to_string())?;
            let raw_inputs = mm
                .get("inputs")
                .and_then(DeclVal::as_object)
                .ok_or_else(|| "declared quote output math shape".to_string())?;
            let mut bindings = IndexMap::new();
            for (k, v) in raw_inputs {
                bindings.insert(
                    k.clone(),
                    if is_runtime_ref(v) {
                        v.clone()
                    } else {
                        DeclVal::BigInt(parse_uint_val(v)?)
                    },
                );
            }
            let raw_outputs = mm
                .get("outputs")
                .and_then(DeclVal::as_object)
                .ok_or_else(|| "declared quote output math shape".to_string())?;
            let mut output_names = IndexMap::new();
            for (k, v) in raw_outputs {
                output_names.insert(
                    k.clone(),
                    v.as_str()
                        .ok_or_else(|| "declared quote output math shape".to_string())?
                        .to_string(),
                );
            }
            let sid = sm.get("id").and_then(DeclVal::as_str).unwrap_or("");
            let expanded =
                math_reg.expand(model, &bindings, &output_names, &format!("Quote{sid}Math"))?;
            for op in expanded {
                if !op.op.is_quote_allowed() {
                    return Err("quote output arithmetic operation".to_string());
                }
                let (r1, i1) = check_refs(&op.left, &provenance)?;
                let (r2, i2) = check_refs(&op.right, &provenance)?;
                if !is_ident(&op.name)
                    || is_forbidden(&op.name)
                    || provenance.contains_key(&op.name)
                {
                    return Err("duplicate or invalid quote runtime capture".to_string());
                }
                provenance.insert(op.name.clone(), (r1 || r2, i1 || i2));
                ops.push(IrOp::Math {
                    name: qname(&op.name),
                    op: op.op,
                    left: rename_val(&op.left),
                    right: rename_val(&op.right),
                });
            }
            if let Some(chk_v) = mm
                .get("checks")
                .filter(|v| !matches!(v, DeclVal::Undefined))
            {
                let Some(arr) = chk_v.as_array() else {
                    return Err("quote output checks must be an array".to_string());
                };
                for item in arr {
                    check_refs(item, &provenance)?;
                    ops.push(IrOp::Check(parse_ir_check(&rename_val(item))?));
                }
            }
        }
    }
    let res_val = &def["result"];
    let (read, inp) = check_refs(res_val, &provenance)?;
    if !read || !inp {
        return Err("quote output must derive from chain reads and actual input".to_string());
    }
    let res_name = res_val
        .as_object()
        .and_then(|m| m.get("runtime"))
        .and_then(DeclVal::as_str)
        .unwrap_or("");
    let result_ref = make_runtime_ref(&qname(res_name));
    ops.push(IrOp::Check(IrCheck {
        left: result_ref.clone(),
        operator: "gte".to_string(),
        right: DeclVal::BigInt(BigInt::from(1u8)),
    }));
    let mut exports = IndexMap::new();
    if let Some(em) = def.get("exports").and_then(DeclVal::as_object) {
        for (k, v) in em {
            let r = v
                .as_object()
                .and_then(|m| m.get("runtime"))
                .and_then(DeclVal::as_str)
                .unwrap_or("");
            exports.insert(k.clone(), make_runtime_ref(&qname(r)));
        }
    }
    Ok(BuiltQuoteOps {
        ops,
        result: result_ref,
        exports,
    })
}

pub fn build_declarative_execution_program(
    definition: &DeclVal,
    input: &IndexMap<String, DeclVal>,
    values: &CompiledDeclarativeValues,
    options: &DeclarativeExecutionOptions,
) -> Result<RuntimeAmountProgram, String> {
    let raw_def = check_allowed_keys(
        definition,
        &[
            "version",
            "settlement",
            "protectedAddresses",
            "allowZeroMinimum",
            "contextChecks",
            "requireCanonicalSource",
            "rejectRuntimeEvidence",
            "preflight",
            "envelopes",
            "approval",
            "call",
            "steps",
            "deferred",
            "framedSettlement",
            "quoteOutput",
            "effects",
        ],
        "execution definition",
    )?;
    if let Some(azm) = raw_def.get("allowZeroMinimum")
        && !matches!(azm, DeclVal::Undefined | DeclVal::Bool(true))
    {
        return Err("invalid declared minimum-output policy".to_string());
    }
    let raw_ver = raw_def.get("version").and_then(parse_safe_int);
    if !matches!(raw_ver, Some(1 | 2)) {
        return Err("unsupported declared execution version".to_string());
    }
    let ver = raw_ver.unwrap_or(1);
    if (ver == 1
        && (raw_def.contains_key("steps")
            || raw_def.contains_key("deferred")
            || raw_def.contains_key("framedSettlement")
            || raw_def.contains_key("quoteOutput")))
        || (ver == 2 && (raw_def.contains_key("call") || raw_def.contains_key("approval")))
    {
        return Err("mixed execution versions".to_string());
    }
    reject_quoted_amounts(definition)?;
    let mut pub_def = raw_def.clone();
    pub_def.shift_remove("quoteOutput");
    let _ = scan_private_and_quote_references(&DeclVal::Object(pub_def))?;

    let selected_val = select_execution_steps(definition, input, Some(values))?;
    let mut def = selected_val
        .as_object()
        .ok_or_else(|| "invalid execution definition".to_string())?
        .clone();
    let request = input
        .get("settlement")
        .filter(|v| !matches!(v, DeclVal::Undefined | DeclVal::Null));
    let req_kind = request
        .and_then(DeclVal::as_object)
        .and_then(|m| m.get("kind"))
        .and_then(DeclVal::as_str);
    if ver == 2 {
        let steps_len = def
            .get("steps")
            .and_then(DeclVal::as_array)
            .map(|a| a.len());
        if steps_len.is_none() || (steps_len == Some(0) && req_kind != Some("quote-output")) {
            return Err("declared execution steps must be nonempty".to_string());
        }
    }
    let sm = check_allowed_keys(
        def.get("settlement").unwrap_or(&DeclVal::Undefined),
        &["directOutput", "settleOutput"],
        "settlement",
    )?;
    if !matches!(sm.get("directOutput"), Some(DeclVal::Bool(_))) {
        return Err("declared settlement capability".to_string());
    }
    if !supports_declarative_settlement(&DeclVal::Object(def.clone()), input, None)? {
        return Err("unsupported declared settlement request".to_string());
    }
    let deferred = req_kind == Some("deferred-input");
    let debt_delivery = req_kind == Some("settle-output");
    let mut fixed_settlement_input: Option<BigInt> = None;
    if debt_delivery {
        let req_amt = request
            .and_then(DeclVal::as_object)
            .and_then(|m| m.get("amountIn"));
        let settle_out = def
            .get("settlement")
            .and_then(DeclVal::as_object)
            .and_then(|m| m.get("settleOutput"))
            .and_then(DeclVal::as_object);
        let Some(DeclVal::BigInt(amt)) = req_amt else {
            return Err("invalid fixed input for debt delivery".to_string());
        };
        if ver != 2 || settle_out.is_none() || amt <= &BigInt::from(0u8) || amt > &max_u256() {
            return Err("invalid fixed input for debt delivery".to_string());
        }
        fixed_settlement_input = Some(amt.clone());
        let new_steps = settle_out
            .and_then(|m| m.get("steps"))
            .cloned()
            .unwrap_or(DeclVal::Array(vec![]));
        def.insert("steps".to_string(), new_steps);
        def.shift_remove("quoteOutput");
        def.shift_remove("deferred");
        def.shift_remove("framedSettlement");
        let mut new_s = IndexMap::new();
        new_s.insert("directOutput".to_string(), DeclVal::Bool(true));
        def.insert("settlement".to_string(), DeclVal::Object(new_s));
    }
    let min_amount_out = match input.get("minAmountOut") {
        None | Some(DeclVal::Undefined) => BigInt::from(1u8),
        Some(v) => parse_uint_val(v)?,
    };
    let env = build_step_selection_env(input, Some(min_amount_out.clone()));
    let external_recipient = matches!(env.get("externalRecipient"), Some(DeclVal::Bool(true)));

    if let Some(ccs) = def.get("contextChecks").and_then(DeclVal::as_array) {
        for chk in ccs {
            let cm = check_allowed_keys(chk, &["condition", "error"], "execution context check")?;
            let cond = values.evaluate(cm.get("condition").unwrap_or(&DeclVal::Undefined), &env)?;
            if cond != DeclVal::Bool(true) {
                let err_msg = cm
                    .get("error")
                    .and_then(DeclVal::as_str)
                    .unwrap_or("context check failed");
                return Err(err_msg.to_string());
            }
        }
    }
    let prot_val = values.evaluate(
        def.get("protectedAddresses").unwrap_or(&DeclVal::Undefined),
        &env,
    )?;
    let Some(prot_arr) = prot_val.as_array() else {
        return Err("declared protected addresses".to_string());
    };
    let prot_strs: Vec<&str> = prot_arr
        .iter()
        .map(|v| {
            v.as_str()
                .ok_or_else(|| "TypeError: invalid address".to_string())
        })
        .collect::<Result<_, _>>()?;
    let executor_str = input
        .get("executor")
        .and_then(DeclVal::as_str)
        .ok_or_else(|| "TypeError: invalid address".to_string())?;
    let recipient_str = env
        .get("recipient")
        .and_then(DeclVal::as_str)
        .ok_or_else(|| "TypeError: invalid address".to_string())?
        .to_string();
    runtime_executor(executor_str, &prot_strs)?;
    runtime_executor(&recipient_str, &prot_strs)?;
    if def
        .get("requireCanonicalSource")
        .is_some_and(|v| v.is_truthy())
    {
        assert_declarative_execution_source(input.get("source").unwrap_or(&DeclVal::Undefined))?;
    }
    if def
        .get("rejectRuntimeEvidence")
        .is_some_and(|v| v.is_truthy())
        && input
            .get("runtimeEvidence")
            .and_then(DeclVal::as_array)
            .is_some_and(|a| !a.is_empty())
    {
        return Err("declared pending execution unsupported".to_string());
    }

    // Collect needed quote output references from active definition.
    let mut needed_exports = IndexSet::new();
    let has_quote_ref_in_active = {
        let mut active = def.clone();
        active.shift_remove("quoteOutput");
        fn has_q(v: &DeclVal) -> bool {
            match v {
                DeclVal::Object(m) => m.contains_key("quoteOutput") || m.values().any(has_q),
                DeclVal::Array(a) => a.iter().any(has_q),
                _ => false,
            }
        }
        has_q(&DeclVal::Object(active))
    };
    let has_qo_exports = ver == 2
        && def
            .get("quoteOutput")
            .and_then(DeclVal::as_object)
            .and_then(|m| m.get("exports"))
            .is_some_and(|v| !matches!(v, DeclVal::Undefined));
    if has_quote_ref_in_active || has_qo_exports {
        let mut active = def.clone();
        active.shift_remove("quoteOutput");
        let mut s_only = IndexMap::new();
        s_only.insert(
            "directOutput".to_string(),
            def["settlement"]
                .as_object()
                .and_then(|m| m.get("directOutput"))
                .cloned()
                .unwrap_or(DeclVal::Bool(false)),
        );
        active.insert("settlement".to_string(), DeclVal::Object(s_only));
        if ver == 2
            && !deferred
            && def
                .get("framedSettlement")
                .and_then(DeclVal::as_object)
                .and_then(|m| m.get("frame"))
                .is_some_and(|v| v.is_truthy())
        {
            active.shift_remove("framedSettlement");
        }
        let evaluated_active = values.evaluate(&DeclVal::Object(active), &env)?;
        fn collect_q(v: &DeclVal, needed: &mut IndexSet<String>) -> Result<(), String> {
            let Some(m) = v.as_object() else {
                if let Some(a) = v.as_array() {
                    for item in a {
                        collect_q(item, needed)?;
                    }
                }
                return Ok(());
            };
            if let Some(w) = m.get("when")
                && !matches!(w, DeclVal::Undefined)
                && !w.is_truthy()
            {
                return Ok(());
            }
            if m.contains_key("quoteOutput") {
                check_allowed_keys(v, &["quoteOutput"], "quote output reference")?;
                let q = m
                    .get("quoteOutput")
                    .and_then(DeclVal::as_str)
                    .ok_or_else(|| "invalid quote output reference".to_string())?;
                needed.insert(q.to_string());
                return Ok(());
            }
            for item in m.values() {
                collect_q(item, needed)?;
            }
            Ok(())
        }
        collect_q(&evaluated_active, &mut needed_exports)?;
    }

    let mut operations: Vec<IrOp> = Vec::new();
    let mut quote_exports: IndexMap<String, DeclVal> = IndexMap::new();
    let mut folded_constants: IndexMap<String, BigInt> = IndexMap::new();

    fn resolve_quote_refs(
        val: &DeclVal,
        qexp: &IndexMap<String, DeclVal>,
    ) -> Result<DeclVal, String> {
        match val {
            DeclVal::Array(a) => {
                let mut out = Vec::with_capacity(a.len());
                for item in a {
                    out.push(resolve_quote_refs(item, qexp)?);
                }
                Ok(DeclVal::Array(out))
            }
            DeclVal::Object(m) => {
                if let Some(w) = m.get("when")
                    && !matches!(w, DeclVal::Undefined)
                    && !w.is_truthy()
                {
                    return Ok(val.clone());
                }
                if m.contains_key("quoteOutput") {
                    check_allowed_keys(val, &["quoteOutput"], "quote output reference")?;
                    let q = m
                        .get("quoteOutput")
                        .and_then(DeclVal::as_str)
                        .ok_or_else(|| "unknown or unavailable quote output export".to_string())?;
                    return qexp
                        .get(q)
                        .cloned()
                        .ok_or_else(|| "unknown or unavailable quote output export".to_string());
                }
                let mut out = IndexMap::with_capacity(m.len());
                for (k, item) in m {
                    out.insert(k.clone(), resolve_quote_refs(item, qexp)?);
                }
                Ok(DeclVal::Object(out))
            }
            other => Ok(other.clone()),
        }
    }

    let resolve_val = |v: &DeclVal, qexp: &IndexMap<String, DeclVal>| -> Result<DeclVal, String> {
        let res = values.evaluate(v, &env)?;
        if scan_private_and_quote_references(&res)? {
            resolve_quote_refs(&res, qexp)
        } else {
            Ok(res)
        }
    };

    // Zero debit cannot masquerade as a successful conversion.
    operations.push(IrOp::Check(IrCheck {
        left: make_runtime_ref("amountIn"),
        operator: "gte".to_string(),
        right: DeclVal::BigInt(BigInt::from(1u8)),
    }));
    if let Some((num, den)) = &options.credit_runtime_rate {
        if num <= &BigInt::from(0u8)
            || den <= &BigInt::from(0u8)
            || num > &max_u256()
            || den > &max_u256()
        {
            return Err("invalid credit runtime rate".to_string());
        }
        let max_i256 = bit255() - BigInt::from(1u8);
        if ver == 1 {
            operations.push(IrOp::Check(IrCheck {
                left: DeclVal::BigInt(max_i256.clone()),
                operator: "gte".to_string(),
                right: make_runtime_ref("amountIn"),
            }));
        }
        operations.push(IrOp::Math {
            name: "creditAmountScaled".to_string(),
            op: RuntimeMathOp::Mul,
            left: make_runtime_ref("amountIn"),
            right: DeclVal::BigInt(num.clone()),
        });
        operations.push(IrOp::Math {
            name: "creditAmountOut".to_string(),
            op: RuntimeMathOp::Div,
            left: make_runtime_ref("creditAmountScaled"),
            right: DeclVal::BigInt(den.clone()),
        });
        operations.push(IrOp::Check(IrCheck {
            left: make_runtime_ref("creditAmountOut"),
            operator: "gte".to_string(),
            right: DeclVal::BigInt(BigInt::from(1u8)),
        }));
        if ver == 1 {
            operations.push(IrOp::Check(IrCheck {
                left: DeclVal::BigInt(max_i256),
                operator: "gte".to_string(),
                right: make_runtime_ref("creditAmountOut"),
            }));
        }
    }
    if debt_delivery {
        operations.push(IrOp::Check(IrCheck {
            left: make_runtime_ref("settlementDebt"),
            operator: "gte".to_string(),
            right: DeclVal::BigInt(BigInt::from(1u8)),
        }));
    }
    let qo_def = def
        .get("quoteOutput")
        .filter(|v| !matches!(v, DeclVal::Undefined));
    if !needed_exports.is_empty() && (ver != 2 || qo_def.is_none()) {
        return Err("execution references an undeclared quote output module".to_string());
    }
    let quote_result: Option<DeclVal> = if ver == 2
        && let Some(qod) = qo_def
        && (!needed_exports.is_empty()
            || req_kind == Some("quote-output")
            || req_kind == Some("direct-output"))
    {
        let built = build_quote_operations(qod, &|v| resolve_val(v, &quote_exports), options)?;
        quote_exports = built.exports;
        for name in &needed_exports {
            if !quote_exports.contains_key(name) {
                return Err("unknown quote output export".to_string());
            }
        }
        operations.extend(built.ops);
        Some(built.result)
    } else {
        for name in &needed_exports {
            if !quote_exports.contains_key(name) {
                return Err("unknown quote output export".to_string());
            }
        }
        None
    };

    if req_kind == Some("quote-output") {
        let Some(qres) = quote_result else {
            return Err("declared quote output unavailable".to_string());
        };
        operations.push(IrOp::Result(qres));
        return emit_ir(&operations, 2, None, None);
    }

    let add_call = |call_v: &DeclVal,
                    is_static: bool,
                    ops: &mut Vec<IrOp>,
                    folded: &IndexMap<String, BigInt>|
     -> Result<(), String> {
        let sub = substitute_folded(call_v, folded);
        let ir = parse_ir_call(&sub, ver == 2)?;
        if is_static && ir.value.is_some() {
            return Err("static declared calls cannot send value".to_string());
        }
        let checks = ir.checks.clone();
        ops.push(IrOp::Call {
            call: IrCall {
                checks: Vec::new(),
                ..ir
            },
            is_static,
            error_signature: None,
        });
        for chk in checks {
            if options.folded_static_call_results.is_some()
                && !is_runtime_ref(&chk.left)
                && !is_runtime_ref(&chk.right)
            {
                assert_folded_check(&chk)?;
            } else {
                ops.push(IrOp::Check(chk));
            }
        }
        Ok(())
    };

    if let Some(pf) = def.get("preflight").and_then(DeclVal::as_array) {
        for decl in pf {
            let c = resolve_val(decl, &quote_exports)?;
            let keep = c
                .as_object()
                .and_then(|m| m.get("when"))
                .is_none_or(|w| matches!(w, DeclVal::Undefined) || w.is_truthy());
            if keep {
                add_call(&c, true, &mut operations, &folded_constants)?;
            }
        }
    }

    let mut effects = resolve_effects(&def, &|e| resolve_val(e, &quote_exports))?;
    let route_val = input.get("route").unwrap_or(&DeclVal::Undefined);
    let route_map = route_val.as_object();
    let route_token_in_opt = route_map
        .and_then(|m| m.get("tokenIn"))
        .and_then(DeclVal::as_str);
    let route_token_out_opt = route_map
        .and_then(|m| m.get("tokenOut"))
        .and_then(DeclVal::as_str);
    let route_token_in = route_token_in_opt.unwrap_or("");
    let route_token_out = route_token_out_opt.unwrap_or("");
    let route_target = route_map
        .and_then(|m| m.get("target"))
        .and_then(DeclVal::as_str)
        .unwrap_or("");

    let legacy_native = if ver == 2 {
        execution_native_sides(route_val)?
    } else {
        None
    };
    let native = if ver == 2 {
        direct_native_sides(route_val)?
    } else {
        None
    };

    let debit_indices: Vec<usize> = effects
        .iter()
        .enumerate()
        .filter_map(|(i, e)| {
            (e.as_object()
                .and_then(|m| m.get("kind"))
                .and_then(DeclVal::as_str)
                == Some("debit"))
            .then_some(i)
        })
        .collect();
    let credit_indices: Vec<usize> = effects
        .iter()
        .enumerate()
        .filter_map(|(i, e)| {
            (e.as_object()
                .and_then(|m| m.get("kind"))
                .and_then(DeclVal::as_str)
                == Some("credit"))
            .then_some(i)
        })
        .collect();
    let multiple_outputs = credit_indices.len() > 1;
    let route_credit_indices: Vec<usize> = if multiple_outputs {
        credit_indices
            .iter()
            .copied()
            .filter(|&i| {
                effects[i]
                    .as_object()
                    .and_then(|m| m.get("role"))
                    .and_then(DeclVal::as_str)
                    == Some("route-output")
            })
            .collect()
    } else {
        credit_indices.clone()
    };
    if multiple_outputs
        && (ver != 2
            || def
                .get("deferred")
                .is_some_and(|v| !matches!(v, DeclVal::Undefined))
            || def
                .get("framedSettlement")
                .is_some_and(|v| !matches!(v, DeclVal::Undefined))
            || def
                .get("steps")
                .and_then(DeclVal::as_array)
                .is_some_and(|a| {
                    a.iter().any(|s| {
                        s.as_object()
                            .and_then(|m| m.get("frame"))
                            .is_some_and(|v| !matches!(v, DeclVal::Undefined))
                    })
                }))
    {
        return Err("multiple output effects require plain funded execution".to_string());
    }
    if multiple_outputs && native.is_some() {
        return Err("multiple output effects require ERC20 asset boundaries".to_string());
    }
    if ver == 2
        && native.is_none()
        && !effects.iter().any(|e| {
            e.as_object()
                .and_then(|m| m.get("kind"))
                .and_then(DeclVal::as_str)
                == Some("unchanged-native")
        })
    {
        let mut un = IndexMap::new();
        un.insert(
            "kind".to_string(),
            DeclVal::String("unchanged-native".to_string()),
        );
        effects.push(DeclVal::Object(un));
    }

    let binds_asset = |eff: &DeclVal, is_input: bool| -> Result<bool, String> {
        let Some(m) = eff.as_object() else {
            return Ok(false);
        };
        let route_token_opt = if is_input {
            route_token_in_opt
        } else {
            route_token_out_opt
        };
        let is_legacy_side =
            legacy_native.is_some_and(|l| if is_input { l.input } else { l.output });
        let asset_native = m.get("asset").and_then(DeclVal::as_str) == Some("native");
        let tok = m.get("token").filter(|v| !matches!(v, DeclVal::Undefined));
        if is_legacy_side {
            return Ok(asset_native && tok.is_none());
        }
        if route_token_opt == Some(ZERO_ADDRESS) {
            if asset_native && tok.is_none() {
                return Ok(true);
            }
            if !asset_native && let Some(t) = tok {
                let ts = t
                    .as_str()
                    .ok_or_else(|| "TypeError: invalid address".to_string())?;
                return fast_same_address(ts, ZERO_ADDRESS);
            }
            return Ok(false);
        }
        if !asset_native && let Some(t) = tok {
            let ts = t
                .as_str()
                .ok_or_else(|| "TypeError: invalid address".to_string())?;
            let rt = route_token_opt.ok_or_else(|| "TypeError: invalid address".to_string())?;
            return fast_same_address(ts, rt);
        }
        Ok(false)
    };

    let full_input = debit_indices.len() == 1
        && effects[debit_indices[0]]
            .as_object()
            .and_then(|m| m.get("equals"))
            .and_then(DeclVal::as_object)
            .and_then(|m| m.get("runtime"))
            .and_then(DeclVal::as_str)
            == Some("amountIn");
    let budget_input = ver == 2
        && debit_indices.len() == 1
        && !full_input
        && effects[debit_indices[0]]
            .as_object()
            .and_then(|m| m.get("maximum"))
            .and_then(DeclVal::as_object)
            .and_then(|m| m.get("runtime"))
            .and_then(DeclVal::as_str)
            == Some("amountIn");

    let check_eff_account = |eff: &DeclVal, expected: &str| -> Result<bool, String> {
        let acct_val = eff
            .as_object()
            .and_then(|m| m.get("account"))
            .unwrap_or(&DeclVal::Undefined);
        let acct = acct_val
            .as_str()
            .ok_or_else(|| "TypeError: invalid address".to_string())?;
        fast_same_address(acct, expected)
    };
    let debit_ok = debit_indices.len() == 1
        && binds_asset(&effects[debit_indices[0]], true)?
        && check_eff_account(&effects[debit_indices[0]], executor_str)?
        && (full_input || budget_input);
    let credit_ok = debit_ok
        && route_credit_indices.len() == 1
        && binds_asset(&effects[route_credit_indices[0]], false)?
        && check_eff_account(&effects[route_credit_indices[0]], &recipient_str)?;
    if !debit_ok || !credit_ok {
        return Err(
            "declared conversion must bind full debit or bounded budget and fresh receipt to the route".to_string(),
        );
    }
    let debit_idx = debit_indices[0];
    let route_credit_idx = route_credit_indices[0];
    if debt_delivery && (!full_input || multiple_outputs || native.is_some()) {
        return Err(
            "debt delivery requires one fully funded ERC20 input and one recipient".to_string(),
        );
    }

    if multiple_outputs {
        let mut assets = IndexSet::new();
        for &ci in &credit_indices {
            let cm = effects[ci]
                .as_object()
                .ok_or_else(|| "invalid asset effect".to_string())?;
            let role = cm.get("role").and_then(DeclVal::as_str).unwrap_or("");
            let tok = cm.get("token").and_then(DeclVal::as_str).unwrap_or("");
            let acct = cm.get("account").and_then(DeclVal::as_str).unwrap_or("");
            let has_bound = cm
                .get("equals")
                .is_some_and(|v| !matches!(v, DeclVal::Undefined))
                || cm
                    .get("minimum")
                    .is_some_and(|v| !matches!(v, DeclVal::Undefined));
            if cm.get("asset").and_then(DeclVal::as_str) == Some("native")
                || tok == ZERO_ADDRESS
                || !matches!(role, "route-output" | "side-output")
                || !(fast_same_address(acct, executor_str)?
                    || fast_same_address(acct, &recipient_str)?)
                || fast_same_address(tok, route_token_in)?
                || (ci != route_credit_idx && fast_same_address(tok, route_token_out)?)
                || (ci != route_credit_idx && !has_bound)
            {
                return Err(
                    "multiple output effects require unique assets, owners and explicit side receipt bounds".to_string(),
                );
            }
            let cs = checksum_address(tok)?;
            if !assets.insert(cs) {
                return Err("duplicate output asset effect".to_string());
            }
        }
        if external_recipient {
            let mut extra_unchanged = Vec::new();
            for &ci in &credit_indices {
                let cm = effects[ci]
                    .as_object()
                    .ok_or_else(|| "invalid asset effect".to_string())?;
                let tok = cm["token"].as_str().unwrap_or("").to_string();
                let acct = cm["account"].as_str().unwrap_or("");
                let other_acct = if fast_same_address(acct, &recipient_str)? {
                    executor_str.to_string()
                } else {
                    recipient_str.clone()
                };
                extra_unchanged.push((tok, other_acct));
            }
            extra_unchanged.push((route_token_in.to_string(), recipient_str.clone()));
            for (tok, acct) in extra_unchanged {
                let exists = effects.iter().any(|row| {
                    row.as_object().is_some_and(|m| {
                        m.get("kind").and_then(DeclVal::as_str) == Some("unchanged-token")
                            && m.get("token")
                                .and_then(DeclVal::as_str)
                                .and_then(|t| fast_same_address(t, &tok).ok())
                                == Some(true)
                            && m.get("account")
                                .and_then(DeclVal::as_str)
                                .and_then(|a| fast_same_address(a, &acct).ok())
                                == Some(true)
                    })
                });
                if !exists {
                    let mut u = IndexMap::new();
                    u.insert(
                        "kind".to_string(),
                        DeclVal::String("unchanged-token".to_string()),
                    );
                    u.insert("token".to_string(), DeclVal::String(tok));
                    u.insert("account".to_string(), DeclVal::String(acct));
                    effects.push(DeclVal::Object(u));
                }
            }
        }
    }

    if quote_result.is_some() && external_recipient {
        for (tok, acct) in [
            (route_token_in, recipient_str.as_str()),
            (route_token_out, executor_str),
        ] {
            if tok != ZERO_ADDRESS {
                let exists = effects.iter().any(|row| {
                    row.as_object().is_some_and(|m| {
                        m.get("kind").and_then(DeclVal::as_str) == Some("unchanged-token")
                            && m.get("token")
                                .and_then(DeclVal::as_str)
                                .and_then(|t| fast_same_address(t, tok).ok())
                                == Some(true)
                            && m.get("account")
                                .and_then(DeclVal::as_str)
                                .and_then(|a| fast_same_address(a, acct).ok())
                                == Some(true)
                    })
                });
                if !exists {
                    let mut u = IndexMap::new();
                    u.insert(
                        "kind".to_string(),
                        DeclVal::String("unchanged-token".to_string()),
                    );
                    u.insert("token".to_string(), DeclVal::String(tok.to_string()));
                    u.insert("account".to_string(), DeclVal::String(acct.to_string()));
                    effects.push(DeclVal::Object(u));
                }
            }
        }
    }

    let is_effect_native = |eff: &DeclVal| -> bool {
        let Some(m) = eff.as_object() else {
            return false;
        };
        m.get("kind").and_then(DeclVal::as_str) == Some("unchanged-native")
            || m.get("asset").and_then(DeclVal::as_str) == Some("native")
            || m.get("token").is_some_and(is_zero_address_string)
    };

    let validate_effect = |eff: &DeclVal| -> Result<(), String> {
        let allowed: &[&str] = if ver == 2 {
            &[
                "kind",
                "token",
                "account",
                "direction",
                "equals",
                "minimum",
                "when",
                "asset",
                "maximum",
                "role",
            ]
        } else {
            &[
                "kind",
                "token",
                "account",
                "direction",
                "equals",
                "minimum",
                "when",
            ]
        };
        let m = check_allowed_keys(eff, allowed, "effect")?;
        let kind = m.get("kind").and_then(DeclVal::as_str).unwrap_or("");
        if !matches!(
            kind,
            "debit" | "credit" | "supply" | "unchanged-token" | "unchanged-native"
        ) {
            return Err("unknown declared effect".to_string());
        }
        if let Some(a) = m.get("asset").filter(|v| !matches!(v, DeclVal::Undefined))
            && !matches!(a.as_str(), Some("erc20" | "native"))
        {
            return Err("declared effect asset".to_string());
        }
        if let Some(r) = m.get("role").filter(|v| !matches!(v, DeclVal::Undefined)) {
            let rs = r.as_str().unwrap_or("");
            if kind != "credit"
                || !matches!(rs, "route-output" | "side-output")
                || (!multiple_outputs && rs != "route-output")
            {
                return Err("invalid asset effect role".to_string());
            }
        }
        if m.get("asset").and_then(DeclVal::as_str) == Some("native") {
            let acct = m.get("account").and_then(DeclVal::as_str).unwrap_or("");
            if m.get("token")
                .is_some_and(|v| !matches!(v, DeclVal::Undefined))
                || !fast_same_address(acct, executor_str)?
                || !matches!(kind, "debit" | "credit" | "unchanged-native")
            {
                return Err("native effects require executor balance".to_string());
            }
        }
        if let Some(t) = m.get("token").filter(|v| is_zero_address_string(v)) {
            let _ = t;
            let acct = m.get("account").and_then(DeclVal::as_str).unwrap_or("");
            if m.get("asset").and_then(DeclVal::as_str) == Some("erc20")
                || !fast_same_address(acct, executor_str)?
                || !matches!(kind, "debit" | "credit" | "unchanged-token")
            {
                return Err("native effects require executor balance".to_string());
            }
        }
        Ok(())
    };
    for eff in &effects {
        validate_effect(eff)?;
    }

    let capture_effects =
        |items: &[DeclVal], prefix: &str, ops: &mut Vec<IrOp>| -> Result<(), String> {
            for (idx, eff) in items.iter().enumerate() {
                validate_effect(eff)?;
                let m = eff
                    .as_object()
                    .ok_or_else(|| "invalid declared effect".to_string())?;
                ops.push(IrOp::Capture {
                    name: format!("{prefix}{idx}Before"),
                    token: m
                        .get("token")
                        .and_then(DeclVal::as_str)
                        .map(|s| s.to_string()),
                    account: m
                        .get("account")
                        .and_then(DeclVal::as_str)
                        .map(|s| s.to_string()),
                    supply: m.get("kind").and_then(DeclVal::as_str) == Some("supply"),
                    native: is_effect_native(eff),
                });
            }
            Ok(())
        };

    let assert_effects = |items: &[DeclVal],
                          prefix: &str,
                          route_credit_in_items: Option<usize>,
                          positive_credits: bool,
                          ops: &mut Vec<IrOp>,
                          folded: &IndexMap<String, BigInt>|
     -> Result<(), String> {
        for (idx, eff) in items.iter().enumerate() {
            let m = eff
                .as_object()
                .ok_or_else(|| "invalid declared effect".to_string())?;
            let kind = m.get("kind").and_then(DeclVal::as_str).unwrap_or("");
            let before = format!("{prefix}{idx}Before");
            let after = format!("{prefix}{idx}After");
            let delta = format!("{prefix}{idx}Delta");
            ops.push(IrOp::Capture {
                name: after.clone(),
                token: m
                    .get("token")
                    .and_then(DeclVal::as_str)
                    .map(|s| s.to_string()),
                account: m
                    .get("account")
                    .and_then(DeclVal::as_str)
                    .map(|s| s.to_string()),
                supply: kind == "supply",
                native: is_effect_native(eff),
            });
            if kind.starts_with("unchanged-") {
                ops.push(IrOp::Check(IrCheck {
                    left: make_runtime_ref(&after),
                    operator: "eq".to_string(),
                    right: make_runtime_ref(&before),
                }));
                continue;
            }
            if kind == "supply"
                && !matches!(
                    m.get("direction").and_then(DeclVal::as_str),
                    Some("increase" | "decrease")
                )
            {
                return Err("declared supply direction".to_string());
            }
            let increase = kind == "credit"
                || (kind == "supply"
                    && m.get("direction").and_then(DeclVal::as_str) == Some("increase"));
            ops.push(IrOp::Difference {
                name: delta.clone(),
                left: if increase { after } else { before.clone() },
                right: if increase {
                    before
                } else {
                    format!("{prefix}{idx}After")
                },
            });
            let is_route_credit = route_credit_in_items == Some(idx);
            if kind == "credit" && positive_credits {
                let floor = if is_route_credit && min_amount_out > BigInt::from(0u8) {
                    min_amount_out.clone()
                } else {
                    BigInt::from(1u8)
                };
                ops.push(IrOp::Check(IrCheck {
                    left: make_runtime_ref(&delta),
                    operator: "gte".to_string(),
                    right: DeclVal::BigInt(floor),
                }));
            }
            if kind == "debit" && ver == 2 {
                ops.push(IrOp::Check(IrCheck {
                    left: make_runtime_ref(&delta),
                    operator: "gte".to_string(),
                    right: DeclVal::BigInt(BigInt::from(1u8)),
                }));
            }
            if let Some(eq_v) = m.get("equals").filter(|v| !matches!(v, DeclVal::Undefined)) {
                ops.push(IrOp::Check(IrCheck {
                    left: make_runtime_ref(&delta),
                    operator: "eq".to_string(),
                    right: substitute_folded(eq_v, folded),
                }));
            }
            if let Some(max_v) = m
                .get("maximum")
                .filter(|v| !matches!(v, DeclVal::Undefined))
            {
                ops.push(IrOp::Check(IrCheck {
                    left: substitute_folded(max_v, folded),
                    operator: "gte".to_string(),
                    right: make_runtime_ref(&delta),
                }));
            }
            if let Some(min_v) = m
                .get("minimum")
                .filter(|v| !matches!(v, DeclVal::Undefined))
            {
                let same_as_route_min = is_route_credit
                    && matches!(min_v, DeclVal::BigInt(bi) if bi == &min_amount_out);
                if !same_as_route_min {
                    ops.push(IrOp::Check(IrCheck {
                        left: make_runtime_ref(&delta),
                        operator: "gte".to_string(),
                        right: substitute_folded(min_v, folded),
                    }));
                }
            }
        }
        Ok(())
    };

    let can_elide = options.elide_enclosing_flow_boundary_checks
        && request.is_none()
        && !deferred
        && !debt_delivery
        && quote_result.is_none()
        && !multiple_outputs
        && native.is_none()
        && legacy_native.is_none()
        && !external_recipient
        && def
            .get("envelopes")
            .is_none_or(|v| matches!(v, DeclVal::Undefined));

    let mut measured_effects = Vec::new();
    let mut route_credit_measured_idx: Option<usize> = None;
    for (idx, eff) in effects.iter().enumerate() {
        let m = eff
            .as_object()
            .ok_or_else(|| "invalid asset effect".to_string())?;
        let kind = m.get("kind").and_then(DeclVal::as_str).unwrap_or("");
        if deferred {
            if matches!(kind, "debit" | "credit") {
                continue;
            }
        } else if can_elide {
            let subsumed = if kind == "unchanged-native" {
                true
            } else if idx == debit_idx {
                m.get("minimum")
                    .is_none_or(|v| matches!(v, DeclVal::Undefined))
                    && ((full_input
                        && m.get("maximum")
                            .is_none_or(|v| matches!(v, DeclVal::Undefined)))
                        || (budget_input
                            && m.get("equals")
                                .is_none_or(|v| matches!(v, DeclVal::Undefined))))
            } else if idx == route_credit_idx {
                m.get("equals")
                    .is_none_or(|v| matches!(v, DeclVal::Undefined))
                    && m.get("maximum")
                        .is_none_or(|v| matches!(v, DeclVal::Undefined))
                    && match m.get("minimum") {
                        None | Some(DeclVal::Undefined) => true,
                        Some(v) if !is_runtime_ref(v) => {
                            parse_uint_val(v).is_ok_and(|n| n <= BigInt::from(1u8))
                        }
                        _ => false,
                    }
            } else {
                false
            };
            if subsumed {
                continue;
            }
        }
        if idx == route_credit_idx {
            route_credit_measured_idx = Some(measured_effects.len());
        }
        measured_effects.push(eff.clone());
    }
    capture_effects(&measured_effects, "effect", &mut operations)?;

    let add_step = |call_v: &DeclVal,
                    declared_approval: Option<&DeclVal>,
                    is_static: bool,
                    already_resolved: bool,
                    ops: &mut Vec<IrOp>,
                    folded: &IndexMap<String, BigInt>|
     -> Result<(), String> {
        let raw_appr = match declared_approval {
            None | Some(DeclVal::Undefined) => None,
            Some(v) => Some(resolve_val(v, &quote_exports)?),
        };
        let appr = if let Some(ref ra) = raw_appr {
            let allowed: &[&str] = if ver == 2 {
                &[
                    "token",
                    "spender",
                    "mode",
                    "requireBool",
                    "verifyAllowance",
                    "when",
                    "amount",
                ]
            } else {
                &[
                    "token",
                    "spender",
                    "mode",
                    "requireBool",
                    "verifyAllowance",
                    "when",
                ]
            };
            let am = check_allowed_keys(ra, allowed, "approval")?;
            let keep = am
                .get("when")
                .is_none_or(|w| matches!(w, DeclVal::Undefined) || w.is_truthy());
            if keep { Some(am.clone()) } else { None }
        } else {
            None
        };
        if is_static && appr.is_some() {
            return Err("static declared step cannot approve".to_string());
        }
        if let Some(ref am) = appr
            && am.get("token").is_some_and(is_zero_address_string)
        {
            return Err("native ETH cannot use ERC20 approval".to_string());
        }
        let approved_amount = substitute_folded(
            appr.as_ref()
                .and_then(|a| a.get("amount"))
                .filter(|v| !matches!(v, DeclVal::Undefined))
                .unwrap_or(&make_runtime_ref("amountIn")),
            folded,
        );
        let appr_mode = appr
            .as_ref()
            .and_then(|a| a.get("mode"))
            .and_then(DeclVal::as_str);
        let streamline =
            options.streamline_exact_clear_approval && appr_mode == Some("exact-clear");
        let amt_is_amount_in = approved_amount
            .as_object()
            .and_then(|m| m.get("runtime"))
            .and_then(DeclVal::as_str)
            == Some("amountIn");
        let req_bool = appr
            .as_ref()
            .and_then(|a| a.get("requireBool"))
            .is_some_and(|v| v.is_truthy());
        let ver_allow = appr
            .as_ref()
            .and_then(|a| a.get("verifyAllowance"))
            .is_some_and(|v| v.is_truthy());
        let use_persistent_ensure = options.persistent_ensure_allowance
            && appr_mode == Some("exact-clear")
            && amt_is_amount_in
            && !req_bool;
        let appr_token = appr
            .as_ref()
            .and_then(|a| a.get("token"))
            .and_then(DeclVal::as_str)
            .unwrap_or("");
        let appr_spender = appr
            .as_ref()
            .and_then(|a| a.get("spender"))
            .and_then(DeclVal::as_str)
            .unwrap_or("");
        let is_usdt = streamline && fast_same_address(appr_token, USDT_MAINNET)?;
        let exact_full_spend = streamline && full_input && amt_is_amount_in;

        let emit_appr_call =
            |actual: bool, verify: bool, ops: &mut Vec<IrOp>| -> Result<(), String> {
                let amt = if actual {
                    approved_amount.clone()
                } else {
                    DeclVal::BigInt(BigInt::from(0u8))
                };
                let mut cm = IndexMap::new();
                cm.insert(
                    "target".to_string(),
                    DeclVal::String(appr_token.to_string()),
                );
                cm.insert(
                    "signature".to_string(),
                    DeclVal::String("function approve(address,uint256) returns(bool)".to_string()),
                );
                cm.insert(
                    "args".to_string(),
                    DeclVal::Array(vec![DeclVal::String(appr_spender.to_string()), amt.clone()]),
                );
                if req_bool {
                    let mut sv = IndexMap::new();
                    sv.insert("approvalResult".to_string(), DeclVal::Number(0.0));
                    cm.insert("save".to_string(), DeclVal::Object(sv));
                    let mut chk = IndexMap::new();
                    chk.insert("left".to_string(), make_runtime_ref("approvalResult"));
                    chk.insert("operator".to_string(), DeclVal::String("eq".to_string()));
                    chk.insert("right".to_string(), DeclVal::Bool(true));
                    cm.insert(
                        "checks".to_string(),
                        DeclVal::Array(vec![DeclVal::Object(chk)]),
                    );
                }
                add_call(&DeclVal::Object(cm), false, ops, folded)?;
                if verify {
                    let mut am = IndexMap::new();
                    am.insert(
                        "target".to_string(),
                        DeclVal::String(appr_token.to_string()),
                    );
                    am.insert(
                        "signature".to_string(),
                        DeclVal::String(
                            "function allowance(address,address) view returns(uint256)".to_string(),
                        ),
                    );
                    am.insert(
                        "args".to_string(),
                        DeclVal::Array(vec![
                            DeclVal::String(executor_str.to_string()),
                            DeclVal::String(appr_spender.to_string()),
                        ]),
                    );
                    let mut sv = IndexMap::new();
                    sv.insert("allowanceResult".to_string(), DeclVal::Number(0.0));
                    am.insert("save".to_string(), DeclVal::Object(sv));
                    let mut chk = IndexMap::new();
                    chk.insert("left".to_string(), make_runtime_ref("allowanceResult"));
                    chk.insert("operator".to_string(), DeclVal::String("eq".to_string()));
                    chk.insert("right".to_string(), amt);
                    am.insert(
                        "checks".to_string(),
                        DeclVal::Array(vec![DeclVal::Object(chk)]),
                    );
                    add_call(&DeclVal::Object(am), true, ops, folded)?;
                }
                Ok(())
            };

        if let Some(ref am) = appr {
            match appr_mode {
                Some("ensure") => {
                    if am
                        .get("amount")
                        .is_some_and(|v| !matches!(v, DeclVal::Undefined))
                    {
                        return Err(
                            "explicit approval amount requires exact-clear policy".to_string()
                        );
                    }
                    ops.push(IrOp::Allowance {
                        token: appr_token.to_string(),
                        spender: appr_spender.to_string(),
                    });
                }
                _ if use_persistent_ensure => {
                    ops.push(IrOp::Allowance {
                        token: appr_token.to_string(),
                        spender: appr_spender.to_string(),
                    });
                }
                Some("exact-clear") => {
                    if !streamline {
                        emit_appr_call(false, ver_allow, ops)?;
                        emit_appr_call(true, ver_allow, ops)?;
                    } else {
                        if is_usdt {
                            emit_appr_call(false, false, ops)?;
                        }
                        emit_appr_call(true, false, ops)?;
                    }
                }
                _ => return Err("unknown declared approval mode".to_string()),
            }
        }
        let resolved_call = if already_resolved {
            call_v.clone()
        } else {
            resolve_val(call_v, &quote_exports)?
        };
        add_call(&resolved_call, is_static, ops, folded)?;
        if appr_mode == Some("exact-clear") && !use_persistent_ensure {
            if !streamline {
                emit_appr_call(false, ver_allow, ops)?;
            } else if !exact_full_spend || is_usdt {
                emit_appr_call(false, false, ops)?;
            }
        }
        Ok(())
    };

    let wrap_conservation = |mut compiled: RuntimeAmountProgram,
                             declared: &DeclVal,
                             folded: &IndexMap<String, BigInt>|
     -> Result<RuntimeAmountProgram, String> {
        if ver != 2
            || deferred
            || debt_delivery
            || def
                .get("framedSettlement")
                .is_some_and(|v| !matches!(v, DeclVal::Undefined))
        {
            return Err("conservation envelopes require ordinary funded execution".to_string());
        }
        let envs_v = resolve_val(declared, &quote_exports)?;
        let Some(envelopes) = envs_v.as_array() else {
            return Err("conservation envelopes require a bounded list".to_string());
        };
        if envelopes.len() > 64 {
            return Err("conservation envelopes require a bounded list".to_string());
        }
        for env_item in envelopes.iter().rev() {
            let em = check_allowed_keys(
                env_item,
                &["preflight", "steps", "effects"],
                "conservation envelope",
            )?;
            let Some(env_effects) = em.get("effects").and_then(DeclVal::as_array) else {
                return Err("conservation envelope group bounds".to_string());
            };
            if env_effects.is_empty() || env_effects.len() > 8 {
                return Err("conservation envelope group bounds".to_string());
            }
            if let Some(pf) = em
                .get("preflight")
                .filter(|v| !matches!(v, DeclVal::Undefined))
                && pf.as_array().is_none_or(|a| a.len() > 32)
            {
                return Err("conservation envelope group bounds".to_string());
            }
            if let Some(st) = em.get("steps").filter(|v| !matches!(v, DeclVal::Undefined))
                && st.as_array().is_none_or(|a| a.len() > 32)
            {
                return Err("conservation envelope group bounds".to_string());
            }
            let mut local_ops = Vec::new();
            let mut local_captures = IndexSet::new();
            let check_cap = |name_str: &str, caps: &mut IndexSet<String>| -> Result<(), String> {
                assert_public_runtime_capture_name(&DeclVal::String(name_str.to_string()))?;
                if !caps.insert(name_str.to_string())
                    || is_step_or_effect_prefix(name_str)
                    || name_str.starts_with("quoteLocal")
                    || matches!(name_str, "approvalResult" | "allowanceResult")
                {
                    return Err("duplicate or reserved conservation capture".to_string());
                }
                Ok(())
            };
            if let Some(pf) = em.get("preflight").and_then(DeclVal::as_array) {
                for c in pf {
                    if let Some(sv) = c
                        .as_object()
                        .and_then(|m| m.get("save"))
                        .and_then(DeclVal::as_object)
                    {
                        for k in sv.keys() {
                            check_cap(k, &mut local_captures)?;
                        }
                    }
                    add_call(c, true, &mut local_ops, folded)?;
                }
            }
            if let Some(st) = em.get("steps").and_then(DeclVal::as_array) {
                for s in st {
                    let stm = check_allowed_keys(
                        s,
                        &["id", "static", "call", "math"],
                        "conservation preparation",
                    )?;
                    let sid = stm.get("id").and_then(DeclVal::as_str).unwrap_or("");
                    let hc = stm
                        .get("call")
                        .is_some_and(|v| !matches!(v, DeclVal::Undefined));
                    let hm = stm
                        .get("math")
                        .is_some_and(|v| !matches!(v, DeclVal::Undefined));
                    if !is_ident(sid) || usize::from(hc) + usize::from(hm) != 1 {
                        return Err("conservation preparation shape".to_string());
                    }
                    if hc {
                        if !matches!(stm.get("static"), Some(DeclVal::Bool(true))) {
                            return Err("conservation preparation must be read-only".to_string());
                        }
                        if let Some(sv) = stm["call"]
                            .as_object()
                            .and_then(|m| m.get("save"))
                            .and_then(DeclVal::as_object)
                        {
                            for k in sv.keys() {
                                check_cap(k, &mut local_captures)?;
                            }
                        }
                        add_call(&stm["call"], true, &mut local_ops, folded)?;
                    } else {
                        if stm
                            .get("static")
                            .is_some_and(|v| !matches!(v, DeclVal::Undefined))
                        {
                            return Err(
                                "conservation arithmetic requires an inline model".to_string()
                            );
                        }
                        let Some(math_reg) = &options.math else {
                            return Err(
                                "conservation arithmetic requires an inline model".to_string()
                            );
                        };
                        let mm = check_allowed_keys(
                            &stm["math"],
                            &["model", "inputs", "outputs", "checks"],
                            "conservation math",
                        )?;
                        let model = mm.get("model").and_then(DeclVal::as_str).unwrap_or("");
                        let mut bindings = IndexMap::new();
                        if let Some(im) = mm.get("inputs").and_then(DeclVal::as_object) {
                            for (k, v) in im {
                                bindings.insert(
                                    k.clone(),
                                    if is_runtime_ref(v) {
                                        v.clone()
                                    } else {
                                        DeclVal::BigInt(parse_uint_val(v)?)
                                    },
                                );
                            }
                        }
                        let mut out_names = IndexMap::new();
                        if let Some(om) = mm.get("outputs").and_then(DeclVal::as_object) {
                            for (k, v) in om {
                                out_names.insert(k.clone(), v.as_str().unwrap_or("").to_string());
                            }
                        }
                        let expanded = math_reg.expand(
                            model,
                            &bindings,
                            &out_names,
                            &format!("Guard{sid}"),
                        )?;
                        for op in expanded {
                            check_cap(&op.name, &mut local_captures)?;
                            local_ops.push(IrOp::Math {
                                name: op.name,
                                op: op.op,
                                left: op.left,
                                right: op.right,
                            });
                        }
                        if let Some(chks) = mm.get("checks").and_then(DeclVal::as_array) {
                            for c in chks {
                                local_ops.push(IrOp::Check(parse_ir_check(c)?));
                            }
                        }
                    }
                }
            }
            let scoped_effects: Vec<DeclVal> = env_effects
                .iter()
                .filter(|e| {
                    e.as_object()
                        .and_then(|m| m.get("when"))
                        .is_none_or(|w| matches!(w, DeclVal::Undefined) || w.is_truthy())
                })
                .cloned()
                .collect();
            for eff in &scoped_effects {
                validate_effect(eff)?;
                let m = eff
                    .as_object()
                    .ok_or_else(|| "invalid asset effect".to_string())?;
                let k = m.get("kind").and_then(DeclVal::as_str).unwrap_or("");
                if !matches!(
                    k,
                    "credit" | "supply" | "unchanged-token" | "unchanged-native"
                ) || (k == "credit"
                    && m.get("minimum")
                        .is_none_or(|v| matches!(v, DeclVal::Undefined))
                    && m.get("equals")
                        .is_none_or(|v| matches!(v, DeclVal::Undefined)))
                {
                    return Err(
                        "conservation envelope requires explicit receipt bounds".to_string()
                    );
                }
            }
            capture_effects(&scoped_effects, "guard", &mut local_ops)?;
            local_ops.push(IrOp::GuardedProgram {
                executor: checksum_address(executor_str)?,
                bytes: compiled.bytes()?,
                amount: None,
            });
            assert_effects(
                &scoped_effects,
                "guard",
                None,
                false,
                &mut local_ops,
                folded,
            )?;
            compiled = emit_ir(&local_ops, 2, None, None)?;
        }
        Ok(compiled)
    };

    if ver == 1 {
        add_step(
            &def["call"],
            def.get("approval"),
            false,
            false,
            &mut operations,
            &folded_constants,
        )?;
    } else {
        let mut ids = IndexSet::new();
        let mut saves = IndexSet::new();
        let validate_saves = |call_v: &DeclVal,
                              already_resolved: bool,
                              saves: &mut IndexSet<String>|
         -> Result<(), String> {
            let resolved_c = if already_resolved {
                call_v.clone()
            } else {
                resolve_val(call_v, &quote_exports)?
            };
            if let Some(sv) = resolved_c
                .as_object()
                .and_then(|m| m.get("save"))
                .and_then(DeclVal::as_object)
            {
                for name in sv.keys() {
                    assert_public_runtime_capture_name(&DeclVal::String(name.clone()))?;
                    if !saves.insert(name.clone())
                        || is_step_or_effect_prefix(name)
                        || name.starts_with("quoteLocal")
                        || matches!(name.as_str(), "approvalResult" | "allowanceResult")
                    {
                        return Err("duplicate or reserved runtime capture".to_string());
                    }
                }
            }
            Ok(())
        };
        let steps = def["steps"]
            .as_array()
            .ok_or_else(|| "declared execution steps must be nonempty".to_string())?
            .to_vec();
        let callback_spec = match def.get("deferred") {
            None | Some(DeclVal::Undefined) => None,
            Some(d) => Some(resolve_val(d, &quote_exports)?),
        };
        if let Some(ref cb_sp) = callback_spec {
            let cb_sid = cb_sp
                .as_object()
                .and_then(|m| m.get("stepId"))
                .and_then(DeclVal::as_str);
            let last_id = steps
                .last()
                .and_then(DeclVal::as_object)
                .and_then(|m| m.get("id"))
                .and_then(DeclVal::as_str);
            if cb_sid != last_id {
                return Err("deferred callback must replace the terminal step".to_string());
            }
        }
        if let Some(pf) = def.get("preflight").and_then(DeclVal::as_array) {
            for c in pf {
                validate_saves(c, false, &mut saves)?;
            }
        }
        for (idx, step) in steps.iter().enumerate() {
            let sm = check_allowed_keys(
                step,
                &[
                    "id",
                    "call",
                    "frame",
                    "math",
                    "static",
                    "approval",
                    "effects",
                    "envelopes",
                    "input",
                ],
                "execution step",
            )?;
            let Some(sid) = sm.get("id").and_then(DeclVal::as_str) else {
                return Err("duplicate or invalid execution step id".to_string());
            };
            if !is_ident(sid) || is_forbidden(sid) || !ids.insert(sid.to_string()) {
                return Err("duplicate or invalid execution step id".to_string());
            }
            let has_call = sm
                .get("call")
                .is_some_and(|v| !matches!(v, DeclVal::Undefined));
            let has_frame = sm
                .get("frame")
                .is_some_and(|v| !matches!(v, DeclVal::Undefined));
            let has_math = sm
                .get("math")
                .is_some_and(|v| !matches!(v, DeclVal::Undefined));
            if usize::from(has_call) + usize::from(has_frame) + usize::from(has_math) != 1 {
                return Err(
                    "execution step requires exactly one call, frame or math definition"
                        .to_string(),
                );
            }
            let has_envelopes = sm
                .get("envelopes")
                .is_some_and(|v| !matches!(v, DeclVal::Undefined));
            let has_input = sm
                .get("input")
                .is_some_and(|v| !matches!(v, DeclVal::Undefined));
            if (has_envelopes
                && (!has_call || matches!(sm.get("static"), Some(DeclVal::Bool(true))) || deferred))
                || (has_input && !has_envelopes)
            {
                return Err(
                    "step conservation envelopes require an ordinary state-changing call"
                        .to_string(),
                );
            }
            if has_math {
                check_allowed_keys(
                    &sm["math"],
                    &["model", "inputs", "outputs", "checks"],
                    "runtime math step",
                )?;
                if sm
                    .get("approval")
                    .is_some_and(|v| !matches!(v, DeclVal::Undefined))
                    || sm
                        .get("effects")
                        .is_some_and(|v| !matches!(v, DeclVal::Undefined))
                    || sm
                        .get("static")
                        .is_some_and(|v| !matches!(v, DeclVal::Undefined))
                {
                    return Err("runtime math step cannot contain calls or effects".to_string());
                }
                let Some(math_reg) = &options.math else {
                    return Err("runtime math module is undefined".to_string());
                };
                let math_res = substitute_folded(
                    &resolve_val(&sm["math"], &quote_exports)?,
                    &folded_constants,
                );
                let mm = math_res
                    .as_object()
                    .ok_or_else(|| "invalid runtime math step".to_string())?;
                let model = mm.get("model").and_then(DeclVal::as_str).unwrap_or("");
                let mut bindings = IndexMap::new();
                if let Some(im) = mm.get("inputs").and_then(DeclVal::as_object) {
                    for (k, v) in im {
                        bindings.insert(
                            k.clone(),
                            if is_runtime_ref(v) {
                                v.clone()
                            } else {
                                DeclVal::BigInt(parse_uint_val(v)?)
                            },
                        );
                    }
                }
                let mut out_names = IndexMap::new();
                if let Some(om) = mm.get("outputs").and_then(DeclVal::as_object) {
                    for (k, v) in om {
                        out_names.insert(k.clone(), v.as_str().unwrap_or("").to_string());
                    }
                }
                let expanded =
                    math_reg.expand(model, &bindings, &out_names, &format!("{sid}Math"))?;
                for op in expanded {
                    assert_public_runtime_capture_name(&DeclVal::String(op.name.clone()))?;
                    if !saves.insert(op.name.clone())
                        || is_step_or_effect_prefix(&op.name)
                        || op.name.starts_with("quoteLocal")
                        || matches!(
                            op.name.as_str(),
                            "amountIn" | "approvalResult" | "allowanceResult"
                        )
                    {
                        return Err("duplicate or reserved runtime math capture".to_string());
                    }
                    let left = substitute_folded(&op.left, &folded_constants);
                    let right = substitute_folded(&op.right, &folded_constants);
                    if !deferred
                        && options.folded_static_call_results.is_some()
                        && !is_runtime_ref(&left)
                        && !is_runtime_ref(&right)
                    {
                        let res = evaluate_folded_math_op(
                            op.op,
                            &parse_uint_val(&left)?,
                            &parse_uint_val(&right)?,
                        )?;
                        folded_constants.insert(op.name, res);
                    } else {
                        operations.push(IrOp::Math {
                            name: op.name,
                            op: op.op,
                            left,
                            right,
                        });
                    }
                }
                if let Some(chks_v) = mm
                    .get("checks")
                    .filter(|v| !matches!(v, DeclVal::Undefined))
                {
                    let Some(arr) = chks_v.as_array() else {
                        return Err("runtime math checks must be an array".to_string());
                    };
                    for raw_c in arr {
                        let sub_c = substitute_folded(raw_c, &folded_constants);
                        let chk = parse_ir_check(&sub_c)?;
                        if !deferred
                            && options.folded_static_call_results.is_some()
                            && !is_runtime_ref(&chk.left)
                            && !is_runtime_ref(&chk.right)
                        {
                            assert_folded_check(&chk)?;
                        } else {
                            operations.push(IrOp::Check(chk));
                        }
                    }
                }
                continue;
            }
            if has_frame {
                let fs_opt = def.get("framedSettlement").and_then(DeclVal::as_object);
                if (deferred && fs_opt.is_none())
                    || sm
                        .get("static")
                        .is_some_and(|v| !matches!(v, DeclVal::Undefined))
                    || sm
                        .get("approval")
                        .is_some_and(|v| !matches!(v, DeclVal::Undefined))
                {
                    return Err(
                        "callback frame does not declare deferred settlement, static calls or outer approval".to_string(),
                    );
                }
                let spec = resolve_val(&sm["frame"], &quote_exports)?;
                validate_declarative_callback_frame(&spec, 0)?;
                if let Some(fc) = spec.as_object().and_then(|m| m.get("call")) {
                    validate_saves(fc, true, &mut saves)?;
                }
                let step_effects =
                    resolve_step_effects(sm.get("effects"), &|e| resolve_val(e, &quote_exports))?;
                capture_effects(&step_effects, &format!("stepEffect{idx}X"), &mut operations)?;
                let settlement_ctx = if deferred {
                    let fs = fs_opt.ok_or_else(|| "missing framedSettlement".to_string())?;
                    if let Some(ref qres) = quote_result {
                        let eo = resolve_val(
                            fs.get("expectedOutput").unwrap_or(&DeclVal::Undefined),
                            &quote_exports,
                        )?;
                        operations.push(IrOp::Check(IrCheck {
                            left: eo,
                            operator: "eq".to_string(),
                            right: qres.clone(),
                        }));
                    }
                    let req_m = request
                        .and_then(DeclVal::as_object)
                        .ok_or_else(|| "invalid framed settlement context".to_string())?;
                    let pay_amt = match req_m.get("paymentAmount") {
                        Some(DeclVal::BigInt(bi)) => bi.clone(),
                        _ => return Err("invalid framed settlement context".to_string()),
                    };
                    let pay_prog = req_m
                        .get("paymentProgram")
                        .and_then(DeclVal::as_str)
                        .ok_or_else(|| "invalid framed settlement context".to_string())?;
                    let pay_prog_bytes = hex_to_bytes_strict(pay_prog)?;
                    let pay_in_debt =
                        req_m.get("paymentInput").and_then(DeclVal::as_str) == Some("debt");
                    let rw = fs
                        .get("returnedWords")
                        .and_then(DeclVal::as_object)
                        .map(|m| {
                            (
                                m.get("debt")
                                    .and_then(DeclVal::as_str)
                                    .unwrap_or("")
                                    .to_string(),
                                m.get("negativeOutput")
                                    .and_then(DeclVal::as_str)
                                    .unwrap_or("")
                                    .to_string(),
                            )
                        });
                    let expected_output = if rw.is_some() {
                        None
                    } else {
                        Some(resolve_val(
                            fs.get("expectedOutput").unwrap_or(&DeclVal::Undefined),
                            &quote_exports,
                        )?)
                    };
                    let mut constraints = Vec::new();
                    for (eff_idx, actual) in [(debit_idx, "debt"), (route_credit_idx, "output")] {
                        if let Some(em) = effects[eff_idx].as_object() {
                            for (field, op) in
                                [("equals", "eq"), ("minimum", "gte"), ("maximum", "lte")]
                            {
                                if let Some(v) =
                                    em.get(field).filter(|v| !matches!(v, DeclVal::Undefined))
                                {
                                    constraints.push(IrConstraint {
                                        actual: actual.to_string(),
                                        operator: op.to_string(),
                                        value: v.clone(),
                                    });
                                }
                            }
                        }
                    }
                    Some(IrFramedSettlement {
                        payment_amount: pay_amt,
                        payment_program: pay_prog_bytes,
                        payment_input_debt: pay_in_debt,
                        executor: executor_str.to_string(),
                        token_in: route_token_in.to_string(),
                        token_out: route_token_out.to_string(),
                        recipient: if fs.get("recipient").and_then(DeclVal::as_str)
                            == Some("executor")
                        {
                            executor_str.to_string()
                        } else {
                            route_target.to_string()
                        },
                        minimum: min_amount_out.clone(),
                        full_input: !budget_input,
                        expected_output,
                        returned_words: rw,
                        constraints,
                        native: legacy_native,
                    })
                } else {
                    None
                };
                let outer_checks: Vec<DeclVal> = spec
                    .as_object()
                    .and_then(|m| m.get("call"))
                    .and_then(DeclVal::as_object)
                    .and_then(|m| m.get("checks"))
                    .and_then(DeclVal::as_array)
                    .map(|a| a.to_vec())
                    .unwrap_or_default();
                operations.push(IrOp::Frame {
                    spec,
                    math: options.math.clone(),
                    depth: 0,
                    settlement: settlement_ctx,
                });
                for c in outer_checks {
                    operations.push(IrOp::Check(parse_ir_check(&c)?));
                }
                assert_effects(
                    &step_effects,
                    &format!("stepEffect{idx}X"),
                    None,
                    true,
                    &mut operations,
                    &folded_constants,
                )?;
                continue;
            }
            let is_cb_step = deferred
                && callback_spec.as_ref().is_some_and(|cs| {
                    cs.as_object()
                        .and_then(|m| m.get("stepId"))
                        .and_then(DeclVal::as_str)
                        == Some(sid)
                });
            let resolved_step_call = if is_cb_step {
                callback_spec
                    .as_ref()
                    .and_then(DeclVal::as_object)
                    .and_then(|m| m.get("call"))
                    .cloned()
                    .unwrap_or(DeclVal::Undefined)
            } else {
                resolve_val(&sm["call"], &quote_exports)?
            };
            validate_saves(&resolved_step_call, true, &mut saves)?;
            if resolved_step_call
                .as_object()
                .and_then(|m| m.get("when"))
                .is_some_and(|v| !matches!(v, DeclVal::Undefined))
            {
                return Err("execution step calls cannot silently skip on when".to_string());
            }
            if let Some(st) = sm
                .get("static")
                .filter(|v| !matches!(v, DeclVal::Undefined))
                && !matches!(st, DeclVal::Bool(_))
            {
                return Err("invalid execution step static flag".to_string());
            }
            if let Some(ef) = sm
                .get("effects")
                .filter(|v| !matches!(v, DeclVal::Undefined))
                && ef.as_array().is_none()
            {
                return Err("step effects must be an array".to_string());
            }
            let is_static = matches!(sm.get("static"), Some(DeclVal::Bool(true)));
            let has_step_effects = sm
                .get("effects")
                .and_then(DeclVal::as_array)
                .is_some_and(|a| !a.is_empty());
            if deferred {
                if is_cb_step {
                    if is_static || has_step_effects {
                        return Err(
                            "terminal deferred step requires its dedicated callback invariants"
                                .to_string(),
                        );
                    }
                    let cb_sp = callback_spec
                        .clone()
                        .ok_or_else(|| "missing deferred spec".to_string())?;
                    let cb_inner = cb_sp
                        .as_object()
                        .and_then(|m| m.get("callback"))
                        .and_then(DeclVal::as_object)
                        .ok_or_else(|| "invalid deferred declaration".to_string())?;
                    let exp_out = cb_inner
                        .get("expectedOutput")
                        .cloned()
                        .unwrap_or(DeclVal::Undefined);
                    let exp_debt = cb_inner
                        .get("expectedDebt")
                        .cloned()
                        .unwrap_or(DeclVal::Undefined);
                    if let Some(ref qres) = quote_result {
                        operations.push(IrOp::Check(IrCheck {
                            left: exp_out.clone(),
                            operator: "eq".to_string(),
                            right: qres.clone(),
                        }));
                    }
                    let req_m = request
                        .and_then(DeclVal::as_object)
                        .ok_or_else(|| "invalid deferred payment amount".to_string())?;
                    let pay_amt = match req_m.get("paymentAmount") {
                        Some(DeclVal::BigInt(bi)) => bi.clone(),
                        _ => return Err("invalid deferred payment amount".to_string()),
                    };
                    let pay_prog = req_m
                        .get("paymentProgram")
                        .and_then(DeclVal::as_str)
                        .ok_or_else(|| "invalid deferred payment program".to_string())?;
                    let pay_prog_bytes = hex_to_bytes_strict(pay_prog)?;
                    let pay_in_debt =
                        req_m.get("paymentInput").and_then(DeclVal::as_str) == Some("debt");
                    operations.push(IrOp::Callback {
                        spec: cb_sp,
                        executor: executor_str.to_string(),
                        route: route_val.clone(),
                        payment_amount: pay_amt,
                        payment_program: pay_prog_bytes,
                        payment_input_debt: pay_in_debt,
                        full_input: !budget_input,
                    });
                    let floor = if min_amount_out > BigInt::from(0u8) {
                        min_amount_out.clone()
                    } else {
                        BigInt::from(1u8)
                    };
                    operations.push(IrOp::Check(IrCheck {
                        left: exp_out.clone(),
                        operator: "gte".to_string(),
                        right: DeclVal::BigInt(floor),
                    }));
                    for (eff_idx, actual) in [(debit_idx, &exp_debt), (route_credit_idx, &exp_out)]
                    {
                        if let Some(em) = effects[eff_idx].as_object() {
                            if let Some(eq_v) = em
                                .get("equals")
                                .filter(|v| !matches!(v, DeclVal::Undefined))
                            {
                                operations.push(IrOp::Check(IrCheck {
                                    left: actual.clone(),
                                    operator: "eq".to_string(),
                                    right: eq_v.clone(),
                                }));
                            }
                            if let Some(min_v) = em
                                .get("minimum")
                                .filter(|v| !matches!(v, DeclVal::Undefined))
                            {
                                operations.push(IrOp::Check(IrCheck {
                                    left: actual.clone(),
                                    operator: "gte".to_string(),
                                    right: min_v.clone(),
                                }));
                            }
                            if let Some(max_v) = em
                                .get("maximum")
                                .filter(|v| !matches!(v, DeclVal::Undefined))
                            {
                                operations.push(IrOp::Check(IrCheck {
                                    left: max_v.clone(),
                                    operator: "gte".to_string(),
                                    right: actual.clone(),
                                }));
                            }
                        }
                    }
                    continue;
                }
                if !is_static
                    || sm
                        .get("approval")
                        .is_some_and(|v| !matches!(v, DeclVal::Undefined))
                    || has_step_effects
                {
                    return Err("deferred preparation must be read-only calls or math".to_string());
                }
            }

            let step_effects =
                resolve_step_effects(sm.get("effects"), &|e| resolve_val(e, &quote_exports))?;

            // Immutable static topology folding optimization.
            if !deferred
                && is_static
                && sm
                    .get("approval")
                    .is_none_or(|v| matches!(v, DeclVal::Undefined))
                && step_effects.is_empty()
                && !has_envelopes
                && let Some(ref folded_map) = options.folded_static_call_results
            {
                let cand = substitute_folded(&resolved_step_call, &folded_constants);
                let cm = check_allowed_keys(
                    &cand,
                    &["target", "signature", "args", "save", "checks", "when"],
                    "call",
                )?;
                let all_numeric_saves = cm
                    .get("save")
                    .and_then(DeclVal::as_object)
                    .is_none_or(|m| m.values().all(|v| parse_safe_int(v).is_some()));
                if let (Some(ct), Some(cs), Some(ca)) = (
                    cm.get("target").and_then(DeclVal::as_str),
                    cm.get("signature").and_then(DeclVal::as_str),
                    cm.get("args").and_then(DeclVal::as_array),
                ) && is_immutable_topology_static_call(ct, route_target, cs)
                    && all_numeric_saves
                {
                    let enc = encode_declarative_call(cs, ca, true)?;
                    if enc.patches.is_empty() {
                        let ckey = format!(
                            "{}:{}",
                            fast_lower_address(ct)?,
                            enc.data.to_ascii_lowercase()
                        );
                        if let Some(raw_hex) = folded_map.get(&ckey) {
                            if raw_hex == "reverted" {
                                return Err(
                                    "immutable static topology call reverted on pool".to_string()
                                );
                            }
                            let raw_bytes = hex_to_bytes_strict(raw_hex)
                                .map_err(|_| "invalid folded static return data".to_string())?;
                            let compiled = compiled_call_signature(cs)?;
                            let out_words =
                                declarative_static_return_words(&compiled.function.outputs)?;
                            if raw_bytes.len() < out_words.len() * 32 {
                                return Err("short static topology return data".to_string());
                            }
                            let out_types: Vec<DynSolType> = compiled
                                .function
                                .outputs
                                .iter()
                                .map(param_to_dyn_sol_type)
                                .collect::<Result<_, _>>()?;
                            DynSolType::Tuple(out_types)
                                .abi_decode_params(&raw_bytes)
                                .map_err(|e| format!("ABI decode failed: {e}"))?;
                            if let Some(sv) = cm.get("save").and_then(DeclVal::as_object) {
                                for (sname, idx_v) in sv {
                                    let idx = parse_safe_int(idx_v)
                                        .ok_or_else(|| "declared return word".to_string())?;
                                    if idx < 0 || (idx as usize) >= out_words.len() {
                                        return Err("declared return word".to_string());
                                    }
                                    let wstart = (idx as usize) * 32;
                                    let word_val = BigInt::from_bytes_be(
                                        Sign::Plus,
                                        &raw_bytes[wstart..wstart + 32],
                                    );
                                    folded_constants.insert(sname.clone(), word_val);
                                }
                            }
                            if let Some(chks) = cm.get("checks").and_then(DeclVal::as_array) {
                                for rc in chks {
                                    let sc = substitute_folded(rc, &folded_constants);
                                    let chk = parse_ir_check(&sc)?;
                                    if !is_runtime_ref(&chk.left) && !is_runtime_ref(&chk.right) {
                                        assert_folded_check(&chk)?;
                                    } else {
                                        operations.push(IrOp::Check(chk));
                                    }
                                }
                            }
                            continue;
                        }
                    }
                }
            }

            capture_effects(&step_effects, &format!("stepEffect{idx}X"), &mut operations)?;
            if !has_envelopes {
                add_step(
                    &resolved_step_call,
                    sm.get("approval"),
                    is_static,
                    true,
                    &mut operations,
                    &folded_constants,
                )?;
            } else {
                let mut nested_ops = Vec::new();
                add_step(
                    &resolved_step_call,
                    sm.get("approval"),
                    false,
                    true,
                    &mut nested_ops,
                    &folded_constants,
                )?;
                let nested_prog = emit_ir(&nested_ops, 2, None, None)?;
                let guarded = wrap_conservation(nested_prog, &sm["envelopes"], &folded_constants)?;
                let step_amt = match sm.get("input") {
                    None | Some(DeclVal::Undefined) => make_runtime_ref("amountIn"),
                    Some(inp_v) => resolve_val(inp_v, &quote_exports)?,
                };
                operations.push(IrOp::GuardedProgram {
                    executor: checksum_address(executor_str)?,
                    bytes: guarded.bytes()?,
                    amount: Some(step_amt),
                });
            }
            assert_effects(
                &step_effects,
                &format!("stepEffect{idx}X"),
                None,
                true,
                &mut operations,
                &folded_constants,
            )?;
        }
    }

    assert_effects(
        &measured_effects,
        "effect",
        route_credit_measured_idx,
        true,
        &mut operations,
        &folded_constants,
    )?;

    if let Some(qres) = quote_result
        && !deferred
    {
        operations.push(IrOp::Check(IrCheck {
            left: make_runtime_ref(&format!("effect{route_credit_idx}Delta")),
            operator: "eq".to_string(),
            right: qres,
        }));
    }
    if debt_delivery {
        operations.push(IrOp::Check(IrCheck {
            left: make_runtime_ref(&format!("effect{route_credit_idx}Delta")),
            operator: "eq".to_string(),
            right: make_runtime_ref("settlementDebt"),
        }));
    }

    let mut compiled = emit_ir(
        &operations,
        ver as u8,
        None,
        fixed_settlement_input.as_ref(),
    )?;
    if let Some(envelopes) = def
        .get("envelopes")
        .filter(|v| !matches!(v, DeclVal::Undefined))
    {
        compiled = wrap_conservation(compiled, envelopes, &folded_constants)?;
    }
    Ok(compiled)
}

fn resolve_step_effects(
    raw: Option<&DeclVal>,
    resolve: &dyn Fn(&DeclVal) -> Result<DeclVal, String>,
) -> Result<Vec<DeclVal>, String> {
    let Some(v) = raw.filter(|v| !matches!(v, DeclVal::Undefined)) else {
        return Ok(Vec::new());
    };
    let Some(arr) = v.as_array() else {
        return Err("step effects must be an array".to_string());
    };
    let mut out = Vec::new();
    for item in arr {
        let res = resolve(item)?;
        let keep = res
            .as_object()
            .and_then(|m| m.get("when"))
            .is_none_or(|w| matches!(w, DeclVal::Undefined) || w.is_truthy());
        if keep {
            out.push(res);
        }
    }
    Ok(out)
}

// ─── BotVM Register-Allocating Emitter ─────────────────────────────────────

struct DeferredCallbackCtx<'a> {
    spec: &'a DeclVal,
    executor: &'a str,
    route: &'a DeclVal,
    payment_amount: &'a BigInt,
    payment_program: &'a [u8],
    payment_input_debt: bool,
    full_input: bool,
}

struct EmitterState {
    program: RuntimeAmountProgram,
    version: u8,
    slots: IndexMap<String, u8>,
    used: [bool; 16],
    native_frame: Option<(NativeSides, String, [u8; 4])>,
}

impl EmitterState {
    fn new(version: u8, fixed_settlement_input: Option<&BigInt>) -> Result<Self, String> {
        let mut program = RuntimeAmountProgram::new();
        program.constant(14, &BigInt::from(0u8))?;
        program.constant(15, &BigInt::from(1u8))?;
        let mut slots = IndexMap::new();
        slots.insert("amountIn".to_string(), 0);
        let mut used = [false; 16];
        used[0] = true;
        used[14] = true;
        used[15] = true;
        if let Some(fixed) = fixed_settlement_input {
            slots.insert("settlementDebt".to_string(), 0);
            slots.insert("amountIn".to_string(), 1);
            used[1] = true;
            program.constant(1, fixed)?;
        }
        Ok(Self {
            program,
            version,
            slots,
            used,
            native_frame: None,
        })
    }

    fn take(&mut self) -> Result<u8, String> {
        for n in 1u8..16 {
            if !self.used[n as usize] {
                self.used[n as usize] = true;
                return Ok(n);
            }
        }
        Err("declared execution exceeds register budget".to_string())
    }

    fn save(&mut self, name: &str) -> Result<u8, String> {
        if !is_ident(name) || name == "amountIn" || name == "settlementDebt" || is_forbidden(name) {
            return Err("invalid runtime capture name".to_string());
        }
        if let Some(&prior) = self.slots.get(name) {
            return Ok(prior);
        }
        let r = self.take()?;
        self.slots.insert(name.to_string(), r);
        Ok(r)
    }

    fn word(&mut self, val: &DeclVal) -> Result<(u8, bool), String> {
        if is_runtime_ref(val) {
            let m = check_allowed_keys(val, &["runtime"], "runtime reference")?;
            let rname = m
                .get("runtime")
                .and_then(DeclVal::as_str)
                .ok_or_else(|| "invalid runtime reference".to_string())?;
            let reg = self
                .slots
                .get(rname)
                .copied()
                .ok_or_else(|| format!("unknown runtime capture {rname}"))?;
            return Ok((reg, false));
        }
        let n = parse_uint_val(val)?;
        if n == BigInt::from(0u8) {
            return Ok((14, false));
        }
        if n == BigInt::from(1u8) {
            return Ok((15, false));
        }
        let reg = self.take()?;
        self.program.constant(reg, &n)?;
        Ok((reg, true))
    }

    fn release(&mut self, item: (u8, bool)) {
        if item.1 {
            self.used[item.0 as usize] = false;
        }
    }

    fn emit_check(&mut self, chk: &IrCheck) -> Result<(), String> {
        let left = self.word(&chk.left)?;
        let right = self.word(&chk.right)?;
        match chk.operator.as_str() {
            "eq" => {
                self.program.equal(left.0, right.0)?;
            }
            "gte" => {
                let r = self.take()?;
                self.program.math(RuntimeMathOp::Sub, r, left.0, right.0)?;
                self.used[r as usize] = false;
            }
            _ => return Err("unknown declared runtime comparison".to_string()),
        }
        self.release(left);
        self.release(right);
        Ok(())
    }

    fn emit_call(
        &mut self,
        call: &IrCall,
        is_static: bool,
        extra_cb: Option<(usize, usize)>,
        extra_patches: &[(usize, u8)],
        error_signature: Option<&str>,
    ) -> Result<(), String> {
        let rollback = match error_signature {
            None => None,
            Some(es) => Some(parse_quote_error_signature(es)?),
        };
        let compiled = compiled_call_signature(&call.signature)?;
        if compiled.function.inputs.len() != call.args.len() {
            return Err("declared call arguments".to_string());
        }
        let mut patches: Vec<(usize, u8)> = Vec::new();
        let mut temporaries: Vec<(u8, bool)> = Vec::new();
        let data_bytes: Vec<u8> = if self.version == 2 {
            let encoded = encode_declarative_call(&call.signature, &call.args, true)?;
            for patch in &encoded.patches {
                if patch.signed && patch.reference == "amountIn" {
                    let bits = patch.bits.unwrap_or(256) as usize;
                    let bound = (BigInt::from(1u8) << (bits - 1)) - BigInt::from(1u8);
                    self.emit_check(&IrCheck {
                        left: DeclVal::BigInt(bound),
                        operator: "gte".to_string(),
                        right: make_runtime_ref("amountIn"),
                    })?;
                }
                let item = self.word(&make_runtime_ref(&patch.reference))?;
                if let Some(bits) = patch.bits {
                    if !patch.signed {
                        let bound = (BigInt::from(1u8) << (bits as usize)) - BigInt::from(1u8);
                        self.emit_check(&IrCheck {
                            left: DeclVal::BigInt(bound),
                            operator: "gte".to_string(),
                            right: make_runtime_ref(&patch.reference),
                        })?;
                    } else {
                        let upper = self.take()?;
                        let sign = self.take()?;
                        let shift = self.word(&DeclVal::BigInt(BigInt::from(bits - 1)))?;
                        self.program
                            .math(RuntimeMathOp::Shr, upper, item.0, shift.0)?;
                        self.release(shift);
                        let sign_shift = self.word(&DeclVal::BigInt(BigInt::from(255u16)))?;
                        self.program
                            .math(RuntimeMathOp::Shr, sign, item.0, sign_shift.0)?;
                        self.release(sign_shift);
                        let mask_v =
                            (BigInt::from(1u8) << (257usize - bits as usize)) - BigInt::from(1u8);
                        let mask = self.word(&DeclVal::BigInt(mask_v))?;
                        self.program
                            .math(RuntimeMathOp::Mul, sign, sign, mask.0)?
                            .equal(upper, sign)?;
                        self.release(mask);
                        self.used[upper as usize] = false;
                        self.used[sign as usize] = false;
                    }
                }
                temporaries.push(item);
                patches.push((patch.offset, item.0));
            }
            hex_to_bytes_strict(&encoded.data)?
        } else {
            let mut dyn_vals = Vec::with_capacity(call.args.len());
            let all_scalar = compiled
                .function
                .inputs
                .iter()
                .all(|p| is_scalar_word_type(&canonical_param_type(p)));
            for (idx, (p, v)) in compiled
                .function
                .inputs
                .iter()
                .zip(call.args.iter())
                .enumerate()
            {
                let dty = param_to_dyn_sol_type(p)?;
                if is_runtime_ref(v) {
                    if !all_scalar {
                        return Err(
                            "dynamic runtime ABI arguments require a declared tuple encoder"
                                .to_string(),
                        );
                    }
                    let item = self.word(v)?;
                    temporaries.push(item);
                    patches.push((4 + idx * 32, item.0));
                    let canon = canonical_param_type(p);
                    let ph = if canon == "address" {
                        DeclVal::String(ZERO_ADDRESS.to_string())
                    } else if canon == "bool" {
                        DeclVal::Bool(false)
                    } else {
                        DeclVal::BigInt(BigInt::from(0u8))
                    };
                    dyn_vals.push(decl_to_dyn_sol(&dty, &ph)?);
                } else {
                    dyn_vals.push(decl_to_dyn_sol(&dty, v).map_err(|e| {
                        if e.starts_with("TypeError:") {
                            e
                        } else {
                            format!("TypeError: {e}")
                        }
                    })?);
                }
            }
            compiled
                .function
                .abi_encode_input(&dyn_vals)
                .map_err(|e| format!("TypeError: ABI encode failed: {e}"))?
        };

        let val_item = match &call.value {
            None => None,
            Some(v) => {
                let item = self.word(v)?;
                temporaries.push(item);
                Some(item)
            }
        };
        patches.extend_from_slice(extra_patches);
        let target_cs = checksum_address(&call.target)?;
        self.program.call(
            &target_cs,
            &data_bytes,
            &RuntimeCallOptions {
                is_static,
                value_reg: val_item.map(|x| x.0),
                patches,
                callback: extra_cb,
                revert_bytes: rollback.as_ref().map(|_| 36),
            },
        )?;
        for t in temporaries {
            self.release(t);
        }
        if let Some(ref rb) = rollback {
            let actual = self.take()?;
            let shift = self.word(&DeclVal::BigInt(BigInt::from(224u16)))?;
            let sel_n = BigInt::from_bytes_be(Sign::Plus, &rb.selector().0);
            let sel = self.word(&DeclVal::BigInt(sel_n))?;
            self.program
                .load(actual, 0)?
                .math(RuntimeMathOp::Shr, actual, actual, shift.0)?
                .equal(actual, sel.0)?;
            self.used[actual as usize] = false;
            self.release(shift);
            self.release(sel);
        }
        let has_word_save = call.save.values().any(|s| matches!(s, SaveSlot::Word(_)));
        let outputs = if has_word_save {
            if let Some(ref rb) = rollback {
                declarative_static_return_words(&rb.inputs)?
            } else {
                declarative_static_return_words(&compiled.function.outputs)?
            }
        } else {
            Vec::new()
        };
        let mut array_length: Option<usize> = None;
        for (sname, slot) in &call.save {
            if is_reserved_effect_capture(sname) {
                return Err("reserved effect capture name".to_string());
            }
            match slot {
                SaveSlot::Word(idx) => {
                    if *idx >= outputs.len() {
                        return Err("declared return word".to_string());
                    }
                    let reg = self.save(sname)?;
                    let base = if rollback.is_some() { 4 } else { 0 };
                    self.program.load(reg, base + idx * 32)?;
                }
                SaveSlot::ArrayElem {
                    array_index,
                    length,
                } => {
                    let valid_arr = rollback.is_none()
                        && compiled.function.outputs.len() == 1
                        && strip_array_suffixes(compiled.function.outputs[0].ty.as_str())
                            .is_some_and(|(_, dims)| {
                                dims.len() == 1
                                    && dims[0].is_none()
                                    && peel_outer_array_param(&compiled.function.outputs[0])
                                        .is_ok_and(|c| {
                                            is_scalar_word_type(&canonical_param_type(&c))
                                        })
                            })
                        && (1..=256).contains(length)
                        && array_index < length
                        && array_length.is_none_or(|al| al == *length);
                    if !valid_arr {
                        return Err(
                            "array return capture requires one bounded scalar array".to_string()
                        );
                    }
                    if array_length.is_none() {
                        let tmp = self.take()?;
                        let off = self.word(&DeclVal::BigInt(BigInt::from(32u16)))?;
                        let sz = self.word(&DeclVal::BigInt(BigInt::from(*length)))?;
                        self.program
                            .load(tmp, 0)?
                            .equal(tmp, off.0)?
                            .load(tmp, 32)?
                            .equal(tmp, sz.0)?;
                        self.used[tmp as usize] = false;
                        self.release(off);
                        self.release(sz);
                        array_length = Some(*length);
                    }
                    let reg = self.save(sname)?;
                    self.program.load(reg, 64 + array_index * 32)?;
                }
            }
        }
        Ok(())
    }

    fn emit_callback_frame(
        &mut self,
        spec: &DeclVal,
        math: Option<&BoundRuntimeMath>,
        depth: usize,
        settlement: Option<&IrFramedSettlement>,
    ) -> Result<(), String> {
        let top = spec
            .as_object()
            .ok_or_else(|| "invalid callback frame definition".to_string())?;
        let outer_call_m = top["call"]
            .as_object()
            .ok_or_else(|| "invalid callback frame outer call".to_string())?;
        let cb = top["callback"]
            .as_object()
            .ok_or_else(|| "invalid callback frame body".to_string())?;
        let cb_sig = cb["signature"].as_str().unwrap_or("");
        let cb_da = parse_safe_int(&cb["dataArgument"]).unwrap_or(-1);
        let incoming = callback_bytes_argument(cb_sig, cb_da)?;
        let cb_steps = cb["steps"]
            .as_array()
            .ok_or_else(|| "callback step budget".to_string())?;
        let cont_indices: Vec<usize> = cb_steps
            .iter()
            .enumerate()
            .filter_map(|(i, s)| {
                s.as_object()
                    .and_then(|m| m.get("continuation"))
                    .filter(|v| !matches!(v, DeclVal::Undefined))
                    .map(|_| i)
            })
            .collect();
        let has_nested_frame = cb_steps.iter().any(|s| {
            s.as_object()
                .and_then(|m| m.get("frame"))
                .is_some_and(|v| !matches!(v, DeclVal::Undefined))
        });
        if cont_indices.len() > 1
            || (settlement.is_some() && (cont_indices.len() != 1 || has_nested_frame))
        {
            return Err("framed settlement requires one direct callback continuation".to_string());
        }

        let mut ops: Vec<IrOp> = Vec::new();
        let mut opening: Option<(DeclVal, DeclVal, DeclVal, Option<DeclVal>)> = None;
        if let Some(s) = settlement {
            if depth != 0 || s.payment_amount <= BigInt::from(0u8) || s.payment_amount > max_u256()
            {
                return Err("invalid framed settlement context".to_string());
            }
            if let Some(nat) = s.native {
                let nb_indices: Vec<usize> = cb_steps
                    .iter()
                    .enumerate()
                    .filter_map(|(i, st)| {
                        st.as_object()
                            .and_then(|m| m.get("nativeBoundary"))
                            .filter(|v| !matches!(v, DeclVal::Undefined))
                            .map(|_| i)
                    })
                    .collect();
                let cont_at = cont_indices[0];
                let bad = nb_indices.len() != 1
                    || outer_call_m
                        .get("value")
                        .is_some_and(|v| !matches!(v, DeclVal::Undefined));
                if bad {
                    return Err(
                        "native callback boundary must surround its continuation in asset order"
                            .to_string(),
                    );
                }
                let nb_at = nb_indices[0];
                let nb_m = cb_steps[nb_at]
                    .as_object()
                    .and_then(|m| m.get("nativeBoundary"))
                    .and_then(DeclVal::as_object)
                    .ok_or_else(|| "invalid native callback boundary".to_string())?;
                let nb_kind = nb_m.get("kind").and_then(DeclVal::as_str).unwrap_or("");
                let cont_debt = cb_steps[cont_at]
                    .as_object()
                    .and_then(|m| m.get("continuation"))
                    .and_then(DeclVal::as_object)
                    .and_then(|m| m.get("debt"))
                    .ok_or_else(|| "invalid callback continuation".to_string())?;
                if nat.input
                    && (nb_kind != "unwrap-payment"
                        || nb_at < cont_at
                        || frame_word_key(&nb_m["debt"])? != frame_word_key(cont_debt)?
                        || !s.recipient.eq_ignore_ascii_case(&s.executor))
                {
                    return Err(
                        "native callback boundary must surround its continuation in asset order"
                            .to_string(),
                    );
                }
                if nat.output && (nb_kind != "wrap-output" || nb_at > cont_at) {
                    return Err(
                        "native callback boundary must surround its continuation in asset order"
                            .to_string(),
                    );
                }
            } else if cb_steps.iter().any(|st| {
                st.as_object().is_some_and(|m| {
                    m.get("nativeBoundary")
                        .is_some_and(|v| !matches!(v, DeclVal::Undefined))
                        && m.get("when") != Some(&DeclVal::Bool(false))
                })
            }) {
                return Err("native callback boundary on an ERC20 route".to_string());
            }
            let cap_bal = |state: &mut EmitterState,
                           cname: &str,
                           tok: &str,
                           acct: &str|
             -> Result<DeclVal, String> {
                let r = state.save(cname)?;
                if tok == ZERO_ADDRESS {
                    if !fast_same_address(acct, &s.executor)? {
                        return Err("native callback capture requires executor account".to_string());
                    }
                    state.program.native_balance(r)?;
                } else {
                    let cd = hex_to_bytes_strict(&fast_balance_of_calldata(acct)?)?;
                    state.program.call(
                        tok,
                        &cd,
                        &RuntimeCallOptions {
                            is_static: true,
                            ..Default::default()
                        },
                    )?;
                    state.program.load(r, 0)?;
                }
                Ok(make_runtime_ref(cname))
            };
            let op_in = cap_bal(self, "frameOpeningInput", &s.token_in, &s.executor)?;
            let op_out = cap_bal(self, "frameOpeningOutput", &s.token_out, &s.executor)?;
            let op_rec = cap_bal(self, "frameOpeningRecipient", &s.token_in, &s.recipient)?;
            let op_nat = if s.native.is_some() {
                let r = self.save("frameOpeningNative")?;
                self.program.native_balance(r)?;
                Some(make_runtime_ref("frameOpeningNative"))
            } else {
                None
            };
            ops.push(IrOp::Seed {
                name: "frameInputBefore".to_string(),
                value: op_in.clone(),
            });
            ops.push(IrOp::Seed {
                name: "frameOutputBefore".to_string(),
                value: op_out.clone(),
            });
            ops.push(IrOp::Seed {
                name: "frameRecipientBefore".to_string(),
                value: op_rec.clone(),
            });
            if let Some((ref dname, ref nname)) = s.returned_words {
                let outer_sig = outer_call_m["signature"].as_str().unwrap_or("");
                let outer_fn = compiled_call_signature(outer_sig)?.function;
                let saves_m = outer_call_m.get("save").and_then(DeclVal::as_object);
                let d_idx = saves_m.and_then(|m| m.get(dname)).and_then(parse_safe_int);
                let c_idx = saves_m.and_then(|m| m.get(nname)).and_then(parse_safe_int);
                let d_ok = d_idx.is_some_and(|i| {
                    i >= 0
                        && (i as usize) < outer_fn.outputs.len()
                        && canonical_param_type(&outer_fn.outputs[i as usize]) == "int256"
                });
                let c_ok = c_idx.is_some_and(|i| {
                    i >= 0
                        && (i as usize) < outer_fn.outputs.len()
                        && canonical_param_type(&outer_fn.outputs[i as usize]) == "int256"
                });
                if d_idx == c_idx || !d_ok || !c_ok {
                    return Err("settlement requires two distinct signed return words".to_string());
                }
            } else if let Some(ref eo) = s.expected_output {
                ops.push(IrOp::Seed {
                    name: "frameExpectedOutput".to_string(),
                    value: eo.clone(),
                });
            }
            if let Some(ref on) = op_nat {
                ops.push(IrOp::Seed {
                    name: "frameNativeBefore".to_string(),
                    value: on.clone(),
                });
                ops.push(IrOp::NativeOpen { context: s.clone() });
            }
            opening = Some((op_in, op_out, op_rec, op_nat));
        }

        ops.push(IrOp::Argument {
            name: "frameSelector".to_string(),
            index: -1,
            ty: "bytes4".to_string(),
            encoding: "word".to_string(),
        });
        let accepted = callback_selectors(cb)?;
        if accepted.len() == 1 {
            ops.push(IrOp::Check(IrCheck {
                left: make_runtime_ref("frameSelector"),
                operator: "eq".to_string(),
                right: DeclVal::BigInt(accepted[0].clone()),
            }));
        } else {
            let mut prev = DeclVal::BigInt(BigInt::from(0u8));
            for (i, sel) in accepted.iter().enumerate() {
                let mname = format!("frameSelectorMatch{i}");
                let sname = format!("frameSelectorSum{i}");
                ops.push(IrOp::Math {
                    name: mname.clone(),
                    op: RuntimeMathOp::Eq,
                    left: make_runtime_ref("frameSelector"),
                    right: DeclVal::BigInt(sel.clone()),
                });
                ops.push(IrOp::Math {
                    name: sname.clone(),
                    op: RuntimeMathOp::Add,
                    left: prev,
                    right: make_runtime_ref(&mname),
                });
                prev = make_runtime_ref(&sname);
            }
            ops.push(IrOp::Check(IrCheck {
                left: prev,
                operator: "eq".to_string(),
                right: DeclVal::BigInt(BigInt::from(1u8)),
            }));
        }
        if let Some(caps) = cb["captures"].as_object() {
            for (k, v) in caps {
                ops.push(IrOp::Seed {
                    name: k.clone(),
                    value: v.clone(),
                });
            }
        }
        if let Some(args) = cb["arguments"].as_array() {
            for arg in args {
                let am = arg
                    .as_object()
                    .ok_or_else(|| "invalid callback argument".to_string())?;
                let aidx = parse_safe_int(&am["index"]).unwrap_or(-1);
                let aname = am["name"].as_str().unwrap_or("").to_string();
                let enc = am["encoding"].as_str().unwrap_or("word").to_string();
                let ty = canonical_param_type(&incoming.function.inputs[aidx as usize]);
                ops.push(IrOp::Argument {
                    name: aname.clone(),
                    index: aidx,
                    ty,
                    encoding: enc,
                });
                for (key, op) in [("equals", "eq"), ("minimum", "gte"), ("maximum", "gte")] {
                    if let Some(v) = am.get(key).filter(|v| !matches!(v, DeclVal::Undefined)) {
                        ops.push(IrOp::Check(IrCheck {
                            left: if key == "maximum" {
                                v.clone()
                            } else {
                                make_runtime_ref(&aname)
                            },
                            operator: op.to_string(),
                            right: if key == "maximum" {
                                make_runtime_ref(&aname)
                            } else {
                                v.clone()
                            },
                        }));
                    }
                }
            }
        }
        for step in cb_steps {
            let sm = step
                .as_object()
                .ok_or_else(|| "invalid callback step".to_string())?;
            if let Some(w) = sm.get("when").filter(|v| !matches!(v, DeclVal::Undefined))
                && !matches!(w, DeclVal::Bool(_))
            {
                return Err("callback condition must resolve to boolean".to_string());
            }
            let has_cont = sm
                .get("continuation")
                .is_some_and(|v| !matches!(v, DeclVal::Undefined));
            let has_nb = sm
                .get("nativeBoundary")
                .is_some_and(|v| !matches!(v, DeclVal::Undefined));
            if has_cont && settlement.is_none() {
                continue;
            }
            if sm.get("when") == Some(&DeclVal::Bool(false)) {
                if (has_cont && settlement.is_some())
                    || (has_nb && settlement.is_some_and(|s| s.native.is_some()))
                {
                    return Err("framed continuation/native boundary cannot be skipped".to_string());
                }
                continue;
            }
            if let Some(c) = sm.get("call").filter(|v| !matches!(v, DeclVal::Undefined)) {
                let ir_c = parse_ir_call(c, true)?;
                let chks = ir_c.checks.clone();
                ops.push(IrOp::Call {
                    call: IrCall {
                        checks: Vec::new(),
                        ..ir_c
                    },
                    is_static: matches!(sm.get("static"), Some(DeclVal::Bool(true))),
                    error_signature: None,
                });
                for chk in chks {
                    ops.push(IrOp::Check(chk));
                }
            } else if let Some(f) = sm.get("frame").filter(|v| !matches!(v, DeclVal::Undefined)) {
                ops.push(IrOp::Frame {
                    spec: f.clone(),
                    math: math.cloned(),
                    depth: depth + 1,
                    settlement: None,
                });
            } else if let Some(c) = sm.get("check").filter(|v| !matches!(v, DeclVal::Undefined)) {
                ops.push(IrOp::Check(parse_ir_check(c)?));
            } else if has_cont {
                let s = settlement.ok_or_else(|| "missing settlement".to_string())?;
                let cm = sm["continuation"]
                    .as_object()
                    .ok_or_else(|| "invalid continuation".to_string())?;
                if s.returned_words.is_none() {
                    ops.push(IrOp::Check(IrCheck {
                        left: cm["output"].clone(),
                        operator: "eq".to_string(),
                        right: make_runtime_ref("frameExpectedOutput"),
                    }));
                }
                for c in &s.constraints {
                    let actual = if c.actual == "debt" {
                        cm["debt"].clone()
                    } else {
                        cm["output"].clone()
                    };
                    ops.push(IrOp::Check(if c.operator == "lte" {
                        IrCheck {
                            left: c.value.clone(),
                            operator: "gte".to_string(),
                            right: actual,
                        }
                    } else {
                        IrCheck {
                            left: actual,
                            operator: c.operator.clone(),
                            right: c.value.clone(),
                        }
                    }));
                }
                ops.push(IrOp::Continuation {
                    debt: cm["debt"].clone(),
                    output: cm["output"].clone(),
                    context: s.clone(),
                    after: false,
                });
            } else if has_nb {
                if settlement.is_none_or(|s| s.native.is_none()) {
                    return Err(
                        "native callback boundary requires declared deferred native settlement"
                            .to_string(),
                    );
                }
                let nb_m = sm["nativeBoundary"]
                    .as_object()
                    .ok_or_else(|| "invalid native callback boundary".to_string())?;
                ops.push(IrOp::NativeBoundary {
                    kind: nb_m["kind"].as_str().unwrap_or("").to_string(),
                    debt: nb_m.get("debt").cloned(),
                });
            } else if let Some(m) = sm.get("math").filter(|v| !matches!(v, DeclVal::Undefined)) {
                let Some(math_reg) = math else {
                    return Err("callback execution math is undefined".to_string());
                };
                let mm = m
                    .as_object()
                    .ok_or_else(|| "invalid callback math".to_string())?;
                let model = mm["model"].as_str().unwrap_or("");
                let mut bindings = IndexMap::new();
                if let Some(im) = mm["inputs"].as_object() {
                    for (k, v) in im {
                        bindings.insert(
                            k.clone(),
                            if is_runtime_ref(v) {
                                v.clone()
                            } else {
                                DeclVal::BigInt(parse_uint_val(v)?)
                            },
                        );
                    }
                }
                let mut out_names = IndexMap::new();
                if let Some(om) = mm["outputs"].as_object() {
                    for (k, v) in om {
                        out_names.insert(k.clone(), v.as_str().unwrap_or("").to_string());
                    }
                }
                let sid = sm["id"].as_str().unwrap_or("");
                let expanded =
                    math_reg.expand(model, &bindings, &out_names, &format!("Frame{depth}{sid}"))?;
                for op in expanded {
                    ops.push(IrOp::Math {
                        name: op.name,
                        op: op.op,
                        left: op.left,
                        right: op.right,
                    });
                }
                if let Some(chks) = mm.get("checks").and_then(DeclVal::as_array) {
                    for c in chks {
                        ops.push(IrOp::Check(parse_ir_check(c)?));
                    }
                }
            }
        }
        if let Some(s) = settlement {
            let cm = cb_steps[cont_indices[0]]
                .as_object()
                .and_then(|m| m.get("continuation"))
                .and_then(DeclVal::as_object)
                .ok_or_else(|| "invalid continuation".to_string())?;
            ops.push(IrOp::Continuation {
                debt: cm["debt"].clone(),
                output: cm["output"].clone(),
                context: s.clone(),
                after: true,
            });
            if s.native.is_some() {
                ops.push(IrOp::NativeClose);
            }
        }

        let mut seeds: Vec<(usize, DeclVal)> = Vec::new();
        let body = emit_ir(&ops, 2, Some(&mut seeds), None)?;
        let script = runtime_program_script(&body.bytes()?, &BigInt::from(0u8))?;
        let payload = if let Some(ret_m) = cb.get("returns").and_then(DeclVal::as_object) {
            let types = ret_m["types"]
                .as_array()
                .ok_or_else(|| "invalid callback return ABI".to_string())?;
            let vals = ret_m["values"]
                .as_array()
                .ok_or_else(|| "invalid callback return ABI".to_string())?;
            let mut dvals = Vec::with_capacity(types.len());
            for (t, v) in types.iter().zip(vals.iter()) {
                let dty = DynSolType::parse(t.as_str().unwrap_or(""))
                    .map_err(|e| format!("invalid ABI type: {e}"))?;
                dvals.push(decl_to_dyn_sol(&dty, v)?);
            }
            let ret_bytes = DynSolValue::Tuple(dvals).abi_encode_params();
            let mut combined = script;
            combined.extend_from_slice(&encode_return(&ret_bytes)?);
            combined
        } else {
            script
        };

        let outer_dl = outer_call_m
            .get("dataLayout")
            .unwrap_or(&DeclVal::Undefined);
        let cb_dl = cb.get("dataLayout").unwrap_or(&DeclVal::Undefined);
        let (out_data, out_po) = encode_callback_payload(outer_dl, &payload)?;
        let (_, in_po) = encode_callback_payload(cb_dl, &payload)?;
        let outer_da = parse_safe_int(&outer_call_m["dataArgument"]).unwrap_or(0) as usize;
        let outer_sig = outer_call_m["signature"].as_str().unwrap_or("");
        let mut outer_args = outer_call_m["args"]
            .as_array()
            .map(|a| a.to_vec())
            .unwrap_or_default();
        outer_args.insert(outer_da, DeclVal::String(out_data));
        let encoded_outer = encode_declarative_call(outer_sig, &outer_args, true)?;
        let outgoing_offset =
            callback_payload_offset(outer_sig, outer_da, &encoded_outer.data)? + out_po;
        let incoming_base = incoming_callback_base_offset(&incoming, cb_da as usize)?;
        let incoming_offset = incoming_base + in_po;

        let mut held = Vec::with_capacity(1 + seeds.len());
        held.push(self.word(&make_runtime_ref("amountIn"))?);
        for (_, sv) in &seeds {
            held.push(self.word(sv)?);
        }
        let mut extra_patches = Vec::with_capacity(1 + seeds.len());
        extra_patches.push((outgoing_offset + 1, held[0].0));
        for (i, (off, _)) in seeds.iter().enumerate() {
            extra_patches.push((outgoing_offset + 36 + off, held[i + 1].0));
        }
        let mut call_obj = outer_call_m.clone();
        call_obj.shift_remove("dataArgument");
        call_obj.shift_remove("dataLayout");
        call_obj.insert("args".to_string(), DeclVal::Array(outer_args));
        let outer_ir = parse_ir_call(&DeclVal::Object(call_obj), true)?;
        self.emit_call(
            &outer_ir,
            false,
            Some((incoming_offset, outgoing_offset)),
            &extra_patches,
            None,
        )?;
        for h in held {
            self.release(h);
        }

        if let (Some((op_in, op_out, op_rec, op_nat)), Some(s)) = (opening, settlement) {
            let cap_bal = |state: &mut EmitterState,
                           cname: &str,
                           tok: &str,
                           acct: &str|
             -> Result<DeclVal, String> {
                let r = state.save(cname)?;
                if tok == ZERO_ADDRESS {
                    state.program.native_balance(r)?;
                } else {
                    let cd = hex_to_bytes_strict(&fast_balance_of_calldata(acct)?)?;
                    state.program.call(
                        tok,
                        &cd,
                        &RuntimeCallOptions {
                            is_static: true,
                            ..Default::default()
                        },
                    )?;
                    state.program.load(r, 0)?;
                }
                Ok(make_runtime_ref(cname))
            };
            let final_in = cap_bal(self, "frameFinalInput", &s.token_in, &s.executor)?;
            self.emit_check(&IrCheck {
                left: final_in,
                operator: "eq".to_string(),
                right: op_in,
            })?;
            let final_out_ref = cap_bal(self, "frameFinalOutput", &s.token_out, &s.executor)?;
            let final_out = self.word(&final_out_ref)?;
            let before = self.word(&op_out)?;
            let paid = self.word(&DeclVal::BigInt(s.payment_amount.clone()))?;
            let expected = if let Some((ref dname, ref nname)) = s.returned_words {
                let debt_ref = make_runtime_ref(dname);
                self.emit_check(&IrCheck {
                    left: debt_ref.clone(),
                    operator: "gte".to_string(),
                    right: DeclVal::BigInt(BigInt::from(1u8)),
                })?;
                self.emit_check(&IrCheck {
                    left: make_runtime_ref("amountIn"),
                    operator: "gte".to_string(),
                    right: debt_ref.clone(),
                })?;
                let fin_rec_ref =
                    cap_bal(self, "frameReturnedRecipient", &s.token_in, &s.recipient)?;
                let fin_rec = self.word(&fin_rec_ref)?;
                let rec_before = self.word(&op_rec)?;
                let paid_debt = self.word(&debt_ref)?;
                let net = self.take()?;
                self.program
                    .math(RuntimeMathOp::Sub, net, fin_rec.0, rec_before.0)?
                    .equal(net, paid_debt.0)?;
                self.release(fin_rec);
                self.release(rec_before);
                self.release(paid_debt);
                self.used[net as usize] = false;
                let signed_ref = make_runtime_ref(nname);
                self.emit_check(&IrCheck {
                    left: signed_ref.clone(),
                    operator: "gte".to_string(),
                    right: DeclVal::BigInt(bit255()),
                })?;
                let raw = self.word(&signed_ref)?;
                let max = self.word(&DeclVal::BigInt(max_u256()))?;
                let one = self.word(&DeclVal::BigInt(BigInt::from(1u8)))?;
                let exp_r = self.take()?;
                self.program
                    .math(RuntimeMathOp::Sub, exp_r, max.0, raw.0)?
                    .math(RuntimeMathOp::Add, exp_r, exp_r, one.0)?;
                self.release(raw);
                self.release(max);
                self.release(one);
                let min_v = if s.minimum > BigInt::from(0u8) {
                    s.minimum.clone()
                } else {
                    BigInt::from(1u8)
                };
                let minimum = self.word(&DeclVal::BigInt(min_v))?;
                let guard = self.take()?;
                self.program
                    .math(RuntimeMathOp::Sub, guard, exp_r, minimum.0)?;
                self.release(minimum);
                self.used[guard as usize] = false;
                (exp_r, true)
            } else {
                let eo = s
                    .expected_output
                    .as_ref()
                    .ok_or_else(|| "missing expectedOutput".to_string())?;
                self.word(eo)?
            };
            let scratch = self.take()?;
            self.program
                .math(RuntimeMathOp::Add, scratch, before.0, expected.0)?
                .math(RuntimeMathOp::Sub, scratch, scratch, paid.0)?
                .equal(final_out.0, scratch)?;
            self.release(final_out);
            self.release(before);
            self.release(expected);
            self.release(paid);
            self.used[scratch as usize] = false;
            if let Some(on) = op_nat {
                let r = self.save("frameFinalNative")?;
                self.program.native_balance(r)?;
                self.emit_check(&IrCheck {
                    left: make_runtime_ref("frameFinalNative"),
                    operator: "eq".to_string(),
                    right: on,
                })?;
            }
        }
        Ok(())
    }

    fn emit_deferred_callback(&mut self, cfg: &DeferredCallbackCtx<'_>) -> Result<(), String> {
        let DeferredCallbackCtx {
            spec,
            executor,
            route,
            payment_amount,
            payment_program,
            payment_input_debt,
            full_input,
        } = *cfg;
        validate_declarative_deferred_definition(spec, None)?;
        if execution_native_sides(route)?.is_some() {
            return Err("native deferred execution is not declared by this compiler".to_string());
        }
        if payment_amount <= &BigInt::from(0u8) || payment_amount > &max_u256() {
            return Err("invalid deferred payment amount".to_string());
        }
        if payment_input_debt {
            return Err("debt-sized deferred continuation is not declared".to_string());
        }
        let sm = spec
            .as_object()
            .ok_or_else(|| "invalid deferred declaration".to_string())?;
        let cb = sm["callback"]
            .as_object()
            .ok_or_else(|| "invalid deferred declaration".to_string())?;
        let pay = cb["payment"]
            .as_object()
            .ok_or_else(|| "invalid deferred declaration".to_string())?;
        let rmap = route
            .as_object()
            .ok_or_else(|| "invalid route".to_string())?;
        let actor = checksum_address(executor)?;
        let token_in = checksum_address(rmap["tokenIn"].as_str().unwrap_or(""))?;
        let token_out = checksum_address(rmap["tokenOut"].as_str().unwrap_or(""))?;
        let recipient = checksum_address(pay["recipient"].as_str().unwrap_or(""))?;
        if actor == recipient || token_in == token_out {
            return Err("invalid deferred payment asset/recipient".to_string());
        }
        let cb_sig = cb["signature"].as_str().unwrap_or("");
        let cb_da = parse_safe_int(&cb["dataArgument"]).unwrap_or(0) as usize;
        let incoming = compiled_call_signature(cb_sig)?;

        let mut held = Vec::new();
        let output = self.word(&cb["expectedOutput"])?;
        held.push(output);
        let debt = self.word(&cb["expectedDebt"])?;
        held.push(debt);
        let one = self.word(&DeclVal::BigInt(BigInt::from(1u8)))?;
        held.push(one);
        let amount = self.word(&DeclVal::BigInt(payment_amount.clone()))?;
        held.push(amount);
        let before_in = self.take()?;
        held.push((before_in, true));
        let before_out = self.take()?;
        held.push((before_out, true));
        let before_native = self.take()?;
        held.push((before_native, true));
        let scratch = self.take()?;
        held.push((scratch, true));
        let other = self.take()?;
        held.push((other, true));

        self.program
            .math(RuntimeMathOp::Sub, scratch, output.0, one.0)?
            .math(RuntimeMathOp::Sub, scratch, debt.0, one.0)?
            .math(RuntimeMathOp::Sub, scratch, 0, debt.0)?;
        if full_input {
            self.program.equal(debt.0, 0)?;
        }
        let bal_cd = hex_to_bytes_strict(&fast_balance_of_calldata(&actor)?)?;
        let st_opts = RuntimeCallOptions {
            is_static: true,
            ..Default::default()
        };
        self.program
            .call(&token_in, &bal_cd, &st_opts)?
            .load(before_in, 0)?
            .call(&token_out, &bal_cd, &st_opts)?
            .load(before_out, 0)?
            .native_balance(before_native)?;

        let mut cb_prog = RuntimeAmountProgram::new();
        let mut seeds: Vec<(usize, u8)> = Vec::new();
        let seed_reg = |cp: &mut RuntimeAmountProgram,
                        seeds: &mut Vec<(usize, u8)>,
                        dst: u8,
                        parent: u8|
         -> Result<(), String> {
            seeds.push((36 + cp.current_len() + 2, parent));
            cp.constant(dst, &BigInt::from(0u8))?;
            Ok(())
        };
        cb_prog.constant(12, &BigInt::from(1u8))?;
        seed_reg(&mut cb_prog, &mut seeds, 8, output.0)?;
        seed_reg(&mut cb_prog, &mut seeds, 9, debt.0)?;
        seed_reg(&mut cb_prog, &mut seeds, 10, before_in)?;
        seed_reg(&mut cb_prog, &mut seeds, 11, before_out)?;
        let sel_n = BigInt::from_bytes_be(Sign::Plus, &incoming.selector_bytes);
        cb_prog
            .calldata(2, 0)?
            .constant(3, &BigInt::from(224u16))?
            .math(RuntimeMathOp::Shr, 2, 2, 3)?
            .constant(3, &sel_n)?
            .equal(2, 3)?;
        for binding in cb["bindings"].as_array().unwrap_or(&[]) {
            let bm = binding
                .as_object()
                .ok_or_else(|| "invalid binding".to_string())?;
            let eq_v = &bm["equals"];
            if is_runtime_ref(eq_v) {
                let r = self.word(eq_v)?;
                held.push(r);
                seed_reg(&mut cb_prog, &mut seeds, 3, r.0)?;
            } else {
                let n =
                    parse_uint_val(eq_v).map_err(|_| "callback binding word bounds".to_string())?;
                cb_prog.constant(3, &n)?;
            }
            let aidx = parse_safe_int(&bm["argument"]).unwrap_or(0) as usize;
            cb_prog.calldata(2, 4 + aidx * 32)?.equal(2, 3)?;
        }
        let debt_arg = parse_safe_int(&cb["debtArgument"]).unwrap_or(0) as usize;
        let out_arg = parse_safe_int(&cb["outputArgument"]).unwrap_or(0) as usize;
        cb_prog
            .calldata(1, 4 + debt_arg * 32)?
            .equal(1, 9)?
            .math(RuntimeMathOp::Sub, 2, 1, 12)?;
        cb_prog.math(RuntimeMathOp::Sub, 2, 0, 1)?;
        cb_prog
            .calldata(2, 4 + out_arg * 32)?
            .equal(2, 8)?
            .call(&token_out, &bal_cd, &st_opts)?
            .load(6, 0)?
            .math(RuntimeMathOp::Sub, 7, 6, 11)?
            .equal(7, 8)?
            .constant(3, payment_amount)?
            .math(RuntimeMathOp::Sub, 7, 7, 3)?;

        // runtimeDeferredPayment
        let mut dp = RuntimeAmountProgram::new();
        dp.constant(5, &BigInt::from(0u8))?
            .call(&token_out, &bal_cd, &st_opts)?
            .load(6, 0)?
            .math(RuntimeMathOp::Sub, 7, 6, 5)?
            .constant(2, &BigInt::from(0u8))?
            .math(RuntimeMathOp::Add, 1, 0, 2)?
            .math(RuntimeMathOp::Sub, 2, 0, 1)?
            .constant(3, payment_amount)?
            .run(payment_program, 3, 4, false)?
            .equal(4, 1)?;
        let dp_bytes = dp.bytes()?;
        let payment_start = cb_prog.current_len() + 7;
        seeds.push((payment_start + 3, other));
        cb_prog
            .run(&dp_bytes, 0, 4, false)?
            .call(&token_in, &bal_cd, &st_opts)?
            .load(3, 0)?
            .math(RuntimeMathOp::Sub, 3, 3, 10)?
            .equal(3, 0)?;

        let pay_mode = pay["mode"].as_str().unwrap_or("");
        let req_bool = matches!(pay.get("requireBool"), Some(DeclVal::Bool(true)));
        let ver_allow = matches!(pay.get("verifyAllowance"), Some(DeclVal::Bool(true)));
        if pay_mode == "transfer" {
            let rec_bal = hex_to_bytes_strict(&fast_balance_of_calldata(&recipient)?)?;
            let xfer_cd =
                hex_to_bytes_strict(&fast_transfer_calldata(&recipient, &BigInt::from(0u8))?)?;
            cb_prog
                .call(&token_in, &rec_bal, &st_opts)?
                .load(6, 0)?
                .math(RuntimeMathOp::Sub, 2, 0, 1)?
                .call(
                    &token_in,
                    &xfer_cd,
                    &RuntimeCallOptions {
                        patches: vec![(36, 1)],
                        ..Default::default()
                    },
                )?;
            if req_bool {
                cb_prog.load(3, 0)?.equal(3, 12)?;
            }
            cb_prog
                .call(&token_in, &rec_bal, &st_opts)?
                .load(3, 0)?
                .math(RuntimeMathOp::Sub, 3, 3, 6)?
                .equal(3, 1)?;
        } else {
            let appr_cd =
                hex_to_bytes_strict(&fast_approve_calldata(&recipient, &BigInt::from(0u8))?)?;
            cb_prog.call(
                &token_in,
                &appr_cd,
                &RuntimeCallOptions {
                    patches: vec![(36, 1)],
                    ..Default::default()
                },
            )?;
            if req_bool {
                cb_prog.load(3, 0)?.equal(3, 12)?;
            }
            if ver_allow {
                let allow_cd = hex_to_bytes_strict(&fast_allowance_calldata(&actor, &recipient)?)?;
                cb_prog
                    .call(&token_in, &allow_cd, &st_opts)?
                    .load(3, 0)?
                    .equal(3, 1)?;
            }
        }

        let payload = runtime_program_script(&cb_prog.bytes()?, &BigInt::from(0u8))?;
        let out_dl = sm.get("dataLayout").unwrap_or(&DeclVal::Undefined);
        let in_dl = cb.get("dataLayout").unwrap_or(&DeclVal::Undefined);
        let (out_data, out_po) = encode_callback_payload(out_dl, &payload)?;
        let (_, in_po) = encode_callback_payload(in_dl, &payload)?;
        let outer_da = parse_safe_int(&sm["dataArgument"]).unwrap_or(0) as usize;
        let outer_call_m = sm["call"]
            .as_object()
            .ok_or_else(|| "invalid call".to_string())?;
        let outer_sig = outer_call_m["signature"].as_str().unwrap_or("");
        let mut outer_args = outer_call_m["args"]
            .as_array()
            .map(|a| a.to_vec())
            .unwrap_or_default();
        outer_args.insert(outer_da, DeclVal::String(out_data));
        let encoded_outer = encode_declarative_call(outer_sig, &outer_args, false)?;
        let outgoing_offset =
            callback_payload_offset(outer_sig, outer_da, &encoded_outer.data)? + out_po;
        let incoming_offset = incoming_callback_base_offset(&incoming, cb_da)? + in_po;

        let clear_allowance = |state: &mut EmitterState| -> Result<(), String> {
            if pay_mode != "approve-pull" {
                return Ok(());
            }
            let appr0 =
                hex_to_bytes_strict(&fast_approve_calldata(&recipient, &BigInt::from(0u8))?)?;
            state
                .program
                .call(&token_in, &appr0, &RuntimeCallOptions::default())?;
            if req_bool {
                state.program.load(scratch, 0)?.equal(scratch, one.0)?;
            }
            if ver_allow {
                let allow_cd = hex_to_bytes_strict(&fast_allowance_calldata(&actor, &recipient)?)?;
                state
                    .program
                    .call(&token_in, &allow_cd, &st_opts)?
                    .load(scratch, 0)?
                    .constant(other, &BigInt::from(0u8))?
                    .equal(scratch, other)?;
            }
            Ok(())
        };
        clear_allowance(self)?;
        self.program
            .math(RuntimeMathOp::Add, other, before_out, amount.0)?;
        let mut extra_patches = vec![(outgoing_offset + 1, 0u8)];
        for (off, reg) in &seeds {
            extra_patches.push((outgoing_offset + off, *reg));
        }
        let mut call_with_args = outer_call_m.clone();
        call_with_args.insert("args".to_string(), DeclVal::Array(outer_args));
        let outer_ir = parse_ir_call(&DeclVal::Object(call_with_args), true)?;
        let outer_checks = outer_ir.checks.clone();
        self.emit_call(
            &outer_ir,
            false,
            Some((incoming_offset, outgoing_offset)),
            &extra_patches,
            None,
        )?;
        for chk in outer_checks {
            self.emit_check(&chk)?;
        }
        clear_allowance(self)?;
        self.program
            .call(&token_in, &bal_cd, &st_opts)?
            .load(scratch, 0)?
            .math(RuntimeMathOp::Add, other, before_in, 0)?
            .math(RuntimeMathOp::Sub, other, other, debt.0)?
            .equal(scratch, other)?
            .call(&token_out, &bal_cd, &st_opts)?
            .load(scratch, 0)?
            .math(RuntimeMathOp::Add, other, before_out, output.0)?
            .math(RuntimeMathOp::Sub, other, other, amount.0)?
            .equal(scratch, other)?
            .native_balance(scratch)?
            .equal(scratch, before_native)?;
        for h in held {
            self.release(h);
        }
        Ok(())
    }

    fn emit_continuation(
        &mut self,
        debt_v: &DeclVal,
        output_v: &DeclVal,
        ctx: &IrFramedSettlement,
        after: bool,
    ) -> Result<(), String> {
        let mut held = Vec::new();
        let debt = self.word(debt_v)?;
        held.push(debt);
        let output = self.word(output_v)?;
        held.push(output);
        let before_in = self.word(&make_runtime_ref("frameInputBefore"))?;
        held.push(before_in);
        let before_out = self.word(&make_runtime_ref("frameOutputBefore"))?;
        held.push(before_out);
        let rec_before = self.word(&make_runtime_ref("frameRecipientBefore"))?;
        held.push(rec_before);
        let scratch = self.take()?;
        held.push((scratch, true));
        let other = self.take()?;
        held.push((other, true));
        let amount = self.word(&DeclVal::BigInt(ctx.payment_amount.clone()))?;
        held.push(amount);

        let read_bal = |prog: &mut RuntimeAmountProgram,
                        tok: &str,
                        acct: &str,
                        dst: u8|
         -> Result<(), String> {
            if tok == ZERO_ADDRESS {
                if !fast_same_address(acct, &ctx.executor)? {
                    return Err(
                        "native callback continuation requires executor balance".to_string()
                    );
                }
                prog.native_balance(dst)?;
            } else {
                let cd = hex_to_bytes_strict(&fast_balance_of_calldata(acct)?)?;
                prog.call(
                    tok,
                    &cd,
                    &RuntimeCallOptions {
                        is_static: true,
                        ..Default::default()
                    },
                )?;
                prog.load(dst, 0)?;
            }
            Ok(())
        };

        if !after {
            let one = self.word(&DeclVal::BigInt(BigInt::from(1u8)))?;
            held.push(one);
            let min_v = if ctx.minimum > BigInt::from(0u8) {
                ctx.minimum.clone()
            } else {
                BigInt::from(1u8)
            };
            let minimum = self.word(&DeclVal::BigInt(min_v))?;
            held.push(minimum);
            self.program
                .math(RuntimeMathOp::Sub, scratch, debt.0, one.0)?
                .math(RuntimeMathOp::Sub, scratch, 0, debt.0)?
                .math(RuntimeMathOp::Sub, scratch, output.0, minimum.0)?
                .math(RuntimeMathOp::Sub, scratch, output.0, amount.0)?;
            if (ctx.full_input || ctx.returned_words.is_some()) && !ctx.payment_input_debt {
                self.program.equal(debt.0, 0)?;
            }
            read_bal(&mut self.program, &ctx.token_out, &ctx.executor, scratch)?;
            self.program
                .math(RuntimeMathOp::Sub, scratch, scratch, before_out.0)?
                .equal(scratch, output.0)?;
            read_bal(&mut self.program, &ctx.token_in, &ctx.executor, scratch)?;
            self.program.equal(scratch, before_in.0)?;
            self.program
                .run(
                    &ctx.payment_program,
                    if ctx.payment_input_debt {
                        debt.0
                    } else {
                        amount.0
                    },
                    other,
                    false,
                )?
                .equal(other, debt.0)?;
            read_bal(&mut self.program, &ctx.token_in, &ctx.recipient, scratch)?;
            self.program
                .math(RuntimeMathOp::Sub, scratch, scratch, rec_before.0)?
                .equal(scratch, debt.0)?;
        } else {
            read_bal(&mut self.program, &ctx.token_in, &ctx.executor, scratch)?;
            self.program
                .math(RuntimeMathOp::Sub, scratch, scratch, before_in.0)?;
            read_bal(&mut self.program, &ctx.token_out, &ctx.executor, scratch)?;
            self.program
                .math(RuntimeMathOp::Sub, scratch, scratch, before_out.0)?
                .math(RuntimeMathOp::Sub, other, output.0, amount.0)?
                .equal(scratch, other)?;
            if !ctx.recipient.eq_ignore_ascii_case(&ctx.executor) {
                read_bal(&mut self.program, &ctx.token_in, &ctx.recipient, scratch)?;
                self.program
                    .math(RuntimeMathOp::Sub, scratch, scratch, rec_before.0)?
                    .equal(scratch, debt.0)?;
            }
        }
        for h in held {
            self.release(h);
        }
        Ok(())
    }
}

fn frame_word_key(v: &DeclVal) -> Result<String, String> {
    if is_runtime_ref(v) {
        let r = v
            .as_object()
            .and_then(|m| m.get("runtime"))
            .and_then(DeclVal::as_str)
            .unwrap_or("");
        Ok(format!("runtime:{r}"))
    } else {
        let n = parse_uint_val(v).map_err(|_| "callback runtime word bounds".to_string())?;
        Ok(format!("constant:{n}"))
    }
}

fn callback_payload_offset(signature: &str, index: usize, data_hex: &str) -> Result<usize, String> {
    let compiled = compiled_call_signature(signature)?;
    let at = 4 + compiled.function.inputs[..index]
        .iter()
        .map(static_param_size)
        .sum::<usize>();
    let bytes = hex_to_bytes_strict(data_hex)?;
    if at + 32 > bytes.len() {
        return Err("callback payload offset bounds".to_string());
    }
    let off = BigInt::from_bytes_be(Sign::Plus, &bytes[at..at + 32]);
    if off > BigInt::from(bytes.len()) {
        return Err("callback payload offset bounds".to_string());
    }
    let off_u: usize = off
        .try_into()
        .map_err(|_| "callback payload offset bounds".to_string())?;
    let start = 4 + off_u + 32;
    if start > bytes.len() {
        return Err("callback payload bounds".to_string());
    }
    Ok(start)
}

fn incoming_callback_base_offset(
    incoming: &CompiledCallSignature,
    data_arg: usize,
) -> Result<usize, String> {
    let mut dyn_vals = Vec::with_capacity(incoming.function.inputs.len());
    for (i, p) in incoming.function.inputs.iter().enumerate() {
        let dty = param_to_dyn_sol_type(p)?;
        let ph = if i == data_arg {
            DeclVal::String("0x".to_string())
        } else {
            let c = canonical_param_type(p);
            if c == "address" {
                DeclVal::String(ZERO_ADDRESS.to_string())
            } else if c == "bool" {
                DeclVal::Bool(false)
            } else if let Some(rest) = c.strip_prefix("bytes")
                && let Ok(n) = rest.parse::<usize>()
            {
                DeclVal::String(format!("0x{}", "00".repeat(n)))
            } else {
                DeclVal::BigInt(BigInt::from(0u8))
            }
        };
        dyn_vals.push(decl_to_dyn_sol(&dty, &ph)?);
    }
    let encoded = incoming
        .function
        .abi_encode_input(&dyn_vals)
        .map_err(|e| format!("ABI encode failed: {e}"))?;
    let at = 4 + incoming.function.inputs[..data_arg]
        .iter()
        .map(static_param_size)
        .sum::<usize>();
    let off: usize = BigInt::from_bytes_be(Sign::Plus, &encoded[at..at + 32])
        .try_into()
        .map_err(|_| "callback payload offset bounds".to_string())?;
    Ok(4 + off + 32)
}

fn mark_decl_refs(v: &DeclVal, last_used: &mut IndexMap<String, usize>, idx: usize) {
    if is_runtime_ref(v) {
        if let Some(r) = v
            .as_object()
            .and_then(|m| m.get("runtime"))
            .and_then(DeclVal::as_str)
        {
            last_used.insert(r.to_string(), idx);
        }
        return;
    }
    match v {
        DeclVal::Array(a) => {
            for item in a {
                mark_decl_refs(item, last_used, idx);
            }
        }
        DeclVal::Object(m) => {
            for item in m.values() {
                mark_decl_refs(item, last_used, idx);
            }
        }
        _ => {}
    }
}

fn compute_last_used(operations: &[IrOp]) -> IndexMap<String, usize> {
    let mut last_used = IndexMap::new();
    for (i, op) in operations.iter().enumerate() {
        match op {
            IrOp::Seed { value, .. } => mark_decl_refs(value, &mut last_used, i),
            IrOp::Argument { .. }
            | IrOp::Capture { .. }
            | IrOp::Allowance { .. }
            | IrOp::NativeClose => {}
            IrOp::Math { left, right, .. } => {
                mark_decl_refs(left, &mut last_used, i);
                mark_decl_refs(right, &mut last_used, i);
            }
            IrOp::Call { call, .. } => {
                for a in &call.args {
                    mark_decl_refs(a, &mut last_used, i);
                }
                if let Some(ref v) = call.value {
                    mark_decl_refs(v, &mut last_used, i);
                }
                for c in &call.checks {
                    mark_decl_refs(&c.left, &mut last_used, i);
                    mark_decl_refs(&c.right, &mut last_used, i);
                }
            }
            IrOp::Frame {
                spec, settlement, ..
            } => {
                mark_decl_refs(spec, &mut last_used, i);
                if let Some(s) = settlement {
                    if let Some(ref eo) = s.expected_output {
                        mark_decl_refs(eo, &mut last_used, i);
                    }
                    for c in &s.constraints {
                        mark_decl_refs(&c.value, &mut last_used, i);
                    }
                }
            }
            IrOp::Callback { spec, .. } => mark_decl_refs(spec, &mut last_used, i),
            IrOp::Continuation { debt, output, .. } => {
                mark_decl_refs(debt, &mut last_used, i);
                mark_decl_refs(output, &mut last_used, i);
                last_used.insert("frameInputBefore".to_string(), i);
                last_used.insert("frameOutputBefore".to_string(), i);
                last_used.insert("frameRecipientBefore".to_string(), i);
            }
            IrOp::NativeOpen { .. } => {
                last_used.insert("frameNativeBefore".to_string(), i);
            }
            IrOp::NativeBoundary { debt, .. } => {
                if let Some(d) = debt {
                    mark_decl_refs(d, &mut last_used, i);
                }
            }
            IrOp::Check(chk) => {
                mark_decl_refs(&chk.left, &mut last_used, i);
                mark_decl_refs(&chk.right, &mut last_used, i);
            }
            IrOp::Difference { left, right, .. } => {
                last_used.insert(left.clone(), i);
                last_used.insert(right.clone(), i);
            }
            IrOp::Result(v) => mark_decl_refs(v, &mut last_used, i),
            IrOp::GuardedProgram { amount, .. } => {
                if let Some(a) = amount {
                    mark_decl_refs(a, &mut last_used, i);
                }
            }
        }
    }
    last_used
}

fn emit_ir(
    operations: &[IrOp],
    version: u8,
    mut frame_seeds: Option<&mut Vec<(usize, DeclVal)>>,
    fixed_settlement_input: Option<&BigInt>,
) -> Result<RuntimeAmountProgram, String> {
    let mut state = EmitterState::new(version, fixed_settlement_input)?;
    let last_used = compute_last_used(operations);

    for (idx, op) in operations.iter().enumerate() {
        match op {
            IrOp::Seed { name, value } => {
                let Some(seeds) = frame_seeds.as_deref_mut() else {
                    return Err("callback seed outside a frame".to_string());
                };
                let reg = state.save(name)?;
                seeds.push((state.program.current_len() + 2, value.clone()));
                state.program.constant(reg, &BigInt::from(0u8))?;
            }
            IrOp::Argument {
                name,
                index,
                ty,
                encoding,
            } => {
                if frame_seeds.is_none() {
                    return Err("callback argument outside a frame".to_string());
                }
                let reg = state.save(name)?;
                let off = if *index == -1 {
                    0
                } else {
                    4 + (*index as usize) * 32
                };
                state.program.calldata(reg, off)?;
                if *index == -1 {
                    let bits = state.word(&DeclVal::BigInt(BigInt::from(224u16)))?;
                    state.program.math(RuntimeMathOp::Shr, reg, reg, bits.0)?;
                    state.release(bits);
                } else {
                    let signed = ty.starts_with("int");
                    let bits: usize = if ty == "address" {
                        160
                    } else if ty == "bool" {
                        1
                    } else {
                        ty.trim_start_matches(|c: char| !c.is_ascii_digit())
                            .parse::<usize>()
                            .unwrap_or(256)
                    };
                    if signed && encoding == "negative" {
                        let max = state.word(&DeclVal::BigInt(max_u256()))?;
                        state
                            .program
                            .math(RuntimeMathOp::Sub, reg, max.0, reg)?
                            .math(RuntimeMathOp::Add, reg, reg, 15)?;
                        state.release(max);
                    }
                    if signed {
                        state.emit_check(&IrCheck {
                            left: make_runtime_ref(name),
                            operator: "gte".to_string(),
                            right: DeclVal::BigInt(BigInt::from(1u8)),
                        })?;
                    }
                    if ty != "bytes32" {
                        let shift = if signed { bits - 1 } else { bits };
                        let bound = (BigInt::from(1u8) << shift) - BigInt::from(1u8);
                        state.emit_check(&IrCheck {
                            left: DeclVal::BigInt(bound),
                            operator: "gte".to_string(),
                            right: make_runtime_ref(name),
                        })?;
                    }
                }
            }
            IrOp::Frame {
                spec,
                math,
                depth,
                settlement,
            } => {
                state.emit_callback_frame(spec, math.as_ref(), *depth, settlement.as_ref())?;
            }
            IrOp::NativeOpen { context } => {
                if frame_seeds.is_none() || state.native_frame.is_some() || context.native.is_none()
                {
                    return Err("invalid native callback scope".to_string());
                }
                let sides = context
                    .native
                    .ok_or_else(|| "invalid native callback scope".to_string())?;
                let regs = [state.take()?, state.take()?, state.take()?, state.take()?];
                let actor =
                    runtime_executor(&context.executor, &[&context.token_in, &context.token_out])?;
                let bal_cd = hex_to_bytes_strict(&fast_balance_of_calldata(&actor)?)?;
                state.program.native_balance(regs[0])?;
                state
                    .program
                    .call(
                        WETH_MAINNET,
                        &bal_cd,
                        &RuntimeCallOptions {
                            is_static: true,
                            ..Default::default()
                        },
                    )?
                    .load(regs[1], 0)?;
                let opening = state.word(&make_runtime_ref("frameNativeBefore"))?;
                state
                    .program
                    .math(RuntimeMathOp::Add, regs[0], opening.0, 14)?;
                state.release(opening);
                state.native_frame = Some((sides, actor, regs));
            }
            IrOp::NativeBoundary { kind, debt } => {
                let Some((sides, actor, regs)) = state.native_frame.clone() else {
                    return Err("native callback operation outside its scope".to_string());
                };
                let [native_before, wrapped_before, scratch, other] = regs;
                let bal_cd = hex_to_bytes_strict(&fast_balance_of_calldata(&actor)?)?;
                let st_opts = RuntimeCallOptions {
                    is_static: true,
                    ..Default::default()
                };
                if kind == "wrap-output" {
                    if !sides.output {
                        return Err("deferred output is not native".to_string());
                    }
                    let dep_cd = hex_to_bytes_strict(FAST_DEPOSIT_CALLDATA)?;
                    state
                        .program
                        .native_balance(scratch)?
                        .math(RuntimeMathOp::Sub, scratch, scratch, native_before)?
                        .call(
                            WETH_MAINNET,
                            &dep_cd,
                            &RuntimeCallOptions {
                                value_reg: Some(scratch),
                                ..Default::default()
                            },
                        )?
                        .call(WETH_MAINNET, &bal_cd, &st_opts)?
                        .load(other, 0)?
                        .math(RuntimeMathOp::Sub, other, other, wrapped_before)?
                        .equal(other, scratch)?
                        .native_balance(scratch)?
                        .equal(scratch, native_before)?;
                } else {
                    if !sides.input {
                        return Err("deferred native debt register".to_string());
                    }
                    let debt_v = debt
                        .as_ref()
                        .ok_or_else(|| "missing unwrap-payment debt".to_string())?;
                    let d = state.word(debt_v)?;
                    let w_cd = hex_to_bytes_strict(&fast_withdraw_calldata(&BigInt::from(0u8))?)?;
                    state
                        .program
                        .call(WETH_MAINNET, &bal_cd, &st_opts)?
                        .load(scratch, 0)?
                        .math(RuntimeMathOp::Sub, scratch, scratch, wrapped_before)?
                        .equal(scratch, d.0)?
                        .call(
                            WETH_MAINNET,
                            &w_cd,
                            &RuntimeCallOptions {
                                patches: vec![(4, d.0)],
                                ..Default::default()
                            },
                        )?
                        .call(WETH_MAINNET, &bal_cd, &st_opts)?
                        .load(scratch, 0)?
                        .equal(scratch, wrapped_before)?
                        .native_balance(scratch)?
                        .math(RuntimeMathOp::Sub, scratch, scratch, native_before)?
                        .equal(scratch, d.0)?;
                    state.release(d);
                }
            }
            IrOp::NativeClose => {
                let Some((_, _, regs)) = state.native_frame.take() else {
                    return Err("native callback scope was not opened".to_string());
                };
                state
                    .program
                    .native_balance(regs[2])?
                    .equal(regs[2], regs[0])?;
                for r in regs {
                    state.used[r as usize] = false;
                }
            }
            IrOp::Continuation {
                debt,
                output,
                context,
                after,
            } => {
                if frame_seeds.is_none() {
                    return Err("continuation outside callback frame".to_string());
                }
                state.emit_continuation(debt, output, context, *after)?;
            }
            IrOp::Call {
                call,
                is_static,
                error_signature,
            } => {
                state.emit_call(call, *is_static, None, &[], error_signature.as_deref())?;
            }
            IrOp::Math {
                name,
                op,
                left,
                right,
            } => {
                let l = state.word(left)?;
                let r = state.word(right)?;
                let dst = state.save(name)?;
                state.program.math(*op, dst, l.0, r.0)?;
                state.release(l);
                state.release(r);
            }
            IrOp::Callback {
                spec,
                executor,
                route,
                payment_amount,
                payment_program,
                payment_input_debt,
                full_input,
            } => {
                state.emit_deferred_callback(&DeferredCallbackCtx {
                    spec,
                    executor,
                    route,
                    payment_amount,
                    payment_program,
                    payment_input_debt: *payment_input_debt,
                    full_input: *full_input,
                })?;
            }
            IrOp::Result(val) => {
                let v = state.word(val)?;
                state.program.math(RuntimeMathOp::Add, 0, v.0, 14)?;
                state.release(v);
            }
            IrOp::Allowance { token, spender } => {
                state.program.allowance(token, spender, 0, &max_u256())?;
            }
            IrOp::GuardedProgram {
                executor,
                bytes,
                amount,
            } => {
                let amt_v = amount
                    .clone()
                    .unwrap_or_else(|| make_runtime_ref("amountIn"));
                let amt = state.word(&amt_v)?;
                let subscript = runtime_program_script(bytes, &BigInt::from(0u8))?;
                let cd = exec_subscript_calldata(&subscript);
                state.program.call(
                    executor,
                    &cd,
                    &RuntimeCallOptions {
                        patches: vec![(69, amt.0)],
                        ..Default::default()
                    },
                )?;
                state.release(amt);
            }
            IrOp::Capture {
                name,
                token,
                account,
                supply,
                native,
            } => {
                let reg = state.save(name)?;
                if *native {
                    state.program.native_balance(reg)?;
                } else {
                    let cd_hex = if *supply {
                        FAST_TOTAL_SUPPLY_CALLDATA.to_string()
                    } else {
                        fast_balance_of_calldata(account.as_deref().unwrap_or(""))?
                    };
                    let cd = hex_to_bytes_strict(&cd_hex)?;
                    let tok_cs = checksum_address(token.as_deref().unwrap_or(""))?;
                    state
                        .program
                        .call(
                            &tok_cs,
                            &cd,
                            &RuntimeCallOptions {
                                is_static: true,
                                ..Default::default()
                            },
                        )?
                        .load(reg, 0)?;
                }
            }
            IrOp::Difference { name, left, right } => {
                let l = state.word(&make_runtime_ref(left))?;
                let r = state.word(&make_runtime_ref(right))?;
                let dst = state.save(name)?;
                state.program.math(RuntimeMathOp::Sub, dst, l.0, r.0)?;
            }
            IrOp::Check(chk) => {
                state.emit_check(chk)?;
            }
        }

        // Liveness freeing: release any non-r0 slot whose last use <= idx.
        let to_free: Vec<(String, u8)> = state
            .slots
            .iter()
            .filter_map(|(k, &r)| {
                if r != 0 && last_used.get(k).is_none_or(|&lu| lu <= idx) {
                    Some((k.clone(), r))
                } else {
                    None
                }
            })
            .collect();
        for (k, r) in to_free {
            state.slots.shift_remove(&k);
            state.used[r as usize] = false;
        }
    }

    Ok(state.program)
}
