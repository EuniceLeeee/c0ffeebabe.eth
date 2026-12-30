//! Machine-readable `run-artifacts-manifest.json` generator and fail-closed verifier.
//!
//! Generated during ordered Stage 6.5.4 Step 3/4 shutdown (`OrderedShutdownReport`), recording:
//! - `entryMode` (`live | replay | accept`) & `runId`
//! - `requiredArtifacts` (every searcher-owned artifact written in `<run_dir>`, never harness-owned)
//! - Actual rotated `state-stream-frames*.jsonl` segment files, count, and contiguity status
//! - `orderflow-journal` segment files, count, and `clean` status from close receipt
//! - `flight-recorder/index.sqlite` committed `trace_events` row count & distinct trace count
//! - `hadGap` and any Step 3 `flushErrors`
//!
//! `verify_run_artifacts_manifest(run_dir)` strictly fails closed on ANY missing required artifact,
//! broken rotated segment sequence, damaged orderflow segment, missing/mismatched SQLite index,
//! symlink/path-traversal tampering, or inconsistent gap flag (NEVER silently skips missing files!).

#![forbid(unsafe_code)]

use std::collections::BTreeSet;
use std::fs;
use std::path::{Component, Path, PathBuf};

use mev_contracts::{EntryMode, InputJournalReader, RunDirContract, INPUT_JOURNAL_FILENAME};
use rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::state_stream_journal::core as journal_core;
use crate::state_stream_journal::disk_writer::DiskWriterMetrics;

use super::artifacts::assert_not_harness_owned;
use super::orderflow_journal::{
    decode_orderflow_buffer_with_stats, write_atomic_0600, OrderflowJournalCloseReceipt,
    ORDERFLOW_CLOSE_RECEIPT_SCHEMA,
};

pub const RUN_ARTIFACTS_MANIFEST_SCHEMA: &str = "run-artifacts-manifest/v1";
pub const RUN_ARTIFACTS_MANIFEST_FILENAME: &str = "run-artifacts-manifest.json";

/// Summary of rotated `state-stream-frames*.jsonl` segments persisted inside `<run_dir>`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StateStreamSegmentsSummary {
    /// Sorted relative filenames (`state-stream-frames.jsonl`, `state-stream-frames.0001.jsonl`, ...).
    pub files: Vec<String>,
    /// Exact count of rotated segment files (`files.len()`).
    pub count: usize,
    /// Highest rotated segment index observed (`0` if only base file), `None` if zero segments.
    pub max_segment_index: Option<u32>,
    /// Whether `JournalActor` wrote its terminal `recorder_close` marker.
    pub recorder_close_written: bool,
    /// `true` iff segment indices form an unbroken contiguous sequence `0..count`.
    pub contiguous: bool,
}

/// Summary of binary `orderflow-journal/` segments and close-receipt status.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrderflowJournalSummary {
    /// Sorted relative filenames inside `orderflow-journal/` (`segment-<base>.bin`).
    pub segment_files: Vec<String>,
    /// Exact count of `orderflow-journal/segment-*.bin` files.
    pub segment_count: usize,
    /// Authoritative `clean` flag from `orderflow-journal-close-receipt.json`.
    pub clean: bool,
    pub records_queued: u64,
    pub records_written: u64,
    pub flush_errors: u64,
    pub dropped_by_overflow: u64,
}

/// Summary of committed `flight-recorder/index.sqlite` rows at Step 4 shutdown.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FlightRecorderSqliteSummary {
    pub relative_path: String,
    pub row_count: i64,
    pub distinct_traces: i64,
}

/// Canonical machine-readable manifest persisted as `<run_dir>/run-artifacts-manifest.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunArtifactsManifest {
    pub schema: String,
    pub entry_mode: EntryMode,
    pub run_id: String,
    pub chain_id: u64,
    pub generated_at_ms: u64,
    pub required_artifacts: Vec<String>,
    pub state_stream_segments: StateStreamSegmentsSummary,
    pub orderflow_journal: OrderflowJournalSummary,
    pub flight_recorder_sqlite: FlightRecorderSqliteSummary,
    pub had_gap: bool,
    pub flush_errors: Vec<String>,
}

fn validate_safe_relative_path(rel: &str, label: &str) -> Result<(), String> {
    let trimmed = rel.trim();
    if trimmed.is_empty() || trimmed != rel {
        return Err(format!("invalid {label} path '{rel}'"));
    }
    let path = Path::new(rel);
    if path.is_absolute() {
        return Err(format!("absolute path forbidden in {label}: '{rel}'"));
    }
    for comp in path.components() {
        match comp {
            Component::Normal(_) => {}
            _ => {
                return Err(format!(
                    "path traversal or non-normal component forbidden in {label}: '{rel}'"
                ));
            }
        }
    }
    if let Some(first) = path.iter().next().and_then(|s| s.to_str()) {
        if RunDirContract::is_harness_owned(first) {
            return Err(format!(
                "Stage 6.5.4 violation: harness-owned artifact '{rel}' forbidden in {label}"
            ));
        }
    }
    Ok(())
}

/// Discovers every `state-stream-frames*.jsonl` entry directly inside `run_dir`, strictly rejecting
/// symlinks or malformed segment names and reporting exact numeric contiguity (`0..N`).
pub fn discover_state_stream_segments_strict(
    run_dir: &Path,
) -> Result<(Vec<String>, Option<u32>, bool), String> {
    let base_name = "state-stream-frames.jsonl";
    if !run_dir.is_dir() {
        return Err(format!(
            "run_dir '{}' does not exist or is not a directory",
            run_dir.display()
        ));
    }
    let mut found: Vec<(u32, String)> = Vec::new();
    let entries = fs::read_dir(run_dir)
        .map_err(|e| format!("read run_dir '{}': {e}", run_dir.display()))?;
    for entry in entries {
        let entry = entry.map_err(|e| format!("read run_dir entry: {e}"))?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if !name.starts_with("state-stream-frames") || !name.ends_with(".jsonl") {
            continue;
        }
        let path = entry.path();
        let meta = fs::symlink_metadata(&path)
            .map_err(|e| format!("stat state-stream segment '{}': {e}", path.display()))?;
        if meta.file_type().is_symlink() || !meta.file_type().is_file() {
            return Err(format!(
                "state-stream segment '{}' must be a regular non-symlink file",
                path.display()
            ));
        }
        let Some(idx) = journal_core::parse_segment_index_from_filename(base_name, &name) else {
            return Err(format!(
                "malformed state-stream segment filename '{name}' in '{}'",
                run_dir.display()
            ));
        };
        found.push((idx, name));
    }
    found.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));

    let mut contiguous = true;
    for (pos, (idx, _)) in found.iter().enumerate() {
        if usize::try_from(*idx).ok() != Some(pos) {
            contiguous = false;
            break;
        }
    }
    let max_idx = found.last().map(|(idx, _)| *idx);
    let files = found.into_iter().map(|(_, name)| name).collect();
    Ok((files, max_idx, contiguous))
}

/// Discovers all `segment-<u64>.bin` regular files inside `orderflow_dir` sorted by base block.
pub fn discover_orderflow_segments_strict(orderflow_dir: &Path) -> Result<Vec<String>, String> {
    if !orderflow_dir.exists() {
        return Ok(Vec::new());
    }
    let dir_meta = fs::symlink_metadata(orderflow_dir)
        .map_err(|e| format!("stat orderflow dir '{}': {e}", orderflow_dir.display()))?;
    if dir_meta.file_type().is_symlink() || !dir_meta.file_type().is_dir() {
        return Err(format!(
            "orderflow-journal '{}' must be a real directory",
            orderflow_dir.display()
        ));
    }
    let mut segs: Vec<(u64, String)> = Vec::new();
    let entries = fs::read_dir(orderflow_dir)
        .map_err(|e| format!("read orderflow dir '{}': {e}", orderflow_dir.display()))?;
    for entry in entries {
        let entry = entry.map_err(|e| format!("read orderflow entry: {e}"))?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if !name.starts_with("segment-") || !name.ends_with(".bin") {
            continue;
        }
        let path = entry.path();
        let meta = fs::symlink_metadata(&path)
            .map_err(|e| format!("stat orderflow segment '{}': {e}", path.display()))?;
        if meta.file_type().is_symlink() || !meta.file_type().is_file() {
            return Err(format!(
                "orderflow segment '{}' must be a regular non-symlink file",
                path.display()
            ));
        }
        let num_str = name
            .strip_prefix("segment-")
            .and_then(|r| r.strip_suffix(".bin"))
            .ok_or_else(|| format!("malformed orderflow segment filename '{name}'"))?;
        let base = num_str
            .parse::<u64>()
            .map_err(|_| format!("invalid block base in orderflow segment '{name}'"))?;
        segs.push((base, name));
    }
    segs.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
    Ok(segs.into_iter().map(|(_, n)| n).collect())
}

/// Builds a [`RunArtifactsManifest`] from the finalized Step 3/4 shutdown state on disk.
#[allow(clippy::too_many_arguments)]
pub fn build_run_artifacts_manifest(
    entry_mode: EntryMode,
    run_id: &str,
    chain_id: u64,
    generated_at_ms: u64,
    contract: &RunDirContract,
    orderflow_enabled: bool,
    routes_enabled: bool,
    shadow_enabled: bool,
    extra_required_artifacts: &BTreeSet<String>,
    journal_metrics: Option<&DiskWriterMetrics>,
    orderflow_receipt: Option<&OrderflowJournalCloseReceipt>,
    sqlite_row_count: i64,
    sqlite_distinct_traces: i64,
    had_gap: bool,
    flush_errors: &[String],
) -> Result<RunArtifactsManifest, String> {
    let mut effective_flush_errors = flush_errors.to_vec();
    let mut effective_had_gap = had_gap;

    let (ss_files, ss_max_idx, ss_contiguous) =
        match discover_state_stream_segments_strict(&contract.run_dir) {
            Ok(res) => res,
            Err(err) => {
                effective_flush_errors.push(err);
                effective_had_gap = true;
                (Vec::new(), None, false)
            }
        };
    let recorder_close_written = journal_metrics
        .map(|m| m.wrote_close_marker)
        .unwrap_or(false);
    let ss_count = ss_files.len();

    let of_files = match discover_orderflow_segments_strict(&contract.orderflow_journal_dir) {
        Ok(files) => files,
        Err(err) => {
            effective_flush_errors.push(err);
            effective_had_gap = true;
            Vec::new()
        }
    };
    let of_count = of_files.len();
    let has_orderflow_artifacts = orderflow_enabled
        || orderflow_receipt.is_some()
        || !of_files.is_empty()
        || contract.orderflow_journal_dir.is_dir()
        || contract.orderflow_journal_close_receipt.is_file();
    let (of_clean, of_queued, of_written, of_flush_errs, of_overflow) = match orderflow_receipt {
        Some(r) => (
            r.clean,
            r.records_queued,
            r.records_written,
            r.flush_errors,
            r.dropped_by_overflow,
        ),
        // When legacy `orderflow-journal` was intentionally not written (Cut-1 `input-journal.zst`),
        // do not mark the run unclean for its absence.
        None if !has_orderflow_artifacts => (true, 0, 0, 0, 0),
        None => (false, 0, 0, 0, 0),
    };

    // Assemble deterministic, deduplicated `requiredArtifacts` list (never harness-owned!).
    let mut required_set: BTreeSet<String> = BTreeSet::new();
    required_set.insert("live.log".to_string());
    required_set.insert("flight-recorder/index.sqlite".to_string());
    if has_orderflow_artifacts {
        required_set.insert("orderflow-journal-close-receipt.json".to_string());
    }
    if contract.input_journal.is_file() {
        required_set.insert(INPUT_JOURNAL_FILENAME.to_string());
    }

    for seg_file in &ss_files {
        required_set.insert(seg_file.clone());
    }
    if orderflow_enabled || contract.orderflow_journal_dir.is_dir() {
        required_set.insert("orderflow-journal".to_string());
    }
    if routes_enabled || contract.routes_jsonl.is_file() {
        required_set.insert("routes.jsonl".to_string());
    }
    if shadow_enabled || contract.shadow_jsonl.is_file() {
        required_set.insert("state-stream-shadow.jsonl".to_string());
    }
    if contract.effective_mid_progress.is_file() {
        required_set.insert("effective-mid-progress.json".to_string());
    }
    if contract.price_continuation_dir.is_dir() {
        required_set.insert("price-continuation".to_string());
    }
    for rel in extra_required_artifacts {
        validate_safe_relative_path(rel, "extra_required_artifacts")?;
        required_set.insert(rel.clone());
    }

    let required_artifacts: Vec<String> = required_set.into_iter().collect();

    Ok(RunArtifactsManifest {
        schema: RUN_ARTIFACTS_MANIFEST_SCHEMA.to_string(),
        entry_mode,
        run_id: run_id.to_string(),
        chain_id,
        generated_at_ms,
        required_artifacts,
        state_stream_segments: StateStreamSegmentsSummary {
            files: ss_files,
            count: ss_count,
            max_segment_index: ss_max_idx,
            recorder_close_written,
            contiguous: ss_contiguous,
        },
        orderflow_journal: OrderflowJournalSummary {
            segment_files: of_files,
            segment_count: of_count,
            clean: of_clean,
            records_queued: of_queued,
            records_written: of_written,
            flush_errors: of_flush_errs,
            dropped_by_overflow: of_overflow,
        },
        flight_recorder_sqlite: FlightRecorderSqliteSummary {
            relative_path: "flight-recorder/index.sqlite".to_string(),
            row_count: sqlite_row_count,
            distinct_traces: sqlite_distinct_traces,
        },
        had_gap: effective_had_gap,
        flush_errors: effective_flush_errors,
    })
}

/// Atomically writes `<run_dir>/run-artifacts-manifest.json` (`0600`), refusing harness-owned files.
pub fn write_run_artifacts_manifest(
    run_dir: &Path,
    manifest: &RunArtifactsManifest,
    unique_nonce: &str,
) -> Result<PathBuf, String> {
    let target = run_dir.join(RUN_ARTIFACTS_MANIFEST_FILENAME);
    assert_not_harness_owned(run_dir, &target)?;
    let mut json = serde_json::to_string_pretty(manifest)
        .map_err(|e| format!("serialize RunArtifactsManifest failed: {e}"))?;
    json.push('\n');
    write_atomic_0600(&target, json.as_bytes(), unique_nonce)?;
    Ok(target)
}

fn verify_last_segment_recorder_close(
    run_dir: &Path,
    last_segment_name: &str,
) -> Result<(), String> {
    let seg_path = run_dir.join(last_segment_name);
    let raw = fs::read_to_string(&seg_path)
        .map_err(|e| format!("read final state-stream segment '{}': {e}", seg_path.display()))?;
    let last_line = raw
        .lines()
        .rev()
        .find(|l| !l.trim().is_empty())
        .ok_or_else(|| {
            format!(
                "final state-stream segment '{}' is empty (expected recorder_close)",
                seg_path.display()
            )
        })?;
    let parsed: Value = serde_json::from_str(last_line).map_err(|e| {
        format!(
            "parse final line of '{}' failed: {e}",
            seg_path.display()
        )
    })?;
    if parsed.get("type").and_then(Value::as_str) != Some("recorder_close") {
        return Err(format!(
            "final line of '{}' is not recorder_close",
            seg_path.display()
        ));
    }
    Ok(())
}

/// Fail-closed verifier for `<run_dir>/run-artifacts-manifest.json`.
///
/// Fails immediately on:
/// - missing/unreadable/malformed `run-artifacts-manifest.json`
/// - any missing required artifact or symlink/path-traversal tampering
/// - any missing, extra, or non-contiguous `state-stream-frames*.jsonl` rotated segment
///   (e.g. deleting `state-stream-frames.0001.jsonl`)
/// - missing/damaged/mismatched `orderflow-journal` segments or `orderflow-journal-close-receipt.json`
/// - missing/corrupt `flight-recorder/index.sqlite` (opened strictly `SQLITE_OPEN_READ_ONLY`, never
///   auto-created!) or row-count mismatch against `trace_events`
/// - inconsistent `hadGap` vs `orderflow_journal.clean` / `flush_errors`.
pub fn verify_run_artifacts_manifest(run_dir: &Path) -> Result<RunArtifactsManifest, String> {
    if !run_dir.is_dir() {
        return Err(format!(
            "verify_run_artifacts_manifest failed: run_dir '{}' does not exist",
            run_dir.display()
        ));
    }

    let manifest_path = run_dir.join(RUN_ARTIFACTS_MANIFEST_FILENAME);
    let manifest_meta = fs::symlink_metadata(&manifest_path).map_err(|e| {
        format!(
            "verify_run_artifacts_manifest failed: missing '{}': {e}",
            manifest_path.display()
        )
    })?;
    if manifest_meta.file_type().is_symlink() || !manifest_meta.file_type().is_file() {
        return Err(format!(
            "verify_run_artifacts_manifest failed: '{}' must be a regular file",
            manifest_path.display()
        ));
    }
    let manifest_bytes = fs::read(&manifest_path).map_err(|e| {
        format!(
            "verify_run_artifacts_manifest failed: read '{}': {e}",
            manifest_path.display()
        )
    })?;
    let manifest: RunArtifactsManifest = serde_json::from_slice(&manifest_bytes).map_err(|e| {
        format!(
            "verify_run_artifacts_manifest failed: parse '{}': {e}",
            manifest_path.display()
        )
    })?;

    if manifest.schema != RUN_ARTIFACTS_MANIFEST_SCHEMA {
        return Err(format!(
            "verify_run_artifacts_manifest failed: unexpected schema '{}' (expected '{}')",
            manifest.schema, RUN_ARTIFACTS_MANIFEST_SCHEMA
        ));
    }
    let run_id_trim = manifest.run_id.trim();
    if run_id_trim.is_empty()
        || run_id_trim.eq_ignore_ascii_case("unknown")
        || run_id_trim.eq_ignore_ascii_case("undefined")
        || run_id_trim.eq_ignore_ascii_case("null")
    {
        return Err(format!(
            "verify_run_artifacts_manifest failed: invalid runId '{}'",
            manifest.run_id
        ));
    }
    if manifest.chain_id == 0 {
        return Err("verify_run_artifacts_manifest failed: chainId must be > 0".to_string());
    }
    if manifest.required_artifacts.is_empty() {
        return Err(
            "verify_run_artifacts_manifest failed: requiredArtifacts must not be empty".to_string(),
        );
    }

    // 1. Verify EVERY required artifact exists on disk (regular file or dir, NEVER symlink, NEVER skipped!)
    let mut seen_req = BTreeSet::new();
    for rel in &manifest.required_artifacts {
        validate_safe_relative_path(rel, "requiredArtifacts")?;
        if !seen_req.insert(rel.as_str()) {
            return Err(format!(
                "verify_run_artifacts_manifest failed: duplicate requiredArtifact '{rel}'"
            ));
        }
        let full = run_dir.join(rel);
        let meta = fs::symlink_metadata(&full).map_err(|e| {
            format!(
                "verify_run_artifacts_manifest failed: missing required artifact '{}' ({}): {e}",
                rel,
                full.display()
            )
        })?;
        if meta.file_type().is_symlink() {
            return Err(format!(
                "verify_run_artifacts_manifest failed: required artifact '{}' is a symlink",
                rel
            ));
        }
        let is_expected_dir = rel == "orderflow-journal" || rel == "price-continuation";
        if is_expected_dir {
            if !meta.file_type().is_dir() {
                return Err(format!(
                    "verify_run_artifacts_manifest failed: required directory '{}' is not a directory",
                    rel
                ));
            }
        } else if !meta.file_type().is_file() {
            return Err(format!(
                "verify_run_artifacts_manifest failed: required file '{}' is not a regular file",
                rel
            ));
        } else if rel == INPUT_JOURNAL_FILENAME {
            if meta.len() == 0 {
                return Err(format!(
                    "verify_run_artifacts_manifest failed: '{INPUT_JOURNAL_FILENAME}' is empty (0 bytes)"
                ));
            }
            InputJournalReader::peek_metadata(&full).map_err(|e| {
                format!(
                    "verify_run_artifacts_manifest failed: invalid '{INPUT_JOURNAL_FILENAME}' ({}): {e}",
                    full.display()
                )
            })?;
        }
    }

    // 2. Verify state-stream-frames*.jsonl rotated segments, count, and strict 0..N contiguity
    if manifest.state_stream_segments.files.len() != manifest.state_stream_segments.count {
        return Err(format!(
            "verify_run_artifacts_manifest failed: stateStreamSegments.files.len() ({}) != count ({})",
            manifest.state_stream_segments.files.len(),
            manifest.state_stream_segments.count
        ));
    }
    for seg_name in &manifest.state_stream_segments.files {
        validate_safe_relative_path(seg_name, "stateStreamSegments.files")?;
    }
    let (disk_ss_files, disk_ss_max, disk_ss_contiguous) =
        discover_state_stream_segments_strict(run_dir)?;
    if !disk_ss_contiguous {
        return Err(format!(
            "verify_run_artifacts_manifest failed: broken state-stream-frames segment sequence on disk: {:?}",
            disk_ss_files
        ));
    }
    if !manifest.state_stream_segments.contiguous {
        return Err(
            "verify_run_artifacts_manifest failed: manifest marks state-stream-frames segments non-contiguous"
                .to_string(),
        );
    }
    if disk_ss_files != manifest.state_stream_segments.files {
        return Err(format!(
            "verify_run_artifacts_manifest failed: state-stream-frames segment list mismatch: expected={:?} actual={:?}",
            manifest.state_stream_segments.files, disk_ss_files
        ));
    }
    let expected_max = if disk_ss_files.is_empty() {
        None
    } else {
        Some((disk_ss_files.len() - 1) as u32)
    };
    if disk_ss_max != expected_max || manifest.state_stream_segments.max_segment_index != expected_max
    {
        return Err(format!(
            "verify_run_artifacts_manifest failed: state-stream maxSegmentIndex mismatch: expected={expected_max:?} disk={disk_ss_max:?} manifest={:?}",
            manifest.state_stream_segments.max_segment_index
        ));
    }
    for seg_name in &disk_ss_files {
        let seg_meta = fs::symlink_metadata(run_dir.join(seg_name))
            .map_err(|e| format!("stat segment '{seg_name}': {e}"))?;
        if seg_meta.len() == 0 {
            return Err(format!(
                "verify_run_artifacts_manifest failed: state-stream segment '{seg_name}' is 0 bytes"
            ));
        }
    }
    if manifest.state_stream_segments.recorder_close_written {
        let last_seg = disk_ss_files.last().ok_or_else(|| {
            "verify_run_artifacts_manifest failed: recorderCloseWritten=true but 0 state-stream segments exist"
                .to_string()
        })?;
        verify_last_segment_recorder_close(run_dir, last_seg)?;
    }

    // 3. Verify orderflow-journal close receipt + segment files + binary integrity
    //    (optional when Cut-1 `input-journal.zst` replaces legacy `orderflow-journal` inputs).
    let receipt_path = run_dir.join("orderflow-journal-close-receipt.json");
    let receipt_required = seen_req.contains("orderflow-journal-close-receipt.json")
        || seen_req.contains("orderflow-journal")
        || manifest.orderflow_journal.segment_count > 0
        || manifest.orderflow_journal.records_queued > 0
        || manifest.orderflow_journal.records_written > 0
        || receipt_path.exists();
    if receipt_required {
        let receipt_meta = fs::symlink_metadata(&receipt_path).map_err(|e| {
            format!(
                "verify_run_artifacts_manifest failed: missing '{}': {e}",
                receipt_path.display()
            )
        })?;
        if receipt_meta.file_type().is_symlink() || !receipt_meta.file_type().is_file() {
            return Err(
                "verify_run_artifacts_manifest failed: orderflow-journal-close-receipt.json must be a regular file"
                    .to_string(),
            );
        }
        let receipt: OrderflowJournalCloseReceipt = serde_json::from_slice(
            &fs::read(&receipt_path)
                .map_err(|e| format!("read orderflow-journal-close-receipt.json: {e}"))?,
        )
        .map_err(|e| format!("parse orderflow-journal-close-receipt.json: {e}"))?;
        if receipt.schema != ORDERFLOW_CLOSE_RECEIPT_SCHEMA {
            return Err(format!(
                "verify_run_artifacts_manifest failed: unexpected orderflow receipt schema '{}'",
                receipt.schema
            ));
        }
        if receipt.run_id != manifest.run_id {
            return Err(format!(
                "verify_run_artifacts_manifest failed: orderflow receipt runId '{}' != manifest runId '{}'",
                receipt.run_id, manifest.run_id
            ));
        }
        if receipt.clean != manifest.orderflow_journal.clean
            || receipt.records_queued != manifest.orderflow_journal.records_queued
            || receipt.records_written != manifest.orderflow_journal.records_written
            || receipt.flush_errors != manifest.orderflow_journal.flush_errors
            || receipt.dropped_by_overflow != manifest.orderflow_journal.dropped_by_overflow
        {
            return Err(
                "verify_run_artifacts_manifest failed: orderflow-journal-close-receipt.json disagrees with manifest orderflowJournal summary"
                    .to_string(),
            );
        }
    }
    if manifest.orderflow_journal.segment_files.len() != manifest.orderflow_journal.segment_count {
        return Err(format!(
            "verify_run_artifacts_manifest failed: orderflowJournal.segmentFiles.len() ({}) != segmentCount ({})",
            manifest.orderflow_journal.segment_files.len(),
            manifest.orderflow_journal.segment_count
        ));
    }
    let of_dir = run_dir.join("orderflow-journal");
    if manifest.orderflow_journal.segment_count > 0 && !of_dir.is_dir() {
        return Err(format!(
            "verify_run_artifacts_manifest failed: expected {} orderflow segments but '{}' is missing",
            manifest.orderflow_journal.segment_count,
            of_dir.display()
        ));
    }
    let disk_of_files = discover_orderflow_segments_strict(&of_dir)?;
    if disk_of_files != manifest.orderflow_journal.segment_files {
        return Err(format!(
            "verify_run_artifacts_manifest failed: orderflow-journal segments mismatch: expected={:?} actual={:?}",
            manifest.orderflow_journal.segment_files, disk_of_files
        ));
    }
    for seg_name in &disk_of_files {
        validate_safe_relative_path(seg_name, "orderflowJournal.segmentFiles")?;
        let raw = fs::read(of_dir.join(seg_name))
            .map_err(|e| format!("read orderflow segment '{seg_name}': {e}"))?;
        let stats = decode_orderflow_buffer_with_stats(&raw);
        if stats.truncated_tail_bytes > 0 || stats.invalid_records_skipped > 0 {
            return Err(format!(
                "verify_run_artifacts_manifest failed: damaged orderflow segment '{seg_name}' (truncatedTailBytes={}, invalidRecordsSkipped={})",
                stats.truncated_tail_bytes, stats.invalid_records_skipped
            ));
        }
    }

    // 4. Verify `flight-recorder/index.sqlite` strictly READ-ONLY (never creates a missing DB!)
    validate_safe_relative_path(
        &manifest.flight_recorder_sqlite.relative_path,
        "flightRecorderSqlite.relativePath",
    )?;
    let sqlite_path = run_dir.join(&manifest.flight_recorder_sqlite.relative_path);
    let sqlite_meta = fs::symlink_metadata(&sqlite_path).map_err(|e| {
        format!(
            "verify_run_artifacts_manifest failed: missing flight-recorder sqlite '{}': {e}",
            sqlite_path.display()
        )
    })?;
    if sqlite_meta.file_type().is_symlink() || !sqlite_meta.file_type().is_file() {
        return Err(format!(
            "verify_run_artifacts_manifest failed: '{}' must be a regular non-symlink file",
            sqlite_path.display()
        ));
    }
    if sqlite_meta.len() == 0 {
        return Err(format!(
            "verify_run_artifacts_manifest failed: '{}' is empty (0 bytes)",
            sqlite_path.display()
        ));
    }
    let conn = Connection::open_with_flags(
        &sqlite_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|e| {
        format!(
            "verify_run_artifacts_manifest failed: open sqlite read-only '{}': {e}",
            sqlite_path.display()
        )
    })?;
    let actual_rows: i64 = conn
        .query_row("SELECT COUNT(*) FROM trace_events", [], |r| r.get(0))
        .map_err(|e| {
            format!(
                "verify_run_artifacts_manifest failed: query trace_events count on '{}': {e}",
                sqlite_path.display()
            )
        })?;
    let actual_distinct: i64 = conn
        .query_row(
            "SELECT COUNT(DISTINCT trace_id) FROM trace_events",
            [],
            |r| r.get(0),
        )
        .map_err(|e| {
            format!(
                "verify_run_artifacts_manifest failed: query distinct trace_id count on '{}': {e}",
                sqlite_path.display()
            )
        })?;
    if actual_rows != manifest.flight_recorder_sqlite.row_count {
        return Err(format!(
            "verify_run_artifacts_manifest failed: sqlite row count mismatch: expected={} actual={actual_rows}",
            manifest.flight_recorder_sqlite.row_count
        ));
    }
    if actual_distinct != manifest.flight_recorder_sqlite.distinct_traces {
        return Err(format!(
            "verify_run_artifacts_manifest failed: sqlite distinct trace count mismatch: expected={} actual={actual_distinct}",
            manifest.flight_recorder_sqlite.distinct_traces
        ));
    }

    // 5. Verify internal gap consistency
    if (!manifest.orderflow_journal.clean || !manifest.flush_errors.is_empty()) && !manifest.had_gap
    {
        return Err(
            "verify_run_artifacts_manifest failed: inconsistent hadGap=false despite unclean orderflow receipt or flushErrors"
                .to_string(),
        );
    }

    Ok(manifest)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::telemetry::FlightRecorderSqlite;
    use mev_contracts::{AsyncInputJournalWriter, InputJournalHeader};

    #[test]
    fn manifest_recognizes_input_journal_zst_without_legacy_orderflow_journal() {
        let dir = std::env::temp_dir().join(format!(
            "mev_manifest_input_journal_{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("mkdir");

        let contract = RunDirContract::from_run_dir(&dir);
        fs::write(&contract.live_log, "ok\n").expect("write live.log");
        let sqlite = FlightRecorderSqlite::open(&contract.flight_recorder_sqlite)
            .expect("open flight-recorder sqlite");
        sqlite.flush_and_checkpoint().expect("checkpoint");
        drop(sqlite);

        let header = InputJournalHeader::new(
            "run-input-journal-test",
            1,
            "deadbeef",
            "rel-sha",
            "cfg-hash",
            "ready-hash",
            1_798_500_000_000,
            &[],
            Vec::new(),
        );
        let writer =
            AsyncInputJournalWriter::open_default(&contract.input_journal, header).expect("open");
        writer.flush_and_close().expect("close");

        let manifest = build_run_artifacts_manifest(
            EntryMode::Live,
            "run-input-journal-test",
            1,
            1_798_500_001_000,
            &contract,
            false,
            false,
            false,
            &BTreeSet::new(),
            None,
            None,
            0,
            0,
            false,
            &[],
        )
        .expect("build manifest");
        assert!(
            manifest
                .required_artifacts
                .contains(&INPUT_JOURNAL_FILENAME.to_string()),
            "required_artifacts must include input-journal.zst: {:?}",
            manifest.required_artifacts
        );
        assert!(
            !manifest
                .required_artifacts
                .iter()
                .any(|a| a.starts_with("orderflow-journal")),
            "required_artifacts must not require deleted orderflow-journal files when unwritten: {:?}",
            manifest.required_artifacts
        );
        assert!(manifest.orderflow_journal.clean);
        assert!(!manifest.had_gap);

        write_run_artifacts_manifest(&dir, &manifest, "test-1").expect("write manifest");
        let verified = verify_run_artifacts_manifest(&dir).expect("verify manifest");
        assert_eq!(verified.run_id, "run-input-journal-test");

        // Fail-closed: corrupting input-journal.zst must fail verification.
        fs::write(&contract.input_journal, b"not-a-valid-zstd-journal").expect("corrupt");
        assert!(
            verify_run_artifacts_manifest(&dir).is_err(),
            "corrupted input-journal.zst must fail manifest verification"
        );

        let _ = fs::remove_dir_all(&dir);
    }
}
