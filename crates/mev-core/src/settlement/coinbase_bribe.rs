//! Pure deterministic port of `listener/src/shared/coinbase-bribe.ts` (`0x17` dynamic share sweep,
//! `0x12` fast sweep, `0x10` native sweep, `0x08` WETH profit guard, `0x15` profit-delta guard,
//! legacy `0x0e` CoinbaseTipper envelope, and BotVM execute calldata decoder).
//!
//! Hard invariants: `#![forbid(unsafe_code)]`, ZERO `serde_json::Value`, ZERO `napi`,
//! ZERO `SystemTime::now()`, ZERO runtime `.unwrap()`/`.expect()`.

#![forbid(unsafe_code)]

use alloy_primitives::{Address, keccak256};
use num_bigint::{BigInt, Sign};

pub const WETH_ADDRESS_HEX: &str = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2";
pub const WETH_ADDRESS_LOWER: &str = mev_botvm::constants::WETH_LOWER;
pub const WETH_ADDR_BYTES: [u8; 20] = mev_botvm::constants::ADDR_WETH.0.0;

pub const CREATE2_DEPLOYER_ADDRESS: &str = "0x4e59b44847b379578588920cA78FbF26c0B4956C";
pub const COINBASE_TIPPER_SALT: &str =
    "0x36362d4745180758101c1be6f598bf3f14a562d5beebbf2a51a7bf8479eb989c";
pub const COINBASE_TIPPER_INIT_HEX: &str = "0x6010600a5f3960105ff35f5f5f5f34415af1600e575f5ffd5b00";

pub use mev_botvm::constants::{
    BOTVM_DYNAMIC_WETH_SWEEP_OPCODE, BOTVM_EXECUTE_SELECTOR, BOTVM_FAST_WETH_SWEEP_OPCODE,
    BOTVM_NATIVE_COINBASE_SWEEP_OPCODE, BOTVM_PROFIT_DELTA_GUARD_OPCODE,
    BOTVM_V2_NATIVE_SWEEP_MAGIC_HEX, BOTVM_V3_FAST_OPCODES_MAGIC_HEX,
    BOTVM_V4_DYNAMIC_OPCODES_MAGIC_HEX, BOTVM_V5_DYNAMIC_SWEEP_MAGIC_HEX,
    COINBASE_SWEEP_GAS_OVERHEAD, DYNAMIC_WETH_SWEEP_GAS_OVERHEAD, FAST_WETH_SWEEP_GAS_OVERHEAD,
    MAX_DYNAMIC_WETH_SWEEP_GAS_FLOOR_WEI, MAX_DYNAMIC_WETH_SWEEP_MIN_NET_WEI,
    NATIVE_COINBASE_SWEEP_GAS_OVERHEAD, PRIORITY_FEE_GAS_VARIANCE_BUFFER,
    WETH_PROFIT_GUARD_GAS_OVERHEAD,
};

pub const MAX_UINT96: u128 = MAX_DYNAMIC_WETH_SWEEP_GAS_FLOOR_WEI;
pub const MAX_DYNAMIC_WETH_SWEEP_GAS_U32: u64 =
    mev_botvm::constants::MAX_DYNAMIC_WETH_SWEEP_GAS_U32 as u64;
pub const MAX_DYNAMIC_WETH_SWEEP_SHARE_BPS: u64 =
    mev_botvm::constants::MAX_DYNAMIC_WETH_SWEEP_SHARE_BPS as u64;

/// Computes canonical CREATE2 `COINBASE_TIPPER_ADDRESS` identically to `ethers.getCreate2Address`.
pub fn coinbase_tipper_address_bytes() -> [u8; 20] {
    let deployer = parse_ethers_address(CREATE2_DEPLOYER_ADDRESS).unwrap_or([0u8; 20]);
    let salt = hex::decode(&COINBASE_TIPPER_SALT[2..]).unwrap_or_default();
    let init = hex::decode(&COINBASE_TIPPER_INIT_HEX[2..]).unwrap_or_default();
    let init_hash = keccak256(&init);
    let mut preimage = [0u8; 85];
    preimage[0] = 0xff;
    preimage[1..21].copy_from_slice(&deployer);
    if salt.len() == 32 {
        preimage[21..53].copy_from_slice(&salt);
    }
    preimage[53..85].copy_from_slice(init_hash.as_slice());
    let h = keccak256(preimage);
    let mut out = [0u8; 20];
    out.copy_from_slice(&h.as_slice()[12..32]);
    out
}

pub fn coinbase_tipper_address_checksum() -> String {
    Address::from(coinbase_tipper_address_bytes()).to_checksum(None)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum BribePaymentMode {
    GasPriorityFee,
    CoinbaseTransfer,
}

impl BribePaymentMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::GasPriorityFee => "gas-priority-fee",
            Self::CoinbaseTransfer => "coinbase-transfer",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum WethSweepEncodingMode {
    V5Dynamic0x17,
    V3Fast0x12,
    V2Native0x10,
    LegacyTipper,
    PriorityFee0x08,
}

impl WethSweepEncodingMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::V5Dynamic0x17 => "v5-dynamic-0x17",
            Self::V3Fast0x12 => "v3-fast-0x12",
            Self::V2Native0x10 => "v2-native-0x10",
            Self::LegacyTipper => "legacy-tipper",
            Self::PriorityFee0x08 => "priority-fee-0x08",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DynamicWethSweepParams {
    pub gas_budget_floor_wei: BigInt,
    pub base_billed_gas: BigInt,
    pub expected_inner_gas: BigInt,
    pub min_net_profit_wei: BigInt,
    pub share_bps: BigInt,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UnwrappedProfitDeltaGuard {
    pub token_hex: String,
    pub min_profit: BigInt,
    pub inner_script: Vec<u8>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PatchedProfitDeltaGuard {
    pub calldata_hex: String,
    pub script: Vec<u8>,
    pub patched: bool,
    pub min_profit_raw: BigInt,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WethProfitGuardCalldata {
    pub calldata_hex: String,
    pub script: Vec<u8>,
    pub min_post_weth: BigInt,
    pub mode: WethSweepEncodingMode,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CoinbaseSweepCalldata {
    pub calldata_hex: String,
    pub script: Vec<u8>,
    pub owner_payout_wei: BigInt,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FastWethSweepCalldata {
    pub calldata_hex: String,
    pub script: Vec<u8>,
    pub owner_payout_wei: BigInt,
    pub min_post_weth: BigInt,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DynamicWethSweepCalldata {
    pub calldata_hex: String,
    pub script: Vec<u8>,
    pub owner_payout_wei: BigInt,
    pub mode: WethSweepEncodingMode,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OptimalWethSweepCalldata {
    pub calldata_hex: String,
    pub script: Vec<u8>,
    pub owner_payout_wei: BigInt,
    pub mode: WethSweepEncodingMode,
    pub min_post_weth: Option<BigInt>,
}

pub fn supports_botvm_native_coinbase_sweep(runtime_code_hex: Option<&str>) -> bool {
    mev_botvm::encoder::supports_botvm_native_coinbase_sweep(runtime_code_hex)
}

pub fn supports_botvm_v3_fast_opcodes(runtime_code_hex: Option<&str>) -> bool {
    mev_botvm::encoder::supports_botvm_v3_fast_opcodes(runtime_code_hex)
}

pub fn supports_botvm_v4_dynamic_opcodes(runtime_code_hex: Option<&str>) -> bool {
    mev_botvm::encoder::supports_botvm_v4_dynamic_opcodes(runtime_code_hex)
}

pub fn supports_botvm_v5_dynamic_sweep(runtime_code_hex: Option<&str>) -> bool {
    mev_botvm::encoder::supports_botvm_v5_dynamic_sweep(runtime_code_hex)
}

pub fn resolve_coinbase_sweep_gas_overhead(
    native_sweep_supported: bool,
    fast_v3_sweep_supported: bool,
    dynamic_share_sweep_supported: bool,
) -> u64 {
    if dynamic_share_sweep_supported {
        return DYNAMIC_WETH_SWEEP_GAS_OVERHEAD;
    }
    if fast_v3_sweep_supported {
        return FAST_WETH_SWEEP_GAS_OVERHEAD;
    }
    if native_sweep_supported {
        NATIVE_COINBASE_SWEEP_GAS_OVERHEAD
    } else {
        COINBASE_SWEEP_GAS_OVERHEAD
    }
}

pub fn resolve_bribe_payment_mode(value: Option<&str>) -> Result<BribePaymentMode, String> {
    match value {
        None | Some("") | Some("gas-priority-fee") | Some("priority-fee") => {
            Ok(BribePaymentMode::GasPriorityFee)
        }
        Some("coinbase") | Some("coinbase-transfer") => Ok(BribePaymentMode::CoinbaseTransfer),
        Some(_) => Err("Error: SEARCHER_BRIBE_MODE must be gas-priority-fee or coinbase".into()),
    }
}

pub fn can_pay_bribe_via_coinbase(
    mode: Option<BribePaymentMode>,
    profit_token: Option<&str>,
) -> bool {
    mode == Some(BribePaymentMode::CoinbaseTransfer)
        && profit_token.is_some_and(|t| t.eq_ignore_ascii_case(WETH_ADDRESS_LOWER))
}

pub fn minimum_payment_gas_overhead(mode: Option<BribePaymentMode>, profit_token: &str) -> u64 {
    if can_pay_bribe_via_coinbase(mode, Some(profit_token)) {
        WETH_PROFIT_GUARD_GAS_OVERHEAD
    } else {
        0
    }
}

pub fn min_post_refund_gas_units(batch_probe_gas: &BigInt) -> BigInt {
    if batch_probe_gas > &BigInt::from(0u8) {
        (batch_probe_gas * BigInt::from(4u8) + BigInt::from(4u8)) / BigInt::from(5u8)
    } else {
        BigInt::from(0u8)
    }
}

pub fn parse_ethers_address(raw: &str) -> Result<[u8; 20], String> {
    let Some(body) = raw.strip_prefix("0x") else {
        return Err(format!("TypeError: invalid address (value={raw:?})"));
    };
    if body.len() != 40 || !body.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(format!("TypeError: invalid address (value={raw:?})"));
    }
    let decoded =
        hex::decode(body).map_err(|_| format!("TypeError: invalid address (value={raw:?})"))?;
    let mut bytes = [0u8; 20];
    bytes.copy_from_slice(&decoded);
    let has_lower = body.bytes().any(|b| b.is_ascii_lowercase());
    let has_upper = body.bytes().any(|b| b.is_ascii_uppercase());
    if has_lower && has_upper {
        let checksummed = Address::from(bytes).to_checksum(None);
        if raw != checksummed {
            return Err(format!("TypeError: bad address checksum (value={raw:?})"));
        }
    }
    Ok(bytes)
}

pub fn bigint_to_be_fixed<const N: usize>(val: &BigInt) -> Result<[u8; N], String> {
    if val.sign() == Sign::Minus {
        return Err(format!("Error: uint{} negative value", N * 8));
    }
    let (_, raw) = val.to_bytes_be();
    if raw.len() > N {
        return Err(format!("Error: uint{} overflow", N * 8));
    }
    let mut out = [0u8; N];
    out[N - raw.len()..].copy_from_slice(&raw);
    Ok(out)
}

pub fn uint24_to_bytes(n: usize) -> Result<[u8; 3], String> {
    mev_botvm::encoder::uint24_to_bytes(n).map_err(|e| format!("Error: {e}"))
}

pub fn abi_encode_bytes_arg(data: &[u8]) -> Vec<u8> {
    mev_botvm::botvm_executor::build_execute_calldata_bytes(data)[4..].to_vec()
}

pub fn build_execute_calldata_hex(script: &[u8]) -> String {
    mev_botvm::botvm_executor::build_execute_calldata(script)
}

pub fn build_raw_execute_calldata_hex(script: &[u8]) -> String {
    mev_botvm::botvm_executor::build_raw_execute_calldata(script).unwrap_or_else(|_| {
        mev_botvm::encoder::bytes_to_hex(&mev_botvm::encoder::concat_bytes(&[
            &mev_botvm::constants::BOTVM_EXECUTE_RAW_SELECTOR,
            script,
        ]))
    })
}

fn is_raw_entry_calldata_hex(execute_calldata_hex: &str) -> bool {
    let raw_sel_hex =
        mev_botvm::encoder::bytes_to_hex(&mev_botvm::constants::BOTVM_EXECUTE_RAW_SELECTOR);
    execute_calldata_hex
        .get(..10)
        .is_some_and(|p| p.eq_ignore_ascii_case(&raw_sel_hex))
}

pub fn decode_botvm_execute_script(execute_calldata_hex: &str) -> Result<Vec<u8>, String> {
    if execute_calldata_hex.len() < 4
        || !execute_calldata_hex.starts_with("0x")
        || !execute_calldata_hex.len().is_multiple_of(2)
    {
        return Err("Error: invalid BotVM execute calldata hex".into());
    }
    let buf = mev_botvm::encoder::hex_to_bytes(execute_calldata_hex)
        .map_err(|_| "Error: invalid BotVM execute calldata hex".to_string())?;
    mev_botvm::encoder::decode_botvm_execute_script(&buf).map_err(|err| {
        if err.starts_with("BotVM execute calldata shorter")
            || err.starts_with("unsupported BotVM execute selector")
        {
            format!("Error: {err}")
        } else if err.contains("overflows") {
            "TypeError: overflow".to_string()
        } else {
            "RangeError: data out-of-bounds".to_string()
        }
    })
}

pub fn unwrap_top_level_profit_delta_guard(
    script: &[u8],
    expected_token: Option<&str>,
) -> Option<UnwrappedProfitDeltaGuard> {
    if script.len() <= 33 || script[0] != BOTVM_PROFIT_DELTA_GUARD_OPCODE {
        return None;
    }
    let token_hex = mev_botvm::encoder::bytes_to_hex(&script[1..21]);
    let target_token = match expected_token {
        Some(exp) => {
            if !token_hex.eq_ignore_ascii_case(exp) {
                return None;
            }
            exp
        }
        None => &token_hex,
    };
    let inner = mev_botvm::encoder::unwrap_top_level_profit_delta_guard(script, target_token);
    if inner.len() == script.len() {
        return None;
    }
    let min_profit = BigInt::from_bytes_be(Sign::Plus, &script[21..33]);
    Some(UnwrappedProfitDeltaGuard {
        token_hex,
        min_profit,
        inner_script: inner.to_vec(),
    })
}

pub fn has_top_level_weth_profit_delta_guard(execute_calldata_hex: &str) -> bool {
    decode_botvm_execute_script(execute_calldata_hex)
        .ok()
        .and_then(|s| unwrap_top_level_profit_delta_guard(&s, Some(WETH_ADDRESS_HEX)))
        .is_some()
}

pub fn patch_profit_delta_guard_calldata(
    execute_calldata_hex: &str,
    profit_token: &str,
    min_profit_raw: &BigInt,
    use_raw_entry: Option<bool>,
) -> Result<PatchedProfitDeltaGuard, String> {
    let orig_script = decode_botvm_execute_script(execute_calldata_hex)?;
    let parsed = unwrap_top_level_profit_delta_guard(&orig_script, Some(profit_token));
    let zero = BigInt::from(0u8);
    let Some(parsed) = parsed else {
        return Ok(PatchedProfitDeltaGuard {
            calldata_hex: execute_calldata_hex.to_string(),
            script: orig_script,
            patched: false,
            min_profit_raw: zero,
        });
    };
    if min_profit_raw <= &zero {
        return Ok(PatchedProfitDeltaGuard {
            calldata_hex: execute_calldata_hex.to_string(),
            script: orig_script,
            patched: false,
            min_profit_raw: parsed.min_profit,
        });
    }
    let max96 = BigInt::from(MAX_UINT96);
    let effective_min = if min_profit_raw > &max96 {
        max96
    } else if min_profit_raw < &parsed.min_profit {
        parsed.min_profit
    } else {
        min_profit_raw.clone()
    };
    let mut script = orig_script;
    let bytes12 = bigint_to_be_fixed::<12>(&effective_min)?;
    script[21..33].copy_from_slice(&bytes12);
    let resolved_raw =
        use_raw_entry.unwrap_or_else(|| is_raw_entry_calldata_hex(execute_calldata_hex));
    let calldata_hex = if resolved_raw {
        build_raw_execute_calldata_hex(&script)
    } else {
        build_execute_calldata_hex(&script)
    };
    Ok(PatchedProfitDeltaGuard {
        calldata_hex,
        script,
        patched: true,
        min_profit_raw: effective_min,
    })
}

fn walk_top_level_direct_script_for_guard(script: &[u8]) -> (bool, bool) {
    if script.is_empty() {
        return (false, false);
    }
    let u24 = |off: usize| -> usize {
        ((script[off] as usize) << 16)
            | ((script[off + 1] as usize) << 8)
            | (script[off + 2] as usize)
    };
    let mut ip = 0usize;
    let mut ops = 0usize;
    let mut last_op_was_weth_assert = false;
    while ip < script.len() {
        ops += 1;
        if ops > 256 {
            return (false, false);
        }
        let op = script[ip];
        ip += 1;
        last_op_was_weth_assert = false;
        match op {
            0x00 => {
                if ip + 23 > script.len() {
                    return (false, false);
                }
                ip = ip.saturating_add(23 + u24(ip + 20));
            }
            0x01 => {
                if ip + 35 > script.len() {
                    return (false, false);
                }
                ip = ip.saturating_add(35 + u24(ip + 32));
            }
            0x02 | 0x06 => ip = ip.saturating_add(3),
            0x04 | 0x05 | 0x07 => {}
            0x08 => {
                if ip + 52 > script.len() {
                    return (false, false);
                }
                last_op_was_weth_assert = script[ip..ip + 20] == WETH_ADDR_BYTES;
                ip = ip.saturating_add(52);
            }
            0x0a => ip = ip.saturating_add(104),
            0x0e => {
                if ip + 35 > script.len() {
                    return (false, false);
                }
                ip = ip.saturating_add(35 + u24(ip + 32));
            }
            0x11 => {
                if ip + 24 > script.len() {
                    return (false, false);
                }
                let field2 = ((script[ip] as u16) << 8) | (script[ip + 1] as u16);
                if field2 == 0 {
                    return (false, false);
                }
                let len = ((script[ip + 22] as usize) << 8) | (script[ip + 23] as usize);
                ip = ip.saturating_add(24 + len);
            }
            _ => return (false, false),
        }
        if ip > script.len() {
            return (false, false);
        }
    }
    (ip == script.len(), last_op_was_weth_assert)
}

pub fn can_append_weth_profit_guard(execute_calldata_hex: &str) -> bool {
    let Ok(script) = decode_botvm_execute_script(execute_calldata_hex) else {
        return false;
    };
    if unwrap_top_level_profit_delta_guard(&script, Some(WETH_ADDRESS_HEX)).is_some() {
        return true;
    }
    walk_top_level_direct_script_for_guard(&script).0
}

pub fn has_trailing_weth_profit_guard(execute_calldata_hex: &str) -> bool {
    let Ok(script) = decode_botvm_execute_script(execute_calldata_hex) else {
        return false;
    };
    if let Some(delta) = unwrap_top_level_profit_delta_guard(&script, Some(WETH_ADDRESS_HEX)) {
        return delta.min_profit > BigInt::from(1u8);
    }
    let (appendable, ends) = walk_top_level_direct_script_for_guard(&script);
    appendable && ends
}

pub fn build_weth_profit_guard_calldata(
    execute_calldata_hex: &str,
    pre_weth_balance: &BigInt,
    min_profit_weth: &BigInt,
    use_raw_entry: Option<bool>,
) -> Result<WethProfitGuardCalldata, String> {
    let zero = BigInt::from(0u8);
    if pre_weth_balance < &zero {
        return Err("Error: WETH profit guard preWethBalance must be >= 0".into());
    }
    if min_profit_weth <= &zero {
        return Err("Error: WETH profit guard minProfitWeth must be > 0".into());
    }
    let orig_script = decode_botvm_execute_script(execute_calldata_hex)?;
    let max96 = BigInt::from(MAX_UINT96);
    if unwrap_top_level_profit_delta_guard(&orig_script, Some(WETH_ADDRESS_HEX)).is_some()
        && min_profit_weth <= &max96
    {
        let patched = patch_profit_delta_guard_calldata(
            execute_calldata_hex,
            WETH_ADDRESS_HEX,
            min_profit_weth,
            use_raw_entry,
        )?;
        return Ok(WethProfitGuardCalldata {
            calldata_hex: patched.calldata_hex,
            script: patched.script,
            min_post_weth: pre_weth_balance + patched.min_profit_raw,
            mode: WethSweepEncodingMode::PriorityFee0x08,
        });
    }
    let (appendable, _) = walk_top_level_direct_script_for_guard(&orig_script);
    if !appendable {
        return Err(
            "Error: executeCalldataHex is not eligible for trailing 0x08 WETH profit guard".into(),
        );
    }
    let min_post_weth = pre_weth_balance + min_profit_weth;
    let assert_guard = mev_botvm::encoder::encode_assert_balance_gte(
        WETH_ADDRESS_HEX,
        &min_post_weth,
    )
    .map_err(|_| "Error: WETH profit guard exceeds uint256".to_string())?;
    let script = mev_botvm::encoder::concat_bytes(&[&orig_script, &assert_guard]);
    let resolved_raw =
        use_raw_entry.unwrap_or_else(|| is_raw_entry_calldata_hex(execute_calldata_hex));
    let calldata_hex = if resolved_raw {
        build_raw_execute_calldata_hex(&script)
    } else {
        build_execute_calldata_hex(&script)
    };
    Ok(WethProfitGuardCalldata {
        calldata_hex,
        script,
        min_post_weth,
        mode: WethSweepEncodingMode::PriorityFee0x08,
    })
}

fn encode_runtime_invoke_static(target: &[u8; 20], payload: &[u8]) -> Result<Vec<u8>, String> {
    let plen = uint24_to_bytes(payload.len())?;
    let mut out = Vec::with_capacity(1 + 20 + 9 + 3 + payload.len());
    out.push(1);
    out.extend_from_slice(target);
    out.extend_from_slice(&[1, 255, 0, 0, 0, 0, 0, 0, 0]);
    out.extend_from_slice(&plen);
    out.extend_from_slice(payload);
    Ok(out)
}

fn encode_runtime_direct_call(target: &[u8; 20], payload: &[u8]) -> Result<Vec<u8>, String> {
    let plen = uint24_to_bytes(payload.len())?;
    let mut out = Vec::with_capacity(1 + 20 + 3 + payload.len());
    out.push(10);
    out.extend_from_slice(target);
    out.extend_from_slice(&plen);
    out.extend_from_slice(payload);
    Ok(out)
}

fn encode_runtime_patched_call(
    target: &[u8; 20],
    payload: &[u8],
    patch_offset: usize,
    reg_index: u8,
) -> Result<Vec<u8>, String> {
    let po = uint24_to_bytes(patch_offset)?;
    let plen = uint24_to_bytes(payload.len())?;
    let mut out = Vec::with_capacity(1 + 20 + 9 + 3 + 1 + 3 + payload.len());
    out.push(1);
    out.extend_from_slice(target);
    out.extend_from_slice(&[0, 255, 0, 0, 0, 0, 0, 0, 1]);
    out.extend_from_slice(&po);
    out.push(reg_index);
    out.extend_from_slice(&plen);
    out.extend_from_slice(payload);
    Ok(out)
}

fn encode_call_value_empty(target: &[u8; 20], value: &BigInt) -> Result<Vec<u8>, String> {
    let _ = bigint_to_be_fixed::<12>(value)?;
    let target_hex = mev_botvm::encoder::bytes_to_hex(target);
    mev_botvm::encoder::encode_call_value(&target_hex, value, &[]).map_err(|e| format!("Error: {e}"))
}

pub fn build_coinbase_sweep_calldata(
    execute_calldata_hex: &str,
    botvm_address: &str,
    owner_address: &str,
    gross_profit_weth: &BigInt,
    bribe_wei: &BigInt,
    tipper_address: Option<&str>,
) -> Result<CoinbaseSweepCalldata, String> {
    let zero = BigInt::from(0u8);
    let max96 = BigInt::from(MAX_UINT96);
    if gross_profit_weth <= &zero || gross_profit_weth > &max96 {
        return Err("Error: coinbase sweep grossProfitWeth must be in (0, 2^96)".into());
    }
    if bribe_wei < &zero || bribe_wei > gross_profit_weth {
        return Err("Error: coinbase sweep bribeWei must be in [0, grossProfitWeth]".into());
    }
    let botvm = parse_ethers_address(botvm_address)?;
    let owner = parse_ethers_address(owner_address)?;
    let tipper = match tipper_address {
        Some(t) => parse_ethers_address(t)?,
        None => coinbase_tipper_address_bytes(),
    };
    let orig_script = decode_botvm_execute_script(execute_calldata_hex)?;

    let mut balance_of = [0u8; 36];
    balance_of[0..4].copy_from_slice(&[0x70, 0xa0, 0x82, 0x31]);
    balance_of[16..36].copy_from_slice(&botvm);

    let exec_subscript = if orig_script.is_empty() {
        mev_botvm::encoder::concat_bytes(&[
            &mev_botvm::constants::BOTVM_SUBSCRIPT_SELECTOR,
            &abi_encode_bytes_arg(&orig_script),
        ])
    } else {
        mev_botvm::compiler::build_subscript_calldata_bytes(&orig_script)?
    };

    let mut withdraw_tpl = [0u8; 36];
    withdraw_tpl[0..4].copy_from_slice(&[0x2e, 0x1a, 0x7d, 0x4d]);

    let mut runtime_prog = Vec::new();
    runtime_prog.push(1);
    runtime_prog.extend_from_slice(&encode_runtime_invoke_static(
        &WETH_ADDR_BYTES,
        &balance_of,
    )?);
    runtime_prog.extend_from_slice(&[6, 1, 0, 0, 0]);
    runtime_prog.extend_from_slice(&encode_runtime_direct_call(&botvm, &exec_subscript)?);
    runtime_prog.extend_from_slice(&encode_runtime_invoke_static(
        &WETH_ADDR_BYTES,
        &balance_of,
    )?);
    runtime_prog.extend_from_slice(&[6, 2, 0, 0, 0]);
    runtime_prog.extend_from_slice(&[2, 1, 3, 2, 1]);
    runtime_prog.extend_from_slice(&[2, 1, 4, 3, 0]);
    runtime_prog.extend_from_slice(&encode_runtime_patched_call(
        &WETH_ADDR_BYTES,
        &withdraw_tpl,
        4,
        0,
    )?);

    let owner_payout_wei = gross_profit_weth - bribe_wei;
    let gross32 = bigint_to_be_fixed::<32>(gross_profit_weth)?;
    let rp_len = uint24_to_bytes(runtime_prog.len())?;
    let mut script = Vec::with_capacity(36 + runtime_prog.len() + 72);
    script.push(0x0e);
    script.extend_from_slice(&gross32);
    script.extend_from_slice(&rp_len);
    script.extend_from_slice(&runtime_prog);
    if bribe_wei > &zero {
        script.extend_from_slice(&encode_call_value_empty(&tipper, bribe_wei)?);
    }
    if owner_payout_wei > zero {
        script.extend_from_slice(&encode_call_value_empty(&owner, &owner_payout_wei)?);
    }
    Ok(CoinbaseSweepCalldata {
        calldata_hex: build_execute_calldata_hex(&script),
        script,
        owner_payout_wei,
    })
}

pub fn build_native_coinbase_sweep_calldata(
    execute_calldata_hex: &str,
    gross_profit_weth: &BigInt,
    bribe_wei: &BigInt,
    use_raw_entry: Option<bool>,
) -> Result<CoinbaseSweepCalldata, String> {
    let zero = BigInt::from(0u8);
    let max96 = BigInt::from(MAX_UINT96);
    if gross_profit_weth <= &zero || gross_profit_weth > &max96 {
        return Err("Error: coinbase sweep grossProfitWeth must be in (0, 2^96)".into());
    }
    if bribe_wei < &zero || bribe_wei > gross_profit_weth {
        return Err("Error: coinbase sweep bribeWei must be in [0, grossProfitWeth]".into());
    }
    let decoded = decode_botvm_execute_script(execute_calldata_hex)?;
    let orig_script = match unwrap_top_level_profit_delta_guard(&decoded, Some(WETH_ADDRESS_HEX)) {
        Some(u) => u.inner_script,
        None => decoded,
    };
    let script = if orig_script.is_empty() {
        let bribe12 = bigint_to_be_fixed::<12>(bribe_wei)?;
        let min_profit12 = bigint_to_be_fixed::<12>(gross_profit_weth)?;
        mev_botvm::encoder::concat_bytes(&[
            &[BOTVM_NATIVE_COINBASE_SWEEP_OPCODE],
            &bribe12,
            &min_profit12,
        ])
    } else {
        mev_botvm::encoder::encode_native_coinbase_sweep_v2(
            bribe_wei,
            gross_profit_weth,
            &orig_script,
        )
        .map_err(|e| format!("Error: {e}"))?
    };
    let calldata_hex = if use_raw_entry.unwrap_or(false) {
        build_raw_execute_calldata_hex(&script)
    } else {
        build_execute_calldata_hex(&script)
    };
    Ok(CoinbaseSweepCalldata {
        calldata_hex,
        script,
        owner_payout_wei: gross_profit_weth - bribe_wei,
    })
}

pub fn build_fast_weth_sweep_calldata(
    execute_calldata_hex: &str,
    pre_weth_balance: &BigInt,
    gross_profit_weth: &BigInt,
    bribe_wei: &BigInt,
    use_raw_entry: Option<bool>,
) -> Result<FastWethSweepCalldata, String> {
    let zero = BigInt::from(0u8);
    let max96 = BigInt::from(MAX_UINT96);
    if pre_weth_balance < &zero {
        return Err("Error: fast WETH sweep preWethBalance must be >= 0".into());
    }
    if gross_profit_weth <= &zero || gross_profit_weth > &max96 {
        return Err("Error: fast WETH sweep grossProfitWeth must be in (0, 2^96)".into());
    }
    let min_post_weth = pre_weth_balance + gross_profit_weth;
    if min_post_weth > max96 {
        return Err("Error: fast WETH sweep minPostWeth exceeds uint96".into());
    }
    if bribe_wei < &zero || bribe_wei > gross_profit_weth {
        return Err("Error: fast WETH sweep bribeWei must be in [0, grossProfitWeth]".into());
    }
    let decoded = decode_botvm_execute_script(execute_calldata_hex)?;
    let orig_script = match unwrap_top_level_profit_delta_guard(&decoded, Some(WETH_ADDRESS_HEX)) {
        Some(u) => u.inner_script,
        None => decoded,
    };
    let script = if orig_script.is_empty() {
        let bribe12 = bigint_to_be_fixed::<12>(bribe_wei)?;
        let min_post12 = bigint_to_be_fixed::<12>(&min_post_weth)?;
        let withdraw12 = bigint_to_be_fixed::<12>(gross_profit_weth)?;
        mev_botvm::encoder::concat_bytes(&[
            &[BOTVM_FAST_WETH_SWEEP_OPCODE],
            &bribe12,
            &min_post12,
            &withdraw12,
        ])
    } else {
        mev_botvm::encoder::encode_fast_weth_sweep_v3(
            bribe_wei,
            &min_post_weth,
            gross_profit_weth,
            &orig_script,
        )
        .map_err(|e| format!("Error: {e}"))?
    };
    let calldata_hex = if use_raw_entry.unwrap_or(false) {
        build_raw_execute_calldata_hex(&script)
    } else {
        build_execute_calldata_hex(&script)
    };
    Ok(FastWethSweepCalldata {
        calldata_hex,
        script,
        owner_payout_wei: gross_profit_weth - bribe_wei,
        min_post_weth,
    })
}

pub fn build_dynamic_weth_sweep_calldata(
    execute_calldata_hex: &str,
    params: &DynamicWethSweepParams,
    gross_profit_weth: Option<&BigInt>,
    bribe_wei: Option<&BigInt>,
    use_raw_entry: Option<bool>,
) -> Result<DynamicWethSweepCalldata, String> {
    let zero = BigInt::from(0u8);
    let one = BigInt::from(1u8);
    let max_floor = BigInt::from(MAX_DYNAMIC_WETH_SWEEP_GAS_FLOOR_WEI);
    let max_u32 = BigInt::from(MAX_DYNAMIC_WETH_SWEEP_GAS_U32);
    let max_min_net = BigInt::from(MAX_DYNAMIC_WETH_SWEEP_MIN_NET_WEI);
    let max_bps = BigInt::from(MAX_DYNAMIC_WETH_SWEEP_SHARE_BPS);

    if params.gas_budget_floor_wei < zero || params.gas_budget_floor_wei > max_floor {
        return Err("Error: dynamic WETH sweep gasBudgetFloorWei must be in [0, 2^96 - 1]".into());
    }
    if params.base_billed_gas < one || params.base_billed_gas > max_u32 {
        return Err("Error: dynamic WETH sweep baseBilledGas must be in [1, 2^32 - 1]".into());
    }
    if params.expected_inner_gas < zero || params.expected_inner_gas > max_u32 {
        return Err("Error: dynamic WETH sweep expectedInnerGas must be in [0, 2^32 - 1]".into());
    }
    if params.min_net_profit_wei < one || params.min_net_profit_wei > max_min_net {
        return Err("Error: dynamic WETH sweep minNetProfitWei must be in [1, 2^64 - 1]".into());
    }
    if params.share_bps < one || params.share_bps > max_bps {
        return Err("Error: dynamic WETH sweep shareBps must be in [1, 10000]".into());
    }
    let decoded = decode_botvm_execute_script(execute_calldata_hex)?;
    let orig_script = match unwrap_top_level_profit_delta_guard(&decoded, Some(WETH_ADDRESS_HEX)) {
        Some(u) => u.inner_script,
        None => decoded,
    };

    let script = if orig_script.is_empty() {
        let floor12 = bigint_to_be_fixed::<12>(&params.gas_budget_floor_wei)?;
        let billed4 = bigint_to_be_fixed::<4>(&params.base_billed_gas)?;
        let inner4 = bigint_to_be_fixed::<4>(&params.expected_inner_gas)?;
        let min_net8 = bigint_to_be_fixed::<8>(&params.min_net_profit_wei)?;
        let bps2 = bigint_to_be_fixed::<2>(&params.share_bps)?;
        mev_botvm::encoder::concat_bytes(&[
            &[BOTVM_DYNAMIC_WETH_SWEEP_OPCODE],
            &floor12,
            &billed4,
            &inner4,
            &min_net8,
            &bps2,
        ])
    } else {
        let floor_u128 = u128::try_from(&params.gas_budget_floor_wei).map_err(|_| {
            "Error: dynamic WETH sweep gasBudgetFloorWei must be in [0, 2^96 - 1]".to_string()
        })?;
        let billed_u32 = u32::try_from(&params.base_billed_gas).map_err(|_| {
            "Error: dynamic WETH sweep baseBilledGas must be in [1, 2^32 - 1]".to_string()
        })?;
        let inner_u32 = u32::try_from(&params.expected_inner_gas).map_err(|_| {
            "Error: dynamic WETH sweep expectedInnerGas must be in [0, 2^32 - 1]".to_string()
        })?;
        let min_net_u64 = u64::try_from(&params.min_net_profit_wei).map_err(|_| {
            "Error: dynamic WETH sweep minNetProfitWei must be in [1, 2^64 - 1]".to_string()
        })?;
        let bps_u16 = u16::try_from(&params.share_bps)
            .map_err(|_| "Error: dynamic WETH sweep shareBps must be in [1, 10000]".to_string())?;
        mev_botvm::encoder::encode_dynamic_weth_sweep_v5(
            floor_u128,
            billed_u32,
            inner_u32,
            min_net_u64,
            bps_u16,
            &orig_script,
        )
        .map_err(|e| format!("Error: {e}"))?
    };

    let resolved_raw =
        use_raw_entry.unwrap_or_else(|| is_raw_entry_calldata_hex(execute_calldata_hex));
    let calldata_hex = if resolved_raw {
        build_raw_execute_calldata_hex(&script)
    } else {
        build_execute_calldata_hex(&script)
    };

    let owner_payout_wei = match (gross_profit_weth, bribe_wei) {
        (Some(gross), Some(bribe)) => {
            if gross >= bribe {
                gross - bribe
            } else {
                zero
            }
        }
        (Some(gross), None) => {
            if gross > &params.gas_budget_floor_wei {
                let distributable = gross - &params.gas_budget_floor_wei;
                let cap = if distributable > params.min_net_profit_wei {
                    &distributable - &params.min_net_profit_wei
                } else {
                    zero
                };
                let raw_bid = (&distributable * &params.share_bps) / &max_bps;
                let est_bid = if raw_bid < cap { raw_bid } else { cap };
                gross - est_bid
            } else {
                zero
            }
        }
        _ => &params.gas_budget_floor_wei + &params.min_net_profit_wei,
    };

    Ok(DynamicWethSweepCalldata {
        calldata_hex,
        script,
        owner_payout_wei,
        mode: WethSweepEncodingMode::V5Dynamic0x17,
    })
}

pub fn can_use_dynamic_v5_weth_sweep(
    dynamic_share_sweep_supported: Option<bool>,
    params: Option<&DynamicWethSweepParams>,
) -> bool {
    if dynamic_share_sweep_supported != Some(true) {
        return false;
    }
    let Some(p) = params else {
        return false;
    };
    let zero = BigInt::from(0u8);
    let one = BigInt::from(1u8);
    p.gas_budget_floor_wei >= zero
        && p.gas_budget_floor_wei <= BigInt::from(MAX_DYNAMIC_WETH_SWEEP_GAS_FLOOR_WEI)
        && p.base_billed_gas >= one
        && p.base_billed_gas <= BigInt::from(MAX_DYNAMIC_WETH_SWEEP_GAS_U32)
        && p.expected_inner_gas >= zero
        && p.expected_inner_gas <= BigInt::from(MAX_DYNAMIC_WETH_SWEEP_GAS_U32)
        && p.min_net_profit_wei >= one
        && p.min_net_profit_wei <= BigInt::from(MAX_DYNAMIC_WETH_SWEEP_MIN_NET_WEI)
        && p.share_bps >= one
        && p.share_bps <= BigInt::from(MAX_DYNAMIC_WETH_SWEEP_SHARE_BPS)
}

pub fn can_use_fast_v3_weth_sweep(
    fast_v3_sweep_supported: Option<bool>,
    pre_weth_balance: Option<&BigInt>,
    gross_profit_weth: &BigInt,
) -> bool {
    let zero = BigInt::from(0u8);
    if fast_v3_sweep_supported != Some(true) {
        return false;
    }
    let Some(pre) = pre_weth_balance else {
        return false;
    };
    pre >= &zero
        && gross_profit_weth > &zero
        && (pre + gross_profit_weth) <= BigInt::from(MAX_UINT96)
}

#[allow(clippy::too_many_arguments)]
pub fn build_optimal_weth_sweep_calldata(
    execute_calldata_hex: &str,
    botvm_address: &str,
    owner_address: &str,
    gross_profit_weth: &BigInt,
    bribe_wei: &BigInt,
    pre_weth_balance: Option<&BigInt>,
    native_sweep_supported: bool,
    fast_v3_sweep_supported: bool,
    dynamic_share_sweep_supported: bool,
    dynamic_share_params: Option<&DynamicWethSweepParams>,
    use_raw_entry: Option<bool>,
    tipper_address: Option<&str>,
) -> Result<OptimalWethSweepCalldata, String> {
    let resolved_raw =
        use_raw_entry.unwrap_or_else(|| is_raw_entry_calldata_hex(execute_calldata_hex));

    if let Some(dp) = dynamic_share_params {
        if can_use_dynamic_v5_weth_sweep(Some(dynamic_share_sweep_supported), Some(dp)) {
            let dyn_res = build_dynamic_weth_sweep_calldata(
                execute_calldata_hex,
                dp,
                Some(gross_profit_weth),
                Some(bribe_wei),
                Some(resolved_raw),
            )?;
            return Ok(OptimalWethSweepCalldata {
                calldata_hex: dyn_res.calldata_hex,
                script: dyn_res.script,
                owner_payout_wei: dyn_res.owner_payout_wei,
                mode: dyn_res.mode,
                min_post_weth: None,
            });
        }
    }

    if let Some(pre) = pre_weth_balance {
        if can_use_fast_v3_weth_sweep(Some(fast_v3_sweep_supported), Some(pre), gross_profit_weth) {
            let fast = build_fast_weth_sweep_calldata(
                execute_calldata_hex,
                pre,
                gross_profit_weth,
                bribe_wei,
                Some(resolved_raw),
            )?;
            return Ok(OptimalWethSweepCalldata {
                calldata_hex: fast.calldata_hex,
                script: fast.script,
                owner_payout_wei: fast.owner_payout_wei,
                mode: WethSweepEncodingMode::V3Fast0x12,
                min_post_weth: Some(fast.min_post_weth),
            });
        }
    }

    if native_sweep_supported || fast_v3_sweep_supported || dynamic_share_sweep_supported {
        let native = build_native_coinbase_sweep_calldata(
            execute_calldata_hex,
            gross_profit_weth,
            bribe_wei,
            Some(resolved_raw),
        )?;
        return Ok(OptimalWethSweepCalldata {
            calldata_hex: native.calldata_hex,
            script: native.script,
            owner_payout_wei: native.owner_payout_wei,
            mode: WethSweepEncodingMode::V2Native0x10,
            min_post_weth: None,
        });
    }

    let legacy = build_coinbase_sweep_calldata(
        execute_calldata_hex,
        botvm_address,
        owner_address,
        gross_profit_weth,
        bribe_wei,
        tipper_address,
    )?;
    Ok(OptimalWethSweepCalldata {
        calldata_hex: legacy.calldata_hex,
        script: legacy.script,
        owner_payout_wei: legacy.owner_payout_wei,
        mode: WethSweepEncodingMode::LegacyTipper,
        min_post_weth: None,
    })
}

/// Exact minimum `distributable = realized_profit - actual_gas_cost` required by deployed BotVM v5
/// opcode `0x17` (`scripts/assemble-botvm-v5.mjs`) so neither `distributable > minNetProfitWei`
/// nor `bribeWei > 0` reverts `"min profit"`.
pub fn dynamic_0x17_min_distributable_wei(
    min_net_profit_wei: &BigInt,
    share_bps: &BigInt,
) -> BigInt {
    let zero = BigInt::from(0u8);
    let one = BigInt::from(1u8);
    let eff_min_net = if min_net_profit_wei > &zero {
        min_net_profit_wei.clone()
    } else {
        one.clone()
    };
    let min_bribe_dist = if share_bps > &zero {
        (BigInt::from(MAX_DYNAMIC_WETH_SWEEP_SHARE_BPS - 1) + share_bps) / share_bps
    } else {
        one.clone()
    };
    let eff_plus_1 = &eff_min_net + &one;
    if eff_plus_1 >= min_bribe_dist {
        eff_plus_1
    } else {
        min_bribe_dist
    }
}

/// Evaluates BotVM v5 opcode `0x17` exact on-chain coinbase payout & owner sweep floor formula
/// for realized WETH profit `realized_profit_wei` and observed `actual_base_fee_wei` /
/// `actual_inner_gas`. Returns `None` if the on-chain `0x17` guard reverts (`profit <= floor + min_net`
/// or `coinbase_bid == 0`).
pub fn evaluate_dynamic_0x17_onchain_payout(
    params: &DynamicWethSweepParams,
    realized_profit_wei: &BigInt,
    actual_base_fee_wei: &BigInt,
    actual_inner_gas: &BigInt,
) -> Option<(BigInt, BigInt)> {
    let zero = BigInt::from(0u8);
    let max_bps = BigInt::from(MAX_DYNAMIC_WETH_SWEEP_SHARE_BPS);
    if realized_profit_wei <= &zero
        || actual_base_fee_wei < &zero
        || actual_inner_gas < &zero
        || params.gas_budget_floor_wei < zero
        || params.base_billed_gas <= zero
        || params.expected_inner_gas < zero
        || params.min_net_profit_wei <= zero
        || params.share_bps <= zero
        || params.share_bps > max_bps
    {
        return None;
    }
    let extra_inner = if actual_inner_gas > &params.expected_inner_gas {
        actual_inner_gas - &params.expected_inner_gas
    } else {
        zero.clone()
    };
    let effective_billed_gas = &params.base_billed_gas + &extra_inner;
    let dynamic_gas_cost = &effective_billed_gas * actual_base_fee_wei;
    let floor_wei = if dynamic_gas_cost > params.gas_budget_floor_wei {
        dynamic_gas_cost
    } else {
        params.gas_budget_floor_wei.clone()
    };
    let min_required = &floor_wei + &params.min_net_profit_wei;
    if realized_profit_wei <= &min_required {
        return None;
    }
    let distributable = realized_profit_wei - &floor_wei;
    let max_bid = &distributable - &params.min_net_profit_wei;
    let raw_bid = (&distributable * &params.share_bps) / &max_bps;
    let coinbase_bid = if raw_bid < max_bid { raw_bid } else { max_bid };
    if coinbase_bid <= zero {
        return None;
    }
    let owner_payout = realized_profit_wei - &coinbase_bid;
    Some((coinbase_bid, owner_payout))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tipper_create2_and_dynamic_0x17_floor_exact() {
        let tipper = coinbase_tipper_address_checksum();
        assert_eq!(tipper.len(), 42);
        assert!(tipper.starts_with("0x"));
        assert_eq!(
            PRIORITY_FEE_GAS_VARIANCE_BUFFER, 2_000,
            "priority fee variance buffer"
        );
        let raw_cd = build_raw_execute_calldata_hex(&[0x04, 0x05]);
        let params = DynamicWethSweepParams {
            gas_budget_floor_wei: BigInt::from(100_000_000_000_000u64),
            base_billed_gas: BigInt::from(405_198u64),
            expected_inner_gas: BigInt::from(380_198u64),
            min_net_profit_wei: BigInt::from(1_000_000_000_000u64),
            share_bps: BigInt::from(9_500u64),
        };
        let built = build_dynamic_weth_sweep_calldata(
            &raw_cd,
            &params,
            Some(&BigInt::from(500_000_000_000_000u64)),
            None,
            Some(true),
        )
        .expect("0x17 encode");
        assert_eq!(built.script[0], BOTVM_DYNAMIC_WETH_SWEEP_OPCODE);
        assert_eq!(built.script.len(), 33);
        let (bid, owner) = evaluate_dynamic_0x17_onchain_payout(
            &params,
            &BigInt::from(500_000_000_000_000u64),
            &BigInt::from(200_000_000u64),
            &BigInt::from(380_198u64),
        )
        .expect("on-chain 0x17 survives");
        assert_eq!(bid, BigInt::from(380_000_000_000_000u64));
        assert_eq!(owner, BigInt::from(120_000_000_000_000u64));
        assert!(
            evaluate_dynamic_0x17_onchain_payout(
                &params,
                &BigInt::from(100_500_000_000_000u64),
                &BigInt::from(200_000_000u64),
                &BigInt::from(380_198u64),
            )
            .is_none()
        );
        // Exact boundary: realized_profit == floor + min_net reverts on-chain (`!(distributable > minNet)`).
        assert!(
            evaluate_dynamic_0x17_onchain_payout(
                &params,
                &BigInt::from(101_000_000_000_000u64),
                &BigInt::from(200_000_000u64),
                &BigInt::from(380_198u64),
            )
            .is_none()
        );
        // Dynamic linear mode (expected_inner_gas = 0): actualGasCost scales purely with realized inner gas.
        let linear_params = DynamicWethSweepParams {
            gas_budget_floor_wei: BigInt::from(6_000_000_000_000u64),
            base_billed_gas: BigInt::from(60_000u64),
            expected_inner_gas: BigInt::from(0u64),
            min_net_profit_wei: BigInt::from(1_000_000_000_000u64),
            share_bps: BigInt::from(9_900u64),
        };
        let bf = BigInt::from(100_000_000u64); // 0.1 gwei
        let (bid_single, owner_single) = evaluate_dynamic_0x17_onchain_payout(
            &linear_params,
            &BigInt::from(80_000_000_000_000u64),
            &bf,
            &BigInt::from(180_000u64), // single surviving cycle: effective gas = 240k -> 24 µE
        )
        .expect("single survival");
        // distributable = 80 - 24 = 56 µE, cap = 55 µE, raw = 55.44 µE -> bid = 55 µE, owner = 25 µE
        assert_eq!(bid_single, BigInt::from(55_000_000_000_000u64));
        assert_eq!(owner_single, BigInt::from(25_000_000_000_000u64));
        let (bid_full, owner_full) = evaluate_dynamic_0x17_onchain_payout(
            &linear_params,
            &BigInt::from(140_000_000_000_000u64),
            &bf,
            &BigInt::from(340_000u64), // full pack: effective gas = 400k -> 40 µE
        )
        .expect("full pack");
        // distributable = 140 - 40 = 100 µE, raw = 99 µE == cap -> bid = 99 µE, owner = 41 µE
        assert_eq!(bid_full, BigInt::from(99_000_000_000_000u64));
        assert_eq!(owner_full, BigInt::from(41_000_000_000_000u64));
    }

    #[test]
    fn botvm_delegation_parity_exact() {
        let raw_sel = keccak256(b"executeRaw()");
        assert_eq!(
            &raw_sel[..4],
            &mev_botvm::constants::BOTVM_EXECUTE_RAW_SELECTOR
        );
        let sub_sel = keccak256(b"execSubscript(bytes)");
        assert_eq!(
            &sub_sel[..4],
            &mev_botvm::constants::BOTVM_SUBSCRIPT_SELECTOR
        );

        // Capability magic checks match mev_botvm
        assert!(supports_botvm_native_coinbase_sweep(Some(
            "0x6000424F54564D56321000"
        )));
        assert!(supports_botvm_v3_fast_opcodes(Some(
            "0x6000424f54564d56331200"
        )));
        assert!(supports_botvm_v4_dynamic_opcodes(Some(
            "0x6000424f54564d56341500"
        )));
        assert!(supports_botvm_v5_dynamic_sweep(Some(
            "0x6000424f54564d56351700"
        )));
        assert!(!supports_botvm_v5_dynamic_sweep(None));

        // ABI execute(bytes) and executeRaw() round-trip + error messages
        let sample_script = vec![0x04, 0x05, 0x07];
        let exec_hex = build_execute_calldata_hex(&sample_script);
        assert!(exec_hex.starts_with("0x09c5eabe"));
        assert_eq!(
            decode_botvm_execute_script(&exec_hex).expect("decode execute"),
            sample_script
        );
        let raw_hex = build_raw_execute_calldata_hex(&sample_script);
        assert!(raw_hex.starts_with("0x061cf194"));
        assert_eq!(
            decode_botvm_execute_script(&raw_hex).expect("decode executeRaw"),
            sample_script
        );
        assert_eq!(
            decode_botvm_execute_script("not-hex").unwrap_err(),
            "Error: invalid BotVM execute calldata hex"
        );
        assert_eq!(
            decode_botvm_execute_script("0x1234").unwrap_err(),
            "Error: BotVM execute calldata shorter than 4-byte selector"
        );
        assert_eq!(
            decode_botvm_execute_script("0xdeadbeef00").unwrap_err(),
            "Error: unsupported BotVM execute selector 0xdeadbeef"
        );
        assert_eq!(
            uint24_to_bytes(0x0100_0000).unwrap_err(),
            "Error: uint24 overflow: 16777216"
        );

        // 0x15 unwrap parity
        let mut guarded = vec![BOTVM_PROFIT_DELTA_GUARD_OPCODE];
        guarded.extend_from_slice(&WETH_ADDR_BYTES);
        guarded.extend_from_slice(&bigint_to_be_fixed::<12>(&BigInt::from(12345u64)).unwrap());
        guarded.extend_from_slice(&sample_script);
        let unwrapped = unwrap_top_level_profit_delta_guard(&guarded, Some(WETH_ADDRESS_HEX))
            .expect("unwrap 0x15");
        assert_eq!(unwrapped.min_profit, BigInt::from(12345u64));
        assert_eq!(unwrapped.inner_script, sample_script);
        assert!(unwrap_top_level_profit_delta_guard(
            &guarded,
            Some("0x0000000000000000000000000000000000000001")
        )
        .is_none());
    }
}
