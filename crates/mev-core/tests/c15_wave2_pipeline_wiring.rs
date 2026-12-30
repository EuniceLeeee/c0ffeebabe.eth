//! `C15` Wave 2 End-to-End Pipeline Wiring & Unified Single-Pipeline Telemetry Integration Tests.
//!
//! Verifies through the REAL `UnifiedOpportunityEvaluator` + `RevmCoreInner` + `BackrunRouteCompiler`
//! + `SettlementAndPacker` + `UnifiedTelemetrySink` + `scripts/live-smoke-score.sh`:
//! 1. `C15.1` (Same-Nonce Scale-Down Safety Rung):
//!    - Single-maker (`slot0` + `slot0-scale3500`) and dual-disjoint-maker (`slot0` + `slot1` +
//!      `slot0-scale3500`) `StateStream` frames emit distinct `:scale3500:` replacement UUIDs sharing
//!      the exact same EOA nonce, distinct 35%-scaled `V5Dynamic0x17` calldata, `scale_down_bps = Some(3500)`
//!      on BOTH `CP-4` and `CP-5` in `checkpoints.jsonl`, `"scaleDownBps": 3500` in
//!      `state-stream-shadow.jsonl`, strictly ONE `[searcher/state-stream]` line + ONE
//!      `[searcher/state-stream-scale-down]` line in `live.log`, exact 4-artifact `D14` parity
//!      (`shadow == causal == sqlite S9_SIGN_WIRE`), and clean `live-smoke-score.sh` (`auditWarnings == []`,
//!      `d14ParityOk == true`).
//!    - Cleanly skips scale-down on `< 80 µETH` micro-arbs, `PackedMultiCycle0x16` winners, and
//!      victim backrun sources (`OpportunitySource::PublicMempool`).
//! 2. `C15.2` (Black-Box Multi-Chunk Execution):
//!    - Automatically triggers on a generic non-additive EVM executor (`cap = 4` per tag), settles
//!      via `V5Dynamic0x17`, stamps `chunk_count = Some(4)` onto `CP-4`, `CP-5`, `live.log`
//!      (`chunkCount=4`), and `state-stream-shadow.jsonl` (`"chunkCount": 4`), cleanly skips
//!      `C15.1` scale-down on chunked winners, does not pollute `incumbent_routes`, maintains exact
//!      `D14` parity, and passes `live-smoke-score.sh` (`auditWarnings == []`, `shadowChunkedWaves == 1`).
//!    - Produces `0` false positives (`chunk_count == None` across all 4 artifacts) on normal
//!      integral AMM executors.

#![forbid(unsafe_code)]

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::Path;
use std::process::Command;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use alloy_primitives::{address, keccak256, Address, Bytes, B256, U256};
use mev_botvm::runtime_amount_program::RuntimeAmountProgram;
use mev_botvm::{
    BackrunRouteCompiler, CompiledExecutionLeg, CycleTemplateCache, ExecutionLegSession,
    FundingChoice, RouteEdgeDescriptor,
};
use mev_contracts::{
    BlockSnapshot, BlockSnapshotStore, CheckpointAuditEmitter, CheckpointKind, CheckpointRecordV1,
    CheckpointSource, EdgeQuoteEntry, EntryMode, FrameEdgeOwnership, HotPoolTier,
    OpportunitySource, OpportunityTask, OrderflowPayload, ProbeProtocol,
    PropAmmR2ProbeSpec, QuoteDependencyCheckRequest, QuoteDependencyCheckResult, QuoteOverlay,
    RevokeOrReplaceOutcome, RevokeOrReplaceRequest, RunDirContract, RuntimeClock,
    SignedWavePayload, SourceExecutionProfileTable, StaticEdgeRecord, StaticTopology,
    StreamFrameSnapshot, StreamVenueSnapshot, SubmissionContext, TelemetryAndJournal,
    TokenMarkRate, VirtualClock, WaveCandidate, WaveChannelKind, WaveDisposition,
    WaveDispositionKind, WaveSink, CHECKPOINTS_JSONL_FILENAME,
};
use mev_core::evaluator::{
    weth_balance_slot, FrameR2QuoteBundle, FrameR2QuoteProvider, UnifiedEvaluatorConfig,
    UnifiedOpportunityEvaluator, VictimR1Provenance, VictimTxR1Outcome, VictimTxR1Request,
    VictimTxR1Simulator,
};
use mev_core::r2_overlay::{
    CommitSnapshotMeta, CommittedBlockBundle, ProbeCommitPolicy, R2OverlayCoordinator,
    StateStreamAddressIndex,
};
use mev_core::searcher_core::OpportunityEvalContext;
use mev_core::settlement::ScaleDownLadderConfig;
use mev_core::sizing::BlackBoxChunkConfig;
use mev_core::telemetry::{
    read_checkpoints_jsonl, UnifiedTelemetryConfig, UnifiedTelemetrySink,
    STATE_STREAM_SCALE_DOWN_LOG_PREFIX,
};
use mev_graph_enum::econ_rules::EdgeQuote;
use mev_graph_enum::UnifiedEnumTable;
use mev_revm::exec_facts::CanonicalStateDiff;
use mev_revm::state_db::{decode_compact_bytecode, encode_compact_bytecode, RethAccount};
use mev_revm::RevmCoreInner;
use num_bigint::BigInt;
use serde_json::Value;

const BOTVM_EXECUTOR: Address = address!("c02fc3e648d963f146f60bceb3c5a5488eb333e9");
const BOTVM_OWNER: Address = address!("b8578b6de173c8554ff0390db5a7effa567dda3c");
const WETH_ADDRESS: Address = address!("c02aaa39b223fe8d0a0e5c4f27ead9083c756cc2");

type MemoryAccountSeed<'a> = (Address, u64, U256, Option<&'a [u8]>, Vec<(U256, U256)>);

fn seed_memory_revm(
    parent_hash: B256,
    block_number: u64,
    specs: &[MemoryAccountSeed<'_>],
) -> Result<Arc<RevmCoreInner>, String> {
    let revm = Arc::new(RevmCoreInner::new_memory_only_inproc(2)?);
    let mut accounts = Vec::new();
    let mut bytecodes = Vec::new();
    let mut storages = Vec::new();
    for (addr, nonce, balance, code_opt, slots) in specs {
        let code_hash = match code_opt {
            Some(c) if !c.is_empty() => {
                let h = keccak256(c);
                let compact = encode_compact_bytecode(c);
                let bc = decode_compact_bytecode(&compact)
                    .map_err(|e| format!("decode_compact_bytecode: {e}"))?;
                bytecodes.push((h, bc));
                h
            }
            _ => alloy_primitives::KECCAK256_EMPTY,
        };
        let acct = RethAccount {
            nonce: *nonce,
            balance: *balance,
            code_hash,
        };
        accounts.push((*addr, Some(acct.to_account_info())));
        for &(slot, val) in slots {
            storages.push(((*addr, slot), val));
        }
    }
    revm.state_db().seed_verified_block_state(
        block_number,
        parent_hash,
        accounts,
        storages,
        bytecodes,
        &[(block_number, parent_hash)],
    );
    Ok(revm)
}

/// Mock WETH contract crediting `CALLDATALOAD(0)` to `balanceOf[executor]`.
fn build_mock_weth_credit_code(executor: Address) -> Vec<u8> {
    let slot = weth_balance_slot(executor);
    let mut code = Vec::with_capacity(48);
    code.push(0x7f); // PUSH32 slot
    code.extend_from_slice(&slot.to_be_bytes::<32>());
    code.extend_from_slice(&[
        0x80, // DUP1
        0x54, // SLOAD
        0x60, 0x00, 0x35, // PUSH1 0; CALLDATALOAD
        0x01, // ADD
        0x90, // SWAP1
        0x55, // SSTORE
        0x00, // STOP
    ]);
    code
}

/// Integral mock BotVM executor: scans `CALLDATA` for `0xde 0xad 0xbe <tag>`, crediting each
/// distinct tag at most once per transaction (integral AMM semantics while still summing distinct
/// `0x16`-packed tags).
fn build_integral_tag_executor_code(weth: Address) -> Vec<u8> {
    let mut code = Vec::with_capacity(180);
    code.extend_from_slice(&[
        0x60, 0x00, 0x60, 0x00, 0x52, // MSTORE(0x00, 0) total_delta
        0x60, 0x00, 0x60, 0x20, 0x52, // MSTORE(0x20, 0) found_flag
        0x60, 0x00, 0x60, 0x60, 0x52, // MSTORE(0x60, 0) seen_tags bitmask
        0x60, 0x00, // i = 0
    ]);
    let loop_pc = code.len() as u16;
    code.push(0x5b); // JUMPDEST [i]
    code.extend_from_slice(&[0x80, 0x60, 0x04, 0x01, 0x36, 0x10]); // cds < i + 4
    let j_done = code.len();
    code.extend_from_slice(&[0x61, 0x00, 0x00, 0x57]);

    code.extend_from_slice(&[
        0x80, 0x35, 0x60, 0xe0, 0x1c, // w = CALLDATALOAD(i) >> 224
        0x80, 0x60, 0x08, 0x1c, // w >> 8
        0x62, 0xde, 0xad, 0xbe, 0x14, 0x15, // (w >> 8) != 0xdeadbe
    ]);
    let j_next = code.len();
    code.extend_from_slice(&[0x61, 0x00, 0x00, 0x57]);

    code.extend_from_slice(&[
        0x60, 0xff, 0x16, // tag
        0x60, 0x01, 0x81, 0x1b, // bit = 1 << tag
        0x80, 0x60, 0x60, 0x51, 0x16, // bit & seen_mask
    ]);
    let j_dup = code.len();
    code.extend_from_slice(&[0x61, 0x00, 0x00, 0x57]);

    code.extend_from_slice(&[
        0x60, 0x60, 0x51, 0x17, 0x60, 0x60, 0x52, // seen_mask |= bit
        0x54, 0x80, 0x15, // d = SLOAD(tag); d == 0
    ]);
    let j_rev_zero = code.len();
    code.extend_from_slice(&[0x61, 0x00, 0x00, 0x57]);

    code.extend_from_slice(&[
        0x60, 0x00, 0x51, 0x01, 0x60, 0x00, 0x52, // total += d
        0x60, 0x01, 0x60, 0x20, 0x52, // found = 1
        0x60, 0x04, 0x01, // i += 4
    ]);
    let j_loop_hit = code.len();
    code.extend_from_slice(&[0x61, 0x00, 0x00, 0x56]);

    let dup_pc = code.len() as u16;
    code.extend_from_slice(&[0x5b, 0x50, 0x50, 0x60, 0x04, 0x01]);
    let j_loop_dup = code.len();
    code.extend_from_slice(&[0x61, 0x00, 0x00, 0x56]);

    let next_pc = code.len() as u16;
    code.extend_from_slice(&[0x5b, 0x50, 0x60, 0x01, 0x01]);
    let j_loop_next = code.len();
    code.extend_from_slice(&[0x61, 0x00, 0x00, 0x56]);

    let done_pc = code.len() as u16;
    code.extend_from_slice(&[0x5b, 0x50, 0x60, 0x20, 0x51, 0x15]);
    let j_rev_none = code.len();
    code.extend_from_slice(&[0x61, 0x00, 0x00, 0x57]);

    code.extend_from_slice(&[0x60, 0x00, 0x60, 0x00, 0x60, 0x20, 0x60, 0x00, 0x60, 0x00, 0x73]);
    code.extend_from_slice(weth.as_slice());
    code.extend_from_slice(&[0x5a, 0xf1, 0x15]);
    let j_rev_call = code.len();
    code.extend_from_slice(&[0x61, 0x00, 0x00, 0x57]);
    code.push(0x00);

    let rev_pc = code.len() as u16;
    code.extend_from_slice(&[0x5b, 0x60, 0x00, 0x60, 0x00, 0xfd]);

    let patch = |buf: &mut Vec<u8>, pos: usize, pc: u16| {
        let be = pc.to_be_bytes();
        buf[pos + 1] = be[0];
        buf[pos + 2] = be[1];
    };
    patch(&mut code, j_done, done_pc);
    patch(&mut code, j_next, next_pc);
    patch(&mut code, j_dup, dup_pc);
    patch(&mut code, j_rev_zero, rev_pc);
    patch(&mut code, j_loop_hit, loop_pc);
    patch(&mut code, j_loop_dup, loop_pc);
    patch(&mut code, j_loop_next, loop_pc);
    patch(&mut code, j_rev_none, rev_pc);
    patch(&mut code, j_rev_call, rev_pc);
    code
}

/// Non-additive mock BotVM executor: credits `SLOAD(tag)` for each `0xde 0xad 0xbe <tag>` marker
/// up to `max_credits` occurrences (`min(N, max_credits) * delta`), modeling a generic per-call
/// non-additive pool whose optimal chunk count is `N = max_credits` without protocol formulas.
fn build_non_additive_tag_executor_code(weth: Address, max_credits: u8) -> Vec<u8> {
    let mut code = Vec::with_capacity(180);
    code.extend_from_slice(&[
        0x60, 0x00, 0x60, 0x00, 0x52, // MSTORE(0x00, 0) total_delta
        0x60, 0x00, 0x60, 0x20, 0x52, // MSTORE(0x20, 0) found_flag
        0x60, 0x00, 0x60, 0x60, 0x52, // MSTORE(0x60, 0) hit_count
        0x60, 0x00, // i = 0
    ]);
    let loop_pc = code.len() as u16;
    code.push(0x5b); // JUMPDEST [i]
    code.extend_from_slice(&[0x80, 0x60, 0x04, 0x01, 0x36, 0x10]); // cds < i + 4
    let j_done = code.len();
    code.extend_from_slice(&[0x61, 0x00, 0x00, 0x57]);

    code.extend_from_slice(&[
        0x80, 0x35, 0x60, 0xe0, 0x1c, // w = CALLDATALOAD(i) >> 224
        0x80, 0x60, 0x08, 0x1c, // w >> 8
        0x62, 0xde, 0xad, 0xbe, 0x14, 0x15, // (w >> 8) != 0xdeadbe
    ]);
    let j_next = code.len();
    code.extend_from_slice(&[0x61, 0x00, 0x00, 0x57]);

    // Stack: [i, w] -> [i, tag, count]
    code.extend_from_slice(&[
        0x60, 0xff, 0x16, // tag
        0x60, 0x60, 0x51, // count = MLOAD(0x60)
        0x60, max_credits, // [i, tag, count, max_credits]
        0x81, // DUP2 -> [i, tag, count, max_credits, count]
        0x10, // LT(count, max_credits)
        0x15, // ISZERO -> count >= max_credits
    ]);
    let j_cap = code.len();
    code.extend_from_slice(&[0x61, 0x00, 0x00, 0x57]);

    // count < max_credits: increment count, load delta, add to total_delta
    code.extend_from_slice(&[
        0x60, 0x01, 0x01, // count + 1
        0x60, 0x60, 0x52, // MSTORE(0x60, count + 1) -> [i, tag]
        0x54, 0x80, 0x15, // d = SLOAD(tag); d == 0
    ]);
    let j_rev_zero = code.len();
    code.extend_from_slice(&[0x61, 0x00, 0x00, 0x57]);

    code.extend_from_slice(&[
        0x60, 0x00, 0x51, 0x01, 0x60, 0x00, 0x52, // total += d
        0x60, 0x01, 0x60, 0x20, 0x52, // found = 1
        0x60, 0x04, 0x01, // i += 4
    ]);
    let j_loop_hit = code.len();
    code.extend_from_slice(&[0x61, 0x00, 0x00, 0x56]);

    let cap_pc = code.len() as u16;
    code.extend_from_slice(&[0x5b, 0x50, 0x50, 0x60, 0x04, 0x01]);
    let j_loop_cap = code.len();
    code.extend_from_slice(&[0x61, 0x00, 0x00, 0x56]);

    let next_pc = code.len() as u16;
    code.extend_from_slice(&[0x5b, 0x50, 0x60, 0x01, 0x01]);
    let j_loop_next = code.len();
    code.extend_from_slice(&[0x61, 0x00, 0x00, 0x56]);

    let done_pc = code.len() as u16;
    code.extend_from_slice(&[0x5b, 0x50, 0x60, 0x20, 0x51, 0x15]);
    let j_rev_none = code.len();
    code.extend_from_slice(&[0x61, 0x00, 0x00, 0x57]);

    code.extend_from_slice(&[0x60, 0x00, 0x60, 0x00, 0x60, 0x20, 0x60, 0x00, 0x60, 0x00, 0x73]);
    code.extend_from_slice(weth.as_slice());
    code.extend_from_slice(&[0x5a, 0xf1, 0x15]);
    let j_rev_call = code.len();
    code.extend_from_slice(&[0x61, 0x00, 0x00, 0x57]);
    code.push(0x00);

    let rev_pc = code.len() as u16;
    code.extend_from_slice(&[0x5b, 0x60, 0x00, 0x60, 0x00, 0xfd]);

    let patch = |buf: &mut Vec<u8>, pos: usize, pc: u16| {
        let be = pc.to_be_bytes();
        buf[pos + 1] = be[0];
        buf[pos + 2] = be[1];
    };
    patch(&mut code, j_done, done_pc);
    patch(&mut code, j_next, next_pc);
    patch(&mut code, j_cap, cap_pc);
    patch(&mut code, j_rev_zero, rev_pc);
    patch(&mut code, j_loop_hit, loop_pc);
    patch(&mut code, j_loop_cap, loop_pc);
    patch(&mut code, j_loop_next, loop_pc);
    patch(&mut code, j_rev_none, rev_pc);
    patch(&mut code, j_rev_call, rev_pc);
    code
}

fn mk_static_edge(
    edge_id: &str,
    pool: Address,
    token_in: Address,
    token_out: Address,
    is_standby: bool,
) -> StaticEdgeRecord {
    let key = format!("{pool:#x}");
    StaticEdgeRecord {
        edge_id: edge_id.to_string(),
        pool_address: pool,
        instance_key: key.clone(),
        token_in,
        token_out,
        state_resource_key: key.clone(),
        conflict_resources: vec![key],
        is_standby,
        is_protocol: false,
        conversion: true,
        leaves_standing_position: false,
        slot_kind: "amm".to_string(),
        protocol_action: None,
        edge_kind: "swap".to_string(),
    }
}

fn infer_cp5_maker_slot(uuid: &str) -> String {
    let mut slot_tag: Option<String> = None;
    let mut scale_tag: Option<String> = None;
    for seg in uuid.split(':') {
        let base = seg.split('#').next().unwrap_or(seg);
        if let Some(rest) = base.strip_prefix("slot") {
            if !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_digit()) {
                slot_tag = Some(format!("slot{rest}"));
            }
        } else if let Some(rest) = base.strip_prefix("scale") {
            if !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_digit()) {
                scale_tag = Some(format!("scale{rest}"));
            }
        }
    }
    if let Some(scale) = scale_tag {
        let base = slot_tag.unwrap_or_else(|| "slot0".to_string());
        return format!("{base}-{scale}");
    }
    slot_tag.unwrap_or_else(|| "slot0".to_string())
}

#[derive(Debug, Clone)]
struct RecordedSubmission {
    candidate: WaveCandidate,
    sub_ctx: SubmissionContext,
    assigned_nonce: u64,
}

/// Module-A same-block shared-nonce `WaveSink` test double that also emits real `CP-5`
/// `CheckpointRecordV1` entries with `chunk_count` and `scale_down_bps` into the mounted
/// `UnifiedTelemetrySink` checkpoint emitter (matching `mev-submitter::wave_sink`).
struct C15TestWaveSink {
    next_nonce: AtomicU64,
    block_shared_nonce: Mutex<HashMap<u64, u64>>,
    submitted: Mutex<Vec<RecordedSubmission>>,
    cp_emitter: Option<Arc<dyn CheckpointAuditEmitter>>,
}

impl C15TestWaveSink {
    fn new(start_nonce: u64, cp_emitter: Option<Arc<dyn CheckpointAuditEmitter>>) -> Self {
        Self {
            next_nonce: AtomicU64::new(start_nonce),
            block_shared_nonce: Mutex::new(HashMap::new()),
            submitted: Mutex::new(Vec::new()),
            cp_emitter,
        }
    }

    fn snapshot(&self) -> Vec<RecordedSubmission> {
        self.submitted
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone()
    }
}

impl WaveSink for C15TestWaveSink {
    fn channel_kind(&self) -> WaveChannelKind {
        WaveChannelKind::DryRun
    }

    fn validate_quote_dependencies(
        &self,
        _req: &QuoteDependencyCheckRequest,
    ) -> QuoteDependencyCheckResult {
        QuoteDependencyCheckResult {
            valid: true,
            stale_venues: Vec::new(),
            stale_shared_addresses: Vec::new(),
            reason: None,
        }
    }

    fn allocate_nonce_for_candidate(&self, candidate: &WaveCandidate) -> Result<u64, String> {
        let mut guard = self
            .block_shared_nonce
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        let nonce = *guard
            .entry(candidate.target_block)
            .or_insert_with(|| self.next_nonce.fetch_add(1, Ordering::Relaxed));
        Ok(nonce)
    }

    fn sign_wave(
        &self,
        candidate: &WaveCandidate,
        clock: &dyn RuntimeClock,
    ) -> Result<SignedWavePayload, String> {
        let nonce = self.allocate_nonce_for_candidate(candidate)?;
        let now_ms = clock.now_unix_ms();
        Ok(SignedWavePayload {
            raw_tx: candidate.calldata.clone(),
            tx_hash: keccak256(candidate.calldata.as_ref()),
            nonce,
            signed_at_ms: now_ms,
            first_wave_ready_at_ms: now_ms,
        })
    }

    fn submit_wave(
        &self,
        candidate: &WaveCandidate,
        clock: &dyn RuntimeClock,
    ) -> WaveDisposition {
        self.submit_wave_with_context(candidate, &SubmissionContext::default(), clock)
    }

    fn submit_wave_with_context(
        &self,
        candidate: &WaveCandidate,
        ctx: &SubmissionContext,
        clock: &dyn RuntimeClock,
    ) -> WaveDisposition {
        let nonce = self.allocate_nonce_for_candidate(candidate).unwrap_or(0);
        self.submitted
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .push(RecordedSubmission {
                candidate: candidate.clone(),
                sub_ctx: ctx.clone(),
                assigned_nonce: nonce,
            });
        let ready_ms = clock.now_unix_ms();
        let disp = WaveDisposition {
            kind: WaveDispositionKind::DryRunSignedReady,
            channel: WaveChannelKind::DryRun,
            stream_name: candidate.stream_name.clone(),
            connection_epoch: candidate.connection_epoch,
            seq: candidate.seq,
            target_block: candidate.target_block,
            logical_replacement_uuid: candidate.logical_replacement_uuid.clone(),
            cancel_gen: candidate.cancel_gen,
            wave_index: candidate.wave_index,
            revision: candidate.revision,
            submission_id: Some(format!(
                "sub-{}-{}-w{}",
                candidate.seq, candidate.revision, candidate.wave_index
            )),
            signed_tx_hash: Some(keccak256(candidate.calldata.as_ref())),
            first_wave_ready_at_ms: Some(ready_ms),
            remote_order_unknown: false,
            reason: None,
        };
        if let Some(ref em) = self.cp_emitter {
            let source = if candidate.stream_name == "public-mempool" {
                CheckpointSource::PublicMempool
            } else {
                CheckpointSource::StateStream
            };
            let mut rec = CheckpointRecordV1::cp5_submit_receipt(
                em.checkpoint_run_mode(),
                source,
                ready_ms,
                candidate.target_block,
                em.checkpoint_binary_git_sha(),
                candidate.stream_name.clone(),
            )
            .with_seq(candidate.seq)
            .with_maker_slot(infer_cp5_maker_slot(&candidate.logical_replacement_uuid));
            rec.chunk_count = ctx.chunk_count;
            rec.scale_down_bps = ctx.scale_down_bps;
            rec.submitted = Some(true);
            rec.channel = Some("dry-run".to_string());
            rec.nonce = Some(nonce);
            rec.replacement_uuid = Some(candidate.logical_replacement_uuid.clone());
            rec.replacement_seq = Some(disp.revision);
            rec.builder_accepted = Some(true);
            em.emit_checkpoint(rec);
        }
        disp
    }

    fn revoke_or_replace(
        &self,
        _req: &RevokeOrReplaceRequest,
        _clock: &dyn RuntimeClock,
    ) -> Result<RevokeOrReplaceOutcome, String> {
        Ok(RevokeOrReplaceOutcome::DryRunRecorded)
    }
}

struct StaticLegSession {
    executor: String,
    legs: HashMap<String, CompiledExecutionLeg>,
}

impl ExecutionLegSession for StaticLegSession {
    fn executor(&self) -> &str {
        &self.executor
    }
    fn is_prepared(&self, edge_id: &str) -> bool {
        self.legs.contains_key(edge_id)
    }
    fn prepare_edges(&self, edge_ids: &[String]) -> Result<usize, String> {
        Ok(edge_ids.iter().filter(|id| self.legs.contains_key(*id)).count())
    }
    fn execution_variant_ids(&self, _edge_id: &str) -> Vec<String> {
        Vec::new()
    }
    fn compile_execution_leg(
        &self,
        edge_id: &str,
        _executor: &str,
        _variant_id: Option<&str>,
    ) -> Option<CompiledExecutionLeg> {
        self.legs.get(edge_id).cloned()
    }
}

struct FixedR2Provider {
    bundle: FrameR2QuoteBundle,
}

impl FrameR2QuoteProvider for FixedR2Provider {
    fn resolve_frame_r2_quotes(
        &self,
        _bundle: &CommittedBlockBundle,
        _frame: &StreamFrameSnapshot,
        _table: &UnifiedEnumTable,
        _ctx: &OpportunityEvalContext<'_>,
    ) -> Result<FrameR2QuoteBundle, String> {
        Ok(self.bundle.clone())
    }
}

struct FixedVictimSim {
    outcome: VictimTxR1Outcome,
}

impl VictimTxR1Simulator for FixedVictimSim {
    fn simulate_victim_r1(&self, _req: &VictimTxR1Request<'_>) -> Result<VictimTxR1Outcome, String> {
        Ok(self.outcome.clone())
    }
}

struct CycleSpec {
    prefix: &'static str,
    tag: u8,
    profit_wei: U256,
    spread_out_wei: U256,
    venue_key: Option<&'static str>,
}

struct BuiltHarness {
    snapshot: Arc<BlockSnapshot>,
    revm: Arc<RevmCoreInner>,
    compiler: Arc<BackrunRouteCompiler>,
    r2_overlay: Arc<R2OverlayCoordinator>,
    addr_index: Arc<StateStreamAddressIndex>,
    r2_bundle: FrameR2QuoteBundle,
    frame: StreamFrameSnapshot,
    first_pool: Address,
    first_edge_id: String,
    target_block: u64,
}

fn build_pipeline_harness(
    bh: B256,
    block_number: u64,
    specs: &[CycleSpec],
    exec_code: Vec<u8>,
    now_ms: u64,
    seq: u64,
) -> Result<BuiltHarness, String> {
    let one_eth = U256::from(1_000_000_000_000_000_000u128);
    let target_block = block_number + 1;
    let mut static_edges = Vec::new();
    let mut overlay = QuoteOverlay {
        block_number,
        block_hash: bh,
        ..QuoteOverlay::default()
    };
    overlay
        .token_to_weth_ratios
        .insert(WETH_ADDRESS, TokenMarkRate::one());

    let mut legs_map = HashMap::new();
    let mut route_descs = Vec::new();
    let mut active_quotes = Vec::new();
    let mut exec_storage: Vec<(U256, U256)> = Vec::new();
    let mut venue_keys_by_edge: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    let mut priced_edge_ids: BTreeSet<String> = BTreeSet::new();
    let mut venues: Vec<StreamVenueSnapshot> = Vec::new();
    let mut priced_addresses: Vec<String> = Vec::new();
    let mut first_pool = Address::ZERO;
    let mut first_edge_id = String::new();

    for (idx, spec) in specs.iter().enumerate() {
        exec_storage.push((U256::from(spec.tag), spec.profit_wei));
        let mut mid_bytes = [0u8; 20];
        mid_bytes[0] = 0xc5;
        mid_bytes[18] = (idx as u8) + 1;
        mid_bytes[19] = spec.tag;
        let mid_tok = Address::from(mid_bytes);
        overlay
            .token_to_weth_ratios
            .insert(mid_tok, TokenMarkRate::one());

        let mut pool0_bytes = [0u8; 20];
        pool0_bytes[0] = 0xd5;
        pool0_bytes[17] = (idx as u8) + 1;
        pool0_bytes[18] = 1;
        pool0_bytes[19] = spec.tag;
        let pool0 = Address::from(pool0_bytes);

        let mut pool1_bytes = [0u8; 20];
        pool1_bytes[0] = 0xd5;
        pool1_bytes[17] = (idx as u8) + 1;
        pool1_bytes[18] = 2;
        pool1_bytes[19] = spec.tag;
        let pool1 = Address::from(pool1_bytes);

        let e0 = format!("{}_e1", spec.prefix);
        let e1 = format!("{}_e2", spec.prefix);
        if idx == 0 {
            first_pool = pool0;
            first_edge_id = e0.clone();
        }

        static_edges.push(mk_static_edge(&e0, pool0, WETH_ADDRESS, mid_tok, false));
        static_edges.push(mk_static_edge(&e1, pool1, mid_tok, WETH_ADDRESS, false));

        active_quotes.push(EdgeQuote::new(e0.clone(), one_eth, spec.spread_out_wei));
        priced_edge_ids.insert(e0.clone());
        if spec.venue_key.is_none() {
            overlay.quotes.insert(
                e0.clone(),
                EdgeQuoteEntry {
                    amount_in_raw: one_eth,
                    amount_out_raw: spec.spread_out_wei,
                },
            );
        }
        overlay.quotes.insert(
            e1.clone(),
            EdgeQuoteEntry {
                amount_in_raw: one_eth,
                amount_out_raw: one_eth,
            },
        );

        if let Some(vk) = spec.venue_key {
            venue_keys_by_edge.insert(e0.clone(), BTreeSet::from([vk.to_string()]));
            venues.push(StreamVenueSnapshot {
                venue_key: vk.to_string(),
                quote_address: Some(format!("{pool0:#x}")),
                maker: Some(vk.to_string()),
                priced_addresses: vec![format!("{pool0:#x}")],
                state_diff_addresses: Vec::new(),
                state_diff: BTreeMap::new(),
                input_digest: format!("digest-{vk}"),
                updated_at_ms: now_ms as f64,
                expires_at_ms: (now_ms + 30_000) as f64,
            });
            priced_addresses.push(format!("{pool0:#x}"));
        }

        for (eid, pool, tin, tout, leg_data) in [
            (
                e0.clone(),
                pool0,
                WETH_ADDRESS,
                mid_tok,
                [0xde, 0xad, 0xbe, spec.tag],
            ),
            (
                e1.clone(),
                pool1,
                mid_tok,
                WETH_ADDRESS,
                [0x11, 0x22, 0x33, spec.tag],
            ),
        ] {
            let mut b = RuntimeAmountProgram::new();
            b.direct_call(&format!("{pool:#x}"), &leg_data)?;
            let prog = b.bytes()?;
            legs_map.insert(
                eid.clone(),
                CompiledExecutionLeg {
                    token_in: format!("{tin:#x}"),
                    token_out: format!("{tout:#x}"),
                    program_hex: format!("0x{}", hex::encode(&prog)),
                    program: prog,
                    input_mode: None,
                    is_dynamic_signed: false,
                    used_rate_fallback: false,
                    variant_id: None,
                },
            );
            route_descs.push(RouteEdgeDescriptor {
                edge_id: eid,
                pool_address: format!("{pool:#x}"),
                token_in: format!("{tin:#x}"),
                token_out: format!("{tout:#x}"),
                instance_key: format!("{pool:#x}"),
                resources: vec![format!("{pool:#x}")],
                conflict_resources: vec![format!("{pool:#x}")],
                leaves_standing_position: false,
                is_dynamic_rfq: false,
                is_credit: false,
            });
        }
    }

    let topo = StaticTopology::build(1, "c15-wave2-fp", bh, static_edges);
    let snapshot = Arc::new(BlockSnapshot {
        execution_epoch: 1,
        graph_generation: 1,
        block_number,
        block_hash: bh,
        parent_hash: B256::ZERO,
        timestamp_sec: 1_798_990_000,
        base_fee_per_gas_wei: 100_000_000,
        next_base_fee_wei: 100_000_000,
        gas_limit: 36_000_000,
        gas_used: 18_000_000,
        static_topology: Arc::clone(&topo),
        quote_overlay: Arc::new(overlay),
    });

    let mock_weth_code = build_mock_weth_credit_code(BOTVM_EXECUTOR);
    let weth_exec_slot = weth_balance_slot(BOTVM_EXECUTOR);
    let revm = seed_memory_revm(
        bh,
        block_number,
        &[
            (
                BOTVM_EXECUTOR,
                1,
                U256::ZERO,
                Some(&exec_code),
                exec_storage,
            ),
            (
                BOTVM_OWNER,
                10,
                U256::from(50_000_000_000_000_000_000u128),
                None,
                Vec::new(),
            ),
            (
                WETH_ADDRESS,
                1,
                U256::ZERO,
                Some(&mock_weth_code),
                vec![(weth_exec_slot, U256::from(100_000_000_000_000_000_000u128))],
            ),
        ],
    )?;

    let leg_sess = Arc::new(StaticLegSession {
        executor: format!("{BOTVM_EXECUTOR:#x}"),
        legs: legs_map,
    });
    let tpl_cache = Arc::new(CycleTemplateCache::new(128));
    let mut compiler = BackrunRouteCompiler::new(
        format!("{BOTVM_EXECUTOR:#x}"),
        format!("{BOTVM_OWNER:#x}"),
        None,
        true,
        leg_sess,
        tpl_cache,
    );
    for d in route_descs {
        compiler.register_edge(d);
    }
    compiler.register_funding(
        &format!("{WETH_ADDRESS:#x}"),
        FundingChoice::morpho_default(BigInt::from(100_000_000_000_000_000_000u128)),
    );
    let compiler = Arc::new(compiler);

    let snapshots = Arc::new(BlockSnapshotStore::new(Arc::clone(&snapshot)));
    let r2_overlay = Arc::new(R2OverlayCoordinator::with_revm(
        Arc::clone(&snapshots),
        Arc::clone(&revm),
    ));
    r2_overlay.commit_block_snapshot(Arc::clone(&snapshot), CommitSnapshotMeta::default())?;
    let addr_index = Arc::new(StateStreamAddressIndex::from_static_topology(
        Arc::clone(&topo),
        BTreeSet::new(),
        None,
    ));

    let has_venues = !venues.is_empty();
    let frame = StreamFrameSnapshot {
        stream_name: "titan-eu".to_string(),
        ws_url: "wss://mock.local".to_string(),
        connection_epoch: 1,
        seq,
        target_block: Some(target_block),
        target_slot: Some(900_300),
        fee_recipient: None,
        has_trusted_metadata: has_venues,
        received_at_ms: now_ms as f64,
        earliest_expires_at_ms: (now_ms + 30_000) as f64,
        active_venue_count: venues.len(),
        venues,
        priced_addresses,
        state_diff_addresses: Vec::new(),
        withdrawn_addresses: Vec::new(),
        conflicting_addresses: Vec::new(),
        merged_state_diff: BTreeMap::new(),
        state_diff_digest: format!("{:#x}", B256::repeat_byte(0x55)),
        slot_count: 0,
        venue_input_digests: None,
    };
    if has_venues {
        let store = r2_overlay.overlay_store();
        store.on_stream_connect("titan-eu", 1);
        store.set_execution_context_all(
            bh,
            snapshot.graph_generation,
            r2_overlay.current_execution_epoch(),
        );
        store
            .apply_snapshot(&frame)
            .map_err(|e| format!("apply_snapshot: {e:?}"))?;
    }

    let r2_bundle = FrameR2QuoteBundle {
        active_quotes: active_quotes.clone(),
        ownership: FrameEdgeOwnership {
            venue_keys_by_edge,
            priced_edge_ids: priced_edge_ids.clone(),
            diff_only_edge_ids: Vec::new(),
            ever_priced_edge_ids: priced_edge_ids,
            suppressed_ever_priced_diff_edge_ids: BTreeSet::new(),
        },
        r2_probed_count: active_quotes.len(),
        ..FrameR2QuoteBundle::default()
    };

    Ok(BuiltHarness {
        snapshot,
        revm,
        compiler,
        r2_overlay,
        addr_index,
        r2_bundle,
        frame,
        first_pool,
        first_edge_id,
        target_block,
    })
}

fn repo_root() -> Result<std::path::PathBuf, String> {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .and_then(|p| p.parent())
        .map(std::path::PathBuf::from)
        .ok_or_else(|| "cannot resolve repo root from CARGO_MANIFEST_DIR".to_string())
}

fn count_sqlite_s9_rows(run_dir: &Path) -> Result<i64, String> {
    let db_path = run_dir.join("flight-recorder").join("index.sqlite");
    let conn = rusqlite::Connection::open(&db_path)
        .map_err(|e| format!("open {}: {e}", db_path.display()))?;
    conn.query_row(
        "SELECT COUNT(*) FROM trace_events WHERE stage_name = 'S9_SIGN_WIRE'",
        [],
        |row| row.get::<_, i64>(0),
    )
    .map_err(|e| format!("query S9_SIGN_WIRE count: {e}"))
}

fn read_shadow_rows(run_dir: &Path) -> Result<Vec<Value>, String> {
    let raw = std::fs::read_to_string(run_dir.join("state-stream-shadow.jsonl"))
        .map_err(|e| format!("read state-stream-shadow.jsonl: {e}"))?;
    raw.lines()
        .filter(|l| !l.trim().is_empty())
        .map(|l| serde_json::from_str::<Value>(l).map_err(|e| format!("parse shadow line: {e}")))
        .collect()
}

fn read_causal_profitable_waves(run_dir: &Path) -> Result<u64, String> {
    let raw = std::fs::read_to_string(run_dir.join("causal-telemetry-summary.json"))
        .map_err(|e| format!("read causal-telemetry-summary.json: {e}"))?;
    let v: Value =
        serde_json::from_str(&raw).map_err(|e| format!("parse causal summary: {e}"))?;
    v.pointer("/profitabilityFourDim/profitableWaves")
        .and_then(Value::as_u64)
        .ok_or_else(|| format!("missing profitabilityFourDim.profitableWaves in {v}"))
}

fn run_live_smoke_scorer(run_dir: &Path) -> Result<Value, String> {
    let root = repo_root()?;
    let script = root.join("scripts").join("live-smoke-score.sh");
    let score_path = run_dir.join("score.json");
    let out = Command::new("bash")
        .arg(&script)
        .arg(run_dir)
        .arg("--json-out")
        .arg(&score_path)
        .output()
        .map_err(|e| format!("exec live-smoke-score.sh: {e}"))?;
    if !out.status.success() {
        return Err(format!(
            "live-smoke-score.sh failed (status={}): stdout={} stderr={}",
            out.status,
            String::from_utf8_lossy(&out.stdout),
            String::from_utf8_lossy(&out.stderr)
        ));
    }
    let raw = std::fs::read_to_string(&score_path)
        .map_err(|e| format!("read score.json: {e}"))?;
    serde_json::from_str(&raw).map_err(|e| format!("parse score.json: {e}"))
}

#[test]
fn c15_1_state_stream_scale_down_single_and_dual_slot_e2e_d14_parity_and_live_smoke_score(
) -> Result<(), String> {
    let base_ms: u64 = 1_798_995_000_000;
    let clock = Arc::new(VirtualClock::new(base_ms));

    // ── Part A: Single-maker StateStream (`slot0` 100% + `slot0-scale3500` 35%) ──
    {
        let h = build_pipeline_harness(
            B256::repeat_byte(0xa1),
            26_739_100,
            &[CycleSpec {
                prefix: "sd_a",
                tag: 0x01,
                profit_wei: U256::from(40_000_000_000_000_000u128), // 0.04 ETH (>= 80 uETH)
                spread_out_wei: U256::from(1_040_000_000_000_000_000u128),
                venue_key: Some("venue:maker-a"),
            }],
            build_integral_tag_executor_code(WETH_ADDRESS),
            base_ms,
            101,
        )?;
        let run_dir = std::env::temp_dir().join(format!(
            "mev_c15_wave2_sd_single_{}_{}",
            std::process::id(),
            base_ms
        ));
        let _ = std::fs::remove_dir_all(&run_dir);
        let mut tel_cfg = UnifiedTelemetryConfig::full_for_entry_mode(
            EntryMode::Live,
            RunDirContract::from_run_dir(&run_dir),
            Arc::clone(&clock) as Arc<dyn RuntimeClock>,
            "run-c15-sd-single".to_string(),
            1,
        );
        tel_cfg.is_dry_run = true;
        let telemetry = Arc::new(UnifiedTelemetrySink::open_with_config(tel_cfg)?);

        let evaluator = UnifiedOpportunityEvaluator::new(
            UnifiedEvaluatorConfig {
                chain_id: 1,
                executor_address: BOTVM_EXECUTOR,
                owner_address: BOTVM_OWNER,
                weth_address: WETH_ADDRESS,
                funding_tokens: vec![WETH_ADDRESS],
                max_hops: 3,
                source_profiles: SourceExecutionProfileTable::default().with_uniform_max_hops(3),
                min_spread_bps: 0.0,
                enable_whale_extrapolation: false,
                require_trusted_metadata_for_wave: false,
                verify_final_sweep_on_revm: false,
                scale_down_config: ScaleDownLadderConfig::default(),
                blackbox_chunk_config: BlackBoxChunkConfig::default(),
                ..UnifiedEvaluatorConfig::default()
            },
            Arc::clone(&h.revm),
            Some(Arc::clone(&h.compiler)),
            None,
            None,
        )
        .with_address_index(Arc::clone(&h.addr_index))
        .with_r2_quote_provider(Arc::new(FixedR2Provider {
            bundle: h.r2_bundle.clone(),
        }))
        .with_telemetry_sink(Arc::clone(&telemetry));

        let wave_sink = C15TestWaveSink::new(500, telemetry.checkpoint_emitter());
        let ctx = OpportunityEvalContext {
            entry_mode: EntryMode::Live,
            clock: clock.as_ref(),
            r2_overlay: &h.r2_overlay,
            wave_sink: &wave_sink,
            telemetry: telemetry.as_ref(),
            admission_pre_verified: true,
            admission_wait_us: 0,
            tier_yield_count: 0,
        };
        let task = OpportunityTask {
            task_id: 15_101,
            source: OpportunitySource::StateStream,
            stream_name: "titan-eu".to_string(),
            tier: HotPoolTier::HighPriority,
            block_snapshot: Arc::clone(&h.snapshot),
            state_diff_overlay: None,
            r2_targets: Vec::new(),
            seed_edge_ids: Vec::new(),
            victim_context: Some(OrderflowPayload::StateStream(Box::new(h.frame.clone()))),
            channel_hint: None,
            target_block: Some(h.target_block),
            received_at_ms: base_ms,
            cancel_token: Arc::new(AtomicBool::new(false)),
        };

        let (outcome, rec) = evaluator.evaluate_opportunity_task_detailed(&task, &ctx)?;
        assert!(rec.profitable, "single-maker frame must be profitable");
        assert_eq!(
            outcome.waves_submitted, 2,
            "expected slot0 (100%) + slot0-scale3500 (35%) = 2 waves; got {outcome:?}"
        );
        let subs = wave_sink.snapshot();
        assert_eq!(subs.len(), 2);

        let s0 = &subs[0];
        let sd = &subs[1];
        assert_eq!(
            s0.candidate.logical_replacement_uuid,
            format!("state-stream:titan-eu:{}", h.target_block)
        );
        assert_eq!(
            sd.candidate.logical_replacement_uuid,
            format!("state-stream:titan-eu:scale3500:{}", h.target_block)
        );
        assert_eq!(
            sd.assigned_nonce, s0.assigned_nonce,
            "C15.1 scale-down rung MUST share exact same EOA nonce as primary slot0"
        );
        assert_ne!(
            sd.candidate.calldata, s0.candidate.calldata,
            "35% scaled calldata MUST differ from 100% primary calldata"
        );
        assert!(sd.candidate.net_profit_wei > U256::ZERO);
        assert_eq!(s0.sub_ctx.scale_down_bps, None);
        assert_eq!(s0.sub_ctx.chunk_count, None);
        assert_eq!(sd.sub_ctx.scale_down_bps, Some(3500));
        assert_eq!(sd.sub_ctx.chunk_count, None);

        telemetry.execute_ordered_shutdown(false)?;

        // Check live.log: strictly 1 [searcher/state-stream] + 1 [searcher/state-stream-scale-down]
        let live_log = std::fs::read_to_string(run_dir.join("live.log"))
            .map_err(|e| format!("read live.log: {e}"))?;
        let ss_lines: Vec<&str> = live_log
            .lines()
            .filter(|l| l.contains("[searcher/state-stream] "))
            .collect();
        assert_eq!(ss_lines.len(), 1, "live.log must keep strictly 1 frame line");
        let sd_lines: Vec<&str> = live_log
            .lines()
            .filter(|l| l.starts_with(STATE_STREAM_SCALE_DOWN_LOG_PREFIX))
            .collect();
        assert_eq!(sd_lines.len(), 1, "expected 1 scale-down log line");
        assert!(
            sd_lines[0].contains("makerSlot=slot0-scale3500")
                && sd_lines[0].contains("scaleDownBps=3500")
                && sd_lines[0].contains(&format!(
                    "uuid=state-stream:titan-eu:scale3500:{}",
                    h.target_block
                )),
            "unexpected scale-down log line: {}",
            sd_lines[0]
        );

        // Check checkpoints.jsonl: CP-4 & CP-5 for BOTH slot0 (None) and slot0-scale3500 (Some(3500))
        let cps = read_checkpoints_jsonl(&run_dir.join(CHECKPOINTS_JSONL_FILENAME))?;
        let cp4_s0 = cps
            .iter()
            .find(|r| r.checkpoint == CheckpointKind::Cp4SettleBid && r.maker_slot.as_deref() == Some("slot0"))
            .ok_or_else(|| "missing CP-4 for slot0".to_string())?;
        let cp4_sd = cps
            .iter()
            .find(|r| {
                r.checkpoint == CheckpointKind::Cp4SettleBid
                    && r.maker_slot.as_deref() == Some("slot0-scale3500")
            })
            .ok_or_else(|| "missing CP-4 for slot0-scale3500".to_string())?;
        let cp5_s0 = cps
            .iter()
            .find(|r| r.checkpoint == CheckpointKind::Cp5SubmitReceipt && r.maker_slot.as_deref() == Some("slot0"))
            .ok_or_else(|| "missing CP-5 for slot0".to_string())?;
        let cp5_sd = cps
            .iter()
            .find(|r| {
                r.checkpoint == CheckpointKind::Cp5SubmitReceipt
                    && r.maker_slot.as_deref() == Some("slot0-scale3500")
            })
            .ok_or_else(|| "missing CP-5 for slot0-scale3500".to_string())?;
        assert_eq!(cp4_s0.scale_down_bps, None);
        assert_eq!(cp4_s0.chunk_count, None);
        assert_eq!(cp4_sd.scale_down_bps, Some(3500));
        assert_eq!(cp4_sd.chunk_count, None);
        assert_eq!(cp5_s0.scale_down_bps, None);
        assert_eq!(cp5_sd.scale_down_bps, Some(3500));

        // Check exact 4-artifact D14 parity: shadow == causal == sqlite S9
        let shadow_rows = read_shadow_rows(&run_dir)?;
        assert_eq!(shadow_rows.len(), 2);
        assert_eq!(shadow_rows[0].get("scaleDownBps"), None);
        assert_eq!(
            shadow_rows[1].get("scaleDownBps").and_then(Value::as_u64),
            Some(3500)
        );
        assert_eq!(
            shadow_rows[1].get("bundleMode").and_then(Value::as_str),
            Some("state-stream-atomic-scale3500")
        );
        assert_eq!(read_causal_profitable_waves(&run_dir)?, 2);
        assert_eq!(count_sqlite_s9_rows(&run_dir)?, 2);

        // Run real live-smoke-score.sh and assert zero warnings & exact D14 parity
        let score = run_live_smoke_scorer(&run_dir)?;
        assert_eq!(score.get("healthPass").and_then(Value::as_bool), Some(true));
        let warnings = score
            .get("auditWarnings")
            .and_then(Value::as_array)
            .ok_or_else(|| "missing auditWarnings".to_string())?;
        assert!(
            warnings.is_empty(),
            "expected auditWarnings == [], got: {warnings:?}"
        );
        assert_eq!(
            score.pointer("/checkpointAudit/slotParity/d14ParityOk").and_then(Value::as_bool),
            Some(true)
        );
        assert_eq!(
            score.pointer("/checkpointAudit/slotParity/d14DivergenceWaves").and_then(Value::as_i64),
            Some(0)
        );
        assert_eq!(
            score.pointer("/checkpointAudit/slotParity/shadowTotalWaves").and_then(Value::as_u64),
            Some(2)
        );
        assert_eq!(
            score.pointer("/checkpointAudit/slotParity/shadowSlot0Waves").and_then(Value::as_u64),
            Some(1)
        );
        assert_eq!(
            score.pointer("/checkpointAudit/slotParity/shadowScaleDownWaves").and_then(Value::as_u64),
            Some(1)
        );
        assert_eq!(
            score.pointer("/checkpointAudit/slotParity/liveLogScaleDownLines").and_then(Value::as_u64),
            Some(1)
        );
        let _ = std::fs::remove_dir_all(&run_dir);
    }

    // ── Part B: Dual-disjoint-maker StateStream (`slot0` + `slot1` + `slot0-scale3500` = 3 waves) ──
    {
        let h = build_pipeline_harness(
            B256::repeat_byte(0xa2),
            26_739_101,
            &[
                CycleSpec {
                    prefix: "maker_a",
                    tag: 0x01,
                    profit_wei: U256::from(40_000_000_000_000_000u128),
                    spread_out_wei: U256::from(1_040_000_000_000_000_000u128),
                    venue_key: Some("venue:maker-a"),
                },
                CycleSpec {
                    prefix: "maker_b",
                    tag: 0x02,
                    profit_wei: U256::from(25_000_000_000_000_000u128),
                    spread_out_wei: U256::from(1_025_000_000_000_000_000u128),
                    venue_key: Some("venue:maker-b"),
                },
            ],
            build_integral_tag_executor_code(WETH_ADDRESS),
            base_ms + 1_000,
            102,
        )?;
        let run_dir = std::env::temp_dir().join(format!(
            "mev_c15_wave2_sd_dual_{}_{}",
            std::process::id(),
            base_ms
        ));
        let _ = std::fs::remove_dir_all(&run_dir);
        let mut tel_cfg = UnifiedTelemetryConfig::full_for_entry_mode(
            EntryMode::Live,
            RunDirContract::from_run_dir(&run_dir),
            Arc::clone(&clock) as Arc<dyn RuntimeClock>,
            "run-c15-sd-dual".to_string(),
            1,
        );
        tel_cfg.is_dry_run = true;
        let telemetry = Arc::new(UnifiedTelemetrySink::open_with_config(tel_cfg)?);

        let evaluator = UnifiedOpportunityEvaluator::new(
            UnifiedEvaluatorConfig {
                chain_id: 1,
                executor_address: BOTVM_EXECUTOR,
                owner_address: BOTVM_OWNER,
                weth_address: WETH_ADDRESS,
                funding_tokens: vec![WETH_ADDRESS],
                max_hops: 3,
                source_profiles: SourceExecutionProfileTable::default().with_uniform_max_hops(3),
                min_spread_bps: 0.0,
                multi_cycle_packing_enabled: false,
                enable_whale_extrapolation: false,
                require_trusted_metadata_for_wave: false,
                verify_final_sweep_on_revm: false,
                state_stream_max_maker_slots: 2,
                scale_down_config: ScaleDownLadderConfig::default(),
                blackbox_chunk_config: BlackBoxChunkConfig::default(),
                ..UnifiedEvaluatorConfig::default()
            },
            Arc::clone(&h.revm),
            Some(Arc::clone(&h.compiler)),
            None,
            None,
        )
        .with_address_index(Arc::clone(&h.addr_index))
        .with_r2_quote_provider(Arc::new(FixedR2Provider {
            bundle: h.r2_bundle.clone(),
        }))
        .with_telemetry_sink(Arc::clone(&telemetry));

        let wave_sink = C15TestWaveSink::new(600, telemetry.checkpoint_emitter());
        let ctx = OpportunityEvalContext {
            entry_mode: EntryMode::Live,
            clock: clock.as_ref(),
            r2_overlay: &h.r2_overlay,
            wave_sink: &wave_sink,
            telemetry: telemetry.as_ref(),
            admission_pre_verified: true,
            admission_wait_us: 0,
            tier_yield_count: 0,
        };
        let task = OpportunityTask {
            task_id: 15_102,
            source: OpportunitySource::StateStream,
            stream_name: "titan-eu".to_string(),
            tier: HotPoolTier::HighPriority,
            block_snapshot: Arc::clone(&h.snapshot),
            state_diff_overlay: None,
            r2_targets: Vec::new(),
            seed_edge_ids: Vec::new(),
            victim_context: Some(OrderflowPayload::StateStream(Box::new(h.frame.clone()))),
            channel_hint: None,
            target_block: Some(h.target_block),
            received_at_ms: base_ms + 1_000,
            cancel_token: Arc::new(AtomicBool::new(false)),
        };

        let (outcome, rec) = evaluator.evaluate_opportunity_task_detailed(&task, &ctx)?;
        assert!(rec.profitable);
        assert_eq!(
            outcome.waves_submitted, 3,
            "dual disjoint makers + scale-down MUST emit 3 waves (slot0 + slot1 + slot0-scale3500); got {outcome:?}"
        );
        let subs = wave_sink.snapshot();
        assert_eq!(subs.len(), 3);
        let uuids: BTreeSet<&str> = subs
            .iter()
            .map(|s| s.candidate.logical_replacement_uuid.as_str())
            .collect();
        assert_eq!(uuids.len(), 3, "all 3 waves must have distinct replacement UUIDs");
        assert!(subs.iter().all(|s| s.assigned_nonce == 600), "all 3 waves must share EOA nonce 600");

        telemetry.execute_ordered_shutdown(false)?;
        assert_eq!(read_shadow_rows(&run_dir)?.len(), 3);
        assert_eq!(read_causal_profitable_waves(&run_dir)?, 3);
        assert_eq!(count_sqlite_s9_rows(&run_dir)?, 3);

        let score = run_live_smoke_scorer(&run_dir)?;
        assert_eq!(score.get("healthPass").and_then(Value::as_bool), Some(true));
        let warnings = score
            .get("auditWarnings")
            .and_then(Value::as_array)
            .ok_or_else(|| "missing auditWarnings".to_string())?;
        assert!(warnings.is_empty(), "expected auditWarnings == [], got: {warnings:?}");
        assert_eq!(
            score.pointer("/checkpointAudit/slotParity/d14ParityOk").and_then(Value::as_bool),
            Some(true)
        );
        assert_eq!(
            score.pointer("/checkpointAudit/slotParity/shadowSlot0Waves").and_then(Value::as_u64),
            Some(1)
        );
        assert_eq!(
            score.pointer("/checkpointAudit/slotParity/shadowSlot1Waves").and_then(Value::as_u64),
            Some(1)
        );
        assert_eq!(
            score.pointer("/checkpointAudit/slotParity/shadowScaleDownWaves").and_then(Value::as_u64),
            Some(1)
        );
        let _ = std::fs::remove_dir_all(&run_dir);
    }

    Ok(())
}

#[test]
fn c15_1_scale_down_skips_below_min_gross_packed_0x16_and_victim_sources() -> Result<(), String> {
    let base_ms: u64 = 1_798_996_000_000;
    let clock = Arc::new(VirtualClock::new(base_ms));

    // (a) Primary gross < 80 uETH (40 uETH -> above gas cost @ 1 gwei ~20 uETH, below 80 uETH floor)
    {
        let h = build_pipeline_harness(
            B256::repeat_byte(0xb1),
            26_739_200,
            &[CycleSpec {
                prefix: "micro",
                tag: 0x01,
                profit_wei: U256::from(55_000_000_000_000u128), // 55 uETH (< 80 uETH)
                spread_out_wei: U256::from(1_000_500_000_000_000_000u128),
                venue_key: Some("venue:micro-maker"),
            }],
            build_integral_tag_executor_code(WETH_ADDRESS),
            base_ms,
            201,
        )?;
        let run_dir = std::env::temp_dir().join(format!(
            "mev_c15_wave2_skip_micro_{}_{}",
            std::process::id(),
            base_ms
        ));
        let _ = std::fs::remove_dir_all(&run_dir);
        let telemetry = Arc::new(UnifiedTelemetrySink::open_with_config(
            UnifiedTelemetryConfig::minimal(
                RunDirContract::from_run_dir(&run_dir),
                Arc::clone(&clock) as Arc<dyn RuntimeClock>,
            ),
        )?);
        let evaluator = UnifiedOpportunityEvaluator::new(
            UnifiedEvaluatorConfig {
                chain_id: 1,
                executor_address: BOTVM_EXECUTOR,
                owner_address: BOTVM_OWNER,
                weth_address: WETH_ADDRESS,
                funding_tokens: vec![WETH_ADDRESS],
                max_hops: 3,
                source_profiles: SourceExecutionProfileTable::default().with_uniform_max_hops(3),
                min_spread_bps: 0.0,
                enable_whale_extrapolation: false,
                require_trusted_metadata_for_wave: false,
                verify_final_sweep_on_revm: false,
                scale_down_config: ScaleDownLadderConfig::default(),
                blackbox_chunk_config: BlackBoxChunkConfig::default(),
                ..UnifiedEvaluatorConfig::default()
            },
            Arc::clone(&h.revm),
            Some(Arc::clone(&h.compiler)),
            None,
            None,
        )
        .with_address_index(Arc::clone(&h.addr_index))
        .with_r2_quote_provider(Arc::new(FixedR2Provider {
            bundle: h.r2_bundle.clone(),
        }))
        .with_telemetry_sink(Arc::clone(&telemetry));

        let wave_sink = C15TestWaveSink::new(700, telemetry.checkpoint_emitter());
        let ctx = OpportunityEvalContext {
            entry_mode: EntryMode::Live,
            clock: clock.as_ref(),
            r2_overlay: &h.r2_overlay,
            wave_sink: &wave_sink,
            telemetry: telemetry.as_ref(),
            admission_pre_verified: true,
            admission_wait_us: 0,
            tier_yield_count: 0,
        };
        let task = OpportunityTask {
            task_id: 15_201,
            source: OpportunitySource::StateStream,
            stream_name: "titan-eu".to_string(),
            tier: HotPoolTier::HighPriority,
            block_snapshot: Arc::clone(&h.snapshot),
            state_diff_overlay: None,
            r2_targets: Vec::new(),
            seed_edge_ids: Vec::new(),
            victim_context: Some(OrderflowPayload::StateStream(Box::new(h.frame.clone()))),
            channel_hint: None,
            target_block: Some(h.target_block),
            received_at_ms: base_ms,
            cancel_token: Arc::new(AtomicBool::new(false)),
        };

        let (outcome, rec) = evaluator.evaluate_opportunity_task_detailed(&task, &ctx)?;
        assert!(rec.profitable, "55 uETH frame must still emit primary slot0");
        assert_eq!(outcome.waves_submitted, 1, "scale-down MUST skip below 80 uETH floor");
        let subs = wave_sink.snapshot();
        assert_eq!(subs.len(), 1);
        assert!(!subs[0].candidate.logical_replacement_uuid.contains(":scale"));
        let _ = std::fs::remove_dir_all(&run_dir);
    }

    // (b) PackedMultiCycle0x16 winner (2 disjoint cycles packed via 0x16 -> scale-down MUST skip)
    {
        let h = build_pipeline_harness(
            B256::repeat_byte(0xb2),
            26_739_201,
            &[
                CycleSpec {
                    prefix: "pk_a",
                    tag: 0x01,
                    profit_wei: U256::from(20_000_000_000_000_000u128),
                    spread_out_wei: U256::from(1_020_000_000_000_000_000u128),
                    venue_key: Some("venue:pk-a"),
                },
                CycleSpec {
                    prefix: "pk_b",
                    tag: 0x02,
                    profit_wei: U256::from(20_000_000_000_000_000u128),
                    spread_out_wei: U256::from(1_020_000_000_000_000_000u128),
                    venue_key: Some("venue:pk-a"),
                },
            ],
            build_integral_tag_executor_code(WETH_ADDRESS),
            base_ms + 1_000,
            202,
        )?;
        let run_dir = std::env::temp_dir().join(format!(
            "mev_c15_wave2_skip_packed_{}_{}",
            std::process::id(),
            base_ms
        ));
        let _ = std::fs::remove_dir_all(&run_dir);
        let telemetry = Arc::new(UnifiedTelemetrySink::open_with_config(
            UnifiedTelemetryConfig::minimal(
                RunDirContract::from_run_dir(&run_dir),
                Arc::clone(&clock) as Arc<dyn RuntimeClock>,
            ),
        )?);
        let evaluator = UnifiedOpportunityEvaluator::new(
            UnifiedEvaluatorConfig {
                chain_id: 1,
                executor_address: BOTVM_EXECUTOR,
                owner_address: BOTVM_OWNER,
                weth_address: WETH_ADDRESS,
                funding_tokens: vec![WETH_ADDRESS],
                max_hops: 3,
                source_profiles: SourceExecutionProfileTable::default().with_uniform_max_hops(3),
                min_spread_bps: 0.0,
                multi_cycle_packing_enabled: true,
                enable_whale_extrapolation: false,
                require_trusted_metadata_for_wave: false,
                verify_final_sweep_on_revm: false,
                state_stream_max_maker_slots: 1,
                scale_down_config: ScaleDownLadderConfig::default(),
                blackbox_chunk_config: BlackBoxChunkConfig::default(),
                ..UnifiedEvaluatorConfig::default()
            },
            Arc::clone(&h.revm),
            Some(Arc::clone(&h.compiler)),
            None,
            None,
        )
        .with_address_index(Arc::clone(&h.addr_index))
        .with_r2_quote_provider(Arc::new(FixedR2Provider {
            bundle: h.r2_bundle.clone(),
        }))
        .with_telemetry_sink(Arc::clone(&telemetry));

        let wave_sink = C15TestWaveSink::new(710, telemetry.checkpoint_emitter());
        let ctx = OpportunityEvalContext {
            entry_mode: EntryMode::Live,
            clock: clock.as_ref(),
            r2_overlay: &h.r2_overlay,
            wave_sink: &wave_sink,
            telemetry: telemetry.as_ref(),
            admission_pre_verified: true,
            admission_wait_us: 0,
            tier_yield_count: 0,
        };
        let task = OpportunityTask {
            task_id: 15_202,
            source: OpportunitySource::StateStream,
            stream_name: "titan-eu".to_string(),
            tier: HotPoolTier::HighPriority,
            block_snapshot: Arc::clone(&h.snapshot),
            state_diff_overlay: None,
            r2_targets: Vec::new(),
            seed_edge_ids: Vec::new(),
            victim_context: Some(OrderflowPayload::StateStream(Box::new(h.frame.clone()))),
            channel_hint: None,
            target_block: Some(h.target_block),
            received_at_ms: base_ms + 1_000,
            cancel_token: Arc::new(AtomicBool::new(false)),
        };

        let (outcome, rec) = evaluator.evaluate_opportunity_task_detailed(&task, &ctx)?;
        assert!(rec.profitable);
        assert_eq!(
            outcome.waves_submitted, 1,
            "PackedMultiCycle0x16 winner MUST skip scale-down cleanly; got {outcome:?}"
        );
        let subs = wave_sink.snapshot();
        assert_eq!(subs.len(), 1);
        assert_eq!(
            subs[0].candidate.edge_ids.len(),
            4,
            "confirm winner actually packed both 2-hop cycles via 0x16"
        );
        assert!(!subs[0].candidate.logical_replacement_uuid.contains(":scale"));
        let _ = std::fs::remove_dir_all(&run_dir);
    }

    // (c) OpportunitySource::PublicMempool (victim source -> scale-down MUST skip even @ 0.04 ETH)
    {
        let h = build_pipeline_harness(
            B256::repeat_byte(0xb3),
            26_739_202,
            &[CycleSpec {
                prefix: "pm_v",
                tag: 0x01,
                profit_wei: U256::from(40_000_000_000_000_000u128),
                spread_out_wei: U256::from(1_040_000_000_000_000_000u128),
                venue_key: None,
            }],
            build_integral_tag_executor_code(WETH_ADDRESS),
            base_ms + 2_000,
            203,
        )?;
        // Register a valid StartupPrefixBatchProbe returning 1.04 ETH out for 1.00 ETH in so
        // PublicMempool R2 produces a fresh post-victim quote without stale-base-quote bypass.
        let one_eth = U256::from(1_000_000_000_000_000_000u128);
        let out_eth = U256::from(1_040_000_000_000_000_000u128);
        let mut probe_ret = [0u8; 448];
        probe_ret[0..32].copy_from_slice(&U256::from(1u64).to_be_bytes::<32>()); // processed
        probe_ret[32..64].copy_from_slice(&U256::from(384u64).to_be_bytes::<32>()); // rsize
        probe_ret[64..96].copy_from_slice(&U256::from(0xba7c_0001u64).to_be_bytes::<32>()); // magic
        probe_ret[96..128].copy_from_slice(&U256::from(1u64).to_be_bytes::<32>()); // ok
        probe_ret[128..160].copy_from_slice(&U256::from(25_000u64).to_be_bytes::<32>()); // gas
        probe_ret[160..192].copy_from_slice(&U256::from(2u64).to_be_bytes::<32>()); // count
        // receipt 0: funding context 0
        probe_ret[192..224].copy_from_slice(&U256::ZERO.to_be_bytes::<32>());
        probe_ret[224..256].copy_from_slice(&one_eth.to_be_bytes::<32>());
        probe_ret[256..288].copy_from_slice(&one_eth.to_be_bytes::<32>());
        probe_ret[288..320].copy_from_slice(&one_eth.to_be_bytes::<32>());
        // receipt 1: leg 0
        probe_ret[320..352].copy_from_slice(&U256::ZERO.to_be_bytes::<32>());
        probe_ret[352..384].copy_from_slice(&one_eth.to_be_bytes::<32>());
        probe_ret[384..416].copy_from_slice(&out_eth.to_be_bytes::<32>());
        probe_ret[416..448].copy_from_slice(&one_eth.to_be_bytes::<32>());

        let mut probe_code = Vec::with_capacity(600);
        for (idx, chunk) in probe_ret.as_chunks::<32>().0.iter().enumerate() {
            probe_code.push(0x7f); // PUSH32 word
            probe_code.extend_from_slice(chunk);
            probe_code.extend_from_slice(&[0x61]); // PUSH2 offset
            probe_code.extend_from_slice(&((idx * 32) as u16).to_be_bytes());
            probe_code.push(0x52); // MSTORE
        }
        probe_code.extend_from_slice(&[0x61, 0x01, 0xc0, 0x60, 0x00, 0xf3]); // RETURN(0, 448)

        let probe_target = address!("aa00000000000000000000000000000000000099");
        let probe_code_hash = keccak256(&probe_code);
        let probe_bc = decode_compact_bytecode(&encode_compact_bytecode(&probe_code))
            .map_err(|e| format!("decode probe_bc: {e}"))?;
        let probe_acct = RethAccount {
            nonce: 1,
            balance: U256::ZERO,
            code_hash: probe_code_hash,
        };
        h.revm.state_db().seed_verified_block_state(
            h.snapshot.block_number,
            h.snapshot.block_hash,
            vec![(probe_target, Some(probe_acct.to_account_info()))],
            Vec::new(),
            vec![(probe_code_hash, probe_bc)],
            &[(h.snapshot.block_number, h.snapshot.block_hash)],
        );
        let e0_rec = &h.snapshot.static_topology.edges[0];
        let probe_spec = PropAmmR2ProbeSpec {
            edge_id: e0_rec.edge_id.clone(),
            protocol: ProbeProtocol::StartupPrefixBatchProbe,
            from: format!("{BOTVM_OWNER:#x}"),
            to: format!("{probe_target:#x}"),
            data_hex: "0xba7c0000".to_string(),
            gas_limit: 500_000,
            amount_in_raw: one_eth.to_string(),
            pool_address: format!("{:#x}", e0_rec.pool_address),
            instance_key: e0_rec.instance_key.clone(),
            token_in: format!("{:#x}", e0_rec.token_in),
            token_out: format!("{:#x}", e0_rec.token_out),
            recorder_address: Some(format!("{:#x}", Address::repeat_byte(0xdd))),
            diagnostic_key_hex: None,
            diagnostic_flow_hashes: Vec::new(),
            is_standby: false,
            slot_index: None,
            conflict_resources: e0_rec.conflict_resources.clone(),
        };
        h.r2_overlay.commit_block_snapshot(
            Arc::clone(&h.snapshot),
            CommitSnapshotMeta {
                prop_amm_r2_probes: vec![probe_spec],
                probe_commit_policy: Some(ProbeCommitPolicy::ReplaceAll),
                ..CommitSnapshotMeta::default()
            },
        )?;

        let run_dir = std::env::temp_dir().join(format!(
            "mev_c15_wave2_skip_victim_{}_{}",
            std::process::id(),
            base_ms
        ));
        let _ = std::fs::remove_dir_all(&run_dir);
        let telemetry = Arc::new(UnifiedTelemetrySink::open_with_config(
            UnifiedTelemetryConfig::minimal(
                RunDirContract::from_run_dir(&run_dir),
                Arc::clone(&clock) as Arc<dyn RuntimeClock>,
            ),
        )?);
        let evaluator = UnifiedOpportunityEvaluator::new(
            UnifiedEvaluatorConfig {
                chain_id: 1,
                executor_address: BOTVM_EXECUTOR,
                owner_address: BOTVM_OWNER,
                weth_address: WETH_ADDRESS,
                funding_tokens: vec![WETH_ADDRESS],
                max_hops: 3,
                source_profiles: SourceExecutionProfileTable::default().with_uniform_max_hops(3),
                min_spread_bps: 0.0,
                enable_whale_extrapolation: false,
                require_trusted_metadata_for_wave: false,
                verify_final_sweep_on_revm: false,
                scale_down_config: ScaleDownLadderConfig::default(),
                blackbox_chunk_config: BlackBoxChunkConfig::default(),
                ..UnifiedEvaluatorConfig::default()
            },
            Arc::clone(&h.revm),
            Some(Arc::clone(&h.compiler)),
            None,
            None,
        )
        .with_address_index(Arc::clone(&h.addr_index))
        .with_r2_quote_provider(Arc::new(FixedR2Provider {
            bundle: h.r2_bundle.clone(),
        }))
        .with_victim_tx_simulator(Arc::new(FixedVictimSim {
            outcome: VictimTxR1Outcome {
                ok: true,
                status: true,
                r1_executed: true,
                victim_provenance: VictimR1Provenance::SignedRawTx,
                gas_used: 45_000,
                state_diff: CanonicalStateDiff::default(),
                touched_addresses: vec![h.first_pool],
                logs: Vec::new(),
                reason: None,
            },
        }))
        .with_telemetry_sink(Arc::clone(&telemetry));

        let wave_sink = C15TestWaveSink::new(720, telemetry.checkpoint_emitter());
        let ctx = OpportunityEvalContext {
            entry_mode: EntryMode::Live,
            clock: clock.as_ref(),
            r2_overlay: &h.r2_overlay,
            wave_sink: &wave_sink,
            telemetry: telemetry.as_ref(),
            admission_pre_verified: true,
            admission_wait_us: 0,
            tier_yield_count: 0,
        };
        let task = OpportunityTask {
            task_id: 15_203,
            source: OpportunitySource::PublicMempool,
            stream_name: "public-mempool".to_string(),
            tier: HotPoolTier::BestEffortMempool,
            block_snapshot: Arc::clone(&h.snapshot),
            state_diff_overlay: None,
            r2_targets: Vec::new(),
            seed_edge_ids: vec![h.first_edge_id.clone()],
            victim_context: Some(OrderflowPayload::PublicMempool {
                tx_hash: B256::repeat_byte(0x99),
                from: address!("1111111111111111111111111111111111111111"),
                to: Some(h.first_pool),
                raw_tx: Bytes::from_static(&[0x02, 0xf8, 0x01, 0x01]),
            }),
            channel_hint: None,
            target_block: Some(h.target_block),
            received_at_ms: base_ms + 2_000,
            cancel_token: Arc::new(AtomicBool::new(false)),
        };

        let (outcome, rec) = evaluator.evaluate_opportunity_task_detailed(&task, &ctx)?;
        assert!(
            rec.profitable,
            "PublicMempool victim backrun must be profitable; rec={rec:?}, outcome={outcome:?}"
        );
        assert_eq!(
            outcome.waves_submitted, 1,
            "PublicMempool victim source MUST NOT emit scale-down rung; got {outcome:?}"
        );
        let subs = wave_sink.snapshot();
        assert_eq!(subs.len(), 1);
        assert_eq!(subs[0].sub_ctx.scale_down_bps, None);
        assert!(!subs[0].candidate.logical_replacement_uuid.contains(":scale"));
        let _ = std::fs::remove_dir_all(&run_dir);
    }

    Ok(())
}

#[test]
fn c15_2_blackbox_chunk_e2e_triggers_on_non_additive_and_zero_fp_on_integral() -> Result<(), String>
{
    let base_ms: u64 = 1_798_997_000_000;
    let clock = Arc::new(VirtualClock::new(base_ms));
    let unit_delta = U256::from(500_000_000_000_000u128); // 500 uETH (>= 50 uETH trigger floor)

    // ── Part A: Non-additive mock executor (cap = 4 occurrences per tag -> 4x optimal!) ──
    {
        let h = build_pipeline_harness(
            B256::repeat_byte(0xc1),
            26_739_300,
            &[CycleSpec {
                prefix: "nonadd",
                tag: 0x01,
                profit_wei: unit_delta,
                spread_out_wei: U256::from(1_010_000_000_000_000_000u128),
                venue_key: Some("venue:nonadd-maker"),
            }],
            build_non_additive_tag_executor_code(WETH_ADDRESS, 4),
            base_ms,
            301,
        )?;
        let run_dir = std::env::temp_dir().join(format!(
            "mev_c15_wave2_chunk_nonadd_{}_{}",
            std::process::id(),
            base_ms
        ));
        let _ = std::fs::remove_dir_all(&run_dir);
        let mut tel_cfg = UnifiedTelemetryConfig::full_for_entry_mode(
            EntryMode::Live,
            RunDirContract::from_run_dir(&run_dir),
            Arc::clone(&clock) as Arc<dyn RuntimeClock>,
            "run-c15-chunk-nonadd".to_string(),
            1,
        );
        tel_cfg.is_dry_run = true;
        let telemetry = Arc::new(UnifiedTelemetrySink::open_with_config(tel_cfg)?);

        let evaluator = UnifiedOpportunityEvaluator::new(
            UnifiedEvaluatorConfig {
                chain_id: 1,
                executor_address: BOTVM_EXECUTOR,
                owner_address: BOTVM_OWNER,
                weth_address: WETH_ADDRESS,
                funding_tokens: vec![WETH_ADDRESS],
                max_hops: 3,
                source_profiles: SourceExecutionProfileTable::default().with_uniform_max_hops(3),
                min_spread_bps: 0.0,
                enable_whale_extrapolation: false,
                require_trusted_metadata_for_wave: false,
                verify_final_sweep_on_revm: false,
                scale_down_config: ScaleDownLadderConfig::default(),
                blackbox_chunk_config: BlackBoxChunkConfig::default(),
                ..UnifiedEvaluatorConfig::default()
            },
            Arc::clone(&h.revm),
            Some(Arc::clone(&h.compiler)),
            None,
            None,
        )
        .with_address_index(Arc::clone(&h.addr_index))
        .with_r2_quote_provider(Arc::new(FixedR2Provider {
            bundle: h.r2_bundle.clone(),
        }))
        .with_telemetry_sink(Arc::clone(&telemetry));

        let wave_sink = C15TestWaveSink::new(800, telemetry.checkpoint_emitter());
        let ctx = OpportunityEvalContext {
            entry_mode: EntryMode::Live,
            clock: clock.as_ref(),
            r2_overlay: &h.r2_overlay,
            wave_sink: &wave_sink,
            telemetry: telemetry.as_ref(),
            admission_pre_verified: true,
            admission_wait_us: 0,
            tier_yield_count: 0,
        };
        let task = OpportunityTask {
            task_id: 15_301,
            source: OpportunitySource::StateStream,
            stream_name: "titan-eu".to_string(),
            tier: HotPoolTier::HighPriority,
            block_snapshot: Arc::clone(&h.snapshot),
            state_diff_overlay: None,
            r2_targets: Vec::new(),
            seed_edge_ids: Vec::new(),
            victim_context: Some(OrderflowPayload::StateStream(Box::new(h.frame.clone()))),
            channel_hint: None,
            target_block: Some(h.target_block),
            received_at_ms: base_ms,
            cancel_token: Arc::new(AtomicBool::new(false)),
        };

        let (outcome, rec) = evaluator.evaluate_opportunity_task_detailed(&task, &ctx)?;
        assert!(rec.profitable);
        assert_eq!(
            outcome.waves_submitted, 1,
            "chunked multi-call winner MUST emit 1 wave and cleanly skip C15.1 scale-down; got {outcome:?}"
        );
        let subs = wave_sink.snapshot();
        assert_eq!(subs.len(), 1);
        assert_eq!(
            subs[0].sub_ctx.chunk_count,
            Some(4),
            "black-box optimizer MUST discover exact 4-chunk optimum on cap=4 non-additive executor"
        );
        assert_eq!(subs[0].sub_ctx.scale_down_bps, None);
        assert_eq!(
            subs[0].candidate.gross_profit_wei,
            unit_delta * U256::from(4u64),
            "4-chunk settled winner must capture full 4x gross profit"
        );

        telemetry.execute_ordered_shutdown(false)?;

        // Verify live.log carries chunkCount=4 and NO scale-down line
        let live_log = std::fs::read_to_string(run_dir.join("live.log"))
            .map_err(|e| format!("read live.log: {e}"))?;
        let ss_lines: Vec<&str> = live_log
            .lines()
            .filter(|l| l.contains("[searcher/state-stream] "))
            .collect();
        assert_eq!(ss_lines.len(), 1);
        assert!(
            ss_lines[0].contains("chunkCount=4"),
            "live.log [searcher/state-stream] line must stamp chunkCount=4; got: {}",
            ss_lines[0]
        );
        assert!(
            !live_log.contains(STATE_STREAM_SCALE_DOWN_LOG_PREFIX),
            "chunked winner must not emit scale-down log line"
        );

        // Verify checkpoints.jsonl carries chunk_count = Some(4) on BOTH CP-4 and CP-5
        let cps = read_checkpoints_jsonl(&run_dir.join(CHECKPOINTS_JSONL_FILENAME))?;
        let cp4 = cps
            .iter()
            .find(|r| r.checkpoint == CheckpointKind::Cp4SettleBid)
            .ok_or_else(|| "missing CP-4 for chunked winner".to_string())?;
        let cp5 = cps
            .iter()
            .find(|r| r.checkpoint == CheckpointKind::Cp5SubmitReceipt)
            .ok_or_else(|| "missing CP-5 for chunked winner".to_string())?;
        assert_eq!(cp4.chunk_count, Some(4));
        assert_eq!(cp4.scale_down_bps, None);
        assert_eq!(cp5.chunk_count, Some(4));
        assert_eq!(cp5.scale_down_bps, None);

        // Verify state-stream-shadow.jsonl + D14 parity + live-smoke-score.sh
        let shadow_rows = read_shadow_rows(&run_dir)?;
        assert_eq!(shadow_rows.len(), 1);
        assert_eq!(
            shadow_rows[0].get("chunkCount").and_then(Value::as_u64),
            Some(4)
        );
        assert_eq!(read_causal_profitable_waves(&run_dir)?, 1);
        assert_eq!(count_sqlite_s9_rows(&run_dir)?, 1);

        let score = run_live_smoke_scorer(&run_dir)?;
        assert_eq!(score.get("healthPass").and_then(Value::as_bool), Some(true));
        let warnings = score
            .get("auditWarnings")
            .and_then(Value::as_array)
            .ok_or_else(|| "missing auditWarnings".to_string())?;
        assert!(warnings.is_empty(), "expected auditWarnings == [], got: {warnings:?}");
        assert_eq!(
            score.pointer("/checkpointAudit/slotParity/shadowChunkedWaves").and_then(Value::as_u64),
            Some(1)
        );
        assert_eq!(
            score.pointer("/checkpointAudit/slotParity/d14ParityOk").and_then(Value::as_bool),
            Some(true)
        );
        let _ = std::fs::remove_dir_all(&run_dir);
    }

    // ── Part B: Integral AMM mock executor -> ZERO false positives (`chunk_count == None`) ──
    {
        let h = build_pipeline_harness(
            B256::repeat_byte(0xc2),
            26_739_301,
            &[CycleSpec {
                prefix: "integ",
                tag: 0x01,
                profit_wei: unit_delta,
                spread_out_wei: U256::from(1_010_000_000_000_000_000u128),
                venue_key: Some("venue:integ-maker"),
            }],
            build_integral_tag_executor_code(WETH_ADDRESS),
            base_ms + 1_000,
            302,
        )?;
        let run_dir = std::env::temp_dir().join(format!(
            "mev_c15_wave2_chunk_integ_{}_{}",
            std::process::id(),
            base_ms
        ));
        let _ = std::fs::remove_dir_all(&run_dir);
        let mut tel_cfg = UnifiedTelemetryConfig::full_for_entry_mode(
            EntryMode::Live,
            RunDirContract::from_run_dir(&run_dir),
            Arc::clone(&clock) as Arc<dyn RuntimeClock>,
            "run-c15-chunk-integ".to_string(),
            1,
        );
        tel_cfg.is_dry_run = true;
        let telemetry = Arc::new(UnifiedTelemetrySink::open_with_config(tel_cfg)?);

        let evaluator = UnifiedOpportunityEvaluator::new(
            UnifiedEvaluatorConfig {
                chain_id: 1,
                executor_address: BOTVM_EXECUTOR,
                owner_address: BOTVM_OWNER,
                weth_address: WETH_ADDRESS,
                funding_tokens: vec![WETH_ADDRESS],
                max_hops: 3,
                source_profiles: SourceExecutionProfileTable::default().with_uniform_max_hops(3),
                min_spread_bps: 0.0,
                enable_whale_extrapolation: false,
                require_trusted_metadata_for_wave: false,
                verify_final_sweep_on_revm: false,
                scale_down_config: ScaleDownLadderConfig {
                    enabled: false,
                    ..ScaleDownLadderConfig::default()
                },
                blackbox_chunk_config: BlackBoxChunkConfig::default(),
                ..UnifiedEvaluatorConfig::default()
            },
            Arc::clone(&h.revm),
            Some(Arc::clone(&h.compiler)),
            None,
            None,
        )
        .with_address_index(Arc::clone(&h.addr_index))
        .with_r2_quote_provider(Arc::new(FixedR2Provider {
            bundle: h.r2_bundle.clone(),
        }))
        .with_telemetry_sink(Arc::clone(&telemetry));

        let wave_sink = C15TestWaveSink::new(810, telemetry.checkpoint_emitter());
        let ctx = OpportunityEvalContext {
            entry_mode: EntryMode::Live,
            clock: clock.as_ref(),
            r2_overlay: &h.r2_overlay,
            wave_sink: &wave_sink,
            telemetry: telemetry.as_ref(),
            admission_pre_verified: true,
            admission_wait_us: 0,
            tier_yield_count: 0,
        };
        let task = OpportunityTask {
            task_id: 15_302,
            source: OpportunitySource::StateStream,
            stream_name: "titan-eu".to_string(),
            tier: HotPoolTier::HighPriority,
            block_snapshot: Arc::clone(&h.snapshot),
            state_diff_overlay: None,
            r2_targets: Vec::new(),
            seed_edge_ids: Vec::new(),
            victim_context: Some(OrderflowPayload::StateStream(Box::new(h.frame.clone()))),
            channel_hint: None,
            target_block: Some(h.target_block),
            received_at_ms: base_ms + 1_000,
            cancel_token: Arc::new(AtomicBool::new(false)),
        };

        let (outcome, rec) = evaluator.evaluate_opportunity_task_detailed(&task, &ctx)?;
        assert!(rec.profitable);
        assert_eq!(outcome.waves_submitted, 1);
        let subs = wave_sink.snapshot();
        assert_eq!(subs.len(), 1);
        assert_eq!(
            subs[0].sub_ctx.chunk_count, None,
            "normal integral AMM MUST have 0 false positives under C15.2"
        );
        assert_eq!(subs[0].candidate.gross_profit_wei, unit_delta);

        telemetry.execute_ordered_shutdown(false)?;

        let live_log = std::fs::read_to_string(run_dir.join("live.log"))
            .map_err(|e| format!("read live.log: {e}"))?;
        assert!(
            !live_log.contains("chunkCount="),
            "unchunked integral AMM must not emit chunkCount in live.log"
        );
        let cps = read_checkpoints_jsonl(&run_dir.join(CHECKPOINTS_JSONL_FILENAME))?;
        assert!(cps.iter().all(|r| r.chunk_count.is_none()));
        let shadow_rows = read_shadow_rows(&run_dir)?;
        assert_eq!(shadow_rows.len(), 1);
        assert_eq!(shadow_rows[0].get("chunkCount"), None);

        let score = run_live_smoke_scorer(&run_dir)?;
        assert_eq!(score.get("healthPass").and_then(Value::as_bool), Some(true));
        let warnings = score
            .get("auditWarnings")
            .and_then(Value::as_array)
            .ok_or_else(|| "missing auditWarnings".to_string())?;
        assert!(warnings.is_empty(), "expected auditWarnings == [], got: {warnings:?}");
        assert_eq!(
            score.pointer("/checkpointAudit/slotParity/shadowChunkedWaves").and_then(Value::as_u64),
            Some(0)
        );
        let _ = std::fs::remove_dir_all(&run_dir);
    }

    Ok(())
}
