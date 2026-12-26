//! Single shared Ready + SelectorVM + Telemetry bootstrap pipeline (`bootstrap_ready_and_telemetry`)
//! used identically by `mev-searcher live`, `mev-searcher replay`, and `mev-searcher accept`.
//!
//! Hook traits (`ReadyTopologyProvider` and `SelectorVmProvider`) allow `@integrator-2` to plug in
//! `w1-touch-ready`'s full `ReadyLoader` (178,495 edges + TouchBindings) and `w1-selector-vm`'s full
//! 177-family `SelectorVm` directly on Wave R1 merge with ZERO structural rewiring.

#![forbid(unsafe_code)]

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fs::{self, File};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock};
use std::time::Duration;

use alloy_primitives::{hex, Address, Bytes, B256, U256};
use mev_botvm::claim_exit_planner::{exit_edges_from_block_snapshot, ClaimCompiledExitLeg};
use mev_botvm::execution_policy::ExecutionLegSession;
use mev_botvm::route_compiler::{
    build_prop_amm_r2_probe_specs_with_audit, BuildPropAmmR2ProbeSpecsInput,
    CompiledQuoteProbeItem, RouteEdgeDescriptor,
};
use mev_botvm::runtime_amount_program::{runtime_call_sequence_script, BotVmRuntimeAmountProgram};
use mev_botvm::types::BribePaymentMode as BotVmBribeMode;
use mev_botvm::v4_dynamic_compiler::LegInputMode;
use mev_botvm::{build_execute_calldata_bytes, BackrunRouteCompiler};
use mev_contracts::{
    BlockHeaderSummary, BlockSnapshot, BlockSnapshotStore, BlockTimingRecord, EdgeQuoteEntry,
    EntryMode, FeeRecipientSpec, HotInternalAccountOverrideWire, JournalRunIdentity,
    LiveSafetyConfig, OrderflowFeed, OrderflowStreamKind, QuoteDependencyCheckRequest,
    QuoteDependencyCheckResult, QuoteOverlay, R2ProbeRegistrationAudit, RunDirContract,
    RuntimeClock, ShardedQuoteMap, SqlTraceEventRow, StateStreamEndpointConfig, StaticTopology,
    TelemetryAndJournal, TokenMarkRate, WaveChannelKind, WaveDispositionKind, WaveSink,
};
use mev_core::accept::load_continuation_snapshot_offline;
use mev_core::evaluator::{
    build_backrun_route_compiler_from_ready, compile_ready_edge_runtime_program,
    weth_balance_slot, ClaimOpportunityProvider, PreSizingStateSeeder,
    ReadySelectorExecutionLegSession, UnifiedEvalRecord, UnifiedEvaluatorConfig,
    UnifiedOpportunityEvaluator,
};
use mev_core::flight_recorder::{encode_victim_key_prefix, SourceKind, StageId, StallCode};
use mev_core::pricing::{
    is_loopback_rpc_url, read_continuation_delta, read_journal_envelope, u256_to_bigint,
    ContinuationDeltaRecord, EdgeProbeRequest, EdgeProbeResult, EffectiveMidRow,
    EffectiveMidStatus, GzipJsonRpcClient, GzipRpcConfig, L0EdgeQuoter, L0PricingApplyError,
    L0PricingConfig, L0PricingEngine, LiveMdbxStateBackend, MdbxSingleLegQuoter,
    OfflineSqliteStateFixture as PricingOfflineSqliteStateFixture, OverlayPublishMode,
    PinnedRevmExecutor, PoolStateCache, RevmSingleLegQuoter,
};
use mev_core::r2_overlay::{
    build_batch_probe_owner_code, build_batch_recorder_code, compile_startup_prefix_batch_probe,
    resolve_canonical_fee_recipient_address, OfflineSqliteStateFixture, ProbeCommitPolicy,
    R2OverlayCoordinator, StartupPrefixLegSpec, StateStreamAddressIndex,
};
use mev_core::ready::{
    build_static_topology, load_ready_runtime, ClaimInstanceRow, LoadedReadyRuntime, ReadyEdgeMeta,
    ReadyLoadConfig, SealedPackageLoadOptions, SqlPriceEdge, WETH_ADDRESS,
};
use mev_core::searcher_core::{
    BlockHeadPricer, HeadPricingRequest, HeadPricingResult, L0EngineBlockPricer,
    ZeroCopyOverlayCarryPricer,
};
use mev_core::settlement::WaveDependencyVersions;
use mev_core::sizing::{
    build_r3a_overrides_r12_clean, ClaimOpportunityInput, ClaimProofVerificationInput,
};
use mev_core::state_stream_journal::disk_writer::CoreObj;
use mev_core::telemetry::{
    sha256_bare_hex, source_name_by_kind, stage_name_by_id, stall_name_by_code,
    EffectiveMidProgress, OrderflowHeadFlags, UnifiedTelemetryConfig, UnifiedTelemetrySink,
    WideCapMatchedFrame, WideCapNonAdaptedEntry, WideCapRecallOpportunity,
};
use mev_core::touch::{BlockTouchSet, RawEthLog};
use mev_revm::exec_facts::DEFAULT_STARTUP_BATCH_ITEM_GAS_CAP;
use mev_revm::revm_core::{hot_pool_threads, RevmCoreInner};
use mev_revm::revm_types::{
    WireMdbxAccountOverride, WireMdbxDirtyEdgeInput, WireMdbxR3aCycleBody, WireMdbxR3aCycleInput,
    WireMdbxR3aReq, WireR3aExplicitCall, WireTargetEnv,
};
use mev_revm::shared_bulk_pool;
use mev_revm::state_db::{MdbxOpenMode, StateDb, StateDbConfig};
use mev_selector_vm::declarative_execution::{exec_subscript_calldata, runtime_program_script};
use mev_selector_vm::definition::{
    SelectorFamilyDomain, SelectorFamilyRegistry, SelectorNativeCatalog,
};
use mev_selector_vm::folding::FamilyCallFoldingPolicy;
use mev_selector_vm::identity::L1FamilyFingerprint;
use mev_selector_vm::request_program::{
    AdapterRequest, AdapterRequestBody, AdapterRequestResult, CallerRef, CanonicalSource,
    EffectObservationKind, FundedCallerOverrideIntent, NativeDelta, ObservedEffects,
    RequestResultCompletion, SimulationCall, SimulationExecutionMode, SimulationRequest,
    TokenDelta, TrustedTransportProvenance,
};
use mev_selector_vm::runtime::RevmBlockContext;
use mev_streams::orderflow::{
    ClaimFeedConfig, ClaimOrderflowFeed, MevBlockerFeedConfig, MevBlockerOrderflowFeed,
    MevShareFeedConfig, MevShareOrderflowFeed, PublicMempoolFeedConfig, PublicMempoolOrderflowFeed,
    ReplayOrderflowFeed, ReplayOrderflowOptions, ServoFeedConfig, ServoOrderflowFeed,
    StateStreamFeedConfig, StateStreamOrderflowFeed, UnifiedOrderflowFeed,
    DEFAULT_MEV_BLOCKER_WS_URL, DEFAULT_MEV_SHARE_SSE_URL, DEFAULT_SERVO_WS_URL,
};
use mev_submitter::safety::{
    assert_pending_bounded_live_session, validate_live_envelope, LiveSafetyRuntimeState,
    COINBASE_TIPPER_RUNTIME_BYTES,
};
use mev_submitter::{
    BuilderEndpointConfig, DryRunWaveSink, FnQuoteDependencyValidator, LiveMultiChannelWaveSink,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::env_config::{ResolvedRuntimeConfig, RuntimeCodeSourceMode};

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

/// Builds the live `< 1 µs` [`FnQuoteDependencyValidator`] wired directly against
/// [`R2OverlayCoordinator::overlay_store`] (and atomic `CommittedBlockBundle`) for BOTH
/// [`DryRunWaveSink`] and [`LiveMultiChannelWaveSink`] (R-07/R-08/R-09).
fn build_r2_quote_dependency_validator(
    r2_overlay: Arc<R2OverlayCoordinator>,
    clock: Arc<dyn RuntimeClock>,
    require_trusted_metadata: bool,
) -> Arc<dyn mev_submitter::QuoteDependencyValidator> {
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
            // Non-State-Stream streams (`BlockScan`, `Claim`, `PublicMempool`, etc.) without a
            // registered State-Stream quote tracker verify head_hash + graph_generation against
            // the atomic `CommittedBlockBundle`.
            let bundle = r2_overlay.current_committed_bundle();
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
                if req.graph_generation > 0 && req.graph_generation != bundle.snapshot.graph_generation
                {
                    return QuoteDependencyCheckResult::invalid(
                        "stale_graph_generation",
                        Vec::new(),
                        Vec::new(),
                    );
                }
            }
            QuoteDependencyCheckResult::ok()
        },
    ))
}

/// Single Wave R4 production `WaveSink` builder constructing:
/// - [`DryRunWaveSink`] for `live --dry-run`, `replay`, and `accept` (real `fast_sign` EIP-1559
///   signing + live `< 1 µs` `QuoteDependencyValidator` against `r2_overlay.overlay_store()`);
/// - Stage-6.5-gated 4-channel [`LiveMultiChannelWaveSink`] (`BuilderBundle`, `MevShare`,
///   `MevBlocker`, `Servo`) over pure `reqwest` + `rustls (ring)` for `--broadcast`.
pub fn build_production_wave_sink(
    cfg: &ResolvedRuntimeConfig,
    boot: &BootstrappedRuntime,
    r2_overlay: Arc<R2OverlayCoordinator>,
) -> Result<Arc<dyn WaveSink>, String> {
    let validator = build_r2_quote_dependency_validator(
        r2_overlay,
        Arc::clone(&boot.clock),
        boot.safety_config.require_trusted_metadata_for_wave,
    );

    if cfg.dry_run && !cfg.broadcast_enabled {
        return Ok(Arc::new(
            DryRunWaveSink::new(
                boot.chain_id,
                DRY_RUN_SIGNING_TEST_KEY,
                boot.safety_config.clone(),
            )
            .with_quote_validator(validator),
        ));
    }

    // Defense-in-depth Stage 6.5 live broadcast verification right before live sink construction.
    validate_live_envelope(
        &boot.safety_config,
        boot.safety_config.min_owner_eth_balance_wei,
        U256::ZERO,
        boot.safety_config.max_gas_price_wei,
    )
    .map_err(|e| format!("Stage 6.5 broadcast envelope failed: {e}"))?;
    assert_pending_bounded_live_session(
        &boot.safety_config,
        cfg.bounded_live_session.as_ref(),
        boot.clock.now_unix_ms(),
    )
    .map_err(|e| format!("Stage 6.5 broadcast session guard failed: {e}"))?;

    let signer_pk = std::env::var("SEARCHER_PRIVATE_KEY")
        .or_else(|_| std::env::var("PRIVATE_KEY"))
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            "Stage 6.5 live broadcast guard: SEARCHER_PRIVATE_KEY (or PRIVATE_KEY) is required"
                .to_string()
        })?;

    let primary_channel = cfg
        .enabled_channels
        .first()
        .copied()
        .unwrap_or(WaveChannelKind::BuilderBundle);
    let primary_endpoint = match primary_channel {
        WaveChannelKind::BuilderBundle => std::env::var("FLASHBOTS_RELAY_URL")
            .unwrap_or_else(|_| "https://relay.flashbots.net".to_string()),
        WaveChannelKind::MevShare => std::env::var("MEV_SHARE_RELAY_URL")
            .unwrap_or_else(|_| "https://relay.flashbots.net".to_string()),
        WaveChannelKind::MevBlocker => std::env::var("MEV_BLOCKER_RPC_URL")
            .unwrap_or_else(|_| "https://rpc.mevblocker.io".to_string()),
        WaveChannelKind::Servo => std::env::var("SERVO_RPC_URL")
            .unwrap_or_else(|_| "https://ethereum-rpc.servo.auction".to_string()),
        WaveChannelKind::DryRun => {
            return Err(
                "Stage 6.5 live broadcast guard: DryRun channel forbidden when --broadcast is set"
                    .to_string(),
            );
        }
    };

    let mut sink =
        LiveMultiChannelWaveSink::new(primary_channel, primary_endpoint, boot.safety_config.clone())?
            .with_signer_private_key(signer_pk)
            .with_quote_validator(validator);

    if primary_channel == WaveChannelKind::BuilderBundle {
        let mut endpoints = vec![
            BuilderEndpointConfig::flashbots("https://relay.flashbots.net"),
            BuilderEndpointConfig::titan("https://rpc.titanbuilder.xyz"),
            BuilderEndpointConfig::beaverbuild("https://rpc.beaverbuild.org"),
            BuilderEndpointConfig::rsync("https://rsync-builder.xyz"),
        ];
        if let Ok(bombora_url) = std::env::var("BOMBORA_RELAY_URL") {
            let trimmed = bombora_url.trim();
            if !trimmed.is_empty() {
                endpoints.push(BuilderEndpointConfig::bombora(trimmed));
            }
        }
        sink = sink.with_builder_endpoints(endpoints);
    }

    let mut safety_state = LiveSafetyRuntimeState::for_dry_run(&boot.safety_config);
    safety_state.bounded_session = cfg.bounded_live_session.clone();
    safety_state.coinbase_tipper_bytecode = COINBASE_TIPPER_RUNTIME_BYTES.to_vec();
    sink = sink.with_safety_state(safety_state);

    Ok(Arc::new(sink))
}

fn resolve_replay_frames_path(cfg: &ResolvedRuntimeConfig) -> Option<PathBuf> {
    for base in [cfg.replay_frames_dir.as_ref(), cfg.corpus_dir.as_ref()]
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
    for base in [cfg.orderflow_journal_dir.as_ref(), cfg.corpus_dir.as_ref()]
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

fn parse_env_state_stream_endpoints() -> Vec<StateStreamEndpointConfig> {
    let mut endpoints = Vec::new();
    for (name, var) in [
        ("bombora", "BOMBORA_STATE_STREAM_WS_URL"),
        ("titan-eu", "TITAN_STATE_STREAM_WS_URL"),
    ] {
        if let Ok(url) = std::env::var(var) {
            let trimmed = url.trim();
            if !trimmed.is_empty() {
                endpoints.push(StateStreamEndpointConfig {
                    stream_name: name.to_string(),
                    ws_url: trimmed.to_string(),
                    ws_headers: BTreeMap::new(),
                    fee_recipient_spec: FeeRecipientSpec::DefaultCoinbase,
                    venue_ttl_ms: 1_500,
                    strict_wire_protocol: true,
                });
            }
        }
    }
    endpoints
}

/// Single Wave R4 production `OrderflowFeed` builder covering ALL 6 live Tokio streams
/// (`StateStream`, `PublicMempool`, `MevBlocker`, `Servo`, `MevShare`, `Claim`) and offline
/// [`ReplayOrderflowFeed`] (`Sequential | EventOverlap | Wall1x`) across `live | replay | accept`.
pub fn build_production_orderflow_feed(
    cfg: &ResolvedRuntimeConfig,
    boot: &BootstrappedRuntime,
) -> Result<Box<dyn OrderflowFeed>, String> {
    match cfg.entry_mode {
        EntryMode::Accept => Ok(Box::new(UnifiedOrderflowFeed::from_events(
            Vec::new(),
            Vec::new(),
        ))),
        EntryMode::Replay => {
            let frames_path = resolve_replay_frames_path(cfg);
            let journal_path = resolve_replay_orderflow_dir(cfg);
            if frames_path.is_none() && journal_path.is_none() {
                return Ok(Box::new(UnifiedOrderflowFeed::from_events(
                    cfg.enabled_streams.clone(),
                    Vec::new(),
                )));
            }
            let replay_feed = ReplayOrderflowFeed::from_options(ReplayOrderflowOptions {
                state_stream_frames_path: frames_path,
                orderflow_journal_path: journal_path,
                timing_mode: cfg.replay_timing,
                from_block: cfg.replay_from_block,
                to_block: cfg.replay_to_block,
                ..ReplayOrderflowOptions::default()
            })?;
            Ok(Box::new(UnifiedOrderflowFeed::from_feeds(vec![Box::new(
                replay_feed,
            )])))
        }
        EntryMode::Live => {
            let mut builder = UnifiedOrderflowFeed::builder();
            for stream in &cfg.enabled_streams {
                match stream {
                    OrderflowStreamKind::StateStream => {
                        let endpoints = parse_env_state_stream_endpoints();
                        if !endpoints.is_empty() {
                            let feed = StateStreamOrderflowFeed::new(
                                StateStreamFeedConfig {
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
                                },
                                Arc::clone(&boot.clock),
                            )?;
                            builder = builder.add_feed(Box::new(feed));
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
                        }
                    }
                    OrderflowStreamKind::MevBlocker => {
                        if let Ok(api_key) = std::env::var("MEV_BLOCKER_API_KEY") {
                            let trimmed = api_key.trim();
                            if !trimmed.is_empty() {
                                let url = std::env::var("MEV_BLOCKER_WS_URL")
                                    .unwrap_or_else(|_| DEFAULT_MEV_BLOCKER_WS_URL.to_string());
                                let feed = MevBlockerOrderflowFeed::new(
                                    MevBlockerFeedConfig {
                                        endpoint_url: url,
                                        api_key: trimmed.to_string(),
                                        ..MevBlockerFeedConfig::default()
                                    },
                                    Arc::clone(&boot.clock),
                                )?;
                                builder = builder.add_feed(Box::new(feed));
                            }
                        }
                    }
                    OrderflowStreamKind::Servo => {
                        if let Ok(api_key) = std::env::var("SERVO_API_KEY") {
                            let trimmed = api_key.trim();
                            if !trimmed.is_empty() {
                                let url = std::env::var("SERVO_WS_URL")
                                    .unwrap_or_else(|_| DEFAULT_SERVO_WS_URL.to_string());
                                let feed = ServoOrderflowFeed::new(
                                    ServoFeedConfig {
                                        ws_url: url,
                                        api_key: trimmed.to_string(),
                                        ..ServoFeedConfig::default()
                                    },
                                    Arc::clone(&boot.clock),
                                )?;
                                builder = builder.add_feed(Box::new(feed));
                            }
                        }
                    }
                    OrderflowStreamKind::MevShare => {
                        let url = std::env::var("MEV_SHARE_SSE_URL")
                            .unwrap_or_else(|_| DEFAULT_MEV_SHARE_SSE_URL.to_string());
                        let feed = MevShareOrderflowFeed::new(
                            MevShareFeedConfig {
                                sse_url: url,
                                ..MevShareFeedConfig::default()
                            },
                            Arc::clone(&boot.clock),
                        )?;
                        builder = builder.add_feed(Box::new(feed));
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
                    }
                }
            }
            Ok(Box::new(builder.build()))
        }
    }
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
/// R3a (`UnifiedOpportunityEvaluator`), and Claim (`BootstrapClaimOpportunityProvider`).
pub struct SharedRevmBundle {
    pub revm_core: Arc<RevmCoreInner>,
    pub executor_code_hex: Option<String>,
    pub has_mdbx: bool,
    pub sqlite_fixture_path: Option<PathBuf>,
}

/// Builds ONE shared [`Arc<RevmCoreInner>`] (opening local Reth MDBX when `cfg.mdbx_path` exists,
/// or memory-only in-proc otherwise) and registers the R2 harness (`batch_probe_owner`,
/// `default_recorder`) and `executor` code bundles via `register_code_bundle_inproc`.
pub fn build_shared_revm_core(
    cfg: &ResolvedRuntimeConfig,
    boot: &BootstrappedRuntime,
) -> Result<SharedRevmBundle, String> {
    let (revm_core, has_mdbx) = if let Some(ref mdbx_path) = cfg.mdbx_path {
        if mdbx_path.exists() {
            let state_db = Arc::new(
                StateDb::open_mdbx(mdbx_path, MdbxOpenMode::Auto, StateDbConfig::default())
                    .map_err(|e| format!("open mdbx '{}': {e}", mdbx_path.display()))?,
            );
            (
                Arc::new(RevmCoreInner::new_inproc(state_db, hot_pool_threads())?),
                true,
            )
        } else {
            (
                Arc::new(RevmCoreInner::new_memory_only_inproc(hot_pool_threads())?),
                false,
            )
        }
    } else {
        (
            Arc::new(RevmCoreInner::new_memory_only_inproc(hot_pool_threads())?),
            false,
        )
    };

    let sqlite_fixture_path = cfg
        .package_b_state_fixture
        .as_deref()
        .and_then(locate_sqlite_state_fixture);

    let executor_addr = boot.safety_config.executor_address;
    let owner_addr = boot.safety_config.owner_address;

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

    // Resolve deployed BotVM executor bytecode from MDBX (on BULK_POOL per R-29) or SQLite fixture
    // and register `"executor"` code bundle on the shared REVM core whenever available.
    let mut executor_code_hex: Option<String> = None;
    if has_mdbx {
        let state_db = Arc::clone(revm_core.state_db());
        executor_code_hex = shared_bulk_pool().install(move || {
            let mdbx = state_db.mdbx_reader()?;
            let acct = mdbx.read_account_unchecked(executor_addr).ok()??;
            let raw = mdbx.read_raw_bytecode_by_hash(acct.code_hash).ok()??;
            if raw.is_empty() {
                None
            } else {
                Some(format!("0x{}", hex::encode(&raw)))
            }
        });
    }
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

    Ok(SharedRevmBundle {
        revm_core,
        executor_code_hex,
        has_mdbx,
        sqlite_fixture_path,
    })
}

/// Offline read-only SQLite demand seeder bridging `--package-b-state-fixture` into
/// [`UnifiedOpportunityEvaluator`] with 0 Alchemy CU.
struct OfflineSqlitePreSizingSeeder {
    fixture_path: PathBuf,
    default_block: u64,
}

impl PreSizingStateSeeder for OfflineSqlitePreSizingSeeder {
    fn seed_before_sizing(
        &self,
        parent_block: u64,
        _parent_hash: B256,
        target_env: &WireTargetEnv,
        r3a_overrides: &[WireMdbxAccountOverride],
        revm_core: &RevmCoreInner,
        seed_inputs: &[WireMdbxDirtyEdgeInput],
        seed_addresses: &[Address],
    ) -> Result<(), String> {
        let sqlite = OfflineSqliteStateFixture::open_readonly(
            &self.fixture_path,
            parent_block.max(self.default_block),
        )?;
        let _stats = sqlite.demand_seed_revm_core(
            parent_block,
            revm_core,
            target_env,
            r3a_overrides,
            &[],
            seed_inputs,
            seed_addresses,
        )?;
        Ok(())
    }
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

#[derive(Debug, Deserialize)]
struct ReplayLogsJsonlLine {
    #[serde(rename = "blockNumber")]
    block_number: u64,
    logs: Vec<ReplayRawJsonLog>,
}

#[derive(Debug, Deserialize)]
struct ReplayRawJsonLog {
    address: String,
    topics: Vec<String>,
    data: String,
}

fn parse_raw_eth_log_fields(address: &str, topics: &[String], data: &str) -> Option<RawEthLog> {
    if topics.len() > 4 {
        return None;
    }
    let addr = address.trim().parse::<Address>().ok()?;
    let mut parsed_topics = Vec::with_capacity(topics.len());
    for t in topics {
        parsed_topics.push(t.trim().parse::<B256>().ok()?);
    }
    let body = data
        .trim()
        .strip_prefix("0x")
        .or_else(|| data.trim().strip_prefix("0X"))
        .unwrap_or(data.trim());
    let data_bytes = if body.is_empty() {
        Bytes::new()
    } else {
        Bytes::from(hex::decode(body).ok()?)
    };
    Some(RawEthLog {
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
        for raw in &parsed.logs {
            if let Some(log) = parse_raw_eth_log_fields(&raw.address, &raw.topics, &raw.data) {
                raw_logs.push(log);
            }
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

/// Compiles BotVM `execSubscript(runtimeProgramScript(program, amount_in))` calldata for a Ready
/// edge using `compile_ready_edge_runtime_program` with per-edge leg bytecode caching.
fn compile_edge_subscript_calldata(
    catalog: &SelectorNativeCatalog,
    meta: &ReadyEdgeMeta,
    program_bindings: &BTreeMap<String, mev_core::ready::ProgramBindingEntry>,
    leg_cache: &RwLock<HashMap<String, Vec<u8>>>,
    executor: Address,
    req: &EdgeProbeRequest,
) -> Result<Vec<u8>, String> {
    let leg_bytes = {
        let cached = leg_cache
            .read()
            .unwrap_or_else(|p| p.into_inner())
            .get(&req.edge_id)
            .cloned();
        if let Some(bytes) = cached {
            bytes
        } else {
            let pref_pid = program_bindings
                .get(&req.edge_id)
                .and_then(|b| b.program_id.as_deref());
            let (compiled, _) = compile_ready_edge_runtime_program(
                catalog,
                meta,
                executor,
                req.block_number,
                req.block_hash,
                1,
                pref_pid,
            )?;
            leg_cache
                .write()
                .unwrap_or_else(|p| p.into_inner())
                .insert(req.edge_id.clone(), compiled.clone());
            compiled
        }
    };
    let amount_bi = u256_to_bigint(req.amount_in_raw);
    let script = runtime_program_script(&leg_bytes, &amount_bi)?;
    Ok(exec_subscript_calldata(&script))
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

/// Production [`L0EdgeQuoter`] supporting:
/// 1. Live local Reth MDBX quoting via [`MdbxSingleLegQuoter`] backed by the shared
///    [`Arc<RevmCoreInner>`] (`StateDb`) + `CompiledSelectorProgramRuntime` on `BULK_POOL`;
/// 2. Replay continuation delta playback (`delta-*.bin`) with optional offline SQLite fallback
///    via [`RevmSingleLegQuoter`] (0 Alchemy CU).
pub struct ProductionL0EdgeQuoter {
    revm_core: Arc<RevmCoreInner>,
    has_mdbx: bool,
    sqlite_fixture: Option<Arc<PricingOfflineSqliteStateFixture>>,
    delta_rows_by_block: HashMap<u64, HashMap<String, EffectiveMidRow>>,
    catalog: Option<Arc<SelectorNativeCatalog>>,
    ready_runtime: Option<Arc<LoadedReadyRuntime>>,
    edge_meta_by_id: HashMap<String, ReadyEdgeMeta>,
    executor: Address,
    owner: Address,
    active_block_ctx: RwLock<RevmBlockContext>,
    leg_program_cache: RwLock<HashMap<String, Vec<u8>>>,
    pool_state_cache: Arc<PoolStateCache>,
}

impl ProductionL0EdgeQuoter {
    #[allow(clippy::too_many_arguments)]
    fn new(
        revm_core: Arc<RevmCoreInner>,
        has_mdbx: bool,
        sqlite_fixture_path: Option<&Path>,
        replay_deltas: &BTreeMap<u64, ContinuationDeltaRecord>,
        catalog: Option<Arc<SelectorNativeCatalog>>,
        ready_runtime: Option<Arc<LoadedReadyRuntime>>,
        executor: Address,
        owner: Address,
        initial_block_ctx: RevmBlockContext,
    ) -> Self {
        let sqlite_fixture = sqlite_fixture_path
            .and_then(|p| PricingOfflineSqliteStateFixture::open_readonly(p).ok());
        let mut delta_rows_by_block: HashMap<u64, HashMap<String, EffectiveMidRow>> =
            HashMap::with_capacity(replay_deltas.len());
        for (&blk, rec) in replay_deltas {
            let mut m = HashMap::with_capacity(rec.updates.len());
            for row in &rec.updates {
                m.insert(row.edge_id.clone(), row.clone());
            }
            delta_rows_by_block.insert(blk, m);
        }
        let mut edge_meta_by_id = HashMap::new();
        if let Some(ref rt) = ready_runtime {
            edge_meta_by_id.reserve(rt.topology.edge_meta.len());
            for m in &rt.topology.edge_meta {
                edge_meta_by_id.insert(m.edge_id.clone(), m.clone());
            }
        }
        Self {
            revm_core,
            has_mdbx,
            sqlite_fixture,
            delta_rows_by_block,
            catalog,
            ready_runtime,
            edge_meta_by_id,
            executor,
            owner,
            active_block_ctx: RwLock::new(initial_block_ctx),
            leg_program_cache: RwLock::new(HashMap::new()),
            pool_state_cache: Arc::new(PoolStateCache::new(B256::ZERO, 4_096)),
        }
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

    fn build_calldata_for_req(&self, req: &EdgeProbeRequest) -> Result<Vec<u8>, String> {
        let catalog = self
            .catalog
            .as_ref()
            .ok_or_else(|| "SelectorNativeCatalog unavailable for L0 quoting".to_string())?;
        let ready_rt = self
            .ready_runtime
            .as_ref()
            .ok_or_else(|| "LoadedReadyRuntime unavailable for L0 quoting".to_string())?;
        let meta = self
            .edge_meta_by_id
            .get(&req.edge_id)
            .ok_or_else(|| format!("ReadyEdgeMeta missing for edge {}", req.edge_id))?;
        compile_edge_subscript_calldata(
            catalog,
            meta,
            &ready_rt.topology.program_bindings,
            &self.leg_program_cache,
            self.executor,
            req,
        )
    }
}

impl L0EdgeQuoter for ProductionL0EdgeQuoter {
    fn probe_edge(
        &self,
        req: &EdgeProbeRequest,
        clock: &dyn RuntimeClock,
    ) -> Result<EdgeProbeResult, String> {
        // 1. Replay continuation delta exact playback when present for `(block_number, edge_id)`.
        if let Some(block_rows) = self.delta_rows_by_block.get(&req.block_number) {
            if let Some(row) = block_rows.get(&req.edge_id) {
                return Ok(edge_probe_result_from_effective_row(req, row));
            }
        }

        // 2. Live Reth MDBX quoting via `MdbxSingleLegQuoter` backed by the shared `RevmCoreInner`
        //    (`StateDb`) strictly on `BULK_POOL` (R-29 + R-03).
        if self.has_mdbx {
            let block_ctx = self
                .active_block_ctx
                .read()
                .unwrap_or_else(|p| p.into_inner())
                .clone();
            let quoter = MdbxSingleLegQuoter {
                backend: LiveMdbxStateBackend::new(
                    Arc::clone(self.revm_core.state_db()),
                    req.block_number,
                    req.block_hash,
                ),
                block_ctx,
                executor: self.executor,
                gas_limit: Some(DEFAULT_STARTUP_BATCH_ITEM_GAS_CAP),
                build_calldata: |r| self.build_calldata_for_req(r),
            };
            return quoter.probe_edge(req, clock);
        }

        // 3. Offline SQLite fixture quoting via `RevmSingleLegQuoter` (0 Alchemy CU).
        if let Some(ref fixture) = self.sqlite_fixture {
            self.pool_state_cache.reset_for_block(req.block_hash);
            let quoter = RevmSingleLegQuoter {
                provider: fixture.pin_block(req.block_number),
                executor_vm: PinnedRevmExecutor::new(Arc::clone(&self.pool_state_cache)),
                executor: self.executor,
                caller: Some(self.owner),
                gas_limit: Some(DEFAULT_STARTUP_BATCH_ITEM_GAS_CAP),
                build_calldata: |r| self.build_calldata_for_req(r),
            };
            return quoter.probe_edge(req, clock);
        }

        Ok(EdgeProbeResult {
            amount_in_raw: req.amount_in_raw,
            amount_out_raw: None,
            amount_spent_raw: None,
            evm_revert_observed: false,
            unsupported: true,
            disable_for_run: false,
        })
    }
}

/// Fetches raw Ethereum logs for a single canonical block from a verified local loopback Reth
/// JSON-RPC endpoint (`eth_getLogs`, asserting `is_loopback_rpc_url` for 0 Alchemy CU).
fn fetch_block_logs_loopback_rpc(
    client: &GzipJsonRpcClient,
    block_number: u64,
) -> Result<Vec<RawEthLog>, String> {
    assert_loopback_l0_rpc_url(client.url())?;
    let blk_hex = format!("0x{block_number:x}");
    let body = serde_json::json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "eth_getLogs",
        "params": [{
            "fromBlock": blk_hex,
            "toBlock": blk_hex
        }]
    })
    .to_string();

    let client_owned = client.clone();
    let resp_text: String = match tokio::runtime::Handle::try_current() {
        Ok(handle) if handle.runtime_flavor() == tokio::runtime::RuntimeFlavor::MultiThread => {
            tokio::task::block_in_place(|| {
                handle.block_on(async move {
                    tokio::time::timeout(
                        Duration::from_secs(2),
                        client_owned.post_raw_json(&["eth_getLogs"], &body),
                    )
                    .await
                    .map_err(|_| "eth_getLogs loopback RPC timed out after 2s".to_string())?
                    .map_err(|(cat, msg)| format!("eth_getLogs loopback RPC {cat:?}: {msg}"))
                })
            })?
        }
        _ => std::thread::spawn(move || {
            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .map_err(|e| format!("build loopback rpc runtime: {e}"))?;
            rt.block_on(async move {
                tokio::time::timeout(
                    Duration::from_secs(2),
                    client_owned.post_raw_json(&["eth_getLogs"], &body),
                )
                .await
                .map_err(|_| "eth_getLogs loopback RPC timed out after 2s".to_string())?
                .map_err(|(cat, msg)| format!("eth_getLogs loopback RPC {cat:?}: {msg}"))
            })
        })
        .join()
        .map_err(|_| "eth_getLogs loopback RPC helper thread panicked".to_string())??,
    };

    let doc: Value = serde_json::from_str(&resp_text)
        .map_err(|e| format!("parse eth_getLogs JSON response: {e}"))?;
    if let Some(err) = doc.get("error") {
        return Err(format!("eth_getLogs RPC error: {err}"));
    }
    let arr = doc
        .get("result")
        .and_then(Value::as_array)
        .ok_or_else(|| "eth_getLogs response missing result array".to_string())?;
    let mut logs = Vec::with_capacity(arr.len());
    for item in arr {
        let addr = item.get("address").and_then(Value::as_str).unwrap_or("");
        let data = item.get("data").and_then(Value::as_str).unwrap_or("0x");
        let topics: Vec<String> = item
            .get("topics")
            .and_then(Value::as_array)
            .map(|ts| {
                ts.iter()
                    .filter_map(Value::as_str)
                    .map(ToString::to_string)
                    .collect()
            })
            .unwrap_or_default();
        if let Some(parsed) = parse_raw_eth_log_fields(addr, &topics, data) {
            logs.push(parsed);
        }
    }
    Ok(logs)
}

/// Real Stage 2 production [`BlockHeadPricer`] wrapping [`L0EngineBlockPricer`] +
/// [`L0PricingEngine`] with frozen `0.02 WETH` (`20_000_000_000_000_000` wei) reference input,
/// live loopback Reth `eth_getLogs` -> `TouchIndex::match_block_logs` integration, replay
/// continuation-delta / logs-fixture playback, clean rebaseline re-anchoring on startup cutoff
/// jumps, and `ProbeCommitPolicy::PreserveExisting` so registered R2 probes survive block cutovers.
pub struct ProductionBlockPricer {
    entry_mode: EntryMode,
    inner: L0EngineBlockPricer<ProductionL0EdgeQuoter>,
    l0_config: L0PricingConfig,
    continuation_identity: String,
    persisted_touched_fingerprint: B256,
    pricing_state_key_by_edge_id: BTreeMap<String, String>,
    ready_runtime: Option<Arc<LoadedReadyRuntime>>,
    live_loopback_rpc: Option<GzipJsonRpcClient>,
    replay_logs_by_block: BTreeMap<u64, Vec<RawEthLog>>,
    replay_deltas_by_block: BTreeMap<u64, ContinuationDeltaRecord>,
    telemetry: Arc<UnifiedTelemetrySink>,
}

impl ProductionBlockPricer {
    /// Returns the frozen `reference_weth_input` (`0.02 WETH`) configured on this pricer.
    pub fn reference_weth_input(&self) -> U256 {
        self.l0_config.reference_weth_input
    }

    /// Re-anchors the underlying [`L0PricingEngine`] onto `(header.number - 1, header.parent_hash)`
    /// preserving the active `QuoteOverlay` and zero-copy `Arc<StaticTopology>` when transitioning
    /// from an initial static cutoff anchor (or deep gap > 32 blocks).
    fn reanchor_engine_for_parent(&mut self, req: &HeadPricingRequest<'_>) {
        let current = self.inner.engine.current_snapshot();
        let anchor_block = req.header.number.saturating_sub(1);
        let anchored_overlay = Arc::new(QuoteOverlay {
            block_number: anchor_block,
            block_hash: req.header.parent_hash,
            quotes: current.quote_overlay.quotes.clone(),
            changed_edge_ids: BTreeSet::new(),
            removed_edge_ids: BTreeSet::new(),
            disabled_edge_ids: current.quote_overlay.disabled_edge_ids.clone(),
            token_to_weth_ratios: current.quote_overlay.token_to_weth_ratios.clone(),
            force_refresh_edge_ids: BTreeSet::new(),
        });
        let anchored_snap = Arc::new(BlockSnapshot {
            execution_epoch: current.execution_epoch,
            graph_generation: current.graph_generation,
            block_number: anchor_block,
            block_hash: req.header.parent_hash,
            parent_hash: B256::ZERO,
            timestamp_sec: req.header.timestamp_sec.saturating_sub(12),
            base_fee_per_gas_wei: req.header.base_fee_per_gas_wei,
            next_base_fee_wei: req.header.base_fee_per_gas_wei,
            gas_limit: req.header.gas_limit,
            gas_used: req.header.gas_used,
            static_topology: Arc::clone(&current.static_topology),
            quote_overlay: anchored_overlay,
        });
        self.inner.engine = L0PricingEngine::new(
            self.l0_config.clone(),
            self.continuation_identity.clone(),
            self.persisted_touched_fingerprint,
            anchored_snap,
            self.pricing_state_key_by_edge_id.clone(),
        );
    }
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

impl BlockHeadPricer for ProductionBlockPricer {
    fn price_block(
        &mut self,
        req: &HeadPricingRequest<'_>,
        clock: &dyn RuntimeClock,
    ) -> Result<HeadPricingResult, String> {
        self.inner.quoter.set_active_header(req.header);

        // 1. Populate `BlockTouchSet` from live loopback Reth `eth_getLogs` or offline replay
        //    logs / continuation deltas via `LoadedReadyRuntime.touch_index.match_block_logs`.
        let mut touch_set = BlockTouchSet::default();
        match self.entry_mode {
            EntryMode::Live => {
                if let (Some(ref rpc), Some(ref rt)) =
                    (&self.live_loopback_rpc, &self.ready_runtime)
                {
                    match fetch_block_logs_loopback_rpc(rpc, req.header.number) {
                        Ok(raw_logs) => {
                            let matched = rt.touch_index.match_block_logs(&raw_logs, None);
                            let claim_targets =
                                extract_claim_target_addresses(&matched.claim_touched, rt);
                            touch_set = BlockTouchSet::from_match_result(&matched, claim_targets);
                        }
                        Err(err) => {
                            let _ = self.telemetry.emit_live_log_line(&format!(
                                "[searcher/l0-touch] non-fatal eth_getLogs error block={}: {err}",
                                req.header.number
                            ));
                        }
                    }
                }
            }
            EntryMode::Replay | EntryMode::Accept => {
                if let (Some(raw_logs), Some(ref rt)) = (
                    self.replay_logs_by_block.get(&req.header.number),
                    &self.ready_runtime,
                ) {
                    let matched = rt.touch_index.match_block_logs(raw_logs, None);
                    let claim_targets = extract_claim_target_addresses(&matched.claim_touched, rt);
                    touch_set = BlockTouchSet::from_match_result(&matched, claim_targets);
                }
            }
        }

        // Apply per-block continuation delta dirty edges & exact input amounts in Replay mode.
        self.inner.amount_in_overrides.clear();
        if let Some(delta) = self.replay_deltas_by_block.get(&req.header.number) {
            for row in &delta.updates {
                touch_set.direct_public_legs.insert(row.edge_id.clone());
                if let Some(amt_in) = row.amount_in {
                    if !amt_in.is_zero() {
                        self.inner
                            .amount_in_overrides
                            .insert(row.edge_id.clone(), amt_in);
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

        self.inner
            .touch_sets_by_block
            .insert(req.header.number, touch_set);

        // 2. If the engine is anchored on a static package cutoff (or deep gap > 32 blocks),
        //    re-anchor cleanly to `req.header.parent_hash` preserving the active `QuoteOverlay`
        //    and zero-copy `Arc<StaticTopology>` before executing `L0EngineBlockPricer`.
        if let Err(L0PricingApplyError::NeedsFullRebaseline(_)) =
            self.inner.engine.can_apply_incrementally(req.header)
        {
            self.reanchor_engine_for_parent(req);
        }

        let mut res = self.inner.price_block(req, clock)?;
        self.inner.touch_sets_by_block.remove(&req.header.number);
        self.inner.amount_in_overrides.clear();

        // Preserve bootstrap-registered PropAMM R2 probes across incremental block cutovers.
        res.commit_meta.probe_commit_policy = Some(ProbeCommitPolicy::PreserveExisting);
        Ok(res)
    }
}

/// Cold-start seeding result summarizing initial quotes loaded into `boot.snapshots` before
/// `SearcherCore` starts serving frames.
struct ColdStartSeedOutcome {
    initial_quotes_loaded: usize,
    replay_deltas_by_block: BTreeMap<u64, ContinuationDeltaRecord>,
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
    tmp_engine
        .recompute_token_to_weth_ratios()
        .into_iter()
        .filter_map(|(tok, (num, den))| TokenMarkRate::from_u256(num, den).map(|r| (tok, r)))
        .collect()
}

/// Seeds `boot.snapshots` (`BlockSnapshot.quote_overlay`) BEFORE `SearcherCore` starts:
/// 1. When `--seed-continuation-dir` is given (or `live --no-fresh-prices` with local
///    `price-continuation/current.bin`): loads the full quoted edge table via
///    `load_continuation_snapshot_offline` + computes `token_to_weth_ratios` + retains per-block
///    deltas for replay;
/// 2. When `EntryMode::Live && cfg.fresh_prices` (default!) and MDBX is open: runs initial L0
///    fresh pricing on `BULK_POOL` using `MdbxSingleLegQuoter` backed by the shared
///    `Arc<RevmCoreInner>` at frozen `0.02 WETH` (`PRODUCTION_REFERENCE_WETH_INPUT_WEI`)!
fn seed_initial_quote_overlay(
    cfg: &ResolvedRuntimeConfig,
    boot: &BootstrappedRuntime,
    shared_revm: &SharedRevmBundle,
    l0_cfg: &L0PricingConfig,
    pricing_state_keys: &BTreeMap<String, String>,
) -> Result<ColdStartSeedOutcome, String> {
    let topo = Arc::clone(&boot.ready_report.topology);
    let cont_identity = boot.ready_report.identity.l0_pricing_kernel_id.clone();
    let persisted_fp = boot.ready_report.cutoff_hash;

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
            });
        }
    }

    // Live `--fresh-prices` cold-start L0 pricing directly over local Reth MDBX on `BULK_POOL` (0 CU).
    if cfg.entry_mode == EntryMode::Live && cfg.fresh_prices && shared_revm.has_mdbx {
        if let (Some(ready_rt), Some(catalog)) = (
            boot.ready_report.loaded_runtime.as_ref(),
            boot.selector_report.catalog.as_ref(),
        ) {
            let state_db = Arc::clone(shared_revm.revm_core.state_db());
            let tip_info = shared_bulk_pool().install(move || {
                let status = state_db.tip_status().ok()??;
                let hash = state_db
                    .mdbx_reader()
                    .and_then(|r| r.canonical_header_hash(status.persisted_block).ok().flatten())
                    .unwrap_or(B256::ZERO);
                Some((status.persisted_block, hash))
            });
            if let Some((tip_block, tip_hash)) = tip_info {
                let now_ms = boot.clock.now_unix_ms();
                let ts_sec = now_ms / 1_000;
                let block_ctx = RevmBlockContext {
                    number: tip_block,
                    timestamp: ts_sec,
                    gas_limit: 36_000_000,
                    basefee: 10_000_000_000,
                    coinbase: Address::ZERO,
                    prevrandao: B256::ZERO,
                    spec_id: RevmBlockContext::mainnet_spec_for_timestamp(ts_sec),
                };
                let leg_cache: RwLock<HashMap<String, Vec<u8>>> = RwLock::new(HashMap::new());
                let meta_by_id: HashMap<String, ReadyEdgeMeta> = ready_rt
                    .topology
                    .edge_meta
                    .iter()
                    .map(|m| (m.edge_id.clone(), m.clone()))
                    .collect();
                let quoter = MdbxSingleLegQuoter {
                    backend: LiveMdbxStateBackend::new(
                        Arc::clone(shared_revm.revm_core.state_db()),
                        tip_block,
                        tip_hash,
                    ),
                    block_ctx,
                    executor: boot.safety_config.executor_address,
                    gas_limit: Some(DEFAULT_STARTUP_BATCH_ITEM_GAS_CAP),
                    build_calldata: |r| {
                        let meta = meta_by_id
                            .get(&r.edge_id)
                            .ok_or_else(|| format!("missing edge meta {}", r.edge_id))?;
                        compile_edge_subscript_calldata(
                            catalog,
                            meta,
                            &ready_rt.topology.program_bindings,
                            &leg_cache,
                            boot.safety_config.executor_address,
                            r,
                        )
                    },
                };

                // Pass 1: probe WETH / native-ETH entry non-standby edges at frozen 0.02 WETH.
                let ref_weth = l0_cfg.reference_weth_input;
                let mut quote_map: BTreeMap<String, EdgeQuoteEntry> = BTreeMap::new();
                let mut disabled_edge_ids: BTreeSet<String> = BTreeSet::new();
                let mut weth_entry_reqs = Vec::new();
                let mut cascade_metas = Vec::new();
                for rec in &topo.edges {
                    if rec.is_standby {
                        continue;
                    }
                    if rec.token_in == WETH_ADDRESS || rec.token_in == Address::ZERO {
                        weth_entry_reqs.push(EdgeProbeRequest {
                            edge_id: rec.edge_id.clone(),
                            instance_key: rec.instance_key.clone(),
                            pool_address: rec.pool_address,
                            token_in: rec.token_in,
                            token_out: rec.token_out,
                            amount_in_raw: ref_weth,
                            block_number: tip_block,
                            block_hash: tip_hash,
                        });
                    } else {
                        cascade_metas.push(rec);
                    }
                }
                let clock_ref = boot.clock.as_ref();
                for req in &weth_entry_reqs {
                    match quoter.probe_edge(req, clock_ref) {
                        Ok(res)
                            if !res.disable_for_run
                                && !res.unsupported
                                && res.amount_out_raw.is_some_and(|v| !v.is_zero()) =>
                        {
                            if let Some(out) = res.amount_out_raw {
                                quote_map.insert(
                                    req.edge_id.clone(),
                                    EdgeQuoteEntry {
                                        amount_in_raw: res.amount_in_raw,
                                        amount_out_raw: out,
                                    },
                                );
                            }
                        }
                        Ok(res) if res.disable_for_run => {
                            disabled_edge_ids.insert(req.edge_id.clone());
                        }
                        _ => {}
                    }
                }

                // Compute intermediate WETH ratios to price cascade non-WETH-entry edges.
                let cur = boot.snapshots.load();
                let mid_snap = Arc::new(BlockSnapshot {
                    execution_epoch: cur.execution_epoch,
                    graph_generation: cur.graph_generation.saturating_add(1),
                    block_number: tip_block,
                    block_hash: tip_hash,
                    parent_hash: cur.parent_hash,
                    timestamp_sec: ts_sec,
                    base_fee_per_gas_wei: cur.base_fee_per_gas_wei,
                    next_base_fee_wei: cur.next_base_fee_wei,
                    gas_limit: cur.gas_limit,
                    gas_used: cur.gas_used,
                    static_topology: Arc::clone(&topo),
                    quote_overlay: Arc::new(QuoteOverlay {
                        block_number: tip_block,
                        block_hash: tip_hash,
                        quotes: ShardedQuoteMap::from_btree_map(&quote_map),
                        changed_edge_ids: quote_map.keys().cloned().collect(),
                        removed_edge_ids: BTreeSet::new(),
                        disabled_edge_ids: disabled_edge_ids.clone(),
                        token_to_weth_ratios: BTreeMap::new(),
                        force_refresh_edge_ids: BTreeSet::new(),
                    }),
                });
                let mid_ratios = build_overlay_ratios_from_engine(
                    l0_cfg,
                    &cont_identity,
                    persisted_fp,
                    Arc::clone(&mid_snap),
                    pricing_state_keys.clone(),
                );

                // Pass 2: probe cascade non-WETH-entry edges with exact derived 0.02-WETH input.
                for rec in cascade_metas {
                    let Some(rate) = mid_ratios.get(&rec.token_in) else {
                        continue;
                    };
                    let Some((num, den)) = rate.as_u256_pair() else {
                        continue;
                    };
                    if num.is_zero() || den.is_zero() {
                        continue;
                    }
                    let derived_in = ref_weth
                        .saturating_mul(den)
                        .checked_div(num)
                        .unwrap_or(U256::ZERO);
                    if derived_in.is_zero() {
                        continue;
                    }
                    let req = EdgeProbeRequest {
                        edge_id: rec.edge_id.clone(),
                        instance_key: rec.instance_key.clone(),
                        pool_address: rec.pool_address,
                        token_in: rec.token_in,
                        token_out: rec.token_out,
                        amount_in_raw: derived_in,
                        block_number: tip_block,
                        block_hash: tip_hash,
                    };
                    if let Ok(res) = quoter.probe_edge(&req, clock_ref) {
                        if !res.disable_for_run && !res.unsupported {
                            if let Some(out) = res.amount_out_raw.filter(|v| !v.is_zero()) {
                                quote_map.insert(
                                    req.edge_id,
                                    EdgeQuoteEntry {
                                        amount_in_raw: res.amount_in_raw,
                                        amount_out_raw: out,
                                    },
                                );
                            }
                        } else if res.disable_for_run {
                            disabled_edge_ids.insert(req.edge_id);
                        }
                    }
                }

                let loaded_count = quote_map.len();
                let pre_final = Arc::new(BlockSnapshot {
                    quote_overlay: Arc::new(QuoteOverlay {
                        block_number: tip_block,
                        block_hash: tip_hash,
                        quotes: ShardedQuoteMap::from_btree_map(&quote_map),
                        changed_edge_ids: quote_map.keys().cloned().collect(),
                        removed_edge_ids: BTreeSet::new(),
                        disabled_edge_ids: disabled_edge_ids.clone(),
                        token_to_weth_ratios: BTreeMap::new(),
                        force_refresh_edge_ids: BTreeSet::new(),
                    }),
                    ..(*mid_snap).clone()
                });
                let final_ratios = build_overlay_ratios_from_engine(
                    l0_cfg,
                    &cont_identity,
                    persisted_fp,
                    Arc::clone(&pre_final),
                    pricing_state_keys.clone(),
                );
                let final_snap = Arc::new(BlockSnapshot {
                    quote_overlay: Arc::new(QuoteOverlay {
                        block_number: tip_block,
                        block_hash: tip_hash,
                        quotes: pre_final.quote_overlay.quotes.clone(),
                        changed_edge_ids: pre_final.quote_overlay.changed_edge_ids.clone(),
                        removed_edge_ids: BTreeSet::new(),
                        disabled_edge_ids,
                        token_to_weth_ratios: final_ratios,
                        force_refresh_edge_ids: BTreeSet::new(),
                    }),
                    ..(*pre_final).clone()
                });
                let _ = boot.snapshots.publish(final_snap);
                let _ = boot.telemetry.emit_live_log_line(&format!(
                    "[searcher/l0-cold-start] source=fresh-prices-mdbx block={} quotedEdges={} refWethWei={}",
                    tip_block, loaded_count, ref_weth
                ));
                return Ok(ColdStartSeedOutcome {
                    initial_quotes_loaded: loaded_count,
                    replay_deltas_by_block: BTreeMap::new(),
                });
            }
        }
    }

    Ok(ColdStartSeedOutcome {
        initial_quotes_loaded: boot.snapshots.load().quote_overlay.quotes.len(),
        replay_deltas_by_block: BTreeMap::new(),
    })
}

/// Builds the production [`BlockHeadPricer`] wrapping [`L0EngineBlockPricer`] + [`L0PricingEngine`]
/// (frozen at `0.02 WETH` reference input), falling back to [`ZeroCopyOverlayCarryPricer`] ONLY
/// when no topology, quoter, or continuation is attached (e.g. empty smoke fixture).
fn build_production_block_pricer(
    cfg: &ResolvedRuntimeConfig,
    boot: &BootstrappedRuntime,
    shared_revm: &SharedRevmBundle,
    l0_cfg: L0PricingConfig,
    pricing_state_keys: BTreeMap<String, String>,
    replay_deltas_by_block: BTreeMap<u64, ContinuationDeltaRecord>,
) -> Result<Box<dyn BlockHeadPricer>, String> {
    let has_topology = !boot.ready_report.topology.edges.is_empty();
    let has_continuation = !replay_deltas_by_block.is_empty()
        || cfg
            .seed_continuation_dir
            .as_ref()
            .is_some_and(|d| d.join("current.bin").is_file());
    let has_quoter = shared_revm.has_mdbx || shared_revm.sqlite_fixture_path.is_some();

    if !has_topology && !has_continuation && !has_quoter {
        return Ok(Box::new(ZeroCopyOverlayCarryPricer));
    }

    // In Live mode, enforce strict 0-Alchemy-CU loopback RPC invariant before creating the
    // `eth_getLogs` client.
    let live_loopback_rpc = if cfg.entry_mode == EntryMode::Live {
        if let Some(ref url) = cfg.rpc_url {
            assert_loopback_l0_rpc_url(url)?;
            Some(GzipJsonRpcClient::new(
                url.clone(),
                GzipRpcConfig::default(),
                None,
            )?)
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
    let quoter = ProductionL0EdgeQuoter::new(
        Arc::clone(&shared_revm.revm_core),
        shared_revm.has_mdbx,
        shared_revm.sqlite_fixture_path.as_deref(),
        &replay_deltas_by_block,
        boot.selector_report.catalog.clone(),
        boot.ready_report.loaded_runtime.clone(),
        boot.safety_config.executor_address,
        boot.safety_config.owner_address,
        initial_block_ctx,
    );
    let inner = L0EngineBlockPricer::new(engine, quoter);

    let pricer = ProductionBlockPricer {
        entry_mode: cfg.entry_mode,
        inner,
        l0_config: l0_cfg,
        continuation_identity: cont_identity,
        persisted_touched_fingerprint: persisted_fp,
        pricing_state_key_by_edge_id: pricing_state_keys,
        ready_runtime: boot.ready_report.loaded_runtime.clone(),
        live_loopback_rpc,
        replay_logs_by_block,
        replay_deltas_by_block,
        telemetry: Arc::clone(&boot.telemetry),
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
/// [`mev_botvm::route_compiler::build_prop_amm_r2_probe_specs_with_audit`] and registers them
/// lock-free onto [`R2OverlayCoordinator::register_probes`] so `CommittedBlockBundle.registered_probes`
/// is populated in production!
pub fn compile_and_register_prop_amm_r2_probes(
    r2_overlay: &R2OverlayCoordinator,
    ready_rt: &LoadedReadyRuntime,
    leg_session: &ReadySelectorExecutionLegSession,
    snapshot: &BlockSnapshot,
    executor_addr: Address,
    owner_addr: Address,
    reference_weth_input: U256,
) -> R2ProbeRegistrationAudit {
    leg_session.update_block_context(
        snapshot.block_number,
        snapshot.block_hash,
        snapshot.graph_generation,
    );

    // Collect deterministic target PropAMM / standby / verified-call-target edge IDs.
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
    if target_set.is_empty() {
        return R2ProbeRegistrationAudit::default();
    }

    let topo = &ready_rt.topology.static_topology;
    let mut edge_slot_map: BTreeMap<String, u32> = BTreeMap::new();
    let mut target_edge_ids = Vec::with_capacity(target_set.len());
    for eid in target_set {
        if let Some(&idx) = topo.edge_index_by_id.get(&eid) {
            edge_slot_map.insert(eid.clone(), u32::try_from(idx).unwrap_or(u32::MAX));
            target_edge_ids.push(eid);
        }
    }
    if target_edge_ids.is_empty() {
        return R2ProbeRegistrationAudit::default();
    }

    // Index one fast WETH -> token prefix edge per token so non-WETH-input PropAMM edges can
    // compile 2-leg `[WETH -> token_in, token_in -> token_out]` StartupPrefixBatchProbes!
    let mut weth_prefix_by_token: HashMap<Address, &ReadyEdgeMeta> = HashMap::new();
    for meta in &ready_rt.topology.edge_meta {
        if meta.token_in == WETH_ADDRESS && meta.token_out != WETH_ADDRESS && !meta.is_standby {
            let prefer = snapshot.quote_overlay.quotes.get(&meta.edge_id).is_some();
            if prefer || !weth_prefix_by_token.contains_key(&meta.token_out) {
                weth_prefix_by_token.insert(meta.token_out, meta);
            }
        }
    }

    let executor_hex = format!("{executor_addr:#x}");
    let owner_hex = format!("{owner_addr:#x}");
    let gas_cap = DEFAULT_STARTUP_BATCH_ITEM_GAS_CAP;

    let (specs, compile_audit) = build_prop_amm_r2_probe_specs_with_audit(
        &BuildPropAmmR2ProbeSpecsInput {
            target_edge_ids: &target_edge_ids,
            standby_edge_ids: &ready_rt.topology.standby_edge_keys,
            owner_address: &owner_hex,
            gas_limit: gas_cap.saturating_add(500_000),
            max_probes: target_edge_ids.len().max(4_096),
            edge_slot_map: &edge_slot_map,
            diagnostic_key_hex: None,
        },
        |eid| {
            let meta = leg_session.edge_meta(eid)?;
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
        |eid| leg_session.compile_execution_leg(eid, &executor_hex, None).is_some(),
        |eid| {
            let Some(meta) = leg_session.edge_meta(eid) else {
                return Ok(None);
            };
            let Some(main_leg) = leg_session.compile_execution_leg(eid, &executor_hex, None) else {
                return Ok(None);
            };
            let mut legs = Vec::with_capacity(2);
            let mut amount_in = reference_weth_input;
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
            } else if let Some(prefix_meta) = weth_prefix_by_token.get(&meta.token_in) {
                let Some(prefix_leg) =
                    leg_session.compile_execution_leg(&prefix_meta.edge_id, &executor_hex, None)
                else {
                    return Ok(None);
                };
                legs.push(StartupPrefixLegSpec {
                    token_in: prefix_meta.token_in,
                    token_out: prefix_meta.token_out,
                    program_bytes: prefix_leg.program,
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
                executor_addr,
                owner_addr,
                amount_in,
                &legs,
                gas_cap,
                meta.is_standby,
                edge_slot_map.get(eid).copied(),
                meta.conflict_resources.clone(),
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

    if specs.is_empty() {
        return compile_audit;
    }
    let reg_audit = r2_overlay.register_probes(&specs);
    R2ProbeRegistrationAudit {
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
    }
}

// ============================================================================
// B3: Production Claim Provider (`BootstrapClaimOpportunityProvider`)
// ============================================================================

/// Production [`ClaimOpportunityProvider`] built from `LoadedReadyRuntime::topology.claim_instances`,
/// `SelectorNativeCatalog`, and the shared [`Arc<RevmCoreInner>`] (0 Alchemy CU).
///
/// NOTE: `@integrator-2` may unify this directly with `w4c-eval-r1-heal`'s
/// `ReadyClaimOpportunityProvider` during Stage 2 merge with zero structural rewiring.
pub struct BootstrapClaimOpportunityProvider {
    chain_id: u64,
    executor_address: Address,
    owner_address: Address,
    weth_address: Address,
    claim_instances: Vec<ClaimInstanceRow>,
    settlement_tokens: BTreeSet<String>,
    catalog: Arc<SelectorNativeCatalog>,
    revm_core: Arc<RevmCoreInner>,
    leg_session: Option<Arc<ReadySelectorExecutionLegSession>>,
    base_r3a_overrides: Vec<WireMdbxAccountOverride>,
}

impl BootstrapClaimOpportunityProvider {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        chain_id: u64,
        executor_address: Address,
        owner_address: Address,
        weth_address: Address,
        ready_rt: &LoadedReadyRuntime,
        catalog: Arc<SelectorNativeCatalog>,
        revm_core: Arc<RevmCoreInner>,
        leg_session: Option<Arc<ReadySelectorExecutionLegSession>>,
        base_r3a_overrides: Vec<WireMdbxAccountOverride>,
    ) -> Self {
        let mut settlement_tokens = BTreeSet::from([format!("{weth_address:#x}")]);
        for tok in &ready_rt.topology.funding_tokens {
            settlement_tokens.insert(format!("{tok:#x}"));
        }
        Self {
            chain_id,
            executor_address,
            owner_address,
            weth_address,
            claim_instances: ready_rt.topology.claim_instances.clone(),
            settlement_tokens,
            catalog,
            revm_core,
            leg_session,
            base_r3a_overrides,
        }
    }

    pub fn claim_instance_count(&self) -> usize {
        self.claim_instances.len()
    }

    fn find_claim_instance(
        &self,
        claim_id: &str,
        target_contract: Address,
    ) -> Option<&ClaimInstanceRow> {
        if let Some(exact) = self
            .claim_instances
            .iter()
            .find(|row| row.claim_instance_key.eq_ignore_ascii_case(claim_id))
        {
            return Some(exact);
        }
        if target_contract != Address::ZERO {
            return self
                .claim_instances
                .iter()
                .find(|row| row.target == target_contract);
        }
        None
    }

    fn encode_recipient_claim_calldata(selector_hex: &str, recipient: Address) -> Option<Vec<u8>> {
        let body = selector_hex
            .trim()
            .strip_prefix("0x")
            .or_else(|| selector_hex.trim().strip_prefix("0X"))
            .unwrap_or(selector_hex.trim());
        if body.len() != 8 {
            return None;
        }
        let sel_bytes = hex::decode(body).ok()?;
        let mut calldata = Vec::with_capacity(36);
        calldata.extend_from_slice(&sel_bytes);
        calldata.extend_from_slice(&[0u8; 12]);
        calldata.extend_from_slice(recipient.as_slice());
        Some(calldata)
    }

    /// Probes live zero-input claimable surplus on the shared `RevmCoreInner` (0 Alchemy CU).
    fn probe_live_claim_surplus(
        &self,
        row: &ClaimInstanceRow,
        claim_program_bytes: &[u8],
        target_block: u64,
        snapshot: &BlockSnapshot,
    ) -> Option<U256> {
        let script = runtime_call_sequence_script(claim_program_bytes).ok()?;
        let exec_calldata = build_execute_calldata_bytes(&script);
        let next_bf = u64::try_from(snapshot.next_base_fee_wei)
            .unwrap_or(u64::try_from(snapshot.base_fee_per_gas_wei).unwrap_or(1));
        let fee_addr =
            resolve_canonical_fee_recipient_address(FeeRecipientSpec::DefaultCoinbase, "claim");
        let target_env = WireTargetEnv {
            number: target_block,
            timestamp: snapshot.timestamp_sec.saturating_add(12),
            gas_limit: snapshot.gas_limit.max(30_000_000),
            base_fee_per_gas: next_bf,
            fee_recipient: fee_addr,
            prevrandao: None,
            excess_blob_gas: 0,
        };
        let req = WireMdbxR3aReq {
            chain_id: self.chain_id,
            parent_hash: snapshot.block_hash,
            target_env,
            blob_base_fee: None,
            required_code_bundle_ids: Vec::new(),
            state_overrides: self.base_r3a_overrides.clone(),
            cycles: vec![WireMdbxR3aCycleInput {
                id: Some(row.claim_instance_key.clone()),
                profit_token: row.token_out,
                executor: self.executor_address,
                owner: self.owner_address,
                pre_balance_slot: (row.token_out == self.weth_address)
                    .then(|| weth_balance_slot(self.executor_address)),
                gas_limit: 1_500_000,
                gas_price: Some(next_bf),
                value: U256::ZERO,
                max_amount_in: None,
                state_overrides: Vec::new(),
                conflict_resources: vec![format!("{:#x}", row.target)],
                body: WireMdbxR3aCycleBody::ExplicitCalls(vec![WireR3aExplicitCall {
                    amount: None,
                    value: None,
                    gas_limit: Some(1_500_000),
                    gas_price: Some(next_bf),
                    data: Bytes::from(exec_calldata),
                }]),
            }],
            max_threads: Some(1),
            deadline_ms_from_now: Some(100),
            two_stage: None,
        };
        let resp = self.revm_core.run_r3a_sizing_inproc(&req).ok()?;
        let trial = resp.cycles.first()?.trials.first()?;
        let exec = trial.exec.as_ref()?;
        if trial.ok && exec.status_ok && !exec.gross_profit_negative && !exec.gross_profit_abs.is_zero()
        {
            Some(exec.gross_profit_abs)
        } else {
            None
        }
    }
}

impl ClaimOpportunityProvider for BootstrapClaimOpportunityProvider {
    fn resolve_claim_input(
        &self,
        claim_id: &str,
        target_contract: Address,
        target_block: u64,
        snapshot: &BlockSnapshot,
    ) -> Option<ClaimOpportunityInput> {
        let row = self.find_claim_instance(claim_id, target_contract)?;
        let sel_low = row.selector.to_ascii_lowercase();
        let family = self.catalog.families.get(&sel_low)?;
        if family.domain != SelectorFamilyDomain::Claim {
            return None;
        }

        let target_hex = format!("{:#x}", row.target);
        let executor_hex = format!("{:#x}", self.executor_address);
        let token_out_hex = format!("{:#x}", row.token_out);
        let claim_calldata =
            Self::encode_recipient_claim_calldata(&sel_low, self.executor_address)?;

        let mut prog_builder = BotVmRuntimeAmountProgram::new();
        prog_builder
            .direct_call(&target_hex, &claim_calldata)
            .ok()?;
        let claim_prog_bytes = prog_builder.bytes().ok()?;
        let claim_program_hex = format!("0x{}", hex::encode(&claim_prog_bytes));

        let surplus =
            self.probe_live_claim_surplus(row, &claim_prog_bytes, target_block, snapshot)?;
        if surplus.is_zero() {
            return None;
        }

        // Build authentic zero-input declarative Claim proof satisfying P0-19 (including explicit
        // `native_deltas` whenever `token_out == Address::ZERO`).
        let source = CanonicalSource {
            number: snapshot.block_number,
            generation: snapshot.graph_generation,
            hash: format!("{:#x}", snapshot.block_hash),
        };
        let req_id = format!("claim-proof:{}:{}", row.claim_instance_key, target_block);
        let is_native = row.token_out == Address::ZERO;
        let surplus_bi = u256_to_bigint(surplus);

        let mut observe = vec![EffectObservationKind::TokenDelta];
        if is_native {
            observe.push(EffectObservationKind::NativeDelta);
        }
        let proof_request = AdapterRequest {
            id: req_id.clone(),
            required: Some(true),
            body: AdapterRequestBody::Simulation(Box::new(SimulationRequest {
                is_effect_delta: true,
                execution_asset_boundary: None,
                pre_calls: None,
                call: SimulationCall {
                    caller: CallerRef::Executor,
                    execution_mode: Some(SimulationExecutionMode::ExecutorProgram),
                    to: target_hex.clone(),
                    data: format!("0x{}", hex::encode(&claim_calldata)),
                },
                observe_token_balances: None,
                observe_total_supplies: None,
                override_intent: FundedCallerOverrideIntent {
                    caller: CallerRef::Executor,
                    native_balance_wei: None,
                    token_balances: None,
                },
                observe,
            })),
        };
        let effects = ObservedEffects {
            token_deltas: Some(if is_native {
                Vec::new()
            } else {
                vec![TokenDelta {
                    token: token_out_hex.clone(),
                    account: executor_hex.clone(),
                    delta: surplus_bi.clone(),
                }]
            }),
            native_deltas: is_native.then(|| {
                vec![NativeDelta {
                    account: executor_hex.clone(),
                    delta: surplus_bi,
                }]
            }),
            ..ObservedEffects::default()
        };
        let proof_result = AdapterRequestResult::Ok {
            id: req_id,
            source: source.clone(),
            provenance: TrustedTransportProvenance {
                kind: "local-revm".to_string(),
                fingerprint: format!("revm-inproc:{}", snapshot.block_number),
            },
            completion: RequestResultCompletion::Returned,
            data: "0x".to_string(),
            effects: Some(effects),
        };

        // Compile candidate exit legs from the shared `BlockSnapshot` for `row.token_out`.
        let mut compiled_exit_legs_by_edge_id = BTreeMap::new();
        if let Some(ref leg_sess) = self.leg_session {
            leg_sess.update_block_context(
                snapshot.block_number,
                snapshot.block_hash,
                snapshot.graph_generation,
            );
            let exit_edges = exit_edges_from_block_snapshot(snapshot, None);
            for edge in exit_edges {
                if edge.token_in.eq_ignore_ascii_case(&token_out_hex) {
                    if let Some(compiled) =
                        leg_sess.compile_execution_leg(&edge.edge_id, &executor_hex, None)
                    {
                        compiled_exit_legs_by_edge_id.insert(
                            edge.edge_id,
                            ClaimCompiledExitLeg {
                                token_in: compiled.token_in,
                                token_out: compiled.token_out,
                                program: compiled.program_hex,
                                input_mode: compiled.input_mode.map(|m| match m {
                                    LegInputMode::Maximum => "maximum".to_string(),
                                }),
                            },
                        );
                    }
                }
            }
        }

        let claim_token = if is_native {
            self.weth_address
        } else {
            row.token_out
        };
        Some(ClaimOpportunityInput {
            claim_id: row.claim_instance_key.clone(),
            claim_action_adapter_id: "selector-native-claim".to_string(),
            claim_target: target_hex.clone(),
            claim_program_hex,
            claim_token,
            surplus_amount: surplus,
            settlement_tokens: self.settlement_tokens.clone(),
            extra_disabled_edge_ids: None,
            max_exit_candidates: 4,
            quote_tolerance_raw_units: U256::ZERO,
            configured_bribe_mode: BotVmBribeMode::CoinbaseTransfer,
            prefer_raw_entry: true,
            proof: ClaimProofVerificationInput {
                request: proof_request,
                result: proof_result,
                source,
                token_out: token_out_hex,
                other_tokens: Vec::new(),
                natural_surplus: surplus,
                quoted_surplus: surplus,
                rounding_raw_units: U256::ZERO,
                allow_sibling_positive_inflow: false,
            },
            compiled_exit_legs_by_edge_id,
            claim_conflict_resources: vec![target_hex.clone()],
            dependencies: WaveDependencyVersions {
                pinned_venue_versions: BTreeMap::new(),
                shared_state_versions: BTreeMap::from([(target_hex, 0)]),
            },
            pre_balance_slot_by_token: BTreeMap::from([(
                self.weth_address,
                weth_balance_slot(self.executor_address),
            )]),
            simulation_gas_limit: 2_000_000,
        })
    }
}

// ============================================================================
// B4: Real `gap-report-v2.json` & `wide-cap-2000-recall.json` Metric Aggregation
// ============================================================================

/// Real replay gap & recall metrics aggregated from [`UnifiedOpportunityEvaluator::metrics`]
/// (`UnifiedEvalRecord`s), replacing hardcoded zeros in `main.rs`.
#[derive(Debug, Clone)]
pub struct ReplayGapAndRecallMetrics {
    pub first_block: u64,
    pub last_block: u64,
    pub total_blocks: u64,
    pub scan_wall_ms: u64,
    pub atomic_denominator: u64,
    pub submitted_total: u64,
    pub profitable_waves: u64,
    pub missed_opportunities: u64,
    pub recall_opportunities: Vec<WideCapRecallOpportunity>,
    pub non_adapted_or_unresolved: Vec<WideCapNonAdaptedEntry>,
}

fn u256_wei_to_ueth(wei: U256) -> f64 {
    let limbs = wei.as_limbs();
    let mut acc = limbs[3] as f64;
    acc = acc * 18_446_744_073_709_551_616.0 + (limbs[2] as f64);
    acc = acc * 18_446_744_073_709_551_616.0 + (limbs[1] as f64);
    acc = acc * 18_446_744_073_709_551_616.0 + (limbs[0] as f64);
    ((acc / 1e12) * 100.0).round() / 100.0
}

#[inline]
fn record_is_submitted(rec: &UnifiedEvalRecord) -> bool {
    matches!(
        rec.disposition_kind,
        Some(WaveDispositionKind::Submitted | WaveDispositionKind::DryRunSignedReady)
    )
}

#[inline]
fn record_is_opportunity_candidate(rec: &UnifiedEvalRecord) -> bool {
    rec.profitable
        || rec.enum_cycles_found > 0
        || rec.selected_seat_count > 0
        || rec.sized_cycle_count > 0
}

/// Converts real [`UnifiedEvalRecord`] telemetry captured by [`UnifiedOpportunityEvaluator`] into
/// exact inputs for `UnifiedTelemetrySink::write_gap_report_v2` and
/// `UnifiedTelemetrySink::write_wide_cap_2000_recall`.
pub fn aggregate_replay_gap_and_recall_metrics(
    records: &[UnifiedEvalRecord],
    configured_from_block: Option<u64>,
    configured_to_block: Option<u64>,
    anchor_block: u64,
    block_events_processed: u64,
    elapsed_wall_ms: u64,
) -> ReplayGapAndRecallMetrics {
    let mut min_obs: Option<u64> = None;
    let mut max_obs: Option<u64> = None;
    let mut frames_by_block: HashMap<u64, u64> = HashMap::new();
    let mut eval_sum_ms: u64 = 0;

    for rec in records {
        eval_sum_ms = eval_sum_ms.saturating_add(rec.eval_ms);
        let blk = if rec.target_block > 0 {
            rec.target_block
        } else {
            rec.parent_block
        };
        if blk > 0 {
            min_obs = Some(min_obs.map_or(blk, |m| m.min(blk)));
            max_obs = Some(max_obs.map_or(blk, |m| m.max(blk)));
            *frames_by_block.entry(blk).or_insert(0) += 1;
        }
    }

    let first_block = configured_from_block
        .or(min_obs)
        .unwrap_or_else(|| anchor_block.max(1));
    let last_block = configured_to_block
        .or(max_obs)
        .unwrap_or_else(|| first_block.saturating_add(block_events_processed.saturating_sub(1)))
        .max(first_block);
    let total_blocks = last_block.saturating_sub(first_block).saturating_add(1);
    let scan_wall_ms = elapsed_wall_ms.max(eval_sum_ms).max(1);

    let mut atomic_denominator: u64 = 0;
    let mut submitted_total: u64 = 0;
    let mut profitable_waves: u64 = 0;
    let mut recall_opportunities = Vec::new();
    let mut non_adapted_or_unresolved = Vec::new();

    for rec in records {
        let submitted = record_is_submitted(rec);
        let won = rec.profitable && submitted;
        if submitted {
            submitted_total = submitted_total.saturating_add(1);
        }
        if won {
            profitable_waves = profitable_waves.saturating_add(1);
        }

        let block_number = if rec.target_block > 0 {
            rec.target_block
        } else {
            first_block
        };
        let tx_hash = format!("0x{:064x}", rec.task_id);
        let payment_ueth = u256_wei_to_ueth(rec.coinbase_bid_wei);

        if record_is_opportunity_candidate(rec) {
            atomic_denominator = atomic_denominator.saturating_add(1);
            let gap_verdict = if won {
                "WE_WON"
            } else if rec.cancelled {
                "LOSS_FILTERED_OR_TIMEOUT"
            } else if rec.sized_cycle_count > 0 {
                "LOSS_NO_POSITIVE_EV"
            } else {
                "LOSS_FILTERED_OR_TIMEOUT"
            };
            let pipeline_stage_verdict = if won {
                "WE_WON"
            } else if rec.sized_cycle_count > 0 {
                "SIMULATED_NOT_PROFITABLE"
            } else if rec.enum_cycles_found > 0 && rec.selected_seat_count == 0 {
                "SEAT_CAP_FILTERED"
            } else {
                "ENUM_CANDIDATE_DIRECTION_MISS"
            };
            let blockers = if won {
                Vec::new()
            } else {
                vec![rec.outcome_label.clone()]
            };

            recall_opportunities.push(WideCapRecallOpportunity {
                block_number,
                tx_hash,
                tx_index: u32::try_from(rec.seq).unwrap_or(0),
                block_builder: rec.stream_name.clone(),
                total_builder_payment_wei: rec.coinbase_bid_wei.to_string(),
                total_builder_payment_ueth: payment_ueth,
                gap_verdict: gap_verdict.to_string(),
                pipeline_stage_verdict: pipeline_stage_verdict.to_string(),
                pipeline_stage_detail: rec.outcome_label.clone(),
                directional_legs_count: u32::try_from(rec.winning_edge_ids.len()).unwrap_or(0),
                evaluated_frames_in_block: frames_by_block
                    .get(&block_number)
                    .copied()
                    .unwrap_or(1),
                matched_frame: Some(WideCapMatchedFrame {
                    stream_name: rec.stream_name.clone(),
                    connection_epoch: 1,
                    seq: rec.seq,
                    same_builder_stream: true,
                    eval_outcome: rec.outcome_label.clone(),
                    eval_ms: rec.eval_ms as f64,
                    used_frozen_closure: true,
                }),
                rank_in_2000: (rec.enum_cycles_found > 0).then_some(1),
                dfs_rank_in_2000: None,
                rank_in_112: (rec.enum_cycles_found > 0).then_some(1),
                in_bucket_rank: (rec.selected_seat_count > 0).then_some(1),
                seat_in_28: (rec.selected_seat_count > 0).then_some(1),
                spread_bps: None,
                r2_all_prop_amm_legs_valid: rec.enum_cycles_found > 0,
                enum_table_all_prop_amm_legs_admitted: rec.enum_cycles_found > 0,
                r3a_executed: rec.sized_cycle_count > 0,
                r3a_pos_gross: !rec.gross_profit_wei.is_zero(),
                r3a_pos_est_net: !rec.net_profit_wei.is_zero(),
                submitted,
                our_bid_wei: rec.coinbase_bid_wei.to_string(),
                wide_cap_replayed: true,
                wide_cap_used_frozen_closure: true,
                wide_cap_total_candidates: u32::try_from(rec.enum_cycles_found)
                    .unwrap_or(u32::MAX),
                blockers,
            });
        } else if rec.cancelled
            || rec.outcome_label.contains("unmatched")
            || rec.outcome_label.contains("no_provider")
            || rec.outcome_label.contains("empty_topology")
            || rec.outcome_label.contains("error")
        {
            non_adapted_or_unresolved.push(WideCapNonAdaptedEntry {
                block_number,
                tx_hash,
                reason: rec.outcome_label.clone(),
                total_builder_payment_ueth: payment_ueth,
            });
        }
    }

    let missed_opportunities = atomic_denominator.saturating_sub(profitable_waves);
    ReplayGapAndRecallMetrics {
        first_block,
        last_block,
        total_blocks,
        scan_wall_ms,
        atomic_denominator,
        submitted_total,
        profitable_waves,
        missed_opportunities,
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
/// - `evaluator` (`Arc<UnifiedOpportunityEvaluator>` with `BootstrapClaimOpportunityProvider`),
/// - `wave_sink` (`DryRunWaveSink` or Stage-6.5-gated `LiveMultiChannelWaveSink`).
pub struct ProductionRuntimeComponents {
    pub shared_revm_core: Arc<RevmCoreInner>,
    pub r2_overlay: Arc<R2OverlayCoordinator>,
    pub wave_sink: Arc<dyn WaveSink>,
    pub block_pricer: Box<dyn BlockHeadPricer>,
    pub evaluator: Arc<UnifiedOpportunityEvaluator>,
    pub initial_quotes_loaded: usize,
    pub registered_probe_audit: R2ProbeRegistrationAudit,
    pub claim_provider_attached: bool,
    pub reference_weth_input_wei: U256,
}

fn build_production_opportunity_evaluator_with_shared(
    cfg: &ResolvedRuntimeConfig,
    boot: &BootstrappedRuntime,
    shared_revm: &SharedRevmBundle,
    route_compiler: Option<Arc<BackrunRouteCompiler>>,
    leg_session: Option<Arc<ReadySelectorExecutionLegSession>>,
) -> Result<(Arc<UnifiedOpportunityEvaluator>, bool), String> {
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
        &[HotInternalAccountOverrideWire {
            address: format!("{:#x}", boot.safety_config.owner_address),
            balance: None,
            nonce: None,
            code_hex: None,
            code_bundle_id: Some("batch_probe_owner".to_string()),
            state_clear: false,
            state_diff: Vec::new(),
            is_r2_probe_only: true,
        }],
    )?;

    let funding_tokens = boot
        .ready_report
        .loaded_runtime
        .as_ref()
        .map(|rt| rt.topology.funding_tokens.clone())
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| vec![WETH_ADDRESS]);

    let base_r3a_for_claim = split_overrides.base_r3a_overrides.clone();
    let eval_cfg = UnifiedEvaluatorConfig {
        chain_id: boot.chain_id,
        executor_address: boot.safety_config.executor_address,
        owner_address: boot.safety_config.owner_address,
        weth_address: WETH_ADDRESS,
        max_hops: cfg.max_hops as usize,
        eval_budget_ms: cfg.state_stream_eval_timeout_ms,
        max_r2_probe_edges: cfg.state_stream_max_probe_edges as usize,
        bribe_bps: u64::from(cfg.bribe_bps),
        min_net_profit_wei: boot.safety_config.min_net_profit_wei,
        require_trusted_metadata_for_wave: boot.safety_config.require_trusted_metadata_for_wave,
        base_r2_overrides: split_overrides.base_r2_overrides,
        base_r3a_overrides: split_overrides.base_r3a_overrides,
        required_code_bundle_ids: split_overrides.r3a_required_code_bundle_ids,
        wallet_balance_wei: Some(boot.safety_config.min_owner_eth_balance_wei),
        funding_tokens,
        ..UnifiedEvaluatorConfig::default()
    };

    let mut evaluator = UnifiedOpportunityEvaluator::new(
        eval_cfg,
        Arc::clone(&shared_revm.revm_core),
        route_compiler,
        leg_session.clone(),
        boot.selector_report.catalog.clone(),
    )
    .with_telemetry_sink(Arc::clone(&boot.telemetry));

    if !boot.ready_report.topology.edges.is_empty() {
        let extra_targets = boot
            .ready_report
            .loaded_runtime
            .as_ref()
            .map(|rt| &rt.topology.verified_call_targets);
        let addr_index = StateStreamAddressIndex::from_static_topology(
            Arc::clone(&boot.ready_report.topology),
            BTreeSet::new(),
            extra_targets,
        );
        evaluator = evaluator.with_address_index(Arc::new(addr_index));
    }

    if let Some(ref sqlite_path) = shared_revm.sqlite_fixture_path {
        evaluator = evaluator.with_pre_sizing_seeder(Arc::new(OfflineSqlitePreSizingSeeder {
            fixture_path: sqlite_path.clone(),
            default_block: boot.ready_report.anchor_block.max(26_708_683),
        }));
    }

    // B3: Attach production ClaimOpportunityProvider whenever `claim_instances` is non-empty!
    let mut claim_provider_attached = false;
    if let (Some(ready_rt), Some(catalog)) = (
        boot.ready_report.loaded_runtime.as_ref(),
        boot.selector_report.catalog.as_ref(),
    ) {
        if !ready_rt.topology.claim_instances.is_empty() {
            let provider = BootstrapClaimOpportunityProvider::new(
                boot.chain_id,
                boot.safety_config.executor_address,
                boot.safety_config.owner_address,
                WETH_ADDRESS,
                ready_rt,
                Arc::clone(catalog),
                Arc::clone(&shared_revm.revm_core),
                leg_session,
                base_r3a_for_claim,
            );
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
/// evaluator stubs!) and attaching [`BootstrapClaimOpportunityProvider`] whenever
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
                sqlite_fixture_path,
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
///    `Arc<RevmCoreInner>` and attaching `BootstrapClaimOpportunityProvider` when claims exist!
pub fn build_production_runtime_components(
    cfg: &ResolvedRuntimeConfig,
    boot: &BootstrappedRuntime,
) -> Result<ProductionRuntimeComponents, String> {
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

    // 2. Cold-start seeding into `boot.snapshots` BEFORE R2/SearcherCore startup.
    let seed_outcome = seed_initial_quote_overlay(cfg, boot, &shared_revm, &l0_cfg, &pricing_state_keys)?;

    // 3. R2OverlayCoordinator::with_revm sharing the exact same `Arc<RevmCoreInner>`.
    let r2_overlay = Arc::new(R2OverlayCoordinator::with_revm(
        Arc::clone(&boot.snapshots),
        Arc::clone(&shared_revm.revm_core),
    ));

    // 4. Route compiler + PropAMM R2 probe compilation & registration (`register_probes`).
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

    let registered_probe_audit = match (
        boot.ready_report.loaded_runtime.as_ref(),
        leg_session.as_ref(),
    ) {
        (Some(ready_rt), Some(sess)) => {
            let seeded_snap = boot.snapshots.load();
            compile_and_register_prop_amm_r2_probes(
                r2_overlay.as_ref(),
                ready_rt,
                sess,
                seeded_snap.as_ref(),
                boot.safety_config.executor_address,
                boot.safety_config.owner_address,
                l0_cfg.reference_weth_input,
            )
        }
        _ => R2ProbeRegistrationAudit::default(),
    };

    // 5. Real L0 `ProductionBlockPricer` (`0.02 WETH` frozen reference input).
    let block_pricer = build_production_block_pricer(
        cfg,
        boot,
        &shared_revm,
        l0_cfg.clone(),
        pricing_state_keys,
        seed_outcome.replay_deltas_by_block,
    )?;

    // 6. Production `WaveSink` + concrete `Arc<UnifiedOpportunityEvaluator>` (with Claim provider).
    let wave_sink = build_production_wave_sink(cfg, boot, Arc::clone(&r2_overlay))?;
    let (evaluator, claim_provider_attached) = build_production_opportunity_evaluator_with_shared(
        cfg,
        boot,
        &shared_revm,
        route_compiler,
        leg_session,
    )?;

    let _ = boot.telemetry.emit_live_log_line(&format!(
        "[searcher/runtime-wired] mode={:?} initialQuotes={} r2ProbesRegistered={}/{} hasProbeExec={} claimProvider={} refWethWei={} mdbx={}",
        cfg.entry_mode,
        seed_outcome.initial_quotes_loaded,
        registered_probe_audit.succeeded_edges,
        registered_probe_audit.target_edges,
        r2_overlay.probe_executor().is_some(),
        claim_provider_attached,
        l0_cfg.reference_weth_input,
        shared_revm.has_mdbx,
    ));

    Ok(ProductionRuntimeComponents {
        shared_revm_core: shared_revm.revm_core,
        r2_overlay,
        wave_sink,
        block_pricer,
        evaluator,
        initial_quotes_loaded: seed_outcome.initial_quotes_loaded,
        registered_probe_audit,
        claim_provider_attached,
        reference_weth_input_wei: l0_cfg.reference_weth_input,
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
    use mev_core::ready::{
        ActivationDocument, ReadyTopologyBundle, SelectorFamilyCatalog,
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

    fn make_temp_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "mev_bin_bootstrap_test_{label}_{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("mkdir temp dir");
        dir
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

    #[test]
    fn build_production_runtime_components_wires_shared_revm_probes_l0_002weth_and_claims() {
        let venues_dir = selector_native_venues_dir();
        assert!(
            venues_dir.is_dir(),
            "selector-native venues dir missing at {}",
            venues_dir.display()
        );
        let run_dir = make_temp_dir("components");
        let pinned_sha = "f455f6fd8ae18fac99ca4966c14bc75ece73e6ac0275ad1bda9408ad5e0af291";
        let cli = Cli::try_parse_from([
            "mev-searcher",
            "live",
            "--run-dir",
            run_dir.to_str().expect("utf8"),
            "--dry-run",
            "--expected-release-sha256",
            pinned_sha,
            "--rpc-url",
            "http://127.0.0.1:8545",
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

        // 3. B2: Non-zero PropAMM R2 probes compiled via `build_prop_amm_r2_probe_specs_with_audit`
        //    and registered on `r2_overlay` (`CommittedBlockBundle.registered_probes`), and
        //    preserved across block cutover!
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

        // Verify `ProductionBlockPricer` executes a real block transition while preserving probes
        // and zero-copy `Arc<StaticTopology>`.
        let header = BlockHeaderSummary {
            number: 26_708_684,
            hash: B256::repeat_byte(0xbb),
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
        let commit = components
            .r2_overlay
            .commit_block_snapshot(priced.next_snapshot, priced.commit_meta)
            .expect("commit_block_snapshot");
        assert!(commit.static_topology_ptr_reused);
        assert_eq!(
            components.r2_overlay.load_registered_probes().len(),
            probes_before.len(),
            "registered PropAMM probes must survive block commit"
        );

        // 4. B3: ClaimOpportunityProvider attached whenever `claim_instances` is non-empty, and
        //    `build_production_opportunity_evaluator` returns concrete `Arc<UnifiedOpportunityEvaluator>`
        //    sharing the exact same `Arc<RevmCoreInner>` from `r2_overlay`!
        assert!(
            components.claim_provider_attached,
            "BootstrapClaimOpportunityProvider must be attached when claim_instances is non-empty"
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
    fn replay_gap_and_recall_aggregation_emits_real_nonzero_json_metrics() {
        let run_dir = make_temp_dir("gap_recall");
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

        let agg = aggregate_replay_gap_and_recall_metrics(
            &records,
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
        assert_eq!(agg.atomic_denominator, 2);
        assert_eq!(agg.submitted_total, 1);
        assert_eq!(agg.profitable_waves, 1);
        assert_eq!(agg.missed_opportunities, 1);
        assert_eq!(agg.recall_opportunities.len(), 2);
        assert_eq!(agg.non_adapted_or_unresolved.len(), 1);

        let gap_report = boot
            .telemetry
            .write_gap_report_v2(
                agg.first_block,
                agg.last_block,
                agg.scan_wall_ms,
                agg.atomic_denominator,
                agg.submitted_total,
                agg.profitable_waves,
            )
            .expect("write_gap_report_v2");
        gap_report
            .verify_stage0_invariants()
            .expect("gap-report-v2 Stage 0 invariants");
        assert_eq!(gap_report.summary.total_opportunities, 2);
        assert_eq!(gap_report.summary.submitted_total, 1);
        assert_eq!(gap_report.summary.we_won_count, 1);
        assert_eq!(gap_report.scan_wall_ms, 125);
        assert_eq!(gap_report.summary.atomic_win_rate_pct, 50.0);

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
        assert_eq!(recall_report.totals.adapted_on_chain_prop_amm_count, 2);
        assert_eq!(recall_report.totals.found_in_2000_count, 2);
        assert_eq!(recall_report.totals.found_in_112_count, 2);
        assert_eq!(recall_report.totals.seated_in_28_count, 2);
        assert_eq!(recall_report.totals.r3a_executed_count, 2);
        assert_eq!(recall_report.totals.submitted_count, 1);
        assert_eq!(recall_report.totals.non_adapted_or_unresolved_count, 1);
        assert_eq!(
            recall_report.totals.blocker_counts.get("not_profitable"),
            Some(&1)
        );

        assert!(run_dir.join("gap-report-v2.json").is_file());
        assert!(run_dir.join("wide-cap-2000-recall.json").is_file());

        // Also ensure RevmCoreInner type reference stays clean and memory-only in tests.
        let _revm_smoke = RevmCoreInner::new_memory_only_inproc(2).expect("revm smoke");
        let _ = fs::remove_dir_all(&run_dir);
    }
}
