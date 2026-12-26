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
/// exact 5-step Stage 6.5.4 graceful shutdown runs on both signal interruption and normal exit.
pub async fn run_with_ordered_sigterm_shutdown<F, T, S>(
    telemetry: Arc<UnifiedTelemetrySink>,
    stop_ingress_hook: S,
    workload: F,
) -> Result<(ExitTrigger, Option<T>, OrderedShutdownReport), String>
where
    F: Future<Output = Result<T, String>>,
    S: FnOnce(),
{
    #[cfg(unix)]
    let (trigger, workload_result) = {
        use tokio::signal::unix::{signal, SignalKind};

        let mut sigterm = signal(SignalKind::terminate())
            .map_err(|e| format!("failed to install SIGTERM signal handler: {e}"))?;
        let mut sigint = signal(SignalKind::interrupt())
            .map_err(|e| format!("failed to install SIGINT signal handler: {e}"))?;

        tokio::select! {
            biased;
            _ = sigterm.recv() => {
                let _ = telemetry.emit_live_log_line("[searcher/shutdown] received SIGTERM; beginning Stage 6.5.4 5-step drain");
                (ExitTrigger::SigTerm, None)
            }
            _ = sigint.recv() => {
                let _ = telemetry.emit_live_log_line("[searcher/shutdown] received SIGINT; beginning Stage 6.5.4 5-step drain");
                (ExitTrigger::SigInt, None)
            }
            res = workload => {
                (ExitTrigger::Completed, Some(res?))
            }
        }
    };

    #[cfg(not(unix))]
    let (trigger, workload_result) = {
        tokio::select! {
            _ = tokio::signal::ctrl_c() => (ExitTrigger::SigInt, None),
            res = workload => (ExitTrigger::Completed, Some(res?)),
        }
    };

    // Execute the exact 5-step Stage 6.5.4 shutdown sequence synchronously via `spawn_blocking`
    // so SQLite checkpoint & journal fsync never block Tokio I/O workers (`R-26`).
    let telemetry_for_drain = Arc::clone(&telemetry);
    let report = telemetry_for_drain.execute_ordered_shutdown_with_hooks(
        false,
        stop_ingress_hook,
        |_remaining| Ok(()),
    )?;

    Ok((trigger, workload_result, report))
}

/// Optional bounded wait used by `--verify-ready-only --hold-for-signal-ms <N>` to allow
/// external supervisors or integration tests to deliver real OS `SIGTERM` while running.
pub async fn maybe_hold_for_signal(
    telemetry: &UnifiedTelemetrySink,
    hold_ms: Option<u64>,
) -> Result<(), String> {
    if let Some(ms) = hold_ms {
        if ms > 0 {
            let _ = telemetry.emit_live_log_line(&format!(
                "[searcher/ready-bootstrap] holding {ms}ms for signal verification"
            ));
            tokio::time::sleep(Duration::from_millis(ms)).await;
        }
    }
    Ok(())
}
