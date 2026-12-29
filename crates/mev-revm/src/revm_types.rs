//! Pure-Rust typed REVM request/response structs and flag constants (`mev-revm`).
//!
//! Extracted strictly from the pure data-type definitions — ALL N-API MVW1 binary wire
//! encoders/decoders have been physically eliminated in Wave R0-B.

#![allow(dead_code)]

use alloy_primitives::{Address, Bytes, B256, U256};
use serde::{Deserialize, Serialize};

pub const R2_FLAG_SKIP_WITNESS: u8 = 1 << 0;
pub const R2_FLAG_FRAME_DIFF: u8 = 1 << 1;
pub const R2_FLAG_RESET_SESSION: u8 = 1 << 2;
pub const R2_FLAG_HAS_SESSION: u8 = 1 << 3;

pub const R3A_FLAG_FRAME_DIFF: u8 = 1 << 1;
pub const R3A_FLAG_RESET_SESSION: u8 = 1 << 2;
pub const R3A_FLAG_HAS_SESSION: u8 = 1 << 3;

pub const BASE_FLAG_IS_REORG: u8 = 1 << 0;

// Response header flags
pub const R2_RESP_FLAG_STALE_PARENT: u8 = 1 << 0;
pub const R2_RESP_FLAG_NEED_FULL_FRAME: u8 = 1 << 1;

pub const R3A_RESP_FLAG_OK: u8 = 1 << 0;
pub const R3A_RESP_FLAG_STALE_PARENT: u8 = 1 << 1;
pub const R3A_RESP_FLAG_NEED_FULL_FRAME: u8 = 1 << 2;
pub const R3A_RESP_FLAG_HAS_TOP_MISS: u8 = 1 << 3;

pub const PATCH_RESP_FLAG_STALE_PARENT: u8 = 1 << 0;

// AccountOverride field mask
pub const OV_MASK_BALANCE: u8 = 1 << 0;
pub const OV_MASK_NONCE: u8 = 1 << 1;
pub const OV_MASK_INLINE_CODE: u8 = 1 << 2;
pub const OV_MASK_CODE_BUNDLE_ID: u8 = 1 << 3;
pub const OV_MASK_STATE_DIFF: u8 = 1 << 4;
pub const OV_MASK_STATE_CLEAR: u8 = 1 << 5;

// MDBX common request header flags (msgs 11, 13, 15)
pub const MDBX_REQ_FLAG_HAS_BLOB_BASE_FEE: u8 = 1 << 0;
pub const MDBX_REQ_FLAG_HAS_DEFAULT_RECORDER_BUNDLE: u8 = 1 << 1; // msg 11
pub const MDBX_REQ_FLAG_HAS_HARNESS_ADDRS: u8 = 1 << 2; // msg 11
pub const MDBX_REQ_FLAG_HAS_TWO_STAGE: u8 = 1 << 3; // msg 15
pub const MDBX_REQ_FLAG_SKIP_WITNESS: u8 = 1 << 4; // msg 11
// Bit 5 (0x20) stays reserved for backward compatibility with legacy reserved-bit guards.
pub const MDBX_REQ_FLAG_TOUCHED_ACCOUNTS_AWARE: u8 = 1 << 6; // msg 11
pub const MDBX_REQ_FLAG_HAS_DEADLINE: u8 = 1 << 7; // msg 15 (P0-C8: explicit Some(0) vs None)

// MDBX common response header flags (msgs 12, 14, 16)
pub const MDBX_RESP_FLAG_OK: u8 = 1 << 0;
pub const MDBX_RESP_FLAG_STALE_TIP: u8 = 1 << 1;
pub const MDBX_RESP_FLAG_STATE_MASKING_ACTIVE: u8 = 1 << 2;
pub const MDBX_RESP_FLAG_HAS_FALLBACK_REASON: u8 = 1 << 3;

// MDBX DirtyEdge request per-edge flags (msg 11)
pub const DE_EDGE_HAS_VALUE: u8 = 1 << 0;
pub const DE_EDGE_HAS_GAS_PRICE: u8 = 1 << 1;
pub const DE_EDGE_HAS_RECORDER: u8 = 1 << 2;
pub const DE_EDGE_HAS_RECORDER_BUNDLE: u8 = 1 << 3;
pub const DE_EDGE_HAS_EXTRA_OVERRIDES: u8 = 1 << 4;

// MDBX DirtyEdge response per-edge outcome flags (msg 12)
pub const DE_OUT_OK: u8 = 1 << 0;
pub const DE_OUT_STATUS_OK: u8 = 1 << 1;
pub const DE_OUT_HAS_ERROR: u8 = 1 << 2;
pub const DE_OUT_HAS_ID: u8 = 1 << 3;
pub const DE_OUT_HAS_WITNESSED_SLOTS: u8 = 1 << 4;
pub const DE_OUT_UNWITNESSED_ACCOUNT_READ: u8 = 1 << 5;
pub const DE_OUT_HAS_TOUCHED_ACCOUNTS: u8 = 1 << 6;
pub const DE_OUT_REVERT_WITNESS_ELIGIBLE: u8 = 1 << 7;

// MDBX R2 response per-envelope outcome flags (msg 14)
pub const MDBX_R2_ENV_OK: u8 = 1 << 0;
pub const MDBX_R2_ENV_TIMED_OUT: u8 = 1 << 1;
pub const MDBX_R2_ENV_HAS_EVM_ERROR: u8 = 1 << 2;
pub const MDBX_R2_ENV_HAS_ID: u8 = 1 << 3;

// MDBX R3a request cycle body flag extension (msg 15)
pub const MDBX_R3A_CYC_HAS_INLINE_TEMPLATE: u8 = 1 << 4;
pub const MDBX_R3A_CYC_HAS_MAX_AMOUNT_IN: u8 = 1 << 5;
pub const MDBX_R3A_CYC_HAS_MIN_RETURN_OFFSETS32: u8 = 1 << 6;

// MDBX R3a two-stage request config flags (msg 15)
pub const MDBX_R3A_TS_CFG_ENABLED: u8 = 1 << 0;
pub const MDBX_R3A_TS_CFG_HAS_MIN_NET_PROFIT: u8 = 1 << 1;
pub const MDBX_R3A_TS_CFG_HAS_FINE_TOP_K: u8 = 1 << 2;
pub const MDBX_R3A_TS_CFG_HAS_FINE_COUNT: u8 = 1 << 3;

// MDBX R3a response cycle outcome flags (msg 16)
pub const MDBX_R3A_CYC_OUT_OK: u8 = 1 << 0;
pub const MDBX_R3A_CYC_OUT_HAS_ID: u8 = 1 << 1;
pub const MDBX_R3A_CYC_OUT_HAS_TWO_STAGE: u8 = 1 << 2;

// MDBX R3a response two-stage summary flags (msg 16)
pub const MDBX_R3A_TS_OUT_PRUNED_MASK: u8 = 0x03;
pub const MDBX_R3A_TS_OUT_HAS_BEST: u8 = 1 << 2;
pub const MDBX_R3A_TS_OUT_BEST_GROSS_NEG: u8 = 1 << 3;
pub const MDBX_R3A_TS_OUT_HAS_FINE_PROBES: u8 = 1 << 4;
pub const MDBX_R3A_TS_OUT_HAS_X_VERTEX: u8 = 1 << 5;
pub const MDBX_R3A_TS_OUT_HAS_TRIALS_RUN: u8 = 1 << 6;
pub const MAX_R3A_FINE_PROBES: usize = 64;

// MDBX R3a response trial outcome flags (msg 16, u16)
pub const MDBX_R3A_TRIAL_OK: u16 = 1 << 0;
pub const MDBX_R3A_TRIAL_TIMED_OUT: u16 = 1 << 1;
pub const MDBX_R3A_TRIAL_HAS_EVM_ERROR: u16 = 1 << 2;
pub const MDBX_R3A_TRIAL_HAS_EXEC_RESULT: u16 = 1 << 3;
pub const MDBX_R3A_TRIAL_STATUS_OK: u16 = 1 << 4;
pub const MDBX_R3A_TRIAL_GROSS_NEG: u16 = 1 << 5;
pub const MDBX_R3A_TRIAL_HAS_ERROR: u16 = 1 << 6;
pub const MDBX_R3A_TRIAL_HAS_PRE_REFUND: u16 = 1 << 7;
pub const MDBX_R3A_TRIAL_AMOUNT_IS_STR: u16 = 1 << 8;
pub const MDBX_R3A_TRIAL_NOT_RUN: u16 = 1 << 9;

// BaseAccount field mask
pub const BASE_ACC_EXISTS_PRESENT: u8 = 1 << 0;
pub const BASE_ACC_EXISTS_VALUE: u8 = 1 << 1;
pub const BASE_ACC_HAS_BALANCE: u8 = 1 << 2;
pub const BASE_ACC_HAS_NONCE: u8 = 1 << 3;
pub const BASE_ACC_HAS_CODE: u8 = 1 << 4;
pub const BASE_ACC_REUSE_CACHED_CODE: u8 = 1 << 5;

// WireCall kind & flags
pub const CALL_KIND_INLINE: u8 = 0;
pub const CALL_KIND_TEMPLATE: u8 = 1;
pub const CALL_FLAG_HAS_VALUE: u8 = 1 << 0;
pub const CALL_FLAG_HAS_GAS_PRICE: u8 = 1 << 1;
pub const CALL_FLAG_HAS_GAS_LIMIT: u8 = 1 << 2;

// WireEnvelopeOutcome flags
pub const ENV_OUT_OK: u8 = 1 << 0;
pub const ENV_OUT_TIMED_OUT: u8 = 1 << 1;
pub const ENV_OUT_HAS_CACHE_MISS: u8 = 1 << 2;
pub const ENV_OUT_HAS_MISS_ADDR: u8 = 1 << 3;
pub const ENV_OUT_HAS_MISS_SLOT: u8 = 1 << 4;
pub const ENV_OUT_HAS_EVM_ERROR: u8 = 1 << 5;
pub const ENV_OUT_HAS_ID: u8 = 1 << 6;

// WireCallOutcome flags
pub const CALL_OUT_STATUS_OK: u8 = 1 << 0;
pub const CALL_OUT_HAS_PRE_REFUND: u8 = 1 << 1;
pub const CALL_OUT_HAS_ERROR: u8 = 1 << 2;

// R3a cycle flags
pub const R3A_CYC_HAS_PRE_BALANCE_SLOT: u8 = 1 << 0;
pub const R3A_CYC_HAS_GAS_PRICE: u8 = 1 << 1;
pub const R3A_CYC_HAS_VALUE: u8 = 1 << 2;
pub const R3A_CYC_EXPLICIT_CALLS: u8 = 1 << 3;
pub const R3A_CYC_USES_TEMPLATE_ID: u8 = 1 << 4;

// R3a explicit call flags
pub const R3A_EC_HAS_AMOUNT_U256: u8 = 1 << 0;
pub const R3A_EC_HAS_VALUE: u8 = 1 << 1;
pub const R3A_EC_HAS_GAS_LIMIT: u8 = 1 << 2;
pub const R3A_EC_HAS_GAS_PRICE: u8 = 1 << 3;
pub const R3A_EC_HAS_AMOUNT_STR: u8 = 1 << 4;

// R3a cycle outcome flags
pub const R3A_CYC_OUT_OK: u8 = 1 << 0;
pub const R3A_CYC_OUT_HAS_MISS: u8 = 1 << 1;
pub const R3A_CYC_OUT_HAS_MISS_ADDR: u8 = 1 << 2;
pub const R3A_CYC_OUT_HAS_MISS_SLOT: u8 = 1 << 3;

// R3a trial outcome flags (u16)
pub const R3A_TRIAL_OK: u16 = 1 << 0;
pub const R3A_TRIAL_TIMED_OUT: u16 = 1 << 1;
pub const R3A_TRIAL_HAS_CACHE_MISS: u16 = 1 << 2;
pub const R3A_TRIAL_HAS_MISS_ADDR: u16 = 1 << 3;
pub const R3A_TRIAL_HAS_MISS_SLOT: u16 = 1 << 4;
pub const R3A_TRIAL_HAS_EVM_ERROR: u16 = 1 << 5;
pub const R3A_TRIAL_HAS_EXEC_RESULT: u16 = 1 << 6;
pub const R3A_TRIAL_STATUS_OK: u16 = 1 << 7;
pub const R3A_TRIAL_GROSS_NEG: u16 = 1 << 8;
pub const R3A_TRIAL_HAS_ERROR: u16 = 1 << 9;
pub const R3A_TRIAL_HAS_PRE_REFUND: u16 = 1 << 10;
pub const R3A_TRIAL_AMOUNT_IS_STR: u16 = 1 << 11;

// MissKind tags
pub const MISS_KIND_NONE: u8 = 0;
pub const MISS_KIND_ACCOUNT: u8 = 1;
pub const MISS_KIND_CODE: u8 = 2;
pub const MISS_KIND_STORAGE: u8 = 3;
pub const MISS_KIND_BLOCK_HASH: u8 = 4;

// SpecId tags
pub const SPEC_TAG_NONE: u8 = 0;
pub const SPEC_TAG_PRAGUE: u8 = 1;
pub const SPEC_TAG_OSAKA: u8 = 2;

// CodeBundleId tags
pub const BUNDLE_ID_TAG_B256: u8 = 0;
pub const BUNDLE_ID_TAG_STR: u8 = 1;

// Safety caps
pub const MAX_WIRE_BYTES: usize = 64 * 1024 * 1024;
pub const MAX_COUNT: usize = 65_536;
pub const MAX_CODE_BYTES: usize = 4 * 1024 * 1024;
pub const MAX_CALLDATA_BYTES: usize = 4 * 1024 * 1024;
pub const MAX_STRING_BYTES: usize = 65_536;
pub const MAX_WITNESSED_SLOTS: usize = 256;
pub const MAX_TOUCHED_ACCOUNTS: usize = 256;



#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WireTargetEnv {
    pub number: u64,
    pub timestamp: u64,
    pub gas_limit: u64,
    pub base_fee_per_gas: u64,
    pub fee_recipient: Address,
    pub prevrandao: Option<B256>,
    pub excess_blob_gas: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WireBundleId {
    Hash(B256),
    Text(String),
}

impl WireBundleId {
    #[inline]
    pub fn normalized_string(&self) -> String {
        match self {
            Self::Hash(h) => format!("{h:#x}"),
            Self::Text(s) => s.trim().to_ascii_lowercase(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WireAccountOverride {
    pub address: Address,
    pub balance: Option<U256>,
    pub nonce: Option<u64>,
    pub inline_code: Option<Vec<u8>>,
    pub code_bundle_id: Option<WireBundleId>,
    pub state_diff: Vec<(U256, U256)>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WireFrameDiff {
    pub removed_addrs: Vec<Address>,
    pub removed_slots: Vec<(Address, U256)>,
    pub upserted_overrides: Vec<WireAccountOverride>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WireSharedOverrides {
    Full(Vec<WireAccountOverride>),
    Diff(WireFrameDiff),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WireCall {
    Inline {
        from: Address,
        to: Address,
        value: U256,
        gas_limit: u64,
        gas_price: Option<u64>,
        data: Bytes,
    },
    Template {
        template_id: u32,
        value_override: Option<U256>,
        gas_limit_override: Option<u64>,
        gas_price: Option<u64>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WireEnvelope {
    pub id: Option<String>,
    pub local_overrides: Vec<WireAccountOverride>,
    pub calls: Vec<WireCall>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WireRunR2Req {
    pub flags: u8,
    pub chain_id: u64,
    pub parent_hash: B256,
    pub target_env: WireTargetEnv,
    pub session_id: u32,
    pub frame_seq: u64,
    pub max_threads: Option<usize>,
    pub deadline_ms_from_now: Option<u64>,
    pub required_code_bundle_ids: Vec<WireBundleId>,
    pub shared_overrides: WireSharedOverrides,
    pub envelopes: Vec<WireEnvelope>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WireCallOutcome {
    pub status_ok: bool,
    pub gas_used: u64,
    pub pre_refund_inner_gas_used: Option<u64>,
    pub return_data: Bytes,
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WireMissInfo {
    pub kind: u8,
    pub message: String,
    pub address: Option<Address>,
    pub slot: Option<U256>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WireEnvelopeOutcome {
    pub id: Option<String>,
    pub ok: bool,
    pub timed_out: bool,
    pub miss: Option<WireMissInfo>,
    pub evm_error: Option<String>,
    pub calls: Vec<WireCallOutcome>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct WireRunR2Resp {
    pub flags: u8,
    pub spec_tag: u8,
    pub parent_hash: B256,
    pub witness_hits: u32,
    pub witness_misses: u32,
    pub exec_ms: f64,
    pub missing_code_bundle_ids: Vec<String>,
    pub outcomes: Vec<WireEnvelopeOutcome>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WireProbeTemplateDef {
    pub from: Address,
    pub to: Address,
    pub value: U256,
    pub default_gas_limit: u64,
    pub data: Bytes,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WireR3aTemplateDef {
    pub patch_offsets16: Vec<u32>,
    pub patch_offsets32: Vec<u32>,
    pub template_calldata: Vec<u8>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum WireR3aAmount {
    U256(U256),
    Text(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WireR3aExplicitCall {
    pub amount: Option<WireR3aAmount>,
    pub value: Option<U256>,
    pub gas_limit: Option<u64>,
    pub gas_price: Option<u64>,
    pub data: Bytes,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WireR3aCycleBody {
    TemplateId {
        template_id: u32,
        amounts: Vec<U256>,
    },
    InlineTemplate {
        patch_offsets16: Vec<u32>,
        patch_offsets32: Vec<u32>,
        template_calldata: Vec<u8>,
        amounts: Vec<U256>,
    },
    ExplicitCalls(Vec<WireR3aExplicitCall>),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WireR3aCycleInput {
    pub id: String,
    pub profit_token: Address,
    pub executor: Address,
    pub owner: Address,
    pub pre_balance_slot: Option<U256>,
    pub gas_limit: u64,
    pub gas_price: Option<u64>,
    pub value: U256,
    pub local_overrides: Vec<WireAccountOverride>,
    pub body: WireR3aCycleBody,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WireRunR3aReq {
    pub flags: u8,
    pub chain_id: u64,
    pub parent_hash: B256,
    pub target_env: WireTargetEnv,
    pub session_id: u32,
    pub frame_seq: u64,
    pub max_threads: Option<usize>,
    pub deadline_ms_from_now: Option<u64>,
    pub required_code_bundle_ids: Vec<WireBundleId>,
    pub shared_overrides: WireSharedOverrides,
    pub cycles: Vec<WireR3aCycleInput>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WireR3aExecFields {
    pub status_ok: bool,
    pub gas_used: u64,
    pub pre_refund_inner_gas_used: Option<u64>,
    pub pre_balance: U256,
    pub post_balance: U256,
    pub gross_profit_negative: bool,
    pub gross_profit_abs: U256,
    pub return_data: Bytes,
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WireR3aTrialOutcome {
    pub amount: WireR3aAmount,
    pub ok: bool,
    pub timed_out: bool,
    pub miss: Option<WireMissInfo>,
    pub evm_error: Option<String>,
    pub exec: Option<WireR3aExecFields>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WireR3aCycleOutcome {
    pub ok: bool,
    pub miss: Option<WireMissInfo>,
    pub trials: Vec<WireR3aTrialOutcome>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct WireRunR3aResp {
    pub flags: u8,
    pub spec_tag: u8,
    pub parent_hash: B256,
    pub exec_ms: f64,
    pub missing_code_bundle_ids: Vec<String>,
    pub top_miss: Option<WireMissInfo>,
    pub cycles: Vec<WireR3aCycleOutcome>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WireBaseAccount {
    pub address: Address,
    pub exists: Option<bool>,
    pub balance: Option<U256>,
    pub nonce: Option<u64>,
    pub code: Option<Vec<u8>>,
    pub reuse_cached_code: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WireCodeBundle {
    pub id: WireBundleId,
    pub code: Vec<u8>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WireApplyBaseBlockReq {
    pub is_reorg: bool,
    pub chain_id: u64,
    pub parent_hash: B256,
    pub target_env: WireTargetEnv,
    pub code_bundles: Vec<WireCodeBundle>,
    pub base_accounts: Vec<WireBaseAccount>,
    pub base_storage: Vec<(Address, U256, U256)>,
    pub base_block_hashes: Vec<(u64, B256)>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WireApplyBaseBlockResp {
    pub spec_tag: u8,
    pub parent_hash: B256,
    pub applied_accounts: u32,
    pub applied_storage: u32,
    pub known_code_bundle_ids: Vec<String>,
    pub cached_code_addresses: Vec<Address>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WireMergeLearnedPatchReq {
    pub parent_hash: B256,
    pub accounts: Vec<WireBaseAccount>,
    pub storage: Vec<(Address, U256, U256)>,
    pub block_hashes: Vec<(u64, B256)>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WireMergeLearnedPatchResp {
    pub stale_parent: bool,
    pub parent_hash: B256,
    pub applied_accounts: u32,
    pub applied_storage: u32,
    pub cached_code_addresses: Vec<Address>,
}

// ---------------------------------------------------------------------------
// Internal Read / Write Helpers

// ---------------------------------------------------------------------------
// Phase 2 MdbxRevmEngine Binary Wire Types & Codecs (Message Types 11..16)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WireMdbxAccountOverride {
    pub address: Address,
    pub balance: Option<U256>,
    pub nonce: Option<u64>,
    pub inline_code: Option<Vec<u8>>,
    pub code_bundle_id: Option<WireBundleId>,
    pub state_clear: bool,
    pub state_diff: Vec<(U256, U256)>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WireMdbxDirtyEdgeInput {
    pub id: Option<String>,
    pub from: Address,
    pub to: Address,
    pub data: Bytes,
    pub value: U256,
    pub gas_limit: u64,
    pub gas_price: Option<u64>,
    pub recorder: Option<Address>,
    pub recorder_code_bundle_id: Option<WireBundleId>,
    pub extra_overrides: Vec<WireMdbxAccountOverride>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WireMdbxDirtyEdgeReq {
    pub chain_id: u64,
    pub parent_hash: B256,
    pub target_env: WireTargetEnv,
    pub blob_base_fee: Option<u128>,
    pub required_code_bundle_ids: Vec<WireBundleId>,
    pub shared_state_overrides: Vec<WireMdbxAccountOverride>,
    pub default_recorder_code_bundle_id: Option<WireBundleId>,
    pub harness_addresses: Vec<Address>,
    pub edges: Vec<WireMdbxDirtyEdgeInput>,
    pub max_threads: Option<usize>,
    pub deadline_ms_from_now: Option<u64>,
    pub skip_witness: bool,
    pub touched_accounts_aware: bool,
}

impl WireMdbxDirtyEdgeReq {
    /// Returns the default [`crate::compute_pool::FlatExecHint`] for this dirty-edge batch:
    /// `BackgroundBulk` (`BulkMaintenance`) when `skip_witness == true`, else `HighPriority` (`R2`).
    #[inline]
    pub const fn default_flat_exec_hint(&self) -> crate::compute_pool::FlatExecHint {
        if self.skip_witness {
            crate::compute_pool::FlatExecHint::bulk()
        } else {
            crate::compute_pool::FlatExecHint::r2()
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WireMdbxDirtyEdgeOutcome {
    pub id: Option<String>,
    pub ok: bool,
    pub status_ok: bool,
    pub gas_used: u64,
    pub return_data: Bytes,
    pub error: Option<String>,
    pub witnessed_slots: Vec<(Address, B256)>,
    pub touched_accounts: Vec<Address>,
    pub unwitnessed_account_read: bool,
    pub revert_witness_eligible: bool,
    #[serde(default)]
    pub env_sensitive_code_touched: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct WireMdbxDirtyEdgeResp {
    pub ok: bool,
    pub stale_tip: bool,
    pub state_masking_active: bool,
    pub fallback_reason: Option<String>,
    pub missing_code_bundle_ids: Vec<String>,
    pub threads_used: u32,
    pub results: Vec<WireMdbxDirtyEdgeOutcome>,
    pub l2_mdbx_reads: u64,
    pub exec_ms: f64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WireMdbxR2CallInput {
    pub from: Address,
    pub to: Address,
    pub data: Bytes,
    pub value: U256,
    pub gas_limit: u64,
    pub gas_price: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WireMdbxR2EnvelopeInput {
    pub id: Option<String>,
    pub state_overrides: Vec<WireMdbxAccountOverride>,
    pub calls: Vec<WireMdbxR2CallInput>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WireMdbxR2Req {
    pub chain_id: u64,
    pub parent_hash: B256,
    pub target_env: WireTargetEnv,
    pub blob_base_fee: Option<u128>,
    pub required_code_bundle_ids: Vec<WireBundleId>,
    pub shared_state_overrides: Vec<WireMdbxAccountOverride>,
    pub envelopes: Vec<WireMdbxR2EnvelopeInput>,
    pub max_threads: Option<usize>,
    pub deadline_ms_from_now: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WireMdbxR2EnvelopeOutcome {
    pub id: Option<String>,
    pub ok: bool,
    pub timed_out: bool,
    pub evm_error: Option<String>,
    pub calls: Vec<WireCallOutcome>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct WireMdbxR2Resp {
    pub ok: bool,
    pub stale_tip: bool,
    pub state_masking_active: bool,
    pub fallback_reason: Option<String>,
    pub missing_code_bundle_ids: Vec<String>,
    pub outcomes: Vec<WireMdbxR2EnvelopeOutcome>,
    pub l2_mdbx_reads: u64,
    pub exec_ms: f64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WireMdbxR3aTwoStageConfig {
    pub enabled: bool,
    pub weth_address: Address,
    pub min_net_profit_wei: Option<U256>,
    pub fine_top_k: Option<u16>,
    pub fine_count: Option<u16>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[repr(u8)]
pub enum WireMdbxR3aPrunedStage {
    StageA = 1,
    StageBEv = 2,
    StageBTopk = 3,
}

impl WireMdbxR3aPrunedStage {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::StageA => "stage_a",
            Self::StageBEv => "stage_b_ev",
            Self::StageBTopk => "stage_b_topk",
        }
    }

    pub fn from_tag(tag: u8) -> Option<Self> {
        match tag {
            1 => Some(Self::StageA),
            2 => Some(Self::StageBEv),
            3 => Some(Self::StageBTopk),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WireMdbxR3aBestSummary {
    pub best_amount: U256,
    pub best_gross_negative: bool,
    pub best_gross_abs: U256,
    pub best_gas_used: u64,
    pub best_pre_balance: U256,
    pub best_post_balance: U256,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct WireMdbxR3aTwoStageSummary {
    pub pruned_stage: Option<WireMdbxR3aPrunedStage>,
    pub best: Option<WireMdbxR3aBestSummary>,
    pub fine_probes: Vec<U256>,
    pub x_vertex: Option<U256>,
    pub trials_run: Option<u32>,
}

impl WireMdbxR3aTwoStageSummary {
    pub fn is_non_empty(&self) -> bool {
        self.pruned_stage.is_some()
            || self.best.is_some()
            || !self.fine_probes.is_empty()
            || self.x_vertex.is_some()
            || self.trials_run.is_some()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WireMdbxR3aCycleBody {
    Empty,
    ExplicitCalls(Vec<WireR3aExplicitCall>),
    InlineTemplate {
        patch_offsets16: Vec<u32>,
        patch_offsets32: Vec<u32>,
        min_return_offsets32: Vec<u32>,
        template_calldata: Vec<u8>,
        amounts: Vec<U256>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WireMdbxR3aCycleInput {
    pub id: Option<String>,
    pub profit_token: Address,
    pub executor: Address,
    pub owner: Address,
    pub pre_balance_slot: Option<U256>,
    pub gas_limit: u64,
    pub gas_price: Option<u64>,
    pub value: U256,
    pub max_amount_in: Option<U256>,
    pub state_overrides: Vec<WireMdbxAccountOverride>,
    /// In-memory-only conflict resource keys for lossless conflict-aware R3a fine selection.
    /// Intentionally NOT serialized in binary MSG 15 (preserves 100% wire compatibility).
    pub conflict_resources: Vec<String>,
    /// Optional per-cycle override controlling whether Stage 1 coarse sizing scans the full
    /// coarse grid without early-stopping after a revert/non-positive dip (`P0-01` exact C10
    /// 4-chunk parity under flat batching). When `None`, defaults to `req.cycles.len() <= 2`.
    pub run_full_coarse_grid: Option<bool>,
    pub body: WireMdbxR3aCycleBody,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WireMdbxR3aReq {
    pub chain_id: u64,
    pub parent_hash: B256,
    pub target_env: WireTargetEnv,
    pub blob_base_fee: Option<u128>,
    pub required_code_bundle_ids: Vec<WireBundleId>,
    pub state_overrides: Vec<WireMdbxAccountOverride>,
    pub cycles: Vec<WireMdbxR3aCycleInput>,
    pub max_threads: Option<usize>,
    pub deadline_ms_from_now: Option<u64>,
    pub two_stage: Option<WireMdbxR3aTwoStageConfig>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WireMdbxR3aTrialOutcome {
    pub amount: WireR3aAmount,
    pub ok: bool,
    pub timed_out: bool,
    pub not_run: bool,
    pub evm_error: Option<String>,
    pub exec: Option<WireR3aExecFields>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WireMdbxR3aCycleOutcome {
    pub id: Option<String>,
    pub ok: bool,
    pub trials: Vec<WireMdbxR3aTrialOutcome>,
    pub two_stage: Option<WireMdbxR3aTwoStageSummary>,
}

#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
pub struct WireMdbxR3aResp {
    pub ok: bool,
    pub stale_tip: bool,
    pub state_masking_active: bool,
    pub cancelled: bool,
    pub fallback_reason: Option<String>,
    pub missing_code_bundle_ids: Vec<String>,
    pub cycles: Vec<WireMdbxR3aCycleOutcome>,
    pub l2_mdbx_reads: u64,
    pub exec_ms: f64,
    /// Exact number of R3a EVM trials executed prior to cancellation/preemption (`C12.3A`).
    #[serde(default)]
    pub executed_trials_before_cancel: u32,
    /// Cumulative worker thread CPU microseconds (`CLOCK_THREAD_CPUTIME_ID`) before cancel was first observed (`C12.3A`).
    #[serde(default)]
    pub pre_cancel_cpu_us: u64,
    /// Cumulative worker thread CPU microseconds (`CLOCK_THREAD_CPUTIME_ID`) spent in teardown/cleanup after cancel was observed (`C12.3A`).
    #[serde(default)]
    pub post_cancel_cpu_us: u64,
}

/// Exact native ETH balances of `(owner, executor)` captured directly from a single final-tx
/// REVM execution (pre-tx via `read_db.basic_ref` honoring `L0Overlay`, post-tx via
/// `res_and_state.state` before `db.commit`), eliminating duplicate REVM verification runs (Item #5).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct WireEthBalanceSnapshot {
    pub pre_owner_eth: U256,
    pub post_owner_eth: U256,
    pub pre_exec_eth: U256,
    pub post_exec_eth: U256,
}

/// Fused single-execution final-tx verification response carrying both `WireMdbxR3aResp` and the
/// exact `(owner, executor)` pre/post native ETH balances from that same REVM execution (Item #5).
#[derive(Debug, Clone, PartialEq)]
pub struct WireFinalTxVerifyResp {
    pub r3a: WireMdbxR3aResp,
    pub eth_balances: Option<WireEthBalanceSnapshot>,
}

// ---------------------------------------------------------------------------
// Stage 2 R1 In-Process Victim Transaction Simulation Types
// ---------------------------------------------------------------------------

/// Optional pre-decoded victim transaction call input for MEV-Share / simulated hints
/// where a signed EIP-2718 raw RLP payload is not available.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WireVictimCallInput {
    pub from: Address,
    pub to: Option<Address>,
    pub data: Bytes,
    pub value: U256,
    pub gas_limit: u64,
    pub gas_price: Option<u128>,
    pub nonce: Option<u64>,
}

/// Request for in-process R1 victim transaction simulation (`RevmCoreInner::simulate_victim_tx_inproc`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WireVictimTxSimReq {
    pub chain_id: u64,
    pub parent_hash: B256,
    pub target_env: WireTargetEnv,
    pub blob_base_fee: Option<u128>,
    /// Signed EIP-2718 (legacy, EIP-2930, EIP-1559, EIP-4844, EIP-7702) raw RLP transaction bytes.
    /// When non-empty, decoded & sender-recovered via RLP + secp256k1; when empty, `call_input`
    /// is executed as the pre-decoded fallback.
    pub raw_tx: Bytes,
    /// Optional pre-decoded call input fallback when `raw_tx` is empty (MEV-Share / simulated hints).
    pub call_input: Option<WireVictimCallInput>,
    pub base_overrides: Vec<WireMdbxAccountOverride>,
    /// Optional R-29 `HOT_POOL` admission tier enforced via `shared_hot_pool_dispatcher()`.
    pub enforce_hot_pool_tier: Option<mev_contracts::HotPoolTier>,
}

impl WireVictimTxSimReq {
    /// Maps optional R-29 `enforce_hot_pool_tier` into the canonical 5-tier
    /// [`mev_contracts::ComputePriorityTier`] (`BestEffort` vs `HighPriority`).
    #[inline]
    pub const fn compute_priority_tier(&self) -> mev_contracts::ComputePriorityTier {
        match self.enforce_hot_pool_tier {
            Some(mev_contracts::HotPoolTier::BestEffortMempool) => {
                mev_contracts::ComputePriorityTier::BestEffort
            }
            Some(mev_contracts::HotPoolTier::HighPriority) | None => {
                mev_contracts::ComputePriorityTier::HighPriority
            }
        }
    }

    /// Returns the default [`crate::compute_pool::FlatExecHint`] for this R1 victim simulation.
    #[inline]
    pub const fn default_flat_exec_hint(&self) -> crate::compute_pool::FlatExecHint {
        crate::compute_pool::FlatExecHint::r1().with_tier(self.compute_priority_tier())
    }
}

/// Emitted EVM log captured from in-process R1 victim transaction simulation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WireVictimTxLog {
    pub address: Address,
    pub topics: Vec<B256>,
    pub data: Bytes,
}

/// Provenance & EVM transaction validation level for R1 victim simulation (`P0-07`).
///
/// Prevents callers from ever confusing a relaxed pre-decoded `SimulatedCall` with a
/// cryptographically recovered, strictly EVM-validated `SignedRawTx`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WireVictimSimKind {
    /// Full signed EIP-2718 raw RLP transaction recovered via secp256k1 and validated with
    /// full real EVM transaction checks (nonce, balance, basefee, block gas limit, EIP-3607).
    SignedRawTx,
    /// Pre-decoded `WireVictimCallInput` simulated call (not a signed EIP-2718 raw tx).
    SimulatedCall,
}

/// Result of in-process R1 victim transaction simulation (`RevmCoreInner::simulate_victim_tx_inproc`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WireVictimTxSimOutcome {
    pub ok: bool,
    pub status: bool,
    pub reverted: bool,
    pub gas_used: u64,
    pub revert_reason: Option<String>,
    pub state_diff: crate::exec_facts::CanonicalStateDiff,
    pub touched_addresses: Vec<Address>,
    pub logs: Vec<WireVictimTxLog>,
    pub tx_hash: B256,
    pub sim_kind: WireVictimSimKind,
    pub strict_tx_validation: bool,
}

