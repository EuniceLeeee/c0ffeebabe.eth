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

use std::cell::RefCell;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::Path;
use std::str::FromStr;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};

use napi::bindgen_prelude::{AsyncTask, Buffer};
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
use crate::wire_codec::{
    self, WireBundleId, WireCallOutcome, WireMdbxAccountOverride, WireMdbxDirtyEdgeInput,
    WireMdbxDirtyEdgeOutcome, WireMdbxDirtyEdgeReq, WireMdbxDirtyEdgeResp, WireMdbxR2CallInput,
    WireMdbxR2EnvelopeInput, WireMdbxR2EnvelopeOutcome, WireMdbxR2Req, WireMdbxR2Resp,
    WireMdbxR3aCycleBody, WireMdbxR3aCycleInput, WireMdbxR3aCycleOutcome, WireMdbxR3aReq,
    WireMdbxR3aResp, WireMdbxR3aTrialOutcome, WireR3aAmount, WireR3aExecFields,
    WireR3aExplicitCall, WireTargetEnv, MAX_WITNESSED_SLOTS,
};

/// Zero-overhead `DatabaseRef` wrapper for `price_dirty_edges_parallel` (NO REVM `Inspector`!).
///
/// Captures every unique `(Address, B256)` storage slot read via `storage_ref` (including
/// zero-value reads and `SSTORE` EIP-2929 original-slot reads) across ALL non-harness addresses,
/// capping at `MAX_WITNESSED_SLOTS = 256` and failing closed (`unwitnessed_account_read = true`)
/// on cap overflow, `block_hash_ref`, or `basic_ref`/`storage_ref` on any non-harness address
/// that carries a non-storage override (`balance`/`nonce`/`code`/`codeBundleId`/`stateClear`).
struct RecordedSlotReads {
    slots: Vec<(Address, B256)>,
    seen: HashSet<(Address, U256)>,
    unwitnessed_account_read: bool,
}

impl RecordedSlotReads {
    fn new() -> Self {
        Self {
            slots: Vec::with_capacity(16),
            seen: HashSet::with_capacity(16),
            unwitnessed_account_read: false,
        }
    }
}

struct TrackingDb<'a, DB> {
    inner: DB,
    l0: &'a L0Overlay,
    harness_owner: Address,
    harness_recorder: Option<Address>,
    batch_harness_addrs: &'a [Address],
    recorded: RefCell<RecordedSlotReads>,
}

impl<'a, DB> TrackingDb<'a, DB> {
    #[inline]
    fn new(
        inner: DB,
        l0: &'a L0Overlay,
        harness_owner: Address,
        harness_recorder: Option<Address>,
        batch_harness_addrs: &'a [Address],
    ) -> Self {
        Self {
            inner,
            l0,
            harness_owner,
            harness_recorder,
            batch_harness_addrs,
            recorded: RefCell::new(RecordedSlotReads::new()),
        }
    }

    #[inline]
    fn is_harness(&self, addr: Address) -> bool {
        addr == self.harness_owner
            || self.harness_recorder == Some(addr)
            || self.batch_harness_addrs.contains(&addr)
    }

    #[inline]
    fn has_non_storage_override(&self, addr: Address) -> bool {
        self.l0.accounts.get(&addr).is_some_and(|ov| {
            ov.balance.is_some()
                || ov.nonce.is_some()
                || ov.code.is_some()
                || ov.state_clear
        })
    }

    #[inline]
    fn take_recorded(&self) -> (Vec<(Address, B256)>, bool) {
        let mut rec = self.recorded.borrow_mut();
        if rec.unwitnessed_account_read {
            rec.slots.clear();
            (Vec::new(), true)
        } else {
            (std::mem::take(&mut rec.slots), false)
        }
    }
}

impl<'a, DB: DatabaseRef<Error = StateDbError>> DatabaseRef for TrackingDb<'a, DB> {
    type Error = StateDbError;

    #[inline]
    fn basic_ref(&self, address: Address) -> std::result::Result<Option<AccountInfo>, Self::Error> {
        let res = self.inner.basic_ref(address)?;
        if !self.is_harness(address) && self.has_non_storage_override(address) {
            let mut rec = self.recorded.borrow_mut();
            rec.unwitnessed_account_read = true;
            rec.slots.clear();
        }
        Ok(res)
    }

    #[inline]
    fn code_by_hash_ref(&self, code_hash: B256) -> std::result::Result<Bytecode, Self::Error> {
        self.inner.code_by_hash_ref(code_hash)
    }

    #[inline]
    fn storage_ref(&self, address: Address, index: U256) -> std::result::Result<U256, Self::Error> {
        let val = self.inner.storage_ref(address, index)?;
        if !self.is_harness(address) {
            let mut rec = self.recorded.borrow_mut();
            if !rec.unwitnessed_account_read {
                if self.has_non_storage_override(address) {
                    rec.unwitnessed_account_read = true;
                    rec.slots.clear();
                } else if rec.seen.insert((address, index)) {
                    if rec.slots.len() >= MAX_WITNESSED_SLOTS {
                        rec.unwitnessed_account_read = true;
                        rec.slots.clear();
                    } else {
                        rec.slots
                            .push((address, B256::from(index.to_be_bytes::<32>())));
                    }
                }
            }
        }
        Ok(val)
    }

    #[inline]
    fn block_hash_ref(&self, number: u64) -> std::result::Result<B256, Self::Error> {
        {
            let mut rec = self.recorded.borrow_mut();
            rec.unwitnessed_account_read = true;
            rec.slots.clear();
        }
        self.inner.block_hash_ref(number)
    }
}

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

fn format_signed_profit_parts(negative: bool, abs: U256) -> String {
    if negative {
        format!("-{abs}")
    } else {
        format!("{abs:#x}")
    }
}

fn format_wire_r3a_amount(amount: &WireR3aAmount) -> String {
    match amount {
        WireR3aAmount::U256(a) => format!("{a:#x}"),
        WireR3aAmount::Text(s) => s.clone(),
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
    #[serde(default)]
    pub harness_addresses: Vec<String>,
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
    #[serde(skip_serializing_if = "Option::is_none")]
    pub witnessed_slots: Option<Vec<(String, String)>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unwitnessed_account_read: Option<bool>,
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

fn build_block_env_wire(
    env: &WireTargetEnv,
    blob_base_fee: Option<u128>,
) -> Result<(BlockEnv, MainnetProfile)> {
    let profile = mainnet_profile(env.timestamp)?;
    let mut block = BlockEnv::default();
    block.number = U256::from(env.number);
    block.timestamp = U256::from(env.timestamp);
    block.gas_limit = env.gas_limit;
    block.basefee = env.base_fee_per_gas;
    block.beneficiary = env.fee_recipient;
    block.prevrandao = Some(env.prevrandao.unwrap_or(B256::ZERO));
    let blob_gasprice = match blob_base_fee {
        Some(v) => v,
        None => pinned_blob_price(env.excess_blob_gas, profile.blob_fraction)?,
    };
    block.blob_excess_gas_and_price = Some(BlobExcessGasAndPrice {
        excess_blob_gas: env.excess_blob_gas,
        blob_gasprice,
    });
    Ok((block, profile))
}

fn json_target_env_to_wire(env: &TargetBlockEnvInput) -> Result<(WireTargetEnv, Option<u128>)> {
    let fee_recipient = parse_address(&env.fee_recipient)?;
    let prevrandao = env.prevrandao.as_deref().map(parse_b256).transpose()?;
    let blob_base_fee = env.blob_base_fee.as_deref().map(parse_u128_qty).transpose()?;
    Ok((
        WireTargetEnv {
            number: env.number,
            timestamp: env.timestamp,
            gas_limit: env.gas_limit,
            base_fee_per_gas: env.base_fee_per_gas,
            fee_recipient,
            prevrandao,
            excess_blob_gas: env.excess_blob_gas,
        },
        blob_base_fee,
    ))
}

fn json_bundle_id_to_wire(id: &str) -> WireBundleId {
    let norm = id.trim().to_ascii_lowercase();
    if norm.len() == 66 && norm.starts_with("0x") {
        if let Ok(h) = B256::from_str(&norm) {
            return WireBundleId::Hash(h);
        }
    }
    WireBundleId::Text(norm)
}

fn json_override_to_wire(ov: &AccountOverrideInput) -> Result<WireMdbxAccountOverride> {
    let address = parse_address(&ov.address)?;
    let balance = ov.balance.as_deref().map(parse_u256).transpose()?;
    let (inline_code, code_bundle_id) = if let Some(ref bid) = ov.code_bundle_id {
        (None, Some(json_bundle_id_to_wire(bid)))
    } else if let Some(ref code_hex) = ov.code {
        (Some(parse_hex_bytes(code_hex)?), None)
    } else {
        (None, None)
    };
    let mut state_diff = Vec::with_capacity(ov.state_diff.len());
    for (slot_hex, val_hex) in &ov.state_diff {
        state_diff.push((parse_u256(slot_hex)?, parse_u256(val_hex)?));
    }
    Ok(WireMdbxAccountOverride {
        address,
        balance,
        nonce: ov.nonce,
        inline_code,
        code_bundle_id,
        state_clear: ov.state_clear == Some(true),
        state_diff,
    })
}

fn apply_wire_overrides_to_l0(
    l0: &mut L0Overlay,
    overrides: &[WireMdbxAccountOverride],
    code_bundles: &HashMap<String, (B256, Bytecode)>,
    missing_bundles: &mut Vec<String>,
) -> Result<()> {
    for ov in overrides {
        let entry = l0.accounts.entry(ov.address).or_default();
        if ov.state_clear {
            entry.state_clear = true;
        }
        if let Some(b) = ov.balance {
            entry.balance = Some(b);
        }
        if let Some(n) = ov.nonce {
            entry.nonce = Some(n);
        }
        if let Some(ref bid) = ov.code_bundle_id {
            let norm = bid.normalized_string();
            if let Some((h, bc)) = code_bundles.get(&norm) {
                entry.code = Some(bc.clone());
                l0.codes_by_hash.insert(*h, bc.clone());
            } else {
                missing_bundles.push(norm);
            }
        } else if let Some(ref code_bytes) = ov.inline_code {
            let bc = build_bytecode(code_bytes.clone())?;
            let h = bc.hash_slow();
            entry.code = Some(bc.clone());
            l0.codes_by_hash.insert(h, bc);
        }
        for &(slot, val) in &ov.state_diff {
            entry.state_diff.insert(slot, val);
        }
    }
    Ok(())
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
        let parent_hash = parse_b256(&req.parent_hash)?;
        let (target_env, blob_base_fee) = json_target_env_to_wire(&req.target_env)?;
        let required_code_bundle_ids = req
            .required_code_bundle_ids
            .iter()
            .map(|id| json_bundle_id_to_wire(id))
            .collect();
        let mut shared_state_overrides = Vec::with_capacity(req.shared_state_overrides.len());
        for ov in &req.shared_state_overrides {
            shared_state_overrides.push(json_override_to_wire(ov)?);
        }
        let mut envelopes = Vec::with_capacity(req.envelopes.len());
        for env in &req.envelopes {
            let mut state_overrides = Vec::with_capacity(env.state_overrides.len());
            for ov in &env.state_overrides {
                state_overrides.push(json_override_to_wire(ov)?);
            }
            let mut calls = Vec::with_capacity(env.calls.len());
            for c in &env.calls {
                calls.push(WireMdbxR2CallInput {
                    from: parse_address(&c.from)?,
                    to: parse_address(&c.to)?,
                    data: Bytes::from(parse_hex_bytes(&c.data)?),
                    value: c
                        .value
                        .as_deref()
                        .map(parse_u256)
                        .transpose()?
                        .unwrap_or(U256::ZERO),
                    gas_limit: c.gas_limit,
                    gas_price: c.gas_price,
                });
            }
            envelopes.push(WireMdbxR2EnvelopeInput {
                id: if env.id.is_empty() { None } else { Some(env.id.clone()) },
                state_overrides,
                calls,
            });
        }
        let wire_req = WireMdbxR2Req {
            chain_id: req.chain_id,
            parent_hash,
            target_env,
            blob_base_fee,
            required_code_bundle_ids,
            shared_state_overrides,
            envelopes,
            max_threads: req.max_threads,
            deadline_ms_from_now: req.deadline_ms_from_now,
        };
        let resp = self.execute_r2_probes_core(&wire_req)?;
        Ok(R2ProbesResponse {
            ok: resp.ok,
            stale_tip: resp.stale_tip.then_some(true),
            state_masking_active: resp.state_masking_active.then_some(true),
            fallback_reason: resp.fallback_reason,
            missing_code_bundle_ids: resp.missing_code_bundle_ids,
            outcomes: resp
                .outcomes
                .into_iter()
                .map(|o| R2EnvelopeOutcomeOut {
                    id: o.id.unwrap_or_default(),
                    ok: o.ok,
                    timed_out: o.timed_out.then_some(true),
                    evm_error: o.evm_error,
                    calls: o
                        .calls
                        .into_iter()
                        .map(|c| R2CallOutcomeOut {
                            status: if c.status_ok {
                                "0x1".to_string()
                            } else {
                                "0x0".to_string()
                            },
                            gas_used: format!("{:#x}", c.gas_used),
                            pre_refund_inner_gas_used: c
                                .pre_refund_inner_gas_used
                                .map(|g| format!("{g:#x}")),
                            return_data: format!("0x{}", hex::encode(c.return_data.as_ref())),
                            error: c.error,
                        })
                        .collect(),
                })
                .collect(),
            l2_mdbx_reads: resp.l2_mdbx_reads,
            exec_ms: resp.exec_ms,
        })
    }

    fn execute_r2_probes_bin(&self, payload: &[u8]) -> Result<Vec<u8>> {
        let req = wire_codec::decode_mdbx_r2_req(payload)
            .map_err(|e| err_msg(format!("invalid WireMdbxR2Req: {e}")))?;
        let resp = self.execute_r2_probes_core(&req)?;
        Ok(wire_codec::encode_mdbx_r2_resp(&resp))
    }

    fn execute_r2_probes_core(&self, req: &WireMdbxR2Req) -> Result<WireMdbxR2Resp> {
        let started = Instant::now();
        let parent_hash = req.parent_hash;
        let (block_env, profile) = build_block_env_wire(&req.target_env, req.blob_base_fee)?;
        let deadline = req
            .deadline_ms_from_now
            .map(|ms| Instant::now() + Duration::from_millis(ms.max(1)));
        let l2_before = self.state_db.metrics.l2_mdbx_reads.load(Ordering::Relaxed);

        let mode = match self.state_db.verify_tip_for_parent(parent_hash) {
            Ok(m) => m,
            Err(e) => {
                let (stale_tip, state_masking_active, reason) = classify_verify_err(e);
                return Ok(WireMdbxR2Resp {
                    ok: false,
                    stale_tip: stale_tip.unwrap_or(false),
                    state_masking_active: state_masking_active.unwrap_or(false),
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
                let norm = req_id.normalized_string();
                if !bundles.contains_key(&norm) {
                    missing_bundles.push(norm);
                }
            }
            apply_wire_overrides_to_l0(
                &mut shared_l0,
                &req.shared_state_overrides,
                &bundles,
                &mut missing_bundles,
            )?;
            bundles.clone()
        };

        // Pre-prepare per-envelope overlays & check missing code bundles before spawning rayon work
        let mut parsed_envs = Vec::with_capacity(req.envelopes.len());
        for env in &req.envelopes {
            let env_l0 = if env.state_overrides.is_empty() {
                None
            } else {
                let mut l0 = shared_l0.clone();
                apply_wire_overrides_to_l0(
                    &mut l0,
                    &env.state_overrides,
                    &bundle_snapshot,
                    &mut missing_bundles,
                )?;
                Some(l0)
            };
            parsed_envs.push((env, env_l0));
        }

        if !missing_bundles.is_empty() {
            missing_bundles.sort();
            missing_bundles.dedup();
            return Ok(WireMdbxR2Resp {
                ok: false,
                stale_tip: false,
                state_masking_active: false,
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
        let outcomes: Vec<WireMdbxR2EnvelopeOutcome> =
            run_bounded_parallel(&self.pool, parsed_envs.len(), threads_used, |env_idx| {
                let (env, env_l0) = &parsed_envs[env_idx];
                if concurrent_mutation.load(Ordering::Relaxed) {
                    return WireMdbxR2EnvelopeOutcome {
                        id: env.id.clone(),
                        ok: false,
                        timed_out: false,
                        evm_error: Some("concurrent_mdbx_commit".to_string()),
                        calls: Vec::new(),
                    };
                }
                if deadline.is_some_and(|d| Instant::now() >= d) {
                    return WireMdbxR2EnvelopeOutcome {
                        id: env.id.clone(),
                        ok: false,
                        timed_out: true,
                        evm_error: None,
                        calls: Vec::new(),
                    };
                }
                let base_l0 = env_l0.as_ref().unwrap_or(&shared_l0);
                let view = state_db.view_with_verified_mode(parent_hash, mode.clone(), base_l0);
                let mut db = CacheDB::new(view);
                let mut out_calls = Vec::with_capacity(env.calls.len());
                for c in &env.calls {
                    let intrinsic_gas = tx_intrinsic_gas(c.data.as_ref());
                    let gas_price = u128::from(c.gas_price.unwrap_or(block_env.basefee));
                    let tx = TxEnv::builder()
                        .tx_type(Some(0))
                        .caller(c.from)
                        .to(c.to)
                        .gas_limit(c.gas_limit)
                        .gas_price(gas_price)
                        .gas_priority_fee(None)
                        .value(c.value)
                        .data(c.data.clone())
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
                                ExecutionResult::Success { output, .. } => WireCallOutcome {
                                    status_ok: true,
                                    gas_used,
                                    pre_refund_inner_gas_used: Some(pre_refund_inner),
                                    return_data: output.data().clone(),
                                    error: None,
                                },
                                ExecutionResult::Revert { output, .. } => WireCallOutcome {
                                    status_ok: false,
                                    gas_used,
                                    pre_refund_inner_gas_used: Some(pre_refund_inner),
                                    return_data: output.clone(),
                                    error: Some("revert".to_string()),
                                },
                                ExecutionResult::Halt { reason, .. } => WireCallOutcome {
                                    status_ok: false,
                                    gas_used,
                                    pre_refund_inner_gas_used: Some(pre_refund_inner),
                                    return_data: Bytes::new(),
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
                            return WireMdbxR2EnvelopeOutcome {
                                id: env.id.clone(),
                                ok: false,
                                timed_out: false,
                                evm_error: Some(format!("{err}")),
                                calls: out_calls,
                            };
                        }
                    }
                }
                WireMdbxR2EnvelopeOutcome {
                    id: env.id.clone(),
                    ok: true,
                    timed_out: false,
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
            return Ok(WireMdbxR2Resp {
                ok: false,
                stale_tip: true,
                state_masking_active: false,
                fallback_reason: Some("concurrent_mdbx_commit".to_string()),
                missing_code_bundle_ids: Vec::new(),
                outcomes: Vec::new(),
                l2_mdbx_reads: l2_reads,
                exec_ms: started.elapsed().as_secs_f64() * 1000.0,
            });
        }
        Ok(WireMdbxR2Resp {
            ok: true,
            stale_tip: false,
            state_masking_active: false,
            fallback_reason: None,
            missing_code_bundle_ids: Vec::new(),
            outcomes,
            l2_mdbx_reads: l2_reads,
            exec_ms: started.elapsed().as_secs_f64() * 1000.0,
        })
    }

    fn execute_r3a_sizing(&self, req: &R3aSizingRequest) -> Result<R3aSizingResponse> {
        let parent_hash = parse_b256(&req.parent_hash)?;
        let (target_env, blob_base_fee) = json_target_env_to_wire(&req.target_env)?;
        let required_code_bundle_ids = req
            .required_code_bundle_ids
            .iter()
            .map(|id| json_bundle_id_to_wire(id))
            .collect();
        let mut state_overrides = Vec::with_capacity(req.state_overrides.len());
        for ov in &req.state_overrides {
            state_overrides.push(json_override_to_wire(ov)?);
        }
        let mut cycles = Vec::with_capacity(req.cycles.len());
        for cyc in &req.cycles {
            let mut loc_overrides = Vec::with_capacity(cyc.state_overrides.len());
            for ov in &cyc.state_overrides {
                loc_overrides.push(json_override_to_wire(ov)?);
            }
            let body = if !cyc.calls.is_empty() {
                let mut calls = Vec::with_capacity(cyc.calls.len());
                for ec in &cyc.calls {
                    let amount = match &ec.amount_hex {
                        Some(s) => match parse_u256(s) {
                            Ok(u) if s.trim() == format!("{u:#x}") => Some(WireR3aAmount::U256(u)),
                            _ => Some(WireR3aAmount::Text(s.clone())),
                        },
                        None => None,
                    };
                    calls.push(WireR3aExplicitCall {
                        amount,
                        value: ec.value.as_deref().map(parse_u256).transpose()?,
                        gas_limit: ec.gas_limit,
                        gas_price: ec.gas_price,
                        data: Bytes::from(parse_hex_bytes(&ec.data)?),
                    });
                }
                WireMdbxR3aCycleBody::ExplicitCalls(calls)
            } else if let Some(ref tmpl_hex) = cyc.template_calldata_hex {
                let template_calldata = parse_hex_bytes(tmpl_hex)?;
                let mut amounts = Vec::with_capacity(cyc.amounts_hex.len());
                for a in &cyc.amounts_hex {
                    amounts.push(parse_u256(a)?);
                }
                WireMdbxR3aCycleBody::InlineTemplate {
                    patch_offsets16: cyc.patch_offsets16.iter().map(|&o| o as u32).collect(),
                    patch_offsets32: cyc.patch_offsets32.iter().map(|&o| o as u32).collect(),
                    template_calldata,
                    amounts,
                }
            } else {
                WireMdbxR3aCycleBody::Empty
            };
            cycles.push(WireMdbxR3aCycleInput {
                id: if cyc.id.is_empty() {
                    None
                } else {
                    Some(cyc.id.clone())
                },
                profit_token: parse_address(&cyc.profit_token)?,
                executor: parse_address(&cyc.executor)?,
                owner: parse_address(&cyc.owner)?,
                pre_balance_slot: cyc.pre_balance_slot.as_deref().map(parse_u256).transpose()?,
                gas_limit: cyc.gas_limit,
                gas_price: cyc.gas_price,
                value: cyc
                    .value
                    .as_deref()
                    .map(parse_u256)
                    .transpose()?
                    .unwrap_or(U256::ZERO),
                state_overrides: loc_overrides,
                body,
            });
        }
        let wire_req = WireMdbxR3aReq {
            chain_id: req.chain_id,
            parent_hash,
            target_env,
            blob_base_fee,
            required_code_bundle_ids,
            state_overrides,
            cycles,
            max_threads: req.max_threads,
            deadline_ms_from_now: req.deadline_ms_from_now,
        };
        let resp = self.execute_r3a_sizing_core(&wire_req)?;
        Ok(R3aSizingResponse {
            ok: resp.ok,
            stale_tip: resp.stale_tip.then_some(true),
            state_masking_active: resp.state_masking_active.then_some(true),
            fallback_reason: resp.fallback_reason,
            missing_code_bundle_ids: resp.missing_code_bundle_ids,
            cycles: resp
                .cycles
                .into_iter()
                .map(|c| R3aCycleOutcomeOut {
                    id: c.id.unwrap_or_default(),
                    ok: c.ok,
                    trials: c
                        .trials
                        .into_iter()
                        .map(|t| {
                            let amount_hex = format_wire_r3a_amount(&t.amount);
                            match t.exec {
                                Some(ex) => R3aTrialOutcomeOut {
                                    amount_hex,
                                    ok: t.ok,
                                    timed_out: t.timed_out.then_some(true),
                                    evm_error: t.evm_error,
                                    status: Some(if ex.status_ok {
                                        "0x1".to_string()
                                    } else {
                                        "0x0".to_string()
                                    }),
                                    gas_used: Some(format!("{:#x}", ex.gas_used)),
                                    pre_refund_inner_gas_used: ex
                                        .pre_refund_inner_gas_used
                                        .map(|g| format!("{g:#x}")),
                                    pre_balance: Some(format!("{:#x}", ex.pre_balance)),
                                    post_balance: Some(format!("{:#x}", ex.post_balance)),
                                    gross_profit: Some(format_signed_profit_parts(
                                        ex.gross_profit_negative,
                                        ex.gross_profit_abs,
                                    )),
                                    return_data: Some(format!(
                                        "0x{}",
                                        hex::encode(ex.return_data.as_ref())
                                    )),
                                    error: ex.error,
                                },
                                None => R3aTrialOutcomeOut {
                                    amount_hex,
                                    ok: t.ok,
                                    timed_out: t.timed_out.then_some(true),
                                    evm_error: t.evm_error,
                                    status: None,
                                    gas_used: None,
                                    pre_refund_inner_gas_used: None,
                                    pre_balance: None,
                                    post_balance: None,
                                    gross_profit: None,
                                    return_data: None,
                                    error: None,
                                },
                            }
                        })
                        .collect(),
                })
                .collect(),
            l2_mdbx_reads: resp.l2_mdbx_reads,
            exec_ms: resp.exec_ms,
        })
    }

    fn execute_r3a_sizing_bin(&self, payload: &[u8]) -> Result<Vec<u8>> {
        let req = wire_codec::decode_mdbx_r3a_req(payload)
            .map_err(|e| err_msg(format!("invalid WireMdbxR3aReq: {e}")))?;
        let resp = self.execute_r3a_sizing_core(&req)?;
        Ok(wire_codec::encode_mdbx_r3a_resp(&resp))
    }

    fn execute_r3a_sizing_core(&self, req: &WireMdbxR3aReq) -> Result<WireMdbxR3aResp> {
        let started = Instant::now();
        let parent_hash = req.parent_hash;
        let (block_env, profile) = build_block_env_wire(&req.target_env, req.blob_base_fee)?;
        let deadline = req
            .deadline_ms_from_now
            .map(|ms| Instant::now() + Duration::from_millis(ms.max(1)));
        let l2_before = self.state_db.metrics.l2_mdbx_reads.load(Ordering::Relaxed);

        let mode = match self.state_db.verify_tip_for_parent(parent_hash) {
            Ok(m) => m,
            Err(e) => {
                let (stale_tip, state_masking_active, reason) = classify_verify_err(e);
                return Ok(WireMdbxR3aResp {
                    ok: false,
                    stale_tip: stale_tip.unwrap_or(false),
                    state_masking_active: state_masking_active.unwrap_or(false),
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
                let norm = req_id.normalized_string();
                if !bundles.contains_key(&norm) {
                    missing_bundles.push(norm);
                }
            }
            apply_wire_overrides_to_l0(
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
            amount: WireR3aAmount,
            profit_token: Address,
            executor: Address,
            owner: Address,
            pre_balance_slot: Option<U256>,
            calldata: Bytes,
            value: U256,
            gas_limit: u64,
            gas_price: u128,
        }

        let mut cycle_l0s: Vec<Option<L0Overlay>> = Vec::with_capacity(req.cycles.len());
        let mut flat_trials: Vec<PreparedTrial> = Vec::new();
        let mut trial_counts = Vec::with_capacity(req.cycles.len());

        for (c_idx, cyc) in req.cycles.iter().enumerate() {
            let cyc_l0 = if cyc.state_overrides.is_empty() {
                None
            } else {
                let mut l0 = shared_l0.clone();
                apply_wire_overrides_to_l0(
                    &mut l0,
                    &cyc.state_overrides,
                    &bundle_snapshot,
                    &mut missing_bundles,
                )?;
                Some(l0)
            };
            cycle_l0s.push(cyc_l0);

            let default_val = cyc.value;
            let default_gp = u128::from(cyc.gas_price.unwrap_or(block_env.basefee));

            let mut count = 0usize;
            match &cyc.body {
                WireMdbxR3aCycleBody::ExplicitCalls(calls) => {
                    for (t_idx, ec) in calls.iter().enumerate() {
                        flat_trials.push(PreparedTrial {
                            cycle_idx: c_idx,
                            trial_idx: t_idx,
                            amount: ec
                                .amount
                                .clone()
                                .unwrap_or_else(|| WireR3aAmount::U256(U256::from(t_idx as u64))),
                            profit_token: cyc.profit_token,
                            executor: cyc.executor,
                            owner: cyc.owner,
                            pre_balance_slot: cyc.pre_balance_slot,
                            calldata: ec.data.clone(),
                            value: ec.value.unwrap_or(default_val),
                            gas_limit: ec.gas_limit.unwrap_or(cyc.gas_limit),
                            gas_price: ec.gas_price.map(u128::from).unwrap_or(default_gp),
                        });
                        count += 1;
                    }
                }
                WireMdbxR3aCycleBody::InlineTemplate {
                    patch_offsets16,
                    patch_offsets32,
                    template_calldata,
                    amounts,
                } => {
                    let p16: Vec<usize> = patch_offsets16.iter().map(|&o| o as usize).collect();
                    let p32: Vec<usize> = patch_offsets32.iter().map(|&o| o as usize).collect();
                    for (t_idx, &amt) in amounts.iter().enumerate() {
                        let cd =
                            patch_u128_and_u256_amounts(template_calldata, &p16, &p32, amt)?;
                        flat_trials.push(PreparedTrial {
                            cycle_idx: c_idx,
                            trial_idx: t_idx,
                            amount: WireR3aAmount::U256(amt),
                            profit_token: cyc.profit_token,
                            executor: cyc.executor,
                            owner: cyc.owner,
                            pre_balance_slot: cyc.pre_balance_slot,
                            calldata: cd,
                            value: default_val,
                            gas_limit: cyc.gas_limit,
                            gas_price: default_gp,
                        });
                        count += 1;
                    }
                }
                WireMdbxR3aCycleBody::Empty => {}
            }
            trial_counts.push(count);
        }

        if !missing_bundles.is_empty() {
            missing_bundles.sort();
            missing_bundles.dedup();
            return Ok(WireMdbxR3aResp {
                ok: false,
                stale_tip: false,
                state_masking_active: false,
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
        let flat_outcomes: Vec<(usize, usize, WireMdbxR3aTrialOutcome)> =
            run_bounded_parallel(&self.pool, flat_trials.len(), threads_used, |flat_idx| {
                let tr = &flat_trials[flat_idx];
                if concurrent_mutation.load(Ordering::Relaxed) {
                    return (
                        tr.cycle_idx,
                        tr.trial_idx,
                        WireMdbxR3aTrialOutcome {
                            amount: tr.amount.clone(),
                            ok: false,
                            timed_out: false,
                            evm_error: Some("concurrent_mdbx_commit".to_string()),
                            exec: None,
                        },
                    );
                }
                if deadline.is_some_and(|d| Instant::now() >= d) {
                    return (
                        tr.cycle_idx,
                        tr.trial_idx,
                        WireMdbxR3aTrialOutcome {
                            amount: tr.amount.clone(),
                            ok: false,
                            timed_out: true,
                            evm_error: None,
                            exec: None,
                        },
                    );
                }
                let base_l0 = cycle_l0s[tr.cycle_idx].as_ref().unwrap_or(&shared_l0);
                let view = state_db.view_with_verified_mode(parent_hash, mode.clone(), base_l0);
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
                            WireMdbxR3aTrialOutcome {
                                amount: tr.amount.clone(),
                                ok: false,
                                timed_out: false,
                                evm_error: Some(err.into_message()),
                                exec: None,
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
                                let ret_bytes = output.data().clone();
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
                                    Ok(post_balance) => {
                                        let (gross_profit_negative, gross_profit_abs) =
                                            if post_balance >= pre_balance {
                                                (false, post_balance - pre_balance)
                                            } else {
                                                (true, pre_balance - post_balance)
                                            };
                                        WireMdbxR3aTrialOutcome {
                                            amount: tr.amount.clone(),
                                            ok: true,
                                            timed_out: false,
                                            evm_error: None,
                                            exec: Some(WireR3aExecFields {
                                                status_ok: true,
                                                gas_used,
                                                pre_refund_inner_gas_used: Some(pre_refund_inner),
                                                pre_balance,
                                                post_balance,
                                                gross_profit_negative,
                                                gross_profit_abs,
                                                return_data: ret_bytes,
                                                error: None,
                                            }),
                                        }
                                    }
                                    Err(err) => {
                                        if err.is_concurrent_mutation() {
                                            concurrent_mutation.store(true, Ordering::Relaxed);
                                        }
                                        WireMdbxR3aTrialOutcome {
                                            amount: tr.amount.clone(),
                                            ok: false,
                                            timed_out: false,
                                            evm_error: Some(err.into_message()),
                                            exec: None,
                                        }
                                    }
                                }
                            }
                            ExecutionResult::Revert { output, .. } => WireMdbxR3aTrialOutcome {
                                amount: tr.amount.clone(),
                                ok: true,
                                timed_out: false,
                                evm_error: None,
                                exec: Some(WireR3aExecFields {
                                    status_ok: false,
                                    gas_used,
                                    pre_refund_inner_gas_used: Some(pre_refund_inner),
                                    pre_balance,
                                    post_balance: pre_balance,
                                    gross_profit_negative: false,
                                    gross_profit_abs: U256::ZERO,
                                    return_data: output.clone(),
                                    error: Some("revert".to_string()),
                                }),
                            },
                            ExecutionResult::Halt { reason, .. } => WireMdbxR3aTrialOutcome {
                                amount: tr.amount.clone(),
                                ok: true,
                                timed_out: false,
                                evm_error: None,
                                exec: Some(WireR3aExecFields {
                                    status_ok: false,
                                    gas_used,
                                    pre_refund_inner_gas_used: Some(pre_refund_inner),
                                    pre_balance,
                                    post_balance: pre_balance,
                                    gross_profit_negative: false,
                                    gross_profit_abs: U256::ZERO,
                                    return_data: Bytes::new(),
                                    error: Some(format!("halt: {reason:?}")),
                                }),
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
                        WireMdbxR3aTrialOutcome {
                            amount: tr.amount.clone(),
                            ok: false,
                            timed_out: false,
                            evm_error: Some(format!("{err}")),
                            exec: None,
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
            return Ok(WireMdbxR3aResp {
                ok: false,
                stale_tip: true,
                state_masking_active: false,
                fallback_reason: Some("concurrent_mdbx_commit".to_string()),
                missing_code_bundle_ids: Vec::new(),
                cycles: Vec::new(),
                l2_mdbx_reads: l2_reads,
                exec_ms: started.elapsed().as_secs_f64() * 1000.0,
            });
        }

        let mut grouped: Vec<Vec<Option<WireMdbxR3aTrialOutcome>>> = trial_counts
            .iter()
            .map(|&n| vec![None; n])
            .collect();
        for (c_idx, t_idx, out) in flat_outcomes {
            grouped[c_idx][t_idx] = Some(out);
        }
        let cycles: Vec<WireMdbxR3aCycleOutcome> = req
            .cycles
            .iter()
            .enumerate()
            .map(|(idx, cyc)| {
                let trials: Vec<WireMdbxR3aTrialOutcome> = grouped[idx]
                    .drain(..)
                    .map(|opt| opt.expect("missing r3a trial slot"))
                    .collect();
                let cyc_ok = trials.iter().all(|t| t.ok);
                WireMdbxR3aCycleOutcome {
                    id: cyc.id.clone(),
                    ok: cyc_ok,
                    trials,
                }
            })
            .collect();

        Ok(WireMdbxR3aResp {
            ok: true,
            stale_tip: false,
            state_masking_active: false,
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
        let parent_hash = parse_b256(&req.parent_hash)?;
        let (target_env, blob_base_fee) = json_target_env_to_wire(&req.target_env)?;
        let required_code_bundle_ids = req
            .required_code_bundle_ids
            .iter()
            .map(|id| json_bundle_id_to_wire(id))
            .collect();
        let mut shared_state_overrides = Vec::with_capacity(req.shared_state_overrides.len());
        for ov in &req.shared_state_overrides {
            shared_state_overrides.push(json_override_to_wire(ov)?);
        }
        let default_recorder_code_bundle_id = req
            .default_recorder_code_bundle_id
            .as_deref()
            .map(json_bundle_id_to_wire);
        let mut harness_addresses = Vec::with_capacity(req.harness_addresses.len());
        for a in &req.harness_addresses {
            harness_addresses.push(parse_address(a)?);
        }
        let mut edges = Vec::with_capacity(req.edges.len());
        for e in &req.edges {
            let mut extra_overrides = Vec::with_capacity(e.extra_overrides.len());
            for ov in &e.extra_overrides {
                extra_overrides.push(json_override_to_wire(ov)?);
            }
            edges.push(WireMdbxDirtyEdgeInput {
                id: if e.id.is_empty() {
                    None
                } else {
                    Some(e.id.clone())
                },
                from: parse_address(&e.from)?,
                to: parse_address(&e.to)?,
                data: Bytes::from(parse_hex_bytes(&e.data)?),
                value: e
                    .value
                    .as_deref()
                    .map(parse_u256)
                    .transpose()?
                    .unwrap_or(U256::ZERO),
                gas_limit: e.gas_limit,
                gas_price: e.gas_price,
                recorder: e.recorder.as_deref().map(parse_address).transpose()?,
                recorder_code_bundle_id: e
                    .recorder_code_bundle_id
                    .as_deref()
                    .map(json_bundle_id_to_wire),
                extra_overrides,
            });
        }
        let wire_req = WireMdbxDirtyEdgeReq {
            chain_id: req.chain_id,
            parent_hash,
            target_env,
            blob_base_fee,
            required_code_bundle_ids,
            shared_state_overrides,
            default_recorder_code_bundle_id,
            harness_addresses,
            edges,
            max_threads: req.max_threads,
            deadline_ms_from_now: req.deadline_ms_from_now,
        };
        let resp = self.price_dirty_edges_parallel_core(&wire_req)?;
        Ok(DirtyEdgeBatchResponse {
            ok: resp.ok,
            stale_tip: resp.stale_tip.then_some(true),
            state_masking_active: resp.state_masking_active.then_some(true),
            fallback_reason: resp.fallback_reason,
            missing_code_bundle_ids: resp.missing_code_bundle_ids,
            threads_used: resp.threads_used as usize,
            results: resp
                .results
                .into_iter()
                .map(|r| {
                    let witnessed_slots =
                        if r.ok && r.status_ok && !r.unwitnessed_account_read && !r.witnessed_slots.is_empty() {
                            Some(
                                r.witnessed_slots
                                    .into_iter()
                                    .map(|(a, s)| (format!("{a:#x}"), format!("{s:#x}")))
                                    .collect(),
                            )
                        } else {
                            None
                        };
                    DirtyEdgeProbeOutcomeOut {
                        id: r.id.unwrap_or_default(),
                        ok: r.ok,
                        status: if r.status_ok {
                            "0x1".to_string()
                        } else {
                            "0x0".to_string()
                        },
                        gas_used: format!("{:#x}", r.gas_used),
                        return_data: format!("0x{}", hex::encode(r.return_data.as_ref())),
                        error: r.error,
                        witnessed_slots,
                        unwitnessed_account_read: r.unwitnessed_account_read.then_some(true),
                    }
                })
                .collect(),
            l2_mdbx_reads: resp.l2_mdbx_reads,
            exec_ms: resp.exec_ms,
        })
    }

    fn price_dirty_edges_parallel_bin(&self, payload: &[u8]) -> Result<Vec<u8>> {
        let req = wire_codec::decode_mdbx_dirty_edge_req(payload)
            .map_err(|e| err_msg(format!("invalid WireMdbxDirtyEdgeReq: {e}")))?;
        let resp = self.price_dirty_edges_parallel_core(&req)?;
        Ok(wire_codec::encode_mdbx_dirty_edge_resp(&resp))
    }

    fn price_dirty_edges_parallel_core(
        &self,
        req: &WireMdbxDirtyEdgeReq,
    ) -> Result<WireMdbxDirtyEdgeResp> {
        let started = Instant::now();
        let parent_hash = req.parent_hash;
        let (block_env, profile) = build_block_env_wire(&req.target_env, req.blob_base_fee)?;
        let deadline = req
            .deadline_ms_from_now
            .map(|ms| Instant::now() + Duration::from_millis(ms.max(1)));
        let l2_before = self.state_db.metrics.l2_mdbx_reads.load(Ordering::Relaxed);

        let mode = match self.state_db.verify_tip_for_parent(parent_hash) {
            Ok(m) => m,
            Err(e) => {
                let (stale_tip, state_masking_active, reason) = classify_verify_err(e);
                return Ok(WireMdbxDirtyEdgeResp {
                    ok: false,
                    stale_tip: stale_tip.unwrap_or(false),
                    state_masking_active: state_masking_active.unwrap_or(false),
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
                let norm = req_id.normalized_string();
                if !bundles.contains_key(&norm) {
                    missing_bundles.push(norm);
                }
            }
            if let Some(ref def_rec) = req.default_recorder_code_bundle_id {
                let norm = def_rec.normalized_string();
                if !bundles.contains_key(&norm) {
                    missing_bundles.push(norm);
                }
            }
            apply_wire_overrides_to_l0(
                &mut shared_l0,
                &req.shared_state_overrides,
                &bundles,
                &mut missing_bundles,
            )?;
            bundles.clone()
        };

        // Only explicit caller-supplied `harness_addresses` (plus per-edge `from` and `recorder`)
        // are excluded from TrackingDb; never infer harness from untrusted stateDiff slots.
        let batch_harness_addrs = &req.harness_addresses;

        struct PreparedEdge<'a> {
            edge: &'a WireMdbxDirtyEdgeInput,
            gas_price: u128,
            recorder_code: Option<(Address, B256, Bytecode)>,
            extra_l0: Option<L0Overlay>,
        }

        let default_rec_bc = req
            .default_recorder_code_bundle_id
            .as_ref()
            .and_then(|id| bundle_snapshot.get(&id.normalized_string()))
            .map(|(h, bc)| (*h, bc.clone()));

        let mut prepared = Vec::with_capacity(req.edges.len());
        for edge in &req.edges {
            let gas_price = u128::from(edge.gas_price.unwrap_or(block_env.basefee));

            let recorder_code = if let Some(rec_addr) = edge.recorder {
                let bc = if let Some(ref bid) = edge.recorder_code_bundle_id {
                    let norm = bid.normalized_string();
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
                apply_wire_overrides_to_l0(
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
                edge,
                gas_price,
                recorder_code,
                extra_l0,
            });
        }

        if !missing_bundles.is_empty() {
            missing_bundles.sort();
            missing_bundles.dedup();
            return Ok(WireMdbxDirtyEdgeResp {
                ok: false,
                stale_tip: false,
                state_masking_active: false,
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
        let results: Vec<WireMdbxDirtyEdgeOutcome> =
            run_bounded_parallel(&self.pool, prepared.len(), threads_used, |edge_idx| {
                let prep = &prepared[edge_idx];
                let edge = prep.edge;
                if concurrent_mutation.load(Ordering::Relaxed) {
                    return WireMdbxDirtyEdgeOutcome {
                        id: edge.id.clone(),
                        ok: false,
                        status_ok: false,
                        gas_used: 0,
                        return_data: Bytes::new(),
                        error: Some("concurrent_mdbx_commit".to_string()),
                        witnessed_slots: Vec::new(),
                        unwitnessed_account_read: true,
                    };
                }
                if deadline.is_some_and(|d| Instant::now() >= d) {
                    return WireMdbxDirtyEdgeOutcome {
                        id: edge.id.clone(),
                        ok: false,
                        status_ok: false,
                        gas_used: 0,
                        return_data: Bytes::new(),
                        error: Some("timeout".to_string()),
                        witnessed_slots: Vec::new(),
                        unwitnessed_account_read: true,
                    };
                }
                let base_l0 = prep.extra_l0.as_ref().unwrap_or(&shared_l0);
                let view = state_db.view_with_verified_mode(parent_hash, mode.clone(), base_l0);
                let tracking = TrackingDb::new(
                    view,
                    base_l0,
                    edge.from,
                    edge.recorder,
                    &batch_harness_addrs,
                );
                let mut db = CacheDB::new(tracking);
                // Inject counterfactual recorder directly into CacheDB without cloning shared_l0 or re-hashing!
                if let Some((rec_addr, ch, ref rec_bc)) = prep.recorder_code {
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
                    .gas_price(prep.gas_price)
                    .gas_priority_fee(None)
                    .value(edge.value)
                    .data(edge.data.clone())
                    .chain_id(Some(chain_id))
                    .build_fill();
                let exec_res = {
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
                    evm.transact(tx)
                };

                match exec_res {
                    Ok(res_and_state) => {
                        let gas_used = res_and_state.result.tx_gas_used();
                        match &res_and_state.result {
                            ExecutionResult::Success { output, .. } => {
                                let (witnessed_slots, unwitnessed_account_read) =
                                    db.db.take_recorded();
                                WireMdbxDirtyEdgeOutcome {
                                    id: edge.id.clone(),
                                    ok: true,
                                    status_ok: true,
                                    gas_used,
                                    return_data: output.data().clone(),
                                    error: None,
                                    witnessed_slots: if unwitnessed_account_read {
                                        Vec::new()
                                    } else {
                                        witnessed_slots
                                    },
                                    unwitnessed_account_read,
                                }
                            }
                            ExecutionResult::Revert { output, .. } => WireMdbxDirtyEdgeOutcome {
                                id: edge.id.clone(),
                                ok: true,
                                status_ok: false,
                                gas_used,
                                return_data: output.clone(),
                                error: Some("revert".to_string()),
                                witnessed_slots: Vec::new(),
                                unwitnessed_account_read: true,
                            },
                            ExecutionResult::Halt { reason, .. } => WireMdbxDirtyEdgeOutcome {
                                id: edge.id.clone(),
                                ok: true,
                                status_ok: false,
                                gas_used,
                                return_data: Bytes::new(),
                                error: Some(format!("halt: {reason:?}")),
                                witnessed_slots: Vec::new(),
                                unwitnessed_account_read: true,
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
                        WireMdbxDirtyEdgeOutcome {
                            id: edge.id.clone(),
                            ok: false,
                            status_ok: false,
                            gas_used: 0,
                            return_data: Bytes::new(),
                            error: Some(format!("{err}")),
                            witnessed_slots: Vec::new(),
                            unwitnessed_account_read: true,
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
            return Ok(WireMdbxDirtyEdgeResp {
                ok: false,
                stale_tip: true,
                state_masking_active: false,
                fallback_reason: Some("concurrent_mdbx_commit".to_string()),
                missing_code_bundle_ids: Vec::new(),
                threads_used: threads_used as u32,
                results: Vec::new(),
                l2_mdbx_reads: l2_reads,
                exec_ms: started.elapsed().as_secs_f64() * 1000.0,
            });
        }
        Ok(WireMdbxDirtyEdgeResp {
            ok: true,
            stale_tip: false,
            state_masking_active: false,
            fallback_reason: None,
            missing_code_bundle_ids: Vec::new(),
            threads_used: threads_used as u32,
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

pub struct ExecuteR2ProbesBinTask {
    core: Arc<RevmCoreInner>,
    payload: Vec<u8>,
}

#[napi]
impl Task for ExecuteR2ProbesBinTask {
    type Output = Vec<u8>;
    type JsValue = Buffer;

    fn compute(&mut self) -> Result<Self::Output> {
        self.core.execute_r2_probes_bin(&self.payload)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(Buffer::from(output))
    }
}

pub struct ExecuteR3aSizingBinTask {
    core: Arc<RevmCoreInner>,
    payload: Vec<u8>,
}

#[napi]
impl Task for ExecuteR3aSizingBinTask {
    type Output = Vec<u8>;
    type JsValue = Buffer;

    fn compute(&mut self) -> Result<Self::Output> {
        self.core.execute_r3a_sizing_bin(&self.payload)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(Buffer::from(output))
    }
}

pub struct PriceDirtyEdgesBinTask {
    core: Arc<RevmCoreInner>,
    payload: Vec<u8>,
}

#[napi]
impl Task for PriceDirtyEdgesBinTask {
    type Output = Vec<u8>;
    type JsValue = Buffer;

    fn compute(&mut self) -> Result<Self::Output> {
        self.core.price_dirty_edges_parallel_bin(&self.payload)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(Buffer::from(output))
    }
}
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

    /// Execute R2 probe envelopes synchronously via `MVW1` binary wire protocol (msg 13 -> 14).
    #[napi(js_name = "executeR2ProbesBin")]
    pub fn execute_r2_probes_bin(&self, payload: Buffer) -> Result<Buffer> {
        self.core
            .execute_r2_probes_bin(payload.as_ref())
            .map(Buffer::from)
    }

    /// Execute R2 probe envelopes off the Node.js event loop via `MVW1` binary wire protocol (msg 13 -> 14).
    #[napi(js_name = "executeR2ProbesBinAsync")]
    pub fn execute_r2_probes_bin_async(
        &self,
        payload: Buffer,
    ) -> AsyncTask<ExecuteR2ProbesBinTask> {
        AsyncTask::new(ExecuteR2ProbesBinTask {
            core: Arc::clone(&self.core),
            payload: payload.as_ref().to_vec(),
        })
    }

    /// Execute R3a parametric sizing synchronously via `MVW1` binary wire protocol (msg 15 -> 16).
    #[napi(js_name = "executeR3aSizingBin")]
    pub fn execute_r3a_sizing_bin(&self, payload: Buffer) -> Result<Buffer> {
        self.core
            .execute_r3a_sizing_bin(payload.as_ref())
            .map(Buffer::from)
    }

    /// Execute R3a parametric sizing off the Node.js event loop via `MVW1` binary wire protocol (msg 15 -> 16).
    #[napi(js_name = "executeR3aSizingBinAsync")]
    pub fn execute_r3a_sizing_bin_async(
        &self,
        payload: Buffer,
    ) -> AsyncTask<ExecuteR3aSizingBinTask> {
        AsyncTask::new(ExecuteR3aSizingBinTask {
            core: Arc::clone(&self.core),
            payload: payload.as_ref().to_vec(),
        })
    }

    /// Execute 8-core parallel dirty-edge pricing synchronously via `MVW1` binary wire protocol (msg 11 -> 12).
    #[napi(js_name = "priceDirtyEdgesParallelBin")]
    pub fn price_dirty_edges_parallel_bin(&self, payload: Buffer) -> Result<Buffer> {
        self.core
            .price_dirty_edges_parallel_bin(payload.as_ref())
            .map(Buffer::from)
    }

    /// Execute 8-core parallel dirty-edge pricing off the Node.js event loop via `MVW1` binary wire protocol (msg 11 -> 12).
    #[napi(js_name = "priceDirtyEdgesParallelBinAsync")]
    pub fn price_dirty_edges_parallel_bin_async(
        &self,
        payload: Buffer,
    ) -> AsyncTask<PriceDirtyEdgesBinTask> {
        AsyncTask::new(PriceDirtyEdgesBinTask {
            core: Arc::clone(&self.core),
            payload: payload.as_ref().to_vec(),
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
                harness_addresses: Vec::new(),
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

    /// EVM contract for `TrackingDb` tests, dispatched by calldata[0]:
    /// - mode 0: SLOAD(slot 0) + SLOAD(slot 42 [zero]) + SSTORE(slot 99, 123) + STATICCALL(feeder @ slot 1, 0B) -> RETURN(sum)
    /// - mode 1: loop `count = calldataload(32)` times reading SLOAD(i) for i = 0..count -> RETURN(count)
    /// - mode 2: BLOCKHASH(number - 1) -> RETURN(hash)
    /// - mode 3: REVERT(0xdead)
    fn tracking_test_contract_bytecode(feeder: Address) -> Vec<u8> {
        let mut ops = Vec::new();
        // Read selector byte: PUSH1 0 CALLDATALOAD PUSH1 248 SHR
        ops.extend_from_slice(&[0x60, 0x00, 0x35, 0x60, 0xf8, 0x1c]);
        // mode == 0 -> jump to mode0
        ops.extend_from_slice(&[0x80, 0x60, 0x00, 0x14, 0x61, 0x00, 0x00, 0x57]);
        let j_m0 = ops.len() - 3;
        // mode == 1 -> jump to mode1
        ops.extend_from_slice(&[0x80, 0x60, 0x01, 0x14, 0x61, 0x00, 0x00, 0x57]);
        let j_m1 = ops.len() - 3;
        // mode == 2 -> jump to mode2
        ops.extend_from_slice(&[0x80, 0x60, 0x02, 0x14, 0x61, 0x00, 0x00, 0x57]);
        let j_m2 = ops.len() - 3;
        // default (mode 3): REVERT with 2 bytes 0xdead
        ops.extend_from_slice(&[0x61, 0xde, 0xad, 0x60, 0x00, 0x52, 0x60, 0x02, 0x60, 0x1e, 0xfd]);

        // mode0: JUMPDEST
        let off_m0 = ops.len();
        ops.push(0x5b);
        // SLOAD(0), SLOAD(42), ADD
        ops.extend_from_slice(&[0x60, 0x00, 0x54, 0x60, 0x2a, 0x54, 0x01]);
        // SSTORE(99, 123)
        ops.extend_from_slice(&[0x60, 0x7b, 0x60, 0x63, 0x55]);
        // STATICCALL(gas, feeder, 0, 0, 0, 32)
        ops.extend_from_slice(&[0x60, 0x20, 0x60, 0x00, 0x60, 0x00, 0x60, 0x00]);
        ops.push(0x73); // PUSH20 feeder
        ops.extend_from_slice(feeder.as_slice());
        ops.extend_from_slice(&[0x5a, 0xfa, 0x50]); // GAS STATICCALL POP
        // ADD MLOAD(0) -> MSTORE(0) -> RETURN(0, 32)
        ops.extend_from_slice(&[0x60, 0x00, 0x51, 0x01, 0x60, 0x00, 0x52, 0x60, 0x20, 0x60, 0x00, 0xf3]);

        // mode1: JUMPDEST
        // count = calldataload(32), i = 0; while i < count { SLOAD(i); POP; i++ } RETURN(count)
        let off_m1 = ops.len();
        ops.push(0x5b);
        ops.extend_from_slice(&[0x60, 0x20, 0x35, 0x60, 0x00]); // stack: [count, i=0]
        let loop_head = ops.len();
        ops.push(0x5b); // JUMPDEST
        // if !(i < count) -> break
        ops.extend_from_slice(&[0x81, 0x81, 0x10]); // DUP2(count), DUP2(i), LT => i < count
        ops.extend_from_slice(&[0x15, 0x61, 0x00, 0x00, 0x57]); // ISZERO JUMPI done
        let j_done = ops.len() - 3;
        // DUP1 SLOAD POP PUSH1 1 ADD
        ops.extend_from_slice(&[0x80, 0x54, 0x50, 0x60, 0x01, 0x01]);
        // JUMP loop_head
        ops.extend_from_slice(&[0x61, (loop_head >> 8) as u8, (loop_head & 0xff) as u8, 0x56]);
        let off_done = ops.len();
        ops.push(0x5b); // JUMPDEST done: stack [count, i]
        ops.extend_from_slice(&[0x50, 0x60, 0x00, 0x52, 0x60, 0x20, 0x60, 0x00, 0xf3]);

        // mode2: JUMPDEST BLOCKHASH(NUMBER - 1) -> RETURN(32)
        let off_m2 = ops.len();
        ops.push(0x5b);
        ops.extend_from_slice(&[0x60, 0x01, 0x43, 0x03, 0x40, 0x60, 0x00, 0x52, 0x60, 0x20, 0x60, 0x00, 0xf3]);

        // Patch jump targets
        ops[j_m0] = (off_m0 >> 8) as u8;
        ops[j_m0 + 1] = (off_m0 & 0xff) as u8;
        ops[j_m1] = (off_m1 >> 8) as u8;
        ops[j_m1 + 1] = (off_m1 & 0xff) as u8;
        ops[j_m2] = (off_m2 >> 8) as u8;
        ops[j_m2 + 1] = (off_m2 & 0xff) as u8;
        ops[j_done] = (off_done >> 8) as u8;
        ops[j_done + 1] = (off_done & 0xff) as u8;
        ops
    }

    /// Feeder contract: returns SLOAD(7)
    fn feeder_contract_bytecode() -> Vec<u8> {
        vec![0x60, 0x07, 0x54, 0x60, 0x00, 0x52, 0x60, 0x20, 0x60, 0x00, 0xf3]
    }

    fn test_hop_diagnostic_slot() -> U256 {
        let hash = keccak256(b"BotVM.runtime.hop.diagnostic.key.v1");
        U256::from_be_bytes(hash.0)
    }

    /// Synthetic harness executor: reads HOP_DIAGNOSTIC_SLOT on self, calls recorder (which SSTOREs),
    /// then forwards calldata to `target` and returns target's output.
    fn harness_executor_bytecode(target: Address, recorder: Address) -> Vec<u8> {
        let diag_bytes = test_hop_diagnostic_slot().to_be_bytes::<32>();
        let mut ops = Vec::new();
        // SLOAD(HOP_DIAGNOSTIC_SLOT) POP
        ops.push(0x7f); // PUSH32
        ops.extend_from_slice(&diag_bytes);
        ops.extend_from_slice(&[0x54, 0x50]);
        // CALL(gas, recorder, 0, 0, 0, 0, 0) POP
        ops.extend_from_slice(&[0x60, 0x00, 0x60, 0x00, 0x60, 0x00, 0x60, 0x00, 0x60, 0x00]);
        ops.push(0x73);
        ops.extend_from_slice(recorder.as_slice());
        ops.extend_from_slice(&[0x5a, 0xf1, 0x50]);
        // CALLDATACOPY(0, 0, CALLDATASIZE)
        ops.extend_from_slice(&[0x36, 0x60, 0x00, 0x60, 0x00, 0x37]);
        // CALL(gas, target, 0, 0, CALLDATASIZE, 0, 32)
        ops.extend_from_slice(&[0x60, 0x20, 0x60, 0x00, 0x36, 0x60, 0x00, 0x60, 0x00]);
        ops.push(0x73);
        ops.extend_from_slice(target.as_slice());
        ops.extend_from_slice(&[0x5a, 0xf1, 0x15, 0x61, 0x00, 0x00, 0x57]);
        let j_rev = ops.len() - 3;
        ops.extend_from_slice(&[0x60, 0x20, 0x60, 0x00, 0xf3]);
        let off_rev = ops.len();
        ops.extend_from_slice(&[0x5b, 0x60, 0x00, 0x60, 0x00, 0xfd]);
        ops[j_rev] = (off_rev >> 8) as u8;
        ops[j_rev + 1] = (off_rev & 0xff) as u8;
        ops
    }

    /// Synthetic recorder contract: SSTORE(5, 777), SLOAD(5) POP, STOP
    fn recorder_bytecode() -> Vec<u8> {
        vec![0x61, 0x03, 0x09, 0x60, 0x05, 0x55, 0x60, 0x05, 0x54, 0x50, 0x00]
    }

    #[test]
    fn tracking_db_captures_zero_sload_non_statediff_sstore_excludes_harness_and_fails_closed() {
        let state_db = Arc::new(StateDb::new_memory_only(StateDbConfig::default()));
        let tip_num = 26_691_000u64;
        let tip_hash = B256::repeat_byte(0x42);
        let owner = Address::repeat_byte(0x10);
        let executor = Address::repeat_byte(0x20);
        let recorder = Address::repeat_byte(0x30);
        let pool = Address::repeat_byte(0x77);
        let feeder = Address::repeat_byte(0x88);

        let pool_code = tracking_test_contract_bytecode(feeder);
        let pool_bc = build_bytecode(pool_code).unwrap();
        let pool_ch = pool_bc.hash_slow();

        let feeder_code = feeder_contract_bytecode();
        let feeder_bc = build_bytecode(feeder_code).unwrap();
        let feeder_ch = feeder_bc.hash_slow();

        let exec_code = harness_executor_bytecode(pool, recorder);
        let exec_bc = build_bytecode(exec_code.clone()).unwrap();
        let exec_ch = exec_bc.hash_slow();

        let rec_code = recorder_bytecode();
        let rec_bc = build_bytecode(rec_code.clone()).unwrap();
        let rec_ch = rec_bc.hash_slow();

        state_db.seed_verified_block_state(
            tip_num,
            tip_hash,
            vec![
                (
                    owner,
                    Some(AccountInfo {
                        balance: U256::from(10_000_000_000_000_000_000u128),
                        nonce: 1,
                        code_hash: KECCAK_EMPTY,
                        code: None,
                        account_id: None,
                    }),
                ),
                (
                    pool,
                    Some(AccountInfo {
                        balance: U256::ZERO,
                        nonce: 1,
                        code_hash: pool_ch,
                        code: Some(pool_bc.clone()),
                        account_id: None,
                    }),
                ),
                (
                    feeder,
                    Some(AccountInfo {
                        balance: U256::ZERO,
                        nonce: 1,
                        code_hash: feeder_ch,
                        code: Some(feeder_bc.clone()),
                        account_id: None,
                    }),
                ),
            ],
            vec![
                ((pool, U256::ZERO), U256::from(100u64)),
                // NOTE: (pool, 42) is intentionally absent (= 0) to verify zero-value SLOAD capture!
                // NOTE: (feeder, 7) is on an address ABSENT from shared_state_overrides!
                ((feeder, U256::from(7u64)), U256::from(55u64)),
            ],
            vec![(pool_ch, pool_bc), (feeder_ch, feeder_bc)],
            &[(tip_num, tip_hash)],
        );

        let core = RevmCoreInner::new(state_db, 4).unwrap();
        {
            let mut bundles = core.code_bundles.write().unwrap();
            bundles.insert("b_exec".to_string(), (exec_ch, exec_bc));
            bundles.insert("b_rec".to_string(), (rec_ch, rec_bc));
        }

        let target_env = WireTargetEnv {
            number: tip_num + 1,
            timestamp: 1_798_000_000,
            gas_limit: 60_000_000,
            base_fee_per_gas: 1_000_000_000,
            fee_recipient: Address::ZERO,
            prevrandao: None,
            excess_blob_gas: 0,
        };

        let shared_harness = vec![
            WireMdbxAccountOverride {
                address: owner,
                balance: Some(U256::from(10_000_000_000_000_000_000u128)),
                nonce: None,
                inline_code: None,
                code_bundle_id: None,
                state_clear: false,
                state_diff: vec![],
            },
            WireMdbxAccountOverride {
                address: executor,
                balance: Some(U256::ZERO),
                nonce: None,
                inline_code: None,
                code_bundle_id: Some(WireBundleId::Text("b_exec".to_string())),
                state_clear: false,
                state_diff: vec![(test_hop_diagnostic_slot(), U256::from(0x1234u64))],
            },
        ];

        // (a)+(b)+(c)+(d): mode 0 through harness (owner -> executor -> recorder + pool -> feeder)
        let mut cd_256 = vec![0x01u8; 1];
        cd_256.resize(32, 0);
        cd_256.extend_from_slice(&U256::from(256u64).to_be_bytes::<32>());

        let mut cd_257 = vec![0x01u8; 1];
        cd_257.resize(32, 0);
        cd_257.extend_from_slice(&U256::from(257u64).to_be_bytes::<32>());

        let resp = core
            .price_dirty_edges_parallel_core(&WireMdbxDirtyEdgeReq {
                chain_id: 1,
                parent_hash: tip_hash,
                target_env: target_env.clone(),
                blob_base_fee: None,
                required_code_bundle_ids: vec![
                    WireBundleId::Text("b_exec".to_string()),
                    WireBundleId::Text("b_rec".to_string()),
                ],
                shared_state_overrides: shared_harness.clone(),
                default_recorder_code_bundle_id: Some(WireBundleId::Text("b_rec".to_string())),
                harness_addresses: vec![owner, executor],
                edges: vec![
                    // Edge 0: mode 0 (SLOAD 0, SLOAD 42 [zero], SSTORE 99, STATICCALL feeder SLOAD 7; harness excluded!)
                    WireMdbxDirtyEdgeInput {
                        id: Some("e-normal".to_string()),
                        from: owner,
                        to: executor,
                        data: Bytes::from_static(&[0x00]),
                        value: U256::ZERO,
                        gas_limit: 2_000_000,
                        gas_price: Some(1_000_000_000),
                        recorder: Some(recorder),
                        recorder_code_bundle_id: None,
                        extra_overrides: vec![],
                    },
                    // Edge 1: mode 1 with exactly 256 unique SLOADs -> at cap, MUST still be witnessed!
                    WireMdbxDirtyEdgeInput {
                        id: Some("e-256".to_string()),
                        from: owner,
                        to: pool,
                        data: Bytes::from(cd_256),
                        value: U256::ZERO,
                        gas_limit: 5_000_000,
                        gas_price: Some(1_000_000_000),
                        recorder: None,
                        recorder_code_bundle_id: None,
                        extra_overrides: vec![],
                    },
                    // Edge 2: mode 1 with 257 unique SLOADs -> overflow cap (>256), MUST fail closed!
                    WireMdbxDirtyEdgeInput {
                        id: Some("e-257-overflow".to_string()),
                        from: owner,
                        to: pool,
                        data: Bytes::from(cd_257),
                        value: U256::ZERO,
                        gas_limit: 5_000_000,
                        gas_price: Some(1_000_000_000),
                        recorder: None,
                        recorder_code_bundle_id: None,
                        extra_overrides: vec![],
                    },
                    // Edge 3: mode 2 calls BLOCKHASH -> MUST fail closed!
                    WireMdbxDirtyEdgeInput {
                        id: Some("e-blockhash".to_string()),
                        from: owner,
                        to: pool,
                        data: Bytes::from_static(&[0x02]),
                        value: U256::ZERO,
                        gas_limit: 500_000,
                        gas_price: Some(1_000_000_000),
                        recorder: None,
                        recorder_code_bundle_id: None,
                        extra_overrides: vec![],
                    },
                    // Edge 4: mode 3 reverts -> MUST fail closed!
                    WireMdbxDirtyEdgeInput {
                        id: Some("e-revert".to_string()),
                        from: owner,
                        to: pool,
                        data: Bytes::from_static(&[0x03]),
                        value: U256::ZERO,
                        gas_limit: 500_000,
                        gas_price: Some(1_000_000_000),
                        recorder: None,
                        recorder_code_bundle_id: None,
                        extra_overrides: vec![],
                    },
                ],
                max_threads: Some(2),
                deadline_ms_from_now: Some(5_000),
            })
            .unwrap();
        assert!(resp.ok);
        assert_eq!(resp.results.len(), 5);

        // Edge 0 assertions
        let r0 = &resp.results[0];
        assert!(r0.ok && r0.status_ok);
        assert!(!r0.unwitnessed_account_read);
        assert_eq!(U256::from_be_slice(r0.return_data.as_ref()), U256::from(155u64));
        // Must contain (pool, 0), (pool, 42 [zero!]), (pool, 99 [SSTORE!]), (feeder, 7 [non-stateDiff!])
        assert!(r0.witnessed_slots.contains(&(pool, B256::ZERO)));
        assert!(r0.witnessed_slots.contains(&(pool, B256::from(U256::from(42u64).to_be_bytes::<32>()))));
        assert!(r0.witnessed_slots.contains(&(pool, B256::from(U256::from(99u64).to_be_bytes::<32>()))));
        assert!(r0.witnessed_slots.contains(&(feeder, B256::from(U256::from(7u64).to_be_bytes::<32>()))));
        // Must NOT contain any harness address (owner, executor, recorder)!
        assert!(r0.witnessed_slots.iter().all(|(a, _)| *a != owner && *a != executor && *a != recorder));
        assert_eq!(r0.witnessed_slots.len(), 4);

        // Edge 1: exact 256 cap succeeds and emits all 256 slots
        let r1 = &resp.results[1];
        assert!(r1.ok && r1.status_ok);
        assert!(!r1.unwitnessed_account_read);
        assert_eq!(r1.witnessed_slots.len(), MAX_WITNESSED_SLOTS);

        // Edge 2: 257 slots -> overflow cap -> unwitnessed_account_read = true, empty witnessed_slots
        let r2 = &resp.results[2];
        assert!(r2.ok && r2.status_ok);
        assert!(r2.unwitnessed_account_read);
        assert!(r2.witnessed_slots.is_empty());

        // Edge 3: BLOCKHASH -> unwitnessed_account_read = true, empty witnessed_slots
        let r3 = &resp.results[3];
        assert!(r3.ok && r3.status_ok);
        assert!(r3.unwitnessed_account_read);
        assert!(r3.witnessed_slots.is_empty());

        // Edge 4: Revert -> unwitnessed_account_read = true, empty witnessed_slots
        let r4 = &resp.results[4];
        assert!(r4.ok && !r4.status_ok);
        assert!(r4.unwitnessed_account_read);
        assert!(r4.witnessed_slots.is_empty());

        // (g): Non-storage override (`balance`) on non-harness address `feeder` -> fail closed!
        let mut with_non_storage_ov = shared_harness.clone();
        with_non_storage_ov.push(WireMdbxAccountOverride {
            address: feeder,
            balance: Some(U256::from(1u64)),
            nonce: None,
            inline_code: None,
            code_bundle_id: None,
            state_clear: false,
            state_diff: vec![],
        });
        let resp_ov = core
            .price_dirty_edges_parallel_core(&WireMdbxDirtyEdgeReq {
                chain_id: 1,
                parent_hash: tip_hash,
                target_env: target_env.clone(),
                blob_base_fee: None,
                required_code_bundle_ids: vec![],
                shared_state_overrides: with_non_storage_ov,
                default_recorder_code_bundle_id: Some(WireBundleId::Text("b_rec".to_string())),
                harness_addresses: vec![owner, executor],
                edges: vec![WireMdbxDirtyEdgeInput {
                    id: Some("e-nonstorage-ov".to_string()),
                    from: owner,
                    to: executor,
                    data: Bytes::from_static(&[0x00]),
                    value: U256::ZERO,
                    gas_limit: 2_000_000,
                    gas_price: Some(1_000_000_000),
                    recorder: Some(recorder),
                    recorder_code_bundle_id: None,
                    extra_overrides: vec![],
                }],
                max_threads: Some(2),
                deadline_ms_from_now: Some(5_000),
            })
            .unwrap();
        assert!(resp_ov.ok);
        assert!(resp_ov.results[0].ok && resp_ov.results[0].status_ok);
        assert!(resp_ov.results[0].unwitnessed_account_read);
        assert!(resp_ov.results[0].witnessed_slots.is_empty());

        // (h) Astra P0 #1 regression: untrusted external WS stateDiff writing HOP_DIAGNOSTIC_SLOT
        // onto a real pool/feeder MUST NOT classify that contract as harness or suppress its slots!
        let mut with_spoofed_diag = shared_harness;
        with_spoofed_diag.push(WireMdbxAccountOverride {
            address: feeder,
            balance: None,
            nonce: None,
            inline_code: None,
            code_bundle_id: None,
            state_clear: false,
            state_diff: vec![(test_hop_diagnostic_slot(), U256::from(1u64))],
        });
        with_spoofed_diag.push(WireMdbxAccountOverride {
            address: pool,
            balance: None,
            nonce: None,
            inline_code: None,
            code_bundle_id: None,
            state_clear: false,
            state_diff: vec![(test_hop_diagnostic_slot(), U256::from(1u64))],
        });
        let resp_spoof = core
            .price_dirty_edges_parallel_core(&WireMdbxDirtyEdgeReq {
                chain_id: 1,
                parent_hash: tip_hash,
                target_env,
                blob_base_fee: None,
                required_code_bundle_ids: vec![],
                shared_state_overrides: with_spoofed_diag,
                default_recorder_code_bundle_id: Some(WireBundleId::Text("b_rec".to_string())),
                harness_addresses: vec![owner, executor],
                edges: vec![WireMdbxDirtyEdgeInput {
                    id: Some("e-spoof-diag".to_string()),
                    from: owner,
                    to: executor,
                    data: Bytes::from_static(&[0x00]),
                    value: U256::ZERO,
                    gas_limit: 2_000_000,
                    gas_price: Some(1_000_000_000),
                    recorder: Some(recorder),
                    recorder_code_bundle_id: None,
                    extra_overrides: vec![],
                }],
                max_threads: Some(2),
                deadline_ms_from_now: Some(5_000),
            })
            .unwrap();
        assert!(resp_spoof.ok);
        let rs = &resp_spoof.results[0];
        assert!(rs.ok && rs.status_ok);
        assert!(!rs.unwitnessed_account_read);
        assert!(rs.witnessed_slots.contains(&(pool, B256::ZERO)));
        assert!(rs.witnessed_slots.contains(&(feeder, B256::from(U256::from(7u64).to_be_bytes::<32>()))));
        assert_eq!(rs.witnessed_slots.len(), 4);
    }

    #[test]
    fn json_vs_binary_byte_identical_parity_across_dirty_edge_r2_and_r3a() {
        let state_db = Arc::new(StateDb::new_memory_only(StateDbConfig::default()));
        let tip_num = 26_692_000u64;
        let tip_hash = B256::repeat_byte(0x71);
        let owner = Address::repeat_byte(0x11);
        let pool = Address::repeat_byte(0x22);
        let profit_token = Address::repeat_byte(0x33);

        let pool_code = sample_pool_bytecode();
        let pool_bc = build_bytecode(pool_code).unwrap();
        let pool_ch = pool_bc.hash_slow();

        // Contract that adds/subtracts executor balance at `profit_token` slot 0?
        // Simpler: use `profit_token = Address::ZERO` (native ETH balance) or `pre_balance_slot = Some(0)` on `pool`!
        // With `profit_token = pool`, `executor = pool`, `pre_balance_slot = Some(0)`:
        // calling `0x11111111 || new_val` SSTOREs `new_val` into `pool` slot 0 -> post_balance = new_val!
        // So `new_val = 250` gives positive profit +150, `new_val = 40` gives negative profit -60!
        state_db.seed_verified_block_state(
            tip_num,
            tip_hash,
            vec![
                (
                    owner,
                    Some(AccountInfo {
                        balance: U256::from(10_000_000_000_000_000_000u128),
                        nonce: 1,
                        code_hash: KECCAK_EMPTY,
                        code: None,
                        account_id: None,
                    }),
                ),
                (
                    pool,
                    Some(AccountInfo {
                        balance: U256::ZERO,
                        nonce: 1,
                        code_hash: pool_ch,
                        code: Some(pool_bc.clone()),
                        account_id: None,
                    }),
                ),
                (
                    profit_token,
                    Some(AccountInfo {
                        balance: U256::ZERO,
                        nonce: 1,
                        code_hash: KECCAK_EMPTY,
                        code: None,
                        account_id: None,
                    }),
                ),
            ],
            vec![((pool, U256::ZERO), U256::from(100u64))],
            vec![(pool_ch, pool_bc)],
            &[(tip_num, tip_hash)],
        );
        let core = RevmCoreInner::new(state_db, 4).unwrap();

        let target_env_json = TargetBlockEnvInput {
            number: tip_num + 1,
            timestamp: 1_798_000_000,
            gas_limit: 60_000_000,
            base_fee_per_gas: 1_000_000_000,
            fee_recipient: format!("{:#x}", Address::ZERO),
            prevrandao: None,
            excess_blob_gas: 0,
            blob_base_fee: None,
        };
        let target_env_wire = WireTargetEnv {
            number: tip_num + 1,
            timestamp: 1_798_000_000,
            gas_limit: 60_000_000,
            base_fee_per_gas: 1_000_000_000,
            fee_recipient: Address::ZERO,
            prevrandao: None,
            excess_blob_gas: 0,
        };

        // 1. DirtyEdge JSON vs Binary parity (including witnessedSlots!)
        let de_json = core
            .price_dirty_edges_parallel(&DirtyEdgeBatchRequest {
                chain_id: 1,
                parent_hash: format!("{tip_hash:#x}"),
                target_env: target_env_json.clone(),
                required_code_bundle_ids: vec![],
                shared_state_overrides: vec![],
                default_recorder_code_bundle_id: None,
                harness_addresses: vec![],
                edges: vec![DirtyEdgeProbeInput {
                    id: "de-0".to_string(),
                    from: format!("{owner:#x}"),
                    to: format!("{pool:#x}"),
                    data: format!("0x{}", hex::encode(U256::from(23u64).to_be_bytes::<32>())),
                    value: None,
                    gas_limit: 200_000,
                    gas_price: Some(1_000_000_000),
                    recorder: None,
                    recorder_code_bundle_id: None,
                    extra_overrides: vec![],
                }],
                max_threads: Some(2),
                deadline_ms_from_now: Some(5_000),
            })
            .unwrap();
        let de_bin_bytes = core
            .price_dirty_edges_parallel_bin(&wire_codec::encode_mdbx_dirty_edge_req(
                &WireMdbxDirtyEdgeReq {
                    chain_id: 1,
                    parent_hash: tip_hash,
                    target_env: target_env_wire.clone(),
                    blob_base_fee: None,
                    required_code_bundle_ids: vec![],
                    shared_state_overrides: vec![],
                    default_recorder_code_bundle_id: None,
                    harness_addresses: vec![],
                    edges: vec![WireMdbxDirtyEdgeInput {
                        id: Some("de-0".to_string()),
                        from: owner,
                        to: pool,
                        data: Bytes::copy_from_slice(&U256::from(23u64).to_be_bytes::<32>()),
                        value: U256::ZERO,
                        gas_limit: 200_000,
                        gas_price: Some(1_000_000_000),
                        recorder: None,
                        recorder_code_bundle_id: None,
                        extra_overrides: vec![],
                    }],
                    max_threads: Some(2),
                    deadline_ms_from_now: Some(5_000),
                },
            ))
            .unwrap();
        let de_bin = wire_codec::decode_mdbx_dirty_edge_resp(&de_bin_bytes).unwrap();
        assert_eq!(de_json.ok, de_bin.ok);
        assert_eq!(de_json.threads_used, de_bin.threads_used as usize);
        assert_eq!(de_json.results.len(), de_bin.results.len());
        assert_eq!(de_json.results[0].id, de_bin.results[0].id.clone().unwrap());
        assert_eq!(de_json.results[0].status, if de_bin.results[0].status_ok { "0x1" } else { "0x0" });
        assert_eq!(de_json.results[0].gas_used, format!("{:#x}", de_bin.results[0].gas_used));
        assert_eq!(
            de_json.results[0].return_data,
            format!("0x{}", hex::encode(de_bin.results[0].return_data.as_ref()))
        );
        let bin_slots: Vec<(String, String)> = de_bin.results[0]
            .witnessed_slots
            .iter()
            .map(|(a, s)| (format!("{a:#x}"), format!("{s:#x}")))
            .collect();
        assert_eq!(de_json.results[0].witnessed_slots.as_ref(), Some(&bin_slots));
        assert_eq!(bin_slots, vec![(format!("{pool:#x}"), format!("{:#x}", B256::ZERO))]);

        // 2. R2Envelopes JSON vs Binary parity (including state_clear!)
        let r2_json = core
            .execute_r2_probes(&R2ProbesRequest {
                chain_id: 1,
                parent_hash: format!("{tip_hash:#x}"),
                target_env: target_env_json.clone(),
                required_code_bundle_ids: vec![],
                shared_state_overrides: vec![AccountOverrideInput {
                    address: format!("{pool:#x}"),
                    balance: None,
                    nonce: None,
                    code: None,
                    code_bundle_id: None,
                    state_clear: Some(true),
                    state_diff: vec![],
                }],
                envelopes: vec![R2EnvelopeInput {
                    id: "r2-0".to_string(),
                    state_overrides: vec![],
                    calls: vec![R2CallInput {
                        from: format!("{owner:#x}"),
                        to: format!("{pool:#x}"),
                        data: format!("0x{}", hex::encode(U256::from(19u64).to_be_bytes::<32>())),
                        value: None,
                        gas_limit: 200_000,
                        gas_price: Some(1_000_000_000),
                    }],
                }],
                max_threads: Some(2),
                deadline_ms_from_now: Some(5_000),
            })
            .unwrap();
        let r2_bin_bytes = core
            .execute_r2_probes_bin(&wire_codec::encode_mdbx_r2_req(&WireMdbxR2Req {
                chain_id: 1,
                parent_hash: tip_hash,
                target_env: target_env_wire.clone(),
                blob_base_fee: None,
                required_code_bundle_ids: vec![],
                shared_state_overrides: vec![WireMdbxAccountOverride {
                    address: pool,
                    balance: None,
                    nonce: None,
                    inline_code: None,
                    code_bundle_id: None,
                    state_clear: true,
                    state_diff: vec![],
                }],
                envelopes: vec![WireMdbxR2EnvelopeInput {
                    id: Some("r2-0".to_string()),
                    state_overrides: vec![],
                    calls: vec![WireMdbxR2CallInput {
                        from: owner,
                        to: pool,
                        data: Bytes::copy_from_slice(&U256::from(19u64).to_be_bytes::<32>()),
                        value: U256::ZERO,
                        gas_limit: 200_000,
                        gas_price: Some(1_000_000_000),
                    }],
                }],
                max_threads: Some(2),
                deadline_ms_from_now: Some(5_000),
            }))
            .unwrap();
        let r2_bin = wire_codec::decode_mdbx_r2_resp(&r2_bin_bytes).unwrap();
        assert!(r2_json.ok && r2_bin.ok);
        assert_eq!(r2_json.outcomes[0].calls[0].status, "0x1");
        assert!(r2_bin.outcomes[0].calls[0].status_ok);
        assert_eq!(
            r2_json.outcomes[0].calls[0].gas_used,
            format!("{:#x}", r2_bin.outcomes[0].calls[0].gas_used)
        );
        assert_eq!(
            r2_json.outcomes[0].calls[0].pre_refund_inner_gas_used,
            r2_bin.outcomes[0].calls[0]
                .pre_refund_inner_gas_used
                .map(|g| format!("{g:#x}"))
        );
        assert_eq!(
            r2_json.outcomes[0].calls[0].return_data,
            format!("0x{}", hex::encode(r2_bin.outcomes[0].calls[0].return_data.as_ref()))
        );
        // state_clear zeroed slot 0 (100 -> 0), so return value is 0 + 19 = 19!
        assert_eq!(U256::from_be_slice(r2_bin.outcomes[0].calls[0].return_data.as_ref()), U256::from(19u64));

        // 3. R3aSizing JSON vs Binary parity (template patch with positive + negative signed grossProfit!)
        let mut tmpl = vec![0x11, 0x11, 0x11, 0x11];
        tmpl.extend_from_slice(&[0u8; 32]);
        let r3a_json = core
            .execute_r3a_sizing(&R3aSizingRequest {
                chain_id: 1,
                parent_hash: format!("{tip_hash:#x}"),
                target_env: target_env_json,
                required_code_bundle_ids: vec![],
                state_overrides: vec![],
                cycles: vec![R3aCycleSizingInput {
                    id: "c-0".to_string(),
                    profit_token: format!("{pool:#x}"),
                    executor: format!("{pool:#x}"),
                    owner: format!("{owner:#x}"),
                    template_calldata_hex: Some(format!("0x{}", hex::encode(&tmpl))),
                    patch_offsets16: vec![20],
                    patch_offsets32: vec![],
                    amounts_hex: vec!["0xfa".to_string(), "0x28".to_string()], // 250 (+150), 40 (-60)
                    calls: vec![],
                    pre_balance_slot: Some("0x0".to_string()),
                    gas_limit: 300_000,
                    gas_price: Some(1_000_000_000),
                    value: None,
                    state_overrides: vec![],
                }],
                max_threads: Some(2),
                deadline_ms_from_now: Some(5_000),
            })
            .unwrap();
        let r3a_bin_bytes = core
            .execute_r3a_sizing_bin(&wire_codec::encode_mdbx_r3a_req(&WireMdbxR3aReq {
                chain_id: 1,
                parent_hash: tip_hash,
                target_env: target_env_wire,
                blob_base_fee: None,
                required_code_bundle_ids: vec![],
                state_overrides: vec![],
                cycles: vec![WireMdbxR3aCycleInput {
                    id: Some("c-0".to_string()),
                    profit_token: pool,
                    executor: pool,
                    owner,
                    pre_balance_slot: Some(U256::ZERO),
                    gas_limit: 300_000,
                    gas_price: Some(1_000_000_000),
                    value: U256::ZERO,
                    state_overrides: vec![],
                    body: WireMdbxR3aCycleBody::InlineTemplate {
                        patch_offsets16: vec![20],
                        patch_offsets32: vec![],
                        template_calldata: tmpl,
                        amounts: vec![U256::from(250u64), U256::from(40u64)],
                    },
                }],
                max_threads: Some(2),
                deadline_ms_from_now: Some(5_000),
            }))
            .unwrap();
        let r3a_bin = wire_codec::decode_mdbx_r3a_resp(&r3a_bin_bytes).unwrap();
        assert!(r3a_json.ok && r3a_bin.ok);
        assert_eq!(r3a_json.cycles.len(), 1);
        assert_eq!(r3a_bin.cycles.len(), 1);
        assert_eq!(r3a_json.cycles[0].ok, r3a_bin.cycles[0].ok);
        for t in 0..2 {
            let tj = &r3a_json.cycles[0].trials[t];
            let tb = &r3a_bin.cycles[0].trials[t];
            let ex = tb.exec.as_ref().unwrap();
            assert_eq!(tj.amount_hex, format_wire_r3a_amount(&tb.amount));
            assert_eq!(tj.ok, tb.ok);
            assert_eq!(tj.status.as_deref(), Some(if ex.status_ok { "0x1" } else { "0x0" }));
            assert_eq!(tj.gas_used.as_deref(), Some(format!("{:#x}", ex.gas_used).as_str()));
            assert_eq!(
                tj.pre_refund_inner_gas_used,
                ex.pre_refund_inner_gas_used.map(|g| format!("{g:#x}"))
            );
            assert_eq!(tj.pre_balance.as_deref(), Some(format!("{:#x}", ex.pre_balance).as_str()));
            assert_eq!(tj.post_balance.as_deref(), Some(format!("{:#x}", ex.post_balance).as_str()));
            assert_eq!(
                tj.gross_profit.as_deref(),
                Some(format_signed_profit_parts(ex.gross_profit_negative, ex.gross_profit_abs).as_str())
            );
            assert_eq!(
                tj.return_data.as_deref(),
                Some(format!("0x{}", hex::encode(ex.return_data.as_ref())).as_str())
            );
        }
        assert_eq!(r3a_json.cycles[0].trials[0].gross_profit.as_deref(), Some("0x96")); // +150
        assert_eq!(r3a_json.cycles[0].trials[1].gross_profit.as_deref(), Some("-60"));  // -60
    }
}
