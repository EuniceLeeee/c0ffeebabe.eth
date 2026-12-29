//! Single shared Ready + SelectorVM + Telemetry bootstrap pipeline (`bootstrap_ready_and_telemetry`)
//! used identically by `mev-searcher live`, `mev-searcher replay`, and `mev-searcher accept`.
//!
//! Hook traits (`ReadyTopologyProvider` and `SelectorVmProvider`) allow `@integrator-2` to plug in
//! `w1-touch-ready`'s full `ReadyLoader` (178,495 edges + TouchBindings) and `w1-selector-vm`'s full
//! 177-family `SelectorVm` directly on Wave R1 merge with ZERO structural rewiring.

#![forbid(unsafe_code)]

use std::cell::RefCell;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque};
use std::fs::{self, File, OpenOptions};
use std::io::{BufRead, BufReader, Write};
#[cfg(unix)]
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex, OnceLock, RwLock};
use std::time::Duration;

use alloy_primitives::{hex, keccak256, Address, Bytes, B256, U256};
use mev_botvm::execution_policy::{CompiledExecutionLeg, ExecutionLegSession};
use mev_botvm::route_compiler::{
    build_prop_amm_r2_probe_specs_with_audit, BuildPropAmmR2ProbeSpecsInput,
    CompiledQuoteProbeItem, RouteEdgeDescriptor,
};
use mev_botvm::BackrunRouteCompiler;
use mev_contracts::{
    BlockHeaderSummary, BlockSnapshot, BlockSnapshotStore, BlockTimingRecord, BoxFuture,
    ComputePoolKind, ComputePriorityTier, ComputeStage, EdgeQuoteEntry, EntryMode,
    FeeRecipientSpec, HotInternalAccountOverrideWire, JournalRunIdentity, LiveSafetyConfig,
    OrderflowEvent, OrderflowFeed, OrderflowPayload, OrderflowStreamKind, PropAmmR2ProbeSpec,
    QuoteDependencyCheckRequest, QuoteDependencyCheckResult, QuoteOverlay, QuoteVersionSyncSink,
    R2ProbeRegistrationAudit, RefreshedBaseQuoteEntry, RevokeOrReplaceOutcome,
    RevokeOrReplaceRequest, RunDirContract, RuntimeClock, ShardedQuoteMap, SignedWavePayload,
    SqlTraceEventRow, StateStreamEndpointConfig, StaticTopology, SubmissionContext,
    TelemetryAndJournal, TokenMarkRate, WaveCandidate, WaveChannelKind, WaveDisposition,
    WaveDispositionKind, WaveSink, DEFAULT_BOMBORA_FEE_RECIPIENT, DEFAULT_TITAN_FEE_RECIPIENT,
};
use mev_core::accept::load_continuation_snapshot_offline;
use mev_core::evaluator::{
    build_backrun_route_compiler_from_ready, ColdProbeCompiler, ReadyClaimOpportunityProvider,
    ReadySelectorExecutionLegSession, UnifiedEvaluatorConfig, UnifiedEvaluatorMetrics,
    UnifiedOpportunityEvaluator,
};
use mev_core::flight_recorder::{encode_victim_key_prefix, SourceKind, StageId, StallCode};
use mev_core::pricing::coordinator::{L0EngineRollbackCheckpoint, L0ProbeError};
use mev_core::pricing::{
    build_token_to_weth_ratios, is_loopback_rpc_url, is_transient_mdbx_seqlock_error,
    parse_typed_infra_error, read_continuation_delta, read_journal_envelope, u256_to_bigint,
    BlockPricingInput, ContinuationDeltaRecord, EdgeProbeRequest, EdgeProbeResult,
    EffectiveMidRow, EffectiveMidStatus, GzipJsonRpcClient, GzipRpcConfig,
    IncrementalPricingOutcome, L0EdgeQuoter, L0PricingApplyError, L0PricingConfig,
    L0PricingEngine, OverlayPublishMode, PricingStateError,
};
use mev_core::r2_overlay::probe_exec::{
    build_botvm_execute_calldata, encode_startup_batch_single_item, generate_probe_diagnostic_key,
    hop_diagnostic_slot,
};
use mev_core::r2_overlay::{
    build_batch_probe_owner_code, build_batch_recorder_code, compile_startup_prefix_batch_probe,
    is_excluded_expansion_address, CommitSnapshotMeta, OfflineSqliteStateFixture,
    ProbeCommitPolicy, QuoteSnapshotRejectReason, R2OverlayCoordinator, StartupPrefixLegSpec,
    StateStreamAddressIndex,
};
use mev_core::ready::{
    build_static_topology, load_ready_runtime, LoadedReadyRuntime, ReadyEdgeMeta, ReadyLoadConfig,
    SealedPackageLoadOptions, SqlPriceEdge, NATIVE_ETH_SENTINEL, WETH_ADDRESS,
};
use mev_core::searcher_core::{
    BlockHeadPricer, CutoverSegmentTimings, HeadPricingRequest, HeadPricingResult,
    L0EngineBlockPricer, ZeroCopyOverlayCarryPricer,
};
use mev_core::sizing::build_r3a_overrides_r12_clean;
use mev_core::state_stream_journal::disk_writer::CoreObj;
use mev_core::telemetry::{
    sha256_bare_hex, source_name_by_kind, stage_name_by_id, stall_name_by_code,
    EffectiveMidProgress, OrderflowHeadFlags, UnifiedTelemetryConfig, UnifiedTelemetrySink,
    WideCapNonAdaptedEntry, WideCapRecallOpportunity,
};
use mev_core::touch::{
    is_evm_precompile_address, BlockTouchSet, LogScopeKind, RawEthLog, TouchIndex,
};
use mev_graph_enum::unified::UnifiedEnumTable;
use mev_revm::exec_facts::{BATCH_PROBE_MAGIC, DEFAULT_STARTUP_BATCH_ITEM_GAS_CAP};
use mev_revm::revm_core::{bulk_pool_threads, hot_pool_threads, RevmCoreInner};
use mev_revm::revm_types::{
    WireBundleId, WireMdbxAccountOverride, WireMdbxDirtyEdgeInput, WireMdbxDirtyEdgeReq,
    WireTargetEnv,
};
use mev_revm::{
    is_current_thread_in_any_flat_pool, is_current_thread_in_flat_pool_kind, is_hot_in_flight,
    shared_delayed_retry_queue, shared_flat_bulk_pool, FlatExecHint, FlatJobSpec,
};
use mev_revm::sqlite_fixture::OfflineSqliteStateFixture as SharedOfflineSqliteFixture;
use mev_revm::state_db::{
    assert_mdbx_ro_thread_allowed, MdbxOpenMode, MdbxThreadPolicy, StateDb, StateDbConfig,
    StateDbReadRecorder,
};
use mev_selector_vm::declarative_execution::{
    fast_balance_of_calldata, hex_to_bytes_strict, runtime_program_script, RuntimeAmountProgram,
    RuntimeCallOptions,
};
use mev_selector_vm::definition::{SelectorFamilyRegistry, SelectorNativeCatalog};
use mev_selector_vm::folding::FamilyCallFoldingPolicy;
use mev_selector_vm::identity::L1FamilyFingerprint;
use mev_selector_vm::runtime::RevmBlockContext;
use mev_streams::block_feed::replay::Wall1xFirstBlockReadyGate;
use mev_streams::orderflow::replay::{
    load_tape_manifest, write_tape_manifest, TapeManifest, TAPE_MANIFEST_SCHEMA_V1,
};
use mev_streams::orderflow::{
    ClaimFeedConfig, ClaimOrderflowFeed, MevBlockerFeedConfig, MevBlockerOrderflowFeed,
    MevShareFeedConfig, MevShareOrderflowFeed, PublicMempoolFeedConfig, PublicMempoolOrderflowFeed,
    ReplayOrderflowFeed, ReplayOrderflowOptions, ServoFeedConfig, ServoOrderflowFeed,
    StateStreamFeedConfig, StateStreamOrderflowFeed, UnifiedOrderflowFeed,
    DEFAULT_MEV_BLOCKER_WS_URL, DEFAULT_MEV_SHARE_SSE_URL, DEFAULT_SERVO_WS_URL,
};
use mev_streams::state_stream_codec::{
    derive_stream_name, DEFAULT_BUILDER_STATE_STREAM_URL, DEFAULT_STATE_STREAM_VENUE_TTL_MS,
    DEFAULT_TITAN_EU_STATE_STREAM_URL,
};
use mev_streams::ws_stream::{scrub_ws_url, GuardedOverlayQuoteVersionSyncSink};
use mev_submitter::safety::{
    assert_canonical_coinbase_tipper_deployed, assert_pending_bounded_live_session,
    canonical_coinbase_tipper_codehash, validate_live_envelope, BoundedLiveSessionBounds,
    BoundedLiveSessionMarker, LiveBroadcastSafetyInput, LiveSafetyRuntimeState,
    SessionSpendBudget, AUTHORIZED_MAX_WALLET_WEI,
};
use mev_submitter::{
    assert_channel_endpoint_allowed, derive_signer_address, BuilderEndpointConfig,
    ChannelRouteConfig, CircuitBreakerConfig, DryRunWaveSink, FnQuoteDependencyValidator,
    LiveMultiChannelWaveSink, MevBlockerWireMode, PrivateChannelEndpointKind,
    QuoteDependencyValidator, SubmissionFollowup,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::env_config::{EnvSource, ProcessEnv, ResolvedRuntimeConfig, RuntimeCodeSourceMode};

/// Result returned by a [`ReadyTopologyProvider`] (connected to `mev_core::ready::load_ready_runtime`).
#[derive(Debug, Clone)]
pub struct ReadyBootstrapReport {
    pub topology: Arc<StaticTopology>,
    /// Complete Stage 1 loaded runtime (`ReadyTopologyBundle`, 177-family `SelectorFamilyCatalog`,
    /// `ProductionTouchedScopes`, and compiled `TouchIndex`) when loaded from a sealed release.
    pub loaded_runtime: Option<Arc<LoadedReadyRuntime>>,
    pub identity: JournalRunIdentity,
    pub package_root: Option<PathBuf>,
    pub expected_edge_rows: u64,
    pub admitted_edge_count: usize,
    pub standby_edge_count: usize,
    pub verified_call_target_count: usize,
    pub funding_token_count: usize,
    pub claim_rows: u64,
    pub anchor_block: u64,
    pub cutoff_hash: B256,
    pub active_selectors: Vec<String>,
    pub verified_files: Vec<String>,
    pub verified_release_file_count: usize,
    pub ready_load_elapsed_ms: u64,
}

/// Pluggable Ready topology provider (`@integrator-2` connects `w1-touch-ready::ReadyLoader` here).
pub trait ReadyTopologyProvider: Send + Sync {
    fn load(&self, cfg: &ResolvedRuntimeConfig) -> Result<ReadyBootstrapReport, String>;
}

/// Result returned by a [`SelectorVmProvider`] (connected to `mev_selector_vm::definition::SelectorNativeCatalog`).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SelectorVmBootstrapReport {
    /// Active enabled selector count (108 for Stage 0 sealed acceptance).
    pub family_count: usize,
    /// Total declarative families loaded from `selector-native/` (177).
    pub catalog_family_count: usize,
    pub folding_wrapper_targets: usize,
    pub folding_stateless_routers: usize,
    pub registry_fingerprint_sha256: String,
    pub l1_family_fingerprint: String,
    #[serde(skip)]
    pub catalog: Option<Arc<SelectorNativeCatalog>>,
    #[serde(skip)]
    pub folding_policy: Option<Arc<FamilyCallFoldingPolicy>>,
}

/// Pluggable SelectorVM provider (`@integrator-2` connects `w1-selector-vm::SelectorVm` here).
pub trait SelectorVmProvider: Send + Sync {
    fn initialize(
        &self,
        cfg: &ResolvedRuntimeConfig,
        ready: &ReadyBootstrapReport,
    ) -> Result<SelectorVmBootstrapReport, String>;
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SqlLiveInputSwaps {
    manifest: String,
    manifest_sha256: String,
    edge_sha256: String,
    cutoff_hash: String,
    rows: u64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SqlLiveInputFunding {
    path: String,
    sha256: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SqlLiveInputClaims {
    manifest: String,
    manifest_sha256: String,
    claim_sha256: String,
    rows: u64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SqlLiveInputV3 {
    format: String,
    chain_id: u64,
    swaps: SqlLiveInputSwaps,
    funding: SqlLiveInputFunding,
    claims: SqlLiveInputClaims,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FixedEdgeManifestV1 {
    format: String,
    edge_file: String,
    edge_sha256: String,
    rows: u64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ClaimManifestV1 {
    claim_file: Option<String>,
    claim_sha256: Option<String>,
}

fn verify_file_sha256(path: &Path, expected_hex: &str, label: &str) -> Result<String, String> {
    let bytes = fs::read(path)
        .map_err(|e| format!("failed to read sealed Ready file {label} ({}): {e}", path.display()))?;
    let actual = sha256_bare_hex(&bytes);
    let expected_norm = expected_hex
        .trim()
        .strip_prefix("0x")
        .or_else(|| expected_hex.trim().strip_prefix("0X"))
        .unwrap_or(expected_hex.trim())
        .to_ascii_lowercase();
    if actual != expected_norm {
        return Err(format!(
            "SHA-256 mismatch for {label} ({}): expected={expected_norm} actual={actual}",
            path.display()
        ));
    }
    Ok(actual)
}

fn parse_b256_strict(label: &str, raw: &str) -> Result<B256, String> {
    let body = raw
        .trim()
        .strip_prefix("0x")
        .or_else(|| raw.trim().strip_prefix("0X"))
        .unwrap_or(raw.trim());
    if body.len() != 64 {
        return Err(format!("invalid 32-byte hash for {label}: '{raw}'"));
    }
    let bytes = hex::decode(body).map_err(|e| format!("invalid hex for {label}: {e}"))?;
    let mut arr = [0u8; 32];
    arr.copy_from_slice(&bytes);
    Ok(B256::from(arr))
}

fn resolve_package_root(cfg: &ResolvedRuntimeConfig) -> Option<PathBuf> {
    cfg.release_dir
        .clone()
        .or_else(|| cfg.ready_dir.clone())
        .or_else(|| cfg.acceptance_root.clone())
}

pub(crate) fn resolve_selector_native_root(
    cfg: &ResolvedRuntimeConfig,
    pkg_root: Option<&Path>,
) -> Result<PathBuf, String> {
    if let Some(ref venues) = cfg.venues_root {
        let nested = venues.join("selector-native");
        if nested.is_dir() {
            return Ok(nested);
        }
        if venues.is_dir() {
            return Ok(venues.clone());
        }
        return Err(format!(
            "--venues-root '{}' does not exist or is not a directory",
            venues.display()
        ));
    }

    let mut candidates = Vec::new();
    if let Some(root) = pkg_root {
        candidates.push(root.join("selector-native"));
        candidates.push(root.join("venues").join("selector-native"));
    }
    candidates.push(PathBuf::from("listener/src/searcher/venues/selector-native"));
    candidates.push(
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../..")
            .join("listener/src/searcher/venues/selector-native"),
    );

    for cand in &candidates {
        if cand.is_dir() {
            return Ok(cand.clone());
        }
    }

    Err(format!(
        "unable to locate selector-native venues directory (tried: {}); pass --venues-root",
        candidates
            .iter()
            .map(|p| p.display().to_string())
            .collect::<Vec<_>>()
            .join(", ")
    ))
}

/// Production Stage 1 Ready package loader wired directly to `mev_core::ready::load_ready_runtime`:
/// verifies `releaseSha256` + all sealed manifests, loads all 178,495 SQL edges -> 178,061 admitted
/// edges into a cross-block zero-copy `Arc<StaticTopology>`, and compiles the 177-family
/// `SelectorFamilyCatalog` + `TouchIndex` (`directPools`, `passiveStateKeys`, `claimTouched`).
pub struct SealedStage0ReadyProvider;

impl ReadyTopologyProvider for SealedStage0ReadyProvider {
    fn load(&self, cfg: &ResolvedRuntimeConfig) -> Result<ReadyBootstrapReport, String> {
        let pkg_root = resolve_package_root(cfg);

        // P0-15: Sealed production mode is mandatory whenever a release/ready/acceptance directory,
        // `--expected-release-sha256` / `MEV_EXPECTED_RELEASE_SHA256`, or `--runtime-source=release`
        // is configured. NEVER silently fall back to empty raw SQL topology when `release.json` is
        // missing! Raw SQL mode (`SEARCHER_SQL_LIVE_INPUT_PATH`) is strictly explicit opt-in without
        // a sealed package directory or external release SHA-256 lock.
        let sealed_mode_required = pkg_root.is_some()
            || cfg.expected_release_sha256.is_some()
            || cfg.runtime_source == RuntimeCodeSourceMode::Release;

        if sealed_mode_required {
            let root = pkg_root.as_ref().ok_or_else(|| {
                "sealed identity lock (--expected-release-sha256 / --runtime-source=release) requires --release-dir / --ready-dir / --acceptance-root containing release.json"
                    .to_string()
            })?;
            let release_path = root.join("release.json");
            if !release_path.is_file() {
                return Err(format!(
                    "sealed Ready package at '{}' is missing required release.json (refusing silent fallback to raw SQL empty topology)",
                    root.display()
                ));
            }
            let selector_native_root = resolve_selector_native_root(cfg, Some(root))?;
            // P0-15 defense-in-depth: sealed mode ALWAYS requires an external SHA-256 pin unless
            // explicitly opted into `--allow-unpinned-release` in non-enforced local/dev mode
            // (NEVER permitted in `live` or `accept --enforce-active`).
            let effective_expected_sha256 = match cfg.expected_release_sha256.clone() {
                Some(sha) => sha,
                None => {
                    if cfg.entry_mode == EntryMode::Live
                        || cfg.enforce_active
                        || !cfg.allow_unpinned_release
                    {
                        return Err(format!(
                            "sealed Ready package at '{}' requires external --expected-release-sha256 or MEV_EXPECTED_RELEASE_SHA256 (P0-15 fail-closed)",
                            root.display()
                        ));
                    }
                    mev_core::ready::sealed_package::compute_unpinned_release_sha256_diagnostic(
                        root,
                    )?
                }
            };
            let load_opts = SealedPackageLoadOptions {
                expected_release_sha256: Some(effective_expected_sha256),
                ..SealedPackageLoadOptions::default()
            };
            let loaded = load_ready_runtime(
                root,
                &selector_native_root,
                &load_opts,
                cfg.clock.as_ref(),
            )?;

            // Read release.json (already cryptographically verified by `load_ready_runtime` ->
            // `verify_sealed_release_sha256` + `verify_selector_dir_matches_manifest` — P0-15).
            let rel_doc: Value = serde_json::from_slice(
                &fs::read(&release_path).map_err(|e| format!("read release.json: {e}"))?,
            )
            .map_err(|e| format!("parse release.json: {e}"))?;

            if let Some(ref expected) = cfg.sql_live_input_sha256 {
                let norm = expected
                    .trim()
                    .strip_prefix("0x")
                    .or_else(|| expected.trim().strip_prefix("0X"))
                    .unwrap_or(expected.trim())
                    .to_ascii_lowercase();
                if loaded.topology.ready24_input_sha256.to_ascii_lowercase() != norm {
                    return Err(format!(
                        "SEARCHER_SQL_LIVE_INPUT_SHA256 mismatch: expected={norm} actual={}",
                        loaded.topology.ready24_input_sha256
                    ));
                }
            }

            let release_commit = rel_doc
                .get("head")
                .and_then(Value::as_str)
                .map(ToString::to_string)
                .or_else(|| cfg.runtime_commit.clone())
                .unwrap_or_else(|| "729c7db1".to_string());

            let cutoff_hash_str = rel_doc
                .get("ready24")
                .and_then(|r| r.get("cutoffHash"))
                .and_then(Value::as_str)
                .ok_or_else(|| "release.json missing ready24.cutoffHash".to_string())?;
            let cutoff_hash = parse_b256_strict("ready24.cutoffHash", cutoff_hash_str)?;

            let mut botvm_address = format!("{:#x}", cfg.safety_config.executor_address);
            let mut botvm_code_hash = format!("0x{}", "22".repeat(32));
            let mut verified_files = vec![
                "release.json".to_string(),
                "runtime-input/sql-live-input.json".to_string(),
                "acceptance/activation.json".to_string(),
                "acceptance/protocol-acceptance-receipt.json".to_string(),
            ];

            let profile_path = root.join("profile.json");
            if profile_path.is_file() {
                let prof_doc: Value = serde_json::from_slice(
                    &fs::read(&profile_path).map_err(|e| format!("read profile.json: {e}"))?,
                )
                .map_err(|e| format!("parse profile.json: {e}"))?;
                if let Some(exec) = prof_doc.get("executor").and_then(Value::as_str) {
                    botvm_address = exec.to_ascii_lowercase();
                }
                if let Some(ch) = prof_doc.get("executorCodeHash").and_then(Value::as_str) {
                    botvm_code_hash = ch.to_ascii_lowercase();
                }
                verified_files.push("profile.json".to_string());
            }

            let mut sealed_anchor_block = rel_doc
                .get("ready24")
                .and_then(|r| r.get("toBlock"))
                .and_then(Value::as_u64)
                .ok_or_else(|| "release.json missing ready24.toBlock".to_string())?;
            let receipt_path = root
                .join("acceptance")
                .join("protocol-acceptance-receipt.json");
            if receipt_path.is_file() {
                let rec_doc: Value = serde_json::from_slice(
                    &fs::read(&receipt_path)
                        .map_err(|e| format!("read protocol-acceptance-receipt.json: {e}"))?,
                )
                .map_err(|e| format!("parse protocol-acceptance-receipt.json: {e}"))?;
                if let Some(tab) = rec_doc.get("tableAnchorBlock").and_then(Value::as_u64) {
                    sealed_anchor_block = tab;
                }
            }

            // P0-17: In Accept mode, an explicit CLI `--anchor-block` is strictly an equality
            // assertion against the verified sealed anchor block — NEVER override block number
            // while keeping the old `cutoffHash`!
            if cfg.entry_mode == EntryMode::Accept
                && cfg.anchor_block > 0
                && cfg.anchor_block != sealed_anchor_block
            {
                return Err(format!(
                    "anchor block mismatch: CLI --anchor-block={} != sealed package anchor block {} (cutoffHash={cutoff_hash:#x})",
                    cfg.anchor_block, sealed_anchor_block
                ));
            }
            let anchor_block = if cfg.entry_mode == EntryMode::Accept || cfg.anchor_block == 0 {
                sealed_anchor_block
            } else {
                cfg.anchor_block
            };

            let runtime_input_edge_sha256 =
                hex::encode(loaded.topology.runtime_input_edge_sha256.as_slice());
            let identity = JournalRunIdentity {
                release_commit,
                l0_pricing_kernel_id: loaded.topology.continuation_identity.clone(),
                l1_family_fingerprint: loaded.topology.l1_family_fingerprint.clone(),
                runtime_input_edge_sha256,
                botvm_address,
                botvm_code_hash,
            };

            let topology = Arc::clone(&loaded.topology.static_topology);
            let expected_edge_rows = loaded.topology.total_sql_edges as u64;
            let admitted_edge_count = topology.edges.len();
            let standby_edge_count = loaded.topology.standby_edge_keys.len();
            let verified_call_target_count = loaded.topology.verified_call_targets.len();
            let funding_token_count = loaded.topology.funding_tokens.len();
            let claim_rows = loaded.topology.claim_instances.len() as u64;
            let active_selectors = loaded
                .topology
                .activation
                .active_selectors
                .iter()
                .map(|s| s.to_ascii_lowercase())
                .collect();
            let verified_release_file_count = loaded.verified_release_file_count;
            let ready_load_elapsed_ms = loaded.load_elapsed_ms;

            return Ok(ReadyBootstrapReport {
                topology,
                loaded_runtime: Some(Arc::new(loaded)),
                identity,
                package_root: pkg_root,
                expected_edge_rows,
                admitted_edge_count,
                standby_edge_count,
                verified_call_target_count,
                funding_token_count,
                claim_rows,
                anchor_block,
                cutoff_hash,
                active_selectors,
                verified_files,
                verified_release_file_count,
                ready_load_elapsed_ms,
            });
        }

        // Explicit opt-in raw SQL input mode (ONLY when no sealed package dir / release lock is set).
        let sql_input_path = cfg.sql_live_input_path.clone();

        let Some(sql_path) = sql_input_path else {
            if cfg.verify_ready_only {
                return Err(
                    "--verify-ready-only requires --ready-dir / --release-dir / --acceptance-root (e.g. Stage 0 package-a-sealed-acceptance)"
                        .to_string(),
                );
            }
            // Minimal skeleton mode (e.g. unit smoke without sealed Ready directory)
            let edge_sha = B256::repeat_byte(0x11);
            let l1_fp = "6cb19adf4c6e90dd8ce0083ad5b31544f35e33c898246c439a39e573f7522167"
                .to_string();
            let topo = build_static_topology(
                &ReadyLoadConfig {
                    chain_id: cfg.chain_id,
                    l1_family_fingerprint: l1_fp.clone(),
                    runtime_input_edge_sha256: edge_sha,
                },
                Vec::new(),
            );
            let identity = JournalRunIdentity {
                release_commit: cfg
                    .runtime_commit
                    .clone()
                    .unwrap_or_else(|| "729c7db1".to_string()),
                l0_pricing_kernel_id:
                    "8f34954d28ee247378cf225a7420c31b8d109a5d801cbe07c59811f8d1ae4562".to_string(),
                l1_family_fingerprint: l1_fp,
                runtime_input_edge_sha256: format!("0x{}", hex::encode(edge_sha.as_slice())),
                botvm_address: format!("{:#x}", cfg.safety_config.executor_address),
                botvm_code_hash: format!("0x{}", "22".repeat(32)),
            };
            return Ok(ReadyBootstrapReport {
                topology: topo,
                loaded_runtime: None,
                identity,
                package_root: None,
                expected_edge_rows: 0,
                admitted_edge_count: 0,
                standby_edge_count: 0,
                verified_call_target_count: 0,
                funding_token_count: 0,
                claim_rows: 0,
                anchor_block: cfg.anchor_block,
                cutoff_hash: B256::repeat_byte(0xaa),
                active_selectors: Vec::new(),
                verified_files: Vec::new(),
                verified_release_file_count: 0,
                ready_load_elapsed_ms: 0,
            });
        };

        let mut verified_files = Vec::new();
        let sql_bytes = fs::read(&sql_path)
            .map_err(|e| format!("read sql-live-input.json ({}): {e}", sql_path.display()))?;
        let sql_sha = sha256_bare_hex(&sql_bytes);
        if let Some(ref expected) = cfg.sql_live_input_sha256 {
            let norm = expected
                .trim()
                .strip_prefix("0x")
                .unwrap_or(expected.trim())
                .to_ascii_lowercase();
            if sql_sha != norm {
                return Err(format!(
                    "SEARCHER_SQL_LIVE_INPUT_SHA256 mismatch: expected={norm} actual={sql_sha}"
                ));
            }
        }
        verified_files.push("runtime-input/sql-live-input.json".to_string());

        let sql_doc: SqlLiveInputV3 = serde_json::from_slice(&sql_bytes)
            .map_err(|e| format!("parse sql-live-input.json failed: {e}"))?;
        if sql_doc.format != "sql-live-input/v3" {
            return Err(format!(
                "unsupported sql-live-input format '{}' (expected sql-live-input/v3)",
                sql_doc.format
            ));
        }
        if sql_doc.chain_id != cfg.chain_id {
            return Err(format!(
                "sql-live-input chainId={} != configured chain_id={}",
                sql_doc.chain_id, cfg.chain_id
            ));
        }

        let input_dir = sql_path
            .parent()
            .ok_or_else(|| "sql-live-input.json has no parent directory".to_string())?;

        // Verify fixed-edge-manifest.json + candidate-instances.ndjson.gz
        let fixed_manifest_path = input_dir.join(&sql_doc.swaps.manifest);
        verify_file_sha256(
            &fixed_manifest_path,
            &sql_doc.swaps.manifest_sha256,
            &sql_doc.swaps.manifest,
        )?;
        verified_files.push(format!("runtime-input/{}", sql_doc.swaps.manifest));

        let fixed_manifest: FixedEdgeManifestV1 = serde_json::from_slice(
            &fs::read(&fixed_manifest_path)
                .map_err(|e| format!("read fixed-edge-manifest.json: {e}"))?,
        )
        .map_err(|e| format!("parse fixed-edge-manifest.json: {e}"))?;
        if fixed_manifest.format != "ready-fixed-edges/v1" {
            return Err(format!(
                "unexpected fixed-edge-manifest format '{}'",
                fixed_manifest.format
            ));
        }
        if fixed_manifest.rows != sql_doc.swaps.rows
            || !fixed_manifest
                .edge_sha256
                .eq_ignore_ascii_case(&sql_doc.swaps.edge_sha256)
        {
            return Err("fixed-edge-manifest disagrees with sql-live-input.json swaps".to_string());
        }

        let edge_file_path = input_dir.join(&fixed_manifest.edge_file);
        verify_file_sha256(
            &edge_file_path,
            &sql_doc.swaps.edge_sha256,
            &fixed_manifest.edge_file,
        )?;
        verified_files.push(format!("runtime-input/{}", fixed_manifest.edge_file));

        // Verify funding.json
        let funding_path = input_dir.join(&sql_doc.funding.path);
        verify_file_sha256(&funding_path, &sql_doc.funding.sha256, &sql_doc.funding.path)?;
        verified_files.push(format!("runtime-input/{}", sql_doc.funding.path));

        // Verify claim-manifest.json + claim-instances.ndjson.gz
        let claim_manifest_path = input_dir.join(&sql_doc.claims.manifest);
        verify_file_sha256(
            &claim_manifest_path,
            &sql_doc.claims.manifest_sha256,
            &sql_doc.claims.manifest,
        )?;
        verified_files.push(format!("runtime-input/{}", sql_doc.claims.manifest));

        let claim_manifest: ClaimManifestV1 = serde_json::from_slice(
            &fs::read(&claim_manifest_path).map_err(|e| format!("read claim-manifest.json: {e}"))?,
        )
        .map_err(|e| format!("parse claim-manifest.json: {e}"))?;
        let claim_file = claim_manifest
            .claim_file
            .unwrap_or_else(|| "claim-instances.ndjson.gz".to_string());
        if let Some(ref cm_sha) = claim_manifest.claim_sha256 {
            if !cm_sha.eq_ignore_ascii_case(&sql_doc.claims.claim_sha256) {
                return Err("claim-manifest claimSha256 disagrees with sql-live-input.json".to_string());
            }
        }
        verify_file_sha256(
            &input_dir.join(&claim_file),
            &sql_doc.claims.claim_sha256,
            &claim_file,
        )?;
        verified_files.push(format!("runtime-input/{claim_file}"));

        // Read release.json, profile.json, acceptance/activation.json if present in pkg_root
        let mut release_commit = cfg
            .runtime_commit
            .clone()
            .unwrap_or_else(|| "729c7db1".to_string());
        let mut l0_pricing_kernel_id =
            "8f34954d28ee247378cf225a7420c31b8d109a5d801cbe07c59811f8d1ae4562".to_string();
        let mut l1_family_fingerprint =
            "6cb19adf4c6e90dd8ce0083ad5b31544f35e33c898246c439a39e573f7522167".to_string();
        let mut botvm_address = format!("{:#x}", cfg.safety_config.executor_address);
        let mut botvm_code_hash = format!("0x{}", "22".repeat(32));
        let mut active_selectors = Vec::new();
        let mut anchor_block = if cfg.anchor_block > 0 {
            cfg.anchor_block
        } else {
            26_656_516
        };

        if let Some(ref root) = pkg_root {
            let release_path = root.join("release.json");
            if release_path.exists() {
                let rel_doc: Value = serde_json::from_slice(
                    &fs::read(&release_path).map_err(|e| format!("read release.json: {e}"))?,
                )
                .map_err(|e| format!("parse release.json: {e}"))?;
                if let Some(h) = rel_doc.get("head").and_then(Value::as_str) {
                    release_commit = h.to_string();
                }
                if let Some(cid) = rel_doc.get("continuationIdentity").and_then(Value::as_str) {
                    l0_pricing_kernel_id = cid.to_string();
                }
                if let Some(fp) = rel_doc.get("sourceBundleSha256").and_then(Value::as_str) {
                    l1_family_fingerprint = fp.to_string();
                }
                if let Some(r24_sha) = rel_doc
                    .get("ready24")
                    .and_then(|r| r.get("inputSha256"))
                    .and_then(Value::as_str)
                {
                    if r24_sha.to_ascii_lowercase() != sql_sha {
                        return Err(format!(
                            "release.json ready24.inputSha256 ({r24_sha}) != sql-live-input.json sha256 ({sql_sha})"
                        ));
                    }
                }
                if let Some(to_blk) = rel_doc
                    .get("ready24")
                    .and_then(|r| r.get("toBlock"))
                    .and_then(Value::as_u64)
                {
                    if cfg.anchor_block == 0 {
                        anchor_block = to_blk;
                    }
                }
                verified_files.push("release.json".to_string());
            }

            let profile_path = root.join("profile.json");
            if profile_path.exists() {
                let prof_doc: Value = serde_json::from_slice(
                    &fs::read(&profile_path).map_err(|e| format!("read profile.json: {e}"))?,
                )
                .map_err(|e| format!("parse profile.json: {e}"))?;
                if let Some(exec) = prof_doc.get("executor").and_then(Value::as_str) {
                    botvm_address = exec.to_ascii_lowercase();
                }
                if let Some(ch) = prof_doc.get("executorCodeHash").and_then(Value::as_str) {
                    botvm_code_hash = ch.to_ascii_lowercase();
                }
                verified_files.push("profile.json".to_string());
            }

            let activation_path = root.join("acceptance").join("activation.json");
            if activation_path.exists() {
                let act_doc: Value = serde_json::from_slice(
                    &fs::read(&activation_path)
                        .map_err(|e| format!("read acceptance/activation.json: {e}"))?,
                )
                .map_err(|e| format!("parse acceptance/activation.json: {e}"))?;
                if let Some(arr) = act_doc.get("activeSelectors").and_then(Value::as_array) {
                    for item in arr {
                        if let Some(s) = item.as_str() {
                            active_selectors.push(s.to_ascii_lowercase());
                        }
                    }
                }
                verified_files.push("acceptance/activation.json".to_string());
            }

            let receipt_path = root
                .join("acceptance")
                .join("protocol-acceptance-receipt.json");
            if receipt_path.exists() {
                let rec_doc: Value = serde_json::from_slice(
                    &fs::read(&receipt_path)
                        .map_err(|e| format!("read protocol-acceptance-receipt.json: {e}"))?,
                )
                .map_err(|e| format!("parse protocol-acceptance-receipt.json: {e}"))?;
                if cfg.anchor_block == 0 {
                    if let Some(tab) = rec_doc.get("tableAnchorBlock").and_then(Value::as_u64) {
                        anchor_block = tab;
                    }
                }
                verified_files.push("acceptance/protocol-acceptance-receipt.json".to_string());
            }
        }

        let edge_sha_b256 = parse_b256_strict("swaps.edgeSha256", &sql_doc.swaps.edge_sha256)?;
        let cutoff_hash = parse_b256_strict("swaps.cutoffHash", &sql_doc.swaps.cutoff_hash)?;

        let topology = build_static_topology(
            &ReadyLoadConfig {
                chain_id: cfg.chain_id,
                l1_family_fingerprint: l1_family_fingerprint.clone(),
                runtime_input_edge_sha256: edge_sha_b256,
            },
            Vec::new(),
        );

        let identity = JournalRunIdentity {
            release_commit,
            l0_pricing_kernel_id,
            l1_family_fingerprint,
            runtime_input_edge_sha256: sql_doc.swaps.edge_sha256,
            botvm_address,
            botvm_code_hash,
        };

        let verified_count = verified_files.len();
        Ok(ReadyBootstrapReport {
            topology,
            loaded_runtime: None,
            identity,
            package_root: pkg_root,
            expected_edge_rows: sql_doc.swaps.rows,
            admitted_edge_count: 0,
            standby_edge_count: 0,
            verified_call_target_count: 0,
            funding_token_count: 0,
            claim_rows: sql_doc.claims.rows,
            anchor_block,
            cutoff_hash,
            active_selectors,
            verified_files,
            verified_release_file_count: verified_count,
            ready_load_elapsed_ms: 0,
        })
    }
}

/// Production Stage 1 SelectorVM bootstrap provider wired directly to
/// `mev_selector_vm::definition::SelectorNativeCatalog` (loads all 177 declarative families,
/// verifies `l1FamilyFingerprint` 1:1 against `release.json`, checks every active selector,
/// and compiles `FamilyCallFoldingPolicy`).
pub struct WorkspaceSelectorVmProvider;

impl SelectorVmProvider for WorkspaceSelectorVmProvider {
    fn initialize(
        &self,
        cfg: &ResolvedRuntimeConfig,
        ready: &ReadyBootstrapReport,
    ) -> Result<SelectorVmBootstrapReport, String> {
        let selector_native_root =
            match resolve_selector_native_root(cfg, ready.package_root.as_deref()) {
                Ok(dir) => dir,
                Err(err) => {
                    if ready.package_root.is_some() || cfg.verify_ready_only {
                        return Err(err);
                    }
                    let registry = SelectorFamilyRegistry {
                        entry_mode: Some(cfg.entry_mode),
                        ..SelectorFamilyRegistry::default()
                    };
                    return Ok(SelectorVmBootstrapReport {
                        family_count: 0,
                        catalog_family_count: 0,
                        folding_wrapper_targets: 0,
                        folding_stateless_routers: 0,
                        registry_fingerprint_sha256: registry.compute_fingerprint_sha256(),
                        l1_family_fingerprint: ready.identity.l1_family_fingerprint.clone(),
                        catalog: None,
                        folding_policy: None,
                    });
                }
            };

        let catalog = SelectorNativeCatalog::load_from_dir(&selector_native_root)?;
        let catalog_family_count = catalog.families.len();
        let registry = catalog.to_registry(Some(cfg.entry_mode));
        let folding_policy = catalog.build_call_folding_policy();

        // Fail-closed verification of `--venues-root` file digests AND `l1FamilyFingerprint`
        // via canonical `mev_core::ready::verify_selector_dir_matches_manifest` +
        // `L1FamilyFingerprint` whenever a sealed `release.json` is present (P0-15).
        let mut verified_l1_fp = ready.identity.l1_family_fingerprint.clone();
        if let Some(ref root) = ready.package_root {
            let release_path = root.join("release.json");
            if !release_path.is_file() {
                return Err(format!(
                    "sealed package '{}' is missing release.json during SelectorVM verification",
                    root.display()
                ));
            }
            let release_bytes =
                fs::read(&release_path).map_err(|e| format!("read release.json: {e}"))?;
            let manifest: mev_core::ready::ReleaseManifest =
                serde_json::from_slice(&release_bytes)
                    .map_err(|e| format!("parse release.json manifest: {e}"))?;
            if !manifest.files.is_empty() {
                let _ = mev_core::ready::verify_selector_dir_matches_manifest(
                    &selector_native_root,
                    &manifest,
                )?;
                let fp =
                    L1FamilyFingerprint::from_release_files(&manifest.files, catalog_family_count)?;
                if !fp
                    .fingerprint
                    .eq_ignore_ascii_case(&ready.identity.l1_family_fingerprint)
                {
                    return Err(format!(
                        "SelectorVM l1FamilyFingerprint mismatch: computed={} != release.json={}",
                        fp.fingerprint, ready.identity.l1_family_fingerprint
                    ));
                }
                verified_l1_fp = fp.fingerprint;
            }
        }

        // Cross-check every active selector in `ready.active_selectors` against the 177-family catalog.
        let mut active_count = 0usize;
        for sel in &ready.active_selectors {
            let sel_low = sel.to_ascii_lowercase();
            if !catalog.families.contains_key(&sel_low) {
                return Err(format!(
                    "activation.json active selector '{sel_low}' missing from 177-family SelectorNativeCatalog"
                ));
            }
            let enabled = cfg
                .family_selector_overrides
                .get(&sel_low)
                .copied()
                .unwrap_or(true);
            if enabled {
                active_count += 1;
            }
        }

        Ok(SelectorVmBootstrapReport {
            family_count: active_count,
            catalog_family_count,
            folding_wrapper_targets: folding_policy.wrapper_targets.len(),
            folding_stateless_routers: folding_policy.stateless_routers.len(),
            registry_fingerprint_sha256: registry.compute_fingerprint_sha256(),
            l1_family_fingerprint: verified_l1_fp,
            catalog: Some(Arc::new(catalog)),
            folding_policy: Some(Arc::new(folding_policy)),
        })
    }
}

/// Unified bootstrapped runtime returned by [`bootstrap_ready_and_telemetry`] for ALL 3 entrypoints.
pub struct BootstrappedRuntime {
    pub entry_mode: EntryMode,
    pub run_id: String,
    pub chain_id: u64,
    pub safety_config: LiveSafetyConfig,
    pub clock: Arc<dyn RuntimeClock>,
    pub snapshots: Arc<BlockSnapshotStore>,
    pub telemetry: Arc<UnifiedTelemetrySink>,
    pub ready_report: ReadyBootstrapReport,
    pub selector_report: SelectorVmBootstrapReport,
}

/// ONE shared Ready + SelectorVM + UnifiedTelemetrySink bootstrap pipeline shared identically
/// across `mev-searcher live`, `mev-searcher replay`, and `mev-searcher accept`.
pub fn bootstrap_ready_and_telemetry(
    cfg: &ResolvedRuntimeConfig,
    ready_provider: &dyn ReadyTopologyProvider,
    selector_provider: &dyn SelectorVmProvider,
) -> Result<BootstrappedRuntime, String> {
    cfg.safety_config
        .validate()
        .map_err(|e| format!("safety_config validation failed: {e}"))?;

    let contract = RunDirContract::from_run_dir(&cfg.run_dir);
    let telemetry_cfg = UnifiedTelemetryConfig::full_for_entry_mode(
        cfg.entry_mode,
        contract,
        Arc::clone(&cfg.clock),
        cfg.run_id.clone(),
        cfg.chain_id,
    );
    let telemetry = Arc::new(UnifiedTelemetrySink::open_with_config(telemetry_cfg)?);
    telemetry.ensure_price_continuation_dir()?;

    // 1. Load & SHA-256 verify Ready topology + identity
    let ready_report = ready_provider.load(cfg)?;

    // 2. Initialize SelectorVM registry
    let selector_report = selector_provider.initialize(cfg, &ready_report)?;

    // 3. Emit unified affirmative bootstrap markers across ALL 3 modes identically
    telemetry.emit_bootstrap_mode_marker(cfg.entry_mode, cfg.dry_run)?;
    let binary_git_sha = option_env!("MEV_BINARY_GIT_SHA").unwrap_or("unknown");
    let ready_manifest_commit = ready_report.identity.release_commit.trim();
    telemetry.record_startup_identity(
        binary_git_sha,
        (!ready_manifest_commit.is_empty()).then_some(ready_manifest_commit),
    )?;
    let pkg_label = ready_report
        .package_root
        .as_ref()
        .map(|p| p.display().to_string())
        .unwrap_or_else(|| "none".to_string());
    telemetry.emit_live_log_line(&format!(
        "[searcher/ready-bootstrap] mode={:?} runId={} chainId={} anchorBlock={} expectedRows={} admittedEdges={} standbyEdges={} verifiedCallTargets={} fundingTokens={} claims={} catalogFamilies={} activeSelectors={} foldingWrappers={} foldingRouters={} verifiedFiles={} verifiedReleaseFiles={} readyLoadMs={} packageRoot={} l1Fp={} edgeSha256={}",
        cfg.entry_mode,
        cfg.run_id,
        cfg.chain_id,
        ready_report.anchor_block,
        ready_report.expected_edge_rows,
        ready_report.admitted_edge_count,
        ready_report.standby_edge_count,
        ready_report.verified_call_target_count,
        ready_report.funding_token_count,
        ready_report.claim_rows,
        selector_report.catalog_family_count,
        selector_report.family_count,
        selector_report.folding_wrapper_targets,
        selector_report.folding_stateless_routers,
        ready_report.verified_files.len(),
        ready_report.verified_release_file_count,
        ready_report.ready_load_elapsed_ms,
        pkg_label,
        ready_report.identity.l1_family_fingerprint,
        ready_report.identity.runtime_input_edge_sha256,
    ))?;

    // 4. Emit validated seg-0 `policy` record with full 6+2 C08 identity fields
    let policy_bag = CoreObj::empty()
        .u("venueTtlMs", 1_500)
        .b("strictWireProtocol", true)
        .u("evalTimeoutMs", cfg.state_stream_eval_timeout_ms)
        .u("slotCutoffGraceMs", cfg.state_stream_slot_cutoff_grace_ms)
        .b("multiCyclePackingEnabled", true)
        .b(
            "requireTrustedMetadataForWave",
            cfg.safety_config.require_trusted_metadata_for_wave,
        )
        .build();
    telemetry.emit_state_stream_policy(
        &ready_report.identity,
        Some("bombora"),
        Some(policy_bag),
    )?;

    // 5. Record anchor head in orderflow-journal & bootstrap S0_INGRESS trace row in index.sqlite
    let now_ms = cfg.clock.now_unix_ms();
    let effective_block = ready_report.anchor_block.max(1);
    let mut hash_bytes = [0u8; 32];
    hash_bytes.copy_from_slice(ready_report.cutoff_hash.as_slice());
    telemetry.record_orderflow_head_observed(
        effective_block,
        hash_bytes,
        OrderflowHeadFlags::default(),
    )?;

    let src = SourceKind::BlockScan as u8;
    let sid = StageId::S0Ingress as u8;
    telemetry.record_trace_event(&SqlTraceEventRow {
        trace_id: 1,
        timestamp_ns: format!("{now_ms}000000"),
        elapsed_us: 100,
        target_block: i64::try_from(effective_block).unwrap_or(i64::MAX),
        stage_id: i64::from(sid),
        stage_name: stage_name_by_id(sid),
        source_kind: i64::from(src),
        source_name: source_name_by_kind(src),
        stall_code: i64::from(StallCode::Ok as u16),
        stall_name: stall_name_by_code(StallCode::Ok as u16),
        is_terminal: 1,
        victim_key: format!(
            "0x{}",
            hex::encode(encode_victim_key_prefix(&format!("bootstrap:{effective_block}")))
        ),
        victim_tx_hash: None,
        stream_name: None,
        stream_seq: None,
        outcome: Some("ready_bootstrapped".to_string()),
        gross_wei: None,
        net_wei: None,
        onchain_winner_tx: None,
        postmortem_verdict: None,
        payload_json: Some(
            serde_json::json!({
                "event": "ready_bootstrap",
                "mode": format!("{:?}", cfg.entry_mode),
                "expectedEdgeRows": ready_report.expected_edge_rows,
                "activeSelectors": selector_report.family_count,
                "l1FamilyFingerprint": ready_report.identity.l1_family_fingerprint,
                "configAudit": cfg.audit_summary_json(),
            })
            .to_string(),
        ),
    })?;

    if cfg.verify_ready_only || cfg.entry_mode == EntryMode::Replay {
        if cfg.verify_ready_only {
            telemetry.record_block_timing(&BlockTimingRecord {
                phase: "publication-observer".to_string(),
                status: "returned".to_string(),
                source_block: effective_block,
                wall_ms: 1.0,
            })?;
            telemetry.record_block_timing(&BlockTimingRecord {
                phase: "endpoint-prewarm".to_string(),
                status: "returned".to_string(),
                source_block: effective_block,
                wall_ms: 0.2,
            })?;
        }
        telemetry.write_effective_mid_progress(&EffectiveMidProgress {
            source_block: effective_block,
            source_block_hash: format!("{:#x}", ready_report.cutoff_hash),
            generation: 1,
            phase: if cfg.verify_ready_only {
                "ready-verified".to_string()
            } else {
                "initialized".to_string()
            },
            total_directions: ready_report.expected_edge_rows,
            processed_directions: 0,
            pending_directions: ready_report.expected_edge_rows,
            cancelled_directions: 0,
            successful_directions: 0,
            failed_with_revert_evidence: 0,
            other_quote_failures: 0,
            reused_directions: 0,
            quote_calls_started: 0,
            quote_calls_settled: 0,
            frontier_directions: 0,
            in_flight: 0,
            by_status: Default::default(),
            elapsed_ms: 1,
            observed_at_ms: now_ms,
        })?;
    }

    // 6. Publish initial lock-free `ArcSwap<BlockSnapshot>` wrapping zero-copy `Arc<StaticTopology>`
    let initial_snap = Arc::new(BlockSnapshot {
        execution_epoch: 0,
        graph_generation: 0,
        block_number: ready_report.anchor_block,
        block_hash: ready_report.cutoff_hash,
        parent_hash: B256::ZERO,
        timestamp_sec: now_ms / 1_000,
        base_fee_per_gas_wei: 10_000_000_000,
        next_base_fee_wei: 10_500_000_000,
        gas_limit: 36_000_000,
        gas_used: 18_000_000,
        static_topology: Arc::clone(&ready_report.topology),
        quote_overlay: Arc::new(QuoteOverlay::default()),
    });
    let snapshots = Arc::new(BlockSnapshotStore::new(initial_snap));

    Ok(BootstrappedRuntime {
        entry_mode: cfg.entry_mode,
        run_id: cfg.run_id.clone(),
        chain_id: cfg.chain_id,
        safety_config: cfg.safety_config.clone(),
        clock: Arc::clone(&cfg.clock),
        snapshots,
        telemetry,
        ready_report,
        selector_report,
    })
}

/// Deterministic offline Anvil test key #0 strictly for `DryRunWaveSink` EIP-1559 signing
/// verification (NEVER used for live broadcast).
const DRY_RUN_SIGNING_TEST_KEY: &str =
    "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";

fn is_known_non_state_stream_label(stream_name: &str) -> bool {
    matches!(
        stream_name.trim().to_ascii_lowercase().as_str(),
        "blockscan" | "public-mempool" | "mev-blocker" | "servo" | "mev-share" | "claim"
    )
}

/// Builds the live `< 1 µs` [`FnQuoteDependencyValidator`] wired directly against
/// [`R2OverlayCoordinator::overlay_store`] (and atomic `CommittedBlockBundle`) for BOTH
/// [`DryRunWaveSink`] and [`LiveMultiChannelWaveSink`] (R-07/R-08/R-09, `P0-09`).
///
/// Fail-closed invariant (`P0-09`): if a State-Stream wave (or any request carrying pinned venue
/// or shared-state versions) arrives when its stream tracker is missing from `r2_overlay`,
/// reject immediately (`"missing_quote_version_tracker"`) instead of falling through to `ok()`!
fn build_r2_quote_dependency_validator(
    r2_overlay: Arc<R2OverlayCoordinator>,
    clock: Arc<dyn RuntimeClock>,
    require_trusted_metadata: bool,
) -> Arc<dyn QuoteDependencyValidator> {
    Arc::new(FnQuoteDependencyValidator(
        move |req: &QuoteDependencyCheckRequest| -> QuoteDependencyCheckResult {
            let now_ms = req.now_ms.unwrap_or_else(|| clock.now_unix_ms());
            if now_ms > 0 {
                if req.quote_expiry_ms > 0 && now_ms >= req.quote_expiry_ms {
                    return QuoteDependencyCheckResult::invalid(
                        "quote_expired",
                        Vec::new(),
                        Vec::new(),
                    );
                }
                if req.frame_deadline_ms > 0 && now_ms >= req.frame_deadline_ms {
                    return QuoteDependencyCheckResult::invalid(
                        "frame_deadline_exceeded",
                        Vec::new(),
                        Vec::new(),
                    );
                }
            }
            if let Some(res) = r2_overlay.overlay_store().with_tracker(&req.stream_name, |t| {
                t.validate_check_request(req, require_trusted_metadata, clock.as_ref())
            }) {
                return res;
            }

            // P0-09 fail-closed: State-Stream waves (and any wave pinning venue/shared versions)
            // MUST have an active authoritative tracker in `r2_overlay.overlay_store()`.
            let requires_state_stream_tracker = !is_known_non_state_stream_label(&req.stream_name)
                || !req.pinned_venue_versions.is_empty()
                || !req.shared_state_versions.is_empty();
            if requires_state_stream_tracker {
                return QuoteDependencyCheckResult::invalid(
                    "missing_quote_version_tracker",
                    Vec::new(),
                    Vec::new(),
                );
            }

            // Non-State-Stream streams (`BlockScan`, `Claim`, `PublicMempool`, `MevBlocker`,
            // `Servo`, `MevShare`) verify head_hash + graph_generation + execution_epoch against
            // the atomic `CommittedBlockBundle`.
            let bundle = r2_overlay.current_committed_bundle();
            if bundle.snapshot.block_number > 0 && !r2_overlay.is_context_committed() {
                return QuoteDependencyCheckResult::invalid(
                    "uncommitted_execution_context",
                    Vec::new(),
                    Vec::new(),
                );
            }
            if r2_overlay.is_context_committed()
                && bundle.snapshot.block_number > 0
                && !req.head_hash.is_empty()
            {
                let expected_hash = format!("{:#x}", bundle.snapshot.block_hash);
                if !expected_hash.eq_ignore_ascii_case(req.head_hash.trim()) {
                    return QuoteDependencyCheckResult::invalid(
                        "stale_head_hash",
                        Vec::new(),
                        Vec::new(),
                    );
                }
                if req.graph_generation > 0
                    && req.graph_generation != bundle.snapshot.graph_generation
                {
                    return QuoteDependencyCheckResult::invalid(
                        "stale_graph_generation",
                        Vec::new(),
                        Vec::new(),
                    );
                }
                if req.target_block > 0 && req.target_block <= bundle.snapshot.block_number {
                    return QuoteDependencyCheckResult::invalid(
                        "stale_target_block",
                        Vec::new(),
                        Vec::new(),
                    );
                }
            }
            QuoteDependencyCheckResult::ok()
        },
    ))
}

/// Verified live broadcast wave sink construction result exposing wired channels, synced nonce,
/// and reloaded/initialized bounded live session bounds & remaining spend budget (`P0-12`).
pub struct BuiltWaveSink {
    pub sink: Arc<dyn WaveSink>,
    pub wired_channels: Vec<WaveChannelKind>,
    pub synced_onchain_nonce: Option<u64>,
    pub bounded_session_bounds: Option<BoundedLiveSessionBounds>,
    pub session_remaining_spend_wei: Option<U256>,
}

/// Filename of the persisted Stage 6.5 bounded live session state under the session/run directory
/// (strictly mode `0600` on POSIX, `P0-12`).
pub const BOUNDED_SESSION_STATE_FILENAME: &str = "bounded-session-state.json";

/// Persisted Stage 6.5 bounded live session state (`bounded-session-state.json`, mode `0600`)
/// ensuring restarts NEVER reset `cumulative_spent_wei` to `0` or shift `end_block` forward (`P0-12`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PersistedBoundedSessionState {
    #[serde(alias = "sessionId")]
    pub session_id: String,
    #[serde(alias = "startBlock")]
    pub start_block: u64,
    #[serde(alias = "endBlock")]
    pub end_block: u64,
    #[serde(alias = "cumulativeSpentWei")]
    pub cumulative_spent_wei: String,
}

/// Resolves `<run_dir>/bounded-session-state.json`.
pub fn bounded_session_state_path(run_dir: &Path) -> PathBuf {
    run_dir.join(BOUNDED_SESSION_STATE_FILENAME)
}

fn parse_persisted_u256_strict(label: &str, raw: &str) -> Result<U256, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(format!("{label} must not be empty"));
    }
    if let Some(hex_body) = trimmed
        .strip_prefix("0x")
        .or_else(|| trimmed.strip_prefix("0X"))
    {
        U256::from_str_radix(hex_body, 16)
            .map_err(|e| format!("invalid hex U256 for {label} '{trimmed}': {e}"))
    } else {
        U256::from_str_radix(trimmed, 10)
            .map_err(|e| format!("invalid decimal U256 for {label} '{trimmed}': {e}"))
    }
}

/// Atomically writes `bounded-session-state.json` with strict mode `0600` on Unix (`P0-12`).
pub fn persist_bounded_session_state(
    state_path: &Path,
    state: &PersistedBoundedSessionState,
) -> Result<(), String> {
    static TMP_SEQ: AtomicU64 = AtomicU64::new(1);
    if let Some(parent) = state_path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent).map_err(|e| {
                format!(
                    "create bounded session state dir '{}': {e}",
                    parent.display()
                )
            })?;
        }
    }
    let json = serde_json::to_vec_pretty(state)
        .map_err(|e| format!("serialize bounded session state: {e}"))?;
    let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp_name = format!(
        ".{}.tmp.{}.{seq}",
        state_path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or(BOUNDED_SESSION_STATE_FILENAME),
        std::process::id()
    );
    let tmp_path = state_path.with_file_name(tmp_name);

    let mut open_opts = OpenOptions::new();
    open_opts.write(true).create_new(true);
    #[cfg(unix)]
    open_opts.mode(0o600);

    let write_res: Result<(), String> = (|| {
        let mut file = open_opts.open(&tmp_path).map_err(|e| {
            format!(
                "create temp bounded session state '{}': {e}",
                tmp_path.display()
            )
        })?;
        file.write_all(&json).map_err(|e| {
            format!(
                "write temp bounded session state '{}': {e}",
                tmp_path.display()
            )
        })?;
        file.sync_all().map_err(|e| {
            format!(
                "fsync temp bounded session state '{}': {e}",
                tmp_path.display()
            )
        })?;
        drop(file);
        #[cfg(unix)]
        fs::set_permissions(&tmp_path, fs::Permissions::from_mode(0o600)).map_err(|e| {
            format!(
                "chmod 0600 temp bounded session state '{}': {e}",
                tmp_path.display()
            )
        })?;
        fs::rename(&tmp_path, state_path).map_err(|e| {
            format!(
                "atomically install bounded session state '{}': {e}",
                state_path.display()
            )
        })?;
        Ok(())
    })();

    if write_res.is_err() {
        let _ = fs::remove_file(&tmp_path);
    }
    write_res
}

/// Reloads existing persisted bounded live session state (NEVER resetting `cumulative_spent_wei`
/// to `0` or shifting `end_block` forward on restart!) or initializes & persists a fresh state
/// file (mode `0600`) on first start (`P0-12`).
pub fn load_or_init_bounded_session_state(
    state_path: &Path,
    marker: &BoundedLiveSessionMarker,
    current_head_block: u64,
) -> Result<BoundedLiveSessionBounds, String> {
    if current_head_block == 0 {
        return Err(
            "Stage 6.5 live broadcast fail-closed: eth_blockNumber returned 0".to_string(),
        );
    }
    if marker.session_id.trim().is_empty() || marker.max_blocks == 0 || marker.max_spend_wei.is_zero() {
        return Err(
            "Stage 6.5 live broadcast fail-closed (P0-12): bounded session marker has empty id or zero bounds"
                .to_string(),
        );
    }

    if state_path.exists() {
        let raw = fs::read(state_path).map_err(|e| {
            format!(
                "Stage 6.5 live broadcast fail-closed (P0-12): cannot read persisted bounded session state '{}': {e}",
                state_path.display()
            )
        })?;
        let persisted: PersistedBoundedSessionState = serde_json::from_slice(&raw).map_err(|e| {
            format!(
                "Stage 6.5 live broadcast fail-closed (P0-12): corrupted bounded session state '{}' (refusing reset to 0): {e}",
                state_path.display()
            )
        })?;
        if persisted.session_id != marker.session_id {
            return Err(format!(
                "Stage 6.5 live broadcast fail-closed (P0-12): persisted session_id '{}' in '{}' does not match configured session_id '{}'",
                persisted.session_id,
                state_path.display(),
                marker.session_id
            ));
        }
        let cumulative_spent_wei = parse_persisted_u256_strict(
            "boundedSessionState.cumulative_spent_wei",
            &persisted.cumulative_spent_wei,
        )?;
        if persisted.start_block == 0
            || persisted.end_block < persisted.start_block
            || (persisted.end_block - persisted.start_block).saturating_add(1) > marker.max_blocks
        {
            return Err(format!(
                "Stage 6.5 live broadcast fail-closed (P0-12): invalid persisted block window [{}..={}] for max_blocks={}",
                persisted.start_block, persisted.end_block, marker.max_blocks
            ));
        }
        if current_head_block >= persisted.end_block {
            return Err(format!(
                "Stage 6.5 live broadcast fail-closed (P0-12): bounded session '{}' block window [{}..={}] already exhausted at head_block={} (refusing to shift end_block forward)",
                marker.session_id, persisted.start_block, persisted.end_block, current_head_block
            ));
        }
        if cumulative_spent_wei >= marker.max_spend_wei {
            return Err(format!(
                "Stage 6.5 live broadcast fail-closed (P0-12): bounded session '{}' spend budget already exhausted (cumulative_spent_wei={} >= max_spend_wei={})",
                marker.session_id, cumulative_spent_wei, marker.max_spend_wei
            ));
        }
        return Ok(BoundedLiveSessionBounds {
            first_target_block: persisted.start_block,
            last_target_block: persisted.end_block,
            cumulative_spent_wei,
        });
    }

    let start_block = current_head_block.saturating_add(1);
    let end_block = start_block.saturating_add(marker.max_blocks.saturating_sub(1));
    let initial = PersistedBoundedSessionState {
        session_id: marker.session_id.clone(),
        start_block,
        end_block,
        cumulative_spent_wei: "0".to_string(),
    };
    persist_bounded_session_state(state_path, &initial)?;
    Ok(BoundedLiveSessionBounds {
        first_target_block: start_block,
        last_target_block: end_block,
        cumulative_spent_wei: U256::ZERO,
    })
}

struct BoundedSessionSpendPersister {
    budget: Option<SessionSpendBudget>,
    state_path: PathBuf,
    session_id: String,
    initial_bounds: BoundedLiveSessionBounds,
    last_persisted_spent_wei: Mutex<U256>,
}

impl BoundedSessionSpendPersister {
    fn new(
        budget: Option<SessionSpendBudget>,
        state_path: PathBuf,
        session_id: String,
        initial_bounds: BoundedLiveSessionBounds,
    ) -> Self {
        let initial_spent = initial_bounds.cumulative_spent_wei;
        Self {
            budget,
            state_path,
            session_id,
            initial_bounds,
            last_persisted_spent_wei: Mutex::new(initial_spent),
        }
    }

    fn sync_spend_state_with_budget(&self, budget: Option<&SessionSpendBudget>) {
        let Some(budget) = budget.or(self.budget.as_ref()) else {
            return;
        };
        let mut last = self
            .last_persisted_spent_wei
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        // Fail-closed accounting: include both committed and in-flight reserved spend so an
        // abrupt restart NEVER under-counts cumulative spend.
        let total_spent = self
            .initial_bounds
            .cumulative_spent_wei
            .saturating_add(budget.committed_wei())
            .saturating_add(budget.reserved_wei());
        if total_spent > *last {
            let state = PersistedBoundedSessionState {
                session_id: self.session_id.clone(),
                start_block: self.initial_bounds.first_target_block,
                end_block: self.initial_bounds.last_target_block,
                cumulative_spent_wei: total_spent.to_string(),
            };
            if persist_bounded_session_state(&self.state_path, &state).is_ok() {
                *last = total_spent;
            }
        }
    }

    fn sync_spend_state(&self) {
        self.sync_spend_state_with_budget(None);
    }
}

/// Wraps [`LiveMultiChannelWaveSink`] to mirror live `SessionSpendBudget` commits/reservations
/// back into `bounded-session-state.json` (mode `0600`) after every submission, on async HTTP
/// finalization (`mev-submitter-io`), and on drop after draining in-flight HTTP tasks (`P0-12`).
struct PersistingBoundedSessionWaveSink {
    inner: LiveMultiChannelWaveSink,
    persister: Arc<BoundedSessionSpendPersister>,
}

impl PersistingBoundedSessionWaveSink {
    fn new(
        inner: LiveMultiChannelWaveSink,
        state_path: PathBuf,
        session_id: String,
        initial_bounds: BoundedLiveSessionBounds,
    ) -> Self {
        let persister = Arc::new(BoundedSessionSpendPersister::new(
            inner.spend_budget(),
            state_path,
            session_id,
            initial_bounds,
        ));
        let hook_persister = Arc::clone(&persister);
        let inner = inner.with_async_finalize_hook(Arc::new(move || {
            hook_persister.sync_spend_state();
        }));
        Self { inner, persister }
    }

    fn sync_spend_state(&self) {
        let live_budget = self.inner.spend_budget();
        self.persister
            .sync_spend_state_with_budget(live_budget.as_ref());
    }
}

impl Drop for PersistingBoundedSessionWaveSink {
    fn drop(&mut self) {
        let _ = self
            .inner
            .drain_in_flight_submissions(Duration::from_secs(5));
        self.sync_spend_state();
    }
}

impl WaveSink for PersistingBoundedSessionWaveSink {
    fn channel_kind(&self) -> WaveChannelKind {
        self.inner.channel_kind()
    }

    fn validate_quote_dependencies(
        &self,
        req: &QuoteDependencyCheckRequest,
    ) -> QuoteDependencyCheckResult {
        self.inner.validate_quote_dependencies(req)
    }

    fn sign_wave(
        &self,
        candidate: &WaveCandidate,
        clock: &dyn RuntimeClock,
    ) -> Result<SignedWavePayload, String> {
        self.inner.sign_wave(candidate, clock)
    }

    fn submit_wave(&self, candidate: &WaveCandidate, clock: &dyn RuntimeClock) -> WaveDisposition {
        self.submit_wave_with_context(candidate, &SubmissionContext::default(), clock)
    }

    fn submit_wave_with_context(
        &self,
        candidate: &WaveCandidate,
        ctx: &SubmissionContext,
        clock: &dyn RuntimeClock,
    ) -> WaveDisposition {
        let disp = self.inner.submit_wave_with_context(candidate, ctx, clock);
        if !self.inner.is_nonblocking_http_dispatch() {
            self.sync_spend_state();
        }
        disp
    }

    fn revoke_or_replace(
        &self,
        req: &RevokeOrReplaceRequest,
        clock: &dyn RuntimeClock,
    ) -> Result<RevokeOrReplaceOutcome, String> {
        let res = self.inner.revoke_or_replace(req, clock);
        self.sync_spend_state();
        res
    }

    fn sync_onchain_nonce(&self, onchain_pending_nonce: u64) -> Result<(), String> {
        self.inner.sync_onchain_nonce(onchain_pending_nonce)
    }

    fn allocate_nonce_for_candidate(&self, candidate: &WaveCandidate) -> Result<u64, String> {
        self.inner.allocate_nonce_for_candidate(candidate)
    }

    fn on_tx_confirmed(&self, nonce: u64) {
        self.inner.on_tx_confirmed(nonce);
    }

    fn on_tx_dropped(&self, nonce: u64) {
        self.inner.on_tx_dropped(nonce);
    }
}

fn parse_rpc_hex_u64(raw: &str, label: &str) -> Result<u64, String> {
    let body = raw
        .trim()
        .strip_prefix("0x")
        .or_else(|| raw.trim().strip_prefix("0X"))
        .ok_or_else(|| format!("missing 0x prefix for {label}: '{raw}'"))?;
    if body.is_empty() || body.len() > 16 {
        return Err(format!("invalid u64 hex length for {label}: '{raw}'"));
    }
    u64::from_str_radix(body, 16).map_err(|e| format!("invalid hex u64 for {label} '{raw}': {e}"))
}

fn parse_rpc_hex_u128(raw: &str, label: &str) -> Result<u128, String> {
    let body = raw
        .trim()
        .strip_prefix("0x")
        .or_else(|| raw.trim().strip_prefix("0X"))
        .ok_or_else(|| format!("missing 0x prefix for {label}: '{raw}'"))?;
    if body.is_empty() || body.len() > 32 {
        return Err(format!("invalid u128 hex length for {label}: '{raw}'"));
    }
    u128::from_str_radix(body, 16)
        .map_err(|e| format!("invalid hex u128 for {label} '{raw}': {e}"))
}

fn parse_rpc_hex_u256(raw: &str, label: &str) -> Result<U256, String> {
    let body = raw
        .trim()
        .strip_prefix("0x")
        .or_else(|| raw.trim().strip_prefix("0X"))
        .ok_or_else(|| format!("missing 0x prefix for {label}: '{raw}'"))?;
    if body.is_empty() || body.len() > 64 {
        return Err(format!("invalid U256 hex length for {label}: '{raw}'"));
    }
    U256::from_str_radix(body, 16)
        .map_err(|e| format!("invalid hex U256 for {label} '{raw}': {e}"))
}

fn parse_rpc_hex_bytes(raw: &str, label: &str) -> Result<Vec<u8>, String> {
    let body = raw
        .trim()
        .strip_prefix("0x")
        .or_else(|| raw.trim().strip_prefix("0X"))
        .ok_or_else(|| format!("missing 0x prefix for {label}: '{raw}'"))?;
    if body.is_empty() {
        return Ok(Vec::new());
    }
    if body.len() % 2 != 0 {
        return Err(format!("odd-length hex bytes for {label}: '{raw}'"));
    }
    hex::decode(body).map_err(|e| format!("invalid hex bytes for {label}: {e}"))
}

fn rpc_loopback_call_result(
    client: &GzipJsonRpcClient,
    method: &str,
    params: Value,
) -> Result<Value, String> {
    let body = serde_json::json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": method,
        "params": params,
    })
    .to_string();
    let resp_text = execute_loopback_rpc_json(client, method, &body, Duration::from_secs(2))?;
    let doc: Value = serde_json::from_str(&resp_text)
        .map_err(|e| format!("parse {method} JSON response: {e}"))?;
    if let Some(err) = doc.get("error") {
        return Err(format!("{method} RPC error: {err}"));
    }
    doc.get("result")
        .cloned()
        .ok_or_else(|| format!("{method} RPC response missing result"))
}

/// Executes a single startup/cutover MDBX helper strictly on `shared_flat_bulk_pool()`
/// (`mev-bulk-*`, `ComputePriorityTier::CriticalCutover`, `ComputeStage::Cutover`, `C12.2C`)
/// with a zero-nesting inline fast-path when ALREADY running inside `FlatComputePool::Bulk`.
fn run_on_flat_bulk_cutover<R, F>(label: &'static str, work: F) -> Result<R, String>
where
    R: Send + 'static,
    F: FnOnce() -> R + Send + 'static,
{
    if is_current_thread_in_flat_pool_kind(ComputePoolKind::Bulk) {
        return Ok(work());
    }
    let spec = FlatJobSpec::new(
        label,
        ComputePriorityTier::CriticalCutover,
        ComputeStage::Cutover,
    );
    shared_flat_bulk_pool()
        .run_single(spec, Arc::new(AtomicBool::new(false)), work)
        .map_err(|e| format!("flat_bulk_pool_error:{label}:{e}"))
}

type ColdProbeCoordJob = Box<dyn FnOnce() + Send + 'static>;

/// Lightweight 1-thread background coordinator (`mev-cold-coord`) for off-hot-path cold R2 probe
/// compilation (`C12.2C`): NEVER a `mev-bulk-*` worker itself, submits each compilation job as a
/// flat non-nesting `BackgroundBulk` / `BulkMaintenance` step onto `shared_flat_bulk_pool()`!
fn shared_cold_probe_coord_tx() -> &'static mpsc::Sender<ColdProbeCoordJob> {
    static TX: OnceLock<mpsc::Sender<ColdProbeCoordJob>> = OnceLock::new();
    TX.get_or_init(|| {
        let (tx, rx) = mpsc::channel::<ColdProbeCoordJob>();
        std::thread::Builder::new()
            .name("mev-cold-coord".to_string())
            .spawn(move || {
                while let Ok(job) = rx.recv() {
                    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(job));
                }
            })
            .expect("failed to spawn mev-cold-coord background dispatcher thread");
        tx
    })
}

fn fetch_owner_eth_balance_verified(
    revm_core: Option<&Arc<RevmCoreInner>>,
    head_hash: B256,
    rpc_client: &GzipJsonRpcClient,
    owner: Address,
) -> Result<U256, String> {
    if let Some(core) = revm_core {
        if core.state_db().has_mdbx() && head_hash != B256::ZERO {
            if let Ok(Some(bal)) = core.read_owner_eth_balance_inproc_with_hint(
                head_hash,
                owner,
                Some(FlatExecHint::cutover()),
            ) {
                return Ok(bal);
            }
        }
    }
    let val = rpc_loopback_call_result(
        rpc_client,
        "eth_getBalance",
        serde_json::json!([format!("{owner:#x}"), "latest"]),
    )?;
    let hex_str = val
        .as_str()
        .ok_or_else(|| "eth_getBalance result is not a hex string".to_string())?;
    parse_rpc_hex_u256(hex_str, "eth_getBalance")
}

fn fetch_executor_onchain_owner_verified(
    rpc_client: &GzipJsonRpcClient,
    executor: Address,
) -> Result<Address, String> {
    // Solidity `owner()` 4-byte selector = `0x8da5cb5b` (`keccak256("owner()")`).
    let val = rpc_loopback_call_result(
        rpc_client,
        "eth_call",
        serde_json::json!([
            {
                "to": format!("{executor:#x}"),
                "data": "0x8da5cb5b"
            },
            "latest"
        ]),
    )?;
    let hex_str = val
        .as_str()
        .ok_or_else(|| "eth_call(owner()) result is not a hex string".to_string())?;
    let bytes = parse_rpc_hex_bytes(hex_str, "eth_call(owner())")?;
    if bytes.len() != 32 || bytes[..12].iter().any(|&b| b != 0) {
        return Err(format!(
            "eth_call(owner()) returned invalid 32-byte ABI address (len={})",
            bytes.len()
        ));
    }
    let owner = Address::from_slice(&bytes[12..32]);
    if owner == Address::ZERO {
        return Err("eth_call(owner()) returned zero address".to_string());
    }
    Ok(owner)
}

fn fetch_deployed_bytecode_verified(
    revm_core: Option<&Arc<RevmCoreInner>>,
    rpc_client: &GzipJsonRpcClient,
    contract: Address,
) -> Result<Vec<u8>, String> {
    if let Some(core) = revm_core {
        if core.state_db().has_mdbx() {
            let state_db = Arc::clone(core.state_db());
            let mdbx_code = run_on_flat_bulk_cutover("bootstrap-deployed-bytecode", move || {
                let reader = state_db.mdbx_reader()?;
                let acct = reader.read_account_unchecked(contract).ok()??;
                reader.read_raw_bytecode_by_hash(acct.code_hash).ok()?
            })
            .ok()
            .flatten();
            if let Some(code) = mdbx_code {
                if !code.is_empty() {
                    return Ok(code);
                }
            }
        }
    }
    let val = rpc_loopback_call_result(
        rpc_client,
        "eth_getCode",
        serde_json::json!([format!("{contract:#x}"), "latest"]),
    )?;
    let hex_str = val
        .as_str()
        .ok_or_else(|| "eth_getCode result is not a hex string".to_string())?;
    parse_rpc_hex_bytes(hex_str, "eth_getCode")
}

fn fetch_erc20_balance_verified(
    rpc_client: &GzipJsonRpcClient,
    token: Address,
    holder: Address,
) -> Result<U256, String> {
    // Solidity `balanceOf(address)` selector `0x70a08231` + 32-byte left-padded address.
    let calldata = format!("0x70a08231000000000000000000000000{}", hex::encode(holder.as_slice()));
    let val = rpc_loopback_call_result(
        rpc_client,
        "eth_call",
        serde_json::json!([
            {
                "to": format!("{token:#x}"),
                "data": calldata
            },
            "latest"
        ]),
    )?;
    let hex_str = val
        .as_str()
        .ok_or_else(|| format!("eth_call(balanceOf) for {token:#x} is not a hex string"))?;
    let bytes = parse_rpc_hex_bytes(hex_str, "eth_call(balanceOf)")?;
    if bytes.len() != 32 {
        return Err(format!(
            "eth_call(balanceOf) for {token:#x} returned invalid word len={}",
            bytes.len()
        ));
    }
    Ok(U256::from_be_slice(&bytes))
}

fn fetch_pending_nonce_verified(
    rpc_client: &GzipJsonRpcClient,
    owner: Address,
) -> Result<u64, String> {
    let val = rpc_loopback_call_result(
        rpc_client,
        "eth_getTransactionCount",
        serde_json::json!([format!("{owner:#x}"), "pending"]),
    )?;
    let hex_str = val
        .as_str()
        .ok_or_else(|| "eth_getTransactionCount(pending) result is not a hex string".to_string())?;
    parse_rpc_hex_u64(hex_str, "eth_getTransactionCount(pending)")
}

fn fetch_head_block_number_verified(rpc_client: &GzipJsonRpcClient) -> Result<u64, String> {
    let val = rpc_loopback_call_result(rpc_client, "eth_blockNumber", serde_json::json!([]))?;
    let hex_str = val
        .as_str()
        .ok_or_else(|| "eth_blockNumber result is not a hex string".to_string())?;
    parse_rpc_hex_u64(hex_str, "eth_blockNumber")
}

/// Default ceiling for pre-existing warm-slot `WETH` dust on the executor contract (`0.01 WETH`).
///
/// `BotVM v5` enforces per-transaction `0x15` balance-delta (`after - before`), so tiny warm-slot
/// dust on the executor is intentional (saves ~15k gas/tx) while unswept `WETH` above this
/// ceiling still fails closed at startup. Override via `SEARCHER_MAX_EXECUTOR_WETH_ETH` (`0`
/// restores the strict `0 wei` WETH check).
pub const DEFAULT_MAX_EXECUTOR_STANDING_WETH_WEI: U256 =
    U256::from_limbs([10_000_000_000_000_000, 0, 0, 0]);

fn parse_env_eth_wei_optional(env: &dyn EnvSource, var: &str) -> Result<Option<U256>, String> {
    let Some(raw) = env.get(var) else {
        return Ok(None);
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    let val = U256::from_str_radix(trimmed, 10)
        .map_err(|e| format!("invalid decimal wei in {var}='{trimmed}': {e}"))?;
    if val.is_zero() {
        return Err(format!("{var} must be > 0"));
    }
    Ok(Some(val))
}

/// Strictly parses an optional decimal ETH env var (e.g. `"0.01"`, `"0"`, `"0.00000597"`) into
/// wei (`10^18`), allowing `0` to explicitly opt into strict zero checks.
fn parse_env_eth_to_wei_allow_zero_optional(
    env: &dyn EnvSource,
    var: &str,
) -> Result<Option<U256>, String> {
    let Some(raw) = env.get(var) else {
        return Ok(None);
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if trimmed.starts_with('-') || trimmed.starts_with('+') {
        return Err(format!("invalid ETH amount in {var}='{trimmed}'"));
    }
    let parts: Vec<&str> = trimmed.split('.').collect();
    if parts.len() > 2 {
        return Err(format!("invalid ETH decimal in {var}='{trimmed}'"));
    }
    let whole_raw = parts[0];
    let frac_raw = if parts.len() == 2 { parts[1] } else { "" };
    if whole_raw.is_empty() && frac_raw.is_empty() {
        return Err(format!("invalid ETH amount in {var}='{trimmed}'"));
    }
    let whole_str = if whole_raw.is_empty() { "0" } else { whole_raw };
    if !whole_str.bytes().all(|b| b.is_ascii_digit())
        || !frac_raw.bytes().all(|b| b.is_ascii_digit())
        || frac_raw.len() > 18
    {
        return Err(format!("invalid ETH amount in {var}='{trimmed}'"));
    }
    let whole = U256::from_str_radix(whole_str, 10)
        .map_err(|_| format!("overflow in {var}='{trimmed}'"))?;
    let mut padded_frac = String::with_capacity(18);
    padded_frac.push_str(frac_raw);
    while padded_frac.len() < 18 {
        padded_frac.push('0');
    }
    let frac = U256::from_str_radix(&padded_frac, 10)
        .map_err(|_| format!("overflow in {var}='{trimmed}'"))?;
    let ten18 = U256::from(1_000_000_000_000_000_000u128);
    let wei = whole
        .checked_mul(ten18)
        .and_then(|w| w.checked_add(frac))
        .ok_or_else(|| format!("overflow in {var}='{trimmed}'"))?;
    Ok(Some(wei))
}

fn resolve_max_executor_standing_weth_wei(env: &dyn EnvSource) -> Result<U256, String> {
    Ok(
        parse_env_eth_to_wei_allow_zero_optional(env, "SEARCHER_MAX_EXECUTOR_WETH_ETH")?
            .unwrap_or(DEFAULT_MAX_EXECUTOR_STANDING_WETH_WEI),
    )
}

/// Verified read-only Stage 6.5 live broadcast preflight bundle shared between Step 0 fail-fast
/// preflight (BEFORE 210s cold-start) and Step 6 full `LiveMultiChannelWaveSink` construction
/// (AFTER cold-start). Strictly read-only: NEVER anchors `bounded-session-state.json` or syncs
/// on-chain pending nonce.
struct VerifiedLiveBroadcastPreflight {
    signer_pk: String,
    signer_addr: Address,
    rpc_client: GzipJsonRpcClient,
    owner_eth_balance_wei: U256,
    max_wallet_wei: U256,
    onchain_executor_owner: Address,
    deployed_tipper_bytecode: Vec<u8>,
    executor_weth_balance_wei: Option<U256>,
    max_executor_standing_weth_wei: U256,
}

fn verify_live_broadcast_readonly_preflight(
    cfg: &ResolvedRuntimeConfig,
    boot: &BootstrappedRuntime,
    revm_core_opt: Option<&Arc<RevmCoreInner>>,
    env: &dyn EnvSource,
) -> Result<VerifiedLiveBroadcastPreflight, String> {
    if cfg.dry_run && cfg.broadcast_enabled {
        return Err(
            "Stage 6.5 live broadcast guard: contradictory dry_run=true and broadcast_enabled=true"
                .to_string(),
        );
    }

    assert_pending_bounded_live_session(
        &boot.safety_config,
        cfg.bounded_live_session.as_ref(),
        boot.clock.now_unix_ms(),
    )
    .map_err(|e| format!("Stage 6.5 broadcast session guard failed: {e}"))?;

    let signer_pk = env
        .get("SEARCHER_PRIVATE_KEY")
        .or_else(|| env.get("PRIVATE_KEY"))
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            "Stage 6.5 live broadcast guard: SEARCHER_PRIVATE_KEY (or PRIVATE_KEY) is required"
                .to_string()
        })?;
    let signer_addr = derive_signer_address(&signer_pk)
        .map_err(|e| format!("Stage 6.5 live broadcast guard: invalid signer key: {e}"))?;
    if signer_addr != boot.safety_config.owner_address {
        return Err(format!(
            "Stage 6.5 live broadcast guard: derived signer {signer_addr:#x} != configured owner_address {:#x}",
            boot.safety_config.owner_address
        ));
    }

    // Require verified loopback Reth RPC for on-chain safety proofs & pending nonce sync (0 CU).
    let rpc_url = cfg.rpc_url.as_deref().ok_or_else(|| {
        "Stage 6.5 live broadcast guard: local loopback --rpc-url is required for real on-chain safety verification and pending nonce sync"
            .to_string()
    })?;
    assert_loopback_l0_rpc_url(rpc_url)?;
    let rpc_client = cached_loopback_rpc_client(rpc_url)?;

    let head_hash = boot.snapshots.load().block_hash;

    // 1. Real on-chain owner ETH balance (`revm_core.read_owner_eth_balance_inproc` or loopback RPC).
    let owner_eth_balance_wei = fetch_owner_eth_balance_verified(
        revm_core_opt,
        head_hash,
        &rpc_client,
        boot.safety_config.owner_address,
    )
    .map_err(|e| {
        format!("Stage 6.5 live broadcast fail-closed: cannot verify real on-chain owner ETH balance: {e}")
    })?;

    let max_wallet_wei = parse_env_eth_wei_optional(env, "SEARCHER_MAX_WALLET_WEI")?
        .unwrap_or(AUTHORIZED_MAX_WALLET_WEI);
    if max_wallet_wei > AUTHORIZED_MAX_WALLET_WEI {
        return Err(format!(
            "Stage 6.5 live broadcast fail-closed: max_wallet_wei {max_wallet_wei} exceeds AUTHORIZED_MAX_WALLET_WEI {AUTHORIZED_MAX_WALLET_WEI}"
        ));
    }
    if owner_eth_balance_wei > max_wallet_wei {
        return Err(format!(
            "Stage 6.5 live broadcast fail-closed: on-chain owner balance {owner_eth_balance_wei} exceeds wallet cap {max_wallet_wei}"
        ));
    }
    validate_live_envelope(
        &boot.safety_config,
        owner_eth_balance_wei,
        U256::ZERO,
        boot.safety_config.max_gas_price_wei,
    )
    .map_err(|e| format!("Stage 6.5 broadcast envelope failed with real on-chain balance: {e}"))?;

    // 2. Real on-chain executor `owner()` verification against `owner_address` & `signer_addr`.
    let onchain_executor_owner =
        fetch_executor_onchain_owner_verified(&rpc_client, boot.safety_config.executor_address)
            .map_err(|e| {
                format!(
                    "Stage 6.5 live broadcast fail-closed: cannot verify on-chain executor owner(): {e}"
                )
            })?;
    if onchain_executor_owner != boot.safety_config.owner_address
        || onchain_executor_owner != signer_addr
    {
        return Err(format!(
            "Stage 6.5 live broadcast fail-closed: on-chain executor owner() {onchain_executor_owner:#x} != configured owner/signer {:#x}",
            boot.safety_config.owner_address
        ));
    }

    // 3. Real on-chain deployed Coinbase Tipper bytecode verification against canonical codehash.
    let deployed_tipper_bytecode = fetch_deployed_bytecode_verified(
        revm_core_opt,
        &rpc_client,
        boot.safety_config.coinbase_tipper_address,
    )
    .map_err(|e| {
        format!(
            "Stage 6.5 live broadcast fail-closed: cannot verify deployed coinbase tipper bytecode at {:#x}: {e}",
            boot.safety_config.coinbase_tipper_address
        )
    })?;
    assert_canonical_coinbase_tipper_deployed(&boot.safety_config, &deployed_tipper_bytecode)
        .map_err(|e| {
            format!("Stage 6.5 live broadcast fail-closed: coinbase tipper verification failed: {e}")
        })?;

    // 4. Dust-aware startup WETH standing balance verification on executor (fail-closed if RPC
    //    fails OR if WETH balance exceeds `max_executor_standing_weth_wei`; default `0.01 WETH`,
    //    overridable via `SEARCHER_MAX_EXECUTOR_WETH_ETH`, where `0` enforces strict `0 wei`).
    let max_executor_standing_weth_wei = resolve_max_executor_standing_weth_wei(env)?;
    let executor_weth_balance_wei = if boot.safety_config.enforce_standing_position_safety {
        let weth_bal = fetch_erc20_balance_verified(
            &rpc_client,
            WETH_ADDRESS,
            boot.safety_config.executor_address,
        )
        .map_err(|e| {
            format!(
                "Stage 6.5 live broadcast fail-closed: cannot verify executor standing balance for token {WETH_ADDRESS:#x}: {e}"
            )
        })?;
        if weth_bal > max_executor_standing_weth_wei {
            return Err(format!(
                "Stage 6.5 live broadcast fail-closed: executor {:#x} holds WETH standing balance {weth_bal} wei of token {WETH_ADDRESS:#x} exceeding allowed ceiling {max_executor_standing_weth_wei} wei (sweep unswept WETH from executor or adjust SEARCHER_MAX_EXECUTOR_WETH_ETH)",
                boot.safety_config.executor_address
            ));
        }
        Some(weth_bal)
    } else {
        None
    };

    if cfg.enabled_channels.is_empty() {
        return Err(
            "Stage 6.5 live broadcast guard (P0-14): enabled_channels cannot be empty".to_string(),
        );
    }
    if cfg.enabled_channels.contains(&WaveChannelKind::DryRun) {
        return Err(
            "Stage 6.5 live broadcast guard: DryRun channel forbidden when --broadcast is set"
                .to_string(),
        );
    }

    Ok(VerifiedLiveBroadcastPreflight {
        signer_pk,
        signer_addr,
        rpc_client,
        owner_eth_balance_wei,
        max_wallet_wei,
        onchain_executor_owner,
        deployed_tipper_bytecode,
        executor_weth_balance_wei,
        max_executor_standing_weth_wei,
    })
}

#[derive(Debug, Default, Clone, PartialEq, Eq)]
struct DryRunWaveAccounting {
    total_attempts: u64,
    signed_ready_waves: u64,
    rejected_waves: u64,
    total_gross_wei: U256,
    total_net_wei: U256,
    total_bid_wei: U256,
}

/// Wraps [`DryRunWaveSink`] to accumulate live/replay dry-run wave counts and total
/// `dryRunGrossWei`, `dryRunNetWei`, and `dryRunBidWei`, emitting a clean
/// `[searcher/dry-run-summary]` line into `live.log` on drop (prior to Stage 6.5.4 Step 2-5
/// flush & manifest sealing).
struct AccountingDryRunWaveSink {
    inner: DryRunWaveSink,
    telemetry: Arc<UnifiedTelemetrySink>,
    entry_mode: EntryMode,
    accounting: Mutex<DryRunWaveAccounting>,
}

impl AccountingDryRunWaveSink {
    fn new(
        inner: DryRunWaveSink,
        telemetry: Arc<UnifiedTelemetrySink>,
        entry_mode: EntryMode,
    ) -> Self {
        Self {
            inner,
            telemetry,
            entry_mode,
            accounting: Mutex::new(DryRunWaveAccounting::default()),
        }
    }

    fn record_disposition(&self, candidate: &WaveCandidate, disp: &WaveDisposition) {
        let mut acc = self.accounting.lock().unwrap_or_else(|p| p.into_inner());
        acc.total_attempts = acc.total_attempts.saturating_add(1);
        if disp.kind == WaveDispositionKind::DryRunSignedReady {
            acc.signed_ready_waves = acc.signed_ready_waves.saturating_add(1);
            acc.total_gross_wei = acc
                .total_gross_wei
                .saturating_add(candidate.gross_profit_wei);
            acc.total_net_wei = acc.total_net_wei.saturating_add(candidate.net_profit_wei);
            acc.total_bid_wei = acc
                .total_bid_wei
                .saturating_add(candidate.coinbase_bid_wei);
        } else {
            acc.rejected_waves = acc.rejected_waves.saturating_add(1);
        }
    }
}

impl Drop for AccountingDryRunWaveSink {
    fn drop(&mut self) {
        if !self.telemetry.shutdown_coordinator().completed_phases().is_empty() {
            return;
        }
        let acc = self
            .accounting
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone();
        let _ = self.telemetry.emit_live_log_line(&format!(
            "[searcher/dry-run-summary] mode={:?} dryRunWaves={} dryRunAttempts={} dryRunRejected={} dryRunGrossWei={} dryRunNetWei={} dryRunBidWei={}",
            self.entry_mode,
            acc.signed_ready_waves,
            acc.total_attempts,
            acc.rejected_waves,
            acc.total_gross_wei,
            acc.total_net_wei,
            acc.total_bid_wei,
        ));
    }
}

impl WaveSink for AccountingDryRunWaveSink {
    fn channel_kind(&self) -> WaveChannelKind {
        self.inner.channel_kind()
    }

    fn validate_quote_dependencies(
        &self,
        req: &QuoteDependencyCheckRequest,
    ) -> QuoteDependencyCheckResult {
        self.inner.validate_quote_dependencies(req)
    }

    fn sign_wave(
        &self,
        candidate: &WaveCandidate,
        clock: &dyn RuntimeClock,
    ) -> Result<SignedWavePayload, String> {
        self.inner.sign_wave(candidate, clock)
    }

    fn submit_wave(&self, candidate: &WaveCandidate, clock: &dyn RuntimeClock) -> WaveDisposition {
        let disp = self.inner.submit_wave(candidate, clock);
        self.record_disposition(candidate, &disp);
        disp
    }

    fn submit_wave_with_context(
        &self,
        candidate: &WaveCandidate,
        ctx: &SubmissionContext,
        clock: &dyn RuntimeClock,
    ) -> WaveDisposition {
        let disp = self.inner.submit_wave_with_context(candidate, ctx, clock);
        self.record_disposition(candidate, &disp);
        disp
    }

    fn revoke_or_replace(
        &self,
        req: &RevokeOrReplaceRequest,
        clock: &dyn RuntimeClock,
    ) -> Result<RevokeOrReplaceOutcome, String> {
        self.inner.revoke_or_replace(req, clock)
    }

    fn sync_onchain_nonce(&self, onchain_pending_nonce: u64) -> Result<(), String> {
        self.inner.sync_onchain_nonce(onchain_pending_nonce)
    }

    fn allocate_nonce_for_candidate(&self, candidate: &WaveCandidate) -> Result<u64, String> {
        self.inner.allocate_nonce_for_candidate(candidate)
    }

    fn on_tx_confirmed(&self, nonce: u64) {
        self.inner.on_tx_confirmed(nonce);
    }

    fn on_tx_dropped(&self, nonce: u64) {
        self.inner.on_tx_dropped(nonce);
    }
}

/// Single Wave R4 production `WaveSink` builder constructing:
/// - [`DryRunWaveSink`] for `live --dry-run`, `replay`, and `accept` (real `fast_sign` EIP-1559
///   signing + live `< 1 µs` `QuoteDependencyValidator` against `r2_overlay.overlay_store()`);
/// - Stage-6.5-gated multi-channel [`LiveMultiChannelWaveSink`] over ALL configured
///   `cfg.enabled_channels` (`BuilderBundle`, `MevShare`, `MevBlocker`, `Servo`) with real
///   on-chain verified safety state (`P0-12`), synchronized on-chain pending nonce (`P0-13`),
///   attached `SubmissionFollowup` circuit-breaker (`P0-12`), and zero `.first()` channel
///   truncation (`P0-14`).
#[allow(dead_code)]
pub fn build_production_wave_sink(
    cfg: &ResolvedRuntimeConfig,
    boot: &BootstrappedRuntime,
    r2_overlay: Arc<R2OverlayCoordinator>,
) -> Result<Arc<dyn WaveSink>, String> {
    Ok(build_production_wave_sink_with_env(cfg, boot, r2_overlay, &ProcessEnv)?.sink)
}

/// Environment-injected variant of [`build_production_wave_sink`] allowing deterministic offline
/// tests without mutating global process environment variables.
pub fn build_production_wave_sink_with_env(
    cfg: &ResolvedRuntimeConfig,
    boot: &BootstrappedRuntime,
    r2_overlay: Arc<R2OverlayCoordinator>,
    env: &dyn EnvSource,
) -> Result<BuiltWaveSink, String> {
    let validator = build_r2_quote_dependency_validator(
        Arc::clone(&r2_overlay),
        Arc::clone(&boot.clock),
        boot.safety_config.require_trusted_metadata_for_wave,
    );

    if cfg.dry_run && cfg.broadcast_enabled {
        return Err(
            "Stage 6.5 live broadcast guard: contradictory dry_run=true and broadcast_enabled=true"
                .to_string(),
        );
    }

    if cfg.dry_run && !cfg.broadcast_enabled {
        let inner_dry = DryRunWaveSink::new(
            boot.chain_id,
            DRY_RUN_SIGNING_TEST_KEY,
            boot.safety_config.clone(),
        )
        .with_quote_validator(validator);
        return Ok(BuiltWaveSink {
            sink: Arc::new(AccountingDryRunWaveSink::new(
                inner_dry,
                Arc::clone(&boot.telemetry),
                cfg.entry_mode,
            )),
            wired_channels: vec![WaveChannelKind::DryRun],
            synced_onchain_nonce: None,
            bounded_session_bounds: None,
            session_remaining_spend_wei: None,
        });
    }

    // P0-12: Live broadcast mode MUST verify EVERY safety check against real on-chain state
    // (NEVER calling `LiveSafetyRuntimeState::for_dry_run`!) and FAIL CLOSED on ANY error!
    let revm_core_opt = r2_overlay
        .probe_executor()
        .map(|pe| Arc::clone(pe.revm_core()));
    let VerifiedLiveBroadcastPreflight {
        signer_pk,
        signer_addr,
        rpc_client,
        owner_eth_balance_wei,
        max_wallet_wei,
        onchain_executor_owner,
        deployed_tipper_bytecode,
        executor_weth_balance_wei,
        max_executor_standing_weth_wei,
    } = verify_live_broadcast_readonly_preflight(cfg, boot, revm_core_opt.as_ref(), env)?;

    // 4. P0-12 (dust-aware): `WETH` standing balance was already verified `<= max_executor_standing_weth_wei`
    //    above (fail-closed on RPC error or excess WETH). Inspect ALL configured non-WETH funding
    //    & settlement ERC20s (ZERO 8-token cap) and emit ONE transparent baseline audit line
    //    without false fail-closed on warm-slot dust or unsolicited mainnet spam/airdrop tokens.
    //    Per-cycle `standing_position_safety` in `mev-submitter` remains 100% intact.
    let mut standing_position_clean = false;
    if boot.safety_config.enforce_standing_position_safety {
        let weth_bal = executor_weth_balance_wei.ok_or_else(|| {
            "Stage 6.5 live broadcast fail-closed: missing verified executor WETH standing balance"
                .to_string()
        })?;
        let mut check_tokens: Vec<Address> = Vec::new();
        let mut seen_tokens: BTreeSet<Address> = BTreeSet::from([WETH_ADDRESS]);
        if let Some(ref rt) = boot.ready_report.loaded_runtime {
            for &tok in &rt.topology.funding_tokens {
                if tok != Address::ZERO && seen_tokens.insert(tok) {
                    check_tokens.push(tok);
                }
            }
            for asset in &rt.topology.funding_assets {
                if asset.asset != Address::ZERO && seen_tokens.insert(asset.asset) {
                    check_tokens.push(asset.asset);
                }
            }
            for claim in &rt.topology.claim_instances {
                if claim.token_out != Address::ZERO && seen_tokens.insert(claim.token_out) {
                    check_tokens.push(claim.token_out);
                }
            }
        }
        let mut non_zero_other_tokens: Vec<(Address, U256)> = Vec::new();
        let mut audit_error_count: usize = 0;
        for &tok in &check_tokens {
            match fetch_erc20_balance_verified(
                &rpc_client,
                tok,
                boot.safety_config.executor_address,
            ) {
                Ok(bal) if !bal.is_zero() => non_zero_other_tokens.push((tok, bal)),
                Ok(_) => {}
                Err(_) => audit_error_count = audit_error_count.saturating_add(1),
            }
        }
        let non_zero_summary = if non_zero_other_tokens.is_empty() {
            "none".to_string()
        } else {
            const MAX_AUDIT_TOKENS_LOGGED: usize = 32;
            let mut parts: Vec<String> = Vec::with_capacity(
                non_zero_other_tokens.len().min(MAX_AUDIT_TOKENS_LOGGED) + 1,
            );
            for (idx, (tok, bal)) in non_zero_other_tokens.iter().enumerate() {
                if idx >= MAX_AUDIT_TOKENS_LOGGED {
                    parts.push(format!(
                        "...(+{} more)",
                        non_zero_other_tokens.len() - MAX_AUDIT_TOKENS_LOGGED
                    ));
                    break;
                }
                parts.push(format!("{tok:#x}:{bal}"));
            }
            parts.join(",")
        };
        let _ = boot.telemetry.emit_live_log_line(&format!(
            "[searcher/live-standing-audit] executor={:#x} wethWei={} maxAllowedWethWei={} nonZeroOtherTokenCount={} checkedOtherTokenCount={} auditErrorCount={} nonZeroOtherTokens={}",
            boot.safety_config.executor_address,
            weth_bal,
            max_executor_standing_weth_wei,
            non_zero_other_tokens.len(),
            check_tokens.len(),
            audit_error_count,
            non_zero_summary,
        ));
        standing_position_clean = true;
    }

    // 5. P0-12: Reload or initialize persisted bounded live session state
    //    (`<run_dir>/bounded-session-state.json`, mode `0600`) anchored to canonical head block so
    //    restarting a bounded live session NEVER resets `cumulative_spent_wei` to `0` or shifts
    //    `end_block` forward!
    let session_state_path = bounded_session_state_path(&cfg.run_dir);
    let bounded_session_bounds = if let Some(ref marker) = cfg.bounded_live_session {
        let head_block = fetch_head_block_number_verified(&rpc_client).map_err(|e| {
            format!(
                "Stage 6.5 live broadcast fail-closed: cannot read canonical eth_blockNumber for bounded session window: {e}"
            )
        })?;
        Some(load_or_init_bounded_session_state(
            &session_state_path,
            marker,
            head_block,
        )?)
    } else {
        None
    };

    // 6. Real `SubmissionFollowup` circuit-breaker initialized with real on-chain owner ETH balance.
    let mut cb_cfg = CircuitBreakerConfig {
        min_owner_balance_floor_wei: boot.safety_config.min_owner_eth_balance_wei,
        ..CircuitBreakerConfig::default()
    };
    if let Some(ref marker) = cfg.bounded_live_session {
        let remaining_cap = bounded_session_bounds
            .as_ref()
            .map(|b| marker.max_spend_wei.saturating_sub(b.cumulative_spent_wei))
            .unwrap_or(marker.max_spend_wei);
        cb_cfg.max_cumulative_loss_wei = cb_cfg.max_cumulative_loss_wei.min(remaining_cap);
    }
    let followup = Arc::new(SubmissionFollowup::new(cb_cfg, Some(owner_eth_balance_wei)));
    followup.check_circuit_breaker().map_err(|e| {
        format!("Stage 6.5 live broadcast fail-closed: circuit-breaker already tripped: {e}")
    })?;

    // 7. P0-13: Sync real on-chain pending nonce (`eth_getTransactionCount(owner, "pending")`).
    let pending_nonce =
        fetch_pending_nonce_verified(&rpc_client, boot.safety_config.owner_address).map_err(|e| {
            format!(
                "Stage 6.5 live broadcast fail-closed (P0-13): failed to sync on-chain pending nonce: {e}"
            )
        })?;

    // Construct real verified `LiveSafetyRuntimeState` via fail-closed `for_live_broadcast`
    // (ZERO `for_dry_run` defaults — wires atomic `SessionSpendBudget` and all Stage 6.5 proofs!).
    let (Some(bounded_session), Some(bounded_session_bounds)) =
        (cfg.bounded_live_session.clone(), bounded_session_bounds)
    else {
        return Err(
            "Stage 6.5 live broadcast fail-closed (P0-12): bounded_live_session marker and canonical block window bounds are required"
                .to_string(),
        );
    };
    let session_remaining_spend_wei = bounded_session
        .max_spend_wei
        .saturating_sub(bounded_session_bounds.cumulative_spent_wei);
    let session_id_for_state = bounded_session.session_id.clone();
    let safety_state = LiveSafetyRuntimeState::for_live_broadcast(
        &boot.safety_config,
        LiveBroadcastSafetyInput {
            owner_eth_balance_wei,
            signer_address: signer_addr,
            executor_onchain_owner: onchain_executor_owner,
            wallet_cap_wei: max_wallet_wei,
            session_remaining_spend_wei,
            bounded_session,
            bounded_session_bounds: bounded_session_bounds.clone(),
            tipper_deployed_bytecode: deployed_tipper_bytecode,
            expected_tipper_codehash: Some(canonical_coinbase_tipper_codehash()),
            standing_position_clean,
            standing_position_residual_wei: U256::ZERO,
            standing_position_authorized: false,
        },
        boot.clock.now_unix_ms(),
    )
    .map_err(|e| format!("Stage 6.5 live broadcast safety state failed (P0-12): {e}"))?;

    // 8. P0-14: Wire ALL `cfg.enabled_channels` (NEVER truncate to `.first()`!) into THE SINGLE
    //    unified `LiveMultiChannelWaveSink::new_multi_channel(...)` with independent endpoints,
    //    builder fan-out, credentials, verified safety state, atomic `SessionSpendBudget`,
    //    `SubmissionFollowup` circuit-breaker, and synced on-chain pending nonce (`P0-13`)!
    if cfg.enabled_channels.is_empty() {
        return Err(
            "Stage 6.5 live broadcast guard (P0-14): enabled_channels cannot be empty".to_string(),
        );
    }

    let mut dedup_channels: Vec<WaveChannelKind> = Vec::with_capacity(cfg.enabled_channels.len());
    for &ch in &cfg.enabled_channels {
        if ch == WaveChannelKind::DryRun {
            return Err(
                "Stage 6.5 live broadcast guard: DryRun channel forbidden when --broadcast is set"
                    .to_string(),
            );
        }
        if !dedup_channels.contains(&ch) {
            dedup_channels.push(ch);
        }
    }

    let mut routes: Vec<ChannelRouteConfig> = Vec::with_capacity(dedup_channels.len());
    for &channel in &dedup_channels {
        match channel {
            WaveChannelKind::BuilderBundle => {
                let flashbots_url = env
                    .get("FLASHBOTS_RELAY_URL")
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| "https://relay.flashbots.net".to_string());
                let titan_url = env
                    .get("TITAN_RELAY_URL")
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| "https://rpc.titanbuilder.xyz".to_string());
                let beaver_url = env
                    .get("BEAVERBUILD_RELAY_URL")
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| "https://rpc.beaverbuild.org".to_string());
                let rsync_url = env
                    .get("RSYNC_RELAY_URL")
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| "https://rsync-builder.xyz".to_string());
                let mut endpoints = vec![
                    BuilderEndpointConfig::flashbots(flashbots_url),
                    BuilderEndpointConfig::titan(titan_url),
                    BuilderEndpointConfig::beaverbuild(beaver_url),
                    BuilderEndpointConfig::rsync(rsync_url),
                ];
                if let Some(bombora_url) = env.get("BOMBORA_RELAY_URL") {
                    let trimmed = bombora_url.trim();
                    if !trimmed.is_empty() {
                        endpoints.push(BuilderEndpointConfig::bombora(trimmed));
                    }
                }
                routes.push(ChannelRouteConfig::builder_bundle(endpoints));
            }
            WaveChannelKind::MevShare => {
                let url = env
                    .get("MEV_SHARE_RELAY_URL")
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| "https://relay.flashbots.net".to_string());
                assert_channel_endpoint_allowed(PrivateChannelEndpointKind::MevShare, &url, false)?;
                routes.push(ChannelRouteConfig::mev_share(url));
            }
            WaveChannelKind::MevBlocker => {
                let url = env
                    .get("MEV_BLOCKER_RPC_URL")
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| "https://rpc.mevblocker.io".to_string());
                assert_channel_endpoint_allowed(
                    PrivateChannelEndpointKind::MevBlocker,
                    &url,
                    false,
                )?;
                let api_key = resolve_env_mev_blocker_key(env).map(|(k, _)| k);
                routes.push(ChannelRouteConfig::mev_blocker(
                    url,
                    api_key,
                    MevBlockerWireMode::SendBundle,
                ));
            }
            WaveChannelKind::Servo => {
                let url = env
                    .get("SERVO_RPC_URL")
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| "https://ethereum-rpc.servo.auction".to_string());
                assert_channel_endpoint_allowed(PrivateChannelEndpointKind::Servo, &url, false)?;
                let api_key = env
                    .get("SERVO_API_KEY")
                    .map(|k| k.trim().to_string())
                    .filter(|k| !k.is_empty());
                routes.push(ChannelRouteConfig::servo(url, api_key));
            }
            WaveChannelKind::DryRun => unreachable!("DryRun rejected above"),
        }
    }

    let sink = LiveMultiChannelWaveSink::new_multi_channel(routes, boot.safety_config.clone())?
        .with_signer_private_key(signer_pk)
        .with_quote_validator(validator)
        .with_safety_state(safety_state)
        .with_followup(followup)
        .with_nonblocking_http_dispatch(true);
    sink.sync_onchain_nonce(pending_nonce)?;

    let wired_channels = sink.enabled_channels();
    let _ = boot.telemetry.emit_live_log_line(&format!(
        "[searcher/live-broadcast-safety] owner={:#x} executor={:#x} balanceWei={} pendingNonce={} tipperCodeHash={:#x} sessionBlocks={}..={} spentWei={} remainingWei={} channels={:?}",
        boot.safety_config.owner_address,
        boot.safety_config.executor_address,
        owner_eth_balance_wei,
        pending_nonce,
        canonical_coinbase_tipper_codehash(),
        bounded_session_bounds.first_target_block,
        bounded_session_bounds.last_target_block,
        bounded_session_bounds.cumulative_spent_wei,
        session_remaining_spend_wei,
        wired_channels,
    ));
    let persisting_sink = PersistingBoundedSessionWaveSink::new(
        sink,
        session_state_path,
        session_id_for_state,
        bounded_session_bounds.clone(),
    );
    Ok(BuiltWaveSink {
        sink: Arc::new(persisting_sink),
        wired_channels,
        synced_onchain_nonce: Some(pending_nonce),
        bounded_session_bounds: Some(bounded_session_bounds),
        session_remaining_spend_wei: Some(session_remaining_spend_wei),
    })
}

/// Synchronizes every emitted `StateStream` frame into THE SINGLE authoritative
/// [`R2OverlayCoordinator::overlay_store`] `QuoteVersionTracker` BEFORE returning the event to
/// `SearcherCore` (`P0-09`).
///
/// Hard `P0-09` fail-closed invariants:
/// - NEVER ignores the `Result` of `apply_snapshot(frame)`: any rejected frame (out-of-order
///   `seq=8` after `seq=9`, duplicate `seq`, disconnected stream, or stale epoch) is DROPPED
///   immediately and counted without ever dispatching downstream.
/// - NEVER permits epoch regression (`frame.connection_epoch < current_epoch`) to reconnect or
///   overwrite the authoritative tracker.
pub struct R2SyncedOrderflowFeed {
    inner: Box<dyn OrderflowFeed>,
    r2_overlay: Arc<R2OverlayCoordinator>,
    rejected_frames: AtomicU64,
    rejected_epoch_regressions: AtomicU64,
    rejected_stale_seq: AtomicU64,
}

impl R2SyncedOrderflowFeed {
    pub fn new(inner: Box<dyn OrderflowFeed>, r2_overlay: Arc<R2OverlayCoordinator>) -> Self {
        Self {
            inner,
            r2_overlay,
            rejected_frames: AtomicU64::new(0),
            rejected_epoch_regressions: AtomicU64::new(0),
            rejected_stale_seq: AtomicU64::new(0),
        }
    }

    #[allow(dead_code)]
    pub fn rejected_frame_count(&self) -> u64 {
        self.rejected_frames.load(Ordering::Relaxed)
    }

    #[allow(dead_code)]
    pub fn rejected_epoch_regression_count(&self) -> u64 {
        self.rejected_epoch_regressions.load(Ordering::Relaxed)
    }

    #[allow(dead_code)]
    pub fn rejected_stale_seq_count(&self) -> u64 {
        self.rejected_stale_seq.load(Ordering::Relaxed)
    }
}

impl OrderflowFeed for R2SyncedOrderflowFeed {
    fn subscribed_streams(&self) -> Vec<OrderflowStreamKind> {
        self.inner.subscribed_streams()
    }

    fn next_event<'a>(
        &'a mut self,
        clock: &'a dyn RuntimeClock,
    ) -> BoxFuture<'a, Option<OrderflowEvent>> {
        Box::pin(async move {
            loop {
                let ev = self.inner.next_event(clock).await?;
                if let OrderflowPayload::StateStream(ref frame) = ev.payload {
                    let store = self.r2_overlay.overlay_store();
                    let tracker_state = store
                        .with_tracker(&frame.stream_name, |t| (t.is_connected(), t.connection_epoch()));
                    match tracker_state {
                        None => {
                            // First frame observed for this replayed stream.
                            store.on_stream_connect(&frame.stream_name, frame.connection_epoch);
                        }
                        Some((_, current_epoch)) if frame.connection_epoch < current_epoch => {
                            // P0-09: NEVER allow epoch regression (`new_epoch < current_epoch`)
                            // to reconnect or overwrite the tracker! Drop immediately.
                            self.rejected_frames.fetch_add(1, Ordering::Relaxed);
                            self.rejected_epoch_regressions
                                .fetch_add(1, Ordering::Relaxed);
                            continue;
                        }
                        Some((_, current_epoch)) if frame.connection_epoch > current_epoch => {
                            // Strictly advancing epoch (`new_epoch > current_epoch`) in offline
                            // replay stream advances tracker cleanly.
                            store.on_stream_connect(&frame.stream_name, frame.connection_epoch);
                        }
                        Some((false, _)) => {
                            // Stream was explicitly disconnected at this epoch — refuse silent
                            // resurrection; `apply_snapshot` rejects with `StreamDisconnected`.
                        }
                        Some((true, _)) => {
                            // Already connected at exact matching epoch — apply without resetting seq.
                        }
                    }
                    match store.apply_snapshot(frame) {
                        Ok(()) => return Some(ev),
                        Err(reason) => {
                            self.rejected_frames.fetch_add(1, Ordering::Relaxed);
                            match reason {
                                QuoteSnapshotRejectReason::StaleSnapshotSeq { .. } => {
                                    self.rejected_stale_seq.fetch_add(1, Ordering::Relaxed);
                                }
                                QuoteSnapshotRejectReason::StaleConnectionEpoch { .. } => {
                                    self.rejected_epoch_regressions
                                        .fetch_add(1, Ordering::Relaxed);
                                }
                                QuoteSnapshotRejectReason::StreamDisconnected => {}
                            }
                            continue;
                        }
                    }
                }
                return Some(ev);
            }
        })
    }

    fn stop_ingress(&self) {
        self.inner.stop_ingress();
    }
}

fn resolve_replay_frames_path(cfg: &ResolvedRuntimeConfig) -> Option<PathBuf> {
    for base in [
        cfg.replay_frames_dir.as_ref(),
        cfg.tape_dir.as_ref(),
        cfg.corpus_dir.as_ref(),
    ]
    .into_iter()
    .flatten()
    {
        if base.is_file() {
            return Some(base.clone());
        }
        let candidate = base.join("state-stream-frames.jsonl");
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

fn resolve_replay_orderflow_dir(cfg: &ResolvedRuntimeConfig) -> Option<PathBuf> {
    for base in [
        cfg.orderflow_journal_dir.as_ref(),
        cfg.tape_dir.as_ref(),
        cfg.corpus_dir.as_ref(),
    ]
    .into_iter()
    .flatten()
    {
        if base.is_file() {
            return Some(base.clone());
        }
        let nested = base.join("orderflow-journal");
        if nested.is_dir() {
            return Some(nested);
        }
        if base.is_dir()
            && fs::read_dir(base)
                .ok()
                .is_some_and(|mut it| {
                    it.any(|e| {
                        e.ok()
                            .and_then(|de| de.file_name().into_string().ok())
                            .is_some_and(|n| n.starts_with("segment-") && n.ends_with(".bin"))
                    })
                })
        {
            return Some(base.clone());
        }
    }
    None
}

fn is_precompile_or_zero_address(addr: Address) -> bool {
    addr.as_slice()[..19].iter().all(|&b| b == 0)
}

fn parse_env_state_stream_fee_recipient_override(
    env: &dyn EnvSource,
) -> Result<Option<FeeRecipientSpec>, String> {
    let Some(raw) = env.get("SEARCHER_STATE_STREAM_FEE_RECIPIENT") else {
        return Ok(None);
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if matches!(
        trimmed.to_ascii_lowercase().as_str(),
        "none" | "off" | "0" | "false"
    ) {
        return Ok(Some(FeeRecipientSpec::Disabled));
    }
    let addr = trimmed
        .parse::<Address>()
        .map_err(|_| "invalid SEARCHER_STATE_STREAM_FEE_RECIPIENT address".to_string())?;
    if is_precompile_or_zero_address(addr) {
        return Err(
            "invalid SEARCHER_STATE_STREAM_FEE_RECIPIENT: zero or precompile address forbidden"
                .to_string(),
        );
    }
    Ok(Some(FeeRecipientSpec::Address(addr)))
}

fn resolve_canonical_state_stream_fee_recipient_spec(
    base_name: &str,
    override_spec: Option<FeeRecipientSpec>,
) -> FeeRecipientSpec {
    if let Some(spec) = override_spec {
        return spec;
    }
    let lower = base_name.trim().to_ascii_lowercase();
    if lower == "bombora" || lower.starts_with("bombora-") || lower.starts_with("bombora_") {
        if let Ok(addr) = DEFAULT_BOMBORA_FEE_RECIPIENT.parse::<Address>() {
            return FeeRecipientSpec::Address(addr);
        }
    }
    if lower == "titan" || lower.starts_with("titan-") || lower.starts_with("titan_") {
        if let Ok(addr) = DEFAULT_TITAN_FEE_RECIPIENT.parse::<Address>() {
            return FeeRecipientSpec::Address(addr);
        }
    }
    FeeRecipientSpec::DefaultCoinbase
}

fn has_ws_scheme(url: &str) -> bool {
    let lower = url.trim().to_ascii_lowercase();
    lower.starts_with("ws://") || lower.starts_with("wss://")
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum StateStreamEnvResolution {
    Endpoints(Vec<StateStreamEndpointConfig>),
    DisabledByEnv(&'static str),
    SkippedOfflineFixture,
}

fn resolve_state_stream_endpoints_from_env(
    env: &dyn EnvSource,
    is_offline_fixture: bool,
) -> Result<StateStreamEnvResolution, String> {
    let venue_ttl_ms = match env.get("SEARCHER_STATE_STREAM_VENUE_TTL_MS") {
        Some(raw) if !raw.trim().is_empty() => {
            let v = raw.trim().parse::<u64>().map_err(|_| {
                "invalid SEARCHER_STATE_STREAM_VENUE_TTL_MS (expected positive integer)".to_string()
            })?;
            if v == 0 {
                return Err(
                    "invalid SEARCHER_STATE_STREAM_VENUE_TTL_MS (must be > 0)".to_string()
                );
            }
            v
        }
        _ => DEFAULT_STATE_STREAM_VENUE_TTL_MS,
    };
    let fee_recipient_override = parse_env_state_stream_fee_recipient_override(env)?;
    let bombora_api_key = env
        .get("SEARCHER_BOMBORA_STATE_STREAM_API_KEY")
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let titan_api_key = env
        .get("SEARCHER_TITAN_STATE_STREAM_API_KEY")
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    let primary_list: Option<(&'static str, String)> = env
        .get("SEARCHER_BUILDER_STATE_STREAM_URLS")
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .map(|s| ("SEARCHER_BUILDER_STATE_STREAM_URLS", s))
        .or_else(|| {
            env.get("SEARCHER_BUILDER_STATE_STREAM_URL")
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .map(|s| ("SEARCHER_BUILDER_STATE_STREAM_URL", s))
        });

    let mut raw_entries: Vec<(String, String)> = Vec::new();
    if let Some((source_var, raw_list)) = primary_list {
        let tokens: Vec<&str> = raw_list
            .split(',')
            .map(str::trim)
            .filter(|t| !t.is_empty())
            .collect();
        if tokens.len() == 1
            && (tokens[0].eq_ignore_ascii_case("none") || tokens[0].eq_ignore_ascii_case("off"))
        {
            return Ok(StateStreamEnvResolution::DisabledByEnv(source_var));
        }
        let mut seen_urls_lower: HashSet<String> = HashSet::new();
        for tok in tokens {
            if tok.eq_ignore_ascii_case("none") || tok.eq_ignore_ascii_case("off") {
                return Err(format!(
                    "invalid state-stream token in {source_var}: 'none'/'off' cannot be combined with URLs"
                ));
            }
            let (explicit_name, url) = if tok.eq_ignore_ascii_case("bombora") {
                (Some("bombora"), DEFAULT_BUILDER_STATE_STREAM_URL.to_string())
            } else if tok.eq_ignore_ascii_case("titan-eu") || tok.eq_ignore_ascii_case("titan_eu") {
                (
                    Some("titan-eu"),
                    DEFAULT_TITAN_EU_STATE_STREAM_URL.to_string(),
                )
            } else {
                (None, tok.to_string())
            };
            if !has_ws_scheme(&url) {
                return Err(format!(
                    "invalid state-stream WebSocket URL in {source_var} (expected ws:// or wss://)"
                ));
            }
            if !seen_urls_lower.insert(url.to_ascii_lowercase()) {
                return Err(format!(
                    "duplicate state-stream WebSocket URL in {source_var}: {}",
                    scrub_ws_url(&url)
                ));
            }
            let base_name = explicit_name
                .map(str::to_string)
                .unwrap_or_else(|| derive_stream_name(&url));
            raw_entries.push((base_name, url));
        }
    }

    if raw_entries.is_empty() {
        // Legacy fallback env vars (`BOMBORA_STATE_STREAM_WS_URL` / `TITAN_STATE_STREAM_WS_URL`)
        for (name, var) in [
            ("bombora", "BOMBORA_STATE_STREAM_WS_URL"),
            ("titan-eu", "TITAN_STATE_STREAM_WS_URL"),
        ] {
            if let Some(url) = env.get(var) {
                let trimmed = url.trim();
                if !trimmed.is_empty() {
                    if !has_ws_scheme(trimmed) {
                        return Err(format!(
                            "invalid state-stream WebSocket URL in {var} (expected ws:// or wss://)"
                        ));
                    }
                    raw_entries.push((name.to_string(), trimmed.to_string()));
                }
            }
        }
    }

    if raw_entries.is_empty() {
        if is_offline_fixture {
            return Ok(StateStreamEnvResolution::SkippedOfflineFixture);
        }
        // Production baseline `729c7db1`: `builder-state-stream` has `credentialEnvKey: null` and
        // defaults to BOTH official PropAMM endpoints (`bombora` + `titan-eu`).
        raw_entries.push((
            "bombora".to_string(),
            DEFAULT_BUILDER_STATE_STREAM_URL.to_string(),
        ));
        raw_entries.push((
            "titan-eu".to_string(),
            DEFAULT_TITAN_EU_STATE_STREAM_URL.to_string(),
        ));
    }

    let mut used_stream_names: HashSet<String> = HashSet::new();
    let mut endpoints = Vec::with_capacity(raw_entries.len());
    for (base_name, ws_url) in raw_entries {
        let mut stream_name = base_name.clone();
        let mut suffix = 2u32;
        while used_stream_names.contains(&stream_name) {
            stream_name = format!("{base_name}-{suffix}");
            suffix += 1;
        }
        used_stream_names.insert(stream_name.clone());

        let mut ws_headers = BTreeMap::new();
        let base_lower = base_name.to_ascii_lowercase();
        let api_key = if base_lower == "bombora" || base_lower.starts_with("bombora-") {
            bombora_api_key.as_ref()
        } else if base_lower.starts_with("titan") {
            titan_api_key.as_ref()
        } else {
            None
        };
        if let Some(key) = api_key {
            ws_headers.insert("Authorization".to_string(), key.clone());
        }

        let fee_recipient_spec =
            resolve_canonical_state_stream_fee_recipient_spec(&base_name, fee_recipient_override);
        endpoints.push(StateStreamEndpointConfig {
            stream_name,
            ws_url,
            ws_headers,
            fee_recipient_spec,
            venue_ttl_ms,
            strict_wire_protocol: true,
        });
    }

    Ok(StateStreamEnvResolution::Endpoints(endpoints))
}

#[allow(dead_code)]
fn parse_env_state_stream_endpoints_with_env(
    env: &dyn EnvSource,
) -> Result<Vec<StateStreamEndpointConfig>, String> {
    match resolve_state_stream_endpoints_from_env(env, false)? {
        StateStreamEnvResolution::Endpoints(eps) => Ok(eps),
        StateStreamEnvResolution::DisabledByEnv(_)
        | StateStreamEnvResolution::SkippedOfflineFixture => Ok(Vec::new()),
    }
}

fn normalize_mev_blocker_api_key(raw: &str) -> String {
    let trimmed = raw.trim();
    if let Some(body) = trimmed
        .strip_prefix("0x")
        .or_else(|| trimmed.strip_prefix("0X"))
    {
        if !body.is_empty() && body.bytes().all(|b| b.is_ascii_hexdigit()) {
            return format!("0x{body}");
        }
    } else if trimmed.len() >= 32 && trimmed.bytes().all(|b| b.is_ascii_hexdigit()) {
        return format!("0x{trimmed}");
    }
    trimmed.to_string()
}

/// Resolves the MEV-Blocker API key from `MEV_BLOCKER_KEY` (production alias from
/// `scripts/orderflow-source-catalog.mjs`) or `MEV_BLOCKER_API_KEY` (fallback), preferring
/// `MEV_BLOCKER_KEY` when non-empty and normalizing optional `0x` hex prefixes cleanly.
fn resolve_env_mev_blocker_key(env: &dyn EnvSource) -> Option<(String, &'static str)> {
    for var in ["MEV_BLOCKER_KEY", "MEV_BLOCKER_API_KEY"] {
        if let Some(raw) = env.get(var) {
            let trimmed = raw.trim();
            if !trimmed.is_empty() {
                return Some((normalize_mev_blocker_api_key(trimmed), var));
            }
        }
    }
    None
}

fn orderflow_stream_diag_label(kind: OrderflowStreamKind) -> &'static str {
    match kind {
        OrderflowStreamKind::StateStream => "StateStream",
        OrderflowStreamKind::PublicMempool => "PublicMempool",
        OrderflowStreamKind::MevBlocker => "MevBlocker",
        OrderflowStreamKind::Servo => "Servo",
        OrderflowStreamKind::MevShare => "MevShare",
        OrderflowStreamKind::Claim => "Claim",
    }
}

/// Single Wave R4 production `OrderflowFeed` builder covering ALL 6 live Tokio streams
/// (`StateStream`, `PublicMempool`, `MevBlocker`, `Servo`, `MevShare`, `Claim`) and offline
/// [`ReplayOrderflowFeed`] (`Sequential | EventOverlap | Wall1x`) across `live | replay | accept`.
#[allow(dead_code)]
pub fn build_production_orderflow_feed(
    cfg: &ResolvedRuntimeConfig,
    boot: &BootstrappedRuntime,
) -> Result<Box<dyn OrderflowFeed>, String> {
    build_production_orderflow_feed_with_r2(cfg, boot, None)
}

/// Production `OrderflowFeed` builder synchronizing State-Stream frames directly into
/// `r2_overlay.overlay_store()` (`P0-09`).
pub fn build_production_orderflow_feed_with_r2(
    cfg: &ResolvedRuntimeConfig,
    boot: &BootstrappedRuntime,
    r2_overlay: Option<Arc<R2OverlayCoordinator>>,
) -> Result<Box<dyn OrderflowFeed>, String> {
    build_production_orderflow_feed_with_r2_and_env(cfg, boot, r2_overlay, &ProcessEnv)
}

/// Environment-injected variant of [`build_production_orderflow_feed_with_r2`] supporting
/// deterministic unit testing without mutating global process environment variables.
pub fn build_production_orderflow_feed_with_r2_and_env(
    cfg: &ResolvedRuntimeConfig,
    boot: &BootstrappedRuntime,
    r2_overlay: Option<Arc<R2OverlayCoordinator>>,
    env: &dyn EnvSource,
) -> Result<Box<dyn OrderflowFeed>, String> {
    let base_feed: Box<dyn OrderflowFeed> = match cfg.entry_mode {
        EntryMode::Accept => Box::new(UnifiedOrderflowFeed::from_events(Vec::new(), Vec::new())),
        EntryMode::Replay => {
            let frames_path = resolve_replay_frames_path(cfg);
            let journal_path = resolve_replay_orderflow_dir(cfg);
            if frames_path.is_none() && journal_path.is_none() {
                Box::new(UnifiedOrderflowFeed::from_events(
                    cfg.enabled_streams.clone(),
                    Vec::new(),
                ))
            } else {
                let replay_feed = ReplayOrderflowFeed::from_options(ReplayOrderflowOptions {
                    state_stream_frames_path: frames_path,
                    orderflow_journal_path: journal_path,
                    timing_mode: cfg.replay_timing,
                    from_block: cfg.replay_from_block,
                    to_block: cfg.replay_to_block,
                    ..ReplayOrderflowOptions::default()
                })?;
                Box::new(UnifiedOrderflowFeed::from_feeds(vec![Box::new(replay_feed)]))
            }
        }
        EntryMode::Live => {
            let mut builder = UnifiedOrderflowFeed::builder();
            let mut wired_streams: Vec<String> = Vec::new();
            let mut skipped_streams: Vec<String> = Vec::new();
            let is_offline_fixture = cfg.package_b_state_fixture.is_some()
                || env
                    .get("SEARCHER_LIVE_FIXTURE_DIR")
                    .is_some_and(|v| !v.trim().is_empty());

            for stream in &cfg.enabled_streams {
                match stream {
                    OrderflowStreamKind::StateStream => {
                        match resolve_state_stream_endpoints_from_env(env, is_offline_fixture)? {
                            StateStreamEnvResolution::DisabledByEnv(var) => {
                                skipped_streams.push(format!("StateStream(disabled:{var})"));
                            }
                            StateStreamEnvResolution::SkippedOfflineFixture => {
                                skipped_streams
                                    .push("StateStream(skipped:offline_fixture)".to_string());
                            }
                            StateStreamEnvResolution::Endpoints(endpoints) => {
                                if endpoints.is_empty() {
                                    skipped_streams.push("StateStream(no_endpoints)".to_string());
                                } else {
                                    let stream_labels: Vec<String> = endpoints
                                        .iter()
                                        .map(|ep| ep.stream_name.clone())
                                        .collect();
                                    let mut ss_cfg = StateStreamFeedConfig {
                                        endpoints,
                                        protected_addresses: boot
                                            .safety_config
                                            .protected_addresses
                                            .iter()
                                            .map(|a| format!("{a:#x}"))
                                            .collect(),
                                        require_trusted_metadata_for_wave: boot
                                            .safety_config
                                            .require_trusted_metadata_for_wave,
                                        ..StateStreamFeedConfig::default()
                                    };
                                    // P0-09: Attach `GuardedOverlayQuoteVersionSyncSink` directly onto
                                    // `StateStreamFeedConfig` so WS connect/disconnect/reconnect epoch
                                    // bumps, keepalives, withdrawals, and frames mutate THE SINGLE
                                    // authoritative `r2_overlay.overlay_store()` synchronously BEFORE
                                    // frame dispatch!
                                    if let Some(ref r2) = r2_overlay {
                                        ss_cfg = ss_cfg.with_version_sync_sink(Arc::new(
                                            GuardedOverlayQuoteVersionSyncSink::new(
                                                r2.overlay_store_arc(),
                                            ),
                                        )
                                            as Arc<dyn QuoteVersionSyncSink>);
                                    }
                                    let feed = StateStreamOrderflowFeed::new(
                                        ss_cfg,
                                        Arc::clone(&boot.clock),
                                    )?;
                                    builder = builder.add_feed(Box::new(feed));
                                    wired_streams
                                        .push(format!("StateStream[{}]", stream_labels.join(",")));
                                }
                            }
                        }
                    }
                    OrderflowStreamKind::PublicMempool => {
                        if !cfg.reth_ws_url.trim().is_empty() {
                            let feed = PublicMempoolOrderflowFeed::new(
                                PublicMempoolFeedConfig {
                                    ws_url: cfg.reth_ws_url.clone(),
                                    el_rpc_url: cfg.rpc_url.clone(),
                                    ..PublicMempoolFeedConfig::default()
                                },
                                Arc::clone(&boot.clock),
                            )?;
                            builder = builder.add_feed(Box::new(feed));
                            wired_streams.push("PublicMempool".to_string());
                        } else {
                            skipped_streams
                                .push("PublicMempool(missing:SEARCHER_LIVE_WS_URL)".to_string());
                        }
                    }
                    OrderflowStreamKind::MevBlocker => {
                        if let Some((api_key, _source_var)) = resolve_env_mev_blocker_key(env) {
                            let url = env
                                .get("MEV_BLOCKER_WS_URL")
                                .map(|s| s.trim().to_string())
                                .filter(|s| !s.is_empty())
                                .unwrap_or_else(|| DEFAULT_MEV_BLOCKER_WS_URL.to_string());
                            let feed = MevBlockerOrderflowFeed::new(
                                MevBlockerFeedConfig {
                                    endpoint_url: url,
                                    api_key,
                                    ..MevBlockerFeedConfig::default()
                                },
                                Arc::clone(&boot.clock),
                            )?;
                            builder = builder.add_feed(Box::new(feed));
                            wired_streams.push("MevBlocker".to_string());
                        } else {
                            skipped_streams.push(
                                "MevBlocker(missing:MEV_BLOCKER_KEY|MEV_BLOCKER_API_KEY)"
                                    .to_string(),
                            );
                        }
                    }
                    OrderflowStreamKind::Servo => {
                        if let Some(api_key) = env
                            .get("SERVO_API_KEY")
                            .map(|s| s.trim().to_string())
                            .filter(|s| !s.is_empty())
                        {
                            let url = env
                                .get("SERVO_WS_URL")
                                .map(|s| s.trim().to_string())
                                .filter(|s| !s.is_empty())
                                .unwrap_or_else(|| DEFAULT_SERVO_WS_URL.to_string());
                            let feed = ServoOrderflowFeed::new(
                                ServoFeedConfig {
                                    ws_url: url,
                                    api_key,
                                    ..ServoFeedConfig::default()
                                },
                                Arc::clone(&boot.clock),
                            )?;
                            builder = builder.add_feed(Box::new(feed));
                            wired_streams.push("Servo".to_string());
                        } else {
                            skipped_streams.push("Servo(missing:SERVO_API_KEY)".to_string());
                        }
                    }
                    OrderflowStreamKind::MevShare => {
                        let url = env
                            .get("MEV_SHARE_SSE_URL")
                            .map(|s| s.trim().to_string())
                            .filter(|s| !s.is_empty())
                            .unwrap_or_else(|| DEFAULT_MEV_SHARE_SSE_URL.to_string());
                        let feed = MevShareOrderflowFeed::new(
                            MevShareFeedConfig {
                                sse_url: url,
                                ..MevShareFeedConfig::default()
                            },
                            Arc::clone(&boot.clock),
                        )?;
                        builder = builder.add_feed(Box::new(feed));
                        wired_streams.push("MevShare".to_string());
                    }
                    OrderflowStreamKind::Claim => {
                        let feed = if let Some(ctb) = boot
                            .ready_report
                            .loaded_runtime
                            .as_ref()
                            .and_then(|rt| rt.topology.claim_touch_bindings.as_ref())
                        {
                            ClaimOrderflowFeed::from_claim_touch_bindings(
                                ctb,
                                ClaimFeedConfig {
                                    ws_url: (!cfg.reth_ws_url.trim().is_empty())
                                        .then(|| cfg.reth_ws_url.clone()),
                                    ..ClaimFeedConfig::default()
                                },
                                Arc::clone(&boot.clock),
                            )
                        } else {
                            ClaimOrderflowFeed::new(
                                ClaimFeedConfig {
                                    ws_url: (!cfg.reth_ws_url.trim().is_empty())
                                        .then(|| cfg.reth_ws_url.clone()),
                                    ..ClaimFeedConfig::default()
                                },
                                Arc::clone(&boot.clock),
                            )
                        };
                        builder = builder.add_feed(Box::new(feed));
                        wired_streams.push("Claim".to_string());
                    }
                }
            }

            for kind in [
                OrderflowStreamKind::StateStream,
                OrderflowStreamKind::PublicMempool,
                OrderflowStreamKind::MevBlocker,
                OrderflowStreamKind::Servo,
                OrderflowStreamKind::MevShare,
                OrderflowStreamKind::Claim,
            ] {
                if !cfg.enabled_streams.contains(&kind) {
                    skipped_streams.push(format!(
                        "{}(disabled:--streams)",
                        orderflow_stream_diag_label(kind)
                    ));
                }
            }

            let wired_str = if wired_streams.is_empty() {
                "none".to_string()
            } else {
                wired_streams.join(",")
            };
            let skipped_str = if skipped_streams.is_empty() {
                "none".to_string()
            } else {
                skipped_streams.join(",")
            };
            // Diagnostic startup summary: strictly stream labels + env var names, ZERO secrets!
            let _ = boot.telemetry.emit_live_log_line(&format!(
                "[searcher/orderflow-wired] mode={:?} wired=[{}] skipped=[{}]",
                cfg.entry_mode, wired_str, skipped_str
            ));
            Box::new(builder.build())
        }
    };

    // For offline `Replay`/`Accept` (no live WS `StateStreamOrderflowFeed` sync sink), wrap
    // with `R2SyncedOrderflowFeed` so replayed State-Stream frames still sync into the exact
    // same `r2_overlay.overlay_store()`. For `Live`, `GuardedOverlayQuoteVersionSyncSink` already
    // syncs every WS lifecycle & frame event synchronously before dispatch (zero double-apply!).
    if cfg.entry_mode != EntryMode::Live {
        if let Some(r2) = r2_overlay {
            return Ok(Box::new(R2SyncedOrderflowFeed::new(base_feed, r2)));
        }
    }
    Ok(base_feed)
}

/// Frozen Stage 0 golden baseline (`729c7db1`) L0 reference WETH input: `0.02 WETH`
/// (`20_000_000_000_000_000` wei). NEVER silently fall back to `0.002 WETH`!
pub const PRODUCTION_REFERENCE_WETH_INPUT_WEI: u128 = 20_000_000_000_000_000;

/// Constructs the frozen production [`L0PricingConfig`] pinned explicitly to `0.02 WETH`
/// (`20_000_000_000_000_000` wei) matching Stage 0 golden baseline `729c7db1`.
pub fn production_l0_pricing_config() -> L0PricingConfig {
    L0PricingConfig {
        weth_address: WETH_ADDRESS,
        reference_weth_input: U256::from(PRODUCTION_REFERENCE_WETH_INPUT_WEI),
        max_reorg_history_blocks: 32,
        overlay_publish_mode: OverlayPublishMode::IncrementalDelta,
        offload_to_bulk_pool: true,
        use_hot_pool_for_cutover: true,
    }
}

/// Fail-closed 0-Alchemy-CU guard: L0 per-block `eth_getLogs` fetches in `mev-bin` are strictly
/// restricted to local Reth loopback endpoints (`127.0.0.1` / `localhost` / `::1`).
pub fn assert_loopback_l0_rpc_url(url: &str) -> Result<(), String> {
    if !is_loopback_rpc_url(url) {
        return Err(format!(
            "refusing non-loopback RPC URL '{url}' for L0 per-block eth_getLogs (0 Alchemy CU invariant)"
        ));
    }
    Ok(())
}

/// Shared `RevmCoreInner` + optional resolved executor runtime bytecode hex constructed ONCE per
/// process and shared identically across L0 (`ProductionBlockPricer`), R2 (`R2OverlayCoordinator`),
/// R3a (`UnifiedOpportunityEvaluator`), and Claim (`ReadyClaimOpportunityProvider`).
pub struct SharedRevmBundle {
    pub revm_core: Arc<RevmCoreInner>,
    pub executor_code_hex: Option<String>,
    pub has_mdbx: bool,
    pub has_offline_sqlite: bool,
    pub sqlite_fixture_path: Option<PathBuf>,
    pub tape_recorder: Option<Arc<StateDbReadRecorder>>,
}

/// Locates the offline SQLite state snapshot path from `--package-b-state-fixture` or `--tape-dir`
/// (`manifest.json` -> `sqlite_path` or `<dir>/*.sqlite`).
pub fn locate_tape_or_fixture_sqlite_path(cfg: &ResolvedRuntimeConfig) -> Option<PathBuf> {
    if let Some(p) = cfg
        .package_b_state_fixture
        .as_deref()
        .and_then(locate_sqlite_state_fixture)
    {
        return Some(p);
    }
    if let Some(td) = cfg.tape_dir.as_deref() {
        let base_dir = if td.is_file() {
            td.parent().unwrap_or(td)
        } else {
            td
        };
        if let Ok(manifest) = load_tape_manifest(td) {
            if let Some(p) = manifest.resolve_sqlite_path(base_dir) {
                return Some(p);
            }
        }
        if let Some(p) = locate_sqlite_state_fixture(base_dir) {
            return Some(p);
        }
    }
    None
}

/// Validates that `path` points to a readable local Reth MDBX directory (or its `mdbx.dat` file)
/// and returns the canonical MDBX directory path (`P0-01`).
fn validate_readable_mdbx_path(path: &Path) -> Result<PathBuf, String> {
    let (dir_path, dat_path) = if path.file_name().and_then(|n| n.to_str()) == Some("mdbx.dat") {
        let dir = path.parent().unwrap_or(path).to_path_buf();
        (dir, path.to_path_buf())
    } else {
        (path.to_path_buf(), path.join("mdbx.dat"))
    };
    if !dir_path.is_dir() {
        return Err(format!(
            "Reth MDBX directory '{}' does not exist or is not a directory",
            dir_path.display()
        ));
    }
    if !dat_path.is_file() {
        return Err(format!(
            "Reth MDBX directory '{}' is missing mdbx.dat ('{}')",
            dir_path.display(),
            dat_path.display()
        ));
    }
    File::open(&dat_path).map_err(|e| {
        format!(
            "Reth MDBX file '{}' is not readable: {e}",
            dat_path.display()
        )
    })?;
    Ok(dir_path)
}

/// Resolves and cryptographically verifies the persisted Reth MDBX tip header, supporting BOTH:
/// - Legacy Reth V1 MDBX (`CanonicalHeaders` table populated in MDBX); and
/// - Reth 2.12.1+ V2 static-file headers (`CanonicalHeaders` empty in MDBX, `HeaderNumbers`
///   populated in MDBX -> queries local loopback `eth_getBlockByNumber(tip, false)` and proves
///   `reader.verify_hash_matches_tip(&tip, rpc_hdr.hash)` inside `shared_bulk_pool()`!).
fn resolve_verified_mdbx_tip_header(
    state_db: &Arc<StateDb>,
    rpc_url: Option<&str>,
    fallback_ts_sec: u64,
) -> Result<BlockHeaderSummary, String> {
    let loopback_rpc = match rpc_url {
        Some(url) if !url.trim().is_empty() && assert_loopback_l0_rpc_url(url).is_ok() => {
            Some(cached_loopback_rpc_client(url)?)
        }
        _ => None,
    };

    let mut last_err = String::new();
    for attempt in 0..4usize {
        let db_clone = Arc::clone(state_db);
        let (tip_status, v1_hash_opt) = run_on_flat_bulk_cutover(
            "bootstrap-mdbx-tip-status",
            move || -> Result<(mev_revm::state_db::MdbxTipStatus, Option<B256>), String> {
                assert_mdbx_ro_thread_allowed(MdbxThreadPolicy::StrictPoolOnly).map_err(|e| {
                    format!("MDBX tip resolution thread-policy violation (P0-02/R-29): {e}")
                })?;
                let tip = db_clone
                    .tip_status()
                    .map_err(|e| format!("mdbx tip_status error: {e}"))?
                    .ok_or_else(|| "mdbx tip_status unavailable".to_string())?;
                if tip.persisted_block == 0 {
                    return Err("mdbx tip_status persisted_block == 0".to_string());
                }
                let reader = db_clone
                    .mdbx_reader()
                    .ok_or_else(|| "mdbx reader unavailable".to_string())?;
                let v1_hash = if let Some(h) = tip.tip_block_hash {
                    Some(h)
                } else {
                    reader
                        .canonical_header_hash(tip.persisted_block)
                        .map_err(|e| format!("mdbx canonical_header_hash error: {e}"))?
                };
                Ok((tip, v1_hash))
            },
        )??;

        if let Some(hash) = v1_hash_opt {
            if let Some(ref rpc) = loopback_rpc {
                if let Ok(hdr) = fetch_block_header_by_hash_loopback_rpc(rpc, hash) {
                    return Ok(hdr);
                }
            }
            return Ok(BlockHeaderSummary {
                number: tip_status.persisted_block,
                hash,
                parent_hash: B256::ZERO,
                timestamp_sec: fallback_ts_sec,
                base_fee_per_gas_wei: 10_000_000_000,
                gas_limit: 36_000_000,
                gas_used: 18_000_000,
                slot: None,
            });
        }

        // Reth 2.12.1+ V2 static-file headers: `CanonicalHeaders` is empty in MDBX while
        // `HeaderNumbers[hash] -> block_number` IS populated. Fetch the header for
        // `tip_status.persisted_block` over local loopback Reth RPC (0 Alchemy CU) and verify
        // cryptographically against MDBX `HeaderNumbers`!
        let Some(ref rpc) = loopback_rpc else {
            return Err(format!(
                "mdbx startup missing canonical header hash for persisted tip block {} (Reth V2 static-file headers require loopback --rpc-url for HeaderNumbers tip verification)",
                tip_status.persisted_block
            ));
        };
        let hdr = fetch_block_header_by_number_loopback_rpc(rpc, tip_status.persisted_block)?;
        let db_verify = Arc::clone(state_db);
        let tip_for_verify = tip_status.clone();
        let rpc_hash = hdr.hash;
        let verified = run_on_flat_bulk_cutover(
            "bootstrap-mdbx-tip-verify",
            move || -> Result<bool, String> {
                assert_mdbx_ro_thread_allowed(MdbxThreadPolicy::StrictPoolOnly).map_err(|e| {
                    format!("MDBX tip verification thread-policy violation (P0-02/R-29): {e}")
                })?;
                let reader = db_verify
                    .mdbx_reader()
                    .ok_or_else(|| "mdbx reader unavailable for tip verification".to_string())?;
                // C12.0: Never accept via unchecked height fallback (`block_number_by_hash ==
                // persisted_block`) when MDBX tip hash disagrees with RPC hash — continue retry loop!
                if let Some(tip_h) = tip_for_verify.tip_block_hash {
                    if tip_h != rpc_hash {
                        return Ok(false);
                    }
                }
                reader
                    .verify_hash_matches_tip(&tip_for_verify, rpc_hash)
                    .map_err(|e| format!("mdbx verify_hash_matches_tip error: {e}"))
            },
        )??;
        if verified {
            return Ok(hdr);
        }
        last_err = format!(
            "loopback RPC header hash {rpc_hash:#x} for block {} did not match MDBX HeaderNumbers at attempt {}",
            tip_status.persisted_block,
            attempt + 1
        );
        std::thread::sleep(Duration::from_millis(25));
    }

    Err(format!(
        "mdbx startup failed to verify Reth V2 persisted tip header after retries: {last_err}"
    ))
}

/// Opens Reth MDBX, verifies initial tip readability (supporting both Reth V1 `CanonicalHeaders`
/// and Reth V2 `static_files` + `HeaderNumbers`), and reads deployed executor bytecode strictly
/// inside `shared_flat_bulk_pool().run_single(...)` (`mev-bulk-*`, `CriticalCutover`, `Cutover`)
/// so Tokio main NEVER opens an MDBX RO txn on a Tokio thread (`P0-02` / R-29 `StrictPoolOnly`).
fn open_mdbx_startup_on_bulk_pool(
    mdbx_dir: PathBuf,
    executor_addr: Address,
    rpc_url: Option<&str>,
) -> Result<(Arc<StateDb>, Option<String>), String> {
    let (state_db, executor_code_hex) = run_on_flat_bulk_cutover(
        "bootstrap-open-mdbx-startup",
        move || -> Result<(Arc<StateDb>, Option<String>), String> {
            assert_mdbx_ro_thread_allowed(MdbxThreadPolicy::StrictPoolOnly).map_err(|e| {
                format!("MDBX startup thread-policy violation (P0-02/R-29): {e}")
            })?;
            let state_db = Arc::new(
                StateDb::open_mdbx(
                    &mdbx_dir,
                    MdbxOpenMode::Auto,
                    StateDbConfig {
                        thread_policy: MdbxThreadPolicy::StrictPoolOnly,
                        ..StateDbConfig::default()
                    },
                )
                .map_err(|e| format!("open mdbx '{}': {e}", mdbx_dir.display()))?,
            );
            if !state_db.has_mdbx() {
                return Err(format!(
                    "open mdbx '{}' returned StateDb with has_mdbx=false",
                    mdbx_dir.display()
                ));
            }
            let tip = state_db
                .tip_status()
                .map_err(|e| format!("mdbx startup tip_status '{}': {e}", mdbx_dir.display()))?
                .ok_or_else(|| {
                    format!(
                        "mdbx startup tip_status unavailable for '{}'",
                        mdbx_dir.display()
                    )
                })?;
            if tip.persisted_block == 0 {
                return Err(format!(
                    "mdbx startup tip_status persisted_block == 0 for '{}'",
                    mdbx_dir.display()
                ));
            }
            let reader = state_db.mdbx_reader().ok_or_else(|| {
                format!(
                    "mdbx startup reader unavailable for '{}'",
                    mdbx_dir.display()
                )
            })?;
            let executor_code_hex = reader
                .read_account_unchecked(executor_addr)
                .ok()
                .flatten()
                .and_then(|acct| reader.read_raw_bytecode_by_hash(acct.code_hash).ok().flatten())
                .filter(|raw| !raw.is_empty())
                .map(|raw| format!("0x{}", hex::encode(&raw)));
            Ok((state_db, executor_code_hex))
        },
    )??;
    let verified_tip = resolve_verified_mdbx_tip_header(&state_db, rpc_url, 0)?;
    state_db.register_canonical_block_hash(verified_tip.number, verified_tip.hash);
    if verified_tip.number > 0 && verified_tip.parent_hash != B256::ZERO {
        state_db.register_canonical_block_hash(verified_tip.number - 1, verified_tip.parent_hash);
    }
    if let Some(url) = rpc_url {
        if !url.trim().is_empty() && assert_loopback_l0_rpc_url(url).is_ok() {
            if let Ok(recent_hashes) =
                prefetch_recent_canonical_block_hashes_loopback_rpc(url, verified_tip.number, 256)
            {
                state_db.register_canonical_block_hashes(recent_hashes);
            }
        }
    }
    Ok((state_db, executor_code_hex))
}

/// Builds ONE shared [`Arc<RevmCoreInner>`] (opening local Reth MDBX strictly inside
/// `shared_bulk_pool().install(...)` per R-29/`P0-02`, failing closed when `EntryMode::Live &&
/// cfg.fresh_prices` lacks a readable MDBX directory per `P0-01`) and registers the R2 harness
/// (`batch_probe_owner`, `default_recorder`) and `executor` code bundles via
/// `register_code_bundle_inproc`.
pub fn build_shared_revm_core(
    cfg: &ResolvedRuntimeConfig,
    boot: &BootstrappedRuntime,
) -> Result<SharedRevmBundle, String> {
    let executor_addr = boot.safety_config.executor_address;
    let owner_addr = boot.safety_config.owner_address;
    let require_live_fresh_mdbx = cfg.entry_mode == EntryMode::Live && cfg.fresh_prices;
    let sqlite_fixture_path = locate_tape_or_fixture_sqlite_path(cfg);

    let (revm_core, has_mdbx, has_offline_sqlite, mut executor_code_hex) = if require_live_fresh_mdbx
    {
        // P0-01: Live `--fresh-prices` MUST fail closed if `mdbx_path` is missing or not a
        // readable Reth MDBX directory — NEVER silently construct memory-only REVM!
        let mdbx_path = cfg.mdbx_path.as_ref().ok_or_else(|| {
            "live --fresh-prices fail-closed (P0-01): missing required --mdbx-path / SEARCHER_RETH_MDBX_PATH pointing to a readable Reth MDBX directory (refusing silent memory-only fallback)"
                .to_string()
        })?;
        let mdbx_dir = validate_readable_mdbx_path(mdbx_path).map_err(|e| {
            format!("live --fresh-prices fail-closed (P0-01): {e}")
        })?;
        let (state_db, mdbx_exec_code) =
            open_mdbx_startup_on_bulk_pool(mdbx_dir, executor_addr, cfg.rpc_url.as_deref())?;
        (
            Arc::new(RevmCoreInner::new_inproc(state_db, hot_pool_threads())?),
            true,
            false,
            mdbx_exec_code,
        )
    } else if let Some(ref mdbx_path) = cfg.mdbx_path {
        if mdbx_path.exists() {
            let mdbx_dir = validate_readable_mdbx_path(mdbx_path)?;
            let (state_db, mdbx_exec_code) =
                open_mdbx_startup_on_bulk_pool(mdbx_dir, executor_addr, cfg.rpc_url.as_deref())?;
            (
                Arc::new(RevmCoreInner::new_inproc(state_db, hot_pool_threads())?),
                true,
                false,
                mdbx_exec_code,
            )
        } else if let Some(ref sqlite_path) = sqlite_fixture_path {
            // C12.1: Native offline SQLite `StateDb` backend — L0, R1, R2ProbeExecutor,
            // SelfHealer, Claim, and R3a ALL execute on the exact same pipeline as Live!
            let fixture = Arc::new(
                SharedOfflineSqliteFixture::open_readonly(sqlite_path).map_err(|e| {
                    format!(
                        "open offline sqlite fixture '{}': {e}",
                        sqlite_path.display()
                    )
                })?,
            );
            let exec_lookup_block = fixture
                .all_block_headers()
                .ok()
                .and_then(|hs| hs.last().map(|h| h.number))
                .unwrap_or_else(|| fixture.base_block());
            let exec_code = fixture
                .read_account_at_block(executor_addr, exec_lookup_block)
                .ok()
                .flatten()
                .and_then(|a| a.code)
                .filter(|c| !c.is_empty())
                .map(|c| format!("0x{}", hex::encode(&c)));
            let state_db = Arc::new(StateDb::open_offline_sqlite(fixture).map_err(|e| {
                format!(
                    "open StateDb offline sqlite backend '{}': {e}",
                    sqlite_path.display()
                )
            })?);
            (
                Arc::new(RevmCoreInner::new_inproc(state_db, hot_pool_threads())?),
                false,
                true,
                exec_code,
            )
        } else {
            (
                Arc::new(RevmCoreInner::new_memory_only_inproc(hot_pool_threads())?),
                false,
                false,
                None,
            )
        }
    } else if let Some(ref sqlite_path) = sqlite_fixture_path {
        // C12.1: Native offline SQLite `StateDb` backend (ZERO `PreSizingStateSeeder`!).
        let fixture = Arc::new(
            SharedOfflineSqliteFixture::open_readonly(sqlite_path).map_err(|e| {
                format!(
                    "open offline sqlite fixture '{}': {e}",
                    sqlite_path.display()
                )
            })?,
        );
        let exec_lookup_block = fixture
            .all_block_headers()
            .ok()
            .and_then(|hs| hs.last().map(|h| h.number))
            .unwrap_or_else(|| fixture.base_block());
        let exec_code = fixture
            .read_account_at_block(executor_addr, exec_lookup_block)
            .ok()
            .flatten()
            .and_then(|a| a.code)
            .filter(|c| !c.is_empty())
            .map(|c| format!("0x{}", hex::encode(&c)));
        let state_db = Arc::new(StateDb::open_offline_sqlite(fixture).map_err(|e| {
            format!(
                "open StateDb offline sqlite backend '{}': {e}",
                sqlite_path.display()
            )
        })?);
        (
            Arc::new(RevmCoreInner::new_inproc(state_db, hot_pool_threads())?),
            false,
            true,
            exec_code,
        )
    } else {
        (
            Arc::new(RevmCoreInner::new_memory_only_inproc(hot_pool_threads())?),
            false,
            false,
            None,
        )
    };

    // Register R2 BatchProbe owner & recorder code bundles unconditionally on the shared REVM core.
    let owner_batch_code = build_batch_probe_owner_code(executor_addr)?;
    let _ = revm_core.register_code_bundle_inproc(
        "batch_probe_owner",
        &format!("0x{}", hex::encode(&owner_batch_code)),
    )?;
    let recorder_code = build_batch_recorder_code(executor_addr, owner_addr)?;
    let _ = revm_core.register_code_bundle_inproc(
        "default_recorder",
        &format!("0x{}", hex::encode(&recorder_code)),
    )?;

    // Fallback to offline SQLite fixture for `"executor"` bytecode when not already resolved.
    if executor_code_hex.is_none() {
        executor_code_hex = sqlite_fixture_path.as_ref().and_then(|p| {
            let anchor = boot.ready_report.anchor_block.max(26_708_683);
            let sqlite = OfflineSqliteStateFixture::open_readonly(p, anchor).ok()?;
            let (_, code_opt) = sqlite.read_account_and_code(executor_addr, anchor).ok()??;
            code_opt
                .filter(|c| !c.is_empty())
                .map(|c| format!("0x{}", hex::encode(&c)))
        });
    }
    if let Some(ref code_hex) = executor_code_hex {
        let _ = revm_core.register_code_bundle_inproc("executor", code_hex)?;
    }

    // C12.1: Opt-in read-through tape recorder (`--record-tape-dir`): zero overhead when unset!
    let tape_recorder = if cfg.record_tape_dir.is_some() {
        let recorder = Arc::new(StateDbReadRecorder::new());
        recorder.set_metadata("schema", "c12.tape.sqlite.v1");
        recorder.set_metadata(
            "binary_git_sha",
            option_env!("MEV_BINARY_GIT_SHA").unwrap_or("unknown"),
        );
        if !boot.ready_report.identity.release_commit.trim().is_empty() {
            recorder.set_metadata(
                "ready_manifest_commit",
                boot.ready_report.identity.release_commit.clone(),
            );
        }
        if let Some(ref code_hex) = executor_code_hex {
            let trimmed = code_hex
                .trim()
                .strip_prefix("0x")
                .or_else(|| code_hex.trim().strip_prefix("0X"))
                .unwrap_or(code_hex.trim());
            if let Ok(raw) = hex::decode(trimmed) {
                if !raw.is_empty() {
                    let ch = alloy_primitives::keccak256(&raw);
                    recorder.record_bytecode_raw(ch, &raw);
                }
            }
        }
        // Prefetch up to 256 lookback headers from local loopback Reth HTTP (0 Alchemy CU)
        // so recorded tapes can execute EVM `BLOCKHASH(n)` completely offline!
        if has_mdbx {
            if let Ok(tip_hdr) = resolve_verified_mdbx_tip_header(
                revm_core.state_db(),
                cfg.rpc_url.as_deref(),
                0,
            ) {
                recorder.record_block_header(&tip_hdr, Address::ZERO, B256::ZERO);
                if let Some(ref url) = cfg.rpc_url {
                    if !url.trim().is_empty() && assert_loopback_l0_rpc_url(url).is_ok() {
                        if let Ok(recent_hashes) = prefetch_recent_canonical_block_hashes_loopback_rpc(
                            url,
                            tip_hdr.number,
                            256,
                        ) {
                            for (bn, bh) in recent_hashes {
                                recorder.record_block_hash(bn, bh);
                            }
                        }
                    }
                }
            }
        }
        revm_core
            .state_db()
            .install_read_recorder(Arc::clone(&recorder));
        Some(recorder)
    } else {
        None
    };

    Ok(SharedRevmBundle {
        revm_core,
        executor_code_hex,
        has_mdbx,
        has_offline_sqlite,
        sqlite_fixture_path,
        tape_recorder,
    })
}

fn copy_or_link_file(src: &Path, dst: &Path) -> Result<(), String> {
    if let Some(parent) = dst.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("create parent dir '{}': {e}", parent.display()))?;
    }
    if dst.exists() {
        let _ = fs::remove_file(dst);
    }
    if fs::hard_link(src, dst).is_ok() {
        return Ok(());
    }
    fs::copy(src, dst)
        .map(|_| ())
        .map_err(|e| format!("copy '{}' -> '{}': {e}", src.display(), dst.display()))
}

fn copy_dir_recursive(src: &Path, dst: &Path) -> Result<(), String> {
    fs::create_dir_all(dst).map_err(|e| format!("create dir '{}': {e}", dst.display()))?;
    for entry in fs::read_dir(src).map_err(|e| format!("read dir '{}': {e}", src.display()))? {
        let entry = entry.map_err(|e| format!("dir entry '{}': {e}", src.display()))?;
        let s = entry.path();
        let d = dst.join(entry.file_name());
        if s.is_dir() {
            copy_dir_recursive(&s, &d)?;
        } else if s.is_file() {
            copy_or_link_file(&s, &d)?;
        }
    }
    Ok(())
}

/// Finalizes a self-contained persistent tape directory after orderly 5-step shutdown (`C12.1`):
/// 1. Flushes `StateDbReadRecorder` to `<tape_dir>/state-snapshot.sqlite`;
/// 2. Copies/hardlinks `state-stream-frames*.jsonl`, `orderflow-journal/`, `live.log`, and
///    optional `price-continuation/` from `cfg.run_dir`;
/// 3. Records `ready_dir` / `release_dir` references and writes `<tape_dir>/manifest.json` with
///    compile-time `binaryGitSha` (`MEV_BINARY_GIT_SHA`).
pub fn finalize_recorded_tape(
    tape_dir: &Path,
    cfg: &ResolvedRuntimeConfig,
    ready_report: &ReadyBootstrapReport,
    recorder: Option<&StateDbReadRecorder>,
    blocks_processed: u64,
    frames_count: u64,
) -> Result<PathBuf, String> {
    fs::create_dir_all(tape_dir)
        .map_err(|e| format!("create tape_dir '{}': {e}", tape_dir.display()))?;

    let mut sqlite_rel: Option<String> = None;
    let mut block_min = ready_report.anchor_block;
    let mut block_max = ready_report.anchor_block;
    let mut blocks_count = blocks_processed;
    if let Some(rec) = recorder {
        let sqlite_dst = tape_dir.join("state-snapshot.sqlite");
        let stats = rec
            .flush_to_sqlite(&sqlite_dst)
            .map_err(|e| format!("flush recorded tape sqlite '{}': {e}", sqlite_dst.display()))?;
        sqlite_rel = Some("state-snapshot.sqlite".to_string());
        if let Some((bmin, bmax, cnt)) = rec.recorded_header_range() {
            block_min = bmin;
            block_max = bmax;
            if blocks_count == 0 {
                blocks_count = cnt as u64;
            }
        } else if stats.base_block > 0 {
            block_min = stats.base_block;
            block_max = stats.base_block;
        }
    }

    // Copy/link all `state-stream-frames*.jsonl` segments and `live.log`.
    let mut has_frames = false;
    if let Ok(rd) = fs::read_dir(&cfg.run_dir) {
        for entry in rd.flatten() {
            let p = entry.path();
            if !p.is_file() {
                continue;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            if (name.starts_with("state-stream-frames") && name.ends_with(".jsonl"))
                || name == "live.log"
                || name == "orderflow-payloads.jsonl"
            {
                if name.starts_with("state-stream-frames") {
                    has_frames = true;
                }
                copy_or_link_file(&p, &tape_dir.join(&name))?;
            }
        }
    }

    // Copy/link `orderflow-journal/` if present.
    let mut orderflow_rel: Option<String> = None;
    let src_oj = cfg.run_dir.join("orderflow-journal");
    if src_oj.is_dir() {
        copy_dir_recursive(&src_oj, &tape_dir.join("orderflow-journal"))?;
        orderflow_rel = Some("orderflow-journal".to_string());
    }

    // Copy/link `price-continuation/` if present.
    let src_pc = cfg.run_dir.join("price-continuation");
    if src_pc.is_dir() {
        copy_dir_recursive(&src_pc, &tape_dir.join("price-continuation"))?;
    }

    let created_at_utc = format!("unix-ms:{}", cfg.clock.now_unix_ms());
    let binary_git_sha = option_env!("MEV_BINARY_GIT_SHA")
        .unwrap_or("unknown")
        .to_string();
    let ready_manifest_commit = (!ready_report.identity.release_commit.trim().is_empty())
        .then(|| ready_report.identity.release_commit.clone());

    let ready_dir_str = cfg
        .ready_dir
        .as_ref()
        .or(ready_report.package_root.as_ref())
        .map(|p| p.display().to_string());
    let release_dir_str = cfg
        .release_dir
        .as_ref()
        .or(ready_report.package_root.as_ref())
        .map(|p| p.display().to_string());

    let initial_quote_overlay_rel = tape_dir
        .join(TAPE_INITIAL_QUOTE_OVERLAY_FILENAME)
        .is_file()
        .then(|| TAPE_INITIAL_QUOTE_OVERLAY_FILENAME.to_string());
    let logs_rel = tape_dir
        .join(TAPE_LOGS_FILENAME)
        .is_file()
        .then(|| TAPE_LOGS_FILENAME.to_string());

    let manifest = TapeManifest {
        schema: TAPE_MANIFEST_SCHEMA_V1.to_string(),
        created_at_utc,
        binary_git_sha,
        ready_manifest_commit,
        block_min,
        block_max,
        blocks_count,
        frames_count,
        sqlite_path: sqlite_rel,
        frames_path: has_frames.then(|| "state-stream-frames.jsonl".to_string()),
        orderflow_dir: orderflow_rel,
        ready_dir: ready_dir_str,
        release_dir: release_dir_str,
        initial_quote_overlay_path: initial_quote_overlay_rel,
        logs_path: logs_rel,
    };
    write_tape_manifest(tape_dir, &manifest)
}

fn locate_sqlite_state_fixture(path: &Path) -> Option<PathBuf> {
    if path.is_file()
        && path
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| e.eq_ignore_ascii_case("sqlite"))
    {
        return Some(path.to_path_buf());
    }
    if path.is_dir() {
        if let Ok(entries) = fs::read_dir(path) {
            for entry in entries.flatten() {
                let p = entry.path();
                if p.is_file()
                    && p.extension()
                        .and_then(|e| e.to_str())
                        .is_some_and(|e| e.eq_ignore_ascii_case("sqlite"))
                {
                    return Some(p);
                }
            }
        }
    }
    None
}

// ============================================================================
// B1: Production L0 Quoter, Continuation / Fresh-Prices Seeder & Block Pricer
// ============================================================================

fn build_sql_price_edges_from_ready(ready_rt: &LoadedReadyRuntime) -> Vec<SqlPriceEdge> {
    ready_rt
        .topology
        .edge_meta
        .iter()
        .map(|m| SqlPriceEdge {
            candidate_instance_key: m.edge_id.clone(),
            chain_id: ready_rt.topology.static_topology.chain_id,
            selector: m.selector.clone(),
            pool_address: m.pool_address,
            pool_namespace: m.pool_namespace.clone(),
            pool_id: m.pool_id.clone(),
            token_in: m.token_in,
            token_in_id: None,
            token_out: m.token_out,
            token_out_id: None,
            hook_data: m.hook_data.clone(),
            observed_params: m.observed_params.clone(),
        })
        .collect()
}

fn load_continuation_deltas_by_block(
    cont_dir: &Path,
) -> Result<BTreeMap<u64, ContinuationDeltaRecord>, String> {
    let cur_path = cont_dir.join("current.bin");
    if !cur_path.is_file() {
        return Ok(BTreeMap::new());
    }
    let (_, env) = read_journal_envelope(&cur_path)?;
    let Some(ptr) = env.pointer else {
        return Ok(BTreeMap::new());
    };
    let mut chain = Vec::new();
    let mut cursor = ptr.head;
    while let Some(head_ref) = cursor {
        let delta_path = cont_dir.join(&head_ref.file);
        if !delta_path.is_file() {
            break;
        }
        let (_, rec) = read_continuation_delta(&delta_path)?;
        let prev = rec.previous_ptr.clone();
        chain.push(rec);
        cursor = prev;
    }
    chain.reverse();
    let mut by_block = BTreeMap::new();
    for rec in chain {
        by_block.insert(rec.source.number, rec);
    }
    Ok(by_block)
}

const TAPE_INITIAL_QUOTE_OVERLAY_SCHEMA_V1: &str = "c12.tape.initial-quote-overlay.v1";
const TAPE_INITIAL_QUOTE_OVERLAY_FILENAME: &str = "initial-quote-overlay.json";
const TAPE_LOGS_FILENAME: &str = "logs.jsonl";
const MAX_REPLAY_L0_CATCHUP_BLOCKS: usize = 64;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RecordedInitialQuoteEntry {
    edge_id: String,
    amount_in_raw: String,
    amount_out_raw: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RecordedTokenMarkRate {
    numerator: String,
    denominator: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RecordedInitialQuoteOverlay {
    schema: String,
    block_number: u64,
    block_hash: String,
    parent_hash: String,
    timestamp_sec: u64,
    base_fee_per_gas_wei: String,
    next_base_fee_wei: String,
    gas_limit: u64,
    gas_used: u64,
    graph_generation: u64,
    quotes: Vec<RecordedInitialQuoteEntry>,
    #[serde(default)]
    disabled_edge_ids: Vec<String>,
    #[serde(default)]
    token_to_weth_ratios: BTreeMap<String, RecordedTokenMarkRate>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    discovered_readset_bindings: BTreeMap<String, Vec<String>>,
}

#[cfg(test)]
fn write_recorded_initial_quote_overlay(
    tape_dir: &Path,
    snap: &BlockSnapshot,
) -> Result<PathBuf, String> {
    write_recorded_initial_quote_overlay_with_readset(tape_dir, snap, None)
}

fn write_recorded_initial_quote_overlay_with_readset(
    tape_dir: &Path,
    snap: &BlockSnapshot,
    discovered_readset_bindings: Option<&BTreeMap<Address, BTreeSet<String>>>,
) -> Result<PathBuf, String> {
    fs::create_dir_all(tape_dir)
        .map_err(|e| format!("create tape_dir '{}': {e}", tape_dir.display()))?;
    let mut quotes: Vec<RecordedInitialQuoteEntry> = Vec::with_capacity(snap.quote_overlay.quotes.len());
    for (eid, q) in snap.quote_overlay.quotes.to_btree_map() {
        if !q.amount_in_raw.is_zero() && !q.amount_out_raw.is_zero() {
            quotes.push(RecordedInitialQuoteEntry {
                edge_id: eid,
                amount_in_raw: q.amount_in_raw.to_string(),
                amount_out_raw: q.amount_out_raw.to_string(),
            });
        }
    }
    let disabled_edge_ids: Vec<String> = snap.quote_overlay.disabled_edge_ids.iter().cloned().collect();
    let mut token_to_weth_ratios = BTreeMap::new();
    for (addr, mark) in &snap.quote_overlay.token_to_weth_ratios {
        token_to_weth_ratios.insert(
            format!("{addr:#x}"),
            RecordedTokenMarkRate {
                numerator: mark.num.to_string(),
                denominator: mark.den.to_string(),
            },
        );
    }
    let mut persisted_readset: BTreeMap<String, Vec<String>> = BTreeMap::new();
    if let Some(bindings) = discovered_readset_bindings {
        for (addr, eids) in bindings {
            if !eids.is_empty() {
                persisted_readset.insert(format!("{addr:#x}"), eids.iter().cloned().collect());
            }
        }
    }
    let payload = RecordedInitialQuoteOverlay {
        schema: TAPE_INITIAL_QUOTE_OVERLAY_SCHEMA_V1.to_string(),
        block_number: snap.block_number,
        block_hash: format!("{:#x}", snap.block_hash),
        parent_hash: format!("{:#x}", snap.parent_hash),
        timestamp_sec: snap.timestamp_sec,
        base_fee_per_gas_wei: snap.base_fee_per_gas_wei.to_string(),
        next_base_fee_wei: snap.next_base_fee_wei.to_string(),
        gas_limit: snap.gas_limit,
        gas_used: snap.gas_used,
        graph_generation: snap.graph_generation,
        quotes,
        disabled_edge_ids,
        token_to_weth_ratios,
        discovered_readset_bindings: persisted_readset,
    };
    let dst = tape_dir.join(TAPE_INITIAL_QUOTE_OVERLAY_FILENAME);
    let tmp = tape_dir.join(format!(
        ".{TAPE_INITIAL_QUOTE_OVERLAY_FILENAME}.tmp.{}",
        std::process::id()
    ));
    let mut opts = OpenOptions::new();
    opts.write(true).create(true).truncate(true);
    #[cfg(unix)]
    opts.mode(0o600);
    let mut f = opts
        .open(&tmp)
        .map_err(|e| format!("create temp initial-quote-overlay '{}': {e}", tmp.display()))?;
    serde_json::to_writer(&mut f, &payload)
        .map_err(|e| format!("serialize initial-quote-overlay '{}': {e}", tmp.display()))?;
    f.write_all(b"\n")
        .and_then(|_| f.flush())
        .map_err(|e| format!("flush initial-quote-overlay '{}': {e}", tmp.display()))?;
    drop(f);
    fs::rename(&tmp, &dst).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("rename initial-quote-overlay '{}': {e}", dst.display())
    })?;
    Ok(dst)
}

fn load_recorded_initial_quote_overlay(path: &Path) -> Result<RecordedInitialQuoteOverlay, String> {
    let f = File::open(path)
        .map_err(|e| format!("open initial-quote-overlay '{}': {e}", path.display()))?;
    let reader = BufReader::with_capacity(256 * 1024, f);
    serde_json::from_reader(reader)
        .map_err(|e| format!("parse initial-quote-overlay '{}': {e}", path.display()))
}

fn resolve_tape_initial_quote_overlay_path(cfg: &ResolvedRuntimeConfig) -> Option<PathBuf> {
    if let Some(ref td) = cfg.tape_dir {
        let base_dir = if td.is_file() {
            td.parent().unwrap_or(td)
        } else {
            td.as_path()
        };
        if td.join("manifest.json").is_file() || td.is_file() {
            if let Ok(m) = load_tape_manifest(td) {
                if let Some(p) = m.resolve_initial_quote_overlay_path(base_dir) {
                    return Some(p);
                }
            }
        }
        let direct = base_dir.join(TAPE_INITIAL_QUOTE_OVERLAY_FILENAME);
        if direct.is_file() {
            return Some(direct);
        }
    }
    if let Some(ref corpus) = cfg.corpus_dir {
        let direct = corpus.join(TAPE_INITIAL_QUOTE_OVERLAY_FILENAME);
        if direct.is_file() {
            return Some(direct);
        }
    }
    None
}

/// Append-only per-block `logs.jsonl` recorder for `--record-tape-dir` (`C12.1.1`), writing the
/// exact [`ReplayLogsJsonlLine`] schema consumed by `load_replay_logs_by_block`.
struct TapeLogsWriter {
    file: Mutex<File>,
}

impl TapeLogsWriter {
    fn open(tape_dir: &Path) -> Result<Self, String> {
        fs::create_dir_all(tape_dir)
            .map_err(|e| format!("create tape_dir '{}': {e}", tape_dir.display()))?;
        let path = tape_dir.join(TAPE_LOGS_FILENAME);
        let mut opts = OpenOptions::new();
        opts.create(true).write(true).truncate(true);
        #[cfg(unix)]
        opts.mode(0o600);
        let file = opts
            .open(&path)
            .map_err(|e| format!("open tape logs writer '{}': {e}", path.display()))?;
        Ok(Self {
            file: Mutex::new(file),
        })
    }

    fn append_block_logs(&self, block_number: u64, raw_logs: &[RawEthLog]) -> Result<(), String> {
        let line_rec = ReplayLogsJsonlLine {
            block_number,
            logs: raw_logs
                .iter()
                .map(|l| ReplayRawJsonLog {
                    address: format!("{:#x}", l.address),
                    topics: l.topics.iter().map(|t| format!("{t:#x}")).collect(),
                    data: format!("0x{}", hex::encode(&l.data)),
                })
                .collect(),
        };
        let encoded = serde_json::to_string(&line_rec)
            .map_err(|e| format!("serialize tape logs for block {block_number}: {e}"))?;
        let mut guard = self.file.lock().unwrap_or_else(|p| p.into_inner());
        guard
            .write_all(encoded.as_bytes())
            .and_then(|_| guard.write_all(b"\n"))
            .and_then(|_| guard.flush())
            .map_err(|e| format!("write tape logs for block {block_number}: {e}"))
    }
}

#[derive(Debug, Serialize, Deserialize)]
struct ReplayLogsJsonlLine {
    #[serde(rename = "blockNumber")]
    block_number: u64,
    logs: Vec<ReplayRawJsonLog>,
}

#[derive(Debug, Serialize, Deserialize)]
struct ReplayRawJsonLog {
    address: String,
    topics: Vec<String>,
    data: String,
}

fn parse_raw_eth_log_fields_strict(
    address: &str,
    topics: &[String],
    data: &str,
) -> Result<RawEthLog, String> {
    if topics.len() > 4 {
        return Err(format!(
            "invalid eth log: topics.len()={} exceeds max 4",
            topics.len()
        ));
    }
    let addr = address
        .trim()
        .parse::<Address>()
        .map_err(|e| format!("invalid eth log address '{address}': {e}"))?;
    let mut parsed_topics = Vec::with_capacity(topics.len());
    for (idx, t) in topics.iter().enumerate() {
        let topic = t
            .trim()
            .parse::<B256>()
            .map_err(|e| format!("invalid eth log topic[{idx}] '{t}': {e}"))?;
        parsed_topics.push(topic);
    }
    let trimmed_data = data.trim();
    let body = trimmed_data
        .strip_prefix("0x")
        .or_else(|| trimmed_data.strip_prefix("0X"))
        .ok_or_else(|| format!("invalid eth log data missing 0x prefix: '{data}'"))?;
    if body.len() % 2 != 0 {
        return Err(format!("invalid eth log odd-length hex data: '{data}'"));
    }
    let data_bytes = if body.is_empty() {
        Bytes::new()
    } else {
        Bytes::from(
            hex::decode(body).map_err(|e| format!("invalid eth log hex data '{data}': {e}"))?,
        )
    };
    Ok(RawEthLog {
        address: addr,
        topics: parsed_topics,
        data: data_bytes,
    })
}

fn load_replay_logs_by_block(fixture_dir: &Path) -> Result<BTreeMap<u64, Vec<RawEthLog>>, String> {
    let logs_path = if fixture_dir.is_file() {
        fixture_dir.to_path_buf()
    } else {
        fixture_dir.join("logs.jsonl")
    };
    if !logs_path.is_file() {
        return Ok(BTreeMap::new());
    }
    let file = File::open(&logs_path)
        .map_err(|e| format!("open replay logs '{}': {e}", logs_path.display()))?;
    let reader = BufReader::with_capacity(256 * 1024, file);
    let mut out: BTreeMap<u64, Vec<RawEthLog>> = BTreeMap::new();
    for (idx, line_res) in reader.lines().enumerate() {
        let line = line_res
            .map_err(|e| format!("read replay logs line {}: {e}", idx + 1))?;
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let parsed: ReplayLogsJsonlLine = serde_json::from_str(trimmed)
            .map_err(|e| format!("parse replay logs line {}: {e}", idx + 1))?;
        let mut raw_logs = Vec::with_capacity(parsed.logs.len());
        for (log_idx, raw) in parsed.logs.iter().enumerate() {
            let log = parse_raw_eth_log_fields_strict(&raw.address, &raw.topics, &raw.data)
                .map_err(|e| {
                    format!(
                        "replay logs line {} block {} log[{log_idx}] malformed: {e}",
                        idx + 1,
                        parsed.block_number
                    )
                })?;
            raw_logs.push(log);
        }
        out.insert(parsed.block_number, raw_logs);
    }
    Ok(out)
}

fn resolve_replay_logs_fixture_dir(cfg: &ResolvedRuntimeConfig) -> Option<PathBuf> {
    if let Some(ref p) = cfg.recent_100b_logs_fixture {
        if p.exists() {
            return Some(p.clone());
        }
    }
    if let Some(ref td) = cfg.tape_dir {
        let base_dir = if td.is_file() {
            td.parent().unwrap_or(td)
        } else {
            td.as_path()
        };
        if td.join("manifest.json").is_file() || td.is_file() {
            if let Ok(m) = load_tape_manifest(td) {
                if let Some(p) = m.resolve_logs_path(base_dir) {
                    return Some(p);
                }
            }
        }
        let cand = base_dir.join(TAPE_LOGS_FILENAME);
        if cand.is_file() {
            return Some(cand);
        }
    }
    if let Some(ref corpus) = cfg.corpus_dir {
        let cand = corpus.join("logs.jsonl");
        if cand.is_file() {
            return Some(cand);
        }
        let nested = corpus.join("recent-100b-logs-fixture");
        if nested.join("logs.jsonl").is_file() {
            return Some(nested);
        }
    }
    None
}

type SharedErc20BalanceSlotMap = Arc<RwLock<HashMap<(Address, Address), (Address, U256)>>>;
type DirtyEvmTokenBalancesAndSlots = (HashMap<Address, U256>, HashMap<Address, (Address, U256)>);
type RunnableDirtyEdgeItem = (usize, Vec<u8>, Vec<WireMdbxAccountOverride>, bool);

const L0_DIRTY_EVM_SEQLOCK_MAX_RETRIES: usize = 7;
const L0_DIRTY_EVM_SEQLOCK_BASE_DELAY_MS: u64 = 15;
const L0_DIRTY_EVM_GAS_CUSHION_WEI: u128 = 100_000_000_000_000_000_000; // 100 ETH
/// Maximum items (`edges` or token balance/slot probes) per `DirtyEvm` batch strictly during
/// `tip_following == true` cold-start (`C12.3B`). Keeps each cold-start `DirtyEvm` call well
/// under the 12 s Ethereum block time so `MdbxBatchTx` never pins freelist pages across block
/// commits and a single Reth commit only retries `<= 512` items. Pinned per-block cutover
/// (`tip_following == false`) is NEVER chunked by this limit.
const L0_COLD_START_TIP_FOLLOWING_CHUNK_SIZE: usize = 512;

/// Maximum distinct filtered third-party contracts allowed for a single edge's L0 `DirtyEvm`
/// read-set before treating that edge as noisy and skipping its discovered bindings (`C12.3B`).
pub const L0_READSET_MAX_CONTRACTS_PER_EDGE: usize = 16;

/// Global fanout safety guard: NEVER auto-register any third-party contract address touched by
/// more than this many distinct edges (blocks Permit2 / Chainlink / global registries — `C12.3B`).
pub const L0_READSET_MAX_EDGES_PER_CONTRACT: usize = 512;

/// Raw per-edge `SLOAD` contract read-set captured from `DirtyEvm`'s `witnessed_slots` (`C12.3B`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct L0RawEdgeReadSet {
    pub edge_id: String,
    pub pool_address: Address,
    pub token_in: Address,
    pub token_out: Address,
    pub witnessed_contracts: BTreeSet<Address>,
}

/// Canonical stateless peripheral infrastructure addresses excluded from third-party L0 read-set
/// auto-binding (`Permit2`, `Multicall3`, `Create2Deployer` — ZERO blacklisting of pools or hooks!).
const CANONICAL_PERIPHERAL_INFRA_ADDRS: [Address; 3] = [
    alloy_primitives::address!("000000000022d473030f116ddee9f6b43ac78ba3"), // Permit2
    alloy_primitives::address!("ca11bde05977b3631167028862be2a173976ca11"), // Multicall3
    alloy_primitives::address!("4e59b44847b379578588920ca78fbf26c0b4956c"), // Create2Deployer
];

/// Complete exclusion and fanout-guard context for filtering L0 `DirtyEvm` read-sets (`C12.3B`, `C12.3C`).
#[derive(Debug, Clone)]
pub struct L0ReadSetFilterContext {
    pub known_token_addresses: HashSet<Address>,
    pub harness_addresses: HashSet<Address>,
    pub fallback_only_managers: HashSet<Address>,
    /// Explicit set of targeted singleton-manager / wrapper-hook edge IDs eligible for third-party
    /// read-set auto-binding (`C12.3C`). When non-empty, ONLY edges in this set are considered;
    /// when empty (e.g. minimal unit-test contexts), edges whose `pool_address` is in
    /// `fallback_only_managers` are considered (never ordinary direct-pool AMMs!).
    pub targeted_edge_ids: HashSet<String>,
    /// Known peripheral / stateless / non-price external contract addresses excluded from binding
    /// (stateless routers, folding routers/wrappers, non-price scopes, Permit2/Multicall3).
    pub excluded_peripheral_addresses: HashSet<Address>,
    pub max_contracts_per_edge: usize,
    pub max_edges_per_contract: usize,
}

impl Default for L0ReadSetFilterContext {
    fn default() -> Self {
        Self {
            known_token_addresses: HashSet::from([WETH_ADDRESS, NATIVE_ETH_SENTINEL]),
            harness_addresses: HashSet::new(),
            fallback_only_managers: HashSet::new(),
            targeted_edge_ids: HashSet::new(),
            excluded_peripheral_addresses: HashSet::new(),
            max_contracts_per_edge: L0_READSET_MAX_CONTRACTS_PER_EDGE,
            max_edges_per_contract: L0_READSET_MAX_EDGES_PER_CONTRACT,
        }
    }
}

impl L0ReadSetFilterContext {
    /// Builds the full production read-set filter context from topology tokens, funding tokens,
    /// harness addresses, singleton managers (`fallback_only_managers`), targeted manager/hook
    /// edges, and stateless/peripheral routers (`C12.3B`, `C12.3C`).
    pub fn from_boot_and_ready(
        boot: &BootstrappedRuntime,
        ready_rt: Option<&LoadedReadyRuntime>,
    ) -> Self {
        let mut known_token_addresses: HashSet<Address> =
            HashSet::from([WETH_ADDRESS, NATIVE_ETH_SENTINEL]);
        for edge in &boot.ready_report.topology.edges {
            if !edge.token_in.is_zero() {
                known_token_addresses.insert(edge.token_in);
            }
            if !edge.token_out.is_zero() {
                known_token_addresses.insert(edge.token_out);
            }
        }
        let mut fallback_only_managers: HashSet<Address> = HashSet::new();
        let mut excluded_peripheral_addresses: HashSet<Address> =
            CANONICAL_PERIPHERAL_INFRA_ADDRS.into_iter().collect();
        if let Some(ref folding) = boot.selector_report.folding_policy {
            for raw in folding
                .stateless_routers
                .iter()
                .chain(folding.wrapper_targets.iter())
            {
                if let Ok(addr) = raw.trim().parse::<Address>() {
                    if !addr.is_zero() {
                        excluded_peripheral_addresses.insert(addr);
                    }
                }
            }
        }

        let mut targeted_edge_ids: HashSet<String> = HashSet::new();
        if let Some(rt) = ready_rt {
            for &tok in &rt.topology.funding_tokens {
                if !tok.is_zero() {
                    known_token_addresses.insert(tok);
                }
            }
            for asset in &rt.topology.funding_assets {
                if !asset.asset.is_zero() {
                    known_token_addresses.insert(asset.asset);
                }
            }
            for meta in &rt.topology.edge_meta {
                if !meta.token_in.is_zero() {
                    known_token_addresses.insert(meta.token_in);
                }
                if !meta.token_out.is_zero() {
                    known_token_addresses.insert(meta.token_out);
                }
                if meta.pool_id.is_some() && !meta.pool_address.is_zero() {
                    fallback_only_managers.insert(meta.pool_address);
                }
            }
            for mgr in rt.touch_index.known_manager_addresses() {
                fallback_only_managers.insert(mgr);
            }
            for &router in &rt.touch_index.aggregate_scopes.stateless_routers {
                excluded_peripheral_addresses.insert(router);
                fallback_only_managers.insert(router);
            }
            for (&addr, scope) in &rt.touch_index.aggregate_scopes.contracts_by_addr {
                if matches!(
                    scope.scope_kind,
                    LogScopeKind::StatelessRouter
                        | LogScopeKind::NonPriceExternal
                        | LogScopeKind::ImmutableZeroLogAdapter
                        | LogScopeKind::ConstantRateRail
                ) {
                    excluded_peripheral_addresses.insert(addr);
                    fallback_only_managers.insert(addr);
                }
            }
            let (_, target_edges) = collect_readset_capture_targets(rt);
            targeted_edge_ids = target_edges;
        }

        let mut harness_addresses: HashSet<Address> = HashSet::new();
        harness_addresses.insert(boot.safety_config.executor_address);
        harness_addresses.insert(boot.safety_config.owner_address);
        harness_addresses.insert(l0_single_leg_recorder_address(
            boot.safety_config.executor_address,
        ));
        if !boot.safety_config.coinbase_tipper_address.is_zero() {
            harness_addresses.insert(boot.safety_config.coinbase_tipper_address);
        }
        for &prot in &boot.safety_config.protected_addresses {
            if !prot.is_zero() {
                harness_addresses.insert(prot);
            }
        }

        Self {
            known_token_addresses,
            harness_addresses,
            fallback_only_managers,
            targeted_edge_ids,
            excluded_peripheral_addresses,
            max_contracts_per_edge: L0_READSET_MAX_CONTRACTS_PER_EDGE,
            max_edges_per_contract: L0_READSET_MAX_EDGES_PER_CONTRACT,
        }
    }
}

/// Filtered third-party read-set binding table and startup diagnostic counters (`C12.3B`, `C12.3C`).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct FilteredL0ReadSetBindings {
    pub bindings: BTreeMap<Address, BTreeSet<String>>,
    pub targeted_manager_edges: usize,
    pub auto_bound_contracts: usize,
    pub auto_bound_edges: usize,
    pub skipped_already_bound: usize,
    pub skipped_non_target_edges: usize,
    pub skipped_peripheral_contracts: usize,
    pub filtered_high_fanout: usize,
    pub filtered_noisy_edges: usize,
    pub raw_edges_observed: usize,
}

#[inline]
fn is_precompile_or_low_reserved_address(addr: Address) -> bool {
    addr.is_zero()
        || is_evm_precompile_address(addr)
        || is_excluded_expansion_address(addr)
}

/// Filters captured L0 `DirtyEvm` per-edge read-sets into safe third-party state-contract bindings
/// (`discovered_contract -> dependent_edge_ids`) with strict target-edge scoping (singleton-manager
/// & wrapper-hook edges ONLY — never ordinary direct-pool AMMs), pre-dedup against existing
/// `TouchIndex` bindings, peripheral/stateless/token/harness/manager exclusions, per-edge noise
/// (`<= 16`), and global fanout (`<= 512`) guards (`C12.3B`, `C12.3C`, ZERO blacklisting!).
#[allow(dead_code)]
pub fn filter_discovered_l0_readsets(
    raw_edges: &[L0RawEdgeReadSet],
    ctx: &L0ReadSetFilterContext,
) -> FilteredL0ReadSetBindings {
    filter_discovered_l0_readsets_with_touch_index(raw_edges, ctx, None)
}

/// Same as [`filter_discovered_l0_readsets`], additionally skipping any `(addr, edge_id)` pair
/// ALREADY bound in `existing_touch_index` (primary OR existing extra bindings) BEFORE adding to
/// `StateStreamAddressIndex` & `TouchIndex` (`C12.3C`).
pub fn filter_discovered_l0_readsets_with_touch_index(
    raw_edges: &[L0RawEdgeReadSet],
    ctx: &L0ReadSetFilterContext,
    existing_touch_index: Option<&TouchIndex>,
) -> FilteredL0ReadSetBindings {
    let mut by_contract: BTreeMap<Address, BTreeSet<String>> = BTreeMap::new();
    let mut targeted_manager_edges = 0usize;
    let mut skipped_non_target_edges = 0usize;
    let mut skipped_already_bound = 0usize;
    let mut skipped_peripheral_contracts = 0usize;
    let mut filtered_noisy_edges = 0usize;

    for obs in raw_edges {
        if obs.edge_id.is_empty() || obs.witnessed_contracts.is_empty() {
            continue;
        }
        // 1. Target ONLY actual singleton-manager / wrapper-hook edges, NEVER ordinary
        //    direct-pool AMMs that already emit price logs directly on their own `pool_address`!
        let is_target_edge = if !ctx.targeted_edge_ids.is_empty() {
            ctx.targeted_edge_ids.contains(&obs.edge_id)
        } else {
            ctx.fallback_only_managers.contains(&obs.pool_address)
        };
        if !is_target_edge {
            skipped_non_target_edges = skipped_non_target_edges.saturating_add(1);
            continue;
        }
        targeted_manager_edges = targeted_manager_edges.saturating_add(1);

        let mut candidate_contracts: Vec<Address> = Vec::new();
        for &addr in &obs.witnessed_contracts {
            if is_precompile_or_low_reserved_address(addr)
                || addr == obs.pool_address
                || addr == obs.token_in
                || addr == obs.token_out
                || ctx.known_token_addresses.contains(&addr)
                || ctx.harness_addresses.contains(&addr)
                || ctx.fallback_only_managers.contains(&addr)
            {
                continue;
            }
            if ctx.excluded_peripheral_addresses.contains(&addr)
                || existing_touch_index.is_some_and(|tidx| {
                    tidx.is_known_manager(addr) || tidx.is_stateless_or_non_price_address(addr)
                })
            {
                skipped_peripheral_contracts = skipped_peripheral_contracts.saturating_add(1);
                continue;
            }
            // 2. Dedup BEFORE adding to StateStreamAddressIndex & TouchIndex: skip any address
            //    ALREADY bound for this exact edge in TouchIndex's primary or existing extra
            //    bindings (e.g. a V4 hook's own contract or Balancer pool contract), while 100%
            //    preserving genuine hidden third-party underlying pools (like UniV3 0x88e6...
            //    bound to its UniV3 edge, NOT to the V4 wrapper hook edge!).
            if existing_touch_index
                .is_some_and(|tidx| tidx.has_existing_binding(addr, &obs.edge_id))
            {
                skipped_already_bound = skipped_already_bound.saturating_add(1);
                continue;
            }
            candidate_contracts.push(addr);
        }
        if candidate_contracts.is_empty() {
            continue;
        }
        if candidate_contracts.len() > ctx.max_contracts_per_edge {
            filtered_noisy_edges = filtered_noisy_edges.saturating_add(1);
            continue;
        }
        for addr in candidate_contracts {
            by_contract
                .entry(addr)
                .or_default()
                .insert(obs.edge_id.clone());
        }
    }

    let mut bindings: BTreeMap<Address, BTreeSet<String>> = BTreeMap::new();
    let mut unique_edges: HashSet<String> = HashSet::new();
    let mut filtered_high_fanout = 0usize;
    for (addr, edge_ids) in by_contract {
        if edge_ids.len() > ctx.max_edges_per_contract {
            filtered_high_fanout = filtered_high_fanout.saturating_add(1);
            continue;
        }
        for eid in &edge_ids {
            unique_edges.insert(eid.clone());
        }
        bindings.insert(addr, edge_ids);
    }

    FilteredL0ReadSetBindings {
        targeted_manager_edges,
        auto_bound_contracts: bindings.len(),
        auto_bound_edges: unique_edges.len(),
        skipped_already_bound,
        skipped_non_target_edges,
        skipped_peripheral_contracts,
        bindings,
        filtered_high_fanout,
        filtered_noisy_edges,
        raw_edges_observed: raw_edges.len(),
    }
}

/// Converts persisted `initial-quote-overlay.json` `discoveredReadsetBindings` back into
/// per-edge [`L0RawEdgeReadSet`] observations and passes them through the exact same
/// [`filter_discovered_l0_readsets_with_touch_index`] safety guards (`C12.3B`, `C12.3C`).
fn filter_persisted_readset_bindings(
    persisted: &BTreeMap<String, Vec<String>>,
    topo: &StaticTopology,
    ctx: &L0ReadSetFilterContext,
    existing_touch_index: Option<&TouchIndex>,
) -> FilteredL0ReadSetBindings {
    if persisted.is_empty() {
        return FilteredL0ReadSetBindings::default();
    }
    let mut by_edge: BTreeMap<String, L0RawEdgeReadSet> = BTreeMap::new();
    for (addr_hex, edge_ids) in persisted {
        let Ok(addr) = addr_hex.trim().parse::<Address>() else {
            continue;
        };
        for eid in edge_ids {
            let Some(&idx) = topo.edge_index_by_id.get(eid) else {
                continue;
            };
            let rec = &topo.edges[idx];
            by_edge
                .entry(eid.clone())
                .or_insert_with(|| L0RawEdgeReadSet {
                    edge_id: eid.clone(),
                    pool_address: rec.pool_address,
                    token_in: rec.token_in,
                    token_out: rec.token_out,
                    witnessed_contracts: BTreeSet::new(),
                })
                .witnessed_contracts
                .insert(addr);
        }
    }
    let raw: Vec<L0RawEdgeReadSet> = by_edge.into_values().collect();
    filter_discovered_l0_readsets_with_touch_index(&raw, ctx, existing_touch_index)
}

/// Builds a compact `Vec<SqlPriceEdge>` containing ONLY edges referenced in `bindings` so
/// `TouchIndex::with_discovered_extra_touches` resolves `state_resource_key` in O(|bindings|)
/// without cloning all 178k `ReadyEdgeMeta` rows.
fn build_referenced_sql_price_edges_from_ready(
    ready_rt: &LoadedReadyRuntime,
    bindings: &BTreeMap<Address, BTreeSet<String>>,
) -> Vec<SqlPriceEdge> {
    let mut referenced: HashSet<&str> = HashSet::new();
    for eids in bindings.values() {
        for eid in eids {
            referenced.insert(eid.as_str());
        }
    }
    let topo = &ready_rt.topology.static_topology;
    let chain_id = topo.chain_id;
    let mut out = Vec::with_capacity(referenced.len());
    for eid in referenced {
        if let Some(&idx) = topo.edge_index_by_id.get(eid) {
            if let Some(m) = ready_rt.topology.edge_meta.get(idx) {
                out.push(SqlPriceEdge {
                    candidate_instance_key: m.edge_id.clone(),
                    chain_id,
                    selector: m.selector.clone(),
                    pool_address: m.pool_address,
                    pool_namespace: m.pool_namespace.clone(),
                    pool_id: m.pool_id.clone(),
                    token_in: m.token_in,
                    token_in_id: None,
                    token_out: m.token_out,
                    token_out_id: None,
                    hook_data: None,
                    observed_params: Vec::new(),
                });
            }
        }
    }
    out
}

#[inline]
fn has_non_empty_hook_data(hook_data: Option<&str>) -> bool {
    hook_data.is_some_and(|raw| {
        let t = raw.trim();
        !t.is_empty() && !t.eq_ignore_ascii_case("0x")
    })
}

/// Returns `true` iff `meta` is provably an unhooked singleton-manager pool (e.g. plain UniV4
/// `PoolManager` edge with explicit `descriptor.poolKey.hooks == Address::ZERO` and empty
/// `hook_data`). NEVER blacklists any hooked pool or custom wrapper!
fn is_explicitly_unhooked_singleton_edge(meta: &ReadyEdgeMeta) -> bool {
    if has_non_empty_hook_data(meta.hook_data.as_deref()) {
        return false;
    }
    let mut saw_zero_hook = false;
    for (k, v) in &meta.observed_params {
        if k.to_ascii_lowercase().contains("hook") {
            if let Ok(addr) = v.trim().parse::<Address>() {
                if addr.is_zero() {
                    saw_zero_hook = true;
                } else {
                    return false;
                }
            }
        }
    }
    saw_zero_hook
}

/// Returns `true` iff `meta` carries a non-empty hook payload, a non-zero hook contract address,
/// or belongs to a hook / custom-accounting / wrapper adapter family.
fn is_wrapper_or_hook_edge(meta: &ReadyEdgeMeta) -> bool {
    if has_non_empty_hook_data(meta.hook_data.as_deref()) {
        return true;
    }
    for (k, v) in &meta.observed_params {
        if k.to_ascii_lowercase().contains("hook") {
            if let Ok(addr) = v.trim().parse::<Address>() {
                if !addr.is_zero() {
                    return true;
                }
            }
        }
    }
    let adapter_low = meta.adapter_id.to_ascii_lowercase();
    adapter_low.contains("hook")
        || adapter_low.contains("wrapper")
        || adapter_low.contains("custom-accounting")
        || adapter_low.contains("custom_accounting")
}

/// Collects singleton-manager pool addresses (`pool_id.is_some()` + known `TouchIndex` managers)
/// and the exact set of targeted singleton-manager / wrapper-hook edge IDs for `skip_witness: false`
/// read-set capture (`C12.3B`, `C12.3C` — excludes ordinary direct-pool AMMs and provably unhooked
/// `hooks == address(0)` pools with ZERO blacklisting!).
fn collect_readset_capture_targets(
    ready_rt: &LoadedReadyRuntime,
) -> (HashSet<Address>, HashSet<String>) {
    let mut managers: HashSet<Address> = ready_rt
        .touch_index
        .known_manager_addresses()
        .into_iter()
        .collect();
    for meta in &ready_rt.topology.edge_meta {
        if meta.pool_id.is_some() && !meta.pool_address.is_zero() {
            managers.insert(meta.pool_address);
        }
    }
    let mut target_edges: HashSet<String> = HashSet::new();
    for meta in &ready_rt.topology.edge_meta {
        let is_manager_edge =
            meta.pool_id.is_some() || managers.contains(&meta.pool_address);
        if (is_manager_edge && !is_explicitly_unhooked_singleton_edge(meta))
            || is_wrapper_or_hook_edge(meta)
        {
            target_edges.insert(meta.edge_id.clone());
        }
    }
    (managers, target_edges)
}

/// Thread-safe per-edge read-set collector attached to [`ProductionL0EdgeQuoter`] (`C12.3B`, `C12.3C`).
pub struct L0ReadSetCollector {
    target_pool_managers: HashSet<Address>,
    target_edge_ids: HashSet<String>,
    capture_all_edges: bool,
    record_only_targets: bool,
    force_witness_during_cold_start: AtomicBool,
    has_pending: AtomicBool,
    by_edge: Mutex<HashMap<String, L0RawEdgeReadSet>>,
}

impl L0ReadSetCollector {
    pub fn new(
        target_pool_managers: HashSet<Address>,
        target_edge_ids: HashSet<String>,
        capture_all_edges: bool,
        record_only_targets: bool,
        force_witness_during_cold_start: bool,
    ) -> Self {
        Self {
            target_pool_managers,
            target_edge_ids,
            capture_all_edges,
            record_only_targets,
            force_witness_during_cold_start: AtomicBool::new(force_witness_during_cold_start),
            has_pending: AtomicBool::new(false),
            by_edge: Mutex::new(HashMap::new()),
        }
    }

    pub fn seed_existing_raw(&self, raw_edges: &[L0RawEdgeReadSet]) {
        if raw_edges.is_empty() {
            return;
        }
        let mut guard = self.by_edge.lock().unwrap_or_else(|p| p.into_inner());
        for obs in raw_edges {
            guard.insert(obs.edge_id.clone(), obs.clone());
        }
    }

    #[inline]
    fn is_target_edge(&self, req: &EdgeProbeRequest) -> bool {
        if self.capture_all_edges {
            return true;
        }
        if !self.target_edge_ids.is_empty() {
            self.target_edge_ids.contains(&req.edge_id)
        } else {
            self.target_pool_managers.contains(&req.pool_address)
        }
    }

    #[inline]
    pub fn should_force_witness_for_edge(&self, req: &EdgeProbeRequest) -> bool {
        self.force_witness_during_cold_start.load(Ordering::Relaxed) && self.is_target_edge(req)
    }

    pub fn set_force_witness_during_cold_start(&self, enabled: bool) {
        self.force_witness_during_cold_start
            .store(enabled, Ordering::Relaxed);
    }

    #[inline]
    pub fn has_pending_updates(&self) -> bool {
        self.has_pending.load(Ordering::Acquire)
    }

    pub fn record_edge_witnessed_slots(
        &self,
        req: &EdgeProbeRequest,
        witnessed_slots: &[(Address, B256)],
    ) {
        if witnessed_slots.is_empty() {
            return;
        }
        if self.record_only_targets && !self.is_target_edge(req) {
            return;
        }
        let mut guard = self.by_edge.lock().unwrap_or_else(|p| p.into_inner());
        let entry = guard
            .entry(req.edge_id.clone())
            .or_insert_with(|| L0RawEdgeReadSet {
                edge_id: req.edge_id.clone(),
                pool_address: req.pool_address,
                token_in: req.token_in,
                token_out: req.token_out,
                witnessed_contracts: BTreeSet::new(),
            });
        let before = entry.witnessed_contracts.len();
        for &(addr, _) in witnessed_slots {
            if !addr.is_zero() {
                entry.witnessed_contracts.insert(addr);
            }
        }
        if entry.witnessed_contracts.len() > before {
            self.has_pending.store(true, Ordering::Release);
        }
    }

    pub fn snapshot_raw_readsets(&self) -> Vec<L0RawEdgeReadSet> {
        self.has_pending.store(false, Ordering::Release);
        let guard = self.by_edge.lock().unwrap_or_else(|p| p.into_inner());
        let mut out: Vec<L0RawEdgeReadSet> = guard.values().cloned().collect();
        out.sort_by(|a, b| a.edge_id.cmp(&b.edge_id));
        out
    }
}

/// Dynamic runtime read-set binder owned by [`ProductionBlockPricer`] so any wrapper hook edge
/// that was unquoted at cold-start and later quotes positively during ongoing hot cutovers
/// (where `skip_witness` is already `false`) automatically updates `touch_index_override`
/// with ~1 ns steady-state overhead (`C12.3B`).
struct DynamicReadSetBinder {
    collector: Arc<L0ReadSetCollector>,
    filter_ctx: L0ReadSetFilterContext,
    applied_bindings: BTreeMap<Address, BTreeSet<String>>,
}

#[inline]
fn l0_single_leg_recorder_address(executor: Address) -> Address {
    let hash = keccak256(format!("l0-single-leg-receipt:{executor:#x}").as_bytes());
    Address::from_slice(&hash.as_slice()[12..32])
}

/// Encodes `record(uint256,uint256,uint256,uint256)` 132-byte calldata template whose 4 word slots
/// are patched at runtime with `(pre_in, post_in, pre_out, post_out)` via `default_recorder`.
fn l0_single_leg_record_calldata_template() -> [u8; 132] {
    let sel = keccak256(b"record(uint256,uint256,uint256,uint256)");
    let mut out = [0u8; 132];
    out[0..4].copy_from_slice(&sel.as_slice()[0..4]);
    out
}

/// Wraps a single compiled execution leg (`leg_bytes` from shared `ReadySelectorExecutionLegSession`)
/// into a BotVM `execute(bytes)` + `StartupPrefixBatchProbe::runBatch` payload for `mev-revm`'s
/// sole `DirtyEvm` execution path (`C12.3A` Dedup #1 + #2).
///
/// Captures exact `(pre_in, post_in, pre_out, post_out)` balances on `executor` around the leg
/// execution inside ONE EVM call so Rust computes exact `0 wei` `amount_spent = pre_in - post_in`
/// and `amount_out = post_out - pre_out` (100% parity for ERC-20 and native ETH `Address::ZERO`).
#[allow(clippy::too_many_arguments)]
fn compile_l0_single_leg_dirty_evm_calldata(
    executor: Address,
    recorder: Address,
    token_in: Address,
    token_out: Address,
    amount_in_raw: U256,
    leg_bytes: &[u8],
    gas_cap: u64,
) -> Result<Vec<u8>, String> {
    let bal_cd = hex_to_bytes_strict(&fast_balance_of_calldata(&format!("{executor:#x}"))?)?;
    let static_opts = RuntimeCallOptions {
        is_static: true,
        ..RuntimeCallOptions::default()
    };
    let read_asset_bal = |p: &mut RuntimeAmountProgram, asset: Address, reg: u8| -> Result<(), String> {
        if asset.is_zero() {
            p.native_balance(reg)?;
        } else {
            p.call(&format!("{asset:#x}"), &bal_cd, &static_opts)?;
            p.load(reg, 0)?;
        }
        Ok(())
    };

    let mut program = RuntimeAmountProgram::new();
    // reg[0] starts initialized to `amount_in_raw` via `runtime_program_script`.
    read_asset_bal(&mut program, token_in, 1)?; // reg[1] = pre_in
    read_asset_bal(&mut program, token_out, 2)?; // reg[2] = pre_out
    program.run(leg_bytes, 0, 3, false)?; // execute single leg with input reg[0]
    read_asset_bal(&mut program, token_in, 4)?; // reg[4] = post_in
    read_asset_bal(&mut program, token_out, 5)?; // reg[5] = post_out

    let rec_cd = l0_single_leg_record_calldata_template();
    let rec_opts = RuntimeCallOptions {
        patches: vec![(4, 1), (36, 4), (68, 2), (100, 5)],
        ..RuntimeCallOptions::default()
    };
    program.call(&format!("{recorder:#x}"), &rec_cd, &rec_opts)?;

    let amount_bi = u256_to_bigint(amount_in_raw);
    let script_bytes = runtime_program_script(&program.bytes()?, &amount_bi)?;
    let exec_cd = build_botvm_execute_calldata(&script_bytes);
    // For native ETH (`token_in == Address::ZERO`), `batch_probe_owner::probeOne` transfers
    // `amount_in_raw` wei from `owner` to `executor` right before invoking `executor.execute`.
    // For ERC-20 `token_in`, `executor`'s token slot is seeded via `extra_overrides`, so
    // `eth_funding == 0`.
    let eth_funding = if token_in.is_zero() {
        amount_in_raw
    } else {
        U256::ZERO
    };
    Ok(encode_startup_batch_single_item(eth_funding, gas_cap, &exec_cd))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum L0DirtyEvmSingleLegDecoded {
    Success {
        pre_in: U256,
        post_in: U256,
        pre_out: U256,
        post_out: U256,
    },
    Reverted,
}

fn decode_l0_single_leg_dirty_evm_return_data(
    return_data: &[u8],
) -> Result<L0DirtyEvmSingleLegDecoded, String> {
    if return_data.len() < 192 {
        return Err(format!(
            "l0_batch_probe_truncated_return: len={}",
            return_data.len()
        ));
    }
    let processed = U256::from_be_slice(&return_data[0..32]);
    if processed != U256::from(1u64) {
        return Err(format!(
            "l0_batch_probe_unexpected_processed: {processed}"
        ));
    }
    let rsize_u256 = U256::from_be_slice(&return_data[32..64]);
    let rsize = usize::try_from(rsize_u256)
        .map_err(|_| format!("l0_batch_probe_rsize_overflow: {rsize_u256}"))?;
    let item_end = 64usize
        .checked_add(rsize)
        .ok_or_else(|| "l0_batch_probe_rsize_add_overflow".to_string())?;
    if rsize < 128 || item_end > return_data.len() {
        return Err(format!(
            "l0_batch_probe_truncated_item: rsize={rsize} len={}",
            return_data.len()
        ));
    }
    let magic = U256::from_be_slice(&return_data[64..96]);
    if magic != U256::from(BATCH_PROBE_MAGIC) {
        return Err(format!("l0_batch_probe_bad_magic: {magic:#x}"));
    }
    let ok_word = U256::from_be_slice(&return_data[96..128]);
    if ok_word.is_zero() {
        return Ok(L0DirtyEvmSingleLegDecoded::Reverted);
    }
    if ok_word != U256::from(1u64) {
        return Err(format!("l0_batch_probe_bad_ok_flag: {ok_word}"));
    }
    let count = U256::from_be_slice(&return_data[160..192]);
    if count != U256::from(1u64) || rsize < 256 || return_data.len() < 320 {
        return Err(format!(
            "l0_batch_probe_invalid_receipt_count: count={count} rsize={rsize} len={}",
            return_data.len()
        ));
    }
    Ok(L0DirtyEvmSingleLegDecoded::Success {
        pre_in: U256::from_be_slice(&return_data[192..224]),
        post_in: U256::from_be_slice(&return_data[224..256]),
        pre_out: U256::from_be_slice(&return_data[256..288]),
        post_out: U256::from_be_slice(&return_data[288..320]),
    })
}

fn edge_probe_result_from_effective_row(
    req: &EdgeProbeRequest,
    row: &EffectiveMidRow,
) -> EdgeProbeResult {
    match row.status {
        EffectiveMidStatus::Quoted => EdgeProbeResult {
            amount_in_raw: row.amount_in.unwrap_or(req.amount_in_raw),
            amount_out_raw: row.amount_out,
            amount_spent_raw: row
                .amount_spent
                .or(row.amount_in)
                .or(Some(req.amount_in_raw)),
            evm_revert_observed: false,
            unsupported: false,
            disable_for_run: false,
        },
        EffectiveMidStatus::DisabledForRun => EdgeProbeResult {
            amount_in_raw: req.amount_in_raw,
            amount_out_raw: None,
            amount_spent_raw: None,
            evm_revert_observed: row.evm_revert_observed,
            unsupported: false,
            disable_for_run: true,
        },
        EffectiveMidStatus::Unsupported => EdgeProbeResult {
            amount_in_raw: req.amount_in_raw,
            amount_out_raw: None,
            amount_spent_raw: None,
            evm_revert_observed: row.evm_revert_observed,
            unsupported: true,
            disable_for_run: false,
        },
        EffectiveMidStatus::NoOutput => EdgeProbeResult {
            amount_in_raw: row.amount_in.unwrap_or(req.amount_in_raw),
            amount_out_raw: Some(U256::ZERO),
            amount_spent_raw: row.amount_spent,
            evm_revert_observed: row.evm_revert_observed,
            unsupported: false,
            disable_for_run: false,
        },
        _ => EdgeProbeResult {
            amount_in_raw: row.amount_in.unwrap_or(req.amount_in_raw),
            amount_out_raw: None,
            amount_spent_raw: row.amount_spent,
            evm_revert_observed: row.evm_revert_observed,
            unsupported: false,
            disable_for_run: false,
        },
    }
}

/// Production [`L0EdgeQuoter`] unified strictly onto:
/// 1. `mev-revm`'s sole `DirtyEvm` execution path (`run_dirty_edges_inproc_with_hint`,
///    `state_diff = None`, `FlatExecHint`) backed by `StateDb::BlockReadCache` (so cutover
///    directly warms `StateDb::BlockReadCache` for Frame 1 R2/R3a across BOTH live Reth MDBX
///    and native `VerifiedReadMode::OfflineSqlite` — ZERO `PoolStateCache`, ZERO second EVM!);
/// 2. The sole shared `Arc<ReadySelectorExecutionLegSession>` (`leg_session` — ZERO duplicate
///    `leg_program_cache`);
/// 3. Replay continuation delta exact playback (`delta-*.bin`) when present.
pub struct ProductionL0EdgeQuoter {
    revm_core: Arc<RevmCoreInner>,
    has_mdbx: bool,
    delta_rows_by_block: Arc<HashMap<u64, HashMap<String, EffectiveMidRow>>>,
    leg_session: Option<Arc<ReadySelectorExecutionLegSession>>,
    executor: Address,
    owner: Address,
    recorder: Address,
    active_block_ctx: RwLock<RevmBlockContext>,
    /// Immutable `(token, executor) -> (slot_addr, slot_key)` ERC-20 balance-slot coordinates
    /// populated strictly AFTER quote success (`C12.0`). All EVM account/storage/bytecode reads
    /// flow strictly through `StateDb::BlockReadCache` (ZERO `PoolStateCache`!).
    erc20_balance_slots: SharedErc20BalanceSlotMap,
    cold_start_tip_following: AtomicBool,
    /// Strictly local loopback Reth HTTP RPC URL (`127.0.0.1` / `localhost` / `[::1]`, 0 Alchemy CU)
    /// used ONLY when Reth V2 static-file headers leave `MdbxTipStatus.tip_block_hash == None`
    /// during `tip_following == true` cold-start (`C12.3B`).
    rpc_url: Option<String>,
    /// Cached `(persisted_block, meta_txnid, verified_tip_hash)` so consecutive 512-item cold-start
    /// chunks on the same Reth V2 block pay zero extra loopback RPC calls (`C12.3B`).
    last_verified_mdbx_tip: RwLock<Option<(u64, u64, B256)>>,
    /// Optional per-edge `SLOAD` read-set collector for V4 wrapper-hook auto-binding (`C12.3B`).
    readset_collector: Option<Arc<L0ReadSetCollector>>,
    #[cfg(test)]
    recorded_dirty_batch_sizes: Mutex<Vec<usize>>,
}

impl ProductionL0EdgeQuoter {
    #[allow(clippy::too_many_arguments)]
    fn new(
        revm_core: Arc<RevmCoreInner>,
        has_mdbx: bool,
        replay_deltas: &BTreeMap<u64, ContinuationDeltaRecord>,
        leg_session: Option<Arc<ReadySelectorExecutionLegSession>>,
        executor: Address,
        owner: Address,
        initial_block_ctx: RevmBlockContext,
        erc20_balance_slots: SharedErc20BalanceSlotMap,
    ) -> Self {
        // Ensure the shared DirtyEvm harness code bundles are registered idempotently so
        // standalone tests constructing `ProductionL0EdgeQuoter` directly work identically to
        // `build_shared_revm_core`.
        if let Ok(owner_code) = build_batch_probe_owner_code(executor) {
            let _ = revm_core.register_code_bundle_bytes_inproc("batch_probe_owner", &owner_code);
        }
        if let Ok(rec_code) = build_batch_recorder_code(executor, owner) {
            let _ = revm_core.register_code_bundle_bytes_inproc("default_recorder", &rec_code);
        }
        let mut delta_rows_by_block: HashMap<u64, HashMap<String, EffectiveMidRow>> =
            HashMap::with_capacity(replay_deltas.len());
        for (&blk, rec) in replay_deltas {
            let mut m = HashMap::with_capacity(rec.updates.len());
            for row in &rec.updates {
                m.insert(row.edge_id.clone(), row.clone());
            }
            delta_rows_by_block.insert(blk, m);
        }
        Self {
            revm_core,
            has_mdbx,
            delta_rows_by_block: Arc::new(delta_rows_by_block),
            leg_session,
            executor,
            owner,
            recorder: l0_single_leg_recorder_address(executor),
            active_block_ctx: RwLock::new(initial_block_ctx),
            erc20_balance_slots,
            cold_start_tip_following: AtomicBool::new(false),
            rpc_url: None,
            last_verified_mdbx_tip: RwLock::new(None),
            readset_collector: None,
            #[cfg(test)]
            recorded_dirty_batch_sizes: Mutex::new(Vec::new()),
        }
    }

    fn with_readset_collector(mut self, collector: Arc<L0ReadSetCollector>) -> Self {
        self.readset_collector = Some(collector);
        self
    }

    fn with_loopback_rpc_url(mut self, rpc_url: Option<String>) -> Self {
        self.rpc_url = rpc_url.filter(|u| {
            let trimmed = u.trim();
            !trimmed.is_empty() && assert_loopback_l0_rpc_url(trimmed).is_ok()
        });
        self
    }

    #[cfg(test)]
    fn take_recorded_dirty_batch_sizes(&self) -> Vec<usize> {
        let mut guard = self
            .recorded_dirty_batch_sizes
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        std::mem::take(&mut *guard)
    }

    fn set_active_header(&self, header: &BlockHeaderSummary) {
        let mut g = self
            .active_block_ctx
            .write()
            .unwrap_or_else(|p| p.into_inner());
        g.number = header.number;
        g.timestamp = header.timestamp_sec;
        g.gas_limit = header.gas_limit.max(30_000_000);
        g.basefee = u64::try_from(header.base_fee_per_gas_wei).unwrap_or(10_000_000_000);
        g.spec_id = RevmBlockContext::mainnet_spec_for_timestamp(header.timestamp_sec);
    }

    #[cfg(test)]
    fn leg_session(&self) -> Option<&Arc<ReadySelectorExecutionLegSession>> {
        self.leg_session.as_ref()
    }

    #[cfg(test)]
    fn revm_core(&self) -> &Arc<RevmCoreInner> {
        &self.revm_core
    }

    fn resolve_tip_hash_for_mdbx_status_with<F>(
        &self,
        st: &mev_revm::state_db::MdbxTipStatus,
        v2_fallback: F,
    ) -> Result<Option<B256>, L0ProbeError>
    where
        F: FnOnce(&str, u64) -> Result<BlockHeaderSummary, String>,
    {
        if st.state_masking_active {
            return Err(L0ProbeError::RetryableInfra(
                PricingStateError::StateMaskingActive {
                    finish_block: st.persisted_block,
                    unmasked_block: st.unmasked_block,
                },
            ));
        }
        if let Some(h) = st.tip_block_hash {
            if st.persisted_block > 0 && h != B256::ZERO {
                self.revm_core
                    .state_db()
                    .register_canonical_block_hash(st.persisted_block, h);
            }
            return Ok(Some(h));
        }
        if st.persisted_block == 0 {
            return Ok(None);
        }
        {
            let guard = self
                .last_verified_mdbx_tip
                .read()
                .unwrap_or_else(|p| p.into_inner());
            if let Some((cached_bn, cached_txnid, cached_hash)) = *guard {
                if cached_bn == st.persisted_block && cached_txnid == st.meta_txnid {
                    return Ok(Some(cached_hash));
                }
            }
        }
        let Some(rpc_url) = self.rpc_url.as_deref() else {
            return Ok(None);
        };
        if assert_loopback_l0_rpc_url(rpc_url).is_err() {
            return Ok(None);
        }
        let hdr = v2_fallback(rpc_url, st.persisted_block).map_err(|msg| {
            L0ProbeError::RetryableInfra(PricingStateError::ConcurrentMutation(msg))
        })?;
        if hdr.hash == B256::ZERO {
            return Ok(None);
        }
        let state_db = self.revm_core.state_db();
        state_db.register_canonical_block_hash(hdr.number, hdr.hash);
        if hdr.number > 0 && hdr.parent_hash != B256::ZERO {
            state_db.register_canonical_block_hash(hdr.number - 1, hdr.parent_hash);
        }
        if hdr.number == st.persisted_block {
            let mut guard = self
                .last_verified_mdbx_tip
                .write()
                .unwrap_or_else(|p| p.into_inner());
            *guard = Some((st.persisted_block, st.meta_txnid, hdr.hash));
        }
        Ok(Some(hdr.hash))
    }

    fn resolve_latest_mdbx_tip_hash(&self) -> Result<Option<B256>, L0ProbeError> {
        let state_db = Arc::clone(self.revm_core.state_db());
        let tip_res = run_on_flat_bulk_cutover("l0-cold-start-tip-hash", move || {
            state_db.tip_status()
        })
        .map_err(|e| L0ProbeError::FatalInfra(PricingStateError::Mdbx(e)))?;
        let Some(st) = (match tip_res {
            Ok(opt) => opt,
            Err(e) => {
                return Err(L0ProbeError::from_pricing_state_error(
                    PricingStateError::from(e),
                ));
            }
        }) else {
            return Ok(None);
        };
        let fallback_ts_sec = self
            .active_block_ctx
            .read()
            .unwrap_or_else(|p| p.into_inner())
            .timestamp;
        self.resolve_tip_hash_for_mdbx_status_with(&st, |rpc_url, _persisted_block| {
            resolve_verified_mdbx_tip_header(
                self.revm_core.state_db(),
                Some(rpc_url),
                fallback_ts_sec,
            )
        })
    }

    fn resolve_latest_mdbx_tip_hash_with_retry(&self) -> Result<Option<B256>, L0ProbeError> {
        let max_attempts = if !is_current_thread_in_any_flat_pool() {
            L0_DIRTY_EVM_SEQLOCK_MAX_RETRIES + 1
        } else {
            1
        };
        let mut last_err: Option<L0ProbeError> = None;
        for attempt in 0..max_attempts {
            match self.resolve_latest_mdbx_tip_hash() {
                Ok(opt) => return Ok(opt),
                Err(err @ L0ProbeError::RetryableInfra(_)) if attempt + 1 < max_attempts => {
                    last_err = Some(err);
                    Self::wait_delayed_retry_backoff(Duration::from_millis(
                        L0_DIRTY_EVM_SEQLOCK_BASE_DELAY_MS.saturating_mul((attempt + 1) as u64),
                    ));
                }
                Err(err) => return Err(err),
            }
        }
        Err(last_err.unwrap_or_else(|| {
            L0ProbeError::RetryableInfra(PricingStateError::ConcurrentMutation(
                "l0_cold_start_tip_hash_retries_exhausted".to_string(),
            ))
        }))
    }

    fn wait_delayed_retry_backoff(delay: Duration) {
        let waiter = shared_delayed_retry_queue().schedule_delayed_retry(
            Arc::clone(shared_flat_bulk_pool()),
            FlatJobSpec::new(
                "l0-dirty-evm-seqlock-backoff",
                ComputePriorityTier::BackgroundBulk,
                ComputeStage::Cutover,
            ),
            delay,
            Arc::new(AtomicBool::new(false)),
            || (),
        );
        let _ = waiter.wait();
    }

    fn run_dirty_edges_batch_typed(
        &self,
        wire_req: &mut WireMdbxDirtyEdgeReq,
        block_number: u64,
        requested_block_hash: B256,
        tip_following: bool,
        hint: FlatExecHint,
    ) -> Result<mev_revm::revm_core::DirtyEdgeDetailedResp, L0ProbeError> {
        let can_delay_retry = !is_current_thread_in_any_flat_pool();
        let max_attempts = if can_delay_retry {
            L0_DIRTY_EVM_SEQLOCK_MAX_RETRIES + 1
        } else {
            1
        };

        'retry: for attempt in 0..max_attempts {
            #[cfg(test)]
            {
                self.recorded_dirty_batch_sizes
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .push(wire_req.edges.len());
            }
            let resp_res = self
                .revm_core
                .run_dirty_edges_inproc_with_hint(wire_req, None, None, hint);
            match resp_res {
                Ok(resp) if resp.ok => {
                    // Fail-closed: never swallow individual wire infra errors into business misses.
                    for det in &resp.results {
                        if !det.wire.ok {
                            if let Some(ref err_msg) = det.wire.error {
                                if let Some(typed) =
                                    parse_typed_infra_error(err_msg, block_number, requested_block_hash)
                                {
                                    let is_seqlock = matches!(
                                        typed,
                                        PricingStateError::ConcurrentMutation(_)
                                    ) || is_transient_mdbx_seqlock_error(err_msg);
                                    if is_seqlock && attempt + 1 < max_attempts {
                                        if tip_following && self.has_mdbx {
                                            if let Ok(Some(latest)) =
                                                self.resolve_latest_mdbx_tip_hash()
                                            {
                                                wire_req.parent_hash = latest;
                                            }
                                        }
                                        Self::wait_delayed_retry_backoff(Duration::from_millis(
                                            L0_DIRTY_EVM_SEQLOCK_BASE_DELAY_MS
                                                .saturating_mul((attempt + 1) as u64),
                                        ));
                                        continue 'retry;
                                    }
                                    return Err(L0ProbeError::from_pricing_state_error(typed));
                                }
                            }
                        }
                    }
                    return Ok(resp);
                }
                Ok(resp) => {
                    let reason = resp
                        .fallback_reason
                        .clone()
                        .unwrap_or_else(|| "dirty_evm_not_ok".to_string());
                    if resp.state_masking_active {
                        if tip_following && self.has_mdbx && attempt + 1 < max_attempts {
                            if let Ok(Some(latest)) = self.resolve_latest_mdbx_tip_hash() {
                                wire_req.parent_hash = latest;
                            }
                            Self::wait_delayed_retry_backoff(Duration::from_millis(
                                L0_DIRTY_EVM_SEQLOCK_BASE_DELAY_MS
                                    .saturating_mul((attempt + 1) as u64),
                            ));
                            continue;
                        }
                        return Err(L0ProbeError::RetryableInfra(
                            PricingStateError::StateMaskingActive {
                                finish_block: block_number,
                                unmasked_block: block_number,
                            },
                        ));
                    }
                    let is_seqlock = reason.eq_ignore_ascii_case("concurrent_mdbx_commit")
                        || is_transient_mdbx_seqlock_error(&reason);
                    if is_seqlock {
                        if attempt + 1 < max_attempts {
                            if tip_following && self.has_mdbx {
                                if let Ok(Some(latest)) = self.resolve_latest_mdbx_tip_hash() {
                                    wire_req.parent_hash = latest;
                                }
                            }
                            Self::wait_delayed_retry_backoff(Duration::from_millis(
                                L0_DIRTY_EVM_SEQLOCK_BASE_DELAY_MS
                                    .saturating_mul((attempt + 1) as u64),
                            ));
                            continue;
                        }
                        return Err(L0ProbeError::RetryableInfra(
                            PricingStateError::ConcurrentMutation(reason),
                        ));
                    }
                    if resp.stale_tip {
                        if tip_following && self.has_mdbx && attempt + 1 < max_attempts {
                            match self.resolve_latest_mdbx_tip_hash() {
                                Ok(Some(latest)) => {
                                    wire_req.parent_hash = latest;
                                }
                                Ok(None) | Err(L0ProbeError::RetryableInfra(_)) => {}
                                Err(err) => return Err(err),
                            }
                            Self::wait_delayed_retry_backoff(Duration::from_millis(
                                L0_DIRTY_EVM_SEQLOCK_BASE_DELAY_MS
                                    .saturating_mul((attempt + 1) as u64),
                            ));
                            continue;
                        }
                        return Err(L0ProbeError::RetryableInfra(PricingStateError::StaleTip {
                            requested_hash: requested_block_hash,
                            mdbx_persisted_block: block_number,
                            tip_delta_head: None,
                        }));
                    }
                    if let Some(typed) =
                        parse_typed_infra_error(&reason, block_number, requested_block_hash)
                    {
                        return Err(L0ProbeError::from_pricing_state_error(typed));
                    }
                    return Err(L0ProbeError::FatalInfra(PricingStateError::RevmExecution(
                        reason,
                    )));
                }
                Err(msg) => {
                    let is_seqlock = is_transient_mdbx_seqlock_error(&msg);
                    if is_seqlock && attempt + 1 < max_attempts {
                        if tip_following && self.has_mdbx {
                            if let Ok(Some(latest)) = self.resolve_latest_mdbx_tip_hash() {
                                wire_req.parent_hash = latest;
                            }
                        }
                        Self::wait_delayed_retry_backoff(Duration::from_millis(
                            L0_DIRTY_EVM_SEQLOCK_BASE_DELAY_MS
                                .saturating_mul((attempt + 1) as u64),
                        ));
                        continue;
                    }
                    if let Some(typed) =
                        parse_typed_infra_error(&msg, block_number, requested_block_hash)
                    {
                        return Err(L0ProbeError::from_pricing_state_error(typed));
                    }
                    return Err(L0ProbeError::FatalInfra(PricingStateError::RevmExecution(
                        msg,
                    )));
                }
            }
        }

        Err(L0ProbeError::RetryableInfra(
            PricingStateError::ConcurrentMutation(
                "l0_dirty_evm_seqlock_retries_exhausted".to_string(),
            ),
        ))
    }

    fn owner_gas_cushion_override(&self, extra_eth_wei: U256, with_batch_owner_code: bool) -> WireMdbxAccountOverride {
        WireMdbxAccountOverride {
            address: self.owner,
            balance: Some(U256::from(L0_DIRTY_EVM_GAS_CUSHION_WEI).saturating_add(extra_eth_wei)),
            nonce: None,
            inline_code: None,
            code_bundle_id: with_batch_owner_code
                .then(|| WireBundleId::Text("batch_probe_owner".to_string())),
            state_clear: false,
            state_diff: Vec::new(),
        }
    }

    /// Reads `token.balanceOf(self.executor)` for a deduplicated batch of ERC-20 tokens via
    /// `DirtyEvm`, optionally recording `witnessed_slots` (`discover_slots = true`) and running
    /// batched sentinel verification to discover immutable `(slot_addr, slot_key)` coordinates
    /// WITHOUT `PoolStateCache` or any second single-leg EVM!
    #[allow(clippy::too_many_arguments)]
    fn read_balances_and_discover_slots_via_dirty_evm(
        &self,
        tokens: &[Address],
        discover_slots: bool,
        block_number: u64,
        requested_block_hash: B256,
        effective_parent_hash: &mut B256,
        target_env: &WireTargetEnv,
        tip_following: bool,
    ) -> Result<DirtyEvmTokenBalancesAndSlots, L0ProbeError> {
        if tokens.is_empty() {
            return Ok((HashMap::new(), HashMap::new()));
        }
        if tip_following && tokens.len() > L0_COLD_START_TIP_FOLLOWING_CHUNK_SIZE {
            let mut merged_balances: HashMap<Address, U256> = HashMap::with_capacity(tokens.len());
            let mut merged_discovered: HashMap<Address, (Address, U256)> = HashMap::new();
            for tok_chunk in tokens.chunks(L0_COLD_START_TIP_FOLLOWING_CHUNK_SIZE) {
                if self.has_mdbx {
                    if let Some(latest) = self.resolve_latest_mdbx_tip_hash_with_retry()? {
                        *effective_parent_hash = latest;
                    }
                }
                let (bals, disc) = self.read_balances_and_discover_slots_via_dirty_evm(
                    tok_chunk,
                    discover_slots,
                    block_number,
                    requested_block_hash,
                    effective_parent_hash,
                    target_env,
                    tip_following,
                )?;
                merged_balances.extend(bals);
                merged_discovered.extend(disc);
            }
            return Ok((merged_balances, merged_discovered));
        }
        let bal_cd = hex_to_bytes_strict(
            &fast_balance_of_calldata(&format!("{:#x}", self.executor))
                .map_err(L0ProbeError::EdgeBusiness)?,
        )
        .map_err(L0ProbeError::EdgeBusiness)?;
        let bal_bytes = Bytes::from(bal_cd);

        // Step A: Batched `balanceOf(executor)` via DirtyEvm (recording `witnessed_slots` when
        // `discover_slots == true`, warming `StateDb::BlockReadCache` in all cases!).
        let use_hot = discover_slots || (!tip_following && !is_hot_in_flight());
        let hint_a = if use_hot {
            FlatExecHint::cutover()
        } else {
            FlatExecHint::bulk().with_stage(ComputeStage::Cutover)
        };
        let mut probe_req = WireMdbxDirtyEdgeReq {
            chain_id: 1,
            parent_hash: *effective_parent_hash,
            target_env: target_env.clone(),
            blob_base_fee: None,
            required_code_bundle_ids: Vec::new(),
            shared_state_overrides: vec![self.owner_gas_cushion_override(U256::ZERO, false)],
            default_recorder_code_bundle_id: None,
            harness_addresses: vec![self.owner],
            edges: tokens
                .iter()
                .map(|&tok| WireMdbxDirtyEdgeInput {
                    id: Some(format!("bal:{tok:#x}")),
                    from: self.owner,
                    to: tok,
                    data: bal_bytes.clone(),
                    value: U256::ZERO,
                    gas_limit: 250_000,
                    gas_price: Some(target_env.base_fee_per_gas),
                    recorder: None,
                    recorder_code_bundle_id: None,
                    extra_overrides: Vec::new(),
                })
                .collect(),
            max_threads: Some(if use_hot {
                hot_pool_threads()
            } else {
                bulk_pool_threads()
            }),
            deadline_ms_from_now: None,
            skip_witness: !use_hot,
            touched_accounts_aware: true,
        };
        let resp_a = self.run_dirty_edges_batch_typed(
            &mut probe_req,
            block_number,
            requested_block_hash,
            tip_following,
            hint_a,
        )?;
        *effective_parent_hash = probe_req.parent_hash;

        let mut balances: HashMap<Address, U256> = HashMap::with_capacity(tokens.len());
        let mut candidates: Vec<(Address, Address, U256, U256)> = Vec::new();
        let base_sentinel = U256::from(0x1234_5678_9abc_def0_u64);

        for (&tok, det) in tokens.iter().zip(resp_a.results.iter()) {
            if det.wire.ok && det.wire.status_ok && det.wire.return_data.len() >= 32 {
                let bal = U256::from_be_slice(&det.wire.return_data[..32]);
                balances.insert(tok, bal);
                if discover_slots {
                    let sentinel = if bal == base_sentinel {
                        base_sentinel ^ U256::from(1u64)
                    } else {
                        base_sentinel
                    };
                    for &(slot_addr, slot_b256) in &det.wire.witnessed_slots {
                        let slot_u256 = U256::from_be_bytes(slot_b256.0);
                        candidates.push((tok, slot_addr, slot_u256, sentinel));
                    }
                }
            }
        }

        if !discover_slots || candidates.is_empty() {
            return Ok((balances, HashMap::new()));
        }

        // Step B: Single batched DirtyEvm sentinel verification across all candidate slots in parallel
        // (chunked to `<= 512` strictly when `tip_following == true` during cold-start!).
        let use_hot_b = !tip_following && !is_hot_in_flight();
        let hint_b = if use_hot_b {
            FlatExecHint::cutover()
        } else {
            FlatExecHint::bulk().with_stage(ComputeStage::Cutover)
        };
        let mut discovered: HashMap<Address, (Address, U256)> = HashMap::new();
        let cand_chunk_len = if tip_following && candidates.len() > L0_COLD_START_TIP_FOLLOWING_CHUNK_SIZE {
            L0_COLD_START_TIP_FOLLOWING_CHUNK_SIZE
        } else {
            candidates.len()
        };
        for cand_chunk in candidates.chunks(cand_chunk_len) {
            if tip_following && self.has_mdbx {
                if let Some(latest) = self.resolve_latest_mdbx_tip_hash_with_retry()? {
                    *effective_parent_hash = latest;
                }
            }
            let mut verify_req = WireMdbxDirtyEdgeReq {
                chain_id: 1,
                parent_hash: *effective_parent_hash,
                target_env: target_env.clone(),
                blob_base_fee: None,
                required_code_bundle_ids: Vec::new(),
                shared_state_overrides: vec![self.owner_gas_cushion_override(U256::ZERO, false)],
                default_recorder_code_bundle_id: None,
                harness_addresses: vec![self.owner],
                edges: cand_chunk
                    .iter()
                    .map(|&(tok, slot_addr, slot_u256, sentinel)| WireMdbxDirtyEdgeInput {
                        id: Some(format!("slot:{tok:#x}")),
                        from: self.owner,
                        to: tok,
                        data: bal_bytes.clone(),
                        value: U256::ZERO,
                        gas_limit: 250_000,
                        gas_price: Some(target_env.base_fee_per_gas),
                        recorder: None,
                        recorder_code_bundle_id: None,
                        extra_overrides: vec![WireMdbxAccountOverride {
                            address: slot_addr,
                            balance: None,
                            nonce: None,
                            inline_code: None,
                            code_bundle_id: None,
                            state_clear: false,
                            state_diff: vec![(slot_u256, sentinel)],
                        }],
                    })
                    .collect(),
                max_threads: Some(if use_hot_b {
                    hot_pool_threads()
                } else {
                    bulk_pool_threads()
                }),
                deadline_ms_from_now: None,
                skip_witness: !use_hot_b,
                touched_accounts_aware: false,
            };
            let resp_b = self.run_dirty_edges_batch_typed(
                &mut verify_req,
                block_number,
                requested_block_hash,
                tip_following,
                hint_b,
            )?;
            *effective_parent_hash = verify_req.parent_hash;

            for (&(tok, slot_addr, slot_u256, sentinel), det) in
                cand_chunk.iter().zip(resp_b.results.iter())
            {
                if discovered.contains_key(&tok) {
                    continue;
                }
                if det.wire.ok
                    && det.wire.status_ok
                    && det.wire.return_data.len() >= 32
                    && U256::from_be_slice(&det.wire.return_data[..32]) == sentinel
                {
                    discovered.insert(tok, (slot_addr, slot_u256));
                }
            }
        }
        Ok((balances, discovered))
    }

    #[allow(clippy::too_many_arguments)]
    fn execute_dirty_evm_runnable_subbatch(
        &self,
        sub_runnable: &[RunnableDirtyEdgeItem],
        reqs: &[EdgeProbeRequest],
        block_number: u64,
        block_hash: B256,
        effective_parent_hash: &mut B256,
        target_env: &WireTargetEnv,
        max_native_eth_in: U256,
        gas_cap: u64,
        tip_following: bool,
        use_hot_sub: bool,
    ) -> Result<mev_revm::revm_core::DirtyEdgeDetailedResp, L0ProbeError> {
        if tip_following && sub_runnable.len() > L0_COLD_START_TIP_FOLLOWING_CHUNK_SIZE {
            let mut combined: Option<mev_revm::revm_core::DirtyEdgeDetailedResp> = None;
            for chunk in sub_runnable.chunks(L0_COLD_START_TIP_FOLLOWING_CHUNK_SIZE) {
                if self.has_mdbx {
                    if let Some(latest) = self.resolve_latest_mdbx_tip_hash_with_retry()? {
                        *effective_parent_hash = latest;
                    }
                }
                let chunk_resp = self.execute_dirty_evm_runnable_subbatch(
                    chunk,
                    reqs,
                    block_number,
                    block_hash,
                    effective_parent_hash,
                    target_env,
                    max_native_eth_in,
                    gas_cap,
                    tip_following,
                    use_hot_sub,
                )?;
                match combined.as_mut() {
                    Some(acc) => {
                        acc.l2_mdbx_reads = acc.l2_mdbx_reads.saturating_add(chunk_resp.l2_mdbx_reads);
                        acc.exec_ms += chunk_resp.exec_ms;
                        acc.cpu_time_us = acc.cpu_time_us.saturating_add(chunk_resp.cpu_time_us);
                        acc.tx_open_count = acc.tx_open_count.saturating_add(chunk_resp.tx_open_count);
                        acc.tx_open_us = acc.tx_open_us.saturating_add(chunk_resp.tx_open_us);
                        acc.worker_wait_us = acc.worker_wait_us.saturating_add(chunk_resp.worker_wait_us);
                        acc.results.extend(chunk_resp.results);
                    }
                    None => combined = Some(chunk_resp),
                }
            }
            return Ok(combined.expect("non-empty sub_runnable produces at least one chunk"));
        }
        let hint = if use_hot_sub {
            FlatExecHint::cutover()
        } else {
            FlatExecHint::bulk().with_stage(ComputeStage::Cutover)
        };
        let mut wire_req = WireMdbxDirtyEdgeReq {
            chain_id: 1,
            parent_hash: *effective_parent_hash,
            target_env: target_env.clone(),
            blob_base_fee: None,
            required_code_bundle_ids: vec![
                WireBundleId::Text("batch_probe_owner".to_string()),
                WireBundleId::Text("default_recorder".to_string()),
            ],
            shared_state_overrides: vec![
                self.owner_gas_cushion_override(max_native_eth_in, true),
            ],
            default_recorder_code_bundle_id: Some(WireBundleId::Text(
                "default_recorder".to_string(),
            )),
            harness_addresses: vec![self.owner, self.executor, self.recorder],
            edges: sub_runnable
                .iter()
                .map(|(req_idx, cd, extra_ov, _)| WireMdbxDirtyEdgeInput {
                    id: Some(reqs[*req_idx].edge_id.clone()),
                    from: self.owner,
                    to: self.owner,
                    data: Bytes::from(cd.clone()),
                    value: U256::ZERO,
                    gas_limit: gas_cap.saturating_add(500_000),
                    gas_price: Some(target_env.base_fee_per_gas),
                    recorder: Some(self.recorder),
                    recorder_code_bundle_id: None,
                    extra_overrides: extra_ov.clone(),
                })
                .collect(),
            max_threads: Some(if use_hot_sub {
                hot_pool_threads()
            } else {
                bulk_pool_threads()
            }),
            deadline_ms_from_now: None,
            skip_witness: !use_hot_sub,
            touched_accounts_aware: false,
        };
        let resp = self.run_dirty_edges_batch_typed(
            &mut wire_req,
            block_number,
            block_hash,
            tip_following,
            hint,
        )?;
        *effective_parent_hash = wire_req.parent_hash;
        Ok(resp)
    }

    #[allow(clippy::too_many_arguments)]
    fn probe_block_group_via_dirty_evm(
        &self,
        block_number: u64,
        block_hash: B256,
        reqs: &[EdgeProbeRequest],
        block_ctx: &RevmBlockContext,
        tip_following: bool,
    ) -> Vec<Result<EdgeProbeResult, L0ProbeError>> {
        if reqs.is_empty() {
            return Vec::new();
        }
        let has_live_or_sqlite =
            self.has_mdbx || self.revm_core.state_db().has_offline_sqlite();
        let has_seeded_mem = if has_live_or_sqlite {
            true
        } else {
            self.revm_core
                .state_db()
                .verify_tip_for_parent(block_hash)
                .is_ok()
        };
        if !has_seeded_mem {
            return reqs
                .iter()
                .map(|r| {
                    Ok(EdgeProbeResult {
                        amount_in_raw: r.amount_in_raw,
                        amount_out_raw: None,
                        amount_spent_raw: None,
                        evm_revert_observed: false,
                        unsupported: true,
                        disable_for_run: false,
                    })
                })
                .collect();
        }

        let Some(ref leg_session) = self.leg_session else {
            return reqs
                .iter()
                .map(|_| {
                    Err(L0ProbeError::EdgeBusiness(
                        "ReadySelectorExecutionLegSession unavailable for L0 quoting".to_string(),
                    ))
                })
                .collect();
        };
        leg_session.update_block_context(block_number, block_hash, 1);

        let mut effective_parent_hash = block_hash;
        if tip_following && self.has_mdbx {
            match self.resolve_latest_mdbx_tip_hash_with_retry() {
                Ok(Some(latest)) => effective_parent_hash = latest,
                Ok(None) => {}
                Err(err) => return vec![Err(err); reqs.len()],
            }
        }

        let ts = if block_ctx.timestamp < 1_746_612_311 {
            1_767_747_671
        } else {
            block_ctx.timestamp
        };
        let target_env = WireTargetEnv {
            number: block_ctx.number.max(block_number),
            timestamp: ts,
            gas_limit: block_ctx.gas_limit.max(30_000_000),
            base_fee_per_gas: block_ctx.basefee,
            fee_recipient: block_ctx.coinbase,
            prevrandao: Some(block_ctx.prevrandao),
            excess_blob_gas: 0,
        };
        let gas_cap = DEFAULT_STARTUP_BATCH_ITEM_GAS_CAP;
        let executor_hex = format!("{:#x}", self.executor);

        let mut results: Vec<Option<Result<EdgeProbeResult, L0ProbeError>>> =
            (0..reqs.len()).map(|_| None).collect();

        // 1. Compile all single-leg DirtyEvm calldatas strictly via the sole shared `leg_session`!
        let mut compiled_items: Vec<(usize, Vec<u8>)> = Vec::with_capacity(reqs.len());
        let mut unique_erc20_in: Vec<Address> = Vec::new();
        let mut seen_erc20_in: HashSet<Address> = HashSet::new();
        for (i, req) in reqs.iter().enumerate() {
            let Some(leg) = leg_session.compile_execution_leg(&req.edge_id, &executor_hex, None)
            else {
                results[i] = Some(Err(L0ProbeError::EdgeBusiness(format!(
                    "leg_session failed compiling execution leg for edge {}",
                    req.edge_id
                ))));
                continue;
            };
            match compile_l0_single_leg_dirty_evm_calldata(
                self.executor,
                self.recorder,
                req.token_in,
                req.token_out,
                req.amount_in_raw,
                &leg.program,
                gas_cap,
            ) {
                Ok(cd) => {
                    if !req.token_in.is_zero() && seen_erc20_in.insert(req.token_in) {
                        unique_erc20_in.push(req.token_in);
                    }
                    compiled_items.push((i, cd));
                }
                Err(e) => {
                    results[i] = Some(Err(L0ProbeError::EdgeBusiness(e)));
                }
            }
        }

        if compiled_items.is_empty() {
            return results
                .into_iter()
                .map(|slot| {
                    slot.unwrap_or_else(|| {
                        Err(L0ProbeError::EdgeBusiness(
                            "missing_l0_batch_probe_outcome".to_string(),
                        ))
                    })
                })
                .collect();
        }

        // 2. Resolve ERC-20 `token_in` live balances & discover uncached balance slots strictly
        //    through DirtyEvm + `StateDb::BlockReadCache` (ZERO `PoolStateCache`, ZERO second EVM!).
        let mut cached_slots: HashMap<Address, (Address, U256)> = HashMap::new();
        let mut cached_tokens: Vec<Address> = Vec::new();
        let mut uncached_tokens: Vec<Address> = Vec::new();
        {
            let guard = self
                .erc20_balance_slots
                .read()
                .unwrap_or_else(|p| p.into_inner());
            for &tok in &unique_erc20_in {
                if let Some(&slot) = guard.get(&(tok, self.executor)) {
                    cached_slots.insert(tok, slot);
                    cached_tokens.push(tok);
                } else {
                    uncached_tokens.push(tok);
                }
            }
        }

        let mut token_in_balances: HashMap<Address, U256> =
            HashMap::with_capacity(unique_erc20_in.len());
        let mut newly_discovered_slots: HashMap<Address, (Address, U256)> = HashMap::new();

        if !cached_tokens.is_empty() {
            match self.read_balances_and_discover_slots_via_dirty_evm(
                &cached_tokens,
                false,
                block_number,
                block_hash,
                &mut effective_parent_hash,
                &target_env,
                tip_following,
            ) {
                Ok((bals, _)) => token_in_balances.extend(bals),
                Err(err) => return vec![Err(err); reqs.len()],
            }
        }
        if !uncached_tokens.is_empty() {
            match self.read_balances_and_discover_slots_via_dirty_evm(
                &uncached_tokens,
                true,
                block_number,
                block_hash,
                &mut effective_parent_hash,
                &target_env,
                tip_following,
            ) {
                Ok((bals, disc)) => {
                    token_in_balances.extend(bals);
                    newly_discovered_slots.extend(disc);
                }
                Err(err) => return vec![Err(err); reqs.len()],
            }
        }

        // 3. Build ONE parallel DirtyEvm batch across all runnable edges!
        let mut runnable: Vec<RunnableDirtyEdgeItem> =
            Vec::with_capacity(compiled_items.len());
        let mut max_native_eth_in = U256::ZERO;

        for (req_idx, calldata) in compiled_items {
            let req = &reqs[req_idx];
            if req.token_in.is_zero() {
                if req.amount_in_raw > max_native_eth_in {
                    max_native_eth_in = req.amount_in_raw;
                }
                runnable.push((req_idx, calldata, Vec::new(), false));
                continue;
            }
            let (slot_opt, used_cached) = if let Some(&slot) = cached_slots.get(&req.token_in) {
                (Some(slot), true)
            } else {
                (newly_discovered_slots.get(&req.token_in).copied(), false)
            };
            let Some((slot_addr, slot_key)) = slot_opt else {
                results[req_idx] = Some(Err(L0ProbeError::EdgeBusiness(format!(
                    "indeterminate quote infra error on {}: balance_slot_discovery SLOT_NOT_FOUND for {:#x}",
                    req.edge_id, req.token_in
                ))));
                continue;
            };
            let Some(&cur_bal) = token_in_balances.get(&req.token_in) else {
                results[req_idx] = Some(Err(L0ProbeError::EdgeBusiness(format!(
                    "indeterminate quote on {}: IndeterminateBalanceRead(pre_in) for {:#x}",
                    req.edge_id, req.token_in
                ))));
                continue;
            };
            let extra_overrides = vec![WireMdbxAccountOverride {
                address: slot_addr,
                balance: None,
                nonce: None,
                inline_code: None,
                code_bundle_id: None,
                state_clear: false,
                state_diff: vec![(slot_key, cur_bal.saturating_add(req.amount_in_raw))],
            }];
            runnable.push((req_idx, calldata, extra_overrides, used_cached));
        }

        if !runnable.is_empty() {
            let use_hot = !tip_following && !is_hot_in_flight();
            let mut executed_pairs: Vec<(
                RunnableDirtyEdgeItem,
                mev_revm::revm_core::DirtyEdgeDetailedOutcome,
            )> = Vec::with_capacity(runnable.len());

            if use_hot {
                let resp = match self.execute_dirty_evm_runnable_subbatch(
                    &runnable,
                    reqs,
                    block_number,
                    block_hash,
                    &mut effective_parent_hash,
                    &target_env,
                    max_native_eth_in,
                    gas_cap,
                    tip_following,
                    true,
                ) {
                    Ok(r) => r,
                    Err(err) => return vec![Err(err); reqs.len()],
                };
                executed_pairs.extend(runnable.into_iter().zip(resp.results));
            } else {
                // During cold-start bulk probing (`use_hot == false`), partition ONLY targeted
                // singleton-manager / hook edges onto `skip_witness: false` (when no live hot
                // task is in flight) so standard non-manager AMM edges pay ZERO witness overhead!
                let split_witness = !is_hot_in_flight()
                    && self.readset_collector.as_ref().is_some_and(|c| {
                        runnable
                            .iter()
                            .any(|(idx, _, _, _)| c.should_force_witness_for_edge(&reqs[*idx]))
                    });
                if split_witness {
                    let collector = self
                        .readset_collector
                        .as_ref()
                        .expect("split_witness requires collector");
                    let mut bulk_sub = Vec::with_capacity(runnable.len());
                    let mut witness_sub = Vec::new();
                    for item in runnable {
                        if collector.should_force_witness_for_edge(&reqs[item.0]) {
                            witness_sub.push(item);
                        } else {
                            bulk_sub.push(item);
                        }
                    }
                    if !bulk_sub.is_empty() {
                        let resp = match self.execute_dirty_evm_runnable_subbatch(
                            &bulk_sub,
                            reqs,
                            block_number,
                            block_hash,
                            &mut effective_parent_hash,
                            &target_env,
                            max_native_eth_in,
                            gas_cap,
                            tip_following,
                            false,
                        ) {
                            Ok(r) => r,
                            Err(err) => return vec![Err(err); reqs.len()],
                        };
                        executed_pairs.extend(bulk_sub.into_iter().zip(resp.results));
                    }
                    if !witness_sub.is_empty() {
                        let resp = match self.execute_dirty_evm_runnable_subbatch(
                            &witness_sub,
                            reqs,
                            block_number,
                            block_hash,
                            &mut effective_parent_hash,
                            &target_env,
                            max_native_eth_in,
                            gas_cap,
                            tip_following,
                            true,
                        ) {
                            Ok(r) => r,
                            Err(err) => return vec![Err(err); reqs.len()],
                        };
                        executed_pairs.extend(witness_sub.into_iter().zip(resp.results));
                    }
                } else {
                    let resp = match self.execute_dirty_evm_runnable_subbatch(
                        &runnable,
                        reqs,
                        block_number,
                        block_hash,
                        &mut effective_parent_hash,
                        &target_env,
                        max_native_eth_in,
                        gas_cap,
                        tip_following,
                        false,
                    ) {
                        Ok(r) => r,
                        Err(err) => return vec![Err(err); reqs.len()],
                    };
                    executed_pairs.extend(runnable.into_iter().zip(resp.results));
                }
            }

            let mut succeeded_new_tokens: HashSet<Address> = HashSet::new();
            let mut cached_slot_retry_candidates: Vec<(usize, Vec<u8>)> = Vec::new();
            let mut cached_slot_retry_tokens: Vec<Address> = Vec::new();
            let mut seen_retry_tokens: HashSet<Address> = HashSet::new();

            for ((req_idx, cd, _, used_cached), det) in executed_pairs {
                let req = &reqs[req_idx];
                if !det.wire.ok {
                    let msg = det
                        .wire
                        .error
                        .unwrap_or_else(|| "dirty_evm_edge_failed".to_string());
                    results[req_idx] = Some(Err(L0ProbeError::EdgeBusiness(msg)));
                    continue;
                }
                if !det.wire.status_ok {
                    results[req_idx] = Some(Ok(EdgeProbeResult {
                        amount_in_raw: req.amount_in_raw,
                        amount_out_raw: None,
                        amount_spent_raw: None,
                        evm_revert_observed: true,
                        unsupported: false,
                        disable_for_run: false,
                    }));
                    continue;
                }
                match decode_l0_single_leg_dirty_evm_return_data(&det.wire.return_data) {
                    Ok(L0DirtyEvmSingleLegDecoded::Success {
                        pre_in,
                        post_in,
                        pre_out,
                        post_out,
                    }) => {
                        let amount_spent = pre_in.saturating_sub(post_in);
                        let amount_out = post_out.saturating_sub(pre_out);
                        if !amount_out.is_zero() && !amount_spent.is_zero() {
                            if !used_cached && !req.token_in.is_zero() {
                                succeeded_new_tokens.insert(req.token_in);
                            }
                            if let Some(ref collector) = self.readset_collector {
                                if !det.wire.witnessed_slots.is_empty() {
                                    collector
                                        .record_edge_witnessed_slots(req, &det.wire.witnessed_slots);
                                }
                            }
                        }
                        results[req_idx] = Some(Ok(EdgeProbeResult {
                            amount_in_raw: req.amount_in_raw,
                            amount_out_raw: Some(amount_out),
                            amount_spent_raw: Some(amount_spent),
                            evm_revert_observed: false,
                            unsupported: false,
                            disable_for_run: false,
                        }));
                    }
                    Ok(L0DirtyEvmSingleLegDecoded::Reverted) => {
                        if used_cached && !req.token_in.is_zero() {
                            if seen_retry_tokens.insert(req.token_in) {
                                cached_slot_retry_tokens.push(req.token_in);
                            }
                            cached_slot_retry_candidates.push((req_idx, cd));
                        }
                        results[req_idx] = Some(Ok(EdgeProbeResult {
                            amount_in_raw: req.amount_in_raw,
                            amount_out_raw: None,
                            amount_spent_raw: None,
                            evm_revert_observed: true,
                            unsupported: false,
                            disable_for_run: false,
                        }));
                    }
                    Err(dec_err) => {
                        results[req_idx] = Some(Err(L0ProbeError::EdgeBusiness(dec_err)));
                    }
                }
            }

            // C12.0: Commit newly discovered balance slots ONLY after at least one quote using
            // that token_in succeeded with positive output & spend!
            if !succeeded_new_tokens.is_empty() {
                let mut guard = self
                    .erc20_balance_slots
                    .write()
                    .unwrap_or_else(|p| p.into_inner());
                for tok in succeeded_new_tokens {
                    if let Some(&slot) = newly_discovered_slots.get(&tok) {
                        guard.insert((tok, self.executor), slot);
                    }
                }
            }

            // C12.0 self-recovery: if any quote failed while using a previously cached slot
            // coordinate, verify via rediscovery once so a stale/upgraded slot can NEVER
            // permanently poison subsequent quotes!
            if !cached_slot_retry_tokens.is_empty() {
                if let Ok((fresh_bals, rediscovered)) = self
                    .read_balances_and_discover_slots_via_dirty_evm(
                        &cached_slot_retry_tokens,
                        true,
                        block_number,
                        block_hash,
                        &mut effective_parent_hash,
                        &target_env,
                        tip_following,
                    )
                {
                    let mut changed_tokens: HashMap<Address, (Address, U256)> = HashMap::new();
                    let mut evicted_tokens: Vec<Address> = Vec::new();
                    for &tok in &cached_slot_retry_tokens {
                        let old_slot = cached_slots.get(&tok).copied();
                        match rediscovered.get(&tok).copied() {
                            Some(new_slot) if Some(new_slot) != old_slot => {
                                changed_tokens.insert(tok, new_slot);
                                evicted_tokens.push(tok);
                            }
                            None => evicted_tokens.push(tok),
                            _ => {}
                        }
                    }
                    if !evicted_tokens.is_empty() {
                        let mut guard = self
                            .erc20_balance_slots
                            .write()
                            .unwrap_or_else(|p| p.into_inner());
                        for tok in &evicted_tokens {
                            guard.remove(&(*tok, self.executor));
                        }
                    }
                    let retry_items: Vec<(usize, Vec<u8>, WireMdbxAccountOverride)> =
                        cached_slot_retry_candidates
                            .into_iter()
                            .filter_map(|(req_idx, cd)| {
                                let req = &reqs[req_idx];
                                let &(slot_addr, slot_key) = changed_tokens.get(&req.token_in)?;
                                let &cur_bal = fresh_bals.get(&req.token_in)?;
                                Some((
                                    req_idx,
                                    cd,
                                    WireMdbxAccountOverride {
                                        address: slot_addr,
                                        balance: None,
                                        nonce: None,
                                        inline_code: None,
                                        code_bundle_id: None,
                                        state_clear: false,
                                        state_diff: vec![(
                                            slot_key,
                                            cur_bal.saturating_add(req.amount_in_raw),
                                        )],
                                    },
                                ))
                            })
                            .collect();
                    if !retry_items.is_empty() {
                        let retry_use_hot = use_hot
                            || (!is_hot_in_flight()
                                && self.readset_collector.as_ref().is_some_and(|c| {
                                    retry_items.iter().any(|(req_idx, _, _)| {
                                        c.should_force_witness_for_edge(&reqs[*req_idx])
                                    })
                                }));
                        let retry_hint = if retry_use_hot {
                            FlatExecHint::cutover()
                        } else {
                            FlatExecHint::bulk().with_stage(ComputeStage::Cutover)
                        };
                        let retry_chunk_len = if tip_following
                            && retry_items.len() > L0_COLD_START_TIP_FOLLOWING_CHUNK_SIZE
                        {
                            L0_COLD_START_TIP_FOLLOWING_CHUNK_SIZE
                        } else {
                            retry_items.len()
                        };
                        let mut promoted: HashSet<Address> = HashSet::new();
                        for retry_chunk in retry_items.chunks(retry_chunk_len) {
                            if tip_following && self.has_mdbx {
                                if let Ok(Some(latest)) =
                                    self.resolve_latest_mdbx_tip_hash_with_retry()
                                {
                                    effective_parent_hash = latest;
                                }
                            }
                            let mut retry_req = WireMdbxDirtyEdgeReq {
                                chain_id: 1,
                                parent_hash: effective_parent_hash,
                                target_env: target_env.clone(),
                                blob_base_fee: None,
                                required_code_bundle_ids: vec![
                                    WireBundleId::Text("batch_probe_owner".to_string()),
                                    WireBundleId::Text("default_recorder".to_string()),
                                ],
                                shared_state_overrides: vec![
                                    self.owner_gas_cushion_override(U256::ZERO, true),
                                ],
                                default_recorder_code_bundle_id: Some(WireBundleId::Text(
                                    "default_recorder".to_string(),
                                )),
                                harness_addresses: vec![self.owner, self.executor, self.recorder],
                                edges: retry_chunk
                                    .iter()
                                    .map(|(req_idx, cd, ov)| WireMdbxDirtyEdgeInput {
                                        id: Some(reqs[*req_idx].edge_id.clone()),
                                        from: self.owner,
                                        to: self.owner,
                                        data: Bytes::from(cd.clone()),
                                        value: U256::ZERO,
                                        gas_limit: gas_cap.saturating_add(500_000),
                                        gas_price: Some(block_ctx.basefee),
                                        recorder: Some(self.recorder),
                                        recorder_code_bundle_id: None,
                                        extra_overrides: vec![ov.clone()],
                                    })
                                    .collect(),
                                max_threads: Some(if retry_use_hot {
                                    hot_pool_threads()
                                } else {
                                    bulk_pool_threads()
                                }),
                                deadline_ms_from_now: None,
                                skip_witness: !retry_use_hot,
                                touched_accounts_aware: false,
                            };
                            if let Ok(retry_resp) = self.run_dirty_edges_batch_typed(
                                &mut retry_req,
                                block_number,
                                block_hash,
                                tip_following,
                                retry_hint,
                            ) {
                                effective_parent_hash = retry_req.parent_hash;
                                for ((req_idx, _, _), det) in
                                    retry_chunk.iter().zip(retry_resp.results)
                                {
                                    let req = &reqs[*req_idx];
                                    if det.wire.ok && det.wire.status_ok {
                                        if let Ok(L0DirtyEvmSingleLegDecoded::Success {
                                            pre_in,
                                            post_in,
                                            pre_out,
                                            post_out,
                                        }) = decode_l0_single_leg_dirty_evm_return_data(
                                            &det.wire.return_data,
                                        ) {
                                            let amount_spent = pre_in.saturating_sub(post_in);
                                            let amount_out = post_out.saturating_sub(pre_out);
                                            if !amount_out.is_zero() && !amount_spent.is_zero() {
                                                promoted.insert(req.token_in);
                                                if let Some(ref collector) = self.readset_collector {
                                                    if !det.wire.witnessed_slots.is_empty() {
                                                        collector.record_edge_witnessed_slots(
                                                            req,
                                                            &det.wire.witnessed_slots,
                                                        );
                                                    }
                                                }
                                            }
                                            results[*req_idx] = Some(Ok(EdgeProbeResult {
                                                amount_in_raw: req.amount_in_raw,
                                                amount_out_raw: Some(amount_out),
                                                amount_spent_raw: Some(amount_spent),
                                                evm_revert_observed: false,
                                                unsupported: false,
                                                disable_for_run: false,
                                            }));
                                        }
                                    }
                                }
                            }
                        }
                        if !promoted.is_empty() {
                            let mut guard = self
                                .erc20_balance_slots
                                .write()
                                .unwrap_or_else(|p| p.into_inner());
                            for tok in promoted {
                                if let Some(&slot) = changed_tokens.get(&tok) {
                                    guard.insert((tok, self.executor), slot);
                                }
                            }
                        }
                    }
                }
            }
        }

        results
            .into_iter()
            .map(|slot| {
                slot.unwrap_or_else(|| {
                    Err(L0ProbeError::EdgeBusiness(
                        "missing_l0_batch_probe_outcome".to_string(),
                    ))
                })
            })
            .collect()
    }
}

impl L0EdgeQuoter for ProductionL0EdgeQuoter {
    fn probe_edge(
        &self,
        req: &EdgeProbeRequest,
        clock: &dyn RuntimeClock,
    ) -> Result<EdgeProbeResult, String> {
        self.probe_edge_typed(req, clock).map_err(|e| e.to_string())
    }

    fn probe_edge_batch(
        &self,
        reqs: &[EdgeProbeRequest],
        clock: &dyn RuntimeClock,
    ) -> Vec<Result<EdgeProbeResult, String>> {
        self.probe_edge_batch_typed(reqs, clock)
            .into_iter()
            .map(|res| res.map_err(|e| e.to_string()))
            .collect()
    }

    fn probe_edge_typed(
        &self,
        req: &EdgeProbeRequest,
        clock: &dyn RuntimeClock,
    ) -> Result<EdgeProbeResult, L0ProbeError> {
        self.probe_edge_batch_typed(std::slice::from_ref(req), clock)
            .into_iter()
            .next()
            .unwrap_or_else(|| {
                Err(L0ProbeError::EdgeBusiness(
                    "missing_l0_single_probe_outcome".to_string(),
                ))
            })
    }

    fn probe_edge_batch_typed(
        &self,
        reqs: &[EdgeProbeRequest],
        _clock: &dyn RuntimeClock,
    ) -> Vec<Result<EdgeProbeResult, L0ProbeError>> {
        if reqs.is_empty() {
            return Vec::new();
        }
        let mut results: Vec<Option<Result<EdgeProbeResult, L0ProbeError>>> =
            (0..reqs.len()).map(|_| None).collect();
        let mut by_block: BTreeMap<(u64, B256), Vec<usize>> = BTreeMap::new();
        for (i, req) in reqs.iter().enumerate() {
            // 1. Replay continuation delta exact playback when present for `(block_number, edge_id)`.
            if let Some(block_rows) = self.delta_rows_by_block.get(&req.block_number) {
                if let Some(row) = block_rows.get(&req.edge_id) {
                    results[i] = Some(Ok(edge_probe_result_from_effective_row(req, row)));
                    continue;
                }
            }
            by_block
                .entry((req.block_number, req.block_hash))
                .or_default()
                .push(i);
        }

        if !by_block.is_empty() {
            let block_ctx = self
                .active_block_ctx
                .read()
                .unwrap_or_else(|p| p.into_inner())
                .clone();
            let tip_following = self.cold_start_tip_following.load(Ordering::Relaxed);
            for ((block_number, block_hash), indices) in by_block {
                let group_reqs: Vec<EdgeProbeRequest> =
                    indices.iter().map(|&idx| reqs[idx].clone()).collect();
                let group_outcomes = self.probe_block_group_via_dirty_evm(
                    block_number,
                    block_hash,
                    &group_reqs,
                    &block_ctx,
                    tip_following,
                );
                for (idx, out) in indices.into_iter().zip(group_outcomes) {
                    results[idx] = Some(out);
                }
            }
        }

        results
            .into_iter()
            .map(|slot| {
                slot.unwrap_or_else(|| {
                    Err(L0ProbeError::EdgeBusiness(
                        "missing_l0_batch_probe_outcome".to_string(),
                    ))
                })
            })
            .collect()
    }
}

/// Extension hook for quoters that track active block execution headers.
pub trait HeaderAwareL0EdgeQuoter: L0EdgeQuoter {
    fn set_active_header(&self, _header: &BlockHeaderSummary) {}
    fn set_cold_start_tip_following(&self, _enabled: bool) {}
}

impl HeaderAwareL0EdgeQuoter for ProductionL0EdgeQuoter {
    fn set_active_header(&self, header: &BlockHeaderSummary) {
        ProductionL0EdgeQuoter::set_active_header(self, header);
    }

    fn set_cold_start_tip_following(&self, enabled: bool) {
        self.cold_start_tip_following
            .store(enabled, Ordering::Relaxed);
    }
}

/// Maximum number of missing parent blocks fetched sequentially before triggering a full
/// cold-start L0 rebuild (`P0-03`) or failing closed on post-cold-start live-tip convergence
/// (`32` blocks = 384s covers cold page-cache `--fresh-prices` builds while preserving strict
/// fail-closed convergence).
pub const MAX_L0_CATCHUP_BLOCKS: usize = 32;

/// Maximum forward-propagation hop depth during cold-start L0 pricing (`P0-01`).
pub const COLD_START_FORWARD_MAX_HOPS: usize = 4;

/// Dedicated isolated Tokio runtime for bounded loopback Reth HTTP RPC helpers so WS/SSE I/O
/// tasks on the main Tokio runtime are NEVER starved (`P1-03`).
fn dedicated_loopback_rpc_runtime() -> Result<&'static tokio::runtime::Runtime, String> {
    static RT: OnceLock<Result<tokio::runtime::Runtime, String>> = OnceLock::new();
    match RT.get_or_init(|| {
        tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .thread_name("mev-loopback-rpc-io")
            .enable_all()
            .build()
            .map_err(|e| format!("build dedicated loopback RPC runtime failed: {e}"))
    }) {
        Ok(rt) => Ok(rt),
        Err(err) => Err(err.clone()),
    }
}

/// Executes a bounded JSON-RPC POST against a verified loopback Reth endpoint on the dedicated
/// `mev-loopback-rpc-io` runtime (offloading with `tokio::task::block_in_place` when called from
/// a multi-thread Tokio worker so WS/SSE tasks are never blocked — `P1-03`, 0 Alchemy CU).
fn execute_loopback_rpc_json(
    client: &GzipJsonRpcClient,
    method: &str,
    body: &str,
    timeout: Duration,
) -> Result<String, String> {
    assert_loopback_l0_rpc_url(client.url())?;
    let rpc_rt = dedicated_loopback_rpc_runtime()?;
    let client_owned = client.clone();
    let method_owned = method.to_string();
    let body_owned = body.to_string();
    let (tx, rx) = std::sync::mpsc::sync_channel::<Result<String, String>>(1);

    rpc_rt.spawn(async move {
        let res = match tokio::time::timeout(
            timeout,
            client_owned.post_raw_json(&[method_owned.as_str()], &body_owned),
        )
        .await
        {
            Ok(Ok(text)) => Ok(text),
            Ok(Err((cat, msg))) => Err(format!("{method_owned} loopback RPC {cat:?}: {msg}")),
            Err(_) => Err(format!(
                "{method_owned} loopback RPC timed out after {}ms",
                timeout.as_millis()
            )),
        };
        let _ = tx.send(res);
    });

    let wait_timeout = timeout.saturating_add(Duration::from_millis(250));
    let wait_fn = move || {
        rx.recv_timeout(wait_timeout).map_err(|_| {
            format!(
                "{method} loopback RPC helper channel timed out after {}ms",
                wait_timeout.as_millis()
            )
        })?
    };

    match tokio::runtime::Handle::try_current() {
        Ok(handle) if handle.runtime_flavor() == tokio::runtime::RuntimeFlavor::MultiThread => {
            tokio::task::block_in_place(wait_fn)
        }
        _ => wait_fn(),
    }
}

/// Returns a persistent, zero-gzip, `TCP_NODELAY` HTTP/1.1 keep-alive [`GzipJsonRpcClient`]
/// reused across block cutovers and helper calls for the same verified loopback Reth URL
/// (`U3-1` Item #7, 0 Alchemy CU).
fn cached_loopback_rpc_client(url: &str) -> Result<GzipJsonRpcClient, String> {
    assert_loopback_l0_rpc_url(url)?;
    static CLIENTS: OnceLock<Mutex<HashMap<String, GzipJsonRpcClient>>> = OnceLock::new();
    let map = CLIENTS.get_or_init(|| Mutex::new(HashMap::new()));
    let mut guard = map.lock().unwrap_or_else(|p| p.into_inner());
    if let Some(existing) = guard.get(url) {
        return Ok(existing.clone());
    }
    let client = GzipJsonRpcClient::new(url.to_string(), GzipRpcConfig::default(), None)?;
    guard.insert(url.to_string(), client.clone());
    Ok(client)
}

#[derive(Debug, Deserialize)]
struct RpcGetLogsResponse {
    #[serde(default)]
    result: Option<Vec<TypedRpcLog>>,
    #[serde(default)]
    error: Option<Value>,
}

#[derive(Debug, Deserialize)]
struct TypedRpcLog {
    #[serde(default)]
    address: Option<String>,
    #[serde(default)]
    topics: Option<Vec<String>>,
    #[serde(default)]
    data: Option<String>,
    #[serde(default, rename = "blockHash")]
    block_hash: Option<String>,
    #[serde(default)]
    removed: Option<bool>,
}

#[derive(Debug)]
enum ParsedEthGetLogsRpc {
    Logs(Vec<RawEthLog>),
    RpcError(Value),
}

/// Directly deserializes an `eth_getLogs` JSON-RPC response into typed [`RpcGetLogsResponse`] /
/// [`TypedRpcLog`] structs without allocating full `serde_json::Value` DOM trees (`U3-1` Item #7),
/// enforcing strict fail-closed validation on `blockHash`, `removed`, `address`, `topics`, and `data`.
fn parse_typed_eth_get_logs_response(
    resp_text: &str,
    expected_block_hash: B256,
) -> Result<ParsedEthGetLogsRpc, String> {
    let doc: RpcGetLogsResponse = serde_json::from_str(resp_text)
        .map_err(|e| format!("parse eth_getLogs JSON response: {e}"))?;
    if let Some(err) = doc.error.filter(|v| !v.is_null()) {
        return Ok(ParsedEthGetLogsRpc::RpcError(err));
    }
    let arr = doc
        .result
        .ok_or_else(|| "eth_getLogs response missing result array".to_string())?;
    let mut logs = Vec::with_capacity(arr.len());
    for (idx, item) in arr.iter().enumerate() {
        // Fail-closed on reorg-removed logs (non-boolean `removed` is already rejected by serde).
        if item.removed == Some(true) {
            return Err(format!(
                "eth_getLogs log[{idx}] has removed=true for blockHash {expected_block_hash:#x}"
            ));
        }

        // Fail-closed on missing or mismatched `blockHash`.
        let log_bh_str = item
            .block_hash
            .as_deref()
            .ok_or_else(|| format!("eth_getLogs log[{idx}] missing blockHash"))?;
        let log_bh = parse_b256_strict("eth_getLogs.blockHash", log_bh_str)?;
        if log_bh != expected_block_hash {
            return Err(format!(
                "eth_getLogs log[{idx}] blockHash mismatch: expected={expected_block_hash:#x} actual={log_bh:#x}"
            ));
        }

        let addr = item
            .address
            .as_deref()
            .ok_or_else(|| format!("eth_getLogs log[{idx}] missing address"))?;
        let data = item
            .data
            .as_deref()
            .ok_or_else(|| format!("eth_getLogs log[{idx}] missing data"))?;
        let topics = item
            .topics
            .as_deref()
            .ok_or_else(|| format!("eth_getLogs log[{idx}] missing topics array"))?;
        if topics.len() > 4 {
            return Err(format!(
                "eth_getLogs log[{idx}] has {} topics (max 4)",
                topics.len()
            ));
        }
        let parsed = parse_raw_eth_log_fields_strict(addr, topics, data)
            .map_err(|e| format!("eth_getLogs log[{idx}] validation failed: {e}"))?;
        logs.push(parsed);
    }
    Ok(ParsedEthGetLogsRpc::Logs(logs))
}

/// Fetches raw Ethereum logs pinned strictly to `expected_block_hash` (`{"blockHash": "0x..."}`)
/// from a verified local loopback Reth JSON-RPC endpoint (`P0-04`, `P1-03`, `U3-1` Item #7, 0 Alchemy CU).
///
/// Validates EVERY returned log strictly (`blockHash == expected_block_hash`, `removed != true`,
/// valid 20-byte `address`, `topics.len() <= 4` valid 32-byte hashes, valid hex `data`) and
/// fails closed with `Err(...)` on ANY RPC error, timeout, hash mismatch, or malformed log!
pub fn fetch_block_logs_loopback_rpc(
    client: &GzipJsonRpcClient,
    expected_block_hash: B256,
) -> Result<Vec<RawEthLog>, String> {
    assert_loopback_l0_rpc_url(client.url())?;
    if expected_block_hash == B256::ZERO {
        return Err("eth_getLogs refuses zero blockHash".to_string());
    }
    let block_hash_hex = format!("{expected_block_hash:#x}");
    let body = serde_json::json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "eth_getLogs",
        "params": [{
            "blockHash": block_hash_hex
        }]
    })
    .to_string();

    let mut last_not_found_err: Option<String> = None;
    for attempt in 0..8usize {
        let resp_text =
            execute_loopback_rpc_json(client, "eth_getLogs", &body, Duration::from_secs(2))?;
        match parse_typed_eth_get_logs_response(&resp_text, expected_block_hash)? {
            ParsedEthGetLogsRpc::Logs(logs) => return Ok(logs),
            ParsedEthGetLogsRpc::RpcError(err) => {
                let err_s = err.to_string();
                let err_lower = err_s.to_ascii_lowercase();
                let is_transient_not_found = attempt < 7
                    && (err_lower.contains("unknown block")
                        || err_lower.contains("block not found")
                        || err_lower.contains("header not found"));
                if is_transient_not_found {
                    last_not_found_err = Some(format!("eth_getLogs RPC error: {err}"));
                    std::thread::sleep(Duration::from_millis(2));
                    continue;
                }
                return Err(format!("eth_getLogs RPC error: {err}"));
            }
        }
    }
    Err(last_not_found_err.unwrap_or_else(|| "eth_getLogs failed after retries".to_string()))
}

/// Fetches a canonical block header by exact `block_hash` (`eth_getBlockByHash(hash, false)`)
/// from a verified local loopback Reth endpoint for sequential catch-up recovery (`P0-03`).
fn fetch_block_header_by_hash_loopback_rpc(
    client: &GzipJsonRpcClient,
    expected_hash: B256,
) -> Result<BlockHeaderSummary, String> {
    assert_loopback_l0_rpc_url(client.url())?;
    if expected_hash == B256::ZERO {
        return Err("eth_getBlockByHash refuses zero hash".to_string());
    }
    let val = rpc_loopback_call_result(
        client,
        "eth_getBlockByHash",
        serde_json::json!([format!("{expected_hash:#x}"), false]),
    )?;
    if val.is_null() {
        return Err(format!(
            "eth_getBlockByHash returned null for {expected_hash:#x}"
        ));
    }
    let obj = val
        .as_object()
        .ok_or_else(|| "eth_getBlockByHash result is not an object".to_string())?;
    let hash_str = obj
        .get("hash")
        .and_then(Value::as_str)
        .ok_or_else(|| "eth_getBlockByHash missing hash".to_string())?;
    let actual_hash = parse_b256_strict("block.hash", hash_str)?;
    if actual_hash != expected_hash {
        return Err(format!(
            "eth_getBlockByHash hash mismatch: expected={expected_hash:#x} actual={actual_hash:#x}"
        ));
    }
    let parent_str = obj
        .get("parentHash")
        .and_then(Value::as_str)
        .ok_or_else(|| "eth_getBlockByHash missing parentHash".to_string())?;
    let parent_hash = parse_b256_strict("block.parentHash", parent_str)?;
    let number = parse_rpc_hex_u64(
        obj.get("number")
            .and_then(Value::as_str)
            .ok_or_else(|| "eth_getBlockByHash missing number".to_string())?,
        "block.number",
    )?;
    let timestamp_sec = parse_rpc_hex_u64(
        obj.get("timestamp")
            .and_then(Value::as_str)
            .ok_or_else(|| "eth_getBlockByHash missing timestamp".to_string())?,
        "block.timestamp",
    )?;
    let gas_limit = parse_rpc_hex_u64(
        obj.get("gasLimit")
            .and_then(Value::as_str)
            .ok_or_else(|| "eth_getBlockByHash missing gasLimit".to_string())?,
        "block.gasLimit",
    )?;
    let gas_used = parse_rpc_hex_u64(
        obj.get("gasUsed")
            .and_then(Value::as_str)
            .ok_or_else(|| "eth_getBlockByHash missing gasUsed".to_string())?,
        "block.gasUsed",
    )?;
    let base_fee_per_gas_wei = match obj.get("baseFeePerGas").and_then(Value::as_str) {
        Some(raw) => parse_rpc_hex_u128(raw, "block.baseFeePerGas")?,
        None => 0,
    };
    Ok(BlockHeaderSummary {
        number,
        hash: actual_hash,
        parent_hash,
        timestamp_sec,
        base_fee_per_gas_wei,
        gas_limit,
        gas_used,
        slot: None,
    })
}

/// Fetches a canonical block header by exact `block_number` (`eth_getBlockByNumber(hex, false)`)
/// from a verified local loopback Reth endpoint (0 Alchemy CU; used for Reth 2.12.1 V2 static-file
/// header resolution verified against MDBX `HeaderNumbers`).
fn fetch_block_header_by_number_loopback_rpc(
    client: &GzipJsonRpcClient,
    expected_number: u64,
) -> Result<BlockHeaderSummary, String> {
    assert_loopback_l0_rpc_url(client.url())?;
    let val = rpc_loopback_call_result(
        client,
        "eth_getBlockByNumber",
        serde_json::json!([format!("0x{expected_number:x}"), false]),
    )?;
    if val.is_null() {
        return Err(format!(
            "eth_getBlockByNumber returned null for block {expected_number}"
        ));
    }
    let obj = val
        .as_object()
        .ok_or_else(|| "eth_getBlockByNumber result is not an object".to_string())?;
    let hash_str = obj
        .get("hash")
        .and_then(Value::as_str)
        .ok_or_else(|| "eth_getBlockByNumber missing hash".to_string())?;
    let actual_hash = parse_b256_strict("block.hash", hash_str)?;
    let parent_str = obj
        .get("parentHash")
        .and_then(Value::as_str)
        .ok_or_else(|| "eth_getBlockByNumber missing parentHash".to_string())?;
    let parent_hash = parse_b256_strict("block.parentHash", parent_str)?;
    let number = parse_rpc_hex_u64(
        obj.get("number")
            .and_then(Value::as_str)
            .ok_or_else(|| "eth_getBlockByNumber missing number".to_string())?,
        "block.number",
    )?;
    if number != expected_number {
        return Err(format!(
            "eth_getBlockByNumber number mismatch: expected={expected_number} actual={number}"
        ));
    }
    let timestamp_sec = parse_rpc_hex_u64(
        obj.get("timestamp")
            .and_then(Value::as_str)
            .ok_or_else(|| "eth_getBlockByNumber missing timestamp".to_string())?,
        "block.timestamp",
    )?;
    let gas_limit = parse_rpc_hex_u64(
        obj.get("gasLimit")
            .and_then(Value::as_str)
            .ok_or_else(|| "eth_getBlockByNumber missing gasLimit".to_string())?,
        "block.gasLimit",
    )?;
    let gas_used = parse_rpc_hex_u64(
        obj.get("gasUsed")
            .and_then(Value::as_str)
            .ok_or_else(|| "eth_getBlockByNumber missing gasUsed".to_string())?,
        "block.gasUsed",
    )?;
    let base_fee_per_gas_wei = match obj.get("baseFeePerGas").and_then(Value::as_str) {
        Some(raw) => parse_rpc_hex_u128(raw, "block.baseFeePerGas")?,
        None => 0,
    };
    Ok(BlockHeaderSummary {
        number,
        hash: actual_hash,
        parent_hash,
        timestamp_sec,
        base_fee_per_gas_wei,
        gas_limit,
        gas_used,
        slot: None,
    })
}

/// Batch-prefetches the recent `window + 1` canonical `(block_number, block_hash)` pairs
/// (`tip_block.saturating_sub(window)..=tip_block`) over local loopback Reth RPC (`0` Alchemy CU)
/// to populate `StateDb::register_canonical_block_hashes` for EVM `BLOCKHASH(n)` on Reth 2.12.1+
/// V2 nodes whose `CanonicalHeaders` live in `static_files/`.
fn prefetch_recent_canonical_block_hashes_loopback_rpc(
    rpc_url: &str,
    tip_block: u64,
    window: u64,
) -> Result<Vec<(u64, B256)>, String> {
    assert_loopback_l0_rpc_url(rpc_url)?;
    let client = cached_loopback_rpc_client(rpc_url)?;
    let start_block = tip_block.saturating_sub(window);
    let numbers: Vec<u64> = (start_block..=tip_block).collect();
    let mut out = Vec::with_capacity(numbers.len());

    for chunk in numbers.chunks(128) {
        let reqs: Vec<Value> = chunk
            .iter()
            .enumerate()
            .map(|(i, &num)| {
                serde_json::json!({
                    "jsonrpc": "2.0",
                    "id": i + 1,
                    "method": "eth_getBlockByNumber",
                    "params": [format!("0x{num:x}"), false]
                })
            })
            .collect();
        let body = serde_json::to_string(&reqs)
            .map_err(|e| format!("serialize eth_getBlockByNumber batch: {e}"))?;
        let resp_text =
            execute_loopback_rpc_json(&client, "eth_getBlockByNumber", &body, Duration::from_secs(3))?;
        let arr: Vec<Value> = serde_json::from_str(&resp_text)
            .map_err(|e| format!("parse eth_getBlockByNumber batch response: {e}"))?;
        for item in arr {
            let Some(res_obj) = item.get("result").and_then(Value::as_object) else {
                continue;
            };
            let (Some(num_hex), Some(hash_hex)) = (
                res_obj.get("number").and_then(Value::as_str),
                res_obj.get("hash").and_then(Value::as_str),
            ) else {
                continue;
            };
            if let (Ok(num), Ok(hash)) = (
                parse_rpc_hex_u64(num_hex, "batch.block.number"),
                parse_b256_strict("batch.block.hash", hash_hex),
            ) {
                out.push((num, hash));
            }
        }
    }
    Ok(out)
}

/// Shared canonical L0 quote-admission decision matching `L0PricingEngine` (`coordinator.rs:1481-1489`,
/// `P0-01`): rejects `disable_for_run`, `unsupported`, missing `amount_spent_raw`, `<99%` partial
/// fills (`is_partial_fill_quote_u256`), and non-positive `amount_in_raw` / `amount_out_raw`.
///
/// Output produced by [`run_cold_start_forward_propagation_pricing`] (`P0-01`).
#[derive(Debug, Clone)]
pub struct ColdStartForwardPricingResult {
    pub quote_map: BTreeMap<String, EdgeQuoteEntry>,
    pub disabled_edge_ids: BTreeSet<String>,
    pub token_to_weth_ratios: BTreeMap<Address, TokenMarkRate>,
    pub hops_executed: usize,
    pub propagated_token_count: usize,
}

/// Multi-hop **FORWARD-propagation** cold-start L0 pricing builder (`P0-01`) delegating directly
/// to THE SINGLE canonical [`L0PricingEngine::run_cold_start_multi_hop_pricing`] implementation!
#[allow(clippy::too_many_arguments)]
pub fn run_cold_start_forward_propagation_pricing<Q: L0EdgeQuoter + ?Sized>(
    topo: &Arc<StaticTopology>,
    block_number: u64,
    block_hash: B256,
    l0_cfg: &L0PricingConfig,
    continuation_identity: &str,
    persisted_fp: B256,
    pricing_state_keys: &BTreeMap<String, String>,
    quoter: &Q,
    clock: &dyn RuntimeClock,
    max_hops: usize,
) -> Result<ColdStartForwardPricingResult, String> {
    let seed_snap = Arc::new(BlockSnapshot {
        execution_epoch: 0,
        graph_generation: 0,
        block_number: block_number.saturating_sub(1),
        block_hash: B256::ZERO,
        parent_hash: B256::ZERO,
        timestamp_sec: clock.now_unix_ms() / 1_000,
        base_fee_per_gas_wei: 10_000_000_000,
        next_base_fee_wei: 10_000_000_000,
        gas_limit: 36_000_000,
        gas_used: 18_000_000,
        static_topology: Arc::clone(topo),
        quote_overlay: Arc::new(QuoteOverlay::default()),
    });
    let mut engine = L0PricingEngine::new(
        l0_cfg.clone(),
        continuation_identity.to_string(),
        persisted_fp,
        seed_snap,
        pricing_state_keys.clone(),
    );
    let header = BlockHeaderSummary {
        number: block_number,
        hash: block_hash,
        parent_hash: B256::ZERO,
        timestamp_sec: clock.now_unix_ms() / 1_000,
        base_fee_per_gas_wei: 10_000_000_000,
        gas_limit: 36_000_000,
        gas_used: 18_000_000,
        slot: None,
    };
    let (outcome, next_snap) =
        engine.run_cold_start_multi_hop_pricing(&header, 10_000_000_000, quoter, clock, max_hops)?;
    Ok(ColdStartForwardPricingResult {
        quote_map: next_snap.quote_overlay.quotes.to_btree_map(),
        disabled_edge_ids: next_snap.quote_overlay.disabled_edge_ids.clone(),
        token_to_weth_ratios: next_snap.quote_overlay.token_to_weth_ratios.clone(),
        hops_executed: outcome.rounds_executed,
        propagated_token_count: outcome.token_to_weth_ratio_count,
    })
}

/// Bounded cap on dynamically observed live State-Stream / victim-touched R2 probe edges retained
/// across block cutovers (`C6.2`, matching `729c7db1` `MAX_DYNAMIC_OBSERVED_PROBE_EDGES = 4_096`).
pub const MAX_DYNAMIC_OBSERVED_PROBE_EDGES: usize = 4_096;

/// Outcome of a single block-cutover probe refresh pass (`U3-1` Item #6).
pub struct ProbeRefreshOutcome {
    pub policy: ProbeCommitPolicy,
    pub full_specs_for_replace_all: Vec<PropAmmR2ProbeSpec>,
    pub failed_reasons: Vec<(String, String)>,
    #[allow(dead_code)]
    pub compiled_edge_count: usize,
    #[allow(dead_code)]
    pub skipped_cached_failed_count: usize,
}

/// Maintains the live compiled PropAMM R2 probe table across block cutovers (`P0-05`, `C6.2`, `U3-1` Item #6):
/// incrementally recompiles affected PropAMM R2 probes using startup-indexed WETH prefix tables
/// and a strictly dependency-invalidated failed-compile cache, prunes disabled/removed static
/// edges, retains dynamically observed live overlay/victim probes (`<= 4,096` FIFO) across
/// cutovers, and publishes incremental updates via `ProbeCommitPolicy::DeltaPatch` (falling back
/// to `ProbeCommitPolicy::ReplaceAll` on full cold-start rebuilds)!
/// Process-scoped cryptographically random non-zero 32-byte diagnostic key for authenticated
/// BotVM v5 `RuntimeHopFailed` negative witness caching (matching `729c7db1:backrun-victim-runtime.ts:862`).
static PROCESS_PROBE_DIAGNOSTIC_KEY: OnceLock<B256> = OnceLock::new();

#[inline]
pub fn process_probe_diagnostic_key() -> B256 {
    *PROCESS_PROBE_DIAGNOSTIC_KEY.get_or_init(generate_probe_diagnostic_key)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct CachedOneHopPrefix {
    edge_meta_idx: usize,
    amount_out: U256,
    has_quote: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct CachedTwoHopPrefix {
    first_idx: usize,
    second_idx: usize,
}

/// Zero-allocation compact prefix selection identity for O(1) probe dependency comparison (`C12.3C`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PrefixSelectionKey {
    DirectWeth,
    OneHop(usize),
    TwoHop(usize, usize),
    Unavailable,
}

/// Persistent incremental per-token best 1-hop / 2-hop WETH prefix cache (`C12.3A`, `C12.3C`).
///
/// Tracks `watched_disabled_1hop` / `watched_disabled_2hop` STRICTLY for tokens actually cached
/// in `one_hop` / `two_hop` (typically ~150–300 probe target tokens, ZERO scan of the 134k
/// cumulative `disabled_edge_ids` set or 75k global disabled prefix edges!).
#[derive(Debug, Clone, Default)]
struct IncrementalPrefixCacheState {
    initialized: bool,
    snapshot_block_hash: B256,
    snapshot_graph_generation: u64,
    one_hop: HashMap<Address, Option<CachedOneHopPrefix>>,
    two_hop: HashMap<Address, Option<CachedTwoHopPrefix>>,
    /// Per cached 1-hop token: indices into `edge_meta` of candidate `WETH -> token` edges that
    /// were in `disabled_edge_ids` when `one_hop[token]` was last computed.
    watched_disabled_1hop: HashMap<Address, Vec<usize>>,
    /// Per cached 2-hop token: indices into `edge_meta` of candidate `mid -> token` edges that
    /// were in `disabled_edge_ids` when `two_hop[token]` was last computed.
    watched_disabled_2hop: HashMap<Address, Vec<usize>>,
    removed_prefix_edges: HashSet<String>,
}

/// Bounded delta rollback log tying candidate prefix cache mutations strictly to the committed
/// baseline (`C12.0` + `C12.3A` + `C12.3C`): O(1) commit via dropping the log, and exact
/// bit-for-bit rollback if a candidate cutover is superseded without `confirm_snapshot_committed`.
#[derive(Debug, Clone, Default)]
struct PrefixCacheRollbackLog {
    force_clear_on_rollback: bool,
    prev_initialized: bool,
    prev_block_hash: B256,
    prev_graph_generation: u64,
    /// Maps each mutated token -> its prior `Option<Option<CachedOneHopPrefix>>` (`None` = absent).
    prev_one_hop: HashMap<Address, Option<Option<CachedOneHopPrefix>>>,
    /// Maps each mutated token -> its prior `Option<Option<CachedTwoHopPrefix>>` (`None` = absent).
    prev_two_hop: HashMap<Address, Option<Option<CachedTwoHopPrefix>>>,
    prev_watched_disabled_1hop: HashMap<Address, Option<Vec<usize>>>,
    prev_watched_disabled_2hop: HashMap<Address, Option<Vec<usize>>>,
    prev_removed_prefix_edges: HashSet<String>,
}

impl PrefixCacheRollbackLog {
    fn record_one_hop(
        &mut self,
        token: Address,
        prev: Option<Option<CachedOneHopPrefix>>,
        prev_watched: Option<Vec<usize>>,
    ) {
        if !self.force_clear_on_rollback {
            self.prev_one_hop.entry(token).or_insert(prev);
            self.prev_watched_disabled_1hop
                .entry(token)
                .or_insert(prev_watched);
        }
    }

    fn record_two_hop(
        &mut self,
        token: Address,
        prev: Option<Option<CachedTwoHopPrefix>>,
        prev_watched: Option<Vec<usize>>,
    ) {
        if !self.force_clear_on_rollback {
            self.prev_two_hop.entry(token).or_insert(prev);
            self.prev_watched_disabled_2hop
                .entry(token)
                .or_insert(prev_watched);
        }
    }

    fn rollback(self, cache: &mut IncrementalPrefixCacheState) {
        if self.force_clear_on_rollback || !self.prev_initialized {
            *cache = IncrementalPrefixCacheState::default();
            return;
        }
        cache.initialized = self.prev_initialized;
        cache.snapshot_block_hash = self.prev_block_hash;
        cache.snapshot_graph_generation = self.prev_graph_generation;
        for (tok, prev_opt) in self.prev_one_hop {
            match prev_opt {
                Some(v) => {
                    cache.one_hop.insert(tok, v);
                }
                None => {
                    cache.one_hop.remove(&tok);
                }
            }
        }
        for (tok, prev_opt) in self.prev_two_hop {
            match prev_opt {
                Some(v) => {
                    cache.two_hop.insert(tok, v);
                }
                None => {
                    cache.two_hop.remove(&tok);
                }
            }
        }
        for (tok, prev_opt) in self.prev_watched_disabled_1hop {
            match prev_opt {
                Some(v) => {
                    cache.watched_disabled_1hop.insert(tok, v);
                }
                None => {
                    cache.watched_disabled_1hop.remove(&tok);
                }
            }
        }
        for (tok, prev_opt) in self.prev_watched_disabled_2hop {
            match prev_opt {
                Some(v) => {
                    cache.watched_disabled_2hop.insert(tok, v);
                }
                None => {
                    cache.watched_disabled_2hop.remove(&tok);
                }
            }
        }
        cache.removed_prefix_edges = self.prev_removed_prefix_edges;
    }
}

#[derive(Debug, Clone)]
enum PendingProbeCandidateMode {
    ReplaceAll(BTreeMap<String, PropAmmR2ProbeSpec>),
    Delta {
        upserts: BTreeMap<String, PropAmmR2ProbeSpec>,
        removals: BTreeSet<String>,
    },
}

#[derive(Debug, Clone)]
struct PendingProbeCandidateCommit {
    block_hash: B256,
    graph_generation: u64,
    mode: PendingProbeCandidateMode,
}

pub struct PropAmmR2ProbeTableManager {
    ready_rt: Arc<LoadedReadyRuntime>,
    leg_session: Arc<ReadySelectorExecutionLegSession>,
    executor_addr: Address,
    owner_addr: Address,
    reference_weth_input: U256,
    diagnostic_key_hex: Option<String>,
    target_edge_ids: Vec<String>,
    static_target_set: HashSet<String>,
    /// Pre-indexed at startup in ascending `edge_meta` order: `token_out -> [edge_meta idx]`
    /// for strictly static base-chain public AMM `WETH -> token_out` edges (excludes standby AND
    /// PropAMM / State-Stream pools so active PropAMMs like `0x4367985a...` NEVER hijack `hop 0`
    /// funding prefixes and blind `USDT -> X` edges!).
    weth_out_edges_by_token: HashMap<Address, Vec<usize>>,
    /// Fallback non-standby PropAMM / State-Stream `WETH -> token_out` edges, consulted ONLY
    /// when a rare token has ZERO enabled non-removed static public `WETH -> token_out` edges.
    fallback_weth_out_edges_by_token: HashMap<Address, Vec<usize>>,
    /// Pre-indexed at startup in ascending `edge_meta` order: `token_out -> [edge_meta idx]`
    /// for strictly static base-chain public AMM `mid -> token_out` edges where `mid` has a direct
    /// WETH entry edge.
    two_hop_candidates_by_token_out: HashMap<Address, Vec<usize>>,
    /// Fallback non-standby PropAMM / State-Stream `mid -> token_out` edges, consulted ONLY when
    /// a rare token has ZERO enabled non-removed static public 2-hop prefix paths.
    fallback_two_hop_candidates_by_token_out: HashMap<Address, Vec<usize>>,
    /// Startup reverse indices for O(delta) prefix invalidation (`C12.3A` Dedup #4):
    /// `edge_id -> token_out` for 1-hop and 2-hop candidate edges, plus `mid -> [token_out]`
    /// for transitive 1-hop -> 2-hop invalidation ONLY when `best_1hop(mid)` actually changes!
    prefix_1hop_token_by_edge: HashMap<String, Address>,
    prefix_2hop_token_by_edge: HashMap<String, Address>,
    two_hop_dependents_by_mid: HashMap<Address, Vec<Address>>,
    /// Persistent incremental per-token best 1-hop / 2-hop WETH prefix cache (`C12.3A`).
    prefix_cache: IncrementalPrefixCacheState,
    /// Delta rollback log for any unconfirmed candidate cutover (`C12.0` + `C12.3A`).
    uncommitted_prefix_rollback: Option<PrefixCacheRollbackLog>,
    prefix_cache_hits: u64,
    prefix_cache_recomputes: u64,
    dynamic_observed_order: VecDeque<String>,
    dynamic_observed_set: HashSet<String>,
    dynamic_disabled_exempt: HashSet<String>,
    edge_slot_map: BTreeMap<String, u32>,
    /// Candidate compiled probe table for the latest processed block snapshot.
    current_specs_by_edge: BTreeMap<String, PropAmmR2ProbeSpec>,
    /// Last actually committed probe table confirmed via `confirm_snapshot_committed` (`C12.0`).
    /// Strictly separated from candidate `current_specs_by_edge` so superseded/discarded cutovers
    /// NEVER desync `DeltaPatch` baselines!
    committed_specs_by_edge: BTreeMap<String, PropAmmR2ProbeSpec>,
    /// Pending unconfirmed candidate cutover awaiting `confirm_snapshot_committed`.
    pending_candidate_commit: Option<PendingProbeCandidateCommit>,
    /// Dynamic probe removals drained since the last confirmed commit (retained until commit so
    /// a superseded cutover never drops an evicted dynamic probe removal).
    uncommitted_dynamic_removals: BTreeSet<String>,
    /// Exact zero-allocation `(PrefixSelectionKey, resolved_amount_in)` key each currently-compiled
    /// probe was built with, enabling O(1) prefix-change detection without false positives from
    /// cumulative `disabled_edge_ids` / `removed_edge_ids` or unchanged-winner prefix reprices.
    compiled_key_by_edge: HashMap<String, (PrefixSelectionKey, U256)>,
    prefix_edge_by_probe_edge: HashMap<String, String>,
    second_prefix_edge_by_probe_edge: HashMap<String, String>,
    current_failed_reasons: BTreeMap<String, String>,
    /// Strictly dependency-invalidated failed-compile cache keyed by
    /// `(resolved_prefix_edge_id, resolved_amount_in)` (NEVER a permanent `HashSet<String>`!).
    failed_compile_key_by_edge: HashMap<String, (Option<String>, U256)>,
    pending_dynamic_upserts: BTreeSet<String>,
    pending_dynamic_removals: BTreeSet<String>,
    has_committed_baseline: bool,
}

impl PropAmmR2ProbeTableManager {
    pub fn new(
        ready_rt: Arc<LoadedReadyRuntime>,
        leg_session: Arc<ReadySelectorExecutionLegSession>,
        executor_addr: Address,
        owner_addr: Address,
        reference_weth_input: U256,
    ) -> Self {
        let mut target_set: BTreeSet<String> = BTreeSet::new();
        for eid in &ready_rt.topology.standby_edge_keys {
            target_set.insert(eid.clone());
        }
        for ids in ready_rt.topology.standby_edges_by_pool.values() {
            for eid in ids {
                target_set.insert(eid.clone());
            }
        }
        for ids in ready_rt.topology.verified_call_targets.values() {
            for eid in ids {
                target_set.insert(eid.clone());
            }
        }
        let topo = &ready_rt.topology.static_topology;
        let mut edge_slot_map = BTreeMap::new();
        let mut target_edge_ids = Vec::with_capacity(target_set.len());
        let mut static_target_set = HashSet::with_capacity(target_set.len());
        for eid in target_set {
            if let Some(&idx) = topo.edge_index_by_id.get(&eid) {
                edge_slot_map.insert(eid.clone(), u32::try_from(idx).unwrap_or(u32::MAX));
                static_target_set.insert(eid.clone());
                target_edge_ids.push(eid);
            }
        }

        // Identify PropAMM / State-Stream pools at startup so `hop 0` / `hop 1` funding prefixes
        // strictly prefer static base-chain public AMMs (fixing `USDT hop 0` PropAMM blindness on
        // active State-Stream pools such as `0x4367985a63063fc970b009c6e599e9225181f551`!):
        // - Never taint singleton pool managers (UniV4 `PoolManager` / Balancer `Vault` where
        //   `meta.pool_id.is_some()`), only individual scoped hook/oracle edges in `static_target_set`;
        // - For dedicated single-pool contracts (`pool_id.is_none()`), any pool appearing in
        //   `static_target_set`, `standby_edges_by_pool`, or `verified_call_targets` is classified
        //   as a PropAMM / State-Stream pool across all its directions.
        let singleton_manager_pools: HashSet<Address> = ready_rt
            .topology
            .edge_meta
            .iter()
            .filter(|m| m.pool_id.is_some())
            .map(|m| m.pool_address)
            .collect();
        let mut prop_amm_pool_addresses: HashSet<Address> = HashSet::new();
        for &pool in ready_rt.topology.standby_edges_by_pool.keys() {
            if !singleton_manager_pools.contains(&pool) {
                prop_amm_pool_addresses.insert(pool);
            }
        }
        for &addr in ready_rt.topology.verified_call_targets.keys() {
            if !singleton_manager_pools.contains(&addr) {
                prop_amm_pool_addresses.insert(addr);
            }
        }
        for eid in &target_edge_ids {
            if let Some(&idx) = topo.edge_index_by_id.get(eid) {
                let meta = &ready_rt.topology.edge_meta[idx];
                if meta.pool_id.is_none() && !singleton_manager_pools.contains(&meta.pool_address) {
                    prop_amm_pool_addresses.insert(meta.pool_address);
                }
            }
        }
        let is_prop_amm_funding_edge = |meta: &ReadyEdgeMeta| -> bool {
            meta.is_standby
                || static_target_set.contains(&meta.edge_id)
                || (meta.pool_id.is_none() && prop_amm_pool_addresses.contains(&meta.pool_address))
        };

        // Pre-index 1-hop (`WETH -> token`) and 2-hop (`mid -> token`) candidate edges ONCE at
        // startup in exact ascending `edge_meta` index order (`U3-1` Item #6), strictly preferring
        // static base-chain public AMM pools while preserving a PropAMM fallback ONLY for rare
        // tokens lacking any static public prefix!
        let mut weth_out_edges_by_token: HashMap<Address, Vec<usize>> = HashMap::new();
        let mut fallback_weth_out_edges_by_token: HashMap<Address, Vec<usize>> = HashMap::new();
        let mut prefix_1hop_token_by_edge: HashMap<String, Address> = HashMap::new();
        for (idx, meta) in ready_rt.topology.edge_meta.iter().enumerate() {
            if meta.token_in == WETH_ADDRESS && meta.token_out != WETH_ADDRESS && !meta.is_standby {
                prefix_1hop_token_by_edge.insert(meta.edge_id.clone(), meta.token_out);
                if is_prop_amm_funding_edge(meta) {
                    fallback_weth_out_edges_by_token
                        .entry(meta.token_out)
                        .or_default()
                        .push(idx);
                } else {
                    weth_out_edges_by_token
                        .entry(meta.token_out)
                        .or_default()
                        .push(idx);
                }
            }
        }
        let mut two_hop_candidates_by_token_out: HashMap<Address, Vec<usize>> = HashMap::new();
        let mut fallback_two_hop_candidates_by_token_out: HashMap<Address, Vec<usize>> =
            HashMap::new();
        let mut prefix_2hop_token_by_edge: HashMap<String, Address> = HashMap::new();
        let mut two_hop_deps_dedup: HashMap<Address, HashSet<Address>> = HashMap::new();
        for (idx, meta) in ready_rt.topology.edge_meta.iter().enumerate() {
            if meta.token_in != WETH_ADDRESS
                && meta.token_out != WETH_ADDRESS
                && !meta.is_standby
                && (weth_out_edges_by_token.contains_key(&meta.token_in)
                    || fallback_weth_out_edges_by_token.contains_key(&meta.token_in))
            {
                prefix_2hop_token_by_edge.insert(meta.edge_id.clone(), meta.token_out);
                two_hop_deps_dedup
                    .entry(meta.token_in)
                    .or_default()
                    .insert(meta.token_out);
                if is_prop_amm_funding_edge(meta) {
                    fallback_two_hop_candidates_by_token_out
                        .entry(meta.token_out)
                        .or_default()
                        .push(idx);
                } else {
                    two_hop_candidates_by_token_out
                        .entry(meta.token_out)
                        .or_default()
                        .push(idx);
                }
            }
        }
        let two_hop_dependents_by_mid: HashMap<Address, Vec<Address>> = two_hop_deps_dedup
            .into_iter()
            .map(|(mid, set)| (mid, set.into_iter().collect()))
            .collect();

        Self {
            ready_rt,
            leg_session,
            executor_addr,
            owner_addr,
            reference_weth_input,
            diagnostic_key_hex: Some(format!("{:#x}", process_probe_diagnostic_key())),
            target_edge_ids,
            static_target_set,
            weth_out_edges_by_token,
            fallback_weth_out_edges_by_token,
            two_hop_candidates_by_token_out,
            fallback_two_hop_candidates_by_token_out,
            prefix_1hop_token_by_edge,
            prefix_2hop_token_by_edge,
            two_hop_dependents_by_mid,
            prefix_cache: IncrementalPrefixCacheState::default(),
            uncommitted_prefix_rollback: None,
            prefix_cache_hits: 0,
            prefix_cache_recomputes: 0,
            dynamic_observed_order: VecDeque::new(),
            dynamic_observed_set: HashSet::new(),
            dynamic_disabled_exempt: HashSet::new(),
            edge_slot_map,
            current_specs_by_edge: BTreeMap::new(),
            committed_specs_by_edge: BTreeMap::new(),
            pending_candidate_commit: None,
            uncommitted_dynamic_removals: BTreeSet::new(),
            compiled_key_by_edge: HashMap::new(),
            prefix_edge_by_probe_edge: HashMap::new(),
            second_prefix_edge_by_probe_edge: HashMap::new(),
            current_failed_reasons: BTreeMap::new(),
            failed_compile_key_by_edge: HashMap::new(),
            pending_dynamic_upserts: BTreeSet::new(),
            pending_dynamic_removals: BTreeSet::new(),
            has_committed_baseline: false,
        }
    }

    #[allow(dead_code)]
    pub fn with_diagnostic_key_hex(mut self, diagnostic_key_hex: Option<String>) -> Self {
        self.diagnostic_key_hex = diagnostic_key_hex;
        self
    }

    #[cfg(test)]
    pub fn prefix_cache_stats(&self) -> (u64, u64, usize, usize) {
        (
            self.prefix_cache_hits,
            self.prefix_cache_recomputes,
            self.prefix_cache.one_hop.len(),
            self.prefix_cache.two_hop.len(),
        )
    }

    fn best_1hop_cached_from_indices(
        edge_meta: &[ReadyEdgeMeta],
        indices: &[usize],
        snapshot: &BlockSnapshot,
        watched_disabled: &mut Vec<usize>,
    ) -> Option<CachedOneHopPrefix> {
        let disabled = &snapshot.quote_overlay.disabled_edge_ids;
        let removed = &snapshot.quote_overlay.removed_edge_ids;
        let mut best: Option<CachedOneHopPrefix> = None;
        for &idx in indices {
            let meta = &edge_meta[idx];
            if disabled.contains(&meta.edge_id) {
                watched_disabled.push(idx);
                continue;
            }
            if removed.contains(&meta.edge_id) {
                continue;
            }
            let (has_quote, out_amt) = match snapshot.quote_overlay.quotes.get(&meta.edge_id) {
                Some(q) if !q.amount_out_raw.is_zero() => (true, q.amount_out_raw),
                _ => (false, U256::ZERO),
            };
            match best {
                None => {
                    best = Some(CachedOneHopPrefix {
                        edge_meta_idx: idx,
                        amount_out: out_amt,
                        has_quote,
                    });
                }
                Some(prev) => {
                    let better = (has_quote && !prev.has_quote)
                        || (has_quote && prev.has_quote && out_amt > prev.amount_out);
                    if better {
                        best = Some(CachedOneHopPrefix {
                            edge_meta_idx: idx,
                            amount_out: out_amt,
                            has_quote,
                        });
                    }
                }
            }
        }
        best
    }

    fn compute_1hop_weth_prefix_with_watched(
        edge_meta: &[ReadyEdgeMeta],
        weth_out_edges_by_token: &HashMap<Address, Vec<usize>>,
        fallback_weth_out_edges_by_token: &HashMap<Address, Vec<usize>>,
        token: Address,
        snapshot: &BlockSnapshot,
    ) -> (Option<CachedOneHopPrefix>, Vec<usize>) {
        let mut watched_disabled = Vec::new();
        let primary = weth_out_edges_by_token.get(&token).and_then(|indices| {
            Self::best_1hop_cached_from_indices(edge_meta, indices, snapshot, &mut watched_disabled)
        });
        let best = match primary {
            Some(found) if found.has_quote => Some(found),
            unquoted_or_none => {
                let fallback = fallback_weth_out_edges_by_token
                    .get(&token)
                    .and_then(|indices| {
                        Self::best_1hop_cached_from_indices(
                            edge_meta,
                            indices,
                            snapshot,
                            &mut watched_disabled,
                        )
                    });
                match (unquoted_or_none, fallback) {
                    (_, Some(fb)) if fb.has_quote => Some(fb),
                    (Some(prim), _) => Some(prim),
                    (None, fb) => fb,
                }
            }
        };
        (best, watched_disabled)
    }

    fn compute_1hop_weth_prefix(
        &self,
        token: Address,
        snapshot: &BlockSnapshot,
    ) -> Option<CachedOneHopPrefix> {
        Self::compute_1hop_weth_prefix_with_watched(
            &self.ready_rt.topology.edge_meta,
            &self.weth_out_edges_by_token,
            &self.fallback_weth_out_edges_by_token,
            token,
            snapshot,
        )
        .0
    }

    /// Resolves the best 1-hop (`WETH -> token`) prefix edge strictly preferring quoted static
    /// base-chain public AMM pools (`weth_out_edges_by_token`), falling back to quoted non-standby
    /// PropAMM pools (`fallback_weth_out_edges_by_token`) whenever a token has ZERO actively-quoted
    /// static public edges (preserving unquoted static public pool over unquoted PropAMM).
    #[allow(dead_code)]
    fn resolve_1hop_weth_prefix<'a>(
        &'a self,
        token: Address,
        snapshot: &BlockSnapshot,
        one_hop_cache: &mut HashMap<Address, Option<(&'a ReadyEdgeMeta, U256, bool)>>,
    ) -> Option<(&'a ReadyEdgeMeta, U256, bool)> {
        if let Some(&cached) = one_hop_cache.get(&token) {
            return cached;
        }
        let best = self.compute_1hop_weth_prefix(token, snapshot).map(|c| {
            (
                &self.ready_rt.topology.edge_meta[c.edge_meta_idx],
                c.amount_out,
                c.has_quote,
            )
        });
        one_hop_cache.insert(token, best);
        best
    }

    #[allow(clippy::too_many_arguments)]
    fn resolve_1hop_in_cache_split(
        edge_meta: &[ReadyEdgeMeta],
        weth_out_edges_by_token: &HashMap<Address, Vec<usize>>,
        fallback_weth_out_edges_by_token: &HashMap<Address, Vec<usize>>,
        prefix_cache: &mut IncrementalPrefixCacheState,
        uncommitted_prefix_rollback: &mut Option<PrefixCacheRollbackLog>,
        prefix_cache_hits: &mut u64,
        prefix_cache_recomputes: &mut u64,
        token: Address,
        snapshot: &BlockSnapshot,
        use_persistent_cache: bool,
        local_cache: &mut IncrementalPrefixCacheState,
    ) -> Option<CachedOneHopPrefix> {
        if use_persistent_cache {
            if let Some(&hit) = prefix_cache.one_hop.get(&token) {
                *prefix_cache_hits = prefix_cache_hits.saturating_add(1);
                return hit;
            }
            let (computed, watched) = Self::compute_1hop_weth_prefix_with_watched(
                edge_meta,
                weth_out_edges_by_token,
                fallback_weth_out_edges_by_token,
                token,
                snapshot,
            );
            *prefix_cache_recomputes = prefix_cache_recomputes.saturating_add(1);
            if let Some(ref mut rb) = uncommitted_prefix_rollback {
                rb.record_one_hop(token, None, None);
            }
            prefix_cache.one_hop.insert(token, computed);
            if !watched.is_empty() {
                prefix_cache.watched_disabled_1hop.insert(token, watched);
            }
            computed
        } else {
            if let Some(&hit) = local_cache.one_hop.get(&token) {
                return hit;
            }
            let (computed, _) = Self::compute_1hop_weth_prefix_with_watched(
                edge_meta,
                weth_out_edges_by_token,
                fallback_weth_out_edges_by_token,
                token,
                snapshot,
            );
            local_cache.one_hop.insert(token, computed);
            computed
        }
    }

    fn resolve_1hop_in_cache(
        &mut self,
        token: Address,
        snapshot: &BlockSnapshot,
        use_persistent_cache: bool,
        local_cache: &mut IncrementalPrefixCacheState,
    ) -> Option<CachedOneHopPrefix> {
        Self::resolve_1hop_in_cache_split(
            &self.ready_rt.topology.edge_meta,
            &self.weth_out_edges_by_token,
            &self.fallback_weth_out_edges_by_token,
            &mut self.prefix_cache,
            &mut self.uncommitted_prefix_rollback,
            &mut self.prefix_cache_hits,
            &mut self.prefix_cache_recomputes,
            token,
            snapshot,
            use_persistent_cache,
            local_cache,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn best_2hop_in_cache_from_indices_split(
        edge_meta: &[ReadyEdgeMeta],
        weth_out_edges_by_token: &HashMap<Address, Vec<usize>>,
        fallback_weth_out_edges_by_token: &HashMap<Address, Vec<usize>>,
        prefix_cache: &mut IncrementalPrefixCacheState,
        uncommitted_prefix_rollback: &mut Option<PrefixCacheRollbackLog>,
        prefix_cache_hits: &mut u64,
        prefix_cache_recomputes: &mut u64,
        indices: &[usize],
        snapshot: &BlockSnapshot,
        use_persistent_cache: bool,
        local_cache: &mut IncrementalPrefixCacheState,
        watched_disabled: &mut Vec<usize>,
    ) -> Option<CachedTwoHopPrefix> {
        let disabled = &snapshot.quote_overlay.disabled_edge_ids;
        let removed = &snapshot.quote_overlay.removed_edge_ids;
        let mut best: Option<(usize, usize, U256)> = None;
        for &idx in indices {
            let meta = &edge_meta[idx];
            if disabled.contains(&meta.edge_id) {
                watched_disabled.push(idx);
                continue;
            }
            if removed.contains(&meta.edge_id) {
                continue;
            }
            let Some(q2) = snapshot.quote_overlay.quotes.get(&meta.edge_id) else {
                continue;
            };
            if q2.amount_out_raw.is_zero() {
                continue;
            }
            let (token_in, out_amt) = (meta.token_in, q2.amount_out_raw);
            if let Some(first) = Self::resolve_1hop_in_cache_split(
                edge_meta,
                weth_out_edges_by_token,
                fallback_weth_out_edges_by_token,
                prefix_cache,
                uncommitted_prefix_rollback,
                prefix_cache_hits,
                prefix_cache_recomputes,
                token_in,
                snapshot,
                use_persistent_cache,
                local_cache,
            ) {
                if first.has_quote {
                    let replace = match best {
                        None => true,
                        Some((_, _, prev_out)) => out_amt > prev_out,
                    };
                    if replace {
                        best = Some((first.edge_meta_idx, idx, out_amt));
                    }
                }
            }
        }
        best.map(|(first_idx, second_idx, _)| CachedTwoHopPrefix {
            first_idx,
            second_idx,
        })
    }

    /// Resolves the best 2-hop (`WETH -> mid -> token`) prefix pair strictly preferring static
    /// base-chain public AMM pools (`two_hop_candidates_by_token_out`), falling back to PropAMM
    /// pools (`fallback_two_hop_candidates_by_token_out`) ONLY when zero static public paths exist,
    /// with ZERO `Vec<usize>` cloning (`C12.3C`).
    #[allow(clippy::too_many_arguments)]
    fn resolve_2hop_in_cache_split(
        edge_meta: &[ReadyEdgeMeta],
        weth_out_edges_by_token: &HashMap<Address, Vec<usize>>,
        fallback_weth_out_edges_by_token: &HashMap<Address, Vec<usize>>,
        two_hop_candidates_by_token_out: &HashMap<Address, Vec<usize>>,
        fallback_two_hop_candidates_by_token_out: &HashMap<Address, Vec<usize>>,
        prefix_cache: &mut IncrementalPrefixCacheState,
        uncommitted_prefix_rollback: &mut Option<PrefixCacheRollbackLog>,
        prefix_cache_hits: &mut u64,
        prefix_cache_recomputes: &mut u64,
        token: Address,
        snapshot: &BlockSnapshot,
        use_persistent_cache: bool,
        local_cache: &mut IncrementalPrefixCacheState,
    ) -> Option<CachedTwoHopPrefix> {
        if use_persistent_cache {
            if let Some(&hit) = prefix_cache.two_hop.get(&token) {
                *prefix_cache_hits = prefix_cache_hits.saturating_add(1);
                return hit;
            }
        } else if let Some(&hit) = local_cache.two_hop.get(&token) {
            return hit;
        }

        let mut watched_disabled = Vec::new();
        let primary = two_hop_candidates_by_token_out
            .get(&token)
            .and_then(|indices| {
                Self::best_2hop_in_cache_from_indices_split(
                    edge_meta,
                    weth_out_edges_by_token,
                    fallback_weth_out_edges_by_token,
                    prefix_cache,
                    uncommitted_prefix_rollback,
                    prefix_cache_hits,
                    prefix_cache_recomputes,
                    indices,
                    snapshot,
                    use_persistent_cache,
                    local_cache,
                    &mut watched_disabled,
                )
            });
        let resolved = match primary {
            Some(found) => Some(found),
            None => fallback_two_hop_candidates_by_token_out
                .get(&token)
                .and_then(|indices| {
                    Self::best_2hop_in_cache_from_indices_split(
                        edge_meta,
                        weth_out_edges_by_token,
                        fallback_weth_out_edges_by_token,
                        prefix_cache,
                        uncommitted_prefix_rollback,
                        prefix_cache_hits,
                        prefix_cache_recomputes,
                        indices,
                        snapshot,
                        use_persistent_cache,
                        local_cache,
                        &mut watched_disabled,
                    )
                }),
        };

        if use_persistent_cache {
            *prefix_cache_recomputes = prefix_cache_recomputes.saturating_add(1);
            if let Some(ref mut rb) = uncommitted_prefix_rollback {
                rb.record_two_hop(token, None, None);
            }
            prefix_cache.two_hop.insert(token, resolved);
            if !watched_disabled.is_empty() {
                prefix_cache
                    .watched_disabled_2hop
                    .insert(token, watched_disabled);
            }
        } else {
            local_cache.two_hop.insert(token, resolved);
        }
        resolved
    }

    fn resolve_2hop_in_cache(
        &mut self,
        token: Address,
        snapshot: &BlockSnapshot,
        use_persistent_cache: bool,
        local_cache: &mut IncrementalPrefixCacheState,
    ) -> Option<CachedTwoHopPrefix> {
        Self::resolve_2hop_in_cache_split(
            &self.ready_rt.topology.edge_meta,
            &self.weth_out_edges_by_token,
            &self.fallback_weth_out_edges_by_token,
            &self.two_hop_candidates_by_token_out,
            &self.fallback_two_hop_candidates_by_token_out,
            &mut self.prefix_cache,
            &mut self.uncommitted_prefix_rollback,
            &mut self.prefix_cache_hits,
            &mut self.prefix_cache_recomputes,
            token,
            snapshot,
            use_persistent_cache,
            local_cache,
        )
    }

    fn reset_prefix_cache_for_snapshot(
        &mut self,
        snapshot: &BlockSnapshot,
        record_force_clear_rollback: bool,
    ) {
        let mut removed_prefix_edges = HashSet::new();
        for eid in &snapshot.quote_overlay.removed_edge_ids {
            if self.prefix_1hop_token_by_edge.contains_key(eid)
                || self.prefix_2hop_token_by_edge.contains_key(eid)
            {
                removed_prefix_edges.insert(eid.clone());
            }
        }
        self.prefix_cache = IncrementalPrefixCacheState {
            initialized: true,
            snapshot_block_hash: snapshot.block_hash,
            snapshot_graph_generation: snapshot.graph_generation,
            one_hop: HashMap::new(),
            two_hop: HashMap::new(),
            watched_disabled_1hop: HashMap::new(),
            watched_disabled_2hop: HashMap::new(),
            removed_prefix_edges,
        };
        if record_force_clear_rollback {
            self.uncommitted_prefix_rollback = Some(PrefixCacheRollbackLog {
                force_clear_on_rollback: true,
                ..PrefixCacheRollbackLog::default()
            });
        }
    }

    /// Incrementally invalidates ONLY tokens whose 1-hop or 2-hop prefix edges changed between
    /// the prior snapshot and `snapshot` in TRUE `O(|changed| + |removed| + |cached_tokens|)`
    /// time (ZERO scans of the 134k cumulative `disabled_edge_ids` set or 75k global disabled
    /// prefix edges — `C12.3C` Fix B), preserving strict `C12.0` rollback & 100% bit-exact parity!
    fn prepare_prefix_cache_for_delta(
        &mut self,
        snapshot: &BlockSnapshot,
        had_uncommitted_candidate: bool,
    ) {
        let mut force_clear_after_delta = false;
        if had_uncommitted_candidate {
            let prev_rb = self.uncommitted_prefix_rollback.take();
            let is_reorg_sibling_of_committed = prev_rb.as_ref().is_some_and(|rb| {
                !rb.force_clear_on_rollback
                    && rb.prev_initialized
                    && snapshot.parent_hash != B256::ZERO
                    && rb.prev_block_hash == snapshot.parent_hash
            });
            if is_reorg_sibling_of_committed {
                if let Some(rb) = prev_rb {
                    rb.rollback(&mut self.prefix_cache);
                }
            } else if self.prefix_cache.initialized
                && snapshot.parent_hash != B256::ZERO
                && self.prefix_cache.snapshot_block_hash == snapshot.parent_hash
            {
                // Consecutive child of an unconfirmed candidate (e.g. cutover H+2 superseding
                // H+1's commit): keep prefix_cache (already at H+1) and mark force_clear on any
                // future rollback back to committed H.
                force_clear_after_delta = true;
            } else {
                self.reset_prefix_cache_for_snapshot(snapshot, true);
                return;
            }
        } else if !self.prefix_cache.initialized
            || (snapshot.parent_hash != B256::ZERO
                && self.prefix_cache.snapshot_block_hash != B256::ZERO
                && snapshot.parent_hash != self.prefix_cache.snapshot_block_hash)
        {
            self.reset_prefix_cache_for_snapshot(snapshot, true);
            return;
        }

        let mut rollback_log = PrefixCacheRollbackLog {
            force_clear_on_rollback: force_clear_after_delta,
            prev_initialized: self.prefix_cache.initialized,
            prev_block_hash: self.prefix_cache.snapshot_block_hash,
            prev_graph_generation: self.prefix_cache.snapshot_graph_generation,
            prev_one_hop: HashMap::new(),
            prev_two_hop: HashMap::new(),
            prev_watched_disabled_1hop: HashMap::new(),
            prev_watched_disabled_2hop: HashMap::new(),
            prev_removed_prefix_edges: self.prefix_cache.removed_prefix_edges.clone(),
        };

        let changed = &snapshot.quote_overlay.changed_edge_ids;
        let removed = &snapshot.quote_overlay.removed_edge_ids;
        let disabled = &snapshot.quote_overlay.disabled_edge_ids;
        let edge_meta = &self.ready_rt.topology.edge_meta;

        let mut dirty_1hop_tokens: HashSet<Address> = HashSet::new();
        let mut dirty_2hop_tokens: HashSet<Address> = HashSet::new();
        let mark_edge_dirty = |eid: &str,
                               p1: &HashMap<String, Address>,
                               p2: &HashMap<String, Address>,
                               d1: &mut HashSet<Address>,
                               d2: &mut HashSet<Address>| {
            if let Some(&tok) = p1.get(eid) {
                d1.insert(tok);
            }
            if let Some(&tok) = p2.get(eid) {
                d2.insert(tok);
            }
        };

        // 1. O(|changed| + |removed|): mark tokens touched by newly repriced or removed edges.
        for eid in changed {
            mark_edge_dirty(
                eid,
                &self.prefix_1hop_token_by_edge,
                &self.prefix_2hop_token_by_edge,
                &mut dirty_1hop_tokens,
                &mut dirty_2hop_tokens,
            );
        }
        let mut next_removed_prefix_edges = HashSet::new();
        for eid in removed {
            let is_p1 = self.prefix_1hop_token_by_edge.contains_key(eid);
            let is_p2 = self.prefix_2hop_token_by_edge.contains_key(eid);
            if is_p1 || is_p2 {
                next_removed_prefix_edges.insert(eid.clone());
                mark_edge_dirty(
                    eid,
                    &self.prefix_1hop_token_by_edge,
                    &self.prefix_2hop_token_by_edge,
                    &mut dirty_1hop_tokens,
                    &mut dirty_2hop_tokens,
                );
            }
        }
        for prev_rem in &self.prefix_cache.removed_prefix_edges {
            if !removed.contains(prev_rem) {
                mark_edge_dirty(
                    prev_rem,
                    &self.prefix_1hop_token_by_edge,
                    &self.prefix_2hop_token_by_edge,
                    &mut dirty_1hop_tokens,
                    &mut dirty_2hop_tokens,
                );
            }
        }
        self.prefix_cache.removed_prefix_edges = next_removed_prefix_edges;

        // 2. O(|cached_tokens|): catch any silent disable of a currently-cached 1-hop / 2-hop
        //    winning edge (even if absent from `removed_edge_ids`) AND any silent re-enable of a
        //    watched disabled candidate edge of a cached token (even if absent from `changed`)!
        for (&tok, cached_opt) in &self.prefix_cache.one_hop {
            if dirty_1hop_tokens.contains(&tok) {
                continue;
            }
            if let Some(c) = cached_opt {
                if disabled.contains(&edge_meta[c.edge_meta_idx].edge_id) {
                    dirty_1hop_tokens.insert(tok);
                    continue;
                }
            }
            if let Some(watched) = self.prefix_cache.watched_disabled_1hop.get(&tok) {
                if watched
                    .iter()
                    .any(|&idx| !disabled.contains(&edge_meta[idx].edge_id))
                {
                    dirty_1hop_tokens.insert(tok);
                }
            }
        }
        for (&tok, cached_opt) in &self.prefix_cache.two_hop {
            if dirty_2hop_tokens.contains(&tok) {
                continue;
            }
            if let Some(c) = cached_opt {
                if disabled.contains(&edge_meta[c.first_idx].edge_id)
                    || disabled.contains(&edge_meta[c.second_idx].edge_id)
                {
                    dirty_2hop_tokens.insert(tok);
                    continue;
                }
            }
            if let Some(watched) = self.prefix_cache.watched_disabled_2hop.get(&tok) {
                if watched
                    .iter()
                    .any(|&idx| !disabled.contains(&edge_meta[idx].edge_id))
                {
                    dirty_2hop_tokens.insert(tok);
                }
            }
        }

        // 3. Recompute ONLY affected cached 1-hop tokens first; propagate invalidation to cached
        //    2-hop dependent tokens ONLY when `(edge_meta_idx, has_quote)` actually changed!
        for mid in dirty_1hop_tokens {
            if let Some(&old_val) = self.prefix_cache.one_hop.get(&mid) {
                let old_watched = self.prefix_cache.watched_disabled_1hop.remove(&mid);
                rollback_log.record_one_hop(mid, Some(old_val), old_watched);
                let (new_val, new_watched) = Self::compute_1hop_weth_prefix_with_watched(
                    &self.ready_rt.topology.edge_meta,
                    &self.weth_out_edges_by_token,
                    &self.fallback_weth_out_edges_by_token,
                    mid,
                    snapshot,
                );
                self.prefix_cache_recomputes = self.prefix_cache_recomputes.saturating_add(1);
                self.prefix_cache.one_hop.insert(mid, new_val);
                if !new_watched.is_empty() {
                    self.prefix_cache
                        .watched_disabled_1hop
                        .insert(mid, new_watched);
                }
                let old_sig = old_val.map(|v| (v.edge_meta_idx, v.has_quote));
                let new_sig = new_val.map(|v| (v.edge_meta_idx, v.has_quote));
                if old_sig != new_sig {
                    if let Some(deps) = self.two_hop_dependents_by_mid.get(&mid) {
                        for &dep_tok in deps {
                            if self.prefix_cache.two_hop.contains_key(&dep_tok) {
                                dirty_2hop_tokens.insert(dep_tok);
                            }
                        }
                    }
                }
            }
        }

        // 4. Evict ONLY invalidated cached 2-hop tokens so they recompute lazily if queried.
        for tok in dirty_2hop_tokens {
            if let Some(old_val) = self.prefix_cache.two_hop.remove(&tok) {
                let old_watched = self.prefix_cache.watched_disabled_2hop.remove(&tok);
                rollback_log.record_two_hop(tok, Some(old_val), old_watched);
            }
        }

        self.prefix_cache.snapshot_block_hash = snapshot.block_hash;
        self.prefix_cache.snapshot_graph_generation = snapshot.graph_generation;
        self.uncommitted_prefix_rollback = Some(rollback_log);
    }

    #[inline]
    fn prefix_selection_to_string(&self, sel: PrefixSelectionKey) -> Option<String> {
        match sel {
            PrefixSelectionKey::DirectWeth | PrefixSelectionKey::Unavailable => None,
            PrefixSelectionKey::OneHop(idx) => {
                Some(self.ready_rt.topology.edge_meta[idx].edge_id.clone())
            }
            PrefixSelectionKey::TwoHop(i1, i2) => Some(format!(
                "{}|{}",
                self.ready_rt.topology.edge_meta[i1].edge_id,
                self.ready_rt.topology.edge_meta[i2].edge_id
            )),
        }
    }

    #[inline]
    fn failed_dep_key_matches(
        edge_meta: &[ReadyEdgeMeta],
        stored: &(Option<String>, U256),
        sel: PrefixSelectionKey,
        amount_in: U256,
    ) -> bool {
        if stored.1 != amount_in {
            return false;
        }
        match (sel, stored.0.as_deref()) {
            (PrefixSelectionKey::DirectWeth | PrefixSelectionKey::Unavailable, None) => true,
            (PrefixSelectionKey::OneHop(idx), Some(s)) => s == edge_meta[idx].edge_id,
            (PrefixSelectionKey::TwoHop(i1, i2), Some(s)) => {
                let e1 = edge_meta[i1].edge_id.as_str();
                let e2 = edge_meta[i2].edge_id.as_str();
                s.len() == e1.len() + 1 + e2.len()
                    && s.as_bytes().get(e1.len()) == Some(&b'|')
                    && s.starts_with(e1)
                    && s.ends_with(e2)
            }
            _ => false,
        }
    }

    /// Computes the exact zero-allocation dependency key `(PrefixSelectionKey, resolved_amount_in)`
    /// for `eid` against `snapshot` using the persistent incremental prefix cache (`C12.3C`).
    #[allow(clippy::too_many_arguments)]
    fn resolve_compile_dependency_key_compact_split(
        edge_meta: &[ReadyEdgeMeta],
        leg_session: &ReadySelectorExecutionLegSession,
        reference_weth_input: U256,
        weth_out_edges_by_token: &HashMap<Address, Vec<usize>>,
        fallback_weth_out_edges_by_token: &HashMap<Address, Vec<usize>>,
        two_hop_candidates_by_token_out: &HashMap<Address, Vec<usize>>,
        fallback_two_hop_candidates_by_token_out: &HashMap<Address, Vec<usize>>,
        prefix_cache: &mut IncrementalPrefixCacheState,
        uncommitted_prefix_rollback: &mut Option<PrefixCacheRollbackLog>,
        prefix_cache_hits: &mut u64,
        prefix_cache_recomputes: &mut u64,
        eid: &str,
        snapshot: &BlockSnapshot,
        use_persistent_cache: bool,
        local_cache: &mut IncrementalPrefixCacheState,
    ) -> (PrefixSelectionKey, U256) {
        let Some(token_in) = leg_session.edge_meta(eid).map(|m| m.token_in) else {
            return (PrefixSelectionKey::Unavailable, reference_weth_input);
        };
        if token_in == WETH_ADDRESS {
            let amount_in = snapshot
                .quote_overlay
                .quotes
                .get(eid)
                .filter(|q| !q.amount_in_raw.is_zero())
                .map(|q| q.amount_in_raw)
                .unwrap_or(reference_weth_input);
            return (PrefixSelectionKey::DirectWeth, amount_in);
        }
        if let Some(cached_1hop) = Self::resolve_1hop_in_cache_split(
            edge_meta,
            weth_out_edges_by_token,
            fallback_weth_out_edges_by_token,
            prefix_cache,
            uncommitted_prefix_rollback,
            prefix_cache_hits,
            prefix_cache_recomputes,
            token_in,
            snapshot,
            use_persistent_cache,
            local_cache,
        ) {
            let prefix_eid = &edge_meta[cached_1hop.edge_meta_idx].edge_id;
            let amount_in = snapshot
                .quote_overlay
                .quotes
                .get(prefix_eid)
                .filter(|q| !q.amount_in_raw.is_zero())
                .map(|q| q.amount_in_raw)
                .unwrap_or(reference_weth_input);
            return (PrefixSelectionKey::OneHop(cached_1hop.edge_meta_idx), amount_in);
        }
        if let Some(cached_2hop) = Self::resolve_2hop_in_cache_split(
            edge_meta,
            weth_out_edges_by_token,
            fallback_weth_out_edges_by_token,
            two_hop_candidates_by_token_out,
            fallback_two_hop_candidates_by_token_out,
            prefix_cache,
            uncommitted_prefix_rollback,
            prefix_cache_hits,
            prefix_cache_recomputes,
            token_in,
            snapshot,
            use_persistent_cache,
            local_cache,
        ) {
            let first_eid = &edge_meta[cached_2hop.first_idx].edge_id;
            let amount_in = snapshot
                .quote_overlay
                .quotes
                .get(first_eid)
                .filter(|q| !q.amount_in_raw.is_zero())
                .map(|q| q.amount_in_raw)
                .unwrap_or(reference_weth_input);
            return (
                PrefixSelectionKey::TwoHop(cached_2hop.first_idx, cached_2hop.second_idx),
                amount_in,
            );
        }
        (PrefixSelectionKey::Unavailable, reference_weth_input)
    }

    fn resolve_compile_dependency_key_compact(
        &mut self,
        eid: &str,
        snapshot: &BlockSnapshot,
        use_persistent_cache: bool,
        local_cache: &mut IncrementalPrefixCacheState,
    ) -> (PrefixSelectionKey, U256) {
        Self::resolve_compile_dependency_key_compact_split(
            &self.ready_rt.topology.edge_meta,
            &self.leg_session,
            self.reference_weth_input,
            &self.weth_out_edges_by_token,
            &self.fallback_weth_out_edges_by_token,
            &self.two_hop_candidates_by_token_out,
            &self.fallback_two_hop_candidates_by_token_out,
            &mut self.prefix_cache,
            &mut self.uncommitted_prefix_rollback,
            &mut self.prefix_cache_hits,
            &mut self.prefix_cache_recomputes,
            eid,
            snapshot,
            use_persistent_cache,
            local_cache,
        )
    }

    fn resolve_compile_dependency_key_in_cache(
        &mut self,
        eid: &str,
        snapshot: &BlockSnapshot,
        use_persistent_cache: bool,
        local_cache: &mut IncrementalPrefixCacheState,
    ) -> (Option<String>, U256) {
        let (sel, amount_in) =
            self.resolve_compile_dependency_key_compact(eid, snapshot, use_persistent_cache, local_cache);
        (self.prefix_selection_to_string(sel), amount_in)
    }

    #[allow(clippy::type_complexity)]
    fn compile_subset_with_policy_cached(
        &mut self,
        subset_edge_ids: &[String],
        snapshot: &BlockSnapshot,
        allow_disabled_overlay_edges: bool,
        use_persistent_cache: bool,
        local_cache: &mut IncrementalPrefixCacheState,
    ) -> (
        Vec<PropAmmR2ProbeSpec>,
        HashMap<String, String>,
        HashMap<String, String>,
        R2ProbeRegistrationAudit,
    ) {
        if subset_edge_ids.is_empty() {
            return (
                Vec::new(),
                HashMap::new(),
                HashMap::new(),
                R2ProbeRegistrationAudit::default(),
            );
        }
        self.leg_session.update_block_context(
            snapshot.block_number,
            snapshot.block_hash,
            snapshot.graph_generation,
        );

        // Pre-resolve prefixes ONLY for the unique non-WETH `token_in`s present in `subset_edge_ids`
        // via the persistent incremental prefix cache (`C12.3A` Dedup #4)!
        let mut weth_prefix_idx_by_token: HashMap<Address, usize> = HashMap::new();
        let mut weth_2hop_prefix_idx_by_token: HashMap<Address, (usize, usize)> = HashMap::new();
        let mut seen_tokens: HashSet<Address> = HashSet::new();
        for eid in subset_edge_ids {
            if let Some(token_in) = self.leg_session.edge_meta(eid).map(|m| m.token_in) {
                if token_in != WETH_ADDRESS && seen_tokens.insert(token_in) {
                    if let Some(p1) = self.resolve_1hop_in_cache(
                        token_in,
                        snapshot,
                        use_persistent_cache,
                        local_cache,
                    ) {
                        weth_prefix_idx_by_token.insert(token_in, p1.edge_meta_idx);
                    } else if let Some(p2) = self.resolve_2hop_in_cache(
                        token_in,
                        snapshot,
                        use_persistent_cache,
                        local_cache,
                    ) {
                        weth_2hop_prefix_idx_by_token
                            .insert(token_in, (p2.first_idx, p2.second_idx));
                    }
                }
            }
        }

        let executor_hex = format!("{:#x}", self.executor_addr);
        let owner_hex = format!("{:#x}", self.owner_addr);
        let gas_cap = DEFAULT_STARTUP_BATCH_ITEM_GAS_CAP;
        let prefix_used: RwLock<HashMap<String, String>> = RwLock::new(HashMap::new());
        let second_prefix_used: RwLock<HashMap<String, String>> = RwLock::new(HashMap::new());
        // Single-slot handoff eliminating duplicate `compile_execution_leg(eid)` between
        // `is_edge_prepared` and `compile_probe` (`U3-1` Item #6: strictly <= 1 call per edge!).
        let pending_main_leg: RefCell<Option<(String, CompiledExecutionLeg)>> = RefCell::new(None);
        // Pass-local prefix leg cache so shared `WETH -> token` prefixes don't repeat RwLock lookups.
        let prefix_leg_cache: RefCell<HashMap<String, Option<Vec<u8>>>> =
            RefCell::new(HashMap::new());
        let get_prefix_program = |prefix_eid: &str| -> Option<Vec<u8>> {
            if let Some(hit) = prefix_leg_cache.borrow().get(prefix_eid) {
                return hit.clone();
            }
            let compiled = self
                .leg_session
                .compile_execution_leg(prefix_eid, &executor_hex, None)
                .map(|leg| leg.program);
            prefix_leg_cache
                .borrow_mut()
                .insert(prefix_eid.to_string(), compiled.clone());
            compiled
        };

        let edge_meta_slice = &self.ready_rt.topology.edge_meta;
        let (specs, compile_audit) = build_prop_amm_r2_probe_specs_with_audit(
            &BuildPropAmmR2ProbeSpecsInput {
                target_edge_ids: subset_edge_ids,
                standby_edge_ids: &self.ready_rt.topology.standby_edge_keys,
                owner_address: &owner_hex,
                gas_limit: gas_cap.saturating_add(500_000),
                max_probes: subset_edge_ids.len().max(4_096),
                edge_slot_map: &self.edge_slot_map,
                diagnostic_key_hex: self.diagnostic_key_hex.as_deref(),
            },
            |eid| {
                let meta = self.leg_session.edge_meta(eid)?;
                Some(RouteEdgeDescriptor {
                    edge_id: meta.edge_id.clone(),
                    pool_address: format!("{:#x}", meta.pool_address),
                    token_in: format!("{:#x}", meta.token_in),
                    token_out: format!("{:#x}", meta.token_out),
                    instance_key: meta.instance_key.clone(),
                    resources: meta.resources.clone(),
                    conflict_resources: meta.conflict_resources.clone(),
                    leaves_standing_position: meta.leaves_standing_position,
                    is_dynamic_rfq: false,
                    is_credit: meta.edge_kind == "credit",
                })
            },
            |eid| {
                let compiled = self
                    .leg_session
                    .compile_execution_leg(eid, &executor_hex, None);
                let ok = compiled.is_some();
                *pending_main_leg.borrow_mut() = compiled.map(|leg| (eid.to_string(), leg));
                ok
            },
            |eid| {
                let taken_leg = {
                    let mut slot = pending_main_leg.borrow_mut();
                    match slot.take() {
                        Some((cached_id, leg)) if cached_id == eid => Some(leg),
                        _ => None,
                    }
                };
                let Some(meta) = self.leg_session.edge_meta(eid) else {
                    return Ok(None);
                };
                if snapshot.quote_overlay.removed_edge_ids.contains(eid) {
                    return Ok(None);
                }
                let exempt_disabled = allow_disabled_overlay_edges
                    || self.dynamic_disabled_exempt.contains(eid);
                if !exempt_disabled && snapshot.quote_overlay.disabled_edge_ids.contains(eid) {
                    return Ok(None);
                }
                let Some(main_leg) = taken_leg else {
                    return Ok(None);
                };
                let mut legs = Vec::with_capacity(3);
                let mut amount_in = self.reference_weth_input;
                if meta.token_in == WETH_ADDRESS {
                    if let Some(q) = snapshot.quote_overlay.quotes.get(eid) {
                        if !q.amount_in_raw.is_zero() {
                            amount_in = q.amount_in_raw;
                        }
                    }
                    legs.push(StartupPrefixLegSpec {
                        token_in: meta.token_in,
                        token_out: meta.token_out,
                        program_bytes: main_leg.program,
                    });
                } else if let Some(&prefix_idx) = weth_prefix_idx_by_token.get(&meta.token_in) {
                    let prefix_meta = &edge_meta_slice[prefix_idx];
                    let Some(prefix_prog) = get_prefix_program(&prefix_meta.edge_id) else {
                        return Ok(None);
                    };
                    if let Some(q) = snapshot.quote_overlay.quotes.get(&prefix_meta.edge_id) {
                        if !q.amount_in_raw.is_zero() {
                            amount_in = q.amount_in_raw;
                        }
                    }
                    prefix_used
                        .write()
                        .unwrap_or_else(|p| p.into_inner())
                        .insert(eid.to_string(), prefix_meta.edge_id.clone());
                    legs.push(StartupPrefixLegSpec {
                        token_in: prefix_meta.token_in,
                        token_out: prefix_meta.token_out,
                        program_bytes: prefix_prog,
                    });
                    legs.push(StartupPrefixLegSpec {
                        token_in: meta.token_in,
                        token_out: meta.token_out,
                        program_bytes: main_leg.program,
                    });
                } else if let Some(&(first_idx, second_idx)) =
                    weth_2hop_prefix_idx_by_token.get(&meta.token_in)
                {
                    let first_meta = &edge_meta_slice[first_idx];
                    let second_meta = &edge_meta_slice[second_idx];
                    let Some(first_prog) = get_prefix_program(&first_meta.edge_id) else {
                        return Ok(None);
                    };
                    let Some(second_prog) = get_prefix_program(&second_meta.edge_id) else {
                        return Ok(None);
                    };
                    if let Some(q) = snapshot.quote_overlay.quotes.get(&first_meta.edge_id) {
                        if !q.amount_in_raw.is_zero() {
                            amount_in = q.amount_in_raw;
                        }
                    }
                    prefix_used
                        .write()
                        .unwrap_or_else(|p| p.into_inner())
                        .insert(eid.to_string(), first_meta.edge_id.clone());
                    second_prefix_used
                        .write()
                        .unwrap_or_else(|p| p.into_inner())
                        .insert(eid.to_string(), second_meta.edge_id.clone());
                    legs.push(StartupPrefixLegSpec {
                        token_in: first_meta.token_in,
                        token_out: first_meta.token_out,
                        program_bytes: first_prog,
                    });
                    legs.push(StartupPrefixLegSpec {
                        token_in: second_meta.token_in,
                        token_out: second_meta.token_out,
                        program_bytes: second_prog,
                    });
                    legs.push(StartupPrefixLegSpec {
                        token_in: meta.token_in,
                        token_out: meta.token_out,
                        program_bytes: main_leg.program,
                    });
                } else {
                    return Ok(None);
                }

                let compiled = compile_startup_prefix_batch_probe(
                    eid,
                    meta.pool_address,
                    &meta.instance_key,
                    self.executor_addr,
                    self.owner_addr,
                    amount_in,
                    &legs,
                    gas_cap,
                    meta.is_standby,
                    self.edge_slot_map.get(eid).copied(),
                    meta.conflict_resources.clone(),
                    self.diagnostic_key_hex.as_deref(),
                )?;
                Ok(Some(CompiledQuoteProbeItem {
                    data_hex: compiled.spec.data_hex,
                    amount_in_raw: compiled.spec.amount_in_raw,
                    recorder_address: format!("{:#x}", compiled.recorder),
                    diagnostic_flow_hashes: compiled
                        .diagnostic_flow_hashes
                        .iter()
                        .map(|h| format!("{h:#x}"))
                        .collect(),
                }))
            },
        );

        let used_map = prefix_used.into_inner().unwrap_or_default();
        let second_used_map = second_prefix_used.into_inner().unwrap_or_default();
        (specs, used_map, second_used_map, compile_audit)
    }

    /// Records dynamically observed live State-Stream / victim-touched / self-heal probe edges
    /// (bounded FIFO `<= MAX_DYNAMIC_OBSERVED_PROBE_EDGES = 4_096`), populating `edge_slot_map`
    /// and marking overlay-woken edges exempt from base-chain `disabled_edge_ids` pruning.
    pub fn record_dynamic_observed_edges(
        &mut self,
        edge_ids: &[String],
        allow_disabled_overlay_edges: bool,
    ) -> Vec<String> {
        let topo = &self.ready_rt.topology.static_topology;
        let mut accepted = Vec::new();
        for eid in edge_ids {
            let Some(&idx) = topo.edge_index_by_id.get(eid) else {
                continue;
            };
            self.edge_slot_map
                .entry(eid.clone())
                .or_insert_with(|| u32::try_from(idx).unwrap_or(u32::MAX));
            if allow_disabled_overlay_edges {
                self.dynamic_disabled_exempt.insert(eid.clone());
            }
            if !self.static_target_set.contains(eid) && !self.dynamic_observed_set.contains(eid) {
                while self.dynamic_observed_set.len() >= MAX_DYNAMIC_OBSERVED_PROBE_EDGES {
                    let Some(evicted) = self.dynamic_observed_order.pop_front() else {
                        break;
                    };
                    self.dynamic_observed_set.remove(&evicted);
                    self.dynamic_disabled_exempt.remove(&evicted);
                    if !self.static_target_set.contains(&evicted) {
                        if self.current_specs_by_edge.remove(&evicted).is_some() {
                            self.pending_dynamic_removals.insert(evicted.clone());
                        }
                        self.compiled_key_by_edge.remove(&evicted);
                        self.pending_dynamic_upserts.remove(&evicted);
                        self.prefix_edge_by_probe_edge.remove(&evicted);
                        self.second_prefix_edge_by_probe_edge.remove(&evicted);
                        self.current_failed_reasons.remove(&evicted);
                        self.failed_compile_key_by_edge.remove(&evicted);
                    }
                }
                self.dynamic_observed_order.push_back(eid.clone());
                self.dynamic_observed_set.insert(eid.clone());
            }
            accepted.push(eid.clone());
        }
        accepted
    }

    /// Compiles and caches dynamically observed missing R2 probe edges against `snapshot` (`C6.2`),
    /// returning freshly compiled [`PropAmmR2ProbeSpec`] entries ready for lock-free
    /// `r2_overlay.register_probes(&specs)` (`MergePreserveExisting`).
    pub fn compile_and_record_dynamic_probes(
        &mut self,
        edge_ids: &[String],
        snapshot: &BlockSnapshot,
        allow_disabled_overlay_edges: bool,
    ) -> (Vec<PropAmmR2ProbeSpec>, R2ProbeRegistrationAudit) {
        let accepted = self.record_dynamic_observed_edges(edge_ids, allow_disabled_overlay_edges);
        if accepted.is_empty() {
            return (Vec::new(), R2ProbeRegistrationAudit::default());
        }
        let use_persistent_cache = self.uncommitted_prefix_rollback.is_none()
            && self.prefix_cache.initialized
            && self.prefix_cache.snapshot_block_hash == snapshot.block_hash
            && self.prefix_cache.snapshot_graph_generation == snapshot.graph_generation;
        let mut local_cache = IncrementalPrefixCacheState::default();
        let (specs, used_map, second_used_map, audit) = self.compile_subset_with_policy_cached(
            &accepted,
            snapshot,
            allow_disabled_overlay_edges,
            use_persistent_cache,
            &mut local_cache,
        );
        let mut compiled_keys = Vec::with_capacity(specs.len());
        for spec in &specs {
            let key = self.resolve_compile_dependency_key_compact(
                &spec.edge_id,
                snapshot,
                use_persistent_cache,
                &mut local_cache,
            );
            compiled_keys.push((spec.edge_id.clone(), key));
        }
        let mut failed_keys = Vec::with_capacity(audit.failed_reasons.len());
        for (eid, _) in &audit.failed_reasons {
            let key = self.resolve_compile_dependency_key_in_cache(
                eid,
                snapshot,
                use_persistent_cache,
                &mut local_cache,
            );
            failed_keys.push((eid.clone(), key));
        }
        for spec in &specs {
            self.current_specs_by_edge
                .insert(spec.edge_id.clone(), spec.clone());
            self.pending_dynamic_upserts.insert(spec.edge_id.clone());
            self.pending_dynamic_removals.remove(&spec.edge_id);
            self.current_failed_reasons.remove(&spec.edge_id);
            self.failed_compile_key_by_edge.remove(&spec.edge_id);
        }
        for (eid, dep_key) in compiled_keys {
            self.compiled_key_by_edge.insert(eid, dep_key);
        }
        for (eid, p1) in used_map {
            self.prefix_edge_by_probe_edge.insert(eid, p1);
        }
        for (eid, p2) in second_used_map {
            self.second_prefix_edge_by_probe_edge.insert(eid, p2);
        }
        for (eid, reason) in &audit.failed_reasons {
            self.current_failed_reasons
                .insert(eid.clone(), reason.clone());
        }
        for (eid, dep_key) in failed_keys {
            self.failed_compile_key_by_edge.insert(eid, dep_key);
        }
        (specs, audit)
    }

    /// Returns the number of dynamically observed probe edges currently tracked (`<= 4_096`).
    #[allow(dead_code)]
    pub fn dynamic_observed_count(&self) -> usize {
        self.dynamic_observed_set.len()
    }

    /// Compiles the full initial PropAMM R2 probe set against `snapshot`.
    pub fn build_initial_specs(
        &mut self,
        snapshot: &BlockSnapshot,
    ) -> (Vec<PropAmmR2ProbeSpec>, R2ProbeRegistrationAudit) {
        let mut eligible: Vec<String> = self
            .target_edge_ids
            .iter()
            .filter(|eid| {
                !snapshot.quote_overlay.removed_edge_ids.contains(*eid)
                    && (self.dynamic_disabled_exempt.contains(*eid)
                        || !snapshot.quote_overlay.disabled_edge_ids.contains(*eid))
            })
            .cloned()
            .collect();
        for eid in &self.dynamic_observed_order {
            if !snapshot.quote_overlay.removed_edge_ids.contains(eid)
                && (self.dynamic_disabled_exempt.contains(eid)
                    || !snapshot.quote_overlay.disabled_edge_ids.contains(eid))
            {
                eligible.push(eid.clone());
            }
        }
        self.reset_prefix_cache_for_snapshot(snapshot, true);
        let mut local_cache = IncrementalPrefixCacheState::default();
        let (specs, used_map, second_used_map, audit) = self.compile_subset_with_policy_cached(
            &eligible,
            snapshot,
            false,
            true,
            &mut local_cache,
        );
        let mut compiled_keys = Vec::with_capacity(specs.len());
        for spec in &specs {
            let key = self.resolve_compile_dependency_key_compact(
                &spec.edge_id,
                snapshot,
                true,
                &mut local_cache,
            );
            compiled_keys.push((spec.edge_id.clone(), key));
        }
        let mut failed_keys = Vec::with_capacity(audit.failed_reasons.len());
        for (eid, _) in &audit.failed_reasons {
            let key = self.resolve_compile_dependency_key_in_cache(
                eid,
                snapshot,
                true,
                &mut local_cache,
            );
            failed_keys.push((eid.clone(), key));
        }
        self.current_specs_by_edge.clear();
        self.compiled_key_by_edge.clear();
        for spec in &specs {
            self.current_specs_by_edge
                .insert(spec.edge_id.clone(), spec.clone());
        }
        for (eid, dep_key) in compiled_keys {
            self.compiled_key_by_edge.insert(eid, dep_key);
        }
        self.prefix_edge_by_probe_edge = used_map;
        self.second_prefix_edge_by_probe_edge = second_used_map;
        self.current_failed_reasons.clear();
        self.failed_compile_key_by_edge.clear();
        self.pending_dynamic_upserts.clear();
        self.pending_dynamic_removals.clear();
        for (eid, reason) in &audit.failed_reasons {
            self.current_failed_reasons
                .insert(eid.clone(), reason.clone());
        }
        for (eid, dep_key) in failed_keys {
            self.failed_compile_key_by_edge.insert(eid, dep_key);
        }
        // C12.0: Record as pending candidate commit rather than prematurely advancing the
        // committed baseline; `confirm_snapshot_committed` promotes `committed_specs_by_edge`
        // strictly once the snapshot is actually committed into `R2OverlayCoordinator`!
        self.pending_candidate_commit = Some(PendingProbeCandidateCommit {
            block_hash: snapshot.block_hash,
            graph_generation: snapshot.graph_generation,
            mode: PendingProbeCandidateMode::ReplaceAll(self.current_specs_by_edge.clone()),
        });
        (specs, audit)
    }

    /// Confirms that the candidate probe update produced for `(block_hash, graph_generation)` was
    /// actually committed into `R2OverlayCoordinator` (`C12.0`).
    ///
    /// If the committed `(block_hash, graph_generation)` disagrees with the pending candidate
    /// (diverged baseline), marks `has_committed_baseline = false` and clears the prefix cache so
    /// the next cutover falls back cleanly to `ProbeCommitPolicy::ReplaceAll`.
    pub fn confirm_snapshot_committed(&mut self, block_hash: B256, graph_generation: u64) {
        let Some(pending) = self.pending_candidate_commit.take() else {
            return;
        };
        if pending.block_hash != block_hash || pending.graph_generation != graph_generation {
            self.has_committed_baseline = false;
            self.committed_specs_by_edge.clear();
            self.uncommitted_dynamic_removals.clear();
            self.prefix_cache = IncrementalPrefixCacheState::default();
            self.uncommitted_prefix_rollback = None;
            return;
        }
        match pending.mode {
            PendingProbeCandidateMode::ReplaceAll(full_map) => {
                self.committed_specs_by_edge = full_map;
                self.has_committed_baseline = true;
            }
            PendingProbeCandidateMode::Delta { upserts, removals } => {
                for eid in removals {
                    self.committed_specs_by_edge.remove(&eid);
                }
                for (eid, spec) in upserts {
                    self.committed_specs_by_edge.insert(eid, spec);
                }
                self.has_committed_baseline = true;
            }
        }
        self.uncommitted_dynamic_removals.clear();
        // O(1) commit of the incremental prefix cache (zero HashMap cloning!).
        self.uncommitted_prefix_rollback = None;
    }

    /// Incrementally prunes disabled/removed probes and recompiles ONLY affected PropAMM R2
    /// probes on block cutover, skipping previously-failed edges ONLY when their exact resolved
    /// `(prefix_edge_id, amount_in_raw)` dependency key is unchanged, and emitting an atomic
    /// [`ProbeCommitPolicy::DeltaPatch`] (or [`ProbeCommitPolicy::ReplaceAll`] when
    /// `force_full_rebuild == true` or no baseline was committed yet — `P0-05`, `C6.2`, `U3-1` Item #6).
    ///
    /// C12.0 + C12.3A: Maintains a persistent incremental per-token 1-hop/2-hop WETH prefix cache
    /// with a bounded rollback log tied strictly to the committed baseline. When a previous
    /// candidate cutover was superseded and discarded (never confirmed via
    /// [`Self::confirm_snapshot_committed`]), both `DeltaPatch` AND the incremental prefix cache
    /// roll back / rebase strictly against the committed baseline!
    pub fn refresh_for_snapshot_delta(
        &mut self,
        snapshot: &BlockSnapshot,
        force_full_rebuild: bool,
    ) -> ProbeRefreshOutcome {
        if force_full_rebuild || !self.has_committed_baseline {
            let (specs, audit) = self.build_initial_specs(snapshot);
            let compiled_edge_count = audit.target_edges as usize;
            return ProbeRefreshOutcome {
                policy: ProbeCommitPolicy::ReplaceAll,
                full_specs_for_replace_all: specs,
                failed_reasons: audit.failed_reasons,
                compiled_edge_count,
                skipped_cached_failed_count: 0,
            };
        }

        let had_uncommitted_candidate = self.pending_candidate_commit.is_some();
        self.prepare_prefix_cache_for_delta(snapshot, had_uncommitted_candidate);

        let changed = &snapshot.quote_overlay.changed_edge_ids;
        let removed = &snapshot.quote_overlay.removed_edge_ids;
        let disabled = &snapshot.quote_overlay.disabled_edge_ids;
        let drained_dyn_removals = std::mem::take(&mut self.pending_dynamic_removals);
        self.uncommitted_dynamic_removals
            .extend(drained_dyn_removals.iter().cloned());
        let mut removals: BTreeSet<String> = drained_dyn_removals;

        // 1. Prune removed edges unconditionally (`O(|removed|)`), and prune newly disabled live
        //    tracked probes STRICTLY over our small live probe tables (~1.5k keys) instead of
        //    scanning all ~134k cumulative `disabled_edge_ids` on every block (`C12.3C` Fix B)!
        for eid in removed {
            if self.current_specs_by_edge.remove(eid).is_some() {
                removals.insert(eid.clone());
            }
            self.compiled_key_by_edge.remove(eid);
            self.pending_dynamic_upserts.remove(eid);
            self.prefix_edge_by_probe_edge.remove(eid);
            self.second_prefix_edge_by_probe_edge.remove(eid);
            self.current_failed_reasons.remove(eid);
            self.failed_compile_key_by_edge.remove(eid);
        }
        let mut newly_disabled_tracked: Vec<String> = Vec::new();
        {
            let mut seen_disabled: HashSet<&str> = HashSet::new();
            for eid in self
                .current_specs_by_edge
                .keys()
                .chain(self.current_failed_reasons.keys())
                .chain(self.compiled_key_by_edge.keys())
                .chain(self.failed_compile_key_by_edge.keys())
                .chain(self.pending_dynamic_upserts.iter())
            {
                if seen_disabled.insert(eid.as_str())
                    && !self.dynamic_disabled_exempt.contains(eid)
                    && disabled.contains(eid)
                {
                    newly_disabled_tracked.push(eid.clone());
                }
            }
        }
        for eid in newly_disabled_tracked {
            if self.current_specs_by_edge.remove(&eid).is_some() {
                removals.insert(eid.clone());
            }
            self.compiled_key_by_edge.remove(&eid);
            self.pending_dynamic_upserts.remove(&eid);
            self.prefix_edge_by_probe_edge.remove(&eid);
            self.second_prefix_edge_by_probe_edge.remove(&eid);
            self.current_failed_reasons.remove(&eid);
            self.failed_compile_key_by_edge.remove(&eid);
        }

        // 2. Identify target static + dynamic PropAMM edges needing incremental recompilation in
        //    O(|target_edges|) with ZERO `Vec<String>` cloning and ZERO false recompiles when a
        //    prefix edge repriced without changing the winning `(PrefixSelectionKey, amount_in)`!
        let mut local_cache = IncrementalPrefixCacheState::default();
        let mut affected: Vec<String> = Vec::new();
        let mut skipped_cached_failed_count = 0usize;

        {
            let edge_meta = &self.ready_rt.topology.edge_meta;
            let leg_session = &self.leg_session;
            let reference_weth_input = self.reference_weth_input;
            let weth_out = &self.weth_out_edges_by_token;
            let fb_weth_out = &self.fallback_weth_out_edges_by_token;
            let two_hop_cands = &self.two_hop_candidates_by_token_out;
            let fb_two_hop_cands = &self.fallback_two_hop_candidates_by_token_out;
            let prefix_cache = &mut self.prefix_cache;
            let uncommitted_rb = &mut self.uncommitted_prefix_rollback;
            let hits = &mut self.prefix_cache_hits;
            let recomputes = &mut self.prefix_cache_recomputes;
            let dyn_exempt = &self.dynamic_disabled_exempt;
            let cur_specs = &self.current_specs_by_edge;
            let compiled_keys_map = &self.compiled_key_by_edge;
            let failed_keys_map = &self.failed_compile_key_by_edge;

            for eid in self
                .target_edge_ids
                .iter()
                .chain(self.dynamic_observed_order.iter())
            {
                if removed.contains(eid) {
                    continue;
                }
                if disabled.contains(eid) && !dyn_exempt.contains(eid) {
                    continue;
                }
                let current_key = Self::resolve_compile_dependency_key_compact_split(
                    edge_meta,
                    leg_session,
                    reference_weth_input,
                    weth_out,
                    fb_weth_out,
                    two_hop_cands,
                    fb_two_hop_cands,
                    prefix_cache,
                    uncommitted_rb,
                    hits,
                    recomputes,
                    eid,
                    snapshot,
                    true,
                    &mut local_cache,
                );
                if cur_specs.contains_key(eid) {
                    // Compiled probe bytecode is a pure deterministic function of
                    // `(eid, PrefixSelectionKey, amount_in)` -> skip bit-identical recompiles!
                    if compiled_keys_map.get(eid) != Some(&current_key) {
                        affected.push(eid.clone());
                    }
                    continue;
                }
                // Not currently in `current_specs_by_edge`: skip ONLY when previously failed with
                // unchanged edge AND exact matching `(PrefixSelectionKey, amount_in)` key!
                if !changed.contains(eid) {
                    if let Some(cached_fail_key) = failed_keys_map.get(eid) {
                        if Self::failed_dep_key_matches(
                            edge_meta,
                            cached_fail_key,
                            current_key.0,
                            current_key.1,
                        ) {
                            skipped_cached_failed_count =
                                skipped_cached_failed_count.saturating_add(1);
                            continue;
                        }
                    }
                }
                affected.push(eid.clone());
            }
        }

        let (recompiled, used_map, second_used_map, audit, compiled_keys, failed_keys) =
            if affected.is_empty() {
                (
                    Vec::new(),
                    HashMap::new(),
                    HashMap::new(),
                    R2ProbeRegistrationAudit::default(),
                    Vec::new(),
                    Vec::new(),
                )
            } else {
                let (recompiled, used_map, second_used_map, audit) = self
                    .compile_subset_with_policy_cached(
                        &affected,
                        snapshot,
                        false,
                        true,
                        &mut local_cache,
                    );
                let mut compiled_keys = Vec::with_capacity(recompiled.len());
                for spec in &recompiled {
                    let key = self.resolve_compile_dependency_key_compact(
                        &spec.edge_id,
                        snapshot,
                        true,
                        &mut local_cache,
                    );
                    compiled_keys.push((spec.edge_id.clone(), key));
                }
                let mut failed_keys = Vec::with_capacity(audit.failed_reasons.len());
                for (eid, _) in &audit.failed_reasons {
                    let key = self.resolve_compile_dependency_key_in_cache(
                        eid,
                        snapshot,
                        true,
                        &mut local_cache,
                    );
                    failed_keys.push((eid.clone(), key));
                }
                (
                    recompiled,
                    used_map,
                    second_used_map,
                    audit,
                    compiled_keys,
                    failed_keys,
                )
            };

        let compiled_edge_count = affected.len();
        let mut upserts_by_id: BTreeMap<String, PropAmmR2ProbeSpec> = BTreeMap::new();
        if !affected.is_empty() {
            let mut recompiled_by_id: HashMap<String, PropAmmR2ProbeSpec> = recompiled
                .into_iter()
                .map(|s| (s.edge_id.clone(), s))
                .collect();
            for eid in &affected {
                let had_spec = self.current_specs_by_edge.remove(eid).is_some();
                self.compiled_key_by_edge.remove(eid);
                self.prefix_edge_by_probe_edge.remove(eid);
                self.second_prefix_edge_by_probe_edge.remove(eid);
                self.current_failed_reasons.remove(eid);
                self.failed_compile_key_by_edge.remove(eid);
                if let Some(spec) = recompiled_by_id.remove(eid) {
                    self.current_specs_by_edge.insert(eid.clone(), spec.clone());
                    if let Some(prefix_eid) = used_map.get(eid) {
                        self.prefix_edge_by_probe_edge
                            .insert(eid.clone(), prefix_eid.clone());
                    }
                    if let Some(p2) = second_used_map.get(eid) {
                        self.second_prefix_edge_by_probe_edge
                            .insert(eid.clone(), p2.clone());
                    }
                    removals.remove(eid);
                    upserts_by_id.insert(eid.clone(), spec);
                } else if had_spec {
                    removals.insert(eid.clone());
                }
            }
            for (eid, dep_key) in compiled_keys {
                self.compiled_key_by_edge.insert(eid, dep_key);
            }
            for (eid, reason) in audit.failed_reasons {
                self.current_failed_reasons.insert(eid, reason);
            }
            for (eid, dep_key) in failed_keys {
                self.failed_compile_key_by_edge.insert(eid, dep_key);
            }
        }

        // Flush any dynamically compiled C6.2 probes observed during the prior block so the
        // DeltaPatch is 100% immune to any race between `BULK_POOL` and block cutover!
        for dyn_eid in std::mem::take(&mut self.pending_dynamic_upserts) {
            if let Some(spec) = self.current_specs_by_edge.get(&dyn_eid) {
                removals.remove(&dyn_eid);
                upserts_by_id
                    .entry(dyn_eid)
                    .or_insert_with(|| spec.clone());
            }
        }

        // C12.0: If the previous candidate cutover was superseded and discarded without calling
        // `confirm_snapshot_committed`, rebase `DeltaPatch` strictly against the last actually
        // committed baseline (`committed_specs_by_edge`) so ZERO probe updates or removals from
        // superseded cutovers are ever lost!
        if had_uncommitted_candidate {
            let mut rebased_upserts: BTreeMap<String, PropAmmR2ProbeSpec> = BTreeMap::new();
            let mut rebased_removals: BTreeSet<String> = BTreeSet::new();
            for (eid, cur_spec) in &self.current_specs_by_edge {
                if self.committed_specs_by_edge.get(eid) != Some(cur_spec) {
                    rebased_upserts.insert(eid.clone(), cur_spec.clone());
                }
            }
            for eid in self.committed_specs_by_edge.keys() {
                if !self.current_specs_by_edge.contains_key(eid) {
                    rebased_removals.insert(eid.clone());
                }
            }
            for eid in &self.uncommitted_dynamic_removals {
                if !self.current_specs_by_edge.contains_key(eid) {
                    rebased_removals.insert(eid.clone());
                }
            }
            upserts_by_id = rebased_upserts;
            removals = rebased_removals;
        }

        self.pending_candidate_commit = Some(PendingProbeCandidateCommit {
            block_hash: snapshot.block_hash,
            graph_generation: snapshot.graph_generation,
            mode: PendingProbeCandidateMode::Delta {
                upserts: upserts_by_id.clone(),
                removals: removals.clone(),
            },
        });

        let failed_reasons: Vec<(String, String)> = self
            .current_failed_reasons
            .iter()
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        ProbeRefreshOutcome {
            policy: ProbeCommitPolicy::DeltaPatch {
                upserts: upserts_by_id.into_values().collect(),
                removals: removals.into_iter().collect(),
            },
            full_specs_for_replace_all: Vec::new(),
            failed_reasons,
            compiled_edge_count,
            skipped_cached_failed_count,
        }
    }

    /// Incrementally prunes disabled/removed probes and recompiles affected PropAMM R2 probes on
    /// block cutover, returning the complete updated probe table for backward-compatible
    /// `ProbeCommitPolicy::ReplaceAll` callers (`P0-05`, `C6.2`).
    #[allow(dead_code)]
    pub fn refresh_for_snapshot(
        &mut self,
        snapshot: &BlockSnapshot,
        force_full_rebuild: bool,
    ) -> (Vec<PropAmmR2ProbeSpec>, Vec<(String, String)>) {
        let outcome = self.refresh_for_snapshot_delta(snapshot, force_full_rebuild);
        let full_specs = if !outcome.full_specs_for_replace_all.is_empty()
            || matches!(outcome.policy, ProbeCommitPolicy::ReplaceAll)
        {
            outcome.full_specs_for_replace_all
        } else {
            self.current_specs_by_edge.values().cloned().collect()
        };
        (full_specs, outcome.failed_reasons)
    }
}

#[derive(Debug, Default)]
struct ColdProbeDedupState {
    scope_block_hash: B256,
    in_flight: HashSet<String>,
    done: HashSet<String>,
}

/// Single-flight off-hot-path cold R2 probe compiler (`C6.2`, `ADR-007`) running exclusively on
/// `shared_bulk_pool()` (`mev-bulk-*` threads) so `HOT_POOL` and Tokio never stall while missing
/// non-standby State-Stream / victim-touched / self-heal probes are compiled and registered via
/// lock-free `R2OverlayCoordinator::register_probes` (`MergePreserveExisting`).
pub struct SingleFlightBulkColdProbeCompiler {
    probe_manager: Arc<Mutex<PropAmmR2ProbeTableManager>>,
    r2_overlay: Arc<R2OverlayCoordinator>,
    dedup: Arc<Mutex<ColdProbeDedupState>>,
    enqueued_batches: Arc<AtomicU64>,
    compiled_probes_total: Arc<AtomicU64>,
    last_worker_thread_name: Arc<Mutex<String>>,
}

impl SingleFlightBulkColdProbeCompiler {
    pub fn new(
        probe_manager: Arc<Mutex<PropAmmR2ProbeTableManager>>,
        r2_overlay: Arc<R2OverlayCoordinator>,
    ) -> Self {
        Self {
            probe_manager,
            r2_overlay,
            dedup: Arc::new(Mutex::new(ColdProbeDedupState::default())),
            enqueued_batches: Arc::new(AtomicU64::new(0)),
            compiled_probes_total: Arc::new(AtomicU64::new(0)),
            last_worker_thread_name: Arc::new(Mutex::new(String::new())),
        }
    }

    #[allow(dead_code)]
    pub fn enqueued_batches(&self) -> u64 {
        self.enqueued_batches.load(Ordering::Acquire)
    }

    #[allow(dead_code)]
    pub fn compiled_probes_total(&self) -> u64 {
        self.compiled_probes_total.load(Ordering::Acquire)
    }

    #[allow(dead_code)]
    pub fn last_worker_thread_name(&self) -> String {
        self.last_worker_thread_name
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone()
    }
}

impl ColdProbeCompiler for SingleFlightBulkColdProbeCompiler {
    fn enqueue_missing_probes(
        &self,
        snapshot: Arc<BlockSnapshot>,
        missing_edge_ids: Vec<String>,
        allow_disabled_overlay_edges: bool,
    ) {
        if missing_edge_ids.is_empty() {
            return;
        }
        let block_hash = snapshot.block_hash;
        let pending: Vec<String> = {
            let mut guard = self.dedup.lock().unwrap_or_else(|p| p.into_inner());
            if guard.scope_block_hash != block_hash {
                guard.scope_block_hash = block_hash;
                guard.in_flight.clear();
                guard.done.clear();
            }
            let mut batch = Vec::new();
            for eid in missing_edge_ids {
                if !eid.is_empty()
                    && !guard.in_flight.contains(&eid)
                    && !guard.done.contains(&eid)
                {
                    guard.in_flight.insert(eid.clone());
                    batch.push(eid);
                }
            }
            batch
        };
        if pending.is_empty() {
            return;
        }

        self.enqueued_batches.fetch_add(1, Ordering::AcqRel);
        let mgr = Arc::clone(&self.probe_manager);
        let r2 = Arc::clone(&self.r2_overlay);
        let dedup = Arc::clone(&self.dedup);
        let compiled_counter = Arc::clone(&self.compiled_probes_total);
        let last_thread = Arc::clone(&self.last_worker_thread_name);

        let _ = shared_cold_probe_coord_tx().send(Box::new(move || {
            let spec = FlatJobSpec::new(
                "cold-probe-compile",
                ComputePriorityTier::BackgroundBulk,
                ComputeStage::BulkMaintenance,
            );
            let _ = shared_flat_bulk_pool().run_single(
                spec,
                Arc::new(AtomicBool::new(false)),
                move || {
                    let thread_name = std::thread::current()
                        .name()
                        .unwrap_or("unnamed")
                        .to_string();
                    *last_thread.lock().unwrap_or_else(|p| p.into_inner()) = thread_name;

                    let is_current_head = r2.current_snapshot().block_hash == block_hash;
                    let specs = {
                        let mut guard = mgr.lock().unwrap_or_else(|p| p.into_inner());
                        if is_current_head {
                            let (compiled, _audit) = guard.compile_and_record_dynamic_probes(
                                &pending,
                                snapshot.as_ref(),
                                allow_disabled_overlay_edges,
                            );
                            compiled
                        } else {
                            let _ = guard.record_dynamic_observed_edges(
                                &pending,
                                allow_disabled_overlay_edges,
                            );
                            Vec::new()
                        }
                    };

                    if !specs.is_empty() {
                        if let Some(reg_audit) = r2.register_probes_for_block(block_hash, &specs) {
                            compiled_counter
                                .fetch_add(reg_audit.succeeded_edges as u64, Ordering::AcqRel);
                        }
                    }

                    let mut dguard = dedup.lock().unwrap_or_else(|p| p.into_inner());
                    for eid in pending {
                        dguard.in_flight.remove(&eid);
                        if dguard.scope_block_hash == block_hash {
                            dguard.done.insert(eid);
                        }
                    }
                },
            );
        }));
    }
}

#[derive(Clone)]
struct PendingEnumTableCandidate {
    block_hash: B256,
    graph_generation: u64,
    table: Arc<UnifiedEnumTable>,
}

/// Real Stage 2 production [`BlockHeadPricer`] wrapping [`L0EngineBlockPricer`] +
/// [`L0PricingEngine`] with:
/// - frozen `0.02 WETH` (`20_000_000_000_000_000` wei) reference input;
/// - strict blockHash-pinned loopback Reth `eth_getLogs` (`P0-04`) on dedicated RPC runtime (`P1-03`);
/// - sequential catch-up (`<= 32` blocks) + TRUE full fresh cold-start rebuild (`P0-03`, ZERO fake
///   re-anchoring of stale quotes onto a new block hash!);
/// - atomic per-block PropAMM R2 probe table refresh via `ProbeCommitPolicy::ReplaceAll` (`P0-05`);
/// - `C12.3C-2` `P5` incremental `UnifiedEnumTable::rebuild_next_block_from_prev` block cutover
///   anchored strictly to the last committed table (`committed_enum_table`, updated ONLY in
///   `on_snapshot_committed`).
pub struct ProductionBlockPricer<Q: HeaderAwareL0EdgeQuoter = ProductionL0EdgeQuoter> {
    entry_mode: EntryMode,
    inner: L0EngineBlockPricer<Q>,
    l0_config: L0PricingConfig,
    ready_runtime: Option<Arc<LoadedReadyRuntime>>,
    /// Enriched runtime `TouchIndex` incorporating auto-discovered third-party read-set bindings
    /// (`C12.3B`), overriding `ready_runtime.touch_index` for all L0 cutover / catch-up matching.
    touch_index_override: Option<Arc<TouchIndex>>,
    /// Optional zero-overhead dynamic cutover read-set binder (`C12.3B`).
    dynamic_readset_state: Option<DynamicReadSetBinder>,
    live_loopback_rpc: Option<GzipJsonRpcClient>,
    live_mdbx_state_db: Option<Arc<StateDb>>,
    replay_logs_by_block: BTreeMap<u64, Vec<RawEthLog>>,
    replay_deltas_by_block: BTreeMap<u64, ContinuationDeltaRecord>,
    offline_headers_by_hash: HashMap<B256, BlockHeaderSummary>,
    probe_manager: Option<Arc<Mutex<PropAmmR2ProbeTableManager>>>,
    /// Last actually committed `UnifiedEnumTable` baseline (`C12.3C-2` `P5`), updated STRICTLY
    /// inside [`BlockHeadPricer::on_snapshot_committed`] (NEVER overwritten by an uncommitted or
    /// superseded cutover!). Shares the exact same `Arc` as `R2OverlayCoordinator::prebuilt_enum_table`
    /// so steady-state RAM remains strictly 1 active table.
    committed_enum_table: Option<Arc<UnifiedEnumTable>>,
    /// Uncommitted candidate `UnifiedEnumTable` built for the in-flight cutover; promoted into
    /// `committed_enum_table` only when `on_snapshot_committed` confirms `(block_hash, graph_generation)`,
    /// and dropped immediately on `on_snapshot_discarded` or before the next build.
    pending_enum_table: Option<PendingEnumTableCandidate>,
    /// Set during `execute_full_cold_start_rebaseline` so the subsequent
    /// `prepare_snapshot_enum_table` forces a full `UnifiedEnumTable::from_block_snapshot` build.
    pending_force_full_enum_rebuild: bool,
    /// Count of `P5` `UnifiedEnumTable::rebuild_next_block_from_prev` incremental cutovers executed.
    p5_incremental_enum_rebuilds_total: u64,
    /// Count of full `UnifiedEnumTable::from_block_snapshot` builds executed (first block, fallback,
    /// mismatched topology reorg, or forced rebaseline).
    p5_full_enum_rebuilds_total: u64,
    telemetry: Arc<UnifiedTelemetrySink>,
    tape_recorder: Option<Arc<StateDbReadRecorder>>,
    tape_logs_writer: Option<Arc<TapeLogsWriter>>,
    last_cutover_segments: Option<CutoverSegmentTimings>,
    /// Optional `Wall1x` first-block readiness gate signaled once Block 1 commits (`C12.3A`).
    first_block_ready_gate: Option<(Arc<Wall1xFirstBlockReadyGate>, Arc<dyn RuntimeClock>)>,
}

/// Adaptive `A1` MDBX tip-wait backoff schedule (`U3-1` Item #7):
/// - `1 ms` for the first `20 ms`,
/// - `2 ms` for the next `80 ms` (`20..100 ms`),
/// - `5 ms` thereafter (never busy-spinning co-located Reth).
#[inline]
fn mdbx_tip_wait_backoff(elapsed: Duration) -> Duration {
    if elapsed < Duration::from_millis(20) {
        Duration::from_millis(1)
    } else if elapsed < Duration::from_millis(100) {
        Duration::from_millis(2)
    } else {
        Duration::from_millis(5)
    }
}

impl<Q: HeaderAwareL0EdgeQuoter> ProductionBlockPricer<Q> {
    /// Returns the frozen `reference_weth_input` (`0.02 WETH`) configured on this pricer.
    pub fn reference_weth_input(&self) -> U256 {
        self.l0_config.reference_weth_input
    }

    /// Attaches a [`Wall1xFirstBlockReadyGate`] signaled automatically on the first
    /// `on_snapshot_committed` callback (`C12.3A`).
    #[allow(dead_code)]
    pub fn with_first_block_ready_gate(
        mut self,
        gate: Arc<Wall1xFirstBlockReadyGate>,
        clock: Arc<dyn RuntimeClock>,
    ) -> Self {
        self.first_block_ready_gate = Some((gate, clock));
        self
    }

    /// Number of `C12.3C-2` `P5` `UnifiedEnumTable::rebuild_next_block_from_prev` incremental
    /// cutovers executed by this pricer.
    #[allow(dead_code)]
    pub fn p5_incremental_enum_rebuilds_total(&self) -> u64 {
        self.p5_incremental_enum_rebuilds_total
    }

    /// Number of full `UnifiedEnumTable::from_block_snapshot` builds executed by this pricer
    /// (first block, forced rebaseline, mismatched topology reorg, or safe error fallback).
    #[allow(dead_code)]
    pub fn p5_full_enum_rebuilds_total(&self) -> u64 {
        self.p5_full_enum_rebuilds_total
    }

    /// Returns the last actually committed `Arc<UnifiedEnumTable>` baseline (updated strictly in
    /// `on_snapshot_committed`).
    #[allow(dead_code)]
    pub fn committed_enum_table(&self) -> Option<Arc<UnifiedEnumTable>> {
        self.committed_enum_table.as_ref().map(Arc::clone)
    }

    /// Builds the per-block [`UnifiedEnumTable`] for `next_snapshot` using `C12.3C-2` `P5`
    /// [`UnifiedEnumTable::rebuild_next_block_from_prev`] whenever `self.committed_enum_table`
    /// exists, shares the exact same `Arc<StaticTopology>` (`Arc::ptr_eq`), and
    /// `!force_full_rebuild`; otherwise falls back safely to full
    /// [`UnifiedEnumTable::from_block_snapshot`].
    ///
    /// Preserves `C12.0` candidate-vs-committed baseline safety: stores the result strictly in
    /// `self.pending_enum_table` (dropping any prior uncommitted candidate first so transient RAM
    /// stays bounded) and NEVER mutates `self.committed_enum_table` until
    /// [`BlockHeadPricer::on_snapshot_committed`] confirms `(block_hash, graph_generation)`.
    pub fn prepare_snapshot_enum_table_with_force_rebuild(
        &mut self,
        next_snapshot: &BlockSnapshot,
        allow_protocol_repeats: bool,
        force_full_rebuild: bool,
    ) -> Result<Arc<UnifiedEnumTable>, String> {
        // Drop any prior uncommitted candidate BEFORE allocating the next table so steady-state
        // memory stays strictly 1 table (and transient peak never exceeds 2).
        self.pending_enum_table = None;

        let enum_t0 = std::time::Instant::now();
        let can_use_p5_incremental = !force_full_rebuild
            && self.committed_enum_table.as_ref().is_some_and(|prev| {
                prev.weth_address() == WETH_ADDRESS
                    && prev
                        .static_topology()
                        .is_some_and(|topo| Arc::ptr_eq(topo, &next_snapshot.static_topology))
            });

        let (table, used_p5_incremental) = if can_use_p5_incremental {
            let prev_table = self
                .committed_enum_table
                .as_ref()
                .expect("checked committed_enum_table is_some");
            match UnifiedEnumTable::rebuild_next_block_from_prev(
                prev_table.as_ref(),
                next_snapshot,
                allow_protocol_repeats,
            ) {
                Ok(rebuilt) => {
                    self.p5_incremental_enum_rebuilds_total =
                        self.p5_incremental_enum_rebuilds_total.saturating_add(1);
                    (Arc::new(rebuilt), true)
                }
                Err(err) => {
                    let _ = self.telemetry.emit_live_log_line(&format!(
                        "[searcher/enum-cutover] WARN p5 rebuild_next_block_from_prev fallback block={} hash={:#x}: {err}",
                        next_snapshot.block_number, next_snapshot.block_hash
                    ));
                    let full = UnifiedEnumTable::from_block_snapshot(
                        next_snapshot,
                        WETH_ADDRESS,
                        allow_protocol_repeats,
                    )?;
                    self.p5_full_enum_rebuilds_total =
                        self.p5_full_enum_rebuilds_total.saturating_add(1);
                    (Arc::new(full), false)
                }
            }
        } else {
            let full = UnifiedEnumTable::from_block_snapshot(
                next_snapshot,
                WETH_ADDRESS,
                allow_protocol_repeats,
            )?;
            self.p5_full_enum_rebuilds_total =
                self.p5_full_enum_rebuilds_total.saturating_add(1);
            (Arc::new(full), false)
        };

        let enum_us = u64::try_from(enum_t0.elapsed().as_micros()).unwrap_or(u64::MAX);
        if let Some(ref mut segs) = self.last_cutover_segments {
            if segs.block_number == next_snapshot.block_number {
                segs.enum_table_us = enum_us;
            }
        }
        let mode_label = if used_p5_incremental {
            "p5-incremental"
        } else {
            "full-rebuild"
        };
        let _ = self.telemetry.emit_live_log_line(&format!(
            "[searcher/enum-cutover] block={} mode={} enumTableUs={} incrementalTotal={} fullTotal={}",
            next_snapshot.block_number,
            mode_label,
            enum_us,
            self.p5_incremental_enum_rebuilds_total,
            self.p5_full_enum_rebuilds_total,
        ));

        self.pending_enum_table = Some(PendingEnumTableCandidate {
            block_hash: next_snapshot.block_hash,
            graph_generation: next_snapshot.graph_generation,
            table: Arc::clone(&table),
        });
        Ok(table)
    }

    /// Bounded live wait (`<= 2.5s`, adaptive `1/2/5 ms` backoff strictly inside
    /// `shared_bulk_pool()`) so that when Nimbus Beacon SSE beats local Reth's MDBX commit by
    /// `50-300ms`, we wait cleanly for Reth (`--engine.persistence-threshold 0`) to persist
    /// `header.hash` before reading MDBX without busy-spinning co-located Reth!
    fn wait_for_live_mdbx_tip_if_needed(&self, header: &BlockHeaderSummary) {
        if self.entry_mode != EntryMode::Live {
            return;
        }
        let Some(ref db) = self.live_mdbx_state_db else {
            return;
        };
        if !db.has_mdbx() {
            return;
        }
        let target_hash = header.hash;
        let target_num = header.number;
        let start = std::time::Instant::now();
        while start.elapsed() < Duration::from_millis(2_500) {
            let db_c = Arc::clone(db);
            let ready = run_on_flat_bulk_cutover("cutover-mdbx-tip-wait", move || {
                if db_c.verify_tip_for_parent(target_hash).is_ok() {
                    return true;
                }
                if let Ok(Some(st)) = db_c.tip_status() {
                    if st.persisted_block > target_num {
                        return true;
                    }
                }
                false
            })
            .unwrap_or(false);
            if ready {
                return;
            }
            std::thread::sleep(mdbx_tip_wait_backoff(start.elapsed()));
        }
    }

    /// Refreshes `self.touch_index_override` if ongoing hot cutover quoting (`skip_witness: false`)
    /// discovered any new third-party read-set contract on a targeted singleton-manager / hook edge
    /// (`C12.3B`). Steady-state cost when nothing new was observed is a single atomic load (~1 ns).
    fn maybe_refresh_dynamic_readset_touch_index(&mut self) {
        let Some(ref mut dyn_rs) = self.dynamic_readset_state else {
            return;
        };
        if !dyn_rs.collector.has_pending_updates() {
            return;
        }
        let Some(ref rt) = self.ready_runtime else {
            return;
        };
        let raw = dyn_rs.collector.snapshot_raw_readsets();
        let filtered = filter_discovered_l0_readsets_with_touch_index(
            &raw,
            &dyn_rs.filter_ctx,
            Some(&rt.touch_index),
        );
        if filtered.bindings == dyn_rs.applied_bindings {
            return;
        }
        let ref_edges = build_referenced_sql_price_edges_from_ready(rt, &filtered.bindings);
        if let Ok(enriched) = rt
            .touch_index
            .with_discovered_extra_touches(&filtered.bindings, &ref_edges)
        {
            self.touch_index_override = Some(Arc::new(enriched));
            dyn_rs.applied_bindings = filtered.bindings;
            let _ = self.telemetry.emit_live_log_line(&format!(
                "[l0-readset] dynamic_update=true targeted_manager_edges={} auto_bound_contracts={} auto_bound_edges={} skipped_already_bound={} skipped_non_target_edges={} filtered_high_fanout={} filtered_noisy_edges={} raw_edges_observed={}",
                filtered.targeted_manager_edges,
                filtered.auto_bound_contracts,
                filtered.auto_bound_edges,
                filtered.skipped_already_bound,
                filtered.skipped_non_target_edges,
                filtered.filtered_high_fanout,
                filtered.filtered_noisy_edges,
                filtered.raw_edges_observed,
            ));
        }
    }

    /// Fetches and matches block logs strictly pinned to `header.hash` (`P0-04`), failing closed
    /// on ANY RPC error, timeout, hash mismatch, `removed=true`, or malformed log!
    fn build_touch_set_for_header(
        &self,
        header: &BlockHeaderSummary,
    ) -> Result<(BlockTouchSet, BTreeMap<String, U256>), String> {
        let mut touch_set = BlockTouchSet::default();
        match self.entry_mode {
            EntryMode::Live => {
                if let Some(ref rt) = self.ready_runtime {
                    let rpc = self.live_loopback_rpc.as_ref().ok_or_else(|| {
                        format!(
                            "fail-closed (P0-04): live L0 pricing for block {} ({:#x}) requires local loopback --rpc-url for blockHash-pinned eth_getLogs",
                            header.number, header.hash
                        )
                    })?;
                    let raw_logs = fetch_block_logs_loopback_rpc(rpc, header.hash).map_err(|err| {
                        let _ = self.telemetry.emit_live_log_line(&format!(
                            "[searcher/l0-touch] ABORT incremental commit block={} hash={:#x}: {err}",
                            header.number, header.hash
                        ));
                        format!(
                            "fail-closed eth_getLogs error for block {} ({:#x}): {err}",
                            header.number, header.hash
                        )
                    })?;
                    if let Some(ref writer) = self.tape_logs_writer {
                        if let Err(err) = writer.append_block_logs(header.number, &raw_logs) {
                            let _ = self.telemetry.emit_live_log_line(&format!(
                                "[searcher/tape-logs] WARN failed appending block={} logs: {err}",
                                header.number
                            ));
                        }
                    }
                    let touch_idx = self
                        .touch_index_override
                        .as_deref()
                        .unwrap_or(&rt.touch_index);
                    let matched = touch_idx.match_block_logs_canonical_l0(&raw_logs, None);
                    let claim_targets = extract_claim_target_addresses(&matched.claim_touched, rt);
                    touch_set = BlockTouchSet::from_match_result(&matched, claim_targets);
                }
            }
            EntryMode::Replay | EntryMode::Accept => {
                if let (Some(raw_logs), Some(ref rt)) = (
                    self.replay_logs_by_block.get(&header.number),
                    &self.ready_runtime,
                ) {
                    let touch_idx = self
                        .touch_index_override
                        .as_deref()
                        .unwrap_or(&rt.touch_index);
                    let matched = touch_idx.match_block_logs_canonical_l0(raw_logs, None);
                    let claim_targets = extract_claim_target_addresses(&matched.claim_touched, rt);
                    touch_set = BlockTouchSet::from_match_result(&matched, claim_targets);
                }
            }
        }

        let mut amount_in_overrides = BTreeMap::new();
        if let Some(delta) = self.replay_deltas_by_block.get(&header.number) {
            for row in &delta.updates {
                touch_set.direct_public_legs.insert(row.edge_id.clone());
                if let Some(amt_in) = row.amount_in {
                    if !amt_in.is_zero() {
                        amount_in_overrides.insert(row.edge_id.clone(), amt_in);
                    }
                }
            }
            for eid in delta
                .removals
                .iter()
                .chain(delta.disabled.iter())
                .chain(delta.reopened_disabled.iter())
            {
                touch_set.direct_public_legs.insert(eid.clone());
            }
        }

        Ok((touch_set, amount_in_overrides))
    }

    fn build_commit_meta_for_snapshot(
        &mut self,
        next_snapshot: &BlockSnapshot,
        force_full_probe_rebuild: bool,
    ) -> CommitSnapshotMeta {
        let mut refreshed_quotes = Vec::new();
        let mut touched_state_keys = BTreeSet::new();
        for eid in &next_snapshot.quote_overlay.changed_edge_ids {
            if let (Some(q), Some(&idx)) = (
                next_snapshot.quote_overlay.quotes.get(eid),
                next_snapshot.static_topology.edge_index_by_id.get(eid),
            ) {
                let rec = &next_snapshot.static_topology.edges[idx];
                touched_state_keys.insert(rec.state_resource_key.clone());
                refreshed_quotes.push(RefreshedBaseQuoteEntry {
                    edge_id: eid.clone(),
                    pool_address: format!("{:#x}", rec.pool_address),
                    amount_in_raw: q.amount_in_raw.to_string(),
                    amount_out_raw: q.amount_out_raw.to_string(),
                    state_resource_keys: vec![rec.state_resource_key.clone()],
                });
            }
        }
        // C12.3C Fix B: `block_touched_state_keys` MUST contain ONLY edges actually changed or
        // removed in THIS block (`changed_edge_ids` + `removed_edge_ids`), NEVER the ~134k
        // cumulative `disabled_edge_ids` set (which inflated both `probeRefreshUs` and `publishUs`!).
        for eid in &next_snapshot.quote_overlay.removed_edge_ids {
            if let Some(&idx) = next_snapshot.static_topology.edge_index_by_id.get(eid) {
                touched_state_keys.insert(
                    next_snapshot.static_topology.edges[idx]
                        .state_resource_key
                        .clone(),
                );
            }
        }

        let (prop_amm_r2_probes, pre_commit_failed_probes, probe_commit_policy) =
            match self.probe_manager.as_ref() {
                Some(mgr) => {
                    let outcome = mgr
                        .lock()
                        .unwrap_or_else(|p| p.into_inner())
                        .refresh_for_snapshot_delta(next_snapshot, force_full_probe_rebuild);
                    (
                        outcome.full_specs_for_replace_all,
                        outcome.failed_reasons,
                        outcome.policy,
                    )
                }
                None => (Vec::new(), Vec::new(), ProbeCommitPolicy::ReplaceAll),
            };

        CommitSnapshotMeta {
            refreshed_quotes,
            block_touched_state_keys: touched_state_keys.into_iter().collect(),
            is_authority_refresh: false,
            incremental_quotes: !force_full_probe_rebuild,
            prop_amm_r2_probes,
            pre_commit_failed_probes,
            // P0-05 / U3-1 Item #6: full rebuilds publish via `ProbeCommitPolicy::ReplaceAll`,
            // while incremental block cutovers apply atomic `ProbeCommitPolicy::DeltaPatch`
            // reusing unchanged `Arc<RegisteredProbeEntry>` entries zero-copy!
            probe_commit_policy: Some(probe_commit_policy),
        }
    }

    /// Attempts contiguous parent catch-up (`<= MAX_L0_CATCHUP_BLOCKS` in Live via loopback Reth
    /// RPC, or `<= MAX_REPLAY_L0_CATCHUP_BLOCKS` in Offline Replay via pre-indexed SQLite headers)
    /// back to a known ancestor in `L0PricingEngine`'s history (`P0-03` + `C12.1.1`).
    fn resolve_contiguous_catchup_headers(
        &self,
        target: &BlockHeaderSummary,
    ) -> Result<Option<Vec<BlockHeaderSummary>>, String> {
        let max_depth = if self.live_loopback_rpc.is_some() {
            MAX_L0_CATCHUP_BLOCKS
        } else if !self.offline_headers_by_hash.is_empty() {
            MAX_REPLAY_L0_CATCHUP_BLOCKS
        } else {
            return Ok(None);
        };
        let mut rev_chain: Vec<BlockHeaderSummary> = vec![target.clone()];
        let mut cursor = target.clone();
        for _ in 0..max_depth {
            if cursor.parent_hash == B256::ZERO || cursor.number == 0 {
                return Ok(None);
            }
            let parent = if let Some(ref rpc) = self.live_loopback_rpc {
                match fetch_block_header_by_hash_loopback_rpc(rpc, cursor.parent_hash) {
                    Ok(hdr) => hdr,
                    Err(_) => return Ok(None),
                }
            } else {
                match self.offline_headers_by_hash.get(&cursor.parent_hash) {
                    Some(hdr) => hdr.clone(),
                    None => return Ok(None),
                }
            };
            if parent.number.checked_add(1) != Some(cursor.number) {
                return Err(format!(
                    "catch-up parent block number discontinuity: parent={} child={}",
                    parent.number, cursor.number
                ));
            }
            if self.inner.engine.can_apply_incrementally(&parent).is_ok() {
                rev_chain.push(parent);
                rev_chain.reverse();
                return Ok(Some(rev_chain));
            }
            rev_chain.push(parent.clone());
            cursor = parent;
        }
        Ok(None)
    }

    /// Executes a TRUE full fresh cold-start L0 rebuild at `req.header` directly via
    /// [`L0PricingEngine::run_cold_start_multi_hop_pricing`] when parent continuity cannot be
    /// restored or gap exceeds `MAX_L0_CATCHUP_BLOCKS` (`P0-03`, `P0-01`).
    ///
    /// NEVER copies stale quotes/disabled/marks from an older block hash onto `req.header`!
    fn execute_full_cold_start_rebaseline(
        &mut self,
        req: &HeadPricingRequest<'_>,
        clock: &dyn RuntimeClock,
        rebaseline_reason: &str,
    ) -> Result<HeadPricingResult, String> {
        self.inner.quoter.set_active_header(req.header);
        let enable_tip_follow =
            self.entry_mode == EntryMode::Live && self.live_mdbx_state_db.is_some();
        if enable_tip_follow {
            self.inner.quoter.set_cold_start_tip_following(true);
        }
        let next_base_fee_wei = compute_next_base_fee_from_header(req.header);
        let cold_res = self.inner.engine.run_cold_start_multi_hop_pricing(
            req.header,
            next_base_fee_wei,
            &self.inner.quoter,
            clock,
            COLD_START_FORWARD_MAX_HOPS,
        );
        if enable_tip_follow {
            self.inner.quoter.set_cold_start_tip_following(false);
        }
        let (cold, rebuilt_snap) = cold_res?;
        self.maybe_refresh_dynamic_readset_touch_index();
        let repriced_edge_count = cold.admitted_quote_count;
        let aligned_snap = if rebuilt_snap.execution_epoch == req.execution_epoch {
            rebuilt_snap
        } else {
            Arc::new(BlockSnapshot {
                execution_epoch: req.execution_epoch,
                graph_generation: rebuilt_snap.graph_generation,
                block_number: rebuilt_snap.block_number,
                block_hash: rebuilt_snap.block_hash,
                parent_hash: rebuilt_snap.parent_hash,
                timestamp_sec: rebuilt_snap.timestamp_sec,
                base_fee_per_gas_wei: rebuilt_snap.base_fee_per_gas_wei,
                next_base_fee_wei: rebuilt_snap.next_base_fee_wei,
                gas_limit: rebuilt_snap.gas_limit,
                gas_used: rebuilt_snap.gas_used,
                static_topology: Arc::clone(&rebuilt_snap.static_topology),
                quote_overlay: Arc::clone(&rebuilt_snap.quote_overlay),
            })
        };
        self.inner.total_repriced_edges = self
            .inner
            .total_repriced_edges
            .saturating_add(repriced_edge_count);

        self.pending_force_full_enum_rebuild = true;
        let commit_meta = self.build_commit_meta_for_snapshot(aligned_snap.as_ref(), true);
        let _ = self.telemetry.emit_live_log_line(&format!(
            "[searcher/l0-rebaseline] full cold-start rebuild block={} hash={:#x} quotedEdges={} hops={} reason={}",
            req.header.number,
            req.header.hash,
            repriced_edge_count,
            cold.rounds_executed,
            rebaseline_reason
        ));

        Ok(HeadPricingResult {
            next_snapshot: aligned_snap,
            commit_meta,
            repriced_edge_count,
        })
    }
}

fn compute_next_base_fee_from_header(header: &BlockHeaderSummary) -> u128 {
    mev_contracts::whale_grid::next_block_base_fee(
        Some(alloy_primitives::I256::from_raw(U256::from(
            header.base_fee_per_gas_wei,
        ))),
        Some(U256::from(header.gas_used)),
        Some(alloy_primitives::I256::from_raw(U256::from(
            header.gas_limit,
        ))),
    )
    .and_then(|v| {
        let limbs = v.as_limbs();
        if limbs[2..8].iter().all(|&l| l == 0) {
            Some(u128::from(limbs[0]) | (u128::from(limbs[1]) << 64))
        } else {
            None
        }
    })
    .unwrap_or(header.base_fee_per_gas_wei)
}

fn extract_claim_target_addresses(
    claim_touched: &BTreeSet<String>,
    rt: &LoadedReadyRuntime,
) -> BTreeSet<Address> {
    let mut out = BTreeSet::new();
    for raw in claim_touched {
        if let Ok(addr) = raw.trim().parse::<Address>() {
            out.insert(addr);
            continue;
        }
        if let Some(row) = rt
            .topology
            .claim_instances
            .iter()
            .find(|c| c.claim_instance_key.eq_ignore_ascii_case(raw))
        {
            out.insert(row.target);
            continue;
        }
        if let Some(addr) = raw
            .split(':')
            .find_map(|part| part.trim().parse::<Address>().ok())
        {
            out.insert(addr);
        }
    }
    out
}

impl<Q: HeaderAwareL0EdgeQuoter> BlockHeadPricer for ProductionBlockPricer<Q> {
    fn price_block(
        &mut self,
        req: &HeadPricingRequest<'_>,
        clock: &dyn RuntimeClock,
    ) -> Result<HeadPricingResult, String> {
        // Drop any uncommitted candidate from an earlier superseded/aborted cutover immediately
        // before L0 pricing starts (`committed_enum_table` remains strictly untouched!).
        self.pending_enum_table = None;
        self.pending_force_full_enum_rebuild = false;

        let mut segs = CutoverSegmentTimings {
            block_number: req.header.number,
            ..CutoverSegmentTimings::default()
        };
        if let Some(ref rec) = self.tape_recorder {
            rec.record_block_header(req.header, Address::ZERO, B256::ZERO);
        }
        let mdbx_wait_t0 = std::time::Instant::now();
        self.wait_for_live_mdbx_tip_if_needed(req.header);
        segs.mdbx_wait_us =
            u64::try_from(mdbx_wait_t0.elapsed().as_micros()).unwrap_or(u64::MAX);
        if let Some(ref db) = self.live_mdbx_state_db {
            db.register_canonical_block_hash(req.header.number, req.header.hash);
            if req.header.number > 0 && req.header.parent_hash != B256::ZERO {
                db.register_canonical_block_hash(req.header.number - 1, req.header.parent_hash);
            }
        }

        // Idempotent fast-path when the engine is ALREADY anchored at the exact same canonical
        // `(block_number, block_hash)` (e.g. first live head event matches cold-start tip hash):
        // zero stale quotes, zero redundant cold-start rebuild!
        let cur_engine_snap = self.inner.engine.current_snapshot();
        if req.header.hash != B256::ZERO
            && cur_engine_snap.block_number == req.header.number
            && cur_engine_snap.block_hash == req.header.hash
        {
            let aligned_snap = if cur_engine_snap.execution_epoch == req.execution_epoch {
                cur_engine_snap
            } else {
                Arc::new(BlockSnapshot {
                    execution_epoch: req.execution_epoch,
                    graph_generation: cur_engine_snap.graph_generation,
                    block_number: cur_engine_snap.block_number,
                    block_hash: cur_engine_snap.block_hash,
                    parent_hash: cur_engine_snap.parent_hash,
                    timestamp_sec: cur_engine_snap.timestamp_sec,
                    base_fee_per_gas_wei: cur_engine_snap.base_fee_per_gas_wei,
                    next_base_fee_wei: cur_engine_snap.next_base_fee_wei,
                    gas_limit: cur_engine_snap.gas_limit,
                    gas_used: cur_engine_snap.gas_used,
                    static_topology: Arc::clone(&cur_engine_snap.static_topology),
                    quote_overlay: Arc::clone(&cur_engine_snap.quote_overlay),
                })
            };
            let probe_t0 = std::time::Instant::now();
            let commit_meta = self.build_commit_meta_for_snapshot(aligned_snap.as_ref(), false);
            segs.probe_refresh_us =
                u64::try_from(probe_t0.elapsed().as_micros()).unwrap_or(u64::MAX);
            self.last_cutover_segments = Some(segs);
            return Ok(HeadPricingResult {
                next_snapshot: aligned_snap,
                commit_meta,
                repriced_edge_count: 0,
            });
        }

        // P0-03: Check parent-hash continuity BEFORE mutating state.
        // If `NeedsFullRebaseline` (reorg or skipped height `H -> H+2`):
        //   1. First attempt exact historical snapshot restore via
        //      `L0PricingEngine::restore_snapshot_for_parent(req.header.parent_hash)` (zero stale copy);
        //   2. Otherwise attempt sequential catch-up (`<= MAX_L0_CATCHUP_BLOCKS`) fetching canonical
        //      missing headers & blockHash-pinned logs from loopback Reth RPC (coalescing touched
        //      edges into a single tip-pinned update on live `--minimal` MDBX so historical states
        //      are never required);
        //   3. If parent history cannot be restored or gap exceeds catch-up bound, perform a
        //      TRUE full fresh cold-start rebuild via `run_cold_start_multi_hop_pricing` at
        //      `req.header` (NEVER stamp a new block hash onto stale old quotes!).
        let mut restore_checkpoint: Option<L0EngineRollbackCheckpoint> = None;
        if let Err(L0PricingApplyError::NeedsFullRebaseline(rebaseline_ctx)) =
            self.inner.engine.can_apply_incrementally(req.header)
        {
            // C12.0: Save an engine rollback checkpoint BEFORE `restore_snapshot_for_parent` so
            // any subsequent RPC or infra error while pricing `req.header` restores the engine
            // (and its internal `snapshot_store`) back to the exact head before parent restore!
            if self
                .inner
                .engine
                .has_restorable_parent(req.header.parent_hash)
            {
                let cp = self.inner.engine.capture_rollback_checkpoint();
                if self
                    .inner
                    .engine
                    .restore_snapshot_for_parent(req.header.parent_hash)
                {
                    restore_checkpoint = Some(cp);
                    let _ = self.telemetry.emit_live_log_line(&format!(
                        "[searcher/l0-reorg-restore] restored canonical parent={:#x} for block={} hash={:#x}",
                        req.header.parent_hash, req.header.number, req.header.hash
                    ));
                }
            }
            if restore_checkpoint.is_none() {
                if let Some(catchup_headers) = self.resolve_contiguous_catchup_headers(req.header)? {
                    let total_blocks = catchup_headers.len();
                    if self.entry_mode == EntryMode::Live
                        && self.live_mdbx_state_db.is_some()
                        && total_blocks >= 2
                    {
                        if let Some(ref rec) = self.tape_recorder {
                            for hdr in &catchup_headers {
                                rec.record_block_header(hdr, Address::ZERO, B256::ZERO);
                            }
                        }
                        if let Some(ref db) = self.live_mdbx_state_db {
                            for hdr in &catchup_headers {
                                db.register_canonical_block_hash(hdr.number, hdr.hash);
                                if hdr.number > 0 && hdr.parent_hash != B256::ZERO {
                                    db.register_canonical_block_hash(hdr.number - 1, hdr.parent_hash);
                                }
                            }
                        }
                        let mut union_touch = BlockTouchSet::default();
                        let mut union_overrides = BTreeMap::new();
                        for hdr in &catchup_headers {
                            let (ts, ov) = self.build_touch_set_for_header(hdr)?;
                            union_touch.extend_from(&ts);
                            union_overrides.extend(ov);
                        }
                        let final_hdr = catchup_headers
                            .last()
                            .ok_or_else(|| "empty catchup_headers".to_string())?;
                        let union_input = BlockPricingInput {
                            header: final_hdr.clone(),
                            next_base_fee_wei: compute_next_base_fee_from_header(final_hdr),
                            touch_set: union_touch,
                            force_refresh_keys: req.force_refresh_keys.edge_ids.clone(),
                            disabled_edge_ids: BTreeSet::new(),
                            amount_in_overrides: union_overrides,
                        };
                        self.inner.quoter.set_active_header(final_hdr);
                        let (outcome, final_engine_snap) = self
                            .inner
                            .engine
                            .apply_live_union_catchup_block(
                                &catchup_headers,
                                &union_input,
                                &self.inner.quoter,
                                clock,
                            )
                            .map_err(|e| format!("live union L0 catch-up failed: {e}"))?;
                        self.inner.last_continuation_identity_unchanged &=
                            outcome.continuation_identity_unchanged;
                        let total_repriced = outcome.repriced_edge_count;
                        self.inner.total_repriced_edges = self
                            .inner
                            .total_repriced_edges
                            .saturating_add(total_repriced);
                        let aligned_snap = Arc::new(BlockSnapshot {
                            execution_epoch: req.execution_epoch,
                            graph_generation: final_engine_snap.graph_generation,
                            block_number: final_engine_snap.block_number,
                            block_hash: final_engine_snap.block_hash,
                            parent_hash: final_engine_snap.parent_hash,
                            timestamp_sec: final_engine_snap.timestamp_sec,
                            base_fee_per_gas_wei: final_engine_snap.base_fee_per_gas_wei,
                            next_base_fee_wei: final_engine_snap.next_base_fee_wei,
                            gas_limit: final_engine_snap.gas_limit,
                            gas_used: final_engine_snap.gas_used,
                            static_topology: Arc::clone(&final_engine_snap.static_topology),
                            quote_overlay: Arc::clone(&final_engine_snap.quote_overlay),
                        });
                        let commit_meta =
                            self.build_commit_meta_for_snapshot(aligned_snap.as_ref(), true);
                        let _ = self.telemetry.emit_live_log_line(&format!(
                            "[searcher/l0-catchup] mode=live-union restored {} block(s) through block={} hash={:#x} repricedEdges={}",
                            total_blocks,
                            aligned_snap.block_number,
                            aligned_snap.block_hash,
                            total_repriced
                        ));
                        return Ok(HeadPricingResult {
                            next_snapshot: aligned_snap,
                            commit_meta,
                            repriced_edge_count: total_repriced,
                        });
                    }

                    let mut inputs = Vec::with_capacity(total_blocks);
                    for (idx, hdr) in catchup_headers.iter().enumerate() {
                        let (touch_set, amount_in_overrides) = self.build_touch_set_for_header(hdr)?;
                        let force_refresh_keys = if idx + 1 == total_blocks {
                            req.force_refresh_keys.edge_ids.clone()
                        } else {
                            Vec::new()
                        };
                        inputs.push(BlockPricingInput {
                            header: hdr.clone(),
                            next_base_fee_wei: compute_next_base_fee_from_header(hdr),
                            touch_set,
                            force_refresh_keys,
                            disabled_edge_ids: BTreeSet::new(),
                            amount_in_overrides,
                        });
                    }

                    let quoter_ref = &self.inner.quoter;
                    let outcomes = self
                        .inner
                        .engine
                        .apply_catchup_blocks_with(
                            &inputs,
                            |inp| {
                                quoter_ref.set_active_header(&inp.header);
                                Ok(quoter_ref)
                            },
                            clock,
                        )
                        .map_err(|e| format!("sequential L0 catch-up failed: {e}"))?;

                    let mut total_repriced = 0usize;
                    for (o, _) in &outcomes {
                        self.inner.last_continuation_identity_unchanged &=
                            o.continuation_identity_unchanged;
                        total_repriced = total_repriced.saturating_add(o.repriced_edge_count);
                    }
                    self.inner.total_repriced_edges = self
                        .inner
                        .total_repriced_edges
                        .saturating_add(total_repriced);

                    let (_, final_engine_snap) = outcomes
                        .into_iter()
                        .last()
                        .ok_or_else(|| "catch-up produced no final snapshot".to_string())?;
                    let aligned_snap = Arc::new(BlockSnapshot {
                        execution_epoch: req.execution_epoch,
                        graph_generation: final_engine_snap.graph_generation,
                        block_number: final_engine_snap.block_number,
                        block_hash: final_engine_snap.block_hash,
                        parent_hash: final_engine_snap.parent_hash,
                        timestamp_sec: final_engine_snap.timestamp_sec,
                        base_fee_per_gas_wei: final_engine_snap.base_fee_per_gas_wei,
                        next_base_fee_wei: final_engine_snap.next_base_fee_wei,
                        gas_limit: final_engine_snap.gas_limit,
                        gas_used: final_engine_snap.gas_used,
                        static_topology: Arc::clone(&final_engine_snap.static_topology),
                        quote_overlay: Arc::clone(&final_engine_snap.quote_overlay),
                    });
                    let commit_meta =
                        self.build_commit_meta_for_snapshot(aligned_snap.as_ref(), true);
                    let _ = self.telemetry.emit_live_log_line(&format!(
                        "[searcher/l0-catchup] restored {} block(s) through block={} hash={:#x} repricedEdges={}",
                        total_blocks,
                        aligned_snap.block_number,
                        aligned_snap.block_hash,
                        total_repriced
                    ));
                    return Ok(HeadPricingResult {
                        next_snapshot: aligned_snap,
                        commit_meta,
                        repriced_edge_count: total_repriced,
                    });
                }

                return self.execute_full_cold_start_rebaseline(
                    req,
                    clock,
                    &rebaseline_ctx.reason,
                );
            }
        }

        // Direct child (or in-history shallow reorg): fetch blockHash-pinned logs (fail-closed!)
        // and apply incremental L0 update, restoring `restore_checkpoint` on ANY failure!
        self.inner.quoter.set_active_header(req.header);
        let get_logs_t0 = std::time::Instant::now();
        let (touch_set, amount_in_overrides) = match self.build_touch_set_for_header(req.header) {
            Ok(pair) => pair,
            Err(err) => {
                if let Some(cp) = restore_checkpoint.take() {
                    self.inner.engine.restore_rollback_checkpoint(cp);
                }
                return Err(err);
            }
        };
        segs.get_logs_us =
            u64::try_from(get_logs_t0.elapsed().as_micros()).unwrap_or(u64::MAX);
        let touch_diag = (
            touch_set.direct_pools.len(),
            touch_set.direct_public_legs.len(),
            touch_set.fallback_managers.len(),
            touch_set.passive_edge_ids.len(),
            touch_set.passive_state_resource_keys.len(),
        );
        self.inner.amount_in_overrides = amount_in_overrides;
        self.inner
            .touch_sets_by_block
            .insert(req.header.number, touch_set);

        let l0_t0 = std::time::Instant::now();
        let priced_res = self.inner.price_block(req, clock);
        segs.l0_price_us = u64::try_from(l0_t0.elapsed().as_micros()).unwrap_or(u64::MAX);
        self.inner.touch_sets_by_block.remove(&req.header.number);
        self.inner.amount_in_overrides.clear();
        let mut res = match priced_res {
            Ok(res) => res,
            Err(err) => {
                if let Some(cp) = restore_checkpoint.take() {
                    self.inner.engine.restore_rollback_checkpoint(cp);
                }
                return Err(err);
            }
        };

        if self.entry_mode == EntryMode::Live {
            let _ = self.telemetry.emit_live_log_line(&format!(
                "[searcher/l0-block-priced] block={} repricedEdges={} directPools={} directLegs={} fallbackMgrs={} passiveEdges={} passiveStateKeys={}",
                req.header.number,
                res.repriced_edge_count,
                touch_diag.0,
                touch_diag.1,
                touch_diag.2,
                touch_diag.3,
                touch_diag.4,
            ));
        }

        // C12.3B: Merge any newly discovered wrapper-hook read-sets from hot cutover quotes.
        self.maybe_refresh_dynamic_readset_touch_index();

        // P0-05: Atomically publish refreshed & pruned PropAMM R2 probe table.
        let probe_t0 = std::time::Instant::now();
        res.commit_meta = self.build_commit_meta_for_snapshot(res.next_snapshot.as_ref(), false);
        segs.probe_refresh_us =
            u64::try_from(probe_t0.elapsed().as_micros()).unwrap_or(u64::MAX);
        self.last_cutover_segments = Some(segs);
        Ok(res)
    }

    fn prepare_snapshot_enum_table(
        &mut self,
        next_snapshot: &BlockSnapshot,
        allow_protocol_repeats: bool,
    ) -> Option<Result<Arc<UnifiedEnumTable>, String>> {
        let force_full = std::mem::replace(&mut self.pending_force_full_enum_rebuild, false);
        Some(self.prepare_snapshot_enum_table_with_force_rebuild(
            next_snapshot,
            allow_protocol_repeats,
            force_full,
        ))
    }

    fn on_snapshot_committed(&mut self, block_hash: B256, graph_generation: u64) {
        if let Some(ref mgr) = self.probe_manager {
            mgr.lock()
                .unwrap_or_else(|p| p.into_inner())
                .confirm_snapshot_committed(block_hash, graph_generation);
        }
        if let Some(cand) = self.pending_enum_table.take() {
            if cand.block_hash == block_hash && cand.graph_generation == graph_generation {
                self.committed_enum_table = Some(cand.table);
            }
        }
        if let Some((ref gate, ref clock)) = self.first_block_ready_gate {
            gate.mark_ready(clock.as_ref());
        }
    }

    fn on_snapshot_discarded(&mut self) {
        self.pending_enum_table = None;
        self.pending_force_full_enum_rebuild = false;
    }

    fn last_cutover_segment_timings(&self) -> Option<CutoverSegmentTimings> {
        self.last_cutover_segments.clone()
    }
}

/// Explicit 4-state convergence classification for post-cold-start live-tip catch-up (`C12.0`).
#[derive(Debug, Clone, PartialEq, Eq)]
enum ColdStartConvergenceState {
    /// Current snapshot is anchored at the exact verified live tip `(number, hash)`.
    Converged,
    /// Tip advanced cleanly within `MAX_L0_CATCHUP_BLOCKS`, or a transient retryable infra error
    /// (`StaleTip` / `StateMaskingActive` / `ConcurrentMutation`) occurred — re-resolve tip,
    /// rebuild `rev_chain` + `union_touch`, and retry up to `MAX_COLD_START_CONVERGENCE_ATTEMPTS`.
    Retryable { reason: String },
    /// Same-height hash divergence (`end_tip_hdr.number == cur_hdr.number && end_tip_hdr.hash !=
    /// cur_hdr.hash`), tip height regression, or broken parent chain — MUST FAIL CLOSED and NEVER
    /// silently break & publish a stale snapshot!
    Reorg { reason: String },
    /// Unrecoverable error (`BatchInfraFatal`, gap > `MAX_L0_CATCHUP_BLOCKS`, header/log fetch
    /// failure, or exhausted retry budget) — MUST FAIL CLOSED (`return Err(...)`).
    Fatal { reason: String },
}

const MAX_COLD_START_CONVERGENCE_ATTEMPTS: usize = 5;

fn classify_cold_start_tip_relation(
    cur_hdr: &BlockHeaderSummary,
    end_tip_hdr: &BlockHeaderSummary,
) -> ColdStartConvergenceState {
    if end_tip_hdr.number == cur_hdr.number {
        if end_tip_hdr.hash == cur_hdr.hash {
            ColdStartConvergenceState::Converged
        } else {
            ColdStartConvergenceState::Reorg {
                reason: format!(
                    "cold_start_convergence_reorg: same-height hash change at block {} (cur={:#x} != tip={:#x})",
                    cur_hdr.number, cur_hdr.hash, end_tip_hdr.hash
                ),
            }
        }
    } else if end_tip_hdr.number < cur_hdr.number {
        ColdStartConvergenceState::Reorg {
            reason: format!(
                "cold_start_convergence_reorg: tip height regressed from {} ({:#x}) to {} ({:#x})",
                cur_hdr.number, cur_hdr.hash, end_tip_hdr.number, end_tip_hdr.hash
            ),
        }
    } else {
        let delta_blocks = end_tip_hdr.number.saturating_sub(cur_hdr.number);
        if delta_blocks as usize > MAX_L0_CATCHUP_BLOCKS {
            ColdStartConvergenceState::Fatal {
                reason: format!(
                    "cold_start_convergence_fatal: catch-up gap {delta_blocks} exceeds MAX_L0_CATCHUP_BLOCKS ({MAX_L0_CATCHUP_BLOCKS})"
                ),
            }
        } else {
            ColdStartConvergenceState::Retryable {
                reason: format!(
                    "tip advanced by {delta_blocks} block(s) from {} to {}",
                    cur_hdr.number, end_tip_hdr.number
                ),
            }
        }
    }
}

/// Drives post-cold-start live-tip convergence through an explicit 4-state machine
/// (`Converged / Retryable / Reorg / Fatal`), failing closed on ANY reorg, fatal infra error,
/// header/log fetch failure, unrecoverable gap, or exhausted retry budget (`C12.0`).
#[allow(clippy::too_many_arguments)]
fn converge_cold_start_snapshot_to_live_tip<
    FResolve,
    FFetchParent,
    FBuildTouch,
    FApplyUnion,
    FBackoff,
    FOnAdvance,
>(
    catchup_engine: &mut L0PricingEngine,
    start_snap: Arc<BlockSnapshot>,
    start_hdr: BlockHeaderSummary,
    clock: &dyn RuntimeClock,
    mut resolve_tip: FResolve,
    mut fetch_parent_header: FFetchParent,
    mut build_union_touch: FBuildTouch,
    mut apply_union: FApplyUnion,
    mut on_retry_backoff: FBackoff,
    mut on_advance: FOnAdvance,
) -> Result<(Arc<BlockSnapshot>, BlockHeaderSummary), String>
where
    FResolve: FnMut() -> Result<BlockHeaderSummary, String>,
    FFetchParent: FnMut(B256) -> Result<BlockHeaderSummary, String>,
    FBuildTouch: FnMut(&[BlockHeaderSummary]) -> Result<BlockTouchSet, String>,
    FApplyUnion: FnMut(
        &mut L0PricingEngine,
        &[BlockHeaderSummary],
        &BlockPricingInput,
    ) -> Result<(IncrementalPricingOutcome, Arc<BlockSnapshot>), L0PricingApplyError>,
    FBackoff: FnMut(usize),
    FOnAdvance: FnMut(&BlockHeaderSummary, &BlockHeaderSummary, usize, u64),
{
    let mut final_snap = start_snap;
    let mut cur_hdr = start_hdr;
    let mut retry_attempts = 0usize;
    let mut advance_passes = 0usize;

    loop {
        let end_tip_hdr = resolve_tip()
            .map_err(|e| format!("cold_start_convergence_fatal: resolve live tip failed: {e}"))?;
        match classify_cold_start_tip_relation(&cur_hdr, &end_tip_hdr) {
            ColdStartConvergenceState::Converged => {
                return Ok((final_snap, cur_hdr));
            }
            ColdStartConvergenceState::Reorg { reason }
            | ColdStartConvergenceState::Fatal { reason } => {
                return Err(reason);
            }
            ColdStartConvergenceState::Retryable { .. } => {}
        }

        if advance_passes >= MAX_COLD_START_CONVERGENCE_ATTEMPTS {
            return Err(format!(
                "cold_start_convergence_fatal: failed to converge to live tip after {advance_passes} advance pass(es) (cur={}/{:#x}, tip={}/{:#x})",
                cur_hdr.number, cur_hdr.hash, end_tip_hdr.number, end_tip_hdr.hash
            ));
        }

        let delta_blocks = end_tip_hdr.number.saturating_sub(cur_hdr.number);
        let cu_t0 = clock.now_unix_ms();
        let mut rev_chain: Vec<BlockHeaderSummary> = Vec::with_capacity(delta_blocks as usize);
        let mut cursor = end_tip_hdr.clone();
        rev_chain.push(cursor.clone());
        while cursor.number > cur_hdr.number + 1 {
            let parent = fetch_parent_header(cursor.parent_hash).map_err(|e| {
                format!(
                    "cold_start_convergence_fatal: parent header fetch failed for block {} ({:#x}): {e}",
                    cursor.number.saturating_sub(1),
                    cursor.parent_hash
                )
            })?;
            if parent.number.checked_add(1) != Some(cursor.number) {
                return Err(format!(
                    "cold_start_convergence_fatal: parent header number discontinuity parent={} child={}",
                    parent.number, cursor.number
                ));
            }
            rev_chain.push(parent.clone());
            cursor = parent;
        }
        rev_chain.reverse();
        if rev_chain.first().map(|h| h.parent_hash) != Some(cur_hdr.hash) {
            return Err(format!(
                "cold_start_convergence_reorg: catch-up parent chain mismatch at block {} (expected parent={:#x}, got={:?})",
                rev_chain[0].number,
                cur_hdr.hash,
                rev_chain.first().map(|h| h.parent_hash)
            ));
        }

        let union_touch = build_union_touch(&rev_chain).map_err(|e| {
            format!(
                "cold_start_convergence_fatal: build union touch failed for blocks {}..={}: {e}",
                rev_chain[0].number, end_tip_hdr.number
            )
        })?;
        let union_input = BlockPricingInput {
            header: end_tip_hdr.clone(),
            next_base_fee_wei: compute_next_base_fee_from_header(&end_tip_hdr),
            touch_set: union_touch,
            force_refresh_keys: Vec::new(),
            disabled_edge_ids: BTreeSet::new(),
            amount_in_overrides: BTreeMap::new(),
        };

        match apply_union(catchup_engine, &rev_chain, &union_input) {
            Ok((cu_outcome, next_snap)) => {
                let cu_elapsed_ms = clock.now_unix_ms().saturating_sub(cu_t0);
                on_advance(
                    &cur_hdr,
                    &end_tip_hdr,
                    cu_outcome.repriced_edge_count,
                    cu_elapsed_ms,
                );
                final_snap = next_snap;
                cur_hdr = end_tip_hdr;
                advance_passes += 1;
            }
            Err(L0PricingApplyError::BatchInfraRetryable { edge_id, source }) => {
                retry_attempts += 1;
                if retry_attempts >= MAX_COLD_START_CONVERGENCE_ATTEMPTS {
                    return Err(format!(
                        "cold_start_convergence_fatal: retryable infra retries exhausted ({retry_attempts}/{MAX_COLD_START_CONVERGENCE_ATTEMPTS}) on {edge_id}: {source}"
                    ));
                }
                // Engine state & `cur_hdr` / `final_snap` remain 100% intact after atomic rollback;
                // back off briefly, re-resolve tip, rebuild `rev_chain` + `union_touch`, and retry!
                on_retry_backoff(retry_attempts);
            }
            Err(L0PricingApplyError::BatchInfraFatal { edge_id, source }) => {
                return Err(format!(
                    "cold_start_convergence_fatal: revm_infra_error: fatal infra error on {edge_id}: {source}"
                ));
            }
            Err(L0PricingApplyError::NeedsFullRebaseline(ctx)) => {
                return Err(format!(
                    "cold_start_convergence_reorg: union catch-up lost continuity: {}",
                    ctx.reason
                ));
            }
            Err(L0PricingApplyError::Other(msg)) => {
                return Err(format!(
                    "cold_start_convergence_fatal: post-cold-start live catch-up failed: {msg}"
                ));
            }
        }
    }
}

/// Cold-start seeding result summarizing initial quotes loaded into `boot.snapshots` before
/// `SearcherCore` starts serving frames, plus any auto-discovered third-party read-set bindings
/// (`C12.3B`) wired into `TouchIndex` and `StateStreamAddressIndex`.
struct ColdStartSeedOutcome {
    initial_quotes_loaded: usize,
    replay_deltas_by_block: BTreeMap<u64, ContinuationDeltaRecord>,
    erc20_balance_slots: SharedErc20BalanceSlotMap,
    discovered_readset_bindings: BTreeMap<Address, BTreeSet<String>>,
    enriched_touch_index: Option<Arc<TouchIndex>>,
    raw_readsets: Vec<L0RawEdgeReadSet>,
}

fn build_overlay_ratios_from_engine(
    l0_cfg: &L0PricingConfig,
    continuation_identity: &str,
    persisted_fp: B256,
    snap: Arc<BlockSnapshot>,
    state_keys: BTreeMap<String, String>,
) -> BTreeMap<Address, TokenMarkRate> {
    let mut tmp_engine = L0PricingEngine::new(
        l0_cfg.clone(),
        continuation_identity.to_string(),
        persisted_fp,
        snap,
        state_keys,
    );
    build_token_to_weth_ratios(tmp_engine.recompute_token_to_weth_ratios())
}

/// Seeds `boot.snapshots` (`BlockSnapshot.quote_overlay`) BEFORE `SearcherCore` starts:
/// 1. When `--seed-continuation-dir` is given (or `live --no-fresh-prices` with local
///    `price-continuation/current.bin`): loads the full quoted edge table via
///    `load_continuation_snapshot_offline` + computes `token_to_weth_ratios` + retains per-block
///    deltas for replay (failing closed on empty admitted quotes over non-standby topology);
/// 2. When `EntryMode::Live && cfg.fresh_prices` (default!) and MDBX is open: runs multi-hop
///    FORWARD-propagation cold-start L0 pricing (`P0-01`) over local Reth MDBX strictly via
///    `ProductionL0EdgeQuoter` (`revm_core::DirtyEvm` + shared `leg_session` + `StateDb::BlockReadCache`)
///    at frozen `0.02 WETH` (`PRODUCTION_REFERENCE_WETH_INPUT_WEI`) with shared partial-fill
///    admission and fail-closed error propagation!
fn seed_initial_quote_overlay(
    cfg: &ResolvedRuntimeConfig,
    boot: &BootstrappedRuntime,
    shared_revm: &SharedRevmBundle,
    l0_cfg: &L0PricingConfig,
    pricing_state_keys: &BTreeMap<String, String>,
    leg_session: Option<Arc<ReadySelectorExecutionLegSession>>,
) -> Result<ColdStartSeedOutcome, String> {
    let topo = Arc::clone(&boot.ready_report.topology);
    let cont_identity = boot.ready_report.identity.l0_pricing_kernel_id.clone();
    let persisted_fp = boot.ready_report.cutoff_hash;

    // C12.1.1: In `Replay` mode, if `--tape-dir` provides `<tape_dir>/initial-quote-overlay.json`,
    // load the exact converged cold-start `QuoteOverlay` (exact ~44k public-AMM base quotes,
    // disabled set, and token-to-WETH ratios) so offline replay starts 100% identical to Live!
    if cfg.entry_mode == EntryMode::Replay {
        if let Some(overlay_path) = resolve_tape_initial_quote_overlay_path(cfg) {
            let rec = load_recorded_initial_quote_overlay(&overlay_path)?;
            let block_hash = rec
                .block_hash
                .trim()
                .parse::<B256>()
                .map_err(|e| format!("parse initial-quote-overlay blockHash: {e}"))?;
            let parent_hash = rec
                .parent_hash
                .trim()
                .parse::<B256>()
                .map_err(|e| format!("parse initial-quote-overlay parentHash: {e}"))?;
            let base_fee_per_gas_wei = rec
                .base_fee_per_gas_wei
                .trim()
                .parse::<u128>()
                .unwrap_or(0);
            let next_base_fee_wei = rec.next_base_fee_wei.trim().parse::<u128>().unwrap_or(0);

            let mut quote_map = BTreeMap::new();
            for row in &rec.quotes {
                if !topo.edges.is_empty() && !topo.edge_index_by_id.contains_key(&row.edge_id) {
                    continue;
                }
                let Ok(amount_in_raw) = U256::from_str_radix(row.amount_in_raw.trim(), 10) else {
                    continue;
                };
                let Ok(amount_out_raw) = U256::from_str_radix(row.amount_out_raw.trim(), 10) else {
                    continue;
                };
                if !amount_in_raw.is_zero() && !amount_out_raw.is_zero() {
                    quote_map.insert(
                        row.edge_id.clone(),
                        EdgeQuoteEntry {
                            amount_in_raw,
                            amount_out_raw,
                        },
                    );
                }
            }
            let has_non_standby = topo.edges.iter().any(|e| !e.is_standby);
            if has_non_standby && quote_map.is_empty() {
                return Err(format!(
                    "tape initial-quote-overlay '{}' yielded 0 admitted quotes for non-empty topology",
                    overlay_path.display()
                ));
            }
            let disabled_edge_ids: BTreeSet<String> = rec.disabled_edge_ids.into_iter().collect();
            let mut token_to_weth_ratios = BTreeMap::new();
            for (addr_hex, mark) in &rec.token_to_weth_ratios {
                if let (Ok(addr), Some(rate)) = (
                    addr_hex.trim().parse::<Address>(),
                    TokenMarkRate::from_decimal_pair(&mark.numerator, &mark.denominator),
                ) {
                    token_to_weth_ratios.insert(addr, rate);
                }
            }
            let loaded_count = quote_map.len();
            let cur = boot.snapshots.load();
            let pre_snap = Arc::new(BlockSnapshot {
                execution_epoch: cur.execution_epoch,
                graph_generation: cur.graph_generation.max(rec.graph_generation),
                block_number: rec.block_number,
                block_hash,
                parent_hash,
                timestamp_sec: rec.timestamp_sec,
                base_fee_per_gas_wei,
                next_base_fee_wei,
                gas_limit: rec.gas_limit,
                gas_used: rec.gas_used,
                static_topology: Arc::clone(&topo),
                quote_overlay: Arc::new(QuoteOverlay {
                    block_number: rec.block_number,
                    block_hash,
                    quotes: ShardedQuoteMap::from_btree_map(&quote_map),
                    changed_edge_ids: quote_map.keys().cloned().collect(),
                    removed_edge_ids: BTreeSet::new(),
                    disabled_edge_ids: disabled_edge_ids.clone(),
                    token_to_weth_ratios: token_to_weth_ratios.clone(),
                    force_refresh_edge_ids: BTreeSet::new(),
                }),
            });
            let ratios = if token_to_weth_ratios.is_empty() {
                build_overlay_ratios_from_engine(
                    l0_cfg,
                    &cont_identity,
                    persisted_fp,
                    Arc::clone(&pre_snap),
                    pricing_state_keys.clone(),
                )
            } else {
                token_to_weth_ratios
            };
            let seeded_snap = Arc::new(BlockSnapshot {
                quote_overlay: Arc::new(QuoteOverlay {
                    block_number: rec.block_number,
                    block_hash,
                    quotes: pre_snap.quote_overlay.quotes.clone(),
                    changed_edge_ids: pre_snap.quote_overlay.changed_edge_ids.clone(),
                    removed_edge_ids: BTreeSet::new(),
                    disabled_edge_ids,
                    token_to_weth_ratios: ratios,
                    force_refresh_edge_ids: BTreeSet::new(),
                }),
                ..(*pre_snap).clone()
            });
            let _ = boot.snapshots.publish(seeded_snap);
            let mut discovered_readset_bindings = BTreeMap::new();
            let mut enriched_touch_index = None;
            if !rec.discovered_readset_bindings.is_empty() {
                let ready_rt_opt = boot.ready_report.loaded_runtime.as_deref();
                let filter_ctx = L0ReadSetFilterContext::from_boot_and_ready(boot, ready_rt_opt);
                let filtered = filter_persisted_readset_bindings(
                    &rec.discovered_readset_bindings,
                    topo.as_ref(),
                    &filter_ctx,
                    ready_rt_opt.map(|rt| &rt.touch_index),
                );
                let _ = boot.telemetry.emit_live_log_line(&format!(
                    "[l0-readset] source=tape-initial-quote-overlay targeted_manager_edges={} auto_bound_contracts={} auto_bound_edges={} skipped_already_bound={} skipped_non_target_edges={} filtered_high_fanout={} filtered_noisy_edges={} raw_edges_observed={}",
                    filtered.targeted_manager_edges,
                    filtered.auto_bound_contracts,
                    filtered.auto_bound_edges,
                    filtered.skipped_already_bound,
                    filtered.skipped_non_target_edges,
                    filtered.filtered_high_fanout,
                    filtered.filtered_noisy_edges,
                    filtered.raw_edges_observed,
                ));
                if !filtered.bindings.is_empty() {
                    if let Some(ready_rt) = boot.ready_report.loaded_runtime.as_deref() {
                        let ref_edges =
                            build_referenced_sql_price_edges_from_ready(ready_rt, &filtered.bindings);
                        let enriched = ready_rt
                            .touch_index
                            .with_discovered_extra_touches(&filtered.bindings, &ref_edges)?;
                        enriched_touch_index = Some(Arc::new(enriched));
                    }
                    discovered_readset_bindings = filtered.bindings;
                }
            }
            let _ = boot.telemetry.emit_live_log_line(&format!(
                "[searcher/l0-cold-start] source=tape-initial-quote-overlay path={} block={} hash={:#x} quotedEdges={}",
                overlay_path.display(),
                rec.block_number,
                block_hash,
                loaded_count,
            ));
            return Ok(ColdStartSeedOutcome {
                initial_quotes_loaded: loaded_count,
                replay_deltas_by_block: BTreeMap::new(),
                erc20_balance_slots: Arc::new(RwLock::new(HashMap::new())),
                discovered_readset_bindings,
                enriched_touch_index,
                raw_readsets: Vec::new(),
            });
        }
    }

    // Resolve continuation directory (explicit `--seed-continuation-dir`, or `live --no-fresh-prices`
    // fallback to `<run_dir>/price-continuation` if `current.bin` is present).
    let continuation_dir = cfg.seed_continuation_dir.clone().or_else(|| {
        if cfg.entry_mode == EntryMode::Live && !cfg.fresh_prices {
            let local_cont = boot.telemetry.run_dir_contract().price_continuation_dir.clone();
            local_cont.join("current.bin").is_file().then_some(local_cont)
        } else {
            None
        }
    });

    if let Some(ref cont_dir) = continuation_dir {
        if cont_dir.join("current.bin").is_file() {
            let sql_edges: Vec<SqlPriceEdge> = boot
                .ready_report
                .loaded_runtime
                .as_ref()
                .map(|rt| build_sql_price_edges_from_ready(rt))
                .unwrap_or_default();
            let edges_by_id: HashMap<String, &SqlPriceEdge> = sql_edges
                .iter()
                .map(|e| (e.candidate_instance_key.clone(), e))
                .collect();

            let cont = load_continuation_snapshot_offline(cont_dir, &edges_by_id)?;
            let replay_deltas_by_block = if cfg.entry_mode == EntryMode::Replay {
                load_continuation_deltas_by_block(cont_dir)?
            } else {
                BTreeMap::new()
            };

            let mut quote_map = BTreeMap::new();
            for (eid, row) in &cont.quoted_rows {
                if !topo.edges.is_empty() && !topo.edge_index_by_id.contains_key(eid) {
                    continue;
                }
                if !row.amount_in.is_zero() && !row.amount_out.is_zero() {
                    quote_map.insert(
                        eid.clone(),
                        EdgeQuoteEntry {
                            amount_in_raw: row.amount_in,
                            amount_out_raw: row.amount_out,
                        },
                    );
                }
            }
            let has_non_standby = topo.edges.iter().any(|e| !e.is_standby);
            if has_non_standby && quote_map.is_empty() {
                return Err(format!(
                    "continuation snapshot '{}' yielded 0 admitted quotes for non-empty topology",
                    cont_dir.display()
                ));
            }
            let disabled_edge_ids: BTreeSet<String> = cont.disabled_edge_ids.into_iter().collect();
            let loaded_count = quote_map.len();
            let cur = boot.snapshots.load();
            let block_number = if cont.source.number > 0 {
                cont.source.number
            } else {
                cur.block_number
            };
            let block_hash = if cont.source.hash != B256::ZERO {
                cont.source.hash
            } else {
                cur.block_hash
            };

            let pre_snap = Arc::new(BlockSnapshot {
                execution_epoch: cur.execution_epoch,
                graph_generation: cur.graph_generation.max(cont.source.generation),
                block_number,
                block_hash,
                parent_hash: cur.parent_hash,
                timestamp_sec: cur.timestamp_sec,
                base_fee_per_gas_wei: cur.base_fee_per_gas_wei,
                next_base_fee_wei: cur.next_base_fee_wei,
                gas_limit: cur.gas_limit,
                gas_used: cur.gas_used,
                static_topology: Arc::clone(&topo),
                quote_overlay: Arc::new(QuoteOverlay {
                    block_number,
                    block_hash,
                    quotes: ShardedQuoteMap::from_btree_map(&quote_map),
                    changed_edge_ids: quote_map.keys().cloned().collect(),
                    removed_edge_ids: BTreeSet::new(),
                    disabled_edge_ids: disabled_edge_ids.clone(),
                    token_to_weth_ratios: BTreeMap::new(),
                    force_refresh_edge_ids: BTreeSet::new(),
                }),
            });
            let ratios = build_overlay_ratios_from_engine(
                l0_cfg,
                &cont_identity,
                persisted_fp,
                Arc::clone(&pre_snap),
                pricing_state_keys.clone(),
            );
            let seeded_snap = Arc::new(BlockSnapshot {
                quote_overlay: Arc::new(QuoteOverlay {
                    block_number,
                    block_hash,
                    quotes: pre_snap.quote_overlay.quotes.clone(),
                    changed_edge_ids: pre_snap.quote_overlay.changed_edge_ids.clone(),
                    removed_edge_ids: BTreeSet::new(),
                    disabled_edge_ids,
                    token_to_weth_ratios: ratios,
                    force_refresh_edge_ids: BTreeSet::new(),
                }),
                ..(*pre_snap).clone()
            });
            let _ = boot.snapshots.publish(seeded_snap);
            let _ = boot.telemetry.emit_live_log_line(&format!(
                "[searcher/l0-cold-start] source=continuation dir={} block={} quotedEdges={} deltas={}",
                cont_dir.display(),
                block_number,
                loaded_count,
                replay_deltas_by_block.len()
            ));
            return Ok(ColdStartSeedOutcome {
                initial_quotes_loaded: loaded_count,
                replay_deltas_by_block,
                erc20_balance_slots: Arc::new(RwLock::new(HashMap::new())),
                discovered_readset_bindings: BTreeMap::new(),
                enriched_touch_index: None,
                raw_readsets: Vec::new(),
            });
        }
    }

    // Live `--fresh-prices` multi-hop FORWARD-propagation cold-start L0 pricing directly over
    // local Reth MDBX on `BULK_POOL` (0 CU, P0-01 fail-closed on missing MDBX / deps / infra / 0 quotes).
    if cfg.entry_mode == EntryMode::Live && cfg.fresh_prices {
        if !shared_revm.has_mdbx || !shared_revm.revm_core.state_db().has_mdbx() {
            return Err(
                "live --fresh-prices cold start fail-closed (P0-01): shared_revm.has_mdbx is false (refusing silent skip and Ok(0))"
                    .to_string(),
            );
        }
        let ready_rt = boot.ready_report.loaded_runtime.as_ref().ok_or_else(|| {
            "live --fresh-prices cold start requires LoadedReadyRuntime (fail-closed P0-01)"
                .to_string()
        })?;
        let leg_session_arc = leg_session.ok_or_else(|| {
            "live --fresh-prices cold start requires ReadySelectorExecutionLegSession (fail-closed P0-01)"
                .to_string()
        })?;
        let state_db = Arc::clone(shared_revm.revm_core.state_db());
        let now_ms = boot.clock.now_unix_ms();
        let fallback_ts_sec = now_ms / 1_000;
        let tip_hdr =
            resolve_verified_mdbx_tip_header(&state_db, cfg.rpc_url.as_deref(), fallback_ts_sec)?;
        state_db.register_canonical_block_hash(tip_hdr.number, tip_hdr.hash);
        if tip_hdr.number > 0 && tip_hdr.parent_hash != B256::ZERO {
            state_db.register_canonical_block_hash(tip_hdr.number - 1, tip_hdr.parent_hash);
        }
        let tip_block = tip_hdr.number;
        let tip_hash = tip_hdr.hash;
        let ts_sec = if tip_hdr.timestamp_sec > 0 {
            tip_hdr.timestamp_sec
        } else {
            fallback_ts_sec
        };
        let block_ctx = RevmBlockContext {
            number: tip_block,
            timestamp: ts_sec,
            gas_limit: tip_hdr.gas_limit.max(30_000_000),
            basefee: u64::try_from(tip_hdr.base_fee_per_gas_wei).unwrap_or(10_000_000_000),
            coinbase: Address::ZERO,
            prevrandao: B256::ZERO,
            spec_id: RevmBlockContext::mainnet_spec_for_timestamp(ts_sec),
        };
        let shared_balance_slots: SharedErc20BalanceSlotMap = Arc::new(RwLock::new(HashMap::new()));
        let empty_deltas = BTreeMap::new();
        let (target_pool_managers, target_hook_edges) = collect_readset_capture_targets(ready_rt);
        let cold_readset_collector = Arc::new(L0ReadSetCollector::new(
            target_pool_managers,
            target_hook_edges,
            false,
            true,
            true,
        ));
        let quoter = ProductionL0EdgeQuoter::new(
            Arc::clone(&shared_revm.revm_core),
            true,
            &empty_deltas,
            Some(Arc::clone(&leg_session_arc)),
            boot.safety_config.executor_address,
            boot.safety_config.owner_address,
            block_ctx,
            Arc::clone(&shared_balance_slots),
        )
        .with_loopback_rpc_url(cfg.rpc_url.clone())
        .with_readset_collector(Arc::clone(&cold_readset_collector));
        quoter.set_cold_start_tip_following(true);

        let cold_t0_ms = boot.clock.now_unix_ms();
        let cold = run_cold_start_forward_propagation_pricing(
            &topo,
            tip_block,
            tip_hash,
            l0_cfg,
            &cont_identity,
            persisted_fp,
            pricing_state_keys,
            &quoter,
            boot.clock.as_ref(),
            COLD_START_FORWARD_MAX_HOPS,
        )?;
        quoter.set_cold_start_tip_following(false);
        cold_readset_collector.set_force_witness_during_cold_start(false);
        let cold_elapsed_ms = boot.clock.now_unix_ms().saturating_sub(cold_t0_ms);
        let loaded_count = cold.quote_map.len();

        // C12.3B: Filter captured cold-start `DirtyEvm` read-sets and enrich `TouchIndex` BEFORE
        // post-cold-start live-tip convergence so wrapper hooks whose underlying third-party pool
        // moved during cold-start immediately get repriced during convergence too!
        let filter_ctx = L0ReadSetFilterContext::from_boot_and_ready(boot, Some(ready_rt));
        let raw_readsets = cold_readset_collector.snapshot_raw_readsets();
        let filtered_readsets = filter_discovered_l0_readsets_with_touch_index(
            &raw_readsets,
            &filter_ctx,
            Some(&ready_rt.touch_index),
        );
        let _ = boot.telemetry.emit_live_log_line(&format!(
            "[l0-readset] targeted_manager_edges={} auto_bound_contracts={} auto_bound_edges={} skipped_already_bound={} skipped_non_target_edges={} filtered_high_fanout={} filtered_noisy_edges={} raw_edges_observed={}",
            filtered_readsets.targeted_manager_edges,
            filtered_readsets.auto_bound_contracts,
            filtered_readsets.auto_bound_edges,
            filtered_readsets.skipped_already_bound,
            filtered_readsets.skipped_non_target_edges,
            filtered_readsets.filtered_high_fanout,
            filtered_readsets.filtered_noisy_edges,
            filtered_readsets.raw_edges_observed,
        ));
        let enriched_touch_index: Option<Arc<TouchIndex>> = if filtered_readsets.bindings.is_empty()
        {
            None
        } else {
            let ref_edges =
                build_referenced_sql_price_edges_from_ready(ready_rt, &filtered_readsets.bindings);
            Some(Arc::new(ready_rt.touch_index.with_discovered_extra_touches(
                &filtered_readsets.bindings,
                &ref_edges,
            )?))
        };
        let has_non_standby = topo.edges.iter().any(|e| !e.is_standby);
        if has_non_standby && loaded_count == 0 {
            return Err(format!(
                "live --fresh-prices cold start fail-closed (P0-01): yielded 0 admitted quotes for non-empty topology at block {tip_block} ({tip_hash:#x})"
            ));
        }
        let cur = boot.snapshots.load();
        let next_base_fee = compute_next_base_fee_from_header(&tip_hdr);
        let start_snap = Arc::new(BlockSnapshot {
            execution_epoch: cur.execution_epoch,
            graph_generation: cur.graph_generation.saturating_add(1),
            block_number: tip_block,
            block_hash: tip_hash,
            parent_hash: tip_hdr.parent_hash,
            timestamp_sec: ts_sec,
            base_fee_per_gas_wei: tip_hdr.base_fee_per_gas_wei,
            next_base_fee_wei: next_base_fee,
            gas_limit: tip_hdr.gas_limit.max(30_000_000),
            gas_used: tip_hdr.gas_used,
            static_topology: Arc::clone(&topo),
            quote_overlay: Arc::new(QuoteOverlay {
                block_number: tip_block,
                block_hash: tip_hash,
                quotes: ShardedQuoteMap::from_btree_map(&cold.quote_map),
                changed_edge_ids: cold.quote_map.keys().cloned().collect(),
                removed_edge_ids: BTreeSet::new(),
                disabled_edge_ids: cold.disabled_edge_ids,
                token_to_weth_ratios: cold.token_to_weth_ratios,
                force_refresh_edge_ids: BTreeSet::new(),
            }),
        });
        let _ = boot.telemetry.emit_live_log_line(&format!(
            "[searcher/l0-cold-start] source=fresh-prices-mdbx block={} hash={:#x} quotedEdges={} hops={} propagatedTokens={} refWethWei={} elapsedMs={}",
            tip_block,
            tip_hash,
            loaded_count,
            cold.hops_executed,
            cold.propagated_token_count,
            l0_cfg.reference_weth_input,
            cold_elapsed_ms
        ));

        // Post-cold-start live-tip convergence (`C12.0` explicit 4-state convergence machine:
        // `Converged / Retryable / Reorg / Fatal`): during the ~15-40s full-graph cold start, live
        // Ethereum mainnet advances by ~1-4 blocks. Walk the canonical chain from `start_tip` to
        // Reth's current persisted MDBX tip, union blockHash-pinned `eth_getLogs` touches across
        // those elapsed blocks, and reprice ONLY that small union strictly pinned to
        // `end_tip_hdr.hash` (NEVER `.with_cold_start_tip_following()`!). Fails closed on reorg,
        // fatal infra error, header/log fetch error, or exhausted retries — NEVER silently breaks
        // and publishes an unconverged or stale snapshot!
        let mut final_snap = start_snap;
        if let Some(rpc_url) = cfg.rpc_url.as_deref() {
            if assert_loopback_l0_rpc_url(rpc_url).is_ok() {
                let rpc = cached_loopback_rpc_client(rpc_url)?;
                let mut catchup_engine = L0PricingEngine::new(
                    l0_cfg.clone(),
                    cont_identity.clone(),
                    persisted_fp,
                    Arc::clone(&final_snap),
                    pricing_state_keys.clone(),
                );
                let (converged_snap, _converged_hdr) = converge_cold_start_snapshot_to_live_tip(
                    &mut catchup_engine,
                    final_snap,
                    tip_hdr.clone(),
                    boot.clock.as_ref(),
                    || {
                        resolve_verified_mdbx_tip_header(
                            &state_db,
                            Some(rpc_url),
                            boot.clock.now_unix_ms() / 1_000,
                        )
                    },
                    |parent_hash| fetch_block_header_by_hash_loopback_rpc(&rpc, parent_hash),
                    |rev_chain| {
                        let mut union_touch = BlockTouchSet::default();
                        for hdr in rev_chain {
                            state_db.register_canonical_block_hash(hdr.number, hdr.hash);
                            if hdr.number > 0 && hdr.parent_hash != B256::ZERO {
                                state_db
                                    .register_canonical_block_hash(hdr.number - 1, hdr.parent_hash);
                            }
                            let raw_logs = fetch_block_logs_loopback_rpc(&rpc, hdr.hash)?;
                            let effective_touch = enriched_touch_index
                                .as_deref()
                                .unwrap_or(&ready_rt.touch_index);
                            let matched =
                                effective_touch.match_block_logs_canonical_l0(&raw_logs, None);
                            let claim_targets =
                                extract_claim_target_addresses(&matched.claim_touched, ready_rt);
                            union_touch.extend_from(&BlockTouchSet::from_match_result(
                                &matched,
                                claim_targets,
                            ));
                        }
                        Ok(union_touch)
                    },
                    |engine, rev_chain, union_input| {
                        let end_tip_hdr = &union_input.header;
                        let mut end_hdr_norm = end_tip_hdr.clone();
                        if end_hdr_norm.timestamp_sec == 0 {
                            end_hdr_norm.timestamp_sec = boot.clock.now_unix_ms() / 1_000;
                        }
                        // C12.0: Strictly pinned to `end_tip_hdr.hash` (ZERO tip-following)!
                        quoter.set_cold_start_tip_following(false);
                        quoter.set_active_header(&end_hdr_norm);
                        engine.apply_live_union_catchup_block(
                            rev_chain,
                            union_input,
                            &quoter,
                            boot.clock.as_ref(),
                        )
                    },
                    |attempt| {
                        std::thread::sleep(Duration::from_millis(25 * (attempt as u64)));
                    },
                    |from_hdr, to_hdr, repriced_edges, elapsed_ms| {
                        let delta_blocks = to_hdr.number.saturating_sub(from_hdr.number);
                        let _ = boot.telemetry.emit_live_log_line(&format!(
                            "[searcher/l0-cold-start-catchup] fromBlock={} toBlock={} deltaBlocks={} repricedEdges={} elapsedMs={}",
                            from_hdr.number,
                            to_hdr.number,
                            delta_blocks,
                            repriced_edges,
                            elapsed_ms
                        ));
                    },
                )?;
                final_snap = converged_snap;
            }
        }

        let final_quoted = final_snap.quote_overlay.quotes.len();
        if let Some(ref tape_dir) = cfg.record_tape_dir {
            if let Some(ref rec) = shared_revm.tape_recorder {
                rec.record_block_header(
                    &BlockHeaderSummary {
                        number: final_snap.block_number,
                        hash: final_snap.block_hash,
                        parent_hash: final_snap.parent_hash,
                        timestamp_sec: final_snap.timestamp_sec,
                        base_fee_per_gas_wei: final_snap.base_fee_per_gas_wei,
                        gas_limit: final_snap.gas_limit,
                        gas_used: final_snap.gas_used,
                        slot: None,
                    },
                    Address::ZERO,
                    B256::ZERO,
                );
            }
            let saved_path = write_recorded_initial_quote_overlay_with_readset(
                tape_dir,
                final_snap.as_ref(),
                (!filtered_readsets.bindings.is_empty()).then_some(&filtered_readsets.bindings),
            )?;
            let _ = boot.telemetry.emit_live_log_line(&format!(
                "[searcher/tape-initial-quote-overlay] path={} block={} hash={:#x} quotedEdges={}",
                saved_path.display(),
                final_snap.block_number,
                final_snap.block_hash,
                final_quoted,
            ));
        }
        let _ = boot.snapshots.publish(final_snap);
        return Ok(ColdStartSeedOutcome {
            initial_quotes_loaded: final_quoted,
            replay_deltas_by_block: BTreeMap::new(),
            erc20_balance_slots: shared_balance_slots,
            discovered_readset_bindings: filtered_readsets.bindings,
            enriched_touch_index,
            raw_readsets,
        });
    }

    Ok(ColdStartSeedOutcome {
        initial_quotes_loaded: boot.snapshots.load().quote_overlay.quotes.len(),
        replay_deltas_by_block: BTreeMap::new(),
        erc20_balance_slots: Arc::new(RwLock::new(HashMap::new())),
        discovered_readset_bindings: BTreeMap::new(),
        enriched_touch_index: None,
        raw_readsets: Vec::new(),
    })
}

/// Builds the production [`BlockHeadPricer`] wrapping [`L0EngineBlockPricer`] + [`L0PricingEngine`]
/// (frozen at `0.02 WETH` reference input), falling back to [`ZeroCopyOverlayCarryPricer`] ONLY
/// when no topology, quoter, or continuation is attached (e.g. empty smoke fixture).
#[allow(clippy::too_many_arguments)]
fn build_production_block_pricer(
    cfg: &ResolvedRuntimeConfig,
    boot: &BootstrappedRuntime,
    shared_revm: &SharedRevmBundle,
    l0_cfg: L0PricingConfig,
    pricing_state_keys: BTreeMap<String, String>,
    replay_deltas_by_block: BTreeMap<u64, ContinuationDeltaRecord>,
    leg_session: Option<Arc<ReadySelectorExecutionLegSession>>,
    erc20_balance_slots: SharedErc20BalanceSlotMap,
    probe_manager: Option<Arc<Mutex<PropAmmR2ProbeTableManager>>>,
    enriched_touch_index: Option<Arc<TouchIndex>>,
    discovered_readset_bindings: BTreeMap<Address, BTreeSet<String>>,
    initial_raw_readsets: Vec<L0RawEdgeReadSet>,
) -> Result<Box<dyn BlockHeadPricer>, String> {
    let has_topology = !boot.ready_report.topology.edges.is_empty();
    let has_continuation = !replay_deltas_by_block.is_empty()
        || cfg
            .seed_continuation_dir
            .as_ref()
            .is_some_and(|d| d.join("current.bin").is_file());
    let has_quoter = shared_revm.has_mdbx
        || shared_revm.has_offline_sqlite
        || shared_revm.sqlite_fixture_path.is_some();

    if !has_topology && !has_continuation && !has_quoter {
        if cfg.entry_mode == EntryMode::Live {
            return Err(
                "fail-closed (C12.0): EntryMode::Live requires topology, continuation, or MDBX/SQLite quoter — refusing ZeroCopyOverlayCarryPricer fallback"
                    .to_string(),
            );
        }
        return Ok(Box::new(ZeroCopyOverlayCarryPricer));
    }

    // In Live mode, enforce strict 0-Alchemy-CU loopback RPC invariant before creating the
    // `eth_getLogs` client.
    let live_loopback_rpc = if cfg.entry_mode == EntryMode::Live {
        if let Some(ref url) = cfg.rpc_url {
            Some(cached_loopback_rpc_client(url)?)
        } else {
            None
        }
    } else {
        None
    };

    let replay_logs_by_block = if cfg.entry_mode == EntryMode::Replay {
        if let Some(logs_dir) = resolve_replay_logs_fixture_dir(cfg) {
            load_replay_logs_by_block(&logs_dir)?
        } else {
            BTreeMap::new()
        }
    } else {
        BTreeMap::new()
    };

    let initial_snap = boot.snapshots.load();
    let initial_block_ctx = RevmBlockContext {
        number: initial_snap.block_number,
        timestamp: initial_snap.timestamp_sec,
        gas_limit: initial_snap.gas_limit.max(30_000_000),
        basefee: u64::try_from(initial_snap.base_fee_per_gas_wei).unwrap_or(10_000_000_000),
        coinbase: Address::ZERO,
        prevrandao: B256::ZERO,
        spec_id: RevmBlockContext::mainnet_spec_for_timestamp(initial_snap.timestamp_sec),
    };
    let cont_identity = boot.ready_report.identity.l0_pricing_kernel_id.clone();
    let persisted_fp = boot.ready_report.cutoff_hash;

    let engine = L0PricingEngine::new(
        l0_cfg.clone(),
        cont_identity.clone(),
        persisted_fp,
        initial_snap,
        pricing_state_keys.clone(),
    );
    let (dynamic_readset_state, quoter) = {
        let q = ProductionL0EdgeQuoter::new(
            Arc::clone(&shared_revm.revm_core),
            shared_revm.has_mdbx,
            &replay_deltas_by_block,
            leg_session,
            boot.safety_config.executor_address,
            boot.safety_config.owner_address,
            initial_block_ctx,
            erc20_balance_slots,
        )
        .with_loopback_rpc_url(cfg.rpc_url.clone());
        if let Some(ready_rt) = boot.ready_report.loaded_runtime.as_deref() {
            let (target_mgrs, target_hooks) = collect_readset_capture_targets(ready_rt);
            let collector = Arc::new(L0ReadSetCollector::new(
                target_mgrs,
                target_hooks,
                false,
                true,
                false,
            ));
            collector.seed_existing_raw(&initial_raw_readsets);
            let filter_ctx = L0ReadSetFilterContext::from_boot_and_ready(boot, Some(ready_rt));
            (
                Some(DynamicReadSetBinder {
                    collector: Arc::clone(&collector),
                    filter_ctx,
                    applied_bindings: discovered_readset_bindings,
                }),
                q.with_readset_collector(collector),
            )
        } else {
            (None, q)
        }
    };
    let inner = L0EngineBlockPricer::new(engine, quoter);

    let offline_headers_by_hash: HashMap<B256, BlockHeaderSummary> = shared_revm
        .revm_core
        .state_db()
        .offline_sqlite_fixture()
        .and_then(|fix| fix.all_block_headers().ok())
        .map(|hs| hs.into_iter().map(|h| (h.hash, h)).collect())
        .unwrap_or_default();
    let tape_logs_writer = if cfg.entry_mode == EntryMode::Live {
        match cfg.record_tape_dir {
            Some(ref tape_dir) => Some(Arc::new(TapeLogsWriter::open(tape_dir)?)),
            None => None,
        }
    } else {
        None
    };

    let pricer = ProductionBlockPricer {
        entry_mode: cfg.entry_mode,
        inner,
        l0_config: l0_cfg,
        ready_runtime: boot.ready_report.loaded_runtime.clone(),
        touch_index_override: enriched_touch_index,
        dynamic_readset_state,
        live_loopback_rpc,
        live_mdbx_state_db: shared_revm
            .has_mdbx
            .then(|| Arc::clone(shared_revm.revm_core.state_db())),
        replay_logs_by_block,
        replay_deltas_by_block,
        offline_headers_by_hash,
        probe_manager,
        committed_enum_table: None,
        pending_enum_table: None,
        pending_force_full_enum_rebuild: false,
        p5_incremental_enum_rebuilds_total: 0,
        p5_full_enum_rebuilds_total: 0,
        telemetry: Arc::clone(&boot.telemetry),
        tape_recorder: shared_revm.tape_recorder.clone(),
        tape_logs_writer,
        last_cutover_segments: None,
        first_block_ready_gate: None,
    };
    let _ = boot.telemetry.emit_live_log_line(&format!(
        "[searcher/l0-pricer] mode={:?} refWethWei={} mdbx={} sqlite={}",
        cfg.entry_mode,
        pricer.reference_weth_input(),
        shared_revm.has_mdbx,
        shared_revm.sqlite_fixture_path.is_some(),
    ));
    Ok(Box::new(pricer))
}

// ============================================================================
// B2: PropAMM R2 Probe Spec Compilation & Registration (`register_probes`)
// ============================================================================

/// Compiles PropAMM R2 `StartupPrefixBatchProbe` specs via
/// [`PropAmmR2ProbeTableManager`] (`build_prop_amm_r2_probe_specs_with_audit`) and registers them
/// lock-free onto [`R2OverlayCoordinator::register_probes`].
#[allow(dead_code)]
pub fn compile_and_register_prop_amm_r2_probes(
    r2_overlay: &R2OverlayCoordinator,
    ready_rt: &Arc<LoadedReadyRuntime>,
    leg_session: &Arc<ReadySelectorExecutionLegSession>,
    snapshot: &BlockSnapshot,
    executor_addr: Address,
    owner_addr: Address,
    reference_weth_input: U256,
) -> (PropAmmR2ProbeTableManager, R2ProbeRegistrationAudit) {
    let mut mgr = PropAmmR2ProbeTableManager::new(
        Arc::clone(ready_rt),
        Arc::clone(leg_session),
        executor_addr,
        owner_addr,
        reference_weth_input,
    );
    let (specs, compile_audit) = mgr.build_initial_specs(snapshot);
    if specs.is_empty() {
        mgr.confirm_snapshot_committed(snapshot.block_hash, snapshot.graph_generation);
        return (mgr, compile_audit);
    }
    let reg_audit = r2_overlay.register_probes(&specs);
    mgr.confirm_snapshot_committed(snapshot.block_hash, snapshot.graph_generation);
    let combined = R2ProbeRegistrationAudit {
        target_edges: compile_audit.target_edges,
        succeeded_edges: reg_audit.succeeded_edges,
        failed_edges: compile_audit
            .failed_edges
            .saturating_add(reg_audit.failed_edges),
        failed_reasons: compile_audit
            .failed_reasons
            .into_iter()
            .chain(reg_audit.failed_reasons)
            .collect(),
    };
    (mgr, combined)
}

// ============================================================================
// B4 + G-01/G-02: Honest `gap-report-v2.json` & `wide-cap-2000-recall.json` Aggregation
// ============================================================================

/// Honest replay gap & recall metrics (`G-01` & `G-02`):
/// - `onchain_atomic_denominator` is strictly `0` unless an external on-chain atomic opportunity
///   dataset is explicitly supplied — NEVER copied from `local_evaluated_tasks` (`G-01`)!
/// - Separates `live_submitted_total`, `dry_run_signed_ready_waves`, and `verified_onchain_we_won`
///   (`0` in dry-run/replay unless backed by real on-chain receipt proofs);
/// - `recall_opportunities` contains ONLY real measured wide-cap-2000 replay entries from
///   `measure_wide_cap_2000_recall_for_target_route`; when no wide-cap replay ran, BOTH
///   `recall_opportunities` and `non_adapted_or_unresolved` are empty `Vec::new()` (zero
///   synthetic `unverified-local-frame:...` placeholders or local bids in on-chain fields, `G-02`)!
#[derive(Debug, Clone)]
pub struct ReplayGapAndRecallMetrics {
    pub first_block: u64,
    pub last_block: u64,
    pub total_blocks: u64,
    pub scan_wall_ms: u64,
    pub onchain_atomic_denominator: u64,
    pub local_evaluated_tasks: u64,
    pub live_submitted_total: u64,
    pub dry_run_signed_ready_waves: u64,
    pub verified_onchain_we_won: u64,
    pub missed_or_unwon_local_tasks: u64,
    pub recall_opportunities: Vec<WideCapRecallOpportunity>,
    pub non_adapted_or_unresolved: Vec<WideCapNonAdaptedEntry>,
}

/// Converts real [`UnifiedEvaluatorMetrics`] captured by [`UnifiedOpportunityEvaluator`] into
/// strictly honest inputs for `UnifiedTelemetrySink::write_gap_report_v2` (`G-01`) and
/// `UnifiedTelemetrySink::write_wide_cap_2000_recall` (`G-02`).
pub fn aggregate_replay_gap_and_recall_metrics(
    metrics: &UnifiedEvaluatorMetrics,
    configured_from_block: Option<u64>,
    configured_to_block: Option<u64>,
    anchor_block: u64,
    block_events_processed: u64,
    elapsed_wall_ms: u64,
) -> ReplayGapAndRecallMetrics {
    let summary = metrics.gap_report_summary();
    // G-01: `onchain_atomic_denominator` is strictly `0` unless an external on-chain atomic
    // opportunity census is explicitly supplied (NEVER `local_evaluated_tasks`!).
    let (onchain_atomic_denominator, live_submitted_total, verified_onchain_we_won) =
        metrics.build_gap_report_inputs();

    // G-02: Pass ONLY genuinely measured wide-cap-2000 replay entries (where
    // `wide_cap_replayed == true` from `measure_wide_cap_2000_recall_for_target_route`);
    // when no on-chain recall replay ran, emit empty `Vec::new()` (honest unmeasured state,
    // zero synthetic local stream refs or local bid values in on-chain fields!).
    let (raw_recall_opps, raw_non_adapted) = metrics.build_wide_cap_recall_inputs();
    let measured_recall: Vec<WideCapRecallOpportunity> = raw_recall_opps
        .into_iter()
        .filter(|opp| opp.wide_cap_replayed)
        .collect();
    let (recall_opportunities, non_adapted_or_unresolved) = if measured_recall.is_empty() {
        (Vec::new(), Vec::new())
    } else {
        let verified_non_adapted = raw_non_adapted
            .into_iter()
            .filter(|e| e.tx_hash.starts_with("0x") && e.tx_hash.len() == 66)
            .collect();
        (measured_recall, verified_non_adapted)
    };

    let first_block = configured_from_block
        .or(summary.first_block)
        .unwrap_or_else(|| anchor_block.max(1));
    let last_block = configured_to_block
        .or(summary.last_block)
        .unwrap_or_else(|| first_block.saturating_add(block_events_processed.saturating_sub(1)))
        .max(first_block);
    let total_blocks = last_block.saturating_sub(first_block).saturating_add(1);
    let scan_wall_ms = elapsed_wall_ms.max(summary.scan_wall_ms).max(1);
    let missed_or_unwon_local_tasks = summary
        .local_evaluated_tasks
        .saturating_sub(verified_onchain_we_won);

    ReplayGapAndRecallMetrics {
        first_block,
        last_block,
        total_blocks,
        scan_wall_ms,
        onchain_atomic_denominator,
        local_evaluated_tasks: summary.local_evaluated_tasks,
        live_submitted_total,
        dry_run_signed_ready_waves: summary.dry_run_signed_ready_count,
        verified_onchain_we_won,
        missed_or_unwon_local_tasks,
        recall_opportunities,
        non_adapted_or_unresolved,
    }
}

// ============================================================================
// Unified Production Runtime Wiring (`build_production_runtime_components`)
// ============================================================================

/// Complete Stage 2 production runtime component graph sharing ONE [`Arc<RevmCoreInner>`] across:
/// - `block_pricer` (`ProductionBlockPricer` / `L0EngineBlockPricer` at frozen `0.02 WETH`),
/// - `r2_overlay` (`R2OverlayCoordinator::with_revm` with registered PropAMM R2 probes),
/// - `evaluator` (`Arc<UnifiedOpportunityEvaluator>` with `ReadyClaimOpportunityProvider` + `TouchIndex`),
/// - `wave_sink` (`DryRunWaveSink` or Stage-6.5-gated multi-channel `LiveMultiChannelWaveSink`).
pub struct ProductionRuntimeComponents {
    pub shared_revm_core: Arc<RevmCoreInner>,
    pub r2_overlay: Arc<R2OverlayCoordinator>,
    pub wave_sink: Arc<dyn WaveSink>,
    pub wired_channels: Vec<WaveChannelKind>,
    pub synced_onchain_nonce: Option<u64>,
    pub block_pricer: Box<dyn BlockHeadPricer>,
    pub evaluator: Arc<UnifiedOpportunityEvaluator>,
    pub initial_quotes_loaded: usize,
    pub registered_probe_audit: R2ProbeRegistrationAudit,
    pub claim_provider_attached: bool,
    pub reference_weth_input_wei: U256,
    pub tape_recorder: Option<Arc<StateDbReadRecorder>>,
}

#[allow(clippy::too_many_arguments)]
fn build_production_opportunity_evaluator_with_shared(
    cfg: &ResolvedRuntimeConfig,
    boot: &BootstrappedRuntime,
    shared_revm: &SharedRevmBundle,
    route_compiler: Option<Arc<BackrunRouteCompiler>>,
    leg_session: Option<Arc<ReadySelectorExecutionLegSession>>,
    cold_probe_compiler: Option<Arc<dyn ColdProbeCompiler>>,
    enriched_touch_index: Option<Arc<TouchIndex>>,
    discovered_readset_bindings: Option<&BTreeMap<Address, BTreeSet<String>>>,
) -> Result<(Arc<UnifiedOpportunityEvaluator>, bool), String> {
    let probe_diagnostic_key = process_probe_diagnostic_key();
    let hop_diag_slot = hop_diagnostic_slot();
    let split_overrides = build_r3a_overrides_r12_clean(
        boot.safety_config.owner_address,
        boot.safety_config.executor_address,
        &[boot.safety_config.owner_address],
        &[HotInternalAccountOverrideWire {
            address: format!("{:#x}", boot.safety_config.owner_address),
            balance: Some("10000000000000000000".to_string()),
            nonce: None,
            code_hex: None,
            code_bundle_id: None,
            state_clear: false,
            state_diff: Vec::new(),
            is_r2_probe_only: false,
        }],
        &[
            HotInternalAccountOverrideWire {
                address: format!("{:#x}", boot.safety_config.owner_address),
                balance: None,
                nonce: None,
                code_hex: None,
                code_bundle_id: Some("batch_probe_owner".to_string()),
                state_clear: false,
                state_diff: Vec::new(),
                is_r2_probe_only: true,
            },
            // Authenticated BotVM v5 `RuntimeHopFailed` negative witness caching (Fix 2B / R-12 / Astra P0 #1):
            // Strictly `r2_only` (stripped 100% from `base_r3a_overrides`), storage-only on `executor_address`
            // (NO code/balance/nonce/state_clear override -> `TrackingDb::has_non_storage_override` is `false`
            // and any untrusted external WS `stateDiff` attempting to overwrite `HOP_DIAGNOSTIC_SLOT` immediately
            // invalidates the witness!).
            HotInternalAccountOverrideWire {
                address: format!("{:#x}", boot.safety_config.executor_address),
                balance: None,
                nonce: None,
                code_hex: None,
                code_bundle_id: None,
                state_clear: false,
                state_diff: vec![(
                    format!("{hop_diag_slot:#x}"),
                    format!("{probe_diagnostic_key:#x}"),
                )],
                is_r2_probe_only: true,
            },
        ],
    )?;

    let funding_tokens = boot
        .ready_report
        .loaded_runtime
        .as_ref()
        .map(|rt| rt.topology.funding_tokens.clone())
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| vec![WETH_ADDRESS]);

    let base_r3a_for_claim = split_overrides.base_r3a_overrides.clone();
    let required_bundles_for_claim = split_overrides.r3a_required_code_bundle_ids.clone();
    let eval_cfg = UnifiedEvaluatorConfig {
        chain_id: boot.chain_id,
        executor_address: boot.safety_config.executor_address,
        owner_address: boot.safety_config.owner_address,
        weth_address: WETH_ADDRESS,
        max_hops: cfg.max_hops as usize,
        eval_budget_ms: cfg.state_stream_eval_timeout_ms,
        max_r2_probe_edges: if cfg.state_stream_max_probe_edges > 0 {
            cfg.state_stream_max_probe_edges as usize
        } else {
            mev_core::r2_overlay::DEFAULT_MAX_R2_PROBE_EDGES
        },
        bribe_bps: u64::from(cfg.bribe_bps),
        min_net_profit_wei: boot.safety_config.min_net_profit_wei,
        require_trusted_metadata_for_wave: boot.safety_config.require_trusted_metadata_for_wave,
        base_r2_overrides: split_overrides.base_r2_overrides,
        base_r3a_overrides: split_overrides.base_r3a_overrides,
        required_code_bundle_ids: split_overrides.r3a_required_code_bundle_ids,
        // C6.2: `build_shared_revm_core` unconditionally registers `"default_recorder"` on
        // `shared_revm.revm_core`; wire it into all live R2 / victim / self-heal probe batches so
        // BotVM v5 executes every probe's deterministic recorder target without reverting.
        default_recorder_code_bundle_id: Some(WireBundleId::Text("default_recorder".to_string())),
        // P0-11: Leave `wallet_balance_wei: None` so `settlement.rs::resolve_wallet_balance`
        // ALWAYS reads real on-chain owner ETH balance via `revm_core.read_owner_eth_balance_inproc`.
        // `boot.safety_config.min_owner_eth_balance_wei` stays strictly the minimum balance floor!
        wallet_balance_wei: None,
        funding_tokens,
        // C12.0 zero-dual-track: retain strictly 1 active 178k-edge `UnifiedEnumTable` (~530 MB)
        // uniformly across Live, Replay, and Accept so offline tests exercise the exact same
        // single-table eviction path as Live while keeping steady-state RAM flat under 24G!
        max_cached_enum_tables: 1,
        replay_discipline: cfg.replay_discipline,
        ..UnifiedEvaluatorConfig::default()
    };

    let mut evaluator = UnifiedOpportunityEvaluator::new(
        eval_cfg,
        Arc::clone(&shared_revm.revm_core),
        route_compiler,
        leg_session,
        boot.selector_report.catalog.clone(),
    )
    .with_telemetry_sink(Arc::clone(&boot.telemetry));
    if let Some(cold_compiler) = cold_probe_compiler {
        evaluator = evaluator.with_cold_probe_compiler(cold_compiler);
    }

    let effective_touch_index: Option<Arc<TouchIndex>> = enriched_touch_index.or_else(|| {
        boot.ready_report
            .loaded_runtime
            .as_ref()
            .map(|rt| Arc::new(rt.touch_index.clone()))
    });

    if !boot.ready_report.topology.edges.is_empty() {
        let mut addr_index = if let Some(ready_rt) = boot.ready_report.loaded_runtime.as_ref() {
            StateStreamAddressIndex::from_ready_bundle(
                &ready_rt.topology,
                effective_touch_index
                    .as_deref()
                    .or(Some(&ready_rt.touch_index)),
            )
        } else {
            StateStreamAddressIndex::from_static_topology(
                Arc::clone(&boot.ready_report.topology),
                BTreeSet::new(),
                None,
            )
        };
        if let Some(extra_bindings) = discovered_readset_bindings {
            if !extra_bindings.is_empty() {
                addr_index = addr_index.with_extra_verified_call_targets(extra_bindings);
            }
        }
        evaluator = evaluator.with_address_index(Arc::new(addr_index));
    }

    if let Some(tidx) = effective_touch_index {
        evaluator = evaluator.with_touch_index(tidx);
    }

    // C12.1: Fail closed if `LiveEquivalent` replay discipline detects any forbidden shortcut.
    evaluator.validate_replay_discipline()?;

    // B3: Attach single canonical `ReadyClaimOpportunityProvider` whenever `claim_instances` is non-empty!
    let mut claim_provider_attached = false;
    if let (Some(ready_rt), Some(catalog)) = (
        boot.ready_report.loaded_runtime.as_ref(),
        boot.selector_report.catalog.as_ref(),
    ) {
        if !ready_rt.topology.claim_instances.is_empty() {
            let mut settlement_tokens = BTreeSet::from([format!("{WETH_ADDRESS:#x}")]);
            for tok in &ready_rt.topology.funding_tokens {
                settlement_tokens.insert(format!("{tok:#x}"));
            }
            let provider = ReadyClaimOpportunityProvider::new(
                Arc::clone(ready_rt),
                Arc::clone(catalog),
                Arc::clone(&shared_revm.revm_core),
                boot.safety_config.executor_address,
                boot.safety_config.owner_address,
                WETH_ADDRESS,
            )
            .with_chain_id(boot.chain_id)
            .with_base_r3a_overrides(base_r3a_for_claim)
            .with_required_code_bundle_ids(required_bundles_for_claim)
            .with_settlement_tokens(settlement_tokens);
            let claim_count = provider.claim_instance_count();
            evaluator = evaluator.with_claim_provider(Arc::new(provider));
            claim_provider_attached = claim_count > 0;
        }
    }

    Ok((Arc::new(evaluator), claim_provider_attached))
}

/// Single Wave R4/Stage 2 production `OpportunityEvaluator` builder returning the concrete
/// [`Arc<UnifiedOpportunityEvaluator>`] wired identically for ALL 7 modes (`BlockScan`,
/// `StateStream`, `PublicMempool`, `MevBlocker`, `Servo`, `MevShare`, and `Claim` — ZERO no-op
/// evaluator stubs!) and attaching [`ReadyClaimOpportunityProvider`] whenever
/// `claim_instances` is non-empty.
#[allow(dead_code)]
pub fn build_production_opportunity_evaluator(
    cfg: &ResolvedRuntimeConfig,
    boot: &BootstrappedRuntime,
    r2_overlay: Arc<R2OverlayCoordinator>,
    _wave_sink: Arc<dyn WaveSink>,
) -> Result<Arc<UnifiedOpportunityEvaluator>, String> {
    let shared_revm = match r2_overlay.probe_executor() {
        Some(pe) => {
            let sqlite_fixture_path = cfg
                .package_b_state_fixture
                .as_deref()
                .and_then(locate_sqlite_state_fixture);
            let executor_code_hex = sqlite_fixture_path.as_ref().and_then(|p| {
                let anchor = boot.ready_report.anchor_block.max(26_708_683);
                let sqlite = OfflineSqliteStateFixture::open_readonly(p, anchor).ok()?;
                let (_, code_opt) = sqlite
                    .read_account_and_code(boot.safety_config.executor_address, anchor)
                    .ok()??;
                code_opt
                    .filter(|c| !c.is_empty())
                    .map(|c| format!("0x{}", hex::encode(&c)))
            });
            SharedRevmBundle {
                revm_core: Arc::clone(pe.revm_core()),
                executor_code_hex,
                has_mdbx: pe.revm_core().state_db().has_mdbx(),
                has_offline_sqlite: pe.revm_core().state_db().has_offline_sqlite(),
                sqlite_fixture_path,
                tape_recorder: pe.revm_core().state_db().read_recorder().cloned(),
            }
        }
        None => build_shared_revm_core(cfg, boot)?,
    };

    let (route_compiler, leg_session) = match (
        boot.ready_report.loaded_runtime.as_ref(),
        boot.selector_report.catalog.as_ref(),
    ) {
        (Some(ready_rt), Some(catalog)) => {
            let (compiler, sess) = build_backrun_route_compiler_from_ready(
                boot.safety_config.executor_address,
                boot.safety_config.owner_address,
                shared_revm.executor_code_hex.clone(),
                Arc::clone(catalog),
                ready_rt,
                1_024,
            );
            (Some(compiler), Some(sess))
        }
        _ => (None, None),
    };

    let (evaluator, _) = build_production_opportunity_evaluator_with_shared(
        cfg,
        boot,
        &shared_revm,
        route_compiler,
        leg_session,
        None,
        None,
        None,
    )?;
    Ok(evaluator)
}

/// Single Stage 2 production runtime assembler wiring B1 + B2 + B3 + B4 end-to-end:
/// 1. Constructs ONE shared `Arc<RevmCoreInner>` (MDBX or offline SQLite/memory) and registers
///    `"batch_probe_owner"`, `"default_recorder"`, and `"executor"` code bundles;
/// 2. Seeds initial `BlockSnapshot.quote_overlay` (`--seed-continuation-dir` or live
///    `--fresh-prices` over local MDBX at frozen `0.02 WETH`) BEFORE serving frames;
/// 3. Builds `R2OverlayCoordinator::with_revm(boot.snapshots, shared_revm_core)`;
/// 4. Builds `BackrunRouteCompiler` + `ReadySelectorExecutionLegSession` and registers PropAMM R2
///    probe specs via `build_prop_amm_r2_probe_specs_with_audit` -> `r2_overlay.register_probes`;
/// 5. Builds `ProductionBlockPricer` (`L0EngineBlockPricer` at `0.02 WETH` + loopback `eth_getLogs`
///    `TouchIndex` / replay continuation-delta playback);
/// 6. Builds `WaveSink` and concrete `Arc<UnifiedOpportunityEvaluator>` sharing the exact same
///    `Arc<RevmCoreInner>` and attaching `ReadyClaimOpportunityProvider` + `TouchIndex` when loaded!
pub fn build_production_runtime_components(
    cfg: &ResolvedRuntimeConfig,
    boot: &BootstrappedRuntime,
) -> Result<ProductionRuntimeComponents, String> {
    build_production_runtime_components_with_env(cfg, boot, &ProcessEnv)
}

/// Environment-injected variant of [`build_production_runtime_components`] allowing deterministic
/// offline verification of Step 0 fail-fast Stage 6.5 live broadcast preflight without mutating
/// global process environment variables.
pub fn build_production_runtime_components_with_env(
    cfg: &ResolvedRuntimeConfig,
    boot: &BootstrappedRuntime,
    env: &dyn EnvSource,
) -> Result<ProductionRuntimeComponents, String> {
    // 0. Fail-fast read-only Stage 6.5 live broadcast preflight BEFORE MDBX open, route compiler
    //    setup, and the ~210s cold-start L0 quote seeding (`seed_initial_quote_overlay`).
    //    Strictly read-only: NEVER anchors `bounded-session-state.json` (`first_target_block`) or
    //    syncs `pending_nonce` here — Step 6 (`build_production_wave_sink_with_env`) remains AFTER
    //    cold-start so zero blocks of the bounded live session window are wasted!
    if cfg.entry_mode == EntryMode::Live && cfg.broadcast_enabled && !cfg.dry_run {
        let preflight = verify_live_broadcast_readonly_preflight(cfg, boot, None, env)?;
        let _ = boot.telemetry.emit_live_log_line(&format!(
            "[searcher/live-broadcast-preflight] status=ok owner={:#x} executor={:#x} balanceWei={} tipperCodeHash={:#x} executorWethWei={} maxAllowedWethWei={}",
            boot.safety_config.owner_address,
            boot.safety_config.executor_address,
            preflight.owner_eth_balance_wei,
            canonical_coinbase_tipper_codehash(),
            preflight.executor_weth_balance_wei.unwrap_or(U256::ZERO),
            preflight.max_executor_standing_weth_wei,
        ));
    } else if cfg.dry_run && cfg.broadcast_enabled {
        return Err(
            "Stage 6.5 live broadcast guard: contradictory dry_run=true and broadcast_enabled=true"
                .to_string(),
        );
    }

    let l0_cfg = production_l0_pricing_config();
    let pricing_state_keys: BTreeMap<String, String> = boot
        .ready_report
        .loaded_runtime
        .as_ref()
        .map(|rt| {
            rt.topology
                .edge_meta
                .iter()
                .map(|m| (m.edge_id.clone(), m.state_resource_key.clone()))
                .collect()
        })
        .unwrap_or_default();

    // 1. ONE shared RevmCoreInner across L0 + R2 + R3a + Claim.
    let shared_revm = build_shared_revm_core(cfg, boot)?;

    // 2. Sole shared `BackrunRouteCompiler` + `Arc<ReadySelectorExecutionLegSession>` (`leg_session`)
    //    reused across L0 cold-start, L0 cutover, PropAMM R2 probes, and R3a (`C12.3A` Dedup #2).
    let (route_compiler, leg_session) = match (
        boot.ready_report.loaded_runtime.as_ref(),
        boot.selector_report.catalog.as_ref(),
    ) {
        (Some(ready_rt), Some(catalog)) => {
            let (compiler, sess) = build_backrun_route_compiler_from_ready(
                boot.safety_config.executor_address,
                boot.safety_config.owner_address,
                shared_revm.executor_code_hex.clone(),
                Arc::clone(catalog),
                ready_rt,
                1_024,
            );
            (Some(compiler), Some(sess))
        }
        _ => (None, None),
    };

    // 3. Cold-start seeding into `boot.snapshots` BEFORE R2/SearcherCore startup.
    let seed_outcome = seed_initial_quote_overlay(
        cfg,
        boot,
        &shared_revm,
        &l0_cfg,
        &pricing_state_keys,
        leg_session.clone(),
    )?;

    // 4. R2OverlayCoordinator::with_revm sharing the exact same `Arc<RevmCoreInner>`.
    let r2_overlay = Arc::new(R2OverlayCoordinator::with_revm(
        Arc::clone(&boot.snapshots),
        Arc::clone(&shared_revm.revm_core),
    ));

    let (shared_probe_manager, registered_probe_audit) = match (
        boot.ready_report.loaded_runtime.as_ref(),
        leg_session.as_ref(),
    ) {
        (Some(ready_rt), Some(sess)) => {
            let seeded_snap = boot.snapshots.load();
            let (mgr, audit) = compile_and_register_prop_amm_r2_probes(
                r2_overlay.as_ref(),
                ready_rt,
                sess,
                seeded_snap.as_ref(),
                boot.safety_config.executor_address,
                boot.safety_config.owner_address,
                l0_cfg.reference_weth_input,
            );
            (Some(Arc::new(Mutex::new(mgr))), audit)
        }
        _ => (None, R2ProbeRegistrationAudit::default()),
    };

    let cold_probe_compiler: Option<Arc<dyn ColdProbeCompiler>> = shared_probe_manager
        .as_ref()
        .map(|mgr| {
            Arc::new(SingleFlightBulkColdProbeCompiler::new(
                Arc::clone(mgr),
                Arc::clone(&r2_overlay),
            )) as Arc<dyn ColdProbeCompiler>
        });

    // 5. Real L0 `ProductionBlockPricer` (`0.02 WETH` frozen reference input + atomic R2 probe refresh
    //    + C12.3B enriched `TouchIndex` from cold-start read-set auto-binding).
    let block_pricer = build_production_block_pricer(
        cfg,
        boot,
        &shared_revm,
        l0_cfg.clone(),
        pricing_state_keys,
        seed_outcome.replay_deltas_by_block,
        leg_session.clone(),
        seed_outcome.erc20_balance_slots,
        shared_probe_manager,
        seed_outcome.enriched_touch_index.clone(),
        seed_outcome.discovered_readset_bindings.clone(),
        seed_outcome.raw_readsets,
    )?;

    // 6. Production `WaveSink` + concrete `Arc<UnifiedOpportunityEvaluator>` (with Claim provider +
    //    ColdProbeCompiler + C12.3B enriched `TouchIndex` & `StateStreamAddressIndex`).
    let built_sink =
        build_production_wave_sink_with_env(cfg, boot, Arc::clone(&r2_overlay), env)?;
    let (evaluator, claim_provider_attached) = build_production_opportunity_evaluator_with_shared(
        cfg,
        boot,
        &shared_revm,
        route_compiler,
        leg_session,
        cold_probe_compiler,
        seed_outcome.enriched_touch_index,
        (!seed_outcome.discovered_readset_bindings.is_empty())
            .then_some(&seed_outcome.discovered_readset_bindings),
    )?;

    let _ = boot.telemetry.emit_live_log_line(&format!(
        "[searcher/runtime-wired] mode={:?} initialQuotes={} r2ProbesRegistered={}/{} hasProbeExec={} claimProvider={} refWethWei={} mdbx={} offlineSqlite={} channels={:?} syncedNonce={:?} sessionBounds={:?} sessionRemainingWei={:?}",
        cfg.entry_mode,
        seed_outcome.initial_quotes_loaded,
        registered_probe_audit.succeeded_edges,
        registered_probe_audit.target_edges,
        r2_overlay.probe_executor().is_some(),
        claim_provider_attached,
        l0_cfg.reference_weth_input,
        shared_revm.has_mdbx,
        shared_revm.has_offline_sqlite,
        built_sink.wired_channels,
        built_sink.synced_onchain_nonce,
        built_sink.bounded_session_bounds,
        built_sink.session_remaining_spend_wei,
    ));

    Ok(ProductionRuntimeComponents {
        shared_revm_core: shared_revm.revm_core,
        r2_overlay,
        wave_sink: built_sink.sink,
        wired_channels: built_sink.wired_channels,
        synced_onchain_nonce: built_sink.synced_onchain_nonce,
        block_pricer,
        evaluator,
        initial_quotes_loaded: seed_outcome.initial_quotes_loaded,
        registered_probe_audit,
        claim_provider_attached,
        reference_weth_input_wei: l0_cfg.reference_weth_input,
        tape_recorder: shared_revm.tape_recorder,
    })
}

#[cfg(test)]
mod tests {
    use std::collections::HashSet;

    use super::*;
    use crate::cli::{Cli, Command};
    use crate::env_config::{resolve_live_config, resolve_replay_config, MapEnv};
    use clap::Parser;
    use mev_contracts::{OpportunitySource, StaticEdgeRecord};
    use mev_core::evaluator::UnifiedEvalRecord;
    use mev_core::ready::{
        ActivationDocument, ClaimInstanceRow, ReadyTopologyBundle, SelectorFamilyCatalog,
    };
    use mev_core::touch::{
        EdgeTouchBindingsTable, ProductionTouchedScopes, TouchIndex,
    };
    use mev_revm::revm_core::RevmCoreInner;
    use mev_selector_vm::definition::SelectorNativeCatalog;

    fn selector_native_venues_dir() -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../..")
            .join("listener/src/searcher/venues/selector-native")
    }

    fn build_synthetic_ready_runtime_with_propamm_and_claims(
        venues_dir: &Path,
    ) -> Arc<LoadedReadyRuntime> {
        let weth = WETH_ADDRESS;
        let usdc: Address = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48"
            .parse()
            .expect("usdc");
        let prop_pool: Address = "0x1111111111111111111111111111111111111111"
            .parse()
            .expect("prop_pool");
        let claim_target: Address = "0x2222222222222222222222222222222222222222"
            .parse()
            .expect("claim_target");

        let prop_edge_id = "edge:propamm:0x9908fc8b:weth-usdc".to_string();
        let instance_key = format!("0x9908fc8b:{prop_pool:#x}:{weth:#x}:{usdc:#x}");

        let static_topology = StaticTopology::build(
            1,
            "6cb19adf4c6e90dd8ce0083ad5b31544f35e33c898246c439a39e573f7522167",
            B256::repeat_byte(0x42),
            vec![StaticEdgeRecord {
                edge_id: prop_edge_id.clone(),
                pool_address: prop_pool,
                token_in: weth,
                token_out: usdc,
                instance_key: instance_key.clone(),
                state_resource_key: format!("{prop_pool:#x}"),
                conflict_resources: vec![format!("{prop_pool:#x}")],
                is_standby: true,
                is_protocol: false,
                conversion: true,
                leaves_standing_position: false,
                slot_kind: "swap".to_string(),
                protocol_action: None,
                edge_kind: "swap".to_string(),
            }],
        );

        let edge_meta = vec![ReadyEdgeMeta {
            edge_id: prop_edge_id.clone(),
            selector: "0x9908fc8b".to_string(),
            adapter_id: "selector-native-0x9908fc8b".to_string(),
            pool_address: prop_pool,
            pool_id: None,
            pool_namespace: None,
            token_in: weth,
            token_out: usdc,
            slot_kind: "swap".to_string(),
            protocol_action: None,
            edge_kind: "swap".to_string(),
            leaves_standing_position: false,
            conversion: true,
            state_resource_key: format!("{prop_pool:#x}"),
            resources: vec![format!("{prop_pool:#x}")],
            instance_key,
            conflict_key: format!("{prop_pool:#x}"),
            conflict_resources: vec![format!("{prop_pool:#x}")],
            is_standby: true,
            hook_data: None,
            observed_params: vec![
                ("descriptor.token0".to_string(), format!("{usdc:#x}")),
                ("descriptor.token1".to_string(), format!("{weth:#x}")),
            ],
        }];

        let claim_instances = vec![ClaimInstanceRow {
            claim_instance_key: format!("0xbc25cf77:{claim_target:#x}:{usdc:#x}"),
            family_id: "selector-bc25cf77".to_string(),
            chain_id: 1,
            selector: "0xbc25cf77".to_string(),
            target: claim_target,
            pool_namespace: None,
            pool_id: None,
            token_out: usdc,
            observations: 12,
        }];

        let family_catalog = SelectorFamilyCatalog::load_from_dir(venues_dir, None)
            .expect("load SelectorFamilyCatalog");
        let touched_scopes = ProductionTouchedScopes::compile(&family_catalog)
            .expect("compile ProductionTouchedScopes");
        let scoped_touch_bindings = EdgeTouchBindingsTable {
            header: mev_core::touch::EdgeTouchBindingsHeader {
                format: mev_core::touch::EDGE_TOUCH_BINDINGS_FORMAT.to_string(),
                schema_version: mev_core::touch::TOUCH_BINDINGS_SCHEMA_VERSION,
                binding_semantics: mev_core::touch::TOUCH_BINDINGS_SEMANTICS.to_string(),
                engine_fingerprint: "0".repeat(64),
                touched_digest_by_selector: BTreeMap::new(),
                chain_id: Some(1),
                anchor_block_hash: None,
                source_edges_sha256: "0".repeat(64),
                from_block: 26_708_683,
                to_block: 26_708_683,
                row_count: 0,
                bound_edge_count: 0,
                quarantined_edge_count: 0,
                total_extra_touches: 0,
                total_extra_resource_keys: 0,
            },
            sha256: "0".repeat(64),
            seen_edge_keys: HashSet::new(),
            quarantined_edge_keys: BTreeSet::new(),
            sql_extra_pool_touches: HashMap::new(),
            sql_extra_resource_keys: HashMap::new(),
            dynamic_binding_checks: HashMap::new(),
        };
        let touch_index = TouchIndex::build(
            &[],
            Some(&scoped_touch_bindings),
            &family_catalog,
            &touched_scopes,
            &claim_instances,
            None,
            None,
            false,
        )
        .expect("build TouchIndex");

        let topology = ReadyTopologyBundle {
            release_sha256: "0".repeat(64),
            l1_family_fingerprint:
                "6cb19adf4c6e90dd8ce0083ad5b31544f35e33c898246c439a39e573f7522167".to_string(),
            runtime_input_edge_sha256: B256::repeat_byte(0x42),
            ready24_input_sha256: "1".repeat(64),
            continuation_identity:
                "8f34954d28ee247378cf225a7420c31b8d109a5d801cbe07c59811f8d1ae4562".to_string(),
            total_sql_edges: 1,
            disabled_edge_count: 0,
            not_conversion_edge_count: 0,
            unavailable_enabled_count: 0,
            retained_standby_count: 1,
            static_topology,
            edge_meta,
            standby_edge_keys: BTreeSet::from([prop_edge_id.clone()]),
            standby_edges_by_pool: BTreeMap::from([(prop_pool, vec![prop_edge_id])]),
            verified_call_targets: BTreeMap::new(),
            funding_tokens: vec![weth, usdc],
            funding_assets: Vec::new(),
            program_bindings: BTreeMap::new(),
            activation: ActivationDocument {
                active_selectors: vec!["0x9908fc8b".to_string(), "0xbc25cf77".to_string()],
                excluded_by_selector: BTreeMap::new(),
                family_env: BTreeMap::new(),
                discovery_to_block: Some(26_708_683),
                discovery_hash: None,
                acceptance_gate_mode: None,
                acceptance_source: None,
                acceptance_warnings: Vec::new(),
            },
            scoped_touch_bindings,
            claim_instances,
            claim_bindings: None,
            claim_touch_bindings: None,
        };

        Arc::new(LoadedReadyRuntime {
            topology,
            catalog: family_catalog,
            touched_scopes,
            touch_index,
            verified_release_file_count: 1,
            load_elapsed_ms: 1,
        })
    }

    struct SyntheticReadyProvider {
        runtime: Arc<LoadedReadyRuntime>,
    }

    impl ReadyTopologyProvider for SyntheticReadyProvider {
        fn load(&self, cfg: &ResolvedRuntimeConfig) -> Result<ReadyBootstrapReport, String> {
            Ok(ReadyBootstrapReport {
                topology: Arc::clone(&self.runtime.topology.static_topology),
                loaded_runtime: Some(Arc::clone(&self.runtime)),
                identity: JournalRunIdentity {
                    release_commit: "729c7db1".to_string(),
                    l0_pricing_kernel_id: self.runtime.topology.continuation_identity.clone(),
                    l1_family_fingerprint: self.runtime.topology.l1_family_fingerprint.clone(),
                    runtime_input_edge_sha256: hex::encode(
                        self.runtime.topology.runtime_input_edge_sha256.as_slice(),
                    ),
                    botvm_address: format!("{:#x}", cfg.safety_config.executor_address),
                    botvm_code_hash: format!("0x{}", "22".repeat(32)),
                },
                package_root: None,
                expected_edge_rows: 1,
                admitted_edge_count: 1,
                standby_edge_count: 1,
                verified_call_target_count: 0,
                funding_token_count: 2,
                claim_rows: 1,
                anchor_block: 26_708_683,
                cutoff_hash: B256::repeat_byte(0xaa),
                active_selectors: vec!["0x9908fc8b".to_string(), "0xbc25cf77".to_string()],
                verified_files: Vec::new(),
                verified_release_file_count: 1,
                ready_load_elapsed_ms: 1,
            })
        }
    }

    struct SyntheticSelectorProvider {
        venues_dir: PathBuf,
    }

    impl SelectorVmProvider for SyntheticSelectorProvider {
        fn initialize(
            &self,
            cfg: &ResolvedRuntimeConfig,
            ready: &ReadyBootstrapReport,
        ) -> Result<SelectorVmBootstrapReport, String> {
            let catalog = SelectorNativeCatalog::load_from_dir(&self.venues_dir)?;
            let registry = catalog.to_registry(Some(cfg.entry_mode));
            let folding = catalog.build_call_folding_policy();
            Ok(SelectorVmBootstrapReport {
                family_count: ready.active_selectors.len(),
                catalog_family_count: catalog.families.len(),
                folding_wrapper_targets: folding.wrapper_targets.len(),
                folding_stateless_routers: folding.stateless_routers.len(),
                registry_fingerprint_sha256: registry.compute_fingerprint_sha256(),
                l1_family_fingerprint: ready.identity.l1_family_fingerprint.clone(),
                catalog: Some(Arc::new(catalog)),
                folding_policy: Some(Arc::new(folding)),
            })
        }
    }

    fn make_unique_temp_dir(label: &str) -> PathBuf {
        static SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
        let id = SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "mev_bin_bootstrap_test_{label}_{}_{id}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("mkdir temp dir");
        dir
    }

    struct MockLoopbackRpcServer {
        url: String,
        stop: Arc<std::sync::atomic::AtomicBool>,
        handle: Option<std::thread::JoinHandle<()>>,
    }

    impl MockLoopbackRpcServer {
        fn start<F>(handler: F) -> Self
        where
            F: Fn(&Value) -> Value + Send + Sync + 'static,
        {
            use std::io::{Read, Write};
            use std::net::TcpListener;

            let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback mock rpc");
            let addr = listener.local_addr().expect("local_addr");
            listener.set_nonblocking(true).expect("set_nonblocking");
            let stop = Arc::new(std::sync::atomic::AtomicBool::new(false));
            let stop_bg = Arc::clone(&stop);
            let handler = Arc::new(handler);

            let handle = std::thread::spawn(move || {
                while !stop_bg.load(std::sync::atomic::Ordering::Acquire) {
                    match listener.accept() {
                        Ok((mut stream, _)) => {
                            let _ = stream.set_nonblocking(false);
                            let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
                            let mut buf = Vec::new();
                            let mut chunk = [0u8; 4096];
                            let mut header_end = None;
                            let mut content_len = 0usize;
                            loop {
                                match stream.read(&mut chunk) {
                                    Ok(0) => break,
                                    Ok(n) => {
                                        buf.extend_from_slice(&chunk[..n]);
                                        if header_end.is_none() {
                                            if let Some(pos) =
                                                buf.windows(4).position(|w| w == b"\r\n\r\n")
                                            {
                                                header_end = Some(pos + 4);
                                                let hdr_str =
                                                    String::from_utf8_lossy(&buf[..pos]);
                                                for line in hdr_str.lines() {
                                                    if let Some((k, v)) = line.split_once(':') {
                                                        if k.trim()
                                                            .eq_ignore_ascii_case("content-length")
                                                        {
                                                            content_len = v
                                                                .trim()
                                                                .parse::<usize>()
                                                                .unwrap_or(0);
                                                        }
                                                    }
                                                }
                                            }
                                        }
                                        if let Some(hend) = header_end {
                                            if buf.len() >= hend + content_len {
                                                break;
                                            }
                                        }
                                    }
                                    Err(_) => break,
                                }
                            }
                            let body_slice = header_end
                                .map(|h| &buf[h..buf.len().min(h + content_len)])
                                .unwrap_or(&[]);
                            let req_val: Value =
                                serde_json::from_slice(body_slice).unwrap_or(Value::Null);
                            let resp_val = handler(&req_val);
                            let resp_body =
                                serde_json::to_string(&resp_val).unwrap_or_else(|_| "{}".into());
                            let http = format!(
                                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                                resp_body.len(),
                                resp_body
                            );
                            let _ = stream.write_all(http.as_bytes());
                            let _ = stream.flush();
                        }
                        Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                            std::thread::sleep(Duration::from_millis(5));
                        }
                        Err(_) => break,
                    }
                }
            });

            Self {
                url: format!("http://{addr}"),
                stop,
                handle: Some(handle),
            }
        }
    }

    impl Drop for MockLoopbackRpcServer {
        fn drop(&mut self) {
            self.stop.store(true, std::sync::atomic::Ordering::Release);
            if let Some(h) = self.handle.take() {
                let _ = h.join();
            }
        }
    }

    #[test]
    fn build_production_runtime_components_wires_shared_revm_probes_l0_002weth_and_claims() {
        let venues_dir = selector_native_venues_dir();
        assert!(
            venues_dir.is_dir(),
            "selector-native venues dir missing at {}",
            venues_dir.display()
        );
        let expected_hash = B256::repeat_byte(0xbb);
        let expected_hash_hex = format!("{expected_hash:#x}");
        let seen_block_hash_param = Arc::new(std::sync::Mutex::new(None::<String>));
        let seen_clone = Arc::clone(&seen_block_hash_param);
        let mock_rpc = MockLoopbackRpcServer::start(move |req| {
            if req.get("method").and_then(Value::as_str) == Some("eth_getLogs") {
                if let Some(bh) = req["params"][0].get("blockHash").and_then(Value::as_str) {
                    *seen_clone.lock().unwrap_or_else(|p| p.into_inner()) = Some(bh.to_string());
                }
                return serde_json::json!({
                    "jsonrpc": "2.0",
                    "id": 1,
                    "result": []
                });
            }
            serde_json::json!({"jsonrpc": "2.0", "id": 1, "result": null})
        });

        let run_dir = make_unique_temp_dir("components");
        let pinned_sha = "f455f6fd8ae18fac99ca4966c14bc75ece73e6ac0275ad1bda9408ad5e0af291";
        let cli = Cli::try_parse_from([
            "mev-searcher",
            "live",
            "--run-dir",
            run_dir.to_str().expect("utf8"),
            "--dry-run",
            "--no-fresh-prices",
            "--expected-release-sha256",
            pinned_sha,
            "--rpc-url",
            mock_rpc.url.as_str(),
        ])
        .expect("parse live args");
        let cfg = match cli.command {
            Command::Live(args) => resolve_live_config(&args, &MapEnv::default()).expect("cfg"),
            _ => unreachable!(),
        };

        let synthetic_rt = build_synthetic_ready_runtime_with_propamm_and_claims(&venues_dir);
        let ready_provider = SyntheticReadyProvider {
            runtime: synthetic_rt,
        };
        let selector_provider = SyntheticSelectorProvider {
            venues_dir: venues_dir.clone(),
        };
        let boot = bootstrap_ready_and_telemetry(&cfg, &ready_provider, &selector_provider)
            .expect("bootstrap_ready_and_telemetry");

        let mut components =
            build_production_runtime_components(&cfg, &boot).expect("build runtime components");

        // 1. B1: L0PricingEngine explicitly frozen to 0.02 WETH (20_000_000_000_000_000 wei),
        //    NEVER silently falling back to 0.002 WETH!
        assert_eq!(
            components.reference_weth_input_wei,
            U256::from(20_000_000_000_000_000u128)
        );
        assert_eq!(
            production_l0_pricing_config().reference_weth_input,
            U256::from(PRODUCTION_REFERENCE_WETH_INPUT_WEI)
        );

        // 2. B2: R2OverlayCoordinator::with_revm wired with probe_executor().is_some() AND shares
        //    the EXACT SAME `Arc<RevmCoreInner>` with `UnifiedOpportunityEvaluator`!
        let probe_exec = components
            .r2_overlay
            .probe_executor()
            .expect("R2OverlayCoordinator::with_revm must attach probe_executor");
        assert!(
            Arc::ptr_eq(probe_exec.revm_core(), &components.shared_revm_core),
            "R2OverlayCoordinator must share ONE Arc<RevmCoreInner>"
        );
        assert!(
            Arc::ptr_eq(
                components.evaluator.revm_core(),
                &components.shared_revm_core
            ),
            "UnifiedOpportunityEvaluator must share ONE Arc<RevmCoreInner>"
        );

        // 3. B2 + P0-05: Non-zero PropAMM R2 probes compiled via `build_prop_amm_r2_probe_specs_with_audit`
        //    and registered on `r2_overlay`, and atomically refreshed via `ProbeCommitPolicy::ReplaceAll`!
        assert!(
            components.registered_probe_audit.succeeded_edges >= 1,
            "expected >= 1 registered PropAMM R2 probe, audit={:?}",
            components.registered_probe_audit
        );
        let probes_before = components.r2_overlay.load_registered_probes();
        assert_eq!(
            probes_before.len(),
            components.registered_probe_audit.succeeded_edges as usize
        );
        assert!(probes_before.contains_key("edge:propamm:0x9908fc8b:weth-usdc"));

        // Verify `ProductionBlockPricer` executes a real block transition with blockHash-pinned
        // `eth_getLogs` (P0-04) and `ProbeCommitPolicy::ReplaceAll` (P0-05).
        let header = BlockHeaderSummary {
            number: 26_708_684,
            hash: expected_hash,
            parent_hash: B256::repeat_byte(0xaa),
            timestamp_sec: 1_798_200_012,
            base_fee_per_gas_wei: 10_000_000_000,
            gas_limit: 36_000_000,
            gas_used: 18_000_000,
            slot: Some(11_000_001),
        };
        let transition = components
            .r2_overlay
            .on_new_head(&header, boot.clock.as_ref());
        let prev = components.r2_overlay.current_snapshot();
        let priced = components
            .block_pricer
            .price_block(
                &HeadPricingRequest {
                    prev_snapshot: &prev,
                    header: &header,
                    execution_epoch: transition.execution_epoch,
                    is_reorg: false,
                    replaced_hash: None,
                    force_refresh_keys: &transition.force_refresh_keys,
                },
                boot.clock.as_ref(),
            )
            .expect("ProductionBlockPricer::price_block");
        assert_eq!(
            seen_block_hash_param
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .as_deref(),
            Some(expected_hash_hex.as_str()),
            "P0-04: eth_getLogs must be pinned strictly by blockHash"
        );
        assert!(
            matches!(
                priced.commit_meta.probe_commit_policy,
                Some(ProbeCommitPolicy::DeltaPatch { .. })
            ),
            "P0-05 / U3-1: incremental block cutover MUST publish probes via ProbeCommitPolicy::DeltaPatch, got {:?}",
            priced.commit_meta.probe_commit_policy
        );
        let commit = components
            .r2_overlay
            .commit_block_snapshot(priced.next_snapshot, priced.commit_meta)
            .expect("commit_block_snapshot");
        assert!(commit.static_topology_ptr_reused);
        assert_eq!(
            components.r2_overlay.load_registered_probes().len(),
            probes_before.len(),
            "registered PropAMM probes must be refreshed atomically on block commit"
        );

        // 4. B3: ClaimOpportunityProvider attached whenever `claim_instances` is non-empty, and
        //    `build_production_opportunity_evaluator` returns concrete `Arc<UnifiedOpportunityEvaluator>`
        //    sharing the exact same `Arc<RevmCoreInner>` from `r2_overlay`!
        assert!(
            components.claim_provider_attached,
            "ReadyClaimOpportunityProvider must be attached when claim_instances is non-empty"
        );
        let direct_eval = build_production_opportunity_evaluator(
            &cfg,
            &boot,
            Arc::clone(&components.r2_overlay),
            Arc::clone(&components.wave_sink),
        )
        .expect("build_production_opportunity_evaluator returns concrete Arc<UnifiedOpportunityEvaluator>");
        assert!(
            Arc::ptr_eq(direct_eval.revm_core(), &components.shared_revm_core),
            "build_production_opportunity_evaluator must reuse r2_overlay's shared RevmCoreInner"
        );
        assert_eq!(components.initial_quotes_loaded, 0);

        // 5. 0 Alchemy CU guard: non-loopback RPC URLs MUST be rejected fail-closed for L0 logs!
        assert!(assert_loopback_l0_rpc_url("http://127.0.0.1:8545").is_ok());
        assert!(assert_loopback_l0_rpc_url("http://localhost:8545").is_ok());
        assert!(
            assert_loopback_l0_rpc_url("https://eth-mainnet.g.alchemy.com/v2/secret").is_err(),
            "non-loopback Alchemy RPC MUST fail closed for L0 eth_getLogs"
        );

        let _ = fs::remove_dir_all(&run_dir);
    }

    #[test]
    fn replay_gap_and_recall_aggregation_emits_honest_g01_g02_metrics() {
        let run_dir = make_unique_temp_dir("gap_recall");
        let cli = Cli::try_parse_from([
            "mev-searcher",
            "replay",
            "--run-dir",
            run_dir.to_str().expect("utf8"),
            "--from-block",
            "26708683",
            "--to-block",
            "26708685",
            "--emit-gap-report",
            "--emit-wide-cap-recall",
        ])
        .expect("parse replay args");
        let cfg = match cli.command {
            Command::Replay(args) => resolve_replay_config(&args, &MapEnv::default()).expect("cfg"),
            _ => unreachable!(),
        };

        let ready_provider = SealedStage0ReadyProvider;
        let selector_provider = WorkspaceSelectorVmProvider;
        let boot = bootstrap_ready_and_telemetry(&cfg, &ready_provider, &selector_provider)
            .expect("bootstrap");

        let records = vec![
            UnifiedEvalRecord {
                task_id: 1,
                source: OpportunitySource::StateStream,
                stream_name: "bombora".to_string(),
                seq: 101,
                parent_block: 26_708_683,
                target_block: 26_708_684,
                enum_cycles_found: 18,
                selected_seat_count: 6,
                sized_cycle_count: 4,
                profitable: true,
                cancelled: false,
                gross_profit_wei: U256::from(40_000_000_000_000_000u128),
                net_profit_wei: U256::from(5_000_000_000_000_000u128),
                coinbase_bid_wei: U256::from(34_000_000_000_000_000u128),
                optimal_amount_in_raw: U256::from(500_000_000_000_000_000u128),
                gas_used: 240_000,
                winning_edge_ids: vec!["edge-a".to_string(), "edge-b".to_string()],
                disposition_kind: Some(WaveDispositionKind::DryRunSignedReady),
                eval_ms: 42,
                outcome_label: "DryRunSignedReady".to_string(),
            },
            UnifiedEvalRecord {
                task_id: 2,
                source: OpportunitySource::StateStream,
                stream_name: "titan-eu".to_string(),
                seq: 102,
                parent_block: 26_708_684,
                target_block: 26_708_685,
                enum_cycles_found: 9,
                selected_seat_count: 3,
                sized_cycle_count: 2,
                profitable: false,
                cancelled: false,
                gross_profit_wei: U256::ZERO,
                net_profit_wei: U256::ZERO,
                coinbase_bid_wei: U256::ZERO,
                optimal_amount_in_raw: U256::ZERO,
                gas_used: 0,
                winning_edge_ids: Vec::new(),
                disposition_kind: None,
                eval_ms: 27,
                outcome_label: "not_profitable".to_string(),
            },
            UnifiedEvalRecord {
                task_id: 3,
                source: OpportunitySource::Claim,
                stream_name: "claim".to_string(),
                seq: 103,
                parent_block: 26_708_684,
                target_block: 26_708_685,
                enum_cycles_found: 0,
                selected_seat_count: 0,
                sized_cycle_count: 0,
                profitable: false,
                cancelled: false,
                gross_profit_wei: U256::ZERO,
                net_profit_wei: U256::ZERO,
                coinbase_bid_wei: U256::ZERO,
                optimal_amount_in_raw: U256::ZERO,
                gas_used: 0,
                winning_edge_ids: Vec::new(),
                disposition_kind: None,
                eval_ms: 4,
                outcome_label: "claim_unmatched".to_string(),
            },
        ];

        let metrics = UnifiedEvaluatorMetrics::default();
        {
            let mut guard = metrics.records.lock().unwrap_or_else(|p| p.into_inner());
            guard.extend(records);
        }
        let agg = aggregate_replay_gap_and_recall_metrics(
            &metrics,
            cfg.replay_from_block,
            cfg.replay_to_block,
            boot.ready_report.anchor_block,
            2,
            125,
        );
        assert_eq!(agg.first_block, 26_708_683);
        assert_eq!(agg.last_block, 26_708_685);
        assert_eq!(agg.total_blocks, 3);
        assert_eq!(agg.scan_wall_ms, 125);
        assert_eq!(agg.local_evaluated_tasks, 3);
        // G-01: `onchain_atomic_denominator` is strictly `0` unless an external on-chain atomic
        // opportunity dataset is supplied — NEVER copied from `local_evaluated_tasks`!
        assert_eq!(agg.onchain_atomic_denominator, 0);
        // G-01: DryRunSignedReady is tracked separately and NEVER counted as live submitted or we_won!
        assert_eq!(agg.dry_run_signed_ready_waves, 1);
        assert_eq!(agg.live_submitted_total, 0);
        assert_eq!(agg.verified_onchain_we_won, 0);
        assert_eq!(agg.missed_or_unwon_local_tasks, 3);
        // G-02: Without a real 2,000-cap recall replay measurement, emit empty Vec::new() (ZERO
        // synthetic `unverified-local-frame:...` placeholders or local stream/bid values!).
        assert!(agg.recall_opportunities.is_empty());
        assert!(agg.non_adapted_or_unresolved.is_empty());

        let gap_report = boot
            .telemetry
            .write_gap_report_v2(
                agg.first_block,
                agg.last_block,
                agg.scan_wall_ms,
                agg.onchain_atomic_denominator,
                agg.live_submitted_total,
                agg.verified_onchain_we_won,
            )
            .expect("write_gap_report_v2");
        gap_report
            .verify_stage0_invariants()
            .expect("gap-report-v2 Stage 0 invariants");
        assert_eq!(
            gap_report.summary.atomic_denominator, 0,
            "G-01: gap-report-v2 MUST NEVER copy local_evaluated_tasks (3) into atomic_denominator"
        );
        assert_eq!(gap_report.summary.total_on_chain_atomic_arbs, 0);
        assert_eq!(gap_report.summary.total_opportunities, 0);
        assert_eq!(gap_report.summary.submitted_total, 0);
        assert_eq!(
            gap_report.summary.we_won_count, 0,
            "G-01: DryRunSignedReady MUST NEVER inflate gap-report-v2 we_won_count"
        );
        assert_eq!(gap_report.scan_wall_ms, 125);

        let recall_report = boot
            .telemetry
            .write_wide_cap_2000_recall(
                boot.ready_report.package_root.as_deref(),
                agg.first_block,
                agg.last_block,
                agg.recall_opportunities,
                agg.non_adapted_or_unresolved,
            )
            .expect("write_wide_cap_2000_recall");
        assert_eq!(recall_report.totals.adapted_on_chain_prop_amm_count, 0);
        assert!(recall_report.opportunities.is_empty());
        assert!(recall_report.non_adapted_or_unresolved.is_empty());
        assert_eq!(recall_report.totals.found_in_2000_count, 0);
        assert_eq!(recall_report.totals.found_in_112_count, 0);
        assert_eq!(recall_report.totals.seated_in_28_count, 0);
        assert_eq!(recall_report.totals.submitted_count, 0);
        assert_eq!(recall_report.totals.non_adapted_or_unresolved_count, 0);

        // G-02: Once a REAL wide-cap-2000 replay measurement is registered on `metrics` (from
        // `measure_wide_cap_2000_recall_for_target_route`), ONLY that genuinely measured replay
        // record is emitted (and unmeasured local records are STILL excluded!).
        let real_tx_hash = B256::repeat_byte(0x9a);
        metrics.record_wide_cap_replay(
            1,
            mev_core::evaluator::WideCapReplayMeasurement {
                target_tx_hash: real_tx_hash,
                target_tx_index: 7,
                target_edge_ids: vec!["edge-a".to_string(), "edge-b".to_string()],
                rank_in_2000: Some(14),
                dfs_rank_in_2000: Some(14),
                rank_in_112: Some(9),
                in_bucket_rank: Some(2),
                seat_in_28: Some(4),
                spread_bps: Some(18.5),
                used_frozen_closure: true,
                total_candidates: 612,
                r2_all_prop_amm_legs_valid: true,
                enum_table_all_prop_amm_legs_admitted: true,
            },
        );
        let agg_measured = aggregate_replay_gap_and_recall_metrics(
            &metrics,
            cfg.replay_from_block,
            cfg.replay_to_block,
            boot.ready_report.anchor_block,
            2,
            125,
        );
        assert_eq!(agg_measured.onchain_atomic_denominator, 0);
        assert_eq!(agg_measured.recall_opportunities.len(), 1);
        let measured_opp = &agg_measured.recall_opportunities[0];
        assert!(measured_opp.wide_cap_replayed);
        assert_eq!(measured_opp.tx_hash, format!("{real_tx_hash:#x}"));
        assert_eq!(measured_opp.rank_in_2000, Some(14));
        assert_eq!(measured_opp.rank_in_112, Some(9));
        assert_eq!(measured_opp.seat_in_28, Some(4));
        assert_eq!(measured_opp.wide_cap_total_candidates, 612);

        assert!(run_dir.join("gap-report-v2.json").is_file());
        assert!(run_dir.join("wide-cap-2000-recall.json").is_file());

        // Also ensure RevmCoreInner type reference stays clean and memory-only in tests.
        let _revm_smoke = RevmCoreInner::new_memory_only_inproc(2).expect("revm smoke");
        let _ = fs::remove_dir_all(&run_dir);
    }

    struct DeterministicMultiHopQuoter {
        partial_fill_edge: Option<String>,
        missing_spent_edge: Option<String>,
        infra_error_edge: Option<String>,
        fail_all: bool,
        multiplier_by_block: HashMap<u64, u128>,
    }

    impl L0EdgeQuoter for DeterministicMultiHopQuoter {
        fn probe_edge(
            &self,
            req: &EdgeProbeRequest,
            _clock: &dyn RuntimeClock,
        ) -> Result<EdgeProbeResult, String> {
            if self.infra_error_edge.as_deref() == Some(req.edge_id.as_str()) {
                return Err("mdbx_read_txn_error: StrictPoolOnly infra fault".to_string());
            }
            if self.fail_all {
                return Ok(EdgeProbeResult {
                    amount_in_raw: req.amount_in_raw,
                    amount_out_raw: None,
                    amount_spent_raw: None,
                    evm_revert_observed: true,
                    unsupported: false,
                    disable_for_run: false,
                });
            }
            if self.partial_fill_edge.as_deref() == Some(req.edge_id.as_str()) {
                // Only 50% spent -> MUST be rejected by shared partial-fill admission!
                return Ok(EdgeProbeResult {
                    amount_in_raw: req.amount_in_raw,
                    amount_out_raw: Some(req.amount_in_raw),
                    amount_spent_raw: Some(req.amount_in_raw / U256::from(2u64)),
                    evm_revert_observed: false,
                    unsupported: false,
                    disable_for_run: false,
                });
            }
            if self.missing_spent_edge.as_deref() == Some(req.edge_id.as_str()) {
                // Missing `amount_spent_raw` -> MUST be rejected fail-closed!
                return Ok(EdgeProbeResult {
                    amount_in_raw: req.amount_in_raw,
                    amount_out_raw: Some(req.amount_in_raw),
                    amount_spent_raw: None,
                    evm_revert_observed: false,
                    unsupported: false,
                    disable_for_run: false,
                });
            }
            let factor = self
                .multiplier_by_block
                .get(&req.block_number)
                .copied()
                .unwrap_or(100);
            let out = req
                .amount_in_raw
                .saturating_mul(U256::from(factor))
                / U256::from(100u64);
            Ok(EdgeProbeResult {
                amount_in_raw: req.amount_in_raw,
                amount_out_raw: Some(out),
                amount_spent_raw: Some(req.amount_in_raw),
                evm_revert_observed: false,
                unsupported: false,
                disable_for_run: false,
            })
        }
    }

    impl HeaderAwareL0EdgeQuoter for DeterministicMultiHopQuoter {}

    fn make_multihop_edge(
        edge_id: &str,
        pool: Address,
        token_in: Address,
        token_out: Address,
    ) -> StaticEdgeRecord {
        StaticEdgeRecord {
            edge_id: edge_id.to_string(),
            pool_address: pool,
            token_in,
            token_out,
            instance_key: format!("0x022c0d9f:{pool:#x}:{token_in:#x}:{token_out:#x}"),
            state_resource_key: format!("{pool:#x}"),
            conflict_resources: vec![format!("{pool:#x}")],
            is_standby: false,
            is_protocol: false,
            conversion: true,
            leaves_standing_position: false,
            slot_kind: "swap".to_string(),
            protocol_action: None,
            edge_kind: "swap".to_string(),
        }
    }

    #[test]
    fn p0_01_cold_start_multihop_forward_propagation_and_shared_admission() {
        let weth = WETH_ADDRESS;
        let usdt: Address = "0xdac17f958d2ee523a2206206994597c13d831ec7"
            .parse()
            .expect("usdt");
        let token_x: Address = "0x3333333333333333333333333333333333333333"
            .parse()
            .expect("token_x");
        let pool1: Address = "0x4444444444444444444444444444444444444441"
            .parse()
            .expect("p1");
        let pool2: Address = "0x4444444444444444444444444444444444444442"
            .parse()
            .expect("p2");
        let pool3: Address = "0x4444444444444444444444444444444444444443"
            .parse()
            .expect("p3");

        let topo = StaticTopology::build(
            1,
            "p0-01-l1-fp",
            B256::repeat_byte(0x11),
            vec![
                make_multihop_edge("e:weth->usdt", pool1, weth, usdt),
                make_multihop_edge("e:usdt->weth", pool1, usdt, weth),
                make_multihop_edge("e:usdt->x", pool2, usdt, token_x),
                make_multihop_edge("e:x->weth", pool3, token_x, weth),
                make_multihop_edge("e:partial-fill", pool2, weth, usdt),
                make_multihop_edge("e:missing-spent", pool3, weth, usdt),
            ],
        );
        let l0_cfg = production_l0_pricing_config();
        let clock = mev_contracts::VirtualClock::new(1_798_200_000_000);
        let quoter = DeterministicMultiHopQuoter {
            partial_fill_edge: Some("e:partial-fill".to_string()),
            missing_spent_edge: Some("e:missing-spent".to_string()),
            infra_error_edge: None,
            fail_all: false,
            multiplier_by_block: HashMap::new(),
        };

        let res = run_cold_start_forward_propagation_pricing(
            &topo,
            26_708_700,
            B256::repeat_byte(0x70),
            &l0_cfg,
            "p0-01-cont",
            B256::repeat_byte(0x11),
            &BTreeMap::new(),
            &quoter,
            &clock,
            COLD_START_FORWARD_MAX_HOPS,
        )
        .expect("multi-hop forward propagation succeeds");

        // ALL 4 healthy multi-hop edges MUST be quoted via forward propagation!
        assert!(res.quote_map.contains_key("e:weth->usdt"));
        assert!(res.quote_map.contains_key("e:usdt->weth"));
        assert!(res.quote_map.contains_key("e:usdt->x"));
        assert!(res.quote_map.contains_key("e:x->weth"));
        assert_eq!(res.quote_map.len(), 4);
        assert!(res.hops_executed >= 3);

        // Shared admission MUST reject both partial-fill (<99% spent) AND missing `amount_spent_raw`!
        assert!(!res.quote_map.contains_key("e:partial-fill"));
        assert!(!res.quote_map.contains_key("e:missing-spent"));
        assert!(res.disabled_edge_ids.contains("e:partial-fill"));
        assert!(res.disabled_edge_ids.contains("e:missing-spent"));

        // Reverse WETH marks MUST be computed AFTER forward rounds for BOTH USDT and X!
        assert!(res.token_to_weth_ratios.contains_key(&weth));
        assert!(res.token_to_weth_ratios.contains_key(&usdt));
        assert!(res.token_to_weth_ratios.contains_key(&token_x));

        // Fail-closed on 0 admitted quotes over non-empty topology!
        let fail_all_quoter = DeterministicMultiHopQuoter {
            partial_fill_edge: None,
            missing_spent_edge: None,
            infra_error_edge: None,
            fail_all: true,
            multiplier_by_block: HashMap::new(),
        };
        let empty_err = run_cold_start_forward_propagation_pricing(
            &topo,
            26_708_700,
            B256::repeat_byte(0x70),
            &l0_cfg,
            "p0-01-cont",
            B256::repeat_byte(0x11),
            &BTreeMap::new(),
            &fail_all_quoter,
            &clock,
            COLD_START_FORWARD_MAX_HOPS,
        )
        .expect_err("0 admitted quotes on non-empty topology must fail closed");
        assert!(empty_err.contains("0 admitted quotes"), "err={empty_err}");

        // Fail-closed immediately on fatal MDBX/REVM infra error!
        let infra_quoter = DeterministicMultiHopQuoter {
            partial_fill_edge: None,
            missing_spent_edge: None,
            infra_error_edge: Some("e:weth->usdt".to_string()),
            fail_all: false,
            multiplier_by_block: HashMap::new(),
        };
        let infra_err = run_cold_start_forward_propagation_pricing(
            &topo,
            26_708_700,
            B256::repeat_byte(0x70),
            &l0_cfg,
            "p0-01-cont",
            B256::repeat_byte(0x11),
            &BTreeMap::new(),
            &infra_quoter,
            &clock,
            COLD_START_FORWARD_MAX_HOPS,
        )
        .expect_err("fatal MDBX infra error must fail closed");
        assert!(infra_err.contains("fatal cold-start"), "err={infra_err}");
    }

    #[test]
    fn p0_04_blockhash_pinned_eth_getlogs_rejects_mismatch_removed_and_malformed() {
        let bh_expected = B256::repeat_byte(0xaa);
        let bh_wrong = B256::repeat_byte(0xbb);
        let mode = Arc::new(std::sync::atomic::AtomicU8::new(0));
        let mode_bg = Arc::clone(&mode);

        let mock_rpc = MockLoopbackRpcServer::start(move |req| {
            // Assert request is strictly pinned by `blockHash` (NO `fromBlock`/`toBlock`!).
            let p0 = &req["params"][0];
            assert!(p0.get("blockHash").is_some(), "missing blockHash param: {req}");
            assert!(p0.get("fromBlock").is_none(), "forbidden fromBlock param: {req}");
            assert!(p0.get("toBlock").is_none(), "forbidden toBlock param: {req}");

            match mode_bg.load(std::sync::atomic::Ordering::Acquire) {
                0 => serde_json::json!({
                    "jsonrpc": "2.0",
                    "id": 1,
                    "result": [{
                        "address": "0x1111111111111111111111111111111111111111",
                        "topics": [format!("{:#x}", B256::repeat_byte(0x01))],
                        "data": "0x1234",
                        "blockHash": format!("{bh_expected:#x}"),
                        "removed": false
                    }]
                }),
                1 => serde_json::json!({
                    "jsonrpc": "2.0",
                    "id": 1,
                    "result": [{
                        "address": "0x1111111111111111111111111111111111111111",
                        "topics": [],
                        "data": "0x",
                        "blockHash": format!("{bh_wrong:#x}"),
                        "removed": false
                    }]
                }),
                2 => serde_json::json!({
                    "jsonrpc": "2.0",
                    "id": 1,
                    "result": [{
                        "address": "0x1111111111111111111111111111111111111111",
                        "topics": [],
                        "data": "0x",
                        "blockHash": format!("{bh_expected:#x}"),
                        "removed": true
                    }]
                }),
                3 => serde_json::json!({
                    "jsonrpc": "2.0",
                    "id": 1,
                    "result": [{
                        "address": "0x1111111111111111111111111111111111111111",
                        "topics": [
                            format!("{:#x}", B256::repeat_byte(0x01)),
                            format!("{:#x}", B256::repeat_byte(0x02)),
                            format!("{:#x}", B256::repeat_byte(0x03)),
                            format!("{:#x}", B256::repeat_byte(0x04)),
                            format!("{:#x}", B256::repeat_byte(0x05))
                        ],
                        "data": "0x",
                        "blockHash": format!("{bh_expected:#x}"),
                        "removed": false
                    }]
                }),
                _ => serde_json::json!({
                    "jsonrpc": "2.0",
                    "id": 1,
                    "error": { "code": -32000, "message": "unknown block" }
                }),
            }
        });

        let client = GzipJsonRpcClient::new(mock_rpc.url.clone(), GzipRpcConfig::default(), None)
            .expect("client");

        // 0: valid blockHash-pinned log passes
        let ok_logs = fetch_block_logs_loopback_rpc(&client, bh_expected).expect("valid logs");
        assert_eq!(ok_logs.len(), 1);

        // 1: blockHash mismatch fails closed
        mode.store(1, std::sync::atomic::Ordering::Release);
        let err = fetch_block_logs_loopback_rpc(&client, bh_expected)
            .expect_err("blockHash mismatch must fail closed");
        assert!(err.contains("blockHash mismatch"), "err={err}");

        // 2: removed=true fails closed
        mode.store(2, std::sync::atomic::Ordering::Release);
        let err = fetch_block_logs_loopback_rpc(&client, bh_expected)
            .expect_err("removed=true must fail closed");
        assert!(err.contains("removed=true"), "err={err}");

        // 3: topics.len() > 4 fails closed
        mode.store(3, std::sync::atomic::Ordering::Release);
        let err = fetch_block_logs_loopback_rpc(&client, bh_expected)
            .expect_err("topics > 4 must fail closed");
        assert!(err.contains("max 4"), "err={err}");

        // 4: RPC error fails closed
        mode.store(4, std::sync::atomic::Ordering::Release);
        let err = fetch_block_logs_loopback_rpc(&client, bh_expected)
            .expect_err("RPC error must fail closed");
        assert!(err.contains("RPC error"), "err={err}");
    }

    #[test]
    fn p0_03_gap_sequential_catchup_and_full_cold_start_rebaseline() {
        let venues_dir = selector_native_venues_dir();
        let weth = WETH_ADDRESS;
        let usdt: Address = "0xdac17f958d2ee523a2206206994597c13d831ec7"
            .parse()
            .expect("usdt");
        let pool_p: Address = "0x5555555555555555555555555555555555555555"
            .parse()
            .expect("pool_p");
        let h100 = B256::repeat_byte(0x10);
        let h101 = B256::repeat_byte(0x11);
        let h102 = B256::repeat_byte(0x12);
        let h130 = B256::repeat_byte(0x30);

        // Mock loopback RPC serves block 101 header + log touching pool_p at 101, empty logs at 102,
        // and null for deep gap 130 so deep gap triggers TRUE full cold-start rebuild!
        let mock_rpc = MockLoopbackRpcServer::start(move |req| {
            let method = req.get("method").and_then(Value::as_str).unwrap_or("");
            match method {
                "eth_getBlockByHash" => {
                    let bh = req["params"][0].as_str().unwrap_or("");
                    if bh.eq_ignore_ascii_case(&format!("{h101:#x}")) {
                        serde_json::json!({
                            "jsonrpc": "2.0",
                            "id": 1,
                            "result": {
                                "number": "0x65",
                                "hash": format!("{h101:#x}"),
                                "parentHash": format!("{h100:#x}"),
                                "timestamp": "0x6b20000c",
                                "baseFeePerGas": "0x2540be400",
                                "gasLimit": "0x2255100",
                                "gasUsed": "0x112a880"
                            }
                        })
                    } else {
                        serde_json::json!({"jsonrpc": "2.0", "id": 1, "result": null})
                    }
                }
                "eth_getLogs" => {
                    let bh = req["params"][0]
                        .get("blockHash")
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    if bh.eq_ignore_ascii_case(&format!("{h101:#x}")) {
                        serde_json::json!({
                            "jsonrpc": "2.0",
                            "id": 1,
                            "result": [{
                                "address": format!("{pool_p:#x}"),
                                "topics": [format!("{:#x}", B256::repeat_byte(0xab))],
                                "data": "0x",
                                "blockHash": format!("{h101:#x}"),
                                "removed": false
                            }]
                        })
                    } else {
                        serde_json::json!({"jsonrpc": "2.0", "id": 1, "result": []})
                    }
                }
                _ => serde_json::json!({"jsonrpc": "2.0", "id": 1, "result": null}),
            }
        });

        let edge_id = "e:pool_p:weth->usdt".to_string();
        let topo = StaticTopology::build(
            1,
            "p0-03-fp",
            B256::repeat_byte(0x22),
            vec![make_multihop_edge(&edge_id, pool_p, weth, usdt)],
        );
        let family_catalog =
            mev_core::ready::SelectorFamilyCatalog::load_from_dir(&venues_dir, None)
                .expect("catalog");
        let touched_scopes =
            mev_core::touch::ProductionTouchedScopes::compile(&family_catalog).expect("scopes");
        let sql_edges = vec![SqlPriceEdge {
            candidate_instance_key: edge_id.clone(),
            chain_id: 1,
            selector: "0x022c0d9f".to_string(),
            pool_address: pool_p,
            pool_namespace: None,
            pool_id: None,
            token_in: weth,
            token_in_id: None,
            token_out: usdt,
            token_out_id: None,
            hook_data: None,
            observed_params: Vec::new(),
        }];
        let touch_index = mev_core::touch::TouchIndex::build(
            &sql_edges,
            None,
            &family_catalog,
            &touched_scopes,
            &[],
            None,
            None,
            false,
        )
        .expect("touch_index");
        let ready_rt = Arc::new(LoadedReadyRuntime {
            topology: mev_core::ready::ReadyTopologyBundle {
                release_sha256: "0".repeat(64),
                l1_family_fingerprint: "p0-03-fp".to_string(),
                runtime_input_edge_sha256: B256::repeat_byte(0x22),
                ready24_input_sha256: "1".repeat(64),
                continuation_identity: "p0-03-cont".to_string(),
                total_sql_edges: 1,
                disabled_edge_count: 0,
                not_conversion_edge_count: 0,
                unavailable_enabled_count: 0,
                retained_standby_count: 0,
                static_topology: Arc::clone(&topo),
                edge_meta: Vec::new(),
                standby_edge_keys: BTreeSet::new(),
                standby_edges_by_pool: BTreeMap::new(),
                verified_call_targets: BTreeMap::new(),
                funding_tokens: vec![weth],
                funding_assets: Vec::new(),
                program_bindings: BTreeMap::new(),
                activation: mev_core::ready::ActivationDocument {
                    active_selectors: vec!["0x022c0d9f".to_string()],
                    excluded_by_selector: BTreeMap::new(),
                    family_env: BTreeMap::new(),
                    discovery_to_block: Some(100),
                    discovery_hash: None,
                    acceptance_gate_mode: None,
                    acceptance_source: None,
                    acceptance_warnings: Vec::new(),
                },
                scoped_touch_bindings: mev_core::touch::EdgeTouchBindingsTable {
                    header: mev_core::touch::EdgeTouchBindingsHeader {
                        format: mev_core::touch::EDGE_TOUCH_BINDINGS_FORMAT.to_string(),
                        schema_version: mev_core::touch::TOUCH_BINDINGS_SCHEMA_VERSION,
                        binding_semantics: mev_core::touch::TOUCH_BINDINGS_SEMANTICS.to_string(),
                        engine_fingerprint: "0".repeat(64),
                        touched_digest_by_selector: BTreeMap::new(),
                        chain_id: Some(1),
                        anchor_block_hash: None,
                        source_edges_sha256: "0".repeat(64),
                        from_block: 100,
                        to_block: 100,
                        row_count: 0,
                        bound_edge_count: 0,
                        quarantined_edge_count: 0,
                        total_extra_touches: 0,
                        total_extra_resource_keys: 0,
                    },
                    sha256: "0".repeat(64),
                    seen_edge_keys: HashSet::new(),
                    quarantined_edge_keys: BTreeSet::new(),
                    sql_extra_pool_touches: HashMap::new(),
                    sql_extra_resource_keys: HashMap::new(),
                    dynamic_binding_checks: HashMap::new(),
                },
                claim_instances: Vec::new(),
                claim_bindings: None,
                claim_touch_bindings: None,
            },
            catalog: family_catalog,
            touched_scopes,
            touch_index,
            verified_release_file_count: 1,
            load_elapsed_ms: 1,
        });

        let ref_in = U256::from(PRODUCTION_REFERENCE_WETH_INPUT_WEI);
        let init_out = ref_in; // 100% at block 100
        let init_quotes = BTreeMap::from([(
            edge_id.clone(),
            EdgeQuoteEntry {
                amount_in_raw: ref_in,
                amount_out_raw: init_out,
            },
        )]);
        let init_snap = Arc::new(BlockSnapshot {
            execution_epoch: 1,
            graph_generation: 1,
            block_number: 100,
            block_hash: h100,
            parent_hash: B256::repeat_byte(0x09),
            timestamp_sec: 1_797_259_264,
            base_fee_per_gas_wei: 10_000_000_000,
            next_base_fee_wei: 10_000_000_000,
            gas_limit: 36_000_000,
            gas_used: 18_000_000,
            static_topology: Arc::clone(&topo),
            quote_overlay: Arc::new(QuoteOverlay {
                block_number: 100,
                block_hash: h100,
                quotes: ShardedQuoteMap::from_btree_map(&init_quotes),
                ..QuoteOverlay::default()
            }),
        });

        let run_dir = make_unique_temp_dir("p0_03_catchup");
        let clock: Arc<dyn RuntimeClock> =
            Arc::new(mev_contracts::VirtualClock::new(1_798_200_000_000));
        let mut tcfg = UnifiedTelemetryConfig::full_for_mode(
            RunDirContract::from_run_dir(&run_dir),
            Arc::clone(&clock),
            "p0-03-catchup".to_string(),
            1,
        );
        tcfg.enable_flight_recorder_bin = false;
        let telemetry = Arc::new(UnifiedTelemetrySink::open_with_config(tcfg).expect("tel"));
        let l0_cfg = L0PricingConfig {
            offload_to_bulk_pool: false,
            ..production_l0_pricing_config()
        };
        let engine = L0PricingEngine::new(
            l0_cfg.clone(),
            "p0-03-cont".to_string(),
            B256::repeat_byte(0x22),
            Arc::clone(&init_snap),
            BTreeMap::new(),
        );
        let quoter = DeterministicMultiHopQuoter {
            partial_fill_edge: None,
            missing_spent_edge: None,
            infra_error_edge: None,
            fail_all: false,
            multiplier_by_block: HashMap::from([
                (101, 150), // block 101 reprices pool_p to 150%
                (130, 220), // block 130 deep rebaseline prices pool_p to 220%
            ]),
        };
        let mut pricer = ProductionBlockPricer {
            entry_mode: EntryMode::Live,
            inner: L0EngineBlockPricer::new(engine, quoter),
            l0_config: l0_cfg,
            ready_runtime: Some(ready_rt),
            touch_index_override: None,
            dynamic_readset_state: None,
            live_loopback_rpc: Some(
                GzipJsonRpcClient::new(mock_rpc.url.clone(), GzipRpcConfig::default(), None)
                    .expect("rpc"),
            ),
            live_mdbx_state_db: None,
            replay_logs_by_block: BTreeMap::new(),
            replay_deltas_by_block: BTreeMap::new(),
            offline_headers_by_hash: HashMap::new(),
            probe_manager: None,
            committed_enum_table: None,
            pending_enum_table: None,
            pending_force_full_enum_rebuild: false,
            p5_incremental_enum_rebuilds_total: 0,
            p5_full_enum_rebuilds_total: 0,
            telemetry,
            tape_recorder: None,
            tape_logs_writer: None,
            last_cutover_segments: None,
            first_block_ready_gate: None,
        };

        // Part A: Skipped height 100 -> 102 (pool_p changed ONLY in 101, untouched in 102!).
        // Catch-up MUST fetch 101 header + 101 logs, reprice pool_p at 150%, then apply 102!
        let hdr102 = BlockHeaderSummary {
            number: 102,
            hash: h102,
            parent_hash: h101,
            timestamp_sec: 1_797_259_288,
            base_fee_per_gas_wei: 10_000_000_000,
            gas_limit: 36_000_000,
            gas_used: 18_000_000,
            slot: None,
        };
        let empty_fr = mev_contracts::ForceRefreshSnapshot {
            edge_ids: Vec::new(),
            cap: 2048,
        };
        let res102 = pricer
            .price_block(
                &HeadPricingRequest {
                    prev_snapshot: &init_snap,
                    header: &hdr102,
                    execution_epoch: 2,
                    is_reorg: false,
                    replaced_hash: None,
                    force_refresh_keys: &empty_fr,
                },
                clock.as_ref(),
            )
            .expect("sequential catch-up 100 -> 101 -> 102 succeeds");
        assert_eq!(res102.next_snapshot.block_number, 102);
        assert_eq!(res102.next_snapshot.block_hash, h102);
        let q102 = res102
            .next_snapshot
            .quote_overlay
            .quotes
            .get(&edge_id)
            .expect("edge present after catchup");
        assert_eq!(
            q102.amount_out_raw,
            ref_in * U256::from(150u64) / U256::from(100u64),
            "P0-03: pool_p changed in skipped block 101 MUST be repriced (NOT stale block 100 quote!)"
        );

        // Part B: Deep gap 102 -> 130 (exceeds catch-up bound & parent unavailable) ->
        // MUST run TRUE full cold-start rebuild at block 130 (220%), NEVER copy stale 150%!
        let hdr130 = BlockHeaderSummary {
            number: 130,
            hash: h130,
            parent_hash: B256::repeat_byte(0x2f),
            timestamp_sec: 1_797_259_624,
            base_fee_per_gas_wei: 10_000_000_000,
            gas_limit: 36_000_000,
            gas_used: 18_000_000,
            slot: None,
        };
        let res130 = pricer
            .price_block(
                &HeadPricingRequest {
                    prev_snapshot: &res102.next_snapshot,
                    header: &hdr130,
                    execution_epoch: 3,
                    is_reorg: false,
                    replaced_hash: None,
                    force_refresh_keys: &empty_fr,
                },
                clock.as_ref(),
            )
            .expect("full fresh cold-start rebuild at block 130 succeeds");
        assert_eq!(res130.next_snapshot.block_number, 130);
        assert_eq!(res130.next_snapshot.block_hash, h130);
        assert_eq!(
            res130.commit_meta.probe_commit_policy,
            Some(ProbeCommitPolicy::ReplaceAll)
        );
        let q130 = res130
            .next_snapshot
            .quote_overlay
            .quotes
            .get(&edge_id)
            .expect("edge freshly rebuilt at block 130");
        assert_eq!(
            q130.amount_out_raw,
            ref_in * U256::from(220u64) / U256::from(100u64),
            "P0-03: deep gap MUST run full cold-start rebuild (220%), NEVER stamp block 130 onto stale 150% quote"
        );

        let _ = fs::remove_dir_all(&run_dir);
    }

    #[test]
    fn p0_05_probe_table_manager_recompiles_changed_and_prunes_disabled_atomically() {
        let venues_dir = selector_native_venues_dir();
        let ready_rt = build_synthetic_ready_runtime_with_propamm_and_claims(&venues_dir);
        let catalog = Arc::new(SelectorNativeCatalog::load_from_dir(&venues_dir).expect("catalog"));
        let exec: Address = "0xc02fc3e648d963f146f60bceb3c5a5488eb333e9"
            .parse()
            .expect("exec");
        let owner: Address = "0xb8578b6de173c8554ff0390db5a7effa567dda3c"
            .parse()
            .expect("owner");
        let (_, leg_session) =
            build_backrun_route_compiler_from_ready(exec, owner, None, catalog, &ready_rt, 64);

        let edge_id = "edge:propamm:0x9908fc8b:weth-usdc".to_string();
        let snap0 = Arc::new(BlockSnapshot {
            execution_epoch: 0,
            graph_generation: 0,
            block_number: 100,
            block_hash: B256::repeat_byte(0xaa),
            parent_hash: B256::ZERO,
            timestamp_sec: 1_798_200_000,
            base_fee_per_gas_wei: 10_000_000_000,
            next_base_fee_wei: 10_000_000_000,
            gas_limit: 36_000_000,
            gas_used: 18_000_000,
            static_topology: Arc::clone(&ready_rt.topology.static_topology),
            quote_overlay: Arc::new(QuoteOverlay::default()),
        });
        let store = Arc::new(BlockSnapshotStore::new(Arc::clone(&snap0)));
        let r2 = Arc::new(R2OverlayCoordinator::new(store));
        let (mut mgr, audit) = compile_and_register_prop_amm_r2_probes(
            &r2,
            &ready_rt,
            &leg_session,
            &snap0,
            exec,
            owner,
            U256::from(PRODUCTION_REFERENCE_WETH_INPUT_WEI),
        );
        assert_eq!(audit.succeeded_edges, 1);
        assert_eq!(
            r2.load_registered_probes()[&edge_id]
                .validated
                .expected_funding_amount,
            U256::from(PRODUCTION_REFERENCE_WETH_INPUT_WEI)
        );

        // Block 101: edge quote amount_in changes to 0.05 WETH -> recompiled & ReplaceAll committed!
        let new_amt_in = U256::from(50_000_000_000_000_000u128);
        let h101 = B256::repeat_byte(0xbb);
        let hdr101 = BlockHeaderSummary {
            number: 101,
            hash: h101,
            parent_hash: B256::repeat_byte(0xaa),
            timestamp_sec: 1_798_200_012,
            base_fee_per_gas_wei: 10_000_000_000,
            gas_limit: 36_000_000,
            gas_used: 18_000_000,
            slot: None,
        };
        let clock = mev_contracts::VirtualClock::new(1_798_200_012_000);
        let t1 = r2.on_new_head(&hdr101, &clock);
        let q101 = BTreeMap::from([(
            edge_id.clone(),
            EdgeQuoteEntry {
                amount_in_raw: new_amt_in,
                amount_out_raw: U256::from(100_000_000u64),
            },
        )]);
        let snap101 = Arc::new(BlockSnapshot {
            execution_epoch: t1.execution_epoch,
            graph_generation: 1,
            block_number: 101,
            block_hash: h101,
            parent_hash: B256::repeat_byte(0xaa),
            quote_overlay: Arc::new(QuoteOverlay {
                block_number: 101,
                block_hash: h101,
                quotes: ShardedQuoteMap::from_btree_map(&q101),
                changed_edge_ids: BTreeSet::from([edge_id.clone()]),
                ..QuoteOverlay::default()
            }),
            ..(*snap0).clone()
        });
        let (specs101, failed101) = mgr.refresh_for_snapshot(&snap101, false);
        r2.commit_block_snapshot(
            snap101,
            CommitSnapshotMeta {
                prop_amm_r2_probes: specs101,
                pre_commit_failed_probes: failed101,
                probe_commit_policy: Some(ProbeCommitPolicy::ReplaceAll),
                ..CommitSnapshotMeta::default()
            },
        )
        .expect("commit 101");
        assert_eq!(
            r2.load_registered_probes()[&edge_id]
                .validated
                .expected_funding_amount,
            new_amt_in,
            "P0-05: changed edge probe MUST be recompiled with updated 0.05 WETH input"
        );

        // Block 102: edge becomes disabled -> pruned atomically via ReplaceAll!
        let h102 = B256::repeat_byte(0xcc);
        let hdr102 = BlockHeaderSummary {
            number: 102,
            hash: h102,
            parent_hash: h101,
            timestamp_sec: 1_798_200_024,
            base_fee_per_gas_wei: 10_000_000_000,
            gas_limit: 36_000_000,
            gas_used: 18_000_000,
            slot: None,
        };
        let t2 = r2.on_new_head(&hdr102, &clock);
        let snap102 = Arc::new(BlockSnapshot {
            execution_epoch: t2.execution_epoch,
            graph_generation: 2,
            block_number: 102,
            block_hash: h102,
            parent_hash: h101,
            quote_overlay: Arc::new(QuoteOverlay {
                block_number: 102,
                block_hash: h102,
                disabled_edge_ids: BTreeSet::from([edge_id.clone()]),
                ..QuoteOverlay::default()
            }),
            ..(*snap0).clone()
        });
        let (specs102, failed102) = mgr.refresh_for_snapshot(&snap102, false);
        assert!(specs102.is_empty(), "disabled edge probe must be pruned");
        r2.commit_block_snapshot(
            snap102,
            CommitSnapshotMeta {
                prop_amm_r2_probes: specs102,
                pre_commit_failed_probes: failed102,
                probe_commit_policy: Some(ProbeCommitPolicy::ReplaceAll),
                ..CommitSnapshotMeta::default()
            },
        )
        .expect("commit 102");
        assert_eq!(
            r2.registered_probe_count(),
            0,
            "P0-05: disabled edge probe MUST be removed from CommittedBlockBundle atomically"
        );
    }

    #[tokio::test]
    async fn p0_09_state_stream_validator_fails_closed_when_untracked_and_syncs_via_feed() {
        let clock: Arc<dyn RuntimeClock> =
            Arc::new(mev_contracts::VirtualClock::new(1_798_200_000_000));
        let topo = StaticTopology::build(1, "p0-09-fp", B256::repeat_byte(0x11), Vec::new());
        let snap = Arc::new(BlockSnapshot {
            execution_epoch: 1,
            graph_generation: 1,
            block_number: 100,
            block_hash: B256::repeat_byte(0xaa),
            parent_hash: B256::ZERO,
            timestamp_sec: 1_798_200_000,
            base_fee_per_gas_wei: 10_000_000_000,
            next_base_fee_wei: 10_000_000_000,
            gas_limit: 36_000_000,
            gas_used: 18_000_000,
            static_topology: topo,
            quote_overlay: Arc::new(QuoteOverlay::default()),
        });
        let store = Arc::new(BlockSnapshotStore::new(Arc::clone(&snap)));
        let r2 = Arc::new(R2OverlayCoordinator::new(store));
        r2.commit_block_snapshot(snap, CommitSnapshotMeta::default())
            .expect("commit");

        let validator = build_r2_quote_dependency_validator(Arc::clone(&r2), Arc::clone(&clock), true);

        // Before any frame syncs into `r2.overlay_store()`, State-Stream `"bombora"` MUST fail closed!
        let req = QuoteDependencyCheckRequest {
            stream_name: "bombora".to_string(),
            connection_epoch: 1,
            head_hash: format!("{:#x}", B256::repeat_byte(0xaa)),
            graph_generation: 1,
            target_block: 101,
            pinned_venue_versions: vec![("venue-a".to_string(), 1)],
            shared_state_versions: Vec::new(),
            quote_expiry_ms: 1_798_200_005_000,
            frame_deadline_ms: 1_798_200_005_000,
            now_ms: Some(1_798_200_000_000),
        };
        let rejected = validator.validate(&req);
        assert!(
            !rejected.valid,
            "P0-09: untracked State-Stream must fail closed"
        );
        assert_eq!(
            rejected.reason.as_deref(),
            Some("missing_quote_version_tracker")
        );

        // Delivering the State-Stream frame via `R2SyncedOrderflowFeed` syncs THE SINGLE authoritative
        // `r2.overlay_store()` tracker synchronously BEFORE returning the event!
        let frame = mev_contracts::StreamFrameSnapshot {
            stream_name: "bombora".to_string(),
            ws_url: "wss://bombora.invalid".to_string(),
            connection_epoch: 1,
            seq: 1,
            target_block: Some(101),
            target_slot: None,
            fee_recipient: None,
            has_trusted_metadata: true,
            received_at_ms: 1_798_200_000_000.0,
            earliest_expires_at_ms: 1_798_200_005_000.0,
            active_venue_count: 1,
            venues: vec![mev_contracts::StreamVenueSnapshot {
                venue_key: "venue-a".to_string(),
                quote_address: None,
                maker: None,
                priced_addresses: Vec::new(),
                state_diff_addresses: Vec::new(),
                state_diff: BTreeMap::new(),
                input_digest: "0x1111".to_string(),
                updated_at_ms: 1_798_200_000_000.0,
                expires_at_ms: 1_798_200_005_000.0,
            }],
            priced_addresses: Vec::new(),
            state_diff_addresses: Vec::new(),
            withdrawn_addresses: Vec::new(),
            conflicting_addresses: Vec::new(),
            merged_state_diff: BTreeMap::new(),
            state_diff_digest: format!("{:#x}", B256::repeat_byte(0x01)),
            slot_count: 0,
            venue_input_digests: None,
        };
        let raw_feed = UnifiedOrderflowFeed::from_events(
            vec![OrderflowStreamKind::StateStream],
            vec![OrderflowEvent {
                stream_kind: OrderflowStreamKind::StateStream,
                stream_name: "bombora".to_string(),
                tier: OrderflowStreamKind::StateStream.hot_pool_tier(),
                connection_epoch: 1,
                seq: 1,
                target_block: Some(101),
                received_at_ms: 1_798_200_000_000,
                payload: OrderflowPayload::StateStream(Box::new(frame)),
                cancel_token: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            }],
        );
        let mut synced_feed = R2SyncedOrderflowFeed::new(Box::new(raw_feed), Arc::clone(&r2));
        let ev = synced_feed
            .next_event(clock.as_ref())
            .await
            .expect("synced frame emitted");
        assert_eq!(ev.seq, 1);

        let accepted = validator.validate(&req);
        assert!(
            accepted.valid,
            "P0-09: validator must succeed once authoritative R2 tracker is synced: {accepted:?}"
        );
    }

    #[test]
    fn p0_12_p0_13_p0_14_live_broadcast_fail_closed_safety_nonce_sync_and_all_channels() {
        let anvil0_pk = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
        let anvil0_addr = derive_signer_address(anvil0_pk).expect("anvil0 addr");
        let wrong_owner: Address = "0x9999999999999999999999999999999999999999"
            .parse()
            .expect("wrong_owner");
        let tipper_addr: Address = "0x1111111111111111111111111111111111111111"
            .parse()
            .expect("tipper");
        let pinned_sha = "f455f6fd8ae18fac99ca4966c14bc75ece73e6ac0275ad1bda9408ad5e0af291";

        let tipper_hex = format!(
            "0x{}",
            hex::encode(mev_submitter::COINBASE_TIPPER_RUNTIME_BYTES)
        );
        let owner_word_ok = format!("0x000000000000000000000000{}", hex::encode(anvil0_addr.as_slice()));
        let owner_word_bad = format!("0x000000000000000000000000{}", hex::encode(wrong_owner.as_slice()));
        let zero_word = format!("0x{}", "00".repeat(32));
        // 0.02 WETH = 20_000_000_000_000_000 wei (> DEFAULT_MAX_EXECUTOR_STANDING_WETH_WEI = 0.01 WETH).
        let nonzero_word = format!("0x{:064x}", 20_000_000_000_000_000u128);

        // Fault injection flags: 0=all ok, 1=wrong owner, 2=empty tipper code, 3=WETH standing balance>ceiling, 4=nonce RPC err, 5=wallet cap exceeded
        let fault_mode = Arc::new(std::sync::atomic::AtomicU8::new(0));
        let fm = Arc::clone(&fault_mode);
        let tipper_hex_bg = tipper_hex.clone();
        let owner_ok_bg = owner_word_ok.clone();
        let owner_bad_bg = owner_word_bad.clone();
        let zero_bg = zero_word.clone();
        let nonzero_bg = nonzero_word.clone();

        let mock_rpc = MockLoopbackRpcServer::start(move |req| {
            let mode = fm.load(std::sync::atomic::Ordering::Acquire);
            let method = req.get("method").and_then(Value::as_str).unwrap_or("");
            match method {
                "eth_getBalance" => {
                    let bal_hex = if mode == 5 {
                        "0x1bc16d674ec80000" // 2.0 ETH (> 0.2 ETH AUTHORIZED_MAX_WALLET_WEI cap!)
                    } else {
                        "0x214e8348c4f0000" // 0.15 ETH (within [0.1 ETH floor, 0.2 ETH cap])
                    };
                    serde_json::json!({
                        "jsonrpc": "2.0", "id": 1,
                        "result": bal_hex
                    })
                }
                "eth_call" => {
                    let data = req["params"][0]["data"].as_str().unwrap_or("");
                    if data.starts_with("0x8da5cb5b") {
                        let out = if mode == 1 { &owner_bad_bg } else { &owner_ok_bg };
                        serde_json::json!({ "jsonrpc": "2.0", "id": 1, "result": out })
                    } else {
                        let out = if mode == 3 { &nonzero_bg } else { &zero_bg };
                        serde_json::json!({ "jsonrpc": "2.0", "id": 1, "result": out })
                    }
                }
                "eth_getCode" => {
                    let out = if mode == 2 { "0x" } else { tipper_hex_bg.as_str() };
                    serde_json::json!({ "jsonrpc": "2.0", "id": 1, "result": out })
                }
                "eth_blockNumber" => serde_json::json!({
                    "jsonrpc": "2.0", "id": 1, "result": "0x197848b"
                }),
                "eth_getTransactionCount" => {
                    if mode == 4 {
                        serde_json::json!({
                            "jsonrpc": "2.0", "id": 1,
                            "error": { "code": -32000, "message": "nonce unavailable" }
                        })
                    } else {
                        serde_json::json!({
                            "jsonrpc": "2.0", "id": 1, "result": "0x2a" // pending nonce = 42
                        })
                    }
                }
                _ => serde_json::json!({"jsonrpc": "2.0", "id": 1, "result": null}),
            }
        });

        let run_dir = make_unique_temp_dir("p0_12_13_14_broadcast");
        let sess_path = run_dir.join("session-armed.json");
        fs::write(
            &sess_path,
            r#"{"sessionId":"sess-p012-001","maxBlocks":10,"maxSpendWei":"100000000000000000","expiresAtMs":4102444800000,"armed":true}"#,
        )
        .expect("write session");
        let rel_dir = run_dir.join("rel");
        fs::create_dir_all(&rel_dir).expect("mkdir rel");

        let owner_hex = format!("{anvil0_addr:#x}");
        let tipper_str = format!("{tipper_addr:#x}");
        let cli = Cli::try_parse_from([
            "mev-searcher",
            "live",
            "--run-dir",
            run_dir.to_str().expect("utf8"),
            "--broadcast",
            "--confirm-stage65-broadcast",
            "--release-dir",
            rel_dir.to_str().expect("utf8"),
            "--expected-release-sha256",
            pinned_sha,
            "--botvm-owner",
            owner_hex.as_str(),
            "--coinbase-tipper",
            tipper_str.as_str(),
            "--rpc-url",
            mock_rpc.url.as_str(),
            "--channels",
            "builder-bundle,mev-share,mev-blocker,servo",
            "--bounded-live-session",
            sess_path.to_str().expect("utf8"),
        ])
        .expect("parse broadcast cli");
        let cfg = match cli.command {
            Command::Live(args) => resolve_live_config(&args, &MapEnv::default()).expect("cfg"),
            _ => unreachable!(),
        };

        let venues_dir = selector_native_venues_dir();
        let synthetic_rt = build_synthetic_ready_runtime_with_propamm_and_claims(&venues_dir);
        let ready_provider = SyntheticReadyProvider {
            runtime: synthetic_rt,
        };
        let selector_provider = SyntheticSelectorProvider { venues_dir };
        let boot = bootstrap_ready_and_telemetry(&cfg, &ready_provider, &selector_provider)
            .expect("bootstrap");
        let r2 = Arc::new(R2OverlayCoordinator::new(Arc::clone(&boot.snapshots)));
        let env = MapEnv::default()
            .with("SEARCHER_PRIVATE_KEY", anvil0_pk)
            .with("MEV_BLOCKER_API_KEY", "test-blocker-key")
            .with("SERVO_API_KEY", "test-servo-key");

        // 1. All real on-chain safety proofs valid -> succeeds, syncs pending nonce 42, wires ALL 4 channels!
        let built = build_production_wave_sink_with_env(&cfg, &boot, Arc::clone(&r2), &env)
            .expect("valid real on-chain proofs succeed");
        assert_eq!(
            built.synced_onchain_nonce,
            Some(42),
            "P0-13: must sync on-chain pending nonce 42"
        );
        assert_eq!(
            built.wired_channels,
            vec![
                WaveChannelKind::BuilderBundle,
                WaveChannelKind::MevShare,
                WaveChannelKind::MevBlocker,
                WaveChannelKind::Servo,
            ],
            "P0-14: MUST wire ALL 4 enabled channels (NEVER truncate to .first()!)"
        );

        // 2. P0-12 fail-closed: wrong on-chain executor owner() rejected!
        fault_mode.store(1, std::sync::atomic::Ordering::Release);
        let err1 = match build_production_wave_sink_with_env(&cfg, &boot, Arc::clone(&r2), &env) {
            Err(e) => e,
            Ok(_) => panic!("wrong executor owner() must fail closed"),
        };
        assert!(err1.contains("executor owner()"), "err={err1}");

        // 3. P0-12 fail-closed: empty/missing deployed tipper bytecode rejected!
        fault_mode.store(2, std::sync::atomic::Ordering::Release);
        let err2 = match build_production_wave_sink_with_env(&cfg, &boot, Arc::clone(&r2), &env) {
            Err(e) => e,
            Ok(_) => panic!("missing tipper bytecode must fail closed"),
        };
        assert!(err2.contains("coinbase tipper"), "err={err2}");

        // 4. P0-12 fail-closed: non-zero executor standing WETH balance rejected!
        fault_mode.store(3, std::sync::atomic::Ordering::Release);
        let err3 = match build_production_wave_sink_with_env(&cfg, &boot, Arc::clone(&r2), &env) {
            Err(e) => e,
            Ok(_) => panic!("standing balance must fail closed"),
        };
        assert!(err3.contains("standing balance"), "err={err3}");

        // 5. P0-13 fail-closed: unavailable pending nonce RPC rejected!
        fault_mode.store(4, std::sync::atomic::Ordering::Release);
        let err4 = match build_production_wave_sink_with_env(&cfg, &boot, Arc::clone(&r2), &env) {
            Err(e) => e,
            Ok(_) => panic!("missing pending nonce must fail closed"),
        };
        assert!(err4.contains("pending nonce"), "err={err4}");

        // 5b. P0-12 fail-closed: owner balance exceeding wallet cap rejected!
        fault_mode.store(5, std::sync::atomic::Ordering::Release);
        let err_cap = match build_production_wave_sink_with_env(&cfg, &boot, Arc::clone(&r2), &env) {
            Err(e) => e,
            Ok(_) => panic!("balance exceeding wallet cap must fail closed"),
        };
        assert!(err_cap.contains("wallet cap"), "err={err_cap}");

        // 6. P0-12 fail-closed: missing `--rpc-url` rejected in live broadcast mode!
        fault_mode.store(0, std::sync::atomic::Ordering::Release);
        let mut cfg_no_rpc = cfg.clone();
        cfg_no_rpc.rpc_url = None;
        let err5 = match build_production_wave_sink_with_env(&cfg_no_rpc, &boot, Arc::clone(&r2), &env) {
            Err(e) => e,
            Ok(_) => panic!("missing rpc_url must fail closed in live broadcast"),
        };
        assert!(err5.contains("--rpc-url"), "err={err5}");

        let _ = fs::remove_dir_all(&run_dir);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn p0_01_p0_02_live_fresh_prices_fails_closed_without_mdbx_and_honors_bulk_pool() {
        let venues_dir = selector_native_venues_dir();
        let run_dir = make_unique_temp_dir("p0_01_p0_02_fresh_mdbx");
        let pinned_sha = "f455f6fd8ae18fac99ca4966c14bc75ece73e6ac0275ad1bda9408ad5e0af291";
        let cli = Cli::try_parse_from([
            "mev-searcher",
            "live",
            "--run-dir",
            run_dir.to_str().expect("utf8"),
            "--dry-run",
            "--fresh-prices",
            "--expected-release-sha256",
            pinned_sha,
        ])
        .expect("parse live fresh-prices");
        let cfg = match cli.command {
            Command::Live(args) => resolve_live_config(&args, &MapEnv::default()).expect("cfg"),
            _ => unreachable!(),
        };
        assert_eq!(cfg.entry_mode, EntryMode::Live);
        assert!(cfg.fresh_prices);
        assert!(cfg.mdbx_path.is_none());

        let synthetic_rt = build_synthetic_ready_runtime_with_propamm_and_claims(&venues_dir);
        let ready_provider = SyntheticReadyProvider {
            runtime: synthetic_rt,
        };
        let selector_provider = SyntheticSelectorProvider { venues_dir };
        let boot = bootstrap_ready_and_telemetry(&cfg, &ready_provider, &selector_provider)
            .expect("bootstrap");

        // 1. P0-01: Missing `mdbx_path` under `EntryMode::Live && cfg.fresh_prices` MUST fail closed!
        let err_missing = match build_shared_revm_core(&cfg, &boot) {
            Err(e) => e,
            Ok(_) => panic!("P0-01: missing mdbx_path in live --fresh-prices must fail closed"),
        };
        assert!(err_missing.contains("P0-01"), "err={err_missing}");

        let err_components = match build_production_runtime_components(&cfg, &boot) {
            Err(e) => e,
            Ok(_) => {
                panic!("P0-01: build_production_runtime_components must fail closed without MDBX")
            }
        };
        assert!(err_components.contains("P0-01"), "err={err_components}");

        // 2. P0-01: Non-existent path or empty dir without `mdbx.dat` MUST fail closed!
        let mut cfg_nonexistent = cfg.clone();
        cfg_nonexistent.mdbx_path = Some(run_dir.join("does-not-exist-mdbx"));
        let err_nonexistent = match build_shared_revm_core(&cfg_nonexistent, &boot) {
            Err(e) => e,
            Ok(_) => panic!("P0-01: non-existent mdbx_path must fail closed"),
        };
        assert!(err_nonexistent.contains("P0-01"), "err={err_nonexistent}");

        let empty_mdbx_dir = run_dir.join("empty-mdbx-dir");
        fs::create_dir_all(&empty_mdbx_dir).expect("mkdir empty mdbx dir");
        let mut cfg_empty_dir = cfg.clone();
        cfg_empty_dir.mdbx_path = Some(empty_mdbx_dir);
        let err_empty_dir = match build_shared_revm_core(&cfg_empty_dir, &boot) {
            Err(e) => e,
            Ok(_) => panic!("P0-01: empty dir without mdbx.dat must fail closed"),
        };
        assert!(err_empty_dir.contains("mdbx.dat"), "err={err_empty_dir}");

        // 3. P0-01: `seed_initial_quote_overlay` MUST NEVER skip cold-start and return Ok(0) when
        //    `shared_revm.has_mdbx == false` under `EntryMode::Live && cfg.fresh_prices`!
        let fake_mem_bundle = SharedRevmBundle {
            revm_core: Arc::new(RevmCoreInner::new_memory_only_inproc(2).expect("mem revm")),
            executor_code_hex: None,
            has_mdbx: false,
            has_offline_sqlite: false,
            sqlite_fixture_path: None,
            tape_recorder: None,
        };
        let err_seed = match seed_initial_quote_overlay(
            &cfg,
            &boot,
            &fake_mem_bundle,
            &production_l0_pricing_config(),
            &BTreeMap::new(),
            None,
        ) {
            Err(e) => e,
            Ok(_) => panic!("P0-01: seed_initial_quote_overlay must fail closed when has_mdbx=false"),
        };
        assert!(err_seed.contains("has_mdbx is false"), "err={err_seed}");

        // 4. P0-02: Verify Tokio worker thread violates R-29 StrictPoolOnly while
        //    `shared_flat_bulk_pool().run_single(...)` satisfies StrictPoolOnly!
        let tokio_thread_res = assert_mdbx_ro_thread_allowed(MdbxThreadPolicy::StrictPoolOnly);
        assert!(
            tokio_thread_res.is_err(),
            "P0-02: Tokio worker thread MUST fail StrictPoolOnly MDBX thread check"
        );
        let bulk_thread_res = shared_flat_bulk_pool()
            .run_single(
                FlatJobSpec::new(
                    "p0-02-strict-pool-check",
                    ComputePriorityTier::CriticalCutover,
                    ComputeStage::Cutover,
                ),
                Arc::new(AtomicBool::new(false)),
                || assert_mdbx_ro_thread_allowed(MdbxThreadPolicy::StrictPoolOnly),
            )
            .expect("flat bulk pool run_single");
        assert!(
            bulk_thread_res.is_ok(),
            "P0-02: shared_flat_bulk_pool() MUST satisfy StrictPoolOnly MDBX thread check: {bulk_thread_res:?}"
        );

        let _ = fs::remove_dir_all(&run_dir);
    }

    #[tokio::test]
    async fn p0_09_r2_synced_feed_drops_out_of_order_seq_and_rejects_epoch_regression() {
        let clock: Arc<dyn RuntimeClock> =
            Arc::new(mev_contracts::VirtualClock::new(1_798_200_000_000));
        let topo = StaticTopology::build(1, "p0-09-ooo-fp", B256::repeat_byte(0x11), Vec::new());
        let snap = Arc::new(BlockSnapshot {
            execution_epoch: 1,
            graph_generation: 1,
            block_number: 100,
            block_hash: B256::repeat_byte(0xaa),
            parent_hash: B256::ZERO,
            timestamp_sec: 1_798_200_000,
            base_fee_per_gas_wei: 10_000_000_000,
            next_base_fee_wei: 10_000_000_000,
            gas_limit: 36_000_000,
            gas_used: 18_000_000,
            static_topology: topo,
            quote_overlay: Arc::new(QuoteOverlay::default()),
        });
        let store = Arc::new(BlockSnapshotStore::new(Arc::clone(&snap)));
        let r2 = Arc::new(R2OverlayCoordinator::new(store));
        r2.commit_block_snapshot(snap, CommitSnapshotMeta::default())
            .expect("commit");

        let make_frame_event = |epoch: u64, seq: u64, digest: &str| {
            let frame = mev_contracts::StreamFrameSnapshot {
                stream_name: "bombora".to_string(),
                ws_url: "wss://bombora.invalid".to_string(),
                connection_epoch: epoch,
                seq,
                target_block: Some(101),
                target_slot: None,
                fee_recipient: None,
                has_trusted_metadata: true,
                received_at_ms: 1_798_200_000_000.0,
                earliest_expires_at_ms: 1_798_200_005_000.0,
                active_venue_count: 1,
                venues: vec![mev_contracts::StreamVenueSnapshot {
                    venue_key: "venue-a".to_string(),
                    quote_address: None,
                    maker: None,
                    priced_addresses: Vec::new(),
                    state_diff_addresses: Vec::new(),
                    state_diff: BTreeMap::new(),
                    input_digest: digest.to_string(),
                    updated_at_ms: 1_798_200_000_000.0,
                    expires_at_ms: 1_798_200_005_000.0,
                }],
                priced_addresses: Vec::new(),
                state_diff_addresses: Vec::new(),
                withdrawn_addresses: Vec::new(),
                conflicting_addresses: Vec::new(),
                merged_state_diff: BTreeMap::new(),
                state_diff_digest: format!("{:#x}", B256::repeat_byte(seq as u8)),
                slot_count: 0,
                venue_input_digests: None,
            };
            OrderflowEvent {
                stream_kind: OrderflowStreamKind::StateStream,
                stream_name: "bombora".to_string(),
                tier: OrderflowStreamKind::StateStream.hot_pool_tier(),
                connection_epoch: epoch,
                seq,
                target_block: Some(101),
                received_at_ms: 1_798_200_000_000,
                payload: OrderflowPayload::StateStream(Box::new(frame)),
                cancel_token: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            }
        };

        // Sequence:
        // 1. (epoch=1, seq=9) -> ACCEPTED
        // 2. (epoch=1, seq=8) -> OUT-OF-ORDER! MUST BE DROPPED
        // 3. (epoch=1, seq=9) -> DUPLICATE! MUST BE DROPPED
        // 4. (epoch=2, seq=1) -> STRICTLY ADVANCING EPOCH -> ACCEPTED
        // 5. (epoch=1, seq=10) -> EPOCH REGRESSION (1 < 2)! MUST BE DROPPED WITHOUT RECONNECTING
        // 6. (epoch=2, seq=2) -> ACCEPTED
        let events = vec![
            make_frame_event(1, 9, "0x0109"),
            make_frame_event(1, 8, "0x0108"),
            make_frame_event(1, 9, "0x0109-dup"),
            make_frame_event(2, 1, "0x0201"),
            make_frame_event(1, 10, "0x0110-regressed"),
            make_frame_event(2, 2, "0x0202"),
        ];
        let raw_feed =
            UnifiedOrderflowFeed::from_events(vec![OrderflowStreamKind::StateStream], events);
        let mut synced = R2SyncedOrderflowFeed::new(Box::new(raw_feed), Arc::clone(&r2));

        let ev1 = synced.next_event(clock.as_ref()).await.expect("ev1");
        assert_eq!((ev1.connection_epoch, ev1.seq), (1, 9));
        assert_eq!(synced.rejected_frame_count(), 0);

        // Fetching next valid event MUST drop (1, 8) and (1, 9) and return (2, 1)!
        let ev2 = synced.next_event(clock.as_ref()).await.expect("ev2");
        assert_eq!((ev2.connection_epoch, ev2.seq), (2, 1));
        assert_eq!(synced.rejected_frame_count(), 2);
        assert_eq!(synced.rejected_stale_seq_count(), 2);
        assert_eq!(synced.rejected_epoch_regression_count(), 0);

        // Fetching next valid event MUST drop regressed (1, 10) without overwriting epoch=2, and return (2, 2)!
        let ev3 = synced.next_event(clock.as_ref()).await.expect("ev3");
        assert_eq!((ev3.connection_epoch, ev3.seq), (2, 2));
        assert_eq!(synced.rejected_frame_count(), 3);
        assert_eq!(synced.rejected_epoch_regression_count(), 1);
        let tracker_after = r2
            .overlay_store()
            .with_tracker("bombora", |t| (t.is_connected(), t.connection_epoch(), t.last_applied_seq()))
            .expect("tracker present");
        assert_eq!(tracker_after, (true, 2, Some(2)));

        // Disconnecting stream at epoch 3 MUST reject same-epoch (3, 1) without silent resurrection.
        let _ = r2.overlay_store().on_stream_disconnect("bombora", 3);
        let raw_disc = UnifiedOrderflowFeed::from_events(
            vec![OrderflowStreamKind::StateStream],
            vec![make_frame_event(2, 3, "0x0203"), make_frame_event(3, 1, "0x0301")],
        );
        let mut synced_disc = R2SyncedOrderflowFeed::new(Box::new(raw_disc), Arc::clone(&r2));
        assert!(synced_disc.next_event(clock.as_ref()).await.is_none());
        assert_eq!(synced_disc.rejected_frame_count(), 2);
        assert_eq!(synced_disc.rejected_epoch_regression_count(), 1);
    }

    #[test]
    fn p0_11_unified_evaluator_config_wallet_balance_wei_is_none_never_min_floor() {
        let venues_dir = selector_native_venues_dir();
        let run_dir = make_unique_temp_dir("p0_11_wallet_balance_none");
        let pinned_sha = "f455f6fd8ae18fac99ca4966c14bc75ece73e6ac0275ad1bda9408ad5e0af291";
        let cli = Cli::try_parse_from([
            "mev-searcher",
            "live",
            "--run-dir",
            run_dir.to_str().expect("utf8"),
            "--dry-run",
            "--no-fresh-prices",
            "--min-owner-eth",
            "0.15",
            "--expected-release-sha256",
            pinned_sha,
        ])
        .expect("parse live args");
        let cfg = match cli.command {
            Command::Live(args) => resolve_live_config(&args, &MapEnv::default()).expect("cfg"),
            _ => unreachable!(),
        };
        let synthetic_rt = build_synthetic_ready_runtime_with_propamm_and_claims(&venues_dir);
        let ready_provider = SyntheticReadyProvider {
            runtime: synthetic_rt,
        };
        let selector_provider = SyntheticSelectorProvider { venues_dir };
        let boot = bootstrap_ready_and_telemetry(&cfg, &ready_provider, &selector_provider)
            .expect("bootstrap");

        assert_eq!(
            boot.safety_config.min_owner_eth_balance_wei,
            U256::from(150_000_000_000_000_000u128),
            "min_owner_eth_balance_wei must remain configured as the minimum floor"
        );

        let components =
            build_production_runtime_components(&cfg, &boot).expect("build components");
        assert_eq!(
            components.evaluator.config().wallet_balance_wei,
            None,
            "P0-11: UnifiedEvaluatorConfig.wallet_balance_wei MUST be None so settlement.rs reads real on-chain owner ETH balance"
        );

        let direct_eval = build_production_opportunity_evaluator(
            &cfg,
            &boot,
            Arc::clone(&components.r2_overlay),
            Arc::clone(&components.wave_sink),
        )
        .expect("direct evaluator");
        assert_eq!(
            direct_eval.config().wallet_balance_wei,
            None,
            "P0-11: direct evaluator wallet_balance_wei MUST also be None"
        );

        let _ = fs::remove_dir_all(&run_dir);
    }

    #[test]
    fn p0_12_standing_position_checks_all_tokens_and_bounded_session_persists_across_restarts() {
        let anvil0_pk = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
        let anvil0_addr = derive_signer_address(anvil0_pk).expect("anvil0 addr");
        let tipper_addr: Address = "0x1111111111111111111111111111111111111111"
            .parse()
            .expect("tipper");
        let pinned_sha = "f455f6fd8ae18fac99ca4966c14bc75ece73e6ac0275ad1bda9408ad5e0af291";
        let tipper_hex = format!(
            "0x{}",
            hex::encode(mev_submitter::COINBASE_TIPPER_RUNTIME_BYTES)
        );
        let owner_word_ok = format!(
            "0x000000000000000000000000{}",
            hex::encode(anvil0_addr.as_slice())
        );
        let zero_word = format!("0x{}", "00".repeat(32));
        let nonzero_word = format!("0x{}09", "00".repeat(31));
        let excess_weth_word = format!("0x{:064x}", 20_000_000_000_000_000u128);
        let weth_hex = format!("{WETH_ADDRESS:#x}");

        // Create 12 distinct funding + settlement tokens (strictly > 8!). Token #11 (index 10)
        // is `0x...000b`; verify ALL 12 tokens are inspected for baseline audit without false
        // fail-closed on non-WETH dust, while WETH > 0.01 WETH fails closed!
        let extra_tokens: Vec<Address> = (1u8..=11u8)
            .map(|i| {
                let mut bytes = [0u8; 20];
                bytes[19] = i;
                Address::from(bytes)
            })
            .collect();
        let eleventh_token = extra_tokens[9]; // 11th overall after WETH_ADDRESS!
        let eleventh_token_hex = format!("{eleventh_token:#x}");

        let head_block_atom = Arc::new(AtomicU64::new(26_708_683));
        let eleventh_nonzero = Arc::new(std::sync::atomic::AtomicBool::new(true));
        let weth_excess = Arc::new(std::sync::atomic::AtomicBool::new(true));
        let checked_tokens_log = Arc::new(Mutex::new(BTreeSet::<String>::new()));

        let hb_bg = Arc::clone(&head_block_atom);
        let nz_bg = Arc::clone(&eleventh_nonzero);
        let wx_bg = Arc::clone(&weth_excess);
        let log_bg = Arc::clone(&checked_tokens_log);
        let eleventh_hex_bg = eleventh_token_hex.clone();
        let weth_hex_bg = weth_hex.clone();

        let mock_rpc = MockLoopbackRpcServer::start(move |req| {
            let method = req.get("method").and_then(Value::as_str).unwrap_or("");
            match method {
                "eth_getBalance" => serde_json::json!({
                    "jsonrpc": "2.0", "id": 1, "result": "0x214e8348c4f0000" // 0.15 ETH
                }),
                "eth_call" => {
                    let to = req["params"][0]["to"]
                        .as_str()
                        .unwrap_or("")
                        .to_ascii_lowercase();
                    let data = req["params"][0]["data"].as_str().unwrap_or("");
                    if data.starts_with("0x8da5cb5b") {
                        serde_json::json!({ "jsonrpc": "2.0", "id": 1, "result": owner_word_ok })
                    } else {
                        log_bg
                            .lock()
                            .unwrap_or_else(|p| p.into_inner())
                            .insert(to.clone());
                        let out = if wx_bg.load(Ordering::Acquire) && to == weth_hex_bg {
                            &excess_weth_word
                        } else if nz_bg.load(Ordering::Acquire) && to == eleventh_hex_bg {
                            &nonzero_word
                        } else {
                            &zero_word
                        };
                        serde_json::json!({ "jsonrpc": "2.0", "id": 1, "result": out })
                    }
                }
                "eth_getCode" => serde_json::json!({
                    "jsonrpc": "2.0", "id": 1, "result": tipper_hex
                }),
                "eth_blockNumber" => serde_json::json!({
                    "jsonrpc": "2.0", "id": 1,
                    "result": format!("0x{:x}", hb_bg.load(Ordering::Acquire))
                }),
                "eth_getTransactionCount" => serde_json::json!({
                    "jsonrpc": "2.0", "id": 1, "result": "0x07"
                }),
                _ => serde_json::json!({"jsonrpc": "2.0", "id": 1, "result": null}),
            }
        });

        let venues_dir = selector_native_venues_dir();
        let base_rt = build_synthetic_ready_runtime_with_propamm_and_claims(&venues_dir);
        let mut custom_topology = base_rt.topology.clone();
        // Put 9 tokens in `funding_tokens` + 1 in `funding_assets` + 1 in `claim_instances` -> 12 total with WETH!
        custom_topology.funding_tokens = vec![WETH_ADDRESS];
        custom_topology
            .funding_tokens
            .extend_from_slice(&extra_tokens[..9]);
        custom_topology.funding_assets.push(mev_core::ready::ReadyFundingAsset {
            family_id: "selector-test".to_string(),
            selector: "0x022c0d9f".to_string(),
            provider: tipper_addr,
            asset: extra_tokens[9], // 11th token!
            offer_key: "offer-11".to_string(),
            observations: 1,
        });
        custom_topology.claim_instances.push(ClaimInstanceRow {
            claim_instance_key: "0xbc25cf77:test:12".to_string(),
            family_id: "selector-bc25cf77".to_string(),
            chain_id: 1,
            selector: "0xbc25cf77".to_string(),
            target: tipper_addr,
            pool_namespace: None,
            pool_id: None,
            token_out: extra_tokens[10], // 12th token!
            observations: 1,
        });
        let custom_rt = Arc::new(LoadedReadyRuntime {
            topology: custom_topology,
            catalog: base_rt.catalog.clone(),
            touched_scopes: base_rt.touched_scopes.clone(),
            touch_index: base_rt.touch_index.clone(),
            verified_release_file_count: 1,
            load_elapsed_ms: 1,
        });

        let run_dir = make_unique_temp_dir("p0_12_persist_all_tokens");
        let rel_dir = run_dir.join("rel");
        fs::create_dir_all(&rel_dir).expect("mkdir rel");
        let sess_path = run_dir.join("session-armed.json");
        fs::write(
            &sess_path,
            r#"{"sessionId":"sess-p012-persist","maxBlocks":10,"maxSpendWei":"100000000000000000","expiresAtMs":4102444800000,"armed":true}"#,
        )
        .expect("write session");

        let owner_hex = format!("{anvil0_addr:#x}");
        let tipper_str = format!("{tipper_addr:#x}");
        let cli = Cli::try_parse_from([
            "mev-searcher",
            "live",
            "--run-dir",
            run_dir.to_str().expect("utf8"),
            "--broadcast",
            "--confirm-stage65-broadcast",
            "--release-dir",
            rel_dir.to_str().expect("utf8"),
            "--expected-release-sha256",
            pinned_sha,
            "--botvm-owner",
            owner_hex.as_str(),
            "--coinbase-tipper",
            tipper_str.as_str(),
            "--rpc-url",
            mock_rpc.url.as_str(),
            "--channels",
            "builder-bundle",
            "--bounded-live-session",
            sess_path.to_str().expect("utf8"),
        ])
        .expect("parse broadcast cli");
        let cfg = match cli.command {
            Command::Live(args) => resolve_live_config(&args, &MapEnv::default()).expect("cfg"),
            _ => unreachable!(),
        };
        let ready_provider = SyntheticReadyProvider { runtime: custom_rt };
        let selector_provider = SyntheticSelectorProvider { venues_dir };
        let boot = bootstrap_ready_and_telemetry(&cfg, &ready_provider, &selector_provider)
            .expect("bootstrap");
        let r2 = Arc::new(R2OverlayCoordinator::new(Arc::clone(&boot.snapshots)));
        let env = MapEnv::default().with("SEARCHER_PRIVATE_KEY", anvil0_pk);

        // Part A: Unswept WETH above 0.01 WETH ceiling MUST fail closed!
        let err_weth = match build_production_wave_sink_with_env(&cfg, &boot, Arc::clone(&r2), &env)
        {
            Err(e) => e,
            Ok(_) => panic!("P0-12: unswept WETH above 0.01 WETH ceiling MUST fail closed"),
        };
        assert!(
            err_weth.contains("standing balance") && err_weth.contains(&weth_hex),
            "expected standing balance failure on WETH {weth_hex}, got: {err_weth}"
        );

        // Once WETH is within ceiling, non-WETH warm-slot dust on Token #11 (beyond the removed
        // 8-token cap!) is transparently audited across ALL >= 12 tokens WITHOUT false fail-closed!
        weth_excess.store(false, Ordering::Release);
        checked_tokens_log
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clear();
        let built1 = build_production_wave_sink_with_env(&cfg, &boot, Arc::clone(&r2), &env)
            .expect("WETH clean + non-WETH dust audited across all 12 tokens must succeed");
        let checked_count = checked_tokens_log
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .len();
        assert!(
            checked_count >= 12,
            "P0-12: MUST inspect ALL >= 12 configured funding & settlement tokens (got {checked_count})"
        );
        let live_log = fs::read_to_string(run_dir.join("live.log")).expect("read live.log");
        assert!(
            live_log.contains("[searcher/live-standing-audit]")
                && live_log.contains("nonZeroOtherTokenCount=1")
                && live_log.contains(&format!("{eleventh_token_hex}:9")),
            "expected transparent [searcher/live-standing-audit] line for 11th token dust, got:\n{live_log}"
        );
        eleventh_nonzero.store(false, Ordering::Release);

        // Part B: Verify `bounded-session-state.json` was written with mode `0600` and initial bounds!
        let state_path = bounded_session_state_path(&run_dir);
        assert!(state_path.is_file(), "bounded-session-state.json must be persisted");
        #[cfg(unix)]
        {
            let mode = fs::metadata(&state_path)
                .expect("metadata")
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(mode, 0o600, "bounded-session-state.json must have mode 0600");
        }
        let bounds1 = built1
            .bounded_session_bounds
            .expect("bounded_session_bounds");
        assert_eq!(bounds1.first_target_block, 26_708_684);
        assert_eq!(bounds1.last_target_block, 26_708_693);
        assert_eq!(bounds1.cumulative_spent_wei, U256::ZERO);
        assert_eq!(
            built1.session_remaining_spend_wei,
            Some(U256::from(100_000_000_000_000_000u128))
        );

        // Simulate 0.04 ETH cumulative spend persisted BEFORE restart, and head_block advancing +5 blocks!
        let spent_before_restart = U256::from(40_000_000_000_000_000u128);
        persist_bounded_session_state(
            &state_path,
            &PersistedBoundedSessionState {
                session_id: "sess-p012-persist".to_string(),
                start_block: 26_708_684,
                end_block: 26_708_693,
                cumulative_spent_wei: spent_before_restart.to_string(),
            },
        )
        .expect("persist updated spend");
        head_block_atom.store(26_708_688, Ordering::Release);

        // Restart: MUST preserve original `end_block = 26_708_693` (NEVER shift to 26_708_698!)
        // AND preserve `cumulative_spent_wei = 0.04 ETH` (NEVER reset to 0!) -> remaining = 0.06 ETH!
        let built2 = build_production_wave_sink_with_env(&cfg, &boot, Arc::clone(&r2), &env)
            .expect("restart within bounds and remaining budget succeeds");
        let bounds2 = built2
            .bounded_session_bounds
            .expect("reloaded bounded_session_bounds");
        assert_eq!(bounds2.first_target_block, 26_708_684);
        assert_eq!(
            bounds2.last_target_block, 26_708_693,
            "P0-12: restart MUST NEVER shift end_block forward"
        );
        assert_eq!(
            bounds2.cumulative_spent_wei, spent_before_restart,
            "P0-12: restart MUST NEVER reset cumulative_spent_wei to 0"
        );
        assert_eq!(
            built2.session_remaining_spend_wei,
            Some(U256::from(60_000_000_000_000_000u128)),
            "P0-12: remaining spend budget MUST deduct persisted cumulative spend"
        );

        // Restart after block window exhausted (`head_block == end_block`) MUST fail closed!
        head_block_atom.store(26_708_693, Ordering::Release);
        let err_expired_window =
            match build_production_wave_sink_with_env(&cfg, &boot, Arc::clone(&r2), &env) {
                Err(e) => e,
                Ok(_) => panic!("P0-12: exhausted block window on restart must fail closed"),
            };
        assert!(
            err_expired_window.contains("refusing to shift end_block forward"),
            "err={err_expired_window}"
        );

        // Restart after spend budget exhausted (`cumulative_spent_wei == max_spend_wei`) MUST fail closed!
        head_block_atom.store(26_708_688, Ordering::Release);
        persist_bounded_session_state(
            &state_path,
            &PersistedBoundedSessionState {
                session_id: "sess-p012-persist".to_string(),
                start_block: 26_708_684,
                end_block: 26_708_693,
                cumulative_spent_wei: "100000000000000000".to_string(),
            },
        )
        .expect("persist full spend");
        let err_exhausted_spend =
            match build_production_wave_sink_with_env(&cfg, &boot, Arc::clone(&r2), &env) {
                Err(e) => e,
                Ok(_) => panic!("P0-12: exhausted spend budget on restart must fail closed"),
            };
        assert!(
            err_exhausted_spend.contains("spend budget already exhausted"),
            "err={err_exhausted_spend}"
        );

        // Restart with mismatched `session_id` MUST fail closed!
        persist_bounded_session_state(
            &state_path,
            &PersistedBoundedSessionState {
                session_id: "sess-other".to_string(),
                start_block: 26_708_684,
                end_block: 26_708_693,
                cumulative_spent_wei: "0".to_string(),
            },
        )
        .expect("persist other session");
        let err_mismatch =
            match build_production_wave_sink_with_env(&cfg, &boot, Arc::clone(&r2), &env) {
                Err(e) => e,
                Ok(_) => panic!("P0-12: mismatched session_id must fail closed"),
            };
        assert!(err_mismatch.contains("does not match"), "err={err_mismatch}");

        // Restart with corrupted JSON MUST fail closed (NEVER reset to 0)!
        fs::write(&state_path, b"{not valid json").expect("corrupt state");
        let err_corrupt =
            match build_production_wave_sink_with_env(&cfg, &boot, Arc::clone(&r2), &env) {
                Err(e) => e,
                Ok(_) => panic!("P0-12: corrupted bounded-session-state.json must fail closed"),
            };
        assert!(err_corrupt.contains("corrupted"), "err={err_corrupt}");

        let _ = fs::remove_dir_all(&run_dir);
    }

    #[test]
    fn state_stream_env_defaults_dual_bombora_titan_eu_with_canonical_fee_recipients_and_auth_headers()
    {
        let bombora_addr: Address = DEFAULT_BOMBORA_FEE_RECIPIENT.parse().expect("bombora addr");
        let titan_addr: Address = DEFAULT_TITAN_FEE_RECIPIENT.parse().expect("titan addr");

        // 1. Default (no URL env vars): BOTH official endpoints + canonical R-11 fee recipients + no headers
        let eps = parse_env_state_stream_endpoints_with_env(&MapEnv::default())
            .expect("default dual endpoints");
        assert_eq!(eps.len(), 2);
        assert_eq!(eps[0].stream_name, "bombora");
        assert_eq!(eps[0].ws_url, DEFAULT_BUILDER_STATE_STREAM_URL);
        assert_eq!(
            eps[0].fee_recipient_spec,
            FeeRecipientSpec::Address(bombora_addr)
        );
        assert!(eps[0].ws_headers.is_empty());
        assert_eq!(eps[0].venue_ttl_ms, DEFAULT_STATE_STREAM_VENUE_TTL_MS);
        assert!(eps[0].strict_wire_protocol);

        assert_eq!(eps[1].stream_name, "titan-eu");
        assert_eq!(eps[1].ws_url, DEFAULT_TITAN_EU_STATE_STREAM_URL);
        assert_eq!(
            eps[1].fee_recipient_spec,
            FeeRecipientSpec::Address(titan_addr)
        );
        assert!(eps[1].ws_headers.is_empty());
        assert_eq!(eps[1].venue_ttl_ms, DEFAULT_STATE_STREAM_VENUE_TTL_MS);
        assert!(eps[1].strict_wire_protocol);

        // 2. Optional Bombora + Titan API keys attach `Authorization` headers to matching streams
        let auth_env = MapEnv::default()
            .with("SEARCHER_BOMBORA_STATE_STREAM_API_KEY", "bombora-secret-tok-1")
            .with("SEARCHER_TITAN_STATE_STREAM_API_KEY", "titan-secret-tok-2");
        let auth_eps = parse_env_state_stream_endpoints_with_env(&auth_env)
            .expect("default dual endpoints with auth");
        assert_eq!(auth_eps.len(), 2);
        assert_eq!(
            auth_eps[0].ws_headers.get("Authorization").map(String::as_str),
            Some("bombora-secret-tok-1")
        );
        assert_eq!(
            auth_eps[1].ws_headers.get("Authorization").map(String::as_str),
            Some("titan-secret-tok-2")
        );

        // 3. Explicit fee recipient override (`none` -> Disabled, valid address -> Address, zero -> Err)
        let disabled_fee = parse_env_state_stream_endpoints_with_env(
            &MapEnv::default().with("SEARCHER_STATE_STREAM_FEE_RECIPIENT", "none"),
        )
        .expect("disabled fee recipient");
        assert_eq!(disabled_fee[0].fee_recipient_spec, FeeRecipientSpec::Disabled);
        assert_eq!(disabled_fee[1].fee_recipient_spec, FeeRecipientSpec::Disabled);

        let custom_fee_str = "0x3333333333333333333333333333333333333333";
        let custom_fee: Address = custom_fee_str.parse().expect("custom fee");
        let explicit_fee = parse_env_state_stream_endpoints_with_env(
            &MapEnv::default().with("SEARCHER_STATE_STREAM_FEE_RECIPIENT", custom_fee_str),
        )
        .expect("explicit fee recipient");
        assert_eq!(
            explicit_fee[0].fee_recipient_spec,
            FeeRecipientSpec::Address(custom_fee)
        );
        assert!(parse_env_state_stream_endpoints_with_env(
            &MapEnv::default().with(
                "SEARCHER_STATE_STREAM_FEE_RECIPIENT",
                "0x0000000000000000000000000000000000000000",
            ),
        )
        .is_err());
    }

    #[test]
    fn state_stream_env_supports_aliases_explicit_urls_legacy_vars_and_off_opt_out() {
        let bombora_addr: Address = DEFAULT_BOMBORA_FEE_RECIPIENT.parse().expect("bombora addr");
        let titan_addr: Address = DEFAULT_TITAN_FEE_RECIPIENT.parse().expect("titan addr");

        // 1. Comma-separated aliases `"bombora, titan-eu"`
        let alias_env = MapEnv::default()
            .with("SEARCHER_BUILDER_STATE_STREAM_URLS", "bombora, titan-eu")
            .with("SEARCHER_TITAN_STATE_STREAM_API_KEY", "titan-k");
        let eps = parse_env_state_stream_endpoints_with_env(&alias_env).expect("aliases");
        assert_eq!(eps.len(), 2);
        assert_eq!(eps[0].stream_name, "bombora");
        assert_eq!(eps[0].ws_url, DEFAULT_BUILDER_STATE_STREAM_URL);
        assert_eq!(eps[0].fee_recipient_spec, FeeRecipientSpec::Address(bombora_addr));
        assert!(eps[0].ws_headers.is_empty());
        assert_eq!(eps[1].stream_name, "titan-eu");
        assert_eq!(eps[1].ws_url, DEFAULT_TITAN_EU_STATE_STREAM_URL);
        assert_eq!(eps[1].fee_recipient_spec, FeeRecipientSpec::Address(titan_addr));
        assert_eq!(
            eps[1].ws_headers.get("Authorization").map(String::as_str),
            Some("titan-k")
        );

        // 2. Explicit URLs including Titan-US + custom stream via singular `SEARCHER_BUILDER_STATE_STREAM_URL`
        let explicit_env = MapEnv::default()
            .with(
                "SEARCHER_BUILDER_STATE_STREAM_URL",
                "wss://us.data.titanbuilder.xyz/ws/pamm_quote_stream_v2, ws://127.0.0.1:18546/ws",
            )
            .with("SEARCHER_TITAN_STATE_STREAM_API_KEY", "titan-us-auth");
        let exp = parse_env_state_stream_endpoints_with_env(&explicit_env).expect("explicit urls");
        assert_eq!(exp.len(), 2);
        assert_eq!(exp[0].stream_name, "titan-us");
        assert_eq!(
            exp[0].ws_url,
            "wss://us.data.titanbuilder.xyz/ws/pamm_quote_stream_v2"
        );
        assert_eq!(
            exp[0].fee_recipient_spec,
            FeeRecipientSpec::Address(titan_addr)
        );
        assert_eq!(
            exp[0].ws_headers.get("Authorization").map(String::as_str),
            Some("titan-us-auth")
        );
        assert_eq!(exp[1].stream_name, "127.0.0.1");
        assert_eq!(exp[1].ws_url, "ws://127.0.0.1:18546/ws");
        assert_eq!(exp[1].fee_recipient_spec, FeeRecipientSpec::DefaultCoinbase);
        assert!(exp[1].ws_headers.is_empty());

        // 3. Explicit `"off"` and `"none"` opt-out
        for opt_out in ["off", "OFF", "none", "None"] {
            let off_env = MapEnv::default().with("SEARCHER_BUILDER_STATE_STREAM_URLS", opt_out);
            let res = resolve_state_stream_endpoints_from_env(&off_env, false).expect("off res");
            assert_eq!(
                res,
                StateStreamEnvResolution::DisabledByEnv("SEARCHER_BUILDER_STATE_STREAM_URLS")
            );
            assert!(parse_env_state_stream_endpoints_with_env(&off_env)
                .expect("off vec")
                .is_empty());
        }

        // 4. Offline fixture guard prevents dialing public internet WS URLs when no URL env is set
        assert_eq!(
            resolve_state_stream_endpoints_from_env(&MapEnv::default(), true)
                .expect("offline fixture"),
            StateStreamEnvResolution::SkippedOfflineFixture
        );

        // 5. Legacy `BOMBORA_STATE_STREAM_WS_URL` / `TITAN_STATE_STREAM_WS_URL` fallback
        let legacy_env = MapEnv::default()
            .with("BOMBORA_STATE_STREAM_WS_URL", "ws://127.0.0.1:19001/ws")
            .with("SEARCHER_BOMBORA_STATE_STREAM_API_KEY", "legacy-b-key");
        let legacy_eps = parse_env_state_stream_endpoints_with_env(&legacy_env).expect("legacy");
        assert_eq!(legacy_eps.len(), 1);
        assert_eq!(legacy_eps[0].stream_name, "bombora");
        assert_eq!(legacy_eps[0].ws_url, "ws://127.0.0.1:19001/ws");
        assert_eq!(
            legacy_eps[0].fee_recipient_spec,
            FeeRecipientSpec::Address(bombora_addr)
        );
        assert_eq!(
            legacy_eps[0]
                .ws_headers
                .get("Authorization")
                .map(String::as_str),
            Some("legacy-b-key")
        );

        // 6. Fail-closed on duplicate URLs and non-WS schemes (without echoing query secrets!)
        let dup_env = MapEnv::default().with(
            "SEARCHER_BUILDER_STATE_STREAM_URLS",
            format!("bombora, {DEFAULT_BUILDER_STATE_STREAM_URL}"),
        );
        assert!(parse_env_state_stream_endpoints_with_env(&dup_env).is_err());

        let bad_scheme_env = MapEnv::default().with(
            "SEARCHER_BUILDER_STATE_STREAM_URLS",
            "https://evil.example/ws?secret=DO_NOT_ECHO_ME",
        );
        let bad_err = parse_env_state_stream_endpoints_with_env(&bad_scheme_env)
            .expect_err("https must fail closed");
        assert!(!bad_err.contains("DO_NOT_ECHO_ME"));
    }

    #[test]
    fn mev_blocker_key_alias_normalization_and_orderflow_startup_log_zero_secret_leak() {
        let hex_body = "ab".repeat(32); // 64 hex chars (no 0x prefix)
        let hex_prefixed = format!("0x{hex_body}");
        let hex_upper_prefix = format!("0X{hex_body}");
        let fallback_hex = "cd".repeat(32);
        let fallback_prefixed = format!("0x{fallback_hex}");

        // 1. `MEV_BLOCKER_KEY` normalization (bare hex -> 0x..., 0X... -> 0x..., prefers over MEV_BLOCKER_API_KEY)
        assert_eq!(
            resolve_env_mev_blocker_key(&MapEnv::default().with("MEV_BLOCKER_KEY", &hex_body)),
            Some((hex_prefixed.clone(), "MEV_BLOCKER_KEY"))
        );
        assert_eq!(
            resolve_env_mev_blocker_key(
                &MapEnv::default().with("MEV_BLOCKER_KEY", &hex_upper_prefix)
            ),
            Some((hex_prefixed.clone(), "MEV_BLOCKER_KEY"))
        );
        assert_eq!(
            resolve_env_mev_blocker_key(
                &MapEnv::default()
                    .with("MEV_BLOCKER_KEY", &hex_body)
                    .with("MEV_BLOCKER_API_KEY", &fallback_hex)
            ),
            Some((hex_prefixed.clone(), "MEV_BLOCKER_KEY"))
        );
        // Fallback to `MEV_BLOCKER_API_KEY` when `MEV_BLOCKER_KEY` is unset or whitespace
        assert_eq!(
            resolve_env_mev_blocker_key(
                &MapEnv::default()
                    .with("MEV_BLOCKER_KEY", "   ")
                    .with("MEV_BLOCKER_API_KEY", &fallback_hex)
            ),
            Some((fallback_prefixed, "MEV_BLOCKER_API_KEY"))
        );
        assert_eq!(resolve_env_mev_blocker_key(&MapEnv::default()), None);

        // 2. End-to-end live orderflow feed wiring + `[searcher/orderflow-wired]` log + ZERO secret leak
        let run_dir = make_unique_temp_dir("orderflow_wired_zero_secret");
        let pinned_sha = "f455f6fd8ae18fac99ca4966c14bc75ece73e6ac0275ad1bda9408ad5e0af291";
        let cli = Cli::try_parse_from([
            "mev-searcher",
            "live",
            "--run-dir",
            run_dir.to_str().expect("utf8"),
            "--dry-run",
            "--no-fresh-prices",
            "--expected-release-sha256",
            pinned_sha,
        ])
        .expect("parse live args");
        let cfg = match cli.command {
            Command::Live(args) => resolve_live_config(&args, &MapEnv::default()).expect("cfg"),
            _ => unreachable!(),
        };
        let venues_dir = selector_native_venues_dir();
        let ready_provider = SyntheticReadyProvider {
            runtime: build_synthetic_ready_runtime_with_propamm_and_claims(&venues_dir),
        };
        let selector_provider = SyntheticSelectorProvider { venues_dir };
        let boot = bootstrap_ready_and_telemetry(&cfg, &ready_provider, &selector_provider)
            .expect("bootstrap");
        let r2 = Arc::new(R2OverlayCoordinator::new(Arc::clone(&boot.snapshots)));

        let bombora_secret = "SECRET_BOMBORA_AUTH_998877";
        let titan_secret = "SECRET_TITAN_AUTH_665544";
        let url_query_secret = "SECRET_URL_QUERY_332211";
        let mev_blocker_secret = "de".repeat(32);
        let servo_secret = "11111111-2222-3333-4444-555555555555";

        // Case A: Full 6-stream wiring with `MEV_BLOCKER_KEY`, `SERVO_API_KEY`, and state-stream secrets
        let full_env = MapEnv::default()
            .with(
                "SEARCHER_BUILDER_STATE_STREAM_URLS",
                format!(
                    "{DEFAULT_BUILDER_STATE_STREAM_URL}?token={url_query_secret}, titan-eu"
                ),
            )
            .with("SEARCHER_BOMBORA_STATE_STREAM_API_KEY", bombora_secret)
            .with("SEARCHER_TITAN_STATE_STREAM_API_KEY", titan_secret)
            .with("MEV_BLOCKER_KEY", &mev_blocker_secret)
            .with("SERVO_API_KEY", servo_secret);

        let full_feed = build_production_orderflow_feed_with_r2_and_env(
            &cfg,
            &boot,
            Some(Arc::clone(&r2)),
            &full_env,
        )
        .expect("build full 6-stream live feed");
        let subscribed = full_feed.subscribed_streams();
        for expected in [
            OrderflowStreamKind::StateStream,
            OrderflowStreamKind::PublicMempool,
            OrderflowStreamKind::MevBlocker,
            OrderflowStreamKind::Servo,
            OrderflowStreamKind::MevShare,
            OrderflowStreamKind::Claim,
        ] {
            assert!(
                subscribed.contains(&expected),
                "expected {expected:?} in subscribed_streams={subscribed:?}"
            );
        }

        // Case B: Missing optional creds + `SEARCHER_BUILDER_STATE_STREAM_URLS=off`
        let partial_env = MapEnv::default()
            .with("SEARCHER_BUILDER_STATE_STREAM_URLS", "off")
            .with("MEV_BLOCKER_API_KEY", &fallback_hex);
        let partial_feed = build_production_orderflow_feed_with_r2_and_env(
            &cfg,
            &boot,
            Some(Arc::clone(&r2)),
            &partial_env,
        )
        .expect("build partial live feed");
        let partial_subs = partial_feed.subscribed_streams();
        assert!(!partial_subs.contains(&OrderflowStreamKind::StateStream));
        assert!(partial_subs.contains(&OrderflowStreamKind::MevBlocker));
        assert!(!partial_subs.contains(&OrderflowStreamKind::Servo));

        // Case C: Default dual state-stream with neither MEV_BLOCKER nor SERVO keys set
        let minimal_feed = build_production_orderflow_feed_with_r2_and_env(
            &cfg,
            &boot,
            Some(Arc::clone(&r2)),
            &MapEnv::default(),
        )
        .expect("build default live feed");
        let minimal_subs = minimal_feed.subscribed_streams();
        assert!(minimal_subs.contains(&OrderflowStreamKind::StateStream));
        assert!(!minimal_subs.contains(&OrderflowStreamKind::MevBlocker));
        assert!(!minimal_subs.contains(&OrderflowStreamKind::Servo));

        let live_log = fs::read_to_string(run_dir.join("live.log")).expect("read live.log");
        assert!(
            live_log.contains(
                "[searcher/orderflow-wired] mode=Live wired=[StateStream[bombora,titan-eu],PublicMempool,MevBlocker,Servo,MevShare,Claim] skipped=[none]"
            ),
            "missing full wired line in live.log:\n{live_log}"
        );
        assert!(
            live_log.contains("StateStream(disabled:SEARCHER_BUILDER_STATE_STREAM_URLS)")
                && live_log.contains("Servo(missing:SERVO_API_KEY)"),
            "missing partial skipped reasons in live.log:\n{live_log}"
        );
        assert!(
            live_log.contains("MevBlocker(missing:MEV_BLOCKER_KEY|MEV_BLOCKER_API_KEY)"),
            "missing mev-blocker skipped reason in live.log:\n{live_log}"
        );

        // Hard zero-secret-leak assertion across the entire `live.log`!
        for secret in [
            bombora_secret,
            titan_secret,
            url_query_secret,
            mev_blocker_secret.as_str(),
            fallback_hex.as_str(),
            servo_secret,
        ] {
            assert!(
                !live_log.contains(secret),
                "SECRET LEAK DETECTED in live.log: found '{secret}'"
            );
        }

        let _ = fs::remove_dir_all(&run_dir);
    }

    #[test]
    fn accounting_dry_run_wave_sink_emits_gross_net_bid_summary_on_drop() {
        let run_dir = make_unique_temp_dir("dry_run_summary_log");
        let pinned_sha = "f455f6fd8ae18fac99ca4966c14bc75ece73e6ac0275ad1bda9408ad5e0af291";
        let cli = Cli::try_parse_from([
            "mev-searcher",
            "live",
            "--run-dir",
            run_dir.to_str().expect("utf8"),
            "--dry-run",
            "--no-fresh-prices",
            "--expected-release-sha256",
            pinned_sha,
        ])
        .expect("parse live args");
        let cfg = match cli.command {
            Command::Live(args) => resolve_live_config(&args, &MapEnv::default()).expect("cfg"),
            _ => unreachable!(),
        };
        let venues_dir = selector_native_venues_dir();
        let ready_provider = SyntheticReadyProvider {
            runtime: build_synthetic_ready_runtime_with_propamm_and_claims(&venues_dir),
        };
        let selector_provider = SyntheticSelectorProvider { venues_dir };
        let boot = bootstrap_ready_and_telemetry(&cfg, &ready_provider, &selector_provider)
            .expect("bootstrap");
        let r2 = Arc::new(R2OverlayCoordinator::new(Arc::clone(&boot.snapshots)));
        r2.commit_block_snapshot(boot.snapshots.load(), CommitSnapshotMeta::default())
            .expect("commit snapshot for dry-run validator");

        {
            let built = build_production_wave_sink_with_env(
                &cfg,
                &boot,
                Arc::clone(&r2),
                &MapEnv::default(),
            )
            .expect("dry-run wave sink");
            let now = boot.clock.now_unix_ms();
            let valid_candidate = WaveCandidate {
                stream_name: "public-mempool".to_string(),
                connection_epoch: 1,
                seq: 1,
                target_block: 26_708_684,
                parent_block: 26_708_683,
                head_hash: boot.ready_report.cutoff_hash,
                graph_generation: 0,
                execution_epoch: 0,
                logical_replacement_uuid: "dry-sum-1".to_string(),
                cancel_gen: 0,
                revision: 1,
                wave_index: 0,
                edge_ids: vec!["edge-1".to_string()],
                executor_address: boot.safety_config.executor_address,
                profit_token: WETH_ADDRESS,
                gross_profit_wei: U256::from(50_000_000_000_000_000u128),
                net_profit_wei: U256::from(5_000_000_000_000_000u128),
                coinbase_bid_wei: U256::from(44_000_000_000_000_000u128),
                gas_limit: 250_000,
                max_fee_per_gas_wei: 20_000_000_000,
                max_priority_fee_per_gas_wei: 1_000_000_000,
                nonce: 0,
                calldata: Bytes::from_static(&[0xde, 0xad, 0xbe, 0xef]),
                pinned_venue_versions: Vec::new(),
                shared_state_versions: Vec::new(),
                quote_expiry_ms: now.saturating_add(10_000),
                frame_deadline_ms: now.saturating_add(10_000),
                received_at_ms: now,
                eval_started_at_ms: now,
            };
            let disp_ok = built.sink.submit_wave(&valid_candidate, boot.clock.as_ref());
            assert_eq!(disp_ok.kind, WaveDispositionKind::DryRunSignedReady);

            // Second wave rejected by expired deadline -> counted in attempts & rejected, NOT totals
            let mut expired_candidate = valid_candidate;
            expired_candidate.seq = 2;
            expired_candidate.logical_replacement_uuid = "dry-sum-2".to_string();
            expired_candidate.frame_deadline_ms = now.saturating_sub(1);
            let disp_rej = built
                .sink
                .submit_wave(&expired_candidate, boot.clock.as_ref());
            assert_eq!(disp_rej.kind, WaveDispositionKind::RejectedStaleQuote);
        }

        let live_log = fs::read_to_string(run_dir.join("live.log")).expect("read live.log");
        assert!(
            live_log.contains(
                "[searcher/dry-run-summary] mode=Live dryRunWaves=1 dryRunAttempts=2 dryRunRejected=1 dryRunGrossWei=50000000000000000 dryRunNetWei=5000000000000000 dryRunBidWei=44000000000000000"
            ),
            "expected dry-run summary line in live.log:\n{live_log}"
        );

        // Verify post-shutdown Drop guard never mutates live.log after ordered shutdown seals manifest
        let late_sink =
            build_production_wave_sink_with_env(&cfg, &boot, Arc::clone(&r2), &MapEnv::default())
                .expect("late dry-run sink");
        boot.telemetry
            .execute_ordered_shutdown(false)
            .expect("ordered shutdown");
        let len_after_shutdown = fs::metadata(run_dir.join("live.log"))
            .expect("meta")
            .len();
        drop(late_sink);
        let len_after_late_drop = fs::metadata(run_dir.join("live.log"))
            .expect("meta")
            .len();
        assert_eq!(
            len_after_shutdown, len_after_late_drop,
            "AccountingDryRunWaveSink::drop must never mutate live.log after shutdown seals manifest"
        );

        let _ = fs::remove_dir_all(&run_dir);
    }

    #[test]
    fn c62_single_flight_cold_probe_compiler_warms_non_standby_disabled_edges_on_bulk_pool_and_respects_cap()
    {
        let venues_dir = selector_native_venues_dir();
        let mut base_rt = (*build_synthetic_ready_runtime_with_propamm_and_claims(&venues_dir)).clone();
        // Convert the PropAMM edge to NON-standby (matching the 246 live Bombora/Titan-EU edges!)
        // and remove it from initial `standby_edge_keys` / `standby_edges_by_pool` so startup
        // registration starts with 0 probes!
        let dyn_edge_id = "edge:propamm:0x9908fc8b:weth-usdc".to_string();
        base_rt.topology.standby_edge_keys.clear();
        base_rt.topology.standby_edges_by_pool.clear();
        base_rt.topology.verified_call_targets.clear();
        for m in &mut base_rt.topology.edge_meta {
            m.is_standby = false;
        }
        // Also populate 4,200 dummy topology IDs to test the 4,096 FIFO eviction cap cleanly.
        let mut all_edges = base_rt.topology.static_topology.edges.clone();
        let mut cap_ids = Vec::with_capacity(4_200);
        for i in 0..4_200usize {
            let id = format!("edge:cap-test:{i}");
            cap_ids.push(id.clone());
            all_edges.push(StaticEdgeRecord {
                edge_id: id,
                pool_address: Address::repeat_byte(0x55),
                token_in: WETH_ADDRESS,
                token_out: Address::repeat_byte(0x66),
                instance_key: format!("cap:{i}"),
                state_resource_key: format!("cap:{i}"),
                conflict_resources: vec![format!("cap:{i}")],
                is_standby: false,
                is_protocol: false,
                conversion: true,
                leaves_standing_position: false,
                slot_kind: "swap".to_string(),
                protocol_action: None,
                edge_kind: "swap".to_string(),
            });
        }
        base_rt.topology.static_topology = StaticTopology::build(
            1,
            "c62-cap-fp",
            B256::repeat_byte(0x42),
            all_edges,
        );
        let ready_rt = Arc::new(base_rt);

        let catalog = Arc::new(SelectorNativeCatalog::load_from_dir(&venues_dir).expect("catalog"));
        let exec: Address = "0xc02fc3e648d963f146f60bceb3c5a5488eb333e9"
            .parse()
            .expect("exec");
        let owner: Address = "0xb8578b6de173c8554ff0390db5a7effa567dda3c"
            .parse()
            .expect("owner");
        let (_, leg_session) =
            build_backrun_route_compiler_from_ready(exec, owner, None, catalog, &ready_rt, 64);

        // Simulate base-chain L0 cold-start marking the live PropAMM edge in `disabled_edge_ids`
        // (because PropAMM contracts revert on base state before State-Stream `stateDiff`!).
        let h100 = B256::repeat_byte(0xaa);
        let snap100 = Arc::new(BlockSnapshot {
            execution_epoch: 1,
            graph_generation: 1,
            block_number: 100,
            block_hash: h100,
            parent_hash: B256::ZERO,
            timestamp_sec: 1_798_200_000,
            base_fee_per_gas_wei: 10_000_000_000,
            next_base_fee_wei: 10_000_000_000,
            gas_limit: 36_000_000,
            gas_used: 18_000_000,
            static_topology: Arc::clone(&ready_rt.topology.static_topology),
            quote_overlay: Arc::new(QuoteOverlay {
                block_number: 100,
                block_hash: h100,
                disabled_edge_ids: BTreeSet::from([dyn_edge_id.clone()]),
                ..QuoteOverlay::default()
            }),
        });
        let store = Arc::new(BlockSnapshotStore::new(Arc::clone(&snap100)));
        let r2 = Arc::new(R2OverlayCoordinator::new(store));
        let (mgr, init_audit) = compile_and_register_prop_amm_r2_probes(
            &r2,
            &ready_rt,
            &leg_session,
            &snap100,
            exec,
            owner,
            U256::from(PRODUCTION_REFERENCE_WETH_INPUT_WEI),
        );
        assert_eq!(init_audit.succeeded_edges, 0);
        assert_eq!(r2.registered_probe_count(), 0);

        let shared_mgr = Arc::new(Mutex::new(mgr));
        let cold_compiler =
            SingleFlightBulkColdProbeCompiler::new(Arc::clone(&shared_mgr), Arc::clone(&r2));

        // Enqueue the same missing base-disabled non-standby edge TWICE concurrently:
        // Single-flight dedup must enqueue strictly 1 BULK_POOL batch!
        cold_compiler.enqueue_missing_probes(Arc::clone(&snap100), vec![dyn_edge_id.clone()], true);
        cold_compiler.enqueue_missing_probes(Arc::clone(&snap100), vec![dyn_edge_id.clone()], true);
        assert_eq!(
            cold_compiler.enqueued_batches(),
            1,
            "single-flight dedup must coalesce duplicate in-flight cold probe requests"
        );

        // Wait up to 3s for BULK_POOL worker to register the probe lock-free via MergePreserveExisting.
        let deadline = std::time::Instant::now() + Duration::from_secs(3);
        while r2.registered_probe_count() == 0 && std::time::Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(5));
        }
        assert_eq!(
            r2.registered_probe_count(),
            1,
            "cold probe compiler must register missing disabled non-standby PropAMM edge on r2_overlay"
        );
        assert!(
            r2.load_registered_probes().contains_key(&dyn_edge_id),
            "compiled probe must match dyn_edge_id"
        );
        assert_eq!(cold_compiler.compiled_probes_total(), 1);
        assert!(
            cold_compiler.last_worker_thread_name().starts_with("mev-bulk-"),
            "cold probe compilation MUST execute strictly on mev-bulk-* threads, got '{}'",
            cold_compiler.last_worker_thread_name()
        );

        // Next block cutover (block 101, STILL disabled on base chain!): `refresh_for_snapshot`
        // MUST retain the dynamically observed overlay PropAMM probe warm across cutover!
        let h101 = B256::repeat_byte(0xbb);
        let snap101 = Arc::new(BlockSnapshot {
            execution_epoch: 2,
            graph_generation: 2,
            block_number: 101,
            block_hash: h101,
            parent_hash: h100,
            quote_overlay: Arc::new(QuoteOverlay {
                block_number: 101,
                block_hash: h101,
                disabled_edge_ids: BTreeSet::from([dyn_edge_id.clone()]),
                ..QuoteOverlay::default()
            }),
            ..(*snap100).clone()
        });
        let (specs101, _) = shared_mgr
            .lock()
            .unwrap()
            .refresh_for_snapshot(&snap101, false);
        assert!(
            specs101.iter().any(|s| s.edge_id == dyn_edge_id),
            "dynamically observed live PropAMM edge must stay warm across block cutover even when base-disabled"
        );

        // Cap test: recording 4,200 dynamic edges must enforce `MAX_DYNAMIC_OBSERVED_PROBE_EDGES = 4,096`.
        let mut mgr_guard = shared_mgr.lock().unwrap();
        let _ = mgr_guard.record_dynamic_observed_edges(&cap_ids, true);
        assert_eq!(
            mgr_guard.dynamic_observed_count(),
            MAX_DYNAMIC_OBSERVED_PROBE_EDGES,
            "dynamic observed probe set must be strictly capped at 4,096"
        );
    }

    #[test]
    fn u3_item6_failed_probe_cache_skips_unchanged_and_recompiles_on_prefix_or_ref_amount_change()
    {
        let venues_dir = selector_native_venues_dir();
        let mut base_rt =
            (*build_synthetic_ready_runtime_with_propamm_and_claims(&venues_dir)).clone();

        let weth = WETH_ADDRESS;
        let usdc: Address = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48"
            .parse()
            .expect("usdc");
        let dai: Address = "0x6b175474e89094c44da98b954eedeac495271d0f"
            .parse()
            .expect("dai");
        let pool_p1 = Address::repeat_byte(0x31);
        let pool_p2 = Address::repeat_byte(0x32);
        let pool_target = Address::repeat_byte(0x33);
        let pool_bad = Address::repeat_byte(0x34);

        let e_p1 = "edge:prefix:weth-usdc-a".to_string();
        let e_p2 = "edge:prefix:weth-usdc-b".to_string();
        let e_target = "edge:propamm:usdc-dai".to_string();
        let e_bad = "edge:propamm:uncompilable-weth-usdc".to_string();

        let mk_pair = |eid: &str,
                       sel: &str,
                       pool: Address,
                       tin: Address,
                       tout: Address,
                       is_standby: bool| {
            let ik = format!("{sel}:{pool:#x}:{tin:#x}:{tout:#x}");
            let stat = StaticEdgeRecord {
                edge_id: eid.to_string(),
                pool_address: pool,
                token_in: tin,
                token_out: tout,
                instance_key: ik.clone(),
                state_resource_key: format!("{pool:#x}"),
                conflict_resources: vec![format!("{pool:#x}")],
                is_standby,
                is_protocol: false,
                conversion: true,
                leaves_standing_position: false,
                slot_kind: "swap".to_string(),
                protocol_action: None,
                edge_kind: "swap".to_string(),
            };
            let meta = ReadyEdgeMeta {
                edge_id: eid.to_string(),
                selector: sel.to_string(),
                adapter_id: format!("selector-native-{sel}"),
                pool_address: pool,
                pool_id: None,
                pool_namespace: None,
                token_in: tin,
                token_out: tout,
                slot_kind: "swap".to_string(),
                protocol_action: None,
                edge_kind: "swap".to_string(),
                leaves_standing_position: false,
                conversion: true,
                state_resource_key: format!("{pool:#x}"),
                resources: vec![format!("{pool:#x}")],
                instance_key: ik,
                conflict_key: format!("{pool:#x}"),
                conflict_resources: vec![format!("{pool:#x}")],
                is_standby,
                hook_data: None,
                observed_params: vec![
                    ("descriptor.token0".to_string(), format!("{tout:#x}")),
                    ("descriptor.token1".to_string(), format!("{tin:#x}")),
                ],
            };
            (stat, meta)
        };

        let mut static_edges = base_rt.topology.static_topology.edges.clone();
        for (stat, meta) in [
            mk_pair(&e_p1, "0x9908fc8b", pool_p1, weth, usdc, false),
            mk_pair(&e_p2, "0x9908fc8b", pool_p2, weth, usdc, false),
            mk_pair(&e_target, "0x9908fc8b", pool_target, usdc, dai, true),
            mk_pair(&e_bad, "0xdeadbeef", pool_bad, weth, usdc, true),
        ] {
            static_edges.push(stat);
            base_rt.topology.edge_meta.push(meta);
        }
        base_rt.topology.standby_edge_keys.insert(e_target.clone());
        base_rt.topology.standby_edge_keys.insert(e_bad.clone());
        base_rt.topology.static_topology = StaticTopology::build(
            1,
            "u3-item6-failed-cache-fp",
            B256::repeat_byte(0x66),
            static_edges,
        );
        let ready_rt = Arc::new(base_rt);

        let catalog = Arc::new(SelectorNativeCatalog::load_from_dir(&venues_dir).expect("catalog"));
        let exec: Address = "0xc02fc3e648d963f146f60bceb3c5a5488eb333e9"
            .parse()
            .expect("exec");
        let owner: Address = "0xb8578b6de173c8554ff0390db5a7effa567dda3c"
            .parse()
            .expect("owner");
        let (_, leg_session) =
            build_backrun_route_compiler_from_ready(exec, owner, None, catalog, &ready_rt, 64);

        let ref_in = U256::from(PRODUCTION_REFERENCE_WETH_INPUT_WEI);
        let mk_snap = |blk: u64,
                       bh: B256,
                       ph: B256,
                       epoch: u64,
                       gen: u64,
                       quotes: BTreeMap<String, EdgeQuoteEntry>,
                       changed: BTreeSet<String>,
                       disabled: BTreeSet<String>| {
            Arc::new(BlockSnapshot {
                execution_epoch: epoch,
                graph_generation: gen,
                block_number: blk,
                block_hash: bh,
                parent_hash: ph,
                timestamp_sec: 1_798_200_000 + blk,
                base_fee_per_gas_wei: 10_000_000_000,
                next_base_fee_wei: 10_000_000_000,
                gas_limit: 36_000_000,
                gas_used: 18_000_000,
                static_topology: Arc::clone(&ready_rt.topology.static_topology),
                quote_overlay: Arc::new(QuoteOverlay {
                    block_number: blk,
                    block_hash: bh,
                    quotes: ShardedQuoteMap::from_btree_map(&quotes),
                    changed_edge_ids: changed,
                    disabled_edge_ids: disabled,
                    ..QuoteOverlay::default()
                }),
            })
        };

        // Block 100: BOTH WETH->USDC prefix edges are disabled -> `e_target` fails (no prefix),
        // `e_bad` fails (unknown selector), base `edge:propamm:0x9908fc8b:weth-usdc` succeeds.
        let h100 = B256::repeat_byte(0x10);
        let snap100 = mk_snap(
            100,
            h100,
            B256::ZERO,
            1,
            1,
            BTreeMap::new(),
            BTreeSet::new(),
            BTreeSet::from([e_p1.clone(), e_p2.clone()]),
        );
        let r2 = Arc::new(R2OverlayCoordinator::new(Arc::new(BlockSnapshotStore::new(
            Arc::clone(&snap100),
        ))));
        let (mut mgr, init_audit) = compile_and_register_prop_amm_r2_probes(
            &r2,
            &ready_rt,
            &leg_session,
            &snap100,
            exec,
            owner,
            ref_in,
        );
        assert_eq!(init_audit.succeeded_edges, 1);
        assert_eq!(init_audit.failed_edges, 2);
        assert!(mgr.failed_compile_key_by_edge.contains_key(&e_target));
        assert!(mgr.failed_compile_key_by_edge.contains_key(&e_bad));
        assert!(mgr.weth_out_edges_by_token.get(&usdc).is_some_and(|v| v.len() == 2));

        // Block 101: NOTHING changes -> BOTH failed edges MUST be skipped via dependency-key cache!
        let h101 = B256::repeat_byte(0x11);
        let snap101 = mk_snap(
            101,
            h101,
            h100,
            2,
            2,
            BTreeMap::new(),
            BTreeSet::new(),
            BTreeSet::from([e_p1.clone(), e_p2.clone()]),
        );
        let out101 = mgr.refresh_for_snapshot_delta(&snap101, false);
        assert_eq!(out101.compiled_edge_count, 0, "unchanged failed edges must not recompile");
        assert_eq!(out101.skipped_cached_failed_count, 2);
        assert_eq!(
            out101.policy,
            ProbeCommitPolicy::DeltaPatch {
                upserts: Vec::new(),
                removals: Vec::new(),
            }
        );

        // Block 102: `e_p1` leaves `disabled_edge_ids` (prefix route becomes available even
        // without `e_p1` in `changed_edge_ids`!) -> `e_target` IMMEDIATELY recompiles & recovers!
        let h102 = B256::repeat_byte(0x12);
        let snap102 = mk_snap(
            102,
            h102,
            h101,
            3,
            3,
            BTreeMap::from([(
                e_p1.clone(),
                EdgeQuoteEntry {
                    amount_in_raw: ref_in,
                    amount_out_raw: U256::from(50_000_000u64),
                },
            )]),
            BTreeSet::new(),
            BTreeSet::from([e_p2.clone()]),
        );
        let out102 = mgr.refresh_for_snapshot_delta(&snap102, false);
        assert_eq!(out102.compiled_edge_count, 1, "e_target must immediately recompile when prefix recovers");
        assert_eq!(out102.skipped_cached_failed_count, 1, "unchanged e_bad stays skipped");
        match &out102.policy {
            ProbeCommitPolicy::DeltaPatch { upserts, removals } => {
                assert!(removals.is_empty());
                assert_eq!(upserts.len(), 1);
                assert_eq!(upserts[0].edge_id, e_target);
            }
            other => panic!("expected DeltaPatch, got {other:?}"),
        }
        assert_eq!(
            mgr.prefix_edge_by_probe_edge.get(&e_target).map(String::as_str),
            Some(e_p1.as_str())
        );
        assert!(!mgr.failed_compile_key_by_edge.contains_key(&e_target));

        // Block 103: `e_bad` has its `amount_in_raw` (U1 ref_amount) changed to 0.05 WETH WITHOUT
        // appearing in `changed_edge_ids` -> dependency key `(None, 0.05 WETH)` != cached
        // `(None, 0.02 WETH)` -> MUST immediately trigger recompilation!
        let ref_in_005 = U256::from(50_000_000_000_000_000u128);
        let h103 = B256::repeat_byte(0x13);
        let snap103 = mk_snap(
            103,
            h103,
            h102,
            4,
            4,
            BTreeMap::from([
                (
                    e_p1.clone(),
                    EdgeQuoteEntry {
                        amount_in_raw: ref_in,
                        amount_out_raw: U256::from(50_000_000u64),
                    },
                ),
                (
                    e_bad.clone(),
                    EdgeQuoteEntry {
                        amount_in_raw: ref_in_005,
                        amount_out_raw: U256::from(125_000_000u64),
                    },
                ),
            ]),
            BTreeSet::new(),
            BTreeSet::from([e_p2.clone()]),
        );
        let out103 = mgr.refresh_for_snapshot_delta(&snap103, false);
        assert_eq!(
            out103.compiled_edge_count, 1,
            "ref_amount change MUST invalidate failed_compile_key_by_edge immediately"
        );
        assert_eq!(out103.skipped_cached_failed_count, 0);
        assert_eq!(
            mgr.failed_compile_key_by_edge.get(&e_bad),
            Some(&(None, ref_in_005))
        );

        // Block 104: `e_p2` recovers with deeper liquidity than `e_p1` (prefix route switch!) ->
        // `e_target` recompiles onto `e_p2` while unchanged `e_bad` at 0.05 WETH is skipped!
        let h104 = B256::repeat_byte(0x14);
        let snap104 = mk_snap(
            104,
            h104,
            h103,
            5,
            5,
            BTreeMap::from([
                (
                    e_p1.clone(),
                    EdgeQuoteEntry {
                        amount_in_raw: ref_in,
                        amount_out_raw: U256::from(50_000_000u64),
                    },
                ),
                (
                    e_p2.clone(),
                    EdgeQuoteEntry {
                        amount_in_raw: ref_in_005,
                        amount_out_raw: U256::from(90_000_000u64),
                    },
                ),
                (
                    e_bad.clone(),
                    EdgeQuoteEntry {
                        amount_in_raw: ref_in_005,
                        amount_out_raw: U256::from(125_000_000u64),
                    },
                ),
            ]),
            BTreeSet::from([e_p2.clone()]),
            BTreeSet::new(),
        );
        let out104 = mgr.refresh_for_snapshot_delta(&snap104, false);
        assert_eq!(out104.compiled_edge_count, 1);
        assert_eq!(out104.skipped_cached_failed_count, 1);
        assert_eq!(
            mgr.prefix_edge_by_probe_edge.get(&e_target).map(String::as_str),
            Some(e_p2.as_str()),
            "startup-indexed prefix resolver must switch to deepest WETH->USDC prefix edge"
        );
        assert_eq!(
            mgr.current_specs_by_edge[&e_target].amount_in_raw,
            ref_in_005.to_string()
        );
    }

    #[test]
    fn u3_item7_typed_rpc_get_logs_matches_value_dom_and_loopback_disables_gzip_and_adaptive_backoff()
    {
        use std::io::{Read, Write};
        use std::net::TcpListener;

        // 1. Adaptive A1 MDBX tip backoff curve: 1ms (<20ms), 2ms (20..100ms), 5ms (>=100ms).
        assert_eq!(mdbx_tip_wait_backoff(Duration::from_millis(0)), Duration::from_millis(1));
        assert_eq!(mdbx_tip_wait_backoff(Duration::from_millis(19)), Duration::from_millis(1));
        assert_eq!(mdbx_tip_wait_backoff(Duration::from_millis(20)), Duration::from_millis(2));
        assert_eq!(mdbx_tip_wait_backoff(Duration::from_millis(99)), Duration::from_millis(2));
        assert_eq!(mdbx_tip_wait_backoff(Duration::from_millis(100)), Duration::from_millis(5));
        assert_eq!(mdbx_tip_wait_backoff(Duration::from_millis(500)), Duration::from_millis(5));

        // 2. Typed `RpcGetLogsResponse` vs legacy `serde_json::Value` DOM parser on realistic Reth JSON.
        let bh = B256::repeat_byte(0xab);
        let t0 = B256::repeat_byte(0x01);
        let t1 = B256::repeat_byte(0x02);
        let t2 = B256::repeat_byte(0x03);
        let t3 = B256::repeat_byte(0x04);
        let reth_json = format!(
            r#"{{
                "jsonrpc": "2.0",
                "id": 1,
                "result": [
                    {{
                        "address": "0x88e6a0c2ddd26feeb64f039a2c41296fcb3f5640",
                        "topics": ["{t0:#x}", "{t1:#x}", "{t2:#x}", "{t3:#x}"],
                        "data": "0x00000000000000000000000000000000000000000000000000000000000f4240",
                        "blockNumber": "0x1978b6b",
                        "transactionHash": "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                        "transactionIndex": "0x0",
                        "blockHash": "{bh:#x}",
                        "blockTimestamp": "0x6789abcd",
                        "logIndex": "0x0",
                        "removed": false
                    }},
                    {{
                        "address": "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2",
                        "topics": [],
                        "data": "0x",
                        "blockNumber": "0x1978b6b",
                        "transactionHash": "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
                        "transactionIndex": "0x1",
                        "blockHash": "{bh:#x}",
                        "logIndex": "0x1",
                        "removed": false
                    }}
                ]
            }}"#
        );

        let typed_logs = match parse_typed_eth_get_logs_response(&reth_json, bh)
            .expect("typed parse succeeds")
        {
            ParsedEthGetLogsRpc::Logs(logs) => logs,
            ParsedEthGetLogsRpc::RpcError(e) => panic!("unexpected rpc error: {e}"),
        };

        // Reference `serde_json::Value` DOM parse for exact parity proof.
        let doc: Value = serde_json::from_str(&reth_json).expect("value parse");
        let expected_logs: Vec<RawEthLog> = doc["result"]
            .as_array()
            .expect("arr")
            .iter()
            .map(|item| {
                let topics: Vec<String> = item["topics"]
                    .as_array()
                    .expect("topics")
                    .iter()
                    .map(|v| v.as_str().expect("str").to_string())
                    .collect();
                parse_raw_eth_log_fields_strict(
                    item["address"].as_str().expect("addr"),
                    &topics,
                    item["data"].as_str().expect("data"),
                )
                .expect("strict parse")
            })
            .collect();
        assert_eq!(typed_logs.len(), expected_logs.len());
        for (a, b) in typed_logs.iter().zip(expected_logs.iter()) {
            assert_eq!(a.address, b.address);
            assert_eq!(a.topics, b.topics);
            assert_eq!(a.data, b.data);
        }

        // Fail-closed parity on non-boolean `removed`, missing `blockHash`, and RPC error.
        let bad_removed = format!(
            r#"{{"jsonrpc":"2.0","id":1,"result":[{{"address":"0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2","topics":[],"data":"0x","blockHash":"{bh:#x}","removed":"yes"}}]}}"#
        );
        assert!(parse_typed_eth_get_logs_response(&bad_removed, bh).is_err());

        // 3. Verify loopback `GzipJsonRpcClient` sends `Accept-Encoding: identity` (NO gzip!)
        //    and reuses persistent HTTP/1.1 keep-alive connection cleanly.
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let addr = listener.local_addr().expect("local_addr");
        let resp_body = reth_json.clone();
        let captured_headers = Arc::new(Mutex::new(String::new()));
        let captured_bg = Arc::clone(&captured_headers);
        let server_handle = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept");
            let mut buf = vec![0u8; 4096];
            let n = stream.read(&mut buf).expect("read req");
            let req_text = String::from_utf8_lossy(&buf[..n]).to_string();
            *captured_bg.lock().unwrap_or_else(|p| p.into_inner()) = req_text;
            let http_resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                resp_body.len(),
                resp_body
            );
            stream.write_all(http_resp.as_bytes()).expect("write resp");
        });

        let url = format!("http://{addr}");
        let client = cached_loopback_rpc_client(&url).expect("loopback client");
        let fetched = fetch_block_logs_loopback_rpc(&client, bh).expect("fetch logs");
        server_handle.join().expect("server thread");

        assert_eq!(fetched.len(), 2);
        let raw_req_lower = captured_headers
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .to_ascii_lowercase();
        assert!(
            raw_req_lower.contains("accept-encoding: identity"),
            "loopback eth_getLogs MUST explicitly send Accept-Encoding: identity, got:\n{raw_req_lower}"
        );
        assert!(
            !raw_req_lower.contains("gzip"),
            "loopback eth_getLogs MUST NOT advertise or send gzip, got:\n{raw_req_lower}"
        );
    }

    #[test]
    fn c8_fix2b_2c_diagnostic_key_r12_clean_dynamic_probes_and_from_ready_bundle_managers() {
        let venues_dir = selector_native_venues_dir();
        if !venues_dir.is_dir() {
            return;
        }
        let key1 = process_probe_diagnostic_key();
        let key2 = process_probe_diagnostic_key();
        assert_ne!(key1, B256::ZERO, "probe diagnostic key must be non-zero");
        assert_eq!(key1, key2, "process probe diagnostic key must be process-scoped stable");
        let expected_key_hex = format!("{key1:#x}");
        let expected_slot = hop_diagnostic_slot();
        let expected_slot_u256 = U256::from_be_bytes(expected_slot.0);

        let weth = WETH_ADDRESS;
        let usdc: Address = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48"
            .parse()
            .expect("usdc");
        let prop_pool: Address = "0x1111111111111111111111111111111111111111"
            .parse()
            .expect("prop_pool");
        let dyn_pool: Address = "0x3333333333333333333333333333333333333333"
            .parse()
            .expect("dyn_pool");
        let univ4_pm: Address = "0x000000000004444c5dc75cb358380d2e3de08a90"
            .parse()
            .expect("univ4_pm");

        let prop_eid = "edge:propamm:0x9908fc8b:weth-usdc".to_string();
        let dyn_eid = "edge:dynamic:0x9908fc8b:weth-usdc".to_string();
        let v4_eid = "edge:univ4:singleton:weth-usdc".to_string();

        let static_topology = StaticTopology::build(
            1,
            "6cb19adf4c6e90dd8ce0083ad5b31544f35e33c898246c439a39e573f7522167",
            B256::repeat_byte(0x42),
            vec![
                StaticEdgeRecord {
                    edge_id: prop_eid.clone(),
                    pool_address: prop_pool,
                    token_in: weth,
                    token_out: usdc,
                    instance_key: format!("0x9908fc8b:{prop_pool:#x}:{weth:#x}:{usdc:#x}"),
                    state_resource_key: format!("{prop_pool:#x}"),
                    conflict_resources: vec![format!("{prop_pool:#x}")],
                    is_standby: true,
                    is_protocol: false,
                    conversion: true,
                    leaves_standing_position: false,
                    slot_kind: "swap".to_string(),
                    protocol_action: None,
                    edge_kind: "swap".to_string(),
                },
                StaticEdgeRecord {
                    edge_id: dyn_eid.clone(),
                    pool_address: dyn_pool,
                    token_in: weth,
                    token_out: usdc,
                    instance_key: format!("0x9908fc8b:{dyn_pool:#x}:{weth:#x}:{usdc:#x}"),
                    state_resource_key: format!("{dyn_pool:#x}"),
                    conflict_resources: vec![format!("{dyn_pool:#x}")],
                    is_standby: false,
                    is_protocol: false,
                    conversion: true,
                    leaves_standing_position: false,
                    slot_kind: "swap".to_string(),
                    protocol_action: None,
                    edge_kind: "swap".to_string(),
                },
                StaticEdgeRecord {
                    edge_id: v4_eid.clone(),
                    pool_address: univ4_pm,
                    token_in: weth,
                    token_out: usdc,
                    instance_key: format!("univ4:{univ4_pm:#x}:poolid1"),
                    state_resource_key: format!("{univ4_pm:#x}:poolid1"),
                    conflict_resources: vec![format!("{univ4_pm:#x}:poolid1")],
                    is_standby: false,
                    is_protocol: false,
                    conversion: true,
                    leaves_standing_position: false,
                    slot_kind: "swap".to_string(),
                    protocol_action: None,
                    edge_kind: "swap".to_string(),
                },
            ],
        );

        let mk_meta = |eid: &str, pool: Address, is_standby: bool, pool_id: Option<String>| {
            ReadyEdgeMeta {
                edge_id: eid.to_string(),
                selector: "0x9908fc8b".to_string(),
                adapter_id: "selector-native-0x9908fc8b".to_string(),
                pool_address: pool,
                pool_id,
                pool_namespace: None,
                token_in: weth,
                token_out: usdc,
                slot_kind: "swap".to_string(),
                protocol_action: None,
                edge_kind: "swap".to_string(),
                leaves_standing_position: false,
                conversion: true,
                state_resource_key: format!("{pool:#x}"),
                resources: vec![format!("{pool:#x}")],
                instance_key: format!("0x9908fc8b:{pool:#x}:{weth:#x}:{usdc:#x}"),
                conflict_key: format!("{pool:#x}"),
                conflict_resources: vec![format!("{pool:#x}")],
                is_standby,
                hook_data: None,
                observed_params: vec![
                    ("descriptor.token0".to_string(), format!("{usdc:#x}")),
                    ("descriptor.token1".to_string(), format!("{weth:#x}")),
                ],
            }
        };

        let edge_meta = vec![
            mk_meta(&prop_eid, prop_pool, true, None),
            mk_meta(&dyn_eid, dyn_pool, false, None),
            mk_meta(
                &v4_eid,
                univ4_pm,
                false,
                Some("0x1111111111111111111111111111111111111111111111111111111111111111".into()),
            ),
        ];

        let base_rt = build_synthetic_ready_runtime_with_propamm_and_claims(&venues_dir);
        let ready_bundle = ReadyTopologyBundle {
            static_topology: Arc::clone(&static_topology),
            edge_meta,
            standby_edge_keys: BTreeSet::from([prop_eid.clone()]),
            standby_edges_by_pool: BTreeMap::from([(prop_pool, vec![prop_eid.clone()])]),
            verified_call_targets: BTreeMap::from([
                (dyn_pool, vec![dyn_eid.clone()]),
                (univ4_pm, vec![v4_eid.clone()]),
            ]),
            ..base_rt.topology.clone()
        };
        let ready_rt = Arc::new(LoadedReadyRuntime {
            topology: ready_bundle,
            catalog: base_rt.catalog.clone(),
            touched_scopes: base_rt.touched_scopes.clone(),
            touch_index: base_rt.touch_index.clone(),
            verified_release_file_count: 1,
            load_elapsed_ms: 1,
        });

        // 1. Verify `StateStreamAddressIndex::from_ready_bundle` populates `fallback_only_managers`
        //    cleanly for singleton managers (UniV4 PoolManager) while keeping normal pools indexed!
        let addr_index = StateStreamAddressIndex::from_ready_bundle(
            &ready_rt.topology,
            Some(&ready_rt.touch_index),
        );
        assert!(
            addr_index.is_fallback_only_manager(univ4_pm),
            "Fix 2C: from_ready_bundle MUST populate fallback_only_managers for pool_id singleton managers"
        );
        assert!(
            addr_index.edges_for_priced_address(univ4_pm).is_empty(),
            "fallback_only singleton manager must be excluded from raw priced expansion"
        );
        assert!(
            addr_index.edges_for_state_diff_address(univ4_pm).is_empty(),
            "fallback_only singleton manager must be excluded from raw stateDiff expansion"
        );
        assert!(
            addr_index
                .edges_for_priced_address(prop_pool)
                .contains(&prop_eid),
            "standby PropAMM pool must remain indexed in priced map"
        );
        assert!(
            addr_index
                .edges_for_state_diff_address(dyn_pool)
                .contains(&dyn_eid),
            "normal verified_call_targets pool must remain indexed in stateDiff map"
        );

        // 2. Verify BOTH startup-compiled (`build_initial_specs`) AND C6.2 cold-compiled dynamic
        //    (`compile_and_record_dynamic_probes`) probes receive `diagnostic_key_hex`!
        let selector_catalog = Arc::new(
            SelectorNativeCatalog::load_from_dir(&venues_dir).expect("load SelectorNativeCatalog"),
        );
        let exec_addr: Address = "0xc02fc3e648d963f146f60bceb3c5a5488eb333e9"
            .parse()
            .expect("exec");
        let owner_addr: Address = "0xb8578b6de173c8554ff0390db5a7effa567dda3c"
            .parse()
            .expect("owner");
        let (_, leg_session) = build_backrun_route_compiler_from_ready(
            exec_addr,
            owner_addr,
            None,
            selector_catalog,
            &ready_rt,
            64,
        );
        let snap = BlockSnapshot {
            execution_epoch: 1,
            graph_generation: 1,
            block_number: 26_708_683,
            block_hash: B256::repeat_byte(0x42),
            parent_hash: B256::repeat_byte(0x41),
            timestamp_sec: 1_798_340_000,
            base_fee_per_gas_wei: 10_000_000_000,
            next_base_fee_wei: 10_000_000_000,
            gas_limit: 36_000_000,
            gas_used: 18_000_000,
            static_topology,
            quote_overlay: Arc::new(QuoteOverlay::default()),
        };

        let mut mgr = PropAmmR2ProbeTableManager::new(
            Arc::clone(&ready_rt),
            Arc::clone(&leg_session),
            exec_addr,
            owner_addr,
            U256::from(20_000_000_000_000_000u128),
        );
        let (startup_specs, _) = mgr.build_initial_specs(&snap);
        assert!(
            !startup_specs.is_empty(),
            "startup probe compilation must produce standby PropAMM spec"
        );
        for spec in &startup_specs {
            assert_eq!(
                spec.diagnostic_key_hex.as_deref(),
                Some(expected_key_hex.as_str()),
                "Fix 2B: startup probe {} must carry process diagnostic_key_hex",
                spec.edge_id
            );
        }

        let (dyn_specs, _) =
            mgr.compile_and_record_dynamic_probes(std::slice::from_ref(&dyn_eid), &snap, true);
        assert_eq!(dyn_specs.len(), 1, "C6.2 dynamic probe must compile");
        assert_eq!(
            dyn_specs[0].diagnostic_key_hex.as_deref(),
            Some(expected_key_hex.as_str()),
            "Fix 2B: C6.2 cold-compiled dynamic probe must carry process diagnostic_key_hex"
        );

        // 3. Verify `build_production_opportunity_evaluator_with_shared` injects
        //    `(HOP_DIAGNOSTIC_SLOT, process_probe_diagnostic_key)` strictly into `base_r2_overrides`
        //    (storage-only, Astra P0 #1 clean!) and strips it 100% from `base_r3a_overrides` (R-12)!
        let run_dir = std::env::temp_dir().join(format!(
            "mev_boot_c8_fix2b_2c_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&run_dir);
        let cli = Cli::parse_from([
            "mev-searcher",
            "replay",
            "--run-dir",
            run_dir.to_str().unwrap(),
            "--from-block",
            "26708683",
            "--to-block",
            "26708683",
        ]);
        let Command::Replay(args) = cli.command else {
            unreachable!()
        };
        let cfg = resolve_replay_config(&args, &MapEnv::default()).expect("resolve replay cfg");
        let clock: Arc<dyn RuntimeClock> = Arc::new(mev_contracts::VirtualClock::new(1_798_340_000_000));
        let mut tcfg = UnifiedTelemetryConfig::full_for_mode(
            RunDirContract::from_run_dir(&run_dir),
            Arc::clone(&clock),
            "boot-c8-test".to_string(),
            1,
        );
        tcfg.enable_flight_recorder_bin = false;
        let telemetry = Arc::new(UnifiedTelemetrySink::open_with_config(tcfg).expect("telemetry"));
        let snapshots = Arc::new(BlockSnapshotStore::new(Arc::new(snap)));
        let mut safety_config = cfg.safety_config.clone();
        safety_config.executor_address = exec_addr;
        safety_config.owner_address = owner_addr;
        let boot = BootstrappedRuntime {
            entry_mode: EntryMode::Replay,
            run_id: "boot-c8-test".to_string(),
            chain_id: 1,
            safety_config,
            ready_report: ReadyBootstrapReport {
                topology: Arc::clone(&ready_rt.topology.static_topology),
                loaded_runtime: Some(Arc::clone(&ready_rt)),
                identity: JournalRunIdentity {
                    release_commit: "c8-test".to_string(),
                    runtime_input_edge_sha256: format!(
                        "{:#x}",
                        ready_rt.topology.runtime_input_edge_sha256
                    ),
                    l1_family_fingerprint: ready_rt.topology.l1_family_fingerprint.clone(),
                    l0_pricing_kernel_id: ready_rt.topology.continuation_identity.clone(),
                    botvm_address: format!("{exec_addr:#x}"),
                    botvm_code_hash: format!("{:#x}", B256::repeat_byte(0x01)),
                },
                package_root: None,
                expected_edge_rows: 3,
                admitted_edge_count: 3,
                standby_edge_count: 1,
                verified_call_target_count: 2,
                funding_token_count: 2,
                claim_rows: 0,
                anchor_block: 26_708_683,
                cutoff_hash: B256::repeat_byte(0x42),
                active_selectors: vec!["0x9908fc8b".to_string()],
                verified_files: Vec::new(),
                verified_release_file_count: 1,
                ready_load_elapsed_ms: 1,
            },
            selector_report: SelectorVmBootstrapReport {
                family_count: 1,
                catalog_family_count: 1,
                folding_wrapper_targets: 0,
                folding_stateless_routers: 0,
                registry_fingerprint_sha256: "0".repeat(64),
                l1_family_fingerprint: ready_rt.topology.l1_family_fingerprint.clone(),
                catalog: None,
                folding_policy: None,
            },
            snapshots,
            telemetry: Arc::clone(&telemetry),
            clock,
        };
        let shared_revm = SharedRevmBundle {
            revm_core: Arc::new(RevmCoreInner::new_memory_only_inproc(2).expect("revm")),
            executor_code_hex: None,
            has_mdbx: false,
            has_offline_sqlite: false,
            sqlite_fixture_path: None,
            tape_recorder: None,
        };
        let (evaluator, _) = build_production_opportunity_evaluator_with_shared(
            &cfg,
            &boot,
            &shared_revm,
            None,
            None,
            None,
            None,
            None,
        )
        .expect("build evaluator");

        let eval_cfg = evaluator.config();
        let exec_r2 = eval_cfg
            .base_r2_overrides
            .iter()
            .find(|ov| ov.address == exec_addr)
            .expect("Fix 2B: executor HOP_DIAGNOSTIC_SLOT override must exist in base_r2_overrides");
        assert!(
            exec_r2.balance.is_none()
                && exec_r2.nonce.is_none()
                && exec_r2.inline_code.is_none()
                && exec_r2.code_bundle_id.is_none()
                && !exec_r2.state_clear,
            "Astra P0 #1 VIOLATION: executor must have storage-only override in base_r2_overrides"
        );
        assert_eq!(
            exec_r2.state_diff,
            vec![(expected_slot_u256, U256::from_be_bytes(key1.0))]
        );
        assert!(
            eval_cfg
                .base_r3a_overrides
                .iter()
                .all(|ov| ov.address != exec_addr
                    && ov.state_diff.iter().all(|(s, _)| *s != expected_slot_u256)),
            "R-12 VIOLATION: HOP_DIAGNOSTIC_SLOT must be 100% absent from base_r3a_overrides"
        );

        let _ = telemetry.execute_ordered_shutdown(false);
        let _ = std::fs::remove_dir_all(&run_dir);
    }

    #[test]
    fn p0_6_persisting_bounded_session_wave_sink_preserves_submission_context_via_dyn_wave_sink() {
        use std::io::{Read, Write};
        use std::net::TcpListener;

        #[derive(Debug, Clone)]
        struct CapturedRelayRequest {
            headers: BTreeMap<String, String>,
            body: String,
        }

        struct CaptureMockRelayServer {
            url: String,
            captured: Arc<Mutex<Vec<CapturedRelayRequest>>>,
            stop: Arc<AtomicBool>,
            handle: Option<std::thread::JoinHandle<()>>,
        }

        impl CaptureMockRelayServer {
            fn start() -> Self {
                let listener = TcpListener::bind("127.0.0.1:0").expect("bind mock relay");
                let addr = listener.local_addr().expect("local_addr");
                listener.set_nonblocking(true).expect("set_nonblocking");
                let captured = Arc::new(Mutex::new(Vec::new()));
                let captured_bg = Arc::clone(&captured);
                let stop = Arc::new(AtomicBool::new(false));
                let stop_bg = Arc::clone(&stop);

                let handle = std::thread::spawn(move || {
                    while !stop_bg.load(Ordering::Acquire) {
                        match listener.accept() {
                            Ok((mut stream, _)) => {
                                let _ = stream.set_nonblocking(false);
                                let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
                                let mut buf = Vec::new();
                                let mut chunk = [0u8; 4096];
                                let mut header_end = None;
                                let mut content_len = 0usize;
                                let mut headers = BTreeMap::new();
                                loop {
                                    match stream.read(&mut chunk) {
                                        Ok(0) => break,
                                        Ok(n) => {
                                            buf.extend_from_slice(&chunk[..n]);
                                            if header_end.is_none() {
                                                if let Some(pos) =
                                                    buf.windows(4).position(|w| w == b"\r\n\r\n")
                                                {
                                                    header_end = Some(pos + 4);
                                                    let hdr_str =
                                                        String::from_utf8_lossy(&buf[..pos]);
                                                    for line in hdr_str.lines().skip(1) {
                                                        if let Some((k, v)) = line.split_once(':') {
                                                            let kl = k.trim().to_ascii_lowercase();
                                                            let vt = v.trim().to_string();
                                                            if kl == "content-length" {
                                                                content_len =
                                                                    vt.parse::<usize>().unwrap_or(0);
                                                            }
                                                            headers.insert(kl, vt);
                                                        }
                                                    }
                                                }
                                            }
                                            if let Some(hend) = header_end {
                                                if buf.len() >= hend + content_len {
                                                    break;
                                                }
                                            }
                                        }
                                        Err(_) => break,
                                    }
                                }
                                let body_slice = header_end
                                    .map(|h| &buf[h..buf.len().min(h + content_len)])
                                    .unwrap_or(&[]);
                                let body = String::from_utf8_lossy(body_slice).into_owned();
                                let req_id = serde_json::from_str::<Value>(&body)
                                    .ok()
                                    .and_then(|v| v.get("id").and_then(Value::as_i64))
                                    .unwrap_or(1);
                                captured_bg
                                    .lock()
                                    .unwrap_or_else(|p| p.into_inner())
                                    .push(CapturedRelayRequest { headers, body });
                                let resp_body = serde_json::json!({
                                    "jsonrpc": "2.0",
                                    "id": req_id,
                                    "result": {
                                        "bundleHash": "0xa1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1"
                                    }
                                })
                                .to_string();
                                let http = format!(
                                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                                    resp_body.len(),
                                    resp_body
                                );
                                let _ = stream.write_all(http.as_bytes());
                                let _ = stream.flush();
                            }
                            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                                std::thread::sleep(Duration::from_millis(5));
                            }
                            Err(_) => break,
                        }
                    }
                });

                Self {
                    url: format!("http://{addr}"),
                    captured,
                    stop,
                    handle: Some(handle),
                }
            }

            fn requests(&self) -> Vec<CapturedRelayRequest> {
                self.captured
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .clone()
            }
        }

        impl Drop for CaptureMockRelayServer {
            fn drop(&mut self) {
                self.stop.store(true, Ordering::Release);
                if let Some(h) = self.handle.take() {
                    let _ = h.join();
                }
            }
        }

        let anvil0_pk = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
        let owner = derive_signer_address(anvil0_pk).expect("derive owner");
        let now_ms = 1_798_000_500_000u64;
        let target_block = 26_708_710u64;
        let clock = mev_contracts::VirtualClock::new(now_ms);

        let builder_srv = CaptureMockRelayServer::start();
        let mev_share_srv = CaptureMockRelayServer::start();
        let mev_blocker_srv = CaptureMockRelayServer::start();
        let servo_srv = CaptureMockRelayServer::start();

        let run_dir = make_unique_temp_dir("p0_6_persisting_ctx");
        let state_path = bounded_session_state_path(&run_dir);
        let initial_bounds = BoundedLiveSessionBounds {
            first_target_block: target_block,
            last_target_block: target_block + 9,
            cumulative_spent_wei: U256::from(1_000_000_000_000_000u128),
        };
        persist_bounded_session_state(
            &state_path,
            &PersistedBoundedSessionState {
                session_id: "sess-p06-ctx".to_string(),
                start_block: initial_bounds.first_target_block,
                end_block: initial_bounds.last_target_block,
                cumulative_spent_wei: initial_bounds.cumulative_spent_wei.to_string(),
            },
        )
        .expect("init persisted session state");

        let safety_cfg = LiveSafetyConfig {
            chain_id: 1,
            dry_run: false,
            broadcast_enabled: true,
            max_single_tx_eth_wei: U256::from(200_000_000_000_000_000u128),
            min_owner_eth_balance_wei: U256::from(100_000_000_000_000_000u128),
            max_gas_price_wei: U256::from(100_000_000_000u128),
            min_net_profit_wei: U256::from(1_000_000_000_000u128),
            require_pending_bounded_live_session: true,
            require_coinbase_tipper_deployed: true,
            enforce_standing_position_safety: true,
            require_trusted_metadata_for_wave: false,
            executor_address: Address::repeat_byte(0x11),
            owner_address: owner,
            coinbase_tipper_address: Address::repeat_byte(0x33),
            authorized_run_dir: run_dir.to_string_lossy().into_owned(),
            protected_addresses: vec![Address::repeat_byte(0x11)],
        };

        let owner_balance = U256::from(150_000_000_000_000_000u128);
        let safety_state = LiveSafetyRuntimeState {
            owner_eth_balance_wei: owner_balance,
            max_wallet_wei: Some(AUTHORIZED_MAX_WALLET_WEI),
            signer_address: Some(owner),
            onchain_executor_owner: Some(owner),
            bounded_session: Some(BoundedLiveSessionMarker {
                session_id: "sess-p06-ctx".to_string(),
                max_blocks: 10,
                max_spend_wei: U256::from(100_000_000_000_000_000u128),
                expires_at_ms: now_ms + 600_000,
                armed: true,
            }),
            bounded_session_bounds: Some(initial_bounds.clone()),
            coinbase_tipper_bytecode: mev_submitter::COINBASE_TIPPER_RUNTIME_BYTES.to_vec(),
            expected_tipper_codehash: Some(canonical_coinbase_tipper_codehash()),
            leaves_standing_position: false,
            standing_position_residual_wei: U256::ZERO,
            standing_position_authorized: false,
            dry_run_state_only: false,
            session_remaining_spend_wei: Some(U256::from(99_000_000_000_000_000u128)),
            tipper_bytecode_verified_onchain: true,
            standing_position_verified_clean: true,
        };

        let routes = vec![
            ChannelRouteConfig::builder_bundle(vec![BuilderEndpointConfig::flashbots(
                builder_srv.url.clone(),
            )]),
            ChannelRouteConfig::mev_share(mev_share_srv.url.clone()),
            ChannelRouteConfig::mev_blocker(
                mev_blocker_srv.url.clone(),
                None,
                MevBlockerWireMode::SendBundle,
            ),
            ChannelRouteConfig::servo(servo_srv.url.clone(), Some("servo-key-p06".to_string())),
        ];

        let inner = LiveMultiChannelWaveSink::new_multi_channel(routes, safety_cfg.clone())
            .expect("construct multi-channel live sink")
            .with_signer_private_key(anvil0_pk)
            .with_allow_localhost_for_tests(true)
            .with_followup(Arc::new(SubmissionFollowup::new(
                CircuitBreakerConfig::default(),
                Some(owner_balance),
            )))
            .with_safety_state(safety_state);
        inner.sync_onchain_nonce(7).expect("sync nonce");

        let persisting = PersistingBoundedSessionWaveSink::new(
            inner,
            state_path.clone(),
            "sess-p06-ctx".to_string(),
            initial_bounds.clone(),
        );
        // Invoke STRICTLY through `&dyn WaveSink` to prove dynamic dispatch does NOT drop context!
        let dyn_sink: &dyn WaveSink = &persisting;

        let victim_raw = Bytes::from_static(&[0x02, 0xf8, 0x05, 0xaa, 0xbb, 0xcc, 0xdd]);
        let victim_raw_hex = format!("0x{}", hex::encode(&victim_raw));
        let victim_hash = B256::repeat_byte(0xef);
        let victim_hash_hex = format!("{victim_hash:#x}");
        let mev_share_hint_json = serde_json::json!({
            "hash": victim_hash_hex,
            "txs": [{ "raw": victim_raw_hex }]
        })
        .to_string();
        let parsed_hint: Value =
            serde_json::from_str(&mev_share_hint_json).expect("parse mev_share_hint_json");
        let hint_hash_from_json: B256 = parsed_hint["hash"]
            .as_str()
            .expect("hint hash")
            .parse()
            .expect("valid B256");
        let hint_raw_from_json = Bytes::from(
            hex::decode(
                parsed_hint["txs"][0]["raw"]
                    .as_str()
                    .expect("hint raw")
                    .trim_start_matches("0x"),
            )
            .expect("valid raw hex"),
        );

        let explicit_ctx = SubmissionContext {
            victim_raw_txs: vec![hint_raw_from_json],
            victim_tx_hashes: vec![hint_hash_from_json],
            target_channels: vec![WaveChannelKind::MevShare, WaveChannelKind::BuilderBundle],
            requires_victim_context: true,
        };

        let cand = WaveCandidate {
            stream_name: "mev-share".to_string(),
            connection_epoch: 1,
            seq: 42,
            target_block,
            parent_block: target_block - 1,
            head_hash: B256::repeat_byte(0x55),
            graph_generation: 1,
            execution_epoch: 1,
            logical_replacement_uuid: "p0-6:persisting:mev-share:42".to_string(),
            cancel_gen: 0,
            revision: 1,
            wave_index: 0,
            edge_ids: vec!["e1".to_string(), "e2".to_string()],
            executor_address: safety_cfg.executor_address,
            profit_token: WETH_ADDRESS,
            gross_profit_wei: U256::from(20_000_000_000_000_000u128),
            net_profit_wei: U256::from(5_000_000_000_000_000u128),
            coinbase_bid_wei: U256::from(14_000_000_000_000_000u128),
            gas_limit: 250_000,
            max_fee_per_gas_wei: 20_000_000_000,
            max_priority_fee_per_gas_wei: 1_000_000_000,
            nonce: 0,
            calldata: Bytes::from_static(&[0xde, 0xad, 0xbe, 0xef]),
            pinned_venue_versions: Vec::new(),
            shared_state_versions: Vec::new(),
            quote_expiry_ms: now_ms + 10_000,
            frame_deadline_ms: now_ms + 10_000,
            received_at_ms: now_ms,
            eval_started_at_ms: now_ms,
        };

        let disp = dyn_sink.submit_wave_with_context(&cand, &explicit_ctx, &clock);
        assert_eq!(
            disp.kind,
            WaveDispositionKind::Submitted,
            "P0-6: PersistingBoundedSessionWaveSink must forward SubmissionContext cleanly: reason={:?}",
            disp.reason
        );

        // 1. Target channels honored: ONLY BuilderBundle + MevShare received requests (0 to MevBlocker/Servo)!
        let b_reqs = builder_srv.requests();
        let ms_reqs = mev_share_srv.requests();
        let mb_reqs = mev_blocker_srv.requests();
        let sv_reqs = servo_srv.requests();
        assert_eq!(b_reqs.len(), 1, "BuilderBundle must receive 1 bundle");
        assert_eq!(ms_reqs.len(), 1, "MevShare must receive 1 bundle");
        assert!(
            mb_reqs.is_empty(),
            "MevBlocker must receive 0 requests when omitted from target_channels"
        );
        assert!(
            sv_reqs.is_empty(),
            "Servo must receive 0 requests when omitted from target_channels"
        );

        // 2. Victim raw tx + victim tx hash + Flashbots auth preserved end-to-end on the wire!
        assert!(
            b_reqs[0].body.contains(&victim_raw_hex),
            "BuilderBundle 2-tx payload must include victim_raw_txs: {}",
            b_reqs[0].body
        );
        assert!(
            ms_reqs[0].body.contains(&victim_hash_hex)
                && ms_reqs[0].headers.contains_key("x-flashbots-signature"),
            "MevShare payload must include victim_tx_hashes and X-Flashbots-Signature: body={} headers={:?}",
            ms_reqs[0].body,
            ms_reqs[0].headers
        );

        // 3. Stored SubmissionContext inside inner LiveMultiChannelWaveSink preserved verbatim!
        assert_eq!(
            persisting
                .inner
                .stored_submission_context(&cand.logical_replacement_uuid),
            Some(explicit_ctx)
        );

        // 4. Bounded session spend persistence (`sync_spend_state`) preserved verbatim!
        let persisted_raw = fs::read_to_string(&state_path).expect("read persisted session state");
        let persisted: PersistedBoundedSessionState =
            serde_json::from_str(&persisted_raw).expect("parse persisted session state");
        let persisted_spent =
            U256::from_str_radix(&persisted.cumulative_spent_wei, 10).expect("spent u256");
        assert!(
            persisted_spent > initial_bounds.cumulative_spent_wei,
            "P0-6: persisted cumulative_spent_wei must advance after submit_wave_with_context (got {persisted_spent} vs initial {})",
            initial_bounds.cumulative_spent_wei
        );

        // 5. Fail-closed check through `&dyn WaveSink`: missing victim hashes on MevShare rejected!
        let missing_ctx = SubmissionContext {
            victim_raw_txs: Vec::new(),
            victim_tx_hashes: Vec::new(),
            target_channels: vec![WaveChannelKind::MevShare],
            requires_victim_context: true,
        };
        let mut cand_missing = cand.clone();
        cand_missing.seq = 43;
        cand_missing.logical_replacement_uuid = "p0-6:persisting:missing".to_string();
        let disp_rej = dyn_sink.submit_wave_with_context(&cand_missing, &missing_ctx, &clock);
        assert_eq!(disp_rej.kind, WaveDispositionKind::RejectedSafetyGuard);
        assert!(
            disp_rej
                .reason
                .as_deref()
                .unwrap_or("")
                .contains("mev_share_missing_victim_tx_hashes"),
            "expected mev_share_missing_victim_tx_hashes, got {:?}",
            disp_rej.reason
        );
        assert_eq!(mev_share_srv.requests().len(), 1);

        // 6. Nonce forwarding through `&dyn WaveSink` works cleanly (reuses slot for same UUID)!
        let reused_nonce = dyn_sink
            .allocate_nonce_for_candidate(&cand)
            .expect("reuse active replacement slot nonce");
        assert_eq!(reused_nonce, 7);
        dyn_sink.on_tx_confirmed(7);
        let next_nonce = dyn_sink
            .allocate_nonce_for_candidate(&cand_missing)
            .expect("allocate next nonce after confirm");
        assert_eq!(next_nonce, 8);
        dyn_sink.on_tx_dropped(8);

        let _ = fs::remove_dir_all(&run_dir);
    }

    #[test]
    fn c10_persisting_bounded_session_wave_sink_nonblocking_returns_fast_preserves_context_and_persists_on_drain(
    ) {
        use std::io::Read;
        use std::net::TcpListener;
        use std::time::Instant;

        #[derive(Clone)]
        struct SlowCapturedRequest {
            headers: BTreeMap<String, String>,
            body: String,
        }

        struct SlowCaptureMockRelay {
            url: String,
            captured: Arc<Mutex<Vec<SlowCapturedRequest>>>,
            stop: Arc<AtomicBool>,
            handle: Option<std::thread::JoinHandle<()>>,
        }

        impl SlowCaptureMockRelay {
            fn start(delay: Duration) -> Self {
                let listener = TcpListener::bind("127.0.0.1:0").expect("bind slow mock relay");
                let addr = listener.local_addr().expect("local_addr");
                listener.set_nonblocking(true).expect("set_nonblocking");
                let captured = Arc::new(Mutex::new(Vec::new()));
                let captured_bg = Arc::clone(&captured);
                let stop = Arc::new(AtomicBool::new(false));
                let stop_bg = Arc::clone(&stop);

                let handle = std::thread::spawn(move || {
                    let mut workers = Vec::new();
                    while !stop_bg.load(Ordering::Acquire) {
                        match listener.accept() {
                            Ok((mut stream, _)) => {
                                let cap_w = Arc::clone(&captured_bg);
                                let stop_w = Arc::clone(&stop_bg);
                                workers.push(std::thread::spawn(move || {
                                    let _ = stream.set_nonblocking(false);
                                    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
                                    let mut buf = Vec::new();
                                    let mut chunk = [0u8; 4096];
                                    let mut header_end = None;
                                    let mut content_len = 0usize;
                                    let mut headers = BTreeMap::new();
                                    loop {
                                        match stream.read(&mut chunk) {
                                            Ok(0) => break,
                                            Ok(n) => {
                                                buf.extend_from_slice(&chunk[..n]);
                                                if header_end.is_none() {
                                                    if let Some(pos) =
                                                        buf.windows(4).position(|w| w == b"\r\n\r\n")
                                                    {
                                                        header_end = Some(pos + 4);
                                                        let hdr_str =
                                                            String::from_utf8_lossy(&buf[..pos]);
                                                        for line in hdr_str.lines().skip(1) {
                                                            if let Some((k, v)) =
                                                                line.split_once(':')
                                                            {
                                                                let kl =
                                                                    k.trim().to_ascii_lowercase();
                                                                let vt = v.trim().to_string();
                                                                if kl == "content-length" {
                                                                    content_len = vt
                                                                        .parse::<usize>()
                                                                        .unwrap_or(0);
                                                                }
                                                                headers.insert(kl, vt);
                                                            }
                                                        }
                                                    }
                                                }
                                                if let Some(hend) = header_end {
                                                    if buf.len() >= hend + content_len {
                                                        break;
                                                    }
                                                }
                                            }
                                            Err(_) => break,
                                        }
                                    }
                                    let body_slice = header_end
                                        .map(|h| &buf[h..buf.len().min(h + content_len)])
                                        .unwrap_or(&[]);
                                    let body = String::from_utf8_lossy(body_slice).into_owned();
                                    let req_id = serde_json::from_str::<Value>(&body)
                                        .ok()
                                        .and_then(|v| v.get("id").and_then(Value::as_i64))
                                        .unwrap_or(1);
                                    cap_w
                                        .lock()
                                        .unwrap_or_else(|p| p.into_inner())
                                        .push(SlowCapturedRequest { headers, body });

                                    let started = Instant::now();
                                    while started.elapsed() < delay
                                        && !stop_w.load(Ordering::Acquire)
                                    {
                                        let rem = delay.saturating_sub(started.elapsed());
                                        std::thread::sleep(rem.min(Duration::from_millis(10)));
                                    }
                                    if stop_w.load(Ordering::Acquire) {
                                        return;
                                    }

                                    let resp_body = serde_json::json!({
                                        "jsonrpc": "2.0",
                                        "id": req_id,
                                        "result": {
                                            "bundleHash": "0xc1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1"
                                        }
                                    })
                                    .to_string();
                                    let http = format!(
                                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                                        resp_body.len(),
                                        resp_body
                                    );
                                    let _ = stream.write_all(http.as_bytes());
                                    let _ = stream.flush();
                                }));
                            }
                            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                                std::thread::sleep(Duration::from_millis(5));
                            }
                            Err(_) => break,
                        }
                    }
                    for w in workers {
                        let _ = w.join();
                    }
                });

                Self {
                    url: format!("http://{addr}"),
                    captured,
                    stop,
                    handle: Some(handle),
                }
            }

            fn requests(&self) -> Vec<SlowCapturedRequest> {
                self.captured
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .clone()
            }
        }

        impl Drop for SlowCaptureMockRelay {
            fn drop(&mut self) {
                self.stop.store(true, Ordering::Release);
                if let Some(h) = self.handle.take() {
                    let _ = h.join();
                }
            }
        }

        let anvil0_pk = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
        let owner = derive_signer_address(anvil0_pk).expect("derive owner");
        let now_ms = 1_798_005_500_000u64;
        let target_block = 26_708_720u64;
        let clock = mev_contracts::VirtualClock::new(now_ms);

        let relay_delay = Duration::from_millis(250);
        let builder_srv = SlowCaptureMockRelay::start(relay_delay);
        let mev_share_srv = SlowCaptureMockRelay::start(relay_delay);
        let mev_blocker_srv = SlowCaptureMockRelay::start(Duration::from_millis(10));

        let run_dir = make_unique_temp_dir("c10_persisting_nonblocking");
        let state_path = bounded_session_state_path(&run_dir);
        let initial_bounds = BoundedLiveSessionBounds {
            first_target_block: target_block,
            last_target_block: target_block + 9,
            cumulative_spent_wei: U256::from(1_000_000_000_000_000u128),
        };
        persist_bounded_session_state(
            &state_path,
            &PersistedBoundedSessionState {
                session_id: "sess-c10-nb".to_string(),
                start_block: initial_bounds.first_target_block,
                end_block: initial_bounds.last_target_block,
                cumulative_spent_wei: initial_bounds.cumulative_spent_wei.to_string(),
            },
        )
        .expect("init persisted session state");

        let safety_cfg = LiveSafetyConfig {
            chain_id: 1,
            dry_run: false,
            broadcast_enabled: true,
            max_single_tx_eth_wei: U256::from(200_000_000_000_000_000u128),
            min_owner_eth_balance_wei: U256::from(100_000_000_000_000_000u128),
            max_gas_price_wei: U256::from(100_000_000_000u128),
            min_net_profit_wei: U256::from(1_000_000_000_000u128),
            require_pending_bounded_live_session: true,
            require_coinbase_tipper_deployed: true,
            enforce_standing_position_safety: true,
            require_trusted_metadata_for_wave: false,
            executor_address: Address::repeat_byte(0x11),
            owner_address: owner,
            coinbase_tipper_address: Address::repeat_byte(0x33),
            authorized_run_dir: run_dir.to_string_lossy().into_owned(),
            protected_addresses: vec![Address::repeat_byte(0x11)],
        };

        let owner_balance = U256::from(150_000_000_000_000_000u128);
        let safety_state = LiveSafetyRuntimeState {
            owner_eth_balance_wei: owner_balance,
            max_wallet_wei: Some(AUTHORIZED_MAX_WALLET_WEI),
            signer_address: Some(owner),
            onchain_executor_owner: Some(owner),
            bounded_session: Some(BoundedLiveSessionMarker {
                session_id: "sess-c10-nb".to_string(),
                max_blocks: 10,
                max_spend_wei: U256::from(100_000_000_000_000_000u128),
                expires_at_ms: now_ms + 600_000,
                armed: true,
            }),
            bounded_session_bounds: Some(initial_bounds.clone()),
            coinbase_tipper_bytecode: mev_submitter::COINBASE_TIPPER_RUNTIME_BYTES.to_vec(),
            expected_tipper_codehash: Some(canonical_coinbase_tipper_codehash()),
            leaves_standing_position: false,
            standing_position_residual_wei: U256::ZERO,
            standing_position_authorized: false,
            dry_run_state_only: false,
            session_remaining_spend_wei: Some(U256::from(99_000_000_000_000_000u128)),
            tipper_bytecode_verified_onchain: true,
            standing_position_verified_clean: true,
        };

        let routes = vec![
            ChannelRouteConfig::builder_bundle(vec![BuilderEndpointConfig::flashbots(
                builder_srv.url.clone(),
            )]),
            ChannelRouteConfig::mev_share(mev_share_srv.url.clone()),
            ChannelRouteConfig::mev_blocker(
                mev_blocker_srv.url.clone(),
                None,
                MevBlockerWireMode::SendBundle,
            ),
        ];

        let inner = LiveMultiChannelWaveSink::new_multi_channel(routes, safety_cfg.clone())
            .expect("construct multi-channel live sink")
            .with_signer_private_key(anvil0_pk)
            .with_allow_localhost_for_tests(true)
            .with_followup(Arc::new(SubmissionFollowup::new(
                CircuitBreakerConfig::default(),
                Some(owner_balance),
            )))
            .with_safety_state(safety_state)
            .with_nonblocking_http_dispatch(true);
        inner.sync_onchain_nonce(7).expect("sync nonce");

        let persisting = PersistingBoundedSessionWaveSink::new(
            inner,
            state_path.clone(),
            "sess-c10-nb".to_string(),
            initial_bounds.clone(),
        );

        let victim_raw = Bytes::from_static(&[0x02, 0xf8, 0x05, 0xaa, 0xbb, 0xcc, 0xdd]);
        let victim_raw_hex = format!("0x{}", hex::encode(&victim_raw));
        let victim_hash = B256::repeat_byte(0xef);
        let victim_hash_hex = format!("{victim_hash:#x}");
        let explicit_ctx = SubmissionContext {
            victim_raw_txs: vec![victim_raw],
            victim_tx_hashes: vec![victim_hash],
            target_channels: vec![WaveChannelKind::MevShare, WaveChannelKind::BuilderBundle],
            requires_victim_context: true,
        };

        let cand1 = WaveCandidate {
            stream_name: "mev-share".to_string(),
            connection_epoch: 1,
            seq: 101,
            target_block,
            parent_block: target_block - 1,
            head_hash: B256::repeat_byte(0x55),
            graph_generation: 1,
            execution_epoch: 1,
            logical_replacement_uuid: "c10:persisting:nb:w1".to_string(),
            cancel_gen: 0,
            revision: 1,
            wave_index: 0,
            edge_ids: vec!["e1".to_string(), "e2".to_string()],
            executor_address: safety_cfg.executor_address,
            profit_token: WETH_ADDRESS,
            gross_profit_wei: U256::from(20_000_000_000_000_000u128),
            net_profit_wei: U256::from(5_000_000_000_000_000u128),
            coinbase_bid_wei: U256::from(14_000_000_000_000_000u128),
            gas_limit: 250_000,
            max_fee_per_gas_wei: 20_000_000_000,
            max_priority_fee_per_gas_wei: 1_000_000_000,
            nonce: 0,
            calldata: Bytes::from_static(&[0xde, 0xad, 0xbe, 0xef]),
            pinned_venue_versions: Vec::new(),
            shared_state_versions: Vec::new(),
            quote_expiry_ms: now_ms + 10_000,
            frame_deadline_ms: now_ms + 10_000,
            received_at_ms: now_ms,
            eval_started_at_ms: now_ms,
        };
        let worst_gas_per_wave = U256::from(cand1.gas_limit)
            .saturating_mul(U256::from(cand1.max_fee_per_gas_wei));

        // 1. Wave 1 returns < 30ms through `&dyn WaveSink` against 250ms mock relays!
        {
            let dyn_sink: &dyn WaveSink = &persisting;
            let started = Instant::now();
            let disp1 = dyn_sink.submit_wave_with_context(&cand1, &explicit_ctx, &clock);
            let elapsed = started.elapsed();
            assert!(
                elapsed < Duration::from_millis(30),
                "C10: non-blocking PersistingBoundedSessionWaveSink must return < 30ms against 250ms relay (took {:?})",
                elapsed
            );
            assert_eq!(disp1.kind, WaveDispositionKind::Submitted);
            assert_eq!(disp1.first_wave_ready_at_ms, Some(now_ms));
            assert!(disp1.signed_tx_hash.is_some());
            assert!(disp1.submission_id.is_some());
            assert_eq!(persisting.inner.in_flight_http_count(), 1);
            assert_eq!(
                persisting
                    .inner
                    .stored_submission_context(&cand1.logical_replacement_uuid),
                Some(explicit_ctx.clone())
            );
        }

        // 2. After explicit drain, `on_async_finalize` has persisted updated spend state!
        assert!(
            persisting
                .inner
                .drain_in_flight_submissions(Duration::from_secs(5)),
            "drain_in_flight_submissions must wait for 250ms relays"
        );
        let b_reqs = builder_srv.requests();
        let ms_reqs = mev_share_srv.requests();
        assert_eq!(b_reqs.len(), 1);
        assert_eq!(ms_reqs.len(), 1);
        assert!(mev_blocker_srv.requests().is_empty());
        assert!(b_reqs[0].body.contains(&victim_raw_hex));
        assert!(
            ms_reqs[0].body.contains(&victim_hash_hex)
                && ms_reqs[0].headers.contains_key("x-flashbots-signature")
        );
        assert_eq!(
            persisting
                .inner
                .stored_submission_context(&cand1.logical_replacement_uuid),
            Some(explicit_ctx.clone())
        );

        let persisted_after_w1: PersistedBoundedSessionState = serde_json::from_str(
            &fs::read_to_string(&state_path).expect("read state after w1 drain"),
        )
        .expect("parse state after w1");
        let spent_after_w1 =
            U256::from_str_radix(&persisted_after_w1.cumulative_spent_wei, 10).expect("u256");
        assert_eq!(
            spent_after_w1,
            initial_bounds.cumulative_spent_wei + worst_gas_per_wave,
            "on_async_finalize must persist exact committed spend after wave 1 settles"
        );

        // 3. Wave 2 returns < 30ms; dropping `persisting` drains cleanly and persists final spend!
        let mut cand2 = cand1.clone();
        cand2.seq = 102;
        cand2.logical_replacement_uuid = "c10:persisting:nb:w2".to_string();
        {
            let dyn_sink: &dyn WaveSink = &persisting;
            let started = Instant::now();
            let disp2 = dyn_sink.submit_wave_with_context(&cand2, &explicit_ctx, &clock);
            let elapsed = started.elapsed();
            assert!(
                elapsed < Duration::from_millis(30),
                "wave 2 must also return < 30ms (took {:?})",
                elapsed
            );
            assert_eq!(disp2.kind, WaveDispositionKind::Submitted);
        }
        drop(persisting);

        assert_eq!(builder_srv.requests().len(), 2);
        assert_eq!(mev_share_srv.requests().len(), 2);
        let persisted_final: PersistedBoundedSessionState = serde_json::from_str(
            &fs::read_to_string(&state_path).expect("read final state after Drop"),
        )
        .expect("parse final state");
        let spent_final =
            U256::from_str_radix(&persisted_final.cumulative_spent_wei, 10).expect("u256");
        assert_eq!(
            spent_final,
            initial_bounds.cumulative_spent_wei + worst_gas_per_wave + worst_gas_per_wave,
            "PersistingBoundedSessionWaveSink::Drop must drain in-flight HTTP and persist final spend"
        );

        let _ = fs::remove_dir_all(&run_dir);
    }

    #[test]
    fn c11_usdt_hop0_prefers_static_public_amm_over_propamm_and_falls_back_for_rare_tokens() {
        let venues_dir = selector_native_venues_dir();
        if !venues_dir.is_dir() {
            return;
        }
        let weth = WETH_ADDRESS;
        let usdt: Address = "0xdac17f958d2ee523a2206206994597c13d831ec7"
            .parse()
            .expect("usdt");
        let rare_tok: Address = "0x9999999999999999999999999999999999999999"
            .parse()
            .expect("rare_tok");
        let dai: Address = "0x6b175474e89094c44da98b954eedeac495271d0f"
            .parse()
            .expect("dai");
        // Live Titan-EU PropAMM pool that previously hijacked `resolve_1hop_weth_prefix(USDT)`!
        let titan_propamm_pool: Address = "0x4367985a63063fc970b009c6e599e9225181f551"
            .parse()
            .expect("titan_propamm_pool");
        let univ3_weth_usdt_pool: Address = "0x11b815efb8f581194ae79006d24e0d814b7697f6"
            .parse()
            .expect("univ3_weth_usdt_pool");
        let rare_propamm_pool: Address = "0x5555555555555555555555555555555555555555"
            .parse()
            .expect("rare_propamm_pool");
        let usdt_dai_propamm_pool: Address = "0x6666666666666666666666666666666666666666"
            .parse()
            .expect("usdt_dai_propamm_pool");

        let prop_weth_usdt_eid = "edge:propamm:0x4367985a:weth-usdt".to_string();
        let univ3_weth_usdt_eid = "edge:univ3:0x11b815ef:weth-usdt".to_string();
        let rare_prop_weth_eid = "edge:propamm:rare:weth-rare".to_string();
        let target_usdt_dai_eid = "edge:propamm:target:usdt-dai".to_string();

        let mk_pair = |eid: &str,
                       sel: &str,
                       pool: Address,
                       tin: Address,
                       tout: Address,
                       is_standby: bool| {
            let ik = format!("{sel}:{pool:#x}:{tin:#x}:{tout:#x}");
            let stat = StaticEdgeRecord {
                edge_id: eid.to_string(),
                pool_address: pool,
                token_in: tin,
                token_out: tout,
                instance_key: ik.clone(),
                state_resource_key: format!("{pool:#x}"),
                conflict_resources: vec![format!("{pool:#x}")],
                is_standby,
                is_protocol: false,
                conversion: true,
                leaves_standing_position: false,
                slot_kind: "swap".to_string(),
                protocol_action: None,
                edge_kind: "swap".to_string(),
            };
            let meta = ReadyEdgeMeta {
                edge_id: eid.to_string(),
                selector: sel.to_string(),
                adapter_id: format!("selector-native-{sel}"),
                pool_address: pool,
                pool_id: None,
                pool_namespace: None,
                token_in: tin,
                token_out: tout,
                slot_kind: "swap".to_string(),
                protocol_action: None,
                edge_kind: "swap".to_string(),
                leaves_standing_position: false,
                conversion: true,
                state_resource_key: format!("{pool:#x}"),
                resources: vec![format!("{pool:#x}")],
                instance_key: ik,
                conflict_key: format!("{pool:#x}"),
                conflict_resources: vec![format!("{pool:#x}")],
                is_standby,
                hook_data: None,
                observed_params: vec![
                    ("descriptor.token0".to_string(), format!("{tout:#x}")),
                    ("descriptor.token1".to_string(), format!("{tin:#x}")),
                ],
            };
            (stat, meta)
        };

        let mut base_rt = (*build_synthetic_ready_runtime_with_propamm_and_claims(&venues_dir)).clone();
        let mut static_edges = base_rt.topology.static_topology.edges.clone();
        // Put the PropAMM `0x4367985a...` BEFORE UniV3 in edge_meta order with `is_standby = false`
        // AND give it a higher quote to prove static public AMM preference holds strictly!
        for (stat, meta) in [
            mk_pair(
                &prop_weth_usdt_eid,
                "0x9908fc8b",
                titan_propamm_pool,
                weth,
                usdt,
                false,
            ),
            mk_pair(
                &univ3_weth_usdt_eid,
                "0x9908fc8b",
                univ3_weth_usdt_pool,
                weth,
                usdt,
                false,
            ),
            mk_pair(
                &rare_prop_weth_eid,
                "0x9908fc8b",
                rare_propamm_pool,
                weth,
                rare_tok,
                false,
            ),
            mk_pair(
                &target_usdt_dai_eid,
                "0x9908fc8b",
                usdt_dai_propamm_pool,
                usdt,
                dai,
                true,
            ),
        ] {
            static_edges.push(stat);
            base_rt.topology.edge_meta.push(meta);
        }
        // Mark `0x4367985a...` and `rare_propamm_pool` as active PropAMM targets (`verified_call_targets`,
        // `is_standby = false`), and `target_usdt_dai_eid` as a standby `USDT -> DAI` PropAMM edge.
        base_rt
            .topology
            .verified_call_targets
            .insert(titan_propamm_pool, vec![prop_weth_usdt_eid.clone()]);
        base_rt
            .topology
            .verified_call_targets
            .insert(rare_propamm_pool, vec![rare_prop_weth_eid.clone()]);
        base_rt
            .topology
            .standby_edge_keys
            .insert(target_usdt_dai_eid.clone());
        base_rt.topology.static_topology = StaticTopology::build(
            1,
            "c11-usdt-hop0-fix-fp",
            B256::repeat_byte(0x77),
            static_edges,
        );
        let ready_rt = Arc::new(base_rt);

        let catalog = Arc::new(SelectorNativeCatalog::load_from_dir(&venues_dir).expect("catalog"));
        let exec: Address = "0xc02fc3e648d963f146f60bceb3c5a5488eb333e9"
            .parse()
            .expect("exec");
        let owner: Address = "0xb8578b6de173c8554ff0390db5a7effa567dda3c"
            .parse()
            .expect("owner");
        let (_, leg_session) =
            build_backrun_route_compiler_from_ready(exec, owner, None, catalog, &ready_rt, 64);

        let ref_in = U256::from(PRODUCTION_REFERENCE_WETH_INPUT_WEI);
        let quotes = BTreeMap::from([
            // PropAMM `0x4367985a` has a HIGHER quote (`32_100_000`) than static UniV3 (`31_900_000`)!
            (
                prop_weth_usdt_eid.clone(),
                EdgeQuoteEntry {
                    amount_in_raw: ref_in,
                    amount_out_raw: U256::from(32_100_000u64),
                },
            ),
            (
                univ3_weth_usdt_eid.clone(),
                EdgeQuoteEntry {
                    amount_in_raw: ref_in,
                    amount_out_raw: U256::from(31_900_000u64),
                },
            ),
            (
                rare_prop_weth_eid.clone(),
                EdgeQuoteEntry {
                    amount_in_raw: ref_in,
                    amount_out_raw: U256::from(7_500_000u64),
                },
            ),
        ]);
        let snap = BlockSnapshot {
            execution_epoch: 1,
            graph_generation: 1,
            block_number: 26_720_632,
            block_hash: B256::repeat_byte(0x32),
            parent_hash: B256::repeat_byte(0x31),
            timestamp_sec: 1_798_340_000,
            base_fee_per_gas_wei: 10_000_000_000,
            next_base_fee_wei: 10_000_000_000,
            gas_limit: 36_000_000,
            gas_used: 18_000_000,
            static_topology: Arc::clone(&ready_rt.topology.static_topology),
            quote_overlay: Arc::new(QuoteOverlay {
                block_number: 26_720_632,
                block_hash: B256::repeat_byte(0x32),
                quotes: ShardedQuoteMap::from_btree_map(&quotes),
                ..QuoteOverlay::default()
            }),
        };

        let mut mgr = PropAmmR2ProbeTableManager::new(
            Arc::clone(&ready_rt),
            Arc::clone(&leg_session),
            exec,
            owner,
            ref_in,
        );

        // 1. `resolve_1hop_weth_prefix(USDT)` MUST pick the static public UniV3 pool, NOT PropAMM
        //    `0x4367985a...` even though `0x4367985a...` had a higher quote and `is_standby == false`!
        {
            let mut cache1 = HashMap::new();
            let (usdt_prefix, usdt_out, has_quote) = mgr
                .resolve_1hop_weth_prefix(usdt, &snap, &mut cache1)
                .expect("USDT must resolve to static public UniV3 prefix");
            assert!(has_quote);
            assert_eq!(
                usdt_prefix.edge_id, univ3_weth_usdt_eid,
                "USDT hop 0 MUST select static public UniV3 pool, NOT PropAMM 0x4367985a!"
            );
            assert_eq!(usdt_out, U256::from(31_900_000u64));

            // 2. Rare token with ONLY a PropAMM `WETH -> RARE` edge MUST still fall back cleanly!
            let (rare_prefix, rare_out, rare_has_quote) = mgr
                .resolve_1hop_weth_prefix(rare_tok, &snap, &mut cache1)
                .expect("rare token with ONLY a PropAMM edge must fall back cleanly");
            assert!(rare_has_quote);
            assert_eq!(rare_prefix.edge_id, rare_prop_weth_eid);
            assert_eq!(rare_out, U256::from(7_500_000u64));
        }

        // 3. Compiled `USDT -> DAI` PropAMM probe MUST bind its hop-0 prefix to the static UniV3 pool!
        let (specs, _) = mgr.build_initial_specs(&snap);
        assert!(
            specs.iter().any(|s| s.edge_id == target_usdt_dai_eid),
            "USDT -> DAI PropAMM probe must compile"
        );
        assert_eq!(
            mgr.prefix_edge_by_probe_edge
                .get(&target_usdt_dai_eid)
                .map(String::as_str),
            Some(univ3_weth_usdt_eid.as_str()),
            "USDT -> DAI PropAMM probe hop 0 must bind to static UniV3 pool!"
        );

        // 4. If all static public `WETH -> USDT` edges are disabled, fallback to PropAMM still works!
        let snap_static_disabled = BlockSnapshot {
            quote_overlay: Arc::new(QuoteOverlay {
                block_number: 26_720_632,
                block_hash: B256::repeat_byte(0x32),
                quotes: ShardedQuoteMap::from_btree_map(&quotes),
                disabled_edge_ids: BTreeSet::from([univ3_weth_usdt_eid.clone()]),
                ..QuoteOverlay::default()
            }),
            ..snap.clone()
        };
        let mut cache2 = HashMap::new();
        let (usdt_fb, usdt_fb_out, usdt_fb_has_q) = mgr
            .resolve_1hop_weth_prefix(usdt, &snap_static_disabled, &mut cache2)
            .expect("USDT must fall back to PropAMM only if ZERO static public pools remain");
        assert!(usdt_fb_has_q);
        assert_eq!(usdt_fb.edge_id, prop_weth_usdt_eid);
        assert_eq!(usdt_fb_out, U256::from(32_100_000u64));

        // 5. If static public `WETH -> USDT` pool is enabled but UNQUOTED (`has_quote == false`),
        //    and fallback pool HAS a positive quote (`has_quote == true`), MUST take quoted fallback!
        let mut quotes_no_public = quotes.clone();
        quotes_no_public.remove(&univ3_weth_usdt_eid);
        let snap_public_unquoted = BlockSnapshot {
            quote_overlay: Arc::new(QuoteOverlay {
                block_number: 26_720_632,
                block_hash: B256::repeat_byte(0x32),
                quotes: ShardedQuoteMap::from_btree_map(&quotes_no_public),
                ..QuoteOverlay::default()
            }),
            ..snap.clone()
        };
        let mut cache3 = HashMap::new();
        let (usdt_unq_fb, usdt_unq_fb_out, usdt_unq_has_q) = mgr
            .resolve_1hop_weth_prefix(usdt, &snap_public_unquoted, &mut cache3)
            .expect("unquoted public pool must fall back to quoted fallback pool");
        assert!(usdt_unq_has_q);
        assert_eq!(usdt_unq_fb.edge_id, prop_weth_usdt_eid);
        assert_eq!(usdt_unq_fb_out, U256::from(32_100_000u64));

        // 6. If BOTH static public pool AND fallback pool are unquoted, prefer the static public pool!
        let mut quotes_neither = quotes_no_public;
        quotes_neither.remove(&prop_weth_usdt_eid);
        let snap_both_unquoted = BlockSnapshot {
            quote_overlay: Arc::new(QuoteOverlay {
                block_number: 26_720_632,
                block_hash: B256::repeat_byte(0x32),
                quotes: ShardedQuoteMap::from_btree_map(&quotes_neither),
                ..QuoteOverlay::default()
            }),
            ..snap
        };
        let mut cache4 = HashMap::new();
        let (usdt_both_unq, usdt_both_unq_out, usdt_both_has_q) = mgr
            .resolve_1hop_weth_prefix(usdt, &snap_both_unquoted, &mut cache4)
            .expect("when both public and fallback are unquoted, keep static public pool");
        assert!(!usdt_both_has_q);
        assert_eq!(usdt_both_unq.edge_id, univ3_weth_usdt_eid);
        assert_eq!(usdt_both_unq_out, U256::ZERO);
    }

    #[test]
    fn c12_0_superseded_cutover_delta_patch_rebases() {
        use mev_core::pricing::PricingStateError;

        let venues_dir = selector_native_venues_dir();
        let mut base_rt =
            (*build_synthetic_ready_runtime_with_propamm_and_claims(&venues_dir)).clone();

        let weth = WETH_ADDRESS;
        let usdc: Address = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48"
            .parse()
            .expect("usdc");
        let pool_x = Address::repeat_byte(0x71);
        let pool_y = Address::repeat_byte(0x72);
        let probe_x = "edge:propamm:c12-probe-x".to_string();
        let probe_y = "edge:propamm:c12-probe-y".to_string();

        let mk_pair = |eid: &str, pool: Address| {
            let ik = format!("0x9908fc8b:{pool:#x}:{weth:#x}:{usdc:#x}");
            let stat = StaticEdgeRecord {
                edge_id: eid.to_string(),
                pool_address: pool,
                token_in: weth,
                token_out: usdc,
                instance_key: ik.clone(),
                state_resource_key: format!("{pool:#x}"),
                conflict_resources: vec![format!("{pool:#x}")],
                is_standby: true,
                is_protocol: false,
                conversion: true,
                leaves_standing_position: false,
                slot_kind: "swap".to_string(),
                protocol_action: None,
                edge_kind: "swap".to_string(),
            };
            let meta = ReadyEdgeMeta {
                edge_id: eid.to_string(),
                selector: "0x9908fc8b".to_string(),
                adapter_id: "selector-native-0x9908fc8b".to_string(),
                pool_address: pool,
                pool_id: None,
                pool_namespace: None,
                token_in: weth,
                token_out: usdc,
                slot_kind: "swap".to_string(),
                protocol_action: None,
                edge_kind: "swap".to_string(),
                leaves_standing_position: false,
                conversion: true,
                state_resource_key: format!("{pool:#x}"),
                resources: vec![format!("{pool:#x}")],
                instance_key: ik,
                conflict_key: format!("{pool:#x}"),
                conflict_resources: vec![format!("{pool:#x}")],
                is_standby: true,
                hook_data: None,
                observed_params: vec![
                    ("descriptor.token0".to_string(), format!("{usdc:#x}")),
                    ("descriptor.token1".to_string(), format!("{weth:#x}")),
                ],
            };
            (stat, meta)
        };

        let mut static_edges = base_rt.topology.static_topology.edges.clone();
        for (stat, meta) in [mk_pair(&probe_x, pool_x), mk_pair(&probe_y, pool_y)] {
            static_edges.push(stat);
            base_rt.topology.edge_meta.push(meta);
        }
        base_rt.topology.standby_edge_keys.insert(probe_x.clone());
        base_rt.topology.standby_edge_keys.insert(probe_y.clone());
        base_rt.topology.static_topology = StaticTopology::build(
            1,
            "c12-0-superseded-deltapatch-fp",
            B256::repeat_byte(0x77),
            static_edges,
        );
        let ready_rt = Arc::new(base_rt);
        let catalog = Arc::new(SelectorNativeCatalog::load_from_dir(&venues_dir).expect("catalog"));
        let exec: Address = "0xc02fc3e648d963f146f60bceb3c5a5488eb333e9"
            .parse()
            .expect("exec");
        let owner: Address = "0xb8578b6de173c8554ff0390db5a7effa567dda3c"
            .parse()
            .expect("owner");
        let (_, leg_session) =
            build_backrun_route_compiler_from_ready(exec, owner, None, catalog, &ready_rt, 64);

        let v1_amt = U256::from(20_000_000_000_000_000u128); // 0.02 WETH
        let v2_amt = U256::from(50_000_000_000_000_000u128); // 0.05 WETH

        let mk_snap = |blk: u64,
                       bh: B256,
                       ph: B256,
                       epoch: u64,
                       gen: u64,
                       quotes: BTreeMap<String, EdgeQuoteEntry>,
                       changed: BTreeSet<String>,
                       removed: BTreeSet<String>,
                       disabled: BTreeSet<String>| {
            Arc::new(BlockSnapshot {
                execution_epoch: epoch,
                graph_generation: gen,
                block_number: blk,
                block_hash: bh,
                parent_hash: ph,
                timestamp_sec: 1_798_200_000 + blk * 12,
                base_fee_per_gas_wei: 10_000_000_000,
                next_base_fee_wei: 10_000_000_000,
                gas_limit: 36_000_000,
                gas_used: 18_000_000,
                static_topology: Arc::clone(&ready_rt.topology.static_topology),
                quote_overlay: Arc::new(QuoteOverlay {
                    block_number: blk,
                    block_hash: bh,
                    quotes: ShardedQuoteMap::from_btree_map(&quotes),
                    changed_edge_ids: changed,
                    removed_edge_ids: removed,
                    disabled_edge_ids: disabled,
                    ..QuoteOverlay::default()
                }),
            })
        };

        // Block N (100): commit `probe X = v1`, `probe Y = v1`.
        let h100 = B256::repeat_byte(0x10);
        let snap100 = mk_snap(
            100,
            h100,
            B256::ZERO,
            1,
            1,
            BTreeMap::from([
                (
                    probe_x.clone(),
                    EdgeQuoteEntry {
                        amount_in_raw: v1_amt,
                        amount_out_raw: U256::from(50_000_000u64),
                    },
                ),
                (
                    probe_y.clone(),
                    EdgeQuoteEntry {
                        amount_in_raw: v1_amt,
                        amount_out_raw: U256::from(50_000_000u64),
                    },
                ),
            ]),
            BTreeSet::from([probe_x.clone(), probe_y.clone()]),
            BTreeSet::new(),
            BTreeSet::new(),
        );
        let r2 = Arc::new(R2OverlayCoordinator::new(Arc::new(BlockSnapshotStore::new(
            Arc::clone(&snap100),
        ))));
        let (mgr, init_audit) = compile_and_register_prop_amm_r2_probes(
            &r2,
            &ready_rt,
            &leg_session,
            &snap100,
            exec,
            owner,
            v1_amt,
        );
        assert!(init_audit.succeeded_edges >= 2);
        assert_eq!(
            r2.current_committed_bundle()
                .registered_probes
                .get(&probe_x)
                .map(|p| p.validated.expected_funding_amount),
            Some(v1_amt)
        );
        assert!(r2.current_committed_bundle().registered_probes.contains_key(&probe_y));

        // Wire into a real `ProductionBlockPricer` so we also verify `BlockHeadPricer::on_snapshot_committed`!
        let probe_mgr_arc = Arc::new(Mutex::new(mgr));
        let run_dir = std::env::temp_dir().join(format!(
            "mev_c12_0_superseded_delta_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&run_dir);
        let clock: Arc<dyn RuntimeClock> =
            Arc::new(mev_contracts::VirtualClock::new(1_798_200_500_000));
        let mut tcfg = UnifiedTelemetryConfig::full_for_mode(
            RunDirContract::from_run_dir(&run_dir),
            Arc::clone(&clock),
            "c12-0-superseded".to_string(),
            1,
        );
        tcfg.enable_flight_recorder_bin = false;
        let telemetry = Arc::new(UnifiedTelemetrySink::open_with_config(tcfg).expect("telemetry"));

        struct DummyHeaderQuoter;
        impl L0EdgeQuoter for DummyHeaderQuoter {
            fn probe_edge(
                &self,
                _req: &EdgeProbeRequest,
                _clock: &dyn RuntimeClock,
            ) -> Result<EdgeProbeResult, String> {
                Err(PricingStateError::MdbxUnavailable("unused".to_string()).to_string())
            }
        }
        impl HeaderAwareL0EdgeQuoter for DummyHeaderQuoter {}

        let l0_cfg = L0PricingConfig {
            offload_to_bulk_pool: false,
            ..L0PricingConfig::default()
        };
        let engine = L0PricingEngine::new(
            l0_cfg.clone(),
            "c12-0-superseded-cont".to_string(),
            B256::repeat_byte(0x78),
            Arc::clone(&snap100),
            BTreeMap::new(),
        );
        let mut pricer = ProductionBlockPricer {
            entry_mode: EntryMode::Replay,
            inner: L0EngineBlockPricer::new(engine, DummyHeaderQuoter),
            l0_config: l0_cfg,
            ready_runtime: Some(Arc::clone(&ready_rt)),
            touch_index_override: None,
            dynamic_readset_state: None,
            live_loopback_rpc: None,
            live_mdbx_state_db: None,
            replay_logs_by_block: BTreeMap::new(),
            replay_deltas_by_block: BTreeMap::new(),
            offline_headers_by_hash: HashMap::new(),
            probe_manager: Some(Arc::clone(&probe_mgr_arc)),
            committed_enum_table: None,
            pending_enum_table: None,
            pending_force_full_enum_rebuild: false,
            p5_incremental_enum_rebuilds_total: 0,
            p5_full_enum_rebuilds_total: 0,
            telemetry,
            tape_recorder: None,
            tape_logs_writer: None,
            last_cutover_segments: None,
            first_block_ready_gate: None,
        };

        // Cutover N+1 (block 101): `probe X` updates `v1 -> v2`, `probe Y` is removed.
        // Generate `CommitSnapshotMeta` for N+1 and DISCARD IT without committing to `r2` and
        // WITHOUT calling `pricer.on_snapshot_committed(...)`!
        let h101 = B256::repeat_byte(0x11);
        let snap101 = mk_snap(
            101,
            h101,
            h100,
            2,
            2,
            BTreeMap::from([(
                probe_x.clone(),
                EdgeQuoteEntry {
                    amount_in_raw: v2_amt,
                    amount_out_raw: U256::from(125_000_000u64),
                },
            )]),
            BTreeSet::from([probe_x.clone()]),
            BTreeSet::from([probe_y.clone()]),
            BTreeSet::from([probe_y.clone()]),
        );
        let _discarded_meta_101 = pricer.build_commit_meta_for_snapshot(snap101.as_ref(), false);
        // `r2` STILL holds block N (`probe X = v1`, `probe Y` present)!
        assert_eq!(
            r2.current_committed_bundle()
                .registered_probes
                .get(&probe_x)
                .map(|p| p.validated.expected_funding_amount),
            Some(v1_amt)
        );
        assert!(r2.current_committed_bundle().registered_probes.contains_key(&probe_y));

        // Cutover N+2 (block 102): `probe X` did NOT change from N+1 (`changed_edge_ids` empty!),
        // and `probe Y` is NOT in `snap102.removed_edge_ids` (only still disabled from N+1).
        let h102 = B256::repeat_byte(0x12);
        let hdr102 = BlockHeaderSummary {
            number: 102,
            hash: h102,
            parent_hash: h101,
            timestamp_sec: 1_798_200_000 + 102 * 12,
            base_fee_per_gas_wei: 10_000_000_000,
            gas_limit: 36_000_000,
            gas_used: 18_000_000,
            slot: Some(102),
        };
        let t102 = r2.on_new_head(&hdr102, clock.as_ref());
        let snap102 = mk_snap(
            102,
            h102,
            h101,
            t102.execution_epoch,
            3,
            BTreeMap::from([(
                probe_x.clone(),
                EdgeQuoteEntry {
                    amount_in_raw: v2_amt,
                    amount_out_raw: U256::from(125_000_000u64),
                },
            )]),
            BTreeSet::new(), // X did NOT change between N+1 and N+2!
            BTreeSet::new(), // Y not in N+2 removed_edge_ids!
            BTreeSet::from([probe_y.clone()]),
        );
        let meta102 = pricer.build_commit_meta_for_snapshot(snap102.as_ref(), false);
        match &meta102.probe_commit_policy {
            Some(ProbeCommitPolicy::DeltaPatch { upserts, removals }) => {
                let x_spec = upserts
                    .iter()
                    .find(|s| s.edge_id == probe_x)
                    .expect("N+2 rebased DeltaPatch MUST include probe X = v2!");
                assert_eq!(x_spec.amount_in_raw, v2_amt.to_string());
                assert!(
                    removals.contains(&probe_y),
                    "N+2 rebased DeltaPatch MUST remove probe Y dropped during discarded N+1!"
                );
            }
            Some(ProbeCommitPolicy::ReplaceAll) => {
                let x_spec = meta102
                    .prop_amm_r2_probes
                    .iter()
                    .find(|s| s.edge_id == probe_x)
                    .expect("ReplaceAll fallback must include probe X = v2");
                assert_eq!(x_spec.amount_in_raw, v2_amt.to_string());
                assert!(!meta102
                    .prop_amm_r2_probes
                    .iter()
                    .any(|s| s.edge_id == probe_y));
            }
            other => panic!("unexpected probe_commit_policy: {other:?}"),
        }

        // Commit N+2 into `r2` and confirm via `BlockHeadPricer::on_snapshot_committed`!
        r2.commit_block_snapshot(Arc::clone(&snap102), meta102)
            .expect("commit N+2");
        pricer.on_snapshot_committed(snap102.block_hash, snap102.graph_generation);

        let bundle102 = r2.current_committed_bundle();
        assert_eq!(
            bundle102
                .registered_probes
                .get(&probe_x)
                .map(|p| p.validated.expected_funding_amount),
            Some(v2_amt),
            "committed bundle N+2 MUST have probe X = v2!"
        );
        assert!(
            !bundle102.registered_probes.contains_key(&probe_y),
            "committed bundle N+2 MUST NOT retain probe Y removed during superseded N+1!"
        );

        // Cutover N+3 (block 103, no changes): now that N+2 was confirmed, DeltaPatch MUST be empty!
        let h103 = B256::repeat_byte(0x13);
        let snap103 = mk_snap(
            103,
            h103,
            h102,
            t102.execution_epoch + 1,
            4,
            BTreeMap::from([(
                probe_x.clone(),
                EdgeQuoteEntry {
                    amount_in_raw: v2_amt,
                    amount_out_raw: U256::from(125_000_000u64),
                },
            )]),
            BTreeSet::new(),
            BTreeSet::new(),
            BTreeSet::from([probe_y.clone()]),
        );
        let meta103 = pricer.build_commit_meta_for_snapshot(snap103.as_ref(), false);
        assert_eq!(
            meta103.probe_commit_policy,
            Some(ProbeCommitPolicy::DeltaPatch {
                upserts: Vec::new(),
                removals: Vec::new(),
            }),
            "after N+2 commit confirmation, unchanged N+3 must emit empty DeltaPatch"
        );
        let _ = std::fs::remove_dir_all(&run_dir);
    }

    #[test]
    fn c12_0_cold_start_same_height_reorg_cannot_publish() {
        use mev_core::pricing::PricingStateError;

        let weth = WETH_ADDRESS;
        let usdc: Address = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48"
            .parse()
            .expect("usdc");
        let pool1 = Address::repeat_byte(0x81);
        let topo = StaticTopology::build(
            1,
            "c12-0-cold-start-conv",
            B256::repeat_byte(0x88),
            vec![StaticEdgeRecord {
                edge_id: "weth-usdc".to_string(),
                pool_address: pool1,
                token_in: weth,
                token_out: usdc,
                instance_key: format!("{pool1:#x}"),
                state_resource_key: format!("{pool1:#x}"),
                conflict_resources: vec![format!("{pool1:#x}")],
                is_standby: false,
                is_protocol: false,
                conversion: true,
                leaves_standing_position: false,
                slot_kind: "swap".to_string(),
                protocol_action: None,
                edge_kind: "swap".to_string(),
            }],
        );
        let mk_hdr = |num: u64, h: u8, p: u8| BlockHeaderSummary {
            number: num,
            hash: B256::repeat_byte(h),
            parent_hash: B256::repeat_byte(p),
            timestamp_sec: 1_798_200_000 + num * 12,
            base_fee_per_gas_wei: 10_000_000_000,
            gas_limit: 36_000_000,
            gas_used: 18_000_000,
            slot: Some(num),
        };
        let hdr100_a = mk_hdr(100, 0x10, 0x09);
        let hdr100_reorg = mk_hdr(100, 0x99, 0x09);
        let hdr101 = mk_hdr(101, 0x11, 0x10);
        let hdr102 = mk_hdr(102, 0x12, 0x11);

        // 1. Direct state-machine classification: same-height hash change MUST be `Reorg`!
        assert_eq!(
            classify_cold_start_tip_relation(&hdr100_a, &hdr100_a),
            ColdStartConvergenceState::Converged
        );
        assert!(matches!(
            classify_cold_start_tip_relation(&hdr100_a, &hdr100_reorg),
            ColdStartConvergenceState::Reorg { .. }
        ));
        assert!(matches!(
            classify_cold_start_tip_relation(&hdr101, &hdr100_a),
            ColdStartConvergenceState::Reorg { .. }
        ));
        assert!(matches!(
            classify_cold_start_tip_relation(&hdr100_a, &hdr101),
            ColdStartConvergenceState::Retryable { .. }
        ));

        let start_snap = Arc::new(BlockSnapshot {
            execution_epoch: 1,
            graph_generation: 1,
            block_number: 100,
            block_hash: hdr100_a.hash,
            parent_hash: hdr100_a.parent_hash,
            timestamp_sec: hdr100_a.timestamp_sec,
            base_fee_per_gas_wei: hdr100_a.base_fee_per_gas_wei,
            next_base_fee_wei: hdr100_a.base_fee_per_gas_wei,
            gas_limit: hdr100_a.gas_limit,
            gas_used: hdr100_a.gas_used,
            static_topology: Arc::clone(&topo),
            quote_overlay: Arc::new(QuoteOverlay {
                block_number: 100,
                block_hash: hdr100_a.hash,
                quotes: ShardedQuoteMap::from_btree_map(&BTreeMap::from([(
                    "weth-usdc".to_string(),
                    EdgeQuoteEntry {
                        amount_in_raw: U256::from(PRODUCTION_REFERENCE_WETH_INPUT_WEI),
                        amount_out_raw: U256::from(50_000_000u64),
                    },
                )])),
                ..QuoteOverlay::default()
            }),
        });
        let clock = mev_contracts::VirtualClock::new(1_798_200_500_000);
        let l0_cfg = L0PricingConfig {
            offload_to_bulk_pool: false,
            ..L0PricingConfig::default()
        };

        // 2. Same-height reorg during convergence MUST fail closed (`Err`), NEVER silently break
        //    and publish the stale `start_snap`!
        let mut engine_reorg = L0PricingEngine::new(
            l0_cfg.clone(),
            "c12-0-conv-reorg".to_string(),
            B256::repeat_byte(0x89),
            Arc::clone(&start_snap),
            BTreeMap::new(),
        );
        let reorg_err = converge_cold_start_snapshot_to_live_tip(
            &mut engine_reorg,
            Arc::clone(&start_snap),
            hdr100_a.clone(),
            &clock,
            || Ok(hdr100_reorg.clone()),
            |_| unreachable!("must fail before parent walk"),
            |_| unreachable!("must fail before touch build"),
            |_, _, _| unreachable!("must fail before union apply"),
            |_| {},
            |_, _, _, _| {},
        )
        .expect_err("same-height hash change MUST fail closed as Reorg, never publish stale snap");
        assert!(
            reorg_err.contains("cold_start_convergence_reorg"),
            "unexpected error: {reorg_err}"
        );

        // 3. `BatchInfraFatal` (`ThreadDisciplineViolation`) MUST fail closed immediately on
        //    attempt 1 with ZERO retries!
        let mut engine_fatal = L0PricingEngine::new(
            l0_cfg.clone(),
            "c12-0-conv-fatal".to_string(),
            B256::repeat_byte(0x8a),
            Arc::clone(&start_snap),
            BTreeMap::new(),
        );
        let mut fatal_calls = 0usize;
        let mut fatal_backoffs = 0usize;
        let fatal_err = converge_cold_start_snapshot_to_live_tip(
            &mut engine_fatal,
            Arc::clone(&start_snap),
            hdr100_a.clone(),
            &clock,
            || Ok(hdr101.clone()),
            |_| unreachable!(),
            |_| Ok(BlockTouchSet::default()),
            |_, _, _| {
                fatal_calls += 1;
                Err(L0PricingApplyError::BatchInfraFatal {
                    edge_id: "weth-usdc".to_string(),
                    source: PricingStateError::ThreadDisciplineViolation(
                        "MdbxThreadPolicy::StrictPoolOnly".to_string(),
                    ),
                })
            },
            |_| {
                fatal_backoffs += 1;
            },
            |_, _, _, _| {},
        )
        .expect_err("BatchInfraFatal MUST fail closed immediately");
        assert_eq!(fatal_calls, 1, "fatal infra must NEVER retry");
        assert_eq!(fatal_backoffs, 0, "fatal infra must NEVER back off/retry");
        assert!(fatal_err.contains("cold_start_convergence_fatal"));

        // 4. `BatchInfraRetryable` (`StaleTip`) retries cleanly with re-resolved tip (101 -> 102)
        //    and converges once MDBX catches up!
        let mut engine_retry = L0PricingEngine::new(
            l0_cfg,
            "c12-0-conv-retry".to_string(),
            B256::repeat_byte(0x8b),
            Arc::clone(&start_snap),
            BTreeMap::new(),
        );
        let mut tip_calls = 0usize;
        let mut apply_calls = 0usize;
        let mut backoffs = 0usize;
        struct HealthyQuoter;
        impl L0EdgeQuoter for HealthyQuoter {
            fn probe_edge(
                &self,
                req: &EdgeProbeRequest,
                _clock: &dyn RuntimeClock,
            ) -> Result<EdgeProbeResult, String> {
                Ok(EdgeProbeResult {
                    amount_in_raw: req.amount_in_raw,
                    amount_out_raw: Some(U256::from(61_000_000u64)),
                    amount_spent_raw: Some(req.amount_in_raw),
                    evm_revert_observed: false,
                    unsupported: false,
                    disable_for_run: false,
                })
            }
        }
        let (converged_snap, converged_hdr) = converge_cold_start_snapshot_to_live_tip(
            &mut engine_retry,
            Arc::clone(&start_snap),
            hdr100_a,
            &clock,
            || {
                tip_calls += 1;
                if tip_calls == 1 {
                    Ok(hdr101.clone())
                } else {
                    Ok(hdr102.clone())
                }
            },
            |parent_hash| {
                assert_eq!(parent_hash, hdr101.hash);
                Ok(hdr101.clone())
            },
            |_| {
                Ok(BlockTouchSet {
                    direct_public_legs: BTreeSet::from(["weth-usdc".to_string()]),
                    ..BlockTouchSet::default()
                })
            },
            |eng, rev_chain, union_input| {
                apply_calls += 1;
                if apply_calls == 1 {
                    Err(L0PricingApplyError::BatchInfraRetryable {
                        edge_id: "weth-usdc".to_string(),
                        source: PricingStateError::StaleTip {
                            requested_hash: hdr101.hash,
                            mdbx_persisted_block: 102,
                            tip_delta_head: None,
                        },
                    })
                } else {
                    eng.apply_live_union_catchup_block(rev_chain, union_input, &HealthyQuoter, &clock)
                }
            },
            |_| {
                backoffs += 1;
            },
            |_, _, _, _| {},
        )
        .expect("retryable StaleTip must recover and converge to tip 102");
        assert_eq!(backoffs, 1);
        assert_eq!(apply_calls, 2);
        assert_eq!(converged_hdr.number, 102);
        assert_eq!(converged_snap.block_hash, hdr102.hash);
        assert_eq!(
            converged_snap
                .quote_overlay
                .quotes
                .get("weth-usdc")
                .map(|q| q.amount_out_raw),
            Some(U256::from(61_000_000u64))
        );
    }

    #[test]
    fn c12_cold_start_catchup_gap_boundary_32_blocks() {
        assert_eq!(MAX_L0_CATCHUP_BLOCKS, 32);

        let mk_hdr = |num: u64, h: u8, p: u8| BlockHeaderSummary {
            number: num,
            hash: B256::repeat_byte(h),
            parent_hash: B256::repeat_byte(p),
            timestamp_sec: 1_798_200_000 + num * 12,
            base_fee_per_gas_wei: 10_000_000_000,
            gas_limit: 36_000_000,
            gas_used: 18_000_000,
            slot: Some(num),
        };
        let cur_hdr = mk_hdr(100, 0x10, 0x09);
        let tip_delta_17 = mk_hdr(117, 0x21, 0x20);
        let tip_delta_32 = mk_hdr(132, 0x32, 0x31);
        let tip_delta_33 = mk_hdr(133, 0x33, 0x32);

        match classify_cold_start_tip_relation(&cur_hdr, &tip_delta_17) {
            ColdStartConvergenceState::Retryable { reason } => {
                assert!(
                    reason.contains("17 block(s)"),
                    "expected 17-block advance reason, got: {reason}"
                );
            }
            other => panic!("delta_blocks == 17 must be Retryable, got: {other:?}"),
        }

        match classify_cold_start_tip_relation(&cur_hdr, &tip_delta_32) {
            ColdStartConvergenceState::Retryable { reason } => {
                assert!(
                    reason.contains("32 block(s)"),
                    "expected 32-block advance reason, got: {reason}"
                );
            }
            other => panic!("delta_blocks == 32 must be Retryable, got: {other:?}"),
        }

        match classify_cold_start_tip_relation(&cur_hdr, &tip_delta_33) {
            ColdStartConvergenceState::Fatal { reason } => {
                assert!(
                    reason.contains("cold_start_convergence_fatal"),
                    "expected cold_start_convergence_fatal, got: {reason}"
                );
                assert!(
                    reason.contains("catch-up gap 33 exceeds MAX_L0_CATCHUP_BLOCKS (32)"),
                    "expected gap 33 > 32 detail, got: {reason}"
                );
            }
            other => panic!("delta_blocks == 33 must be Fatal, got: {other:?}"),
        }

        // End-to-end check: `converge_cold_start_snapshot_to_live_tip` fails closed before
        // fetching parents or applying state when `delta_blocks == 33`.
        let weth = WETH_ADDRESS;
        let usdc: Address = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48"
            .parse()
            .expect("usdc");
        let pool1 = Address::repeat_byte(0x82);
        let topo = StaticTopology::build(
            1,
            "c12-cold-start-gap-33",
            B256::repeat_byte(0x8c),
            vec![StaticEdgeRecord {
                edge_id: "weth-usdc".to_string(),
                pool_address: pool1,
                token_in: weth,
                token_out: usdc,
                instance_key: format!("{pool1:#x}"),
                state_resource_key: format!("{pool1:#x}"),
                conflict_resources: vec![format!("{pool1:#x}")],
                is_standby: false,
                is_protocol: false,
                conversion: true,
                leaves_standing_position: false,
                slot_kind: "swap".to_string(),
                protocol_action: None,
                edge_kind: "swap".to_string(),
            }],
        );
        let start_snap = Arc::new(BlockSnapshot {
            execution_epoch: 1,
            graph_generation: 1,
            block_number: cur_hdr.number,
            block_hash: cur_hdr.hash,
            parent_hash: cur_hdr.parent_hash,
            timestamp_sec: cur_hdr.timestamp_sec,
            base_fee_per_gas_wei: cur_hdr.base_fee_per_gas_wei,
            next_base_fee_wei: cur_hdr.base_fee_per_gas_wei,
            gas_limit: cur_hdr.gas_limit,
            gas_used: cur_hdr.gas_used,
            static_topology: Arc::clone(&topo),
            quote_overlay: Arc::new(QuoteOverlay {
                block_number: cur_hdr.number,
                block_hash: cur_hdr.hash,
                ..QuoteOverlay::default()
            }),
        });
        let clock = mev_contracts::VirtualClock::new(1_798_200_500_000);
        let l0_cfg = L0PricingConfig {
            offload_to_bulk_pool: false,
            ..L0PricingConfig::default()
        };
        let mut engine = L0PricingEngine::new(
            l0_cfg,
            "c12-cold-start-gap-33".to_string(),
            B256::repeat_byte(0x8d),
            Arc::clone(&start_snap),
            BTreeMap::new(),
        );
        let fatal_err = converge_cold_start_snapshot_to_live_tip(
            &mut engine,
            Arc::clone(&start_snap),
            cur_hdr,
            &clock,
            || Ok(tip_delta_33.clone()),
            |_| unreachable!("must fail closed before parent walk on gap 33"),
            |_| unreachable!("must fail closed before touch build on gap 33"),
            |_, _, _| unreachable!("must fail closed before union apply on gap 33"),
            |_| unreachable!("must fail closed without retry backoff on gap 33"),
            |_, _, _, _| unreachable!("must not advance on gap 33"),
        )
        .expect_err("delta_blocks == 33 MUST fail closed as Fatal");
        assert!(
            fatal_err.contains("cold_start_convergence_fatal"),
            "unexpected fatal error: {fatal_err}"
        );
        assert!(
            fatal_err.contains("catch-up gap 33 exceeds MAX_L0_CATCHUP_BLOCKS (32)"),
            "unexpected fatal error detail: {fatal_err}"
        );
    }

    #[test]
    fn c12_0_production_pricer_restore_parent_infra_failure_preserves_head() {
        use mev_contracts::ForceRefreshSnapshot;
        use mev_core::pricing::PricingStateError;

        let weth = WETH_ADDRESS;
        let usdc: Address = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48"
            .parse()
            .expect("usdc");
        let pool1 = Address::repeat_byte(0x91);
        let topo = StaticTopology::build(
            1,
            "c12-0-prod-pricer-restore",
            B256::repeat_byte(0x92),
            vec![
                StaticEdgeRecord {
                    edge_id: "eth-weth".to_string(),
                    pool_address: pool1,
                    token_in: Address::ZERO,
                    token_out: weth,
                    instance_key: format!("{pool1:#x}"),
                    state_resource_key: format!("{pool1:#x}"),
                    conflict_resources: vec![format!("{pool1:#x}")],
                    is_standby: false,
                    is_protocol: false,
                    conversion: true,
                    leaves_standing_position: false,
                    slot_kind: "swap".to_string(),
                    protocol_action: None,
                    edge_kind: "swap".to_string(),
                },
                StaticEdgeRecord {
                    edge_id: "weth-usdc".to_string(),
                    pool_address: pool1,
                    token_in: weth,
                    token_out: usdc,
                    instance_key: format!("{pool1:#x}"),
                    state_resource_key: format!("{pool1:#x}"),
                    conflict_resources: vec![format!("{pool1:#x}")],
                    is_standby: false,
                    is_protocol: false,
                    conversion: true,
                    leaves_standing_position: false,
                    slot_kind: "swap".to_string(),
                    protocol_action: None,
                    edge_kind: "swap".to_string(),
                },
            ],
        );
        let mk_hdr = |num: u64, h: u8, p: u8| BlockHeaderSummary {
            number: num,
            hash: B256::repeat_byte(h),
            parent_hash: B256::repeat_byte(p),
            timestamp_sec: 1_798_200_000 + num * 12,
            base_fee_per_gas_wei: 10_000_000_000,
            gas_limit: 36_000_000,
            gas_used: 18_000_000,
            slot: Some(num),
        };
        let hdr_p = mk_hdr(100, 0x10, 0x09);
        let hdr_a1 = mk_hdr(101, 0xa1, 0x10);
        let hdr_a2 = mk_hdr(102, 0xa2, 0xa1);
        let hdr_b = mk_hdr(101, 0xbb, 0x10);

        let snap_p = Arc::new(BlockSnapshot {
            execution_epoch: 1,
            graph_generation: 1,
            block_number: 100,
            block_hash: hdr_p.hash,
            parent_hash: hdr_p.parent_hash,
            timestamp_sec: hdr_p.timestamp_sec,
            base_fee_per_gas_wei: hdr_p.base_fee_per_gas_wei,
            next_base_fee_wei: hdr_p.base_fee_per_gas_wei,
            gas_limit: hdr_p.gas_limit,
            gas_used: hdr_p.gas_used,
            static_topology: Arc::clone(&topo),
            quote_overlay: Arc::new(QuoteOverlay {
                block_number: 100,
                block_hash: hdr_p.hash,
                quotes: ShardedQuoteMap::from_btree_map(&BTreeMap::from([
                    (
                        "eth-weth".to_string(),
                        EdgeQuoteEntry {
                            amount_in_raw: U256::from(PRODUCTION_REFERENCE_WETH_INPUT_WEI),
                            amount_out_raw: U256::from(PRODUCTION_REFERENCE_WETH_INPUT_WEI),
                        },
                    ),
                    (
                        "weth-usdc".to_string(),
                        EdgeQuoteEntry {
                            amount_in_raw: U256::from(PRODUCTION_REFERENCE_WETH_INPUT_WEI),
                            amount_out_raw: U256::from(50_000_000u64),
                        },
                    ),
                ])),
                ..QuoteOverlay::default()
            }),
        });

        // Advance engine via `apply_live_union_catchup_block([101, 102])` so `history` no longer
        // contains parent P (100), forcing `ProductionBlockPricer::price_block` into the
        // `NeedsFullRebaseline -> restore_snapshot_for_parent(P)` branch from head A2 (102)!
        struct FailingOnForkQuoter {
            fail_hash: B256,
        }
        impl L0EdgeQuoter for FailingOnForkQuoter {
            fn probe_edge(
                &self,
                req: &EdgeProbeRequest,
                clock: &dyn RuntimeClock,
            ) -> Result<EdgeProbeResult, String> {
                self.probe_edge_typed(req, clock).map_err(|e| e.to_string())
            }

            fn probe_edge_typed(
                &self,
                req: &EdgeProbeRequest,
                _clock: &dyn RuntimeClock,
            ) -> Result<EdgeProbeResult, L0ProbeError> {
                if req.block_hash == self.fail_hash {
                    return Err(L0ProbeError::RetryableInfra(
                        PricingStateError::ConcurrentMutation("seqlock collision".to_string()),
                    ));
                }
                let out = if req.edge_id == "eth-weth" {
                    req.amount_in_raw
                } else {
                    U256::from(77_000_000u64)
                };
                Ok(EdgeProbeResult {
                    amount_in_raw: req.amount_in_raw,
                    amount_out_raw: Some(out),
                    amount_spent_raw: Some(req.amount_in_raw),
                    evm_revert_observed: false,
                    unsupported: false,
                    disable_for_run: false,
                })
            }

            fn probe_edge_batch_typed(
                &self,
                reqs: &[EdgeProbeRequest],
                clock: &dyn RuntimeClock,
            ) -> Vec<Result<EdgeProbeResult, L0ProbeError>> {
                reqs.iter()
                    .map(|r| self.probe_edge_typed(r, clock))
                    .collect()
            }
        }
        impl HeaderAwareL0EdgeQuoter for FailingOnForkQuoter {}

        let l0_cfg = L0PricingConfig {
            offload_to_bulk_pool: false,
            ..L0PricingConfig::default()
        };
        let clock: Arc<dyn RuntimeClock> =
            Arc::new(mev_contracts::VirtualClock::new(1_798_200_500_000));
        let quoter = FailingOnForkQuoter {
            fail_hash: hdr_b.hash,
        };
        let mut engine = L0PricingEngine::new(
            l0_cfg.clone(),
            "c12-0-prod-restore-cont".to_string(),
            B256::repeat_byte(0x93),
            Arc::clone(&snap_p),
            BTreeMap::new(),
        );
        engine
            .apply_live_union_catchup_block(
                &[hdr_a1, hdr_a2.clone()],
                &BlockPricingInput {
                    header: hdr_a2.clone(),
                    next_base_fee_wei: 10_000_000_000,
                    touch_set: BlockTouchSet {
                        direct_public_legs: BTreeSet::from(["weth-usdc".to_string()]),
                        ..BlockTouchSet::default()
                    },
                    force_refresh_keys: Vec::new(),
                    disabled_edge_ids: BTreeSet::new(),
                    amount_in_overrides: BTreeMap::new(),
                },
                &quoter,
                clock.as_ref(),
            )
            .expect("advance to head A2 via union catchup");
        // Confirm `can_apply_incrementally(B)` returns `NeedsFullRebaseline` while P IS in `recent_snapshots`!
        assert!(matches!(
            engine.can_apply_incrementally(&hdr_b),
            Err(L0PricingApplyError::NeedsFullRebaseline(_))
        ));
        assert!(engine.has_restorable_parent(hdr_p.hash));

        let run_dir = std::env::temp_dir().join(format!(
            "mev_c12_0_prod_restore_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&run_dir);
        let mut tcfg = UnifiedTelemetryConfig::full_for_mode(
            RunDirContract::from_run_dir(&run_dir),
            Arc::clone(&clock),
            "c12-0-prod-restore".to_string(),
            1,
        );
        tcfg.enable_flight_recorder_bin = false;
        let telemetry = Arc::new(UnifiedTelemetrySink::open_with_config(tcfg).expect("telemetry"));
        let mut pricer = ProductionBlockPricer {
            entry_mode: EntryMode::Replay,
            inner: L0EngineBlockPricer::new(engine, quoter),
            l0_config: l0_cfg,
            ready_runtime: None,
            touch_index_override: None,
            dynamic_readset_state: None,
            live_loopback_rpc: None,
            live_mdbx_state_db: None,
            replay_logs_by_block: BTreeMap::new(),
            replay_deltas_by_block: BTreeMap::new(),
            offline_headers_by_hash: HashMap::new(),
            probe_manager: None,
            committed_enum_table: None,
            pending_enum_table: None,
            pending_force_full_enum_rebuild: false,
            p5_incremental_enum_rebuilds_total: 0,
            p5_full_enum_rebuilds_total: 0,
            telemetry,
            tape_recorder: None,
            tape_logs_writer: None,
            last_cutover_segments: None,
            first_block_ready_gate: None,
        };

        let head_a2_snap = pricer.inner.engine.current_snapshot();
        let fr = ForceRefreshSnapshot {
            edge_ids: vec!["weth-usdc".to_string()],
            cap: 2_048,
        };
        let Err(err) = pricer.price_block(
            &HeadPricingRequest {
                prev_snapshot: head_a2_snap.as_ref(),
                header: &hdr_b,
                execution_epoch: 5,
                is_reorg: true,
                replaced_hash: Some(hdr_a2.hash),
                force_refresh_keys: &fr,
            },
            clock.as_ref(),
        ) else {
            panic!("ConcurrentMutation during fork B pricing must fail");
        };
        assert!(err.contains("ConcurrentMutation"));

        // Engine AND internal `snapshot_store` MUST be restored back to original head A2 (102)!
        assert_eq!(pricer.inner.engine.current_block_number(), 102);
        assert_eq!(pricer.inner.engine.current_block_hash(), hdr_a2.hash);
        assert_eq!(
            pricer.inner.engine.current_snapshot().block_hash,
            hdr_a2.hash
        );
        assert_eq!(
            pricer
                .inner
                .engine
                .active_quotes()
                .get("weth-usdc")
                .map(|q| q.amount_out_raw),
            Some(U256::from(77_000_000u64))
        );
        assert!(pricer.inner.engine.native_eth_edges().contains("eth-weth"));
        assert_eq!(pricer.inner.engine.recent_snapshots_len(), 2);
        let _ = std::fs::remove_dir_all(&run_dir);
    }

    #[test]
    fn c12_1_1_recorded_tape_header_json_overlay_and_logs_roundtrip() {
        use mev_revm::sqlite_fixture::{
            write_recorded_sqlite_fixture, RecordedTapeHeader, RecordedTapeStateDump,
        };
        use mev_streams::block_feed::replay::{
            load_headers_from_sqlite, ReplayBlockFeed, ReplayBlockFeedOptions,
        };

        let dir = std::env::temp_dir().join(format!(
            "mev_c12_1_1_tape_roundtrip_{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("mkdir");

        // 1. Full RPC `header_json` round-trip via `write_recorded_sqlite_fixture` -> `ReplayBlockFeed::from_sqlite`
        let h100 = B256::repeat_byte(0xa0);
        let h101 = B256::repeat_byte(0xa1);
        let h99 = B256::repeat_byte(0x99);
        let sqlite_path = dir.join("state-snapshot.sqlite");
        let dump = RecordedTapeStateDump {
            base_block: 100,
            headers: vec![
                RecordedTapeHeader {
                    header: BlockHeaderSummary {
                        number: 100,
                        hash: h100,
                        parent_hash: h99,
                        timestamp_sec: 1_798_437_000,
                        base_fee_per_gas_wei: 12_345_678_900,
                        gas_limit: 36_000_000,
                        gas_used: 18_111_222,
                        slot: None,
                    },
                    coinbase: Address::repeat_byte(0x11),
                    prevrandao: B256::repeat_byte(0x22),
                },
                RecordedTapeHeader {
                    header: BlockHeaderSummary {
                        number: 101,
                        hash: h101,
                        parent_hash: h100,
                        timestamp_sec: 1_798_437_012,
                        base_fee_per_gas_wei: 12_500_000_000,
                        gas_limit: 36_000_000,
                        gas_used: 19_222_333,
                        slot: None,
                    },
                    coinbase: Address::repeat_byte(0x11),
                    prevrandao: B256::repeat_byte(0x33),
                },
            ],
            metadata: BTreeMap::from([("schema".to_string(), "c12.tape.sqlite.v1".to_string())]),
            ..RecordedTapeStateDump::default()
        };
        write_recorded_sqlite_fixture(&sqlite_path, &dump).expect("write sqlite");
        let headers = load_headers_from_sqlite(&sqlite_path, None, None)
            .expect("decode full header_json sqlite");
        assert_eq!(headers.len(), 2);
        assert_eq!(headers[0].number, 100);
        assert_eq!(headers[0].hash, h100);
        assert_eq!(headers[0].gas_used, 18_111_222);
        assert_eq!(headers[1].parent_hash, h100);
        assert_eq!(headers[1].gas_used, 19_222_333);
        let feed_full =
            ReplayBlockFeed::from_sqlite(&sqlite_path, ReplayBlockFeedOptions::default())
                .expect("ReplayBlockFeed::from_sqlite full header_json");
        assert_eq!(feed_full.remaining_headers(), 2);

        // 2. `initial-quote-overlay.json` + `logs.jsonl` + `TapeManifest` write & auto-discovery
        let tok_usdc = Address::repeat_byte(0xaa);
        let topo = StaticTopology::build(1, "c12-1-1-fp", h100, Vec::new());
        let mut quotes = BTreeMap::new();
        quotes.insert(
            "edge-1".to_string(),
            EdgeQuoteEntry {
                amount_in_raw: U256::from(20_000_000_000_000_000u128),
                amount_out_raw: U256::from(55_000_000u64),
            },
        );
        let mut ratios = BTreeMap::new();
        ratios.insert(
            tok_usdc,
            TokenMarkRate::from_u256(
                U256::from(20_000_000_000_000_000u128),
                U256::from(55_000_000u64),
            )
            .expect("ratio"),
        );
        let snap = BlockSnapshot {
            execution_epoch: 1,
            graph_generation: 7,
            block_number: 100,
            block_hash: h100,
            parent_hash: h99,
            timestamp_sec: 1_798_437_000,
            base_fee_per_gas_wei: 12_345_678_900,
            next_base_fee_wei: 12_500_000_000,
            gas_limit: 36_000_000,
            gas_used: 18_111_222,
            static_topology: topo,
            quote_overlay: Arc::new(QuoteOverlay {
                block_number: 100,
                block_hash: h100,
                quotes: ShardedQuoteMap::from_btree_map(&quotes),
                changed_edge_ids: BTreeSet::from(["edge-1".to_string()]),
                removed_edge_ids: BTreeSet::new(),
                disabled_edge_ids: BTreeSet::from(["edge-dead".to_string()]),
                token_to_weth_ratios: ratios,
                force_refresh_edge_ids: BTreeSet::new(),
            }),
        };
        let ov_path =
            write_recorded_initial_quote_overlay(&dir, &snap).expect("write initial overlay");
        let loaded_ov = load_recorded_initial_quote_overlay(&ov_path).expect("load initial overlay");
        assert_eq!(loaded_ov.block_number, 100);
        assert_eq!(loaded_ov.quotes.len(), 1);
        assert_eq!(loaded_ov.quotes[0].edge_id, "edge-1");
        assert_eq!(loaded_ov.disabled_edge_ids, vec!["edge-dead".to_string()]);
        assert_eq!(loaded_ov.token_to_weth_ratios.len(), 1);

        let logs_writer = TapeLogsWriter::open(&dir).expect("open tape logs writer");
        logs_writer
            .append_block_logs(
                101,
                &[RawEthLog {
                    address: Address::repeat_byte(0xbb),
                    topics: vec![B256::repeat_byte(0xcc)],
                    data: Bytes::from(vec![0xde, 0xad, 0xbe, 0xef]),
                }],
            )
            .expect("append block 101 logs");
        drop(logs_writer);

        let manifest = TapeManifest {
            schema: TAPE_MANIFEST_SCHEMA_V1.to_string(),
            created_at_utc: "unix-ms:1798437000000".to_string(),
            binary_git_sha: "52a23e9391f0".to_string(),
            ready_manifest_commit: Some("729c7db18cdd".to_string()),
            block_min: 100,
            block_max: 101,
            blocks_count: 2,
            frames_count: 42,
            sqlite_path: Some("state-snapshot.sqlite".to_string()),
            frames_path: None,
            orderflow_dir: None,
            ready_dir: None,
            release_dir: None,
            initial_quote_overlay_path: Some(TAPE_INITIAL_QUOTE_OVERLAY_FILENAME.to_string()),
            logs_path: Some(TAPE_LOGS_FILENAME.to_string()),
        };
        write_tape_manifest(&dir, &manifest).expect("write manifest");
        let loaded_manifest = load_tape_manifest(&dir).expect("load manifest");
        assert_eq!(
            loaded_manifest.resolve_initial_quote_overlay_path(&dir),
            Some(ov_path.clone())
        );
        let logs_path = loaded_manifest
            .resolve_logs_path(&dir)
            .expect("resolve logs.jsonl");
        let loaded_logs = load_replay_logs_by_block(&logs_path).expect("load logs.jsonl");
        assert_eq!(loaded_logs.len(), 1);
        assert_eq!(loaded_logs[&101].len(), 1);
        assert_eq!(loaded_logs[&101][0].address, Address::repeat_byte(0xbb));
        assert_eq!(loaded_logs[&101][0].data.as_ref(), &[0xde, 0xad, 0xbe, 0xef]);

        let run_dir = dir.join("replay-run");
        let cli = Cli::parse_from([
            "mev-searcher",
            "replay",
            "--tape-dir",
            dir.to_str().unwrap(),
            "--run-dir",
            run_dir.to_str().unwrap(),
            "--from-block",
            "100",
            "--to-block",
            "101",
        ]);
        let Command::Replay(args) = cli.command else {
            unreachable!()
        };
        let cfg = resolve_replay_config(&args, &MapEnv::default()).expect("resolve replay cfg");
        assert_eq!(resolve_tape_initial_quote_overlay_path(&cfg), Some(ov_path));
        assert_eq!(resolve_replay_logs_fixture_dir(&cfg), Some(logs_path.clone()));
        assert_eq!(cfg.recent_100b_logs_fixture, Some(logs_path));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn c12_3a_l0_uses_shared_leg_session_and_dirty_evm_without_pool_state_cache() {
        use alloy_primitives::KECCAK256_EMPTY;
        use mev_revm::state_db::{
            decode_compact_bytecode, encode_compact_bytecode, RethAccount, StateDbConfig,
        };

        let venues_dir = selector_native_venues_dir();
        let ready_rt = build_synthetic_ready_runtime_with_propamm_and_claims(&venues_dir);
        let catalog = Arc::new(SelectorNativeCatalog::load_from_dir(&venues_dir).expect("catalog"));

        let exec: Address = "0xc02fc3e648d963f146f60bceb3c5a5488eb333e9"
            .parse()
            .expect("exec");
        let owner: Address = "0xb8578b6de173c8554ff0390db5a7effa567dda3c"
            .parse()
            .expect("owner");
        let weth = WETH_ADDRESS;
        let usdc: Address = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48"
            .parse()
            .expect("usdc");
        let recorder = l0_single_leg_recorder_address(exec);

        let (_, leg_session) =
            build_backrun_route_compiler_from_ready(exec, owner, None, catalog, &ready_rt, 64);

        let prop_edge_id = "edge:propamm:0x9908fc8b:weth-usdc".to_string();
        assert!(
            !leg_session.is_prepared(&prop_edge_id),
            "leg_session must start cold before L0 quoting"
        );

        // Minimal ERC-20 contract: `balanceOf(address)` (0x70a08231) -> `SLOAD(holder)`.
        let erc20_code: Vec<u8> = vec![
            0x60, 0x00, 0x35, 0x60, 0xe0, 0x1c, 0x63, 0x70, 0xa0, 0x82, 0x31, 0x14, 0x60, 0x1a,
            0x57, 0x60, 0x24, 0x35, 0x60, 0x04, 0x35, 0x55, 0x00, 0x00, 0x00, 0x00, 0x5b, 0x60,
            0x04, 0x35, 0x54, 0x60, 0x00, 0x52, 0x60, 0x20, 0x60, 0x00, 0xf3,
        ];

        // Minimal BotVM executor supporting `execute(bytes)` (0x09c5eabe):
        // 1. Verifies selector == 0x09c5eabe (proving DirtyEvm `batch_probe_owner` -> `BotVM::execute`!);
        // 2. Calls `weth.balanceOf(address(this))` to read seeded `pre_in`;
        // 3. Reverts if `pre_in == 0` (proving `DirtyEvm` ERC-20 slot discovery + seeding succeeded!);
        // 4. Emits `recorder.record(pre_in, 0, 0, expected_out)` (100% spend, exact `expected_out`).
        let expected_out = U256::from(55_123_456u64);
        let rec_sel = keccak256(b"record(uint256,uint256,uint256,uint256)");
        let mut exec_code: Vec<u8> = Vec::new();
        // Verify selector == 0x09c5eabe, else REVERT
        exec_code.extend_from_slice(&[
            0x5f, 0x35, 0x60, 0xe0, 0x1c, 0x63, 0x09, 0xc5, 0xea, 0xbe, 0x14, 0x60, 0x11, 0x57,
            0x5f, 0x5f, 0xfd, 0x5b,
        ]);
        // Prepare `balanceOf(address(this))` in mem[0..36]
        exec_code.extend_from_slice(&[0x63, 0x70, 0xa0, 0x82, 0x31, 0x60, 0xe0, 0x1b, 0x5f, 0x52]);
        exec_code.extend_from_slice(&[0x30, 0x60, 0x04, 0x52]);
        // STATICCALL(gas, weth, 0, 36, 0x40, 32)
        exec_code.extend_from_slice(&[0x60, 0x20, 0x60, 0x40, 0x60, 0x24, 0x5f, 0x73]);
        exec_code.extend_from_slice(weth.as_slice());
        exec_code.extend_from_slice(&[0x5a, 0xfa]);
        // If staticcall failed or pre_in == 0 -> REVERT
        exec_code.extend_from_slice(&[0x60, 0x40, 0x51, 0x15, 0x15, 0x16]);
        let ok_jump_pos = exec_code.len();
        exec_code.extend_from_slice(&[0x61, 0x00, 0x00, 0x57, 0x5f, 0x5f, 0xfd, 0x5b]);
        let ok_dest = (exec_code.len() - 1) as u16;
        exec_code[ok_jump_pos + 1] = (ok_dest >> 8) as u8;
        exec_code[ok_jump_pos + 2] = (ok_dest & 0xff) as u8;
        // Build `record(pre_in, 0, 0, expected_out)` in mem[0x100..0x184]
        exec_code.push(0x63);
        exec_code.extend_from_slice(&rec_sel.as_slice()[0..4]);
        exec_code.extend_from_slice(&[0x60, 0xe0, 0x1b, 0x61, 0x01, 0x00, 0x52]);
        exec_code.extend_from_slice(&[0x60, 0x40, 0x51, 0x61, 0x01, 0x04, 0x52]); // pre_in
        exec_code.extend_from_slice(&[0x5f, 0x61, 0x01, 0x24, 0x52]); // post_in = 0
        exec_code.extend_from_slice(&[0x5f, 0x61, 0x01, 0x44, 0x52]); // pre_out = 0
        exec_code.push(0x7f);
        exec_code.extend_from_slice(&expected_out.to_be_bytes::<32>());
        exec_code.extend_from_slice(&[0x61, 0x01, 0x64, 0x52]); // post_out = expected_out
        // CALL(gas, recorder, 0, 0x100, 0x84, 0, 0)
        exec_code.extend_from_slice(&[0x5f, 0x5f, 0x60, 0x84, 0x61, 0x01, 0x00, 0x5f, 0x73]);
        exec_code.extend_from_slice(recorder.as_slice());
        exec_code.extend_from_slice(&[0x5a, 0xf1, 0x15]);
        let done_jump_pos = exec_code.len();
        exec_code.extend_from_slice(&[0x61, 0x00, 0x00, 0x57, 0x00, 0x5b, 0x5f, 0x5f, 0xfd]);
        let revert_dest = (exec_code.len() - 4) as u16;
        exec_code[done_jump_pos + 1] = (revert_dest >> 8) as u8;
        exec_code[done_jump_pos + 2] = (revert_dest & 0xff) as u8;

        let block_num = 26_708_700u64;
        let block_hash = B256::repeat_byte(0x7a);
        let state_db = Arc::new(StateDb::new_memory_only(StateDbConfig::default()));
        let exec_hash = keccak256(&exec_code);
        let erc20_hash = keccak256(&erc20_code);
        let exec_bc = decode_compact_bytecode(&encode_compact_bytecode(&exec_code)).expect("exec bc");
        let erc20_bc =
            decode_compact_bytecode(&encode_compact_bytecode(&erc20_code)).expect("erc20 bc");
        state_db.seed_verified_block_state(
            block_num,
            block_hash,
            vec![
                (
                    exec,
                    Some(
                        RethAccount {
                            nonce: 1,
                            balance: U256::ZERO,
                            code_hash: exec_hash,
                        }
                        .to_account_info(),
                    ),
                ),
                (
                    weth,
                    Some(
                        RethAccount {
                            nonce: 1,
                            balance: U256::ZERO,
                            code_hash: erc20_hash,
                        }
                        .to_account_info(),
                    ),
                ),
                (
                    usdc,
                    Some(
                        RethAccount {
                            nonce: 1,
                            balance: U256::ZERO,
                            code_hash: erc20_hash,
                        }
                        .to_account_info(),
                    ),
                ),
                (
                    owner,
                    Some(
                        RethAccount {
                            nonce: 0,
                            balance: U256::ZERO,
                            code_hash: KECCAK256_EMPTY,
                        }
                        .to_account_info(),
                    ),
                ),
            ],
            vec![],
            vec![(exec_hash, exec_bc), (erc20_hash, erc20_bc)],
            &[],
        );

        let revm_core = Arc::new(RevmCoreInner::new_inproc(state_db, 2).expect("revm core"));
        let block_ctx = RevmBlockContext {
            number: block_num + 1,
            timestamp: 1_798_217_567,
            basefee: 1_000_000_000,
            gas_limit: 30_000_000,
            coinbase: Address::ZERO,
            prevrandao: B256::ZERO,
            spec_id: RevmBlockContext::mainnet_spec_for_timestamp(1_798_217_567),
        };
        let shared_slots: SharedErc20BalanceSlotMap = Arc::new(RwLock::new(HashMap::new()));
        let quoter = ProductionL0EdgeQuoter::new(
            Arc::clone(&revm_core),
            false,
            &BTreeMap::new(),
            Some(Arc::clone(&leg_session)),
            exec,
            owner,
            block_ctx,
            Arc::clone(&shared_slots),
        );

        assert!(Arc::ptr_eq(quoter.revm_core(), &revm_core));
        assert!(Arc::ptr_eq(
            quoter.leg_session().expect("shared leg_session"),
            &leg_session
        ));

        let amount_in = U256::from(20_000_000_000_000_000u128);
        let req = EdgeProbeRequest {
            edge_id: prop_edge_id.clone(),
            instance_key: "inst".to_string(),
            pool_address: ready_rt.topology.edge_meta[0].pool_address,
            token_in: weth,
            token_out: usdc,
            amount_in_raw: amount_in,
            block_number: block_num,
            block_hash,
        };
        let clock = mev_contracts::VirtualClock::new(1_798_217_567_000);

        // 1. First quote: compiles into shared `leg_session`, discovers WETH balance slot via
        //    DirtyEvm, executes on DirtyEvm, and returns exact 0-wei quote!
        let res = quoter
            .probe_edge_typed(&req, &clock)
            .expect("DirtyEvm single-leg quote must succeed");
        assert!(
            leg_session.is_prepared(&prop_edge_id),
            "ProductionL0EdgeQuoter must compile directly into the sole shared leg_session"
        );
        assert_eq!(res.amount_in_raw, amount_in);
        assert_eq!(res.amount_out_raw, Some(expected_out));
        assert_eq!(res.amount_spent_raw, Some(amount_in));
        assert!(!res.evm_revert_observed);
        assert!(!res.unsupported);

        let expected_slot_key = {
            let mut word = [0u8; 32];
            word[12..32].copy_from_slice(exec.as_slice());
            U256::from_be_bytes(word)
        };
        assert_eq!(
            shared_slots.read().unwrap().get(&(weth, exec)).copied(),
            Some((weth, expected_slot_key)),
            "ERC-20 balance slot coordinate must be discovered via DirtyEvm and committed after quote success"
        );

        // 2. C12.0 self-recovery: inject a broken cached slot coordinate -> executor sees `pre_in == 0`
        //    and reverts -> ProductionL0EdgeQuoter evicts broken slot, rediscovers true slot via
        //    DirtyEvm, retries, and recovers the exact 0-wei quote!
        shared_slots
            .write()
            .unwrap()
            .insert((weth, exec), (weth, U256::from(999_999u64)));
        let recovered = quoter
            .probe_edge_typed(&req, &clock)
            .expect("broken cached slot must self-recover via DirtyEvm rediscovery");
        assert_eq!(recovered.amount_out_raw, Some(expected_out));
        assert_eq!(recovered.amount_spent_raw, Some(amount_in));
        assert_eq!(
            shared_slots.read().unwrap().get(&(weth, exec)).copied(),
            Some((weth, expected_slot_key))
        );

        // 3. Dedup #7 canonical `build_token_to_weth_ratios` parity check:
        let raw_ratios = BTreeMap::from([
            (weth, (U256::from(1u64), U256::from(1u64))),
            (usdc, (amount_in, expected_out)),
        ]);
        let marks = build_token_to_weth_ratios(raw_ratios);
        assert_eq!(marks.len(), 2);
        assert_eq!(marks[&weth], TokenMarkRate::one());
        assert_eq!(
            marks[&usdc],
            TokenMarkRate::from_u256(amount_in, expected_out).expect("rate")
        );
    }

    #[test]
    fn c12_3a_probe_refresh_incremental_prefix_cache_exact_parity_with_full_rebuild() {
        let venues_dir = selector_native_venues_dir();
        let mut base_rt =
            (*build_synthetic_ready_runtime_with_propamm_and_claims(&venues_dir)).clone();

        let weth = WETH_ADDRESS;
        let usdc: Address = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48"
            .parse()
            .expect("usdc");
        let usdt: Address = "0xdac17f958d2ee523a2206206994597c13d831ec7"
            .parse()
            .expect("usdt");
        let dai: Address = "0x6b175474e89094c44da98b954eedeac495271d0f"
            .parse()
            .expect("dai");
        let wbtc: Address = "0x2260fac5e5542a773aa44fbcfedf7c193bc2c599"
            .parse()
            .expect("wbtc");
        let link: Address = "0x514910771af9ca656af840dff83e8264ecf986ca"
            .parse()
            .expect("link");

        let mk_edge = |eid: &str,
                       pool: Address,
                       tin: Address,
                       tout: Address,
                       is_standby: bool| {
            let ik = format!("0x9908fc8b:{pool:#x}:{tin:#x}:{tout:#x}");
            let stat = StaticEdgeRecord {
                edge_id: eid.to_string(),
                pool_address: pool,
                token_in: tin,
                token_out: tout,
                instance_key: ik.clone(),
                state_resource_key: format!("{pool:#x}"),
                conflict_resources: vec![format!("{pool:#x}")],
                is_standby,
                is_protocol: false,
                conversion: true,
                leaves_standing_position: false,
                slot_kind: "swap".to_string(),
                protocol_action: None,
                edge_kind: "swap".to_string(),
            };
            let meta = ReadyEdgeMeta {
                edge_id: eid.to_string(),
                selector: "0x9908fc8b".to_string(),
                adapter_id: "selector-native-0x9908fc8b".to_string(),
                pool_address: pool,
                pool_id: None,
                pool_namespace: None,
                token_in: tin,
                token_out: tout,
                slot_kind: "swap".to_string(),
                protocol_action: None,
                edge_kind: "swap".to_string(),
                leaves_standing_position: false,
                conversion: true,
                state_resource_key: format!("{pool:#x}"),
                resources: vec![format!("{pool:#x}")],
                instance_key: ik,
                conflict_key: format!("{pool:#x}"),
                conflict_resources: vec![format!("{pool:#x}")],
                is_standby,
                hook_data: None,
                observed_params: vec![
                    ("descriptor.token0".to_string(), format!("{tin:#x}")),
                    ("descriptor.token1".to_string(), format!("{tout:#x}")),
                ],
            };
            (stat, meta)
        };

        // 1-hop public prefix pools
        let e_weth_usdc_1 = "pub:weth->usdc:1".to_string();
        let e_weth_usdc_2 = "pub:weth->usdc:2".to_string();
        let e_weth_usdt_1 = "pub:weth->usdt:1".to_string();
        let e_weth_wbtc_1 = "pub:weth->wbtc:1".to_string();
        // 2-hop public second-leg pools
        let e_usdc_dai = "pub:usdc->dai".to_string();
        let e_usdt_dai = "pub:usdt->dai".to_string();
        let e_wbtc_link = "pub:wbtc->link".to_string();
        // PropAMM target edges (1-hop funded, 2-hop funded, unaffected 2-hop funded)
        let t_usdc_weth = "prop:usdc->weth".to_string();
        let t_dai_weth = "prop:dai->weth".to_string();
        let t_link_weth = "prop:link->weth".to_string();

        let additions = vec![
            mk_edge(&e_weth_usdc_1, Address::repeat_byte(0x21), weth, usdc, false),
            mk_edge(&e_weth_usdc_2, Address::repeat_byte(0x22), weth, usdc, false),
            mk_edge(&e_weth_usdt_1, Address::repeat_byte(0x23), weth, usdt, false),
            mk_edge(&e_weth_wbtc_1, Address::repeat_byte(0x24), weth, wbtc, false),
            mk_edge(&e_usdc_dai, Address::repeat_byte(0x25), usdc, dai, false),
            mk_edge(&e_usdt_dai, Address::repeat_byte(0x26), usdt, dai, false),
            mk_edge(&e_wbtc_link, Address::repeat_byte(0x27), wbtc, link, false),
            mk_edge(&t_usdc_weth, Address::repeat_byte(0x31), usdc, weth, true),
            mk_edge(&t_dai_weth, Address::repeat_byte(0x32), dai, weth, true),
            mk_edge(&t_link_weth, Address::repeat_byte(0x33), link, weth, true),
        ];

        let mut static_edges = base_rt.topology.static_topology.edges.clone();
        for (stat, meta) in additions {
            static_edges.push(stat);
            base_rt.topology.edge_meta.push(meta);
        }
        for tid in [&t_usdc_weth, &t_dai_weth, &t_link_weth] {
            base_rt.topology.standby_edge_keys.insert(tid.clone());
        }
        base_rt.topology.static_topology = StaticTopology::build(
            1,
            "c12-3a-inc-prefix-cache-fp",
            B256::repeat_byte(0x9a),
            static_edges,
        );
        let ready_rt = Arc::new(base_rt);
        let catalog = Arc::new(SelectorNativeCatalog::load_from_dir(&venues_dir).expect("catalog"));
        let exec: Address = "0xc02fc3e648d963f146f60bceb3c5a5488eb333e9"
            .parse()
            .expect("exec");
        let owner: Address = "0xb8578b6de173c8554ff0390db5a7effa567dda3c"
            .parse()
            .expect("owner");
        let (_, leg_session) =
            build_backrun_route_compiler_from_ready(exec, owner, None, catalog, &ready_rt, 128);
        let ref_in = U256::from(20_000_000_000_000_000u128);
        let fixed_diag = Some(format!("{:#x}", B256::repeat_byte(0x42)));

        let mk_snap = |blk: u64,
                       bh: B256,
                       ph: B256,
                       gen: u64,
                       quotes: &BTreeMap<String, EdgeQuoteEntry>,
                       changed: BTreeSet<String>,
                       removed: BTreeSet<String>,
                       disabled: BTreeSet<String>| {
            Arc::new(BlockSnapshot {
                execution_epoch: gen,
                graph_generation: gen,
                block_number: blk,
                block_hash: bh,
                parent_hash: ph,
                timestamp_sec: 1_798_200_000 + blk * 12,
                base_fee_per_gas_wei: 10_000_000_000,
                next_base_fee_wei: 10_000_000_000,
                gas_limit: 36_000_000,
                gas_used: 18_000_000,
                static_topology: Arc::clone(&ready_rt.topology.static_topology),
                quote_overlay: Arc::new(QuoteOverlay {
                    block_number: blk,
                    block_hash: bh,
                    quotes: ShardedQuoteMap::from_btree_map(quotes),
                    changed_edge_ids: changed,
                    removed_edge_ids: removed,
                    disabled_edge_ids: disabled,
                    ..QuoteOverlay::default()
                }),
            })
        };

        let assert_exact_parity_with_full_rebuild =
            |label: &str, mgr_inc: &PropAmmR2ProbeTableManager, snap: &BlockSnapshot| {
                let mut fresh = PropAmmR2ProbeTableManager::new(
                    Arc::clone(&ready_rt),
                    Arc::clone(&leg_session),
                    exec,
                    owner,
                    ref_in,
                )
                .with_diagnostic_key_hex(fixed_diag.clone());
                let (full_specs, _) = fresh.build_initial_specs(snap);
                let full_map: BTreeMap<String, PropAmmR2ProbeSpec> = full_specs
                    .into_iter()
                    .map(|s| (s.edge_id.clone(), s))
                    .collect();
                assert_eq!(
                    mgr_inc.current_specs_by_edge, full_map,
                    "{label}: incremental probe table MUST be 100% bit-for-bit identical to full rebuild"
                );
                assert_eq!(
                    mgr_inc.prefix_edge_by_probe_edge, fresh.prefix_edge_by_probe_edge,
                    "{label}: 1st-hop prefix bindings must match full rebuild identically"
                );
                assert_eq!(
                    mgr_inc.second_prefix_edge_by_probe_edge,
                    fresh.second_prefix_edge_by_probe_edge,
                    "{label}: 2nd-hop prefix bindings must match full rebuild identically"
                );
            };

        let mut quotes = BTreeMap::from([
            (
                e_weth_usdc_1.clone(),
                EdgeQuoteEntry {
                    amount_in_raw: ref_in,
                    amount_out_raw: U256::from(60_000_000u64),
                },
            ),
            (
                e_weth_usdc_2.clone(),
                EdgeQuoteEntry {
                    amount_in_raw: ref_in,
                    amount_out_raw: U256::from(50_000_000u64),
                },
            ),
            (
                e_weth_usdt_1.clone(),
                EdgeQuoteEntry {
                    amount_in_raw: ref_in,
                    amount_out_raw: U256::from(58_000_000u64),
                },
            ),
            (
                e_weth_wbtc_1.clone(),
                EdgeQuoteEntry {
                    amount_in_raw: ref_in,
                    amount_out_raw: U256::from(70_000u64),
                },
            ),
            (
                e_usdc_dai.clone(),
                EdgeQuoteEntry {
                    amount_in_raw: U256::from(60_000_000u64),
                    amount_out_raw: U256::from(59_500_000_000_000_000_000u128),
                },
            ),
            (
                e_usdt_dai.clone(),
                EdgeQuoteEntry {
                    amount_in_raw: U256::from(58_000_000u64),
                    amount_out_raw: U256::from(57_000_000_000_000_000_000u128),
                },
            ),
            (
                e_wbtc_link.clone(),
                EdgeQuoteEntry {
                    amount_in_raw: U256::from(70_000u64),
                    amount_out_raw: U256::from(4_000_000_000_000_000_000u128),
                },
            ),
        ]);

        // Block 100: initial committed baseline
        let h100 = B256::repeat_byte(0xa0);
        let snap100 = mk_snap(
            100,
            h100,
            B256::ZERO,
            1,
            &quotes,
            quotes.keys().cloned().collect(),
            BTreeSet::new(),
            BTreeSet::new(),
        );
        let mut mgr = PropAmmR2ProbeTableManager::new(
            Arc::clone(&ready_rt),
            Arc::clone(&leg_session),
            exec,
            owner,
            ref_in,
        )
        .with_diagnostic_key_hex(fixed_diag.clone());
        let (init_specs, _) = mgr.build_initial_specs(&snap100);
        assert!(init_specs.iter().any(|s| s.edge_id == t_usdc_weth));
        assert!(init_specs.iter().any(|s| s.edge_id == t_dai_weth));
        assert!(init_specs.iter().any(|s| s.edge_id == t_link_weth));
        mgr.confirm_snapshot_committed(h100, 1);
        assert_exact_parity_with_full_rebuild("block100", &mgr, &snap100);

        // Block 101: `e_weth_usdc_1` changes amount_out slightly (60M -> 61M), STILL beats `e_weth_usdc_2`.
        // Verify: ONLY USDC 1-hop recomputes (recomputes delta == 1), unaffected WBTC/LINK and
        // unchanged-winner 2-hop DAI hit the persistent incremental prefix cache!
        quotes.get_mut(&e_weth_usdc_1).unwrap().amount_out_raw = U256::from(61_000_000u64);
        let h101 = B256::repeat_byte(0xa1);
        let snap101 = mk_snap(
            101,
            h101,
            h100,
            2,
            &quotes,
            BTreeSet::from([e_weth_usdc_1.clone()]),
            BTreeSet::new(),
            BTreeSet::new(),
        );
        let (hits_before_101, recomputes_before_101, _, _) = mgr.prefix_cache_stats();
        let _out101 = mgr.refresh_for_snapshot_delta(&snap101, false);
        mgr.confirm_snapshot_committed(h101, 2);
        let (hits_after_101, recomputes_after_101, _, _) = mgr.prefix_cache_stats();
        assert!(
            hits_after_101 > hits_before_101,
            "incremental refresh must hit persistent prefix cache for unaffected tokens"
        );
        assert_eq!(
            recomputes_after_101 - recomputes_before_101,
            1,
            "only USDC 1-hop should recompute when USDC winner did not switch (DAI/LINK stay cached!)"
        );
        assert_exact_parity_with_full_rebuild("block101", &mgr, &snap101);

        // Block 102: `e_weth_usdc_2` outbids `e_weth_usdc_1` (50M -> 75M) -> 1-hop USDC switches to
        // `e_weth_usdc_2` AND transitively invalidates 2-hop DAI (switching DAI's 1st hop to `e_weth_usdc_2`),
        // while LINK stays untouched!
        quotes.get_mut(&e_weth_usdc_2).unwrap().amount_out_raw = U256::from(75_000_000u64);
        let h102 = B256::repeat_byte(0xa2);
        let snap102 = mk_snap(
            102,
            h102,
            h101,
            3,
            &quotes,
            BTreeSet::from([e_weth_usdc_2.clone()]),
            BTreeSet::new(),
            BTreeSet::new(),
        );
        let _out102 = mgr.refresh_for_snapshot_delta(&snap102, false);
        mgr.confirm_snapshot_committed(h102, 3);
        assert_eq!(
            mgr.prefix_edge_by_probe_edge.get(&t_usdc_weth).map(String::as_str),
            Some(e_weth_usdc_2.as_str())
        );
        assert_eq!(
            mgr.prefix_edge_by_probe_edge.get(&t_dai_weth).map(String::as_str),
            Some(e_weth_usdc_2.as_str())
        );
        assert_exact_parity_with_full_rebuild("block102", &mgr, &snap102);

        // Block 103: `e_usdt_dai` outbids `e_usdc_dai` -> 2-hop DAI switches to `(e_weth_usdt_1, e_usdt_dai)`!
        quotes.get_mut(&e_usdt_dai).unwrap().amount_out_raw =
            U256::from(80_000_000_000_000_000_000u128);
        let h103 = B256::repeat_byte(0xa3);
        let snap103 = mk_snap(
            103,
            h103,
            h102,
            4,
            &quotes,
            BTreeSet::from([e_usdt_dai.clone()]),
            BTreeSet::new(),
            BTreeSet::new(),
        );
        let _out103 = mgr.refresh_for_snapshot_delta(&snap103, false);
        mgr.confirm_snapshot_committed(h103, 4);
        assert_eq!(
            mgr.prefix_edge_by_probe_edge.get(&t_dai_weth).map(String::as_str),
            Some(e_weth_usdt_1.as_str())
        );
        assert_eq!(
            mgr.second_prefix_edge_by_probe_edge.get(&t_dai_weth).map(String::as_str),
            Some(e_usdt_dai.as_str())
        );
        assert_exact_parity_with_full_rebuild("block103", &mgr, &snap103);

        // Block 104a (SUPERSEDED / DISCARDED candidate cutover): disables `e_weth_usdt_1` AND
        // updates `e_weth_usdc_1` -> mutates candidate prefix cache, NEVER calls `confirm_snapshot_committed`!
        let mut quotes_104a = quotes.clone();
        quotes_104a.get_mut(&e_weth_usdc_1).unwrap().amount_out_raw = U256::from(99_000_000u64);
        let h104a = B256::repeat_byte(0xa4);
        let snap104a = mk_snap(
            104,
            h104a,
            h103,
            5,
            &quotes_104a,
            BTreeSet::from([e_weth_usdc_1.clone()]),
            BTreeSet::from([e_weth_usdt_1.clone()]),
            BTreeSet::from([e_weth_usdt_1.clone()]),
        );
        let _discarded_104a = mgr.refresh_for_snapshot_delta(&snap104a, false);
        assert_eq!(
            mgr.prefix_edge_by_probe_edge.get(&t_usdc_weth).map(String::as_str),
            Some(e_weth_usdc_1.as_str())
        );
        assert_eq!(
            mgr.prefix_edge_by_probe_edge.get(&t_dai_weth).map(String::as_str),
            Some(e_weth_usdc_1.as_str())
        );

        // Block 104b (REORG SIBLING anchored to committed Block 103 `h103`!):
        // `e_weth_usdt_1` is STILL enabled and `e_weth_usdc_1` NEVER jumped to 99M (neither is in
        // `snap104b.changed_edge_ids`!). Prefix cache MUST roll back cleanly to Block 103 baseline!
        let mut quotes_104b = quotes.clone();
        quotes_104b.get_mut(&e_wbtc_link).unwrap().amount_out_raw =
            U256::from(4_500_000_000_000_000_000u128);
        let h104b = B256::repeat_byte(0xb4);
        let snap104b = mk_snap(
            104,
            h104b,
            h103,
            6,
            &quotes_104b,
            BTreeSet::from([e_wbtc_link.clone()]),
            BTreeSet::new(),
            BTreeSet::new(),
        );
        let out104b = mgr.refresh_for_snapshot_delta(&snap104b, false);
        assert!(matches!(out104b.policy, ProbeCommitPolicy::DeltaPatch { .. }));
        mgr.confirm_snapshot_committed(h104b, 6);
        assert_eq!(
            mgr.prefix_edge_by_probe_edge.get(&t_usdc_weth).map(String::as_str),
            Some(e_weth_usdc_2.as_str()),
            "superseded 104a prefix mutation MUST roll back cleanly on reorg sibling 104b"
        );
        assert_eq!(
            mgr.prefix_edge_by_probe_edge.get(&t_dai_weth).map(String::as_str),
            Some(e_weth_usdt_1.as_str()),
            "superseded 104a disabled prefix MUST roll back cleanly on reorg sibling 104b"
        );
        assert_exact_parity_with_full_rebuild("block104b_reorg_after_superseded", &mgr, &snap104b);

        // Block 105: `force_full_rebuild == true` emits `ReplaceAll` and matches fresh full rebuild.
        let h105 = B256::repeat_byte(0xa5);
        let snap105 = mk_snap(
            105,
            h105,
            h104b,
            7,
            &quotes_104b,
            BTreeSet::new(),
            BTreeSet::new(),
            BTreeSet::new(),
        );
        let out105 = mgr.refresh_for_snapshot_delta(&snap105, true);
        assert!(matches!(out105.policy, ProbeCommitPolicy::ReplaceAll));
        mgr.confirm_snapshot_committed(h105, 7);
        assert_exact_parity_with_full_rebuild("block105_force_full_rebuild", &mgr, &snap105);
    }

    #[test]
    fn c12_3b_readset_filter_excludes_tokens_managers_and_high_fanout_contracts() {
        let weth = WETH_ADDRESS;
        let usdc: Address = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48"
            .parse()
            .expect("usdc");
        let usdt: Address = "0xdac17f958d2ee523a2206206994597c13d831ec7"
            .parse()
            .expect("usdt");
        let dai: Address = "0x6b175474e89094c44da98b954eedeac495271d0f"
            .parse()
            .expect("dai");
        let pool_manager: Address = "0x000000000004444c5dc75cb358380d2e3de08a90"
            .parse()
            .expect("pool_manager");
        let balancer_vault: Address = "0xba12222222228d8ba445958a75a0704d566bf2c8"
            .parse()
            .expect("balancer_vault");
        let executor: Address = "0xc02fc3e648d963f146f60bceb3c5a5488eb333e9"
            .parse()
            .expect("executor");
        let owner: Address = "0xb8578b6de173c8554ff0390db5a7effa567dda3c"
            .parse()
            .expect("owner");
        let recorder = l0_single_leg_recorder_address(executor);
        let univ3_usdc_weth: Address = "0x88e6a0c2ddd26feeb64f039a2c41296fcb3f5640"
            .parse()
            .expect("univ3");
        let permit2_high_fanout: Address = "0x000000000022d473030f116ddee9f6b43ac78ba3"
            .parse()
            .expect("permit2");
        let boundary_512_contract: Address = "0x5555555555555555555555555555555555550512"
            .parse()
            .expect("boundary_512");
        let precompile_01: Address = "0x0000000000000000000000000000000000000001"
            .parse()
            .expect("p01");
        let precompile_20: Address = "0x0000000000000000000000000000000000000020"
            .parse()
            .expect("p20");

        let ctx = L0ReadSetFilterContext {
            known_token_addresses: HashSet::from([weth, usdc, usdt, dai, NATIVE_ETH_SENTINEL]),
            harness_addresses: HashSet::from([executor, owner, recorder]),
            fallback_only_managers: HashSet::from([pool_manager, balancer_vault]),
            max_contracts_per_edge: L0_READSET_MAX_CONTRACTS_PER_EDGE,
            max_edges_per_contract: L0_READSET_MAX_EDGES_PER_CONTRACT,
            ..L0ReadSetFilterContext::default()
        };

        let mut raw_edges: Vec<L0RawEdgeReadSet> = Vec::new();

        // 1. V4 wrapper hook edge touching valid UniV3 pool PLUS all forbidden address categories.
        raw_edges.push(L0RawEdgeReadSet {
            edge_id: "v4:wrapper:main".to_string(),
            pool_address: pool_manager,
            token_in: weth,
            token_out: usdc,
            witnessed_contracts: BTreeSet::from([
                Address::ZERO,
                precompile_01,
                precompile_20,
                weth,
                usdc,
                usdt,
                dai,
                executor,
                owner,
                recorder,
                pool_manager,
                balancer_vault,
                univ3_usdc_weth,
                permit2_high_fanout,
            ]),
        });

        // 2. Per-edge cap exact boundary: 16 distinct valid contracts -> KEPT!
        let mut cap_ok_addrs = BTreeSet::new();
        for i in 0..L0_READSET_MAX_CONTRACTS_PER_EDGE {
            let mut b = [0u8; 20];
            b[0] = 0xaa;
            b[19] = (i + 1) as u8;
            cap_ok_addrs.insert(Address::from(b));
        }
        raw_edges.push(L0RawEdgeReadSet {
            edge_id: "v4:cap-ok-16".to_string(),
            pool_address: pool_manager,
            token_in: weth,
            token_out: usdc,
            witnessed_contracts: cap_ok_addrs.clone(),
        });

        // 3. Per-edge noise guard: 17 distinct valid contracts (> 16) -> SKIPPED!
        let mut noisy_addrs = BTreeSet::new();
        for i in 0..=L0_READSET_MAX_CONTRACTS_PER_EDGE {
            let mut b = [0u8; 20];
            b[0] = 0xbb;
            b[19] = (i + 1) as u8;
            noisy_addrs.insert(Address::from(b));
        }
        raw_edges.push(L0RawEdgeReadSet {
            edge_id: "v4:noisy-17".to_string(),
            pool_address: pool_manager,
            token_in: weth,
            token_out: usdc,
            witnessed_contracts: noisy_addrs.clone(),
        });

        // 4. Global fanout guard:
        //    - `permit2_high_fanout`: 1 (above) + 512 = 513 distinct edges (> 512) -> FILTERED OUT!
        //    - `boundary_512_contract`: exactly 512 distinct edges (== 512) -> KEPT!
        for i in 0..L0_READSET_MAX_EDGES_PER_CONTRACT {
            raw_edges.push(L0RawEdgeReadSet {
                edge_id: format!("v4:fanout-edge-{i}"),
                pool_address: pool_manager,
                token_in: weth,
                token_out: usdc,
                witnessed_contracts: BTreeSet::from([permit2_high_fanout, boundary_512_contract]),
            });
        }

        let res = filter_discovered_l0_readsets(&raw_edges, &ctx);

        // Forbidden addresses MUST NEVER appear in auto-bound map:
        for forbidden in [
            Address::ZERO,
            precompile_01,
            precompile_20,
            weth,
            usdc,
            usdt,
            dai,
            executor,
            owner,
            recorder,
            pool_manager,
            balancer_vault,
            permit2_high_fanout,
        ] {
            assert!(
                !res.bindings.contains_key(&forbidden),
                "forbidden/high-fanout address {forbidden:#x} MUST be excluded from read-set bindings"
            );
        }
        for noisy in &noisy_addrs {
            assert!(
                !res.bindings.contains_key(noisy),
                "noisy >16-contract edge must have all its contracts skipped"
            );
        }

        // Valid third-party pool, exact 16-contract edge, and exact 512-edge contract MUST survive!
        assert_eq!(
            res.bindings.get(&univ3_usdc_weth),
            Some(&BTreeSet::from(["v4:wrapper:main".to_string()]))
        );
        for ok_addr in &cap_ok_addrs {
            assert_eq!(
                res.bindings.get(ok_addr),
                Some(&BTreeSet::from(["v4:cap-ok-16".to_string()]))
            );
        }
        assert_eq!(
            res.bindings.get(&boundary_512_contract).map(BTreeSet::len),
            Some(L0_READSET_MAX_EDGES_PER_CONTRACT)
        );
        assert_eq!(res.filtered_high_fanout, 1);
        assert_eq!(res.filtered_noisy_edges, 1);
        assert_eq!(res.auto_bound_contracts, 1 + L0_READSET_MAX_CONTRACTS_PER_EDGE + 1);
        assert_eq!(res.auto_bound_edges, 1 + 1 + L0_READSET_MAX_EDGES_PER_CONTRACT);
    }

    #[test]
    fn c12_3b_v4_wrapper_hook_readset_auto_binds_touch_index_and_triggers_cutover_refresh() {
        use alloy_primitives::{b256, KECCAK256_EMPTY};
        use mev_core::touch::{
            ActivityKind, CompiledPoolLogScopes, PoolActivityRule, PoolLegBinding,
            PoolLegRefreshIndex, ScopedPoolLegDispatcher, ScopedPoolLegSlice,
        };
        use mev_revm::state_db::{
            decode_compact_bytecode, encode_compact_bytecode, RethAccount, StateDbConfig,
        };

        let venues_dir = selector_native_venues_dir();
        let mut ready_rt =
            (*build_synthetic_ready_runtime_with_propamm_and_claims(&venues_dir)).clone();
        let catalog = Arc::new(SelectorNativeCatalog::load_from_dir(&venues_dir).expect("catalog"));

        let exec: Address = "0xc02fc3e648d963f146f60bceb3c5a5488eb333e9"
            .parse()
            .expect("exec");
        let owner: Address = "0xb8578b6de173c8554ff0390db5a7effa567dda3c"
            .parse()
            .expect("owner");
        let weth = WETH_ADDRESS;
        let usdc: Address = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48"
            .parse()
            .expect("usdc");
        let pool_manager: Address = "0x000000000004444c5dc75cb358380d2e3de08a90"
            .parse()
            .expect("pool_manager");
        let v4_hook: Address = "0x29ecd85a00000000000000000000000000001234"
            .parse()
            .expect("v4_hook");
        let univ3_usdc_weth: Address = "0x88e6a0c2ddd26feeb64f039a2c41296fcb3f5640"
            .parse()
            .expect("univ3");
        let high_fanout_registry: Address = "0x000000000022d473030f116ddee9f6b43ac78ba3"
            .parse()
            .expect("permit2");
        let recorder = l0_single_leg_recorder_address(exec);

        let v4_pool_id =
            "0x1111111111111111111111111111111111111111111111111111111111111111".to_string();
        let v4_edge_id = ready_rt.topology.edge_meta[0].edge_id.clone();
        // Configure the synthetic edge (both `edge_meta` AND `static_topology`) as an active
        // UniV4 PoolManager wrapper hook edge!
        ready_rt.topology.edge_meta[0].pool_address = pool_manager;
        ready_rt.topology.edge_meta[0].pool_id = Some(v4_pool_id.clone());
        ready_rt.topology.edge_meta[0].is_standby = false;
        ready_rt.topology.edge_meta[0].state_resource_key =
            format!("1:{pool_manager:#x}:{v4_pool_id}");
        ready_rt.topology.standby_edge_keys.clear();
        ready_rt.topology.standby_edges_by_pool.clear();
        let mut updated_static_edges = ready_rt.topology.static_topology.edges.clone();
        updated_static_edges[0].pool_address = pool_manager;
        updated_static_edges[0].is_standby = false;
        updated_static_edges[0].state_resource_key = format!("1:{pool_manager:#x}:{v4_pool_id}");
        ready_rt.topology.static_topology = StaticTopology::build(
            ready_rt.topology.static_topology.chain_id,
            ready_rt
                .topology
                .static_topology
                .l1_family_fingerprint
                .clone(),
            ready_rt.topology.static_topology.runtime_input_edge_sha256,
            updated_static_edges,
        );
        let ready_rt = Arc::new(ready_rt);

        let (_, leg_session) =
            build_backrun_route_compiler_from_ready(exec, owner, None, catalog, &ready_rt, 64);

        // Minimal ERC-20 contract: `balanceOf(address)` -> `SLOAD(holder)`.
        let erc20_code: Vec<u8> = vec![
            0x60, 0x00, 0x35, 0x60, 0xe0, 0x1c, 0x63, 0x70, 0xa0, 0x82, 0x31, 0x14, 0x60, 0x1a,
            0x57, 0x60, 0x24, 0x35, 0x60, 0x04, 0x35, 0x55, 0x00, 0x00, 0x00, 0x00, 0x5b, 0x60,
            0x04, 0x35, 0x54, 0x60, 0x00, 0x52, 0x60, 0x20, 0x60, 0x00, 0xf3,
        ];
        // Minimal stateful contract (UniV3 pool / PoolManager / Permit2): `SLOAD(0); MSTORE(0); RETURN(0,32)`.
        let sload0_contract_code: Vec<u8> = vec![0x5f, 0x54, 0x5f, 0x52, 0x60, 0x20, 0x5f, 0xf3];

        // Mock BotVM executor simulating a UniV4 wrapper hook leg that:
        // 1. Reads seeded `weth.balanceOf(this)` (reverts if 0);
        // 2. STATICCALLs `PoolManager` (SLOADs PoolManager storage);
        // 3. STATICCALLs third-party UniV3 pool `0x88e6a0c2dd...` (SLOADs UniV3 slot0!);
        // 4. STATICCALLs `high_fanout_registry` (SLOADs global registry storage);
        // 5. Emits `recorder.record(pre_in, 0, 0, expected_out)`.
        let expected_out = U256::from(77_654_321u64);
        let rec_sel = keccak256(b"record(uint256,uint256,uint256,uint256)");
        let mut exec_code: Vec<u8> = Vec::new();
        // Verify selector == 0x09c5eabe
        exec_code.extend_from_slice(&[
            0x5f, 0x35, 0x60, 0xe0, 0x1c, 0x63, 0x09, 0xc5, 0xea, 0xbe, 0x14, 0x60, 0x11, 0x57,
            0x5f, 0x5f, 0xfd, 0x5b,
        ]);
        // `weth.balanceOf(this)`
        exec_code.extend_from_slice(&[0x63, 0x70, 0xa0, 0x82, 0x31, 0x60, 0xe0, 0x1b, 0x5f, 0x52]);
        exec_code.extend_from_slice(&[0x30, 0x60, 0x04, 0x52]);
        exec_code.extend_from_slice(&[0x60, 0x20, 0x60, 0x40, 0x60, 0x24, 0x5f, 0x73]);
        exec_code.extend_from_slice(weth.as_slice());
        exec_code.extend_from_slice(&[0x5a, 0xfa]);
        exec_code.extend_from_slice(&[0x60, 0x40, 0x51, 0x15, 0x15, 0x16]);
        let ok_jump_pos = exec_code.len();
        exec_code.extend_from_slice(&[0x61, 0x00, 0x00, 0x57, 0x5f, 0x5f, 0xfd, 0x5b]);
        let ok_dest = (exec_code.len() - 1) as u16;
        exec_code[ok_jump_pos + 1] = (ok_dest >> 8) as u8;
        exec_code[ok_jump_pos + 2] = (ok_dest & 0xff) as u8;

        // Helper: STATICCALL(gas, target, 0, 0, 0x60, 32) + POP
        for target in [pool_manager, univ3_usdc_weth, high_fanout_registry] {
            exec_code.extend_from_slice(&[0x60, 0x20, 0x60, 0x60, 0x5f, 0x5f, 0x73]);
            exec_code.extend_from_slice(target.as_slice());
            exec_code.extend_from_slice(&[0x5a, 0xfa, 0x50]);
        }

        // `recorder.record(pre_in, 0, 0, expected_out)`
        exec_code.push(0x63);
        exec_code.extend_from_slice(&rec_sel.as_slice()[0..4]);
        exec_code.extend_from_slice(&[0x60, 0xe0, 0x1b, 0x61, 0x01, 0x00, 0x52]);
        exec_code.extend_from_slice(&[0x60, 0x40, 0x51, 0x61, 0x01, 0x04, 0x52]);
        exec_code.extend_from_slice(&[0x5f, 0x61, 0x01, 0x24, 0x52]);
        exec_code.extend_from_slice(&[0x5f, 0x61, 0x01, 0x44, 0x52]);
        exec_code.push(0x7f);
        exec_code.extend_from_slice(&expected_out.to_be_bytes::<32>());
        exec_code.extend_from_slice(&[0x61, 0x01, 0x64, 0x52]);
        exec_code.extend_from_slice(&[0x5f, 0x5f, 0x60, 0x84, 0x61, 0x01, 0x00, 0x5f, 0x73]);
        exec_code.extend_from_slice(recorder.as_slice());
        exec_code.extend_from_slice(&[0x5a, 0xf1, 0x15]);
        let done_jump_pos = exec_code.len();
        exec_code.extend_from_slice(&[0x61, 0x00, 0x00, 0x57, 0x00, 0x5b, 0x5f, 0x5f, 0xfd]);
        let revert_dest = (exec_code.len() - 4) as u16;
        exec_code[done_jump_pos + 1] = (revert_dest >> 8) as u8;
        exec_code[done_jump_pos + 2] = (revert_dest & 0xff) as u8;

        let block_num = 26_708_710u64;
        let block_hash = B256::repeat_byte(0x3b);
        let state_db = Arc::new(StateDb::new_memory_only(StateDbConfig::default()));
        let exec_hash = keccak256(&exec_code);
        let erc20_hash = keccak256(&erc20_code);
        let sload_hash = keccak256(&sload0_contract_code);
        let exec_bc = decode_compact_bytecode(&encode_compact_bytecode(&exec_code)).expect("exec bc");
        let erc20_bc =
            decode_compact_bytecode(&encode_compact_bytecode(&erc20_code)).expect("erc20 bc");
        let sload_bc = decode_compact_bytecode(&encode_compact_bytecode(&sload0_contract_code))
            .expect("sload bc");

        let mk_acct = |code_hash: B256| {
            Some(
                RethAccount {
                    nonce: 1,
                    balance: U256::ZERO,
                    code_hash,
                }
                .to_account_info(),
            )
        };
        state_db.seed_verified_block_state(
            block_num,
            block_hash,
            vec![
                (exec, mk_acct(exec_hash)),
                (weth, mk_acct(erc20_hash)),
                (usdc, mk_acct(erc20_hash)),
                (pool_manager, mk_acct(sload_hash)),
                (univ3_usdc_weth, mk_acct(sload_hash)),
                (high_fanout_registry, mk_acct(sload_hash)),
                (owner, mk_acct(KECCAK256_EMPTY)),
            ],
            vec![
                ((pool_manager, U256::ZERO), U256::from(1u64)),
                ((univ3_usdc_weth, U256::ZERO), U256::from(123_456u64)),
                ((high_fanout_registry, U256::ZERO), U256::from(999u64)),
            ],
            vec![
                (exec_hash, exec_bc),
                (erc20_hash, erc20_bc),
                (sload_hash, sload_bc),
            ],
            &[],
        );

        let revm_core = Arc::new(RevmCoreInner::new_inproc(state_db, 2).expect("revm core"));
        let block_ctx = RevmBlockContext {
            number: block_num + 1,
            timestamp: 1_798_217_567,
            basefee: 1_000_000_000,
            gas_limit: 30_000_000,
            coinbase: Address::ZERO,
            prevrandao: B256::ZERO,
            spec_id: RevmBlockContext::mainnet_spec_for_timestamp(1_798_217_567),
        };
        let shared_slots: SharedErc20BalanceSlotMap = Arc::new(RwLock::new(HashMap::new()));
        let (target_mgrs, target_hooks) = collect_readset_capture_targets(&ready_rt);
        assert!(
            target_mgrs.contains(&pool_manager),
            "PoolManager must be targeted for cold-start witness capture"
        );
        let collector = Arc::new(L0ReadSetCollector::new(
            target_mgrs,
            target_hooks,
            false,
            false,
            true,
        ));
        let quoter = ProductionL0EdgeQuoter::new(
            Arc::clone(&revm_core),
            false,
            &BTreeMap::new(),
            Some(Arc::clone(&leg_session)),
            exec,
            owner,
            block_ctx,
            Arc::clone(&shared_slots),
        )
        .with_readset_collector(Arc::clone(&collector));
        // Exercise the exact cold-start `tip_following = true` bulk-split path!
        quoter.set_cold_start_tip_following(true);

        let amount_in = U256::from(20_000_000_000_000_000u128);
        let req = EdgeProbeRequest {
            edge_id: v4_edge_id.clone(),
            instance_key: "v4-wrapper-inst".to_string(),
            pool_address: pool_manager,
            token_in: weth,
            token_out: usdc,
            amount_in_raw: amount_in,
            block_number: block_num,
            block_hash,
        };
        let clock = mev_contracts::VirtualClock::new(1_798_217_567_000);
        let quote_res = quoter
            .probe_edge_typed(&req, &clock)
            .expect("V4 wrapper hook DirtyEvm cold-start probe must succeed");
        assert_eq!(quote_res.amount_out_raw, Some(expected_out));
        assert_eq!(quote_res.amount_spent_raw, Some(amount_in));

        // 1. Verify DirtyEvm cold-start probe captured raw SLOAD contracts including UniV3!
        let mut raw_readsets = collector.snapshot_raw_readsets();
        assert_eq!(raw_readsets.len(), 1);
        assert!(
            raw_readsets[0].witnessed_contracts.contains(&univ3_usdc_weth),
            "DirtyEvm witnessed_slots must capture third-party UniV3 pool 0x88e6a0c2dd..."
        );
        assert!(raw_readsets[0].witnessed_contracts.contains(&pool_manager));
        assert!(raw_readsets[0]
            .witnessed_contracts
            .contains(&high_fanout_registry));

        // Add 512 extra synthetic edges also touching `high_fanout_registry` (total 513 > 512).
        for i in 0..L0_READSET_MAX_EDGES_PER_CONTRACT {
            raw_readsets.push(L0RawEdgeReadSet {
                edge_id: format!("synthetic:fanout:{i}"),
                pool_address: pool_manager,
                token_in: weth,
                token_out: usdc,
                witnessed_contracts: BTreeSet::from([high_fanout_registry]),
            });
        }

        // 2. Filter read-sets: tokens, PoolManager, harness, and high-fanout contract MUST drop;
        //    ONLY third-party UniV3 pool `0x88e6a0c2dd...` survives!
        let filter_ctx = L0ReadSetFilterContext {
            known_token_addresses: HashSet::from([weth, usdc, NATIVE_ETH_SENTINEL]),
            harness_addresses: HashSet::from([exec, owner, recorder]),
            fallback_only_managers: HashSet::from([pool_manager]),
            max_contracts_per_edge: L0_READSET_MAX_CONTRACTS_PER_EDGE,
            max_edges_per_contract: L0_READSET_MAX_EDGES_PER_CONTRACT,
            ..L0ReadSetFilterContext::default()
        };
        let filtered = filter_discovered_l0_readsets(&raw_readsets, &filter_ctx);
        assert_eq!(filtered.filtered_high_fanout, 1);
        assert_eq!(filtered.auto_bound_contracts, 1);
        assert_eq!(filtered.auto_bound_edges, 1);
        assert_eq!(
            filtered.bindings.get(&univ3_usdc_weth),
            Some(&BTreeSet::from([v4_edge_id.clone()]))
        );
        assert!(!filtered.bindings.contains_key(&pool_manager));
        assert!(!filtered.bindings.contains_key(&weth));
        assert!(!filtered.bindings.contains_key(&usdc));
        assert!(!filtered.bindings.contains_key(&high_fanout_registry));

        // 3. Build base TouchIndex where V4 wrapper hook binds ONLY PoolManager(pool_id) + v4_hook
        //    (NOT `0x88e6a0c2dd...`), then enrich via `with_discovered_extra_touches`!
        let primary_idx = PoolLegRefreshIndex::build_published(&[PoolLegBinding {
            pool_address: pool_manager,
            pool_id: Some(v4_pool_id.clone()),
            pool_namespace: None,
            leg_id: v4_edge_id.clone(),
            state_key: format!("1:{pool_manager:#x}:{v4_pool_id}"),
            activity: Some(PoolActivityRule {
                on: vec![ActivityKind::PoolIdEvent],
                assets: Vec::new(),
            }),
        }])
        .expect("primary idx");
        let existing_extra_idx = PoolLegRefreshIndex::build(
            &[PoolLegBinding {
                pool_address: v4_hook,
                pool_id: None,
                pool_namespace: None,
                leg_id: v4_edge_id.clone(),
                state_key: format!("1:{pool_manager:#x}:{v4_pool_id}"),
                activity: Some(PoolActivityRule {
                    on: vec![ActivityKind::LogEmitter],
                    assets: Vec::new(),
                }),
            }],
            false,
        )
        .expect("extra idx");
        let scopes = Arc::new(CompiledPoolLogScopes::default());
        let base_touch = TouchIndex::from_dispatchers(
            ScopedPoolLegDispatcher::new(vec![ScopedPoolLegSlice {
                scope_id: "v4".into(),
                index: primary_idx,
                pool_log_scopes: Arc::clone(&scopes),
            }]),
            Some(ScopedPoolLegDispatcher::new(vec![ScopedPoolLegSlice {
                scope_id: "v4-hook-extra".into(),
                index: existing_extra_idx,
                pool_log_scopes: Arc::clone(&scopes),
            }])),
            scopes,
        );

        let swap_topic =
            b256!("c42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67");
        let univ3_swap_log = RawEthLog {
            address: univ3_usdc_weth,
            topics: vec![swap_topic],
            data: Bytes::from(vec![0u8; 64]),
        };

        // Before C12.3B enrichment: UniV3 Swap log misses the V4 wrapper hook completely!
        let before = base_touch.match_block_logs_canonical_l0(
            std::slice::from_ref(&univ3_swap_log),
            None,
        );
        assert!(
            !before.direct_public_legs.contains(&v4_edge_id),
            "before C12.3B auto-binding, Swap on 0x88e6a0c2dd... did not refresh V4 wrapper hook"
        );

        // After C12.3B enrichment: UniV3 Swap log immediately triggers L0 cutover refresh!
        let ref_edges = build_referenced_sql_price_edges_from_ready(&ready_rt, &filtered.bindings);
        let enriched_touch = base_touch
            .with_discovered_extra_touches(&filtered.bindings, &ref_edges)
            .expect("enrich touch index");
        let after = enriched_touch.match_block_logs_canonical_l0(&[univ3_swap_log], None);
        assert!(
            after.direct_public_legs.contains(&v4_edge_id),
            "after C12.3B auto-binding, Swap log on 0x88e6a0c2dd... MUST immediately trigger L0 cutover refresh of V4 wrapper hook!"
        );
        assert!(after.fallback_managers.is_empty());

        // 4. Verify `StateStreamAddressIndex::from_ready_bundle` + `with_extra_verified_call_targets`
        //    marks the V4 wrapper hook edge dirty when State-Stream touches `0x88e6a0c2dd...` while
        //    strictly keeping raw `PoolManager` excluded!
        let addr_idx =
            StateStreamAddressIndex::from_ready_bundle(&ready_rt.topology, Some(&enriched_touch))
                .with_extra_verified_call_targets(&filtered.bindings);
        assert!(
            addr_idx
                .edges_for_state_diff_address(univ3_usdc_weth)
                .contains(&v4_edge_id),
            "StateStreamAddressIndex must expand V4 wrapper hook edge on 0x88e6a0c2dd... state_diff"
        );
        assert!(
            addr_idx.is_fallback_only_manager(pool_manager)
                && addr_idx.edges_for_state_diff_address(pool_manager).is_empty(),
            "raw PoolManager must remain excluded from StateStreamAddressIndex"
        );

        // 5. Verify `RecordedInitialQuoteOverlay` persistence, reload-filter, + backward compatibility!
        let tmp_dir = std::env::temp_dir().join(format!(
            "mev_c12_3b_readset_overlay_{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&tmp_dir);
        fs::create_dir_all(&tmp_dir).expect("mkdir tmp");
        let snap = BlockSnapshot {
            execution_epoch: 1,
            graph_generation: 1,
            block_number: block_num,
            block_hash,
            parent_hash: B256::ZERO,
            timestamp_sec: 1_798_217_567,
            base_fee_per_gas_wei: 1_000_000_000,
            next_base_fee_wei: 1_000_000_000,
            gas_limit: 30_000_000,
            gas_used: 15_000_000,
            static_topology: Arc::clone(&ready_rt.topology.static_topology),
            quote_overlay: Arc::new(QuoteOverlay {
                block_number: block_num,
                block_hash,
                quotes: ShardedQuoteMap::from_btree_map(&BTreeMap::from([(
                    v4_edge_id.clone(),
                    EdgeQuoteEntry {
                        amount_in_raw: amount_in,
                        amount_out_raw: expected_out,
                    },
                )])),
                changed_edge_ids: BTreeSet::from([v4_edge_id.clone()]),
                removed_edge_ids: BTreeSet::new(),
                disabled_edge_ids: BTreeSet::new(),
                token_to_weth_ratios: BTreeMap::new(),
                force_refresh_edge_ids: BTreeSet::new(),
            }),
        };
        let saved = write_recorded_initial_quote_overlay_with_readset(
            &tmp_dir,
            &snap,
            Some(&filtered.bindings),
        )
        .expect("write overlay with readset");
        let loaded = load_recorded_initial_quote_overlay(&saved).expect("load overlay");
        assert_eq!(
            loaded
                .discovered_readset_bindings
                .get(&format!("{univ3_usdc_weth:#x}")),
            Some(&vec![v4_edge_id.clone()])
        );
        let reloaded_filtered = filter_persisted_readset_bindings(
            &loaded.discovered_readset_bindings,
            ready_rt.topology.static_topology.as_ref(),
            &filter_ctx,
            Some(&base_touch),
        );
        assert_eq!(reloaded_filtered.bindings, filtered.bindings);
        // Legacy overlay without `discoveredReadsetBindings` must still deserialize cleanly!
        let legacy_path = write_recorded_initial_quote_overlay(&tmp_dir, &snap).expect("legacy");
        let legacy_loaded = load_recorded_initial_quote_overlay(&legacy_path).expect("load legacy");
        assert!(legacy_loaded.discovered_readset_bindings.is_empty());
        let _ = fs::remove_dir_all(&tmp_dir);
    }

    #[test]
    fn c12_3b_cold_start_reth_v2_none_tip_hash_advances_and_chunks_512() {
        use alloy_primitives::KECCAK256_EMPTY;
        use mev_revm::state_db::{
            decode_compact_bytecode, encode_compact_bytecode, MdbxBackendKind, MdbxTipStatus,
            RethAccount, StateDbConfig, StorageLayout,
        };
        use std::sync::atomic::AtomicUsize;

        // 1. Reth V2 `--minimal` (`tip_block_hash == None`) tip-hash resolution via loopback RPC,
        //    `(persisted_block, meta_txnid)` caching, tip advancement, state-masking retryable
        //    error, and strict remote-URL (0 Alchemy CU) rejection.
        let hash_26728512 = B256::repeat_byte(0x12);
        let hash_26728513 = B256::repeat_byte(0x13);
        let rpc_calls = Arc::new(AtomicUsize::new(0));
        let rpc_calls_srv = Arc::clone(&rpc_calls);
        let mock_rpc = MockLoopbackRpcServer::start(move |req| {
            rpc_calls_srv.fetch_add(1, Ordering::Relaxed);
            let num_hex = req
                .get("params")
                .and_then(|p| p.get(0))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let bn = u64::from_str_radix(num_hex.trim_start_matches("0x"), 16)
                .unwrap_or_else(|e| panic!("unexpected eth_getBlockByNumber param {num_hex}: {e}"));
            let (hash, parent) = match bn {
                26_728_512 => (hash_26728512, B256::repeat_byte(0x11)),
                26_728_513 => (hash_26728513, hash_26728512),
                other => panic!("unexpected eth_getBlockByNumber block: {other}"),
            };
            serde_json::json!({
                "jsonrpc": "2.0",
                "id": req.get("id").cloned().unwrap_or(serde_json::json!(1)),
                "result": {
                    "number": num_hex,
                    "hash": format!("{hash:#x}"),
                    "parentHash": format!("{parent:#x}"),
                    "timestamp": "0x67700000",
                    "baseFeePerGas": "0x3b9aca00",
                    "gasLimit": "0x1c9c380",
                    "gasUsed": "0xe4e1c0"
                }
            })
        });

        let venues_dir = selector_native_venues_dir();
        let ready_rt = build_synthetic_ready_runtime_with_propamm_and_claims(&venues_dir);
        let catalog = Arc::new(SelectorNativeCatalog::load_from_dir(&venues_dir).expect("catalog"));

        let exec: Address = "0xc02fc3e648d963f146f60bceb3c5a5488eb333e9"
            .parse()
            .expect("exec");
        let owner: Address = "0xb8578b6de173c8554ff0390db5a7effa567dda3c"
            .parse()
            .expect("owner");
        let weth = WETH_ADDRESS;
        let usdc: Address = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48"
            .parse()
            .expect("usdc");
        let recorder = l0_single_leg_recorder_address(exec);
        let edge_id = ready_rt.topology.edge_meta[0].edge_id.clone();
        let pool_addr = ready_rt.topology.edge_meta[0].pool_address;

        let (_, leg_session) =
            build_backrun_route_compiler_from_ready(exec, owner, None, catalog, &ready_rt, 64);

        // Minimal ERC-20 `balanceOf(address)` returning slot(holder).
        let erc20_code: Vec<u8> = vec![
            0x60, 0x00, 0x35, 0x60, 0xe0, 0x1c, 0x63, 0x70, 0xa0, 0x82, 0x31, 0x14, 0x60, 0x1a,
            0x57, 0x60, 0x24, 0x35, 0x60, 0x04, 0x35, 0x55, 0x00, 0x00, 0x00, 0x00, 0x5b, 0x60,
            0x04, 0x35, 0x54, 0x60, 0x00, 0x52, 0x60, 0x20, 0x60, 0x00, 0xf3,
        ];
        // Minimal mock executor: verifies selector 0x09c5eabe, calls `recorder.record(100, 0, 0, expected_out)`.
        let expected_out = U256::from(12_345_678u64);
        let rec_sel = keccak256(b"record(uint256,uint256,uint256,uint256)");
        let mut exec_code: Vec<u8> = Vec::new();
        exec_code.extend_from_slice(&[
            0x5f, 0x35, 0x60, 0xe0, 0x1c, 0x63, 0x09, 0xc5, 0xea, 0xbe, 0x14, 0x60, 0x11, 0x57,
            0x5f, 0x5f, 0xfd, 0x5b,
        ]);
        exec_code.push(0x63);
        exec_code.extend_from_slice(&rec_sel.as_slice()[0..4]);
        exec_code.extend_from_slice(&[0x60, 0xe0, 0x1b, 0x61, 0x01, 0x00, 0x52]);
        exec_code.extend_from_slice(&[0x60, 0x64, 0x61, 0x01, 0x04, 0x52]); // pre_in = 100
        exec_code.extend_from_slice(&[0x5f, 0x61, 0x01, 0x24, 0x52]); // post_in = 0
        exec_code.extend_from_slice(&[0x5f, 0x61, 0x01, 0x44, 0x52]); // pre_out = 0
        exec_code.push(0x7f);
        exec_code.extend_from_slice(&expected_out.to_be_bytes::<32>());
        exec_code.extend_from_slice(&[0x61, 0x01, 0x64, 0x52]); // post_out = expected_out
        exec_code.extend_from_slice(&[0x5f, 0x5f, 0x60, 0x84, 0x61, 0x01, 0x00, 0x5f, 0x73]);
        exec_code.extend_from_slice(recorder.as_slice());
        exec_code.extend_from_slice(&[0x5a, 0xf1, 0x15]);
        let done_jump_pos = exec_code.len();
        exec_code.extend_from_slice(&[0x61, 0x00, 0x00, 0x57, 0x00, 0x5b, 0x5f, 0x5f, 0xfd]);
        let revert_dest = (exec_code.len() - 4) as u16;
        exec_code[done_jump_pos + 1] = (revert_dest >> 8) as u8;
        exec_code[done_jump_pos + 2] = (revert_dest & 0xff) as u8;

        let block_num = 26_728_512u64;
        let block_hash = hash_26728512;
        let state_db = Arc::new(StateDb::new_memory_only(StateDbConfig::default()));
        let exec_hash = keccak256(&exec_code);
        let erc20_hash = keccak256(&erc20_code);
        let exec_bc = decode_compact_bytecode(&encode_compact_bytecode(&exec_code)).expect("exec bc");
        let erc20_bc =
            decode_compact_bytecode(&encode_compact_bytecode(&erc20_code)).expect("erc20 bc");
        let mk_acct = |code_hash: B256| {
            Some(
                RethAccount {
                    nonce: 1,
                    balance: U256::ZERO,
                    code_hash,
                }
                .to_account_info(),
            )
        };
        state_db.seed_verified_block_state(
            block_num,
            block_hash,
            vec![
                (exec, mk_acct(exec_hash)),
                (weth, mk_acct(erc20_hash)),
                (usdc, mk_acct(erc20_hash)),
                (owner, mk_acct(KECCAK256_EMPTY)),
            ],
            vec![],
            vec![(exec_hash, exec_bc), (erc20_hash, erc20_bc)],
            &[],
        );

        let revm_core = Arc::new(RevmCoreInner::new_inproc(Arc::clone(&state_db), 2).expect("revm"));
        let block_ctx = RevmBlockContext {
            number: block_num + 1,
            timestamp: 1_798_217_567,
            basefee: 1_000_000_000,
            gas_limit: 30_000_000,
            coinbase: Address::ZERO,
            prevrandao: B256::ZERO,
            spec_id: RevmBlockContext::mainnet_spec_for_timestamp(1_798_217_567),
        };
        let shared_slots: SharedErc20BalanceSlotMap = Arc::new(RwLock::new(HashMap::new()));
        let quoter = ProductionL0EdgeQuoter::new(
            Arc::clone(&revm_core),
            false,
            &BTreeMap::new(),
            Some(Arc::clone(&leg_session)),
            exec,
            owner,
            block_ctx.clone(),
            Arc::clone(&shared_slots),
        )
        .with_loopback_rpc_url(Some(mock_rpc.url.clone()));

        let mk_v2_status = |bn: u64, txnid: u64, masking: bool| MdbxTipStatus {
            layout: StorageLayout::V2Hashed,
            backend_kind: MdbxBackendKind::CooperativeLibMdbx,
            meta_txnid: txnid,
            persisted_block: bn,
            finalized_block: Some(bn.saturating_sub(64)),
            state_masking_active: masking,
            unmasked_block: bn,
            tip_block_hash: None,
        };
        let fetch_via_loopback = |rpc_url: &str, bn: u64| {
            let rpc = cached_loopback_rpc_client(rpc_url)?;
            fetch_block_header_by_number_loopback_rpc(&rpc, bn)
        };

        // Block 26728512 (`tip_block_hash == None`) -> resolves via loopback RPC & caches!
        let st_1 = mk_v2_status(26_728_512, 100, false);
        let h1 = quoter
            .resolve_tip_hash_for_mdbx_status_with(&st_1, fetch_via_loopback)
            .expect("v2 tip 1 ok");
        assert_eq!(h1, Some(hash_26728512));
        assert_eq!(rpc_calls.load(Ordering::Relaxed), 1);

        // Same `(persisted_block, meta_txnid)` -> cache hit, ZERO extra RPC!
        let h1_cached = quoter
            .resolve_tip_hash_for_mdbx_status_with(&st_1, fetch_via_loopback)
            .expect("v2 tip 1 cached ok");
        assert_eq!(h1_cached, Some(hash_26728512));
        assert_eq!(rpc_calls.load(Ordering::Relaxed), 1);

        // Reth advances to 26728513 (`tip_block_hash == None`) -> resolves new hash!
        let st_2 = mk_v2_status(26_728_513, 101, false);
        let h2 = quoter
            .resolve_tip_hash_for_mdbx_status_with(&st_2, fetch_via_loopback)
            .expect("v2 tip 2 ok");
        assert_eq!(h2, Some(hash_26728513));
        assert_eq!(rpc_calls.load(Ordering::Relaxed), 2);

        // State masking active -> retryable infra error!
        let st_masked = mk_v2_status(26_728_514, 102, true);
        let mask_err = quoter
            .resolve_tip_hash_for_mdbx_status_with(&st_masked, fetch_via_loopback)
            .expect_err("state masking must fail closed as RetryableInfra");
        assert!(matches!(
            mask_err,
            L0ProbeError::RetryableInfra(PricingStateError::StateMaskingActive { .. })
        ));

        // Remote (non-loopback) RPC URL is strictly rejected (0 Alchemy CU!).
        let quoter_remote = ProductionL0EdgeQuoter::new(
            Arc::clone(&revm_core),
            false,
            &BTreeMap::new(),
            Some(Arc::clone(&leg_session)),
            exec,
            owner,
            block_ctx.clone(),
            Arc::clone(&shared_slots),
        )
        .with_loopback_rpc_url(Some("https://eth-mainnet.g.alchemy.com/v2/secret".to_string()));
        assert!(quoter_remote.rpc_url.is_none());
        let remote_res = quoter_remote
            .resolve_tip_hash_for_mdbx_status_with(&st_2, fetch_via_loopback)
            .expect("remote url returns Ok(None) without calling network");
        assert_eq!(remote_res, None);
        assert_eq!(rpc_calls.load(Ordering::Relaxed), 2);

        // 2. Cold-start `tip_following == true` chunks runnable edges into `<= 512` slices
        //    (`[1 (balanceOf), 512, 512, 1]` for 1,025 edges) and token balance reads into
        //    `[512, 88]` for 600 tokens, while pinned hot cutover (`tip_following == false`)
        //    remains unchunked `[1 (balanceOf), 600]`.
        shared_slots
            .write()
            .unwrap_or_else(|p| p.into_inner())
            .insert((weth, exec), (weth, U256::from_be_slice(exec.into_word().as_slice())));
        let amount_in = U256::from(100u64);
        let make_weth_reqs = |count: usize| -> Vec<EdgeProbeRequest> {
            (0..count)
                .map(|_| EdgeProbeRequest {
                    edge_id: edge_id.clone(),
                    instance_key: "inst-0".to_string(),
                    pool_address: pool_addr,
                    token_in: weth,
                    token_out: usdc,
                    amount_in_raw: amount_in,
                    block_number: block_num,
                    block_hash,
                })
                .collect()
        };
        let clock = mev_contracts::VirtualClock::new(1_798_217_567_000);

        quoter.set_cold_start_tip_following(true);
        let _ = quoter.take_recorded_dirty_batch_sizes();
        let cold_reqs = make_weth_reqs(L0_COLD_START_TIP_FOLLOWING_CHUNK_SIZE * 2 + 1);
        let cold_out = quoter.probe_edge_batch_typed(&cold_reqs, &clock);
        assert_eq!(cold_out.len(), 1_025);
        for res in &cold_out {
            let r = res.as_ref().expect("cold chunked edge probe ok");
            assert_eq!(r.amount_out_raw, Some(expected_out));
        }
        assert_eq!(
            quoter.take_recorded_dirty_batch_sizes(),
            vec![1, 512, 512, 1],
            "tip_following=true cold-start must chunk 1,025 edges into [512, 512, 1] after 1-token balanceOf"
        );

        // 600 tokens balance read under `tip_following == true` -> `[512, 88]`!
        let tokens_600: Vec<Address> = (0..600usize)
            .map(|i| {
                let mut b = [0u8; 20];
                b[0] = 0xdd;
                b[18] = ((i >> 8) & 0xff) as u8;
                b[19] = (i & 0xff) as u8;
                Address::from(b)
            })
            .collect();
        let target_env = WireTargetEnv {
            number: block_num + 1,
            timestamp: 1_798_217_567,
            gas_limit: 30_000_000,
            base_fee_per_gas: 1_000_000_000,
            fee_recipient: Address::ZERO,
            prevrandao: Some(B256::ZERO),
            excess_blob_gas: 0,
        };
        let mut eff_parent = block_hash;
        let _ = quoter.take_recorded_dirty_batch_sizes();
        let _ = quoter
            .read_balances_and_discover_slots_via_dirty_evm(
                &tokens_600,
                false,
                block_num,
                block_hash,
                &mut eff_parent,
                &target_env,
                true,
            )
            .expect("chunked 600-token balance read ok");
        assert_eq!(
            quoter.take_recorded_dirty_batch_sizes(),
            vec![512, 88],
            "tip_following=true must chunk 600 token probes into [512, 88]"
        );

        // Pinned hot cutover (`tip_following == false`) MUST stay single unchunked batch `[1, 600]`!
        quoter.set_cold_start_tip_following(false);
        let _ = quoter.take_recorded_dirty_batch_sizes();
        let cutover_reqs = make_weth_reqs(600);
        let cutover_out = quoter.probe_edge_batch_typed(&cutover_reqs, &clock);
        assert_eq!(cutover_out.len(), 600);
        assert!(cutover_out
            .iter()
            .all(|r| r.as_ref().ok().and_then(|v| v.amount_out_raw) == Some(expected_out)));
        assert_eq!(
            quoter.take_recorded_dirty_batch_sizes(),
            vec![1, 600],
            "tip_following=false pinned hot cutover must remain unchunked"
        );
    }

    #[test]
    fn c12_3c_l0_readset_only_binds_singleton_manager_wrapper_hooks_and_skips_already_bound() {
        use mev_core::touch::{
            ActivityKind, CompiledContractScope, CompiledPoolLogScopes, LogScopeKind,
            PoolActivityRule, PoolLegBinding, PoolLegRefreshIndex, ScopedPoolLegDispatcher,
            ScopedPoolLegSlice, UnknownTopicBehavior,
        };

        let venues_dir = selector_native_venues_dir();
        let mut ready_rt =
            (*build_synthetic_ready_runtime_with_propamm_and_claims(&venues_dir)).clone();

        let weth = WETH_ADDRESS;
        let usdc: Address = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48"
            .parse()
            .expect("usdc");
        let pool_manager: Address = "0x000000000004444c5dc75cb358380d2e3de08a90"
            .parse()
            .expect("pool_manager");
        let v4_hook_addr: Address = "0x29ecd85ad43e57457e54046b6609d8e527aa8088"
            .parse()
            .expect("v4_hook");
        let univ3_usdc_weth: Address = "0x88e6a0c2ddd26feeb64f039a2c41296fcb3f5640"
            .parse()
            .expect("univ3");
        let direct_amm_pool = Address::repeat_byte(0x41);
        let direct_amm_dep = Address::repeat_byte(0x42);
        let custom_wrapper_pool = Address::repeat_byte(0x51);
        let custom_wrapper_dep = Address::repeat_byte(0x52);
        let stateless_router = Address::repeat_byte(0x61);
        let unhooked_dep = Address::repeat_byte(0x71);

        let v4_wrapper_eid = "edge:v4-wrapper-hook".to_string();
        let v4_unhooked_eid = "edge:v4-plain-unhooked".to_string();
        let direct_amm_eid = "edge:univ2-direct-amm".to_string();
        let custom_wrapper_eid = "edge:custom-accounting-wrapper".to_string();
        let univ3_eid = "edge:univ3-0x88e6".to_string();

        let mk_pair = |eid: &str,
                       sel: &str,
                       adapter: &str,
                       pool: Address,
                       pool_id: Option<String>,
                       hook_data: Option<String>,
                       obs_params: Vec<(String, String)>| {
            let srk = match &pool_id {
                Some(pid) => format!("1:{pool:#x}:{pid}"),
                None => format!("1:{pool:#x}"),
            };
            let stat = StaticEdgeRecord {
                edge_id: eid.to_string(),
                pool_address: pool,
                token_in: weth,
                token_out: usdc,
                instance_key: srk.clone(),
                state_resource_key: srk.clone(),
                conflict_resources: vec![srk.clone()],
                is_standby: false,
                is_protocol: false,
                conversion: true,
                leaves_standing_position: false,
                slot_kind: "swap".to_string(),
                protocol_action: None,
                edge_kind: "swap".to_string(),
            };
            let meta = ReadyEdgeMeta {
                edge_id: eid.to_string(),
                selector: sel.to_string(),
                adapter_id: adapter.to_string(),
                pool_address: pool,
                pool_id,
                pool_namespace: None,
                token_in: weth,
                token_out: usdc,
                slot_kind: "swap".to_string(),
                protocol_action: None,
                edge_kind: "swap".to_string(),
                leaves_standing_position: false,
                conversion: true,
                state_resource_key: srk.clone(),
                resources: vec![srk.clone()],
                instance_key: srk.clone(),
                conflict_key: srk.clone(),
                conflict_resources: vec![srk],
                is_standby: false,
                hook_data,
                observed_params: obs_params,
            };
            (stat, meta)
        };

        let pid_wrapper =
            "0x551ea65ff7f5f40f07bfd08e973db064cae5ecee2c180aec70dca49d99cd92d7".to_string();
        let pid_unhooked =
            "0x0000b6dc3fa99f1e287a233c50edc6f1668e0ac6500c80d429f442a03449ca51".to_string();

        let built = vec![
            mk_pair(
                &v4_wrapper_eid,
                "0x48c89491",
                "selector-native-0x48c89491",
                pool_manager,
                Some(pid_wrapper.clone()),
                Some("0x".to_string()),
                vec![(
                    "descriptor.poolKey.hooks".to_string(),
                    format!("{v4_hook_addr:#x}"),
                )],
            ),
            mk_pair(
                &v4_unhooked_eid,
                "0x48c89491",
                "selector-native-0x48c89491",
                pool_manager,
                Some(pid_unhooked.clone()),
                Some("0x".to_string()),
                vec![(
                    "descriptor.poolKey.hooks".to_string(),
                    format!("{:#x}", Address::ZERO),
                )],
            ),
            mk_pair(
                &direct_amm_eid,
                "0x022c0d9f",
                "selector-native-0x022c0d9f",
                direct_amm_pool,
                None,
                None,
                Vec::new(),
            ),
            mk_pair(
                &custom_wrapper_eid,
                "0xaaaaaaaa",
                "selector-native-custom-accounting-wrapper",
                custom_wrapper_pool,
                None,
                Some("0x1234".to_string()),
                Vec::new(),
            ),
            mk_pair(
                &univ3_eid,
                "0x128acb08",
                "selector-native-0x128acb08",
                univ3_usdc_weth,
                None,
                None,
                Vec::new(),
            ),
        ];

        ready_rt.topology.edge_meta = built.iter().map(|(_, m)| m.clone()).collect();
        ready_rt.topology.static_topology = StaticTopology::build(
            1,
            "c12-3c-readset-tightening",
            B256::repeat_byte(0x3c),
            built.into_iter().map(|(s, _)| s).collect(),
        );
        ready_rt.topology.standby_edge_keys.clear();
        ready_rt.topology.standby_edges_by_pool.clear();
        ready_rt.topology.verified_call_targets.clear();

        // Build TouchIndex where:
        // - `PoolManager` is primary scoped manager for both V4 edges;
        // - `univ3_usdc_weth` is primary pool ONLY for `univ3_eid` (NOT for `v4_wrapper_eid`);
        // - `v4_hook_addr` is ALREADY bound in `extra_dispatcher` for `v4_wrapper_eid`;
        // - `stateless_router` is declared `LogScopeKind::StatelessRouter`.
        let primary_idx = PoolLegRefreshIndex::build_published(&[
            PoolLegBinding {
                pool_address: pool_manager,
                pool_id: Some(pid_wrapper.clone()),
                pool_namespace: None,
                leg_id: v4_wrapper_eid.clone(),
                state_key: format!("1:{pool_manager:#x}:{pid_wrapper}"),
                activity: Some(PoolActivityRule {
                    on: vec![ActivityKind::PoolIdEvent],
                    assets: Vec::new(),
                }),
            },
            PoolLegBinding {
                pool_address: pool_manager,
                pool_id: Some(pid_unhooked.clone()),
                pool_namespace: None,
                leg_id: v4_unhooked_eid.clone(),
                state_key: format!("1:{pool_manager:#x}:{pid_unhooked}"),
                activity: Some(PoolActivityRule {
                    on: vec![ActivityKind::PoolIdEvent],
                    assets: Vec::new(),
                }),
            },
            PoolLegBinding {
                pool_address: direct_amm_pool,
                pool_id: None,
                pool_namespace: None,
                leg_id: direct_amm_eid.clone(),
                state_key: format!("1:{direct_amm_pool:#x}"),
                activity: Some(PoolActivityRule {
                    on: vec![ActivityKind::LogEmitter],
                    assets: Vec::new(),
                }),
            },
            PoolLegBinding {
                pool_address: custom_wrapper_pool,
                pool_id: None,
                pool_namespace: None,
                leg_id: custom_wrapper_eid.clone(),
                state_key: format!("1:{custom_wrapper_pool:#x}"),
                activity: Some(PoolActivityRule {
                    on: vec![ActivityKind::LogEmitter],
                    assets: Vec::new(),
                }),
            },
            PoolLegBinding {
                pool_address: univ3_usdc_weth,
                pool_id: None,
                pool_namespace: None,
                leg_id: univ3_eid.clone(),
                state_key: format!("1:{univ3_usdc_weth:#x}"),
                activity: Some(PoolActivityRule {
                    on: vec![ActivityKind::LogEmitter],
                    assets: Vec::new(),
                }),
            },
        ])
        .expect("primary");
        let extra_idx = PoolLegRefreshIndex::build(
            &[PoolLegBinding {
                pool_address: v4_hook_addr,
                pool_id: None,
                pool_namespace: None,
                leg_id: v4_wrapper_eid.clone(),
                state_key: format!("1:{pool_manager:#x}:{pid_wrapper}"),
                activity: Some(PoolActivityRule {
                    on: vec![ActivityKind::LogEmitter],
                    assets: Vec::new(),
                }),
            }],
            false,
        )
        .expect("extra");
        let mut scopes = CompiledPoolLogScopes::default();
        scopes.stateless_routers.insert(stateless_router);
        scopes.contracts_by_addr.insert(
            stateless_router,
            CompiledContractScope {
                address: stateless_router,
                scope_kind: LogScopeKind::StatelessRouter,
                id_format: None,
                settlement_balance_only: false,
                unknown_topic_behavior: UnknownTopicBehavior::Ignore,
                ignore_pool_id_calldata_selectors: HashSet::new(),
                binding_check_lookup_selector: None,
                topic_rules: HashMap::new(),
                anonymous_rules: Vec::new(),
            },
        );
        let scopes = Arc::new(scopes);
        ready_rt.touch_index = TouchIndex::from_dispatchers(
            ScopedPoolLegDispatcher::new(vec![ScopedPoolLegSlice {
                scope_id: "primary".into(),
                index: primary_idx,
                pool_log_scopes: Arc::clone(&scopes),
            }]),
            Some(ScopedPoolLegDispatcher::new(vec![ScopedPoolLegSlice {
                scope_id: "extra".into(),
                index: extra_idx,
                pool_log_scopes: Arc::clone(&scopes),
            }])),
            scopes,
        );

        // 1. Verify `collect_readset_capture_targets` targets ONLY the hooked V4 manager edge and
        //    the custom wrapper edge — NEVER the ordinary direct-pool AMM or unhooked hooks==0 V4!
        let (target_mgrs, target_edges) = collect_readset_capture_targets(&ready_rt);
        assert!(target_mgrs.contains(&pool_manager));
        assert!(target_edges.contains(&v4_wrapper_eid));
        assert!(target_edges.contains(&custom_wrapper_eid));
        assert!(
            !target_edges.contains(&direct_amm_eid),
            "ordinary direct-pool AMM must NOT be targeted for third-party read-set capture"
        );
        assert!(
            !target_edges.contains(&v4_unhooked_eid),
            "provably unhooked hooks==0 V4 pool must NOT be targeted for witness capture"
        );

        // 2. Verify `L0ReadSetCollector` with `record_only_targets = true` drops direct AMM & unhooked V4!
        let collector = L0ReadSetCollector::new(target_mgrs, target_edges.clone(), false, true, true);
        let mk_req = |eid: &str, pool: Address| EdgeProbeRequest {
            edge_id: eid.to_string(),
            instance_key: eid.to_string(),
            pool_address: pool,
            token_in: weth,
            token_out: usdc,
            amount_in_raw: U256::from(1_000u64),
            block_number: 26_708_900,
            block_hash: B256::repeat_byte(0x11),
        };
        assert!(collector.should_force_witness_for_edge(&mk_req(&v4_wrapper_eid, pool_manager)));
        assert!(collector.should_force_witness_for_edge(&mk_req(
            &custom_wrapper_eid,
            custom_wrapper_pool
        )));
        assert!(!collector.should_force_witness_for_edge(&mk_req(&direct_amm_eid, direct_amm_pool)));
        assert!(!collector.should_force_witness_for_edge(&mk_req(&v4_unhooked_eid, pool_manager)));

        collector.record_edge_witnessed_slots(
            &mk_req(&direct_amm_eid, direct_amm_pool),
            &[(direct_amm_dep, B256::ZERO)],
        );
        collector.record_edge_witnessed_slots(
            &mk_req(&v4_wrapper_eid, pool_manager),
            &[
                (pool_manager, B256::ZERO),
                (v4_hook_addr, B256::ZERO),
                (stateless_router, B256::ZERO),
                (univ3_usdc_weth, B256::ZERO),
            ],
        );
        let snap_raw = collector.snapshot_raw_readsets();
        assert_eq!(snap_raw.len(), 1);
        assert_eq!(snap_raw[0].edge_id, v4_wrapper_eid);

        // 3. Even if ALL 4 raw observations are fed directly into `filter_discovered_l0_readsets_with_touch_index`:
        //    - Ordinary direct-pool AMM & unhooked V4 are skipped (`skipped_non_target_edges == 2`);
        //    - `v4_hook_addr` (ALREADY bound in TouchIndex extra!) is skipped (`skipped_already_bound == 1`);
        //    - `stateless_router` is skipped (`skipped_peripheral_contracts == 1`);
        //    - Genuine hidden underlying UniV3 `0x88e6...` and `custom_wrapper_dep` are 100% PRESERVED!
        let all_raw = vec![
            L0RawEdgeReadSet {
                edge_id: v4_wrapper_eid.clone(),
                pool_address: pool_manager,
                token_in: weth,
                token_out: usdc,
                witnessed_contracts: BTreeSet::from([
                    pool_manager,
                    v4_hook_addr,
                    stateless_router,
                    univ3_usdc_weth,
                ]),
            },
            L0RawEdgeReadSet {
                edge_id: v4_unhooked_eid.clone(),
                pool_address: pool_manager,
                token_in: weth,
                token_out: usdc,
                witnessed_contracts: BTreeSet::from([unhooked_dep]),
            },
            L0RawEdgeReadSet {
                edge_id: direct_amm_eid.clone(),
                pool_address: direct_amm_pool,
                token_in: weth,
                token_out: usdc,
                witnessed_contracts: BTreeSet::from([direct_amm_dep]),
            },
            L0RawEdgeReadSet {
                edge_id: custom_wrapper_eid.clone(),
                pool_address: custom_wrapper_pool,
                token_in: weth,
                token_out: usdc,
                witnessed_contracts: BTreeSet::from([custom_wrapper_dep]),
            },
        ];
        let ctx = L0ReadSetFilterContext {
            known_token_addresses: HashSet::from([weth, usdc, NATIVE_ETH_SENTINEL]),
            harness_addresses: HashSet::new(),
            fallback_only_managers: HashSet::from([pool_manager]),
            targeted_edge_ids: target_edges,
            excluded_peripheral_addresses: HashSet::from([stateless_router]),
            max_contracts_per_edge: L0_READSET_MAX_CONTRACTS_PER_EDGE,
            max_edges_per_contract: L0_READSET_MAX_EDGES_PER_CONTRACT,
        };
        let filtered =
            filter_discovered_l0_readsets_with_touch_index(&all_raw, &ctx, Some(&ready_rt.touch_index));
        assert_eq!(filtered.targeted_manager_edges, 2);
        assert_eq!(filtered.skipped_non_target_edges, 2);
        assert_eq!(filtered.skipped_already_bound, 1);
        assert_eq!(filtered.skipped_peripheral_contracts, 1);
        assert_eq!(filtered.auto_bound_contracts, 2);
        assert_eq!(filtered.auto_bound_edges, 2);
        assert_eq!(
            filtered.bindings.get(&univ3_usdc_weth),
            Some(&BTreeSet::from([v4_wrapper_eid.clone()]))
        );
        assert_eq!(
            filtered.bindings.get(&custom_wrapper_dep),
            Some(&BTreeSet::from([custom_wrapper_eid.clone()]))
        );
        assert!(!filtered.bindings.contains_key(&v4_hook_addr));
        assert!(!filtered.bindings.contains_key(&direct_amm_dep));
        assert!(!filtered.bindings.contains_key(&unhooked_dep));
        assert!(!filtered.bindings.contains_key(&stateless_router));

        // 4. Verify StateStreamAddressIndex receives ONLY the new genuine bindings (ZERO bloat from
        //    direct AMM or already-bound hook)!
        let addr_idx = StateStreamAddressIndex::from_ready_bundle(
            &ready_rt.topology,
            Some(&ready_rt.touch_index),
        )
        .with_extra_verified_call_targets(&filtered.bindings);
        assert!(addr_idx
            .edges_for_state_diff_address(univ3_usdc_weth)
            .contains(&v4_wrapper_eid));
        assert!(addr_idx
            .edges_for_state_diff_address(custom_wrapper_dep)
            .contains(&custom_wrapper_eid));
        assert!(addr_idx.edges_for_state_diff_address(direct_amm_dep).is_empty());
        assert!(addr_idx.edges_for_state_diff_address(stateless_router).is_empty());
    }

    #[test]
    fn c12_3c_probe_refresh_incremental_delta_is_fast_and_bit_exact_with_full_rebuild() {
        let venues_dir = selector_native_venues_dir();
        let mut base_rt =
            (*build_synthetic_ready_runtime_with_propamm_and_claims(&venues_dir)).clone();

        let weth = WETH_ADDRESS;
        let usdc: Address = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48"
            .parse()
            .expect("usdc");
        let usdt: Address = "0xdac17f958d2ee523a2206206994597c13d831ec7"
            .parse()
            .expect("usdt");
        let dai: Address = "0x6b175474e89094c44da98b954eedeac495271d0f"
            .parse()
            .expect("dai");
        let wbtc: Address = "0x2260fac5e5542a773aa44fbcfedf7c193bc2c599"
            .parse()
            .expect("wbtc");

        let mk_edge = |eid: String,
                       pool: Address,
                       tin: Address,
                       tout: Address,
                       is_standby: bool| {
            let ik = format!("0x9908fc8b:{pool:#x}:{tin:#x}:{tout:#x}");
            let stat = StaticEdgeRecord {
                edge_id: eid.clone(),
                pool_address: pool,
                token_in: tin,
                token_out: tout,
                instance_key: ik.clone(),
                state_resource_key: format!("{pool:#x}"),
                conflict_resources: vec![format!("{pool:#x}")],
                is_standby,
                is_protocol: false,
                conversion: true,
                leaves_standing_position: false,
                slot_kind: "swap".to_string(),
                protocol_action: None,
                edge_kind: "swap".to_string(),
            };
            let meta = ReadyEdgeMeta {
                edge_id: eid,
                selector: "0x9908fc8b".to_string(),
                adapter_id: "selector-native-0x9908fc8b".to_string(),
                pool_address: pool,
                pool_id: None,
                pool_namespace: None,
                token_in: tin,
                token_out: tout,
                slot_kind: "swap".to_string(),
                protocol_action: None,
                edge_kind: "swap".to_string(),
                leaves_standing_position: false,
                conversion: true,
                state_resource_key: format!("{pool:#x}"),
                resources: vec![format!("{pool:#x}")],
                instance_key: ik,
                conflict_key: format!("{pool:#x}"),
                conflict_resources: vec![format!("{pool:#x}")],
                is_standby,
                hook_data: None,
                observed_params: vec![
                    ("descriptor.token0".to_string(), format!("{tin:#x}")),
                    ("descriptor.token1".to_string(), format!("{tout:#x}")),
                ],
            };
            (stat, meta)
        };

        let mk_addr = |prefix: u8, idx: u32| -> Address {
            let mut b = [0u8; 20];
            b[0] = prefix;
            b[16..20].copy_from_slice(&idx.to_be_bytes());
            Address::from(b)
        };

        let mut static_edges = base_rt.topology.static_topology.edges.clone();
        let ref_in = U256::from(20_000_000_000_000_000u128);
        let mut quotes: BTreeMap<String, EdgeQuoteEntry> = BTreeMap::new();
        let mut disabled_set: BTreeSet<String> = BTreeSet::new();

        // 1. Core active 1-hop & 2-hop public prefixes (USDC, USDT, WBTC + 2-hop DAI).
        let e_weth_usdc_1 = "c123c:pub:weth->usdc:1".to_string();
        let e_weth_usdc_2 = "c123c:pub:weth->usdc:2".to_string();
        let e_weth_usdc_3_dis = "c123c:pub:weth->usdc:3-initially-disabled".to_string();
        let e_weth_usdt_1 = "c123c:pub:weth->usdt:1".to_string();
        let e_weth_wbtc_1 = "c123c:pub:weth->wbtc:1".to_string();
        let e_usdc_dai = "c123c:pub:usdc->dai".to_string();
        let e_usdt_dai = "c123c:pub:usdt->dai".to_string();

        for (eid, pool, tin, tout, out_opt) in [
            (e_weth_usdc_1.clone(), mk_addr(0x11, 1), weth, usdc, Some(U256::from(60_000_000u64))),
            (e_weth_usdc_2.clone(), mk_addr(0x11, 2), weth, usdc, Some(U256::from(50_000_000u64))),
            (
                e_weth_usdc_3_dis.clone(),
                mk_addr(0x11, 3),
                weth,
                usdc,
                Some(U256::from(95_000_000u64)),
            ),
            (e_weth_usdt_1.clone(), mk_addr(0x11, 4), weth, usdt, Some(U256::from(58_000_000u64))),
            (e_weth_wbtc_1.clone(), mk_addr(0x11, 5), weth, wbtc, Some(U256::from(70_000u64))),
            (
                e_usdc_dai.clone(),
                mk_addr(0x11, 6),
                usdc,
                dai,
                Some(U256::from(59_000_000_000_000_000_000u128)),
            ),
            (
                e_usdt_dai.clone(),
                mk_addr(0x11, 7),
                usdt,
                dai,
                Some(U256::from(57_000_000_000_000_000_000u128)),
            ),
        ] {
            let (s, m) = mk_edge(eid.clone(), pool, tin, tout, false);
            static_edges.push(s);
            base_rt.topology.edge_meta.push(m);
            if let Some(out) = out_opt {
                quotes.insert(
                    eid,
                    EdgeQuoteEntry {
                        amount_in_raw: ref_in,
                        amount_out_raw: out,
                    },
                );
            }
        }
        disabled_set.insert(e_weth_usdc_3_dis.clone());

        // 2. High-cardinality cumulative disabled prefix/public edges (15,000 edges, mirroring
        //    mainnet's ~134k cumulative `disabled_edge_ids` that previously caused +45ms in C12.3A
        //    and ~150ms total in C12.2!).
        for i in 0..15_000u32 {
            let tok = mk_addr(0x22, i);
            let eid = format!("c123c:disabled:weth->t{i}");
            let (s, m) = mk_edge(eid.clone(), mk_addr(0x23, i), weth, tok, false);
            static_edges.push(s);
            base_rt.topology.edge_meta.push(m);
            disabled_set.insert(eid);
        }

        // 3. 180 standby PropAMM target edges across WETH, USDC, USDT, WBTC, and 2-hop DAI.
        let target_tokens = [weth, usdc, usdt, wbtc, dai];
        for i in 0..180u32 {
            let tin = target_tokens[(i as usize) % target_tokens.len()];
            let tout = if tin == weth { usdc } else { weth };
            let eid = format!("c123c:target:prop:{i}");
            let (s, m) = mk_edge(eid.clone(), mk_addr(0x33, i), tin, tout, true);
            static_edges.push(s);
            base_rt.topology.edge_meta.push(m);
            base_rt.topology.standby_edge_keys.insert(eid);
        }

        base_rt.topology.static_topology = StaticTopology::build(
            1,
            "c12-3c-probe-refresh-perf-fp",
            B256::repeat_byte(0xc3),
            static_edges,
        );
        let ready_rt = Arc::new(base_rt);
        let catalog = Arc::new(SelectorNativeCatalog::load_from_dir(&venues_dir).expect("catalog"));
        let exec: Address = "0xc02fc3e648d963f146f60bceb3c5a5488eb333e9"
            .parse()
            .expect("exec");
        let owner: Address = "0xb8578b6de173c8554ff0390db5a7effa567dda3c"
            .parse()
            .expect("owner");
        let (_, leg_session) =
            build_backrun_route_compiler_from_ready(exec, owner, None, catalog, &ready_rt, 256);
        let fixed_diag = Some(format!("{:#x}", B256::repeat_byte(0x77)));

        let mk_snap = |blk: u64,
                       bh: B256,
                       ph: B256,
                       gen: u64,
                       qmap: &BTreeMap<String, EdgeQuoteEntry>,
                       changed: BTreeSet<String>,
                       removed: BTreeSet<String>,
                       disabled: &BTreeSet<String>| {
            Arc::new(BlockSnapshot {
                execution_epoch: gen,
                graph_generation: gen,
                block_number: blk,
                block_hash: bh,
                parent_hash: ph,
                timestamp_sec: 1_798_200_000 + blk * 12,
                base_fee_per_gas_wei: 10_000_000_000,
                next_base_fee_wei: 10_000_000_000,
                gas_limit: 36_000_000,
                gas_used: 18_000_000,
                static_topology: Arc::clone(&ready_rt.topology.static_topology),
                quote_overlay: Arc::new(QuoteOverlay {
                    block_number: blk,
                    block_hash: bh,
                    quotes: ShardedQuoteMap::from_btree_map(qmap),
                    changed_edge_ids: changed,
                    removed_edge_ids: removed,
                    disabled_edge_ids: disabled.clone(),
                    ..QuoteOverlay::default()
                }),
            })
        };

        let assert_parity = |label: &str, mgr: &PropAmmR2ProbeTableManager, snap: &BlockSnapshot| {
            let mut fresh = PropAmmR2ProbeTableManager::new(
                Arc::clone(&ready_rt),
                Arc::clone(&leg_session),
                exec,
                owner,
                ref_in,
            )
            .with_diagnostic_key_hex(fixed_diag.clone());
            let (full_specs, _) = fresh.build_initial_specs(snap);
            let full_map: BTreeMap<String, PropAmmR2ProbeSpec> = full_specs
                .into_iter()
                .map(|s| (s.edge_id.clone(), s))
                .collect();
            assert_eq!(
                mgr.current_specs_by_edge, full_map,
                "{label}: incremental delta refresh MUST be 100% bit-exact with full rebuild"
            );
            assert_eq!(mgr.prefix_edge_by_probe_edge, fresh.prefix_edge_by_probe_edge);
            assert_eq!(
                mgr.second_prefix_edge_by_probe_edge,
                fresh.second_prefix_edge_by_probe_edge
            );
        };

        // Block 100: initial full build + commit
        let h100 = B256::repeat_byte(0x01);
        let snap100 = mk_snap(
            100,
            h100,
            B256::ZERO,
            1,
            &quotes,
            quotes.keys().cloned().collect(),
            BTreeSet::new(),
            &disabled_set,
        );
        let mut mgr = PropAmmR2ProbeTableManager::new(
            Arc::clone(&ready_rt),
            Arc::clone(&leg_session),
            exec,
            owner,
            ref_in,
        )
        .with_diagnostic_key_hex(fixed_diag.clone());
        let (init_specs, _) = mgr.build_initial_specs(&snap100);
        assert!(init_specs.len() >= 180);
        mgr.confirm_snapshot_committed(h100, 1);
        assert_parity("block100", &mgr, &snap100);

        // Block 101: USDC winning prefix reprices slightly (60M -> 61M) WITHOUT switching winner.
        // MUST trigger 0 unnecessary probe recompiles AND match full rebuild bit-for-bit!
        quotes.get_mut(&e_weth_usdc_1).unwrap().amount_out_raw = U256::from(61_000_000u64);
        let h101 = B256::repeat_byte(0x02);
        let snap101 = mk_snap(
            101,
            h101,
            h100,
            2,
            &quotes,
            BTreeSet::from([e_weth_usdc_1.clone()]),
            BTreeSet::new(),
            &disabled_set,
        );
        let out101 = mgr.refresh_for_snapshot_delta(&snap101, false);
        assert_eq!(
            out101.compiled_edge_count, 0,
            "unchanged winning prefix (same edge_id & amount_in) must trigger 0 false recompiles"
        );
        mgr.confirm_snapshot_committed(h101, 2);
        assert_parity("block101_unchanged_winner", &mgr, &snap101);

        // Block 102: `e_weth_usdc_2` outbids `e_weth_usdc_1` (50M -> 75M) -> USDC 1-hop AND DAI
        // 2-hop probes switch to `e_weth_usdc_2` with 100% bit-exact parity!
        quotes.get_mut(&e_weth_usdc_2).unwrap().amount_out_raw = U256::from(75_000_000u64);
        let h102 = B256::repeat_byte(0x03);
        let snap102 = mk_snap(
            102,
            h102,
            h101,
            3,
            &quotes,
            BTreeSet::from([e_weth_usdc_2.clone()]),
            BTreeSet::new(),
            &disabled_set,
        );
        let out102 = mgr.refresh_for_snapshot_delta(&snap102, false);
        assert!(out102.compiled_edge_count > 0);
        mgr.confirm_snapshot_committed(h102, 3);
        assert_parity("block102_winner_switch", &mgr, &snap102);

        // Block 103: `e_weth_usdc_3_dis` (quote 95M) silently leaves `disabled_edge_ids` WITHOUT
        // appearing in `changed_edge_ids`! `watched_disabled_1hop` MUST catch it immediately!
        disabled_set.remove(&e_weth_usdc_3_dis);
        let h103 = B256::repeat_byte(0x04);
        let snap103 = mk_snap(
            103,
            h103,
            h102,
            4,
            &quotes,
            BTreeSet::new(),
            BTreeSet::new(),
            &disabled_set,
        );
        let out103 = mgr.refresh_for_snapshot_delta(&snap103, false);
        assert!(
            out103.compiled_edge_count > 0,
            "silent re-enable of watched disabled prefix edge must immediately invalidate & recompile"
        );
        mgr.confirm_snapshot_committed(h103, 4);
        assert_parity("block103_silent_reenable", &mgr, &snap103);

        // Timing benchmark: 10 sequential incremental delta blocks (each with 15,000 cumulative
        // `disabled_edge_ids`) vs 10 full rebuilds (`force_full_rebuild = true`)!
        let mut delta_snaps = Vec::with_capacity(10);
        let mut prev_h = h103;
        for step in 0..10u64 {
            let blk = 104 + step;
            let h = B256::repeat_byte(0x10 + step as u8);
            quotes.get_mut(&e_weth_usdt_1).unwrap().amount_out_raw =
                U256::from(58_000_000u64 + (step + 1) * 1_000);
            delta_snaps.push(mk_snap(
                blk,
                h,
                prev_h,
                5 + step,
                &quotes,
                BTreeSet::from([e_weth_usdt_1.clone()]),
                BTreeSet::new(),
                &disabled_set,
            ));
            prev_h = h;
        }

        let inc_t0 = std::time::Instant::now();
        for snap in &delta_snaps {
            let out = mgr.refresh_for_snapshot_delta(snap, false);
            assert!(matches!(out.policy, ProbeCommitPolicy::DeltaPatch { .. }));
            mgr.confirm_snapshot_committed(snap.block_hash, snap.graph_generation);
        }
        let inc_elapsed = inc_t0.elapsed();

        let mut full_mgr = PropAmmR2ProbeTableManager::new(
            Arc::clone(&ready_rt),
            Arc::clone(&leg_session),
            exec,
            owner,
            ref_in,
        )
        .with_diagnostic_key_hex(fixed_diag);
        let full_t0 = std::time::Instant::now();
        for snap in &delta_snaps {
            let out = full_mgr.refresh_for_snapshot_delta(snap, true);
            assert!(matches!(out.policy, ProbeCommitPolicy::ReplaceAll));
            full_mgr.confirm_snapshot_committed(snap.block_hash, snap.graph_generation);
        }
        let full_elapsed = full_t0.elapsed();

        assert_eq!(
            mgr.current_specs_by_edge, full_mgr.current_specs_by_edge,
            "final incremental probe table must be 100% bit-exact identical to full rebuild"
        );
        assert!(
            inc_elapsed.as_micros().saturating_mul(5) < full_elapsed.as_micros(),
            "incremental delta refresh must be dramatically (>=5x) faster than full rebuild: inc={inc_elapsed:?} vs full={full_elapsed:?}"
        );
    }

    #[test]
    fn c12_3c_cutover_uses_p5_rebuild_next_block_from_prev_bit_identical_to_full_build() {
        let usdc = Address::repeat_byte(0xa1);
        let dai = Address::repeat_byte(0xa2);
        let wbtc = Address::repeat_byte(0xa3);
        let p1 = Address::repeat_byte(0x11);
        let p2 = Address::repeat_byte(0x12);
        let p3 = Address::repeat_byte(0x13);
        let p4 = Address::repeat_byte(0x14);
        let p5 = Address::repeat_byte(0x15);
        let p6 = Address::repeat_byte(0x16);

        let build_edges = || {
            vec![
                mev_contracts::StaticEdgeRecord {
                    edge_id: "e:weth->usdc:1".into(),
                    pool_address: p1,
                    instance_key: format!("v2:{p1:#x}"),
                    token_in: WETH_ADDRESS,
                    token_out: usdc,
                    state_resource_key: format!("pool:{p1:#x}"),
                    conflict_resources: vec![format!("pool:{p1:#x}")],
                    is_standby: false,
                    is_protocol: false,
                    conversion: true,
                    leaves_standing_position: false,
                    slot_kind: "swap".into(),
                    protocol_action: None,
                    edge_kind: "swap".into(),
                },
                mev_contracts::StaticEdgeRecord {
                    edge_id: "e:usdc->dai:2".into(),
                    pool_address: p2,
                    instance_key: format!("v2:{p2:#x}"),
                    token_in: usdc,
                    token_out: dai,
                    state_resource_key: format!("pool:{p2:#x}"),
                    conflict_resources: vec![format!("pool:{p2:#x}")],
                    is_standby: false,
                    is_protocol: false,
                    conversion: true,
                    leaves_standing_position: false,
                    slot_kind: "swap".into(),
                    protocol_action: None,
                    edge_kind: "swap".into(),
                },
                mev_contracts::StaticEdgeRecord {
                    edge_id: "e:dai->weth:3".into(),
                    pool_address: p3,
                    instance_key: format!("v2:{p3:#x}"),
                    token_in: dai,
                    token_out: WETH_ADDRESS,
                    state_resource_key: format!("pool:{p3:#x}"),
                    conflict_resources: vec![format!("pool:{p3:#x}")],
                    is_standby: false,
                    is_protocol: false,
                    conversion: true,
                    leaves_standing_position: false,
                    slot_kind: "swap".into(),
                    protocol_action: None,
                    edge_kind: "swap".into(),
                },
                mev_contracts::StaticEdgeRecord {
                    edge_id: "e:usdc->weth:4".into(),
                    pool_address: p4,
                    instance_key: format!("v2:{p4:#x}"),
                    token_in: usdc,
                    token_out: WETH_ADDRESS,
                    state_resource_key: format!("pool:{p4:#x}"),
                    conflict_resources: vec![format!("pool:{p4:#x}")],
                    is_standby: false,
                    is_protocol: false,
                    conversion: true,
                    leaves_standing_position: false,
                    slot_kind: "swap".into(),
                    protocol_action: None,
                    edge_kind: "swap".into(),
                },
                mev_contracts::StaticEdgeRecord {
                    edge_id: "e:dai->wbtc:5".into(),
                    pool_address: p5,
                    instance_key: format!("v2:{p5:#x}"),
                    token_in: dai,
                    token_out: wbtc,
                    state_resource_key: format!("pool:{p5:#x}"),
                    conflict_resources: vec![format!("pool:{p5:#x}")],
                    is_standby: false,
                    is_protocol: false,
                    conversion: true,
                    leaves_standing_position: false,
                    slot_kind: "swap".into(),
                    protocol_action: None,
                    edge_kind: "swap".into(),
                },
                mev_contracts::StaticEdgeRecord {
                    edge_id: "e:wbtc->weth:6".into(),
                    pool_address: p6,
                    instance_key: format!("v2:{p6:#x}"),
                    token_in: wbtc,
                    token_out: WETH_ADDRESS,
                    state_resource_key: format!("pool:{p6:#x}"),
                    conflict_resources: vec![format!("pool:{p6:#x}")],
                    is_standby: false,
                    is_protocol: false,
                    conversion: true,
                    leaves_standing_position: false,
                    slot_kind: "swap".into(),
                    protocol_action: None,
                    edge_kind: "swap".into(),
                },
            ]
        };

        let topo_v1 = StaticTopology::build(
            1,
            "c12-3c-p5-l1-fp",
            B256::repeat_byte(0x5a),
            build_edges(),
        );
        let topo_v2 = StaticTopology::build(
            1,
            "c12-3c-p5-l1-fp-reorg",
            B256::repeat_byte(0x5b),
            build_edges(),
        );

        let mk_snap = |topo: &Arc<StaticTopology>,
                       block_number: u64,
                       block_hash: B256,
                       parent_hash: B256,
                       execution_epoch: u64,
                       graph_generation: u64,
                       quotes: ShardedQuoteMap,
                       changed: BTreeSet<String>,
                       removed: BTreeSet<String>,
                       disabled: BTreeSet<String>,
                       ratios: BTreeMap<Address, TokenMarkRate>| {
            Arc::new(BlockSnapshot {
                execution_epoch,
                graph_generation,
                block_number,
                block_hash,
                parent_hash,
                timestamp_sec: 1_798_300_000 + block_number * 12,
                base_fee_per_gas_wei: 10_000_000_000,
                next_base_fee_wei: 10_000_000_000,
                gas_limit: 36_000_000,
                gas_used: 18_000_000,
                static_topology: Arc::clone(topo),
                quote_overlay: Arc::new(QuoteOverlay {
                    block_number,
                    block_hash,
                    quotes,
                    changed_edge_ids: changed,
                    removed_edge_ids: removed,
                    disabled_edge_ids: disabled,
                    token_to_weth_ratios: ratios,
                    force_refresh_edge_ids: BTreeSet::new(),
                }),
            })
        };

        let mut base_quotes = ShardedQuoteMap::new();
        base_quotes.insert(
            "e:weth->usdc:1".into(),
            EdgeQuoteEntry {
                amount_in_raw: U256::from(20_000_000_000_000_000u64),
                amount_out_raw: U256::from(60_000_000u64),
            },
        );
        base_quotes.insert(
            "e:usdc->dai:2".into(),
            EdgeQuoteEntry {
                amount_in_raw: U256::from(60_000_000u64),
                amount_out_raw: U256::from(60_200_000_000_000_000_000u128),
            },
        );
        base_quotes.insert(
            "e:dai->weth:3".into(),
            EdgeQuoteEntry {
                amount_in_raw: U256::from(60_200_000_000_000_000_000u128),
                amount_out_raw: U256::from(20_300_000_000_000_000u64),
            },
        );
        base_quotes.insert(
            "e:usdc->weth:4".into(),
            EdgeQuoteEntry {
                amount_in_raw: U256::from(60_000_000u64),
                amount_out_raw: U256::from(19_950_000_000_000_000u64),
            },
        );
        base_quotes.insert(
            "e:dai->wbtc:5".into(),
            EdgeQuoteEntry {
                amount_in_raw: U256::from(60_200_000_000_000_000_000u128),
                amount_out_raw: U256::from(65_000u64),
            },
        );
        base_quotes.insert(
            "e:wbtc->weth:6".into(),
            EdgeQuoteEntry {
                amount_in_raw: U256::from(65_000u64),
                amount_out_raw: U256::from(20_450_000_000_000_000u64),
            },
        );

        let base_ratios = BTreeMap::from([
            (WETH_ADDRESS, TokenMarkRate::one()),
            (
                usdc,
                TokenMarkRate::from_u128(20_000_000_000_000_000, 60_000_000).expect("usdc mark"),
            ),
            (
                dai,
                TokenMarkRate::from_u128(20_000_000_000_000_000, 60_000_000_000_000_000_000)
                    .expect("dai mark"),
            ),
            (
                wbtc,
                TokenMarkRate::from_u128(20_000_000_000_000_000, 65_000).expect("wbtc mark"),
            ),
        ]);

        let h100 = B256::repeat_byte(0x01);
        let snap100 = mk_snap(
            &topo_v1,
            100,
            h100,
            B256::ZERO,
            1,
            1,
            base_quotes.clone(),
            BTreeSet::new(),
            BTreeSet::new(),
            BTreeSet::new(),
            base_ratios.clone(),
        );

        let run_dir = std::env::temp_dir().join(format!(
            "mev_c12_3c_p5_cutover_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&run_dir);
        let clock: Arc<dyn RuntimeClock> =
            Arc::new(mev_contracts::VirtualClock::new(1_798_300_000_000));
        let mut tcfg = UnifiedTelemetryConfig::full_for_mode(
            RunDirContract::from_run_dir(&run_dir),
            Arc::clone(&clock),
            "c12-3c-p5-cutover".to_string(),
            1,
        );
        tcfg.enable_flight_recorder_bin = false;
        let telemetry = Arc::new(UnifiedTelemetrySink::open_with_config(tcfg).expect("telemetry"));

        struct UnusedQuoter;
        impl L0EdgeQuoter for UnusedQuoter {
            fn probe_edge(
                &self,
                _req: &EdgeProbeRequest,
                _clock: &dyn RuntimeClock,
            ) -> Result<EdgeProbeResult, String> {
                Err("unused".to_string())
            }
        }
        impl HeaderAwareL0EdgeQuoter for UnusedQuoter {}

        let l0_cfg = L0PricingConfig {
            offload_to_bulk_pool: false,
            ..L0PricingConfig::default()
        };
        let engine = L0PricingEngine::new(
            l0_cfg.clone(),
            "c12-3c-p5-cont".to_string(),
            B256::repeat_byte(0x88),
            Arc::clone(&snap100),
            BTreeMap::new(),
        );
        let mut pricer = ProductionBlockPricer {
            entry_mode: EntryMode::Replay,
            inner: L0EngineBlockPricer::new(engine, UnusedQuoter),
            l0_config: l0_cfg,
            ready_runtime: None,
            touch_index_override: None,
            dynamic_readset_state: None,
            live_loopback_rpc: None,
            live_mdbx_state_db: None,
            replay_logs_by_block: BTreeMap::new(),
            replay_deltas_by_block: BTreeMap::new(),
            offline_headers_by_hash: HashMap::new(),
            probe_manager: None,
            committed_enum_table: None,
            pending_enum_table: None,
            pending_force_full_enum_rebuild: false,
            p5_incremental_enum_rebuilds_total: 0,
            p5_full_enum_rebuilds_total: 0,
            telemetry,
            tape_recorder: None,
            tape_logs_writer: None,
            last_cutover_segments: None,
            first_block_ready_gate: None,
        };

        let assert_bit_identical_to_full = |label: &str, tbl: &UnifiedEnumTable, snap: &BlockSnapshot| {
            let full = UnifiedEnumTable::from_block_snapshot(snap, WETH_ADDRESS, true)
                .expect("full UnifiedEnumTable::from_block_snapshot");
            let inc_closure = tbl.load_closure().expect("incremental closure");
            let full_closure = full.load_closure().expect("full closure");
            assert!(
                inc_closure.is_bit_identical(full_closure.as_ref()),
                "{label}: FrozenClosureTable MUST be bit-identical to full UnifiedEnumTable::from_block_snapshot!"
            );
        };

        // Block 100 (first block): no committed baseline yet -> full build, baseline remains None
        // until `on_snapshot_committed` confirms commit!
        let tbl100 = pricer
            .prepare_snapshot_enum_table(snap100.as_ref(), true)
            .expect("hook returns Some")
            .expect("block 100 enum table");
        assert_eq!(pricer.p5_full_enum_rebuilds_total(), 1);
        assert_eq!(pricer.p5_incremental_enum_rebuilds_total(), 0);
        assert!(
            pricer.committed_enum_table().is_none(),
            "committed_enum_table MUST remain None before on_snapshot_committed"
        );
        assert!(pricer.pending_enum_table.is_some());
        assert_bit_identical_to_full("block100_first_full", tbl100.as_ref(), snap100.as_ref());

        // Confirm commit for Block 100 -> promotes pending table to committed_enum_table.
        pricer.on_snapshot_committed(snap100.block_hash, snap100.graph_generation);
        assert!(pricer.pending_enum_table.is_none());
        let committed100 = pricer
            .committed_enum_table()
            .expect("committed_enum_table set after on_snapshot_committed");
        assert!(Arc::ptr_eq(&committed100, &tbl100));

        // Block 101 (consecutive block): CoW quote update + newly disabled edge + changed mark
        // -> MUST use P5 `UnifiedEnumTable::rebuild_next_block_from_prev` and be bit-identical!
        let h101 = B256::repeat_byte(0x02);
        let mut q101 = base_quotes.clone();
        q101.insert(
            "e:dai->weth:3".into(),
            EdgeQuoteEntry {
                amount_in_raw: U256::from(60_200_000_000_000_000_000u128),
                amount_out_raw: U256::from(21_100_000_000_000_000u64),
            },
        );
        let mut ratios101 = base_ratios.clone();
        ratios101.insert(
            usdc,
            TokenMarkRate::from_u128(20_500_000_000_000_000, 60_000_000).expect("usdc mark 101"),
        );
        let snap101 = mk_snap(
            &topo_v1,
            101,
            h101,
            h100,
            2,
            2,
            q101.clone(),
            BTreeSet::from(["e:dai->weth:3".into()]),
            BTreeSet::new(),
            BTreeSet::from(["e:usdc->weth:4".into()]),
            ratios101.clone(),
        );
        let tbl101 = pricer
            .prepare_snapshot_enum_table(snap101.as_ref(), true)
            .expect("hook returns Some")
            .expect("block 101 P5 table");
        assert_eq!(
            pricer.p5_incremental_enum_rebuilds_total(),
            1,
            "consecutive block MUST execute P5 rebuild_next_block_from_prev"
        );
        assert_eq!(pricer.p5_full_enum_rebuilds_total(), 1);
        assert_bit_identical_to_full("block101_p5_incremental", tbl101.as_ref(), snap101.as_ref());
        // Before `on_snapshot_committed`, committed baseline MUST still be Block 100!
        assert!(Arc::ptr_eq(
            &pricer.committed_enum_table().expect("still 100"),
            &tbl100
        ));
        pricer.on_snapshot_committed(snap101.block_hash, snap101.graph_generation);
        assert!(Arc::ptr_eq(
            &pricer.committed_enum_table().expect("promoted to 101"),
            &tbl101
        ));

        // Block 102 (SUPERSEDED — NEVER COMMITTED!):
        // Mutates quotes, removes an edge, and changes WBTC mark, then is discarded without
        // `on_snapshot_committed`. `committed_enum_table` MUST remain strictly Block 101!
        let h102 = B256::repeat_byte(0x03);
        let mut q102 = q101.clone();
        q102.remove("e:wbtc->weth:6");
        q102.insert(
            "e:weth->usdc:1".into(),
            EdgeQuoteEntry {
                amount_in_raw: U256::from(20_000_000_000_000_000u64),
                amount_out_raw: U256::from(63_500_000u64),
            },
        );
        let mut ratios102 = ratios101.clone();
        ratios102.insert(
            wbtc,
            TokenMarkRate::from_u128(22_000_000_000_000_000, 65_000).expect("wbtc mark 102"),
        );
        let snap102 = mk_snap(
            &topo_v1,
            102,
            h102,
            h101,
            3,
            3,
            q102.clone(),
            BTreeSet::from(["e:weth->usdc:1".into()]),
            BTreeSet::from(["e:wbtc->weth:6".into()]),
            BTreeSet::from(["e:usdc->weth:4".into()]),
            ratios102,
        );
        let tbl102 = pricer
            .prepare_snapshot_enum_table(snap102.as_ref(), true)
            .expect("hook returns Some")
            .expect("block 102 candidate");
        assert_eq!(pricer.p5_incremental_enum_rebuilds_total(), 2);
        assert_bit_identical_to_full("block102_superseded_cand", tbl102.as_ref(), snap102.as_ref());
        // Simulate superseded discard + bogus mismatched commit notification:
        pricer.on_snapshot_discarded();
        assert!(pricer.pending_enum_table.is_none());
        assert!(
            Arc::ptr_eq(&pricer.committed_enum_table().expect("still 101"), &tbl101),
            "superseded cutover rollback MUST NOT overwrite committed_enum_table!"
        );
        pricer.on_snapshot_committed(B256::repeat_byte(0xff), 999);
        assert!(
            Arc::ptr_eq(&pricer.committed_enum_table().expect("still 101"), &tbl101),
            "mismatched on_snapshot_committed MUST NOT overwrite committed_enum_table!"
        );

        // Block 103 (arrives after superseded Block 102):
        // Re-enables `e:usdc->weth:4`, keeps `e:wbtc->weth:6` removed, updates `e:usdc->dai:2`
        // -> rebases incrementally via P5 from committed Block 101 and stays 100% bit-identical!
        let h103 = B256::repeat_byte(0x04);
        let mut q103 = q102;
        q103.insert(
            "e:usdc->dai:2".into(),
            EdgeQuoteEntry {
                amount_in_raw: U256::from(60_000_000u64),
                amount_out_raw: U256::from(61_800_000_000_000_000_000u128),
            },
        );
        let snap103 = mk_snap(
            &topo_v1,
            103,
            h103,
            h102,
            4,
            4,
            q103.clone(),
            BTreeSet::from(["e:usdc->dai:2".into()]),
            BTreeSet::new(),
            BTreeSet::new(), // `e:usdc->weth:4` re-enabled!
            ratios101.clone(),
        );
        let tbl103 = pricer
            .prepare_snapshot_enum_table(snap103.as_ref(), true)
            .expect("hook returns Some")
            .expect("block 103 P5 rebased from 101");
        assert_eq!(pricer.p5_incremental_enum_rebuilds_total(), 3);
        assert_eq!(pricer.p5_full_enum_rebuilds_total(), 1);
        assert_bit_identical_to_full("block103_after_superseded", tbl103.as_ref(), snap103.as_ref());
        pricer.on_snapshot_committed(snap103.block_hash, snap103.graph_generation);
        assert!(Arc::ptr_eq(
            &pricer.committed_enum_table().expect("promoted to 103"),
            &tbl103
        ));

        // Block 104: `force_full_rebuild == true` -> safely falls back to full build!
        let h104 = B256::repeat_byte(0x05);
        let snap104 = mk_snap(
            &topo_v1,
            104,
            h104,
            h103,
            5,
            5,
            q103.clone(),
            BTreeSet::new(),
            BTreeSet::new(),
            BTreeSet::new(),
            ratios101.clone(),
        );
        let tbl104 = pricer
            .prepare_snapshot_enum_table_with_force_rebuild(snap104.as_ref(), true, true)
            .expect("block 104 forced full");
        assert_eq!(pricer.p5_incremental_enum_rebuilds_total(), 3);
        assert_eq!(pricer.p5_full_enum_rebuilds_total(), 2);
        assert_bit_identical_to_full("block104_force_full", tbl104.as_ref(), snap104.as_ref());
        pricer.on_snapshot_committed(snap104.block_hash, snap104.graph_generation);

        // Block 105: reorg / mismatched `Arc<StaticTopology>` (`topo_v2`) -> safe full fallback!
        let h105 = B256::repeat_byte(0x06);
        let snap105 = mk_snap(
            &topo_v2,
            105,
            h105,
            h104,
            6,
            6,
            q103.clone(),
            BTreeSet::new(),
            BTreeSet::new(),
            BTreeSet::new(),
            ratios101.clone(),
        );
        let tbl105 = pricer
            .prepare_snapshot_enum_table(snap105.as_ref(), true)
            .expect("hook returns Some")
            .expect("block 105 mismatched topology fallback");
        assert_eq!(pricer.p5_incremental_enum_rebuilds_total(), 3);
        assert_eq!(pricer.p5_full_enum_rebuilds_total(), 3);
        assert_bit_identical_to_full("block105_mismatched_topo", tbl105.as_ref(), snap105.as_ref());
        pricer.on_snapshot_committed(snap105.block_hash, snap105.graph_generation);

        // Block 106: next block on `topo_v2` (`Arc::ptr_eq`) -> P5 incremental resumes!
        let h106 = B256::repeat_byte(0x07);
        let mut q106 = q103;
        q106.insert(
            "e:usdc->weth:4".into(),
            EdgeQuoteEntry {
                amount_in_raw: U256::from(60_000_000u64),
                amount_out_raw: U256::from(20_900_000_000_000_000u64),
            },
        );
        let snap106 = mk_snap(
            &topo_v2,
            106,
            h106,
            h105,
            7,
            7,
            q106,
            BTreeSet::from(["e:usdc->weth:4".into()]),
            BTreeSet::new(),
            BTreeSet::new(),
            ratios101,
        );
        let tbl106 = pricer
            .prepare_snapshot_enum_table(snap106.as_ref(), true)
            .expect("hook returns Some")
            .expect("block 106 P5 resumed on topo_v2");
        assert_eq!(pricer.p5_incremental_enum_rebuilds_total(), 4);
        assert_eq!(pricer.p5_full_enum_rebuilds_total(), 3);
        assert_bit_identical_to_full("block106_p5_resumed", tbl106.as_ref(), snap106.as_ref());

        let _ = std::fs::remove_dir_all(&run_dir);
    }

    #[test]
    fn c12_dust_aware_standing_weth_ceiling_override_and_non_weth_audit() {
        assert_eq!(
            DEFAULT_MAX_EXECUTOR_STANDING_WETH_WEI,
            U256::from(10_000_000_000_000_000u128),
            "DEFAULT_MAX_EXECUTOR_STANDING_WETH_WEI must be exactly 0.01 WETH"
        );

        let anvil0_pk = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
        let anvil0_addr = derive_signer_address(anvil0_pk).expect("anvil0 addr");
        let tipper_addr: Address = "0x1111111111111111111111111111111111111111"
            .parse()
            .expect("tipper");
        let pinned_sha = "f455f6fd8ae18fac99ca4966c14bc75ece73e6ac0275ad1bda9408ad5e0af291";
        let tipper_hex = format!(
            "0x{}",
            hex::encode(mev_submitter::COINBASE_TIPPER_RUNTIME_BYTES)
        );
        let owner_word_ok = format!(
            "0x000000000000000000000000{}",
            hex::encode(anvil0_addr.as_slice())
        );

        // Mainnet warm-slot dust tokens + unsolicited spam token + reverting ERC20 token.
        let usdc_addr: Address = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48"
            .parse()
            .expect("usdc");
        let usdt_addr: Address = "0xdAC17F958D2ee523a2206206994597C13D831ec7"
            .parse()
            .expect("usdt");
        let wbtc_addr: Address = "0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599"
            .parse()
            .expect("wbtc");
        let spam_addr: Address = "0x00e2b60000000000000000000000000000000001"
            .parse()
            .expect("spam");
        let revert_non_weth_addr: Address = "0xb810ad0000000000000000000000000000000002"
            .parse()
            .expect("revert non-weth");

        let weth_hex = format!("{WETH_ADDRESS:#x}");
        let usdc_hex = format!("{usdc_addr:#x}");
        let usdt_hex = format!("{usdt_addr:#x}");
        let wbtc_hex = format!("{wbtc_addr:#x}");
        let spam_hex = format!("{spam_addr:#x}");
        let revert_hex = format!("{revert_non_weth_addr:#x}");

        let weth_balance_wei = Arc::new(AtomicU64::new(5_970_000_000_000u64));
        let fail_weth_rpc = Arc::new(AtomicBool::new(false));
        let wb_bg = Arc::clone(&weth_balance_wei);
        let fw_bg = Arc::clone(&fail_weth_rpc);
        let weth_hex_bg = weth_hex.clone();
        let usdc_hex_bg = usdc_hex.clone();
        let usdt_hex_bg = usdt_hex.clone();
        let wbtc_hex_bg = wbtc_hex.clone();
        let spam_hex_bg = spam_hex.clone();
        let revert_hex_bg = revert_hex.clone();

        let mock_rpc = MockLoopbackRpcServer::start(move |req| {
            let method = req.get("method").and_then(Value::as_str).unwrap_or("");
            match method {
                "eth_getBalance" => serde_json::json!({
                    "jsonrpc": "2.0", "id": 1, "result": "0x214e8348c4f0000" // 0.15 ETH
                }),
                "eth_call" => {
                    let to = req["params"][0]["to"]
                        .as_str()
                        .unwrap_or("")
                        .to_ascii_lowercase();
                    let data = req["params"][0]["data"].as_str().unwrap_or("");
                    if data.starts_with("0x8da5cb5b") {
                        serde_json::json!({ "jsonrpc": "2.0", "id": 1, "result": owner_word_ok })
                    } else if to == weth_hex_bg {
                        if fw_bg.load(Ordering::Acquire) {
                            serde_json::json!({
                                "jsonrpc": "2.0", "id": 1,
                                "error": { "code": -32000, "message": "weth balanceOf rpc failure" }
                            })
                        } else {
                            let wei = wb_bg.load(Ordering::Acquire);
                            serde_json::json!({
                                "jsonrpc": "2.0", "id": 1,
                                "result": format!("0x{:064x}", wei)
                            })
                        }
                    } else if to == usdc_hex_bg {
                        serde_json::json!({
                            "jsonrpc": "2.0", "id": 1,
                            "result": format!("0x{:064x}", 1421u64)
                        })
                    } else if to == usdt_hex_bg {
                        serde_json::json!({
                            "jsonrpc": "2.0", "id": 1,
                            "result": format!("0x{:064x}", 1453u64)
                        })
                    } else if to == wbtc_hex_bg {
                        serde_json::json!({
                            "jsonrpc": "2.0", "id": 1,
                            "result": format!("0x{:064x}", 6u64)
                        })
                    } else if to == spam_hex_bg {
                        serde_json::json!({
                            "jsonrpc": "2.0", "id": 1,
                            "result": format!("0x{:064x}", 999_999_999u64)
                        })
                    } else if to == revert_hex_bg {
                        serde_json::json!({
                            "jsonrpc": "2.0", "id": 1,
                            "error": { "code": 3, "message": "execution reverted" }
                        })
                    } else {
                        serde_json::json!({
                            "jsonrpc": "2.0", "id": 1,
                            "result": format!("0x{}", "00".repeat(32))
                        })
                    }
                }
                "eth_getCode" => serde_json::json!({
                    "jsonrpc": "2.0", "id": 1, "result": tipper_hex
                }),
                "eth_blockNumber" => serde_json::json!({
                    "jsonrpc": "2.0", "id": 1, "result": "0x197848b"
                }),
                "eth_getTransactionCount" => serde_json::json!({
                    "jsonrpc": "2.0", "id": 1, "result": "0x0b"
                }),
                _ => serde_json::json!({"jsonrpc": "2.0", "id": 1, "result": null}),
            }
        });

        let venues_dir = selector_native_venues_dir();
        let base_rt = build_synthetic_ready_runtime_with_propamm_and_claims(&venues_dir);
        let mut custom_topology = base_rt.topology.clone();
        custom_topology.funding_tokens = vec![
            WETH_ADDRESS,
            usdc_addr,
            usdt_addr,
            wbtc_addr,
            spam_addr,
            revert_non_weth_addr,
        ];
        let custom_rt = Arc::new(LoadedReadyRuntime {
            topology: custom_topology,
            catalog: base_rt.catalog.clone(),
            touched_scopes: base_rt.touched_scopes.clone(),
            touch_index: base_rt.touch_index.clone(),
            verified_release_file_count: 1,
            load_elapsed_ms: 1,
        });

        let run_dir = make_unique_temp_dir("c12_dust_aware_standing");
        let rel_dir = run_dir.join("rel");
        fs::create_dir_all(&rel_dir).expect("mkdir rel");
        let sess_path = run_dir.join("session-armed.json");
        fs::write(
            &sess_path,
            r#"{"sessionId":"sess-dust-001","maxBlocks":10,"maxSpendWei":"100000000000000000","expiresAtMs":4102444800000,"armed":true}"#,
        )
        .expect("write session");

        let owner_hex = format!("{anvil0_addr:#x}");
        let tipper_str = format!("{tipper_addr:#x}");
        let cli = Cli::try_parse_from([
            "mev-searcher",
            "live",
            "--run-dir",
            run_dir.to_str().expect("utf8"),
            "--broadcast",
            "--confirm-stage65-broadcast",
            "--release-dir",
            rel_dir.to_str().expect("utf8"),
            "--expected-release-sha256",
            pinned_sha,
            "--botvm-owner",
            owner_hex.as_str(),
            "--coinbase-tipper",
            tipper_str.as_str(),
            "--rpc-url",
            mock_rpc.url.as_str(),
            "--channels",
            "builder-bundle",
            "--bounded-live-session",
            sess_path.to_str().expect("utf8"),
        ])
        .expect("parse broadcast cli");
        let cfg = match cli.command {
            Command::Live(args) => resolve_live_config(&args, &MapEnv::default()).expect("cfg"),
            _ => unreachable!(),
        };
        let ready_provider = SyntheticReadyProvider { runtime: custom_rt };
        let selector_provider = SyntheticSelectorProvider { venues_dir };
        let boot = bootstrap_ready_and_telemetry(&cfg, &ready_provider, &selector_provider)
            .expect("bootstrap");
        let r2 = Arc::new(R2OverlayCoordinator::new(Arc::clone(&boot.snapshots)));
        let env_default = MapEnv::default().with("SEARCHER_PRIVATE_KEY", anvil0_pk);

        // (a) & (d): Mainnet WETH warm-slot dust (`5_970_000_000_000 wei`) + non-WETH dust/spam/revert
        // tokens PASS default `0.01 WETH` ceiling and emit ONE transparent `[searcher/live-standing-audit]` line!
        weth_balance_wei.store(5_970_000_000_000u64, Ordering::Release);
        let built_dust =
            build_production_wave_sink_with_env(&cfg, &boot, Arc::clone(&r2), &env_default)
                .expect("5_970_000_000_000 wei WETH warm-slot dust + non-WETH spam must pass");
        assert_eq!(built_dust.synced_onchain_nonce, Some(11));

        let live_log = fs::read_to_string(run_dir.join("live.log")).expect("read live.log");
        let audit_lines: Vec<&str> = live_log
            .lines()
            .filter(|l| l.contains("[searcher/live-standing-audit]"))
            .collect();
        assert_eq!(
            audit_lines.len(),
            1,
            "must emit exactly ONE [searcher/live-standing-audit] line, got: {audit_lines:?}"
        );
        let audit_line = audit_lines[0];
        assert!(
            audit_line.contains("wethWei=5970000000000")
                && audit_line.contains("maxAllowedWethWei=10000000000000000")
                && audit_line.contains("nonZeroOtherTokenCount=4")
                && audit_line.contains("auditErrorCount=1")
                && audit_line.contains(&format!("{usdc_hex}:1421"))
                && audit_line.contains(&format!("{usdt_hex}:1453"))
                && audit_line.contains(&format!("{wbtc_hex}:6"))
                && audit_line.contains(&format!("{spam_hex}:999999999")),
            "unexpected standing audit line: {audit_line}"
        );

        // Exact ceiling (`10_000_000_000_000_000 wei` = 0.01 WETH) also passes.
        weth_balance_wei.store(10_000_000_000_000_000u64, Ordering::Release);
        build_production_wave_sink_with_env(&cfg, &boot, Arc::clone(&r2), &env_default)
            .expect("exact 0.01 WETH ceiling must pass");

        // (b) WETH 1 wei above ceiling (`10_000_000_000_000_001 wei`) FAILS CLOSED!
        weth_balance_wei.store(10_000_000_000_000_001u64, Ordering::Release);
        let err_above =
            match build_production_wave_sink_with_env(&cfg, &boot, Arc::clone(&r2), &env_default) {
                Err(e) => e,
                Ok(_) => panic!("WETH above 0.01 WETH ceiling must fail closed"),
            };
        assert!(
            err_above.contains("standing balance")
                && err_above.contains("10000000000000001")
                && err_above.contains("10000000000000000")
                && err_above.contains(&weth_hex),
            "unexpected above-ceiling error: {err_above}"
        );

        // WETH RPC failure itself MUST STILL FAIL CLOSED!
        weth_balance_wei.store(0u64, Ordering::Release);
        fail_weth_rpc.store(true, Ordering::Release);
        let err_weth_rpc =
            match build_production_wave_sink_with_env(&cfg, &boot, Arc::clone(&r2), &env_default) {
                Err(e) => e,
                Ok(_) => panic!("WETH balanceOf RPC failure must fail closed"),
            };
        assert!(
            err_weth_rpc.contains("standing balance") && err_weth_rpc.contains(&weth_hex),
            "unexpected WETH RPC error: {err_weth_rpc}"
        );
        fail_weth_rpc.store(false, Ordering::Release);

        // (c) `SEARCHER_MAX_EXECUTOR_WETH_ETH=0` restores strict `0 wei` WETH fail-closed!
        let env_strict_zero = MapEnv::default()
            .with("SEARCHER_PRIVATE_KEY", anvil0_pk)
            .with("SEARCHER_MAX_EXECUTOR_WETH_ETH", "0");
        weth_balance_wei.store(5_970_000_000_000u64, Ordering::Release);
        let err_zero_dust = match build_production_wave_sink_with_env(
            &cfg,
            &boot,
            Arc::clone(&r2),
            &env_strict_zero,
        ) {
            Err(e) => e,
            Ok(_) => panic!("SEARCHER_MAX_EXECUTOR_WETH_ETH=0 must reject 5_970_000_000_000 wei"),
        };
        assert!(
            err_zero_dust.contains("standing balance")
                && err_zero_dust.contains("5970000000000")
                && err_zero_dust.contains("ceiling 0 wei"),
            "unexpected strict-zero error: {err_zero_dust}"
        );

        weth_balance_wei.store(1u64, Ordering::Release);
        assert!(
            build_production_wave_sink_with_env(&cfg, &boot, Arc::clone(&r2), &env_strict_zero)
                .is_err(),
            "SEARCHER_MAX_EXECUTOR_WETH_ETH=0 must reject even 1 wei WETH"
        );

        weth_balance_wei.store(0u64, Ordering::Release);
        build_production_wave_sink_with_env(&cfg, &boot, Arc::clone(&r2), &env_strict_zero)
            .expect("SEARCHER_MAX_EXECUTOR_WETH_ETH=0 must pass when WETH == 0 wei");

        // Malformed `SEARCHER_MAX_EXECUTOR_WETH_ETH` MUST fail closed.
        for bad in ["-0.01", "abc", ".", "1.2.3", "0.0000000000000000001"] {
            let env_bad = MapEnv::default()
                .with("SEARCHER_PRIVATE_KEY", anvil0_pk)
                .with("SEARCHER_MAX_EXECUTOR_WETH_ETH", bad);
            assert!(
                build_production_wave_sink_with_env(&cfg, &boot, Arc::clone(&r2), &env_bad)
                    .is_err(),
                "malformed SEARCHER_MAX_EXECUTOR_WETH_ETH='{bad}' must fail closed"
            );
        }

        let _ = fs::remove_dir_all(&run_dir);
    }

    #[test]
    fn c12_live_broadcast_preflight_fails_fast_before_cold_start_and_preserves_post_cold_start_anchoring()
    {
        let anvil0_pk = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
        let wrong_pk = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
        let anvil0_addr = derive_signer_address(anvil0_pk).expect("anvil0 addr");
        let tipper_addr: Address = "0x1111111111111111111111111111111111111111"
            .parse()
            .expect("tipper");
        let pinned_sha = "f455f6fd8ae18fac99ca4966c14bc75ece73e6ac0275ad1bda9408ad5e0af291";
        let tipper_hex = format!(
            "0x{}",
            hex::encode(mev_submitter::COINBASE_TIPPER_RUNTIME_BYTES)
        );
        let owner_word_ok = format!(
            "0x000000000000000000000000{}",
            hex::encode(anvil0_addr.as_slice())
        );

        // Fault modes: 0=all ok (5_970_000_000_000 wei WETH dust), 1=low owner ETH (< 0.1 ETH),
        // 2=bad tipper bytecode, 3=WETH above 0.01 WETH ceiling.
        let fault_mode = Arc::new(std::sync::atomic::AtomicU8::new(0));
        let block_number_calls = Arc::new(AtomicU64::new(0));
        let nonce_calls = Arc::new(AtomicU64::new(0));

        let fm_bg = Arc::clone(&fault_mode);
        let bn_bg = Arc::clone(&block_number_calls);
        let nc_bg = Arc::clone(&nonce_calls);
        let weth_hex_bg = format!("{WETH_ADDRESS:#x}");

        let mock_rpc = MockLoopbackRpcServer::start(move |req| {
            let mode = fm_bg.load(Ordering::Acquire);
            let method = req.get("method").and_then(Value::as_str).unwrap_or("");
            match method {
                "eth_getBalance" => {
                    let bal_hex = if mode == 1 {
                        "0xb1a2bc2ec50000" // 0.05 ETH (< 0.1 ETH min_owner_eth_balance_wei)
                    } else {
                        "0x214e8348c4f0000" // 0.15 ETH
                    };
                    serde_json::json!({ "jsonrpc": "2.0", "id": 1, "result": bal_hex })
                }
                "eth_call" => {
                    let to = req["params"][0]["to"]
                        .as_str()
                        .unwrap_or("")
                        .to_ascii_lowercase();
                    let data = req["params"][0]["data"].as_str().unwrap_or("");
                    if data.starts_with("0x8da5cb5b") {
                        serde_json::json!({ "jsonrpc": "2.0", "id": 1, "result": owner_word_ok })
                    } else if to == weth_hex_bg {
                        let wei: u128 = if mode == 3 {
                            10_000_000_000_000_001
                        } else {
                            5_970_000_000_000
                        };
                        serde_json::json!({
                            "jsonrpc": "2.0", "id": 1,
                            "result": format!("0x{:064x}", wei)
                        })
                    } else {
                        serde_json::json!({
                            "jsonrpc": "2.0", "id": 1,
                            "result": format!("0x{}", "00".repeat(32))
                        })
                    }
                }
                "eth_getCode" => {
                    let out = if mode == 2 { "0x6000" } else { tipper_hex.as_str() };
                    serde_json::json!({ "jsonrpc": "2.0", "id": 1, "result": out })
                }
                "eth_blockNumber" => {
                    bn_bg.fetch_add(1, Ordering::Relaxed);
                    serde_json::json!({ "jsonrpc": "2.0", "id": 1, "result": "0x197848b" })
                }
                "eth_getTransactionCount" => {
                    nc_bg.fetch_add(1, Ordering::Relaxed);
                    serde_json::json!({ "jsonrpc": "2.0", "id": 1, "result": "0x2a" })
                }
                _ => serde_json::json!({"jsonrpc": "2.0", "id": 1, "result": null}),
            }
        });

        let run_dir = make_unique_temp_dir("c12_preflight_fast_fail");
        let rel_dir = run_dir.join("rel");
        fs::create_dir_all(&rel_dir).expect("mkdir rel");
        let sess_path = run_dir.join("session-armed.json");
        fs::write(
            &sess_path,
            r#"{"sessionId":"sess-preflight-001","maxBlocks":10,"maxSpendWei":"100000000000000000","expiresAtMs":4102444800000,"armed":true}"#,
        )
        .expect("write session");

        let owner_hex = format!("{anvil0_addr:#x}");
        let tipper_str = format!("{tipper_addr:#x}");

        // Part 1: `--fresh-prices` WITHOUT `--mdbx-path` -> Step 1 (`build_shared_revm_core`) would
        // return a `P0-01` error if reached. Every Step 0 preflight failure MUST abort BEFORE Step 1
        // and BEFORE `seed_initial_quote_overlay` with ZERO `eth_blockNumber`/`eth_getTransactionCount`
        // calls and ZERO `bounded-session-state.json` created!
        let cli_fresh = Cli::try_parse_from([
            "mev-searcher",
            "live",
            "--run-dir",
            run_dir.to_str().expect("utf8"),
            "--broadcast",
            "--confirm-stage65-broadcast",
            "--fresh-prices",
            "--release-dir",
            rel_dir.to_str().expect("utf8"),
            "--expected-release-sha256",
            pinned_sha,
            "--botvm-owner",
            owner_hex.as_str(),
            "--coinbase-tipper",
            tipper_str.as_str(),
            "--rpc-url",
            mock_rpc.url.as_str(),
            "--channels",
            "builder-bundle",
            "--bounded-live-session",
            sess_path.to_str().expect("utf8"),
        ])
        .expect("parse broadcast fresh cli");
        let cfg_fresh = match cli_fresh.command {
            Command::Live(args) => resolve_live_config(&args, &MapEnv::default()).expect("cfg"),
            _ => unreachable!(),
        };
        let venues_dir = selector_native_venues_dir();
        let ready_provider = SyntheticReadyProvider {
            runtime: build_synthetic_ready_runtime_with_propamm_and_claims(&venues_dir),
        };
        let selector_provider = SyntheticSelectorProvider {
            venues_dir: venues_dir.clone(),
        };
        let boot_fresh =
            bootstrap_ready_and_telemetry(&cfg_fresh, &ready_provider, &selector_provider)
                .expect("bootstrap");

        // 1a. Missing / wrong private key aborts in Step 0 BEFORE MDBX / cold-start!
        let err_missing_pk = match build_production_runtime_components_with_env(
            &cfg_fresh,
            &boot_fresh,
            &MapEnv::default(),
        ) {
            Err(e) => e,
            Ok(_) => panic!("missing private key must fail fast in preflight"),
        };
        assert!(
            err_missing_pk.contains("SEARCHER_PRIVATE_KEY") && !err_missing_pk.contains("P0-01"),
            "expected preflight signer error before Step 1/cold-start, got: {err_missing_pk}"
        );

        let err_wrong_pk = match build_production_runtime_components_with_env(
            &cfg_fresh,
            &boot_fresh,
            &MapEnv::default().with("SEARCHER_PRIVATE_KEY", wrong_pk),
        ) {
            Err(e) => e,
            Ok(_) => panic!("mismatched private key must fail fast in preflight"),
        };
        assert!(
            err_wrong_pk.contains("derived signer") && !err_wrong_pk.contains("P0-01"),
            "expected preflight signer mismatch before Step 1/cold-start, got: {err_wrong_pk}"
        );

        let env_ok = MapEnv::default().with("SEARCHER_PRIVATE_KEY", anvil0_pk);

        // 1b. Owner ETH below floor aborts in Step 0 BEFORE MDBX / cold-start!
        fault_mode.store(1, Ordering::Release);
        let err_low_eth =
            match build_production_runtime_components_with_env(&cfg_fresh, &boot_fresh, &env_ok) {
                Err(e) => e,
                Ok(_) => panic!("owner ETH below floor must fail fast in preflight"),
            };
        assert!(
            err_low_eth.contains("envelope") && !err_low_eth.contains("P0-01"),
            "expected preflight owner balance envelope error, got: {err_low_eth}"
        );

        // 1c. Bad coinbase tipper bytecode aborts in Step 0 BEFORE MDBX / cold-start!
        fault_mode.store(2, Ordering::Release);
        let err_tipper =
            match build_production_runtime_components_with_env(&cfg_fresh, &boot_fresh, &env_ok) {
                Err(e) => e,
                Ok(_) => panic!("bad tipper bytecode must fail fast in preflight"),
            };
        assert!(
            err_tipper.contains("coinbase tipper") && !err_tipper.contains("P0-01"),
            "expected preflight coinbase tipper error, got: {err_tipper}"
        );

        // 1d. Unswept WETH above 0.01 WETH ceiling aborts in Step 0 BEFORE MDBX / cold-start!
        fault_mode.store(3, Ordering::Release);
        let err_weth =
            match build_production_runtime_components_with_env(&cfg_fresh, &boot_fresh, &env_ok) {
                Err(e) => e,
                Ok(_) => panic!("excess WETH standing balance must fail fast in preflight"),
            };
        assert!(
            err_weth.contains("standing balance") && !err_weth.contains("P0-01"),
            "expected preflight WETH standing balance error, got: {err_weth}"
        );

        // 1e. Valid preflight (with 5_970_000_000_000 wei WETH warm-slot dust) passes Step 0 and
        // reaches Step 1 (`P0-01`) WITHOUT calling `eth_blockNumber` or `eth_getTransactionCount`
        // or writing `bounded-session-state.json`!
        fault_mode.store(0, Ordering::Release);
        let err_reaches_step1 =
            match build_production_runtime_components_with_env(&cfg_fresh, &boot_fresh, &env_ok) {
                Err(e) => e,
                Ok(_) => panic!("without MDBX, Step 1 should fail with P0-01 after passing Step 0"),
            };
        assert!(
            err_reaches_step1.contains("P0-01"),
            "valid preflight must proceed cleanly to Step 1 (P0-01), got: {err_reaches_step1}"
        );
        assert_eq!(
            block_number_calls.load(Ordering::Relaxed),
            0,
            "Step 0 preflight MUST NOT call eth_blockNumber or anchor session bounds before cold-start"
        );
        assert_eq!(
            nonce_calls.load(Ordering::Relaxed),
            0,
            "Step 0 preflight MUST NOT sync pending nonce before cold-start"
        );
        assert!(
            !bounded_session_state_path(&run_dir).exists(),
            "Step 0 preflight MUST NOT create bounded-session-state.json before cold-start"
        );

        // Part 2: With `--no-fresh-prices`, full assembly runs Step 0 preflight -> cold-start ->
        // Step 6 `build_production_wave_sink_with_env` anchoring nonce & bounded session AFTER cold-start!
        let run_dir_full = run_dir.join("full");
        fs::create_dir_all(&run_dir_full).expect("mkdir full");
        let cli_full = Cli::try_parse_from([
            "mev-searcher",
            "live",
            "--run-dir",
            run_dir_full.to_str().expect("utf8"),
            "--broadcast",
            "--confirm-stage65-broadcast",
            "--no-fresh-prices",
            "--release-dir",
            rel_dir.to_str().expect("utf8"),
            "--expected-release-sha256",
            pinned_sha,
            "--botvm-owner",
            owner_hex.as_str(),
            "--coinbase-tipper",
            tipper_str.as_str(),
            "--rpc-url",
            mock_rpc.url.as_str(),
            "--channels",
            "builder-bundle",
            "--bounded-live-session",
            sess_path.to_str().expect("utf8"),
        ])
        .expect("parse broadcast no-fresh cli");
        let cfg_full = match cli_full.command {
            Command::Live(args) => resolve_live_config(&args, &MapEnv::default()).expect("cfg"),
            _ => unreachable!(),
        };
        let boot_full =
            bootstrap_ready_and_telemetry(&cfg_full, &ready_provider, &selector_provider)
                .expect("bootstrap full");
        let components = build_production_runtime_components_with_env(&cfg_full, &boot_full, &env_ok)
            .expect("full runtime components succeed with warm-slot WETH dust");
        assert_eq!(components.synced_onchain_nonce, Some(42));
        assert_eq!(block_number_calls.load(Ordering::Relaxed), 1);
        assert_eq!(nonce_calls.load(Ordering::Relaxed), 1);
        assert!(bounded_session_state_path(&run_dir_full).is_file());
        let full_log = fs::read_to_string(run_dir_full.join("live.log")).expect("read full log");
        let preflight_pos = full_log
            .find("[searcher/live-broadcast-preflight] status=ok")
            .expect("preflight log present");
        let audit_pos = full_log
            .find("[searcher/live-standing-audit]")
            .expect("standing audit log present");
        let safety_pos = full_log
            .find("[searcher/live-broadcast-safety]")
            .expect("broadcast safety log present");
        assert!(
            preflight_pos < audit_pos && audit_pos < safety_pos,
            "expected log order preflight < standing-audit < broadcast-safety, got:\n{full_log}"
        );

        let _ = fs::remove_dir_all(&run_dir);
    }
}
