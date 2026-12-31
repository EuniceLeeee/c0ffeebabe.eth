//! Stage 2B.2 — R2 Probe Execution, Witness/Reject Cache, `ExecFact`, `BatchProbe` Compiler,
//! & Strict R2/R3a Override Separation
//! (R-04, R-05, R-06, R-11, R-12, R-23, R-26, R-29).
//!
//! Enforces:
//! - R2 probes execute strictly on `HOT_POOL` (`HotPoolTier::HighPriority`, R-29) via `mev-revm`;
//! - Witness cache hits preserve complete `touched_accounts` (R-06);
//! - `ZeroOut`, `Halt`, `TimedOut`, `NotRun`, and `InfraError` **NEVER** enter `R2SimRejectCache`
//!   or negative witness cache (R-05); `TimedOut` always takes precedence over `NotRun`;
//! - Strict separation of `base_r2_overrides` (BatchProbe owner harness + recorder bytecode) vs
//!   `base_r3a_overrides` (real EOA zero-code on `owner` + real executor bytecode) (R-12);
//! - `stale_tip:` errors (or superseded block context) classify as `preempted / deadline_or_aborted`,
//!   **NEVER** `r2_infra_error` (R-23);
//! - Canonical Bombora/Titan builder coinbase resolution (R-11) aligned with `dep_digest` (R-04);
//! - Pure-Rust `StartupPrefixBatchProbe` (`0xba7c0000`) EVM harness compiler integrating with
//!   `mev-selector-vm` (`CompiledSelectorProgramRuntime`).

#![forbid(unsafe_code)]

use std::borrow::Borrow;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, RwLock};

use alloy_primitives::{keccak256, Address, Bytes, B256, U256};
use indexmap::IndexMap;
use mev_contracts::{
    ComputePriorityTier, FeeRecipientSpec, FrameEdgeOwnership, HotInternalAccountOverrideWire,
    HotPoolTier, ProbeProtocol, PropAmmR2ProbeSpec, RecordedR2QuoteFact, RecordedR2QuoteSource,
    RuntimeClock, StreamFrameSnapshot, DEFAULT_BOMBORA_FEE_RECIPIENT, DEFAULT_STREAM_WEIGHT,
    DEFAULT_TITAN_FEE_RECIPIENT,
};
use mev_graph_enum::deadline_grid_abi::{decode_solidity_revert_bytes, SolidityRevertDecoded};
use mev_graph_enum::econ_rules::EdgeQuote;
use mev_revm::exec_facts::{
    build_slot_read_witness, compute_r2_dep_digest, decode_prefixed_hex_strict,
    dispatch_probe_return, parse_address_strict, parse_b256_strict, parse_probe_spec,
    BatchProbeOutcome, CanonicalStateDiff, ExecFact, NativePropAmmOverlayStore,
    NativeWitnessQuoteCache, R2DepDigestInput, R2SimRejectCache, RawProbeSpecInput, SimRejectKey,
    StateDiffAccountOverride, ValidatedProbeSpec, WitnessCacheEpochToken, WitnessCachedEdgeStatus,
    BATCH_PROBE_MAGIC, DEFAULT_STARTUP_BATCH_ITEM_GAS_CAP,
};
use mev_revm::revm_core::{
    hot_pool_threads, try_acquire_hot_pool_permit, DirtyEdgeDetailedOutcome, RevmCoreInner,
};
use mev_revm::revm_types::{
    WireBundleId, WireMdbxAccountOverride, WireMdbxDirtyEdgeInput, WireMdbxDirtyEdgeReq,
    WireTargetEnv,
};
use mev_selector_vm::declarative_execution::{
    fast_balance_of_calldata, hex_to_bytes_strict, runtime_program_script,
    with_runtime_hop_context, DeclarativeExecutionOptions, RuntimeAmountProgram,
    RuntimeCallOptions, RuntimeMathOp,
};
use mev_selector_vm::declarative_values::DeclVal;
use mev_selector_vm::definition::SelectorNativeCatalog;
use mev_selector_vm::runtime::{
    order_execution_programs_for_trial, CompiledSelectorProgramRuntime,
};
use num_bigint::BigInt;

use crate::flight_recorder::StallCode;
use crate::ready::WETH_ADDRESS;

/// `StartupPrefixBatchProbe` `runBatch` selector (`0xba7c0000`).
pub const BATCH_PROBE_RUN_BATCH_SELECTOR: [u8; 4] = [0xba, 0x7c, 0x00, 0x00];

/// `BotVM::execute(bytes)` selector (`0x09c5eabe`).
pub const BOTVM_EXECUTE_SELECTOR: [u8; 4] = [0x09, 0xc5, 0xea, 0xbe];

/// BotVM v5 runtime hop diagnostic key storage slot:
/// `keccak256("BotVM.runtime.hop.diagnostic.key.v1")` (matches `729c7db1:backrun-victim-runtime.ts:862`).
#[inline]
pub fn hop_diagnostic_slot() -> B256 {
    keccak256(b"BotVM.runtime.hop.diagnostic.key.v1")
}

/// Generates one cryptographically random non-zero 32-byte diagnostic key per process for
/// authenticated BotVM v5 `RuntimeHopFailed` negative witness caching (OS CSPRNG via `uuid::Uuid::new_v4()`,
/// mixed with `keccak256` for full uniform 256-bit entropy with zero new dependencies).
pub fn generate_probe_diagnostic_key() -> B256 {
    loop {
        let mut entropy = [0u8; 32];
        entropy[0..16].copy_from_slice(uuid::Uuid::new_v4().as_bytes());
        entropy[16..32].copy_from_slice(uuid::Uuid::new_v4().as_bytes());
        let key = keccak256(entropy);
        if key != B256::ZERO {
            return key;
        }
    }
}

/// WETH `deposit()` selector (`0xd0e30db0`).
const WETH_DEPOSIT_SELECTOR: [u8; 4] = [0xd0, 0xe3, 0x0d, 0xb0];

/// `StartupPrefixRecorder::record(uint256,uint256,uint256,uint256)` selector.
fn record_calldata_for_hop(hop: u64) -> [u8; 132] {
    let sel = keccak256(b"record(uint256,uint256,uint256,uint256)");
    let mut out = [0u8; 132];
    out[0..4].copy_from_slice(&sel.as_slice()[0..4]);
    out[28..36].copy_from_slice(&hop.to_be_bytes());
    out
}

#[inline]
fn lock_unpoisoned<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

#[inline]
fn normalize_key_lower(s: &str) -> String {
    s.trim().to_ascii_lowercase()
}

#[inline]
fn parse_u256_strict(raw: &str) -> Option<U256> {
    let s = raw.trim();
    if s.is_empty() || s.starts_with('-') {
        return None;
    }
    if let Some(hex_body) = s.strip_prefix("0x").or_else(|| s.strip_prefix("0X")) {
        (!hex_body.is_empty() && hex_body.bytes().all(|b| b.is_ascii_hexdigit()))
            .then(|| U256::from_str_radix(hex_body, 16).ok())?
    } else {
        s.bytes()
            .all(|b| b.is_ascii_digit())
            .then(|| U256::from_str_radix(s, 10).ok())?
    }
}

/// Rejection scope for `SimRejectCache` (`P1-04`).
///
/// Single-direction reverts stay strictly bound to `(edge_id / direction_key, execution_dependency_digest,
/// block_hash, graph_generation)` so an `A -> B` revert on a pool NEVER rejects `B -> A` on the same
/// pool. Whole-pool spreading is permitted ONLY with explicit pool-level invalidation evidence.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SimRejectScope {
    DirectionOnly,
    ExplicitPoolWide,
}

#[inline]
fn direction_reject_key(edge_id: &str, execution_dependency_digest: B256) -> SimRejectKey {
    SimRejectKey::new(format!("dir:{edge_id}"), execution_dependency_digest)
}

#[inline]
fn pool_wide_reject_key(instance_key: &str, execution_dependency_digest: B256) -> SimRejectKey {
    SimRejectKey::new(format!("pool:{instance_key}"), execution_dependency_digest)
}

// ============================================================================
// 1. R-11 Fee Recipient, R-12 Override Split, R-23 Failure Classification
// ============================================================================

/// R-11 canonical builder coinbase resolution (never falls back to `0x0` `DefaultCoinbase`).
pub fn resolve_canonical_fee_recipient_address(spec: FeeRecipientSpec, stream_name: &str) -> Address {
    match spec {
        FeeRecipientSpec::Address(a) if !a.is_zero() => a,
        FeeRecipientSpec::Disabled => Address::ZERO,
        FeeRecipientSpec::DefaultCoinbase | FeeRecipientSpec::Address(_) => {
            let s = normalize_key_lower(stream_name);
            let raw = if s == "titan" || s.starts_with("titan-") || s.starts_with("titan_") {
                DEFAULT_TITAN_FEE_RECIPIENT
            } else {
                DEFAULT_BOMBORA_FEE_RECIPIENT
            };
            parse_address_strict(raw).unwrap_or(Address::ZERO)
        }
    }
}

/// R-04 + R-11: Resolves the effective `FeeRecipientSpec` aligned between EVM `block.coinbase`
/// and `compute_r2_dep_digest` so `reward_beneficiary` never busts the witness cache!
pub fn resolve_aligned_fee_recipient(
    spec: FeeRecipientSpec,
    snap: &StreamFrameSnapshot,
) -> FeeRecipientSpec {
    match spec {
        FeeRecipientSpec::DefaultCoinbase => {
            let addr = snap
                .fee_recipient
                .as_deref()
                .and_then(parse_address_strict)
                .filter(|a| !a.is_zero())
                .unwrap_or_else(|| {
                    resolve_canonical_fee_recipient_address(
                        FeeRecipientSpec::DefaultCoinbase,
                        &snap.stream_name,
                    )
                });
            if addr.is_zero() {
                FeeRecipientSpec::Disabled
            } else {
                FeeRecipientSpec::Address(addr)
            }
        }
        other => other,
    }
}

/// Strictly separated R2 vs R3a EVM state overrides (R-12).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SplitProbeOverrides {
    /// Overrides for R2 probing (contains BatchProbe harness bytecode on `owner` & recorder).
    pub base_r2_overrides: Vec<WireMdbxAccountOverride>,
    /// Overrides for R3a sizing (real EOA zero-code on `owner`, real executor bytecode, ZERO R2 harnesses).
    pub base_r3a_overrides: Vec<WireMdbxAccountOverride>,
    /// Code bundle IDs required by `base_r3a_overrides` only.
    pub r3a_required_code_bundle_ids: Vec<WireBundleId>,
}

/// R-12 strict separation of `base_r2_overrides` (BatchProbe harness) vs `base_r3a_overrides`
/// (real EOA zero-code on `owner` + real executor bytecode).
///
/// Guarantees:
/// - `base_r2_overrides` receives merged shared + `r2_only_probe_overrides` (including BatchProbe code on `owner`).
/// - `base_r3a_overrides` strictly excludes `r2_only_probe_overrides`, any `is_r2_probe_only` override,
///   any non-owner/non-executor harness address, AND explicitly strips code/code_bundle_id from `owner`
///   (preserving real EOA balance/nonce on `owner` and executor bytecode on `executor`).
pub fn split_r2_and_r3a_overrides(
    owner: Address,
    executor: Address,
    harness_addresses: &[Address],
    shared: &[HotInternalAccountOverrideWire],
    r2_only: &[HotInternalAccountOverrideWire],
) -> SplitProbeOverrides {
    let mut base_r2_overrides = Vec::with_capacity(shared.len() + r2_only.len());
    let mut r2_index: HashMap<Address, usize> = HashMap::with_capacity(shared.len() + r2_only.len());
    let mut base_r3a_overrides = Vec::with_capacity(shared.len());
    let mut r3a_index: HashMap<Address, usize> = HashMap::with_capacity(shared.len());

    for ov in shared {
        let Some(w) = parse_internal_override(ov) else {
            continue;
        };
        merge_wire_override_indexed(&mut base_r2_overrides, &mut r2_index, w.clone());
        if ov.is_r2_probe_only
            || (harness_addresses.contains(&w.address)
                && w.address != owner
                && w.address != executor)
        {
            continue;
        }
        let mut clean = w;
        if clean.address == owner {
            // R-12: Real EOA owner MUST have zero harness bytecode in R3a!
            clean.inline_code = None;
            clean.code_bundle_id = None;
        }
        if clean.balance.is_some()
            || clean.nonce.is_some()
            || clean.inline_code.is_some()
            || clean.code_bundle_id.is_some()
            || clean.state_clear
            || !clean.state_diff.is_empty()
        {
            merge_wire_override_indexed(&mut base_r3a_overrides, &mut r3a_index, clean);
        }
    }

    for ov in r2_only {
        if let Some(w) = parse_internal_override(ov) {
            merge_wire_override_indexed(&mut base_r2_overrides, &mut r2_index, w);
        }
    }

    let mut r3a_required_code_bundle_ids = Vec::new();
    for o in &base_r3a_overrides {
        if let Some(ref b) = o.code_bundle_id {
            if !r3a_required_code_bundle_ids.contains(b) {
                r3a_required_code_bundle_ids.push(b.clone());
            }
        }
    }

    SplitProbeOverrides {
        base_r2_overrides,
        base_r3a_overrides,
        r3a_required_code_bundle_ids,
    }
}

fn parse_internal_override(ov: &HotInternalAccountOverrideWire) -> Option<WireMdbxAccountOverride> {
    Some(WireMdbxAccountOverride {
        address: parse_address_strict(&ov.address)?,
        balance: ov.balance.as_deref().and_then(parse_u256_strict),
        nonce: ov.nonce,
        inline_code: ov.code_hex.as_deref().and_then(decode_prefixed_hex_strict),
        code_bundle_id: ov
            .code_bundle_id
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .map(|s| WireBundleId::Text(normalize_key_lower(s))),
        state_clear: ov.state_clear,
        state_diff: ov
            .state_diff
            .iter()
            .filter_map(|(k, v)| Some((parse_u256_strict(k)?, parse_u256_strict(v)?)))
            .collect(),
    })
}

fn merge_wire_override_indexed(
    dst: &mut Vec<WireMdbxAccountOverride>,
    index: &mut HashMap<Address, usize>,
    ov: WireMdbxAccountOverride,
) {
    if let Some(&pos) = index.get(&ov.address) {
        let ex = &mut dst[pos];
        if ov.balance.is_some() {
            ex.balance = ov.balance;
        }
        if ov.nonce.is_some() {
            ex.nonce = ov.nonce;
        }
        if ov.inline_code.is_some() {
            ex.inline_code = ov.inline_code;
            ex.code_bundle_id = None;
        }
        if ov.code_bundle_id.is_some() {
            ex.code_bundle_id = ov.code_bundle_id;
            ex.inline_code = None;
        }
        ex.state_clear |= ov.state_clear;
        if !ov.state_diff.is_empty() {
            if ex.state_diff.is_empty() {
                ex.state_diff = ov.state_diff;
            } else if ex.state_diff.len().saturating_mul(ov.state_diff.len()) <= 64 {
                for (k, v) in ov.state_diff {
                    if let Some(s) = ex.state_diff.iter_mut().find(|(sk, _)| *sk == k) {
                        s.1 = v;
                    } else {
                        ex.state_diff.push((k, v));
                    }
                }
            } else {
                let mut slot_idx: HashMap<U256, usize> =
                    HashMap::with_capacity(ex.state_diff.len() + ov.state_diff.len());
                for (i, &(sk, _)) in ex.state_diff.iter().enumerate() {
                    slot_idx.entry(sk).or_insert(i);
                }
                for (k, v) in ov.state_diff {
                    if let Some(&si) = slot_idx.get(&k) {
                        ex.state_diff[si].1 = v;
                    } else {
                        let si = ex.state_diff.len();
                        ex.state_diff.push((k, v));
                        slot_idx.insert(k, si);
                    }
                }
            }
        }
    } else {
        let pos = dst.len();
        index.insert(ov.address, pos);
        dst.push(ov);
    }
}

/// R-23 + `C12.0` failure classification for R2 REVM execution errors.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum R2ProbeFailureClass {
    /// Block cutover `stale_tip:` or superseded execution context (retained for compatibility with
    /// R-23 callers expecting `Preempted`).
    Preempted,
    /// Cooperative active preemption via `cancel_flag` (newer frame or new head cancelled this R2 run).
    ActivePreempted,
    /// Stale execution epoch, superseded block context, or stale block scope (`C12.0`).
    StaleEpochOrContext,
    /// Batch or per-item R2 deadline expired (distinct from deterministic business revert — `C12.0`).
    DeadlineExpired,
    /// Generic deadline/aborted outcome (e.g., hot-pool tier admission rejection).
    DeadlineOrAborted,
    /// Genuine infrastructure error (NEVER returned for `stale_tip:` or preemption).
    InfraError,
}

impl R2ProbeFailureClass {
    /// Returns `true` iff this failure represents active preemption, `stale_tip:`, or a stale
    /// epoch/context (caller MUST abort cleanly without disabling unprobed edges or running Enum).
    #[inline]
    pub const fn is_preempted_or_stale(self) -> bool {
        matches!(
            self,
            Self::Preempted | Self::ActivePreempted | Self::StaleEpochOrContext
        )
    }

    /// Returns `true` iff this failure represents a deadline expiration or dispatch abort.
    #[inline]
    pub const fn is_deadline_or_aborted(self) -> bool {
        matches!(self, Self::DeadlineExpired | Self::DeadlineOrAborted)
    }

    /// Returns `true` iff this failure is a fatal infrastructure error.
    #[inline]
    pub const fn is_infra_error(self) -> bool {
        matches!(self, Self::InfraError)
    }
}

/// R-23 classifier: `stale_tip:` cut-over errors and cancelled/superseded contexts classify
/// strictly as `Preempted` / `ActivePreempted` / `DeadlineExpired`, **NEVER** as `r2_infra_error`!
#[inline]
fn is_r2_fatal_infra_message(msg: &str) -> bool {
    let lower = msg.to_ascii_lowercase();
    lower.contains("mdbx")
        || lower.contains("thread_policy")
        || lower.contains("mdbxthreadpolicy")
        || lower.contains("strictpoolonly")
        || lower.contains("infra_error")
        || lower.contains("state_db")
        || lower.contains("read_txn")
}

#[inline]
fn is_per_item_timeout_error(msg: &str) -> bool {
    let lower = msg.to_ascii_lowercase();
    lower == "timeout" || lower.contains("timeout") || lower.contains("deadline")
}

pub fn classify_r2_probe_error(
    msg: &str,
    context_current: bool,
    cancelled: bool,
) -> (R2ProbeFailureClass, &'static str, StallCode) {
    if cancelled {
        (
            R2ProbeFailureClass::ActivePreempted,
            "preempted",
            StallCode::DropR2Preempted,
        )
    } else if !context_current || msg.contains("stale_tip:") {
        (
            R2ProbeFailureClass::Preempted,
            "preempted",
            StallCode::DropR2Preempted,
        )
    } else if is_r2_fatal_infra_message(msg) {
        (
            R2ProbeFailureClass::InfraError,
            "r2_infra_error",
            StallCode::OtherRpcError,
        )
    } else if msg.contains("deadline") || msg.contains("timeout") {
        (
            R2ProbeFailureClass::DeadlineExpired,
            "deadline_expired",
            StallCode::AbortEvalDeadline,
        )
    } else if msg.contains("aborted") {
        (
            R2ProbeFailureClass::DeadlineOrAborted,
            "deadline_or_aborted",
            StallCode::AbortEvalDeadline,
        )
    } else {
        (
            R2ProbeFailureClass::InfraError,
            "r2_infra_error",
            StallCode::OtherRpcError,
        )
    }
}

/// Refined `C12.0` classifier explicitly separating `ActivePreempted`, `StaleEpochOrContext`,
/// `DeadlineExpired`, `DeadlineOrAborted`, and `InfraError`.
pub fn classify_r2_probe_error_detailed(
    msg: &str,
    context_current: bool,
    cancelled: bool,
) -> (R2ProbeFailureClass, &'static str, StallCode) {
    if cancelled {
        (
            R2ProbeFailureClass::ActivePreempted,
            "preempted",
            StallCode::DropR2Preempted,
        )
    } else if !context_current || msg.contains("stale_tip:") {
        (
            R2ProbeFailureClass::StaleEpochOrContext,
            "stale_context",
            StallCode::DropR2Preempted,
        )
    } else if is_r2_fatal_infra_message(msg) {
        (
            R2ProbeFailureClass::InfraError,
            "r2_infra_error",
            StallCode::OtherRpcError,
        )
    } else if msg.contains("deadline") || msg.contains("timeout") {
        (
            R2ProbeFailureClass::DeadlineExpired,
            "deadline_expired",
            StallCode::AbortEvalDeadline,
        )
    } else if msg.contains("aborted") {
        (
            R2ProbeFailureClass::DeadlineOrAborted,
            "deadline_or_aborted",
            StallCode::AbortEvalDeadline,
        )
    } else {
        (
            R2ProbeFailureClass::InfraError,
            "r2_infra_error",
            StallCode::OtherRpcError,
        )
    }
}

// ============================================================================
// 2. Pure-Rust `StartupPrefixBatchProbe` EVM Bytecode & Probe Compiler
// ============================================================================

struct EvmAsm {
    ops: Vec<u8>,
    labels: HashMap<&'static str, usize>,
    refs: Vec<(usize, &'static str)>,
}

impl EvmAsm {
    fn new() -> Self {
        Self {
            ops: Vec::with_capacity(512),
            labels: HashMap::new(),
            refs: Vec::new(),
        }
    }

    fn op(&mut self, bytes: &[u8]) -> &mut Self {
        self.ops.extend_from_slice(bytes);
        self
    }

    fn push1(&mut self, v: u8) -> &mut Self {
        self.ops.extend_from_slice(&[0x60, v]);
        self
    }

    fn push2(&mut self, v: u16) -> &mut Self {
        self.ops
            .extend_from_slice(&[0x61, (v >> 8) as u8, (v & 0xff) as u8]);
        self
    }

    fn push3(&mut self, v: u32) -> &mut Self {
        self.ops.extend_from_slice(&[
            0x62,
            ((v >> 16) & 0xff) as u8,
            ((v >> 8) & 0xff) as u8,
            (v & 0xff) as u8,
        ]);
        self
    }

    fn push4(&mut self, v: u32) -> &mut Self {
        self.ops.push(0x63);
        self.ops.extend_from_slice(&v.to_be_bytes());
        self
    }

    fn push_addr(&mut self, addr: Address) -> &mut Self {
        self.ops.push(0x73);
        self.ops.extend_from_slice(addr.as_slice());
        self
    }

    fn label(&mut self, name: &'static str) -> &mut Self {
        self.labels.insert(name, self.ops.len());
        self.ops.push(0x5b);
        self
    }

    fn jump(&mut self, name: &'static str) -> &mut Self {
        self.ops.extend_from_slice(&[0x61, 0, 0]);
        let pos = self.ops.len() - 2;
        self.refs.push((pos, name));
        self.ops.push(0x56);
        self
    }

    fn jumpi(&mut self, name: &'static str) -> &mut Self {
        self.ops.extend_from_slice(&[0x61, 0, 0]);
        let pos = self.ops.len() - 2;
        self.refs.push((pos, name));
        self.ops.push(0x57);
        self
    }

    fn finish(mut self) -> Result<Vec<u8>, String> {
        for (pos, name) in self.refs {
            let Some(&dest) = self.labels.get(name) else {
                return Err(format!("missing EVM assembly label: {name}"));
            };
            let dest_u16 = u16::try_from(dest)
                .map_err(|_| format!("EVM assembly label {name} offset overflow: {dest}"))?;
            self.ops[pos] = (dest_u16 >> 8) as u8;
            self.ops[pos + 1] = (dest_u16 & 0xff) as u8;
        }
        Ok(self.ops)
    }
}

/// 1:1 port of `startup-prefix-batch-probe.ts::buildBatchRecorderCode`:
/// forwards the 4-word receipt `(hop, amountIn, amountOut, amountSpent)` from `executor`
/// to `owner.onReceipt()` (`0xba7c0002`), which stores it in EIP-1153 transient storage.
pub fn build_batch_recorder_code(executor: Address, owner: Address) -> Result<Vec<u8>, String> {
    let mut c = EvmAsm::new();
    c.op(&[0x33])
        .push_addr(executor)
        .op(&[0x14])
        .push1(0x84)
        .op(&[0x36, 0x14, 0x16])
        .jumpi("ok")
        .op(&[0x5f, 0x5f, 0xfd])
        .label("ok")
        .push4(0xba7c_0002)
        .push1(0xe0)
        .op(&[0x1b, 0x5f, 0x52])
        .push1(0x80)
        .push1(0x04)
        .push1(0x04)
        .op(&[0x37])
        .op(&[0x5f, 0x5f])
        .push1(0x84)
        .op(&[0x5f, 0x5f])
        .push_addr(owner)
        .op(&[0x5a, 0xf1])
        .jumpi("done")
        .op(&[0x5f, 0x5f, 0xfd])
        .label("done")
        .op(&[0x00]);
    c.finish()
}

/// 1:1 port of `startup-prefix-batch-probe.ts::buildBatchProbeOwnerCode`:
/// installed ONLY on `owner` inside R2 state overrides (`base_r2_overrides`, NEVER R3a — R-12!).
pub fn build_batch_probe_owner_code(executor: Address) -> Result<Vec<u8>, String> {
    let mut c = EvmAsm::new();
    c.push1(0x04).op(&[0x36, 0x10]).jumpi("stop");
    c.op(&[0x5f, 0x35]).push1(0xe0).op(&[0x1c]);
    c.op(&[0x80]).push4(0xba7c_0002).op(&[0x14]).jumpi("onReceipt");
    c.op(&[0x80]).push4(0xba7c_0001).op(&[0x14]).jumpi("probeOne");
    c.push4(0xba7c_0000).op(&[0x14]).jumpi("runBatch");
    c.op(&[0x5f, 0x5f, 0xfd]);
    c.label("stop").op(&[0x00]);

    // 1. onReceipt(uint256 hop, uint256 amountIn, uint256 amountOut, uint256 amountSpent)
    c.label("onReceipt");
    c.op(&[0x50])
        .push1(0x84)
        .op(&[0x36, 0x14])
        .jumpi("rcptOk")
        .op(&[0x5f, 0x5f, 0xfd]);
    c.label("rcptOk");
    c.push4(0xf000_0000).op(&[0x5c]);
    c.op(&[0x80]).push1(0x01).op(&[0x01]).push4(0xf000_0000).op(&[0x5d]);
    c.push1(0x02).op(&[0x1b]).push4(0xf000_0001).op(&[0x01]);
    c.push1(0x04).op(&[0x35, 0x81, 0x5d]);
    c.push1(0x24).op(&[0x35, 0x81]).push1(0x01).op(&[0x01, 0x5d]);
    c.push1(0x44).op(&[0x35, 0x81]).push1(0x02).op(&[0x01, 0x5d]);
    c.push1(0x64).op(&[0x35, 0x90]).push1(0x03).op(&[0x01, 0x5d]);
    c.op(&[0x00]);

    // 2. probeOne: [0xba7c0001:4][amount:32][gasCap:32][botvmCalldata:len]
    c.label("probeOne");
    c.op(&[0x50, 0x33, 0x30, 0x14])
        .jumpi("selfOk")
        .op(&[0x5f, 0x5f, 0xfd]);
    c.label("selfOk");
    c.push1(0x04).op(&[0x35, 0x5f, 0x52]);
    c.op(&[0x5f, 0x51, 0x15]).jumpi("afterFund");
    c.op(&[0x5f, 0x5f, 0x5f, 0x5f, 0x5f, 0x51])
        .push_addr(executor)
        .op(&[0x5a, 0xf1])
        .jumpi("afterFund")
        .op(&[0x5f, 0x5f, 0xfd]);
    c.label("afterFund");
    c.push1(0x44).op(&[0x36, 0x03, 0x5f, 0x52]);
    c.op(&[0x5f, 0x51]).push1(0x44).push2(0x0100).op(&[0x37]);
    c.op(&[0x5a]).push1(0x20).op(&[0x52]);
    c.op(&[0x5f, 0x5f, 0x5f, 0x51])
        .push2(0x0100)
        .op(&[0x5f])
        .push_addr(executor)
        .push1(0x24)
        .op(&[0x35, 0xf1]);
    c.push1(0x40).op(&[0x52]);
    c.op(&[0x5a]).push1(0x20).op(&[0x51, 0x03]).push1(0x60).op(&[0x52]);

    c.push4(0xba7c_0001).push3(0x010000).op(&[0x52]);
    c.push1(0x40).op(&[0x51]).push3(0x010020).op(&[0x52]);
    c.push1(0x60).op(&[0x51]).push3(0x010040).op(&[0x52]);

    c.push1(0x40).op(&[0x51]).jumpi("probeSuccess");
    c.op(&[0x3d]).push3(0x010060).op(&[0x52]);
    c.op(&[0x3d, 0x5f]).push3(0x010080).op(&[0x3e]);
    c.op(&[0x3d]).push1(0x80).op(&[0x01]).push3(0x010000).op(&[0xfd]);

    c.label("probeSuccess");
    c.push4(0xf000_0000).op(&[0x5c, 0x80]).push3(0x010060).op(&[0x52]);
    c.push1(0x02).op(&[0x1b]).push1(0x80).op(&[0x52]);
    c.op(&[0x5f]).push1(0xa0).op(&[0x52]);
    c.label("copyLoop");
    c.push1(0x80).op(&[0x51]).push1(0xa0).op(&[0x51, 0x10]).jumpi("copyBody");
    c.push1(0x80)
        .op(&[0x51])
        .push1(0x05)
        .op(&[0x1b])
        .push1(0x80)
        .op(&[0x01])
        .push3(0x010000)
        .op(&[0xfd]);
    c.label("copyBody");
    c.push1(0xa0).op(&[0x51]).push4(0xf000_0001).op(&[0x01, 0x5c]);
    c.push1(0xa0)
        .op(&[0x51])
        .push1(0x05)
        .op(&[0x1b])
        .push3(0x010080)
        .op(&[0x01, 0x52]);
    c.push1(0xa0).op(&[0x51]).push1(0x01).op(&[0x01]).push1(0xa0).op(&[0x52]);
    c.jump("copyLoop");

    // 3. runBatch: stream of [amount:32][gasCap:32][len:32][calldata:len]
    c.label("runBatch");
    c.push1(0x04).op(&[0x5f, 0x52]);
    c.op(&[0x5f]).push1(0x20).op(&[0x52]);
    c.push3(0x010020).push1(0x40).op(&[0x52]);
    c.label("batchLoop");
    c.op(&[0x36, 0x5f, 0x51, 0x10]).jumpi("batchBody");
    c.jump("batchFinish");
    c.label("batchBody");
    c.op(&[0x36, 0x5f, 0x51]).push1(0x60).op(&[0x01, 0x11]).jumpi("batchFinish");
    c.op(&[0x5f, 0x51, 0x35]).push1(0x60).op(&[0x52]);
    c.op(&[0x5f, 0x51]).push1(0x20).op(&[0x01, 0x35]).push1(0x80).op(&[0x52]);
    c.op(&[0x5f, 0x51]).push1(0x40).op(&[0x01, 0x35]).push1(0xa0).op(&[0x52]);
    c.push2(0xfd00).push1(0xa0).op(&[0x51]).push1(0x44).op(&[0x01, 0x11]).jumpi("batchFinish");
    c.push3(0x186a00).op(&[0x5a, 0x10]).jumpi("batchFinish");

    c.push4(0xba7c_0001).push1(0xe0).op(&[0x1b]).push2(0x0100).op(&[0x52]);
    c.push1(0x60).op(&[0x51]).push2(0x0104).op(&[0x52]);
    c.push1(0x80).op(&[0x51]).push2(0x0124).op(&[0x52]);
    c.push1(0xa0)
        .op(&[0x51, 0x5f, 0x51])
        .push1(0x60)
        .op(&[0x01])
        .push2(0x0144)
        .op(&[0x37]);
    c.op(&[0x5f, 0x5f])
        .push1(0xa0)
        .op(&[0x51])
        .push1(0x44)
        .op(&[0x01])
        .push2(0x0100)
        .op(&[0x5f, 0x30])
        .push2(0xea60)
        .op(&[0x5a, 0x03, 0xf1]);
    c.jumpi("batchFinish");
    c.push1(0x80).op(&[0x3d, 0x10]).jumpi("batchFinish");
    c.push1(0x20).op(&[0x5f]).push1(0xc0).op(&[0x3e]);
    c.push1(0xc0).op(&[0x51]).push4(0xba7c_0001).op(&[0x14, 0x15]).jumpi("batchFinish");
    c.push1(0x40)
        .op(&[0x51, 0x3d, 0x81, 0x52, 0x3d, 0x5f, 0x82])
        .push1(0x20)
        .op(&[0x01, 0x3e]);
    c.op(&[0x3d]).push1(0x20).op(&[0x01, 0x01]).push1(0x40).op(&[0x52]);
    c.push1(0x20).op(&[0x51]).push1(0x01).op(&[0x01]).push1(0x20).op(&[0x52]);
    c.op(&[0x5f, 0x51])
        .push1(0x60)
        .op(&[0x01])
        .push1(0xa0)
        .op(&[0x51, 0x01, 0x5f, 0x52]);
    c.jump("batchLoop");
    c.label("batchFinish");
    c.push1(0x20).op(&[0x51]).push3(0x010000).op(&[0x52]);
    c.push3(0x010000).push1(0x40).op(&[0x51, 0x03]).push3(0x010000).op(&[0xf3]);
    c.finish()
}

/// Encodes `BotVM::execute(bytes script)` ABI calldata (`0x09c5eabe`).
pub fn build_botvm_execute_calldata(script: &[u8]) -> Vec<u8> {
    let padded_len = (script.len() + 31) & !31;
    let mut out = vec![0u8; 4 + 32 + 32 + padded_len];
    out[0..4].copy_from_slice(&BOTVM_EXECUTE_SELECTOR);
    out[35] = 0x20;
    let len_u32 = script.len() as u32;
    out[64..68].copy_from_slice(&len_u32.to_be_bytes());
    out[68..68 + script.len()].copy_from_slice(script);
    out
}

/// Encodes `StartupPrefixBatchProbe::runBatch` (`0xba7c0000`) calldata for a single item.
pub fn encode_startup_batch_single_item(
    amount_in: U256,
    gas_cap: u64,
    execute_calldata: &[u8],
) -> Vec<u8> {
    let mut out = vec![0u8; 4 + 96 + execute_calldata.len()];
    out[0..4].copy_from_slice(&BATCH_PROBE_RUN_BATCH_SELECTOR);
    out[4..36].copy_from_slice(&amount_in.to_be_bytes::<32>());
    out[36..68].copy_from_slice(&U256::from(gas_cap).to_be_bytes::<32>());
    let cd_len = execute_calldata.len() as u32;
    out[96..100].copy_from_slice(&cd_len.to_be_bytes());
    out[100..].copy_from_slice(execute_calldata);
    out
}

/// Shared concurrent map of discovered immutable `(token_addr, holder_addr) -> (slot_addr, slot_key)`
/// ERC-20 balance-slot coordinates shared between L0 pricing and Victim R2 direct single-leg probing (`C13.3`).
pub type SharedErc20BalanceSlotMap = Arc<RwLock<HashMap<(Address, Address), (Address, U256)>>>;

/// Per-tx L0 / Victim direct single-leg probe gas limit (`4_000_000`, strictly `< 16.95M` matching R3a / EIP-7825).
pub const L0_PROBE_TX_GAS_LIMIT: u64 = 4_000_000;

/// Deterministic recorder address for single-leg `DirtyEvm` balance-delta receipts.
#[inline]
pub fn l0_single_leg_recorder_address(executor: Address) -> Address {
    let hash = keccak256(format!("l0-single-leg-receipt:{executor:#x}").as_bytes());
    Address::from_slice(&hash.as_slice()[12..32])
}

/// Encodes `record(uint256,uint256,uint256,uint256)` 132-byte calldata template whose 4 word slots
/// are patched at runtime with `(pre_in, post_in, pre_out, post_out)` via `default_recorder`.
fn l0_single_leg_record_calldata_template() -> [u8; 132] {
    let sel = keccak256(b"record(uint256,uint256,uint256,uint256)");
    let mut out = [0u8; 132];
    out[0..4].copy_from_slice(&sel.as_slice()[0..4]);
    out
}

/// Wraps a single compiled execution leg (`leg_bytes` from shared `ReadySelectorExecutionLegSession`)
/// into a BotVM `execute(bytes)` + `StartupPrefixBatchProbe::runBatch` payload for `mev-revm`'s
/// sole `DirtyEvm` execution path (`C12.3A` Dedup #1 + #2, shared by L0 & `C13.3` Victim R2).
///
/// Captures exact `(pre_in, post_in, pre_out, post_out)` balances on `executor` around the leg
/// execution inside ONE EVM call so Rust computes exact `0 wei` `amount_spent = pre_in - post_in`
/// and `amount_out = post_out - pre_out` (100% parity for ERC-20 and native ETH `Address::ZERO`).
#[allow(clippy::too_many_arguments)]
pub fn compile_l0_single_leg_dirty_evm_calldata(
    executor: Address,
    recorder: Address,
    token_in: Address,
    token_out: Address,
    amount_in_raw: U256,
    leg_bytes: &[u8],
    gas_cap: u64,
) -> Result<Vec<u8>, String> {
    let bal_cd = hex_to_bytes_strict(&fast_balance_of_calldata(&format!("{executor:#x}"))?)?;
    let static_opts = RuntimeCallOptions {
        is_static: true,
        ..RuntimeCallOptions::default()
    };
    let read_asset_bal =
        |p: &mut RuntimeAmountProgram, asset: Address, reg: u8| -> Result<(), String> {
            if asset.is_zero() {
                p.native_balance(reg)?;
            } else {
                p.call(&format!("{asset:#x}"), &bal_cd, &static_opts)?;
                p.load(reg, 0)?;
            }
            Ok(())
        };

    let mut program = RuntimeAmountProgram::new();
    // reg[0] starts initialized to `amount_in_raw` via `runtime_program_script`.
    read_asset_bal(&mut program, token_in, 1)?; // reg[1] = pre_in
    read_asset_bal(&mut program, token_out, 2)?; // reg[2] = pre_out
    program.run(leg_bytes, 0, 3, false)?; // execute single leg with input reg[0]
    read_asset_bal(&mut program, token_in, 4)?; // reg[4] = post_in
    read_asset_bal(&mut program, token_out, 5)?; // reg[5] = post_out

    let rec_cd = l0_single_leg_record_calldata_template();
    let rec_opts = RuntimeCallOptions {
        patches: vec![(4, 1), (36, 4), (68, 2), (100, 5)],
        ..RuntimeCallOptions::default()
    };
    program.call(&format!("{recorder:#x}"), &rec_cd, &rec_opts)?;

    let amount_bi =
        BigInt::from_bytes_be(num_bigint::Sign::Plus, &amount_in_raw.to_be_bytes::<32>());
    let script_bytes = runtime_program_script(&program.bytes()?, &amount_bi)?;
    let exec_cd = build_botvm_execute_calldata(&script_bytes);
    // For native ETH (`token_in == Address::ZERO`), `batch_probe_owner::probeOne` transfers
    // `amount_in_raw` wei from `owner` to `executor` right before invoking `executor.execute`.
    // For ERC-20 `token_in`, `executor`'s token slot is seeded via `extra_overrides`, so
    // `eth_funding == 0`.
    let eth_funding = if token_in.is_zero() {
        amount_in_raw
    } else {
        U256::ZERO
    };
    Ok(encode_startup_batch_single_item(eth_funding, gas_cap, &exec_cd))
}

/// Decoded single-leg `DirtyEvm` receipt returned by `StartupPrefixBatchProbe::runBatch`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum L0DirtyEvmSingleLegDecoded {
    Success {
        pre_in: U256,
        post_in: U256,
        pre_out: U256,
        post_out: U256,
    },
    Reverted,
}

/// Decodes a 1-item `StartupPrefixBatchProbe::runBatch` return payload containing the 4-word
/// `(pre_in, post_in, pre_out, post_out)` receipt from `l0_single_leg_recorder_address`.
pub fn decode_l0_single_leg_dirty_evm_return_data(
    return_data: &[u8],
) -> Result<L0DirtyEvmSingleLegDecoded, String> {
    if return_data.len() < 192 {
        return Err(format!(
            "l0_batch_probe_truncated_return: len={}",
            return_data.len()
        ));
    }
    let processed = U256::from_be_slice(&return_data[0..32]);
    if processed != U256::from(1u64) {
        return Err(format!(
            "l0_batch_probe_unexpected_processed: {processed}"
        ));
    }
    let rsize_u256 = U256::from_be_slice(&return_data[32..64]);
    let rsize = usize::try_from(rsize_u256)
        .map_err(|_| format!("l0_batch_probe_rsize_overflow: {rsize_u256}"))?;
    let item_end = 64usize
        .checked_add(rsize)
        .ok_or_else(|| "l0_batch_probe_rsize_add_overflow".to_string())?;
    if rsize < 128 || item_end > return_data.len() {
        return Err(format!(
            "l0_batch_probe_truncated_item: rsize={rsize} len={}",
            return_data.len()
        ));
    }
    let magic = U256::from_be_slice(&return_data[64..96]);
    if magic != U256::from(BATCH_PROBE_MAGIC) {
        return Err(format!("l0_batch_probe_bad_magic: {magic:#x}"));
    }
    let ok_word = U256::from_be_slice(&return_data[96..128]);
    if ok_word.is_zero() {
        return Ok(L0DirtyEvmSingleLegDecoded::Reverted);
    }
    if ok_word != U256::from(1u64) {
        return Err(format!("l0_batch_probe_bad_ok_flag: {ok_word}"));
    }
    let count = U256::from_be_slice(&return_data[160..192]);
    if count != U256::from(1u64) || rsize < 256 || return_data.len() < 320 {
        return Err(format!(
            "l0_batch_probe_invalid_receipt_count: count={count} rsize={rsize} len={}",
            return_data.len()
        ));
    }
    Ok(L0DirtyEvmSingleLegDecoded::Success {
        pre_in: U256::from_be_slice(&return_data[192..224]),
        post_in: U256::from_be_slice(&return_data[224..256]),
        pre_out: U256::from_be_slice(&return_data[256..288]),
        post_out: U256::from_be_slice(&return_data[288..320]),
    })
}

/// Single leg inside a `StartupPrefix` probe sequence.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StartupPrefixLegSpec {
    pub token_in: Address,
    pub token_out: Address,
    pub program_bytes: Vec<u8>,
}

/// Compiled `StartupPrefixBatchProbe` ready to run on `RevmCoreInner` (`HOT_POOL`).
#[derive(Debug, Clone)]
pub struct CompiledStartupPrefixProbe {
    pub spec: PropAmmR2ProbeSpec,
    pub recorder: Address,
    pub diagnostic_flow_hashes: Vec<B256>,
    pub batch_calldata: Vec<u8>,
}

/// Computes `runtimeSettlementFlowHash(amount, 0, legs)` byte-for-byte identically to
/// `listener/src/adapters/runtime-amount-program.ts::runtimeSettlementFlowHash`.
pub fn compute_runtime_settlement_flow_hash(
    amount: U256,
    minimum_return: U256,
    legs: &[StartupPrefixLegSpec],
) -> B256 {
    let n = legs.len();
    let mut tuples_total = 0usize;
    for l in legs {
        let padded = (l.program_bytes.len() + 31) & !31;
        tuples_total += 128 + padded;
    }
    let mut buf = vec![0u8; 128 + n * 32 + tuples_total];
    buf[0..32].copy_from_slice(&amount.to_be_bytes::<32>());
    buf[32..64].copy_from_slice(&minimum_return.to_be_bytes::<32>());
    buf[92..96].copy_from_slice(&96u32.to_be_bytes());
    buf[124..128].copy_from_slice(&(n as u32).to_be_bytes());

    let mut head_pos = 128usize;
    let mut body_rel = n * 32;
    let mut body_pos = 128 + n * 32;
    for l in legs {
        let prog_len = l.program_bytes.len();
        let padded = (prog_len + 31) & !31;
        buf[head_pos + 28..head_pos + 32].copy_from_slice(&(body_rel as u32).to_be_bytes());
        buf[body_pos + 12..body_pos + 32].copy_from_slice(l.token_in.as_slice());
        buf[body_pos + 44..body_pos + 64].copy_from_slice(l.token_out.as_slice());
        buf[body_pos + 92..body_pos + 96].copy_from_slice(&96u32.to_be_bytes());
        buf[body_pos + 124..body_pos + 128].copy_from_slice(&(prog_len as u32).to_be_bytes());
        buf[body_pos + 128..body_pos + 128 + prog_len].copy_from_slice(&l.program_bytes);
        head_pos += 32;
        body_rel += 128 + padded;
        body_pos += 128 + padded;
    }
    keccak256(&buf)
}

/// Compiles a 1..N leg `StartupPrefixBatchProbe` (`0xba7c0000`) probe spec using
/// `mev-selector-vm`'s `RuntimeAmountProgram` — 100% pure Rust, matching Stage 0 byte-for-byte!
#[allow(clippy::too_many_arguments)]
pub fn compile_startup_prefix_batch_probe(
    edge_id: &str,
    pool_address: Address,
    instance_key: &str,
    executor: Address,
    owner: Address,
    amount_in: U256,
    legs: &[StartupPrefixLegSpec],
    gas_cap: u64,
    is_standby: bool,
    slot_index: Option<u32>,
    conflict_resources: Vec<String>,
    diagnostic_key_hex: Option<&str>,
) -> Result<CompiledStartupPrefixProbe, String> {
    if legs.is_empty() || amount_in.is_zero() {
        return Err("startup prefix probe requires non-empty legs and positive amount".into());
    }
    if legs[0].token_in != WETH_ADDRESS {
        return Err(format!(
            "startup prefix probe legs[0].token_in must be WETH, got {:#x}",
            legs[0].token_in
        ));
    }
    for (idx, leg) in legs.iter().enumerate() {
        if idx > 0 && leg.token_in != legs[idx - 1].token_out {
            return Err(format!("startup prefix leg {idx} token continuity mismatch"));
        }
        if leg.program_bytes.len() < 2 || leg.program_bytes[0] != 1 {
            return Err(format!("startup prefix leg {idx} invalid runtime program header"));
        }
    }

    let flow_hash = compute_runtime_settlement_flow_hash(amount_in, U256::ZERO, legs);
    let mut diagnostic_flow_hashes = Vec::with_capacity(legs.len() + 1);
    let mut scratch = [0u8; 64];
    scratch[0..32].copy_from_slice(flow_hash.as_slice());
    // Hop -1 (initial native -> WETH seed)
    scratch[32..64].fill(0xff);
    diagnostic_flow_hashes.push(keccak256(scratch));
    for idx in 0..legs.len() {
        scratch[32..64].fill(0);
        scratch[56..64].copy_from_slice(&(idx as u64).to_be_bytes());
        diagnostic_flow_hashes.push(keccak256(scratch));
    }

    let actor_checksum = executor.to_checksum(None);
    let flow_hex = format!("{flow_hash:#x}");
    let rec_hash = keccak256(format!("startup-prefix-receipt:{actor_checksum}:{flow_hex}").as_bytes());
    let recorder = Address::from_slice(&rec_hash.as_slice()[12..32]);

    let weth_str = format!("{WETH_ADDRESS:#x}");
    let rec_str = format!("{recorder:#x}");
    let bal_cd = hex_to_bytes_strict(&fast_balance_of_calldata(&format!("{executor:#x}"))?)?;
    let funding_context = legs.len() as u64;

    let static_opts = RuntimeCallOptions {
        is_static: true,
        ..RuntimeCallOptions::default()
    };
    let read_asset_bal = |p: &mut RuntimeAmountProgram, asset: Address, reg: u8| -> Result<(), String> {
        if asset.is_zero() {
            p.native_balance(reg)?;
        } else {
            p.call(&format!("{asset:#x}"), &bal_cd, &static_opts)?;
            p.load(reg, 0)?;
        }
        Ok(())
    };

    let emit_receipt = |p: &mut RuntimeAmountProgram,
                        hop: u64,
                        in_reg: u8,
                        out_reg: u8,
                        spent_reg: u8|
     -> Result<(), String> {
        let rc_cd = record_calldata_for_hop(hop);
        let opts = RuntimeCallOptions {
            patches: vec![(36, in_reg), (68, out_reg), (100, spent_reg)],
            ..RuntimeCallOptions::default()
        };
        p.call(&rec_str, &rc_cd, &opts)?;
        Ok(())
    };

    let mut program = RuntimeAmountProgram::new();
    program.diagnostic_hop(0, &diagnostic_flow_hashes[0].0)?;
    program.call(&weth_str, &bal_cd, &static_opts)?;
    program.load(1, 0)?;
    let deposit_opts = RuntimeCallOptions {
        value_reg: Some(0),
        ..RuntimeCallOptions::default()
    };
    program.call(&weth_str, &WETH_DEPOSIT_SELECTOR, &deposit_opts)?;
    program.call(&weth_str, &bal_cd, &static_opts)?;
    program.load(2, 0)?;
    program.math(RuntimeMathOp::Sub, 2, 2, 1)?;
    program.equal(2, 0)?;
    emit_receipt(&mut program, funding_context, 0, 2, 0)?;

    for (index, leg) in legs.iter().enumerate() {
        let dfh = diagnostic_flow_hashes[index + 1].0;
        let mut p = RuntimeAmountProgram::new();
        p.diagnostic_hop(0, &dfh)?;
        read_asset_bal(&mut p, leg.token_in, 1)?;
        p.math(RuntimeMathOp::Sub, 1, 1, 0)?;
        read_asset_bal(&mut p, leg.token_out, 2)?;
        p.constant(7, &BigInt::from(0u8))?;
        p.math(RuntimeMathOp::Add, 7, 0, 7)?;
        let scoped = with_runtime_hop_context(0, &dfh, &leg.program_bytes)?;
        p.run(&scoped, 0, 3, false)?;
        read_asset_bal(&mut p, leg.token_in, 4)?;
        p.math(RuntimeMathOp::Sub, 4, 4, 1)?;
        p.math(RuntimeMathOp::Sub, 5, 7, 4)?;
        read_asset_bal(&mut p, leg.token_out, 4)?;
        p.math(RuntimeMathOp::Sub, 0, 4, 2)?;
        emit_receipt(&mut p, index as u64, 7, 0, 5)?;
        let sub_bytes = p.bytes()?;
        program.run(&sub_bytes, 0, 0, false)?;
    }

    let amount_bi = BigInt::from_bytes_be(num_bigint::Sign::Plus, &amount_in.to_be_bytes::<32>());
    let script_bytes = runtime_program_script(&program.bytes()?, &amount_bi)?;
    let exec_cd = build_botvm_execute_calldata(&script_bytes);
    let batch_calldata = encode_startup_batch_single_item(amount_in, gas_cap, &exec_cd);

    let last_leg = &legs[legs.len() - 1];
    let spec = PropAmmR2ProbeSpec {
        edge_id: edge_id.to_string(),
        protocol: ProbeProtocol::StartupPrefixBatchProbe,
        from: format!("{owner:#x}"),
        to: format!("{owner:#x}"),
        data_hex: format!("0x{}", hex::encode(&batch_calldata)),
        gas_limit: gas_cap.saturating_add(500_000),
        amount_in_raw: amount_in.to_string(),
        pool_address: format!("{pool_address:#x}"),
        instance_key: instance_key.to_string(),
        token_in: format!("{:#x}", last_leg.token_in),
        token_out: format!("{:#x}", last_leg.token_out),
        recorder_address: Some(format!("{recorder:#x}")),
        diagnostic_key_hex: diagnostic_key_hex.map(str::to_string),
        diagnostic_flow_hashes: diagnostic_flow_hashes
            .iter()
            .map(|h| format!("{h:#x}"))
            .collect(),
        is_standby,
        slot_index,
        conflict_resources,
    };

    Ok(CompiledStartupPrefixProbe {
        spec,
        recorder,
        diagnostic_flow_hashes,
        batch_calldata,
    })
}

/// Compiles a declarative selector-family single-leg `RuntimeAmountProgram` via `mev-selector-vm`
/// for a real edge (`selector`, `pool_address`, `token_in`, `token_out`, optional `program_id`).
#[allow(clippy::too_many_arguments)]
pub fn compile_selector_leg_runtime_program(
    catalog: &SelectorNativeCatalog,
    selector: &str,
    pool_address: Address,
    token_in: Address,
    token_out: Address,
    executor: Address,
    source_block_number: u64,
    source_block_hash: B256,
    graph_generation: u64,
    preferred_program_id: Option<&str>,
) -> Result<Vec<u8>, String> {
    let sel_lower = normalize_key_lower(selector);
    let family = catalog
        .families
        .get(&sel_lower)
        .ok_or_else(|| format!("selector family not found in catalog: {sel_lower}"))?;
    let exec_progs = family.execution_programs();
    if exec_progs.is_empty() {
        return Err(format!("selector {sel_lower} has no execution programs"));
    }

    let pool_str = format!("{pool_address:#x}");
    let tin_str = format!("{token_in:#x}");
    let tout_str = format!("{token_out:#x}");
    let exec_str = format!("{executor:#x}");
    let (token0, token1, direction) = if token_in < token_out {
        (tin_str.clone(), tout_str.clone(), "zero-for-one")
    } else {
        (tout_str.clone(), tin_str.clone(), "one-for-zero")
    };

    let mut route_obj = IndexMap::new();
    route_obj.insert("tokenIn".into(), DeclVal::String(tin_str.clone()));
    route_obj.insert("tokenOut".into(), DeclVal::String(tout_str.clone()));
    route_obj.insert("target".into(), DeclVal::String(pool_str.clone()));
    route_obj.insert("pool".into(), DeclVal::String(pool_str.clone()));
    route_obj.insert("manager".into(), DeclVal::String(pool_str.clone()));
    route_obj.insert("instanceKey".into(), DeclVal::String(pool_str.clone()));
    route_obj.insert("direction".into(), DeclVal::String(direction.to_string()));

    let mut mgr_binding = IndexMap::new();
    mgr_binding.insert("manager".into(), DeclVal::String(pool_str.clone()));

    let mut desc_obj = IndexMap::new();
    desc_obj.insert("pool".into(), DeclVal::String(pool_str.clone()));
    desc_obj.insert("poolAddress".into(), DeclVal::String(pool_str.clone()));
    desc_obj.insert("target".into(), DeclVal::String(pool_str.clone()));
    desc_obj.insert("hub".into(), DeclVal::String(pool_str.clone()));
    desc_obj.insert("router".into(), DeclVal::String(pool_str.clone()));
    desc_obj.insert("tokenIn".into(), DeclVal::String(tin_str.clone()));
    desc_obj.insert("tokenOut".into(), DeclVal::String(tout_str.clone()));
    desc_obj.insert("token0".into(), DeclVal::String(token0));
    desc_obj.insert("token1".into(), DeclVal::String(token1));
    desc_obj.insert("instanceKey".into(), DeclVal::String(pool_str.clone()));
    desc_obj.insert("hookData".into(), DeclVal::String("0x".to_string()));
    desc_obj.insert("managerBinding".into(), DeclVal::Object(mgr_binding));

    let mut source_obj = IndexMap::new();
    source_obj.insert("number".into(), DeclVal::Number(source_block_number as f64));
    source_obj.insert("generation".into(), DeclVal::Number(graph_generation as f64));
    source_obj.insert(
        "hash".into(),
        DeclVal::String(format!("{source_block_hash:#x}")),
    );

    let mut context_obj = IndexMap::new();
    context_obj.insert(
        "blockNumber".into(),
        DeclVal::BigInt(BigInt::from(source_block_number)),
    );
    context_obj.insert("chainId".into(), DeclVal::BigInt(BigInt::from(1u64)));

    let mut input = IndexMap::new();
    input.insert("executor".into(), DeclVal::String(exec_str.clone()));
    input.insert("recipient".into(), DeclVal::String(exec_str));
    input.insert("target".into(), DeclVal::String(pool_str));
    input.insert("minAmountOut".into(), DeclVal::BigInt(BigInt::from(0u8)));
    input.insert("externalRecipient".into(), DeclVal::Bool(false));
    input.insert("directSettlement".into(), DeclVal::Bool(false));
    input.insert("deferredSettlement".into(), DeclVal::Bool(false));
    input.insert("settlementRequested".into(), DeclVal::Bool(false));
    input.insert("route".into(), DeclVal::Object(route_obj));
    input.insert("descriptor".into(), DeclVal::Object(desc_obj));
    input.insert("source".into(), DeclVal::Object(source_obj));
    input.insert("context".into(), DeclVal::Object(context_obj));

    let ordered = order_execution_programs_for_trial(family, None, preferred_program_id);
    let opts = DeclarativeExecutionOptions {
        streamline_exact_clear_approval: true,
        persistent_ensure_allowance: true,
        elide_enclosing_flow_boundary_checks: true,
        ..DeclarativeExecutionOptions::default()
    };
    let mut last_err = String::new();
    for prog in ordered {
        match CompiledSelectorProgramRuntime::compile(family, prog)
            .and_then(|rt| rt.build_projected_execution_program(&input, Some(&opts)))
            .and_then(|p| p.bytes())
        {
            Ok(bytes) if !bytes.is_empty() => return Ok(bytes),
            Ok(_) => last_err = format!("program {} produced empty bytes", prog.program_id),
            Err(e) => last_err = format!("program {}: {e}", prog.program_id),
        }
    }
    Err(format!(
        "failed to compile selector leg {sel_lower} on {pool_address:#x}: {last_err}"
    ))
}

// ============================================================================
// 3. R2 Probe Registration & `HOT_POOL` (`HighPriority`) Probe Execution
// ============================================================================

/// Validated, pre-parsed R2 probe stored lock-free in `R2OverlayCoordinator`.
#[derive(Debug, Clone)]
pub struct RegisteredProbeEntry {
    pub validated: ValidatedProbeSpec,
    pub pool_address: Address,
    pub instance_key: String,
    pub token_in: Address,
    pub token_out: Address,
    pub is_standby: bool,
    pub slot_index: Option<u32>,
    pub conflict_resources: Vec<String>,
}

impl RegisteredProbeEntry {
    pub fn from_spec(spec: &PropAmmR2ProbeSpec) -> Result<Self, String> {
        let amount_in = parse_u256_strict(&spec.amount_in_raw)
            .filter(|v| !v.is_zero())
            .ok_or_else(|| "invalid_probe_spec: invalid amount_in_raw".to_string())?;
        let pool_address = parse_address_strict(&spec.pool_address)
            .ok_or_else(|| "invalid_probe_spec: invalid pool_address".to_string())?;
        let token_in = parse_address_strict(&spec.token_in)
            .ok_or_else(|| "invalid_probe_spec: invalid token_in".to_string())?;
        let token_out = parse_address_strict(&spec.token_out)
            .ok_or_else(|| "invalid_probe_spec: invalid token_out".to_string())?;
        let (legs_len, funding_context) = if spec.diagnostic_flow_hashes.len() >= 2 {
            let n = spec.diagnostic_flow_hashes.len() - 1;
            (n, n as u64)
        } else {
            (1, 0)
        };
        let validated = parse_probe_spec(&RawProbeSpecInput {
            edge_id: spec.edge_id.clone(),
            protocol: spec.protocol,
            from_hex: Some(spec.from.clone()),
            to_hex: spec.to.clone(),
            data_hex: spec.data_hex.clone(),
            gas_limit: spec.gas_limit,
            item_gas_cap: Some(spec.gas_limit.min(DEFAULT_STARTUP_BATCH_ITEM_GAS_CAP)),
            value_wei: U256::ZERO,
            legs_len,
            funding_context,
            expected_funding_amount: amount_in,
            diagnostic_key_hex: spec.diagnostic_key_hex.clone(),
            diagnostic_flow_hashes_hex: spec.diagnostic_flow_hashes.clone(),
            recorder_hex: spec.recorder_address.clone(),
            expected_flow_hash_hex: spec.diagnostic_flow_hashes.last().cloned(),
            expected_receipt_tag_hex: None,
            observation_count: 1,
            output_words: None,
        })
        .map_err(|e| e.to_string())?;

        let instance_key = if spec.instance_key.trim().is_empty() {
            format!("{pool_address:#x}")
        } else {
            spec.instance_key.trim().to_string()
        };
        Ok(Self {
            validated,
            pool_address,
            instance_key,
            token_in,
            token_out,
            is_standby: spec.is_standby,
            slot_index: spec.slot_index,
            conflict_resources: spec.conflict_resources.clone(),
        })
    }

    pub fn to_dirty_wire(
        &self,
        edge_id: &str,
        owner_address: Address,
        gas_price: u64,
    ) -> WireMdbxDirtyEdgeInput {
        WireMdbxDirtyEdgeInput {
            id: Some(edge_id.to_string()),
            from: self.validated.from.unwrap_or(owner_address),
            to: self.validated.to,
            data: Bytes::from(self.validated.calldata.clone()),
            value: self.validated.value_wei,
            gas_limit: self.validated.gas_limit,
            gas_price: Some(gas_price),
            recorder: self.validated.recorder,
            recorder_code_bundle_id: None,
            extra_overrides: Vec::new(),
        }
    }
}

/// `C12.2B` priority-tier and config-driven stream-weight execution context carried into R2
/// probe execution (additive so existing [`R2ProbeBatchRequest`] literals remain 100% compatible).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct R2ExecutionMetadata {
    pub priority_tier: ComputePriorityTier,
    pub stream_weight: u32,
}

impl Default for R2ExecutionMetadata {
    fn default() -> Self {
        Self {
            priority_tier: ComputePriorityTier::HighPriority,
            stream_weight: DEFAULT_STREAM_WEIGHT,
        }
    }
}

impl R2ExecutionMetadata {
    #[inline]
    pub fn new(priority_tier: ComputePriorityTier, stream_weight: u32) -> Self {
        Self {
            priority_tier,
            stream_weight: stream_weight.max(1),
        }
    }

    #[inline]
    pub fn from_hot_pool_tier_and_stream(
        hot_pool_tier: HotPoolTier,
        stream_name: &str,
    ) -> Self {
        let priority_tier = match hot_pool_tier {
            HotPoolTier::HighPriority => ComputePriorityTier::HighPriority,
            HotPoolTier::BestEffortMempool => ComputePriorityTier::BestEffort,
        };
        let stream_weight = crate::scheduler::shared_compute_scheduler()
            .stream_weights()
            .weight_for(stream_name);
        Self::new(priority_tier, stream_weight)
    }
}

/// Parameters for executing a batch of R2 probes strictly on `HOT_POOL` (`HighPriority`).
pub struct R2ProbeBatchRequest<'a, P = RegisteredProbeEntry> {
    pub chain_id: u64,
    pub parent_hash: B256,
    pub graph_generation: u64,
    pub block_scope_digest: B256,
    pub target_env: WireTargetEnv,
    pub owner_address: Address,
    pub fee_recipient: FeeRecipientSpec,
    pub snapshot: &'a StreamFrameSnapshot,
    pub ownership: &'a FrameEdgeOwnership,
    pub exec_state_diff: &'a CanonicalStateDiff,
    pub state_diff_digest: B256,
    pub target_edge_ids: &'a [String],
    pub probes: &'a HashMap<String, P>,
    pub base_r2_overrides: &'a [WireMdbxAccountOverride],
    pub required_code_bundle_ids: &'a [WireBundleId],
    pub default_recorder_code_bundle_id: Option<WireBundleId>,
    pub harness_addresses: &'a [Address],
    pub deadline_ms_from_now: Option<u64>,
    pub is_replay: bool,
}

/// Detailed result of one Stage 2B.2 R2 probe batch execution on `HOT_POOL`.
#[derive(Debug, Clone)]
pub struct R2ProbeBatchOutput {
    pub fresh_positive_quotes: Vec<EdgeQuote>,
    pub failed_edge_ids: BTreeSet<String>,
    pub missing_probe_edge_ids: Vec<String>,
    pub touched_accounts_by_edge: HashMap<String, Vec<Address>>,
    pub witnessed_slots_by_edge: HashMap<String, Vec<(Address, B256)>>,
    pub exec_facts: Vec<ExecFact>,
    pub recorded_quotes: Vec<RecordedR2QuoteFact>,
    pub cache_hits: u32,
    pub witness_hits: u32,
    pub dirty_probed: u32,
    pub unwitnessed_edges: u32,
    pub executed_on_hot_pool: bool,
    pub worker_thread_name: String,
}

/// Classified error returned when a dirty R2 batch aborts or fails.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct R2ProbeBatchError {
    pub class: R2ProbeFailureClass,
    pub outcome_label: &'static str,
    pub stall_code: StallCode,
    pub message: String,
}

#[derive(Default)]
struct ScopedSimRejectStore {
    cache: R2SimRejectCache,
    head_hash: B256,
    graph_generation: u64,
    initialized: bool,
    /// Explicit pool-wide rejected `instance_key`s indexed by `execution_dependency_digest`
    /// strictly within `(head_hash, graph_generation)` (`P1-04` + `C10 P1-1`).
    /// Never populated by single-direction reverts!
    pool_wide_by_digest: HashMap<B256, HashSet<String>>,
}

impl ScopedSimRejectStore {
    fn advance_scope(&mut self, head_hash: B256, graph_generation: u64) {
        if !self.initialized
            || self.head_hash != head_hash
            || self.graph_generation != graph_generation
        {
            self.pool_wide_by_digest.clear();
            self.head_hash = head_hash;
            self.graph_generation = graph_generation;
            self.initialized = true;
        }
        self.cache.advance_scope(head_hash, graph_generation);
    }

    fn clear(&mut self) {
        self.cache.clear();
        self.pool_wide_by_digest.clear();
        self.initialized = false;
        self.head_hash = B256::ZERO;
        self.graph_generation = 0;
    }

    fn record_direction_if_eligible(
        &mut self,
        head_hash: B256,
        graph_generation: u64,
        edge_id: &str,
        execution_dependency_digest: B256,
        fact: &ExecFact,
        now_ms: u64,
    ) -> bool {
        let key = direction_reject_key(edge_id, execution_dependency_digest);
        let admitted = self
            .cache
            .record_if_eligible(head_hash, graph_generation, key, fact, now_ms);
        if admitted && !self.initialized {
            self.initialized = true;
            self.head_hash = head_hash;
            self.graph_generation = graph_generation;
        }
        admitted
    }

    fn record_pool_wide_if_eligible(
        &mut self,
        head_hash: B256,
        graph_generation: u64,
        instance_key: &str,
        execution_dependency_digest: B256,
        fact: &ExecFact,
        now_ms: u64,
    ) -> bool {
        let key = pool_wide_reject_key(instance_key, execution_dependency_digest);
        let admitted = self
            .cache
            .record_if_eligible(head_hash, graph_generation, key, fact, now_ms);
        if admitted {
            if !self.initialized {
                self.initialized = true;
                self.head_hash = head_hash;
                self.graph_generation = graph_generation;
            }
            self.pool_wide_by_digest
                .entry(execution_dependency_digest)
                .or_default()
                .insert(instance_key.to_string());
        }
        admitted
    }

    fn rejected_pool_instance_keys_for_scope(
        &self,
        head_hash: B256,
        graph_generation: u64,
        execution_dependency_digest: B256,
    ) -> HashSet<String> {
        if !self.initialized
            || self.head_hash != head_hash
            || self.graph_generation != graph_generation
        {
            return HashSet::new();
        }
        let Some(candidates) = self.pool_wide_by_digest.get(&execution_dependency_digest) else {
            return HashSet::new();
        };
        let mut out = HashSet::with_capacity(candidates.len());
        for ik in candidates {
            let key = pool_wide_reject_key(ik, execution_dependency_digest);
            if self.cache.contains(head_hash, graph_generation, &key) {
                out.insert(ik.clone());
            }
        }
        out
    }
}

/// Block-scoped side-map caching exact EVM `SLOAD` witnessed slots per `(stream_lower, edge_id)`
/// across `NativeWitnessQuoteCache` hits within `(head_hash, graph_generation)` (`RC-2b`).
#[derive(Default)]
struct ScopedWitnessedSlotsStore {
    head_hash: B256,
    graph_generation: u64,
    initialized: bool,
    by_stream: HashMap<String, HashMap<String, Vec<(Address, B256)>>>,
}

impl ScopedWitnessedSlotsStore {
    fn advance_scope(&mut self, head_hash: B256, graph_generation: u64) {
        if !self.initialized
            || self.head_hash != head_hash
            || self.graph_generation != graph_generation
        {
            self.by_stream.clear();
            self.head_hash = head_hash;
            self.graph_generation = graph_generation;
            self.initialized = true;
        }
    }

    fn clear(&mut self) {
        self.by_stream.clear();
        self.initialized = false;
        self.head_hash = B256::ZERO;
        self.graph_generation = 0;
    }

    fn lookup_cached_edges(
        &self,
        head_hash: B256,
        graph_generation: u64,
        stream_lower: &str,
        edge_ids: &[String],
        dst: &mut HashMap<String, Vec<(Address, B256)>>,
    ) {
        if !self.initialized
            || self.head_hash != head_hash
            || self.graph_generation != graph_generation
        {
            return;
        }
        let Some(by_edge) = self.by_stream.get(stream_lower) else {
            return;
        };
        for eid in edge_ids {
            if let Some(slots) = by_edge.get(eid).filter(|s| !s.is_empty()) {
                dst.insert(eid.clone(), slots.clone());
            }
        }
    }

    fn commit_edges_for_scope(
        &mut self,
        head_hash: B256,
        graph_generation: u64,
        allow_scope_rollover: bool,
        stream_lower: &str,
        entries: &HashMap<String, Vec<(Address, B256)>>,
    ) {
        if entries.is_empty() {
            return;
        }
        if !self.initialized {
            self.head_hash = head_hash;
            self.graph_generation = graph_generation;
            self.initialized = true;
        } else if self.head_hash != head_hash || self.graph_generation != graph_generation {
            if !allow_scope_rollover {
                return;
            }
            self.by_stream.clear();
            self.head_hash = head_hash;
            self.graph_generation = graph_generation;
        }
        let by_edge = self
            .by_stream
            .entry(stream_lower.to_string())
            .or_default();
        for (eid, slots) in entries {
            if !slots.is_empty() {
                by_edge.insert(eid.clone(), slots.clone());
            }
        }
    }

    #[cfg(test)]
    fn total_entries(&self) -> usize {
        self.by_stream.values().map(HashMap::len).sum()
    }
}

/// Lazily builds per-frame account & venue digest tables AT MOST ONCE per frame and ONLY when an
/// edge actually requires `compute_edge_dep_digest` (unwitnessed quote or `R2SimRejectCache`).
struct BuiltDepDigestTables {
    venue_digest_map: BTreeMap<String, B256>,
    all_acct_digests: Vec<(Address, B256)>,
    acct_digest_map: HashMap<Address, B256>,
}

struct LazyDepDigestCtx<'a> {
    snapshot: &'a StreamFrameSnapshot,
    ownership: &'a FrameEdgeOwnership,
    exec_state_diff: &'a CanonicalStateDiff,
    fee_recipient: FeeRecipientSpec,
    fallback_digest: B256,
    tables: Option<BuiltDepDigestTables>,
}

impl<'a> LazyDepDigestCtx<'a> {
    fn new(
        snapshot: &'a StreamFrameSnapshot,
        ownership: &'a FrameEdgeOwnership,
        exec_state_diff: &'a CanonicalStateDiff,
        fee_recipient: FeeRecipientSpec,
        fallback_digest: B256,
    ) -> Self {
        Self {
            snapshot,
            ownership,
            exec_state_diff,
            fee_recipient,
            fallback_digest,
            tables: None,
        }
    }

    fn compute_for_edge(&mut self, edge_id: &str, reg: &RegisteredProbeEntry) -> B256 {
        let tables = self.tables.get_or_insert_with(|| {
            let venue_digest_map: BTreeMap<String, B256> = self
                .snapshot
                .venues
                .iter()
                .map(|v| {
                    (
                        v.venue_key.clone(),
                        parse_b256_strict(&v.input_digest)
                            .unwrap_or_else(|| keccak256(v.input_digest.as_bytes())),
                    )
                })
                .collect();
            let all_acct_digests: Vec<(Address, B256)> = self
                .exec_state_diff
                .accounts
                .iter()
                .map(|(&a, ac)| (a, ac.compute_direct_digest(a)))
                .collect();
            let acct_digest_map: HashMap<Address, B256> = all_acct_digests.iter().copied().collect();
            BuiltDepDigestTables {
                venue_digest_map,
                all_acct_digests,
                acct_digest_map,
            }
        });
        compute_edge_dep_digest(
            edge_id,
            reg,
            self.fee_recipient,
            self.ownership,
            &tables.venue_digest_map,
            &tables.all_acct_digests,
            &tables.acct_digest_map,
            self.fallback_digest,
        )
    }
}

/// Per-stream witness cache wrapper tracking last synced `(block_scope_digest, epoch_token)` so
/// late write-backs from older blocks can NEVER wipe a newer block's witness cache (`C12.0`).
struct GuardedStreamWitnessCache {
    cache: NativeWitnessQuoteCache,
    last_scope_digest: Option<B256>,
    last_epoch_token: Option<WitnessCacheEpochToken>,
}

impl GuardedStreamWitnessCache {
    fn new(stream_name: &str) -> Self {
        Self {
            cache: NativeWitnessQuoteCache::new(stream_name),
            last_scope_digest: None,
            last_epoch_token: None,
        }
    }

    fn sync_scope_if_current(
        &mut self,
        store: &NativePropAmmOverlayStore,
        scope_digest: B256,
        expected_epoch: WitnessCacheEpochToken,
    ) -> bool {
        if self
            .cache
            .sync_scope_if_current(store, scope_digest, expected_epoch)
        {
            self.last_scope_digest = Some(scope_digest);
            self.last_epoch_token = Some(expected_epoch);
            true
        } else {
            false
        }
    }
}

/// Stateful R2 probe executor owning strictly per-stream [`NativeWitnessQuoteCache`] (`P0-01`
/// `fee_recipient`-bound), `R2SimRejectCache`, and block-scoped per-edge witnessed slots (`RC-2b`).
pub struct R2ProbeExecutor {
    revm_core: Arc<RevmCoreInner>,
    /// Per-stream `Arc<Mutex<GuardedStreamWitnessCache>>` so concurrent streams (`bombora` vs
    /// `titan-eu`) acquire the outer map lock ONLY for an O(1) lookup/clone, NEVER share
    /// witnesses across streams (`P0-01` / `P0-03`), and NEVER contend across streams!
    witness_caches: Mutex<HashMap<String, Arc<Mutex<GuardedStreamWitnessCache>>>>,
    sim_reject_cache: Mutex<ScopedSimRejectStore>,
    witnessed_slots_store: Mutex<ScopedWitnessedSlotsStore>,
}

impl R2ProbeExecutor {
    pub fn new(revm_core: Arc<RevmCoreInner>) -> Self {
        Self {
            revm_core,
            witness_caches: Mutex::new(HashMap::new()),
            sim_reject_cache: Mutex::new(ScopedSimRejectStore::default()),
            witnessed_slots_store: Mutex::new(ScopedWitnessedSlotsStore::default()),
        }
    }

    #[inline]
    fn stream_witness_cache(
        &self,
        stream_lower: &str,
        stream_name: &str,
    ) -> Arc<Mutex<GuardedStreamWitnessCache>> {
        let mut caches = lock_unpoisoned(&self.witness_caches);
        if let Some(existing) = caches.get(stream_lower) {
            return Arc::clone(existing);
        }
        let created = Arc::new(Mutex::new(GuardedStreamWitnessCache::new(stream_name)));
        caches.insert(stream_lower.to_string(), Arc::clone(&created));
        created
    }

    /// Returns `(entry_count, invalidations)` for `stream_name`'s witness cache (`C12.0`).
    pub fn stream_witness_cache_stats(&self, stream_name: &str) -> (usize, u64) {
        let key = normalize_key_lower(stream_name);
        let cache_opt = lock_unpoisoned(&self.witness_caches).get(&key).cloned();
        match cache_opt {
            Some(c) => {
                let g = lock_unpoisoned(&c);
                (g.cache.len(), g.cache.invalidations())
            }
            None => (0, 0),
        }
    }

    /// Test-only helper allowing self-contained unit tests to populate a stream's
    /// `NativeWitnessQuoteCache` for a specific block scope without requiring live SQLite fixtures.
    #[cfg(test)]
    pub(crate) fn seed_stream_witness_quote_for_test(
        &self,
        stream_name: &str,
        overlay_store: &NativePropAmmOverlayStore,
        scope_digest: B256,
        edge_id: &str,
        dep_digest: B256,
        quote: (U256, U256),
    ) {
        let (amount_in, amount_out) = quote;
        let stream_lower = normalize_key_lower(stream_name);
        let stream_wcache = self.stream_witness_cache(&stream_lower, stream_name);
        let mut wcache = lock_unpoisoned(&stream_wcache);
        let tok = overlay_store.current_witness_epoch(&stream_lower);
        let _ = wcache.sync_scope_if_current(overlay_store, scope_digest, tok);
        wcache.cache.commit_quoted_with_touched(
            edge_id.to_string(),
            dep_digest,
            amount_in,
            amount_out,
            None,
            Vec::new(),
        );
    }

    #[inline]
    pub fn revm_core(&self) -> &Arc<RevmCoreInner> {
        &self.revm_core
    }

    pub fn advance_block_scope(&self, head_hash: B256, graph_generation: u64) {
        lock_unpoisoned(&self.sim_reject_cache).advance_scope(head_hash, graph_generation);
        lock_unpoisoned(&self.witnessed_slots_store).advance_scope(head_hash, graph_generation);
    }

    pub fn clear_for_new_head(&self) {
        lock_unpoisoned(&self.sim_reject_cache).clear();
        lock_unpoisoned(&self.witnessed_slots_store).clear();
    }

    #[cfg(test)]
    pub(crate) fn witnessed_slots_store_len(&self) -> usize {
        lock_unpoisoned(&self.witnessed_slots_store).total_entries()
    }

    /// Returns `true` iff `edge_id` (or an explicit pool-wide invalidation on `instance_key`)
    /// is negatively cached for `(head_hash, graph_generation, execution_dependency_digest)` (`P1-04`).
    ///
    /// A single-direction revert on `A -> B` NEVER triggers rejection for opposite direction `B -> A`
    /// on the same pool!
    pub fn is_direction_rejected(
        &self,
        head_hash: B256,
        graph_generation: u64,
        edge_id: &str,
        instance_key: Option<&str>,
        execution_dependency_digest: B256,
    ) -> bool {
        let dir_key = direction_reject_key(edge_id, execution_dependency_digest);
        let guard = lock_unpoisoned(&self.sim_reject_cache);
        if guard.cache.contains(head_hash, graph_generation, &dir_key) {
            return true;
        }
        if let Some(ik) = instance_key {
            let pool_key = pool_wide_reject_key(ik, execution_dependency_digest);
            if guard.cache.contains(head_hash, graph_generation, &pool_key) {
                return true;
            }
        }
        false
    }

    /// Returns `true` ONLY when explicit pool-wide invalidation evidence exists for `instance_key`
    /// under `(head_hash, graph_generation, execution_dependency_digest)` (`P1-04`).
    pub fn is_pool_rejected(
        &self,
        head_hash: B256,
        graph_generation: u64,
        instance_key: &str,
        execution_dependency_digest: B256,
    ) -> bool {
        let key = pool_wide_reject_key(instance_key, execution_dependency_digest);
        lock_unpoisoned(&self.sim_reject_cache)
            .cache
            .contains(head_hash, graph_generation, &key)
    }

    /// Returns ONLY explicit pool-wide rejected `instance_key`s matching
    /// `(head_hash, graph_generation, execution_dependency_digest)` (`C10 P1-1`).
    ///
    /// Strictly preserves `P1-04` direction isolation: single-direction reverts recorded via
    /// [`Self::record_direction_reject_if_eligible`] or R2 probe execution NEVER appear in the
    /// returned set!
    pub fn rejected_pool_instance_keys_for_scope(
        &self,
        head_hash: B256,
        graph_generation: u64,
        execution_dependency_digest: B256,
    ) -> HashSet<String> {
        lock_unpoisoned(&self.sim_reject_cache).rejected_pool_instance_keys_for_scope(
            head_hash,
            graph_generation,
            execution_dependency_digest,
        )
    }

    pub fn sim_reject_len(&self) -> usize {
        lock_unpoisoned(&self.sim_reject_cache).cache.len()
    }

    /// Records a direction-scoped rejection strictly bound to `(edge_id, execution_dependency_digest,
    /// head_hash, graph_generation)` via R-05 `ExecFact` eligibility (`P1-04`).
    ///
    /// Does NOT spread to opposite directions on the same pool.
    pub fn record_direction_reject_if_eligible(
        &self,
        head_hash: B256,
        graph_generation: u64,
        edge_id: &str,
        execution_dependency_digest: B256,
        fact: &ExecFact,
        clock: &dyn RuntimeClock,
    ) -> bool {
        let now_ms = clock.now_unix_ms();
        lock_unpoisoned(&self.sim_reject_cache).record_direction_if_eligible(
            head_hash,
            graph_generation,
            edge_id,
            execution_dependency_digest,
            fact,
            now_ms,
        )
    }

    /// Records an explicit pool-wide rejection ONLY when pool-level invalidation evidence exists
    /// (gated strictly by R-05 `ExecFact` eligibility, `P1-04`).
    pub fn record_pool_wide_reject_if_eligible(
        &self,
        head_hash: B256,
        graph_generation: u64,
        instance_key: &str,
        execution_dependency_digest: B256,
        fact: &ExecFact,
        clock: &dyn RuntimeClock,
    ) -> bool {
        let now_ms = clock.now_unix_ms();
        lock_unpoisoned(&self.sim_reject_cache).record_pool_wide_if_eligible(
            head_hash,
            graph_generation,
            instance_key,
            execution_dependency_digest,
            fact,
            now_ms,
        )
    }

    /// Directly records an `ExecFact` into `R2SimRejectCache` strictly via R-05 authority
    /// (`ZeroOut`, `Halt`, `TimedOut`, `NotRun`, `InfraError` are NEVER admitted!).
    ///
    /// Uses explicit pool-wide scope when invoked directly with `instance_key`; single-direction
    /// probe execution strictly uses [`Self::record_direction_reject_if_eligible`] (`P1-04`).
    pub fn record_reject_if_eligible(
        &self,
        head_hash: B256,
        graph_generation: u64,
        instance_key: &str,
        state_diff_digest: B256,
        fact: &ExecFact,
        clock: &dyn RuntimeClock,
    ) -> bool {
        self.record_pool_wide_reject_if_eligible(
            head_hash,
            graph_generation,
            instance_key,
            state_diff_digest,
            fact,
            clock,
        )
    }

    /// Executes R2 probes strictly on `HOT_POOL` (`HotPoolTier::HighPriority`, R-29) with:
    /// - R-04 aligned `fee_recipient` & `dep_digest`;
    /// - R-05 `ExecFact` sole gatekeeper for `R2SimRejectCache` & negative witness cache;
    /// - R-06 complete `touched_accounts` preservation on witness cache hits;
    /// - R-23 `stale_tip:` / superseded-context classification as `Preempted`, NEVER `r2_infra_error`.
    pub fn execute_batch_on_hot_pool<P: Borrow<RegisteredProbeEntry>>(
        &self,
        req: &R2ProbeBatchRequest<'_, P>,
        overlay_store: &NativePropAmmOverlayStore,
        cancel_flag: &AtomicBool,
        is_context_current: impl Fn() -> bool + Sync,
        clock: &dyn RuntimeClock,
    ) -> Result<R2ProbeBatchOutput, R2ProbeBatchError> {
        self.execute_batch_on_hot_pool_with_tier(
            req,
            HotPoolTier::HighPriority,
            overlay_store,
            cancel_flag,
            is_context_current,
            clock,
        )
    }

    /// Tier-aware R2 probe batch execution (`P1-02`, R-29): enforces fail-closed R-29 admission via
    /// `try_acquire_hot_pool_permit(hot_pool_tier)` so `BestEffortMempool` tasks NEVER escalate
    /// to `HotPoolTier::HighPriority`, and dispatches flatly without outer Rayon `.install()`!
    pub fn execute_batch_on_hot_pool_with_tier<P: Borrow<RegisteredProbeEntry>>(
        &self,
        req: &R2ProbeBatchRequest<'_, P>,
        hot_pool_tier: HotPoolTier,
        overlay_store: &NativePropAmmOverlayStore,
        cancel_flag: &AtomicBool,
        is_context_current: impl Fn() -> bool + Sync,
        clock: &dyn RuntimeClock,
    ) -> Result<R2ProbeBatchOutput, R2ProbeBatchError> {
        self.execute_batch_on_hot_pool_with_tier_and_permit_held(
            req,
            hot_pool_tier,
            false,
            overlay_store,
            cancel_flag,
            is_context_current,
            clock,
        )
    }

    /// Tier-aware R2 probe batch execution with optional `permit_already_held` (`P1-02`):
    /// when `permit_already_held == true`, skips double-acquiring a second R-29 permit and calls
    /// `revm_core` directly without outer Rayon `.install()` nesting.
    #[allow(clippy::too_many_arguments)]
    pub fn execute_batch_on_hot_pool_with_tier_and_permit_held<P: Borrow<RegisteredProbeEntry>>(
        &self,
        req: &R2ProbeBatchRequest<'_, P>,
        hot_pool_tier: HotPoolTier,
        permit_already_held: bool,
        overlay_store: &NativePropAmmOverlayStore,
        cancel_flag: &AtomicBool,
        is_context_current: impl Fn() -> bool + Sync,
        clock: &dyn RuntimeClock,
    ) -> Result<R2ProbeBatchOutput, R2ProbeBatchError> {
        self.execute_frame_r2_probes_with_parsed_diff_and_cancel(
            req,
            req.exec_state_diff,
            hot_pool_tier,
            permit_already_held,
            overlay_store,
            Some(cancel_flag),
            is_context_current,
            clock,
        )
    }

    /// Executes one frame's R2 probes using a pre-parsed [`CanonicalStateDiff`] (e.g. retrieved
    /// in ~10 ns from `GuardedOverlayStore::cached_state_diff`, ZERO hex parsing inside `r2_ms`!)
    /// and an optional cooperative `cancel_flag`:
    /// - Hoists `is_witness_epoch_valid` ONCE per frame (removing ~280 `overlay_store` `RwLock::read`
    ///   acquisitions/frame);
    /// - Skips `0.000%`-hit `compute_edge_dep_digest` before witness lookup (computing `dep_digest`
    ///   lazily ONLY on unwitnessed quotes or `R2SimRejectCache` recording);
    /// - Keeps `P0-01` `fee_recipient` witness binding & per-stream isolation 100% intact!
    #[allow(clippy::too_many_arguments)]
    pub fn execute_frame_r2_probes_with_parsed_diff_and_cancel<P: Borrow<RegisteredProbeEntry>>(
        &self,
        req: &R2ProbeBatchRequest<'_, P>,
        parsed_state_diff: &CanonicalStateDiff,
        hot_pool_tier: HotPoolTier,
        permit_already_held: bool,
        overlay_store: &NativePropAmmOverlayStore,
        cancel_flag: Option<&AtomicBool>,
        is_context_current: impl Fn() -> bool + Sync,
        clock: &dyn RuntimeClock,
    ) -> Result<R2ProbeBatchOutput, R2ProbeBatchError> {
        let exec_meta = R2ExecutionMetadata::from_hot_pool_tier_and_stream(
            hot_pool_tier,
            &req.snapshot.stream_name,
        );
        self.execute_frame_r2_probes_with_metadata_and_cancel(
            req,
            parsed_state_diff,
            hot_pool_tier,
            exec_meta,
            permit_already_held,
            overlay_store,
            cancel_flag,
            is_context_current,
            clock,
        )
    }

    /// `C12.2B` stage- & stream-weight-aware R2 probe execution entrypoint carrying explicit
    /// [`R2ExecutionMetadata`] (`priority_tier`, config-driven `stream_weight`) with ZERO outer
    /// Rayon `.install()` nesting!
    #[allow(clippy::too_many_arguments)]
    pub fn execute_frame_r2_probes_with_metadata_and_cancel<P: Borrow<RegisteredProbeEntry>>(
        &self,
        req: &R2ProbeBatchRequest<'_, P>,
        parsed_state_diff: &CanonicalStateDiff,
        hot_pool_tier: HotPoolTier,
        exec_meta: R2ExecutionMetadata,
        permit_already_held: bool,
        overlay_store: &NativePropAmmOverlayStore,
        cancel_flag: Option<&AtomicBool>,
        is_context_current: impl Fn() -> bool + Sync,
        clock: &dyn RuntimeClock,
    ) -> Result<R2ProbeBatchOutput, R2ProbeBatchError> {
        let is_cancelled = || cancel_flag.is_some_and(|f| f.load(Ordering::Acquire));

        // C12.0 Entry cancel & context guard BEFORE touching `stream_wcache` or calling
        // `wcache.sync_scope`: a stale or already-cancelled frame from block `N` MUST NEVER wipe
        // block `N+1`'s witness cache even on 100%-cache-hit frames!
        let cancelled_at_entry = is_cancelled();
        let context_ok_at_entry = is_context_current();
        if cancelled_at_entry || !context_ok_at_entry {
            let (class, outcome_label, stall_code, message) = if cancelled_at_entry {
                (
                    R2ProbeFailureClass::ActivePreempted,
                    "preempted",
                    StallCode::DropR2Preempted,
                    "cancelled_before_r2".to_string(),
                )
            } else {
                (
                    R2ProbeFailureClass::StaleEpochOrContext,
                    "stale_context",
                    StallCode::DropR2Preempted,
                    "stale_context_before_r2".to_string(),
                )
            };
            return Err(R2ProbeBatchError {
                class,
                outcome_label,
                stall_code,
                message,
            });
        }

        let stream_lower = normalize_key_lower(&req.snapshot.stream_name);
        let entry_witness_epoch = overlay_store.current_witness_epoch(&stream_lower);
        let frame_diff_digest = if req.state_diff_digest != B256::ZERO {
            req.state_diff_digest
        } else {
            parsed_state_diff.compute_full_digest()
        };
        let mut lazy_dep_ctx = LazyDepDigestCtx::new(
            req.snapshot,
            req.ownership,
            parsed_state_diff,
            req.fee_recipient,
            req.state_diff_digest,
        );

        let mut fresh_positive_quotes = Vec::new();
        let mut failed_edge_ids = BTreeSet::new();
        let mut missing_probe_edge_ids = Vec::new();
        let mut touched_accounts_by_edge: HashMap<String, Vec<Address>> = HashMap::new();
        let mut witnessed_slots_by_edge: HashMap<String, Vec<(Address, B256)>> = HashMap::new();
        let mut cached_hit_edge_ids: Vec<String> = Vec::new();
        let mut exec_facts = Vec::new();
        let mut recorded_quotes = Vec::new();
        let mut cache_hits = 0u32;
        let mut witness_hits = 0u32;
        let mut unwitnessed_edges = 0u32;
        let mut dirty_batch: Vec<(String, &RegisteredProbeEntry)> = Vec::new();

        let stream_wcache = self.stream_witness_cache(&stream_lower, &req.snapshot.stream_name);
        {
            let mut wcache_guard = lock_unpoisoned(&stream_wcache);
            let cur_tok = overlay_store.current_witness_epoch(&stream_lower);
            let cancelled_in_lock = is_cancelled();
            let context_ok_in_lock = is_context_current();
            if cancelled_in_lock || !context_ok_in_lock || cur_tok != entry_witness_epoch {
                let (class, outcome_label, stall_code, message) = if cancelled_in_lock {
                    (
                        R2ProbeFailureClass::ActivePreempted,
                        "preempted",
                        StallCode::DropR2Preempted,
                        "cancelled_before_r2".to_string(),
                    )
                } else {
                    (
                        R2ProbeFailureClass::StaleEpochOrContext,
                        "stale_context",
                        StallCode::DropR2Preempted,
                        "stale_context_before_r2".to_string(),
                    )
                };
                return Err(R2ProbeBatchError {
                    class,
                    outcome_label,
                    stall_code,
                    message,
                });
            }
            if !wcache_guard.sync_scope_if_current(overlay_store, req.block_scope_digest, cur_tok) {
                return Err(R2ProbeBatchError {
                    class: R2ProbeFailureClass::StaleEpochOrContext,
                    outcome_label: "stale_context",
                    stall_code: StallCode::DropR2Preempted,
                    message: "stale_context_before_r2".to_string(),
                });
            }
            let wcache = &mut wcache_guard.cache;
            // Hoist `is_witness_epoch_valid` and `has_any_non_storage_override` ONCE per frame
            // instead of scanning per-edge (~280x/frame -> 1x/frame)!
            let epoch_valid = wcache.is_epoch_valid(overlay_store);
            let diff_has_non_storage_override = parsed_state_diff.has_any_non_storage_override();

            for eid in req.target_edge_ids {
                let Some(reg_entry) = req.probes.get(eid) else {
                    if !missing_probe_edge_ids.contains(eid) {
                        missing_probe_edge_ids.push(eid.clone());
                    }
                    failed_edge_ids.insert(eid.clone());
                    recorded_quotes.push(r2_quote_fact(
                        eid,
                        RecordedR2QuoteSource::Failed,
                        None,
                        None,
                        None,
                        Some("missing_preregistered_probe_spec".into()),
                    ));
                    continue;
                };
                let reg: &RegisteredProbeEntry = reg_entry.borrow();
                let hit_opt = if epoch_valid {
                    wcache.lookup_prevalidated_with_non_storage_flag_lazy(
                        eid,
                        frame_diff_digest,
                        parsed_state_diff,
                        diff_has_non_storage_override,
                        req.fee_recipient,
                        || lazy_dep_ctx.compute_for_edge(eid, reg),
                    )
                } else {
                    None
                };
                if let Some(hit) = hit_opt {
                    cache_hits = cache_hits.saturating_add(1);
                    if hit.is_witness_hit {
                        witness_hits = witness_hits.saturating_add(1);
                    }
                    cached_hit_edge_ids.push(eid.clone());
                    // R-06: ALWAYS preserve complete touched_accounts on witness cache hit!
                    if !hit.touched_accounts.is_empty() {
                        touched_accounts_by_edge.insert(eid.clone(), hit.touched_accounts);
                    }
                    match hit.status {
                        WitnessCachedEdgeStatus::Quoted {
                            amount_in,
                            amount_out,
                        } => {
                            fresh_positive_quotes.push(EdgeQuote::new(
                                eid.clone(),
                                amount_in,
                                amount_out,
                            ));
                            exec_facts.push(ExecFact::PositiveGross {
                                gross_profit_wei: amount_out,
                                amount_in_wei: amount_in,
                                gas_used: 0,
                                pre_profit_token_balance: None,
                            });
                            recorded_quotes.push(r2_quote_fact(
                                eid,
                                RecordedR2QuoteSource::Cached,
                                Some((amount_in, amount_out)),
                                None,
                                Some(false),
                                None,
                            ));
                        }
                        WitnessCachedEdgeStatus::VerifiedRevert { reason } => {
                            failed_edge_ids.insert(eid.clone());
                            recorded_quotes.push(r2_quote_fact(
                                eid,
                                RecordedR2QuoteSource::Cached,
                                None,
                                None,
                                Some(false),
                                Some(reason),
                            ));
                        }
                    }
                } else {
                    dirty_batch.push((eid.clone(), reg));
                }
            }
        }

        // RC-2b: Populate witnessed slots for NativeWitnessQuoteCache hits in a single lock
        // acquisition (never nested with `stream_wcache`).
        if !cached_hit_edge_ids.is_empty() {
            lock_unpoisoned(&self.witnessed_slots_store).lookup_cached_edges(
                req.parent_hash,
                req.graph_generation,
                &stream_lower,
                &cached_hit_edge_ids,
                &mut witnessed_slots_by_edge,
            );
        }

        let dirty_probed = dirty_batch.len() as u32;
        let mut executed_on_hot_pool = false;
        let mut worker_thread_name = String::new();

        if !dirty_batch.is_empty() {
            let cancelled_before_dirty = is_cancelled();
            let context_ok_before_dirty = is_context_current();
            if cancelled_before_dirty || !context_ok_before_dirty {
                let (class, outcome_label, stall_code, message) = if cancelled_before_dirty {
                    (
                        R2ProbeFailureClass::ActivePreempted,
                        "preempted",
                        StallCode::DropR2Preempted,
                        "cancelled_before_r2".to_string(),
                    )
                } else {
                    (
                        R2ProbeFailureClass::StaleEpochOrContext,
                        "stale_context",
                        StallCode::DropR2Preempted,
                        "stale_context_before_r2".to_string(),
                    )
                };
                return Err(R2ProbeBatchError {
                    class,
                    outcome_label,
                    stall_code,
                    message,
                });
            }

            let wire_req = WireMdbxDirtyEdgeReq {
                chain_id: req.chain_id,
                parent_hash: req.parent_hash,
                target_env: req.target_env.clone(),
                blob_base_fee: None,
                required_code_bundle_ids: req.required_code_bundle_ids.to_vec(),
                // C11: Pass `base_r2_overrides` directly and let `revm_core` merge
                // `parsed_state_diff` directly onto `L0Overlay` (ZERO intermediate
                // `Vec<WireMdbxAccountOverride>` allocation/copy!).
                shared_state_overrides: req.base_r2_overrides.to_vec(),
                default_recorder_code_bundle_id: req.default_recorder_code_bundle_id.clone(),
                harness_addresses: req.harness_addresses.to_vec(),
                edges: dirty_batch
                    .iter()
                    .map(|(eid, reg)| {
                        reg.to_dirty_wire(eid, req.owner_address, req.target_env.base_fee_per_gas)
                    })
                    .collect(),
                max_threads: Some(hot_pool_threads()),
                // C12.0 Zero-Dual-Track (#827): ALWAYS honor `req.deadline_ms_from_now` uniformly
                // regardless of `req.is_replay` so offline & live execute the exact same R2
                // timeout/cancel path!
                deadline_ms_from_now: req.deadline_ms_from_now.map(|d| d.max(1)),
                skip_witness: false,
                touched_accounts_aware: true,
            };

            let revm = Arc::clone(&self.revm_core);
            // C12.2B / R-29: Enforce fail-closed R-29 admission via `try_acquire_hot_pool_permit`
            // ONLY when `!permit_already_held`, holding the guard across the direct call — NEVER
            // wrapping the call in outer Rayon `.install(...)` which pins a compute thread while
            // `revm_core` dispatches flat items across workers!
            let _hot_pool_permit = if permit_already_held {
                None
            } else {
                Some(try_acquire_hot_pool_permit(hot_pool_tier).map_err(|rej| {
                    R2ProbeBatchError {
                        class: R2ProbeFailureClass::DeadlineOrAborted,
                        outcome_label: "deadline_or_aborted",
                        stall_code: StallCode::AbortEvalDeadline,
                        message: format!("hot_pool_rejected:{rej:?}"),
                    }
                })?)
            };
            let r2_hint = mev_revm::FlatExecHint::r2()
                .with_tier(exec_meta.priority_tier)
                .with_stream_weight(exec_meta.stream_weight);
            let hot_resp = mev_revm::with_flat_exec_hint(r2_hint, || {
                revm.run_dirty_edges_inproc_with_state_diff_and_cancel(
                    &wire_req,
                    Some(parsed_state_diff),
                    cancel_flag,
                )
            });
            drop(_hot_pool_permit);

            let (resp, batch_cancelled) = match hot_resp {
                Ok(r) if r.ok => (r, false),
                Ok(r) if r.cancelled => (r, true),
                Ok(r) => {
                    let raw_msg = r
                        .fallback_reason
                        .unwrap_or_else(|| "r2_mdbx_not_ok".to_string());
                    let msg = if r.stale_tip
                        || raw_msg.contains("stale_tip:")
                        || raw_msg.starts_with("revm_infra_error:")
                    {
                        raw_msg
                    } else {
                        format!("revm_infra_error:r2_probe:{raw_msg}")
                    };
                    let (class, outcome_label, stall_code) =
                        classify_r2_probe_error(&msg, is_context_current(), is_cancelled());
                    return Err(R2ProbeBatchError {
                        class,
                        outcome_label,
                        stall_code,
                        message: msg,
                    });
                }
                Err(raw_msg) => {
                    let msg = if raw_msg.contains("stale_tip:")
                        || raw_msg.starts_with("revm_infra_error:")
                    {
                        raw_msg
                    } else {
                        format!("revm_infra_error:r2_probe:{raw_msg}")
                    };
                    let (class, outcome_label, stall_code) =
                        classify_r2_probe_error(&msg, is_context_current(), is_cancelled());
                    return Err(R2ProbeBatchError {
                        class,
                        outcome_label,
                        stall_code,
                        message: msg,
                    });
                }
            };

            // C12.2B: `revm_core` dispatches flat dirty-edge items onto `mev-hot-*` workers
            // (enforced fail-closed by `MdbxThreadPolicy::StrictPoolOnly`), reporting the exact
            // worker thread name on `DirtyEdgeDetailedResp` rather than the coordinator thread.
            worker_thread_name = resp.worker_thread_name.clone();
            executed_on_hot_pool = !wire_req.skip_witness
                && (worker_thread_name.starts_with("mev-hot-")
                    || (worker_thread_name.is_empty()
                        && (resp.threads_used > 0 || !resp.results.is_empty())));

            // P0-02: Never silently swallow MDBX / thread-policy infra errors returned inside
            // individual wire results into ordinary failed edges.
            for ((eid, _), det) in dirty_batch.iter().zip(resp.results.iter()) {
                if !det.wire.ok {
                    if let Some(ref err_msg) = det.wire.error {
                        if err_msg != "cancelled" && is_r2_fatal_infra_message(err_msg) {
                            let msg = format!("revm_infra_error:r2_probe:{eid}:{err_msg}");
                            let (class, outcome_label, stall_code) =
                                classify_r2_probe_error(&msg, is_context_current(), is_cancelled());
                            return Err(R2ProbeBatchError {
                                class,
                                outcome_label,
                                stall_code,
                                message: msg,
                            });
                        }
                    }
                }
            }

            // C12.0 Late write-back scope guard: BEFORE locking `stream_wcache` or calling
            // `wcache.sync_scope`, verify `is_context_current()`, witness epoch continuity, AND
            // block scope match! If the block already advanced, skip witness & reject commit
            // cleanly WITHOUT touching `wcache` (preventing late block N frames from wiping
            // block N+1's witness cache!).
            let context_still_current = is_context_current();
            let current_witness_epoch = overlay_store.current_witness_epoch(&stream_lower);
            let witness_epoch_unchanged = current_witness_epoch == entry_witness_epoch;
            let (sim_reject_initialized, sim_scope_still_matches) = {
                let rej = lock_unpoisoned(&self.sim_reject_cache);
                (
                    rej.initialized,
                    !rej.initialized || rej.head_hash == req.block_scope_digest,
                )
            };
            let can_commit_witnesses =
                context_still_current && witness_epoch_unchanged && sim_scope_still_matches;

            let mut any_item_timed_out = false;
            let mut late_scope_synced = false;
            let mut reject_candidates: Vec<(String, B256, ExecFact)> = Vec::new();
            let mut dirty_witnessed_slots: HashMap<String, Vec<(Address, B256)>> = HashMap::new();
            if can_commit_witnesses {
                let mut wcache_guard = lock_unpoisoned(&stream_wcache);
                let still_same_scope = is_context_current()
                    && overlay_store.current_witness_epoch(&stream_lower) == entry_witness_epoch
                    && wcache_guard
                        .last_scope_digest
                        .is_none_or(|d| d == req.block_scope_digest);
                if still_same_scope
                    && wcache_guard.sync_scope_if_current(
                        overlay_store,
                        req.block_scope_digest,
                        entry_witness_epoch,
                    )
                {
                    late_scope_synced = true;
                    let wcache = &mut wcache_guard.cache;

                    for ((eid, reg), det) in dirty_batch.iter().zip(resp.results.iter()) {
                        if !det.wire.ok {
                            if det.wire.error.as_deref() == Some("cancelled") {
                                continue;
                            }
                            if det
                                .wire
                                .error
                                .as_deref()
                                .is_some_and(is_per_item_timeout_error)
                            {
                                any_item_timed_out = true;
                                exec_facts.push(ExecFact::TimedOut);
                                recorded_quotes.push(r2_quote_fact(
                                    eid,
                                    RecordedR2QuoteSource::Deferred,
                                    None,
                                    Some(det.wire.witnessed_slots.len() as u64),
                                    Some(det.wire.unwitnessed_account_read),
                                    det.wire.error.clone(),
                                ));
                                continue;
                            }
                        }
                        if let Some(triple) = process_dirty_outcome(
                            eid,
                            frame_diff_digest,
                            reg,
                            det,
                            parsed_state_diff,
                            req.fee_recipient,
                            &mut lazy_dep_ctx,
                            wcache,
                            &mut fresh_positive_quotes,
                            &mut failed_edge_ids,
                            &mut touched_accounts_by_edge,
                            &mut dirty_witnessed_slots,
                            &mut exec_facts,
                            &mut recorded_quotes,
                            &mut unwitnessed_edges,
                        ) {
                            reject_candidates.push(triple);
                        }
                    }
                }
            }

            if can_commit_witnesses && late_scope_synced && !dirty_witnessed_slots.is_empty() {
                if is_context_current()
                    && overlay_store.current_witness_epoch(&stream_lower) == entry_witness_epoch
                {
                    lock_unpoisoned(&self.witnessed_slots_store).commit_edges_for_scope(
                        req.parent_hash,
                        req.graph_generation,
                        !sim_reject_initialized,
                        &stream_lower,
                        &dirty_witnessed_slots,
                    );
                }
                witnessed_slots_by_edge.extend(dirty_witnessed_slots);
            }

            if can_commit_witnesses && !reject_candidates.is_empty() {
                let now_ms = clock.now_unix_ms();
                let mut rej = lock_unpoisoned(&self.sim_reject_cache);
                if !rej.initialized || rej.head_hash == req.block_scope_digest {
                    for (edge_id, dep_digest, fact) in reject_candidates {
                        // P1-04: key strictly by failing direction (`edge_id`) + execution dependency digest,
                        // NEVER by whole-pool `instance_key`!
                        let _ = rej.record_direction_if_eligible(
                            req.parent_hash,
                            req.graph_generation,
                            &edge_id,
                            dep_digest,
                            &fact,
                            now_ms,
                        );
                    }
                }
            }

            if batch_cancelled || is_cancelled() {
                return Err(R2ProbeBatchError {
                    class: R2ProbeFailureClass::ActivePreempted,
                    outcome_label: "preempted",
                    stall_code: StallCode::DropR2Preempted,
                    message: "cancelled_in_r2".into(),
                });
            }
            if !context_still_current
                || !witness_epoch_unchanged
                || !sim_scope_still_matches
                || !late_scope_synced
            {
                return Err(R2ProbeBatchError {
                    class: R2ProbeFailureClass::StaleEpochOrContext,
                    outcome_label: "stale_context",
                    stall_code: StallCode::DropR2Preempted,
                    message: "stale_context_in_r2".into(),
                });
            }
            if any_item_timed_out {
                return Err(R2ProbeBatchError {
                    class: R2ProbeFailureClass::DeadlineExpired,
                    outcome_label: "deadline_expired",
                    stall_code: StallCode::AbortEvalDeadline,
                    message: "r2_item_timeout".into(),
                });
            }
        }

        Ok(R2ProbeBatchOutput {
            fresh_positive_quotes,
            failed_edge_ids,
            missing_probe_edge_ids,
            touched_accounts_by_edge,
            witnessed_slots_by_edge,
            exec_facts,
            recorded_quotes,
            cache_hits,
            witness_hits,
            dirty_probed,
            unwitnessed_edges,
            executed_on_hot_pool,
            worker_thread_name,
        })
    }
}

#[allow(clippy::too_many_arguments)]
fn process_dirty_outcome(
    eid: &str,
    frame_diff_digest: B256,
    reg: &RegisteredProbeEntry,
    det: &DirtyEdgeDetailedOutcome,
    exec_state_diff: &CanonicalStateDiff,
    fee_recipient: FeeRecipientSpec,
    lazy_dep_ctx: &mut LazyDepDigestCtx<'_>,
    wcache: &mut NativeWitnessQuoteCache,
    fresh_quotes: &mut Vec<EdgeQuote>,
    failed_edges: &mut BTreeSet<String>,
    touched_by_edge: &mut HashMap<String, Vec<Address>>,
    witnessed_slots_by_edge: &mut HashMap<String, Vec<(Address, B256)>>,
    exec_facts: &mut Vec<ExecFact>,
    recorded_quotes: &mut Vec<RecordedR2QuoteFact>,
    unwitnessed_edges: &mut u32,
) -> Option<(String, B256, ExecFact)> {
    let wire = &det.wire;
    if wire.unwitnessed_account_read {
        *unwitnessed_edges = unwitnessed_edges.saturating_add(1);
    }
    if !det.touched_accounts.is_empty() {
        touched_by_edge.insert(eid.to_string(), det.touched_accounts.clone());
    }
    if wire.ok && !wire.witnessed_slots.is_empty() {
        witnessed_slots_by_edge.insert(eid.to_string(), wire.witnessed_slots.clone());
    }
    let witness = (wire.ok && !wire.unwitnessed_account_read && !wire.witnessed_slots.is_empty())
        .then(|| {
            build_slot_read_witness(
                &wire.witnessed_slots,
                exec_state_diff,
                fee_recipient,
                &det.touched_accounts,
            )
        })
        .flatten();
    let w_slots = Some(wire.witnessed_slots.len() as u64);

    if !wire.ok {
        let msg = wire
            .error
            .clone()
            .unwrap_or_else(|| "r2_probe_infra_error".into());
        // R-05 + C12.0: Per-item timeout & cancellation NEVER enter `failed_edges`,
        // `NativeWitnessQuoteCache`, or `R2SimRejectCache` as deterministic reverts!
        if msg == "cancelled" {
            return None;
        }
        if is_per_item_timeout_error(&msg) {
            exec_facts.push(ExecFact::TimedOut);
            recorded_quotes.push(r2_quote_fact(
                eid,
                RecordedR2QuoteSource::Deferred,
                None,
                w_slots,
                Some(wire.unwitnessed_account_read),
                Some(msg),
            ));
            return None;
        }
        exec_facts.push(ExecFact::InfraError {
            stage: "r2_probe".into(),
            code: "dirty_edge_failed".into(),
            message: msg.clone(),
        });
        failed_edges.insert(eid.to_string());
        recorded_quotes.push(r2_quote_fact(
            eid,
            RecordedR2QuoteSource::Failed,
            None,
            w_slots,
            Some(wire.unwitnessed_account_read),
            Some(msg),
        ));
        return None;
    }

    match dispatch_probe_return(
        &reg.validated,
        wire.status_ok,
        wire.return_data.as_ref(),
        &[],
        wire.gas_used,
    ) {
        Ok(outcome) => {
            let fact = ExecFact::from_batch_probe_outcome(
                &outcome,
                wire.unwitnessed_account_read,
                det.touched_accounts.clone(),
                wire.witnessed_slots.clone(),
            );
            let mut rej_out = None;
            match &outcome {
                BatchProbeOutcome::Quoted {
                    amount_in,
                    amount_out,
                    ..
                } => {
                    fresh_quotes.push(EdgeQuote::new(eid.to_string(), *amount_in, *amount_out));
                    // Compute per-edge `dep_digest` lazily ONLY when witness is absent (rare
                    // unwitnessed quote); witnessed entries store `frame_diff_digest` directly!
                    let cache_digest = if witness.is_some() {
                        frame_diff_digest
                    } else {
                        lazy_dep_ctx.compute_for_edge(eid, reg)
                    };
                    wcache.commit_quoted_with_touched(
                        eid.to_string(),
                        cache_digest,
                        *amount_in,
                        *amount_out,
                        witness,
                        det.touched_accounts.clone(),
                    );
                    recorded_quotes.push(r2_quote_fact(
                        eid,
                        RecordedR2QuoteSource::Probed,
                        Some((*amount_in, *amount_out)),
                        w_slots,
                        Some(wire.unwitnessed_account_read),
                        None,
                    ));
                }
                BatchProbeOutcome::ZeroOut {
                    amount_in,
                    amount_out,
                    ..
                } => {
                    // R-05: zero_out NEVER enters SimRejectCache or negative witness cache!
                    failed_edges.insert(eid.to_string());
                    recorded_quotes.push(r2_quote_fact(
                        eid,
                        RecordedR2QuoteSource::Failed,
                        Some((*amount_in, *amount_out)),
                        w_slots,
                        Some(wire.unwitnessed_account_read),
                        Some("zero_out".into()),
                    ));
                }
                BatchProbeOutcome::InnerRevert {
                    revert_data,
                    near_gas_cap,
                    ..
                } => {
                    failed_edges.insert(eid.to_string());
                    let is_halt = wire.error.as_deref().is_some_and(|e| e.starts_with("halt"));
                    // R-05: halt & near_gas_cap NEVER enter SimRejectCache!
                    if (wire.revert_witness_eligible
                        || (wire.status_ok && fact.is_negative_cache_eligible()))
                        && !is_halt
                    {
                        let _ = wcache.commit_failure_from_fact(
                            eid,
                            frame_diff_digest,
                            &fact,
                            witness,
                        );
                        if fact.is_negative_cache_eligible() {
                            let dep_digest = lazy_dep_ctx.compute_for_edge(eid, reg);
                            rej_out = Some((eid.to_string(), dep_digest, fact.clone()));
                        }
                    }
                    let rsn = if is_halt {
                        wire.error.clone().unwrap_or_else(|| "evm_halt".into())
                    } else if *near_gas_cap {
                        "near_gas_cap".into()
                    } else {
                        summarize_revert_bytes(revert_data)
                    };
                    recorded_quotes.push(r2_quote_fact(
                        eid,
                        RecordedR2QuoteSource::Failed,
                        None,
                        w_slots,
                        Some(wire.unwitnessed_account_read),
                        Some(rsn),
                    ));
                }
            }
            exec_facts.push(fact);
            rej_out
        }
        Err(e) => {
            let msg = e.to_string();
            exec_facts.push(ExecFact::InfraError {
                stage: "r2_decode".into(),
                code: "batch_probe_decode_error".into(),
                message: msg.clone(),
            });
            failed_edges.insert(eid.to_string());
            recorded_quotes.push(r2_quote_fact(
                eid,
                RecordedR2QuoteSource::Failed,
                None,
                w_slots,
                Some(wire.unwitnessed_account_read),
                Some(msg),
            ));
            None
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn compute_edge_dep_digest(
    edge_id: &str,
    reg: &RegisteredProbeEntry,
    fee_recipient: FeeRecipientSpec,
    ownership: &FrameEdgeOwnership,
    venue_digest_map: &BTreeMap<String, B256>,
    all_acct_digests: &[(Address, B256)],
    acct_digest_map: &HashMap<Address, B256>,
    fallback: B256,
) -> B256 {
    let pool_d: Vec<(Address, B256)> = acct_digest_map
        .get(&reg.pool_address)
        .map(|&d| (reg.pool_address, d))
        .into_iter()
        .collect();
    let maker_d: Vec<(&str, B256)> = ownership
        .venue_keys_by_edge
        .get(edge_id)
        .into_iter()
        .flatten()
        .filter_map(|vk| venue_digest_map.get(vk).map(|&d| (vk.as_str(), d)))
        .collect();
    let diff_d: Vec<(Address, B256)> = all_acct_digests
        .iter()
        .copied()
        .filter(|(a, _)| *a != reg.pool_address)
        .collect();
    compute_r2_dep_digest(&R2DepDigestInput {
        edge_id,
        fee_recipient,
        pool_direct_digests: &pool_d,
        maker_direct_digests: &maker_d,
        diff_direct_digests: &diff_d,
        fallback_state_diff_digest: fallback,
    })
}

pub fn merge_r2_overrides_with_state_diff(
    base_r2_overrides: &[WireMdbxAccountOverride],
    exec_state_diff: &CanonicalStateDiff,
) -> Vec<WireMdbxAccountOverride> {
    let cap = base_r2_overrides.len() + exec_state_diff.accounts.len();
    let mut out = Vec::with_capacity(cap);
    let mut addr_index: HashMap<Address, usize> = HashMap::with_capacity(cap);
    for base in base_r2_overrides {
        let pos = out.len();
        addr_index.entry(base.address).or_insert(pos);
        out.push(base.clone());
    }
    for (&addr, acct) in &exec_state_diff.accounts {
        let ov = WireMdbxAccountOverride {
            address: addr,
            balance: acct.balance,
            nonce: acct.nonce,
            inline_code: acct.code.clone(),
            code_bundle_id: None,
            state_clear: acct.state_clear,
            state_diff: acct
                .slots
                .iter()
                .map(|(k, v)| (U256::from_be_bytes(k.0), U256::from_be_bytes(v.0)))
                .collect(),
        };
        merge_wire_override_indexed(&mut out, &mut addr_index, ov);
    }
    out
}

pub fn parse_canonical_hex_diff(
    raw: &BTreeMap<String, BTreeMap<String, String>>,
) -> CanonicalStateDiff {
    let mut accounts = BTreeMap::new();
    for (addr_s, slots_map) in raw {
        let Some(addr) = parse_address_strict(addr_s) else {
            continue;
        };
        let mut acct = StateDiffAccountOverride::default();
        for (slot_s, val_s) in slots_map {
            if let (Some(slot), Some(val)) = (parse_b256_strict(slot_s), parse_b256_strict(val_s))
            {
                acct.slots.insert(slot, val);
            }
        }
        accounts.insert(addr, acct);
    }
    CanonicalStateDiff { accounts }
}

fn summarize_revert_bytes(raw: &[u8]) -> String {
    // Unwrap BotVM `RuntimeHopFailed(uint256 hop, address target, bytes32 flowHash, bytes reason, bytes32 proof)`
    // (`0x4189e9b0`) for diagnostic clarity.
    if raw.len() >= 4 + 192 && raw[0..4] == mev_revm::r2_receipt_decode::runtime_hop_failed_selector()
    {
        let body = &raw[4..];
        let target = Address::from_slice(&body[44..64]);
        let size_u64 = u64::from_be_bytes([
            body[184], body[185], body[186], body[187], body[188], body[189], body[190], body[191],
        ]);
        if let Ok(size) = usize::try_from(size_u64) {
            if 192usize.saturating_add(size) <= body.len() {
                let inner = &body[192..192 + size];
                let inner_summary = summarize_revert_bytes(inner);
                return format!("RuntimeHopFailed(target={target:#x}, inner={inner_summary})");
            }
        }
    }
    match decode_solidity_revert_bytes(raw) {
        Some(SolidityRevertDecoded::Error(msg)) => format!("Error({msg})"),
        Some(SolidityRevertDecoded::Panic(code)) => format!("Panic({code:#x})"),
        None if raw.len() >= 4 => {
            format!(
                "revert_0x{:02x}{:02x}{:02x}{:02x}",
                raw[0], raw[1], raw[2], raw[3]
            )
        }
        None => "revert".into(),
    }
}

fn r2_quote_fact(
    edge_id: &str,
    source: RecordedR2QuoteSource,
    amt: Option<(U256, U256)>,
    witnessed_slot_count: Option<u64>,
    unwitnessed_account_read: Option<bool>,
    reason: Option<String>,
) -> RecordedR2QuoteFact {
    RecordedR2QuoteFact {
        edge_id: edge_id.to_string(),
        source,
        amount_in: amt.map(|(i, _)| i.to_string()),
        amount_out: amt.map(|(_, o)| o.to_string()),
        witnessed_slot_count,
        unwitnessed_account_read,
        reason,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use alloy_primitives::address;
    use mev_contracts::VirtualClock;
    use mev_revm::exec_facts::NativePropAmmOverlayStore;
    use mev_revm::revm_core::try_acquire_hot_pool_permit;

    #[test]
    fn p1_02_and_p0_02_best_effort_tier_never_escalates_and_mdbx_classifies_infra() {
        let _hot_test_guard = crate::HOT_POOL_TEST_LOCK.blocking_lock();
        // 1. P0-02: MdbxThreadPolicy / mdbx_read_txn_error ALWAYS classify as InfraError
        //    (distinct from stale_tip Preempted!).
        let (cls_mdbx, label_mdbx, _) = classify_r2_probe_error(
            "MdbxThreadPolicy::StrictPoolOnly timeout",
            true,
            false,
        );
        assert_eq!(cls_mdbx, R2ProbeFailureClass::InfraError);
        assert_eq!(label_mdbx, "r2_infra_error");

        let (cls_stale, label_stale, _) =
            classify_r2_probe_error("stale_tip:parent_mismatch", true, false);
        assert_eq!(cls_stale, R2ProbeFailureClass::Preempted);
        assert_eq!(label_stale, "preempted");

        // 2. P1-02: Holding a `HighPriority` permit blocks `BestEffortMempool` in
        //    `execute_batch_on_hot_pool_with_tier(..., HotPoolTier::BestEffortMempool, ...)`
        //    proving BestEffortMempool NEVER escalates to HighPriority!
        let revm = Arc::new(
            RevmCoreInner::new_memory_only_inproc(hot_pool_threads()).expect("init revm"),
        );
        let exec = R2ProbeExecutor::new(revm);
        let overlay_store = NativePropAmmOverlayStore::new();
        let clock = VirtualClock::new(1_798_200_500_000);
        let cancel = AtomicBool::new(false);

        let pool = address!("1111111111111111111111111111111111111111");
        let owner = address!("b8578b6de173c8554ff0390db5a7effa567dda3c");
        let weth = address!("c02aaa39b223fe8d0a0e5c4f27ead9083c756cc2");
        let usdc = address!("a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48");
        let spec = PropAmmR2ProbeSpec {
            edge_id: "edge-tier-test".to_string(),
            pool_address: format!("{pool:#x}"),
            instance_key: format!("{pool:#x}"),
            token_in: format!("{weth:#x}"),
            token_out: format!("{usdc:#x}"),
            protocol: ProbeProtocol::StandaloneStartupPrefix,
            from: format!("{owner:#x}"),
            to: format!("{pool:#x}"),
            data_hex: "0xdeadbeef".to_string(),
            gas_limit: 200_000,
            amount_in_raw: "1000".to_string(),
            recorder_address: Some(format!(
                "{:#x}",
                address!("3333333333333333333333333333333333333333")
            )),
            diagnostic_key_hex: None,
            diagnostic_flow_hashes: Vec::new(),
            is_standby: false,
            slot_index: None,
            conflict_resources: Vec::new(),
        };
        let entry = RegisteredProbeEntry::from_spec(&spec).expect("valid spec");
        let probes = HashMap::from([("edge-tier-test".to_string(), entry)]);
        let frame = StreamFrameSnapshot {
            stream_name: "public-mempool".to_string(),
            ws_url: String::new(),
            connection_epoch: 1,
            seq: 1,
            target_block: Some(101),
            target_slot: None,
            fee_recipient: None,
            has_trusted_metadata: true,
            received_at_ms: 1_798_200_500_000.0,
            earliest_expires_at_ms: 1_798_200_510_000.0,
            active_venue_count: 1,
            venues: Vec::new(),
            priced_addresses: Vec::new(),
            state_diff_addresses: Vec::new(),
            withdrawn_addresses: Vec::new(),
            conflicting_addresses: Vec::new(),
            merged_state_diff: BTreeMap::new(),
            state_diff_digest: format!("{:#x}", B256::ZERO),
            slot_count: 0,
            venue_input_digests: None,
        };
        let ownership = FrameEdgeOwnership {
            venue_keys_by_edge: BTreeMap::new(),
            priced_edge_ids: BTreeSet::new(),
            diff_only_edge_ids: Vec::new(),
            ever_priced_edge_ids: BTreeSet::new(),
            suppressed_ever_priced_diff_edge_ids: BTreeSet::new(),
        };
        let diff = CanonicalStateDiff::default();
        let targets = vec!["edge-tier-test".to_string()];
        let req = R2ProbeBatchRequest {
            chain_id: 1,
            parent_hash: B256::repeat_byte(0x11),
            graph_generation: 1,
            block_scope_digest: B256::repeat_byte(0x11),
            target_env: WireTargetEnv {
                number: 101,
                timestamp: 1_798_200_120,
                gas_limit: 36_000_000,
                base_fee_per_gas: 10_000_000_000,
                fee_recipient: address!("95222290dd7278aa3ddd389cc1e1d165cc4bafe5"),
                prevrandao: None,
                excess_blob_gas: 0,
            },
            owner_address: owner,
            fee_recipient: FeeRecipientSpec::Disabled,
            snapshot: &frame,
            ownership: &ownership,
            exec_state_diff: &diff,
            state_diff_digest: B256::ZERO,
            target_edge_ids: &targets,
            probes: &probes,
            base_r2_overrides: &[],
            required_code_bundle_ids: &[],
            default_recorder_code_bundle_id: None,
            harness_addresses: &[],
            deadline_ms_from_now: Some(500),
            is_replay: true,
        };

        // Acquire a HighPriority permit so HOT_IN_FLIGHT > 0: BestEffortMempool MUST be rejected
        // by `shared_hot_pool_dispatcher().install(HotPoolTier::BestEffortMempool, ...)`!
        let _hp_guard =
            try_acquire_hot_pool_permit(HotPoolTier::HighPriority).expect("acquire HighPriority");
        let err = exec
            .execute_batch_on_hot_pool_with_tier(
                &req,
                HotPoolTier::BestEffortMempool,
                &overlay_store,
                &cancel,
                || true,
                &clock,
            )
            .expect_err("BestEffortMempool must be rejected while HighPriority is in flight");
        assert!(
            err.message.contains("hot_pool_rejected"),
            "expected hot_pool_rejected for BestEffortMempool, got {}",
            err.message
        );
    }

    #[test]
    fn c10_p1_1_rejected_pool_instance_keys_for_scope_isolates_direction_rejects_and_scopes() {
        let revm = Arc::new(
            RevmCoreInner::new_memory_only_inproc(hot_pool_threads()).expect("init revm"),
        );
        let exec = R2ProbeExecutor::new(revm);
        let clock = VirtualClock::new(1_798_200_600_000);

        let h1 = B256::repeat_byte(0xa1);
        let h2 = B256::repeat_byte(0xa2);
        let d1 = B256::repeat_byte(0xd1);
        let d2 = B256::repeat_byte(0xd2);

        let eligible_revert = ExecFact::VerifiedRevert {
            reason: "INSUFFICIENT_LIQUIDITY".into(),
            witness_eligible: true,
            touched_accounts: vec![Address::repeat_byte(0x11)],
            witnessed_slots: vec![(Address::repeat_byte(0x11), B256::repeat_byte(0x01))],
        };
        let ineligible_zero = ExecFact::NonPositiveGross {
            gross_profit_wei: U256::ZERO,
            amount_in_wei: U256::from(1_000u64),
            gas_used: 40_000,
            zero_out: true,
        };

        exec.advance_block_scope(h1, 7);

        // 1. Direction-scoped revert on edge A->B MUST NOT appear in pool-wide reader (`P1-04`).
        assert!(exec.record_direction_reject_if_eligible(
            h1,
            7,
            "edge:pool_dir_only:a->b",
            d1,
            &eligible_revert,
            &clock,
        ));
        assert!(exec.is_direction_rejected(
            h1,
            7,
            "edge:pool_dir_only:a->b",
            Some("pool:dir_only"),
            d1,
        ));
        assert!(!exec.is_direction_rejected(
            h1,
            7,
            "edge:pool_dir_only:b->a",
            Some("pool:dir_only"),
            d1,
        ));
        assert!(
            exec.rejected_pool_instance_keys_for_scope(h1, 7, d1)
                .is_empty(),
            "P1-04 VIOLATION: direction-scoped revert must NEVER leak into rejected_pool_instance_keys_for_scope"
        );

        // 2. R-05 ineligible fact (`ZeroOut`) MUST NOT enter pool-wide reader.
        assert!(!exec.record_pool_wide_reject_if_eligible(
            h1,
            7,
            "pool:zero_out_only",
            d1,
            &ineligible_zero,
            &clock,
        ));
        assert!(exec
            .rejected_pool_instance_keys_for_scope(h1, 7, d1)
            .is_empty());

        // 3. Explicit pool-wide rejects appear ONLY for exact matching `(head_hash, graph_generation, dep_digest)`.
        assert!(exec.record_pool_wide_reject_if_eligible(
            h1,
            7,
            "0x9908fc8b:0x1111",
            d1,
            &eligible_revert,
            &clock,
        ));
        assert!(exec.record_pool_wide_reject_if_eligible(
            h1,
            7,
            "0x9908fc8b:0x2222",
            d1,
            &eligible_revert,
            &clock,
        ));
        assert!(exec.record_pool_wide_reject_if_eligible(
            h1,
            7,
            "0x9908fc8b:0x3333",
            d2,
            &eligible_revert,
            &clock,
        ));

        assert_eq!(
            exec.rejected_pool_instance_keys_for_scope(h1, 7, d1),
            HashSet::from([
                "0x9908fc8b:0x1111".to_string(),
                "0x9908fc8b:0x2222".to_string(),
            ])
        );
        assert_eq!(
            exec.rejected_pool_instance_keys_for_scope(h1, 7, d2),
            HashSet::from(["0x9908fc8b:0x3333".to_string()])
        );
        // Mismatched head_hash, graph_generation, or dep_digest MUST return empty!
        assert!(exec
            .rejected_pool_instance_keys_for_scope(h2, 7, d1)
            .is_empty());
        assert!(exec
            .rejected_pool_instance_keys_for_scope(h1, 8, d1)
            .is_empty());
        assert!(exec
            .rejected_pool_instance_keys_for_scope(h1, 7, B256::repeat_byte(0xff))
            .is_empty());

        // 4. Advancing scope clears old pool-wide entries immediately.
        exec.advance_block_scope(h2, 8);
        assert!(exec
            .rejected_pool_instance_keys_for_scope(h1, 7, d1)
            .is_empty());
        assert!(exec
            .rejected_pool_instance_keys_for_scope(h2, 8, d1)
            .is_empty());
    }

    #[test]
    fn c11_indexed_override_merge_and_p0_01_fee_recipient_witness_binding() {
        // 1. Indexed override merge preserves order, overwrites duplicate slots, and scales O(N).
        let addr_a = address!("1111111111111111111111111111111111111111");
        let addr_b = address!("2222222222222222222222222222222222222222");
        let base_slots: Vec<(U256, U256)> = (0u64..20)
            .map(|i| (U256::from(i), U256::from(100 + i)))
            .collect();
        let base = vec![WireMdbxAccountOverride {
            address: addr_a,
            balance: Some(U256::from(10u64)),
            nonce: None,
            inline_code: None,
            code_bundle_id: None,
            state_clear: false,
            state_diff: base_slots,
        }];
        let mut diff = CanonicalStateDiff::default();
        let mut acct_a = StateDiffAccountOverride::default();
        for i in 10u64..30 {
            acct_a.slots.insert(
                B256::from(U256::from(i).to_be_bytes::<32>()),
                B256::from(U256::from(900 + i).to_be_bytes::<32>()),
            );
        }
        let mut acct_b = StateDiffAccountOverride::default();
        acct_b.slots.insert(B256::ZERO, B256::repeat_byte(0x77));
        diff.accounts.insert(addr_a, acct_a);
        diff.accounts.insert(addr_b, acct_b);

        let merged = merge_r2_overrides_with_state_diff(&base, &diff);
        assert_eq!(merged.len(), 2);
        assert_eq!(merged[0].address, addr_a);
        assert_eq!(merged[1].address, addr_b);
        assert_eq!(merged[0].balance, Some(U256::from(10u64)));
        assert_eq!(merged[0].state_diff.len(), 30);
        // Slots 0..10 retained original values, slots 10..20 overwritten, 20..30 appended.
        assert_eq!(merged[0].state_diff[0], (U256::from(0u64), U256::from(100u64)));
        assert_eq!(merged[0].state_diff[15], (U256::from(15u64), U256::from(915u64)));
        assert_eq!(merged[0].state_diff[25], (U256::from(25u64), U256::from(925u64)));

        // 2. P0-01 STRICT GUARDRAIL: Unified `NativeWitnessQuoteCache` MUST remain strictly bound
        //    to `fee_recipient` AND hoist epoch checks cleanly without weakening P0-01!
        let store = NativePropAmmOverlayStore::new();
        let mut wcache = NativeWitnessQuoteCache::new("titan-eu");
        let scope = B256::repeat_byte(0xab);
        wcache.sync_scope(&store, scope);
        let fee_titan = FeeRecipientSpec::Address(
            parse_address_strict(DEFAULT_TITAN_FEE_RECIPIENT).expect("titan fee"),
        );
        let fee_bombora = FeeRecipientSpec::Address(
            parse_address_strict(DEFAULT_BOMBORA_FEE_RECIPIENT).expect("bombora fee"),
        );
        let slot0 = B256::ZERO;
        let witness = build_slot_read_witness(&[(addr_b, slot0)], &diff, fee_titan, &[addr_b])
            .expect("witness");
        let d1 = diff.compute_full_digest();
        wcache.commit_quoted_with_touched(
            "e-prop".into(),
            d1,
            U256::from(100u64),
            U256::from(200u64),
            Some(witness),
            vec![addr_b],
        );

        let epoch_valid = wcache.is_epoch_valid(&store);
        assert!(epoch_valid);
        // Matching fee_recipient + unchanged witnessed slot (even with unrelated account mutated!) -> witness hit!
        let mut diff_unrelated = diff.clone();
        let mut unrelated = StateDiffAccountOverride::default();
        unrelated.slots.insert(B256::repeat_byte(0x05), B256::repeat_byte(0x99));
        diff_unrelated.accounts.insert(
            address!("3333333333333333333333333333333333333333"),
            unrelated,
        );
        let d2 = diff_unrelated.compute_full_digest();
        let diff_unrelated_non_storage = diff_unrelated.has_any_non_storage_override();
        let hit = wcache
            .lookup_prevalidated_with_non_storage_flag_lazy(
                "e-prop",
                d2,
                &diff_unrelated,
                diff_unrelated_non_storage,
                fee_titan,
                || panic!("dep_digest MUST NOT be computed on witnessed cache hit!"),
            )
            .expect("matching fee_recipient witness must hit");
        assert!(hit.is_witness_hit);
        assert_eq!(hit.touched_accounts, vec![addr_b]);

        // Different fee_recipient MUST MISS (`P0-01` strictly preserved!).
        assert!(
            wcache
                .lookup_prevalidated_with_non_storage_flag_lazy(
                    "e-prop",
                    d2,
                    &diff_unrelated,
                    diff_unrelated_non_storage,
                    fee_bombora,
                    || B256::ZERO,
                )
                .is_none(),
            "P0-01 VIOLATION: witness MUST NOT match under a different fee_recipient!"
        );

        // Clearing overlay epoch invalidates hoisted `is_epoch_valid` check!
        let _ = store.clear_overlay(Some("titan-eu"));
        assert!(!wcache.is_epoch_valid(&store));
        assert!(wcache
            .lookup(&store, "e-prop", d1, &diff, fee_titan)
            .is_none());
    }

    #[test]
    fn c12_0_r2_stale_frame_cannot_wipe_new_scope() {
        let _hot_test_guard = crate::HOT_POOL_TEST_LOCK.blocking_lock();
        let revm = Arc::new(
            RevmCoreInner::new_memory_only_inproc(hot_pool_threads()).expect("memory revm"),
        );
        let exec = R2ProbeExecutor::new(Arc::clone(&revm));
        let overlay_store = NativePropAmmOverlayStore::new();
        let clock = VirtualClock::new(1_798_500_000_000);

        let scope_n = B256::repeat_byte(0x10);
        let scope_n1 = B256::repeat_byte(0x11);
        let pool = address!("5555555555555555555555555555555555555555");
        let owner = address!("b8578b6de173c8554ff0390db5a7effa567dda3c");
        let weth = address!("c02aaa39b223fe8d0a0e5c4f27ead9083c756cc2");
        let usdc = address!("a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48");

        let mk_probe = |eid: &str| {
            let spec = PropAmmR2ProbeSpec {
                edge_id: eid.to_string(),
                pool_address: format!("{pool:#x}"),
                instance_key: format!("{pool:#x}"),
                token_in: format!("{weth:#x}"),
                token_out: format!("{usdc:#x}"),
                protocol: ProbeProtocol::StandaloneStartupPrefix,
                from: format!("{owner:#x}"),
                to: format!("{pool:#x}"),
                data_hex: "0xdeadbeef".to_string(),
                gas_limit: 200_000,
                amount_in_raw: "1000".to_string(),
                recorder_address: Some(format!(
                    "{:#x}",
                    address!("3333333333333333333333333333333333333333")
                )),
                diagnostic_key_hex: None,
                diagnostic_flow_hashes: Vec::new(),
                is_standby: false,
                slot_index: None,
                conflict_resources: Vec::new(),
            };
            RegisteredProbeEntry::from_spec(&spec).expect("valid probe")
        };

        let probes = HashMap::from([
            ("edge-cached-1".to_string(), mk_probe("edge-cached-1")),
            ("edge-cached-2".to_string(), mk_probe("edge-cached-2")),
            ("edge-dirty-1".to_string(), mk_probe("edge-dirty-1")),
        ]);

        // 1. Populate `NativeWitnessQuoteCache` for block `N+1` (`scope_n1`) with 2 entries!
        exec.advance_block_scope(scope_n1, 2);
        exec.seed_stream_witness_quote_for_test(
            "bombora",
            &overlay_store,
            scope_n1,
            "edge-cached-1",
            B256::repeat_byte(0xaa),
            (U256::from(1_000u64), U256::from(1_050u64)),
        );
        exec.seed_stream_witness_quote_for_test(
            "bombora",
            &overlay_store,
            scope_n1,
            "edge-cached-2",
            B256::repeat_byte(0xbb),
            (U256::from(2_000u64), U256::from(2_100u64)),
        );
        assert_eq!(exec.stream_witness_cache_stats("bombora"), (2, 0));

        let frame_n = StreamFrameSnapshot {
            stream_name: "bombora".to_string(),
            ws_url: String::new(),
            connection_epoch: 1,
            seq: 42,
            target_block: Some(101),
            target_slot: None,
            fee_recipient: None,
            has_trusted_metadata: true,
            received_at_ms: 1_798_500_000_000.0,
            earliest_expires_at_ms: 1_798_500_010_000.0,
            active_venue_count: 1,
            venues: Vec::new(),
            priced_addresses: Vec::new(),
            state_diff_addresses: Vec::new(),
            withdrawn_addresses: Vec::new(),
            conflicting_addresses: Vec::new(),
            merged_state_diff: BTreeMap::new(),
            state_diff_digest: format!("{:#x}", B256::repeat_byte(0xaa)),
            slot_count: 0,
            venue_input_digests: None,
        };
        let ownership = FrameEdgeOwnership {
            venue_keys_by_edge: BTreeMap::new(),
            priced_edge_ids: BTreeSet::from([
                "edge-cached-1".to_string(),
                "edge-cached-2".to_string(),
                "edge-dirty-1".to_string(),
            ]),
            diff_only_edge_ids: Vec::new(),
            ever_priced_edge_ids: BTreeSet::new(),
            suppressed_ever_priced_diff_edge_ids: BTreeSet::new(),
        };
        let empty_diff = CanonicalStateDiff::default();
        let target_env = WireTargetEnv {
            number: 101,
            timestamp: 1_798_500_012,
            gas_limit: 36_000_000,
            base_fee_per_gas: 10_000_000_000,
            fee_recipient: Address::repeat_byte(0x99),
            prevrandao: None,
            excess_blob_gas: 0,
        };

        let cached_targets = vec!["edge-cached-1".to_string(), "edge-cached-2".to_string()];
        let dirty_targets = vec!["edge-dirty-1".to_string()];

        for (label, targets) in [
            ("100pct-cache-hit", cached_targets.as_slice()),
            ("dirty", dirty_targets.as_slice()),
        ] {
            let req = R2ProbeBatchRequest {
                chain_id: 1,
                parent_hash: scope_n,
                graph_generation: 1,
                block_scope_digest: scope_n,
                target_env: target_env.clone(),
                owner_address: owner,
                fee_recipient: FeeRecipientSpec::DefaultCoinbase,
                snapshot: &frame_n,
                ownership: &ownership,
                exec_state_diff: &empty_diff,
                state_diff_digest: B256::repeat_byte(0xaa),
                target_edge_ids: targets,
                probes: &probes,
                base_r2_overrides: &[],
                required_code_bundle_ids: &[],
                default_recorder_code_bundle_id: None,
                harness_addresses: &[],
                deadline_ms_from_now: Some(500),
                is_replay: false,
            };

            // (a) Already-cancelled block N frame MUST return `ActivePreempted` BEFORE `sync_scope`!
            let err_cancel = exec
                .execute_frame_r2_probes_with_parsed_diff_and_cancel(
                    &req,
                    &empty_diff,
                    HotPoolTier::HighPriority,
                    false,
                    &overlay_store,
                    Some(&AtomicBool::new(true)),
                    || true,
                    &clock,
                )
                .expect_err("cancelled block N frame must abort");
            assert_eq!(
                err_cancel.class,
                R2ProbeFailureClass::ActivePreempted,
                "{label}: expected ActivePreempted"
            );
            assert_eq!(
                exec.stream_witness_cache_stats("bombora"),
                (2, 0),
                "{label}: cancelled block N frame MUST retain all block N+1 entries with 0 invalidations"
            );

            // (b) Stale-context block N frame MUST return `StaleEpochOrContext` BEFORE `sync_scope`!
            let err_stale = exec
                .execute_frame_r2_probes_with_parsed_diff_and_cancel(
                    &req,
                    &empty_diff,
                    HotPoolTier::HighPriority,
                    false,
                    &overlay_store,
                    Some(&AtomicBool::new(false)),
                    || false,
                    &clock,
                )
                .expect_err("stale block N frame must abort");
            assert_eq!(
                err_stale.class,
                R2ProbeFailureClass::StaleEpochOrContext,
                "{label}: expected StaleEpochOrContext"
            );
            assert_eq!(
                exec.stream_witness_cache_stats("bombora"),
                (2, 0),
                "{label}: stale block N frame MUST retain all block N+1 entries with 0 invalidations"
            );
        }

        // (c) Late write-back guard: block N dirty batch passes entry check while still current,
        //     then context flips stale before write-back -> block N+1 cache still retains all
        //     entries with 0 invalidations!
        revm.state_db().seed_verified_block_state(
            100,
            scope_n,
            Vec::new(),
            Vec::new(),
            Vec::new(),
            &[],
        );
        let ctx_calls = std::sync::atomic::AtomicUsize::new(0);
        let req_late = R2ProbeBatchRequest {
            chain_id: 1,
            parent_hash: scope_n,
            graph_generation: 1,
            block_scope_digest: scope_n,
            target_env,
            owner_address: owner,
            fee_recipient: FeeRecipientSpec::DefaultCoinbase,
            snapshot: &frame_n,
            ownership: &ownership,
            exec_state_diff: &empty_diff,
            state_diff_digest: B256::repeat_byte(0xcc),
            target_edge_ids: &dirty_targets,
            probes: &probes,
            base_r2_overrides: &[],
            required_code_bundle_ids: &[],
            default_recorder_code_bundle_id: None,
            harness_addresses: &[],
            deadline_ms_from_now: Some(500),
            is_replay: false,
        };
        // Simulate context turning stale immediately after initial entry check (at lock check):
        let err_late = exec
            .execute_frame_r2_probes_with_parsed_diff_and_cancel(
                &req_late,
                &empty_diff,
                HotPoolTier::HighPriority,
                false,
                &overlay_store,
                Some(&AtomicBool::new(false)),
                || ctx_calls.fetch_add(1, Ordering::AcqRel) == 0,
                &clock,
            )
            .expect_err("mid-flight stale context must abort without wiping N+1 cache");
        assert_eq!(err_late.class, R2ProbeFailureClass::StaleEpochOrContext);
        assert_eq!(
            exec.stream_witness_cache_stats("bombora"),
            (2, 0),
            "late write-back guard MUST retain all block N+1 entries with 0 invalidations"
        );
    }

    #[test]
    fn r002_rc2b_witnessed_slots_by_edge_persists_across_cache_hits_and_clears_on_head_advance() {
        use mev_revm::{HistoricalAccountState, HistoricalStateReader, StateDb, StateDbConfig};

        struct MultiBlockHistoricalReader {
            blocks: HashMap<B256, u64>,
            accounts: HashMap<Address, HistoricalAccountState>,
            storage: HashMap<(Address, U256), U256>,
        }

        impl HistoricalStateReader for MultiBlockHistoricalReader {
            fn resolve_block_number(&self, block_hash: B256) -> Result<Option<u64>, String> {
                Ok(self.blocks.get(&block_hash).copied())
            }

            fn read_account(
                &self,
                _block_number: u64,
                _block_hash: B256,
                address: Address,
            ) -> Result<Option<HistoricalAccountState>, String> {
                Ok(self.accounts.get(&address).cloned())
            }

            fn read_storage(
                &self,
                _block_number: u64,
                _block_hash: B256,
                address: Address,
                slot: U256,
            ) -> Result<U256, String> {
                Ok(self
                    .storage
                    .get(&(address, slot))
                    .copied()
                    .unwrap_or(U256::ZERO))
            }

            fn read_code_at_address(
                &self,
                block_number: u64,
                block_hash: B256,
                address: Address,
            ) -> Result<Bytes, String> {
                Ok(self
                    .read_account(block_number, block_hash, address)?
                    .and_then(|a| a.code)
                    .unwrap_or_default())
            }

            fn read_block_hash(&self, block_number: u64) -> Result<B256, String> {
                Ok(self
                    .blocks
                    .iter()
                    .find_map(|(&h, &n)| (n == block_number).then_some(h))
                    .unwrap_or_else(|| keccak256(block_number.to_be_bytes())))
            }
        }

        let _hot_test_guard = crate::HOT_POOL_TEST_LOCK.blocking_lock();

        // Build minimal EVM contract that reads ONLY slot 0x2a (`42`) via SLOAD and returns a
        // valid 2-receipt `StartupPrefixBatchProbe` payload (`amount_in = 1000`,
        // `amount_out = SLOAD(0x2a)`).
        let batch_magic = u32::try_from(BATCH_PROBE_MAGIC).expect("BATCH_PROBE_MAGIC fits in u32");
        let mut asm = EvmAsm::new();
        asm.push1(1)
            .push1(0x00)
            .op(&[0x52])
            .push2(0x0180)
            .push1(0x20)
            .op(&[0x52])
            .push4(batch_magic)
            .push1(0x40)
            .op(&[0x52])
            .push1(1)
            .push1(0x60)
            .op(&[0x52])
            .push2(50_000)
            .push1(0x80)
            .op(&[0x52])
            .push1(2)
            .push1(0xa0)
            .op(&[0x52])
            // Receipt 0 (funding: hop=0, in=1000, out=1000, spent=1000)
            .push2(1_000)
            .push1(0xe0)
            .op(&[0x52])
            .push2(1_000)
            .push2(0x0100)
            .op(&[0x52])
            .push2(1_000)
            .push2(0x0120)
            .op(&[0x52])
            // Receipt 1 (leg 0: hop=0, in=1000, out=SLOAD(0x2a), spent=1000)
            .push2(1_000)
            .push2(0x0160)
            .op(&[0x52])
            .push1(0x2a)
            .op(&[0x54])
            .push2(0x0180)
            .op(&[0x52])
            .push2(1_000)
            .push2(0x01a0)
            .op(&[0x52])
            // RETURN(offset=0x00, size=0x01c0)
            .push2(0x01c0)
            .push1(0x00)
            .op(&[0xf3]);
        let pool_code = Bytes::from(asm.finish().expect("assemble mock SLOAD pool"));

        let owner = address!("b8578b6de173c8554ff0390db5a7effa567dda3c");
        let shared_oracle = address!("e844701900000000000000000000000000000042");
        let weth = address!("c02aaa39b223fe8d0a0e5c4f27ead9083c756cc2");
        let usdc = address!("a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48");
        let head1 = B256::repeat_byte(0x41);
        let head2 = B256::repeat_byte(0x42);
        let slot_01 = B256::from(U256::from(1u64).to_be_bytes::<32>());
        let slot_42 = B256::from(U256::from(0x2au64).to_be_bytes::<32>());

        let reader = Arc::new(MultiBlockHistoricalReader {
            blocks: HashMap::from([(head1, 100), (head2, 101)]),
            accounts: HashMap::from([
                (
                    owner,
                    HistoricalAccountState::from_parts(
                        0,
                        U256::from(100_000_000_000_000_000_000u128),
                        Bytes::new(),
                    ),
                ),
                (
                    shared_oracle,
                    HistoricalAccountState::from_parts(1, U256::ZERO, pool_code),
                ),
            ]),
            storage: HashMap::from([((shared_oracle, U256::from(0x2au64)), U256::from(1_500u64))]),
        });
        let state_db = Arc::new(StateDb::open_historical_rpc(
            reader,
            StateDbConfig::default(),
        ));
        let revm = Arc::new(
            RevmCoreInner::new_inproc(state_db, hot_pool_threads()).expect("init historical revm"),
        );
        let exec = R2ProbeExecutor::new(revm);
        let overlay_store = NativePropAmmOverlayStore::new();
        let clock = VirtualClock::new(1_798_600_000_000);
        let cancel = AtomicBool::new(false);

        let edge_id = "edge-shared-oracle-slot42".to_string();
        let spec = PropAmmR2ProbeSpec {
            edge_id: edge_id.clone(),
            pool_address: format!("{shared_oracle:#x}"),
            instance_key: format!("{shared_oracle:#x}"),
            token_in: format!("{weth:#x}"),
            token_out: format!("{usdc:#x}"),
            protocol: ProbeProtocol::StartupPrefixBatchProbe,
            from: format!("{owner:#x}"),
            to: format!("{shared_oracle:#x}"),
            data_hex: "0xba7c0000".to_string(),
            gas_limit: 200_000,
            amount_in_raw: "1000".to_string(),
            recorder_address: None,
            diagnostic_key_hex: None,
            diagnostic_flow_hashes: Vec::new(),
            is_standby: false,
            slot_index: None,
            conflict_resources: Vec::new(),
        };
        let probes = HashMap::from([(
            edge_id.clone(),
            RegisteredProbeEntry::from_spec(&spec).expect("valid StartupPrefixBatchProbe spec"),
        )]);
        let ownership = FrameEdgeOwnership {
            venue_keys_by_edge: BTreeMap::new(),
            priced_edge_ids: BTreeSet::from([edge_id.clone()]),
            diff_only_edge_ids: Vec::new(),
            ever_priced_edge_ids: BTreeSet::new(),
            suppressed_ever_priced_diff_edge_ids: BTreeSet::new(),
        };
        let mk_frame = |stream: &str, seq: u64, target_block: u64, digest: B256| {
            StreamFrameSnapshot {
                stream_name: stream.to_string(),
                ws_url: String::new(),
                connection_epoch: 1,
                seq,
                target_block: Some(target_block),
                target_slot: None,
                fee_recipient: None,
                has_trusted_metadata: true,
                received_at_ms: 1_798_600_000_000.0,
                earliest_expires_at_ms: 1_798_600_010_000.0,
                active_venue_count: 1,
                venues: Vec::new(),
                priced_addresses: Vec::new(),
                state_diff_addresses: Vec::new(),
                withdrawn_addresses: Vec::new(),
                conflicting_addresses: Vec::new(),
                merged_state_diff: BTreeMap::new(),
                state_diff_digest: format!("{digest:#x}"),
                slot_count: 2,
                venue_input_digests: None,
            }
        };
        let target_env1 = WireTargetEnv {
            number: 101,
            timestamp: 1_798_600_012,
            gas_limit: 36_000_000,
            base_fee_per_gas: 1_000_000_000,
            fee_recipient: parse_address_strict(DEFAULT_TITAN_FEE_RECIPIENT).expect("titan fee"),
            prevrandao: None,
            excess_blob_gas: 0,
        };
        let target_env2 = WireTargetEnv {
            number: 102,
            timestamp: 1_798_600_024,
            ..target_env1.clone()
        };
        let fee_titan = FeeRecipientSpec::Address(target_env1.fee_recipient);
        let targets = vec![edge_id.clone()];

        exec.advance_block_scope(head1, 1);

        // 1) Frame 1 (dirty probe): mutates slot 0x01 (unrelated) and slot 0x2a (read by edge).
        let mut diff1 = CanonicalStateDiff::default();
        let mut acct1 = StateDiffAccountOverride::default();
        acct1
            .slots
            .insert(slot_01, B256::from(U256::from(999u64).to_be_bytes::<32>()));
        acct1.slots.insert(
            slot_42,
            B256::from(U256::from(2_500u64).to_be_bytes::<32>()),
        );
        diff1.accounts.insert(shared_oracle, acct1);
        let digest1 = diff1.compute_full_digest();
        let frame1 = mk_frame("titan-eu", 1, 101, digest1);
        let req1 = R2ProbeBatchRequest {
            chain_id: 1,
            parent_hash: head1,
            graph_generation: 1,
            block_scope_digest: head1,
            target_env: target_env1.clone(),
            owner_address: owner,
            fee_recipient: fee_titan,
            snapshot: &frame1,
            ownership: &ownership,
            exec_state_diff: &diff1,
            state_diff_digest: digest1,
            target_edge_ids: &targets,
            probes: &probes,
            base_r2_overrides: &[],
            required_code_bundle_ids: &[],
            default_recorder_code_bundle_id: None,
            harness_addresses: &[owner],
            deadline_ms_from_now: Some(500),
            is_replay: false,
        };
        let out1 = exec
            .execute_frame_r2_probes_with_parsed_diff_and_cancel(
                &req1,
                &diff1,
                HotPoolTier::HighPriority,
                false,
                &overlay_store,
                Some(&cancel),
                || true,
                &clock,
            )
            .expect("frame 1 dirty probe must succeed");
        assert_eq!(out1.dirty_probed, 1);
        assert_eq!(out1.cache_hits, 0);
        assert_eq!(out1.unwitnessed_edges, 0);
        assert_eq!(
            out1.fresh_positive_quotes,
            vec![EdgeQuote::new(
                edge_id.clone(),
                U256::from(1_000u64),
                U256::from(2_500u64),
            )]
        );
        assert_eq!(
            out1.witnessed_slots_by_edge.get(&edge_id),
            Some(&vec![(shared_oracle, slot_42)]),
            "dirty probe must report exact SLOAD witnessed slot (0x2a) without unrelated slot (0x01)"
        );
        assert_eq!(exec.witnessed_slots_store_len(), 1);

        // 2) Frame 2 (NativeWitnessQuoteCache hit): mutates ONLY unrelated slot 0x01 while
        //    keeping slot 0x2a unchanged -> MUST hit witness cache AND STILL return slot 0x2a!
        let mut diff2 = CanonicalStateDiff::default();
        let mut acct2 = StateDiffAccountOverride::default();
        acct2.slots.insert(
            slot_01,
            B256::from(U256::from(7_777u64).to_be_bytes::<32>()),
        );
        acct2.slots.insert(
            slot_42,
            B256::from(U256::from(2_500u64).to_be_bytes::<32>()),
        );
        diff2.accounts.insert(shared_oracle, acct2);
        let digest2 = diff2.compute_full_digest();
        assert_ne!(digest1, digest2);
        let frame2 = mk_frame("titan-eu", 2, 101, digest2);
        let req2 = R2ProbeBatchRequest {
            chain_id: 1,
            parent_hash: head1,
            graph_generation: 1,
            block_scope_digest: head1,
            target_env: target_env1,
            owner_address: owner,
            fee_recipient: fee_titan,
            snapshot: &frame2,
            ownership: &ownership,
            exec_state_diff: &diff2,
            state_diff_digest: digest2,
            target_edge_ids: &targets,
            probes: &probes,
            base_r2_overrides: &[],
            required_code_bundle_ids: &[],
            default_recorder_code_bundle_id: None,
            harness_addresses: &[owner],
            deadline_ms_from_now: Some(500),
            is_replay: false,
        };
        let out2 = exec
            .execute_frame_r2_probes_with_parsed_diff_and_cancel(
                &req2,
                &diff2,
                HotPoolTier::HighPriority,
                false,
                &overlay_store,
                Some(&cancel),
                || true,
                &clock,
            )
            .expect("frame 2 cached hit must succeed");
        assert_eq!(out2.dirty_probed, 0);
        assert_eq!(out2.cache_hits, 1);
        assert_eq!(out2.witness_hits, 1);
        assert_eq!(
            out2.fresh_positive_quotes,
            vec![EdgeQuote::new(
                edge_id.clone(),
                U256::from(1_000u64),
                U256::from(2_500u64),
            )]
        );
        assert_eq!(
            out2.witnessed_slots_by_edge.get(&edge_id),
            Some(&vec![(shared_oracle, slot_42)]),
            "NativeWitnessQuoteCache hit MUST still carry exact per-edge witnessed_slots_by_edge"
        );

        // 3) Head advance (`advance_block_scope`) clears ScopedWitnessedSlotsStore and prevents
        //    head1's witnessed slots from leaking into head2 (even on a pre-seeded cache hit!).
        exec.advance_block_scope(head2, 2);
        assert_eq!(
            exec.witnessed_slots_store_len(),
            0,
            "advance_block_scope must clear prior block's witnessed slots"
        );
        let frame3 = mk_frame("titan-eu", 3, 102, digest2);
        let dep3 = LazyDepDigestCtx::new(&frame3, &ownership, &diff2, fee_titan, digest2)
            .compute_for_edge(
                &edge_id,
                probes.get(&edge_id).expect("registered probe entry"),
            );
        exec.seed_stream_witness_quote_for_test(
            "titan-eu",
            &overlay_store,
            head2,
            &edge_id,
            dep3,
            (U256::from(1_000u64), U256::from(2_500u64)),
        );
        let req3 = R2ProbeBatchRequest {
            chain_id: 1,
            parent_hash: head2,
            graph_generation: 2,
            block_scope_digest: head2,
            target_env: target_env2.clone(),
            owner_address: owner,
            fee_recipient: fee_titan,
            snapshot: &frame3,
            ownership: &ownership,
            exec_state_diff: &diff2,
            state_diff_digest: digest2,
            target_edge_ids: &targets,
            probes: &probes,
            base_r2_overrides: &[],
            required_code_bundle_ids: &[],
            default_recorder_code_bundle_id: None,
            harness_addresses: &[owner],
            deadline_ms_from_now: Some(500),
            is_replay: false,
        };
        let out3 = exec
            .execute_frame_r2_probes_with_parsed_diff_and_cancel(
                &req3,
                &diff2,
                HotPoolTier::HighPriority,
                false,
                &overlay_store,
                Some(&cancel),
                || true,
                &clock,
            )
            .expect("head2 seeded hit must succeed");
        assert_eq!(out3.cache_hits, 1);
        assert_eq!(out3.dirty_probed, 0);
        assert!(
            out3.witnessed_slots_by_edge.is_empty(),
            "head1 witnessed slots must NEVER leak into head2 after advance_block_scope"
        );

        // 4) Re-probing on head2 populates ScopedWitnessedSlotsStore, and `clear_for_new_head`
        //    clears it cleanly.
        let mut diff4 = CanonicalStateDiff::default();
        let mut acct4 = StateDiffAccountOverride::default();
        acct4.slots.insert(
            slot_42,
            B256::from(U256::from(3_100u64).to_be_bytes::<32>()),
        );
        diff4.accounts.insert(shared_oracle, acct4);
        let digest4 = diff4.compute_full_digest();
        let frame4 = mk_frame("titan-eu", 4, 102, digest4);
        let req4 = R2ProbeBatchRequest {
            chain_id: 1,
            parent_hash: head2,
            graph_generation: 2,
            block_scope_digest: head2,
            target_env: target_env2,
            owner_address: owner,
            fee_recipient: fee_titan,
            snapshot: &frame4,
            ownership: &ownership,
            exec_state_diff: &diff4,
            state_diff_digest: digest4,
            target_edge_ids: &targets,
            probes: &probes,
            base_r2_overrides: &[],
            required_code_bundle_ids: &[],
            default_recorder_code_bundle_id: None,
            harness_addresses: &[owner],
            deadline_ms_from_now: Some(500),
            is_replay: false,
        };
        let out4 = exec
            .execute_frame_r2_probes_with_parsed_diff_and_cancel(
                &req4,
                &diff4,
                HotPoolTier::HighPriority,
                false,
                &overlay_store,
                Some(&cancel),
                || true,
                &clock,
            )
            .expect("head2 dirty probe must succeed");
        assert_eq!(out4.dirty_probed, 1);
        assert_eq!(
            out4.fresh_positive_quotes,
            vec![EdgeQuote::new(
                edge_id.clone(),
                U256::from(1_000u64),
                U256::from(3_100u64),
            )]
        );
        assert_eq!(
            out4.witnessed_slots_by_edge.get(&edge_id),
            Some(&vec![(shared_oracle, slot_42)])
        );
        assert_eq!(exec.witnessed_slots_store_len(), 1);

        exec.clear_for_new_head();
        assert_eq!(
            exec.witnessed_slots_store_len(),
            0,
            "clear_for_new_head must clear ScopedWitnessedSlotsStore"
        );
    }
}
