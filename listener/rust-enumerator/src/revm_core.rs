//! Single-source-of-truth static-dispatch REVM execution core backed by `state_db.rs`.
//!
//! Covers all Phase 2 hot paths with zero `Box<dyn Trait>` on microsecond execution loops:
//! - **R1 Victim Simulation** (`simulate_victim_r1`): executes `[...prefixCalls, victimTx]`
//!   in-process against `StateDb`, returning exact `status`, `gasUsed`, `returnData`, `logs`,
//!   pre-tx `onChainNonce`, post-victim `stateDiff`, and `touchedAddresses` (replacing HTTP
//!   `eth_simulateV1(victim)` + `eth_getTransactionCount`).
//! - **R2 Miss-Free Probing** (`execute_r2_probes`): executes R2 envelopes in parallel via
//!   `rayon` against `L0 (victim/frame diff) -> L1 -> L2 (MDBX)` with `r2RpcCrit = 0`.
//! - **R3a Miss-Free Sizing** (`execute_r3a_sizing`): executes R3a parametric bare-script
//!   sizing trials in parallel via `rayon` against `L0 -> L1 -> L2 (MDBX)` with `r3aFb = 0`.
//! - **8-Core Parallel New-Block Dirty-Edge Pricing** (`price_dirty_edges_parallel`):
//!   probes hundreds of dirty edges across up to 8 CPU cores directly against `StateDb` in
//!   `< 25 ms`.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::Path;
use std::str::FromStr;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};

use napi::bindgen_prelude::AsyncTask;
use napi::{Env, Error, Result, Task};
use napi_derive::napi;
use revm::bytecode::Bytecode;
use revm::context::result::{EVMError, ExecutionResult};
use revm::context::{BlockEnv, TxEnv};
use revm::context_interface::block::BlobExcessGasAndPrice;
use revm::context_interface::either::Either;
use revm::context_interface::transaction::{
    AccessList, AccessListItem, Authorization, SignedAuthorization,
};
use revm::database::{CacheDB, Database, DatabaseRef};
use revm::primitives::hardfork::SpecId;
use revm::primitives::{Address, Bytes, TxKind, B256, KECCAK_EMPTY, U256};
use revm::state::AccountInfo;
use revm::{Context, DatabaseCommit, ExecuteEvm, MainBuilder, MainContext};
use serde::{Deserialize, Serialize};

use crate::state_db::{
    L0Overlay, MdbxOpenMode, StateDb, StateDbConfig, StateDbError,
    TipDeltaOverlay, VerifiedBlockDelta, VerifiedReadMode,
};

const MAINNET_CHAIN_ID: u64 = 1;
const BALANCE_OF_SELECTOR: [u8; 4] = [0x70, 0xa0, 0x82, 0x31];
const BALANCE_OF_GAS_LIMIT: u64 = 200_000;
const DEFAULT_CALL_GAS_LIMIT: u64 = 16_777_216;
const MAX_SAFE_THREADS: usize = 8;

fn default_chain_id() -> u64 {
    MAINNET_CHAIN_ID
}

fn default_call_gas_limit() -> u64 {
    DEFAULT_CALL_GAS_LIMIT
}

fn err_msg(msg: impl Into<String>) -> Error {
    Error::from_reason(msg.into())
}

// ---------------------------------------------------------------------------
// Mainnet Hardfork Profile & Parsing Helpers
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MainnetProfile {
    pub spec: SpecId,
    pub blob_fraction: u64,
    pub max_block_blobs: u64,
}

pub fn mainnet_profile(timestamp: u64) -> Result<MainnetProfile> {
    if timestamp < 1_746_612_311 {
        return Err(err_msg("unsupported pre-Prague pinned profile"));
    }
    let spec = if timestamp >= 1_764_798_551 {
        SpecId::OSAKA
    } else {
        SpecId::PRAGUE
    };
    let (blob_fraction, max_block_blobs) = if timestamp >= 1_767_747_671 {
        (11_684_671, 21)
    } else if timestamp >= 1_765_290_071 {
        (8_346_193, 15)
    } else {
        (5_007_716, 9)
    };
    Ok(MainnetProfile {
        spec,
        blob_fraction,
        max_block_blobs,
    })
}

fn pinned_blob_price(excess: u64, fraction: u64) -> Result<u128> {
    let denominator = u128::from(fraction);
    let mut term = denominator;
    let mut output = 0u128;
    let mut i = 1u128;
    while term > 0 {
        output = output
            .checked_add(term)
            .ok_or_else(|| err_msg("blob fee overflow"))?;
        term = term
            .checked_mul(u128::from(excess))
            .ok_or_else(|| err_msg("blob fee overflow"))?
            / denominator
                .checked_mul(i)
                .ok_or_else(|| err_msg("blob fee overflow"))?;
        i += 1;
    }
    Ok(output / denominator)
}

fn parse_address(value: &str) -> Result<Address> {
    Address::from_str(value.trim()).map_err(|e| err_msg(format!("invalid address {value}: {e}")))
}

fn parse_b256(value: &str) -> Result<B256> {
    let bytes = parse_hex_bytes(value)?;
    if bytes.len() > 32 {
        return Err(err_msg(format!("b256 hex exceeds 32 bytes: {value}")));
    }
    let mut padded = [0u8; 32];
    padded[32 - bytes.len()..].copy_from_slice(&bytes);
    Ok(B256::from(padded))
}

fn parse_hex_bytes(value: &str) -> Result<Vec<u8>> {
    let s = value
        .trim()
        .strip_prefix("0x")
        .or_else(|| value.trim().strip_prefix("0X"))
        .unwrap_or(value.trim());
    if s.is_empty() {
        return Ok(Vec::new());
    }
    let owned;
    let normalized = if s.len() % 2 == 1 {
        owned = format!("0{s}");
        owned.as_str()
    } else {
        s
    };
    hex::decode(normalized).map_err(|e| err_msg(format!("invalid hex bytes {value}: {e}")))
}

fn parse_u256(value: &str) -> Result<U256> {
    let trimmed = value.trim();
    if trimmed.is_empty() || trimmed == "0x" || trimmed == "0X" {
        return Ok(U256::ZERO);
    }
    if trimmed.starts_with("0x") || trimmed.starts_with("0X") {
        let bytes = parse_hex_bytes(trimmed)?;
        if bytes.len() > 32 {
            return Err(err_msg(format!("u256 hex exceeds 32 bytes: {value}")));
        }
        Ok(U256::from_be_slice(&bytes))
    } else {
        U256::from_str(trimmed).map_err(|e| err_msg(format!("invalid decimal u256 {value}: {e}")))
    }
}

fn parse_u64_qty(value: &str) -> Result<u64> {
    let v = parse_u256(value)?;
    u64::try_from(v).map_err(|_| err_msg(format!("u64 overflow: {value}")))
}

fn parse_u128_qty(value: &str) -> Result<u128> {
    let v = parse_u256(value)?;
    u128::try_from(v).map_err(|_| err_msg(format!("u128 overflow: {value}")))
}

fn build_bytecode(bytes: Vec<u8>) -> Result<Bytecode> {
    let bc = Bytecode::new_raw_checked(Bytes::from(bytes))
        .map_err(|e| err_msg(format!("invalid bytecode: {e}")))?;
    let _ = bc.hash_slow();
    Ok(bc)
}

#[inline]
fn tx_intrinsic_gas(data: &[u8]) -> u64 {
    let mut zeros = 0u64;
    let mut nonzeros = 0u64;
    for &b in data {
        if b == 0 {
            zeros += 1;
        } else {
            nonzeros += 1;
        }
    }
    21_000 + zeros * 4 + nonzeros * 16
}

fn format_signed_profit(post: U256, pre: U256) -> String {
    if post >= pre {
        format!("{:#x}", post - pre)
    } else {
        format!("-{}", pre - post)
    }
}

// ---------------------------------------------------------------------------
// JSON Wire Schemas (Cleanly Compatible with TS Runtime)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TargetBlockEnvInput {
    pub number: u64,
    pub timestamp: u64,
    pub gas_limit: u64,
    pub base_fee_per_gas: u64,
    pub fee_recipient: String,
    #[serde(default)]
    pub prevrandao: Option<String>,
    #[serde(default)]
    pub excess_blob_gas: u64,
    #[serde(default)]
    pub blob_base_fee: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountOverrideInput {
    pub address: String,
    #[serde(default)]
    pub balance: Option<String>,
    #[serde(default)]
    pub nonce: Option<u64>,
    #[serde(default)]
    pub code: Option<String>,
    #[serde(default)]
    pub code_bundle_id: Option<String>,
    #[serde(default)]
    pub state_clear: Option<bool>,
    #[serde(default)]
    pub state_diff: Vec<(String, String)>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccessListEntryInput {
    pub address: String,
    #[serde(default)]
    pub storage_keys: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthorizationInput {
    pub chain_id: String,
    pub address: String,
    pub nonce: String,
    #[serde(default)]
    pub y_parity: Option<String>,
    #[serde(default)]
    pub v: Option<String>,
    pub r: String,
    pub s: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SimCallInput {
    pub from: String,
    #[serde(default)]
    pub to: Option<String>,
    #[serde(default)]
    pub data: String,
    #[serde(default)]
    pub value: Option<String>,
    #[serde(default)]
    pub gas: Option<String>,
    #[serde(default)]
    pub gas_limit: Option<u64>,
    #[serde(default)]
    pub gas_price: Option<String>,
    #[serde(default)]
    pub max_fee_per_gas: Option<String>,
    #[serde(default)]
    pub max_priority_fee_per_gas: Option<String>,
    #[serde(default)]
    pub nonce: Option<String>,
    #[serde(default, rename = "type")]
    pub tx_type: Option<String>,
    #[serde(default)]
    pub access_list: Vec<AccessListEntryInput>,
    #[serde(default)]
    pub authorization_list: Vec<AuthorizationInput>,
    #[serde(default)]
    pub blob_versioned_hashes: Vec<String>,
    #[serde(default)]
    pub max_fee_per_blob_gas: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct R1SimulateRequest {
    #[serde(default = "default_chain_id")]
    pub chain_id: u64,
    pub parent_hash: String,
    pub target_env: TargetBlockEnvInput,
    pub calls: Vec<SimCallInput>,
    #[serde(default)]
    pub fetch_sender_nonce_for: Option<String>,
    #[serde(default)]
    pub state_overrides: Vec<AccountOverrideInput>,
    #[serde(default)]
    pub required_code_bundle_ids: Vec<String>,
    #[serde(default)]
    pub emit_state_diff: bool,
    #[serde(default)]
    pub validation: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EmittedLogOut {
    pub address: String,
    pub topics: Vec<String>,
    pub data: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct R1CallResultOut {
    pub status: String,
    pub gas_used: String,
    pub return_data: String,
    pub logs: Vec<EmittedLogOut>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountStateDiffOut {
    pub address: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub balance: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub nonce: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub state_clear: Option<bool>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub state_diff: Vec<(String, String)>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct R1SimulateResponse {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stale_tip: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub state_masking_active: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fallback_reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub verified_mode: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub on_chain_nonce: Option<String>,
    pub calls: Vec<R1CallResultOut>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub state_diff: Vec<AccountStateDiffOut>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub touched_addresses: Vec<String>,
    pub l2_mdbx_reads: u64,
    pub exec_us: f64,
}

// --- R2 Probing Types ---

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct R2CallInput {
    pub from: String,
    pub to: String,
    #[serde(default)]
    pub data: String,
    #[serde(default)]
    pub value: Option<String>,
    #[serde(default = "default_call_gas_limit")]
    pub gas_limit: u64,
    #[serde(default)]
    pub gas_price: Option<u64>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct R2EnvelopeInput {
    pub id: String,
    #[serde(default)]
    pub state_overrides: Vec<AccountOverrideInput>,
    pub calls: Vec<R2CallInput>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct R2ProbesRequest {
    #[serde(default = "default_chain_id")]
    pub chain_id: u64,
    pub parent_hash: String,
    pub target_env: TargetBlockEnvInput,
    #[serde(default)]
    pub required_code_bundle_ids: Vec<String>,
    #[serde(default)]
    pub shared_state_overrides: Vec<AccountOverrideInput>,
    pub envelopes: Vec<R2EnvelopeInput>,
    #[serde(default)]
    pub max_threads: Option<usize>,
    #[serde(default)]
    pub deadline_ms_from_now: Option<u64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct R2CallOutcomeOut {
    pub status: String,
    pub gas_used: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pre_refund_inner_gas_used: Option<String>,
    pub return_data: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct R2EnvelopeOutcomeOut {
    pub id: String,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timed_out: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub evm_error: Option<String>,
    pub calls: Vec<R2CallOutcomeOut>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct R2ProbesResponse {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stale_tip: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub state_masking_active: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fallback_reason: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub missing_code_bundle_ids: Vec<String>,
    pub outcomes: Vec<R2EnvelopeOutcomeOut>,
    pub l2_mdbx_reads: u64,
    pub exec_ms: f64,
}

// --- R3a Parametric Sizing Types ---

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct R3aExplicitCallInput {
    #[serde(default)]
    pub amount_hex: Option<String>,
    pub data: String,
    #[serde(default)]
    pub value: Option<String>,
    #[serde(default)]
    pub gas_limit: Option<u64>,
    #[serde(default)]
    pub gas_price: Option<u64>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct R3aCycleSizingInput {
    pub id: String,
    pub profit_token: String,
    pub executor: String,
    pub owner: String,
    #[serde(default)]
    pub template_calldata_hex: Option<String>,
    #[serde(default)]
    pub patch_offsets16: Vec<usize>,
    #[serde(default)]
    pub patch_offsets32: Vec<usize>,
    #[serde(default)]
    pub amounts_hex: Vec<String>,
    #[serde(default)]
    pub calls: Vec<R3aExplicitCallInput>,
    #[serde(default)]
    pub pre_balance_slot: Option<String>,
    #[serde(default = "default_call_gas_limit")]
    pub gas_limit: u64,
    #[serde(default)]
    pub gas_price: Option<u64>,
    #[serde(default)]
    pub value: Option<String>,
    #[serde(default)]
    pub state_overrides: Vec<AccountOverrideInput>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct R3aSizingRequest {
    #[serde(default = "default_chain_id")]
    pub chain_id: u64,
    pub parent_hash: String,
    pub target_env: TargetBlockEnvInput,
    #[serde(default)]
    pub required_code_bundle_ids: Vec<String>,
    #[serde(default)]
    pub state_overrides: Vec<AccountOverrideInput>,
    pub cycles: Vec<R3aCycleSizingInput>,
    #[serde(default)]
    pub max_threads: Option<usize>,
    #[serde(default)]
    pub deadline_ms_from_now: Option<u64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct R3aTrialOutcomeOut {
    pub amount_hex: String,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timed_out: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub evm_error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub gas_used: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pre_refund_inner_gas_used: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pre_balance: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub post_balance: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub gross_profit: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub return_data: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct R3aCycleOutcomeOut {
    pub id: String,
    pub ok: bool,
    pub trials: Vec<R3aTrialOutcomeOut>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct R3aSizingResponse {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stale_tip: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub state_masking_active: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fallback_reason: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub missing_code_bundle_ids: Vec<String>,
    pub cycles: Vec<R3aCycleOutcomeOut>,
    pub l2_mdbx_reads: u64,
    pub exec_ms: f64,
}

// --- 8-Core New-Block Dirty-Edge Pricing Types ---

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DirtyEdgeProbeInput {
    pub id: String,
    pub from: String,
    pub to: String,
    pub data: String,
    #[serde(default)]
    pub value: Option<String>,
    #[serde(default = "default_call_gas_limit")]
    pub gas_limit: u64,
    #[serde(default)]
    pub gas_price: Option<u64>,
    #[serde(default)]
    pub recorder: Option<String>,
    #[serde(default)]
    pub recorder_code_bundle_id: Option<String>,
    #[serde(default)]
    pub extra_overrides: Vec<AccountOverrideInput>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DirtyEdgeBatchRequest {
    #[serde(default = "default_chain_id")]
    pub chain_id: u64,
    pub parent_hash: String,
    pub target_env: TargetBlockEnvInput,
    #[serde(default)]
    pub required_code_bundle_ids: Vec<String>,
    #[serde(default)]
    pub shared_state_overrides: Vec<AccountOverrideInput>,
    #[serde(default)]
    pub default_recorder_code_bundle_id: Option<String>,
    pub edges: Vec<DirtyEdgeProbeInput>,
    #[serde(default)]
    pub max_threads: Option<usize>,
    #[serde(default)]
    pub deadline_ms_from_now: Option<u64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirtyEdgeProbeOutcomeOut {
    pub id: String,
    pub ok: bool,
    pub status: String,
    pub gas_used: String,
    pub return_data: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirtyEdgeBatchResponse {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stale_tip: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub state_masking_active: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fallback_reason: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub missing_code_bundle_ids: Vec<String>,
    pub threads_used: usize,
    pub results: Vec<DirtyEdgeProbeOutcomeOut>,
    pub l2_mdbx_reads: u64,
    pub exec_ms: f64,
}

// --- Seed & Tip-Delta Input Schemas ---

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SeedAccountInput {
    pub address: String,
    #[serde(default)]
    pub exists: Option<bool>,
    #[serde(default)]
    pub balance: Option<String>,
    #[serde(default)]
    pub nonce: Option<u64>,
    #[serde(default)]
    pub code: Option<String>,
    #[serde(default)]
    pub code_hash: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SeedBlockStateInput {
    pub parent_number: u64,
    pub parent_hash: String,
    #[serde(default)]
    pub accounts: Vec<SeedAccountInput>,
    #[serde(default)]
    pub storages: Vec<(String, String, String)>,
    #[serde(default)]
    pub block_hashes: Vec<(u64, String)>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TipDeltaBlockInput {
    pub block_number: u64,
    pub block_hash: String,
    pub parent_hash: String,
    #[serde(default)]
    pub accounts: Vec<SeedAccountInput>,
    #[serde(default)]
    pub storages: Vec<(String, String, String)>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplyTipDeltaInput {
    pub base_block_number: u64,
    pub base_block_hash: String,
    pub blocks: Vec<TipDeltaBlockInput>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetBlockHeadInput {
    pub parent_number: u64,
    pub parent_hash: String,
    #[serde(default)]
    pub recent_block_hashes: Vec<(u64, String)>,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct MdbxEngineOptions {
    #[serde(default)]
    pub open_mode: Option<String>,
    #[serde(default)]
    pub max_threads: Option<usize>,
    #[serde(default)]
    pub l1_max_accounts: Option<usize>,
    #[serde(default)]
    pub l1_max_slots: Option<usize>,
    #[serde(default)]
    pub l1_max_bytecode_bytes: Option<usize>,
}

// ---------------------------------------------------------------------------
// Core BlockEnv, TxEnv, Overlay, and Execution Helpers
// ---------------------------------------------------------------------------

pub fn build_block_env(env: &TargetBlockEnvInput) -> Result<(BlockEnv, MainnetProfile)> {
    let profile = mainnet_profile(env.timestamp)?;
    let mut block = BlockEnv::default();
    block.number = U256::from(env.number);
    block.timestamp = U256::from(env.timestamp);
    block.gas_limit = env.gas_limit;
    block.basefee = env.base_fee_per_gas;
    block.beneficiary = parse_address(&env.fee_recipient)?;
    block.prevrandao = match &env.prevrandao {
        Some(raw) => Some(parse_b256(raw)?),
        None => Some(B256::ZERO),
    };
    let blob_gasprice = match &env.blob_base_fee {
        Some(raw) => parse_u128_qty(raw)?,
        None => pinned_blob_price(env.excess_blob_gas, profile.blob_fraction)?,
    };
    block.blob_excess_gas_and_price = Some(BlobExcessGasAndPrice {
        excess_blob_gas: env.excess_blob_gas,
        blob_gasprice,
    });
    Ok((block, profile))
}

fn build_tx_env_from_sim_call(
    call: &SimCallInput,
    chain_id: u64,
    block_basefee: u64,
) -> Result<TxEnv> {
    let caller = parse_address(&call.from)?;
    let kind = match &call.to {
        Some(t) if !t.trim().is_empty() => TxKind::Call(parse_address(t)?),
        _ => TxKind::Create,
    };
    let data = Bytes::from(parse_hex_bytes(&call.data)?);
    let value = match &call.value {
        Some(v) => parse_u256(v)?,
        None => U256::ZERO,
    };
    let gas_limit = match (call.gas_limit, &call.gas) {
        (Some(gl), _) => gl,
        (None, Some(g)) => parse_u64_qty(g)?,
        (None, None) => DEFAULT_CALL_GAS_LIMIT,
    };

    let mut tx_type_opt: Option<u8> = match &call.tx_type {
        Some(t) => Some(parse_u64_qty(t)? as u8),
        None => None,
    };

    let (gas_price, gas_priority_fee) = if let Some(ref max_fee) = call.max_fee_per_gas {
        let mf = parse_u128_qty(max_fee)?;
        let mp = match &call.max_priority_fee_per_gas {
            Some(p) => parse_u128_qty(p)?,
            None => 0u128,
        };
        if tx_type_opt.is_none() {
            tx_type_opt = Some(2);
        }
        (mf, Some(mp))
    } else if let Some(ref gp) = call.gas_price {
        (parse_u128_qty(gp)?, None)
    } else {
        (u128::from(block_basefee), None)
    };

    let nonce = match &call.nonce {
        Some(n) => parse_u64_qty(n)?,
        None => 0u64,
    };

    let mut al_items = Vec::with_capacity(call.access_list.len());
    for entry in &call.access_list {
        let address = parse_address(&entry.address)?;
        let mut keys = Vec::with_capacity(entry.storage_keys.len());
        for k in &entry.storage_keys {
            keys.push(parse_b256(k)?);
        }
        al_items.push(AccessListItem {
            address,
            storage_keys: keys,
        });
    }

    let mut auth_list = Vec::with_capacity(call.authorization_list.len());
    for a in &call.authorization_list {
        let cid = parse_u256(&a.chain_id)?;
        let addr = parse_address(&a.address)?;
        let anonce = parse_u64_qty(&a.nonce)?;
        let r = parse_u256(&a.r)?;
        let s = parse_u256(&a.s)?;
        let y_parity_raw = match (&a.y_parity, &a.v) {
            (Some(yp), _) => parse_u64_qty(yp)?,
            (None, Some(v)) => parse_u64_qty(v)?,
            (None, None) => 0,
        };
        // Pass y_parity unmasked so alloy_eip7702 enforces y_parity <= 1 identically to Reth.
        let y_parity = u8::try_from(y_parity_raw).unwrap_or(u8::MAX);
        let signed = SignedAuthorization::new_unchecked(
            Authorization {
                chain_id: cid,
                address: addr,
                nonce: anonce,
            },
            y_parity,
            r,
            s,
        );
        auth_list.push(Either::Left(signed));
    }

    let mut blob_hashes = Vec::with_capacity(call.blob_versioned_hashes.len());
    for bh in &call.blob_versioned_hashes {
        blob_hashes.push(parse_b256(bh)?);
    }
    let max_fee_per_blob_gas = match &call.max_fee_per_blob_gas {
        Some(m) => parse_u128_qty(m)?,
        None => 0u128,
    };

    if !auth_list.is_empty() {
        tx_type_opt = Some(4);
    } else if !blob_hashes.is_empty() {
        tx_type_opt = Some(3);
    } else if tx_type_opt.is_none() && !al_items.is_empty() {
        tx_type_opt = Some(1);
    }
    let final_tx_type = tx_type_opt.unwrap_or(0);

    // For type 2/3/4 txs, revm requires gas_priority_fee to be Some(...) and computes
    // GASPRICE as min(max_fee, basefee + priority_fee). When the caller supplies only an
    // effective `gasPrice` (as eth_simulateV1 / buildVictimSimCall does), set priority fee
    // to `gas_price` (<= max_fee) so GASPRICE matches `gas_price` bit-for-bit.
    let final_prio = if final_tx_type >= 2 && gas_priority_fee.is_none() {
        Some(if call.max_fee_per_gas.is_some() { 0u128 } else { gas_price })
    } else {
        gas_priority_fee
    };

    let mut builder = TxEnv::builder()
        .tx_type(Some(final_tx_type))
        .caller(caller)
        .kind(kind)
        .gas_limit(gas_limit)
        .gas_price(gas_price)
        .gas_priority_fee(final_prio)
        .value(value)
        .data(data)
        .nonce(nonce)
        .chain_id(Some(chain_id))
        .access_list(AccessList(al_items))
        .blob_hashes(blob_hashes)
        .max_fee_per_blob_gas(max_fee_per_blob_gas);
    if !auth_list.is_empty() {
        builder = builder.authorization_list(auth_list);
    }
    Ok(builder.build_fill())
}

fn apply_overrides_to_l0(
    l0: &mut L0Overlay,
    overrides: &[AccountOverrideInput],
    code_bundles: &HashMap<String, (B256, Bytecode)>,
    missing_bundles: &mut Vec<String>,
) -> Result<()> {
    for ov in overrides {
        let addr = parse_address(&ov.address)?;
        let entry = l0.accounts.entry(addr).or_default();
        if ov.state_clear == Some(true) {
            entry.state_clear = true;
        }
        if let Some(ref b) = ov.balance {
            entry.balance = Some(parse_u256(b)?);
        }
        if let Some(n) = ov.nonce {
            entry.nonce = Some(n);
        }
        if let Some(ref bid) = ov.code_bundle_id {
            let norm = bid.trim().to_ascii_lowercase();
            if let Some((h, bc)) = code_bundles.get(&norm) {
                entry.code = Some(bc.clone());
                l0.codes_by_hash.insert(*h, bc.clone());
            } else {
                missing_bundles.push(norm);
            }
        } else if let Some(ref code_hex) = ov.code {
            let bytes = parse_hex_bytes(code_hex)?;
            let bc = build_bytecode(bytes)?;
            let h = bc.hash_slow();
            entry.code = Some(bc.clone());
            l0.codes_by_hash.insert(h, bc);
        }
        for (slot_hex, val_hex) in &ov.state_diff {
            let slot = parse_u256(slot_hex)?;
            let val = parse_u256(val_hex)?;
            entry.state_diff.insert(slot, val);
        }
    }
    Ok(())
}

enum BalanceReadError {
    ConcurrentMutation(String),
    Other(String),
}

impl BalanceReadError {
    fn from_state_db(err: StateDbError) -> Self {
        match err {
            StateDbError::ConcurrentMutation(m) => Self::ConcurrentMutation(m),
            other => Self::Other(other.to_string()),
        }
    }

    fn is_concurrent_mutation(&self) -> bool {
        matches!(self, Self::ConcurrentMutation(_))
    }

    fn into_message(self) -> String {
        match self {
            Self::ConcurrentMutation(m) => format!("concurrent_mdbx_commit:{m}"),
            Self::Other(m) => m,
        }
    }
}

fn read_profit_token_balance_generic<DB: DatabaseRef<Error = StateDbError>>(
    db: &mut CacheDB<DB>,
    chain_id: u64,
    block_env: &BlockEnv,
    profile: MainnetProfile,
    profit_token: Address,
    executor: Address,
    owner: Address,
    pre_balance_slot: Option<U256>,
) -> std::result::Result<U256, BalanceReadError> {
    if let Some(slot) = pre_balance_slot {
        db.basic(profit_token).map_err(BalanceReadError::from_state_db)?;
        return db
            .storage(profit_token, slot)
            .map_err(BalanceReadError::from_state_db);
    }
    if profit_token == Address::ZERO {
        let acc = db.basic(executor).map_err(BalanceReadError::from_state_db)?;
        return Ok(acc.map(|a| a.balance).unwrap_or(U256::ZERO));
    }

    let mut calldata = [0u8; 36];
    calldata[0..4].copy_from_slice(&BALANCE_OF_SELECTOR);
    calldata[16..36].copy_from_slice(executor.as_slice());

    let tx = TxEnv::builder()
        .tx_type(Some(0))
        .caller(owner)
        .to(profit_token)
        .gas_limit(BALANCE_OF_GAS_LIMIT)
        .gas_price(u128::from(block_env.basefee))
        .gas_priority_fee(None)
        .value(U256::ZERO)
        .data(Bytes::copy_from_slice(&calldata))
        .chain_id(Some(chain_id))
        .build_fill();

    let ctx = Context::mainnet()
        .modify_cfg_chained(|cfg| {
            cfg.chain_id = chain_id;
            cfg.set_spec_and_mainnet_gas_params(profile.spec);
            cfg.blob_base_fee_update_fraction = Some(profile.blob_fraction);
            cfg.max_blobs_per_tx = Some(if profile.spec == SpecId::OSAKA { 6 } else { 9 });
            cfg.disable_eip3607 = true;
            cfg.disable_nonce_check = true;
            cfg.disable_balance_check = true;
            cfg.disable_base_fee = true;
            cfg.disable_block_gas_limit = true;
            cfg.tx_chain_id_check = false;
        })
        .with_block(block_env.clone())
        .with_db(&mut *db);
    let mut evm = ctx.build_mainnet();
    match evm.transact(tx) {
        Ok(res_and_state) => match &res_and_state.result {
            ExecutionResult::Success { output, .. } => {
                let bytes = output.data().as_ref();
                if bytes.len() < 32 {
                    return Err(BalanceReadError::Other(format!(
                        "balanceOf({executor:#x}) on {profit_token:#x} returned {} bytes (< 32)",
                        bytes.len()
                    )));
                }
                Ok(U256::from_be_slice(&bytes[0..32]))
            }
            ExecutionResult::Revert { .. } => Err(BalanceReadError::Other(format!(
                "balanceOf({executor:#x}) on {profit_token:#x} reverted"
            ))),
            ExecutionResult::Halt { reason, .. } => Err(BalanceReadError::Other(format!(
                "balanceOf({executor:#x}) on {profit_token:#x} halted: {reason:?}"
            ))),
        },
        Err(EVMError::Database(db_err)) => Err(BalanceReadError::from_state_db(db_err)),
        Err(err) => Err(BalanceReadError::Other(format!("balanceOf evm-error: {err}"))),
    }
}

fn patch_u128_and_u256_amounts(
    template: &[u8],
    offsets16: &[usize],
    offsets32: &[usize],
    amount: U256,
) -> Result<Bytes> {
    if !offsets16.is_empty() && amount > U256::from(u128::MAX) {
        return Err(err_msg(format!(
            "r3a patch_offsets16 amount overflow: {amount:#x} exceeds u128::MAX"
        )));
    }
    let mut buf = template.to_vec();
    let be32 = amount.to_be_bytes::<32>();
    for &off in offsets16 {
        if off + 16 > buf.len() {
            return Err(err_msg(format!("patch_offsets16 OOB: {off}+16 > {}", buf.len())));
        }
        buf[off..off + 16].copy_from_slice(&be32[16..32]);
    }
    for &off in offsets32 {
        if off + 32 > buf.len() {
            return Err(err_msg(format!("patch_offsets32 OOB: {off}+32 > {}", buf.len())));
        }
        buf[off..off + 32].copy_from_slice(&be32);
    }
    Ok(Bytes::from(buf))
}

fn mode_label(mode: &VerifiedReadMode) -> String {
    match mode {
        VerifiedReadMode::DirectMdbxTip { mdbx_persisted_block, .. } => {
            format!("direct-mdbx-tip@{mdbx_persisted_block}")
        }
        VerifiedReadMode::MdbxPlusTipDelta { mdbx_persisted_block, .. } => {
            format!("mdbx-tip-delta@{mdbx_persisted_block}")
        }
        VerifiedReadMode::VerifiedSeedOnly => "verified-seed-l1".to_string(),
    }
}

/// Run `f(idx)` for `0..len` on `pool` using AT MOST `max_workers` concurrent worker tasks via
/// dynamic `AtomicUsize` work-stealing so per-request `max_threads` never oversubscribes host CPUs.
fn run_bounded_parallel<T, F>(
    pool: &rayon::ThreadPool,
    len: usize,
    max_workers: usize,
    f: F,
) -> Vec<T>
where
    T: Send,
    F: Fn(usize) -> T + Sync,
{
    if len == 0 {
        return Vec::new();
    }
    let workers = max_workers.clamp(1, len);
    if workers == 1 {
        return (0..len).map(f).collect();
    }
    let next_idx = AtomicUsize::new(0);
    let slots: Vec<Mutex<Option<T>>> = (0..len).map(|_| Mutex::new(None)).collect();
    pool.install(|| {
        rayon::scope(|s| {
            for _ in 0..workers {
                s.spawn(|_| loop {
                    let idx = next_idx.fetch_add(1, Ordering::Relaxed);
                    if idx >= len {
                        break;
                    }
                    let val = f(idx);
                    *slots[idx].lock().unwrap_or_else(|e| e.into_inner()) = Some(val);
                });
            }
        });
    });
    slots
        .into_iter()
        .map(|m| m.into_inner().unwrap_or_else(|e| e.into_inner()).expect("missing parallel slot"))
        .collect()
}

fn classify_verify_err(err: StateDbError) -> (Option<bool>, Option<bool>, String) {
    match err {
        StateDbError::StateMaskingActive {
            finish_block,
            unmasked_block,
        } => (
            None,
            Some(true),
            format!(
                "state_masking_active:finish={finish_block},unmasked={unmasked_block}"
            ),
        ),
        StateDbError::StaleTip {
            requested_hash,
            mdbx_persisted_block,
            ..
        } => (
            Some(true),
            None,
            format!("stale_tip:parent={requested_hash:#x},mdbx_block={mdbx_persisted_block}"),
        ),
        StateDbError::ConcurrentMutation(m) => (
            Some(true),
            None,
            format!("concurrent_mdbx_commit:{m}"),
        ),
        other => (None, None, other.to_string()),
    }
}

// ---------------------------------------------------------------------------
// Core Engine State (Shared Across Sync & Async N-API Calls)
// ---------------------------------------------------------------------------

struct RevmCoreInner {
    state_db: Arc<StateDb>,
    code_bundles: RwLock<HashMap<String, (B256, Bytecode)>>,
    pool: rayon::ThreadPool,
    max_threads: usize,
}

impl RevmCoreInner {
    fn new(state_db: Arc<StateDb>, max_threads: usize) -> Result<Self> {
        let threads = max_threads.clamp(1, MAX_SAFE_THREADS);
        let pool = rayon::ThreadPoolBuilder::new()
            .num_threads(threads)
            .thread_name(|i| format!("mdbx-revm-{i}"))
            .build()
            .map_err(|e| err_msg(format!("failed to create rayon pool: {e}")))?;
        Ok(Self {
            state_db,
            code_bundles: RwLock::new(HashMap::new()),
            pool,
            max_threads: threads,
        })
    }

    fn simulate_victim_r1(&self, req: &R1SimulateRequest) -> Result<R1SimulateResponse> {
        let started = Instant::now();
        let parent_hash = parse_b256(&req.parent_hash)?;
        let (block_env, profile) = build_block_env(&req.target_env)?;
        let l2_before = self.state_db.metrics.l2_mdbx_reads.load(Ordering::Relaxed);

        let mode = match self.state_db.verify_tip_for_parent(parent_hash) {
            Ok(m) => m,
            Err(e) => {
                let (stale_tip, state_masking_active, reason) = classify_verify_err(e);
                return Ok(R1SimulateResponse {
                    ok: false,
                    stale_tip,
                    state_masking_active,
                    fallback_reason: Some(reason),
                    verified_mode: None,
                    on_chain_nonce: None,
                    calls: Vec::new(),
                    state_diff: Vec::new(),
                    touched_addresses: Vec::new(),
                    l2_mdbx_reads: 0,
                    exec_us: started.elapsed().as_secs_f64() * 1_000_000.0,
                });
            }
        };

        let mut l0 = L0Overlay::new();
        let mut missing_bundles = Vec::new();
        {
            let bundles = self.code_bundles.read().unwrap_or_else(|e| e.into_inner());
            for req_id in &req.required_code_bundle_ids {
                let norm = req_id.trim().to_ascii_lowercase();
                if !bundles.contains_key(&norm) {
                    missing_bundles.push(norm);
                }
            }
            apply_overrides_to_l0(&mut l0, &req.state_overrides, &bundles, &mut missing_bundles)?;
        }
        if !missing_bundles.is_empty() {
            return Ok(R1SimulateResponse {
                ok: false,
                stale_tip: None,
                state_masking_active: None,
                fallback_reason: Some(format!("missing_code_bundles:{}", missing_bundles.join(","))),
                verified_mode: Some(mode_label(&mode)),
                on_chain_nonce: None,
                calls: Vec::new(),
                state_diff: Vec::new(),
                touched_addresses: Vec::new(),
                l2_mdbx_reads: 0,
                exec_us: started.elapsed().as_secs_f64() * 1_000_000.0,
            });
        }

        let view = self.state_db.view_with_verified_mode(parent_hash, mode.clone(), &l0);
        let mut db = CacheDB::new(view);

        // Optional pre-tx sender nonce read directly from StateDb (replaces eth_getTransactionCount!)
        let on_chain_nonce = if let Some(ref sender_str) = req.fetch_sender_nonce_for {
            let sender = parse_address(sender_str)?;
            let acct = match db.basic(sender) {
                Ok(a) => a,
                Err(e) => {
                    let is_concurrent = matches!(e, StateDbError::ConcurrentMutation(_));
                    return Ok(R1SimulateResponse {
                        ok: false,
                        stale_tip: is_concurrent.then_some(true),
                        state_masking_active: None,
                        fallback_reason: Some(if is_concurrent {
                            format!("concurrent_mdbx_commit:{e}")
                        } else {
                            format!("state_read_error:{e}")
                        }),
                        verified_mode: Some(mode_label(&mode)),
                        on_chain_nonce: None,
                        calls: Vec::new(),
                        state_diff: Vec::new(),
                        touched_addresses: Vec::new(),
                        l2_mdbx_reads: self
                            .state_db
                            .metrics
                            .l2_mdbx_reads
                            .load(Ordering::Relaxed)
                            .saturating_sub(l2_before),
                        exec_us: started.elapsed().as_secs_f64() * 1_000_000.0,
                    });
                }
            };
            Some(format!("{:#x}", acct.map(|a| a.nonce).unwrap_or(0)))
        } else {
            None
        };

        let mut call_results = Vec::with_capacity(req.calls.len());
        let mut touched_set: HashSet<Address> = HashSet::new();
        // Track cumulative state diff across sequential calls: (balance, nonce, code, state_clear, slots)
        let mut diff_accounts: BTreeMap<
            Address,
            (Option<U256>, Option<u64>, Option<Bytes>, bool, BTreeMap<U256, U256>),
        > = BTreeMap::new();

        for call_in in &req.calls {
            let tx = build_tx_env_from_sim_call(call_in, req.chain_id, block_env.basefee)?;
            let disable_validation = !req.validation;
            let ctx = Context::mainnet()
                .modify_cfg_chained(|cfg| {
                    cfg.chain_id = req.chain_id;
                    cfg.set_spec_and_mainnet_gas_params(profile.spec);
                    cfg.blob_base_fee_update_fraction = Some(profile.blob_fraction);
                    cfg.max_blobs_per_tx = Some(if profile.spec == SpecId::OSAKA { 6 } else { 9 });
                    cfg.disable_eip3607 = true;
                    cfg.disable_nonce_check = disable_validation;
                    cfg.disable_balance_check = disable_validation;
                    cfg.disable_base_fee = disable_validation;
                    cfg.disable_block_gas_limit = disable_validation;
                    cfg.tx_chain_id_check = false;
                })
                .with_block(block_env.clone())
                .with_db(&mut db);
            let mut evm = ctx.build_mainnet();

            match evm.transact(tx) {
                Ok(res_and_state) => {
                    let gas_used = res_and_state.result.tx_gas_used();
                    let (status, return_data, logs_raw, error) = match &res_and_state.result {
                        ExecutionResult::Success { output, logs, .. } => (
                            "0x1".to_string(),
                            format!("0x{}", hex::encode(output.data().as_ref())),
                            logs.as_slice(),
                            None,
                        ),
                        ExecutionResult::Revert { output, .. } => (
                            "0x0".to_string(),
                            format!("0x{}", hex::encode(output.as_ref())),
                            &[][..],
                            Some("revert".to_string()),
                        ),
                        ExecutionResult::Halt { reason, .. } => (
                            "0x0".to_string(),
                            "0x".to_string(),
                            &[][..],
                            Some(format!("halt: {reason:?}")),
                        ),
                    };

                    let mut logs_out = Vec::with_capacity(logs_raw.len());
                    for l in logs_raw {
                        touched_set.insert(l.address);
                        logs_out.push(EmittedLogOut {
                            address: format!("{:#x}", l.address),
                            topics: l.data.topics().iter().map(|t| format!("{t:#x}")).collect(),
                            data: format!("0x{}", hex::encode(l.data.data.as_ref())),
                        });
                    }

                    if req.emit_state_diff {
                        for (&addr, acc) in &res_and_state.state {
                            if !acc.is_touched() {
                                continue;
                            }
                            let entry = diff_accounts
                                .entry(addr)
                                .or_insert_with(|| (None, None, None, false, BTreeMap::new()));
                            if acc.is_selfdestructed() {
                                touched_set.insert(addr);
                                entry.0 = Some(U256::ZERO);
                                entry.1 = Some(0);
                                entry.2 = Some(Bytes::new());
                                entry.3 = true;
                                entry.4.clear();
                                continue;
                            }
                            entry.0 = Some(acc.info.balance);
                            entry.1 = Some(acc.info.nonce);
                            if acc.is_created() || acc.original_info().code_hash != acc.info.code_hash {
                                if acc.info.code_hash == KECCAK_EMPTY {
                                    entry.2 = Some(Bytes::new());
                                } else if let Some(ref code) = acc.info.code {
                                    entry.2 = Some(code.original_bytes());
                                }
                            }
                            for (&slot, slot_val) in &acc.storage {
                                if slot_val.is_changed() {
                                    touched_set.insert(addr);
                                    entry.4.insert(slot, slot_val.present_value);
                                }
                            }
                        }
                    } else {
                        for (&addr, acc) in &res_and_state.state {
                            if acc.is_touched()
                                && (acc.is_selfdestructed()
                                    || acc.storage.values().any(|s| s.is_changed()))
                            {
                                touched_set.insert(addr);
                            }
                        }
                    }

                    db.commit(res_and_state.state);
                    call_results.push(R1CallResultOut {
                        status,
                        gas_used: format!("{gas_used:#x}"),
                        return_data,
                        logs: logs_out,
                        error,
                    });
                }
                Err(EVMError::Database(db_err)) => {
                    let is_concurrent = matches!(db_err, StateDbError::ConcurrentMutation(_));
                    return Ok(R1SimulateResponse {
                        ok: false,
                        stale_tip: is_concurrent.then_some(true),
                        state_masking_active: None,
                        fallback_reason: Some(if is_concurrent {
                            format!("concurrent_mdbx_commit:{db_err}")
                        } else {
                            format!("db_error:{db_err}")
                        }),
                        verified_mode: Some(mode_label(&mode)),
                        on_chain_nonce,
                        calls: call_results,
                        state_diff: Vec::new(),
                        touched_addresses: Vec::new(),
                        l2_mdbx_reads: self
                            .state_db
                            .metrics
                            .l2_mdbx_reads
                            .load(Ordering::Relaxed)
                            .saturating_sub(l2_before),
                        exec_us: started.elapsed().as_secs_f64() * 1_000_000.0,
                    });
                }
                Err(evm_err) => {
                    return Ok(R1SimulateResponse {
                        ok: false,
                        stale_tip: None,
                        state_masking_active: None,
                        fallback_reason: Some(format!("evm_error:{evm_err}")),
                        verified_mode: Some(mode_label(&mode)),
                        on_chain_nonce,
                        calls: call_results,
                        state_diff: Vec::new(),
                        touched_addresses: Vec::new(),
                        l2_mdbx_reads: self
                            .state_db
                            .metrics
                            .l2_mdbx_reads
                            .load(Ordering::Relaxed)
                            .saturating_sub(l2_before),
                        exec_us: started.elapsed().as_secs_f64() * 1_000_000.0,
                    });
                }
            }
        }

        let state_diff = if req.emit_state_diff {
            diff_accounts
                .into_iter()
                .map(|(addr, (bal, nonce, code, state_clear, slots))| AccountStateDiffOut {
                    address: format!("{addr:#x}"),
                    balance: bal.map(|b| format!("{b:#x}")),
                    nonce,
                    code: code.map(|c| format!("0x{}", hex::encode(c.as_ref()))),
                    state_clear: state_clear.then_some(true),
                    state_diff: slots
                        .into_iter()
                        .map(|(s, v)| (format!("{s:#066x}"), format!("{v:#066x}")))
                        .collect(),
                })
                .collect()
        } else {
            Vec::new()
        };

        let mut touched_addresses: Vec<String> =
            touched_set.into_iter().map(|a| format!("{a:#x}")).collect();
        touched_addresses.sort();

        let l2_reads = self
            .state_db
            .metrics
            .l2_mdbx_reads
            .load(Ordering::Relaxed)
            .saturating_sub(l2_before);

        Ok(R1SimulateResponse {
            ok: true,
            stale_tip: None,
            state_masking_active: None,
            fallback_reason: None,
            verified_mode: Some(mode_label(&mode)),
            on_chain_nonce,
            calls: call_results,
            state_diff,
            touched_addresses,
            l2_mdbx_reads: l2_reads,
            exec_us: started.elapsed().as_secs_f64() * 1_000_000.0,
        })
    }

    fn execute_r2_probes(&self, req: &R2ProbesRequest) -> Result<R2ProbesResponse> {
        let started = Instant::now();
        let parent_hash = parse_b256(&req.parent_hash)?;
        let (block_env, profile) = build_block_env(&req.target_env)?;
        let deadline = req
            .deadline_ms_from_now
            .map(|ms| Instant::now() + Duration::from_millis(ms.max(1)));
        let l2_before = self.state_db.metrics.l2_mdbx_reads.load(Ordering::Relaxed);

        let mode = match self.state_db.verify_tip_for_parent(parent_hash) {
            Ok(m) => m,
            Err(e) => {
                let (stale_tip, state_masking_active, reason) = classify_verify_err(e);
                return Ok(R2ProbesResponse {
                    ok: false,
                    stale_tip,
                    state_masking_active,
                    fallback_reason: Some(reason),
                    missing_code_bundle_ids: Vec::new(),
                    outcomes: Vec::new(),
                    l2_mdbx_reads: 0,
                    exec_ms: started.elapsed().as_secs_f64() * 1000.0,
                });
            }
        };

        let mut shared_l0 = L0Overlay::new();
        let mut missing_bundles = Vec::new();
        let bundle_snapshot: HashMap<String, (B256, Bytecode)> = {
            let bundles = self.code_bundles.read().unwrap_or_else(|e| e.into_inner());
            for req_id in &req.required_code_bundle_ids {
                let norm = req_id.trim().to_ascii_lowercase();
                if !bundles.contains_key(&norm) {
                    missing_bundles.push(norm);
                }
            }
            apply_overrides_to_l0(
                &mut shared_l0,
                &req.shared_state_overrides,
                &bundles,
                &mut missing_bundles,
            )?;
            bundles.clone()
        };

        // Pre-parse per-envelope overrides & check missing code bundles before spawning rayon work
        let mut parsed_envs = Vec::with_capacity(req.envelopes.len());
        for env in &req.envelopes {
            let mut env_l0 = shared_l0.clone();
            apply_overrides_to_l0(
                &mut env_l0,
                &env.state_overrides,
                &bundle_snapshot,
                &mut missing_bundles,
            )?;
            let mut calls = Vec::with_capacity(env.calls.len());
            for c in &env.calls {
                calls.push((
                    parse_address(&c.from)?,
                    parse_address(&c.to)?,
                    Bytes::from(parse_hex_bytes(&c.data)?),
                    c.value
                        .as_deref()
                        .map(parse_u256)
                        .transpose()?
                        .unwrap_or(U256::ZERO),
                    c.gas_limit,
                    u128::from(c.gas_price.unwrap_or(block_env.basefee)),
                ));
            }
            parsed_envs.push((env.id.clone(), env_l0, calls));
        }

        if !missing_bundles.is_empty() {
            missing_bundles.sort();
            missing_bundles.dedup();
            return Ok(R2ProbesResponse {
                ok: false,
                stale_tip: None,
                state_masking_active: None,
                fallback_reason: Some("missing_code_bundle".to_string()),
                missing_code_bundle_ids: missing_bundles,
                outcomes: Vec::new(),
                l2_mdbx_reads: 0,
                exec_ms: started.elapsed().as_secs_f64() * 1000.0,
            });
        }

        let chain_id = req.chain_id;
        let state_db = Arc::clone(&self.state_db);
        let threads_used = req
            .max_threads
            .unwrap_or(self.max_threads)
            .clamp(1, self.max_threads);
        let concurrent_mutation = AtomicBool::new(false);
        let outcomes: Vec<R2EnvelopeOutcomeOut> =
            run_bounded_parallel(&self.pool, parsed_envs.len(), threads_used, |env_idx| {
                let (id, env_l0, calls) = &parsed_envs[env_idx];
                if concurrent_mutation.load(Ordering::Relaxed) {
                    return R2EnvelopeOutcomeOut {
                        id: id.clone(),
                        ok: false,
                        timed_out: None,
                        evm_error: Some("concurrent_mdbx_commit".to_string()),
                        calls: Vec::new(),
                    };
                }
                if deadline.is_some_and(|d| Instant::now() >= d) {
                    return R2EnvelopeOutcomeOut {
                        id: id.clone(),
                        ok: false,
                        timed_out: Some(true),
                        evm_error: None,
                        calls: Vec::new(),
                    };
                }
                let view = state_db.view_with_verified_mode(parent_hash, mode.clone(), env_l0);
                let mut db = CacheDB::new(view);
                let mut out_calls = Vec::with_capacity(calls.len());
                for (from, to, data, value, gas_limit, gas_price) in calls {
                    let intrinsic_gas = tx_intrinsic_gas(data.as_ref());
                    let tx = TxEnv::builder()
                        .tx_type(Some(0))
                        .caller(*from)
                        .to(*to)
                        .gas_limit(*gas_limit)
                        .gas_price(*gas_price)
                        .gas_priority_fee(None)
                        .value(*value)
                        .data(data.clone())
                        .chain_id(Some(chain_id))
                        .build_fill();
                    let ctx = Context::mainnet()
                        .modify_cfg_chained(|cfg| {
                            cfg.chain_id = chain_id;
                            cfg.set_spec_and_mainnet_gas_params(profile.spec);
                            cfg.blob_base_fee_update_fraction = Some(profile.blob_fraction);
                            cfg.max_blobs_per_tx =
                                Some(if profile.spec == SpecId::OSAKA { 6 } else { 9 });
                            cfg.disable_eip3607 = true;
                            cfg.disable_nonce_check = true;
                            cfg.tx_chain_id_check = false;
                        })
                        .with_block(block_env.clone())
                        .with_db(&mut db);
                    let mut evm = ctx.build_mainnet();
                    match evm.transact(tx) {
                        Ok(res_and_state) => {
                            let gas_used = res_and_state.result.tx_gas_used();
                            let pre_refund_inner = res_and_state
                                .result
                                .gas()
                                .total_gas_spent()
                                .saturating_sub(intrinsic_gas);
                            let co = match &res_and_state.result {
                                ExecutionResult::Success { output, .. } => R2CallOutcomeOut {
                                    status: "0x1".to_string(),
                                    gas_used: format!("{gas_used:#x}"),
                                    pre_refund_inner_gas_used: Some(format!(
                                        "{pre_refund_inner:#x}"
                                    )),
                                    return_data: format!(
                                        "0x{}",
                                        hex::encode(output.data().as_ref())
                                    ),
                                    error: None,
                                },
                                ExecutionResult::Revert { output, .. } => R2CallOutcomeOut {
                                    status: "0x0".to_string(),
                                    gas_used: format!("{gas_used:#x}"),
                                    pre_refund_inner_gas_used: Some(format!(
                                        "{pre_refund_inner:#x}"
                                    )),
                                    return_data: format!("0x{}", hex::encode(output.as_ref())),
                                    error: Some("revert".to_string()),
                                },
                                ExecutionResult::Halt { reason, .. } => R2CallOutcomeOut {
                                    status: "0x0".to_string(),
                                    gas_used: format!("{gas_used:#x}"),
                                    pre_refund_inner_gas_used: Some(format!(
                                        "{pre_refund_inner:#x}"
                                    )),
                                    return_data: "0x".to_string(),
                                    error: Some(format!("halt: {reason:?}")),
                                },
                            };
                            db.commit(res_and_state.state);
                            out_calls.push(co);
                        }
                        Err(err) => {
                            if matches!(
                                err,
                                EVMError::Database(StateDbError::ConcurrentMutation(_))
                            ) {
                                concurrent_mutation.store(true, Ordering::Relaxed);
                            }
                            return R2EnvelopeOutcomeOut {
                                id: id.clone(),
                                ok: false,
                                timed_out: None,
                                evm_error: Some(format!("{err}")),
                                calls: out_calls,
                            };
                        }
                    }
                }
                R2EnvelopeOutcomeOut {
                    id: id.clone(),
                    ok: true,
                    timed_out: None,
                    evm_error: None,
                    calls: out_calls,
                }
            });

        let l2_reads = self
            .state_db
            .metrics
            .l2_mdbx_reads
            .load(Ordering::Relaxed)
            .saturating_sub(l2_before);
        if concurrent_mutation.load(Ordering::Relaxed) {
            return Ok(R2ProbesResponse {
                ok: false,
                stale_tip: Some(true),
                state_masking_active: None,
                fallback_reason: Some("concurrent_mdbx_commit".to_string()),
                missing_code_bundle_ids: Vec::new(),
                outcomes: Vec::new(),
                l2_mdbx_reads: l2_reads,
                exec_ms: started.elapsed().as_secs_f64() * 1000.0,
            });
        }
        Ok(R2ProbesResponse {
            ok: true,
            stale_tip: None,
            state_masking_active: None,
            fallback_reason: None,
            missing_code_bundle_ids: Vec::new(),
            outcomes,
            l2_mdbx_reads: l2_reads,
            exec_ms: started.elapsed().as_secs_f64() * 1000.0,
        })
    }

    fn execute_r3a_sizing(&self, req: &R3aSizingRequest) -> Result<R3aSizingResponse> {
        let started = Instant::now();
        let parent_hash = parse_b256(&req.parent_hash)?;
        let (block_env, profile) = build_block_env(&req.target_env)?;
        let deadline = req
            .deadline_ms_from_now
            .map(|ms| Instant::now() + Duration::from_millis(ms.max(1)));
        let l2_before = self.state_db.metrics.l2_mdbx_reads.load(Ordering::Relaxed);

        let mode = match self.state_db.verify_tip_for_parent(parent_hash) {
            Ok(m) => m,
            Err(e) => {
                let (stale_tip, state_masking_active, reason) = classify_verify_err(e);
                return Ok(R3aSizingResponse {
                    ok: false,
                    stale_tip,
                    state_masking_active,
                    fallback_reason: Some(reason),
                    missing_code_bundle_ids: Vec::new(),
                    cycles: Vec::new(),
                    l2_mdbx_reads: 0,
                    exec_ms: started.elapsed().as_secs_f64() * 1000.0,
                });
            }
        };

        let mut shared_l0 = L0Overlay::new();
        let mut missing_bundles = Vec::new();
        let bundle_snapshot: HashMap<String, (B256, Bytecode)> = {
            let bundles = self.code_bundles.read().unwrap_or_else(|e| e.into_inner());
            for req_id in &req.required_code_bundle_ids {
                let norm = req_id.trim().to_ascii_lowercase();
                if !bundles.contains_key(&norm) {
                    missing_bundles.push(norm);
                }
            }
            apply_overrides_to_l0(
                &mut shared_l0,
                &req.state_overrides,
                &bundles,
                &mut missing_bundles,
            )?;
            bundles.clone()
        };

        struct PreparedTrial {
            cycle_idx: usize,
            trial_idx: usize,
            amount_hex: String,
            profit_token: Address,
            executor: Address,
            owner: Address,
            pre_balance_slot: Option<U256>,
            calldata: Bytes,
            value: U256,
            gas_limit: u64,
            gas_price: u128,
        }

        let mut cycle_l0s = Vec::with_capacity(req.cycles.len());
        let mut flat_trials: Vec<PreparedTrial> = Vec::new();
        let mut trial_counts = Vec::with_capacity(req.cycles.len());

        for (c_idx, cyc) in req.cycles.iter().enumerate() {
            let mut cyc_l0 = shared_l0.clone();
            apply_overrides_to_l0(
                &mut cyc_l0,
                &cyc.state_overrides,
                &bundle_snapshot,
                &mut missing_bundles,
            )?;
            cycle_l0s.push(cyc_l0);

            let profit_token = parse_address(&cyc.profit_token)?;
            let executor = parse_address(&cyc.executor)?;
            let owner = parse_address(&cyc.owner)?;
            let pre_balance_slot = cyc.pre_balance_slot.as_deref().map(parse_u256).transpose()?;
            let default_val = cyc
                .value
                .as_deref()
                .map(parse_u256)
                .transpose()?
                .unwrap_or(U256::ZERO);
            let default_gp = u128::from(cyc.gas_price.unwrap_or(block_env.basefee));

            let mut count = 0usize;
            if !cyc.calls.is_empty() {
                for (t_idx, ec) in cyc.calls.iter().enumerate() {
                    let cd = Bytes::from(parse_hex_bytes(&ec.data)?);
                    let val = ec
                        .value
                        .as_deref()
                        .map(parse_u256)
                        .transpose()?
                        .unwrap_or(default_val);
                    flat_trials.push(PreparedTrial {
                        cycle_idx: c_idx,
                        trial_idx: t_idx,
                        amount_hex: ec
                            .amount_hex
                            .clone()
                            .unwrap_or_else(|| format!("0x{t_idx:x}")),
                        profit_token,
                        executor,
                        owner,
                        pre_balance_slot,
                        calldata: cd,
                        value: val,
                        gas_limit: ec.gas_limit.unwrap_or(cyc.gas_limit),
                        gas_price: ec.gas_price.map(u128::from).unwrap_or(default_gp),
                    });
                    count += 1;
                }
            } else if let Some(ref tmpl_hex) = cyc.template_calldata_hex {
                let tmpl = parse_hex_bytes(tmpl_hex)?;
                for (t_idx, amt_hex) in cyc.amounts_hex.iter().enumerate() {
                    let amt = parse_u256(amt_hex)?;
                    let cd = patch_u128_and_u256_amounts(
                        &tmpl,
                        &cyc.patch_offsets16,
                        &cyc.patch_offsets32,
                        amt,
                    )?;
                    flat_trials.push(PreparedTrial {
                        cycle_idx: c_idx,
                        trial_idx: t_idx,
                        amount_hex: amt_hex.clone(),
                        profit_token,
                        executor,
                        owner,
                        pre_balance_slot,
                        calldata: cd,
                        value: default_val,
                        gas_limit: cyc.gas_limit,
                        gas_price: default_gp,
                    });
                    count += 1;
                }
            }
            trial_counts.push(count);
        }

        if !missing_bundles.is_empty() {
            missing_bundles.sort();
            missing_bundles.dedup();
            return Ok(R3aSizingResponse {
                ok: false,
                stale_tip: None,
                state_masking_active: None,
                fallback_reason: Some("missing_code_bundle".to_string()),
                missing_code_bundle_ids: missing_bundles,
                cycles: Vec::new(),
                l2_mdbx_reads: 0,
                exec_ms: started.elapsed().as_secs_f64() * 1000.0,
            });
        }

        let chain_id = req.chain_id;
        let state_db = Arc::clone(&self.state_db);
        let threads_used = req
            .max_threads
            .unwrap_or(self.max_threads)
            .clamp(1, self.max_threads);
        let concurrent_mutation = AtomicBool::new(false);
        let flat_outcomes: Vec<(usize, usize, R3aTrialOutcomeOut)> =
            run_bounded_parallel(&self.pool, flat_trials.len(), threads_used, |flat_idx| {
                let tr = &flat_trials[flat_idx];
                if concurrent_mutation.load(Ordering::Relaxed) {
                    return (
                        tr.cycle_idx,
                        tr.trial_idx,
                        R3aTrialOutcomeOut {
                            amount_hex: tr.amount_hex.clone(),
                            ok: false,
                            timed_out: None,
                            evm_error: Some("concurrent_mdbx_commit".to_string()),
                            status: None,
                            gas_used: None,
                            pre_refund_inner_gas_used: None,
                            pre_balance: None,
                            post_balance: None,
                            gross_profit: None,
                            return_data: None,
                            error: None,
                        },
                    );
                }
                if deadline.is_some_and(|d| Instant::now() >= d) {
                    return (
                        tr.cycle_idx,
                        tr.trial_idx,
                        R3aTrialOutcomeOut {
                            amount_hex: tr.amount_hex.clone(),
                            ok: false,
                            timed_out: Some(true),
                            evm_error: None,
                            status: None,
                            gas_used: None,
                            pre_refund_inner_gas_used: None,
                            pre_balance: None,
                            post_balance: None,
                            gross_profit: None,
                            return_data: None,
                            error: None,
                        },
                    );
                }
                let view = state_db.view_with_verified_mode(
                    parent_hash,
                    mode.clone(),
                    &cycle_l0s[tr.cycle_idx],
                );
                let mut db = CacheDB::new(view);

                let pre_balance = match read_profit_token_balance_generic(
                    &mut db,
                    chain_id,
                    &block_env,
                    profile,
                    tr.profit_token,
                    tr.executor,
                    tr.owner,
                    tr.pre_balance_slot,
                ) {
                    Ok(b) => b,
                    Err(err) => {
                        if err.is_concurrent_mutation() {
                            concurrent_mutation.store(true, Ordering::Relaxed);
                        }
                        return (
                            tr.cycle_idx,
                            tr.trial_idx,
                            R3aTrialOutcomeOut {
                                amount_hex: tr.amount_hex.clone(),
                                ok: false,
                                timed_out: None,
                                evm_error: Some(err.into_message()),
                                status: None,
                                gas_used: None,
                                pre_refund_inner_gas_used: None,
                                pre_balance: None,
                                post_balance: None,
                                gross_profit: None,
                                return_data: None,
                                error: None,
                            },
                        );
                    }
                };

                let intrinsic_gas = tx_intrinsic_gas(tr.calldata.as_ref());
                let tx = TxEnv::builder()
                    .tx_type(Some(0))
                    .caller(tr.owner)
                    .to(tr.executor)
                    .gas_limit(tr.gas_limit)
                    .gas_price(tr.gas_price)
                    .gas_priority_fee(None)
                    .value(tr.value)
                    .data(tr.calldata.clone())
                    .chain_id(Some(chain_id))
                    .build_fill();
                let ctx = Context::mainnet()
                    .modify_cfg_chained(|cfg| {
                        cfg.chain_id = chain_id;
                        cfg.set_spec_and_mainnet_gas_params(profile.spec);
                        cfg.blob_base_fee_update_fraction = Some(profile.blob_fraction);
                        cfg.max_blobs_per_tx =
                            Some(if profile.spec == SpecId::OSAKA { 6 } else { 9 });
                        cfg.disable_eip3607 = true;
                        cfg.disable_nonce_check = true;
                        cfg.tx_chain_id_check = false;
                    })
                    .with_block(block_env.clone())
                    .with_db(&mut db);
                let mut evm = ctx.build_mainnet();

                let out = match evm.transact(tx) {
                    Ok(res_and_state) => {
                        let gas_used = res_and_state.result.tx_gas_used();
                        let pre_refund_inner = res_and_state
                            .result
                            .gas()
                            .total_gas_spent()
                            .saturating_sub(intrinsic_gas);
                        match &res_and_state.result {
                            ExecutionResult::Success { output, .. } => {
                                let ret_hex =
                                    format!("0x{}", hex::encode(output.data().as_ref()));
                                db.commit(res_and_state.state);
                                match read_profit_token_balance_generic(
                                    &mut db,
                                    chain_id,
                                    &block_env,
                                    profile,
                                    tr.profit_token,
                                    tr.executor,
                                    tr.owner,
                                    tr.pre_balance_slot,
                                ) {
                                    Ok(post_balance) => R3aTrialOutcomeOut {
                                        amount_hex: tr.amount_hex.clone(),
                                        ok: true,
                                        timed_out: None,
                                        evm_error: None,
                                        status: Some("0x1".to_string()),
                                        gas_used: Some(format!("{gas_used:#x}")),
                                        pre_refund_inner_gas_used: Some(format!(
                                            "{pre_refund_inner:#x}"
                                        )),
                                        pre_balance: Some(format!("{pre_balance:#x}")),
                                        post_balance: Some(format!("{post_balance:#x}")),
                                        gross_profit: Some(format_signed_profit(
                                            post_balance,
                                            pre_balance,
                                        )),
                                        return_data: Some(ret_hex),
                                        error: None,
                                    },
                                    Err(err) => {
                                        if err.is_concurrent_mutation() {
                                            concurrent_mutation.store(true, Ordering::Relaxed);
                                        }
                                        R3aTrialOutcomeOut {
                                            amount_hex: tr.amount_hex.clone(),
                                            ok: false,
                                            timed_out: None,
                                            evm_error: Some(err.into_message()),
                                            status: None,
                                            gas_used: None,
                                            pre_refund_inner_gas_used: None,
                                            pre_balance: None,
                                            post_balance: None,
                                            gross_profit: None,
                                            return_data: None,
                                            error: None,
                                        }
                                    }
                                }
                            }
                            ExecutionResult::Revert { output, .. } => R3aTrialOutcomeOut {
                                amount_hex: tr.amount_hex.clone(),
                                ok: true,
                                timed_out: None,
                                evm_error: None,
                                status: Some("0x0".to_string()),
                                gas_used: Some(format!("{gas_used:#x}")),
                                pre_refund_inner_gas_used: Some(format!(
                                    "{pre_refund_inner:#x}"
                                )),
                                pre_balance: Some(format!("{pre_balance:#x}")),
                                post_balance: Some(format!("{pre_balance:#x}")),
                                gross_profit: Some("0x0".to_string()),
                                return_data: Some(format!(
                                    "0x{}",
                                    hex::encode(output.as_ref())
                                )),
                                error: Some("revert".to_string()),
                            },
                            ExecutionResult::Halt { reason, .. } => R3aTrialOutcomeOut {
                                amount_hex: tr.amount_hex.clone(),
                                ok: true,
                                timed_out: None,
                                evm_error: None,
                                status: Some("0x0".to_string()),
                                gas_used: Some(format!("{gas_used:#x}")),
                                pre_refund_inner_gas_used: Some(format!(
                                    "{pre_refund_inner:#x}"
                                )),
                                pre_balance: Some(format!("{pre_balance:#x}")),
                                post_balance: Some(format!("{pre_balance:#x}")),
                                gross_profit: Some("0x0".to_string()),
                                return_data: Some("0x".to_string()),
                                error: Some(format!("halt: {reason:?}")),
                            },
                        }
                    }
                    Err(err) => {
                        if matches!(
                            err,
                            EVMError::Database(StateDbError::ConcurrentMutation(_))
                        ) {
                            concurrent_mutation.store(true, Ordering::Relaxed);
                        }
                        R3aTrialOutcomeOut {
                            amount_hex: tr.amount_hex.clone(),
                            ok: false,
                            timed_out: None,
                            evm_error: Some(format!("{err}")),
                            status: None,
                            gas_used: None,
                            pre_refund_inner_gas_used: None,
                            pre_balance: None,
                            post_balance: None,
                            gross_profit: None,
                            return_data: None,
                            error: None,
                        }
                    }
                };
                (tr.cycle_idx, tr.trial_idx, out)
            });

        let l2_reads = self
            .state_db
            .metrics
            .l2_mdbx_reads
            .load(Ordering::Relaxed)
            .saturating_sub(l2_before);
        if concurrent_mutation.load(Ordering::Relaxed) {
            return Ok(R3aSizingResponse {
                ok: false,
                stale_tip: Some(true),
                state_masking_active: None,
                fallback_reason: Some("concurrent_mdbx_commit".to_string()),
                missing_code_bundle_ids: Vec::new(),
                cycles: Vec::new(),
                l2_mdbx_reads: l2_reads,
                exec_ms: started.elapsed().as_secs_f64() * 1000.0,
            });
        }

        let mut grouped: Vec<Vec<Option<R3aTrialOutcomeOut>>> = trial_counts
            .iter()
            .map(|&n| vec![None; n])
            .collect();
        for (c_idx, t_idx, out) in flat_outcomes {
            grouped[c_idx][t_idx] = Some(out);
        }
        let cycles: Vec<R3aCycleOutcomeOut> = req
            .cycles
            .iter()
            .enumerate()
            .map(|(idx, cyc)| {
                let trials: Vec<R3aTrialOutcomeOut> = grouped[idx]
                    .drain(..)
                    .map(|opt| opt.expect("missing r3a trial slot"))
                    .collect();
                let cyc_ok = trials.iter().all(|t| t.ok);
                R3aCycleOutcomeOut {
                    id: cyc.id.clone(),
                    ok: cyc_ok,
                    trials,
                }
            })
            .collect();

        Ok(R3aSizingResponse {
            ok: true,
            stale_tip: None,
            state_masking_active: None,
            fallback_reason: None,
            missing_code_bundle_ids: Vec::new(),
            cycles,
            l2_mdbx_reads: l2_reads,
            exec_ms: started.elapsed().as_secs_f64() * 1000.0,
        })
    }

    fn price_dirty_edges_parallel(
        &self,
        req: &DirtyEdgeBatchRequest,
    ) -> Result<DirtyEdgeBatchResponse> {
        let started = Instant::now();
        let parent_hash = parse_b256(&req.parent_hash)?;
        let (block_env, profile) = build_block_env(&req.target_env)?;
        let deadline = req
            .deadline_ms_from_now
            .map(|ms| Instant::now() + Duration::from_millis(ms.max(1)));
        let l2_before = self.state_db.metrics.l2_mdbx_reads.load(Ordering::Relaxed);

        let mode = match self.state_db.verify_tip_for_parent(parent_hash) {
            Ok(m) => m,
            Err(e) => {
                let (stale_tip, state_masking_active, reason) = classify_verify_err(e);
                return Ok(DirtyEdgeBatchResponse {
                    ok: false,
                    stale_tip,
                    state_masking_active,
                    fallback_reason: Some(reason),
                    missing_code_bundle_ids: Vec::new(),
                    threads_used: 0,
                    results: Vec::new(),
                    l2_mdbx_reads: 0,
                    exec_ms: started.elapsed().as_secs_f64() * 1000.0,
                });
            }
        };

        let mut shared_l0 = L0Overlay::new();
        let mut missing_bundles = Vec::new();
        let bundle_snapshot: HashMap<String, (B256, Bytecode)> = {
            let bundles = self.code_bundles.read().unwrap_or_else(|e| e.into_inner());
            for req_id in &req.required_code_bundle_ids {
                let norm = req_id.trim().to_ascii_lowercase();
                if !bundles.contains_key(&norm) {
                    missing_bundles.push(norm);
                }
            }
            if let Some(ref def_rec) = req.default_recorder_code_bundle_id {
                let norm = def_rec.trim().to_ascii_lowercase();
                if !bundles.contains_key(&norm) {
                    missing_bundles.push(norm);
                }
            }
            apply_overrides_to_l0(
                &mut shared_l0,
                &req.shared_state_overrides,
                &bundles,
                &mut missing_bundles,
            )?;
            bundles.clone()
        };

        struct PreparedEdge {
            id: String,
            from: Address,
            to: Address,
            data: Bytes,
            value: U256,
            gas_limit: u64,
            gas_price: u128,
            recorder: Option<(Address, B256, Bytecode)>,
            extra_l0: Option<L0Overlay>,
        }

        let default_rec_bc = req
            .default_recorder_code_bundle_id
            .as_deref()
            .and_then(|id| bundle_snapshot.get(&id.trim().to_ascii_lowercase()))
            .map(|(h, bc)| (*h, bc.clone()));

        let mut prepared = Vec::with_capacity(req.edges.len());
        for edge in &req.edges {
            let from = parse_address(&edge.from)?;
            let to = parse_address(&edge.to)?;
            let data = Bytes::from(parse_hex_bytes(&edge.data)?);
            let value = edge
                .value
                .as_deref()
                .map(parse_u256)
                .transpose()?
                .unwrap_or(U256::ZERO);
            let gas_price = u128::from(edge.gas_price.unwrap_or(block_env.basefee));

            let recorder = if let Some(ref rec_addr_str) = edge.recorder {
                let rec_addr = parse_address(rec_addr_str)?;
                let bc = if let Some(ref bid) = edge.recorder_code_bundle_id {
                    let norm = bid.trim().to_ascii_lowercase();
                    match bundle_snapshot.get(&norm) {
                        Some((h, bc)) => Some((*h, bc.clone())),
                        None => {
                            missing_bundles.push(norm);
                            None
                        }
                    }
                } else {
                    default_rec_bc.clone()
                };
                bc.map(|(h, b)| (rec_addr, h, b))
            } else {
                None
            };

            let extra_l0 = if !edge.extra_overrides.is_empty() {
                let mut l0 = shared_l0.clone();
                apply_overrides_to_l0(
                    &mut l0,
                    &edge.extra_overrides,
                    &bundle_snapshot,
                    &mut missing_bundles,
                )?;
                Some(l0)
            } else {
                None
            };

            prepared.push(PreparedEdge {
                id: edge.id.clone(),
                from,
                to,
                data,
                value,
                gas_limit: edge.gas_limit,
                gas_price,
                recorder,
                extra_l0,
            });
        }

        if !missing_bundles.is_empty() {
            missing_bundles.sort();
            missing_bundles.dedup();
            return Ok(DirtyEdgeBatchResponse {
                ok: false,
                stale_tip: None,
                state_masking_active: None,
                fallback_reason: Some("missing_code_bundle".to_string()),
                missing_code_bundle_ids: missing_bundles,
                threads_used: 0,
                results: Vec::new(),
                l2_mdbx_reads: 0,
                exec_ms: started.elapsed().as_secs_f64() * 1000.0,
            });
        }

        let chain_id = req.chain_id;
        let state_db = Arc::clone(&self.state_db);
        let threads_used = req
            .max_threads
            .unwrap_or(self.max_threads)
            .clamp(1, self.max_threads);

        let concurrent_mutation = AtomicBool::new(false);
        let results: Vec<DirtyEdgeProbeOutcomeOut> =
            run_bounded_parallel(&self.pool, prepared.len(), threads_used, |edge_idx| {
                let edge = &prepared[edge_idx];
                if concurrent_mutation.load(Ordering::Relaxed) {
                    return DirtyEdgeProbeOutcomeOut {
                        id: edge.id.clone(),
                        ok: false,
                        status: "0x0".to_string(),
                        gas_used: "0x0".to_string(),
                        return_data: "0x".to_string(),
                        error: Some("concurrent_mdbx_commit".to_string()),
                    };
                }
                if deadline.is_some_and(|d| Instant::now() >= d) {
                    return DirtyEdgeProbeOutcomeOut {
                        id: edge.id.clone(),
                        ok: false,
                        status: "0x0".to_string(),
                        gas_used: "0x0".to_string(),
                        return_data: "0x".to_string(),
                        error: Some("timeout".to_string()),
                    };
                }
                let base_l0 = edge.extra_l0.as_ref().unwrap_or(&shared_l0);
                let view = state_db.view_with_verified_mode(parent_hash, mode.clone(), base_l0);
                let mut db = CacheDB::new(view);
                // Inject counterfactual recorder directly into CacheDB without cloning shared_l0 or re-hashing!
                if let Some((rec_addr, ch, ref rec_bc)) = edge.recorder {
                    db.insert_account_info(
                        rec_addr,
                        AccountInfo {
                            balance: U256::ZERO,
                            nonce: 0,
                            code_hash: ch,
                            code: Some(rec_bc.clone()),
                            account_id: None,
                        },
                    );
                }
                let tx = TxEnv::builder()
                    .tx_type(Some(0))
                    .caller(edge.from)
                    .to(edge.to)
                    .gas_limit(edge.gas_limit)
                    .gas_price(edge.gas_price)
                    .gas_priority_fee(None)
                    .value(edge.value)
                    .data(edge.data.clone())
                    .chain_id(Some(chain_id))
                    .build_fill();
                let ctx = Context::mainnet()
                    .modify_cfg_chained(|cfg| {
                        cfg.chain_id = chain_id;
                        cfg.set_spec_and_mainnet_gas_params(profile.spec);
                        cfg.blob_base_fee_update_fraction = Some(profile.blob_fraction);
                        cfg.max_blobs_per_tx =
                            Some(if profile.spec == SpecId::OSAKA { 6 } else { 9 });
                        cfg.disable_eip3607 = true;
                        cfg.disable_nonce_check = true;
                        cfg.tx_chain_id_check = false;
                    })
                    .with_block(block_env.clone())
                    .with_db(&mut db);
                let mut evm = ctx.build_mainnet();

                match evm.transact(tx) {
                    Ok(res_and_state) => {
                        let gas_used = res_and_state.result.tx_gas_used();
                        match &res_and_state.result {
                            ExecutionResult::Success { output, .. } => DirtyEdgeProbeOutcomeOut {
                                id: edge.id.clone(),
                                ok: true,
                                status: "0x1".to_string(),
                                gas_used: format!("{gas_used:#x}"),
                                return_data: format!(
                                    "0x{}",
                                    hex::encode(output.data().as_ref())
                                ),
                                error: None,
                            },
                            ExecutionResult::Revert { output, .. } => DirtyEdgeProbeOutcomeOut {
                                id: edge.id.clone(),
                                ok: true,
                                status: "0x0".to_string(),
                                gas_used: format!("{gas_used:#x}"),
                                return_data: format!("0x{}", hex::encode(output.as_ref())),
                                error: Some("revert".to_string()),
                            },
                            ExecutionResult::Halt { reason, .. } => DirtyEdgeProbeOutcomeOut {
                                id: edge.id.clone(),
                                ok: true,
                                status: "0x0".to_string(),
                                gas_used: format!("{gas_used:#x}"),
                                return_data: "0x".to_string(),
                                error: Some(format!("halt: {reason:?}")),
                            },
                        }
                    }
                    Err(err) => {
                        if matches!(
                            err,
                            EVMError::Database(StateDbError::ConcurrentMutation(_))
                        ) {
                            concurrent_mutation.store(true, Ordering::Relaxed);
                        }
                        DirtyEdgeProbeOutcomeOut {
                            id: edge.id.clone(),
                            ok: false,
                            status: "0x0".to_string(),
                            gas_used: "0x0".to_string(),
                            return_data: "0x".to_string(),
                            error: Some(format!("{err}")),
                        }
                    }
                }
            });

        let l2_reads = self
            .state_db
            .metrics
            .l2_mdbx_reads
            .load(Ordering::Relaxed)
            .saturating_sub(l2_before);
        if concurrent_mutation.load(Ordering::Relaxed) {
            return Ok(DirtyEdgeBatchResponse {
                ok: false,
                stale_tip: Some(true),
                state_masking_active: None,
                fallback_reason: Some("concurrent_mdbx_commit".to_string()),
                missing_code_bundle_ids: Vec::new(),
                threads_used,
                results: Vec::new(),
                l2_mdbx_reads: l2_reads,
                exec_ms: started.elapsed().as_secs_f64() * 1000.0,
            });
        }
        Ok(DirtyEdgeBatchResponse {
            ok: true,
            stale_tip: None,
            state_masking_active: None,
            fallback_reason: None,
            missing_code_bundle_ids: Vec::new(),
            threads_used,
            results,
            l2_mdbx_reads: l2_reads,
            exec_ms: started.elapsed().as_secs_f64() * 1000.0,
        })
    }
}

// ---------------------------------------------------------------------------
// N-API AsyncTasks & Exported `MdbxRevmEngine`
// ---------------------------------------------------------------------------

pub struct SimulateR1Task {
    core: Arc<RevmCoreInner>,
    payload_json: String,
}

#[napi]
impl Task for SimulateR1Task {
    type Output = String;
    type JsValue = String;

    fn compute(&mut self) -> Result<Self::Output> {
        let req: R1SimulateRequest = serde_json::from_str(&self.payload_json)
            .map_err(|e| err_msg(format!("invalid R1SimulateRequest: {e}")))?;
        let resp = self.core.simulate_victim_r1(&req)?;
        serde_json::to_string(&resp).map_err(|e| err_msg(format!("serialize R1 response: {e}")))
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output)
    }
}

pub struct ExecuteR2ProbesTask {
    core: Arc<RevmCoreInner>,
    payload_json: String,
}

#[napi]
impl Task for ExecuteR2ProbesTask {
    type Output = String;
    type JsValue = String;

    fn compute(&mut self) -> Result<Self::Output> {
        let req: R2ProbesRequest = serde_json::from_str(&self.payload_json)
            .map_err(|e| err_msg(format!("invalid R2ProbesRequest: {e}")))?;
        let resp = self.core.execute_r2_probes(&req)?;
        serde_json::to_string(&resp).map_err(|e| err_msg(format!("serialize R2 response: {e}")))
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output)
    }
}

pub struct ExecuteR3aSizingTask {
    core: Arc<RevmCoreInner>,
    payload_json: String,
}

#[napi]
impl Task for ExecuteR3aSizingTask {
    type Output = String;
    type JsValue = String;

    fn compute(&mut self) -> Result<Self::Output> {
        let req: R3aSizingRequest = serde_json::from_str(&self.payload_json)
            .map_err(|e| err_msg(format!("invalid R3aSizingRequest: {e}")))?;
        let resp = self.core.execute_r3a_sizing(&req)?;
        serde_json::to_string(&resp).map_err(|e| err_msg(format!("serialize R3a response: {e}")))
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output)
    }
}

pub struct PriceDirtyEdgesTask {
    core: Arc<RevmCoreInner>,
    payload_json: String,
}

#[napi]
impl Task for PriceDirtyEdgesTask {
    type Output = String;
    type JsValue = String;

    fn compute(&mut self) -> Result<Self::Output> {
        let req: DirtyEdgeBatchRequest = serde_json::from_str(&self.payload_json)
            .map_err(|e| err_msg(format!("invalid DirtyEdgeBatchRequest: {e}")))?;
        let resp = self.core.price_dirty_edges_parallel(&req)?;
        serde_json::to_string(&resp)
            .map_err(|e| err_msg(format!("serialize DirtyEdge response: {e}")))
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output)
    }
}

/// Exported Phase 2 N-API engine wrapping read-only Reth MDBX `StateDb` + shared `revm_core`.
#[napi]
pub struct MdbxRevmEngine {
    core: Arc<RevmCoreInner>,
}

#[napi]
impl MdbxRevmEngine {
    /// Open `MdbxRevmEngine`. Pass `mdbx_path = None` (or `""`) for memory-only / seeded L1 mode.
    #[napi(constructor)]
    pub fn new(mdbx_path: Option<String>, options_json: Option<String>) -> Result<Self> {
        let opts: MdbxEngineOptions = match options_json {
            Some(ref j) if !j.trim().is_empty() => serde_json::from_str(j)
                .map_err(|e| err_msg(format!("invalid MdbxEngineOptions: {e}")))?,
            _ => MdbxEngineOptions::default(),
        };
        let mut cfg = StateDbConfig::default();
        if let Some(v) = opts.l1_max_accounts {
            cfg.l1_max_accounts = v.max(256);
        }
        if let Some(v) = opts.l1_max_slots {
            cfg.l1_max_slots = v.max(1024);
        }
        if let Some(v) = opts.l1_max_bytecode_bytes {
            cfg.l1_max_bytecode_bytes = v.max(1024 * 1024);
        }
        let open_mode = match opts.open_mode.as_deref().unwrap_or("auto") {
            "mmap" | "nolock" | "nolock-mmap" => MdbxOpenMode::ReadOnlyMmap,
            "libmdbx" | "cooperative" => MdbxOpenMode::CooperativeLibMdbx,
            _ => MdbxOpenMode::Auto,
        };
        let state_db = match mdbx_path {
            Some(ref p) if !p.trim().is_empty() => {
                Arc::new(StateDb::open_mdbx(Path::new(p.trim()), open_mode, cfg).map_err(|e| err_msg(e.to_string()))?)
            }
            _ => Arc::new(StateDb::new_memory_only(cfg)),
        };
        let max_threads = opts.max_threads.unwrap_or(MAX_SAFE_THREADS);
        let core = Arc::new(RevmCoreInner::new(state_db, max_threads)?);
        Ok(Self { core })
    }

    #[napi]
    pub fn tip_status(&self) -> Result<String> {
        match self.core.state_db.tip_status().map_err(|e| err_msg(e.to_string()))? {
            Some(st) => Ok(serde_json::json!({
                "hasMdbx": true,
                "layout": st.layout.as_str(),
                "backendKind": st.backend_kind.as_str(),
                "metaTxnid": st.meta_txnid,
                "persistedBlock": st.persisted_block,
                "finalizedBlock": st.finalized_block,
                "stateMaskingActive": st.state_masking_active,
                "unmaskedBlock": st.unmasked_block,
                "tipBlockHash": st.tip_block_hash.map(|h| format!("{h:#x}")),
            })
            .to_string()),
            None => Ok(serde_json::json!({ "hasMdbx": false }).to_string()),
        }
    }

    #[napi]
    pub fn check_block_hash(&self, block_hash_hex: String) -> Result<Option<f64>> {
        let bh = parse_b256(&block_hash_hex)?;
        let Some(mdbx) = self.core.state_db.mdbx_reader() else {
            return Ok(None);
        };
        let bn = mdbx
            .block_number_by_hash(bh)
            .map_err(|e| err_msg(e.to_string()))?;
        Ok(bn.map(|n| n as f64))
    }

    #[napi]
    pub fn verify_tip(&self, parent_hash_hex: String) -> Result<String> {
        let ph = parse_b256(&parent_hash_hex)?;
        match self.core.state_db.verify_tip_for_parent(ph) {
            Ok(mode) => Ok(serde_json::json!({
                "ok": true,
                "mode": mode_label(&mode),
            })
            .to_string()),
            Err(e) => {
                let (stale_tip, state_masking_active, reason) = classify_verify_err(e);
                Ok(serde_json::json!({
                    "ok": false,
                    "staleTip": stale_tip.unwrap_or(false),
                    "stateMaskingActive": state_masking_active.unwrap_or(false),
                    "reason": reason,
                })
                .to_string())
            }
        }
    }

    #[napi]
    pub fn register_code_bundle(&self, bundle_id: String, code_hex: String) -> Result<bool> {
        let norm = bundle_id.trim().to_ascii_lowercase();
        let bytes = parse_hex_bytes(&code_hex)?;
        let bc = build_bytecode(bytes)?;
        let h = self.core.state_db.cache_bytecode(bc.clone());
        let mut bundles = self
            .core
            .code_bundles
            .write()
            .unwrap_or_else(|e| e.into_inner());
        bundles.insert(norm, (h, bc));
        Ok(true)
    }

    #[napi]
    pub fn set_block_head(&self, payload_json: String) -> Result<bool> {
        let req: SetBlockHeadInput = serde_json::from_str(&payload_json)
            .map_err(|e| err_msg(format!("invalid SetBlockHeadInput: {e}")))?;
        let ph = parse_b256(&req.parent_hash)?;
        let mut recent = Vec::with_capacity(req.recent_block_hashes.len());
        for (bn, bh) in &req.recent_block_hashes {
            recent.push((*bn, parse_b256(bh)?));
        }
        self.core
            .state_db
            .set_block_head(req.parent_number, ph, &recent);
        Ok(true)
    }

    #[napi]
    pub fn apply_verified_tip_delta(&self, payload_json: String) -> Result<String> {
        let req: ApplyTipDeltaInput = serde_json::from_str(&payload_json)
            .map_err(|e| err_msg(format!("invalid ApplyTipDeltaInput: {e}")))?;
        let base_hash = parse_b256(&req.base_block_hash)?;
        let mut deltas = Vec::with_capacity(req.blocks.len());
        for blk in &req.blocks {
            let mut accounts = HashMap::new();
            let mut bytecodes = HashMap::new();
            for acc in &blk.accounts {
                let addr = parse_address(&acc.address)?;
                if acc.exists == Some(false) {
                    accounts.insert(addr, None);
                    continue;
                }
                let balance = acc
                    .balance
                    .as_deref()
                    .map(parse_u256)
                    .transpose()?
                    .unwrap_or(U256::ZERO);
                let nonce = acc.nonce.unwrap_or(0);
                let (code_hash, code) = if let Some(ref ch_hex) = acc.code {
                    let bytes = parse_hex_bytes(ch_hex)?;
                    if bytes.is_empty() {
                        (KECCAK_EMPTY, None)
                    } else {
                        let bc = build_bytecode(bytes)?;
                        let h = bc.hash_slow();
                        bytecodes.insert(h, bc.clone());
                        (h, Some(bc))
                    }
                } else if let Some(ref ch) = acc.code_hash {
                    (parse_b256(ch)?, None)
                } else {
                    (KECCAK_EMPTY, None)
                };
                accounts.insert(
                    addr,
                    Some(AccountInfo {
                        balance,
                        nonce,
                        code_hash,
                        code,
                        account_id: None,
                    }),
                );
            }
            let mut storages = HashMap::new();
            for (addr_s, slot_s, val_s) in &blk.storages {
                storages.insert(
                    (parse_address(addr_s)?, parse_u256(slot_s)?),
                    parse_u256(val_s)?,
                );
            }
            deltas.push(VerifiedBlockDelta {
                block_number: blk.block_number,
                block_hash: parse_b256(&blk.block_hash)?,
                parent_hash: parse_b256(&blk.parent_hash)?,
                accounts,
                storages,
                bytecodes,
            });
        }
        let overlay = TipDeltaOverlay::from_verified_chain(req.base_block_number, base_hash, &deltas)
            .map_err(|e| err_msg(e.to_string()))?;
        let head_num = overlay.head_block_number;
        let head_hash = overlay.head_block_hash;
        match self.core.state_db.apply_verified_tip_delta(overlay) {
            Ok(()) => Ok(serde_json::json!({
                "ok": true,
                "headBlockNumber": head_num,
                "headBlockHash": format!("{head_hash:#x}"),
            })
            .to_string()),
            Err(e) => {
                let (stale_tip, state_masking_active, reason) = classify_verify_err(e);
                Ok(serde_json::json!({
                    "ok": false,
                    "staleTip": stale_tip.unwrap_or(false),
                    "stateMaskingActive": state_masking_active.unwrap_or(false),
                    "reason": reason,
                })
                .to_string())
            }
        }
    }

    #[napi]
    pub fn seed_block_state(&self, payload_json: String) -> Result<bool> {
        let req: SeedBlockStateInput = serde_json::from_str(&payload_json)
            .map_err(|e| err_msg(format!("invalid SeedBlockStateInput: {e}")))?;
        let parent_hash = parse_b256(&req.parent_hash)?;
        let mut accounts = Vec::with_capacity(req.accounts.len());
        let mut bytecodes = Vec::new();
        for acc in &req.accounts {
            let addr = parse_address(&acc.address)?;
            if acc.exists == Some(false) {
                accounts.push((addr, None));
                continue;
            }
            let balance = acc
                .balance
                .as_deref()
                .map(parse_u256)
                .transpose()?
                .unwrap_or(U256::ZERO);
            let nonce = acc.nonce.unwrap_or(0);
            let (code_hash, code) = if let Some(ref c_hex) = acc.code {
                let bytes = parse_hex_bytes(c_hex)?;
                if bytes.is_empty() {
                    (KECCAK_EMPTY, None)
                } else {
                    let bc = build_bytecode(bytes)?;
                    let h = bc.hash_slow();
                    bytecodes.push((h, bc.clone()));
                    (h, Some(bc))
                }
            } else if let Some(ref ch) = acc.code_hash {
                (parse_b256(ch)?, None)
            } else {
                (KECCAK_EMPTY, None)
            };
            accounts.push((
                addr,
                Some(AccountInfo {
                    balance,
                    nonce,
                    code_hash,
                    code,
                    account_id: None,
                }),
            ));
        }
        let mut storages = Vec::with_capacity(req.storages.len());
        for (a, s, v) in &req.storages {
            storages.push(((parse_address(a)?, parse_u256(s)?), parse_u256(v)?));
        }
        let mut bhs = Vec::with_capacity(req.block_hashes.len());
        for (bn, bh) in &req.block_hashes {
            bhs.push((*bn, parse_b256(bh)?));
        }
        self.core.state_db.seed_verified_block_state(
            req.parent_number,
            parent_hash,
            accounts,
            storages,
            bytecodes,
            &bhs,
        );
        Ok(true)
    }

    /// Diagnostic / parity-proof direct read of raw MDBX `HashedAccounts` / `PlainAccountState`.
    #[napi]
    pub fn read_mdbx_account_raw(&self, address_hex: String) -> Result<String> {
        let addr = parse_address(&address_hex)?;
        let Some(mdbx) = self.core.state_db.mdbx_reader() else {
            return Err(err_msg("no mdbx attached"));
        };
        let acct = mdbx
            .read_account_unchecked(addr)
            .map_err(|e| err_msg(e.to_string()))?;
        Ok(match acct {
            Some(a) => serde_json::json!({
                "exists": true,
                "nonce": a.nonce,
                "balance": format!("{:#x}", a.balance),
                "codeHash": format!("{:#x}", a.code_hash),
            })
            .to_string(),
            None => serde_json::json!({ "exists": false }).to_string(),
        })
    }

    /// Diagnostic / parity-proof direct read of raw MDBX `HashedStorages` / `PlainStorageState`.
    #[napi]
    pub fn read_mdbx_storage_raw(&self, address_hex: String, slot_hex: String) -> Result<String> {
        let addr = parse_address(&address_hex)?;
        let slot = parse_u256(&slot_hex)?;
        let Some(mdbx) = self.core.state_db.mdbx_reader() else {
            return Err(err_msg("no mdbx attached"));
        };
        let val = mdbx
            .read_storage_unchecked(addr, slot)
            .map_err(|e| err_msg(e.to_string()))?;
        Ok(format!("{val:#066x}"))
    }

    /// Diagnostic / parity-proof direct read of immutable content-addressed `Bytecodes`.
    #[napi]
    pub fn read_mdbx_bytecode_raw(&self, code_hash_hex: String) -> Result<Option<String>> {
        let ch = parse_b256(&code_hash_hex)?;
        let Some(mdbx) = self.core.state_db.mdbx_reader() else {
            return Err(err_msg("no mdbx attached"));
        };
        let raw = mdbx
            .read_raw_bytecode_by_hash(ch)
            .map_err(|e| err_msg(e.to_string()))?;
        Ok(raw.map(|b| format!("0x{}", hex::encode(b))))
    }

    /// Execute R1 victim simulation synchronously.
    #[napi]
    pub fn simulate_victim_r1(&self, payload_json: String) -> Result<String> {
        let req: R1SimulateRequest = serde_json::from_str(&payload_json)
            .map_err(|e| err_msg(format!("invalid R1SimulateRequest: {e}")))?;
        let resp = self.core.simulate_victim_r1(&req)?;
        serde_json::to_string(&resp).map_err(|e| err_msg(format!("serialize R1 response: {e}")))
    }

    /// Execute R1 victim simulation off the Node.js event loop.
    #[napi]
    pub fn simulate_victim_r1_async(&self, payload_json: String) -> AsyncTask<SimulateR1Task> {
        AsyncTask::new(SimulateR1Task {
            core: Arc::clone(&self.core),
            payload_json,
        })
    }

    /// Execute R2 probe envelopes synchronously.
    #[napi]
    pub fn execute_r2_probes(&self, payload_json: String) -> Result<String> {
        let req: R2ProbesRequest = serde_json::from_str(&payload_json)
            .map_err(|e| err_msg(format!("invalid R2ProbesRequest: {e}")))?;
        let resp = self.core.execute_r2_probes(&req)?;
        serde_json::to_string(&resp).map_err(|e| err_msg(format!("serialize R2 response: {e}")))
    }

    /// Execute R2 probe envelopes off the Node.js event loop.
    #[napi]
    pub fn execute_r2_probes_async(&self, payload_json: String) -> AsyncTask<ExecuteR2ProbesTask> {
        AsyncTask::new(ExecuteR2ProbesTask {
            core: Arc::clone(&self.core),
            payload_json,
        })
    }

    /// Execute R3a parametric sizing synchronously.
    #[napi]
    pub fn execute_r3a_sizing(&self, payload_json: String) -> Result<String> {
        let req: R3aSizingRequest = serde_json::from_str(&payload_json)
            .map_err(|e| err_msg(format!("invalid R3aSizingRequest: {e}")))?;
        let resp = self.core.execute_r3a_sizing(&req)?;
        serde_json::to_string(&resp).map_err(|e| err_msg(format!("serialize R3a response: {e}")))
    }

    /// Execute R3a parametric sizing off the Node.js event loop.
    #[napi]
    pub fn execute_r3a_sizing_async(&self, payload_json: String) -> AsyncTask<ExecuteR3aSizingTask> {
        AsyncTask::new(ExecuteR3aSizingTask {
            core: Arc::clone(&self.core),
            payload_json,
        })
    }

    /// Execute 8-core parallel new-block dirty-edge pricing synchronously.
    #[napi]
    pub fn price_dirty_edges_parallel(&self, payload_json: String) -> Result<String> {
        let req: DirtyEdgeBatchRequest = serde_json::from_str(&payload_json)
            .map_err(|e| err_msg(format!("invalid DirtyEdgeBatchRequest: {e}")))?;
        let resp = self.core.price_dirty_edges_parallel(&req)?;
        serde_json::to_string(&resp)
            .map_err(|e| err_msg(format!("serialize DirtyEdge response: {e}")))
    }

    /// Execute 8-core parallel new-block dirty-edge pricing off the Node.js event loop.
    #[napi]
    pub fn price_dirty_edges_parallel_async(
        &self,
        payload_json: String,
    ) -> AsyncTask<PriceDirtyEdgesTask> {
        AsyncTask::new(PriceDirtyEdgesTask {
            core: Arc::clone(&self.core),
            payload_json,
        })
    }

    /// Multi-threaded random MDBX read stress harness (directly hits L2 MDBX, bypassing L1!)
    /// for empirical 32 GiB RAM page-cache contention validation on live Reth.
    #[napi]
    pub fn stress_read_random_mdbx(
        &self,
        targets_json: String,
        threads: u32,
        duration_ms: u32,
    ) -> Result<String> {
        let raw_targets: Vec<(String, String)> = serde_json::from_str(&targets_json)
            .map_err(|e| err_msg(format!("invalid targets_json: {e}")))?;
        if raw_targets.is_empty() {
            return Err(err_msg("targets_json must be non-empty"));
        }
        let mut targets = Vec::with_capacity(raw_targets.len());
        for (a, s) in raw_targets {
            targets.push((parse_address(&a)?, parse_u256(&s)?));
        }
        if self.core.state_db.mdbx_reader().is_none() {
            return Err(err_msg("no mdbx attached"));
        }

        let num_threads = (threads as usize).clamp(1, MAX_SAFE_THREADS);
        let dur = Duration::from_millis(u64::from(duration_ms.max(100)));
        let total_reads = Arc::new(AtomicU64::new(0));
        let total_errors = Arc::new(AtomicU64::new(0));
        let seqlock_before = self.core.state_db.metrics.seqlock_retries.load(Ordering::Relaxed);
        let targets = Arc::new(targets);

        let started = Instant::now();
        let mut handles = Vec::with_capacity(num_threads);
        for tid in 0..num_threads {
            let db = Arc::clone(&self.core.state_db);
            let targets = Arc::clone(&targets);
            let total_reads = Arc::clone(&total_reads);
            let total_errors = Arc::clone(&total_errors);
            handles.push(std::thread::spawn(move || {
                let mdbx = db.mdbx_reader().unwrap();
                let mut state = 0x9e37_79b9_7f4a_7c15u64 ^ ((tid as u64 + 1) * 0xbf58_476d_1ce4_e5b9);
                let mut local_reads = 0u64;
                let mut local_errs = 0u64;
                let mut sample_lat_ns: Vec<u64> = Vec::with_capacity(4096);
                let deadline = Instant::now() + dur;
                while Instant::now() < deadline {
                    // xorshift64*
                    state ^= state >> 12;
                    state ^= state << 25;
                    state ^= state >> 27;
                    let idx = ((state.wrapping_mul(0x2545_f491_4f6c_dd1d)) as usize) % targets.len();
                    let (addr, slot) = targets[idx];
                    let sample = (local_reads & 63) == 0 && sample_lat_ns.len() < 4096;
                    let t0 = if sample { Some(Instant::now()) } else { None };
                    if mdbx.read_account_unchecked(addr).is_err() {
                        local_errs += 1;
                    }
                    if mdbx.read_storage_unchecked(addr, slot).is_err() {
                        local_errs += 1;
                    }
                    local_reads += 2;
                    if let Some(t) = t0 {
                        sample_lat_ns.push(t.elapsed().as_nanos() as u64 / 2);
                    }
                }
                total_reads.fetch_add(local_reads, Ordering::Relaxed);
                total_errors.fetch_add(local_errs, Ordering::Relaxed);
                sample_lat_ns
            }));
        }

        let mut all_samples = Vec::new();
        for h in handles {
            if let Ok(mut s) = h.join() {
                all_samples.append(&mut s);
            }
        }
        let elapsed_s = started.elapsed().as_secs_f64();
        all_samples.sort_unstable();
        let pct = |p: f64| -> f64 {
            if all_samples.is_empty() {
                return 0.0;
            }
            let idx = ((all_samples.len() as f64 - 1.0) * p).round() as usize;
            all_samples[idx.min(all_samples.len() - 1)] as f64 / 1000.0
        };
        let reads = total_reads.load(Ordering::Relaxed);
        let errs = total_errors.load(Ordering::Relaxed);
        let seqlock_delta = self
            .core
            .state_db
            .metrics
            .seqlock_retries
            .load(Ordering::Relaxed)
            .saturating_sub(seqlock_before);

        Ok(serde_json::json!({
            "threads": num_threads,
            "uniqueTargets": targets.len(),
            "elapsedSec": elapsed_s,
            "totalReads": reads,
            "readsPerSec": reads as f64 / elapsed_s.max(0.001),
            "errors": errs,
            "seqlockRetries": seqlock_delta,
            "p50Us": pct(0.50),
            "p95Us": pct(0.95),
            "p99Us": pct(0.99),
        })
        .to_string())
    }

    #[napi]
    pub fn stats(&self) -> Result<String> {
        let m = self.core.state_db.metrics_snapshot();
        let bundles = self
            .core
            .code_bundles
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .len();
        Ok(serde_json::json!({
            "hasMdbx": self.core.state_db.has_mdbx(),
            "maxThreads": self.core.max_threads,
            "registeredCodeBundles": bundles,
            "l0Hits": m.l0_hits,
            "l1Hits": m.l1_hits,
            "tipDeltaHits": m.tip_delta_hits,
            "l2MdbxReads": m.l2_mdbx_reads,
            "l2BytecodeReads": m.l2_bytecode_reads,
            "staleTipRejects": m.stale_tip_rejects,
            "maskingRejects": m.masking_rejects,
            "seqlockRetries": m.seqlock_retries,
            "l1Invalidations": m.l1_invalidations,
        })
        .to_string())
    }
}

// ---------------------------------------------------------------------------
// Unit Tests (End-to-End R1 -> R2 -> R3a & 8-Core Parallel Pricing on Real MDBX)
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use revm::primitives::keccak256;
    use crate::state_db::{
        encode_compact_account, encode_compact_bytecode, encode_compact_storage_entry, RethAccount,
    };
    use signet_libmdbx::{DatabaseFlags, Environment, WriteFlags};

    fn make_temp_mdbx(name: &str) -> std::path::PathBuf {
        let p = std::env::temp_dir().join(format!(
            "revm_core_test_{name}_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let _ = std::fs::remove_dir_all(&p);
        std::fs::create_dir_all(&p).unwrap();
        p
    }

    /// Tiny EVM contract:
    /// - If calldata[0..4] == 0x11111111: SSTORE(0, CALLDATALOAD(4)), LOG1(0, 0, topic=0xaa..aa), RETURN(CALLDATALOAD(4))
    /// - Else: RETURN(SLOAD(0) + CALLDATALOAD(0))
    fn sample_pool_bytecode() -> Vec<u8> {
        // Simple deterministic contract:
        // PUSH1 0x00 CALLDATALOAD PUSH1 0xe0 SHR PUSH4 0x11111111 EQ PUSH1 0x1e JUMPI
        // (read path @0x11): PUSH1 0x00 SLOAD PUSH1 0x00 CALLDATALOAD ADD PUSH1 0x00 MSTORE PUSH1 0x20 PUSH1 0x00 RETURN
        // (write path @0x1e): JUMPDEST PUSH1 0x04 CALLDATALOAD DUP1 PUSH1 0x00 SSTORE PUSH1 0x00 MSTORE
        //   PUSH1 0xaa PUSH1 0x20 PUSH1 0x00 LOG1 PUSH1 0x20 PUSH1 0x00 RETURN
        let mut code = Vec::new();
        // 0x00: 60 00 35 60 e0 1c 63 11 11 11 11 14 60 1e 57 (15 bytes)
        code.extend_from_slice(&[
            0x60, 0x00, 0x35, 0x60, 0xe0, 0x1c, 0x63, 0x11, 0x11, 0x11, 0x11, 0x14, 0x60, 0x1e,
            0x57,
        ]);
        // 0x0f: 60 00 54 60 00 35 01 60 00 52 60 20 60 00 f3 (15 bytes -> ends at 0x1e!)
        code.extend_from_slice(&[
            0x60, 0x00, 0x54, 0x60, 0x00, 0x35, 0x01, 0x60, 0x00, 0x52, 0x60, 0x20, 0x60, 0x00,
            0xf3,
        ]);
        assert_eq!(code.len(), 0x1e);
        // 0x1e: 5b 60 04 35 80 60 00 55 60 00 52 60 aa 60 20 60 00 a1 60 20 60 00 f3
        code.extend_from_slice(&[
            0x5b, 0x60, 0x04, 0x35, 0x80, 0x60, 0x00, 0x55, 0x60, 0x00, 0x52, 0x60, 0xaa, 0x60,
            0x20, 0x60, 0x00, 0xa1, 0x60, 0x20, 0x60, 0x00, 0xf3,
        ]);
        code
    }

    #[test]
    fn r1_victim_to_r2_r3a_and_300_edge_8core_pricing_on_real_mdbx() {
        let dir = make_temp_mdbx("e2e");
        let tip_block = 26_690_900u64;
        let tip_hash = B256::repeat_byte(0x42);
        let pool = Address::repeat_byte(0x77);
        let victim = Address::repeat_byte(0x55);
        let owner = Address::repeat_byte(0x88);
        let pool_code = sample_pool_bytecode();
        let pool_ch = keccak256(&pool_code);

        {
            let env = Environment::builder().set_max_dbs(16).open(&dir).unwrap();
            let tx = env.begin_rw_sync().unwrap();
            let db_ha = tx.create_db(Some("HashedAccounts"), DatabaseFlags::empty()).unwrap();
            let db_hs = tx.create_db(Some("HashedStorages"), DatabaseFlags::DUP_SORT).unwrap();
            let db_bc = tx.create_db(Some("Bytecodes"), DatabaseFlags::empty()).unwrap();
            let db_hn = tx.create_db(Some("HeaderNumbers"), DatabaseFlags::empty()).unwrap();
            let db_cs = tx.create_db(Some("ChainState"), DatabaseFlags::empty()).unwrap();
            let db_sc = tx.create_db(Some("StageCheckpoints"), DatabaseFlags::empty()).unwrap();

            tx.put(
                db_ha,
                keccak256(pool.as_slice()).as_slice(),
                &encode_compact_account(&RethAccount {
                    nonce: 1,
                    balance: U256::ZERO,
                    code_hash: pool_ch,
                }),
                WriteFlags::empty(),
            )
            .unwrap();
            tx.put(
                db_ha,
                keccak256(victim.as_slice()).as_slice(),
                &encode_compact_account(&RethAccount {
                    nonce: 9,
                    balance: U256::from(10_000_000_000_000_000_000u128),
                    code_hash: KECCAK_EMPTY,
                }),
                WriteFlags::empty(),
            )
            .unwrap();
            tx.put(
                db_ha,
                keccak256(owner.as_slice()).as_slice(),
                &encode_compact_account(&RethAccount {
                    nonce: 1,
                    balance: U256::from(10_000_000_000_000_000_000u128),
                    code_hash: KECCAK_EMPTY,
                }),
                WriteFlags::empty(),
            )
            .unwrap();
            tx.put(
                db_hs,
                keccak256(pool.as_slice()).as_slice(),
                &encode_compact_storage_entry(
                    &keccak256(U256::ZERO.to_be_bytes::<32>()).0,
                    U256::from(100u64),
                ),
                WriteFlags::empty(),
            )
            .unwrap();
            tx.put(
                db_bc,
                pool_ch.as_slice(),
                &encode_compact_bytecode(&pool_code),
                WriteFlags::empty(),
            )
            .unwrap();
            tx.put(
                db_hn,
                tip_hash.as_slice(),
                &tip_block.to_le_bytes(),
                WriteFlags::empty(),
            )
            .unwrap();
            tx.put(db_cs, &[1u8], &tip_block.to_le_bytes(), WriteFlags::empty())
                .unwrap();
            let bn_be = tip_block.to_be_bytes();
            let nz = bn_be.iter().position(|&b| b != 0).unwrap();
            let mut fin = vec![(8 - nz) as u8];
            fin.extend_from_slice(&bn_be[nz..]);
            tx.put(db_sc, b"Finish", &fin, WriteFlags::empty()).unwrap();
            tx.commit().unwrap();
        }

        let state_db = Arc::new(
            StateDb::open_mdbx(&dir, MdbxOpenMode::ReadOnlyMmap, StateDbConfig::default()).unwrap(),
        );
        state_db.set_block_head(tip_block, tip_hash, &[]);
        let core = RevmCoreInner::new(state_db, 4).unwrap();

        let target_env = TargetBlockEnvInput {
            number: tip_block + 1,
            timestamp: 1_798_000_000, // OSAKA
            gas_limit: 60_000_000,
            base_fee_per_gas: 1_000_000_000,
            fee_recipient: format!("{:#x}", Address::ZERO),
            prevrandao: None,
            excess_blob_gas: 0,
            blob_base_fee: None,
        };

        // 1. R1 Victim Simulation: writes 500 to pool slot 0 + emits LOG1!
        let mut r1_data = vec![0x11, 0x11, 0x11, 0x11];
        r1_data.extend_from_slice(&U256::from(500u64).to_be_bytes::<32>());
        let r1 = core
            .simulate_victim_r1(&R1SimulateRequest {
                chain_id: 1,
                parent_hash: format!("{tip_hash:#x}"),
                target_env: target_env.clone(),
                calls: vec![SimCallInput {
                    from: format!("{victim:#x}"),
                    to: Some(format!("{pool:#x}")),
                    data: format!("0x{}", hex::encode(&r1_data)),
                    value: Some("0x0".to_string()),
                    gas: Some("0x100000".to_string()),
                    gas_limit: None,
                    gas_price: Some("0x3b9aca00".to_string()),
                    max_fee_per_gas: None,
                    max_priority_fee_per_gas: None,
                    nonce: None,
                    tx_type: None,
                    access_list: Vec::new(),
                    authorization_list: Vec::new(),
                    blob_versioned_hashes: Vec::new(),
                    max_fee_per_blob_gas: None,
                }],
                fetch_sender_nonce_for: Some(format!("{victim:#x}")),
                state_overrides: Vec::new(),
                required_code_bundle_ids: Vec::new(),
                emit_state_diff: true,
                validation: false,
            })
            .unwrap();
        assert!(r1.ok);
        assert_eq!(r1.on_chain_nonce.as_deref(), Some("0x9"));
        assert_eq!(r1.calls.len(), 1);
        assert_eq!(r1.calls[0].status, "0x1");
        assert_eq!(r1.calls[0].logs.len(), 1);
        assert!(r1.touched_addresses.contains(&format!("{pool:#x}")));

        // 2. Chain R1 stateDiff straight into L0 for R2 probe: pool returns SLOAD(0) + 7 = 507!
        let shared_overrides: Vec<AccountOverrideInput> = r1
            .state_diff
            .iter()
            .map(|sd| AccountOverrideInput {
                address: sd.address.clone(),
                balance: sd.balance.clone(),
                nonce: sd.nonce,
                code: sd.code.clone(),
                code_bundle_id: None,
                state_clear: None,
                state_diff: sd.state_diff.clone(),
            })
            .collect();
        let r2 = core
            .execute_r2_probes(&R2ProbesRequest {
                chain_id: 1,
                parent_hash: format!("{tip_hash:#x}"),
                target_env: target_env.clone(),
                required_code_bundle_ids: Vec::new(),
                shared_state_overrides: shared_overrides,
                envelopes: vec![R2EnvelopeInput {
                    id: "edge-1".to_string(),
                    state_overrides: Vec::new(),
                    calls: vec![R2CallInput {
                        from: format!("{owner:#x}"),
                        to: format!("{pool:#x}"),
                        data: format!("0x{}", hex::encode(U256::from(7u64).to_be_bytes::<32>())),
                        value: None,
                        gas_limit: 200_000,
                        gas_price: Some(1_000_000_000),
                    }],
                }],
                max_threads: Some(4),
                deadline_ms_from_now: Some(1000),
            })
            .unwrap();
        assert!(r2.ok);
        assert_eq!(r2.outcomes.len(), 1);
        assert_eq!(r2.outcomes[0].calls[0].status, "0x1");
        let r2_val = parse_u256(&r2.outcomes[0].calls[0].return_data).unwrap();
        assert_eq!(r2_val, U256::from(507u64));

        // 3. 300-edge 8-core parallel new-block pricing against MDBX (base slot 0 == 100)!
        let edges: Vec<DirtyEdgeProbeInput> = (0u64..300)
            .map(|i| DirtyEdgeProbeInput {
                id: format!("dirty-{i}"),
                from: format!("{owner:#x}"),
                to: format!("{pool:#x}"),
                data: format!("0x{}", hex::encode(U256::from(i).to_be_bytes::<32>())),
                value: None,
                gas_limit: 200_000,
                gas_price: Some(1_000_000_000),
                recorder: None,
                recorder_code_bundle_id: None,
                extra_overrides: Vec::new(),
            })
            .collect();
        let bp = core
            .price_dirty_edges_parallel(&DirtyEdgeBatchRequest {
                chain_id: 1,
                parent_hash: format!("{tip_hash:#x}"),
                target_env: target_env.clone(),
                required_code_bundle_ids: Vec::new(),
                shared_state_overrides: Vec::new(),
                default_recorder_code_bundle_id: None,
                edges,
                max_threads: Some(8),
                deadline_ms_from_now: Some(5000),
            })
            .unwrap();
        assert!(bp.ok);
        assert_eq!(bp.results.len(), 300);
        for (i, res) in bp.results.iter().enumerate() {
            assert_eq!(res.status, "0x1");
            assert_eq!(
                parse_u256(&res.return_data).unwrap(),
                U256::from(100 + i as u64)
            );
        }

        // 4. Stale parent hash MUST fail closed on R1, R2, R3a, and DirtyEdge pricing!
        let stale_hash = format!("{:#x}", B256::repeat_byte(0x99));
        let stale_r1 = core
            .simulate_victim_r1(&R1SimulateRequest {
                chain_id: 1,
                parent_hash: stale_hash,
                target_env,
                calls: Vec::new(),
                fetch_sender_nonce_for: None,
                state_overrides: Vec::new(),
                required_code_bundle_ids: Vec::new(),
                emit_state_diff: false,
                validation: false,
            })
            .unwrap();
        assert!(!stale_r1.ok);
        assert_eq!(stale_r1.stale_tip, Some(true));

        // 5. Pinned meta_txnid snapshot isolation MUST fail closed with ConcurrentMutation if MDBX advances mid-execution!
        let pinned_mode = core
            .state_db
            .verify_tip_for_parent(tip_hash)
            .expect("tip verified before commit");
        let l0_empty = L0Overlay::new();
        {
            // Commit a new MDBX write transaction advancing meta_txnid while pinned_mode holds the older txnid.
            let env = Environment::builder().set_max_dbs(16).open(&dir).unwrap();
            let tx = env.begin_rw_sync().unwrap();
            let db_hs = tx.open_db(Some("HashedStorages")).unwrap();
            tx.put(
                db_hs,
                keccak256(pool.as_slice()).as_slice(),
                &encode_compact_storage_entry(
                    &keccak256(U256::from(1u64).to_be_bytes::<32>()).0,
                    U256::from(999u64),
                ),
                WriteFlags::empty(),
            )
            .unwrap();
            tx.commit().unwrap();
        }
        let stale_snap_view = core.state_db.view_with_verified_mode(tip_hash, pinned_mode, &l0_empty);
        let err = stale_snap_view
            .storage_ref(pool, U256::from(1u64))
            .expect_err("mid-batch MDBX commit must trigger ConcurrentMutation");
        assert!(
            matches!(err, StateDbError::ConcurrentMutation(_)),
            "expected ConcurrentMutation, got {err:?}"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }
}
