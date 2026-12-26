//! BotVM Executor calldata builders, raw-entry safety validator, owner-patched artifact loader,
//! and final-simulation lowering orchestration.
//! Ports `listener/src/shared/executor/botvm-executor.ts`, `botvm-simulator.ts`,
//! and `final-sim-lowering.ts`.

#![forbid(unsafe_code)]

use crate::constants::{
    BOTVM_EXECUTE_RAW_SELECTOR, BOTVM_EXECUTE_SELECTOR, MIN_PHYSICAL_ARB_GAS_FLOOR,
};
use crate::encoder::{bytes_to_hex, hex_to_bytes};
use crate::v4_dynamic_compiler::is_botvm_v4_compact_dynamic_script;
use alloy_primitives::{keccak256, Address, B256};
use mev_contracts::RuntimeClock;
use num_bigint::BigInt;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::path::Path;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ForkBotVmRuntimeReceipt {
    pub owner: String,
    pub executor: String,
    pub artifact_sha256: String,
    pub runtime_code_sha256: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BotVmRuntimeCode {
    pub code_hex: String,
    pub code_bytes: Vec<u8>,
    pub keccak256: B256,
}

pub fn dry_run_botvm_code_override_enabled(
    flag: Option<&str>,
    dry_run: bool,
    block_scan_submit: bool,
) -> Result<bool, String> {
    if let Some(f) = flag {
        if f != "0" && f != "1" {
            return Err("SEARCHER_DRY_RUN_BOTVM_CODE_OVERRIDE must be 0 or 1".to_string());
        }
        if f == "1" {
            if !dry_run || block_scan_submit {
                return Err(
                    "SEARCHER_DRY_RUN_BOTVM_CODE_OVERRIDE requires dry-run with block-scan submission disabled"
                        .to_string(),
                );
            }
            return Ok(true);
        }
    }
    Ok(false)
}

pub fn fork_botvm_installation_enabled(
    blind_production_audit: bool,
    flag: Option<&str>,
) -> Result<bool, String> {
    if let Some(f) = flag {
        if f != "0" && f != "1" {
            return Err("SEARCHER_BLIND_INSTALL_FORK_BOTVM must be 0 or 1".to_string());
        }
        if !blind_production_audit && f == "1" {
            return Err("SEARCHER_BLIND_INSTALL_FORK_BOTVM is replay-only".to_string());
        }
        return Ok(blind_production_audit && f == "1");
    }
    Ok(false)
}

pub fn raw_execution_entry_enabled(flag: Option<&str>) -> Result<bool, String> {
    match flag {
        None | Some("0") => Ok(false),
        Some("1") => Ok(true),
        Some(_) => Err("SEARCHER_BOTVM_RAW_ENTRY must be 0 or 1".to_string()),
    }
}

/// Canonical ABI `execute(bytes)` calldata bytes (`0x09c5eabe`).
pub fn build_execute_calldata_bytes(script: &[u8]) -> Vec<u8> {
    let padded_len = (script.len() + 31) & !31;
    let mut out = vec![0u8; 4 + 32 + 32 + padded_len];
    out[0..4].copy_from_slice(&BOTVM_EXECUTE_SELECTOR);
    out[35] = 0x20;
    let len_u32 = script.len() as u32;
    out[64..68].copy_from_slice(&len_u32.to_be_bytes());
    if !script.is_empty() {
        out[68..68 + script.len()].copy_from_slice(script);
    }
    out
}

pub fn build_execute_calldata(script: &[u8]) -> String {
    bytes_to_hex(&build_execute_calldata_bytes(script))
}

/// Raw `executeRaw()` calldata bytes (`0x061cf194` + raw script).
/// Strictly gated by `can_use_raw_execute_calldata(script)`.
pub fn build_raw_execute_calldata_bytes(script: &[u8]) -> Result<Vec<u8>, String> {
    if !can_use_raw_execute_calldata(script) {
        return Err("script requires ABI entry context".to_string());
    }
    let mut out = Vec::with_capacity(4 + script.len());
    out.extend_from_slice(&BOTVM_EXECUTE_RAW_SELECTOR);
    out.extend_from_slice(script);
    Ok(out)
}

pub fn build_raw_execute_calldata(script: &[u8]) -> Result<String, String> {
    Ok(bytes_to_hex(&build_raw_execute_calldata_bytes(script)?))
}

fn read_u24(buf: &[u8], at: usize) -> Option<usize> {
    let b = buf.get(at..at + 3)?;
    Some(((b[0] as usize) << 16) | ((b[1] as usize) << 8) | (b[2] as usize))
}

fn walk_runtime_program_raw_safe(script: &[u8], start: usize, end: usize, depth: usize) -> bool {
    if depth > 8 || end.saturating_sub(start) < 2 {
        return false;
    }
    let first = script[start];
    if first != 1 && first != 2 {
        return false;
    }
    let sequence = first == 2;
    let mut p = start + 1;
    let mut count = 0usize;
    while p < end {
        count += 1;
        if count > 128 {
            return false;
        }
        let op = script[p];
        if sequence && !matches!(op, 9..=12) {
            return false;
        }
        let size: Option<usize> = match op {
            0 | 9 => Some(34),
            2 | 6 => Some(5),
            3 => Some(3),
            4 => Some(74),
            5 => Some(2),
            11 => Some(37),
            1 => {
                if p + 30 > end {
                    return false;
                }
                let at = p + 30 + (script[p + 29] as usize) * 4;
                if at + 3 > end {
                    return false;
                }
                read_u24(script, at).map(|l| at + 3 + l - p)
            }
            12 if sequence => {
                if p + 30 > end {
                    return false;
                }
                read_u24(script, p + 27).map(|l| 30 + l)
            }
            10 => {
                if p + 24 > end {
                    return false;
                }
                read_u24(script, p + 21).map(|l| 24 + l)
            }
            8 => {
                if p + 7 > end {
                    return false;
                }
                let Some(l) = read_u24(script, p + 4) else {
                    return false;
                };
                let sz = 7 + l;
                if p + sz > end || !walk_runtime_program_raw_safe(script, p + 7, p + sz, depth + 1)
                {
                    return false;
                }
                Some(sz)
            }
            // Opcode 7 (calldata load) is explicitly rejected for raw entry.
            _ => None,
        };
        let Some(sz) = size else {
            return false;
        };
        if p + sz > end {
            return false;
        }
        p += sz;
    }
    p == end
}

/// Exact port of `canUseRawExecuteCalldata` from `botvm-executor.ts`.
pub fn can_use_raw_execute_calldata(script: &[u8]) -> bool {
    if script.len() >= 3 && script[0] == 15 && script[1] == 2 {
        return walk_runtime_program_raw_safe(script, 1, script.len(), 0);
    }
    if script.len() >= 38
        && script[0] == 14
        && read_u24(script, 33) == Some(script.len() - 36)
    {
        return walk_runtime_program_raw_safe(script, 36, script.len(), 0);
    }
    if script.is_empty() {
        return false;
    }
    let mut ip = 0usize;
    let mut ops = 0usize;
    let mut has_call = false;
    while ip < script.len() {
        ops += 1;
        if ops > 128 {
            return false;
        }
        let op = script[ip];
        ip += 1;
        match op {
            0x00 => {
                if ip + 23 > script.len() {
                    return false;
                }
                let Some(len) = read_u24(script, ip + 20) else {
                    return false;
                };
                ip += 23 + len;
                has_call = true;
            }
            0x01 => {
                if ip + 35 > script.len() {
                    return false;
                }
                let Some(len) = read_u24(script, ip + 32) else {
                    return false;
                };
                ip += 35 + len;
                has_call = true;
            }
            0x02 => ip += 3,
            0x03 => {
                let Some(len) = read_u24(script, ip) else {
                    return false;
                };
                ip += 3 + len;
            }
            0x04 | 0x05 => {}
            0x08 => ip += 52,
            0x0a => {
                ip += 104;
                has_call = true;
            }
            0x0e => {
                if ip + 35 > script.len() {
                    return false;
                }
                let Some(len) = read_u24(script, ip + 32) else {
                    return false;
                };
                if ip + 35 + len > script.len()
                    || !walk_runtime_program_raw_safe(script, ip + 35, ip + 35 + len, 0)
                {
                    return false;
                }
                ip += 35 + len;
                has_call = true;
            }
            0x10 => {
                if ip + 24 >= script.len() {
                    return false;
                }
                return can_use_raw_execute_calldata(&script[ip + 24..]);
            }
            0x11 => {
                if ip + 24 > script.len() {
                    return false;
                }
                let field2 = ((script[ip] as usize) << 8) | (script[ip + 1] as usize);
                if field2 == 0 {
                    return false;
                }
                let len = ((script[ip + 22] as usize) << 8) | (script[ip + 23] as usize);
                ip += 24 + len;
                has_call = true;
            }
            0x12 => {
                if ip + 36 >= script.len() {
                    return false;
                }
                return can_use_raw_execute_calldata(&script[ip + 36..]);
            }
            0x13 => {
                if ip + 31 > script.len() {
                    return false;
                }
                let flags = script[ip];
                if (flags & 0x40) != 0 {
                    return false;
                }
                if (flags & 0x01) != 0 {
                    let field2 = ((script[ip + 1] as usize) << 8) | (script[ip + 2] as usize);
                    if field2 == 0 {
                        return false;
                    }
                }
                let len = ((script[ip + 29] as usize) << 8) | (script[ip + 30] as usize);
                ip += 31 + len;
                has_call = true;
            }
            0x14 => {
                if ip >= script.len() {
                    return false;
                }
                match script[ip] {
                    0 | 1 => ip += 21,
                    4 => ip += 17,
                    _ => return false,
                }
            }
            0x15 => {
                if ip + 32 >= script.len() {
                    return false;
                }
                return can_use_raw_execute_calldata(&script[ip + 32..]);
            }
            0x16 => {
                if ip == script.len() {
                    return false;
                }
                while ip < script.len() {
                    if ip + 6 > script.len() {
                        return false;
                    }
                    let Some(gas) = read_u24(script, ip) else {
                        return false;
                    };
                    let Some(len) = read_u24(script, ip + 3) else {
                        return false;
                    };
                    if gas == 0 || len == 0 {
                        return false;
                    }
                    ip += 6 + len;
                }
                return ip == script.len();
            }
            0x17 => {
                if ip + 30 >= script.len() {
                    return false;
                }
                return can_use_raw_execute_calldata(&script[ip + 30..]);
            }
            _ => return false,
        }
        if ip > script.len() {
            return false;
        }
    }
    has_call && ip == script.len()
}

#[derive(Debug, Deserialize)]
struct FoundryImmutableRef {
    start: usize,
    length: usize,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FoundryDeployedBytecode {
    object: Option<String>,
    #[serde(default)]
    immutable_references: BTreeMap<String, Vec<FoundryImmutableRef>>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FoundryArtifact {
    deployed_bytecode: Option<FoundryDeployedBytecode>,
}

/// Patches Foundry `BotVM*.json` deployed bytecode immutables with `owner` address.
pub fn patch_botvm_runtime_artifact_json(
    artifact_json: &str,
    owner: Address,
) -> Result<BotVmRuntimeCode, String> {
    let parsed: FoundryArtifact = serde_json::from_str(artifact_json)
        .map_err(|e| format!("invalid BotVM artifact JSON: {e}"))?;
    let deployed = parsed
        .deployed_bytecode
        .ok_or_else(|| "BotVM artifact missing deployedBytecode".to_string())?;
    let object_hex = deployed
        .object
        .filter(|s| !s.is_empty() && s != "0x")
        .ok_or_else(|| "BotVM artifact missing deployed bytecode; run forge build".to_string())?;
    let mut bytes = hex_to_bytes(&object_hex)?;
    for refs in deployed.immutable_references.values() {
        for r in refs {
            if r.length < 20 || r.start.saturating_add(r.length) > bytes.len() {
                return Err("BotVM immutable reference out of bounds".to_string());
            }
            let pad = r.length - 20;
            bytes[r.start..r.start + pad].fill(0);
            bytes[r.start + pad..r.start + r.length].copy_from_slice(owner.as_slice());
        }
    }
    let code_hex = bytes_to_hex(&bytes);
    let hash = keccak256(&bytes);
    Ok(BotVmRuntimeCode {
        code_hex,
        code_bytes: bytes,
        keccak256: hash,
    })
}

pub fn load_botvm_runtime_code_from_path(
    artifact_path: &Path,
    owner: Address,
) -> Result<BotVmRuntimeCode, String> {
    let raw = std::fs::read_to_string(artifact_path)
        .map_err(|e| format!("read BotVM artifact {}: {e}", artifact_path.display()))?;
    patch_botvm_runtime_artifact_json(&raw, owner)
}

pub fn fork_botvm_runtime_receipt_from_json(
    artifact_json: &str,
    owner: Address,
    executor: Address,
) -> Result<ForkBotVmRuntimeReceipt, String> {
    let runtime = patch_botvm_runtime_artifact_json(artifact_json, owner)?;
    let artifact_sha256 = hex::encode(Sha256::digest(artifact_json.as_bytes()));
    let runtime_code_sha256 = hex::encode(Sha256::digest(&runtime.code_bytes));
    Ok(ForkBotVmRuntimeReceipt {
        owner: format!("{owner:#x}"),
        executor: format!("{executor:#x}"),
        artifact_sha256,
        runtime_code_sha256,
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BotVmSimulationResult {
    pub success: bool,
    pub profit_token: String,
    pub pre_profit_token_balance: Option<BigInt>,
    pub gross_profit: BigInt,
    pub gas_used: u64,
    pub net_profit: BigInt,
    pub revert_reason: Option<String>,
    pub calldata_hex: String,
    pub script_hex: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FinalSimLoweringMode {
    SingleLowered,
    EarlyWave1PlusLowered,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FinalSimLoweringOutcome<E = ()> {
    pub unlowered_sim: BotVmSimulationResult,
    pub final_sim: BotVmSimulationResult,
    pub lowered: bool,
    pub early_wave: Option<E>,
}

/// Pure-Rust port of `runFinalSimWithLowering` (`listener/src/searcher/simulator/final-sim-lowering.ts`).
/// Uses injected `RuntimeClock` instead of wall-clock `SystemTime::now()`.
#[allow(clippy::too_many_arguments)]
pub fn run_final_sim_with_lowering<E, FBuild, FLower>(
    mode: FinalSimLoweringMode,
    unlowered_sim: BotVmSimulationResult,
    clock: &dyn RuntimeClock,
    lowering_deadline_at_ms: u64,
    aborted: bool,
    gross_profit_weth: Option<u128>,
    next_base_fee: Option<u128>,
    mut build_early_wave: FBuild,
    mut lower_profitable_sim: FLower,
) -> FinalSimLoweringOutcome<E>
where
    FBuild: FnMut(&BotVmSimulationResult) -> Option<E>,
    FLower: FnMut(&BotVmSimulationResult) -> Option<BotVmSimulationResult>,
{
    let zero = BigInt::from(0u8);
    if !unlowered_sim.success || unlowered_sim.net_profit <= zero {
        return FinalSimLoweringOutcome {
            final_sim: unlowered_sim.clone(),
            unlowered_sim,
            lowered: false,
            early_wave: None,
        };
    }

    let early_wave = if mode == FinalSimLoweringMode::EarlyWave1PlusLowered {
        build_early_wave(&unlowered_sim)
    } else {
        None
    };

    if let Some(ref script_hex) = unlowered_sim.script_hex {
        if let Ok(bytes) = hex_to_bytes(script_hex) {
            if is_botvm_v4_compact_dynamic_script(&bytes, true) {
                return FinalSimLoweringOutcome {
                    final_sim: unlowered_sim.clone(),
                    unlowered_sim,
                    lowered: false,
                    early_wave,
                };
            }
        }
    }

    let is_impossible_dust = early_wave.is_none()
        && gross_profit_weth
            .zip(next_base_fee)
            .is_some_and(|(gp, bf)| {
                bf > 0 && gp <= u128::from(MIN_PHYSICAL_ARB_GAS_FLOOR).saturating_mul(bf)
            });

    if is_impossible_dust || aborted || clock.now_unix_ms() >= lowering_deadline_at_ms {
        return FinalSimLoweringOutcome {
            final_sim: unlowered_sim.clone(),
            unlowered_sim,
            lowered: false,
            early_wave,
        };
    }

    match lower_profitable_sim(&unlowered_sim) {
        Some(candidate) if candidate.success => FinalSimLoweringOutcome {
            unlowered_sim,
            final_sim: candidate,
            lowered: true,
            early_wave,
        },
        _ => FinalSimLoweringOutcome {
            final_sim: unlowered_sim.clone(),
            unlowered_sim,
            lowered: false,
            early_wave,
        },
    }
}
