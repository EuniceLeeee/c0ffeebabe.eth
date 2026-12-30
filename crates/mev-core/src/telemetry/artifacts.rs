//! Searcher-owned run-dir companion artifacts:
//! - `effective-mid-progress.json` (atomic `O_CREAT|O_EXCL` `0600` + `rename`)
//! - `routes.jsonl` + `routes.jsonl.lock` (exclusive PID/nonce lock + `0600` append)
//! - `*-shadow.jsonl` (`state-stream-shadow.jsonl`, `backrun-*-shadow.jsonl`)
//! - `causal-telemetry-summary.json` (`schema: "causal-telemetry-summary/v1"`)
//! - Strict `RunDirContract` harness-owned file write-protection guard.

#![forbid(unsafe_code)]

use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};

use alloy_primitives::keccak256;
use indexmap::IndexMap;
use mev_contracts::{CutoverSegmentTelemetry, ProfitabilityFourDimSummary, RunDirContract};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::orderflow_journal::write_atomic_0600;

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

/// Canonical `bundleMode` string for primary (`slot0`) State-Stream atomic waves.
pub const STATE_STREAM_ATOMIC_BUNDLE_MODE: &str = "state-stream-atomic";

/// Formats `StateStreamShadowRecord::bundle_mode` for a maker slot (`C14.1 ②b`):
/// - `maker_slot == 0`: exact legacy `"state-stream-atomic"`.
/// - `maker_slot >= 1`: `"state-stream-atomic-slot{maker_slot}"`.
pub fn format_state_stream_bundle_mode_for_maker_slot(maker_slot: usize) -> String {
    if maker_slot == 0 {
        STATE_STREAM_ATOMIC_BUNDLE_MODE.to_string()
    } else {
        format!("{STATE_STREAM_ATOMIC_BUNDLE_MODE}-slot{maker_slot}")
    }
}

/// Computes a deterministic `StateStreamShadowRecord::signal_id` per maker slot (`C14.1 ②b`):
/// - `maker_slot == 0`: exact legacy `keccak256("{stream_name}:{seq}:{target_block}")`.
/// - `maker_slot >= 1`: `keccak256("{stream_name}:slot{maker_slot}:{seq}:{target_block}")`.
pub fn format_state_stream_shadow_signal_id(
    stream_name: &str,
    seq: u64,
    target_block: u64,
    maker_slot: usize,
) -> String {
    if maker_slot == 0 {
        format!("{:#x}", keccak256(format!("{stream_name}:{seq}:{target_block}")))
    } else {
        format!(
            "{:#x}",
            keccak256(format!("{stream_name}:slot{maker_slot}:{seq}:{target_block}"))
        )
    }
}

/// Formats `StateStreamShadowRecord::bundle_mode` for a `C15.1` scale-down safety rung:
/// - `maker_slot == 0`: `"state-stream-atomic-scale{scale_bps}"`.
/// - `maker_slot >= 1`: `"state-stream-atomic-slot{maker_slot}-scale{scale_bps}"`.
pub fn format_state_stream_bundle_mode_for_scale_down(
    maker_slot: usize,
    scale_bps: u16,
) -> String {
    if maker_slot == 0 {
        format!("{STATE_STREAM_ATOMIC_BUNDLE_MODE}-scale{scale_bps}")
    } else {
        format!("{STATE_STREAM_ATOMIC_BUNDLE_MODE}-slot{maker_slot}-scale{scale_bps}")
    }
}

/// Computes a deterministic `StateStreamShadowRecord::signal_id` for a `C15.1` scale-down rung:
/// - `maker_slot == 0`: `keccak256("{stream_name}:scale{scale_bps}:{seq}:{target_block}")`.
/// - `maker_slot >= 1`: `keccak256("{stream_name}:slot{maker_slot}:scale{scale_bps}:{seq}:{target_block}")`.
pub fn format_state_stream_shadow_signal_id_for_scale_down(
    stream_name: &str,
    seq: u64,
    target_block: u64,
    maker_slot: usize,
    scale_bps: u16,
) -> String {
    if maker_slot == 0 {
        format!(
            "{:#x}",
            keccak256(format!("{stream_name}:scale{scale_bps}:{seq}:{target_block}"))
        )
    } else {
        format!(
            "{:#x}",
            keccak256(format!(
                "{stream_name}:slot{maker_slot}:scale{scale_bps}:{seq}:{target_block}"
            ))
        )
    }
}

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

/// Additive `C13-2` + `C15` shadow metadata fields (`0x16` multi-cycle packing, explicit
/// `gasLimit` separation from `gasUsed`, `C15.2` `chunkCount`, and `C15.1` `scaleDownBps`)
/// flattened onto `state-stream-shadow.jsonl` lines without modifying existing
/// [`StateStreamShadowRecord`] struct literals.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StateStreamShadowExtras {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub packed_cycles: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub winner_kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gas_limit: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chunk_count: Option<u8>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scale_down_bps: Option<u16>,
}

impl StateStreamShadowExtras {
    /// Returns `true` when all optional extra fields are `None`.
    pub fn is_empty(&self) -> bool {
        self.packed_cycles.is_none()
            && self.winner_kind.is_none()
            && self.gas_limit.is_none()
            && self.chunk_count.is_none()
            && self.scale_down_bps.is_none()
    }
}

#[derive(Serialize)]
struct FlatShadowRecordWithExtras<'a> {
    #[serde(flatten)]
    base: &'a StateStreamShadowRecord,
    #[serde(flatten)]
    extras: &'a StateStreamShadowExtras,
}

/// Serializes a [`StateStreamShadowRecord`] with flattened [`StateStreamShadowExtras`] into a
/// single flat JSON object line containing `"packedCycles"`, `"winnerKind"`, `"gasUsed"`, and
/// `"gasLimit"` (omitting any `None` extras cleanly).
pub fn serialize_shadow_record_with_extras(
    record: &StateStreamShadowRecord,
    extras: &StateStreamShadowExtras,
) -> Result<String, String> {
    if extras.is_empty() {
        return serde_json::to_string(record)
            .map_err(|e| format!("serialize StateStreamShadowRecord failed: {e}"));
    }
    serde_json::to_string(&FlatShadowRecordWithExtras {
        base: record,
        extras,
    })
    .map_err(|e| format!("serialize StateStreamShadowRecord with extras failed: {e}"))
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

    pub fn append_state_stream_shadow_with_extras(
        &mut self,
        rec: &StateStreamShadowRecord,
        extras: &StateStreamShadowExtras,
    ) -> Result<(), String> {
        let line = serialize_shadow_record_with_extras(rec, extras)?;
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
// 4. `causal-telemetry-summary.json` (`C12.1` 7-Point & 4-Dim Profitability Summary)
// ---------------------------------------------------------------------------

pub const CAUSAL_TELEMETRY_SUMMARY_SCHEMA: &str = "causal-telemetry-summary/v1";
pub const CAUSAL_TELEMETRY_SUMMARY_FILENAME: &str = "causal-telemetry-summary.json";

/// Searcher-owned machine-readable causal telemetry & 4-dim profitability summary artifact
/// persisted inside `<run_dir>/causal-telemetry-summary.json` (`0600`, `C12.1`).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CausalTelemetrySummaryArtifact {
    #[serde(default)]
    pub schema: String,
    #[serde(default)]
    pub run_id: String,
    #[serde(default)]
    pub generated_at_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub binary_git_sha: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ready_manifest_commit: Option<String>,
    #[serde(default)]
    pub profitability_four_dim: ProfitabilityFourDimSummary,
    #[serde(default)]
    pub cutover_segments_count: usize,
    #[serde(default)]
    pub cutover_superseded_count: usize,
    #[serde(default)]
    pub cutover_segments: Vec<CutoverSegmentTelemetry>,
}

impl CausalTelemetrySummaryArtifact {
    pub fn build(
        run_id: &str,
        generated_at_ms: u64,
        binary_git_sha: Option<String>,
        ready_manifest_commit: Option<String>,
        profitability_four_dim: ProfitabilityFourDimSummary,
        cutover_segments: Vec<CutoverSegmentTelemetry>,
    ) -> Self {
        let cutover_segments_count = cutover_segments.len();
        let cutover_superseded_count = cutover_segments.iter().filter(|s| s.superseded).count();
        Self {
            schema: CAUSAL_TELEMETRY_SUMMARY_SCHEMA.to_string(),
            run_id: run_id.to_string(),
            generated_at_ms,
            binary_git_sha,
            ready_manifest_commit,
            profitability_four_dim,
            cutover_segments_count,
            cutover_superseded_count,
            cutover_segments,
        }
    }

    pub fn from_json_file(path: &Path) -> Result<Self, String> {
        let raw = fs::read(path)
            .map_err(|e| format!("read causal-telemetry-summary '{}': {e}", path.display()))?;
        serde_json::from_slice(&raw)
            .map_err(|e| format!("parse causal-telemetry-summary '{}': {e}", path.display()))
    }

    pub fn write_to_file(
        &self,
        run_dir: &Path,
        target_path: &Path,
        nonce: &str,
    ) -> Result<(), String> {
        assert_not_harness_owned(run_dir, target_path)?;
        let serialized = serde_json::to_string_pretty(self)
            .map_err(|e| format!("serialize CausalTelemetrySummaryArtifact failed: {e}"))?;
        let contents = format!("{serialized}\n");
        write_atomic_0600(target_path, contents.as_bytes(), nonce)
    }
}
