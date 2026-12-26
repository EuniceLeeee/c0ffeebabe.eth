//! Pure deterministic port of `listener/src/adapters/runtime-amount-program.ts`.
//! Zero JSON, zero N-API, zero `unsafe`, zero raw `SystemTime::now()`.

#![forbid(unsafe_code)]

use alloy_primitives::{Address, keccak256};
use num_bigint::{BigInt, Sign};

const MAX_U256_BYTES: [u8; 32] = [0xff; 32];

fn max_u256_bigint() -> BigInt {
    BigInt::from_bytes_be(Sign::Plus, &MAX_U256_BYTES)
}

fn concat_slices(parts: &[&[u8]]) -> Vec<u8> {
    let total: usize = parts.iter().map(|p| p.len()).sum();
    let mut out = Vec::with_capacity(total);
    for p in parts {
        out.extend_from_slice(p);
    }
    out
}

pub fn hex_to_bytes_strict(s: &str) -> Result<Vec<u8>, String> {
    let body = s.strip_prefix("0x").unwrap_or(s);
    if !body.len().is_multiple_of(2) {
        return Err(format!("odd hex length: {}", body.len()));
    }
    hex::decode(body).map_err(|e| format!("invalid hex: {e}"))
}

pub fn bytes_to_hex(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(2 + bytes.len() * 2);
    out.push_str("0x");
    out.push_str(&hex::encode(bytes));
    out
}

pub fn u24_be(n: usize) -> Result<[u8; 3], String> {
    if n > 0x00ff_ffff {
        return Err(format!("uint24 overflow: {n}"));
    }
    Ok([
        ((n >> 16) & 0xff) as u8,
        ((n >> 8) & 0xff) as u8,
        (n & 0xff) as u8,
    ])
}

pub fn i64_to_u24_be(n: i64) -> Result<[u8; 3], String> {
    if !(0..=0x00ff_ffff).contains(&n) {
        return Err(format!("uint24 overflow: {n}"));
    }
    let v = n as u32;
    Ok([
        ((v >> 16) & 0xff) as u8,
        ((v >> 8) & 0xff) as u8,
        (v & 0xff) as u8,
    ])
}

pub fn bigint_to_u256_be(n: &BigInt) -> Result<[u8; 32], String> {
    if n.sign() == Sign::Minus {
        return Err(format!("uint256 negative: {n}"));
    }
    let (_, raw) = n.to_bytes_be();
    if raw.len() > 32 {
        return Err(format!("uint256 overflow: {n}"));
    }
    let mut out = [0u8; 32];
    out[32 - raw.len()..].copy_from_slice(&raw);
    Ok(out)
}

pub fn address_to_bytes_20(addr: &str) -> Result<[u8; 20], String> {
    let bytes = hex_to_bytes_strict(addr)?;
    if bytes.len() != 20 {
        return Err(format!("address must be 20 bytes, got {}", bytes.len()));
    }
    let mut out = [0u8; 20];
    out.copy_from_slice(&bytes);
    Ok(out)
}

pub fn checksum_address(addr: &str) -> Result<(Address, String), String> {
    let raw = address_to_bytes_20(addr)?;
    let parsed = Address::from_slice(&raw);
    let checksum = parsed.to_checksum(None);
    let body = addr.strip_prefix("0x").unwrap_or(addr);
    let has_upper = body.bytes().any(|b| b.is_ascii_uppercase());
    let has_lower = body.bytes().any(|b| b.is_ascii_lowercase());
    if has_upper && has_lower && addr != checksum {
        return Err("bad address checksum".to_string());
    }
    Ok((parsed, checksum))
}

fn read_u24(bytes: &[u8], at: usize) -> usize {
    ((bytes[at] as usize) << 16) | ((bytes[at + 1] as usize) << 8) | (bytes[at + 2] as usize)
}

fn check_reg(n: i64) -> Result<u8, String> {
    if !(0..16).contains(&n) {
        return Err("runtime register bounds".to_string());
    }
    Ok(n as u8)
}

fn assert_rounding(value: &BigInt) -> Result<(), String> {
    let zero = BigInt::from(0u8);
    let one = BigInt::from(1u8);
    if value != &zero && value != &one {
        return Err("execution tolerance must be 0 or 1 token raw unit".to_string());
    }
    Ok(())
}

fn encode_balance_of_calldata(account: &Address) -> Vec<u8> {
    let mut out = Vec::with_capacity(36);
    out.extend_from_slice(&[0x70, 0xa0, 0x82, 0x31]);
    out.extend_from_slice(&[0u8; 12]);
    out.extend_from_slice(account.as_slice());
    out
}

fn encode_transfer_zero_calldata(recipient: &Address) -> Vec<u8> {
    let mut out = Vec::with_capacity(68);
    out.extend_from_slice(&[0xa9, 0x05, 0x9c, 0xbb]);
    out.extend_from_slice(&[0u8; 12]);
    out.extend_from_slice(recipient.as_slice());
    out.extend_from_slice(&[0u8; 32]);
    out
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MathOp {
    Add = 0,
    Sub = 1,
    Mul = 2,
    Div = 3,
    Shr = 4,
    And = 5,
    Neg = 6,
    Eq = 7,
    Min = 8,
}

impl MathOp {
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
            _ => Err(format!("unknown math op: {s}")),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CallPatchSpec {
    pub offset: i64,
    pub reg: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CallCallbackSpec {
    pub incoming_offset: i64,
    pub outgoing_offset: i64,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RuntimeCallSpec {
    pub is_static: bool,
    pub value_reg: Option<i64>,
    pub patches: Vec<CallPatchSpec>,
    pub callback: Option<CallCallbackSpec>,
    pub revert_bytes: Option<i64>,
}

/// Pure-Rust BotVM bytecode builder for BotVM register programs (version 1) (`D9`).
///
/// Distinct from `mev_selector_vm::declarative_execution::DeclarativeRuntimeAmountProgram`,
/// which builds single-leg declarative selector programs; this type composes multi-leg BotVM
/// runtime flows, claim-exit flows, and settlement scripts inside `mev-botvm`.
#[derive(Debug, Clone)]
pub struct RuntimeAmountProgram {
    buf: Vec<u8>,
    count: usize,
}

/// Disambiguated alias for [`RuntimeAmountProgram`] inside `mev-botvm` (`D9`).
pub type BotVmRuntimeAmountProgram = RuntimeAmountProgram;

impl Default for RuntimeAmountProgram {
    fn default() -> Self {
        Self::new()
    }
}

impl RuntimeAmountProgram {
    pub fn new() -> Self {
        Self {
            buf: vec![1],
            count: 0,
        }
    }

    fn push_instr(&mut self, slices: &[&[u8]]) -> Result<&mut Self, String> {
        self.count += 1;
        if self.count > 128 {
            return Err("runtime program instruction limit".to_string());
        }
        for s in slices {
            self.buf.extend_from_slice(s);
        }
        Ok(self)
    }

    pub fn constant(&mut self, dst: i64, value: &BigInt) -> Result<&mut Self, String> {
        if value.sign() == Sign::Minus || value > &max_u256_bigint() {
            return Err("runtime constant uint256".to_string());
        }
        let r = check_reg(dst)?;
        let val = bigint_to_u256_be(value)?;
        self.push_instr(&[&[0, r], &val])
    }

    pub fn math(&mut self, op: MathOp, dst: i64, a: i64, b: i64) -> Result<&mut Self, String> {
        let rd = check_reg(dst)?;
        let ra = check_reg(a)?;
        let rb = check_reg(b)?;
        self.push_instr(&[&[2, op as u8, rd, ra, rb]])
    }

    pub fn equal(&mut self, a: i64, b: i64) -> Result<&mut Self, String> {
        let ra = check_reg(a)?;
        let rb = check_reg(b)?;
        self.push_instr(&[&[3, ra, rb]])
    }

    pub fn direct_call(&mut self, target: &str, data: &[u8]) -> Result<&mut Self, String> {
        let addr = address_to_bytes_20(target)?;
        let len = u24_be(data.len())?;
        self.push_instr(&[&[10], &addr, &len, data])
    }

    pub fn returned_floor(
        &mut self,
        offset: i64,
        minimum: &BigInt,
        negative: bool,
    ) -> Result<&mut Self, String> {
        if minimum.sign() == Sign::Minus || minimum > &max_u256_bigint() {
            return Err("runtime return floor uint256".to_string());
        }
        let off = i64_to_u24_be(offset)?;
        let min = bigint_to_u256_be(minimum)?;
        self.push_instr(&[&[11, u8::from(negative)], &off, &min])
    }

    pub fn load(&mut self, dst: i64, offset: i64) -> Result<&mut Self, String> {
        let r = check_reg(dst)?;
        let off = i64_to_u24_be(offset)?;
        self.push_instr(&[&[6, r], &off])
    }

    pub fn native_balance(&mut self, dst: i64) -> Result<&mut Self, String> {
        let r = check_reg(dst)?;
        self.push_instr(&[&[5, r]])
    }

    pub fn calldata(&mut self, dst: i64, offset: i64) -> Result<&mut Self, String> {
        let r = check_reg(dst)?;
        let off = i64_to_u24_be(offset)?;
        self.push_instr(&[&[7, r], &off])
    }

    pub fn diagnostic_hop(&mut self, index: i64, flow_hash: &str) -> Result<&mut Self, String> {
        let is_hex_32 = flow_hash
            .strip_prefix("0x")
            .is_some_and(|h| h.len() == 64 && h.bytes().all(|b| b.is_ascii_hexdigit()));
        let is_zero = flow_hash
            .strip_prefix("0x")
            .is_some_and(|h| h.len() == 64 && h.bytes().all(|b| b == b'0'));
        if !(0..6).contains(&index) || !is_hex_32 || is_zero {
            return Err("runtime diagnostic context".to_string());
        }
        let fh = hex_to_bytes_strict(flow_hash)?;
        self.push_instr(&[&[9, index as u8], &fh])
    }

    pub fn allowance(
        &mut self,
        token: &str,
        spender: &str,
        amount_reg: i64,
        grant: Option<&BigInt>,
    ) -> Result<&mut Self, String> {
        let tok = address_to_bytes_20(token)?;
        let sp = address_to_bytes_20(spender)?;
        let r = check_reg(amount_reg)?;
        let g = match grant {
            Some(v) => bigint_to_u256_be(v)?,
            None => MAX_U256_BYTES,
        };
        self.push_instr(&[&[4], &tok, &sp, &[r], &g])
    }

    pub fn call(
        &mut self,
        target: &str,
        data: &[u8],
        spec: &RuntimeCallSpec,
    ) -> Result<&mut Self, String> {
        if spec.patches.len() > 255
            || spec
                .patches
                .iter()
                .any(|p| p.offset < 4 || (p.offset as usize).saturating_add(32) > data.len())
        {
            return Err("runtime call patch bounds".to_string());
        }
        if spec.is_static && (spec.value_reg.is_some() || spec.callback.is_some()) {
            return Err("runtime static call configuration".to_string());
        }
        if let Some(rb) = spec.revert_bytes {
            if !(0..=65536).contains(&rb)
                || spec.is_static
                || spec.value_reg.is_some()
                || spec.callback.is_some()
            {
                return Err("runtime reverted call configuration".to_string());
            }
        }
        let addr = address_to_bytes_20(target)?;
        let mode: u8 = if spec.revert_bytes.is_some() {
            2
        } else if spec.is_static {
            1
        } else {
            0
        };
        let vreg: u8 = match spec.value_reg {
            Some(r) => check_reg(r)?,
            None => 255,
        };
        let in_off = i64_to_u24_be(spec.callback.map_or(0, |c| c.incoming_offset))?;
        let out_off = i64_to_u24_be(spec.callback.map_or(0, |c| c.outgoing_offset))?;

        let mut body = Vec::new();
        body.push(1u8);
        body.extend_from_slice(&addr);
        body.push(mode);
        body.push(vreg);
        body.extend_from_slice(&in_off);
        body.extend_from_slice(&out_off);
        body.push(spec.patches.len() as u8);
        if let Some(rb) = spec.revert_bytes {
            body.extend_from_slice(&i64_to_u24_be(rb)?);
        }
        for p in &spec.patches {
            body.extend_from_slice(&i64_to_u24_be(p.offset)?);
            body.push(check_reg(p.reg)?);
        }
        body.extend_from_slice(&u24_be(data.len())?);
        body.extend_from_slice(data);
        self.push_instr(&[&body])
    }

    pub fn run(
        &mut self,
        program: &[u8],
        input_reg: i64,
        output_reg: i64,
        read_only: bool,
    ) -> Result<&mut Self, String> {
        if program.len() < 2 || program.len() > 65536 || program[0] != 1 {
            return Err("runtime subprogram shape".to_string());
        }
        let ri = check_reg(input_reg)?;
        let ro = check_reg(output_reg)?;
        let len = u24_be(program.len())?;
        self.push_instr(&[&[8, ri, ro, u8::from(read_only)], &len, program])
    }

    pub fn bytes(&self) -> Result<Vec<u8>, String> {
        if self.buf.len() <= 1 || self.buf.len() > 65536 {
            return Err("runtime program size".to_string());
        }
        Ok(self.buf.clone())
    }
}

pub fn with_runtime_hop_context(
    index: i64,
    flow_hash: &str,
    program: &[u8],
) -> Result<Vec<u8>, String> {
    let mut tag = RuntimeAmountProgram::new();
    tag.diagnostic_hop(index, flow_hash)?;
    let scoped = |mut t: RuntimeAmountProgram| -> Result<Vec<u8>, String> {
        t.run(program, 0, 0, false)?;
        t.bytes()
    };
    if program.len() < 2 || program.len() > 65536 || program[0] != 1 {
        return scoped(tag);
    }
    let mut count = 0usize;
    let mut cursor = 1usize;
    while cursor < program.len() {
        count += 1;
        if count >= 128 {
            return scoped(tag);
        }
        let opcode = program[cursor];
        let size = match opcode {
            0 => Some(34usize),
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
                    return scoped(tag);
                }
                let mode = program[cursor + 21];
                if mode > 2 {
                    return scoped(tag);
                }
                let size_at = cursor
                    + 30
                    + if mode == 2 { 3 } else { 0 }
                    + (program[cursor + 29] as usize) * 4;
                if size_at + 3 > program.len() {
                    return scoped(tag);
                }
                Some(size_at + 3 + read_u24(program, size_at) - cursor)
            }
            10 => {
                if cursor + 24 > program.len() {
                    return scoped(tag);
                }
                Some(24 + read_u24(program, cursor + 21))
            }
            8 => {
                if cursor + 7 > program.len() {
                    return scoped(tag);
                }
                Some(7 + read_u24(program, cursor + 4))
            }
            _ => None,
        };
        let Some(sz) = size else {
            return scoped(tag);
        };
        if cursor + sz > program.len() {
            return scoped(tag);
        }
        cursor += sz;
    }
    let prefix = tag.bytes()?;
    if prefix.len() + program.len() - 1 > 65536 {
        return scoped(tag);
    }
    Ok(concat_slices(&[&prefix, &program[1..]]))
}

pub fn runtime_program_script(program: &[u8], amount: &BigInt) -> Result<Vec<u8>, String> {
    let amt = bigint_to_u256_be(amount)?;
    let len = u24_be(program.len())?;
    Ok(concat_slices(&[&[0x0e], &amt, &len, program]))
}

pub fn runtime_call_sequence_script(program: &[u8]) -> Result<Vec<u8>, String> {
    if program.len() < 2 || program[0] != 1 {
        return Err("runtime call sequence shape".to_string());
    }
    let mut compiled = vec![2u8];
    let mut p = 1usize;
    let mut count = 0usize;
    while p < program.len() {
        count += 1;
        if count > 128 {
            return Err("runtime call sequence limit".to_string());
        }
        let op = program[p];
        let size = if op == 9 {
            34usize
        } else if op == 11 {
            37usize
        } else if op == 10 {
            if p + 24 > program.len() {
                return Err("runtime call sequence bounds".to_string());
            }
            24 + read_u24(program, p + 21)
        } else if op == 1 {
            if p + 33 > program.len()
                || program[p + 21] != 0
                || program[p + 22] != 255
                || program[p + 29] != 0
                || read_u24(program, p + 23) < 32
                || read_u24(program, p + 26) < 32
            {
                return Err("runtime call sequence options".to_string());
            }
            33 + read_u24(program, p + 30)
        } else {
            0
        };
        if size == 0 || p + size > program.len() {
            return Err("runtime call sequence unsupported operation".to_string());
        }
        if op == 1 {
            compiled.push(12u8);
            compiled.extend_from_slice(&program[p + 1..p + 21]);
            compiled.extend_from_slice(&program[p + 23..p + 29]);
            compiled.extend_from_slice(&program[p + 30..p + size]);
        } else {
            compiled.extend_from_slice(&program[p..p + size]);
        }
        p += size;
    }
    if compiled.len() > 65536 {
        return Err("runtime call sequence size".to_string());
    }
    Ok(concat_slices(&[&[0x0f], &compiled]))
}

pub fn encode_runtime_amount_node(
    program_hex: Option<&str>,
    amount: &BigInt,
    children_len: usize,
    inner_script: &[u8],
) -> Result<Option<Vec<u8>>, String> {
    let Some(program) = program_hex else {
        return Ok(None);
    };
    let is_even_hex = program
        .strip_prefix("0x")
        .is_some_and(|h| h.len().is_multiple_of(2) && h.bytes().all(|b| b.is_ascii_hexdigit()));
    if !is_even_hex
        || !program.starts_with("0x01")
        || program.len() <= 4
        || program.len() > 2 + 65536 * 2
        || amount <= &BigInt::from(0u8)
        || amount > &max_u256_bigint()
        || children_len != 0
        || !inner_script.is_empty()
    {
        return Err("runtime program node shape".to_string());
    }
    let bytes = hex_to_bytes_strict(program)?;
    Ok(Some(runtime_program_script(&bytes, amount)?))
}

pub fn runtime_payment_transfer(
    p: &mut RuntimeAmountProgram,
    debt_reg: i64,
    check_reg_idx: i64,
    token: &str,
    recipient: &str,
) -> Result<(), String> {
    if debt_reg == 0 || check_reg_idx == 0 || debt_reg == check_reg_idx {
        return Err("runtime payment registers".to_string());
    }
    p.math(MathOp::Sub, check_reg_idx, 0, debt_reg)?;
    let (recip_addr, _) = checksum_address(recipient)?;
    let xfer = encode_transfer_zero_calldata(&recip_addr);
    p.call(
        token,
        &xfer,
        &RuntimeCallSpec {
            patches: vec![CallPatchSpec {
                offset: 36,
                reg: debt_reg,
            }],
            ..RuntimeCallSpec::default()
        },
    )?;
    Ok(())
}

pub struct DeferredPaymentResult {
    pub script: Vec<u8>,
    pub floor_offset: u32,
    pub limit_offset: u32,
}

pub fn runtime_deferred_payment(
    token_out: &str,
    executor: &str,
    payment_amount: &BigInt,
    payment_program: &[u8],
    debt_offset: Option<i64>,
    payment_input_debt: bool,
) -> Result<DeferredPaymentResult, String> {
    let (exec_addr, _) = checksum_address(executor)?;
    let bal_cd = encode_balance_of_calldata(&exec_addr);
    let mut p = RuntimeAmountProgram::new();
    p.constant(5, &BigInt::from(0u8))?
        .call(
            token_out,
            &bal_cd,
            &RuntimeCallSpec {
                is_static: true,
                ..RuntimeCallSpec::default()
            },
        )?
        .load(6, 0)?
        .math(MathOp::Sub, 7, 6, 5)?;
    match debt_offset {
        None => {
            p.constant(2, &BigInt::from(0u8))?
                .math(MathOp::Add, 1, 0, 2)?;
        }
        Some(off) => {
            p.calldata(1, off)?;
        }
    }
    p.math(MathOp::Sub, 2, 0, 1)?;
    p.constant(3, payment_amount)?
        .run(
            payment_program,
            if payment_input_debt { 1 } else { 3 },
            4,
            false,
        )?
        .equal(4, 1)?;
    let script = runtime_program_script(&p.bytes()?, &BigInt::from(0u8))?;
    Ok(DeferredPaymentResult {
        script,
        floor_offset: 39,
        limit_offset: 1,
    })
}

pub struct CallbackPaymentResult {
    pub script: Vec<u8>,
    pub limit_offset: u32,
}

pub fn runtime_callback_payment(
    token: &str,
    recipient: &str,
    debt_offset: i64,
) -> Result<CallbackPaymentResult, String> {
    let mut p = RuntimeAmountProgram::new();
    p.calldata(1, debt_offset)?;
    runtime_payment_transfer(&mut p, 1, 2, token, recipient)?;
    let script = runtime_program_script(&p.bytes()?, &BigInt::from(0u8))?;
    Ok(CallbackPaymentResult {
        script,
        limit_offset: 1,
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RuntimeFlowLeg {
    pub token_in: String,
    pub token_out: String,
    pub program: Vec<u8>,
    pub input_mode: Option<String>,
}

pub fn runtime_settlement_flow_hash(
    amount: &BigInt,
    minimum_return: &BigInt,
    legs: &[RuntimeFlowLeg],
) -> Result<String, String> {
    let max_u256 = max_u256_bigint();
    if amount.sign() == Sign::Minus
        || amount > &max_u256
        || minimum_return.sign() == Sign::Minus
        || minimum_return > &max_u256
    {
        return Err("value out-of-bounds".to_string());
    }
    let n = legs.len();
    let mut parsed_legs = Vec::with_capacity(n);
    let mut tuples_total = 0usize;
    for l in legs {
        let (a_in, _) = checksum_address(&l.token_in)?;
        let (a_out, _) = checksum_address(&l.token_out)?;
        let padded = (l.program.len() + 31) & !31;
        tuples_total = tuples_total
            .checked_add(128 + padded)
            .ok_or_else(|| "flow hash size overflow".to_string())?;
        parsed_legs.push((a_in, a_out, &l.program[..], padded));
    }
    let needed = 128 + n * 32 + tuples_total;
    let mut buf = vec![0u8; needed];
    buf[0..32].copy_from_slice(&bigint_to_u256_be(amount)?);
    buf[32..64].copy_from_slice(&bigint_to_u256_be(minimum_return)?);
    buf[92..96].copy_from_slice(&96u32.to_be_bytes());
    buf[124..128].copy_from_slice(&(n as u32).to_be_bytes());

    let mut head_pos = 128usize;
    let mut body_rel = n * 32;
    let mut body_pos = 128 + n * 32;
    for (a_in, a_out, prog, padded) in parsed_legs {
        buf[head_pos + 28..head_pos + 32].copy_from_slice(&(body_rel as u32).to_be_bytes());
        buf[body_pos + 12..body_pos + 32].copy_from_slice(a_in.as_slice());
        buf[body_pos + 44..body_pos + 64].copy_from_slice(a_out.as_slice());
        buf[body_pos + 92..body_pos + 96].copy_from_slice(&96u32.to_be_bytes());
        buf[body_pos + 124..body_pos + 128].copy_from_slice(&(prog.len() as u32).to_be_bytes());
        if !prog.is_empty() {
            buf[body_pos + 128..body_pos + 128 + prog.len()].copy_from_slice(prog);
        }
        head_pos += 32;
        body_rel += 128 + padded;
        body_pos += 128 + padded;
    }
    let hash = keccak256(&buf);
    Ok(format!("{hash:#x}"))
}

pub struct RuntimeFlowRequest<'a> {
    pub executor: &'a str,
    pub token_in: &'a str,
    pub token_out: &'a str,
    pub amount: &'a BigInt,
    pub minimum_return: &'a BigInt,
    pub tolerance: &'a BigInt,
    pub legs: &'a [RuntimeFlowLeg],
    pub settlement_program: Option<&'a [u8]>,
    pub settlement_encoding: Option<&'a str>,
}

pub fn encode_runtime_amount_flow(req: &RuntimeFlowRequest<'_>) -> Result<Vec<u8>, String> {
    let (
        executor,
        token_in,
        token_out,
        amount,
        minimum_return,
        tolerance,
        legs,
        settlement_program,
        settlement_encoding,
    ) = (
        req.executor,
        req.token_in,
        req.token_out,
        req.amount,
        req.minimum_return,
        req.tolerance,
        req.legs,
        req.settlement_program,
        req.settlement_encoding,
    );
    if amount <= &BigInt::from(0u8) {
        return Err("runtime flow shape".to_string());
    }
    assert_rounding(tolerance)?;
    if legs.is_empty() || legs.len() > 6 {
        return Err("runtime flow length".to_string());
    }
    if minimum_return < amount || minimum_return > &max_u256_bigint() {
        return Err("runtime flow return constraint".to_string());
    }

    let token_in_lower = token_in.to_ascii_lowercase();
    let token_out_lower = token_out.to_ascii_lowercase();
    let zero_lower = "0x0000000000000000000000000000000000000000";

    let mut cursor = token_in_lower.clone();
    let mut maximum_input_mask: u8 = 0;
    let mut touches_native_eth = false;
    let mut prefix_records: Vec<Vec<u8>> = Vec::new();
    let mut last_addr_in = [0u8; 20];
    let mut last_addr_out = [0u8; 20];
    let mut last_len_bytes = [0u8; 3];
    let mut last_prog_bytes: &[u8] = &[];
    let mut route_tokens: Vec<(String, String)> = Vec::new();

    struct NormLeg<'a> {
        in_cs: String,
        out_cs: String,
        in_low: String,
        out_low: String,
        prog: &'a [u8],
    }
    let mut norm_legs = Vec::with_capacity(legs.len());

    for (index, leg) in legs.iter().enumerate() {
        if let Some(ref mode) = leg.input_mode {
            if mode != "maximum" {
                return Err("runtime input mode".to_string());
            }
            maximum_input_mask |= 1u8 << index;
        }
        let leg_in_low = leg.token_in.to_ascii_lowercase();
        let leg_out_low = leg.token_out.to_ascii_lowercase();
        if leg_in_low != cursor || leg_out_low == cursor {
            return Err("runtime flow continuity".to_string());
        }
        cursor = leg_out_low;
        if leg.program.is_empty() || leg.program.len() > 65536 {
            return Err("runtime flow program bounds".to_string());
        }
        let addr_in = address_to_bytes_20(&leg.token_in)?;
        let addr_out = address_to_bytes_20(&leg.token_out)?;
        let len_bytes = u24_be(leg.program.len())?;
        if index + 1 < legs.len() {
            let one_be = bigint_to_u256_be(&BigInt::from(1u8))?;
            prefix_records.push(concat_slices(&[
                &addr_in,
                &addr_out,
                &one_be,
                &len_bytes,
                &leg.program,
            ]));
        } else {
            last_addr_in = addr_in;
            last_addr_out = addr_out;
            last_len_bytes = len_bytes;
            last_prog_bytes = &leg.program;
        }
        let (_, in_cs) = checksum_address(&leg.token_in)?;
        let (_, out_cs) = checksum_address(&leg.token_out)?;
        let in_low = in_cs.to_ascii_lowercase();
        let out_low = out_cs.to_ascii_lowercase();
        if in_low == zero_lower || out_low == zero_lower {
            touches_native_eth = true;
        }
        if !route_tokens.iter().any(|(l, _)| l == &in_low) {
            route_tokens.push((in_low.clone(), in_cs.clone()));
        }
        norm_legs.push(NormLeg {
            in_cs,
            out_cs,
            in_low,
            out_low,
            prog: &leg.program,
        });
    }

    if cursor != token_in_lower || cursor != token_out_lower {
        return Err("runtime flow not closed".to_string());
    }

    if let Some(sp) = settlement_program {
        if sp.len() < 2
            || sp.len() > 65536
            || sp[0] != 1
            || (maximum_input_mask != 0 && maximum_input_mask != (1u8 << (legs.len() - 1)))
        {
            return Err("runtime settlement program bounds".to_string());
        }
        if let Some(enc) = settlement_encoding {
            if enc != "call-sequence-v2" {
                // recorded-literal: protocol encoding tag from runtime-amount-program.ts
                return Err("runtime settlement encoding".to_string());
            }
            return runtime_call_sequence_script(sp);
        }
        return runtime_program_script(sp, amount);
    }

    if touches_native_eth {
        let (exec_addr, _) = checksum_address(executor)?;
        let bal_cd = encode_balance_of_calldata(&exec_addr);
        let slot_of = |asset_low: &str| -> i64 {
            route_tokens
                .iter()
                .position(|(l, _)| l == asset_low)
                .map_or(0, |idx| (idx + 1) as i64)
        };
        let read_bal = |p: &mut RuntimeAmountProgram,
                        asset_low: &str,
                        asset_cs: &str,
                        dst: i64|
         -> Result<(), String> {
            if asset_low == zero_lower {
                p.native_balance(dst)?;
            } else {
                p.call(
                    asset_cs,
                    &bal_cd,
                    &RuntimeCallSpec {
                        is_static: true,
                        ..RuntimeCallSpec::default()
                    },
                )?
                .load(dst, 0)?;
            }
            Ok(())
        };

        let flow_hash = runtime_settlement_flow_hash(amount, minimum_return, legs)?;
        let mut p = RuntimeAmountProgram::new();
        for (idx, (low, cs)) in route_tokens.iter().enumerate() {
            read_bal(&mut p, low, cs, (idx + 1) as i64)?;
        }
        p.constant(14, &BigInt::from(0u8))?
            .constant(15, &BigInt::from(1u8))?
            .math(MathOp::Add, 7, 1, 14)?
            .math(MathOp::Sub, 1, 1, 0)?;
        let tol_is_zero = tolerance == &BigInt::from(0u8);
        for (i, leg) in norm_legs.iter().enumerate() {
            let in_slot = slot_of(&leg.in_low);
            let out_slot = slot_of(&leg.out_low);
            let tagged = with_runtime_hop_context(i as i64, &flow_hash, leg.prog)?;
            p.run(&tagged, 0, 8, false)?;
            read_bal(&mut p, &leg.in_low, &leg.in_cs, 8)?;
            p.math(MathOp::Sub, 9, 7, 8)?
                .math(MathOp::Sub, 10, 9, 15)?
                .math(MathOp::Sub, 10, 0, 9)?;
            if (maximum_input_mask & (1u8 << i)) == 0 {
                if tol_is_zero {
                    p.equal(10, 14)?;
                } else {
                    p.constant(11, tolerance)?.math(MathOp::Sub, 11, 11, 10)?;
                }
            }
            p.math(MathOp::Add, in_slot, in_slot, 10)?;
            read_bal(&mut p, &leg.out_low, &leg.out_cs, 8)?;
            p.math(MathOp::Sub, 0, 8, out_slot)?
                .math(MathOp::Add, 7, 8, 14)?;
            let floor = if i + 1 == norm_legs.len() {
                minimum_return
            } else {
                &BigInt::from(1u8)
            };
            if floor == &BigInt::from(1u8) {
                p.math(MathOp::Sub, 11, 0, 15)?;
            } else {
                p.constant(11, floor)?.math(MathOp::Sub, 11, 0, 11)?;
            }
        }
        for (idx, (low, cs)) in route_tokens.iter().enumerate().skip(1) {
            read_bal(&mut p, low, cs, 8)?;
            p.math(MathOp::Sub, 9, 8, (idx + 1) as i64)?;
            if tol_is_zero {
                p.equal(9, 14)?;
            } else {
                p.constant(11, tolerance)?.math(MathOp::Sub, 11, 11, 9)?;
            }
        }
        return runtime_program_script(&p.bytes()?, amount);
    }

    let min_be = bigint_to_u256_be(minimum_return)?;
    let last_record = concat_slices(&[
        &last_addr_in,
        &last_addr_out,
        &min_be,
        &last_len_bytes,
        last_prog_bytes,
    ]);
    let tol_bit: u8 = if tolerance == &BigInt::from(1u8) {
        1 << 7
    } else {
        0
    };
    let flag_byte = (legs.len() as u8) | tol_bit | if maximum_input_mask != 0 { 0x40 } else { 0 };
    let amt_be = bigint_to_u256_be(amount)?;
    let mut data = Vec::new();
    data.extend_from_slice(&amt_be);
    data.push(flag_byte);
    if maximum_input_mask != 0 {
        data.push(maximum_input_mask);
    }
    for pr in &prefix_records {
        data.extend_from_slice(pr);
    }
    data.extend_from_slice(&last_record);
    let dlen = u24_be(data.len())?;
    Ok(concat_slices(&[&[0x0c], &dlen, &data]))
}

pub fn encode_runtime_claim_exit_flow(
    executor: &str,
    claim_token: &str,
    settlement_token: &str,
    minimum_return: &BigInt,
    tolerance: &BigInt,
    claim_program: &[u8],
    exit_legs: &[RuntimeFlowLeg],
) -> Result<Vec<u8>, String> {
    assert_rounding(tolerance)?;
    if minimum_return < &BigInt::from(1u8) || minimum_return > &max_u256_bigint() {
        return Err("runtime claim exit return constraint".to_string());
    }
    if claim_program.len() < 2 || claim_program.len() > 65536 || claim_program[0] != 1 {
        return Err("runtime claim exit claim program shape".to_string());
    }
    if exit_legs.len() > 4 {
        return Err("runtime claim exit legs length".to_string());
    }

    let (_, claim_cs) = checksum_address(claim_token)?;
    let (_, settle_cs) = checksum_address(settlement_token)?;
    let claim_low = claim_cs.to_ascii_lowercase();
    let settle_low = settle_cs.to_ascii_lowercase();

    let mut expected_tok = claim_low.clone();
    struct NormExit<'a> {
        in_cs: String,
        out_cs: String,
        in_low: String,
        out_low: String,
        prog: &'a [u8],
        is_max: bool,
    }
    let mut norm_exits = Vec::with_capacity(exit_legs.len());
    for leg in exit_legs {
        let is_max = match leg.input_mode.as_deref() {
            None => false,
            Some("maximum") => true,
            Some(_) => return Err("runtime claim exit input mode".to_string()),
        };
        let (_, in_cs) = checksum_address(&leg.token_in)?;
        let (_, out_cs) = checksum_address(&leg.token_out)?;
        let in_low = in_cs.to_ascii_lowercase();
        let out_low = out_cs.to_ascii_lowercase();
        if in_low != expected_tok || out_low == in_low {
            return Err("runtime claim exit continuity".to_string());
        }
        expected_tok = out_low.clone();
        if leg.program.len() < 2 || leg.program.len() > 65536 || leg.program[0] != 1 {
            return Err("runtime claim exit leg program bounds".to_string());
        }
        norm_exits.push(NormExit {
            in_cs,
            out_cs,
            in_low,
            out_low,
            prog: &leg.program,
            is_max,
        });
    }
    if expected_tok != settle_low {
        return Err("runtime claim exit settlement token mismatch".to_string());
    }

    let (exec_addr, _) = checksum_address(executor)?;
    let zero_lower = "0x0000000000000000000000000000000000000000";
    let bal_cd = encode_balance_of_calldata(&exec_addr);
    let read_bal = |p: &mut RuntimeAmountProgram,
                    asset_low: &str,
                    asset_cs: &str,
                    dst: i64|
     -> Result<(), String> {
        if asset_low == zero_lower {
            p.native_balance(dst)?;
        } else {
            p.call(
                asset_cs,
                &bal_cd,
                &RuntimeCallSpec {
                    is_static: true,
                    ..RuntimeCallSpec::default()
                },
            )?
            .load(dst, 0)?;
        }
        Ok(())
    };

    let mut hash_legs = Vec::with_capacity(1 + exit_legs.len());
    hash_legs.push(RuntimeFlowLeg {
        token_in: claim_cs.clone(),
        token_out: claim_cs,
        program: claim_program.to_vec(),
        input_mode: None,
    });
    hash_legs.extend(exit_legs.iter().cloned());
    let flow_hash = runtime_settlement_flow_hash(&BigInt::from(0u8), minimum_return, &hash_legs)?;

    let mut prog = RuntimeAmountProgram::new();
    prog.constant(14, &BigInt::from(0u8))?
        .constant(15, &BigInt::from(1u8))?;
    let tagged_claim = with_runtime_hop_context(0, &flow_hash, claim_program)?;
    prog.run(&tagged_claim, 0, 0, false)?;
    prog.math(MathOp::Sub, 11, 0, 15)?;

    if norm_exits.is_empty() {
        if minimum_return > &BigInt::from(1u8) {
            prog.constant(11, minimum_return)?
                .math(MathOp::Sub, 11, 0, 11)?;
        }
        return runtime_program_script(&prog.bytes()?, &BigInt::from(0u8));
    }

    let tol_is_zero = tolerance == &BigInt::from(0u8);
    for (i, leg) in norm_exits.iter().enumerate() {
        read_bal(&mut prog, &leg.in_low, &leg.in_cs, 7)?;
        read_bal(&mut prog, &leg.out_low, &leg.out_cs, 6)?;
        let tagged = with_runtime_hop_context((i + 1) as i64, &flow_hash, leg.prog)?;
        prog.run(&tagged, 0, 8, false)?;
        read_bal(&mut prog, &leg.in_low, &leg.in_cs, 8)?;
        prog.math(MathOp::Sub, 9, 7, 8)?
            .math(MathOp::Sub, 10, 9, 15)?
            .math(MathOp::Sub, 10, 0, 9)?;
        if !leg.is_max {
            if tol_is_zero {
                prog.equal(10, 14)?;
            } else {
                prog.constant(11, tolerance)?
                    .math(MathOp::Sub, 11, 11, 10)?;
            }
        }
        read_bal(&mut prog, &leg.out_low, &leg.out_cs, 8)?;
        prog.math(MathOp::Sub, 0, 8, 6)?;
        let floor = if i + 1 == norm_exits.len() {
            minimum_return
        } else {
            &BigInt::from(1u8)
        };
        if floor == &BigInt::from(1u8) {
            prog.math(MathOp::Sub, 11, 0, 15)?;
        } else {
            prog.constant(11, floor)?.math(MathOp::Sub, 11, 0, 11)?;
        }
    }
    runtime_program_script(&prog.bytes()?, &BigInt::from(0u8))
}
