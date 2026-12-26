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
    scrub_log_secrets, validate_journal_identity, validate_rpc_error_reason, write_frbin_segment,
    EffectiveMidProgress, FlightRecorderSqlite, FrameCompletionRecord, GapReportV2,
    OrderflowDropReason, OrderflowHeadFlags, OrderflowJournalCloseReceipt, OrderflowJournalRecord,
    OrderflowJournalWriter, OrderflowTxSource,
    RouteTelemetryRecord, StateStreamEvalOutcome, StateStreamLogRecord, StateStreamShadowRecord,
    UnifiedTelemetryConfig, UnifiedTelemetrySink, GAP_REPORT_V2_SCHEMA, STATE_STREAM_LOG_PREFIX,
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
    assert!(latency_py.exists(), "host latency.py missing at {}", latency_py.display());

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
    assert_eq!(gap.source_mode, "flight-recorder");
    assert_eq!(gap.priced_address_source, "flight-recorder");
    assert!(gap.trace_failed_blocks.is_empty());
    assert_eq!(gap.direction_leg_diagnostics.count, 0);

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
            listener_root.join("package.json"),
            c08_stage.join("listener/package.json"),
        )
        .expect("symlink package.json");
        for entry in fs::read_dir(listener_root.join("src/searcher")).expect("read searcher") {
            let entry = entry.expect("entry");
            let name = entry.file_name();
            if name != "test" {
                symlink(
                    entry.path(),
                    c08_stage.join("listener/src/searcher").join(name),
                )
                .expect("symlink searcher entry");
            }
        }
    }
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
