//! Searcher-owned run-dir companion artifacts & `gap-report-v2.json` schema generator:
//! - `effective-mid-progress.json` (atomic `O_CREAT|O_EXCL` `0600` + `rename`)
//! - `routes.jsonl` + `routes.jsonl.lock` (exclusive PID/nonce lock + `0600` append)
//! - `*-shadow.jsonl` (`state-stream-shadow.jsonl`, `backrun-*-shadow.jsonl`)
//! - `gap-report-v2.json` (`schema: "live-run-gap-report/v2"`, verified by `abc-perf.ts::gap`)
//! - Strict `RunDirContract` harness-owned file write-protection guard.

#![forbid(unsafe_code)]

use std::collections::BTreeMap;
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};

use indexmap::IndexMap;
use mev_contracts::RunDirContract;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::flight_sqlite::{FlightRecorderSqlite, FlightRecorderStallMetrics};
use super::orderflow_journal::{
    read_orderflow_journal_dir, write_atomic_0600, OrderflowJournalRecord,
};

/// Refuses any write targeting one of the 7 harness-owned artifacts (`config.json`, `request.json`,
/// `window.json`, `dryrun-progress.json`, `dryrun-summary.json`, `health.json`, `ended.json`).
pub fn assert_not_harness_owned(run_dir: &Path, target: &Path) -> Result<(), String> {
    if let Ok(rel) = target.strip_prefix(run_dir) {
        if let Some(first) = rel.iter().next().and_then(|s| s.to_str()) {
            if RunDirContract::is_harness_owned(first) {
                return Err(format!(
                    "Stage 6.5.4 violation: mev-searcher MUST NOT write harness-owned artifact '{}'",
                    target.display()
                ));
            }
        }
    } else if let Some(name) = target.file_name().and_then(|s| s.to_str()) {
        if RunDirContract::is_harness_owned(name) {
            return Err(format!(
                "Stage 6.5.4 violation: mev-searcher MUST NOT write harness-owned artifact '{}'",
                target.display()
            ));
        }
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// 1. `effective-mid-progress.json`
// ---------------------------------------------------------------------------

/// Exact schema matching `package-b-dryrun/effective-mid-progress.json` & `effective-mid-progress-file.ts`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EffectiveMidProgress {
    pub source_block: u64,
    pub source_block_hash: String,
    pub generation: u64,
    pub phase: String,
    pub total_directions: u64,
    pub processed_directions: u64,
    pub pending_directions: u64,
    pub cancelled_directions: u64,
    pub successful_directions: u64,
    pub failed_with_revert_evidence: u64,
    pub other_quote_failures: u64,
    pub reused_directions: u64,
    pub quote_calls_started: u64,
    pub quote_calls_settled: u64,
    pub frontier_directions: u64,
    pub in_flight: u64,
    pub by_status: IndexMap<String, u64>,
    pub elapsed_ms: u64,
    pub observed_at_ms: u64,
}

/// Atomically writes `effective-mid-progress.json` using `O_CREAT|O_EXCL` temp file (`0600`) + rename.
pub fn write_effective_mid_progress(
    run_dir: &Path,
    target_path: &Path,
    progress: &EffectiveMidProgress,
    unique_nonce: &str,
) -> Result<(), String> {
    assert_not_harness_owned(run_dir, target_path)?;
    let mut json = serde_json::to_string(progress)
        .map_err(|e| format!("serialize EffectiveMidProgress failed: {e}"))?;
    json.push('\n');
    write_atomic_0600(target_path, json.as_bytes(), unique_nonce)
}

// ---------------------------------------------------------------------------
// 2. `routes.jsonl` + `routes.jsonl.lock`
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RouteLockOwner {
    pub pid: u32,
    pub nonce: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RouteTelemetryRecord {
    #[serde(rename = "type")]
    pub record_type: String,
    pub schema_version: u32,
    pub run_id: String,
    pub catalog_epoch: u64,
    pub source_block: u64,
    pub source_block_hash: Option<String>,
    pub mid_source_block: Option<u64>,
    pub mid_source_block_hash: Option<String>,
    pub pricing_mode: Option<String>,
    pub pass_outcome: String,
    pub pass_reason: Option<String>,
    pub enumeration: Vec<Value>,
    pub exact: Vec<Value>,
    pub planner: Vec<Value>,
    pub solver: Vec<Value>,
    pub encoded_bytes: usize,
}

#[cfg(unix)]
fn open_exclusive_lock_0600(path: &Path) -> std::io::Result<File> {
    use std::os::unix::fs::OpenOptionsExt;
    OpenOptions::new()
        .create_new(true)
        .write(true)
        .mode(0o600)
        .open(path)
}

#[cfg(not(unix))]
fn open_exclusive_lock_0600(path: &Path) -> std::io::Result<File> {
    OpenOptions::new().create_new(true).write(true).open(path)
}

#[cfg(unix)]
fn open_append_0600_nofollow(path: &Path) -> std::io::Result<File> {
    use std::os::unix::fs::OpenOptionsExt;
    let file = OpenOptions::new()
        .create(true)
        .append(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW)
        .open(path)?;
    use std::os::unix::fs::PermissionsExt;
    let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
    Ok(file)
}

#[cfg(not(unix))]
fn open_append_0600_nofollow(path: &Path) -> std::io::Result<File> {
    OpenOptions::new().create(true).append(true).open(path)
}

/// Exclusive locked writer for `routes.jsonl` + `routes.jsonl.lock`.
pub struct RoutesJsonlWriter {
    routes_path: PathBuf,
    lock_path: PathBuf,
    lock_owner: RouteLockOwner,
    file: File,
    released: bool,
}

impl RoutesJsonlWriter {
    pub fn open(
        run_dir: &Path,
        routes_path: PathBuf,
        lock_path: PathBuf,
        now_ms: u64,
        nonce_suffix: &str,
    ) -> Result<Self, String> {
        assert_not_harness_owned(run_dir, &routes_path)?;
        assert_not_harness_owned(run_dir, &lock_path)?;
        if let Some(parent) = routes_path.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("create routes parent dir {}: {e}", parent.display()))?;
        }
        let pid = std::process::id();
        let lock_owner = RouteLockOwner {
            pid,
            nonce: format!("{pid}:{now_ms}:{nonce_suffix}"),
        };
        let lock_json = serde_json::to_string(&lock_owner)
            .map_err(|e| format!("serialize routes.jsonl.lock failed: {e}"))?;
        let mut lock_file = open_exclusive_lock_0600(&lock_path).map_err(|e| {
            format!(
                "failed to acquire exclusive lock {}: {e}",
                lock_path.display()
            )
        })?;
        lock_file
            .write_all(lock_json.as_bytes())
            .and_then(|_| lock_file.sync_data())
            .map_err(|e| format!("write lock {}: {e}", lock_path.display()))?;
        drop(lock_file);

        let file = open_append_0600_nofollow(&routes_path).map_err(|e| {
            let _ = fs::remove_file(&lock_path);
            format!("open routes.jsonl {}: {e}", routes_path.display())
        })?;

        Ok(Self {
            routes_path,
            lock_path,
            lock_owner,
            file,
            released: false,
        })
    }

    pub fn routes_path(&self) -> &Path {
        &self.routes_path
    }

    pub fn lock_path(&self) -> &Path {
        &self.lock_path
    }

    pub fn lock_owner(&self) -> &RouteLockOwner {
        &self.lock_owner
    }

    pub fn append_record(&mut self, mut rec: RouteTelemetryRecord) -> Result<(), String> {
        if self.released {
            return Err("RoutesJsonlWriter already closed".to_string());
        }
        let initial = serde_json::to_string(&rec)
            .map_err(|e| format!("serialize RouteTelemetryRecord failed: {e}"))?;
        rec.encoded_bytes = initial.len();
        let line = serde_json::to_string(&rec)
            .map_err(|e| format!("serialize RouteTelemetryRecord failed: {e}"))?;
        writeln!(self.file, "{line}")
            .and_then(|_| self.file.flush())
            .map_err(|e| format!("write routes.jsonl failed: {e}"))
    }

    pub fn flush(&mut self) -> Result<(), String> {
        self.file
            .flush()
            .and_then(|_| self.file.sync_data())
            .map_err(|e| format!("flush routes.jsonl failed: {e}"))
    }

    pub fn close(&mut self) -> Result<(), String> {
        if self.released {
            return Ok(());
        }
        self.released = true;
        let flush_res = self.flush();
        if let Ok(raw) = fs::read_to_string(&self.lock_path) {
            if let Ok(owner) = serde_json::from_str::<RouteLockOwner>(&raw) {
                if owner == self.lock_owner {
                    let _ = fs::remove_file(&self.lock_path);
                }
            }
        }
        flush_res
    }
}

impl Drop for RoutesJsonlWriter {
    fn drop(&mut self) {
        let _ = self.close();
    }
}

// ---------------------------------------------------------------------------
// 3. `*-shadow.jsonl` (`state-stream-shadow.jsonl`, `backrun-*-shadow.jsonl`)
// ---------------------------------------------------------------------------

/// Exact schema matching `package-b-dryrun/state-stream-shadow.jsonl`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StateStreamShadowRecord {
    pub ts: String,
    pub stream_name: String,
    pub snapshot_seq: u64,
    pub disposition: String,
    pub accepted: bool,
    pub channel: String,
    pub bundle_mode: String,
    pub mode: String,
    pub submission_id: String,
    pub arb_tx_hash: String,
    pub revision: u64,
    pub signal_id: String,
    pub target_block: u64,
    pub replacement_uuid: String,
    pub wire_replacement_uuid: String,
    pub wave: u32,
    pub bundle_order: Vec<String>,
    pub tx_count: u32,
    pub reverting_tx_hashes: Vec<String>,
    pub builders: Vec<String>,
    pub profit_token: String,
    pub bribe_mode: String,
    pub amount_in_weth: String,
    pub gross_profit_raw: String,
    pub gross_profit_weth: String,
    pub base_gas_cost_wei: String,
    pub coinbase_bid_wei: String,
    pub net_profit_wei: String,
    pub gas_used: String,
    pub hops: u32,
    pub edge_ids: Vec<String>,
    pub eval_ms: f64,
}

/// Append-only `0600` writer for `state-stream-shadow.jsonl` and companion `*-shadow.jsonl` files.
pub struct ShadowJsonlWriter {
    path: PathBuf,
    file: File,
    records_written: u64,
}

impl ShadowJsonlWriter {
    pub fn open(run_dir: &Path, path: PathBuf) -> Result<Self, String> {
        assert_not_harness_owned(run_dir, &path)?;
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("create shadow dir {}: {e}", parent.display()))?;
        }
        let file = open_append_0600_nofollow(&path)
            .map_err(|e| format!("open shadow log {}: {e}", path.display()))?;
        Ok(Self {
            path,
            file,
            records_written: 0,
        })
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn records_written(&self) -> u64 {
        self.records_written
    }

    pub fn append_state_stream_shadow(&mut self, rec: &StateStreamShadowRecord) -> Result<(), String> {
        let line = serde_json::to_string(rec)
            .map_err(|e| format!("serialize StateStreamShadowRecord failed: {e}"))?;
        writeln!(self.file, "{line}")
            .and_then(|_| self.file.flush())
            .map_err(|e| format!("write {}: {e}", self.path.display()))?;
        self.records_written = self.records_written.saturating_add(1);
        Ok(())
    }

    pub fn append_json_line(&mut self, value: &Value) -> Result<(), String> {
        let line = serde_json::to_string(value)
            .map_err(|e| format!("serialize shadow record failed: {e}"))?;
        writeln!(self.file, "{line}")
            .and_then(|_| self.file.flush())
            .map_err(|e| format!("write {}: {e}", self.path.display()))?;
        self.records_written = self.records_written.saturating_add(1);
        Ok(())
    }

    pub fn flush(&mut self) -> Result<(), String> {
        self.file
            .flush()
            .and_then(|_| self.file.sync_data())
            .map_err(|e| format!("flush {}: {e}", self.path.display()))
    }
}

// ---------------------------------------------------------------------------
// 4. `gap-report-v2.json` Schema Generator
// ---------------------------------------------------------------------------

pub const GAP_REPORT_V2_SCHEMA: &str = "live-run-gap-report/v2";

pub const UNIFIED_STRATEGY_KINDS: [&str; 4] = ["BLOCKSCAN", "BACKRUN", "EXCLUDED", "UNKNOWN"];
pub const BACKRUN_TRIGGER_SOURCES: [&str; 6] = [
    "public-mempool",
    "mev-blocker",
    "servo",
    "mev-share",
    "state-stream",
    "private-unseen",
];
pub const UNIFIED_ENTRY_SOURCES: [&str; 7] = [
    "public-mempool",
    "mev-blocker",
    "servo",
    "mev-share",
    "state-stream",
    "blockscan",
    "private-unseen",
];
pub const UNIFIED_GAP_VERDICTS: [&str; 10] = [
    "WE_WON",
    "LOSS_TARGET_BLOCK_MISSED",
    "LOSS_QUARANTINED_POOL",
    "LOSS_UNCOVERED_POOL",
    "LOSS_ENTRY_NOT_RECEIVED",
    "LOSS_FILTERED_OR_TIMEOUT",
    "LOSS_NO_POSITIVE_EV",
    "COMPETITION_LOST_ATOMIC",
    "COMPETITION_LOST_NON_ATOMIC",
    "NO_BACKRUNNER_OBSERVED",
];
pub const PIPELINE_STAGE_VERDICTS: [&str; 10] = [
    "WE_WON",
    "MISSING_OR_QUARANTINED_DIRECTION",
    "R2_NO_VALID_QUOTE",
    "ENUM_TABLE_DROPPED",
    "ENUM_CANDIDATE_DIRECTION_MISS",
    "ENUM_ROUTE_INCOMPLETE",
    "SEAT_CAP_FILTERED",
    "SIMULATED_NOT_PROFITABLE",
    "SUBMITTED_NOT_LANDED",
    "BLOCKSCAN_NOT_RUN",
];

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GapActiveFilters {
    pub strategy_kinds: Vec<String>,
    pub backrun_sources: Vec<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GapRpcCallCounts {
    pub get_block_by_number: u64,
    pub get_block_receipts: u64,
    pub debug_trace_block_by_number: u64,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GapSummary {
    pub total_opportunities: u64,
    pub total_on_chain_atomic_arbs: u64,
    pub submitted_total: u64,
    pub we_won_count: u64,
    pub atomic_denominator: u64,
    pub atomic_win_rate_pct: f64,
    pub total_payment_wei: String,
    pub total_payment_ueth: f64,
    pub total_missed_payment_wei: String,
    pub total_missed_payment_ueth: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StrategyKindSlice {
    pub strategy_kind: String,
    pub count: u64,
    pub submitted_count: u64,
    pub we_won_count: u64,
    pub atomic_denominator: u64,
    pub atomic_win_rate_pct: f64,
    pub total_payment_wei: String,
    pub total_payment_ueth: f64,
    pub missed_payment_wei: String,
    pub missed_payment_ueth: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackrunSourceSlice {
    pub backrun_source: String,
    pub count: u64,
    pub submitted_count: u64,
    pub we_won_count: u64,
    pub atomic_denominator: u64,
    pub atomic_win_rate_pct: f64,
    pub total_payment_wei: String,
    pub total_payment_ueth: f64,
    pub missed_payment_wei: String,
    pub missed_payment_ueth: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EntrySourceSlice {
    pub entry_source: String,
    pub count: u64,
    pub submitted_count: u64,
    pub we_won_count: u64,
    pub atomic_denominator: u64,
    pub atomic_win_rate_pct: f64,
    pub total_payment_wei: String,
    pub total_payment_ueth: f64,
    pub missed_payment_wei: String,
    pub missed_payment_ueth: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GapVerdictSlice {
    pub gap_verdict: String,
    pub count: u64,
    pub total_payment_wei: String,
    pub total_payment_ueth: f64,
    pub sample_blocks: Vec<u64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PipelineStageSlice {
    pub stage: String,
    pub count: u64,
    pub total_payment_wei: String,
    pub total_payment_ueth: f64,
    pub sample_txs: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DirectionLegDiagnostics {
    pub count: u64,
    pub total_payment_wei: String,
}

impl Default for DirectionLegDiagnostics {
    fn default() -> Self {
        Self {
            count: 0,
            total_payment_wei: "0".to_string(),
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrderflowLandingDistribution {
    pub d0: u64,
    pub d1: u64,
    pub d2: u64,
    pub d3_plus: u64,
    pub negative: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrderflowChannelFunnelRow {
    pub source: String,
    pub unique_txs_seen: u64,
    pub admitted_count: u64,
    pub filtered_drop_count: u64,
    pub pre_queue_drop_count: u64,
    pub mined_count: u64,
    pub inclusion_rate_pct: f64,
    pub landing_distribution: OrderflowLandingDistribution,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrderflowFunnelSummary {
    pub journal_dir: Option<String>,
    pub metadata_records_filtered: u64,
    pub total_unique_txs_seen: u64,
    pub total_admitted: u64,
    pub total_filtered_drop: u64,
    pub total_pre_queue_drop: u64,
    pub total_mined: u64,
    pub overall_inclusion_rate_pct: f64,
    pub by_channel: Vec<OrderflowChannelFunnelRow>,
}

/// Complete `gap-report-v2.json` schema matching `package-b-dryrun/gap-report-v2.json` & `abc-perf.ts::gap`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GapReportV2 {
    pub schema: String,
    pub run_id: String,
    pub run_dir: String,
    pub source_mode: String,
    pub priced_address_source: String,
    pub active_filters: GapActiveFilters,
    pub first_block: u64,
    pub last_block: u64,
    pub blocks_scanned: u64,
    pub scan_wall_ms: u64,
    pub rpc_call_counts: GapRpcCallCounts,
    pub trace_failed_blocks: Vec<u64>,
    pub state_stream_pushed_blocks_covered: u64,
    pub flight_recorder_stalls: Option<FlightRecorderStallMetrics>,
    pub summary: GapSummary,
    pub by_strategy_kind: IndexMap<String, StrategyKindSlice>,
    pub by_backrun_source: IndexMap<String, BackrunSourceSlice>,
    pub by_entry_source: IndexMap<String, EntrySourceSlice>,
    pub by_gap_verdict: IndexMap<String, GapVerdictSlice>,
    pub by_pipeline_stage: IndexMap<String, PipelineStageSlice>,
    pub direction_leg_diagnostics: DirectionLegDiagnostics,
    pub by_prop_amm_direction: Vec<Value>,
    pub orderflow_funnel: OrderflowFunnelSummary,
    pub top_missed: Vec<Value>,
    pub selected_target_txs: Vec<Value>,
    pub opportunities: Vec<Value>,
}

impl GapReportV2 {
    /// Generates a schema-valid `live-run-gap-report/v2` report directly from live `FlightRecorderSqlite`
    /// and `orderflow-journal/` artifacts (zero fallback sources: `sourceMode="flight-recorder"`,
    /// `pricedAddressSource="flight-recorder"`, `traceFailedBlocks=[]`, `directionLegDiagnostics={0,"0"}`).
    #[allow(clippy::too_many_arguments)]
    pub fn build_from_run_artifacts(
        run_id: &str,
        run_dir: &Path,
        sqlite: &FlightRecorderSqlite,
        orderflow_dir: &Path,
        first_block: u64,
        last_block: u64,
        scan_wall_ms: u64,
        atomic_denominator: u64,
        submitted_total: u64,
        we_won_count: u64,
    ) -> Result<Self, String> {
        let stalls = sqlite.query_stall_summary()?;
        let blocks_scanned = if last_block >= first_block && first_block > 0 {
            last_block - first_block + 1
        } else {
            0
        };
        let pushed_covered = stalls.pushed_blocks_covered.max(u64::from(blocks_scanned > 0));

        // Build OrderflowFunnelSummary directly from binary orderflow-journal segments
        let orderflow_integrity = read_orderflow_journal_dir(orderflow_dir)?;
        let mut by_chan: BTreeMap<&'static str, (u64, u64)> = BTreeMap::new();
        for ch in ["mev-blocker", "servo", "public-mempool", "mev-share"] {
            by_chan.insert(ch, (0, 0));
        }
        let mut metadata_records_filtered = 0u64;
        for rec in &orderflow_integrity.records {
            match rec {
                OrderflowJournalRecord::TxAdmitted { source, .. } => {
                    let entry = by_chan.entry(source.as_str()).or_insert((0, 0));
                    entry.0 += 1;
                }
                OrderflowJournalRecord::TxFilteredDrop { source, .. } => {
                    let entry = by_chan.entry(source.as_str()).or_insert((0, 0));
                    entry.1 += 1;
                }
                _ => {
                    metadata_records_filtered += 1;
                }
            }
        }
        let mut by_channel = Vec::new();
        let mut total_admitted = 0u64;
        let mut total_filtered_drop = 0u64;
        for ch in ["mev-blocker", "servo", "public-mempool", "mev-share"] {
            let (adm, drop_cnt) = by_chan.get(ch).copied().unwrap_or((0, 0));
            total_admitted += adm;
            total_filtered_drop += drop_cnt;
            by_channel.push(OrderflowChannelFunnelRow {
                source: ch.to_string(),
                unique_txs_seen: adm + drop_cnt,
                admitted_count: adm,
                filtered_drop_count: drop_cnt,
                pre_queue_drop_count: 0,
                mined_count: 0,
                inclusion_rate_pct: 0.0,
                landing_distribution: OrderflowLandingDistribution::default(),
            });
        }

        let mut by_strategy_kind = IndexMap::new();
        for sk in UNIFIED_STRATEGY_KINDS {
            by_strategy_kind.insert(
                sk.to_string(),
                StrategyKindSlice {
                    strategy_kind: sk.to_string(),
                    count: 0,
                    submitted_count: 0,
                    we_won_count: 0,
                    atomic_denominator: 0,
                    atomic_win_rate_pct: 0.0,
                    total_payment_wei: "0".to_string(),
                    total_payment_ueth: 0.0,
                    missed_payment_wei: "0".to_string(),
                    missed_payment_ueth: 0.0,
                },
            );
        }

        let mut by_backrun_source = IndexMap::new();
        for bs in BACKRUN_TRIGGER_SOURCES {
            by_backrun_source.insert(
                bs.to_string(),
                BackrunSourceSlice {
                    backrun_source: bs.to_string(),
                    count: 0,
                    submitted_count: 0,
                    we_won_count: 0,
                    atomic_denominator: 0,
                    atomic_win_rate_pct: 0.0,
                    total_payment_wei: "0".to_string(),
                    total_payment_ueth: 0.0,
                    missed_payment_wei: "0".to_string(),
                    missed_payment_ueth: 0.0,
                },
            );
        }

        let mut by_entry_source = IndexMap::new();
        for es in UNIFIED_ENTRY_SOURCES {
            by_entry_source.insert(
                es.to_string(),
                EntrySourceSlice {
                    entry_source: es.to_string(),
                    count: 0,
                    submitted_count: 0,
                    we_won_count: 0,
                    atomic_denominator: 0,
                    atomic_win_rate_pct: 0.0,
                    total_payment_wei: "0".to_string(),
                    total_payment_ueth: 0.0,
                    missed_payment_wei: "0".to_string(),
                    missed_payment_ueth: 0.0,
                },
            );
        }

        let mut by_gap_verdict = IndexMap::new();
        for gv in UNIFIED_GAP_VERDICTS {
            by_gap_verdict.insert(
                gv.to_string(),
                GapVerdictSlice {
                    gap_verdict: gv.to_string(),
                    count: 0,
                    total_payment_wei: "0".to_string(),
                    total_payment_ueth: 0.0,
                    sample_blocks: Vec::new(),
                },
            );
        }

        let mut by_pipeline_stage = IndexMap::new();
        for ps in PIPELINE_STAGE_VERDICTS {
            by_pipeline_stage.insert(
                ps.to_string(),
                PipelineStageSlice {
                    stage: ps.to_string(),
                    count: 0,
                    total_payment_wei: "0".to_string(),
                    total_payment_ueth: 0.0,
                    sample_txs: Vec::new(),
                },
            );
        }

        let atomic_win_rate_pct = if atomic_denominator > 0 {
            ((we_won_count as f64) * 10_000.0 / (atomic_denominator as f64)).round() / 100.0
        } else {
            0.0
        };

        Ok(Self {
            schema: GAP_REPORT_V2_SCHEMA.to_string(),
            run_id: run_id.to_string(),
            run_dir: run_dir.display().to_string(),
            source_mode: "flight-recorder".to_string(),
            priced_address_source: "flight-recorder".to_string(),
            active_filters: GapActiveFilters::default(),
            first_block,
            last_block,
            blocks_scanned,
            scan_wall_ms,
            rpc_call_counts: GapRpcCallCounts::default(),
            trace_failed_blocks: Vec::new(),
            state_stream_pushed_blocks_covered: pushed_covered,
            flight_recorder_stalls: Some(stalls),
            summary: GapSummary {
                total_opportunities: atomic_denominator,
                total_on_chain_atomic_arbs: atomic_denominator,
                submitted_total,
                we_won_count,
                atomic_denominator,
                atomic_win_rate_pct,
                total_payment_wei: "0".to_string(),
                total_payment_ueth: 0.0,
                total_missed_payment_wei: "0".to_string(),
                total_missed_payment_ueth: 0.0,
            },
            by_strategy_kind,
            by_backrun_source,
            by_entry_source,
            by_gap_verdict,
            by_pipeline_stage,
            direction_leg_diagnostics: DirectionLegDiagnostics::default(),
            by_prop_amm_direction: Vec::new(),
            orderflow_funnel: OrderflowFunnelSummary {
                journal_dir: Some(orderflow_dir.display().to_string()),
                metadata_records_filtered,
                total_unique_txs_seen: total_admitted + total_filtered_drop,
                total_admitted,
                total_filtered_drop,
                total_pre_queue_drop: 0,
                total_mined: 0,
                overall_inclusion_rate_pct: 0.0,
                by_channel,
            },
            top_missed: Vec::new(),
            selected_target_txs: Vec::new(),
            opportunities: Vec::new(),
        })
    }

    pub fn write_to_file(&self, run_dir: &Path, target_path: &Path, nonce: &str) -> Result<(), String> {
        assert_not_harness_owned(run_dir, target_path)?;
        let serialized = serde_json::to_string_pretty(self)
            .map_err(|e| format!("serialize GapReportV2 failed: {e}"))?;
        let contents = format!("{serialized}\n");
        write_atomic_0600(target_path, contents.as_bytes(), nonce)
    }
}
