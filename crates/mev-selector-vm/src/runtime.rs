//! Full 177-family Selector-Native Runtime & REVM single-leg execution/quote engine.
//!
//! - Compiles `SelectorNativeFamilyBundle` + `LoadedSelectorProgram` into `CompiledDeclarativeValues`
//!   and `BoundRuntimeMath` (`runtimeMath` + `math`).
//! - Builds declarative [`DeclarativeRuntimeAmountProgram`] bytes & `execSubscript(bytes)` calldata for probe/quote/execution.
//! - Executes real EVM calls & BotVM `execSubscript` single-leg quotes on `revm` with
//!   `RevmWitnessInspector` slot/account witnessing, classifying every outcome via
//!   `mev_revm::exec_facts::ExecFact` and stamping time strictly via `mev_contracts::RuntimeClock`.

#![forbid(unsafe_code)]

use crate::declarative_execution::{
    BoundRuntimeMath, DeclarativeExecutionOptions, DeclarativeRuntimeAmountProgram,
    RuntimeMathModel, RuntimeMathModelOp, RuntimeMathOp, RuntimeMathOperand, WETH_MAINNET,
    ZERO_ADDRESS, build_declarative_execution_program, exec_subscript_calldata,
    fast_balance_of_calldata, hex_to_bytes_strict, runtime_program_script,
};
use crate::declarative_values::{CompiledDeclarativeValues, DeclVal, checksum_address};
use crate::definition::{LoadedSelectorProgram, SelectorNativeFamilyBundle};
use crate::read_flow::{bind_selector_native_math, merge_values_docs};
use alloy_primitives::{Address, B256, Bytes, U256};
use indexmap::{IndexMap, IndexSet};
use mev_contracts::RuntimeClock;
use mev_revm::exec_facts::{
    DEFAULT_STARTUP_BATCH_ITEM_GAS_CAP, ExecFact, NEAR_GAS_CAP_MARGIN, RevmOutcomeInput,
};
use num_bigint::BigInt;
use revm::context::result::{ExecutionResult, Output};
use revm::context::{BlockEnv, TxEnv};
use revm::database::{CacheDB, Database, DatabaseRef};
use revm::interpreter::interpreter_types::{InputsTr, Jumps, StackTr};
use revm::interpreter::{Interpreter, InterpreterTypes};
use revm::primitives::TxKind;
use revm::primitives::hardfork::SpecId;
use revm::{Context, MainBuilder, MainContext};
use revm_inspector::{InspectCommitEvm, InspectEvm, Inspector};
use std::collections::BTreeSet;

/// Parse `program.runtimeMath` JSON block into [`BoundRuntimeMath`].
pub fn parse_bound_runtime_math(raw: &DeclVal) -> Result<BoundRuntimeMath, String> {
    let Some(map) = raw.as_object() else {
        return Err("invalid runtimeMath block".to_string());
    };
    if !matches!(map.get("version"), Some(DeclVal::Number(n)) if *n == 1.0) {
        return Err("unsupported runtime math bindings version".to_string());
    }
    let Some(entries_m) = map.get("entries").and_then(DeclVal::as_object) else {
        return Err("missing runtime math entries".to_string());
    };
    let models_arr = map
        .get("models")
        .and_then(DeclVal::as_array)
        .unwrap_or(&[]);
    let mut registered: IndexMap<String, RuntimeMathModel> = IndexMap::new();
    for m_val in models_arr {
        let Some(mm) = m_val.as_object() else {
            return Err("invalid runtime math model".to_string());
        };
        let id = mm
            .get("id")
            .and_then(DeclVal::as_str)
            .ok_or_else(|| "invalid runtime math model identity".to_string())?
            .to_string();
        let version = match mm.get("version") {
            Some(DeclVal::Number(n)) if n.is_finite() && n.fract() == 0.0 && *n >= 1.0 => *n as u64,
            _ => return Err("invalid runtime math model identity".to_string()),
        };
        let inputs: Vec<String> = mm
            .get("inputs")
            .and_then(DeclVal::as_array)
            .ok_or_else(|| "invalid runtime math inputs".to_string())?
            .iter()
            .map(|v| {
                v.as_str()
                    .map(|s| s.to_string())
                    .ok_or_else(|| "invalid runtime math input name".to_string())
            })
            .collect::<Result<_, _>>()?;
        let outputs: Vec<String> = mm
            .get("outputs")
            .and_then(DeclVal::as_array)
            .ok_or_else(|| "invalid runtime math outputs".to_string())?
            .iter()
            .map(|v| {
                v.as_str()
                    .map(|s| s.to_string())
                    .ok_or_else(|| "invalid runtime math output name".to_string())
            })
            .collect::<Result<_, _>>()?;
        let ops_arr = mm
            .get("operations")
            .and_then(DeclVal::as_array)
            .ok_or_else(|| "invalid runtime math operations".to_string())?;
        let mut operations = Vec::with_capacity(ops_arr.len());
        for op_v in ops_arr {
            let Some(om) = op_v.as_object() else {
                return Err("invalid runtime math operation".to_string());
            };
            let name = om
                .get("name")
                .and_then(DeclVal::as_str)
                .ok_or_else(|| "invalid runtime math op name".to_string())?
                .to_string();
            let op_str = om
                .get("op")
                .and_then(DeclVal::as_str)
                .ok_or_else(|| "invalid runtime math op".to_string())?;
            let op = RuntimeMathOp::parse(op_str)?;
            let parse_operand = |ov: &DeclVal| -> Result<RuntimeMathOperand, String> {
                let Some(m) = ov.as_object() else {
                    return Err("invalid runtime math operand".to_string());
                };
                if let Some(inp) = m.get("input").and_then(DeclVal::as_str) {
                    Ok(RuntimeMathOperand::Input(inp.to_string()))
                } else if let Some(loc) = m.get("local").and_then(DeclVal::as_str) {
                    Ok(RuntimeMathOperand::Local(loc.to_string()))
                } else if let Some(c) = m.get("constant").and_then(DeclVal::as_str) {
                    let bi = c
                        .parse::<BigInt>()
                        .map_err(|_| "invalid runtime math constant".to_string())?;
                    Ok(RuntimeMathOperand::Constant(bi))
                } else {
                    Err("invalid runtime math operand".to_string())
                }
            };
            let left = parse_operand(
                om.get("left")
                    .ok_or_else(|| "missing runtime math left".to_string())?,
            )?;
            let right = parse_operand(
                om.get("right")
                    .ok_or_else(|| "missing runtime math right".to_string())?,
            )?;
            operations.push(RuntimeMathModelOp {
                name,
                op,
                left,
                right,
            });
        }
        let key = format!("{id}@{version}");
        registered.insert(
            key,
            RuntimeMathModel {
                id,
                version,
                inputs,
                outputs,
                operations,
            },
        );
    }
    let mut aliases = IndexMap::new();
    for (alias, binding) in entries_m {
        let Some(bm) = binding.as_object() else {
            return Err("invalid runtime math binding".to_string());
        };
        let model = bm
            .get("model")
            .and_then(DeclVal::as_str)
            .ok_or_else(|| "invalid runtime math binding".to_string())?;
        let ver = match bm.get("version") {
            Some(DeclVal::Number(n)) if n.is_finite() && n.fract() == 0.0 && *n >= 1.0 => *n as u64,
            _ => return Err("invalid runtime math binding".to_string()),
        };
        let key = format!("{model}@{ver}");
        let m = registered
            .get(&key)
            .ok_or_else(|| format!("unregistered runtime math model: {key}"))?
            .clone();
        aliases.insert(alias.clone(), m);
    }
    Ok(BoundRuntimeMath { aliases })
}

/// Compiled runtime for one `(SelectorNativeFamilyBundle, LoadedSelectorProgram)` pair.
pub struct CompiledSelectorProgramRuntime {
    pub selector: String,
    pub signature: String,
    pub family_id: String,
    pub program_id: String,
    pub program_key: String,
    pub values: CompiledDeclarativeValues,
    pub resources: CompiledDeclarativeValues,
    pub runtime_math: Option<BoundRuntimeMath>,
    pub execution_def: Option<DeclVal>,
    pub raw_program: DeclVal,
}

impl CompiledSelectorProgramRuntime {
    /// Compile one execution program from a loaded family bundle.
    pub fn compile(
        family: &SelectorNativeFamilyBundle,
        program: &LoadedSelectorProgram,
    ) -> Result<Self, String> {
        let Some(pm) = program.raw.as_object() else {
            return Err("selector program must be an object".to_string());
        };
        let math_models = if let Some(m_val) = pm.get("math") {
            bind_selector_native_math(m_val)?
        } else {
            IndexMap::new()
        };
        let model_names: IndexSet<String> = math_models.keys().cloned().collect();
        let val_doc = merge_values_docs(&[pm.get("values")])?;
        let res_doc = merge_values_docs(&[pm.get("values"), pm.get("resourceValues")])?;
        let values = CompiledDeclarativeValues::compile(val_doc, &model_names)?
            .with_models(math_models);
        let resources = CompiledDeclarativeValues::compile(res_doc, &model_names)?;
        let mut resources = resources;
        resources.bound_models = values.bound_models.clone();
        let runtime_math = if let Some(rm) = pm.get("runtimeMath") {
            Some(parse_bound_runtime_math(rm)?)
        } else {
            None
        };
        let execution_def = if let Some(exec) = pm.get("execution") {
            if let Some(qo) = pm.get("quoteOutput")
                && let Some(em) = exec.as_object()
            {
                let mut merged = em.clone();
                merged.insert("quoteOutput".to_string(), qo.clone());
                Some(DeclVal::Object(merged))
            } else {
                Some(exec.clone())
            }
        } else {
            None
        };
        Ok(Self {
            selector: family.selector.clone(),
            signature: family.signature.clone(),
            family_id: family.family_id.clone(),
            program_id: program.program_id.clone(),
            program_key: program.program_key.clone(),
            values,
            resources,
            runtime_math,
            execution_def,
            raw_program: program.raw.clone(),
        })
    }

    /// Build the declarative [`DeclarativeRuntimeAmountProgram`] for this program given a bound environment.
    pub fn build_execution_program(
        &self,
        input: &IndexMap<String, DeclVal>,
        extra_options: Option<&DeclarativeExecutionOptions>,
    ) -> Result<DeclarativeRuntimeAmountProgram, String> {
        let exec = self
            .execution_def
            .as_ref()
            .ok_or_else(|| format!("program {} has no static execution block", self.program_id))?;
        let mut opts = extra_options.cloned().unwrap_or_default();
        if opts.math.is_none() {
            opts.math = self.runtime_math.clone();
        }
        build_declarative_execution_program(exec, input, &self.values, &opts)
    }

    /// Build `execSubscript(runtimeProgramScript(program, amount_in))` calldata bytes.
    pub fn build_subscript_probe_calldata(
        &self,
        input: &IndexMap<String, DeclVal>,
        amount_in: &BigInt,
        extra_options: Option<&DeclarativeExecutionOptions>,
    ) -> Result<Vec<u8>, String> {
        let prog = self.build_execution_program(input, extra_options)?;
        let script = runtime_program_script(&prog.bytes()?, amount_in)?;
        Ok(exec_subscript_calldata(&script))
    }

    /// Execute the full 3-stage declarative selector-native lifecycle:
    /// - **Stage 1**: Evaluate `projection` / `binding` (`facts` + `descriptor`) via `self.resources`
    ///   with `$scope` / `scope` / `sqlEdge` / `binding` aliases and merge into `work_input["descriptor"]`
    ///   (populating `quoteModel`, `feeRule`, `feeBps`, `amp`, `stable`, `sentinelIn/Out`, `vault`, etc.
    ///   while preserving existing `observed_params` such as `poolKey.*`).
    /// - **Stage 2**: Evaluate `context` & static `state`, resolve `routes.target`, verify `routes.checks`,
    ///   match the enabled direction in `routes.directions` against `(route.tokenIn, route.tokenOut)`
    ///   (case-insensitive, compatible with native ETH / WETH and `executionAssets` boundaries), merge
    ///   evaluated `d.fields` into `work_input["route"]`, and verify statically evaluable `routes.assertions`
    ///   and `checks`.
    /// - **Stage 3**: Compile the final [`DeclarativeRuntimeAmountProgram`] via `self.build_execution_program`.
    pub fn build_projected_execution_program(
        &self,
        base_input: &IndexMap<String, DeclVal>,
        opts: Option<&DeclarativeExecutionOptions>,
    ) -> Result<DeclarativeRuntimeAmountProgram, String> {
        let Some(pm) = self.raw_program.as_object() else {
            return Err("selector program must be an object".to_string());
        };

        let mut work_input = base_input.clone();

        // Extract canonical coordinates from `base_input` without losing any caller fields or `observed_params`.
        let target_str = lookup_first_non_empty_str(
            &work_input,
            &[
                &["target"],
                &["scope", "target"],
                &["route", "target"],
                &["descriptor", "target"],
                &["descriptor", "pool"],
                &["route", "pool"],
            ],
        )
        .map(str::to_string);
        if !work_input.contains_key("target")
            && let Some(ref t) = target_str
        {
            work_input.insert("target".to_string(), DeclVal::String(t.clone()));
        }

        let base_token_in = lookup_first_non_empty_str(
            &work_input,
            &[
                &["route", "tokenIn"],
                &["sqlEdge", "tokenIn"],
                &["scope", "tokenIn"],
                &["descriptor", "tokenIn"],
                &["tokenIn"],
            ],
        )
        .map(str::to_string);
        let base_token_out = lookup_first_non_empty_str(
            &work_input,
            &[
                &["route", "tokenOut"],
                &["sqlEdge", "tokenOut"],
                &["scope", "tokenOut"],
                &["descriptor", "tokenOut"],
                &["tokenOut"],
            ],
        )
        .map(str::to_string);
        let base_pool_id = lookup_first_non_empty_str(
            &work_input,
            &[
                &["scope", "poolId"],
                &["descriptor", "poolId"],
                &["route", "poolId"],
                &["poolId"],
            ],
        )
        .map(str::to_string);
        let base_pool_namespace = lookup_first_non_empty_str(
            &work_input,
            &[
                &["scope", "poolNamespace"],
                &["descriptor", "poolNamespace"],
                &["route", "poolNamespace"],
                &["poolNamespace"],
            ],
        )
        .map(str::to_string);
        let base_hook_data = lookup_first_non_empty_str(
            &work_input,
            &[
                &["sqlEdge", "hookData"],
                &["descriptor", "hookData"],
                &["route", "hookData"],
                &["hookData"],
            ],
        )
        .map(str::to_string);

        // Build Stage 1 evaluation environment with `scope`, `sqlEdge`, `binding`, and `tokenOut` aliases.
        let mut stage1_env = work_input.clone();
        if !stage1_env.contains_key("tokenOut")
            && let Some(ref tout) = base_token_out
        {
            stage1_env.insert("tokenOut".to_string(), DeclVal::String(tout.clone()));
        }
        if !stage1_env.contains_key("args")
            && let Some(a) = work_input.get("arguments")
        {
            stage1_env.insert("args".to_string(), a.clone());
        }
        if !stage1_env.contains_key("arguments")
            && let Some(a) = work_input.get("args")
        {
            stage1_env.insert("arguments".to_string(), a.clone());
        }

        let mut scope_obj = work_input
            .get("scope")
            .and_then(DeclVal::as_object)
            .cloned()
            .unwrap_or_default();
        if !scope_obj.contains_key("chainId") {
            let chain_id = work_input
                .get("context")
                .and_then(DeclVal::as_object)
                .and_then(|c| c.get("chainId"))
                .cloned()
                .unwrap_or(DeclVal::Number(1.0));
            scope_obj.insert("chainId".to_string(), chain_id);
        }
        if !scope_obj.contains_key("target")
            && let Some(ref t) = target_str
        {
            scope_obj.insert("target".to_string(), DeclVal::String(t.clone()));
        }
        if !scope_obj.contains_key("tokenIn")
            && let Some(ref tin) = base_token_in
        {
            scope_obj.insert("tokenIn".to_string(), DeclVal::String(tin.clone()));
        }
        if !scope_obj.contains_key("tokenOut")
            && let Some(ref tout) = base_token_out
        {
            scope_obj.insert("tokenOut".to_string(), DeclVal::String(tout.clone()));
        }
        if !scope_obj.contains_key("poolId")
            && let Some(ref pid) = base_pool_id
        {
            scope_obj.insert("poolId".to_string(), DeclVal::String(pid.clone()));
        }
        if !scope_obj.contains_key("poolNamespace")
            && let Some(ref pns) = base_pool_namespace
        {
            scope_obj.insert("poolNamespace".to_string(), DeclVal::String(pns.clone()));
        }
        stage1_env.insert("scope".to_string(), DeclVal::Object(scope_obj.clone()));
        work_input.insert("scope".to_string(), DeclVal::Object(scope_obj));

        let mut sql_edge_obj = work_input
            .get("sqlEdge")
            .and_then(DeclVal::as_object)
            .cloned()
            .unwrap_or_default();
        if !sql_edge_obj.contains_key("tokenIn")
            && let Some(ref tin) = base_token_in
        {
            sql_edge_obj.insert("tokenIn".to_string(), DeclVal::String(tin.clone()));
        }
        if !sql_edge_obj.contains_key("tokenOut")
            && let Some(ref tout) = base_token_out
        {
            sql_edge_obj.insert("tokenOut".to_string(), DeclVal::String(tout.clone()));
        }
        if !sql_edge_obj.contains_key("hookData") {
            sql_edge_obj.insert(
                "hookData".to_string(),
                DeclVal::String(base_hook_data.unwrap_or_else(|| "0x".to_string())),
            );
        }
        stage1_env.insert("sqlEdge".to_string(), DeclVal::Object(sql_edge_obj.clone()));
        work_input.insert("sqlEdge".to_string(), DeclVal::Object(sql_edge_obj));

        // Populate `binding` alias from existing `descriptor` + `route` coordinates + explicit `binding` overlay.
        let mut binding_obj = work_input
            .get("descriptor")
            .and_then(DeclVal::as_object)
            .cloned()
            .unwrap_or_default();
        if let Some(route_map) = work_input.get("route").and_then(DeclVal::as_object) {
            for k in ["tokenIn", "tokenOut", "poolId", "pool", "target"] {
                if !binding_obj.contains_key(k)
                    && let Some(v) = route_map.get(k)
                    && !matches!(v, DeclVal::Undefined)
                {
                    binding_obj.insert(k.to_string(), v.clone());
                }
            }
        }
        if let Some(explicit_binding) = work_input.get("binding").and_then(DeclVal::as_object) {
            deep_merge_decl_object(&mut binding_obj, explicit_binding);
        }
        stage1_env.insert("binding".to_string(), DeclVal::Object(binding_obj.clone()));
        work_input.insert("binding".to_string(), DeclVal::Object(binding_obj));

        let lineage_id = format!("{}:{}", self.family_id, self.program_key);
        let adapter_id = format!("{}:call", self.family_id);
        stage1_env
            .entry("familyId".to_string())
            .or_insert_with(|| DeclVal::String(self.family_id.clone()));
        stage1_env
            .entry("programLineage".to_string())
            .or_insert_with(|| DeclVal::String(lineage_id.clone()));

        // ── Stage 1: projection / binding (`facts` + `descriptor`) ────────────────
        let proj_block = pm
            .get("projection")
            .or_else(|| pm.get("binding"))
            .and_then(DeclVal::as_object);
        let has_binding_flow = pm
            .get("binding")
            .and_then(DeclVal::as_object)
            .is_some_and(|bm| bm.contains_key("flow"));

        if let Some(proj) = proj_block {
            // 1a. Evaluate `facts` field-by-field via `self.resources` and attach into `facts`.
            let mut facts_map = work_input
                .get("facts")
                .and_then(DeclVal::as_object)
                .cloned()
                .unwrap_or_default();
            if let Some(facts_val) = proj.get("facts")
                && !matches!(facts_val, DeclVal::Undefined | DeclVal::Null)
                && let Some(fm) = facts_val.as_object()
            {
                if fm.contains_key("op") {
                    if let Ok(DeclVal::Object(ev_map)) =
                        self.resources.evaluate(facts_val, &stage1_env)
                    {
                        deep_merge_decl_object(&mut facts_map, &ev_map);
                    }
                } else {
                    for (fk, fexpr) in fm {
                        if let Ok(ev) = self.resources.evaluate(fexpr, &stage1_env)
                            && !matches!(ev, DeclVal::Undefined)
                            && !(ev.as_str() == Some("undefined")
                                && is_undefined_coerced_string(fexpr, &self.resources, &stage1_env))
                        {
                            facts_map.insert(fk.clone(), ev);
                            stage1_env.insert(
                                "facts".to_string(),
                                DeclVal::Object(facts_map.clone()),
                            );
                        }
                    }
                }
            }
            stage1_env.insert("facts".to_string(), DeclVal::Object(facts_map.clone()));
            work_input.insert("facts".to_string(), DeclVal::Object(facts_map));

            // 1b. Evaluate `descriptor` field-by-field via `self.resources` and merge into `work_input["descriptor"]`.
            if let Some(desc_template) = proj.get("descriptor")
                && !matches!(desc_template, DeclVal::Undefined | DeclVal::Null)
            {
                let mut desc_map = work_input
                    .get("descriptor")
                    .and_then(DeclVal::as_object)
                    .cloned()
                    .unwrap_or_default();
                if let Some(dm) = desc_template.as_object() {
                    if dm.contains_key("op") {
                        match self.resources.evaluate(desc_template, &stage1_env) {
                            Ok(DeclVal::Object(ev_map)) => {
                                deep_merge_decl_object(&mut desc_map, &ev_map);
                            }
                            Ok(_) => {}
                            Err(e) => {
                                if desc_map.is_empty() && !has_binding_flow {
                                    return Err(format!("projection.descriptor: {e}"));
                                }
                            }
                        }
                    } else {
                        let projected = eval_projected_object_fields(
                            &self.resources,
                            dm,
                            &stage1_env,
                            Some(&desc_map),
                            has_binding_flow,
                            "projection.descriptor",
                        )?;
                        deep_merge_decl_object(&mut desc_map, &projected);
                    }
                }
                work_input.insert("descriptor".to_string(), DeclVal::Object(desc_map));
            }
        }

        // Inherit `descriptor.target` from `target` if absent (matches TS `selector-native-sql-trial.ts`).
        if let Some(ref t) = target_str {
            let desc_entry = work_input
                .entry("descriptor".to_string())
                .or_insert_with(|| DeclVal::Object(IndexMap::new()));
            if let Some(dm) = match desc_entry {
                DeclVal::Object(m) => Some(m),
                _ => None,
            } && !dm.contains_key("target")
            {
                dm.insert("target".to_string(), DeclVal::String(t.clone()));
            }
        }

        // ── Stage 2: `context` / `state` / `routes.checks` / `routes.directions` / `routes.assertions` / `checks` ──
        let mut stage2_env = work_input.clone();
        stage2_env
            .entry("familyId".to_string())
            .or_insert_with(|| DeclVal::String(self.family_id.clone()));
        stage2_env
            .entry("programLineage".to_string())
            .or_insert_with(|| DeclVal::String(lineage_id.clone()));
        if !stage2_env.contains_key("executionPolicy") {
            let ep = work_input
                .get("descriptor")
                .and_then(DeclVal::as_object)
                .and_then(|d| d.get("executionPolicy"))
                .cloned()
                .unwrap_or_else(|| {
                    let mut m = IndexMap::new();
                    m.insert(
                        "executionRoundingRawUnits".to_string(),
                        DeclVal::BigInt(BigInt::from(0u8)),
                    );
                    DeclVal::Object(m)
                });
            stage2_env.insert("executionPolicy".to_string(), ep.clone());
            work_input.insert("executionPolicy".to_string(), ep);
        }

        // 2a. Evaluate `raw_program["context"]` via `self.values` and merge into `work_input["context"]`.
        if let Some(ctx_val) = pm.get("context")
            && !matches!(ctx_val, DeclVal::Undefined | DeclVal::Null)
            && let Some(cm) = ctx_val.as_object()
        {
            let mut ctx_out = work_input
                .get("context")
                .and_then(DeclVal::as_object)
                .cloned()
                .unwrap_or_default();
            let evaluated_ctx = if cm.contains_key("op") {
                match self.values.evaluate(ctx_val, &stage2_env) {
                    Ok(DeclVal::Object(m)) => m,
                    _ => IndexMap::new(),
                }
            } else {
                let mut m = IndexMap::new();
                for (ck, cexpr) in cm {
                    if let Ok(ev) = self.values.evaluate(cexpr, &stage2_env)
                        && !matches!(ev, DeclVal::Undefined)
                    {
                        m.insert(ck.clone(), ev);
                    }
                }
                m
            };
            deep_merge_decl_object(&mut ctx_out, &evaluated_ctx);
            work_input.insert("context".to_string(), DeclVal::Object(ctx_out.clone()));
            stage2_env.insert("context".to_string(), DeclVal::Object(ctx_out));
            // Also spread evaluated context fields to top-level env (matching TS `environment()`).
            for (ck, cv) in evaluated_ctx {
                if !matches!(
                    ck.as_str(),
                    "route" | "descriptor" | "source" | "context" | "executor" | "recipient" | "target"
                ) {
                    stage2_env.insert(ck.clone(), cv.clone());
                    work_input.insert(ck, cv);
                }
            }
        }

        // 2b. Best-effort static evaluation of `raw_program["state"]` (skipping RPC-dependent expressions).
        let mut state_had_unresolved = false;
        if let Some(state_val) = pm.get("state")
            && !matches!(state_val, DeclVal::Undefined | DeclVal::Null)
            && let Some(sm) = state_val.as_object()
        {
            let mut state_out = work_input
                .get("state")
                .and_then(DeclVal::as_object)
                .cloned()
                .unwrap_or_default();
            let evaluated_state = if sm.contains_key("op") {
                if expr_contains_rpc_op(state_val) {
                    state_had_unresolved = true;
                    IndexMap::new()
                } else {
                    match self.values.evaluate(state_val, &stage2_env) {
                        Ok(DeclVal::Object(m)) => m,
                        _ => {
                            state_had_unresolved = true;
                            IndexMap::new()
                        }
                    }
                }
            } else {
                let mut m = IndexMap::new();
                for (sk, sexpr) in sm {
                    if expr_contains_rpc_op(sexpr) {
                        state_had_unresolved = true;
                        continue;
                    }
                    match self.values.evaluate(sexpr, &stage2_env) {
                        Ok(DeclVal::Undefined) => {
                            state_had_unresolved = true;
                        }
                        Ok(ev) => {
                            m.insert(sk.clone(), ev);
                        }
                        Err(_) => {
                            state_had_unresolved = true;
                        }
                    }
                }
                m
            };
            deep_merge_decl_object(&mut state_out, &evaluated_state);
            work_input.insert("state".to_string(), DeclVal::Object(state_out.clone()));
            stage2_env.insert("state".to_string(), DeclVal::Object(state_out));
            // In TS `selector-native-runtime.ts:environment`, `binding = values.evaluate(program.state)`.
            if !evaluated_state.is_empty() {
                let mut bind_out = work_input
                    .get("binding")
                    .and_then(DeclVal::as_object)
                    .cloned()
                    .unwrap_or_default();
                deep_merge_decl_object(&mut bind_out, &evaluated_state);
                work_input.insert("binding".to_string(), DeclVal::Object(bind_out.clone()));
                stage2_env.insert("binding".to_string(), DeclVal::Object(bind_out));
            }
        }

        // 2c. Resolve `routes.target` and evaluate `routes.checks`.
        let routes_obj = pm.get("routes").and_then(DeclVal::as_object);
        if let Some(routes) = routes_obj {
            if let Some(rt_target_expr) = routes.get("target")
                && let Ok(DeclVal::String(resolved_target)) =
                    self.resources.evaluate(rt_target_expr, &stage2_env)
                && !resolved_target.is_empty()
                && resolved_target != "undefined"
            {
                work_input.insert("target".to_string(), DeclVal::String(resolved_target.clone()));
                stage2_env.insert("target".to_string(), DeclVal::String(resolved_target));
            }

            if let Some(rchecks) = routes.get("checks").and_then(DeclVal::as_array)
                && !rchecks.is_empty()
            {
                run_static_checks(
                    &self.resources,
                    rchecks,
                    &stage2_env,
                    "routes.checks",
                    state_had_unresolved,
                )?;
            }

            // 2d. Match enabled direction in `routes.directions` and merge `d.fields` into `work_input["route"]`.
            if let Some(dirs_val) = routes.get("directions")
                && !matches!(dirs_val, DeclVal::Undefined | DeclVal::Null)
            {
                let resolved_dirs: Option<Vec<DeclVal>> = match dirs_val {
                    DeclVal::Array(arr) if arr.is_empty() => None,
                    DeclVal::Array(arr) => Some(arr.clone()),
                    DeclVal::Object(m) if m.contains_key("op") => {
                        match self.resources.evaluate(dirs_val, &stage2_env) {
                            Ok(DeclVal::Array(arr)) => Some(arr),
                            Ok(_) => {
                                return Err(format!(
                                    "routes.directions in {} did not evaluate to an array",
                                    self.program_id
                                ));
                            }
                            Err(e) => {
                                return Err(format!(
                                    "failed to evaluate routes.directions in {}: {e}",
                                    self.program_id
                                ));
                            }
                        }
                    }
                    _ => None,
                };

                if let Some(directions) = resolved_dirs {
                    if directions.is_empty() {
                        return Err(format!(
                            "routes.directions in {} evaluated to empty array",
                            self.program_id
                        ));
                    }
                    let allowed_dirs: Option<Vec<String>> = routes
                        .get("allowedDirections")
                        .and_then(DeclVal::as_array)
                        .map(|arr| {
                            arr.iter()
                                .filter_map(|v| v.as_str().map(str::to_string))
                                .collect()
                        });

                    let wanted_in = lookup_first_non_empty_str(
                        &work_input,
                        &[&["route", "tokenIn"], &["sqlEdge", "tokenIn"], &["tokenIn"]],
                    )
                    .map(str::to_string);
                    let wanted_out = lookup_first_non_empty_str(
                        &work_input,
                        &[
                            &["route", "tokenOut"],
                            &["sqlEdge", "tokenOut"],
                            &["tokenOut"],
                        ],
                    )
                    .map(str::to_string);
                    let preferred_dir_id =
                        lookup_first_non_empty_str(&work_input, &[&["route", "direction"]])
                            .map(str::to_string);

                    struct MatchedDirection<'a> {
                        dir_map: &'a IndexMap<String, DeclVal>,
                        dir_id: Option<String>,
                        token_in: DeclVal,
                        token_out: DeclVal,
                        execution_assets: Option<DeclVal>,
                    }

                    let mut eval_candidates: Vec<MatchedDirection<'_>> = Vec::new();
                    let mut last_dir_err: Option<String> = None;
                    for d_item in &directions {
                        let Some(dm) = d_item.as_object() else {
                            continue;
                        };
                        let dir_id = match dm.get("id") {
                            Some(DeclVal::String(s)) if !s.starts_with('$') => Some(s.clone()),
                            Some(id_expr) => self
                                .resources
                                .evaluate(id_expr, &stage2_env)
                                .ok()
                                .and_then(|v| v.as_str().map(str::to_string)),
                            None => None,
                        };
                        if let Some(ref allowed) = allowed_dirs
                            && !dir_id
                                .as_deref()
                                .is_some_and(|id| allowed.iter().any(|a| a == id))
                        {
                            continue;
                        }
                        if let Some(en_expr) = dm.get("enabled")
                            && !matches!(en_expr, DeclVal::Undefined)
                        {
                            match self.resources.evaluate(en_expr, &stage2_env) {
                                Ok(DeclVal::Bool(true)) => {}
                                _ => continue,
                            }
                        }
                        let d_tin = match dm.get("tokenIn") {
                            None | Some(DeclVal::Null) | Some(DeclVal::Undefined) => DeclVal::Null,
                            Some(expr) => match self.resources.evaluate(expr, &stage2_env) {
                                Ok(v) => v,
                                Err(e) => {
                                    last_dir_err = Some(e);
                                    continue;
                                }
                            },
                        };
                        let d_tout = match dm.get("tokenOut") {
                            None | Some(DeclVal::Null) | Some(DeclVal::Undefined) => DeclVal::Null,
                            Some(expr) => match self.resources.evaluate(expr, &stage2_env) {
                                Ok(v) => v,
                                Err(e) => {
                                    last_dir_err = Some(e);
                                    continue;
                                }
                            },
                        };
                        let d_assets = match dm.get("executionAssets") {
                            None | Some(DeclVal::Null) | Some(DeclVal::Undefined) => None,
                            Some(expr) => match self.resources.evaluate(expr, &stage2_env) {
                                Ok(v) if !matches!(v, DeclVal::Undefined | DeclVal::Null) => {
                                    Some(v)
                                }
                                Ok(_) => None,
                                Err(e) => {
                                    last_dir_err = Some(e);
                                    continue;
                                }
                            },
                        };
                        eval_candidates.push(MatchedDirection {
                            dir_map: dm,
                            dir_id,
                            token_in: d_tin,
                            token_out: d_tout,
                            execution_assets: d_assets,
                        });
                    }

                    let filter_matches = |allow_bridge: bool| -> Vec<usize> {
                        eval_candidates
                            .iter()
                            .enumerate()
                            .filter_map(|(idx, cand)| {
                                let asset_in = cand
                                    .execution_assets
                                    .as_ref()
                                    .and_then(DeclVal::as_object)
                                    .and_then(|m| m.get("input"))
                                    .and_then(DeclVal::as_str);
                                let asset_out = cand
                                    .execution_assets
                                    .as_ref()
                                    .and_then(DeclVal::as_object)
                                    .and_then(|m| m.get("output"))
                                    .and_then(DeclVal::as_str);
                                let in_ok = direction_side_matches(
                                    wanted_in.as_deref(),
                                    &cand.token_in,
                                    asset_in,
                                    allow_bridge,
                                );
                                let out_ok = direction_side_matches(
                                    wanted_out.as_deref(),
                                    &cand.token_out,
                                    asset_out,
                                    allow_bridge,
                                );
                                if !in_ok || !out_ok {
                                    return None;
                                }
                                // Reject degenerate identical-asset match when both sides are concrete addresses.
                                if let (Some(ti), Some(to)) =
                                    (cand.token_in.as_str(), cand.token_out.as_str())
                                    && ti.eq_ignore_ascii_case(to)
                                {
                                    return None;
                                }
                                Some(idx)
                            })
                            .collect()
                    };

                    let mut matched_indices = filter_matches(false);
                    if matched_indices.is_empty() {
                        matched_indices = filter_matches(true);
                    }
                    if matched_indices.is_empty() {
                        let extra = last_dir_err
                            .map(|e| format!(" (last eval error: {e})"))
                            .unwrap_or_default();
                        return Err(format!(
                            "no enabled route direction in {} matched ({:?} -> {:?}){extra}",
                            self.program_id, wanted_in, wanted_out
                        ));
                    }

                    let chosen_idx = if matched_indices.len() > 1
                        && let Some(ref pref_dir) = preferred_dir_id
                    {
                        matched_indices
                            .iter()
                            .copied()
                            .find(|&i| eval_candidates[i].dir_id.as_deref() == Some(pref_dir.as_str()))
                            .unwrap_or(matched_indices[0])
                    } else {
                        matched_indices[0]
                    };
                    let chosen = &eval_candidates[chosen_idx];

                    let mut route_map = work_input
                        .get("route")
                        .and_then(DeclVal::as_object)
                        .cloned()
                        .unwrap_or_default();

                    if let Some(fields_val) = chosen.dir_map.get("fields")
                        && !matches!(fields_val, DeclVal::Undefined | DeclVal::Null)
                        && let Some(fm) = fields_val.as_object()
                    {
                        if fm.contains_key("op") {
                            let ev = self.resources.evaluate(fields_val, &stage2_env)?;
                            if let DeclVal::Object(ev_map) = ev {
                                deep_merge_decl_object(&mut route_map, &ev_map);
                            }
                        } else {
                            let evaluated_fields = eval_projected_object_fields(
                                &self.resources,
                                fm,
                                &stage2_env,
                                Some(&route_map),
                                has_binding_flow,
                                "routes.direction.fields",
                            )?;
                            deep_merge_decl_object(&mut route_map, &evaluated_fields);
                        }
                    }

                    if let Some(ref did) = chosen.dir_id {
                        route_map.insert("direction".to_string(), DeclVal::String(did.clone()));
                        route_map.insert("routeKey".to_string(), DeclVal::String(did.clone()));
                        work_input.insert("direction".to_string(), DeclVal::String(did.clone()));
                    }
                    if let Some(s) = chosen.token_in.as_str()
                        && !s.is_empty()
                    {
                        route_map.insert("tokenIn".to_string(), DeclVal::String(s.to_string()));
                    }
                    if let Some(s) = chosen.token_out.as_str()
                        && !s.is_empty()
                    {
                        route_map.insert("tokenOut".to_string(), DeclVal::String(s.to_string()));
                    }
                    if let Some(ref ea) = chosen.execution_assets {
                        route_map.insert("executionAssets".to_string(), ea.clone());
                    }
                    if let Some(tax) = chosen.dir_map.get("taxonomy")
                        && !matches!(tax, DeclVal::Undefined | DeclVal::Null)
                    {
                        route_map.insert("taxonomy".to_string(), tax.clone());
                    }
                    if let Some(t) = work_input.get("target").and_then(DeclVal::as_str) {
                        route_map.insert("target".to_string(), DeclVal::String(t.to_string()));
                    }
                    route_map
                        .entry("familyId".to_string())
                        .or_insert_with(|| DeclVal::String(self.family_id.clone()));
                    route_map
                        .entry("lineageId".to_string())
                        .or_insert_with(|| DeclVal::String(lineage_id.clone()));
                    route_map
                        .entry("adapterId".to_string())
                        .or_insert_with(|| DeclVal::String(adapter_id.clone()));

                    work_input.insert("route".to_string(), DeclVal::Object(route_map));
                }
            }
        }

        // 2e. Verify statically evaluable `routes.assertions` and top-level `checks`.
        let mut post_route_env = work_input.clone();
        post_route_env
            .entry("familyId".to_string())
            .or_insert_with(|| DeclVal::String(self.family_id.clone()));
        post_route_env
            .entry("programLineage".to_string())
            .or_insert_with(|| DeclVal::String(lineage_id));
        if let Some(routes) = routes_obj
            && let Some(assertions) = routes.get("assertions").and_then(DeclVal::as_array)
            && !assertions.is_empty()
        {
            run_static_checks(
                &self.resources,
                assertions,
                &post_route_env,
                "routes.assertions",
                state_had_unresolved,
            )?;
        }
        if let Some(checks) = pm.get("checks").and_then(DeclVal::as_array)
            && !checks.is_empty()
        {
            run_static_checks(
                &self.values,
                checks,
                &post_route_env,
                "checks",
                state_had_unresolved,
            )?;
        }

        // ── Stage 3: Compile final BotVM execution program ────────────────────────
        self.build_execution_program(&work_input, opts)
    }
}

const NATIVE_ETH_SENTINEL: &str = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";

fn lookup_nested_str<'a>(map: &'a IndexMap<String, DeclVal>, path: &[&str]) -> Option<&'a str> {
    let mut cur_map = map;
    for (i, part) in path.iter().enumerate() {
        let val = cur_map.get(*part)?;
        if i + 1 == path.len() {
            return val.as_str().filter(|s| !s.is_empty());
        }
        cur_map = val.as_object()?;
    }
    None
}

fn lookup_first_non_empty_str<'a>(
    map: &'a IndexMap<String, DeclVal>,
    paths: &[&[&str]],
) -> Option<&'a str> {
    for path in paths {
        if let Some(v) = lookup_nested_str(map, path) {
            return Some(v);
        }
    }
    None
}

fn deep_merge_decl_object(dst: &mut IndexMap<String, DeclVal>, src: &IndexMap<String, DeclVal>) {
    for (k, v) in src {
        if matches!(v, DeclVal::Undefined) {
            continue;
        }
        if let DeclVal::Object(src_sub) = v
            && let Some(DeclVal::Object(dst_sub)) = dst.get_mut(k)
        {
            deep_merge_decl_object(dst_sub, src_sub);
            continue;
        }
        dst.insert(k.clone(), v.clone());
    }
}

fn is_undefined_coerced_string(
    expr: &DeclVal,
    evaluator: &CompiledDeclarativeValues,
    env: &IndexMap<String, DeclVal>,
) -> bool {
    let Some(m) = expr.as_object() else {
        return false;
    };
    let Some(op) = m.get("op").and_then(DeclVal::as_str) else {
        return false;
    };
    if !matches!(op, "lower" | "string") {
        return false;
    }
    let Some(arg0) = m.get("args").and_then(DeclVal::as_array).and_then(|a| a.first()) else {
        return false;
    };
    matches!(evaluator.evaluate(arg0, env), Ok(DeclVal::Undefined))
}

fn eval_projected_object_fields(
    evaluator: &CompiledDeclarativeValues,
    template: &IndexMap<String, DeclVal>,
    env: &IndexMap<String, DeclVal>,
    existing: Option<&IndexMap<String, DeclVal>>,
    allow_missing_fallback: bool,
    path_prefix: &str,
) -> Result<IndexMap<String, DeclVal>, String> {
    let mut out = IndexMap::new();
    for (k, expr) in template {
        if let Some(sub_obj) = expr.as_object()
            && !sub_obj.contains_key("op")
        {
            let existing_sub = existing.and_then(|m| m.get(k)).and_then(DeclVal::as_object);
            let evaluated_sub = eval_projected_object_fields(
                evaluator,
                sub_obj,
                env,
                existing_sub,
                allow_missing_fallback,
                &format!("{path_prefix}.{k}"),
            )?;
            if !evaluated_sub.is_empty() || existing_sub.is_none() {
                out.insert(k.clone(), DeclVal::Object(evaluated_sub));
            }
            continue;
        }
        match evaluator.evaluate(expr, env) {
            Ok(DeclVal::Undefined) => {}
            Ok(DeclVal::String(ref s))
                if s == "undefined" && is_undefined_coerced_string(expr, evaluator, env) => {}
            Ok(val) => {
                out.insert(k.clone(), val);
            }
            Err(err) => {
                let has_existing_val = existing
                    .and_then(|m| m.get(k))
                    .is_some_and(|v| !matches!(v, DeclVal::Undefined | DeclVal::Null));
                if has_existing_val || allow_missing_fallback {
                    continue;
                }
                return Err(format!("{path_prefix}.{k}: {err}"));
            }
        }
    }
    Ok(out)
}

fn is_rpc_only_op(op: &str) -> bool {
    matches!(
        op,
        "result"
            | "successful"
            | "returned"
            | "code"
            | "shape"
            | "wordSurface"
            | "effects"
            | "tokenDelta"
            | "supplyDelta"
            | "event"
            | "requestFailure"
            | "simulationActor"
            | "programReceipt"
    )
}

fn expr_contains_rpc_op(expr: &DeclVal) -> bool {
    match expr {
        DeclVal::Array(items) => items.iter().any(expr_contains_rpc_op),
        DeclVal::Object(map) => {
            if map
                .get("op")
                .and_then(DeclVal::as_str)
                .is_some_and(is_rpc_only_op)
            {
                return true;
            }
            map.values().any(expr_contains_rpc_op)
        }
        _ => false,
    }
}

fn resolve_decl_ref<'a>(env: &'a IndexMap<String, DeclVal>, raw_ref: &str) -> Option<&'a DeclVal> {
    let body = raw_ref.strip_prefix('$')?;
    let mut parts = body.split('.');
    let root = parts.next()?;
    let mut cur = env.get(root)?;
    if matches!(cur, DeclVal::Undefined) {
        return None;
    }
    for part in parts {
        cur = match cur {
            DeclVal::Object(m) => m.get(part)?,
            DeclVal::Array(a) => a.get(part.parse::<usize>().ok()?)?,
            _ => return None,
        };
        if matches!(cur, DeclVal::Undefined) {
            return None;
        }
    }
    Some(cur)
}

fn expr_depends_on_unresolved_state_or_rpc(
    evaluator: &CompiledDeclarativeValues,
    expr: &DeclVal,
    env: &IndexMap<String, DeclVal>,
    state_had_unresolved: bool,
    depth: usize,
) -> bool {
    if depth > 16 {
        return false;
    }
    match expr {
        DeclVal::String(s) if s.starts_with('$') => {
            let root = s[1..].split('.').next().unwrap_or("");
            let is_dynamic_root = matches!(
                root,
                "state" | "liveState" | "authenticatedEvidence" | "results" | "steps"
            ) || (state_had_unresolved && root == "binding");
            is_dynamic_root && resolve_decl_ref(env, s).is_none()
        }
        DeclVal::Array(items) => items.iter().any(|item| {
            expr_depends_on_unresolved_state_or_rpc(
                evaluator,
                item,
                env,
                state_had_unresolved,
                depth + 1,
            )
        }),
        DeclVal::Object(map) => {
            if let Some(op) = map.get("op").and_then(DeclVal::as_str) {
                if is_rpc_only_op(op) {
                    return true;
                }
                if op == "expression"
                    && let Some(name) = map
                        .get("args")
                        .and_then(DeclVal::as_array)
                        .and_then(|a| a.first())
                        .and_then(DeclVal::as_str)
                    && let Some(named_expr) = evaluator.doc.expressions.get(name)
                    && expr_depends_on_unresolved_state_or_rpc(
                        evaluator,
                        named_expr,
                        env,
                        state_had_unresolved,
                        depth + 1,
                    )
                {
                    return true;
                }
            }
            map.values().any(|v| {
                expr_depends_on_unresolved_state_or_rpc(
                    evaluator,
                    v,
                    env,
                    state_had_unresolved,
                    depth + 1,
                )
            })
        }
        _ => false,
    }
}

fn run_static_checks(
    evaluator: &CompiledDeclarativeValues,
    checks: &[DeclVal],
    env: &IndexMap<String, DeclVal>,
    stage_label: &str,
    state_had_unresolved: bool,
) -> Result<(), String> {
    let all_simple_asserts = checks.iter().all(|stmt| {
        stmt.as_object().is_some_and(|m| {
            m.contains_key("assert")
                && m.keys()
                    .all(|k| matches!(k.as_str(), "assert" | "error" | "when"))
        })
    });
    if !all_simple_asserts {
        let touches_unresolved = checks.iter().any(|stmt| {
            expr_depends_on_unresolved_state_or_rpc(evaluator, stmt, env, state_had_unresolved, 0)
        });
        return match evaluator.run(checks, env) {
            Ok(_) => Ok(()),
            Err(_) if touches_unresolved => Ok(()),
            Err(e) => Err(format!("{stage_label}: {e}")),
        };
    }

    for stmt in checks {
        let Some(m) = stmt.as_object() else {
            continue;
        };
        if let Some(when_expr) = m.get("when") {
            if expr_depends_on_unresolved_state_or_rpc(
                evaluator,
                when_expr,
                env,
                state_had_unresolved,
                0,
            ) {
                continue;
            }
            match evaluator.evaluate(when_expr, env) {
                Ok(v) if !v.is_truthy() => continue,
                Ok(_) => {}
                Err(e) => return Err(format!("{stage_label}.when: {e}")),
            }
        }
        let assert_expr = m.get("assert").unwrap_or(&DeclVal::Undefined);
        let unresolved_state = expr_depends_on_unresolved_state_or_rpc(
            evaluator,
            assert_expr,
            env,
            state_had_unresolved,
            0,
        );
        match evaluator.evaluate(assert_expr, env) {
            Ok(v) if v.is_truthy() => {}
            Ok(_) => {
                if unresolved_state {
                    continue;
                }
                let msg = m
                    .get("error")
                    .and_then(|e_expr| evaluator.evaluate(e_expr, env).ok())
                    .map(|v| v.js_to_string())
                    .filter(|s| !s.is_empty() && s != "undefined")
                    .unwrap_or_else(|| format!("{stage_label} assertion failed"));
                return Err(msg);
            }
            Err(eval_err) => {
                if unresolved_state {
                    continue;
                }
                return Err(format!("{stage_label}: {eval_err}"));
            }
        }
    }
    Ok(())
}

fn is_native_sentinel_addr(addr: &str) -> bool {
    addr.eq_ignore_ascii_case(ZERO_ADDRESS) || addr.eq_ignore_ascii_case(NATIVE_ETH_SENTINEL)
}

fn is_weth_addr(addr: &str) -> bool {
    addr.eq_ignore_ascii_case(WETH_MAINNET)
}

fn direction_side_matches(
    wanted: Option<&str>,
    dir_val: &DeclVal,
    asset_kind: Option<&str>,
    allow_native_weth_bridge: bool,
) -> bool {
    if matches!(dir_val, DeclVal::Null | DeclVal::Undefined) {
        return wanted.is_none_or(|w| w.is_empty() || w.eq_ignore_ascii_case(ZERO_ADDRESS));
    }
    let Some(d_addr) = dir_val.as_str() else {
        return false;
    };
    let Some(w_addr) = wanted.filter(|s| !s.is_empty()) else {
        return false;
    };
    if d_addr.eq_ignore_ascii_case(w_addr) {
        return true;
    }
    if is_native_sentinel_addr(d_addr) && is_native_sentinel_addr(w_addr) {
        return true;
    }
    if asset_kind == Some("native")
        && (is_native_sentinel_addr(w_addr) || is_weth_addr(w_addr))
        && (is_native_sentinel_addr(d_addr) || is_weth_addr(d_addr))
    {
        return true;
    }
    if allow_native_weth_bridge
        && ((is_native_sentinel_addr(w_addr) && is_weth_addr(d_addr))
            || (is_weth_addr(w_addr) && is_native_sentinel_addr(d_addr)))
    {
        return true;
    }
    false
}

fn is_delimited_program_suffix_match(candidate: &str, target: &str) -> bool {
    !target.is_empty()
        && candidate
            .strip_suffix(target)
            .is_some_and(|head| head.ends_with('/') || head.ends_with(':'))
}

fn program_matches_direction_suffix(prog: &LoadedSelectorProgram, pref_id: &str) -> bool {
    let Some(dirs) = prog
        .raw
        .as_object()
        .and_then(|m| m.get("routes"))
        .and_then(DeclVal::as_object)
        .and_then(|r| r.get("directions"))
        .and_then(DeclVal::as_array)
    else {
        return false;
    };
    dirs.iter().any(|dir| {
        dir.as_object()
            .and_then(|dm| dm.get("id"))
            .and_then(DeclVal::as_str)
            .is_some_and(|dir_id| {
                dir_id == pref_id
                    || is_delimited_program_suffix_match(pref_id, dir_id)
                    || pref_id
                        .strip_suffix(dir_id)
                        .is_some_and(|head| head.ends_with('-'))
            })
    })
}

fn extract_bps_from_program_id(id_low: &str) -> Option<u64> {
    let bytes = id_low.as_bytes();
    let mut start = 0usize;
    while let Some(rel) = id_low[start..].find("bps") {
        let pos = start + rel;
        let mut digit_start = pos;
        while digit_start > 0 && bytes[digit_start - 1].is_ascii_digit() {
            digit_start -= 1;
        }
        if digit_start < pos
            && (digit_start == 0 || !bytes[digit_start - 1].is_ascii_alphanumeric())
            && let Ok(v) = id_low[digit_start..pos].parse::<u64>()
        {
            return Some(v);
        }
        start = pos + 3;
    }
    None
}

fn parse_static_u64_decl(val: &DeclVal) -> Option<u64> {
    match val {
        DeclVal::Number(n) if n.is_finite() && n.fract() == 0.0 && *n >= 0.0 => Some(*n as u64),
        DeclVal::BigInt(bi) => bi.to_string().parse::<u64>().ok(),
        DeclVal::String(s) => s.trim().parse::<u64>().ok(),
        DeclVal::Object(m) if m.get("op").and_then(DeclVal::as_str) == Some("uint") => m
            .get("args")
            .and_then(DeclVal::as_array)
            .and_then(|a| a.first())
            .and_then(parse_static_u64_decl),
        _ => None,
    }
}

fn extract_program_descriptor_hints(prog: &LoadedSelectorProgram) -> (Option<&str>, Option<u64>) {
    let Some(pm) = prog.raw.as_object() else {
        return (None, None);
    };
    let Some(desc) = pm
        .get("projection")
        .or_else(|| pm.get("binding"))
        .and_then(DeclVal::as_object)
        .and_then(|b| b.get("descriptor"))
        .and_then(DeclVal::as_object)
    else {
        return (None, None);
    };
    let qm_kind = desc
        .get("quoteModel")
        .and_then(DeclVal::as_object)
        .and_then(|q| q.get("kind"))
        .and_then(DeclVal::as_str);
    let fee_bps = desc
        .get("feeRule")
        .and_then(DeclVal::as_object)
        .and_then(|f| f.get("feeBps"))
        .and_then(parse_static_u64_decl)
        .or_else(|| desc.get("feeBps").and_then(parse_static_u64_decl));
    (qm_kind, fee_bps)
}

fn unbound_trial_priority(prog: &LoadedSelectorProgram) -> (u8, u64) {
    let id_low = prog.program_id.to_ascii_lowercase();
    let (qm_kind, desc_bps) = extract_program_descriptor_hints(prog);

    // Never place Solidly/stable variants first during unbound trial ordering.
    if id_low.contains("solidly")
        || id_low.contains("stable")
        || qm_kind.is_some_and(|k| {
            let kl = k.to_ascii_lowercase();
            kl.contains("solidly") || kl.contains("stable")
        })
    {
        return (90, 0);
    }

    let eff_bps = extract_bps_from_program_id(&id_low).or(desc_bps);
    if id_low == "v2-swap"
        || id_low.ends_with("/v2-swap")
        || id_low.ends_with(":v2-swap")
        || eff_bps == Some(30)
    {
        return (10, 0);
    }
    if id_low == "default"
        || id_low.ends_with("-default")
        || id_low.ends_with("/default")
        || id_low.ends_with(":default")
        || id_low.contains("default")
    {
        return (10, 1);
    }

    if let Some(bps) = eff_bps {
        return match bps {
            25 => (20, 1),
            20 => (20, 2),
            40 => (20, 3),
            50 => (20, 4),
            b if b < 100 => (20, 10 + b),
            b if b <= 500 => (30, b),
            b => (35, b),
        };
    }

    (50, 0)
}

/// Deterministic multi-variant execution program trial ordering for a selector-native family:
/// 1. Priority 1: Exact `prog.program_key == preferred_program_key` (`parameters:<sha256>`).
/// 2. Priority 2: `prog.program_id == preferred_program_id` (exact first, then namespace/direction suffix).
/// 3. Priority 3 (unbound trial order): Standard constant-product (`v2-swap` / `30bps` / `default`) first,
///    then `25bps / 20bps / 40bps / 50bps`, then `100bps..500bps`, then remaining programs sorted
///    deterministically by `program_id`, with `solidly` / `stable` variants strictly last.
pub fn order_execution_programs_for_trial<'a>(
    family: &'a SelectorNativeFamilyBundle,
    preferred_program_key: Option<&str>,
    preferred_program_id: Option<&str>,
) -> Vec<&'a LoadedSelectorProgram> {
    let pref_key = preferred_program_key
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let pref_id = preferred_program_id
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let mut progs = family.execution_programs();
    progs.sort_by(|a, b| {
        let key_of = |p: &'a LoadedSelectorProgram| {
            let pref_tier: u8 = if pref_key.is_some_and(|pk| p.program_key == pk) {
                0
            } else if pref_key.is_some_and(|pk| p.program_key.eq_ignore_ascii_case(pk)) {
                1
            } else if pref_id.is_some_and(|pid| p.program_id == pid) {
                2
            } else if pref_id.is_some_and(|pid| {
                is_delimited_program_suffix_match(pid, &p.program_id)
                    || is_delimited_program_suffix_match(&p.program_id, pid)
            }) {
                3
            } else if pref_id.is_some_and(|pid| program_matches_direction_suffix(p, pid)) {
                4
            } else {
                5
            };
            let (trial_bucket, trial_sub) = unbound_trial_priority(p);
            (
                pref_tier,
                trial_bucket,
                trial_sub,
                p.program_id.as_str(),
                p.program_key.as_str(),
            )
        };
        key_of(a).cmp(&key_of(b))
    });
    progs
}

// ─── REVM Execution Engine + Witness Inspector + ExecFact Classification ───

/// Pinned block context for deterministic offline REVM execution.
#[derive(Debug, Clone)]
pub struct RevmBlockContext {
    pub number: u64,
    pub timestamp: u64,
    pub gas_limit: u64,
    pub basefee: u64,
    pub coinbase: Address,
    pub prevrandao: B256,
    pub spec_id: SpecId,
}

impl RevmBlockContext {
    pub fn mainnet_spec_for_timestamp(timestamp: u64) -> SpecId {
        if timestamp >= 1_764_798_551 {
            SpecId::OSAKA
        } else {
            SpecId::PRAGUE
        }
    }

    pub fn to_block_env(&self) -> BlockEnv {
        BlockEnv {
            number: U256::from(self.number),
            beneficiary: self.coinbase,
            timestamp: U256::from(self.timestamp),
            gas_limit: self.gas_limit,
            basefee: self.basefee,
            difficulty: U256::ZERO,
            prevrandao: Some(self.prevrandao),
            blob_excess_gas_and_price: Some(
                revm::context_interface::block::BlobExcessGasAndPrice::new(
                    0,
                    revm::primitives::eip4844::BLOB_BASE_FEE_UPDATE_FRACTION_PRAGUE,
                ),
            ),
            slot_num: 0,
        }
    }
}

/// REVM inspector capturing all touched accounts and storage slots read/written (`SLOAD`/`SSTORE`)
/// for R-05 `ExecFact::VerifiedRevert` witness eligibility & ERC20 balance-slot discovery.
#[derive(Debug, Default)]
pub struct RevmWitnessInspector {
    pub touched_accounts: BTreeSet<Address>,
    pub read_slots: BTreeSet<(Address, B256)>,
    pub written_slots: BTreeSet<(Address, B256)>,
}

impl<CTX, INTR: InterpreterTypes> Inspector<CTX, INTR> for RevmWitnessInspector {
    fn step(&mut self, interp: &mut Interpreter<INTR>, _context: &mut CTX) {
        let op = interp.bytecode.opcode();
        // 0x54 = SLOAD, 0x55 = SSTORE
        if (op == 0x54 || op == 0x55)
            && let Some(slot_u256) = interp.stack.data().last().copied()
        {
            let target = interp.input.target_address();
            let slot = B256::from(slot_u256.to_be_bytes::<32>());
            self.touched_accounts.insert(target);
            if op == 0x54 {
                self.read_slots.insert((target, slot));
            } else {
                self.written_slots.insert((target, slot));
            }
        }
    }

    fn call(
        &mut self,
        _context: &mut CTX,
        inputs: &mut revm::interpreter::CallInputs,
    ) -> Option<revm::interpreter::CallOutcome> {
        self.touched_accounts.insert(inputs.target_address);
        self.touched_accounts.insert(inputs.bytecode_address);
        None
    }
}

/// Outcome of a single REVM call with timing (via `RuntimeClock`) and `ExecFact` classification.
#[derive(Debug, Clone)]
pub struct RevmCallOutcome {
    pub success: bool,
    pub return_data: Vec<u8>,
    pub gas_used: u64,
    pub gas_limit: u64,
    pub touched_accounts: Vec<Address>,
    pub witnessed_slots: Vec<(Address, B256)>,
    pub exec_fact: ExecFact,
    pub executed_at_ms: u64,
}

/// Decode standard Solidity revert bytes (`Error(string)`, `Panic(uint256)`, custom selector, or empty).
pub fn decode_revert_reason(data: &[u8]) -> String {
    if data.is_empty() {
        return "empty revert".to_string();
    }
    if data.len() >= 68 && data[..4] == [0x08, 0xc3, 0x79, 0xa0] {
        // Error(string)
        let offset = U256::from_be_slice(&data[4..36]);
        if let Ok(off) = usize::try_from(offset)
            && 4 + off + 32 <= data.len()
        {
            let len_u = U256::from_be_slice(&data[4 + off..4 + off + 32]);
            if let Ok(len) = usize::try_from(len_u)
                && 4 + off + 32 + len <= data.len()
                && let Ok(s) = std::str::from_utf8(&data[4 + off + 32..4 + off + 32 + len])
            {
                return format!("Error({s})");
            }
        }
    }
    if data.len() >= 36 && data[..4] == [0x4e, 0x48, 0x7b, 0x71] {
        // Panic(uint256)
        let code = U256::from_be_slice(&data[4..36]);
        return format!("Panic(0x{code:x})");
    }
    if data.len() >= 4 {
        return format!("0x{}", hex::encode(&data[..4]));
    }
    format!("0x{}", hex::encode(data))
}

/// Execute a single REVM call on `db` with witness inspection and classify into [`ExecFact`].
#[allow(clippy::too_many_arguments)]
pub fn execute_revm_call<DB>(
    db: DB,
    block: &RevmBlockContext,
    caller: Address,
    to: Address,
    calldata: &[u8],
    value: U256,
    gas_limit: u64,
    amount_in_wei: U256,
    clock: &dyn RuntimeClock,
) -> RevmCallOutcome
where
    DB: Database,
    DB::Error: std::fmt::Debug,
{
    let executed_at_ms = clock.now_unix_ms();
    let mut inspector = RevmWitnessInspector::default();
    inspector.touched_accounts.insert(to);

    let ctx = Context::mainnet()
        .with_db(db)
        .modify_cfg_chained(|cfg| {
            cfg.chain_id = 1;
            cfg.spec = block.spec_id;
            cfg.disable_balance_check = true;
            cfg.disable_base_fee = true;
            cfg.disable_eip3607 = true;
            cfg.disable_nonce_check = true;
            cfg.disable_block_gas_limit = true;
        })
        .with_block(block.to_block_env());

    let mut evm = ctx.build_mainnet_with_inspector(&mut inspector);
    let tx = TxEnv::builder()
        .caller(caller)
        .kind(TxKind::Call(to))
        .data(Bytes::copy_from_slice(calldata))
        .value(value)
        .gas_limit(gas_limit)
        .gas_price(0)
        .build_fill();

    let res = evm.inspect_tx(tx);
    drop(evm);

    let touched_accounts: Vec<Address> = inspector.touched_accounts.into_iter().collect();
    let mut witnessed_slots: Vec<(Address, B256)> = inspector.read_slots.into_iter().collect();
    for s in inspector.written_slots {
        if !witnessed_slots.contains(&s) {
            witnessed_slots.push(s);
        }
    }

    match res {
        Ok(res_and_state) => {
            let gas_used = res_and_state.result.tx_gas_used();
            match res_and_state.result {
                ExecutionResult::Success { output, .. } => {
                    let return_data = match output {
                        Output::Call(b) => b.to_vec(),
                        Output::Create(b, _) => b.to_vec(),
                    };
                    let gross = if return_data.len() >= 32 {
                        U256::from_be_slice(&return_data[..32])
                    } else {
                        U256::ZERO
                    };
                    let exec_fact = ExecFact::classify_revm_outcome(RevmOutcomeInput::Success {
                        gross_profit_wei: gross,
                        amount_in_wei,
                        gas_used,
                        zero_out: gross.is_zero(),
                        pre_profit_token_balance: None,
                    });
                    RevmCallOutcome {
                        success: true,
                        return_data,
                        gas_used,
                        gas_limit,
                        touched_accounts,
                        witnessed_slots,
                        exec_fact,
                        executed_at_ms,
                    }
                }
                ExecutionResult::Revert { output, .. } => {
                    let return_data = output.to_vec();
                    let reason = decode_revert_reason(&return_data);
                    let near_gas_cap =
                        gas_limit > NEAR_GAS_CAP_MARGIN && gas_used >= gas_limit - NEAR_GAS_CAP_MARGIN;
                    let exec_fact = ExecFact::classify_revm_outcome(RevmOutcomeInput::Revert {
                        reason,
                        revert_witness_eligible: !witnessed_slots.is_empty(),
                        near_gas_cap,
                        unwitnessed_account_read: false,
                        touched_accounts: touched_accounts.clone(),
                        witnessed_slots: witnessed_slots.clone(),
                    });
                    RevmCallOutcome {
                        success: false,
                        return_data,
                        gas_used,
                        gas_limit,
                        touched_accounts,
                        witnessed_slots,
                        exec_fact,
                        executed_at_ms,
                    }
                }
                ExecutionResult::Halt { reason, .. } => {
                    let code = format!("{reason:?}");
                    let exec_fact = ExecFact::classify_revm_outcome(RevmOutcomeInput::Halt {
                        code: code.clone(),
                        message: format!("EVM halt: {code}"),
                    });
                    RevmCallOutcome {
                        success: false,
                        return_data: Vec::new(),
                        gas_used,
                        gas_limit,
                        touched_accounts,
                        witnessed_slots,
                        exec_fact,
                        executed_at_ms,
                    }
                }
            }
        }
        Err(err) => {
            let msg = format!("{err:?}");
            let exec_fact = ExecFact::classify_revm_outcome(RevmOutcomeInput::InfraError {
                stage: "revm_tx".to_string(),
                code: "EVM_ERROR".to_string(),
                message: msg,
            });
            RevmCallOutcome {
                success: false,
                return_data: Vec::new(),
                gas_used: 0,
                gas_limit,
                touched_accounts,
                witnessed_slots,
                exec_fact,
                executed_at_ms,
            }
        }
    }
}

/// Read ERC20 `balanceOf(holder)` via REVM, returning `U256`.
pub fn read_erc20_balance_revm<DB>(
    db: &DB,
    block: &RevmBlockContext,
    token: Address,
    holder: Address,
    clock: &dyn RuntimeClock,
) -> Result<U256, String>
where
    DB: DatabaseRef,
    DB::Error: std::fmt::Debug,
{
    let cd = hex_to_bytes_strict(&fast_balance_of_calldata(&format!("{holder:#x}"))?)?;
    let outcome = execute_revm_call(
        CacheDB::new(db),
        block,
        Address::ZERO,
        token,
        &cd,
        U256::ZERO,
        250_000,
        U256::ZERO,
        clock,
    );
    if !outcome.success || outcome.return_data.len() < 32 {
        return Err(format!(
            "balanceOf({holder:#x}) on {token:#x} failed: {:?}",
            outcome.exec_fact
        ));
    }
    Ok(U256::from_be_slice(&outcome.return_data[..32]))
}

/// Automatically discover the exact storage slot backing `ERC20.balanceOf(holder)` on any mainnet
/// token (standard, proxy, Vyper, USDC, USDT, WETH) by inspecting `SLOAD`s and verifying one write.
pub fn discover_erc20_balance_slot<DB>(
    db: &DB,
    block: &RevmBlockContext,
    token: Address,
    holder: Address,
    clock: &dyn RuntimeClock,
) -> Option<(Address, U256)>
where
    DB: DatabaseRef,
    DB::Error: std::fmt::Debug,
{
    let cd = hex_to_bytes_strict(&fast_balance_of_calldata(&format!("{holder:#x}")).ok()?).ok()?;
    let probe = execute_revm_call(
        CacheDB::new(db),
        block,
        Address::ZERO,
        token,
        &cd,
        U256::ZERO,
        250_000,
        U256::ZERO,
        clock,
    );
    if !probe.success || probe.return_data.len() < 32 {
        return None;
    }
    let sentinel = U256::from(0x1234_5678_9abc_def0_u64);
    for (slot_addr, slot_b256) in &probe.witnessed_slots {
        let slot_u256 = U256::from_be_bytes(slot_b256.0);
        let mut overlay = CacheDB::new(db);
        if overlay
            .insert_account_storage(*slot_addr, slot_u256, sentinel)
            .is_err()
        {
            continue;
        }
        let check = execute_revm_call(
            overlay,
            block,
            Address::ZERO,
            token,
            &cd,
            U256::ZERO,
            250_000,
            U256::ZERO,
            clock,
        );
        if check.success
            && check.return_data.len() >= 32
            && U256::from_be_slice(&check.return_data[..32]) == sentinel
        {
            return Some((*slot_addr, slot_u256));
        }
    }
    None
}

/// Outcome of a single-leg BotVM `execSubscript(...)` quote simulation via `revm`.
#[derive(Debug, Clone)]
pub struct SingleLegQuoteOutcome {
    pub amount_in: U256,
    pub amount_out: Option<U256>,
    /// Actual `token_in` debited from `executor` (`pre_in.saturating_sub(post_in)`) measured on
    /// post-commit EVM state (ERC-20 `balanceOf` or native ETH) to enforce `<99%` partial-fill rejection.
    pub amount_spent: Option<U256>,
    pub gas_used: u64,
    pub exec_fact: ExecFact,
    pub executed_at_ms: u64,
}

/// Execute a single-leg declarative BotVM `execSubscript(bytes)` quote on `revm` against any
/// `DatabaseRef`, seeding `executor` with `amount_in` of `token_in` (ERC20 slot override or
/// native ETH balance), committing the transaction state, and measuring exact `token_out` delta!
#[allow(clippy::too_many_arguments)]
pub fn quote_single_leg_botvm_revm<DB>(
    db: &DB,
    block: &RevmBlockContext,
    executor: Address,
    token_in: Address,
    token_out: Address,
    amount_in: U256,
    subscript_calldata: &[u8],
    gas_limit: Option<u64>,
    clock: &dyn RuntimeClock,
) -> Result<SingleLegQuoteOutcome, String>
where
    DB: DatabaseRef,
    DB::Error: std::fmt::Debug,
{
    quote_single_leg_botvm_revm_with_slot(
        db,
        block,
        executor,
        token_in,
        token_out,
        amount_in,
        subscript_calldata,
        gas_limit,
        clock,
        None,
    )
}

/// Variant of [`quote_single_leg_botvm_revm`] accepting an optional pre-discovered immutable
/// `(slot_addr, slot_key)` backing `token_in.balanceOf(executor)` so hot/cold-start quoting
/// avoids repeating 2-5 REVM slot-discovery probes per edge for WETH/USDC/USDT/etc.
#[allow(clippy::too_many_arguments)]
pub fn quote_single_leg_botvm_revm_with_slot<DB>(
    db: &DB,
    block: &RevmBlockContext,
    executor: Address,
    token_in: Address,
    token_out: Address,
    amount_in: U256,
    subscript_calldata: &[u8],
    gas_limit: Option<u64>,
    clock: &dyn RuntimeClock,
    prediscovered_token_in_slot: Option<(Address, U256)>,
) -> Result<SingleLegQuoteOutcome, String>
where
    DB: DatabaseRef,
    DB::Error: std::fmt::Debug,
{
    let executed_at_ms = clock.now_unix_ms();
    let gas_cap = gas_limit.unwrap_or(DEFAULT_STARTUP_BATCH_ITEM_GAS_CAP);
    let mut overlay = CacheDB::new(db);
    let zero_addr: Address = ZERO_ADDRESS
        .parse()
        .map_err(|e| format!("zero address: {e}"))?;

    // Seed executor balance with `amount_in` of `token_in`.
    // P1-01: NEVER mask ERC-20 `balanceOf` REVM read errors as 0 or prior balance!
    let pre_out: U256 = if token_out == zero_addr {
        overlay
            .basic(executor)
            .map_err(|e| format!("db basic: {e:?}"))?
            .map(|info| info.balance)
            .unwrap_or(U256::ZERO)
    } else {
        read_erc20_balance_revm(db, block, token_out, executor, clock)
            .map_err(|e| format!("IndeterminateBalanceRead(pre_out): {e}"))?
    };

    let pre_in: U256 = if token_in == zero_addr {
        let mut info = overlay
            .basic(executor)
            .map_err(|e| format!("db basic: {e:?}"))?
            .unwrap_or_default();
        info.balance = info.balance.saturating_add(amount_in);
        let seeded = info.balance;
        overlay.insert_account_info(executor, info);
        seeded
    } else if let Some((slot_addr, slot_key)) = prediscovered_token_in_slot
        .or_else(|| discover_erc20_balance_slot(db, block, token_in, executor, clock))
    {
        let cur_bal = read_erc20_balance_revm(db, block, token_in, executor, clock)
            .map_err(|e| format!("IndeterminateBalanceRead(pre_in): {e}"))?;
        let seeded = cur_bal.saturating_add(amount_in);
        overlay
            .insert_account_storage(slot_addr, slot_key, seeded)
            .map_err(|e| format!("insert storage: {e:?}"))?;
        seeded
    } else {
        return Ok(SingleLegQuoteOutcome {
            amount_in,
            amount_out: None,
            amount_spent: None,
            gas_used: 0,
            exec_fact: ExecFact::InfraError {
                stage: "balance_slot_discovery".to_string(),
                code: "SLOT_NOT_FOUND".to_string(),
                message: format!("could not discover balanceOf slot for {token_in:#x}"),
            },
            executed_at_ms,
        });
    };

    let mut inspector = RevmWitnessInspector::default();
    inspector.touched_accounts.insert(executor);

    let ctx = Context::mainnet()
        .with_db(&mut overlay)
        .modify_cfg_chained(|cfg| {
            cfg.chain_id = 1;
            cfg.spec = block.spec_id;
            cfg.disable_balance_check = true;
            cfg.disable_base_fee = true;
            cfg.disable_eip3607 = true;
            cfg.disable_nonce_check = true;
            cfg.disable_block_gas_limit = true;
        })
        .with_block(block.to_block_env());

    let mut evm = ctx.build_mainnet_with_inspector(&mut inspector);
    let tx = TxEnv::builder()
        .caller(executor)
        .kind(TxKind::Call(executor))
        .data(Bytes::copy_from_slice(subscript_calldata))
        .value(U256::ZERO)
        .gas_limit(gas_cap)
        .gas_price(0)
        .build_fill();

    let res = evm.inspect_tx_commit(tx);
    drop(evm);

    let touched_accounts: Vec<Address> = inspector.touched_accounts.into_iter().collect();
    let mut witnessed_slots: Vec<(Address, B256)> = inspector.read_slots.into_iter().collect();
    for s in inspector.written_slots {
        if !witnessed_slots.contains(&s) {
            witnessed_slots.push(s);
        }
    }

    match res {
        Ok(exec_res) => {
            let gas_used = exec_res.tx_gas_used();
            match exec_res {
                ExecutionResult::Success { .. } => {
                    // P1-01: Propagate explicit `IndeterminateBalanceRead` on post-swap
                    // `balanceOf` read failure instead of silently substituting `pre_out`/`pre_in`.
                    let post_out = if token_out == zero_addr {
                        overlay
                            .basic(executor)
                            .map_err(|e| format!("db basic: {e:?}"))?
                            .map(|info| info.balance)
                            .unwrap_or(U256::ZERO)
                    } else {
                        read_erc20_balance_revm(&overlay, block, token_out, executor, clock)
                            .map_err(|e| format!("IndeterminateBalanceRead(post_out): {e}"))?
                    };
                    let post_in = if token_in == zero_addr {
                        overlay
                            .basic(executor)
                            .map_err(|e| format!("db basic: {e:?}"))?
                            .map(|info| info.balance)
                            .unwrap_or(U256::ZERO)
                    } else {
                        read_erc20_balance_revm(&overlay, block, token_in, executor, clock)
                            .map_err(|e| format!("IndeterminateBalanceRead(post_in): {e}"))?
                    };
                    let delta = post_out.saturating_sub(pre_out);
                    let spent = pre_in.saturating_sub(post_in);
                    let exec_fact = ExecFact::classify_revm_outcome(RevmOutcomeInput::Success {
                        gross_profit_wei: delta,
                        amount_in_wei: amount_in,
                        gas_used,
                        zero_out: delta.is_zero(),
                        pre_profit_token_balance: Some(pre_out),
                    });
                    Ok(SingleLegQuoteOutcome {
                        amount_in,
                        amount_out: Some(delta),
                        amount_spent: Some(spent),
                        gas_used,
                        exec_fact,
                        executed_at_ms,
                    })
                }
                ExecutionResult::Revert { output, .. } => {
                    let reason = decode_revert_reason(&output);
                    let near_gas_cap =
                        gas_cap > NEAR_GAS_CAP_MARGIN && gas_used >= gas_cap - NEAR_GAS_CAP_MARGIN;
                    let exec_fact = ExecFact::classify_revm_outcome(RevmOutcomeInput::Revert {
                        reason,
                        revert_witness_eligible: !witnessed_slots.is_empty(),
                        near_gas_cap,
                        unwitnessed_account_read: false,
                        touched_accounts,
                        witnessed_slots,
                    });
                    Ok(SingleLegQuoteOutcome {
                        amount_in,
                        amount_out: None,
                        amount_spent: None,
                        gas_used,
                        exec_fact,
                        executed_at_ms,
                    })
                }
                ExecutionResult::Halt { reason, .. } => {
                    let code = format!("{reason:?}");
                    let exec_fact = ExecFact::classify_revm_outcome(RevmOutcomeInput::Halt {
                        code: code.clone(),
                        message: format!("EVM halt: {code}"),
                    });
                    Ok(SingleLegQuoteOutcome {
                        amount_in,
                        amount_out: None,
                        amount_spent: None,
                        gas_used,
                        exec_fact,
                        executed_at_ms,
                    })
                }
            }
        }
        Err(err) => Ok(SingleLegQuoteOutcome {
            amount_in,
            amount_out: None,
            amount_spent: None,
            gas_used: 0,
            exec_fact: ExecFact::classify_revm_outcome(RevmOutcomeInput::InfraError {
                stage: "botvm_revm".to_string(),
                code: "EVM_ERROR".to_string(),
                message: format!("{err:?}"),
            }),
            executed_at_ms,
        }),
    }
}

/// Format an address string into EIP-55 checksum form.
pub fn normalize_checksum_address(raw: &str) -> Result<String, String> {
    checksum_address(raw)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::definition::{SelectorFamilyDomain, SelectorNativeCatalog};
    use alloy_primitives::keccak256;

    const RELEASE_SELECTOR_NATIVE_ROOT: &str =
        "/opt/mev-cloud/work/releases/c15.3-100b-single-titan/venues/selector-native";
    const TEST_EXECUTOR: &str = "0x1111111111111111111111111111111111111111";
    const TEST_USDC: &str = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
    const TEST_DAI: &str = "0x6B175474E89094C44Da98b954EedeAC495271d0F";
    const TEST_WETH: &str = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2";
    const TEST_UNIV2_POOL: &str = "0xB4e16d0168e52d35CaCD2c6185b44281Ec28C9Dc";
    const TEST_UNIV3_POOL: &str = "0x88e6A0c2dDD26FEEb64F039a2c41296FcB3f5640";
    const TEST_BALANCER_VAULT: &str = "0xBA12222222228d8Ba445958a75a0704d566BF2C8";
    const TEST_EKUBO_ROUTER: &str = "0xd26f20001a72a18c002b00e6710000d68700ce00";
    const TEST_CURVE_ROUTER_NG: &str = "0x45312ea0eff7e09c83cbe249fa1d7598c4c8cd4e";
    const TEST_UNIV4_MANAGER: &str = "0x000000000004444c5dc75cB358380D2e3dE08A90";
    const TEST_BLOCK_HASH: &str =
        "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

    fn make_base_input(
        target: &str,
        token_in: &str,
        token_out: &str,
        extra_desc: Vec<(&str, DeclVal)>,
    ) -> IndexMap<String, DeclVal> {
        let mut route = IndexMap::new();
        route.insert("tokenIn".to_string(), DeclVal::String(token_in.to_string()));
        route.insert(
            "tokenOut".to_string(),
            DeclVal::String(token_out.to_string()),
        );
        route.insert("target".to_string(), DeclVal::String(target.to_string()));

        let mut descriptor = IndexMap::new();
        for (k, v) in extra_desc {
            descriptor.insert(k.to_string(), v);
        }

        let mut source = IndexMap::new();
        source.insert("number".to_string(), DeclVal::Number(22_000_000.0));
        source.insert("generation".to_string(), DeclVal::Number(1.0));
        source.insert(
            "hash".to_string(),
            DeclVal::String(TEST_BLOCK_HASH.to_string()),
        );

        let mut context = IndexMap::new();
        context.insert(
            "blockNumber".to_string(),
            DeclVal::BigInt(BigInt::from(22_000_000u64)),
        );
        context.insert("chainId".to_string(), DeclVal::BigInt(BigInt::from(1u64)));

        let mut input = IndexMap::new();
        input.insert(
            "executor".to_string(),
            DeclVal::String(TEST_EXECUTOR.to_string()),
        );
        input.insert(
            "recipient".to_string(),
            DeclVal::String(TEST_EXECUTOR.to_string()),
        );
        input.insert("target".to_string(), DeclVal::String(target.to_string()));
        input.insert(
            "minAmountOut".to_string(),
            DeclVal::BigInt(BigInt::from(1u8)),
        );
        input.insert("externalRecipient".to_string(), DeclVal::Bool(false));
        input.insert("directSettlement".to_string(), DeclVal::Bool(false));
        input.insert("deferredSettlement".to_string(), DeclVal::Bool(false));
        input.insert("settlementRequested".to_string(), DeclVal::Bool(false));
        input.insert("route".to_string(), DeclVal::Object(route));
        input.insert("descriptor".to_string(), DeclVal::Object(descriptor));
        input.insert("source".to_string(), DeclVal::Object(source));
        input.insert("context".to_string(), DeclVal::Object(context));
        input
    }

    fn build_valid_curve_router_ng_hook_data(
        token_in: &str,
        mid_token: &str,
        token_out: &str,
    ) -> (String, String) {
        // 41 words = 1312 bytes = 2624 hex chars -> "0x" + 2624 = length 2626.
        // Words 0..11 = _route[11]: [token_in, pool1, mid_token, pool2, token_out, 0, ...]
        // Words 11..36 = _swap_params[5][5] (zeros)
        // Words 36..41 = _pools[5] (cleanly padded zero addresses)
        let mut raw = vec![0u8; 41 * 32];
        let write_addr_word = |buf: &mut [u8], word_idx: usize, hex_addr: &str| {
            let addr_bytes = hex::decode(hex_addr.trim_start_matches("0x")).expect("addr hex");
            assert_eq!(addr_bytes.len(), 20);
            let off = word_idx * 32 + 12;
            buf[off..off + 20].copy_from_slice(&addr_bytes);
        };
        write_addr_word(&mut raw, 0, token_in);
        write_addr_word(&mut raw, 1, "0x2222222222222222222222222222222222222222");
        write_addr_word(&mut raw, 2, mid_token);
        write_addr_word(&mut raw, 3, "0x3333333333333333333333333333333333333333");
        write_addr_word(&mut raw, 4, token_out);
        let pool_id = format!("0x{}", hex::encode(keccak256(&raw)));
        let hook_data = format!("0x{}", hex::encode(&raw));
        assert_eq!(hook_data.len(), 2626);
        (hook_data, pool_id)
    }

    #[test]
    fn order_execution_programs_for_trial_priorities_and_unbound_v2_order() {
        let catalog = SelectorNativeCatalog::load_from_dir(RELEASE_SELECTOR_NATIVE_ROOT)
            .expect("load selector-native catalog");

        let fam_v2 = catalog
            .families
            .get("0x022c0d9f")
            .expect("0x022c0d9f family present");

        // Unbound (None, None): v2-swap (30bps) FIRST, 25bps -> 40bps -> 50bps -> 100..500bps, solidly-stable LAST!
        let unbound = order_execution_programs_for_trial(fam_v2, None, None);
        let unbound_ids: Vec<&str> = unbound.iter().map(|p| p.program_id.as_str()).collect();
        assert_eq!(unbound_ids.len(), 10);
        assert_eq!(
            unbound_ids,
            vec![
                "v2-swap",
                "v2-swap-25bps",
                "v2-swap-40bps",
                "v2-swap-50bps",
                "v2-swap-100bps",
                "v2-swap-200bps",
                "v2-swap-300bps",
                "v2-swap-400bps",
                "v2-swap-500bps",
                "solidly-stable-swap",
            ]
        );

        let solidly = unbound
            .iter()
            .copied()
            .find(|p| p.program_id == "solidly-stable-swap")
            .unwrap();
        let bps25 = unbound
            .iter()
            .copied()
            .find(|p| p.program_id == "v2-swap-25bps")
            .unwrap();

        // Priority 1 (programKey) beats Priority 2 (programId).
        let by_key_over_id = order_execution_programs_for_trial(
            fam_v2,
            Some(&solidly.program_key),
            Some("v2-swap"),
        );
        assert_eq!(by_key_over_id[0].program_id, "solidly-stable-swap");
        assert_eq!(by_key_over_id[1].program_id, "v2-swap");

        // Priority 1 with programId == None (rescues `programId: null` edges!).
        let key_only = order_execution_programs_for_trial(fam_v2, Some(&bps25.program_key), None);
        assert_eq!(key_only[0].program_id, "v2-swap-25bps");
        assert_eq!(key_only[1].program_id, "v2-swap");
        assert_eq!(key_only.last().unwrap().program_id, "solidly-stable-swap");

        // Priority 2 (programId exact match) without programKey.
        let by_id = order_execution_programs_for_trial(fam_v2, None, Some("v2-swap-25bps"));
        assert_eq!(by_id[0].program_id, "v2-swap-25bps");
        assert_eq!(by_id[1].program_id, "v2-swap");
        assert_eq!(by_id.last().unwrap().program_id, "solidly-stable-swap");

        // Exact program_id match on 0x128acb08 does NOT confuse `pancake-v3-swap` with `v3-swap`.
        let fam_v3 = catalog.families.get("0x128acb08").expect("0x128acb08");
        let v3_pref = order_execution_programs_for_trial(fam_v3, None, Some("v3-swap"));
        assert_eq!(v3_pref[0].program_id, "v3-swap");
        assert_eq!(v3_pref[1].program_id, "pancake-v3-swap");

        // Direction suffix match on 0xe24f0884 (`metric-omm-swap-zero-for-one`).
        let fam_metric = catalog.families.get("0xe24f0884").expect("0xe24f0884");
        let metric_pref = order_execution_programs_for_trial(fam_metric, None, Some("zero-for-one"));
        assert_eq!(metric_pref[0].program_id, "metric-omm-swap-zero-for-one");
    }

    #[test]
    fn build_projected_execution_program_real_families_no_fake_quote_model_or_fee_rule() {
        let catalog = SelectorNativeCatalog::load_from_dir(RELEASE_SELECTOR_NATIVE_ROOT)
            .expect("load selector-native catalog");
        let opts = DeclarativeExecutionOptions {
            streamline_exact_clear_approval: true,
            persistent_ensure_allowance: true,
            elide_enclosing_flow_boundary_checks: true,
            ..DeclarativeExecutionOptions::default()
        };

        // 1. 0x022c0d9f: v2-swap (30bps), v2-swap-25bps, solidly-stable-swap — NO fake quoteModel/feeRule!
        let fam_022 = catalog.families.get("0x022c0d9f").expect("0x022c0d9f");
        let base_022 = make_base_input(
            TEST_UNIV2_POOL,
            TEST_WETH,
            TEST_USDC,
            vec![
                ("pool", DeclVal::String(TEST_UNIV2_POOL.to_string())),
                ("token0", DeclVal::String(TEST_USDC.to_string())),
                ("token1", DeclVal::String(TEST_WETH.to_string())),
            ],
        );
        let mut v2_bytecodes: IndexMap<String, Vec<u8>> = IndexMap::new();
        for prog in order_execution_programs_for_trial(fam_022, None, None) {
            let rt = CompiledSelectorProgramRuntime::compile(fam_022, prog).expect("compile 022");
            let built = rt
                .build_projected_execution_program(&base_022, Some(&opts))
                .unwrap_or_else(|e| panic!("0x022c0d9f/{} failed: {e}", prog.program_id));
            let bytes = built.bytes().expect("bytes");
            assert!(
                !bytes.is_empty(),
                "0x022c0d9f/{} produced empty bytecode",
                prog.program_id
            );
            v2_bytecodes.insert(prog.program_id.clone(), bytes);
        }
        assert_eq!(v2_bytecodes.len(), 10);
        assert_ne!(
            v2_bytecodes["v2-swap"], v2_bytecodes["v2-swap-25bps"],
            "30bps v2-swap and 25bps v2-swap must produce distinct feeBps bytecode"
        );
        assert_ne!(
            v2_bytecodes["v2-swap"], v2_bytecodes["solidly-stable-swap"],
            "v2-swap and solidly-stable-swap must produce distinct bytecode"
        );
        // Verify reverse direction (zero-for-one) also compiles and differs from one-for-zero.
        let base_022_rev = make_base_input(
            TEST_UNIV2_POOL,
            TEST_USDC,
            TEST_WETH,
            vec![
                ("token0", DeclVal::String(TEST_USDC.to_string())),
                ("token1", DeclVal::String(TEST_WETH.to_string())),
            ],
        );
        let v2_prog = order_execution_programs_for_trial(fam_022, None, None)[0];
        let v2_rt = CompiledSelectorProgramRuntime::compile(fam_022, v2_prog).unwrap();
        let rev_bytes = v2_rt
            .build_projected_execution_program(&base_022_rev, Some(&opts))
            .expect("0x022c0d9f reverse")
            .bytes()
            .unwrap();
        assert!(!rev_bytes.is_empty());
        assert_ne!(rev_bytes, v2_bytecodes["v2-swap"]);
        // Negative check: identical tokens rejected by routes.checks.
        let bad_022 = make_base_input(
            TEST_UNIV2_POOL,
            TEST_WETH,
            TEST_WETH,
            vec![
                ("token0", DeclVal::String(TEST_WETH.to_string())),
                ("token1", DeclVal::String(TEST_WETH.to_string())),
            ],
        );
        assert!(v2_rt
            .build_projected_execution_program(&bad_022, Some(&opts))
            .is_err());
        // Negative check: unmatched direction token pair rejected by routes.directions.
        let unmatched_022 = make_base_input(
            TEST_UNIV2_POOL,
            TEST_DAI,
            TEST_WETH,
            vec![
                ("token0", DeclVal::String(TEST_USDC.to_string())),
                ("token1", DeclVal::String(TEST_WETH.to_string())),
            ],
        );
        assert!(v2_rt
            .build_projected_execution_program(&unmatched_022, Some(&opts))
            .is_err());

        // 2. 0x128acb08 (UniV3 + PancakeV3)
        let fam_128 = catalog.families.get("0x128acb08").expect("0x128acb08");
        let base_128 = make_base_input(
            TEST_UNIV3_POOL,
            TEST_WETH,
            TEST_USDC,
            vec![
                ("token0", DeclVal::String(TEST_USDC.to_string())),
                ("token1", DeclVal::String(TEST_WETH.to_string())),
            ],
        );
        for prog in order_execution_programs_for_trial(fam_128, None, None) {
            let rt = CompiledSelectorProgramRuntime::compile(fam_128, prog).unwrap();
            let bytes = rt
                .build_projected_execution_program(&base_128, Some(&opts))
                .unwrap_or_else(|e| panic!("0x128acb08/{} failed: {e}", prog.program_id))
                .bytes()
                .unwrap();
            assert!(!bytes.is_empty());
        }

        // 3. 0x52bbbe29 (Balancer V2) — Stage 1 derives `$descriptor.vault` from `$target`, Stage 2 checks canonical Vault.
        let fam_52b = catalog.families.get("0x52bbbe29").expect("0x52bbbe29");
        let p_52b = fam_52b.execution_programs()[0];
        let rt_52b = CompiledSelectorProgramRuntime::compile(fam_52b, p_52b).unwrap();
        let base_52b = make_base_input(
            TEST_BALANCER_VAULT,
            TEST_WETH,
            TEST_USDC,
            vec![(
                "poolId",
                DeclVal::String(
                    "0x96646936b91d6b9d7d0c47c496afbf3d6ec7b6f8000200000000000000000019"
                        .to_string(),
                ),
            )],
        );
        let bytes_52b = rt_52b
            .build_projected_execution_program(&base_52b, Some(&opts))
            .expect("0x52bbbe29")
            .bytes()
            .unwrap();
        assert!(!bytes_52b.is_empty());
        // Wrong vault address rejected by routes.checks.
        let bad_52b = make_base_input(
            TEST_UNIV2_POOL,
            TEST_WETH,
            TEST_USDC,
            vec![(
                "poolId",
                DeclVal::String(
                    "0x96646936b91d6b9d7d0c47c496afbf3d6ec7b6f8000200000000000000000019"
                        .to_string(),
                ),
            )],
        );
        assert!(rt_52b
            .build_projected_execution_program(&bad_52b, Some(&opts))
            .is_err());

        // 4. 0x1d8a7962 (Ekubo) — Stage 1 preserves observed `poolKey.*`, derives `router`/`core`; Stage 2 populates `route.isToken1`.
        let fam_1d8 = catalog.families.get("0x1d8a7962").expect("0x1d8a7962");
        let rt_1d8 =
            CompiledSelectorProgramRuntime::compile(fam_1d8, fam_1d8.execution_programs()[0])
                .unwrap();
        let mut ekubo_pk = IndexMap::new();
        ekubo_pk.insert("token0".to_string(), DeclVal::String(TEST_USDC.to_string()));
        ekubo_pk.insert("token1".to_string(), DeclVal::String(TEST_WETH.to_string()));
        ekubo_pk.insert(
            "config".to_string(),
            DeclVal::String(
                "0x00000000000000000000000000000000000000000020c49ba5e353f7000000c8".to_string(),
            ),
        );
        let base_1d8_10 = make_base_input(
            TEST_EKUBO_ROUTER,
            TEST_WETH,
            TEST_USDC,
            vec![
                (
                    "poolId",
                    DeclVal::String(
                        "0x1111111111111111111111111111111111111111111111111111111111111111"
                            .to_string(),
                    ),
                ),
                ("poolKey", DeclVal::Object(ekubo_pk.clone())),
            ],
        );
        let bytes_1d8_10 = rt_1d8
            .build_projected_execution_program(&base_1d8_10, Some(&opts))
            .expect("0x1d8a7962 1->0")
            .bytes()
            .unwrap();
        let base_1d8_01 = make_base_input(
            TEST_EKUBO_ROUTER,
            TEST_USDC,
            TEST_WETH,
            vec![
                (
                    "poolId",
                    DeclVal::String(
                        "0x1111111111111111111111111111111111111111111111111111111111111111"
                            .to_string(),
                    ),
                ),
                ("poolKey", DeclVal::Object(ekubo_pk)),
            ],
        );
        let bytes_1d8_01 = rt_1d8
            .build_projected_execution_program(&base_1d8_01, Some(&opts))
            .expect("0x1d8a7962 0->1")
            .bytes()
            .unwrap();
        assert!(!bytes_1d8_10.is_empty() && !bytes_1d8_01.is_empty());
        assert_ne!(
            bytes_1d8_10, bytes_1d8_01,
            "Ekubo isToken1=true vs isToken1=false must produce distinct bytecode"
        );

        // 5. 0x2668dfaa (Fluid DEX) — Stage 1 derives `sentinelIn/sentinelOut` (incl. native 0x0 -> 0xeee..eee), Stage 2 puts them into `$route`.
        let fam_266 = catalog.families.get("0x2668dfaa").expect("0x2668dfaa");
        let rt_266 =
            CompiledSelectorProgramRuntime::compile(fam_266, fam_266.execution_programs()[0])
                .unwrap();
        let base_266_erc20 = make_base_input(TEST_UNIV2_POOL, TEST_WETH, TEST_USDC, vec![]);
        let bytes_266_erc20 = rt_266
            .build_projected_execution_program(&base_266_erc20, Some(&opts))
            .expect("0x2668dfaa erc20")
            .bytes()
            .unwrap();
        let base_266_native = make_base_input(TEST_UNIV2_POOL, ZERO_ADDRESS, TEST_USDC, vec![]);
        let bytes_266_native = rt_266
            .build_projected_execution_program(&base_266_native, Some(&opts))
            .expect("0x2668dfaa native")
            .bytes()
            .unwrap();
        assert!(!bytes_266_erc20.is_empty() && !bytes_266_native.is_empty());
        assert_ne!(bytes_266_erc20, bytes_266_native);

        // 6. 0x5c9c18e2 (CurveRouterNG) — Stage 1 projects router/hookData/poolId, Stage 2 verifies all 6 static checks.
        let fam_5c9 = catalog.families.get("0x5c9c18e2").expect("0x5c9c18e2");
        let rt_5c9 =
            CompiledSelectorProgramRuntime::compile(fam_5c9, fam_5c9.execution_programs()[0])
                .unwrap();
        let (hook_data_5c9, pool_id_5c9) =
            build_valid_curve_router_ng_hook_data(TEST_WETH, TEST_DAI, TEST_USDC);
        let base_5c9 = make_base_input(
            TEST_CURVE_ROUTER_NG,
            TEST_WETH,
            TEST_USDC,
            vec![
                ("poolId", DeclVal::String(pool_id_5c9.clone())),
                ("hookData", DeclVal::String(hook_data_5c9)),
            ],
        );
        let bytes_5c9 = rt_5c9
            .build_projected_execution_program(&base_5c9, Some(&opts))
            .expect("0x5c9c18e2")
            .bytes()
            .unwrap();
        assert!(!bytes_5c9.is_empty());
        // Invalid hookData must fail top-level `checks`.
        let bad_5c9 = make_base_input(
            TEST_CURVE_ROUTER_NG,
            TEST_WETH,
            TEST_USDC,
            vec![
                ("poolId", DeclVal::String(pool_id_5c9)),
                ("hookData", DeclVal::String("0x".to_string())),
            ],
        );
        assert!(rt_5c9
            .build_projected_execution_program(&bad_5c9, Some(&opts))
            .is_err());

        // 7. 0x9908fc8b (PropAMM)
        let fam_990 = catalog.families.get("0x9908fc8b").expect("0x9908fc8b");
        let rt_990 =
            CompiledSelectorProgramRuntime::compile(fam_990, fam_990.execution_programs()[0])
                .unwrap();
        let base_990 = make_base_input(TEST_UNIV2_POOL, TEST_WETH, TEST_USDC, vec![]);
        let bytes_990 = rt_990
            .build_projected_execution_program(&base_990, Some(&opts))
            .expect("0x9908fc8b")
            .bytes()
            .unwrap();
        assert!(!bytes_990.is_empty());

        // 8. 0x48c89491 (Uniswap V4) — observed `poolKey.*` preserved + `managerBinding.manager` projected.
        let fam_48c = catalog.families.get("0x48c89491").expect("0x48c89491");
        let rt_48c =
            CompiledSelectorProgramRuntime::compile(fam_48c, fam_48c.execution_programs()[0])
                .unwrap();
        let mut v4_pk = IndexMap::new();
        v4_pk.insert(
            "currency0".to_string(),
            DeclVal::String(ZERO_ADDRESS.to_string()),
        );
        v4_pk.insert(
            "currency1".to_string(),
            DeclVal::String(TEST_USDC.to_string()),
        );
        v4_pk.insert("fee".to_string(), DeclVal::Number(3000.0));
        v4_pk.insert("tickSpacing".to_string(), DeclVal::Number(60.0));
        v4_pk.insert(
            "hooks".to_string(),
            DeclVal::String(ZERO_ADDRESS.to_string()),
        );
        let base_48c = make_base_input(
            TEST_UNIV4_MANAGER,
            ZERO_ADDRESS,
            TEST_USDC,
            vec![
                (
                    "poolId",
                    DeclVal::String(
                        "0x2222222222222222222222222222222222222222222222222222222222222222"
                            .to_string(),
                    ),
                ),
                ("poolKey", DeclVal::Object(v4_pk)),
            ],
        );
        let bytes_48c = rt_48c
            .build_projected_execution_program(&base_48c, Some(&opts))
            .expect("0x48c89491")
            .bytes()
            .unwrap();
        assert!(!bytes_48c.is_empty());

        // 9. `programKey`-only families (no `programs/*.program.json`):
        //    - 0xa9059cbb (self-burn-to-native, executionAssets output=native, matches BOTH WETH and 0x0!)
        //    - 0xcb70e273 (constant-bound redeem)
        let fam_a90 = catalog.families.get("0xa9059cbb").expect("0xa9059cbb");
        let p_a90 = fam_a90.execution_programs()[0];
        assert!(p_a90.program_file.is_none());
        let ordered_a90 =
            order_execution_programs_for_trial(fam_a90, Some(&p_a90.program_key), None);
        assert_eq!(ordered_a90[0].program_key, p_a90.program_key);
        let rt_a90 = CompiledSelectorProgramRuntime::compile(fam_a90, ordered_a90[0]).unwrap();
        let base_a90_native = make_base_input(TEST_USDC, TEST_USDC, ZERO_ADDRESS, vec![]);
        let bytes_a90_native = rt_a90
            .build_projected_execution_program(&base_a90_native, Some(&opts))
            .expect("0xa9059cbb native out")
            .bytes()
            .unwrap();
        let base_a90_weth = make_base_input(TEST_USDC, TEST_USDC, TEST_WETH, vec![]);
        let bytes_a90_weth = rt_a90
            .build_projected_execution_program(&base_a90_weth, Some(&opts))
            .expect("0xa9059cbb weth out")
            .bytes()
            .unwrap();
        assert!(!bytes_a90_native.is_empty() && bytes_a90_native == bytes_a90_weth);

        let fam_cb7 = catalog.families.get("0xcb70e273").expect("0xcb70e273");
        let p_cb7 = fam_cb7.execution_programs()[0];
        assert!(p_cb7.program_file.is_none());
        let ordered_cb7 =
            order_execution_programs_for_trial(fam_cb7, Some(&p_cb7.program_key), None);
        assert_eq!(ordered_cb7[0].program_key, p_cb7.program_key);
        let rt_cb7 = CompiledSelectorProgramRuntime::compile(fam_cb7, ordered_cb7[0]).unwrap();
        let base_cb7 = make_base_input(
            TEST_UNIV2_POOL,
            "0xab5eb14c09d416f0ac63661e57edb7aecdb9befa",
            TEST_USDC,
            vec![],
        );
        let bytes_cb7 = rt_cb7
            .build_projected_execution_program(&base_cb7, Some(&opts))
            .expect("0xcb70e273")
            .bytes()
            .unwrap();
        assert!(!bytes_cb7.is_empty());

        // 10. Sweep all projection-based swap/protocol families in the catalog with standard minimal input.
        let mut proj_families_ok = 0usize;
        let mut proj_programs_ok = 0usize;
        let mut proj_families_total = 0usize;
        let mut proj_programs_total = 0usize;
        for (sel, bundle) in &catalog.families {
            if bundle.unsupported_reason.is_some()
                || matches!(
                    bundle.domain,
                    SelectorFamilyDomain::Funding | SelectorFamilyDomain::Claim
                )
            {
                continue;
            }
            let execs = bundle.execution_programs();
            let has_proj = execs.iter().any(|p| {
                p.raw
                    .as_object()
                    .is_some_and(|m| m.contains_key("projection"))
            });
            if !has_proj {
                continue;
            }
            proj_families_total += 1;
            let mut fam_compiled = false;
            for prog in order_execution_programs_for_trial(bundle, None, None) {
                if !prog
                    .raw
                    .as_object()
                    .is_some_and(|m| m.contains_key("projection"))
                {
                    continue;
                }
                proj_programs_total += 1;
                let rt = CompiledSelectorProgramRuntime::compile(bundle, prog).unwrap();
                let (target, tin, tout, extra) = match sel.as_str() {
                    "0x52bbbe29" => (
                        TEST_BALANCER_VAULT,
                        TEST_WETH,
                        TEST_USDC,
                        vec![(
                            "poolId",
                            DeclVal::String(
                                "0x96646936b91d6b9d7d0c47c496afbf3d6ec7b6f8000200000000000000000019"
                                    .to_string(),
                            ),
                        )],
                    ),
                    "0x2ec31fbc" => (
                        "0x6690384822aff0b65fe0c21a809f187f5c3fcdd8",
                        TEST_WETH,
                        TEST_USDC,
                        vec![(
                            "poolId",
                            DeclVal::String(
                                "0x1111111111111111111111111111111111111111111111111111111111111111"
                                    .to_string(),
                            ),
                        )],
                    ),
                    "0x1d8a7962" | "0xce080244" | "0xf196187f" => {
                        let mut pk = IndexMap::new();
                        pk.insert("token0".to_string(), DeclVal::String(TEST_USDC.to_string()));
                        pk.insert("token1".to_string(), DeclVal::String(TEST_WETH.to_string()));
                        pk.insert(
                            "config".to_string(),
                            DeclVal::String(
                                "0x00000000000000000000000000000000000000000020c49ba5e353f7000000c8"
                                    .to_string(),
                            ),
                        );
                        (
                            TEST_EKUBO_ROUTER,
                            TEST_WETH,
                            TEST_USDC,
                            vec![
                                (
                                    "poolId",
                                    DeclVal::String(
                                        "0x1111111111111111111111111111111111111111111111111111111111111111"
                                            .to_string(),
                                    ),
                                ),
                                ("poolKey", DeclVal::Object(pk)),
                            ],
                        )
                    }
                    "0x48c89491" => {
                        let mut pk = IndexMap::new();
                        pk.insert(
                            "currency0".to_string(),
                            DeclVal::String(ZERO_ADDRESS.to_string()),
                        );
                        pk.insert(
                            "currency1".to_string(),
                            DeclVal::String(TEST_USDC.to_string()),
                        );
                        pk.insert("fee".to_string(), DeclVal::Number(3000.0));
                        pk.insert("tickSpacing".to_string(), DeclVal::Number(60.0));
                        pk.insert(
                            "hooks".to_string(),
                            DeclVal::String(ZERO_ADDRESS.to_string()),
                        );
                        (
                            TEST_UNIV4_MANAGER,
                            ZERO_ADDRESS,
                            TEST_USDC,
                            vec![
                                (
                                    "poolId",
                                    DeclVal::String(
                                        "0x2222222222222222222222222222222222222222222222222222222222222222"
                                            .to_string(),
                                    ),
                                ),
                                ("poolKey", DeclVal::Object(pk)),
                            ],
                        )
                    }
                    "0x5c9c18e2" => {
                        let (hd, pid) =
                            build_valid_curve_router_ng_hook_data(TEST_WETH, TEST_DAI, TEST_USDC);
                        (
                            TEST_CURVE_ROUTER_NG,
                            TEST_WETH,
                            TEST_USDC,
                            vec![
                                ("poolId", DeclVal::String(pid)),
                                ("hookData", DeclVal::String(hd)),
                            ],
                        )
                    }
                    "0x750283bc" => (
                        "0xAE563E3f8219521950555F5962419C8919758Ea2",
                        TEST_WETH,
                        TEST_USDC,
                        vec![(
                            "poolId",
                            DeclVal::String(
                                "0x000000000000000000000000b4e16d0168e52d35cacd2c6185b44281ec28c9dc"
                                    .to_string(),
                            ),
                        )],
                    ),
                    "0x7eb81bb3" => (
                        "0xde12b620a8a714476a97efd14e6f7180ca653557",
                        TEST_WETH,
                        TEST_USDC,
                        vec![(
                            "poolId",
                            DeclVal::String(
                                "0xb4e16d0168e52d35cacd2c6185b44281ec28c9dc000000000000000000000001"
                                    .to_string(),
                            ),
                        )],
                    ),
                    "0xb77d239b" => {
                        let words = if prog.program_id.contains("2hop") {
                            5
                        } else {
                            3
                        };
                        let mut raw = vec![0u8; words * 32];
                        let write_w = |buf: &mut [u8], idx: usize, a: &str| {
                            let b = hex::decode(a.trim_start_matches("0x")).unwrap();
                            buf[idx * 32 + 12..idx * 32 + 32].copy_from_slice(&b);
                        };
                        write_w(&mut raw, 0, TEST_WETH);
                        for k in 1..words - 1 {
                            write_w(&mut raw, k, TEST_DAI);
                        }
                        write_w(&mut raw, words - 1, TEST_USDC);
                        let pid = format!("0x{}", hex::encode(keccak256(&raw)));
                        let hd = format!("0x{}", hex::encode(&raw));
                        (
                            "0x2f9ec37d6ccfff1cab21733bdadede11c823ccb0",
                            TEST_WETH,
                            TEST_USDC,
                            vec![
                                ("poolId", DeclVal::String(pid)),
                                ("hookData", DeclVal::String(hd)),
                            ],
                        )
                    }
                    "0x65b2489b" | "0xe2ad025a" => {
                        let tin_s = if prog.program_id.contains("native") {
                            ZERO_ADDRESS
                        } else {
                            TEST_WETH
                        };
                        (TEST_UNIV2_POOL, tin_s, TEST_USDC, vec![])
                    }
                    "0x1a4d01d2" => {
                        if !prog.program_id.contains("external-lp") {
                            (TEST_UNIV2_POOL, TEST_UNIV2_POOL, TEST_USDC, vec![])
                        } else {
                            (TEST_UNIV2_POOL, TEST_WETH, TEST_USDC, vec![])
                        }
                    }
                    "0x2d59d767" | "0xad65d76d" | "0xd0137d8d" | "0xf39b5b9b" => {
                        (TEST_UNIV2_POOL, ZERO_ADDRESS, TEST_USDC, vec![])
                    }
                    "0x7237e031" | "0x86b01724" | "0x95e3c50b" => {
                        (TEST_UNIV2_POOL, TEST_USDC, ZERO_ADDRESS, vec![])
                    }
                    "0xb72df5de" => (TEST_UNIV2_POOL, TEST_WETH, TEST_UNIV2_POOL, vec![]),
                    "0x00aeef8a" | "0xfad3cc4b" => (
                        "0x2b9c9f3bdceb5d8e36a4704f08a78fca53343cea",
                        TEST_WETH,
                        TEST_USDC,
                        vec![],
                    ),
                    _ => (
                        TEST_UNIV2_POOL,
                        TEST_WETH,
                        TEST_USDC,
                        vec![
                            ("token0", DeclVal::String(TEST_USDC.to_string())),
                            ("token1", DeclVal::String(TEST_WETH.to_string())),
                        ],
                    ),
                };
                let input = make_base_input(target, tin, tout, extra);
                if let Ok(built) = rt.build_projected_execution_program(&input, Some(&opts))
                    && built.bytes().is_ok_and(|b| !b.is_empty())
                {
                    proj_programs_ok += 1;
                    fam_compiled = true;
                }
            }
            if fam_compiled {
                proj_families_ok += 1;
            }
        }
        println!(
            "M1 3-stage projection sweep: families={proj_families_ok}/{proj_families_total}, programs={proj_programs_ok}/{proj_programs_total}"
        );
        assert_eq!(
            proj_families_ok, proj_families_total,
            "all projection families must compile via 3-stage lifecycle ({proj_families_ok}/{proj_families_total}, programs {proj_programs_ok}/{proj_programs_total})"
        );
        assert_eq!(
            proj_programs_ok, proj_programs_total,
            "all projection execution programs must compile via 3-stage lifecycle ({proj_programs_ok}/{proj_programs_total})"
        );
    }

    #[test]
    fn build_projected_execution_program_facts_context_state_and_static_checks() {
        let catalog = SelectorNativeCatalog::load_from_dir(RELEASE_SELECTOR_NATIVE_ROOT)
            .expect("load selector-native catalog");
        let fam_990 = catalog.families.get("0x9908fc8b").expect("0x9908fc8b");
        let base_prog = fam_990.execution_programs()[0];

        // Clone a real program and exercise projection.facts, context, static state,
        // routes.assertions (both missing `$state` pass-through and explicit `false` fail).
        let mut raw_obj = base_prog.raw.as_object().unwrap().clone();
        let mut proj = raw_obj
            .get("projection")
            .unwrap()
            .as_object()
            .unwrap()
            .clone();
        let mut facts = IndexMap::new();
        facts.insert(
            "derivedFee".to_string(),
            DeclVal::BigInt(BigInt::from(30u64)),
        );
        proj.insert("facts".to_string(), DeclVal::Object(facts));
        let mut desc = proj.get("descriptor").unwrap().as_object().unwrap().clone();
        desc.insert(
            "feeBps".to_string(),
            DeclVal::String("$facts.derivedFee".to_string()),
        );
        proj.insert("descriptor".to_string(), DeclVal::Object(desc));
        raw_obj.insert("projection".to_string(), DeclVal::Object(proj));

        let mut ctx = IndexMap::new();
        ctx.insert("customTag".to_string(), DeclVal::String("ok".to_string()));
        raw_obj.insert("context".to_string(), DeclVal::Object(ctx));

        let mut st = IndexMap::new();
        st.insert(
            "staticPool".to_string(),
            DeclVal::String("$descriptor.pool".to_string()),
        );
        raw_obj.insert("state".to_string(), DeclVal::Object(st));

        // Add routes.assertions:
        // 1. checks `$descriptor.feeBps == 30` (from Stage 1 facts!)
        // 2. checks `$context.customTag == "ok"` (from Stage 2 context!)
        // 3. checks `$state.staticPool == $descriptor.pool` (from Stage 2 static state!)
        // 4. checks missing on-chain `$state.onchainPaused == false` (must NOT false-kill!)
        let mut routes = raw_obj.get("routes").unwrap().as_object().unwrap().clone();
        let make_eq_assert = |lhs: DeclVal, rhs: DeclVal, err: &str| {
            let mut eq_op = IndexMap::new();
            eq_op.insert("op".to_string(), DeclVal::String("eq".to_string()));
            eq_op.insert("args".to_string(), DeclVal::Array(vec![lhs, rhs]));
            let mut stmt = IndexMap::new();
            stmt.insert("assert".to_string(), DeclVal::Object(eq_op));
            stmt.insert("error".to_string(), DeclVal::String(err.to_string()));
            DeclVal::Object(stmt)
        };
        let assertions = vec![
            make_eq_assert(
                DeclVal::String("$descriptor.feeBps".to_string()),
                DeclVal::BigInt(BigInt::from(30u64)),
                "facts feeBps mismatch",
            ),
            make_eq_assert(
                DeclVal::String("$context.customTag".to_string()),
                DeclVal::String("ok".to_string()),
                "context tag mismatch",
            ),
            make_eq_assert(
                DeclVal::String("$state.staticPool".to_string()),
                DeclVal::String("$descriptor.pool".to_string()),
                "static state pool mismatch",
            ),
            make_eq_assert(
                DeclVal::String("$state.onchainPaused".to_string()),
                DeclVal::Bool(false),
                "onchain paused state should not false-kill when absent",
            ),
        ];
        routes.insert("assertions".to_string(), DeclVal::Array(assertions.clone()));
        raw_obj.insert("routes".to_string(), DeclVal::Object(routes.clone()));

        let mut mod_prog = base_prog.clone();
        mod_prog.raw = DeclVal::Object(raw_obj.clone());
        let rt_ok = CompiledSelectorProgramRuntime::compile(fam_990, &mod_prog).unwrap();
        let base_in = make_base_input(TEST_UNIV2_POOL, TEST_WETH, TEST_USDC, vec![]);
        let bytes = rt_ok
            .build_projected_execution_program(&base_in, None)
            .expect("facts/context/state/assertions must succeed")
            .bytes()
            .unwrap();
        assert!(!bytes.is_empty());

        // Now add an explicit false static assertion -> MUST fail with Err!
        let mut bad_assertions = assertions;
        bad_assertions.push(make_eq_assert(
            DeclVal::String("$descriptor.feeBps".to_string()),
            DeclVal::BigInt(BigInt::from(999u64)),
            "explicit false static assertion",
        ));
        routes.insert("assertions".to_string(), DeclVal::Array(bad_assertions));
        raw_obj.insert("routes".to_string(), DeclVal::Object(routes));
        mod_prog.raw = DeclVal::Object(raw_obj);
        let rt_fail = CompiledSelectorProgramRuntime::compile(fam_990, &mod_prog).unwrap();
        let err = rt_fail
            .build_projected_execution_program(&base_in, None)
            .expect_err("explicit false assertion must fail");
        assert!(
            err.contains("explicit false static assertion"),
            "unexpected error: {err}"
        );
    }
}
