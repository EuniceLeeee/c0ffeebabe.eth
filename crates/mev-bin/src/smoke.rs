//! Offline 5-frame Stage 7A real-tool contract smoke harness (`mev-searcher replay --stage7a-smoke`).
//!
//! Uses the unified `UnifiedTelemetrySink`, canonical `StateStreamLogRecord` formatter, real
//! `JournalActor`, real `OrderflowJournalWriter`, real `FlightRecorderSqlite`, and real
//! `DryRunWaveSink` (`fast_sign`) — feeding directly into host `latency.py` and `C08`
//! (`abc-journal.ts`, `abc-live.ts`, `abc-perf.ts`, and Node 26 `node:sqlite`).

#![forbid(unsafe_code)]

use std::collections::BTreeMap;
use std::sync::Arc;

use alloy_primitives::{hex, Address, B256, Bytes, U256};
use mev_contracts::{
    AsyncInputJournalWriter, BlockHeaderSummary, BlockSnapshot, BlockSnapshotStore,
    BlockTimingRecord, EntryMode, InputJournalHeader, InputJournalReader, JournalRunIdentity,
    OrderflowStreamKind, QuoteOverlay, RecordedAmountExecutionStatus, RecordedAmountPhase,
    RecordedCycleAmountFact, RecordedCycleExecutionFact, RecordedCycleMode,
    RecordedEnumCandidateFact, RecordedEvaluationFacts, RecordedR2QuoteFact,
    RecordedR2QuoteSource, RunDirContract, RuntimeClock, StaticTopology, StreamFrameSnapshot,
    StreamVenueSnapshot, TelemetryAndJournal, VirtualClock, WaveCandidate, WaveDispositionKind,
    WaveSink, DEFAULT_BOMBORA_FEE_RECIPIENT,
};
use mev_core::telemetry::{
    format_utc_iso8601_ms, FrameCompletionRecord, StateStreamEvalOutcome, StateStreamLogRecord,
    StateStreamShadowRecord, UnifiedTelemetryConfig, UnifiedTelemetrySink,
};
use mev_core::r2_overlay::R2OverlayCoordinator;
use mev_core::{SearcherCore, ZeroCopyOverlayCarryPricer};
use mev_streams::{ReplayBlockFeed, UnifiedOrderflowFeed};
use mev_submitter::DryRunWaveSink;

use crate::env_config::ResolvedRuntimeConfig;

/// Executes the deterministic offline 5-frame Stage 7A smoke test into `cfg.run_dir`.
///
/// Preserves exact `scripts/stage7a-ci.sh` assertions (5 candidates, 2 profitable, 17 `trace_events`
/// rows with 2 `stage_id=9`, 0600 JSONL with 6+2 identity + clean `recorder_close`, valid `live.log`
/// passing real `latency.py` and `C08`).
pub async fn run_stage7a_offline_smoke(cfg: &ResolvedRuntimeConfig) -> Result<(), String> {
    let run_id = "stage7a-r1-smoke-001";
    let contract = RunDirContract::from_run_dir(&cfg.run_dir);
    let parent_block: u64 = 26_708_684;
    let target_block: u64 = 26_708_685;
    let parent_hash_bytes = [0xaa; 32];
    let parent_hash_hex = format!("0x{}", hex::encode(parent_hash_bytes));

    // Cut 1 single-pipeline InputJournal smoke: write a valid `<run_dir>/input-journal.zst`
    // and derive the replay clock anchor strictly from its first record's `wall_ms`!
    let smoke_record_wall_ms: u64 = 1_766_620_000_000;
    let smoke_header = InputJournalHeader::new(
        run_id,
        cfg.chain_id,
        option_env!("MEV_BINARY_GIT_SHA").unwrap_or("stage7a-smoke"),
        "f455f6fd8ae18fac99ca4966c14bc75ece73e6ac0275ad1bda9408ad5e0af291",
        "stage7a-smoke-config",
        "f6cc3ed070b7b8de72e09330cc8ebc63b5e09c03a2b62ec80fab5ff7e7914930",
        smoke_record_wall_ms,
        &[],
        Vec::new(),
    );
    let ij = AsyncInputJournalWriter::open_default(&contract.input_journal, smoke_header)?;
    ij.record_head_arrival(
        smoke_record_wall_ms,
        parent_block,
        B256::from(parent_hash_bytes),
        B256::repeat_byte(0x99),
        smoke_record_wall_ms / 1_000,
    );
    ij.flush_and_close()?;
    let peek = InputJournalReader::peek_metadata(&contract.input_journal)?;
    let base_ts_ms: u64 = peek.first_record_wall_ms.unwrap_or(peek.start_wall_ms);
    let base_ts_sec: u64 = base_ts_ms / 1_000;
    let clock = Arc::new(VirtualClock::new(base_ts_ms));

    let mut telemetry_cfg = UnifiedTelemetryConfig::full_for_entry_mode(
        EntryMode::Replay,
        contract,
        Arc::clone(&clock) as Arc<dyn RuntimeClock>,
        run_id.to_string(),
        cfg.chain_id,
    );
    telemetry_cfg.enable_orderflow_journal = false;
    telemetry_cfg.enable_flight_recorder_bin = false;
    let telemetry = Arc::new(UnifiedTelemetrySink::open_with_config(telemetry_cfg)?);
    telemetry.ensure_price_continuation_dir()?;

    // Anvil deterministic test key #0 strictly for offline dry-run signing verification.
    let test_pk = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
    let wave_sink = Arc::new(DryRunWaveSink::new(
        cfg.chain_id,
        test_pk,
        cfg.safety_config.clone(),
    ));

    // Affirmative C08 dry-run marker
    telemetry.emit_bootstrap_mode_marker(EntryMode::Replay, true)?;

    // Validated 6+2 C08 seg-0 `policy`
    let identity = JournalRunIdentity {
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
    };
    telemetry.emit_state_stream_policy(&identity, Some("bombora"), None)?;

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
    let specs: [(&str, u64, StateStreamEvalOutcome, f64); 5] = [
        ("bombora", 1, StateStreamEvalOutcome::ProfitableOpportunity, 3.2),
        ("titan-eu", 1, StateStreamEvalOutcome::NetProfitBelowThreshold, 2.8),
        ("bombora", 2, StateStreamEvalOutcome::NoProfitableAmount, 2.4),
        ("titan-eu", 2, StateStreamEvalOutcome::ProfitableOpportunity, 3.5),
        ("bombora", 3, StateStreamEvalOutcome::NetProfitBelowThreshold, 2.1),
    ];

    for (idx, (stream_name, seq, outcome, eval_ms)) in specs.iter().enumerate() {
        let trace_id: i64 = 101 + idx as i64;
        let received_at_ms = base_ts_ms + (idx as u64) * 50;
        let eval_started_at_ms = received_at_ms + 1;
        clock.set_ms(eval_started_at_ms + 3);
        let is_profit = *outcome == StateStreamEvalOutcome::ProfitableOpportunity;

        let ws_url = if *stream_name == "bombora" {
            "wss://us-rpc.bombora.build"
        } else {
            "wss://eu.data.titanbuilder.xyz"
        };

        let mut merged = BTreeMap::new();
        let mut slots = BTreeMap::new();
        slots.insert(format!("0x{:064x}", 1), format!("0x{:064x}", idx + 1));
        merged.insert(pool_hex.to_string(), slots);

        let snap = StreamFrameSnapshot {
            stream_name: (*stream_name).to_string(),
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

        // 1. Frame ingress -> JournalActor `frame`, orderflow-journal, sqlite `S0_INGRESS`
        //    (emit_l08_priced_addresses=false here so total rows stay exactly 5*(S0,S4,S5)+2*S9 = 17
        //    as asserted by `scripts/stage7a-ci.sh:L265`!)
        telemetry.record_state_stream_frame_ingress(
            trace_id,
            &snap,
            ws_url,
            parent_block,
            &parent_hash_hex,
            false,
        )?;

        // 2. If profitable, run REAL `DryRunWaveSink::submit_wave` (real `fast_sign`!)
        let mut disposition = None;
        let mut first_wave_ready_at_ms = None;
        let mut shadow_record = None;
        if is_profit {
            let logical_uuid =
                mev_contracts::format_logical_replacement_uuid(stream_name, target_block, 0);
            let cand = WaveCandidate {
                stream_name: (*stream_name).to_string(),
                connection_epoch: 1,
                seq: *seq,
                target_block,
                parent_block,
                head_hash: B256::from(parent_hash_bytes),
                graph_generation: 1,
                execution_epoch: 1,
                logical_replacement_uuid: logical_uuid.clone(),
                cancel_gen: 0,
                revision: 1,
                wave_index: 1,
                edge_ids: vec!["edge-a".into(), "edge-b".into()],
                executor_address: cfg.safety_config.executor_address,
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
                return Err(format!(
                    "DryRunWaveSink failed on frame {idx}: {:?}",
                    disp.reason
                ));
            }
            first_wave_ready_at_ms = disp.first_wave_ready_at_ms;
            let arb_tx_hash = disp
                .signed_tx_hash
                .map(|h| format!("{h:#x}"))
                .unwrap_or_else(|| format!("0x{}", "00".repeat(32)));
            shadow_record = Some(StateStreamShadowRecord {
                ts: format_utc_iso8601_ms(clock.now_unix_ms() as i64),
                stream_name: (*stream_name).to_string(),
                snapshot_seq: *seq,
                disposition: "dry_run_logged".to_string(),
                accepted: true,
                channel: "builder".to_string(),
                bundle_mode: "state-stream-atomic".to_string(),
                mode: "dry-run".to_string(),
                submission_id: disp.submission_id.clone().unwrap_or_default(),
                arb_tx_hash: arb_tx_hash.clone(),
                revision: 1,
                signal_id: format!("0x{:064x}", idx + 500),
                target_block,
                replacement_uuid: logical_uuid,
                wire_replacement_uuid: mev_core::telemetry::new_run_uuid(),
                wave: 1,
                bundle_order: vec![arb_tx_hash],
                tx_count: 1,
                reverting_tx_hashes: vec![],
                builders: vec!["bombora".into(), "titan".into()],
                profit_token: weth_hex.to_string(),
                bribe_mode: "coinbase-transfer".to_string(),
                amount_in_weth: "1000000000000000000".to_string(),
                gross_profit_raw: "20000000000000000".to_string(),
                gross_profit_weth: "20000000000000000".to_string(),
                base_gas_cost_wei: "3000000000000000".to_string(),
                coinbase_bid_wei: "12000000000000000".to_string(),
                net_profit_wei: "15000000000000000".to_string(),
                gas_used: "210000".to_string(),
                hops: 2,
                edge_ids: vec!["edge-a".into(), "edge-b".into()],
                eval_ms: *eval_ms,
            });
            disposition = Some(disp);
        }

        // 3. Emit unified frame completion (`live.log`, `frame_submitted_mark`, `frame_lifecycle`,
        //    `index.sqlite` S4/S5/S9, and `state-stream-shadow.jsonl`)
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

        let log_record = StateStreamLogRecord {
            stream_name: (*stream_name).to_string(),
            connection_epoch: 1,
            target_block,
            seq: *seq,
            outcome: *outcome,
            venues: 1,
            slots: 1,
            probed: 1,
            cycles: 1,
            r2_cap: 0,
            r2_ms: 0.8,
            enum_ms: 0.9,
            r3a_ms: 1.1,
            r3a_build_ms: 0.1,
            r3a_rust_ms: 0.9,
            total_ms: *eval_ms,
            closure_fallback: false,
            received_at_ms,
            queued_at_ms: received_at_ms,
            eval_started_at_ms,
            first_wave_ready_at_ms,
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
        };

        telemetry.record_state_stream_frame_complete(&FrameCompletionRecord {
            trace_id,
            stream_name: (*stream_name).to_string(),
            connection_epoch: 1,
            seq: *seq,
            target_block,
            parent_block,
            parent_block_hash: parent_hash_hex.clone(),
            is_hot_frame: true,
            used_frozen_closure: true,
            log_record,
            recording_facts: facts,
            disposition,
            callback_emit_to_ts_enter_ms: if is_profit { Some(0) } else { None },
            shadow_record,
        })?;
    }

    // Drive unified SearcherCore harness (executes Stage 6.5.4 ordered 5-step shutdown at completion)
    let topology = StaticTopology::build(
        cfg.chain_id,
        identity.l1_family_fingerprint,
        B256::repeat_byte(0x11),
        vec![],
    );
    let snap = Arc::new(BlockSnapshot {
        execution_epoch: 0,
        graph_generation: 0,
        block_number: parent_block,
        block_hash: B256::from(parent_hash_bytes),
        parent_hash: B256::repeat_byte(0x99),
        timestamp_sec: base_ts_sec,
        base_fee_per_gas_wei: 10_000_000_000,
        next_base_fee_wei: 10_500_000_000,
        gas_limit: 36_000_000,
        gas_used: 18_000_000,
        static_topology: topology,
        quote_overlay: Arc::new(QuoteOverlay::default()),
    });
    let snapshots = Arc::new(BlockSnapshotStore::new(snap));
    let r2_overlay = Arc::new(R2OverlayCoordinator::new(Arc::clone(&snapshots)));
    let mut core = SearcherCore {
        entry_mode: EntryMode::Replay,
        safety_config: cfg.safety_config.clone(),
        clock,
        snapshots,
        r2_overlay,
        block_pricer: Box::new(ZeroCopyOverlayCarryPricer),
        block_feed: Box::new(ReplayBlockFeed::from_headers(vec![BlockHeaderSummary {
            number: parent_block,
            hash: B256::from(parent_hash_bytes),
            parent_hash: B256::repeat_byte(0x99),
            timestamp_sec: base_ts_sec,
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
