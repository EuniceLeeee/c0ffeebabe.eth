//! Stage 6.5.4 Tokio `SIGTERM` / `SIGINT` Ordered 5-Step Graceful Shutdown Driver (`ADR-009`).
//!
//! Uses `tokio::signal::unix::signal(SignalKind::terminate())` + `SignalKind::interrupt()` so
//! any OS `SIGTERM` or `SIGINT` immediately triggers:
//! 1. `StopIngress` — stop feeds & refuse new frames;
//! 2. `DrainInFlightFrames` — drain in-flight evaluations & write final single-owner `frame_lifecycle`;
//! 3. `FlushJournalsAndCloseReceipts` — flush `recorder_close` & `orderflow-journal-close-receipt.json`;
//! 4. `CommitFlightRecorderSqlite` — flush & checkpoint `rusqlite` `flight-recorder/index.sqlite`;
//! 5. `CleanExit` — return exit code `0` cleanly (harness-owned files untouched).

#![forbid(unsafe_code)]

use std::future::Future;
use std::sync::Arc;
use std::time::Duration;

use mev_contracts::TelemetryAndJournal;
use mev_core::telemetry::{OrderedShutdownReport, UnifiedTelemetrySink};

/// Reason the main loop exited prior to executing the 5-step Stage 6.5.4 drain.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExitTrigger {
    Completed,
    SigTerm,
    SigInt,
}

impl ExitTrigger {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Completed => "completed",
            Self::SigTerm => "SIGTERM",
            Self::SigInt => "SIGINT",
        }
    }
}

/// Runs `workload` while listening for POSIX `SIGTERM` and `SIGINT`, guaranteeing that the
/// exact 5-step Stage 6.5.4 graceful shutdown runs on signal interruption, normal exit, AND
/// workload `Err` exit (P1-05) — NEVER returning early via `res?` before executing the 5-step drain!
///
/// Aggregates ALL shutdown step errors without short-circuiting so all 5 shutdown phases always
/// execute and mark `had_gap = true` on any shutdown/flush/close error (`P1-07`).
pub async fn run_with_ordered_sigterm_shutdown<F, T, S>(
    telemetry: Arc<UnifiedTelemetrySink>,
    stop_ingress_hook: S,
    workload: F,
) -> Result<(ExitTrigger, Option<T>, OrderedShutdownReport), String>
where
    F: Future<Output = Result<T, String>>,
    S: FnOnce(),
{
    run_with_ordered_sigterm_shutdown_with_hooks(
        telemetry,
        move || {
            stop_ingress_hook();
            Ok(())
        },
        |_remaining| Ok(()),
        workload,
    )
    .await
}

/// Fallible-hook variant of [`run_with_ordered_sigterm_shutdown`] that executes all 5 ordered
/// shutdown steps without short-circuiting on Step 1/Step 2/log errors, marks `had_gap = true`
/// on ANY error, and aggregates every error into the final returned `Err(...)` (`P1-07`).
pub async fn run_with_ordered_sigterm_shutdown_with_hooks<F, T, S1, S2>(
    telemetry: Arc<UnifiedTelemetrySink>,
    stop_ingress_hook: S1,
    drain_in_flight_hook: S2,
    workload: F,
) -> Result<(ExitTrigger, Option<T>, OrderedShutdownReport), String>
where
    F: Future<Output = Result<T, String>>,
    S1: FnOnce() -> Result<(), String>,
    S2: FnOnce(usize) -> Result<(), String>,
{
    let mut aggregated_shutdown_errors: Vec<String> = Vec::new();

    #[cfg(unix)]
    let (trigger, workload_outcome): (ExitTrigger, Option<Result<T, String>>) = {
        use tokio::signal::unix::{signal, SignalKind};

        let mut sigterm = signal(SignalKind::terminate())
            .map_err(|e| format!("failed to install SIGTERM signal handler: {e}"))?;
        let mut sigint = signal(SignalKind::interrupt())
            .map_err(|e| format!("failed to install SIGINT signal handler: {e}"))?;

        tokio::select! {
            biased;
            _ = sigterm.recv() => {
                if let Err(err) = telemetry.emit_live_log_line("[searcher/shutdown] received SIGTERM; beginning Stage 6.5.4 5-step drain") {
                    aggregated_shutdown_errors.push(format!("pre-shutdown SIGTERM log failed: {err}"));
                }
                (ExitTrigger::SigTerm, None)
            }
            _ = sigint.recv() => {
                if let Err(err) = telemetry.emit_live_log_line("[searcher/shutdown] received SIGINT; beginning Stage 6.5.4 5-step drain") {
                    aggregated_shutdown_errors.push(format!("pre-shutdown SIGINT log failed: {err}"));
                }
                (ExitTrigger::SigInt, None)
            }
            res = workload => {
                if let Err(ref err) = res {
                    if let Err(log_err) = telemetry.emit_live_log_line(&format!(
                        "[searcher/shutdown] workload returned error ({err}); executing Stage 6.5.4 5-step drain before exiting"
                    )) {
                        aggregated_shutdown_errors.push(format!("pre-shutdown error log failed: {log_err}"));
                    }
                }
                (ExitTrigger::Completed, Some(res))
            }
        }
    };

    #[cfg(not(unix))]
    let (trigger, workload_outcome): (ExitTrigger, Option<Result<T, String>>) = {
        tokio::select! {
            _ = tokio::signal::ctrl_c() => (ExitTrigger::SigInt, None),
            res = workload => (ExitTrigger::Completed, Some(res)),
        }
    };

    // P1-07: Execute Step 1 (stop ingress) and Step 2 (caller drain hook) BEFORE finalizing
    // Steps 3-5 inside `execute_ordered_shutdown_with_hooks`, capturing EVERY error without
    // short-circuiting so Steps 3, 4, and 5 ALWAYS execute and persist `had_gap = true` on error!
    telemetry.shutdown_coordinator().stop_ingress();
    if let Err(err) = stop_ingress_hook() {
        aggregated_shutdown_errors.push(format!("step1_stop_ingress failed: {err}"));
    }

    let remaining_before_drain = telemetry.shutdown_coordinator().in_flight_count();
    if let Err(err) = drain_in_flight_hook(remaining_before_drain) {
        aggregated_shutdown_errors.push(format!("step2_drain_in_flight failed: {err}"));
    }

    let had_pre_flush_error = !aggregated_shutdown_errors.is_empty();
    let telemetry_for_drain = Arc::clone(&telemetry);
    let shutdown_res = telemetry_for_drain.execute_ordered_shutdown_with_hooks(
        had_pre_flush_error,
        || {},
        |_remaining| Ok(()),
    );

    let finalized_report = match shutdown_res {
        Ok(mut report) => {
            for flush_err in &report.flush_errors {
                if !aggregated_shutdown_errors.contains(flush_err) {
                    aggregated_shutdown_errors.push(flush_err.clone());
                }
            }
            if !aggregated_shutdown_errors.is_empty() {
                report.had_gap = true;
                for err in &aggregated_shutdown_errors {
                    if !report.flush_errors.contains(err) {
                        report.flush_errors.push(err.clone());
                    }
                }
            }
            Some(report)
        }
        Err(shutdown_err) => {
            aggregated_shutdown_errors.push(format!("ordered_shutdown_steps_3_to_5 failed: {shutdown_err}"));
            None
        }
    };

    let combined_shutdown_err = if aggregated_shutdown_errors.is_empty() {
        None
    } else {
        Some(format!(
            "ordered shutdown aggregated {} error(s) (had_gap=true): {}",
            aggregated_shutdown_errors.len(),
            aggregated_shutdown_errors.join(" | ")
        ))
    };

    match workload_outcome {
        Some(Err(workload_err)) => match combined_shutdown_err {
            None => Err(workload_err),
            Some(shutdown_err) => Err(format!("{workload_err}; {shutdown_err}")),
        },
        Some(Ok(val)) => {
            if let Some(shutdown_err) = combined_shutdown_err {
                return Err(shutdown_err);
            }
            let report = finalized_report.ok_or_else(|| {
                "ordered shutdown missing final report without error".to_string()
            })?;
            Ok((trigger, Some(val), report))
        }
        None => {
            if let Some(shutdown_err) = combined_shutdown_err {
                return Err(shutdown_err);
            }
            let report = finalized_report.ok_or_else(|| {
                "ordered shutdown missing final report without error".to_string()
            })?;
            Ok((trigger, None, report))
        }
    }
}

/// Optional bounded wait used by `--verify-ready-only --hold-for-signal-ms <N>` to allow
/// external supervisors or integration tests to deliver real OS `SIGTERM` while running.
pub async fn maybe_hold_for_signal(
    telemetry: &UnifiedTelemetrySink,
    hold_ms: Option<u64>,
) -> Result<(), String> {
    if let Some(ms) = hold_ms {
        if ms > 0 {
            telemetry.emit_live_log_line(&format!(
                "[searcher/ready-bootstrap] holding {ms}ms for signal verification"
            ))?;
            tokio::time::sleep(Duration::from_millis(ms)).await;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::sync::atomic::{AtomicBool, Ordering};
    use mev_contracts::{
        EntryMode, RunDirContract, RuntimeClock, ShutdownPhase, SystemClock, VirtualClock,
        HARNESS_OWNED_ARTIFACTS,
    };
    use mev_core::telemetry::{FlightRecorderSqlite, UnifiedTelemetryConfig};

    #[tokio::test]
    async fn p1_05_workload_error_still_executes_ordered_5_step_shutdown_and_returns_original_err() {
        let dir = std::env::temp_dir().join(format!(
            "mev_bin_p1_05_err_shutdown_{}_{}",
            std::process::id(),
            SystemClock.now_unix_ms()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("create temp dir");

        // Pre-populate all 7 harness-owned artifacts to ensure ordered shutdown never touches them.
        for rel in HARNESS_OWNED_ARTIFACTS {
            fs::write(dir.join(rel), format!("{{\"sentinel\":\"{rel}\"}}\n"))
                .expect("write harness sentinel");
        }

        let clock: Arc<dyn RuntimeClock> = Arc::new(VirtualClock::new(1_798_250_000_000));
        let contract = RunDirContract::from_run_dir(&dir);
        let cfg = UnifiedTelemetryConfig::full_for_mode(
            contract,
            Arc::clone(&clock),
            "p1-05-err-shutdown".to_string(),
            1,
        );
        let telemetry = Arc::new(UnifiedTelemetrySink::open_with_config(cfg).expect("open telemetry"));
        telemetry
            .emit_bootstrap_mode_marker(EntryMode::Live, true)
            .expect("emit bootstrap marker");
        let ident = mev_contracts::JournalRunIdentity {
            release_commit: "729c7db18cdd87782a9bab4267bd07263314796a".to_string(),
            l0_pricing_kernel_id: "8f34954d28ee247378cf225a7420c31b8d109a5d801cbe07c59811f8d1ae4562"
                .to_string(),
            l1_family_fingerprint: "6cb19adf4c6e90dd8ce0083ad5b31544f35e33c898246c439a39e573f7522167"
                .to_string(),
            runtime_input_edge_sha256:
                "f6cc3ed070b7b8de72e09330cc8ebc63b5e09c03a2b62ec80fab5ff7e7914930".to_string(),
            botvm_address: "0xc02fc3e648d963f146f60bceb3c5a5488eb333e9".to_string(),
            botvm_code_hash:
                "0x1a62607778fe3c1c1af0a32626e39ed53d7141cc3cae1554f0fe6a835003c914".to_string(),
        };
        telemetry
            .emit_state_stream_policy(&ident, Some("bombora"), None)
            .expect("emit state-stream policy");

        let stop_called = Arc::new(AtomicBool::new(false));
        let stop_called_hook = Arc::clone(&stop_called);

        let res: Result<(ExitTrigger, Option<()>, OrderedShutdownReport), String> =
            run_with_ordered_sigterm_shutdown(
                Arc::clone(&telemetry),
                move || {
                    stop_called_hook.store(true, Ordering::Release);
                },
                async { Err("synthetic workload boom: fatal feed disconnect".to_string()) },
            )
            .await;

        // 1. Original workload error MUST be returned verbatim!
        let err = res.expect_err("workload error must propagate after ordered shutdown");
        assert_eq!(err, "synthetic workload boom: fatal feed disconnect");

        // 2. Step 1: stop_ingress_hook MUST have been invoked and ingress stopped!
        assert!(
            stop_called.load(Ordering::Acquire),
            "stop_ingress_hook must run even when workload returns Err"
        );
        assert!(telemetry.shutdown_coordinator().is_ingress_stopped());

        // 3. All 5 ordered shutdown phases MUST have completed in exact sequence!
        let completed = telemetry.shutdown_coordinator().completed_phases();
        assert_eq!(
            completed.as_slice(),
            &ShutdownPhase::ORDERED_SEQUENCE,
            "all 5 ordered shutdown phases must execute on workload Err"
        );

        // 4. Step 3: journals flushed & close receipts persisted cleanly; routes lock removed!
        let ss_jsonl =
            fs::read_to_string(dir.join("state-stream-frames.jsonl")).expect("read frames jsonl");
        let last_line = ss_jsonl.lines().last().expect("expected recorder_close line");
        let last_json: serde_json::Value =
            serde_json::from_str(last_line).expect("parse recorder_close");
        assert_eq!(last_json["type"], "recorder_close");
        assert_eq!(last_json["clean"], true);

        let of_receipt: serde_json::Value = serde_json::from_str(
            &fs::read_to_string(dir.join("orderflow-journal-close-receipt.json"))
                .expect("read orderflow close receipt"),
        )
        .expect("parse orderflow close receipt");
        assert_eq!(of_receipt["schema"], "orderflow-journal-close-receipt/v1");
        assert_eq!(of_receipt["clean"], true);
        assert!(
            !dir.join("routes.jsonl.lock").exists(),
            "routes.jsonl.lock must be removed during Step 3 shutdown"
        );

        // 5. Step 4: SQLite flight-recorder index checkpointed and readable!
        let sqlite_path = dir.join("flight-recorder/index.sqlite");
        assert!(sqlite_path.is_file(), "index.sqlite must exist after Step 4");
        let sqlite =
            FlightRecorderSqlite::open(&sqlite_path).expect("open sqlite after ordered shutdown");
        let _cnt = sqlite.count_events().expect("query trace_events count");

        // 6. live.log records the error-triggered 5-step drain and harness-owned files are untouched!
        let live_log = fs::read_to_string(dir.join("live.log")).expect("read live.log");
        assert!(
            live_log.contains("workload returned error (synthetic workload boom: fatal feed disconnect)"),
            "live.log missing error drain trace: {live_log}"
        );
        for rel in HARNESS_OWNED_ARTIFACTS {
            let got = fs::read_to_string(dir.join(rel)).expect("read harness sentinel");
            assert_eq!(
                got,
                format!("{{\"sentinel\":\"{rel}\"}}\n"),
                "harness-owned artifact {rel} must stay untouched"
            );
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn p1_07_shutdown_aggregates_all_errors_without_short_circuiting_and_marks_had_gap() {
        let dir = std::env::temp_dir().join(format!(
            "mev_bin_p1_07_agg_shutdown_{}_{}",
            std::process::id(),
            SystemClock.now_unix_ms()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("create temp dir");

        let clock: Arc<dyn RuntimeClock> = Arc::new(VirtualClock::new(1_798_250_000_000));
        let contract = RunDirContract::from_run_dir(&dir);
        let cfg = UnifiedTelemetryConfig::full_for_mode(
            contract,
            Arc::clone(&clock),
            "p1-07-agg-shutdown".to_string(),
            1,
        );
        let telemetry = Arc::new(UnifiedTelemetrySink::open_with_config(cfg).expect("open telemetry"));
        telemetry
            .emit_bootstrap_mode_marker(EntryMode::Live, true)
            .expect("emit bootstrap marker");
        let ident = mev_contracts::JournalRunIdentity {
            release_commit: "729c7db18cdd87782a9bab4267bd07263314796a".to_string(),
            l0_pricing_kernel_id: "8f34954d28ee247378cf225a7420c31b8d109a5d801cbe07c59811f8d1ae4562"
                .to_string(),
            l1_family_fingerprint: "6cb19adf4c6e90dd8ce0083ad5b31544f35e33c898246c439a39e573f7522167"
                .to_string(),
            runtime_input_edge_sha256:
                "f6cc3ed070b7b8de72e09330cc8ebc63b5e09c03a2b62ec80fab5ff7e7914930".to_string(),
            botvm_address: "0xc02fc3e648d963f146f60bceb3c5a5488eb333e9".to_string(),
            botvm_code_hash:
                "0x1a62607778fe3c1c1af0a32626e39ed53d7141cc3cae1554f0fe6a835003c914".to_string(),
        };
        telemetry
            .emit_state_stream_policy(&ident, Some("bombora"), None)
            .expect("emit state-stream policy");

        let step2_ran = Arc::new(AtomicBool::new(false));
        let step2_ran_hook = Arc::clone(&step2_ran);

        // Inject BOTH Step 1 AND Step 2 errors: neither may short-circuit Steps 3, 4, 5!
        let res: Result<(ExitTrigger, Option<()>, OrderedShutdownReport), String> =
            run_with_ordered_sigterm_shutdown_with_hooks(
                Arc::clone(&telemetry),
                || Err("synthetic step1 stop_ingress failure".to_string()),
                move |_rem| {
                    step2_ran_hook.store(true, Ordering::Release);
                    Err("synthetic step2 drain failure".to_string())
                },
                async { Ok(()) },
            )
            .await;

        let err = res.expect_err("aggregated shutdown errors must propagate as Err");
        assert!(
            err.contains("step1_stop_ingress failed: synthetic step1 stop_ingress failure"),
            "missing step 1 error in aggregated report: {err}"
        );
        assert!(
            err.contains("step2_drain_in_flight failed: synthetic step2 drain failure"),
            "missing step 2 error in aggregated report: {err}"
        );
        assert!(
            step2_ran.load(Ordering::Acquire),
            "Step 2 hook must still run after Step 1 error"
        );

        // ALL 5 ordered shutdown phases MUST still have completed in sequence!
        assert_eq!(
            telemetry.shutdown_coordinator().completed_phases().as_slice(),
            &ShutdownPhase::ORDERED_SEQUENCE,
            "all 5 shutdown phases must execute even when Step 1 & Step 2 fail"
        );

        // Step 3 close receipts MUST honestly mark `clean = false` / `hadGap = true`!
        let of_receipt: serde_json::Value = serde_json::from_str(
            &fs::read_to_string(dir.join("orderflow-journal-close-receipt.json"))
                .expect("read orderflow close receipt"),
        )
        .expect("parse orderflow close receipt");
        assert_eq!(of_receipt["clean"], false);

        let manifest: serde_json::Value = serde_json::from_str(
            &fs::read_to_string(dir.join("run-artifacts-manifest.json"))
                .expect("read run-artifacts-manifest.json"),
        )
        .expect("parse run-artifacts-manifest.json");
        assert_eq!(manifest["hadGap"], true);

        let _ = fs::remove_dir_all(&dir);
    }
}
