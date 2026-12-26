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
pub mod flight_sqlite;
pub mod live_log;
pub mod orderflow_journal;
pub mod shutdown;

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use chrono::{DateTime, SecondsFormat};
use mev_contracts::{
    BlockTimingRecord, EntryMode, JournalRunIdentity, RecordedEvaluationFacts, RunDirContract,
    RuntimeClock, ShutdownPhase, SqlTraceEventRow, StreamFrameSnapshot, SystemClock,
    TelemetryAndJournal, WaveDisposition,
};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::flight_recorder::{
    encode_victim_key_prefix, FlightRecorderCore, StageId, StallCode, DEFAULT_MAX_SEGMENT_BYTES,
    DEFAULT_QUEUE_CAPACITY,
};
use crate::state_stream_journal::core::{self as journal_core, CoreNode};
use crate::state_stream_journal::disk_writer::{
    snapshot_to_core_node, CoreObj, DiskWriterMetrics, JournalActor, JournalDiskWriterConfig,
};

pub use artifacts::{
    assert_not_harness_owned, write_effective_mid_progress, BackrunSourceSlice,
    DirectionLegDiagnostics, EffectiveMidProgress, EntrySourceSlice, GapActiveFilters,
    GapReportV2, GapRpcCallCounts, GapSummary, GapVerdictSlice, OrderflowChannelFunnelRow,
    OrderflowFunnelSummary, OrderflowLandingDistribution, PipelineStageSlice, RouteLockOwner,
    RouteTelemetryRecord, RoutesJsonlWriter, ShadowJsonlWriter, StateStreamShadowRecord,
    StrategyKindSlice, GAP_REPORT_V2_SCHEMA,
};
pub use flight_sqlite::{
    compress_frbin_segments_gzip, encode_frbin_segment_bytes, flight_event_to_sql_row,
    gzip_compress, gzip_decompress, list_frbin_segments, make_state_stream_priced_addresses_row,
    read_frbin_segment, source_kind_from_name, source_name_by_kind, stage_name_by_id,
    stall_name_by_code, write_frbin_segment, FlightRecorderIndexSummary, FlightRecorderSqlite,
    FlightRecorderStallMetrics, LatencyQuantilesMs, FLIGHT_RECORDER_SQLITE_SCHEMA,
};
pub use live_log::{
    format_block_timing_line, format_bootstrap_mode_line, parse_state_stream_log_kv, redact_ws_url,
    scrub_log_secrets, validate_rpc_error_reason, StateStreamEvalOutcome, StateStreamLogRecord,
    STATE_STREAM_LOG_PREFIX,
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
    pub run_id: String,
    pub chain_id: u64,
    pub enable_state_stream_journal: bool,
    pub enable_orderflow_journal: bool,
    pub enable_flight_recorder_bin: bool,
    pub enable_routes_jsonl: bool,
    pub enable_shadow_jsonl: bool,
    pub drain_timeout: Duration,
}

impl UnifiedTelemetryConfig {
    pub fn minimal(contract: RunDirContract, clock: Arc<dyn RuntimeClock>) -> Self {
        Self {
            contract,
            clock,
            run_id: new_run_uuid(),
            chain_id: 1,
            enable_state_stream_journal: false,
            enable_orderflow_journal: false,
            enable_flight_recorder_bin: false,
            enable_routes_jsonl: false,
            enable_shadow_jsonl: false,
            drain_timeout: DEFAULT_SIGTERM_DRAIN_TIMEOUT,
        }
    }

    pub fn full_for_mode(
        contract: RunDirContract,
        clock: Arc<dyn RuntimeClock>,
        run_id: String,
        chain_id: u64,
    ) -> Self {
        Self {
            contract,
            clock,
            run_id,
            chain_id,
            enable_state_stream_journal: true,
            enable_orderflow_journal: true,
            enable_flight_recorder_bin: true,
            enable_routes_jsonl: true,
            enable_shadow_jsonl: true,
            drain_timeout: DEFAULT_SIGTERM_DRAIN_TIMEOUT,
        }
    }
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

/// Unified `live | replay | accept` telemetry & journal sink owning all 8 Stage 6.5.4 artifacts
/// and the ordered 5-step `SIGTERM` graceful shutdown sequence.
pub struct UnifiedTelemetrySink {
    contract: RunDirContract,
    clock: Arc<dyn RuntimeClock>,
    run_id: String,
    chain_id: u64,
    drain_timeout: Duration,
    live_log_file: Mutex<fs::File>,
    sqlite: FlightRecorderSqlite,
    flight_recorder_bin: Mutex<Option<FlightRecorderCore>>,
    state_stream_journal: Mutex<Option<JournalActor>>,
    orderflow_journal: Mutex<Option<OrderflowJournalWriter>>,
    routes_writer: Mutex<Option<RoutesJsonlWriter>>,
    shadow_writer: Mutex<Option<ShadowJsonlWriter>>,
    dispositions: Mutex<Vec<WaveDisposition>>,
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

        Ok(Self {
            contract: cfg.contract,
            clock: cfg.clock,
            run_id: cfg.run_id,
            chain_id: cfg.chain_id,
            drain_timeout: cfg.drain_timeout,
            live_log_file: Mutex::new(live_log_file),
            sqlite,
            flight_recorder_bin: Mutex::new(flight_recorder_bin),
            state_stream_journal: Mutex::new(state_stream_journal),
            orderflow_journal: Mutex::new(orderflow_journal),
            routes_writer: Mutex::new(routes_writer),
            shadow_writer: Mutex::new(shadow_writer),
            dispositions: Mutex::new(Vec::new()),
            shutdown_coordinator: Arc::new(ShutdownCoordinator::new()),
        })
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
        self.dispositions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    /// Emits the canonical affirmative dry-run / entry-mode bootstrap line identically across `live | replay | accept`.
    pub fn emit_bootstrap_mode_marker(&self, mode: EntryMode, dry_run: bool) -> Result<(), String> {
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
        let safe_ws_url = redact_ws_url(raw_ws_url);
        let target_block = snap.target_block.unwrap_or(parent_block + 1);
        let received_at_ms = snap.received_at_ms.max(0.0) as u64;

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
                    .n("frame", snapshot_to_core_node(snap, &safe_ws_url))
                    .build();
                let _ = journal.send_frame(
                    &snap.stream_name,
                    snap.connection_epoch,
                    snap.seq,
                    frame_node,
                    received_at_ms,
                );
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

    /// Completes a state-stream frame across all synchronized outputs (`live.log`, `state-stream-frames.jsonl`
    /// `frame_submitted_mark` + single-owner `frame_lifecycle`, `flight-recorder/index.sqlite` `S4/S5/S9`,
    /// and `state-stream-shadow.jsonl`).
    pub fn record_state_stream_frame_complete(
        &self,
        rec: &FrameCompletionRecord,
    ) -> Result<(), String> {
        let now_ms = self.clock.now_unix_ms();
        let outcome_str = rec.log_record.outcome.as_str();
        let is_profit = rec.log_record.outcome == StateStreamEvalOutcome::ProfitableOpportunity;

        // 1. Validate & emit `[searcher/state-stream] ...` line to `live.log`
        let log_line = rec.log_record.format_line()?;
        self.emit_live_log_line(&log_line)?;

        // 2. Record WaveDisposition + `frame_submitted_mark` (if signed/submitted)
        if let Some(ref disp) = rec.disposition {
            self.record_wave_disposition(disp)?;
            let guard = self
                .state_stream_journal
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if let Some(ref journal) = *guard {
                let mark_node = CoreObj::new("frame_submitted_mark")
                    .s("runId", &self.run_id)
                    .s("streamName", &rec.stream_name)
                    .u("connectionEpoch", rec.connection_epoch)
                    .u("seq", rec.seq)
                    .u("targetBlock", rec.target_block)
                    .u("parentBlock", rec.parent_block)
                    .s("parentBlockHash", &rec.parent_block_hash)
                    .b("submitted", true)
                    .os("submissionId", disp.submission_id.as_deref())
                    .u("wave", u64::from(disp.wave_index))
                    .build();
                let _ = journal.send_submitted_mark_once(
                    &rec.stream_name,
                    rec.connection_epoch,
                    rec.seq,
                    disp.submission_id.as_deref().unwrap_or(""),
                    mark_node,
                    now_ms,
                );
            }
        }

        // 3. Emit single-owner `frame_lifecycle` into `JournalActor`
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
                    .s(
                        "lifecycleOutcome",
                        if rec.disposition.is_some() {
                            "submitted"
                        } else {
                            "evaluated"
                        },
                    )
                    .s("evalOutcome", outcome_str)
                    .n("enumBreakdown", enum_bd)
                    .n("recordingFacts", journal_core::facts_to_node(&rec.recording_facts));
                if let Some(ref reason) = rec.log_record.reason {
                    lc = lc.s("reason", scrub_log_secrets(reason));
                }
                if let Some(ready_ms) = rec.log_record.first_wave_ready_at_ms {
                    lc = lc
                        .u("firstWaveReadyAtMs", ready_ms)
                        .u("callbackEmitToTsEnterMs", rec.callback_emit_to_ts_enter_ms.unwrap_or(0));
                }
                let _ = journal.send_terminal_lifecycle_once(
                    &rec.stream_name,
                    rec.connection_epoch,
                    rec.seq,
                    lc.build(),
                    now_ms,
                );
            }
        }

        // 4. Persist S4_R2_PROBE, S5_ENUM, and (if profitable) S9_SIGN_WIRE to `index.sqlite`
        let src = source_kind_from_name(&rec.stream_name) as u8;
        let key_hex = format!(
            "0x{}",
            hex::encode(encode_victim_key_prefix(&format!(
                "{}:{}",
                rec.stream_name, rec.seq
            )))
        );
        let received_at_ms = rec.log_record.received_at_ms;
        for (stage, elapsed_us) in [
            (
                StageId::S4R2Probe,
                (rec.log_record.r2_ms * 1000.0).round() as i64,
            ),
            (
                StageId::S5Enum,
                (rec.log_record.enum_ms * 1000.0).round() as i64,
            ),
        ] {
            let sid = stage as u8;
            self.record_trace_event(&SqlTraceEventRow {
                trace_id: rec.trace_id,
                timestamp_ns: format!("{}000000", received_at_ms + u64::from(sid)),
                elapsed_us: elapsed_us.max(1),
                target_block: i64::try_from(rec.target_block).unwrap_or(i64::MAX),
                stage_id: i64::from(sid),
                stage_name: stage_name_by_id(sid),
                source_kind: i64::from(src),
                source_name: source_name_by_kind(src),
                stall_code: i64::from(StallCode::Ok as u16),
                stall_name: stall_name_by_code(StallCode::Ok as u16),
                is_terminal: 0,
                victim_key: key_hex.clone(),
                victim_tx_hash: None,
                stream_name: Some(rec.stream_name.clone()),
                stream_seq: Some(i64::try_from(rec.seq).unwrap_or(i64::MAX)),
                outcome: Some(outcome_str.to_string()),
                gross_wei: None,
                net_wei: None,
                onchain_winner_tx: None,
                postmortem_verdict: None,
                payload_json: Some(format!("{{\"connectionEpoch\":{}}}", rec.connection_epoch)),
            })?;
        }
        if is_profit {
            let ready_ms = rec
                .log_record
                .first_wave_ready_at_ms
                .unwrap_or(received_at_ms);
            let s9 = StageId::S9SignWire as u8;
            let gross = rec.log_record.best_gross_wei.clone();
            let net = rec.shadow_record.as_ref().map(|s| s.net_profit_wei.clone());
            self.record_trace_event(&SqlTraceEventRow {
                trace_id: rec.trace_id,
                timestamp_ns: format!("{ready_ms}000000"),
                elapsed_us: (rec.log_record.total_ms * 1000.0).round().max(1.0) as i64,
                target_block: i64::try_from(rec.target_block).unwrap_or(i64::MAX),
                stage_id: i64::from(s9),
                stage_name: stage_name_by_id(s9),
                source_kind: i64::from(src),
                source_name: source_name_by_kind(src),
                stall_code: i64::from(StallCode::SubmittedToBuilder as u16),
                stall_name: stall_name_by_code(StallCode::SubmittedToBuilder as u16),
                is_terminal: 1,
                victim_key: key_hex,
                victim_tx_hash: None,
                stream_name: Some(rec.stream_name.clone()),
                stream_seq: Some(i64::try_from(rec.seq).unwrap_or(i64::MAX)),
                outcome: Some(outcome_str.to_string()),
                gross_wei: gross,
                net_wei: net,
                onchain_winner_tx: None,
                postmortem_verdict: None,
                payload_json: Some(format!("{{\"connectionEpoch\":{}}}", rec.connection_epoch)),
            })?;
        }

        // 5. Append shadow record to `state-stream-shadow.jsonl` when present
        if let Some(ref shadow) = rec.shadow_record {
            self.write_shadow_record(shadow)?;
        }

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
        )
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
        Ok(report)
    }

    /// Executes the exact 5-step Stage 6.5.4 ordered shutdown sequence with caller hooks for
    /// Step 1 (`stop_feeds`) and Step 2 (`drain_lifecycles`), returning full metrics.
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
        self.shutdown_coordinator.execute_5_step(
            had_external_gap,
            self.drain_timeout,
            step1_stop_feeds,
            |remaining| {
                step2_drain_lifecycles(remaining)?;
                let mut f = self.live_log_file.lock().unwrap_or_else(|e| e.into_inner());
                f.flush()
                    .map_err(|e| format!("flush live.log during Step 2 failed: {e}"))
            },
            |effective_had_gap| self.step3_flush_journals_and_close_receipts(effective_had_gap),
            || self.step4_commit_flight_recorder_sqlite(),
        )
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
        let mut flush_errors = Vec::new();

        // 3a. Flush & close `JournalActor` (`state-stream-frames*.jsonl` -> `recorder_close` truth table)
        let journal_metrics = {
            let guard = self
                .state_stream_journal
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if let Some(ref journal) = *guard {
                if effective_had_gap {
                    journal.record_external_gap(1, "ordered_shutdown_gap", now_ms);
                }
                journal.close(now_ms)
            } else {
                None
            }
        };

        let journal_had_gap = journal_metrics
            .as_ref()
            .map(|m| m.has_any_gap || m.write_errors > 0)
            .unwrap_or(false);
        let receipt_had_gap = effective_had_gap || journal_had_gap;

        // 3b. Flush & close `OrderflowJournalWriter` + persist `orderflow-journal-close-receipt.json`.
        // Propagate any final flush error into `flush_errors` (P1-06) WITHOUT skipping Step 3c / Step 4.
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
                let (_, hash64) = compute_orderflow_run_id_hash64(&self.run_id);
                let receipt = OrderflowJournalCloseReceipt {
                    schema: ORDERFLOW_CLOSE_RECEIPT_SCHEMA.to_string(),
                    directory: self.contract.orderflow_journal_dir.display().to_string(),
                    run_id: self.run_id.clone(),
                    run_id_hash64: hash64,
                    closed_at_ms: now_ms,
                    clean: !receipt_had_gap,
                    flush_errors: 0,
                    dropped_by_overflow: 0,
                    records_queued: 0,
                    records_written: 0,
                    min_head_block: None,
                    max_head_block: None,
                    last_sealed_head_block: None,
                    unpersisted_gap_blocks: Vec::new(),
                    last_error: None,
                };
                assert_not_harness_owned(
                    &self.contract.run_dir,
                    &self.contract.orderflow_journal_close_receipt,
                )?;
                let json = serde_json::to_string_pretty(&receipt)
                    .map_err(|e| format!("serialize close receipt failed: {e}"))?;
                let suffix = format!("{}-{now_ms}", std::process::id());
                orderflow_journal::write_atomic_0600(
                    &self.contract.orderflow_journal_close_receipt,
                    format!("{json}\n").as_bytes(),
                    &suffix,
                )?;
                Some(receipt)
            }
        };

        // 3c. Close `routes.jsonl` (releasing `routes.jsonl.lock`) & flush `*-shadow.jsonl`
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

        Ok((journal_metrics, orderflow_receipt, flush_errors))
    }

    fn step4_commit_flight_recorder_sqlite(&self) -> Result<i64, String> {
        {
            let guard = self
                .flight_recorder_bin
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if let Some(ref core) = *guard {
                let _ = core.flush(Duration::from_secs(2));
                let _ = core.close();
            }
        }
        self.sqlite.flush_and_checkpoint()?;
        self.sqlite.count_events()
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

    fn record_wave_disposition(&self, disposition: &WaveDisposition) -> Result<(), String> {
        let mut guard = self.dispositions.lock().unwrap_or_else(|e| e.into_inner());
        guard.push(disposition.clone());
        Ok(())
    }

    fn record_trace_event(&self, row: &SqlTraceEventRow) -> Result<(), String> {
        self.sqlite.insert_event(row)
    }

    fn execute_ordered_shutdown(&self, had_gap: bool) -> Result<Vec<ShutdownPhase>, String> {
        let report = self.execute_ordered_shutdown_with_hooks(had_gap, || {}, |_| Ok(()))?;
        Ok(report.phases)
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
        assert!(dir.join("orderflow-journal-close-receipt.json").exists());
        let _ = fs::remove_dir_all(&dir);
    }
}
