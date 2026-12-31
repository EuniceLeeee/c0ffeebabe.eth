//! Non-blocking `CheckpointAuditSink` writing architecture-independent `CP-1..CP-5`
//! records (`cp-audit-v1`) to `<run_dir>/checkpoints.jsonl`.
//!
//! Hard invariants:
//! - `#![forbid(unsafe_code)]`
//! - Bounded `std::sync::mpsc::sync_channel` (`8,192` capacity) + dedicated background writer thread
//! - Strictly `try_send` on caller thread -> **0 blocking on hot paths**
//! - Atomic `emitted_count` & `dropped_count` metrics
//! - Clean `flush()` + idempotent `shutdown()` on `Drop`
//! - Zero `SystemTime::now()` calls, zero runtime `.unwrap()` / `.expect()`

#![forbid(unsafe_code)]

use std::fs::{self, OpenOptions};
use std::io::{BufWriter, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex, RwLock};
use std::thread::{self, JoinHandle};
use std::time::Duration;

use mev_contracts::{
    CheckpointAuditEmitter, CheckpointEmitCallback, CheckpointKind, CheckpointRecordV1,
    CheckpointRunMode, CheckpointSource, CHECKPOINTS_JSONL_FILENAME,
    CHECKPOINT_AUDIT_SCHEMA_VERSION,
};

use super::artifacts::assert_not_harness_owned;
use super::live_log::scrub_log_secrets;

/// Default bounded channel capacity for non-blocking hot-path checkpoint emission.
pub const CHECKPOINT_SINK_CHANNEL_CAPACITY: usize = 8_192;

const CHECKPOINT_BATCH_FLUSH_LINES: usize = 64;
const CHECKPOINT_FLUSH_INTERVAL: Duration = Duration::from_millis(100);
const CHECKPOINT_BUF_WRITER_BYTES: usize = 64 * 1024;

#[cfg(unix)]
fn set_dir_0700(path: &Path) {
    use std::os::unix::fs::PermissionsExt;
    let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o700));
}

#[cfg(not(unix))]
fn set_dir_0700(_path: &Path) {}

#[cfg(unix)]
fn open_checkpoints_jsonl_0600(path: &Path) -> std::io::Result<fs::File> {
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
fn open_checkpoints_jsonl_0600(path: &Path) -> std::io::Result<fs::File> {
    OpenOptions::new().create(true).append(true).open(path)
}

fn sanitize_git_sha(raw: &str) -> String {
    let clean = scrub_log_secrets(raw.trim()).replace(char::is_whitespace, "_");
    if clean.is_empty() {
        "unknown".to_string()
    } else {
        clean
    }
}

fn normalize_record_for_write(rec: &mut CheckpointRecordV1, default_sha: &RwLock<String>) {
    if rec.schema_version.trim().is_empty() {
        rec.schema_version = CHECKPOINT_AUDIT_SCHEMA_VERSION.to_string();
    }
    let sha_trimmed = rec.binary_git_sha.trim();
    if sha_trimmed.is_empty() || sha_trimmed.eq_ignore_ascii_case("unknown") {
        let stored = default_sha
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        if !stored.is_empty() {
            rec.binary_git_sha = stored;
        } else if sha_trimmed.is_empty() {
            rec.binary_git_sha = "unknown".to_string();
        }
    }
    if let Some(ms) = rec.enum_ms {
        if !ms.is_finite() {
            rec.enum_ms = None;
        }
    }
    if let Some(ref mut reason) = rec.drop_reason {
        *reason = scrub_log_secrets(reason);
    }
    if let Some(ref mut reason) = rec.fail_or_revert_reason {
        *reason = scrub_log_secrets(reason);
    }
    if let Some(ref mut err) = rec.builder_error {
        *err = scrub_log_secrets(err);
    }
    if let Some(ref mut cd) = rec.calldata_hex {
        let trimmed = cd.trim();
        let valid = (trimmed.starts_with("0x") || trimmed.starts_with("0X"))
            && trimmed.len() > 2
            && trimmed[2..].bytes().all(|b| b.is_ascii_hexdigit());
        if valid {
            if trimmed.len() != cd.len() {
                *cd = trimmed.to_string();
            }
        } else {
            rec.calldata_hex = None;
        }
    }
}

enum CheckpointSinkCmd {
    Record(Box<CheckpointRecordV1>),
    Flush(mpsc::SyncSender<Result<(), String>>),
    Close(mpsc::SyncSender<Result<(), String>>),
}

/// Non-blocking bounded async JSONL writer for `<run_dir>/checkpoints.jsonl`.
///
/// Hot-path callers invoke [`Self::record`] (or [`CheckpointAuditEmitter::emit_checkpoint`]),
/// which uses strictly `try_send` onto an `8,192`-slot bounded channel and never blocks on disk
/// I/O or channel contention. Dropping the sink or calling [`Self::shutdown`] drains all queued
/// records in FIFO order, flushes the `BufWriter`, and joins the background writer thread cleanly.
pub struct CheckpointAuditSink {
    path: PathBuf,
    is_dry_run: AtomicBool,
    binary_git_sha: Arc<RwLock<String>>,
    tx: Mutex<Option<mpsc::SyncSender<CheckpointSinkCmd>>>,
    worker: Mutex<Option<JoinHandle<()>>>,
    shutdown_lock: Mutex<()>,
    closed: AtomicBool,
    emitted_count: Arc<AtomicU64>,
    dropped_count: Arc<AtomicU64>,
    written_count: Arc<AtomicU64>,
    io_error_count: Arc<AtomicU64>,
    last_io_error: Arc<Mutex<Option<String>>>,
}

impl CheckpointAuditSink {
    /// Opens `<run_dir>/checkpoints.jsonl` (`0600`) with default capacity (`8,192`), refusing
    /// harness-owned filenames and spawning the dedicated background writer thread.
    pub fn open_in_run_dir(
        run_dir: &Path,
        is_dry_run: bool,
        binary_git_sha: impl Into<String>,
    ) -> Result<Self, String> {
        let path = run_dir.join(CHECKPOINTS_JSONL_FILENAME);
        assert_not_harness_owned(run_dir, &path)?;
        Self::open_at_path_with_capacity(
            path,
            CHECKPOINT_SINK_CHANNEL_CAPACITY,
            is_dry_run,
            binary_git_sha,
        )
    }

    /// Opens an explicit checkpoint JSONL path (`0600`) with default capacity (`8,192`).
    pub fn open_at_path(
        path: PathBuf,
        is_dry_run: bool,
        binary_git_sha: impl Into<String>,
    ) -> Result<Self, String> {
        Self::open_at_path_with_capacity(
            path,
            CHECKPOINT_SINK_CHANNEL_CAPACITY,
            is_dry_run,
            binary_git_sha,
        )
    }

    /// Opens an explicit checkpoint JSONL path with a caller-specified bounded channel capacity
    /// (clamped to `>= 1`).
    pub fn open_at_path_with_capacity(
        path: PathBuf,
        capacity: usize,
        is_dry_run: bool,
        binary_git_sha: impl Into<String>,
    ) -> Result<Self, String> {
        if let Some(parent) = path.parent() {
            if !parent.as_os_str().is_empty() {
                fs::create_dir_all(parent).map_err(|e| {
                    format!(
                        "create checkpoint audit parent dir '{}' failed: {e}",
                        parent.display()
                    )
                })?;
                set_dir_0700(parent);
            }
        }
        let file = open_checkpoints_jsonl_0600(&path)
            .map_err(|e| format!("open checkpoint audit '{}' (0600) failed: {e}", path.display()))?;

        let cap = capacity.max(1);
        let (tx, rx) = mpsc::sync_channel::<CheckpointSinkCmd>(cap);
        let sha_clean = sanitize_git_sha(&binary_git_sha.into());
        let sha_arc = Arc::new(RwLock::new(sha_clean));
        let emitted_count = Arc::new(AtomicU64::new(0));
        let dropped_count = Arc::new(AtomicU64::new(0));
        let written_count = Arc::new(AtomicU64::new(0));
        let io_error_count = Arc::new(AtomicU64::new(0));
        let last_io_error: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));

        let sha_for_thread = Arc::clone(&sha_arc);
        let written_for_thread = Arc::clone(&written_count);
        let io_err_count_for_thread = Arc::clone(&io_error_count);
        let last_io_err_for_thread = Arc::clone(&last_io_error);
        let path_display = path.display().to_string();

        let handle = thread::Builder::new()
            .name("mev-cp-audit-io".into())
            .spawn(move || {
                let mut buf = BufWriter::with_capacity(CHECKPOINT_BUF_WRITER_BYTES, file);
                let mut pending = 0usize;
                let mut local_last_err: Option<String> = None;

                let record_err = |msg: String, local_err: &mut Option<String>| {
                    io_err_count_for_thread.fetch_add(1, Ordering::Relaxed);
                    *last_io_err_for_thread
                        .lock()
                        .unwrap_or_else(|e| e.into_inner()) = Some(msg.clone());
                    *local_err = Some(msg);
                };

                let write_one = |buf: &mut BufWriter<fs::File>,
                                 mut rec: Box<CheckpointRecordV1>,
                                 pending: &mut usize,
                                 local_err: &mut Option<String>| {
                    normalize_record_for_write(&mut rec, &sha_for_thread);
                    match serde_json::to_writer(&mut *buf, &*rec)
                        .and_then(|()| buf.write_all(b"\n").map_err(serde_json::Error::io))
                    {
                        Ok(()) => {
                            *pending = pending.saturating_add(1);
                            written_for_thread.fetch_add(1, Ordering::Relaxed);
                        }
                        Err(e) => {
                            record_err(
                                format!("write checkpoint record to '{path_display}' failed: {e}"),
                                local_err,
                            );
                        }
                    }
                };

                let flush_buf = |buf: &mut BufWriter<fs::File>,
                                 pending: &mut usize,
                                 local_err: &mut Option<String>|
                 -> Result<(), String> {
                    if *pending > 0 {
                        if let Err(e) = buf.flush() {
                            let msg = format!("flush '{path_display}' failed: {e}");
                            record_err(msg.clone(), local_err);
                            return Err(msg);
                        }
                        *pending = 0;
                    }
                    match local_err.clone() {
                        Some(err) => Err(err),
                        None => Ok(()),
                    }
                };

                loop {
                    match rx.recv_timeout(CHECKPOINT_FLUSH_INTERVAL) {
                        Ok(CheckpointSinkCmd::Record(rec)) => {
                            write_one(&mut buf, rec, &mut pending, &mut local_last_err);
                            while pending < CHECKPOINT_BATCH_FLUSH_LINES {
                                match rx.try_recv() {
                                    Ok(CheckpointSinkCmd::Record(rec2)) => {
                                        write_one(
                                            &mut buf,
                                            rec2,
                                            &mut pending,
                                            &mut local_last_err,
                                        );
                                    }
                                    Ok(CheckpointSinkCmd::Flush(ack)) => {
                                        let res =
                                            flush_buf(&mut buf, &mut pending, &mut local_last_err);
                                        let _ = ack.try_send(res);
                                    }
                                    Ok(CheckpointSinkCmd::Close(ack)) => {
                                        let res =
                                            flush_buf(&mut buf, &mut pending, &mut local_last_err);
                                        let _ = ack.try_send(res);
                                        return;
                                    }
                                    Err(mpsc::TryRecvError::Empty) => break,
                                    Err(mpsc::TryRecvError::Disconnected) => {
                                        let _ =
                                            flush_buf(&mut buf, &mut pending, &mut local_last_err);
                                        return;
                                    }
                                }
                            }
                            if pending >= CHECKPOINT_BATCH_FLUSH_LINES {
                                let _ = flush_buf(&mut buf, &mut pending, &mut local_last_err);
                            }
                        }
                        Ok(CheckpointSinkCmd::Flush(ack)) => {
                            let res = flush_buf(&mut buf, &mut pending, &mut local_last_err);
                            let _ = ack.try_send(res);
                        }
                        Ok(CheckpointSinkCmd::Close(ack)) => {
                            let res = flush_buf(&mut buf, &mut pending, &mut local_last_err);
                            let _ = ack.try_send(res);
                            return;
                        }
                        Err(mpsc::RecvTimeoutError::Timeout) => {
                            if pending > 0 {
                                let _ = flush_buf(&mut buf, &mut pending, &mut local_last_err);
                            }
                        }
                        Err(mpsc::RecvTimeoutError::Disconnected) => {
                            let _ = flush_buf(&mut buf, &mut pending, &mut local_last_err);
                            return;
                        }
                    }
                }
            })
            .map_err(|e| format!("spawn checkpoint audit IO thread failed: {e}"))?;

        Ok(Self {
            path,
            is_dry_run: AtomicBool::new(is_dry_run),
            binary_git_sha: sha_arc,
            tx: Mutex::new(Some(tx)),
            worker: Mutex::new(Some(handle)),
            shutdown_lock: Mutex::new(()),
            closed: AtomicBool::new(false),
            emitted_count,
            dropped_count,
            written_count,
            io_error_count,
            last_io_error,
        })
    }

    /// Non-blocking enqueue (`try_send`) of a [`CheckpointRecordV1`] onto the bounded writer
    /// queue. Returns `true` if queued, or `false` (incrementing `dropped_count`) when the queue
    /// is full or the sink has already been closed. Never blocks on disk I/O.
    pub fn record(&self, mut record: CheckpointRecordV1) -> bool {
        if self.closed.load(Ordering::Acquire) {
            self.dropped_count.fetch_add(1, Ordering::Relaxed);
            return false;
        }
        let sha_trimmed = record.binary_git_sha.trim();
        if sha_trimmed.is_empty() || sha_trimmed.eq_ignore_ascii_case("unknown") {
            let stored = self
                .binary_git_sha
                .read()
                .unwrap_or_else(|e| e.into_inner())
                .clone();
            if !stored.is_empty() {
                record.binary_git_sha = stored;
            } else if sha_trimmed.is_empty() {
                record.binary_git_sha = "unknown".to_string();
            }
        }
        let guard = self.tx.lock().unwrap_or_else(|e| e.into_inner());
        let Some(ref tx) = *guard else {
            self.dropped_count.fetch_add(1, Ordering::Relaxed);
            return false;
        };
        match tx.try_send(CheckpointSinkCmd::Record(Box::new(record))) {
            Ok(()) => {
                self.emitted_count.fetch_add(1, Ordering::Relaxed);
                true
            }
            Err(mpsc::TrySendError::Full(_)) | Err(mpsc::TrySendError::Disconnected(_)) => {
                self.dropped_count.fetch_add(1, Ordering::Relaxed);
                false
            }
        }
    }

    /// Builds a [`CheckpointRecordV1`] pre-populated with this sink's stored `mode` and
    /// `binary_git_sha`.
    pub fn new_record(
        &self,
        checkpoint: CheckpointKind,
        source: CheckpointSource,
        ts_ms: u64,
        block_number: u64,
        stream_name: impl Into<String>,
    ) -> CheckpointRecordV1 {
        CheckpointRecordV1::new(
            checkpoint,
            self.mode(),
            source,
            ts_ms,
            block_number,
            self.binary_git_sha(),
            stream_name,
        )
    }

    /// Synchronously flushes all currently queued checkpoint records to disk without closing the
    /// sink. Safe to call after [`Self::shutdown`] (returns `Ok(())` if already closed cleanly).
    pub fn flush(&self) -> Result<(), String> {
        let tx = {
            let guard = self.tx.lock().unwrap_or_else(|e| e.into_inner());
            guard.clone()
        };
        let Some(tx) = tx else {
            return match self.last_io_error() {
                Some(err) => Err(err),
                None => Ok(()),
            };
        };
        let (ack_tx, ack_rx) = mpsc::sync_channel::<Result<(), String>>(1);
        tx.send(CheckpointSinkCmd::Flush(ack_tx))
            .map_err(|_| "checkpoint audit writer disconnected during flush".to_string())?;
        ack_rx
            .recv()
            .map_err(|_| "checkpoint audit flush ack channel closed".to_string())?
    }

    /// Drains all queued checkpoint records in strict FIFO order, flushes `BufWriter`, and joins
    /// the background writer thread. Idempotent across repeated calls and `Drop`.
    pub fn shutdown(&self) -> Result<(), String> {
        let _shutdown_guard = self
            .shutdown_lock
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        self.closed.store(true, Ordering::Release);
        let tx_opt = self.tx.lock().unwrap_or_else(|e| e.into_inner()).take();
        let worker_opt = self.worker.lock().unwrap_or_else(|e| e.into_inner()).take();

        let mut close_res: Result<(), String> = Ok(());
        if let Some(tx) = tx_opt {
            let (ack_tx, ack_rx) = mpsc::sync_channel::<Result<(), String>>(1);
            let send_res = tx.send(CheckpointSinkCmd::Close(ack_tx));
            drop(tx);
            match send_res {
                Ok(()) => match ack_rx.recv() {
                    Ok(res) => close_res = res,
                    Err(_) => {
                        close_res =
                            Err("checkpoint audit close ack channel closed".to_string());
                    }
                },
                Err(_) => {
                    close_res =
                        Err("checkpoint audit writer exited before close".to_string());
                }
            }
        }
        if let Some(handle) = worker_opt {
            if handle.join().is_err() && close_res.is_ok() {
                close_res = Err("checkpoint audit writer thread panicked".to_string());
            }
        }
        if close_res.is_ok() {
            if let Some(err) = self.last_io_error() {
                close_res = Err(err);
            }
        }
        close_res
    }

    #[inline]
    pub fn path(&self) -> &Path {
        &self.path
    }

    #[inline]
    pub fn is_dry_run(&self) -> bool {
        self.is_dry_run.load(Ordering::Acquire)
    }

    #[inline]
    pub fn mode(&self) -> CheckpointRunMode {
        CheckpointRunMode::from_is_dry_run(self.is_dry_run())
    }

    #[inline]
    pub fn set_is_dry_run(&self, is_dry_run: bool) {
        self.is_dry_run.store(is_dry_run, Ordering::Release);
    }

    #[inline]
    pub fn set_mode(&self, mode: CheckpointRunMode) {
        self.set_is_dry_run(mode.is_dry_run());
    }

    pub fn binary_git_sha(&self) -> String {
        self.binary_git_sha
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    pub fn set_binary_git_sha(&self, binary_git_sha: impl Into<String>) {
        let clean = sanitize_git_sha(&binary_git_sha.into());
        *self
            .binary_git_sha
            .write()
            .unwrap_or_else(|e| e.into_inner()) = clean;
    }

    #[inline]
    pub fn is_closed(&self) -> bool {
        self.closed.load(Ordering::Acquire)
    }

    /// Total checkpoint records accepted by non-blocking `try_send`.
    #[inline]
    pub fn emitted_count(&self) -> u64 {
        self.emitted_count.load(Ordering::Relaxed)
    }

    /// Total checkpoint records dropped because the bounded queue was full or already closed.
    #[inline]
    pub fn dropped_count(&self) -> u64 {
        self.dropped_count.load(Ordering::Relaxed)
    }

    /// Total checkpoint records written to the underlying JSONL buffer by the background thread.
    #[inline]
    pub fn written_count(&self) -> u64 {
        self.written_count.load(Ordering::Relaxed)
    }

    /// Total I/O or serialization errors encountered on the background writer thread.
    #[inline]
    pub fn io_error_count(&self) -> u64 {
        self.io_error_count.load(Ordering::Relaxed)
    }

    pub fn last_io_error(&self) -> Option<String> {
        self.last_io_error
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    /// Returns a crate-decoupled [`CheckpointAuditEmitter`] handle backed by this sink.
    pub fn as_emitter(self: &Arc<Self>) -> Arc<dyn CheckpointAuditEmitter> {
        Arc::clone(self) as Arc<dyn CheckpointAuditEmitter>
    }

    /// Returns a lightweight closure callback handle backed by this sink.
    pub fn as_emit_callback(self: &Arc<Self>) -> CheckpointEmitCallback {
        let sink = Arc::clone(self);
        Arc::new(move |record: CheckpointRecordV1| {
            let _ = sink.record(record);
        })
    }
}

impl CheckpointAuditEmitter for CheckpointAuditSink {
    fn emit_checkpoint(&self, record: CheckpointRecordV1) {
        let _ = self.record(record);
    }

    fn checkpoint_run_mode(&self) -> CheckpointRunMode {
        self.mode()
    }

    fn checkpoint_binary_git_sha(&self) -> String {
        self.binary_git_sha()
    }
}

impl Drop for CheckpointAuditSink {
    fn drop(&mut self) {
        let _ = self.shutdown();
    }
}

/// Reads and parses every line-delimited [`CheckpointRecordV1`] from a `checkpoints.jsonl` file.
pub fn read_checkpoints_jsonl(path: &Path) -> Result<Vec<CheckpointRecordV1>, String> {
    let raw = fs::read_to_string(path)
        .map_err(|e| format!("read checkpoints jsonl '{}': {e}", path.display()))?;
    let mut out = Vec::new();
    for (idx, line) in raw.lines().enumerate() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let rec: CheckpointRecordV1 = serde_json::from_str(trimmed).map_err(|e| {
            format!(
                "parse checkpoint audit line {} of '{}': {e}",
                idx + 1,
                path.display()
            )
        })?;
        out.push(rec);
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use mev_contracts::{ALL_CHECKPOINT_KINDS, ALL_CHECKPOINT_SOURCES};

    #[test]
    fn c14_cp_sink_nonblocking_writes_valid_jsonl_and_flushes_cleanly() {
        let dir = std::env::temp_dir().join(format!(
            "mev_core_cp_sink_test_{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("create temp test dir");

        let sink = CheckpointAuditSink::open_in_run_dir(&dir, true, "c0584766696d")
            .expect("open CheckpointAuditSink");
        assert_eq!(sink.path(), dir.join(CHECKPOINTS_JSONL_FILENAME));
        assert!(sink.is_dry_run());
        assert_eq!(sink.mode(), CheckpointRunMode::DryRun);
        assert_eq!(sink.binary_git_sha(), "c0584766696d");

        // Emit records spanning ALL 7 sources and ALL 5 checkpoints, including non-finite enum_ms
        // sanitization, empty binary_git_sha fallback, and secret scrubbing in builder_error.
        let mut expected_total = 0u64;
        for (s_idx, src) in ALL_CHECKPOINT_SOURCES.iter().enumerate() {
            for (k_idx, kind) in ALL_CHECKPOINT_KINDS.iter().enumerate() {
                let mut rec = CheckpointRecordV1::new(
                    *kind,
                    CheckpointRunMode::DryRun,
                    *src,
                    1_798_500_000_000 + expected_total,
                    26_738_700 + s_idx as u64,
                    if expected_total.is_multiple_of(2) {
                        ""
                    } else {
                        "c0584766696d"
                    },
                    src.as_str(),
                )
                .with_seq(expected_total + 1);
                if *kind == CheckpointKind::Cp1Ingress {
                    rec.seen = Some(true);
                    rec.has_raw_tx = Some(true);
                } else if *kind == CheckpointKind::Cp3EnumSeats {
                    rec.enum_ms = if k_idx == 2 && s_idx == 0 {
                        Some(f64::NAN)
                    } else {
                        Some(2.5)
                    };
                    rec.cycles_found = Some(12);
                    rec.all_rev_seats = Some(0);
                } else if *kind == CheckpointKind::Cp5SubmitReceipt {
                    rec.submitted = Some(true);
                    rec.http_status = Some(400);
                    rec.builder_accepted = Some(false);
                    rec.builder_error = Some(
                        "post https://rpc.example.com?api_key=SUPER_SECRET_123 failed".to_string(),
                    );
                }
                assert!(sink.record(rec), "non-blocking record should be queued");
                expected_total += 1;
            }
        }

        sink.flush().expect("flush CheckpointAuditSink");
        assert_eq!(sink.emitted_count(), expected_total);
        assert_eq!(sink.written_count(), expected_total);
        assert_eq!(sink.dropped_count(), 0);
        assert_eq!(sink.io_error_count(), 0);

        // Shutdown is idempotent and closes cleanly.
        sink.shutdown().expect("first shutdown");
        sink.shutdown().expect("idempotent second shutdown");
        assert!(sink.is_closed());

        // Records attempted after shutdown MUST be non-blocking drops (never panic/block).
        let late = sink.new_record(
            CheckpointKind::Cp1Ingress,
            CheckpointSource::Claim,
            1_798_500_000_999,
            26_738_799,
            "claim",
        );
        assert!(!sink.record(late));
        assert_eq!(sink.dropped_count(), 1);

        // Parse written JSONL line by line and validate schema + invariants.
        let records = read_checkpoints_jsonl(sink.path()).expect("read checkpoints.jsonl");
        assert_eq!(records.len() as u64, expected_total);
        for rec in &records {
            assert_eq!(rec.schema_version, CHECKPOINT_AUDIT_SCHEMA_VERSION);
            assert_eq!(rec.binary_git_sha, "c0584766696d");
            assert_eq!(rec.mode, CheckpointRunMode::DryRun);
            if let Some(ref err) = rec.builder_error {
                assert!(
                    !err.contains("SUPER_SECRET_123"),
                    "secret token leaked into checkpoints.jsonl: {err}"
                );
            }
        }
        // First source CP-3 had NaN enum_ms -> sanitized cleanly to None.
        let first_cp3 = records
            .iter()
            .find(|r| {
                r.source == CheckpointSource::StateStream
                    && r.checkpoint == CheckpointKind::Cp3EnumSeats
            })
            .expect("state-stream CP-3 present");
        assert_eq!(first_cp3.enum_ms, None);

        // Verify Drop auto-flushes a fresh sink cleanly without explicit flush/shutdown!
        let drop_path = dir.join("drop-check.jsonl");
        {
            let drop_sink =
                CheckpointAuditSink::open_at_path(drop_path.clone(), false, "abc1234")
                    .expect("open drop sink");
            for i in 0..10u64 {
                let rec = drop_sink.new_record(
                    CheckpointKind::Cp4SettleBid,
                    CheckpointSource::BlockScan,
                    1_798_500_100_000 + i,
                    26_738_720,
                    "block-scan",
                );
                assert!(drop_sink.record(rec));
            }
        }
        let drop_records = read_checkpoints_jsonl(&drop_path).expect("read drop-check.jsonl");
        assert_eq!(drop_records.len(), 10);
        assert!(drop_records.iter().all(|r| r.mode == CheckpointRunMode::Live));
        assert!(drop_records.iter().all(|r| r.binary_git_sha == "abc1234"));

        // Verify bounded channel accounting invariant (`emitted + dropped == total`, `written == emitted`)
        // under a rapid burst with capacity = 1 (strictly non-blocking).
        let burst_path = dir.join("burst-check.jsonl");
        let burst_sink = CheckpointAuditSink::open_at_path_with_capacity(
            burst_path.clone(),
            1,
            true,
            "c0584766696d",
        )
        .expect("open burst sink");
        let burst_total = 256u64;
        for i in 0..burst_total {
            let rec = burst_sink.new_record(
                CheckpointKind::Cp2Quotes,
                CheckpointSource::PublicMempool,
                1_798_500_200_000 + i,
                26_738_730,
                "public-mempool",
            );
            let _ = burst_sink.record(rec);
        }
        burst_sink.shutdown().expect("shutdown burst sink");
        assert_eq!(
            burst_sink.emitted_count() + burst_sink.dropped_count(),
            burst_total
        );
        assert_eq!(burst_sink.written_count(), burst_sink.emitted_count());
        let burst_rows = read_checkpoints_jsonl(&burst_path).expect("read burst-check.jsonl");
        assert_eq!(burst_rows.len() as u64, burst_sink.emitted_count());

        let _ = fs::remove_dir_all(&dir);
    }
}
