//! Stage 6.5.4 `RunDirContract`, `TelemetryAndJournal` trait, and ordered `SIGTERM` shutdown contract.
//!
//! Strictly separates the 8 artifact families owned by `mev-searcher` from the 7 harness-owned
//! files written by `run-100b-24g-dryrun.mjs`, and locks the exact 5-step `SIGTERM` drain order.

#![forbid(unsafe_code)]

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::feeds::{OrderflowEvent, OrderflowPayload, SimulatedCallPayload};
use crate::wave_sink::WaveDisposition;

/// Canonical filename for the single-file zstd-compressed raw InputJournal inside `<run_dir>`.
pub const INPUT_JOURNAL_FILENAME: &str = "input-journal.zst";

/// Exact 9 artifact families exclusively owned by `mev-searcher` inside `<run_dir>`.
pub const SEARCHER_OWNED_ARTIFACTS: [&str; 9] = [
    "live.log",
    "state-stream-frames.jsonl",
    "orderflow-journal",
    "flight-recorder/index.sqlite",
    "effective-mid-progress.json",
    "routes.jsonl",
    "price-continuation",
    "state-stream-shadow.jsonl",
    INPUT_JOURNAL_FILENAME,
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

/// Concrete resolved paths for all 9 `mev-searcher`-owned artifact families under `run_dir`.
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
    pub input_journal: PathBuf,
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
            input_journal: root.join(INPUT_JOURNAL_FILENAME),
            run_dir: root,
        }
    }

    /// Returns `true` if `rel_name` belongs to the outer harness and MUST NOT be written by `mev-searcher`.
    pub fn is_harness_owned(rel_name: &str) -> bool {
        HARNESS_OWNED_ARTIFACTS.contains(&rel_name)
    }

    /// Returns all 9 owned family root paths in canonical order.
    pub fn owned_artifact_paths(&self) -> [&Path; 9] {
        [
            &self.live_log,
            &self.state_stream_frames_base,
            &self.orderflow_journal_dir,
            &self.flight_recorder_sqlite,
            &self.effective_mid_progress,
            &self.routes_jsonl,
            &self.price_continuation_dir,
            &self.shadow_jsonl,
            &self.input_journal,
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

/// Current schema version for [`CanonicalOrderflowPayloadRecord`] (`G-03`).
pub const CANONICAL_ORDERFLOW_PAYLOAD_SCHEMA_VERSION: u8 = 1;

const fn default_canonical_orderflow_payload_schema_version() -> u8 {
    CANONICAL_ORDERFLOW_PAYLOAD_SCHEMA_VERSION
}

/// Single canonical serde record shared by BOTH `orderflow-journal/payloads.jsonl` writers
/// (`mev-core`) and `ReplayOrderflowFeed` readers (`mev-streams`) for lossless replay of all 5
/// non-StateStream victim payload kinds (`G-03`):
/// - `OrderflowPayload::PublicMempool` (`raw_tx_hex`)
/// - `OrderflowPayload::SimulatedCall` (`simulated_call`)
/// - `OrderflowPayload::MevBlocker` (`raw_json`)
/// - `OrderflowPayload::Servo` (`raw_json`)
/// - `OrderflowPayload::MevShare` (`mev_share_hint_json`)
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CanonicalOrderflowPayloadRecord {
    #[serde(
        default = "default_canonical_orderflow_payload_schema_version",
        alias = "schema_version"
    )]
    pub schema_version: u8,
    #[serde(
        alias = "stream_source",
        alias = "source",
        alias = "stream",
        alias = "streamName",
        alias = "stream_name"
    )]
    pub stream_source: String,
    #[serde(default, alias = "head_block")]
    pub head_block: u64,
    #[serde(default, skip_serializing_if = "Option::is_none", alias = "target_block")]
    pub target_block: Option<u64>,
    #[serde(
        default,
        alias = "observed_at_ms",
        alias = "seenAtMs",
        alias = "seen_at_ms",
        alias = "receivedAtMs",
        alias = "received_at_ms"
    )]
    pub observed_at_ms: u64,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        alias = "tx_hash",
        alias = "hash",
        alias = "hintHash",
        alias = "hint_hash"
    )]
    pub tx_hash: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        alias = "raw_tx_hex",
        alias = "rawTx",
        alias = "raw_tx"
    )]
    pub raw_tx_hex: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        alias = "raw_json",
        alias = "rawPayloadJson",
        alias = "raw_payload_json",
        alias = "rawPayload",
        alias = "raw_payload",
        alias = "hintJson",
        alias = "hint_json"
    )]
    pub raw_json: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        alias = "simulated_call",
        alias = "callInput",
        alias = "call_input"
    )]
    pub simulated_call: Option<SimulatedCallPayload>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        alias = "mev_share_hint_json",
        alias = "logsJson",
        alias = "logs_json",
        alias = "mevShareHint",
        alias = "mev_share_hint"
    )]
    pub mev_share_hint_json: Option<String>,
}

impl CanonicalOrderflowPayloadRecord {
    /// Returns `true` when at least one non-empty victim payload field is populated.
    pub fn has_meaningful_payload(&self) -> bool {
        let has_raw_tx = self
            .raw_tx_hex
            .as_deref()
            .map(str::trim)
            .is_some_and(|s| !s.is_empty() && s != "0x" && s != "0X");
        let has_raw_json = self
            .raw_json
            .as_deref()
            .map(str::trim)
            .is_some_and(|s| !s.is_empty() && s != "{}" && s != "[]" && s != "null");
        let has_sim = self.simulated_call.is_some();
        let has_mev_share = self
            .mev_share_hint_json
            .as_deref()
            .map(str::trim)
            .is_some_and(|s| !s.is_empty() && s != "{}" && s != "[]" && s != "null");
        has_raw_tx || has_raw_json || has_sim || has_mev_share
    }

    /// Builds a canonical provenance record directly from an admitted [`OrderflowEvent`] for
    /// any of the 5 non-StateStream victim payload kinds (`G-03`).
    pub fn from_orderflow_event(head_block: u64, event: &OrderflowEvent) -> Option<Self> {
        match &event.payload {
            OrderflowPayload::PublicMempool {
                tx_hash, raw_tx, ..
            } if !raw_tx.is_empty() => Some(Self {
                schema_version: CANONICAL_ORDERFLOW_PAYLOAD_SCHEMA_VERSION,
                stream_source: "public-mempool".to_string(),
                head_block,
                target_block: event.target_block,
                observed_at_ms: event.received_at_ms,
                tx_hash: Some(format!("{tx_hash:#x}")),
                raw_tx_hex: Some(format!("0x{}", alloy_primitives::hex::encode(raw_tx))),
                raw_json: None,
                simulated_call: None,
                mev_share_hint_json: None,
            }),
            OrderflowPayload::SimulatedCall(call) => Some(Self {
                schema_version: CANONICAL_ORDERFLOW_PAYLOAD_SCHEMA_VERSION,
                stream_source: "public-mempool".to_string(),
                head_block,
                target_block: call.target_block.or(event.target_block),
                observed_at_ms: event.received_at_ms,
                tx_hash: Some(format!("{:#x}", call.tx_hash)),
                raw_tx_hex: None,
                raw_json: None,
                simulated_call: Some(call.clone()),
                mev_share_hint_json: None,
            }),
            OrderflowPayload::MevBlocker { tx_hash, hint_json }
                if !hint_json.trim().is_empty() && hint_json.trim() != "{}" =>
            {
                Some(Self {
                    schema_version: CANONICAL_ORDERFLOW_PAYLOAD_SCHEMA_VERSION,
                    stream_source: "mev-blocker".to_string(),
                    head_block,
                    target_block: event.target_block,
                    observed_at_ms: event.received_at_ms,
                    tx_hash: Some(format!("{tx_hash:#x}")),
                    raw_tx_hex: None,
                    raw_json: Some(hint_json.clone()),
                    simulated_call: None,
                    mev_share_hint_json: None,
                })
            }
            OrderflowPayload::Servo {
                order_id,
                target_block,
                raw_payload,
            } if !raw_payload.trim().is_empty() && raw_payload.trim() != "{}" => Some(Self {
                schema_version: CANONICAL_ORDERFLOW_PAYLOAD_SCHEMA_VERSION,
                stream_source: "servo".to_string(),
                head_block,
                target_block: Some(*target_block),
                observed_at_ms: event.received_at_ms,
                tx_hash: Some(format!(
                    "{:#x}",
                    alloy_primitives::keccak256(order_id.as_bytes())
                )),
                raw_tx_hex: None,
                raw_json: Some(raw_payload.clone()),
                simulated_call: None,
                mev_share_hint_json: None,
            }),
            OrderflowPayload::MevShare {
                hint_hash,
                logs_json,
            } if !logs_json.trim().is_empty() && logs_json.trim() != "[]" => Some(Self {
                schema_version: CANONICAL_ORDERFLOW_PAYLOAD_SCHEMA_VERSION,
                stream_source: "mev-share".to_string(),
                head_block,
                target_block: event.target_block,
                observed_at_ms: event.received_at_ms,
                tx_hash: Some(format!("{hint_hash:#x}")),
                raw_tx_hex: None,
                raw_json: None,
                simulated_call: None,
                mev_share_hint_json: Some(logs_json.clone()),
            }),
            _ => None,
        }
    }
}

/// Unified telemetry, JSONL journal, and `rusqlite` `index.sqlite` sink shared across `live | replay | accept`.
pub trait TelemetryAndJournal: Send + Sync {
    /// Returns the resolved `RunDirContract` for this run.
    fn run_dir_contract(&self) -> &RunDirContract;

    /// Emits a structured live log line (matching `latency.py` & `C08` regexes).
    fn emit_live_log_line(&self, line: &str) -> Result<(), String>;

    /// Emits a `publication-observer` or `endpoint-prewarm` timing record.
    fn record_block_timing(&self, timing: &BlockTimingRecord) -> Result<(), String>;

    /// Records a Point 1 (`C12.1`) 7-segment block cutover timing observation into `live.log`
    /// (`[searcher/cutover-segments] ...`) and retains it in the run summary artifact.
    fn record_cutover_segments(&self, seg: &CutoverSegmentTelemetry) -> Result<(), String> {
        let line = format!(
            "[searcher/cutover-segments] block={} mdbxWaitUs={} getLogsUs={} l0PriceUs={} enumTableUs={} probeRefreshUs={} publishUs={} totalUs={} superseded={}",
            seg.block_number,
            seg.mdbx_wait_us,
            seg.get_logs_us,
            seg.l0_price_us,
            seg.enum_table_us,
            seg.probe_refresh_us,
            seg.publish_us,
            seg.total_us,
            seg.superseded,
        );
        self.emit_live_log_line(&line)
    }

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

/// Additive 7-point causal stage telemetry (`C12.1`) capturing real monotonic stage timestamps
/// and 7 strictly orthogonal accounting axes (NEVER summed together across multi-core workers!).
///
/// All fields carry `#[serde(default)]` to preserve forward/backward JSON compatibility.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CausalStageTelemetry {
    // Monotonic stage timestamps (ns)
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub r2_start_ns: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub r2_end_ns: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enum_start_ns: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enum_end_ns: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub r3a_start_ns: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub r3a_end_ns: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub settle_start_ns: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub settle_end_ns: Option<u64>,

    // 7 orthogonal accounting axes (NEVER summed together across multi-core!)
    #[serde(default)]
    pub admission_wait_us: u64,
    #[serde(default)]
    pub worker_wait_us: u64,
    #[serde(default)]
    pub cpu_time_us: u64,
    #[serde(default)]
    pub sync_wait_us: u64,
    #[serde(default)]
    pub cancel_waste_us: u64,
    #[serde(default)]
    pub wall_time_us: u64,
    #[serde(default)]
    pub useful_work_us: u64,

    // Point 2: Scheduler & contention
    #[serde(default)]
    pub tier_yield_count: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preemption_latency_us: Option<u64>,

    // Point 3: Real R2
    #[serde(default)]
    pub r2_missing_probes: u32,
    #[serde(default)]
    pub r2_parse_diff_us: u64,
    #[serde(default)]
    pub r2_tx_open_count: u32,
    #[serde(default)]
    pub r2_tx_open_us: u64,
    #[serde(default)]
    pub r2_cpu_time_us: u64,

    // Point 4: Enum
    #[serde(default)]
    pub enum_overlay_us: u64,
    #[serde(default)]
    pub enum_base_deep_wait_us: u64,
    #[serde(default)]
    pub enum_timed_out: bool,

    // Point 5: Template cache
    #[serde(default)]
    pub tpl_hit: u32,
    #[serde(default)]
    pub tpl_cold_miss: u32,
    #[serde(default)]
    pub tpl_build_us: u64,
    #[serde(default)]
    pub post_cutover_cold_miss: bool,

    // Point 6: R3a
    #[serde(default)]
    pub r3a_cpu_time_us: u64,
    #[serde(default)]
    pub r3a_tx_open_count: u32,
    #[serde(default)]
    pub r3a_tx_open_us: u64,
    #[serde(default)]
    pub r3a_all_revert_seats: u32,
    #[serde(default)]
    pub r3a_probe3_all_revert_seats: u32,
    #[serde(default)]
    pub r3a_full6_all_revert_seats: u32,
    #[serde(default)]
    pub r3a_cancelled_trials_executed: u32,
    #[serde(default)]
    pub r3a_pre_cancel_cpu_us: u64,
    #[serde(default)]
    pub r3a_post_cancel_cpu_us: u64,
    #[serde(default)]
    pub r3a_session_reused: u32,

    // Point 7: Settlement & health
    #[serde(default)]
    pub settle_us: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub e2e_us: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rss_kb: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub eval_records_len: Option<u64>,

    // C12.3C-2: Per-hop streaming first-emit, monotonic upgrade, and post-emit preemption telemetry
    #[serde(default)]
    pub first_wave_hop: u8,
    #[serde(default)]
    pub first_e2e_us: u64,
    #[serde(default)]
    pub wave_upgrades: u32,
    #[serde(default)]
    pub preempted_after_emit: bool,

    // C12: Exact per-hop completion tracking split between Enumeration (`enum`) and R3a (`r3a`)
    #[serde(default)]
    pub enum_max_hop_done: u8,
    #[serde(default)]
    pub r3a_max_hop_done: u8,
    #[serde(default)]
    pub r3a_entered: bool,

    // C13-1: `0x16` multi-cycle packing telemetry
    #[serde(default)]
    pub packed_cycles: u16,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub winner_kind: Option<String>,

    // C15.2: Black-box multi-chunk execution leg count (`Some(N)` when `N >= 2` beat single-call)
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chunk_count: Option<u8>,
}

/// Point 1 (`C12.1`): 7-segment block cutover timing record.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CutoverSegmentTelemetry {
    #[serde(default)]
    pub block_number: u64,
    #[serde(default)]
    pub mdbx_wait_us: u64,
    #[serde(default)]
    pub get_logs_us: u64,
    #[serde(default)]
    pub l0_price_us: u64,
    #[serde(default)]
    pub enum_table_us: u64,
    #[serde(default)]
    pub probe_refresh_us: u64,
    #[serde(default)]
    pub publish_us: u64,
    #[serde(default)]
    pub total_us: u64,
    #[serde(default)]
    pub superseded: bool,
}

/// Per-stream 4-dimensional profitability counts (`C12.1`, Point 7).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProfitabilityFourDimCounts {
    #[serde(default)]
    pub profitable_waves: u64,
    #[serde(default)]
    pub logical_replacement_groups: u64,
    #[serde(default)]
    pub profitable_target_blocks: u64,
    #[serde(default)]
    pub unique_route_opportunities: u64,
}

/// Point 7 (`C12.1`): 4-dimensional profitability rollup (overall + per-stream).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProfitabilityFourDimSummary {
    #[serde(default)]
    pub profitable_waves: u64,
    #[serde(default)]
    pub logical_replacement_groups: u64,
    #[serde(default)]
    pub profitable_target_blocks: u64,
    #[serde(default)]
    pub unique_route_opportunities: u64,
    #[serde(default)]
    pub by_stream: BTreeMap<String, ProfitabilityFourDimCounts>,
}
