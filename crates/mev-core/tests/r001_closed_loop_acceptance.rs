//! `RSI r001` Closed-Loop Acceptance Tests (`r001_closed_loop_acceptance.rs`).
//!
//! Covers all 4 core cuts wired in `rsi/68565c0e/r001-m46`:
//! 1. Cut 1: Three-stage declarative V2 / `program_key`-only compilation, `order_execution_programs_for_trial`
//!    (`v2-swap` first, `solidly-stable` last), runtime trial locking (`record_learned_program_binding`),
//!    binding telemetry summary, and startup R2 probe leg compilation (`compile_selector_leg_runtime_program`).
//! 2. Cut 2: Real changed-slot filtering (`frame_val != head_pre_val`) in `record_state_stream_maker_probes`
//!    (static-only frames NEVER false-demote a maker) + continuous Laplace-smoothed landing probability
//!    `landing_prob_bps = ((landed_32 + 1) * 10_000 / (obs_32 + 2))` (`5_000 bps` neutral prior).
//! 3. Cut 3: `MAX_PACKED_DISJOINT_CYCLES == 8`, ALL-candidate Top-K black-box chunk upgrade writing back
//!    into `SettlementCandidateInput`, strict same-`maker_mask` packing, and 3 clean independent
//!    same-nonce UUID slots (`slot0` pure single-maker, `slot1` disjoint pure single-maker, `slot2`
//!    chunked cross-maker strictly beating `slot0`).
//! 4. Cut 4: Cold-token on-demand ERC-20 balance slot discovery (`discover_erc20_balance_slot`),
//!    unconditional `PublicMempool` sender retention in `recent_mempool_senders` (`cap = 8_192`),
//!    and bounded FIFO `PublicMempool` short queue (`cap = 32`, `TTL = 2_000 ms` via `&dyn RuntimeClock`,
//!    dedup by `victim_tx_hash`, auto-draining on Tier-1 idle gaps).

#![forbid(unsafe_code)]

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use alloy_primitives::{address, b256, keccak256, Address, Bytes, B256, U256};
use mev_botvm::runtime_amount_program::RuntimeAmountProgram;
use mev_botvm::{
    BackrunRouteCompiler, CompiledExecutionLeg, CycleTemplateCache, ExecutionLegSession,
    FundingChoice, RouteEdgeDescriptor,
};
use mev_contracts::{
    BlockEvent, BlockFeed, BlockFeedSource, BlockHeaderSummary, BlockSnapshot, BlockSnapshotStore,
    BlockTimingRecord, BoxFuture, EdgeQuoteEntry, EntryMode, FrameEdgeOwnership, HotPoolTier,
    LiveSafetyConfig, OpportunitySource, OpportunityTask, OrderflowEvent, OrderflowFeed,
    OrderflowPayload, OrderflowStreamKind, QuoteDependencyCheckRequest, QuoteDependencyCheckResult,
    QuoteOverlay, RevokeOrReplaceOutcome, RevokeOrReplaceRequest, RunDirContract, RuntimeClock,
    ShutdownPhase, SignedWavePayload, SourceExecutionProfileTable, SqlTraceEventRow,
    StaticEdgeRecord, StaticTopology, StreamFrameSnapshot, StreamVenueSnapshot, SubmissionContext,
    TelemetryAndJournal, TokenMarkRate, VirtualClock, WaveCandidate, WaveChannelKind,
    WaveDisposition, WaveDispositionKind, WaveSink,
};
use mev_core::evaluator::{
    compile_ready_edge_runtime_program_with_binding, discover_erc20_balance_slot,
    weth_balance_slot, FrameR2QuoteBundle, FrameR2QuoteProvider, ReadySelectorExecutionLegSession,
    UnifiedEvaluatorConfig, UnifiedOpportunityEvaluator,
};
use mev_core::r2_overlay::{
    compile_selector_leg_runtime_program, CommitSnapshotMeta, CommittedBlockBundle,
    R2OverlayCoordinator, StateStreamAddressIndex,
};
use mev_core::ready::{ProgramBindingEntry, ReadyEdgeMeta, WETH_ADDRESS};
use mev_core::searcher_core::{
    OpportunityEvalContext, OpportunityEvalOutcome, OpportunityEvaluator, SearcherCore,
    ZeroCopyOverlayCarryPricer, PUBLIC_MEMPOOL_SHORT_QUEUE_CAP, PUBLIC_MEMPOOL_SHORT_QUEUE_TTL_MS,
};
use mev_core::settlement::disjoint_cycle_packer::MAX_PACKED_DISJOINT_CYCLES;
use mev_core::settlement::ScaleDownLadderConfig;
use mev_core::sizing::BlackBoxChunkConfig;
use mev_graph_enum::econ_rules::{EdgeQuote, MAX_SHARED_PROP_AMM_PACK};
use mev_graph_enum::UnifiedEnumTable;
use mev_revm::revm_core::hot_pool_threads;
use mev_revm::revm_types::WireTargetEnv;
use mev_revm::state_db::{decode_compact_bytecode, encode_compact_bytecode, RethAccount};
use mev_revm::RevmCoreInner;
use mev_selector_vm::definition::SelectorNativeCatalog;
use mev_selector_vm::runtime::order_execution_programs_for_trial;
use num_bigint::BigInt;
use tokio::sync::mpsc;

const BOTVM_EXECUTOR: Address = address!("c02fc3e648d963f146f60bceb3c5a5488eb333e9");
const BOTVM_OWNER: Address = address!("b8578b6de173c8554ff0390db5a7effa567dda3c");
const USDC_ADDR: Address = address!("a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48");
const USDT_ADDR: Address = address!("dac17f958d2ee523a2206206994597c13d831ec7");

static TEST_SERIAL_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

type MemoryAccountSeed<'a> = (Address, u64, U256, Option<&'a [u8]>, Vec<(U256, U256)>);

fn resolve_selector_native_dir() -> PathBuf {
    let release_dir =
        PathBuf::from("/opt/mev-cloud/work/releases/c15.3-100b-single-titan/venues/selector-native");
    if release_dir.is_dir() {
        return release_dir;
    }
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .join("listener/src/searcher/venues/selector-native")
}

fn seed_memory_revm(
    revm: &RevmCoreInner,
    block_number: u64,
    parent_hash: B256,
    specs: &[MemoryAccountSeed<'_>],
) -> Result<(), String> {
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
    Ok(())
}

/// Mock WETH contract crediting `CALLDATALOAD(0)` to `balanceOf[executor]`.
fn build_mock_weth_credit_code(executor: Address) -> Vec<u8> {
    let slot = weth_balance_slot(executor);
    let mut code = Vec::with_capacity(48);
    code.push(0x7f);
    code.extend_from_slice(&slot.to_be_bytes::<32>());
    code.extend_from_slice(&[
        0x80, 0x54, 0x60, 0x00, 0x35, 0x01, 0x90, 0x55, 0x00,
    ]);
    code
}

/// Minimal EVM `balanceOf(address)` returning `SLOAD(keccak256(abi.encode(holder, slot_index)))`.
fn build_mock_erc20_balance_of_code(slot_index: u8) -> Vec<u8> {
    vec![
        0x60, 0x04, 0x35, // CALLDATALOAD(4) -> holder
        0x60, 0x00, 0x52, // MSTORE(0, holder)
        0x60, slot_index, 0x60, 0x20, 0x52, // MSTORE(32, slot_index)
        0x60, 0x40, 0x60, 0x00, 0x20, // KECCAK256(0, 64)
        0x54, // SLOAD
        0x60, 0x00, 0x52, // MSTORE(0, bal)
        0x60, 0x20, 0x60, 0x00, 0xf3, // RETURN(0, 32)
    ]
}

fn mapping_slot_u256(key: Address, slot_index: u8) -> U256 {
    let mut preimage = [0u8; 64];
    preimage[12..32].copy_from_slice(key.as_slice());
    preimage[63] = slot_index;
    U256::from_be_bytes(keccak256(preimage).0)
}

/// Hybrid mock BotVM executor:
/// - Integral tags (`tag != 3`): credit `SLOAD(tag)` at most ONCE per tx;
/// - Non-additive tag (`tag == 3`): credit `SLOAD(3)` up to `max_tag3_credits` times per tx,
///   so single-call yields `1 * SLOAD(3)` while `chunk_probe` upgrades it to `max_tag3_credits * SLOAD(3)`.
fn build_hybrid_integral_and_chunkable_executor_code(
    weth: Address,
    max_tag3_credits: u8,
) -> Vec<u8> {
    let mut code = Vec::with_capacity(240);
    code.extend_from_slice(&[
        0x60, 0x00, 0x60, 0x00, 0x52, // MSTORE(0x00, 0) total_delta
        0x60, 0x00, 0x60, 0x20, 0x52, // MSTORE(0x20, 0) found_flag
        0x60, 0x00, 0x60, 0x60, 0x52, // MSTORE(0x60, 0) seen_mask
        0x60, 0x00, 0x60, 0x80, 0x52, // MSTORE(0x80, 0) tag3_count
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
        0x60, 0xff, 0x16, // [i, tag]
        0x80, 0x60, 0x03, 0x14, // tag == 3
    ]);
    let j_tag3 = code.len();
    code.extend_from_slice(&[0x61, 0x00, 0x00, 0x57]);

    // Integral path (tag != 3): seen bitmask in M[0x60]
    code.extend_from_slice(&[
        0x60, 0x01, 0x81, 0x1b, // [i, tag, bit]
        0x80, 0x60, 0x60, 0x51, 0x16, // bit & seen_mask
    ]);
    let j_dup_int = code.len();
    code.extend_from_slice(&[0x61, 0x00, 0x00, 0x57]);
    code.extend_from_slice(&[
        0x60, 0x60, 0x51, 0x17, 0x60, 0x60, 0x52, // seen_mask |= bit -> [i, tag]
    ]);
    let j_credit_int = code.len();
    code.extend_from_slice(&[0x61, 0x00, 0x00, 0x56]);

    // Non-additive path (tag == 3): count in M[0x80] < max_tag3_credits
    let tag3_pc = code.len() as u16;
    code.extend_from_slice(&[
        0x5b, // JUMPDEST [i, tag]
        0x60, 0x80, 0x51, // [i, tag, count]
        0x60, max_tag3_credits, 0x81, 0x10, 0x15, // count >= max_tag3_credits
    ]);
    let j_dup_t3 = code.len();
    code.extend_from_slice(&[0x61, 0x00, 0x00, 0x57]);
    code.extend_from_slice(&[
        0x60, 0x01, 0x01, 0x60, 0x80, 0x52, // M[0x80] = count + 1 -> [i, tag]
    ]);

    // Shared credit path [i, tag]
    let credit_pc = code.len() as u16;
    code.extend_from_slice(&[
        0x5b, // JUMPDEST [i, tag]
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
    code.extend_from_slice(&[
        0x60, 0x00, 0x60, 0x00, 0x60, 0x20, 0x60, 0x00, 0x60, 0x00, 0x73,
    ]);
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
    patch(&mut code, j_tag3, tag3_pc);
    patch(&mut code, j_dup_int, dup_pc);
    patch(&mut code, j_credit_int, credit_pc);
    patch(&mut code, j_dup_t3, dup_pc);
    patch(&mut code, j_rev_zero, rev_pc);
    patch(&mut code, j_loop_hit, loop_pc);
    patch(&mut code, j_loop_dup, loop_pc);
    patch(&mut code, j_loop_next, loop_pc);
    patch(&mut code, j_rev_none, rev_pc);
    patch(&mut code, j_rev_call, rev_pc);
    code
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

#[derive(Clone)]
struct RecordedWave {
    candidate: WaveCandidate,
    sub_ctx: SubmissionContext,
    assigned_nonce: u64,
}

struct RecordingWaveSink {
    next_nonce: AtomicU64,
    block_nonce: Mutex<HashMap<u64, u64>>,
    submitted: Mutex<Vec<RecordedWave>>,
}

impl RecordingWaveSink {
    fn new(start_nonce: u64) -> Self {
        Self {
            next_nonce: AtomicU64::new(start_nonce),
            block_nonce: Mutex::new(HashMap::new()),
            submitted: Mutex::new(Vec::new()),
        }
    }

    fn snapshot(&self) -> Vec<RecordedWave> {
        self.submitted
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone()
    }
}

impl WaveSink for RecordingWaveSink {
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
        let mut g = self.block_nonce.lock().unwrap_or_else(|p| p.into_inner());
        let n = *g
            .entry(candidate.target_block)
            .or_insert_with(|| self.next_nonce.fetch_add(1, Ordering::Relaxed));
        Ok(n)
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
            .push(RecordedWave {
                candidate: candidate.clone(),
                sub_ctx: ctx.clone(),
                assigned_nonce: nonce,
            });
        let ready_ms = clock.now_unix_ms();
        WaveDisposition {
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
        }
    }

    fn revoke_or_replace(
        &self,
        _req: &RevokeOrReplaceRequest,
        _clock: &dyn RuntimeClock,
    ) -> Result<RevokeOrReplaceOutcome, String> {
        Ok(RevokeOrReplaceOutcome::DryRunRecorded)
    }
}

struct NoopTestTelemetry {
    contract: RunDirContract,
}

impl NoopTestTelemetry {
    fn new(tag: &str) -> Self {
        Self {
            contract: RunDirContract::from_run_dir(format!("/tmp/r001-accept-{tag}")),
        }
    }
}

impl TelemetryAndJournal for NoopTestTelemetry {
    fn run_dir_contract(&self) -> &RunDirContract {
        &self.contract
    }
    fn emit_live_log_line(&self, _line: &str) -> Result<(), String> {
        Ok(())
    }
    fn record_block_timing(&self, _timing: &BlockTimingRecord) -> Result<(), String> {
        Ok(())
    }
    fn record_wave_disposition(&self, _disposition: &WaveDisposition) -> Result<(), String> {
        Ok(())
    }
    fn record_trace_event(&self, _row: &SqlTraceEventRow) -> Result<(), String> {
        Ok(())
    }
    fn execute_ordered_shutdown(&self, _had_gap: bool) -> Result<Vec<ShutdownPhase>, String> {
        Ok(ShutdownPhase::ORDERED_SEQUENCE.to_vec())
    }
}

struct ChannelBlockFeed {
    rx: mpsc::Receiver<BlockEvent>,
    epoch: AtomicU64,
}

impl BlockFeed for ChannelBlockFeed {
    fn source_kind(&self) -> BlockFeedSource {
        BlockFeedSource::ReplayDisk
    }
    fn current_execution_epoch(&self) -> u64 {
        self.epoch.load(Ordering::Acquire)
    }
    fn invalidate_context(&self, _reason: &str, _clock: &dyn RuntimeClock) -> u64 {
        self.epoch.fetch_add(1, Ordering::AcqRel) + 1
    }
    fn next_event<'a>(&'a mut self, _clock: &'a dyn RuntimeClock) -> BoxFuture<'a, Option<BlockEvent>> {
        Box::pin(async move { self.rx.recv().await })
    }
}

struct ChannelOrderflowFeed {
    rx: mpsc::Receiver<OrderflowEvent>,
    stopped: AtomicBool,
}

impl OrderflowFeed for ChannelOrderflowFeed {
    fn subscribed_streams(&self) -> Vec<OrderflowStreamKind> {
        vec![
            OrderflowStreamKind::StateStream,
            OrderflowStreamKind::PublicMempool,
        ]
    }
    fn next_event<'a>(
        &'a mut self,
        _clock: &'a dyn RuntimeClock,
    ) -> BoxFuture<'a, Option<OrderflowEvent>> {
        Box::pin(async move {
            if self.stopped.load(Ordering::Acquire) {
                return None;
            }
            self.rx.recv().await
        })
    }
    fn stop_ingress(&self) {
        self.stopped.store(true, Ordering::Release);
    }
}

fn mk_test_safety_config() -> LiveSafetyConfig {
    LiveSafetyConfig {
        chain_id: 1,
        dry_run: true,
        broadcast_enabled: false,
        max_single_tx_eth_wei: U256::from(1_000_000_000_000_000_000u128),
        min_owner_eth_balance_wei: U256::from(100_000_000_000_000_000u128),
        max_gas_price_wei: U256::from(500_000_000_000u128),
        min_net_profit_wei: U256::from(1u64),
        require_pending_bounded_live_session: false,
        require_coinbase_tipper_deployed: false,
        enforce_standing_position_safety: true,
        require_trusted_metadata_for_wave: false,
        executor_address: BOTVM_EXECUTOR,
        owner_address: BOTVM_OWNER,
        coinbase_tipper_address: BOTVM_EXECUTOR,
        authorized_run_dir: "/tmp/r001-accept".to_string(),
        protected_addresses: Vec::new(),
    }
}

// ============================================================================
// Test 1 (Cut 1): Three-stage V2 / program_key-only compilation & trial binding
// ============================================================================

#[test]
fn r001_cut1_three_stage_v2_and_program_key_compile_and_trial_binding() -> Result<(), String> {
    let sel_dir = resolve_selector_native_dir();
    let catalog = Arc::new(SelectorNativeCatalog::load_from_dir(&sel_dir)?);
    let v2_family = catalog
        .families
        .get("0x022c0d9f")
        .ok_or_else(|| "missing 0x022c0d9f family in selector-native catalog".to_string())?;

    // 1. Unbound trial ordering MUST place standard 30bps `v2-swap` first and `solidly-stable` last.
    let ordered_unbound = order_execution_programs_for_trial(v2_family, None, None);
    assert!(
        ordered_unbound.len() > 1,
        "0x022c0d9f must expose multiple variants"
    );
    assert!(
        ordered_unbound[0].program_id.contains("v2-swap")
            && !ordered_unbound[0].program_id.contains("solidly")
            && !ordered_unbound[0].program_id.contains("stable"),
        "unbound 0x022c0d9f must prioritize standard v2-swap first, got {:?}",
        ordered_unbound[0].program_id
    );
    let last_pid = &ordered_unbound
        .last()
        .ok_or_else(|| "empty ordered_unbound".to_string())?
        .program_id;
    assert!(
        last_pid.contains("solidly") || last_pid.contains("stable"),
        "unbound 0x022c0d9f must place solidly-stable last, got {:?}",
        last_pid
    );

    // 2. Find an exact non-default variant (25bps) to verify `program_key`-only binding (`program_id: None`).
    let prog_25bps = v2_family
        .execution_programs()
        .into_iter()
        .find(|p| p.program_id.contains("25bps"))
        .ok_or_else(|| "missing 25bps variant in 0x022c0d9f".to_string())?;

    let pool_unbound = address!("0d4a11d5eeaac28ec3f61d100daf4d40471f1852");
    let pool_pk_only = address!("b4e16d0168e52d35cacd2c6185b44281ec28c9dc");
    let mk_v2_meta = |edge_id: &str, pool: Address| ReadyEdgeMeta {
        edge_id: edge_id.to_string(),
        selector: "0x022c0d9f".to_string(),
        adapter_id: "selector-native".to_string(),
        pool_address: pool,
        pool_id: None,
        pool_namespace: None,
        token_in: WETH_ADDRESS,
        token_out: USDC_ADDR,
        wire_token_in: WETH_ADDRESS,
        wire_token_out: USDC_ADDR,
        has_legacy_execution_assets: false,
        slot_kind: "swap".to_string(),
        protocol_action: None,
        edge_kind: "swap".to_string(),
        leaves_standing_position: false,
        conversion: true,
        state_resource_key: format!("{pool:#x}"),
        resources: vec![format!("{pool:#x}")],
        instance_key: format!("{pool:#x}"),
        conflict_key: format!("{pool:#x}"),
        conflict_resources: vec![format!("{pool:#x}")],
        is_standby: false,
        hook_data: None,
        observed_params: vec![
            ("descriptor.token0".to_string(), format!("{USDC_ADDR:#x}")),
            ("descriptor.token1".to_string(), format!("{WETH_ADDRESS:#x}")),
        ],
    };

    let meta_unbound = mk_v2_meta("v2_unbound_edge", pool_unbound);
    let meta_pk_only = mk_v2_meta("v2_pk_only_edge", pool_pk_only);

    // Direct 3-stage compilation with `program_key` ONLY (`preferred_program_id = None`).
    let (pk_bytes, matched_pk, matched_pid) = compile_ready_edge_runtime_program_with_binding(
        &catalog,
        &meta_pk_only,
        BOTVM_EXECUTOR,
        26_747_400,
        B256::repeat_byte(0x11),
        1,
        Some(prog_25bps.program_key.as_str()),
        None,
    )?;
    assert!(!pk_bytes.is_empty(), "program_key-only V2 leg must emit bytecode");
    assert_eq!(matched_pk, prog_25bps.program_key);
    assert_eq!(matched_pid, prog_25bps.program_id);

    // Session test: static `program_key`-only binding + unbound multi-variant trial & lock.
    let mut static_bindings = BTreeMap::new();
    static_bindings.insert(
        "v2_pk_only_edge".to_string(),
        ProgramBindingEntry {
            selector: "0x022c0d9f".to_string(),
            program_key: prog_25bps.program_key.clone(),
            program_id: None,
        },
    );
    let session = ReadySelectorExecutionLegSession::from_meta_and_bindings(
        BOTVM_EXECUTOR,
        Arc::clone(&catalog),
        vec![meta_unbound, meta_pk_only],
        static_bindings,
    );
    session.update_block_context(26_747_400, B256::repeat_byte(0x11), 1);

    assert!(session.has_static_or_learned_binding("v2_pk_only_edge"));
    assert!(!session.has_static_or_learned_binding("v2_unbound_edge"));

    // Static program_key-only edge compiles directly to 25bps variant.
    let bound_leg = session
        .compile_execution_leg("v2_pk_only_edge", &format!("{BOTVM_EXECUTOR:#x}"), None)
        .ok_or_else(|| "static program_key-only edge failed to compile".to_string())?;
    assert_eq!(
        bound_leg.variant_id.as_deref(),
        Some(prog_25bps.program_id.as_str())
    );

    // Unbound edge compiles ordered trial variants with `v2-swap` first and `solidly-stable` last.
    let variants = session.compile_unbound_candidate_variants("v2_unbound_edge");
    assert!(variants.len() >= 2, "must compile multiple V2 variants for trial");
    assert!(
        variants[0].1.contains("v2-swap") && !variants[0].1.contains("solidly"),
        "trial variant[0] must be standard v2-swap, got {}",
        variants[0].1
    );
    assert!(
        variants
            .last()
            .is_some_and(|(_, pid, _)| pid.contains("solidly") || pid.contains("stable")),
        "last trial variant must be solidly-stable"
    );

    // Lock the 2nd variant via `record_learned_program_binding` and verify session state + telemetry.
    let (chosen_pk, chosen_pid, chosen_leg) = variants[1].clone();
    session.record_learned_program_binding(
        "v2_unbound_edge",
        chosen_pk,
        Some(chosen_pid.clone()),
        chosen_leg,
    );
    assert!(session.has_static_or_learned_binding("v2_unbound_edge"));
    assert!(
        session
            .compile_unbound_candidate_variants("v2_unbound_edge")
            .is_empty(),
        "bound edge must return no unbound trial variants"
    );
    let locked_leg = session
        .compile_execution_leg("v2_unbound_edge", &format!("{BOTVM_EXECUTOR:#x}"), None)
        .ok_or_else(|| "locked learned edge missing from cache".to_string())?;
    assert_eq!(locked_leg.variant_id.as_deref(), Some(chosen_pid.as_str()));

    let (static_cnt, learned_cnt, compiled_ok, compile_failures) =
        session.binding_telemetry_summary();
    assert_eq!(static_cnt, 1);
    assert_eq!(learned_cnt, 1);
    assert_eq!(compiled_ok, 2);
    assert_eq!(compile_failures, 0);

    // Startup R2 probe leg compiler (`probe_exec.rs`) also compiles 3-stage `0x022c0d9f` cleanly.
    let r2_leg_bytes = compile_selector_leg_runtime_program(
        &catalog,
        "0x022c0d9f",
        pool_unbound,
        WETH_ADDRESS,
        USDC_ADDR,
        BOTVM_EXECUTOR,
        26_747_400,
        B256::repeat_byte(0x11),
        1,
        None,
    )?;
    assert!(
        !r2_leg_bytes.is_empty(),
        "compile_selector_leg_runtime_program must produce non-empty bytecode for 0x022c0d9f"
    );
    Ok(())
}

// ============================================================================
// Test 2 (Cut 2): Real changed-slot filter + Laplace-smoothed landing_prob_bps
// ============================================================================

#[test]
fn r001_cut2_real_changed_slot_filter_and_smoothed_landing_prob() -> Result<(), String> {
    let _hot_guard = TEST_SERIAL_LOCK.blocking_lock();
    let clock = VirtualClock::new(1_799_000_000_000);
    let base_block = 26_747_500u64;

    let pool_pub = address!("1000000000000000000000000000000000000001");
    let pool_static = address!("10000000000000000000000000000000000000a1");
    let pool_real = address!("10000000000000000000000000000000000000b1");
    let pool_dead = address!("10000000000000000000000000000000000000c1");

    let mk_edge = |eid: &str, pool: Address, tin: Address, tout: Address, standby: bool| {
        StaticEdgeRecord {
            edge_id: eid.to_string(),
            pool_address: pool,
            instance_key: format!("{pool:#x}"),
            token_in: tin,
            token_out: tout,
            state_resource_key: format!("{pool:#x}"),
            conflict_resources: vec![format!("{pool:#x}")],
            is_standby: standby,
            is_protocol: false,
            conversion: true,
            leaves_standing_position: false,
            slot_kind: "swap".into(),
            protocol_action: None,
            edge_kind: "swap".into(),
        }
    };
    let topo = StaticTopology::build(
        1,
        "r001-cut2-rel",
        B256::repeat_byte(0x22),
        vec![
            mk_edge("pub_weth_usdc", pool_pub, WETH_ADDRESS, USDC_ADDR, false),
            mk_edge("static_maker_e", pool_static, USDC_ADDR, WETH_ADDRESS, true),
            mk_edge("real_maker_e", pool_real, USDC_ADDR, WETH_ADDRESS, true),
            mk_edge("dead_maker_e", pool_dead, USDC_ADDR, WETH_ADDRESS, true),
        ],
    );

    let bh_for = |bn: u64| -> B256 {
        let mut b = [0u8; 32];
        b[0] = 0x52;
        b[1] = 0x02;
        b[24..32].copy_from_slice(&bn.to_be_bytes());
        B256::from(b)
    };
    let mk_snap = |bn: u64, ep: u64| -> Arc<BlockSnapshot> {
        let bh = bh_for(bn);
        let mut ov = QuoteOverlay {
            block_number: bn,
            block_hash: bh,
            ..QuoteOverlay::default()
        };
        ov.quotes.insert(
            "pub_weth_usdc".into(),
            EdgeQuoteEntry {
                amount_in_raw: U256::from(1_000_000_000_000_000_000u128),
                amount_out_raw: U256::from(1_000_000_000_000_000_000u128),
            },
        );
        ov.token_to_weth_ratios
            .insert(WETH_ADDRESS, TokenMarkRate::one());
        ov.token_to_weth_ratios
            .insert(USDC_ADDR, TokenMarkRate::one());
        Arc::new(BlockSnapshot {
            execution_epoch: ep,
            graph_generation: ep,
            block_number: bn,
            block_hash: bh,
            parent_hash: bh_for(bn.saturating_sub(1)),
            timestamp_sec: 1_799_000_000 + bn.saturating_sub(base_block) * 12,
            base_fee_per_gas_wei: 1_000_000_000,
            next_base_fee_wei: 1_000_000_000,
            gas_limit: 36_000_000,
            gas_used: 18_000_000,
            static_topology: Arc::clone(&topo),
            quote_overlay: Arc::new(ov),
        })
    };

    let revm = Arc::new(RevmCoreInner::new_memory_only_inproc(hot_pool_threads())?);
    let static_val = U256::from(0xdead_u64);
    let sload_dummy: [u8; 1] = [0x00];
    let seed_bn = |bn: u64, real_price_val: U256| -> Result<(), String> {
        // `pool_static` has 5 static slots that NEVER change (all == 0xdead).
        // `pool_real` has 4 static slots (0..4 == 0xdead) PLUS slot 5 (`real_price_val`, changing!).
        // `pool_dead` has slot 0 == 0 on-chain (frame claims non-zero, never lands!).
        seed_memory_revm(
            &revm,
            bn,
            bh_for(bn),
            &[
                (
                    pool_static,
                    1,
                    U256::ZERO,
                    Some(&sload_dummy),
                    (0u64..5).map(|s| (U256::from(s), static_val)).collect(),
                ),
                (
                    pool_real,
                    1,
                    U256::ZERO,
                    Some(&sload_dummy),
                    vec![
                        (U256::from(0u64), static_val),
                        (U256::from(1u64), static_val),
                        (U256::from(2u64), static_val),
                        (U256::from(3u64), static_val),
                        (U256::from(5u64), real_price_val),
                    ],
                ),
                (
                    pool_dead,
                    1,
                    U256::ZERO,
                    Some(&sload_dummy),
                    vec![(U256::from(0u64), U256::ZERO)],
                ),
            ],
        )
    };

    seed_bn(base_block, U256::from(100u64))?;
    let init_snap = mk_snap(base_block, 1);
    let snapshots = Arc::new(BlockSnapshotStore::new(Arc::clone(&init_snap)));
    let r2_overlay = Arc::new(R2OverlayCoordinator::with_revm(
        Arc::clone(&snapshots),
        Arc::clone(&revm),
    ));
    r2_overlay.commit_block_snapshot(Arc::clone(&init_snap), CommitSnapshotMeta::default())?;
    let addr_index = Arc::new(StateStreamAddressIndex::from_static_topology(
        Arc::clone(&topo),
        BTreeSet::new(),
        None,
    ));

    let r2_bundle = FrameR2QuoteBundle {
        active_quotes: Vec::new(),
        ownership: FrameEdgeOwnership {
            venue_keys_by_edge: BTreeMap::from([
                (
                    "static_maker_e".to_string(),
                    BTreeSet::from(["venue:static-only".to_string()]),
                ),
                (
                    "real_maker_e".to_string(),
                    BTreeSet::from(["venue:real-changed".to_string()]),
                ),
                (
                    "dead_maker_e".to_string(),
                    BTreeSet::from(["venue:zero-land".to_string()]),
                ),
            ]),
            priced_edge_ids: BTreeSet::new(),
            diff_only_edge_ids: Vec::new(),
            ever_priced_edge_ids: BTreeSet::new(),
            suppressed_ever_priced_diff_edge_ids: BTreeSet::new(),
        },
        ..FrameR2QuoteBundle::default()
    };

    let evaluator = UnifiedOpportunityEvaluator::new(
        UnifiedEvaluatorConfig {
            chain_id: 1,
            executor_address: BOTVM_EXECUTOR,
            owner_address: BOTVM_OWNER,
            weth_address: WETH_ADDRESS,
            funding_tokens: vec![WETH_ADDRESS],
            ..UnifiedEvaluatorConfig::default()
        },
        Arc::clone(&revm),
        None,
        None,
        None,
    )
    .with_address_index(addr_index)
    .with_r2_quote_provider(Arc::new(FixedR2Provider { bundle: r2_bundle }));

    // New unobserved makers MUST start at neutral 5_000 bps.
    assert_eq!(
        evaluator.maker_landing_prob_bps("venue:static-only", Some((WETH_ADDRESS, USDC_ADDR))),
        5_000
    );
    assert_eq!(
        evaluator.maker_landing_prob_bps("venue:real-changed", Some((WETH_ADDRESS, USDC_ADDR))),
        5_000
    );

    let sink = RecordingWaveSink::new(100);
    let telemetry = NoopTestTelemetry::new("cut2_rel");
    let mut cur_snap = init_snap;

    for step in 1u64..=12 {
        let tb = cur_snap.block_number + 1;
        let now_ms = clock.now_unix_ms();
        let exp_ms = now_ms + 3_000;
        let static_hex = format!("{:#x}", B256::from(static_val.to_be_bytes::<32>()));
        let changed_hex = format!(
            "{:#x}",
            B256::from(U256::from(1_000 + step).to_be_bytes::<32>())
        );

        let sd_static = BTreeMap::from([(
            format!("{pool_static:#x}"),
            (0u64..5)
                .map(|s| {
                    (
                        format!("{:#x}", B256::from(U256::from(s).to_be_bytes::<32>())),
                        static_hex.clone(),
                    )
                })
                .collect::<BTreeMap<_, _>>(),
        )]);
        let mut real_slots: BTreeMap<String, String> = (0u64..4)
            .map(|s| {
                (
                    format!("{:#x}", B256::from(U256::from(s).to_be_bytes::<32>())),
                    static_hex.clone(),
                )
            })
            .collect();
        real_slots.insert(
            format!("{:#x}", B256::from(U256::from(5u64).to_be_bytes::<32>())),
            changed_hex.clone(),
        );
        let sd_real = BTreeMap::from([(format!("{pool_real:#x}"), real_slots)]);
        let sd_dead = BTreeMap::from([(
            format!("{pool_dead:#x}"),
            BTreeMap::from([(
                format!("{:#x}", B256::ZERO),
                changed_hex.clone(),
            )]),
        )]);
        let mut merged = sd_static.clone();
        merged.extend(sd_real.clone());
        merged.extend(sd_dead.clone());

        let frame = StreamFrameSnapshot {
            stream_name: "titan-eu".to_string(),
            ws_url: "wss://example.invalid".to_string(),
            connection_epoch: 1,
            seq: step,
            target_block: Some(tb),
            target_slot: Some(900_000 + step),
            fee_recipient: None,
            has_trusted_metadata: true,
            received_at_ms: now_ms as f64,
            earliest_expires_at_ms: exp_ms as f64,
            active_venue_count: 3,
            venues: vec![
                StreamVenueSnapshot {
                    venue_key: "venue:static-only".to_string(),
                    quote_address: Some(format!("{pool_static:#x}")),
                    maker: Some("ElZorro".to_string()),
                    priced_addresses: vec![format!("{pool_static:#x}")],
                    state_diff_addresses: vec![format!("{pool_static:#x}")],
                    state_diff: sd_static,
                    input_digest: format!("st-{step}"),
                    updated_at_ms: now_ms as f64,
                    expires_at_ms: exp_ms as f64,
                },
                StreamVenueSnapshot {
                    venue_key: "venue:real-changed".to_string(),
                    quote_address: Some(format!("{pool_real:#x}")),
                    maker: Some("Goliath".to_string()),
                    priced_addresses: vec![format!("{pool_real:#x}")],
                    state_diff_addresses: vec![format!("{pool_real:#x}")],
                    state_diff: sd_real,
                    input_digest: format!("rl-{step}"),
                    updated_at_ms: now_ms as f64,
                    expires_at_ms: exp_ms as f64,
                },
                StreamVenueSnapshot {
                    venue_key: "venue:zero-land".to_string(),
                    quote_address: Some(format!("{pool_dead:#x}")),
                    maker: Some("DeadMaker".to_string()),
                    priced_addresses: vec![format!("{pool_dead:#x}")],
                    state_diff_addresses: vec![format!("{pool_dead:#x}")],
                    state_diff: sd_dead,
                    input_digest: format!("dd-{step}"),
                    updated_at_ms: now_ms as f64,
                    expires_at_ms: exp_ms as f64,
                },
            ],
            priced_addresses: vec![
                format!("{pool_static:#x}"),
                format!("{pool_real:#x}"),
                format!("{pool_dead:#x}"),
            ],
            state_diff_addresses: vec![
                format!("{pool_static:#x}"),
                format!("{pool_real:#x}"),
                format!("{pool_dead:#x}"),
            ],
            withdrawn_addresses: Vec::new(),
            conflicting_addresses: Vec::new(),
            merged_state_diff: merged,
            state_diff_digest: format!("{:#x}", keccak256(format!("cut2-{step}"))),
            slot_count: 11,
            venue_input_digests: None,
        };
        let store = r2_overlay.overlay_store();
        store.on_stream_connect("titan-eu", 1);
        store.set_execution_context_all(
            cur_snap.block_hash,
            cur_snap.graph_generation,
            r2_overlay.current_execution_epoch(),
        );
        store
            .apply_snapshot(&frame)
            .map_err(|e| format!("apply_snapshot: {e:?}"))?;

        let ctx = OpportunityEvalContext {
            entry_mode: EntryMode::Live,
            clock: &clock,
            r2_overlay: &r2_overlay,
            wave_sink: &sink,
            telemetry: &telemetry,
            admission_pre_verified: true,
            admission_wait_us: 0,
            tier_yield_count: 0,
        };
        let task = OpportunityTask {
            task_id: 20_000 + step,
            source: OpportunitySource::StateStream,
            stream_name: "titan-eu".into(),
            tier: HotPoolTier::HighPriority,
            block_snapshot: Arc::clone(&cur_snap),
            state_diff_overlay: None,
            r2_targets: Vec::new(),
            seed_edge_ids: Vec::new(),
            victim_context: Some(OrderflowPayload::StateStream(Box::new(frame))),
            channel_hint: None,
            target_block: Some(tb),
            received_at_ms: now_ms,
            cancel_token: Arc::new(AtomicBool::new(false)),
        };
        let _ = evaluator.evaluate_opportunity_task_detailed(&task, &ctx)?;

        // Advance head: `pool_real`'s slot 5 actually changes on-chain, while `pool_static`
        // stays unchanged and `pool_dead`'s slot 0 stays 0!
        clock.advance_ms(12_000);
        let hdr = BlockHeaderSummary {
            number: tb,
            hash: bh_for(tb),
            parent_hash: cur_snap.block_hash,
            timestamp_sec: cur_snap.timestamp_sec + 12,
            base_fee_per_gas_wei: 1_000_000_000,
            gas_limit: 36_000_000,
            gas_used: 18_000_000,
            slot: None,
        };
        let tr = r2_overlay.on_new_head(&hdr, &clock);
        seed_bn(tb, U256::from(1_000 + step))?;
        cur_snap = mk_snap(tb, tr.execution_epoch);
        r2_overlay.commit_block_snapshot(Arc::clone(&cur_snap), CommitSnapshotMeta::default())?;
    }

    // Trigger one final frame at block `base_block + 12` to reconcile block 12 probes.
    let final_tb = cur_snap.block_number + 1;
    let final_now = clock.now_unix_ms();
    let final_frame = StreamFrameSnapshot {
        stream_name: "titan-eu".to_string(),
        ws_url: "wss://example.invalid".to_string(),
        connection_epoch: 1,
        seq: 99,
        target_block: Some(final_tb),
        target_slot: Some(900_099),
        fee_recipient: None,
        has_trusted_metadata: true,
        received_at_ms: final_now as f64,
        earliest_expires_at_ms: (final_now + 3_000) as f64,
        active_venue_count: 0,
        venues: Vec::new(),
        priced_addresses: Vec::new(),
        state_diff_addresses: Vec::new(),
        withdrawn_addresses: Vec::new(),
        conflicting_addresses: Vec::new(),
        merged_state_diff: BTreeMap::new(),
        state_diff_digest: format!("{:#x}", keccak256("cut2-final")),
        slot_count: 0,
        venue_input_digests: None,
    };
    let ctx = OpportunityEvalContext {
        entry_mode: EntryMode::Live,
        clock: &clock,
        r2_overlay: &r2_overlay,
        wave_sink: &sink,
        telemetry: &telemetry,
        admission_pre_verified: true,
        admission_wait_us: 0,
        tier_yield_count: 0,
    };
    let task = OpportunityTask {
        task_id: 20_099,
        source: OpportunitySource::StateStream,
        stream_name: "titan-eu".into(),
        tier: HotPoolTier::HighPriority,
        block_snapshot: Arc::clone(&cur_snap),
        state_diff_overlay: None,
        r2_targets: Vec::new(),
        seed_edge_ids: Vec::new(),
        victim_context: Some(OrderflowPayload::StateStream(Box::new(final_frame))),
        channel_hint: None,
        target_block: Some(final_tb),
        received_at_ms: final_now,
        cancel_token: Arc::new(AtomicBool::new(false)),
    };
    let _ = evaluator.evaluate_opportunity_task_detailed(&task, &ctx)?;

    // 1. Static-only maker MUST NOT have been falsely penalized -> remains neutral 5_000 bps!
    assert_eq!(
        evaluator.maker_landing_prob_bps("venue:static-only", Some((WETH_ADDRESS, USDC_ADDR))),
        5_000,
        "maker emitting only static unchanged slots must NOT record misleading probes!"
    );
    // 2. Real-changed maker (12/12 landed via slot 5, skipping static slots 0..4) -> (12+1)*10000/(12+2) = 9285 bps!
    assert_eq!(
        evaluator.maker_landing_prob_bps("venue:real-changed", Some((WETH_ADDRESS, USDC_ADDR))),
        9_285,
        "maker with 4 static slots + 1 real changed slot must track the real changed slot!"
    );
    // 3. Zero-landing maker (0/12 landed) -> (0+1)*10000/(12+2) = 714 bps!
    assert_eq!(
        evaluator.maker_landing_prob_bps("venue:zero-land", Some((WETH_ADDRESS, USDC_ADDR))),
        714,
        "0/12 unlanded maker must smoothly decay to 714 bps"
    );
    Ok(())
}

// ============================================================================
// Test 3 (Cut 3): Top-K chunk upgrade + 3 independent same-nonce UUID slots
// ============================================================================

#[test]
fn r001_cut3_top_k_chunk_upgrade_and_three_slot_isolation() -> Result<(), String> {
    let _hot_guard = TEST_SERIAL_LOCK.blocking_lock();
    assert_eq!(MAX_PACKED_DISJOINT_CYCLES, 8);
    assert_eq!(MAX_SHARED_PROP_AMM_PACK, 7);

    let clock = VirtualClock::new(1_799_010_000_000);
    let block_number = 26_747_468u64;
    let target_block = block_number + 1;
    let bh = b256!("5200000000000000000000000000000000000000000000000000000026747468");

    let pool_pub = address!("3000000000000000000000000000000000000010");
    let pool_goliath = address!("30000000000000000000000000000000000000a1");
    let pool_elzorro = address!("30000000000000000000000000000000000000b2");
    let pool_wilbrr = address!("30000000000000000000000000000000000000c3");

    let one_eth = U256::from(1_000_000_000_000_000_000u128);
    // Single-call profits:
    // - tag 1 (pure Goliath, slot0): 30 mE (integral)
    // - tag 2 (pure ElZorro, slot1): 15 mE (integral)
    // - tag 3 (cross-maker Wilbrr + Goliath, slot2): 12 mE single-call (< 30 mE!),
    //   upgraded by Top-K black-box chunk probe (N=4) -> 48 mE (> 30 mE!) -> wins slot2!
    let profit_tag1 = U256::from(30_000_000_000_000_000u128);
    let profit_tag2 = U256::from(15_000_000_000_000_000u128);
    let profit_tag3_per_chunk = U256::from(12_000_000_000_000_000u128);

    let mk_edge = |eid: &str, pool: Address, tin: Address, tout: Address, standby: bool| {
        StaticEdgeRecord {
            edge_id: eid.to_string(),
            pool_address: pool,
            instance_key: format!("{pool:#x}"),
            token_in: tin,
            token_out: tout,
            state_resource_key: format!("{pool:#x}"),
            conflict_resources: vec![format!("{pool:#x}")],
            is_standby: standby,
            is_protocol: false,
            conversion: true,
            leaves_standing_position: false,
            slot_kind: "swap".into(),
            protocol_action: None,
            edge_kind: "swap".into(),
        }
    };
    let edges = vec![
        mk_edge("pub_weth_usdc", pool_pub, WETH_ADDRESS, USDC_ADDR, false),
        mk_edge("goliath_usdc_weth", pool_goliath, USDC_ADDR, WETH_ADDRESS, true),
        mk_edge("elzorro_usdc_weth", pool_elzorro, USDC_ADDR, WETH_ADDRESS, true),
        // Cross-maker 2-hop cycle: Wilbrr (WETH -> USDT) -> Goliath (USDT -> WETH)
        mk_edge("wilbrr_weth_usdt", pool_wilbrr, WETH_ADDRESS, USDT_ADDR, true),
        mk_edge("goliath_usdt_weth", pool_goliath, USDT_ADDR, WETH_ADDRESS, true),
    ];

    let topo = StaticTopology::build(1, "r001-cut3-slots", B256::repeat_byte(0x33), edges.clone());
    let mut overlay = QuoteOverlay {
        block_number,
        block_hash: bh,
        ..QuoteOverlay::default()
    };
    overlay.quotes.insert(
        "pub_weth_usdc".into(),
        EdgeQuoteEntry {
            amount_in_raw: one_eth,
            amount_out_raw: one_eth,
        },
    );
    overlay
        .token_to_weth_ratios
        .insert(WETH_ADDRESS, TokenMarkRate::one());
    overlay
        .token_to_weth_ratios
        .insert(USDC_ADDR, TokenMarkRate::one());
    overlay
        .token_to_weth_ratios
        .insert(USDT_ADDR, TokenMarkRate::one());

    let snapshot = Arc::new(BlockSnapshot {
        execution_epoch: 1,
        graph_generation: 1,
        block_number,
        block_hash: bh,
        parent_hash: B256::ZERO,
        timestamp_sec: 1_799_010_000,
        base_fee_per_gas_wei: 1_000_000_000,
        next_base_fee_wei: 1_000_000_000,
        gas_limit: 36_000_000,
        gas_used: 18_000_000,
        static_topology: Arc::clone(&topo),
        quote_overlay: Arc::new(overlay),
    });

    let revm = Arc::new(RevmCoreInner::new_memory_only_inproc(hot_pool_threads())?);
    let mock_weth = build_mock_weth_credit_code(BOTVM_EXECUTOR);
    let mock_exec = build_hybrid_integral_and_chunkable_executor_code(WETH_ADDRESS, 4);
    let weth_slot = weth_balance_slot(BOTVM_EXECUTOR);
    seed_memory_revm(
        &revm,
        block_number,
        bh,
        &[
            (
                BOTVM_EXECUTOR,
                1,
                U256::ZERO,
                Some(&mock_exec),
                vec![
                    (U256::from(1u64), profit_tag1),
                    (U256::from(2u64), profit_tag2),
                    (U256::from(3u64), profit_tag3_per_chunk),
                ],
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
                Some(&mock_weth),
                vec![(weth_slot, U256::from(100_000_000_000_000_000_000u128))],
            ),
        ],
    )?;

    let mut legs = HashMap::new();
    let mut descs = Vec::new();
    for rec in &edges {
        let marker: [u8; 4] = match rec.edge_id.as_str() {
            "goliath_usdc_weth" => [0xde, 0xad, 0xbe, 0x01],
            "elzorro_usdc_weth" => [0xde, 0xad, 0xbe, 0x02],
            "goliath_usdt_weth" => [0xde, 0xad, 0xbe, 0x03],
            _ => [0x11, 0x22, 0x33, 0x44],
        };
        let mut prog_builder = RuntimeAmountProgram::new();
        prog_builder.direct_call(&format!("{:#x}", rec.pool_address), &marker)?;
        let prog = prog_builder.bytes()?;
        legs.insert(
            rec.edge_id.clone(),
            CompiledExecutionLeg {
                token_in: format!("{:#x}", rec.token_in),
                token_out: format!("{:#x}", rec.token_out),
                program_hex: format!("0x{}", hex::encode(&prog)),
                program: prog,
                input_mode: None,
                is_dynamic_signed: false,
                used_rate_fallback: false,
                variant_id: None,
            },
        );
        descs.push(RouteEdgeDescriptor {
            edge_id: rec.edge_id.clone(),
            pool_address: format!("{:#x}", rec.pool_address),
            token_in: format!("{:#x}", rec.token_in),
            token_out: format!("{:#x}", rec.token_out),
            instance_key: rec.instance_key.clone(),
            resources: vec![rec.instance_key.clone()],
            conflict_resources: vec![rec.instance_key.clone()],
            leaves_standing_position: false,
            is_dynamic_rfq: false,
            is_credit: false,
        });
    }

    let leg_sess = Arc::new(StaticLegSession {
        executor: format!("{BOTVM_EXECUTOR:#x}"),
        legs,
    });
    let tpl_cache = Arc::new(CycleTemplateCache::new(64));
    let mut compiler = BackrunRouteCompiler::new(
        format!("{BOTVM_EXECUTOR:#x}"),
        format!("{BOTVM_OWNER:#x}"),
        None,
        true,
        leg_sess,
        tpl_cache,
    );
    for d in descs {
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

    let now_ms = clock.now_unix_ms();
    let exp_ms = now_ms + 3_000;
    let frame = StreamFrameSnapshot {
        stream_name: "titan-eu".to_string(),
        ws_url: "wss://example.invalid".to_string(),
        connection_epoch: 1,
        seq: 7297,
        target_block: Some(target_block),
        target_slot: Some(907_297),
        fee_recipient: None,
        has_trusted_metadata: true,
        received_at_ms: now_ms as f64,
        earliest_expires_at_ms: exp_ms as f64,
        active_venue_count: 3,
        venues: vec![
            StreamVenueSnapshot {
                venue_key: "venue:goliath".to_string(),
                quote_address: Some(format!("{pool_goliath:#x}")),
                maker: Some("Goliath".to_string()),
                priced_addresses: vec![format!("{pool_goliath:#x}")],
                state_diff_addresses: Vec::new(),
                state_diff: BTreeMap::new(),
                input_digest: "d-gol".to_string(),
                updated_at_ms: now_ms as f64,
                expires_at_ms: exp_ms as f64,
            },
            StreamVenueSnapshot {
                venue_key: "venue:elzorro".to_string(),
                quote_address: Some(format!("{pool_elzorro:#x}")),
                maker: Some("ElZorro".to_string()),
                priced_addresses: vec![format!("{pool_elzorro:#x}")],
                state_diff_addresses: Vec::new(),
                state_diff: BTreeMap::new(),
                input_digest: "d-elz".to_string(),
                updated_at_ms: now_ms as f64,
                expires_at_ms: exp_ms as f64,
            },
            StreamVenueSnapshot {
                venue_key: "venue:wilbrr".to_string(),
                quote_address: Some(format!("{pool_wilbrr:#x}")),
                maker: Some("Wilbrr".to_string()),
                priced_addresses: vec![format!("{pool_wilbrr:#x}")],
                state_diff_addresses: Vec::new(),
                state_diff: BTreeMap::new(),
                input_digest: "d-wil".to_string(),
                updated_at_ms: now_ms as f64,
                expires_at_ms: exp_ms as f64,
            },
        ],
        priced_addresses: vec![
            format!("{pool_goliath:#x}"),
            format!("{pool_elzorro:#x}"),
            format!("{pool_wilbrr:#x}"),
        ],
        state_diff_addresses: Vec::new(),
        withdrawn_addresses: Vec::new(),
        conflicting_addresses: Vec::new(),
        merged_state_diff: BTreeMap::new(),
        state_diff_digest: format!("{:#x}", keccak256("cut3-7297")),
        slot_count: 3,
        venue_input_digests: None,
    };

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

    let mut venue_keys_by_edge: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    venue_keys_by_edge.insert(
        "goliath_usdc_weth".into(),
        BTreeSet::from(["venue:goliath".to_string()]),
    );
    venue_keys_by_edge.insert(
        "elzorro_usdc_weth".into(),
        BTreeSet::from(["venue:elzorro".to_string()]),
    );
    venue_keys_by_edge.insert(
        "wilbrr_weth_usdt".into(),
        BTreeSet::from(["venue:wilbrr".to_string()]),
    );
    venue_keys_by_edge.insert(
        "goliath_usdt_weth".into(),
        BTreeSet::from(["venue:goliath".to_string()]),
    );

    let active_quotes = vec![
        EdgeQuote::new(
            "goliath_usdc_weth",
            one_eth,
            U256::from(1_080_000_000_000_000_000u128),
        ),
        EdgeQuote::new(
            "elzorro_usdc_weth",
            one_eth,
            U256::from(1_050_000_000_000_000_000u128),
        ),
        EdgeQuote::new(
            "wilbrr_weth_usdt",
            one_eth,
            U256::from(1_030_000_000_000_000_000u128),
        ),
        EdgeQuote::new(
            "goliath_usdt_weth",
            one_eth,
            U256::from(1_030_000_000_000_000_000u128),
        ),
    ];
    let priced_edge_ids: BTreeSet<String> = venue_keys_by_edge.keys().cloned().collect();
    let r2_bundle = FrameR2QuoteBundle {
        active_quotes,
        ownership: FrameEdgeOwnership {
            venue_keys_by_edge,
            priced_edge_ids: priced_edge_ids.clone(),
            diff_only_edge_ids: Vec::new(),
            ever_priced_edge_ids: priced_edge_ids,
            suppressed_ever_priced_diff_edge_ids: BTreeSet::new(),
        },
        r2_probed_count: 4,
        ..FrameR2QuoteBundle::default()
    };

    let evaluator = UnifiedOpportunityEvaluator::new(
        UnifiedEvaluatorConfig {
            chain_id: 1,
            executor_address: BOTVM_EXECUTOR,
            owner_address: BOTVM_OWNER,
            weth_address: WETH_ADDRESS,
            funding_tokens: vec![WETH_ADDRESS],
            max_hops: 3,
            source_profiles: SourceExecutionProfileTable::default().with_uniform_max_hops(3),
            multi_cycle_packing_enabled: true,
            enable_whale_extrapolation: false,
            require_trusted_metadata_for_wave: false,
            verify_final_sweep_on_revm: false,
            state_stream_max_maker_slots: 3,
            scale_down_config: ScaleDownLadderConfig {
                enabled: false,
                ..ScaleDownLadderConfig::default()
            },
            blackbox_chunk_config: BlackBoxChunkConfig::default(),
            ..UnifiedEvaluatorConfig::default()
        },
        Arc::clone(&revm),
        Some(Arc::clone(&compiler)),
        None,
        None,
    )
    .with_address_index(addr_index)
    .with_r2_quote_provider(Arc::new(FixedR2Provider { bundle: r2_bundle }));

    let sink = RecordingWaveSink::new(900);
    let telemetry = NoopTestTelemetry::new("cut3_slots");
    let ctx = OpportunityEvalContext {
        entry_mode: EntryMode::Live,
        clock: &clock,
        r2_overlay: &r2_overlay,
        wave_sink: &sink,
        telemetry: &telemetry,
        admission_pre_verified: true,
        admission_wait_us: 0,
        tier_yield_count: 0,
    };
    let task = OpportunityTask {
        task_id: 30_001,
        source: OpportunitySource::StateStream,
        stream_name: "titan-eu".into(),
        tier: HotPoolTier::HighPriority,
        block_snapshot: Arc::clone(&snapshot),
        state_diff_overlay: None,
        r2_targets: Vec::new(),
        seed_edge_ids: Vec::new(),
        victim_context: Some(OrderflowPayload::StateStream(Box::new(frame))),
        channel_hint: None,
        target_block: Some(target_block),
        received_at_ms: now_ms,
        cancel_token: Arc::new(AtomicBool::new(false)),
    };

    let (outcome, rec) = evaluator.evaluate_opportunity_task_detailed(&task, &ctx)?;
    assert!(rec.profitable, "StateStream frame must be profitable");
    assert_eq!(
        outcome.waves_submitted, 3,
        "MUST emit 3 independent same-nonce slots (slot0 pure Goliath + slot1 pure ElZorro + slot2 chunked Wilbrr|Goliath); got {outcome:?}"
    );

    let waves = sink.snapshot();
    assert_eq!(waves.len(), 3);
    assert!(
        waves.iter().all(|w| w.assigned_nonce == 900),
        "all 3 independent slots MUST share the exact same EOA nonce"
    );
    let slot0 = waves
        .iter()
        .find(|w| w.candidate.logical_replacement_uuid == format!("state-stream:titan-eu:{target_block}"))
        .ok_or_else(|| "missing slot0 wave".to_string())?;
    let slot1 = waves
        .iter()
        .find(|w| w.candidate.logical_replacement_uuid == format!("state-stream:titan-eu:slot1:{target_block}"))
        .ok_or_else(|| "missing slot1 wave".to_string())?;
    let slot2 = waves
        .iter()
        .find(|w| w.candidate.logical_replacement_uuid == format!("state-stream:titan-eu:slot2:{target_block}"))
        .ok_or_else(|| "missing slot2 wave".to_string())?;

    assert!(
        slot0.candidate.edge_ids.iter().any(|e| e == "goliath_usdc_weth"),
        "slot0 must hold pure Goliath; got {:?}",
        slot0.candidate.edge_ids
    );
    assert!(
        slot1.candidate.edge_ids.iter().any(|e| e == "elzorro_usdc_weth"),
        "slot1 must hold disjoint pure ElZorro; got {:?}",
        slot1.candidate.edge_ids
    );
    assert!(
        slot2.candidate.edge_ids.iter().any(|e| e == "wilbrr_weth_usdt")
            && slot2.candidate.edge_ids.iter().any(|e| e == "goliath_usdt_weth"),
        "slot2 must hold cross-maker Wilbrr + Goliath; got {:?}",
        slot2.candidate.edge_ids
    );
    assert!(
        slot2.sub_ctx.chunk_count.is_some_and(|n| n >= 2),
        "Top-K chunk probe must upgrade cross-maker slot2 candidate (got {:?})",
        slot2.sub_ctx.chunk_count
    );
    assert!(
        slot2.candidate.net_profit_wei > slot0.candidate.net_profit_wei,
        "slot2 must strictly beat slot0 net profit (slot2={}, slot0={})",
        slot2.candidate.net_profit_wei,
        slot0.candidate.net_profit_wei
    );
    Ok(())
}

// ============================================================================
// Test 4 (Cut 4): Cold-token on-demand ERC-20 balance slot discovery
// ============================================================================

#[test]
fn r001_cut4_victim_r2_cold_token_slot_discovery() -> Result<(), String> {
    let _hot_guard = TEST_SERIAL_LOCK.blocking_lock();
    let block_number = 26_747_435u64;
    let bh = b256!("5200000000000000000000000000000000000000000000000000000026747435");
    let cold_token = address!("e053312600000000000000000000000000002310");
    let expected_slot = mapping_slot_u256(BOTVM_EXECUTOR, 7);

    let revm = Arc::new(RevmCoreInner::new_memory_only_inproc(hot_pool_threads())?);
    let cold_erc20_code = build_mock_erc20_balance_of_code(7);
    seed_memory_revm(
        &revm,
        block_number,
        bh,
        &[
            (
                cold_token,
                1,
                U256::ZERO,
                Some(&cold_erc20_code),
                vec![(expected_slot, U256::from(42u64))],
            ),
            (
                BOTVM_OWNER,
                1,
                U256::from(20_000_000_000_000_000_000u128),
                None,
                Vec::new(),
            ),
        ],
    )?;

    let target_env = WireTargetEnv {
        number: block_number + 1,
        timestamp: 1_799_020_000,
        gas_limit: 36_000_000,
        base_fee_per_gas: 1_000_000_000,
        fee_recipient: BOTVM_OWNER,
        prevrandao: Some(B256::ZERO),
        excess_blob_gas: 0,
    };
    let discovered = discover_erc20_balance_slot(
        revm.as_ref(),
        1,
        bh,
        &target_env,
        &[],
        BOTVM_OWNER,
        cold_token,
        BOTVM_EXECUTOR,
    );
    assert_eq!(
        discovered,
        Some((cold_token, expected_slot)),
        "cold ERC-20 balance slot at mapping slot 7 must be discovered cleanly via REVM"
    );
    Ok(())
}

// ============================================================================
// Test 5 (Cut 4): PublicMempool short queue (cap=32, TTL=2000ms, dedup) +
//                 unconditional recent_mempool_senders retention (cap=8192)
// ============================================================================

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn r001_cut4_public_mempool_short_queue_ttl_dedup_and_sender_retention() -> Result<(), String>
{
    let _hot_guard = TEST_SERIAL_LOCK.lock().await;
    assert_eq!(PUBLIC_MEMPOOL_SHORT_QUEUE_CAP, 32);
    assert_eq!(PUBLIC_MEMPOOL_SHORT_QUEUE_TTL_MS, 2_000);

    // Part A: Unconditional `observe_incoming_orderflow_event` retains > 1_024 (tested 2_500)
    // senders inside `recent_mempool_senders` (`cap = 8_192`) BEFORE any admission/drop!
    let revm = Arc::new(RevmCoreInner::new_memory_only_inproc(hot_pool_threads())?);
    let evaluator = UnifiedOpportunityEvaluator::new(
        UnifiedEvaluatorConfig::default(),
        Arc::clone(&revm),
        None,
        None,
        None,
    );
    for i in 1u64..=2_500 {
        let tx_hash = B256::from(U256::from(i).to_be_bytes::<32>());
        let mut sender_bytes = [0u8; 20];
        sender_bytes[12..20].copy_from_slice(&i.to_be_bytes());
        let sender = Address::from_slice(&sender_bytes);
        let ev = OrderflowEvent {
            stream_kind: OrderflowStreamKind::PublicMempool,
            stream_name: "public-mempool".into(),
            tier: HotPoolTier::BestEffortMempool,
            connection_epoch: 1,
            seq: i,
            target_block: Some(26_747_508),
            received_at_ms: 1_799_030_000_000,
            payload: OrderflowPayload::PublicMempool {
                tx_hash,
                from: sender,
                to: Some(USDC_ADDR),
                raw_tx: Bytes::new(),
            },
            cancel_token: Arc::new(AtomicBool::new(false)),
        };
        evaluator.observe_incoming_orderflow_event(&ev);
    }
    let first_hash = B256::from(U256::from(1u64).to_be_bytes::<32>());
    let mut first_sender_bytes = [0u8; 20];
    first_sender_bytes[12..20].copy_from_slice(&1u64.to_be_bytes());
    assert_eq!(
        evaluator.lookup_recent_mempool_sender(first_hash),
        Some(Address::from_slice(&first_sender_bytes)),
        "recent_mempool_senders cap=8192 must retain entry #1 after 2_500 observations (old cap 1024 evicted it)"
    );

    // Part B: Bounded FIFO short queue (`cap = 32`, `TTL = 2_000 ms` strictly via `VirtualClock`,
    // dedup by `victim_tx_hash`) drains automatically on Tier-1 idle gaps without starving Tier 1!
    let clock = Arc::new(VirtualClock::new(1_799_040_000_000));
    let topo = StaticTopology::build(1, "r001-cut4-q", B256::repeat_byte(0x44), Vec::new());
    let mk_snap = |bn: u64| {
        let mut h = [0u8; 32];
        h[24..32].copy_from_slice(&bn.to_be_bytes());
        let bh = B256::from(h);
        Arc::new(BlockSnapshot {
            execution_epoch: 1,
            graph_generation: 1,
            block_number: bn,
            block_hash: bh,
            parent_hash: B256::ZERO,
            timestamp_sec: 1_799_040_000,
            base_fee_per_gas_wei: 1_000_000_000,
            next_base_fee_wei: 1_000_000_000,
            gas_limit: 36_000_000,
            gas_used: 18_000_000,
            static_topology: Arc::clone(&topo),
            quote_overlay: Arc::new(QuoteOverlay {
                block_number: bn,
                block_hash: bh,
                ..QuoteOverlay::default()
            }),
        })
    };
    let init_snap = mk_snap(26_747_506);
    let snapshots = Arc::new(BlockSnapshotStore::new(Arc::clone(&init_snap)));
    let r2_overlay = Arc::new(R2OverlayCoordinator::new(Arc::clone(&snapshots)));

    struct ShortQueueProbeEval {
        ss_started: AtomicBool,
        release_ss: AtomicBool,
        ss_active: AtomicUsize,
        mempool_ran_while_ss_active: AtomicUsize,
        executed_hashes: Mutex<Vec<B256>>,
        observed_senders: Mutex<HashMap<B256, Address>>,
    }

    impl OpportunityEvaluator for ShortQueueProbeEval {
        fn observe_incoming_orderflow_event(&self, event: &OrderflowEvent) {
            if let OrderflowPayload::PublicMempool { tx_hash, from, .. } = &event.payload {
                if !tx_hash.is_zero() && !from.is_zero() {
                    self.observed_senders
                        .lock()
                        .unwrap_or_else(|p| p.into_inner())
                        .insert(*tx_hash, *from);
                }
            }
        }

        fn evaluate_opportunity_task(
            &self,
            task: &OpportunityTask,
            _ctx: &OpportunityEvalContext<'_>,
        ) -> Result<OpportunityEvalOutcome, String> {
            match task.source {
                OpportunitySource::StateStream => {
                    self.ss_active.fetch_add(1, Ordering::AcqRel);
                    self.ss_started.store(true, Ordering::Release);
                    let dl = Instant::now() + Duration::from_secs(3);
                    while !self.release_ss.load(Ordering::Acquire) && Instant::now() < dl {
                        std::thread::sleep(Duration::from_millis(1));
                    }
                    self.ss_active.fetch_sub(1, Ordering::AcqRel);
                }
                OpportunitySource::PublicMempool => {
                    if self.ss_active.load(Ordering::Acquire) > 0 {
                        self.mempool_ran_while_ss_active
                            .fetch_add(1, Ordering::AcqRel);
                    }
                    if let Some(OrderflowPayload::PublicMempool { tx_hash, .. }) =
                        task.victim_context.as_ref()
                    {
                        self.executed_hashes
                            .lock()
                            .unwrap_or_else(|p| p.into_inner())
                            .push(*tx_hash);
                    }
                }
                _ => {}
            }
            Ok(OpportunityEvalOutcome {
                evaluated: true,
                skipped_cancelled: false,
                waves_submitted: 0,
                reason: None,
            })
        }
    }

    let probe_eval = Arc::new(ShortQueueProbeEval {
        ss_started: AtomicBool::new(false),
        release_ss: AtomicBool::new(false),
        ss_active: AtomicUsize::new(0),
        mempool_ran_while_ss_active: AtomicUsize::new(0),
        executed_hashes: Mutex::new(Vec::new()),
        observed_senders: Mutex::new(HashMap::new()),
    });

    let (block_tx, block_rx) = mpsc::channel::<BlockEvent>(16);
    let (of_tx, of_rx) = mpsc::channel::<OrderflowEvent>(128);
    let clk_p = Arc::clone(&clock);
    let eval_p = Arc::clone(&probe_eval);

    let producer = tokio::spawn(async move {
        let mut h507 = [0u8; 32];
        h507[24..32].copy_from_slice(&26_747_507u64.to_be_bytes());
        let _ = block_tx
            .send(BlockEvent::NewHead {
                header: BlockHeaderSummary {
                    number: 26_747_507,
                    hash: B256::from(h507),
                    parent_hash: B256::ZERO,
                    timestamp_sec: 1_799_040_012,
                    base_fee_per_gas_wei: 1_000_000_000,
                    gas_limit: 36_000_000,
                    gas_used: 18_000_000,
                    slot: None,
                },
                source: BlockFeedSource::BeaconSse,
                execution_epoch: 1,
                received_at_ms: clk_p.now_unix_ms(),
            })
            .await;
        tokio::time::sleep(Duration::from_millis(10)).await;

        let now = clk_p.now_unix_ms();
        let _ = of_tx
            .send(OrderflowEvent {
                stream_kind: OrderflowStreamKind::StateStream,
                stream_name: "titan-eu".into(),
                tier: HotPoolTier::HighPriority,
                connection_epoch: 1,
                seq: 1,
                target_block: Some(26_747_508),
                received_at_ms: now,
                payload: OrderflowPayload::StateStream(Box::new(StreamFrameSnapshot {
                    stream_name: "titan-eu".into(),
                    ws_url: "wss://example.invalid".into(),
                    connection_epoch: 1,
                    seq: 1,
                    target_block: Some(26_747_508),
                    target_slot: Some(1),
                    fee_recipient: None,
                    has_trusted_metadata: true,
                    received_at_ms: now as f64,
                    earliest_expires_at_ms: (now + 3_000) as f64,
                    active_venue_count: 1,
                    venues: Vec::new(),
                    priced_addresses: Vec::new(),
                    state_diff_addresses: Vec::new(),
                    withdrawn_addresses: Vec::new(),
                    conflicting_addresses: Vec::new(),
                    merged_state_diff: BTreeMap::new(),
                    state_diff_digest: format!("{:#x}", B256::ZERO),
                    slot_count: 1,
                    venue_input_digests: None,
                })),
                cancel_token: Arc::new(AtomicBool::new(false)),
            })
            .await;
        let dl = Instant::now() + Duration::from_secs(2);
        while !eval_p.ss_started.load(Ordering::Acquire) && Instant::now() < dl {
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
        assert!(eval_p.ss_started.load(Ordering::Acquire));

        // Send 35 distinct + 2 duplicate `PublicMempool` txs while Tier-1 `StateStream` is active:
        // - All 35 senders MUST be observed immediately via `observe_incoming_orderflow_event`;
        // - Duplicates MUST be deduped;
        // - Bounded cap = 32 -> strictly 32 unique txs queued, overflow 3 shed cleanly!
        for i in 1u64..=35 {
            let h = B256::from(U256::from(i).to_be_bytes::<32>());
            let mut sb = [0u8; 20];
            sb[12..20].copy_from_slice(&i.to_be_bytes());
            let _ = of_tx
                .send(OrderflowEvent {
                    stream_kind: OrderflowStreamKind::PublicMempool,
                    stream_name: "public-mempool".into(),
                    tier: HotPoolTier::BestEffortMempool,
                    connection_epoch: 1,
                    seq: i,
                    target_block: Some(26_747_508),
                    received_at_ms: now,
                    payload: OrderflowPayload::PublicMempool {
                        tx_hash: h,
                        from: Address::from_slice(&sb),
                        to: Some(USDC_ADDR),
                        raw_tx: Bytes::from_static(&[0x02, 0xf8]),
                    },
                    cancel_token: Arc::new(AtomicBool::new(false)),
                })
                .await;
            if i <= 2 {
                // Send duplicate of tx #1 and #2 -> must deduplicate cleanly!
                let _ = of_tx
                    .send(OrderflowEvent {
                        stream_kind: OrderflowStreamKind::PublicMempool,
                        stream_name: "public-mempool".into(),
                        tier: HotPoolTier::BestEffortMempool,
                        connection_epoch: 1,
                        seq: 100 + i,
                        target_block: Some(26_747_508),
                        received_at_ms: now,
                        payload: OrderflowPayload::PublicMempool {
                            tx_hash: h,
                            from: Address::from_slice(&sb),
                            to: Some(USDC_ADDR),
                            raw_tx: Bytes::from_static(&[0x02, 0xf8]),
                        },
                        cancel_token: Arc::new(AtomicBool::new(false)),
                    })
                    .await;
            }
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
        assert_eq!(
            eval_p.mempool_ran_while_ss_active.load(Ordering::Acquire),
            0,
            "ZERO PublicMempool txs may execute while StateStream is active"
        );
        // Release Tier-1 StateStream -> all 32 queued unique PublicMempool txs drain automatically!
        eval_p.release_ss.store(true, Ordering::Release);
        let dl_drain = Instant::now() + Duration::from_secs(2);
        while eval_p
            .executed_hashes
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .len()
            < PUBLIC_MEMPOOL_SHORT_QUEUE_CAP
            && Instant::now() < dl_drain
        {
            tokio::time::sleep(Duration::from_millis(2)).await;
        }

        // Part C: Verify strict `TTL = 2_000 ms` expiry via `VirtualClock` (zero wall-clock sleep!).
        // Hold Tier-1 StateStream active again -> enqueue `h_expired` at `t0` -> advance
        // `VirtualClock` by `2_001 ms` -> enqueue `h_fresh` -> release Tier-1 -> `h_expired` MUST
        // expire and NEVER execute while `h_fresh` drains cleanly!
        eval_p.ss_started.store(false, Ordering::Release);
        eval_p.release_ss.store(false, Ordering::Release);
        let t_ttl_base = clk_p.now_unix_ms();
        let _ = of_tx
            .send(OrderflowEvent {
                stream_kind: OrderflowStreamKind::StateStream,
                stream_name: "titan-eu".into(),
                tier: HotPoolTier::HighPriority,
                connection_epoch: 1,
                seq: 2,
                target_block: Some(26_747_508),
                received_at_ms: t_ttl_base,
                payload: OrderflowPayload::StateStream(Box::new(StreamFrameSnapshot {
                    stream_name: "titan-eu".into(),
                    ws_url: "wss://example.invalid".into(),
                    connection_epoch: 1,
                    seq: 2,
                    target_block: Some(26_747_508),
                    target_slot: Some(2),
                    fee_recipient: None,
                    has_trusted_metadata: true,
                    received_at_ms: t_ttl_base as f64,
                    earliest_expires_at_ms: (t_ttl_base + 10_000) as f64,
                    active_venue_count: 1,
                    venues: Vec::new(),
                    priced_addresses: Vec::new(),
                    state_diff_addresses: Vec::new(),
                    withdrawn_addresses: Vec::new(),
                    conflicting_addresses: Vec::new(),
                    merged_state_diff: BTreeMap::new(),
                    state_diff_digest: format!("{:#x}", B256::repeat_byte(0x02)),
                    slot_count: 1,
                    venue_input_digests: None,
                })),
                cancel_token: Arc::new(AtomicBool::new(false)),
            })
            .await;
        let dl2 = Instant::now() + Duration::from_secs(2);
        while !eval_p.ss_started.load(Ordering::Acquire) && Instant::now() < dl2 {
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
        assert!(eval_p.ss_started.load(Ordering::Acquire));

        let h_expired = B256::from(U256::from(9_001u64).to_be_bytes::<32>());
        let h_fresh = B256::from(U256::from(9_002u64).to_be_bytes::<32>());
        let _ = of_tx
            .send(OrderflowEvent {
                stream_kind: OrderflowStreamKind::PublicMempool,
                stream_name: "public-mempool".into(),
                tier: HotPoolTier::BestEffortMempool,
                connection_epoch: 1,
                seq: 9_001,
                target_block: Some(26_747_508),
                received_at_ms: t_ttl_base,
                payload: OrderflowPayload::PublicMempool {
                    tx_hash: h_expired,
                    from: Address::repeat_byte(0xe1),
                    to: Some(USDC_ADDR),
                    raw_tx: Bytes::from_static(&[0x02, 0xf8]),
                },
                cancel_token: Arc::new(AtomicBool::new(false)),
            })
            .await;
        tokio::time::sleep(Duration::from_millis(15)).await;
        clk_p.advance_ms(PUBLIC_MEMPOOL_SHORT_QUEUE_TTL_MS + 1);
        let t_after_ttl = clk_p.now_unix_ms();
        let _ = of_tx
            .send(OrderflowEvent {
                stream_kind: OrderflowStreamKind::PublicMempool,
                stream_name: "public-mempool".into(),
                tier: HotPoolTier::BestEffortMempool,
                connection_epoch: 1,
                seq: 9_002,
                target_block: Some(26_747_508),
                received_at_ms: t_after_ttl,
                payload: OrderflowPayload::PublicMempool {
                    tx_hash: h_fresh,
                    from: Address::repeat_byte(0xe2),
                    to: Some(USDC_ADDR),
                    raw_tx: Bytes::from_static(&[0x02, 0xf8]),
                },
                cancel_token: Arc::new(AtomicBool::new(false)),
            })
            .await;
        tokio::time::sleep(Duration::from_millis(15)).await;
        eval_p.release_ss.store(true, Ordering::Release);
        let dl_drain2 = Instant::now() + Duration::from_secs(2);
        while !eval_p
            .executed_hashes
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .contains(&h_fresh)
            && Instant::now() < dl_drain2
        {
            tokio::time::sleep(Duration::from_millis(2)).await;
        }
        let _ = block_tx
            .send(BlockEvent::EndOfStream {
                reason: "r001_cut4_done".into(),
            })
            .await;
        drop(block_tx);
        drop(of_tx);
    });

    let mut core = SearcherCore {
        entry_mode: EntryMode::Live,
        safety_config: mk_test_safety_config(),
        clock: Arc::clone(&clock) as Arc<dyn RuntimeClock>,
        snapshots,
        r2_overlay,
        block_pricer: Box::new(ZeroCopyOverlayCarryPricer),
        block_feed: Box::new(ChannelBlockFeed {
            rx: block_rx,
            epoch: AtomicU64::new(0),
        }),
        orderflow_feed: Box::new(ChannelOrderflowFeed {
            rx: of_rx,
            stopped: AtomicBool::new(false),
        }),
        wave_sink: Arc::new(RecordingWaveSink::new(500)),
        telemetry: Arc::new(NoopTestTelemetry::new("cut4_q")),
    };
    let _summary = core
        .run_until_complete_with_shared_evaluator(Arc::clone(&probe_eval))
        .await?;
    producer.await.map_err(|e| format!("producer join: {e}"))?;

    assert_eq!(
        probe_eval
            .mempool_ran_while_ss_active
            .load(Ordering::Acquire),
        0,
        "PublicMempool MUST NEVER contend with active Tier 1"
    );
    let executed = probe_eval
        .executed_hashes
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .clone();
    let h_expired = B256::from(U256::from(9_001u64).to_be_bytes::<32>());
    let h_fresh = B256::from(U256::from(9_002u64).to_be_bytes::<32>());
    assert!(
        !executed.contains(&h_expired),
        "PublicMempool tx aged > 2_000ms on VirtualClock MUST expire and NOT execute"
    );
    assert!(
        executed.contains(&h_fresh),
        "fresh PublicMempool tx after VirtualClock advance MUST drain on Tier-1 idle gap"
    );
    assert_eq!(
        executed.len(),
        PUBLIC_MEMPOOL_SHORT_QUEUE_CAP + 1,
        "32 unique Part-B txs + 1 fresh Part-C tx must execute (with h_expired dropped by TTL)"
    );
    let unique_executed: BTreeSet<B256> = executed.iter().copied().collect();
    assert_eq!(
        unique_executed.len(),
        PUBLIC_MEMPOOL_SHORT_QUEUE_CAP + 1,
        "duplicate victim_tx_hash must be deduplicated"
    );
    assert_eq!(
        probe_eval
            .observed_senders
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .len(),
        37,
        "ALL 37 incoming PublicMempool senders (35 Part-B + 2 Part-C, including overflow-shed & TTL-expired txs) MUST be observed BEFORE admission/shedding!"
    );
    Ok(())
}
