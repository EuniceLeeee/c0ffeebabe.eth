//! Pure, strongly-typed, zero-JSON Rust execution facts, strict BatchProbe protocol dispatch,
//! R2 dependency digests, slot-read witness invalidation, Bucket B `NativePropAmmOverlayStore`,
//! and bounded `R2SimRejectCache`.
//!
//! Covers v1.5 checklist invariants:
//! - `P0-C10`: Unified single-classification `ExecFact` enum & negative/convergence cache gates
//! - `P0-C6`: Strict `BatchProbe` protocol dispatch (`0xba7c0001`, `processed == 1`, zero 32B fallback)
//! - `P0-C9`: Fail-closed `parse_probe_spec` (never `Address::ZERO` / empty calldata)
//! - `P0-C2` / `P0-C3`: R2 `dep_digest` (3-state `fee_recipient` + all maker/pool direct digests)
//!   and `witness_matches_state_diff` (`touched_accounts` + every address in `witness.slots`
//!   checked against storage slots AND `balance`/`nonce`/`code`/`state_clear` overrides)
//! - `P0-C4`: `NativePropAmmOverlayStore` 5 Bucket B protections
//! - `P0-C7`: Bounded per-block/generation `R2SimRejectCache` & exact rational base-path watermark

use std::collections::{BTreeMap, BTreeSet, HashMap, VecDeque};
use std::fmt;
use std::sync::{Arc, RwLock};

use alloy_primitives::map::{
    AddressHashMap, AddressHashSet, HashMap as FastHashMap, HashSet as FastHashSet,
};
use alloy_primitives::{keccak256, Address, B256, U256, U512};

use crate::r2_receipt_decode::{
    decode_node_program_quote_reason_bytes, decode_runtime_hop_failed_bytes,
    default_node_quote_receipt_tag, runtime_hop_failed_selector, startup_prefix_receipt_topic,
};

// ============================================================================
// Constants
// ============================================================================

/// Canonical `StartupPrefixBatchProbe` item envelope magic (`0xba7c0001`).
pub const BATCH_PROBE_MAGIC: u64 = 0xba7c_0001;

/// `runBatch` selector on the BatchProbe owner harness (`0xba7c0000`).
pub const BATCH_PROBE_RUN_BATCH_SELECTOR: [u8; 4] = [0xba, 0x7c, 0x00, 0x00];

/// `probeOne` selector on the BatchProbe owner harness (`0xba7c0001`).
pub const BATCH_PROBE_PROBE_ONE_SELECTOR: [u8; 4] = [0xba, 0x7c, 0x00, 0x01];

/// Default per-item gas ceiling inside `StartupPrefixBatchProbe` (`3_500_000`).
pub const DEFAULT_STARTUP_BATCH_ITEM_GAS_CAP: u64 = 3_500_000;

/// Near-gas-cap safety margin (`150_000` gas, matching `startup-prefix-batch-probe.ts:L440`).
pub const NEAR_GAS_CAP_MARGIN: u64 = 150_000;

/// Maximum nested `RuntimeHopFailed` unwrap depth (`startup-prefix-program.ts:L223-L251`).
pub use crate::r2_receipt_decode::STARTUP_FAILURE_MAX_DEPTH;

/// Default primary stream name for Bucket B overlay selection.
pub const DEFAULT_PRIMARY_STREAM_NAME: &str = "bombora";

/// Default bounded capacity for `R2SimRejectCache`.
pub const DEFAULT_SIM_REJECT_CACHE_CAPACITY: usize = 4_096;

// ============================================================================
// Internal Hex Helpers (Strict, Fail-Closed, Zero Panics)
// ============================================================================

#[inline]
fn hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

/// Decodes a strict `0x`/`0X`-prefixed even-length hex string into bytes.
pub fn decode_prefixed_hex_strict(s: &str) -> Option<Vec<u8>> {
    let raw = s.as_bytes();
    if raw.len() < 2 || raw[0] != b'0' || (raw[1] != b'x' && raw[1] != b'X') {
        return None;
    }
    let body = &raw[2..];
    if !body.len().is_multiple_of(2) {
        return None;
    }
    let mut out = Vec::with_capacity(body.len() / 2);
    for chunk in body.as_chunks::<2>().0 {
        let hi = hex_nibble(chunk[0])?;
        let lo = hex_nibble(chunk[1])?;
        out.push((hi << 4) | lo);
    }
    Some(out)
}

/// Decodes a strict `0x`/`0X`-prefixed fixed-size hex string into `[u8; N]`.
pub fn decode_fixed_hex_strict<const N: usize>(s: &str) -> Option<[u8; N]> {
    let raw = s.as_bytes();
    if raw.len() != 2 + N * 2 || raw[0] != b'0' || (raw[1] != b'x' && raw[1] != b'X') {
        return None;
    }
    let body = &raw[2..];
    let mut out = [0u8; N];
    for (slot, chunk) in out.iter_mut().zip(body.as_chunks::<2>().0) {
        let hi = hex_nibble(chunk[0])?;
        let lo = hex_nibble(chunk[1])?;
        *slot = (hi << 4) | lo;
    }
    Some(out)
}

/// Parses a strict `0x`-prefixed 20-byte Ethereum address.
pub fn parse_address_strict(s: &str) -> Option<Address> {
    decode_fixed_hex_strict::<20>(s.trim()).map(Address::from)
}

/// Parses a strict `0x`-prefixed 32-byte word (`B256`).
pub fn parse_b256_strict(s: &str) -> Option<B256> {
    decode_fixed_hex_strict::<32>(s.trim()).map(B256::from)
}

#[inline]
fn u256_to_u64_exact(v: U256) -> Option<u64> {
    u64::try_from(v).ok()
}

#[inline]
fn u256_to_usize_exact(v: U256) -> Option<usize> {
    usize::try_from(v).ok()
}

#[inline]
fn normalize_stream_key(stream_name: &str) -> String {
    let trimmed = stream_name.trim();
    if trimmed.is_empty() {
        DEFAULT_PRIMARY_STREAM_NAME.to_string()
    } else {
        trimmed.to_ascii_lowercase()
    }
}

// ============================================================================
// 1. Unified Execution Fact Classification (`P0-C10`)
// ============================================================================

/// Single authoritative execution fact classification for REVM / R2 / R3a outcomes (`P0-C10`).
///
/// Every simulation or probe is classified ONCE into one of these 7 variants.
/// Downstream caches, telemetry, and settlement decisions consume `ExecFact` directly:
/// - `zero_out`, OOG/Halt, unwitnessed/near-gas-cap reverts, `TimedOut`, `Cancelled`, `NotRun`,
///   and `InfraError` can NEVER enter negative caches or convergence caches.
/// - Unexecuted amounts NEVER fabricate `"0"`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ExecFact {
    /// Cleanly executed EVM call with strictly positive gross profit (`gross_profit_wei > 0`).
    PositiveGross {
        gross_profit_wei: U256,
        amount_in_wei: U256,
        gas_used: u64,
        pre_profit_token_balance: Option<U256>,
    },
    /// Cleanly executed EVM call that did NOT revert, with non-positive gross profit
    /// (`gross_profit_wei == 0`) or zero output (`zero_out == true`).
    ///
    /// Note: `zero_out == true` is NEVER eligible for negative or convergence caches.
    NonPositiveGross {
        gross_profit_wei: U256,
        amount_in_wei: U256,
        gas_used: u64,
        zero_out: bool,
    },
    /// Deterministic EVM `REVERT` opcode outcome.
    ///
    /// Eligible for negative/convergence caches ONLY when `witness_eligible == true`,
    /// `!touched_accounts.is_empty()`, AND `!witnessed_slots.is_empty()`.
    VerifiedRevert {
        reason: String,
        witness_eligible: bool,
        touched_accounts: Vec<Address>,
        witnessed_slots: Vec<(Address, B256)>,
    },
    /// Execution aborted due to frame/evaluation deadline expiry.
    TimedOut,
    /// Execution cooperatively cancelled (reorg, quote withdraw, disconnect, preemption).
    Cancelled,
    /// Execution was never started (capped, deferred, budget exhausted before launch).
    NotRun,
    /// Non-revert EVM halt (OOG, InvalidOpcode, StackOverflow), MDBX error, decode error,
    /// invalid probe spec, or transport failure.
    InfraError {
        stage: String,
        code: String,
        message: String,
    },
}

/// Raw REVM / probe execution outcome fed into the single authoritative classifier
/// [`ExecFact::classify_revm_outcome`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RevmOutcomeInput {
    Success {
        gross_profit_wei: U256,
        amount_in_wei: U256,
        gas_used: u64,
        zero_out: bool,
        pre_profit_token_balance: Option<U256>,
    },
    Revert {
        reason: String,
        revert_witness_eligible: bool,
        near_gas_cap: bool,
        unwitnessed_account_read: bool,
        touched_accounts: Vec<Address>,
        witnessed_slots: Vec<(Address, B256)>,
    },
    /// EVM non-revert halt (e.g. `OutOfGas`, `InvalidFEOpcode`, `StackOverflow`).
    Halt {
        code: String,
        message: String,
    },
    TimedOut,
    Cancelled,
    NotRun,
    InfraError {
        stage: String,
        code: String,
        message: String,
    },
}

impl ExecFact {
    /// Classifies a raw REVM execution outcome ONCE into the authoritative [`ExecFact`].
    pub fn classify_revm_outcome(input: RevmOutcomeInput) -> Self {
        match input {
            RevmOutcomeInput::Success {
                gross_profit_wei,
                amount_in_wei,
                gas_used,
                zero_out,
                pre_profit_token_balance,
            } => {
                if !zero_out && !gross_profit_wei.is_zero() && !amount_in_wei.is_zero() {
                    Self::PositiveGross {
                        gross_profit_wei,
                        amount_in_wei,
                        gas_used,
                        pre_profit_token_balance,
                    }
                } else {
                    Self::NonPositiveGross {
                        gross_profit_wei: U256::ZERO,
                        amount_in_wei,
                        gas_used,
                        zero_out: zero_out || amount_in_wei.is_zero(),
                    }
                }
            }
            RevmOutcomeInput::Revert {
                reason,
                revert_witness_eligible,
                near_gas_cap,
                unwitnessed_account_read,
                touched_accounts,
                witnessed_slots,
            } => {
                let eligible = revert_witness_eligible
                    && !near_gas_cap
                    && !unwitnessed_account_read
                    && !touched_accounts.is_empty()
                    && !witnessed_slots.is_empty();
                Self::VerifiedRevert {
                    reason,
                    witness_eligible: eligible,
                    touched_accounts,
                    witnessed_slots,
                }
            }
            RevmOutcomeInput::Halt { code, message } => Self::InfraError {
                stage: "revm_halt".to_string(),
                code,
                message,
            },
            RevmOutcomeInput::TimedOut => Self::TimedOut,
            RevmOutcomeInput::Cancelled => Self::Cancelled,
            RevmOutcomeInput::NotRun => Self::NotRun,
            RevmOutcomeInput::InfraError {
                stage,
                code,
                message,
            } => Self::InfraError {
                stage,
                code,
                message,
            },
        }
    }

    /// Classifies a decoded [`BatchProbeOutcome`] + witness metadata ONCE into [`ExecFact`].
    pub fn from_batch_probe_outcome(
        outcome: &BatchProbeOutcome,
        unwitnessed_account_read: bool,
        touched_accounts: Vec<Address>,
        witnessed_slots: Vec<(Address, B256)>,
    ) -> Self {
        match outcome {
            BatchProbeOutcome::Quoted {
                amount_in,
                amount_out,
                gas_used,
                ..
            } => {
                if amount_in.is_zero() || amount_out.is_zero() {
                    Self::NonPositiveGross {
                        gross_profit_wei: U256::ZERO,
                        amount_in_wei: *amount_in,
                        gas_used: *gas_used,
                        zero_out: true,
                    }
                } else {
                    Self::PositiveGross {
                        gross_profit_wei: *amount_out,
                        amount_in_wei: *amount_in,
                        gas_used: *gas_used,
                        pre_profit_token_balance: None,
                    }
                }
            }
            BatchProbeOutcome::ZeroOut {
                amount_in,
                gas_used,
                ..
            } => Self::NonPositiveGross {
                gross_profit_wei: U256::ZERO,
                amount_in_wei: *amount_in,
                gas_used: *gas_used,
                zero_out: true,
            },
            BatchProbeOutcome::InnerRevert {
                decoded_failure,
                near_gas_cap,
                is_target_leg_revert,
                ..
            } => {
                let reason = match decoded_failure {
                    Some(f) => format!("hop_{}_revert", f.hop),
                    None if *near_gas_cap => "near_gas_cap".to_string(),
                    None => "batch_probe_revert".to_string(),
                };
                // G4 3-guard: negative cache requires deterministic non-near-gas-cap revert,
                // verified non-unwitnessed reads, non-empty touched_accounts & witnessed_slots.
                let witness_eligible = !*near_gas_cap
                    && (*is_target_leg_revert || decoded_failure.is_some())
                    && !unwitnessed_account_read
                    && !touched_accounts.is_empty()
                    && !witnessed_slots.is_empty();
                Self::VerifiedRevert {
                    reason,
                    witness_eligible,
                    touched_accounts,
                    witnessed_slots,
                }
            }
        }
    }

    /// Single authoritative gate deciding whether this fact may enter a negative / revert cache.
    ///
    /// Strictly `true` ONLY for a verified deterministic `REVERT` with complete G4 witness
    /// (`witness_eligible == true && !touched_accounts.is_empty() && !witnessed_slots.is_empty()`).
    /// Guaranteed `false` for `zero_out`, OOG, Halt, unwitnessed, `TimedOut`, `Cancelled`,
    /// `NotRun`, `InfraError`, and `PositiveGross`.
    pub fn is_negative_cache_eligible(&self) -> bool {
        match self {
            Self::VerifiedRevert {
                witness_eligible,
                touched_accounts,
                witnessed_slots,
                ..
            } => *witness_eligible && !touched_accounts.is_empty() && !witnessed_slots.is_empty(),
            Self::PositiveGross { .. }
            | Self::NonPositiveGross { .. }
            | Self::TimedOut
            | Self::Cancelled
            | Self::NotRun
            | Self::InfraError { .. } => false,
        }
    }

    /// Single authoritative gate deciding whether this execution fact is clean enough for
    /// empty-frame convergence short-circuit caching (`P0-C10`).
    ///
    /// Guaranteed `false` for `zero_out`, OOG, Halt, unwitnessed/incomplete reverts,
    /// `TimedOut`, `Cancelled`, `NotRun`, and `InfraError`.
    pub fn is_convergence_cache_eligible(&self) -> bool {
        match self {
            Self::PositiveGross {
                gross_profit_wei,
                amount_in_wei,
                ..
            } => !gross_profit_wei.is_zero() && !amount_in_wei.is_zero(),
            Self::NonPositiveGross {
                amount_in_wei,
                zero_out,
                ..
            } => !*zero_out && !amount_in_wei.is_zero(),
            Self::VerifiedRevert {
                witness_eligible,
                touched_accounts,
                witnessed_slots,
                ..
            } => *witness_eligible && !touched_accounts.is_empty() && !witnessed_slots.is_empty(),
            Self::TimedOut | Self::Cancelled | Self::NotRun | Self::InfraError { .. } => false,
        }
    }

    /// Returns `Some(gross_profit_wei)` ONLY when the EVM actually executed and completed
    /// without revert and without `zero_out`. Never fabricates `"0"` for unexecuted / aborted /
    /// reverted / infra-errored executions (`P0-C10`).
    pub fn executed_gross_profit_wei(&self) -> Option<U256> {
        match self {
            Self::PositiveGross {
                gross_profit_wei, ..
            } => (!gross_profit_wei.is_zero()).then_some(*gross_profit_wei),
            Self::NonPositiveGross {
                gross_profit_wei,
                zero_out: false,
                ..
            } => Some(*gross_profit_wei),
            Self::NonPositiveGross { zero_out: true, .. }
            | Self::VerifiedRevert { .. }
            | Self::TimedOut
            | Self::Cancelled
            | Self::NotRun
            | Self::InfraError { .. } => None,
        }
    }

    /// Returns `Some(amount_in_wei)` ONLY for executed non-reverted facts.
    /// Never fabricates `"0"` for `NotRun`, `TimedOut`, `Cancelled`, `InfraError`, or reverts.
    pub fn executed_amount_in_wei(&self) -> Option<U256> {
        match self {
            Self::PositiveGross { amount_in_wei, .. }
            | Self::NonPositiveGross { amount_in_wei, .. } => Some(*amount_in_wei),
            Self::VerifiedRevert { .. }
            | Self::TimedOut
            | Self::Cancelled
            | Self::NotRun
            | Self::InfraError { .. } => None,
        }
    }

    /// Returns `pre_profit_token_balance` carried on `PositiveGross` (`P0-B4`).
    pub fn pre_profit_token_balance(&self) -> Option<U256> {
        match self {
            Self::PositiveGross {
                pre_profit_token_balance,
                ..
            } => *pre_profit_token_balance,
            Self::NonPositiveGross { .. }
            | Self::VerifiedRevert { .. }
            | Self::TimedOut
            | Self::Cancelled
            | Self::NotRun
            | Self::InfraError { .. } => None,
        }
    }

    /// Returns `true` iff EVM bytecode actually ran (excludes `TimedOut`, `Cancelled`, `NotRun`, `InfraError`).
    pub fn did_execute_evm(&self) -> bool {
        matches!(
            self,
            Self::PositiveGross { .. }
                | Self::NonPositiveGross { .. }
                | Self::VerifiedRevert { .. }
        )
    }
}

/// Frame-level convergence cache eligibility check (`P0-C10`):
/// requires complete table construction, zero emitted waves, zero aborts/timeouts,
/// AND every recorded [`ExecFact`] in the frame to satisfy `is_convergence_cache_eligible()`.
pub fn frame_is_convergence_cache_eligible(
    facts: &[ExecFact],
    table_complete: bool,
    wave_emitted: bool,
    aborted_or_timed_out: bool,
) -> bool {
    if !table_complete || wave_emitted || aborted_or_timed_out {
        return false;
    }
    facts.iter().all(ExecFact::is_convergence_cache_eligible)
}

// ============================================================================
// 2. Strict BatchProbe Protocol Dispatch (`P0-C6`) & Fail-Closed Probe Spec (`P0-C9`)
// ============================================================================

/// Explicit R2 probe wire protocol selector.
///
/// Dispatch is STRICTLY driven by this enum — there is NO 32-byte raw `uint256` fallback
/// anywhere (`P0-C6`).
pub use mev_contracts::exec_types::ProbeProtocol;

/// Raw unvalidated probe specification input parsed fail-closed by [`parse_probe_spec`] (`P0-C9`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RawProbeSpecInput {
    pub edge_id: String,
    pub protocol: ProbeProtocol,
    pub from_hex: Option<String>,
    pub to_hex: String,
    pub data_hex: String,
    pub gas_limit: u64,
    pub item_gas_cap: Option<u64>,
    pub value_wei: U256,
    pub legs_len: usize,
    pub funding_context: u64,
    pub expected_funding_amount: U256,
    pub diagnostic_key_hex: Option<String>,
    pub diagnostic_flow_hashes_hex: Vec<String>,
    /// Required for `NodeProgramQuote` and `StandaloneStartupPrefix` log verification.
    pub recorder_hex: Option<String>,
    /// Required for `NodeProgramQuote` authentication.
    pub expected_flow_hash_hex: Option<String>,
    /// Optional custom receipt tag for `NodeProgramQuote` (defaults to `keccak256("mev.node-program-quote.receipt.v2")`).
    pub expected_receipt_tag_hex: Option<String>,
    /// Number of before/after observation words for `NodeProgramQuote`.
    pub observation_count: usize,
    /// Optional output word count for `NodeProgramQuote`.
    pub output_words: Option<usize>,
}

/// Fail-closed probe spec parsing/validation errors (`P0-C9`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum InvalidProbeSpec {
    EmptyEdgeId,
    InvalidToAddress,
    ZeroToAddress,
    InvalidFromAddress,
    ZeroFromAddress,
    InvalidCalldataHex,
    EmptyCalldata,
    InvalidBatchProbeSelector { actual: [u8; 4] },
    ZeroGasLimit,
    ZeroLegsLen,
    InvalidDiagnosticKey,
    InvalidFlowHash { index: usize },
    InvalidRecorderAddress,
    InvalidExpectedFlowHash,
    InvalidReceiptTag,
    MissingNodeQuoteAuthField(&'static str),
    MissingStandaloneRecorder,
}

impl fmt::Display for InvalidProbeSpec {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::EmptyEdgeId => write!(f, "invalid_probe_spec: empty edge_id"),
            Self::InvalidToAddress => write!(f, "invalid_probe_spec: invalid to address"),
            Self::ZeroToAddress => write!(f, "invalid_probe_spec: zero to address banned"),
            Self::InvalidFromAddress => write!(f, "invalid_probe_spec: invalid from address"),
            Self::ZeroFromAddress => write!(f, "invalid_probe_spec: zero from address banned"),
            Self::InvalidCalldataHex => write!(f, "invalid_probe_spec: invalid calldata hex"),
            Self::EmptyCalldata => write!(f, "invalid_probe_spec: empty calldata banned"),
            Self::InvalidBatchProbeSelector { actual } => {
                write!(
                    f,
                    "invalid_probe_spec: invalid BatchProbe selector 0x{:02x}{:02x}{:02x}{:02x}",
                    actual[0], actual[1], actual[2], actual[3]
                )
            }
            Self::ZeroGasLimit => write!(f, "invalid_probe_spec: zero gas_limit"),
            Self::ZeroLegsLen => write!(f, "invalid_probe_spec: zero legs_len"),
            Self::InvalidDiagnosticKey => write!(f, "invalid_probe_spec: invalid diagnostic key"),
            Self::InvalidFlowHash { index } => {
                write!(f, "invalid_probe_spec: invalid flow hash at index {index}")
            }
            Self::InvalidRecorderAddress => {
                write!(f, "invalid_probe_spec: invalid recorder address")
            }
            Self::InvalidExpectedFlowHash => {
                write!(f, "invalid_probe_spec: invalid expected flow hash")
            }
            Self::InvalidReceiptTag => write!(f, "invalid_probe_spec: invalid receipt tag"),
            Self::MissingNodeQuoteAuthField(field) => {
                write!(
                    f,
                    "invalid_probe_spec: missing NodeProgramQuote field {field}"
                )
            }
            Self::MissingStandaloneRecorder => {
                write!(
                    f,
                    "invalid_probe_spec: missing StandaloneStartupPrefix recorder"
                )
            }
        }
    }
}

impl std::error::Error for InvalidProbeSpec {}

/// Strictly validated R2 probe specification guaranteed to have non-zero `to` and valid calldata.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ValidatedProbeSpec {
    pub edge_id: String,
    pub protocol: ProbeProtocol,
    pub from: Option<Address>,
    pub to: Address,
    pub calldata: Vec<u8>,
    pub gas_limit: u64,
    pub item_gas_cap: u64,
    pub value_wei: U256,
    pub legs_len: usize,
    pub funding_context: u64,
    pub expected_funding_amount: U256,
    pub diagnostic_key: Option<B256>,
    pub diagnostic_flow_hashes: Vec<B256>,
    pub recorder: Option<Address>,
    pub expected_flow_hash: Option<B256>,
    pub expected_receipt_tag: Option<B256>,
    pub observation_count: usize,
    pub output_words: Option<usize>,
}

/// Fail-closed parser for R2 probe specifications (`P0-C9`).
///
/// Rejects invalid or zero `to` addresses and invalid or empty `data_hex` with explicit
/// `Err(InvalidProbeSpec::...)` — NEVER falls back to `Address::ZERO` or empty calldata!
pub fn parse_probe_spec(raw: &RawProbeSpecInput) -> Result<ValidatedProbeSpec, InvalidProbeSpec> {
    let edge_id = raw.edge_id.trim();
    if edge_id.is_empty() {
        return Err(InvalidProbeSpec::EmptyEdgeId);
    }

    let to = parse_address_strict(&raw.to_hex).ok_or(InvalidProbeSpec::InvalidToAddress)?;
    if to.is_zero() {
        return Err(InvalidProbeSpec::ZeroToAddress);
    }

    let from = match raw.from_hex.as_deref() {
        Some(f_hex) => {
            let addr = parse_address_strict(f_hex).ok_or(InvalidProbeSpec::InvalidFromAddress)?;
            if addr.is_zero() {
                return Err(InvalidProbeSpec::ZeroFromAddress);
            }
            Some(addr)
        }
        None => None,
    };

    let calldata = decode_prefixed_hex_strict(raw.data_hex.trim())
        .ok_or(InvalidProbeSpec::InvalidCalldataHex)?;
    if calldata.is_empty() {
        return Err(InvalidProbeSpec::EmptyCalldata);
    }

    if raw.protocol == ProbeProtocol::StartupPrefixBatchProbe {
        if calldata.len() < 4 {
            return Err(InvalidProbeSpec::EmptyCalldata);
        }
        let sel = [calldata[0], calldata[1], calldata[2], calldata[3]];
        if sel != BATCH_PROBE_RUN_BATCH_SELECTOR && sel != BATCH_PROBE_PROBE_ONE_SELECTOR {
            return Err(InvalidProbeSpec::InvalidBatchProbeSelector { actual: sel });
        }
    }

    if raw.gas_limit == 0 {
        return Err(InvalidProbeSpec::ZeroGasLimit);
    }
    if raw.legs_len == 0 {
        return Err(InvalidProbeSpec::ZeroLegsLen);
    }

    let diagnostic_key = match raw.diagnostic_key_hex.as_deref() {
        Some(k) => Some(parse_b256_strict(k).ok_or(InvalidProbeSpec::InvalidDiagnosticKey)?),
        None => None,
    };

    let mut diagnostic_flow_hashes = Vec::with_capacity(raw.diagnostic_flow_hashes_hex.len());
    for (idx, fh) in raw.diagnostic_flow_hashes_hex.iter().enumerate() {
        let parsed =
            parse_b256_strict(fh).ok_or(InvalidProbeSpec::InvalidFlowHash { index: idx })?;
        diagnostic_flow_hashes.push(parsed);
    }

    let recorder = match raw.recorder_hex.as_deref() {
        Some(r) => Some(parse_address_strict(r).ok_or(InvalidProbeSpec::InvalidRecorderAddress)?),
        None => None,
    };
    let expected_flow_hash = match raw.expected_flow_hash_hex.as_deref() {
        Some(fh) => Some(parse_b256_strict(fh).ok_or(InvalidProbeSpec::InvalidExpectedFlowHash)?),
        None => None,
    };
    let expected_receipt_tag = match raw.expected_receipt_tag_hex.as_deref() {
        Some(t) => Some(parse_b256_strict(t).ok_or(InvalidProbeSpec::InvalidReceiptTag)?),
        None => None,
    };

    match raw.protocol {
        ProbeProtocol::NodeProgramQuote => {
            if diagnostic_key.is_none() {
                return Err(InvalidProbeSpec::MissingNodeQuoteAuthField(
                    "diagnostic_key",
                ));
            }
            if recorder.is_none() {
                return Err(InvalidProbeSpec::MissingNodeQuoteAuthField("recorder"));
            }
            if expected_flow_hash.is_none() {
                return Err(InvalidProbeSpec::MissingNodeQuoteAuthField(
                    "expected_flow_hash",
                ));
            }
            if raw.observation_count == 0 {
                return Err(InvalidProbeSpec::MissingNodeQuoteAuthField(
                    "observation_count",
                ));
            }
        }
        ProbeProtocol::StandaloneStartupPrefix => {
            if recorder.is_none() {
                return Err(InvalidProbeSpec::MissingStandaloneRecorder);
            }
        }
        ProbeProtocol::StartupPrefixBatchProbe => {}
    }

    let item_gas_cap = raw.item_gas_cap.unwrap_or_else(|| {
        if raw.gas_limit > 1_000_000 {
            raw.gas_limit
                .saturating_sub(500_000)
                .min(DEFAULT_STARTUP_BATCH_ITEM_GAS_CAP)
        } else {
            raw.gas_limit
        }
    });

    Ok(ValidatedProbeSpec {
        edge_id: edge_id.to_string(),
        protocol: raw.protocol,
        from,
        to,
        calldata,
        gas_limit: raw.gas_limit,
        item_gas_cap,
        value_wei: raw.value_wei,
        legs_len: raw.legs_len,
        funding_context: raw.funding_context,
        expected_funding_amount: raw.expected_funding_amount,
        diagnostic_key,
        diagnostic_flow_hashes,
        recorder,
        expected_flow_hash,
        expected_receipt_tag,
        observation_count: raw.observation_count,
        output_words: raw.output_words,
    })
}

/// Single decoded `StartupPrefixReceipt` entry (`hop == -1` for initial funding seed).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DecodedStartupReceipt {
    pub hop: i32,
    pub amount_in: U256,
    pub amount_spent: U256,
    pub amount_out: U256,
}

/// Authenticated `RuntimeHopFailed` inner failure decoded from revert payload.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DecodedHopFailure {
    pub hop: i32,
    pub call_target: Address,
    pub reason: Vec<u8>,
}

/// Strongly-typed log entry for `StandaloneStartupPrefix` decoding.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProbeReceiptLog {
    pub address: Address,
    pub topics: Vec<B256>,
    pub data: Vec<u8>,
}

/// Strict BatchProbe / probe protocol decode errors (`P0-C6`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BatchProbeDecodeError {
    TruncatedHeader { actual_len: usize },
    UnexpectedProcessedCount { processed: U256 },
    TruncatedItemLength { actual_len: usize },
    TruncatedItemBody { rsize: usize, actual_len: usize },
    InvalidMagic { actual: U256 },
    InvalidOkFlag { actual: U256 },
    InvalidGasUsed { actual: U256 },
    InvalidCountOrSize { actual: U256 },
    TruncatedReceipts { count: usize, rsize: usize },
    ReceiptCoverageMismatch { expected: usize, actual: usize },
    ReceiptContinuityMismatch { receipt_index: usize },
    TruncatedRevertPayload { size: usize, rsize: usize },
    InvalidStandaloneLog { log_index: usize },
    MissingAuthenticatedReceipt,
    ReceiptAuthenticationFailed,
    InvalidNodeReceiptShape,
    MissingProtocolMetadata(&'static str),
}

impl fmt::Display for BatchProbeDecodeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::TruncatedHeader { actual_len } => {
                write!(f, "batch_probe_truncated_header: len={actual_len}")
            }
            Self::UnexpectedProcessedCount { processed } => {
                write!(f, "batch_probe_unexpected_processed: processed={processed}")
            }
            Self::TruncatedItemLength { actual_len } => {
                write!(f, "batch_probe_truncated_item_length: len={actual_len}")
            }
            Self::TruncatedItemBody { rsize, actual_len } => {
                write!(
                    f,
                    "batch_probe_truncated_item_body: rsize={rsize} len={actual_len}"
                )
            }
            Self::InvalidMagic { actual } => {
                write!(f, "batch_probe_invalid_magic: actual={actual:#x}")
            }
            Self::InvalidOkFlag { actual } => {
                write!(f, "batch_probe_invalid_ok_flag: actual={actual}")
            }
            Self::InvalidGasUsed { actual } => {
                write!(f, "batch_probe_invalid_gas_used: actual={actual}")
            }
            Self::InvalidCountOrSize { actual } => {
                write!(f, "batch_probe_invalid_count_or_size: actual={actual}")
            }
            Self::TruncatedReceipts { count, rsize } => {
                write!(
                    f,
                    "batch_probe_truncated_receipts: count={count} rsize={rsize}"
                )
            }
            Self::ReceiptCoverageMismatch { expected, actual } => {
                write!(
                    f,
                    "batch_probe_receipt_coverage_mismatch: expected={expected} actual={actual}"
                )
            }
            Self::ReceiptContinuityMismatch { receipt_index } => {
                write!(
                    f,
                    "batch_probe_receipt_continuity_mismatch: index={receipt_index}"
                )
            }
            Self::TruncatedRevertPayload { size, rsize } => {
                write!(
                    f,
                    "batch_probe_truncated_revert_payload: size={size} rsize={rsize}"
                )
            }
            Self::InvalidStandaloneLog { log_index } => {
                write!(f, "standalone_invalid_receipt_log: index={log_index}")
            }
            Self::MissingAuthenticatedReceipt => {
                write!(f, "node_quote_missing_authenticated_receipt")
            }
            Self::ReceiptAuthenticationFailed => {
                write!(f, "node_quote_receipt_authentication_failed")
            }
            Self::InvalidNodeReceiptShape => write!(f, "node_quote_invalid_receipt_shape"),
            Self::MissingProtocolMetadata(field) => {
                write!(f, "probe_decode_missing_metadata: {field}")
            }
        }
    }
}

impl std::error::Error for BatchProbeDecodeError {}

/// Decoded outcome from [`dispatch_probe_return`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BatchProbeOutcome {
    /// Positive quote verified with full receipt continuity.
    Quoted {
        amount_in: U256,
        amount_out: U256,
        gas_used: u64,
        receipts: Vec<DecodedStartupReceipt>,
    },
    /// Call succeeded with valid receipts, but output (or input) was zero (`zero_out`).
    /// NEVER classified as `Quoted` and NEVER negative-cached as Revert!
    ZeroOut {
        amount_in: U256,
        amount_out: U256,
        gas_used: u64,
    },
    /// Inner BatchProbe (`item_ok == 0`) or outer EVM revert.
    InnerRevert {
        gas_used: u64,
        revert_data: Vec<u8>,
        decoded_failure: Option<DecodedHopFailure>,
        near_gas_cap: bool,
        /// Strictly `true` ONLY when authenticated `decoded_failure` proves `hop == legs_len - 1`
        /// and `!near_gas_cap`. Unattributed reverts ALWAYS have `is_target_leg_revert == false`.
        is_target_leg_revert: bool,
    },
}

/// Unwraps nested authenticated `RuntimeHopFailed` envelopes up to `STARTUP_FAILURE_MAX_DEPTH`,
/// delegating directly to the single canonical `r2_receipt_decode::decode_runtime_hop_failed_bytes`.
pub fn decode_authenticated_startup_failure(
    raw: &[u8],
    diagnostic_key: B256,
    diagnostic_flow_hashes: &[B256],
    legs_len: usize,
) -> Option<DecodedHopFailure> {
    let mut current = raw.to_vec();
    let mut result: Option<DecodedHopFailure> = None;
    for _depth in 0..STARTUP_FAILURE_MAX_DEPTH {
        let Some(env) = decode_runtime_hop_failed_bytes(&current, &diagnostic_key.0, true) else {
            break;
        };
        let flow_hash = B256::from(env.flow_hash);
        let Some(flow_idx) = diagnostic_flow_hashes
            .iter()
            .position(|&fh| fh == flow_hash)
        else {
            break;
        };
        let logical_hop = (flow_idx as isize) - 1;
        if logical_hop < -1 || logical_hop >= (legs_len as isize) {
            break;
        }
        current = env.reason.clone();
        result = Some(DecodedHopFailure {
            hop: logical_hop as i32,
            call_target: Address::from(env.call_target),
            reason: env.reason,
        });
    }
    result
}

/// Strict single-item `StartupPrefixBatchProbe` envelope decoder (`P0-C6`).
///
/// Verifies:
/// 1. Header `processed == 1` (`ret[0..32]`)
/// 2. Valid `rsize >= 128` and `64 + rsize <= ret.len()` (`ret[32..64]`)
/// 3. Exact magic `0xba7c0001` (`ret[64..96]`)
/// 4. Valid `item_ok` in `{0, 1}` (`ret[96..128]`)
/// 5. Exact receipt count (`legs_len + 1`) and hop/amount continuity when `item_ok == 1`
/// 6. Exact revert payload bounds when `item_ok == 0`
///
/// **BANNED**: NEVER falls back to 32-byte raw `uint256` decoding on any truncation or mismatch.
pub fn decode_startup_batch_probe_single(
    spec: &ValidatedProbeSpec,
    return_data: &[u8],
) -> Result<BatchProbeOutcome, BatchProbeDecodeError> {
    if return_data.len() < 32 {
        return Err(BatchProbeDecodeError::TruncatedHeader {
            actual_len: return_data.len(),
        });
    }
    let processed = U256::from_be_slice(&return_data[0..32]);
    if processed != U256::from(1u64) {
        return Err(BatchProbeDecodeError::UnexpectedProcessedCount { processed });
    }
    if return_data.len() < 64 {
        return Err(BatchProbeDecodeError::TruncatedItemLength {
            actual_len: return_data.len(),
        });
    }
    let rsize_u256 = U256::from_be_slice(&return_data[32..64]);
    let rsize =
        u256_to_usize_exact(rsize_u256).ok_or(BatchProbeDecodeError::TruncatedItemBody {
            rsize: usize::MAX,
            actual_len: return_data.len(),
        })?;
    let item_end = 64usize
        .checked_add(rsize)
        .ok_or(BatchProbeDecodeError::TruncatedItemBody {
            rsize,
            actual_len: return_data.len(),
        })?;
    if rsize < 128 || item_end > return_data.len() {
        return Err(BatchProbeDecodeError::TruncatedItemBody {
            rsize,
            actual_len: return_data.len(),
        });
    }

    let magic = U256::from_be_slice(&return_data[64..96]);
    if magic != U256::from(BATCH_PROBE_MAGIC) {
        return Err(BatchProbeDecodeError::InvalidMagic { actual: magic });
    }

    let ok_word = U256::from_be_slice(&return_data[96..128]);
    let item_ok = if ok_word == U256::from(1u64) {
        true
    } else if ok_word.is_zero() {
        false
    } else {
        return Err(BatchProbeDecodeError::InvalidOkFlag { actual: ok_word });
    };

    let gas_word = U256::from_be_slice(&return_data[128..160]);
    let gas_used = u256_to_u64_exact(gas_word)
        .ok_or(BatchProbeDecodeError::InvalidGasUsed { actual: gas_word })?;

    let count_word = U256::from_be_slice(&return_data[160..192]);
    let count_or_size = u256_to_usize_exact(count_word)
        .ok_or(BatchProbeDecodeError::InvalidCountOrSize { actual: count_word })?;

    if item_ok {
        let needed_bytes = count_or_size
            .checked_mul(128)
            .and_then(|n| n.checked_add(128))
            .ok_or(BatchProbeDecodeError::TruncatedReceipts {
                count: count_or_size,
                rsize,
            })?;
        if needed_bytes > rsize {
            return Err(BatchProbeDecodeError::TruncatedReceipts {
                count: count_or_size,
                rsize,
            });
        }
        let expected_receipts =
            spec.legs_len
                .checked_add(1)
                .ok_or(BatchProbeDecodeError::ReceiptCoverageMismatch {
                    expected: usize::MAX,
                    actual: count_or_size,
                })?;
        if count_or_size != expected_receipts {
            return Err(BatchProbeDecodeError::ReceiptCoverageMismatch {
                expected: expected_receipts,
                actual: count_or_size,
            });
        }

        let mut receipts = Vec::with_capacity(count_or_size);
        let mut prev_out = spec.expected_funding_amount;
        for r in 0..count_or_size {
            let base = 192 + r * 128;
            let hop = U256::from_be_slice(&return_data[base..base + 32]);
            let amount_in = U256::from_be_slice(&return_data[base + 32..base + 64]);
            let amount_out = U256::from_be_slice(&return_data[base + 64..base + 96]);
            let amount_spent = U256::from_be_slice(&return_data[base + 96..base + 128]);

            let expected_hop = if r == 0 {
                spec.funding_context
            } else {
                (r - 1) as u64
            };
            let expected_in = if r == 0 {
                spec.expected_funding_amount
            } else {
                prev_out
            };

            let continuity_ok = hop == U256::from(expected_hop)
                && amount_in == expected_in
                && amount_spent <= amount_in
                && (r != 0
                    || (amount_out == spec.expected_funding_amount
                        && amount_spent == spec.expected_funding_amount));
            if !continuity_ok {
                return Err(BatchProbeDecodeError::ReceiptContinuityMismatch { receipt_index: r });
            }

            prev_out = amount_out;
            receipts.push(DecodedStartupReceipt {
                hop: if r == 0 { -1 } else { (r - 1) as i32 },
                amount_in,
                amount_spent,
                amount_out,
            });
        }

        let (last_in, last_out) = receipts
            .last()
            .map(|r| (r.amount_in, r.amount_out))
            .unwrap_or((U256::ZERO, U256::ZERO));
        if last_in.is_zero() || last_out.is_zero() {
            return Ok(BatchProbeOutcome::ZeroOut {
                amount_in: last_in,
                amount_out: last_out,
                gas_used,
            });
        }
        Ok(BatchProbeOutcome::Quoted {
            amount_in: last_in,
            amount_out: last_out,
            gas_used,
            receipts,
        })
    } else {
        let needed = 128usize.checked_add(count_or_size).ok_or(
            BatchProbeDecodeError::TruncatedRevertPayload {
                size: count_or_size,
                rsize,
            },
        )?;
        if needed > rsize {
            return Err(BatchProbeDecodeError::TruncatedRevertPayload {
                size: count_or_size,
                rsize,
            });
        }
        let revert_data = return_data[192..192 + count_or_size].to_vec();
        let decoded_failure = spec.diagnostic_key.and_then(|key| {
            decode_authenticated_startup_failure(
                &revert_data,
                key,
                &spec.diagnostic_flow_hashes,
                spec.legs_len,
            )
        });
        let near_gas_cap = decoded_failure.is_none()
            && gas_used >= spec.item_gas_cap.saturating_sub(NEAR_GAS_CAP_MARGIN);
        let target_hop = spec.legs_len.saturating_sub(1) as i32;
        let is_target_leg_revert = !near_gas_cap
            && decoded_failure
                .as_ref()
                .is_some_and(|f| f.hop == target_hop);
        Ok(BatchProbeOutcome::InnerRevert {
            gas_used,
            revert_data,
            decoded_failure,
            near_gas_cap,
            is_target_leg_revert,
        })
    }
}

/// Decodes a `NodeProgramQuote` terminal-revert authenticated receipt (`P0-C6`).
fn decode_node_program_quote_return(
    spec: &ValidatedProbeSpec,
    return_data: &[u8],
    gas_used: u64,
) -> Result<BatchProbeOutcome, BatchProbeDecodeError> {
    let key = spec
        .diagnostic_key
        .ok_or(BatchProbeDecodeError::MissingProtocolMetadata(
            "diagnostic_key",
        ))?;
    let recorder = spec
        .recorder
        .ok_or(BatchProbeDecodeError::MissingProtocolMetadata("recorder"))?;
    let expected_flow =
        spec.expected_flow_hash
            .ok_or(BatchProbeDecodeError::MissingProtocolMetadata(
                "expected_flow_hash",
            ))?;
    let expected_tag = spec
        .expected_receipt_tag
        .unwrap_or_else(|| B256::from(default_node_quote_receipt_tag()));

    if return_data.len() < 4 + 192 || return_data[0..4] != runtime_hop_failed_selector() {
        return Err(BatchProbeDecodeError::MissingAuthenticatedReceipt);
    }
    let env = decode_runtime_hop_failed_bytes(return_data, &key.0, true)
        .ok_or(BatchProbeDecodeError::ReceiptAuthenticationFailed)?;
    if Address::from(env.call_target) != recorder || B256::from(env.flow_hash) != expected_flow {
        return Err(BatchProbeDecodeError::ReceiptAuthenticationFailed);
    }

    let decoded = decode_node_program_quote_reason_bytes(
        &env.reason,
        &expected_tag.0,
        spec.observation_count,
        spec.output_words,
    )
    .map_err(|_| BatchProbeDecodeError::InvalidNodeReceiptShape)?;

    // Observation 0 is expected to be output-token balance delta (`after[0] - before[0]`).
    let before_0 = decoded
        .before
        .first()
        .copied()
        .ok_or(BatchProbeDecodeError::InvalidNodeReceiptShape)?;
    let after_0 = decoded
        .after
        .first()
        .copied()
        .ok_or(BatchProbeDecodeError::InvalidNodeReceiptShape)?;
    let amount_out = after_0.saturating_sub(before_0);
    let amount_in = spec.expected_funding_amount;
    if amount_in.is_zero() || amount_out.is_zero() {
        return Ok(BatchProbeOutcome::ZeroOut {
            amount_in,
            amount_out,
            gas_used,
        });
    }
    Ok(BatchProbeOutcome::Quoted {
        amount_in,
        amount_out,
        gas_used,
        receipts: Vec::new(),
    })
}

/// Decodes a `StandaloneStartupPrefix` probe from its emitted `StartupPrefixReceipt` logs or revert bytes.
fn decode_standalone_startup_prefix_return(
    spec: &ValidatedProbeSpec,
    outer_status_ok: bool,
    return_data: &[u8],
    logs: &[ProbeReceiptLog],
    gas_used: u64,
) -> Result<BatchProbeOutcome, BatchProbeDecodeError> {
    if !outer_status_ok {
        let decoded_failure = spec.diagnostic_key.and_then(|key| {
            decode_authenticated_startup_failure(
                return_data,
                key,
                &spec.diagnostic_flow_hashes,
                spec.legs_len,
            )
        });
        let near_gas_cap = decoded_failure.is_none()
            && gas_used >= spec.gas_limit.saturating_sub(NEAR_GAS_CAP_MARGIN);
        let target_hop = spec.legs_len.saturating_sub(1) as i32;
        let is_target_leg_revert = !near_gas_cap
            && decoded_failure
                .as_ref()
                .is_some_and(|f| f.hop == target_hop);
        return Ok(BatchProbeOutcome::InnerRevert {
            gas_used,
            revert_data: return_data.to_vec(),
            decoded_failure,
            near_gas_cap,
            is_target_leg_revert,
        });
    }

    let recorder = spec
        .recorder
        .ok_or(BatchProbeDecodeError::MissingProtocolMetadata("recorder"))?;
    let expected_topic = B256::from(startup_prefix_receipt_topic());
    let expected_receipts =
        spec.legs_len
            .checked_add(1)
            .ok_or(BatchProbeDecodeError::ReceiptCoverageMismatch {
                expected: usize::MAX,
                actual: 0,
            })?;
    let mut receipts = Vec::with_capacity(expected_receipts);
    let mut prev_out = spec.expected_funding_amount;

    for (log_idx, log) in logs.iter().enumerate() {
        if log.address != recorder {
            continue;
        }
        if log.topics.len() != 1 || log.topics[0] != expected_topic || log.data.len() != 128 {
            return Err(BatchProbeDecodeError::InvalidStandaloneLog { log_index: log_idx });
        }
        let hop = U256::from_be_slice(&log.data[0..32]);
        let amount_in = U256::from_be_slice(&log.data[32..64]);
        let amount_out = U256::from_be_slice(&log.data[64..96]);
        let amount_spent = U256::from_be_slice(&log.data[96..128]);
        let r = receipts.len();
        let expected_hop = if r == 0 {
            spec.funding_context
        } else {
            (r - 1) as u64
        };
        let expected_in = if r == 0 {
            spec.expected_funding_amount
        } else {
            prev_out
        };
        let continuity_ok = hop == U256::from(expected_hop)
            && amount_in == expected_in
            && amount_spent <= amount_in
            && (r != 0
                || (amount_out == spec.expected_funding_amount
                    && amount_spent == spec.expected_funding_amount));
        if !continuity_ok {
            return Err(BatchProbeDecodeError::ReceiptContinuityMismatch { receipt_index: r });
        }
        prev_out = amount_out;
        receipts.push(DecodedStartupReceipt {
            hop: if r == 0 { -1 } else { (r - 1) as i32 },
            amount_in,
            amount_spent,
            amount_out,
        });
    }

    if receipts.len() != expected_receipts {
        return Err(BatchProbeDecodeError::ReceiptCoverageMismatch {
            expected: expected_receipts,
            actual: receipts.len(),
        });
    }

    let (last_in, last_out) = receipts
        .last()
        .map(|r| (r.amount_in, r.amount_out))
        .unwrap_or((U256::ZERO, U256::ZERO));
    if last_in.is_zero() || last_out.is_zero() {
        return Ok(BatchProbeOutcome::ZeroOut {
            amount_in: last_in,
            amount_out: last_out,
            gas_used,
        });
    }
    Ok(BatchProbeOutcome::Quoted {
        amount_in: last_in,
        amount_out: last_out,
        gas_used,
        receipts,
    })
}

/// Strictly dispatches R2 probe return data by `spec.protocol` (`P0-C6`).
///
/// - `StartupPrefixBatchProbe`: requires `outer_status_ok == true` + magic `0xba7c0001` + `processed == 1`;
///   outer revert returns `Ok(BatchProbeOutcome::InnerRevert { .. })` (never raw 32B uint256!).
/// - `NodeProgramQuote`: authenticates terminal-revert receipt (`RuntimeHopFailed`).
/// - `StandaloneStartupPrefix`: authenticates `StartupPrefixReceipt` logs or `RuntimeHopFailed` revert.
pub fn dispatch_probe_return(
    spec: &ValidatedProbeSpec,
    outer_status_ok: bool,
    return_data: &[u8],
    logs: &[ProbeReceiptLog],
    outer_gas_used: u64,
) -> Result<BatchProbeOutcome, BatchProbeDecodeError> {
    match spec.protocol {
        ProbeProtocol::StartupPrefixBatchProbe => {
            if !outer_status_ok {
                let decoded_failure = spec.diagnostic_key.and_then(|key| {
                    decode_authenticated_startup_failure(
                        return_data,
                        key,
                        &spec.diagnostic_flow_hashes,
                        spec.legs_len,
                    )
                });
                let near_gas_cap = decoded_failure.is_none()
                    && outer_gas_used >= spec.gas_limit.saturating_sub(NEAR_GAS_CAP_MARGIN);
                let target_hop = spec.legs_len.saturating_sub(1) as i32;
                let is_target_leg_revert = !near_gas_cap
                    && decoded_failure
                        .as_ref()
                        .is_some_and(|f| f.hop == target_hop);
                return Ok(BatchProbeOutcome::InnerRevert {
                    gas_used: outer_gas_used,
                    revert_data: return_data.to_vec(),
                    decoded_failure,
                    near_gas_cap,
                    is_target_leg_revert,
                });
            }
            decode_startup_batch_probe_single(spec, return_data)
        }
        ProbeProtocol::NodeProgramQuote => {
            decode_node_program_quote_return(spec, return_data, outer_gas_used)
        }
        ProbeProtocol::StandaloneStartupPrefix => decode_standalone_startup_prefix_return(
            spec,
            outer_status_ok,
            return_data,
            logs,
            outer_gas_used,
        ),
    }
}

// ============================================================================
// 3. 3-State FeeRecipient, R2 `dep_digest` & Witness Invalidation (`P0-C2`, `P0-C3`)
// ============================================================================

/// 3-state `feeRecipient` semantics (`P0-A7`, `P0-C2`).
///
/// Strictly separates:
/// - `DefaultCoinbase` (omitted / `undefined` in TS)
/// - `Disabled` (explicit `null` / `"none"`, e.g. `SEARCHER_STATE_STREAM_FEE_RECIPIENT=none`)
/// - `Address(addr)` (explicit 20-byte coinbase address)
pub use mev_contracts::exec_types::FeeRecipientSpec;

/// Error returned when parsing an invalid 3-state `feeRecipient` value.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InvalidFeeRecipient {
    pub raw: String,
}

impl fmt::Display for InvalidFeeRecipient {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "invalid feeRecipient address: {}", self.raw)
    }
}

impl std::error::Error for InvalidFeeRecipient {}

/// Parses 3-state `feeRecipient`:
/// - `None` (absent / `undefined`) -> `Ok(FeeRecipientSpec::DefaultCoinbase)`
/// - `Some(None)` (explicit `null`) -> `Ok(FeeRecipientSpec::Disabled)`
/// - `Some(Some(s))` -> `"none"` (case-insensitive) => `Disabled`, valid 20B hex => `Address`, else `Err`!
pub fn parse_fee_recipient_three_state(
    raw: Option<Option<&str>>,
) -> Result<FeeRecipientSpec, InvalidFeeRecipient> {
    match raw {
        None => Ok(FeeRecipientSpec::DefaultCoinbase),
        Some(None) => Ok(FeeRecipientSpec::Disabled),
        Some(Some(s)) => {
            let trimmed = s.trim();
            if trimmed.eq_ignore_ascii_case("none") {
                return Ok(FeeRecipientSpec::Disabled);
            }
            parse_address_strict(trimmed)
                .map(FeeRecipientSpec::Address)
                .ok_or_else(|| InvalidFeeRecipient {
                    raw: trimmed.to_string(),
                })
        }
    }
}

/// Account-level override representation capturing BOTH storage slots AND non-storage mutations (`P0-C3`).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct StateDiffAccountOverride {
    /// Canonical storage slot overrides (`slot -> value`).
    pub slots: BTreeMap<B256, B256>,
    /// Explicit account ETH balance override.
    pub balance: Option<U256>,
    /// Explicit account nonce override.
    pub nonce: Option<u64>,
    /// Explicit account runtime bytecode override.
    pub code: Option<Vec<u8>>,
    /// Full account storage wipe (`"state"` / `"stateClear"` / `"state_clear"`).
    pub state_clear: bool,
    /// Fail-closed flag set whenever any unrecognized non-hex account-level key is present.
    pub has_unknown_override: bool,
}

impl StateDiffAccountOverride {
    /// Returns `true` if ANY non-storage account-level override (`balance`, `nonce`, `code`,
    /// `state_clear`, or unrecognized override key) is present (`P0-C3`).
    pub fn has_non_storage_override(&self) -> bool {
        self.balance.is_some()
            || self.nonce.is_some()
            || self.code.is_some()
            || self.state_clear
            || self.has_unknown_override
    }

    /// Computes a canonical deterministic `keccak256` digest of this account's overrides.
    pub fn compute_direct_digest(&self, addr: Address) -> B256 {
        let mut buf = Vec::with_capacity(64 + self.slots.len() * 64);
        buf.extend_from_slice(b"acct-diff-v1:");
        buf.extend_from_slice(addr.as_slice());
        buf.extend_from_slice(&(self.slots.len() as u64).to_be_bytes());
        for (slot, val) in &self.slots {
            buf.extend_from_slice(slot.as_slice());
            buf.extend_from_slice(val.as_slice());
        }
        match self.balance {
            Some(bal) => {
                buf.push(1);
                buf.extend_from_slice(&bal.to_be_bytes::<32>());
            }
            None => buf.push(0),
        }
        match self.nonce {
            Some(n) => {
                buf.push(1);
                buf.extend_from_slice(&n.to_be_bytes());
            }
            None => buf.push(0),
        }
        match &self.code {
            Some(c) => {
                buf.push(1);
                buf.extend_from_slice(&(c.len() as u64).to_be_bytes());
                buf.extend_from_slice(keccak256(c).as_slice());
            }
            None => buf.push(0),
        }
        buf.push(u8::from(self.state_clear));
        buf.push(u8::from(self.has_unknown_override));
        keccak256(buf)
    }
}

/// Strongly-typed canonical `stateDiff` map (`address -> account override`), zero JSON.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct CanonicalStateDiff {
    pub accounts: BTreeMap<Address, StateDiffAccountOverride>,
}

/// Observed storage slot value at witness capture time (`<chain>` sentinel vs explicit override).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum WitnessSlotValue {
    /// Slot absent from `stateDiff` (reads underlying chain / MDBX state).
    Chain,
    /// Slot overridden in `stateDiff` to this exact 32-byte value.
    Override(B256),
}

impl CanonicalStateDiff {
    /// Reads a storage slot value from this diff (`WitnessSlotValue::Chain` if absent).
    pub fn read_slot(&self, addr: Address, slot: B256) -> WitnessSlotValue {
        match self.accounts.get(&addr).and_then(|a| a.slots.get(&slot)) {
            Some(&v) => WitnessSlotValue::Override(v),
            None => WitnessSlotValue::Chain,
        }
    }

    /// Returns `true` iff `addr` has any non-storage override (`balance`/`nonce`/`code`/`state_clear`/unknown).
    pub fn has_non_storage_override(&self, addr: Address) -> bool {
        self.accounts
            .get(&addr)
            .is_some_and(StateDiffAccountOverride::has_non_storage_override)
    }

    /// Returns `true` iff ANY account in this diff carries a non-storage override
    /// (`balance`/`nonce`/`code`/`state_clear`/unknown).
    ///
    /// Live WS state diffs typically contain 4–10 accounts (all pure storage diffs), so checking
    /// this once in O(|diff.accounts|) lets witness matching skip all per-account non-storage
    /// checks when `false` (`C11`).
    #[inline]
    pub fn has_any_non_storage_override(&self) -> bool {
        self.accounts
            .values()
            .any(StateDiffAccountOverride::has_non_storage_override)
    }

    /// Computes the direct digest for a single account if present in this diff.
    pub fn compute_account_direct_digest(&self, addr: Address) -> Option<B256> {
        self.accounts
            .get(&addr)
            .map(|acct| acct.compute_direct_digest(addr))
    }

    /// Computes a deterministic canonical `keccak256` digest across all accounts in this diff.
    pub fn compute_full_digest(&self) -> B256 {
        let mut buf = Vec::with_capacity(32 + self.accounts.len() * 52);
        buf.extend_from_slice(b"state-diff-v1:");
        buf.extend_from_slice(&(self.accounts.len() as u64).to_be_bytes());
        for (&addr, acct) in &self.accounts {
            buf.extend_from_slice(addr.as_slice());
            buf.extend_from_slice(acct.compute_direct_digest(addr).as_slice());
        }
        keccak256(buf)
    }

    /// Returns total number of storage slot overrides across all accounts.
    pub fn total_slot_count(&self) -> usize {
        self.accounts.values().map(|a| a.slots.len()).sum()
    }
}

/// Inputs to [`compute_r2_dep_digest`] (`P0-C2`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct R2DepDigestInput<'a> {
    pub edge_id: &'a str,
    /// Full 3-state `feeRecipient` (`DefaultCoinbase` / `Disabled` / `Address`).
    pub fee_recipient: FeeRecipientSpec,
    /// Direct storage-slot digests of priced pool contracts (`(pool_addr, direct_digest)`).
    pub pool_direct_digests: &'a [(Address, B256)],
    /// All maker venue digests (`(venue_key, direct_or_input_digest)`).
    pub maker_direct_digests: &'a [(&'a str, B256)],
    /// Direct storage-slot digests of shared/stateDiff contracts (`(diff_addr, direct_digest)`).
    pub diff_direct_digests: &'a [(Address, B256)],
    /// Fallback full-frame stateDiff digest used ONLY when all three dependency slices are empty.
    pub fallback_state_diff_digest: B256,
}

/// Computes the canonical, order-independent R2 dependency digest (`P0-C2`).
///
/// Strictly incorporates:
/// - `edge_id`
/// - 3-state `fee_recipient` (`DefaultCoinbase` vs `Disabled` vs `Address`)
/// - ALL priced-pool `directDigest`s (sorted + deduped)
/// - ALL maker `directDigest`s (sorted + deduped)
/// - ALL shared-contract `diff` `directDigest`s (sorted + deduped)
/// - `fallback_state_diff_digest` when no specific dependencies were resolved
pub fn compute_r2_dep_digest(input: &R2DepDigestInput<'_>) -> B256 {
    let mut pools: Vec<(Address, B256)> = input.pool_direct_digests.to_vec();
    pools.sort_unstable();
    pools.dedup();

    let mut makers: Vec<(&str, B256)> = input.maker_direct_digests.to_vec();
    makers.sort_unstable();
    makers.dedup();

    let mut diffs: Vec<(Address, B256)> = input.diff_direct_digests.to_vec();
    diffs.sort_unstable();
    diffs.dedup();

    let mut buf = Vec::with_capacity(
        128 + input.edge_id.len() + pools.len() * 52 + makers.len() * 48 + diffs.len() * 52,
    );
    buf.extend_from_slice(b"r2-dep-digest-v1:");
    buf.extend_from_slice(&(input.edge_id.len() as u64).to_be_bytes());
    buf.extend_from_slice(input.edge_id.as_bytes());

    match input.fee_recipient {
        FeeRecipientSpec::DefaultCoinbase => buf.push(0x00),
        FeeRecipientSpec::Disabled => buf.push(0x01),
        FeeRecipientSpec::Address(addr) => {
            buf.push(0x02);
            buf.extend_from_slice(addr.as_slice());
        }
    }

    if pools.is_empty() && makers.is_empty() && diffs.is_empty() {
        buf.push(0xff);
        buf.extend_from_slice(input.fallback_state_diff_digest.as_slice());
    } else {
        buf.push(0x01);
        buf.extend_from_slice(&(pools.len() as u64).to_be_bytes());
        for (addr, digest) in pools {
            buf.extend_from_slice(addr.as_slice());
            buf.extend_from_slice(digest.as_slice());
        }
        buf.extend_from_slice(&(makers.len() as u64).to_be_bytes());
        for (vk, digest) in makers {
            buf.extend_from_slice(&(vk.len() as u64).to_be_bytes());
            buf.extend_from_slice(vk.as_bytes());
            buf.extend_from_slice(digest.as_slice());
        }
        buf.extend_from_slice(&(diffs.len() as u64).to_be_bytes());
        for (addr, digest) in diffs {
            buf.extend_from_slice(addr.as_slice());
            buf.extend_from_slice(digest.as_slice());
        }
    }
    keccak256(buf)
}

/// Pre-grouped per-address witness slice for O(1) absent-address fast skip (`C11`).
///
/// When `all_chain == true` and `address` is absent from `diff.accounts`, every slot in
/// `start..end` is mathematically guaranteed to equal `WitnessSlotValue::Chain` and
/// `diff.has_non_storage_override(address)` is guaranteed `false`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SlotWitnessAddrGroup {
    pub address: Address,
    pub all_chain: bool,
    pub start: u32,
    pub end: u32,
}

/// Slot-read & touched-account witness captured during an R2 REVM probe (`P0-C3`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SlotReadWitness {
    pub fee_recipient: FeeRecipientSpec,
    pub slots: Vec<(Address, B256)>,
    pub values: Vec<WitnessSlotValue>,
    pub touched_accounts: Vec<Address>,
    /// Contiguous address-grouped index built once in [`build_slot_read_witness`] so
    /// [`witness_matches_state_diff`] checks each witnessed contract address ONCE instead of
    /// once per slot (`C11`, 100% mathematically equivalent, P0-01 strictly preserved).
    addr_groups: Vec<SlotWitnessAddrGroup>,
    grouped_slots: Vec<(B256, WitnessSlotValue)>,
}

impl SlotReadWitness {
    /// Returns `true` iff this witness satisfies G4 negative-cache completeness:
    /// non-empty slots (matching values length) AND non-empty `touched_accounts`.
    pub fn is_complete_for_negative_cache(&self) -> bool {
        !self.slots.is_empty()
            && self.slots.len() == self.values.len()
            && !self.touched_accounts.is_empty()
    }

    /// Returns the pre-grouped per-address witness slices.
    #[inline]
    pub fn addr_groups(&self) -> &[SlotWitnessAddrGroup] {
        &self.addr_groups
    }
}

/// Builds a deduplicated, address-grouped [`SlotReadWitness`] from raw REVM slot reads and
/// touched accounts. Returns `None` if `raw_slots` is empty.
pub fn build_slot_read_witness(
    raw_slots: &[(Address, B256)],
    diff: &CanonicalStateDiff,
    fee_recipient: FeeRecipientSpec,
    raw_touched_accounts: &[Address],
) -> Option<SlotReadWitness> {
    if raw_slots.is_empty() {
        return None;
    }
    let mut seen_slots: FastHashSet<(Address, B256)> =
        FastHashSet::with_capacity_and_hasher(raw_slots.len(), Default::default());
    let mut slots = Vec::with_capacity(raw_slots.len());
    let mut values = Vec::with_capacity(raw_slots.len());
    let mut group_idx_by_addr: AddressHashMap<usize> = AddressHashMap::default();
    let mut group_buckets: Vec<(Address, Vec<(B256, WitnessSlotValue)>)> = Vec::with_capacity(8);

    for &(addr, slot) in raw_slots {
        if seen_slots.insert((addr, slot)) {
            let val = diff.read_slot(addr, slot);
            slots.push((addr, slot));
            values.push(val);
            if let Some(&g_idx) = group_idx_by_addr.get(&addr) {
                group_buckets[g_idx].1.push((slot, val));
            } else {
                let g_idx = group_buckets.len();
                group_idx_by_addr.insert(addr, g_idx);
                let mut v = Vec::with_capacity(4);
                v.push((slot, val));
                group_buckets.push((addr, v));
            }
        }
    }
    if slots.is_empty() {
        return None;
    }

    let mut addr_groups = Vec::with_capacity(group_buckets.len());
    let mut grouped_slots = Vec::with_capacity(slots.len());
    for (address, entries) in group_buckets {
        let start = grouped_slots.len() as u32;
        let mut all_chain = true;
        for (slot, val) in entries {
            if val != WitnessSlotValue::Chain {
                all_chain = false;
            }
            grouped_slots.push((slot, val));
        }
        let end = grouped_slots.len() as u32;
        addr_groups.push(SlotWitnessAddrGroup {
            address,
            all_chain,
            start,
            end,
        });
    }

    let mut seen_accts: AddressHashSet =
        AddressHashSet::with_capacity_and_hasher(raw_touched_accounts.len(), Default::default());
    let mut touched_accounts = Vec::with_capacity(raw_touched_accounts.len());
    for &acct in raw_touched_accounts {
        if seen_accts.insert(acct) {
            touched_accounts.push(acct);
        }
    }
    Some(SlotReadWitness {
        fee_recipient,
        slots,
        values,
        touched_accounts,
        addr_groups,
        grouped_slots,
    })
}

/// Verifies whether `witness` still matches `diff` under `fee_recipient` (`P0-C3`, `P0-01`),
/// given a caller-precomputed `diff_has_any_non_storage_override = diff.has_any_non_storage_override()`.
///
/// 100% mathematically equivalent to checking every slot and touched account individually:
/// - Enforces strict 3-state `fee_recipient` equality (`P0-01` — NEVER relaxed!).
/// - When `!diff_has_any_non_storage_override`, skips per-account non-storage checks safely.
/// - For each pre-grouped address absent from `diff.accounts`, every slot is mathematically
///   `WitnessSlotValue::Chain` with zero non-storage overrides, so an `all_chain` group skips
///   all of its slots in O(1) (1 map lookup per address instead of 1 per slot).
#[inline]
pub fn witness_matches_state_diff_prechecked(
    witness: &SlotReadWitness,
    diff: &CanonicalStateDiff,
    diff_has_any_non_storage_override: bool,
    fee_recipient: FeeRecipientSpec,
) -> bool {
    if witness.slots.is_empty() || witness.slots.len() != witness.values.len() {
        return false;
    }
    if witness.fee_recipient != fee_recipient {
        return false;
    }
    if diff.accounts.is_empty() {
        return witness.addr_groups.iter().all(|g| g.all_chain);
    }
    if diff_has_any_non_storage_override {
        for &acct in &witness.touched_accounts {
            if diff.has_non_storage_override(acct) {
                return false;
            }
        }
    }
    for g in &witness.addr_groups {
        match diff.accounts.get(&g.address) {
            None => {
                if !g.all_chain {
                    return false;
                }
            }
            Some(acct) => {
                if diff_has_any_non_storage_override && acct.has_non_storage_override() {
                    return false;
                }
                if acct.slots.is_empty() {
                    if !g.all_chain {
                        return false;
                    }
                } else {
                    for &(slot, expected_val) in
                        &witness.grouped_slots[g.start as usize..g.end as usize]
                    {
                        let actual = match acct.slots.get(&slot) {
                            Some(&v) => WitnessSlotValue::Override(v),
                            None => WitnessSlotValue::Chain,
                        };
                        if actual != expected_val {
                            return false;
                        }
                    }
                }
            }
        }
    }
    true
}

/// Verifies whether `witness` still matches `diff` under `fee_recipient` (`P0-C3`).
///
/// Checks ALL of:
/// 1. Non-empty `witness.slots` with `slots.len() == values.len()`
/// 2. Exact 3-state `fee_recipient` equality (`P0-01`)
/// 3. EVERY address in `witness.touched_accounts` has ZERO non-storage overrides
///    (`balance`, `nonce`, `code`, `state_clear`, unknown)
/// 4. EVERY address present in `witness.slots` ALSO has ZERO non-storage overrides
///    (even if omitted from `touched_accounts`!)
/// 5. EVERY `(addr, slot)` value matches `diff.read_slot(addr, slot)` byte-for-byte
pub fn witness_matches_state_diff(
    witness: &SlotReadWitness,
    diff: &CanonicalStateDiff,
    fee_recipient: FeeRecipientSpec,
) -> bool {
    let diff_has_any_non_storage_override =
        !diff.accounts.is_empty() && diff.has_any_non_storage_override();
    witness_matches_state_diff_prechecked(
        witness,
        diff,
        diff_has_any_non_storage_override,
        fee_recipient,
    )
}

// ============================================================================
// 4. `NativePropAmmOverlayStore` 5 Bucket B Protections (`P0-C4`)
// ============================================================================

/// Positive PropAMM edge quote published into Bucket B overlay.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PropAmmOverlayQuote {
    pub edge_id: String,
    pub amount_in: U256,
    pub amount_out: U256,
}

/// Immutable per-stream published PropAMM overlay snapshot.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PropAmmPublishedOverlay {
    pub stream_name: String,
    pub connection_epoch: u64,
    pub snapshot_seq: u64,
    pub head_number: u64,
    pub head_hash: B256,
    pub target_block: u64,
    pub target_slot: Option<u64>,
    pub graph_generation: u64,
    pub fee_recipient: FeeRecipientSpec,
    pub has_trusted_metadata: bool,
    pub state_diff_digest: B256,
    pub merged_state_diff: CanonicalStateDiff,
    pub quotes: Vec<PropAmmOverlayQuote>,
    pub disabled_edge_ids: BTreeSet<String>,
    pub published_at_ms: u64,
    pub earliest_expires_at_ms: u64,
    pub venue_expires_at_ms: BTreeMap<String, u64>,
    pub venue_input_digests: BTreeMap<String, B256>,
    pub venue_keys_by_edge_id: BTreeMap<String, BTreeSet<String>>,
    pub active_venue_count: usize,
    /// Execution epoch bound to this published overlay (`P0-09`).
    pub execution_epoch: u64,
    /// Pinned maker versions active when this overlay was computed (`P0-09`).
    pub pinned_venue_versions: BTreeMap<String, u64>,
    /// Shared-state contract versions active when this overlay was computed (`P0-09`).
    pub shared_state_versions: BTreeMap<Address, u64>,
}

/// Freshness query parameters for Bucket B overlay reads.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct OverlayFreshnessQuery {
    pub head_number: u64,
    pub head_hash: B256,
    pub graph_generation: u64,
    pub now_ms: u64,
    pub max_age_ms: Option<u64>,
    pub require_trusted_metadata: bool,
}

impl PropAmmPublishedOverlay {
    /// Protection #2 (`P0-C4`): enforces exact head match, `target_block == head_number + 1`,
    /// `graph_generation`, trusted metadata requirement, `!quotes.is_empty()`, AND TTL
    /// (`now_ms < min(earliest_expires_at_ms, published_at_ms + max_age_ms)`).
    pub fn is_fresh(&self, query: &OverlayFreshnessQuery) -> bool {
        if self.quotes.is_empty() || self.active_venue_count == 0 {
            return false;
        }
        let Some(expected_target_block) = query.head_number.checked_add(1) else {
            return false;
        };
        if self.head_number != query.head_number
            || self.head_hash != query.head_hash
            || self.target_block != expected_target_block
            || self.graph_generation != query.graph_generation
        {
            return false;
        }
        if query.require_trusted_metadata && !self.has_trusted_metadata {
            return false;
        }
        let effective_expiry = match query.max_age_ms {
            Some(max_age) => self
                .earliest_expires_at_ms
                .min(self.published_at_ms.saturating_add(max_age)),
            None => self.earliest_expires_at_ms,
        };
        query.now_ms < effective_expiry
    }
}

/// Publish request to [`NativePropAmmOverlayStore::publish_overlay`] (Protection #4).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PropAmmPublishInput {
    /// Must be `true` (`resp.ok`) to publish; `false` is strictly rejected without mutating the store.
    pub resp_ok: bool,
    pub overlay: PropAmmPublishedOverlay,
}

/// Outcome of [`NativePropAmmOverlayStore::publish_overlay`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PublishOverlayOutcome {
    /// Refused because `resp_ok == false` (store unchanged).
    RejectedNotOk,
    /// Published with all `disabled_edge_ids` and zero quotes strictly excluded from `quotes`.
    Published {
        retained_quotes: usize,
        stripped_disabled_or_zero_quotes: usize,
    },
}

/// Keepalive renewal event checked against all 5 invariants in [`NativePropAmmOverlayStore::apply_keepalive`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PropAmmKeepaliveEvent {
    pub stream_name: String,
    pub connection_epoch: u64,
    pub target_block: Option<u64>,
    pub target_slot: Option<u64>,
    pub state_diff_digest: B256,
    pub venue_input_digests: Option<BTreeMap<String, B256>>,
    pub active_venue_count: usize,
    pub earliest_expires_at_ms: u64,
    pub venue_expires_at_ms: BTreeMap<String, u64>,
}

/// Rejection reason for [`NativePropAmmOverlayStore::apply_keepalive`] (Protection #1).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KeepaliveRejectReason {
    NoPublishedOverlay,
    StreamMismatch,
    ConnectionEpochMismatch,
    TargetBlockOrSlotMismatch,
    InactiveOrEmpty,
    ContentVersionDigestMismatch,
}

/// Outcome of [`NativePropAmmOverlayStore::apply_keepalive`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KeepaliveApplyResult {
    Renewed { new_earliest_expires_at_ms: u64 },
    Rejected(KeepaliveRejectReason),
}

/// Atomic epoch token binding a stream's witness cache to `NativePropAmmOverlayStore::clear_overlay`
/// (Protection #5). Ordered monotonically by `(global_epoch, stream_epoch)` (`C12.0`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct WitnessCacheEpochToken {
    pub global_epoch: u64,
    pub stream_epoch: u64,
}

#[derive(Debug, Default)]
struct OverlayStoreInner {
    overlays: BTreeMap<String, Arc<PropAmmPublishedOverlay>>,
    global_witness_epoch: u64,
    stream_witness_epochs: BTreeMap<String, u64>,
    keepalive_renewals: u64,
}

/// Thread-safe Bucket B PropAMM overlay store enforcing ALL 5 `P0-C4` protections:
/// 1. `apply_keepalive`: 5-way stream / connection_epoch / target_block+slot / active / version-digest check
/// 2. `is_fresh`: enforces `target_block == head_number + 1`, head hash, graph_generation, trust, & TTL
/// 3. `get_fresh_overlay`: primary stream (`"bombora"`) selected ONLY if fresh AND `!quotes.is_empty()`
/// 4. `publish_overlay`: publishes ONLY when `resp_ok == true` and strictly excludes `disabled_edge_ids`
/// 5. `clear_overlay`: atomically clears overlay AND bumps associated witness cache epoch token
#[derive(Debug, Default)]
pub struct NativePropAmmOverlayStore {
    inner: RwLock<OverlayStoreInner>,
}

impl NativePropAmmOverlayStore {
    pub fn new() -> Self {
        Self::default()
    }

    fn read_inner(&self) -> std::sync::RwLockReadGuard<'_, OverlayStoreInner> {
        match self.inner.read() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        }
    }

    fn write_inner(&self) -> std::sync::RwLockWriteGuard<'_, OverlayStoreInner> {
        match self.inner.write() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        }
    }

    /// Protection #4 (`P0-C4`): publish ONLY when `input.resp_ok == true`, and strictly exclude
    /// every edge in `disabled_edge_ids` (as well as any zero-amount quote) from `published.quotes`.
    pub fn publish_overlay(&self, input: PropAmmPublishInput) -> PublishOverlayOutcome {
        self.publish_overlay_guarded(input, None, || true)
    }

    /// Guarded publish (`P0-09`): verifies `expected_witness_epoch` and `is_still_valid()` INSIDE
    /// the write lock so a disconnected, withdrawn, or preempted R2 frame can NEVER republish a
    /// stale overlay after `clear_overlay` or venue mutation.
    pub fn publish_overlay_guarded<F>(
        &self,
        input: PropAmmPublishInput,
        expected_witness_epoch: Option<WitnessCacheEpochToken>,
        is_still_valid: F,
    ) -> PublishOverlayOutcome
    where
        F: FnOnce() -> bool,
    {
        if !input.resp_ok {
            return PublishOverlayOutcome::RejectedNotOk;
        }
        let mut ov = input.overlay;
        ov.stream_name = normalize_stream_key(&ov.stream_name);

        let before_len = ov.quotes.len();
        let disabled = &ov.disabled_edge_ids;
        ov.quotes.retain(|q| {
            !q.amount_in.is_zero() && !q.amount_out.is_zero() && !disabled.contains(&q.edge_id)
        });
        let retained_quotes = ov.quotes.len();
        let stripped_disabled_or_zero_quotes = before_len.saturating_sub(retained_quotes);

        // Also prune disabled edges from `venue_keys_by_edge_id` so ownership matches published quotes.
        for dis_id in &ov.disabled_edge_ids {
            ov.venue_keys_by_edge_id.remove(dis_id);
        }

        let key = ov.stream_name.clone();
        let arc_ov = Arc::new(ov);
        let mut guard = self.write_inner();
        if let Some(expected) = expected_witness_epoch {
            let cur_tok = WitnessCacheEpochToken {
                global_epoch: guard.global_witness_epoch,
                stream_epoch: guard.stream_witness_epochs.get(&key).copied().unwrap_or(0),
            };
            if cur_tok != expected {
                return PublishOverlayOutcome::RejectedNotOk;
            }
        }
        if !is_still_valid() {
            return PublishOverlayOutcome::RejectedNotOk;
        }
        guard.overlays.insert(key, arc_ov);
        PublishOverlayOutcome::Published {
            retained_quotes,
            stripped_disabled_or_zero_quotes,
        }
    }

    /// Protection #1 (`P0-C4`): 5-way keepalive check:
    /// 1. Stream exists & matches normalized `stream_name`
    /// 2. `connection_epoch` matches
    /// 3. `target_block` (when `Some`) and `target_slot` match
    /// 4. Active check (`ev.active_venue_count > 0`, `cur.active_venue_count > 0`, `!cur.quotes.is_empty()`, `ev.earliest_expires_at_ms > 0`)
    /// 5. Content version check (`ev.state_diff_digest == cur.state_diff_digest` AND every published venue digest matches when supplied)
    pub fn apply_keepalive(&self, ev: &PropAmmKeepaliveEvent) -> KeepaliveApplyResult {
        let key = normalize_stream_key(&ev.stream_name);
        let mut guard = self.write_inner();
        let Some(existing) = guard.overlays.get(&key) else {
            return KeepaliveApplyResult::Rejected(KeepaliveRejectReason::NoPublishedOverlay);
        };
        let cur = existing.as_ref();

        // (1) Stream check
        if cur.stream_name != key {
            return KeepaliveApplyResult::Rejected(KeepaliveRejectReason::StreamMismatch);
        }
        // (2) Epoch check
        if cur.connection_epoch != ev.connection_epoch {
            return KeepaliveApplyResult::Rejected(KeepaliveRejectReason::ConnectionEpochMismatch);
        }
        // (3) Block & slot check
        if ev.target_block.is_some_and(|tb| tb != cur.target_block)
            || cur.target_slot != ev.target_slot
        {
            return KeepaliveApplyResult::Rejected(
                KeepaliveRejectReason::TargetBlockOrSlotMismatch,
            );
        }
        // (4) Active check
        if ev.active_venue_count == 0
            || cur.active_venue_count == 0
            || cur.quotes.is_empty()
            || ev.earliest_expires_at_ms == 0
        {
            return KeepaliveApplyResult::Rejected(KeepaliveRejectReason::InactiveOrEmpty);
        }
        // (5) Content version digest check (binds keepalive strictly to published quote content)
        if ev.state_diff_digest != cur.state_diff_digest {
            return KeepaliveApplyResult::Rejected(
                KeepaliveRejectReason::ContentVersionDigestMismatch,
            );
        }
        if !cur.venue_input_digests.is_empty() {
            if let Some(ev_digests) = &ev.venue_input_digests {
                for (vk, expected_digest) in &cur.venue_input_digests {
                    if ev_digests.get(vk) != Some(expected_digest) {
                        return KeepaliveApplyResult::Rejected(
                            KeepaliveRejectReason::ContentVersionDigestMismatch,
                        );
                    }
                }
            }
        }

        let mut updated = cur.clone();
        updated.earliest_expires_at_ms = ev.earliest_expires_at_ms;
        updated.venue_expires_at_ms = ev.venue_expires_at_ms.clone();
        let new_expiry = updated.earliest_expires_at_ms;
        guard.overlays.insert(key, Arc::new(updated));
        guard.keepalive_renewals = guard.keepalive_renewals.saturating_add(1);
        KeepaliveApplyResult::Renewed {
            new_earliest_expires_at_ms: new_expiry,
        }
    }

    /// Protection #5 (`P0-C4`): atomically clears overlay(s) AND advances the associated witness
    /// cache epoch token under the same lock so stale witness entries are immediately invalidated.
    pub fn clear_overlay(&self, stream_opt: Option<&str>) -> WitnessCacheEpochToken {
        let mut guard = self.write_inner();
        match stream_opt.map(str::trim).filter(|s| !s.is_empty()) {
            Some(stream) => {
                let key = normalize_stream_key(stream);
                guard.overlays.remove(&key);
                let next_stream_epoch = guard
                    .stream_witness_epochs
                    .get(&key)
                    .copied()
                    .unwrap_or(0)
                    .saturating_add(1);
                guard.stream_witness_epochs.insert(key, next_stream_epoch);
                WitnessCacheEpochToken {
                    global_epoch: guard.global_witness_epoch,
                    stream_epoch: next_stream_epoch,
                }
            }
            None => {
                guard.overlays.clear();
                guard.global_witness_epoch = guard.global_witness_epoch.saturating_add(1);
                for epoch in guard.stream_witness_epochs.values_mut() {
                    *epoch = epoch.saturating_add(1);
                }
                WitnessCacheEpochToken {
                    global_epoch: guard.global_witness_epoch,
                    stream_epoch: 0,
                }
            }
        }
    }

    /// Returns the current witness cache epoch token for `stream_name`.
    pub fn current_witness_epoch(&self, stream_name: &str) -> WitnessCacheEpochToken {
        let key = normalize_stream_key(stream_name);
        let guard = self.read_inner();
        WitnessCacheEpochToken {
            global_epoch: guard.global_witness_epoch,
            stream_epoch: guard.stream_witness_epochs.get(&key).copied().unwrap_or(0),
        }
    }

    /// Returns `true` iff `token` still matches the active witness epoch for `stream_name`.
    pub fn is_witness_epoch_valid(&self, stream_name: &str, token: WitnessCacheEpochToken) -> bool {
        self.current_witness_epoch(stream_name) == token
    }

    /// Protection #2 & #3 (`P0-C4`):
    /// - When `stream_opt` is `Some(s)`, returns that stream iff fresh and `!quotes.is_empty()`.
    /// - When `stream_opt` is `None`, prefers primary `"bombora"` ONLY if fresh AND `!quotes.is_empty()`,
    ///   otherwise selects the first fresh non-empty secondary stream in deterministic sorted order.
    pub fn get_fresh_overlay(
        &self,
        stream_opt: Option<&str>,
        query: &OverlayFreshnessQuery,
    ) -> Option<Arc<PropAmmPublishedOverlay>> {
        let guard = self.read_inner();
        if let Some(stream) = stream_opt.map(str::trim).filter(|s| !s.is_empty()) {
            let key = normalize_stream_key(stream);
            return guard
                .overlays
                .get(&key)
                .filter(|ov| !ov.quotes.is_empty() && ov.is_fresh(query))
                .cloned();
        }
        if let Some(primary) = guard.overlays.get(DEFAULT_PRIMARY_STREAM_NAME) {
            if !primary.quotes.is_empty() && primary.is_fresh(query) {
                return Some(Arc::clone(primary));
            }
        }
        for (k, ov) in &guard.overlays {
            if k == DEFAULT_PRIMARY_STREAM_NAME {
                continue;
            }
            if !ov.quotes.is_empty() && ov.is_fresh(query) {
                return Some(Arc::clone(ov));
            }
        }
        None
    }

    /// Returns all per-stream fresh non-empty overlays (never merging stateDiff across streams).
    pub fn get_fresh_overlays(
        &self,
        query: &OverlayFreshnessQuery,
    ) -> Vec<Arc<PropAmmPublishedOverlay>> {
        let guard = self.read_inner();
        guard
            .overlays
            .values()
            .filter(|ov| !ov.quotes.is_empty() && ov.is_fresh(query))
            .cloned()
            .collect()
    }

    /// Resolves the set of owning `venue_key`s for `edge_ids` on `stream_name` (`P0-A3`).
    pub fn resolve_venue_keys_for_edges(
        &self,
        stream_name: &str,
        edge_ids: &[String],
    ) -> BTreeSet<String> {
        let key = normalize_stream_key(stream_name);
        let guard = self.read_inner();
        let Some(ov) = guard.overlays.get(&key) else {
            return BTreeSet::new();
        };
        let mut out = BTreeSet::new();
        for eid in edge_ids {
            if let Some(vks) = ov.venue_keys_by_edge_id.get(eid) {
                for vk in vks {
                    out.insert(vk.clone());
                }
            }
        }
        out
    }

    /// Total successful keepalive renewals processed.
    pub fn keepalive_renewals(&self) -> u64 {
        self.read_inner().keepalive_renewals
    }
}

/// Per-stream witness-validated R2 quote/revert cache synchronized with [`WitnessCacheEpochToken`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WitnessCachedEdgeStatus {
    Quoted { amount_in: U256, amount_out: U256 },
    VerifiedRevert { reason: String },
}

#[derive(Debug, Clone)]
struct WitnessCacheEntry {
    dep_digest: B256,
    status: WitnessCachedEdgeStatus,
    witness: Option<SlotReadWitness>,
    touched_accounts: Vec<Address>,
}

/// Witness cache lookup result distinguishing direct `dep_digest` hit vs slot-witness hit,
/// and preserving full REVM `touched_accounts` dependencies (`P0-08A`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WitnessCacheHit {
    pub status: WitnessCachedEdgeStatus,
    pub is_witness_hit: bool,
    pub touched_accounts: Vec<Address>,
}

/// Pure Rust R2 witness quote/revert cache paired with `NativePropAmmOverlayStore` epoch tokens.
#[derive(Debug, Default)]
pub struct NativeWitnessQuoteCache {
    stream_name: String,
    epoch_token: Option<WitnessCacheEpochToken>,
    scope_digest: Option<B256>,
    entries: FastHashMap<String, WitnessCacheEntry>,
    invalidations: u64,
}

impl NativeWitnessQuoteCache {
    pub fn new(stream_name: &str) -> Self {
        Self {
            stream_name: normalize_stream_key(stream_name),
            epoch_token: None,
            scope_digest: None,
            entries: FastHashMap::default(),
            invalidations: 0,
        }
    }

    /// Ensures the cache matches `(store_epoch_token, scope_digest)`; clears atomically on any
    /// forward epoch advance or scope change within the current/newer epoch.
    ///
    /// Monotonic guard (`C12.0`): refuses to regress `epoch_token` if `store`'s current token is
    /// strictly older than `self.epoch_token`, leaving newer cached entries untouched.
    pub fn sync_scope(&mut self, store: &NativePropAmmOverlayStore, scope_digest: B256) {
        let current_token = store.current_witness_epoch(&self.stream_name);
        if self.epoch_token.is_some_and(|prev| current_token < prev) {
            return;
        }
        if self.epoch_token != Some(current_token) || self.scope_digest != Some(scope_digest) {
            if self.epoch_token.is_some() || !self.entries.is_empty() {
                self.invalidations = self.invalidations.saturating_add(1);
            }
            self.entries.clear();
            self.epoch_token = Some(current_token);
            self.scope_digest = Some(scope_digest);
        }
    }

    /// Monotonically synchronizes scope ONLY if `store.current_witness_epoch(&self.stream_name)`
    /// still matches `expected_epoch` AND does not regress below `self.epoch_token` (`C12.0`).
    ///
    /// Returns `true` when synchronized to `(expected_epoch, scope_digest)`, or `false` WITHOUT
    /// clearing existing entries or incrementing `invalidations` when the caller's epoch is stale.
    pub fn sync_scope_if_current(
        &mut self,
        store: &NativePropAmmOverlayStore,
        scope_digest: B256,
        expected_epoch: WitnessCacheEpochToken,
    ) -> bool {
        let current_token = store.current_witness_epoch(&self.stream_name);
        if current_token != expected_epoch {
            return false;
        }
        if self.epoch_token.is_some_and(|prev| current_token < prev) {
            return false;
        }
        if self.epoch_token != Some(current_token) || self.scope_digest != Some(scope_digest) {
            if self.epoch_token.is_some() || !self.entries.is_empty() {
                self.invalidations = self.invalidations.saturating_add(1);
            }
            self.entries.clear();
            self.epoch_token = Some(current_token);
            self.scope_digest = Some(scope_digest);
        }
        true
    }

    #[inline]
    pub fn epoch_token(&self) -> Option<WitnessCacheEpochToken> {
        self.epoch_token
    }

    #[inline]
    pub fn scope_digest(&self) -> Option<B256> {
        self.scope_digest
    }

    /// Commits a positive quote (with optional slot witness).
    pub fn commit_quoted(
        &mut self,
        edge_id: String,
        dep_digest: B256,
        amount_in: U256,
        amount_out: U256,
        witness: Option<SlotReadWitness>,
    ) {
        let touched = witness
            .as_ref()
            .map(|w| w.touched_accounts.clone())
            .unwrap_or_default();
        self.commit_quoted_with_touched(edge_id, dep_digest, amount_in, amount_out, witness, touched);
    }

    /// Commits a positive quote preserving explicit REVM `touched_accounts` dependencies (`P0-08A`).
    pub fn commit_quoted_with_touched(
        &mut self,
        edge_id: String,
        dep_digest: B256,
        amount_in: U256,
        amount_out: U256,
        witness: Option<SlotReadWitness>,
        mut touched_accounts: Vec<Address>,
    ) {
        if amount_in.is_zero() || amount_out.is_zero() {
            self.entries.remove(&edge_id);
            return;
        }
        if touched_accounts.is_empty() {
            if let Some(ref w) = witness {
                touched_accounts = w.touched_accounts.clone();
            }
        } else {
            touched_accounts.sort_unstable();
            touched_accounts.dedup();
        }
        self.entries.insert(
            edge_id,
            WitnessCacheEntry {
                dep_digest,
                status: WitnessCachedEdgeStatus::Quoted {
                    amount_in,
                    amount_out,
                },
                witness,
                touched_accounts,
            },
        );
    }

    /// Commits a failure ONLY if `fact.is_negative_cache_eligible()` AND `witness` is complete (`P0-C3`/`P0-C10`).
    /// Otherwise removes any prior entry and returns `false`.
    pub fn commit_failure_from_fact(
        &mut self,
        edge_id: &str,
        dep_digest: B256,
        fact: &ExecFact,
        witness: Option<SlotReadWitness>,
    ) -> bool {
        if !fact.is_negative_cache_eligible() {
            self.entries.remove(edge_id);
            return false;
        }
        let Some(w) = witness.filter(SlotReadWitness::is_complete_for_negative_cache) else {
            self.entries.remove(edge_id);
            return false;
        };
        let (reason, touched_accounts) = match fact {
            ExecFact::VerifiedRevert {
                reason,
                touched_accounts,
                ..
            } => {
                let mut t = if touched_accounts.is_empty() {
                    w.touched_accounts.clone()
                } else {
                    touched_accounts.clone()
                };
                t.sort_unstable();
                t.dedup();
                (reason.clone(), t)
            }
            _ => {
                self.entries.remove(edge_id);
                return false;
            }
        };
        self.entries.insert(
            edge_id.to_string(),
            WitnessCacheEntry {
                dep_digest,
                status: WitnessCachedEdgeStatus::VerifiedRevert { reason },
                witness: Some(w),
                touched_accounts,
            },
        );
        true
    }

    /// Returns `true` iff this cache's active epoch token is still valid against `store`.
    /// Callers scanning hundreds of edges on a frame can hoist this check ONCE outside the loop
    /// and then invoke [`Self::lookup_prevalidated`] per edge (`C11`).
    #[inline]
    pub fn is_epoch_valid(&self, store: &NativePropAmmOverlayStore) -> bool {
        self.epoch_token
            .is_some_and(|token| store.is_witness_epoch_valid(&self.stream_name, token))
    }

    /// Fast lookup for callers that have ALREADY validated `sync_scope` / [`Self::is_epoch_valid`]
    /// for the current frame and precomputed `diff_has_any_non_storage_override` (`C11`).
    ///
    /// Strictly enforces `P0-01` `fee_recipient` binding and full address-grouped
    /// [`witness_matches_state_diff_prechecked`]. When `dep_digest` is `None`, unwitnessed
    /// `Quoted` entries fail closed (`None`) while witnessed entries still verify in O(|groups|).
    pub fn lookup_prevalidated_with_non_storage_flag(
        &self,
        edge_id: &str,
        dep_digest: Option<B256>,
        diff: &CanonicalStateDiff,
        diff_has_any_non_storage_override: bool,
        fee_recipient: FeeRecipientSpec,
    ) -> Option<WitnessCacheHit> {
        let entry = self.entries.get(edge_id)?;
        match &entry.status {
            WitnessCachedEdgeStatus::VerifiedRevert { .. } => {
                let w = entry.witness.as_ref()?;
                if !w.is_complete_for_negative_cache() {
                    return None;
                }
                if witness_matches_state_diff_prechecked(
                    w,
                    diff,
                    diff_has_any_non_storage_override,
                    fee_recipient,
                ) {
                    Some(WitnessCacheHit {
                        status: entry.status.clone(),
                        is_witness_hit: dep_digest != Some(entry.dep_digest),
                        touched_accounts: entry.touched_accounts.clone(),
                    })
                } else {
                    None
                }
            }
            WitnessCachedEdgeStatus::Quoted { .. } => {
                if let Some(ref w) = entry.witness {
                    if witness_matches_state_diff_prechecked(
                        w,
                        diff,
                        diff_has_any_non_storage_override,
                        fee_recipient,
                    ) {
                        return Some(WitnessCacheHit {
                            status: entry.status.clone(),
                            is_witness_hit: dep_digest != Some(entry.dep_digest),
                            touched_accounts: entry.touched_accounts.clone(),
                        });
                    }
                    return None;
                }
                if dep_digest == Some(entry.dep_digest) {
                    Some(WitnessCacheHit {
                        status: entry.status.clone(),
                        is_witness_hit: false,
                        touched_accounts: entry.touched_accounts.clone(),
                    })
                } else {
                    None
                }
            }
        }
    }

    /// Lazy-`dep_digest` variant of [`Self::lookup_prevalidated_with_non_storage_flag`] (`C11`):
    /// - For witnessed `Quoted` and `VerifiedRevert` entries (committed with `frame_diff_digest`),
    ///   NEVER invokes `compute_dep_digest`, verifies via `witness_matches_state_diff_prechecked`
    ///   (strictly enforcing `P0-01` `fee_recipient` binding), and marks `is_witness_hit` iff
    ///   `entry.dep_digest != frame_diff_digest`.
    /// - For rare unwitnessed `Quoted` entries (committed with exact per-edge `dep_digest`),
    ///   invokes `compute_dep_digest()` lazily and requires exact equality (`is_witness_hit = false`).
    #[allow(clippy::too_many_arguments)]
    pub fn lookup_prevalidated_with_non_storage_flag_lazy<F>(
        &self,
        edge_id: &str,
        frame_diff_digest: B256,
        diff: &CanonicalStateDiff,
        diff_has_any_non_storage_override: bool,
        fee_recipient: FeeRecipientSpec,
        compute_dep_digest: F,
    ) -> Option<WitnessCacheHit>
    where
        F: FnOnce() -> B256,
    {
        let entry = self.entries.get(edge_id)?;
        match &entry.status {
            WitnessCachedEdgeStatus::VerifiedRevert { .. } => self
                .lookup_prevalidated_with_non_storage_flag(
                    edge_id,
                    Some(frame_diff_digest),
                    diff,
                    diff_has_any_non_storage_override,
                    fee_recipient,
                ),
            WitnessCachedEdgeStatus::Quoted { .. } => {
                if entry.witness.is_some() {
                    self.lookup_prevalidated_with_non_storage_flag(
                        edge_id,
                        Some(frame_diff_digest),
                        diff,
                        diff_has_any_non_storage_override,
                        fee_recipient,
                    )
                } else {
                    let expected = compute_dep_digest();
                    if expected == entry.dep_digest {
                        Some(WitnessCacheHit {
                            status: entry.status.clone(),
                            is_witness_hit: false,
                            touched_accounts: entry.touched_accounts.clone(),
                        })
                    } else {
                        None
                    }
                }
            }
        }
    }

    /// Convenience wrapper over [`Self::lookup_prevalidated_with_non_storage_flag`] computing
    /// `diff_has_any_non_storage_override` once.
    #[inline]
    pub fn lookup_prevalidated(
        &self,
        edge_id: &str,
        dep_digest: Option<B256>,
        diff: &CanonicalStateDiff,
        fee_recipient: FeeRecipientSpec,
    ) -> Option<WitnessCacheHit> {
        let diff_has_any_non_storage_override =
            !diff.accounts.is_empty() && diff.has_any_non_storage_override();
        self.lookup_prevalidated_with_non_storage_flag(
            edge_id,
            dep_digest,
            diff,
            diff_has_any_non_storage_override,
            fee_recipient,
        )
    }

    /// Looks up a cached quote or verified revert, automatically enforcing epoch validity
    /// against `store` and full `witness_matches_state_diff` (`P0-C3`/`P0-C4`/`P0-01`).
    pub fn lookup(
        &self,
        store: &NativePropAmmOverlayStore,
        edge_id: &str,
        dep_digest: B256,
        diff: &CanonicalStateDiff,
        fee_recipient: FeeRecipientSpec,
    ) -> Option<WitnessCacheHit> {
        if !self.is_epoch_valid(store) {
            return None;
        }
        self.lookup_prevalidated(edge_id, Some(dep_digest), diff, fee_recipient)
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    pub fn invalidations(&self) -> u64 {
        self.invalidations
    }
}

// ============================================================================
// 5. Bounded Per-Block/Generation R2 `SimRejectCache` (`P0-C7`)
// ============================================================================

/// Composite key for [`R2SimRejectCache`] (`(pool_set_key/instanceKey, state_digest)`).
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct SimRejectKey {
    pub pool_or_instance_key: String,
    pub state_digest: B256,
}

impl SimRejectKey {
    pub fn new(pool_or_instance_key: impl Into<String>, state_digest: B256) -> Self {
        Self {
            pool_or_instance_key: pool_or_instance_key.into(),
            state_digest,
        }
    }
}

/// Entry stored in [`R2SimRejectCache`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SimRejectRecord {
    pub reason: String,
    pub recorded_at_ms: u64,
}

/// Lightweight bounded per-block/generation reject cache (`P0-C7`).
///
/// - Scoped strictly to `(head_hash, graph_generation)`: advancing either clears all entries cleanly.
/// - Keyed by `(pool_or_instance_key, state_digest)`.
/// - Bounded to `max_entries` with deterministic FIFO eviction (never grows unbounded).
/// - Tied to [`ExecFact::is_negative_cache_eligible`] so `zero_out`, OOG, Halt, unwitnessed,
///   `TimedOut`, `Cancelled`, `NotRun`, and `InfraError` can NEVER poison the cache!
#[derive(Debug)]
pub struct R2SimRejectCache {
    head_hash: B256,
    graph_generation: u64,
    initialized: bool,
    max_entries: usize,
    entries: HashMap<SimRejectKey, SimRejectRecord>,
    insertion_order: VecDeque<SimRejectKey>,
    evicted_count: u64,
}

impl R2SimRejectCache {
    pub fn new(max_entries: usize) -> Self {
        let cap = max_entries.max(1);
        Self {
            head_hash: B256::ZERO,
            graph_generation: 0,
            initialized: false,
            max_entries: cap,
            entries: HashMap::with_capacity(cap.min(1024)),
            insertion_order: VecDeque::with_capacity(cap.min(1024)),
            evicted_count: 0,
        }
    }

    /// Advances `(head_hash, graph_generation)` scope; clears all entries whenever scope changes.
    pub fn advance_scope(&mut self, head_hash: B256, graph_generation: u64) {
        if self.initialized
            && self.head_hash == head_hash
            && self.graph_generation == graph_generation
        {
            return;
        }
        self.entries.clear();
        self.insertion_order.clear();
        self.head_hash = head_hash;
        self.graph_generation = graph_generation;
        self.initialized = true;
    }

    /// Records a reject entry ONLY if `(head_hash, graph_generation)` matches current scope AND
    /// `fact.is_negative_cache_eligible()` is `true` (`P0-C7` + `P0-C10`).
    pub fn record_if_eligible(
        &mut self,
        head_hash: B256,
        graph_generation: u64,
        key: SimRejectKey,
        fact: &ExecFact,
        recorded_at_ms: u64,
    ) -> bool {
        if !fact.is_negative_cache_eligible() {
            return false;
        }
        let reason = match fact {
            ExecFact::VerifiedRevert { reason, .. } => reason.clone(),
            _ => return false,
        };
        self.insert_scoped(head_hash, graph_generation, key, reason, recorded_at_ms)
    }

    /// Records a pre-verified deterministic revert reject key within the current `(head_hash, graph_generation)`.
    pub fn insert_scoped(
        &mut self,
        head_hash: B256,
        graph_generation: u64,
        key: SimRejectKey,
        reason: String,
        recorded_at_ms: u64,
    ) -> bool {
        if !self.initialized {
            self.advance_scope(head_hash, graph_generation);
        } else if self.head_hash != head_hash || self.graph_generation != graph_generation {
            // Ignore stale out-of-order block/generation writes.
            return false;
        }

        if let Some(existing) = self.entries.get_mut(&key) {
            existing.reason = reason;
            existing.recorded_at_ms = recorded_at_ms;
            return true;
        }

        while self.entries.len() >= self.max_entries {
            let Some(oldest) = self.insertion_order.pop_front() else {
                break;
            };
            if self.entries.remove(&oldest).is_some() {
                self.evicted_count = self.evicted_count.saturating_add(1);
            }
        }

        self.insertion_order.push_back(key.clone());
        self.entries.insert(
            key,
            SimRejectRecord {
                reason,
                recorded_at_ms,
            },
        );
        true
    }

    /// Checks whether `key` is rejected under `(head_hash, graph_generation)`.
    pub fn contains(&self, head_hash: B256, graph_generation: u64, key: &SimRejectKey) -> bool {
        self.initialized
            && self.head_hash == head_hash
            && self.graph_generation == graph_generation
            && self.entries.contains_key(key)
    }

    /// Reopens all cached reject entries for a specific `pool_or_instance_key`.
    pub fn remove_by_instance_key(&mut self, pool_or_instance_key: &str) -> usize {
        let before = self.entries.len();
        self.entries
            .retain(|k, _| k.pool_or_instance_key != pool_or_instance_key);
        let removed = before.saturating_sub(self.entries.len());
        if removed > 0 {
            self.insertion_order
                .retain(|k| k.pool_or_instance_key != pool_or_instance_key);
        }
        removed
    }

    pub fn clear(&mut self) {
        self.entries.clear();
        self.insertion_order.clear();
        self.initialized = false;
        self.head_hash = B256::ZERO;
        self.graph_generation = 0;
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    pub fn max_entries(&self) -> usize {
        self.max_entries
    }

    pub fn evicted_count(&self) -> u64 {
        self.evicted_count
    }
}

impl Default for R2SimRejectCache {
    fn default() -> Self {
        Self::new(DEFAULT_SIM_REJECT_CACHE_CAPACITY)
    }
}

/// Exact rational `(max_failed_out / max_failed_in)` rate comparison via `U512` (`a_out * b_in > b_out * a_in`).
#[inline]
fn rate_gt(a_out: U256, a_in: U256, b_out: U256, b_in: U256) -> bool {
    U512::from(a_out) * U512::from(b_in) > U512::from(b_out) * U512::from(a_in)
}

/// Exact rational `a_out / a_in <= b_out / b_in` (`a_out * b_in <= b_out * a_in`).
#[inline]
fn rate_le(a_out: U256, a_in: U256, b_out: U256, b_in: U256) -> bool {
    U512::from(a_out) * U512::from(b_in) <= U512::from(b_out) * U512::from(a_in)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct RateWatermark {
    max_failed_out: U256,
    max_failed_in: U256,
}

/// Bounded per-block/generation exact-rational Overlay Base-Path Watermark cache
/// (exact parity with `BlockScanSimRejectCache::recordOverlayBasePathFailure` &
/// `isOverlayBasePathWatermarked`, `P0-C7`).
#[derive(Debug)]
pub struct OverlayBasePathWatermarkCache {
    head_hash: B256,
    graph_generation: u64,
    initialized: bool,
    max_keys: usize,
    cross_watermarks: HashMap<String, RateWatermark>,
    cross_order: VecDeque<String>,
    per_overlay_watermarks: HashMap<(String, String), RateWatermark>,
    per_order: VecDeque<(String, String)>,
    unattributed_strikes: HashMap<String, HashMap<String, RateWatermark>>,
}

impl OverlayBasePathWatermarkCache {
    pub fn new(max_keys: usize) -> Self {
        let cap = max_keys.max(1);
        Self {
            head_hash: B256::ZERO,
            graph_generation: 0,
            initialized: false,
            max_keys: cap,
            cross_watermarks: HashMap::new(),
            cross_order: VecDeque::new(),
            per_overlay_watermarks: HashMap::new(),
            per_order: VecDeque::new(),
            unattributed_strikes: HashMap::new(),
        }
    }

    pub fn advance_scope(&mut self, head_hash: B256, graph_generation: u64) {
        if self.initialized
            && self.head_hash == head_hash
            && self.graph_generation == graph_generation
        {
            return;
        }
        self.cross_watermarks.clear();
        self.cross_order.clear();
        self.per_overlay_watermarks.clear();
        self.per_order.clear();
        self.unattributed_strikes.clear();
        self.head_hash = head_hash;
        self.graph_generation = graph_generation;
        self.initialized = true;
    }

    fn upsert_cross(&mut self, base_path_key: String, out: U256, inp: U256) {
        if let Some(prev) = self.cross_watermarks.get_mut(&base_path_key) {
            if rate_gt(out, inp, prev.max_failed_out, prev.max_failed_in) {
                prev.max_failed_out = out;
                prev.max_failed_in = inp;
            }
            return;
        }
        while self.cross_watermarks.len() >= self.max_keys {
            let Some(oldest) = self.cross_order.pop_front() else {
                break;
            };
            self.cross_watermarks.remove(&oldest);
            self.unattributed_strikes.remove(&oldest);
        }
        self.cross_order.push_back(base_path_key.clone());
        self.cross_watermarks.insert(
            base_path_key,
            RateWatermark {
                max_failed_out: out,
                max_failed_in: inp,
            },
        );
    }

    fn upsert_per_overlay(
        &mut self,
        base_path_key: String,
        overlay_edge_id: String,
        out: U256,
        inp: U256,
    ) {
        let key = (base_path_key, overlay_edge_id);
        if let Some(prev) = self.per_overlay_watermarks.get_mut(&key) {
            if rate_gt(out, inp, prev.max_failed_out, prev.max_failed_in) {
                prev.max_failed_out = out;
                prev.max_failed_in = inp;
            }
            return;
        }
        while self.per_overlay_watermarks.len() >= self.max_keys {
            let Some(oldest) = self.per_order.pop_front() else {
                break;
            };
            self.per_overlay_watermarks.remove(&oldest);
        }
        self.per_order.push_back(key.clone());
        self.per_overlay_watermarks.insert(
            key,
            RateWatermark {
                max_failed_out: out,
                max_failed_in: inp,
            },
        );
    }

    /// Records a base-path failure watermark:
    /// - Executed non-positive gross (`unattributed_revert == false`): 1-strike cross-overlay watermark.
    /// - Unattributed revert (`unattributed_revert == true`): immediate per-overlay watermark, and
    ///   promotes to cross-overlay watermark ONLY once >= 2 distinct `overlay_edge_id`s revert on the
    ///   same `base_path_key`, at the conservative 2nd-highest rate (`min(rate1, rate2)` on 2 strikes).
    #[allow(clippy::too_many_arguments)]
    pub fn record_failure(
        &mut self,
        head_hash: B256,
        graph_generation: u64,
        base_path_key: &str,
        overlay_amount_out: U256,
        overlay_amount_in: U256,
        overlay_edge_id: Option<&str>,
        unattributed_revert: bool,
    ) -> bool {
        if base_path_key.is_empty() || overlay_amount_in.is_zero() || overlay_amount_out.is_zero() {
            return false;
        }
        if !self.initialized {
            self.advance_scope(head_hash, graph_generation);
        } else if self.head_hash != head_hash || self.graph_generation != graph_generation {
            return false;
        }

        if unattributed_revert {
            let Some(ov_id) = overlay_edge_id.filter(|s| !s.is_empty()) else {
                return false;
            };
            self.upsert_per_overlay(
                base_path_key.to_string(),
                ov_id.to_string(),
                overlay_amount_out,
                overlay_amount_in,
            );
            let strikes = self
                .unattributed_strikes
                .entry(base_path_key.to_string())
                .or_default();
            match strikes.get_mut(ov_id) {
                Some(prev) => {
                    if rate_gt(
                        overlay_amount_out,
                        overlay_amount_in,
                        prev.max_failed_out,
                        prev.max_failed_in,
                    ) {
                        prev.max_failed_out = overlay_amount_out;
                        prev.max_failed_in = overlay_amount_in;
                    }
                }
                None => {
                    strikes.insert(
                        ov_id.to_string(),
                        RateWatermark {
                            max_failed_out: overlay_amount_out,
                            max_failed_in: overlay_amount_in,
                        },
                    );
                }
            }
            if strikes.len() >= 2 {
                let mut top1: Option<RateWatermark> = None;
                let mut top2: Option<RateWatermark> = None;
                for &entry in strikes.values() {
                    if top1.is_none_or(|t1| {
                        rate_gt(
                            entry.max_failed_out,
                            entry.max_failed_in,
                            t1.max_failed_out,
                            t1.max_failed_in,
                        )
                    }) {
                        top2 = top1;
                        top1 = Some(entry);
                    } else if top2.is_none_or(|t2| {
                        rate_gt(
                            entry.max_failed_out,
                            entry.max_failed_in,
                            t2.max_failed_out,
                            t2.max_failed_in,
                        )
                    }) {
                        top2 = Some(entry);
                    }
                }
                if let Some(t2) = top2 {
                    self.upsert_cross(
                        base_path_key.to_string(),
                        t2.max_failed_out,
                        t2.max_failed_in,
                    );
                }
            }
            return true;
        }

        self.upsert_cross(
            base_path_key.to_string(),
            overlay_amount_out,
            overlay_amount_in,
        );
        true
    }

    /// Returns `true` iff EITHER cross-overlay or per-overlay watermark covers
    /// `(overlay_amount_out, overlay_amount_in)`. Even `+1 wei` better returns `false`.
    pub fn is_watermarked(
        &self,
        head_hash: B256,
        graph_generation: u64,
        base_path_key: &str,
        overlay_amount_out: U256,
        overlay_amount_in: U256,
        overlay_edge_id: Option<&str>,
    ) -> bool {
        if !self.initialized
            || self.head_hash != head_hash
            || self.graph_generation != graph_generation
            || base_path_key.is_empty()
            || overlay_amount_in.is_zero()
            || overlay_amount_out.is_zero()
        {
            return false;
        }
        if let Some(cross) = self.cross_watermarks.get(base_path_key) {
            if rate_le(
                overlay_amount_out,
                overlay_amount_in,
                cross.max_failed_out,
                cross.max_failed_in,
            ) {
                return true;
            }
        }
        if let Some(ov_id) = overlay_edge_id.filter(|s| !s.is_empty()) {
            if let Some(per) = self
                .per_overlay_watermarks
                .get(&(base_path_key.to_string(), ov_id.to_string()))
            {
                if rate_le(
                    overlay_amount_out,
                    overlay_amount_in,
                    per.max_failed_out,
                    per.max_failed_in,
                ) {
                    return true;
                }
            }
        }
        false
    }
}

// ============================================================================
// Unit & Regression Tests
// ============================================================================

#[cfg(test)]
mod tests {
    use super::*;

    fn addr(n: u8) -> Address {
        let mut bytes = [0u8; 20];
        bytes[19] = n;
        bytes[0] = 0xaa;
        Address::from(bytes)
    }

    fn b256(n: u8) -> B256 {
        let mut bytes = [0u8; 32];
        bytes[31] = n;
        B256::from(bytes)
    }

    fn encode_authenticated_runtime_hop_failed(
        key: B256,
        hop: U256,
        call_target: Address,
        flow_hash: B256,
        reason: &[u8],
    ) -> Vec<u8> {
        let selector = runtime_hop_failed_selector();
        let padded_len = reason.len().div_ceil(32) * 32;
        let mut out = vec![0u8; 4 + 192 + padded_len];
        out[0..4].copy_from_slice(&selector);

        let body = &mut out[4..];
        body[0..32].copy_from_slice(&hop.to_be_bytes::<32>());
        body[44..64].copy_from_slice(call_target.as_slice());
        body[64..96].copy_from_slice(flow_hash.as_slice());
        body[127] = 0xa0;

        let reason_hash = keccak256(reason);
        let mut preimage = [0u8; 160];
        preimage[0..32].copy_from_slice(key.as_slice());
        preimage[32..128].copy_from_slice(&body[0..96]);
        preimage[128..160].copy_from_slice(reason_hash.as_slice());
        let proof = keccak256(preimage);
        body[128..160].copy_from_slice(proof.as_slice());

        let len_bytes = (reason.len() as u64).to_be_bytes();
        body[184..192].copy_from_slice(&len_bytes);
        body[192..192 + reason.len()].copy_from_slice(reason);
        out
    }

    fn build_batch_probe_ok_envelope(
        processed: u64,
        magic: u64,
        gas_used: u64,
        receipts: &[(u64, U256, U256, U256)],
    ) -> Vec<u8> {
        let rsize = 128 + receipts.len() * 128;
        let mut out = vec![0u8; 64 + rsize];
        out[0..32].copy_from_slice(&U256::from(processed).to_be_bytes::<32>());
        out[32..64].copy_from_slice(&U256::from(rsize as u64).to_be_bytes::<32>());
        out[64..96].copy_from_slice(&U256::from(magic).to_be_bytes::<32>());
        out[96..128].copy_from_slice(&U256::from(1u64).to_be_bytes::<32>());
        out[128..160].copy_from_slice(&U256::from(gas_used).to_be_bytes::<32>());
        out[160..192].copy_from_slice(&U256::from(receipts.len() as u64).to_be_bytes::<32>());
        for (idx, &(hop, amt_in, amt_out, amt_spent)) in receipts.iter().enumerate() {
            let base = 192 + idx * 128;
            out[base..base + 32].copy_from_slice(&U256::from(hop).to_be_bytes::<32>());
            out[base + 32..base + 64].copy_from_slice(&amt_in.to_be_bytes::<32>());
            out[base + 64..base + 96].copy_from_slice(&amt_out.to_be_bytes::<32>());
            out[base + 96..base + 128].copy_from_slice(&amt_spent.to_be_bytes::<32>());
        }
        out
    }

    fn build_batch_probe_revert_envelope(gas_used: u64, revert_payload: &[u8]) -> Vec<u8> {
        let rsize = 128 + revert_payload.len();
        let mut out = vec![0u8; 64 + rsize];
        out[0..32].copy_from_slice(&U256::from(1u64).to_be_bytes::<32>());
        out[32..64].copy_from_slice(&U256::from(rsize as u64).to_be_bytes::<32>());
        out[64..96].copy_from_slice(&U256::from(BATCH_PROBE_MAGIC).to_be_bytes::<32>());
        // item_ok = 0
        out[128..160].copy_from_slice(&U256::from(gas_used).to_be_bytes::<32>());
        out[160..192].copy_from_slice(&U256::from(revert_payload.len() as u64).to_be_bytes::<32>());
        out[192..192 + revert_payload.len()].copy_from_slice(revert_payload);
        out
    }

    fn make_valid_batch_probe_spec() -> ValidatedProbeSpec {
        let key = b256(0x42);
        let flow_seed = b256(0x01);
        let flow_hop0 = b256(0x02);
        let raw = RawProbeSpecInput {
            edge_id: "edge-pamm-1".to_string(),
            protocol: ProbeProtocol::StartupPrefixBatchProbe,
            from_hex: Some(format!("{:#x}", addr(0x10))),
            to_hex: format!("{:#x}", addr(0x20)),
            data_hex: "0xba7c0000deadbeef".to_string(),
            gas_limit: 4_000_000,
            item_gas_cap: Some(3_500_000),
            value_wei: U256::ZERO,
            legs_len: 1,
            funding_context: 2,
            expected_funding_amount: U256::from(20_000_000_000_000_000u64),
            diagnostic_key_hex: Some(format!("{key:#x}")),
            diagnostic_flow_hashes_hex: vec![format!("{flow_seed:#x}"), format!("{flow_hop0:#x}")],
            recorder_hex: None,
            expected_flow_hash_hex: None,
            expected_receipt_tag_hex: None,
            observation_count: 0,
            output_words: None,
        };
        parse_probe_spec(&raw).expect("valid batch probe spec must parse")
    }

    #[test]
    fn p0_c10_exec_fact_cache_eligibility_and_no_fabricated_zero() {
        let pos = ExecFact::classify_revm_outcome(RevmOutcomeInput::Success {
            gross_profit_wei: U256::from(10_000u64),
            amount_in_wei: U256::from(1_000_000u64),
            gas_used: 210_000,
            zero_out: false,
            pre_profit_token_balance: Some(U256::from(555u64)),
        });
        assert!(!pos.is_negative_cache_eligible());
        assert!(pos.is_convergence_cache_eligible());
        assert_eq!(pos.executed_gross_profit_wei(), Some(U256::from(10_000u64)));
        assert_eq!(pos.executed_amount_in_wei(), Some(U256::from(1_000_000u64)));
        assert_eq!(pos.pre_profit_token_balance(), Some(U256::from(555u64)));

        // Non-positive gross (clean swap output > 0 but <= amount_in) is convergence-eligible, NOT negative-cache eligible
        let non_pos_clean = ExecFact::classify_revm_outcome(RevmOutcomeInput::Success {
            gross_profit_wei: U256::ZERO,
            amount_in_wei: U256::from(1_000_000u64),
            gas_used: 180_000,
            zero_out: false,
            pre_profit_token_balance: None,
        });
        assert!(!non_pos_clean.is_negative_cache_eligible());
        assert!(non_pos_clean.is_convergence_cache_eligible());
        assert_eq!(non_pos_clean.executed_gross_profit_wei(), Some(U256::ZERO));

        // zero_out: NEVER negative-cache eligible, NEVER convergence-cache eligible, NEVER fabricates "0" gross!
        let zero_out = ExecFact::classify_revm_outcome(RevmOutcomeInput::Success {
            gross_profit_wei: U256::ZERO,
            amount_in_wei: U256::from(1_000_000u64),
            gas_used: 150_000,
            zero_out: true,
            pre_profit_token_balance: None,
        });
        assert!(!zero_out.is_negative_cache_eligible());
        assert!(!zero_out.is_convergence_cache_eligible());
        assert_eq!(zero_out.executed_gross_profit_wei(), None);

        // Verified deterministic revert WITH full witness -> eligible for both caches
        let rev_ok = ExecFact::classify_revm_outcome(RevmOutcomeInput::Revert {
            reason: "INSUFFICIENT_LIQUIDITY".to_string(),
            revert_witness_eligible: true,
            near_gas_cap: false,
            unwitnessed_account_read: false,
            touched_accounts: vec![addr(1)],
            witnessed_slots: vec![(addr(1), b256(1))],
        });
        assert!(rev_ok.is_negative_cache_eligible());
        assert!(rev_ok.is_convergence_cache_eligible());
        assert_eq!(rev_ok.executed_gross_profit_wei(), None);
        assert_eq!(rev_ok.executed_amount_in_wei(), None);

        // Unwitnessed / near_gas_cap / empty touched_accounts / empty witnessed_slots -> NEVER eligible!
        let rev_unwitnessed = ExecFact::classify_revm_outcome(RevmOutcomeInput::Revert {
            reason: "revert".to_string(),
            revert_witness_eligible: true,
            near_gas_cap: false,
            unwitnessed_account_read: true,
            touched_accounts: vec![addr(1)],
            witnessed_slots: vec![(addr(1), b256(1))],
        });
        assert!(!rev_unwitnessed.is_negative_cache_eligible());
        assert!(!rev_unwitnessed.is_convergence_cache_eligible());

        let rev_near_cap = ExecFact::classify_revm_outcome(RevmOutcomeInput::Revert {
            reason: "near_gas_cap".to_string(),
            revert_witness_eligible: true,
            near_gas_cap: true,
            unwitnessed_account_read: false,
            touched_accounts: vec![addr(1)],
            witnessed_slots: vec![(addr(1), b256(1))],
        });
        assert!(!rev_near_cap.is_negative_cache_eligible());
        assert!(!rev_near_cap.is_convergence_cache_eligible());

        let rev_empty_touched = ExecFact::VerifiedRevert {
            reason: "revert".to_string(),
            witness_eligible: true,
            touched_accounts: vec![],
            witnessed_slots: vec![(addr(1), b256(1))],
        };
        assert!(!rev_empty_touched.is_negative_cache_eligible());
        assert!(!rev_empty_touched.is_convergence_cache_eligible());

        // OOG / Halt -> InfraError -> NEVER negative or convergence cache eligible, NEVER fabricates "0"!
        let oog = ExecFact::classify_revm_outcome(RevmOutcomeInput::Halt {
            code: "OutOfGas".to_string(),
            message: "out of gas".to_string(),
        });
        assert!(matches!(oog, ExecFact::InfraError { .. }));
        assert!(!oog.is_negative_cache_eligible());
        assert!(!oog.is_convergence_cache_eligible());
        assert_eq!(oog.executed_gross_profit_wei(), None);
        assert_eq!(oog.executed_amount_in_wei(), None);

        // TimedOut / Cancelled / NotRun / InfraError -> NEVER eligible, NEVER fabricate "0"!
        for non_exec in [
            ExecFact::TimedOut,
            ExecFact::Cancelled,
            ExecFact::NotRun,
            ExecFact::InfraError {
                stage: "mdbx".to_string(),
                code: "READ_ERR".to_string(),
                message: "boom".to_string(),
            },
        ] {
            assert!(!non_exec.is_negative_cache_eligible());
            assert!(!non_exec.is_convergence_cache_eligible());
            assert_eq!(non_exec.executed_gross_profit_wei(), None);
            assert_eq!(non_exec.executed_amount_in_wei(), None);
            assert!(!non_exec.did_execute_evm());
        }

        // Frame-level convergence gate rejects incomplete tables, emitted waves, or any non-eligible fact
        assert!(frame_is_convergence_cache_eligible(
            &[non_pos_clean.clone(), rev_ok.clone()],
            true,
            false,
            false
        ));
        assert!(!frame_is_convergence_cache_eligible(
            std::slice::from_ref(&non_pos_clean),
            false,
            false,
            false
        ));
        assert!(!frame_is_convergence_cache_eligible(
            std::slice::from_ref(&non_pos_clean),
            true,
            true,
            false
        ));
        assert!(!frame_is_convergence_cache_eligible(
            &[non_pos_clean, zero_out],
            true,
            false,
            false
        ));
    }

    #[test]
    fn p0_c6_batch_probe_strict_dispatch_bans_32b_fallback() {
        let spec = make_valid_batch_probe_spec();
        let fund = spec.expected_funding_amount;

        // 1. CRITICAL REGRESSION: 32-byte return data with processed = 1 (0x...0001)
        // MUST return Err(TruncatedItemLength), NEVER Quoted(amount_out = 1 wei)!
        let truncated_32b = U256::from(1u64).to_be_bytes::<32>();
        let err_32b = dispatch_probe_return(&spec, true, &truncated_32b, &[], 120_000)
            .expect_err("32-byte truncated BatchProbe MUST NOT fall back to raw uint256 quote");
        assert_eq!(
            err_32b,
            BatchProbeDecodeError::TruncatedItemLength { actual_len: 32 }
        );

        // 2. processed == 0 or processed == 2 MUST fail with UnexpectedProcessedCount!
        let processed_zero = build_batch_probe_ok_envelope(
            0,
            BATCH_PROBE_MAGIC,
            100_000,
            &[(2, fund, fund, fund), (0, fund, U256::from(500u64), fund)],
        );
        assert_eq!(
            dispatch_probe_return(&spec, true, &processed_zero, &[], 100_000),
            Err(BatchProbeDecodeError::UnexpectedProcessedCount {
                processed: U256::ZERO
            })
        );
        let processed_two = build_batch_probe_ok_envelope(
            2,
            BATCH_PROBE_MAGIC,
            100_000,
            &[(2, fund, fund, fund), (0, fund, U256::from(500u64), fund)],
        );
        assert_eq!(
            dispatch_probe_return(&spec, true, &processed_two, &[], 100_000),
            Err(BatchProbeDecodeError::UnexpectedProcessedCount {
                processed: U256::from(2u64)
            })
        );

        // 3. Corrupt magic MUST fail with InvalidMagic!
        let bad_magic = build_batch_probe_ok_envelope(
            1,
            0xdead_beef,
            100_000,
            &[(2, fund, fund, fund), (0, fund, U256::from(500u64), fund)],
        );
        assert_eq!(
            dispatch_probe_return(&spec, true, &bad_magic, &[], 100_000),
            Err(BatchProbeDecodeError::InvalidMagic {
                actual: U256::from(0xdead_beefu64)
            })
        );

        // 4. Valid envelope decodes exact Quoted amount_in / amount_out
        let good = build_batch_probe_ok_envelope(
            1,
            BATCH_PROBE_MAGIC,
            220_000,
            &[
                (2, fund, fund, fund),
                (0, fund, U256::from(999_000u64), fund),
            ],
        );
        let decoded = dispatch_probe_return(&spec, true, &good, &[], 250_000)
            .expect("valid 0xba7c0001 envelope must decode");
        assert!(matches!(
            decoded,
            BatchProbeOutcome::Quoted {
                amount_in,
                amount_out,
                gas_used: 220_000,
                ..
            } if amount_in == fund && amount_out == U256::from(999_000u64)
        ));

        // 5. item_ok == 1 with amount_out == 0 decodes ZeroOut (NEVER Quoted, NEVER negative-cached)
        let zero_out_env = build_batch_probe_ok_envelope(
            1,
            BATCH_PROBE_MAGIC,
            190_000,
            &[(2, fund, fund, fund), (0, fund, U256::ZERO, fund)],
        );
        let decoded_zero = dispatch_probe_return(&spec, true, &zero_out_env, &[], 200_000)
            .expect("zero_out envelope decodes cleanly");
        assert!(matches!(decoded_zero, BatchProbeOutcome::ZeroOut { .. }));
        let fact_zero = ExecFact::from_batch_probe_outcome(
            &decoded_zero,
            false,
            vec![addr(1)],
            vec![(addr(1), b256(1))],
        );
        assert!(!fact_zero.is_negative_cache_eligible());
        assert!(!fact_zero.is_convergence_cache_eligible());

        // 6. item_ok == 0 with authenticated target-leg RuntimeHopFailed -> is_target_leg_revert == true
        let auth_err = encode_authenticated_runtime_hop_failed(
            b256(0x42),
            U256::ZERO,
            addr(0x99),
            b256(0x02),
            &[0x08, 0xc3, 0x79, 0xa0],
        );
        let rev_env = build_batch_probe_revert_envelope(180_000, &auth_err);
        let decoded_rev = dispatch_probe_return(&spec, true, &rev_env, &[], 200_000)
            .expect("inner revert envelope decodes");
        assert!(matches!(
            decoded_rev,
            BatchProbeOutcome::InnerRevert {
                is_target_leg_revert: true,
                near_gas_cap: false,
                ..
            }
        ));

        // 7. item_ok == 0 unattributed revert near gas cap -> is_target_leg_revert == false, near_gas_cap == true
        let oog_rev = build_batch_probe_revert_envelope(3_400_000, &[]);
        let decoded_oog = dispatch_probe_return(&spec, true, &oog_rev, &[], 3_500_000)
            .expect("near-gas-cap revert decodes");
        assert!(matches!(
            decoded_oog,
            BatchProbeOutcome::InnerRevert {
                is_target_leg_revert: false,
                near_gas_cap: true,
                ..
            }
        ));
        let fact_oog = ExecFact::from_batch_probe_outcome(
            &decoded_oog,
            false,
            vec![addr(1)],
            vec![(addr(1), b256(1))],
        );
        assert!(!fact_oog.is_negative_cache_eligible());
    }

    #[test]
    fn p0_c9_parse_probe_spec_is_fail_closed() {
        let base = RawProbeSpecInput {
            edge_id: "e1".to_string(),
            protocol: ProbeProtocol::StartupPrefixBatchProbe,
            from_hex: None,
            to_hex: format!("{:#x}", addr(1)),
            data_hex: "0xba7c0000aabb".to_string(),
            gas_limit: 3_500_000,
            item_gas_cap: None,
            value_wei: U256::ZERO,
            legs_len: 1,
            funding_context: 2,
            expected_funding_amount: U256::from(1000u64),
            diagnostic_key_hex: None,
            diagnostic_flow_hashes_hex: vec![],
            recorder_hex: None,
            expected_flow_hash_hex: None,
            expected_receipt_tag_hex: None,
            observation_count: 0,
            output_words: None,
        };
        assert!(parse_probe_spec(&base).is_ok());

        // Invalid `to` MUST fail closed (never Address::ZERO)
        let mut bad_to = base.clone();
        bad_to.to_hex = "0xnot_an_address".to_string();
        assert_eq!(
            parse_probe_spec(&bad_to),
            Err(InvalidProbeSpec::InvalidToAddress)
        );

        // Explicit zero `to` MUST fail closed
        let mut zero_to = base.clone();
        zero_to.to_hex = format!("{:#x}", Address::ZERO);
        assert_eq!(
            parse_probe_spec(&zero_to),
            Err(InvalidProbeSpec::ZeroToAddress)
        );

        // Invalid hex or empty calldata MUST fail closed
        let mut bad_data = base.clone();
        bad_data.data_hex = "0xabc".to_string(); // odd length
        assert_eq!(
            parse_probe_spec(&bad_data),
            Err(InvalidProbeSpec::InvalidCalldataHex)
        );

        let mut empty_data = base.clone();
        empty_data.data_hex = "0x".to_string();
        assert_eq!(
            parse_probe_spec(&empty_data),
            Err(InvalidProbeSpec::EmptyCalldata)
        );

        let mut wrong_sel = base;
        wrong_sel.data_hex = "0x12345678".to_string();
        assert_eq!(
            parse_probe_spec(&wrong_sel),
            Err(InvalidProbeSpec::InvalidBatchProbeSelector {
                actual: [0x12, 0x34, 0x56, 0x78]
            })
        );
    }

    #[test]
    fn p0_c2_c3_dep_digest_and_witness_slot_address_invalidation() {
        // 1. 3-state fee_recipient produces distinct dep_digests
        let p1 = (addr(1), b256(11));
        let m1 = ("maker-a", b256(21));
        let m2 = ("maker-b", b256(22));
        let d_default = compute_r2_dep_digest(&R2DepDigestInput {
            edge_id: "e1",
            fee_recipient: FeeRecipientSpec::DefaultCoinbase,
            pool_direct_digests: &[p1],
            maker_direct_digests: &[m1, m2],
            diff_direct_digests: &[],
            fallback_state_diff_digest: b256(99),
        });
        let d_disabled = compute_r2_dep_digest(&R2DepDigestInput {
            edge_id: "e1",
            fee_recipient: FeeRecipientSpec::Disabled,
            pool_direct_digests: &[p1],
            maker_direct_digests: &[m1, m2],
            diff_direct_digests: &[],
            fallback_state_diff_digest: b256(99),
        });
        let d_explicit = compute_r2_dep_digest(&R2DepDigestInput {
            edge_id: "e1",
            fee_recipient: FeeRecipientSpec::Address(addr(0xfe)),
            pool_direct_digests: &[p1],
            maker_direct_digests: &[m1, m2],
            diff_direct_digests: &[],
            fallback_state_diff_digest: b256(99),
        });
        assert_ne!(d_default, d_disabled);
        assert_ne!(d_default, d_explicit);
        assert_ne!(d_disabled, d_explicit);

        // Order-independent across makers, sensitive to ANY single maker digest change!
        let d_reordered = compute_r2_dep_digest(&R2DepDigestInput {
            edge_id: "e1",
            fee_recipient: FeeRecipientSpec::Address(addr(0xfe)),
            pool_direct_digests: &[p1],
            maker_direct_digests: &[m2, m1],
            diff_direct_digests: &[],
            fallback_state_diff_digest: b256(99),
        });
        assert_eq!(d_explicit, d_reordered);

        let d_maker2_mutated = compute_r2_dep_digest(&R2DepDigestInput {
            edge_id: "e1",
            fee_recipient: FeeRecipientSpec::Address(addr(0xfe)),
            pool_direct_digests: &[p1],
            maker_direct_digests: &[m1, ("maker-b", b256(23))],
            diff_direct_digests: &[],
            fallback_state_diff_digest: b256(99),
        });
        assert_ne!(d_explicit, d_maker2_mutated);

        // 2. Witness invalidation checks BOTH touched_accounts AND every address in w.slots
        // against storage slot diffs AND balance/nonce/code/state_clear overrides!
        let slot_addr = addr(0x50);
        let touched_only_addr = addr(0x60);
        let slot_k = b256(1);
        let mut diff = CanonicalStateDiff::default();
        diff.accounts
            .entry(slot_addr)
            .or_default()
            .slots
            .insert(slot_k, b256(0xaa));

        // Intentionally omit `slot_addr` from `touched_accounts` to prove `w.slots` address itself is checked!
        let witness = build_slot_read_witness(
            &[(slot_addr, slot_k)],
            &diff,
            FeeRecipientSpec::Address(addr(0xfe)),
            &[touched_only_addr],
        )
        .expect("witness built");

        assert!(witness_matches_state_diff(
            &witness,
            &diff,
            FeeRecipientSpec::Address(addr(0xfe))
        ));
        // Wrong fee_recipient -> invalidated
        assert!(!witness_matches_state_diff(
            &witness,
            &diff,
            FeeRecipientSpec::Disabled
        ));

        // Non-storage overrides on `slot_addr` (present in `w.slots`, absent from `touched_accounts`):
        for kind in ["balance", "nonce", "code", "state_clear", "unknown"] {
            let mut mutated = diff.clone();
            let entry = mutated.accounts.entry(slot_addr).or_default();
            match kind {
                "balance" => entry.balance = Some(U256::from(1u64)),
                "nonce" => entry.nonce = Some(7),
                "code" => entry.code = Some(vec![0x60, 0x00]),
                "state_clear" => entry.state_clear = true,
                _ => entry.has_unknown_override = true,
            }
            assert!(
                !witness_matches_state_diff(
                    &witness,
                    &mutated,
                    FeeRecipientSpec::Address(addr(0xfe))
                ),
                "w.slots address non-storage override ({kind}) MUST invalidate witness"
            );
        }

        // Non-storage override on `touched_only_addr` ALSO invalidates witness
        let mut touched_mut = diff.clone();
        touched_mut
            .accounts
            .entry(touched_only_addr)
            .or_default()
            .balance = Some(U256::from(99u64));
        assert!(!witness_matches_state_diff(
            &witness,
            &touched_mut,
            FeeRecipientSpec::Address(addr(0xfe))
        ));

        // Slot value change invalidates witness; unrelated address/slot change keeps hit
        let mut unrelated_mut = diff.clone();
        unrelated_mut
            .accounts
            .entry(addr(0x77))
            .or_default()
            .slots
            .insert(b256(9), b256(8));
        assert!(witness_matches_state_diff(
            &witness,
            &unrelated_mut,
            FeeRecipientSpec::Address(addr(0xfe))
        ));

        let mut slot_val_mut = diff;
        slot_val_mut
            .accounts
            .entry(slot_addr)
            .or_default()
            .slots
            .insert(slot_k, b256(0xbb));
        assert!(!witness_matches_state_diff(
            &witness,
            &slot_val_mut,
            FeeRecipientSpec::Address(addr(0xfe))
        ));
    }

    #[test]
    fn p0_c4_bucket_b_overlay_store_all_5_protections() {
        let store = NativePropAmmOverlayStore::new();
        let head_hash = b256(0xaa);
        let diff_digest = b256(0xdd);
        let mut venue_digests = BTreeMap::new();
        venue_digests.insert("maker-1".to_string(), b256(0x11));
        let mut venue_exp = BTreeMap::new();
        venue_exp.insert("maker-1".to_string(), 10_000);

        let make_overlay = |stream: &str, target_block: u64, quotes: Vec<PropAmmOverlayQuote>| {
            PropAmmPublishedOverlay {
                stream_name: stream.to_string(),
                connection_epoch: 3,
                snapshot_seq: 10,
                head_number: 100,
                head_hash,
                target_block,
                target_slot: Some(500),
                graph_generation: 7,
                fee_recipient: FeeRecipientSpec::DefaultCoinbase,
                has_trusted_metadata: true,
                state_diff_digest: diff_digest,
                merged_state_diff: CanonicalStateDiff::default(),
                quotes,
                disabled_edge_ids: BTreeSet::from(["edge-disabled".to_string()]),
                published_at_ms: 1_000,
                earliest_expires_at_ms: 5_000,
                venue_expires_at_ms: venue_exp.clone(),
                venue_input_digests: venue_digests.clone(),
                venue_keys_by_edge_id: BTreeMap::new(),
                active_venue_count: 1,
                execution_epoch: 1,
                pinned_venue_versions: BTreeMap::new(),
                shared_state_versions: BTreeMap::new(),
            }
        };

        let q_ok = PropAmmOverlayQuote {
            edge_id: "edge-good".to_string(),
            amount_in: U256::from(100u64),
            amount_out: U256::from(200u64),
        };
        let q_dis = PropAmmOverlayQuote {
            edge_id: "edge-disabled".to_string(),
            amount_in: U256::from(100u64),
            amount_out: U256::from(300u64),
        };

        // Protection (4): publish ONLY when resp_ok == true AND strictly strip disabled_edge_ids!
        assert_eq!(
            store.publish_overlay(PropAmmPublishInput {
                resp_ok: false,
                overlay: make_overlay("bombora", 101, vec![q_ok.clone()]),
            }),
            PublishOverlayOutcome::RejectedNotOk
        );
        let query = OverlayFreshnessQuery {
            head_number: 100,
            head_hash,
            graph_generation: 7,
            now_ms: 2_000,
            max_age_ms: Some(3_000),
            require_trusted_metadata: true,
        };
        assert!(store.get_fresh_overlay(None, &query).is_none());

        assert_eq!(
            store.publish_overlay(PropAmmPublishInput {
                resp_ok: true,
                overlay: make_overlay("bombora", 101, vec![q_ok.clone(), q_dis]),
            }),
            PublishOverlayOutcome::Published {
                retained_quotes: 1,
                stripped_disabled_or_zero_quotes: 1,
            }
        );
        let live = store
            .get_fresh_overlay(Some("bombora"), &query)
            .expect("published overlay must be fresh");
        assert_eq!(live.quotes.len(), 1);
        assert_eq!(live.quotes[0].edge_id, "edge-good");

        // Protection (1): apply_keepalive 5-way check (stream/epoch/block+slot/active/version-digest)
        let good_ka = PropAmmKeepaliveEvent {
            stream_name: "bombora".to_string(),
            connection_epoch: 3,
            target_block: Some(101),
            target_slot: Some(500),
            state_diff_digest: diff_digest,
            venue_input_digests: Some(venue_digests.clone()),
            active_venue_count: 1,
            earliest_expires_at_ms: 9_000,
            venue_expires_at_ms: venue_exp.clone(),
        };
        // Wrong epoch
        let mut bad_epoch = good_ka.clone();
        bad_epoch.connection_epoch = 4;
        assert_eq!(
            store.apply_keepalive(&bad_epoch),
            KeepaliveApplyResult::Rejected(KeepaliveRejectReason::ConnectionEpochMismatch)
        );
        // Wrong target_block
        let mut bad_block = good_ka.clone();
        bad_block.target_block = Some(102);
        assert_eq!(
            store.apply_keepalive(&bad_block),
            KeepaliveApplyResult::Rejected(KeepaliveRejectReason::TargetBlockOrSlotMismatch)
        );
        // Inactive (active_venue_count == 0)
        let mut bad_active = good_ka.clone();
        bad_active.active_venue_count = 0;
        assert_eq!(
            store.apply_keepalive(&bad_active),
            KeepaliveApplyResult::Rejected(KeepaliveRejectReason::InactiveOrEmpty)
        );
        // Wrong state_diff_digest / venue digest (Quote Y keepalive cannot renew Quote X!)
        let mut bad_digest = good_ka.clone();
        bad_digest.state_diff_digest = b256(0xee);
        assert_eq!(
            store.apply_keepalive(&bad_digest),
            KeepaliveApplyResult::Rejected(KeepaliveRejectReason::ContentVersionDigestMismatch)
        );
        let mut bad_venue_digest = good_ka.clone();
        bad_venue_digest.venue_input_digests =
            Some(BTreeMap::from([("maker-1".to_string(), b256(0x99))]));
        assert_eq!(
            store.apply_keepalive(&bad_venue_digest),
            KeepaliveApplyResult::Rejected(KeepaliveRejectReason::ContentVersionDigestMismatch)
        );
        // Matching all 5 checks -> renewed!
        assert_eq!(
            store.apply_keepalive(&good_ka),
            KeepaliveApplyResult::Renewed {
                new_earliest_expires_at_ms: 9_000
            }
        );

        // Protection (2): is_fresh enforces target_block == head + 1 AND TTL!
        let mut wrong_head_query = query;
        wrong_head_query.head_number = 99; // target_block is 101 != 99 + 1
        assert!(store
            .get_fresh_overlay(Some("bombora"), &wrong_head_query)
            .is_none());

        let mut expired_ttl_query = query;
        expired_ttl_query.now_ms = 4_000; // published_at(1000) + max_age(3000) == 4000 (expired!)
        assert!(store
            .get_fresh_overlay(Some("bombora"), &expired_ttl_query)
            .is_none());

        // Also publish a stream with wrong target_block (102 for head 100) -> NEVER fresh!
        store.publish_overlay(PropAmmPublishInput {
            resp_ok: true,
            overlay: make_overlay("bad-target", 102, vec![q_ok.clone()]),
        });
        assert!(store
            .get_fresh_overlay(Some("bad-target"), &query)
            .is_none());

        // Protection (3): primary stream ("bombora") with empty quotes MUST NOT shadow fresh secondary ("titan-eu")!
        store.publish_overlay(PropAmmPublishInput {
            resp_ok: true,
            overlay: make_overlay("bombora", 101, vec![]),
        });
        store.publish_overlay(PropAmmPublishInput {
            resp_ok: true,
            overlay: make_overlay("titan-eu", 101, vec![q_ok]),
        });
        let selected = store
            .get_fresh_overlay(None, &query)
            .expect("must fall through to non-empty titan-eu");
        assert_eq!(selected.stream_name, "titan-eu");

        // Protection (5): clear_overlay atomically advances associated witness cache epoch token!
        let mut wit_cache = NativeWitnessQuoteCache::new("titan-eu");
        wit_cache.sync_scope(&store, b256(0x55));
        wit_cache.commit_quoted(
            "edge-good".to_string(),
            b256(0x77),
            U256::from(100u64),
            U256::from(200u64),
            None,
        );
        assert!(wit_cache
            .lookup(
                &store,
                "edge-good",
                b256(0x77),
                &CanonicalStateDiff::default(),
                FeeRecipientSpec::DefaultCoinbase
            )
            .is_some());

        let old_token = store.current_witness_epoch("titan-eu");
        let new_token = store.clear_overlay(Some("titan-eu"));
        assert_ne!(old_token, new_token);
        assert!(!store.is_witness_epoch_valid("titan-eu", old_token));
        assert!(store.get_fresh_overlay(Some("titan-eu"), &query).is_none());
        // Witness cache lookup immediately returns None after clear_overlay!
        assert!(wit_cache
            .lookup(
                &store,
                "edge-good",
                b256(0x77),
                &CanonicalStateDiff::default(),
                FeeRecipientSpec::DefaultCoinbase
            )
            .is_none());
    }

    #[test]
    fn p0_c7_sim_reject_cache_bounded_eviction_and_watermark_precision() {
        let mut cache = R2SimRejectCache::new(2);
        let h1 = b256(1);
        let h2 = b256(2);
        cache.advance_scope(h1, 1);

        let eligible_rev = ExecFact::VerifiedRevert {
            reason: "REVERT".to_string(),
            witness_eligible: true,
            touched_accounts: vec![addr(1)],
            witnessed_slots: vec![(addr(1), b256(1))],
        };
        let zero_out = ExecFact::NonPositiveGross {
            gross_profit_wei: U256::ZERO,
            amount_in_wei: U256::from(100u64),
            gas_used: 90_000,
            zero_out: true,
        };

        let k1 = SimRejectKey::new("pool_a|pool_b", b256(10));
        let k2 = SimRejectKey::new("pool_c|pool_d", b256(10));
        let k3 = SimRejectKey::new("pool_e|pool_f", b256(10));

        // zero_out MUST NOT enter R2SimRejectCache!
        assert!(!cache.record_if_eligible(h1, 1, k1.clone(), &zero_out, 100));
        assert!(!cache.contains(h1, 1, &k1));

        // Insert 3 items into max_entries=2 -> clean FIFO eviction of k1!
        assert!(cache.record_if_eligible(h1, 1, k1.clone(), &eligible_rev, 100));
        assert!(cache.record_if_eligible(h1, 1, k2.clone(), &eligible_rev, 101));
        assert!(cache.record_if_eligible(h1, 1, k3.clone(), &eligible_rev, 102));
        assert_eq!(cache.len(), 2);
        assert_eq!(cache.evicted_count(), 1);
        assert!(!cache.contains(h1, 1, &k1));
        assert!(cache.contains(h1, 1, &k2));
        assert!(cache.contains(h1, 1, &k3));

        // Advancing block OR generation clears cache cleanly
        cache.advance_scope(h1, 2);
        assert!(cache.is_empty());
        assert!(!cache.contains(h1, 2, &k2));
        cache.advance_scope(h2, 2);
        assert!(cache.is_empty());

        // Exact rational watermark: +1 wei better rate is NOT watermarked!
        let mut wm = OverlayBasePathWatermarkCache::new(64);
        wm.advance_scope(h1, 1);
        assert!(wm.record_failure(
            h1,
            1,
            "base_path_1",
            U256::from(1_000u64),
            U256::from(500u64),
            Some("ov1"),
            false
        ));
        assert!(wm.is_watermarked(
            h1,
            1,
            "base_path_1",
            U256::from(1_000u64),
            U256::from(500u64),
            Some("ov2")
        ));
        assert!(!wm.is_watermarked(
            h1,
            1,
            "base_path_1",
            U256::from(1_001u64),
            U256::from(500u64),
            Some("ov2")
        ));

        // 2-strike unattributed revert promotes conservative 2nd-highest rate to cross-overlay!
        assert!(wm.record_failure(
            h1,
            1,
            "base_path_2",
            U256::from(1_200u64),
            U256::from(500u64),
            Some("ovA"),
            true
        ));
        // Only 1 unattributed strike -> ovB is NOT cross-watermarked yet, ovA IS per-watermarked
        assert!(wm.is_watermarked(
            h1,
            1,
            "base_path_2",
            U256::from(1_200u64),
            U256::from(500u64),
            Some("ovA")
        ));
        assert!(!wm.is_watermarked(
            h1,
            1,
            "base_path_2",
            U256::from(1_000u64),
            U256::from(500u64),
            Some("ovB")
        ));
        // 2nd distinct overlay strike at 1_000 / 500 promotes conservative min(1200, 1000) = 1000 / 500
        assert!(wm.record_failure(
            h1,
            1,
            "base_path_2",
            U256::from(1_000u64),
            U256::from(500u64),
            Some("ovB"),
            true
        ));
        assert!(wm.is_watermarked(
            h1,
            1,
            "base_path_2",
            U256::from(1_000u64),
            U256::from(500u64),
            Some("ovC")
        ));
        assert!(!wm.is_watermarked(
            h1,
            1,
            "base_path_2",
            U256::from(1_001u64),
            U256::from(500u64),
            Some("ovC")
        ));
    }

    #[test]
    fn p0_c6_node_program_quote_and_standalone_protocols_strict_no_32b_fallback() {
        let key = b256(0x42);
        let recorder = addr(0x88);
        let flow = b256(0x07);
        let tag = B256::from(default_node_quote_receipt_tag());

        // 1. NodeProgramQuote strict auth + 32B fallback banned
        let node_spec = parse_probe_spec(&RawProbeSpecInput {
            edge_id: "edge-node-1".to_string(),
            protocol: ProbeProtocol::NodeProgramQuote,
            from_hex: None,
            to_hex: format!("{:#x}", addr(0x30)),
            data_hex: "0xdeadbeef".to_string(),
            gas_limit: 2_000_000,
            item_gas_cap: None,
            value_wei: U256::ZERO,
            legs_len: 1,
            funding_context: 0,
            expected_funding_amount: U256::from(1_000u64),
            diagnostic_key_hex: Some(format!("{key:#x}")),
            diagnostic_flow_hashes_hex: vec![],
            recorder_hex: Some(format!("{recorder:#x}")),
            expected_flow_hash_hex: Some(format!("{flow:#x}")),
            expected_receipt_tag_hex: None,
            observation_count: 1,
            output_words: None,
        })
        .expect("valid NodeProgramQuote spec");

        // Raw 32-byte uint256 MUST fail closed
        let raw_32b = U256::from(999u64).to_be_bytes::<32>();
        assert_eq!(
            dispatch_probe_return(&node_spec, false, &raw_32b, &[], 100_000),
            Err(BatchProbeDecodeError::MissingAuthenticatedReceipt)
        );

        let mut node_reason = Vec::with_capacity(96);
        node_reason.extend_from_slice(tag.as_slice());
        node_reason.extend_from_slice(&U256::from(500u64).to_be_bytes::<32>()); // before[0]
        node_reason.extend_from_slice(&U256::from(2_500u64).to_be_bytes::<32>()); // after[0]
        let node_env =
            encode_authenticated_runtime_hop_failed(key, U256::ZERO, recorder, flow, &node_reason);
        let decoded = dispatch_probe_return(&node_spec, false, &node_env, &[], 150_000)
            .expect("authenticated NodeProgramQuote must decode");
        assert!(matches!(
            decoded,
            BatchProbeOutcome::Quoted {
                amount_in,
                amount_out,
                ..
            } if amount_in == U256::from(1_000u64) && amount_out == U256::from(2_000u64)
        ));

        // Tampered proof MUST fail with ReceiptAuthenticationFailed
        let mut bad_env = node_env;
        bad_env[4 + 128] ^= 0x01;
        assert_eq!(
            dispatch_probe_return(&node_spec, false, &bad_env, &[], 150_000),
            Err(BatchProbeDecodeError::ReceiptAuthenticationFailed)
        );

        // 2. StandaloneStartupPrefix strict receipt continuity
        let standalone_spec = parse_probe_spec(&RawProbeSpecInput {
            edge_id: "edge-standalone-1".to_string(),
            protocol: ProbeProtocol::StandaloneStartupPrefix,
            from_hex: None,
            to_hex: format!("{:#x}", addr(0x31)),
            data_hex: "0x11223344".to_string(),
            gas_limit: 2_000_000,
            item_gas_cap: None,
            value_wei: U256::ZERO,
            legs_len: 1,
            funding_context: 2,
            expected_funding_amount: U256::from(1_000u64),
            diagnostic_key_hex: Some(format!("{key:#x}")),
            diagnostic_flow_hashes_hex: vec![b256(1), b256(2)]
                .into_iter()
                .map(|x| format!("{x:#x}"))
                .collect(),
            recorder_hex: Some(format!("{recorder:#x}")),
            expected_flow_hash_hex: None,
            expected_receipt_tag_hex: None,
            observation_count: 0,
            output_words: None,
        })
        .expect("valid standalone spec");

        let mk_log = |hop: u64, ain: u64, aout: u64, asp: u64| {
            let mut data = vec![0u8; 128];
            data[0..32].copy_from_slice(&U256::from(hop).to_be_bytes::<32>());
            data[32..64].copy_from_slice(&U256::from(ain).to_be_bytes::<32>());
            data[64..96].copy_from_slice(&U256::from(aout).to_be_bytes::<32>());
            data[96..128].copy_from_slice(&U256::from(asp).to_be_bytes::<32>());
            ProbeReceiptLog {
                address: recorder,
                topics: vec![B256::from(startup_prefix_receipt_topic())],
                data,
            }
        };
        // Raw 32B return with no logs MUST fail closed with ReceiptCoverageMismatch
        assert_eq!(
            dispatch_probe_return(&standalone_spec, true, &raw_32b, &[], 100_000),
            Err(BatchProbeDecodeError::ReceiptCoverageMismatch {
                expected: 2,
                actual: 0
            })
        );
        let good_logs = vec![
            mk_log(2, 1_000, 1_000, 1_000),
            mk_log(0, 1_000, 3_000, 1_000),
        ];
        let decoded_sa = dispatch_probe_return(&standalone_spec, true, &[], &good_logs, 160_000)
            .expect("valid standalone logs must decode");
        assert!(matches!(
            decoded_sa,
            BatchProbeOutcome::Quoted {
                amount_in,
                amount_out,
                ..
            } if amount_in == U256::from(1_000u64) && amount_out == U256::from(3_000u64)
        ));
    }

    #[test]
    fn p0_a7_three_state_fee_recipient_and_global_clear_witness_invalidation() {
        assert_eq!(
            parse_fee_recipient_three_state(None),
            Ok(FeeRecipientSpec::DefaultCoinbase)
        );
        assert_eq!(
            parse_fee_recipient_three_state(Some(None)),
            Ok(FeeRecipientSpec::Disabled)
        );
        assert_eq!(
            parse_fee_recipient_three_state(Some(Some("NONE"))),
            Ok(FeeRecipientSpec::Disabled)
        );
        assert_eq!(
            parse_fee_recipient_three_state(Some(Some(&format!("{:#x}", addr(0xab))))),
            Ok(FeeRecipientSpec::Address(addr(0xab)))
        );
        assert!(parse_fee_recipient_three_state(Some(Some("not-an-address"))).is_err());

        // Witness cache rejects zero_out/OOG/unwitnessed, hits on matching witness across dep_digest,
        // and global clear_overlay(None) invalidates all streams simultaneously!
        let store = NativePropAmmOverlayStore::new();
        let mut cache_a = NativeWitnessQuoteCache::new("bombora");
        let mut cache_b = NativeWitnessQuoteCache::new("titan-eu");
        cache_a.sync_scope(&store, b256(1));
        cache_b.sync_scope(&store, b256(1));

        let mut diff = CanonicalStateDiff::default();
        diff.accounts
            .entry(addr(1))
            .or_default()
            .slots
            .insert(b256(10), b256(20));
        let wit = build_slot_read_witness(
            &[(addr(1), b256(10))],
            &diff,
            FeeRecipientSpec::DefaultCoinbase,
            &[addr(1)],
        )
        .expect("witness");

        // zero_out rejected from negative witness cache
        let zero_fact = ExecFact::NonPositiveGross {
            gross_profit_wei: U256::ZERO,
            amount_in_wei: U256::from(100u64),
            gas_used: 50_000,
            zero_out: true,
        };
        assert!(!cache_a.commit_failure_from_fact("e1", b256(2), &zero_fact, Some(wit.clone())));

        // verified revert with full witness accepted and witness-hits on a different dep_digest
        let rev_fact = ExecFact::VerifiedRevert {
            reason: "REVERT".to_string(),
            witness_eligible: true,
            touched_accounts: vec![addr(1)],
            witnessed_slots: vec![(addr(1), b256(10))],
        };
        assert!(cache_a.commit_failure_from_fact("e1", b256(2), &rev_fact, Some(wit.clone())));
        cache_b.commit_quoted(
            "e2".to_string(),
            b256(3),
            U256::from(10u64),
            U256::from(20u64),
            Some(wit),
        );
        let hit = cache_a
            .lookup(
                &store,
                "e1",
                b256(99),
                &diff,
                FeeRecipientSpec::DefaultCoinbase,
            )
            .expect("witness hit across different dep_digest");
        assert!(hit.is_witness_hit);
        assert_eq!(hit.touched_accounts, vec![addr(1)]);

        // P0-08A: quoted witness hit preserves explicit touched_accounts (including shared oracle)
        let oracle = addr(9);
        let wit_oracle = build_slot_read_witness(
            &[(addr(1), b256(10))],
            &diff,
            FeeRecipientSpec::DefaultCoinbase,
            &[addr(1), oracle],
        )
        .expect("witness with oracle");
        cache_b.commit_quoted_with_touched(
            "e-oracle".to_string(),
            b256(4),
            U256::from(10u64),
            U256::from(20u64),
            Some(wit_oracle),
            vec![oracle, addr(1)],
        );
        let hit_o = cache_b
            .lookup(
                &store,
                "e-oracle",
                b256(77),
                &diff,
                FeeRecipientSpec::DefaultCoinbase,
            )
            .expect("oracle witness hit");
        assert!(hit_o.is_witness_hit);
        assert_eq!(hit_o.touched_accounts, vec![addr(1), oracle]);

        // P0-09: publish_overlay_guarded rejects stale witness token & failing live validator
        let pre_tok = store.current_witness_epoch("bombora");
        let _ = store.clear_overlay(Some("bombora"));
        let stale_ov = PropAmmPublishedOverlay {
            stream_name: "bombora".to_string(),
            connection_epoch: 1,
            snapshot_seq: 1,
            head_number: 100,
            head_hash: b256(0xaa),
            target_block: 101,
            target_slot: None,
            graph_generation: 1,
            fee_recipient: FeeRecipientSpec::DefaultCoinbase,
            has_trusted_metadata: true,
            state_diff_digest: b256(0xbb),
            merged_state_diff: CanonicalStateDiff::default(),
            quotes: vec![PropAmmOverlayQuote {
                edge_id: "e1".to_string(),
                amount_in: U256::from(1u64),
                amount_out: U256::from(2u64),
            }],
            disabled_edge_ids: BTreeSet::new(),
            published_at_ms: 1_000,
            earliest_expires_at_ms: 5_000,
            venue_expires_at_ms: BTreeMap::new(),
            venue_input_digests: BTreeMap::new(),
            venue_keys_by_edge_id: BTreeMap::new(),
            active_venue_count: 1,
            execution_epoch: 1,
            pinned_venue_versions: BTreeMap::new(),
            shared_state_versions: BTreeMap::new(),
        };
        assert_eq!(
            store.publish_overlay_guarded(
                PropAmmPublishInput {
                    resp_ok: true,
                    overlay: stale_ov.clone(),
                },
                Some(pre_tok),
                || true,
            ),
            PublishOverlayOutcome::RejectedNotOk
        );
        let cur_tok = store.current_witness_epoch("bombora");
        assert_eq!(
            store.publish_overlay_guarded(
                PropAmmPublishInput {
                    resp_ok: true,
                    overlay: stale_ov,
                },
                Some(cur_tok),
                || false,
            ),
            PublishOverlayOutcome::RejectedNotOk
        );

        // Global clear_overlay(None) invalidates BOTH bombora AND titan-eu witness caches atomically!
        store.clear_overlay(None);
        assert!(cache_a
            .lookup(
                &store,
                "e1",
                b256(99),
                &diff,
                FeeRecipientSpec::DefaultCoinbase
            )
            .is_none());
        assert!(cache_b
            .lookup(
                &store,
                "e2",
                b256(3),
                &diff,
                FeeRecipientSpec::DefaultCoinbase
            )
            .is_none());
    }

    #[test]
    fn c11_address_grouped_slot_witness_exact_parity_and_p0_01_strict_fee_recipient() {
        fn brute_force_matches(
            w: &SlotReadWitness,
            diff: &CanonicalStateDiff,
            fee_recipient: FeeRecipientSpec,
        ) -> bool {
            if w.slots.is_empty() || w.slots.len() != w.values.len() {
                return false;
            }
            if w.fee_recipient != fee_recipient {
                return false;
            }
            for &acct in &w.touched_accounts {
                if diff.has_non_storage_override(acct) {
                    return false;
                }
            }
            for (&(addr, slot), &expected) in w.slots.iter().zip(w.values.iter()) {
                if diff.has_non_storage_override(addr) {
                    return false;
                }
                if diff.read_slot(addr, slot) != expected {
                    return false;
                }
            }
            true
        }

        let base_a = addr(0x10);
        let base_b = addr(0x20);
        let oracle = addr(0x30);
        let touched_only = addr(0x40);
        let fee_a = FeeRecipientSpec::Address(addr(0xa1));
        let fee_b = FeeRecipientSpec::Address(addr(0xb2));

        // Build base diff where `oracle` has 2 overridden slots and `base_a`/`base_b` are pure Chain.
        let mut init_diff = CanonicalStateDiff::default();
        let oracle_ov = init_diff.accounts.entry(oracle).or_default();
        oracle_ov.slots.insert(b256(1), b256(0xaa));
        oracle_ov.slots.insert(b256(2), b256(0xbb));

        // Interleave addresses + duplicates to verify grouping preserves exact deduplicated semantics.
        let raw_slots = vec![
            (base_a, b256(10)),
            (oracle, b256(1)),
            (base_a, b256(11)),
            (base_b, b256(20)),
            (oracle, b256(2)),
            (oracle, b256(3)), // Chain slot on same addr as Override slots -> all_chain == false
            (base_a, b256(10)), // duplicate
        ];
        let witness =
            build_slot_read_witness(&raw_slots, &init_diff, fee_a, &[base_a, oracle, touched_only])
                .expect("non-empty witness");

        assert_eq!(witness.slots.len(), 6);
        assert_eq!(witness.addr_groups().len(), 3);
        let grp_a = witness
            .addr_groups()
            .iter()
            .find(|g| g.address == base_a)
            .unwrap();
        let grp_b = witness
            .addr_groups()
            .iter()
            .find(|g| g.address == base_b)
            .unwrap();
        let grp_o = witness
            .addr_groups()
            .iter()
            .find(|g| g.address == oracle)
            .unwrap();
        assert!(grp_a.all_chain);
        assert!(grp_b.all_chain);
        assert!(!grp_o.all_chain);

        // Exhaustively compare grouped matcher vs brute-force across diverse candidate diffs + fee recipients:
        let mut diffs: Vec<CanonicalStateDiff> = Vec::new();
        // 0. Identical diff
        diffs.push(init_diff.clone());
        // 1. Empty diff (oracle Override slots now missing -> MUST fail!)
        diffs.push(CanonicalStateDiff::default());
        // 2. Unrelated address mutated -> MUST still match!
        {
            let mut d = init_diff.clone();
            d.accounts
                .entry(addr(0x99))
                .or_default()
                .slots
                .insert(b256(77), b256(88));
            diffs.push(d);
        }
        // 3. `base_a` added to diff with unrelated slot -> MUST still match!
        {
            let mut d = init_diff.clone();
            d.accounts
                .entry(base_a)
                .or_default()
                .slots
                .insert(b256(99), b256(1));
            diffs.push(d);
        }
        // 4. `base_a` added to diff mutating witnessed Chain slot 11 -> MUST fail!
        {
            let mut d = init_diff.clone();
            d.accounts
                .entry(base_a)
                .or_default()
                .slots
                .insert(b256(11), b256(1));
            diffs.push(d);
        }
        // 5. `oracle` mutating witnessed Chain slot 3 -> MUST fail!
        {
            let mut d = init_diff.clone();
            d.accounts
                .entry(oracle)
                .or_default()
                .slots
                .insert(b256(3), b256(1));
            diffs.push(d);
        }
        // 6. `oracle` changing slot 2 value -> MUST fail!
        {
            let mut d = init_diff.clone();
            d.accounts
                .entry(oracle)
                .or_default()
                .slots
                .insert(b256(2), b256(0xcc));
            diffs.push(d);
        }
        // 7. `base_b` (present in slots, OMITTED from touched_accounts!) gets balance/state_clear override -> MUST fail!
        {
            let mut d = init_diff.clone();
            d.accounts.entry(base_b).or_default().balance = Some(U256::from(1u64));
            diffs.push(d);
        }
        {
            let mut d = init_diff.clone();
            d.accounts.entry(base_b).or_default().state_clear = true;
            diffs.push(d);
        }
        // 8. `touched_only` (present in touched_accounts, OMITTED from slots!) gets nonce override -> MUST fail!
        {
            let mut d = init_diff.clone();
            d.accounts.entry(touched_only).or_default().nonce = Some(9);
            diffs.push(d);
        }
        // 9. Unrelated address gets balance override (so `diff_has_any_non_storage_override == true`),
        //    but witnessed/touched addrs are untouched -> MUST still match!
        {
            let mut d = init_diff.clone();
            d.accounts.entry(addr(0x77)).or_default().balance = Some(U256::from(5u64));
            diffs.push(d);
        }
        // 10. `base_a` present in diff with empty slots + no non-storage overrides -> MUST still match!
        {
            let mut d = init_diff.clone();
            d.accounts.entry(base_a).or_default();
            diffs.push(d);
        }

        for (i, d) in diffs.iter().enumerate() {
            for &fee in &[
                fee_a,
                fee_b,
                FeeRecipientSpec::DefaultCoinbase,
                FeeRecipientSpec::Disabled,
            ] {
                let got = witness_matches_state_diff(&witness, d, fee);
                let expected = brute_force_matches(&witness, d, fee);
                assert_eq!(
                    got, expected,
                    "grouped witness mismatch on diff #{i}, fee={fee:?}"
                );
                if fee != fee_a {
                    assert!(
                        !got,
                        "P0-01 VIOLATION: witness MUST NOT match mismatched fee_recipient {fee:?}"
                    );
                }
            }
        }

        // Pure all-chain witness against completely empty diff MUST match for exact fee_recipient only.
        let chain_only = build_slot_read_witness(
            &[(base_a, b256(1)), (base_b, b256(2))],
            &CanonicalStateDiff::default(),
            fee_a,
            &[base_a, base_b],
        )
        .unwrap();
        assert!(witness_matches_state_diff(
            &chain_only,
            &CanonicalStateDiff::default(),
            fee_a
        ));
        assert!(!witness_matches_state_diff(
            &chain_only,
            &CanonicalStateDiff::default(),
            fee_b
        ));
    }

    #[test]
    fn c12_0_witness_cache_monotone_scope_no_regression() {
        let store = NativePropAmmOverlayStore::new();
        let mut cache = NativeWitnessQuoteCache::new("bombora");
        let scope_old = b256(0x11);
        let scope_new = b256(0x22);
        let scope_next = b256(0x33);

        // 1. Block N (epoch_old): initialize and populate an entry.
        let epoch_old = store.current_witness_epoch("bombora");
        assert!(cache.sync_scope_if_current(&store, scope_old, epoch_old));
        assert_eq!(cache.epoch_token(), Some(epoch_old));
        assert_eq!(cache.scope_digest(), Some(scope_old));
        cache.commit_quoted(
            "edge-old".to_string(),
            b256(0x01),
            U256::from(100u64),
            U256::from(200u64),
            None,
        );
        assert_eq!(cache.len(), 1);

        // 2. Advance to Block N+1 (`clear_overlay(None)` bumps global epoch -> strictly newer).
        let _ = store.clear_overlay(None);
        let epoch_new = store.current_witness_epoch("bombora");
        assert!(epoch_new > epoch_old);
        assert!(cache.sync_scope_if_current(&store, scope_new, epoch_new));
        assert_eq!(cache.len(), 0);
        assert_eq!(cache.epoch_token(), Some(epoch_new));
        assert_eq!(cache.scope_digest(), Some(scope_new));

        let mut diff = CanonicalStateDiff::default();
        diff.accounts
            .entry(addr(0x10))
            .or_default()
            .slots
            .insert(b256(1), b256(0xaa));
        let wit_new = build_slot_read_witness(
            &[(addr(0x10), b256(1))],
            &diff,
            FeeRecipientSpec::DefaultCoinbase,
            &[addr(0x10)],
        )
        .expect("witness");
        cache.commit_quoted(
            "edge-new".to_string(),
            b256(0x02),
            U256::from(500u64),
            U256::from(900u64),
            Some(wit_new),
        );
        assert_eq!(cache.len(), 1);
        let inv_after_new = cache.invalidations();

        // 3. Late stale Block N batch calling `sync_scope_if_current` with `epoch_old`:
        //    MUST return `false` and MUST NOT wipe Block N+1's cached entries!
        assert!(
            !cache.sync_scope_if_current(&store, scope_old, epoch_old),
            "stale epoch_old must be rejected by sync_scope_if_current"
        );
        assert_eq!(cache.len(), 1);
        assert_eq!(cache.invalidations(), inv_after_new);
        assert_eq!(cache.epoch_token(), Some(epoch_new));
        assert_eq!(cache.scope_digest(), Some(scope_new));
        let hit_after_stale_if_current = cache
            .lookup(
                &store,
                "edge-new",
                b256(0x99),
                &diff,
                FeeRecipientSpec::DefaultCoinbase,
            )
            .expect("Block N+1 cached entry must survive stale sync_scope_if_current");
        assert_eq!(
            hit_after_stale_if_current.status,
            WitnessCachedEdgeStatus::Quoted {
                amount_in: U256::from(500u64),
                amount_out: U256::from(900u64),
            }
        );

        // 4. Late stale batch against an older epoch store (`current_token < cache.epoch_token`)
        //    calling EITHER `sync_scope` OR `sync_scope_if_current`: MUST NOT regress or wipe!
        let stale_store = NativePropAmmOverlayStore::new();
        let stale_tok = stale_store.current_witness_epoch("bombora");
        assert!(stale_tok < epoch_new);
        cache.sync_scope(&stale_store, scope_old);
        assert!(
            !cache.sync_scope_if_current(&stale_store, scope_old, stale_tok),
            "sync_scope_if_current must refuse epoch regression even when stale_store matches stale_tok"
        );
        assert_eq!(cache.len(), 1);
        assert_eq!(cache.invalidations(), inv_after_new);
        assert_eq!(cache.epoch_token(), Some(epoch_new));
        assert_eq!(cache.scope_digest(), Some(scope_new));
        assert!(cache
            .lookup(
                &store,
                "edge-new",
                b256(0x99),
                &diff,
                FeeRecipientSpec::DefaultCoinbase,
            )
            .is_some());

        // 5. Genuine forward epoch advance (`clear_overlay(Some("bombora"))`) clears and advances cleanly.
        let _ = store.clear_overlay(Some("bombora"));
        let epoch_next = store.current_witness_epoch("bombora");
        assert!(epoch_next > epoch_new);
        assert!(cache.sync_scope_if_current(&store, scope_next, epoch_next));
        assert_eq!(cache.len(), 0);
        assert_eq!(cache.invalidations(), inv_after_new + 1);
        assert_eq!(cache.epoch_token(), Some(epoch_next));
        assert_eq!(cache.scope_digest(), Some(scope_next));
    }
}
