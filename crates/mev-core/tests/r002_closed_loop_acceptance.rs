//! `RSI r002` Closed-Loop Acceptance Suite (`r002_closed_loop_acceptance.rs`).
//!
//! End-to-end public-API verification across active Round 2 domains (M1–M5; deferred `FIX-R2-4b`
//! intentionally excluded per #1381 ruling):
//! 1. `FIX-R2-1 (RC-1 + RC-3)`: Pair-scoped `u64` `maker_mask` (`MAKER_MASK_OVERFLOW_BIT`),
//!    same-pair `0x16` multi-cycle packing (zero cross-pair mixing on multi-pair routers like
//!    Goliath `P01`/`P02`), and 3-slot (`slot0`/`slot1`/`slot2`) pure `(vk, pair)` utilization
//!    (`P10` Stelaxis / Metric).
//! 2. `FIX-R2-1 (RC-2a + RC-2b)`: Zero-hardcode per-`(target_block, stream_name)` non-stream-block
//!    cohort guard + exact R2-witnessed `SLOAD` slot tracking (`witnessed_slots_by_edge`) over a
//!    56-slot shared oracle contract (`0xe8447019` / `0xda7afeed`).
//! 3. `FIX-R2-2 (BUG-3)`: End-to-end `MevShare` evaluation (`V09` `26750884:221`) emitting strictly
//!    a single top-level `hint_hash` in `SubmissionContext.victim_tx_hashes` (never inner
//!    `txs[*].hash`).
//! 4. `FIX-R2-3 (BUG-1)`: Full `SearcherCore` + `UnifiedOpportunityEvaluator` closed loop proving an
//!    `850ms` cutover-buffered `MevBlocker` victim (`V01` `26750915:143`) survives FIFO queueing and
//!    evaluation budgets while a `4_500ms`-old stale victim fails closed (`quote_expired`).
//! 5. `FIX-R2-4a (P07)`: `0x16 TRY_SUBSCRIPT` per-child `0x15` net-profit floor
//!    (`floor(0.85 * estimated_inner_gas) * next_base_fee`) embedded by `disjoint_cycle_packer` and
//!    `SettlementAndPacker` in emitted `WaveCandidate.calldata`.
//! 6. `FIX-R2-4c (RC-5) + FIX-R2-4d (BUG-4)`: NPBT `StateStream` frames skip Pass-2 black-box
//!    chunking (`0` chunk probes), and `build_backrun_route_compiler_from_ready` registers
//!    Morpho-first on dual assets + Balancer V2 on Balancer-only assets.

#![forbid(unsafe_code)]

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use alloy_primitives::{address, b256, keccak256, Address, B256, U256};
use mev_botvm::constants::{ADDR_BALANCER_VAULT, ADDR_MORPHO};
use mev_botvm::runtime_amount_program::RuntimeAmountProgram;
use mev_botvm::{
    BackrunRouteCompiler, CompiledExecutionLeg, CycleTemplateCache, ExecutionLegSession,
    FundingChoice, RouteEdgeDescriptor,
};
use mev_contracts::{
    BlockEvent, BlockFeed, BlockFeedSource, BlockHeaderSummary, BlockSnapshot, BlockSnapshotStore,
    BlockTimingRecord, BoxFuture, EdgeQuoteEntry, EntryMode, FrameEdgeOwnership, HotPoolTier,
    LiveSafetyConfig, OpportunitySource, OpportunityTask, OrderflowEvent, OrderflowFeed,
    OrderflowPayload, OrderflowStreamKind, ProbeProtocol, PropAmmR2ProbeSpec,
    QuoteDependencyCheckRequest, QuoteDependencyCheckResult, QuoteOverlay, RevokeOrReplaceOutcome,
    RevokeOrReplaceRequest, RunDirContract, RuntimeClock, ShutdownPhase, SignedWavePayload,
    SourceExecutionProfileTable, SqlTraceEventRow, StaticEdgeRecord, StaticTopology,
    StreamFrameSnapshot, StreamVenueSnapshot, SubmissionContext, TelemetryAndJournal,
    TokenMarkRate, VirtualClock, WaveCandidate, WaveChannelKind, WaveDisposition,
    WaveDispositionKind, WaveSink,
};
use mev_core::evaluator::{
    build_backrun_route_compiler_from_ready, weth_balance_slot, FrameR2QuoteBundle,
    FrameR2QuoteProvider, UnifiedEvaluatorConfig, UnifiedOpportunityEvaluator,
    VictimR1Provenance, VictimTxR1Outcome, VictimTxR1Request, VictimTxR1Simulator,
    VICTIM_ORDERFLOW_MAX_AGE_MS as EVALUATOR_VICTIM_MAX_AGE_MS,
};
use mev_core::r2_overlay::{
    CommitSnapshotMeta, CommittedBlockBundle, ProbeCommitPolicy, R2OverlayCoordinator,
    StateStreamAddressIndex,
};
use mev_core::ready::{
    ActivationDocument, LoadedReadyRuntime, ReadyEdgeMeta, ReadyFundingAsset, ReadyTopologyBundle,
    SelectorFamilyCatalog, WETH_ADDRESS,
};
use mev_core::searcher_core::{
    BlockHeadPricer, HeadPricingRequest, HeadPricingResult, OpportunityEvalContext, SearcherCore,
    ZeroCopyOverlayCarryPricer, VICTIM_ORDERFLOW_MAX_AGE_MS as SEARCHER_VICTIM_MAX_AGE_MS,
};
use mev_core::settlement::coinbase_bribe::{
    build_raw_execute_calldata_hex, decode_botvm_execute_script,
    unwrap_top_level_profit_delta_guard, WethSweepEncodingMode, BOTVM_DYNAMIC_WETH_SWEEP_OPCODE,
    WETH_ADDRESS_HEX,
};
use mev_core::settlement::disjoint_cycle_packer::{
    build_packed_multi_cycle_payload, build_packed_multi_cycle_payload_with_base_fee,
    PackableCycleCandidate, BOTVM_TRY_SUBSCRIPT_OPCODE, CHILD_0X15_WARM_GAS_FLOOR_PCT,
};
use mev_core::settlement::{
    ScaleDownLadderConfig, SettlementAndPacker, SettlementCandidateInput, SettlementConfig,
    SettlementExecutionContext, WaveDependencyVersions, WaveSettlementWinnerKind,
};
use mev_core::sizing::BlackBoxChunkConfig;
use mev_core::touch::bindings::{EdgeTouchBindingsHeader, EdgeTouchBindingsTable};
use mev_core::touch::log_scopes::{CompiledPoolLogScopes, ProductionTouchedScopes};
use mev_core::touch::refresh_index::{ScopedPoolLegDispatcher, TouchIndex};
use mev_graph_enum::econ_rules::{
    EdgeQuote, MakerBucketSeatConfig, MAKER_MASK_OVERFLOW_BIT,
};
use mev_graph_enum::{
    UnifiedEnumCycle, UnifiedEnumTable, UnifiedSeatSelectionRequest, UnifiedSeatSelector,
};
use mev_revm::exec_facts::CanonicalStateDiff;
use mev_revm::revm_core::hot_pool_threads;
use mev_revm::revm_types::WireTargetEnv;
use mev_revm::state_db::{decode_compact_bytecode, encode_compact_bytecode, RethAccount};
use mev_revm::RevmCoreInner;
use mev_selector_vm::definition::SelectorNativeCatalog;
use num_bigint::{BigInt, BigUint};
use tokio::sync::mpsc;

const BOTVM_EXECUTOR: Address = address!("c02fc3e648d963f146f60bceb3c5a5488eb333e9");
const BOTVM_OWNER: Address = address!("b8578b6de173c8554ff0390db5a7effa567dda3c");
const USDC_ADDR: Address = address!("a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48");
const USDT_ADDR: Address = address!("dac17f958d2ee523a2206206994597c13d831ec7");
const WBTC_ADDR: Address = address!("2260fac5e5542a773aa44fbcfedf7c193bc2c599");

static TEST_SERIAL_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

type MemoryAccountSeed<'a> = (Address, u64, U256, Option<&'a [u8]>, Vec<(U256, U256)>);

fn resolve_selector_native_dir() -> PathBuf {
    let repo_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .join("listener/src/searcher/venues/selector-native");
    if repo_dir.is_dir() {
        return repo_dir;
    }
    PathBuf::from("/opt/mev-cloud/work/releases/c15.3-100b-single-titan/venues/selector-native")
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
    code.extend_from_slice(&[0x80, 0x54, 0x60, 0x00, 0x35, 0x01, 0x90, 0x55, 0x00]);
    code
}

/// Integral mock BotVM executor scanning `CALLDATA` for `0xde 0xad 0xbe <tag>` and summing
/// each distinct tag's `SLOAD(tag)` profit once per transaction (supporting `0x16` multi-cycle
/// packing across distinct tags while keeping each cycle integral).
fn build_integral_tag_executor_code(weth: Address) -> Vec<u8> {
    let mut code = Vec::with_capacity(180);
    code.extend_from_slice(&[
        0x60, 0x00, 0x60, 0x00, 0x52, // MSTORE(0x00, 0) total_delta
        0x60, 0x00, 0x60, 0x20, 0x52, // MSTORE(0x20, 0) found_flag
        0x60, 0x00, 0x60, 0x60, 0x52, // MSTORE(0x60, 0) seen_mask
        0x60, 0x00, // i = 0
    ]);
    let loop_pc = code.len() as u16;
    code.push(0x5b);
    code.extend_from_slice(&[0x80, 0x60, 0x04, 0x01, 0x36, 0x10]);
    let j_done = code.len();
    code.extend_from_slice(&[0x61, 0x00, 0x00, 0x57]);

    code.extend_from_slice(&[
        0x80, 0x35, 0x60, 0xe0, 0x1c, 0x80, 0x60, 0x08, 0x1c, 0x62, 0xde, 0xad, 0xbe, 0x14, 0x15,
    ]);
    let j_next = code.len();
    code.extend_from_slice(&[0x61, 0x00, 0x00, 0x57]);

    code.extend_from_slice(&[0x60, 0xff, 0x16, 0x60, 0x01, 0x81, 0x1b, 0x80, 0x60, 0x60, 0x51, 0x16]);
    let j_dup = code.len();
    code.extend_from_slice(&[0x61, 0x00, 0x00, 0x57]);

    code.extend_from_slice(&[0x60, 0x60, 0x51, 0x17, 0x60, 0x60, 0x52, 0x54, 0x80, 0x15]);
    let j_rev_zero = code.len();
    code.extend_from_slice(&[0x61, 0x00, 0x00, 0x57]);

    code.extend_from_slice(&[
        0x60, 0x00, 0x51, 0x01, 0x60, 0x00, 0x52, 0x60, 0x01, 0x60, 0x20, 0x52, 0x60, 0x04, 0x01,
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

/// Builds EVM runtime bytecode returning a valid single-leg `StartupPrefixBatchProbe` ABI reply
/// yielding `out_eth` for `one_eth` input (used by victim backrun R2 probes).
fn build_mock_batch_probe_code(one_eth: U256, out_eth: U256) -> Vec<u8> {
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

    let mut code = Vec::with_capacity(600);
    for (idx, chunk) in probe_ret.as_chunks::<32>().0.iter().enumerate() {
        code.push(0x7f); // PUSH32
        code.extend_from_slice(chunk);
        code.push(0x61); // PUSH2
        code.extend_from_slice(&((idx * 32) as u16).to_be_bytes());
        code.push(0x52); // MSTORE
    }
    code.extend_from_slice(&[0x61, 0x01, 0xc0, 0x60, 0x00, 0xf3]); // RETURN(0, 448)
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

struct FixedVictimSim {
    outcome: VictimTxR1Outcome,
}

impl VictimTxR1Simulator for FixedVictimSim {
    fn simulate_victim_r1(&self, _req: &VictimTxR1Request<'_>) -> Result<VictimTxR1Outcome, String> {
        Ok(self.outcome.clone())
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
        let now_ms = clock.now_unix_ms();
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
            submission_id: Some(format!("r002-{}-{}", candidate.seq, candidate.revision)),
            signed_tx_hash: Some(keccak256(candidate.calldata.as_ref())),
            first_wave_ready_at_ms: Some(now_ms),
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
            contract: RunDirContract::from_run_dir(format!("/tmp/r002-accept-{tag}")),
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
    fn record_wave_disposition(&self, _disp: &WaveDisposition) -> Result<(), String> {
        Ok(())
    }
    fn record_trace_event(&self, _row: &SqlTraceEventRow) -> Result<(), String> {
        Ok(())
    }
    fn execute_ordered_shutdown(&self, _had_gap: bool) -> Result<Vec<ShutdownPhase>, String> {
        Ok(ShutdownPhase::ORDERED_SEQUENCE.to_vec())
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
        authorized_run_dir: "/tmp/r002-accept".to_string(),
        protected_addresses: Vec::new(),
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
            OrderflowStreamKind::MevBlocker,
            OrderflowStreamKind::MevShare,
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

fn mk_static_edge(
    eid: &str,
    pool: Address,
    tin: Address,
    tout: Address,
    standby: bool,
) -> StaticEdgeRecord {
    let key = format!("{pool:#x}:{tin:#x}:{tout:#x}");
    StaticEdgeRecord {
        edge_id: eid.to_string(),
        pool_address: pool,
        instance_key: key.clone(),
        token_in: tin,
        token_out: tout,
        state_resource_key: key.clone(),
        conflict_resources: vec![key],
        is_standby: standby,
        is_protocol: false,
        conversion: true,
        leaves_standing_position: false,
        slot_kind: "swap".into(),
        protocol_action: None,
        edge_kind: "swap".into(),
    }
}

// ============================================================================
// Test 1: FIX-R2-1 (RC-1 + RC-3) — Pair-scoped u64 maker_mask, same-pair 0x16
//         packing (zero cross-pair mixing), and 3-slot pure utilization
// ============================================================================

#[test]
fn r002_accept_rc1_rc3_pair_scoped_0x16_packing_and_three_slot_isolation() -> Result<(), String> {
    let _hot_guard = TEST_SERIAL_LOCK.blocking_lock();

    // 1. Verify M1 `u64` `MakerBucketSeatConfig` + `MAKER_MASK_OVERFLOW_BIT` across > 32 pairs!
    assert_eq!(MAKER_MASK_OVERFLOW_BIT, 1u64 << 63);
    {
        let one_eth = U256::from(1_000_000_000_000_000_000u128);
        let p_b40 = address!("1010000000000000000000000000000000000040");
        let p_ov = address!("1010000000000000000000000000000000000063");
        let p_pub1 = address!("1010000000000000000000000000000000000001");
        let p_pub2 = address!("1010000000000000000000000000000000000002");

        let bh_m1 = B256::repeat_byte(0x40);
        let m1_topo = StaticTopology::build(
            1,
            "r002-m1-u64-mask",
            bh_m1,
            vec![
                mk_static_edge("e_pub1", p_pub1, WETH_ADDRESS, USDC_ADDR, false),
                mk_static_edge("e_pub2", p_pub2, WETH_ADDRESS, USDC_ADDR, false),
                mk_static_edge("e_b40", p_b40, USDC_ADDR, WETH_ADDRESS, false),
                mk_static_edge("e_ov", p_ov, USDC_ADDR, WETH_ADDRESS, false),
            ],
        );
        let mut m1_ov = QuoteOverlay {
            block_number: 26_750_893,
            block_hash: bh_m1,
            ..QuoteOverlay::default()
        };
        m1_ov.quotes.insert(
            "e_pub1".to_string(),
            EdgeQuoteEntry {
                amount_in_raw: one_eth,
                amount_out_raw: one_eth,
            },
        );
        m1_ov.quotes.insert(
            "e_pub2".to_string(),
            EdgeQuoteEntry {
                amount_in_raw: one_eth,
                amount_out_raw: one_eth,
            },
        );
        m1_ov
            .token_to_weth_ratios
            .insert(WETH_ADDRESS, TokenMarkRate::one());
        m1_ov
            .token_to_weth_ratios
            .insert(USDC_ADDR, TokenMarkRate::one());
        let m1_snap = BlockSnapshot {
            execution_epoch: 1,
            graph_generation: 1,
            block_number: 26_750_893,
            block_hash: bh_m1,
            parent_hash: B256::ZERO,
            timestamp_sec: 1_799_100_000,
            base_fee_per_gas_wei: 1_000_000_000,
            next_base_fee_wei: 1_000_000_000,
            gas_limit: 36_000_000,
            gas_used: 18_000_000,
            static_topology: m1_topo,
            quote_overlay: Arc::new(m1_ov),
        };
        let table = UnifiedEnumTable::from_block_snapshot(&m1_snap, WETH_ADDRESS, false)?;

        let mut active_quotes = HashMap::new();
        active_quotes.insert(
            "e_b40".to_string(),
            (one_eth, U256::from(1_030_000_000_000_000_000u128)),
        );
        active_quotes.insert(
            "e_ov".to_string(),
            (one_eth, U256::from(1_060_000_000_000_000_000u128)),
        );
        let mut edge_maker_mask: HashMap<String, u64> = HashMap::new();
        edge_maker_mask.insert("e_b40".to_string(), 1u64 << 40);
        edge_maker_mask.insert("e_ov".to_string(), MAKER_MASK_OVERFLOW_BIT);

        let cycles = vec![
            UnifiedEnumCycle {
                edge_slots: vec![0, 2],
                edge_ids: vec!["e_pub1".to_string(), "e_b40".to_string()],
                spread_num: BigUint::from(103u32),
                spread_den: BigUint::from(100u32),
                spread_bps: 300.0,
                hops: 2,
            },
            UnifiedEnumCycle {
                edge_slots: vec![1, 2],
                edge_ids: vec!["e_pub2".to_string(), "e_b40".to_string()],
                spread_num: BigUint::from(102u32),
                spread_den: BigUint::from(100u32),
                spread_bps: 200.0,
                hops: 2,
            },
            UnifiedEnumCycle {
                edge_slots: vec![0, 3],
                edge_ids: vec!["e_pub1".to_string(), "e_ov".to_string()],
                spread_num: BigUint::from(106u32),
                spread_den: BigUint::from(100u32),
                spread_bps: 600.0,
                hops: 2,
            },
        ];
        let mut rel_bps = vec![5_000u16; 64];
        rel_bps[40] = 9_500;
        let maker_cfg = MakerBucketSeatConfig {
            edge_maker_mask: &edge_maker_mask,
            maker_reliability_bps: &rel_bps,
        };
        let empty_extra = BTreeMap::new();
        let empty_dis = BTreeSet::new();
        let empty_hs = HashSet::new();
        let req = UnifiedSeatSelectionRequest {
            cycles: &cycles,
            index: table.topology_index(),
            active_quotes: &active_quotes,
            base_quotes: table.base_quotes(),
            token_marks: table.base_marks(),
            extra_marks: &empty_extra,
            weth_address: WETH_ADDRESS,
            disabled_edge_ids: &empty_dis,
            rejected_pool_instance_keys: &empty_hs,
            touched_instance_keys: &empty_hs,
            incumbent_route_edge_ids: None,
            max_cycles: 28,
            distinct_scan_cap: 112,
            multi_cycle_packing_enabled: true,
            requested_fine_top_k: None,
            use_two_sided_capacity: false,
        };
        let sel = UnifiedSeatSelector::select_with_maker_buckets(&req, Some(&maker_cfg));
        assert!(
            sel.finalized.selected_seats.len() >= 2,
            "u64 maker_mask with bit 40 + overflow bit 63 must select seats cleanly"
        );
    }

    // 2. End-to-end evaluator proof:
    //    - `Goliath:WETH/USDC` has 2 disjoint public pools (`pub_usdc_a` 20 mE + `pub_usdc_b` 15 mE)
    //      -> MUST pack together in `slot0` `0x16` (`35 mE` gross) and NEVER mix `Goliath:WETH/USDT`!
    //    - `Goliath:WETH/USDT` (18 mE) -> MUST emit cleanly into `slot1`!
    //    - `Stelaxis:WETH/WBTC` (12 mE) -> MUST emit cleanly into `slot2` (`RC-3` Track 2B)!
    let clock = VirtualClock::new(1_799_100_000_000);
    let block_number = 26_750_893u64;
    let target_block = block_number + 1;
    let bh = b256!("2002010000000000000000000000000000000000000000000000000026750894");

    let pool_pub_usdc_a = address!("2002010000000000000000000000000000000011");
    let pool_pub_usdc_b = address!("2002010000000000000000000000000000000012");
    let pool_pub_usdt = address!("2002010000000000000000000000000000000013");
    let pool_pub_wbtc = address!("2002010000000000000000000000000000000014");
    let pool_goliath = address!("2002010000000000000000000000000000004367");
    let pool_stelaxis = address!("200201000000000000000000000000000000da7a");

    let one_eth = U256::from(1_000_000_000_000_000_000u128);
    let p_gol_usdc_a = U256::from(20_000_000_000_000_000u128);
    let p_gol_usdc_b = U256::from(15_000_000_000_000_000u128);
    let p_gol_usdt = U256::from(18_000_000_000_000_000u128);
    let p_stelaxis = U256::from(12_000_000_000_000_000u128);

    let edges = vec![
        mk_static_edge("pub_usdc_a", pool_pub_usdc_a, WETH_ADDRESS, USDC_ADDR, false),
        mk_static_edge("pub_usdc_b", pool_pub_usdc_b, WETH_ADDRESS, USDC_ADDR, false),
        mk_static_edge("pub_usdt", pool_pub_usdt, WETH_ADDRESS, USDT_ADDR, false),
        mk_static_edge("pub_wbtc", pool_pub_wbtc, WETH_ADDRESS, WBTC_ADDR, false),
        mk_static_edge("goliath_usdc_weth", pool_goliath, USDC_ADDR, WETH_ADDRESS, true),
        mk_static_edge("goliath_usdt_weth", pool_goliath, USDT_ADDR, WETH_ADDRESS, true),
        mk_static_edge("stelaxis_wbtc_weth", pool_stelaxis, WBTC_ADDR, WETH_ADDRESS, true),
    ];
    let topo = StaticTopology::build(1, "r002-rc1-rc3", B256::repeat_byte(0x13), edges.clone());
    let mut overlay = QuoteOverlay {
        block_number,
        block_hash: bh,
        ..QuoteOverlay::default()
    };
    for eid in ["pub_usdc_a", "pub_usdc_b", "pub_usdt", "pub_wbtc"] {
        overlay.quotes.insert(
            eid.into(),
            EdgeQuoteEntry {
                amount_in_raw: one_eth,
                amount_out_raw: one_eth,
            },
        );
    }
    for tok in [WETH_ADDRESS, USDC_ADDR, USDT_ADDR, WBTC_ADDR] {
        overlay.token_to_weth_ratios.insert(tok, TokenMarkRate::one());
    }
    let snapshot = Arc::new(BlockSnapshot {
        execution_epoch: 1,
        graph_generation: 1,
        block_number,
        block_hash: bh,
        parent_hash: B256::ZERO,
        timestamp_sec: 1_799_100_000,
        base_fee_per_gas_wei: 1_000_000_000,
        next_base_fee_wei: 1_000_000_000,
        gas_limit: 36_000_000,
        gas_used: 18_000_000,
        static_topology: Arc::clone(&topo),
        quote_overlay: Arc::new(overlay),
    });

    let revm = Arc::new(RevmCoreInner::new_memory_only_inproc(hot_pool_threads())?);
    let mock_weth = build_mock_weth_credit_code(BOTVM_EXECUTOR);
    let mock_exec = build_integral_tag_executor_code(WETH_ADDRESS);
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
                    (U256::from(1u64), p_gol_usdc_a),
                    (U256::from(2u64), p_gol_usdc_b),
                    (U256::from(3u64), p_gol_usdt),
                    (U256::from(4u64), p_stelaxis),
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

    let mut legs_map = HashMap::new();
    let mut route_descs = Vec::new();
    for rec in &edges {
        let marker: [u8; 4] = match rec.edge_id.as_str() {
            "pub_usdc_a" => [0xde, 0xad, 0xbe, 0x01],
            "pub_usdc_b" => [0xde, 0xad, 0xbe, 0x02],
            "pub_usdt" => [0xde, 0xad, 0xbe, 0x03],
            "pub_wbtc" => [0xde, 0xad, 0xbe, 0x04],
            _ => [0x11, 0x22, 0x33, 0x44],
        };
        let mut b = RuntimeAmountProgram::new();
        b.direct_call(&format!("{:#x}", rec.pool_address), &marker)?;
        let prog = b.bytes()?;
        legs_map.insert(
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
        route_descs.push(RouteEdgeDescriptor {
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
        legs: legs_map,
    });
    let mut compiler = BackrunRouteCompiler::new(
        format!("{BOTVM_EXECUTOR:#x}"),
        format!("{BOTVM_OWNER:#x}"),
        None,
        true,
        leg_sess,
        Arc::new(CycleTemplateCache::new(64)),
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

    let now_ms = clock.now_unix_ms();
    let exp_ms = now_ms + 3_000;
    let frame = StreamFrameSnapshot {
        stream_name: "titan-eu".to_string(),
        ws_url: "wss://example.invalid".to_string(),
        connection_epoch: 1,
        seq: 1,
        target_block: Some(target_block),
        target_slot: Some(910_001),
        fee_recipient: None,
        has_trusted_metadata: true,
        received_at_ms: now_ms as f64,
        earliest_expires_at_ms: exp_ms as f64,
        active_venue_count: 2,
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
                venue_key: "venue:stelaxis".to_string(),
                quote_address: Some(format!("{pool_stelaxis:#x}")),
                maker: Some("Stelaxis".to_string()),
                priced_addresses: vec![format!("{pool_stelaxis:#x}")],
                state_diff_addresses: Vec::new(),
                state_diff: BTreeMap::new(),
                input_digest: "d-stel".to_string(),
                updated_at_ms: now_ms as f64,
                expires_at_ms: exp_ms as f64,
            },
        ],
        priced_addresses: vec![format!("{pool_goliath:#x}"), format!("{pool_stelaxis:#x}")],
        state_diff_addresses: Vec::new(),
        withdrawn_addresses: Vec::new(),
        conflicting_addresses: Vec::new(),
        merged_state_diff: BTreeMap::new(),
        state_diff_digest: format!("{:#x}", keccak256("r002-accept-1")),
        slot_count: 3,
        venue_input_digests: None,
    };
    let store = r2_overlay.overlay_store();
    store.on_stream_connect("titan-eu", 1);
    store.set_execution_context_all(bh, snapshot.graph_generation, r2_overlay.current_execution_epoch());
    store
        .apply_snapshot(&frame)
        .map_err(|e| format!("apply_snapshot: {e:?}"))?;

    let r2_bundle = FrameR2QuoteBundle {
        active_quotes: vec![
            EdgeQuote::new(
                "goliath_usdc_weth",
                one_eth,
                U256::from(1_090_000_000_000_000_000u128),
            ),
            EdgeQuote::new(
                "goliath_usdt_weth",
                one_eth,
                U256::from(1_060_000_000_000_000_000u128),
            ),
            EdgeQuote::new(
                "stelaxis_wbtc_weth",
                one_eth,
                U256::from(1_040_000_000_000_000_000u128),
            ),
        ],
        ownership: FrameEdgeOwnership {
            venue_keys_by_edge: BTreeMap::from([
                (
                    "goliath_usdc_weth".to_string(),
                    BTreeSet::from(["venue:goliath".to_string()]),
                ),
                (
                    "goliath_usdt_weth".to_string(),
                    BTreeSet::from(["venue:goliath".to_string()]),
                ),
                (
                    "stelaxis_wbtc_weth".to_string(),
                    BTreeSet::from(["venue:stelaxis".to_string()]),
                ),
            ]),
            priced_edge_ids: BTreeSet::from([
                "goliath_usdc_weth".to_string(),
                "goliath_usdt_weth".to_string(),
                "stelaxis_wbtc_weth".to_string(),
            ]),
            diff_only_edge_ids: Vec::new(),
            ever_priced_edge_ids: BTreeSet::from([
                "goliath_usdc_weth".to_string(),
                "goliath_usdt_weth".to_string(),
                "stelaxis_wbtc_weth".to_string(),
            ]),
            suppressed_ever_priced_diff_edge_ids: BTreeSet::new(),
        },
        r2_probed_count: 3,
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
            scale_down_config: ScaleDownLadderConfig {
                enabled: false,
                ..ScaleDownLadderConfig::default()
            },
            blackbox_chunk_config: BlackBoxChunkConfig {
                enabled: false,
                ..BlackBoxChunkConfig::default()
            },
            ..UnifiedEvaluatorConfig::default()
        },
        Arc::clone(&revm),
        Some(compiler),
        None,
        None,
    )
    .with_address_index(addr_index)
    .with_r2_quote_provider(Arc::new(FixedR2Provider { bundle: r2_bundle }));

    let sink = RecordingWaveSink::new(100);
    let telemetry = NoopTestTelemetry::new("rc1_rc3");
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
        task_id: 101,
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
    assert!(rec.profitable);
    assert_eq!(
        outcome.waves_submitted, 3,
        "MUST emit 3 disjoint same-nonce slots (slot0 packed Goliath:WETH/USDC + slot1 Goliath:WETH/USDT + slot2 Stelaxis:WETH/WBTC)"
    );
    let waves = sink.snapshot();
    assert_eq!(waves.len(), 3);
    assert!(waves.iter().all(|w| w.assigned_nonce == 100));

    let slot0 = waves
        .iter()
        .find(|w| w.candidate.logical_replacement_uuid == format!("state-stream:titan-eu:{target_block}"))
        .ok_or_else(|| "missing slot0".to_string())?;
    let slot1 = waves
        .iter()
        .find(|w| w.candidate.logical_replacement_uuid == format!("state-stream:titan-eu:slot1:{target_block}"))
        .ok_or_else(|| "missing slot1".to_string())?;
    let slot2 = waves
        .iter()
        .find(|w| w.candidate.logical_replacement_uuid == format!("state-stream:titan-eu:slot2:{target_block}"))
        .ok_or_else(|| "missing slot2".to_string())?;

    // RC-1: slot0 packs BOTH same-pair Goliath:WETH/USDC public pools (`pub_usdc_a` + `pub_usdc_b`)
    // and NEVER mixes Goliath:WETH/USDT into 0x16!
    assert!(
        slot0.candidate.edge_ids.iter().any(|e| e == "pub_usdc_a")
            && slot0.candidate.edge_ids.iter().any(|e| e == "pub_usdc_b"),
        "same-pair Goliath:WETH/USDC public pools must still pack in slot0 0x16; got {:?}",
        slot0.candidate.edge_ids
    );
    assert!(
        !slot0.candidate.edge_ids.iter().any(|e| e == "goliath_usdt_weth"),
        "distinct pair Goliath:WETH/USDT MUST NEVER mix into slot0 0x16; got {:?}",
        slot0.candidate.edge_ids
    );
    assert_eq!(slot0.candidate.gross_profit_wei, p_gol_usdc_a + p_gol_usdc_b);
    assert!(
        slot1.candidate.edge_ids.iter().any(|e| e == "goliath_usdt_weth"),
        "slot1 must carry Goliath:WETH/USDT; got {:?}",
        slot1.candidate.edge_ids
    );
    assert!(
        slot2.candidate.edge_ids.iter().any(|e| e == "stelaxis_wbtc_weth"),
        "slot2 Track 2B must carry 3rd pure pair Stelaxis:WETH/WBTC; got {:?}",
        slot2.candidate.edge_ids
    );
    Ok(())
}

// ============================================================================
// Test 2: FIX-R2-1 (RC-2a + RC-2b) — Non-stream-block cohort guard + witnessed
//         SLOAD slot tracking across a 56-slot shared oracle
// ============================================================================

#[test]
fn r002_accept_rc2a_rc2b_non_stream_guard_and_shared_oracle_witness_probes() -> Result<(), String> {
    let _hot_guard = TEST_SERIAL_LOCK.blocking_lock();
    let clock = VirtualClock::new(1_799_110_000_000);
    let base_block = 26_750_900u64;

    let pool_pub = address!("2002020000000000000000000000000000000001");
    let pool_metric = address!("20020200000000000000000000000000000015a7");
    let shared_oracle = address!("e844701900000000000000000000000000007019");
    let pool_goliath = address!("2002020000000000000000000000000000004367");
    let pool_phantom = address!("200202000000000000000000000000000000dead");

    let topo = StaticTopology::build(
        1,
        "r002-rc2-rel",
        B256::repeat_byte(0x22),
        vec![
            mk_static_edge("pub_weth_usdc", pool_pub, WETH_ADDRESS, USDC_ADDR, false),
            mk_static_edge("metric_usdc_weth", pool_metric, USDC_ADDR, WETH_ADDRESS, true),
            mk_static_edge("goliath_usdt_weth", pool_goliath, USDT_ADDR, WETH_ADDRESS, true),
            mk_static_edge("phantom_wbtc_weth", pool_phantom, WBTC_ADDR, WETH_ADDRESS, true),
        ],
    );

    let bh_for = |bn: u64| -> B256 {
        let mut b = [0u8; 32];
        b[0] = 0x72;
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
        for tok in [WETH_ADDRESS, USDC_ADDR, USDT_ADDR, WBTC_ADDR] {
            ov.token_to_weth_ratios.insert(tok, TokenMarkRate::one());
        }
        Arc::new(BlockSnapshot {
            execution_epoch: ep,
            graph_generation: ep,
            block_number: bn,
            block_hash: bh,
            parent_hash: bh_for(bn.saturating_sub(1)),
            timestamp_sec: 1_799_110_000 + bn.saturating_sub(base_block) * 12,
            base_fee_per_gas_wei: 1_000_000_000,
            next_base_fee_wei: 1_000_000_000,
            gas_limit: 36_000_000,
            gas_used: 18_000_000,
            static_topology: Arc::clone(&topo),
            quote_overlay: Arc::new(ov),
        })
    };

    let revm = Arc::new(RevmCoreInner::new_memory_only_inproc(hot_pool_threads())?);
    let dummy: [u8; 1] = [0x00];
    let seed_bn = |bn: u64, metric_slot42: U256, goliath_slot0: U256| -> Result<(), String> {
        let mut oracle_slots = Vec::with_capacity(56);
        for s in 0u64..56 {
            oracle_slots.push((
                U256::from(s),
                if s == 42 { metric_slot42 } else { U256::ZERO },
            ));
        }
        seed_memory_revm(
            &revm,
            bn,
            bh_for(bn),
            &[
                (shared_oracle, 1, U256::ZERO, Some(&dummy), oracle_slots),
                (
                    pool_goliath,
                    1,
                    U256::ZERO,
                    Some(&dummy),
                    vec![(U256::ZERO, goliath_slot0)],
                ),
                (
                    pool_phantom,
                    1,
                    U256::ZERO,
                    Some(&dummy),
                    vec![(U256::ZERO, U256::ZERO)],
                ),
            ],
        )
    };

    seed_bn(base_block, U256::ZERO, U256::ZERO)?;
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

    let slot42_b256 = B256::from(U256::from(42u64).to_be_bytes::<32>());
    let r2_bundle = FrameR2QuoteBundle {
        ownership: FrameEdgeOwnership {
            venue_keys_by_edge: BTreeMap::from([
                (
                    "metric_usdc_weth".to_string(),
                    BTreeSet::from(["venue:metric".to_string()]),
                ),
                (
                    "goliath_usdt_weth".to_string(),
                    BTreeSet::from(["venue:goliath".to_string()]),
                ),
                (
                    "phantom_wbtc_weth".to_string(),
                    BTreeSet::from(["venue:phantom".to_string()]),
                ),
            ]),
            priced_edge_ids: BTreeSet::new(),
            diff_only_edge_ids: Vec::new(),
            ever_priced_edge_ids: BTreeSet::new(),
            suppressed_ever_priced_diff_edge_ids: BTreeSet::new(),
        },
        touched_accounts_by_edge: HashMap::from([(
            "metric_usdc_weth".to_string(),
            vec![pool_metric, shared_oracle],
        )]),
        witnessed_slots_by_edge: HashMap::from([(
            "metric_usdc_weth".to_string(),
            vec![(shared_oracle, slot42_b256)],
        )]),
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

    let sink = RecordingWaveSink::new(200);
    let telemetry = NoopTestTelemetry::new("rc2_rel");
    let mut cur_snap = init_snap;

    // 15 blocks total: blocks 1..=3 are non-Titan blocks (0/3 venues land -> RC-2a skips!);
    // blocks 4..=15 are real Titan blocks (`metric` slot #42 & `goliath` land; `phantom` misses).
    let mut last_metric_val = U256::ZERO;
    let mut last_goliath_val = U256::ZERO;
    for step in 1u64..=15 {
        let tb = cur_snap.block_number + 1;
        let now_ms = clock.now_unix_ms();
        let exp_ms = now_ms + 3_000;
        let next_hex = format!("{:#x}", B256::from(U256::from(10_000 + step).to_be_bytes::<32>()));

        let mut oracle_slots = BTreeMap::new();
        for s in 0u64..56 {
            oracle_slots.insert(
                format!("{:#x}", B256::from(U256::from(s).to_be_bytes::<32>())),
                next_hex.clone(),
            );
        }
        let sd_metric = BTreeMap::from([(format!("{shared_oracle:#x}"), oracle_slots)]);
        let sd_goliath = BTreeMap::from([(
            format!("{pool_goliath:#x}"),
            BTreeMap::from([(format!("{:#x}", B256::ZERO), next_hex.clone())]),
        )]);
        let sd_phantom = BTreeMap::from([(
            format!("{pool_phantom:#x}"),
            BTreeMap::from([(format!("{:#x}", B256::ZERO), next_hex.clone())]),
        )]);
        let mut merged = sd_metric.clone();
        merged.extend(sd_goliath.clone());
        merged.extend(sd_phantom.clone());

        let frame = StreamFrameSnapshot {
            stream_name: "titan-eu".to_string(),
            ws_url: "wss://example.invalid".to_string(),
            connection_epoch: 1,
            seq: step,
            target_block: Some(tb),
            target_slot: Some(920_000 + step),
            fee_recipient: None,
            has_trusted_metadata: true,
            received_at_ms: now_ms as f64,
            earliest_expires_at_ms: exp_ms as f64,
            active_venue_count: 3,
            venues: vec![
                StreamVenueSnapshot {
                    venue_key: "venue:metric".to_string(),
                    quote_address: Some(format!("{pool_metric:#x}")),
                    maker: Some("Metric".to_string()),
                    priced_addresses: vec![format!("{pool_metric:#x}")],
                    state_diff_addresses: vec![format!("{shared_oracle:#x}")],
                    state_diff: sd_metric,
                    input_digest: format!("m-{step}"),
                    updated_at_ms: now_ms as f64,
                    expires_at_ms: exp_ms as f64,
                },
                StreamVenueSnapshot {
                    venue_key: "venue:goliath".to_string(),
                    quote_address: Some(format!("{pool_goliath:#x}")),
                    maker: Some("Goliath".to_string()),
                    priced_addresses: vec![format!("{pool_goliath:#x}")],
                    state_diff_addresses: vec![format!("{pool_goliath:#x}")],
                    state_diff: sd_goliath,
                    input_digest: format!("g-{step}"),
                    updated_at_ms: now_ms as f64,
                    expires_at_ms: exp_ms as f64,
                },
                StreamVenueSnapshot {
                    venue_key: "venue:phantom".to_string(),
                    quote_address: Some(format!("{pool_phantom:#x}")),
                    maker: Some("Phantom".to_string()),
                    priced_addresses: vec![format!("{pool_phantom:#x}")],
                    state_diff_addresses: vec![format!("{pool_phantom:#x}")],
                    state_diff: sd_phantom,
                    input_digest: format!("p-{step}"),
                    updated_at_ms: now_ms as f64,
                    expires_at_ms: exp_ms as f64,
                },
            ],
            priced_addresses: vec![
                format!("{pool_metric:#x}"),
                format!("{pool_goliath:#x}"),
                format!("{pool_phantom:#x}"),
            ],
            state_diff_addresses: vec![
                format!("{shared_oracle:#x}"),
                format!("{pool_goliath:#x}"),
                format!("{pool_phantom:#x}"),
            ],
            withdrawn_addresses: Vec::new(),
            conflicting_addresses: Vec::new(),
            merged_state_diff: merged,
            state_diff_digest: format!("{:#x}", keccak256(format!("r002-rc2-{step}"))),
            slot_count: 58,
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

        if step >= 4 {
            last_metric_val = U256::from(10_000 + step);
            last_goliath_val = U256::from(10_000 + step);
        }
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
        seed_bn(tb, last_metric_val, last_goliath_val)?;
        cur_snap = mk_snap(tb, tr.execution_epoch);
        r2_overlay.commit_block_snapshot(Arc::clone(&cur_snap), CommitSnapshotMeta::default())?;

        if step == 3 {
            // Reconcile block 3 right away via a lightweight head frame and confirm all 3 non-Titan
            // blocks were skipped with ZERO negative penalties!
            let probe_now = clock.now_unix_ms();
            let empty_fr = StreamFrameSnapshot {
                stream_name: "titan-eu".to_string(),
                ws_url: "wss://example.invalid".to_string(),
                connection_epoch: 1,
                seq: 900,
                target_block: Some(tb + 1),
                target_slot: Some(920_900),
                fee_recipient: None,
                has_trusted_metadata: true,
                received_at_ms: probe_now as f64,
                earliest_expires_at_ms: (probe_now + 3_000) as f64,
                active_venue_count: 0,
                venues: Vec::new(),
                priced_addresses: Vec::new(),
                state_diff_addresses: Vec::new(),
                withdrawn_addresses: Vec::new(),
                conflicting_addresses: Vec::new(),
                merged_state_diff: BTreeMap::new(),
                state_diff_digest: format!("{:#x}", keccak256("r002-rc2-check3")),
                slot_count: 0,
                venue_input_digests: None,
            };
            let check_ctx = OpportunityEvalContext {
                entry_mode: EntryMode::Live,
                clock: &clock,
                r2_overlay: &r2_overlay,
                wave_sink: &sink,
                telemetry: &telemetry,
                admission_pre_verified: true,
                admission_wait_us: 0,
                tier_yield_count: 0,
            };
            let check_task = OpportunityTask {
                task_id: 20_900,
                source: OpportunitySource::StateStream,
                stream_name: "titan-eu".into(),
                tier: HotPoolTier::HighPriority,
                block_snapshot: Arc::clone(&cur_snap),
                state_diff_overlay: None,
                r2_targets: Vec::new(),
                seed_edge_ids: Vec::new(),
                victim_context: Some(OrderflowPayload::StateStream(Box::new(empty_fr))),
                channel_hint: None,
                target_block: Some(tb + 1),
                received_at_ms: probe_now,
                cancel_token: Arc::new(AtomicBool::new(false)),
            };
            let _ = evaluator.evaluate_opportunity_task_detailed(&check_task, &check_ctx)?;
            assert_eq!(evaluator.maker_reliability_non_stream_blocks_skipped(), 3);
            assert_eq!(
                evaluator.maker_landing_prob_bps("venue:metric", Some((WETH_ADDRESS, USDC_ADDR))),
                5_000
            );
            assert_eq!(
                evaluator.maker_landing_prob_bps("venue:goliath", Some((WETH_ADDRESS, USDT_ADDR))),
                5_000
            );
            assert_eq!(
                evaluator.maker_landing_prob_bps("venue:phantom", Some((WETH_ADDRESS, WBTC_ADDR))),
                5_000
            );
        }
    }

    // Trigger final reconciliation for block 15.
    let final_now = clock.now_unix_ms();
    let final_frame = StreamFrameSnapshot {
        stream_name: "titan-eu".to_string(),
        ws_url: "wss://example.invalid".to_string(),
        connection_epoch: 1,
        seq: 999,
        target_block: Some(cur_snap.block_number + 1),
        target_slot: Some(920_999),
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
        state_diff_digest: format!("{:#x}", keccak256("r002-rc2-final")),
        slot_count: 0,
        venue_input_digests: None,
    };
    let final_ctx = OpportunityEvalContext {
        entry_mode: EntryMode::Live,
        clock: &clock,
        r2_overlay: &r2_overlay,
        wave_sink: &sink,
        telemetry: &telemetry,
        admission_pre_verified: true,
        admission_wait_us: 0,
        tier_yield_count: 0,
    };
    let final_task = OpportunityTask {
        task_id: 20_999,
        source: OpportunitySource::StateStream,
        stream_name: "titan-eu".into(),
        tier: HotPoolTier::HighPriority,
        block_snapshot: Arc::clone(&cur_snap),
        state_diff_overlay: None,
        r2_targets: Vec::new(),
        seed_edge_ids: Vec::new(),
        victim_context: Some(OrderflowPayload::StateStream(Box::new(final_frame))),
        channel_hint: None,
        target_block: Some(cur_snap.block_number + 1),
        received_at_ms: final_now,
        cancel_token: Arc::new(AtomicBool::new(false)),
    };
    let _ = evaluator.evaluate_opportunity_task_detailed(&final_task, &final_ctx)?;

    assert_eq!(evaluator.maker_reliability_non_stream_blocks_skipped(), 3);
    assert_eq!(
        evaluator.maker_landing_prob_bps("venue:metric", Some((WETH_ADDRESS, USDC_ADDR))),
        9_285,
        "Metric witnessed slot #42 on 56-slot shared oracle must reach 12/12 (9_285 bps)"
    );
    assert_eq!(
        evaluator.maker_landing_prob_bps("venue:goliath", Some((WETH_ADDRESS, USDT_ADDR))),
        9_285
    );
    assert_eq!(
        evaluator.maker_landing_prob_bps("venue:phantom", Some((WETH_ADDRESS, WBTC_ADDR))),
        714,
        "0/12 phantom maker must still smoothly decay to 714 bps on real Titan blocks"
    );
    Ok(())
}

// ============================================================================
// Test 3: FIX-R2-2 (BUG-3) — End-to-end MevShare submission emits strictly
//         single top-level hint_hash (never duplicate inner txs[0].hash)
// ============================================================================

#[test]
fn r002_accept_bug3_mev_share_single_hint_hash_e2e_submission() -> Result<(), String> {
    let _hot_guard = TEST_SERIAL_LOCK.blocking_lock();
    let clock = VirtualClock::new(1_799_120_000_000);
    let block_number = 26_750_883u64;
    let target_block = block_number + 1;
    let bh = b256!("2002030000000000000000000000000000000000000000000000000026750884");

    let pool_a = address!("20020300000000000000000000000000000000a1");
    let pool_b = address!("20020300000000000000000000000000000000b2");
    let probe_target = address!("2002030000000000000000000000000000000099");
    let one_eth = U256::from(1_000_000_000_000_000_000u128);
    let out_eth = U256::from(1_040_000_000_000_000_000u128);
    let profit_wei = U256::from(40_000_000_000_000_000u128);

    let edges = vec![
        mk_static_edge("ms_e1", pool_a, WETH_ADDRESS, USDC_ADDR, false),
        mk_static_edge("ms_e2", pool_b, USDC_ADDR, WETH_ADDRESS, false),
    ];
    let topo = StaticTopology::build(1, "r002-bug3-e2e", bh, edges.clone());
    let mut overlay = QuoteOverlay {
        block_number,
        block_hash: bh,
        ..QuoteOverlay::default()
    };
    overlay.quotes.insert(
        "ms_e1".into(),
        EdgeQuoteEntry {
            amount_in_raw: one_eth,
            amount_out_raw: one_eth,
        },
    );
    overlay.quotes.insert(
        "ms_e2".into(),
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
    let snapshot = Arc::new(BlockSnapshot {
        execution_epoch: 1,
        graph_generation: 1,
        block_number,
        block_hash: bh,
        parent_hash: B256::ZERO,
        timestamp_sec: 1_799_120_000,
        base_fee_per_gas_wei: 100_000_000,
        next_base_fee_wei: 100_000_000,
        gas_limit: 36_000_000,
        gas_used: 18_000_000,
        static_topology: Arc::clone(&topo),
        quote_overlay: Arc::new(overlay),
    });

    let revm = Arc::new(RevmCoreInner::new_memory_only_inproc(hot_pool_threads())?);
    let mock_weth = build_mock_weth_credit_code(BOTVM_EXECUTOR);
    let mock_exec = build_integral_tag_executor_code(WETH_ADDRESS);
    let probe_code = build_mock_batch_probe_code(one_eth, out_eth);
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
                vec![(U256::from(1u64), profit_wei)],
            ),
            (probe_target, 1, U256::ZERO, Some(&probe_code), Vec::new()),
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

    let mut legs_map = HashMap::new();
    let mut route_descs = Vec::new();
    for rec in &edges {
        let marker: [u8; 4] = if rec.edge_id == "ms_e1" {
            [0xde, 0xad, 0xbe, 0x01]
        } else {
            [0x11, 0x22, 0x33, 0x44]
        };
        let mut b = RuntimeAmountProgram::new();
        b.direct_call(&format!("{:#x}", rec.pool_address), &marker)?;
        let prog = b.bytes()?;
        legs_map.insert(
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
        route_descs.push(RouteEdgeDescriptor {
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
    let mut compiler = BackrunRouteCompiler::new(
        format!("{BOTVM_EXECUTOR:#x}"),
        format!("{BOTVM_OWNER:#x}"),
        None,
        true,
        Arc::new(StaticLegSession {
            executor: format!("{BOTVM_EXECUTOR:#x}"),
            legs: legs_map,
        }),
        Arc::new(CycleTemplateCache::new(64)),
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
    let e0 = &edges[0];
    let probe_spec = PropAmmR2ProbeSpec {
        edge_id: e0.edge_id.clone(),
        protocol: ProbeProtocol::StartupPrefixBatchProbe,
        from: format!("{BOTVM_OWNER:#x}"),
        to: format!("{probe_target:#x}"),
        data_hex: "0xba7c0000".to_string(),
        gas_limit: 500_000,
        amount_in_raw: one_eth.to_string(),
        pool_address: format!("{:#x}", e0.pool_address),
        instance_key: e0.instance_key.clone(),
        token_in: format!("{:#x}", e0.token_in),
        token_out: format!("{:#x}", e0.token_out),
        recorder_address: None,
        diagnostic_key_hex: None,
        diagnostic_flow_hashes: Vec::new(),
        is_standby: false,
        slot_index: None,
        conflict_resources: e0.conflict_resources.clone(),
    };
    r2_overlay.commit_block_snapshot(
        Arc::clone(&snapshot),
        CommitSnapshotMeta {
            prop_amm_r2_probes: vec![probe_spec],
            probe_commit_policy: Some(ProbeCommitPolicy::ReplaceAll),
            ..CommitSnapshotMeta::default()
        },
    )?;
    let addr_index = Arc::new(StateStreamAddressIndex::from_static_topology(
        Arc::clone(&topo),
        BTreeSet::new(),
        None,
    ));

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
            blackbox_chunk_config: BlackBoxChunkConfig {
                enabled: false,
                ..BlackBoxChunkConfig::default()
            },
            ..UnifiedEvaluatorConfig::default()
        },
        Arc::clone(&revm),
        Some(compiler),
        None,
        None,
    )
    .with_address_index(addr_index)
    .with_victim_tx_simulator(Arc::new(FixedVictimSim {
        outcome: VictimTxR1Outcome {
            ok: true,
            status: true,
            r1_executed: true,
            victim_provenance: VictimR1Provenance::SimulatedCall,
            gas_used: 55_000,
            state_diff: CanonicalStateDiff::default(),
            touched_addresses: vec![pool_a],
            logs: Vec::new(),
            reason: None,
        },
    }));

    // Exact V09 (`26750884:221`) SSE shape: outer `hint_hash` PLUS inner `txs[0].hash`!
    let outer_hint_hash = b256!("8bf290f700000000000000000000000000000000000000000000000026750884");
    let inner_tx_hash = b256!("9999999900000000000000000000000000000000000000000000000026750884");
    let logs_json = serde_json::json!({
        "hash": format!("{outer_hint_hash:#x}"),
        "txs": [{
            "hash": format!("{inner_tx_hash:#x}"),
            "to": format!("{pool_a:#x}"),
            "callData": "0x11223344"
        }]
    })
    .to_string();

    let sink = RecordingWaveSink::new(300);
    let telemetry = NoopTestTelemetry::new("bug3_mev_share");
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
        task_id: 301,
        source: OpportunitySource::MevShare,
        stream_name: "mev-share".into(),
        tier: HotPoolTier::HighPriority,
        block_snapshot: Arc::clone(&snapshot),
        state_diff_overlay: None,
        r2_targets: Vec::new(),
        seed_edge_ids: vec!["ms_e1".to_string()],
        victim_context: Some(OrderflowPayload::MevShare {
            hint_hash: outer_hint_hash,
            logs_json,
        }),
        channel_hint: Some(WaveChannelKind::MevShare),
        target_block: Some(target_block),
        received_at_ms: clock.now_unix_ms(),
        cancel_token: Arc::new(AtomicBool::new(false)),
    };

    let (outcome, rec) = evaluator.evaluate_opportunity_task_detailed(&task, &ctx)?;
    assert!(rec.profitable, "MevShare backrun must be profitable: {rec:?}");
    assert_eq!(outcome.waves_submitted, 1);
    let waves = sink.snapshot();
    assert_eq!(waves.len(), 1);
    assert!(waves[0].sub_ctx.requires_victim_context);
    assert_eq!(waves[0].sub_ctx.target_channels, vec![WaveChannelKind::MevShare]);
    assert_eq!(
        waves[0].sub_ctx.victim_tx_hashes,
        vec![outer_hint_hash],
        "FIX-R2-2 (BUG-3): MevShare submission MUST contain strictly the single outer hint_hash (NEVER inner txs[0].hash)"
    );
    Ok(())
}

// ============================================================================
// Test 4: FIX-R2-3 (BUG-1) — Cutover-buffered (850ms) MevBlocker victim
//         survives SearcherCore + UnifiedOpportunityEvaluator, while 4_500ms
//         stale victim fails closed
// ============================================================================

#[tokio::test]
async fn r002_accept_bug1_cutover_buffered_victim_survives_searcher_core_and_evaluator(
) -> Result<(), String> {
    let _hot_guard = TEST_SERIAL_LOCK.lock().await;
    assert_eq!(SEARCHER_VICTIM_MAX_AGE_MS, 4_000);
    assert_eq!(EVALUATOR_VICTIM_MAX_AGE_MS, SEARCHER_VICTIM_MAX_AGE_MS);

    let t0 = 1_799_130_000_000u64;
    let clock = Arc::new(VirtualClock::new(t0));
    let block_prev = 26_750_913u64;
    let block_new = 26_750_914u64;
    let bh_prev = b256!("2002040000000000000000000000000000000000000000000000000026750913");
    let bh_new = b256!("2002040000000000000000000000000000000000000000000000000026750914");

    let pool_a = address!("20020400000000000000000000000000000000a1");
    let pool_b = address!("20020400000000000000000000000000000000b2");
    let probe_target = address!("2002040000000000000000000000000000000099");
    let one_eth = U256::from(1_000_000_000_000_000_000u128);
    let out_eth = U256::from(1_040_000_000_000_000_000u128);
    let profit_wei = U256::from(40_000_000_000_000_000u128);

    let edges = vec![
        mk_static_edge("mb_e1", pool_a, WETH_ADDRESS, USDC_ADDR, false),
        mk_static_edge("mb_e2", pool_b, USDC_ADDR, WETH_ADDRESS, false),
    ];
    let topo = StaticTopology::build(1, "r002-bug1-e2e", bh_prev, edges.clone());
    let mut overlay = QuoteOverlay {
        block_number: block_prev,
        block_hash: bh_prev,
        ..QuoteOverlay::default()
    };
    overlay.quotes.insert(
        "mb_e1".into(),
        EdgeQuoteEntry {
            amount_in_raw: one_eth,
            amount_out_raw: one_eth,
        },
    );
    overlay.quotes.insert(
        "mb_e2".into(),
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
    let init_snap = Arc::new(BlockSnapshot {
        execution_epoch: 1,
        graph_generation: 1,
        block_number: block_prev,
        block_hash: bh_prev,
        parent_hash: B256::ZERO,
        timestamp_sec: 1_799_130_000,
        base_fee_per_gas_wei: 100_000_000,
        next_base_fee_wei: 100_000_000,
        gas_limit: 36_000_000,
        gas_used: 18_000_000,
        static_topology: Arc::clone(&topo),
        quote_overlay: Arc::new(overlay),
    });

    let revm = Arc::new(RevmCoreInner::new_memory_only_inproc(hot_pool_threads())?);
    let mock_weth = build_mock_weth_credit_code(BOTVM_EXECUTOR);
    let mock_exec = build_integral_tag_executor_code(WETH_ADDRESS);
    let probe_code = build_mock_batch_probe_code(one_eth, out_eth);
    let weth_slot = weth_balance_slot(BOTVM_EXECUTOR);
    let seed_state = |bn: u64, bh: B256| -> Result<(), String> {
        seed_memory_revm(
            &revm,
            bn,
            bh,
            &[
                (
                    BOTVM_EXECUTOR,
                    1,
                    U256::ZERO,
                    Some(&mock_exec),
                    vec![(U256::from(1u64), profit_wei)],
                ),
                (probe_target, 1, U256::ZERO, Some(&probe_code), Vec::new()),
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
        )
    };
    seed_state(block_prev, bh_prev)?;
    seed_state(block_new, bh_new)?;

    let mut legs_map = HashMap::new();
    let mut route_descs = Vec::new();
    for rec in &edges {
        let marker: [u8; 4] = if rec.edge_id == "mb_e1" {
            [0xde, 0xad, 0xbe, 0x01]
        } else {
            [0x11, 0x22, 0x33, 0x44]
        };
        let mut b = RuntimeAmountProgram::new();
        b.direct_call(&format!("{:#x}", rec.pool_address), &marker)?;
        let prog = b.bytes()?;
        legs_map.insert(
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
        route_descs.push(RouteEdgeDescriptor {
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
    let mut compiler = BackrunRouteCompiler::new(
        format!("{BOTVM_EXECUTOR:#x}"),
        format!("{BOTVM_OWNER:#x}"),
        None,
        true,
        Arc::new(StaticLegSession {
            executor: format!("{BOTVM_EXECUTOR:#x}"),
            legs: legs_map,
        }),
        Arc::new(CycleTemplateCache::new(64)),
    );
    for d in route_descs {
        compiler.register_edge(d);
    }
    compiler.register_funding(
        &format!("{WETH_ADDRESS:#x}"),
        FundingChoice::morpho_default(BigInt::from(100_000_000_000_000_000_000u128)),
    );
    let compiler = Arc::new(compiler);

    let e0 = &edges[0];
    let probe_spec = PropAmmR2ProbeSpec {
        edge_id: e0.edge_id.clone(),
        protocol: ProbeProtocol::StartupPrefixBatchProbe,
        from: format!("{BOTVM_OWNER:#x}"),
        to: format!("{probe_target:#x}"),
        data_hex: "0xba7c0000".to_string(),
        gas_limit: 500_000,
        amount_in_raw: one_eth.to_string(),
        pool_address: format!("{:#x}", e0.pool_address),
        instance_key: e0.instance_key.clone(),
        token_in: format!("{:#x}", e0.token_in),
        token_out: format!("{:#x}", e0.token_out),
        recorder_address: None,
        diagnostic_key_hex: None,
        diagnostic_flow_hashes: Vec::new(),
        is_standby: false,
        slot_index: None,
        conflict_resources: e0.conflict_resources.clone(),
    };

    let snapshots = Arc::new(BlockSnapshotStore::new(Arc::clone(&init_snap)));
    let r2_overlay = Arc::new(R2OverlayCoordinator::with_revm(
        Arc::clone(&snapshots),
        Arc::clone(&revm),
    ));
    r2_overlay.commit_block_snapshot(
        Arc::clone(&init_snap),
        CommitSnapshotMeta {
            prop_amm_r2_probes: vec![probe_spec.clone()],
            probe_commit_policy: Some(ProbeCommitPolicy::ReplaceAll),
            ..CommitSnapshotMeta::default()
        },
    )?;
    let addr_index = Arc::new(StateStreamAddressIndex::from_static_topology(
        Arc::clone(&topo),
        BTreeSet::new(),
        None,
    ));

    let evaluator = Arc::new(
        UnifiedOpportunityEvaluator::new(
            UnifiedEvaluatorConfig {
                chain_id: 1,
                executor_address: BOTVM_EXECUTOR,
                owner_address: BOTVM_OWNER,
                weth_address: WETH_ADDRESS,
                funding_tokens: vec![WETH_ADDRESS],
                max_hops: 3,
                source_profiles: SourceExecutionProfileTable::default().with_uniform_max_hops(3),
                min_spread_bps: 0.0,
                run_block_scan_sizing: false,
                enable_whale_extrapolation: false,
                require_trusted_metadata_for_wave: false,
                verify_final_sweep_on_revm: false,
                scale_down_config: ScaleDownLadderConfig {
                    enabled: false,
                    ..ScaleDownLadderConfig::default()
                },
                blackbox_chunk_config: BlackBoxChunkConfig {
                    enabled: false,
                    ..BlackBoxChunkConfig::default()
                },
                ..UnifiedEvaluatorConfig::default()
            },
            Arc::clone(&revm),
            Some(compiler),
            None,
            None,
        )
        .with_address_index(addr_index)
        .with_victim_tx_simulator(Arc::new(FixedVictimSim {
            outcome: VictimTxR1Outcome {
                ok: true,
                status: true,
                r1_executed: true,
                victim_provenance: VictimR1Provenance::SignedRawTx,
                gas_used: 55_000,
                state_diff: CanonicalStateDiff::default(),
                touched_addresses: vec![pool_a],
                logs: Vec::new(),
                reason: None,
            },
        })),
    );

    // Custom cutover pricer: holds cutover in-flight until victims arrive at `t0`, then advances
    // VirtualClock by `850ms` (exact `V01` 26750915 cutover buffer duration!) and commits!
    struct CutoverDelayCarryPricer {
        inner: ZeroCopyOverlayCarryPricer,
        clock: Arc<VirtualClock>,
        cutover_entered: Arc<AtomicBool>,
        release_cutover: Arc<AtomicBool>,
        probe_spec: PropAmmR2ProbeSpec,
    }

    impl BlockHeadPricer for CutoverDelayCarryPricer {
        fn price_block(
            &mut self,
            req: &HeadPricingRequest<'_>,
            clock: &dyn RuntimeClock,
        ) -> Result<HeadPricingResult, String> {
            self.cutover_entered.store(true, Ordering::Release);
            let dl = Instant::now() + Duration::from_secs(2);
            while !self.release_cutover.load(Ordering::Acquire) && Instant::now() < dl {
                std::thread::sleep(Duration::from_millis(1));
            }
            self.clock.advance_ms(850);
            let mut out = self.inner.price_block(req, clock)?;
            out.commit_meta.prop_amm_r2_probes = vec![self.probe_spec.clone()];
            out.commit_meta.probe_commit_policy = Some(ProbeCommitPolicy::ReplaceAll);
            Ok(out)
        }
    }

    let cutover_entered = Arc::new(AtomicBool::new(false));
    let release_cutover = Arc::new(AtomicBool::new(false));
    let sink = Arc::new(RecordingWaveSink::new(400));

    let (block_tx, block_rx) = mpsc::channel::<BlockEvent>(16);
    let (of_tx, of_rx) = mpsc::channel::<OrderflowEvent>(32);

    let v01_hash = b256!("2675091500000000000000000000000000000000000000000000000000000143");
    let stale_hash = b256!("2675091500000000000000000000000000000000000000000000000000009999");

    let ce_p = Arc::clone(&cutover_entered);
    let rc_p = Arc::clone(&release_cutover);
    let sink_p = Arc::clone(&sink);
    let producer = tokio::spawn(async move {
        // 1. Trigger NewHead(block_new) -> enters single-flight cutover (`!is_context_committed`).
        let _ = block_tx
            .send(BlockEvent::NewHead {
                header: BlockHeaderSummary {
                    number: block_new,
                    hash: bh_new,
                    parent_hash: bh_prev,
                    timestamp_sec: 1_799_130_012,
                    base_fee_per_gas_wei: 100_000_000,
                    gas_limit: 36_000_000,
                    gas_used: 18_000_000,
                    slot: None,
                },
                source: BlockFeedSource::BeaconSse,
                execution_epoch: 2,
                received_at_ms: t0,
            })
            .await;

        let dl = Instant::now() + Duration::from_secs(2);
        while !ce_p.load(Ordering::Acquire) && Instant::now() < dl {
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
        assert!(ce_p.load(Ordering::Acquire));

        // 2. While cutover is in-flight, push BOTH:
        //    (a) `v01_hash` arriving at `t0` -> will be `850ms` old at post-cutover drain (MUST survive!);
        //    (b) `stale_hash` arriving at `t0 - 4_000` -> `4_850ms` old at drain (MUST fail closed!).
        let _ = of_tx
            .send(OrderflowEvent {
                stream_kind: OrderflowStreamKind::MevBlocker,
                stream_name: "mev-blocker".into(),
                tier: OrderflowStreamKind::MevBlocker.hot_pool_tier(),
                connection_epoch: 1,
                seq: 143,
                target_block: None,
                received_at_ms: t0,
                payload: OrderflowPayload::MevBlocker {
                    tx_hash: v01_hash,
                    hint_json: serde_json::json!({
                        "hash": format!("{v01_hash:#x}"),
                        "to": format!("{pool_a:#x}")
                    })
                    .to_string(),
                },
                cancel_token: Arc::new(AtomicBool::new(false)),
            })
            .await;
        let _ = of_tx
            .send(OrderflowEvent {
                stream_kind: OrderflowStreamKind::MevBlocker,
                stream_name: "mev-blocker".into(),
                tier: OrderflowStreamKind::MevBlocker.hot_pool_tier(),
                connection_epoch: 1,
                seq: 144,
                target_block: None,
                received_at_ms: t0.saturating_sub(4_000),
                payload: OrderflowPayload::MevBlocker {
                    tx_hash: stale_hash,
                    hint_json: serde_json::json!({
                        "hash": format!("{stale_hash:#x}"),
                        "to": format!("{pool_a:#x}")
                    })
                    .to_string(),
                },
                cancel_token: Arc::new(AtomicBool::new(false)),
            })
            .await;

        // Give SearcherCore event loop a brief tick to buffer both untargeted victims before cutover completes.
        tokio::time::sleep(Duration::from_millis(20)).await;
        rc_p.store(true, Ordering::Release);

        // Wait for the surviving 850ms-buffered V01 victim wave to submit.
        let dl_wave = Instant::now() + Duration::from_secs(3);
        while sink_p.snapshot().is_empty() && Instant::now() < dl_wave {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        tokio::time::sleep(Duration::from_millis(30)).await;
        let _ = block_tx
            .send(BlockEvent::EndOfStream {
                reason: "r002_bug1_done".into(),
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
        block_pricer: Box::new(CutoverDelayCarryPricer {
            inner: ZeroCopyOverlayCarryPricer,
            clock: Arc::clone(&clock),
            cutover_entered,
            release_cutover,
            probe_spec,
        }),
        block_feed: Box::new(ChannelBlockFeed {
            rx: block_rx,
            epoch: AtomicU64::new(0),
        }),
        orderflow_feed: Box::new(ChannelOrderflowFeed {
            rx: of_rx,
            stopped: AtomicBool::new(false),
        }),
        wave_sink: Arc::clone(&sink) as Arc<dyn WaveSink>,
        telemetry: Arc::new(NoopTestTelemetry::new("bug1_cutover")),
    };
    let _summary = core
        .run_until_complete_with_shared_evaluator(Arc::clone(&evaluator))
        .await?;
    producer.await.map_err(|e| format!("producer join: {e}"))?;

    let waves = sink.snapshot();
    assert_eq!(
        waves.len(),
        1,
        "850ms cutover-buffered V01 victim MUST survive while 4_850ms stale victim MUST expire; got {} waves",
        waves.len()
    );
    assert_eq!(waves[0].sub_ctx.target_channels, vec![WaveChannelKind::MevBlocker]);
    assert_eq!(waves[0].sub_ctx.victim_tx_hashes, vec![v01_hash]);
    Ok(())
}

// ============================================================================
// Test 5: FIX-R2-4a (P07) — Per-child 0x15 net-profit floor embedded in 0x16
//         disjoint cycle packing & SettlementAndPacker calldata
// ============================================================================

#[test]
fn r002_accept_fix4a_p07_per_child_0x15_net_profit_floor_in_0x16_settlement() -> Result<(), String>
{
    assert_eq!(CHILD_0X15_WARM_GAS_FLOOR_PCT, 85);

    let clock = VirtualClock::new(1_799_140_000_000);
    let base_fee: u128 = 214_895_181; // exact P07 block 26750950 baseFee
    let base_fee_bi = BigInt::from(base_fee);
    let one_eth = U256::from(1_000_000_000_000_000_000u128);
    let cd_a = build_raw_execute_calldata_hex(&[0x04, 0x05]);
    let cd_b = build_raw_execute_calldata_hex(&[0x04, 0x07]);

    // 1. Direct `disjoint_cycle_packer` verification: legacy 1-wei vs base-fee-aware 85% warm floor.
    let p_a = PackableCycleCandidate {
        cycle_index: 0,
        edge_ids: vec!["p07_e0".into()],
        conflict_resources: vec!["pool:p07_0".into()],
        prop_amm_legs: Vec::new(),
        flashloan_borrow: None,
        profit_token: WETH_ADDRESS_HEX.into(),
        amount_in_weth: BigInt::from(10u64).pow(18),
        gross_profit_weth: BigInt::from(493_364_553_865_600u64),
        est_net_wei: BigInt::from(400_000_000_000_000u64),
        gas_used: BigInt::from(370_710u64),
        pre_refund_inner_gas_used: Some(BigInt::from(345_710u64)),
        standalone_tx_gas_measured: Some(true),
        execute_calldata_hex: cd_a.clone(),
    };
    let p_b = PackableCycleCandidate {
        cycle_index: 1,
        edge_ids: vec!["p07_e1".into()],
        conflict_resources: vec!["pool:p07_1".into()],
        prop_amm_legs: Vec::new(),
        flashloan_borrow: None,
        profit_token: WETH_ADDRESS_HEX.into(),
        amount_in_weth: BigInt::from(10u64).pow(18),
        gross_profit_weth: BigInt::from(339_369_518_720_115u64),
        est_net_wei: BigInt::from(240_000_000_000_000u64),
        gas_used: BigInt::from(498_696u64),
        pre_refund_inner_gas_used: Some(BigInt::from(473_696u64)),
        standalone_tx_gas_measured: Some(true),
        execute_calldata_hex: cd_b.clone(),
    };
    let legacy = build_packed_multi_cycle_payload(&[p_a.clone(), p_b.clone()], true)?;
    for ch in &legacy.children {
        let u = unwrap_top_level_profit_delta_guard(&ch.script, Some(WETH_ADDRESS_HEX))
            .ok_or_else(|| "expected top-level 0x15 guard on legacy child".to_string())?;
        assert_eq!(u.min_profit, BigInt::from(1u8));
    }
    let with_bf =
        build_packed_multi_cycle_payload_with_base_fee(&[p_a, p_b], true, Some(&base_fee_bi))?;
    let expected_floor_0 =
        BigInt::from((345_710u64 * CHILD_0X15_WARM_GAS_FLOOR_PCT) / 100) * &base_fee_bi;
    let expected_floor_1 =
        BigInt::from((473_696u64 * CHILD_0X15_WARM_GAS_FLOOR_PCT) / 100) * &base_fee_bi;
    let u0 = unwrap_top_level_profit_delta_guard(&with_bf.children[0].script, Some(WETH_ADDRESS_HEX))
        .ok_or_else(|| "expected top-level 0x15 guard on with_bf child[0]".to_string())?;
    let u1 = unwrap_top_level_profit_delta_guard(&with_bf.children[1].script, Some(WETH_ADDRESS_HEX))
        .ok_or_else(|| "expected top-level 0x15 guard on with_bf child[1]".to_string())?;
    assert_eq!(u0.min_profit, expected_floor_0);
    assert_eq!(u1.min_profit, expected_floor_1);

    // 2. End-to-end `SettlementAndPacker::settle_and_pack_wave` emits exact per-child 0x15 floors
    //    inside `WaveCandidate.calldata` (`0x17 -> 0x16 -> [0x15(floor_0), 0x15(floor_1)]`).
    let packer = SettlementAndPacker::new(SettlementConfig {
        bribe_bps: 9_900,
        min_net_profit_wei: U256::from(1_000_000_000_000u64),
        multi_cycle_packing_enabled: true,
        require_revm_verification_for_packed: false,
        verify_final_sweep_on_revm: false,
        ..SettlementConfig::default()
    });
    let sctx = SettlementExecutionContext {
        chain_id: 1,
        stream_name: "titan-eu".into(),
        connection_epoch: 1,
        seq: 178,
        target_block: 26_750_950,
        parent_block: 26_750_949,
        head_hash: B256::repeat_byte(0x50),
        graph_generation: 1,
        execution_epoch: 1,
        logical_replacement_uuid: "state-stream:titan-eu:26750950".into(),
        cancel_gen: 0,
        revision: 1,
        wave_index: 1,
        executor_address: BOTVM_EXECUTOR,
        owner_address: BOTVM_OWNER,
        nonce: 10,
        next_base_fee_wei: base_fee,
        wallet_balance_wei: Some(one_eth * U256::from(5u64)),
        target_env: WireTargetEnv {
            number: 26_750_950,
            timestamp: 1_799_140_012,
            gas_limit: 36_000_000,
            base_fee_per_gas: base_fee as u64,
            fee_recipient: BOTVM_OWNER,
            prevrandao: None,
            excess_blob_gas: 0,
        },
        blob_base_fee: None,
        base_r3a_overrides: Vec::new(),
        forbidden_r2_harness_addresses: Vec::new(),
        required_code_bundle_ids: Vec::new(),
        quote_expiry_ms: clock.now_unix_ms() + 3_000,
        frame_deadline_ms: clock.now_unix_ms() + 280,
        received_at_ms: clock.now_unix_ms(),
        eval_started_at_ms: clock.now_unix_ms(),
        cancel_flag: None,
    };
    let c0 = SettlementCandidateInput {
        cycle_index: 0,
        edge_ids: vec!["p07_e0".into()],
        profit_token: WETH_ADDRESS,
        amount_in_raw: one_eth,
        gross_profit_weth: U256::from(493_364_553_865_600u128),
        simulated_profit_weth: Some(U256::from(493_364_553_865_600u128)),
        raw_swap_gas_used: 370_710,
        pre_refund_inner_gas_used: Some(345_710),
        standalone_tx_gas_measured: true,
        pre_weth_balance: Some(U256::ZERO),
        pre_balance_slot: None,
        execute_calldata_hex: cd_a,
        conflict_resources: vec!["pool:p07_0".into()],
        prop_amm_legs: Vec::new(),
        flashloan_borrow: None,
        dependencies: WaveDependencyVersions::default(),
    };
    let c1 = SettlementCandidateInput {
        cycle_index: 1,
        edge_ids: vec!["p07_e1".into()],
        profit_token: WETH_ADDRESS,
        amount_in_raw: one_eth,
        gross_profit_weth: U256::from(339_369_518_720_115u128),
        simulated_profit_weth: Some(U256::from(339_369_518_720_115u128)),
        raw_swap_gas_used: 498_696,
        pre_refund_inner_gas_used: Some(473_696),
        standalone_tx_gas_measured: true,
        pre_weth_balance: Some(U256::ZERO),
        pre_balance_slot: None,
        execute_calldata_hex: cd_b,
        conflict_resources: vec!["pool:p07_1".into()],
        prop_amm_legs: Vec::new(),
        flashloan_borrow: None,
        dependencies: WaveDependencyVersions::default(),
    };

    let settled = packer.settle_and_pack_wave(None, &sctx, &[c0, c1], &clock)?;
    let winner = settled
        .winner
        .ok_or_else(|| "expected packed 0x16 winner".to_string())?;
    assert_eq!(winner.kind, WaveSettlementWinnerKind::PackedMultiCycle0x16);
    assert_eq!(winner.sweep_mode, Some(WethSweepEncodingMode::V5Dynamic0x17));

    let cd_hex = format!("0x{}", hex::encode(&winner.wave_candidate.calldata));
    let script = decode_botvm_execute_script(&cd_hex)?;
    assert_eq!(script[0], BOTVM_DYNAMIC_WETH_SWEEP_OPCODE);
    let try_sub = &script[31..];
    assert_eq!(try_sub[0], BOTVM_TRY_SUBSCRIPT_OPCODE);

    let mut ip = 1usize;
    let mut embedded_floors = Vec::new();
    while ip < try_sub.len() {
        let sl = ((try_sub[ip + 3] as usize) << 16)
            | ((try_sub[ip + 4] as usize) << 8)
            | (try_sub[ip + 5] as usize);
        let ch = &try_sub[ip + 6..ip + 6 + sl];
        let unwrapped = unwrap_top_level_profit_delta_guard(ch, Some(WETH_ADDRESS_HEX))
            .ok_or_else(|| "expected top-level 0x15 guard on packed child".to_string())?;
        embedded_floors.push(unwrapped.min_profit);
        ip += 6 + sl;
    }
    assert_eq!(embedded_floors, vec![expected_floor_0.clone(), expected_floor_1]);
    // P07 bleeder realized +37.2 µE is strictly below child[0]'s 63.15 µE floor -> reverts cleanly!
    assert!(BigInt::from(37_200_000_000_000u64) < expected_floor_0);
    Ok(())
}

// ============================================================================
// Test 6: FIX-R2-4c (RC-5) + FIX-R2-4d (BUG-4) — NPBT Pass-2 chunk skip and
//         Morpho-first + Balancer-V2-only route compilation
// ============================================================================

#[test]
fn r002_accept_rc5_npbt_pass2_skip_and_bug4_balancer_only_route_compilation() -> Result<(), String>
{
    let _hot_guard = TEST_SERIAL_LOCK.blocking_lock();

    // ---- Part A: FIX-R2-4c (RC-5) NPBT StateStream frame skips Pass-2 chunking ----
    {
        let clock = VirtualClock::new(1_799_150_000_000);
        let block_number = 26_750_931u64;
        let target_block = block_number + 1;
        let bh = b256!("2002060000000000000000000000000000000000000000000000000026750932");
        let pool_pub = address!("2002060000000000000000000000000000000010");
        let pool_maker = address!("20020600000000000000000000000000000000a1");
        let one_eth = U256::from(1_000_000_000_000_000_000u128);
        let tiny_gross = U256::from(60_000_000_000_000u128); // 60 uE (< 50 gwei gas -> NPBT!)

        let edges = vec![
            mk_static_edge("rc5_pub", pool_pub, WETH_ADDRESS, USDC_ADDR, false),
            mk_static_edge("rc5_maker", pool_maker, USDC_ADDR, WETH_ADDRESS, true),
        ];
        let topo = StaticTopology::build(1, "r002-rc5-accept", bh, edges.clone());
        let mut overlay = QuoteOverlay {
            block_number,
            block_hash: bh,
            ..QuoteOverlay::default()
        };
        overlay.quotes.insert(
            "rc5_pub".into(),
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
        let snapshot = Arc::new(BlockSnapshot {
            execution_epoch: 1,
            graph_generation: 1,
            block_number,
            block_hash: bh,
            parent_hash: B256::ZERO,
            timestamp_sec: 1_799_150_000,
            base_fee_per_gas_wei: 50_000_000_000,
            next_base_fee_wei: 50_000_000_000,
            gas_limit: 36_000_000,
            gas_used: 18_000_000,
            static_topology: Arc::clone(&topo),
            quote_overlay: Arc::new(overlay),
        });

        let revm = Arc::new(RevmCoreInner::new_memory_only_inproc(hot_pool_threads())?);
        let mock_weth = build_mock_weth_credit_code(BOTVM_EXECUTOR);
        let mock_exec = build_integral_tag_executor_code(WETH_ADDRESS);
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
                    vec![(U256::from(1u64), tiny_gross)],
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

        let mut legs_map = HashMap::new();
        let mut route_descs = Vec::new();
        for rec in &edges {
            let marker: [u8; 4] = if rec.edge_id == "rc5_maker" {
                [0xde, 0xad, 0xbe, 0x01]
            } else {
                [0x11, 0x22, 0x33, 0x44]
            };
            let mut b = RuntimeAmountProgram::new();
            b.direct_call(&format!("{:#x}", rec.pool_address), &marker)?;
            let prog = b.bytes()?;
            legs_map.insert(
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
            route_descs.push(RouteEdgeDescriptor {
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
        let mut compiler = BackrunRouteCompiler::new(
            format!("{BOTVM_EXECUTOR:#x}"),
            format!("{BOTVM_OWNER:#x}"),
            None,
            true,
            Arc::new(StaticLegSession {
                executor: format!("{BOTVM_EXECUTOR:#x}"),
                legs: legs_map,
            }),
            Arc::new(CycleTemplateCache::new(64)),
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

        let now_ms = clock.now_unix_ms();
        let frame = StreamFrameSnapshot {
            stream_name: "titan-eu".to_string(),
            ws_url: "wss://example.invalid".to_string(),
            connection_epoch: 1,
            seq: 1,
            target_block: Some(target_block),
            target_slot: Some(950_001),
            fee_recipient: None,
            has_trusted_metadata: true,
            received_at_ms: now_ms as f64,
            earliest_expires_at_ms: (now_ms + 3_000) as f64,
            active_venue_count: 1,
            venues: vec![StreamVenueSnapshot {
                venue_key: "venue:rc5-maker".to_string(),
                quote_address: Some(format!("{pool_maker:#x}")),
                maker: Some("Npbt".to_string()),
                priced_addresses: vec![format!("{pool_maker:#x}")],
                state_diff_addresses: Vec::new(),
                state_diff: BTreeMap::new(),
                input_digest: "d-rc5".to_string(),
                updated_at_ms: now_ms as f64,
                expires_at_ms: (now_ms + 3_000) as f64,
            }],
            priced_addresses: vec![format!("{pool_maker:#x}")],
            state_diff_addresses: Vec::new(),
            withdrawn_addresses: Vec::new(),
            conflicting_addresses: Vec::new(),
            merged_state_diff: BTreeMap::new(),
            state_diff_digest: format!("{:#x}", keccak256("r002-rc5-accept")),
            slot_count: 1,
            venue_input_digests: None,
        };
        let store = r2_overlay.overlay_store();
        store.on_stream_connect("titan-eu", 1);
        store.set_execution_context_all(bh, 1, r2_overlay.current_execution_epoch());
        store
            .apply_snapshot(&frame)
            .map_err(|e| format!("apply_snapshot: {e:?}"))?;

        let r2_bundle = FrameR2QuoteBundle {
            active_quotes: vec![EdgeQuote::new(
                "rc5_maker",
                one_eth,
                U256::from(1_050_000_000_000_000_000u128),
            )],
            ownership: FrameEdgeOwnership {
                venue_keys_by_edge: BTreeMap::from([(
                    "rc5_maker".to_string(),
                    BTreeSet::from(["venue:rc5-maker".to_string()]),
                )]),
                priced_edge_ids: BTreeSet::from(["rc5_maker".to_string()]),
                diff_only_edge_ids: Vec::new(),
                ever_priced_edge_ids: BTreeSet::from(["rc5_maker".to_string()]),
                suppressed_ever_priced_diff_edge_ids: BTreeSet::new(),
            },
            r2_probed_count: 1,
            ..FrameR2QuoteBundle::default()
        };

        let evaluator = UnifiedOpportunityEvaluator::new(
            UnifiedEvaluatorConfig {
                chain_id: 1,
                executor_address: BOTVM_EXECUTOR,
                owner_address: BOTVM_OWNER,
                weth_address: WETH_ADDRESS,
                funding_tokens: vec![WETH_ADDRESS],
                blackbox_chunk_config: BlackBoxChunkConfig::default(),
                scale_down_config: ScaleDownLadderConfig {
                    enabled: false,
                    ..ScaleDownLadderConfig::default()
                },
                ..UnifiedEvaluatorConfig::default()
            },
            Arc::clone(&revm),
            Some(compiler),
            None,
            None,
        )
        .with_address_index(addr_index)
        .with_r2_quote_provider(Arc::new(FixedR2Provider { bundle: r2_bundle }));

        let sink = RecordingWaveSink::new(600);
        let tel = NoopTestTelemetry::new("rc5_npbt");
        let ctx = OpportunityEvalContext {
            entry_mode: EntryMode::Live,
            clock: &clock,
            r2_overlay: &r2_overlay,
            wave_sink: &sink,
            telemetry: &tel,
            admission_pre_verified: true,
            admission_wait_us: 0,
            tier_yield_count: 0,
        };
        let task = OpportunityTask {
            task_id: 601,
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

        let (out, rec) = evaluator.evaluate_opportunity_task_detailed(&task, &ctx)?;
        assert_eq!(out.waves_submitted, 0);
        assert!(!rec.profitable);
        assert_eq!(
            evaluator
                .metrics()
                .r3a_pass2_chunk_probes_total
                .load(Ordering::Relaxed),
            0,
            "NPBT StateStream frame must skip Pass-2 chunking completely"
        );
    }

    // ---- Part B: FIX-R2-4d (BUG-4) Real Morpho-first + Balancer-V2-only route compilation ----
    {
        let catalog = Arc::new(SelectorNativeCatalog::load_from_dir(
            resolve_selector_native_dir(),
        )?);
        let tok_aave = address!("7fc66500c84a76ad7e9c93437bfc5ac33e2ddae9");
        let tok_uni = address!("1f9840a85d5af5bf1d1762f925bdaddc4201f984");
        let p_w1 = address!("6006000000000000000000000000000000000011");
        let p_w2 = address!("6006000000000000000000000000000000000012");
        let p_a1 = address!("6006000000000000000000000000000000000021");
        let p_a2 = address!("6006000000000000000000000000000000000022");

        let mk_v2 = |eid: &str, pool: Address, tin: Address, tout: Address| {
            let (t0, t1) = if tin <= tout { (tin, tout) } else { (tout, tin) };
            let srec = mk_static_edge(eid, pool, tin, tout, false);
            let meta = ReadyEdgeMeta {
                edge_id: eid.to_string(),
                selector: "0x022c0d9f".to_string(),
                adapter_id: "selector-native".to_string(),
                pool_address: pool,
                pool_id: None,
                pool_namespace: None,
                token_in: tin,
                token_out: tout,
                wire_token_in: tin,
                wire_token_out: tout,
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
                    ("descriptor.token0".to_string(), format!("{t0:#x}")),
                    ("descriptor.token1".to_string(), format!("{t1:#x}")),
                ],
            };
            (srec, meta)
        };
        let mut static_edges = Vec::new();
        let mut edge_meta = Vec::new();
        for (eid, pool, tin, tout) in [
            ("b4_wu_1", p_w1, WETH_ADDRESS, USDC_ADDR),
            ("b4_wu_2", p_w2, USDC_ADDR, WETH_ADDRESS),
            ("b4_au_1", p_a1, tok_aave, tok_uni),
            ("b4_au_2", p_a2, tok_uni, tok_aave),
        ] {
            let (s, m) = mk_v2(eid, pool, tin, tout);
            static_edges.push(s);
            edge_meta.push(m);
        }

        let anchor = B256::repeat_byte(0x4d);
        let empty_tb = EdgeTouchBindingsTable {
            header: EdgeTouchBindingsHeader {
                format: "edge-touch-bindings/v2".to_string(),
                schema_version: 2,
                binding_semantics: "strict".to_string(),
                engine_fingerprint: "00".repeat(32),
                touched_digest_by_selector: BTreeMap::new(),
                chain_id: Some(1),
                anchor_block_hash: Some(format!("{anchor:#x}")),
                source_edges_sha256: "00".repeat(32),
                from_block: 26_750_880,
                to_block: 26_750_880,
                row_count: 0,
                bound_edge_count: 0,
                quarantined_edge_count: 0,
                total_extra_touches: 0,
                total_extra_resource_keys: 0,
            },
            sha256: "00".repeat(32),
            seen_edge_keys: HashSet::new(),
            quarantined_edge_keys: BTreeSet::new(),
            sql_extra_pool_touches: HashMap::new(),
            sql_extra_resource_keys: HashMap::new(),
            dynamic_binding_checks: HashMap::new(),
        };
        let empty_scopes = Arc::new(CompiledPoolLogScopes::default());
        let empty_touch = TouchIndex::from_dispatchers(
            ScopedPoolLegDispatcher::new(Vec::new()),
            None,
            Arc::clone(&empty_scopes),
        );
        let ready = LoadedReadyRuntime {
            topology: ReadyTopologyBundle {
                release_sha256: "00".repeat(32),
                l1_family_fingerprint: "r002-bug4-accept".to_string(),
                runtime_input_edge_sha256: anchor,
                ready24_input_sha256: "00".repeat(32),
                continuation_identity: "r002-bug4-accept".to_string(),
                total_sql_edges: edge_meta.len(),
                disabled_edge_count: 0,
                not_conversion_edge_count: 0,
                unavailable_enabled_count: 0,
                retained_standby_count: 0,
                static_topology: StaticTopology::build(1, "r002-bug4-accept", anchor, static_edges),
                edge_meta,
                standby_edge_keys: BTreeSet::new(),
                standby_edges_by_pool: BTreeMap::new(),
                verified_call_targets: BTreeMap::new(),
                funding_tokens: vec![WETH_ADDRESS, tok_aave],
                funding_assets: vec![
                    ReadyFundingAsset {
                        family_id: "selector-5c38449e-family".to_string(),
                        selector: "0x5c38449e".to_string(),
                        provider: ADDR_BALANCER_VAULT,
                        asset: WETH_ADDRESS,
                        offer_key: "bal-weth".to_string(),
                        observations: 20_000,
                    },
                    ReadyFundingAsset {
                        family_id: "selector-e0232b42-family".to_string(),
                        selector: "0xe0232b42".to_string(),
                        provider: ADDR_MORPHO,
                        asset: WETH_ADDRESS,
                        offer_key: "morpho-weth".to_string(),
                        observations: 150_000,
                    },
                    ReadyFundingAsset {
                        family_id: "selector-5c38449e-family".to_string(),
                        selector: "0x5c38449e".to_string(),
                        provider: ADDR_BALANCER_VAULT,
                        asset: tok_aave,
                        offer_key: "bal-aave".to_string(),
                        observations: 4_000,
                    },
                ],
                program_bindings: BTreeMap::new(),
                activation: ActivationDocument {
                    active_selectors: vec!["0x022c0d9f".to_string()],
                    excluded_by_selector: BTreeMap::new(),
                    family_env: BTreeMap::new(),
                    discovery_to_block: Some(26_750_880),
                    discovery_hash: Some(format!("{anchor:#x}")),
                    acceptance_gate_mode: None,
                    acceptance_source: None,
                    acceptance_warnings: Vec::new(),
                },
                scoped_touch_bindings: empty_tb,
                claim_instances: Vec::new(),
                claim_bindings: None,
                claim_touch_bindings: None,
            },
            catalog: SelectorFamilyCatalog {
                by_selector: BTreeMap::new(),
            },
            touched_scopes: ProductionTouchedScopes {
                by_selector: BTreeMap::new(),
                aggregate: CompiledPoolLogScopes::default(),
            },
            touch_index: empty_touch,
            verified_release_file_count: 1,
            load_elapsed_ms: 1,
        };

        let (compiler, leg_sess) = build_backrun_route_compiler_from_ready(
            BOTVM_EXECUTOR,
            BOTVM_OWNER,
            None,
            catalog,
            &ready,
            256,
        );
        leg_sess.update_block_context(26_750_880, anchor, 1);
        compiler.replace_token_valuation_ratios(&[
            (
                format!("{USDC_ADDR:#x}"),
                BigUint::from(1u64),
                BigUint::from(1u64),
            ),
            (
                format!("{tok_aave:#x}"),
                BigUint::from(1u64),
                BigUint::from(1u64),
            ),
            (
                format!("{tok_uni:#x}"),
                BigUint::from(1u64),
                BigUint::from(1u64),
            ),
        ]);

        let amt = BigInt::from(1_000_000_000_000_000_000u128);
        let (_, _, weth_funding) = compiler.compile_cycle_execution_with_funding(
            &["b4_wu_1".to_string(), "b4_wu_2".to_string()],
            &amt,
            None,
        )?;
        assert_eq!(weth_funding.action_adapter_id, "morpho-flash");
        assert_eq!(weth_funding.target, format!("{ADDR_MORPHO:#x}"));

        let (_, bal_cd, aave_funding) = compiler.compile_cycle_execution_with_funding(
            &["b4_au_1".to_string(), "b4_au_2".to_string()],
            &amt,
            None,
        )?;
        assert!(!bal_cd.is_empty());
        assert_eq!(aave_funding.action_adapter_id, "balancer-flash");
        assert_eq!(aave_funding.target, format!("{ADDR_BALANCER_VAULT:#x}"));
    }

    Ok(())
}
