//! Canonical value hashing and deterministic SQL/Selector identity key derivation.
//!
//! 1:1 port of:
//! - `listener/src/searcher/venues/canonical-value.ts` (`hashCanonical`)
//! - `listener/src/searcher/sql-edge-price-index.ts` (`sqlDirectionId`)
//! - `listener/src/searcher/venues/selector-execution-keys.ts` (`selectorExecutionResourceKey`,
//!   `selectorFamilyIdentity`, `selectorExecutionInstanceKey`, `selectorAssetOfferKey`)
//! - `listener/src/searcher/sql-claim-tables.ts` (`claimInstanceKey`)
//! - `listener/src/searcher/venues/route-state-resources.ts` (`normalizeStateResourceKeys`,
//!   `stateResourceSetIdentity`)

#![forbid(unsafe_code)]

use std::collections::{BTreeMap, BTreeSet};

use alloy_primitives::{keccak256, Address, B256};
use sha2::{Digest, Sha256};

/// Canonical lossless JSON-like value used by `hash_canonical`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CanonicalValue {
    Null,
    Bool(bool),
    String(String),
    Number(i64),
    BigInt(String),
    Array(Vec<CanonicalValue>),
    Object(BTreeMap<String, CanonicalValue>),
}

impl CanonicalValue {
    pub fn from_json(value: &serde_json::Value) -> Result<Self, String> {
        match value {
            serde_json::Value::Null => Ok(Self::Null),
            serde_json::Value::Bool(b) => Ok(Self::Bool(*b)),
            serde_json::Value::String(s) => Ok(Self::String(s.clone())),
            serde_json::Value::Number(n) => {
                if let Some(i) = n.as_i64() {
                    Ok(Self::Number(i))
                } else {
                    Err(format!("unsupported non-i64 canonical JSON number: {n}"))
                }
            }
            serde_json::Value::Array(items) => {
                let mut out = Vec::with_capacity(items.len());
                for item in items {
                    out.push(Self::from_json(item)?);
                }
                Ok(Self::Array(out))
            }
            serde_json::Value::Object(map) => {
                let mut out = BTreeMap::new();
                for (k, v) in map {
                    out.insert(k.clone(), Self::from_json(v)?);
                }
                Ok(Self::Object(out))
            }
        }
    }
}

/// Computes lowercase hex SHA-256 of raw bytes.
pub fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    hex::encode(digest)
}

/// Computes `B256` SHA-256 of raw bytes.
pub fn sha256_b256(bytes: &[u8]) -> B256 {
    let digest = Sha256::digest(bytes);
    B256::from_slice(&digest)
}

/// Encodes a `CanonicalValue` identically to TS `writeCanonicalJson`.
pub fn encode_canonical_json(value: &CanonicalValue, out: &mut String) -> Result<(), String> {
    match value {
        CanonicalValue::Null => out.push_str(r#"["null"]"#),
        CanonicalValue::Bool(true) => out.push_str(r#"["boolean",true]"#),
        CanonicalValue::Bool(false) => out.push_str(r#"["boolean",false]"#),
        CanonicalValue::String(s) => {
            out.push_str(r#"["string","#);
            let encoded =
                serde_json::to_string(s).map_err(|e| format!("canonical string encode: {e}"))?;
            out.push_str(&encoded);
            out.push(']');
        }
        CanonicalValue::BigInt(s) => {
            out.push_str(r#"["bigint","#);
            let encoded =
                serde_json::to_string(s).map_err(|e| format!("canonical bigint encode: {e}"))?;
            out.push_str(&encoded);
            out.push(']');
        }
        CanonicalValue::Number(n) => {
            out.push_str(r#"["number","#);
            let num_str = n.to_string();
            let encoded = serde_json::to_string(&num_str)
                .map_err(|e| format!("canonical number encode: {e}"))?;
            out.push_str(&encoded);
            out.push(']');
        }
        CanonicalValue::Array(items) => {
            out.push_str(r#"["array",["#);
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                encode_canonical_json(item, out)?;
            }
            out.push_str("]]");
        }
        CanonicalValue::Object(map) => {
            out.push_str(r#"["object",["#);
            for (i, (k, v)) in map.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                out.push('[');
                let encoded_k =
                    serde_json::to_string(k).map_err(|e| format!("canonical key encode: {e}"))?;
                out.push_str(&encoded_k);
                out.push(',');
                encode_canonical_json(v, out)?;
                out.push(']');
            }
            out.push_str("]]");
        }
    }
    Ok(())
}

/// Computes the exact SHA-256 hex digest matching TS `hashCanonical(value)`.
pub fn hash_canonical(value: &CanonicalValue) -> Result<String, String> {
    let mut buf = String::with_capacity(256);
    encode_canonical_json(value, &mut buf)?;
    Ok(sha256_hex(buf.as_bytes()))
}

/// Formats an `Address` as lowercase `0x...` (42 chars).
#[inline]
pub fn format_addr_lower(addr: Address) -> String {
    format!("{addr:#x}")
}

/// Formats a `B256` as lowercase `0x...` (66 chars).
#[inline]
pub fn format_b256_lower(word: B256) -> String {
    format!("{word:#x}")
}

/// Validates a lowercase/mixed-case 20-byte `0x` address string.
pub fn parse_eth_address(raw: &str) -> Result<Address, String> {
    if raw.len() != 42 || !raw.starts_with("0x") {
        return Err(format!("invalid ethereum address: {raw}"));
    }
    raw.parse::<Address>()
        .map_err(|e| format!("invalid ethereum address '{raw}': {e}"))
}

/// Validates a strict lowercase 20-byte `0x[0-9a-f]{40}` address string (matching TS `isAddress`).
pub fn is_strict_lower_address(s: &str) -> bool {
    s.len() == 42
        && s.starts_with("0x")
        && s.as_bytes()[2..]
            .iter()
            .all(|&b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// Validates a 64-hex-char SHA-256 digest (case-insensitive when `allow_upper` is true).
pub fn is_hex_digest64(s: &str, allow_upper: bool) -> bool {
    s.len() == 64
        && s.as_bytes().iter().all(|&b| {
            b.is_ascii_digit()
                || (b'a'..=b'f').contains(&b)
                || (allow_upper && (b'A'..=b'F').contains(&b))
        })
}

/// Validates a `0x`-prefixed 32-byte word (`0x[0-9a-f]{64}`).
pub fn is_hex_word64(s: &str, allow_upper: bool) -> bool {
    s.len() == 66 && s.starts_with("0x") && is_hex_digest64(&s[2..], allow_upper)
}

/// Validates a `0x`-prefixed 4-byte selector (`0x[0-9a-f]{8}`).
pub fn is_hex_selector(s: &str, allow_upper: bool) -> bool {
    s.len() == 10
        && s.starts_with("0x")
        && s.as_bytes()[2..].iter().all(|&b| {
            b.is_ascii_digit()
                || (b'a'..=b'f').contains(&b)
                || (allow_upper && (b'A'..=b'F').contains(&b))
        })
}

/// Validates even-length `0x`-prefixed hex bytes up to `max_len` characters.
pub fn is_hex_bytes(s: &str, max_len: usize, allow_upper: bool) -> bool {
    s.len() >= 2
        && s.len() <= max_len
        && s.len().is_multiple_of(2)
        && s.starts_with("0x")
        && s.as_bytes()[2..].iter().all(|&b| {
            b.is_ascii_digit()
                || (b'a'..=b'f').contains(&b)
                || (allow_upper && (b'A'..=b'F').contains(&b))
        })
}

/// Returns `true` if the address is zero or an EVM precompile (`<= 0xff`).
pub fn is_precompile_or_zero_address(addr: Address) -> bool {
    let bytes = addr.as_slice();
    bytes[..19].iter().all(|&b| b == 0)
}

/// Exact port of TS `sqlDirectionId` (`sql-edge-price-index.ts:L72`).
#[allow(clippy::too_many_arguments)]
pub fn sql_direction_id(
    chain_id: u64,
    selector: &str,
    pool_address: &str,
    pool_namespace: Option<&str>,
    pool_id: Option<&str>,
    token_in: &str,
    token_in_id: Option<&str>,
    token_out: &str,
    token_out_id: Option<&str>,
) -> Result<String, String> {
    let tuple = serde_json::json!([
        chain_id.to_string(),
        selector,
        pool_address,
        pool_namespace,
        pool_id,
        token_in,
        token_in_id,
        token_out,
        token_out_id,
    ]);
    let serialized =
        serde_json::to_string(&tuple).map_err(|e| format!("sql_direction_id encode: {e}"))?;
    Ok(format!(
        "candidate-edge:v1:{}",
        sha256_hex(serialized.as_bytes())
    ))
}

/// Exact port of TS `claimInstanceKey` (`sql-claim-tables.ts:L51`).
pub fn claim_instance_key(
    chain_id: u64,
    selector: &str,
    target: &str,
    pool_namespace: Option<&str>,
    pool_id: Option<&str>,
    token_out: &str,
) -> Result<String, String> {
    let sel = selector.to_ascii_lowercase();
    let tgt = target.to_ascii_lowercase();
    let tok = token_out.to_ascii_lowercase();
    let pid = pool_id.map(str::to_ascii_lowercase);
    let tuple = serde_json::json!([chain_id, sel, tgt, pool_namespace, pid, tok]);
    let serialized =
        serde_json::to_string(&tuple).map_err(|e| format!("claim_instance_key encode: {e}"))?;
    Ok(format!(
        "claim-edge:v1:{}",
        sha256_hex(serialized.as_bytes())
    ))
}

/// Exact port of TS `selectorExecutionResourceKey` (`selector-execution-keys.ts:L215`).
pub fn selector_execution_resource_key(
    chain_id: u64,
    target: &str,
    pool_id: Option<&str>,
    pool_namespace: Option<&str>,
) -> Result<String, String> {
    if chain_id < 1 {
        return Err("selector execution identity: invalid chain id".into());
    }
    let addr = parse_eth_address(target)?;
    if addr == Address::ZERO {
        return Err("selector execution identity: zero execution target".into());
    }
    if pool_namespace.is_some() && pool_id.is_none() {
        return Err("selector execution identity: pool namespace without pool id".into());
    }
    let mut map = BTreeMap::new();
    map.insert(
        "chainId".to_string(),
        CanonicalValue::Number(i64::try_from(chain_id).map_err(|_| "chainId overflow")?),
    );
    map.insert("target".to_string(), CanonicalValue::String(format_addr_lower(addr)));
    if let Some(pid) = pool_id {
        let ns = pool_namespace.unwrap_or("opaque");
        if ns.is_empty() || ns.trim() != ns || ns.bytes().any(|b| b < 0x20) {
            return Err("selector execution identity: invalid pool namespace".into());
        }
        map.insert("poolId".to_string(), CanonicalValue::String(pid.to_string()));
        map.insert(
            "poolNamespace".to_string(),
            CanonicalValue::String(ns.to_string()),
        );
    }
    let digest = hash_canonical(&CanonicalValue::Object(map))?;
    Ok(format!("execution-resource:{digest}"))
}

/// Exact port of TS `normalizeStateResourceKeys` (`route-state-resources.ts:L7`).
pub fn normalize_state_resource_keys(keys: &[String]) -> Result<Vec<String>, String> {
    if keys.is_empty() || keys.len() > 256 {
        return Err("state resource keys must be a non-empty bounded array".into());
    }
    let mut dedup = BTreeSet::new();
    for k in keys {
        if k.trim().is_empty()
            || k.len() > 1024
            || k.bytes().any(|b| b < 0x20 || b == 0x7f)
        {
            return Err(
                "state resource keys require bounded data strings without control characters"
                    .into(),
            );
        }
        dedup.insert(k.clone());
    }
    Ok(dedup.into_iter().collect())
}

/// Exact port of TS `stateResourceSetIdentity` (`route-state-resources.ts:L51`).
pub fn state_resource_set_identity(keys: &[String]) -> Result<String, String> {
    if keys.len() == 1 {
        Ok(keys[0].clone())
    } else {
        let encoded = serde_json::to_string(keys)
            .map_err(|e| format!("state_resource_set_identity encode: {e}"))?;
        Ok(format!("state-resource-set:{encoded}"))
    }
}

/// Parses a Solidity function signature like
/// `"function swap(uint256 amount0Out, address to, (address a, uint24 fee) key) external returns (uint256)"`
/// into its canonical `sighash` form `"swap(uint256,address,(address,uint24))"` and 4-byte selector.
pub fn canonical_function_sighash_and_selector(raw_sig: &str) -> Result<(String, String), String> {
    let trimmed = raw_sig.trim();
    let without_prefix = trimmed
        .strip_prefix("function ")
        .or_else(|| trimmed.strip_prefix("function\t"))
        .unwrap_or(trimmed)
        .trim();
    let open_paren = without_prefix
        .find('(')
        .ok_or_else(|| format!("missing '(' in function signature: {raw_sig}"))?;
    let name = without_prefix[..open_paren].trim();
    if name.is_empty() {
        return Err(format!("empty function name in signature: {raw_sig}"));
    }
    let close_paren = find_matching_paren(without_prefix, open_paren)?;
    let params_str = &without_prefix[open_paren + 1..close_paren];
    let canon_params = canonicalize_param_list(params_str)?;
    let sighash = format!("{name}({canon_params})");
    let hash = keccak256(sighash.as_bytes());
    let selector = format!("0x{}", hex::encode(&hash[..4]));
    Ok((sighash, selector))
}

/// Exact port of TS `selectorFamilyIdentity` (`selector-execution-keys.ts:L111`).
pub fn selector_family_identity(
    signature: &str,
    expected_selector: Option<&str>,
) -> Result<(String, String, String), String> {
    let (canonical, selector) = canonical_function_sighash_and_selector(signature)?;
    if let Some(exp) = expected_selector {
        if !is_hex_selector(exp, true) || exp.to_ascii_lowercase() != selector {
            return Err(format!(
                "selector execution identity: selector differs from ABI (expected {exp}, computed {selector} from '{canonical}')"
            ));
        }
    }
    let abi_fp = hash_canonical(&CanonicalValue::String(canonical.clone()))?;
    let family_id = format!("execution:{selector}:abi-{abi_fp}");
    Ok((family_id, selector, canonical))
}

/// Exact port of TS `selectorExecutionInstanceKey` for funding offers (`immutableParameters: []`).
pub fn selector_funding_offer_key(
    chain_id: u64,
    family_id: &str,
    provider: &str,
    asset: &str,
    pool_id: Option<&str>,
    pool_namespace: Option<&str>,
) -> Result<String, String> {
    let prov = parse_eth_address(provider)?;
    if prov == Address::ZERO {
        return Err("zero funding provider".into());
    }
    let tok = parse_eth_address(asset)?;

    let mut resource_map = BTreeMap::new();
    resource_map.insert(
        "chainId".to_string(),
        CanonicalValue::Number(i64::try_from(chain_id).map_err(|_| "chainId overflow")?),
    );
    resource_map.insert(
        "target".to_string(),
        CanonicalValue::String(format_addr_lower(prov)),
    );
    if let Some(pid) = pool_id {
        resource_map.insert("poolId".to_string(), CanonicalValue::String(pid.to_string()));
        resource_map.insert(
            "poolNamespace".to_string(),
            CanonicalValue::String(pool_namespace.unwrap_or("opaque").to_string()),
        );
    }

    let mut inst_map = BTreeMap::new();
    inst_map.insert(
        "family".to_string(),
        CanonicalValue::String(family_id.to_string()),
    );
    inst_map.insert(
        "parameters".to_string(),
        CanonicalValue::Array(Vec::new()),
    );
    inst_map.insert("resource".to_string(), CanonicalValue::Object(resource_map));
    let inst_hash = hash_canonical(&CanonicalValue::Object(inst_map))?;
    let instance_key = format!("execution-instance:{inst_hash}");

    let mut asset_map = BTreeMap::new();
    asset_map.insert(
        "address".to_string(),
        CanonicalValue::String(format_addr_lower(tok)),
    );
    let mut offer_map = BTreeMap::new();
    offer_map.insert("asset".to_string(), CanonicalValue::Object(asset_map));
    offer_map.insert("instance".to_string(), CanonicalValue::String(instance_key));
    let offer_hash = hash_canonical(&CanonicalValue::Object(offer_map))?;
    Ok(format!("execution-offer:{offer_hash}"))
}

/// Finds the matching `)` for the `(` at `open_idx`.
pub(crate) fn find_matching_paren(s: &str, open_idx: usize) -> Result<usize, String> {
    let mut depth = 0usize;
    for (offset, ch) in s[open_idx..].char_indices() {
        match ch {
            '(' => depth += 1,
            ')' => {
                depth = depth.saturating_sub(1);
                if depth == 0 {
                    return Ok(open_idx + offset);
                }
            }
            _ => {}
        }
    }
    Err(format!("unbalanced parentheses in ABI signature: {s}"))
}

/// Splits a comma-separated parameter list at top-level parentheses depth 0.
pub(crate) fn split_top_level_commas(s: &str) -> Vec<&str> {
    let mut out = Vec::new();
    let mut depth = 0usize;
    let mut start = 0usize;
    for (idx, ch) in s.char_indices() {
        match ch {
            '(' => depth += 1,
            ')' => depth = depth.saturating_sub(1),
            ',' if depth == 0 => {
                out.push(&s[start..idx]);
                start = idx + 1;
            }
            _ => {}
        }
    }
    let tail = &s[start..];
    if !tail.trim().is_empty() || !out.is_empty() {
        out.push(tail);
    }
    out
}

/// Canonicalizes a Solidity parameter list (handling nested tuples, arrays, `indexed`, `memory`,
/// `calldata`, `storage`, `payable`, `uint`->`uint256`, `int`->`int256`, and parameter names).
pub(crate) fn canonicalize_param_list(params_str: &str) -> Result<String, String> {
    let trimmed = params_str.trim();
    if trimmed.is_empty() {
        return Ok(String::new());
    }
    let mut parts = Vec::new();
    for raw_param in split_top_level_commas(trimmed) {
        parts.push(canonicalize_single_param_type(raw_param)?);
    }
    Ok(parts.join(","))
}

fn canonicalize_single_param_type(raw_param: &str) -> Result<String, String> {
    let p = raw_param.trim();
    if p.is_empty() {
        return Err("empty ABI parameter".into());
    }
    // Strip optional leading "tuple" keyword before '('
    let p_tuple = if let Some(rest) = p.strip_prefix("tuple") {
        let rest_t = rest.trim_start();
        if rest_t.starts_with('(') {
            rest_t
        } else {
            p
        }
    } else {
        p
    };
    if p_tuple.starts_with('(') {
        let close = find_matching_paren(p_tuple, 0)?;
        let inner = canonicalize_param_list(&p_tuple[1..close])?;
        let after = p_tuple[close + 1..].trim_start();
        // Collect any trailing array suffixes like [] or [5][5]
        let mut suffix_end = 0usize;
        let bytes = after.as_bytes();
        while suffix_end < bytes.len() && bytes[suffix_end] == b'[' {
            let mut j = suffix_end + 1;
            while j < bytes.len() && bytes[j] != b']' {
                j += 1;
            }
            if j >= bytes.len() {
                return Err(format!("unclosed array bracket in ABI param: {raw_param}"));
            }
            suffix_end = j + 1;
        }
        let suffix = &after[..suffix_end];
        return Ok(format!("({inner}){suffix}"));
    }

    // Non-tuple parameter: first whitespace-delimited token is the base type + array suffix.
    // (Skip qualifiers if any precede, though in Solidity type always comes first.)
    let first_tok = p
        .split_whitespace()
        .next()
        .ok_or_else(|| format!("malformed ABI param: {raw_param}"))?;
    Ok(normalize_elementary_abi_type(first_tok))
}

/// Normalizes Solidity elementary type aliases (`uint` -> `uint256`, `int` -> `int256`, including
/// array forms like `uint[]`, `int[5]`, `address payable`).
pub(crate) fn normalize_elementary_abi_type(raw: &str) -> String {
    let bracket_idx = raw.find('[');
    let (base, suffix) = match bracket_idx {
        Some(idx) => (&raw[..idx], &raw[idx..]),
        None => (raw, ""),
    };
    let canon_base = match base {
        "uint" => "uint256",
        "int" => "int256",
        other => other,
    };
    format!("{canon_base}{suffix}")
}
