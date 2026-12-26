//! Zero-JSON strongly-typed core for `declarative-values.ts`,
//! `declarative-value-validation.ts`, `declarative-byte-layout.ts`,
//! `declarative-bytecode.ts`, and `selector-execution-evidence.ts`.

#![forbid(unsafe_code)]

use alloy_dyn_abi::{DynSolType, DynSolValue, FunctionExt, JsonAbiExt};
use alloy_json_abi::{Error as AbiError, Event as AbiEvent, Function as AbiFunction};
use alloy_primitives::{Address, B256, FixedBytes, I256, U256, keccak256};
use indexmap::{IndexMap, IndexSet};
use num_bigint::{BigInt, Sign};
use regex::Regex;
use sha2::{Digest, Sha256};

const MAX_BUDGET: usize = 100_000;
const MAX_PACKED_BYTES: usize = 65_535;
const SAFE_INT_MAX: i64 = 9_007_199_254_740_991;

const FORBIDDEN_KEYS: [&str; 3] = ["__proto__", "prototype", "constructor"];
const RESERVED_BINDINGS: [&str; 3] = ["constants", "missing", "index"];

/// Strongly-typed value domain for the declarative expression/program VM.
#[derive(Debug, Clone, PartialEq)]
pub enum DeclVal {
    Undefined,
    Null,
    Bool(bool),
    Number(f64),
    BigInt(BigInt),
    String(String),
    Array(Vec<DeclVal>),
    Object(IndexMap<String, DeclVal>),
}

impl DeclVal {
    pub fn is_truthy(&self) -> bool {
        match self {
            Self::Undefined | Self::Null => false,
            Self::Bool(b) => *b,
            Self::Number(n) => *n != 0.0 && !n.is_nan(),
            Self::BigInt(n) => n != &BigInt::from(0u8),
            Self::String(s) => !s.is_empty(),
            Self::Array(_) | Self::Object(_) => true,
        }
    }

    pub fn as_str(&self) -> Option<&str> {
        match self {
            Self::String(s) => Some(s.as_str()),
            _ => None,
        }
    }

    pub fn as_object(&self) -> Option<&IndexMap<String, DeclVal>> {
        match self {
            Self::Object(m) => Some(m),
            _ => None,
        }
    }

    pub fn as_array(&self) -> Option<&[DeclVal]> {
        match self {
            Self::Array(a) => Some(a.as_slice()),
            _ => None,
        }
    }

    pub fn js_to_string(&self) -> String {
        match self {
            Self::Undefined => "undefined".to_string(),
            Self::Null => "null".to_string(),
            Self::Bool(b) => b.to_string(),
            Self::Number(n) => format_js_f64(*n),
            Self::BigInt(n) => n.to_string(),
            Self::String(s) => s.clone(),
            Self::Array(items) => items
                .iter()
                .map(|x| match x {
                    Self::Null | Self::Undefined => String::new(),
                    other => other.js_to_string(),
                })
                .collect::<Vec<_>>()
                .join(","),
            Self::Object(_) => "[object Object]".to_string(),
        }
    }

    pub fn strict_eq(&self, other: &Self) -> bool {
        match (self, other) {
            (Self::Undefined, Self::Undefined) | (Self::Null, Self::Null) => true,
            (Self::Bool(a), Self::Bool(b)) => a == b,
            (Self::Number(a), Self::Number(b)) => a == b,
            (Self::BigInt(a), Self::BigInt(b)) => a == b,
            (Self::String(a), Self::String(b)) => a == b,
            _ => false,
        }
    }
}

fn format_js_f64(x: f64) -> String {
    if x.is_nan() {
        return "NaN".to_string();
    }
    if x.is_infinite() {
        return if x > 0.0 { "Infinity" } else { "-Infinity" }.to_string();
    }
    if x == 0.0 {
        return "0".to_string();
    }
    let max_safe_plus_one = (1u64 << 53) as f64;
    if x.fract() == 0.0 && x.abs() < max_safe_plus_one {
        return (x as i64).to_string();
    }
    format!("{x}")
}

#[derive(Debug, Clone)]
pub struct DeclarativeValuesDocument {
    pub inputs: Vec<String>,
    pub abi: IndexMap<String, Vec<String>>,
    pub constants: IndexMap<String, DeclVal>,
    pub expressions: IndexMap<String, DeclVal>,
    pub programs: IndexMap<String, Vec<DeclVal>>,
}

#[derive(Debug, Clone)]
pub struct CompiledAbiBundle {
    pub functions: IndexMap<String, AbiFunction>,
    pub events: IndexMap<String, AbiEvent>,
    pub errors: IndexMap<String, AbiError>,
}

impl CompiledAbiBundle {
    pub fn parse(fragments: &[String]) -> Result<Self, String> {
        let (bundle, warnings) = Self::parse_lenient(fragments);
        if let Some((frag, err)) = warnings.first() {
            return Err(format!("invalid ABI fragment {frag}: {err}"));
        }
        Ok(bundle)
    }

    pub fn parse_lenient(fragments: &[String]) -> (Self, Vec<(String, String)>) {
        let mut functions = IndexMap::new();
        let mut events = IndexMap::new();
        let mut errors = IndexMap::new();
        let mut warnings = Vec::new();
        for frag in fragments {
            let trimmed = frag.trim();
            if trimmed.starts_with("event ") {
                match AbiEvent::parse(trimmed) {
                    Ok(ev) => {
                        events.insert(ev.name.clone(), ev.clone());
                        events.insert(ev.signature(), ev);
                    }
                    Err(e) => warnings.push((frag.clone(), e.to_string())),
                }
            } else if trimmed.starts_with("error ") {
                match AbiError::parse(trimmed) {
                    Ok(err) => {
                        errors.insert(err.name.clone(), err.clone());
                        errors.insert(err.signature(), err);
                    }
                    Err(e) => warnings.push((frag.clone(), e.to_string())),
                }
            } else if trimmed.starts_with("function ") {
                match AbiFunction::parse(trimmed) {
                    Ok(func) => {
                        functions.insert(func.name.clone(), func.clone());
                        functions.insert(func.signature(), func);
                    }
                    Err(e) => warnings.push((frag.clone(), e.to_string())),
                }
            } else {
                warnings.push((frag.clone(), "unsupported fragment".to_string()));
            }
        }
        (
            Self {
                functions,
                events,
                errors,
            },
            warnings,
        )
    }

    pub fn get_function(&self, name_or_sig: &str) -> Result<&AbiFunction, String> {
        self.functions
            .get(name_or_sig)
            .ok_or_else(|| format!("unknown ABI function {name_or_sig}"))
    }

    pub fn get_event(&self, name_or_sig: &str) -> Result<&AbiEvent, String> {
        self.events
            .get(name_or_sig)
            .ok_or_else(|| format!("unknown ABI event {name_or_sig}"))
    }

    pub fn get_error(&self, name_or_sig: &str) -> Result<&AbiError, String> {
        self.errors
            .get(name_or_sig)
            .ok_or_else(|| format!("unknown ABI error {name_or_sig}"))
    }
}

pub type ScalarMathFn = Box<dyn Fn(&BigInt) -> Result<BigInt, String> + Send + Sync>;
pub type ModelMathFn = Box<dyn Fn(&DeclVal) -> Result<DeclVal, String> + Send + Sync>;

#[derive(Clone)]
pub struct CompiledDeclarativeValues {
    pub doc: DeclarativeValuesDocument,
    pub abis: IndexMap<String, CompiledAbiBundle>,
    pub bound_models: IndexMap<String, std::sync::Arc<ModelMathFn>>,
}

impl std::fmt::Debug for CompiledDeclarativeValues {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CompiledDeclarativeValues")
            .field("doc", &self.doc)
            .field("abis", &self.abis)
            .field("bound_models", &self.bound_models.keys().collect::<Vec<_>>())
            .finish()
    }
}

impl CompiledDeclarativeValues {
    pub fn with_models(mut self, models: IndexMap<String, ModelMathFn>) -> Self {
        for (k, v) in models {
            self.bound_models.insert(k, std::sync::Arc::new(v));
        }
        self
    }
}

pub fn op_arity(op: &str) -> Option<(usize, usize)> {
    match op {
        "packedSlices" => Some((4, 4)),
        "decode" => Some((4, 4)),
        "create2Address"
        | "decodeErrorCanonical"
        | "decodeEventCanonical"
        | "decodeAll"
        | "if"
        | "map"
        | "flatMap"
        | "filter"
        | "some"
        | "every"
        | "encode"
        | "bytes" => Some((3, 3)),
        "decodeCanonical" => Some((3, 4)),
        "chunks" | "shrUint" | "andUint" | "signedWord" | "packedHash" | "abiEncode" | "mul"
        | "max" | "program" | "pow" | "bytecodeGetter" | "get" | "sameAddress" | "eq" | "ne"
        | "gt" | "gte" | "lt" | "lte" | "add" | "sub" | "div" | "min" | "coalesce" | "omit"
        | "at" | "join" | "assertSource" | "maskHash" | "matches" | "expression" | "math"
        | "model" => Some((2, 2)),
        "sumUint" | "simulationActor" | "programReceipt" | "number" | "lower" | "unique"
        | "successful" | "word" | "bool" | "objectEntries" | "objectFromEntries" | "uint"
        | "address" | "hash" | "codeHash" | "defined" | "not" | "length" | "string" | "sortId"
        | "result" | "returned" | "code" | "shape" | "wordSurface" | "source" | "effects"
        | "tokenDelta" | "supplyDelta" | "event" | "requestFailure" => Some((1, 1)),
        "addressWord" => Some((1, 2)),
        "and" | "or" | "merge" | "concat" => Some((1, 10_000)),
        _ => None,
    }
}

pub fn validate_binding(name: &str) -> Result<(), String> {
    let mut chars = name.chars();
    let Some(first) = chars.next() else {
        return Err("invalid declarative binding".to_string());
    };
    if !first.is_ascii_alphabetic()
        || !chars.all(|c| c.is_ascii_alphanumeric())
        || RESERVED_BINDINGS.contains(&name)
        || FORBIDDEN_KEYS.contains(&name)
    {
        return Err("invalid declarative binding".to_string());
    }
    Ok(())
}

pub fn validate_declarative_value(x: &DeclVal, path: &str) -> Result<(), String> {
    match x {
        DeclVal::Undefined | DeclVal::BigInt(_) => {
            return Err(format!("non-JSON definition: {path}"));
        }
        DeclVal::Number(n) => {
            if !n.is_finite() || n.fract() != 0.0 || n.abs() > SAFE_INT_MAX as f64 {
                return Err(format!("unsafe JSON number: {path}"));
            }
        }
        DeclVal::Null | DeclVal::Bool(_) | DeclVal::String(_) => {}
        DeclVal::Array(items) => {
            for (i, item) in items.iter().enumerate() {
                validate_declarative_value(item, &format!("{path}.{i}"))?;
            }
        }
        DeclVal::Object(map) => {
            for k in map.keys() {
                if FORBIDDEN_KEYS.contains(&k.as_str()) {
                    return Err(format!("forbidden definition key: {k}"));
                }
            }
            if let Some(op_val) = map.get("op") {
                let Some(op_name) = op_val.as_str() else {
                    return Err(format!("unknown expression: {path}"));
                };
                let Some((min_a, max_a)) = op_arity(op_name) else {
                    return Err(format!("unknown expression: {path}"));
                };
                let Some(DeclVal::Array(args)) = map.get("args") else {
                    return Err(format!("unknown expression: {path}"));
                };
                if map.keys().any(|k| k != "op" && k != "args") {
                    return Err(format!("unknown expression: {path}"));
                }
                if args.len() < min_a || args.len() > max_a {
                    return Err("invalid operation arity".to_string());
                }
            }
            for (k, v) in map {
                validate_declarative_value(v, &format!("{path}.{k}"))?;
            }
        }
    }
    Ok(())
}

pub fn validate_declarative_statements(items: &[DeclVal]) -> Result<(), String> {
    const ACTIONS: [&str; 6] = ["let", "assert", "evaluate", "return", "try", "attempt"];
    for item in items {
        let Some(map) = item.as_object() else {
            return Err("invalid declarative statement".to_string());
        };
        let actions: Vec<&str> = ACTIONS
            .iter()
            .copied()
            .filter(|k| map.contains_key(*k))
            .collect();
        if actions.len() != 1 {
            return Err("invalid declarative statement".to_string());
        }
        let action = actions[0];
        let extra = match action {
            "let" => Some("value"),
            "assert" => Some("error"),
            "try" => Some("recoverWhen"),
            "attempt" => Some("catch"),
            _ => None,
        };
        for k in map.keys() {
            let ks = k.as_str();
            if ks != action && ks != "when" && Some(ks) != extra {
                return Err("unknown declaration statement field".to_string());
            }
        }
        if action == "let" {
            let name = map
                .get("let")
                .and_then(DeclVal::as_str)
                .ok_or_else(|| "invalid declarative binding".to_string())?;
            validate_binding(name)?;
        } else if action == "try" {
            let body = map
                .get("try")
                .and_then(DeclVal::as_array)
                .ok_or_else(|| "expected declarative statements".to_string())?;
            validate_declarative_statements(body)?;
        } else if action == "attempt" {
            let body = map
                .get("attempt")
                .and_then(DeclVal::as_array)
                .ok_or_else(|| "expected declarative statements".to_string())?;
            let catch_body = map
                .get("catch")
                .and_then(DeclVal::as_array)
                .ok_or_else(|| "expected declarative statements".to_string())?;
            validate_declarative_statements(body)?;
            validate_declarative_statements(catch_body)?;
        }
    }
    Ok(())
}

fn visit_decl_value(
    value: &DeclVal,
    f: &mut dyn FnMut(&DeclVal) -> Result<(), String>,
) -> Result<(), String> {
    f(value)?;
    match value {
        DeclVal::Array(items) => {
            for item in items {
                visit_decl_value(item, f)?;
            }
        }
        DeclVal::Object(map) => {
            for v in map.values() {
                visit_decl_value(v, f)?;
            }
        }
        _ => {}
    }
    Ok(())
}

impl CompiledDeclarativeValues {
    pub fn compile(
        doc: DeclarativeValuesDocument,
        known_models: &IndexSet<String>,
    ) -> Result<Self, String> {
        let mut abis = IndexMap::new();
        for (k, frags) in &doc.abi {
            let (bundle, _) = CompiledAbiBundle::parse_lenient(frags);
            abis.insert(k.clone(), bundle);
        }
        for name in &doc.inputs {
            validate_binding(name)?;
        }
        let check_node = |node: &DeclVal| -> Result<(), String> {
            let Some(map) = node.as_object() else {
                return Ok(());
            };
            let Some(op) = map.get("op").and_then(DeclVal::as_str) else {
                return Ok(());
            };
            let Some(args) = map.get("args").and_then(DeclVal::as_array) else {
                return Ok(());
            };
            if matches!(op, "map" | "flatMap" | "filter" | "some" | "every") {
                let b = args
                    .get(1)
                    .and_then(DeclVal::as_str)
                    .ok_or_else(|| "invalid declarative binding".to_string())?;
                validate_binding(b)?;
            }
            if op == "model" {
                let mname = args
                    .first()
                    .and_then(DeclVal::as_str)
                    .ok_or_else(|| "unknown math model".to_string())?;
                if !known_models.contains(mname) {
                    return Err("unknown math model".to_string());
                }
            }
            if op == "expression" || op == "program" {
                let Some(arg_map) = args.get(1).and_then(DeclVal::as_object) else {
                    return Err("declaration arguments must be named".to_string());
                };
                for k in arg_map.keys() {
                    validate_binding(k)?;
                }
            }
            Ok(())
        };
        for v in doc.constants.values() {
            validate_declarative_value(v, "document.constants")?;
            visit_decl_value(v, &mut |n| check_node(n))?;
        }
        for v in doc.expressions.values() {
            validate_declarative_value(v, "document.expressions")?;
            visit_decl_value(v, &mut |n| check_node(n))?;
        }
        for stmts in doc.programs.values() {
            for s in stmts {
                validate_declarative_value(s, "document.programs")?;
                visit_decl_value(s, &mut |n| check_node(n))?;
            }
            validate_declarative_statements(stmts)?;
        }

        let mut active = IndexSet::new();
        let mut checked = IndexSet::new();
        fn check_cycle(
            doc: &DeclarativeValuesDocument,
            kind: &str,
            name: &str,
            active: &mut IndexSet<String>,
            checked: &mut IndexSet<String>,
        ) -> Result<(), String> {
            let key = format!("{kind}:{name}");
            if active.contains(&key) {
                return Err("cyclic declarative expression/program".to_string());
            }
            if checked.contains(&key) {
                return Ok(());
            }
            let target_val = if kind == "expression" {
                doc.expressions
                    .get(name)
                    .cloned()
                    .ok_or_else(|| "unknown named declaration".to_string())?
            } else {
                let stmts = doc
                    .programs
                    .get(name)
                    .ok_or_else(|| "unknown named declaration".to_string())?;
                DeclVal::Array(stmts.clone())
            };
            active.insert(key.clone());
            let mut refs = Vec::new();
            visit_decl_value(&target_val, &mut |node| {
                if let Some(m) = node.as_object()
                    && let Some(op) = m.get("op").and_then(DeclVal::as_str)
                    && (op == "expression" || op == "program")
                {
                    let Some(args) = m.get("args").and_then(DeclVal::as_array) else {
                        return Err("declaration names must be literal".to_string());
                    };
                    let Some(n) = args.first().and_then(DeclVal::as_str) else {
                        return Err("declaration names must be literal".to_string());
                    };
                    if n.starts_with('$') {
                        return Err("declaration names must be literal".to_string());
                    }
                    refs.push((op.to_string(), n.to_string()));
                }
                Ok(())
            })?;
            for (rk, rn) in refs {
                check_cycle(doc, &rk, &rn, active, checked)?;
            }
            active.shift_remove(&key);
            checked.insert(key);
            Ok(())
        }
        for name in doc.expressions.keys() {
            check_cycle(&doc, "expression", name, &mut active, &mut checked)?;
        }
        for name in doc.programs.keys() {
            check_cycle(&doc, "program", name, &mut active, &mut checked)?;
        }

        Ok(Self {
            doc,
            abis,
            bound_models: IndexMap::new(),
        })
    }

    fn prepare_env(&self, env: &IndexMap<String, DeclVal>) -> IndexMap<String, DeclVal> {
        let mut out = IndexMap::new();
        out.insert("missing".to_string(), DeclVal::Undefined);
        for name in &self.doc.inputs {
            out.insert(name.clone(), DeclVal::Undefined);
        }
        for (k, v) in env {
            out.insert(k.clone(), v.clone());
        }
        out.insert(
            "constants".to_string(),
            DeclVal::Object(self.doc.constants.clone()),
        );
        out
    }

    pub fn evaluate(
        &self,
        expr: &DeclVal,
        env: &IndexMap<String, DeclVal>,
    ) -> Result<DeclVal, String> {
        self.evaluate_with_hooks(expr, env, &IndexMap::new(), &IndexMap::new())
    }

    pub fn evaluate_with_hooks(
        &self,
        expr: &DeclVal,
        env: &IndexMap<String, DeclVal>,
        math: &IndexMap<String, ScalarMathFn>,
        models: &IndexMap<String, ModelMathFn>,
    ) -> Result<DeclVal, String> {
        let prepared = self.prepare_env(env);
        let mut budget = 0usize;
        eval_internal(self, expr, &prepared, &mut budget, math, models)
    }

    pub fn run(
        &self,
        statements: &[DeclVal],
        env: &IndexMap<String, DeclVal>,
    ) -> Result<DeclVal, String> {
        self.run_with_hooks(statements, env, &IndexMap::new(), &IndexMap::new())
    }

    pub fn run_with_hooks(
        &self,
        statements: &[DeclVal],
        env: &IndexMap<String, DeclVal>,
        math: &IndexMap<String, ScalarMathFn>,
        models: &IndexMap<String, ModelMathFn>,
    ) -> Result<DeclVal, String> {
        let mut prepared = self.prepare_env(env);
        let mut budget = 0usize;
        run_internal(self, statements, &mut prepared, &mut budget, math, models)
    }
}

fn max_uint256() -> BigInt {
    (BigInt::from(1u8) << 256usize) - BigInt::from(1u8)
}

fn uint256_limit() -> BigInt {
    BigInt::from(1u8) << 256usize
}

fn to_bigint(v: &DeclVal) -> Result<BigInt, String> {
    match v {
        DeclVal::BigInt(n) => Ok(n.clone()),
        DeclVal::Bool(b) => Ok(BigInt::from(u8::from(*b))),
        DeclVal::Number(n) => {
            if !n.is_finite() || n.fract() != 0.0 {
                return Err(format!("RangeError: cannot convert {n} to BigInt"));
            }
            Ok(BigInt::from(*n as i128))
        }
        DeclVal::String(s) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                return Ok(BigInt::from(0u8));
            }
            if let Some(hex_body) = trimmed
                .strip_prefix("0x")
                .or_else(|| trimmed.strip_prefix("0X"))
            {
                BigInt::parse_bytes(hex_body.as_bytes(), 16)
                    .ok_or_else(|| format!("SyntaxError: Cannot convert {s} to a BigInt"))
            } else {
                trimmed
                    .parse::<BigInt>()
                    .map_err(|_| format!("SyntaxError: Cannot convert {s} to a BigInt"))
            }
        }
        _ => Err("TypeError: Cannot convert value to BigInt".to_string()),
    }
}

fn to_number_f64(v: &DeclVal) -> Result<f64, String> {
    match v {
        DeclVal::Number(n) => Ok(*n),
        DeclVal::BigInt(bi) => bi
            .to_string()
            .parse::<f64>()
            .map_err(|_| "unsafe declaration number".to_string()),
        DeclVal::Bool(b) => Ok(if *b { 1.0 } else { 0.0 }),
        DeclVal::Null => Ok(0.0),
        DeclVal::String(s) => {
            let t = s.trim();
            if t.is_empty() {
                Ok(0.0)
            } else {
                t.parse::<f64>()
                    .map_err(|_| "unsafe declaration number".to_string())
            }
        }
        _ => Err("unsafe declaration number".to_string()),
    }
}

pub fn checksum_address(raw: &str) -> Result<String, String> {
    if raw.len() != 42
        || !raw.starts_with("0x")
        || !raw.as_bytes()[2..].iter().all(|b| b.is_ascii_hexdigit())
    {
        return Err(format!("TypeError: invalid address {raw}"));
    }
    let parsed: Address = raw
        .parse()
        .map_err(|_| format!("TypeError: invalid address {raw}"))?;
    let checksum = parsed.to_checksum(None);
    let hex_part = &raw[2..];
    let has_lower = hex_part.bytes().any(|b| b.is_ascii_lowercase());
    let has_upper = hex_part.bytes().any(|b| b.is_ascii_uppercase());
    if has_lower && has_upper && raw != checksum {
        return Err(format!("TypeError: bad address checksum {raw}"));
    }
    Ok(checksum)
}

fn same_address(a: &str, b: &str) -> Result<bool, String> {
    Ok(checksum_address(a)?.eq_ignore_ascii_case(&checksum_address(b)?))
}

fn decode_hex_bytes(raw: &str) -> Result<Vec<u8>, String> {
    let Some(rest) = raw.strip_prefix("0x") else {
        return Err("TypeError: invalid hex bytes".to_string());
    };
    if !rest.len().is_multiple_of(2) {
        return Err("TypeError: invalid hex bytes".to_string());
    }
    hex::decode(rest).map_err(|_| "TypeError: invalid hex bytes".to_string())
}

fn bigint_to_u256(n: &BigInt) -> Result<U256, String> {
    if n.sign() == Sign::Minus || n > &max_uint256() {
        return Err("integer out of uint256 range".to_string());
    }
    let (_, bytes) = n.to_bytes_be();
    Ok(U256::from_be_slice(&bytes))
}

fn bigint_to_i256(n: &BigInt, bits: usize) -> Result<I256, String> {
    let one = BigInt::from(1u8);
    let half = &one << (bits - 1);
    let min_v = -half.clone();
    let max_v = half - one;
    if n < &min_v || n > &max_v {
        return Err(format!("integer out of int{bits} range"));
    }
    let two256 = BigInt::from(1u8) << 256usize;
    let unsigned = if n.sign() == Sign::Minus {
        &two256 + n
    } else {
        n.clone()
    };
    let (_, bytes) = unsigned.to_bytes_be();
    Ok(I256::from_raw(U256::from_be_slice(&bytes)))
}

fn u256_to_bigint(u: U256) -> BigInt {
    BigInt::from_bytes_be(Sign::Plus, &u.to_be_bytes::<32>())
}

fn i256_to_bigint(v: I256) -> BigInt {
    if v.is_negative() {
        let raw = u256_to_bigint(v.into_raw());
        raw - (BigInt::from(1u8) << 256usize)
    } else {
        u256_to_bigint(v.into_raw())
    }
}

pub fn decl_to_dyn_sol(ty: &DynSolType, val: &DeclVal) -> Result<DynSolValue, String> {
    match ty {
        DynSolType::Bool => match val {
            DeclVal::Bool(b) => Ok(DynSolValue::Bool(*b)),
            DeclVal::BigInt(n) if n == &BigInt::from(0u8) => Ok(DynSolValue::Bool(false)),
            DeclVal::BigInt(n) if n == &BigInt::from(1u8) => Ok(DynSolValue::Bool(true)),
            _ => Err("invalid bool ABI argument".to_string()),
        },
        DynSolType::Address => {
            let s = val
                .as_str()
                .ok_or_else(|| "invalid address ABI argument".to_string())?;
            let cs = checksum_address(s)?;
            let addr: Address = cs
                .parse()
                .map_err(|_| "invalid address ABI argument".to_string())?;
            Ok(DynSolValue::Address(addr))
        }
        DynSolType::Uint(bits) => {
            let n = to_bigint(val)?;
            let limit = BigInt::from(1u8) << *bits;
            if n.sign() == Sign::Minus || n >= limit {
                return Err(format!("uint{bits} overflow"));
            }
            Ok(DynSolValue::Uint(bigint_to_u256(&n)?, *bits))
        }
        DynSolType::Int(bits) => {
            let n = to_bigint(val)?;
            Ok(DynSolValue::Int(bigint_to_i256(&n, *bits)?, *bits))
        }
        DynSolType::FixedBytes(n) => {
            let s = val
                .as_str()
                .ok_or_else(|| "invalid fixed bytes ABI argument".to_string())?;
            let bytes = decode_hex_bytes(s)?;
            if bytes.len() != *n {
                return Err(format!("expected {n} bytes, got {}", bytes.len()));
            }
            let mut word = [0u8; 32];
            word[..*n].copy_from_slice(&bytes);
            Ok(DynSolValue::FixedBytes(FixedBytes::from(word), *n))
        }
        DynSolType::Bytes => {
            let s = val
                .as_str()
                .ok_or_else(|| "invalid bytes ABI argument".to_string())?;
            Ok(DynSolValue::Bytes(decode_hex_bytes(s)?))
        }
        DynSolType::String => {
            let s = val
                .as_str()
                .ok_or_else(|| "invalid string ABI argument".to_string())?;
            Ok(DynSolValue::String(s.to_string()))
        }
        DynSolType::Array(inner) => {
            let arr = val
                .as_array()
                .ok_or_else(|| "expected array ABI argument".to_string())?;
            let mut out = Vec::with_capacity(arr.len());
            for item in arr {
                out.push(decl_to_dyn_sol(inner, item)?);
            }
            Ok(DynSolValue::Array(out))
        }
        DynSolType::FixedArray(inner, len) => {
            let arr = val
                .as_array()
                .ok_or_else(|| "expected fixed array ABI argument".to_string())?;
            if arr.len() != *len {
                return Err("fixed array length mismatch".to_string());
            }
            let mut out = Vec::with_capacity(arr.len());
            for item in arr {
                out.push(decl_to_dyn_sol(inner, item)?);
            }
            Ok(DynSolValue::FixedArray(out))
        }
        DynSolType::Tuple(fields) => {
            let arr = val
                .as_array()
                .ok_or_else(|| "expected tuple array ABI argument".to_string())?;
            if arr.len() != fields.len() {
                return Err("tuple length mismatch".to_string());
            }
            let mut out = Vec::with_capacity(fields.len());
            for (ft, item) in fields.iter().zip(arr.iter()) {
                out.push(decl_to_dyn_sol(ft, item)?);
            }
            Ok(DynSolValue::Tuple(out))
        }
        _ => Err(format!("unsupported DynSolType {ty}")),
    }
}

pub fn dyn_sol_to_decl(val: &DynSolValue) -> DeclVal {
    match val {
        DynSolValue::Bool(b) => DeclVal::Bool(*b),
        DynSolValue::Address(a) => DeclVal::String(a.to_checksum(None)),
        DynSolValue::Uint(u, _) => DeclVal::BigInt(u256_to_bigint(*u)),
        DynSolValue::Int(i, _) => DeclVal::BigInt(i256_to_bigint(*i)),
        DynSolValue::FixedBytes(fb, n) => DeclVal::String(format!("0x{}", hex::encode(&fb[..*n]))),
        DynSolValue::Bytes(b) => DeclVal::String(format!("0x{}", hex::encode(b))),
        DynSolValue::String(s) => DeclVal::String(s.clone()),
        DynSolValue::Array(items) | DynSolValue::FixedArray(items) | DynSolValue::Tuple(items) => {
            DeclVal::Array(items.iter().map(dyn_sol_to_decl).collect())
        }
        DynSolValue::Function(f) => DeclVal::String(format!("0x{}", hex::encode(f.as_slice()))),
        DynSolValue::CustomStruct { tuple, .. } => {
            DeclVal::Array(tuple.iter().map(dyn_sol_to_decl).collect())
        }
    }
}

fn param_to_dyn_type(p: &alloy_json_abi::Param) -> Result<DynSolType, String> {
    DynSolType::parse(&p.selector_type()).map_err(|e| format!("unsupported ABI param type: {e}"))
}

fn hash_decl_canonical(v: &DeclVal) -> Result<String, String> {
    let mut s = String::new();
    write_decl_canonical(v, &mut s)?;
    Ok(hex::encode(Sha256::digest(s.as_bytes())))
}

fn push_json_str(out: &mut String, s: &str) {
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

fn write_decl_canonical(v: &DeclVal, out: &mut String) -> Result<(), String> {
    match v {
        DeclVal::Null => out.push_str("[\"null\"]"),
        DeclVal::Bool(true) => out.push_str("[\"boolean\",true]"),
        DeclVal::Bool(false) => out.push_str("[\"boolean\",false]"),
        DeclVal::String(s) => {
            out.push_str("[\"string\",");
            push_json_str(out, s);
            out.push(']');
        }
        DeclVal::BigInt(n) => {
            out.push_str("[\"bigint\",");
            push_json_str(out, &n.to_string());
            out.push(']');
        }
        DeclVal::Number(n) => {
            if !n.is_finite() {
                return Err("canonical value numbers must be finite".to_string());
            }
            let txt = if *n == 0.0 && n.is_sign_negative() {
                "-0".to_string()
            } else {
                format_js_f64(*n)
            };
            out.push_str("[\"number\",");
            push_json_str(out, &txt);
            out.push(']');
        }
        DeclVal::Array(items) => {
            out.push_str("[\"array\",[");
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_decl_canonical(item, out)?;
            }
            out.push_str("]]");
        }
        DeclVal::Object(map) => {
            let mut keys: Vec<&str> = map.keys().map(String::as_str).collect();
            keys.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
            out.push_str("[\"object\",[");
            for (i, k) in keys.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                out.push('[');
                push_json_str(out, k);
                out.push(',');
                if let Some(val) = map.get(*k) {
                    write_decl_canonical(val, out)?;
                }
                out.push(']');
            }
            out.push_str("]]");
        }
        DeclVal::Undefined => return Err("unsupported canonical value type: undefined".to_string()),
    }
    Ok(())
}

/// Exact port of `encodePackedByteSlices` (`declarative-byte-layout.ts`).
pub fn encode_packed_byte_slices(
    prefix_bits: i64,
    offset_bits: i64,
    prefix: &BigInt,
    slices: &[String],
) -> Result<String, String> {
    if !(8..=64).contains(&prefix_bits)
        || prefix_bits % 8 != 0
        || !matches!(offset_bits, 8 | 16 | 32)
        || slices.is_empty()
        || slices.len() > 32
        || prefix_bits + offset_bits * (slices.len() as i64) > 256
    {
        return Err("packed byte layout width/count bounds".to_string());
    }
    let zero = BigInt::from(0u8);
    if prefix < &zero || prefix >= &(BigInt::from(1u8) << (prefix_bits as usize)) {
        return Err("byte prefix width overflow".to_string());
    }
    let mut header = prefix.clone();
    let mut end: usize = 0;
    let mut decoded_slices = Vec::with_capacity(slices.len());
    for (idx, slice) in slices.iter().enumerate() {
        if slice.len() > 2 + MAX_PACKED_BYTES * 2 {
            return Err("packed byte slice must be bounded complete hex bytes".to_string());
        }
        let bytes = decode_hex_bytes(slice)
            .map_err(|_| "packed byte slice must be bounded complete hex bytes".to_string())?;
        if bytes.len() > MAX_PACKED_BYTES {
            return Err("declared byte payload bounds".to_string());
        }
        end += bytes.len();
        if end > MAX_PACKED_BYTES
            || BigInt::from(end) >= (BigInt::from(1u8) << (offset_bits as usize))
        {
            return Err("packed slice offset overflow".to_string());
        }
        let shift = (prefix_bits + offset_bits * (idx as i64)) as usize;
        header |= BigInt::from(end) << shift;
        decoded_slices.push(bytes);
    }
    let width = ((prefix_bits + offset_bits * (slices.len() as i64)) / 8) as usize;
    if end + width > MAX_PACKED_BYTES {
        return Err("declared byte payload bounds".to_string());
    }
    let (_, hdr_bytes) = header.to_bytes_be();
    let mut out = vec![0u8; width];
    let pad = width.saturating_sub(hdr_bytes.len());
    let src_start = hdr_bytes.len().saturating_sub(width);
    out[pad..].copy_from_slice(&hdr_bytes[src_start..]);
    for s in decoded_slices {
        out.extend_from_slice(&s);
    }
    Ok(format!("0x{}", hex::encode(out)))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BytecodeGetterDef {
    pub version: i64,
    pub compiler_profile: String,
    pub storage_slot: String,
    pub selector: Option<String>,
    pub signature: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BytecodeGetterResult {
    pub kind: &'static str,
    pub code_hash: String,
}

#[derive(Debug, Clone)]
struct EvmInstr {
    pc: usize,
    next: usize,
    op: u8,
    data: String,
}

/// Exact port of `classifyDeclarativeBytecodeGetter` (`declarative-bytecode.ts`).
pub fn classify_declarative_bytecode_getter(
    code: &str,
    def: &BytecodeGetterDef,
) -> Result<BytecodeGetterResult, String> {
    if def.version != 1
        || def.compiler_profile != "solidity-0.7-address-bool-mapping"
        || def.storage_slot.len() > 78
        || !(def.storage_slot == "0"
            || (!def.storage_slot.is_empty()
                && def.storage_slot.as_bytes()[0] != b'0'
                && def.storage_slot.bytes().all(|b| b.is_ascii_digit())))
    {
        return Err("unsupported bytecode getter profile or slot".to_string());
    }
    let storage_slot = def
        .storage_slot
        .parse::<BigInt>()
        .map_err(|_| "unsupported bytecode getter profile or slot".to_string())?;
    if storage_slot > max_uint256() {
        return Err("bytecode getter slot exceeds uint256".to_string());
    }
    if def.selector.is_some() == def.signature.is_some() {
        return Err("bytecode getter requires exactly one selector or signature".to_string());
    }
    let selector_u32: u32 = if let Some(ref sig) = def.signature {
        let func = AbiFunction::parse(sig.trim())
            .map_err(|e| format!("invalid bytecode getter signature: {e}"))?;
        if func.inputs.len() != 1
            || func.inputs[0].ty != "address"
            || func.outputs.len() != 1
            || func.outputs[0].ty != "bool"
            || func.state_mutability != alloy_json_abi::StateMutability::View
        {
            return Err("bytecode getter signature must be an address to bool view".to_string());
        }
        u32::from_be_bytes(*func.selector())
    } else {
        let sel = def
            .selector
            .as_deref()
            .ok_or_else(|| "invalid bytecode getter selector".to_string())?;
        if sel.len() != 10
            || !sel.starts_with("0x")
            || !sel.as_bytes()[2..].iter().all(|b| b.is_ascii_hexdigit())
        {
            return Err("invalid bytecode getter selector".to_string());
        }
        u32::from_str_radix(&sel[2..], 16)
            .map_err(|_| "invalid bytecode getter selector".to_string())?
    };

    let bytes = decode_hex_bytes(code).map_err(|_| "invalid runtime bytecode".to_string())?;
    let code_hash = format!("0x{}", hex::encode(keccak256(&bytes)));
    let make = |kind: &'static str| BytecodeGetterResult {
        kind,
        code_hash: code_hash.clone(),
    };
    if bytes.is_empty() || bytes.len() > 24_576 {
        return Ok(make("unsupported"));
    }
    let mut instructions: IndexMap<usize, EvmInstr> = IndexMap::new();
    let mut pc = 0usize;
    while pc < bytes.len() {
        let op = bytes[pc];
        let push_len = if (0x60..=0x7f).contains(&op) {
            (op - 0x5f) as usize
        } else {
            0
        };
        let next = pc + 1 + push_len;
        if next > bytes.len() {
            break;
        }
        if op == 0xf4 || op == 0xf2 {
            return Ok(make("unsupported"));
        }
        instructions.insert(
            pc,
            EvmInstr {
                pc,
                next,
                op,
                data: hex::encode(&bytes[pc + 1..next]),
            },
        );
        pc = next;
    }

    let match_seq = |start_pc: usize, shape: &str| -> Option<Vec<EvmInstr>> {
        let mut cur = start_pc;
        let mut out = Vec::new();
        for tok in shape.split(' ') {
            let (op_hex, data_opt) = match tok.split_once(':') {
                Some((a, b)) => (a, Some(b)),
                None => (tok, None),
            };
            let expected_op = u8::from_str_radix(op_hex, 16).ok()?;
            let instr = instructions.get(&cur)?;
            if instr.op != expected_op {
                return None;
            }
            if let Some(d) = data_opt
                && instr.data != d
            {
                return None;
            }
            out.push(instr.clone());
            cur = instr.next;
        }
        Some(out)
    };
    let dest = |i: &EvmInstr| -> Option<usize> { usize::from_str_radix(&i.data, 16).ok() };

    let Some(prologue) = match_seq(
        0,
        "60:80 60:40 52 34 80 15 61 57 60:00 80 fd 5b 50 60:04 36 10 61 57 60:00 35 60:e0 1c",
    ) else {
        return Ok(make("unsupported"));
    };
    if dest(&prologue[6]) != Some(prologue[11].pc) {
        return Ok(make("unsupported"));
    }
    let Some(fallback) = dest(&prologue[16]) else {
        return Ok(make("unsupported"));
    };
    let Some(fallback_code) = match_seq(fallback, "5b 60:00 80 fd") else {
        return Ok(make("unsupported"));
    };
    let start = prologue[prologue.len() - 1].next;
    if fallback <= start {
        return Ok(make("unsupported"));
    }
    let first_function = fallback_code[fallback_code.len() - 1].next;
    let mut selectors: IndexMap<u32, usize> = IndexMap::new();
    let mut visited: IndexSet<usize> = IndexSet::new();

    #[allow(clippy::too_many_arguments)]
    fn walk_disp(
        instructions: &IndexMap<usize, EvmInstr>,
        match_seq: &dyn Fn(usize, &str) -> Option<Vec<EvmInstr>>,
        start: usize,
        fallback: usize,
        first_function: usize,
        selectors: &mut IndexMap<u32, usize>,
        visited: &mut IndexSet<usize>,
        entry: usize,
        mut low: u64,
        high: u64,
        depth: usize,
    ) -> Result<(), ()> {
        if depth > 32 || low > high {
            return Err(());
        }
        let mut pc = entry;
        while pc != fallback {
            if pc < start || pc >= fallback || visited.len() > 2048 {
                return Err(());
            }
            if let Some(instr) = instructions.get(&pc)
                && instr.op == 0x5b
            {
                if !visited.insert(instr.pc) {
                    return Err(());
                }
                pc = instr.next;
                continue;
            }
            if let Some(def_jump) = match_seq(pc, "61 56") {
                let d = usize::from_str_radix(&def_jump[0].data, 16).map_err(|_| ())?;
                if d != fallback {
                    return Err(());
                }
                for instr in &def_jump {
                    if !visited.insert(instr.pc) {
                        return Err(());
                    }
                }
                return Ok(());
            }
            let comp = match_seq(pc, "80 63 14 61 57")
                .or_else(|| match_seq(pc, "80 63 11 61 57"))
                .ok_or(())?;
            for instr in &comp {
                if !visited.insert(instr.pc) {
                    return Err(());
                }
            }
            let pivot = u64::from_str_radix(&comp[1].data, 16).map_err(|_| ())?;
            let target = usize::from_str_radix(&comp[3].data, 16).map_err(|_| ())?;
            if instructions.get(&target).map(|i| i.op) != Some(0x5b) || pivot < low || pivot > high
            {
                return Err(());
            }
            if comp[2].op == 0x14 {
                if target < first_function || selectors.contains_key(&(pivot as u32)) {
                    return Err(());
                }
                selectors.insert(pivot as u32, target);
            } else {
                if pivot == 0 {
                    return Err(());
                }
                walk_disp(
                    instructions,
                    match_seq,
                    start,
                    fallback,
                    first_function,
                    selectors,
                    visited,
                    target,
                    low,
                    pivot - 1,
                    depth + 1,
                )?;
                low = pivot;
            }
            pc = comp[comp.len() - 1].next;
        }
        Ok(())
    }

    if walk_disp(
        &instructions,
        &match_seq,
        start,
        fallback,
        first_function,
        &mut selectors,
        &mut visited,
        start,
        0,
        0xffff_ffff,
        0,
    )
    .is_err()
        || selectors.is_empty()
        || instructions
            .values()
            .any(|i| i.pc >= start && i.pc < fallback && !visited.contains(&i.pc))
    {
        return Ok(make("unsupported"));
    }

    let Some(&getter) = selectors.get(&selector_u32) else {
        return Ok(make("absent"));
    };
    let Some(wrapper) = match_seq(
        getter,
        "5b 61 60:04 80 36 03 60:20 81 10 15 61 57 60:00 80 fd",
    ) else {
        return Ok(make("unsupported"));
    };
    let Some(argument_pc) = dest(&wrapper[10]) else {
        return Ok(make("unsupported"));
    };
    let Some(argument) = match_seq(argument_pc, "5b 50 35 60:01 60:01 60:a0 1b 03 16 61 56") else {
        return Ok(make("unsupported"));
    };
    if argument_pc != wrapper[wrapper.len() - 1].next
        || dest(&wrapper[1]) != Some(argument[argument.len() - 1].next)
    {
        return Ok(make("unsupported"));
    }
    let Some(ret_pc) = dest(&wrapper[1]) else {
        return Ok(make("unsupported"));
    };
    let returned = match_seq(
        ret_pc,
        "5b 60:40 80 51 91 15 15 82 52 51 90 81 90 03 60:20 01 90 f3",
    );
    let body_start = dest(&argument[9]).and_then(|p| instructions.get(&p));
    let slot = body_start
        .filter(|i| i.op == 0x5b)
        .and_then(|i| instructions.get(&i.next));
    let slot_matches = slot.is_some_and(|s| {
        (0x60..=0x7f).contains(&s.op)
            && BigInt::parse_bytes(s.data.as_bytes(), 16) == Some(storage_slot.clone())
    });
    let body = if slot_matches {
        slot.and_then(|s| {
            match_seq(
                s.next,
                "60:20 81 90 52 90 81 52 60:40 90 20 54 60:ff 16 81 56",
            )
        })
    } else {
        None
    };
    Ok(make(if returned.is_some() && body.is_some() {
        "getter"
    } else {
        "unsupported"
    }))
}

fn find_result<'a>(env: &'a IndexMap<String, DeclVal>, id: &str) -> Option<&'a DeclVal> {
    let results = env.get("results")?.as_array()?;
    results.iter().find(|r| {
        r.as_object()
            .and_then(|m| m.get("id"))
            .and_then(DeclVal::as_str)
            == Some(id)
    })
}

fn eval_cmp(a: &DeclVal, b: &DeclVal) -> Result<std::cmp::Ordering, String> {
    match (a, b) {
        (DeclVal::BigInt(x), DeclVal::BigInt(y)) => Ok(x.cmp(y)),
        (DeclVal::Number(x), DeclVal::Number(y)) => {
            x.partial_cmp(y).ok_or_else(|| "NaN comparison".to_string())
        }
        (DeclVal::BigInt(x), DeclVal::Number(y)) => {
            if !y.is_finite() {
                return Err("non-finite comparison".to_string());
            }
            let yi = BigInt::from(*y as i128);
            Ok(x.cmp(&yi))
        }
        (DeclVal::Number(x), DeclVal::BigInt(y)) => {
            if !x.is_finite() {
                return Err("non-finite comparison".to_string());
            }
            let xi = BigInt::from(*x as i128);
            Ok(xi.cmp(y))
        }
        (DeclVal::String(x), DeclVal::String(y)) => Ok(x.encode_utf16().cmp(y.encode_utf16())),
        _ => Err("unsupported comparison operand types".to_string()),
    }
}

fn eval_internal(
    compiled: &CompiledDeclarativeValues,
    x: &DeclVal,
    env: &IndexMap<String, DeclVal>,
    budget: &mut usize,
    math: &IndexMap<String, ScalarMathFn>,
    models: &IndexMap<String, ModelMathFn>,
) -> Result<DeclVal, String> {
    *budget += 1;
    if *budget > MAX_BUDGET {
        return Err("declarative expression budget exceeded".to_string());
    }
    match x {
        DeclVal::String(s) => {
            if !s.starts_with('$') {
                return Ok(x.clone());
            }
            let parts: Vec<&str> = s[1..].split('.').collect();
            let root = parts[0];
            if !env.contains_key(root) {
                return Err(format!("unbound declarative reference {s}"));
            }
            let is_const = root == "constants";
            let mut cur_map_val: Option<&DeclVal> = None;
            for (i, part) in parts.iter().enumerate() {
                if FORBIDDEN_KEYS.contains(part) {
                    return Err("forbidden reference".to_string());
                }
                if i == 0 {
                    cur_map_val = env.get(*part);
                } else {
                    match cur_map_val {
                        None | Some(DeclVal::Null) | Some(DeclVal::Undefined) => {
                            if is_const {
                                return Err(format!("unknown declarative constant {s}"));
                            }
                            return Ok(DeclVal::Undefined);
                        }
                        Some(DeclVal::Object(m)) => {
                            if is_const && !m.contains_key(*part) {
                                return Err(format!("unknown declarative constant {s}"));
                            }
                            cur_map_val = m.get(*part);
                        }
                        Some(DeclVal::Array(arr)) => {
                            if let Ok(idx) = part.parse::<usize>() {
                                cur_map_val = arr.get(idx);
                            } else {
                                if is_const {
                                    return Err(format!("unknown declarative constant {s}"));
                                }
                                return Ok(DeclVal::Undefined);
                            }
                        }
                        _ => {
                            if is_const {
                                return Err(format!("unknown declarative constant {s}"));
                            }
                            return Ok(DeclVal::Undefined);
                        }
                    }
                }
            }
            Ok(cur_map_val.cloned().unwrap_or(DeclVal::Undefined))
        }
        DeclVal::Undefined
        | DeclVal::Null
        | DeclVal::Bool(_)
        | DeclVal::Number(_)
        | DeclVal::BigInt(_) => Ok(x.clone()),
        DeclVal::Array(items) => {
            let mut out = Vec::with_capacity(items.len());
            for item in items {
                out.push(eval_internal(compiled, item, env, budget, math, models)?);
            }
            Ok(DeclVal::Array(out))
        }
        DeclVal::Object(map) => {
            let Some(op_val) = map.get("op") else {
                let mut out = IndexMap::new();
                for (k, v) in map {
                    let ev = eval_internal(compiled, v, env, budget, math, models)?;
                    if !matches!(ev, DeclVal::Undefined) {
                        out.insert(k.clone(), ev);
                    }
                }
                return Ok(DeclVal::Object(out));
            };
            let op = op_val
                .as_str()
                .ok_or_else(|| "unknown operation".to_string())?;
            let args = map
                .get("args")
                .and_then(DeclVal::as_array)
                .ok_or_else(|| "invalid operation arity".to_string())?;
            eval_op(compiled, op, args, env, budget, math, models)
        }
    }
}

fn eval_op(
    compiled: &CompiledDeclarativeValues,
    op: &str,
    args: &[DeclVal],
    env: &IndexMap<String, DeclVal>,
    budget: &mut usize,
    math: &IndexMap<String, ScalarMathFn>,
    models: &IndexMap<String, ModelMathFn>,
) -> Result<DeclVal, String> {
    macro_rules! e {
        ($i:expr) => {
            eval_internal(
                compiled,
                args.get($i)
                    .ok_or_else(|| "invalid operation arity".to_string())?,
                env,
                budget,
                math,
                models,
            )?
        };
    }

    match op {
        "uint" => Ok(DeclVal::BigInt(to_bigint(&e!(0))?)),
        "number" => {
            let v = to_number_f64(&e!(0))?;
            if !v.is_finite() || v.fract() != 0.0 || v.abs() > SAFE_INT_MAX as f64 {
                return Err("unsafe declaration number".to_string());
            }
            Ok(DeclVal::Number(v))
        }
        "lower" => Ok(DeclVal::String(e!(0).js_to_string().to_lowercase())),
        "string" => Ok(DeclVal::String(e!(0).js_to_string())),
        "unique" => {
            let arr = e!(0);
            let items = arr
                .as_array()
                .ok_or_else(|| "TypeError: unique requires iterable".to_string())?;
            let mut out: Vec<DeclVal> = Vec::new();
            for item in items {
                if !out.iter().any(|existing| existing.strict_eq(item)) {
                    out.push(item.clone());
                }
            }
            Ok(DeclVal::Array(out))
        }
        "objectEntries" => {
            let v = e!(0);
            let m = v
                .as_object()
                .ok_or_else(|| "TypeError: Cannot convert to object".to_string())?;
            let entries = m
                .iter()
                .map(|(k, val)| DeclVal::Array(vec![DeclVal::String(k.clone()), val.clone()]))
                .collect();
            Ok(DeclVal::Array(entries))
        }
        "objectFromEntries" => {
            let v = e!(0);
            let rows = v
                .as_array()
                .ok_or_else(|| "TypeError: objectFromEntries requires array".to_string())?;
            let mut out = IndexMap::new();
            for row in rows {
                let pair = row
                    .as_array()
                    .ok_or_else(|| "TypeError: entry must be pair".to_string())?;
                let key = pair
                    .first()
                    .map(DeclVal::js_to_string)
                    .unwrap_or_else(|| "undefined".to_string());
                if FORBIDDEN_KEYS.contains(&key.as_str()) {
                    return Err("forbidden declaration key".to_string());
                }
                let val = pair.get(1).cloned().unwrap_or(DeclVal::Undefined);
                out.insert(key, val);
            }
            Ok(DeclVal::Object(out))
        }
        "pow" => {
            let base = to_bigint(&e!(0))?;
            let exp = to_bigint(&e!(1))?;
            if exp < BigInt::from(0u8) || exp > BigInt::from(256u32) {
                return Err("declaration exponent bound".to_string());
            }
            let exp_u32: u32 = exp
                .to_string()
                .parse()
                .map_err(|_| "declaration exponent bound".to_string())?;
            Ok(DeclVal::BigInt(base.pow(exp_u32)))
        }
        "sumUint" => {
            let v = e!(0);
            let items = v
                .as_array()
                .ok_or_else(|| "bounded uint sum requires an array".to_string())?;
            if items.len() > 256 {
                return Err("bounded uint sum requires an array".to_string());
            }
            let limit = uint256_limit();
            let zero = BigInt::from(0u8);
            let mut total = zero.clone();
            for item in items {
                let DeclVal::BigInt(n) = item else {
                    return Err("uint sum input".to_string());
                };
                if n < &zero || n >= &limit {
                    return Err("uint sum input".to_string());
                }
                total += n;
                if total >= limit {
                    return Err("uint sum overflow".to_string());
                }
            }
            Ok(DeclVal::BigInt(total))
        }
        "shrUint" | "andUint" | "signedWord" => {
            let v0 = e!(0);
            let v1 = e!(1);
            let limit = uint256_limit();
            let zero = BigInt::from(0u8);
            let (DeclVal::BigInt(value), DeclVal::BigInt(width)) = (&v0, &v1) else {
                return Err("unsigned bit operation".to_string());
            };
            if value < &zero || value >= &limit || width < &zero || width >= &limit {
                return Err("unsigned bit operation".to_string());
            }
            if op == "andUint" {
                return Ok(DeclVal::BigInt(value & width));
            }
            if op == "shrUint" {
                if width > &BigInt::from(255u32) {
                    return Err("bit shift bound".to_string());
                }
                let shift: usize = width
                    .to_string()
                    .parse()
                    .map_err(|_| "bit shift bound".to_string())?;
                return Ok(DeclVal::BigInt(value >> shift));
            }
            if width < &BigInt::from(1u8) || width > &BigInt::from(256u32) {
                return Err("signed word width".to_string());
            }
            let w: usize = width
                .to_string()
                .parse()
                .map_err(|_| "signed word width".to_string())?;
            let modulus = BigInt::from(1u8) << w;
            if value >= &modulus {
                return Err("signed word width".to_string());
            }
            let half = BigInt::from(1u8) << (w - 1);
            let signed = if value >= &half {
                value - modulus
            } else {
                value.clone()
            };
            Ok(DeclVal::BigInt(signed))
        }
        "packedHash" => {
            let types_v = e!(0);
            let items_v = e!(1);
            let (Some(types), Some(items)) = (types_v.as_array(), items_v.as_array()) else {
                return Err("packed hash ABI shape".to_string());
            };
            if types.len() != items.len() || types.len() > 64 {
                return Err("packed hash ABI shape".to_string());
            }
            let mut packed = Vec::new();
            for (t_val, item) in types.iter().zip(items.iter()) {
                let Some(t_str) = t_val.as_str() else {
                    return Err("packed hash ABI shape".to_string());
                };
                if t_str.len() > 256 {
                    return Err("packed hash ABI shape".to_string());
                }
                let dyn_ty = DynSolType::parse(t_str)
                    .map_err(|e| format!("invalid packed ABI type: {e}"))?;
                let dyn_val = decl_to_dyn_sol(&dyn_ty, item)?;
                packed.extend_from_slice(&dyn_val.abi_encode_packed());
            }
            Ok(DeclVal::String(format!(
                "0x{}",
                hex::encode(keccak256(&packed))
            )))
        }
        "abiEncode" => {
            let types_v = e!(0);
            let vals_v = e!(1);
            let (Some(types), Some(vals)) = (types_v.as_array(), vals_v.as_array()) else {
                return Err("invalid declared ABI types/values".to_string());
            };
            if types.len() != vals.len() || types.len() > 64 {
                return Err("invalid declared ABI types/values".to_string());
            }
            let mut dyn_vals = Vec::with_capacity(types.len());
            for (t_val, item) in types.iter().zip(vals.iter()) {
                let Some(t_str) = t_val.as_str() else {
                    return Err("invalid declared ABI types/values".to_string());
                };
                if t_str.len() > 256 {
                    return Err("invalid declared ABI types/values".to_string());
                }
                let dyn_ty =
                    DynSolType::parse(t_str).map_err(|e| format!("invalid ABI type: {e}"))?;
                dyn_vals.push(decl_to_dyn_sol(&dyn_ty, item)?);
            }
            let encoded = DynSolValue::Tuple(dyn_vals).abi_encode_params();
            Ok(DeclVal::String(format!("0x{}", hex::encode(encoded))))
        }
        "create2Address" => {
            let from_v = e!(0);
            let salt_v = e!(1);
            let init_v = e!(2);
            let from_s = checksum_address(
                from_v
                    .as_str()
                    .ok_or_else(|| "TypeError: invalid create2 address".to_string())?,
            )?;
            let from_addr: Address = from_s
                .parse()
                .map_err(|_| "TypeError: invalid create2 address".to_string())?;
            let salt_bytes = decode_hex_bytes(
                salt_v
                    .as_str()
                    .ok_or_else(|| "TypeError: invalid create2 salt".to_string())?,
            )?;
            if salt_bytes.len() != 32 {
                return Err("TypeError: create2 salt must be 32 bytes".to_string());
            }
            let init_bytes = decode_hex_bytes(
                init_v
                    .as_str()
                    .ok_or_else(|| "TypeError: invalid create2 initCodeHash".to_string())?,
            )?;
            if init_bytes.len() != 32 {
                return Err("TypeError: create2 initCodeHash must be 32 bytes".to_string());
            }
            let derived =
                from_addr.create2(B256::from_slice(&salt_bytes), B256::from_slice(&init_bytes));
            Ok(DeclVal::String(derived.to_checksum(None)))
        }
        "packedSlices" => {
            let pb = to_number_f64(&e!(0))? as i64;
            let ob = to_number_f64(&e!(1))? as i64;
            let pref = to_bigint(&e!(2))?;
            let slices_v = e!(3);
            let slices_arr = slices_v
                .as_array()
                .ok_or_else(|| "packed byte layout width/count bounds".to_string())?;
            let mut slices = Vec::with_capacity(slices_arr.len());
            for item in slices_arr {
                let s = item.as_str().ok_or_else(|| {
                    "packed byte slice must be bounded complete hex bytes".to_string()
                })?;
                slices.push(s.to_string());
            }
            Ok(DeclVal::String(encode_packed_byte_slices(
                pb, ob, &pref, &slices,
            )?))
        }
        "bytecodeGetter" => {
            let code_v = e!(0);
            let def_v = e!(1);
            let code_s = code_v
                .as_str()
                .ok_or_else(|| "invalid runtime bytecode".to_string())?;
            let def_m = def_v
                .as_object()
                .ok_or_else(|| "bytecode getter requires a plain definition".to_string())?;
            let version = def_m
                .get("version")
                .and_then(|v| to_number_f64(v).ok())
                .map(|n| n as i64)
                .unwrap_or(-1);
            let compiler_profile = def_m
                .get("compilerProfile")
                .and_then(DeclVal::as_str)
                .unwrap_or("")
                .to_string();
            let storage_slot = def_m
                .get("storageSlot")
                .and_then(DeclVal::as_str)
                .unwrap_or("")
                .to_string();
            let selector = def_m
                .get("selector")
                .and_then(DeclVal::as_str)
                .map(String::from);
            let signature = def_m
                .get("signature")
                .and_then(DeclVal::as_str)
                .map(String::from);
            let res = classify_declarative_bytecode_getter(
                code_s,
                &BytecodeGetterDef {
                    version,
                    compiler_profile,
                    storage_slot,
                    selector,
                    signature,
                },
            )?;
            let mut out = IndexMap::new();
            out.insert("kind".to_string(), DeclVal::String(res.kind.to_string()));
            out.insert("codeHash".to_string(), DeclVal::String(res.code_hash));
            Ok(DeclVal::Object(out))
        }
        "get" => {
            let obj = e!(0);
            let key = e!(1).js_to_string();
            if FORBIDDEN_KEYS.contains(&key.as_str()) {
                return Err("forbidden lookup".to_string());
            }
            match obj {
                DeclVal::Object(m) => Ok(m.get(&key).cloned().unwrap_or(DeclVal::Undefined)),
                DeclVal::Array(arr) => {
                    if let Ok(idx) = key.parse::<usize>() {
                        Ok(arr.get(idx).cloned().unwrap_or(DeclVal::Undefined))
                    } else {
                        Ok(DeclVal::Undefined)
                    }
                }
                _ => Ok(DeclVal::Undefined),
            }
        }
        "defined" => {
            let v = e!(0);
            Ok(DeclVal::Bool(!matches!(
                v,
                DeclVal::Undefined | DeclVal::Null
            )))
        }
        "not" => Ok(DeclVal::Bool(!e!(0).is_truthy())),
        "and" => {
            for a in args {
                if !eval_internal(compiled, a, env, budget, math, models)?.is_truthy() {
                    return Ok(DeclVal::Bool(false));
                }
            }
            Ok(DeclVal::Bool(true))
        }
        "or" => {
            for a in args {
                if eval_internal(compiled, a, env, budget, math, models)?.is_truthy() {
                    return Ok(DeclVal::Bool(true));
                }
            }
            Ok(DeclVal::Bool(false))
        }
        "if" => {
            if e!(0).is_truthy() {
                Ok(e!(1))
            } else {
                Ok(e!(2))
            }
        }
        "coalesce" => {
            let a = e!(0);
            if matches!(a, DeclVal::Undefined | DeclVal::Null) {
                Ok(e!(1))
            } else {
                Ok(a)
            }
        }
        "eq" => Ok(DeclVal::Bool(e!(0).strict_eq(&e!(1)))),
        "ne" => Ok(DeclVal::Bool(!e!(0).strict_eq(&e!(1)))),
        "gt" => Ok(DeclVal::Bool(eval_cmp(&e!(0), &e!(1))?.is_gt())),
        "gte" => Ok(DeclVal::Bool(eval_cmp(&e!(0), &e!(1))?.is_ge())),
        "lt" => Ok(DeclVal::Bool(eval_cmp(&e!(0), &e!(1))?.is_lt())),
        "lte" => Ok(DeclVal::Bool(eval_cmp(&e!(0), &e!(1))?.is_le())),
        "add" => {
            let a = e!(0);
            let b = e!(1);
            match (&a, &b) {
                (DeclVal::BigInt(x), DeclVal::BigInt(y)) => Ok(DeclVal::BigInt(x + y)),
                (DeclVal::Number(x), DeclVal::Number(y)) => Ok(DeclVal::Number(x + y)),
                (DeclVal::String(_), _) | (_, DeclVal::String(_)) => Ok(DeclVal::String(format!(
                    "{}{}",
                    a.js_to_string(),
                    b.js_to_string()
                ))),
                _ => Err("TypeError: Cannot mix BigInt and other types".to_string()),
            }
        }
        "sub" => {
            let a = e!(0);
            let b = e!(1);
            match (&a, &b) {
                (DeclVal::BigInt(x), DeclVal::BigInt(y)) => Ok(DeclVal::BigInt(x - y)),
                (DeclVal::Number(x), DeclVal::Number(y)) => Ok(DeclVal::Number(x - y)),
                _ => Err("TypeError: Cannot mix BigInt and other types".to_string()),
            }
        }
        "mul" => {
            let a = e!(0);
            let b = e!(1);
            match (&a, &b) {
                (DeclVal::BigInt(x), DeclVal::BigInt(y)) => Ok(DeclVal::BigInt(x * y)),
                (DeclVal::Number(x), DeclVal::Number(y)) => Ok(DeclVal::Number(x * y)),
                _ => Err("TypeError: Cannot mix BigInt and other types".to_string()),
            }
        }
        "div" => {
            let a = e!(0);
            let b = e!(1);
            match (&a, &b) {
                (DeclVal::BigInt(x), DeclVal::BigInt(y)) => {
                    if y == &BigInt::from(0u8) {
                        return Err("RangeError: Division by zero".to_string());
                    }
                    Ok(DeclVal::BigInt(x / y))
                }
                (DeclVal::Number(x), DeclVal::Number(y)) => Ok(DeclVal::Number(x / y)),
                _ => Err("TypeError: Cannot mix BigInt and other types".to_string()),
            }
        }
        "min" => {
            let a = e!(0);
            let b = e!(1);
            Ok(if eval_cmp(&a, &b)?.is_lt() { a } else { b })
        }
        "max" => {
            let a = e!(0);
            let b = e!(1);
            Ok(if eval_cmp(&a, &b)?.is_gt() { a } else { b })
        }
        "address" => {
            let v = e!(0);
            let s = v
                .as_str()
                .ok_or_else(|| "TypeError: invalid address".to_string())?;
            Ok(DeclVal::String(checksum_address(s)?))
        }
        "sameAddress" => {
            let a = e!(0);
            let b = e!(1);
            let (Some(sa), Some(sb)) = (a.as_str(), b.as_str()) else {
                return Err("TypeError: invalid address".to_string());
            };
            Ok(DeclVal::Bool(same_address(sa, sb)?))
        }
        "hash" => Ok(DeclVal::String(hash_decl_canonical(&e!(0))?)),
        "codeHash" => {
            let v = e!(0);
            let s = v
                .as_str()
                .ok_or_else(|| "TypeError: invalid hex bytes".to_string())?;
            let bytes = decode_hex_bytes(s)?;
            Ok(DeclVal::String(format!(
                "0x{}",
                hex::encode(keccak256(&bytes))
            )))
        }
        "word" => {
            let v = e!(0);
            let Some(s) = v.as_str() else {
                return Err("malformed declaration word".to_string());
            };
            if s.len() != 66
                || !s.starts_with("0x")
                || !s.as_bytes()[2..].iter().all(|b| b.is_ascii_hexdigit())
            {
                return Err("malformed declaration word".to_string());
            }
            let n = BigInt::parse_bytes(&s.as_bytes()[2..], 16)
                .ok_or_else(|| "malformed declaration word".to_string())?;
            Ok(DeclVal::BigInt(n))
        }
        "bool" => {
            let v = e!(0);
            let Some(s) = v.as_str() else {
                return Err("malformed declaration bool".to_string());
            };
            if s.len() != 66
                || !s.starts_with("0x")
                || !s.as_bytes()[2..].iter().all(|b| b.is_ascii_hexdigit())
            {
                return Err("malformed declaration bool".to_string());
            }
            let n = BigInt::parse_bytes(&s.as_bytes()[2..], 16)
                .ok_or_else(|| "malformed declaration bool".to_string())?;
            if n > BigInt::from(1u8) {
                return Err("malformed declaration bool".to_string());
            }
            Ok(DeclVal::Bool(n == BigInt::from(1u8)))
        }
        "addressWord" => {
            let v = e!(0);
            let msgs = if args.len() == 2 { Some(e!(1)) } else { None };
            let malformed_msg = msgs
                .as_ref()
                .and_then(DeclVal::as_object)
                .and_then(|m| m.get("malformed"))
                .and_then(DeclVal::as_str)
                .unwrap_or("malformed address word");
            let zero_msg = msgs
                .as_ref()
                .and_then(DeclVal::as_object)
                .and_then(|m| m.get("zero"))
                .and_then(DeclVal::as_str)
                .unwrap_or("zero address word");
            let Some(s) = v.as_str() else {
                return Err(malformed_msg.to_string());
            };
            if s.len() != 66
                || !s.starts_with("0x")
                || !s[2..26].bytes().all(|b| b == b'0')
                || !s[26..].bytes().all(|b| b.is_ascii_hexdigit())
            {
                return Err(malformed_msg.to_string());
            }
            let addr = checksum_address(&format!("0x{}", &s[26..]))?;
            if addr == "0x0000000000000000000000000000000000000000" {
                return Err(zero_msg.to_string());
            }
            Ok(DeclVal::String(addr))
        }
        "bytes" => {
            let s_v = e!(0);
            let start = to_number_f64(&e!(1))? as usize;
            let len = to_number_f64(&e!(2))? as usize;
            let s = s_v
                .as_str()
                .ok_or_else(|| "TypeError: bytes expects hex string".to_string())?;
            let lo = (2 + start * 2).min(s.len());
            let hi = (2 + (start + len) * 2).min(s.len());
            Ok(DeclVal::String(format!("0x{}", &s[lo..hi])))
        }
        "maskHash" => {
            let code_v = e!(0);
            let ranges_v = e!(1);
            let mut code = code_v
                .as_str()
                .ok_or_else(|| "TypeError: maskHash expects hex string".to_string())?
                .to_string();
            let ranges = ranges_v
                .as_array()
                .ok_or_else(|| "TypeError: maskHash expects ranges array".to_string())?;
            for r in ranges {
                let pair = r
                    .as_array()
                    .ok_or_else(|| "TypeError: maskHash range must be pair".to_string())?;
                let offset = to_number_f64(
                    pair.first()
                        .ok_or_else(|| "TypeError: maskHash offset missing".to_string())?,
                )? as usize;
                let size = to_number_f64(
                    pair.get(1)
                        .ok_or_else(|| "TypeError: maskHash size missing".to_string())?,
                )? as usize;
                let lo = (2 + offset * 2).min(code.len());
                let hi = (2 + (offset + size) * 2).min(code.len());
                let mut next = String::with_capacity(code.len() + size * 2);
                next.push_str(&code[..lo]);
                for _ in 0..(size * 2) {
                    next.push('0');
                }
                next.push_str(&code[hi..]);
                code = next;
            }
            let bytes = decode_hex_bytes(&code)?;
            Ok(DeclVal::String(format!(
                "0x{}",
                hex::encode(keccak256(&bytes))
            )))
        }
        "matches" => {
            let text = e!(0).js_to_string();
            let pat = e!(1).js_to_string();
            let re = Regex::new(&pat).map_err(|e| format!("SyntaxError: invalid regex: {e}"))?;
            Ok(DeclVal::Bool(re.is_match(&text)))
        }
        "merge" => {
            let mut out = IndexMap::new();
            for a in args {
                let v = eval_internal(compiled, a, env, budget, math, models)?;
                if let DeclVal::Object(m) = v {
                    for (k, val) in m {
                        out.insert(k, val);
                    }
                }
            }
            Ok(DeclVal::Object(out))
        }
        "omit" => {
            let obj_v = e!(0);
            let keys_v = e!(1);
            let mut out = obj_v.as_object().cloned().unwrap_or_default();
            if let Some(ks) = keys_v.as_array() {
                for k in ks {
                    out.shift_remove(&k.js_to_string());
                }
            }
            Ok(DeclVal::Object(out))
        }
        "concat" => {
            let mut out = Vec::new();
            for a in args {
                let v = eval_internal(compiled, a, env, budget, math, models)?;
                if let DeclVal::Array(items) = v {
                    out.extend(items);
                } else {
                    out.push(v);
                }
            }
            Ok(DeclVal::Array(out))
        }
        "chunks" => {
            let rows_v = e!(0);
            let size_f = to_number_f64(&e!(1))?;
            let Some(rows) = rows_v.as_array() else {
                return Err("bounded collection chunk shape".to_string());
            };
            if rows.len() > 256
                || !size_f.is_finite()
                || size_f.fract() != 0.0
                || !(1.0..=8.0).contains(&size_f)
            {
                return Err("bounded collection chunk shape".to_string());
            }
            let size = size_f as usize;
            let out = rows
                .chunks(size)
                .map(|c| DeclVal::Array(c.to_vec()))
                .collect();
            Ok(DeclVal::Array(out))
        }
        "map" | "flatMap" | "filter" | "some" | "every" => {
            let rows_v = e!(0);
            let Some(rows) = rows_v.as_array() else {
                return Err("collection expression requires array".to_string());
            };
            if rows.len() > 10_000 {
                return Err("collection budget exceeded".to_string());
            }
            let bind_name = args
                .get(1)
                .and_then(DeclVal::as_str)
                .ok_or_else(|| "invalid declarative binding".to_string())?;
            let body = args
                .get(2)
                .ok_or_else(|| "invalid operation arity".to_string())?;
            let mut sub_env = env.clone();
            match op {
                "map" => {
                    let mut out = Vec::with_capacity(rows.len());
                    for (idx, item) in rows.iter().enumerate() {
                        sub_env.insert(bind_name.to_string(), item.clone());
                        sub_env.insert("index".to_string(), DeclVal::Number(idx as f64));
                        out.push(eval_internal(
                            compiled, body, &sub_env, budget, math, models,
                        )?);
                    }
                    Ok(DeclVal::Array(out))
                }
                "flatMap" => {
                    let mut out = Vec::new();
                    for (idx, item) in rows.iter().enumerate() {
                        sub_env.insert(bind_name.to_string(), item.clone());
                        sub_env.insert("index".to_string(), DeclVal::Number(idx as f64));
                        let v = eval_internal(compiled, body, &sub_env, budget, math, models)?;
                        if let DeclVal::Array(inner) = v {
                            out.extend(inner);
                        } else {
                            out.push(v);
                        }
                    }
                    Ok(DeclVal::Array(out))
                }
                "filter" => {
                    let mut out = Vec::new();
                    for (idx, item) in rows.iter().enumerate() {
                        sub_env.insert(bind_name.to_string(), item.clone());
                        sub_env.insert("index".to_string(), DeclVal::Number(idx as f64));
                        if eval_internal(compiled, body, &sub_env, budget, math, models)?
                            .is_truthy()
                        {
                            out.push(item.clone());
                        }
                    }
                    Ok(DeclVal::Array(out))
                }
                "some" => {
                    for (idx, item) in rows.iter().enumerate() {
                        sub_env.insert(bind_name.to_string(), item.clone());
                        sub_env.insert("index".to_string(), DeclVal::Number(idx as f64));
                        if eval_internal(compiled, body, &sub_env, budget, math, models)?
                            .is_truthy()
                        {
                            return Ok(DeclVal::Bool(true));
                        }
                    }
                    Ok(DeclVal::Bool(false))
                }
                _ => {
                    for (idx, item) in rows.iter().enumerate() {
                        sub_env.insert(bind_name.to_string(), item.clone());
                        sub_env.insert("index".to_string(), DeclVal::Number(idx as f64));
                        if !eval_internal(compiled, body, &sub_env, budget, math, models)?
                            .is_truthy()
                        {
                            return Ok(DeclVal::Bool(false));
                        }
                    }
                    Ok(DeclVal::Bool(true))
                }
            }
        }
        "at" => {
            let target = e!(0);
            let idx_v = e!(1);
            match target {
                DeclVal::Array(arr) => {
                    let i = to_number_f64(&idx_v)? as usize;
                    Ok(arr.get(i).cloned().unwrap_or(DeclVal::Undefined))
                }
                DeclVal::Object(m) => Ok(m
                    .get(&idx_v.js_to_string())
                    .cloned()
                    .unwrap_or(DeclVal::Undefined)),
                _ => Ok(DeclVal::Undefined),
            }
        }
        "length" => match e!(0) {
            DeclVal::Array(arr) => Ok(DeclVal::Number(arr.len() as f64)),
            DeclVal::String(s) => Ok(DeclVal::Number(s.encode_utf16().count() as f64)),
            _ => Err("TypeError: length requires array or string".to_string()),
        },
        "join" => {
            let arr_v = e!(0);
            let sep = e!(1).js_to_string();
            let arr = arr_v
                .as_array()
                .ok_or_else(|| "TypeError: join requires array".to_string())?;
            let joined = arr
                .iter()
                .map(|x| match x {
                    DeclVal::Null | DeclVal::Undefined => String::new(),
                    other => other.js_to_string(),
                })
                .collect::<Vec<_>>()
                .join(&sep);
            Ok(DeclVal::String(joined))
        }
        "sortId" => {
            let arr_v = e!(0);
            let mut items = arr_v
                .as_array()
                .ok_or_else(|| "TypeError: sortId requires array".to_string())?
                .to_vec();
            items.sort_by(|a, b| {
                let aid = a
                    .as_object()
                    .and_then(|m| m.get("id"))
                    .and_then(DeclVal::as_str)
                    .unwrap_or("");
                let bid = b
                    .as_object()
                    .and_then(|m| m.get("id"))
                    .and_then(DeclVal::as_str)
                    .unwrap_or("");
                aid.cmp(bid)
            });
            Ok(DeclVal::Array(items))
        }
        "encode" => {
            let abi_name = e!(0);
            let fn_name = e!(1);
            let fn_args = e!(2);
            let bundle = compiled
                .abis
                .get(abi_name.as_str().unwrap_or(""))
                .ok_or_else(|| "unknown ABI bundle".to_string())?;
            let func = bundle.get_function(fn_name.as_str().unwrap_or(""))?;
            let raw_args = fn_args.as_array().unwrap_or(&[]);
            if raw_args.len() != func.inputs.len() {
                return Err("ABI argument count mismatch".to_string());
            }
            let mut dyn_args = Vec::with_capacity(func.inputs.len());
            for (param, val) in func.inputs.iter().zip(raw_args.iter()) {
                let dt = param_to_dyn_type(param)?;
                dyn_args.push(decl_to_dyn_sol(&dt, val)?);
            }
            let bytes = func
                .abi_encode_input(&dyn_args)
                .map_err(|e| format!("ABI encode failed: {e}"))?;
            Ok(DeclVal::String(format!("0x{}", hex::encode(bytes))))
        }
        "decode" | "decodeAll" | "decodeCanonical" => {
            let abi_name = e!(0);
            let fn_name = e!(1);
            let data_v = e!(2);
            let bundle = compiled
                .abis
                .get(abi_name.as_str().unwrap_or(""))
                .ok_or_else(|| "unknown ABI bundle".to_string())?;
            let func = bundle.get_function(fn_name.as_str().unwrap_or(""))?;
            let raw_hex = data_v
                .as_str()
                .ok_or_else(|| "invalid ABI return data".to_string())?;
            let raw_bytes = decode_hex_bytes(raw_hex)?;
            let decoded = func
                .abi_decode_output(&raw_bytes)
                .map_err(|e| format!("ABI decode failed: {e}"))?;
            if op == "decodeCanonical" {
                let re_encoded = func
                    .abi_encode_output(&decoded)
                    .map_err(|e| format!("ABI re-encode failed: {e}"))?;
                if re_encoded != raw_bytes {
                    return Err("noncanonical ABI return data".to_string());
                }
            }
            let decls: Vec<DeclVal> = decoded.iter().map(dyn_sol_to_decl).collect();
            if op == "decodeAll" || (op == "decodeCanonical" && args.len() == 3) {
                Ok(DeclVal::Array(decls))
            } else {
                let idx = if args.len() == 4 {
                    to_number_f64(&e!(3))? as usize
                } else {
                    0
                };
                Ok(decls.get(idx).cloned().unwrap_or(DeclVal::Undefined))
            }
        }
        "decodeErrorCanonical" => {
            let abi_name = e!(0);
            let err_name = e!(1);
            let data_v = e!(2);
            let bundle = compiled
                .abis
                .get(abi_name.as_str().unwrap_or(""))
                .ok_or_else(|| "unknown ABI bundle".to_string())?;
            let err_def = bundle.get_error(err_name.as_str().unwrap_or(""))?;
            let raw_hex = data_v
                .as_str()
                .ok_or_else(|| "invalid ABI error data".to_string())?;
            let raw_bytes = decode_hex_bytes(raw_hex)?;
            if raw_bytes.len() < 4 || &raw_bytes[..4] != err_def.selector().as_slice() {
                return Err("TypeError: ABI error selector mismatch".to_string());
            }
            let types: Vec<DynSolType> = err_def
                .inputs
                .iter()
                .map(param_to_dyn_type)
                .collect::<Result<_, _>>()?;
            let tuple_ty = DynSolType::Tuple(types);
            let decoded_tuple = tuple_ty
                .abi_decode_params(&raw_bytes[4..])
                .map_err(|e| format!("ABI error decode failed: {e}"))?;
            let re_body = decoded_tuple.abi_encode_params();
            if re_body != raw_bytes[4..] {
                return Err("noncanonical ABI error data".to_string());
            }
            let DynSolValue::Tuple(vals) = decoded_tuple else {
                return Err("ABI error decode failed".to_string());
            };
            Ok(DeclVal::Array(vals.iter().map(dyn_sol_to_decl).collect()))
        }
        "decodeEventCanonical" => {
            let abi_name = e!(0);
            let ev_name = e!(1);
            let log_v = e!(2);
            let bundle = compiled
                .abis
                .get(abi_name.as_str().unwrap_or(""))
                .ok_or_else(|| "unknown ABI bundle".to_string())?;
            let ev = bundle.get_event(ev_name.as_str().unwrap_or(""))?;
            let Some(log_m) = log_v.as_object() else {
                return Err("invalid event declaration input".to_string());
            };
            let Some(topics_arr) = log_m.get("topics").and_then(DeclVal::as_array) else {
                return Err("invalid event declaration input".to_string());
            };
            let Some(data_hex) = log_m.get("data").and_then(DeclVal::as_str) else {
                return Err("invalid event declaration input".to_string());
            };
            let mut topic_bytes = Vec::with_capacity(topics_arr.len());
            for t in topics_arr {
                let b = decode_hex_bytes(
                    t.as_str()
                        .ok_or_else(|| "invalid event declaration input".to_string())?,
                )?;
                if b.len() != 32 {
                    return Err("invalid event declaration input".to_string());
                }
                topic_bytes.push(B256::from_slice(&b));
            }
            let data_bytes = decode_hex_bytes(data_hex)?;
            if !ev.anonymous && topic_bytes.first() != Some(&ev.selector()) {
                return Err("noncanonical ABI event data".to_string());
            }
            let mut topic_cursor = usize::from(!ev.anonymous);
            let mut data_types = Vec::new();
            for p in &ev.inputs {
                if !p.indexed {
                    data_types
                        .push(DynSolType::parse(&p.selector_type()).map_err(|e| e.to_string())?);
                }
            }
            let body_tuple = DynSolType::Tuple(data_types);
            let decoded_body = body_tuple
                .abi_decode_params(&data_bytes)
                .map_err(|e| format!("ABI event decode failed: {e}"))?;
            if decoded_body.abi_encode_params() != data_bytes {
                return Err("noncanonical ABI event data".to_string());
            }
            let DynSolValue::Tuple(body_vals) = decoded_body else {
                return Err("noncanonical ABI event data".to_string());
            };
            let mut body_cursor = 0usize;
            let mut out = IndexMap::new();
            for (idx, p) in ev.inputs.iter().enumerate() {
                let decl_val = if p.indexed {
                    let t = topic_bytes
                        .get(topic_cursor)
                        .ok_or_else(|| "noncanonical ABI event data".to_string())?;
                    topic_cursor += 1;
                    let dt = DynSolType::parse(&p.selector_type()).map_err(|e| e.to_string())?;
                    let dv = dt
                        .abi_decode_params(t.as_slice())
                        .map_err(|_| "noncanonical ABI event data".to_string())?;
                    if dv.abi_encode_params() != t.as_slice() {
                        return Err("noncanonical ABI event data".to_string());
                    }
                    dyn_sol_to_decl(&dv)
                } else {
                    let v = body_vals
                        .get(body_cursor)
                        .ok_or_else(|| "noncanonical ABI event data".to_string())?;
                    body_cursor += 1;
                    dyn_sol_to_decl(v)
                };
                out.insert(idx.to_string(), decl_val.clone());
                if !p.name.is_empty() && !FORBIDDEN_KEYS.contains(&p.name.as_str()) {
                    out.insert(p.name.clone(), decl_val);
                }
            }
            if topic_cursor != topic_bytes.len() {
                return Err("noncanonical ABI event data".to_string());
            }
            Ok(DeclVal::Object(out))
        }
        "result" => {
            let id = e!(0).js_to_string();
            Ok(find_result(env, &id).cloned().unwrap_or(DeclVal::Undefined))
        }
        "successful" => {
            let id = e!(0).js_to_string();
            let res =
                find_result(env, &id).ok_or_else(|| "declaration result missing".to_string())?;
            let ok = res
                .as_object()
                .and_then(|m| m.get("ok"))
                .is_some_and(DeclVal::is_truthy);
            if !ok {
                return Err(format!("required adapter request failed: {id}"));
            }
            Ok(res.clone())
        }
        "returned" => {
            let id = e!(0).js_to_string();
            let res = find_result(env, &id)
                .ok_or_else(|| format!("standard protocol request result {id} is missing"))?;
            let m = res
                .as_object()
                .ok_or_else(|| format!("standard protocol request result {id} is missing"))?;
            if !m.get("ok").is_some_and(DeclVal::is_truthy) {
                let fail = m
                    .get("failure")
                    .map(DeclVal::js_to_string)
                    .unwrap_or_default();
                return Err(format!(
                    "standard protocol request {id} is unresolved: {fail}"
                ));
            }
            if m.get("completion").and_then(DeclVal::as_str) != Some("returned") {
                return Err(format!("standard protocol request {id} did not return"));
            }
            Ok(res.clone())
        }
        "code" => {
            let id = e!(0).js_to_string();
            let res = eval_op(
                compiled,
                "returned",
                &[DeclVal::String(id)],
                env,
                budget,
                math,
                models,
            )?;
            let code_s = res
                .as_object()
                .and_then(|m| m.get("data"))
                .and_then(DeclVal::as_str)
                .ok_or_else(|| "protocol candidate has no runtime code".to_string())?;
            if code_s == "0x" {
                return Err("protocol candidate has no runtime code".to_string());
            }
            Ok(DeclVal::String(code_s.to_string()))
        }
        "shape" => {
            let id = e!(0).js_to_string();
            let Some(res) = find_result(env, &id).and_then(DeclVal::as_object) else {
                return Ok(DeclVal::String("missing".to_string()));
            };
            if !res.get("ok").is_some_and(DeclVal::is_truthy) {
                return Ok(DeclVal::String("missing".to_string()));
            }
            Ok(DeclVal::String(
                if res.get("completion").and_then(DeclVal::as_str) == Some("returned") {
                    "returned"
                } else {
                    "reverted"
                }
                .to_string(),
            ))
        }
        "wordSurface" => {
            let id = e!(0).js_to_string();
            let res = find_result(env, &id)
                .ok_or_else(|| "balance surface result missing".to_string())?;
            let m = res
                .as_object()
                .ok_or_else(|| "balance surface result missing".to_string())?;
            let mut out = IndexMap::new();
            if !m.get("ok").is_some_and(DeclVal::is_truthy) {
                out.insert(
                    "status".to_string(),
                    DeclVal::String("unresolved".to_string()),
                );
                out.insert("result".to_string(), res.clone());
                return Ok(DeclVal::Object(out));
            }
            let valid = m.get("completion").and_then(DeclVal::as_str) == Some("returned")
                && m.get("data").and_then(DeclVal::as_str).is_some_and(|d| {
                    d.len() == 66
                        && d.starts_with("0x")
                        && d.as_bytes()[2..].iter().all(|b| b.is_ascii_hexdigit())
                });
            out.insert(
                "status".to_string(),
                DeclVal::String(if valid { "valid" } else { "invalid" }.to_string()),
            );
            Ok(DeclVal::Object(out))
        }
        "source" => {
            let list_v = e!(0);
            let list = list_v
                .as_array()
                .ok_or_else(|| "standard protocol evidence result set is empty".to_string())?;
            let first_src = list
                .first()
                .and_then(DeclVal::as_object)
                .and_then(|m| m.get("source"))
                .ok_or_else(|| "standard protocol evidence result set is empty".to_string())?;
            for item in list.iter().skip(1) {
                let s = item
                    .as_object()
                    .and_then(|m| m.get("source"))
                    .ok_or_else(|| {
                        "standard protocol result came from a foreign source".to_string()
                    })?;
                assert_same_source_val(s, first_src)?;
            }
            Ok(first_src.clone())
        }
        "assertSource" => {
            let actual = e!(0);
            let expected = e!(1);
            assert_same_source_val(&actual, &expected)?;
            Ok(DeclVal::Bool(true))
        }
        "effects" => {
            let eff = e!(0);
            let em = eff.as_object();
            let mut out = IndexMap::new();
            let tds = em
                .and_then(|m| m.get("tokenDeltas"))
                .and_then(DeclVal::as_array)
                .unwrap_or(&[])
                .iter()
                .map(|it| {
                    let im = it
                        .as_object()
                        .ok_or_else(|| "invalid tokenDelta".to_string())?;
                    let mut m = IndexMap::new();
                    m.insert(
                        "token".to_string(),
                        DeclVal::String(
                            checksum_address(
                                im.get("token").and_then(DeclVal::as_str).unwrap_or(""),
                            )?
                            .to_ascii_lowercase(),
                        ),
                    );
                    m.insert(
                        "account".to_string(),
                        DeclVal::String(
                            checksum_address(
                                im.get("account").and_then(DeclVal::as_str).unwrap_or(""),
                            )?
                            .to_ascii_lowercase(),
                        ),
                    );
                    m.insert(
                        "delta".to_string(),
                        im.get("delta").cloned().unwrap_or(DeclVal::Undefined),
                    );
                    Ok(DeclVal::Object(m))
                })
                .collect::<Result<Vec<_>, String>>()?;
            out.insert("tokenDeltas".to_string(), DeclVal::Array(tds));
            let nds = em
                .and_then(|m| m.get("nativeDeltas"))
                .and_then(DeclVal::as_array)
                .unwrap_or(&[])
                .iter()
                .map(|it| {
                    let im = it
                        .as_object()
                        .ok_or_else(|| "invalid nativeDelta".to_string())?;
                    let mut m = IndexMap::new();
                    m.insert(
                        "account".to_string(),
                        DeclVal::String(
                            checksum_address(
                                im.get("account").and_then(DeclVal::as_str).unwrap_or(""),
                            )?
                            .to_ascii_lowercase(),
                        ),
                    );
                    m.insert(
                        "delta".to_string(),
                        im.get("delta").cloned().unwrap_or(DeclVal::Undefined),
                    );
                    Ok(DeclVal::Object(m))
                })
                .collect::<Result<Vec<_>, String>>()?;
            out.insert("nativeDeltas".to_string(), DeclVal::Array(nds));
            let tsds = em
                .and_then(|m| m.get("totalSupplyDeltas"))
                .and_then(DeclVal::as_array)
                .unwrap_or(&[])
                .iter()
                .map(|it| {
                    let im = it
                        .as_object()
                        .ok_or_else(|| "invalid totalSupplyDelta".to_string())?;
                    let mut m = IndexMap::new();
                    m.insert(
                        "token".to_string(),
                        DeclVal::String(
                            checksum_address(
                                im.get("token").and_then(DeclVal::as_str).unwrap_or(""),
                            )?
                            .to_ascii_lowercase(),
                        ),
                    );
                    m.insert(
                        "delta".to_string(),
                        im.get("delta").cloned().unwrap_or(DeclVal::Undefined),
                    );
                    Ok(DeclVal::Object(m))
                })
                .collect::<Result<Vec<_>, String>>()?;
            out.insert("totalSupplyDeltas".to_string(), DeclVal::Array(tsds));
            let logs = em
                .and_then(|m| m.get("logs"))
                .and_then(DeclVal::as_array)
                .unwrap_or(&[])
                .iter()
                .map(|it| {
                    let im = it.as_object().ok_or_else(|| "invalid log".to_string())?;
                    let mut m = IndexMap::new();
                    m.insert(
                        "address".to_string(),
                        DeclVal::String(
                            checksum_address(
                                im.get("address").and_then(DeclVal::as_str).unwrap_or(""),
                            )?
                            .to_ascii_lowercase(),
                        ),
                    );
                    m.insert(
                        "topics".to_string(),
                        im.get("topics")
                            .cloned()
                            .unwrap_or_else(|| DeclVal::Array(Vec::new())),
                    );
                    m.insert(
                        "data".to_string(),
                        im.get("data").cloned().unwrap_or(DeclVal::Undefined),
                    );
                    Ok(DeclVal::Object(m))
                })
                .collect::<Result<Vec<_>, String>>()?;
            out.insert("logs".to_string(), DeclVal::Array(logs));
            out.insert(
                "traceRef".to_string(),
                em.and_then(|m| m.get("traceRef"))
                    .filter(|v| !matches!(v, DeclVal::Undefined))
                    .cloned()
                    .unwrap_or(DeclVal::Null),
            );
            Ok(DeclVal::Object(out))
        }
        "tokenDelta" => {
            let inp = e!(0);
            let m = inp
                .as_object()
                .ok_or_else(|| "invalid tokenDelta input".to_string())?;
            let token = m.get("token").and_then(DeclVal::as_str).unwrap_or("");
            let account = m.get("account").and_then(DeclVal::as_str).unwrap_or("");
            let sign: i8 = if m.get("direction").and_then(DeclVal::as_str) == Some("increase") {
                1
            } else {
                -1
            };
            let amount = to_bigint(m.get("amount").unwrap_or(&DeclVal::Undefined))?;
            let deltas = m
                .get("result")
                .and_then(DeclVal::as_object)
                .and_then(|r| r.get("effects"))
                .and_then(DeclVal::as_object)
                .and_then(|ef| ef.get("tokenDeltas"))
                .and_then(DeclVal::as_array)
                .unwrap_or(&[]);
            for d in deltas {
                if let Some(dm) = d.as_object() {
                    let dt = dm.get("token").and_then(DeclVal::as_str).unwrap_or("");
                    let da = dm.get("account").and_then(DeclVal::as_str).unwrap_or("");
                    if same_address(dt, token)? && same_address(da, account)? {
                        let dv = to_bigint(dm.get("delta").unwrap_or(&DeclVal::Undefined))?;
                        if dv * BigInt::from(sign) >= amount {
                            return Ok(DeclVal::Bool(true));
                        }
                    }
                }
            }
            Ok(DeclVal::Bool(false))
        }
        "supplyDelta" => {
            let inp = e!(0);
            let m = inp
                .as_object()
                .ok_or_else(|| "invalid supplyDelta input".to_string())?;
            let token = m.get("token").and_then(DeclVal::as_str).unwrap_or("");
            let sign: i8 = if m.get("direction").and_then(DeclVal::as_str) == Some("increase") {
                1
            } else {
                -1
            };
            let amount = to_bigint(m.get("amount").unwrap_or(&DeclVal::Undefined))?;
            let deltas = m
                .get("result")
                .and_then(DeclVal::as_object)
                .and_then(|r| r.get("effects"))
                .and_then(DeclVal::as_object)
                .and_then(|ef| ef.get("totalSupplyDeltas"))
                .and_then(DeclVal::as_array)
                .unwrap_or(&[]);
            for d in deltas {
                if let Some(dm) = d.as_object() {
                    let dt = dm.get("token").and_then(DeclVal::as_str).unwrap_or("");
                    if same_address(dt, token)? {
                        let dv = to_bigint(dm.get("delta").unwrap_or(&DeclVal::Undefined))?;
                        if dv * BigInt::from(sign) >= amount {
                            return Ok(DeclVal::Bool(true));
                        }
                    }
                }
            }
            Ok(DeclVal::Bool(false))
        }
        "event" => {
            let inp = e!(0);
            let m = inp
                .as_object()
                .ok_or_else(|| "invalid event input".to_string())?;
            let abi_name = m.get("abi").and_then(DeclVal::as_str).unwrap_or("");
            let ev_name = m.get("name").and_then(DeclVal::as_str).unwrap_or("");
            let addr = m.get("address").and_then(DeclVal::as_str).unwrap_or("");
            let fields = m.get("fields").and_then(DeclVal::as_object);
            let logs = m
                .get("result")
                .and_then(DeclVal::as_object)
                .and_then(|r| r.get("effects"))
                .and_then(DeclVal::as_object)
                .and_then(|ef| ef.get("logs"))
                .and_then(DeclVal::as_array)
                .unwrap_or(&[]);
            for log in logs {
                if let Some(lm) = log.as_object() {
                    let la = lm.get("address").and_then(DeclVal::as_str).unwrap_or("");
                    if !same_address(la, addr).unwrap_or(false) {
                        continue;
                    }
                    if let Ok(DeclVal::Object(parsed)) = eval_op(
                        compiled,
                        "decodeEventCanonical",
                        &[
                            DeclVal::String(abi_name.to_string()),
                            DeclVal::String(ev_name.to_string()),
                            log.clone(),
                        ],
                        env,
                        budget,
                        math,
                        models,
                    ) {
                        let matched = fields.is_none_or(|fmap| {
                            fmap.iter()
                                .all(|(k, v)| parsed.get(k).is_some_and(|pv| pv.strict_eq(v)))
                        });
                        if matched {
                            return Ok(DeclVal::Bool(true));
                        }
                    }
                }
            }
            Ok(DeclVal::Bool(false))
        }
        "expression" => {
            let name_v = e!(0);
            let name = name_v
                .as_str()
                .ok_or_else(|| "unknown named expression".to_string())?;
            let target = compiled
                .doc
                .expressions
                .get(name)
                .ok_or_else(|| format!("unknown named expression {name}"))?;
            let bindings = e!(1);
            let mut sub_env = env.clone();
            if let DeclVal::Object(bm) = bindings {
                for (k, v) in bm {
                    sub_env.insert(k, v);
                }
            }
            eval_internal(compiled, target, &sub_env, budget, math, models)
        }
        "program" => {
            let name_v = e!(0);
            let name = name_v
                .as_str()
                .ok_or_else(|| "unknown declaration program".to_string())?;
            let stmts = compiled
                .doc
                .programs
                .get(name)
                .ok_or_else(|| "unknown declaration program".to_string())?;
            let bindings = e!(1);
            let mut sub_env = env.clone();
            if let DeclVal::Object(bm) = bindings {
                for (k, v) in bm {
                    sub_env.insert(k, v);
                }
            }
            run_internal(compiled, stmts, &mut sub_env, budget, math, models)
        }
        "math" => {
            let name_v = e!(0);
            let amt_v = e!(1);
            let name = name_v.as_str().unwrap_or("");
            let DeclVal::BigInt(amount) = amt_v else {
                return Err("unknown scalar math function".to_string());
            };
            let f = math
                .get(name)
                .ok_or_else(|| "unknown scalar math function".to_string())?;
            Ok(DeclVal::BigInt(f(&amount)?))
        }
        "model" => {
            let name_v = e!(0);
            let name = name_v
                .as_str()
                .ok_or_else(|| "unknown math model".to_string())?;
            let arg = e!(1);
            if let Some(f) = models.get(name) {
                f(&arg)
            } else if let Some(f) = compiled.bound_models.get(name) {
                f(&arg)
            } else {
                Err("unknown math model".to_string())
            }
        }
        "requestFailure" => {
            let r = e!(0);
            if r.as_object()
                .and_then(|m| m.get("ok"))
                .is_some_and(DeclVal::is_truthy)
            {
                return Err("expected request failure".to_string());
            }
            let id = r
                .as_object()
                .and_then(|m| m.get("id"))
                .and_then(DeclVal::as_str)
                .unwrap_or("unknown");
            Err(format!("required adapter request failed: {id}"))
        }
        "simulationActor" | "programReceipt" => Err(format!(
            "simulation evidence requires a unique observed request/result pair ({op})"
        )),
        other => Err(format!("unknown operation {other}")),
    }
}

fn assert_same_source_val(actual: &DeclVal, expected: &DeclVal) -> Result<(), String> {
    let (Some(am), Some(em)) = (actual.as_object(), expected.as_object()) else {
        return Err("standard protocol result came from a foreign source".to_string());
    };
    let same_num = am.get("number").and_then(|v| to_number_f64(v).ok())
        == em.get("number").and_then(|v| to_number_f64(v).ok());
    let same_gen = am.get("generation").and_then(|v| to_number_f64(v).ok())
        == em.get("generation").and_then(|v| to_number_f64(v).ok());
    let same_hash = am
        .get("hash")
        .and_then(DeclVal::as_str)
        .zip(em.get("hash").and_then(DeclVal::as_str))
        .is_some_and(|(a, b)| a.eq_ignore_ascii_case(b));
    if !same_num || !same_gen || !same_hash {
        return Err("standard protocol result came from a foreign source".to_string());
    }
    Ok(())
}

fn hoist_lets(stmts: &[DeclVal], env: &mut IndexMap<String, DeclVal>) {
    for stmt in stmts {
        if let Some(m) = stmt.as_object() {
            if let Some(name) = m.get("let").and_then(DeclVal::as_str)
                && !env.contains_key(name)
            {
                env.insert(name.to_string(), DeclVal::Undefined);
            }
            if let Some(DeclVal::Array(inner)) = m.get("try") {
                hoist_lets(inner, env);
            }
            if let Some(DeclVal::Array(inner)) = m.get("attempt") {
                hoist_lets(inner, env);
            }
            if let Some(DeclVal::Array(inner)) = m.get("catch") {
                hoist_lets(inner, env);
            }
        }
    }
}

fn run_internal(
    compiled: &CompiledDeclarativeValues,
    program: &[DeclVal],
    env: &mut IndexMap<String, DeclVal>,
    budget: &mut usize,
    math: &IndexMap<String, ScalarMathFn>,
    models: &IndexMap<String, ModelMathFn>,
) -> Result<DeclVal, String> {
    hoist_lets(program, env);
    for stmt in program {
        let Some(m) = stmt.as_object() else {
            return Err("unknown declarative statement".to_string());
        };
        if let Some(when_expr) = m.get("when")
            && !eval_internal(compiled, when_expr, env, budget, math, models)?.is_truthy()
        {
            continue;
        }
        if let Some(name_v) = m.get("let") {
            let name = name_v
                .as_str()
                .ok_or_else(|| "invalid declarative binding".to_string())?;
            let val_expr = m.get("value").unwrap_or(&DeclVal::Undefined);
            let val = eval_internal(compiled, val_expr, env, budget, math, models)?;
            env.insert(name.to_string(), val);
            continue;
        }
        if let Some(assert_expr) = m.get("assert") {
            if !eval_internal(compiled, assert_expr, env, budget, math, models)?.is_truthy() {
                let err_expr = m.get("error").unwrap_or(&DeclVal::Undefined);
                let msg =
                    eval_internal(compiled, err_expr, env, budget, math, models)?.js_to_string();
                return Err(msg);
            }
            continue;
        }
        if let Some(ev_expr) = m.get("evaluate") {
            let _ = eval_internal(compiled, ev_expr, env, budget, math, models)?;
            continue;
        }
        if let Some(ret_expr) = m.get("return") {
            return eval_internal(compiled, ret_expr, env, budget, math, models);
        }
        if let Some(DeclVal::Array(attempt_body)) = m.get("attempt") {
            match run_internal(compiled, attempt_body, env, budget, math, models) {
                Ok(res) if !matches!(res, DeclVal::Undefined) => return Ok(res),
                Ok(_) => {}
                Err(err) => {
                    if err.starts_with("required adapter request failed:") {
                        return Err(err);
                    }
                    let catch_body = m
                        .get("catch")
                        .and_then(DeclVal::as_array)
                        .ok_or_else(|| "unknown declarative statement".to_string())?;
                    let mut catch_env = env.clone();
                    let mut err_obj = IndexMap::new();
                    err_obj.insert("message".to_string(), DeclVal::String(err));
                    catch_env.insert("error".to_string(), DeclVal::Object(err_obj));
                    let res =
                        run_internal(compiled, catch_body, &mut catch_env, budget, math, models)?;
                    if !matches!(res, DeclVal::Undefined) {
                        return Ok(res);
                    }
                }
            }
            continue;
        }
        if let Some(DeclVal::Array(try_body)) = m.get("try") {
            if let Err(err) = run_internal(compiled, try_body, env, budget, math, models) {
                let recover = m.get("recoverWhen").unwrap_or(&DeclVal::Undefined);
                if err.starts_with("required adapter request failed:")
                    || !eval_internal(compiled, recover, env, budget, math, models)?.is_truthy()
                {
                    return Err(err);
                }
            }
            continue;
        }
        return Err("unknown declarative statement".to_string());
    }
    Ok(DeclVal::Undefined)
}
