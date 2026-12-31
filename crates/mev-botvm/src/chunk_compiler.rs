//! Universal 100% Black-Box Multi-Chunk Execution Compiler (`C15.2`).
//!
//! Splits any single [`CompiledExecutionLeg`] into `N` sequential calls (`2 <= N <= 32`)
//! inside a single compact [`RuntimeAmountProgram`] with exact `0 wei` input conservation
//! (`chunk0 = T / N + (T % N)`, `chunk_i = T / N` for `i = 1..N-1`, `sum(chunks) == T`) and
//! **ZERO changes to deployed `BotVM v5 (0xC02FC3e6)`**, **ZERO hardcoded pool addresses**,
//! **ZERO protocol names**, and **ZERO pricing formulas**.
//!
//! Also provides:
//! - Structural black-box push-transfer decomposition (`ERC20.transfer(recipient, reg[0])` +
//!   `reg[0]`-consuming tail) to hoist the ERC-20 push transfer once before the `N`-chunk loop
//!   (and inline single-call tails to avoid `depth+1` register-frame overhead).
//! - Generic Solidity ABI dynamic `bytes` parameter splicing (supporting both trailing `bytes`
//!   and multi-`bytes` callback ABIs) so `hop0` flash-callback legs compose seamlessly with
//!   chunked downstream legs at zero extra flashloan gas.

#![forbid(unsafe_code)]

use crate::botvm_executor::{
    build_execute_calldata_bytes, build_raw_execute_calldata_bytes, can_use_raw_execute_calldata,
};
use crate::compiler::build_subscript_calldata_bytes;
use crate::constants::{WETH_LOWER, ZERO_ADDR_LOWER};
use crate::encoder::{
    address_to_bytes, bytes_to_hex, checked_uint256_add_one, encode_call, encode_call_cb,
    encode_dyn_cb_neg_int_v4, encode_dyn_cb_uint_v4, encode_dyn_const_v4, encode_dyn_delta_bal_v4,
    encode_dyn_snap_bal_v4, encode_profit_delta_guard_v4, hex_to_bytes, uint256_to_bytes,
};
use crate::execution_policy::CompiledExecutionLeg;
use crate::route_compiler::{BackrunRouteCompiler, FundingChoice};
use crate::runtime_amount_program::{
    runtime_program_script, CallPatchSpec, MathOp, RuntimeAmountProgram, RuntimeCallSpec,
};
use crate::types::{ResolvedParam, ResolvedPlanNode};
use crate::v4_dynamic_compiler::LegInputMode;
use num_bigint::{BigInt, Sign};
use serde::Deserialize;
use std::collections::{BTreeMap, BTreeSet};

/// Minimum valid chunk count for black-box multi-chunk execution.
pub const MIN_BLACKBOX_CHUNKS: usize = 2;

/// Maximum valid chunk count for black-box multi-chunk execution (`<= 42` runtime instructions,
/// safely within `RuntimeAmountProgram`'s 128-instruction cap).
pub const MAX_BLACKBOX_CHUNKS: usize = 32;

const ERC20_TRANSFER_SELECTOR: [u8; 4] = [0xa9, 0x05, 0x9c, 0xbb];
const MAX_RUNTIME_PROGRAM_BYTES: usize = 65_536;

fn max_u256_bi() -> BigInt {
    (BigInt::from(1u8) << 256) - 1u8
}

fn max_u128_bi() -> BigInt {
    BigInt::from(u128::MAX)
}

fn two_pow_255_bi() -> BigInt {
    BigInt::from(1u8) << 255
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

fn validate_chunk_count(chunk_count: usize) -> Result<(), String> {
    if !(MIN_BLACKBOX_CHUNKS..=MAX_BLACKBOX_CHUNKS).contains(&chunk_count) {
        return Err(format!(
            "chunk_count must be in {MIN_BLACKBOX_CHUNKS}..={MAX_BLACKBOX_CHUNKS}, got {chunk_count}"
        ));
    }
    Ok(())
}

fn validate_leg_program(program: &[u8]) -> Result<(), String> {
    if program.len() < 2 || program.len() > MAX_RUNTIME_PROGRAM_BYTES || program[0] != 1 {
        return Err(format!(
            "invalid RuntimeAmountProgram shape: len={}, version={:?}",
            program.len(),
            program.first()
        ));
    }
    Ok(())
}

/// Computes exact `(chunk0, chunk_rest)` split of `total` across `chunk_count` chunks so that
/// `chunk0 + (chunk_count - 1) * chunk_rest == total` with exact `0 wei` conservation.
pub fn split_amount_exact_conservation(
    total: &BigInt,
    chunk_count: usize,
) -> Result<(BigInt, BigInt), String> {
    validate_chunk_count(chunk_count)?;
    if total.sign() == Sign::Minus {
        return Err(format!("total amount must be non-negative: {total}"));
    }
    let n = BigInt::from(chunk_count);
    let chunk_rest = total / &n;
    let rem = total - (&chunk_rest * &n);
    let chunk0 = &chunk_rest + &rem;
    Ok((chunk0, chunk_rest))
}

/// Measures the byte length of one v1 `RuntimeAmountProgram` instruction starting at `cursor`.
fn runtime_instr_size(program: &[u8], cursor: usize) -> Option<usize> {
    let op = *program.get(cursor)?;
    let size = match op {
        0 => 34usize,
        2 => 5,
        3 => 3,
        4 => 74,
        5 => 2,
        6 => 5,
        7 => 5,
        9 => 34,
        11 => 37,
        1 => {
            if cursor + 30 > program.len() {
                return None;
            }
            let mode = program[cursor + 21];
            if mode > 2 {
                return None;
            }
            let patch_count = program[cursor + 29] as usize;
            let size_at = cursor + 30 + if mode == 2 { 3 } else { 0 } + patch_count * 4;
            let data_len = read_u24(program, size_at)?;
            size_at + 3 + data_len - cursor
        }
        10 => {
            let data_len = read_u24(program, cursor + 21)?;
            24 + data_len
        }
        8 => {
            let sub_len = read_u24(program, cursor + 4)?;
            7 + sub_len
        }
        _ => return None,
    };
    (cursor.checked_add(size)? <= program.len()).then_some(size)
}

/// Returns `true` if `program` (or any nested subprogram) contains opcode `6` (`LOAD` return word).
///
/// When `chunk_leg_idx == 0`, `v4_dynamic_compiler::LegAnalyzer` can statically evaluate constant
/// chunk inputs and might otherwise attribute the last chunk's return word as the entire leg's
/// output. When opcode `6` is present, we add a zero-preserving runtime-unknown register guard so
/// `v4_dynamic_compiler` always falls back to exact `DeltaBal` across all `N` chunks.
fn program_contains_return_load(program: &[u8]) -> bool {
    if program.len() < 2 || program[0] != 1 {
        return false;
    }
    let mut cursor = 1usize;
    let mut count = 0usize;
    while cursor < program.len() {
        count += 1;
        if count > 128 {
            return true;
        }
        let op = program[cursor];
        let Some(sz) = runtime_instr_size(program, cursor) else {
            return true;
        };
        if op == 6 {
            return true;
        }
        if op == 8 {
            let sub = &program[cursor + 7..cursor + sz];
            if program_contains_return_load(sub) {
                return true;
            }
        }
        cursor += sz;
    }
    false
}

/// Returns `true` if a v1 `RuntimeAmountProgram` slice (without version byte) parses cleanly and
/// references `reg[0]` in at least one instruction.
fn tail_body_valid_and_reads_reg0(tail_body: &[u8]) -> bool {
    if tail_body.is_empty() {
        return false;
    }
    let mut wrapped = Vec::with_capacity(1 + tail_body.len());
    wrapped.push(1);
    wrapped.extend_from_slice(tail_body);

    let mut cursor = 1usize;
    let mut count = 0usize;
    let mut reads_reg0 = false;
    let mut has_action = false;

    while cursor < wrapped.len() {
        count += 1;
        if count > 128 {
            return false;
        }
        let Some(sz) = runtime_instr_size(&wrapped, cursor) else {
            return false;
        };
        let op = wrapped[cursor];
        match op {
            1 => {
                let mode = wrapped[cursor + 21];
                let vreg = wrapped[cursor + 22];
                let patch_count = wrapped[cursor + 29] as usize;
                let patch_start = cursor + 30 + if mode == 2 { 3 } else { 0 };
                if mode == 0 {
                    has_action = true;
                }
                if vreg == 0 {
                    reads_reg0 = true;
                }
                for i in 0..patch_count {
                    if wrapped[patch_start + i * 4 + 3] == 0 {
                        reads_reg0 = true;
                    }
                }
            }
            2 => {
                if wrapped[cursor + 3] == 0 || wrapped[cursor + 4] == 0 {
                    reads_reg0 = true;
                }
            }
            3 => {
                if wrapped[cursor + 1] == 0 || wrapped[cursor + 2] == 0 {
                    reads_reg0 = true;
                }
            }
            4 => {
                if wrapped[cursor + 41] == 0 {
                    reads_reg0 = true;
                }
            }
            8 => {
                has_action = true;
                if wrapped[cursor + 1] == 0 {
                    reads_reg0 = true;
                }
            }
            10 => {
                has_action = true;
            }
            _ => {}
        }
        cursor += sz;
    }

    cursor == wrapped.len() && has_action && reads_reg0
}

/// Emits the 5-instruction exact chunk-split prologue into `program`:
/// - `reg[1] = N`
/// - `reg[2] = T / N` (`chunk_rest`)
/// - `reg[3] = (T / N) + (T - (T / N) * N)` (`chunk0`)
///
/// Exact conservation invariant: `chunk0 + (N - 1) * chunk_rest == T` (`0 wei` error).
fn emit_chunk_split_prologue(
    program: &mut RuntimeAmountProgram,
    chunk_count: usize,
    guard_return_load: bool,
) -> Result<(), String> {
    let n_bi = BigInt::from(chunk_count);
    program
        .constant(1, &n_bi)?
        .math(MathOp::Div, 2, 0, 1)?
        .math(MathOp::Mul, 3, 2, 1)?
        .math(MathOp::Sub, 3, 0, 3)?
        .math(MathOp::Add, 3, 2, 3)?;
    if guard_return_load {
        // Zero-preserving runtime guard (`0 * selfbalance() == 0`) so `v4_dynamic_compiler`
        // declines single-chunk return capture when `chunk_leg_idx == 0` and uses exact `DeltaBal`.
        program
            .native_balance(5)?
            .constant(6, &BigInt::from(0u8))?
            .math(MathOp::Mul, 5, 6, 5)?
            .math(MathOp::Add, 3, 3, 5)?
            .math(MathOp::Add, 2, 2, 5)?;
    }
    Ok(())
}

/// Universal black-box chunked execution leg wrapper (`C15.2`).
///
/// Wraps any valid [`CompiledExecutionLeg`] so that a total input `T` in `reg[0]` is split into
/// `chunk_count` sequential invocations (`2 <= chunk_count <= 32`) with exact `0 wei` conservation:
/// - `chunk_amt = T / N`
/// - `rem = T - chunk_amt * N`
/// - `chunk0 = chunk_amt + rem`
/// - Invokes `program.run(&leg.program, 3, 4, false)` once, then
///   `program.run(&leg.program, 2, 4, false)` `N - 1` times.
///
/// Preserves exact `token_in` / `token_out` interface so it composes seamlessly at ANY leg index
/// in ANY 2..6-hop cycle with ZERO changes to deployed `BotVM v5 (0xC02FC3e6)`.
pub fn build_chunked_execution_leg(
    leg: &CompiledExecutionLeg,
    chunk_count: usize,
) -> Result<CompiledExecutionLeg, String> {
    validate_chunk_count(chunk_count)?;
    validate_leg_program(&leg.program)?;

    let guard_return_load = program_contains_return_load(&leg.program);
    let mut program = RuntimeAmountProgram::new();
    emit_chunk_split_prologue(&mut program, chunk_count, guard_return_load)?;

    program.run(&leg.program, 3, 4, false)?;
    for _ in 1..chunk_count {
        program.run(&leg.program, 2, 4, false)?;
    }

    let bytes = program.bytes()?;
    let program_hex = bytes_to_hex(&bytes);
    let base_variant = leg.variant_id.as_deref().unwrap_or("default");

    Ok(CompiledExecutionLeg {
        token_in: leg.token_in.clone(),
        token_out: leg.token_out.clone(),
        program: bytes,
        program_hex,
        input_mode: None,
        variant_id: Some(format!("{base_variant}:chunk{chunk_count}")),
        is_dynamic_signed: leg.is_dynamic_signed,
        used_rate_fallback: leg.used_rate_fallback,
    })
}

/// Optional post-call `RETFLOOR` (`op == 11`) check preserved when inlining a single-call tail.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InlineReturnFloor {
    pub offset: usize,
    pub minimum: BigInt,
    pub negative: bool,
}

/// Structural single-call inline template extracted from a 1-call tail program whose patches only
/// reference `reg[0]`, avoiding per-chunk `depth+1` subprogram frame allocations.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InlineCallTemplate {
    pub target: String,
    pub uses_value_reg0: bool,
    pub patch_offsets: Vec<usize>,
    pub calldata: Vec<u8>,
    pub return_floors: Vec<InlineReturnFloor>,
}

/// Structural decomposition of a push-input leg starting with `ERC20(token_in).transfer(recipient, reg[0])`
/// followed by a `reg[0]`-consuming tail program (100% black-box, zero protocol/selector hardcoding).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PushTransferDecomposition {
    pub push_target_token: String,
    pub push_recipient: String,
    pub push_calldata: Vec<u8>,
    pub tail_program: Vec<u8>,
    pub single_call_inline: Option<InlineCallTemplate>,
}

fn try_extract_single_call_inline(tail_body: &[u8]) -> Option<InlineCallTemplate> {
    let mut wrapped = Vec::with_capacity(1 + tail_body.len());
    wrapped.push(1);
    wrapped.extend_from_slice(tail_body);

    let mut cursor = 1usize;
    let mut found: Option<InlineCallTemplate> = None;

    while cursor < wrapped.len() {
        let sz = runtime_instr_size(&wrapped, cursor)?;
        let op = wrapped[cursor];
        if op == 9 {
            cursor += sz;
            continue;
        }
        if op == 11 {
            let tpl = found.as_mut()?;
            let negative = wrapped[cursor + 1] != 0;
            let offset = read_u24(&wrapped, cursor + 2)?;
            let minimum = read_u256(&wrapped, cursor + 5)?;
            tpl.return_floors.push(InlineReturnFloor {
                offset,
                minimum,
                negative,
            });
            cursor += sz;
            continue;
        }
        if op != 1 || found.is_some() {
            return None;
        }
        let target = read_address_hex(&wrapped, cursor + 1)?;
        let mode = wrapped[cursor + 21];
        let vreg = wrapped[cursor + 22];
        let incoming = read_u24(&wrapped, cursor + 23)?;
        let outgoing = read_u24(&wrapped, cursor + 26)?;
        let patch_count = wrapped[cursor + 29] as usize;
        if mode != 0 || incoming != 0 || outgoing != 0 {
            return None;
        }
        let uses_value_reg0 = match vreg {
            255 => false,
            0 => true,
            _ => return None,
        };
        let patch_start = cursor + 30;
        let mut patch_offsets = Vec::with_capacity(patch_count);
        for i in 0..patch_count {
            let off = read_u24(&wrapped, patch_start + i * 4)?;
            let reg = wrapped[patch_start + i * 4 + 3];
            if reg != 0 {
                return None;
            }
            patch_offsets.push(off);
        }
        if !uses_value_reg0 && patch_offsets.is_empty() {
            return None;
        }
        let len_at = patch_start + patch_count * 4;
        let data_len = read_u24(&wrapped, len_at)?;
        let calldata = wrapped
            .get(len_at + 3..len_at + 3 + data_len)?
            .to_vec();
        found = Some(InlineCallTemplate {
            target,
            uses_value_reg0,
            patch_offsets,
            calldata,
            return_floors: Vec::new(),
        });
        cursor += sz;
    }

    found
}

/// Structurally checks whether `leg` begins with a standard ERC-20 push transfer
/// `token_in.transfer(push_recipient, reg[0])` (optionally preceded by pure register preamble
/// instructions such as `CONST`/`MATH`/`EQ`/`DIAG` that do not overwrite `reg[0]`) followed by
/// a valid `reg[0]`-consuming tail.
pub fn try_decompose_leading_push_transfer(
    leg: &CompiledExecutionLeg,
) -> Option<PushTransferDecomposition> {
    if leg.program.len() < 2 || leg.program[0] != 1 {
        return None;
    }
    let token_in_lower = leg.token_in.to_ascii_lowercase();
    if token_in_lower == ZERO_ADDR_LOWER {
        return None;
    }

    let mut cursor = 1usize;
    let mut preamble_end = 1usize;
    while cursor < leg.program.len() {
        let sz = runtime_instr_size(&leg.program, cursor)?;
        let op = leg.program[cursor];
        match op {
            // Pure non-side-effect preamble instructions (e.g. `CONST r14=0; CONST r15=1;
            // MATH Sub r1=r0-r15;`) are allowed before the first external call provided they
            // never overwrite `reg[0]`.
            0 => {
                if leg.program[cursor + 1] == 0 {
                    return None;
                }
                cursor += sz;
                preamble_end = cursor;
                continue;
            }
            2 => {
                if leg.program[cursor + 2] == 0 {
                    return None;
                }
                cursor += sz;
                preamble_end = cursor;
                continue;
            }
            3 | 9 => {
                cursor += sz;
                preamble_end = cursor;
                continue;
            }
            1 => {}
            _ => return None,
        }
        let target = read_address_hex(&leg.program, cursor + 1)?;
        let mode = leg.program[cursor + 21];
        let vreg = leg.program[cursor + 22];
        let incoming = read_u24(&leg.program, cursor + 23)?;
        let outgoing = read_u24(&leg.program, cursor + 26)?;
        let patch_count = leg.program[cursor + 29] as usize;
        if target != token_in_lower
            || mode != 0
            || vreg != 255
            || incoming != 0
            || outgoing != 0
            || patch_count != 1
        {
            return None;
        }
        let patch_off = read_u24(&leg.program, cursor + 30)?;
        let patch_reg = leg.program[cursor + 33];
        if patch_off != 36 || patch_reg != 0 {
            return None;
        }
        let data_len = read_u24(&leg.program, cursor + 34)?;
        if data_len != 68 {
            return None;
        }
        let data = leg.program.get(cursor + 37..cursor + 37 + 68)?;
        if data[0..4] != ERC20_TRANSFER_SELECTOR {
            return None;
        }
        let push_recipient = read_address_hex(data, 16)?;
        if push_recipient == ZERO_ADDR_LOWER || push_recipient == token_in_lower {
            return None;
        }
        let tail_start = cursor + sz;
        let tail_body = leg.program.get(tail_start..)?;
        if !tail_body_valid_and_reads_reg0(tail_body) {
            return None;
        }
        let preamble_body = &leg.program[1..preamble_end];
        let mut tail_program = Vec::with_capacity(1 + preamble_body.len() + tail_body.len());
        tail_program.push(1);
        tail_program.extend_from_slice(preamble_body);
        tail_program.extend_from_slice(tail_body);
        let single_call_inline = try_extract_single_call_inline(tail_body);

        return Some(PushTransferDecomposition {
            push_target_token: target,
            push_recipient,
            push_calldata: data.to_vec(),
            tail_program,
            single_call_inline,
        });
    }
    None
}

/// Builds a gas-optimized black-box chunked leg when `leg` structurally begins with an ERC-20 push
/// transfer `token_in.transfer(recipient, reg[0])` followed by a `reg[0]`-consuming tail.
///
/// - When `skip_leading_push == false`, emits the ERC-20 push transfer **once** for total `T`
///   (`reg[0]`), then executes the tail `chunk_count` times with `(chunk0, chunk_rest...)`.
/// - When `skip_leading_push == true` (used when the preceding `hop0` directly pipes `token_out`
///   straight to `push_recipient`), omits the leading ERC-20 push transfer altogether.
/// - When the tail is a single `reg[0]`-patched call, inlines it directly into the outer
///   `RuntimeAmountProgram` to avoid `N` recursive subprogram memory frames.
///
/// Returns `Ok(None)` when `leg` does not structurally start with a leading push transfer.
pub fn try_build_hoisted_chunked_execution_leg(
    leg: &CompiledExecutionLeg,
    chunk_count: usize,
    skip_leading_push: bool,
) -> Result<Option<(CompiledExecutionLeg, String)>, String> {
    validate_chunk_count(chunk_count)?;
    validate_leg_program(&leg.program)?;

    let Some(decomp) = try_decompose_leading_push_transfer(leg) else {
        return Ok(None);
    };

    let guard_return_load = program_contains_return_load(&decomp.tail_program);
    let mut program = RuntimeAmountProgram::new();

    if !skip_leading_push {
        program.call(
            &decomp.push_target_token,
            &decomp.push_calldata,
            &RuntimeCallSpec {
                patches: vec![CallPatchSpec { offset: 36, reg: 0 }],
                ..RuntimeCallSpec::default()
            },
        )?;
    }

    emit_chunk_split_prologue(&mut program, chunk_count, guard_return_load)?;

    // Keep total instruction count safely within `RuntimeAmountProgram`'s 128-instruction cap
    // (leaving 1 slot for `with_runtime_hop_context`'s diagnostic hop tag); if an inline tail
    // carries many `RETFLOOR` ops that would exceed the cap at high `chunk_count`, fall back to
    // `program.run(&decomp.tail_program, ...)` (1 instruction per chunk -> `<= 43 <= 127`).
    let prologue_instrs =
        usize::from(!skip_leading_push) + 5 + if guard_return_load { 5 } else { 0 };
    let inline_template = decomp.single_call_inline.as_ref().filter(|inline| {
        let per_chunk = 1usize.saturating_add(inline.return_floors.len());
        prologue_instrs.saturating_add(chunk_count.saturating_mul(per_chunk)) <= 127
    });

    if let Some(inline) = inline_template {
        let emit_inline = |p: &mut RuntimeAmountProgram, input_reg: i64| -> Result<(), String> {
            let patches: Vec<CallPatchSpec> = inline
                .patch_offsets
                .iter()
                .map(|&off| CallPatchSpec {
                    offset: off as i64,
                    reg: input_reg,
                })
                .collect();
            p.call(
                &inline.target,
                &inline.calldata,
                &RuntimeCallSpec {
                    value_reg: inline.uses_value_reg0.then_some(input_reg),
                    patches,
                    ..RuntimeCallSpec::default()
                },
            )?;
            for rf in &inline.return_floors {
                p.returned_floor(rf.offset as i64, &rf.minimum, rf.negative)?;
            }
            Ok(())
        };
        emit_inline(&mut program, 3)?;
        for _ in 1..chunk_count {
            emit_inline(&mut program, 2)?;
        }
    } else {
        program.run(&decomp.tail_program, 3, 4, false)?;
        for _ in 1..chunk_count {
            program.run(&decomp.tail_program, 2, 4, false)?;
        }
    }

    let bytes = program.bytes()?;
    let program_hex = bytes_to_hex(&bytes);
    let base_variant = leg.variant_id.as_deref().unwrap_or("default");
    let tag = if skip_leading_push {
        format!("{base_variant}:chunk{chunk_count}-piped")
    } else {
        format!("{base_variant}:chunk{chunk_count}-hoisted")
    };

    Ok(Some((
        CompiledExecutionLeg {
            token_in: leg.token_in.clone(),
            token_out: leg.token_out.clone(),
            program: bytes,
            program_hex,
            input_mode: None,
            variant_id: Some(tag),
            is_dynamic_signed: leg.is_dynamic_signed,
            used_rate_fallback: leg.used_rate_fallback,
        },
        decomp.push_recipient,
    )))
}

/// Generic Solidity ABI dynamic `bytes` parameter splicer.
///
/// Replaces the ABI-encoded `bytes` payload whose data starts at `outgoing_offset` (with 32-byte
/// length word at `outgoing_offset - 32`) by `new_payload`:
/// - Handles trailing `bytes` (`old_padded_end == call_data.len()`), and
/// - Handles non-trailing `bytes` followed by additional dynamic ABI parameters (e.g.,
///   `callbackData` followed by `hookData`), shifting all subsequent top-level head offset words
///   pointing at `>= old_padded_end - 4` by exact signed `delta = new_padded_len - old_padded_len`.
///
/// Strictly fail-closed: returns `None` on any structural ambiguity or out-of-bounds offset.
pub fn splice_abi_dynamic_bytes_param(
    call_data: &[u8],
    outgoing_offset: usize,
    new_payload: &[u8],
) -> Option<Vec<u8>> {
    if outgoing_offset < 36 || outgoing_offset > call_data.len() {
        return None;
    }
    let len_off = outgoing_offset - 32;
    let old_len = read_u256_as_usize(call_data, len_off)?;
    if outgoing_offset.checked_add(old_len)? > call_data.len() {
        return None;
    }
    let old_padded_len = (old_len + 31) & !31;
    let old_padded_end = outgoing_offset.checked_add(old_padded_len)?;
    if old_padded_end > call_data.len() {
        return None;
    }

    let new_padded_len = (new_payload.len() + 31) & !31;
    let new_len_bytes = uint256_to_bytes(&BigInt::from(new_payload.len())).ok()?;

    // Fast path: trailing `bytes` parameter (matches `v4_dynamic_compiler::splice_trailing_abi_bytes`).
    if old_padded_end == call_data.len() {
        let mut out = vec![0u8; outgoing_offset + new_padded_len];
        out[..len_off].copy_from_slice(&call_data[..len_off]);
        out[len_off..outgoing_offset].copy_from_slice(&new_len_bytes);
        out[outgoing_offset..outgoing_offset + new_payload.len()].copy_from_slice(new_payload);
        return Some(out);
    }

    // Multi-dynamic-bytes path: verify top-level ABI head pointer to `my_rel = len_off - 4`
    // and adjust subsequent top-level dynamic offset pointers pointing at `>= old_padded_end - 4`.
    if !(len_off - 4).is_multiple_of(32) || !(old_padded_end - 4).is_multiple_of(32) {
        return None;
    }
    let my_rel = len_off - 4;
    let old_suffix_rel = old_padded_end - 4;
    let total_args_len = call_data.len() - 4;
    if !total_args_len.is_multiple_of(32) {
        return None;
    }

    // Locate the top-level head word equal to `my_rel` in `4..len_off`.
    let head_word_count = my_rel / 32;
    let mut my_head_idx: Option<usize> = None;
    for wi in 0..head_word_count {
        if read_u256_as_usize(call_data, 4 + wi * 32) == Some(my_rel) {
            if my_head_idx.is_some() {
                return None;
            }
            my_head_idx = Some(wi);
        }
    }
    let my_head_idx = my_head_idx?;

    // Every trailing dynamic section starting at `old_suffix_rel` must be referenced by a head
    // word appearing after `my_head_idx` and before the first dynamic tail (`my_rel`).
    let mut suffix_head_indices = Vec::<(usize, usize)>::new();
    let mut saw_exact_suffix_start = false;
    for wi in (my_head_idx + 1)..head_word_count {
        let Some(w) = read_u256_as_usize(call_data, 4 + wi * 32) else {
            continue;
        };
        if w > my_rel && w < old_suffix_rel {
            // Ambiguous pointer into the middle of our bytes payload!
            return None;
        }
        if w >= old_suffix_rel && w < total_args_len && w.is_multiple_of(32) {
            if w == old_suffix_rel {
                saw_exact_suffix_start = true;
            }
            suffix_head_indices.push((wi, w));
        }
    }
    if !saw_exact_suffix_start {
        return None;
    }

    let suffix = &call_data[old_padded_end..];
    let out_len = outgoing_offset
        .checked_add(new_padded_len)?
        .checked_add(suffix.len())?;
    let mut out = vec![0u8; out_len];
    out[..len_off].copy_from_slice(&call_data[..len_off]);
    out[len_off..outgoing_offset].copy_from_slice(&new_len_bytes);
    out[outgoing_offset..outgoing_offset + new_payload.len()].copy_from_slice(new_payload);
    out[outgoing_offset + new_padded_len..].copy_from_slice(suffix);

    let delta = (new_padded_len as isize).checked_sub(old_padded_len as isize)?;
    for (wi, old_rel) in suffix_head_indices {
        let updated_rel_isize = (old_rel as isize).checked_add(delta)?;
        if updated_rel_isize < 0 {
            return None;
        }
        let updated_bytes = uint256_to_bytes(&BigInt::from(updated_rel_isize as usize)).ok()?;
        let word_off = 4 + wi * 32;
        out[word_off..word_off + 32].copy_from_slice(&updated_bytes);
    }

    Some(out)
}

// ============================================================================
// Generic Hop-0 Callback Flash-Swap Analyzer & Compiler (Zero Protocol Hardcoding)
// ============================================================================

#[derive(Debug, Clone)]
enum Hop0SymVal {
    Const(BigInt),
    InAmt,
    CbWord { cd_off: usize },
    OnesCompCb { cd_off: usize },
    NegCbWord { cd_off: usize },
    Unknown,
}

fn eval_const_math_hop0(kind: u8, a: &BigInt, b: &BigInt) -> Option<BigInt> {
    let max = max_u256_bi();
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
            } else if a < &two_pow_255_bi() {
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
enum Hop0CbCaptureMode {
    NegInt,
    Uint,
}

#[derive(Debug, Clone)]
struct AnalyzedHop0Callback {
    target: String,
    incoming_offset: usize,
    outgoing_offset: usize,
    outer_patched_calldata: Vec<u8>,
    outer_patch_offsets: Vec<usize>,
    pay_token: String,
    pay_recipient: String,
    debt_cd_off: Option<usize>,
    credit_mode: Hop0CbCaptureMode,
    credit_cd_off: usize,
}

fn analyze_hop0_inner_cb(
    inner_prog: &[u8],
    expected_token_in_lower: &str,
    seeded_regs: &BTreeMap<usize, Hop0SymVal>,
) -> Option<(String, String, Option<usize>, Hop0CbCaptureMode, usize)> {
    if inner_prog.len() < 2 || inner_prog[0] != 1 {
        return None;
    }
    let max = max_u256_bi();
    let one = BigInt::from(1u8);
    let zero = BigInt::from(0u8);

    let mut regs: Vec<Hop0SymVal> = (0..16)
        .map(|idx| {
            seeded_regs.get(&idx).cloned().unwrap_or_else(|| {
                if idx == 0 {
                    Hop0SymVal::InAmt
                } else {
                    Hop0SymVal::Const(zero.clone())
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
                    regs[dst] = Hop0SymVal::Const(v);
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
                    (_, Hop0SymVal::Const(ca), Hop0SymVal::Const(cb)) => {
                        eval_const_math_hop0(kind, ca, cb)
                            .map_or(Hop0SymVal::Unknown, Hop0SymVal::Const)
                    }
                    (0, Hop0SymVal::OnesCompCb { cd_off }, Hop0SymVal::Const(cb))
                        if *cb == one =>
                    {
                        Hop0SymVal::NegCbWord { cd_off: *cd_off }
                    }
                    (0, Hop0SymVal::Const(ca), Hop0SymVal::OnesCompCb { cd_off })
                        if *ca == one =>
                    {
                        Hop0SymVal::NegCbWord { cd_off: *cd_off }
                    }
                    (0, Hop0SymVal::InAmt, Hop0SymVal::Const(cb)) if *cb == zero => {
                        Hop0SymVal::InAmt
                    }
                    (0, Hop0SymVal::Const(ca), Hop0SymVal::InAmt) if *ca == zero => {
                        Hop0SymVal::InAmt
                    }
                    (1, Hop0SymVal::Const(ca), Hop0SymVal::CbWord { cd_off }) if *ca == max => {
                        Hop0SymVal::OnesCompCb { cd_off: *cd_off }
                    }
                    (6, Hop0SymVal::CbWord { cd_off }, _) => {
                        Hop0SymVal::NegCbWord { cd_off: *cd_off }
                    }
                    _ => {
                        if kind == 1 {
                            if let (Hop0SymVal::NegCbWord { cd_off }, Hop0SymVal::Const(ref cb)) =
                                (&va, &vb)
                            {
                                if *cb == one {
                                    verified_neg_cb.insert(*cd_off);
                                }
                            } else if let (
                                Hop0SymVal::CbWord { cd_off },
                                Hop0SymVal::Const(ref cb),
                            ) = (&va, &vb)
                            {
                                if *cb == one && *cd_off >= 4 {
                                    verified_pos_cb.insert(*cd_off);
                                }
                            }
                        }
                        Hop0SymVal::Unknown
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
                regs[dst] = Hop0SymVal::Unknown;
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
                regs[dst] = Hop0SymVal::Unknown;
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
                regs[dst] = Hop0SymVal::CbWord { cd_off };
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
                if mode == 2 || p + patch_count * 4 + 3 > inner_prog.len() {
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
                    || data[0..4] != ERC20_TRANSFER_SELECTOR
                {
                    return None;
                }
                let pay_recipient = read_address_hex(data, 16)?;
                if patches.len() != 1 || patches[0].0 != 36 || patches[0].1 > 15 {
                    return None;
                }
                match &regs[patches[0].1] {
                    Hop0SymVal::CbWord { cd_off } => {
                        payment = Some((target, pay_recipient, Some(*cd_off)));
                    }
                    Hop0SymVal::InAmt | Hop0SymVal::Const(_) => {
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
    if neg_candidates.len() == 1 {
        return Some((
            pay_token,
            pay_recipient,
            debt_cd_off,
            Hop0CbCaptureMode::NegInt,
            neg_candidates[0],
        ));
    }
    let pos_candidates: Vec<usize> = verified_pos_cb
        .into_iter()
        .filter(|&off| Some(off) != debt_cd_off && (4..=0xffff).contains(&off))
        .collect();
    if pos_candidates.len() == 1 {
        return Some((
            pay_token,
            pay_recipient,
            debt_cd_off,
            Hop0CbCaptureMode::Uint,
            pos_candidates[0],
        ));
    }
    None
}

fn analyze_hop0_callback_leg(
    hop0: &CompiledExecutionLeg,
    total_amount_in: &BigInt,
) -> Option<AnalyzedHop0Callback> {
    if hop0.program.len() < 2 || hop0.program[0] != 1 {
        return None;
    }
    let token_in_lower = hop0.token_in.to_ascii_lowercase();
    let token_out_lower = hop0.token_out.to_ascii_lowercase();
    if token_in_lower == ZERO_ADDR_LOWER || token_out_lower == ZERO_ADDR_LOWER {
        return None;
    }
    if total_amount_in <= &BigInt::from(0u8) || total_amount_in > &max_u128_bi() {
        return None;
    }

    let zero = BigInt::from(0u8);
    let mut regs = vec![Hop0SymVal::Const(zero); 16];
    regs[0] = Hop0SymVal::Const(total_amount_in.clone());

    let mut found: Option<AnalyzedHop0Callback> = None;
    let mut p = 1usize;
    let mut steps = 0usize;
    while p < hop0.program.len() {
        steps += 1;
        if steps > 128 {
            return None;
        }
        let op = hop0.program[p];
        p += 1;
        match op {
            0 => {
                if p + 33 > hop0.program.len() {
                    return None;
                }
                let dst = hop0.program[p] as usize;
                let v = read_u256(&hop0.program, p + 1)?;
                p += 33;
                if dst > 15 {
                    return None;
                }
                regs[dst] = Hop0SymVal::Const(v);
            }
            2 => {
                if p + 4 > hop0.program.len() {
                    return None;
                }
                let kind = hop0.program[p];
                let dst = hop0.program[p + 1] as usize;
                let a = hop0.program[p + 2] as usize;
                let b = hop0.program[p + 3] as usize;
                p += 4;
                if dst > 15 || a > 15 || b > 15 {
                    return None;
                }
                regs[dst] = match (&regs[a], &regs[b]) {
                    (Hop0SymVal::Const(ca), Hop0SymVal::Const(cb)) => {
                        let r = eval_const_math_hop0(kind, ca, cb)?;
                        Hop0SymVal::Const(r)
                    }
                    _ => Hop0SymVal::Unknown,
                };
            }
            3 => {
                if p + 2 > hop0.program.len() {
                    return None;
                }
                let a = hop0.program[p] as usize;
                let b = hop0.program[p + 1] as usize;
                p += 2;
                if a > 15 || b > 15 {
                    return None;
                }
                if let (Hop0SymVal::Const(ca), Hop0SymVal::Const(cb)) = (&regs[a], &regs[b]) {
                    if ca != cb {
                        return None;
                    }
                }
            }
            4 => return None,
            5 => {
                if p + 1 > hop0.program.len() {
                    return None;
                }
                let dst = hop0.program[p] as usize;
                p += 1;
                if dst > 15 {
                    return None;
                }
                regs[dst] = Hop0SymVal::Unknown;
            }
            6 => {
                if p + 4 > hop0.program.len() {
                    return None;
                }
                let dst = hop0.program[p] as usize;
                p += 4;
                if dst > 15 {
                    return None;
                }
                regs[dst] = Hop0SymVal::Unknown;
            }
            7 | 8 | 10 => return None,
            9 => {
                if p + 33 > hop0.program.len() {
                    return None;
                }
                p += 33;
            }
            11 => {
                if p + 36 > hop0.program.len() {
                    return None;
                }
                p += 36;
            }
            1 => {
                if p + 29 > hop0.program.len() {
                    return None;
                }
                let target = read_address_hex(&hop0.program, p)?;
                let mode = hop0.program[p + 20];
                let value_reg = hop0.program[p + 21];
                let incoming = read_u24(&hop0.program, p + 22)?;
                let outgoing = read_u24(&hop0.program, p + 25)?;
                let patch_count = hop0.program[p + 28] as usize;
                p += 29;
                if mode == 2 || p + patch_count * 4 + 3 > hop0.program.len() {
                    return None;
                }
                let mut patches = Vec::with_capacity(patch_count);
                for _ in 0..patch_count {
                    let off = read_u24(&hop0.program, p)?;
                    let reg = hop0.program[p + 3] as usize;
                    p += 4;
                    if reg > 15 {
                        return None;
                    }
                    patches.push((off, reg));
                }
                let len = read_u24(&hop0.program, p)?;
                p += 3;
                if p + len > hop0.program.len() {
                    return None;
                }
                let raw_cd = &hop0.program[p..p + len];
                p += len;
                if mode == 1 {
                    continue;
                }
                if found.is_some()
                    || value_reg != 255
                    || incoming == 0
                    || incoming > 0xffff
                    || outgoing < 36
                    || outgoing > raw_cd.len()
                {
                    return None;
                }
                let script_len = read_u256_as_usize(raw_cd, outgoing - 32)?;
                if script_len < 38 || outgoing + script_len > raw_cd.len() {
                    return None;
                }
                let mut patched = raw_cd.to_vec();
                let mut outer_patch_offsets = Vec::new();
                let mut seeded_inner_regs = BTreeMap::<usize, Hop0SymVal>::new();
                for (offset, reg) in patches {
                    if offset < 4 || offset + 32 > patched.len() {
                        return None;
                    }
                    let Hop0SymVal::Const(v) = regs[reg].clone() else {
                        return None;
                    };
                    let word = uint256_to_bytes(&v).ok()?;
                    if offset < outgoing - 32 {
                        patched[offset..offset + 32].copy_from_slice(&word);
                        outer_patch_offsets.push(offset);
                    } else if offset >= outgoing {
                        let rel = offset - outgoing;
                        if rel == 1 {
                            seeded_inner_regs.insert(0, Hop0SymVal::Const(v.clone()));
                        } else if rel >= 38 {
                            let inner_val_off = rel - 36;
                            if inner_val_off >= 2
                                && patched.get(outgoing + 36 + inner_val_off - 2) == Some(&0)
                            {
                                if let Some(&dst_reg) =
                                    patched.get(outgoing + 36 + inner_val_off - 1)
                                {
                                    if dst_reg <= 15 {
                                        seeded_inner_regs
                                            .insert(dst_reg as usize, Hop0SymVal::Const(v.clone()));
                                    }
                                }
                            }
                        }
                        patched[offset..offset + 32].copy_from_slice(&word);
                    } else {
                        return None;
                    }
                }

                let nested_script = &patched[outgoing..outgoing + script_len];
                if nested_script.first() != Some(&0x0e) {
                    return None;
                }
                let inner_prog_len = read_u24(nested_script, 33)?;
                if 36 + inner_prog_len != nested_script.len() {
                    return None;
                }
                let inner_prog = &nested_script[36..36 + inner_prog_len];
                let (pay_token, pay_recipient, debt_cd_off, credit_mode, credit_cd_off) =
                    analyze_hop0_inner_cb(inner_prog, &token_in_lower, &seeded_inner_regs)?;
                if hop0.input_mode == Some(LegInputMode::Maximum) && debt_cd_off.is_none() {
                    return None;
                }

                found = Some(AnalyzedHop0Callback {
                    target,
                    incoming_offset: incoming,
                    outgoing_offset: outgoing,
                    outer_patched_calldata: patched,
                    outer_patch_offsets,
                    pay_token,
                    pay_recipient,
                    debt_cd_off,
                    credit_mode,
                    credit_cd_off,
                });
            }
            _ => return None,
        }
    }

    found
}

fn find_unique_executor_word_offset(
    payload: &[u8],
    max_exclusive_offset: usize,
    executor_lower: &str,
    forbidden_offsets: &[usize],
) -> Option<usize> {
    let exec_bytes = address_to_bytes(executor_lower).ok()?;
    let limit = max_exclusive_offset.min(payload.len());
    let mut found = None;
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

fn encode_compact_cb_debt_pay_v4(
    pay_token: &str,
    pay_recipient: &str,
    callback_caller_pool: &str,
    debt_cd_off: usize,
    cap_by_dyn_amt: bool,
) -> Option<Vec<u8>> {
    if debt_cd_off <= 0xff {
        let flags: u8 = if cap_by_dyn_amt { 0x80 } else { 0x00 };
        let tok = address_to_bytes(pay_token).ok()?;
        if pay_recipient.eq_ignore_ascii_case(callback_caller_pool) {
            let mut out = Vec::with_capacity(24);
            out.extend_from_slice(&[0x14, 0x05, flags, debt_cd_off as u8]);
            out.extend_from_slice(&tok);
            return Some(out);
        }
        let rec = address_to_bytes(pay_recipient).ok()?;
        let mut out = Vec::with_capacity(44);
        out.extend_from_slice(&[0x14, 0x06, flags, debt_cd_off as u8]);
        out.extend_from_slice(&tok);
        out.extend_from_slice(&rec);
        return Some(out);
    }
    None
}

fn build_erc20_transfer_calldata(to: &str, amount: &BigInt) -> Option<Vec<u8>> {
    let addr = address_to_bytes(to).ok()?;
    let amt = uint256_to_bytes(amount).ok()?;
    let mut out = Vec::with_capacity(68);
    out.extend_from_slice(&ERC20_TRANSFER_SELECTOR);
    out.extend_from_slice(&[0u8; 12]);
    out.extend_from_slice(&addr);
    out.extend_from_slice(&amt);
    Some(out)
}

fn build_balance_of_calldata(account: [u8; 20]) -> Vec<u8> {
    let mut out = Vec::with_capacity(36);
    out.extend_from_slice(&[0x70, 0xa0, 0x82, 0x31]);
    out.extend_from_slice(&[0u8; 12]);
    out.extend_from_slice(&account);
    out
}

fn leg_hex_mentions_addr(leg: &CompiledExecutionLeg, addr_lower: &str) -> bool {
    let needle = addr_lower.strip_prefix("0x").unwrap_or(addr_lower);
    leg.program_hex.to_ascii_lowercase().contains(needle)
}

fn wrap_with_profit_tail_script(
    cycle_core: &[u8],
    flash_token_lower: &str,
    executor_lower: &str,
    tail: &CompiledExecutionLeg,
    uses_dyn_base: bool,
) -> Option<Vec<u8>> {
    let one = BigInt::from(1u8);
    let max_u256 = max_u256_bi();
    if !uses_dyn_base {
        let mut converted = encode_dyn_snap_bal_v4(flash_token_lower).ok()?;
        converted.extend_from_slice(cycle_core);
        converted.extend_from_slice(&encode_dyn_delta_bal_v4(flash_token_lower).ok()?);
        converted.extend_from_slice(&runtime_program_script(&tail.program, &max_u256).ok()?);
        return encode_profit_delta_guard_v4(WETH_LOWER, &one, &converted).ok();
    }
    let exec_bytes = address_to_bytes(executor_lower).ok()?;
    let bal_cd = build_balance_of_calldata(exec_bytes);
    let sub_cd = build_subscript_calldata_bytes(cycle_core).ok()?;
    let mut prog = RuntimeAmountProgram::new();
    prog.call(
        flash_token_lower,
        &bal_cd,
        &RuntimeCallSpec {
            is_static: true,
            ..RuntimeCallSpec::default()
        },
    )
    .ok()?;
    prog.load(1, 0).ok()?;
    prog.direct_call(executor_lower, &sub_cd).ok()?;
    prog.call(
        flash_token_lower,
        &bal_cd,
        &RuntimeCallSpec {
            is_static: true,
            ..RuntimeCallSpec::default()
        },
    )
    .ok()?;
    prog.load(2, 0).ok()?;
    prog.math(MathOp::Sub, 3, 2, 1).ok()?;
    prog.constant(4, &one).ok()?;
    prog.math(MathOp::Sub, 4, 3, 4).ok()?;
    prog.run(&tail.program, 3, 5, false).ok()?;
    let prog_bytes = prog.bytes().ok()?;
    let wrapped = runtime_program_script(&prog_bytes, &one).ok()?;
    encode_profit_delta_guard_v4(WETH_LOWER, &one, &wrapped).ok()
}

/// Chunk compilation strategy controlling push-transfer hoisting and `hop0` flash-callback splicing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChunkCompileMode {
    /// Hoist leading `ERC20.transfer(recipient, reg[0])` once before the chunk loop (and
    /// direct-pipe `hop0` output straight into `recipient` when structurally safe), inlining
    /// single-call tails and splicing `hop0` flash-callbacks when eligible.
    HoistedPush,
    /// Universal per-chunk wrapper (`build_chunked_execution_leg` with `program.run` per chunk),
    /// still permitting `hop0` flash-callback splicing without hoisting push transfers.
    PerChunk,
    /// Strictly routes through `build_chunked_execution_leg` +
    /// `BackrunRouteCompiler::build_plan_root_for_amount` + `compile_plan_calldata_bytes`.
    StandardPlanOnly,
}

/// Compiled legs & funding extracted once from [`BackrunRouteCompiler`] for a cycle.
#[derive(Debug, Clone)]
pub struct ExtractedCycleLegs {
    pub flash_token: String,
    pub profit_token: String,
    pub legs: Vec<CompiledExecutionLeg>,
    pub profit_tail_leg: Option<CompiledExecutionLeg>,
    pub funding: FundingChoice,
}

/// Compiled chunked cycle execution output ready for REVM simulation and `V5Dynamic0x17` settlement.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CompiledChunkedCycle {
    pub calldata: Vec<u8>,
    pub chunk_leg_idx: usize,
    pub chunk_count: usize,
    pub total_amount_in: BigInt,
    pub flash_token: String,
    pub profit_token: String,
    pub funding_source: String,
    pub mode: ChunkCompileMode,
    pub used_hop0_flash_swap: bool,
    pub used_hoisted_push: bool,
    pub used_direct_pipe: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireFlowLeg {
    token_in: String,
    token_out: String,
    program: String,
    #[serde(default)]
    input_mode: Option<String>,
}

fn parse_wire_legs(raw_json: &str) -> Result<Vec<CompiledExecutionLeg>, String> {
    let wire: Vec<WireFlowLeg> =
        serde_json::from_str(raw_json).map_err(|e| format!("parse flow legs json: {e}"))?;
    let mut out = Vec::with_capacity(wire.len());
    for w in wire {
        let program = hex_to_bytes(&w.program)?;
        let input_mode = match w.input_mode.as_deref() {
            None => None,
            Some("maximum") => Some(LegInputMode::Maximum),
            Some(other) => return Err(format!("unsupported flow leg inputMode: {other}")),
        };
        out.push(CompiledExecutionLeg {
            token_in: w.token_in,
            token_out: w.token_out,
            program,
            program_hex: w.program,
            input_mode,
            variant_id: None,
            is_dynamic_signed: false,
            used_rate_fallback: false,
        });
    }
    Ok(out)
}

fn find_flow_node(root: &ResolvedPlanNode) -> Option<&ResolvedPlanNode> {
    if root.adapter_id == "runtime-amount-flow" {
        return Some(root);
    }
    root.children
        .iter()
        .find(|c| c.adapter_id == "runtime-amount-flow")
}

/// Extracts compiled cycle legs, optional profit-tail leg, and non-conflicting [`FundingChoice`]
/// directly from [`BackrunRouteCompiler`]'s public API.
pub fn extract_cycle_legs_from_compiler(
    compiler: &BackrunRouteCompiler,
    edge_ids: &[String],
    reference_amount_in: &BigInt,
    profit_tail_edge_id: Option<&str>,
) -> Result<ExtractedCycleLegs, String> {
    let (plan, _unchunked_calldata, funding) = compiler.compile_cycle_execution_with_funding(
        edge_ids,
        reference_amount_in,
        profit_tail_edge_id,
    )?;
    let flow_node = find_flow_node(&plan.root)
        .ok_or_else(|| "compiled plan missing runtime-amount-flow node".to_string())?;
    let legs_json = match flow_node.params.get("legs") {
        Some(ResolvedParam::String(s)) => s.as_str(),
        _ => return Err("runtime-amount-flow missing legs param".to_string()),
    };
    let legs = parse_wire_legs(legs_json)?;
    if legs.len() < 2 {
        return Err(format!("expected >= 2 cycle legs, got {}", legs.len()));
    }
    let profit_tail_leg = match flow_node.params.get("profitTailLegs") {
        Some(ResolvedParam::String(s)) => parse_wire_legs(s)?.into_iter().next(),
        _ => None,
    };
    let flash_token = flow_node.token_in.clone();
    let profit_token = plan.profit_token;
    Ok(ExtractedCycleLegs {
        flash_token,
        profit_token,
        legs,
        profit_tail_leg,
        funding,
    })
}

fn try_compile_hop0_flash_chunked_script(
    compiler: &BackrunRouteCompiler,
    extracted: &ExtractedCycleLegs,
    chunk_leg_idx: usize,
    chunk_count: usize,
    total_amount_in: &BigInt,
    mode: ChunkCompileMode,
) -> Option<(Vec<u8>, bool /* used_hoisted */, bool /* used_direct_pipe */)> {
    if mode == ChunkCompileMode::StandardPlanOnly
        || !compiler.v4_dynamic_supported()
        || chunk_leg_idx == 0
        || chunk_leg_idx >= extracted.legs.len()
    {
        return None;
    }

    let mut hop0 = analyze_hop0_callback_leg(&extracted.legs[0], total_amount_in)?;

    // Reject reentrancy onto the hop0 pool by any downstream leg or profit tail.
    if extracted
        .legs
        .iter()
        .skip(1)
        .any(|l| leg_hex_mentions_addr(l, &hop0.target))
    {
        return None;
    }
    if extracted
        .profit_tail_leg
        .as_ref()
        .is_some_and(|t| leg_hex_mentions_addr(t, &hop0.target))
    {
        return None;
    }

    let executor_lower = compiler.executor_address.to_ascii_lowercase();
    let flash_token_lower = extracted.flash_token.to_ascii_lowercase();

    let mut used_hoisted = false;
    let mut used_direct_pipe = false;

    let mut downstream_legs: Vec<CompiledExecutionLeg> = extracted.legs[1..].to_vec();
    let target_downstream_idx = chunk_leg_idx - 1;

    if mode == ChunkCompileMode::HoistedPush {
        if let Some(decomp) = try_decompose_leading_push_transfer(&downstream_legs[target_downstream_idx]) {
            // Direct-pipe `hop0` output into `push_recipient` when chunked leg is hop 1 (`idx == 1`)
            // and `hop0` has a unique unpatched `executor` recipient word.
            let can_direct_pipe = target_downstream_idx == 0
                && !decomp.push_recipient.eq_ignore_ascii_case(&hop0.target)
                && !decomp.push_recipient.eq_ignore_ascii_case(&flash_token_lower)
                && !decomp
                    .push_recipient
                    .eq_ignore_ascii_case(&extracted.legs[0].token_out);

            let pipe_word_off = if can_direct_pipe {
                find_unique_executor_word_offset(
                    &hop0.outer_patched_calldata,
                    hop0.outgoing_offset.saturating_sub(32),
                    &executor_lower,
                    &hop0.outer_patch_offsets,
                )
            } else {
                None
            };

            if let Some(rec_off) = pipe_word_off {
                let rec_bytes = address_to_bytes(&decomp.push_recipient).ok()?;
                let (piped_leg, _) = try_build_hoisted_chunked_execution_leg(
                    &downstream_legs[target_downstream_idx],
                    chunk_count,
                    true,
                )
                .ok()??;
                hop0.outer_patched_calldata[rec_off + 12..rec_off + 32]
                    .copy_from_slice(&rec_bytes);
                downstream_legs[target_downstream_idx] = piped_leg;
                used_hoisted = true;
                used_direct_pipe = true;
            } else if let Some((hoisted_leg, _)) = try_build_hoisted_chunked_execution_leg(
                &downstream_legs[target_downstream_idx],
                chunk_count,
                false,
            )
            .ok()?
            {
                downstream_legs[target_downstream_idx] = hoisted_leg;
                used_hoisted = true;
            } else {
                downstream_legs[target_downstream_idx] =
                    build_chunked_execution_leg(&downstream_legs[target_downstream_idx], chunk_count)
                        .ok()?;
            }
        } else {
            downstream_legs[target_downstream_idx] =
                build_chunked_execution_leg(&downstream_legs[target_downstream_idx], chunk_count)
                    .ok()?;
        }
    } else {
        downstream_legs[target_downstream_idx] =
            build_chunked_execution_leg(&downstream_legs[target_downstream_idx], chunk_count)
                .ok()?;
    }

    let max_u256 = max_u256_bi();
    let mut cb_script = match hop0.credit_mode {
        Hop0CbCaptureMode::NegInt => encode_dyn_cb_neg_int_v4(hop0.credit_cd_off as f64).ok()?,
        Hop0CbCaptureMode::Uint => encode_dyn_cb_uint_v4(hop0.credit_cd_off as f64).ok()?,
    };

    let mut uses_dyn_base = false;
    for (idx, leg) in downstream_legs.iter().enumerate() {
        let is_last = idx + 1 == downstream_legs.len();
        if is_last {
            cb_script.extend_from_slice(&runtime_program_script(&leg.program, &max_u256).ok()?);
        } else {
            uses_dyn_base = true;
            cb_script.extend_from_slice(&encode_dyn_snap_bal_v4(&leg.token_out).ok()?);
            cb_script.extend_from_slice(&runtime_program_script(&leg.program, &max_u256).ok()?);
            cb_script.extend_from_slice(&encode_dyn_delta_bal_v4(&leg.token_out).ok()?);
        }
    }

    if let Some(debt_cd_off) = hop0.debt_cd_off {
        let cap_by_dyn = extracted.legs[0].input_mode == Some(LegInputMode::Maximum);
        if cap_by_dyn {
            cb_script.extend_from_slice(&encode_dyn_const_v4(total_amount_in).ok()?);
        }
        let pay_op = encode_compact_cb_debt_pay_v4(
            &hop0.pay_token,
            &hop0.pay_recipient,
            &hop0.target,
            debt_cd_off,
            cap_by_dyn,
        )?;
        cb_script.extend_from_slice(&pay_op);
    } else {
        let repay_cd = build_erc20_transfer_calldata(&hop0.pay_recipient, total_amount_in)?;
        cb_script.extend_from_slice(&encode_call(&hop0.pay_token, &repay_cd).ok()?);
    }

    let spliced = splice_abi_dynamic_bytes_param(
        &hop0.outer_patched_calldata,
        hop0.outgoing_offset,
        &cb_script,
    )?;
    if spliced.len() > 0xffff {
        return None;
    }
    let hop0_call = encode_call_cb(hop0.incoming_offset as f64, &hop0.target, &spliced).ok()?;
    let final_script = if let Some(ref tail) = extracted.profit_tail_leg {
        wrap_with_profit_tail_script(
            &hop0_call,
            &flash_token_lower,
            &executor_lower,
            tail,
            uses_dyn_base,
        )?
    } else {
        encode_profit_delta_guard_v4(&flash_token_lower, &BigInt::from(1u8), &hop0_call).ok()?
    };

    Some((final_script, used_hoisted, used_direct_pipe))
}

/// Compiles a pre-extracted cycle into chunked `BotVM v5` calldata at `(chunk_leg_idx, chunk_count, total_amount_in)`.
#[allow(clippy::too_many_arguments)]
pub fn compile_chunked_cycle_from_legs(
    compiler: &BackrunRouteCompiler,
    extracted: &ExtractedCycleLegs,
    chunk_leg_idx: usize,
    chunk_count: usize,
    total_amount_in: &BigInt,
    mode: ChunkCompileMode,
) -> Result<CompiledChunkedCycle, String> {
    validate_chunk_count(chunk_count)?;
    if total_amount_in <= &BigInt::from(0u8) {
        return Err(format!(
            "total_amount_in must be positive: {total_amount_in}"
        ));
    }
    let _ = checked_uint256_add_one(total_amount_in)?;
    if chunk_leg_idx >= extracted.legs.len() {
        return Err(format!(
            "chunk_leg_idx {chunk_leg_idx} out of bounds for {}-leg cycle",
            extracted.legs.len()
        ));
    }

    // Attempt zero-flashloan `hop0` callback splice when `chunk_leg_idx >= 1`.
    if let Some((script, used_hoisted, used_direct_pipe)) = try_compile_hop0_flash_chunked_script(
        compiler,
        extracted,
        chunk_leg_idx,
        chunk_count,
        total_amount_in,
        mode,
    ) {
        let calldata = if compiler.prefer_raw_entry && can_use_raw_execute_calldata(&script) {
            build_raw_execute_calldata_bytes(&script)?
        } else {
            build_execute_calldata_bytes(&script)
        };
        return Ok(CompiledChunkedCycle {
            calldata,
            chunk_leg_idx,
            chunk_count,
            total_amount_in: total_amount_in.clone(),
            flash_token: extracted.flash_token.clone(),
            profit_token: extracted.profit_token.clone(),
            funding_source: "hop0-flash-callback".to_string(),
            mode,
            used_hop0_flash_swap: true,
            used_hoisted_push: used_hoisted,
            used_direct_pipe,
        });
    }

    // Standard BackrunRouteCompiler plan path (supports `chunk_leg_idx == 0`, Morpho/Balancer,
    // standing balance, and any 2..6-hop cycle!).
    let mut legs = extracted.legs.clone();
    let mut used_hoisted = false;
    if mode == ChunkCompileMode::HoistedPush {
        if let Some((hoisted_leg, _)) =
            try_build_hoisted_chunked_execution_leg(&legs[chunk_leg_idx], chunk_count, false)?
        {
            legs[chunk_leg_idx] = hoisted_leg;
            used_hoisted = true;
        } else {
            legs[chunk_leg_idx] =
                build_chunked_execution_leg(&legs[chunk_leg_idx], chunk_count)?;
        }
    } else {
        legs[chunk_leg_idx] = build_chunked_execution_leg(&legs[chunk_leg_idx], chunk_count)?;
    }

    let root = compiler.build_plan_root_for_amount(
        &extracted.flash_token,
        total_amount_in,
        &legs,
        extracted.profit_tail_leg.as_ref(),
        &extracted.funding,
    )?;
    let calldata = compiler.compile_plan_calldata_bytes(&root)?;
    let funding_source = extracted
        .funding
        .funding_id
        .clone()
        .unwrap_or_else(|| extracted.funding.action_adapter_id.clone());

    Ok(CompiledChunkedCycle {
        calldata,
        chunk_leg_idx,
        chunk_count,
        total_amount_in: total_amount_in.clone(),
        flash_token: extracted.flash_token.clone(),
        profit_token: extracted.profit_token.clone(),
        funding_source,
        mode,
        used_hop0_flash_swap: false,
        used_hoisted_push: used_hoisted,
        used_direct_pipe: false,
    })
}

/// Compiles any `(chunk_leg_idx, chunk_count, total_amount_in)` cycle directly via
/// [`BackrunRouteCompiler`] with the chosen [`ChunkCompileMode`].
#[allow(clippy::too_many_arguments)]
pub fn compile_chunked_cycle_execution_with_mode(
    compiler: &BackrunRouteCompiler,
    edge_ids: &[String],
    chunk_leg_idx: usize,
    chunk_count: usize,
    total_amount_in: &BigInt,
    profit_tail_edge_id: Option<&str>,
    mode: ChunkCompileMode,
) -> Result<CompiledChunkedCycle, String> {
    validate_chunk_count(chunk_count)?;
    let extracted = extract_cycle_legs_from_compiler(
        compiler,
        edge_ids,
        total_amount_in,
        profit_tail_edge_id,
    )?;
    compile_chunked_cycle_from_legs(
        compiler,
        &extracted,
        chunk_leg_idx,
        chunk_count,
        total_amount_in,
        mode,
    )
}

/// Compiles any `(chunk_leg_idx, chunk_count, total_amount_in)` cycle into exact `BotVM v5`
/// calldata using default gas-optimal black-box compilation (`ChunkCompileMode::HoistedPush`,
/// automatically falling back to `PerChunk` `program.run` and standard plan compilation when
/// push-transfer hoisting or `hop0` flash-callback splicing does not structurally apply).
pub fn compile_chunked_cycle_execution(
    compiler: &BackrunRouteCompiler,
    edge_ids: &[String],
    chunk_leg_idx: usize,
    chunk_count: usize,
    total_amount_in: &BigInt,
    profit_tail_edge_id: Option<&str>,
) -> Result<CompiledChunkedCycle, String> {
    compile_chunked_cycle_execution_with_mode(
        compiler,
        edge_ids,
        chunk_leg_idx,
        chunk_count,
        total_amount_in,
        profit_tail_edge_id,
        ChunkCompileMode::HoistedPush,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::constants::{
        ADDR_USDC, ADDR_WETH, BOTVM_V4_DYNAMIC_OPCODES_MAGIC_HEX,
        BOTVM_V5_DYNAMIC_SWEEP_MAGIC_HEX,
    };
    use crate::execution_policy::ExecutionLegSession;
    use crate::route_compiler::RouteEdgeDescriptor;
    use crate::template_cache::CycleTemplateCache;
    use std::sync::Arc;

    const TEST_EXECUTOR: &str = "0xc02fc3e648d963f146f60bceb3c5a5488eb333e9";
    const TEST_OWNER: &str = "0xb8578b6de173c8554ff0390db5a7effa567dda3c";
    const TEST_POOL_A: &str = "0x1111111111111111111111111111111111111111";
    const TEST_POOL_B: &str = "0x2222222222222222222222222222222222222222";

    fn mock_push_swap_leg(token_in: &str, token_out: &str, pool: &str) -> CompiledExecutionLeg {
        let mut p = RuntimeAmountProgram::new();
        let xfer = build_erc20_transfer_calldata(pool, &BigInt::from(0u8)).expect("xfer");
        p.call(
            token_in,
            &xfer,
            &RuntimeCallSpec {
                patches: vec![CallPatchSpec { offset: 36, reg: 0 }],
                ..RuntimeCallSpec::default()
            },
        )
        .expect("push call");
        // Generic 3-word swap(address tokenIn, address tokenOut, uint256 amountIn)
        let mut swap_cd = vec![0u8; 4 + 96];
        swap_cd[0..4].copy_from_slice(&[0xaa, 0xbb, 0xcc, 0xdd]);
        swap_cd[16..36].copy_from_slice(&address_to_bytes(token_in).expect("tin"));
        swap_cd[48..68].copy_from_slice(&address_to_bytes(token_out).expect("tout"));
        p.call(
            pool,
            &swap_cd,
            &RuntimeCallSpec {
                patches: vec![CallPatchSpec { offset: 68, reg: 0 }],
                ..RuntimeCallSpec::default()
            },
        )
        .expect("swap call");
        let bytes = p.bytes().expect("bytes");
        CompiledExecutionLeg {
            token_in: token_in.to_string(),
            token_out: token_out.to_string(),
            program_hex: bytes_to_hex(&bytes),
            program: bytes,
            input_mode: None,
            variant_id: Some("mock-push".to_string()),
            is_dynamic_signed: false,
            used_rate_fallback: false,
        }
    }

    fn mock_multi_bytes_callback_hop0_leg(
        token_in: &str,
        token_out: &str,
        pool: &str,
        executor: &str,
    ) -> CompiledExecutionLeg {
        // Inner callback program:
        //   r1 = calldata[4] (debt)
        //   r2 = calldata[36] (negative credit)
        //   r3 = -r2; r4 = r3 - 1 (verifies credit >= 1)
        //   transfer(pool, r1)
        let mut inner = RuntimeAmountProgram::new();
        inner
            .calldata(1, 4)
            .expect("cd debt")
            .calldata(2, 36)
            .expect("cd credit")
            .math(MathOp::Neg, 3, 2, 2)
            .expect("neg credit")
            .constant(4, &BigInt::from(1u8))
            .expect("const 1")
            .math(MathOp::Sub, 5, 3, 4)
            .expect("credit >= 1");
        let repay = build_erc20_transfer_calldata(pool, &BigInt::from(0u8)).expect("repay");
        inner
            .call(
                token_in,
                &repay,
                &RuntimeCallSpec {
                    patches: vec![CallPatchSpec { offset: 36, reg: 1 }],
                    ..RuntimeCallSpec::default()
                },
            )
            .expect("repay call");
        let inner_bytes = inner.bytes().expect("inner bytes");
        let nested_0e =
            runtime_program_script(&inner_bytes, &BigInt::from(0u8)).expect("nested 0e");
        let padded_cb_len = (nested_0e.len() + 31) & !31;

        // Outer swap(address recipient, uint256 amtIn, bytes cbData, bytes hookData)
        // Head: 4 words (128 bytes) -> cbData at rel 0x80 (off 132 len, 164 data)
        // hookData at rel 0x80 + 32 + padded_cb_len (empty 32-byte zero length word)
        let off_cb = 128usize;
        let off_hook = off_cb + 32 + padded_cb_len;
        let mut cd = vec![0u8; 4 + off_hook + 32];
        cd[0..4].copy_from_slice(&[0x12, 0x34, 0x56, 0x78]);
        cd[16..36].copy_from_slice(&address_to_bytes(executor).expect("exec"));
        // word[1] @ 36 = amtIn (patched by reg 0)
        cd[68..100].copy_from_slice(&uint256_to_bytes(&BigInt::from(off_cb)).expect("off_cb"));
        cd[100..132]
            .copy_from_slice(&uint256_to_bytes(&BigInt::from(off_hook)).expect("off_hook"));
        cd[132..164]
            .copy_from_slice(&uint256_to_bytes(&BigInt::from(nested_0e.len())).expect("cb len"));
        cd[164..164 + nested_0e.len()].copy_from_slice(&nested_0e);

        let mut outer = RuntimeAmountProgram::new();
        outer
            .call(
                pool,
                &cd,
                &RuntimeCallSpec {
                    patches: vec![
                        CallPatchSpec { offset: 36, reg: 0 },
                        CallPatchSpec {
                            offset: 165,
                            reg: 0,
                        },
                    ],
                    callback: Some(crate::runtime_amount_program::CallCallbackSpec {
                        incoming_offset: 132,
                        outgoing_offset: 164,
                    }),
                    ..RuntimeCallSpec::default()
                },
            )
            .expect("outer cb call");
        let bytes = outer.bytes().expect("outer bytes");
        CompiledExecutionLeg {
            token_in: token_in.to_string(),
            token_out: token_out.to_string(),
            program_hex: bytes_to_hex(&bytes),
            program: bytes,
            input_mode: Some(LegInputMode::Maximum),
            variant_id: Some("mock-cb-hop0".to_string()),
            is_dynamic_signed: false,
            used_rate_fallback: false,
        }
    }

    type EvalVmCalls = (usize, Vec<(String, Vec<u8>)>);

    /// Minimal deterministic interpreter over `RuntimeAmountProgram` v1 verifying exact chunk
    /// arithmetic, instruction count bounds, and external call arguments.
    fn eval_runtime_program_calls(
        program: &[u8],
        seed_reg0: &BigInt,
    ) -> Result<EvalVmCalls, String> {
        if program.len() < 2 || program[0] != 1 {
            return Err("bad version".to_string());
        }
        let mut regs = vec![BigInt::from(0u8); 16];
        regs[0] = seed_reg0.clone();
        let mut calls = Vec::new();
        let mut p = 1usize;
        let mut count = 0usize;
        while p < program.len() {
            count += 1;
            if count > 128 {
                return Err("instruction limit exceeded".to_string());
            }
            let op = program[p];
            p += 1;
            match op {
                0 => {
                    let dst = program[p] as usize;
                    let v = read_u256(program, p + 1).ok_or("const")?;
                    regs[dst] = v;
                    p += 33;
                }
                2 => {
                    let kind = program[p];
                    let dst = program[p + 1] as usize;
                    let a = program[p + 2] as usize;
                    let b = program[p + 3] as usize;
                    regs[dst] = eval_const_math_hop0(kind, &regs[a], &regs[b]).ok_or("math")?;
                    p += 4;
                }
                5 => {
                    let dst = program[p] as usize;
                    regs[dst] = BigInt::from(12_345u64);
                    p += 1;
                }
                8 => {
                    let in_r = program[p] as usize;
                    let out_r = program[p + 1] as usize;
                    let len = read_u24(program, p + 3).ok_or("run len")?;
                    let sub = &program[p + 6..p + 6 + len];
                    let (_, sub_calls) = eval_runtime_program_calls(sub, &regs[in_r])?;
                    calls.extend(sub_calls);
                    regs[out_r] = regs[in_r].clone();
                    p += 6 + len;
                }
                1 => {
                    let tgt = read_address_hex(program, p).ok_or("tgt")?;
                    let mode = program[p + 20];
                    let patch_count = program[p + 28] as usize;
                    p += 29 + if mode == 2 { 3 } else { 0 };
                    let mut patches = Vec::with_capacity(patch_count);
                    for _ in 0..patch_count {
                        patches.push((read_u24(program, p).ok_or("poff")?, program[p + 3] as usize));
                        p += 4;
                    }
                    let dlen = read_u24(program, p).ok_or("dlen")?;
                    p += 3;
                    let mut data = program[p..p + dlen].to_vec();
                    p += dlen;
                    for (off, reg) in patches {
                        let w = uint256_to_bytes(&regs[reg])?;
                        data[off..off + 32].copy_from_slice(&w);
                    }
                    calls.push((tgt, data));
                }
                other => return Err(format!("unexpected opcode in test vm: {other}")),
            }
        }
        Ok((count, calls))
    }

    struct MapLegSession {
        executor: String,
        legs: BTreeMap<String, CompiledExecutionLeg>,
    }

    impl ExecutionLegSession for MapLegSession {
        fn executor(&self) -> &str {
            &self.executor
        }
        fn is_prepared(&self, edge_id: &str) -> bool {
            self.legs.contains_key(edge_id)
        }
        fn prepare_edges(&self, _edge_ids: &[String]) -> Result<usize, String> {
            Ok(self.legs.len())
        }
        fn execution_variant_ids(&self, _edge_id: &str) -> Vec<String> {
            vec!["default".to_string()]
        }
        fn compile_execution_leg(
            &self,
            edge_id: &str,
            _executor: &str,
            _variant_id: Option<&str>,
        ) -> Option<CompiledExecutionLeg> {
            self.legs.get(edge_id).cloned()
        }
    }

    #[test]
    fn build_chunked_leg_exact_conservation_and_bounds() {
        let weth = format!("{ADDR_WETH:#x}");
        let usdc = format!("{ADDR_USDC:#x}");
        let base_leg = mock_push_swap_leg(&usdc, &weth, TEST_POOL_B);

        // Reject out-of-range chunk counts.
        assert_eq!(MAX_BLACKBOX_CHUNKS, 32);
        assert!(build_chunked_execution_leg(&base_leg, 0).is_err());
        assert!(build_chunked_execution_leg(&base_leg, 1).is_err());
        assert!(build_chunked_execution_leg(&base_leg, MAX_BLACKBOX_CHUNKS + 1).is_err());

        // Exact 0 wei conservation across all N in 2..=32 and non-divisible amounts.
        let test_totals = [
            BigInt::from(17u64),
            BigInt::from(1_000_000_003u64),
            BigInt::from(21_117_866_268u64),
            BigInt::from(14_901_233_182_443_890_977u128),
        ];

        for n in MIN_BLACKBOX_CHUNKS..=MAX_BLACKBOX_CHUNKS {
            let chunked = build_chunked_execution_leg(&base_leg, n).expect("build chunked");
            assert_eq!(chunked.token_in, base_leg.token_in);
            assert_eq!(chunked.token_out, base_leg.token_out);

            for total in &test_totals {
                let (instr_count, calls) =
                    eval_runtime_program_calls(&chunked.program, total).expect("vm eval");
                assert_eq!(instr_count, 5 + n);
                assert!(instr_count <= 5 + MAX_BLACKBOX_CHUNKS);
                assert!(instr_count <= 128);
                // 2 external calls (transfer + swap) per chunk.
                assert_eq!(calls.len(), 2 * n);
                let mut sum_transfers = BigInt::from(0u8);
                let mut sum_swaps = BigInt::from(0u8);
                for i in 0..n {
                    let xfer_amt = read_u256(&calls[2 * i].1, 36).expect("xfer amt");
                    let swap_amt = read_u256(&calls[2 * i + 1].1, 68).expect("swap amt");
                    assert_eq!(xfer_amt, swap_amt);
                    sum_transfers += xfer_amt;
                    sum_swaps += swap_amt;
                }
                assert_eq!(&sum_transfers, total, "0 wei transfer conservation failed for N={n}");
                assert_eq!(&sum_swaps, total, "0 wei swap conservation failed for N={n}");
            }
        }
    }

    #[test]
    fn hoisted_push_transfer_conserves_exact_total_and_inlines_swaps() {
        let weth = format!("{ADDR_WETH:#x}");
        let usdc = format!("{ADDR_USDC:#x}");
        let base_leg = mock_push_swap_leg(&usdc, &weth, TEST_POOL_B);

        let (hoisted, recipient) = try_build_hoisted_chunked_execution_leg(&base_leg, 12, false)
            .expect("ok")
            .expect("hoistable");
        assert_eq!(recipient, TEST_POOL_B);

        let total = BigInt::from(21_117_866_275u64); // not divisible by 12
        let (instr_count, calls) =
            eval_runtime_program_calls(&hoisted.program, &total).expect("vm eval");
        assert_eq!(instr_count, 6 + 12);
        // 1 hoisted push transfer + 12 inlined swaps!
        assert_eq!(calls.len(), 13);
        let pushed = read_u256(&calls[0].1, 36).expect("pushed");
        assert_eq!(pushed, total);
        let mut sum_swaps = BigInt::from(0u8);
        for c in calls.iter().skip(1) {
            assert_eq!(c.0, TEST_POOL_B);
            sum_swaps += read_u256(&c.1, 68).expect("swap amt");
        }
        assert_eq!(sum_swaps, total);

        // With `skip_leading_push = true` (direct-piped from hop0), zero ERC-20 transfers emitted.
        let (piped, _) = try_build_hoisted_chunked_execution_leg(&base_leg, 12, true)
            .expect("ok")
            .expect("piped");
        let (piped_instrs, piped_calls) =
            eval_runtime_program_calls(&piped.program, &total).expect("vm eval");
        assert_eq!(piped_instrs, 5 + 12);
        assert_eq!(piped_calls.len(), 12);
        let piped_sum: BigInt = piped_calls
            .iter()
            .map(|c| read_u256(&c.1, 68).expect("amt"))
            .sum();
        assert_eq!(piped_sum, total);
    }

    #[test]
    fn splice_abi_dynamic_bytes_handles_trailing_and_multi_bytes() {
        let weth = format!("{ADDR_WETH:#x}");
        let usdc = format!("{ADDR_USDC:#x}");
        let hop0 = mock_multi_bytes_callback_hop0_leg(&weth, &usdc, TEST_POOL_A, TEST_EXECUTOR);
        let analyzed =
            analyze_hop0_callback_leg(&hop0, &BigInt::from(1_000_000_000_000_000_000u128))
                .expect("analyze multi-bytes hop0");

        let new_payload = vec![0xab; 90]; // padded to 96 bytes
        let spliced = splice_abi_dynamic_bytes_param(
            &analyzed.outer_patched_calldata,
            analyzed.outgoing_offset,
            &new_payload,
        )
        .expect("splice multi-bytes");

        // Verify updated length word, payload bytes, updated hookData offset, and trailing 32 zero bytes.
        assert_eq!(
            read_u256_as_usize(&spliced, analyzed.outgoing_offset - 32),
            Some(90)
        );
        assert_eq!(
            &spliced[analyzed.outgoing_offset..analyzed.outgoing_offset + 90],
            &new_payload[..]
        );
        let expected_hook_rel = (analyzed.outgoing_offset - 32 - 4) + 32 + 96;
        assert_eq!(read_u256_as_usize(&spliced, 100), Some(expected_hook_rel));
        assert_eq!(spliced.len(), 4 + expected_hook_rel + 32);
        assert!(spliced[4 + expected_hook_rel..].iter().all(|&b| b == 0));
    }

    #[test]
    fn compile_chunked_cycle_works_at_hop0_and_hop1_with_morpho_and_hop0_callback() {
        let weth = format!("{ADDR_WETH:#x}");
        let usdc = format!("{ADDR_USDC:#x}");
        let leg0 = mock_multi_bytes_callback_hop0_leg(&weth, &usdc, TEST_POOL_A, TEST_EXECUTOR);
        let leg1 = mock_push_swap_leg(&usdc, &weth, TEST_POOL_B);

        let mut map = BTreeMap::new();
        map.insert("e0".to_string(), leg0);
        map.insert("e1".to_string(), leg1);

        let session = Arc::new(MapLegSession {
            executor: TEST_EXECUTOR.to_string(),
            legs: map,
        });
        let cache = Arc::new(CycleTemplateCache::new(16));
        let v5_runtime = format!(
            "0x6000{BOTVM_V4_DYNAMIC_OPCODES_MAGIC_HEX}{BOTVM_V5_DYNAMIC_SWEEP_MAGIC_HEX}"
        );
        let mut compiler = BackrunRouteCompiler::new(
            TEST_EXECUTOR.to_string(),
            TEST_OWNER.to_string(),
            Some(v5_runtime),
            true,
            session,
            cache,
        );
        compiler.register_edge(RouteEdgeDescriptor {
            edge_id: "e0".to_string(),
            pool_address: TEST_POOL_A.to_string(),
            token_in: weth.clone(),
            token_out: usdc.clone(),
            instance_key: "pool-a".to_string(),
            resources: vec!["pool-a".to_string()],
            conflict_resources: vec!["pool-a".to_string()],
            leaves_standing_position: false,
            is_dynamic_rfq: false,
            is_credit: false,
        });
        compiler.register_edge(RouteEdgeDescriptor {
            edge_id: "e1".to_string(),
            pool_address: TEST_POOL_B.to_string(),
            token_in: usdc,
            token_out: weth.clone(),
            instance_key: "pool-b".to_string(),
            resources: vec!["pool-b".to_string()],
            conflict_resources: vec!["pool-b".to_string()],
            leaves_standing_position: false,
            is_dynamic_rfq: false,
            is_credit: false,
        });
        compiler.register_funding(
            &weth,
            FundingChoice::morpho_default(BigInt::from(100_000_000_000_000_000_000u128)),
        );

        let edge_ids = vec!["e0".to_string(), "e1".to_string()];
        let amount = BigInt::from(10_000_000_000_000_000_000u128);

        // 1) chunk_leg_idx == 1 with HoistedPush -> uses hop0 flash callback + direct-pipe + hoisted push!
        let c1 = compile_chunked_cycle_execution(&compiler, &edge_ids, 1, 12, &amount, None)
            .expect("compile hop1 hoisted");
        assert!(c1.used_hop0_flash_swap);
        assert!(c1.used_hoisted_push);
        assert!(c1.used_direct_pipe);
        assert_eq!(&c1.calldata[0..4], &[0x06, 0x1c, 0xf1, 0x94]); // executeRaw()

        // 2) chunk_leg_idx == 1 with StandardPlanOnly -> compiles cleanly via BackrunRouteCompiler::build_plan_root_for_amount!
        let c1_std = compile_chunked_cycle_execution_with_mode(
            &compiler,
            &edge_ids,
            1,
            4,
            &amount,
            None,
            ChunkCompileMode::StandardPlanOnly,
        )
        .expect("compile hop1 standard plan");
        assert!(!c1_std.used_hop0_flash_swap);
        assert!(!c1_std.used_hoisted_push);
        assert!(!c1_std.calldata.is_empty());

        // 3) chunk_leg_idx == 0 -> compiles cleanly via Morpho flash + chunked hop0!
        let c0 = compile_chunked_cycle_execution(&compiler, &edge_ids, 0, 4, &amount, None)
            .expect("compile hop0 chunked");
        assert!(!c0.used_hop0_flash_swap);
        assert!(!c0.calldata.is_empty());
    }

    #[test]
    fn decompose_handles_selector_vm_preamble_and_trailing_return_floor() {
        let weth = format!("{ADDR_WETH:#x}");
        let usdc = format!("{ADDR_USDC:#x}");
        let mut p = RuntimeAmountProgram::new();
        // Standard declarative selector-vm preamble (`r14=0; r15=1; r1=r0-r15`)
        p.constant(14, &BigInt::from(0u8))
            .expect("c14")
            .constant(15, &BigInt::from(1u8))
            .expect("c15")
            .math(MathOp::Sub, 1, 0, 15)
            .expect("r0>=1");
        let xfer = build_erc20_transfer_calldata(TEST_POOL_B, &BigInt::from(0u8)).expect("xfer");
        p.call(
            &usdc,
            &xfer,
            &RuntimeCallSpec {
                patches: vec![CallPatchSpec { offset: 36, reg: 0 }],
                ..RuntimeCallSpec::default()
            },
        )
        .expect("push");
        let mut swap_cd = vec![0u8; 4 + 96];
        swap_cd[0..4].copy_from_slice(&[0xaa, 0xbb, 0xcc, 0xdd]);
        p.call(
            TEST_POOL_B,
            &swap_cd,
            &RuntimeCallSpec {
                patches: vec![CallPatchSpec { offset: 68, reg: 0 }],
                ..RuntimeCallSpec::default()
            },
        )
        .expect("swap")
        .returned_floor(0, &BigInt::from(1u8), false)
        .expect("retfloor");

        let bytes = p.bytes().expect("bytes");
        let leg = CompiledExecutionLeg {
            token_in: usdc,
            token_out: weth,
            program_hex: bytes_to_hex(&bytes),
            program: bytes,
            input_mode: None,
            variant_id: Some("preamble-push".to_string()),
            is_dynamic_signed: false,
            used_rate_fallback: false,
        };

        let decomp = try_decompose_leading_push_transfer(&leg).expect("must decompose");
        assert_eq!(decomp.push_recipient, TEST_POOL_B);
        let inline = decomp.single_call_inline.expect("must inline single call + retfloor");
        assert_eq!(inline.return_floors.len(), 1);
        assert_eq!(inline.return_floors[0].minimum, BigInt::from(1u8));

        let (piped, _) = try_build_hoisted_chunked_execution_leg(&leg, 12, true)
            .expect("ok")
            .expect("piped");
        assert_eq!(piped.program[0], 1);
    }

    #[test]
    fn compile_chunked_32_chunks_hoisted_piped_retfloor_fallback_and_standard() {
        let weth = format!("{ADDR_WETH:#x}");
        let usdc = format!("{ADDR_USDC:#x}");
        let leg0 = mock_multi_bytes_callback_hop0_leg(&weth, &usdc, TEST_POOL_A, TEST_EXECUTOR);
        let leg1 = mock_push_swap_leg(&usdc, &weth, TEST_POOL_B);

        // 1) Hoisted & direct-piped at N = 32 preserve exact 0 wei conservation on non-divisible total.
        let total = BigInt::from(47_812_933_109u64); // 47_812_933_109 % 32 == 13 != 0
        let (hoisted32, recipient) = try_build_hoisted_chunked_execution_leg(&leg1, 32, false)
            .expect("hoisted 32 ok")
            .expect("hoistable");
        assert_eq!(recipient, TEST_POOL_B);
        assert!(hoisted32.program.len() <= MAX_RUNTIME_PROGRAM_BYTES);
        let (instrs_h32, calls_h32) =
            eval_runtime_program_calls(&hoisted32.program, &total).expect("vm eval hoisted32");
        assert_eq!(instrs_h32, 6 + 32);
        assert!(instrs_h32 <= 128);
        assert_eq!(calls_h32.len(), 33);
        assert_eq!(read_u256(&calls_h32[0].1, 36).expect("pushed"), total);
        let sum_h32: BigInt = calls_h32
            .iter()
            .skip(1)
            .map(|c| read_u256(&c.1, 68).expect("swap amt"))
            .sum();
        assert_eq!(sum_h32, total);

        let (piped32, _) = try_build_hoisted_chunked_execution_leg(&leg1, 32, true)
            .expect("piped 32 ok")
            .expect("piped");
        let (instrs_p32, calls_p32) =
            eval_runtime_program_calls(&piped32.program, &total).expect("vm eval piped32");
        assert_eq!(instrs_p32, 5 + 32);
        assert_eq!(calls_p32.len(), 32);
        let sum_p32: BigInt = calls_p32
            .iter()
            .map(|c| read_u256(&c.1, 68).expect("swap amt"))
            .sum();
        assert_eq!(sum_p32, total);

        // 2) Tail with 4 trailing `RETFLOOR` ops would need 6 + 32*5 = 166 > 128 instructions if
        //    inlined; compiler must safely fall back to `program.run` (`6 + 32 = 38 <= 128`).
        let mut heavy_retfloor = RuntimeAmountProgram::new();
        let xfer = build_erc20_transfer_calldata(TEST_POOL_B, &BigInt::from(0u8)).expect("xfer");
        heavy_retfloor
            .call(
                &usdc,
                &xfer,
                &RuntimeCallSpec {
                    patches: vec![CallPatchSpec { offset: 36, reg: 0 }],
                    ..RuntimeCallSpec::default()
                },
            )
            .expect("push");
        let mut swap_cd = vec![0u8; 4 + 96];
        swap_cd[0..4].copy_from_slice(&[0xaa, 0xbb, 0xcc, 0xdd]);
        heavy_retfloor
            .call(
                TEST_POOL_B,
                &swap_cd,
                &RuntimeCallSpec {
                    patches: vec![CallPatchSpec { offset: 68, reg: 0 }],
                    ..RuntimeCallSpec::default()
                },
            )
            .expect("swap");
        for off in [0i64, 32, 64, 96] {
            heavy_retfloor
                .returned_floor(off, &BigInt::from(1u8), false)
                .expect("retfloor");
        }
        let heavy_bytes = heavy_retfloor.bytes().expect("heavy bytes");
        let heavy_leg = CompiledExecutionLeg {
            token_in: usdc.clone(),
            token_out: weth.clone(),
            program_hex: bytes_to_hex(&heavy_bytes),
            program: heavy_bytes,
            input_mode: None,
            variant_id: Some("heavy-retfloor".to_string()),
            is_dynamic_signed: false,
            used_rate_fallback: false,
        };
        let (heavy_32, _) = try_build_hoisted_chunked_execution_leg(&heavy_leg, 32, false)
            .expect("must fall back cleanly to run without exceeding 128 instructions")
            .expect("hoisted heavy32");
        assert!(heavy_32.program.len() <= MAX_RUNTIME_PROGRAM_BYTES);
        assert!(
            !heavy_32.program.is_empty() && heavy_32.program[0] == 1,
            "valid v1 runtime program"
        );

        // 3) Full cycle compilation at N = 32 across HoistedPush (hop0 callback + direct-pipe),
        //    StandardPlanOnly, and hop0 Morpho flash, plus N = 33 rejection.
        let mut map = BTreeMap::new();
        map.insert("e0".to_string(), leg0);
        map.insert("e1".to_string(), leg1);
        let session = Arc::new(MapLegSession {
            executor: TEST_EXECUTOR.to_string(),
            legs: map,
        });
        let cache = Arc::new(CycleTemplateCache::new(16));
        let v5_runtime = format!(
            "0x6000{BOTVM_V4_DYNAMIC_OPCODES_MAGIC_HEX}{BOTVM_V5_DYNAMIC_SWEEP_MAGIC_HEX}"
        );
        let mut compiler = BackrunRouteCompiler::new(
            TEST_EXECUTOR.to_string(),
            TEST_OWNER.to_string(),
            Some(v5_runtime),
            true,
            session,
            cache,
        );
        compiler.register_edge(RouteEdgeDescriptor {
            edge_id: "e0".to_string(),
            pool_address: TEST_POOL_A.to_string(),
            token_in: weth.clone(),
            token_out: usdc.clone(),
            instance_key: "pool-a".to_string(),
            resources: vec!["pool-a".to_string()],
            conflict_resources: vec!["pool-a".to_string()],
            leaves_standing_position: false,
            is_dynamic_rfq: false,
            is_credit: false,
        });
        compiler.register_edge(RouteEdgeDescriptor {
            edge_id: "e1".to_string(),
            pool_address: TEST_POOL_B.to_string(),
            token_in: usdc,
            token_out: weth.clone(),
            instance_key: "pool-b".to_string(),
            resources: vec!["pool-b".to_string()],
            conflict_resources: vec!["pool-b".to_string()],
            leaves_standing_position: false,
            is_dynamic_rfq: false,
            is_credit: false,
        });
        compiler.register_funding(
            &weth,
            FundingChoice::morpho_default(BigInt::from(500_000_000_000_000_000_000u128)),
        );

        let edge_ids = vec!["e0".to_string(), "e1".to_string()];
        let amount = BigInt::from(35_000_000_000_000_000_000u128);

        let c1_32 = compile_chunked_cycle_execution(&compiler, &edge_ids, 1, 32, &amount, None)
            .expect("compile hop1 N=32 hoisted");
        assert_eq!(c1_32.chunk_count, 32);
        assert!(c1_32.used_hop0_flash_swap);
        assert!(c1_32.used_hoisted_push);
        assert!(c1_32.used_direct_pipe);
        assert_eq!(&c1_32.calldata[0..4], &[0x06, 0x1c, 0xf1, 0x94]); // executeRaw()

        let c1_32_std = compile_chunked_cycle_execution_with_mode(
            &compiler,
            &edge_ids,
            1,
            32,
            &amount,
            None,
            ChunkCompileMode::StandardPlanOnly,
        )
        .expect("compile hop1 N=32 standard");
        assert_eq!(c1_32_std.chunk_count, 32);
        assert!(!c1_32_std.calldata.is_empty());

        let c0_32 = compile_chunked_cycle_execution(&compiler, &edge_ids, 0, 32, &amount, None)
            .expect("compile hop0 N=32");
        assert_eq!(c0_32.chunk_count, 32);
        assert!(!c0_32.calldata.is_empty());

        assert!(compile_chunked_cycle_execution(&compiler, &edge_ids, 1, 33, &amount, None).is_err());
    }
}
