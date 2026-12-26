//! Unified `TelemetryAndJournal` implementation backed by `rusqlite` (`flight-recorder/index.sqlite`),
//! matching the frozen `7C-v5` `trace_events` schema & 5 indexes, and enforcing the Stage 6.5.4
//! `RunDirContract` + 5-step ordered `SIGTERM` shutdown sequence.

#![forbid(unsafe_code)]

use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::path::Path;
use std::sync::Mutex;

use chrono::{DateTime, SecondsFormat};
use flate2::read::GzDecoder;
use flate2::write::GzEncoder;
use flate2::Compression;
use indexmap::IndexMap;
use mev_contracts::{
    BlockTimingRecord, RunDirContract, ShutdownPhase, SqlTraceEventRow, TelemetryAndJournal,
    WaveDisposition,
};
use regex::Regex;
use rusqlite::{params, Connection};
use sha2::{Digest, Sha256};
use uuid::Uuid;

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

/// Generates a new v4 run correlation UUID (`crypto.randomUUID()` parity).
pub fn new_run_uuid() -> String {
    Uuid::new_v4().to_string()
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

/// Extracts insertion-ordered `key=value` tokens from a canonical `[searcher/state-stream]` log line.
pub fn parse_state_stream_log_kv(line: &str) -> IndexMap<String, String> {
    let mut map = IndexMap::new();
    if let Ok(re) = Regex::new(r"(\w+)=([^\s]+)") {
        for cap in re.captures_iter(line) {
            if let (Some(k), Some(v)) = (cap.get(1), cap.get(2)) {
                map.insert(k.as_str().to_string(), v.as_str().to_string());
            }
        }
    }
    map
}

/// Exact frozen `7C-v5` SQLite schema for `flight-recorder/index.sqlite`.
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

/// Embedded `rusqlite` writer replacing Node 26 `node:sqlite` for `flight-recorder/index.sqlite`.
pub struct FlightRecorderSqlite {
    conn: Mutex<Connection>,
}

impl FlightRecorderSqlite {
    /// Opens (or creates) `flight-recorder/index.sqlite` and initializes the exact `7C-v5` schema.
    pub fn open(sqlite_path: &Path) -> Result<Self, String> {
        if let Some(parent) = sqlite_path.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("failed to create flight-recorder dir {}: {e}", parent.display()))?;
        }
        let conn = Connection::open(sqlite_path)
            .map_err(|e| format!("failed to open sqlite {}: {e}", sqlite_path.display()))?;
        conn.execute_batch(
            "PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;",
        )
        .map_err(|e| format!("sqlite pragma failed: {e}"))?;
        conn.execute_batch(FLIGHT_RECORDER_SQLITE_SCHEMA)
            .map_err(|e| format!("sqlite schema init failed: {e}"))?;
        Ok(Self {
            conn: Mutex::new(conn),
        })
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

    pub fn count_events(&self) -> Result<i64, String> {
        let conn = self.conn.lock().unwrap_or_else(|e| e.into_inner());
        conn.query_row("SELECT COUNT(*) FROM trace_events", [], |r| r.get(0))
            .map_err(|e| format!("sqlite count failed: {e}"))
    }

    /// Checkpoints WAL into the main database file during Stage 6.5.4 Step 4 shutdown.
    pub fn flush_and_checkpoint(&self) -> Result<(), String> {
        let conn = self.conn.lock().unwrap_or_else(|e| e.into_inner());
        conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);")
            .map_err(|e| format!("sqlite wal_checkpoint failed: {e}"))
    }
}

/// Unified `live | replay | accept` telemetry sink owning `live.log`, `index.sqlite`,
/// and the 5-step Stage 6.5.4 `SIGTERM` shutdown sequence.
pub struct UnifiedTelemetrySink {
    contract: RunDirContract,
    live_log_file: Mutex<fs::File>,
    sqlite: FlightRecorderSqlite,
    dispositions: Mutex<Vec<WaveDisposition>>,
}

impl UnifiedTelemetrySink {
    pub fn open(contract: RunDirContract) -> Result<Self, String> {
        fs::create_dir_all(&contract.run_dir).map_err(|e| {
            format!(
                "failed to create run_dir {}: {e}",
                contract.run_dir.display()
            )
        })?;
        let live_log_file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&contract.live_log)
            .map_err(|e| format!("failed to open {}: {e}", contract.live_log.display()))?;
        let sqlite = FlightRecorderSqlite::open(&contract.flight_recorder_sqlite)?;
        Ok(Self {
            contract,
            live_log_file: Mutex::new(live_log_file),
            sqlite,
            dispositions: Mutex::new(Vec::new()),
        })
    }

    pub fn sqlite(&self) -> &FlightRecorderSqlite {
        &self.sqlite
    }

    pub fn recorded_dispositions(&self) -> Vec<WaveDisposition> {
        self.dispositions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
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
        let json = serde_json::to_string(timing)
            .map_err(|e| format!("serialize BlockTimingRecord failed: {e}"))?;
        self.emit_live_log_line(&format!("[searcher/block-timing] {json}"))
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
        let mut completed = Vec::with_capacity(5);
        // Step 1: StopIngress (caller stops feeds before invoking ordered shutdown)
        completed.push(ShutdownPhase::StopIngress);
        // Step 2: DrainInFlightFrames
        {
            let mut f = self.live_log_file.lock().unwrap_or_else(|e| e.into_inner());
            f.flush().map_err(|e| format!("flush live.log failed: {e}"))?;
        }
        completed.push(ShutdownPhase::DrainInFlightFrames);
        // Step 3: FlushJournalsAndCloseReceipts
        let receipt = serde_json::json!({
            "schema": "orderflow-journal-close-receipt/v1",
            "clean": !had_gap,
        });
        fs::write(
            &self.contract.orderflow_journal_close_receipt,
            serde_json::to_string_pretty(&receipt)
                .map_err(|e| format!("serialize close receipt failed: {e}"))?,
        )
        .map_err(|e| format!("write orderflow-journal-close-receipt.json failed: {e}"))?;
        completed.push(ShutdownPhase::FlushJournalsAndCloseReceipts);
        // Step 4: CommitFlightRecorderSqlite
        self.sqlite.flush_and_checkpoint()?;
        completed.push(ShutdownPhase::CommitFlightRecorderSqlite);
        // Step 5: CleanExit
        completed.push(ShutdownPhase::CleanExit);
        Ok(completed)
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
            stage_name: "S0_FRAME_START".into(),
            source_kind: 1,
            source_name: "state_stream".into(),
            stall_code: 0,
            stall_name: "NONE".into(),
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
