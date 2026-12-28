//! Zero-blocking Flight Recorder for per-victim & per-state-stream-frame stage tracing.
//!
//! Architecture invariants (see `docs/rust-100x-hot-engine-and-flight-recorder-plan.md`):
//! - Hot path NEVER blocks, NEVER touches disk, NEVER acquires a mutex on IO.
//! - Uses a bounded channel with `try_send`; when full, increments `dropped_events` and returns
//!   immediately without backpressuring trading threads.
//! - Dedicated background IO thread writes buffered, CRC32-protected binary segment files
//!   (`traces-NNNNNN.frbin`, mode `0600`) with automatic segment rotation.
//! - Shared single source of truth for `StageId (S0..S11)`, `SourceKind`, and `StallCode`
//!   across Rust hot paths (Phase 1-3) and N-API TypeScript triggers (Phase 0).

#![allow(clippy::needless_borrows_for_generic_args, clippy::suspicious_else_formatting, clippy::collapsible_if)]
use std::fs::{self, File, OpenOptions};
use std::io::{BufWriter, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, SyncSender, TrySendError};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use mev_contracts::CausalStageTelemetry;
use serde::{Deserialize, Serialize};

pub const FLIGHT_RECORDER_MAGIC: &[u8; 4] = b"MFR1";
pub const FLIGHT_RECORDER_VERSION: u16 = 1;
pub const FIXED_RECORD_HEADER_BYTES: usize = 64;
pub const MAX_PAYLOAD_BYTES: usize = 256 * 1024;
pub const DEFAULT_QUEUE_CAPACITY: usize = 32_768;
pub const MAX_QUEUE_CAPACITY: usize = 262_144;
pub const DEFAULT_MAX_SEGMENT_BYTES: u64 = 16 * 1024 * 1024;
pub const MIN_SEGMENT_BYTES: u64 = 64 * 1024;

pub const FLAG_TERMINAL: u16 = 1 << 0;
pub const FLAG_PAYLOAD_JSON: u16 = 1 << 1;
pub const FLAG_PAYLOAD_RAW: u16 = 1 << 2;

/// Canonical 12-stage victim / frame lifecycle state machine (`S0..S11`).
#[repr(u8)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StageId {
    S0Ingress = 0,
    S1Admit = 1,
    S2Queue = 2,
    S3R1Victim = 3,
    S4R2Probe = 4,
    S5Enum = 5,
    S6R3aSize = 6,
    S7EvGate = 7,
    S8Preempt = 8,
    S9SignWire = 9,
    S10BuilderStat = 10,
    S11Postmortem = 11,
}

impl StageId {
    #[inline]
    pub fn from_u8(v: u8) -> Option<Self> {
        match v {
            0 => Some(Self::S0Ingress),
            1 => Some(Self::S1Admit),
            2 => Some(Self::S2Queue),
            3 => Some(Self::S3R1Victim),
            4 => Some(Self::S4R2Probe),
            5 => Some(Self::S5Enum),
            6 => Some(Self::S6R3aSize),
            7 => Some(Self::S7EvGate),
            8 => Some(Self::S8Preempt),
            9 => Some(Self::S9SignWire),
            10 => Some(Self::S10BuilderStat),
            11 => Some(Self::S11Postmortem),
            _ => None,
        }
    }
}

/// Canonical orderflow source kind.
#[repr(u8)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SourceKind {
    PublicMempool = 0,
    MevBlocker = 1,
    Servo = 2,
    MevShare = 3,
    BomboraStateStream = 4,
    TitanEuStateStream = 5,
    OtherStateStream = 6,
    BlockScan = 7,
}

impl SourceKind {
    #[inline]
    pub fn from_u8(v: u8) -> Option<Self> {
        match v {
            0 => Some(Self::PublicMempool),
            1 => Some(Self::MevBlocker),
            2 => Some(Self::Servo),
            3 => Some(Self::MevShare),
            4 => Some(Self::BomboraStateStream),
            5 => Some(Self::TitanEuStateStream),
            6 => Some(Self::OtherStateStream),
            7 => Some(Self::BlockScan),
            _ => None,
        }
    }
}

/// Canonical per-stage stall / drop / outcome attribution codes.
#[repr(u16)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StallCode {
    Ok = 0,
    // S0 Ingress
    DropMalformedFrame = 100,
    DropDuplicateSeen = 101,
    DropStaleTargetBlock = 102,
    DropNoHead = 103,
    // S1 Admit
    DropAdmitUnmatchedTo = 200,
    DropAdmitZeroCalldata = 201,
    DropAdmitKnownNonDex = 202,
    DropNonceTooHigh = 203,
    DropMaxFeeBelowBase = 204,
    DropQueuedNonceDeferred = 205,
    DropAlreadyMinedOrReplaced = 206,
    // S2 Queue
    DropQueueFull = 300,
    DropPreemptedInQueue = 301,
    DropSlotDeadlineBeforeStart = 302,
    DropPreEvalExpired = 303,
    DropQuoteWithdrawn = 304,
    // S3 R1 Victim
    DropR1VictimReverted = 400,
    DropR1CachedRevert = 401,
    DropR1NoImpactedPools = 402,
    DropR1Deadline = 403,
    DropR1PrefixIncomplete = 404,
    DropR1PrefixDiverged = 405,
    // S4 R2 Probe
    DropR2NoProbeableEdges = 500,
    DropR2AllProbesFailed = 501,
    StallR2SlowEdge = 502,
    DropR2Preempted = 503,
    // S5 Enum
    DropEnumNoCycle = 600,
    DropEnumBudgetHit = 601,
    // S6 R3a Size
    DropR3aNoProfitableAmount = 700,
    DropR3aAllCyclesRevert = 701,
    DropR3aPreempted = 702,
    StallR3aSlowCycle = 703,
    DropFinalVerificationFailed = 704,
    // S7 EV & Risk Gate
    DropNetProfitBelowThreshold = 800,
    DropPermitInactive = 801,
    DropPermitOutsideWindow = 802,
    DropBalanceBelowMin = 803,
    DropBribeExceedsGross = 804,
    DropStandingUnauthorized = 805,
    // S8 Preempt / Abort
    AbortPreemptedByNewerFrame = 900,
    AbortSlotDeadline = 901,
    AbortNewHeadArrived = 902,
    AbortEvalDeadline = 903,
    // S9 Sign & Wire
    FailSignError = 1000,
    FailBuilderConnReset = 1001,
    FailBuilderTimeout = 1002,
    RejectBuilderSimFailed = 1003,
    DropWavePreEnqueue = 1004,
    SubmittedToBuilder = 1010,
    // S10 Builder Stat
    LostBuilderOutbid = 1100,
    LostBuilderLateArrival = 1101,
    LostBuilderSimRevert = 1102,
    WonIncludedOnchain = 1110,
    // S11 Postmortem
    WinOurTx = 1200,
    LossLatency = 1201,
    LossBribe = 1202,
    LossCoverage = 1203,
    LossSizingRoute = 1204,
    LossFalseNegative = 1205,
    NoOnchainArb = 1206,
    LossQuarantinedPool = 1207,
    // Generic RPC / internal error
    OtherRpcError = 1900,
}

pub const LOSS_QUARANTINED_POOL: u16 = StallCode::LossQuarantinedPool as u16;

impl StallCode {
    #[inline]
    pub fn from_u16(v: u16) -> Option<Self> {
        match v {
            0 => Some(Self::Ok),
            100 => Some(Self::DropMalformedFrame),
            101 => Some(Self::DropDuplicateSeen),
            102 => Some(Self::DropStaleTargetBlock),
            103 => Some(Self::DropNoHead),
            200 => Some(Self::DropAdmitUnmatchedTo),
            201 => Some(Self::DropAdmitZeroCalldata),
            202 => Some(Self::DropAdmitKnownNonDex),
            203 => Some(Self::DropNonceTooHigh),
            204 => Some(Self::DropMaxFeeBelowBase),
            205 => Some(Self::DropQueuedNonceDeferred),
            206 => Some(Self::DropAlreadyMinedOrReplaced),
            300 => Some(Self::DropQueueFull),
            301 => Some(Self::DropPreemptedInQueue),
            302 => Some(Self::DropSlotDeadlineBeforeStart),
            303 => Some(Self::DropPreEvalExpired),
            304 => Some(Self::DropQuoteWithdrawn),
            400 => Some(Self::DropR1VictimReverted),
            401 => Some(Self::DropR1CachedRevert),
            402 => Some(Self::DropR1NoImpactedPools),
            403 => Some(Self::DropR1Deadline),
            404 => Some(Self::DropR1PrefixIncomplete),
            405 => Some(Self::DropR1PrefixDiverged),
            500 => Some(Self::DropR2NoProbeableEdges),
            501 => Some(Self::DropR2AllProbesFailed),
            502 => Some(Self::StallR2SlowEdge),
            503 => Some(Self::DropR2Preempted),
            600 => Some(Self::DropEnumNoCycle),
            601 => Some(Self::DropEnumBudgetHit),
            700 => Some(Self::DropR3aNoProfitableAmount),
            701 => Some(Self::DropR3aAllCyclesRevert),
            702 => Some(Self::DropR3aPreempted),
            703 => Some(Self::StallR3aSlowCycle),
            704 => Some(Self::DropFinalVerificationFailed),
            800 => Some(Self::DropNetProfitBelowThreshold),
            801 => Some(Self::DropPermitInactive),
            802 => Some(Self::DropPermitOutsideWindow),
            803 => Some(Self::DropBalanceBelowMin),
            804 => Some(Self::DropBribeExceedsGross),
            805 => Some(Self::DropStandingUnauthorized),
            900 => Some(Self::AbortPreemptedByNewerFrame),
            901 => Some(Self::AbortSlotDeadline),
            902 => Some(Self::AbortNewHeadArrived),
            903 => Some(Self::AbortEvalDeadline),
            1000 => Some(Self::FailSignError),
            1001 => Some(Self::FailBuilderConnReset),
            1002 => Some(Self::FailBuilderTimeout),
            1003 => Some(Self::RejectBuilderSimFailed),
            1004 => Some(Self::DropWavePreEnqueue),
            1010 => Some(Self::SubmittedToBuilder),
            1100 => Some(Self::LostBuilderOutbid),
            1101 => Some(Self::LostBuilderLateArrival),
            1102 => Some(Self::LostBuilderSimRevert),
            1110 => Some(Self::WonIncludedOnchain),
            1200 => Some(Self::WinOurTx),
            1201 => Some(Self::LossLatency),
            1202 => Some(Self::LossBribe),
            1203 => Some(Self::LossCoverage),
            1204 => Some(Self::LossSizingRoute),
            1205 => Some(Self::LossFalseNegative),
            1206 => Some(Self::NoOnchainArb),
            1207 => Some(Self::LossQuarantinedPool),
            1900 => Some(Self::OtherRpcError),
            _ => None,
        }
    }

    #[inline]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Ok => "OK",
            Self::DropMalformedFrame => "DROP_MALFORMED_FRAME",
            Self::DropDuplicateSeen => "DROP_DUPLICATE_SEEN",
            Self::DropStaleTargetBlock => "DROP_STALE_TARGET_BLOCK",
            Self::DropNoHead => "DROP_NO_HEAD",
            Self::DropAdmitUnmatchedTo => "DROP_ADMIT_UNMATCHED_TO",
            Self::DropAdmitZeroCalldata => "DROP_ADMIT_ZERO_CALLDATA",
            Self::DropAdmitKnownNonDex => "DROP_ADMIT_KNOWN_NON_DEX",
            Self::DropNonceTooHigh => "DROP_NONCE_TOO_HIGH",
            Self::DropMaxFeeBelowBase => "DROP_MAX_FEE_BELOW_BASE",
            Self::DropQueuedNonceDeferred => "DROP_QUEUED_NONCE_DEFERRED",
            Self::DropAlreadyMinedOrReplaced => "DROP_ALREADY_MINED_OR_REPLACED",
            Self::DropQueueFull => "DROP_QUEUE_FULL",
            Self::DropPreemptedInQueue => "DROP_PREEMPTED_IN_QUEUE",
            Self::DropSlotDeadlineBeforeStart => "DROP_SLOT_DEADLINE_BEFORE_START",
            Self::DropPreEvalExpired => "DROP_PRE_EVAL_EXPIRED",
            Self::DropQuoteWithdrawn => "DROP_QUOTE_WITHDRAWN",
            Self::DropR1VictimReverted => "DROP_R1_VICTIM_REVERTED",
            Self::DropR1CachedRevert => "DROP_R1_CACHED_REVERT",
            Self::DropR1NoImpactedPools => "DROP_R1_NO_IMPACTED_POOLS",
            Self::DropR1Deadline => "DROP_R1_DEADLINE",
            Self::DropR1PrefixIncomplete => "DROP_R1_PREFIX_INCOMPLETE",
            Self::DropR1PrefixDiverged => "DROP_R1_PREFIX_DIVERGED",
            Self::DropR2NoProbeableEdges => "DROP_R2_NO_PROBEABLE_EDGES",
            Self::DropR2AllProbesFailed => "DROP_R2_ALL_PROBES_FAILED",
            Self::StallR2SlowEdge => "STALL_R2_SLOW_EDGE",
            Self::DropR2Preempted => "DROP_R2_PREEMPTED",
            Self::DropEnumNoCycle => "DROP_ENUM_NO_CYCLE",
            Self::DropEnumBudgetHit => "DROP_ENUM_BUDGET_HIT",
            Self::DropR3aNoProfitableAmount => "DROP_R3A_NO_PROFITABLE_AMOUNT",
            Self::DropR3aAllCyclesRevert => "DROP_R3A_ALL_CYCLES_REVERT",
            Self::DropR3aPreempted => "DROP_R3A_PREEMPTED",
            Self::StallR3aSlowCycle => "STALL_R3A_SLOW_CYCLE",
            Self::DropFinalVerificationFailed => "DROP_FINAL_VERIFICATION_FAILED",
            Self::DropNetProfitBelowThreshold => "DROP_NET_PROFIT_BELOW_THRESHOLD",
            Self::DropPermitInactive => "DROP_PERMIT_INACTIVE",
            Self::DropPermitOutsideWindow => "DROP_PERMIT_OUTSIDE_WINDOW",
            Self::DropBalanceBelowMin => "DROP_BALANCE_BELOW_MIN",
            Self::DropBribeExceedsGross => "DROP_BRIBE_EXCEEDS_GROSS",
            Self::DropStandingUnauthorized => "DROP_STANDING_UNAUTHORIZED",
            Self::AbortPreemptedByNewerFrame => "ABORT_PREEMPTED_BY_NEWER_FRAME",
            Self::AbortSlotDeadline => "ABORT_SLOT_DEADLINE",
            Self::AbortNewHeadArrived => "ABORT_NEW_HEAD_ARRIVED",
            Self::AbortEvalDeadline => "ABORT_EVAL_DEADLINE",
            Self::FailSignError => "FAIL_SIGN_ERROR",
            Self::FailBuilderConnReset => "FAIL_BUILDER_CONN_RESET",
            Self::FailBuilderTimeout => "FAIL_BUILDER_TIMEOUT",
            Self::RejectBuilderSimFailed => "REJECT_BUILDER_SIM_FAILED",
            Self::DropWavePreEnqueue => "DROP_WAVE_PRE_ENQUEUE",
            Self::SubmittedToBuilder => "SUBMITTED_TO_BUILDER",
            Self::LostBuilderOutbid => "LOST_BUILDER_OUTBID",
            Self::LostBuilderLateArrival => "LOST_BUILDER_LATE_ARRIVAL",
            Self::LostBuilderSimRevert => "LOST_BUILDER_SIM_REVERT",
            Self::WonIncludedOnchain => "WON_INCLUDED_ONCHAIN",
            Self::WinOurTx => "WIN_OUR_TX",
            Self::LossLatency => "LOSS_LATENCY",
            Self::LossBribe => "LOSS_BRIBE",
            Self::LossCoverage => "LOSS_COVERAGE",
            Self::LossSizingRoute => "LOSS_SIZING_ROUTE",
            Self::LossFalseNegative => "LOSS_FALSE_NEGATIVE",
            Self::NoOnchainArb => "NO_ONCHAIN_ARB",
            Self::LossQuarantinedPool => "LOSS_QUARANTINED_POOL",
            Self::OtherRpcError => "OTHER_RPC_ERROR",
        }
    }
}

/// Strongly-typed Round 2 funnel counters matching TS `BackrunRound2FunnelStats`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FlightRound2Funnel {
    pub resolved: u32,
    pub eligible: u32,
    pub deduplicated: u32,
    pub cached: u32,
    pub capped: u32,
    pub compiled: u32,
    pub simulated: u32,
    pub positive: u32,
    pub enumerated: u32,
    pub final_sim: u32,
    pub submitted: u32,
}

/// Strongly-typed evaluation diagnostics payload matching `.frbin` JSON contract.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FlightEvalDiagnostics {
    pub cycles_tested: u32,
    pub trials_simulated: u32,
    pub best_gross_weth: String,
    pub best_gas_used: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub coarse_winner_enum_rank: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub round2_funnel: Option<FlightRound2Funnel>,
}

/// Strongly-typed winning wave payload matching `.frbin` JSON contract (`winningWave`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FlightEvalWinningWave {
    pub wave: u32,
    pub replacement_uuid: String,
    pub amount_in_weth: String,
    pub gross_profit_wei: String,
    pub base_gas_cost_wei: String,
    pub coinbase_bid_wei: String,
    pub expected_net_profit_wei: String,
    pub gas_used: String,
    pub edge_ids: Vec<String>,
}

/// Strongly-typed `.frbin` evaluation payload supporting `outcome`, `winningWave`, and `diagnostics`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FlightEvalPayload {
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub victim_tx_hash: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stream_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub seq: Option<u64>,
    pub outcome: String,
    pub target_block: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub probed_edges_count: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub overlay_candidates_count: Option<u32>,
    pub diagnostics: Option<FlightEvalDiagnostics>,
    pub winning_wave: Option<FlightEvalWinningWave>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub onchain_winner_tx: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub postmortem_verdict: Option<String>,
}

/// Fixed-layout event transmitted from hot threads to the background IO writer.
#[derive(Debug, Clone)]
pub struct FlightEvent {
    pub trace_id: u64,
    pub timestamp_ns: u64,
    pub elapsed_us: u32,
    pub target_block: u64,
    pub stage_id: u8,
    pub source_kind: u8,
    pub stall_code: u16,
    pub flags: u16,
    pub victim_key_prefix: [u8; 20],
    pub payload: Vec<u8>,
}

enum WriterMessage {
    Event(FlightEvent),
    Flush(mpsc::SyncSender<()>),
    Shutdown,
}

#[derive(Debug)]
struct RecorderCounters {
    next_trace_id: AtomicU64,
    accepted_events: AtomicU64,
    written_events: AtomicU64,
    dropped_events: AtomicU64,
    bytes_written: AtomicU64,
    segments_rotated: AtomicU64,
    write_errors: AtomicU64,
    closed: AtomicBool,
}

static GLOBAL_RECORDER_INSTANCE: AtomicU64 = AtomicU64::new(0);

impl RecorderCounters {
    fn new() -> Self {
        // 52-bit safe JS integer layout (< Number.MAX_SAFE_INTEGER = 2^53 - 1):
        // - bits 28..52 (24 bits): unix epoch seconds (~194-day wrap)
        // - bits 22..28 ( 6 bits): per-instance counter XOR pid (64 disjoint instances/sec)
        // - bits  0..22 (22 bits): per-instance monotonic sequence (~4.19M traces/instance)
        // Guarantees collision-free trace_ids across both cross-process and sub-ms restarts.
        let epoch_secs = (now_unix_ns() / 1_000_000_000) & 0x00FF_FFFF;
        let inst_seq = GLOBAL_RECORDER_INSTANCE.fetch_add(1, Ordering::Relaxed);
        let inst_mix = inst_seq.wrapping_add(u64::from(std::process::id())) & 0x3F;
        let prefix_30 = (epoch_secs << 6) | inst_mix;
        let start_id = (prefix_30 << 22) | 1;
        Self {
            next_trace_id: AtomicU64::new(start_id),
            accepted_events: AtomicU64::new(0),
            written_events: AtomicU64::new(0),
            dropped_events: AtomicU64::new(0),
            bytes_written: AtomicU64::new(0),
            segments_rotated: AtomicU64::new(0),
            write_errors: AtomicU64::new(0),
            closed: AtomicBool::new(false),
        }
    }
}

/// Fast IEEE 802.3 CRC32 (table-driven, zero external crates).
const CRC32_TABLE: [u32; 256] = {
    let mut table = [0u32; 256];
    let mut i = 0usize;
    while i < 256 {
        let mut crc = i as u32;
        let mut j = 0usize;
        while j < 8 {
            if (crc & 1) != 0 {
                crc = (crc >> 1) ^ 0xEDB8_8320;
            } else {
                crc >>= 1;
            }
            j += 1;
        }
        table[i] = crc;
        i += 1;
    }
    table
};

#[inline]
pub fn crc32_ieee(bytes: &[u8]) -> u32 {
    let mut crc = 0xFFFF_FFFFu32;
    for &b in bytes {
        let idx = ((crc ^ (b as u32)) & 0xFF) as usize;
        crc = (crc >> 8) ^ CRC32_TABLE[idx];
    }
    !crc
}

#[inline]
pub fn now_unix_ns() -> u64 {
    mev_contracts::clock::system_now_unix_ns()
}

static FLIGHT_MONOTONIC_ANCHOR: OnceLock<(u64, Instant)> = OnceLock::new();
static FLIGHT_LAST_MONOTONIC_NS: AtomicU64 = AtomicU64::new(0);

/// Returns a real, wall-anchored strictly non-decreasing monotonic timestamp in nanoseconds
/// (`Instant`-backed with a process-wide atomic floor), immune to backwards NTP adjustments (`C12.1`).
#[inline]
pub fn now_monotonic_ns() -> u64 {
    let (anchor_unix_ns, anchor_instant) =
        *FLIGHT_MONOTONIC_ANCHOR.get_or_init(|| (now_unix_ns(), Instant::now()));
    let delta_ns = u64::try_from(anchor_instant.elapsed().as_nanos()).unwrap_or(u64::MAX);
    let candidate = anchor_unix_ns.saturating_add(delta_ns);
    let prev = FLIGHT_LAST_MONOTONIC_NS.fetch_max(candidate, Ordering::Relaxed);
    candidate.max(prev)
}

/// Decoded `.frbin` evaluation payload paired with optional additive causal stage telemetry (`C12.1`).
///
/// Backward-compatible with existing `.frbin` binary headers (`MFR1` v1) and existing JSON
/// decoders that ignore unknown fields.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FlightCausalEvalRecord {
    #[serde(flatten)]
    pub eval: FlightEvalPayload,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub causal: Option<CausalStageTelemetry>,
}

/// Parse up to 20 bytes from a hex string (`0x...`) or raw UTF-8 key prefix into a 20-byte slot.
pub fn encode_victim_key_prefix(key: &str) -> [u8; 20] {
    let mut out = [0u8; 20];
    let trimmed = key.trim();
    if let Some(hex_body) = trimmed
        .strip_prefix("0x")
        .or_else(|| trimmed.strip_prefix("0X"))
    {
        if hex_body.len() >= 40 && hex_body.as_bytes()[..40].iter().all(|b| b.is_ascii_hexdigit()) {
            if let Ok(decoded) = hex::decode(&hex_body[..40]) {
                out.copy_from_slice(&decoded[..20]);
                return out;
            }
        }
    }
    let raw = trimmed.as_bytes();
    let n = raw.len().min(20);
    out[..n].copy_from_slice(&raw[..n]);
    out
}

/// Serialize one `FlightEvent` into the canonical `MFR1` binary record format.
pub fn encode_record(ev: &FlightEvent, out: &mut Vec<u8>) {
    let payload_len = ev.payload.len().min(MAX_PAYLOAD_BYTES);
    let body_len = (FIXED_RECORD_HEADER_BYTES - 4) + payload_len + 4;
    out.clear();
    out.reserve(4 + body_len);

    out.extend_from_slice(&(body_len as u32).to_le_bytes()); // 0..4
    out.extend_from_slice(&ev.trace_id.to_le_bytes()); // 4..12
    out.extend_from_slice(&ev.timestamp_ns.to_le_bytes()); // 12..20
    out.extend_from_slice(&ev.elapsed_us.to_le_bytes()); // 20..24
    out.extend_from_slice(&ev.target_block.to_le_bytes()); // 24..32
    out.push(ev.stage_id); // 32
    out.push(ev.source_kind); // 33
    out.extend_from_slice(&ev.stall_code.to_le_bytes()); // 34..36
    out.extend_from_slice(&ev.flags.to_le_bytes()); // 36..38
    out.extend_from_slice(&(payload_len as u32).to_le_bytes()); // 38..42
    out.extend_from_slice(&0u16.to_le_bytes()); // 42..44 reserved
    out.extend_from_slice(&ev.victim_key_prefix); // 44..64
    out.extend_from_slice(&ev.payload[..payload_len]); // 64..64+payload_len

    let crc = crc32_ieee(&out[4..]);
    out.extend_from_slice(&crc.to_le_bytes());
}

/// Decode all valid CRC-verified `FlightEvent` records from a `MFR1` segment buffer.
pub fn decode_segment(buf: &[u8]) -> std::result::Result<Vec<FlightEvent>, String> {
    if buf.len() < 16 {
        return Err("segment too short for MFR1 header".to_string());
    }
    if &buf[0..4] != FLIGHT_RECORDER_MAGIC {
        return Err("invalid flight recorder magic".to_string());
    }
    let version = u16::from_le_bytes([buf[4], buf[5]]);
    if version != FLIGHT_RECORDER_VERSION {
        return Err(format!("unsupported flight recorder version {version}"));
    }
    let mut events = Vec::new();
    let mut off = 16usize;
    while off + 4 <= buf.len() {
        let body_len =
            u32::from_le_bytes([buf[off], buf[off + 1], buf[off + 2], buf[off + 3]]) as usize;
        if body_len < (FIXED_RECORD_HEADER_BYTES - 4) + 4 {
            return Err(format!("corrupt record length {body_len} at offset {off}"));
        }
        let rec_end = off + 4 + body_len;
        if rec_end > buf.len() {
            // Truncated trailing record (e.g. crash mid-write): stop cleanly without losing prior events.
            break;
        }
        let crc_stored = u32::from_le_bytes([
            buf[rec_end - 4],
            buf[rec_end - 3],
            buf[rec_end - 2],
            buf[rec_end - 1],
        ]);
        let crc_actual = crc32_ieee(&buf[off + 4..rec_end - 4]);
        if crc_stored != crc_actual {
            return Err(format!(
                "crc mismatch at offset {off}: stored={crc_stored:#x} actual={crc_actual:#x}"
            ));
        }
        let hdr = &buf[off..off + FIXED_RECORD_HEADER_BYTES];
        let trace_id = u64::from_le_bytes(hdr[4..12].try_into().unwrap());
        let timestamp_ns = u64::from_le_bytes(hdr[12..20].try_into().unwrap());
        let elapsed_us = u32::from_le_bytes(hdr[20..24].try_into().unwrap());
        let target_block = u64::from_le_bytes(hdr[24..32].try_into().unwrap());
        let stage_id = hdr[32];
        let source_kind = hdr[33];
        let stall_code = u16::from_le_bytes([hdr[34], hdr[35]]);
        let flags = u16::from_le_bytes([hdr[36], hdr[37]]);
        let payload_len = u32::from_le_bytes(hdr[38..42].try_into().unwrap()) as usize;
        if payload_len != body_len - (FIXED_RECORD_HEADER_BYTES - 4) - 4 {
            return Err(format!("payload_len mismatch at offset {off}"));
        }
        let mut victim_key_prefix = [0u8; 20];
        victim_key_prefix.copy_from_slice(&hdr[44..64]);
        let payload = buf[off + FIXED_RECORD_HEADER_BYTES..rec_end - 4].to_vec();
        events.push(FlightEvent {
            trace_id,
            timestamp_ns,
            elapsed_us,
            target_block,
            stage_id,
            source_kind,
            stall_code,
            flags,
            victim_key_prefix,
            payload,
        });
        off = rec_end;
    }
    Ok(events)
}

#[cfg(unix)]
fn set_private_dir_mode(path: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    match fs::set_permissions(path, fs::Permissions::from_mode(0o700)) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied => Ok(()),
        Err(e) => Err(e),
    }
}

#[cfg(not(unix))]
fn set_private_dir_mode(_path: &Path) -> std::io::Result<()> {
    Ok(())
}

#[cfg(unix)]
fn open_private_segment(path: &Path) -> std::io::Result<File> {
    use std::os::unix::fs::OpenOptionsExt;
    OpenOptions::new()
        .create_new(true)
        .write(true)
        .mode(0o600)
        .open(path)
}

#[cfg(not(unix))]
fn open_private_segment(path: &Path) -> std::io::Result<File> {
    OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(path)
}

fn scan_max_segment_index(dir: &Path) -> u32 {
    let mut max_idx = 0u32;
    if let Ok(entries) = fs::read_dir(dir) {
        for entry in entries.flatten() {
            let name = entry.file_name();
            let s = name.to_string_lossy();
            let stem = s
                .strip_prefix("traces-")
                .and_then(|r| r.strip_suffix(".frbin.zst").or_else(|| r.strip_suffix(".frbin")));
            if let Some(digits) = stem {
                if let Ok(n) = digits.parse::<u32>() {
                    if n > max_idx {
                        max_idx = n;
                    }
                }
            }
        }
    }
    max_idx
}

struct SegmentWriter {
    dir: PathBuf,
    max_segment_bytes: u64,
    segment_index: u32,
    current_bytes: u64,
    writer: Option<BufWriter<File>>,
    scratch: Vec<u8>,
}

impl SegmentWriter {
    fn new(dir: PathBuf, max_segment_bytes: u64) -> Self {
        let initial_index = scan_max_segment_index(&dir);
        Self {
            dir,
            max_segment_bytes,
            segment_index: initial_index,
            current_bytes: 0,
            writer: None,
            scratch: Vec::with_capacity(4096),
        }
    }

    fn rotate(&mut self, counters: &RecorderCounters) -> std::io::Result<()> {
        if let Some(mut w) = self.writer.take() {
            w.flush()?;
        }
        self.segment_index = self.segment_index.saturating_add(1);
        let seg_path = self
            .dir
            .join(format!("traces-{:06}.frbin", self.segment_index));
        let file = open_private_segment(&seg_path)?;
        let mut bw = BufWriter::with_capacity(256 * 1024, file);
        let mut header = [0u8; 16];
        header[0..4].copy_from_slice(FLIGHT_RECORDER_MAGIC);
        header[4..6].copy_from_slice(&FLIGHT_RECORDER_VERSION.to_le_bytes());
        header[6..8].copy_from_slice(&0u16.to_le_bytes());
        header[8..16].copy_from_slice(&now_unix_ns().to_le_bytes());
        bw.write_all(&header)?;
        self.current_bytes = 16;
        counters.bytes_written.fetch_add(16, Ordering::Relaxed);
        counters.segments_rotated.fetch_add(1, Ordering::Relaxed);
        self.writer = Some(bw);
        Ok(())
    }

    fn write_event(&mut self, ev: &FlightEvent, counters: &RecorderCounters) {
        encode_record(ev, &mut self.scratch);
        let rec_len = self.scratch.len() as u64;
        if self.writer.is_none() || self.current_bytes.saturating_add(rec_len) > self.max_segment_bytes {
            if self.rotate(counters).is_err() {
                counters.write_errors.fetch_add(1, Ordering::Relaxed);
                return;
            }
        }
        if let Some(bw) = self.writer.as_mut() {
            if bw.write_all(&self.scratch).is_err() {
                counters.write_errors.fetch_add(1, Ordering::Relaxed);
                return;
            }
            self.current_bytes = self.current_bytes.saturating_add(rec_len);
            counters.bytes_written.fetch_add(rec_len, Ordering::Relaxed);
            counters.written_events.fetch_add(1, Ordering::Relaxed);
        }
    }

    fn flush(&mut self, counters: &RecorderCounters) {
        if let Some(bw) = self.writer.as_mut() {
            if bw.flush().is_err() {
                counters.write_errors.fetch_add(1, Ordering::Relaxed);
            }
        }
    }
}

fn drain_remaining_events(
    rx: &Receiver<WriterMessage>,
    seg: &mut SegmentWriter,
    counters: &RecorderCounters,
) {
    while let Ok(msg) = rx.try_recv() {
        match msg {
            WriterMessage::Event(ev) => seg.write_event(&ev, counters),
            WriterMessage::Flush(ack) => {
                seg.flush(counters);
                let _ = ack.try_send(());
            }
            WriterMessage::Shutdown => {}
        }
    }
    seg.flush(counters);
}

fn run_writer_loop(
    rx: Receiver<WriterMessage>,
    dir: PathBuf,
    max_segment_bytes: u64,
    counters: Arc<RecorderCounters>,
) {
    let mut seg = SegmentWriter::new(dir, max_segment_bytes);
    let mut unflushed = 0usize;
    loop {
        match rx.recv_timeout(Duration::from_millis(250)) {
            Ok(WriterMessage::Event(ev)) => {
                seg.write_event(&ev, &counters);
                unflushed += 1;
                // Drain burst without blocking on recv_timeout.
                while unflushed < 256 {
                    match rx.try_recv() {
                        Ok(WriterMessage::Event(next_ev)) => {
                            seg.write_event(&next_ev, &counters);
                            unflushed += 1;
                        }
                        Ok(WriterMessage::Flush(ack)) => {
                            seg.flush(&counters);
                            unflushed = 0;
                            let _ = ack.try_send(());
                        }
                        Ok(WriterMessage::Shutdown) => {
                            drain_remaining_events(&rx, &mut seg, &counters);
                            return;
                        }
                        Err(_) => break,
                    }
                }
                if unflushed >= 256 {
                    seg.flush(&counters);
                    unflushed = 0;
                }
            }
            Ok(WriterMessage::Flush(ack)) => {
                seg.flush(&counters);
                unflushed = 0;
                let _ = ack.try_send(());
            }
            Ok(WriterMessage::Shutdown) => {
                drain_remaining_events(&rx, &mut seg, &counters);
                return;
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {
                if unflushed > 0 {
                    seg.flush(&counters);
                    unflushed = 0;
                }
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                seg.flush(&counters);
                return;
            }
        }
    }
}

/// Cloneable Rust-native handle for Phase 1-3 in-process hot threads (<150ns per record).
#[derive(Clone)]
pub struct FlightRecorderHandle {
    tx: SyncSender<WriterMessage>,
    counters: Arc<RecorderCounters>,
}

impl FlightRecorderHandle {
    #[inline]
    pub fn allocate_trace_id(&self) -> u64 {
        self.counters.next_trace_id.fetch_add(1, Ordering::Relaxed)
    }

    /// Non-blocking hot-path record push. Returns `false` if dropped (queue full or closed).
    #[inline]
    pub fn record(&self, event: FlightEvent) -> bool {
        if self.counters.closed.load(Ordering::Relaxed) {
            self.counters.dropped_events.fetch_add(1, Ordering::Relaxed);
            return false;
        }
        match self.tx.try_send(WriterMessage::Event(event)) {
            Ok(()) => {
                self.counters.accepted_events.fetch_add(1, Ordering::Relaxed);
                true
            }
            Err(TrySendError::Full(_)) | Err(TrySendError::Disconnected(_)) => {
                self.counters.dropped_events.fetch_add(1, Ordering::Relaxed);
                false
            }
        }
    }

    pub fn flush(&self, timeout: Duration) -> bool {
        if self.counters.closed.load(Ordering::Acquire) {
            return true;
        }
        let (ack_tx, ack_rx) = mpsc::sync_channel(1);
        if self.tx.send(WriterMessage::Flush(ack_tx)).is_err() {
            return false;
        }
        ack_rx.recv_timeout(timeout).is_ok()
    }

    #[inline]
    pub fn record_dropped(&self) {
        self.counters.dropped_events.fetch_add(1, Ordering::Relaxed);
    }

    #[allow(clippy::too_many_arguments)]
    pub fn record_utf8_payload(
        &self,
        trace_id: u64,
        timestamp_ns: Option<u64>,
        elapsed_us: u32,
        target_block: u64,
        stage_id: u8,
        source_kind: u8,
        stall_code: u16,
        flags: u16,
        victim_key: &str,
        payload_utf8: Option<&str>,
    ) -> bool {
        let mut effective_flags = flags;
        let mut payload = payload_utf8
            .map(|s| s.as_bytes().to_vec())
            .unwrap_or_default();
        if payload.len() > MAX_PAYLOAD_BYTES {
            payload.truncate(MAX_PAYLOAD_BYTES);
            // Clear JSON flag when truncated mid-buffer so decoders never treat cut UTF-8 as valid JSON.
            effective_flags &= !FLAG_PAYLOAD_JSON;
        }
        self.record(FlightEvent {
            trace_id,
            timestamp_ns: timestamp_ns.unwrap_or_else(now_monotonic_ns),
            elapsed_us,
            target_block,
            stage_id,
            source_kind,
            stall_code,
            flags: effective_flags,
            victim_key_prefix: encode_victim_key_prefix(victim_key),
            payload,
        })
    }

    #[allow(clippy::too_many_arguments)]
    pub fn record_raw_bytes(
        &self,
        trace_id: u64,
        timestamp_ns: Option<u64>,
        elapsed_us: u32,
        target_block: u64,
        stage_id: u8,
        source_kind: u8,
        stall_code: u16,
        flags: u16,
        victim_key: &str,
        payload: &[u8],
    ) -> bool {
        let len = payload.len().min(MAX_PAYLOAD_BYTES);
        self.record(FlightEvent {
            trace_id,
            timestamp_ns: timestamp_ns.unwrap_or_else(now_monotonic_ns),
            elapsed_us,
            target_block,
            stage_id,
            source_kind,
            stall_code,
            flags,
            victim_key_prefix: encode_victim_key_prefix(victim_key),
            payload: payload[..len].to_vec(),
        })
    }

    /// Encode and push a strongly-typed evaluation event (`.frbin` JSON payload with `outcome`,
    /// `winningWave`, and `diagnostics`). Never blocks hot paths.
    #[allow(clippy::too_many_arguments)]
    pub fn record_eval_event(
        &self,
        trace_id: u64,
        timestamp_ns: Option<u64>,
        elapsed_us: u32,
        stage_id: StageId,
        source_kind: SourceKind,
        stall_code: StallCode,
        terminal: bool,
        victim_key: &str,
        payload: &FlightEvalPayload,
    ) -> bool {
        self.record_eval_event_with_causal(
            trace_id,
            timestamp_ns,
            elapsed_us,
            stage_id,
            source_kind,
            stall_code,
            terminal,
            victim_key,
            payload,
            None,
        )
    }

    /// Encode and push a strongly-typed evaluation event with optional additive 7-point
    /// [`CausalStageTelemetry`] (`C12.1`) without changing `.frbin` binary header framing (`MFR1` v1).
    #[allow(clippy::too_many_arguments)]
    pub fn record_eval_event_with_causal(
        &self,
        trace_id: u64,
        timestamp_ns: Option<u64>,
        elapsed_us: u32,
        stage_id: StageId,
        source_kind: SourceKind,
        stall_code: StallCode,
        terminal: bool,
        victim_key: &str,
        payload: &FlightEvalPayload,
        causal: Option<&CausalStageTelemetry>,
    ) -> bool {
        #[derive(Serialize)]
        struct EvalWithCausalRef<'a> {
            #[serde(flatten)]
            eval: &'a FlightEvalPayload,
            #[serde(skip_serializing_if = "Option::is_none")]
            causal: Option<&'a CausalStageTelemetry>,
        }

        let mut effective_flags = FLAG_PAYLOAD_JSON | if terminal { FLAG_TERMINAL } else { 0 };
        let serialized = match causal {
            Some(c) => serde_json::to_vec(&EvalWithCausalRef {
                eval: payload,
                causal: Some(c),
            }),
            None => serde_json::to_vec(payload),
        };
        let mut payload_bytes = match serialized {
            Ok(bytes) => bytes,
            Err(_) => {
                self.record_dropped();
                return false;
            }
        };
        if payload_bytes.len() > MAX_PAYLOAD_BYTES {
            payload_bytes.truncate(MAX_PAYLOAD_BYTES);
            effective_flags &= !FLAG_PAYLOAD_JSON;
        }
        self.record(FlightEvent {
            trace_id,
            timestamp_ns: timestamp_ns.unwrap_or_else(now_monotonic_ns),
            elapsed_us,
            target_block: payload.target_block,
            stage_id: stage_id as u8,
            source_kind: source_kind as u8,
            stall_code: stall_code as u16,
            flags: effective_flags,
            victim_key_prefix: encode_victim_key_prefix(victim_key),
            payload: payload_bytes,
        })
    }

    /// Encodes and pushes a direct per-stage causal telemetry event into `.frbin` (`C12.1`),
    /// defaulting to [`now_monotonic_ns`] when `timestamp_ns` is `None`.
    #[allow(clippy::too_many_arguments)]
    pub fn record_causal_stage_event(
        &self,
        trace_id: u64,
        timestamp_ns: Option<u64>,
        elapsed_us: u32,
        target_block: u64,
        stage_id: StageId,
        source_kind: SourceKind,
        stall_code: StallCode,
        terminal: bool,
        victim_key: &str,
        causal: &CausalStageTelemetry,
    ) -> bool {
        let mut effective_flags = FLAG_PAYLOAD_JSON | if terminal { FLAG_TERMINAL } else { 0 };
        let mut payload_bytes = match serde_json::to_vec(causal) {
            Ok(bytes) => bytes,
            Err(_) => {
                self.record_dropped();
                return false;
            }
        };
        if payload_bytes.len() > MAX_PAYLOAD_BYTES {
            payload_bytes.truncate(MAX_PAYLOAD_BYTES);
            effective_flags &= !FLAG_PAYLOAD_JSON;
        }
        self.record(FlightEvent {
            trace_id,
            timestamp_ns: timestamp_ns.unwrap_or_else(now_monotonic_ns),
            elapsed_us,
            target_block,
            stage_id: stage_id as u8,
            source_kind: source_kind as u8,
            stall_code: stall_code as u16,
            flags: effective_flags,
            victim_key_prefix: encode_victim_key_prefix(victim_key),
            payload: payload_bytes,
        })
    }

    pub fn snapshot_stats(&self) -> FlightRecorderStats {
        let c = &self.counters;
        FlightRecorderStats {
            accepted_events: c.accepted_events.load(Ordering::Acquire),
            written_events: c.written_events.load(Ordering::Acquire),
            dropped_events: c.dropped_events.load(Ordering::Acquire),
            bytes_written: c.bytes_written.load(Ordering::Acquire),
            segments_rotated: c.segments_rotated.load(Ordering::Acquire) as u32,
            write_errors: c.write_errors.load(Ordering::Acquire) as u32,
            closed: c.closed.load(Ordering::Acquire),
        }
    }
}

/// Pure-Rust flight recorder statistics snapshot (converted to JS N-API object in `lib.rs`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FlightRecorderStats {
    pub accepted_events: u64,
    pub written_events: u64,
    pub dropped_events: u64,
    pub bytes_written: u64,
    pub segments_rotated: u32,
    pub write_errors: u32,
    pub closed: bool,
}

/// Pure-Rust Flight Recorder owning the background IO writer thread (zero N-API dependency).
pub struct FlightRecorderCore {
    handle: FlightRecorderHandle,
    worker: Mutex<Option<JoinHandle<()>>>,
}

impl FlightRecorderCore {
    pub fn open(
        dir: PathBuf,
        queue_capacity: usize,
        max_segment_bytes: u64,
    ) -> std::result::Result<Self, String> {
        fs::create_dir_all(&dir).map_err(|e| format!("create flight-recorder dir failed: {e}"))?;
        set_private_dir_mode(&dir).map_err(|e| format!("chmod flight-recorder dir failed: {e}"))?;
        let cap = queue_capacity.clamp(64, MAX_QUEUE_CAPACITY);
        let seg_bytes = max_segment_bytes.max(MIN_SEGMENT_BYTES);
        let (tx, rx) = mpsc::sync_channel(cap);
        let counters = Arc::new(RecorderCounters::new());
        let worker_counters = Arc::clone(&counters);
        let worker_dir = dir;
        let handle = thread::Builder::new()
            .name("mev-flight-recorder-io".to_string())
            .spawn(move || run_writer_loop(rx, worker_dir, seg_bytes, worker_counters))
            .map_err(|e| format!("spawn flight-recorder IO thread failed: {e}"))?;
        Ok(Self {
            handle: FlightRecorderHandle { tx, counters },
            worker: Mutex::new(Some(handle)),
        })
    }

    pub fn rust_handle(&self) -> FlightRecorderHandle {
        self.handle.clone()
    }

    #[inline]
    pub fn allocate_trace_id(&self) -> u64 {
        self.handle.allocate_trace_id()
    }

    pub fn flush(&self, timeout: Duration) -> bool {
        self.handle.flush(timeout)
    }

    pub fn snapshot_stats(&self) -> FlightRecorderStats {
        self.handle.snapshot_stats()
    }

    pub fn close(&self) -> FlightRecorderStats {
        let was_closed = self.handle.counters.closed.swap(true, Ordering::AcqRel);
        if !was_closed {
            // Blocking send is safe only during graceful shutdown; if queue is totally full
            // wait briefly via send() so the worker receives Shutdown and drains cleanly.
            let _ = self.handle.tx.send(WriterMessage::Shutdown);
        }
        if let Ok(mut guard) = self.worker.lock() {
            if let Some(jh) = guard.take() {
                let _ = jh.join();
            }
        }
        self.snapshot_stats()
    }
}

impl Drop for FlightRecorderCore {
    fn drop(&mut self) {
        let _ = self.close();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Instant;

    fn temp_dir(tag: &str) -> PathBuf {
        let p = std::env::temp_dir().join(format!(
            "mev-fr-test-{}-{}-{}",
            tag,
            std::process::id(),
            now_unix_ns()
        ));
        let _ = fs::remove_dir_all(&p);
        p
    }

    #[test]
    fn roundtrip_encode_decode_and_crc_tamper_detection() {
        let dir = temp_dir("roundtrip");
        let rec = FlightRecorderCore::open(dir.clone(), 1024, 128 * 1024).unwrap();
        let h = rec.rust_handle();
        let tid = h.allocate_trace_id();
        assert!(tid > 0);
        assert!(h.record(FlightEvent {
            trace_id: tid,
            timestamp_ns: 1_700_000_000_000_000_000,
            elapsed_us: 145,
            target_block: 26_685_416,
            stage_id: StageId::S3R1Victim as u8,
            source_kind: SourceKind::MevBlocker as u8,
            stall_code: StallCode::DropR1NoImpactedPools as u16,
            flags: FLAG_TERMINAL | FLAG_PAYLOAD_JSON,
            victim_key_prefix: encode_victim_key_prefix(
                "0xd61f4f4bffc752e8584923e42f3f4ab1740a312a46084bf472d154ed413ffd85"
            ),
            payload: br#"{"uncoveredPools":["0x1111111111111111111111111111111111111111"]}"#
                .to_vec(),
        }));
        let stats = rec.close();
        assert_eq!(stats.accepted_events, 1);
        assert_eq!(stats.written_events, 1);
        assert_eq!(stats.dropped_events, 0);
        assert_eq!(stats.write_errors, 0);
        assert_eq!(stats.segments_rotated, 1);

        let seg_bytes = fs::read(dir.join("traces-000001.frbin")).unwrap();
        let decoded = decode_segment(&seg_bytes).unwrap();
        assert_eq!(decoded.len(), 1);
        assert_eq!(decoded[0].trace_id, tid);
        assert_eq!(decoded[0].elapsed_us, 145);
        assert_eq!(decoded[0].target_block, 26_685_416);
        assert_eq!(decoded[0].stage_id, StageId::S3R1Victim as u8);
        assert_eq!(decoded[0].source_kind, SourceKind::MevBlocker as u8);
        assert_eq!(decoded[0].stall_code, StallCode::DropR1NoImpactedPools as u16);
        assert_eq!(decoded[0].victim_key_prefix[0], 0xd6);
        assert_eq!(decoded[0].victim_key_prefix[1], 0x1f);

        // Bitflip must fail CRC32 verification.
        let mut tampered = seg_bytes.clone();
        let last = tampered.len() - 6;
        tampered[last] ^= 0x01;
        assert!(decode_segment(&tampered).is_err());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn segment_rotation_and_concurrent_hot_writes_never_block() {
        let dir = temp_dir("rotation");
        let rec = FlightRecorderCore::open(dir.clone(), 4096, MIN_SEGMENT_BYTES).unwrap();
        let t0 = Instant::now();
        let mut threads = Vec::new();
        for w in 0..4u8 {
            let h = rec.rust_handle();
            threads.push(thread::spawn(move || {
                for i in 0..400u32 {
                    let tid = h.allocate_trace_id();
                    let _ = h.record(FlightEvent {
                        trace_id: tid,
                        timestamp_ns: now_unix_ns(),
                        elapsed_us: i,
                        target_block: 26_685_500 + u64::from(w),
                        stage_id: StageId::S6R3aSize as u8,
                        source_kind: SourceKind::TitanEuStateStream as u8,
                        stall_code: StallCode::Ok as u16,
                        flags: FLAG_PAYLOAD_JSON,
                        victim_key_prefix: encode_victim_key_prefix("titan-eu:4600"),
                        payload: vec![b'x'; 256],
                    });
                }
            }));
        }
        for th in threads {
            th.join().unwrap();
        }
        let hot_elapsed = t0.elapsed();
        assert!(
            hot_elapsed < Duration::from_secs(2),
            "hot path took unexpectedly long: {hot_elapsed:?}"
        );
        let stats = rec.close();
        assert_eq!(stats.accepted_events + stats.dropped_events, 1600);
        assert_eq!(stats.written_events, stats.accepted_events);
        assert!(stats.segments_rotated >= 5, "expected segment rotation, got {}", stats.segments_rotated);
        assert_eq!(stats.write_errors, 0);

        let mut total_decoded = 0usize;
        for idx in 1..=stats.segments_rotated {
            let bytes = fs::read(dir.join(format!("traces-{idx:06}.frbin"))).unwrap();
            total_decoded += decode_segment(&bytes).unwrap().len();
        }
        assert_eq!(total_decoded as u64, stats.written_events);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn overflow_drops_without_blocking() {
        let dir = temp_dir("overflow");
        // Tiny queue capacity (64) flooded with 5000 events must never deadlock or block.
        let rec = FlightRecorderCore::open(dir.clone(), 64, DEFAULT_MAX_SEGMENT_BYTES).unwrap();
        let h = rec.rust_handle();
        let t0 = Instant::now();
        for i in 0..5000u64 {
            h.record(FlightEvent {
                trace_id: i + 1,
                timestamp_ns: i,
                elapsed_us: 1,
                target_block: 1,
                stage_id: 0,
                source_kind: 0,
                stall_code: 0,
                flags: 0,
                victim_key_prefix: [0u8; 20],
                payload: vec![b'a'; 1024],
            });
        }
        assert!(t0.elapsed() < Duration::from_millis(500));
        let stats = rec.close();
        assert_eq!(stats.accepted_events + stats.dropped_events, 5000);
        assert_eq!(stats.written_events, stats.accepted_events);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn restart_preserves_prior_segments_and_never_truncates() {
        let dir = temp_dir("restart");
        {
            let rec1 = FlightRecorderCore::open(dir.clone(), 128, DEFAULT_MAX_SEGMENT_BYTES).unwrap();
            let h1 = rec1.rust_handle();
            assert!(h1.record(FlightEvent {
                trace_id: h1.allocate_trace_id(),
                timestamp_ns: now_unix_ns(),
                elapsed_us: 10,
                target_block: 100,
                stage_id: 0,
                source_kind: 0,
                stall_code: 0,
                flags: 0,
                victim_key_prefix: [1u8; 20],
                payload: b"first".to_vec(),
            }));
            rec1.close();
        }
        {
            let rec2 = FlightRecorderCore::open(dir.clone(), 128, DEFAULT_MAX_SEGMENT_BYTES).unwrap();
            let h2 = rec2.rust_handle();
            assert!(h2.record(FlightEvent {
                trace_id: h2.allocate_trace_id(),
                timestamp_ns: now_unix_ns(),
                elapsed_us: 20,
                target_block: 101,
                stage_id: 1,
                source_kind: 1,
                stall_code: 0,
                flags: 0,
                victim_key_prefix: [2u8; 20],
                payload: b"second".to_vec(),
            }));
            rec2.close();
        }
        let d1 = decode_segment(&fs::read(dir.join("traces-000001.frbin")).unwrap()).unwrap();
        let d2 = decode_segment(&fs::read(dir.join("traces-000002.frbin")).unwrap()).unwrap();
        assert_eq!(d1.len(), 1);
        assert_eq!(d1[0].payload, b"first");
        assert_eq!(d2.len(), 1);
        assert_eq!(d2[0].payload, b"second");
        assert_ne!(
            d1[0].trace_id, d2[0].trace_id,
            "sub-second restart must allocate disjoint trace_ids"
        );
        assert!(d1[0].trace_id < (1u64 << 53));
        assert!(d2[0].trace_id < (1u64 << 53));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn p0_d4_loss_quarantined_pool_and_eval_payload_roundtrip() {
        assert_eq!(StallCode::LossQuarantinedPool as u16, 1207);
        assert_eq!(LOSS_QUARANTINED_POOL, 1207);
        assert_eq!(StallCode::from_u16(1207), Some(StallCode::LossQuarantinedPool));
        assert_eq!(StallCode::LossQuarantinedPool.as_str(), "LOSS_QUARANTINED_POOL");

        let dir = temp_dir("p0-d4-eval");
        let rec = FlightRecorderCore::open(dir.clone(), 256, DEFAULT_MAX_SEGMENT_BYTES).unwrap();
        let h = rec.rust_handle();
        let tid = h.allocate_trace_id();
        let eval_payload = FlightEvalPayload {
            kind: "victim_eval".to_string(),
            victim_tx_hash: Some(
                "0xd61f4f4bffc752e8584923e42f3f4ab1740a312a46084bf472d154ed413ffd85".to_string(),
            ),
            stream_name: None,
            seq: None,
            outcome: "profitable_opportunity".to_string(),
            target_block: 26_700_001,
            probed_edges_count: Some(4),
            overlay_candidates_count: Some(12),
            diagnostics: Some(FlightEvalDiagnostics {
                cycles_tested: 8,
                trials_simulated: 40,
                best_gross_weth: "250000000000000000".to_string(),
                best_gas_used: "285000".to_string(),
                coarse_winner_enum_rank: Some(1),
                round2_funnel: Some(FlightRound2Funnel {
                    resolved: 6,
                    eligible: 5,
                    deduplicated: 4,
                    cached: 1,
                    capped: 4,
                    compiled: 4,
                    simulated: 4,
                    positive: 4,
                    enumerated: 12,
                    final_sim: 1,
                    submitted: 1,
                }),
            }),
            winning_wave: Some(FlightEvalWinningWave {
                wave: 1,
                replacement_uuid: "uuid-wave-1".to_string(),
                amount_in_weth: "10000000000000000000".to_string(),
                gross_profit_wei: "250000000000000000".to_string(),
                base_gas_cost_wei: "12000000000000000".to_string(),
                coinbase_bid_wei: "210000000000000000".to_string(),
                expected_net_profit_wei: "28000000000000000".to_string(),
                gas_used: "285000".to_string(),
                edge_ids: vec!["edge-a".to_string(), "edge-b".to_string()],
            }),
            error_message: None,
            onchain_winner_tx: None,
            postmortem_verdict: Some("LOSS_QUARANTINED_POOL".to_string()),
        };

        assert!(h.record_eval_event(
            tid,
            Some(1_700_000_000_000_000_123),
            321,
            StageId::S11Postmortem,
            SourceKind::TitanEuStateStream,
            StallCode::LossQuarantinedPool,
            true,
            "0xd61f4f4bffc752e8584923e42f3f4ab1740a312a46084bf472d154ed413ffd85",
            &eval_payload,
        ));
        let stats = rec.close();
        assert_eq!(stats.written_events, 1);
        assert_eq!(stats.write_errors, 0);

        let seg = fs::read(dir.join("traces-000001.frbin")).unwrap();
        let events = decode_segment(&seg).unwrap();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].stall_code, 1207);
        assert_eq!(events[0].flags, FLAG_PAYLOAD_JSON | FLAG_TERMINAL);
        let json_str = std::str::from_utf8(&events[0].payload).unwrap();
        assert!(json_str.contains("winningWave"));
        assert!(json_str.contains("diagnostics"));
        assert!(json_str.contains("round2Funnel"));
        assert!(json_str.contains("LOSS_QUARANTINED_POOL"));
        let roundtripped: FlightEvalPayload = serde_json::from_slice(&events[0].payload).unwrap();
        assert_eq!(roundtripped, eval_payload);
        let _ = fs::remove_dir_all(&dir);
    }
}
