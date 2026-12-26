//! End-to-end subprocess verification of `mev-searcher` (`live | replay | accept`):
//! 1. All 3 entrypoints boot against Stage 0 `package-a-sealed-acceptance/` via `--verify-ready-only`,
//!    verifying exact SHA-256 manifests (`178495` rows, `108` active selectors) and emitting valid
//!    `live.log`, `state-stream-frames.jsonl`, `orderflow-journal/`, and `flight-recorder/index.sqlite`.
//! 2. Real POSIX `SIGTERM` delivery triggers the exact Stage 6.5.4 ordered 5-step drain and exits 0
//!    while leaving all 7 harness-owned files strictly untouched.
//! 3. Fail-closed CLI & `SEARCHER_*` env validation rejects missing/contradictory critical switches.

#![forbid(unsafe_code)]

use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};

use mev_contracts::{RuntimeClock, SystemClock, HARNESS_OWNED_ARTIFACTS};

const STAGE0_ACCEPTANCE_PKG: &str =
    "/opt/mev-cloud/golden-stage0/r20261225-729c7db1/package-a-sealed-acceptance";

fn bin_path() -> &'static str {
    env!("CARGO_BIN_EXE_mev-searcher")
}

fn unique_temp_dir(label: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "mev_bin_stage1_{label}_{}_{}",
        std::process::id(),
        SystemClock.now_unix_ms()
    ));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).expect("create temp dir");
    dir
}

fn seed_harness_sentinels(dir: &Path) {
    for rel in HARNESS_OWNED_ARTIFACTS {
        fs::write(dir.join(rel), format!("{{\"harness\":\"{rel}\"}}\n"))
            .expect("seed harness sentinel");
    }
}

fn assert_harness_sentinels_untouched(dir: &Path) {
    for rel in HARNESS_OWNED_ARTIFACTS {
        let got = fs::read_to_string(dir.join(rel)).expect("read harness sentinel");
        assert_eq!(
            got,
            format!("{{\"harness\":\"{rel}\"}}\n"),
            "harness-owned artifact {rel} was modified!"
        );
    }
}

fn verify_sqlite_with_node26(sqlite_path: &Path, min_rows: u64) {
    let out = Command::new("node")
        .arg("-e")
        .arg(
            r#"
            const { DatabaseSync } = require('node:sqlite');
            const assert = require('node:assert/strict');
            const db = new DatabaseSync(process.argv[1], { readOnly: true });
            const minRows = Number(process.argv[2]);
            const row = db.prepare('SELECT COUNT(*) as c FROM trace_events').get();
            assert.ok(row.c >= minRows, `expected >= ${minRows} rows, got ${row.c}`);
            const stages = db.prepare('SELECT DISTINCT stage_name FROM trace_events').all().map(r => r.stage_name);
            assert.ok(stages.includes('S0_INGRESS'), `missing S0_INGRESS in ${JSON.stringify(stages)}`);
            db.close();
            "#,
        )
        .arg(sqlite_path)
        .arg(min_rows.to_string())
        .output()
        .expect("run node:sqlite check");
    assert!(
        out.status.success(),
        "node:sqlite verification failed:\nstdout={}\nstderr={}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
}

#[test]
fn all_three_entrypoints_boot_stage0_sealed_acceptance_and_emit_unified_telemetry() {
    assert!(
        Path::new(STAGE0_ACCEPTANCE_PKG).exists(),
        "Stage 0 package-a-sealed-acceptance missing at {STAGE0_ACCEPTANCE_PKG}"
    );

    let cases: [(&str, Vec<&str>); 3] = [
        ("live", vec!["live", "--dry-run"]),
        ("replay", vec!["replay", "--mode", "wall-1x"]),
        ("accept", vec!["accept", "--anchor-block", "26656516"]),
    ];

    for (mode, base_args) in cases {
        let dir = unique_temp_dir(&format!("ready_{mode}"));
        seed_harness_sentinels(&dir);

        let mut cmd = Command::new(bin_path());
        cmd.env_remove("SEARCHER_DRY_RUN")
            .env_remove("SEARCHER_SUBMIT")
            .env_remove("SEARCHER_BLOCKSCAN_SUBMIT")
            .args(&base_args)
            .arg("--run-dir")
            .arg(&dir)
            .arg("--ready-dir")
            .arg(STAGE0_ACCEPTANCE_PKG)
            .arg("--verify-ready-only")
            .arg("--json");

        let out = cmd.output().expect("spawn mev-searcher");
        assert!(
            out.status.success(),
            "mode={mode} failed: stdout={} stderr={}",
            String::from_utf8_lossy(&out.stdout),
            String::from_utf8_lossy(&out.stderr)
        );

        let summary: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap_or_else(|e| {
            panic!(
                "invalid json stdout for mode={mode}: {e}\nstdout={}",
                String::from_utf8_lossy(&out.stdout)
            )
        });
        assert_eq!(summary["mode"], mode);
        assert_eq!(summary["verifyReadyOnly"], true);
        assert_eq!(summary["expectedEdgeRows"], 178_495);
        assert_eq!(summary["admittedEdgeCount"], 178_061);
        assert_eq!(summary["standbyEdgeCount"], 1_273);
        assert_eq!(summary["verifiedCallTargetCount"], 426);
        assert_eq!(summary["fundingTokenCount"], 229);
        assert_eq!(summary["touchIndexReady"], true);
        assert_eq!(summary["verifiedReleaseFileCount"], 106);
        assert_eq!(summary["claimRows"], 207);
        assert_eq!(summary["catalogFamilyCount"], 177);
        assert_eq!(summary["activeSelectors"], 108);
        assert_eq!(summary["foldingWrapperTargets"], 4);
        assert_eq!(summary["foldingStatelessRouters"], 10);
        assert_eq!(summary["selectorVmReady"], true);
        assert_eq!(
            summary["l1FamilyFingerprint"],
            "6cb19adf4c6e90dd8ce0083ad5b31544f35e33c898246c439a39e573f7522167"
        );
        assert_eq!(
            summary["runtimeInputEdgeSha256"],
            "f6cc3ed070b7b8de72e09330cc8ebc63b5e09c03a2b62ec80fab5ff7e7914930"
        );
        assert_eq!(summary["shutdownPhases"], 5);
        assert_eq!(summary["orderflowClean"], true);
        assert_eq!(summary["exitTrigger"], "completed");

        // Verify unified telemetry artifacts
        let live_log = fs::read_to_string(dir.join("live.log")).expect("read live.log");
        assert!(live_log.contains("SEARCHER_DRY_RUN=1 dryRun=true"));
        assert!(live_log.contains("[searcher/ready-bootstrap]"));
        assert!(live_log.contains("admittedEdges=178061"));
        assert!(live_log.contains("publication-observer"));
        assert!(live_log.contains("endpoint-prewarm"));

        let ss_jsonl =
            fs::read_to_string(dir.join("state-stream-frames.jsonl")).expect("read jsonl");
        let lines: Vec<serde_json::Value> = ss_jsonl
            .lines()
            .map(|l| serde_json::from_str(l).expect("parse jsonl line"))
            .collect();
        assert_eq!(lines.first().and_then(|v| v["type"].as_str()), Some("policy"));
        assert_eq!(
            lines.last().and_then(|v| v["type"].as_str()),
            Some("recorder_close")
        );
        assert_eq!(lines.last().and_then(|v| v["clean"].as_bool()), Some(true));

        let receipt: serde_json::Value = serde_json::from_str(
            &fs::read_to_string(dir.join("orderflow-journal-close-receipt.json"))
                .expect("read receipt"),
        )
        .expect("parse receipt");
        assert_eq!(receipt["schema"], "orderflow-journal-close-receipt/v1");
        assert_eq!(receipt["clean"], true);
        assert_eq!(receipt["recordsQueued"], receipt["recordsWritten"]);
        assert!(dir.join("effective-mid-progress.json").exists());
        assert!(!dir.join("routes.jsonl.lock").exists());

        verify_sqlite_with_node26(&dir.join("flight-recorder/index.sqlite"), 1);
        assert_harness_sentinels_untouched(&dir);
        let _ = fs::remove_dir_all(&dir);
    }
}

#[cfg(unix)]
#[test]
fn real_posix_sigterm_triggers_stage654_ordered_5_step_drain_and_exits_cleanly() {
    let dir = unique_temp_dir("sigterm_live");
    seed_harness_sentinels(&dir);

    let child = Command::new(bin_path())
        .env_remove("SEARCHER_DRY_RUN")
        .env_remove("SEARCHER_SUBMIT")
        .env_remove("SEARCHER_BLOCKSCAN_SUBMIT")
        .args([
            "live",
            "--dry-run",
            "--verify-ready-only",
            "--json",
            "--hold-for-signal-ms",
            "15000",
        ])
        .arg("--run-dir")
        .arg(&dir)
        .arg("--ready-dir")
        .arg(STAGE0_ACCEPTANCE_PKG)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn mev-searcher live");

    let pid = child.id();

    // Poll until bootstrap completes (loads full 178,495-edge Ready topology + TouchIndex)
    // and process enters signal-hold window.
    let live_log_path = dir.join("live.log");
    let wait_deadline = Instant::now() + Duration::from_secs(60);
    let mut ready_for_signal = false;
    while Instant::now() < wait_deadline {
        if let Ok(text) = fs::read_to_string(&live_log_path) {
            if text.contains("holding 15000ms for signal verification") {
                ready_for_signal = true;
                break;
            }
        }
        thread::sleep(Duration::from_millis(25));
    }
    assert!(
        ready_for_signal,
        "mev-searcher did not reach hold state within 60s"
    );

    // Send real POSIX SIGTERM
    let kill_status = Command::new("kill")
        .args(["-TERM", &pid.to_string()])
        .status()
        .expect("send SIGTERM");
    assert!(kill_status.success(), "kill -TERM failed");

    let output = child.wait_with_output().expect("wait child");
    assert!(
        output.status.success(),
        "expected exit code 0 after SIGTERM drain, got {:?}\nstdout={}\nstderr={}",
        output.status,
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );

    let summary: serde_json::Value =
        serde_json::from_slice(&output.stdout).expect("parse SIGTERM json summary");
    assert_eq!(summary["exitTrigger"], "SIGTERM");
    assert_eq!(summary["shutdownPhases"], 5);
    assert_eq!(summary["orderflowClean"], true);

    let live_log = fs::read_to_string(&live_log_path).expect("read live.log");
    assert!(live_log.contains("received SIGTERM; beginning Stage 6.5.4 5-step drain"));

    let ss_jsonl =
        fs::read_to_string(dir.join("state-stream-frames.jsonl")).expect("read state-stream jsonl");
    let last_row: serde_json::Value =
        serde_json::from_str(ss_jsonl.lines().last().expect("last line")).expect("parse close");
    assert_eq!(last_row["type"], "recorder_close");
    assert_eq!(last_row["clean"], true);

    assert!(!dir.join("routes.jsonl.lock").exists());
    verify_sqlite_with_node26(&dir.join("flight-recorder/index.sqlite"), 1);
    assert_harness_sentinels_untouched(&dir);

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn fail_closed_cli_and_env_rejects_unsafe_or_missing_critical_switches() {
    let dir = unique_temp_dir("fail_closed");

    // 1. `live` without `--dry-run` or `SEARCHER_DRY_RUN` must fail closed
    let out1 = Command::new(bin_path())
        .env_remove("SEARCHER_DRY_RUN")
        .env_remove("SEARCHER_SUBMIT")
        .env_remove("SEARCHER_BLOCKSCAN_SUBMIT")
        .args(["live", "--run-dir"])
        .arg(&dir)
        .output()
        .expect("run live without dry-run");
    assert!(!out1.status.success());
    assert!(
        String::from_utf8_lossy(&out1.stderr).contains("zero silent defaults"),
        "stderr={}",
        String::from_utf8_lossy(&out1.stderr)
    );

    // 2. `live --broadcast` must fail closed
    let out2 = Command::new(bin_path())
        .env_remove("SEARCHER_DRY_RUN")
        .args(["live", "--broadcast", "--run-dir"])
        .arg(&dir)
        .output()
        .expect("run live --broadcast");
    assert!(!out2.status.success());

    // 3. `replay --replay-mode production --disable-selectors 0x48c89491` must fail closed
    let out3 = Command::new(bin_path())
        .env_remove("SEARCHER_DRY_RUN")
        .args([
            "replay",
            "--replay-mode",
            "production",
            "--disable-selectors",
            "0x48c89491",
            "--run-dir",
        ])
        .arg(&dir)
        .output()
        .expect("run replay production with diagnostic override");
    assert!(!out3.status.success());

    // 4. `accept --selector invalid` must fail closed
    let out4 = Command::new(bin_path())
        .env_remove("SEARCHER_DRY_RUN")
        .args(["accept", "--selector", "bad-selector", "--run-dir"])
        .arg(&dir)
        .output()
        .expect("run accept invalid selector");
    assert!(!out4.status.success());

    let _ = fs::remove_dir_all(&dir);
}
