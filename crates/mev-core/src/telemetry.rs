//! Unified `TelemetryAndJournal` implementation shared identically by `live | replay | accept`.
//!
//! Integrates all 8 Stage 6.5.4 searcher-owned artifact families under one single-owner sink:
//! - `live.log`: canonical `[searcher/state-stream] ` formatter (`live_log.rs`), 100% aligned with
//!   host `latency.py`, `abc-live.ts`, and `abc-perf.ts` (ZERO unclassified outcomes).
//! - `state-stream-frames*.jsonl`: real Wave A–C `JournalActor` (`32 MiB` rotation, `0600`,
//!   fail-closed write errors, validated 6+2 C08 `policy` identity, `recorder_close` truth table).
//! - `orderflow-journal/` + `orderflow-journal-close-receipt.json`: byte-exact 48B binary segments
//!   with rolling SHA-256 `kind=7` integrity seals (`orderflow_journal.rs`).
//! - `flight-recorder/index.sqlite` + `.frbin`/`.frbin.gz` (`flate2` gzip): embedded `rusqlite`
//!   indexer matching `package-b-dryrun/flight-recorder/index.sqlite` 1:1 (`flight_sqlite.rs`).
//! - `effective-mid-progress.json`, `routes.jsonl` (+ `.lock`), `*-shadow.jsonl`, and
//!   `gap-report-v2.json` (`artifacts.rs`).
//! - Ordered 5-step Stage 6.5.4 `SIGTERM` graceful shutdown coordinator (`shutdown.rs`), leaving
//!   all 7 outer-harness files strictly untouched.

#![forbid(unsafe_code)]

pub mod artifacts;
pub mod checkpoint_sink;
pub mod flight_sqlite;
pub mod live_log;
pub mod manifest;
pub mod orderflow_journal;
pub mod shutdown;

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io::{BufWriter, Write};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::Duration;

use chrono::{DateTime, SecondsFormat};
use mev_contracts::{
    BlockTimingRecord, CheckpointAuditEmitter, CheckpointEmitCallback, CheckpointKind,
    CheckpointRecordV1, CheckpointRunMode, CheckpointSource, EntryMode, JournalRunIdentity,
    RecordedEvaluationFacts, RunDirContract, RuntimeClock, ShutdownPhase, SqlTraceEventRow,
    StreamFrameSnapshot, SystemClock, TelemetryAndJournal, WaveDisposition, WaveDispositionKind,
    CHECKPOINTS_JSONL_FILENAME,
};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::flight_recorder::{
    encode_victim_key_prefix, FlightRecorderCore, StageId, StallCode, DEFAULT_MAX_SEGMENT_BYTES,
    DEFAULT_QUEUE_CAPACITY,
};
use crate::state_stream_journal::core::{self as journal_core, CoreNode};
use crate::state_stream_journal::disk_writer::{
    snapshot_to_core_node_with_timestamps, CoreObj, DiskWriterMetrics, JournalActor,
    JournalDiskWriterConfig,
};

pub use artifacts::{
    assert_not_harness_owned, format_state_stream_bundle_mode_for_scale_down,
    format_state_stream_shadow_signal_id_for_scale_down, serialize_shadow_record_with_extras,
    write_effective_mid_progress, BackrunSourceSlice, CausalTelemetrySummaryArtifact,
    DirectionLegDiagnostics, EffectiveMidProgress, EntrySourceSlice, GapActiveFilters, GapReportV2,
    GapRpcCallCounts, GapSummary, GapVerdictSlice, OrderflowChannelFunnelRow,
    OrderflowFunnelSummary, OrderflowLandingDistribution, PipelineStageSlice, RouteLockOwner,
    RouteTelemetryRecord, RoutesJsonlWriter, ShadowJsonlWriter, StateStreamShadowExtras,
    StateStreamShadowRecord, StrategyKindSlice, WideCap2000RecallReport, WideCapMatchedFrame,
    WideCapNonAdaptedEntry, WideCapRecallOpportunity, WideCapRecallTotals,
    CAUSAL_TELEMETRY_SUMMARY_FILENAME, CAUSAL_TELEMETRY_SUMMARY_SCHEMA,
    DEFAULT_LIVE_CAP_MAX_CANDIDATES, DEFAULT_LIVE_SEAT_CAP, DEFAULT_WIDE_CAP_MAX_CANDIDATES,
    DEFAULT_WIDE_CAP_MODE, GAP_REPORT_V2_SCHEMA, WIDE_CAP_2000_RECALL_SCHEMA,
};
pub use checkpoint_sink::{
    read_checkpoints_jsonl, CheckpointAuditSink, CHECKPOINT_SINK_CHANNEL_CAPACITY,
};
pub use flight_sqlite::{
    compress_frbin_segments_gzip, encode_frbin_segment_bytes, flight_event_to_sql_row,
    gzip_compress, gzip_decompress, list_frbin_segments, make_state_stream_priced_addresses_row,
    read_frbin_segment, source_kind_from_name, source_name_by_kind, stage_name_by_id,
    stall_name_by_code, write_frbin_segment, FlightRecorderIndexSummary, FlightRecorderLatencyMs,
    FlightRecorderSqlite, FlightRecorderStallMetrics, LatencyQuantilesMs,
    FLIGHT_RECORDER_SQLITE_SCHEMA,
};
pub use live_log::{
    format_block_timing_line, format_bootstrap_mode_line, format_cutover_segments_line,
    format_startup_identity_line, format_state_stream_scale_down_line, parse_state_stream_log_kv,
    redact_ws_url, scrub_log_secrets, validate_rpc_error_reason, StateStreamEvalOutcome,
    StateStreamLogRecord, StateStreamScaleDownLogRecord, BINARY_IDENTITY_LOG_PREFIX,
    CUTOVER_SEGMENTS_LOG_PREFIX, STATE_STREAM_LOG_PREFIX, STATE_STREAM_SCALE_DOWN_LOG_PREFIX,
};
pub use manifest::{
    build_run_artifacts_manifest, discover_orderflow_segments_strict,
    discover_state_stream_segments_strict, verify_run_artifacts_manifest,
    write_run_artifacts_manifest, FlightRecorderSqliteSummary, OrderflowJournalSummary,
    RunArtifactsManifest, StateStreamSegmentsSummary, RUN_ARTIFACTS_MANIFEST_FILENAME,
    RUN_ARTIFACTS_MANIFEST_SCHEMA,
};
pub use orderflow_journal::{
    compute_orderflow_run_id_hash64, decode_orderflow_buffer_with_stats, decode_orderflow_record,
    encode_orderflow_record, orderflow_segment_base_block, orderflow_segment_filename,
    read_orderflow_journal_dir, OrderflowBlockSealReason, OrderflowBufferIntegrity,
    OrderflowDropReason, OrderflowHeadFlags, OrderflowJournalCloseReceipt,
    OrderflowJournalGapReason, OrderflowJournalRecord, OrderflowJournalWriter,
    OrderflowStateStreamAddressRole, OrderflowStateStreamName, OrderflowTxSource,
    ORDERFLOW_CLOSE_RECEIPT_SCHEMA, ORDERFLOW_RECORD_BYTES, ORDERFLOW_RECORD_VERSION,
    ORDERFLOW_SEGMENT_BLOCKS,
};
pub use shutdown::{
    InFlightFrameGuard, OrderedShutdownReport, ShutdownCoordinator, DEFAULT_SIGTERM_DRAIN_TIMEOUT,
};

pub use mev_contracts::{
    CanonicalOrderflowPayloadRecord, CausalStageTelemetry, CutoverSegmentTelemetry,
    ProfitabilityFourDimCounts, ProfitabilityFourDimSummary,
    CANONICAL_ORDERFLOW_PAYLOAD_SCHEMA_VERSION,
};

pub const ORDERFLOW_PAYLOAD_PROVENANCE_SCHEMA_VERSION: u8 =
    CANONICAL_ORDERFLOW_PAYLOAD_SCHEMA_VERSION;
pub const ORDERFLOW_PAYLOAD_PROVENANCE_SCHEMA: &str = "orderflow-payload-provenance/v1";
pub const ORDERFLOW_PAYLOADS_FILENAME: &str = "payloads.jsonl";

/// Lossless companion payload provenance record written to `orderflow-journal/payloads.jsonl`
/// (`0600`) alongside the 48-byte binary orderflow journal so replay of PublicMempool /
/// MEV-Blocker / SERVO / MEV-Share victim payloads is 100% lossless (`G-03`).
///
/// Unified directly onto the single canonical struct [`mev_contracts::CanonicalOrderflowPayloadRecord`]
/// shared 1:1 with `mev-streams::orderflow::replay::ReplayOrderflowFeed`.
pub type OrderflowPayloadProvenanceRecord = CanonicalOrderflowPayloadRecord;

/// Reads and parses all companion orderflow payload provenance records from `payloads.jsonl` (`G-03`).
pub fn read_orderflow_payload_provenance_jsonl(
    path: &Path,
) -> Result<Vec<OrderflowPayloadProvenanceRecord>, String> {
    let raw = fs::read_to_string(path)
        .map_err(|e| format!("read orderflow payloads '{}': {e}", path.display()))?;
    let mut out = Vec::new();
    for (idx, line) in raw.lines().enumerate() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let rec: OrderflowPayloadProvenanceRecord = serde_json::from_str(trimmed).map_err(|e| {
            format!(
                "parse orderflow payload provenance line {} of '{}': {e}",
                idx + 1,
                path.display()
            )
        })?;
        out.push(rec);
    }
    Ok(out)
}

/// Formats a UNIX millisecond timestamp as ISO-8601 UTC (`toISOString()` parity).
pub fn format_utc_iso8601_ms(unix_ms: i64) -> String {
    DateTime::from_timestamp_millis(unix_ms)
        .map(|dt| dt.to_rfc3339_opts(SecondsFormat::Millis, true))
        .unwrap_or_else(|| "1970-01-01T00:00:00.000Z".to_string())
}

/// Computes canonical lowercase `0x`-prefixed SHA-256 hex digest (`createHash("sha256")` parity).
pub fn sha256_prefixed_hex(bytes: &[u8]) -> String {
    format!("0x{:x}", Sha256::digest(bytes))
}

/// Computes canonical lowercase unprefixed 64-char SHA-256 hex digest (used by `release.json` / `sql-live-input.json`).
pub fn sha256_bare_hex(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

/// Generates a new v4 run correlation UUID (`crypto.randomUUID()` parity).
pub fn new_run_uuid() -> String {
    Uuid::new_v4().to_string()
}

fn is_forbidden_placeholder(s: &str) -> bool {
    let t = s.trim();
    if t.is_empty() {
        return true;
    }
    let lower = t.to_ascii_lowercase();
    lower.contains("unknown") || lower.contains("undefined") || lower == "null"
}

fn is_hex_range(s: &str, min_len: usize, max_len: usize) -> bool {
    let b = s.as_bytes();
    b.len() >= min_len && b.len() <= max_len && b.iter().all(u8::is_ascii_hexdigit)
}

fn is_optional_0x_hex64(s: &str) -> bool {
    let body = s
        .strip_prefix("0x")
        .or_else(|| s.strip_prefix("0X"))
        .unwrap_or(s);
    body.len() == 64 && body.as_bytes().iter().all(u8::is_ascii_hexdigit)
}

fn is_0x_hex40(s: &str) -> bool {
    let Some(body) = s.strip_prefix("0x").or_else(|| s.strip_prefix("0X")) else {
        return false;
    };
    body.len() == 40 && body.as_bytes().iter().all(u8::is_ascii_hexdigit)
}

/// Validates all 6+2 C08 seg-0 `policy` identity fields (`abc-journal.ts::verifyIdentity` parity).
pub fn validate_journal_identity(
    run_id: &str,
    chain_id: u64,
    identity: &JournalRunIdentity,
) -> Result<(), String> {
    if is_forbidden_placeholder(run_id) {
        return Err(format!("invalid journal identity runId '{run_id}'"));
    }
    if chain_id == 0 {
        return Err("invalid journal identity chainId=0 (must be > 0)".to_string());
    }
    if is_forbidden_placeholder(&identity.release_commit)
        || !is_hex_range(identity.release_commit.trim(), 7, 64)
    {
        return Err(format!(
            "invalid journal identity releaseCommit '{}'",
            identity.release_commit
        ));
    }
    if is_forbidden_placeholder(&identity.l0_pricing_kernel_id) {
        return Err(format!(
            "invalid journal identity l0PricingKernelId '{}'",
            identity.l0_pricing_kernel_id
        ));
    }
    if is_forbidden_placeholder(&identity.l1_family_fingerprint) {
        return Err(format!(
            "invalid journal identity l1FamilyFingerprint '{}'",
            identity.l1_family_fingerprint
        ));
    }
    if is_forbidden_placeholder(&identity.runtime_input_edge_sha256)
        || !is_optional_0x_hex64(identity.runtime_input_edge_sha256.trim())
    {
        return Err(format!(
            "invalid journal identity runtimeInputEdgeSha256 '{}'",
            identity.runtime_input_edge_sha256
        ));
    }
    if is_forbidden_placeholder(&identity.botvm_address)
        || !is_0x_hex40(identity.botvm_address.trim())
    {
        return Err(format!(
            "invalid journal identity botvmAddress '{}'",
            identity.botvm_address
        ));
    }
    if is_forbidden_placeholder(&identity.botvm_code_hash)
        || !is_optional_0x_hex64(identity.botvm_code_hash.trim())
    {
        return Err(format!(
            "invalid journal identity botvmCodeHash '{}'",
            identity.botvm_code_hash
        ));
    }
    Ok(())
}

/// Configuration for opening a full-featured [`UnifiedTelemetrySink`].
pub struct UnifiedTelemetryConfig {
    pub contract: RunDirContract,
    pub clock: Arc<dyn RuntimeClock>,
    pub entry_mode: EntryMode,
    pub run_id: String,
    pub chain_id: u64,
    pub enable_state_stream_journal: bool,
    pub enable_orderflow_journal: bool,
    pub enable_flight_recorder_bin: bool,
    pub enable_routes_jsonl: bool,
    pub enable_shadow_jsonl: bool,
    pub enable_checkpoint_audit: bool,
    pub is_dry_run: bool,
    pub binary_git_sha: String,
    pub state_stream_max_segment_bytes: Option<u64>,
    pub drain_timeout: Duration,
}

impl UnifiedTelemetryConfig {
    pub fn minimal(contract: RunDirContract, clock: Arc<dyn RuntimeClock>) -> Self {
        Self {
            contract,
            clock,
            entry_mode: EntryMode::Live,
            run_id: new_run_uuid(),
            chain_id: 1,
            enable_state_stream_journal: false,
            enable_orderflow_journal: false,
            enable_flight_recorder_bin: false,
            enable_routes_jsonl: false,
            enable_shadow_jsonl: false,
            enable_checkpoint_audit: true,
            is_dry_run: false,
            binary_git_sha: option_env!("MEV_BINARY_GIT_SHA")
                .unwrap_or("unknown")
                .to_string(),
            state_stream_max_segment_bytes: None,
            drain_timeout: DEFAULT_SIGTERM_DRAIN_TIMEOUT,
        }
    }

    pub fn full_for_mode(
        contract: RunDirContract,
        clock: Arc<dyn RuntimeClock>,
        run_id: String,
        chain_id: u64,
    ) -> Self {
        Self::full_for_entry_mode(EntryMode::Live, contract, clock, run_id, chain_id)
    }

    pub fn full_for_entry_mode(
        entry_mode: EntryMode,
        contract: RunDirContract,
        clock: Arc<dyn RuntimeClock>,
        run_id: String,
        chain_id: u64,
    ) -> Self {
        Self {
            contract,
            clock,
            entry_mode,
            run_id,
            chain_id,
            enable_state_stream_journal: true,
            enable_orderflow_journal: true,
            enable_flight_recorder_bin: true,
            enable_routes_jsonl: true,
            enable_shadow_jsonl: true,
            enable_checkpoint_audit: true,
            is_dry_run: !matches!(entry_mode, EntryMode::Live),
            binary_git_sha: option_env!("MEV_BINARY_GIT_SHA")
                .unwrap_or("unknown")
                .to_string(),
            state_stream_max_segment_bytes: None,
            drain_timeout: DEFAULT_SIGTERM_DRAIN_TIMEOUT,
        }
    }

    pub fn with_entry_mode(mut self, entry_mode: EntryMode) -> Self {
        self.entry_mode = entry_mode;
        self
    }

    pub fn with_is_dry_run(mut self, is_dry_run: bool) -> Self {
        self.is_dry_run = is_dry_run;
        self
    }

    pub fn with_binary_git_sha(mut self, binary_git_sha: impl Into<String>) -> Self {
        self.binary_git_sha = binary_git_sha.into();
        self
    }

    pub fn with_checkpoint_audit(mut self, enabled: bool) -> Self {
        self.enable_checkpoint_audit = enabled;
        self
    }

    pub fn with_state_stream_max_segment_bytes(mut self, max_bytes: u64) -> Self {
        self.state_stream_max_segment_bytes = Some(max_bytes);
        self
    }
}

/// Profitable frame evaluation staged strictly awaiting single-owner finalization via
/// [`TelemetryAndJournal::record_wave_disposition`] (eliminates `frame_lifecycle` steal races).
#[derive(Debug, Clone)]
pub struct PendingProfitableFrame {
    pub trace_id: i64,
    pub stream_name: String,
    pub connection_epoch: u64,
    pub seq: u64,
    pub target_block: u64,
    pub parent_block: u64,
    pub parent_block_hash: String,
    pub is_hot_frame: bool,
    pub used_frozen_closure: bool,
    pub log_record: StateStreamLogRecord,
    pub recording_facts: RecordedEvaluationFacts,
    pub callback_emit_to_ts_enter_ms: Option<u64>,
    pub shadow_record: Option<StateStreamShadowRecord>,
}

impl PendingProfitableFrame {
    pub fn from_completion(rec: &FrameCompletionRecord) -> Self {
        Self {
            trace_id: rec.trace_id,
            stream_name: rec.stream_name.clone(),
            connection_epoch: rec.connection_epoch,
            seq: rec.seq,
            target_block: rec.target_block,
            parent_block: rec.parent_block,
            parent_block_hash: rec.parent_block_hash.clone(),
            is_hot_frame: rec.is_hot_frame,
            used_frozen_closure: rec.used_frozen_closure,
            log_record: rec.log_record.clone(),
            recording_facts: rec.recording_facts.clone(),
            callback_emit_to_ts_enter_ms: rec.callback_emit_to_ts_enter_ms,
            shadow_record: rec.shadow_record.clone(),
        }
    }
}

type DispositionKey = (String, u64, u64, String);

/// Derives a canonical maker-slot / wave-slot dedup tag from `logical_replacement_uuid`
/// (`C14.3 D14` + `C15.1`):
/// - Primary `slot0` UUIDs (`state-stream:<stream>:<target_block>[#cN]`, empty, or victim Pass A) -> `"slot0"`.
/// - Secondary maker-slot UUIDs (`state-stream:<stream>:slot<k>:<target_block>[#cN]`, `k >= 1`) -> `"slot<k>"` (e.g. `"slot1"`).
/// - `C15.1` scale-down safety rung UUIDs (`state-stream:<stream>:scale<bps>:<target_block>[#cN]` or
///   `state-stream:<stream>:slot<k>:scale<bps>:<target_block>[#cN]`) -> `"slot0-scale<bps>"` / `"slot<k>-scale<bps>"`.
/// - Victim Pass-B overlay boost UUIDs (`...:overlay:<stream>:...`) -> distinct overlay slot tag so Pass B never collides with Pass A.
#[inline]
fn canonical_maker_slot_tag(logical_replacement_uuid: &str) -> String {
    let trimmed = logical_replacement_uuid.trim();
    if !trimmed.is_empty() {
        let mut slot_tag: Option<String> = None;
        let mut scale_tag: Option<String> = None;
        for seg in trimmed.split(':') {
            let base = seg.split('#').next().unwrap_or(seg);
            if let Some(rest) = base.strip_prefix("slot") {
                if !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_digit()) {
                    slot_tag = Some(if rest == "0" {
                        "slot0".to_string()
                    } else {
                        format!("slot{rest}")
                    });
                }
            } else if let Some(rest) = base.strip_prefix("scale") {
                if !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_digit()) {
                    scale_tag = Some(format!("scale{rest}"));
                }
            }
        }
        if let Some(scale) = scale_tag {
            let base_slot = slot_tag.unwrap_or_else(|| "slot0".to_string());
            return format!("{base_slot}-{scale}");
        }
        if let Some(slot) = slot_tag {
            return slot;
        }
        if let Some(idx) = trimmed.find(":overlay:") {
            let rest = &trimmed[idx + 1..];
            let end = rest.find('#').unwrap_or(rest.len());
            return rest[..end].to_ascii_lowercase();
        }
    }
    "slot0".to_string()
}

#[inline]
fn canonical_disposition_key(
    stream_name: &str,
    connection_epoch: u64,
    seq: u64,
    logical_replacement_uuid: &str,
) -> DispositionKey {
    (
        stream_name.trim().to_ascii_lowercase(),
        connection_epoch,
        seq,
        canonical_maker_slot_tag(logical_replacement_uuid),
    )
}

#[derive(Default)]
struct LifecycleOwnershipState {
    pending_profitable: HashMap<DispositionKey, PendingProfitableFrame>,
    pending_causal: HashMap<DispositionKey, CausalStageTelemetry>,
    pending_shadow_extras: HashMap<DispositionKey, StateStreamShadowExtras>,
    emitted_terminal: HashSet<DispositionKey>,
    dispositions: Vec<WaveDisposition>,
}

fn merge_shadow_extras_with_causal(
    explicit: Option<StateStreamShadowExtras>,
    causal: Option<&CausalStageTelemetry>,
) -> StateStreamShadowExtras {
    let mut extras = explicit.unwrap_or_default();
    if let Some(c) = causal {
        if extras.packed_cycles.is_none() && c.packed_cycles > 0 {
            extras.packed_cycles = Some(c.packed_cycles);
        }
        if extras.winner_kind.is_none() {
            extras.winner_kind = c
                .winner_kind
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
        }
        if extras.chunk_count.is_none() {
            extras.chunk_count = c.chunk_count;
        }
    }
    extras
}

#[derive(Default)]
struct FourDimBucket {
    profitable_waves: u64,
    logical_replacement_groups: BTreeSet<String>,
    profitable_target_blocks: BTreeSet<u64>,
    unique_route_opportunities: BTreeSet<(u64, String)>,
}

impl FourDimBucket {
    fn record(&mut self, target_block: u64, logical_group: &str, route_key: &str) {
        self.profitable_waves = self.profitable_waves.saturating_add(1);
        self.logical_replacement_groups
            .insert(logical_group.to_string());
        self.profitable_target_blocks.insert(target_block);
        self.unique_route_opportunities
            .insert((target_block, route_key.to_string()));
    }

    fn counts(&self) -> ProfitabilityFourDimCounts {
        ProfitabilityFourDimCounts {
            profitable_waves: self.profitable_waves,
            logical_replacement_groups: self.logical_replacement_groups.len() as u64,
            profitable_target_blocks: self.profitable_target_blocks.len() as u64,
            unique_route_opportunities: self.unique_route_opportunities.len() as u64,
        }
    }
}

#[derive(Default)]
struct ProfitabilityFourDimTracker {
    overall: FourDimBucket,
    by_stream: BTreeMap<String, FourDimBucket>,
}

impl ProfitabilityFourDimTracker {
    fn record_wave(
        &mut self,
        stream_name: &str,
        target_block: u64,
        logical_replacement_uuid: &str,
        route_key: &str,
    ) {
        let stream_norm = {
            let s = stream_name.trim().to_ascii_lowercase();
            if s.is_empty() {
                "unknown".to_string()
            } else {
                s
            }
        };
        let group_norm = {
            let g = logical_replacement_uuid.trim().to_ascii_lowercase();
            if g.is_empty() {
                format!("state-stream:{stream_norm}:{target_block}")
            } else {
                g
            }
        };
        let route_norm = route_key.trim();
        self.overall.record(target_block, &group_norm, route_norm);
        self.by_stream
            .entry(stream_norm)
            .or_default()
            .record(target_block, &group_norm, route_norm);
    }

    fn summary(&self) -> ProfitabilityFourDimSummary {
        let overall = self.overall.counts();
        let by_stream = self
            .by_stream
            .iter()
            .map(|(k, b)| (k.clone(), b.counts()))
            .collect();
        ProfitabilityFourDimSummary {
            profitable_waves: overall.profitable_waves,
            logical_replacement_groups: overall.logical_replacement_groups,
            profitable_target_blocks: overall.profitable_target_blocks,
            unique_route_opportunities: overall.unique_route_opportunities,
            by_stream,
        }
    }
}

/// Real monotonic stage completion timestamps in nanoseconds resolved from [`CausalStageTelemetry`]
/// (when supplied) or anchored cumulatively from `eval_started_at_ms` (`C12.1`).
///
/// Strictly enforces `s4_r2_ns <= s5_enum_ns <= s6_r3a_ns <= s7_ev_gate_ns <= s9_sign_wire_ns`
/// and NEVER synthesizes `received_at_ms + stage_id`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ResolvedStageTimestampsNs {
    pub s4_r2_ns: u64,
    pub s5_enum_ns: u64,
    pub s6_r3a_ns: u64,
    pub s7_ev_gate_ns: u64,
    pub s9_sign_wire_ns: u64,
}

fn ms_to_ns_non_neg(ms: f64) -> u64 {
    if !ms.is_finite() || ms <= 0.0 {
        0
    } else {
        (ms * 1_000_000.0).round() as u64
    }
}

/// Resolves strictly monotonic nanosecond timestamps across `S4..S9` (`C12.1`).
pub fn resolve_stage_timestamps_ns(
    log_record: &StateStreamLogRecord,
    causal: Option<&CausalStageTelemetry>,
) -> ResolvedStageTimestampsNs {
    let eval_start_ns = log_record
        .eval_started_at_ms
        .max(log_record.received_at_ms)
        .saturating_mul(1_000_000);
    let r2_dur_ns = ms_to_ns_non_neg(log_record.r2_ms);
    let enum_dur_ns = ms_to_ns_non_neg(log_record.enum_ms);
    let r3a_dur_ns = ms_to_ns_non_neg(log_record.r3a_ms);
    let ready_unix_ns = log_record
        .first_wave_ready_at_ms
        .map(|m| m.saturating_mul(1_000_000));

    if let Some(c) = causal {
        let s4 = c
            .r2_end_ns
            .or_else(|| c.r2_start_ns.map(|s| s.saturating_add(r2_dur_ns)))
            .unwrap_or_else(|| eval_start_ns.saturating_add(r2_dur_ns));
        let s5 = c
            .enum_end_ns
            .or_else(|| c.enum_start_ns.map(|s| s.saturating_add(enum_dur_ns)))
            .unwrap_or_else(|| s4.saturating_add(enum_dur_ns))
            .max(s4);
        let s6 = c
            .r3a_end_ns
            .or_else(|| c.r3a_start_ns.map(|s| s.saturating_add(r3a_dur_ns)))
            .unwrap_or_else(|| s5.saturating_add(r3a_dur_ns))
            .max(s5);
        let settle_dur_ns = c.settle_us.saturating_mul(1_000);
        let s7 = c.settle_start_ns.unwrap_or(s6).max(s6);
        let s9 = c
            .settle_end_ns
            .unwrap_or_else(|| {
                let fallback = s7.saturating_add(settle_dur_ns);
                // Only align with unix-epoch `first_wave_ready_at_ms` when timestamps share the
                // unix-epoch clock domain (>= 1e15 ns); preserve pure monotonic domain otherwise.
                if s7 >= 1_000_000_000_000_000 {
                    ready_unix_ns.map_or(fallback, |r| r.max(fallback))
                } else {
                    fallback
                }
            })
            .max(s7);
        return ResolvedStageTimestampsNs {
            s4_r2_ns: s4,
            s5_enum_ns: s5,
            s6_r3a_ns: s6,
            s7_ev_gate_ns: s7,
            s9_sign_wire_ns: s9,
        };
    }

    let s4 = eval_start_ns.saturating_add(r2_dur_ns);
    let s5 = s4.saturating_add(enum_dur_ns);
    let s6 = s5.saturating_add(r3a_dur_ns);
    let s7 = s6;
    let s9 = ready_unix_ns.unwrap_or(s7).max(s7);
    ResolvedStageTimestampsNs {
        s4_r2_ns: s4,
        s5_enum_ns: s5,
        s6_r3a_ns: s6,
        s7_ev_gate_ns: s7,
        s9_sign_wire_ns: s9,
    }
}

fn extract_canonical_route_key(
    shadow_record: Option<&StateStreamShadowRecord>,
    recording_facts: Option<&RecordedEvaluationFacts>,
    fallback_stream: &str,
    connection_epoch: u64,
    seq: u64,
) -> String {
    if let Some(shadow) = shadow_record {
        if !shadow.edge_ids.is_empty() {
            return shadow.edge_ids.join("->");
        }
    }
    if let Some(facts) = recording_facts {
        if let Some(cyc) = facts
            .cycle_executions
            .iter()
            .find(|c| !c.edge_ids.is_empty())
        {
            return cyc.edge_ids.join("->");
        }
        if let Some(cyc) = facts
            .cycle_executions
            .iter()
            .find(|c| !c.route_id.trim().is_empty())
        {
            return cyc.route_id.trim().to_string();
        }
        if let Some(cand) = facts
            .enum_candidates
            .iter()
            .find(|c| c.selected && !c.edge_ids.is_empty())
        {
            return cand.edge_ids.join("->");
        }
    }
    format!(
        "wave:{}:{connection_epoch}:{seq}",
        fallback_stream.trim().to_ascii_lowercase()
    )
}

/// Complete frame lifecycle record payload submitted to [`UnifiedTelemetrySink::record_state_stream_frame_complete`].
#[derive(Debug, Clone)]
pub struct FrameCompletionRecord {
    pub trace_id: i64,
    pub stream_name: String,
    pub connection_epoch: u64,
    pub seq: u64,
    pub target_block: u64,
    pub parent_block: u64,
    pub parent_block_hash: String,
    pub is_hot_frame: bool,
    pub used_frozen_closure: bool,
    pub log_record: StateStreamLogRecord,
    pub recording_facts: RecordedEvaluationFacts,
    pub disposition: Option<WaveDisposition>,
    pub callback_emit_to_ts_enter_ms: Option<u64>,
    pub shadow_record: Option<StateStreamShadowRecord>,
}

#[cfg(unix)]
fn set_dir_0700(path: &Path) {
    use std::os::unix::fs::PermissionsExt;
    let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o700));
}

#[cfg(not(unix))]
fn set_dir_0700(_path: &Path) {}

#[cfg(unix)]
fn open_live_log_0600(path: &Path) -> std::io::Result<fs::File> {
    use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
    let file = OpenOptions::new()
        .create(true)
        .append(true)
        .mode(0o600)
        .open(path)?;
    let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
    Ok(file)
}

#[cfg(not(unix))]
fn open_live_log_0600(path: &Path) -> std::io::Result<fs::File> {
    OpenOptions::new().create(true).append(true).open(path)
}

const ORDERFLOW_PAYLOADS_CHANNEL_CAP: usize = 4096;
const ORDERFLOW_PAYLOADS_BATCH_FLUSH_LINES: usize = 64;
const ORDERFLOW_PAYLOADS_FLUSH_INTERVAL: Duration = Duration::from_millis(100);

enum OrderflowPayloadsCmd {
    WriteLine(String),
    Flush(mpsc::SyncSender<Result<(), String>>),
    Close(mpsc::SyncSender<Result<(), String>>),
}

fn push_shared_io_error(errors: &Mutex<Vec<String>>, msg: String) {
    let mut guard = errors.lock().unwrap_or_else(|e| e.into_inner());
    guard.push(msg);
}

/// Bounded asynchronous FIFO JSONL writer for `orderflow-journal/payloads.jsonl` (`P1-2`).
///
/// Mirrors [`JournalActor`] discipline so hot-path `SearcherCore` provenance recording never blocks
/// on synchronous `writeln! + flush()` syscalls:
/// - Enforces `0700` dir perms and `0600` file perms;
/// - Preserves strict FIFO ordering with batched `BufWriter` flushes (every 64 lines or 100 ms);
/// - Captures all open/write/flush/overflow errors into `recorded_io_errors` (forcing `had_gap=true`
///   and `clean=false` on shutdown under `P1-07`);
/// - Guarantees complete channel drain, flush, and thread join on both `flush_and_close()` and `Drop`.
struct AsyncOrderflowPayloadsWriter {
    tx: Mutex<Option<mpsc::SyncSender<OrderflowPayloadsCmd>>>,
    worker: Mutex<Option<JoinHandle<()>>>,
    closed: AtomicBool,
    recorded_io_errors: Arc<Mutex<Vec<String>>>,
}

impl AsyncOrderflowPayloadsWriter {
    fn open(
        dir: &Path,
        payloads_path: &Path,
        recorded_io_errors: Arc<Mutex<Vec<String>>>,
    ) -> Result<Self, String> {
        fs::create_dir_all(dir).map_err(|e| {
            let msg = format!(
                "create orderflow-journal dir {} for payloads.jsonl failed: {e}",
                dir.display()
            );
            push_shared_io_error(&recorded_io_errors, msg.clone());
            msg
        })?;
        set_dir_0700(dir);
        let file = open_live_log_0600(payloads_path).map_err(|e| {
            let msg = format!("open {} (0600) failed: {e}", payloads_path.display());
            push_shared_io_error(&recorded_io_errors, msg.clone());
            msg
        })?;

        let mut buf = BufWriter::with_capacity(64 * 1024, file);
        let (tx, rx) = mpsc::sync_channel::<OrderflowPayloadsCmd>(ORDERFLOW_PAYLOADS_CHANNEL_CAP);
        let path_display = payloads_path.display().to_string();
        let errors_for_thread = Arc::clone(&recorded_io_errors);

        let handle = thread::Builder::new()
            .name("mev-payloads-io".into())
            .spawn(move || {
                let mut pending = 0usize;
                let mut last_io_err: Option<String> = None;

                let write_one = |buf: &mut BufWriter<fs::File>,
                                 line: String,
                                 pending: &mut usize,
                                 last_err: &mut Option<String>| {
                    if let Err(e) = writeln!(buf, "{line}") {
                        let msg = format!("write {path_display} failed: {e}");
                        push_shared_io_error(&errors_for_thread, msg.clone());
                        *last_err = Some(msg);
                    } else {
                        *pending = pending.saturating_add(1);
                    }
                };

                let flush_buf = |buf: &mut BufWriter<fs::File>,
                                 pending: &mut usize,
                                 last_err: &mut Option<String>|
                 -> Result<(), String> {
                    if *pending > 0 {
                        if let Err(e) = buf.flush() {
                            let msg = format!("flush {path_display} failed: {e}");
                            push_shared_io_error(&errors_for_thread, msg.clone());
                            *last_err = Some(msg.clone());
                            return Err(msg);
                        }
                        *pending = 0;
                    }
                    match last_err.clone() {
                        Some(err) => Err(err),
                        None => Ok(()),
                    }
                };

                loop {
                    match rx.recv_timeout(ORDERFLOW_PAYLOADS_FLUSH_INTERVAL) {
                        Ok(OrderflowPayloadsCmd::WriteLine(line)) => {
                            write_one(&mut buf, line, &mut pending, &mut last_io_err);
                            while pending < ORDERFLOW_PAYLOADS_BATCH_FLUSH_LINES {
                                match rx.try_recv() {
                                    Ok(OrderflowPayloadsCmd::WriteLine(line2)) => {
                                        write_one(&mut buf, line2, &mut pending, &mut last_io_err);
                                    }
                                    Ok(OrderflowPayloadsCmd::Flush(ack)) => {
                                        let res =
                                            flush_buf(&mut buf, &mut pending, &mut last_io_err);
                                        let _ = ack.try_send(res);
                                    }
                                    Ok(OrderflowPayloadsCmd::Close(ack)) => {
                                        let res =
                                            flush_buf(&mut buf, &mut pending, &mut last_io_err);
                                        let _ = ack.try_send(res);
                                        return;
                                    }
                                    Err(mpsc::TryRecvError::Empty) => break,
                                    Err(mpsc::TryRecvError::Disconnected) => {
                                        let _ = flush_buf(&mut buf, &mut pending, &mut last_io_err);
                                        return;
                                    }
                                }
                            }
                            if pending >= ORDERFLOW_PAYLOADS_BATCH_FLUSH_LINES {
                                let _ = flush_buf(&mut buf, &mut pending, &mut last_io_err);
                            }
                        }
                        Ok(OrderflowPayloadsCmd::Flush(ack)) => {
                            let res = flush_buf(&mut buf, &mut pending, &mut last_io_err);
                            let _ = ack.try_send(res);
                        }
                        Ok(OrderflowPayloadsCmd::Close(ack)) => {
                            let res = flush_buf(&mut buf, &mut pending, &mut last_io_err);
                            let _ = ack.try_send(res);
                            return;
                        }
                        Err(mpsc::RecvTimeoutError::Timeout) => {
                            if pending > 0 {
                                let _ = flush_buf(&mut buf, &mut pending, &mut last_io_err);
                            }
                        }
                        Err(mpsc::RecvTimeoutError::Disconnected) => {
                            let _ = flush_buf(&mut buf, &mut pending, &mut last_io_err);
                            return;
                        }
                    }
                }
            })
            .map_err(|e| {
                let msg = format!("spawn payloads.jsonl IO thread failed: {e}");
                push_shared_io_error(&recorded_io_errors, msg.clone());
                msg
            })?;

        Ok(Self {
            tx: Mutex::new(Some(tx)),
            worker: Mutex::new(Some(handle)),
            closed: AtomicBool::new(false),
            recorded_io_errors,
        })
    }

    fn enqueue_line(&self, line: String) -> Result<(), String> {
        if self.closed.load(Ordering::Acquire) {
            let msg = "orderflow payloads.jsonl async writer already closed".to_string();
            push_shared_io_error(&self.recorded_io_errors, msg.clone());
            return Err(msg);
        }
        let guard = self.tx.lock().unwrap_or_else(|e| e.into_inner());
        let Some(ref tx) = *guard else {
            let msg = "orderflow payloads.jsonl async writer already closed".to_string();
            push_shared_io_error(&self.recorded_io_errors, msg.clone());
            return Err(msg);
        };
        match tx.try_send(OrderflowPayloadsCmd::WriteLine(line)) {
            Ok(()) => Ok(()),
            Err(mpsc::TrySendError::Full(_)) => {
                let msg = format!(
                    "orderflow payloads.jsonl async queue full (cap={ORDERFLOW_PAYLOADS_CHANNEL_CAP}); dropped provenance line"
                );
                push_shared_io_error(&self.recorded_io_errors, msg.clone());
                Err(msg)
            }
            Err(mpsc::TrySendError::Disconnected(_)) => {
                let msg = "orderflow payloads.jsonl async writer disconnected".to_string();
                push_shared_io_error(&self.recorded_io_errors, msg.clone());
                Err(msg)
            }
        }
    }

    fn flush(&self) -> Result<(), String> {
        let tx = {
            let guard = self.tx.lock().unwrap_or_else(|e| e.into_inner());
            guard.clone()
        };
        let Some(tx) = tx else {
            return Ok(());
        };
        let (ack_tx, ack_rx) = mpsc::sync_channel::<Result<(), String>>(1);
        tx.send(OrderflowPayloadsCmd::Flush(ack_tx))
            .map_err(|_| "orderflow payloads.jsonl writer disconnected during flush".to_string())?;
        ack_rx
            .recv()
            .map_err(|_| "orderflow payloads.jsonl flush ack channel closed".to_string())?
    }

    /// Drains ALL queued lines in strict FIFO order, flushes `BufWriter` to disk, and joins the
    /// background IO thread (`P1-2`). Idempotent across repeated calls and `Drop`.
    fn flush_and_close(&self) -> Result<(), String> {
        self.closed.store(true, Ordering::Release);
        let tx_opt = self.tx.lock().unwrap_or_else(|e| e.into_inner()).take();
        let worker_opt = self.worker.lock().unwrap_or_else(|e| e.into_inner()).take();

        let mut close_res: Result<(), String> = Ok(());
        if let Some(tx) = tx_opt {
            let (ack_tx, ack_rx) = mpsc::sync_channel::<Result<(), String>>(1);
            let send_res = tx.send(OrderflowPayloadsCmd::Close(ack_tx));
            drop(tx);
            match send_res {
                Ok(()) => match ack_rx.recv() {
                    Ok(res) => close_res = res,
                    Err(_) => {
                        close_res =
                            Err("orderflow payloads.jsonl close ack channel closed".to_string());
                    }
                },
                Err(_) => {
                    close_res = Err(
                        "orderflow payloads.jsonl writer exited before close".to_string(),
                    );
                }
            }
        }
        if let Some(handle) = worker_opt {
            if handle.join().is_err() && close_res.is_ok() {
                close_res = Err("orderflow payloads.jsonl writer thread panicked".to_string());
            }
        }
        close_res
    }
}

impl Drop for AsyncOrderflowPayloadsWriter {
    fn drop(&mut self) {
        let _ = self.flush_and_close();
    }
}

/// Unified `live | replay | accept` telemetry & journal sink owning all 8 Stage 6.5.4 artifacts
/// and the ordered 5-step `SIGTERM` graceful shutdown sequence.
pub struct UnifiedTelemetrySink {
    contract: RunDirContract,
    clock: Arc<dyn RuntimeClock>,
    entry_mode: EntryMode,
    run_id: String,
    chain_id: u64,
    orderflow_enabled: bool,
    routes_enabled: bool,
    shadow_enabled: bool,
    is_dry_run: AtomicBool,
    binary_git_sha: Mutex<String>,
    drain_timeout: Duration,
    live_log_file: Mutex<fs::File>,
    sqlite: FlightRecorderSqlite,
    flight_recorder_bin: Mutex<Option<FlightRecorderCore>>,
    state_stream_journal: Mutex<Option<JournalActor>>,
    orderflow_journal: Mutex<Option<OrderflowJournalWriter>>,
    orderflow_payloads_writer: Mutex<Option<AsyncOrderflowPayloadsWriter>>,
    checkpoint_sink: Option<Arc<CheckpointAuditSink>>,
    routes_writer: Mutex<Option<RoutesJsonlWriter>>,
    shadow_writer: Mutex<Option<ShadowJsonlWriter>>,
    lifecycle_ownership: Mutex<LifecycleOwnershipState>,
    profitability_four_dim: Mutex<ProfitabilityFourDimTracker>,
    cutover_segments: Mutex<Vec<CutoverSegmentTelemetry>>,
    startup_identity: Mutex<Option<(String, Option<String>)>>,
    recorded_io_errors: Arc<Mutex<Vec<String>>>,
    extra_required_artifacts: Mutex<BTreeSet<String>>,
    last_manifest: Mutex<Option<RunArtifactsManifest>>,
    direct_disposition_trace_seq: AtomicI64,
    shutdown_coordinator: Arc<ShutdownCoordinator>,
}

impl UnifiedTelemetrySink {
    /// Opens a minimal unified sink (backward-compatible R0-B constructor using `SystemClock`).
    pub fn open(contract: RunDirContract) -> Result<Self, String> {
        Self::open_with_config(UnifiedTelemetryConfig::minimal(
            contract,
            Arc::new(SystemClock),
        ))
    }

    /// Opens a fully-configured unified telemetry sink with injected `RuntimeClock` and optional
    /// integrated `JournalActor`, `OrderflowJournalWriter`, `FlightRecorderCore`, `RoutesJsonlWriter`,
    /// and `ShadowJsonlWriter`.
    pub fn open_with_config(cfg: UnifiedTelemetryConfig) -> Result<Self, String> {
        fs::create_dir_all(&cfg.contract.run_dir).map_err(|e| {
            format!(
                "failed to create run_dir {}: {e}",
                cfg.contract.run_dir.display()
            )
        })?;
        set_dir_0700(&cfg.contract.run_dir);

        assert_not_harness_owned(&cfg.contract.run_dir, &cfg.contract.live_log)?;
        let live_log_file = open_live_log_0600(&cfg.contract.live_log)
            .map_err(|e| format!("failed to open {}: {e}", cfg.contract.live_log.display()))?;
        let sqlite = FlightRecorderSqlite::open(&cfg.contract.flight_recorder_sqlite)?;

        let flight_recorder_bin = if cfg.enable_flight_recorder_bin {
            Some(FlightRecorderCore::open(
                cfg.contract.flight_recorder_dir.clone(),
                DEFAULT_QUEUE_CAPACITY,
                DEFAULT_MAX_SEGMENT_BYTES,
            )?)
        } else {
            None
        };

        let state_stream_journal = if cfg.enable_state_stream_journal {
            let mut jcfg = JournalDiskWriterConfig::new(
                cfg.contract.state_stream_frames_base.clone(),
                cfg.contract.run_dir.clone(),
            );
            jcfg.run_id = Some(cfg.run_id.clone());
            if let Some(max_seg) = cfg.state_stream_max_segment_bytes {
                jcfg.max_segment_bytes = max_seg.max(256);
            }
            Some(JournalActor::open(jcfg)?)
        } else {
            None
        };

        let orderflow_journal = if cfg.enable_orderflow_journal {
            Some(OrderflowJournalWriter::open(
                cfg.contract.orderflow_journal_dir.clone(),
                cfg.run_id.clone(),
            )?)
        } else {
            None
        };

        let now_ms = cfg.clock.now_unix_ms();
        let routes_writer = if cfg.enable_routes_jsonl {
            let nonce_suffix = new_run_uuid();
            Some(RoutesJsonlWriter::open(
                &cfg.contract.run_dir,
                cfg.contract.routes_jsonl.clone(),
                cfg.contract.routes_jsonl_lock.clone(),
                now_ms,
                &nonce_suffix[..12],
            )?)
        } else {
            None
        };

        let shadow_writer = if cfg.enable_shadow_jsonl {
            Some(ShadowJsonlWriter::open(
                &cfg.contract.run_dir,
                cfg.contract.shadow_jsonl.clone(),
            )?)
        } else {
            None
        };

        let mut initial_extra_artifacts = BTreeSet::new();
        let checkpoint_sink = if cfg.enable_checkpoint_audit
            && !cfg.contract.run_dir.as_os_str().is_empty()
        {
            let cp = CheckpointAuditSink::open_in_run_dir(
                &cfg.contract.run_dir,
                cfg.is_dry_run,
                &cfg.binary_git_sha,
            )?;
            initial_extra_artifacts.insert(CHECKPOINTS_JSONL_FILENAME.to_string());
            Some(Arc::new(cp))
        } else {
            None
        };
        let initial_sha = {
            let clean = scrub_log_secrets(cfg.binary_git_sha.trim())
                .replace(char::is_whitespace, "_");
            if clean.is_empty() {
                "unknown".to_string()
            } else {
                clean
            }
        };

        Ok(Self {
            contract: cfg.contract,
            clock: cfg.clock,
            entry_mode: cfg.entry_mode,
            run_id: cfg.run_id,
            chain_id: cfg.chain_id,
            orderflow_enabled: cfg.enable_orderflow_journal,
            routes_enabled: cfg.enable_routes_jsonl,
            shadow_enabled: cfg.enable_shadow_jsonl,
            is_dry_run: AtomicBool::new(cfg.is_dry_run),
            binary_git_sha: Mutex::new(initial_sha),
            drain_timeout: cfg.drain_timeout,
            live_log_file: Mutex::new(live_log_file),
            sqlite,
            flight_recorder_bin: Mutex::new(flight_recorder_bin),
            state_stream_journal: Mutex::new(state_stream_journal),
            orderflow_journal: Mutex::new(orderflow_journal),
            orderflow_payloads_writer: Mutex::new(None),
            checkpoint_sink,
            routes_writer: Mutex::new(routes_writer),
            shadow_writer: Mutex::new(shadow_writer),
            lifecycle_ownership: Mutex::new(LifecycleOwnershipState::default()),
            profitability_four_dim: Mutex::new(ProfitabilityFourDimTracker::default()),
            cutover_segments: Mutex::new(Vec::new()),
            startup_identity: Mutex::new(None),
            recorded_io_errors: Arc::new(Mutex::new(Vec::new())),
            extra_required_artifacts: Mutex::new(initial_extra_artifacts),
            last_manifest: Mutex::new(None),
            direct_disposition_trace_seq: AtomicI64::new(1_000_000_000),
            shutdown_coordinator: Arc::new(ShutdownCoordinator::new()),
        })
    }

    fn record_io_error(&self, err: impl Into<String>) {
        let mut guard = self
            .recorded_io_errors
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        guard.push(err.into());
    }

    /// Returns any send/flush/write errors observed prior to or during shutdown (`P1-07`).
    pub fn recorded_io_errors(&self) -> Vec<String> {
        self.recorded_io_errors
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    /// Companion lossless JSONL provenance writer (`G-03`): appends real victim `raw_tx`,
    /// `simulated_call`, `mev_share_hint_json`, or `raw_json` into `orderflow-journal/payloads.jsonl`
    /// (`0600`) alongside the 48-byte binary journal so replay is 100% lossless!
    pub fn record_orderflow_payload_provenance(
        &self,
        record: &OrderflowPayloadProvenanceRecord,
    ) -> Result<(), String> {
        if !self.orderflow_enabled {
            return Ok(());
        }
        let has_raw_tx = record
            .raw_tx_hex
            .as_deref()
            .is_some_and(|s| !s.trim().is_empty() && s.trim() != "0x");
        let has_simulated_call = record.simulated_call.is_some();
        let has_mev_share = record
            .mev_share_hint_json
            .as_deref()
            .is_some_and(|s| !s.trim().is_empty() && s.trim() != "{}" && s.trim() != "[]");
        let has_raw_json = record
            .raw_json
            .as_deref()
            .is_some_and(|s| !s.trim().is_empty() && s.trim() != "{}");
        if !has_raw_tx && !has_simulated_call && !has_mev_share && !has_raw_json {
            return Err(
                "orderflow payload provenance requires non-empty raw_tx_hex, simulated_call, mev_share_hint_json, or raw_json"
                    .to_string(),
            );
        }

        let payloads_path = self
            .contract
            .orderflow_journal_dir
            .join(ORDERFLOW_PAYLOADS_FILENAME);
        assert_not_harness_owned(&self.contract.run_dir, &payloads_path)?;

        let line = serde_json::to_string(record)
            .map_err(|e| format!("serialize orderflow payload provenance failed: {e}"))?;

        let mut guard = self
            .orderflow_payloads_writer
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if guard.is_none() {
            let writer = AsyncOrderflowPayloadsWriter::open(
                &self.contract.orderflow_journal_dir,
                &payloads_path,
                Arc::clone(&self.recorded_io_errors),
            )?;
            *guard = Some(writer);
        }
        if let Some(ref writer) = *guard {
            writer.enqueue_line(line)?;
        }
        drop(guard);

        self.register_required_artifact(format!("orderflow-journal/{ORDERFLOW_PAYLOADS_FILENAME}"));
        Ok(())
    }

    /// Synchronously flushes all queued records in the async `orderflow-journal/payloads.jsonl`
    /// writer to disk without closing it (`P1-2`).
    pub fn flush_orderflow_payloads(&self) -> Result<(), String> {
        let guard = self
            .orderflow_payloads_writer
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(ref writer) = *guard {
            writer.flush()?;
        }
        Ok(())
    }

    /// Convenience helper building and writing an [`OrderflowPayloadProvenanceRecord`] (`G-03`).
    #[allow(clippy::too_many_arguments)]
    pub fn record_orderflow_payload_provenance_raw(
        &self,
        source: OrderflowTxSource,
        head_block: u64,
        target_block: Option<u64>,
        tx_hash: [u8; 32],
        raw_tx: Option<&[u8]>,
        simulated_call: Option<mev_contracts::SimulatedCallPayload>,
        mev_share_hint_json: Option<&str>,
        raw_json: Option<&str>,
    ) -> Result<(), String> {
        let rec = OrderflowPayloadProvenanceRecord {
            schema_version: ORDERFLOW_PAYLOAD_PROVENANCE_SCHEMA_VERSION,
            stream_source: source.as_str().to_string(),
            head_block,
            target_block,
            observed_at_ms: self.clock.now_unix_ms(),
            tx_hash: Some(format!("0x{}", hex::encode(tx_hash))),
            raw_tx_hex: raw_tx
                .filter(|b| !b.is_empty())
                .map(|b| format!("0x{}", hex::encode(b))),
            raw_json: raw_json.map(scrub_log_secrets),
            simulated_call,
            mev_share_hint_json: mev_share_hint_json.map(scrub_log_secrets),
        };
        self.record_orderflow_payload_provenance(&rec)
    }

    fn record_orderflow_tx_admitted_in_journal(
        &self,
        head_block: u64,
        source: OrderflowTxSource,
        tx_hash: [u8; 32],
        observed_at_ms: u64,
    ) -> Result<(), String> {
        let mut guard = self
            .orderflow_journal
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(ref mut of) = *guard {
            if let Err(err) = of.record_tx_admitted(head_block, source, tx_hash, observed_at_ms) {
                let msg = format!("orderflow_journal record_tx_admitted failed: {err}");
                self.record_io_error(msg.clone());
                return Err(msg);
            }
        }
        Ok(())
    }

    pub fn entry_mode(&self) -> EntryMode {
        self.entry_mode
    }

    pub fn run_id(&self) -> &str {
        &self.run_id
    }

    pub fn chain_id(&self) -> u64 {
        self.chain_id
    }

    pub fn clock(&self) -> &dyn RuntimeClock {
        self.clock.as_ref()
    }

    pub fn sqlite(&self) -> &FlightRecorderSqlite {
        &self.sqlite
    }

    pub fn shutdown_coordinator(&self) -> Arc<ShutdownCoordinator> {
        Arc::clone(&self.shutdown_coordinator)
    }

    /// Registers an in-flight frame evaluation; returns `None` once Step 1 (`StopIngress`) begins.
    pub fn try_begin_in_flight_frame(&self) -> Option<InFlightFrameGuard> {
        self.shutdown_coordinator.try_begin_frame()
    }

    pub fn recorded_dispositions(&self) -> Vec<WaveDisposition> {
        self.lifecycle_ownership
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .dispositions
            .clone()
    }

    /// Returns the number of profitable frames currently staged and awaiting single-owner
    /// [`TelemetryAndJournal::record_wave_disposition`] finalization.
    pub fn pending_profitable_frame_count(&self) -> usize {
        self.lifecycle_ownership
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .pending_profitable
            .len()
    }

    /// Ensures `<run_dir>/price-continuation` exists with `0700` permissions (never touches harness files).
    pub fn ensure_price_continuation_dir(&self) -> Result<(), String> {
        assert_not_harness_owned(&self.contract.run_dir, &self.contract.price_continuation_dir)?;
        fs::create_dir_all(&self.contract.price_continuation_dir).map_err(|e| {
            format!(
                "failed to create {}: {e}",
                self.contract.price_continuation_dir.display()
            )
        })?;
        set_dir_0700(&self.contract.price_continuation_dir);
        self.register_required_artifact("price-continuation");
        Ok(())
    }

    /// Registers a relative searcher-owned artifact path to be included in `run-artifacts-manifest.json`.
    pub fn register_required_artifact(&self, rel_path: impl Into<String>) {
        let rel = rel_path.into();
        if let Ok(mut guard) = self.extra_required_artifacts.lock() {
            guard.insert(rel);
        }
    }

    /// Returns the last persisted `RunArtifactsManifest` generated during Step 3/4 shutdown.
    pub fn last_run_artifacts_manifest(&self) -> Option<RunArtifactsManifest> {
        self.last_manifest
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    /// Emits a `CP-1..CP-5` checkpoint audit record into `<run_dir>/checkpoints.jsonl` via
    /// non-blocking `try_send`. No-op if checkpoint auditing is disabled.
    pub fn record_checkpoint(&self, mut record: CheckpointRecordV1) {
        let Some(ref cp) = self.checkpoint_sink else {
            return;
        };
        if record.ts_ms == 0 {
            record.ts_ms = self.clock.now_unix_ms();
        }
        let _ = cp.record(record);
    }

    /// Builds a [`CheckpointRecordV1`] pre-populated with this sink's stored `mode`
    /// (`live | dryrun`) and `binary_git_sha`.
    pub fn new_checkpoint_record(
        &self,
        checkpoint: CheckpointKind,
        source: CheckpointSource,
        ts_ms: u64,
        block_number: u64,
        stream_name: impl Into<String>,
    ) -> CheckpointRecordV1 {
        CheckpointRecordV1::new(
            checkpoint,
            self.checkpoint_run_mode(),
            source,
            if ts_ms == 0 {
                self.clock.now_unix_ms()
            } else {
                ts_ms
            },
            block_number,
            self.binary_git_sha(),
            stream_name,
        )
    }

    /// Returns a cloned `Arc<CheckpointAuditSink>` handle when checkpoint auditing is enabled,
    /// allowing submitters (`wave_sink.rs`) or auxiliary workers to emit `CP-5` directly via
    /// a lightweight handle or callback without coupling `mev-submitter` to `mev-core`.
    pub fn checkpoint_sink_handle(&self) -> Option<Arc<CheckpointAuditSink>> {
        self.checkpoint_sink.as_ref().map(Arc::clone)
    }

    /// Returns a crate-decoupled [`CheckpointAuditEmitter`] trait object handle (`mev-contracts`)
    /// backed by `<run_dir>/checkpoints.jsonl` when checkpoint auditing is enabled.
    pub fn checkpoint_emitter(&self) -> Option<Arc<dyn CheckpointAuditEmitter>> {
        self.checkpoint_sink.as_ref().map(CheckpointAuditSink::as_emitter)
    }

    /// Returns a lightweight closure callback handle backed by `<run_dir>/checkpoints.jsonl`
    /// when checkpoint auditing is enabled.
    pub fn checkpoint_emit_callback(&self) -> Option<CheckpointEmitCallback> {
        self.checkpoint_sink
            .as_ref()
            .map(CheckpointAuditSink::as_emit_callback)
    }

    /// Synchronously flushes all queued checkpoint records to `<run_dir>/checkpoints.jsonl`.
    pub fn flush_checkpoints(&self) -> Result<(), String> {
        if let Some(ref cp) = self.checkpoint_sink {
            cp.flush()?;
        }
        Ok(())
    }

    /// Returns whether this sink is configured in dry-run mode.
    #[inline]
    pub fn is_dry_run(&self) -> bool {
        self.is_dry_run.load(Ordering::Acquire)
    }

    /// Returns the canonical [`CheckpointRunMode`] (`"live" | "dryrun"`) stored on this sink.
    #[inline]
    pub fn checkpoint_run_mode(&self) -> CheckpointRunMode {
        CheckpointRunMode::from_is_dry_run(self.is_dry_run())
    }

    /// Returns the compile-time `binary_git_sha` stored on this sink.
    pub fn binary_git_sha(&self) -> String {
        self.binary_git_sha
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    /// Flushes and cleanly closes `<run_dir>/checkpoints.jsonl` and executes idempotent 5-step
    /// ordered shutdown.
    pub fn shutdown(&self) -> Result<(), String> {
        let mut errs = Vec::new();
        if let Err(err) = self.execute_ordered_shutdown_with_hooks(false, || {}, |_| Ok(())) {
            errs.push(err);
        }
        if let Some(ref cp) = self.checkpoint_sink {
            if let Err(err) = cp.shutdown() {
                if !errs.contains(&err) {
                    errs.push(err);
                }
            }
        }
        if errs.is_empty() {
            Ok(())
        } else {
            Err(errs.join("; "))
        }
    }

    /// Emits the canonical affirmative dry-run / entry-mode bootstrap line identically across `live | replay | accept`.
    pub fn emit_bootstrap_mode_marker(&self, mode: EntryMode, dry_run: bool) -> Result<(), String> {
        self.is_dry_run.store(dry_run, Ordering::Release);
        if let Some(ref cp) = self.checkpoint_sink {
            cp.set_is_dry_run(dry_run);
        }
        let line = format_bootstrap_mode_line(mode, dry_run, &self.run_id);
        self.emit_live_log_line(&line)
    }

    /// Emits a validated seg-0 `policy` record carrying all 6+2 C08 identity fields to `state-stream-frames.jsonl`.
    pub fn emit_state_stream_policy(
        &self,
        identity: &JournalRunIdentity,
        stream_name: Option<&str>,
        policy_bag: Option<CoreNode>,
    ) -> Result<(), String> {
        validate_journal_identity(&self.run_id, self.chain_id, identity)?;
        let guard = self
            .state_stream_journal
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let journal = guard
            .as_ref()
            .ok_or_else(|| "state_stream_journal is not enabled on this sink".to_string())?;
        let mut obj = CoreObj::new("policy")
            .s("runId", &self.run_id)
            .u("chainId", self.chain_id)
            .s("releaseCommit", identity.release_commit.trim())
            .s("l0PricingKernelId", identity.l0_pricing_kernel_id.trim())
            .s("l1FamilyFingerprint", identity.l1_family_fingerprint.trim())
            .s(
                "runtimeInputEdgeSha256",
                identity.runtime_input_edge_sha256.trim(),
            )
            .s("botvmAddress", identity.botvm_address.trim().to_ascii_lowercase())
            .s("botvmCodeHash", identity.botvm_code_hash.trim());
        if let Some(stream) = stream_name {
            obj = obj.s("streamName", stream);
        }
        if let Some(bag) = policy_bag {
            obj = obj.n("policy", bag);
        }
        let now_ms = self.clock.now_unix_ms();
        if !journal.send_record(obj.build(), now_ms) {
            return Err("JournalActor rejected seg-0 policy record".to_string());
        }
        Ok(())
    }

    /// Records a canonical block head observation into `orderflow-journal/`.
    pub fn record_orderflow_head_observed(
        &self,
        head_block: u64,
        block_hash: [u8; 32],
        flags: OrderflowHeadFlags,
    ) -> Result<(), String> {
        let mut guard = self
            .orderflow_journal
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(ref mut of) = *guard {
            of.record_head_observed(head_block, block_hash, flags, self.clock.now_unix_ms())?;
        }
        Ok(())
    }

    /// Records state-stream frame ingress atomically across:
    /// 1) `state-stream-frames.jsonl` (`frame` record with redacted `wsUrl`),
    /// 2) `orderflow-journal/` (`state_stream_address_observed` deduplicated per first-seen), and
    /// 3) `flight-recorder/index.sqlite` (`S0_INGRESS` + optional `L08` `state_stream_priced_addresses`).
    #[allow(clippy::too_many_arguments)]
    pub fn record_state_stream_frame_ingress(
        &self,
        trace_id: i64,
        snap: &StreamFrameSnapshot,
        raw_ws_url: &str,
        parent_block: u64,
        parent_block_hash: &str,
        emit_l08_priced_addresses: bool,
    ) -> Result<(), String> {
        self.record_state_stream_frame_ingress_with_timestamps(
            trace_id,
            snap,
            snap.received_at_ms.max(0.0) as u64,
            snap.earliest_expires_at_ms.max(0.0) as u64,
            raw_ws_url,
            parent_block,
            parent_block_hash,
            emit_l08_priced_addresses,
        )
    }

    /// Zero-clone variant of [`Self::record_state_stream_frame_ingress`] taking explicit
    /// `(received_at_ms, earliest_expires_at_ms)` overrides so hot-path evaluation never
    /// deep-clones [`StreamFrameSnapshot`], producing byte-identical JSONL / orderflow / SQLite
    /// output.
    #[allow(clippy::too_many_arguments)]
    pub fn record_state_stream_frame_ingress_with_timestamps(
        &self,
        trace_id: i64,
        snap: &StreamFrameSnapshot,
        received_at_ms: u64,
        earliest_expires_at_ms: u64,
        raw_ws_url: &str,
        parent_block: u64,
        parent_block_hash: &str,
        emit_l08_priced_addresses: bool,
    ) -> Result<(), String> {
        let safe_ws_url = redact_ws_url(raw_ws_url);
        let target_block = snap.target_block.unwrap_or(parent_block + 1);

        // 1. State-stream JSONL `frame` record
        {
            let guard = self
                .state_stream_journal
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if let Some(ref journal) = *guard {
                let frame_node = CoreObj::new("frame")
                    .s("runId", &self.run_id)
                    .s("streamName", &snap.stream_name)
                    .u("connectionEpoch", snap.connection_epoch)
                    .u("seq", snap.seq)
                    .u("targetBlock", target_block)
                    .u("parentBlock", parent_block)
                    .s("parentBlockHash", parent_block_hash)
                    .n(
                        "frame",
                        snapshot_to_core_node_with_timestamps(
                            snap,
                            &safe_ws_url,
                            received_at_ms,
                            earliest_expires_at_ms,
                        ),
                    )
                    .build();
                if !journal.send_frame(
                    &snap.stream_name,
                    snap.connection_epoch,
                    snap.seq,
                    frame_node,
                    received_at_ms,
                ) {
                    let msg = format!(
                        "JournalActor send_frame dropped {}:{}",
                        snap.stream_name, snap.seq
                    );
                    self.record_io_error(msg.clone());
                    return Err(msg);
                }
            }
        }

        // 2. Orderflow 48B binary journal address observations
        {
            let mut guard = self
                .orderflow_journal
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if let Some(ref mut of) = *guard {
                let _ = of.record_state_stream_frame_addresses(
                    target_block,
                    &snap.stream_name,
                    &snap.priced_addresses,
                    &snap.state_diff_addresses,
                    &snap.withdrawn_addresses,
                    received_at_ms,
                )?;
            }
        }

        // 3. Flight-recorder SQLite `S0_INGRESS` (+ optional L08 `state_stream_priced_addresses`)
        let src = source_kind_from_name(&snap.stream_name) as u8;
        let key_hex = format!(
            "0x{}",
            hex::encode(encode_victim_key_prefix(&format!(
                "{}:{}",
                snap.stream_name, snap.seq
            )))
        );
        self.record_trace_event(&SqlTraceEventRow {
            trace_id,
            timestamp_ns: format!("{received_at_ms}000000"),
            elapsed_us: 200,
            target_block: i64::try_from(target_block).unwrap_or(i64::MAX),
            stage_id: i64::from(StageId::S0Ingress as u8),
            stage_name: stage_name_by_id(StageId::S0Ingress as u8),
            source_kind: i64::from(src),
            source_name: source_name_by_kind(src),
            stall_code: i64::from(StallCode::Ok as u16),
            stall_name: stall_name_by_code(StallCode::Ok as u16),
            is_terminal: 0,
            victim_key: key_hex,
            victim_tx_hash: None,
            stream_name: Some(snap.stream_name.clone()),
            stream_seq: Some(i64::try_from(snap.seq).unwrap_or(i64::MAX)),
            outcome: None,
            gross_wei: None,
            net_wei: None,
            onchain_winner_tx: None,
            postmortem_verdict: None,
            payload_json: Some(format!(
                "{{\"connectionEpoch\":{}}}",
                snap.connection_epoch
            )),
        })?;

        if emit_l08_priced_addresses && !snap.priced_addresses.is_empty() {
            let l08_row = make_state_stream_priced_addresses_row(
                trace_id,
                &snap.stream_name,
                snap.connection_epoch,
                snap.seq,
                target_block,
                received_at_ms,
                &snap.priced_addresses,
            )?;
            self.record_trace_event(&l08_row)?;
        }

        Ok(())
    }

    /// Records a Point 1 (`C12.1`) 7-segment cutover timing observation into `live.log`
    /// (`[searcher/cutover-segments] ...`) and retains it for the run summary artifact.
    pub fn record_cutover_segments(&self, seg: &CutoverSegmentTelemetry) -> Result<(), String> {
        let line = format_cutover_segments_line(seg);
        self.emit_live_log_line(&line)?;
        let mut guard = self
            .cutover_segments
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        guard.push(seg.clone());
        Ok(())
    }

    /// Returns a snapshot of all recorded Point 1 cutover segment records (`C12.1`).
    pub fn cutover_segments_snapshot(&self) -> Vec<CutoverSegmentTelemetry> {
        self.cutover_segments
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    /// Records the Point 7 (`C12.1`) compile-time binary identity (`MEV_BINARY_GIT_SHA`) and
    /// optional ready-manifest commit into `live.log` (`[searcher/binary-identity] ...`) and
    /// retains it for `causal-telemetry-summary.json`.
    pub fn record_startup_identity(
        &self,
        binary_git_sha: &str,
        ready_manifest_commit: Option<&str>,
    ) -> Result<(), String> {
        let line = format_startup_identity_line(binary_git_sha, ready_manifest_commit);
        self.emit_live_log_line(&line)?;
        let clean_bin = scrub_log_secrets(binary_git_sha.trim()).replace(char::is_whitespace, "_");
        let bin_val = if clean_bin.is_empty() {
            "unknown".to_string()
        } else {
            clean_bin
        };
        let clean_manifest = ready_manifest_commit
            .map(|s| scrub_log_secrets(s.trim()).replace(char::is_whitespace, "_"))
            .filter(|s| !s.is_empty());
        *self
            .binary_git_sha
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = bin_val.clone();
        if let Some(ref cp) = self.checkpoint_sink {
            cp.set_binary_git_sha(&bin_val);
        }
        *self
            .startup_identity
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = Some((bin_val, clean_manifest));
        Ok(())
    }

    /// Returns the Point 7 (`C12.1`) 4-dimensional profitability rollup (overall + per-stream).
    pub fn profitability_four_dim_summary(&self) -> ProfitabilityFourDimSummary {
        self.profitability_four_dim
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .summary()
    }

    /// Atomically writes `<run_dir>/causal-telemetry-summary.json` (`0600`) carrying the 4-dim
    /// profitability rollup, startup binary identity, and cutover segments, registering it in
    /// `run-artifacts-manifest.json` (`C12.1`).
    pub fn write_causal_telemetry_summary(&self) -> Result<CausalTelemetrySummaryArtifact, String> {
        let artifact = self.build_causal_telemetry_summary_artifact(self.clock.now_unix_ms());
        let out_path = self.contract.run_dir.join(CAUSAL_TELEMETRY_SUMMARY_FILENAME);
        let nonce = format!("{}-{}", std::process::id(), self.clock.now_unix_ms());
        artifact.write_to_file(&self.contract.run_dir, &out_path, &nonce)?;
        self.register_required_artifact(CAUSAL_TELEMETRY_SUMMARY_FILENAME);
        self.refresh_post_shutdown_manifest_with_artifact(CAUSAL_TELEMETRY_SUMMARY_FILENAME)?;
        Ok(artifact)
    }

    fn build_causal_telemetry_summary_artifact(
        &self,
        generated_at_ms: u64,
    ) -> CausalTelemetrySummaryArtifact {
        let (binary_git_sha, ready_manifest_commit) = self
            .startup_identity
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
            .map(|(b, m)| (Some(b), m))
            .unwrap_or((None, None));
        let profitability_four_dim = self.profitability_four_dim_summary();
        let cutover_segments = self.cutover_segments_snapshot();
        CausalTelemetrySummaryArtifact::build(
            &self.run_id,
            generated_at_ms,
            binary_git_sha,
            ready_manifest_commit,
            profitability_four_dim,
            cutover_segments,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn emit_s4_s5_trace_rows(
        &self,
        trace_id: i64,
        stream_name: &str,
        connection_epoch: u64,
        seq: u64,
        target_block: u64,
        outcome_str: &str,
        log_record: &StateStreamLogRecord,
        causal: Option<&CausalStageTelemetry>,
    ) -> Result<(), String> {
        let src = source_kind_from_name(stream_name) as u8;
        let key_hex = format!(
            "0x{}",
            hex::encode(encode_victim_key_prefix(&format!("{stream_name}:{seq}")))
        );
        // C12.1: NEVER emit synthetic `received_at_ms + sid` timestamps! Always use real
        // monotonic timestamps from `CausalStageTelemetry` or anchored cumulative ns from
        // `eval_started_at_ms`, preserving `S4 <= S5 <= S6 <= S7EvGate <= S9`.
        let ts = resolve_stage_timestamps_ns(log_record, causal);
        let r2_elapsed_us = causal
            .and_then(|c| match (c.r2_start_ns, c.r2_end_ns) {
                (Some(s), Some(e)) if e >= s => Some(((e - s) / 1_000) as i64),
                _ => None,
            })
            .unwrap_or_else(|| (log_record.r2_ms * 1000.0).round() as i64)
            .max(1);
        let enum_elapsed_us = causal
            .and_then(|c| match (c.enum_start_ns, c.enum_end_ns) {
                (Some(s), Some(e)) if e >= s => Some(((e - s) / 1_000) as i64),
                _ => None,
            })
            .unwrap_or_else(|| (log_record.enum_ms * 1000.0).round() as i64)
            .max(1);

        let base_payload = format!("{{\"connectionEpoch\":{connection_epoch}}}");
        let mut stages: Vec<(StageId, u64, i64, String)> = vec![
            (
                StageId::S4R2Probe,
                ts.s4_r2_ns,
                r2_elapsed_us,
                base_payload.clone(),
            ),
            (
                StageId::S5Enum,
                ts.s5_enum_ns,
                enum_elapsed_us,
                base_payload.clone(),
            ),
        ];

        if let Some(c) = causal {
            let r3a_elapsed_us = match (c.r3a_start_ns, c.r3a_end_ns) {
                (Some(s), Some(e)) if e >= s => ((e - s) / 1_000) as i64,
                _ => (log_record.r3a_ms * 1000.0).round() as i64,
            }
            .max(1);
            let settle_elapsed_us = match (c.settle_start_ns, c.settle_end_ns) {
                (Some(s), Some(e)) if e >= s => ((e - s) / 1_000) as i64,
                _ => i64::try_from(c.settle_us).unwrap_or(i64::MAX),
            }
            .max(1);
            let causal_payload = serde_json::to_string(&serde_json::json!({
                "connectionEpoch": connection_epoch,
                "causal": c,
            }))
            .unwrap_or_else(|_| base_payload.clone());
            stages.push((
                StageId::S6R3aSize,
                ts.s6_r3a_ns,
                r3a_elapsed_us,
                base_payload,
            ));
            // Preserve `StageId::S7EvGate` exact variant name and numeric ID (`7`, `"S7_EV_GATE"`).
            stages.push((
                StageId::S7EvGate,
                ts.s7_ev_gate_ns,
                settle_elapsed_us,
                causal_payload,
            ));
        }

        for (stage, timestamp_ns, elapsed_us, payload_json) in stages {
            let sid = stage as u8;
            self.record_trace_event(&SqlTraceEventRow {
                trace_id,
                timestamp_ns: timestamp_ns.to_string(),
                elapsed_us,
                target_block: i64::try_from(target_block).unwrap_or(i64::MAX),
                stage_id: i64::from(sid),
                stage_name: stage_name_by_id(sid),
                source_kind: i64::from(src),
                source_name: source_name_by_kind(src),
                stall_code: i64::from(StallCode::Ok as u16),
                stall_name: stall_name_by_code(StallCode::Ok as u16),
                is_terminal: 0,
                victim_key: key_hex.clone(),
                victim_tx_hash: None,
                stream_name: Some(stream_name.to_string()),
                stream_seq: Some(i64::try_from(seq).unwrap_or(i64::MAX)),
                outcome: Some(outcome_str.to_string()),
                gross_wei: None,
                net_wei: None,
                onchain_winner_tx: None,
                postmortem_verdict: None,
                payload_json: Some(payload_json),
            })?;
        }
        Ok(())
    }

    /// Stages a profitable frame's evaluation context (`S4/S5` non-terminal telemetry ONLY) while
    /// reserving terminal `frame_lifecycle`, `frame_submitted_mark`, and `S9_SIGN_WIRE` emission
    /// EXCLUSIVELY for [`TelemetryAndJournal::record_wave_disposition`] (zero steal races).
    pub fn stage_profitable_frame_for_disposition(
        &self,
        pending: PendingProfitableFrame,
    ) -> Result<(), String> {
        self.stage_profitable_frame_for_disposition_with_causal(pending, None)
    }

    /// Additive `C12.1` variant of [`Self::stage_profitable_frame_for_disposition`] attaching
    /// optional 7-point [`CausalStageTelemetry`] for real monotonic `S4..S9` timestamps and
    /// structured causal `live.log` fields.
    pub fn stage_profitable_frame_for_disposition_with_causal(
        &self,
        pending: PendingProfitableFrame,
        causal: Option<&CausalStageTelemetry>,
    ) -> Result<(), String> {
        self.stage_profitable_frame_for_disposition_with_causal_and_shadow_extras(
            pending, causal, None,
        )
    }

    /// Additive `C13-2` variant of [`Self::stage_profitable_frame_for_disposition_with_causal`]
    /// attaching optional flattened [`StateStreamShadowExtras`] (`packedCycles`, `winnerKind`,
    /// `gasLimit`) persisted onto `state-stream-shadow.jsonl` upon disposition finalization.
    pub fn stage_profitable_frame_for_disposition_with_causal_and_shadow_extras(
        &self,
        pending: PendingProfitableFrame,
        causal: Option<&CausalStageTelemetry>,
        shadow_extras: Option<&StateStreamShadowExtras>,
    ) -> Result<(), String> {
        if pending.log_record.outcome != StateStreamEvalOutcome::ProfitableOpportunity {
            return Err(format!(
                "stage_profitable_frame_for_disposition requires ProfitableOpportunity outcome, got '{}'",
                pending.log_record.outcome.as_str()
            ));
        }
        let slot_uuid = pending
            .shadow_record
            .as_ref()
            .map(|s| s.replacement_uuid.as_str())
            .unwrap_or("");
        let key: DispositionKey = canonical_disposition_key(
            &pending.stream_name,
            pending.connection_epoch,
            pending.seq,
            slot_uuid,
        );
        let is_secondary_slot = key.3 != "slot0";
        let should_emit_s4_s5 = {
            let mut guard = self
                .lifecycle_ownership
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if guard.emitted_terminal.contains(&key) {
                return Err(format!(
                    "terminal frame_lifecycle already emitted for {}:{}:{}:{}",
                    key.0, key.1, key.2, key.3
                ));
            }
            if let std::collections::hash_map::Entry::Vacant(e) =
                guard.pending_profitable.entry(key.clone())
            {
                e.insert(pending.clone());
                if let Some(c) = causal {
                    guard.pending_causal.insert(key.clone(), c.clone());
                }
                if let Some(ex) = shadow_extras {
                    if !ex.is_empty() {
                        guard.pending_shadow_extras.insert(key, ex.clone());
                    }
                }
                true
            } else {
                false
            }
        };
        if should_emit_s4_s5 && !is_secondary_slot {
            self.emit_s4_s5_trace_rows(
                pending.trace_id,
                &pending.stream_name,
                pending.connection_epoch,
                pending.seq,
                pending.target_block,
                pending.log_record.outcome.as_str(),
                &pending.log_record,
                causal,
            )?;
        }
        Ok(())
    }

    /// Completes a state-stream frame across synchronized outputs (`live.log`, `state-stream-frames.jsonl`,
    /// `flight-recorder/index.sqlite`, and `state-stream-shadow.jsonl`).
    ///
    /// **Single-owner profitable invariant (zero steal races)**:
    /// - For profitable frames (`ProfitableOpportunity`), this method NEVER directly writes a terminal
    ///   `frame_lifecycle`, `frame_submitted_mark`, or `S9_SIGN_WIRE`. It stages the frame context and
    ///   delegates terminal emission EXCLUSIVELY to [`TelemetryAndJournal::record_wave_disposition`]
    ///   when `rec.disposition` is present (or leaves it staged for the later `record_wave_disposition`
    ///   callback when `rec.disposition` is `None`).
    /// - For non-profitable frames, this method refuses any `rec.disposition` and claims terminal
    ///   ownership atomically so profitable frames can never be stolen.
    pub fn record_state_stream_frame_complete(
        &self,
        rec: &FrameCompletionRecord,
    ) -> Result<(), String> {
        self.record_completed_frame_with_causal(rec, None)
    }

    /// Additive `C12.1` variant of [`Self::record_state_stream_frame_complete`] carrying optional
    /// 7-point [`CausalStageTelemetry`].
    pub fn record_completed_frame_with_causal(
        &self,
        rec: &FrameCompletionRecord,
        causal: Option<&CausalStageTelemetry>,
    ) -> Result<(), String> {
        let is_profit = rec.log_record.outcome == StateStreamEvalOutcome::ProfitableOpportunity;

        if is_profit {
            self.stage_profitable_frame_for_disposition_with_causal(
                PendingProfitableFrame::from_completion(rec),
                causal,
            )?;
            if let Some(ref disp) = rec.disposition {
                self.record_wave_disposition(disp)?;
            }
            return Ok(());
        }

        if rec.disposition.is_some() {
            return Err(format!(
                "non-profitable frame ({}) must not carry a WaveDisposition",
                rec.log_record.outcome.as_str()
            ));
        }

        let key: DispositionKey =
            canonical_disposition_key(&rec.stream_name, rec.connection_epoch, rec.seq, "");
        let claimed = {
            let mut guard = self
                .lifecycle_ownership
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if guard.pending_profitable.contains_key(&key) {
                return Err(format!(
                    "refusing to steal pending profitable frame {}:{}:{} with non-profitable outcome '{}'",
                    key.0,
                    key.1,
                    key.2,
                    rec.log_record.outcome.as_str()
                ));
            }
            guard.emitted_terminal.insert(key)
        };
        if !claimed {
            return Ok(());
        }

        let now_ms = self.clock.now_unix_ms();
        let outcome_str = rec.log_record.outcome.as_str();

        // 1. Validate & emit `[searcher/state-stream] ...` line to `live.log`
        let log_line = rec.log_record.format_line_with_causal(causal)?;
        self.emit_live_log_line(&log_line)?;

        // 2. Emit non-profitable terminal `frame_lifecycle` into `JournalActor`
        {
            let guard = self
                .state_stream_journal
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if let Some(ref journal) = *guard {
                let enum_bd = CoreObj::empty()
                    .b("usedFrozenClosure", rec.used_frozen_closure)
                    .build();
                let mut lc = CoreObj::new("frame_lifecycle")
                    .s("runId", &self.run_id)
                    .s("streamName", &rec.stream_name)
                    .u("connectionEpoch", rec.connection_epoch)
                    .u("seq", rec.seq)
                    .u("targetBlock", rec.target_block)
                    .u("parentBlock", rec.parent_block)
                    .s("parentBlockHash", &rec.parent_block_hash)
                    .u("receivedAtMs", rec.log_record.received_at_ms)
                    .u("evalStartedAtMs", rec.log_record.eval_started_at_ms)
                    .of("evalMs", Some(rec.log_record.total_ms))
                    .b("isHotFrame", rec.is_hot_frame)
                    .s("lifecycleOutcome", "evaluated")
                    .s("evalOutcome", outcome_str)
                    .n("enumBreakdown", enum_bd)
                    .n(
                        "recordingFacts",
                        journal_core::facts_to_node(&rec.recording_facts),
                    );
                if let Some(ref reason) = rec.log_record.reason {
                    lc = lc.s("reason", scrub_log_secrets(reason));
                }
                if !journal.send_terminal_lifecycle_once(
                    &rec.stream_name,
                    rec.connection_epoch,
                    rec.seq,
                    lc.build(),
                    now_ms,
                ) {
                    self.record_io_error(format!(
                        "JournalActor send_terminal_lifecycle_once failed for {}:{}",
                        rec.stream_name, rec.seq
                    ));
                }
            }
        }

        // 3. Persist S4_R2_PROBE / S5_ENUM (and S6/S7EvGate when causal supplied) to `index.sqlite`
        self.emit_s4_s5_trace_rows(
            rec.trace_id,
            &rec.stream_name,
            rec.connection_epoch,
            rec.seq,
            rec.target_block,
            outcome_str,
            &rec.log_record,
            causal,
        )?;

        // 4. Append shadow record when present
        if let Some(ref shadow) = rec.shadow_record {
            let extras = merge_shadow_extras_with_causal(None, causal);
            if extras.is_empty() {
                self.write_shadow_record(shadow)?;
            } else {
                self.append_state_stream_shadow_with_extras(shadow, &extras)?;
            }
        }

        Ok(())
    }

    fn refresh_post_shutdown_manifest_with_artifact(&self, rel_path: &str) -> Result<(), String> {
        let updated = {
            let mut guard = self.last_manifest.lock().unwrap_or_else(|e| e.into_inner());
            let Some(ref mut manifest) = *guard else {
                return Ok(());
            };
            if !manifest.required_artifacts.iter().any(|r| r == rel_path) {
                manifest.required_artifacts.push(rel_path.to_string());
                manifest.required_artifacts.sort();
            }
            manifest.clone()
        };
        let nonce = format!("{}-{}", std::process::id(), self.clock.now_unix_ms());
        let _ = write_run_artifacts_manifest(&self.contract.run_dir, &updated, &nonce)?;
        Ok(())
    }

    /// Atomically writes `effective-mid-progress.json` (`0600`).
    pub fn write_effective_mid_progress(&self, progress: &EffectiveMidProgress) -> Result<(), String> {
        let nonce = format!("{}-{}", std::process::id(), self.clock.now_unix_ms());
        write_effective_mid_progress(
            &self.contract.run_dir,
            &self.contract.effective_mid_progress,
            progress,
            &nonce,
        )?;
        self.register_required_artifact("effective-mid-progress.json");
        self.refresh_post_shutdown_manifest_with_artifact("effective-mid-progress.json")
    }

    /// Writes a telemetry line into locked `routes.jsonl`.
    pub fn write_route_record(&self, rec: RouteTelemetryRecord) -> Result<(), String> {
        let mut guard = self
            .routes_writer
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let writer = guard
            .as_mut()
            .ok_or_else(|| "routes_jsonl writer is not enabled on this sink".to_string())?;
        writer.append_record(rec)
    }

    /// Writes a shadow submission line into `state-stream-shadow.jsonl`.
    pub fn write_shadow_record(&self, rec: &StateStreamShadowRecord) -> Result<(), String> {
        let mut guard = self
            .shadow_writer
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(ref mut writer) = *guard {
            writer.append_state_stream_shadow(rec)?;
        }
        Ok(())
    }

    /// Writes a shadow submission line with flattened [`StateStreamShadowExtras`] (`packedCycles`,
    /// `winnerKind`, `gasLimit`) into `state-stream-shadow.jsonl` (`C13-2`).
    pub fn append_state_stream_shadow_with_extras(
        &self,
        rec: &StateStreamShadowRecord,
        extras: &StateStreamShadowExtras,
    ) -> Result<(), String> {
        let mut guard = self
            .shadow_writer
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(ref mut writer) = *guard {
            writer.append_state_stream_shadow_with_extras(rec, extras)?;
        }
        Ok(())
    }

    /// Generates and atomically writes `gap-report-v2.json` inside `run_dir` (never touches harness files).
    #[allow(clippy::too_many_arguments)]
    pub fn write_gap_report_v2(
        &self,
        first_block: u64,
        last_block: u64,
        scan_wall_ms: u64,
        atomic_denominator: u64,
        submitted_total: u64,
        we_won_count: u64,
    ) -> Result<GapReportV2, String> {
        let report = GapReportV2::build_from_run_artifacts(
            &self.run_id,
            &self.contract.run_dir,
            &self.sqlite,
            &self.contract.orderflow_journal_dir,
            first_block,
            last_block,
            scan_wall_ms,
            atomic_denominator,
            submitted_total,
            we_won_count,
        )?;
        let out_path = self.contract.run_dir.join("gap-report-v2.json");
        let nonce = format!("{}-{}", std::process::id(), self.clock.now_unix_ms());
        report.write_to_file(&self.contract.run_dir, &out_path, &nonce)?;
        self.register_required_artifact("gap-report-v2.json");
        self.refresh_post_shutdown_manifest_with_artifact("gap-report-v2.json")?;
        Ok(report)
    }

    /// Generates and atomically writes `wide-cap-2000-recall.json` inside `run_dir` matching Stage 0
    /// `wide-cap-propamm-same-frame-recall/v1` schema 1:1 (never touches harness files).
    #[allow(clippy::too_many_arguments)]
    pub fn write_wide_cap_2000_recall(
        &self,
        release_dir: Option<&Path>,
        first_block: u64,
        last_block: u64,
        opportunities: Vec<WideCapRecallOpportunity>,
        non_adapted_or_unresolved: Vec<WideCapNonAdaptedEntry>,
    ) -> Result<WideCap2000RecallReport, String> {
        let now_ms = self.clock.now_unix_ms();
        let report = WideCap2000RecallReport::build(
            &self.run_id,
            &self.contract.run_dir,
            release_dir,
            format_utc_iso8601_ms(now_ms as i64),
            first_block,
            last_block,
            opportunities,
            non_adapted_or_unresolved,
        );
        let out_path = self.contract.run_dir.join("wide-cap-2000-recall.json");
        let nonce = format!("{}-{now_ms}", std::process::id());
        report.write_to_file(&self.contract.run_dir, &out_path, &nonce)?;
        self.register_required_artifact("wide-cap-2000-recall.json");
        self.refresh_post_shutdown_manifest_with_artifact("wide-cap-2000-recall.json")?;
        Ok(report)
    }

    /// Executes the exact 5-step Stage 6.5.4 ordered shutdown sequence with caller hooks for
    /// Step 1 (`stop_feeds`) and Step 2 (`drain_lifecycles`), writing `run-artifacts-manifest.json`
    /// during Step 4 after SQLite checkpointing completes and returning full metrics.
    pub fn execute_ordered_shutdown_with_hooks<F1, F2>(
        &self,
        had_external_gap: bool,
        step1_stop_feeds: F1,
        step2_drain_lifecycles: F2,
    ) -> Result<OrderedShutdownReport, String>
    where
        F1: FnOnce(),
        F2: FnOnce(usize) -> Result<(), String>,
    {
        self.shutdown_coordinator.execute_5_step_with_manifest(
            had_external_gap,
            self.drain_timeout,
            step1_stop_feeds,
            |remaining| {
                let mut step2_errs = Vec::new();
                if let Err(err) = step2_drain_lifecycles(remaining) {
                    step2_errs.push(err);
                }
                let unfinalized_profitable = self.pending_profitable_frame_count();
                {
                    let mut f = self.live_log_file.lock().unwrap_or_else(|e| e.into_inner());
                    if let Err(e) = f.flush() {
                        step2_errs.push(format!("flush live.log during Step 2 failed: {e}"));
                    }
                }
                if !step2_errs.is_empty() {
                    return Err(step2_errs.join("; "));
                }
                Ok(unfinalized_profitable > 0)
            },
            |effective_had_gap| self.step3_flush_journals_and_close_receipts(effective_had_gap),
            || self.step4_commit_flight_recorder_sqlite(),
            |final_had_gap, journal_metrics, orderflow_receipt, sqlite_rows, flush_errors| {
                self.step4_write_run_artifacts_manifest(
                    final_had_gap,
                    journal_metrics,
                    orderflow_receipt,
                    sqlite_rows,
                    flush_errors,
                )
            },
        )
    }

    fn persist_unclean_orderflow_receipt_if_needed(
        &self,
        receipt: &OrderflowJournalCloseReceipt,
        now_ms: u64,
    ) -> Result<(), String> {
        let mut updated = receipt.clone();
        updated.clean = false;
        let json = serde_json::to_string_pretty(&updated)
            .map_err(|e| format!("serialize unclean close receipt failed: {e}"))?;
        let bytes = format!("{json}\n");
        let suffix = format!("{}-{now_ms}-unclean", std::process::id());
        let nested = self
            .contract
            .orderflow_journal_dir
            .join("orderflow-journal-close-receipt.json");
        assert_not_harness_owned(
            &self.contract.run_dir,
            &self.contract.orderflow_journal_close_receipt,
        )?;
        orderflow_journal::write_atomic_0600(
            &self.contract.orderflow_journal_close_receipt,
            bytes.as_bytes(),
            &suffix,
        )?;
        if self.contract.orderflow_journal_dir.is_dir() && nested.exists() {
            let _ = orderflow_journal::write_atomic_0600(&nested, bytes.as_bytes(), &suffix);
        }
        Ok(())
    }

    #[allow(clippy::type_complexity)]
    fn step3_flush_journals_and_close_receipts(
        &self,
        effective_had_gap: bool,
    ) -> Result<
        (
            Option<DiskWriterMetrics>,
            Option<OrderflowJournalCloseReceipt>,
            Vec<String>,
        ),
        String,
    > {
        let now_ms = self.clock.now_unix_ms();
        let mut flush_errors = self.recorded_io_errors();

        // 3a. Flush & close `JournalActor` (`state-stream-frames*.jsonl` -> `recorder_close` truth table)
        let journal_metrics = {
            let guard = self
                .state_stream_journal
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if let Some(ref journal) = *guard {
                if effective_had_gap || !flush_errors.is_empty() {
                    journal.record_external_gap(1, "ordered_shutdown_gap", now_ms);
                }
                let metrics = journal.close(now_ms);
                if metrics.is_none() {
                    flush_errors.push("JournalActor close returned no metrics".to_string());
                } else if let Some(ref m) = metrics {
                    if m.write_errors > 0 {
                        flush_errors.push(format!(
                            "JournalActor reported {} write error(s)",
                            m.write_errors
                        ));
                    }
                }
                metrics
            } else {
                None
            }
        };

        // 3b. Close `routes.jsonl` (releasing `routes.jsonl.lock`), flush `*-shadow.jsonl`,
        //     and flush companion `orderflow-journal/payloads.jsonl` (`G-03`) BEFORE writing
        //     the final close receipt so ANY companion flush error forces `clean = false` (`P1-07`)!
        {
            let mut guard = self
                .routes_writer
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if let Some(ref mut writer) = *guard {
                if let Err(err) = writer.close() {
                    flush_errors.push(format!("routes.jsonl close failed: {err}"));
                }
            }
        }
        {
            let mut guard = self
                .shadow_writer
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if let Some(ref mut writer) = *guard {
                if let Err(err) = writer.flush() {
                    flush_errors.push(format!("shadow.jsonl flush failed: {err}"));
                }
            }
        }
        {
            let guard = self
                .orderflow_payloads_writer
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if let Some(ref writer) = *guard {
                if let Err(err) = writer.flush_and_close() {
                    flush_errors.push(format!("orderflow payloads.jsonl flush failed: {err}"));
                }
            }
        }
        if let Some(ref cp) = self.checkpoint_sink {
            if let Err(err) = cp.shutdown() {
                flush_errors.push(format!("checkpoints.jsonl shutdown failed: {err}"));
            }
        }
        for err in self.recorded_io_errors() {
            if !flush_errors.contains(&err) {
                flush_errors.push(err);
            }
        }

        let journal_had_gap = journal_metrics
            .as_ref()
            .map(|m| m.has_any_gap || m.write_errors > 0)
            .unwrap_or(false);
        let receipt_had_gap = effective_had_gap || journal_had_gap || !flush_errors.is_empty();

        // 3c. Flush & close `OrderflowJournalWriter` + persist `orderflow-journal-close-receipt.json`.
        //     NEVER short-circuit on `?`; aggregate ALL errors and force `clean = false` on any error!
        let nested_receipt_path = self
            .contract
            .orderflow_journal_dir
            .join("orderflow-journal-close-receipt.json");
        let orderflow_receipt = {
            let mut guard = self
                .orderflow_journal
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if let Some(ref mut of) = *guard {
                match of.close_and_persist_receipts(
                    now_ms,
                    receipt_had_gap,
                    &[
                        self.contract.orderflow_journal_close_receipt.as_path(),
                        nested_receipt_path.as_path(),
                    ],
                ) {
                    Ok(receipt) => Some(receipt),
                    Err(err) => {
                        flush_errors.push(err);
                        of.final_receipt().cloned()
                    }
                }
            } else {
                // Cut 1: when `enable_orderflow_journal == false`, do NOT emit a legacy
                // `orderflow-journal-close-receipt.json` file; `input-journal.zst` replaces it.
                None
            }
        };

        Ok((journal_metrics, orderflow_receipt, flush_errors))
    }

    fn step4_commit_flight_recorder_sqlite(&self) -> Result<i64, String> {
        // P1-07: NEVER discard `.flush()` or `.close()` errors on `FlightRecorderCore` or skip
        // SQLite checkpointing! Aggregate all Step 4 errors and still execute every sub-step.
        let mut step4_errors = Vec::new();
        {
            let guard = self
                .flight_recorder_bin
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if let Some(ref core) = *guard {
                if !core.flush(Duration::from_secs(2)) {
                    step4_errors
                        .push("flight_recorder_bin flush timed out or failed".to_string());
                }
                let stats = core.close();
                if stats.write_errors > 0 {
                    step4_errors.push(format!(
                        "flight_recorder_bin reported {} write error(s)",
                        stats.write_errors
                    ));
                }
                if stats.dropped_events > 0 {
                    step4_errors.push(format!(
                        "flight_recorder_bin dropped {} event(s)",
                        stats.dropped_events
                    ));
                }
            }
        }
        if let Err(err) = self.sqlite.flush_and_checkpoint() {
            step4_errors.push(format!("sqlite flush_and_checkpoint failed: {err}"));
        }
        let count = match self.sqlite.count_events() {
            Ok(c) => c,
            Err(err) => {
                step4_errors.push(format!("sqlite count_events failed: {err}"));
                0
            }
        };
        if !step4_errors.is_empty() {
            return Err(step4_errors.join("; "));
        }
        Ok(count)
    }

    fn step4_write_run_artifacts_manifest(
        &self,
        final_had_gap: bool,
        journal_metrics: Option<&DiskWriterMetrics>,
        orderflow_receipt: Option<&OrderflowJournalCloseReceipt>,
        sqlite_rows: i64,
        flush_errors: &[String],
    ) -> Result<Option<RunArtifactsManifest>, String> {
        let now_ms = self.clock.now_unix_ms();
        let mut manifest_errors = flush_errors.to_vec();
        let mut effective_had_gap = final_had_gap || !manifest_errors.is_empty();
        let distinct_traces = match self.sqlite.count_distinct_traces() {
            Ok(n) => n,
            Err(err) => {
                manifest_errors.push(format!("sqlite count_distinct_traces failed: {err}"));
                effective_had_gap = true;
                0
            }
        };

        let mut adjusted_receipt = orderflow_receipt.cloned();
        let mut persisted_unclean = false;
        if effective_had_gap {
            if let Some(ref mut rec) = adjusted_receipt {
                if rec.clean {
                    rec.clean = false;
                }
                if let Err(err) = self.persist_unclean_orderflow_receipt_if_needed(rec, now_ms) {
                    manifest_errors.push(err);
                } else {
                    persisted_unclean = true;
                }
            }
        }

        // C12.1: Persist `causal-telemetry-summary.json` (4-dim profitability rollup, binary
        // identity, and cutover segments) prior to building `run-artifacts-manifest.json`.
        {
            let summary = self.build_causal_telemetry_summary_artifact(now_ms);
            let summary_path = self.contract.run_dir.join(CAUSAL_TELEMETRY_SUMMARY_FILENAME);
            let summary_nonce = format!("{}-{now_ms}-causal", std::process::id());
            if let Err(err) =
                summary.write_to_file(&self.contract.run_dir, &summary_path, &summary_nonce)
            {
                manifest_errors.push(format!("write causal-telemetry-summary.json failed: {err}"));
                effective_had_gap = true;
            } else {
                self.register_required_artifact(CAUSAL_TELEMETRY_SUMMARY_FILENAME);
            }
        }

        let extra = self
            .extra_required_artifacts
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        let mut manifest = match build_run_artifacts_manifest(
            self.entry_mode,
            &self.run_id,
            self.chain_id,
            now_ms,
            &self.contract,
            self.orderflow_enabled,
            self.routes_enabled,
            self.shadow_enabled,
            &extra,
            journal_metrics,
            adjusted_receipt.as_ref(),
            sqlite_rows,
            distinct_traces,
            effective_had_gap,
            &manifest_errors,
        ) {
            Ok(m) => m,
            Err(err) => {
                if let Some(ref mut rec) = adjusted_receipt {
                    if rec.clean || !persisted_unclean {
                        rec.clean = false;
                        let _ = self.persist_unclean_orderflow_receipt_if_needed(rec, now_ms);
                    }
                }
                return Err(format!("build_run_artifacts_manifest failed: {err}"));
            }
        };

        // P1-07: If `build_run_artifacts_manifest` surfaced new errors (e.g., segment discovery
        // failure or non-contiguous state-stream segments), force `had_gap = true` and
        // `orderflow_journal.clean = false` AND persist the updated unclean receipt BEFORE
        // writing and verifying `run-artifacts-manifest.json`!
        if !manifest.state_stream_segments.contiguous {
            let msg = format!(
                "non-contiguous state-stream segments detected: {:?}",
                manifest.state_stream_segments.files
            );
            if !manifest.flush_errors.contains(&msg) {
                manifest.flush_errors.push(msg);
            }
            manifest.had_gap = true;
        }
        if manifest.had_gap || !manifest.flush_errors.is_empty() || !manifest.orderflow_journal.clean {
            manifest.had_gap = true;
            manifest.orderflow_journal.clean = false;
            if let Some(ref mut rec) = adjusted_receipt {
                if rec.clean || !persisted_unclean {
                    rec.clean = false;
                    if let Err(err) = self.persist_unclean_orderflow_receipt_if_needed(rec, now_ms) {
                        if !manifest.flush_errors.contains(&err) {
                            manifest.flush_errors.push(err);
                        }
                    } else {
                        persisted_unclean = true;
                    }
                }
            }
        }

        let nonce = format!("{}-{now_ms}", std::process::id());
        if let Err(err) = write_run_artifacts_manifest(&self.contract.run_dir, &manifest, &nonce) {
            if let Some(ref mut rec) = adjusted_receipt {
                if rec.clean || !persisted_unclean {
                    rec.clean = false;
                    let _ = self.persist_unclean_orderflow_receipt_if_needed(rec, now_ms);
                }
            }
            return Err(format!("write_run_artifacts_manifest failed: {err}"));
        }

        // P1-07: Verify the written manifest against disk artifacts immediately and propagate any
        // verification error directly into `manifest.flush_errors` + `had_gap = true` + `clean = false`
        // (which `ShutdownCoordinator` merges into `OrderedShutdownReport.errors`!).
        if let Err(verify_err) = verify_run_artifacts_manifest(&self.contract.run_dir) {
            let tagged = format!("manifest_verify_failed: {verify_err}");
            if !manifest.flush_errors.contains(&tagged) {
                manifest.flush_errors.push(tagged);
            }
            manifest.had_gap = true;
            manifest.orderflow_journal.clean = false;
            if let Some(ref mut rec) = adjusted_receipt {
                if rec.clean || !persisted_unclean {
                    rec.clean = false;
                    if let Err(err) = self.persist_unclean_orderflow_receipt_if_needed(rec, now_ms) {
                        if !manifest.flush_errors.contains(&err) {
                            manifest.flush_errors.push(err);
                        }
                    }
                }
            }
            let retry_nonce = format!("{}-{now_ms}-verify-err", std::process::id());
            if let Err(write_err) =
                write_run_artifacts_manifest(&self.contract.run_dir, &manifest, &retry_nonce)
            {
                let msg = format!("rewrite run-artifacts-manifest after verify error failed: {write_err}");
                if !manifest.flush_errors.contains(&msg) {
                    manifest.flush_errors.push(msg);
                }
            }
        }

        *self.last_manifest.lock().unwrap_or_else(|e| e.into_inner()) = Some(manifest.clone());
        Ok(Some(manifest))
    }
}

fn wave_disposition_kind_str(kind: WaveDispositionKind) -> &'static str {
    match kind {
        WaveDispositionKind::Submitted => "submitted",
        WaveDispositionKind::DryRunSignedReady => "dry_run_signed_ready",
        WaveDispositionKind::RejectedStaleQuote => "rejected_stale_quote",
        WaveDispositionKind::RejectedSafetyGuard => "rejected_safety_guard",
        WaveDispositionKind::RejectedExpired => "rejected_expired",
        WaveDispositionKind::RemoteOrderUnknown => "remote_order_unknown",
        WaveDispositionKind::ChannelError => "channel_error",
    }
}

impl TelemetryAndJournal for UnifiedTelemetrySink {
    fn run_dir_contract(&self) -> &RunDirContract {
        &self.contract
    }

    fn emit_live_log_line(&self, line: &str) -> Result<(), String> {
        let mut f = self.live_log_file.lock().unwrap_or_else(|e| e.into_inner());
        writeln!(f, "{line}").map_err(|e| format!("write live.log failed: {e}"))?;
        f.flush().map_err(|e| format!("flush live.log failed: {e}"))
    }

    fn record_block_timing(&self, timing: &BlockTimingRecord) -> Result<(), String> {
        let line = format_block_timing_line(timing)?;
        self.emit_live_log_line(&line)
    }

    fn record_cutover_segments(&self, seg: &CutoverSegmentTelemetry) -> Result<(), String> {
        UnifiedTelemetrySink::record_cutover_segments(self, seg)
    }

    /// SOLE authorized writer of profitable terminal `frame_lifecycle` records,
    /// `frame_submitted_mark`, and `S9_SIGN_WIRE` SQLite trace rows (eliminates steal races).
    fn record_wave_disposition(&self, disposition: &WaveDisposition) -> Result<(), String> {
        let key: DispositionKey = canonical_disposition_key(
            &disposition.stream_name,
            disposition.connection_epoch,
            disposition.seq,
            &disposition.logical_replacement_uuid,
        );
        let is_secondary_slot = key.3 != "slot0";
        let (claimed, staged, staged_causal, staged_shadow_extras) = {
            let mut guard = self
                .lifecycle_ownership
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            guard.dispositions.push(disposition.clone());
            let first_owner = guard.emitted_terminal.insert(key.clone());
            let staged = if first_owner {
                guard.pending_profitable.remove(&key)
            } else {
                None
            };
            let staged_causal = if first_owner {
                guard.pending_causal.remove(&key)
            } else {
                None
            };
            let staged_shadow_extras = if first_owner {
                guard.pending_shadow_extras.remove(&key)
            } else {
                None
            };
            (first_owner, staged, staged_causal, staged_shadow_extras)
        };
        if !claimed {
            return Ok(());
        }

        let now_ms = self.clock.now_unix_ms();
        let is_signed_wave = matches!(
            disposition.kind,
            WaveDispositionKind::Submitted | WaveDispositionKind::DryRunSignedReady
        );
        let disp_str = wave_disposition_kind_str(disposition.kind);
        let lifecycle_outcome = if is_signed_wave {
            "submitted"
        } else if disposition.remote_order_unknown
            || disposition.kind == WaveDispositionKind::RemoteOrderUnknown
        {
            "remote_order_unknown"
        } else {
            "rejected"
        };

        if let Some(mut pending) = staged {
            if is_signed_wave {
                if let Some(ready_ms) = disposition.first_wave_ready_at_ms {
                    pending.log_record.first_wave_ready_at_ms = Some(ready_ms);
                }
                // Preserve strictly ONE `[searcher/state-stream]` per-frame line in `live.log`
                // (`slot1` emits `[searcher/state-stream-maker-slot]` instead so downstream
                // per-frame parsers like `live-smoke-score.sh` and `latency.py` stay 1:1).
                if !is_secondary_slot {
                    let log_line = pending
                        .log_record
                        .format_line_with_causal(staged_causal.as_ref())?;
                    self.emit_live_log_line(&log_line)?;
                }

                // C12.1 + C14.3 D14: Update 4-dim profitability rollup (waves / replacement groups
                // / target blocks / unique routes) for BOTH `slot0` and `slot1`!
                {
                    let logical_group = if !disposition.logical_replacement_uuid.trim().is_empty() {
                        disposition.logical_replacement_uuid.as_str()
                    } else if let Some(ref shadow) = pending.shadow_record {
                        shadow.replacement_uuid.as_str()
                    } else {
                        ""
                    };
                    let route_key = extract_canonical_route_key(
                        pending.shadow_record.as_ref(),
                        Some(&pending.recording_facts),
                        &pending.stream_name,
                        pending.connection_epoch,
                        pending.seq,
                    );
                    self.profitability_four_dim
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .record_wave(
                            &pending.stream_name,
                            pending.target_block,
                            logical_group,
                            &route_key,
                        );
                }

                {
                    let guard = self
                        .state_stream_journal
                        .lock()
                        .unwrap_or_else(|e| e.into_inner());
                    if let Some(ref journal) = *guard {
                        let mark_node = CoreObj::new("frame_submitted_mark")
                            .s("runId", &self.run_id)
                            .s("streamName", &pending.stream_name)
                            .u("connectionEpoch", pending.connection_epoch)
                            .u("seq", pending.seq)
                            .u("targetBlock", pending.target_block)
                            .u("parentBlock", pending.parent_block)
                            .s("parentBlockHash", &pending.parent_block_hash)
                            .b("submitted", true)
                            .os("submissionId", disposition.submission_id.as_deref())
                            .u("wave", u64::from(disposition.wave_index))
                            .build();
                        if !journal.send_submitted_mark_once(
                            &pending.stream_name,
                            pending.connection_epoch,
                            pending.seq,
                            disposition.submission_id.as_deref().unwrap_or(""),
                            mark_node,
                            now_ms,
                        ) {
                            self.record_io_error(format!(
                                "JournalActor send_submitted_mark_once failed for {}:{}",
                                pending.stream_name, pending.seq
                            ));
                        }

                        if !is_secondary_slot {
                            let enum_bd = CoreObj::empty()
                                .b("usedFrozenClosure", pending.used_frozen_closure)
                                .build();
                            let mut lc = CoreObj::new("frame_lifecycle")
                                .s("runId", &self.run_id)
                                .s("streamName", &pending.stream_name)
                                .u("connectionEpoch", pending.connection_epoch)
                                .u("seq", pending.seq)
                                .u("targetBlock", pending.target_block)
                                .u("parentBlock", pending.parent_block)
                                .s("parentBlockHash", &pending.parent_block_hash)
                                .u("receivedAtMs", pending.log_record.received_at_ms)
                                .u("evalStartedAtMs", pending.log_record.eval_started_at_ms)
                                .of("evalMs", Some(pending.log_record.total_ms))
                                .b("isHotFrame", pending.is_hot_frame)
                                .s("lifecycleOutcome", lifecycle_outcome)
                                .s("evalOutcome", pending.log_record.outcome.as_str())
                                .os("submissionId", disposition.submission_id.as_deref())
                                .u("wave", u64::from(disposition.wave_index))
                                .u("revision", disposition.revision)
                                .s("disposition", disp_str)
                                .n("enumBreakdown", enum_bd)
                                .n(
                                    "recordingFacts",
                                    journal_core::facts_to_node(&pending.recording_facts),
                                );
                            if let Some(ref reason) = pending.log_record.reason {
                                lc = lc.s("reason", scrub_log_secrets(reason));
                            }
                            if let Some(ready_ms) = pending.log_record.first_wave_ready_at_ms {
                                lc = lc.u("firstWaveReadyAtMs", ready_ms).u(
                                    "callbackEmitToTsEnterMs",
                                    pending.callback_emit_to_ts_enter_ms.unwrap_or(0),
                                );
                            }
                            if !journal.send_disposition_lifecycle(
                                &pending.stream_name,
                                pending.connection_epoch,
                                pending.seq,
                                lc.build(),
                                now_ms,
                            ) {
                                self.record_io_error(format!(
                                    "JournalActor send_disposition_lifecycle failed for {}:{}",
                                    pending.stream_name, pending.seq
                                ));
                            }
                        }
                    }
                }

                // Emit S9_SIGN_WIRE terminal SQLite row with real monotonic timestamp (>= S7EvGate).
                let src = source_kind_from_name(&pending.stream_name) as u8;
                let victim_key_input = if is_secondary_slot {
                    format!("{}:{}:{}", pending.stream_name, pending.seq, key.3)
                } else {
                    format!("{}:{}", pending.stream_name, pending.seq)
                };
                let key_hex = format!("0x{}", hex::encode(encode_victim_key_prefix(&victim_key_input)));
                let resolved_ts =
                    resolve_stage_timestamps_ns(&pending.log_record, staged_causal.as_ref());
                let s9 = StageId::S9SignWire as u8;
                let gross = pending.log_record.best_gross_wei.clone();
                let net = pending
                    .shadow_record
                    .as_ref()
                    .map(|s| s.net_profit_wei.clone());
                let payload_json = if is_secondary_slot {
                    format!(
                        "{{\"connectionEpoch\":{},\"makerSlot\":\"{}\",\"logicalReplacementUuid\":\"{}\"}}",
                        pending.connection_epoch,
                        key.3,
                        scrub_log_secrets(&disposition.logical_replacement_uuid)
                    )
                } else {
                    format!("{{\"connectionEpoch\":{}}}", pending.connection_epoch)
                };
                self.record_trace_event(&SqlTraceEventRow {
                    trace_id: pending.trace_id,
                    timestamp_ns: resolved_ts.s9_sign_wire_ns.to_string(),
                    elapsed_us: (pending.log_record.total_ms * 1000.0).round().max(1.0) as i64,
                    target_block: i64::try_from(pending.target_block).unwrap_or(i64::MAX),
                    stage_id: i64::from(s9),
                    stage_name: stage_name_by_id(s9),
                    source_kind: i64::from(src),
                    source_name: source_name_by_kind(src),
                    stall_code: i64::from(StallCode::SubmittedToBuilder as u16),
                    stall_name: stall_name_by_code(StallCode::SubmittedToBuilder as u16),
                    is_terminal: 1,
                    victim_key: key_hex,
                    victim_tx_hash: None,
                    stream_name: Some(pending.stream_name.clone()),
                    stream_seq: Some(i64::try_from(pending.seq).unwrap_or(i64::MAX)),
                    outcome: Some(pending.log_record.outcome.as_str().to_string()),
                    gross_wei: gross,
                    net_wei: net,
                    onchain_winner_tx: None,
                    postmortem_verdict: None,
                    payload_json: Some(payload_json),
                })?;

                if let Some(ref shadow) = pending.shadow_record {
                    let extras =
                        merge_shadow_extras_with_causal(staged_shadow_extras, staged_causal.as_ref());
                    if extras.is_empty() {
                        self.write_shadow_record(shadow)?;
                    } else {
                        self.append_state_stream_shadow_with_extras(shadow, &extras)?;
                    }
                }
            } else {
                // Honest rejected / unknown disposition: never write `frame_submitted_mark` or S9!
                let reject_reason = disposition
                    .reason
                    .clone()
                    .or_else(|| pending.log_record.reason.clone())
                    .unwrap_or_else(|| disp_str.to_string());
                pending.log_record.outcome = StateStreamEvalOutcome::DeadlineOrAborted;
                pending.log_record.first_wave_ready_at_ms = None;
                pending.log_record.reason = Some(reject_reason.clone());
                if !is_secondary_slot {
                    let log_line = pending
                        .log_record
                        .format_line_with_causal(staged_causal.as_ref())?;
                    self.emit_live_log_line(&log_line)?;
                }

                if !is_secondary_slot {
                    let guard = self
                        .state_stream_journal
                        .lock()
                        .unwrap_or_else(|e| e.into_inner());
                    if let Some(ref journal) = *guard {
                        let enum_bd = CoreObj::empty()
                            .b("usedFrozenClosure", pending.used_frozen_closure)
                            .build();
                        let lc = CoreObj::new("frame_lifecycle")
                            .s("runId", &self.run_id)
                            .s("streamName", &pending.stream_name)
                            .u("connectionEpoch", pending.connection_epoch)
                            .u("seq", pending.seq)
                            .u("targetBlock", pending.target_block)
                            .u("parentBlock", pending.parent_block)
                            .s("parentBlockHash", &pending.parent_block_hash)
                            .u("receivedAtMs", pending.log_record.received_at_ms)
                            .u("evalStartedAtMs", pending.log_record.eval_started_at_ms)
                            .of("evalMs", Some(pending.log_record.total_ms))
                            .b("isHotFrame", pending.is_hot_frame)
                            .s("lifecycleOutcome", lifecycle_outcome)
                            .s("evalOutcome", pending.log_record.outcome.as_str())
                            .s("disposition", disp_str)
                            .b("remoteOrderUnknown", disposition.remote_order_unknown)
                            .s("reason", scrub_log_secrets(&reject_reason))
                            .n("enumBreakdown", enum_bd)
                            .n(
                                "recordingFacts",
                                journal_core::facts_to_node(&pending.recording_facts),
                            );
                        if !journal.send_disposition_lifecycle(
                            &pending.stream_name,
                            pending.connection_epoch,
                            pending.seq,
                            lc.build(),
                            now_ms,
                        ) {
                            self.record_io_error(format!(
                                "JournalActor send_disposition_lifecycle (rejected) failed for {}:{}",
                                pending.stream_name, pending.seq
                            ));
                        }
                    }
                }
            }
            return Ok(());
        }

        // Direct disposition emission without a pre-staged `PendingProfitableFrame`
        if is_signed_wave {
            let route_key = if is_secondary_slot {
                format!(
                    "{}:{}:{}:{}",
                    disposition.stream_name, disposition.connection_epoch, disposition.seq, key.3
                )
            } else {
                extract_canonical_route_key(
                    None,
                    None,
                    &disposition.stream_name,
                    disposition.connection_epoch,
                    disposition.seq,
                )
            };
            self.profitability_four_dim
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .record_wave(
                    &disposition.stream_name,
                    disposition.target_block,
                    &disposition.logical_replacement_uuid,
                    &route_key,
                );

            // C14.3 D14: Emit S9_SIGN_WIRE SQLite row for direct/secondary signed dispositions too!
            let src = source_kind_from_name(&disposition.stream_name) as u8;
            let victim_key_input = if is_secondary_slot {
                format!("{}:{}:{}", disposition.stream_name, disposition.seq, key.3)
            } else {
                format!("{}:{}", disposition.stream_name, disposition.seq)
            };
            let key_hex = format!(
                "0x{}",
                hex::encode(encode_victim_key_prefix(&victim_key_input))
            );
            let s9 = StageId::S9SignWire as u8;
            let s9_ts_ns = disposition
                .first_wave_ready_at_ms
                .unwrap_or(now_ms)
                .saturating_mul(1_000_000);
            let trace_id = self
                .direct_disposition_trace_seq
                .fetch_add(1, Ordering::Relaxed);
            self.record_trace_event(&SqlTraceEventRow {
                trace_id,
                timestamp_ns: s9_ts_ns.to_string(),
                elapsed_us: 1,
                target_block: i64::try_from(disposition.target_block).unwrap_or(i64::MAX),
                stage_id: i64::from(s9),
                stage_name: stage_name_by_id(s9),
                source_kind: i64::from(src),
                source_name: source_name_by_kind(src),
                stall_code: i64::from(StallCode::SubmittedToBuilder as u16),
                stall_name: stall_name_by_code(StallCode::SubmittedToBuilder as u16),
                is_terminal: 1,
                victim_key: key_hex,
                victim_tx_hash: None,
                stream_name: Some(disposition.stream_name.clone()),
                stream_seq: Some(i64::try_from(disposition.seq).unwrap_or(i64::MAX)),
                outcome: Some(StateStreamEvalOutcome::ProfitableOpportunity.as_str().to_string()),
                gross_wei: None,
                net_wei: None,
                onchain_winner_tx: None,
                postmortem_verdict: None,
                payload_json: Some(format!(
                    "{{\"connectionEpoch\":{},\"makerSlot\":\"{}\",\"logicalReplacementUuid\":\"{}\",\"wave\":{},\"revision\":{}}}",
                    disposition.connection_epoch,
                    key.3,
                    scrub_log_secrets(&disposition.logical_replacement_uuid),
                    disposition.wave_index,
                    disposition.revision,
                )),
            })?;
        }
        let guard = self
            .state_stream_journal
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(ref journal) = *guard {
            let parent_block = disposition.target_block.saturating_sub(1);
            if is_signed_wave {
                let mark_node = CoreObj::new("frame_submitted_mark")
                    .s("runId", &self.run_id)
                    .s("streamName", &disposition.stream_name)
                    .u("connectionEpoch", disposition.connection_epoch)
                    .u("seq", disposition.seq)
                    .u("targetBlock", disposition.target_block)
                    .u("parentBlock", parent_block)
                    .b("submitted", true)
                    .os("submissionId", disposition.submission_id.as_deref())
                    .u("wave", u64::from(disposition.wave_index))
                    .build();
                if !journal.send_submitted_mark_once(
                    &disposition.stream_name,
                    disposition.connection_epoch,
                    disposition.seq,
                    disposition.submission_id.as_deref().unwrap_or(""),
                    mark_node,
                    now_ms,
                ) {
                    self.record_io_error(format!(
                        "JournalActor direct send_submitted_mark_once failed for {}:{}",
                        disposition.stream_name, disposition.seq
                    ));
                }
            }
            if !is_secondary_slot {
                let mut lc = CoreObj::new("frame_lifecycle")
                    .s("runId", &self.run_id)
                    .s("streamName", &disposition.stream_name)
                    .u("connectionEpoch", disposition.connection_epoch)
                    .u("seq", disposition.seq)
                    .u("targetBlock", disposition.target_block)
                    .u("parentBlock", parent_block)
                    .s("lifecycleOutcome", lifecycle_outcome)
                    .s("disposition", disp_str)
                    .b("remoteOrderUnknown", disposition.remote_order_unknown)
                    .os("submissionId", disposition.submission_id.as_deref())
                    .u("wave", u64::from(disposition.wave_index))
                    .u("revision", disposition.revision);
                if is_signed_wave {
                    lc = lc.s(
                        "evalOutcome",
                        StateStreamEvalOutcome::ProfitableOpportunity.as_str(),
                    );
                    if let Some(ready_ms) = disposition.first_wave_ready_at_ms {
                        lc = lc.u("firstWaveReadyAtMs", ready_ms);
                    }
                }
                if let Some(ref reason) = disposition.reason {
                    lc = lc.s("reason", scrub_log_secrets(reason));
                }
                if !journal.send_disposition_lifecycle(
                    &disposition.stream_name,
                    disposition.connection_epoch,
                    disposition.seq,
                    lc.build(),
                    now_ms,
                ) {
                    self.record_io_error(format!(
                        "JournalActor direct send_disposition_lifecycle failed for {}:{}",
                        disposition.stream_name, disposition.seq
                    ));
                }
            }
        }
        Ok(())
    }

    fn record_trace_event(&self, row: &SqlTraceEventRow) -> Result<(), String> {
        self.sqlite.insert_event(row)
    }

    fn record_orderflow_payload_provenance_event(
        &self,
        head_block: u64,
        event: &mev_contracts::OrderflowEvent,
    ) -> Result<(), String> {
        if !self.orderflow_enabled {
            return Ok(());
        }
        let observed_at_ms = if event.received_at_ms > 0 {
            event.received_at_ms
        } else {
            self.clock.now_unix_ms()
        };
        match &event.payload {
            mev_contracts::OrderflowPayload::PublicMempool {
                tx_hash, raw_tx, ..
            } if !raw_tx.is_empty() => {
                let rec = OrderflowPayloadProvenanceRecord {
                    schema_version: ORDERFLOW_PAYLOAD_PROVENANCE_SCHEMA_VERSION,
                    stream_source: OrderflowTxSource::PublicMempool.as_str().to_string(),
                    head_block,
                    target_block: event.target_block,
                    observed_at_ms,
                    tx_hash: Some(format!("{tx_hash:#x}")),
                    raw_tx_hex: Some(format!("0x{}", hex::encode(raw_tx))),
                    raw_json: None,
                    simulated_call: None,
                    mev_share_hint_json: None,
                };
                self.record_orderflow_payload_provenance(&rec)?;
                self.record_orderflow_tx_admitted_in_journal(
                    head_block,
                    OrderflowTxSource::PublicMempool,
                    tx_hash.0,
                    observed_at_ms,
                )
            }
            mev_contracts::OrderflowPayload::SimulatedCall(call) => {
                let rec = OrderflowPayloadProvenanceRecord {
                    schema_version: ORDERFLOW_PAYLOAD_PROVENANCE_SCHEMA_VERSION,
                    stream_source: OrderflowTxSource::PublicMempool.as_str().to_string(),
                    head_block,
                    target_block: call.target_block.or(event.target_block),
                    observed_at_ms,
                    tx_hash: Some(format!("{:#x}", call.tx_hash)),
                    raw_tx_hex: None,
                    raw_json: None,
                    simulated_call: Some(call.clone()),
                    mev_share_hint_json: None,
                };
                self.record_orderflow_payload_provenance(&rec)?;
                self.record_orderflow_tx_admitted_in_journal(
                    head_block,
                    OrderflowTxSource::PublicMempool,
                    call.tx_hash.0,
                    observed_at_ms,
                )
            }
            mev_contracts::OrderflowPayload::MevBlocker { tx_hash, hint_json }
                if !hint_json.trim().is_empty() && hint_json.trim() != "{}" =>
            {
                let rec = OrderflowPayloadProvenanceRecord {
                    schema_version: ORDERFLOW_PAYLOAD_PROVENANCE_SCHEMA_VERSION,
                    stream_source: OrderflowTxSource::MevBlocker.as_str().to_string(),
                    head_block,
                    target_block: event.target_block,
                    observed_at_ms,
                    tx_hash: Some(format!("{tx_hash:#x}")),
                    raw_tx_hex: None,
                    raw_json: Some(scrub_log_secrets(hint_json)),
                    simulated_call: None,
                    mev_share_hint_json: None,
                };
                self.record_orderflow_payload_provenance(&rec)?;
                self.record_orderflow_tx_admitted_in_journal(
                    head_block,
                    OrderflowTxSource::MevBlocker,
                    tx_hash.0,
                    observed_at_ms,
                )
            }
            mev_contracts::OrderflowPayload::Servo {
                order_id,
                target_block,
                raw_payload,
            } if !raw_payload.trim().is_empty() && raw_payload.trim() != "{}" => {
                let tx_hash_bytes = serde_json::from_str::<serde_json::Value>(raw_payload)
                    .ok()
                    .and_then(|v| extract_first_json_tx_hash(&v))
                    .unwrap_or_else(|| alloy_primitives::keccak256(order_id.as_bytes()).0);
                let rec = OrderflowPayloadProvenanceRecord {
                    schema_version: ORDERFLOW_PAYLOAD_PROVENANCE_SCHEMA_VERSION,
                    stream_source: OrderflowTxSource::Servo.as_str().to_string(),
                    head_block,
                    target_block: Some(*target_block),
                    observed_at_ms,
                    tx_hash: Some(format!("0x{}", hex::encode(tx_hash_bytes))),
                    raw_tx_hex: None,
                    raw_json: Some(scrub_log_secrets(raw_payload)),
                    simulated_call: None,
                    mev_share_hint_json: None,
                };
                self.record_orderflow_payload_provenance(&rec)?;
                self.record_orderflow_tx_admitted_in_journal(
                    head_block,
                    OrderflowTxSource::Servo,
                    tx_hash_bytes,
                    observed_at_ms,
                )
            }
            mev_contracts::OrderflowPayload::MevShare {
                hint_hash,
                logs_json,
            } if !logs_json.trim().is_empty() => {
                let rec = OrderflowPayloadProvenanceRecord {
                    schema_version: ORDERFLOW_PAYLOAD_PROVENANCE_SCHEMA_VERSION,
                    stream_source: OrderflowTxSource::MevShare.as_str().to_string(),
                    head_block,
                    target_block: event.target_block,
                    observed_at_ms,
                    tx_hash: Some(format!("{hint_hash:#x}")),
                    raw_tx_hex: None,
                    raw_json: None,
                    simulated_call: None,
                    mev_share_hint_json: Some(scrub_log_secrets(logs_json)),
                };
                self.record_orderflow_payload_provenance(&rec)?;
                self.record_orderflow_tx_admitted_in_journal(
                    head_block,
                    OrderflowTxSource::MevShare,
                    hint_hash.0,
                    observed_at_ms,
                )
            }
            _ => Ok(()),
        }
    }

    fn execute_ordered_shutdown(&self, had_gap: bool) -> Result<Vec<ShutdownPhase>, String> {
        let report = self.execute_ordered_shutdown_with_hooks(had_gap, || {}, |_| Ok(()))?;
        Ok(report.phases)
    }
}

impl CheckpointAuditEmitter for UnifiedTelemetrySink {
    fn emit_checkpoint(&self, record: CheckpointRecordV1) {
        self.record_checkpoint(record);
    }

    fn checkpoint_run_mode(&self) -> CheckpointRunMode {
        self.checkpoint_run_mode()
    }

    fn checkpoint_binary_git_sha(&self) -> String {
        self.binary_git_sha()
    }
}

impl Drop for UnifiedTelemetrySink {
    fn drop(&mut self) {
        if let Some(ref cp) = self.checkpoint_sink {
            let _ = cp.shutdown();
        }
    }
}

fn extract_first_json_tx_hash(val: &serde_json::Value) -> Option<[u8; 32]> {
    match val {
        serde_json::Value::Array(items) => {
            for item in items {
                if let Some(s) = item.as_str() {
                    if let Ok(h) = s.trim().parse::<alloy_primitives::B256>() {
                        return Some(h.0);
                    }
                    if let Some(hex_body) = s.trim().strip_prefix("0x").or_else(|| s.trim().strip_prefix("0X")) {
                        if let Ok(raw) = hex::decode(hex_body) {
                            if raw.len() >= 16 {
                                return Some(alloy_primitives::keccak256(&raw).0);
                            }
                        }
                    }
                } else if let Some(h) = extract_first_json_tx_hash(item) {
                    return Some(h);
                }
            }
            None
        }
        serde_json::Value::Object(obj) => {
            for key in ["txHash", "tx_hash", "hash"] {
                if let Some(s) = obj.get(key).and_then(serde_json::Value::as_str) {
                    if let Ok(h) = s.trim().parse::<alloy_primitives::B256>() {
                        return Some(h.0);
                    }
                }
            }
            for raw_key in [
                "rawTx",
                "raw_tx",
                "raw",
                "rawTransaction",
                "signedTx",
                "signedTransaction",
                "tx",
            ] {
                if let Some(v) = obj.get(raw_key) {
                    if let Some(s) = v.as_str() {
                        if let Some(hex_body) = s.trim().strip_prefix("0x").or_else(|| s.trim().strip_prefix("0X")) {
                            if let Ok(raw) = hex::decode(hex_body) {
                                if raw.len() >= 16 {
                                    return Some(alloy_primitives::keccak256(&raw).0);
                                }
                            }
                        }
                    } else if let Some(h) = extract_first_json_tx_hash(v) {
                        return Some(h);
                    }
                }
            }
            for nested_key in ["txs", "transactions", "bundle", "body", "order", "params"] {
                if let Some(v) = obj.get(nested_key) {
                    if let Some(h) = extract_first_json_tx_hash(v) {
                        return Some(h);
                    }
                }
            }
            None
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use mev_contracts::clock::{RuntimeClock, SystemClock};

    #[test]
    fn rusqlite_flight_recorder_schema_roundtrip_and_ordered_shutdown() {
        let dir = std::env::temp_dir().join(format!(
            "mev_core_telemetry_test_{}_{}",
            std::process::id(),
            SystemClock.now_unix_ms()
        ));
        let _ = fs::remove_dir_all(&dir);
        let contract = RunDirContract::from_run_dir(&dir);
        let sink = UnifiedTelemetrySink::open(contract).expect("open unified telemetry sink");

        sink.emit_live_log_line("[searcher/dry-run] SEARCHER_DRY_RUN=1 dryRun=true")
            .expect("emit live log");
        sink.record_block_timing(&BlockTimingRecord {
            phase: "publication-observer".into(),
            status: "returned".into(),
            source_block: 26_708_684,
            wall_ms: 1.5,
        })
        .expect("record block timing");
        sink.record_trace_event(&SqlTraceEventRow {
            trace_id: 1,
            timestamp_ns: "1798000000000000000".into(),
            elapsed_us: 450,
            target_block: 26_708_685,
            stage_id: 0,
            stage_name: stage_name_by_id(0),
            source_kind: 4,
            source_name: source_name_by_kind(4),
            stall_code: 0,
            stall_name: stall_name_by_code(0),
            is_terminal: 0,
            victim_key: "bombora:1".into(),
            victim_tx_hash: None,
            stream_name: Some("bombora".into()),
            stream_seq: Some(1),
            outcome: None,
            gross_wei: None,
            net_wei: None,
            onchain_winner_tx: None,
            postmortem_verdict: None,
            payload_json: Some(r#"{"connectionEpoch":1}"#.into()),
        })
        .expect("insert trace event");

        assert_eq!(sink.sqlite().count_events().unwrap(), 1);

        let phases = sink.execute_ordered_shutdown(false).expect("ordered shutdown");
        assert_eq!(phases.as_slice(), &ShutdownPhase::ORDERED_SEQUENCE);
        assert!(dir.join("flight-recorder/index.sqlite").exists());
        assert!(!dir.join("orderflow-journal-close-receipt.json").exists());
        assert!(!dir.join("orderflow-journal").exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn cut1_disabled_orderflow_journal_skips_payloads_jsonl_and_passes_manifest_verification() {
        let dir = std::env::temp_dir().join(format!(
            "mev_core_cut1_no_of_journal_{}_{}",
            std::process::id(),
            SystemClock.now_unix_ms()
        ));
        let _ = fs::remove_dir_all(&dir);
        let contract = RunDirContract::from_run_dir(&dir);
        let mut cfg = UnifiedTelemetryConfig::full_for_entry_mode(
            EntryMode::Live,
            contract,
            Arc::new(mev_contracts::VirtualClock::new(1_798_260_000_000)),
            "run-cut1-no-of".to_string(),
            1,
        );
        cfg.enable_orderflow_journal = false;
        let sink = UnifiedTelemetrySink::open_with_config(cfg).expect("open sink");
        sink.record_orderflow_payload_provenance_raw(
            OrderflowTxSource::PublicMempool,
            26_741_132,
            Some(26_741_133),
            [0xab; 32],
            Some(&[0x02, 0xf8, 0x01, 0x02]),
            None,
            None,
            None,
        )
        .expect("noop provenance when orderflow journal disabled");
        let report = sink
            .execute_ordered_shutdown_with_hooks(false, || {}, |_| Ok(()))
            .expect("clean shutdown");
        assert!(!report.had_gap);
        assert!(report.orderflow_receipt.is_none());
        assert!(!dir.join("orderflow-journal").exists());
        assert!(!dir.join("orderflow-journal-close-receipt.json").exists());
        let manifest = verify_run_artifacts_manifest(&dir)
            .expect("manifest must verify cleanly without orderflow-journal or close receipt");
        assert!(!manifest.had_gap);
        assert!(manifest.orderflow_journal.clean);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn p1_07_and_g03_step2_error_runs_all_5_steps_forces_had_gap_and_payloads_jsonl_roundtrip() {
        let dir = std::env::temp_dir().join(format!(
            "mev_core_p1_07_g03_{}_{}",
            std::process::id(),
            SystemClock.now_unix_ms()
        ));
        let _ = fs::remove_dir_all(&dir);
        let contract = RunDirContract::from_run_dir(&dir);
        let cfg = UnifiedTelemetryConfig::full_for_entry_mode(
            EntryMode::Replay,
            contract,
            Arc::new(mev_contracts::VirtualClock::new(1_798_260_000_000)),
            "run-p1-07-g03".to_string(),
            1,
        );
        let sink = UnifiedTelemetrySink::open_with_config(cfg).expect("open full sink");

        // G-03: Reject empty payload provenance (fail-closed!).
        assert!(sink
            .record_orderflow_payload_provenance_raw(
                OrderflowTxSource::PublicMempool,
                26_708_684,
                Some(26_708_685),
                [0x11; 32],
                None,
                None,
                None,
                Some("{}"),
            )
            .is_err());

        // G-03: Persist real raw_tx, simulated_call, and mev_share_hint_json into orderflow-journal/payloads.jsonl (0600)!
        sink.record_orderflow_payload_provenance_raw(
            OrderflowTxSource::PublicMempool,
            26_708_684,
            Some(26_708_685),
            [0xaa; 32],
            Some(&[0x02, 0xf8, 0x01, 0x02]),
            None,
            None,
            None,
        )
        .expect("record raw_tx provenance");
        sink.record_orderflow_payload_provenance_raw(
            OrderflowTxSource::MevShare,
            26_708_684,
            Some(26_708_685),
            [0xbb; 32],
            None,
            Some(mev_contracts::SimulatedCallPayload {
                tx_hash: alloy_primitives::B256::from([0xbb; 32]),
                from: alloy_primitives::Address::repeat_byte(0x11),
                to: Some(alloy_primitives::Address::repeat_byte(0x22)),
                data: alloy_primitives::Bytes::from_static(&[0xde, 0xad, 0xbe, 0xef]),
                value: alloy_primitives::U256::ZERO,
                gas_limit: 200_000,
                max_fee_per_gas_wei: 20_000_000_000,
                nonce: 1,
                target_block: Some(26_708_685),
            }),
            Some(r#"{"logs":[{"address":"0x2222222222222222222222222222222222222222"}]}"#),
            None,
        )
        .expect("record mev-share hint provenance");

        sink.flush_orderflow_payloads()
            .expect("flush async payloads.jsonl before mid-run read");
        let payloads_path = dir.join("orderflow-journal").join(ORDERFLOW_PAYLOADS_FILENAME);
        assert!(payloads_path.is_file());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&payloads_path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600, "G-03: payloads.jsonl MUST have mode 0600");
        }
        let raw_lines = fs::read_to_string(&payloads_path).expect("read payloads raw");
        assert!(raw_lines.contains("\"schemaVersion\":1"));
        assert!(raw_lines.contains("\"streamSource\":\"public-mempool\""));
        assert!(raw_lines.contains("\"observedAtMs\":"));
        assert!(raw_lines.contains("\"rawTxHex\":\"0x02f80102\""));
        assert!(raw_lines.contains("\"simulatedCall\":"));
        assert!(raw_lines.contains("\"mevShareHintJson\":"));

        let parsed = read_orderflow_payload_provenance_jsonl(&payloads_path)
            .expect("read back payloads.jsonl");
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].schema_version, ORDERFLOW_PAYLOAD_PROVENANCE_SCHEMA_VERSION);
        assert_eq!(parsed[0].stream_source, "public-mempool");
        assert_eq!(parsed[0].raw_tx_hex.as_deref(), Some("0x02f80102"));
        assert!(parsed[1].simulated_call.is_some());
        assert!(parsed[1].mev_share_hint_json.is_some());

        // P1-07: Injected Step 2 flush error STILL runs Steps 3, 4, 5 AND forces `had_gap = true` & `clean = false`!
        let report = sink
            .execute_ordered_shutdown_with_hooks(
                false,
                || {},
                |_rem| Err("injected_step2_drain_error".to_string()),
            )
            .expect("shutdown completes all 5 steps and aggregates errors");
        assert_eq!(report.phases.as_slice(), &ShutdownPhase::ORDERED_SEQUENCE);
        assert!(report.had_gap, "P1-07: had_gap MUST be forced true");
        assert!(report
            .flush_errors
            .iter()
            .any(|e| e.contains("injected_step2_drain_error")));
        assert_eq!(report.errors, report.flush_errors);
        assert!(
            report.orderflow_receipt.as_ref().is_some_and(|r| !r.clean),
            "P1-07: orderflow receipt MUST be marked clean=false"
        );
        let manifest = report
            .run_artifacts_manifest
            .as_ref()
            .expect("Step 4 manifest MUST still be written after Step 2 error");
        assert!(manifest.had_gap);
        assert!(!manifest.orderflow_journal.clean);
        // Verify on-disk receipt & manifest agree cleanly under strict verifier!
        let verified = verify_run_artifacts_manifest(&dir)
            .expect("on-disk manifest & unclean receipt must stay self-consistent");
        assert!(verified.had_gap);
        assert!(!verified.orderflow_journal.clean);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn p1_07_manifest_error_propagates_into_ordered_shutdown_report_and_forces_gap_and_unclean() {
        let dir = std::env::temp_dir().join(format!(
            "mev_core_p1_07_manifest_err_{}_{}",
            std::process::id(),
            SystemClock.now_unix_ms()
        ));
        let _ = fs::remove_dir_all(&dir);
        let contract = RunDirContract::from_run_dir(&dir);
        let cfg = UnifiedTelemetryConfig::full_for_entry_mode(
            EntryMode::Replay,
            contract,
            Arc::new(mev_contracts::VirtualClock::new(1_798_260_100_000)),
            "run-p1-07-manifest-err".to_string(),
            1,
        );
        let sink = UnifiedTelemetrySink::open_with_config(cfg).expect("open full sink");

        // Inject a non-contiguous rotated state-stream segment on disk (skipping `.0001.jsonl`)
        // so manifest build/verification MUST detect an error during Step 4!
        fs::write(dir.join("state-stream-frames.0002.jsonl"), "{\"corrupt\":true}\n")
            .expect("write non-contiguous segment");

        let report = sink
            .execute_ordered_shutdown_with_hooks(false, || {}, |_| Ok(()))
            .expect("shutdown finishes all 5 steps and propagates manifest error");
        assert_eq!(report.phases.as_slice(), &ShutdownPhase::ORDERED_SEQUENCE);
        assert!(
            report.had_gap,
            "P1-07: manifest error MUST force OrderedShutdownReport.had_gap = true"
        );
        assert!(
            !report.errors.is_empty(),
            "P1-07: manifest error MUST propagate into OrderedShutdownReport.errors"
        );
        assert_eq!(report.errors, report.flush_errors);
        assert!(
            report.orderflow_receipt.as_ref().is_some_and(|r| !r.clean),
            "P1-07: manifest error MUST force orderflow_receipt.clean = false"
        );
        assert!(report.into_strict_result().is_err());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn g03_record_orderflow_event_writes_payloads_jsonl_and_48b_binary_journal_in_lockstep() {
        use mev_contracts::{
            HotPoolTier, OrderflowEvent, OrderflowPayload, OrderflowStreamKind,
            SimulatedCallPayload,
        };
        use std::sync::atomic::AtomicBool;

        let dir = std::env::temp_dir().join(format!(
            "mev_core_g03_lockstep_{}_{}",
            std::process::id(),
            SystemClock.now_unix_ms()
        ));
        let _ = fs::remove_dir_all(&dir);
        let contract = RunDirContract::from_run_dir(&dir);
        let cfg = UnifiedTelemetryConfig::full_for_entry_mode(
            EntryMode::Replay,
            contract,
            Arc::new(mev_contracts::VirtualClock::new(1_798_260_200_000)),
            "run-g03-lockstep".to_string(),
            1,
        );
        let sink = UnifiedTelemetrySink::open_with_config(cfg).expect("open full sink");

        let h_mem = alloy_primitives::B256::repeat_byte(0x11);
        let h_sim = alloy_primitives::B256::repeat_byte(0x22);
        let h_mb = alloy_primitives::B256::repeat_byte(0x33);
        let h_servo = alloy_primitives::B256::repeat_byte(0x44);
        let h_ms = alloy_primitives::B256::repeat_byte(0x55);

        let events = vec![
            OrderflowEvent {
                stream_kind: OrderflowStreamKind::PublicMempool,
                stream_name: "public-mempool".into(),
                tier: HotPoolTier::BestEffortMempool,
                connection_epoch: 1,
                seq: 1,
                target_block: Some(26_708_685),
                received_at_ms: 1_798_260_200_001,
                payload: OrderflowPayload::PublicMempool {
                    tx_hash: h_mem,
                    from: alloy_primitives::Address::repeat_byte(0x01),
                    to: Some(alloy_primitives::Address::repeat_byte(0x02)),
                    raw_tx: alloy_primitives::Bytes::from_static(&[0x02, 0xf8, 0x01, 0x02]),
                },
                cancel_token: Arc::new(AtomicBool::new(false)),
            },
            OrderflowEvent {
                stream_kind: OrderflowStreamKind::PublicMempool,
                stream_name: "public-mempool".into(),
                tier: HotPoolTier::BestEffortMempool,
                connection_epoch: 1,
                seq: 2,
                target_block: Some(26_708_685),
                received_at_ms: 1_798_260_200_002,
                payload: OrderflowPayload::SimulatedCall(SimulatedCallPayload {
                    tx_hash: h_sim,
                    from: alloy_primitives::Address::repeat_byte(0x03),
                    to: Some(alloy_primitives::Address::repeat_byte(0x04)),
                    data: alloy_primitives::Bytes::from_static(&[0xab, 0xcd]),
                    value: alloy_primitives::U256::ZERO,
                    gas_limit: 150_000,
                    max_fee_per_gas_wei: 15_000_000_000,
                    nonce: 2,
                    target_block: Some(26_708_685),
                }),
                cancel_token: Arc::new(AtomicBool::new(false)),
            },
            OrderflowEvent {
                stream_kind: OrderflowStreamKind::MevBlocker,
                stream_name: "mev-blocker".into(),
                tier: HotPoolTier::BestEffortMempool,
                connection_epoch: 1,
                seq: 3,
                target_block: Some(26_708_685),
                received_at_ms: 1_798_260_200_003,
                payload: OrderflowPayload::MevBlocker {
                    tx_hash: h_mb,
                    hint_json: r#"{"txHash":"0x3333333333333333333333333333333333333333333333333333333333333333"}"#.into(),
                },
                cancel_token: Arc::new(AtomicBool::new(false)),
            },
            OrderflowEvent {
                stream_kind: OrderflowStreamKind::Servo,
                stream_name: "servo".into(),
                tier: HotPoolTier::HighPriority,
                connection_epoch: 1,
                seq: 4,
                target_block: Some(26_708_685),
                received_at_ms: 1_798_260_200_004,
                payload: OrderflowPayload::Servo {
                    order_id: "servo-1".into(),
                    target_block: 26_708_685,
                    raw_payload: format!(r#"{{"txs":[{{"txHash":"{h_servo:#x}"}}]}}"#),
                },
                cancel_token: Arc::new(AtomicBool::new(false)),
            },
            OrderflowEvent {
                stream_kind: OrderflowStreamKind::MevShare,
                stream_name: "mev-share".into(),
                tier: HotPoolTier::HighPriority,
                connection_epoch: 1,
                seq: 5,
                target_block: Some(26_708_685),
                received_at_ms: 1_798_260_200_005,
                payload: OrderflowPayload::MevShare {
                    hint_hash: h_ms,
                    logs_json: r#"{"logs":[{"address":"0x1111111111111111111111111111111111111111"}]}"#.into(),
                },
                cancel_token: Arc::new(AtomicBool::new(false)),
            },
        ];

        for ev in &events {
            sink.record_orderflow_payload_provenance_event(26_708_684, ev)
                .expect("record orderflow event");
        }

        let report = sink
            .execute_ordered_shutdown_with_hooks(false, || {}, |_| Ok(()))
            .expect("clean shutdown");
        assert!(!report.had_gap);
        assert!(report.errors.is_empty());

        let payloads = read_orderflow_payload_provenance_jsonl(
            &dir.join("orderflow-journal").join(ORDERFLOW_PAYLOADS_FILENAME),
        )
        .expect("read payloads.jsonl");
        assert_eq!(payloads.len(), 5);
        assert_eq!(payloads[0].stream_source, "public-mempool");
        assert_eq!(payloads[1].stream_source, "public-mempool");
        assert_eq!(payloads[2].stream_source, "mev-blocker");
        assert_eq!(payloads[3].stream_source, "servo");
        assert_eq!(payloads[4].stream_source, "mev-share");
        assert!(payloads[0].raw_tx_hex.is_some());
        assert!(payloads[1].simulated_call.is_some());
        assert!(payloads[2].raw_json.is_some());
        assert!(payloads[3].raw_json.is_some());
        assert!(payloads[4].mev_share_hint_json.is_some());

        let journal_integrity = read_orderflow_journal_dir(&dir.join("orderflow-journal"))
            .expect("decode 48B binary orderflow journal");
        let admitted_hashes: Vec<[u8; 32]> = journal_integrity
            .records
            .iter()
            .filter_map(|r| match r {
                OrderflowJournalRecord::TxAdmitted { hash, .. } => Some(*hash),
                _ => None,
            })
            .collect();
        assert_eq!(
            admitted_hashes,
            vec![h_mem.0, h_sim.0, h_mb.0, h_servo.0, h_ms.0],
            "G-03: 48-byte binary journal TxAdmitted records MUST stay 1:1 with payloads.jsonl!"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn u3_item8_zero_clone_ingress_timestamps_match_cloned_snapshot_byte_for_byte() {
        use crate::state_stream_journal::disk_writer::{
            snapshot_to_core_node, snapshot_to_core_node_with_timestamps,
        };
        use std::collections::BTreeMap;

        let base = StreamFrameSnapshot {
            stream_name: "bombora".to_string(),
            ws_url: "wss://stream.example/ws?token=secret".to_string(),
            connection_epoch: 3,
            seq: 42,
            target_block: Some(26_708_685),
            target_slot: Some(11_000_042),
            fee_recipient: Some("0x85c2e985a4fb5c3ff25ee27ee424abd851e4cb33".to_string()),
            has_trusted_metadata: true,
            received_at_ms: 1_798_200_000_123.0,
            earliest_expires_at_ms: 1_798_200_005_123.0,
            active_venue_count: 0,
            venues: Vec::new(),
            priced_addresses: vec!["0x1111111111111111111111111111111111111111".to_string()],
            state_diff_addresses: vec!["0x1111111111111111111111111111111111111111".to_string()],
            withdrawn_addresses: Vec::new(),
            conflicting_addresses: Vec::new(),
            merged_state_diff: BTreeMap::new(),
            state_diff_digest: "0x".to_string() + &"ab".repeat(32),
            slot_count: 1,
            venue_input_digests: Some(vec![("v1".to_string(), "0x".to_string() + &"cd".repeat(32))]),
        };

        let override_rec: u64 = 1_798_200_000_999;
        let override_exp: u64 = 1_798_200_001_199;
        let mut cloned = base.clone();
        cloned.received_at_ms = override_rec as f64;
        cloned.earliest_expires_at_ms = override_exp as f64;

        let safe_url = redact_ws_url(&base.ws_url);
        let node_legacy = snapshot_to_core_node(&cloned, &safe_url);
        let node_zero_clone =
            snapshot_to_core_node_with_timestamps(&base, &safe_url, override_rec, override_exp);
        assert_eq!(node_zero_clone, node_legacy);
    }

    #[test]
    fn concurrent_dual_stream_bombora_and_titan_eu_profitable_staging_preserves_both_waves_without_overwrite(
    ) {
        use mev_contracts::{WaveChannelKind, WaveDisposition, WaveDispositionKind};
        use std::sync::Barrier;

        let dir = std::env::temp_dir().join(format!(
            "mev_core_dual_stream_telemetry_{}_{}",
            std::process::id(),
            SystemClock.now_unix_ms()
        ));
        let _ = fs::remove_dir_all(&dir);
        let contract = RunDirContract::from_run_dir(&dir);
        let clock = Arc::new(mev_contracts::VirtualClock::new(1_798_300_000_000));
        let mut cfg = UnifiedTelemetryConfig::full_for_entry_mode(
            EntryMode::Live,
            contract,
            Arc::clone(&clock) as Arc<dyn RuntimeClock>,
            "run-dual-stream-concurrent".to_string(),
            1,
        );
        cfg.enable_flight_recorder_bin = false;
        let sink = Arc::new(UnifiedTelemetrySink::open_with_config(cfg).expect("open full sink"));

        let waves_per_stream = 16u64;
        let barrier = Arc::new(Barrier::new(2));

        let spawn_stream = |stream: &'static str, trace_base: i64, gross_base: u128| {
            let sink = Arc::clone(&sink);
            let barrier = Arc::clone(&barrier);
            std::thread::spawn(move || {
                for seq in 1..=waves_per_stream {
                    let trace_id = trace_base + seq as i64;
                    let gross = (gross_base + u128::from(seq) * 1_000_000_000_000u128).to_string();
                    let net = (gross_base / 2 + u128::from(seq) * 500_000_000_000u128).to_string();
                    let rec_ms = 1_798_300_000_000 + seq * 100;
                    let log_rec = StateStreamLogRecord {
                        stream_name: stream.to_string(),
                        connection_epoch: 1,
                        target_block: 26_720_001,
                        seq,
                        outcome: StateStreamEvalOutcome::ProfitableOpportunity,
                        venues: 12,
                        slots: 64,
                        probed: 40,
                        cycles: 112,
                        r2_cap: 0,
                        r2_ms: 8.5,
                        enum_ms: 11.2,
                        r3a_ms: 24.0,
                        r3a_build_ms: 0.1,
                        r3a_rust_ms: 24.0,
                        total_ms: 45.0,
                        closure_fallback: false,
                        received_at_ms: rec_ms,
                        queued_at_ms: rec_ms,
                        eval_started_at_ms: rec_ms + 1,
                        first_wave_ready_at_ms: Some(rec_ms + 46),
                        r2_cache_hit: Some(12),
                        r2_wit_hit: Some(10),
                        r2_dirty: Some(40),
                        r2_loc_hit: None,
                        r2_loc_ms: None,
                        r3a_trials: Some(8),
                        best_gross_wei: Some(gross.clone()),
                        gas_used: Some(210_000),
                        reason: None,
                    };
                    let shadow = StateStreamShadowRecord {
                        ts: format_utc_iso8601_ms(rec_ms as i64),
                        stream_name: stream.to_string(),
                        snapshot_seq: seq,
                        disposition: "dry_run_logged".to_string(),
                        accepted: true,
                        channel: "dryrun".to_string(),
                        bundle_mode: "state-stream-atomic".to_string(),
                        mode: "dry-run".to_string(),
                        submission_id: format!("sub-{stream}-{seq}"),
                        arb_tx_hash: format!("0x{:064x}", (trace_id as u64)),
                        revision: seq,
                        signal_id: format!("0x{:064x}", (trace_id as u64) + 1_000),
                        target_block: 26_720_001,
                        replacement_uuid: format!("state-stream:{stream}:26720001"),
                        wire_replacement_uuid: format!("wire-{stream}-{seq}"),
                        wave: 1,
                        bundle_order: vec![format!("0x{:064x}", (trace_id as u64))],
                        tx_count: 1,
                        reverting_tx_hashes: Vec::new(),
                        builders: vec![stream.to_string()],
                        profit_token: "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2".to_string(),
                        bribe_mode: "coinbase".to_string(),
                        amount_in_weth: "1000000000000000000".to_string(),
                        gross_profit_raw: gross.clone(),
                        gross_profit_weth: gross.clone(),
                        base_gas_cost_wei: "1000000000000000".to_string(),
                        coinbase_bid_wei: "2000000000000000".to_string(),
                        net_profit_wei: net.clone(),
                        gas_used: "210000".to_string(),
                        hops: 2,
                        edge_ids: vec![format!("e1-{stream}"), format!("e2-{stream}")],
                        eval_ms: 45.0,
                    };

                    // Synchronize both threads so `bombora` and `titan-eu` stage the EXACT SAME
                    // `(connection_epoch=1, seq)` concurrently BEFORE either calls disposition!
                    barrier.wait();
                    sink.stage_profitable_frame_for_disposition(PendingProfitableFrame {
                        trace_id,
                        stream_name: stream.to_string(),
                        connection_epoch: 1,
                        seq,
                        target_block: 26_720_001,
                        parent_block: 26_720_000,
                        parent_block_hash: format!("0x{}", "aa".repeat(32)),
                        is_hot_frame: true,
                        used_frozen_closure: true,
                        log_record: log_rec,
                        recording_facts: RecordedEvaluationFacts {
                            r2_quotes: Vec::new(),
                            enum_table: None,
                            enum_candidates: Vec::new(),
                            cycle_executions: Vec::new(),
                            compilation: None,
                            self_heal: None,
                        },
                        callback_emit_to_ts_enter_ms: Some(0),
                        shadow_record: Some(shadow),
                    })
                    .expect("stage profitable frame");

                    // Wait until BOTH streams have staged the same `seq` simultaneously!
                    barrier.wait();
                    assert!(
                        sink.pending_profitable_frame_count() >= 1,
                        "staged frame disappeared before disposition"
                    );

                    // Reverse disposition order on odd/even seqs to exercise arbitrary interleaving!
                    if (seq % 2 == 1 && stream == "bombora")
                        || (seq % 2 == 0 && stream == "titan-eu")
                    {
                        std::thread::sleep(Duration::from_millis(1));
                    }

                    sink.record_wave_disposition(&WaveDisposition {
                        stream_name: stream.to_string(),
                        connection_epoch: 1,
                        seq,
                        target_block: 26_720_001,
                        logical_replacement_uuid: format!("state-stream:{stream}:26720001"),
                        cancel_gen: 0,
                        revision: seq,
                        wave_index: 1,
                        channel: WaveChannelKind::DryRun,
                        kind: WaveDispositionKind::DryRunSignedReady,
                        first_wave_ready_at_ms: Some(rec_ms + 46),
                        signed_tx_hash: Some(alloy_primitives::B256::repeat_byte(seq as u8)),
                        submission_id: Some(format!("sub-{stream}-{seq}")),
                        reason: None,
                        remote_order_unknown: false,
                    })
                    .expect("record wave disposition");
                    barrier.wait();
                }
            })
        };

        let h1 = spawn_stream("bombora", 1_000, 10_000_000_000_000_000);
        let h2 = spawn_stream("titan-eu", 2_000, 20_000_000_000_000_000);
        h1.join().expect("bombora worker");
        h2.join().expect("titan-eu worker");

        assert_eq!(sink.pending_profitable_frame_count(), 0);
        assert_eq!(
            sink.recorded_dispositions().len(),
            (waves_per_stream * 2) as usize
        );

        let report = sink
            .execute_ordered_shutdown_with_hooks(false, || {}, |_| Ok(()))
            .expect("clean ordered shutdown");
        assert!(!report.had_gap);
        assert!(report.flush_errors.is_empty());
        assert!(report.orderflow_receipt.as_ref().is_some_and(|r| r.clean));
        verify_run_artifacts_manifest(&dir).expect("manifest verification passes");

        // Verify ALL 32 waves (16 bombora + 16 titan-eu) exist in live.log, shadow.jsonl,
        // state-stream-frames.jsonl, AND flight-recorder/index.sqlite with exact trace IDs!
        let live_log = fs::read_to_string(dir.join("live.log")).expect("read live.log");
        let bombora_log_lines = live_log
            .lines()
            .filter(|l| l.contains("stream=bombora") && l.contains("outcome=profitable_opportunity"))
            .count();
        let titan_log_lines = live_log
            .lines()
            .filter(|l| l.contains("stream=titan-eu") && l.contains("outcome=profitable_opportunity"))
            .count();
        assert_eq!(bombora_log_lines, waves_per_stream as usize);
        assert_eq!(titan_log_lines, waves_per_stream as usize);

        let shadow_raw =
            fs::read_to_string(dir.join("state-stream-shadow.jsonl")).expect("read shadow.jsonl");
        let bombora_shadows = shadow_raw
            .lines()
            .filter(|l| l.contains("\"streamName\":\"bombora\""))
            .count();
        let titan_shadows = shadow_raw
            .lines()
            .filter(|l| l.contains("\"streamName\":\"titan-eu\""))
            .count();
        assert_eq!(bombora_shadows, waves_per_stream as usize);
        assert_eq!(titan_shadows, waves_per_stream as usize);

        let frames_jsonl = fs::read_to_string(dir.join("state-stream-frames.jsonl"))
            .expect("read state-stream-frames.jsonl");
        let mut bombora_lc = 0usize;
        let mut titan_lc = 0usize;
        let mut bombora_marks = 0usize;
        let mut titan_marks = 0usize;
        for line in frames_jsonl.lines() {
            if line.contains("\"type\":\"frame_lifecycle\"") {
                if line.contains("\"streamName\":\"bombora\"") {
                    bombora_lc += 1;
                } else if line.contains("\"streamName\":\"titan-eu\"") {
                    titan_lc += 1;
                }
            } else if line.contains("\"type\":\"frame_submitted_mark\"") {
                if line.contains("\"streamName\":\"bombora\"") {
                    bombora_marks += 1;
                } else if line.contains("\"streamName\":\"titan-eu\"") {
                    titan_marks += 1;
                }
            }
        }
        assert_eq!(bombora_lc, waves_per_stream as usize);
        assert_eq!(titan_lc, waves_per_stream as usize);
        assert_eq!(bombora_marks, waves_per_stream as usize);
        assert_eq!(titan_marks, waves_per_stream as usize);

        // 3 SQLite rows per wave (S4_R2_PROBE + S5_ENUM + S9_SIGN_WIRE) × 32 waves = 96 rows,
        // 32 distinct trace_ids (1001..=1016 for bombora, 2001..=2016 for titan-eu)!
        assert_eq!(
            sink.sqlite().count_events().unwrap(),
            (waves_per_stream * 2 * 3) as i64
        );
        assert_eq!(
            sink.sqlite().count_distinct_traces().unwrap(),
            (waves_per_stream * 2) as i64
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn p1_2_async_orderflow_payloads_writer_flushes_completely_in_fifo_order_on_shutdown_and_drop()
    {
        // Part A: Explicit ordered shutdown drains & flushes all 250 queued async writes in FIFO order.
        let dir_shutdown = std::env::temp_dir().join(format!(
            "mev_core_p1_2_payloads_shutdown_{}_{}",
            std::process::id(),
            SystemClock.now_unix_ms()
        ));
        let _ = fs::remove_dir_all(&dir_shutdown);
        let cfg_a = UnifiedTelemetryConfig::full_for_entry_mode(
            EntryMode::Live,
            RunDirContract::from_run_dir(&dir_shutdown),
            Arc::new(mev_contracts::VirtualClock::new(1_798_270_000_000)),
            "run-p1-2-shutdown".to_string(),
            1,
        );
        let sink_a = UnifiedTelemetrySink::open_with_config(cfg_a).expect("open sink A");
        let total_a = 250usize;
        for idx in 0..total_a {
            let mut hash = [0u8; 32];
            hash[24..32].copy_from_slice(&(idx as u64).to_be_bytes());
            let raw = vec![0x02, 0xf8, (idx & 0xff) as u8, ((idx >> 8) & 0xff) as u8];
            sink_a
                .record_orderflow_payload_provenance_raw(
                    OrderflowTxSource::PublicMempool,
                    26_720_000 + (idx as u64 / 50),
                    Some(26_720_001 + (idx as u64 / 50)),
                    hash,
                    Some(&raw),
                    None,
                    None,
                    None,
                )
                .expect("enqueue provenance record A");
        }
        let report_a = sink_a
            .execute_ordered_shutdown_with_hooks(false, || {}, |_| Ok(()))
            .expect("ordered shutdown must flush async payloads writer");
        assert!(!report_a.had_gap);
        assert!(report_a.flush_errors.is_empty());
        assert!(report_a.orderflow_receipt.as_ref().is_some_and(|r| r.clean));
        let manifest_a = verify_run_artifacts_manifest(&dir_shutdown)
            .expect("manifest must verify cleanly with async payloads.jsonl");
        assert!(manifest_a
            .required_artifacts
            .iter()
            .any(|p| p == "orderflow-journal/payloads.jsonl"));

        let payloads_path_a = dir_shutdown
            .join("orderflow-journal")
            .join(ORDERFLOW_PAYLOADS_FILENAME);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let dir_mode = fs::metadata(dir_shutdown.join("orderflow-journal"))
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            let file_mode = fs::metadata(&payloads_path_a).unwrap().permissions().mode() & 0o777;
            assert_eq!(dir_mode, 0o700, "orderflow-journal dir must remain 0700");
            assert_eq!(file_mode, 0o600, "payloads.jsonl must remain 0600");
        }
        let parsed_a = read_orderflow_payload_provenance_jsonl(&payloads_path_a)
            .expect("read payloads.jsonl after shutdown");
        assert_eq!(parsed_a.len(), total_a);
        for (idx, rec) in parsed_a.iter().enumerate() {
            let mut expected_hash = [0u8; 32];
            expected_hash[24..32].copy_from_slice(&(idx as u64).to_be_bytes());
            assert_eq!(rec.schema_version, ORDERFLOW_PAYLOAD_PROVENANCE_SCHEMA_VERSION);
            assert_eq!(rec.stream_source, "public-mempool");
            assert_eq!(
                rec.tx_hash.as_deref(),
                Some(format!("0x{}", hex::encode(expected_hash)).as_str()),
                "strict FIFO order violated at index {idx}"
            );
        }
        let _ = fs::remove_dir_all(&dir_shutdown);

        // Part B: Dropping the sink WITHOUT explicit shutdown MUST still drain & flush 100% in FIFO order!
        let dir_drop = std::env::temp_dir().join(format!(
            "mev_core_p1_2_payloads_drop_{}_{}",
            std::process::id(),
            SystemClock.now_unix_ms()
        ));
        let _ = fs::remove_dir_all(&dir_drop);
        let cfg_b = UnifiedTelemetryConfig::full_for_entry_mode(
            EntryMode::Live,
            RunDirContract::from_run_dir(&dir_drop),
            Arc::new(mev_contracts::VirtualClock::new(1_798_270_100_000)),
            "run-p1-2-drop".to_string(),
            1,
        );
        let total_b = 150usize;
        {
            let sink_b = UnifiedTelemetrySink::open_with_config(cfg_b).expect("open sink B");
            for idx in 0..total_b {
                let mut hash = [0u8; 32];
                hash[24..32].copy_from_slice(&(idx as u64).to_be_bytes());
                sink_b
                    .record_orderflow_payload_provenance_raw(
                        OrderflowTxSource::MevShare,
                        26_720_100,
                        Some(26_720_101),
                        hash,
                        None,
                        None,
                        Some(&format!(r#"{{"logs":[],"seq":{idx}}}"#)),
                        None,
                    )
                    .expect("enqueue provenance record B");
            }
            // Drop `sink_b` directly without calling shutdown or flush!
        }
        let payloads_path_b = dir_drop
            .join("orderflow-journal")
            .join(ORDERFLOW_PAYLOADS_FILENAME);
        let parsed_b = read_orderflow_payload_provenance_jsonl(&payloads_path_b)
            .expect("read payloads.jsonl after Drop");
        assert_eq!(
            parsed_b.len(),
            total_b,
            "Drop MUST drain and flush all queued async payloads.jsonl lines!"
        );
        for (idx, rec) in parsed_b.iter().enumerate() {
            let mut expected_hash = [0u8; 32];
            expected_hash[24..32].copy_from_slice(&(idx as u64).to_be_bytes());
            assert_eq!(rec.stream_source, "mev-share");
            assert_eq!(
                rec.tx_hash.as_deref(),
                Some(format!("0x{}", hex::encode(expected_hash)).as_str()),
                "Drop FIFO order violated at index {idx}"
            );
        }
        let _ = fs::remove_dir_all(&dir_drop);
    }

    #[test]
    fn c12_1_sqlite_stage_timestamps_are_monotonic_not_synthetic() {
        use mev_contracts::{WaveChannelKind, WaveDisposition, WaveDispositionKind};
        use rusqlite::{Connection, OpenFlags};

        // 1. Preserve `StageId::S7EvGate` exact enum variant name and numeric ID (`7`).
        assert_eq!(StageId::S7EvGate as u8, 7);
        assert_eq!(StageId::from_u8(7), Some(StageId::S7EvGate));
        assert_eq!(stage_name_by_id(StageId::S7EvGate as u8), "S7_EV_GATE");

        let dir = std::env::temp_dir().join(format!(
            "mev_core_c12_1_stage_ts_{}_{}",
            std::process::id(),
            SystemClock.now_unix_ms()
        ));
        let _ = fs::remove_dir_all(&dir);
        let contract = RunDirContract::from_run_dir(&dir);
        let base_ms: u64 = 1_798_500_000_000;
        let clock = Arc::new(mev_contracts::VirtualClock::new(base_ms));
        let cfg = UnifiedTelemetryConfig::full_for_entry_mode(
            EntryMode::Live,
            contract,
            Arc::clone(&clock) as Arc<dyn RuntimeClock>,
            "run-c12-1-monotonic-ts".to_string(),
            1,
        );
        let sink = UnifiedTelemetrySink::open_with_config(cfg).expect("open sink");

        // Case A: Non-causal completion (causal=None) MUST anchor cumulatively from eval_started_at_ms
        // and NEVER emit synthetic `received_at_ms + sid`!
        let rec_a = FrameCompletionRecord {
            trace_id: 501,
            stream_name: "bombora".to_string(),
            connection_epoch: 1,
            seq: 10,
            target_block: 26_800_001,
            parent_block: 26_800_000,
            parent_block_hash: format!("0x{}", "11".repeat(32)),
            is_hot_frame: true,
            used_frozen_closure: true,
            log_record: StateStreamLogRecord {
                stream_name: "bombora".to_string(),
                connection_epoch: 1,
                target_block: 26_800_001,
                seq: 10,
                outcome: StateStreamEvalOutcome::NoProfitableAmount,
                venues: 6,
                slots: 32,
                probed: 18,
                cycles: 40,
                r2_cap: 0,
                r2_ms: 12.345,
                enum_ms: 7.655,
                r3a_ms: 15.0,
                r3a_build_ms: 0.4,
                r3a_rust_ms: 14.6,
                total_ms: 35.0,
                closure_fallback: false,
                received_at_ms: base_ms,
                queued_at_ms: base_ms + 1,
                eval_started_at_ms: base_ms + 50,
                first_wave_ready_at_ms: None,
                r2_cache_hit: Some(5),
                r2_wit_hit: Some(4),
                r2_dirty: Some(18),
                r2_loc_hit: None,
                r2_loc_ms: None,
                r3a_trials: Some(8),
                best_gross_wei: None,
                gas_used: None,
                reason: None,
            },
            recording_facts: RecordedEvaluationFacts {
                r2_quotes: Vec::new(),
                enum_table: None,
                enum_candidates: Vec::new(),
                cycle_executions: Vec::new(),
                compilation: None,
                self_heal: None,
            },
            disposition: None,
            callback_emit_to_ts_enter_ms: None,
            shadow_record: None,
        };
        sink.record_state_stream_frame_complete(&rec_a)
            .expect("record non-causal completion");

        // Case B: Causal profitable completion with real monotonic ns timestamps across S4..S9
        // MUST emit S4_R2_PROBE, S5_ENUM, S6_R3A_SIZE, S7_EV_GATE, and S9_SIGN_WIRE in strictly
        // monotonic order!
        let t_base_ns: u64 = (base_ms + 200) * 1_000_000;
        let causal_b = CausalStageTelemetry {
            r2_start_ns: Some(t_base_ns + 1_000_000),
            r2_end_ns: Some(t_base_ns + 9_500_000),
            enum_start_ns: Some(t_base_ns + 9_600_000),
            enum_end_ns: Some(t_base_ns + 18_200_000),
            r3a_start_ns: Some(t_base_ns + 18_300_000),
            r3a_end_ns: Some(t_base_ns + 37_900_000),
            settle_start_ns: Some(t_base_ns + 38_100_000),
            settle_end_ns: Some(t_base_ns + 41_400_000),
            admission_wait_us: 350,
            worker_wait_us: 120,
            cpu_time_us: 72_400,
            sync_wait_us: 90,
            cancel_waste_us: 0,
            wall_time_us: 40_400,
            useful_work_us: 39_800,
            tier_yield_count: 1,
            preemption_latency_us: None,
            r2_missing_probes: 0,
            r2_parse_diff_us: 180,
            r2_tx_open_count: 4,
            r2_tx_open_us: 110,
            r2_cpu_time_us: 24_000,
            enum_overlay_us: 8_100,
            enum_base_deep_wait_us: 500,
            enum_timed_out: false,
            tpl_hit: 26,
            tpl_cold_miss: 2,
            tpl_build_us: 340,
            post_cutover_cold_miss: false,
            r3a_cpu_time_us: 48_400,
            r3a_tx_open_count: 4,
            r3a_tx_open_us: 95,
            r3a_all_revert_seats: 12,
            r3a_probe3_all_revert_seats: 8,
            r3a_full6_all_revert_seats: 4,
            r3a_cancelled_trials_executed: 0,
            r3a_pre_cancel_cpu_us: 0,
            r3a_post_cancel_cpu_us: 0,
            r3a_session_reused: 3,
            settle_us: 3_300,
            e2e_us: Some(41_400),
            rss_kb: Some(512_000),
            eval_records_len: Some(64),
            first_wave_hop: 2,
            first_e2e_us: 41_400,
            wave_upgrades: 0,
            preempted_after_emit: false,
            enum_max_hop_done: 6,
            r3a_max_hop_done: 6,
            r3a_entered: true,
            ..CausalStageTelemetry::default()
        };
        let rec_b = FrameCompletionRecord {
            trace_id: 502,
            stream_name: "titan-eu".to_string(),
            connection_epoch: 1,
            seq: 11,
            target_block: 26_800_001,
            parent_block: 26_800_000,
            parent_block_hash: format!("0x{}", "11".repeat(32)),
            is_hot_frame: true,
            used_frozen_closure: true,
            log_record: StateStreamLogRecord {
                stream_name: "titan-eu".to_string(),
                connection_epoch: 1,
                target_block: 26_800_001,
                seq: 11,
                outcome: StateStreamEvalOutcome::ProfitableOpportunity,
                venues: 10,
                slots: 64,
                probed: 32,
                cycles: 112,
                r2_cap: 0,
                r2_ms: 8.5,
                enum_ms: 8.6,
                r3a_ms: 19.6,
                r3a_build_ms: 0.34,
                r3a_rust_ms: 19.2,
                total_ms: 40.4,
                closure_fallback: false,
                received_at_ms: base_ms + 200,
                queued_at_ms: base_ms + 200,
                eval_started_at_ms: base_ms + 201,
                first_wave_ready_at_ms: Some(base_ms + 242),
                r2_cache_hit: Some(14),
                r2_wit_hit: Some(12),
                r2_dirty: Some(32),
                r2_loc_hit: None,
                r2_loc_ms: None,
                r3a_trials: Some(16),
                best_gross_wei: Some("12000000000000000".to_string()),
                gas_used: Some(240_000),
                reason: None,
            },
            recording_facts: RecordedEvaluationFacts {
                r2_quotes: Vec::new(),
                enum_table: None,
                enum_candidates: Vec::new(),
                cycle_executions: Vec::new(),
                compilation: None,
                self_heal: None,
            },
            disposition: Some(WaveDisposition {
                stream_name: "titan-eu".to_string(),
                connection_epoch: 1,
                seq: 11,
                target_block: 26_800_001,
                logical_replacement_uuid: "state-stream:titan-eu:26800001".to_string(),
                cancel_gen: 0,
                revision: 1,
                wave_index: 1,
                channel: WaveChannelKind::DryRun,
                kind: WaveDispositionKind::DryRunSignedReady,
                first_wave_ready_at_ms: Some(base_ms + 242),
                signed_tx_hash: Some(alloy_primitives::B256::repeat_byte(0xab)),
                submission_id: Some("sub-c12-1-502".to_string()),
                reason: None,
                remote_order_unknown: false,
            }),
            callback_emit_to_ts_enter_ms: Some(0),
            shadow_record: None,
        };
        sink.record_completed_frame_with_causal(&rec_b, Some(&causal_b))
            .expect("record causal profitable completion");

        let report = sink
            .execute_ordered_shutdown_with_hooks(false, || {}, |_| Ok(()))
            .expect("shutdown");
        assert!(!report.had_gap);

        let conn = Connection::open_with_flags(
            dir.join("flight-recorder/index.sqlite"),
            OpenFlags::SQLITE_OPEN_READ_ONLY,
        )
        .expect("open sqlite read-only");

        let query_trace = |tid: i64| -> Vec<(i64, String, u64)> {
            let mut stmt = conn
                .prepare("SELECT stage_id, stage_name, timestamp_ns FROM trace_events WHERE trace_id = ?1 ORDER BY id ASC")
                .expect("prepare");
            stmt.query_map([tid], |r| {
                let ts_str: String = r.get(2)?;
                let ts_ns = ts_str.parse::<u64>().expect("valid u64 timestamp_ns");
                Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, ts_ns))
            })
            .expect("query")
            .map(|x| x.expect("row"))
            .collect()
        };

        // Trace 501 (causal=None): verify NOT synthetic `received_at_ms + sid`!
        let rows_a = query_trace(501);
        assert_eq!(rows_a.len(), 2);
        let synthetic_s4 = (base_ms + u64::from(StageId::S4R2Probe as u8)) * 1_000_000;
        let synthetic_s5 = (base_ms + u64::from(StageId::S5Enum as u8)) * 1_000_000;
        assert_ne!(
            rows_a[0].2, synthetic_s4,
            "S4 timestamp MUST NOT be synthetic received_at_ms + 4"
        );
        assert_ne!(
            rows_a[1].2, synthetic_s5,
            "S5 timestamp MUST NOT be synthetic received_at_ms + 5"
        );
        assert_eq!(rows_a[0].2, (base_ms + 50) * 1_000_000 + 12_345_000);
        assert_eq!(rows_a[1].2, rows_a[0].2 + 7_655_000);
        assert!(rows_a[0].2 <= rows_a[1].2);

        // Trace 502 (causal=Some): verify S4, S5, S6, S7_EV_GATE, S9 exact real monotonic timestamps!
        let rows_b = query_trace(502);
        let stage_ids: Vec<i64> = rows_b.iter().map(|r| r.0).collect();
        let stage_names: Vec<&str> = rows_b.iter().map(|r| r.1.as_str()).collect();
        assert_eq!(stage_ids, vec![4, 5, 6, 7, 9]);
        assert_eq!(
            stage_names,
            vec![
                "S4_R2_PROBE",
                "S5_ENUM",
                "S6_R3A_SIZE",
                "S7_EV_GATE",
                "S9_SIGN_WIRE"
            ]
        );
        assert_eq!(rows_b[0].2, causal_b.r2_end_ns.unwrap());
        assert_eq!(rows_b[1].2, causal_b.enum_end_ns.unwrap());
        assert_eq!(rows_b[2].2, causal_b.r3a_end_ns.unwrap());
        assert_eq!(rows_b[3].2, causal_b.settle_start_ns.unwrap());
        assert_eq!(rows_b[4].2, causal_b.settle_end_ns.unwrap());
        for w in rows_b.windows(2) {
            assert!(
                w[0].2 <= w[1].2,
                "stage timestamps must be strictly monotonic: {} ({}) > {} ({})",
                w[0].1,
                w[0].2,
                w[1].1,
                w[1].2
            );
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn c12_1_four_dim_profitability_and_7point_serialization() {
        use mev_contracts::{WaveChannelKind, WaveDisposition, WaveDispositionKind};
        use std::process::Command;

        // 1. Verify forward/backward JSON compatibility of new contracts (`#[serde(default)]` + ignore unknown fields).
        let empty_causal: CausalStageTelemetry =
            serde_json::from_str(r#"{"futureUnknownField":123}"#)
                .expect("empty/future causal json must deserialize");
        assert_eq!(empty_causal, CausalStageTelemetry::default());
        assert_eq!(empty_causal.first_wave_hop, 0);
        assert_eq!(empty_causal.first_e2e_us, 0);
        assert_eq!(empty_causal.wave_upgrades, 0);
        assert!(!empty_causal.preempted_after_emit);
        assert_eq!(empty_causal.enum_max_hop_done, 0);
        assert_eq!(empty_causal.r3a_max_hop_done, 0);
        assert!(!empty_causal.r3a_entered);
        let empty_cutover: CutoverSegmentTelemetry =
            serde_json::from_str(r#"{"unknownSeg":999}"#)
                .expect("empty/future cutover json must deserialize");
        assert_eq!(empty_cutover, CutoverSegmentTelemetry::default());
        let empty_prof: ProfitabilityFourDimSummary =
            serde_json::from_str(r#"{"extraField":"ok"}"#)
                .expect("empty/future profitability json must deserialize");
        assert_eq!(empty_prof, ProfitabilityFourDimSummary::default());

        // 2. Build a synthetic run_dir exercising all 7 points, 4-dim rollup dedup,
        //    cutover segments, startup identity, and causal live.log serialization.
        let dir = std::env::temp_dir().join(format!(
            "mev_core_c12_1_four_dim_{}_{}",
            std::process::id(),
            SystemClock.now_unix_ms()
        ));
        let _ = fs::remove_dir_all(&dir);
        let base_ms: u64 = 1_798_600_000_000;
        let clock = Arc::new(mev_contracts::VirtualClock::new(base_ms));
        let cfg = UnifiedTelemetryConfig::full_for_entry_mode(
            EntryMode::Live,
            RunDirContract::from_run_dir(&dir),
            Arc::clone(&clock) as Arc<dyn RuntimeClock>,
            "run-c12-1-four-dim".to_string(),
            1,
        );
        let sink = UnifiedTelemetrySink::open_with_config(cfg).expect("open sink");

        sink.record_startup_identity("1aa7b9c257ec", Some("729c7db18cdd"))
            .expect("record startup identity");
        sink.record_cutover_segments(&CutoverSegmentTelemetry {
            block_number: 26_900_000,
            mdbx_wait_us: 1_200,
            get_logs_us: 3_400,
            l0_price_us: 11_500,
            enum_table_us: 2_800,
            probe_refresh_us: 1_900,
            publish_us: 450,
            total_us: 21_250,
            superseded: false,
        })
        .expect("record cutover 1");
        sink.record_cutover_segments(&CutoverSegmentTelemetry {
            block_number: 26_900_001,
            mdbx_wait_us: 900,
            get_logs_us: 2_100,
            l0_price_us: 9_200,
            enum_table_us: 2_200,
            probe_refresh_us: 1_100,
            publish_us: 320,
            total_us: 15_820,
            superseded: true,
        })
        .expect("record cutover 2");
        sink.record_block_timing(&BlockTimingRecord {
            phase: "publication-observer".to_string(),
            status: "returned".to_string(),
            source_block: 26_900_000,
            wall_ms: 21.25,
        })
        .expect("record publication-observer");

        let make_wave = |trace_id: i64,
                         stream: &str,
                         seq: u64,
                         target_block: u64,
                         group_uuid: &str,
                         edge_ids: Vec<&str>,
                         rss_kb: u64| {
            let rec_ms = base_ms + seq * 100;
            let causal = CausalStageTelemetry {
                r2_start_ns: Some((rec_ms + 1) * 1_000_000),
                r2_end_ns: Some((rec_ms + 7) * 1_000_000),
                enum_start_ns: Some((rec_ms + 7) * 1_000_000),
                enum_end_ns: Some((rec_ms + 16) * 1_000_000),
                r3a_start_ns: Some((rec_ms + 16) * 1_000_000),
                r3a_end_ns: Some((rec_ms + 34) * 1_000_000),
                settle_start_ns: Some((rec_ms + 34) * 1_000_000),
                settle_end_ns: Some((rec_ms + 38) * 1_000_000),
                admission_wait_us: 200,
                worker_wait_us: 150,
                cpu_time_us: 64_000,
                sync_wait_us: 80,
                cancel_waste_us: 0,
                wall_time_us: 37_000,
                useful_work_us: 36_500,
                tier_yield_count: 0,
                preemption_latency_us: None,
                r2_missing_probes: 0,
                r2_parse_diff_us: 120,
                r2_tx_open_count: 4,
                r2_tx_open_us: 90,
                r2_cpu_time_us: 18_000,
                enum_overlay_us: 8_200,
                enum_base_deep_wait_us: 400,
                enum_timed_out: false,
                tpl_hit: 24,
                tpl_cold_miss: 4,
                tpl_build_us: 510,
                post_cutover_cold_miss: seq == 1,
                r3a_cpu_time_us: 46_000,
                r3a_tx_open_count: 4,
                r3a_tx_open_us: 110,
                r3a_all_revert_seats: 9,
                r3a_probe3_all_revert_seats: 6,
                r3a_full6_all_revert_seats: 3,
                r3a_cancelled_trials_executed: 0,
                r3a_pre_cancel_cpu_us: 0,
                r3a_post_cancel_cpu_us: 0,
                r3a_session_reused: 2,
                settle_us: 4_000,
                e2e_us: Some(38_000),
                rss_kb: Some(rss_kb),
                eval_records_len: Some(32),
                first_wave_hop: 2,
                first_e2e_us: 38_000,
                wave_upgrades: 0,
                preempted_after_emit: false,
                enum_max_hop_done: 6,
                r3a_max_hop_done: 6,
                r3a_entered: true,
                ..CausalStageTelemetry::default()
            };
            let shadow = StateStreamShadowRecord {
                ts: format_utc_iso8601_ms(rec_ms as i64),
                stream_name: stream.to_string(),
                snapshot_seq: seq,
                disposition: "dry_run_logged".to_string(),
                accepted: true,
                channel: "dryrun".to_string(),
                bundle_mode: "state-stream-atomic".to_string(),
                mode: "dry-run".to_string(),
                submission_id: format!("sub-{stream}-{seq}"),
                arb_tx_hash: format!("0x{:064x}", trace_id as u64),
                revision: seq,
                signal_id: format!("0x{:064x}", (trace_id as u64) + 500),
                target_block,
                replacement_uuid: group_uuid.to_string(),
                wire_replacement_uuid: format!("wire-{stream}-{seq}"),
                wave: 1,
                bundle_order: vec![format!("0x{:064x}", trace_id as u64)],
                tx_count: 1,
                reverting_tx_hashes: Vec::new(),
                builders: vec![stream.to_string()],
                profit_token: "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2".to_string(),
                bribe_mode: "coinbase".to_string(),
                amount_in_weth: "1000000000000000000".to_string(),
                gross_profit_raw: "15000000000000000".to_string(),
                gross_profit_weth: "15000000000000000".to_string(),
                base_gas_cost_wei: "1000000000000000".to_string(),
                coinbase_bid_wei: "5000000000000000".to_string(),
                net_profit_wei: "9000000000000000".to_string(),
                gas_used: "210000".to_string(),
                hops: edge_ids.len() as u32,
                edge_ids: edge_ids.into_iter().map(str::to_string).collect(),
                eval_ms: 37.0,
            };
            let rec = FrameCompletionRecord {
                trace_id,
                stream_name: stream.to_string(),
                connection_epoch: 1,
                seq,
                target_block,
                parent_block: target_block - 1,
                parent_block_hash: format!("0x{}", "aa".repeat(32)),
                is_hot_frame: true,
                used_frozen_closure: true,
                log_record: StateStreamLogRecord {
                    stream_name: stream.to_string(),
                    connection_epoch: 1,
                    target_block,
                    seq,
                    outcome: StateStreamEvalOutcome::ProfitableOpportunity,
                    venues: 8,
                    slots: 48,
                    probed: 28,
                    cycles: 112,
                    r2_cap: 0,
                    r2_ms: 6.0,
                    enum_ms: 9.0,
                    r3a_ms: 18.0,
                    r3a_build_ms: 0.51,
                    r3a_rust_ms: 17.4,
                    total_ms: 37.0,
                    closure_fallback: false,
                    received_at_ms: rec_ms,
                    queued_at_ms: rec_ms,
                    eval_started_at_ms: rec_ms + 1,
                    first_wave_ready_at_ms: Some(rec_ms + 38),
                    r2_cache_hit: Some(12),
                    r2_wit_hit: Some(10),
                    r2_dirty: Some(28),
                    r2_loc_hit: None,
                    r2_loc_ms: None,
                    r3a_trials: Some(10),
                    best_gross_wei: Some("15000000000000000".to_string()),
                    gas_used: Some(210_000),
                    reason: None,
                },
                recording_facts: RecordedEvaluationFacts {
                    r2_quotes: Vec::new(),
                    enum_table: None,
                    enum_candidates: Vec::new(),
                    cycle_executions: Vec::new(),
                    compilation: None,
                    self_heal: None,
                },
                disposition: Some(WaveDisposition {
                    stream_name: stream.to_string(),
                    connection_epoch: 1,
                    seq,
                    target_block,
                    logical_replacement_uuid: group_uuid.to_string(),
                    cancel_gen: 0,
                    revision: seq,
                    wave_index: 1,
                    channel: WaveChannelKind::DryRun,
                    kind: WaveDispositionKind::DryRunSignedReady,
                    first_wave_ready_at_ms: Some(rec_ms + 38),
                    signed_tx_hash: Some(alloy_primitives::B256::repeat_byte(seq as u8)),
                    submission_id: Some(format!("sub-{stream}-{seq}")),
                    reason: None,
                    remote_order_unknown: false,
                }),
                callback_emit_to_ts_enter_ms: Some(0),
                shadow_record: Some(shadow),
            };
            (rec, causal)
        };

        // 4 profitable waves across 2 streams, 2 blocks, 3 replacement groups, 3 unique (block, route) opportunities:
        // - Wave 1: bombora, block 26900001, group bombora:26900001, route e1->e2
        // - Wave 2: bombora, block 26900001, SAME group bombora:26900001, SAME route e1->e2 (replacement!)
        // - Wave 3: titan-eu, block 26900001, group titan-eu:26900001, SAME route e1->e2 (cross-stream same route!)
        // - Wave 4: titan-eu, block 26900002, group titan-eu:26900002, route e3->e4
        let (r1, c1) = make_wave(1, "bombora", 1, 26_900_001, "state-stream:bombora:26900001", vec!["e1", "e2"], 400_000);
        let (r2, c2) = make_wave(2, "bombora", 2, 26_900_001, "state-stream:bombora:26900001", vec!["e1", "e2"], 401_200);
        let (r3, c3) = make_wave(3, "titan-eu", 1, 26_900_001, "state-stream:titan-eu:26900001", vec!["e1", "e2"], 402_500);
        let (r4, c4) = make_wave(4, "titan-eu", 2, 26_900_002, "state-stream:titan-eu:26900002", vec!["e3", "e4"], 403_000);

        sink.record_completed_frame_with_causal(&r1, Some(&c1)).expect("wave 1");
        sink.record_completed_frame_with_causal(&r2, Some(&c2)).expect("wave 2");
        sink.record_completed_frame_with_causal(&r3, Some(&c3)).expect("wave 3");
        sink.record_completed_frame_with_causal(&r4, Some(&c4)).expect("wave 4");

        // Verify 4-dim profitability summary dedup math!
        let prof = sink.profitability_four_dim_summary();
        assert_eq!(prof.profitable_waves, 4);
        assert_eq!(prof.logical_replacement_groups, 3);
        assert_eq!(prof.profitable_target_blocks, 2);
        assert_eq!(prof.unique_route_opportunities, 2);
        assert_eq!(
            prof.by_stream.get("bombora"),
            Some(&ProfitabilityFourDimCounts {
                profitable_waves: 2,
                logical_replacement_groups: 1,
                profitable_target_blocks: 1,
                unique_route_opportunities: 1,
            })
        );
        assert_eq!(
            prof.by_stream.get("titan-eu"),
            Some(&ProfitabilityFourDimCounts {
                profitable_waves: 2,
                logical_replacement_groups: 2,
                profitable_target_blocks: 2,
                unique_route_opportunities: 2,
            })
        );

        let report = sink
            .execute_ordered_shutdown_with_hooks(false, || {}, |_| Ok(()))
            .expect("shutdown");
        assert!(!report.had_gap);
        verify_run_artifacts_manifest(&dir).expect("manifest verifies cleanly");

        // Verify causal-telemetry-summary.json persisted cleanly with exact 4-dim counts.
        let summary_path = dir.join(CAUSAL_TELEMETRY_SUMMARY_FILENAME);
        let loaded = CausalTelemetrySummaryArtifact::from_json_file(&summary_path)
            .expect("read causal-telemetry-summary.json");
        assert_eq!(loaded.schema, CAUSAL_TELEMETRY_SUMMARY_SCHEMA);
        assert_eq!(loaded.binary_git_sha.as_deref(), Some("1aa7b9c257ec"));
        assert_eq!(loaded.ready_manifest_commit.as_deref(), Some("729c7db18cdd"));
        assert_eq!(loaded.profitability_four_dim, prof);
        assert_eq!(loaded.cutover_segments_count, 2);
        assert_eq!(loaded.cutover_superseded_count, 1);

        // Verify live.log formatting contains all 7-point structured tokens.
        let live_log = fs::read_to_string(dir.join("live.log")).expect("read live.log");
        assert!(live_log.contains("[searcher/binary-identity] binaryGitSha=1aa7b9c257ec readyManifestCommit=729c7db18cdd"));
        assert!(live_log.contains("[searcher/cutover-segments] block=26900000"));
        assert!(live_log.contains("cpuUs=64000"));
        assert!(live_log.contains("r2CpuUs=18000"));
        assert!(live_log.contains("r3aCpuUs=46000"));
        assert!(live_log.contains("allRevSeats=9"));
        assert!(live_log.contains("probe3AllRevSeats=6"));
        assert!(live_log.contains("full6AllRevSeats=3"));
        assert!(live_log.contains("r3aCancelTrials=0"));
        assert!(live_log.contains("r3aPreCancelCpuUs=0"));
        assert!(live_log.contains("r3aPostCancelCpuUs=0"));
        assert!(live_log.contains("txOpenCnt=8"));
        assert!(live_log.contains("rssKb=403000"));
        assert!(live_log.contains("preemptedAfterEmit=0 enumMaxHop=6 r3aMaxHop=6 r3aEntered=1"));

        // 3. Smoke-run `scripts/live-smoke-score.sh` on this synthetic run_dir (+ --json-out + --baseline-report)!
        let scorer_path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../scripts/live-smoke-score.sh");
        assert!(
            scorer_path.is_file(),
            "scripts/live-smoke-score.sh must exist at {}",
            scorer_path.display()
        );
        let json_out = dir.join("scorecard.json");
        let output = Command::new("bash")
            .arg(&scorer_path)
            .arg(&dir)
            .arg("--json-out")
            .arg(&json_out)
            .output()
            .expect("run live-smoke-score.sh");
        assert!(
            output.status.success(),
            "live-smoke-score.sh failed: stdout={} stderr={}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        let scorecard: serde_json::Value = serde_json::from_slice(
            &fs::read(&json_out).expect("read scorecard.json"),
        )
        .expect("parse scorecard.json");
        assert_eq!(scorecard["point6R3a"]["allRevSeatsSum"], 36);
        assert_eq!(scorecard["point6R3a"]["probe3AllRevSeatsSum"], 24);
        assert_eq!(scorecard["point6R3a"]["full6AllRevSeatsSum"], 12);
        assert_eq!(scorecard["point6R3a"]["r3aCancelTrialsSum"], 0);
        assert_eq!(scorecard["point6R3a"]["r3aPreCancelCpuUsSum"], 0);
        assert_eq!(scorecard["point6R3a"]["r3aPostCancelCpuUsSum"], 0);
        assert_eq!(scorecard["point7SettlementHealth"]["validFrames"], 4);
        assert_eq!(scorecard["point7SettlementHealth"]["unclassifiedCount"], 0);
        assert_eq!(
            scorecard["point7SettlementHealth"]["binaryGitSha"],
            "1aa7b9c257ec"
        );
        assert_eq!(
            scorecard["point7SettlementHealth"]["profitabilityFourDim"]["profitableWaves"],
            4
        );
        assert_eq!(
            scorecard["point7SettlementHealth"]["profitabilityFourDim"]["logicalReplacementGroups"],
            3
        );
        assert_eq!(
            scorecard["point7SettlementHealth"]["profitabilityFourDim"]["profitableTargetBlocks"],
            2
        );
        assert_eq!(
            scorecard["point7SettlementHealth"]["profitabilityFourDim"]["uniqueRouteOpportunities"],
            2
        );
        assert_eq!(scorecard["hopCompletion"]["available"], true);
        assert_eq!(scorecard["hopCompletion"]["validFrames"], 4);
        assert_eq!(scorecard["hopCompletion"]["reachedEnumFrames"], 4);
        assert_eq!(scorecard["hopCompletion"]["reachedR3aFrames"], 4);
        assert_eq!(
            scorecard["hopCompletion"]["enumAllFrames"]["hops"]["h6"]["ratePct"],
            100.0
        );
        assert_eq!(
            scorecard["hopCompletion"]["r3aReached"]["hops"]["h6"]["ratePct"],
            100.0
        );
        assert_eq!(
            scorecard["hopCompletion"]["byStream"]["bombora"]["validFrames"],
            2
        );
        assert_eq!(
            scorecard["hopCompletion"]["byStream"]["titan-eu"]["validFrames"],
            2
        );

        // Delta mode (--baseline-report) must also succeed cleanly.
        let delta_out = Command::new("bash")
            .arg(&scorer_path)
            .arg(&dir)
            .arg("--baseline-report")
            .arg(&json_out)
            .output()
            .expect("run live-smoke-score.sh with baseline");
        assert!(
            delta_out.status.success(),
            "live-smoke-score.sh --baseline-report failed: stderr={}",
            String::from_utf8_lossy(&delta_out.stderr)
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn c12_hop_completion_scorecard_overall_per_stream_and_legacy_tolerance() {
        use std::process::Command;

        let base_ms: u64 = 1_798_960_000_000;
        let mk_line = |stream: &str,
                       seq: u64,
                       outcome: StateStreamEvalOutcome,
                       cycles: u32,
                       reason: Option<&str>,
                       causal: &CausalStageTelemetry|
         -> String {
            let is_win = outcome == StateStreamEvalOutcome::ProfitableOpportunity;
            let rec = StateStreamLogRecord {
                stream_name: stream.to_string(),
                connection_epoch: 1,
                target_block: 26_960_001,
                seq,
                outcome,
                venues: 4,
                slots: 16,
                probed: 10,
                cycles,
                r2_cap: 0,
                r2_ms: 2.0,
                enum_ms: 3.0,
                r3a_ms: if causal.r3a_entered { 5.0 } else { 0.0 },
                r3a_build_ms: 0.2,
                r3a_rust_ms: if causal.r3a_entered { 4.8 } else { 0.0 },
                total_ms: 10.0,
                closure_fallback: false,
                received_at_ms: base_ms + seq * 100,
                queued_at_ms: base_ms + seq * 100,
                eval_started_at_ms: base_ms + seq * 100 + 1,
                first_wave_ready_at_ms: is_win.then_some(base_ms + seq * 100 + 11),
                r2_cache_hit: Some(2),
                r2_wit_hit: Some(2),
                r2_dirty: Some(8),
                r2_loc_hit: None,
                r2_loc_ms: None,
                r3a_trials: Some(if causal.r3a_entered { 6 } else { 0 }),
                best_gross_wei: is_win.then(|| "10000000000000000".to_string()),
                gas_used: is_win.then_some(210_000),
                reason: reason.map(str::to_string),
            };
            rec.format_line_with_causal(Some(causal))
                .expect("format state-stream line")
        };

        // 5 frames across 2 streams:
        // 1. bombora seq=1: cancelled_in_r2 (enum=0, r3a=0, entered=0) -> excluded from reachedEnum
        // 2. bombora seq=2: cancelled_in_enum after h=2 (enum=2, r3a=0, entered=0) -> reachedEnum
        // 3. bombora seq=3: preempted_after_emit after h=3 R3a (enum=4, r3a=3, entered=1) -> reachedEnum + reachedR3a
        // 4. titan-eu seq=1: clean no_cycles (enum=6, r3a=0, entered=0) -> reachedEnum, !reachedR3a
        // 5. titan-eu seq=2: full completion win (enum=6, r3a=6, entered=1) -> reachedEnum + reachedR3a
        let lines = [
            mk_line(
                "bombora",
                1,
                StateStreamEvalOutcome::Preempted,
                0,
                Some("cancelled_in_r2"),
                &CausalStageTelemetry {
                    enum_max_hop_done: 0,
                    r3a_max_hop_done: 0,
                    r3a_entered: false,
                    ..CausalStageTelemetry::default()
                },
            ),
            mk_line(
                "bombora",
                2,
                StateStreamEvalOutcome::Preempted,
                0,
                Some("cancelled_in_enum"),
                &CausalStageTelemetry {
                    enum_max_hop_done: 2,
                    r3a_max_hop_done: 0,
                    r3a_entered: false,
                    ..CausalStageTelemetry::default()
                },
            ),
            mk_line(
                "bombora",
                3,
                StateStreamEvalOutcome::ProfitableOpportunity,
                12,
                None,
                &CausalStageTelemetry {
                    first_wave_hop: 3,
                    first_e2e_us: 10_000,
                    preempted_after_emit: true,
                    enum_max_hop_done: 4,
                    r3a_max_hop_done: 3,
                    r3a_entered: true,
                    ..CausalStageTelemetry::default()
                },
            ),
            mk_line(
                "titan-eu",
                1,
                StateStreamEvalOutcome::NoOverlayCycles,
                0,
                Some("no_cycles"),
                &CausalStageTelemetry {
                    enum_max_hop_done: 6,
                    r3a_max_hop_done: 0,
                    r3a_entered: false,
                    ..CausalStageTelemetry::default()
                },
            ),
            mk_line(
                "titan-eu",
                2,
                StateStreamEvalOutcome::ProfitableOpportunity,
                20,
                None,
                &CausalStageTelemetry {
                    first_wave_hop: 3,
                    first_e2e_us: 10_000,
                    wave_upgrades: 1,
                    enum_max_hop_done: 6,
                    r3a_max_hop_done: 6,
                    r3a_entered: true,
                    ..CausalStageTelemetry::default()
                },
            ),
        ];

        let dir_new = std::env::temp_dir().join(format!(
            "mev_c12_hop_score_new_{}_{}",
            std::process::id(),
            SystemClock.now_unix_ms()
        ));
        let dir_legacy = std::env::temp_dir().join(format!(
            "mev_c12_hop_score_legacy_{}_{}",
            std::process::id(),
            SystemClock.now_unix_ms()
        ));
        let _ = fs::remove_dir_all(&dir_new);
        let _ = fs::remove_dir_all(&dir_legacy);
        fs::create_dir_all(&dir_new).expect("mkdir new");
        fs::create_dir_all(&dir_legacy).expect("mkdir legacy");
        fs::write(dir_new.join("live.log"), format!("{}\n", lines.join("\n")))
            .expect("write new live.log");

        // Strip hop-rate fields to verify strict backward tolerance on legacy logs.
        let legacy_lines: Vec<String> = lines
            .iter()
            .map(|l| {
                l.split_whitespace()
                    .filter(|tok| {
                        !tok.starts_with("enumMaxHop=")
                            && !tok.starts_with("r3aMaxHop=")
                            && !tok.starts_with("r3aEntered=")
                    })
                    .collect::<Vec<_>>()
                    .join(" ")
            })
            .collect();
        fs::write(
            dir_legacy.join("live.log"),
            format!("{}\n", legacy_lines.join("\n")),
        )
        .expect("write legacy live.log");

        let scorer_path =
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../../scripts/live-smoke-score.sh");

        let json_new = dir_new.join("smoke-score.json");
        let out_new = Command::new("bash")
            .arg(&scorer_path)
            .arg(&dir_new)
            .arg("--json-out")
            .arg(&json_new)
            .output()
            .expect("run scorer new");
        assert!(
            out_new.status.success(),
            "scorer new failed: {}",
            String::from_utf8_lossy(&out_new.stderr)
        );
        let stdout_new = String::from_utf8_lossy(&out_new.stdout);
        assert!(stdout_new.contains("[HopCompletion]"));
        assert!(stdout_new.contains("stream=bombora"));
        assert!(stdout_new.contains("stream=titan-eu"));

        let sc_new: serde_json::Value =
            serde_json::from_slice(&fs::read(&json_new).expect("read new json"))
                .expect("parse new json");
        let hc = &sc_new["hopCompletion"];
        assert_eq!(hc["available"], true);
        assert_eq!(hc["validFrames"], 5);
        assert_eq!(hc["reachedEnumFrames"], 4);
        assert_eq!(hc["reachedR3aFrames"], 2);
        // Overall Enum all validFrames=5: h2=4(80%), h3=3(60%), h4=3(60%), h5=2(40%), h6=2(40%)
        assert_eq!(hc["enumAllFrames"]["hops"]["h2"]["count"], 4);
        assert_eq!(hc["enumAllFrames"]["hops"]["h2"]["ratePct"], 80.0);
        assert_eq!(hc["enumAllFrames"]["hops"]["h3"]["count"], 3);
        assert_eq!(hc["enumAllFrames"]["hops"]["h4"]["count"], 3);
        assert_eq!(hc["enumAllFrames"]["hops"]["h5"]["count"], 2);
        assert_eq!(hc["enumAllFrames"]["hops"]["h6"]["count"], 2);
        assert_eq!(hc["enumAllFrames"]["hops"]["h6"]["ratePct"], 40.0);
        // Overall Enum reachedEnum=4: h2=4(100%), h3=3(75%), h4=3(75%), h5=2(50%), h6=2(50%)
        assert_eq!(hc["enumReached"]["denominator"], 4);
        assert_eq!(hc["enumReached"]["hops"]["h2"]["ratePct"], 100.0);
        assert_eq!(hc["enumReached"]["hops"]["h3"]["ratePct"], 75.0);
        assert_eq!(hc["enumReached"]["hops"]["h6"]["ratePct"], 50.0);
        // Overall R3a all validFrames=5: h2=2(40%), h3=2(40%), h4=1(20%), h5=1(20%), h6=1(20%)
        assert_eq!(hc["r3aAllFrames"]["hops"]["h2"]["count"], 2);
        assert_eq!(hc["r3aAllFrames"]["hops"]["h3"]["count"], 2);
        assert_eq!(hc["r3aAllFrames"]["hops"]["h4"]["count"], 1);
        assert_eq!(hc["r3aAllFrames"]["hops"]["h6"]["count"], 1);
        assert_eq!(hc["r3aAllFrames"]["hops"]["h6"]["ratePct"], 20.0);
        // Overall R3a reachedR3a=2: h2=2(100%), h3=2(100%), h4=1(50%), h5=1(50%), h6=1(50%)
        assert_eq!(hc["r3aReached"]["denominator"], 2);
        assert_eq!(hc["r3aReached"]["hops"]["h2"]["ratePct"], 100.0);
        assert_eq!(hc["r3aReached"]["hops"]["h3"]["ratePct"], 100.0);
        assert_eq!(hc["r3aReached"]["hops"]["h4"]["ratePct"], 50.0);
        assert_eq!(hc["r3aReached"]["hops"]["h6"]["ratePct"], 50.0);
        // Per-stream checks
        assert_eq!(hc["byStream"]["bombora"]["validFrames"], 3);
        assert_eq!(hc["byStream"]["bombora"]["reachedEnumFrames"], 2);
        assert_eq!(hc["byStream"]["bombora"]["reachedR3aFrames"], 1);
        assert_eq!(
            hc["byStream"]["bombora"]["r3aReached"]["hops"]["h3"]["ratePct"],
            100.0
        );
        assert_eq!(
            hc["byStream"]["bombora"]["r3aReached"]["hops"]["h6"]["ratePct"],
            0.0
        );
        assert_eq!(hc["byStream"]["titan-eu"]["validFrames"], 2);
        assert_eq!(hc["byStream"]["titan-eu"]["reachedEnumFrames"], 2);
        assert_eq!(hc["byStream"]["titan-eu"]["reachedR3aFrames"], 1);
        assert_eq!(
            hc["byStream"]["titan-eu"]["enumReached"]["hops"]["h6"]["ratePct"],
            100.0
        );
        assert_eq!(
            hc["byStream"]["titan-eu"]["r3aReached"]["hops"]["h6"]["ratePct"],
            100.0
        );

        // Legacy log check: exits 0, prints n/a, available == false.
        let json_legacy = dir_legacy.join("smoke-score.json");
        let out_legacy = Command::new("bash")
            .arg(&scorer_path)
            .arg(&dir_legacy)
            .arg("--json-out")
            .arg(&json_legacy)
            .output()
            .expect("run scorer legacy");
        assert!(
            out_legacy.status.success(),
            "scorer legacy must not error: {}",
            String::from_utf8_lossy(&out_legacy.stderr)
        );
        let stdout_legacy = String::from_utf8_lossy(&out_legacy.stdout);
        assert!(stdout_legacy.contains("[HopCompletion]"));
        assert!(stdout_legacy.contains("n/a"));
        let sc_legacy: serde_json::Value =
            serde_json::from_slice(&fs::read(&json_legacy).expect("read legacy json"))
                .expect("parse legacy json");
        assert_eq!(sc_legacy["hopCompletion"]["available"], false);
        assert!(sc_legacy["hopCompletion"]["enumAllFrames"]["hops"]["h6"]["ratePct"].is_null());
        assert!(sc_legacy["hopCompletion"]["r3aReached"]["hops"]["h6"]["ratePct"].is_null());

        let _ = fs::remove_dir_all(&dir_new);
        let _ = fs::remove_dir_all(&dir_legacy);
    }

    #[test]
    fn c13_live_log_and_shadow_emit_packed_cycles_and_winner_kind() {
        use std::process::Command;

        let base_ms: u64 = 1_798_970_000_000;
        let mk_log = |seq: u64| StateStreamLogRecord {
            stream_name: "titan-eu".to_string(),
            connection_epoch: 1,
            target_block: 26_970_001,
            seq,
            outcome: StateStreamEvalOutcome::ProfitableOpportunity,
            venues: 4,
            slots: 18,
            probed: 12,
            cycles: 24,
            r2_cap: 0,
            r2_ms: 2.0,
            enum_ms: 4.0,
            r3a_ms: 6.5,
            r3a_build_ms: 0.3,
            r3a_rust_ms: 6.2,
            total_ms: 13.0,
            closure_fallback: false,
            received_at_ms: base_ms + seq * 100,
            queued_at_ms: base_ms + seq * 100,
            eval_started_at_ms: base_ms + seq * 100 + 1,
            first_wave_ready_at_ms: Some(base_ms + seq * 100 + 14),
            r2_cache_hit: Some(4),
            r2_wit_hit: Some(4),
            r2_dirty: Some(8),
            r2_loc_hit: None,
            r2_loc_ms: None,
            r3a_trials: Some(8),
            best_gross_wei: Some("12000000000000000".to_string()),
            gas_used: Some(412_345),
            reason: None,
        };

        let mk_shadow = |seq: u64, gas_used: &str, net_profit_wei: &str, edges: Vec<&str>| {
            StateStreamShadowRecord {
                ts: format_utc_iso8601_ms((base_ms + seq * 100 + 14) as i64),
                stream_name: "titan-eu".to_string(),
                snapshot_seq: seq,
                disposition: "submitted".to_string(),
                accepted: true,
                channel: "builderbundle".to_string(),
                bundle_mode: "state-stream-atomic".to_string(),
                mode: "live".to_string(),
                submission_id: format!("sub-{seq}"),
                arb_tx_hash: format!("0x{:064x}", seq),
                revision: seq,
                signal_id: format!("0x{:064x}", seq + 100),
                target_block: 26_970_001,
                replacement_uuid: "state-stream:titan-eu:26970001".to_string(),
                wire_replacement_uuid: format!("wire-{seq}"),
                wave: 1,
                bundle_order: vec![format!("0x{:064x}", seq)],
                tx_count: 1,
                reverting_tx_hashes: Vec::new(),
                builders: vec!["titan-eu".to_string()],
                profit_token: "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2".to_string(),
                bribe_mode: "coinbasetransfer".to_string(),
                amount_in_weth: "500000000000000000".to_string(),
                gross_profit_raw: "12000000000000000".to_string(),
                gross_profit_weth: "12000000000000000".to_string(),
                base_gas_cost_wei: "1000000000000000".to_string(),
                coinbase_bid_wei: "6000000000000000".to_string(),
                net_profit_wei: net_profit_wei.to_string(),
                gas_used: gas_used.to_string(),
                hops: edges.len() as u32,
                edge_ids: edges.into_iter().map(str::to_string).collect(),
                eval_ms: 13.0,
            }
        };

        // 1. Live log formatting: packedCycles & winnerKind ("none" when None, exact values when Some)
        let log_rec = mk_log(1);
        let plain = log_rec.format_line().expect("format plain");
        assert!(!plain.contains("packedCycles="));
        assert!(!plain.contains("winnerKind="));
        assert_eq!(
            log_rec.format_line_with_causal(None).expect("causal None"),
            plain
        );

        let default_causal_line = log_rec
            .format_line_with_causal(Some(&CausalStageTelemetry::default()))
            .expect("default causal");
        assert!(default_causal_line.contains("packedCycles=0 winnerKind=none"));
        let kv_def = parse_state_stream_log_kv(&default_causal_line);
        assert_eq!(kv_def.get("packedCycles").map(String::as_str), Some("0"));
        assert_eq!(kv_def.get("winnerKind").map(String::as_str), Some("none"));

        let packed_causal = CausalStageTelemetry {
            first_wave_hop: 3,
            first_e2e_us: 14_000,
            enum_max_hop_done: 3,
            r3a_max_hop_done: 3,
            r3a_entered: true,
            packed_cycles: 2,
            winner_kind: Some("packed_0x16".to_string()),
            ..CausalStageTelemetry::default()
        };
        let packed_line = log_rec
            .format_line_with_causal(Some(&packed_causal))
            .expect("packed causal");
        assert!(packed_line.contains("packedCycles=2 winnerKind=packed_0x16"));
        assert!(packed_line.contains("preemptedAfterEmit=0 enumMaxHop=3 r3aMaxHop=3 r3aEntered=1"));
        let kv_packed = parse_state_stream_log_kv(&packed_line);
        assert_eq!(kv_packed.get("packedCycles").map(String::as_str), Some("2"));
        assert_eq!(
            kv_packed.get("winnerKind").map(String::as_str),
            Some("packed_0x16")
        );

        // 2. Shadow JSONL flat serialization + clean round-tripping
        let shadow_packed = mk_shadow(2, "412345", "5000000000000000", vec!["e1", "e2", "e3", "e4"]);
        let extras_packed = StateStreamShadowExtras {
            packed_cycles: Some(2),
            winner_kind: Some("packed_0x16".to_string()),
            gas_limit: Some("650000".to_string()),
            ..StateStreamShadowExtras::default()
        };
        let flat_json = serialize_shadow_record_with_extras(&shadow_packed, &extras_packed)
            .expect("serialize flat shadow with extras");
        assert!(flat_json.contains("\"packedCycles\":2"));
        assert!(flat_json.contains("\"winnerKind\":\"packed_0x16\""));
        assert!(flat_json.contains("\"gasUsed\":\"412345\""));
        assert!(flat_json.contains("\"gasLimit\":\"650000\""));

        let val: serde_json::Value = serde_json::from_str(&flat_json).expect("parse flat json");
        assert_eq!(val["packedCycles"], 2);
        assert_eq!(val["winnerKind"], "packed_0x16");
        assert_eq!(val["gasUsed"], "412345");
        assert_eq!(val["gasLimit"], "650000");

        let rt_base: StateStreamShadowRecord =
            serde_json::from_str(&flat_json).expect("round-trip StateStreamShadowRecord");
        assert_eq!(rt_base, shadow_packed);
        let rt_extras: StateStreamShadowExtras =
            serde_json::from_str(&flat_json).expect("round-trip StateStreamShadowExtras");
        assert_eq!(rt_extras, extras_packed);

        // Empty extras omit all optional keys cleanly
        let plain_shadow_json =
            serialize_shadow_record_with_extras(&shadow_packed, &StateStreamShadowExtras::default())
                .expect("serialize empty extras");
        assert_eq!(
            plain_shadow_json,
            serde_json::to_string(&shadow_packed).expect("base json")
        );
        assert!(!plain_shadow_json.contains("packedCycles"));
        assert!(!plain_shadow_json.contains("winnerKind"));
        assert!(!plain_shadow_json.contains("gasLimit"));

        // 3. End-to-end UnifiedTelemetrySink + `scripts/live-smoke-score.sh` `[Packing0x16]` + `[BuilderReceipts]`
        let dir = std::env::temp_dir().join(format!(
            "mev_c13_obs_0x16_e2e_{}_{}",
            std::process::id(),
            SystemClock.now_unix_ms()
        ));
        let _ = fs::remove_dir_all(&dir);
        let contract = RunDirContract::from_run_dir(&dir);
        let mut cfg = UnifiedTelemetryConfig::minimal(contract, Arc::new(SystemClock));
        cfg.enable_shadow_jsonl = true;
        let sink = UnifiedTelemetrySink::open_with_config(cfg).expect("open telemetry sink");

        // Wave 1: single-cycle via staged disposition + shadow extras
        let shadow_single = mk_shadow(1, "210000", "3000000000000000", vec!["e1", "e2"]);
        let single_causal = CausalStageTelemetry {
            first_wave_hop: 2,
            first_e2e_us: 12_000,
            enum_max_hop_done: 3,
            r3a_max_hop_done: 3,
            r3a_entered: true,
            packed_cycles: 1,
            winner_kind: Some("single".to_string()),
            ..CausalStageTelemetry::default()
        };
        let single_extras = StateStreamShadowExtras {
            packed_cycles: Some(1),
            winner_kind: Some("single".to_string()),
            gas_limit: Some("300000".to_string()),
            ..StateStreamShadowExtras::default()
        };
        sink.stage_profitable_frame_for_disposition_with_causal_and_shadow_extras(
            PendingProfitableFrame {
                trace_id: 1,
                stream_name: "titan-eu".to_string(),
                connection_epoch: 1,
                seq: 1,
                target_block: 26_970_001,
                parent_block: 26_970_000,
                parent_block_hash: format!("0x{}", "11".repeat(32)),
                is_hot_frame: true,
                used_frozen_closure: true,
                log_record: mk_log(1),
                recording_facts: RecordedEvaluationFacts {
                    r2_quotes: Vec::new(),
                    enum_table: None,
                    enum_candidates: Vec::new(),
                    cycle_executions: Vec::new(),
                    compilation: None,
                    self_heal: None,
                },
                callback_emit_to_ts_enter_ms: Some(0),
                shadow_record: Some(shadow_single),
            },
            Some(&single_causal),
            Some(&single_extras),
        )
        .expect("stage single wave");
        sink.record_wave_disposition(&WaveDisposition {
            kind: WaveDispositionKind::Submitted,
            channel: mev_contracts::WaveChannelKind::BuilderBundle,
            stream_name: "titan-eu".to_string(),
            connection_epoch: 1,
            seq: 1,
            target_block: 26_970_001,
            logical_replacement_uuid: "state-stream:titan-eu:26970001".to_string(),
            cancel_gen: 0,
            wave_index: 1,
            revision: 1,
            submission_id: Some("sub-1".to_string()),
            signed_tx_hash: None,
            first_wave_ready_at_ms: Some(base_ms + 114),
            remote_order_unknown: false,
            reason: None,
        })
        .expect("finalize single wave");

        // Wave 2: 2-cycle packed 0x16 via staged disposition + shadow extras
        sink.stage_profitable_frame_for_disposition_with_causal_and_shadow_extras(
            PendingProfitableFrame {
                trace_id: 2,
                stream_name: "titan-eu".to_string(),
                connection_epoch: 1,
                seq: 2,
                target_block: 26_970_001,
                parent_block: 26_970_000,
                parent_block_hash: format!("0x{}", "11".repeat(32)),
                is_hot_frame: true,
                used_frozen_closure: true,
                log_record: mk_log(2),
                recording_facts: RecordedEvaluationFacts {
                    r2_quotes: Vec::new(),
                    enum_table: None,
                    enum_candidates: Vec::new(),
                    cycle_executions: Vec::new(),
                    compilation: None,
                    self_heal: None,
                },
                callback_emit_to_ts_enter_ms: Some(0),
                shadow_record: Some(shadow_packed),
            },
            Some(&packed_causal),
            Some(&extras_packed),
        )
        .expect("stage packed 2-cycle wave");
        sink.record_wave_disposition(&WaveDisposition {
            kind: WaveDispositionKind::Submitted,
            channel: mev_contracts::WaveChannelKind::BuilderBundle,
            stream_name: "titan-eu".to_string(),
            connection_epoch: 1,
            seq: 2,
            target_block: 26_970_001,
            logical_replacement_uuid: "state-stream:titan-eu:26970001".to_string(),
            cancel_gen: 0,
            wave_index: 2,
            revision: 2,
            submission_id: Some("sub-2".to_string()),
            signed_tx_hash: None,
            first_wave_ready_at_ms: Some(base_ms + 214),
            remote_order_unknown: false,
            reason: None,
        })
        .expect("finalize packed 2-cycle wave");

        // Wave 3: 3-cycle packed 0x16 appended directly via `append_state_stream_shadow_with_extras`
        let shadow_3cyc = mk_shadow(3, "580000", "2000000000000000", vec!["e5", "e6", "e7", "e8", "e9", "e10"]);
        let extras_3cyc = StateStreamShadowExtras {
            packed_cycles: Some(3),
            winner_kind: Some("packed_0x16".to_string()),
            gas_limit: Some("800000".to_string()),
            ..StateStreamShadowExtras::default()
        };
        sink.append_state_stream_shadow_with_extras(&shadow_3cyc, &extras_3cyc)
            .expect("append 3-cycle shadow directly");

        // Emit builder receipt lines (accepted, rejected, HTTP 502 error)
        sink.emit_live_log_line(
            "[searcher/builder-receipt] target=26970001 stream=titan-eu channel=builderbundle builder=titan-eu httpStatus=200 accepted=true bundleHash=0xdeadbeef nonce=226 repSeq=1 elapsedMs=14 error=none",
        )
        .expect("emit accepted receipt");
        sink.emit_live_log_line(
            "[searcher/builder-receipt] target=26970001 stream=titan-eu channel=builderbundle builder=titan-eu httpStatus=200 accepted=false bundleHash=none nonce=226 repSeq=2 elapsedMs=19 error=bundle_sim_reverted",
        )
        .expect("emit rejected receipt");
        sink.emit_live_log_line(
            "[searcher/builder-receipt] target=26970001 stream=bombora channel=builderbundle builder=bombora httpStatus=502 accepted=false bundleHash=none nonce=226 repSeq=3 elapsedMs=45 error=http_502_bad_gateway",
        )
        .expect("emit error receipt");

        let _ = sink.execute_ordered_shutdown(false).expect("shutdown sink");

        let scorer_path =
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../../scripts/live-smoke-score.sh");
        let json_out = dir.join("scorecard.json");
        let out = Command::new("bash")
            .arg(&scorer_path)
            .arg(&dir)
            .arg("--json-out")
            .arg(&json_out)
            .output()
            .expect("run live-smoke-score.sh");
        assert!(
            out.status.success(),
            "live-smoke-score.sh failed: stdout={} stderr={}",
            String::from_utf8_lossy(&out.stdout),
            String::from_utf8_lossy(&out.stderr)
        );
        let stdout = String::from_utf8_lossy(&out.stdout);
        assert!(stdout.contains("[Packing0x16]"), "stdout missing [Packing0x16]: {stdout}");
        assert!(
            stdout.contains("[BuilderReceipts]"),
            "stdout missing [BuilderReceipts]: {stdout}"
        );
        let sc: serde_json::Value =
            serde_json::from_slice(&fs::read(&json_out).expect("read scorecard"))
                .expect("parse scorecard");
        let pk = &sc["packing0x16"];
        assert_eq!(pk["available"], true);
        assert_eq!(pk["totalProfitableWaves"], 3);
        assert_eq!(pk["singleCycleWaves"], 1);
        assert_eq!(pk["packed0x16Waves"], 2);
        assert_eq!(pk["packedCyclesHistogram"]["1"], 1);
        assert_eq!(pk["packedCyclesHistogram"]["2"], 1);
        assert_eq!(pk["packedCyclesHistogram"]["3"], 1);
        assert_eq!(pk["totalNetProfitWei"], "10000000000000000");
        assert_eq!(pk["packedNetProfitWei"], "7000000000000000");
        assert_eq!(pk["packedNetProfitSharePct"], 70.0);
        assert_eq!(pk["shadowGasUsed"]["count"], 3);
        assert_eq!(pk["shadowGasLimit"]["count"], 3);

        let br = &sc["builderReceipts"];
        assert_eq!(br["available"], true);
        assert_eq!(br["totalReceipts"], 3);
        assert_eq!(br["accepted"], 1);
        assert_eq!(br["rejected"], 1);
        assert_eq!(br["error"], 1);
        assert_eq!(br["byBuilder"]["titan-eu"]["accepted"], 1);
        assert_eq!(br["byBuilder"]["titan-eu"]["rejected"], 1);
        assert_eq!(br["byBuilder"]["titan-eu"]["error"], 0);
        assert_eq!(br["byBuilder"]["bombora"]["error"], 1);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn c14_3_telemetry_d14_dual_slot_records_both_slot0_and_slot1_dispositions() {
        let dir = std::env::temp_dir().join(format!(
            "mev_c14_3_d14_dual_slot_{}_{}",
            std::process::id(),
            SystemClock.now_unix_ms()
        ));
        let _ = fs::remove_dir_all(&dir);
        let base_ms: u64 = 1_798_990_000_000;
        let clock = Arc::new(mev_contracts::VirtualClock::new(base_ms));
        let contract = RunDirContract::from_run_dir(&dir);
        let sink = UnifiedTelemetrySink::open_with_config(UnifiedTelemetryConfig::full_for_entry_mode(
            EntryMode::Live,
            contract,
            Arc::clone(&clock) as Arc<dyn RuntimeClock>,
            "run-c14-3-d14".to_string(),
            1,
        ))
        .expect("open telemetry sink");

        let target_block = 26_738_069u64;
        let parent_block = 26_738_068u64;
        let parent_hash = format!("0x{}", "ab".repeat(32));

        let mk_log = |seq: u64| StateStreamLogRecord {
            stream_name: "titan-eu".to_string(),
            connection_epoch: 1,
            target_block,
            seq,
            outcome: StateStreamEvalOutcome::ProfitableOpportunity,
            venues: 2,
            slots: 4,
            probed: 2,
            cycles: 2,
            r2_cap: 0,
            r2_ms: 1.5,
            enum_ms: 0.4,
            r3a_ms: 4.0,
            r3a_build_ms: 0.2,
            r3a_rust_ms: 3.8,
            total_ms: 6.2,
            closure_fallback: false,
            received_at_ms: base_ms + seq * 100,
            queued_at_ms: base_ms + seq * 100,
            eval_started_at_ms: base_ms + seq * 100 + 1,
            first_wave_ready_at_ms: Some(base_ms + seq * 100 + 8),
            r2_cache_hit: Some(1),
            r2_wit_hit: Some(1),
            r2_dirty: Some(2),
            r2_loc_hit: None,
            r2_loc_ms: None,
            r3a_trials: Some(6),
            best_gross_wei: Some("8000000000000000".to_string()),
            gas_used: Some(220_000),
            reason: None,
        };

        let mk_shadow = |seq: u64, uuid: &str, bundle_mode: &str, net_wei: &str, edges: Vec<&str>| {
            StateStreamShadowRecord {
                ts: "2026-12-29T20:00:00.000Z".to_string(),
                stream_name: "titan-eu".to_string(),
                snapshot_seq: seq,
                disposition: "submitted".to_string(),
                accepted: true,
                channel: "builderbundle".to_string(),
                bundle_mode: bundle_mode.to_string(),
                mode: "live".to_string(),
                submission_id: format!("sub-{seq}-{bundle_mode}"),
                arb_tx_hash: format!("0x{:064x}", seq * 10 + u64::from(bundle_mode.contains("slot1"))),
                revision: seq,
                signal_id: format!("0x{:064x}", seq * 100 + u64::from(bundle_mode.contains("slot1"))),
                target_block,
                replacement_uuid: uuid.to_string(),
                wire_replacement_uuid: format!("wire-{seq}-{bundle_mode}"),
                wave: 1,
                bundle_order: vec![format!("0x{:064x}", seq)],
                tx_count: 1,
                reverting_tx_hashes: Vec::new(),
                builders: vec!["titan-eu".to_string()],
                profit_token: format!("0x{}", "cc".repeat(20)),
                bribe_mode: "direct".to_string(),
                amount_in_weth: "1000000000000000000".to_string(),
                gross_profit_raw: "8000000000000000".to_string(),
                gross_profit_weth: "8000000000000000".to_string(),
                base_gas_cost_wei: "1000000000000000".to_string(),
                coinbase_bid_wei: "2000000000000000".to_string(),
                net_profit_wei: net_wei.to_string(),
                gas_used: "220000".to_string(),
                hops: edges.len() as u32,
                edge_ids: edges.into_iter().map(str::to_string).collect(),
                eval_ms: 6.2,
            }
        };

        let slot0_facts = |edge_id: &str| RecordedEvaluationFacts {
            r2_quotes: vec![mev_contracts::RecordedR2QuoteFact {
                edge_id: edge_id.to_string(),
                source: mev_contracts::RecordedR2QuoteSource::Probed,
                amount_in: Some("1000000000000000000".to_string()),
                amount_out: Some("1050000000000000000".to_string()),
                witnessed_slot_count: Some(2),
                unwitnessed_account_read: Some(false),
                reason: None,
            }],
            enum_table: None,
            enum_candidates: Vec::new(),
            cycle_executions: Vec::new(),
            compilation: None,
            self_heal: None,
        };
        let empty_facts = || RecordedEvaluationFacts {
            r2_quotes: Vec::new(),
            enum_table: None,
            enum_candidates: Vec::new(),
            cycle_executions: Vec::new(),
            compilation: None,
            self_heal: None,
        };

        let slot0_uuid = format!("state-stream:titan-eu:{target_block}");
        let slot1_uuid = format!("state-stream:titan-eu:slot1:{target_block}");

        // Frame seq=42: BOTH staged slot0 AND staged slot1 on the EXACT SAME (stream, epoch, seq)!
        let shadow_42_s0 = mk_shadow(
            42,
            &slot0_uuid,
            "state-stream-atomic",
            "5000000000000000",
            vec!["e_pub", "e_maker_a"],
        );
        sink.stage_profitable_frame_for_disposition_with_causal_and_shadow_extras(
            PendingProfitableFrame {
                trace_id: 4200,
                stream_name: "titan-eu".to_string(),
                connection_epoch: 1,
                seq: 42,
                target_block,
                parent_block,
                parent_block_hash: parent_hash.clone(),
                is_hot_frame: true,
                used_frozen_closure: true,
                log_record: mk_log(42),
                recording_facts: slot0_facts("e_maker_a"),
                callback_emit_to_ts_enter_ms: Some(0),
                shadow_record: Some(shadow_42_s0),
            },
            None,
            Some(&StateStreamShadowExtras {
                packed_cycles: Some(1),
                winner_kind: Some("single".to_string()),
                gas_limit: Some("300000".to_string()),
                ..StateStreamShadowExtras::default()
            }),
        )
        .expect("stage seq=42 slot0");

        let disp_42_s0 = WaveDisposition {
            kind: WaveDispositionKind::Submitted,
            channel: mev_contracts::WaveChannelKind::BuilderBundle,
            stream_name: "titan-eu".to_string(),
            connection_epoch: 1,
            seq: 42,
            target_block,
            logical_replacement_uuid: slot0_uuid.clone(),
            cancel_gen: 0,
            wave_index: 1,
            revision: 1,
            submission_id: Some("sub-42-slot0".to_string()),
            signed_tx_hash: Some(alloy_primitives::B256::repeat_byte(0x10)),
            first_wave_ready_at_ms: Some(base_ms + 4208),
            remote_order_unknown: false,
            reason: None,
        };
        sink.record_wave_disposition(&disp_42_s0)
            .expect("finalize seq=42 slot0");
        // Duplicate slot0 disposition MUST still be deduplicated!
        sink.record_wave_disposition(&disp_42_s0)
            .expect("duplicate slot0 ignored");

        let shadow_42_s1 = mk_shadow(
            42,
            &slot1_uuid,
            "state-stream-atomic-slot1",
            "3000000000000000",
            vec!["e_pub", "e_maker_b"],
        );
        sink.stage_profitable_frame_for_disposition_with_causal_and_shadow_extras(
            PendingProfitableFrame {
                trace_id: 4201,
                stream_name: "titan-eu".to_string(),
                connection_epoch: 1,
                seq: 42,
                target_block,
                parent_block,
                parent_block_hash: parent_hash.clone(),
                is_hot_frame: true,
                used_frozen_closure: true,
                log_record: mk_log(42),
                recording_facts: empty_facts(),
                callback_emit_to_ts_enter_ms: Some(0),
                shadow_record: Some(shadow_42_s1),
            },
            None,
            Some(&StateStreamShadowExtras {
                packed_cycles: Some(1),
                winner_kind: Some("single".to_string()),
                gas_limit: Some("300000".to_string()),
                ..StateStreamShadowExtras::default()
            }),
        )
        .expect("stage seq=42 slot1 must NOT collide with slot0");

        let disp_42_s1 = WaveDisposition {
            kind: WaveDispositionKind::Submitted,
            channel: mev_contracts::WaveChannelKind::BuilderBundle,
            stream_name: "titan-eu".to_string(),
            connection_epoch: 1,
            seq: 42,
            target_block,
            logical_replacement_uuid: slot1_uuid.clone(),
            cancel_gen: 0,
            wave_index: 1,
            revision: 2,
            submission_id: Some("sub-42-slot1".to_string()),
            signed_tx_hash: Some(alloy_primitives::B256::repeat_byte(0x11)),
            first_wave_ready_at_ms: Some(base_ms + 4210),
            remote_order_unknown: false,
            reason: None,
        };
        sink.record_wave_disposition(&disp_42_s1)
            .expect("finalize seq=42 slot1");
        // Duplicate slot1 disposition MUST also be deduplicated!
        sink.record_wave_disposition(&disp_42_s1)
            .expect("duplicate slot1 ignored");

        // Frame seq=43: staged slot0 + DIRECT unstaged slot1 disposition (verifying BOTH paths!)
        let shadow_43_s0 = mk_shadow(
            43,
            &slot0_uuid,
            "state-stream-atomic",
            "4000000000000000",
            vec!["e_pub", "e_maker_c"],
        );
        sink.stage_profitable_frame_for_disposition_with_causal_and_shadow_extras(
            PendingProfitableFrame {
                trace_id: 4300,
                stream_name: "titan-eu".to_string(),
                connection_epoch: 1,
                seq: 43,
                target_block,
                parent_block,
                parent_block_hash: parent_hash,
                is_hot_frame: true,
                used_frozen_closure: true,
                log_record: mk_log(43),
                recording_facts: slot0_facts("e_maker_c"),
                callback_emit_to_ts_enter_ms: Some(0),
                shadow_record: Some(shadow_43_s0),
            },
            None,
            None,
        )
        .expect("stage seq=43 slot0");
        sink.record_wave_disposition(&WaveDisposition {
            kind: WaveDispositionKind::Submitted,
            channel: mev_contracts::WaveChannelKind::BuilderBundle,
            stream_name: "titan-eu".to_string(),
            connection_epoch: 1,
            seq: 43,
            target_block,
            logical_replacement_uuid: slot0_uuid.clone(),
            cancel_gen: 0,
            wave_index: 1,
            revision: 3,
            submission_id: Some("sub-43-slot0".to_string()),
            signed_tx_hash: Some(alloy_primitives::B256::repeat_byte(0x20)),
            first_wave_ready_at_ms: Some(base_ms + 4308),
            remote_order_unknown: false,
            reason: None,
        })
        .expect("finalize seq=43 slot0");

        let disp_43_s1_direct = WaveDisposition {
            kind: WaveDispositionKind::Submitted,
            channel: mev_contracts::WaveChannelKind::BuilderBundle,
            stream_name: "titan-eu".to_string(),
            connection_epoch: 1,
            seq: 43,
            target_block,
            logical_replacement_uuid: slot1_uuid.clone(),
            cancel_gen: 0,
            wave_index: 1,
            revision: 4,
            submission_id: Some("sub-43-slot1".to_string()),
            signed_tx_hash: Some(alloy_primitives::B256::repeat_byte(0x21)),
            first_wave_ready_at_ms: Some(base_ms + 4310),
            remote_order_unknown: false,
            reason: None,
        };
        sink.record_wave_disposition(&disp_43_s1_direct)
            .expect("direct unstaged slot1 disposition must NOT be dropped");
        sink.record_wave_disposition(&disp_43_s1_direct)
            .expect("duplicate direct slot1 ignored");

        assert_eq!(sink.pending_profitable_frame_count(), 0);

        // Verify SQLite has 4 S9_SIGN_WIRE rows (2 slot0 + 2 slot1) and strictly 2 S4 + 2 S5 rows!
        sink.sqlite()
            .flush_and_checkpoint()
            .expect("flush sqlite before query");
        let conn =
            rusqlite::Connection::open(sink.sqlite().db_path()).expect("open sqlite for check");
        let s9_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM trace_events WHERE stage_name = 'S9_SIGN_WIRE'",
                [],
                |r| r.get(0),
            )
            .expect("count S9_SIGN_WIRE");
        let s4_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM trace_events WHERE stage_name = 'S4_R2_PROBE'",
                [],
                |r| r.get(0),
            )
            .expect("count S4_R2_PROBE");
        drop(conn);
        assert_eq!(
            s9_count, 4,
            "D14: SQLite MUST record S9_SIGN_WIRE for BOTH slot0 and slot1 waves (2+2=4)"
        );
        assert_eq!(
            s4_count, 2,
            "slot1 MUST NOT emit duplicate frame-level S4_R2_PROBE rows"
        );

        let report = sink
            .execute_ordered_shutdown_with_hooks(false, || {}, |_| Ok(()))
            .expect("clean shutdown");
        assert!(!report.had_gap, "shutdown report had_gap: {:?}", report.errors);

        // Verify causal-telemetry-summary.json records BOTH slot0 and slot1 (4 waves, 2 groups, 4 unique routes)!
        let summary_raw = fs::read_to_string(dir.join(CAUSAL_TELEMETRY_SUMMARY_FILENAME))
            .expect("read causal-telemetry-summary.json");
        let summary_val: serde_json::Value =
            serde_json::from_str(&summary_raw).expect("parse causal-telemetry-summary.json");
        let p4 = &summary_val["profitabilityFourDim"];
        assert_eq!(
            p4["profitableWaves"], 4,
            "D14: causal-telemetry-summary.json must include all 4 waves (2 slot0 + 2 slot1); p4={p4}"
        );
        assert_eq!(
            p4["logicalReplacementGroups"], 2,
            "D14: both slot0 and slot1 logical replacement groups must be counted; p4={p4}"
        );
        assert_eq!(p4["profitableTargetBlocks"], 1);
        assert_eq!(
            p4["uniqueRouteOpportunities"], 4,
            "D14: distinct slot0 & slot1 routes must all be counted; p4={p4}"
        );

        // Verify live.log keeps strictly ONE `[searcher/state-stream]` line per frame (2 total)!
        let live_log = fs::read_to_string(dir.join("live.log")).expect("read live.log");
        let ss_lines: Vec<&str> = live_log
            .lines()
            .filter(|l| l.starts_with("[searcher/state-stream] "))
            .collect();
        assert_eq!(
            ss_lines.len(),
            2,
            "live.log MUST keep strictly 1 [searcher/state-stream] line per frame; got {ss_lines:?}"
        );

        // Verify shadow.jsonl contains both seq=42 slot0 and seq=42 slot1 plus seq=43 slot0 (3 rows).
        let shadow_raw = fs::read_to_string(dir.join("state-stream-shadow.jsonl"))
            .expect("read state-stream-shadow.jsonl");
        let shadow_lines: Vec<&str> = shadow_raw.lines().filter(|l| !l.trim().is_empty()).collect();
        assert_eq!(shadow_lines.len(), 3);
        assert!(shadow_raw.contains("state-stream-atomic-slot1"));

        // Verify state-stream-frames.jsonl preserves the strict 1-`frame_lifecycle`-per-frame
        // invariant (`2` total for seq=42,43) with `slot0`'s non-empty `recordingFacts` intact
        // (NEVER overwritten by a duplicate empty `slot1` lifecycle!), while recording ALL 4
        // `frame_submitted_mark` entries (2 slot0 + 2 slot1)!
        let ss_frames_raw = fs::read_to_string(dir.join("state-stream-frames.jsonl"))
            .expect("read state-stream-frames.jsonl");
        let ss_rows: Vec<serde_json::Value> = ss_frames_raw
            .lines()
            .filter(|l| !l.trim().is_empty())
            .map(|l| serde_json::from_str(l).expect("parse state-stream-frames row"))
            .collect();
        let lifecycles: Vec<&serde_json::Value> = ss_rows
            .iter()
            .filter(|r| r["type"] == "frame_lifecycle")
            .collect();
        assert_eq!(
            lifecycles.len(),
            2,
            "state-stream-frames.jsonl MUST emit strictly 1 frame_lifecycle per frame (no duplicate slot1 lifecycle); got: {lifecycles:?}"
        );
        assert_eq!(lifecycles[0]["seq"], 42);
        assert_eq!(
            lifecycles[0]["recordingFacts"]["r2Quotes"][0]["edgeId"], "e_maker_a",
            "seq=42 slot0 recordingFacts must be preserved intact: {:?}",
            lifecycles[0]
        );
        assert_eq!(lifecycles[1]["seq"], 43);
        assert_eq!(
            lifecycles[1]["recordingFacts"]["r2Quotes"][0]["edgeId"], "e_maker_c",
            "seq=43 slot0 recordingFacts must be preserved intact: {:?}",
            lifecycles[1]
        );
        let marks: Vec<&serde_json::Value> = ss_rows
            .iter()
            .filter(|r| r["type"] == "frame_submitted_mark")
            .collect();
        assert_eq!(
            marks.len(),
            4,
            "state-stream-frames.jsonl MUST record frame_submitted_mark for both slot0 and slot1 (4 total); got: {marks:?}"
        );

        // Verify live-smoke-score.sh picks up profitabilityFourDim with slot1 waves intact!
        let scorer_path =
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../../scripts/live-smoke-score.sh");
        let json_out = dir.join("scorecard.json");
        let out = std::process::Command::new("bash")
            .arg(&scorer_path)
            .arg(&dir)
            .arg("--json-out")
            .arg(&json_out)
            .output()
            .expect("run live-smoke-score.sh");
        assert!(
            out.status.success(),
            "live-smoke-score.sh failed: stdout={} stderr={}",
            String::from_utf8_lossy(&out.stdout),
            String::from_utf8_lossy(&out.stderr)
        );
        let sc: serde_json::Value =
            serde_json::from_slice(&fs::read(&json_out).expect("read scorecard"))
                .expect("parse scorecard");
        assert_eq!(
            sc["point7SettlementHealth"]["profitabilityFourDim"]["profitableWaves"],
            4
        );
        assert_eq!(
            sc["point7SettlementHealth"]["profitabilityFourDim"]["logicalReplacementGroups"],
            2
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn c14_cp_unified_telemetry_sink_mounts_and_closes_checkpoints_jsonl() {
        let dir = std::env::temp_dir().join(format!(
            "mev_core_cp_unified_sink_{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);

        let base_ms: u64 = 1_798_600_000_000;
        let clock = Arc::new(mev_contracts::VirtualClock::new(base_ms));
        let contract = RunDirContract::from_run_dir(&dir);
        let cfg = UnifiedTelemetryConfig::full_for_entry_mode(
            EntryMode::Live,
            contract,
            Arc::clone(&clock) as Arc<dyn RuntimeClock>,
            "run-c14-cp-mount".to_string(),
            1,
        )
        .with_is_dry_run(true)
        .with_binary_git_sha("c0584766696d");

        let sink = UnifiedTelemetrySink::open_with_config(cfg).expect("open UnifiedTelemetrySink");
        assert!(sink.is_dry_run());
        assert_eq!(sink.checkpoint_run_mode(), CheckpointRunMode::DryRun);
        assert_eq!(sink.binary_git_sha(), "c0584766696d");

        let handle = sink
            .checkpoint_sink_handle()
            .expect("checkpoint_sink_handle must be mounted when enabled");
        assert_eq!(handle.path(), dir.join(CHECKPOINTS_JSONL_FILENAME));
        assert!(handle.path().is_file());

        // Emit CP-1 via UnifiedTelemetrySink::record_checkpoint (ts_ms=0 -> filled from VirtualClock).
        let mut cp1 = CheckpointRecordV1::cp1_ingress(
            sink.checkpoint_run_mode(),
            CheckpointSource::StateStream,
            0,
            26_738_710,
            "",
            "titan-eu",
        )
        .with_seq(2539)
        .with_maker_slot("slot1");
        cp1.seen = Some(true);
        cp1.maker_name = Some("Goliath".to_string());
        sink.record_checkpoint(cp1);

        // Update startup identity & mode marker and verify propagation to CheckpointAuditSink.
        sink.record_startup_identity("deadbeef1234", Some("c0584766696d"))
            .expect("record_startup_identity");
        sink.emit_bootstrap_mode_marker(EntryMode::Live, false)
            .expect("emit_bootstrap_mode_marker");
        assert!(!sink.is_dry_run());
        assert_eq!(handle.mode(), CheckpointRunMode::Live);
        assert_eq!(handle.binary_git_sha(), "deadbeef1234");

        // Emit CP-5 directly via the decoupled CheckpointAuditEmitter & CheckpointEmitCallback handles
        // (matching how `mev-submitter::wave_sink` emits without coupling to `mev-core`).
        let emitter = sink
            .checkpoint_emitter()
            .expect("checkpoint_emitter mounted");
        let mut cp5_a = CheckpointRecordV1::cp5_submit_receipt(
            emitter.checkpoint_run_mode(),
            CheckpointSource::MevBlocker,
            base_ms + 50,
            26_738_710,
            emitter.checkpoint_binary_git_sha(),
            "mev-blocker",
        )
        .with_seq(10);
        cp5_a.submitted = Some(true);
        cp5_a.http_status = Some(200);
        cp5_a.builder_accepted = Some(true);
        emitter.emit_checkpoint(cp5_a);

        let cb = sink
            .checkpoint_emit_callback()
            .expect("checkpoint_emit_callback mounted");
        let mut cp5_b = sink.new_checkpoint_record(
            CheckpointKind::Cp5SubmitReceipt,
            CheckpointSource::Servo,
            base_ms + 75,
            26_738_710,
            "servo",
        );
        cp5_b.submitted = Some(false);
        cp5_b.http_status = Some(400);
        cp5_b.builder_accepted = Some(false);
        cp5_b.builder_error = Some("invalid_bundle".to_string());
        cb(cp5_b);

        // Clean shutdown flushes & closes checkpoints.jsonl and verifies run-artifacts-manifest.json!
        sink.shutdown().expect("UnifiedTelemetrySink::shutdown");
        assert!(handle.is_closed());
        assert_eq!(handle.emitted_count(), 3);
        assert_eq!(handle.written_count(), 3);
        assert_eq!(handle.dropped_count(), 0);

        let manifest = verify_run_artifacts_manifest(&dir)
            .expect("run-artifacts-manifest.json must verify cleanly with checkpoints.jsonl");
        assert!(
            manifest
                .required_artifacts
                .contains(&CHECKPOINTS_JSONL_FILENAME.to_string()),
            "checkpoints.jsonl must be tracked in requiredArtifacts: {:?}",
            manifest.required_artifacts
        );

        let rows = read_checkpoints_jsonl(&dir.join(CHECKPOINTS_JSONL_FILENAME))
            .expect("read mounted checkpoints.jsonl");
        assert_eq!(rows.len(), 3);
        assert_eq!(rows[0].checkpoint, CheckpointKind::Cp1Ingress);
        assert_eq!(rows[0].ts_ms, base_ms);
        assert_eq!(rows[0].binary_git_sha, "c0584766696d");
        assert_eq!(rows[0].mode, CheckpointRunMode::DryRun);
        assert_eq!(rows[0].source, CheckpointSource::StateStream);
        assert_eq!(rows[0].maker_slot.as_deref(), Some("slot1"));
        assert_eq!(rows[1].checkpoint, CheckpointKind::Cp5SubmitReceipt);
        assert_eq!(rows[1].mode, CheckpointRunMode::Live);
        assert_eq!(rows[1].binary_git_sha, "deadbeef1234");
        assert_eq!(rows[1].source, CheckpointSource::MevBlocker);
        assert_eq!(rows[2].source, CheckpointSource::Servo);
        assert_eq!(rows[2].http_status, Some(400));

        // Verify disabled mode is a safe no-op and never creates checkpoints.jsonl.
        let dir_disabled = std::env::temp_dir().join(format!(
            "mev_core_cp_unified_disabled_{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir_disabled);
        let cfg_disabled = UnifiedTelemetryConfig::minimal(
            RunDirContract::from_run_dir(&dir_disabled),
            Arc::clone(&clock) as Arc<dyn RuntimeClock>,
        )
        .with_checkpoint_audit(false);
        let sink_disabled =
            UnifiedTelemetrySink::open_with_config(cfg_disabled).expect("open disabled sink");
        assert!(sink_disabled.checkpoint_sink_handle().is_none());
        assert!(sink_disabled.checkpoint_emitter().is_none());
        assert!(sink_disabled.checkpoint_emit_callback().is_none());
        sink_disabled.record_checkpoint(CheckpointRecordV1::cp1_ingress(
            CheckpointRunMode::DryRun,
            CheckpointSource::Claim,
            base_ms,
            26_738_711,
            "c0584766696d",
            "claim",
        ));
        assert!(!dir_disabled.join(CHECKPOINTS_JSONL_FILENAME).exists());
        drop(sink_disabled);

        // Verify Drop closes checkpoints.jsonl cleanly even without calling shutdown().
        let dir_drop = std::env::temp_dir().join(format!(
            "mev_core_cp_unified_drop_{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir_drop);
        {
            let cfg_drop = UnifiedTelemetryConfig::minimal(
                RunDirContract::from_run_dir(&dir_drop),
                Arc::clone(&clock) as Arc<dyn RuntimeClock>,
            )
            .with_is_dry_run(true)
            .with_binary_git_sha("feedface0001");
            let sink_drop =
                UnifiedTelemetrySink::open_with_config(cfg_drop).expect("open drop sink");
            let rec = sink_drop.new_checkpoint_record(
                CheckpointKind::Cp4SettleBid,
                CheckpointSource::BlockScan,
                base_ms + 200,
                26_738_712,
                "block-scan",
            );
            sink_drop.record_checkpoint(rec);
        }
        let drop_rows = read_checkpoints_jsonl(&dir_drop.join(CHECKPOINTS_JSONL_FILENAME))
            .expect("read drop-flushed checkpoints.jsonl");
        assert_eq!(drop_rows.len(), 1);
        assert_eq!(drop_rows[0].binary_git_sha, "feedface0001");
        assert_eq!(drop_rows[0].mode, CheckpointRunMode::DryRun);

        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&dir_disabled);
        let _ = fs::remove_dir_all(&dir_drop);
    }

    #[test]
    fn c15_telemetry_canonical_maker_slot_and_d14_parity_for_slot0_slot1_scale_down_and_chunk_count(
    ) {
        assert_eq!(
            canonical_maker_slot_tag("state-stream:titan-eu:26739100"),
            "slot0"
        );
        assert_eq!(
            canonical_maker_slot_tag("state-stream:titan-eu:slot1:26739100"),
            "slot1"
        );
        assert_eq!(
            canonical_maker_slot_tag("state-stream:titan-eu:scale3500:26739100"),
            "slot0-scale3500"
        );
        assert_eq!(
            canonical_maker_slot_tag("state-stream:titan-eu:scale3500:26739100#c2"),
            "slot0-scale3500"
        );
        assert_eq!(
            canonical_maker_slot_tag("state-stream:titan-eu:slot1:scale3500:26739100"),
            "slot1-scale3500"
        );

        let dir = std::env::temp_dir().join(format!(
            "mev_c15_telemetry_d14_parity_{}_{}",
            std::process::id(),
            SystemClock.now_unix_ms()
        ));
        let _ = fs::remove_dir_all(&dir);
        let base_ms: u64 = 1_798_998_000_000;
        let clock = Arc::new(mev_contracts::VirtualClock::new(base_ms));
        let sink = UnifiedTelemetrySink::open_with_config(
            UnifiedTelemetryConfig::full_for_entry_mode(
                EntryMode::Live,
                RunDirContract::from_run_dir(&dir),
                Arc::clone(&clock) as Arc<dyn RuntimeClock>,
                "run-c15-d14".to_string(),
                1,
            ),
        )
        .expect("open telemetry sink");

        let target_block = 26_739_150u64;
        let parent_block = 26_739_149u64;
        let parent_hash = format!("0x{}", "cd".repeat(32));
        let seq = 77u64;

        let mk_log = || StateStreamLogRecord {
            stream_name: "titan-eu".to_string(),
            connection_epoch: 1,
            target_block,
            seq,
            outcome: StateStreamEvalOutcome::ProfitableOpportunity,
            venues: 2,
            slots: 4,
            probed: 2,
            cycles: 2,
            r2_cap: 0,
            r2_ms: 1.0,
            enum_ms: 0.3,
            r3a_ms: 2.0,
            r3a_build_ms: 0.1,
            r3a_rust_ms: 1.9,
            total_ms: 3.5,
            closure_fallback: false,
            received_at_ms: base_ms,
            queued_at_ms: base_ms,
            eval_started_at_ms: base_ms + 1,
            first_wave_ready_at_ms: Some(base_ms + 5),
            r2_cache_hit: Some(1),
            r2_wit_hit: Some(1),
            r2_dirty: Some(1),
            r2_loc_hit: None,
            r2_loc_ms: None,
            r3a_trials: Some(4),
            best_gross_wei: Some("8000000000000000".to_string()),
            gas_used: Some(210_000),
            reason: None,
        };
        let mk_shadow = |uuid: &str, mode: &str, salt: u64, edges: Vec<&str>| {
            StateStreamShadowRecord {
                ts: "2026-12-30T04:00:00.000Z".to_string(),
                stream_name: "titan-eu".to_string(),
                snapshot_seq: seq,
                disposition: "submitted".to_string(),
                accepted: true,
                channel: "builderbundle".to_string(),
                bundle_mode: mode.to_string(),
                mode: "live".to_string(),
                submission_id: format!("sub-{seq}-{salt}"),
                arb_tx_hash: format!("0x{:064x}", salt),
                revision: salt,
                signal_id: format!("0x{:064x}", salt * 10),
                target_block,
                replacement_uuid: uuid.to_string(),
                wire_replacement_uuid: format!("wire-{salt}"),
                wave: 1,
                bundle_order: vec![format!("0x{:064x}", salt)],
                tx_count: 1,
                reverting_tx_hashes: Vec::new(),
                builders: vec!["titan-eu".to_string()],
                profit_token: format!("0x{}", "ee".repeat(20)),
                bribe_mode: "direct".to_string(),
                amount_in_weth: "1000000000000000000".to_string(),
                gross_profit_raw: "8000000000000000".to_string(),
                gross_profit_weth: "8000000000000000".to_string(),
                base_gas_cost_wei: "500000000000000".to_string(),
                coinbase_bid_wei: "7000000000000000".to_string(),
                net_profit_wei: "500000000000000".to_string(),
                gas_used: "210000".to_string(),
                hops: edges.len() as u32,
                edge_ids: edges.into_iter().map(str::to_string).collect(),
                eval_ms: 3.5,
            }
        };
        let empty_facts = || RecordedEvaluationFacts {
            r2_quotes: Vec::new(),
            enum_table: None,
            enum_candidates: Vec::new(),
            cycle_executions: Vec::new(),
            compilation: None,
            self_heal: None,
        };

        let s0_uuid = format!("state-stream:titan-eu:{target_block}");
        let s1_uuid = format!("state-stream:titan-eu:slot1:{target_block}");
        let sd_uuid = format!("state-stream:titan-eu:scale3500:{target_block}");

        let causal_s0 = CausalStageTelemetry {
            chunk_count: Some(4),
            ..CausalStageTelemetry::default()
        };
        let extras_s0 = StateStreamShadowExtras {
            chunk_count: Some(4),
            ..StateStreamShadowExtras::default()
        };
        let extras_sd = StateStreamShadowExtras {
            scale_down_bps: Some(3500),
            ..StateStreamShadowExtras::default()
        };

        for (trace_id, uuid, mode, salt, edges, causal, extras) in [
            (
                7700,
                s0_uuid.as_str(),
                "state-stream-atomic",
                1u64,
                vec!["e_pub", "e_a"],
                Some(&causal_s0),
                Some(&extras_s0),
            ),
            (
                7701,
                s1_uuid.as_str(),
                "state-stream-atomic-slot1",
                2u64,
                vec!["e_pub", "e_b"],
                None,
                None,
            ),
            (
                7702,
                sd_uuid.as_str(),
                "state-stream-atomic-scale3500",
                3u64,
                vec!["e_pub", "e_a"],
                None,
                Some(&extras_sd),
            ),
        ] {
            sink.stage_profitable_frame_for_disposition_with_causal_and_shadow_extras(
                PendingProfitableFrame {
                    trace_id,
                    stream_name: "titan-eu".to_string(),
                    connection_epoch: 1,
                    seq,
                    target_block,
                    parent_block,
                    parent_block_hash: parent_hash.clone(),
                    is_hot_frame: true,
                    used_frozen_closure: true,
                    log_record: mk_log(),
                    recording_facts: empty_facts(),
                    callback_emit_to_ts_enter_ms: Some(1),
                    shadow_record: Some(mk_shadow(uuid, mode, salt, edges)),
                },
                causal,
                extras,
            )
            .expect("stage wave");
            sink.record_wave_disposition(&WaveDisposition {
                kind: WaveDispositionKind::Submitted,
                channel: mev_contracts::WaveChannelKind::BuilderBundle,
                stream_name: "titan-eu".to_string(),
                connection_epoch: 1,
                seq,
                target_block,
                logical_replacement_uuid: uuid.to_string(),
                cancel_gen: 0,
                wave_index: 1,
                revision: salt,
                submission_id: Some(format!("sub-{salt}")),
                signed_tx_hash: Some(alloy_primitives::B256::repeat_byte(salt as u8)),
                first_wave_ready_at_ms: Some(base_ms + 5),
                remote_order_unknown: false,
                reason: None,
            })
            .expect("record disposition");
        }

        sink.execute_ordered_shutdown(false)
            .expect("ordered shutdown");

        let live_log = fs::read_to_string(dir.join("live.log")).expect("read live.log");
        let ss_lines: Vec<&str> = live_log
            .lines()
            .filter(|l| l.contains("[searcher/state-stream] "))
            .collect();
        assert_eq!(ss_lines.len(), 1, "strictly 1 frame line across slot0+slot1+scale3500");
        assert!(
            ss_lines[0].contains("chunkCount=4"),
            "slot0 line must stamp chunkCount=4: {}",
            ss_lines[0]
        );

        let shadow_raw = fs::read_to_string(dir.join("state-stream-shadow.jsonl"))
            .expect("read shadow");
        let shadow_rows: Vec<serde_json::Value> = shadow_raw
            .lines()
            .filter(|l| !l.trim().is_empty())
            .map(|l| serde_json::from_str(l).expect("parse shadow"))
            .collect();
        assert_eq!(shadow_rows.len(), 3, "all 3 waves must appear in shadow.jsonl");
        assert_eq!(
            shadow_rows[0].get("chunkCount").and_then(|v| v.as_u64()),
            Some(4)
        );
        assert_eq!(
            shadow_rows[2].get("scaleDownBps").and_then(|v| v.as_u64()),
            Some(3500)
        );

        let causal_raw = fs::read_to_string(dir.join("causal-telemetry-summary.json"))
            .expect("read causal summary");
        let causal_json: serde_json::Value =
            serde_json::from_str(&causal_raw).expect("parse causal");
        assert_eq!(
            causal_json
                .pointer("/profitabilityFourDim/profitableWaves")
                .and_then(|v| v.as_u64()),
            Some(3),
            "causal summary must count all 3 waves (slot0 + slot1 + slot0-scale3500)"
        );

        let conn = rusqlite::Connection::open(dir.join("flight-recorder").join("index.sqlite"))
            .expect("open sqlite");
        let s9_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM trace_events WHERE stage_name = 'S9_SIGN_WIRE'",
                [],
                |r| r.get(0),
            )
            .expect("query S9");
        assert_eq!(s9_count, 3, "SQLite S9_SIGN_WIRE must match 1:1 with shadow and causal");

        let _ = fs::remove_dir_all(&dir);
    }
}
