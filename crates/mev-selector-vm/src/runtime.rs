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
    RuntimeMathModel, RuntimeMathModelOp, RuntimeMathOp, RuntimeMathOperand, ZERO_ADDRESS,
    build_declarative_execution_program, exec_subscript_calldata, fast_balance_of_calldata,
    hex_to_bytes_strict, runtime_program_script,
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
