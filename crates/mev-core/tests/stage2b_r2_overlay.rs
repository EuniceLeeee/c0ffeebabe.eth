//! Stage 2B Hard Fact-Gate Integration, Concurrency & Real Stage 0 `0 wei` Parity Tests
//! for `mev-core::r2_overlay` (`R2OverlayCoordinator`, `StateStreamAddressIndex`,
//! `R2ProbeExecutor`, `QuoteVersionTracker`, `GuardedOverlayStore`, `DetachedSelfHealCoordinator`).
//!
//! Covers ALL Stage 2B deliverables & rules (0 Alchemy CU, `#![forbid(unsafe_code)]`, ZERO `napi`,
//! ZERO raw `SystemTime::now()` — all timestamps injected via `VirtualClock`):
//! 1. Deliverable 1 (P0-01 / R-10 / R-18 / R-28):
//!    - Atomic `on_new_head(head, clock)` epoch invalidation, same-height `Hash-A -> Hash-B` reorg
//!      rejection, active-frame cancellation, and pre-commit read-only bounded `force_refresh_keys`
//!      (cap `2,048`) handoff;
//!    - Atomic `commit_block_snapshot(next_snapshot, meta)` lock-free `ArcSwap::store` reusing
//!      `Arc<StaticTopology>` zero-copy (`Arc::ptr_eq` verified!), clearing intra-block temp state
//!      while preserving cross-block bounded `force_refresh_keys`;
//!    - Multi-threaded 12-thread lock-free stress test (hot readers vs block commits vs reorgs vs
//!      probe registration vs Bucket B publish/withdraw vs self-heal — ZERO deadlock!).
//! 2. Stage 2B.1 (R-13):
//!    - State-Stream `pricedAddresses` / `stateDiffAddresses` expansion over 178k-edge
//!      `Arc<StaticTopology>` + `TouchIndex`;
//!    - Standby PropAMM edges wake ONLY on `pricedAddresses`, NEVER on `stateDiffAddresses` alone;
//!    - `fallbackOnly` singleton managers strictly excluded (`r2Cap == 0`);
//!    - `suppressed_ever_priced_diff_edge_ids` folded into `effective_disabled`;
//!    - Healthy base public pools (`POOL_U1`) NEVER poisoned into disabled or standby sets.
//! 3. Stage 2B.2 (R-04, R-05, R-06, R-11, R-12, R-23, R-29):
//!    - Real BotVM v5 + WETH9 + `StateDb::open_historical_rpc` `0 wei` parity: compiles & runs
//!      real `StartupPrefixBatchProbe` (`0xba7c0000`) probes strictly on `HOT_POOL`
//!      (`HotPoolTier::HighPriority`), verifies **0 wei** exact `(amountIn, amountOut)` match,
//!      verifies Frame 2 witness cache hits preserving complete `touched_accounts` (R-06) AND
//!      witness invalidation on mutated storage slot, R-11 Bombora & Titan-EU canonical coinbase,
//!      zero false negative-cache poisoning, and `BULK_POOL` detached self-heal;
//!    - `ExecFact` negative-cache gate (`ZeroOut`/`Halt`/`TimedOut`/`NotRun` NEVER enter
//!      `R2SimRejectCache`, R-05);
//!    - Strict `base_r2_overrides` vs `base_r3a_overrides` separation (R-12);
//!    - `stale_tip:` classified as `Preempted` (`preempted`), NEVER `r2_infra_error` (R-23).
//! 4. Stage 2B.3 (R-07, R-08, R-09, R-14):
//!    - Authoritative `QuoteVersionTracker`: `0`-sentinel first-write detection (R-07), keepalive
//!      TTL renewal WITHOUT version bump, content change monotonic bump, unrelated venue update
//!      NEVER invalidating pinned wave (R-08), withdrawal + re-quote monotonic fresh version never
//!      resurrecting old bundle (R-09), disconnect/reconnect invalidation, `< 1 µs` validation;
//!    - Guarded Bucket B `GuardedOverlayStore`: `publish_overlay_guarded` critical-section checks
//!      + read-side secondary validation (`read_fresh_overlay_validated`) for Public Mempool /
//!        MEV-Blocker consumers (R-14).
//! 5. Stage 2B.4 (R-22):
//!    - Detached `SingleLegSelfHealer`: `disabledEdgeIds`, intra-block `passive` refreshed quotes,
//!      cross-block bounded `force_refresh_keys` (cap `2,048`), never killing healthy pools, and
//!      read-lock `FrozenClosureTable` bound-refresh trigger under concurrent `session.read()`!

#![forbid(unsafe_code)]

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fs::File;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Barrier, RwLock};
use std::time::Instant;

use alloy_primitives::{address, b256, keccak256, Address, Bytes, B256, KECCAK256_EMPTY, U256};
use mev_botvm::runtime_amount_program::{BotVmRuntimeAmountProgram, CallPatchSpec, RuntimeCallSpec};
use mev_contracts::{
    BlockHeaderSummary, BlockSnapshot, BlockSnapshotStore, EdgeQuoteEntry, FeeRecipientSpec,
    HotInternalAccountOverrideWire, ProbeProtocol, PropAmmR2ProbeSpec,
    QuoteDependencyCheckRequest, QuoteOverlay, RefreshedBaseQuoteEntry, RuntimeClock,
    StaticEdgeRecord, StaticTopology, StreamFrameSnapshot, StreamKeepaliveEvent,
    StreamVenueSnapshot, VirtualClock, DEFAULT_BOMBORA_FEE_RECIPIENT, DEFAULT_TITAN_FEE_RECIPIENT,
};
use mev_core::flight_recorder::StallCode;
use mev_core::pricing::LoopbackRethHistoricalStateReader;
use mev_core::r2_overlay::{
    build_batch_probe_owner_code, build_batch_recorder_code, classify_r2_probe_error,
    compile_startup_prefix_batch_probe, compute_effective_disabled_edges_r13,
    parse_canonical_hex_diff, resolve_aligned_fee_recipient,
    resolve_canonical_fee_recipient_address, split_r2_and_r3a_overrides, CommitSnapshotMeta,
    GuardedOverlayStore, ProbeCommitPolicy, QuoteDependencyInvalidReason,
    QuoteDependencyValidationRequest, QuoteSnapshotRejectReason, QuoteVersionTracker,
    R2OverlayCoordinator, R2ProbeBatchRequest, R2ProbeExecutor, R2ProbeFailureClass,
    RegisteredProbeEntry, SingleLegProbeOutcome, SingleLegSelfHealer, StartupPrefixLegSpec,
    StateStreamAddressIndex, DEFAULT_MAX_R2_PROBE_EDGES, SELF_HEAL_FORCE_REFRESH_CAP,
    UNTOUCHED_SHARED_STATE_VERSION_SENTINEL,
};
use mev_core::ready::{load_ready_runtime, SealedPackageLoadOptions, WETH_ADDRESS};
use mev_graph_enum::econ_rules::EdgeQuote;
use mev_graph_enum::joint_dfs::{CompactJointSlices, JointDfsSessionHandle, JointSessionState};
use mev_graph_enum::unified::UnifiedEnumTable;
use mev_revm::exec_facts::{
    parse_address_strict, CanonicalStateDiff, ExecFact, OverlayFreshnessQuery,
    PropAmmKeepaliveEvent, PropAmmOverlayQuote, PropAmmPublishInput, PropAmmPublishedOverlay,
    PublishOverlayOutcome, RevmOutcomeInput, DEFAULT_STARTUP_BATCH_ITEM_GAS_CAP,
};
use mev_revm::revm_core::{hot_pool_threads, RevmCoreInner};
use mev_revm::revm_types::{WireBundleId, WireTargetEnv};
use mev_revm::state_db::StateDbConfig;
use mev_revm::{HistoricalAccountState, HistoricalStateReader, StateDb};
use num_bigint::BigUint;
use serde_json::Value;

const SEALED_PKG_DIR: &str =
    "/opt/mev-cloud/golden-stage0/r20261225-729c7db1/package-a-sealed-acceptance";
const STAGE0_FRAMES_0021: &str =
    "/opt/mev-cloud/golden-stage0/r20261225-729c7db1/package-b-dryrun/state-stream-frames.0021.jsonl";
const EXPECTED_RELEASE_SHA256: &str =
    "f455f6fd8ae18fac99ca4966c14bc75ece73e6ac0275ad1bda9408ad5e0af291";

const BOTVM_EXECUTOR: Address = address!("c02fc3e648d963f146f60bceb3c5a5488eb333e9");
const BOTVM_OWNER: Address = address!("b8578b6de173c8554ff0390db5a7effa567dda3c");
const USDC: Address = address!("a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48");
const USDT: Address = address!("dac17f958d2ee523a2206206994597c13d831ec7");
const UNIV4_POOL_MANAGER: Address = address!("000000000004444c5dc75cb358380d2e3de08a90");
const POOL_U1: Address = address!("88e6a0c2ddd26feeb64f039a2c41296fcb3f5640");
const POOL_PROP_A: Address = address!("1111111111111111111111111111111111111111");
const POOL_PROP_STANDBY: Address = address!("2222222222222222222222222222222222222222");
const POOL_V4_HOOK: Address = address!("3333333333333333333333333333333333333333");
const ORACLE_CONTRACT: Address = address!("da7afeed021eafc1c1af9c362de477dad0396b81");

const HASH_100: B256 =
    b256!("1000000000000000000000000000000000000000000000000000000000000100");
const HASH_101_A: B256 =
    b256!("100000000000000000000000000000000000000000000000000000000000010a");
const HASH_101_B: B256 =
    b256!("100000000000000000000000000000000000000000000000000000000000010b");
const HASH_102: B256 =
    b256!("1000000000000000000000000000000000000000000000000000000000000102");

fn selector_native_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .join("listener/src/searcher/venues/selector-native")
}

fn build_synthetic_topology() -> Arc<StaticTopology> {
    StaticTopology::build(
        1,
        "test-l1-fp",
        B256::repeat_byte(0x42),
        vec![
            StaticEdgeRecord {
                edge_id: "edge-u1-weth-usdc".into(),
                pool_address: POOL_U1,
                instance_key: format!("{POOL_U1:#x}"),
                token_in: WETH_ADDRESS,
                token_out: USDC,
                state_resource_key: format!("{POOL_U1:#x}"),
                conflict_resources: vec![format!("{POOL_U1:#x}")],
                is_standby: false,
                is_protocol: false,
                conversion: true,
                leaves_standing_position: false,
                slot_kind: "swap".into(),
                protocol_action: None,
                edge_kind: "swap".into(),
            },
            StaticEdgeRecord {
                edge_id: "edge-prop-a-weth-usdc".into(),
                pool_address: POOL_PROP_A,
                instance_key: format!("{POOL_PROP_A:#x}"),
                token_in: WETH_ADDRESS,
                token_out: USDC,
                state_resource_key: format!("{POOL_PROP_A:#x}"),
                conflict_resources: vec![format!("{POOL_PROP_A:#x}")],
                is_standby: false,
                is_protocol: false,
                conversion: true,
                leaves_standing_position: false,
                slot_kind: "swap".into(),
                protocol_action: None,
                edge_kind: "swap".into(),
            },
            StaticEdgeRecord {
                edge_id: "edge-prop-standby-weth-usdc".into(),
                pool_address: POOL_PROP_STANDBY,
                instance_key: format!("{POOL_PROP_STANDBY:#x}"),
                token_in: WETH_ADDRESS,
                token_out: USDC,
                state_resource_key: format!("{POOL_PROP_STANDBY:#x}"),
                conflict_resources: vec![format!("{POOL_PROP_STANDBY:#x}")],
                is_standby: true,
                is_protocol: false,
                conversion: true,
                leaves_standing_position: false,
                slot_kind: "swap".into(),
                protocol_action: None,
                edge_kind: "swap".into(),
            },
            StaticEdgeRecord {
                edge_id: "edge-v4-hook-pool".into(),
                pool_address: UNIV4_POOL_MANAGER,
                instance_key: format!("{UNIV4_POOL_MANAGER:#x}:hook1"),
                token_in: WETH_ADDRESS,
                token_out: USDT,
                state_resource_key: format!("{UNIV4_POOL_MANAGER:#x}:hook1"),
                conflict_resources: vec![format!("{UNIV4_POOL_MANAGER:#x}:hook1")],
                is_standby: false,
                is_protocol: false,
                conversion: true,
                leaves_standing_position: false,
                slot_kind: "swap".into(),
                protocol_action: None,
                edge_kind: "swap".into(),
            },
            StaticEdgeRecord {
                edge_id: "edge-v4-unrelated-pool".into(),
                pool_address: UNIV4_POOL_MANAGER,
                instance_key: format!("{UNIV4_POOL_MANAGER:#x}:other"),
                token_in: WETH_ADDRESS,
                token_out: USDC,
                state_resource_key: format!("{UNIV4_POOL_MANAGER:#x}:other"),
                conflict_resources: vec![format!("{UNIV4_POOL_MANAGER:#x}:other")],
                is_standby: false,
                is_protocol: false,
                conversion: true,
                leaves_standing_position: false,
                slot_kind: "swap".into(),
                protocol_action: None,
                edge_kind: "swap".into(),
            },
        ],
    )
}

fn make_snapshot(
    topo: Arc<StaticTopology>,
    exec_epoch: u64,
    graph_gen: u64,
    block_number: u64,
    block_hash: B256,
    parent_hash: B256,
) -> Arc<BlockSnapshot> {
    let mut overlay = QuoteOverlay {
        block_number,
        block_hash,
        ..QuoteOverlay::default()
    };
    overlay.quotes.insert(
        "edge-u1-weth-usdc".into(),
        EdgeQuoteEntry {
            amount_in_raw: U256::from(20_000_000_000_000_000u64),
            amount_out_raw: U256::from(31_500_000u64),
        },
    );
    Arc::new(BlockSnapshot {
        execution_epoch: exec_epoch,
        graph_generation: graph_gen,
        block_number,
        block_hash,
        parent_hash,
        timestamp_sec: 1_798_217_555 + (block_number.saturating_sub(100)) * 12,
        base_fee_per_gas_wei: 10_000_000_000,
        next_base_fee_wei: 10_500_000_000,
        gas_limit: 36_000_000,
        gas_used: 18_000_000,
        static_topology: topo,
        quote_overlay: Arc::new(overlay),
    })
}

fn make_header(number: u64, hash: B256, parent_hash: B256) -> BlockHeaderSummary {
    BlockHeaderSummary {
        number,
        hash,
        parent_hash,
        timestamp_sec: 1_798_217_555 + (number.saturating_sub(100)) * 12,
        base_fee_per_gas_wei: 10_000_000_000,
        gas_limit: 36_000_000,
        gas_used: 18_000_000,
        slot: Some(10_000 + number),
    }
}

fn make_synthetic_probe_spec(edge_id: &str, pool: Address, is_standby: bool) -> PropAmmR2ProbeSpec {
    let mut cd = vec![0xba, 0x7c, 0x00, 0x00];
    cd.extend_from_slice(&[0u8; 96]);
    PropAmmR2ProbeSpec {
        edge_id: edge_id.into(),
        protocol: ProbeProtocol::StartupPrefixBatchProbe,
        from: format!("{BOTVM_OWNER:#x}"),
        to: format!("{BOTVM_OWNER:#x}"),
        data_hex: format!("0x{}", hex::encode(cd)),
        gas_limit: DEFAULT_STARTUP_BATCH_ITEM_GAS_CAP + 500_000,
        amount_in_raw: "20000000000000000".into(),
        pool_address: format!("{pool:#x}"),
        instance_key: format!("{pool:#x}"),
        token_in: format!("{WETH_ADDRESS:#x}"),
        token_out: format!("{USDC:#x}"),
        recorder_address: Some(format!("{ORACLE_CONTRACT:#x}")),
        diagnostic_key_hex: None,
        diagnostic_flow_hashes: vec![format!("{HASH_100:#x}"), format!("{HASH_101_A:#x}")],
        is_standby,
        slot_index: None,
        conflict_resources: vec![format!("{pool:#x}")],
    }
}

#[allow(clippy::too_many_arguments)]
fn make_stream_snapshot(
    stream_name: &str,
    connection_epoch: u64,
    seq: u64,
    target_block: u64,
    now_ms: u64,
    ttl_ms: u64,
    venues: Vec<StreamVenueSnapshot>,
    priced_addresses: Vec<String>,
    state_diff_addresses: Vec<String>,
    merged_state_diff: BTreeMap<String, BTreeMap<String, String>>,
) -> StreamFrameSnapshot {
    let slot_count: usize = merged_state_diff.values().map(BTreeMap::len).sum();
    let digest = parse_canonical_hex_diff(&merged_state_diff).compute_full_digest();
    StreamFrameSnapshot {
        stream_name: stream_name.into(),
        ws_url: "wss://example.invalid".into(),
        connection_epoch,
        seq,
        target_block: Some(target_block),
        target_slot: Some(50_000 + target_block),
        fee_recipient: Some(DEFAULT_BOMBORA_FEE_RECIPIENT.into()),
        has_trusted_metadata: true,
        received_at_ms: now_ms as f64,
        earliest_expires_at_ms: (now_ms + ttl_ms) as f64,
        active_venue_count: venues.len(),
        venues,
        priced_addresses,
        state_diff_addresses,
        withdrawn_addresses: Vec::new(),
        conflicting_addresses: Vec::new(),
        merged_state_diff,
        state_diff_digest: format!("{digest:#x}"),
        slot_count,
        venue_input_digests: None,
    }
}

// ============================================================================
// Test 1 — Deliverable 1: Atomic Block Lifecycle, Reorg Rejection & Zero-Copy ArcSwap
// ============================================================================

#[test]
fn deliverable1_atomic_block_lifecycle_reorg_and_zero_copy_arcswap() -> Result<(), String> {
    let clock = VirtualClock::new(1_798_217_560_000);
    let topo = build_synthetic_topology();
    let initial = make_snapshot(Arc::clone(&topo), 1, 1, 100, HASH_100, B256::ZERO);
    let store = Arc::new(BlockSnapshotStore::new(Arc::clone(&initial)));
    let coord = R2OverlayCoordinator::new(store);

    // Seed block 100 self-heal state so block 100 has a bounded cross-block force_refresh_key
    // AND an intra-block disabled edge!
    let commit_100 = coord.commit_block_snapshot(
        Arc::clone(&initial),
        CommitSnapshotMeta {
            refreshed_quotes: vec![RefreshedBaseQuoteEntry {
                edge_id: "edge-u1-weth-usdc".into(),
                pool_address: format!("{POOL_U1:#x}"),
                amount_in_raw: "10000".into(),
                amount_out_raw: "10000".into(),
                state_resource_keys: vec![format!("{POOL_U1:#x}")],
            }],
            ..CommitSnapshotMeta::default()
        },
    )?;
    assert!(commit_100.static_topology_ptr_reused);
    let sh_epoch_100 = commit_100.self_heal_epoch;
    coord.self_healer().record_single_leg_outcome(
        "edge-drifted-cross-block",
        sh_epoch_100,
        None,
        SingleLegProbeOutcome::ConfirmedSelfRevert {
            reason: "revert_stale".into(),
        },
    );
    assert!(coord
        .self_healer()
        .current_disabled_edges(sh_epoch_100)
        .contains("edge-drifted-cross-block"));

    // Register an active in-flight frame cancel token
    let in_flight_cancel = Arc::new(AtomicBool::new(false));
    let _cancel_guard = coord.register_active_frame_cancel(Arc::clone(&in_flight_cancel));

    // Phase 1: New head arrives at block 101 Hash-A
    let t_101a = coord.on_new_head(&make_header(101, HASH_101_A, HASH_100), &clock);
    assert!(in_flight_cancel.load(Ordering::Acquire), "active frame must be cancelled on new head");
    assert!(!coord.is_context_committed());
    assert_eq!(t_101a.execution_epoch, 2);
    assert_eq!(t_101a.force_refresh_keys.cap, SELF_HEAL_FORCE_REFRESH_CAP);
    assert!(
        t_101a
            .force_refresh_keys
            .edge_ids
            .contains(&"edge-drifted-cross-block".to_string()),
        "on_new_head must return prior block's force_refresh_keys BEFORE committing new head"
    );

    // Stale block-100 frame MUST be rejected while uncommitted!
    assert_eq!(
        coord
            .validate_frame_context(1, 100, HASH_100)
            .unwrap_err(),
        "execution_context_invalidated_or_uncommitted"
    );

    // Same-height reorg occurs BEFORE Hash-A commits: block 101 Hash-B supersedes Hash-A!
    clock.advance_ms(200);
    let t_101b = coord.on_new_head(&make_header(101, HASH_101_B, HASH_100), &clock);
    assert_eq!(t_101b.execution_epoch, 3);
    assert!(t_101b
        .force_refresh_keys
        .edge_ids
        .contains(&"edge-drifted-cross-block".to_string()));

    // Late commit for stale epoch 2 / Hash-A MUST FAIL CLOSED!
    let stale_snap_101a = Arc::new(initial.advance_with_overlay(
        t_101a.execution_epoch,
        2,
        101,
        HASH_101_A,
        HASH_100,
        1_798_217_567,
        10_500_000_000,
        11_000_000_000,
        36_000_000,
        18_000_000,
        Arc::new(QuoteOverlay {
            block_number: 101,
            block_hash: HASH_101_A,
            ..QuoteOverlay::default()
        }),
    ));
    assert!(coord
        .commit_block_snapshot(stale_snap_101a, CommitSnapshotMeta::default())
        .is_err());

    // Wrong hash even with current epoch 3 MUST FAIL CLOSED (reorg Hash-A vs Hash-B)!
    let wrong_hash_snap = Arc::new(initial.advance_with_overlay(
        t_101b.execution_epoch,
        2,
        101,
        HASH_101_A,
        HASH_100,
        1_798_217_567,
        10_500_000_000,
        11_000_000_000,
        36_000_000,
        18_000_000,
        Arc::new(QuoteOverlay::default()),
    ));
    assert!(coord
        .commit_block_snapshot(wrong_hash_snap, CommitSnapshotMeta::default())
        .is_err());

    // Valid commit for block 101 Hash-B at execution_epoch 3 SUCCEEDS atomically!
    let snap_101b = Arc::new(initial.advance_with_overlay(
        t_101b.execution_epoch,
        2,
        101,
        HASH_101_B,
        HASH_100,
        1_798_217_567,
        10_500_000_000,
        11_000_000_000,
        36_000_000,
        18_000_000,
        Arc::new(QuoteOverlay {
            block_number: 101,
            block_hash: HASH_101_B,
            ..QuoteOverlay::default()
        }),
    ));
    let commit_101b = coord.commit_block_snapshot(Arc::clone(&snap_101b), CommitSnapshotMeta::default())?;
    assert!(commit_101b.static_topology_ptr_reused, "Arc<StaticTopology> must be reused zero-copy");
    let loaded = coord.current_snapshot();
    assert!(Arc::ptr_eq(&topo, &loaded.static_topology));
    assert_eq!(loaded.block_number, 101);
    assert_eq!(loaded.block_hash, HASH_101_B);
    assert_eq!(loaded.execution_epoch, 3);

    // Intra-block temporary disabled set cleared, while cross-block bounded force_refresh_keys survived!
    assert!(coord
        .self_healer()
        .current_disabled_edges(commit_101b.self_heal_epoch)
        .is_empty());
    assert!(coord
        .self_healer()
        .force_refresh_snapshot()
        .edge_ids
        .contains(&"edge-drifted-cross-block".to_string()));

    // Frame context check accepts (3, 101, HASH_101_B) and rejects stale epoch / Hash-A!
    assert!(coord.validate_frame_context(3, 101, HASH_101_B).is_ok());
    assert_eq!(
        coord.validate_frame_context(2, 101, HASH_101_B).unwrap_err(),
        "stale_execution_epoch"
    );
    assert_eq!(
        coord.validate_frame_context(3, 101, HASH_101_A).unwrap_err(),
        "stale_or_reorged_parent_head"
    );

    Ok(())
}

// ============================================================================
// Test 2 — Deliverable 1 + R-18: Multi-Threaded Lock-Free ArcSwap Stress Test
// ============================================================================

#[test]
fn deliverable1_multithreaded_lock_free_arcswap_stress_no_deadlock() -> Result<(), String> {
    let topo = build_synthetic_topology();
    let initial = make_snapshot(Arc::clone(&topo), 1, 1, 100, HASH_100, B256::ZERO);
    let store = Arc::new(BlockSnapshotStore::new(Arc::clone(&initial)));
    let coord = Arc::new(R2OverlayCoordinator::new(store));
    let addr_index = Arc::new(StateStreamAddressIndex::from_static_topology(
        Arc::clone(&topo),
        BTreeSet::from([UNIV4_POOL_MANAGER]),
        None,
    ));
    let clock = Arc::new(VirtualClock::new(1_798_217_560_000));

    coord.overlay_store().on_stream_connect("bombora", 1);

    let stop = Arc::new(AtomicBool::new(false));
    let barrier = Arc::new(Barrier::new(10));
    let reader_ops = Arc::new(AtomicUsize::new(0));
    let commits_done = Arc::new(AtomicUsize::new(0));
    let ptr_mismatch = Arc::new(AtomicUsize::new(0));

    let mut handles = Vec::new();

    // 4 lock-free hot reader threads
    for tid in 0..4 {
        let (c, t, idx, b, s, ops, mm, clk) = (
            Arc::clone(&coord),
            Arc::clone(&topo),
            Arc::clone(&addr_index),
            Arc::clone(&barrier),
            Arc::clone(&stop),
            Arc::clone(&reader_ops),
            Arc::clone(&ptr_mismatch),
            Arc::clone(&clock),
        );
        handles.push(std::thread::spawn(move || {
            b.wait();
            let mut local_count = 0usize;
            while !s.load(Ordering::Acquire) {
                let bundle = c.current_committed_bundle();
                let snap = &bundle.snapshot;
                if !Arc::ptr_eq(&snap.static_topology, &t) {
                    mm.fetch_add(1, Ordering::Relaxed);
                }
                let _probes = c.load_registered_probes();
                let frame = make_stream_snapshot(
                    "bombora",
                    1,
                    (local_count + tid * 1000) as u64,
                    snap.block_number + 1,
                    clk.now_unix_ms(),
                    5_000,
                    vec![],
                    vec![format!("{POOL_PROP_A:#x}")],
                    vec![format!("{POOL_PROP_STANDBY:#x}")],
                    BTreeMap::new(),
                );
                let _exp = c.expand_frame_edges(&bundle, &idx, &frame, &HashMap::new(), 400);
                let _ov = c.read_fresh_overlay_validated(
                    Some("bombora"),
                    &OverlayFreshnessQuery {
                        head_number: snap.block_number,
                        head_hash: snap.block_hash,
                        graph_generation: snap.graph_generation,
                        now_ms: clk.now_unix_ms(),
                        max_age_ms: Some(10_000),
                        require_trusted_metadata: false,
                    },
                );
                local_count += 1;
            }
            ops.fetch_add(local_count, Ordering::Relaxed);
        }));
    }

    // 2 block transition writer threads (advancing blocks + simulating same-height reorgs)
    for wid in 0..2 {
        let (c, init, b, cd, clk) = (
            Arc::clone(&coord),
            Arc::clone(&initial),
            Arc::clone(&barrier),
            Arc::clone(&commits_done),
            Arc::clone(&clock),
        );
        handles.push(std::thread::spawn(move || {
            b.wait();
            for step in 0..120u64 {
                let blk = 101 + step;
                let mut hash_bytes = [0u8; 32];
                hash_bytes[0] = (wid + 1) as u8;
                hash_bytes[24..32].copy_from_slice(&blk.to_be_bytes());
                let bh = B256::from(hash_bytes);
                let tr = c.on_new_head(&make_header(blk, bh, HASH_100), clk.as_ref());
                let next_snap = Arc::new(init.advance_with_overlay(
                    tr.execution_epoch,
                    step + 2,
                    blk,
                    bh,
                    HASH_100,
                    1_798_217_555 + blk * 12,
                    10_000_000_000,
                    10_500_000_000,
                    36_000_000,
                    18_000_000,
                    Arc::new(QuoteOverlay {
                        block_number: blk,
                        block_hash: bh,
                        ..QuoteOverlay::default()
                    }),
                ));
                if c.commit_block_snapshot(next_snap, CommitSnapshotMeta::default())
                    .is_ok()
                {
                    cd.fetch_add(1, Ordering::Relaxed);
                }
            }
        }));
    }

    // 2 probe registration threads
    for pid in 0..2 {
        let (c, b, s) = (Arc::clone(&coord), Arc::clone(&barrier), Arc::clone(&stop));
        handles.push(std::thread::spawn(move || {
            b.wait();
            let mut i = 0u64;
            while !s.load(Ordering::Acquire) {
                let spec = make_synthetic_probe_spec(
                    &format!("stress-edge-{pid}-{}", i % 16),
                    POOL_PROP_A,
                    false,
                );
                let audit = c.register_probes(&[spec]);
                assert_eq!(audit.target_edges, 1);
                assert_eq!(audit.succeeded_edges, 1);
                i += 1;
            }
        }));
    }

    // 2 Bucket B overlay + self-heal writer threads
    for _ in 0..2 {
        let (c, b, s, clk) = (
            Arc::clone(&coord),
            Arc::clone(&barrier),
            Arc::clone(&stop),
            Arc::clone(&clock),
        );
        handles.push(std::thread::spawn(move || {
            b.wait();
            let mut seq = 1u64;
            while !s.load(Ordering::Acquire) {
                let snap = c.current_snapshot();
                let now_ms = clk.now_unix_ms();
                let frame = make_stream_snapshot(
                    "bombora",
                    1,
                    seq,
                    snap.block_number + 1,
                    now_ms,
                    5_000,
                    vec![StreamVenueSnapshot {
                        venue_key: "maker-1".into(),
                        quote_address: Some(format!("{POOL_PROP_A:#x}")),
                        maker: Some("maker-1".into()),
                        priced_addresses: vec![format!("{POOL_PROP_A:#x}")],
                        state_diff_addresses: vec![],
                        state_diff: BTreeMap::new(),
                        input_digest: format!("digest-{seq}"),
                        updated_at_ms: now_ms as f64,
                        expires_at_ms: (now_ms + 5_000) as f64,
                    }],
                    vec![format!("{POOL_PROP_A:#x}")],
                    vec![],
                    BTreeMap::new(),
                );
                let _ = c.overlay_store().apply_snapshot(&frame);
                let _ = c.self_healer().force_refresh_snapshot();
                seq += 1;
            }
        }));
    }

    // Wait for the 2 block transition threads (indices 4 and 5) to complete 120 transitions each,
    // then signal all other threads to stop cleanly.
    let started = Instant::now();
    // Wait for writers by joining them cleanly after removing them from handles
    let tail = handles.split_off(6);
    let writers = handles.split_off(4);
    for w in writers {
        w.join().map_err(|_| "writer thread panicked".to_string())?;
    }
    stop.store(true, Ordering::Release);
    for h in handles.into_iter().chain(tail) {
        h.join().map_err(|_| "worker thread panicked".to_string())?;
    }

    let elapsed_ms = started.elapsed().as_millis();
    assert_eq!(ptr_mismatch.load(Ordering::Relaxed), 0, "Arc<StaticTopology> MUST be reused zero-copy");
    assert!(reader_ops.load(Ordering::Relaxed) > 0);
    assert!(commits_done.load(Ordering::Relaxed) > 0);
    assert!(
        elapsed_ms < 15_000,
        "10-thread lock-free stress test took too long ({elapsed_ms} ms)"
    );
    Ok(())
}

// ============================================================================
// Test 3 — Stage 2B.1: Edge Expansion, Standby Wake, fallbackOnly & R-13
// ============================================================================

#[test]
fn stage2b_1_edge_expansion_standby_wake_fallback_exclusion_and_r13() -> Result<(), String> {
    let clock = VirtualClock::new(1_798_217_560_000);
    let topo = build_synthetic_topology();
    let initial = make_snapshot(Arc::clone(&topo), 1, 1, 100, HASH_100, B256::ZERO);
    let coord = R2OverlayCoordinator::new(Arc::new(BlockSnapshotStore::new(initial)));

    let vct = BTreeMap::from([(POOL_V4_HOOK, vec!["edge-v4-hook-pool".to_string()])]);
    let index = StateStreamAddressIndex::from_static_topology(
        Arc::clone(&topo),
        BTreeSet::from([UNIV4_POOL_MANAGER]),
        Some(&vct),
    );

    // Register probes for active, standby, and v4 hook pool
    coord.register_probes(&[
        make_synthetic_probe_spec("edge-prop-a-weth-usdc", POOL_PROP_A, false),
        make_synthetic_probe_spec("edge-prop-standby-weth-usdc", POOL_PROP_STANDBY, true),
        make_synthetic_probe_spec("edge-v4-hook-pool", UNIV4_POOL_MANAGER, false),
    ]);

    let now_ms = clock.now_unix_ms();

    // Case A: Standby edge hit by `stateDiffAddresses` ALONE + raw `fallbackOnly` UniV4 PoolManager!
    let frame_a = make_stream_snapshot(
        "bombora",
        1,
        1,
        101,
        now_ms,
        5_000,
        vec![StreamVenueSnapshot {
            venue_key: "maker-a".into(),
            quote_address: Some(format!("{POOL_PROP_A:#x}")),
            maker: Some("maker-a".into()),
            priced_addresses: vec![format!("{POOL_PROP_A:#x}"), format!("{POOL_V4_HOOK:#x}")],
            state_diff_addresses: vec![
                format!("{POOL_PROP_STANDBY:#x}"),
                format!("{UNIV4_POOL_MANAGER:#x}"),
            ],
            state_diff: BTreeMap::new(),
            input_digest: "d1".into(),
            updated_at_ms: now_ms as f64,
            expires_at_ms: (now_ms + 5_000) as f64,
        }],
        vec![format!("{POOL_PROP_A:#x}"), format!("{POOL_V4_HOOK:#x}")],
        vec![
            format!("{POOL_PROP_STANDBY:#x}"),
            format!("{UNIV4_POOL_MANAGER:#x}"),
        ],
        BTreeMap::new(),
    );
    let bundle_a = coord.current_committed_bundle();
    let exp_a = coord.expand_frame_edges(&bundle_a, &index, &frame_a, &HashMap::new(), DEFAULT_MAX_R2_PROBE_EDGES);
    assert!(
        exp_a.woken_standby_edge_ids.is_empty(),
        "R-13 VIOLATION: standby edge woken by stateDiffAddresses alone!"
    );
    assert!(!exp_a
        .diff_only_edge_ids
        .contains(&"edge-prop-standby-weth-usdc".to_string()));
    assert!(
        exp_a.excluded_fallback_only_addresses.contains(&UNIV4_POOL_MANAGER),
        "fallbackOnly singleton manager must be strictly excluded"
    );
    assert!(
        exp_a.priced_edge_ids.contains(&"edge-v4-hook-pool".to_string()),
        "hook target via verified_call_targets must still expand cleanly"
    );
    assert!(
        !exp_a.priced_edge_ids.contains(&"edge-v4-unrelated-pool".to_string())
            && !exp_a.diff_only_edge_ids.contains(&"edge-v4-unrelated-pool".to_string()),
        "unrelated UniV4 PoolManager edges must NEVER leak into expansion"
    );
    assert_eq!(exp_a.r2_cap_count(), 0);

    // Effective disabled keeps unquoted standby disabled, NEVER poisons healthy base pool `POOL_U1`!
    let fresh_a = vec![
        EdgeQuote::new("edge-prop-a-weth-usdc", U256::from(100u64), U256::from(200u64)),
        EdgeQuote::new("edge-v4-hook-pool", U256::from(100u64), U256::from(200u64)),
    ];
    let dis_a = compute_effective_disabled_edges_r13(
        index.topology_index(),
        &BTreeSet::new(),
        &exp_a,
        &fresh_a,
        index.standby_edge_ids(),
        &BTreeSet::new(),
    );
    assert!(dis_a.contains("edge-prop-standby-weth-usdc"));
    assert!(
        !dis_a.contains("edge-u1-weth-usdc"),
        "R-13 VIOLATION: healthy base public pool POOL_U1 poisoned into disabled set!"
    );
    assert!(!index.standby_edge_ids().contains("edge-u1-weth-usdc"));

    // Case B: Standby edge hit directly by `pricedAddresses` -> WOKEN!
    // AND `edge-prop-a-weth-usdc` dropped from `pricedAddresses` while STILL in `stateDiffAddresses`
    // -> must enter `suppressed_ever_priced_diff_edge_ids` AND `effective_disabled` (P0-06 / R-13)!
    let frame_b = make_stream_snapshot(
        "bombora",
        1,
        2,
        101,
        now_ms + 100,
        5_000,
        vec![StreamVenueSnapshot {
            venue_key: "maker-standby".into(),
            quote_address: Some(format!("{POOL_PROP_STANDBY:#x}")),
            maker: Some("maker-standby".into()),
            priced_addresses: vec![format!("{POOL_PROP_STANDBY:#x}")],
            state_diff_addresses: vec![format!("{POOL_PROP_A:#x}")],
            state_diff: BTreeMap::new(),
            input_digest: "d2".into(),
            updated_at_ms: (now_ms + 100) as f64,
            expires_at_ms: (now_ms + 5_100) as f64,
        }],
        vec![format!("{POOL_PROP_STANDBY:#x}")],
        vec![format!("{POOL_PROP_A:#x}")],
        BTreeMap::new(),
    );
    let bundle_b = coord.current_committed_bundle();
    let exp_b = coord.expand_frame_edges(&bundle_b, &index, &frame_b, &HashMap::new(), DEFAULT_MAX_R2_PROBE_EDGES);
    assert_eq!(
        exp_b.woken_standby_edge_ids,
        vec!["edge-prop-standby-weth-usdc".to_string()],
        "standby edge MUST wake when hit by pricedAddresses"
    );
    assert!(exp_b
        .probe_slice
        .contains(&"edge-prop-standby-weth-usdc".to_string()));
    assert!(
        exp_b
            .suppressed_ever_priced_diff_edge_ids
            .contains("edge-prop-a-weth-usdc"),
        "previously priced edge still touched by stateDiff must enter suppressed_ever_priced_diff"
    );
    let fresh_b = vec![EdgeQuote::new(
        "edge-prop-standby-weth-usdc",
        U256::from(100u64),
        U256::from(200u64),
    )];
    let dis_b = compute_effective_disabled_edges_r13(
        index.topology_index(),
        &BTreeSet::new(),
        &exp_b,
        &fresh_b,
        index.standby_edge_ids(),
        &BTreeSet::new(),
    );
    assert!(dis_b.contains("edge-prop-a-weth-usdc"));
    assert!(!dis_b.contains("edge-prop-standby-weth-usdc"));
    assert!(!dis_b.contains("edge-u1-weth-usdc"));

    // Case C: Real 178k-edge Stage 0 ReadyTopologyBundle + TouchIndex + real Stage 0 frame!
    let pkg_dir = Path::new(SEALED_PKG_DIR);
    let sel_root = selector_native_root();
    assert!(pkg_dir.is_dir(), "missing Stage 0 sealed package at {SEALED_PKG_DIR}");
    let ready_rt = load_ready_runtime(
        pkg_dir,
        &sel_root,
        &SealedPackageLoadOptions {
            expected_release_sha256: Some(EXPECTED_RELEASE_SHA256.into()),
            require_all_listed_release_files: false,
            enforce_touch_engine_fingerprint: None,
        },
        &clock,
    )?;
    assert_eq!(ready_rt.topology.static_topology.edge_count(), 178_051);
    let prod_index = StateStreamAddressIndex::from_ready_bundle(
        &ready_rt.topology,
        Some(&ready_rt.touch_index),
    );
    // UniV4 PoolManager must be identified as a fallbackOnly singleton manager!
    assert!(
        prod_index.is_fallback_only_manager(UNIV4_POOL_MANAGER),
        "UniV4 PoolManager must be a fallbackOnly singleton manager"
    );
    // Healthy base public pool POOL_U1 (Uniswap V3 USDC/WETH 500bps) is NEVER in standby_edge_ids!
    let u1_edges = ready_rt
        .topology
        .static_topology
        .edges_by_pool
        .get(&POOL_U1)
        .cloned()
        .unwrap_or_default();
    assert!(!u1_edges.is_empty(), "POOL_U1 must exist in 178k topology");
    for &idx in &u1_edges {
        let e = &ready_rt.topology.static_topology.edges[idx];
        assert!(
            !e.is_standby && !prod_index.standby_edge_ids().contains(&e.edge_id),
            "POOL_U1 edge {} must NEVER be in standby set!",
            e.edge_id
        );
    }

    // Expand real Stage 0 frame ('bombora', 1, 3691) on 178k topology -> verify r2Cap == 0!
    let stage0_pairs = load_stage0_matched_frames(STAGE0_FRAMES_0021, 26_708_683, 1)?;
    let (stage0_frame, stage0_lc) = &stage0_pairs[0];
    assert_eq!(stage0_lc.parent_block, 26_708_683);
    assert_eq!(stage0_lc.target_block, 26_708_684);
    assert!(!stage0_lc.stream_name.is_empty());
    assert!(!stage0_lc.r2_quotes.is_empty());
    let mut tracker = mev_contracts::EdgeOwnershipTracker::default();
    let prod_exp = mev_core::r2_overlay::expand_frame_edges(
        &prod_index,
        &mut tracker,
        stage0_frame,
        &HashMap::new(),
        DEFAULT_MAX_R2_PROBE_EDGES,
        |_| true,
    );
    assert_eq!(
        prod_exp.r2_cap_count(),
        0,
        "Stage 0 frame expansion must have r2Cap == 0, got {} capped",
        prod_exp.r2_cap_count()
    );
    assert!(
        !prod_exp.priced_edge_ids.is_empty(),
        "Stage 0 frame must expand non-empty priced edges"
    );

    Ok(())
}

// ============================================================================
// Test 4 — Stage 2B.2: REAL Stage 0 Parity Test (0 wei, SQLite Fixture, HOT_POOL, R-06)
// ============================================================================

#[derive(Debug, Clone)]
struct Stage0LifecycleTruth {
    stream_name: String,
    parent_block: u64,
    target_block: u64,
    r2_quotes: HashMap<String, (U256, U256, String)>,
}

fn parse_stage0_frame_value(raw: &Value) -> Result<StreamFrameSnapshot, String> {
    let mut normalized = raw.clone();
    if let Some(obj) = normalized.as_object_mut() {
        obj.entry("wsUrl".to_string())
            .or_insert_with(|| Value::String("wss://stage0-replay.local".into()));
        if let Some(vid) = obj.get("venueInputDigests").and_then(Value::as_object).cloned() {
            let pairs: Vec<Value> = vid
                .into_iter()
                .map(|(k, v)| Value::Array(vec![Value::String(k), v]))
                .collect();
            obj.insert("venueInputDigests".to_string(), Value::Array(pairs));
        }
    }
    serde_json::from_value::<StreamFrameSnapshot>(normalized)
        .map_err(|e| format!("parse_stage0_frame_value failed: {e}"))
}

fn load_stage0_matched_frames(
    jsonl_path: &str,
    target_parent_block: u64,
    max_pairs: usize,
) -> Result<Vec<(StreamFrameSnapshot, Stage0LifecycleTruth)>, String> {
    let f = File::open(jsonl_path).map_err(|e| format!("open {jsonl_path}: {e}"))?;
    let reader = BufReader::new(f);
    let mut frames: HashMap<(String, u64, u64), StreamFrameSnapshot> = HashMap::new();
    let mut matched = Vec::new();

    for line_res in reader.lines() {
        let line = line_res.map_err(|e| format!("read line: {e}"))?;
        if line.is_empty() {
            continue;
        }
        let val: Value = serde_json::from_str(&line).map_err(|e| format!("json parse: {e}"))?;
        let rec_type = val.get("type").and_then(Value::as_str).unwrap_or("");
        match rec_type {
            "frame" => {
                let pb = val.get("parentBlock").and_then(Value::as_u64).unwrap_or(0);
                if pb != target_parent_block && pb != target_parent_block.saturating_sub(1) {
                    // Keep target parent block frames plus nearby pre-cutover frames
                    let tb = val
                        .get("frame")
                        .and_then(|f| f.get("targetBlock"))
                        .and_then(Value::as_u64)
                        .unwrap_or(0);
                    if tb != target_parent_block + 1 {
                        continue;
                    }
                }
                if let Some(frame_val) = val.get("frame") {
                    if let Ok(snap) = parse_stage0_frame_value(frame_val) {
                        let key = (snap.stream_name.clone(), snap.connection_epoch, snap.seq);
                        frames.insert(key, snap);
                    }
                }
            }
            "frame_lifecycle" => {
                let pb = val.get("parentBlock").and_then(Value::as_u64).unwrap_or(0);
                if pb != target_parent_block {
                    continue;
                }
                let Some(r2_arr) = val
                    .get("recordingFacts")
                    .and_then(|rf| rf.get("r2Quotes"))
                    .and_then(Value::as_array)
                else {
                    continue;
                };
                if r2_arr.is_empty() {
                    continue;
                }
                let stream_name = val
                    .get("streamName")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let conn_ep = val
                    .get("connectionEpoch")
                    .and_then(Value::as_u64)
                    .unwrap_or(0);
                let seq = val.get("seq").and_then(Value::as_u64).unwrap_or(0);
                let tb = val.get("targetBlock").and_then(Value::as_u64).unwrap_or(0);

                let key = (stream_name.clone(), conn_ep, seq);
                let Some(snap) = frames.get(&key).cloned() else {
                    continue;
                };
                let mut r2_quotes = HashMap::new();
                for q in r2_arr {
                    let Some(eid) = q.get("edgeId").and_then(Value::as_str) else {
                        continue;
                    };
                    let src = q
                        .get("source")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    if let (Some(ai_s), Some(ao_s)) = (
                        q.get("amountIn").and_then(Value::as_str),
                        q.get("amountOut").and_then(Value::as_str),
                    ) {
                        if let (Ok(ai), Ok(ao)) = (
                            U256::from_str_radix(ai_s, 10),
                            U256::from_str_radix(ao_s, 10),
                        ) {
                            r2_quotes.insert(eid.to_string(), (ai, ao, src));
                        }
                    }
                }
                matched.push((
                    snap,
                    Stage0LifecycleTruth {
                        stream_name,
                        parent_block: pb,
                        target_block: tb,
                        r2_quotes,
                    },
                ));
                if matched.len() >= max_pairs {
                    break;
                }
            }
            _ => {}
        }
    }
    Ok(matched)
}

/// Minimal ERC-20 bytecode supporting `balanceOf(address)` (`0x70a08231`) and
/// `transfer(address,uint256)` (`0xa9059cbb`) keyed at slot `uint256(uint160(account))`.
fn build_minimal_erc20_code_stage2b() -> Vec<u8> {
    let mut code = Vec::new();
    code.extend_from_slice(&[0x60, 0x00, 0x35, 0x60, 0xe0, 0x1c]);
    code.extend_from_slice(&[0x80, 0x63, 0x70, 0xa0, 0x82, 0x31, 0x14]);
    let j_bal = code.len();
    code.extend_from_slice(&[0x61, 0x00, 0x00, 0x57]);
    code.extend_from_slice(&[0x63, 0xa9, 0x05, 0x9c, 0xbb, 0x14]);
    let j_xfr = code.len();
    code.extend_from_slice(&[0x61, 0x00, 0x00, 0x57]);
    let revert_pc = code.len() as u16;
    code.push(0x5b);
    code.extend_from_slice(&[0x60, 0x00, 0x60, 0x00, 0xfd]);

    let bal_pc = code.len() as u16;
    code.push(0x5b);
    code.extend_from_slice(&[0x60, 0x04, 0x35, 0x54]);
    code.extend_from_slice(&[0x60, 0x00, 0x52, 0x60, 0x20, 0x60, 0x00, 0xf3]);

    let xfr_pc = code.len() as u16;
    code.push(0x5b);
    code.extend_from_slice(&[0x60, 0x24, 0x35]);
    code.extend_from_slice(&[0x33, 0x54]);
    code.extend_from_slice(&[0x81, 0x81, 0x10]);
    let j_rev = code.len();
    code.extend_from_slice(&[0x61, 0x00, 0x00, 0x57]);
    code.extend_from_slice(&[0x81, 0x90, 0x03, 0x33, 0x55]);
    code.extend_from_slice(&[0x60, 0x04, 0x35, 0x80, 0x54, 0x82, 0x01, 0x90, 0x55]);
    code.extend_from_slice(&[0x60, 0x01, 0x60, 0x00, 0x52, 0x60, 0x20, 0x60, 0x00, 0xf3]);

    let patch = |buf: &mut Vec<u8>, pos: usize, pc: u16| {
        let be = pc.to_be_bytes();
        buf[pos + 1] = be[0];
        buf[pos + 2] = be[1];
    };
    patch(&mut code, j_bal, bal_pc);
    patch(&mut code, j_xfr, xfr_pc);
    patch(&mut code, j_rev, revert_pc);
    code
}

/// Minimal EVM PropAMM bytecode that reads quote output from `SLOAD(0)` and calls
/// `ERC20(token).transfer(msg.sender, amount_out)` (reverting if slot 0 is 0 or transfer fails).
fn build_slot0_erc20_payout_pool_code(token: Address) -> Vec<u8> {
    let mut code = Vec::new();
    // amt = SLOAD(0)
    code.extend_from_slice(&[0x60, 0x00, 0x54]);
    // if amt == 0 -> revert
    code.extend_from_slice(&[0x80, 0x15]);
    let j_rev1 = code.len();
    code.extend_from_slice(&[0x61, 0x00, 0x00, 0x57]);
    // mem[36..68] = amt
    code.extend_from_slice(&[0x60, 0x24, 0x52]);
    // mem[0..4] = 0xa9059cbb (transfer(address,uint256))
    code.extend_from_slice(&[0x63, 0xa9, 0x05, 0x9c, 0xbb, 0x60, 0xe0, 0x1b, 0x60, 0x00, 0x52]);
    // mem[4..36] = CALLER
    code.extend_from_slice(&[0x33, 0x60, 0x04, 0x52]);
    // CALL(gas, token, 0, 0, 0x44, 0, 0)
    code.extend_from_slice(&[0x60, 0x00, 0x60, 0x00, 0x60, 0x44, 0x60, 0x00, 0x60, 0x00]);
    code.push(0x73);
    code.extend_from_slice(token.as_slice());
    code.extend_from_slice(&[0x5a, 0xf1, 0x15]);
    let j_rev2 = code.len();
    code.extend_from_slice(&[0x61, 0x00, 0x00, 0x57]);
    code.push(0x00); // STOP
    let rev_pc = code.len() as u16;
    code.push(0x5b); // JUMPDEST
    code.extend_from_slice(&[0x60, 0x00, 0x60, 0x00, 0xfd]);
    let be = rev_pc.to_be_bytes();
    code[j_rev1 + 1] = be[0];
    code[j_rev1 + 2] = be[1];
    code[j_rev2 + 1] = be[0];
    code[j_rev2 + 2] = be[1];
    code
}

struct InMemoryHistoricalReaderStage2b {
    block_number: u64,
    block_hash: B256,
    accounts: HashMap<Address, HistoricalAccountState>,
    storage: HashMap<(Address, U256), U256>,
}

impl HistoricalStateReader for InMemoryHistoricalReaderStage2b {
    fn resolve_block_number(&self, block_hash: B256) -> Result<Option<u64>, String> {
        Ok((block_hash == self.block_hash).then_some(self.block_number))
    }

    fn read_account(
        &self,
        block_number: u64,
        block_hash: B256,
        address: Address,
    ) -> Result<Option<HistoricalAccountState>, String> {
        if block_number != self.block_number || block_hash != self.block_hash {
            return Err(format!("unexpected historical block ({block_number}, {block_hash:#x})"));
        }
        Ok(self.accounts.get(&address).cloned())
    }

    fn read_storage(
        &self,
        block_number: u64,
        block_hash: B256,
        address: Address,
        slot: U256,
    ) -> Result<U256, String> {
        if block_number != self.block_number || block_hash != self.block_hash {
            return Err(format!("unexpected historical block ({block_number}, {block_hash:#x})"));
        }
        Ok(self
            .storage
            .get(&(address, slot))
            .copied()
            .unwrap_or(U256::ZERO))
    }

    fn read_code_at_address(
        &self,
        block_number: u64,
        block_hash: B256,
        address: Address,
    ) -> Result<Bytes, String> {
        Ok(self
            .read_account(block_number, block_hash, address)?
            .and_then(|a| a.code)
            .unwrap_or_default())
    }

    fn read_block_hash(&self, block_number: u64) -> Result<B256, String> {
        if block_number == self.block_number {
            Ok(self.block_hash)
        } else {
            Ok(keccak256(block_number.to_be_bytes()))
        }
    }
}

#[test]
fn stage2b_2_historical_rpc_r2_probe_0_wei_witness_and_hot_pool() -> Result<(), String> {
    let clock = VirtualClock::new(1_798_217_560_000);
    let loopback = LoopbackRethHistoricalStateReader::default_loopback()?;
    let (live_num, live_hash) = loopback.fetch_latest_block_number_and_hash()?;
    let botvm_code = loopback
        .read_account(live_num, live_hash, BOTVM_EXECUTOR)?
        .and_then(|a| a.code)
        .filter(|b| !b.is_empty())
        .ok_or("missing live BotVM v5 bytecode on loopback Reth")?;
    let weth_code = loopback
        .read_account(live_num, live_hash, WETH_ADDRESS)?
        .and_then(|a| a.code)
        .filter(|b| !b.is_empty())
        .ok_or("missing live WETH9 bytecode on loopback Reth")?;

    let parent_block = 26_708_683u64;
    let parent_hash = HASH_100;
    let mock_out_token = address!("4444444444444444444444444444444444444444");
    let edge_a_id = "prop-edge-a-weth-out".to_string();
    let edge_b_id = "prop-edge-b-weth-out".to_string();
    let amount_in = U256::from(20_000_000_000_000_000u128); // 0.02 WETH

    let build_leg_prog = |pool: Address| -> Result<Vec<u8>, String> {
        let mut xfer_weth_cd = vec![0xa9, 0x05, 0x9c, 0xbb];
        xfer_weth_cd.extend_from_slice(&[0u8; 12]);
        xfer_weth_cd.extend_from_slice(pool.as_slice());
        xfer_weth_cd.extend_from_slice(&[0u8; 32]);
        let mut prog = BotVmRuntimeAmountProgram::new();
        prog.call(
            &format!("{WETH_ADDRESS:#x}"),
            &xfer_weth_cd,
            &RuntimeCallSpec {
                patches: vec![CallPatchSpec { offset: 36, reg: 0 }],
                ..RuntimeCallSpec::default()
            },
        )?
        .direct_call(&format!("{pool:#x}"), &[0x01])?;
        prog.bytes()
    };

    let compiled_a = compile_startup_prefix_batch_probe(
        &edge_a_id,
        POOL_PROP_A,
        &format!("{POOL_PROP_A:#x}"),
        BOTVM_EXECUTOR,
        BOTVM_OWNER,
        amount_in,
        &[StartupPrefixLegSpec {
            token_in: WETH_ADDRESS,
            token_out: mock_out_token,
            program_bytes: build_leg_prog(POOL_PROP_A)?,
        }],
        DEFAULT_STARTUP_BATCH_ITEM_GAS_CAP,
        false,
        None,
        vec![format!("{POOL_PROP_A:#x}")],
        None,
    )?;
    let compiled_b = compile_startup_prefix_batch_probe(
        &edge_b_id,
        POOL_PROP_STANDBY,
        &format!("{POOL_PROP_STANDBY:#x}"),
        BOTVM_EXECUTOR,
        BOTVM_OWNER,
        amount_in,
        &[StartupPrefixLegSpec {
            token_in: WETH_ADDRESS,
            token_out: mock_out_token,
            program_bytes: build_leg_prog(POOL_PROP_STANDBY)?,
        }],
        DEFAULT_STARTUP_BATCH_ITEM_GAS_CAP,
        false,
        None,
        vec![format!("{POOL_PROP_STANDBY:#x}")],
        None,
    )?;

    // Prepare R2 BatchProbe owner & recorder code bundles (R-12: strictly isolated from R3a!)
    let owner_batch_code = build_batch_probe_owner_code(BOTVM_EXECUTOR)?;
    let recorder_code = build_batch_recorder_code(BOTVM_EXECUTOR, BOTVM_OWNER)?;

    let split_ov = split_r2_and_r3a_overrides(
        BOTVM_OWNER,
        BOTVM_EXECUTOR,
        &[BOTVM_OWNER],
        &[HotInternalAccountOverrideWire {
            address: format!("{BOTVM_OWNER:#x}"),
            balance: Some("100000000000000000000".into()), // 100 ETH for probe funding
            nonce: None,
            code_hex: None,
            code_bundle_id: None,
            state_clear: false,
            state_diff: Vec::new(),
            is_r2_probe_only: false,
        }],
        &[HotInternalAccountOverrideWire {
            address: format!("{BOTVM_OWNER:#x}"),
            balance: None,
            nonce: None,
            code_hex: None,
            code_bundle_id: Some("batch_probe_owner".into()),
            state_clear: false,
            state_diff: Vec::new(),
            is_r2_probe_only: true,
        }],
    );
    assert!(
        split_ov
            .base_r2_overrides
            .iter()
            .any(|o| o.address == BOTVM_OWNER && o.code_bundle_id.is_some()),
        "base_r2_overrides must carry BatchProbe owner code"
    );
    assert!(
        split_ov
            .base_r3a_overrides
            .iter()
            .any(|o| o.address == BOTVM_OWNER
                && o.code_bundle_id.is_none()
                && o.inline_code.is_none()),
        "R-12 VIOLATION: base_r3a_overrides leaked BatchProbe owner code!"
    );

    // Build in-memory HistoricalStateReader with real BotVM v5 + real WETH9 + synthetic PropAMMs
    let erc20_code = Bytes::from(build_minimal_erc20_code_stage2b());
    let pool_code = Bytes::from(build_slot0_erc20_payout_pool_code(mock_out_token));
    let mut accounts = HashMap::new();
    accounts.insert(
        BOTVM_EXECUTOR,
        HistoricalAccountState {
            nonce: 1,
            balance: U256::ZERO,
            code_hash: keccak256(&botvm_code),
            code: Some(botvm_code),
        },
    );
    accounts.insert(
        BOTVM_OWNER,
        HistoricalAccountState {
            nonce: 10,
            balance: U256::from(100_000_000_000_000_000_000u128),
            code_hash: KECCAK256_EMPTY,
            code: None,
        },
    );
    accounts.insert(
        WETH_ADDRESS,
        HistoricalAccountState {
            nonce: 1,
            balance: U256::from(10_000_000_000_000_000_000_000u128),
            code_hash: keccak256(&weth_code),
            code: Some(weth_code),
        },
    );
    accounts.insert(
        mock_out_token,
        HistoricalAccountState {
            nonce: 1,
            balance: U256::ZERO,
            code_hash: keccak256(&erc20_code),
            code: Some(erc20_code),
        },
    );
    for pool in [POOL_PROP_A, POOL_PROP_STANDBY] {
        accounts.insert(
            pool,
            HistoricalAccountState {
                nonce: 1,
                balance: U256::ZERO,
                code_hash: keccak256(&pool_code),
                code: Some(pool_code.clone()),
            },
        );
    }

    let mut storage = HashMap::new();
    let pool_liquidity = U256::from(1_000_000_000_000_000_000_000_000u128);
    storage.insert(
        (mock_out_token, U256::from_be_slice(POOL_PROP_A.as_slice())),
        pool_liquidity,
    );
    storage.insert(
        (mock_out_token, U256::from_be_slice(POOL_PROP_STANDBY.as_slice())),
        pool_liquidity,
    );
    // Base block state quotes (before Frame 1 / Frame 2 diffs):
    storage.insert((POOL_PROP_A, U256::ZERO), U256::from(1_000_000_000u64));
    storage.insert((POOL_PROP_STANDBY, U256::ZERO), U256::from(2_000_000_000u64));

    let hist_reader = Arc::new(InMemoryHistoricalReaderStage2b {
        block_number: parent_block,
        block_hash: parent_hash,
        accounts,
        storage,
    });
    let state_db = Arc::new(StateDb::open_historical_rpc(
        hist_reader,
        StateDbConfig::default(),
    ));
    assert!(state_db.has_historical_reader());
    let revm_core = Arc::new(RevmCoreInner::new_inproc(state_db, hot_pool_threads())?);
    revm_core.register_code_bundle_inproc(
        "batch_probe_owner",
        &format!("0x{}", hex::encode(&owner_batch_code)),
    )?;
    revm_core.register_code_bundle_inproc(
        "default_recorder",
        &format!("0x{}", hex::encode(&recorder_code)),
    )?;

    let make_frame = |stream_name: &str,
                      seq: u64,
                      fee_recipient: Option<&str>,
                      slot_a: U256,
                      slot_b: U256|
     -> StreamFrameSnapshot {
        let mut diff_a = BTreeMap::new();
        diff_a.insert(format!("{:#066x}", U256::ZERO), format!("{slot_a:#066x}"));
        let mut diff_b = BTreeMap::new();
        diff_b.insert(format!("{:#066x}", U256::ZERO), format!("{slot_b:#066x}"));
        let mut merged_state_diff: BTreeMap<String, BTreeMap<String, String>> = BTreeMap::new();
        merged_state_diff.insert(format!("{POOL_PROP_A:#x}"), diff_a.clone());
        merged_state_diff.insert(format!("{POOL_PROP_STANDBY:#x}"), diff_b.clone());
        let mut venue_a_diff = BTreeMap::new();
        venue_a_diff.insert(format!("{POOL_PROP_A:#x}"), diff_a);
        let mut venue_b_diff = BTreeMap::new();
        venue_b_diff.insert(format!("{POOL_PROP_STANDBY:#x}"), diff_b);
        StreamFrameSnapshot {
            stream_name: stream_name.into(),
            ws_url: format!("wss://{stream_name}.local"),
            connection_epoch: 1,
            seq,
            target_block: Some(parent_block + 1),
            target_slot: Some(50_001),
            fee_recipient: fee_recipient.map(ToString::to_string),
            has_trusted_metadata: true,
            received_at_ms: 1_798_217_560_000.0,
            earliest_expires_at_ms: 1_798_217_660_000.0,
            active_venue_count: 2,
            venues: vec![
                StreamVenueSnapshot {
                    venue_key: "maker-a".into(),
                    quote_address: Some(format!("{POOL_PROP_A:#x}")),
                    maker: Some("maker-a".into()),
                    priced_addresses: vec![format!("{POOL_PROP_A:#x}")],
                    state_diff_addresses: vec![format!("{POOL_PROP_A:#x}")],
                    state_diff: venue_a_diff,
                    input_digest: format!("{:#x}", keccak256(slot_a.to_be_bytes::<32>())),
                    updated_at_ms: 1_798_217_560_000.0,
                    expires_at_ms: 1_798_217_660_000.0,
                },
                StreamVenueSnapshot {
                    venue_key: "maker-b".into(),
                    quote_address: Some(format!("{POOL_PROP_STANDBY:#x}")),
                    maker: Some("maker-b".into()),
                    priced_addresses: vec![format!("{POOL_PROP_STANDBY:#x}")],
                    state_diff_addresses: vec![format!("{POOL_PROP_STANDBY:#x}")],
                    state_diff: venue_b_diff,
                    input_digest: format!("{:#x}", keccak256(slot_b.to_be_bytes::<32>())),
                    updated_at_ms: 1_798_217_560_000.0,
                    expires_at_ms: 1_798_217_660_000.0,
                },
            ],
            priced_addresses: vec![format!("{POOL_PROP_A:#x}"), format!("{POOL_PROP_STANDBY:#x}")],
            state_diff_addresses: vec![
                format!("{POOL_PROP_A:#x}"),
                format!("{POOL_PROP_STANDBY:#x}"),
            ],
            withdrawn_addresses: Vec::new(),
            conflicting_addresses: Vec::new(),
            merged_state_diff,
            state_diff_digest: format!(
                "{:#x}",
                keccak256([slot_a.to_be_bytes::<32>(), slot_b.to_be_bytes::<32>()].concat())
            ),
            slot_count: 2,
            venue_input_digests: None,
        }
    };

    let f1_out_a = U256::from(1_250_000_000u64);
    let f1_out_b = U256::from(2_500_000_000u64);
    let f2_out_b = U256::from(3_750_000_000u64);

    let frame1 = make_frame("bombora", 3691, None, f1_out_a, f1_out_b);
    let frame2 = make_frame("bombora", 3692, None, f1_out_a, f2_out_b);
    let titan_frame = make_frame("titan-eu", 3629, None, f1_out_a, f2_out_b);

    let aligned_fee = resolve_aligned_fee_recipient(FeeRecipientSpec::DefaultCoinbase, &frame1);
    let fee_addr = resolve_canonical_fee_recipient_address(aligned_fee, &frame1.stream_name);
    assert_eq!(
        format!("{fee_addr:#x}"),
        DEFAULT_BOMBORA_FEE_RECIPIENT,
        "R-11 canonical Bombora coinbase mismatch"
    );
    let target_env = WireTargetEnv {
        number: parent_block + 1,
        timestamp: 1_798_217_600,
        gas_limit: 36_000_000,
        base_fee_per_gas: 1_000_000_000,
        fee_recipient: fee_addr,
        prevrandao: None,
        excess_blob_gas: 0,
    };

    let target_edges = vec![edge_a_id.clone(), edge_b_id.clone()];
    let mut probe_map: HashMap<String, RegisteredProbeEntry> = HashMap::new();
    probe_map.insert(
        edge_a_id.clone(),
        RegisteredProbeEntry::from_spec(&compiled_a.spec)?,
    );
    probe_map.insert(
        edge_b_id.clone(),
        RegisteredProbeEntry::from_spec(&compiled_b.spec)?,
    );

    let synth_topo = StaticTopology::build(
        1,
        "stage2b-2-hist-rpc",
        parent_hash,
        vec![
            StaticEdgeRecord {
                edge_id: edge_a_id.clone(),
                instance_key: format!("{POOL_PROP_A:#x}"),
                pool_address: POOL_PROP_A,
                token_in: WETH_ADDRESS,
                token_out: mock_out_token,
                state_resource_key: format!("{POOL_PROP_A:#x}"),
                conflict_resources: vec![format!("{POOL_PROP_A:#x}")],
                is_standby: false,
                is_protocol: false,
                conversion: true,
                leaves_standing_position: false,
                slot_kind: "swap".into(),
                protocol_action: None,
                edge_kind: "swap".into(),
            },
            StaticEdgeRecord {
                edge_id: edge_b_id.clone(),
                instance_key: format!("{POOL_PROP_STANDBY:#x}"),
                pool_address: POOL_PROP_STANDBY,
                token_in: WETH_ADDRESS,
                token_out: mock_out_token,
                state_resource_key: format!("{POOL_PROP_STANDBY:#x}"),
                conflict_resources: vec![format!("{POOL_PROP_STANDBY:#x}")],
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
    let addr_index = StateStreamAddressIndex::from_static_topology(
        synth_topo,
        BTreeSet::new(),
        None,
    );

    // Run Frame 1 strictly on `HOT_POOL` (`HotPoolTier::HighPriority`) backed by HistoricalRpc!
    let executor = R2ProbeExecutor::new(Arc::clone(&revm_core));
    let overlay_store = GuardedOverlayStore::new();
    let cancel = AtomicBool::new(false);
    let mut own_tracker = mev_contracts::EdgeOwnershipTracker::default();
    let exp1 = mev_core::r2_overlay::expand_frame_edges(
        &addr_index,
        &mut own_tracker,
        &frame1,
        &HashMap::new(),
        DEFAULT_MAX_R2_PROBE_EDGES,
        |e| probe_map.contains_key(e),
    );
    assert_eq!(exp1.r2_cap_count(), 0);

    let exec_diff_1 = parse_canonical_hex_diff(&frame1.merged_state_diff);
    let merged_ov_1 = mev_core::r2_overlay::merge_r2_overrides_with_state_diff(
        &split_ov.base_r2_overrides,
        &exec_diff_1,
    );
    let req1 = R2ProbeBatchRequest {
        chain_id: 1,
        parent_hash,
        graph_generation: 1,
        block_scope_digest: parent_hash,
        target_env: target_env.clone(),
        owner_address: BOTVM_OWNER,
        fee_recipient: aligned_fee,
        snapshot: &frame1,
        ownership: &exp1.ownership,
        exec_state_diff: &exec_diff_1,
        state_diff_digest: exec_diff_1.compute_full_digest(),
        target_edge_ids: &target_edges,
        probes: &probe_map,
        base_r2_overrides: &split_ov.base_r2_overrides,
        required_code_bundle_ids: &[WireBundleId::Text("batch_probe_owner".into())],
        default_recorder_code_bundle_id: Some(WireBundleId::Text("default_recorder".into())),
        harness_addresses: &[BOTVM_OWNER],
        deadline_ms_from_now: None,
        is_replay: true,
    };

    let out1 = executor
        .execute_batch_on_hot_pool(
            &req1,
            overlay_store.inner_store(),
            &cancel,
            || true,
            &clock,
        )
        .map_err(|e| format!("Frame 1 R2 probe failed: {e:?}"))?;

    assert!(
        out1.executed_on_hot_pool,
        "R-29 VIOLATION: R2 probe batch did not execute on mev-hot-* thread (ran on {})",
        out1.worker_thread_name
    );
    assert_eq!(out1.unwitnessed_edges, 0, "expected 0 unwitnessed R2 probes");
    assert_eq!(
        executor.sim_reject_len(),
        0,
        "zero false negative-cache poisoning on healthy PropAMM edges"
    );

    let actual_map_1: HashMap<&str, (U256, U256)> = out1
        .fresh_positive_quotes
        .iter()
        .map(|q| (q.edge_id.as_str(), (q.amount_in, q.amount_out)))
        .collect();
    assert_eq!(actual_map_1.get(edge_a_id.as_str()), Some(&(amount_in, f1_out_a)));
    assert_eq!(actual_map_1.get(edge_b_id.as_str()), Some(&(amount_in, f1_out_b)));
    for eid in &target_edges {
        assert!(
            out1.touched_accounts_by_edge
                .get(eid)
                .is_some_and(|t| !t.is_empty()),
            "R-06: Frame 1 probe for {eid} must capture non-empty touched_accounts"
        );
    }

    // Frame 2: `POOL_PROP_A` slot 0 is UNCHANGED (must hit witness cache preserving R-06 touched_accounts!),
    // while `POOL_PROP_STANDBY` slot 0 mutates `f1_out_b -> f2_out_b` (must invalidate witness & re-probe to 0 wei!).
    let exec_diff_2 = parse_canonical_hex_diff(&frame2.merged_state_diff);
    let exp2 = mev_core::r2_overlay::expand_frame_edges(
        &addr_index,
        &mut own_tracker,
        &frame2,
        &HashMap::new(),
        DEFAULT_MAX_R2_PROBE_EDGES,
        |e| probe_map.contains_key(e),
    );
    let req2 = R2ProbeBatchRequest {
        chain_id: 1,
        parent_hash,
        graph_generation: 1,
        block_scope_digest: parent_hash,
        target_env: target_env.clone(),
        owner_address: BOTVM_OWNER,
        fee_recipient: aligned_fee,
        snapshot: &frame2,
        ownership: &exp2.ownership,
        exec_state_diff: &exec_diff_2,
        state_diff_digest: exec_diff_2.compute_full_digest(),
        target_edge_ids: &target_edges,
        probes: &probe_map,
        base_r2_overrides: &split_ov.base_r2_overrides,
        required_code_bundle_ids: &[WireBundleId::Text("batch_probe_owner".into())],
        default_recorder_code_bundle_id: Some(WireBundleId::Text("default_recorder".into())),
        harness_addresses: &[BOTVM_OWNER],
        deadline_ms_from_now: None,
        is_replay: true,
    };

    let out2 = executor
        .execute_batch_on_hot_pool(
            &req2,
            overlay_store.inner_store(),
            &cancel,
            || true,
            &clock,
        )
        .map_err(|e| format!("Frame 2 R2 probe failed: {e:?}"))?;

    assert!(
        out2.cache_hits >= 1,
        "Frame 2 must hit witness cache for unchanged PropAMM edge A (got {} cache hits)",
        out2.cache_hits
    );
    assert!(
        out2.dirty_probed >= 1,
        "Frame 2 must re-probe mutated PropAMM edge B (got {} dirty probed)",
        out2.dirty_probed
    );
    let actual_map_2: HashMap<&str, (U256, U256)> = out2
        .fresh_positive_quotes
        .iter()
        .map(|q| (q.edge_id.as_str(), (q.amount_in, q.amount_out)))
        .collect();
    assert_eq!(actual_map_2.get(edge_a_id.as_str()), Some(&(amount_in, f1_out_a)));
    assert_eq!(actual_map_2.get(edge_b_id.as_str()), Some(&(amount_in, f2_out_b)));
    // R-06: EVEN ON WITNESS CACHE HIT, complete touched_accounts MUST be preserved!
    assert_eq!(
        out2.touched_accounts_by_edge.get(&edge_a_id),
        out1.touched_accounts_by_edge.get(&edge_a_id),
        "R-06 VIOLATION: witness cache hit dropped or altered touched_accounts for {edge_a_id}"
    );
    assert_eq!(
        executor.sim_reject_len(),
        0,
        "zero false negative-cache poisoning across Frame 1 & Frame 2"
    );

    // Also verify Titan-EU canonical R-11 coinbase on HOT_POOL!
    let titan_addr =
        resolve_canonical_fee_recipient_address(FeeRecipientSpec::DefaultCoinbase, "titan-eu");
    assert_eq!(format!("{titan_addr:#x}"), DEFAULT_TITAN_FEE_RECIPIENT);
    let titan_fee = resolve_aligned_fee_recipient(FeeRecipientSpec::DefaultCoinbase, &titan_frame);
    let titan_fee_addr =
        resolve_canonical_fee_recipient_address(titan_fee, &titan_frame.stream_name);
    let mut titan_env = target_env.clone();
    titan_env.fee_recipient = titan_fee_addr;
    let exec_diff_t = parse_canonical_hex_diff(&titan_frame.merged_state_diff);
    let mut titan_own = mev_contracts::EdgeOwnershipTracker::default();
    let exp_t = mev_core::r2_overlay::expand_frame_edges(
        &addr_index,
        &mut titan_own,
        &titan_frame,
        &HashMap::new(),
        DEFAULT_MAX_R2_PROBE_EDGES,
        |e| probe_map.contains_key(e),
    );
    let req_t = R2ProbeBatchRequest {
        chain_id: 1,
        parent_hash,
        graph_generation: 1,
        block_scope_digest: parent_hash,
        target_env: titan_env,
        owner_address: BOTVM_OWNER,
        fee_recipient: titan_fee,
        snapshot: &titan_frame,
        ownership: &exp_t.ownership,
        exec_state_diff: &exec_diff_t,
        state_diff_digest: exec_diff_t.compute_full_digest(),
        target_edge_ids: &target_edges,
        probes: &probe_map,
        base_r2_overrides: &split_ov.base_r2_overrides,
        required_code_bundle_ids: &[WireBundleId::Text("batch_probe_owner".into())],
        default_recorder_code_bundle_id: Some(WireBundleId::Text("default_recorder".into())),
        harness_addresses: &[BOTVM_OWNER],
        deadline_ms_from_now: None,
        is_replay: true,
    };
    let out_t = executor
        .execute_batch_on_hot_pool(
            &req_t,
            overlay_store.inner_store(),
            &cancel,
            || true,
            &clock,
        )
        .map_err(|e| format!("Titan-EU R2 probe failed: {e:?}"))?;
    assert!(out_t.executed_on_hot_pool);
    let actual_t: HashMap<&str, (U256, U256)> = out_t
        .fresh_positive_quotes
        .iter()
        .map(|q| (q.edge_id.as_str(), (q.amount_in, q.amount_out)))
        .collect();
    assert_eq!(actual_t.get(edge_a_id.as_str()), Some(&(amount_in, f1_out_a)));
    assert_eq!(actual_t.get(edge_b_id.as_str()), Some(&(amount_in, f2_out_b)));

    // End-to-end Stage 2B.4 DetachedSelfHealCoordinator::verify_suspected_edges_detached on REAL
    // BULK_POOL REVM backed by HistoricalRpc:
    let sh_coord = mev_core::r2_overlay::DetachedSelfHealCoordinator::with_defaults();
    let healthy_eid = edge_a_id.clone();
    let drifted_eid = edge_b_id.clone();
    let (h_in, h_out) = (amount_in, f1_out_a);
    let (d_in, d_out) = (amount_in, f1_out_b);
    let inflated_out = d_out.saturating_mul(U256::from(3u64)) / U256::from(2u64);
    let (_, sh_ep) = sh_coord.on_commit_block(
        parent_block,
        parent_hash,
        &[
            RefreshedBaseQuoteEntry {
                edge_id: healthy_eid.clone(),
                pool_address: format!("{:#x}", probe_map[&healthy_eid].pool_address),
                amount_in_raw: h_in.to_string(),
                amount_out_raw: h_out.to_string(),
                state_resource_keys: vec![format!("{:#x}", probe_map[&healthy_eid].pool_address)],
            },
            RefreshedBaseQuoteEntry {
                edge_id: drifted_eid.clone(),
                pool_address: format!("{:#x}", probe_map[&drifted_eid].pool_address),
                amount_in_raw: d_in.to_string(),
                amount_out_raw: inflated_out.to_string(),
                state_resource_keys: vec![format!("{:#x}", probe_map[&drifted_eid].pool_address)],
            },
        ],
        &[],
        false,
        false,
    );
    let sh_report = sh_coord.verify_suspected_edges_detached(
        &revm_core,
        &mev_core::r2_overlay::DetachedSelfHealVerifyInput {
            chain_id: 1,
            parent_hash,
            target_env,
            owner_address: BOTVM_OWNER,
            expected_self_heal_epoch: sh_ep,
            suspected_edge_ids: &BTreeSet::from([healthy_eid.clone(), drifted_eid.clone()]),
            single_leg_probes: &probe_map,
            base_quotes: &HashMap::from([
                (healthy_eid.clone(), (h_in, h_out)),
                (drifted_eid.clone(), (d_in, inflated_out)),
            ]),
            base_r2_overrides: &merged_ov_1,
            required_code_bundle_ids: &[WireBundleId::Text("batch_probe_owner".into())],
            default_recorder_code_bundle_id: Some(WireBundleId::Text("default_recorder".into())),
            harness_addresses: &[BOTVM_OWNER],
            drift_threshold_bps: 10,
        },
        None,
        None,
    )?;
    assert_eq!(sh_report.scheduled_edge_ids.len(), 2);
    assert!(
        !sh_report.disabled_edge_ids.contains(&healthy_eid)
            && !sh_report.passive_refreshed_quotes.contains_key(&healthy_eid),
        "healthy edge must NEVER be disabled or flagged drifted"
    );
    assert_eq!(
        sh_report.passive_refreshed_quotes.get(&drifted_eid),
        Some(&(d_in, d_out)),
        "drifted edge must emit exact 0-wei intra-block passive refreshed quote on BULK_POOL"
    );
    assert!(sh_report.needs_closure_bound_refresh);
    assert!(sh_report
        .force_refresh_snapshot
        .edge_ids
        .contains(&drifted_eid));

    eprintln!(
        "Stage 2B.2 HistoricalRpc 0-wei parity PASS: Bombora F1 2/2 exact (0 wei, thread={}), \
         Bombora F2 2/2 exact (cache_hits={}, witness_hits={}, dirty={}), Titan-EU 2/2 exact (0 wei), \
         BULK_POOL detached self-heal PASS",
        out1.worker_thread_name, out2.cache_hits, out2.witness_hits, out2.dirty_probed
    );
    Ok(())
}

// ============================================================================
// Test 5 — Stage 2B.2: ExecFact Negative-Cache Gate (R-05), R-12 & R-23 stale_tip
// ============================================================================

#[test]
fn stage2b_2_exec_fact_reject_cache_r12_overrides_and_r23_stale_tip() -> Result<(), String> {
    let clock = VirtualClock::new(1_798_217_560_000);
    let revm_core = Arc::new(RevmCoreInner::new_memory_only_inproc(hot_pool_threads())?);
    let executor = R2ProbeExecutor::new(Arc::clone(&revm_core));
    executor.advance_block_scope(HASH_100, 1);

    let digest = B256::repeat_byte(0xab);

    // R-05: ZeroOut, Halt (InfraError), TimedOut, NotRun, Cancelled, and unwitnessed/near-gas-cap
    // reverts MUST NEVER enter R2SimRejectCache!
    let zero_out = ExecFact::classify_revm_outcome(RevmOutcomeInput::Success {
        gross_profit_wei: U256::ZERO,
        amount_in_wei: U256::from(1_000u64),
        gas_used: 50_000,
        zero_out: true,
        pre_profit_token_balance: None,
    });
    assert!(!executor.record_reject_if_eligible(HASH_100, 1, "pool-z", digest, &zero_out, &clock));
    let halt_fact = ExecFact::classify_revm_outcome(RevmOutcomeInput::Halt {
        code: "OutOfGas".into(),
        message: "halt: OutOfGas".into(),
    });
    assert!(!executor.record_reject_if_eligible(HASH_100, 1, "pool-h", digest, &halt_fact, &clock));
    assert!(!executor.record_reject_if_eligible(
        HASH_100,
        1,
        "pool-to",
        digest,
        &ExecFact::TimedOut,
        &clock
    ));
    assert!(!executor.record_reject_if_eligible(
        HASH_100,
        1,
        "pool-nr",
        digest,
        &ExecFact::NotRun,
        &clock
    ));
    let near_cap_rev = ExecFact::classify_revm_outcome(RevmOutcomeInput::Revert {
        reason: "revert".into(),
        revert_witness_eligible: true,
        near_gas_cap: true,
        unwitnessed_account_read: false,
        touched_accounts: vec![POOL_PROP_A],
        witnessed_slots: vec![(POOL_PROP_A, B256::ZERO)],
    });
    assert!(!executor.record_reject_if_eligible(
        HASH_100,
        1,
        "pool-nc",
        digest,
        &near_cap_rev,
        &clock
    ));
    assert_eq!(executor.sim_reject_len(), 0);

    // Eligible deterministic complete-witness VerifiedRevert DOES enter R2SimRejectCache!
    let eligible_rev = ExecFact::classify_revm_outcome(RevmOutcomeInput::Revert {
        reason: "Error(INSUFFICIENT_LIQUIDITY)".into(),
        revert_witness_eligible: true,
        near_gas_cap: false,
        unwitnessed_account_read: false,
        touched_accounts: vec![POOL_PROP_A],
        witnessed_slots: vec![(POOL_PROP_A, B256::ZERO)],
    });
    assert!(executor.record_reject_if_eligible(
        HASH_100,
        1,
        "pool-ok-rev",
        digest,
        &eligible_rev,
        &clock
    ));
    assert!(executor.is_pool_rejected(HASH_100, 1, "pool-ok-rev", digest));
    // Advancing block scope clears reject cache cleanly!
    executor.advance_block_scope(HASH_101_A, 2);
    assert!(!executor.is_pool_rejected(HASH_101_A, 2, "pool-ok-rev", digest));
    assert_eq!(executor.sim_reject_len(), 0);

    // R-12 strict separation of base_r2_overrides vs base_r3a_overrides
    let shared = vec![
        HotInternalAccountOverrideWire {
            address: format!("{BOTVM_OWNER:#x}"),
            balance: Some("5000000000000000000".into()),
            nonce: Some(42),
            code_hex: Some("0x60006000fd".into()),
            code_bundle_id: None,
            state_clear: false,
            state_diff: Vec::new(),
            is_r2_probe_only: false,
        },
        HotInternalAccountOverrideWire {
            address: format!("{BOTVM_EXECUTOR:#x}"),
            balance: None,
            nonce: None,
            code_hex: None,
            code_bundle_id: Some("real_botvm_exec".into()),
            state_clear: false,
            state_diff: Vec::new(),
            is_r2_probe_only: false,
        },
        HotInternalAccountOverrideWire {
            address: format!("{ORACLE_CONTRACT:#x}"),
            balance: None,
            nonce: None,
            code_hex: Some("0x6000".into()),
            code_bundle_id: None,
            state_clear: false,
            state_diff: Vec::new(),
            is_r2_probe_only: true,
        },
    ];
    let r2_only = vec![HotInternalAccountOverrideWire {
        address: format!("{BOTVM_OWNER:#x}"),
        balance: None,
        nonce: None,
        code_hex: None,
        code_bundle_id: Some("batch_probe_owner".into()),
        state_clear: false,
        state_diff: Vec::new(),
        is_r2_probe_only: true,
    }];
    let split = split_r2_and_r3a_overrides(
        BOTVM_OWNER,
        BOTVM_EXECUTOR,
        &[BOTVM_OWNER, ORACLE_CONTRACT],
        &shared,
        &r2_only,
    );
    assert!(split.base_r2_overrides.iter().any(|o| o.address == BOTVM_OWNER
        && o.code_bundle_id == Some(WireBundleId::Text("batch_probe_owner".into()))
        && o.balance == Some(U256::from(5_000_000_000_000_000_000u128))));
    assert!(split.base_r2_overrides.iter().any(|o| o.address == ORACLE_CONTRACT));
    assert!(split.base_r3a_overrides.iter().any(|o| o.address == BOTVM_OWNER
        && o.inline_code.is_none()
        && o.code_bundle_id.is_none()
        && o.balance == Some(U256::from(5_000_000_000_000_000_000u128))
        && o.nonce == Some(42)));
    assert!(split
        .base_r3a_overrides
        .iter()
        .any(|o| o.address == BOTVM_EXECUTOR
            && o.code_bundle_id == Some(WireBundleId::Text("real_botvm_exec".into()))));
    assert!(!split
        .base_r3a_overrides
        .iter()
        .any(|o| o.address == ORACLE_CONTRACT));

    // R-23: `stale_tip:` classifies as Preempted, NEVER r2_infra_error!
    let (cls, lbl, stall) = classify_r2_probe_error("stale_tip: mdbx_behind_head", true, false);
    assert_eq!(cls, R2ProbeFailureClass::Preempted);
    assert_eq!(lbl, "preempted");
    assert_eq!(stall, StallCode::DropR2Preempted);

    // Real end-to-end R-23 check through R2ProbeExecutor against unseeded parent hash (triggers real stale_tip!)
    let spec = make_synthetic_probe_spec("e-stale", POOL_PROP_A, false);
    let reg = RegisteredProbeEntry::from_spec(&spec)?;
    let probes = HashMap::from([("e-stale".to_string(), reg)]);
    let snap = make_stream_snapshot(
        "bombora",
        1,
        1,
        101,
        clock.now_unix_ms(),
        5_000,
        vec![],
        vec![format!("{POOL_PROP_A:#x}")],
        vec![],
        BTreeMap::new(),
    );
    let empty_own = mev_contracts::FrameEdgeOwnership {
        venue_keys_by_edge: BTreeMap::new(),
        priced_edge_ids: BTreeSet::from(["e-stale".to_string()]),
        diff_only_edge_ids: Vec::new(),
        ever_priced_edge_ids: BTreeSet::new(),
        suppressed_ever_priced_diff_edge_ids: BTreeSet::new(),
    };
    let empty_diff = CanonicalStateDiff::default();
    let req = R2ProbeBatchRequest {
        chain_id: 1,
        parent_hash: HASH_102, // NOT seeded in StateDb -> triggers real `stale_tip:`!
        graph_generation: 1,
        block_scope_digest: HASH_102,
        target_env: WireTargetEnv {
            number: 103,
            timestamp: 1_798_217_600,
            gas_limit: 36_000_000,
            base_fee_per_gas: 10_000_000_000,
            fee_recipient: parse_address_strict(DEFAULT_BOMBORA_FEE_RECIPIENT).unwrap_or(Address::ZERO),
            prevrandao: None,
            excess_blob_gas: 0,
        },
        owner_address: BOTVM_OWNER,
        fee_recipient: FeeRecipientSpec::Address(
            parse_address_strict(DEFAULT_BOMBORA_FEE_RECIPIENT).unwrap_or(Address::ZERO),
        ),
        snapshot: &snap,
        ownership: &empty_own,
        exec_state_diff: &empty_diff,
        state_diff_digest: B256::ZERO,
        target_edge_ids: &["e-stale".to_string()],
        probes: &probes,
        base_r2_overrides: &[],
        required_code_bundle_ids: &[],
        default_recorder_code_bundle_id: None,
        harness_addresses: &[BOTVM_OWNER],
        deadline_ms_from_now: Some(500),
        is_replay: false,
    };
    let overlay_store = GuardedOverlayStore::new();
    let err = executor
        .execute_batch_on_hot_pool(
            &req,
            overlay_store.inner_store(),
            &AtomicBool::new(false),
            || true,
            &clock,
        )
        .expect_err("unseeded parent hash must fail with stale_tip");
    assert_eq!(err.class, R2ProbeFailureClass::Preempted);
    assert_eq!(err.outcome_label, "preempted");
    assert_ne!(err.outcome_label, "r2_infra_error");

    Ok(())
}

// ============================================================================
// Test 6 — Stage 2B.3: Authoritative QuoteVersionTracker & Guarded Bucket B OverlayStore
// ============================================================================

#[test]
fn stage2b_3_quote_versions_0_sentinel_keepalive_withdraw_and_guarded_bucket_b() -> Result<(), String>
{
    let clock = VirtualClock::new(1_798_217_560_000);
    let mut tracker = QuoteVersionTracker::new();
    tracker.on_connect(1);
    tracker.set_execution_context(HASH_100, 1, 1);

    let now0 = clock.now_unix_ms();
    let slot0 = format!("{:#x}", B256::ZERO);
    let val_a1 = format!("{:#x}", B256::repeat_byte(0x11));
    let val_a2 = format!("{:#x}", B256::repeat_byte(0x22));
    let val_oracle = format!("{:#x}", B256::repeat_byte(0x99));

    let mk_venue = |vk: &str, pool: Address, digest: &str, exp: u64| StreamVenueSnapshot {
        venue_key: vk.into(),
        quote_address: Some(format!("{pool:#x}")),
        maker: Some(vk.into()),
        priced_addresses: vec![format!("{pool:#x}")],
        state_diff_addresses: vec![format!("{pool:#x}")],
        state_diff: BTreeMap::new(),
        input_digest: digest.into(),
        updated_at_ms: now0 as f64,
        expires_at_ms: exp as f64,
    };

    // Frame 1: venue-A (pool A) + venue-B (pool B); ORACLE_CONTRACT is untouched!
    let mut diff1 = BTreeMap::new();
    diff1.insert(
        format!("{POOL_PROP_A:#x}"),
        BTreeMap::from([(slot0.clone(), val_a1.clone())]),
    );
    let snap1 = make_stream_snapshot(
        "bombora",
        1,
        1,
        101,
        now0,
        2_000,
        vec![
            mk_venue("venue-a", POOL_PROP_A, "digest-a-v1", now0 + 2_000),
            mk_venue("venue-b", POOL_PROP_STANDBY, "digest-b-v1", now0 + 2_000),
        ],
        vec![format!("{POOL_PROP_A:#x}"), format!("{POOL_PROP_STANDBY:#x}")],
        vec![format!("{POOL_PROP_A:#x}")],
        diff1.clone(),
    );
    assert_eq!(tracker.apply_snapshot(&snap1), Ok(()));
    assert_eq!(tracker.venue_version("venue-a"), Some(1));
    assert_eq!(tracker.venue_version("venue-b"), Some(1));
    assert_eq!(tracker.shared_state_version_or_sentinel(POOL_PROP_A), 1);
    assert_eq!(
        tracker.shared_state_version_or_sentinel(ORACLE_CONTRACT),
        UNTOUCHED_SHARED_STATE_VERSION_SENTINEL
    );

    // Pin ONLY venue-a + {POOL_PROP_A, ORACLE_CONTRACT} (winning wave does NOT use venue-b — R-08!)
    let ownership = mev_contracts::FrameEdgeOwnership {
        venue_keys_by_edge: BTreeMap::from([
            ("edge-a".into(), BTreeSet::from(["venue-a".into()])),
            ("edge-b".into(), BTreeSet::from(["venue-b".into()])),
        ]),
        priced_edge_ids: BTreeSet::from(["edge-a".into(), "edge-b".into()]),
        diff_only_edge_ids: Vec::new(),
        ever_priced_edge_ids: BTreeSet::from(["edge-a".into(), "edge-b".into()]),
        suppressed_ever_priced_diff_edge_ids: BTreeSet::new(),
    };
    let wave_deps = tracker
        .snapshot_dependencies_for_wave(
            &["edge-a".to_string()],
            &ownership,
            &snap1,
            &BTreeSet::from([POOL_PROP_A, ORACLE_CONTRACT]),
        )
        .ok_or("expected wave deps")?;
    assert_eq!(wave_deps.pinned_venue_versions.len(), 1);
    assert_eq!(wave_deps.pinned_venue_versions.get("venue-a"), Some(&1));
    assert_eq!(wave_deps.shared_state_versions.get(&POOL_PROP_A), Some(&1));
    assert_eq!(wave_deps.shared_state_versions.get(&ORACLE_CONTRACT), Some(&0));

    let req_v1 = QuoteDependencyValidationRequest {
        connection_epoch: 1,
        execution_epoch: Some(1),
        head_hash: Some(HASH_100),
        graph_generation: Some(1),
        target_block: Some(101),
        target_slot: Some(50_101),
        deadline_ms: Some(now0 + 10_000),
        quote_expiry_ms: None,
        require_trusted_metadata: true,
        deps: wave_deps.clone(),
    };
    assert_eq!(tracker.validate_quote_dependencies(&req_v1, now0 + 500), Ok(()));

    // Benchmark read-only validate_quote_dependencies(): MUST execute in < 1 us (< 1000 ns)
    // even in unoptimized debug builds! Take the best of 5 warm bursts to avoid OS preemption noise.
    let burst_iters = 4_000u32;
    let mut best_avg_ns = f64::INFINITY;
    for _ in 0..5 {
        let t_bench = Instant::now();
        for _ in 0..burst_iters {
            let ok = tracker.validate_quote_dependencies(&req_v1, now0 + 500);
            assert!(ok.is_ok());
        }
        let ns = t_bench.elapsed().as_nanos() as f64 / f64::from(burst_iters);
        if ns < best_avg_ns {
            best_avg_ns = ns;
        }
    }
    let avg_ns = best_avg_ns;
    assert!(
        avg_ns < 1_000.0,
        "validate_quote_dependencies exceeded < 1 us budget: {avg_ns:.1} ns/call"
    );

    // 1. Same-content keepalive renews TTL WITHOUT bumping venue_quote_version (R-09)!
    let ka = StreamKeepaliveEvent {
        stream_name: "bombora".into(),
        connection_epoch: 1,
        target_block: Some(101),
        target_slot: Some(50_101),
        received_at_ms: (now0 + 1_500) as f64,
        earliest_expires_at_ms: (now0 + 8_000) as f64,
        venue_expires_at_ms: vec![("venue-a".into(), (now0 + 8_000) as f64)],
        state_diff_digest: None,
        venue_input_digests: vec![("venue-a".into(), "digest-a-v1".into())],
    };
    assert!(tracker.apply_keepalive(&ka));
    assert_eq!(tracker.venue_version("venue-a"), Some(1), "keepalive MUST NOT bump version");
    assert_eq!(tracker.venue_expires_at_ms("venue-a"), Some(now0 + 8_000));
    assert_eq!(
        tracker.validate_quote_dependencies(&req_v1, now0 + 4_000),
        Ok(()),
        "renewed TTL must keep wave valid past original expiry"
    );

    // 2. Unrelated venue-b updates content OR withdraws -> NEVER invalidates pinned venue-a wave (R-08)!
    let snap2_unrelated = make_stream_snapshot(
        "bombora",
        1,
        2,
        101,
        now0 + 1_600,
        8_000,
        vec![
            mk_venue("venue-a", POOL_PROP_A, "digest-a-v1", now0 + 8_000),
            mk_venue("venue-b", POOL_PROP_STANDBY, "digest-b-v2-changed", now0 + 8_000),
        ],
        vec![format!("{POOL_PROP_A:#x}"), format!("{POOL_PROP_STANDBY:#x}")],
        vec![format!("{POOL_PROP_A:#x}")],
        diff1.clone(),
    );
    assert_eq!(tracker.apply_snapshot(&snap2_unrelated), Ok(()));
    assert_eq!(tracker.venue_version("venue-a"), Some(1));
    assert_eq!(tracker.venue_version("venue-b"), Some(2));
    assert_eq!(
        tracker.validate_quote_dependencies(&req_v1, now0 + 2_000),
        Ok(()),
        "R-08 VIOLATION: unrelated venue-b update invalidated pinned venue-a wave!"
    );

    // 3. R-07 0-sentinel first-write mutation on ORACLE_CONTRACT invalidates immediately!
    let mut diff_oracle_write = diff1.clone();
    diff_oracle_write.insert(
        format!("{ORACLE_CONTRACT:#x}"),
        BTreeMap::from([(slot0.clone(), val_oracle)]),
    );
    let snap3_oracle = make_stream_snapshot(
        "bombora",
        1,
        3,
        101,
        now0 + 2_100,
        8_000,
        vec![mk_venue("venue-a", POOL_PROP_A, "digest-a-v1", now0 + 8_000)],
        vec![format!("{POOL_PROP_A:#x}")],
        vec![format!("{POOL_PROP_A:#x}"), format!("{ORACLE_CONTRACT:#x}")],
        diff_oracle_write,
    );
    assert_eq!(tracker.apply_snapshot(&snap3_oracle), Ok(()));
    assert_eq!(
        tracker.validate_quote_dependencies(&req_v1, now0 + 2_200),
        Err(QuoteDependencyInvalidReason::SharedStateFirstWriteMutation),
        "R-07 VIOLATION: first-write mutation on 0-sentinel contract was missed!"
    );

    // 4. Actual content change on venue-a bumps version monotonically (1 -> 2)!
    let mut diff_a2 = BTreeMap::new();
    diff_a2.insert(
        format!("{POOL_PROP_A:#x}"),
        BTreeMap::from([(slot0.clone(), val_a2)]),
    );
    let snap4_change = make_stream_snapshot(
        "bombora",
        1,
        4,
        101,
        now0 + 2_300,
        8_000,
        vec![mk_venue("venue-a", POOL_PROP_A, "digest-a-v2", now0 + 8_000)],
        vec![format!("{POOL_PROP_A:#x}")],
        vec![format!("{POOL_PROP_A:#x}")],
        diff_a2,
    );
    assert_eq!(tracker.apply_snapshot(&snap4_change), Ok(()));
    assert_eq!(tracker.venue_version("venue-a"), Some(2));
    assert_eq!(
        tracker.validate_quote_dependencies(&req_v1, now0 + 2_400),
        Err(QuoteDependencyInvalidReason::VenueVersionChanged)
    );

    // 5. Withdrawal immediately invalidates, and re-quote with IDENTICAL digest gets version 3
    // (NEVER resurrects old version 2 bundle — R-09)!
    let deps_v2 = tracker
        .snapshot_dependencies_for_keys(
            &BTreeSet::from(["venue-a".into()]),
            &BTreeSet::from([POOL_PROP_A]),
        )
        .ok_or("expected v2 deps")?;
    let req_v2 = QuoteDependencyValidationRequest {
        deps: deps_v2,
        ..req_v1.clone()
    };
    assert_eq!(tracker.validate_quote_dependencies(&req_v2, now0 + 2_400), Ok(()));
    assert!(tracker.withdraw_venue("venue-a"));
    assert_eq!(
        tracker.validate_quote_dependencies(&req_v2, now0 + 2_450),
        Err(QuoteDependencyInvalidReason::VenueWithdrawn)
    );
    // Re-applying stale seq 4 MUST be rejected (`P0-11`)!
    assert_eq!(
        tracker.apply_snapshot(&snap4_change),
        Err(QuoteSnapshotRejectReason::StaleSnapshotSeq {
            last_seq: 4,
            snapshot_seq: 4,
        })
    );
    // Re-quote with exact same digest-a-v2 at monotonic seq 5 -> fresh version 3, NEVER revives version 2!
    let mut snap5_requote = snap4_change.clone();
    snap5_requote.seq = 5;
    assert_eq!(tracker.apply_snapshot(&snap5_requote), Ok(()));
    assert_eq!(tracker.venue_version("venue-a"), Some(3));
    assert_eq!(
        tracker.validate_quote_dependencies(&req_v2, now0 + 2_500),
        Err(QuoteDependencyInvalidReason::VenueVersionChanged),
        "R-09 VIOLATION: re-quote resurrected withdrawn bundle!"
    );

    // 6. Disconnect/reconnect invalidates prior connectionEpoch immediately!
    let check_req = QuoteDependencyCheckRequest {
        stream_name: "bombora".into(),
        target_block: 101,
        head_hash: format!("{HASH_100:#x}"),
        graph_generation: 1,
        connection_epoch: 1,
        pinned_venue_versions: vec![("venue-a".into(), 3)],
        shared_state_versions: vec![(format!("{POOL_PROP_A:#x}"), 2)],
        quote_expiry_ms: now0 + 8_000,
        frame_deadline_ms: now0 + 10_000,
        now_ms: Some(now0 + 2_500),
    };
    assert!(tracker.validate_check_request(&check_req, true, &clock).valid);
    tracker.on_disconnect(2);
    assert!(!tracker.validate_check_request(&check_req, true, &clock).valid);
    tracker.on_connect(2);
    assert_eq!(
        tracker
            .validate_check_request(&check_req, true, &clock)
            .reason
            .as_deref(),
        Some("stale_connection_epoch")
    );

    // 7. Guarded Bucket B OverlayStore (R-14): critical-section publish guard + read-side secondary validation!
    let gstore = GuardedOverlayStore::new();
    gstore.on_stream_connect("bombora", 1);
    gstore.set_execution_context_all(HASH_100, 1, 7);
    assert_eq!(gstore.apply_snapshot(&snap1), Ok(()));

    let wit_epoch = gstore.current_witness_epoch("bombora");
    let state_diff_typed = parse_canonical_hex_diff(&snap1.merged_state_diff);
    let sd_digest = state_diff_typed.compute_full_digest();
    let mk_overlay = |exec_ep: u64| PropAmmPublishedOverlay {
        stream_name: "bombora".into(),
        connection_epoch: 1,
        snapshot_seq: 1,
        head_number: 100,
        head_hash: HASH_100,
        target_block: 101,
        target_slot: Some(50_101),
        graph_generation: 1,
        fee_recipient: FeeRecipientSpec::Address(
            parse_address_strict(DEFAULT_BOMBORA_FEE_RECIPIENT).unwrap_or(Address::ZERO),
        ),
        has_trusted_metadata: true,
        state_diff_digest: sd_digest,
        merged_state_diff: state_diff_typed.clone(),
        quotes: vec![PropAmmOverlayQuote {
            edge_id: "edge-a".into(),
            amount_in: U256::from(1_000u64),
            amount_out: U256::from(2_000u64),
        }],
        disabled_edge_ids: BTreeSet::new(),
        published_at_ms: now0,
        earliest_expires_at_ms: now0 + 2_000,
        venue_expires_at_ms: BTreeMap::from([("venue-a".into(), now0 + 2_000)]),
        venue_input_digests: BTreeMap::new(),
        venue_keys_by_edge_id: BTreeMap::from([(
            "edge-a".into(),
            BTreeSet::from(["venue-a".into()]),
        )]),
        active_venue_count: 1,
        execution_epoch: exec_ep,
        pinned_venue_versions: BTreeMap::from([("venue-a".into(), 1)]),
        shared_state_versions: BTreeMap::from([(POOL_PROP_A, 1), (ORACLE_CONTRACT, 0)]),
    };

    // Guard check 1: cancel_flag == true -> REJECTED inside critical section!
    assert_eq!(
        gstore.publish_overlay_guarded(
            PropAmmPublishInput {
                resp_ok: true,
                overlay: mk_overlay(7),
            },
            wit_epoch,
            &AtomicBool::new(true),
            || 7,
            &clock,
        ),
        PublishOverlayOutcome::RejectedNotOk
    );
    // Guard check 2: superseded execution_epoch -> REJECTED inside critical section!
    assert_eq!(
        gstore.publish_overlay_guarded(
            PropAmmPublishInput {
                resp_ok: true,
                overlay: mk_overlay(7),
            },
            wit_epoch,
            &AtomicBool::new(false),
            || 8,
            &clock,
        ),
        PublishOverlayOutcome::RejectedNotOk
    );
    // Guard check 3: valid critical-section publish SUCCEEDS!
    assert_eq!(
        gstore.publish_overlay_guarded(
            PropAmmPublishInput {
                resp_ok: true,
                overlay: mk_overlay(7),
            },
            wit_epoch,
            &AtomicBool::new(false),
            || 7,
            &clock,
        ),
        PublishOverlayOutcome::Published {
            retained_quotes: 1,
            stripped_disabled_or_zero_quotes: 0,
        }
    );

    let read_q = OverlayFreshnessQuery {
        head_number: 100,
        head_hash: HASH_100,
        graph_generation: 1,
        now_ms: now0 + 500,
        max_age_ms: Some(5_000),
        require_trusted_metadata: true,
    };
    // Public Mempool / MEV-Blocker consumer reads validated overlay cleanly!
    assert!(gstore
        .read_fresh_overlay_validated(None, &read_q, 7)
        .is_some());

    // Keepalive renews TTL on both tracker and Bucket B overlay store!
    let ka_ov = PropAmmKeepaliveEvent {
        stream_name: "bombora".into(),
        connection_epoch: 1,
        target_block: Some(101),
        target_slot: Some(50_101),
        state_diff_digest: sd_digest,
        venue_input_digests: None,
        active_venue_count: 1,
        earliest_expires_at_ms: now0 + 6_000,
        venue_expires_at_ms: BTreeMap::from([("venue-a".into(), now0 + 6_000)]),
    };
    let ka_res = gstore.apply_keepalive(&ka, &ka_ov);
    assert!(matches!(
        ka_res,
        mev_revm::exec_facts::KeepaliveApplyResult::Renewed { .. }
    ));

    // Read-side secondary validation (R-14): withdrawing venue-a IMMEDIATELY hides the published
    // overlay from Public Mempool / MEV-Blocker readers even before overlay clear!
    assert!(gstore.withdraw_venue("bombora", "venue-a"));
    assert!(
        gstore.read_fresh_overlay_validated(None, &read_q, 7).is_none(),
        "R-14 VIOLATION: read-side secondary validation leaked withdrawn Bucket B overlay!"
    );

    // Witness epoch bump after disconnect rejects late publish!
    let _new_ep = gstore.on_stream_disconnect("bombora", 2);
    assert_eq!(
        gstore.publish_overlay_guarded(
            PropAmmPublishInput {
                resp_ok: true,
                overlay: mk_overlay(7),
            },
            wit_epoch, // stale witness epoch!
            &AtomicBool::new(false),
            || 7,
            &clock,
        ),
        PublishOverlayOutcome::RejectedNotOk
    );

    eprintln!("Stage 2B.3 validate_quote_dependencies avg latency: {avg_ns:.1} ns/call (< 1000 ns)");
    Ok(())
}

// ============================================================================
// Test 7 — Stage 2B.4: Detached SingleLegSelfHealer & R-22 Read-Lock Closure Refresh
// ============================================================================

#[test]
fn stage2b_4_detached_self_healer_and_r22_closure_bound_refresh() -> Result<(), String> {
    let topo = build_synthetic_topology();
    let initial = make_snapshot(Arc::clone(&topo), 1, 1, 100, HASH_100, B256::ZERO);
    let coord = R2OverlayCoordinator::new(Arc::new(BlockSnapshotStore::new(initial)));
    let sh = coord.self_healer();

    // Commit initial block 100 base quotes
    let (_, ep100) = sh.on_commit_block(
        100,
        HASH_100,
        &[
            RefreshedBaseQuoteEntry {
                edge_id: "e-healthy".into(),
                pool_address: format!("{POOL_U1:#x}"),
                amount_in_raw: "10000".into(),
                amount_out_raw: "10000".into(),
                state_resource_keys: vec![format!("{POOL_U1:#x}")],
            },
            RefreshedBaseQuoteEntry {
                edge_id: "e-downgraded".into(),
                pool_address: format!("{POOL_PROP_A:#x}"),
                amount_in_raw: "10000".into(),
                amount_out_raw: "12000".into(), // inflated stale high-spread edge!
                state_resource_keys: vec![format!("{POOL_PROP_A:#x}")],
            },
            RefreshedBaseQuoteEntry {
                edge_id: "e-revert".into(),
                pool_address: format!("{POOL_PROP_STANDBY:#x}"),
                amount_in_raw: "10000".into(),
                amount_out_raw: "11500".into(),
                state_resource_keys: vec![format!("{POOL_PROP_STANDBY:#x}")],
            },
        ],
        &[],
        false,
        false,
    );

    // 1. Healthy proven-positive pool is NEVER disabled even if later flagged!
    sh.mark_proven_positive(["e-healthy"], ep100);
    let _ = sh.record_single_leg_outcome(
        "e-healthy",
        ep100,
        Some((U256::from(10_000u64), U256::from(10_000u64))),
        SingleLegProbeOutcome::ConfirmedSelfRevert {
            reason: "spurious".into(),
        },
    );
    assert!(
        !sh.current_disabled_edges(ep100).contains("e-healthy"),
        "healthy proven-positive pool must NEVER be disabled"
    );

    // 2. Confirmed self-revert emits disabledEdgeIds + enters cross-block force_refresh_keys
    assert!(sh.record_single_leg_outcome(
        "e-revert",
        ep100,
        Some((U256::from(10_000u64), U256::from(11_500u64))),
        SingleLegProbeOutcome::ConfirmedSelfRevert {
            reason: "Error(STALE_POOL)".into(),
        },
    ));
    assert!(sh.current_disabled_edges(ep100).contains("e-revert"));

    // 3. Downward live drift emits intra-block passive refreshed quote + force_refresh_keys + triggers R-22!
    assert!(sh.record_single_leg_outcome(
        "e-downgraded",
        ep100,
        Some((U256::from(10_000u64), U256::from(12_000u64))),
        SingleLegProbeOutcome::LiveDrifted {
            amount_in: U256::from(10_000u64),
            amount_out: U256::from(9_500u64), // downgraded from 1.20 -> 0.95!
            deviation_bps: 2_083,
        },
    ));
    let passive = sh.current_passive_refreshed_quotes(ep100);
    assert_eq!(
        passive.get("e-downgraded"),
        Some(&(U256::from(10_000u64), U256::from(9_500u64)))
    );

    // 4. R-22 Read-Lock FrozenClosureTable Bound-Refresh Hook:
    // Build a real JointDfsSessionHandle with a FrozenClosureTable (slots 0, 1, 2) and refresh
    // bounds while ANOTHER thread concurrently holds `session.read()` (proving ZERO write lock!).
    let session_handle: Arc<JointDfsSessionHandle> = Arc::new(RwLock::new(JointSessionState::new()));
    let num_words_list = [
        (BigUint::from(10_000u64), BigUint::from(10_000u64)), // slot 0: T0->T1 (1.0)
        (BigUint::from(12_000u64), BigUint::from(10_000u64)), // slot 1: T1->T0 (1.2, downgraded!)
        (BigUint::from(11_500u64), BigUint::from(10_000u64)), // slot 2: T1->T0 (1.15, confirmed revert!)
    ];
    let mut bigint_words: Vec<u32> = Vec::new();
    let mut bigint_offsets: Vec<u32> = vec![0];
    for (num, den) in &num_words_list {
        for big in [num, den, num, den] {
            bigint_words.extend_from_slice(&big.to_u32_digits());
            bigint_offsets.push(bigint_words.len() as u32);
        }
    }
    {
        let mut guard = session_handle.write().unwrap_or_else(|p| p.into_inner());
        guard
            .reset_slots_slices(CompactJointSlices {
                from: &[0, 1, 1],
                to: &[1, 0, 0],
                pool: &[0, 1, 2],
                has_value: &[1, 1, 1],
                val_float: &[1.0, 1.2, 1.15],
                quote_float: &[1.0, 1.2, 1.15],
                bigint_words: &bigint_words,
                bigint_offsets: &bigint_offsets,
                token_names: vec!["T0".into(), "T1".into()],
                pools_len: 3,
                signal_buys: &[0, 1],
                signal_sells: &[0, 1],
                funding_tokens: &[0],
                funding_empty: false,
                min_spread_bps: 1.0,
                max_hops: 4.0,
                allow_repeated_pools: false,
                allow_repeated_tokens: false,
                prefix_pruning_enabled: true,
                max_prefix_drawdown_bps: 100.0,
                hop_tokens_per_step: 0.0,
                deadline_at_ms: f64::INFINITY,
                threads: 2,
                memory_limit_bytes: (64 * 1024 * 1024) as f64,
                extra_resource_offsets: None,
                extra_resource_pools: None,
                is_protocol: None,
            })
            .map_err(|e| format!("reset_slots_slices failed: {e}"))?;
        let _ = guard
            .build_frozen_closure(&[0, 1], true)
            .map_err(|e| format!("build_frozen_closure failed: {e}"))?;
    }

    let before_table = {
        let g = session_handle.read().unwrap_or_else(|p| p.into_inner());
        g.frozen_closure().ok_or("missing initial frozen closure")?
    };

    // Hold a concurrent read lock on another thread while triggering R-22 bound refresh!
    let reader_ready = Arc::new(Barrier::new(2));
    let reader_release = Arc::new(Barrier::new(2));
    let s_clone = Arc::clone(&session_handle);
    let r_ready = Arc::clone(&reader_ready);
    let r_rel = Arc::clone(&reader_release);
    let reader_thread = std::thread::spawn(move || {
        let _read_guard = s_clone.read().unwrap_or_else(|p| p.into_inner());
        r_ready.wait();
        r_rel.wait();
    });

    reader_ready.wait();
    let edge_slot_map = HashMap::from([
        ("e-healthy".into(), 0u32),
        ("e-downgraded".into(), 1u32),
        ("e-revert".into(), 2u32),
    ]);
    let base_quotes = HashMap::from([
        ("e-healthy".into(), (U256::from(10_000u64), U256::from(10_000u64))),
        ("e-downgraded".into(), (U256::from(10_000u64), U256::from(12_000u64))),
        ("e-revert".into(), (U256::from(10_000u64), U256::from(11_500u64))),
    ]);
    let refresh_out = coord.refresh_frozen_closure_bounds(&session_handle, &edge_slot_map, &base_quotes);
    reader_release.wait();
    reader_thread
        .join()
        .map_err(|_| "concurrent read-lock thread panicked".to_string())?;

    assert!(
        refresh_out.refreshed,
        "R-22 FrozenClosureTable refresh must succeed under concurrent session.read()"
    );
    assert_eq!(refresh_out.disabled_slot_count, 1);
    assert_eq!(refresh_out.downgraded_slot_count, 1);

    let after_table = {
        let g = session_handle.read().unwrap_or_else(|p| p.into_inner());
        g.frozen_closure().ok_or("missing refreshed frozen closure")?
    };
    assert!(
        !Arc::ptr_eq(&before_table, &after_table),
        "R-22 refresh must atomically swap FrozenClosureTable Arc pointer"
    );

    // 5. Enforce hard cap 2,048 on cross-block force_refresh_keys!
    for i in 0..(SELF_HEAL_FORCE_REFRESH_CAP + 40) {
        let _ = sh.record_single_leg_outcome(
            &format!("cap-test-edge-{i:04}"),
            ep100,
            None,
            SingleLegProbeOutcome::LiveDrifted {
                amount_in: U256::from(100u64),
                amount_out: U256::from(150u64),
                deviation_bps: 5_000,
            },
        );
    }
    let snap_cap = sh.force_refresh_snapshot();
    assert_eq!(snap_cap.cap, SELF_HEAL_FORCE_REFRESH_CAP);
    assert_eq!(snap_cap.edge_ids.len(), SELF_HEAL_FORCE_REFRESH_CAP);

    Ok(())
}

// ============================================================================
// Test 8 — E2E #7 (`P0-10`): Stale Commit Zero Probe/Snapshot Pollution & Empty Replace
// ============================================================================

#[test]
fn e2e7_p0_10_stale_commit_zero_probe_or_snapshot_pollution_and_empty_replace() -> Result<(), String>
{
    let clock = VirtualClock::new(1_798_217_560_000);
    let topo = build_synthetic_topology();
    let initial = make_snapshot(Arc::clone(&topo), 1, 1, 100, HASH_100, B256::ZERO);
    let store = Arc::new(BlockSnapshotStore::new(Arc::clone(&initial)));
    let coord = R2OverlayCoordinator::new(store);

    // Phase 1: Hash-A (epoch=2) starts, then same-height reorg Hash-B (epoch=3) supersedes it
    // and commits WITH probes-B!
    let tr_a = coord.on_new_head(&make_header(101, HASH_101_A, HASH_100), &clock);
    assert_eq!(tr_a.execution_epoch, 2);

    let tr_b = coord.on_new_head(&make_header(101, HASH_101_B, HASH_100), &clock);
    assert_eq!(tr_b.execution_epoch, 3);

    let probe_b = make_synthetic_probe_spec("probe-block-b", POOL_PROP_A, false);
    let snap_b = make_snapshot(
        Arc::clone(&topo),
        tr_b.execution_epoch,
        2,
        101,
        HASH_101_B,
        HASH_100,
    );
    let commit_b = coord.commit_block_snapshot(
        Arc::clone(&snap_b),
        CommitSnapshotMeta {
            prop_amm_r2_probes: vec![probe_b],
            ..CommitSnapshotMeta::default()
        },
    )?;
    assert_eq!(commit_b.block_hash, HASH_101_B);
    assert_eq!(commit_b.probe_audit.succeeded_edges, 1);

    let probes_before = coord.load_registered_probes();
    assert_eq!(probes_before.len(), 1);
    assert!(probes_before.contains_key("probe-block-b"));

    // Late stale commit from Hash-A / epoch=2 carrying `probe-stale-a` MUST FAIL CLOSED
    // with LITERALLY ZERO side effects on `registered_probes` OR `BlockSnapshot` (`P0-10`)!
    let probe_a = make_synthetic_probe_spec("probe-stale-a", POOL_PROP_STANDBY, false);
    let snap_a = make_snapshot(
        Arc::clone(&topo),
        tr_a.execution_epoch,
        2,
        101,
        HASH_101_A,
        HASH_100,
    );
    let stale_err = coord
        .commit_block_snapshot(
            snap_a,
            CommitSnapshotMeta {
                prop_amm_r2_probes: vec![probe_a.clone()],
                ..CommitSnapshotMeta::default()
            },
        )
        .expect_err("late stale Hash-A / epoch=2 commit must be rejected");
    assert!(stale_err.contains("stale execution_epoch"));

    let probes_after_stale = coord.load_registered_probes();
    assert!(
        Arc::ptr_eq(&probes_before, &probes_after_stale),
        "P0-10 VIOLATION: rejected stale commit mutated registered_probes Arc!"
    );
    assert!(probes_after_stale.contains_key("probe-block-b"));
    assert!(!probes_after_stale.contains_key("probe-stale-a"));
    assert_eq!(coord.current_snapshot().block_hash, HASH_101_B);
    assert_eq!(coord.current_execution_epoch(), 3);

    // Same-epoch conflicting Hash-A commit (even claiming epoch=3!) must ALSO fail with ZERO side effects!
    let snap_a_spoofed = make_snapshot(Arc::clone(&topo), 3, 3, 101, HASH_101_A, HASH_100);
    assert!(coord
        .commit_block_snapshot(
            snap_a_spoofed,
            CommitSnapshotMeta {
                prop_amm_r2_probes: vec![probe_a.clone()],
                ..CommitSnapshotMeta::default()
            },
        )
        .is_err());
    assert!(Arc::ptr_eq(&probes_before, &coord.load_registered_probes()));
    assert_eq!(coord.current_snapshot().block_hash, HASH_101_B);

    // Rejected authority_refresh for wrong hash MUST ALSO have ZERO probe side effects!
    let snap_auth_bad = make_snapshot(Arc::clone(&topo), 3, 3, 101, HASH_101_A, HASH_100);
    assert!(coord
        .commit_block_snapshot(
            snap_auth_bad,
            CommitSnapshotMeta {
                is_authority_refresh: true,
                prop_amm_r2_probes: vec![probe_a],
                ..CommitSnapshotMeta::default()
            },
        )
        .is_err());
    assert!(Arc::ptr_eq(&probes_before, &coord.load_registered_probes()));

    // Normal block cutover to Block 102 with EMPTY `prop_amm_r2_probes` MUST explicitly replace
    // (clear) Block 101's probes rather than leaking stale probes into Block 102 (`P0-10`)!
    let tr_102 = coord.on_new_head(&make_header(102, HASH_102, HASH_101_B), &clock);
    let snap_102 = make_snapshot(
        Arc::clone(&topo),
        tr_102.execution_epoch,
        3,
        102,
        HASH_102,
        HASH_101_B,
    );
    let commit_102 = coord.commit_block_snapshot(
        snap_102,
        CommitSnapshotMeta {
            prop_amm_r2_probes: Vec::new(),
            probe_commit_policy: Some(ProbeCommitPolicy::ReplaceAll),
            ..CommitSnapshotMeta::default()
        },
    )?;
    assert_eq!(commit_102.block_number, 102);
    assert!(
        coord.load_registered_probes().is_empty(),
        "P0-10 VIOLATION: empty probe list on block cutover failed to replace prior block probes!"
    );

    Ok(())
}

// ============================================================================
// Test 9 — E2E #7 (`P0-11`): Connection-Lifecycle-Only Epoch & Execution-Context Inheritance
// ============================================================================

#[test]
fn e2e7_p0_11_disconnect_rejects_late_epoch_and_new_tracker_inherits_context() -> Result<(), String>
{
    let clock = VirtualClock::new(1_798_217_560_000);
    let now0 = clock.now_unix_ms();
    let topo = build_synthetic_topology();
    let initial = make_snapshot(Arc::clone(&topo), 1, 1, 100, HASH_100, B256::ZERO);
    let coord = R2OverlayCoordinator::new(Arc::new(BlockSnapshotStore::new(initial)));

    let mk_frame = |stream: &str, ep: u64, seq: u64, block: u64, digest: &str| {
        make_stream_snapshot(
            stream,
            ep,
            seq,
            block,
            now0,
            5_000,
            vec![StreamVenueSnapshot {
                venue_key: "venue-a".into(),
                quote_address: Some(format!("{POOL_PROP_A:#x}")),
                maker: Some("venue-a".into()),
                priced_addresses: vec![format!("{POOL_PROP_A:#x}")],
                state_diff_addresses: vec![format!("{POOL_PROP_A:#x}")],
                state_diff: BTreeMap::new(),
                input_digest: digest.into(),
                updated_at_ms: now0 as f64,
                expires_at_ms: (now0 + 5_000) as f64,
            }],
            vec![format!("{POOL_PROP_A:#x}")],
            vec![format!("{POOL_PROP_A:#x}")],
            BTreeMap::from([(
                format!("{POOL_PROP_A:#x}"),
                BTreeMap::from([(
                    format!("{:#x}", B256::ZERO),
                    format!("{:#x}", B256::repeat_byte(0x11)),
                )]),
            )]),
        )
    };

    // 1. Connect stream "bombora" on epoch=1, apply seq=1.
    coord.overlay_store().on_stream_connect("bombora", 1);
    let frame_ep1_s1 = mk_frame("bombora", 1, 1, 101, "d1");
    assert_eq!(coord.overlay_store().apply_snapshot(&frame_ep1_s1), Ok(()));

    // Stale/duplicate seq within same epoch MUST be rejected!
    assert_eq!(
        coord.overlay_store().apply_snapshot(&frame_ep1_s1),
        Err(QuoteSnapshotRejectReason::StaleSnapshotSeq {
            last_seq: 1,
            snapshot_seq: 1,
        })
    );

    // 2. Disconnect epoch=1 -> epoch=2; late epoch=1 frame MUST BE REJECTED and NEVER resurrect tracker!
    let _ = coord.overlay_store().on_stream_disconnect("bombora", 2);
    let late_ep1_s2 = mk_frame("bombora", 1, 2, 101, "d2-late");
    assert_eq!(
        coord.overlay_store().apply_snapshot(&late_ep1_s2),
        Err(QuoteSnapshotRejectReason::StreamDisconnected)
    );
    coord
        .overlay_store()
        .with_tracker("bombora", |t| {
            assert!(!t.is_connected(), "P0-11 VIOLATION: late frame resurrected disconnected tracker!");
            assert_eq!(t.connection_epoch(), 2);
            assert!(t.venue_version("venue-a").is_none());
        })
        .ok_or("missing bombora tracker")?;

    // 3. Reconnect on epoch=2; late epoch=1 frame MUST STILL BE REJECTED with StaleConnectionEpoch!
    coord.overlay_store().on_stream_connect("bombora", 2);
    assert_eq!(
        coord.overlay_store().apply_snapshot(&late_ep1_s2),
        Err(QuoteSnapshotRejectReason::StaleConnectionEpoch {
            expected_epoch: 2,
            snapshot_epoch: 1,
        })
    );
    coord
        .overlay_store()
        .with_tracker("bombora", |t| {
            assert!(t.is_connected());
            assert_eq!(t.connection_epoch(), 2);
            assert!(t.venue_version("venue-a").is_none());
        })
        .ok_or("missing bombora tracker")?;

    // 4. Commit a new block (Block 101 / HASH_101_B / graph_gen=7 / execution_epoch=2) BEFORE
    //    brand-new stream "titan-eu" has EVER connected!
    let tr = coord.on_new_head(&make_header(101, HASH_101_B, HASH_100), &clock);
    assert_eq!(tr.execution_epoch, 2);
    let snap_101 = make_snapshot(Arc::clone(&topo), tr.execution_epoch, 7, 101, HASH_101_B, HASH_100);
    let _ = coord.commit_block_snapshot(snap_101, CommitSnapshotMeta::default())?;

    // Now create brand-new stream "titan-eu" AFTER commit_block_snapshot!
    // It MUST immediately inherit authoritative `{execution_epoch=2, head_hash=HASH_101_B, graph_generation=7}`!
    coord.overlay_store().on_stream_connect("titan-eu", 1);
    let titan_frame = mk_frame("titan-eu", 1, 1, 102, "titan-d1");
    assert_eq!(coord.overlay_store().apply_snapshot(&titan_frame), Ok(()));

    coord
        .overlay_store()
        .with_tracker("titan-eu", |t| {
            assert_eq!(t.execution_epoch(), Some(2));
            assert_eq!(t.head_hash(), Some(HASH_101_B));
            assert_eq!(t.graph_generation(), Some(7));
        })
        .ok_or("missing newly created titan-eu tracker")?;

    let deps = coord
        .overlay_store()
        .with_tracker("titan-eu", |t| {
            t.snapshot_dependencies_for_keys(
                &BTreeSet::from(["venue-a".to_string()]),
                &BTreeSet::from([POOL_PROP_A]),
            )
        })
        .flatten()
        .ok_or("missing titan-eu deps")?;
    let val_req = QuoteDependencyValidationRequest {
        connection_epoch: 1,
        execution_epoch: Some(2),
        head_hash: Some(HASH_101_B),
        graph_generation: Some(7),
        target_block: Some(102),
        target_slot: Some(50_102),
        deadline_ms: Some(now0 + 10_000),
        quote_expiry_ms: None,
        require_trusted_metadata: true,
        deps,
    };
    assert_eq!(
        coord
            .overlay_store()
            .validate_quote_dependencies("titan-eu", &val_req, &clock),
        Ok(()),
        "P0-11 VIOLATION: newly created stream tracker failed to inherit authoritative execution context!"
    );

    Ok(())
}

// ============================================================================
// Test 10 — E2E #7 (`P1-04`): Same-Pool Opposite-Direction SimRejectCache Isolation
// ============================================================================

#[test]
fn e2e7_p1_04_direction_scoped_sim_reject_cache_opposite_direction_unaffected() -> Result<(), String>
{
    let clock = VirtualClock::new(1_798_217_560_000);
    let revm_core = Arc::new(RevmCoreInner::new_memory_only_inproc(hot_pool_threads())?);
    let executor = R2ProbeExecutor::new(Arc::clone(&revm_core));
    executor.advance_block_scope(HASH_100, 1);

    let shared_pool_instance_key = format!("{POOL_PROP_A:#x}");
    let edge_a_to_b = "edge-pool-a:weth->usdc";
    let edge_b_to_a = "edge-pool-a:usdc->weth";
    let dep_digest_ab = B256::repeat_byte(0x41);
    let dep_digest_other = B256::repeat_byte(0x42);

    let deterministic_revert = ExecFact::classify_revm_outcome(RevmOutcomeInput::Revert {
        reason: "Error(ZERO_OUTPUT_DIRECTION_A_TO_B)".into(),
        revert_witness_eligible: true,
        near_gas_cap: false,
        unwitnessed_account_read: false,
        touched_accounts: vec![POOL_PROP_A],
        witnessed_slots: vec![(POOL_PROP_A, B256::ZERO)],
    });

    // Record direction-scoped revert strictly for A->B on `shared_pool_instance_key`.
    assert!(executor.record_direction_reject_if_eligible(
        HASH_100,
        1,
        edge_a_to_b,
        dep_digest_ab,
        &deterministic_revert,
        &clock,
    ));

    // A->B under the same execution dependency digest IS rejected!
    assert!(executor.is_direction_rejected(
        HASH_100,
        1,
        edge_a_to_b,
        Some(&shared_pool_instance_key),
        dep_digest_ab,
    ));

    // P1-04: Opposite direction B->A on the EXACT SAME pool & EXACT SAME digest MUST NOT be rejected!
    assert!(
        !executor.is_direction_rejected(
            HASH_100,
            1,
            edge_b_to_a,
            Some(&shared_pool_instance_key),
            dep_digest_ab,
        ),
        "P1-04 VIOLATION: A->B revert falsely rejected opposite direction B->A on same pool!"
    );

    // Whole-pool query MUST ALSO return false (single-direction evidence never poisons pool)!
    assert!(
        !executor.is_pool_rejected(HASH_100, 1, &shared_pool_instance_key, dep_digest_ab),
        "P1-04 VIOLATION: single-direction revert leaked into whole-pool rejection!"
    );

    // Different execution dependency digest for A->B MUST NOT be rejected!
    assert!(!executor.is_direction_rejected(
        HASH_100,
        1,
        edge_a_to_b,
        Some(&shared_pool_instance_key),
        dep_digest_other,
    ));

    // ONLY explicit pool-wide invalidation evidence spreads to both directions of the pool!
    assert!(executor.record_pool_wide_reject_if_eligible(
        HASH_100,
        1,
        &shared_pool_instance_key,
        dep_digest_other,
        &deterministic_revert,
        &clock,
    ));
    assert!(executor.is_pool_rejected(
        HASH_100,
        1,
        &shared_pool_instance_key,
        dep_digest_other,
    ));
    assert!(executor.is_direction_rejected(
        HASH_100,
        1,
        edge_b_to_a,
        Some(&shared_pool_instance_key),
        dep_digest_other,
    ));

    Ok(())
}

// ============================================================================
// Test 11 — D5 + P0-06: Standalone SingleLegSelfHealer Refreshing Single UnifiedEnumTable
// ============================================================================

#[test]
fn d5_p0_06_standalone_self_healer_refreshes_single_unified_enum_table() -> Result<(), String> {
    let topo = StaticTopology::build(
        1,
        "d5-p0-06-fp",
        B256::repeat_byte(0x99),
        vec![
            StaticEdgeRecord {
                edge_id: "e-weth-usdc-healthy".into(),
                pool_address: POOL_U1,
                instance_key: format!("{POOL_U1:#x}"),
                token_in: WETH_ADDRESS,
                token_out: USDC,
                state_resource_key: format!("{POOL_U1:#x}"),
                conflict_resources: vec![format!("{POOL_U1:#x}")],
                is_standby: false,
                is_protocol: false,
                conversion: true,
                leaves_standing_position: false,
                slot_kind: "swap".into(),
                protocol_action: None,
                edge_kind: "swap".into(),
            },
            StaticEdgeRecord {
                edge_id: "e-usdc-weth-downgraded".into(),
                pool_address: POOL_PROP_A,
                instance_key: format!("{POOL_PROP_A:#x}"),
                token_in: USDC,
                token_out: WETH_ADDRESS,
                state_resource_key: format!("{POOL_PROP_A:#x}"),
                conflict_resources: vec![format!("{POOL_PROP_A:#x}")],
                is_standby: false,
                is_protocol: false,
                conversion: true,
                leaves_standing_position: false,
                slot_kind: "swap".into(),
                protocol_action: None,
                edge_kind: "swap".into(),
            },
            StaticEdgeRecord {
                edge_id: "e-usdc-weth-reverted".into(),
                pool_address: POOL_PROP_STANDBY,
                instance_key: format!("{POOL_PROP_STANDBY:#x}"),
                token_in: USDC,
                token_out: WETH_ADDRESS,
                state_resource_key: format!("{POOL_PROP_STANDBY:#x}"),
                conflict_resources: vec![format!("{POOL_PROP_STANDBY:#x}")],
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
        block_number: 100,
        block_hash: HASH_100,
        ..QuoteOverlay::default()
    };
    overlay.quotes.insert(
        "e-weth-usdc-healthy".into(),
        EdgeQuoteEntry {
            amount_in_raw: U256::from(10_000u64),
            amount_out_raw: U256::from(10_000u64),
        },
    );
    overlay.quotes.insert(
        "e-usdc-weth-downgraded".into(),
        EdgeQuoteEntry {
            amount_in_raw: U256::from(10_000u64),
            amount_out_raw: U256::from(11_000u64), // stale +10%
        },
    );
    overlay.quotes.insert(
        "e-usdc-weth-reverted".into(),
        EdgeQuoteEntry {
            amount_in_raw: U256::from(10_000u64),
            amount_out_raw: U256::from(11_500u64), // stale +15%
        },
    );
    overlay.token_to_weth_ratios = BTreeMap::from([
        (WETH_ADDRESS, mev_contracts::TokenMarkRate::one()),
        (USDC, mev_contracts::TokenMarkRate::one()),
    ]);
    let snap = Arc::new(BlockSnapshot {
        execution_epoch: 1,
        graph_generation: 1,
        block_number: 100,
        block_hash: HASH_100,
        parent_hash: B256::ZERO,
        timestamp_sec: 1_798_217_555,
        base_fee_per_gas_wei: 10_000_000_000,
        next_base_fee_wei: 10_500_000_000,
        gas_limit: 36_000_000,
        gas_used: 18_000_000,
        static_topology: Arc::clone(&topo),
        quote_overlay: Arc::new(overlay),
    });

    let table = UnifiedEnumTable::from_block_snapshot(&snap, WETH_ADDRESS, true)?;
    let before_closure = table.ensure_closure(true)?;

    // Drive standalone `r2_overlay::self_healer::SingleLegSelfHealer` + `DetachedSelfHealCoordinator`.
    let standalone_healer = Arc::new(SingleLegSelfHealer::with_defaults());
    let sh_coord = mev_core::r2_overlay::DetachedSelfHealCoordinator::new(standalone_healer, 10);
    let (_, ep100) = sh_coord.on_commit_block(100, HASH_100, &[], &[], false, false);

    assert!(sh_coord.record_single_leg_outcome(
        "e-usdc-weth-downgraded",
        ep100,
        table.base_quote("e-usdc-weth-downgraded"),
        SingleLegProbeOutcome::LiveDrifted {
            amount_in: U256::from(10_000u64),
            amount_out: U256::from(9_000u64),
            deviation_bps: 1_818,
        },
    ));
    assert!(sh_coord.record_single_leg_outcome(
        "e-usdc-weth-reverted",
        ep100,
        table.base_quote("e-usdc-weth-reverted"),
        SingleLegProbeOutcome::ConfirmedSelfRevert {
            reason: "Error(STALE_POOL)".into(),
        },
    ));

    // Refresh SINGLE authoritative `UnifiedEnumTable` on BULK_POOL under concurrent read lock (R-22 + P0-06)!
    let _concurrent_reader = table.session().read().unwrap_or_else(|p| p.into_inner());
    let outcome = sh_coord.refresh_unified_enum_table_bounds(&table, ep100);
    drop(_concurrent_reader);

    assert!(outcome.refreshed);
    assert_eq!(outcome.disabled_slot_count, 1);
    assert_eq!(outcome.downgraded_slot_count, 1);

    let after_closure = table
        .load_closure()
        .ok_or("missing refreshed UnifiedEnumTable closure")?;
    assert!(
        !Arc::ptr_eq(&before_closure, &after_closure),
        "P0-06 VIOLATION: UnifiedEnumTable closure pointer was NOT atomically updated!"
    );

    Ok(())
}

// ============================================================================
// Test 12 — P0-10: Concurrent Authority Refresh G1 -> G2 Atomic Bundle Consistency
// ============================================================================

#[test]
fn e2e7_p0_10_concurrent_authority_refresh_atomic_bundle_no_mixed_g1_g2() -> Result<(), String> {
    let clock = VirtualClock::new(1_798_217_600_000);
    let topo = build_synthetic_topology();
    let initial = make_snapshot(Arc::clone(&topo), 1, 1, 100, HASH_100, B256::ZERO);
    let store = Arc::new(BlockSnapshotStore::new(Arc::clone(&initial)));
    let coord = Arc::new(R2OverlayCoordinator::new(store));

    // Commit Block 101 at execution_epoch=2, graph_generation=1 (G1) with G1 probe table.
    let tr = coord.on_new_head(&make_header(101, HASH_101_A, HASH_100), &clock);
    assert_eq!(tr.execution_epoch, 2);
    let g1_pool = Address::repeat_byte(0x01);
    let g1_probe = make_synthetic_probe_spec("probe-gen-1", g1_pool, false);
    let snap_g1 = make_snapshot(Arc::clone(&topo), 2, 1, 101, HASH_101_A, HASH_100);
    coord.commit_block_snapshot(
        snap_g1,
        CommitSnapshotMeta {
            prop_amm_r2_probes: vec![g1_probe],
            probe_commit_policy: Some(ProbeCommitPolicy::ReplaceAll),
            ..CommitSnapshotMeta::default()
        },
    )?;

    // Reject stale authority refresh rolling backwards (gen=0 < gen=1) with zero side effects.
    let snap_stale_gen = make_snapshot(Arc::clone(&topo), 2, 0, 101, HASH_101_A, HASH_100);
    assert!(coord
        .commit_block_snapshot(
            snap_stale_gen,
            CommitSnapshotMeta {
                is_authority_refresh: true,
                prop_amm_r2_probes: vec![make_synthetic_probe_spec(
                    "probe-stale-gen",
                    Address::repeat_byte(0xfe),
                    false,
                )],
                probe_commit_policy: Some(ProbeCommitPolicy::ReplaceAll),
                ..CommitSnapshotMeta::default()
            },
        )
        .is_err());

    let done = Arc::new(AtomicBool::new(false));
    let mixed_observations = Arc::new(AtomicUsize::new(0));
    let total_reads = Arc::new(AtomicUsize::new(0));
    let barrier = Arc::new(Barrier::new(5)); // 4 readers + 1 writer

    // Spawn 4 lock-free concurrent readers checking EVERY read of `current_committed_bundle()`
    // AND `collect_wave_dependency_addresses()` for strict same-generation (G_k, G_k_probes) pairing!
    let mut readers = Vec::new();
    for _ in 0..4 {
        let c = Arc::clone(&coord);
        let d = Arc::clone(&done);
        let m = Arc::clone(&mixed_observations);
        let r = Arc::clone(&total_reads);
        let b = Arc::clone(&barrier);
        readers.push(std::thread::spawn(move || {
            b.wait();
            while !d.load(Ordering::Acquire) {
                let bundle = c.current_committed_bundle();
                let g = bundle.snapshot.graph_generation;
                let expected_key = format!("probe-gen-{g}");
                let expected_pool = Address::repeat_byte((g & 0xff) as u8);
                let probes_match = bundle.execution_epoch == 2
                    && bundle.registered_probes.len() == 1
                    && bundle
                        .registered_probes
                        .get(&expected_key)
                        .is_some_and(|entry| entry.pool_address == expected_pool);
                if !probes_match {
                    m.fetch_add(1, Ordering::AcqRel);
                }
                let _deps = c.collect_wave_dependency_addresses(
                    &bundle,
                    std::slice::from_ref(&expected_key),
                    &HashMap::new(),
                );
                r.fetch_add(1, Ordering::Relaxed);
            }
        }));
    }

    barrier.wait();

    // Perform 200 back-to-back same-block, same-execution-epoch authority refreshes G1 -> G2 -> ... -> G201!
    for gen in 2u64..=201u64 {
        let pool_addr = Address::repeat_byte((gen & 0xff) as u8);
        let probe = make_synthetic_probe_spec(&format!("probe-gen-{gen}"), pool_addr, false);
        let snap = make_snapshot(Arc::clone(&topo), 2, gen, 101, HASH_101_A, HASH_100);
        coord.commit_block_snapshot(
            snap,
            CommitSnapshotMeta {
                is_authority_refresh: true,
                incremental_quotes: true,
                prop_amm_r2_probes: vec![probe],
                probe_commit_policy: Some(ProbeCommitPolicy::ReplaceAll),
                ..CommitSnapshotMeta::default()
            },
        )?;
    }

    done.store(true, Ordering::Release);
    for h in readers {
        h.join().map_err(|_| "reader thread panicked".to_string())?;
    }

    let reads = total_reads.load(Ordering::Relaxed);
    let mixed = mixed_observations.load(Ordering::Acquire);
    assert!(reads > 0, "concurrent readers must execute");
    assert_eq!(
        mixed, 0,
        "P0-10 VIOLATION: observed {mixed}/{reads} torn (G_i snapshot, G_j probes) bundles under concurrent authority refresh!"
    );

    let final_bundle = coord.current_committed_bundle();
    assert_eq!(final_bundle.snapshot.graph_generation, 201);
    assert_eq!(final_bundle.execution_epoch, 2);
    assert!(final_bundle.registered_probes.contains_key("probe-gen-201"));
    assert_eq!(final_bundle.registered_probes.len(), 1);

    Ok(())
}

// ============================================================================
// Test 13 — P0-10 Residual (Astra Exact Cross-Call Counterexample):
// `validate_frame_context()` -> `G1` bundle -> concurrent `G1 -> G2` ReplaceAll
// authority refresh -> `expand_frame_edges(&g1_bundle, ...)` &
// `collect_wave_dependency_addresses(&g1_bundle, ...)` strictly use `G1` probes!
// ============================================================================

#[test]
fn e2e7_p0_10_cross_call_validate_then_expand_strictly_uses_g1_probes_after_g2_replace_all()
-> Result<(), String> {
    let clock = VirtualClock::new(1_798_217_700_000);
    let topo = build_synthetic_topology();
    let initial = make_snapshot(Arc::clone(&topo), 1, 1, 100, HASH_100, B256::ZERO);
    let store = Arc::new(BlockSnapshotStore::new(Arc::clone(&initial)));
    let coord = R2OverlayCoordinator::new(store);
    let index = StateStreamAddressIndex::from_static_topology(
        Arc::clone(&topo),
        BTreeSet::from([UNIV4_POOL_MANAGER]),
        None,
    );

    // 1. Commit Block 101 at execution_epoch=2, graph_generation=1 (G1) with ONLY G1 probe
    //    (`edge-prop-a-weth-usdc`, NOT `edge-prop-standby-weth-usdc`).
    let tr = coord.on_new_head(&make_header(101, HASH_101_A, HASH_100), &clock);
    assert_eq!(tr.execution_epoch, 2);
    let g1_probe = make_synthetic_probe_spec("edge-prop-a-weth-usdc", POOL_PROP_A, false);
    let snap_g1 = make_snapshot(Arc::clone(&topo), 2, 1, 101, HASH_101_A, HASH_100);
    coord.commit_block_snapshot(
        snap_g1,
        CommitSnapshotMeta {
            prop_amm_r2_probes: vec![g1_probe],
            probe_commit_policy: Some(ProbeCommitPolicy::ReplaceAll),
            ..CommitSnapshotMeta::default()
        },
    )?;

    // 2. Caller validates frame context and acquires atomic `G1` `Arc<CommittedBlockBundle>`.
    let g1_bundle = coord
        .validate_frame_context(2, 101, HASH_101_A)
        .map_err(|e| format!("validate_frame_context G1 failed: {e}"))?;
    assert_eq!(g1_bundle.execution_epoch, 2);
    assert_eq!(g1_bundle.snapshot.graph_generation, 1);
    assert_eq!(g1_bundle.registered_probes.len(), 1);
    assert!(g1_bundle
        .registered_probes
        .contains_key("edge-prop-a-weth-usdc"));
    assert!(!g1_bundle
        .registered_probes
        .contains_key("edge-prop-standby-weth-usdc"));

    // 3. Concurrent intra-block authority refresh `G1 -> G2` with `ReplaceAll` replaces ALL probes
    //    with ONLY `edge-prop-standby-weth-usdc` (using distinct synthetic pool address `0x22..22`)!
    let g2_probe = make_synthetic_probe_spec("edge-prop-standby-weth-usdc", POOL_PROP_STANDBY, true);
    let snap_g2 = make_snapshot(Arc::clone(&topo), 2, 2, 101, HASH_101_A, HASH_100);
    coord.commit_block_snapshot(
        snap_g2,
        CommitSnapshotMeta {
            is_authority_refresh: true,
            incremental_quotes: true,
            prop_amm_r2_probes: vec![g2_probe],
            probe_commit_policy: Some(ProbeCommitPolicy::ReplaceAll),
            ..CommitSnapshotMeta::default()
        },
    )?;

    // Confirm coordinator's live bundle is now strictly G2 (no G1 probe remaining).
    let g2_bundle = coord
        .validate_frame_context(2, 101, HASH_101_A)
        .map_err(|e| format!("validate_frame_context G2 failed: {e}"))?;
    assert_eq!(g2_bundle.snapshot.graph_generation, 2);
    assert!(!g2_bundle
        .registered_probes
        .contains_key("edge-prop-a-weth-usdc"));
    assert!(g2_bundle
        .registered_probes
        .contains_key("edge-prop-standby-weth-usdc"));

    // 4. Caller now invokes `expand_frame_edges(&g1_bundle, ...)` AND
    //    `collect_wave_dependency_addresses(&g1_bundle, ...)` on a frame referencing BOTH pools!
    //    MUST strictly use G1 probes matching G1 snapshot (ZERO mixed G1 snapshot + G2 probes)!
    let now_ms = clock.now_unix_ms();
    let frame = make_stream_snapshot(
        "bombora",
        1,
        1,
        102,
        now_ms,
        5_000,
        vec![StreamVenueSnapshot {
            venue_key: "maker-cross-call".into(),
            quote_address: Some(format!("{POOL_PROP_A:#x}")),
            maker: Some("maker-cross-call".into()),
            priced_addresses: vec![
                format!("{POOL_PROP_A:#x}"),
                format!("{POOL_PROP_STANDBY:#x}"),
            ],
            state_diff_addresses: vec![],
            state_diff: BTreeMap::new(),
            input_digest: "d-cross".into(),
            updated_at_ms: now_ms as f64,
            expires_at_ms: (now_ms + 5_000) as f64,
        }],
        vec![
            format!("{POOL_PROP_A:#x}"),
            format!("{POOL_PROP_STANDBY:#x}"),
        ],
        vec![],
        BTreeMap::new(),
    );

    let exp_g1 = coord.expand_frame_edges(
        &g1_bundle,
        &index,
        &frame,
        &HashMap::new(),
        DEFAULT_MAX_R2_PROBE_EDGES,
    );
    assert_eq!(
        exp_g1.registered_probe_edge_ids,
        vec!["edge-prop-a-weth-usdc".to_string()],
        "P0-10 VIOLATION: expand_frame_edges(&g1_bundle) mixed G2 probe table into G1 frame!"
    );
    assert_eq!(
        exp_g1.missing_probe_edge_ids,
        vec!["edge-prop-standby-weth-usdc".to_string()],
        "P0-10 VIOLATION: G2-only probe leaked into G1 bundle expansion!"
    );

    // Dependency address resolution against `g1_bundle` strictly reads G1's registered probes only!
    let custom_g1_probe_only = make_synthetic_probe_spec(
        "virtual-gen-probe",
        Address::repeat_byte(0x91),
        false,
    );
    let custom_g2_probe_only = make_synthetic_probe_spec(
        "virtual-gen-probe",
        Address::repeat_byte(0x92),
        false,
    );
    let tr_102 = coord.on_new_head(&make_header(102, HASH_102, HASH_101_A), &clock);
    coord.commit_block_snapshot(
        make_snapshot(
            Arc::clone(&topo),
            tr_102.execution_epoch,
            1,
            102,
            HASH_102,
            HASH_101_A,
        ),
        CommitSnapshotMeta {
            prop_amm_r2_probes: vec![custom_g1_probe_only],
            probe_commit_policy: Some(ProbeCommitPolicy::ReplaceAll),
            ..CommitSnapshotMeta::default()
        },
    )?;
    let b102_g1 = coord
        .validate_frame_context(tr_102.execution_epoch, 102, HASH_102)
        .map_err(|e| format!("validate 102 G1 failed: {e}"))?;
    coord.commit_block_snapshot(
        make_snapshot(
            Arc::clone(&topo),
            tr_102.execution_epoch,
            2,
            102,
            HASH_102,
            HASH_101_A,
        ),
        CommitSnapshotMeta {
            is_authority_refresh: true,
            prop_amm_r2_probes: vec![custom_g2_probe_only],
            probe_commit_policy: Some(ProbeCommitPolicy::ReplaceAll),
            ..CommitSnapshotMeta::default()
        },
    )?;
    let b102_g2 = coord
        .validate_frame_context(tr_102.execution_epoch, 102, HASH_102)
        .map_err(|e| format!("validate 102 G2 failed: {e}"))?;

    let deps_g1 = coord.collect_wave_dependency_addresses(
        &b102_g1,
        &["virtual-gen-probe".to_string()],
        &HashMap::new(),
    );
    assert!(deps_g1.contains(&Address::repeat_byte(0x91)));
    assert!(
        !deps_g1.contains(&Address::repeat_byte(0x92)),
        "P0-10 VIOLATION: collect_wave_dependency_addresses(&b102_g1) leaked G2 probe address!"
    );

    let deps_g2 = coord.collect_wave_dependency_addresses(
        &b102_g2,
        &["virtual-gen-probe".to_string()],
        &HashMap::new(),
    );
    assert!(deps_g2.contains(&Address::repeat_byte(0x92)));
    assert!(!deps_g2.contains(&Address::repeat_byte(0x91)));

    // Confirm `expand_frame_edges(&g2_bundle, ...)` strictly uses G2's probe (`edge-prop-standby-weth-usdc`).
    let exp_g2 = coord.expand_frame_edges(
        &g2_bundle,
        &index,
        &frame,
        &HashMap::new(),
        DEFAULT_MAX_R2_PROBE_EDGES,
    );
    assert_eq!(
        exp_g2.registered_probe_edge_ids,
        vec!["edge-prop-standby-weth-usdc".to_string()],
        "expand_frame_edges(&g2_bundle) must strictly use G2 probes"
    );
    assert_eq!(
        exp_g2.missing_probe_edge_ids,
        vec!["edge-prop-a-weth-usdc".to_string()],
        "expand_frame_edges(&g2_bundle) must not see G1-only probes"
    );

    Ok(())
}

/// Stage 7A / R0-B Mandatory Concurrency Contract (migrated off deleted `hot_pipeline.rs` onto
/// canonical `R2OverlayCoordinator` + `StateStreamAddressIndex`):
/// Concurrent R2 frame validation/expansion + self-heal snapshots vs live probe registration and
/// intra-block authority refreshes MUST NEVER deadlock or stall (< 10s).
#[test]
fn concurrent_r2_enum_and_probe_registration_never_deadlocks() {
    let clock = VirtualClock::new(1_798_300_005_000);
    let topo = build_synthetic_topology();
    let init_snap = make_snapshot(Arc::clone(&topo), 1, 1, 100, HASH_100, B256::ZERO);
    let store = Arc::new(BlockSnapshotStore::new(init_snap));
    let coord = Arc::new(R2OverlayCoordinator::new(store));
    let index = Arc::new(StateStreamAddressIndex::from_static_topology(
        Arc::clone(&topo),
        BTreeSet::from([UNIV4_POOL_MANAGER]),
        None,
    ));

    let tr = coord.on_new_head(&make_header(100, HASH_100, B256::ZERO), &clock);
    coord
        .commit_block_snapshot(
            make_snapshot(
                Arc::clone(&topo),
                tr.execution_epoch,
                1,
                100,
                HASH_100,
                B256::ZERO,
            ),
            CommitSnapshotMeta {
                prop_amm_r2_probes: vec![make_synthetic_probe_spec(
                    "edge-prop-a-weth-usdc",
                    POOL_PROP_A,
                    false,
                )],
                probe_commit_policy: Some(ProbeCommitPolicy::ReplaceAll),
                ..CommitSnapshotMeta::default()
            },
        )
        .expect("initial commit");

    let t0 = Instant::now();
    let mut threads = Vec::new();
    for worker_id in 0..3u64 {
        let c = Arc::clone(&coord);
        let idx = Arc::clone(&index);
        let ep = tr.execution_epoch;
        threads.push(std::thread::spawn(move || {
            for seq in 1..=60u64 {
                if let Ok(bundle) = c.validate_frame_context(ep, 100, HASH_100) {
                    let frame = make_stream_snapshot(
                        "bombora",
                        1,
                        seq + worker_id * 100,
                        101,
                        1_798_300_005_000 + seq,
                        5_000,
                        vec![],
                        vec![format!("{POOL_PROP_A:#x}")],
                        vec![format!("{POOL_PROP_STANDBY:#x}")],
                        BTreeMap::new(),
                    );
                    let _ = c.expand_frame_edges(
                        &bundle,
                        &idx,
                        &frame,
                        &HashMap::new(),
                        DEFAULT_MAX_R2_PROBE_EDGES,
                    );
                    let _ = c.self_healer().force_refresh_snapshot();
                }
            }
        }));
    }
    {
        let c = Arc::clone(&coord);
        let topo_w = Arc::clone(&topo);
        let ep = tr.execution_epoch;
        threads.push(std::thread::spawn(move || {
            for i in 1..=60u64 {
                let mut sp = make_synthetic_probe_spec(
                    &format!("edge-conc-{i}"),
                    POOL_PROP_STANDBY,
                    i % 2 == 0,
                );
                sp.slot_index = Some(i as u32);
                let _ = c.register_probes(&[sp]);
                let _ = c.commit_block_snapshot(
                    make_snapshot(Arc::clone(&topo_w), ep, i + 1, 100, HASH_100, B256::ZERO),
                    CommitSnapshotMeta {
                        is_authority_refresh: true,
                        incremental_quotes: true,
                        ..CommitSnapshotMeta::default()
                    },
                );
            }
        }));
    }

    for h in threads {
        h.join().expect("concurrency worker must not panic");
    }
    assert!(
        t0.elapsed() < std::time::Duration::from_secs(10),
        "ABBA deadlock or stall detected across concurrent R2 expansion & probe registration"
    );
}

/// Stage 7A / R-23 Mandatory Stale-Tip Contract (migrated off deleted `hot_pipeline.rs` onto
/// canonical `r2_overlay::classify_r2_probe_error` + `R2OverlayCoordinator`):
/// `stale_tip:` and superseded-context failures MUST classify as `Preempted` / `preempted` /
/// `StallCode::DropR2Preempted`, NEVER as `r2_infra_error`.
#[test]
fn r23_stale_tip_classified_as_preempted_never_r2_infra_error() {
    let (cls, outcome, stall) =
        classify_r2_probe_error("stale_tip:parent=0xaaaa,mdbx_block=26708683", true, false);
    assert_eq!(cls, R2ProbeFailureClass::Preempted);
    assert_eq!(outcome, "preempted");
    assert_eq!(stall, StallCode::DropR2Preempted);

    let (cls_parent, outcome_parent, stall_parent) = classify_r2_probe_error(
        "parent_state_unavailable:stale_tip:parent=0xbbbb,mdbx_block=0",
        true,
        false,
    );
    assert_eq!(cls_parent, R2ProbeFailureClass::Preempted);
    assert_eq!(outcome_parent, "preempted");
    assert_eq!(stall_parent, StallCode::DropR2Preempted);

    let (cls_superseded, outcome_superseded, stall_superseded) =
        classify_r2_probe_error("mdbx_read_txn_error: io_fault", false, false);
    assert_eq!(cls_superseded, R2ProbeFailureClass::Preempted);
    assert_eq!(outcome_superseded, "preempted");
    assert_eq!(stall_superseded, StallCode::DropR2Preempted);

    let (cls_err, outcome_err, stall_err) =
        classify_r2_probe_error("mdbx_read_txn_error: io_fault", true, false);
    assert_eq!(cls_err, R2ProbeFailureClass::InfraError);
    assert_eq!(outcome_err, "r2_infra_error");
    assert_eq!(stall_err, StallCode::OtherRpcError);
    assert_ne!(outcome, "r2_infra_error");
}

/// C8 Fix 2B test:
/// - `hop_diagnostic_slot()` matches `keccak256("BotVM.runtime.hop.diagnostic.key.v1")` and
///   `generate_probe_diagnostic_key()` returns distinct non-zero 32-byte CSPRNG keys.
/// - `R2ProbeExecutor` stores per-stream `Arc<Mutex<NativeWitnessQuoteCache>>` so concurrent
///   `bombora` and `titan-eu` batches isolate witnesses (`R-04`) without cross-stream lock sharing.
/// - Outer EVM `Halt` (`0xfe` INVALID) NEVER enters negative witness cache or `R2SimRejectCache` (`R-05`).
#[test]
fn c8_fix2b_per_stream_witness_caches_and_r05_halt_isolation() -> Result<(), String> {
    let expected_slot = alloy_primitives::keccak256(b"BotVM.runtime.hop.diagnostic.key.v1");
    assert_eq!(
        mev_core::r2_overlay::probe_exec::hop_diagnostic_slot(),
        expected_slot
    );
    let k1 = mev_core::r2_overlay::probe_exec::generate_probe_diagnostic_key();
    let k2 = mev_core::r2_overlay::probe_exec::generate_probe_diagnostic_key();
    assert_ne!(k1, B256::ZERO);
    assert_ne!(k2, B256::ZERO);
    assert_ne!(k1, k2, "CSPRNG probe diagnostic keys must be distinct");

    let clock = Arc::new(VirtualClock::new(1_798_340_200_000));
    let parent_hash = b256!("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
    let owner = address!("b8578b6de173c8554ff0390db5a7effa567dda3c");
    let usdc = address!("a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48");
    let bombora_fee = parse_address_strict(DEFAULT_BOMBORA_FEE_RECIPIENT)
        .expect("parse bombora fee recipient");
    let titan_fee =
        parse_address_strict(DEFAULT_TITAN_FEE_RECIPIENT).expect("parse titan fee recipient");
    let pool_halt = address!("5000000000000000000000000000000000000099");
    let revm = Arc::new(RevmCoreInner::new_memory_only_inproc(hot_pool_threads())?);

    // Seed an account whose bytecode immediately executes `INVALID` (0xfe) -> `ExecutionResult::Halt`.
    let halt_code = vec![0x60, 0x00, 0x54, 0x50, 0xfe]; // SLOAD(0); POP; INVALID
    let halt_hash = alloy_primitives::keccak256(&halt_code);
    let compact = mev_revm::state_db::encode_compact_bytecode(&halt_code);
    let bc = mev_revm::state_db::decode_compact_bytecode(&compact)
        .map_err(|e| format!("decode_compact_bytecode: {e}"))?;
    let owner_acct = mev_revm::state_db::RethAccount {
        nonce: 1,
        balance: U256::from(10_000_000_000_000_000_000u128),
        code_hash: alloy_primitives::KECCAK256_EMPTY,
    };
    let halt_acct = mev_revm::state_db::RethAccount {
        nonce: 1,
        balance: U256::ZERO,
        code_hash: halt_hash,
    };
    revm.state_db().seed_verified_block_state(
        26_708_683,
        parent_hash,
        vec![
            (owner, Some(owner_acct.to_account_info())),
            (pool_halt, Some(halt_acct.to_account_info())),
        ],
        vec![((pool_halt, U256::ZERO), U256::from(1u64))],
        vec![(halt_hash, bc)],
        &[(26_708_683, parent_hash)],
    );

    let halt_spec = PropAmmR2ProbeSpec {
        edge_id: "edge-halt-r05".to_string(),
        protocol: ProbeProtocol::StartupPrefixBatchProbe,
        from: format!("{owner:#x}"),
        to: format!("{pool_halt:#x}"),
        data_hex: "0xba7c0000".to_string(),
        gas_limit: 500_000,
        amount_in_raw: "10000000000000000".to_string(),
        pool_address: format!("{pool_halt:#x}"),
        instance_key: format!("{pool_halt:#x}"),
        token_in: format!("{WETH_ADDRESS:#x}"),
        token_out: format!("{usdc:#x}"),
        recorder_address: None,
        diagnostic_key_hex: Some(format!("{k1:#x}")),
        diagnostic_flow_hashes: Vec::new(),
        is_standby: false,
        slot_index: Some(0),
        conflict_resources: vec![format!("{pool_halt:#x}")],
    };
    let mut probes = HashMap::new();
    probes.insert(
        "edge-halt-r05".to_string(),
        RegisteredProbeEntry::from_spec(&halt_spec)?,
    );

    let executor = Arc::new(R2ProbeExecutor::new(Arc::clone(&revm)));
    let overlay_store = Arc::new(GuardedOverlayStore::new());
    let ownership = mev_contracts::FrameEdgeOwnership {
        venue_keys_by_edge: BTreeMap::new(),
        priced_edge_ids: BTreeSet::from(["edge-halt-r05".to_string()]),
        diff_only_edge_ids: Vec::new(),
        ever_priced_edge_ids: BTreeSet::from(["edge-halt-r05".to_string()]),
        suppressed_ever_priced_diff_edge_ids: BTreeSet::new(),
    };
    let target_ids = vec!["edge-halt-r05".to_string()];
    let diff = CanonicalStateDiff::default();
    let target_env = WireTargetEnv {
        number: 26_708_684,
        timestamp: 1_798_340_212,
        gas_limit: 36_000_000,
        base_fee_per_gas: 10_000_000_000,
        fee_recipient: bombora_fee,
        prevrandao: None,
        excess_blob_gas: 0,
    };

    // Execute concurrently across BOTH `bombora` and `titan-eu` streams (two consecutive frames each):
    // 1. Proves per-stream `Arc<Mutex<NativeWitnessQuoteCache>>` handles concurrent cross-stream calls;
    // 2. Proves EVM `Halt` (0xfe) NEVER enters negative witness cache (`cache_hits == 0` on Frame 2!)
    //    or `R2SimRejectCache` (`sim_reject_len() == 0`, R-05)!
    let barrier = Arc::new(Barrier::new(2));
    let mut handles = Vec::new();
    for (stream_name, fee_addr) in [("bombora", bombora_fee), ("titan-eu", titan_fee)] {
        let ex = Arc::clone(&executor);
        let os = Arc::clone(&overlay_store);
        let b = Arc::clone(&barrier);
        let probes_c = probes.clone();
        let own_c = ownership.clone();
        let ids_c = target_ids.clone();
        let diff_c = diff.clone();
        let mut env_c = target_env.clone();
        env_c.fee_recipient = fee_addr;
        let clk = Arc::clone(&clock);
        handles.push(std::thread::spawn(move || -> Result<(), String> {
            b.wait();
            let cancel = AtomicBool::new(false);
            for seq in 1..=2u64 {
                let snap = StreamFrameSnapshot {
                    stream_name: stream_name.to_string(),
                    ws_url: format!("wss://{stream_name}.example"),
                    connection_epoch: 1,
                    seq,
                    target_block: Some(26_708_684),
                    target_slot: None,
                    fee_recipient: Some(format!("{fee_addr:#x}")),
                    has_trusted_metadata: true,
                    received_at_ms: clk.now_unix_ms() as f64,
                    earliest_expires_at_ms: (clk.now_unix_ms() + 30_000) as f64,
                    active_venue_count: 1,
                    venues: Vec::new(),
                    priced_addresses: vec![format!("{pool_halt:#x}")],
                    state_diff_addresses: Vec::new(),
                    withdrawn_addresses: Vec::new(),
                    conflicting_addresses: Vec::new(),
                    merged_state_diff: BTreeMap::new(),
                    state_diff_digest: format!("{:#x}", B256::ZERO),
                    slot_count: 0,
                    venue_input_digests: None,
                };
                let req = R2ProbeBatchRequest {
                    chain_id: 1,
                    parent_hash,
                    graph_generation: 1,
                    block_scope_digest: parent_hash,
                    target_env: env_c.clone(),
                    owner_address: owner,
                    fee_recipient: FeeRecipientSpec::Address(fee_addr),
                    snapshot: &snap,
                    ownership: &own_c,
                    exec_state_diff: &diff_c,
                    state_diff_digest: B256::ZERO,
                    target_edge_ids: &ids_c,
                    probes: &probes_c,
                    base_r2_overrides: &[],
                    required_code_bundle_ids: &[],
                    default_recorder_code_bundle_id: None,
                    harness_addresses: &[owner],
                    deadline_ms_from_now: None,
                    is_replay: true,
                };
                let out = ex
                    .execute_batch_on_hot_pool(&req, os.inner_store(), &cancel, || true, clk.as_ref())
                    .map_err(|e| format!("{stream_name} seq={seq} err: {e:?}"))?;
                assert_eq!(
                    out.cache_hits, 0,
                    "R-05 VIOLATION: EVM Halt must NEVER enter negative witness cache ({stream_name} seq={seq})"
                );
                assert_eq!(out.witness_hits, 0);
                assert_eq!(out.dirty_probed, 1);
                assert!(out.failed_edge_ids.contains("edge-halt-r05"));
            }
            Ok(())
        }));
    }
    for h in handles {
        h.join().expect("stream thread must not panic")?;
    }
    assert_eq!(
        executor.sim_reject_len(),
        0,
        "R-05 VIOLATION: EVM Halt must NEVER enter R2SimRejectCache"
    );
    Ok(())
}
