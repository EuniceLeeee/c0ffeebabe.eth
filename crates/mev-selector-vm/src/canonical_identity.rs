//! Zero-JSON strongly-typed core for canonical hashing, venue identity predicates,
//! selector execution keys, and Stage 1.2 SHA-256 fingerprints (`l1FamilyFingerprint`,
//! `semanticDigest`, `programHash`).

#![forbid(unsafe_code)]

use alloy_json_abi::{Function, Param};
use alloy_primitives::Address;
use indexmap::IndexMap;
use num_bigint::BigInt;
use sha2::{Digest, Sha256};

/// Canonical typed value mirroring `canonical-value.ts`'s `CanonicalValue`.
#[derive(Debug, Clone, PartialEq)]
pub enum CanonicalVal {
    Null,
    Bool(bool),
    String(String),
    Number(f64),
    BigInt(BigInt),
    Array(Vec<CanonicalVal>),
    Object(IndexMap<String, CanonicalVal>),
}

/// Lossless canonical ABI value mirroring `SelectorAbiValue`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SelectorAbiValue {
    String(String),
    Bool(bool),
    Array(Vec<SelectorAbiValue>),
}

impl SelectorAbiValue {
    pub fn to_canonical(&self) -> CanonicalVal {
        match self {
            Self::String(s) => CanonicalVal::String(s.clone()),
            Self::Bool(b) => CanonicalVal::Bool(*b),
            Self::Array(items) => {
                CanonicalVal::Array(items.iter().map(Self::to_canonical).collect())
            }
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SelectorFamilyIdentity {
    pub family_id: String,
    pub selector: String,
    pub signature: String,
    pub abi_fingerprint: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SelectorImmutableParameter {
    pub path: Vec<u64>,
    pub abi_type: String,
    pub value: SelectorAbiValue,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SelectorExecutionResourceScope {
    pub chain_id: i64,
    pub target: String,
    pub pool_id: Option<String>,
    pub pool_namespace: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SelectorExecutionInstanceScope {
    pub resource: SelectorExecutionResourceScope,
    pub family_id: String,
    pub immutable_parameters: Vec<SelectorImmutableParameter>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SelectorExecutionAsset {
    pub address: String,
    pub id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SelectorExecutionRouteScope {
    pub token_in: SelectorExecutionAsset,
    pub token_out: SelectorExecutionAsset,
    pub direction: Option<String>,
}

pub const VENUE_IDENTITY_SOURCES: [&str; 16] = [
    "factory-call",
    "factory-call-provisional",
    "factory-event",
    "curve-metaregistry",
    "curve-metaregistry-underlying",
    "curve-underlying-provisional",
    "v4-manager",
    "balancer-v3-vault",
    "dodo-factory-registry",
    "erc4626-standard",
    "erc4626-silo-redeem-behavior",
    "eigenpie-compatible-call-surface",
    "fluid-dex-factory-behavior",
    "fluid-vault-factory-behavior",
    "seed",
    "strict-lifecycle",
];

pub fn is_venue_identity_source(value: &str) -> bool {
    VENUE_IDENTITY_SOURCES.contains(&value)
}

pub fn is_retryable_pool_identity_failure(reason: &str) -> bool {
    reason == "identity_call_failed"
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    hex::encode(digest)
}

/// Formats an `f64` identically to ECMAScript `Number.prototype.toString()` for finite numbers,
/// except `-0.0` is handled by callers where `Object.is(v, -0)` matters.
pub fn js_finite_number_to_string(x: f64) -> Result<String, String> {
    if !x.is_finite() {
        return Err("canonical value numbers must be finite".to_string());
    }
    if x == 0.0 {
        return Ok("0".to_string());
    }
    if x.fract() == 0.0 && x.abs() < 9_007_199_254_740_992.0 {
        return Ok((x as i64).to_string());
    }
    let json = serde_json::to_string(&x).map_err(|e| e.to_string())?;
    let (sign, rest) = match json.strip_prefix('-') {
        Some(r) => ("-", r),
        None => ("", json.as_str()),
    };
    let (mantissa, exponent) = match rest.find(['e', 'E']) {
        Some(i) => (
            &rest[..i],
            rest[i + 1..]
                .parse::<i64>()
                .map_err(|e| format!("invalid float exponent: {e}"))?,
        ),
        None => (rest, 0),
    };
    let (int_part, frac_part) = mantissa.split_once('.').unwrap_or((mantissa, ""));
    let all = format!("{int_part}{frac_part}");
    let lead = all.len() - all.trim_start_matches('0').len();
    let digits = all[lead..].trim_end_matches('0');
    let k = digits.len() as i64;
    let n = int_part.len() as i64 - lead as i64 + exponent;
    let mut out = String::with_capacity(digits.len() + 8);
    out.push_str(sign);
    if k <= n && n <= 21 {
        out.push_str(digits);
        for _ in 0..(n - k) {
            out.push('0');
        }
    } else if 0 < n && n <= 21 {
        let split = n as usize;
        out.push_str(&digits[..split]);
        out.push('.');
        out.push_str(&digits[split..]);
    } else if -6 < n && n <= 0 {
        out.push_str("0.");
        for _ in 0..(-n) {
            out.push('0');
        }
        out.push_str(digits);
    } else {
        let e = n - 1;
        out.push_str(&digits[..1]);
        if k > 1 {
            out.push('.');
            out.push_str(&digits[1..]);
        }
        out.push('e');
        out.push(if e < 0 { '-' } else { '+' });
        out.push_str(&e.abs().to_string());
    }
    Ok(out)
}

fn push_json_string(out: &mut String, s: &str) {
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\u{08}' => out.push_str("\\b"),
            '\u{0c}' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                use std::fmt::Write as _;
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            c => out.push(c),
        }
    }
    out.push('"');
}

fn cmp_js_utf16(a: &str, b: &str) -> std::cmp::Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

/// Produces the tagged canonical JSON string used by `canonical-value.ts`.
pub fn encode_canonical_json(value: &CanonicalVal) -> Result<String, String> {
    let mut out = String::new();
    write_canonical_json(value, &mut out)?;
    Ok(out)
}

fn write_canonical_json(value: &CanonicalVal, out: &mut String) -> Result<(), String> {
    match value {
        CanonicalVal::Null => out.push_str("[\"null\"]"),
        CanonicalVal::Bool(true) => out.push_str("[\"boolean\",true]"),
        CanonicalVal::Bool(false) => out.push_str("[\"boolean\",false]"),
        CanonicalVal::String(s) => {
            out.push_str("[\"string\",");
            push_json_string(out, s);
            out.push(']');
        }
        CanonicalVal::BigInt(n) => {
            out.push_str("[\"bigint\",");
            push_json_string(out, &n.to_string());
            out.push(']');
        }
        CanonicalVal::Number(v) => {
            if !v.is_finite() {
                return Err("canonical value numbers must be finite".to_string());
            }
            let num_str = if *v == 0.0 && v.is_sign_negative() {
                "-0".to_string()
            } else {
                js_finite_number_to_string(*v)?
            };
            out.push_str("[\"number\",");
            push_json_string(out, &num_str);
            out.push(']');
        }
        CanonicalVal::Array(items) => {
            out.push_str("[\"array\",[");
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_canonical_json(item, out)?;
            }
            out.push_str("]]");
        }
        CanonicalVal::Object(map) => {
            let mut keys: Vec<&str> = map.keys().map(String::as_str).collect();
            keys.sort_by(|a, b| cmp_js_utf16(a, b));
            out.push_str("[\"object\",[");
            for (i, k) in keys.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                out.push('[');
                push_json_string(out, k);
                out.push(',');
                if let Some(v) = map.get(*k) {
                    write_canonical_json(v, out)?;
                }
                out.push(']');
            }
            out.push_str("]]");
        }
    }
    Ok(())
}

/// Exact port of `hashCanonical` (`canonical-value.ts`).
pub fn hash_canonical(value: &CanonicalVal) -> Result<String, String> {
    let encoded = encode_canonical_json(value)?;
    Ok(sha256_hex(encoded.as_bytes()))
}

/// Exact port of `canonicalJsonString` (`protocol-acceptance-guard-core.mjs`).
/// Plain JSON with UTF-16 sorted object keys (no type-tag wrappers).
pub fn canonical_plain_json_string(value: &CanonicalVal) -> Result<String, String> {
    let mut out = String::new();
    write_plain_canonical_json(value, &mut out)?;
    Ok(out)
}

fn write_plain_canonical_json(value: &CanonicalVal, out: &mut String) -> Result<(), String> {
    match value {
        CanonicalVal::Null => out.push_str("null"),
        CanonicalVal::Bool(true) => out.push_str("true"),
        CanonicalVal::Bool(false) => out.push_str("false"),
        CanonicalVal::String(s) => push_json_string(out, s),
        CanonicalVal::Number(v) => {
            if !v.is_finite() {
                out.push_str("null");
            } else {
                out.push_str(&js_finite_number_to_string(*v)?);
            }
        }
        CanonicalVal::BigInt(n) => {
            return Err(format!("plain JSON cannot serialize BigInt({n})"));
        }
        CanonicalVal::Array(items) => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_plain_canonical_json(item, out)?;
            }
            out.push(']');
        }
        CanonicalVal::Object(map) => {
            let mut keys: Vec<&str> = map.keys().map(String::as_str).collect();
            keys.sort_by(|a, b| cmp_js_utf16(a, b));
            out.push('{');
            for (i, k) in keys.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                push_json_string(out, k);
                out.push(':');
                if let Some(v) = map.get(*k) {
                    write_plain_canonical_json(v, out)?;
                }
            }
            out.push('}');
        }
    }
    Ok(())
}

/// Computes `family-bundle-v1` SHA-256 (`computeFamilyBundleSha256` / `semanticDigest`).
pub fn compute_family_bundle_digest(
    hex_tag: &str,
    items: &[(String, String)],
) -> Result<String, String> {
    let mut sorted: Vec<(&str, &str)> = items
        .iter()
        .map(|(k, v)| (k.as_str(), v.as_str()))
        .collect();
    sorted.sort_by(|(a, _), (b, _)| cmp_js_utf16(a, b));
    let item_vals = sorted
        .into_iter()
        .map(|(k, v)| {
            CanonicalVal::Array(vec![
                CanonicalVal::String(k.to_string()),
                CanonicalVal::String(v.to_string()),
            ])
        })
        .collect();
    let payload = CanonicalVal::Array(vec![
        CanonicalVal::String("family-bundle-v1".to_string()),
        CanonicalVal::String(hex_tag.to_string()),
        CanonicalVal::Array(item_vals),
    ]);
    let s = canonical_plain_json_string(&payload)?;
    Ok(sha256_hex(s.as_bytes()))
}

/// Computes `programHash` (`computeIndependentProgramHash`) from pre-hashed colon-joined parts.
pub fn compute_independent_program_hash_from_parts(parts: &[String]) -> String {
    sha256_hex(parts.join(":").as_bytes())
}

/// Computes `sourceBundleSha256` (`l1FamilyFingerprint`) from `(relPath, sha256)` pairs
/// filtered to `runtime/` prefix and sorted lexicographically.
pub fn compute_source_bundle_sha256(files: &[(String, String)]) -> Result<String, String> {
    let mut runtime_files: Vec<(&str, &str)> = files
        .iter()
        .filter(|(name, _)| name.starts_with("runtime/"))
        .map(|(k, v)| (k.as_str(), v.as_str()))
        .collect();
    runtime_files.sort_by(|(a, _), (b, _)| cmp_js_utf16(a, b));
    let arr = CanonicalVal::Array(
        runtime_files
            .into_iter()
            .map(|(k, v)| {
                CanonicalVal::Array(vec![
                    CanonicalVal::String(k.to_string()),
                    CanonicalVal::String(v.to_string()),
                ])
            })
            .collect(),
    );
    let json = canonical_plain_json_string(&arr)?;
    Ok(sha256_hex(json.as_bytes()))
}

fn fail_key(reason: &str) -> String {
    format!("selector execution identity: {reason}")
}

fn is_ascii_hex_bytes(s: &str, expected_hex_digits: Option<usize>) -> bool {
    let Some(rest) = s.strip_prefix("0x") else {
        return false;
    };
    if let Some(n) = expected_hex_digits {
        if rest.len() != n {
            return false;
        }
    } else if !rest.len().is_multiple_of(2) {
        return false;
    }
    rest.bytes().all(|b| b.is_ascii_hexdigit())
}

pub fn normalize_hex_address_strict(value: &str) -> Result<String, String> {
    if !is_ascii_hex_bytes(value, Some(40)) {
        return Err(fail_key("invalid address"));
    }
    let hex_part = &value[2..];
    let has_lower = hex_part.bytes().any(|b| b.is_ascii_lowercase());
    let has_upper = hex_part.bytes().any(|b| b.is_ascii_uppercase());
    if has_lower && has_upper {
        let parsed: Address = value.parse().map_err(|_| fail_key("invalid address"))?;
        if parsed.to_checksum(None) != value {
            return Err(fail_key("invalid address"));
        }
    }
    Ok(value.to_ascii_lowercase())
}

fn validate_opaque(value: &str, field: &str) -> Result<String, String> {
    if value.is_empty() || value.trim() != value || value.chars().any(|c| (c as u32) <= 0x1f) {
        return Err(fail_key(&format!("invalid {field}")));
    }
    Ok(value.to_string())
}

fn validate_path(path: &[u64]) -> Result<Vec<u64>, String> {
    if path.is_empty() {
        return Err(fail_key("invalid immutable ABI path"));
    }
    for &idx in path {
        if idx > 9_007_199_254_740_991 {
            return Err(fail_key("invalid immutable ABI path"));
        }
    }
    Ok(path.to_vec())
}

fn parse_abi_integer_bounds(ty: &str) -> Result<(bool, u32), String> {
    let (signed, suffix) = if let Some(rest) = ty.strip_prefix("uint") {
        (false, rest)
    } else if let Some(rest) = ty.strip_prefix("int") {
        (true, rest)
    } else {
        return Err(fail_key("invalid integer ABI type"));
    };
    let bits: u32 = if suffix.is_empty() {
        256
    } else {
        if !suffix.bytes().all(|b| b.is_ascii_digit()) {
            return Err(fail_key("invalid integer ABI type"));
        }
        suffix
            .parse::<u32>()
            .map_err(|_| fail_key("invalid integer ABI type"))?
    };
    if bits == 0 || bits > 256 || !bits.is_multiple_of(8) {
        return Err(fail_key("invalid integer ABI type"));
    }
    Ok((signed, bits))
}

pub fn normalize_abi_integer_str(raw: &str, ty: &str) -> Result<String, String> {
    let (signed, bits) = parse_abi_integer_bounds(ty)?;
    let n = if let Some(hex_body) = raw.strip_prefix("0x").or_else(|| raw.strip_prefix("0X")) {
        if hex_body.is_empty() || !hex_body.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(fail_key(&format!("lossless {ty} required")));
        }
        BigInt::parse_bytes(hex_body.as_bytes(), 16)
            .ok_or_else(|| fail_key(&format!("lossless {ty} required")))?
    } else {
        let (neg, digits) = match raw.strip_prefix('-') {
            Some(d) => (true, d),
            None => (false, raw),
        };
        let valid_dec = digits == "0"
            || (!digits.is_empty()
                && digits.as_bytes()[0] != b'0'
                && digits.bytes().all(|b| b.is_ascii_digit()));
        if !valid_dec {
            return Err(fail_key(&format!("lossless {ty} required")));
        }
        let mag = BigInt::parse_bytes(digits.as_bytes(), 10)
            .ok_or_else(|| fail_key(&format!("lossless {ty} required")))?;
        if neg { -mag } else { mag }
    };
    let one = BigInt::from(1u8);
    let (lower, upper) = if signed {
        let half = &one << (bits - 1);
        (-half.clone(), half)
    } else {
        (BigInt::from(0u8), &one << bits)
    };
    if n < lower || n >= upper {
        return Err(fail_key(&format!("{ty} out of range")));
    }
    Ok(n.to_string())
}

fn format_param_sighash(param: &Param) -> String {
    param.selector_type().into_owned()
}

pub fn parse_abi_param(ty: &str) -> Result<Param, String> {
    let p = Param::parse(ty).map_err(|e| format!("TypeError: invalid param type ({e})"))?;
    validate_abi_param_recursive(&p)?;
    Ok(p)
}

pub fn normalize_selector_abi_param(
    param: &Param,
    value: &SelectorAbiValue,
) -> Result<SelectorAbiValue, String> {
    let ty = param.ty.as_str();
    if let Some((elem_ty, array_len)) = split_outer_array(ty) {
        let SelectorAbiValue::Array(items) = value else {
            return Err(fail_key(&format!("{ty} requires an array")));
        };
        if let Some(expected_len) = array_len
            && items.len() != expected_len
        {
            return Err(fail_key("fixed ABI array length differs"));
        }
        let child = Param {
            ty: elem_ty.to_string(),
            name: String::new(),
            components: param.components.clone(),
            internal_type: None,
        };
        let mut out = Vec::with_capacity(items.len());
        for item in items {
            out.push(normalize_selector_abi_param(&child, item)?);
        }
        return Ok(SelectorAbiValue::Array(out));
    }
    if ty == "tuple" {
        let SelectorAbiValue::Array(items) = value else {
            return Err(fail_key("tuple requires an array"));
        };
        if items.len() != param.components.len() {
            return Err(fail_key("ABI tuple length differs"));
        }
        let mut out = Vec::with_capacity(items.len());
        for (comp, item) in param.components.iter().zip(items.iter()) {
            out.push(normalize_selector_abi_param(comp, item)?);
        }
        return Ok(SelectorAbiValue::Array(out));
    }
    if ty.starts_with("uint") || ty.starts_with("int") {
        let SelectorAbiValue::String(s) = value else {
            return Err(fail_key(&format!("lossless {ty} required")));
        };
        return Ok(SelectorAbiValue::String(normalize_abi_integer_str(s, ty)?));
    }
    if ty == "address" {
        let SelectorAbiValue::String(s) = value else {
            return Err(fail_key("invalid address"));
        };
        return Ok(SelectorAbiValue::String(normalize_hex_address_strict(s)?));
    }
    if ty == "bool" {
        let SelectorAbiValue::Bool(b) = value else {
            return Err(fail_key("ABI bool required"));
        };
        return Ok(SelectorAbiValue::Bool(*b));
    }
    if ty == "string" {
        let SelectorAbiValue::String(s) = value else {
            return Err(fail_key("ABI string required"));
        };
        return Ok(SelectorAbiValue::String(s.clone()));
    }
    if let Some(size_str) = ty.strip_prefix("bytes") {
        let SelectorAbiValue::String(s) = value else {
            return Err(fail_key("ABI hex bytes required"));
        };
        if !is_ascii_hex_bytes(s, None) {
            return Err(fail_key("ABI hex bytes required"));
        }
        if !size_str.is_empty() {
            let n: usize = size_str
                .parse()
                .map_err(|_| fail_key(&format!("unsupported ABI type {ty}")))?;
            if s.len() != 2 + 2 * n {
                return Err(fail_key("fixed ABI bytes length differs"));
            }
        }
        return Ok(SelectorAbiValue::String(s.to_ascii_lowercase()));
    }
    Err(fail_key(&format!("unsupported ABI type {ty}")))
}

fn split_outer_array(ty: &str) -> Option<(&str, Option<usize>)> {
    if !ty.ends_with(']') {
        return None;
    }
    let open = ty.rfind('[')?;
    let inner = &ty[open + 1..ty.len() - 1];
    let elem = &ty[..open];
    if inner.is_empty() {
        Some((elem, None))
    } else {
        let len = inner.parse::<usize>().ok()?;
        Some((elem, Some(len)))
    }
}

fn is_valid_sol_ident(name: &str) -> bool {
    let mut chars = name.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    (first.is_ascii_alphabetic() || first == '_' || first == '$')
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '$')
}

fn validate_abi_param_recursive(param: &Param) -> Result<(), String> {
    let mut base = param.ty.as_str();
    while let Some((elem, len_opt)) = split_outer_array(base) {
        if let Some(len) = len_opt
            && len == 0
        {
            return Err("TypeError: invalid function fragment".to_string());
        }
        base = elem;
    }
    if base == "tuple" {
        for comp in &param.components {
            validate_abi_param_recursive(comp)?;
        }
        return Ok(());
    }
    if matches!(base, "address" | "bool" | "string" | "bytes") {
        return Ok(());
    }
    if let Some(size_str) = base.strip_prefix("bytes") {
        let Ok(n) = size_str.parse::<u32>() else {
            return Err("TypeError: invalid function fragment".to_string());
        };
        if (1..=32).contains(&n) {
            return Ok(());
        }
        return Err("TypeError: invalid function fragment".to_string());
    }
    if parse_abi_integer_bounds(base).is_ok() {
        return Ok(());
    }
    Err("TypeError: invalid function fragment".to_string())
}

/// Exact port of `selectorFamilyIdentity` (`selector-execution-keys.ts`).
pub fn selector_family_identity(
    signature: &str,
    selector: Option<&str>,
) -> Result<SelectorFamilyIdentity, String> {
    let trimmed = signature.trim();
    if trimmed.is_empty() {
        return Err("TypeError: invalid function fragment".to_string());
    }
    let func = Function::parse(trimmed)
        .map_err(|e| format!("TypeError: invalid function fragment ({e})"))?;
    if !is_valid_sol_ident(&func.name) {
        return Err("TypeError: invalid function fragment".to_string());
    }
    for param in func.inputs.iter().chain(func.outputs.iter()) {
        validate_abi_param_recursive(param)?;
    }
    let canonical = func.signature();
    let expected = format!("0x{}", hex::encode(func.selector().as_slice()));
    let abi_fingerprint = hash_canonical(&CanonicalVal::String(canonical.clone()))?;
    if let Some(sel) = selector
        && (!is_ascii_hex_bytes(sel, Some(8)) || sel.to_ascii_lowercase() != expected)
    {
        return Err(fail_key("selector differs from ABI"));
    }
    Ok(SelectorFamilyIdentity {
        family_id: format!("execution:{expected}:abi-{abi_fingerprint}"),
        selector: expected,
        signature: canonical,
        abi_fingerprint,
    })
}

pub fn normalize_selector_execution_resource(
    scope: &SelectorExecutionResourceScope,
) -> Result<SelectorExecutionResourceScope, String> {
    if scope.chain_id < 1 || scope.chain_id > 9_007_199_254_740_991 {
        return Err(fail_key("invalid chain id"));
    }
    let target = normalize_hex_address_strict(&scope.target)?;
    if target == "0x0000000000000000000000000000000000000000" {
        return Err(fail_key("zero execution target"));
    }
    if scope.pool_namespace.is_some() && scope.pool_id.is_none() {
        return Err(fail_key("pool namespace without pool id"));
    }
    let pool_namespace = match (&scope.pool_id, &scope.pool_namespace) {
        (None, _) => None,
        (Some(_), ns) => Some(validate_opaque(
            ns.as_deref().unwrap_or("opaque"),
            "pool namespace",
        )?),
    };
    Ok(SelectorExecutionResourceScope {
        chain_id: scope.chain_id,
        target,
        pool_id: scope.pool_id.clone(),
        pool_namespace,
    })
}

fn resource_to_canonical(res: &SelectorExecutionResourceScope) -> CanonicalVal {
    let mut map = IndexMap::new();
    map.insert(
        "chainId".to_string(),
        CanonicalVal::Number(res.chain_id as f64),
    );
    map.insert(
        "target".to_string(),
        CanonicalVal::String(res.target.clone()),
    );
    if let Some(pid) = &res.pool_id {
        map.insert("poolId".to_string(), CanonicalVal::String(pid.clone()));
        if let Some(ns) = &res.pool_namespace {
            map.insert(
                "poolNamespace".to_string(),
                CanonicalVal::String(ns.clone()),
            );
        }
    }
    CanonicalVal::Object(map)
}

pub fn normalize_selector_execution_asset(
    asset: &SelectorExecutionAsset,
) -> Result<SelectorExecutionAsset, String> {
    let address = normalize_hex_address_strict(&asset.address)?;
    let id = match &asset.id {
        Some(raw) => Some(normalize_abi_integer_str(raw, "uint256")?),
        None => None,
    };
    Ok(SelectorExecutionAsset { address, id })
}

fn asset_to_canonical(asset: &SelectorExecutionAsset) -> CanonicalVal {
    let mut map = IndexMap::new();
    map.insert(
        "address".to_string(),
        CanonicalVal::String(asset.address.clone()),
    );
    if let Some(id) = &asset.id {
        map.insert("id".to_string(), CanonicalVal::String(id.clone()));
    }
    CanonicalVal::Object(map)
}

pub fn selector_execution_resource_key(
    scope: &SelectorExecutionResourceScope,
) -> Result<String, String> {
    let norm = normalize_selector_execution_resource(scope)?;
    let digest = hash_canonical(&resource_to_canonical(&norm))?;
    Ok(format!("execution-resource:{digest}"))
}

fn is_valid_selector_family_id(s: &str) -> bool {
    let Some(rest) = s.strip_prefix("execution:0x") else {
        return false;
    };
    let Some((sel, tail)) = rest.split_once(":abi-") else {
        return false;
    };
    sel.len() == 8
        && sel.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
        && tail.len() == 64
        && tail.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

pub fn is_valid_execution_instance_key(s: &str) -> bool {
    let Some(hex_digest) = s.strip_prefix("execution-instance:") else {
        return false;
    };
    hex_digest.len() == 64
        && hex_digest
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

pub fn selector_execution_instance_key(
    scope: &SelectorExecutionInstanceScope,
) -> Result<String, String> {
    let resource = normalize_selector_execution_resource(&scope.resource)?;
    if !is_valid_selector_family_id(&scope.family_id) {
        return Err(fail_key("instance requires a selector ABI family"));
    }
    let mut normalized_params: Vec<(Vec<u64>, String, SelectorAbiValue)> =
        Vec::with_capacity(scope.immutable_parameters.len());
    for item in &scope.immutable_parameters {
        let p = validate_path(&item.path)?;
        let param = parse_abi_param(&item.abi_type)?;
        let sighash_ty = format_param_sighash(&param);
        let norm_val = normalize_selector_abi_param(&param, &item.value)?;
        normalized_params.push((p, sighash_ty, norm_val));
    }
    normalized_params.sort_by(|a, b| a.0.cmp(&b.0));
    for w in normalized_params.windows(2) {
        if w[0].0 == w[1].0 {
            return Err(fail_key("duplicate immutable ABI path"));
        }
    }
    let param_vals: Vec<CanonicalVal> = normalized_params
        .into_iter()
        .map(|(p, ty, val)| {
            let mut m = IndexMap::new();
            m.insert(
                "path".to_string(),
                CanonicalVal::Array(
                    p.into_iter()
                        .map(|i| CanonicalVal::Number(i as f64))
                        .collect(),
                ),
            );
            m.insert("type".to_string(), CanonicalVal::String(ty));
            m.insert("value".to_string(), val.to_canonical());
            CanonicalVal::Object(m)
        })
        .collect();
    let mut root = IndexMap::new();
    root.insert(
        "family".to_string(),
        CanonicalVal::String(scope.family_id.clone()),
    );
    root.insert("resource".to_string(), resource_to_canonical(&resource));
    root.insert("parameters".to_string(), CanonicalVal::Array(param_vals));
    let digest = hash_canonical(&CanonicalVal::Object(root))?;
    Ok(format!("execution-instance:{digest}"))
}

pub fn selector_execution_route_key(
    instance: &str,
    scope: &SelectorExecutionRouteScope,
) -> Result<String, String> {
    if !is_valid_execution_instance_key(instance) {
        return Err(fail_key("route requires a selector execution instance"));
    }
    let token_in = normalize_selector_execution_asset(&scope.token_in)?;
    let token_out = normalize_selector_execution_asset(&scope.token_out)?;
    let mut root = IndexMap::new();
    root.insert(
        "instance".to_string(),
        CanonicalVal::String(instance.to_string()),
    );
    root.insert("tokenIn".to_string(), asset_to_canonical(&token_in));
    root.insert("tokenOut".to_string(), asset_to_canonical(&token_out));
    if let Some(dir) = &scope.direction {
        root.insert(
            "direction".to_string(),
            CanonicalVal::String(validate_opaque(dir, "route direction")?),
        );
    }
    let digest = hash_canonical(&CanonicalVal::Object(root))?;
    Ok(format!("execution-route:{digest}"))
}

pub fn selector_asset_offer_key(
    instance: &str,
    asset: &SelectorExecutionAsset,
) -> Result<String, String> {
    if !is_valid_execution_instance_key(instance) {
        return Err(fail_key("offer requires a selector execution instance"));
    }
    let norm_asset = normalize_selector_execution_asset(asset)?;
    let mut root = IndexMap::new();
    root.insert(
        "instance".to_string(),
        CanonicalVal::String(instance.to_string()),
    );
    root.insert("asset".to_string(), asset_to_canonical(&norm_asset));
    let digest = hash_canonical(&CanonicalVal::Object(root))?;
    Ok(format!("execution-offer:{digest}"))
}

pub fn selector_asset_resource_key(
    scope: &SelectorExecutionResourceScope,
    asset: &SelectorExecutionAsset,
) -> Result<String, String> {
    let norm_res = normalize_selector_execution_resource(scope)?;
    let norm_asset = normalize_selector_execution_asset(asset)?;
    let mut root = IndexMap::new();
    root.insert("resource".to_string(), resource_to_canonical(&norm_res));
    root.insert("asset".to_string(), asset_to_canonical(&norm_asset));
    let digest = hash_canonical(&CanonicalVal::Object(root))?;
    Ok(format!("execution-asset-resource:{digest}"))
}
