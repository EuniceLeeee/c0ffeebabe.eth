//! Declarative Read-Flow VM (`declarative-read-flow.ts`), pure declarative inline math
//! models (`selector-native-math.ts`), and declarative execution simulation request/receipt
//! codec (`declarative-simulation.ts`).

#![forbid(unsafe_code)]

use crate::declarative_execution::{
    DeclarativeExecutionOptions, assert_declarative_execution_source,
    build_declarative_execution_program, declarative_input_mode, exec_subscript_calldata,
    execution_native_sides, runtime_executor, runtime_program_script,
};
use crate::declarative_values::{
    CompiledDeclarativeValues, DeclVal, DeclarativeValuesDocument, ModelMathFn, checksum_address,
    validate_declarative_statements, validate_declarative_value,
};
use crate::request_program::{
    AdapterRequest, AdapterRequestResult, AdapterTransport, CallerKind, CanonicalSource,
    EffectObservationKind, RequestRequirements, RequestResultCompletion,
};
use indexmap::{IndexMap, IndexSet};
use num_bigint::{BigInt, Sign};
use std::collections::BTreeSet;

const FORBIDDEN_KEYS: [&str; 3] = ["__proto__", "prototype", "constructor"];

fn is_ident(s: &str) -> bool {
    let b = s.as_bytes();
    !b.is_empty() && b[0].is_ascii_alphabetic() && b[1..].iter().all(|c| c.is_ascii_alphanumeric())
}

// ─── Declarative Read Flow ─────────────────────────────────────────────────

#[derive(Debug, Clone)]
pub struct DeclarativeReadFlowStep {
    pub id: String,
    pub when: Option<DeclVal>,
    pub requirements: DeclVal,
    pub requests: DeclVal,
    pub decode: Vec<DeclVal>,
}

#[derive(Debug, Clone)]
pub struct DeclarativeReadFlow {
    pub steps: Vec<DeclarativeReadFlowStep>,
    pub result: DeclVal,
}

fn check_step_refs(val: &DeclVal, known: &IndexSet<String>) -> Result<(), String> {
    if let Some(s) = val.as_str()
        && (s == "$steps" || s.starts_with("$steps."))
    {
        let id = s.split('.').nth(1).unwrap_or("");
        if id.is_empty() || !known.contains(id) {
            return Err(format!("unknown or forward read-flow reference: {s}"));
        }
    }
    match val {
        DeclVal::Array(a) => {
            for item in a {
                check_step_refs(item, known)?;
            }
        }
        DeclVal::Object(m) => {
            for item in m.values() {
                check_step_refs(item, known)?;
            }
        }
        _ => {}
    }
    Ok(())
}

/// Validate and parse a `DeclarativeReadFlow` definition (1:1 port of `validateDeclarativeReadFlow`).
pub fn validate_declarative_read_flow(raw: &DeclVal) -> Result<DeclarativeReadFlow, String> {
    validate_declarative_value(raw, "readFlow")?;
    let Some(map) = raw.as_object() else {
        return Err("invalid read flow".to_string());
    };
    if map.len() != 3
        || !map.contains_key("version")
        || !map.contains_key("steps")
        || !map.contains_key("result")
    {
        return Err("invalid read flow".to_string());
    }
    let ver_ok = matches!(map.get("version"), Some(DeclVal::Number(n)) if *n == 1.0);
    let Some(raw_steps) = map.get("steps").and_then(DeclVal::as_array) else {
        return Err("unsupported read-flow version or step budget".to_string());
    };
    if !ver_ok || raw_steps.is_empty() || raw_steps.len() > 128 {
        return Err("unsupported read-flow version or step budget".to_string());
    }
    let mut seen = IndexSet::new();
    let mut steps = Vec::with_capacity(raw_steps.len());
    for step in raw_steps {
        let Some(sm) = step.as_object() else {
            return Err("invalid read-flow step".to_string());
        };
        let has_decode = sm.contains_key("decode");
        let has_when = sm.contains_key("when");
        let expected_len = 4 + usize::from(has_when);
        let body_key = if has_decode { "decode" } else { "result" };
        if sm.len() != expected_len
            || !sm.contains_key("id")
            || !sm.contains_key("requirements")
            || !sm.contains_key("requests")
            || !sm.contains_key(body_key)
        {
            return Err("invalid read-flow step".to_string());
        }
        let when_opt = sm
            .get("when")
            .filter(|v| !matches!(v, DeclVal::Undefined))
            .cloned();
        if let Some(ref w) = when_opt {
            if seen.is_empty() {
                return Err("the initial read-flow step must be unconditional".to_string());
            }
            check_step_refs(w, &IndexSet::new())?;
        }
        let Some(sid) = sm.get("id").and_then(DeclVal::as_str) else {
            return Err("invalid or duplicate read-flow step id".to_string());
        };
        if !is_ident(sid) || FORBIDDEN_KEYS.contains(&sid) || seen.contains(sid) {
            return Err("invalid or duplicate read-flow step id".to_string());
        }
        check_step_refs(&sm["requirements"], &seen)?;
        check_step_refs(&sm["requests"], &seen)?;
        let decode_stmts = if has_decode {
            let Some(arr) = sm["decode"].as_array() else {
                return Err("expected declarative statements".to_string());
            };
            check_step_refs(&sm["decode"], &seen)?;
            validate_declarative_statements(arr)?;
            arr.to_vec()
        } else {
            check_step_refs(&sm["result"], &seen)?;
            let mut ret = IndexMap::new();
            ret.insert("return".to_string(), sm["result"].clone());
            vec![DeclVal::Object(ret)]
        };
        seen.insert(sid.to_string());
        steps.push(DeclarativeReadFlowStep {
            id: sid.to_string(),
            when: when_opt,
            requirements: sm["requirements"].clone(),
            requests: sm["requests"].clone(),
            decode: decode_stmts,
        });
    }
    check_step_refs(&map["result"], &seen)?;
    Ok(DeclarativeReadFlow {
        steps,
        result: map["result"].clone(),
    })
}

/// Evaluate one round of a [`DeclarativeReadFlow`] given prior decoded step outputs.
pub fn evaluate_read_flow_step(
    flow: &DeclarativeReadFlow,
    values: &CompiledDeclarativeValues,
    base_env: &IndexMap<String, DeclVal>,
    step_index: usize,
    prior_steps: &IndexMap<String, DeclVal>,
    results: &[DeclVal],
) -> Result<(DeclVal, DeclVal, DeclVal), String> {
    let step = flow
        .steps
        .get(step_index)
        .ok_or_else(|| "read-flow step out of bounds".to_string())?;
    let mut env = base_env.clone();
    env.insert("steps".to_string(), DeclVal::Object(prior_steps.clone()));
    env.insert("results".to_string(), DeclVal::Array(results.to_vec()));
    let requirements = values.evaluate(&step.requirements, &env)?;
    let requests = values.evaluate(&step.requests, &env)?;
    env.insert("requests".to_string(), requests.clone());
    let decoded = if results.is_empty() {
        DeclVal::Undefined
    } else {
        values.run(&step.decode, &env)?
    };
    Ok((requirements, requests, decoded))
}

/// Finalize a [`DeclarativeReadFlow`] once all active step outputs are collected.
pub fn finalize_read_flow(
    flow: &DeclarativeReadFlow,
    values: &CompiledDeclarativeValues,
    base_env: &IndexMap<String, DeclVal>,
    completed_steps: &IndexMap<String, DeclVal>,
) -> Result<DeclVal, String> {
    let mut env = base_env.clone();
    env.insert(
        "steps".to_string(),
        DeclVal::Object(completed_steps.clone()),
    );
    env.insert("results".to_string(), DeclVal::Array(Vec::new()));
    let out = values.evaluate(&flow.result, &env)?;
    if matches!(out, DeclVal::Undefined) {
        return Err("read-flow result is undefined".to_string());
    }
    Ok(out)
}

// ─── Pure Selector-Native Math Registry (`selector-native-math.ts`) ────────

const PURE_MATH_OPS: [&str; 46] = [
    "abiEncode",
    "create2Address",
    "mul",
    "max",
    "program",
    "number",
    "lower",
    "unique",
    "pow",
    "objectEntries",
    "objectFromEntries",
    "uint",
    "address",
    "sameAddress",
    "hash",
    "codeHash",
    "get",
    "defined",
    "not",
    "and",
    "or",
    "eq",
    "ne",
    "gt",
    "gte",
    "lt",
    "lte",
    "add",
    "sub",
    "div",
    "min",
    "coalesce",
    "if",
    "merge",
    "omit",
    "concat",
    "map",
    "flatMap",
    "filter",
    "some",
    "every",
    "at",
    "length",
    "string",
    "join",
    "sortId",
];

const EXTRA_PURE_MATH_OPS: [&str; 8] = [
    "bytes",
    "maskHash",
    "matches",
    "expression",
    "sumUint",
    "shrUint",
    "andUint",
    "signedWord",
];

fn assert_pure_math_expr(val: &DeclVal) -> Result<(), String> {
    match val {
        DeclVal::Array(a) => {
            for item in a {
                assert_pure_math_expr(item)?;
            }
        }
        DeclVal::Object(m) => {
            if let Some(op_v) = m.get("op") {
                let op_s = op_v.as_str().unwrap_or("");
                if !PURE_MATH_OPS.contains(&op_s)
                    && !EXTRA_PURE_MATH_OPS.contains(&op_s)
                    && op_s != "packedHash"
                {
                    return Err("native value model must be pure".to_string());
                }
            }
            for v in m.values() {
                assert_pure_math_expr(v)?;
            }
        }
        _ => {}
    }
    Ok(())
}

/// Bind inline pure declarative math models declared under `program.math`.
pub fn bind_selector_native_math(raw: &DeclVal) -> Result<IndexMap<String, ModelMathFn>, String> {
    let Some(map) = raw.as_object() else {
        return Err("native value model bindings".to_string());
    };
    if !matches!(map.get("version"), Some(DeclVal::Number(n)) if *n == 1.0)
        || map.keys().any(|k| !matches!(k.as_str(), "version" | "entries" | "models"))
    {
        return Err("native value model bindings".to_string());
    }
    let Some(entries) = map.get("entries").and_then(DeclVal::as_object) else {
        return Err("native value model bindings".to_string());
    };
    let Some(models_arr) = map.get("models").and_then(DeclVal::as_array) else {
        return Err("native value model bindings".to_string());
    };

    let mut compiled_models: IndexMap<String, (CompiledDeclarativeValues, Vec<DeclVal>)> =
        IndexMap::new();
    for m_val in models_arr {
        let Some(mm) = m_val.as_object() else {
            return Err("native inline value model".to_string());
        };
        if mm
            .keys()
            .any(|k| !matches!(k.as_str(), "id" | "version" | "values" | "program"))
        {
            return Err("native inline value model".to_string());
        }
        let Some(id) = mm.get("id").and_then(DeclVal::as_str) else {
            return Err("native inline value model".to_string());
        };
        let Some(ver) = mm.get("version").and_then(|v| match v {
            DeclVal::Number(n) if n.is_finite() && n.fract() == 0.0 && *n >= 1.0 => Some(*n as u64),
            _ => None,
        }) else {
            return Err("native inline value model".to_string());
        };
        let Some(prog_arr) = mm.get("program").and_then(DeclVal::as_array) else {
            return Err("native inline value model".to_string());
        };
        assert_pure_math_expr(m_val)?;
        validate_declarative_value(&mm["program"], "math.program")?;
        validate_declarative_statements(prog_arr)?;
        let doc = extract_values_doc(mm.get("values"))?;
        let compiled = CompiledDeclarativeValues::compile(doc, &IndexSet::new())?;
        let key = format!("{id}@{ver}");
        if compiled_models.contains_key(&key) {
            return Err(format!("duplicate declarative math model: {key}"));
        }
        compiled_models.insert(key, (compiled, prog_arr.to_vec()));
    }

    let mut out: IndexMap<String, ModelMathFn> = IndexMap::new();
    for (alias, binding) in entries {
        let Some(bm) = binding.as_object() else {
            return Err("invalid declarative math binding".to_string());
        };
        let Some(mid) = bm.get("model").and_then(DeclVal::as_str) else {
            return Err("invalid declarative math binding".to_string());
        };
        let Some(mver) = bm.get("version").and_then(|v| match v {
            DeclVal::Number(n) if n.is_finite() && n.fract() == 0.0 && *n >= 1.0 => Some(*n as u64),
            _ => None,
        }) else {
            return Err("invalid declarative math binding".to_string());
        };
        let key = format!("{mid}@{mver}");
        let (compiled, prog) = compiled_models
            .get(&key)
            .ok_or_else(|| format!("unregistered declarative math model: {key}"))?
            .clone();
        out.insert(
            alias.clone(),
            Box::new(move |input: &DeclVal| {
                let mut env = IndexMap::new();
                env.insert("input".to_string(), input.clone());
                let res = compiled.run(&prog, &env)?;
                if matches!(res, DeclVal::Undefined) {
                    return Err("native value model returned no result".to_string());
                }
                Ok(res)
            }),
        );
    }
    Ok(out)
}

/// Extract a [`DeclarativeValuesDocument`] from an optional `DeclVal::Object`.
pub fn extract_values_doc(raw: Option<&DeclVal>) -> Result<DeclarativeValuesDocument, String> {
    let mut inputs = Vec::new();
    let mut abi = IndexMap::new();
    let mut constants = IndexMap::new();
    let mut expressions = IndexMap::new();
    let mut programs = IndexMap::new();

    if let Some(v) = raw.filter(|v| !matches!(v, DeclVal::Undefined | DeclVal::Null)) {
        let Some(map) = v.as_object() else {
            return Err("invalid declarative values document".to_string());
        };
        if let Some(arr) = map.get("inputs").and_then(DeclVal::as_array) {
            for item in arr {
                if let Some(s) = item.as_str() {
                    inputs.push(s.to_string());
                }
            }
        }
        if let Some(am) = map.get("abi").and_then(DeclVal::as_object) {
            for (k, av) in am {
                if let Some(arr) = av.as_array() {
                    let frags: Vec<String> = arr
                        .iter()
                        .filter_map(|x| x.as_str().map(|s| s.to_string()))
                        .collect();
                    abi.insert(k.clone(), frags);
                }
            }
        }
        if let Some(cm) = map.get("constants").and_then(DeclVal::as_object) {
            for (k, cv) in cm {
                constants.insert(k.clone(), cv.clone());
            }
        }
        if let Some(em) = map.get("expressions").and_then(DeclVal::as_object) {
            for (k, ev) in em {
                expressions.insert(k.clone(), ev.clone());
            }
        }
        if let Some(pm) = map.get("programs").and_then(DeclVal::as_object) {
            for (k, pv) in pm {
                if let Some(arr) = pv.as_array() {
                    programs.insert(k.clone(), arr.to_vec());
                }
            }
        }
    }

    Ok(DeclarativeValuesDocument {
        inputs,
        abi,
        constants,
        expressions,
        programs,
    })
}

/// Merge multiple optional `values` / `resourceValues` blocks into one [`DeclarativeValuesDocument`].
pub fn merge_values_docs(
    sources: &[Option<&DeclVal>],
) -> Result<DeclarativeValuesDocument, String> {
    let mut inputs_set = IndexSet::new();
    let mut abi = IndexMap::new();
    let mut constants = IndexMap::new();
    let mut expressions = IndexMap::new();
    let mut programs = IndexMap::new();
    for src in sources {
        let doc = extract_values_doc(*src)?;
        for i in doc.inputs {
            inputs_set.insert(i);
        }
        for (k, v) in doc.abi {
            abi.insert(k, v);
        }
        for (k, v) in doc.constants {
            constants.insert(k, v);
        }
        for (k, v) in doc.expressions {
            expressions.insert(k, v);
        }
        for (k, v) in doc.programs {
            programs.insert(k, v);
        }
    }
    Ok(DeclarativeValuesDocument {
        inputs: inputs_set.into_iter().collect(),
        abi,
        constants,
        expressions,
        programs,
    })
}

// ─── Declarative Execution Simulation Request Builder (`declarative-simulation.ts`) ──

#[derive(Debug, Clone)]
pub struct BuiltExecutionSimulation {
    pub request_id: String,
    pub executor: String,
    pub token_in: String,
    pub token_out: String,
    pub amount_in: BigInt,
    pub input_mode: Option<&'static str>,
    pub program_bytes: Vec<u8>,
    pub subscript_calldata: Vec<u8>,
    pub requirements: RequestRequirements,
    pub has_native_boundary: bool,
}

/// Build an executor-program simulation spec (`execSubscript(runtimeProgramScript(program, amountIn))`).
pub fn build_declarative_execution_simulation(
    request_id: &str,
    amount_in: &BigInt,
    execution: &DeclVal,
    input: &IndexMap<String, DeclVal>,
    values: &CompiledDeclarativeValues,
    options: &DeclarativeExecutionOptions,
) -> Result<BuiltExecutionSimulation, String> {
    let max_u256 = (BigInt::from(1u8) << 256usize) - BigInt::from(1u8);
    if amount_in.sign() != Sign::Plus || amount_in > &max_u256 {
        return Err("execution simulation requires positive uint256 input".to_string());
    }
    let route = input
        .get("route")
        .ok_or_else(|| "execution simulation missing route".to_string())?;
    let rmap = route
        .as_object()
        .ok_or_else(|| "execution simulation invalid route".to_string())?;
    let token_in = checksum_address(
        rmap.get("tokenIn")
            .and_then(DeclVal::as_str)
            .ok_or_else(|| "invalid tokenIn".to_string())?,
    )?;
    let token_out = checksum_address(
        rmap.get("tokenOut")
            .and_then(DeclVal::as_str)
            .ok_or_else(|| "invalid tokenOut".to_string())?,
    )?;
    if token_in == token_out {
        return Err("execution simulation requires distinct assets".to_string());
    }
    let executor_raw = input
        .get("executor")
        .and_then(DeclVal::as_str)
        .ok_or_else(|| "missing executor".to_string())?;
    let actor = runtime_executor(executor_raw, &[&token_in, &token_out])?;

    let mut prog_input = input.clone();
    prog_input.insert("minAmountOut".to_string(), DeclVal::BigInt(BigInt::from(1u8)));
    let prog = build_declarative_execution_program(execution, &prog_input, values, options)?;
    let program_bytes = prog.bytes()?;
    let script = runtime_program_script(&program_bytes, amount_in)?;
    let subscript_calldata = exec_subscript_calldata(&script);
    let input_mode = declarative_input_mode(execution, input, values)?;
    let has_native_boundary = execution_native_sides(route)?.is_some();

    let requirements = RequestRequirements {
        transports: vec![AdapterTransport::EffectDeltaSimulation],
        caller: Some(CallerKind::Executor),
        completions: None,
        effects: Some(vec![
            EffectObservationKind::ReturnData,
            EffectObservationKind::RevertData,
            EffectObservationKind::TokenDelta,
            EffectObservationKind::NativeDelta,
        ]),
    };

    Ok(BuiltExecutionSimulation {
        request_id: request_id.to_string(),
        executor: actor,
        token_in,
        token_out,
        amount_in: amount_in.clone(),
        input_mode,
        program_bytes,
        subscript_calldata,
        requirements,
        has_native_boundary,
    })
}

/// Verify canonical source & receipt balance invariants for an executor-program simulation result.
#[allow(clippy::too_many_arguments)]
pub fn decode_execution_simulation_receipt(
    request: &AdapterRequest,
    result: &AdapterRequestResult,
    expected_source: &CanonicalSource,
    executor: &str,
    token_in: &str,
    token_out: &str,
    amount_in: &BigInt,
    input_mode: Option<&str>,
) -> Result<BigInt, String> {
    // Canonical source check
    let mut src_obj = IndexMap::new();
    src_obj.insert("number".to_string(), DeclVal::Number(expected_source.number as f64));
    src_obj.insert("hash".to_string(), DeclVal::String(expected_source.hash.clone()));
    src_obj.insert("generation".to_string(), DeclVal::Number(expected_source.generation as f64));
    assert_declarative_execution_source(&DeclVal::Object(src_obj))?;
    let (res_source, res_completion, res_effects) = match result {
        AdapterRequestResult::Ok {
            source,
            completion,
            effects,
            ..
        } => (source, *completion, effects.as_ref()),
        AdapterRequestResult::Failed { source, failure, .. } => {
            if source != expected_source {
                return Err("execution simulation source mismatch".to_string());
            }
            return Err(format!("execution simulation failed: {failure}"));
        }
    };
    if res_source != expected_source {
        return Err("execution simulation source mismatch".to_string());
    }
    if res_completion != RequestResultCompletion::Returned {
        return Err("execution simulation did not return".to_string());
    }
    let actor = checksum_address(executor)?;
    let t_in = checksum_address(token_in)?;
    let t_out = checksum_address(token_out)?;
    if t_in == t_out {
        return Err("execution simulation requires distinct assets".to_string());
    }
    let effects =
        res_effects.ok_or_else(|| "execution simulation missing effects".to_string())?;
    let token_deltas = effects
        .token_deltas
        .as_ref()
        .ok_or_else(|| "execution simulation missing token deltas".to_string())?;

    let _ = request;
    let mut out_delta: Option<BigInt> = None;
    let mut in_delta: Option<BigInt> = None;
    let mut protected_seen = BTreeSet::new();
    for td in token_deltas {
        let acct = checksum_address(&td.account)?;
        if acct != actor {
            continue;
        }
        let tok = checksum_address(&td.token)?;
        let delta = td.delta.clone();
        if tok == t_out {
            out_delta = Some(delta);
        } else if tok == t_in {
            in_delta = Some(delta);
        } else if delta != BigInt::from(0u8) {
            return Err(format!(
                "executor-program receipt changed protected inventory: {tok}"
            ));
        } else {
            protected_seen.insert(tok);
        }
    }
    let amount_out = out_delta.ok_or_else(|| "missing tokenOut delta".to_string())?;
    if amount_out.sign() != Sign::Plus {
        return Err("execution simulation requires positive amountOut".to_string());
    }
    if let Some(d_in) = in_delta {
        let spent = -d_in;
        if input_mode == Some("maximum") {
            if spent.sign() != Sign::Plus || &spent > amount_in {
                return Err("executor-program receipt exceeded declared input budget".to_string());
            }
        } else if &spent != amount_in {
            return Err("executor-program receipt exceeded declared input budget".to_string());
        }
    }
    Ok(amount_out)
}
