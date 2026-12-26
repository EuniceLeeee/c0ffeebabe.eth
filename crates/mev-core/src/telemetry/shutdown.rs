//! Stage 6.5.4 Ordered 5-Step `SIGTERM` Graceful Shutdown Coordinator (`ADR-009`).
//!
//! Enforces the exact immutable shutdown order:
//! 1. `StopIngress` — stop intake of new frames/events (refuses new `InFlightFrameGuard`s);
//! 2. `DrainInFlightFrames` — wait for all in-flight evaluations to drain & write final single-owner
//!    `frame_lifecycle` records (flagging an honest gap if `drain_timeout` expires);
//! 3. `FlushJournalsAndCloseReceipts` — flush `JournalActor` (`recorder_close` truth table),
//!    `OrderflowJournalWriter` (`orderflow-journal-close-receipt.json`), `routes.jsonl` (`.lock`),
//!    and `*-shadow.jsonl`;
//! 4. `CommitFlightRecorderSqlite` — flush `.frbin` recorder + `PRAGMA wal_checkpoint(TRUNCATE)`
//!    on `rusqlite` `flight-recorder/index.sqlite`;
//! 5. `CleanExit` — return exit status cleanly while leaving all 7 harness-owned files untouched.

#![forbid(unsafe_code)]

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use mev_contracts::ShutdownPhase;

use super::manifest::RunArtifactsManifest;
use super::orderflow_journal::OrderflowJournalCloseReceipt;
use crate::state_stream_journal::disk_writer::DiskWriterMetrics;

/// Default bounded drain timeout waiting for in-flight frames during Step 2.
pub const DEFAULT_SIGTERM_DRAIN_TIMEOUT: Duration = Duration::from_secs(5);

/// RAII token tracking one active in-flight frame evaluation.
/// Dropping the guard decrements `in_flight` and wakes Step 2 drain immediately when reaching 0.
pub struct InFlightFrameGuard {
    state: Arc<InFlightState>,
}

impl Drop for InFlightFrameGuard {
    fn drop(&mut self) {
        let mut count = self.state.count.lock().unwrap_or_else(|e| e.into_inner());
        *count = count.saturating_sub(1);
        if *count == 0 {
            self.state.drained_cv.notify_all();
        }
    }
}

struct InFlightState {
    count: Mutex<usize>,
    drained_cv: Condvar,
}

/// Summary produced by [`ShutdownCoordinator::execute_5_step`].
#[derive(Debug, Clone)]
pub struct OrderedShutdownReport {
    pub phases: Vec<ShutdownPhase>,
    pub had_gap: bool,
    pub drain_timed_out: bool,
    pub remaining_in_flight: usize,
    pub journal_metrics: Option<DiskWriterMetrics>,
    pub orderflow_receipt: Option<OrderflowJournalCloseReceipt>,
    pub sqlite_event_count: i64,
    /// Non-empty when any Step 3 journal flush/close (e.g. orderflow-journal final `flush()`) failed (`P1-06`).
    pub flush_errors: Vec<String>,
    /// Machine-readable `run-artifacts-manifest.json` generated at Step 3/4 shutdown completion.
    pub run_artifacts_manifest: Option<RunArtifactsManifest>,
}

/// Pure-Rust Stage 6.5.4 5-step shutdown state machine driven by `mev-bin`'s Tokio `SIGTERM` handler
/// and `UnifiedTelemetrySink`.
pub struct ShutdownCoordinator {
    ingress_stopped: AtomicBool,
    in_flight: Arc<InFlightState>,
    completed_phases: Mutex<Vec<ShutdownPhase>>,
    final_report: Mutex<Option<OrderedShutdownReport>>,
}

impl Default for ShutdownCoordinator {
    fn default() -> Self {
        Self::new()
    }
}

impl ShutdownCoordinator {
    pub fn new() -> Self {
        Self {
            ingress_stopped: AtomicBool::new(false),
            in_flight: Arc::new(InFlightState {
                count: Mutex::new(0),
                drained_cv: Condvar::new(),
            }),
            completed_phases: Mutex::new(Vec::with_capacity(5)),
            final_report: Mutex::new(None),
        }
    }

    /// Returns `true` once Step 1 (`StopIngress`) has begun.
    pub fn is_ingress_stopped(&self) -> bool {
        self.ingress_stopped.load(Ordering::Acquire)
    }

    /// Atomically triggers Step 1 (`StopIngress`) so no new frames/events can enter evaluation.
    pub fn stop_ingress(&self) {
        self.ingress_stopped.store(true, Ordering::Release);
    }

    /// Attempts to register a new in-flight frame evaluation. Returns `None` once shutdown has
    /// stopped ingress (Step 1), preventing new frames from racing Step 2 drain.
    pub fn try_begin_frame(&self) -> Option<InFlightFrameGuard> {
        let mut count = self.in_flight.count.lock().unwrap_or_else(|e| e.into_inner());
        if self.ingress_stopped.load(Ordering::Acquire) {
            return None;
        }
        *count = count.saturating_add(1);
        Some(InFlightFrameGuard {
            state: Arc::clone(&self.in_flight),
        })
    }

    /// Current count of active in-flight frame evaluations.
    pub fn in_flight_count(&self) -> usize {
        *self.in_flight.count.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Blocks until `in_flight == 0` or `timeout` elapses, returning remaining un-drained count.
    pub fn wait_in_flight_drain(&self, timeout: Duration) -> usize {
        let deadline = Instant::now() + timeout;
        let mut count = self.in_flight.count.lock().unwrap_or_else(|e| e.into_inner());
        while *count > 0 {
            let now = Instant::now();
            if now >= deadline {
                return *count;
            }
            let remaining = deadline.saturating_duration_since(now);
            let (next_count, wait_res) = self
                .in_flight
                .drained_cv
                .wait_timeout(count, remaining)
                .unwrap_or_else(|e| e.into_inner());
            count = next_count;
            if wait_res.timed_out() && *count > 0 {
                return *count;
            }
        }
        0
    }

    /// Returns a snapshot of phases completed so far (in strict execution order).
    pub fn completed_phases(&self) -> Vec<ShutdownPhase> {
        self.completed_phases
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    /// Executes the exact 5-step Stage 6.5.4 shutdown sequence idempotently, writing
    /// `run-artifacts-manifest.json` during Step 4 after SQLite checkpointing completes.
    #[allow(clippy::too_many_arguments, clippy::type_complexity)]
    pub fn execute_5_step_with_manifest<F1, F2, F3, F4, F5>(
        &self,
        had_external_gap: bool,
        drain_timeout: Duration,
        step1_stop_feeds: F1,
        step2_drain_lifecycles: F2,
        step3_flush_journals: F3,
        step4_commit_sqlite: F4,
        step4_write_manifest: F5,
    ) -> Result<OrderedShutdownReport, String>
    where
        F1: FnOnce(),
        F2: FnOnce(usize) -> Result<bool, String>,
        F3: FnOnce(
            bool,
        ) -> Result<
            (
                Option<DiskWriterMetrics>,
                Option<OrderflowJournalCloseReceipt>,
                Vec<String>,
            ),
            String,
        >,
        F4: FnOnce() -> Result<i64, String>,
        F5: FnOnce(
            bool,
            Option<&DiskWriterMetrics>,
            Option<&OrderflowJournalCloseReceipt>,
            i64,
            &[String],
        ) -> Result<Option<RunArtifactsManifest>, String>,
    {
        if let Some(existing) = self
            .final_report
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
        {
            return Ok(existing);
        }

        let mut phases = Vec::with_capacity(5);

        // Step 1: Stop intake of new frames/events.
        self.stop_ingress();
        step1_stop_feeds();
        phases.push(ShutdownPhase::StopIngress);
        self.record_phase(ShutdownPhase::StopIngress);

        // Step 2: Drain in-flight evaluations & write final single-owner `frame_lifecycle` records.
        let remaining_in_flight = self.wait_in_flight_drain(drain_timeout);
        let drain_timed_out = remaining_in_flight > 0;
        let step2_had_gap = step2_drain_lifecycles(remaining_in_flight)?;
        let effective_had_gap = had_external_gap || drain_timed_out || step2_had_gap;
        phases.push(ShutdownPhase::DrainInFlightFrames);
        self.record_phase(ShutdownPhase::DrainInFlightFrames);

        // Step 3: Flush `recorder_close` & `orderflow-journal-close-receipt.json` & companion files.
        let (journal_metrics, orderflow_receipt, flush_errors) =
            step3_flush_journals(effective_had_gap)?;
        let final_had_gap = effective_had_gap
            || !flush_errors.is_empty()
            || journal_metrics
                .as_ref()
                .is_some_and(|m| m.has_any_gap || m.write_errors > 0)
            || orderflow_receipt.as_ref().is_some_and(|r| !r.clean);
        phases.push(ShutdownPhase::FlushJournalsAndCloseReceipts);
        self.record_phase(ShutdownPhase::FlushJournalsAndCloseReceipts);

        // Step 4: Flush & checkpoint `rusqlite` `flight-recorder/index.sqlite` and persist
        // `run-artifacts-manifest.json` reflecting exact finalized on-disk artifacts.
        let sqlite_event_count = step4_commit_sqlite()?;
        let run_artifacts_manifest = step4_write_manifest(
            final_had_gap,
            journal_metrics.as_ref(),
            orderflow_receipt.as_ref(),
            sqlite_event_count,
            &flush_errors,
        )?;
        phases.push(ShutdownPhase::CommitFlightRecorderSqlite);
        self.record_phase(ShutdownPhase::CommitFlightRecorderSqlite);

        // Step 5: Clean exit.
        phases.push(ShutdownPhase::CleanExit);
        self.record_phase(ShutdownPhase::CleanExit);

        let report = OrderedShutdownReport {
            phases,
            had_gap: final_had_gap,
            drain_timed_out,
            remaining_in_flight,
            journal_metrics,
            orderflow_receipt,
            sqlite_event_count,
            flush_errors,
            run_artifacts_manifest,
        };
        *self.final_report.lock().unwrap_or_else(|e| e.into_inner()) = Some(report.clone());
        Ok(report)
    }

    /// Executes the exact 5-step Stage 6.5.4 shutdown sequence idempotently (backward-compatible helper).
    #[allow(clippy::too_many_arguments, clippy::type_complexity)]
    pub fn execute_5_step<F1, F2, F3, F4>(
        &self,
        had_external_gap: bool,
        drain_timeout: Duration,
        step1_stop_feeds: F1,
        step2_drain_lifecycles: F2,
        step3_flush_journals: F3,
        step4_commit_sqlite: F4,
    ) -> Result<OrderedShutdownReport, String>
    where
        F1: FnOnce(),
        F2: FnOnce(usize) -> Result<(), String>,
        F3: FnOnce(
            bool,
        ) -> Result<
            (
                Option<DiskWriterMetrics>,
                Option<OrderflowJournalCloseReceipt>,
                Vec<String>,
            ),
            String,
        >,
        F4: FnOnce() -> Result<i64, String>,
    {
        self.execute_5_step_with_manifest(
            had_external_gap,
            drain_timeout,
            step1_stop_feeds,
            |rem| {
                step2_drain_lifecycles(rem)?;
                Ok(false)
            },
            step3_flush_journals,
            step4_commit_sqlite,
            |_, _, _, _, _| Ok(None),
        )
    }

    fn record_phase(&self, phase: ShutdownPhase) {
        let mut guard = self
            .completed_phases
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if !guard.contains(&phase) {
            guard.push(phase);
        }
    }
}
