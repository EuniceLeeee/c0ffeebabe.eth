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

use mev_contracts::{RuntimeClock, SystemClock, HARNESS_OWNED_ARTIFACTS, SEARCHER_OWNED_ARTIFACTS};
use mev_core::telemetry::verify_run_artifacts_manifest;

const STAGE0_ACCEPTANCE_PKG: &str =
    "/opt/mev-cloud/golden-stage0/r20261225-729c7db1/package-a-sealed-acceptance";
const STAGE0_EXPECTED_RELEASE_SHA256: &str =
    "f455f6fd8ae18fac99ca4966c14bc75ece73e6ac0275ad1bda9408ad5e0af291";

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
            .env_remove("MEV_EXPECTED_RELEASE_SHA256")
            .args(&base_args)
            .arg("--run-dir")
            .arg(&dir)
            .arg("--ready-dir")
            .arg(STAGE0_ACCEPTANCE_PKG)
            .arg("--expected-release-sha256")
            .arg(STAGE0_EXPECTED_RELEASE_SHA256)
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
        assert_eq!(summary["manifestWritten"], true);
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
        let manifest = verify_run_artifacts_manifest(&dir)
            .expect("run-artifacts-manifest.json must verify cleanly");
        assert!(!manifest.had_gap);
        assert!(manifest.orderflow_journal.clean);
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
        .env_remove("MEV_EXPECTED_RELEASE_SHA256")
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
        .arg("--expected-release-sha256")
        .arg(STAGE0_EXPECTED_RELEASE_SHA256)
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
    let sigterm_manifest = verify_run_artifacts_manifest(&dir)
        .expect("run-artifacts-manifest.json must verify cleanly after SIGTERM 5-step drain");
    assert!(!sigterm_manifest.had_gap);
    assert!(sigterm_manifest.orderflow_journal.clean);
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

fn copy_dir_recursive_cli(src: &Path, dst: &Path) {
    fs::create_dir_all(dst).expect("create dir");
    for entry in fs::read_dir(src).expect("read dir") {
        let entry = entry.expect("dir entry");
        let ty = entry.file_type().expect("file_type");
        let dest_path = dst.join(entry.file_name());
        if ty.is_dir() {
            copy_dir_recursive_cli(&entry.path(), &dest_path);
        } else if ty.is_file() {
            fs::copy(entry.path(), &dest_path).expect("copy file");
        }
    }
}

#[test]
fn e2e_9_cli_negative_accept_and_sealed_identity_gates_p0_14_p0_15_p0_17() {
    const EXPECTED_RELEASE_SHA256: &str =
        "f455f6fd8ae18fac99ca4966c14bc75ece73e6ac0275ad1bda9408ad5e0af291";
    const STAGE0_CONT_DIR: &str =
        "/opt/mev-cloud/golden-stage0/r20261225-729c7db1/package-b-dryrun/price-continuation";

    let dir = unique_temp_dir("e2e9_cli_neg");
    let venues_src = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .join("listener/src/searcher/venues/selector-native");
    assert!(Path::new(STAGE0_ACCEPTANCE_PKG).is_dir());
    assert!(Path::new(STAGE0_CONT_DIR).is_dir());
    assert!(venues_src.is_dir());

    // 1. P0-14: `--enforce-active` WITHOUT `--seed-continuation-dir` MUST FAIL CLOSED!
    let out_no_cont = Command::new(bin_path())
        .env_remove("SEARCHER_DRY_RUN")
        .args([
            "accept",
            "--enforce-active",
            "--ready-dir",
            STAGE0_ACCEPTANCE_PKG,
            "--run-dir",
        ])
        .arg(dir.join("r1"))
        .output()
        .expect("run accept --enforce-active without continuation");
    assert!(!out_no_cont.status.success());
    assert!(
        String::from_utf8_lossy(&out_no_cont.stderr).contains("--seed-continuation-dir"),
        "stderr={}",
        String::from_utf8_lossy(&out_no_cont.stderr)
    );

    // 2. P0-14: `--enforce-active` WITH `--verify-ready-only` MUST FAIL CLOSED!
    let out_vro = Command::new(bin_path())
        .env_remove("SEARCHER_DRY_RUN")
        .args([
            "accept",
            "--enforce-active",
            "--verify-ready-only",
            "--ready-dir",
            STAGE0_ACCEPTANCE_PKG,
            "--seed-continuation-dir",
            STAGE0_CONT_DIR,
            "--run-dir",
        ])
        .arg(dir.join("r2"))
        .output()
        .expect("run accept --enforce-active --verify-ready-only");
    assert!(!out_vro.status.success());
    assert!(
        String::from_utf8_lossy(&out_vro.stderr).contains("--verify-ready-only"),
        "stderr={}",
        String::from_utf8_lossy(&out_vro.stderr)
    );

    // 3. P0-15: Missing `release.json` in an explicit `--ready-dir` MUST FAIL CLOSED
    //    (NEVER silently fall back to empty raw SQL topology even if sql-live-input exists!).
    let fake_ready_dir = dir.join("missing-release-json");
    fs::create_dir_all(&fake_ready_dir).expect("create fake ready dir");
    fs::write(fake_ready_dir.join("sql-live-input.json"), b"{\"edges\":[]}\n")
        .expect("write sql-live-input");
    let out_no_rel = Command::new(bin_path())
        .env_remove("SEARCHER_DRY_RUN")
        .env_remove("MEV_EXPECTED_RELEASE_SHA256")
        .args([
            "live",
            "--dry-run",
            "--verify-ready-only",
            "--expected-release-sha256",
            EXPECTED_RELEASE_SHA256,
            "--ready-dir",
        ])
        .arg(&fake_ready_dir)
        .arg("--run-dir")
        .arg(dir.join("r3"))
        .output()
        .expect("run live with missing release.json");
    assert!(
        !out_no_rel.status.success(),
        "missing release.json in --ready-dir must fail closed"
    );
    assert!(
        String::from_utf8_lossy(&out_no_rel.stderr).contains("release.json"),
        "stderr={}",
        String::from_utf8_lossy(&out_no_rel.stderr)
    );

    // 3b. P0-15: Omitting `--expected-release-sha256` / `MEV_EXPECTED_RELEASE_SHA256` MUST FAIL CLOSED
    //     in sealed `live`, `accept --enforce-active`, AND default sealed `replay`!
    //     `--allow-unpinned-release` MUST be rejected in `live` and `accept --enforce-active`,
    //     and allowed ONLY for non-production/non-enforced local diagnostics (e.g. `replay`).
    let out_live_unpinned = Command::new(bin_path())
        .env_remove("SEARCHER_DRY_RUN")
        .env_remove("MEV_EXPECTED_RELEASE_SHA256")
        .args([
            "live",
            "--dry-run",
            "--verify-ready-only",
            "--ready-dir",
            STAGE0_ACCEPTANCE_PKG,
            "--run-dir",
        ])
        .arg(dir.join("r3b_live_unpinned"))
        .output()
        .expect("run sealed live without expected-release-sha256");
    assert!(
        !out_live_unpinned.status.success(),
        "P0-15: sealed live without --expected-release-sha256 must fail closed"
    );
    assert!(
        String::from_utf8_lossy(&out_live_unpinned.stderr).contains("--expected-release-sha256"),
        "stderr={}",
        String::from_utf8_lossy(&out_live_unpinned.stderr)
    );

    let out_live_override_denied = Command::new(bin_path())
        .env_remove("SEARCHER_DRY_RUN")
        .env_remove("MEV_EXPECTED_RELEASE_SHA256")
        .args([
            "live",
            "--dry-run",
            "--verify-ready-only",
            "--allow-unpinned-release",
            "--ready-dir",
            STAGE0_ACCEPTANCE_PKG,
            "--run-dir",
        ])
        .arg(dir.join("r3b_live_override"))
        .output()
        .expect("run sealed live with --allow-unpinned-release");
    assert!(
        !out_live_override_denied.status.success(),
        "P0-15: live mode must forbid --allow-unpinned-release"
    );

    let out_enforce_unpinned = Command::new(bin_path())
        .env_remove("SEARCHER_DRY_RUN")
        .env_remove("MEV_EXPECTED_RELEASE_SHA256")
        .args([
            "accept",
            "--enforce-active",
            "--ready-dir",
            STAGE0_ACCEPTANCE_PKG,
            "--seed-continuation-dir",
            STAGE0_CONT_DIR,
            "--run-dir",
        ])
        .arg(dir.join("r3b_enf_unpinned"))
        .output()
        .expect("run accept --enforce-active without expected-release-sha256");
    assert!(
        !out_enforce_unpinned.status.success(),
        "P0-15: accept --enforce-active without --expected-release-sha256 must fail closed"
    );
    assert!(
        String::from_utf8_lossy(&out_enforce_unpinned.stderr).contains("--expected-release-sha256"),
        "stderr={}",
        String::from_utf8_lossy(&out_enforce_unpinned.stderr)
    );

    let out_enforce_override_denied = Command::new(bin_path())
        .env_remove("SEARCHER_DRY_RUN")
        .env_remove("MEV_EXPECTED_RELEASE_SHA256")
        .args([
            "accept",
            "--enforce-active",
            "--allow-unpinned-release",
            "--ready-dir",
            STAGE0_ACCEPTANCE_PKG,
            "--seed-continuation-dir",
            STAGE0_CONT_DIR,
            "--run-dir",
        ])
        .arg(dir.join("r3b_enf_override"))
        .output()
        .expect("run accept --enforce-active --allow-unpinned-release");
    assert!(
        !out_enforce_override_denied.status.success(),
        "P0-15: accept --enforce-active must forbid --allow-unpinned-release"
    );

    let out_replay_unpinned = Command::new(bin_path())
        .env_remove("SEARCHER_DRY_RUN")
        .env_remove("MEV_EXPECTED_RELEASE_SHA256")
        .args([
            "replay",
            "--verify-ready-only",
            "--ready-dir",
            STAGE0_ACCEPTANCE_PKG,
            "--run-dir",
        ])
        .arg(dir.join("r3b_replay_unpinned"))
        .output()
        .expect("run sealed replay without expected-release-sha256");
    assert!(
        !out_replay_unpinned.status.success(),
        "P0-15: sealed replay without --expected-release-sha256 must fail closed by default"
    );

    let out_replay_diag_override = Command::new(bin_path())
        .env_remove("SEARCHER_DRY_RUN")
        .env_remove("MEV_EXPECTED_RELEASE_SHA256")
        .args([
            "replay",
            "--verify-ready-only",
            "--allow-unpinned-release",
            "--ready-dir",
            STAGE0_ACCEPTANCE_PKG,
            "--json",
            "--run-dir",
        ])
        .arg(dir.join("r3b_replay_diag_override"))
        .output()
        .expect("run diagnostic replay with --allow-unpinned-release");
    assert!(
        out_replay_diag_override.status.success(),
        "P0-15: explicit --allow-unpinned-release must work for non-production local replay diagnostics: stderr={}",
        String::from_utf8_lossy(&out_replay_diag_override.stderr)
    );

    // 4. P0-15: Wrong `--expected-release-sha256` AND wrong `MEV_EXPECTED_RELEASE_SHA256` MUST FAIL CLOSED;
    //    valid `--expected-release-sha256` MUST PASS!
    let bad_sha = "f".repeat(64);
    let out_bad_cli_sha = Command::new(bin_path())
        .env_remove("SEARCHER_DRY_RUN")
        .args([
            "live",
            "--dry-run",
            "--verify-ready-only",
            "--ready-dir",
            STAGE0_ACCEPTANCE_PKG,
            "--expected-release-sha256",
            &bad_sha,
            "--run-dir",
        ])
        .arg(dir.join("r4"))
        .output()
        .expect("run live bad --expected-release-sha256");
    assert!(!out_bad_cli_sha.status.success());

    let out_bad_env_sha = Command::new(bin_path())
        .env_remove("SEARCHER_DRY_RUN")
        .env("MEV_EXPECTED_RELEASE_SHA256", &bad_sha)
        .args([
            "live",
            "--dry-run",
            "--verify-ready-only",
            "--ready-dir",
            STAGE0_ACCEPTANCE_PKG,
            "--run-dir",
        ])
        .arg(dir.join("r5"))
        .output()
        .expect("run live bad MEV_EXPECTED_RELEASE_SHA256");
    assert!(!out_bad_env_sha.status.success());

    let out_good_sha = Command::new(bin_path())
        .env_remove("SEARCHER_DRY_RUN")
        .args([
            "live",
            "--dry-run",
            "--verify-ready-only",
            "--ready-dir",
            STAGE0_ACCEPTANCE_PKG,
            "--expected-release-sha256",
            EXPECTED_RELEASE_SHA256,
            "--json",
            "--run-dir",
        ])
        .arg(dir.join("r6"))
        .output()
        .expect("run live valid --expected-release-sha256");
    assert!(
        out_good_sha.status.success(),
        "valid --expected-release-sha256 must pass: stderr={}",
        String::from_utf8_lossy(&out_good_sha.stderr)
    );

    // 5. P0-15: Tampered `--venues-root` against sealed Stage 0 `release.json` MUST FAIL CLOSED!
    let tampered_venues = dir.join("tampered-venues");
    copy_dir_recursive_cli(&venues_src, &tampered_venues);
    let touched = tampered_venues.join("selector-022c0d9f-family/touched.json");
    let mut bytes = fs::read(&touched).expect("read touched.json");
    bytes.push(b'\n');
    fs::write(&touched, &bytes).expect("tamper touched.json");
    let out_tampered_venues = Command::new(bin_path())
        .env_remove("SEARCHER_DRY_RUN")
        .args([
            "accept",
            "--verify-ready-only",
            "--ready-dir",
            STAGE0_ACCEPTANCE_PKG,
            "--expected-release-sha256",
            EXPECTED_RELEASE_SHA256,
            "--venues-root",
        ])
        .arg(&tampered_venues)
        .arg("--run-dir")
        .arg(dir.join("r7"))
        .output()
        .expect("run accept tampered venues-root");
    assert!(
        !out_tampered_venues.status.success(),
        "tampered --venues-root must fail closed"
    );
    assert!(
        String::from_utf8_lossy(&out_tampered_venues.stderr).contains("SHA-256 mismatch"),
        "stderr={}",
        String::from_utf8_lossy(&out_tampered_venues.stderr)
    );

    // 6. P0-17: CLI `--anchor-block` mismatching continuation block (26708786) MUST FAIL CLOSED!
    let out_anchor_mismatch = Command::new(bin_path())
        .env_remove("SEARCHER_DRY_RUN")
        .args([
            "accept",
            "--ready-dir",
            STAGE0_ACCEPTANCE_PKG,
            "--seed-continuation-dir",
            STAGE0_CONT_DIR,
            "--expected-release-sha256",
            EXPECTED_RELEASE_SHA256,
            "--anchor-block",
            "26700000",
            "--run-dir",
        ])
        .arg(dir.join("r8"))
        .output()
        .expect("run accept mismatched --anchor-block");
    assert!(
        !out_anchor_mismatch.status.success(),
        "mismatched --anchor-block must fail closed"
    );
    assert!(
        String::from_utf8_lossy(&out_anchor_mismatch.stderr).contains("anchor block mismatch"),
        "stderr={}",
        String::from_utf8_lossy(&out_anchor_mismatch.stderr)
    );

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn stage0_cli_accept_json_positive_and_enforce_active_missing_prior_fails_closed() {
    const EXPECTED_RELEASE_SHA256: &str =
        "f455f6fd8ae18fac99ca4966c14bc75ece73e6ac0275ad1bda9408ad5e0af291";
    const STAGE0_CONT_DIR: &str =
        "/opt/mev-cloud/golden-stage0/r20261225-729c7db1/package-b-dryrun/price-continuation";
    const PACKAGE_A3_DIR: &str =
        "/opt/mev-cloud/golden-stage0/r20261225-729c7db1/package-a-accept-protocols";
    const PACKAGE_B_STATE_DIR: &str =
        "/mnt/reth/golden-stage0-state/r20261225-729c7db1/package-b-state-fixture";
    const RECENT_100B_LOGS_DIR: &str =
        "/mnt/reth/golden-stage0-state/r20261225-729c7db1/recent-100b-logs-fixture";

    let dir = unique_temp_dir("cli_accept_pos_neg");

    // Build the 106 fully-verified prior-active selectors from frozen Stage 0 `activation.json`,
    // separating out the 2 selectors whose frozen 729c7db1 artifacts genuinely lack strict R2 proof:
    // - `0xbc25cf77` (P0-19): frozen claim receipt omits numeric conservation fields (`naturalSurplusRaw` / `actualClaimedRaw`)
    // - `0x7328333b` (P0-16): frozen receipt only had `standbyZeroHit=true` at block 26656516,
    //   became quoted at 26708786, and `backrun-replay-cache.json` omits `semanticVersion` (None)!
    // Both are explicitly verified to fail closed under `--enforce-active` in Case 1b below.
    let act_json: serde_json::Value = serde_json::from_str(
        &fs::read_to_string(
            Path::new(STAGE0_ACCEPTANCE_PKG).join("acceptance/activation.json"),
        )
        .expect("read stage0 activation.json"),
    )
    .expect("parse stage0 activation.json");
    let verified_prior_active: Vec<String> = act_json["activeSelectors"]
        .as_array()
        .expect("activeSelectors array")
        .iter()
        .filter_map(|v| v.as_str().map(|s| s.to_ascii_lowercase()))
        .filter(|s| s != "0xbc25cf77" && s != "0x7328333b")
        .collect();
    assert_eq!(verified_prior_active.len(), 106);
    let verified_prior_csv = verified_prior_active.join(",");

    // 1. Positive `mev-searcher accept --json --enforce-active --expected-release-sha256 ...`:
    //    must exit 0 on all 106 fully-verified prior-active selectors, emit >= 95,581 quoted
    //    edges, >= 108 passed families (110/126), rule3Passed == 118, rule4Passed == 126,
    //    honestly report `claimsPassed == false` on frozen 729c7db1 (P0-19), and
    //    failedActiveSelectors == []!
    let pos_run = dir.join("pos");
    let pos_out = Command::new(bin_path())
        .env_remove("SEARCHER_DRY_RUN")
        .env("MEV_ACCEPTANCE_ORIG_ACTIVE", &verified_prior_csv)
        .args([
            "accept",
            "--ready-dir",
            STAGE0_ACCEPTANCE_PKG,
            "--seed-continuation-dir",
            STAGE0_CONT_DIR,
            "--package-b-state-fixture",
            PACKAGE_B_STATE_DIR,
            "--recent-100b-logs-fixture",
            RECENT_100B_LOGS_DIR,
            "--acceptance-root",
            PACKAGE_A3_DIR,
            "--expected-release-sha256",
            EXPECTED_RELEASE_SHA256,
            "--enforce-active",
            "--json",
            "--run-dir",
        ])
        .arg(&pos_run)
        .output()
        .expect("run positive mev-searcher accept --json");
    assert!(
        pos_out.status.success(),
        "positive mev-searcher accept --json failed:\nstdout={}\nstderr={}",
        String::from_utf8_lossy(&pos_out.stdout),
        String::from_utf8_lossy(&pos_out.stderr)
    );
    let summary: serde_json::Value =
        serde_json::from_slice(&pos_out.stdout).expect("parse accept --json stdout");
    assert_eq!(summary["mode"], "accept");
    assert_eq!(summary["anchorBlock"], 26_708_786);
    assert!(summary["quotedEdgeCount"].as_u64().unwrap_or(0) >= 95_581);
    assert!(summary["passedFamilies"].as_u64().unwrap_or(0) >= 108);
    assert_eq!(summary["rule4Passed"], 126);
    assert_eq!(summary["claimsPassed"], false);
    assert_eq!(
        summary["failedActiveSelectors"]
            .as_array()
            .map(Vec::len)
            .unwrap_or(999),
        0
    );

    // 1b. P0-16 + P0-19 Honest Fail-Closed CLI: enforcing BOTH `0xbc25cf77` (legacy claim receipt
    //     omitting numeric conservation evidence) AND `0x7328333b` (legacy unversioned
    //     `backrun-replay-cache.json` entry omitting `semanticVersion`) MUST fail closed under
    //     `--enforce-active` rather than synthesizing PASS!
    let claim_neg_run = dir.join("neg_unverified_p016_p019");
    let claim_neg_out = Command::new(bin_path())
        .env_remove("SEARCHER_DRY_RUN")
        .env("MEV_ACCEPTANCE_ORIG_ACTIVE", "0xbc25cf77,0x7328333b")
        .args([
            "accept",
            "--ready-dir",
            STAGE0_ACCEPTANCE_PKG,
            "--seed-continuation-dir",
            STAGE0_CONT_DIR,
            "--package-b-state-fixture",
            PACKAGE_B_STATE_DIR,
            "--recent-100b-logs-fixture",
            RECENT_100B_LOGS_DIR,
            "--acceptance-root",
            PACKAGE_A3_DIR,
            "--expected-release-sha256",
            EXPECTED_RELEASE_SHA256,
            "--enforce-active",
            "--json",
            "--run-dir",
        ])
        .arg(&claim_neg_run)
        .output()
        .expect("run accept --enforce-active on legacy unverified claim & cache selectors");
    assert!(
        !claim_neg_out.status.success(),
        "P0-16/P0-19: unverified 0xbc25cf77 & 0x7328333b MUST fail closed under --enforce-active"
    );
    let claim_neg_stderr = String::from_utf8_lossy(&claim_neg_out.stderr);
    assert!(
        claim_neg_stderr.contains("--enforce-active failed")
            && claim_neg_stderr.contains("0xbc25cf77")
            && claim_neg_stderr.contains("0x7328333b"),
        "stderr={claim_neg_stderr}"
    );

    // 2. P0-14 Negative CLI: `--enforce-active` when a prior-active selector (`0xdeadbeef`)
    //    is MISSING from the acceptance report MUST fail closed and exit non-zero!
    let neg_run = dir.join("neg_missing_prior");
    let neg_out = Command::new(bin_path())
        .env_remove("SEARCHER_DRY_RUN")
        .env("MEV_ACCEPTANCE_ORIG_ACTIVE", "0x022c0d9f,0xdeadbeef")
        .args([
            "accept",
            "--ready-dir",
            STAGE0_ACCEPTANCE_PKG,
            "--seed-continuation-dir",
            STAGE0_CONT_DIR,
            "--package-b-state-fixture",
            PACKAGE_B_STATE_DIR,
            "--recent-100b-logs-fixture",
            RECENT_100B_LOGS_DIR,
            "--acceptance-root",
            PACKAGE_A3_DIR,
            "--expected-release-sha256",
            EXPECTED_RELEASE_SHA256,
            "--enforce-active",
            "--json",
            "--run-dir",
        ])
        .arg(&neg_run)
        .output()
        .expect("run negative mev-searcher accept --enforce-active with missing prior selector");
    assert!(
        !neg_out.status.success(),
        "missing prior-active selector MUST exit non-zero under --enforce-active"
    );
    let neg_stderr = String::from_utf8_lossy(&neg_out.stderr);
    assert!(
        neg_stderr.contains("--enforce-active failed") && neg_stderr.contains("0xdeadbeef"),
        "stderr={neg_stderr}"
    );

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn wave_r4_replay_writes_all_eight_owned_artifacts_gap_report_and_verified_manifest_and_broadcast_gates() {
    const STAGE0_CONT_DIR: &str =
        "/opt/mev-cloud/golden-stage0/r20261225-729c7db1/package-b-dryrun/price-continuation";
    const STAGE0_DRYRUN_DIR: &str =
        "/opt/mev-cloud/golden-stage0/r20261225-729c7db1/package-b-dryrun";
    const PACKAGE_B_STATE_DIR: &str =
        "/mnt/reth/golden-stage0-state/r20261225-729c7db1/package-b-state-fixture";

    assert!(Path::new(STAGE0_ACCEPTANCE_PKG).is_dir());
    assert!(Path::new(STAGE0_CONT_DIR).is_dir());
    assert!(Path::new(PACKAGE_B_STATE_DIR).is_dir());

    // 1. Offline Wave R4 `mev-searcher replay --mode sequential|wall-1x` + `--emit-gap-report` +
    //    `--emit-wide-cap-recall`: writes ALL 8 owned artifacts + `gap-report-v2.json` +
    //    `wide-cap-2000-recall.json` + `run-artifacts-manifest.json` while leaving all 7
    //    harness-owned sentinels untouched!
    for mode in ["sequential", "wall-1x"] {
        let dir = unique_temp_dir(&format!("w4_replay_{mode}"));
        seed_harness_sentinels(&dir);

        let out = Command::new(bin_path())
            .env_remove("SEARCHER_DRY_RUN")
            .env_remove("SEARCHER_SUBMIT")
            .env_remove("MEV_EXPECTED_RELEASE_SHA256")
            .args([
                "replay",
                "--mode",
                mode,
                "--ready-dir",
                STAGE0_ACCEPTANCE_PKG,
                "--expected-release-sha256",
                STAGE0_EXPECTED_RELEASE_SHA256,
                "--replay-frames-dir",
                STAGE0_DRYRUN_DIR,
                "--orderflow-journal-dir",
                &format!("{STAGE0_DRYRUN_DIR}/orderflow-journal"),
                "--package-b-state-fixture",
                PACKAGE_B_STATE_DIR,
                "--seed-continuation-dir",
                STAGE0_CONT_DIR,
                "--from-block",
                "26708683",
                "--to-block",
                "26708685",
                "--emit-gap-report",
                "--emit-wide-cap-recall",
                "--json",
                "--run-dir",
            ])
            .arg(&dir)
            .output()
            .expect("spawn mev-searcher replay");
        assert!(
            out.status.success(),
            "replay mode={mode} failed:\nstdout={}\nstderr={}",
            String::from_utf8_lossy(&out.stdout),
            String::from_utf8_lossy(&out.stderr)
        );

        let summary: serde_json::Value =
            serde_json::from_slice(&out.stdout).expect("parse replay --json stdout");
        assert_eq!(summary["mode"], "replay");
        assert_eq!(summary["dryRun"], true);
        assert_eq!(summary["blockEvents"], 3);
        assert_eq!(summary["shutdownPhases"], 5);
        assert_eq!(summary["hadGap"], false);
        assert_eq!(summary["manifestWritten"], true);
        assert_eq!(summary["gapReportWritten"], true);

        // ALL 8 Stage 6.5.4 owned artifacts MUST exist on disk!
        for rel in SEARCHER_OWNED_ARTIFACTS {
            assert!(
                dir.join(rel).exists(),
                "replay mode={mode} missing owned artifact '{rel}'"
            );
        }
        assert!(dir.join("gap-report-v2.json").is_file());
        assert!(dir.join("wide-cap-2000-recall.json").is_file());
        assert!(dir.join("run-artifacts-manifest.json").is_file());
        assert!(!dir.join("routes.jsonl.lock").exists());

        // Manifest MUST verify cleanly fail-closed!
        let manifest = verify_run_artifacts_manifest(&dir)
            .expect("replay run-artifacts-manifest.json must verify cleanly");
        assert!(!manifest.had_gap);
        assert!(manifest.orderflow_journal.clean);
        assert!(manifest.required_artifacts.contains(&"gap-report-v2.json".to_string()));
        assert!(manifest
            .required_artifacts
            .contains(&"wide-cap-2000-recall.json".to_string()));

        // Negative tamper check: deleting `flight-recorder/index.sqlite` fails verification!
        fs::remove_file(dir.join("flight-recorder/index.sqlite")).expect("delete sqlite");
        assert!(
            verify_run_artifacts_manifest(&dir).is_err(),
            "deleting index.sqlite must fail verify_run_artifacts_manifest"
        );

        assert_harness_sentinels_untouched(&dir);
        let _ = fs::remove_dir_all(&dir);
    }

    // 2. Subprocess Stage 6.5 `live --broadcast` fail-closed checks (NEVER touches network!)
    let bc_dir = unique_temp_dir("w4_broadcast_neg");
    let unarmed_sess = bc_dir.join("unarmed.json");
    fs::write(
        &unarmed_sess,
        r#"{"sessionId":"s1","maxBlocks":5,"maxSpendWei":"10000000000000000","expiresAtMs":4102444800000,"armed":false}"#,
    )
    .expect("write unarmed session");

    let out_bc_no_session = Command::new(bin_path())
        .env_remove("SEARCHER_DRY_RUN")
        .env_remove("SEARCHER_LIVE_SESSION_PATH")
        .args([
            "live",
            "--broadcast",
            "--confirm-stage65-broadcast",
            "--ready-dir",
            STAGE0_ACCEPTANCE_PKG,
            "--expected-release-sha256",
            STAGE0_EXPECTED_RELEASE_SHA256,
            "--coinbase-tipper",
            "0x1111111111111111111111111111111111111111",
            "--run-dir",
        ])
        .arg(bc_dir.join("r_nosess"))
        .output()
        .expect("run live --broadcast without bounded session");
    assert!(!out_bc_no_session.status.success());
    assert!(
        String::from_utf8_lossy(&out_bc_no_session.stderr).contains("--bounded-live-session"),
        "stderr={}",
        String::from_utf8_lossy(&out_bc_no_session.stderr)
    );

    let out_bc_unarmed = Command::new(bin_path())
        .env_remove("SEARCHER_DRY_RUN")
        .args([
            "live",
            "--broadcast",
            "--confirm-stage65-broadcast",
            "--ready-dir",
            STAGE0_ACCEPTANCE_PKG,
            "--expected-release-sha256",
            STAGE0_EXPECTED_RELEASE_SHA256,
            "--coinbase-tipper",
            "0x1111111111111111111111111111111111111111",
            "--bounded-live-session",
        ])
        .arg(&unarmed_sess)
        .arg("--run-dir")
        .arg(bc_dir.join("r_unarmed"))
        .output()
        .expect("run live --broadcast with unarmed session");
    assert!(!out_bc_unarmed.status.success());
    assert!(
        String::from_utf8_lossy(&out_bc_unarmed.stderr).contains("not armed"),
        "stderr={}",
        String::from_utf8_lossy(&out_bc_unarmed.stderr)
    );

    let _ = fs::remove_dir_all(&bc_dir);
}
