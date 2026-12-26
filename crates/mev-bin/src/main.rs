//! Pure-Rust single-binary MEV Searcher (`mev-searcher`).
//!
//! Hard invariants enforced from Wave R0-B Day 1:
//! - UNCONDITIONAL `#[global_allocator] static GLOBAL: mimalloc::MiMalloc = mimalloc::MiMalloc;`
//!   (NEVER behind any cfg/feature flag — prevents silent regression to glibc ptmalloc2).
//! - 3 synchronized entrypoints (`live`, `replay`, `accept`) compiled into the SAME binary and
//!   wired through the SAME `mev-contracts` traits (`BlockFeed`, `OrderflowFeed`, `WaveSink`,
//!   `TelemetryAndJournal`, `RuntimeClock`, `BlockSnapshotStore`) and `SearcherCore` harness.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use alloy_primitives::{Address, B256, Bytes, U256};
use clap::{Args, Parser, Subcommand, ValueEnum};
use mev_contracts::{
    BlockHeaderSummary, BlockSnapshot, BlockSnapshotStore, BlockTimingRecord, EntryMode,
    JournalRunIdentity, LiveSafetyConfig, OrderflowStreamKind, QuoteOverlay, ReplayTimingMode,
    RunDirContract, RuntimeClock, SqlTraceEventRow, StaticTopology, SystemClock,
    TelemetryAndJournal, VirtualClock, WaveCandidate, WaveDispositionKind, WaveSink,
};
use mev_core::state_stream_journal::core::{
    self as journal_core, RecordedAmountExecutionStatus, RecordedAmountPhase,
    RecordedCycleAmountFact, RecordedCycleExecutionFact, RecordedCycleMode,
    RecordedEnumCandidateFact, RecordedEvaluationFacts, RecordedR2QuoteFact,
    RecordedR2QuoteSource,
};
use mev_core::state_stream_journal::disk_writer::{
    CoreObj, JournalActor, JournalDiskWriterConfig,
};
use mev_core::{SearcherCore, UnifiedTelemetrySink};
use mev_streams::{AcceptBlockFeed, LiveBlockFeed, ReplayBlockFeed, UnifiedOrderflowFeed};
use mev_submitter::DryRunWaveSink;

#[global_allocator]
static GLOBAL: mimalloc::MiMalloc = mimalloc::MiMalloc;

#[derive(Debug, Parser)]
#[command(
    name = "mev-searcher",
    version,
    about = "Pure-Rust MEV Searcher (Live-First 3-Entrypoint Single Binary: live | replay | accept)"
)]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Debug, Subcommand)]
enum Command {
    /// Live real-time searcher (Beacon SSE + Reth newHeads + 6 orderflow streams + 4-channel WaveSink)
    Live(LiveArgs),
    /// Offline 0-CU deterministic / wall-1x preemptive replay against frozen Stage 0 corpora
    Replay(ReplayArgs),
    /// Offline 0-CU 177-family protocol acceptance harness (full 95k+ quoted edges)
    Accept(AcceptArgs),
}

#[derive(Debug, Args)]
struct LiveArgs {
    /// Authorized run output directory owning the 8 Stage 6.5.4 artifact families
    #[arg(long)]
    run_dir: PathBuf,
    /// Ethereum chain ID (mainnet = 1)
    #[arg(long, default_value_t = 1)]
    chain_id: u64,
    /// Dry-run mode (real fast_sign EIP-1559 signing, zero network broadcast)
    #[arg(long, default_value_t = true)]
    dry_run: bool,
    /// Beacon SSE head feed URL
    #[arg(long, default_value = "http://127.0.0.1:5052/eth/v1/events?topics=head")]
    beacon_sse_url: String,
    /// Local Reth WebSocket URL
    #[arg(long, default_value = "ws://127.0.0.1:8546")]
    reth_ws_url: String,
    /// Force cold L0 fresh-prices startup
    #[arg(long, default_value_t = false)]
    fresh_prices: bool,
}

#[derive(Debug, Clone, Copy, ValueEnum)]
enum CliReplayMode {
    Sequential,
    #[value(name = "wall-1x")]
    Wall1x,
    #[value(name = "event-overlap")]
    EventOverlap,
}

impl From<CliReplayMode> for ReplayTimingMode {
    fn from(value: CliReplayMode) -> Self {
        match value {
            CliReplayMode::Sequential => ReplayTimingMode::Sequential,
            CliReplayMode::Wall1x => ReplayTimingMode::Wall1x,
            CliReplayMode::EventOverlap => ReplayTimingMode::EventOverlap,
        }
    }
}

#[derive(Debug, Args)]
struct ReplayArgs {
    /// Authorized output directory for replay artifacts (`live.log`, JSONL, `index.sqlite`)
    #[arg(long)]
    run_dir: PathBuf,
    /// Replay timing discipline (`sequential`, `wall-1x`, or `event-overlap`)
    #[arg(long, value_enum, default_value_t = CliReplayMode::Sequential)]
    mode: CliReplayMode,
    /// Optional Stage 0 corpus directory (e.g. package-b-dryrun)
    #[arg(long)]
    corpus_dir: Option<PathBuf>,
    /// Ethereum chain ID (mainnet = 1)
    #[arg(long, default_value_t = 1)]
    chain_id: u64,
    /// Run the offline 5-frame Stage 7A real-tool contract smoke harness into `--run-dir`
    #[arg(long, default_value_t = false)]
    stage7a_smoke: bool,
}

#[derive(Debug, Args)]
struct AcceptArgs {
    /// Authorized output directory for acceptance artifacts & `flight-recorder/index.sqlite`
    #[arg(long)]
    run_dir: PathBuf,
    /// Anchor block number for 177-family acceptance verification
    #[arg(long, default_value_t = 26_708_786)]
    anchor_block: u64,
    /// Ethereum chain ID (mainnet = 1)
    #[arg(long, default_value_t = 1)]
    chain_id: u64,
}

fn default_dry_run_safety_config(chain_id: u64, run_dir: &Path) -> LiveSafetyConfig {
    LiveSafetyConfig {
        chain_id,
        dry_run: true,
        broadcast_enabled: false,
        max_single_tx_eth_wei: U256::from(1_000_000_000_000_000_000u128),
        min_owner_eth_balance_wei: U256::from(100_000_000_000_000_000u128),
        max_gas_price_wei: U256::from(100_000_000_000u128),
        min_net_profit_wei: U256::from(1_000_000_000_000_000u128),
        require_pending_bounded_live_session: true,
        require_coinbase_tipper_deployed: true,
        enforce_standing_position_safety: true,
        require_trusted_metadata_for_wave: true,
        executor_address: Address::repeat_byte(0xc0),
        owner_address: Address::repeat_byte(0xb8),
        coinbase_tipper_address: Address::repeat_byte(0x77),
        authorized_run_dir: run_dir.display().to_string(),
        protected_addresses: vec![Address::repeat_byte(0xc0)],
    }
}

fn initial_snapshot(chain_id: u64, block_number: u64) -> Arc<BlockSnapshotStore> {
    let topology = StaticTopology::build(chain_id, "l1-177fam", B256::repeat_byte(0x11), vec![]);
    let snap = Arc::new(BlockSnapshot {
        execution_epoch: 0,
        graph_generation: 0,
        block_number,
        block_hash: B256::repeat_byte(0xaa),
        parent_hash: B256::repeat_byte(0x99),
        timestamp_sec: 1_798_000_000,
        base_fee_per_gas_wei: 10_000_000_000,
        next_base_fee_wei: 10_500_000_000,
        gas_limit: 36_000_000,
        gas_used: 18_000_000,
        static_topology: topology,
        quote_overlay: Arc::new(QuoteOverlay::default()),
    });
    Arc::new(BlockSnapshotStore::new(snap))
}

/// Deterministic offline 5-frame Stage 7A contract generator exercising REAL `JournalActor`,
/// REAL `UnifiedTelemetrySink` (`rusqlite` `index.sqlite`), and REAL `DryRunWaveSink` (`fast_sign`).
/// Output feeds directly into host `latency.py` and `C08` (`abc-journal`, `abc-live`, `abc-perf`).
async fn run_stage7a_offline_smoke(args: &ReplayArgs) -> Result<(), String> {
    let run_id = "stage7a-r0b-smoke-001";
    let contract = RunDirContract::from_run_dir(&args.run_dir);
    let telemetry = Arc::new(UnifiedTelemetrySink::open(contract.clone())?);
    let safety_cfg = default_dry_run_safety_config(args.chain_id, &args.run_dir);
    // Anvil deterministic test key #0 strictly for offline dry-run signing verification
    let test_pk = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
    let wave_sink = Arc::new(DryRunWaveSink::new(args.chain_id, test_pk, safety_cfg.clone()));

    let base_ts_ms: u64 = 1_798_000_000_000;
    let clock = Arc::new(VirtualClock::new(base_ts_ms));

    // Affirmative C08 dry-run marker
    telemetry.emit_live_log_line("[searcher/bootstrap] SEARCHER_DRY_RUN=1 dryRun=true mode=replay")?;

    // Open REAL JournalActor with full 6+2 C08 identity fields and 0600 permissions
    let identity = JournalRunIdentity {
        release_commit: "729c7db1".to_string(),
        l0_pricing_kernel_id:
            "750501d3d08380a32f8ca017b334f6c63f4e8b0762f660dbbf4ead46fcdcf8bc".to_string(),
        l1_family_fingerprint: "l1-177fam-r0b".to_string(),
        runtime_input_edge_sha256: format!("0x{}", "11".repeat(32)),
        botvm_address: "0xc02fc3e648d963f146f60bceb3c5a5488eb333e9".to_string(),
        botvm_code_hash: format!("0x{}", "22".repeat(32)),
    };
    let mut jcfg = JournalDiskWriterConfig::new(
        contract.state_stream_frames_base.clone(),
        args.run_dir.clone(),
    );
    jcfg.run_id = Some(run_id.to_string());
    let journal = JournalActor::open(jcfg)?;

    let policy_node = CoreObj::new("policy")
        .s("runId", run_id)
        .u("chainId", args.chain_id)
        .s("releaseCommit", &identity.release_commit)
        .s("l0PricingKernelId", &identity.l0_pricing_kernel_id)
        .s("l1FamilyFingerprint", &identity.l1_family_fingerprint)
        .s("runtimeInputEdgeSha256", &identity.runtime_input_edge_sha256)
        .s("botvmAddress", &identity.botvm_address)
        .s("botvmCodeHash", &identity.botvm_code_hash)
        .build();
    let _ = journal.send_record(policy_node, base_ts_ms);

    let parent_block: u64 = 26_708_684;
    let target_block: u64 = 26_708_685;
    let parent_hash_hex = format!("0x{}", "aa".repeat(32));
    let pool_hex = "0x1111111111111111111111111111111111111111";
    let weth_hex = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";

    // Record block publication-observer (<20ms) and endpoint-prewarm (<5ms) timings
    telemetry.record_block_timing(&BlockTimingRecord {
        phase: "publication-observer".into(),
        status: "returned".into(),
        source_block: parent_block,
        wall_ms: 2.1,
    })?;
    telemetry.record_block_timing(&BlockTimingRecord {
        phase: "endpoint-prewarm".into(),
        status: "returned".into(),
        source_block: parent_block,
        wall_ms: 0.4,
    })?;

    // Emit 5 realistic frames across BOTH `bombora` and `titan-eu`
    let specs: [(&str, u64, &str, bool, f64); 5] = [
        ("bombora", 1, "profitable_opportunity", true, 3.2),
        ("titan-eu", 1, "net_profit_below_threshold", false, 2.8),
        ("bombora", 2, "no_profitable_amount", false, 2.4),
        ("titan-eu", 2, "profitable_opportunity", true, 3.5),
        ("bombora", 3, "net_profit_below_threshold", false, 2.1),
    ];

    for (idx, (stream_name, seq, outcome, is_profit, eval_ms)) in specs.iter().enumerate() {
        let trace_id: i64 = 101 + idx as i64;
        let received_at_ms = base_ts_ms + (idx as u64) * 50;
        let eval_started_at_ms = received_at_ms + 1;
        clock.set_ms(eval_started_at_ms + 3);

        let ws_url = if *stream_name == "bombora" {
            "wss://us-rpc.bombora.build"
        } else {
            "wss://eu.data.titanbuilder.xyz"
        };

        let mut merged = BTreeMap::new();
        let mut slots = BTreeMap::new();
        slots.insert(format!("0x{:064x}", 1), format!("0x{:064x}", idx + 1));
        merged.insert(pool_hex.to_string(), slots);

        let snap = mev_contracts::StreamFrameSnapshot {
            stream_name: (*stream_name).to_string(),
            ws_url: ws_url.to_string(),
            connection_epoch: 1,
            seq: *seq,
            target_block: Some(target_block),
            target_slot: Some(11_000_000),
            fee_recipient: Some(mev_contracts::DEFAULT_BOMBORA_FEE_RECIPIENT.to_string()),
            has_trusted_metadata: true,
            received_at_ms: received_at_ms as f64,
            earliest_expires_at_ms: (received_at_ms + 5_000) as f64,
            active_venue_count: 1,
            venues: vec![mev_contracts::StreamVenueSnapshot {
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

        // 1. Write `frame` record to JournalActor
        let frame_node = CoreObj::new("frame")
            .s("runId", run_id)
            .s("streamName", *stream_name)
            .u("connectionEpoch", 1)
            .u("seq", *seq)
            .u("targetBlock", target_block)
            .u("parentBlock", parent_block)
            .s("parentBlockHash", &parent_hash_hex)
            .n(
                "frame",
                mev_core::state_stream_journal::disk_writer::snapshot_to_core_node(&snap, ws_url),
            )
            .build();
        let _ = journal.send_frame(stream_name, 1, *seq, frame_node, received_at_ms);

        // 2. If profitable, run REAL `DryRunWaveSink::submit_wave` (real fast_sign!)
        let mut first_wave_ready_at_ms: Option<u64> = None;
        if *is_profit {
            let cand = WaveCandidate {
                stream_name: (*stream_name).to_string(),
                connection_epoch: 1,
                seq: *seq,
                target_block,
                parent_block,
                head_hash: B256::repeat_byte(0xaa),
                graph_generation: 1,
                execution_epoch: 1,
                logical_replacement_uuid: mev_contracts::format_logical_replacement_uuid(
                    stream_name,
                    target_block,
                    0,
                ),
                cancel_gen: 0,
                revision: 1,
                wave_index: 1,
                edge_ids: vec!["edge-a".into(), "edge-b".into()],
                executor_address: safety_cfg.executor_address,
                profit_token: Address::repeat_byte(0xc0),
                gross_profit_wei: U256::from(20_000_000_000_000_000u128),
                net_profit_wei: U256::from(15_000_000_000_000_000u128),
                coinbase_bid_wei: U256::from(12_000_000_000_000_000u128),
                gas_limit: 350_000,
                max_fee_per_gas_wei: 20_000_000_000,
                max_priority_fee_per_gas_wei: 1_000_000_000,
                nonce: (idx as u64) + 1,
                calldata: Bytes::from_static(&[0xde, 0xad, 0xbe, 0xef]),
                pinned_venue_versions: vec![(format!("quote:{pool_hex}"), 1)],
                shared_state_versions: vec![],
                quote_expiry_ms: received_at_ms + 5_000,
                frame_deadline_ms: received_at_ms + 280,
                received_at_ms,
                eval_started_at_ms,
            };
            let disp = wave_sink.submit_wave(&cand, clock.as_ref());
            if disp.kind != WaveDispositionKind::DryRunSignedReady {
                return Err(format!("DryRunWaveSink failed on frame {idx}: {:?}", disp.reason));
            }
            first_wave_ready_at_ms = disp.first_wave_ready_at_ms;
            telemetry.record_wave_disposition(&disp)?;

            let mark_node = CoreObj::new("frame_submitted_mark")
                .s("runId", run_id)
                .s("streamName", *stream_name)
                .u("connectionEpoch", 1)
                .u("seq", *seq)
                .u("targetBlock", target_block)
                .u("parentBlock", parent_block)
                .s("parentBlockHash", &parent_hash_hex)
                .b("submitted", true)
                .os("submissionId", disp.submission_id.as_deref())
                .u("wave", 1)
                .build();
            let _ = journal.send_submitted_mark_once(
                stream_name,
                1,
                *seq,
                disp.submission_id.as_deref().unwrap_or(""),
                mark_node,
                clock.now_unix_ms(),
            );
        }

        // 3. Emit `frame_lifecycle` with full `recordingFacts`, `enumBreakdown`, and `firstWaveReadyAtMs`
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
                    gross_profit_weth: Some(if *is_profit { "20000000000000000" } else { "0" }.into()),
                    gas_used: Some("210000".into()),
                    est_net_wei: Some(if *is_profit { "15000000000000000" } else { "0" }.into()),
                    phase: Some(RecordedAmountPhase::Coarse),
                    reason: None,
                }],
            }],
            compilation: None,
            self_heal: None,
        };
        let enum_bd = CoreObj::empty().b("usedFrozenClosure", true).build();
        let mut lc = CoreObj::new("frame_lifecycle")
            .s("runId", run_id)
            .s("streamName", *stream_name)
            .u("connectionEpoch", 1)
            .u("seq", *seq)
            .u("targetBlock", target_block)
            .u("parentBlock", parent_block)
            .s("parentBlockHash", &parent_hash_hex)
            .u("receivedAtMs", received_at_ms)
            .u("evalStartedAtMs", eval_started_at_ms)
            .of("evalMs", Some(*eval_ms))
            .b("isHotFrame", true)
            .s("lifecycleOutcome", if *is_profit { "submitted" } else { "evaluated" })
            .s("evalOutcome", *outcome)
            .n("enumBreakdown", enum_bd)
            .n("recordingFacts", journal_core::facts_to_node(&facts));
        if let Some(ready_ms) = first_wave_ready_at_ms {
            lc = lc
                .u("firstWaveReadyAtMs", ready_ms)
                .u("callbackEmitToTsEnterMs", 0);
        }
        let _ = journal.send_terminal_lifecycle_once(
            stream_name,
            1,
            *seq,
            lc.build(),
            clock.now_unix_ms(),
        );

        // 4. Emit matching `[searcher/state-stream] ...` line for `latency.py` & `abc-live.ts::matchPrinted`
        let mut log_line = format!(
            "[searcher/state-stream] stream={stream_name} connectionEpoch=1 target={target_block} seq={seq} outcome={outcome} cycles=1 r2Cap=0 r2=0.8ms enum=0.9ms r3a=1.1ms r3aBuild=0.1ms r3aRustMs=0.9ms total={eval_ms:.2}ms closureFb=0 receivedAtMs={received_at_ms} evalStartedAtMs={eval_started_at_ms}"
        );
        if let Some(ready_ms) = first_wave_ready_at_ms {
            log_line.push_str(&format!(" firstWaveReadyAtMs={ready_ms}"));
        }
        telemetry.emit_live_log_line(&log_line)?;

        // 5. Persist matching `trace_events` rows in `rusqlite` `flight-recorder/index.sqlite`
        for (stage_id, stage_name, is_term) in [
            (0i64, "S0_FRAME_START", 0i64),
            (4i64, "S4_R2_PROBE", 0i64),
            (5i64, "S5_ENUM", 0i64),
        ] {
            telemetry.record_trace_event(&SqlTraceEventRow {
                trace_id,
                timestamp_ns: format!("{}000000", received_at_ms + stage_id as u64),
                elapsed_us: (stage_id + 1) * 200,
                target_block: target_block as i64,
                stage_id,
                stage_name: stage_name.into(),
                source_kind: 1,
                source_name: "state_stream".into(),
                stall_code: 0,
                stall_name: "NONE".into(),
                is_terminal: is_term,
                victim_key: format!("{stream_name}:{seq}"),
                victim_tx_hash: None,
                stream_name: Some((*stream_name).to_string()),
                stream_seq: Some(*seq as i64),
                outcome: Some((*outcome).to_string()),
                gross_wei: None,
                net_wei: None,
                onchain_winner_tx: None,
                postmortem_verdict: None,
                payload_json: Some(r#"{"connectionEpoch":1}"#.into()),
            })?;
        }
        if *is_profit {
            telemetry.record_trace_event(&SqlTraceEventRow {
                trace_id,
                timestamp_ns: format!("{}000000", first_wave_ready_at_ms.unwrap_or(received_at_ms)),
                elapsed_us: 3200,
                target_block: target_block as i64,
                stage_id: 9,
                stage_name: "S9_SIGNED".into(),
                source_kind: 1,
                source_name: "state_stream".into(),
                stall_code: 0,
                stall_name: "NONE".into(),
                is_terminal: 1,
                victim_key: format!("{stream_name}:{seq}"),
                victim_tx_hash: None,
                stream_name: Some((*stream_name).to_string()),
                stream_seq: Some(*seq as i64),
                outcome: Some((*outcome).to_string()),
                gross_wei: Some("20000000000000000".into()),
                net_wei: Some("15000000000000000".into()),
                onchain_winner_tx: None,
                postmortem_verdict: None,
                payload_json: Some(r#"{"connectionEpoch":1}"#.into()),
            })?;
        }
    }

    // Close JournalActor cleanly (writes `recorder_close` with `clean: true`)
    let _ = journal.close(clock.now_unix_ms());

    // Drive unified SearcherCore harness through ReplayBlockFeed + UnifiedOrderflowFeed + ordered shutdown
    let mut core = SearcherCore {
        entry_mode: EntryMode::Replay,
        safety_config: safety_cfg,
        clock,
        snapshots: initial_snapshot(args.chain_id, parent_block),
        block_feed: Box::new(ReplayBlockFeed::from_headers(vec![BlockHeaderSummary {
            number: parent_block,
            hash: B256::repeat_byte(0xaa),
            parent_hash: B256::repeat_byte(0x99),
            timestamp_sec: 1_798_000_000,
            base_fee_per_gas_wei: 10_000_000_000,
            gas_limit: 36_000_000,
            gas_used: 18_000_000,
            slot: Some(11_000_000),
        }])),
        orderflow_feed: Box::new(UnifiedOrderflowFeed::from_events(
            vec![OrderflowStreamKind::StateStream],
            vec![],
        )),
        wave_sink,
        telemetry,
    };
    let summary = core.run_until_complete().await?;
    println!(
        "stage7a-smoke complete: mode={:?} block_events={} shutdown_phases={}",
        summary.entry_mode,
        summary.block_events_processed,
        summary.shutdown_phases.len()
    );
    Ok(())
}

async fn run_cli(cli: Cli) -> Result<(), String> {
    let test_pk = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
    match cli.command {
        Command::Live(args) => {
            if !args.dry_run {
                return Err(
                    "Wave R0-B skeleton refuses live broadcast; run with --dry-run until Wave R5"
                        .into(),
                );
            }
            let safety_cfg = default_dry_run_safety_config(args.chain_id, &args.run_dir);
            let telemetry = Arc::new(UnifiedTelemetrySink::open(RunDirContract::from_run_dir(
                &args.run_dir,
            ))?);
            let wave_sink = Arc::new(DryRunWaveSink::new(args.chain_id, test_pk, safety_cfg.clone()));
            let mut core = SearcherCore {
                entry_mode: EntryMode::Live,
                safety_config: safety_cfg,
                clock: Arc::new(SystemClock),
                snapshots: initial_snapshot(args.chain_id, 0),
                block_feed: Box::new(LiveBlockFeed::new(args.beacon_sse_url, args.reth_ws_url)),
                orderflow_feed: Box::new(UnifiedOrderflowFeed::all_six_streams()),
                wave_sink,
                telemetry,
            };
            let summary = core.run_until_complete().await?;
            println!(
                "mev-searcher live skeleton ready: dry_run={} fresh_prices={} shutdown_phases={}",
                args.dry_run,
                args.fresh_prices,
                summary.shutdown_phases.len()
            );
            Ok(())
        }
        Command::Replay(args) => {
            if args.stage7a_smoke {
                return run_stage7a_offline_smoke(&args).await;
            }
            let timing: ReplayTimingMode = args.mode.into();
            let safety_cfg = default_dry_run_safety_config(args.chain_id, &args.run_dir);
            let telemetry = Arc::new(UnifiedTelemetrySink::open(RunDirContract::from_run_dir(
                &args.run_dir,
            ))?);
            let wave_sink = Arc::new(DryRunWaveSink::new(args.chain_id, test_pk, safety_cfg.clone()));
            let mut core = SearcherCore {
                entry_mode: EntryMode::Replay,
                safety_config: safety_cfg,
                clock: Arc::new(VirtualClock::new(1_798_000_000_000)),
                snapshots: initial_snapshot(args.chain_id, 0),
                block_feed: Box::new(ReplayBlockFeed::from_headers(vec![])),
                orderflow_feed: Box::new(UnifiedOrderflowFeed::all_six_streams()),
                wave_sink,
                telemetry,
            };
            let summary = core.run_until_complete().await?;
            println!(
                "mev-searcher replay skeleton ready: timing={timing:?} corpus={:?} shutdown_phases={}",
                args.corpus_dir,
                summary.shutdown_phases.len()
            );
            Ok(())
        }
        Command::Accept(args) => {
            let registry = mev_selector_vm::definition::SelectorFamilyRegistry::default();
            let rounded_seed = mev_botvm::round_amount_step(
                U256::from(10_000_000_000_000_000u128),
                U256::from(1u64),
                mev_botvm::AmountRoundingMode::Floor,
            );
            let safety_cfg = default_dry_run_safety_config(args.chain_id, &args.run_dir);
            let telemetry = Arc::new(UnifiedTelemetrySink::open(RunDirContract::from_run_dir(
                &args.run_dir,
            ))?);
            let wave_sink = Arc::new(DryRunWaveSink::new(args.chain_id, test_pk, safety_cfg.clone()));
            let mut core = SearcherCore {
                entry_mode: EntryMode::Accept,
                safety_config: safety_cfg,
                clock: Arc::new(VirtualClock::new(1_798_000_000_000)),
                snapshots: initial_snapshot(args.chain_id, args.anchor_block),
                block_feed: Box::new(AcceptBlockFeed::new(BlockHeaderSummary {
                    number: args.anchor_block,
                    hash: B256::repeat_byte(0xbb),
                    parent_hash: B256::repeat_byte(0xaa),
                    timestamp_sec: 1_798_000_000,
                    base_fee_per_gas_wei: 10_000_000_000,
                    gas_limit: 36_000_000,
                    gas_used: 18_000_000,
                    slot: None,
                })),
                orderflow_feed: Box::new(UnifiedOrderflowFeed::all_six_streams()),
                wave_sink,
                telemetry,
            };
            let summary = core.run_until_complete().await?;
            println!(
                "mev-searcher accept skeleton ready: anchor_block={} block_events={} shutdown_phases={} l1_fp={} seed={}",
                args.anchor_block,
                summary.block_events_processed,
                summary.shutdown_phases.len(),
                registry.compute_fingerprint_sha256(),
                rounded_seed,
            );
            Ok(())
        }
    }
}

#[tokio::main(flavor = "multi_thread")]
async fn main() {
    let cli = Cli::parse();
    if let Err(err) = run_cli(cli).await {
        eprintln!("mev-searcher error: {err}");
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clap_parses_all_three_live_first_entrypoints() {
        let live = Cli::try_parse_from(["mev-searcher", "live", "--run-dir", "/tmp/live-r0b"])
            .expect("live parses");
        assert!(matches!(live.command, Command::Live(_)));

        let replay = Cli::try_parse_from([
            "mev-searcher",
            "replay",
            "--run-dir",
            "/tmp/replay-r0b",
            "--mode",
            "wall-1x",
        ])
        .expect("replay parses");
        assert!(matches!(replay.command, Command::Replay(_)));

        let accept = Cli::try_parse_from([
            "mev-searcher",
            "accept",
            "--run-dir",
            "/tmp/accept-r0b",
            "--anchor-block",
            "26708786",
        ])
        .expect("accept parses");
        assert!(matches!(accept.command, Command::Accept(_)));
    }
}
