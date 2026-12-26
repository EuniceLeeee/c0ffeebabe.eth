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
    /// Non-empty when ANY shutdown step (Step 2 drain/flush, Step 3 journal/receipt/companion flush,
    /// Step 4 SQLite/frbin/manifest build/write/verification) encountered an error (`P1-07`).
    pub flush_errors: Vec<String>,
    /// Canonical alias mirror of all aggregated shutdown & manifest errors (`P1-07`).
    pub errors: Vec<String>,
    /// Machine-readable `run-artifacts-manifest.json` generated at Step 3/4 shutdown completion.
    pub run_artifacts_manifest: Option<RunArtifactsManifest>,
}

impl OrderedShutdownReport {
    /// Returns a formatted aggregated error summary when any shutdown step failed (`P1-07`).
    pub fn aggregated_error_summary(&self) -> Option<String> {
        let errs = if !self.errors.is_empty() {
            &self.errors
        } else {
            &self.flush_errors
        };
        if errs.is_empty() {
            None
        } else {
            Some(format!(
                "ordered shutdown encountered {} error(s) (had_gap={}): {}",
                errs.len(),
                self.had_gap,
                errs.join(" | ")
            ))
        }
    }

    /// Consumes this report and returns `Err(aggregated_error_summary)` if ANY shutdown error
    /// occurred, preserving fail-closed propagation after all 5 steps have run (`P1-07`).
    pub fn into_strict_result(self) -> Result<Self, String> {
        if let Some(summary) = self.aggregated_error_summary() {
            Err(summary)
        } else {
            Ok(self)
        }
    }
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
        let mut aggregated_errors: Vec<String> = Vec::new();

        // Step 1: Stop intake of new frames/events.
        self.stop_ingress();
        step1_stop_feeds();
        phases.push(ShutdownPhase::StopIngress);
        self.record_phase(ShutdownPhase::StopIngress);

        // Step 2: Drain in-flight evaluations & write final single-owner `frame_lifecycle` records.
        // P1-07: NEVER short-circuit on `?` here — capture any error, force `had_gap = true`,
        // and continue through Steps 3, 4, and 5!
        let remaining_in_flight = self.wait_in_flight_drain(drain_timeout);
        let drain_timed_out = remaining_in_flight > 0;
        let step2_had_gap = match step2_drain_lifecycles(remaining_in_flight) {
            Ok(gap) => gap,
            Err(err) => {
                aggregated_errors.push(format!("step2_drain_lifecycles: {err}"));
                true
            }
        };
        let effective_had_gap =
            had_external_gap || drain_timed_out || step2_had_gap || !aggregated_errors.is_empty();
        phases.push(ShutdownPhase::DrainInFlightFrames);
        self.record_phase(ShutdownPhase::DrainInFlightFrames);

        // Step 3: Flush `recorder_close` & `orderflow-journal-close-receipt.json` & companion files.
        // P1-07: Aggregate all errors and continue through Steps 4 & 5 even if Step 3 fails!
        let (journal_metrics, mut orderflow_receipt, step3_errors) =
            match step3_flush_journals(effective_had_gap) {
                Ok((jm, of, errs)) => (jm, of, errs),
                Err(err) => {
                    aggregated_errors.push(format!("step3_flush_journals: {err}"));
                    (None, None, Vec::new())
                }
            };
        aggregated_errors.extend(step3_errors);
        let mut final_had_gap = effective_had_gap
            || !aggregated_errors.is_empty()
            || journal_metrics
                .as_ref()
                .is_some_and(|m| m.has_any_gap || m.write_errors > 0)
            || orderflow_receipt.as_ref().is_some_and(|r| !r.clean);
        if final_had_gap {
            if let Some(ref mut rec) = orderflow_receipt {
                rec.clean = false;
            }
        }
        phases.push(ShutdownPhase::FlushJournalsAndCloseReceipts);
        self.record_phase(ShutdownPhase::FlushJournalsAndCloseReceipts);

        // Step 4: Flush & checkpoint `rusqlite` `flight-recorder/index.sqlite` and persist
        // `run-artifacts-manifest.json` reflecting exact finalized on-disk artifacts.
        // P1-07: Never skip manifest or Step 5 on SQLite error; record error & force `had_gap = true`!
        let sqlite_event_count = match step4_commit_sqlite() {
            Ok(cnt) => cnt,
            Err(err) => {
                aggregated_errors.push(format!("step4_commit_sqlite: {err}"));
                final_had_gap = true;
                if let Some(ref mut rec) = orderflow_receipt {
                    rec.clean = false;
                }
                0
            }
        };
        let mut run_artifacts_manifest = match step4_write_manifest(
            final_had_gap,
            journal_metrics.as_ref(),
            orderflow_receipt.as_ref(),
            sqlite_event_count,
            &aggregated_errors,
        ) {
            Ok(Some(manifest)) => {
                // P1-07: Propagate ANY internal manifest build/write/verification errors, gap flags,
                // or unclean receipt state back into `OrderedShutdownReport` consistently!
                for err in &manifest.flush_errors {
                    if !aggregated_errors.contains(err) {
                        aggregated_errors.push(err.clone());
                    }
                }
                if manifest.had_gap
                    || !manifest.flush_errors.is_empty()
                    || !manifest.orderflow_journal.clean
                    || !manifest.state_stream_segments.contiguous
                {
                    final_had_gap = true;
                }
                Some(manifest)
            }
            Ok(None) => None,
            Err(err) => {
                let tagged = format!("step4_write_manifest: {err}");
                if !aggregated_errors.contains(&tagged) {
                    aggregated_errors.push(tagged);
                }
                final_had_gap = true;
                if let Some(ref mut rec) = orderflow_receipt {
                    rec.clean = false;
                }
                None
            }
        };
        if !aggregated_errors.is_empty() {
            final_had_gap = true;
        }
        if final_had_gap {
            if let Some(ref mut rec) = orderflow_receipt {
                rec.clean = false;
            }
            if let Some(ref mut manifest) = run_artifacts_manifest {
                manifest.had_gap = true;
                manifest.orderflow_journal.clean = false;
                manifest.flush_errors = aggregated_errors.clone();
            }
        }
        phases.push(ShutdownPhase::CommitFlightRecorderSqlite);
        self.record_phase(ShutdownPhase::CommitFlightRecorderSqlite);

        // Step 5: Clean exit (always recorded even when earlier steps reported aggregated errors).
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
            flush_errors: aggregated_errors.clone(),
            errors: aggregated_errors,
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

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;

    #[test]
    fn p1_07_injected_step2_flush_error_still_runs_steps_3_4_5_and_forces_had_gap() {
        let coord = ShutdownCoordinator::new();
        let step1_ran = AtomicUsize::new(0);
        let step3_ran = AtomicUsize::new(0);
        let step3_saw_gap = AtomicBool::new(false);
        let step4_sqlite_ran = AtomicUsize::new(0);
        let step4_manifest_ran = AtomicUsize::new(0);
        let step4_manifest_saw_gap = AtomicBool::new(false);

        let report = coord
            .execute_5_step_with_manifest(
                false,
                Duration::from_millis(50),
                || {
                    step1_ran.fetch_add(1, Ordering::AcqRel);
                },
                |_rem| Err("injected_step2_live_log_flush_error".to_string()),
                |eff_gap| {
                    step3_ran.fetch_add(1, Ordering::AcqRel);
                    step3_saw_gap.store(eff_gap, Ordering::Release);
                    Ok((None, None, vec!["injected_step3_routes_error".to_string()]))
                },
                || {
                    step4_sqlite_ran.fetch_add(1, Ordering::AcqRel);
                    Err("injected_step4_sqlite_error".to_string())
                },
                |final_gap, _, _, _, errs| {
                    step4_manifest_ran.fetch_add(1, Ordering::AcqRel);
                    step4_manifest_saw_gap.store(final_gap, Ordering::Release);
                    assert!(errs.len() >= 3, "expected all 3 aggregated errors, got {errs:?}");
                    Ok(None)
                },
            )
            .expect("5-step coordinator must complete all steps and return aggregated report");

        assert_eq!(step1_ran.load(Ordering::Acquire), 1);
        assert_eq!(step3_ran.load(Ordering::Acquire), 1);
        assert!(step3_saw_gap.load(Ordering::Acquire));
        assert_eq!(step4_sqlite_ran.load(Ordering::Acquire), 1);
        assert_eq!(step4_manifest_ran.load(Ordering::Acquire), 1);
        assert!(step4_manifest_saw_gap.load(Ordering::Acquire));
        assert_eq!(report.phases.as_slice(), &ShutdownPhase::ORDERED_SEQUENCE);
        assert!(report.had_gap);
        assert_eq!(report.flush_errors.len(), 3);
        assert!(report
            .flush_errors
            .iter()
            .any(|e| e.contains("injected_step2_live_log_flush_error")));
        assert!(report
            .flush_errors
            .iter()
            .any(|e| e.contains("injected_step3_routes_error")));
        assert!(report
            .flush_errors
            .iter()
            .any(|e| e.contains("injected_step4_sqlite_error")));
        assert_eq!(report.errors, report.flush_errors);
        assert!(report.into_strict_result().is_err());
    }

    #[test]
    fn p1_07_manifest_internal_and_hard_errors_propagate_into_report_and_force_gap_and_unclean() {
        use super::super::manifest::{
            FlightRecorderSqliteSummary, OrderflowJournalSummary, StateStreamSegmentsSummary,
            RUN_ARTIFACTS_MANIFEST_SCHEMA,
        };
        use super::super::orderflow_journal::ORDERFLOW_CLOSE_RECEIPT_SCHEMA;
        use mev_contracts::EntryMode;

        // 1. Internal manifest error returned inside `Ok(Some(manifest))` MUST propagate into
        //    `report.errors` & `report.flush_errors`, force `report.had_gap = true`, AND force
        //    `report.orderflow_receipt.clean = false`!
        let coord1 = ShutdownCoordinator::new();
        let report1 = coord1
            .execute_5_step_with_manifest(
                false,
                Duration::from_millis(50),
                || {},
                |_| Ok(false),
                |_| {
                    Ok((
                        None,
                        Some(OrderflowJournalCloseReceipt {
                            schema: ORDERFLOW_CLOSE_RECEIPT_SCHEMA.to_string(),
                            directory: "/tmp/of".to_string(),
                            run_id: "r1".to_string(),
                            run_id_hash64: "0x00".to_string(),
                            closed_at_ms: 1,
                            clean: true,
                            flush_errors: 0,
                            dropped_by_overflow: 0,
                            records_queued: 0,
                            records_written: 0,
                            min_head_block: None,
                            max_head_block: None,
                            last_sealed_head_block: None,
                            unpersisted_gap_blocks: Vec::new(),
                            last_error: None,
                        }),
                        Vec::new(),
                    ))
                },
                || Ok(10),
                |_, _, _, _, _| {
                    Ok(Some(RunArtifactsManifest {
                        schema: RUN_ARTIFACTS_MANIFEST_SCHEMA.to_string(),
                        entry_mode: EntryMode::Replay,
                        run_id: "r1".to_string(),
                        chain_id: 1,
                        generated_at_ms: 1,
                        required_artifacts: Vec::new(),
                        state_stream_segments: StateStreamSegmentsSummary {
                            files: Vec::new(),
                            count: 0,
                            max_segment_index: None,
                            recorder_close_written: false,
                            contiguous: true,
                        },
                        orderflow_journal: OrderflowJournalSummary {
                            segment_files: Vec::new(),
                            segment_count: 0,
                            clean: false,
                            records_queued: 0,
                            records_written: 0,
                            flush_errors: 0,
                            dropped_by_overflow: 0,
                        },
                        flight_recorder_sqlite: FlightRecorderSqliteSummary {
                            relative_path: "flight-recorder/index.sqlite".to_string(),
                            row_count: 10,
                            distinct_traces: 0,
                        },
                        had_gap: true,
                        flush_errors: vec!["sqlite count_distinct_traces failed: disk I/O".to_string()],
                    }))
                },
            )
            .expect("shutdown completes cleanly with aggregated manifest error");
        assert!(report1.had_gap, "P1-07: internal manifest error must force had_gap=true");
        assert_eq!(
            report1.orderflow_receipt.as_ref().map(|r| r.clean),
            Some(false),
            "P1-07: internal manifest error must force orderflow_receipt.clean=false"
        );
        assert!(report1
            .errors
            .iter()
            .any(|e| e.contains("sqlite count_distinct_traces failed")));
        assert_eq!(report1.errors, report1.flush_errors);
        assert!(report1.into_strict_result().is_err());

        // 2. Hard `Err(...)` from `step4_write_manifest` MUST also force `had_gap=true`,
        //    `orderflow_receipt.clean=false`, and populate `report.errors`!
        let coord2 = ShutdownCoordinator::new();
        let report2 = coord2
            .execute_5_step_with_manifest(
                false,
                Duration::from_millis(50),
                || {},
                |_| Ok(false),
                |_| {
                    Ok((
                        None,
                        Some(OrderflowJournalCloseReceipt {
                            schema: ORDERFLOW_CLOSE_RECEIPT_SCHEMA.to_string(),
                            directory: "/tmp/of".to_string(),
                            run_id: "r2".to_string(),
                            run_id_hash64: "0x00".to_string(),
                            closed_at_ms: 1,
                            clean: true,
                            flush_errors: 0,
                            dropped_by_overflow: 0,
                            records_queued: 0,
                            records_written: 0,
                            min_head_block: None,
                            max_head_block: None,
                            last_sealed_head_block: None,
                            unpersisted_gap_blocks: Vec::new(),
                            last_error: None,
                        }),
                        Vec::new(),
                    ))
                },
                || Ok(10),
                |_, _, _, _, _| Err("manifest_write_permission_denied".to_string()),
            )
            .expect("shutdown completes cleanly with hard manifest error");
        assert!(report2.had_gap);
        assert_eq!(report2.orderflow_receipt.as_ref().map(|r| r.clean), Some(false));
        assert!(report2
            .errors
            .iter()
            .any(|e| e.contains("manifest_write_permission_denied")));
        assert_eq!(report2.errors, report2.flush_errors);
        assert!(report2.into_strict_result().is_err());
    }
}
