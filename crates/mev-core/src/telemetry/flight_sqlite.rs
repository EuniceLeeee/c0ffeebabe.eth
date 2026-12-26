//! Embedded `rusqlite` `flight-recorder/index.sqlite` indexer + `.frbin` (`flate2` gzip) reader/writer.
//!
//! Aligned 1:1 with `package-b-dryrun/flight-recorder/index.sqlite` and `victim-flight-recorder.ts`:
//! - Exact `trace_events` table schema and 5 indexes (`idx_te_victim_tx`, `idx_te_target_block`,
//!   `idx_te_stall_code`, `idx_te_stream_seq`, `idx_te_trace_id`).
//! - Exact canonical `stage_name` (`S0_INGRESS..S11_POSTMORTEM`), `source_name` (`public-mempool`,
//!   `mev-blocker`, `servo`, `mev-share`, `bombora`, `titan-eu`, `state-stream`, `blockscan`), and
//!   `stall_name` (`StallCode::as_str()`).
//! - Readable directly by host Node v26 `node:sqlite` (`DatabaseSync` read-only mode) and `C08`
//!   (`abc-journal.ts::sqlite` + `traceCheck`).

#![forbid(unsafe_code)]

use std::collections::{BTreeMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use flate2::read::GzDecoder;
use flate2::write::GzEncoder;
use flate2::Compression;
use mev_contracts::SqlTraceEventRow;
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::flight_recorder::{
    decode_segment, encode_record, FlightEvent, SourceKind, StageId, StallCode, FLAG_PAYLOAD_JSON,
    FLAG_TERMINAL, FLIGHT_RECORDER_MAGIC, FLIGHT_RECORDER_VERSION,
};

/// Exact frozen `7C-v5` SQLite schema for `flight-recorder/index.sqlite` (matches `package-b-dryrun` 1:1).
pub const FLIGHT_RECORDER_SQLITE_SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS trace_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    trace_id INTEGER NOT NULL,
    timestamp_ns TEXT NOT NULL,
    elapsed_us INTEGER NOT NULL,
    target_block INTEGER NOT NULL,
    stage_id INTEGER NOT NULL,
    stage_name TEXT NOT NULL,
    source_kind INTEGER NOT NULL,
    source_name TEXT NOT NULL,
    stall_code INTEGER NOT NULL,
    stall_name TEXT NOT NULL,
    is_terminal INTEGER NOT NULL,
    victim_key TEXT NOT NULL,
    victim_tx_hash TEXT,
    stream_name TEXT,
    stream_seq INTEGER,
    outcome TEXT,
    gross_wei TEXT,
    net_wei TEXT,
    onchain_winner_tx TEXT,
    postmortem_verdict TEXT,
    payload_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_te_victim_tx ON trace_events(victim_tx_hash);
CREATE INDEX IF NOT EXISTS idx_te_target_block ON trace_events(target_block);
CREATE INDEX IF NOT EXISTS idx_te_stall_code ON trace_events(stall_code);
CREATE INDEX IF NOT EXISTS idx_te_stream_seq ON trace_events(stream_name, stream_seq);
CREATE INDEX IF NOT EXISTS idx_te_trace_id ON trace_events(trace_id);
"#;

/// Canonical `stage_name` matching `package-b-dryrun/flight-recorder/index.sqlite` & `victim-flight-recorder.ts`.
pub fn stage_name_by_id(stage_id: u8) -> String {
    match StageId::from_u8(stage_id) {
        Some(StageId::S0Ingress) => "S0_INGRESS".to_string(),
        Some(StageId::S1Admit) => "S1_ADMIT".to_string(),
        Some(StageId::S2Queue) => "S2_QUEUE".to_string(),
        Some(StageId::S3R1Victim) => "S3_R1_VICTIM".to_string(),
        Some(StageId::S4R2Probe) => "S4_R2_PROBE".to_string(),
        Some(StageId::S5Enum) => "S5_ENUM".to_string(),
        Some(StageId::S6R3aSize) => "S6_R3A_SIZE".to_string(),
        Some(StageId::S7EvGate) => "S7_EV_GATE".to_string(),
        Some(StageId::S8Preempt) => "S8_PREEMPT".to_string(),
        Some(StageId::S9SignWire) => "S9_SIGN_WIRE".to_string(),
        Some(StageId::S10BuilderStat) => "S10_BUILDER_STAT".to_string(),
        Some(StageId::S11Postmortem) => "S11_POSTMORTEM".to_string(),
        None => format!("STAGE_{stage_id}"),
    }
}

/// Canonical `source_name` matching `package-b-dryrun/flight-recorder/index.sqlite` & `victim-flight-recorder.ts`.
pub fn source_name_by_kind(source_kind: u8) -> String {
    match SourceKind::from_u8(source_kind) {
        Some(SourceKind::PublicMempool) => "public-mempool".to_string(),
        Some(SourceKind::MevBlocker) => "mev-blocker".to_string(),
        Some(SourceKind::Servo) => "servo".to_string(),
        Some(SourceKind::MevShare) => "mev-share".to_string(),
        Some(SourceKind::BomboraStateStream) => "bombora".to_string(),
        Some(SourceKind::TitanEuStateStream) => "titan-eu".to_string(),
        Some(SourceKind::OtherStateStream) => "state-stream".to_string(),
        Some(SourceKind::BlockScan) => "blockscan".to_string(),
        None => format!("source_{source_kind}"),
    }
}

/// Maps a stream/source name into canonical [`SourceKind`] matching TS `sourceKindFromName`.
pub fn source_kind_from_name(source: &str) -> SourceKind {
    let s = source.trim().to_ascii_lowercase();
    if s == "public-mempool" {
        SourceKind::PublicMempool
    } else if s == "mev-blocker" {
        SourceKind::MevBlocker
    } else if s == "servo" {
        SourceKind::Servo
    } else if s == "mev-share" {
        SourceKind::MevShare
    } else if s.starts_with("bombora") {
        SourceKind::BomboraStateStream
    } else if s.starts_with("titan") {
        SourceKind::TitanEuStateStream
    } else if s.contains("state-stream") || s.contains("public-atomic") {
        SourceKind::OtherStateStream
    } else {
        SourceKind::BlockScan
    }
}

/// Canonical `stall_name` matching `StallCode::as_str()` & `victim-flight-recorder.ts`.
pub fn stall_name_by_code(code: u16) -> String {
    match StallCode::from_u16(code) {
        Some(sc) => sc.as_str().to_string(),
        None => format!("STALL_{code}"),
    }
}

/// Gzip-compresses bytes (`zlib.gzipSync` parity for flight-recorder & gap-report archives).
pub fn gzip_compress(bytes: &[u8]) -> Result<Vec<u8>, String> {
    let mut enc = GzEncoder::new(Vec::new(), Compression::default());
    enc.write_all(bytes)
        .map_err(|e| format!("gzip write failed: {e}"))?;
    enc.finish().map_err(|e| format!("gzip finish failed: {e}"))
}

/// Gzip-decompresses bytes (`zlib.gunzipSync` parity).
pub fn gzip_decompress(bytes: &[u8]) -> Result<Vec<u8>, String> {
    let mut dec = GzDecoder::new(bytes);
    let mut out = Vec::new();
    dec.read_to_end(&mut out)
        .map_err(|e| format!("gunzip failed: {e}"))?;
    Ok(out)
}

#[cfg(unix)]
fn set_file_mode(path: &Path, mode: u32) {
    use std::os::unix::fs::PermissionsExt;
    let _ = fs::set_permissions(path, fs::Permissions::from_mode(mode));
}

#[cfg(not(unix))]
fn set_file_mode(_path: &Path, _mode: u32) {}

#[cfg(unix)]
fn open_create_0600(path: &Path) -> std::io::Result<File> {
    use std::os::unix::fs::OpenOptionsExt;
    OpenOptions::new()
        .create(true)
        .truncate(true)
        .write(true)
        .mode(0o600)
        .open(path)
}

#[cfg(not(unix))]
fn open_create_0600(path: &Path) -> std::io::Result<File> {
    OpenOptions::new()
        .create(true)
        .truncate(true)
        .write(true)
        .open(path)
}

/// Encodes an `MFR1` binary segment buffer (16-byte header + CRC32-protected `FlightEvent` records).
pub fn encode_frbin_segment_bytes(events: &[FlightEvent], created_at_ns: u64) -> Vec<u8> {
    let mut out = Vec::with_capacity(16 + events.len() * 96);
    out.extend_from_slice(FLIGHT_RECORDER_MAGIC);
    out.extend_from_slice(&FLIGHT_RECORDER_VERSION.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out.extend_from_slice(&created_at_ns.to_le_bytes());
    let mut scratch = Vec::with_capacity(256);
    for ev in events {
        encode_record(ev, &mut scratch);
        out.extend_from_slice(&scratch);
    }
    out
}

/// Writes a `.frbin` or `.frbin.gz` (`flate2` gzip) segment file with `0600` permissions.
pub fn write_frbin_segment(
    path: &Path,
    events: &[FlightEvent],
    created_at_ns: u64,
    gzip: bool,
) -> Result<usize, String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("create frbin parent dir {}: {e}", parent.display()))?;
        set_file_mode(parent, 0o700);
    }
    let raw = encode_frbin_segment_bytes(events, created_at_ns);
    let use_gzip = gzip
        || path
            .file_name()
            .and_then(|s| s.to_str())
            .map(|n| n.ends_with(".gz"))
            .unwrap_or(false);
    let data = if use_gzip { gzip_compress(&raw)? } else { raw };
    let mut file = open_create_0600(path)
        .map_err(|e| format!("open frbin segment {}: {e}", path.display()))?;
    file.write_all(&data)
        .and_then(|_| file.sync_data())
        .map_err(|e| format!("write frbin segment {}: {e}", path.display()))?;
    set_file_mode(path, 0o600);
    Ok(data.len())
}

/// Reads and decodes a `.frbin` or `.frbin.gz` (`flate2` gzip) segment file.
pub fn read_frbin_segment(path: &Path) -> Result<Vec<FlightEvent>, String> {
    let raw = fs::read(path).map_err(|e| format!("read frbin segment {}: {e}", path.display()))?;
    let is_gzip = raw.len() >= 2 && raw[0] == 0x1f && raw[1] == 0x8b;
    let buf = if is_gzip { gzip_decompress(&raw)? } else { raw };
    decode_segment(&buf)
}

/// Lists all `traces-NNNNNN.frbin` / `.frbin.gz` segments in `dir` sorted by numeric index.
pub fn list_frbin_segments(dir: &Path) -> Result<Vec<PathBuf>, String> {
    if !dir.exists() {
        return Ok(Vec::new());
    }
    let mut by_idx: BTreeMap<u32, PathBuf> = BTreeMap::new();
    let entries = fs::read_dir(dir)
        .map_err(|e| format!("read flight-recorder dir {}: {e}", dir.display()))?;
    for entry in entries.flatten() {
        let name = entry.file_name();
        let s = name.to_string_lossy();
        let parsed = s
            .strip_prefix("traces-")
            .and_then(|r| {
                r.strip_suffix(".frbin.gz")
                    .map(|d| (d, true))
                    .or_else(|| r.strip_suffix(".frbin").map(|d| (d, false)))
            });
        if let Some((digits, is_gz)) = parsed {
            if let Ok(idx) = digits.parse::<u32>() {
                // Prefer uncompressed `.frbin` when both exist for the same segment index.
                if !by_idx.contains_key(&idx) || !is_gz {
                    by_idx.insert(idx, entry.path());
                }
            }
        }
    }
    Ok(by_idx.into_values().collect())
}

/// Archival gzip-compression of uncompressed `traces-*.frbin` segments -> `traces-*.frbin.gz` (`0600`).
pub fn compress_frbin_segments_gzip(dir: &Path) -> Result<(usize, u64), String> {
    if !dir.exists() {
        return Ok((0, 0));
    }
    let mut compressed = 0usize;
    let mut saved_bytes = 0u64;
    let entries = fs::read_dir(dir)
        .map_err(|e| format!("read flight-recorder dir {}: {e}", dir.display()))?;
    let mut targets: Vec<PathBuf> = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name();
        let s = name.to_string_lossy();
        if s.starts_with("traces-") && s.ends_with(".frbin") {
            targets.push(entry.path());
        }
    }
    targets.sort();
    for src in targets {
        let raw = fs::read(&src).map_err(|e| format!("read {}: {e}", src.display()))?;
        let gz = gzip_compress(&raw)?;
        let dst = PathBuf::from(format!("{}.gz", src.display()));
        let mut f = open_create_0600(&dst)
            .map_err(|e| format!("create {}: {e}", dst.display()))?;
        f.write_all(&gz)
            .and_then(|_| f.sync_data())
            .map_err(|e| format!("write {}: {e}", dst.display()))?;
        set_file_mode(&dst, 0o600);
        fs::remove_file(&src).map_err(|e| format!("remove {}: {e}", src.display()))?;
        compressed += 1;
        saved_bytes = saved_bytes.saturating_add((raw.len() as u64).saturating_sub(gz.len() as u64));
    }
    Ok((compressed, saved_bytes))
}

/// Converts a decoded `MFR1` [`FlightEvent`] into a [`SqlTraceEventRow`] matching TS
/// `buildFlightRecorderSqliteIndex` field extraction 1:1.
pub fn flight_event_to_sql_row(ev: &FlightEvent) -> SqlTraceEventRow {
    let victim_key = format!("0x{}", hex::encode(ev.victim_key_prefix));
    let mut victim_tx_hash = None;
    let mut stream_name = None;
    let mut stream_seq = None;
    let mut outcome = None;
    let mut gross_wei = None;
    let mut net_wei = None;
    let mut onchain_winner_tx = None;
    let mut postmortem_verdict = None;
    let mut payload_json = None;

    if (ev.flags & FLAG_PAYLOAD_JSON) != 0 && !ev.payload.is_empty() {
        if let Ok(Value::Object(map)) = serde_json::from_slice::<Value>(&ev.payload) {
            victim_tx_hash = map
                .get("victimTxHash")
                .and_then(Value::as_str)
                .map(str::to_string);
            stream_name = map
                .get("streamName")
                .and_then(Value::as_str)
                .map(str::to_string);
            stream_seq = map.get("seq").and_then(Value::as_i64);
            outcome = map
                .get("outcome")
                .and_then(Value::as_str)
                .map(str::to_string);
            let wave = map.get("winningWave").and_then(Value::as_object);
            let diag = map.get("diagnostics").and_then(Value::as_object);
            gross_wei = wave
                .and_then(|w| w.get("grossProfitWei"))
                .and_then(Value::as_str)
                .or_else(|| map.get("grossProfitWei").and_then(Value::as_str))
                .or_else(|| {
                    diag.and_then(|d| d.get("bestGrossWeth"))
                        .and_then(Value::as_str)
                })
                .map(str::to_string);
            net_wei = wave
                .and_then(|w| w.get("expectedNetProfitWei"))
                .and_then(Value::as_str)
                .or_else(|| map.get("expectedNetProfitWei").and_then(Value::as_str))
                .map(str::to_string);
            onchain_winner_tx = map
                .get("onchainWinnerTx")
                .and_then(Value::as_str)
                .map(str::to_string);
            postmortem_verdict = map
                .get("postmortemVerdict")
                .and_then(Value::as_str)
                .map(str::to_string);
            payload_json = serde_json::to_string(&Value::Object(map)).ok();
        }
    }

    SqlTraceEventRow {
        trace_id: i64::try_from(ev.trace_id).unwrap_or(i64::MAX),
        timestamp_ns: ev.timestamp_ns.to_string(),
        elapsed_us: i64::from(ev.elapsed_us),
        target_block: i64::try_from(ev.target_block).unwrap_or(i64::MAX),
        stage_id: i64::from(ev.stage_id),
        stage_name: stage_name_by_id(ev.stage_id),
        source_kind: i64::from(ev.source_kind),
        source_name: source_name_by_kind(ev.source_kind),
        stall_code: i64::from(ev.stall_code),
        stall_name: stall_name_by_code(ev.stall_code),
        is_terminal: i64::from((ev.flags & FLAG_TERMINAL) != 0),
        victim_key,
        victim_tx_hash,
        stream_name,
        stream_seq,
        outcome,
        gross_wei,
        net_wei,
        onchain_winner_tx,
        postmortem_verdict,
        payload_json,
    }
}

/// Builds an `L08` `state_stream_priced_addresses` `SqlTraceEventRow` verified by `abc-journal.ts::traceCheck`.
#[allow(clippy::too_many_arguments)]
pub fn make_state_stream_priced_addresses_row(
    trace_id: i64,
    stream_name: &str,
    connection_epoch: u64,
    seq: u64,
    target_block: u64,
    received_at_ms: u64,
    priced_addresses: &[String],
) -> Result<SqlTraceEventRow, String> {
    let source_kind = source_kind_from_name(stream_name) as u8;
    let normalized: Vec<String> = priced_addresses
        .iter()
        .map(|a| a.trim().to_ascii_lowercase())
        .collect();
    let payload = serde_json::json!({
        "event": "state_stream_priced_addresses",
        "streamName": stream_name,
        "connectionEpoch": connection_epoch,
        "seq": seq,
        "targetBlock": target_block,
        "receivedAtMs": received_at_ms,
        "pricedAddresses": normalized,
    });
    let payload_str = serde_json::to_string(&payload)
        .map_err(|e| format!("serialize priced_addresses payload failed: {e}"))?;
    let key_prefix = crate::flight_recorder::encode_victim_key_prefix(&format!("{stream_name}:{seq}"));
    Ok(SqlTraceEventRow {
        trace_id,
        timestamp_ns: format!("{received_at_ms}000000"),
        elapsed_us: 0,
        target_block: i64::try_from(target_block).unwrap_or(i64::MAX),
        stage_id: i64::from(StageId::S0Ingress as u8),
        stage_name: stage_name_by_id(StageId::S0Ingress as u8),
        source_kind: i64::from(source_kind),
        source_name: source_name_by_kind(source_kind),
        stall_code: i64::from(StallCode::Ok as u16),
        stall_name: stall_name_by_code(StallCode::Ok as u16),
        is_terminal: 0,
        victim_key: format!("0x{}", hex::encode(key_prefix)),
        victim_tx_hash: None,
        stream_name: Some(stream_name.to_string()),
        stream_seq: Some(i64::try_from(seq).unwrap_or(i64::MAX)),
        outcome: None,
        gross_wei: None,
        net_wei: None,
        onchain_winner_tx: None,
        postmortem_verdict: None,
        payload_json: Some(payload_str),
    })
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FlightRecorderIndexSummary {
    pub db_path: String,
    pub indexed_events: u64,
    pub distinct_traces: u64,
    pub stall_counts: BTreeMap<String, u64>,
}

/// Embedded `rusqlite` writer replacing Node 26 `node:sqlite` for `flight-recorder/index.sqlite`.
pub struct FlightRecorderSqlite {
    db_path: PathBuf,
    conn: Mutex<Connection>,
}

impl FlightRecorderSqlite {
    /// Opens (or creates) `flight-recorder/index.sqlite` and initializes the exact `7C-v5` schema.
    pub fn open(sqlite_path: &Path) -> Result<Self, String> {
        if let Some(parent) = sqlite_path.parent() {
            fs::create_dir_all(parent).map_err(|e| {
                format!(
                    "failed to create flight-recorder dir {}: {e}",
                    parent.display()
                )
            })?;
            set_file_mode(parent, 0o700);
        }
        let conn = Connection::open(sqlite_path)
            .map_err(|e| format!("failed to open sqlite {}: {e}", sqlite_path.display()))?;
        conn.execute_batch("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;")
            .map_err(|e| format!("sqlite pragma failed: {e}"))?;
        conn.execute_batch(FLIGHT_RECORDER_SQLITE_SCHEMA)
            .map_err(|e| format!("sqlite schema init failed: {e}"))?;
        set_file_mode(sqlite_path, 0o600);
        Ok(Self {
            db_path: sqlite_path.to_path_buf(),
            conn: Mutex::new(conn),
        })
    }

    pub fn db_path(&self) -> &Path {
        &self.db_path
    }

    pub fn insert_event(&self, row: &SqlTraceEventRow) -> Result<(), String> {
        let conn = self.conn.lock().unwrap_or_else(|e| e.into_inner());
        conn.execute(
            "INSERT INTO trace_events (
                trace_id, timestamp_ns, elapsed_us, target_block, stage_id, stage_name,
                source_kind, source_name, stall_code, stall_name, is_terminal, victim_key,
                victim_tx_hash, stream_name, stream_seq, outcome, gross_wei, net_wei,
                onchain_winner_tx, postmortem_verdict, payload_json
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21)",
            params![
                row.trace_id,
                row.timestamp_ns,
                row.elapsed_us,
                row.target_block,
                row.stage_id,
                row.stage_name,
                row.source_kind,
                row.source_name,
                row.stall_code,
                row.stall_name,
                row.is_terminal,
                row.victim_key,
                row.victim_tx_hash,
                row.stream_name,
                row.stream_seq,
                row.outcome,
                row.gross_wei,
                row.net_wei,
                row.onchain_winner_tx,
                row.postmortem_verdict,
                row.payload_json,
            ],
        )
        .map_err(|e| format!("sqlite insert trace_events failed: {e}"))?;
        Ok(())
    }

    /// Inserts a batch of `SqlTraceEventRow`s inside a single SQLite transaction.
    pub fn insert_events_batch(&self, rows: &[SqlTraceEventRow]) -> Result<usize, String> {
        if rows.is_empty() {
            return Ok(0);
        }
        let mut conn = self.conn.lock().unwrap_or_else(|e| e.into_inner());
        let tx = conn
            .transaction()
            .map_err(|e| format!("sqlite begin tx failed: {e}"))?;
        {
            let mut stmt = tx
                .prepare_cached(
                    "INSERT INTO trace_events (
                        trace_id, timestamp_ns, elapsed_us, target_block, stage_id, stage_name,
                        source_kind, source_name, stall_code, stall_name, is_terminal, victim_key,
                        victim_tx_hash, stream_name, stream_seq, outcome, gross_wei, net_wei,
                        onchain_winner_tx, postmortem_verdict, payload_json
                    ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21)",
                )
                .map_err(|e| format!("sqlite prepare insert failed: {e}"))?;
            for row in rows {
                stmt.execute(params![
                    row.trace_id,
                    row.timestamp_ns,
                    row.elapsed_us,
                    row.target_block,
                    row.stage_id,
                    row.stage_name,
                    row.source_kind,
                    row.source_name,
                    row.stall_code,
                    row.stall_name,
                    row.is_terminal,
                    row.victim_key,
                    row.victim_tx_hash,
                    row.stream_name,
                    row.stream_seq,
                    row.outcome,
                    row.gross_wei,
                    row.net_wei,
                    row.onchain_winner_tx,
                    row.postmortem_verdict,
                    row.payload_json,
                ])
                .map_err(|e| format!("sqlite batch insert failed: {e}"))?;
            }
        }
        tx.commit()
            .map_err(|e| format!("sqlite commit batch failed: {e}"))?;
        Ok(rows.len())
    }

    /// Rebuilds `index.sqlite` from all `traces-*.frbin` / `traces-*.frbin.gz` segments in `flight_recorder_dir`.
    pub fn rebuild_from_frbin_dir(flight_recorder_dir: &Path) -> Result<FlightRecorderIndexSummary, String> {
        let db_path = flight_recorder_dir.join("index.sqlite");
        let sqlite = Self::open(&db_path)?;
        let segs = list_frbin_segments(flight_recorder_dir)?;
        {
            let conn = sqlite.conn.lock().unwrap_or_else(|e| e.into_inner());
            conn.execute("DELETE FROM trace_events", [])
                .map_err(|e| format!("sqlite clear trace_events failed: {e}"))?;
        }
        let mut distinct: HashSet<i64> = HashSet::new();
        let mut stall_counts: BTreeMap<String, u64> = BTreeMap::new();
        let mut indexed_events = 0u64;
        for seg_path in segs {
            let events = read_frbin_segment(&seg_path)?;
            let mut rows = Vec::with_capacity(events.len());
            for ev in &events {
                let row = flight_event_to_sql_row(ev);
                distinct.insert(row.trace_id);
                if row.is_terminal != 0 {
                    *stall_counts.entry(row.stall_name.clone()).or_insert(0) += 1;
                }
                rows.push(row);
            }
            indexed_events = indexed_events.saturating_add(sqlite.insert_events_batch(&rows)? as u64);
        }
        sqlite.flush_and_checkpoint()?;
        set_file_mode(&db_path, 0o600);
        Ok(FlightRecorderIndexSummary {
            db_path: db_path.display().to_string(),
            indexed_events,
            distinct_traces: distinct.len() as u64,
            stall_counts,
        })
    }

    pub fn count_events(&self) -> Result<i64, String> {
        let conn = self.conn.lock().unwrap_or_else(|e| e.into_inner());
        conn.query_row("SELECT COUNT(*) FROM trace_events", [], |r| r.get(0))
            .map_err(|e| format!("sqlite count failed: {e}"))
    }

    pub fn count_distinct_traces(&self) -> Result<i64, String> {
        let conn = self.conn.lock().unwrap_or_else(|e| e.into_inner());
        conn.query_row("SELECT COUNT(DISTINCT trace_id) FROM trace_events", [], |r| {
            r.get(0)
        })
        .map_err(|e| format!("sqlite distinct trace_id count failed: {e}"))
    }

    pub fn query_stall_summary(&self) -> Result<FlightRecorderStallMetrics, String> {
        let conn = self.conn.lock().unwrap_or_else(|e| e.into_inner());
        const EXCLUDE_L08_CLAUSE: &str =
            "(payload_json IS NULL OR payload_json NOT LIKE '%\"event\":\"state_stream_priced_addresses\"%')";

        let total_traces: i64 = conn
            .query_row(
                &format!(
                    "SELECT COUNT(DISTINCT trace_id) FROM trace_events WHERE {EXCLUDE_L08_CLAUSE}"
                ),
                [],
                |r| r.get(0),
            )
            .map_err(|e| format!("query total_traces failed: {e}"))?;
        let submitted_count: i64 = conn
            .query_row(
                &format!(
                    "SELECT COUNT(DISTINCT trace_id) FROM trace_events WHERE stage_id = 9 AND {EXCLUDE_L08_CLAUSE}"
                ),
                [],
                |r| r.get(0),
            )
            .map_err(|e| format!("query submitted_count failed: {e}"))?;

        let mut by_source: BTreeMap<String, u64> = BTreeMap::new();
        {
            let mut stmt = conn
                .prepare(&format!(
                    "SELECT source_name, COUNT(*) FROM trace_events WHERE {EXCLUDE_L08_CLAUSE} GROUP BY source_name"
                ))
                .map_err(|e| format!("prepare by_source failed: {e}"))?;
            let rows = stmt
                .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))
                .map_err(|e| format!("query by_source failed: {e}"))?;
            for item in rows {
                let (name, cnt) = item.map_err(|e| format!("read by_source row failed: {e}"))?;
                by_source.insert(name, cnt.max(0) as u64);
            }
        }

        let mut by_stage: BTreeMap<String, u64> = BTreeMap::new();
        {
            let mut stmt = conn
                .prepare(&format!(
                    "SELECT stage_name, COUNT(*) FROM trace_events WHERE {EXCLUDE_L08_CLAUSE} GROUP BY stage_name"
                ))
                .map_err(|e| format!("prepare by_stage failed: {e}"))?;
            let rows = stmt
                .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))
                .map_err(|e| format!("query by_stage failed: {e}"))?;
            for item in rows {
                let (name, cnt) = item.map_err(|e| format!("read by_stage row failed: {e}"))?;
                by_stage.insert(name, cnt.max(0) as u64);
            }
        }

        let mut by_stall: BTreeMap<String, u64> = BTreeMap::new();
        {
            let mut stmt = conn
                .prepare(&format!(
                    "SELECT stall_name, COUNT(*) FROM trace_events WHERE is_terminal = 1 AND {EXCLUDE_L08_CLAUSE} GROUP BY stall_name"
                ))
                .map_err(|e| format!("prepare by_stall failed: {e}"))?;
            let rows = stmt
                .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))
                .map_err(|e| format!("query by_stall failed: {e}"))?;
            for item in rows {
                let (name, cnt) = item.map_err(|e| format!("read by_stall row failed: {e}"))?;
                by_stall.insert(name, cnt.max(0) as u64);
            }
        }

        let mut ss_elapsed_ms: Vec<f64> = Vec::new();
        let mut br_elapsed_ms: Vec<f64> = Vec::new();
        {
            let mut stmt = conn
                .prepare(&format!(
                    "SELECT source_name, elapsed_us FROM trace_events WHERE elapsed_us > 0 AND {EXCLUDE_L08_CLAUSE} ORDER BY elapsed_us ASC"
                ))
                .map_err(|e| format!("prepare elapsed_us failed: {e}"))?;
            let rows = stmt
                .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))
                .map_err(|e| format!("query elapsed_us failed: {e}"))?;
            for item in rows {
                let (src_name, us) = item.map_err(|e| format!("read elapsed_us row failed: {e}"))?;
                let ms = (us as f64) / 1000.0;
                if matches!(src_name.as_str(), "bombora" | "titan-eu" | "state-stream") {
                    ss_elapsed_ms.push(ms);
                } else {
                    br_elapsed_ms.push(ms);
                }
            }
        }

        let pushed_blocks: i64 = conn
            .query_row(
                "SELECT COUNT(DISTINCT target_block) FROM trace_events WHERE payload_json LIKE '%state_stream_priced_addresses%'",
                [],
                |r| r.get(0),
            )
            .map_err(|e| format!("query pushed_blocks failed: {e}"))?;

        let latency_ms = FlightRecorderLatencyMs::from_sorted_streams(&ss_elapsed_ms, &br_elapsed_ms);
        Ok(FlightRecorderStallMetrics {
            total_traces: total_traces.max(0) as u64,
            submitted_count: submitted_count.max(0) as u64,
            pushed_blocks_covered: pushed_blocks.max(0) as u64,
            by_source,
            by_stage,
            by_stall,
            latency_ms,
        })
    }

    /// Checkpoints WAL into the main database file during Stage 6.5.4 Step 4 shutdown.
    pub fn flush_and_checkpoint(&self) -> Result<(), String> {
        let conn = self.conn.lock().unwrap_or_else(|e| e.into_inner());
        conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);")
            .map_err(|e| format!("sqlite wal_checkpoint failed: {e}"))?;
        set_file_mode(&self.db_path, 0o600);
        Ok(())
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LatencyQuantilesMs {
    pub p50: f64,
    pub p90: f64,
    pub p99: f64,
    pub max: f64,
}

impl LatencyQuantilesMs {
    pub fn from_sorted(sorted: &[f64]) -> Self {
        if sorted.is_empty() {
            return Self::default();
        }
        let pick = |p: f64| -> f64 {
            let idx = ((sorted.len() as f64) * p).ceil() as usize;
            let clamped = idx.saturating_sub(1).min(sorted.len() - 1);
            (sorted[clamped] * 100.0).round() / 100.0
        };
        Self {
            p50: pick(0.50),
            p90: pick(0.90),
            p99: pick(0.99),
            max: pick(1.00),
        }
    }
}

/// Stage 0 `gap-report-v2.json` `flightRecorderStalls.latencyMs` schema
/// (`stateStreamP50`, `stateStreamP90`, `backrunP50`, `backrunP90`).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FlightRecorderLatencyMs {
    pub state_stream_p50: Option<f64>,
    pub state_stream_p90: Option<f64>,
    pub backrun_p50: Option<f64>,
    pub backrun_p90: Option<f64>,
}

impl FlightRecorderLatencyMs {
    fn percentile_ms(sorted: &[f64], p: f64) -> Option<f64> {
        if sorted.is_empty() {
            return None;
        }
        let idx = ((sorted.len() as f64) * p).ceil() as usize;
        let clamped = idx.saturating_sub(1).min(sorted.len() - 1);
        Some((sorted[clamped] * 100.0).round() / 100.0)
    }

    pub fn from_sorted_streams(state_stream_sorted: &[f64], backrun_sorted: &[f64]) -> Self {
        Self {
            state_stream_p50: Self::percentile_ms(state_stream_sorted, 0.50),
            state_stream_p90: Self::percentile_ms(state_stream_sorted, 0.90),
            backrun_p50: Self::percentile_ms(backrun_sorted, 0.50),
            backrun_p90: Self::percentile_ms(backrun_sorted, 0.90),
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FlightRecorderStallMetrics {
    pub total_traces: u64,
    pub submitted_count: u64,
    #[serde(skip_serializing, default)]
    pub pushed_blocks_covered: u64,
    pub by_source: BTreeMap<String, u64>,
    pub by_stage: BTreeMap<String, u64>,
    pub by_stall: BTreeMap<String, u64>,
    pub latency_ms: FlightRecorderLatencyMs,
}
