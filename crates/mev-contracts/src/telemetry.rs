//! Stage 6.5.4 `RunDirContract`, `TelemetryAndJournal` trait, and ordered `SIGTERM` shutdown contract.
//!
//! Strictly separates the 8 artifact families owned by `mev-searcher` from the 7 harness-owned
//! files written by `run-100b-24g-dryrun.mjs`, and locks the exact 5-step `SIGTERM` drain order.

#![forbid(unsafe_code)]

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::wave_sink::WaveDisposition;

/// Exact 8 artifact families exclusively owned by `mev-searcher` inside `<run_dir>` (Stage 6.5.4).
pub const SEARCHER_OWNED_ARTIFACTS: [&str; 8] = [
    "live.log",
    "state-stream-frames.jsonl",
    "orderflow-journal",
    "flight-recorder/index.sqlite",
    "effective-mid-progress.json",
    "routes.jsonl",
    "price-continuation",
    "state-stream-shadow.jsonl",
];

/// Companion lock/receipt paths written inside `mev-searcher`'s 8 owned families.
pub const SEARCHER_COMPANION_ARTIFACTS: [&str; 2] = [
    "orderflow-journal-close-receipt.json",
    "routes.jsonl.lock",
];

/// Files strictly owned by the outer `run-100b-24g-dryrun.mjs` harness (`mev-searcher` MUST NOT write).
pub const HARNESS_OWNED_ARTIFACTS: [&str; 7] = [
    "config.json",
    "request.json",
    "window.json",
    "dryrun-progress.json",
    "dryrun-summary.json",
    "health.json",
    "ended.json",
];

/// Fixed 5-step Stage 6.5.4 `SIGTERM` graceful shutdown order.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ShutdownPhase {
    /// Step 1: Stop accepting new WS/SSE/orderflow ingress frames.
    StopIngress = 1,
    /// Step 2: Drain all in-flight frames and emit their single-owner `frame_lifecycle`.
    DrainInFlightFrames = 2,
    /// Step 3: Flush `recorder_close` and `orderflow-journal-close-receipt.json`.
    FlushJournalsAndCloseReceipts = 3,
    /// Step 4: Flush and cleanly close `rusqlite` `flight-recorder/index.sqlite`.
    CommitFlightRecorderSqlite = 4,
    /// Step 5: Return exit code 0 cleanly.
    CleanExit = 5,
}

impl ShutdownPhase {
    /// Canonical strictly-ordered 5-step Stage 6.5.4 `SIGTERM` sequence.
    pub const ORDERED_SEQUENCE: [ShutdownPhase; 5] = [
        ShutdownPhase::StopIngress,
        ShutdownPhase::DrainInFlightFrames,
        ShutdownPhase::FlushJournalsAndCloseReceipts,
        ShutdownPhase::CommitFlightRecorderSqlite,
        ShutdownPhase::CleanExit,
    ];
}

/// Concrete resolved paths for all 8 `mev-searcher`-owned artifact families under `run_dir`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunDirContract {
    pub run_dir: PathBuf,
    pub live_log: PathBuf,
    pub state_stream_frames_base: PathBuf,
    pub orderflow_journal_dir: PathBuf,
    pub orderflow_journal_close_receipt: PathBuf,
    pub flight_recorder_dir: PathBuf,
    pub flight_recorder_sqlite: PathBuf,
    pub effective_mid_progress: PathBuf,
    pub routes_jsonl: PathBuf,
    pub routes_jsonl_lock: PathBuf,
    pub price_continuation_dir: PathBuf,
    pub shadow_jsonl: PathBuf,
}

impl RunDirContract {
    pub fn from_run_dir(run_dir: impl AsRef<Path>) -> Self {
        let root = run_dir.as_ref().to_path_buf();
        let flight_recorder_dir = root.join("flight-recorder");
        Self {
            live_log: root.join("live.log"),
            state_stream_frames_base: root.join("state-stream-frames.jsonl"),
            orderflow_journal_dir: root.join("orderflow-journal"),
            orderflow_journal_close_receipt: root.join("orderflow-journal-close-receipt.json"),
            flight_recorder_sqlite: flight_recorder_dir.join("index.sqlite"),
            flight_recorder_dir,
            effective_mid_progress: root.join("effective-mid-progress.json"),
            routes_jsonl: root.join("routes.jsonl"),
            routes_jsonl_lock: root.join("routes.jsonl.lock"),
            price_continuation_dir: root.join("price-continuation"),
            shadow_jsonl: root.join("state-stream-shadow.jsonl"),
            run_dir: root,
        }
    }

    /// Returns `true` if `rel_name` belongs to the outer harness and MUST NOT be written by `mev-searcher`.
    pub fn is_harness_owned(rel_name: &str) -> bool {
        HARNESS_OWNED_ARTIFACTS.contains(&rel_name)
    }

    /// Returns all 8 owned family root paths in canonical order.
    pub fn owned_artifact_paths(&self) -> [&Path; 8] {
        [
            &self.live_log,
            &self.state_stream_frames_base,
            &self.orderflow_journal_dir,
            &self.flight_recorder_sqlite,
            &self.effective_mid_progress,
            &self.routes_jsonl,
            &self.price_continuation_dir,
            &self.shadow_jsonl,
        ]
    }
}

/// Block publication & endpoint prewarm timing event matching `abc-live.ts::blockTiming`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BlockTimingRecord {
    pub phase: String,
    pub status: String,
    pub source_block: u64,
    pub wall_ms: f64,
}

/// SQLite `trace_events` row matching the frozen `7C-v5` `flight-recorder/index.sqlite` schema.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlTraceEventRow {
    pub trace_id: i64,
    pub timestamp_ns: String,
    pub elapsed_us: i64,
    pub target_block: i64,
    pub stage_id: i64,
    pub stage_name: String,
    pub source_kind: i64,
    pub source_name: String,
    pub stall_code: i64,
    pub stall_name: String,
    pub is_terminal: i64,
    pub victim_key: String,
    pub victim_tx_hash: Option<String>,
    pub stream_name: Option<String>,
    pub stream_seq: Option<i64>,
    pub outcome: Option<String>,
    pub gross_wei: Option<String>,
    pub net_wei: Option<String>,
    pub onchain_winner_tx: Option<String>,
    pub postmortem_verdict: Option<String>,
    pub payload_json: Option<String>,
}

/// Unified telemetry, JSONL journal, and `rusqlite` `index.sqlite` sink shared across `live | replay | accept`.
pub trait TelemetryAndJournal: Send + Sync {
    /// Returns the resolved `RunDirContract` for this run.
    fn run_dir_contract(&self) -> &RunDirContract;

    /// Emits a structured live log line (matching `latency.py` & `C08` regexes).
    fn emit_live_log_line(&self, line: &str) -> Result<(), String>;

    /// Emits a `publication-observer` or `endpoint-prewarm` timing record.
    fn record_block_timing(&self, timing: &BlockTimingRecord) -> Result<(), String>;

    /// Records the single-owner [`WaveDisposition`] terminal lifecycle event.
    fn record_wave_disposition(&self, disposition: &WaveDisposition) -> Result<(), String>;

    /// Persists a `trace_events` row into `flight-recorder/index.sqlite`.
    fn record_trace_event(&self, row: &SqlTraceEventRow) -> Result<(), String>;

    /// Companion lossless provenance hook (`G-03`): records real victim `raw_tx`,
    /// `SimulatedCall` input, `MevShare` hint, `MevBlocker` hint, or `Servo` raw payload into
    /// `orderflow-journal/payloads.jsonl` whenever a non-StateStream victim event is admitted.
    fn record_orderflow_payload_provenance_event(
        &self,
        _head_block: u64,
        _event: &crate::feeds::OrderflowEvent,
    ) -> Result<(), String> {
        Ok(())
    }

    /// Executes the exact 5-step Stage 6.5.4 ordered shutdown sequence and returns completed phases.
    fn execute_ordered_shutdown(&self, had_gap: bool) -> Result<Vec<ShutdownPhase>, String>;
}
