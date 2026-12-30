//! Stage 1 comprehensive telemetry, journal, `rusqlite` `index.sqlite`, `.frbin` gzip,
//! `gap-report-v2.json`, Stage 6.5.4 ordered 5-step `SIGTERM` drain, and real-tool (`latency.py`,
//! `C08`, Node 26 `node:sqlite`) verification suite.

#![forbid(unsafe_code)]

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::thread;
use std::time::Duration;

use indexmap::IndexMap;
use mev_contracts::{
    BlockTimingRecord, EntryMode, JournalRunIdentity, RecordedAmountExecutionStatus,
    RecordedAmountPhase, RecordedCycleAmountFact, RecordedCycleExecutionFact, RecordedCycleMode,
    RecordedEnumCandidateFact, RecordedEvaluationFacts, RecordedR2QuoteFact, RecordedR2QuoteSource,
    RunDirContract, RuntimeClock, ShutdownPhase, StreamFrameSnapshot, StreamVenueSnapshot,
    SystemClock, TelemetryAndJournal, VirtualClock, WaveChannelKind, WaveDisposition,
    WaveDispositionKind, DEFAULT_BOMBORA_FEE_RECIPIENT, HARNESS_OWNED_ARTIFACTS,
};
use mev_core::flight_recorder::{
    encode_victim_key_prefix, FlightEvent, SourceKind, StageId, StallCode, FLAG_PAYLOAD_JSON,
    FLAG_TERMINAL,
};
use mev_core::telemetry::{
    assert_not_harness_owned, compress_frbin_segments_gzip, decode_orderflow_buffer_with_stats,
    encode_orderflow_record, format_bootstrap_mode_line, format_utc_iso8601_ms,
    parse_state_stream_log_kv, read_frbin_segment, read_orderflow_journal_dir, redact_ws_url,
    scrub_log_secrets, validate_journal_identity, validate_rpc_error_reason,
    verify_run_artifacts_manifest, write_frbin_segment, EffectiveMidProgress, FlightRecorderSqlite,
    FrameCompletionRecord, GapReportV2, OrderflowDropReason, OrderflowHeadFlags,
    OrderflowJournalCloseReceipt, OrderflowJournalRecord, OrderflowJournalWriter,
    OrderflowTxSource, RouteTelemetryRecord, StateStreamEvalOutcome, StateStreamLogRecord,
    StateStreamShadowRecord, UnifiedTelemetryConfig, UnifiedTelemetrySink, WideCap2000RecallReport,
    WideCapMatchedFrame, WideCapNonAdaptedEntry, WideCapRecallOpportunity, GAP_REPORT_V2_SCHEMA,
    RUN_ARTIFACTS_MANIFEST_FILENAME, RUN_ARTIFACTS_MANIFEST_SCHEMA, STATE_STREAM_LOG_PREFIX,
    WIDE_CAP_2000_RECALL_SCHEMA,
};

fn unique_temp_dir(label: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "mev_stage1_telemetry_{label}_{}_{}",
        std::process::id(),
        SystemClock.now_unix_ms()
    ));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).expect("create temp test dir");
    dir
}

fn sample_identity() -> JournalRunIdentity {
    JournalRunIdentity {
        release_commit: "729c7db18cdd87782a9bab4267bd07263314796a".to_string(),
        l0_pricing_kernel_id:
            "8f34954d28ee247378cf225a7420c31b8d109a5d801cbe07c59811f8d1ae4562".to_string(),
        l1_family_fingerprint:
            "6cb19adf4c6e90dd8ce0083ad5b31544f35e33c898246c439a39e573f7522167".to_string(),
        runtime_input_edge_sha256:
            "f6cc3ed070b7b8de72e09330cc8ebc63b5e09c03a2b62ec80fab5ff7e7914930".to_string(),
        botvm_address: "0xc02fc3e648d963f146f60bceb3c5a5488eb333e9".to_string(),
        botvm_code_hash:
            "0x1a62607778fe3c1c1af0a32626e39ed53d7141cc3cae1554f0fe6a835003c914".to_string(),
    }
}

#[test]
fn live_log_formatter_parity_and_forbids_unclassified_outcomes() {
    // 1. Legacy unclassified `no_profitable_opportunity` MUST be rejected
    let err = StateStreamEvalOutcome::parse_strict("no_profitable_opportunity")
        .expect_err("no_profitable_opportunity must fail closed");
    assert!(err.contains("forbidden unclassified outcome"), "err={err}");

    // 2. Non-candidate outcomes rejected when cycles > 0
    assert!(StateStreamEvalOutcome::NoOverlayCycles.validate_for_cycles(1).is_err());
    assert!(StateStreamEvalOutcome::NoParentHead.validate_for_cycles(1).is_err());
    assert!(StateStreamEvalOutcome::ProfitableOpportunity.validate_for_cycles(0).is_err());

    // 3. rpc_error reason validation (`abc-journal.ts::checkError`)
    assert!(validate_rpc_error_reason("stale_tip:parent=26708684,mdbx_block=26708683").is_ok());
    assert!(validate_rpc_error_reason("unknown").is_err());
    assert!(validate_rpc_error_reason("rpc_error").is_err());
    assert!(validate_rpc_error_reason("stale_tip:   ").is_err());

    // 4. Secret/URL redaction (`abc-journal.ts::sanitized`)
    assert_eq!(
        redact_ws_url("wss://us-rpc.bombora.build/ws/pamm_quote_stream_v2?token=DO_NOT_LEAK_TOKEN"),
        "wss://us-rpc.bombora.build"
    );
    let scrubbed = scrub_log_secrets(
        "err Authorization: Bearer superSecret123 api_key=abc123 DO_NOT_LEAK_TOKEN wss://host.io/p?token=x",
    );
    assert!(!scrubbed.contains("superSecret123"));
    assert!(!scrubbed.contains("abc123"));
    assert!(!scrubbed.contains("DO_NOT_LEAK_TOKEN"));

    // 5. Canonical state-stream line contains mandatory prefix and all `latency.py` fields
    let rec = StateStreamLogRecord {
        stream_name: "bombora".into(),
        connection_epoch: 1,
        target_block: 26_708_685,
        seq: 42,
        outcome: StateStreamEvalOutcome::ProfitableOpportunity,
        venues: 12,
        slots: 105,
        probed: 245,
        cycles: 112,
        r2_cap: 0,
        r2_ms: 6.5,
        enum_ms: 12.2,
        r3a_ms: 8.4,
        r3a_build_ms: 0.4,
        r3a_rust_ms: 7.8,
        total_ms: 27.5,
        closure_fallback: false,
        received_at_ms: 1_798_000_000_100,
        queued_at_ms: 1_798_000_000_100,
        eval_started_at_ms: 1_798_000_000_102,
        first_wave_ready_at_ms: Some(1_798_000_000_130),
        r2_cache_hit: Some(47),
        r2_wit_hit: Some(12),
        r2_dirty: Some(10),
        r2_loc_hit: Some(40),
        r2_loc_ms: Some(4.1),
        r3a_trials: Some(8),
        best_gross_wei: Some("214516656426281".into()),
        gas_used: Some(708_321),
        reason: None,
    };
    let line = rec.format_line().expect("format line");
    assert!(line.starts_with(STATE_STREAM_LOG_PREFIX));
    let kv = parse_state_stream_log_kv(&line);
    assert_eq!(kv.get("stream").map(String::as_str), Some("bombora"));
    assert_eq!(kv.get("outcome").map(String::as_str), Some("profitable_opportunity"));
    assert_eq!(kv.get("r2Cap").map(String::as_str), Some("0"));
    assert_eq!(kv.get("cycles").map(String::as_str), Some("112"));
    assert_eq!(kv.get("firstWaveReadyAtMs").map(String::as_str), Some("1798000000130"));

    // 6. Identical bootstrap marker across all 3 modes
    for mode in [EntryMode::Live, EntryMode::Replay, EntryMode::Accept] {
        let mline = format_bootstrap_mode_line(mode, true, "run-xyz");
        assert!(mline.contains("SEARCHER_DRY_RUN=1 dryRun=true"));
    }

    // 7. Identity validation catches invalid fields
    assert!(validate_journal_identity("run-1", 1, &sample_identity()).is_ok());
    let mut bad = sample_identity();
    bad.botvm_address = "not-an-address".into();
    assert!(validate_journal_identity("run-1", 1, &bad).is_err());
    assert!(validate_journal_identity("unknown", 1, &sample_identity()).is_err());
}

#[test]
fn orderflow_journal_48b_codec_matches_golden_stage0_segment_and_roundtrips() {
    // Part A: Byte-exact decode -> re-encode verification against REAL Stage 0 golden segment
    let golden_seg = Path::new(
        "/opt/mev-cloud/golden-stage0/r20261225-729c7db1/package-b-dryrun/orderflow-journal/segment-26708608.bin",
    );
    if golden_seg.exists() {
        let raw = fs::read(golden_seg).expect("read golden orderflow segment");
        let stats = decode_orderflow_buffer_with_stats(&raw);
        assert_eq!(stats.truncated_tail_bytes, 0, "golden segment has truncated tail");
        assert_eq!(stats.invalid_records_skipped, 0, "golden segment had invalid records");
        assert!(stats.records.len() > 1_000, "expected >1000 golden records");

        let mut reencoded = Vec::with_capacity(raw.len());
        for rec in &stats.records {
            reencoded.extend_from_slice(&encode_orderflow_record(rec));
        }
        assert_eq!(
            reencoded, raw,
            "Rust 48B orderflow encoder MUST match TS golden segment byte-for-byte"
        );
    }

    // Part B: Write, seal, flush, verify 0600 perms, integrity seal kind=7, and close receipt
    let dir = unique_temp_dir("orderflow");
    let of_dir = dir.join("orderflow-journal");
    let receipt_top = dir.join("orderflow-journal-close-receipt.json");
    let receipt_nested = of_dir.join("orderflow-journal-close-receipt.json");

    let mut writer =
        OrderflowJournalWriter::open(of_dir.clone(), "run-orderflow-001".to_string())
            .expect("open orderflow writer");
    writer
        .record_head_observed(
            26_708_684,
            [0xaa; 32],
            OrderflowHeadFlags {
                mev_blocker_connected: true,
                public_mempool_connected: true,
                state_stream_bombora_connected: true,
                state_stream_titan_eu_connected: true,
                servo_connected: true,
                mev_share_connected: true,
                ..OrderflowHeadFlags::default()
            },
            1_798_000_000_000,
        )
        .expect("record head");
    writer
        .record_tx_admitted(26_708_684, OrderflowTxSource::MevBlocker, [0x11; 32], 1_798_000_000_010)
        .expect("record tx admitted");
    writer
        .record_tx_filtered_drop(
            26_708_684,
            OrderflowTxSource::PublicMempool,
            OrderflowDropReason::UnmatchedAddress,
            [0x22; 32],
            1_798_000_000_020,
        )
        .expect("record tx drop");
    let added = writer
        .record_state_stream_frame_addresses(
            26_708_685,
            "bombora",
            &["0x1111111111111111111111111111111111111111".to_string()],
            &["0x1111111111111111111111111111111111111111".to_string()],
            &[
                "0x1111111111111111111111111111111111111111".to_string(),
                "0x3333333333333333333333333333333333333333".to_string(),
            ],
            1_798_000_000_050,
        )
        .expect("record ss addrs");
    // 0x1111 priced + 0x1111 stateDiff + 0x3333 withdrawn (0x1111 withdrawn skipped since active!)
    assert_eq!(added, 3);

    let receipt = writer
        .close_and_persist_receipts(
            1_798_000_001_000,
            false,
            &[receipt_top.as_path(), receipt_nested.as_path()],
        )
        .expect("close orderflow");
    assert!(receipt.clean);
    assert_eq!(receipt.flush_errors, 0);
    assert_eq!(receipt.dropped_by_overflow, 0);
    assert_eq!(receipt.records_queued, receipt.records_written);
    assert_eq!(receipt.last_sealed_head_block, Some(26_708_684));
    assert!(receipt_top.exists());
    assert!(receipt_nested.exists());

    // Verify decoded segment has `BlockWindowSealed` + `BlockWindowIntegrity` (kind=7)
    let read_back = read_orderflow_journal_dir(&of_dir).expect("read back orderflow dir");
    assert_eq!(read_back.truncated_tail_bytes, 0);
    assert_eq!(read_back.invalid_records_skipped, 0);
    assert!(read_back
        .records
        .iter()
        .any(|r| matches!(r, OrderflowJournalRecord::BlockWindowSealed { .. })));
    assert!(read_back
        .records
        .iter()
        .any(|r| matches!(r, OrderflowJournalRecord::BlockWindowIntegrity { .. })));

    let parsed_receipt: OrderflowJournalCloseReceipt =
        serde_json::from_str(&fs::read_to_string(&receipt_top).expect("read receipt"))
            .expect("parse receipt");
    assert_eq!(parsed_receipt.schema, "orderflow-journal-close-receipt/v1");
    assert!(parsed_receipt.clean);

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn frbin_gzip_roundtrip_and_rusqlite_index_matches_golden_schema_and_node_sqlite() {
    let dir = unique_temp_dir("frbin_sqlite");
    let fr_dir = dir.join("flight-recorder");

    let ev1 = FlightEvent {
        trace_id: 10_001,
        timestamp_ns: 1_798_000_000_100_000_000,
        elapsed_us: 250,
        target_block: 26_708_685,
        stage_id: StageId::S0Ingress as u8,
        source_kind: SourceKind::BomboraStateStream as u8,
        stall_code: StallCode::Ok as u16,
        flags: FLAG_PAYLOAD_JSON,
        victim_key_prefix: encode_victim_key_prefix("bombora:1"),
        payload: br#"{"streamName":"bombora","seq":1,"connectionEpoch":1,"outcome":"profitable_opportunity"}"#
            .to_vec(),
    };
    let ev2 = FlightEvent {
        trace_id: 10_001,
        timestamp_ns: 1_798_000_000_103_000_000,
        elapsed_us: 3100,
        target_block: 26_708_685,
        stage_id: StageId::S9SignWire as u8,
        source_kind: SourceKind::BomboraStateStream as u8,
        stall_code: StallCode::SubmittedToBuilder as u16,
        flags: FLAG_PAYLOAD_JSON | FLAG_TERMINAL,
        victim_key_prefix: encode_victim_key_prefix("bombora:1"),
        payload: br#"{"streamName":"bombora","seq":1,"connectionEpoch":1,"outcome":"profitable_opportunity","winningWave":{"grossProfitWei":"20000000000000000","expectedNetProfitWei":"15000000000000000"}}"#
            .to_vec(),
    };

    // Write segment 1 uncompressed (.frbin) and segment 2 gzip-compressed (.frbin.gz)
    let seg1 = fr_dir.join("traces-000001.frbin");
    let seg2 = fr_dir.join("traces-000002.frbin.gz");
    write_frbin_segment(&seg1, std::slice::from_ref(&ev1), ev1.timestamp_ns, false)
        .expect("write raw frbin");
    write_frbin_segment(&seg2, std::slice::from_ref(&ev2), ev2.timestamp_ns, true)
        .expect("write gzip frbin");

    // Verify both read back cleanly
    assert_eq!(read_frbin_segment(&seg1).expect("read seg1").len(), 1);
    assert_eq!(read_frbin_segment(&seg2).expect("read seg2").len(), 1);

    // Rebuild index.sqlite from both segments
    let summary = FlightRecorderSqlite::rebuild_from_frbin_dir(&fr_dir).expect("rebuild sqlite");
    assert_eq!(summary.indexed_events, 2);
    assert_eq!(summary.distinct_traces, 1);
    assert_eq!(summary.stall_counts.get("SUBMITTED_TO_BUILDER"), Some(&1));

    // Verify archival gzip compression works on remaining raw segment
    let (comp_cnt, _) = compress_frbin_segments_gzip(&fr_dir).expect("compress gzip");
    assert_eq!(comp_cnt, 1);
    assert!(fr_dir.join("traces-000001.frbin.gz").exists());
    assert!(!seg1.exists());

    // Verify host Node 26 `node:sqlite` reads our `rusqlite` DB cleanly & checks exact schema/indexes
    let db_path = fr_dir.join("index.sqlite");
    let node_check = Command::new("node")
        .arg("-e")
        .arg(
            r#"
            const { DatabaseSync } = require('node:sqlite');
            const assert = require('node:assert/strict');
            const db = new DatabaseSync(process.argv[1], { readOnly: true });
            const cols = db.prepare('PRAGMA table_info(trace_events)').all().map(r => r.name);
            assert.deepEqual(cols, [
              'id','trace_id','timestamp_ns','elapsed_us','target_block','stage_id','stage_name',
              'source_kind','source_name','stall_code','stall_name','is_terminal','victim_key',
              'victim_tx_hash','stream_name','stream_seq','outcome','gross_wei','net_wei',
              'onchain_winner_tx','postmortem_verdict','payload_json'
            ]);
            const idxs = db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='trace_events' ORDER BY name").all().map(r => r.name);
            assert.deepEqual(idxs, [
              'idx_te_stall_code','idx_te_stream_seq','idx_te_target_block','idx_te_trace_id','idx_te_victim_tx'
            ]);
            const rows = db.prepare('SELECT stage_name, source_name, stall_name, gross_wei, net_wei FROM trace_events ORDER BY id').all();
            assert.equal(rows.length, 2);
            assert.equal(rows[0].stage_name, 'S0_INGRESS');
            assert.equal(rows[0].source_name, 'bombora');
            assert.equal(rows[1].stage_name, 'S9_SIGN_WIRE');
            assert.equal(rows[1].gross_wei, '20000000000000000');
            assert.equal(rows[1].net_wei, '15000000000000000');
            db.close();
            "#,
        )
        .arg(&db_path)
        .output()
        .expect("invoke node:sqlite verification");
    assert!(
        node_check.status.success(),
        "Node 26 node:sqlite verification failed:\nstdout={}\nstderr={}",
        String::from_utf8_lossy(&node_check.stdout),
        String::from_utf8_lossy(&node_check.stderr)
    );

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn stage654_ordered_5_step_shutdown_drains_in_flight_and_leaves_harness_files_untouched() {
    let dir = unique_temp_dir("shutdown_5step");

    // Pre-populate ALL 7 harness-owned files with sentinel content to prove zero mutation
    for rel in HARNESS_OWNED_ARTIFACTS {
        let p = dir.join(rel);
        fs::write(&p, format!("{{\"sentinel\":\"{rel}\"}}\n")).expect("write harness sentinel");
        assert!(
            assert_not_harness_owned(&dir, &p).is_err(),
            "assert_not_harness_owned must refuse {rel}"
        );
    }

    let base_ms: u64 = 1_798_000_000_000;
    let clock = Arc::new(VirtualClock::new(base_ms));
    let contract = RunDirContract::from_run_dir(&dir);
    let mut cfg = UnifiedTelemetryConfig::full_for_mode(
        contract,
        Arc::clone(&clock) as Arc<dyn RuntimeClock>,
        "run-shutdown-test".to_string(),
        1,
    );
    cfg.drain_timeout = Duration::from_secs(2);
    let sink = Arc::new(UnifiedTelemetrySink::open_with_config(cfg).expect("open sink"));

    sink.emit_bootstrap_mode_marker(EntryMode::Live, true)
        .expect("emit marker");
    sink.emit_state_stream_policy(&sample_identity(), Some("bombora"), None)
        .expect("emit policy");
    sink.write_effective_mid_progress(&EffectiveMidProgress {
        source_block: 26_708_684,
        source_block_hash: format!("0x{}", "aa".repeat(32)),
        generation: 1,
        phase: "completed".into(),
        total_directions: 178_495,
        processed_directions: 178_495,
        pending_directions: 0,
        cancelled_directions: 0,
        successful_directions: 95_581,
        failed_with_revert_evidence: 10_000,
        other_quote_failures: 0,
        reused_directions: 94_000,
        quote_calls_started: 12_000,
        quote_calls_settled: 12_000,
        frontier_directions: 29_000,
        in_flight: 0,
        by_status: IndexMap::from([("quoted".into(), 95_581)]),
        elapsed_ms: 1500,
        observed_at_ms: base_ms,
    })
    .expect("write effective-mid-progress");
    sink.write_route_record(RouteTelemetryRecord {
        record_type: "block_scan_enumeration_solver".into(),
        schema_version: 2,
        run_id: "run-shutdown-test".into(),
        catalog_epoch: 1,
        source_block: 26_708_684,
        source_block_hash: Some(format!("0x{}", "aa".repeat(32))),
        mid_source_block: Some(26_708_684),
        mid_source_block_hash: Some(format!("0x{}", "aa".repeat(32))),
        pricing_mode: Some("effective-mid".into()),
        pass_outcome: "completed".into(),
        pass_reason: None,
        enumeration: vec![],
        exact: vec![],
        planner: vec![],
        solver: vec![],
        encoded_bytes: 0,
    })
    .expect("write route record");
    assert!(dir.join("routes.jsonl.lock").exists());

    // Acquire an in-flight guard on a background thread that finishes after 80ms
    let guard = sink
        .try_begin_in_flight_frame()
        .expect("in-flight guard acquired before shutdown");
    let sink_bg = Arc::clone(&sink);
    let worker = thread::spawn(move || {
        thread::sleep(Duration::from_millis(80));
        // While Step 1 has stopped ingress, no NEW frames may be accepted
        assert!(sink_bg.try_begin_in_flight_frame().is_none());
        drop(guard);
    });

    // Give worker a tiny head start, then execute 5-step shutdown
    thread::sleep(Duration::from_millis(10));
    let report = sink
        .execute_ordered_shutdown_with_hooks(false, || {}, |remaining| {
            assert_eq!(remaining, 0, "in-flight frame must finish draining in Step 2");
            Ok(())
        })
        .expect("ordered 5-step shutdown");
    worker.join().expect("worker joined");

    assert_eq!(report.phases.as_slice(), &ShutdownPhase::ORDERED_SEQUENCE);
    assert!(!report.had_gap);
    assert!(!report.drain_timed_out);
    assert_eq!(report.remaining_in_flight, 0);
    assert!(
        !dir.join("routes.jsonl.lock").exists(),
        "routes.jsonl.lock must be released during Step 3"
    );
    assert!(dir.join("effective-mid-progress.json").exists());
    assert!(dir.join("routes.jsonl").exists());
    assert!(dir.join("orderflow-journal-close-receipt.json").exists());
    assert!(dir.join("orderflow-journal/orderflow-journal-close-receipt.json").exists());
    assert!(dir.join("flight-recorder/index.sqlite").exists());

    // Verify EVERY harness-owned sentinel file remained byte-for-byte untouched
    for rel in HARNESS_OWNED_ARTIFACTS {
        let got = fs::read_to_string(dir.join(rel)).expect("read harness sentinel");
        assert_eq!(
            got,
            format!("{{\"sentinel\":\"{rel}\"}}\n"),
            "harness-owned file {rel} was modified!"
        );
    }

    // Also test honest timeout gap when an in-flight frame fails to drain before deadline
    let dir2 = unique_temp_dir("shutdown_timeout");
    let mut cfg2 = UnifiedTelemetryConfig::full_for_mode(
        RunDirContract::from_run_dir(&dir2),
        Arc::new(VirtualClock::new(base_ms)),
        "run-timeout-test".to_string(),
        1,
    );
    cfg2.drain_timeout = Duration::from_millis(40);
    let sink2 = UnifiedTelemetrySink::open_with_config(cfg2).expect("open sink2");
    sink2
        .emit_state_stream_policy(&sample_identity(), Some("bombora"), None)
        .expect("policy");
    let _stuck_guard = sink2.try_begin_in_flight_frame().expect("stuck guard");
    let report2 = sink2
        .execute_ordered_shutdown_with_hooks(false, || {}, |_| Ok(()))
        .expect("shutdown with timeout");
    assert!(report2.drain_timed_out);
    assert!(report2.had_gap);
    assert_eq!(report2.remaining_in_flight, 1);
    assert_eq!(
        report2.orderflow_receipt.as_ref().map(|r| r.clean),
        Some(false)
    );
    assert_eq!(report2.phases.as_slice(), &ShutdownPhase::ORDERED_SEQUENCE);

    let _ = fs::remove_dir_all(&dir);
    let _ = fs::remove_dir_all(&dir2);
}

#[test]
fn unified_sink_passes_real_host_latency_py_and_full_c08_validators() {
    let wave_abc = Path::new(
        "/home/eunice/Documents/Codex/2026-12-23/edited-unified-replay-and-selector-json/outputs/wave-abc-v25.1-tests/tests",
    );
    let latency_py = wave_abc.join("latency.py");
    let has_host_c08_scripts = latency_py.exists();

    let dir = unique_temp_dir("full_c08_e2e");
    let run_id = "stage1-full-c08-001";
    let base_ts_ms: u64 = 1_798_000_000_000;
    let clock = Arc::new(VirtualClock::new(base_ts_ms));
    let contract = RunDirContract::from_run_dir(&dir);

    let sink = UnifiedTelemetrySink::open_with_config(UnifiedTelemetryConfig::full_for_mode(
        contract,
        Arc::clone(&clock) as Arc<dyn RuntimeClock>,
        run_id.to_string(),
        1,
    ))
    .expect("open unified sink");

    sink.emit_bootstrap_mode_marker(EntryMode::Replay, true)
        .expect("bootstrap marker");
    sink.emit_state_stream_policy(&sample_identity(), Some("bombora"), None)
        .expect("seg-0 policy");

    let parent_block: u64 = 26_708_684;
    let target_block: u64 = 26_708_685;
    let parent_hash_bytes = [0xaa; 32];
    let parent_hash_hex = format!("0x{}", hex::encode(parent_hash_bytes));
    let pool_a = "0x1111111111111111111111111111111111111111";
    let pool_b = "0x2222222222222222222222222222222222222222";
    let weth_hex = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";

    sink.record_orderflow_head_observed(
        parent_block,
        parent_hash_bytes,
        OrderflowHeadFlags {
            state_stream_bombora_connected: true,
            state_stream_titan_eu_connected: true,
            ..OrderflowHeadFlags::default()
        },
    )
    .expect("head observed");

    sink.record_block_timing(&BlockTimingRecord {
        phase: "publication-observer".into(),
        status: "returned".into(),
        source_block: parent_block,
        wall_ms: 2.3,
    })
    .expect("pub observer");
    sink.record_block_timing(&BlockTimingRecord {
        phase: "endpoint-prewarm".into(),
        status: "returned".into(),
        source_block: parent_block,
        wall_ms: 0.5,
    })
    .expect("endpoint prewarm");

    let specs = [
        ("bombora", 1u64, pool_a, StateStreamEvalOutcome::ProfitableOpportunity, 3.1),
        ("titan-eu", 1u64, pool_b, StateStreamEvalOutcome::NetProfitBelowThreshold, 2.5),
        ("bombora", 2u64, pool_a, StateStreamEvalOutcome::NoProfitableAmount, 2.2),
        ("titan-eu", 2u64, pool_b, StateStreamEvalOutcome::ProfitableOpportunity, 3.4),
    ];

    for (idx, (stream, seq, pool, outcome, eval_ms)) in specs.iter().enumerate() {
        let trace_id = 500 + idx as i64;
        let received_at_ms = base_ts_ms + (idx as u64) * 40;
        let eval_started_at_ms = received_at_ms + 1;
        clock.set_ms(eval_started_at_ms + 3);
        let is_profit = *outcome == StateStreamEvalOutcome::ProfitableOpportunity;

        let ws_url = if *stream == "bombora" {
            "wss://us-rpc.bombora.build/ws/pamm_quote_stream_v2?token=DO_NOT_LEAK_TOKEN"
        } else {
            "wss://eu.data.titanbuilder.xyz/ws/pamm_quote_stream_v2?api_key=secret999"
        };

        let mut merged = BTreeMap::new();
        let mut slots = BTreeMap::new();
        slots.insert(format!("0x{:064x}", 1), format!("0x{:064x}", idx + 1));
        merged.insert((*pool).to_string(), slots);

        let snap = StreamFrameSnapshot {
            stream_name: (*stream).to_string(),
            ws_url: ws_url.to_string(),
            connection_epoch: 1,
            seq: *seq,
            target_block: Some(target_block),
            target_slot: Some(11_000_000),
            fee_recipient: Some(DEFAULT_BOMBORA_FEE_RECIPIENT.to_string()),
            has_trusted_metadata: true,
            received_at_ms: received_at_ms as f64,
            earliest_expires_at_ms: (received_at_ms + 5_000) as f64,
            active_venue_count: 1,
            venues: vec![StreamVenueSnapshot {
                venue_key: format!("quote:{pool}"),
                quote_address: Some((*pool).to_string()),
                maker: Some("0x3333333333333333333333333333333333333333".to_string()),
                priced_addresses: vec![(*pool).to_string()],
                state_diff_addresses: vec![(*pool).to_string()],
                state_diff: merged.clone(),
                input_digest: format!("0x{:064x}", idx + 10),
                updated_at_ms: received_at_ms as f64,
                expires_at_ms: (received_at_ms + 5_000) as f64,
            }],
            priced_addresses: vec![(*pool).to_string()],
            state_diff_addresses: vec![(*pool).to_string()],
            withdrawn_addresses: vec![],
            conflicting_addresses: vec![],
            merged_state_diff: merged,
            state_diff_digest: format!("0x{:064x}", idx + 100),
            slot_count: 1,
            venue_input_digests: None,
        };

        // Emit full ingress including L08 `state_stream_priced_addresses`!
        sink.record_state_stream_frame_ingress(
            trace_id,
            &snap,
            ws_url,
            parent_block,
            &parent_hash_hex,
            true,
        )
        .expect("frame ingress");

        let ready_ms = if is_profit {
            Some(eval_started_at_ms + 3)
        } else {
            None
        };
        let disp = if is_profit {
            Some(WaveDisposition {
                stream_name: (*stream).to_string(),
                connection_epoch: 1,
                seq: *seq,
                target_block,
                logical_replacement_uuid: format!("state-stream:{stream}:{target_block}"),
                cancel_gen: 0,
                revision: 1,
                wave_index: 1,
                channel: WaveChannelKind::DryRun,
                kind: WaveDispositionKind::DryRunSignedReady,
                first_wave_ready_at_ms: ready_ms,
                signed_tx_hash: Some(alloy_primitives::B256::repeat_byte(0x55)),
                submission_id: Some(format!("sub-{idx}")),
                reason: None,
                remote_order_unknown: false,
            })
        } else {
            None
        };

        let shadow = if is_profit {
            Some(StateStreamShadowRecord {
                ts: format_utc_iso8601_ms(clock.now_unix_ms() as i64),
                stream_name: (*stream).to_string(),
                snapshot_seq: *seq,
                disposition: "dry_run_logged".into(),
                accepted: true,
                channel: "builder".into(),
                bundle_mode: "state-stream-atomic".into(),
                mode: "dry-run".into(),
                submission_id: format!("sub-{idx}"),
                arb_tx_hash: format!("0x{}", "55".repeat(32)),
                revision: 1,
                signal_id: format!("0x{:064x}", idx + 1),
                target_block,
                replacement_uuid: format!("state-stream:{stream}:{target_block}"),
                wire_replacement_uuid: "18d61fc4-d733-5850-8890-2aae7e170bc9".into(),
                wave: 1,
                bundle_order: vec![format!("0x{}", "55".repeat(32))],
                tx_count: 1,
                reverting_tx_hashes: vec![],
                builders: vec!["bombora".into(), "titan".into()],
                profit_token: weth_hex.into(),
                bribe_mode: "coinbase-transfer".into(),
                amount_in_weth: "1000000000000000000".into(),
                gross_profit_raw: "20000000000000000".into(),
                gross_profit_weth: "20000000000000000".into(),
                base_gas_cost_wei: "3000000000000000".into(),
                coinbase_bid_wei: "12000000000000000".into(),
                net_profit_wei: "15000000000000000".into(),
                gas_used: "210000".into(),
                hops: 2,
                edge_ids: vec!["edge-a".into(), "edge-b".into()],
                eval_ms: *eval_ms,
            })
        } else {
            None
        };

        let facts = RecordedEvaluationFacts {
            r2_quotes: vec![RecordedR2QuoteFact {
                edge_id: "edge-a".into(),
                source: RecordedR2QuoteSource::Probed,
                amount_in: Some("1000000000000000000".into()),
                amount_out: Some("1020000000000000000".into()),
                witnessed_slot_count: Some(1),
                unwitnessed_account_read: Some(false),
                reason: None,
            }],
            enum_table: None,
            enum_candidates: vec![RecordedEnumCandidateFact {
                edge_ids: vec!["edge-a".into(), "edge-b".into()],
                hops: 2,
                in_bucket_rank: 1,
                merged_rank: 1,
                spread_bps: 42.0,
                selected: true,
                filter_reason: None,
            }],
            cycle_executions: vec![RecordedCycleExecutionFact {
                cycle_index: 0,
                route_id: "edge-a->edge-b".into(),
                edge_ids: vec!["edge-a".into(), "edge-b".into()],
                flash_token: weth_hex.into(),
                profit_token: weth_hex.into(),
                mode: RecordedCycleMode::Parametric,
                funding_group_count: Some(1),
                amounts: vec![RecordedCycleAmountFact {
                    amount_in_raw: "1000000000000000000".into(),
                    status: RecordedAmountExecutionStatus::Ok,
                    gross_profit_weth: Some(
                        if is_profit { "20000000000000000" } else { "0" }.into(),
                    ),
                    gross_profit_negative: None,
                    gas_used: Some("210000".into()),
                    est_net_wei: Some(if is_profit { "15000000000000000" } else { "0" }.into()),
                    phase: Some(RecordedAmountPhase::Coarse),
                    reason: None,
                }],
            }],
            compilation: None,
            self_heal: None,
        };

        sink.record_state_stream_frame_complete(&FrameCompletionRecord {
            trace_id,
            stream_name: (*stream).to_string(),
            connection_epoch: 1,
            seq: *seq,
            target_block,
            parent_block,
            parent_block_hash: parent_hash_hex.clone(),
            is_hot_frame: true,
            used_frozen_closure: true,
            log_record: StateStreamLogRecord {
                stream_name: (*stream).to_string(),
                connection_epoch: 1,
                target_block,
                seq: *seq,
                outcome: *outcome,
                venues: 1,
                slots: 1,
                probed: 1,
                cycles: 1,
                r2_cap: 0,
                r2_ms: 0.7,
                enum_ms: 0.8,
                r3a_ms: 1.0,
                r3a_build_ms: 0.1,
                r3a_rust_ms: 0.8,
                total_ms: *eval_ms,
                closure_fallback: false,
                received_at_ms,
                queued_at_ms: received_at_ms,
                eval_started_at_ms,
                first_wave_ready_at_ms: ready_ms,
                r2_cache_hit: Some(0),
                r2_wit_hit: Some(0),
                r2_dirty: Some(1),
                r2_loc_hit: None,
                r2_loc_ms: None,
                r3a_trials: Some(1),
                best_gross_wei: if is_profit {
                    Some("20000000000000000".into())
                } else {
                    None
                },
                gas_used: if is_profit { Some(210_000) } else { None },
                reason: None,
            },
            recording_facts: facts,
            disposition: disp,
            callback_emit_to_ts_enter_ms: if is_profit { Some(0) } else { None },
            shadow_record: shadow,
        })
        .expect("frame complete");
    }

    // Execute clean 5-step shutdown BEFORE building gap-report-v2.json so orderflow & sqlite are committed
    let shutdown_report = sink
        .execute_ordered_shutdown_with_hooks(false, || {}, |_| Ok(()))
        .expect("5-step shutdown");
    assert_eq!(
        shutdown_report.phases.as_slice(),
        &ShutdownPhase::ORDERED_SEQUENCE
    );
    assert!(!shutdown_report.had_gap);

    let gap: GapReportV2 = sink
        .write_gap_report_v2(target_block, target_block, 120, 2, 2, 1)
        .expect("write gap-report-v2.json");
    assert_eq!(gap.schema, GAP_REPORT_V2_SCHEMA);
    gap.verify_stage0_invariants()
        .expect("gap-report-v2 stage0 invariants");
    let manifest = verify_run_artifacts_manifest(&dir)
        .expect("run-artifacts-manifest.json must verify cleanly after C08 E2E");
    assert!(!manifest.had_gap);
    assert!(manifest.orderflow_journal.clean);
    assert!(manifest.required_artifacts.contains(&"gap-report-v2.json".to_string()));

    // Always verify core C08 / latency.py invariants directly in pure Rust (independent of optional external scripts):
    let live_log = fs::read_to_string(dir.join("live.log")).expect("read live.log");
    let ss_lines: Vec<&str> = live_log
        .lines()
        .filter(|l| l.contains("[searcher/state-stream]"))
        .collect();
    assert_eq!(ss_lines.len(), 4, "expected 4 state-stream candidate lines in live.log");
    assert_eq!(
        ss_lines
            .iter()
            .filter(|l| l.contains("outcome=profitable_opportunity"))
            .count(),
        2,
        "expected 2 profitable state-stream lines"
    );
    assert!(
        ss_lines.iter().all(|l| l.contains("r2Cap=0")),
        "all 4 state-stream lines must include r2Cap=0"
    );
    let frames_raw = fs::read_to_string(dir.join("state-stream-frames.jsonl"))
        .expect("read state-stream-frames.jsonl");
    let lifecycle_rows: Vec<serde_json::Value> = frames_raw
        .lines()
        .filter(|l| !l.trim().is_empty())
        .map(|l| serde_json::from_str::<serde_json::Value>(l).expect("parse frame json"))
        .filter(|v| v.get("type").and_then(serde_json::Value::as_str) == Some("frame_lifecycle"))
        .collect();
    assert_eq!(lifecycle_rows.len(), 4, "expected 4 frame_lifecycle records");
    {
        let conn = rusqlite::Connection::open(dir.join("flight-recorder/index.sqlite"))
            .expect("open flight-recorder index.sqlite");
        let s9_count: i64 = conn
            .query_row("SELECT COUNT(*) FROM trace_events WHERE stage_id = 9", [], |r| {
                r.get(0)
            })
            .expect("query S9_SIGN_WIRE count");
        assert_eq!(s9_count, 2, "expected 2 S9_SIGN_WIRE rows in index.sqlite");
        let l08_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM trace_events WHERE payload_json LIKE '%state_stream_priced_addresses%'",
                [],
                |r| r.get(0),
            )
            .expect("query L08 priced addresses count");
        assert!(l08_count >= 4, "expected >= 4 L08 priced address rows, got {l08_count}");
    }

    if has_host_c08_scripts {
    // 1. Run REAL host `latency.py` directly on `live.log`
    let lat_out = Command::new("python3")
        .arg("-B")
        .arg(&latency_py)
        .arg(dir.join("live.log"))
        .output()
        .expect("run latency.py");
    assert!(
        lat_out.status.success(),
        "real latency.py failed: stdout={} stderr={}",
        String::from_utf8_lossy(&lat_out.stdout),
        String::from_utf8_lossy(&lat_out.stderr)
    );
    let lat_json: serde_json::Value =
        serde_json::from_slice(&lat_out.stdout).expect("parse latency.py output");
    assert_eq!(lat_json["candidate100ms"], "PASS");
    assert_eq!(lat_json["stats"]["candidates"], 4);
    assert_eq!(lat_json["stats"]["profitable"], 2);
    assert_eq!(lat_json["stats"].get("unclassified").and_then(|v| v.as_u64()).unwrap_or(0), 0);
    assert_eq!(lat_json["stats"].get("bad_record").and_then(|v| v.as_u64()).unwrap_or(0), 0);
    assert_eq!(lat_json["stats"].get("missing_r2cap").and_then(|v| v.as_u64()).unwrap_or(0), 0);

    // 2. Run REAL host C08 `fullEvidence` + `gap()` (verifies `auditJournal` + `orderflow` binary segments
    //    + `sqlite` `traceCheck` INCLUDING L08 `state_stream_priced_addresses` + `matchPrinted` + `blockBudget`!)
    let repo_root = Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .and_then(Path::parent)
        .expect("repo root");
    let c08_stage = dir.join("c08-stage");
    let test_stage = c08_stage.join("listener/src/searcher/test");
    fs::create_dir_all(&test_stage).expect("create c08 stage");
    let listener_root = {
        let local = repo_root.join("listener");
        if local.join("node_modules/tsx").exists() {
            local
        } else {
            let wt_out = Command::new("git")
                .args(["-C", &repo_root.display().to_string(), "worktree", "list", "--porcelain"])
                .output()
                .ok()
                .filter(|o| o.status.success())
                .map(|o| String::from_utf8_lossy(&o.stdout).to_string())
                .unwrap_or_default();
            wt_out
                .lines()
                .filter_map(|l| l.strip_prefix("worktree "))
                .map(|wt| Path::new(wt.trim()).join("listener"))
                .find(|p| p.join("node_modules/tsx").exists())
                .unwrap_or(local)
        }
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::symlink;
        symlink(
            listener_root.join("node_modules"),
            c08_stage.join("listener/node_modules"),
        )
        .expect("symlink node_modules");
        symlink(
            repo_root.join("listener/package.json"),
            c08_stage.join("listener/package.json"),
        )
        .expect("symlink package.json");
    }
    // Pure Node 26 ephemeral C08 boundary shims (ZERO symlinks into deleted online TS!)
    // so unmodified host `abc-journal.ts` / `abc-evidence.ts` resolve cleanly on Node 26 `node:sqlite`.
    let shim_root = c08_stage.join("listener/src/searcher");
    for sub in ["backrun", "orderflow", "simulator", "detector"] {
        fs::create_dir_all(shim_root.join(sub)).expect("create c08 shim subdir");
    }
    fs::write(
        shim_root.join("backrun/victim-flight-recorder.js"),
        r#"import { DatabaseSync } from "node:sqlite";
export function openNodeSqliteDatabase(dbPath, options = { readOnly: true }) {
  return new DatabaseSync(dbPath, options);
}
"#,
    )
    .expect("write sqlite shim");
    fs::write(
        shim_root.join("orderflow/observed-orderflow-journal.js"),
        r#"const ORDERFLOW_RECORD_VERSION = 1;
const ORDERFLOW_RECORD_BYTES = 48;
const CODE_TO_KIND = {
  1: "head_observed",
  2: "tx_filtered_drop",
  3: "tx_admitted",
  4: "state_stream_address_observed",
  5: "journal_gap_marker",
  6: "block_window_sealed",
  7: "block_window_integrity",
};
const CODE_TO_SEAL_REASON = { 1: "head_advanced", 2: "clean_shutdown" };
const CODE_TO_SOURCE = { 1: "mev-blocker", 2: "public-mempool", 3: "servo", 4: "mev-share" };
const CODE_TO_STREAM = { 1: "bombora", 2: "titan-eu", 3: "other" };
const CODE_TO_ROLE = { 1: "priced", 2: "stateDiff", 3: "withdrawn" };
const CODE_TO_GAP_REASON = { 1: "buffer_overflow", 2: "flush_error" };
const CODE_TO_DROP = {
  0: "none",
  1: "unmatched_address",
  2: "no_target",
  3: "raw_serialize_failed",
  4: "static_gas_filtered",
  5: "queue_dropped",
};
export function normalizeOrderflowStateStreamName(raw) {
  const lower = (raw ?? "").trim().toLowerCase();
  if (lower === "bombora" || lower.includes("bombora")) return "bombora";
  if (lower === "titan-eu" || lower.includes("titan")) return "titan-eu";
  return "other";
}
function decodeRecord(buf, offset) {
  if (offset < 0 || offset + ORDERFLOW_RECORD_BYTES > buf.length) return null;
  if (buf[offset] !== ORDERFLOW_RECORD_VERSION) return null;
  const kind = CODE_TO_KIND[buf[offset + 1]];
  if (!kind) return null;
  const byte2 = buf[offset + 2];
  const byte3 = buf[offset + 3];
  const headBlock = buf.readUInt32BE(offset + 4);
  if (kind === "block_window_integrity") {
    const sealReason = CODE_TO_SEAL_REASON[byte2];
    if (!sealReason || byte3 !== 0x01) return null;
    return Object.freeze({
      kind,
      sealReason,
      headBlock,
      runIdHash64: buf.subarray(offset + 8, offset + 16).toString("hex"),
      recordCount: buf.readUInt32BE(offset + 16),
      contentDigest28: buf.subarray(offset + 20, offset + 48).toString("hex"),
    });
  }
  const seenAtBig = buf.readBigUInt64BE(offset + 8);
  if (seenAtBig > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  const seenAtMs = Number(seenAtBig);
  if (kind === "head_observed") {
    return Object.freeze({
      kind,
      headBlock,
      seenAtMs,
      hash: "0x" + buf.subarray(offset + 16, offset + 48).toString("hex"),
      flagsMask: byte2,
      flags: Object.freeze({
        mevBlockerConnected: (byte2 & 0x01) !== 0,
        publicMempoolConnected: (byte2 & 0x02) !== 0,
        publicMempoolSpan2: (byte2 & 0x04) !== 0,
        mevBlockerSpan2: (byte2 & 0x08) !== 0,
        stateStreamBomboraConnected: (byte2 & 0x10) !== 0,
        stateStreamTitanEuConnected: (byte2 & 0x20) !== 0,
        stateStreamOtherConnected: (byte2 & 0x40) !== 0,
        servoConnected: (byte2 & 0x80) !== 0,
        servoSpan2: (byte3 & 0x01) !== 0,
        mevShareConnected: (byte3 & 0x02) !== 0,
        mevShareSpan2: (byte3 & 0x04) !== 0,
      }),
    });
  }
  if (kind === "state_stream_address_observed") {
    const stream = CODE_TO_STREAM[byte2];
    const role = CODE_TO_ROLE[byte3];
    if (!stream || !role) return null;
    return Object.freeze({
      kind,
      stream,
      role,
      headBlock,
      targetBlock: headBlock + 1,
      seenAtMs,
      address: "0x" + buf.subarray(offset + 28, offset + 48).toString("hex"),
    });
  }
  if (kind === "journal_gap_marker") {
    const gapReason = CODE_TO_GAP_REASON[byte2];
    if (!gapReason) return null;
    const droppedBig = buf.readBigUInt64BE(offset + 40);
    if (droppedBig > BigInt(Number.MAX_SAFE_INTEGER)) return null;
    return Object.freeze({ kind, gapReason, headBlock, seenAtMs, droppedCount: Number(droppedBig) });
  }
  if (kind === "block_window_sealed") {
    const sealReason = CODE_TO_SEAL_REASON[byte2];
    if (!sealReason) return null;
    return Object.freeze({
      kind,
      sealReason,
      headBlock,
      seenAtMs,
      hash: "0x" + buf.subarray(offset + 16, offset + 48).toString("hex"),
    });
  }
  const source = CODE_TO_SOURCE[byte2];
  const dropReason = CODE_TO_DROP[byte3];
  if (!source || !dropReason) return null;
  return Object.freeze({
    kind,
    source,
    dropReason,
    headBlock,
    seenAtMs,
    hash: "0x" + buf.subarray(offset + 16, offset + 48).toString("hex"),
  });
}
export function decodeOrderflowBufferWithStats(bytes) {
  const fullChunks = Math.floor(bytes.length / ORDERFLOW_RECORD_BYTES);
  const truncatedTailBytes = bytes.length % ORDERFLOW_RECORD_BYTES;
  const records = [];
  let invalidRecordsSkipped = 0;
  for (let i = 0; i < fullChunks; i++) {
    const rec = decodeRecord(bytes, i * ORDERFLOW_RECORD_BYTES);
    if (rec) records.push(rec);
    else invalidRecordsSkipped++;
  }
  return Object.freeze({ records, fullChunks, truncatedTailBytes, invalidRecordsSkipped });
}
"#,
    )
    .expect("write orderflow shim");
    fs::write(
        shim_root.join("backrun/state-stream-historical-replay.js"),
        "export function parseRecordedLiveStateStreamFramesFiles() { throw new Error('unused in C08 live/fullEvidence'); }\nexport function reconcileRecordedStateStreamFrames() { throw new Error('unused in C08 live/fullEvidence'); }\n",
    )
    .expect("write replay stub");
    fs::write(
        shim_root.join("detector/blockscan-rust-artifact.js"),
        "export function verifyRustEnumerationArtifact() { throw new Error('retired N-API artifact deleted in Stage 2'); }\n",
    )
    .expect("write rust-artifact stub");
    fs::write(
        shim_root.join("simulator/state-diff-override.js"),
        "export function computeStateDiffDigest() { throw new Error('unused in C08 live/fullEvidence'); }\n",
    )
    .expect("write state-diff stub");
    for entry in fs::read_dir(wave_abc).expect("read wave_abc") {
        let entry = entry.expect("entry");
        if entry.path().is_file() {
            fs::copy(entry.path(), test_stage.join(entry.file_name())).expect("copy c08 file");
        }
    }
    let verifier_script = test_stage.join("stage1-c08-full.mts");
    fs::write(
        &verifier_script,
        r#"
        import assert from "node:assert/strict";
        import { readFileSync } from "node:fs";
        import { join } from "node:path";
        import { DatabaseSync } from "node:sqlite";
        import { fullEvidence } from "./abc-live.js";
        import { gap, budget } from "./abc-perf.js";

        const dir = process.argv[2]!;
        const reportPath = join(dir, "gap-report-v2.json");
        const runId = gap(reportPath, "stage1-full-c08-001");
        assert.equal(runId, "stage1-full-c08-001");

        const rows = readFileSync(join(dir, "state-stream-frames.jsonl"), "utf8")
          .trim()
          .split("\n")
          .map((l) => JSON.parse(l));
        const samples = rows
          .filter((r) => r.type === "frame_lifecycle")
          .map((r) => ({
            ...r,
            outcome: r.evalOutcome,
            candidate: !!r.recordingFacts?.enumCandidates?.length,
            cycles: r.recordingFacts?.enumCandidates?.length ?? 0,
            frozen: r.enumBreakdown?.usedFrozenClosure,
          }));
        const ev = await fullEvidence(dir, reportPath, samples, 1);
        assert.equal(ev.candidate100ms, "PASS");
        assert.equal(ev.evidence, "PASS");
        const perf = budget(samples, [2.3]);
        assert.equal(perf.frames, 4);
        assert.equal(perf.profit, 2);

        const db = new DatabaseSync(join(dir, "flight-recorder", "index.sqlite"), { readOnly: true });
        try {
          const s9 = db.prepare("SELECT COUNT(*) as c FROM trace_events WHERE stage_id = 9").get() as { c: number };
          assert.equal(s9.c, 2, "expected 2 S9_SIGN_WIRE rows via Node 26 node:sqlite");
        } finally {
          db.close();
        }
        "#,
    )
    .expect("write verifier script");

    let c08_out = Command::new("node")
        .current_dir(c08_stage.join("listener"))
        .args(["--import", "tsx", "src/searcher/test/stage1-c08-full.mts"])
        .arg(&dir)
        .output()
        .expect("run real C08 fullEvidence");
    assert!(
        c08_out.status.success(),
        "real C08 fullEvidence + orderflow + sqlite(L08) + gap-report-v2 failed:\nstdout={}\nstderr={}",
        String::from_utf8_lossy(&c08_out.stdout),
        String::from_utf8_lossy(&c08_out.stderr)
    );
    }

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn p1_06_orderflow_multi_segment_flush_failure_preserves_segments_records_all_gaps_and_propagates_close_err()
{
    // 1. Multi-segment flush failure on segment 1 MUST preserve ALL unwritten segments (1, 2, 3),
    //    register ALL blocks across ALL 3 segments into `unpersisted_gap_blocks`, allow clean
    //    recovery if the obstacle clears before close, AND propagate final flush errors from
    //    `close_and_persist_receipts()`!
    let dir = unique_temp_dir("p1_06_multi_seg");
    let of_dir = dir.join("orderflow-journal");
    fs::create_dir_all(&of_dir).expect("create orderflow dir");

    let seg1_block: u64 = 26_708_608; // exact multiple of ORDERFLOW_SEGMENT_BLOCKS (64)
    let seg2_block: u64 = seg1_block + 64;
    let seg3_block: u64 = seg1_block + 128;

    // Pre-create a directory at segment 1's exact path so opening segment-26708608.bin fails with EISDIR!
    let blocking_seg1_dir = of_dir.join(format!("segment-{seg1_block}.bin"));
    fs::create_dir_all(&blocking_seg1_dir).expect("create blocking dir for seg1");

    // Part A: Failed flush preserves all 3 segments and records ALL 3 blocks in unpersisted_gap_blocks;
    // removing the obstacle allows clean recovery without corrupting rolling SHA-256 seals.
    {
        let mut writer =
            OrderflowJournalWriter::open(of_dir.clone(), "run-p1-06-recover".to_string())
                .expect("open writer");
        for (idx, &blk) in [seg1_block, seg2_block, seg3_block].iter().enumerate() {
            writer
                .record_head_observed(
                    blk,
                    [0x10 + idx as u8; 32],
                    OrderflowHeadFlags::default(),
                    1_798_200_000_000 + (idx as u64) * 12_000,
                )
                .expect("record head");
            writer
                .record_tx_admitted(
                    blk,
                    OrderflowTxSource::MevBlocker,
                    [0x20 + idx as u8; 32],
                    1_798_200_000_100 + (idx as u64) * 12_000,
                )
                .expect("record tx");
        }
        assert_eq!(writer.pending_segment_count(), 3);

        let err = writer
            .flush()
            .expect_err("flush must fail when segment 1 is blocked by a directory");
        assert!(err.contains("segment-26708608.bin"), "err={err}");

        // ALL 3 segments MUST remain preserved in pending_by_seg (never dropped silently!).
        assert_eq!(
            writer.pending_segment_count(),
            3,
            "failed flush must preserve segment 1 AND unwritten segments 2 and 3"
        );
        let mid_receipt = writer.health_receipt(1_798_200_050_000, false);
        assert!(!mid_receipt.clean);
        assert_eq!(mid_receipt.flush_errors, 1);
        assert_eq!(
            mid_receipt.unpersisted_gap_blocks,
            vec![seg1_block, seg2_block, seg3_block],
            "ALL remaining unpersisted blocks across segments 1, 2, 3 must be registered as gaps"
        );

        // Remove the blocking directory and retry flush: ALL 3 segments must now persist intact!
        fs::remove_dir(&blocking_seg1_dir).expect("remove blocking dir");
        writer
            .flush()
            .expect("retry flush after clearing obstacle must succeed");
        assert_eq!(writer.pending_segment_count(), 0);
        let after_retry = writer.health_receipt(1_798_200_060_000, false);
        assert!(
            after_retry.unpersisted_gap_blocks.is_empty(),
            "gap blocks cleared after full retry persistence"
        );
        let read_back = read_orderflow_journal_dir(&of_dir).expect("read recovered segments");
        assert_eq!(read_back.truncated_tail_bytes, 0);
        assert_eq!(read_back.invalid_records_skipped, 0);
        // 3 heads + 3 txs + 2 head-advanced seals + 2 integrity seals = 10 records
        assert!(
            read_back.records.len() >= 10,
            "expected all 3 segments persisted after retry, got {} records",
            read_back.records.len()
        );
    }

    // Part B: Persistent failure through `close_and_persist_receipts()` MUST propagate Err AND
    // write an honest `clean=false` close receipt containing all 3 unpersisted gap blocks!
    let dir_close = unique_temp_dir("p1_06_close_err");
    let of_dir_close = dir_close.join("orderflow-journal");
    fs::create_dir_all(of_dir_close.join(format!("segment-{seg1_block}.bin")))
        .expect("block seg1 for close test");
    let receipt_top = dir_close.join("orderflow-journal-close-receipt.json");
    let receipt_nested = of_dir_close.join("orderflow-journal-close-receipt.json");

    {
        let mut writer =
            OrderflowJournalWriter::open(of_dir_close.clone(), "run-p1-06-close".to_string())
                .expect("open writer");
        for (idx, &blk) in [seg1_block, seg2_block, seg3_block].iter().enumerate() {
            writer
                .record_head_observed(
                    blk,
                    [0x30 + idx as u8; 32],
                    OrderflowHeadFlags::default(),
                    1_798_210_000_000 + (idx as u64) * 12_000,
                )
                .expect("record head");
        }
        let close_err = writer
            .close_and_persist_receipts(
                1_798_210_100_000,
                false,
                &[receipt_top.as_path(), receipt_nested.as_path()],
            )
            .expect_err("close_and_persist_receipts MUST propagate final flush Err");
        assert!(
            close_err.contains("orderflow journal final flush failed"),
            "close_err={close_err}"
        );
        // Calling close a second time stays fail-closed (never silently returns Ok!).
        assert!(writer
            .close_and_persist_receipts(
                1_798_210_101_000,
                false,
                &[receipt_top.as_path(), receipt_nested.as_path()],
            )
            .is_err());

        let final_rec = writer
            .final_receipt()
            .expect("honest final_receipt must still be recorded");
        assert!(!final_rec.clean);
        assert_eq!(final_rec.flush_errors, 1);
        assert_eq!(
            final_rec.unpersisted_gap_blocks,
            vec![seg1_block, seg2_block, seg3_block]
        );

        let disk_rec: OrderflowJournalCloseReceipt = serde_json::from_str(
            &fs::read_to_string(&receipt_top).expect("read persisted close receipt"),
        )
        .expect("parse close receipt");
        assert!(!disk_rec.clean);
        assert_eq!(
            disk_rec.unpersisted_gap_blocks,
            vec![seg1_block, seg2_block, seg3_block]
        );
        assert!(receipt_nested.is_file());
    }

    // Part C: End-to-end UnifiedTelemetrySink 5-step shutdown propagates orderflow flush failure
    // into `OrderedShutdownReport.flush_errors` + `had_gap = true` while STILL completing Step 4 SQLite!
    let dir_sink = unique_temp_dir("p1_06_unified_shutdown");
    let clock = Arc::new(VirtualClock::new(1_798_220_000_000));
    let contract = RunDirContract::from_run_dir(&dir_sink);
    let cfg = UnifiedTelemetryConfig::full_for_mode(
        contract,
        Arc::clone(&clock) as Arc<dyn RuntimeClock>,
        "run-p1-06-unified".to_string(),
        1,
    );
    let sink = UnifiedTelemetrySink::open_with_config(cfg).expect("open unified sink");
    // Block segment 1 inside the unified sink's orderflow-journal directory!
    fs::create_dir_all(
        dir_sink
            .join("orderflow-journal")
            .join(format!("segment-{seg1_block}.bin")),
    )
    .expect("block seg1 in unified sink");

    for (idx, &blk) in [seg1_block, seg2_block, seg3_block].iter().enumerate() {
        sink.record_orderflow_head_observed(
            blk,
            [0x50 + idx as u8; 32],
            OrderflowHeadFlags::default(),
        )
        .expect("enqueue head into unified sink");
    }

    let shutdown_report = sink
        .execute_ordered_shutdown_with_hooks(false, || {}, |_| Ok(()))
        .expect("5-step shutdown completes all phases and reports flush_errors");
    assert_eq!(
        shutdown_report.phases.as_slice(),
        &ShutdownPhase::ORDERED_SEQUENCE,
        "all 5 shutdown phases (incl. Step 4 SQLite checkpoint) must still execute"
    );
    assert!(
        shutdown_report.had_gap,
        "shutdown_report.had_gap must be true when orderflow final flush failed"
    );
    assert!(
        !shutdown_report.flush_errors.is_empty(),
        "shutdown_report.flush_errors must capture the propagated orderflow close error"
    );
    let of_rec = shutdown_report
        .orderflow_receipt
        .as_ref()
        .expect("orderflow_receipt must be populated even on flush error");
    assert!(!of_rec.clean);
    assert_eq!(
        of_rec.unpersisted_gap_blocks,
        vec![seg1_block, seg2_block, seg3_block]
    );
    assert!(dir_sink.join("flight-recorder/index.sqlite").is_file());

    let _ = fs::remove_dir_all(&dir);
    let _ = fs::remove_dir_all(&dir_close);
    let _ = fs::remove_dir_all(&dir_sink);
}

#[test]
fn run_artifacts_manifest_positive_and_fail_closed_negative_verification() {
    let dir = unique_temp_dir("manifest_pos_neg");

    // Pre-seed all 7 harness-owned sentinel files to verify zero mutation.
    for rel in HARNESS_OWNED_ARTIFACTS {
        fs::write(dir.join(rel), format!("{{\"harness\":\"{rel}\"}}\n"))
            .expect("seed harness sentinel");
    }

    let base_ms: u64 = 1_798_300_000_000;
    let clock = Arc::new(VirtualClock::new(base_ms));
    let contract = RunDirContract::from_run_dir(&dir);
    // Force real multi-segment rotation (`state-stream-frames.jsonl`, `.0001.jsonl`, `.0002.jsonl`, ...)
    let cfg = UnifiedTelemetryConfig::full_for_entry_mode(
        EntryMode::Replay,
        contract,
        Arc::clone(&clock) as Arc<dyn RuntimeClock>,
        "run-manifest-rotation-001".to_string(),
        1,
    )
    .with_state_stream_max_segment_bytes(1_024);

    let sink = UnifiedTelemetrySink::open_with_config(cfg).expect("open sink");
    sink.ensure_price_continuation_dir()
        .expect("init price-continuation dir");
    sink.emit_bootstrap_mode_marker(EntryMode::Replay, true)
        .expect("emit bootstrap marker");
    sink.emit_state_stream_policy(&sample_identity(), Some("bombora"), None)
        .expect("emit policy");

    let parent_block: u64 = 26_708_684;
    let target_block: u64 = 26_708_685;
    let parent_hash_bytes = [0xab; 32];
    let parent_hash_hex = format!("0x{}", hex::encode(parent_hash_bytes));
    let pool_hex = "0x1111111111111111111111111111111111111111";

    sink.record_orderflow_head_observed(
        parent_block,
        parent_hash_bytes,
        OrderflowHeadFlags {
            state_stream_bombora_connected: true,
            ..OrderflowHeadFlags::default()
        },
    )
    .expect("record head");

    // Emit 8 frames so JournalActor rotates across >= 3 segments (`0`, `1`, `2`, ...)
    for idx in 1u64..=8 {
        let received_at_ms = base_ms + idx * 25;
        let eval_started_at_ms = received_at_ms + 1;
        clock.set_ms(eval_started_at_ms + 2);
        let mut merged = BTreeMap::new();
        let mut slots = BTreeMap::new();
        slots.insert(format!("0x{:064x}", 1), format!("0x{:064x}", idx));
        merged.insert(pool_hex.to_string(), slots);

        let snap = StreamFrameSnapshot {
            stream_name: "bombora".into(),
            ws_url: "wss://us-rpc.bombora.build".into(),
            connection_epoch: 1,
            seq: idx,
            target_block: Some(target_block),
            target_slot: Some(11_000_000),
            fee_recipient: Some(DEFAULT_BOMBORA_FEE_RECIPIENT.to_string()),
            has_trusted_metadata: true,
            received_at_ms: received_at_ms as f64,
            earliest_expires_at_ms: (received_at_ms + 5_000) as f64,
            active_venue_count: 1,
            venues: vec![StreamVenueSnapshot {
                venue_key: format!("quote:{pool_hex}"),
                quote_address: Some(pool_hex.to_string()),
                maker: Some("0x2222222222222222222222222222222222222222".to_string()),
                priced_addresses: vec![pool_hex.to_string()],
                state_diff_addresses: vec![pool_hex.to_string()],
                state_diff: merged.clone(),
                input_digest: format!("0x{:064x}", idx + 10),
                updated_at_ms: received_at_ms as f64,
                expires_at_ms: (received_at_ms + 5_000) as f64,
            }],
            priced_addresses: vec![pool_hex.to_string()],
            state_diff_addresses: vec![pool_hex.to_string()],
            withdrawn_addresses: vec![],
            conflicting_addresses: vec![],
            merged_state_diff: merged,
            state_diff_digest: format!("0x{:064x}", idx + 100),
            slot_count: 1,
            venue_input_digests: None,
        };
        sink.record_state_stream_frame_ingress(
            1000 + idx as i64,
            &snap,
            "wss://us-rpc.bombora.build",
            parent_block,
            &parent_hash_hex,
            false,
        )
        .expect("ingress");

        sink.record_state_stream_frame_complete(&FrameCompletionRecord {
            trace_id: 1000 + idx as i64,
            stream_name: "bombora".into(),
            connection_epoch: 1,
            seq: idx,
            target_block,
            parent_block,
            parent_block_hash: parent_hash_hex.clone(),
            is_hot_frame: true,
            used_frozen_closure: true,
            log_record: StateStreamLogRecord {
                stream_name: "bombora".into(),
                connection_epoch: 1,
                target_block,
                seq: idx,
                outcome: StateStreamEvalOutcome::NoProfitableAmount,
                venues: 1,
                slots: 1,
                probed: 1,
                cycles: 1,
                r2_cap: 0,
                r2_ms: 0.5,
                enum_ms: 0.6,
                r3a_ms: 0.7,
                r3a_build_ms: 0.1,
                r3a_rust_ms: 0.5,
                total_ms: 1.9,
                closure_fallback: false,
                received_at_ms,
                queued_at_ms: received_at_ms,
                eval_started_at_ms,
                first_wave_ready_at_ms: None,
                r2_cache_hit: None,
                r2_wit_hit: None,
                r2_dirty: None,
                r2_loc_hit: None,
                r2_loc_ms: None,
                r3a_trials: None,
                best_gross_wei: None,
                gas_used: None,
                reason: None,
            },
            recording_facts: RecordedEvaluationFacts {
            r2_quotes: Vec::new(),
            enum_table: None,
            enum_candidates: Vec::new(),
            cycle_executions: Vec::new(),
            compilation: None,
            self_heal: None,
        },
            disposition: None,
            callback_emit_to_ts_enter_ms: None,
            shadow_record: None,
        })
        .expect("complete");
    }

    let report = sink
        .execute_ordered_shutdown_with_hooks(false, || {}, |_| Ok(()))
        .expect("5-step ordered shutdown");
    assert_eq!(report.phases.as_slice(), &ShutdownPhase::ORDERED_SEQUENCE);
    assert!(!report.had_gap);

    let embedded_manifest = report
        .run_artifacts_manifest
        .as_ref()
        .expect("OrderedShutdownReport must contain run_artifacts_manifest");
    assert_eq!(embedded_manifest.schema, RUN_ARTIFACTS_MANIFEST_SCHEMA);
    assert_eq!(embedded_manifest.entry_mode, EntryMode::Replay);
    assert_eq!(embedded_manifest.run_id, "run-manifest-rotation-001");
    assert!(!embedded_manifest.had_gap);
    assert!(
        embedded_manifest.state_stream_segments.count >= 3,
        "expected >= 3 rotated state-stream segments, got {}",
        embedded_manifest.state_stream_segments.count
    );
    assert!(embedded_manifest.state_stream_segments.contiguous);
    assert!(embedded_manifest.state_stream_segments.recorder_close_written);
    assert_eq!(
        embedded_manifest.state_stream_segments.files[0],
        "state-stream-frames.jsonl"
    );
    assert_eq!(
        embedded_manifest.state_stream_segments.files[1],
        "state-stream-frames.0001.jsonl"
    );
    assert!(embedded_manifest.orderflow_journal.clean);
    assert!(embedded_manifest.orderflow_journal.segment_count >= 1);
    assert_eq!(embedded_manifest.flight_recorder_sqlite.row_count, 24);
    assert!(dir.join(RUN_ARTIFACTS_MANIFEST_FILENAME).is_file());

    // POSITIVE: verify_run_artifacts_manifest passes on intact run_dir!
    let verified = verify_run_artifacts_manifest(&dir)
        .expect("positive verify_run_artifacts_manifest must pass");
    assert_eq!(verified, *embedded_manifest);

    // NEGATIVE 1: Deleting segment 1 (`state-stream-frames.0001.jsonl`) MUST fail closed!
    let seg1_path = dir.join("state-stream-frames.0001.jsonl");
    let seg1_backup = fs::read(&seg1_path).expect("backup seg1");
    fs::remove_file(&seg1_path).expect("delete seg1");
    let err_seg1 = verify_run_artifacts_manifest(&dir)
        .expect_err("deleting segment 1 MUST fail verify_run_artifacts_manifest");
    assert!(
        err_seg1.contains("state-stream-frames.0001.jsonl")
            || err_seg1.contains("broken state-stream-frames segment sequence"),
        "unexpected err_seg1={err_seg1}"
    );
    fs::write(&seg1_path, &seg1_backup).expect("restore seg1");
    assert!(verify_run_artifacts_manifest(&dir).is_ok());

    // NEGATIVE 2: Deleting `flight-recorder/index.sqlite` MUST fail closed AND must NOT recreate it!
    let sqlite_path = dir.join("flight-recorder/index.sqlite");
    let sqlite_backup = fs::read(&sqlite_path).expect("backup sqlite");
    fs::remove_file(&sqlite_path).expect("delete index.sqlite");
    let err_sqlite = verify_run_artifacts_manifest(&dir)
        .expect_err("deleting index.sqlite MUST fail verify_run_artifacts_manifest");
    assert!(
        err_sqlite.contains("index.sqlite"),
        "unexpected err_sqlite={err_sqlite}"
    );
    assert!(
        !sqlite_path.exists(),
        "verify_run_artifacts_manifest MUST open sqlite read-only and never auto-create missing DB"
    );
    fs::write(&sqlite_path, &sqlite_backup).expect("restore sqlite");
    assert!(verify_run_artifacts_manifest(&dir).is_ok());

    // NEGATIVE 3: Deleting required `live.log` MUST fail closed!
    let live_log_path = dir.join("live.log");
    let live_log_backup = fs::read(&live_log_path).expect("backup live.log");
    fs::remove_file(&live_log_path).expect("delete live.log");
    let err_log = verify_run_artifacts_manifest(&dir)
        .expect_err("deleting live.log MUST fail verify_run_artifacts_manifest");
    assert!(err_log.contains("live.log"), "unexpected err_log={err_log}");
    fs::write(&live_log_path, &live_log_backup).expect("restore live.log");
    assert!(verify_run_artifacts_manifest(&dir).is_ok());

    // NEGATIVE 4: Damaging an orderflow binary segment (truncating 1 byte) MUST fail closed!
    let of_seg_name = &verified.orderflow_journal.segment_files[0];
    let of_seg_path = dir.join("orderflow-journal").join(of_seg_name);
    let mut of_bytes = fs::read(&of_seg_path).expect("read of seg");
    of_bytes.pop();
    fs::write(&of_seg_path, &of_bytes).expect("write truncated of seg");
    let err_of = verify_run_artifacts_manifest(&dir)
        .expect_err("damaged orderflow segment MUST fail verify_run_artifacts_manifest");
    assert!(
        err_of.contains("damaged orderflow segment"),
        "unexpected err_of={err_of}"
    );

    // All 7 harness-owned sentinel files MUST stay byte-for-byte untouched!
    for rel in HARNESS_OWNED_ARTIFACTS {
        let got = fs::read_to_string(dir.join(rel)).expect("read harness sentinel");
        assert_eq!(
            got,
            format!("{{\"harness\":\"{rel}\"}}\n"),
            "harness-owned file {rel} was modified!"
        );
    }

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn record_wave_disposition_is_sole_writer_of_profitable_terminal_lifecycle_zero_steal_races() {
    let dir = unique_temp_dir("sole_writer_disposition");
    let base_ms: u64 = 1_798_310_000_000;
    let clock = Arc::new(VirtualClock::new(base_ms));
    let contract = RunDirContract::from_run_dir(&dir);
    let sink = UnifiedTelemetrySink::open_with_config(UnifiedTelemetryConfig::full_for_entry_mode(
        EntryMode::Live,
        contract,
        Arc::clone(&clock) as Arc<dyn RuntimeClock>,
        "run-sole-writer-001".to_string(),
        1,
    ))
    .expect("open sink");

    sink.emit_bootstrap_mode_marker(EntryMode::Live, true)
        .expect("bootstrap marker");
    sink.emit_state_stream_policy(&sample_identity(), Some("bombora"), None)
        .expect("policy");

    let parent_block = 26_708_684u64;
    let target_block = 26_708_685u64;
    let parent_hash_hex = format!("0x{}", "cc".repeat(32));

    let make_profit_rec = |seq: u64, trace_id: i64| FrameCompletionRecord {
        trace_id,
        stream_name: "bombora".into(),
        connection_epoch: 1,
        seq,
        target_block,
        parent_block,
        parent_block_hash: parent_hash_hex.clone(),
        is_hot_frame: true,
        used_frozen_closure: true,
        log_record: StateStreamLogRecord {
            stream_name: "bombora".into(),
            connection_epoch: 1,
            target_block,
            seq,
            outcome: StateStreamEvalOutcome::ProfitableOpportunity,
            venues: 1,
            slots: 1,
            probed: 1,
            cycles: 1,
            r2_cap: 0,
            r2_ms: 0.7,
            enum_ms: 0.8,
            r3a_ms: 0.9,
            r3a_build_ms: 0.1,
            r3a_rust_ms: 0.7,
            total_ms: 2.5,
            closure_fallback: false,
            received_at_ms: base_ms + seq * 10,
            queued_at_ms: base_ms + seq * 10,
            eval_started_at_ms: base_ms + seq * 10 + 1,
            first_wave_ready_at_ms: None,
            r2_cache_hit: None,
            r2_wit_hit: None,
            r2_dirty: None,
            r2_loc_hit: None,
            r2_loc_ms: None,
            r3a_trials: Some(1),
            best_gross_wei: Some("20000000000000000".into()),
            gas_used: Some(210_000),
            reason: None,
        },
        recording_facts: RecordedEvaluationFacts {
            r2_quotes: Vec::new(),
            enum_table: None,
            enum_candidates: Vec::new(),
            cycle_executions: Vec::new(),
            compilation: None,
            self_heal: None,
        },
        disposition: None,
        callback_emit_to_ts_enter_ms: Some(0),
        shadow_record: None,
    };

    // 1. Stage profitable seq=1 with disposition=None: ZERO terminal lifecycle or S9 emitted yet!
    let rec1 = make_profit_rec(1, 2001);
    sink.record_state_stream_frame_complete(&rec1)
        .expect("stage profitable seq=1");
    assert_eq!(sink.pending_profitable_frame_count(), 1);
    assert_eq!(sink.sqlite().count_events().expect("sqlite count"), 2); // ONLY S4 + S5

    // 2. Competing non-profitable completion on seq=1 MUST fail closed (cannot steal pending profitable frame!)
    let mut steal_attempt = rec1.clone();
    steal_attempt.log_record.outcome = StateStreamEvalOutcome::NoProfitableAmount;
    let steal_err = sink
        .record_state_stream_frame_complete(&steal_attempt)
        .expect_err("non-profitable caller must NOT steal pending profitable frame");
    assert!(steal_err.contains("refusing to steal"), "err={steal_err}");

    // 3. Re-staging seq=1 with disposition=None is idempotent (still 2 S4/S5 rows, zero steal)
    sink.record_state_stream_frame_complete(&rec1)
        .expect("idempotent restage");
    assert_eq!(sink.sqlite().count_events().expect("sqlite count"), 2);

    // 4. `record_wave_disposition()` finalizes seq=1 as SOLE writer (stamping post-sign ready ms + S9!)
    let disp1 = WaveDisposition {
        stream_name: "bombora".into(),
        connection_epoch: 1,
        seq: 1,
        target_block,
        logical_replacement_uuid: "state-stream:bombora:26708685".into(),
        cancel_gen: 0,
        revision: 1,
        wave_index: 1,
        channel: WaveChannelKind::DryRun,
        kind: WaveDispositionKind::DryRunSignedReady,
        first_wave_ready_at_ms: Some(base_ms + 15),
        signed_tx_hash: Some(alloy_primitives::B256::repeat_byte(0x77)),
        submission_id: Some("sub-sole-1".into()),
        reason: None,
        remote_order_unknown: false,
    };
    sink.record_wave_disposition(&disp1)
        .expect("sole writer disposition seq=1");
    assert_eq!(sink.pending_profitable_frame_count(), 0);
    assert_eq!(sink.sqlite().count_events().expect("sqlite count"), 3); // S4 + S5 + S9

    // 5. Duplicate `record_wave_disposition(&disp1)` MUST NOT emit a second frame_lifecycle or S9!
    sink.record_wave_disposition(&disp1)
        .expect("duplicate disposition ignored safely");
    assert_eq!(sink.sqlite().count_events().expect("sqlite count"), 3);

    // 6. Stage profitable seq=2 and reject via `RejectedStaleQuote`: honest rejected lifecycle, ZERO submitted mark, ZERO S9!
    let rec2 = make_profit_rec(2, 2002);
    sink.record_state_stream_frame_complete(&rec2)
        .expect("stage profitable seq=2");
    let disp2_rej = WaveDisposition {
        stream_name: "bombora".into(),
        connection_epoch: 1,
        seq: 2,
        target_block,
        logical_replacement_uuid: "state-stream:bombora:26708685".into(),
        cancel_gen: 0,
        revision: 2,
        wave_index: 1,
        channel: WaveChannelKind::DryRun,
        kind: WaveDispositionKind::RejectedStaleQuote,
        first_wave_ready_at_ms: None,
        signed_tx_hash: None,
        submission_id: None,
        reason: Some("quote_expired".into()),
        remote_order_unknown: false,
    };
    sink.record_wave_disposition(&disp2_rej)
        .expect("rejected disposition seq=2");
    assert_eq!(sink.pending_profitable_frame_count(), 0);
    assert_eq!(sink.sqlite().count_events().expect("sqlite count"), 5); // seq1(3) + seq2(S4+S5, NO S9!)

    let report = sink
        .execute_ordered_shutdown_with_hooks(false, || {}, |_| Ok(()))
        .expect("5-step shutdown");
    assert!(!report.had_gap);

    let ss_jsonl = fs::read_to_string(dir.join("state-stream-frames.jsonl")).expect("read jsonl");
    let rows: Vec<serde_json::Value> = ss_jsonl
        .lines()
        .map(|l| serde_json::from_str(l).expect("parse row"))
        .collect();
    let lifecycles: Vec<&serde_json::Value> = rows
        .iter()
        .filter(|r| r["type"] == "frame_lifecycle")
        .collect();
    let marks: Vec<&serde_json::Value> = rows
        .iter()
        .filter(|r| r["type"] == "frame_submitted_mark")
        .collect();
    assert_eq!(lifecycles.len(), 2, "expected exactly 1 lifecycle per frame");
    assert_eq!(marks.len(), 1, "only signed seq=1 may have frame_submitted_mark");
    assert_eq!(lifecycles[0]["seq"], 1);
    assert_eq!(lifecycles[0]["lifecycleOutcome"], "submitted");
    assert_eq!(lifecycles[0]["firstWaveReadyAtMs"], base_ms + 15);
    assert_eq!(lifecycles[1]["seq"], 2);
    assert_eq!(lifecycles[1]["lifecycleOutcome"], "rejected");
    assert_eq!(lifecycles[1]["disposition"], "rejected_stale_quote");

    verify_run_artifacts_manifest(&dir).expect("manifest verifies cleanly");
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn stage0_gap_report_v2_and_wide_cap_2000_recall_schema_fidelity_and_roundtrip() {
    // 1. Deserialize REAL Stage 0 `gap-report-v2.json` and `wide-cap-2000-recall.json` directly into
    //    our Rust structs to prove 100% Stage 0 schema parity!
    let stage0_gap_path = Path::new(
        "/opt/mev-cloud/golden-stage0/r20261225-729c7db1/package-b-dryrun/gap-report-v2.json",
    );
    if stage0_gap_path.is_file() {
        let stage0_gap = GapReportV2::from_json_file(stage0_gap_path)
            .expect("Stage 0 gap-report-v2.json must deserialize cleanly into Rust GapReportV2");
        stage0_gap
            .verify_stage0_invariants()
            .expect("Stage 0 gap-report-v2 invariants");
        assert_eq!(stage0_gap.blocks_scanned, 103);
        assert_eq!(stage0_gap.summary.total_opportunities, 287);
        let stalls = stage0_gap
            .flight_recorder_stalls
            .as_ref()
            .expect("flightRecorderStalls");
        assert_eq!(stalls.total_traces, 84_774);
        assert_eq!(stalls.latency_ms.state_stream_p50, Some(97.58));
        assert_eq!(stalls.latency_ms.state_stream_p90, Some(134.04));
        assert_eq!(stalls.latency_ms.backrun_p50, Some(82.12));
        assert_eq!(stalls.latency_ms.backrun_p90, Some(487.66));
    }

    let stage0_wide_path = Path::new(
        "/opt/mev-cloud/golden-stage0/r20261225-729c7db1/package-b-dryrun/wide-cap-2000-recall.json",
    );
    if stage0_wide_path.is_file() {
        let stage0_wide = WideCap2000RecallReport::from_json_file(stage0_wide_path)
            .expect("Stage 0 wide-cap-2000-recall.json must deserialize cleanly into Rust struct");
        assert_eq!(stage0_wide.schema, WIDE_CAP_2000_RECALL_SCHEMA);
        assert_eq!(stage0_wide.blocks_scanned, 103);
        assert_eq!(stage0_wide.wide_cap_max_candidates, 2_000);
        assert_eq!(stage0_wide.live_cap_max_candidates, 112);
        assert_eq!(stage0_wide.live_seat_cap, 28);
        assert_eq!(stage0_wide.totals.adapted_on_chain_prop_amm_count, 66);
        assert_eq!(stage0_wide.totals.found_in_2000_count, 7);
        assert_eq!(stage0_wide.totals.found_in_dfs_2000_only_count, 0);
        assert_eq!(stage0_wide.totals.found_in_112_count, 7);
        assert_eq!(stage0_wide.totals.seated_in_28_count, 6);
        assert_eq!(stage0_wide.totals.r3a_executed_count, 3);
        assert_eq!(stage0_wide.totals.submitted_count, 6);
        assert_eq!(stage0_wide.totals.non_adapted_or_unresolved_count, 24);
    }

    // 2. Write fresh `gap-report-v2.json` + `wide-cap-2000-recall.json` via UnifiedTelemetrySink
    //    and verify exact camelCase keys, post-shutdown manifest refresh, and untouched harness files!
    let dir = unique_temp_dir("wide_cap_roundtrip");
    for rel in HARNESS_OWNED_ARTIFACTS {
        fs::write(dir.join(rel), format!("{{\"sentinel\":\"{rel}\"}}\n"))
            .expect("seed harness sentinel");
    }
    let clock = Arc::new(VirtualClock::new(1_798_320_000_000));
    let sink = UnifiedTelemetrySink::open_with_config(UnifiedTelemetryConfig::full_for_entry_mode(
        EntryMode::Replay,
        RunDirContract::from_run_dir(&dir),
        Arc::clone(&clock) as Arc<dyn RuntimeClock>,
        "run-wide-cap-001".to_string(),
        1,
    ))
    .expect("open sink");
    sink.emit_bootstrap_mode_marker(EntryMode::Replay, true)
        .expect("bootstrap");
    sink.emit_state_stream_policy(&sample_identity(), Some("bombora"), None)
        .expect("policy");
    let report = sink
        .execute_ordered_shutdown_with_hooks(false, || {}, |_| Ok(()))
        .expect("shutdown");
    assert!(!report.had_gap);

    let gap = sink
        .write_gap_report_v2(26_708_685, 26_708_787, 500, 9, 6, 3)
        .expect("write gap-report-v2.json");
    gap.verify_stage0_invariants().expect("gap invariants");

    let opps = vec![
        WideCapRecallOpportunity {
            block_number: 26_708_698,
            tx_hash: format!("0x{}", "11".repeat(32)),
            tx_index: 151,
            block_builder: "titan".into(),
            total_builder_payment_wei: "23469229011350".into(),
            total_builder_payment_ueth: 23.47,
            gap_verdict: "WE_WON".into(),
            pipeline_stage_verdict: "WE_WON".into(),
            pipeline_stage_detail: "won".into(),
            directional_legs_count: 2,
            evaluated_frames_in_block: 71,
            matched_frame: Some(WideCapMatchedFrame {
                stream_name: "titan-eu".into(),
                connection_epoch: 1,
                seq: 5403,
                same_builder_stream: true,
                eval_outcome: "profitable_opportunity".into(),
                eval_ms: 4.5,
                used_frozen_closure: true,
            }),
            rank_in_2000: Some(12),
            dfs_rank_in_2000: None,
            rank_in_112: Some(12),
            in_bucket_rank: Some(2),
            seat_in_28: Some(4),
            spread_bps: Some(14.5),
            r2_all_prop_amm_legs_valid: true,
            enum_table_all_prop_amm_legs_admitted: true,
            r3a_executed: true,
            r3a_pos_gross: true,
            r3a_pos_est_net: true,
            submitted: true,
            our_bid_wei: "39003577225688".into(),
            wide_cap_replayed: true,
            wide_cap_used_frozen_closure: true,
            wide_cap_total_candidates: 24,
            blockers: vec![],
        },
        WideCapRecallOpportunity {
            block_number: 26_708_699,
            tx_hash: format!("0x{}", "22".repeat(32)),
            tx_index: 42,
            block_builder: "bombora.build".into(),
            total_builder_payment_wei: "12000000000000".into(),
            total_builder_payment_ueth: 12.0,
            gap_verdict: "LOSS_FILTERED_OR_TIMEOUT".into(),
            pipeline_stage_verdict: "SEAT_CAP_FILTERED".into(),
            pipeline_stage_detail: "seat_cap_28".into(),
            directional_legs_count: 3,
            evaluated_frames_in_block: 44,
            matched_frame: None,
            rank_in_2000: None,
            dfs_rank_in_2000: Some(310),
            rank_in_112: None,
            in_bucket_rank: None,
            seat_in_28: None,
            spread_bps: Some(2.1),
            r2_all_prop_amm_legs_valid: true,
            enum_table_all_prop_amm_legs_admitted: true,
            r3a_executed: false,
            r3a_pos_gross: false,
            r3a_pos_est_net: false,
            submitted: false,
            our_bid_wei: "0".into(),
            wide_cap_replayed: true,
            wide_cap_used_frozen_closure: true,
            wide_cap_total_candidates: 350,
            blockers: vec!["seat_cap_28".into()],
        },
    ];
    let non_adapted = vec![WideCapNonAdaptedEntry {
        block_number: 26_708_685,
        tx_hash: format!("0x{}", "33".repeat(32)),
        reason: "uncovered_pool".into(),
        total_builder_payment_ueth: 38.89,
    }];

    let wide = sink
        .write_wide_cap_2000_recall(None, 26_708_685, 26_708_787, opps, non_adapted)
        .expect("write wide-cap-2000-recall.json");
    assert_eq!(wide.totals.adapted_on_chain_prop_amm_count, 2);
    assert_eq!(wide.totals.found_in_2000_count, 2);
    assert_eq!(wide.totals.found_in_dfs_2000_only_count, 1);
    assert_eq!(wide.totals.found_in_112_count, 1);
    assert_eq!(wide.totals.seated_in_28_count, 1);
    assert_eq!(wide.totals.submitted_count, 1);
    assert_eq!(wide.totals.non_adapted_or_unresolved_count, 1);

    let wide_json_raw = fs::read_to_string(dir.join("wide-cap-2000-recall.json"))
        .expect("read wide-cap-2000-recall.json");
    assert!(wide_json_raw.contains("\"foundInDfs2000OnlyCount\": 1"));
    assert!(wide_json_raw.contains("\"foundIn112Count\": 1"));
    assert!(wide_json_raw.contains("\"seatedIn28Count\": 1"));
    assert!(wide_json_raw.contains("\"submittedCount\": 1"));
    let parsed_back = WideCap2000RecallReport::from_json_file(&dir.join("wide-cap-2000-recall.json"))
        .expect("parse back wide-cap");
    assert_eq!(parsed_back, wide);

    // Manifest refreshed post-shutdown must verify cleanly with both reports listed!
    let verified = verify_run_artifacts_manifest(&dir)
        .expect("manifest must verify after gap-report-v2 + wide-cap-2000-recall");
    assert!(verified.required_artifacts.contains(&"gap-report-v2.json".to_string()));
    assert!(verified
        .required_artifacts
        .contains(&"wide-cap-2000-recall.json".to_string()));

    for rel in HARNESS_OWNED_ARTIFACTS {
        let got = fs::read_to_string(dir.join(rel)).expect("read harness sentinel");
        assert_eq!(got, format!("{{\"sentinel\":\"{rel}\"}}\n"));
    }

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn c13_causal_stage_telemetry_packed_cycles_and_winner_kind_roundtrip() {
    use mev_contracts::CausalStageTelemetry;

    // 1. Default (no winner) carries packed_cycles = 0 and omits winnerKind on wire.
    let none = CausalStageTelemetry::default();
    assert_eq!(none.packed_cycles, 0);
    assert_eq!(none.winner_kind, None);
    let none_json = serde_json::to_string(&none).expect("serialize default causal");
    assert!(!none_json.contains("winnerKind"));

    // 2. Legacy JSON without `packedCycles` / `winnerKind` deserializes backward-compatibly.
    let legacy: CausalStageTelemetry =
        serde_json::from_str(r#"{"enumMaxHopDone":3,"r3aMaxHopDone":3,"r3aEntered":true}"#)
            .expect("deserialize legacy causal");
    assert_eq!(legacy.packed_cycles, 0);
    assert_eq!(legacy.winner_kind, None);
    assert_eq!(legacy.enum_max_hop_done, 3);
    assert_eq!(legacy.r3a_max_hop_done, 3);
    assert!(legacy.r3a_entered);

    // 3. Single-cycle winner roundtrips with `packedCycles: 1, winnerKind: "single"`.
    let single = CausalStageTelemetry {
        packed_cycles: 1,
        winner_kind: Some("single".to_string()),
        ..CausalStageTelemetry::default()
    };
    let single_json = serde_json::to_string(&single).expect("serialize single causal");
    assert!(single_json.contains(r#""packedCycles":1"#));
    assert!(single_json.contains(r#""winnerKind":"single""#));
    let single_back: CausalStageTelemetry =
        serde_json::from_str(&single_json).expect("roundtrip single causal");
    assert_eq!(single_back, single);

    // 4. `0x16` multi-cycle packed winner roundtrips with `packedCycles: 3, winnerKind: "packed_0x16"`.
    let packed = CausalStageTelemetry {
        packed_cycles: 3,
        winner_kind: Some("packed_0x16".to_string()),
        ..CausalStageTelemetry::default()
    };
    let packed_json = serde_json::to_string(&packed).expect("serialize packed causal");
    assert!(packed_json.contains(r#""packedCycles":3"#));
    assert!(packed_json.contains(r#""winnerKind":"packed_0x16""#));
    let packed_back: CausalStageTelemetry =
        serde_json::from_str(&packed_json).expect("roundtrip packed causal");
    assert_eq!(packed_back, packed);
}

#[test]
fn c14_4_cp_all_7_sources_end_to_end_jsonl_and_offline_auditor() {
    use std::sync::atomic::AtomicBool;
    use std::sync::Mutex;

    use alloy_primitives::{address, Address, Bytes, B256, U256};
    use mev_contracts::{
        BlockSnapshot, BlockSnapshotStore, CheckpointKind, CheckpointRecordV1, CheckpointRunMode,
        CheckpointSource, EdgeQuoteEntry, HotPoolTier, OpportunitySource, OpportunityTask,
        OrderflowPayload, QuoteDependencyCheckRequest, QuoteDependencyCheckResult, QuoteOverlay,
        RevokeOrReplaceOutcome, RevokeOrReplaceRequest, SignedWavePayload, StaticEdgeRecord,
        StaticTopology, TokenMarkRate, WaveCandidate, WaveSink, ALL_CHECKPOINT_KINDS,
        ALL_CHECKPOINT_SOURCES, CHECKPOINTS_JSONL_FILENAME, CHECKPOINT_AUDIT_SCHEMA_VERSION,
    };
    use mev_core::evaluator::{UnifiedEvaluatorConfig, UnifiedOpportunityEvaluator};
    use mev_core::r2_overlay::{CommitSnapshotMeta, R2OverlayCoordinator};
    use mev_core::ready::WETH_ADDRESS;
    use mev_core::searcher_core::OpportunityEvalContext;
    use mev_core::telemetry::read_checkpoints_jsonl;
    use mev_revm::revm_core::{hot_pool_threads, RevmCoreInner};

    struct NoopWaveSink;
    impl WaveSink for NoopWaveSink {
        fn channel_kind(&self) -> WaveChannelKind {
            WaveChannelKind::DryRun
        }
        fn validate_quote_dependencies(
            &self,
            _req: &QuoteDependencyCheckRequest,
        ) -> QuoteDependencyCheckResult {
            QuoteDependencyCheckResult {
                valid: true,
                reason: None,
                stale_venues: Vec::new(),
                stale_shared_addresses: Vec::new(),
            }
        }
        fn sign_wave(
            &self,
            _candidate: &WaveCandidate,
            _clock: &dyn RuntimeClock,
        ) -> Result<SignedWavePayload, String> {
            Err("unused".into())
        }
        fn submit_wave(
            &self,
            candidate: &WaveCandidate,
            clock: &dyn RuntimeClock,
        ) -> WaveDisposition {
            WaveDisposition {
                stream_name: candidate.stream_name.clone(),
                connection_epoch: candidate.connection_epoch,
                seq: candidate.seq,
                target_block: candidate.target_block,
                logical_replacement_uuid: candidate.logical_replacement_uuid.clone(),
                cancel_gen: candidate.cancel_gen,
                revision: candidate.revision,
                wave_index: candidate.wave_index,
                channel: WaveChannelKind::DryRun,
                kind: WaveDispositionKind::DryRunSignedReady,
                first_wave_ready_at_ms: Some(clock.now_unix_ms()),
                signed_tx_hash: Some(B256::repeat_byte(0x11)),
                submission_id: Some("noop".into()),
                reason: None,
                remote_order_unknown: false,
            }
        }
        fn submit_wave_with_context(
            &self,
            candidate: &WaveCandidate,
            _ctx: &mev_contracts::SubmissionContext,
            clock: &dyn RuntimeClock,
        ) -> WaveDisposition {
            self.submit_wave(candidate, clock)
        }
        fn revoke_or_replace(
            &self,
            _req: &RevokeOrReplaceRequest,
            _clock: &dyn RuntimeClock,
        ) -> Result<RevokeOrReplaceOutcome, String> {
            Ok(RevokeOrReplaceOutcome::DryRunRecorded)
        }
    }

    let dir = unique_temp_dir("c14_4_cp_all_7_sources");
    let out_dir = dir.join("audit_out");
    let contract = RunDirContract::from_run_dir(&dir);
    let base_ts_ms = 1_798_500_000_000u64;
    let clock = Arc::new(VirtualClock::new(base_ts_ms));
    let tcfg = UnifiedTelemetryConfig::minimal(contract, Arc::clone(&clock) as Arc<dyn RuntimeClock>)
        .with_entry_mode(EntryMode::Live)
        .with_is_dry_run(true)
        .with_binary_git_sha("e9074b1f6ba3")
        .with_checkpoint_audit(true);
    let sink = Arc::new(UnifiedTelemetrySink::open_with_config(tcfg).expect("open telemetry sink"));

    // Part A: Exercise REAL `UnifiedOpportunityEvaluator` wired to `UnifiedTelemetrySink` across
    // ALL 7 `OpportunitySource` variants so evaluator-emitted `CP-1..CP-3` records are verified live!
    let target_block = 26_738_710u64;
    let parent_block = target_block - 1;
    let parent_hash = B256::repeat_byte(0x79);
    let tok_usdc = address!("a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48");
    let pool_a = address!("c14400000000000000000000000000000000000a");
    let pool_b = address!("c14400000000000000000000000000000000000b");
    let one_eth = U256::from(1_000_000_000_000_000_000u128);
    let topo = StaticTopology::build(
        1,
        "c14-4-cp-e2e-fp",
        parent_hash,
        vec![
            StaticEdgeRecord {
                edge_id: "e_weth_usdc".into(),
                pool_address: pool_a,
                instance_key: format!("{pool_a:#x}"),
                token_in: WETH_ADDRESS,
                token_out: tok_usdc,
                state_resource_key: format!("{pool_a:#x}"),
                conflict_resources: vec![format!("{pool_a:#x}")],
                is_standby: false,
                is_protocol: false,
                conversion: true,
                leaves_standing_position: false,
                slot_kind: "swap".into(),
                protocol_action: None,
                edge_kind: "swap".into(),
            },
            StaticEdgeRecord {
                edge_id: "e_usdc_weth".into(),
                pool_address: pool_b,
                instance_key: format!("{pool_b:#x}"),
                token_in: tok_usdc,
                token_out: WETH_ADDRESS,
                state_resource_key: format!("{pool_b:#x}"),
                conflict_resources: vec![format!("{pool_b:#x}")],
                is_standby: false,
                is_protocol: false,
                conversion: true,
                leaves_standing_position: false,
                slot_kind: "swap".into(),
                protocol_action: None,
                edge_kind: "swap".into(),
            },
        ],
    );
    let mut overlay = QuoteOverlay {
        block_number: parent_block,
        block_hash: parent_hash,
        ..QuoteOverlay::default()
    };
    overlay.quotes.insert(
        "e_weth_usdc".into(),
        EdgeQuoteEntry {
            amount_in_raw: one_eth,
            amount_out_raw: one_eth,
        },
    );
    overlay.quotes.insert(
        "e_usdc_weth".into(),
        EdgeQuoteEntry {
            amount_in_raw: one_eth,
            amount_out_raw: U256::from(1_020_000_000_000_000_000u128),
        },
    );
    overlay
        .token_to_weth_ratios
        .insert(WETH_ADDRESS, TokenMarkRate::one());
    overlay
        .token_to_weth_ratios
        .insert(tok_usdc, TokenMarkRate::one());
    let snapshot = Arc::new(BlockSnapshot {
        execution_epoch: 1,
        graph_generation: 1,
        block_number: parent_block,
        block_hash: parent_hash,
        parent_hash: B256::repeat_byte(0x78),
        timestamp_sec: (base_ts_ms / 1_000) - 12,
        base_fee_per_gas_wei: 1_000_000_000,
        next_base_fee_wei: 1_000_000_000,
        gas_limit: 36_000_000,
        gas_used: 15_000_000,
        static_topology: Arc::clone(&topo),
        quote_overlay: Arc::new(overlay),
    });
    let revm = Arc::new(
        RevmCoreInner::new_memory_only_inproc(hot_pool_threads()).expect("memory revm"),
    );
    let snapshots = Arc::new(BlockSnapshotStore::new(Arc::clone(&snapshot)));
    let r2_overlay = Arc::new(R2OverlayCoordinator::with_revm(
        Arc::clone(&snapshots),
        Arc::clone(&revm),
    ));
    r2_overlay
        .commit_block_snapshot(Arc::clone(&snapshot), CommitSnapshotMeta::default())
        .expect("commit snapshot");
    let evaluator = UnifiedOpportunityEvaluator::new(
        UnifiedEvaluatorConfig {
            chain_id: 1,
            executor_address: address!("c02fc3e648d963f146f60bceb3c5a5488eb333e9"),
            owner_address: address!("b8578b6de173c8554ff0390db5a7effa567dda3c"),
            weth_address: WETH_ADDRESS,
            funding_tokens: vec![WETH_ADDRESS],
            ..UnifiedEvaluatorConfig::default()
        },
        Arc::clone(&revm),
        None,
        None,
        None,
    )
    .with_telemetry_sink(Arc::clone(&sink));

    let wave_sink = NoopWaveSink;
    let eval_ctx = OpportunityEvalContext {
        entry_mode: EntryMode::Live,
        clock: clock.as_ref(),
        r2_overlay: &r2_overlay,
        wave_sink: &wave_sink,
        telemetry: sink.as_ref(),
        admission_pre_verified: true,
        admission_wait_us: 0,
        tier_yield_count: 0,
    };

    let ss_frame = StreamFrameSnapshot {
        stream_name: "titan-eu".into(),
        ws_url: "wss://example.invalid".into(),
        connection_epoch: 1,
        seq: 1001,
        target_block: Some(target_block),
        target_slot: Some(901_000),
        fee_recipient: None,
        has_trusted_metadata: true,
        received_at_ms: base_ts_ms as f64,
        earliest_expires_at_ms: (base_ts_ms + 3_000) as f64,
        active_venue_count: 1,
        venues: vec![StreamVenueSnapshot {
            venue_key: "quote:0xc14400000000000000000000000000000000000a".into(),
            quote_address: Some(format!("{pool_a:#x}")),
            maker: Some("Goliath".into()),
            priced_addresses: vec![format!("{pool_a:#x}")],
            state_diff_addresses: vec![format!("{pool_a:#x}")],
            state_diff: BTreeMap::new(),
            input_digest: "d1".into(),
            updated_at_ms: base_ts_ms as f64,
            expires_at_ms: (base_ts_ms + 3_000) as f64,
        }],
        priced_addresses: vec![format!("{pool_a:#x}")],
        state_diff_addresses: vec![format!("{pool_a:#x}")],
        withdrawn_addresses: Vec::new(),
        conflicting_addresses: Vec::new(),
        merged_state_diff: BTreeMap::new(),
        state_diff_digest: format!("{:#x}", B256::repeat_byte(0x11)),
        slot_count: 1,
        venue_input_digests: None,
    };
    let eval_tasks = [
        OpportunityTask {
            task_id: 1001,
            source: OpportunitySource::StateStream,
            stream_name: "titan-eu".into(),
            tier: HotPoolTier::HighPriority,
            block_snapshot: Arc::clone(&snapshot),
            state_diff_overlay: None,
            r2_targets: Vec::new(),
            seed_edge_ids: Vec::new(),
            victim_context: Some(OrderflowPayload::StateStream(Box::new(ss_frame))),
            channel_hint: None,
            target_block: Some(target_block),
            received_at_ms: base_ts_ms,
            cancel_token: Arc::new(AtomicBool::new(false)),
        },
        OpportunityTask {
            task_id: 1002,
            source: OpportunitySource::PublicMempool,
            stream_name: "public-mempool".into(),
            tier: HotPoolTier::BestEffortMempool,
            block_snapshot: Arc::clone(&snapshot),
            state_diff_overlay: None,
            r2_targets: Vec::new(),
            seed_edge_ids: Vec::new(),
            victim_context: Some(OrderflowPayload::PublicMempool {
                tx_hash: B256::repeat_byte(0x22),
                from: Address::repeat_byte(0x01),
                to: Some(pool_a),
                raw_tx: Bytes::new(),
            }),
            channel_hint: None,
            target_block: Some(target_block),
            received_at_ms: base_ts_ms + 1,
            cancel_token: Arc::new(AtomicBool::new(false)),
        },
        OpportunityTask {
            task_id: 1003,
            source: OpportunitySource::MevShare,
            stream_name: "mev-share".into(),
            tier: HotPoolTier::HighPriority,
            block_snapshot: Arc::clone(&snapshot),
            state_diff_overlay: None,
            r2_targets: Vec::new(),
            seed_edge_ids: Vec::new(),
            victim_context: Some(OrderflowPayload::MevShare {
                hint_hash: B256::repeat_byte(0x33),
                logs_json: r#"{"hash":"0x3333333333333333333333333333333333333333333333333333333333333333","logs":[]}"#.into(),
            }),
            channel_hint: None,
            target_block: Some(target_block),
            received_at_ms: base_ts_ms + 2,
            cancel_token: Arc::new(AtomicBool::new(false)),
        },
        OpportunityTask {
            task_id: 1004,
            source: OpportunitySource::Servo,
            stream_name: "servo".into(),
            tier: HotPoolTier::HighPriority,
            block_snapshot: Arc::clone(&snapshot),
            state_diff_overlay: None,
            r2_targets: Vec::new(),
            seed_edge_ids: Vec::new(),
            victim_context: Some(OrderflowPayload::Servo {
                order_id: "a1".into(),
                target_block,
                raw_payload: r#"{"logs":[]}"#.into(),
            }),
            channel_hint: None,
            target_block: Some(target_block),
            received_at_ms: base_ts_ms + 3,
            cancel_token: Arc::new(AtomicBool::new(false)),
        },
        OpportunityTask {
            task_id: 1005,
            source: OpportunitySource::MevBlocker,
            stream_name: "mev-blocker".into(),
            tier: HotPoolTier::HighPriority,
            block_snapshot: Arc::clone(&snapshot),
            state_diff_overlay: None,
            r2_targets: Vec::new(),
            seed_edge_ids: Vec::new(),
            victim_context: Some(OrderflowPayload::MevBlocker {
                tx_hash: B256::repeat_byte(0x55),
                hint_json: r#"{"logs":[]}"#.into(),
            }),
            channel_hint: None,
            target_block: Some(target_block),
            received_at_ms: base_ts_ms + 4,
            cancel_token: Arc::new(AtomicBool::new(false)),
        },
        OpportunityTask {
            task_id: 1006,
            source: OpportunitySource::BlockScan,
            stream_name: "block-scan".into(),
            tier: HotPoolTier::HighPriority,
            block_snapshot: Arc::clone(&snapshot),
            state_diff_overlay: None,
            r2_targets: Vec::new(),
            seed_edge_ids: Vec::new(),
            victim_context: None,
            channel_hint: None,
            target_block: Some(target_block),
            received_at_ms: base_ts_ms + 5,
            cancel_token: Arc::new(AtomicBool::new(false)),
        },
        OpportunityTask {
            task_id: 1007,
            source: OpportunitySource::Claim,
            stream_name: "claim".into(),
            tier: HotPoolTier::BestEffortMempool,
            block_snapshot: Arc::clone(&snapshot),
            state_diff_overlay: None,
            r2_targets: Vec::new(),
            seed_edge_ids: Vec::new(),
            victim_context: Some(OrderflowPayload::Claim {
                claim_id: "claim:test".into(),
                target_contract: pool_a,
                target_block,
            }),
            channel_hint: None,
            target_block: Some(target_block),
            received_at_ms: base_ts_ms + 6,
            cancel_token: Arc::new(AtomicBool::new(false)),
        },
    ];
    for t in &eval_tasks {
        let _ = evaluator
            .evaluate_opportunity_task_detailed(t, &eval_ctx)
            .expect("evaluator task succeeds");
    }
    sink.flush_checkpoints().expect("flush evaluator checkpoints");
    let eval_rows =
        read_checkpoints_jsonl(&dir.join(CHECKPOINTS_JSONL_FILENAME)).expect("read eval cp");
    let eval_cp1_sources: std::collections::BTreeSet<CheckpointSource> = eval_rows
        .iter()
        .filter(|r| r.checkpoint == CheckpointKind::Cp1Ingress)
        .map(|r| r.source)
        .collect();
    assert_eq!(
        eval_cp1_sources.len(),
        7,
        "evaluator MUST emit CP-1 across all 7 sources; got {eval_cp1_sources:?}"
    );
    assert!(
        eval_rows
            .iter()
            .any(|r| r.source == CheckpointSource::BlockScan && r.checkpoint == CheckpointKind::Cp2Quotes),
        "BlockScan must emit CP-2"
    );
    assert!(
        eval_rows
            .iter()
            .any(|r| r.source == CheckpointSource::BlockScan && r.checkpoint == CheckpointKind::Cp3EnumSeats),
        "BlockScan must emit CP-3"
    );

    // Part B: Emit full end-to-end CP-1..CP-5 records across ALL 7 sources (including `slot0`,
    // `slot1`, `passA`, `passB`, `block-scan`, `claim`, `packed_0x16` + `single`, and `CP-5`
    // receipts via `sink.checkpoint_emitter()`) and run the REAL offline `scripts/checkpoint-audit.py`!
    let emitter = sink
        .checkpoint_emitter()
        .expect("checkpoint emitter must be mounted");
    let source_specs: &[(CheckpointSource, &str, &str, &str, bool)] = &[
        (CheckpointSource::StateStream, "titan-eu", "slot0", "titan", true),
        (CheckpointSource::StateStream, "titan-eu", "slot1", "titan", false),
        (CheckpointSource::PublicMempool, "public-mempool", "passA", "flashbots", false),
        (CheckpointSource::MevShare, "mev-share", "passB", "flashbots-mev-share", false),
        (CheckpointSource::Servo, "servo", "passA", "servo", false),
        (CheckpointSource::MevBlocker, "mev-blocker", "passA", "mev-blocker", false),
        (CheckpointSource::BlockScan, "block-scan", "block-scan", "beaverbuild", false),
        (CheckpointSource::Claim, "claim", "claim", "titan", false),
    ];
    let seq_guard = Mutex::new(2000u64);
    for &(src, stream, maker_slot, builder, is_packed) in source_specs {
        let seq = {
            let mut g = seq_guard.lock().expect("seq lock");
            *g += 1;
            *g
        };
        let ts = base_ts_ms + seq;

        let mut cp1 = sink
            .new_checkpoint_record(CheckpointKind::Cp1Ingress, src, ts, target_block, stream)
            .with_seq(seq)
            .with_maker_slot(maker_slot);
        cp1.seen = Some(true);
        if src == CheckpointSource::StateStream {
            cp1.maker_name = Some("Goliath".into());
            cp1.state_diff_slot_matched = Some(true);
        } else if matches!(
            src,
            CheckpointSource::PublicMempool
                | CheckpointSource::MevShare
                | CheckpointSource::Servo
                | CheckpointSource::MevBlocker
        ) {
            cp1.victim_tx_hash = Some(format!("0x{:064x}", seq));
            cp1.has_raw_tx = Some(src != CheckpointSource::MevShare);
            cp1.has_sender_from = Some(true);
        }
        sink.record_checkpoint(cp1);

        let mut cp2 = sink
            .new_checkpoint_record(CheckpointKind::Cp2Quotes, src, ts + 1, target_block, stream)
            .with_seq(seq)
            .with_maker_slot(maker_slot);
        cp2.all_pools_in_catalog = Some(true);
        cp2.quoted_edges = Some(42);
        cp2.r2_probed_edges = Some(8);
        cp2.compiled_leg_ok = Some(true);
        sink.record_checkpoint(cp2);

        let mut cp3 = sink
            .new_checkpoint_record(CheckpointKind::Cp3EnumSeats, src, ts + 2, target_block, stream)
            .with_seq(seq)
            .with_maker_slot(maker_slot);
        cp3.cycle_enumerated = Some(true);
        cp3.cycles_found = Some(16);
        cp3.hop_count = Some(2);
        cp3.selected_into_seats = Some(true);
        cp3.seats_selected = Some(8);
        cp3.all_rev_seats = Some(0);
        cp3.enum_ms = Some(1.25);
        sink.record_checkpoint(cp3);

        let mut cp4 = sink
            .new_checkpoint_record(CheckpointKind::Cp4SettleBid, src, ts + 3, target_block, stream)
            .with_seq(seq)
            .with_maker_slot(maker_slot);
        cp4.canonical_pools = Some(vec![format!("{pool_a:#x}"), format!("{pool_b:#x}")]);
        cp4.amount_in_wei = Some(one_eth.to_string());
        cp4.sim_gross_wei = Some("250000000000000".into());
        cp4.sim_gas_used = Some(290_000);
        cp4.sim_base_gas_wei = Some("30000000000000".into());
        cp4.sim_coinbase_bid_wei = Some("200000000000000".into());
        cp4.winner_kind = Some(if is_packed { "packed_0x16" } else { "single" }.into());
        cp4.packed_cycles = Some(if is_packed { 2 } else { 1 });
        if src == CheckpointSource::StateStream {
            cp4.packed_makers = Some(vec!["Goliath".into()]);
        }
        sink.record_checkpoint(cp4);

        let mut cp5 = CheckpointRecordV1::cp5_submit_receipt(
            emitter.checkpoint_run_mode(),
            src,
            ts + 4,
            target_block,
            emitter.checkpoint_binary_git_sha(),
            stream,
        )
        .with_seq(seq)
        .with_maker_slot(maker_slot);
        cp5.submitted = Some(true);
        cp5.channel = Some("builder_bundle".into());
        cp5.target_builders = Some(vec![builder.into()]);
        cp5.nonce = Some(400 + seq);
        cp5.replacement_uuid = Some(format!("{stream}:{maker_slot}:{target_block}"));
        cp5.replacement_seq = Some(seq);
        cp5.http_status = Some(200);
        cp5.builder_accepted = Some(true);
        emitter.emit_checkpoint(cp5);
    }

    sink.shutdown().expect("clean telemetry shutdown");
    let cp_path = dir.join(CHECKPOINTS_JSONL_FILENAME);
    assert!(cp_path.exists(), "checkpoints.jsonl must exist on disk");

    let all_rows = read_checkpoints_jsonl(&cp_path).expect("read back full checkpoints.jsonl");
    for row in &all_rows {
        assert_eq!(row.schema_version, CHECKPOINT_AUDIT_SCHEMA_VERSION);
        assert_eq!(row.mode, CheckpointRunMode::DryRun);
        assert_eq!(row.binary_git_sha, "e9074b1f6ba3");
    }
    for src in ALL_CHECKPOINT_SOURCES {
        for kind in ALL_CHECKPOINT_KINDS {
            assert!(
                all_rows
                    .iter()
                    .any(|r| r.source == src && r.checkpoint == kind),
                "missing checkpoint {kind} for source {src}"
            );
        }
    }

    // Invoke REAL offline `scripts/checkpoint-audit.py` (with `--reth-rpc none` so 0 network/RPC!)
    let repo_root = Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .and_then(Path::parent)
        .expect("workspace root");
    let auditor_script = repo_root.join("scripts/checkpoint-audit.py");
    assert!(
        auditor_script.exists(),
        "scripts/checkpoint-audit.py must exist at {}",
        auditor_script.display()
    );
    let output = Command::new("python3")
        .arg(&auditor_script)
        .arg(&dir)
        .arg("--reth-rpc")
        .arg("none")
        .arg("--skip-storage-verify")
        .arg("--out-dir")
        .arg(&out_dir)
        .output()
        .expect("spawn scripts/checkpoint-audit.py");
    assert!(
        output.status.success(),
        "scripts/checkpoint-audit.py MUST exit rc==0; rc={:?}\nstdout={}\nstderr={}",
        output.status.code(),
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr),
    );

    let report_json_path = out_dir.join("checkpoint_audit_report.json");
    let report_md_path = out_dir.join("checkpoint_audit_report.md");
    assert!(report_json_path.exists(), "checkpoint_audit_report.json missing");
    assert!(report_md_path.exists(), "checkpoint_audit_report.md missing");

    let report: serde_json::Value = serde_json::from_str(
        &fs::read_to_string(&report_json_path).expect("read checkpoint_audit_report.json"),
    )
    .expect("parse checkpoint_audit_report.json");
    assert_eq!(report["readerMode"], "checkpoints.jsonl");
    assert_eq!(report["invalidCheckpointLines"], 0);
    assert!(
        report["schemaVersions"]["cp-audit-v1"]
            .as_u64()
            .unwrap_or(0)
            >= 40
    );
    for src in ALL_CHECKPOINT_SOURCES {
        let s = src.as_str();
        let row = &report["sevenSourceFunnel"][s];
        assert!(row["cp1Seen"].as_u64().unwrap_or(0) >= 1, "source {s} cp1Seen");
        assert!(row["cp2Quoted"].as_u64().unwrap_or(0) >= 1, "source {s} cp2Quoted");
        assert!(row["cp3Enumerated"].as_u64().unwrap_or(0) >= 1, "source {s} cp3Enumerated");
        assert!(row["cp4Sized"].as_u64().unwrap_or(0) >= 1, "source {s} cp4Sized");
        assert!(row["cp5Submitted"].as_u64().unwrap_or(0) >= 1, "source {s} cp5Submitted");
    }
    assert!(report["packing0x16Stats"]["packed0x16Waves"].as_u64().unwrap_or(0) >= 1);
    assert!(report["builderReceiptBreakdown"]["accepted"].as_u64().unwrap_or(0) >= 8);
    assert!(report["makerSlotBreakdown"]["slot0"]["waves"].as_u64().unwrap_or(0) >= 1);
    assert!(report["makerSlotBreakdown"]["slot1"]["waves"].as_u64().unwrap_or(0) >= 1);
    assert!(report["makerSlotBreakdown"]["passA"]["waves"].as_u64().unwrap_or(0) >= 1);
    assert!(report["makerSlotBreakdown"]["passB"]["waves"].as_u64().unwrap_or(0) >= 1);

    let _ = fs::remove_dir_all(&dir);
}
