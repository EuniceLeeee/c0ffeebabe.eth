//! Lossless JSON boundary helpers converting declarative JSON files into strongly-typed
//! `DeclVal` and `CanonicalValue` representations.

#![forbid(unsafe_code)]

use crate::canonical_identity::CanonicalVal;
use crate::declarative_values::DeclVal;
use indexmap::IndexMap;
use serde_json::Value;

/// Convert a parsed `serde_json::Value` into strongly-typed [`DeclVal`].
pub fn json_to_decl(value: &Value) -> DeclVal {
    match value {
        Value::Null => DeclVal::Null,
        Value::Bool(b) => DeclVal::Bool(*b),
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                DeclVal::Number(i as f64)
            } else if let Some(u) = n.as_u64() {
                DeclVal::Number(u as f64)
            } else {
                DeclVal::Number(n.as_f64().unwrap_or(f64::NAN))
            }
        }
        Value::String(s) => DeclVal::String(s.clone()),
        Value::Array(arr) => DeclVal::Array(arr.iter().map(json_to_decl).collect()),
        Value::Object(map) => {
            let mut out = IndexMap::with_capacity(map.len());
            for (k, v) in map {
                out.insert(k.clone(), json_to_decl(v));
            }
            DeclVal::Object(out)
        }
    }
}

/// Convert a parsed `serde_json::Value` into [`CanonicalVal`] for canonical hashing.
pub fn json_to_canonical(value: &Value) -> Result<CanonicalVal, String> {
    match value {
        Value::Null => Ok(CanonicalVal::Null),
        Value::Bool(b) => Ok(CanonicalVal::Bool(*b)),
        Value::Number(n) => {
            let f = n
                .as_f64()
                .ok_or_else(|| format!("non-representable JSON number: {n}"))?;
            Ok(CanonicalVal::Number(f))
        }
        Value::String(s) => Ok(CanonicalVal::String(s.clone())),
        Value::Array(arr) => {
            let mut out = Vec::with_capacity(arr.len());
            for item in arr {
                out.push(json_to_canonical(item)?);
            }
            Ok(CanonicalVal::Array(out))
        }
        Value::Object(map) => {
            let mut out = IndexMap::with_capacity(map.len());
            for (k, v) in map {
                out.insert(k.clone(), json_to_canonical(v)?);
            }
            Ok(CanonicalVal::Object(out))
        }
    }
}

/// Convert a [`DeclVal`] into [`CanonicalVal`] (rejecting `Undefined`).
pub fn decl_to_canonical(value: &DeclVal) -> Result<CanonicalVal, String> {
    match value {
        DeclVal::Undefined => Err("cannot canonicalize undefined".to_string()),
        DeclVal::Null => Ok(CanonicalVal::Null),
        DeclVal::Bool(b) => Ok(CanonicalVal::Bool(*b)),
        DeclVal::Number(n) => Ok(CanonicalVal::Number(*n)),
        DeclVal::BigInt(bi) => Ok(CanonicalVal::BigInt(bi.clone())),
        DeclVal::String(s) => Ok(CanonicalVal::String(s.clone())),
        DeclVal::Array(arr) => {
            let mut out = Vec::with_capacity(arr.len());
            for item in arr {
                out.push(decl_to_canonical(item)?);
            }
            Ok(CanonicalVal::Array(out))
        }
        DeclVal::Object(map) => {
            let mut out = IndexMap::with_capacity(map.len());
            for (k, v) in map {
                if !matches!(v, DeclVal::Undefined) {
                    out.insert(k.clone(), decl_to_canonical(v)?);
                }
            }
            Ok(CanonicalVal::Object(out))
        }
    }
}

/// Deterministic canonical JSON string matching `protocol-acceptance-guard-core.mjs:canonicalJsonString`.
pub fn canonical_json_string(value: &Value) -> Result<String, String> {
    match value {
        Value::Null | Value::Bool(_) | Value::Number(_) | Value::String(_) => {
            serde_json::to_string(value).map_err(|e| format!("json serialize error: {e}"))
        }
        Value::Array(arr) => {
            let mut parts = Vec::with_capacity(arr.len());
            for item in arr {
                parts.push(canonical_json_string(item)?);
            }
            Ok(format!("[{}]", parts.join(",")))
        }
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            let mut parts = Vec::with_capacity(keys.len());
            for k in keys {
                let k_str =
                    serde_json::to_string(k).map_err(|e| format!("json key serialize: {e}"))?;
                let v_str = canonical_json_string(&map[k])?;
                parts.push(format!("{k_str}:{v_str}"));
            }
            Ok(format!("{{{}}}", parts.join(",")))
        }
    }
}
