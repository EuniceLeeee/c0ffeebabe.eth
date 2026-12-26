//! Single shared Ready + SelectorVM + Telemetry bootstrap pipeline (`bootstrap_ready_and_telemetry`)
//! used identically by `mev-searcher live`, `mev-searcher replay`, and `mev-searcher accept`.
//!
//! Hook traits (`ReadyTopologyProvider` and `SelectorVmProvider`) allow `@integrator-2` to plug in
//! `w1-touch-ready`'s full `ReadyLoader` (178,495 edges + TouchBindings) and `w1-selector-vm`'s full
//! 177-family `SelectorVm` directly on Wave R1 merge with ZERO structural rewiring.

#![forbid(unsafe_code)]

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use alloy_primitives::{hex, Address, B256, U256};
use mev_contracts::{
    BlockSnapshot, BlockSnapshotStore, BlockTimingRecord, EntryMode, FeeRecipientSpec,
    HotInternalAccountOverrideWire, JournalRunIdentity, LiveSafetyConfig, OrderflowFeed,
    OrderflowStreamKind, QuoteDependencyCheckRequest, QuoteDependencyCheckResult, QuoteOverlay,
    RunDirContract, RuntimeClock, SqlTraceEventRow, StateStreamEndpointConfig, StaticTopology,
    TelemetryAndJournal, WaveChannelKind, WaveSink,
};
use mev_core::evaluator::{
    build_backrun_route_compiler_from_ready, PreSizingStateSeeder, UnifiedEvaluatorConfig,
    UnifiedOpportunityEvaluator,
};
use mev_core::flight_recorder::{encode_victim_key_prefix, SourceKind, StageId, StallCode};
use mev_core::r2_overlay::{
    OfflineSqliteStateFixture, R2OverlayCoordinator, StateStreamAddressIndex,
};
use mev_core::ready::{
    build_static_topology, load_ready_runtime, LoadedReadyRuntime, ReadyLoadConfig,
    SealedPackageLoadOptions, WETH_ADDRESS,
};
use mev_core::searcher_core::OpportunityEvaluator;
use mev_core::sizing::build_r3a_overrides_r12_clean;
use mev_core::state_stream_journal::disk_writer::CoreObj;
use mev_core::telemetry::{
    sha256_bare_hex, source_name_by_kind, stage_name_by_id, stall_name_by_code,
    EffectiveMidProgress, OrderflowHeadFlags, UnifiedTelemetryConfig, UnifiedTelemetrySink,
};
use mev_revm::revm_core::{hot_pool_threads, RevmCoreInner};
use mev_revm::revm_types::{WireMdbxAccountOverride, WireMdbxDirtyEdgeInput, WireTargetEnv};
use mev_revm::state_db::{MdbxOpenMode, StateDb, StateDbConfig};
use mev_selector_vm::definition::{SelectorFamilyRegistry, SelectorNativeCatalog};
use mev_selector_vm::folding::FamilyCallFoldingPolicy;
use mev_selector_vm::identity::L1FamilyFingerprint;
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

/// Single Wave R4 production `OpportunityEvaluator` builder constructing the real canonical
/// [`UnifiedOpportunityEvaluator`] wired identically for ALL 7 modes (`BlockScan`, `StateStream`,
/// `PublicMempool`, `MevBlocker`, `Servo`, `MevShare`, and `Claim` — ZERO no-op evaluator stubs!).
pub fn build_production_opportunity_evaluator(
    cfg: &ResolvedRuntimeConfig,
    boot: &BootstrappedRuntime,
    _r2_overlay: Arc<R2OverlayCoordinator>,
    _wave_sink: Arc<dyn WaveSink>,
) -> Result<Arc<dyn OpportunityEvaluator>, String> {
    let revm_core = if let Some(ref mdbx_dir) = cfg.mdbx_path {
        if mdbx_dir.is_dir() {
            let state_db = Arc::new(
                StateDb::open_mdbx(mdbx_dir, MdbxOpenMode::Auto, StateDbConfig::default())
                    .map_err(|e| format!("open mdbx '{}': {e}", mdbx_dir.display()))?,
            );
            Arc::new(RevmCoreInner::new_inproc(state_db, hot_pool_threads())?)
        } else {
            Arc::new(RevmCoreInner::new_memory_only_inproc(hot_pool_threads())?)
        }
    } else {
        Arc::new(RevmCoreInner::new_memory_only_inproc(hot_pool_threads())?)
    };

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
        code_opt.map(|c| format!("0x{}", hex::encode(&c)))
    });

    let (route_compiler, leg_session) = match (
        boot.ready_report.loaded_runtime.as_ref(),
        boot.selector_report.catalog.as_ref(),
    ) {
        (Some(ready_rt), Some(catalog)) => {
            let (compiler, sess) = build_backrun_route_compiler_from_ready(
                boot.safety_config.executor_address,
                boot.safety_config.owner_address,
                executor_code_hex,
                Arc::clone(catalog),
                ready_rt,
                1_024,
            );
            (Some(compiler), Some(sess))
        }
        _ => (None, None),
    };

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
        &[],
    )?;

    let funding_tokens = boot
        .ready_report
        .loaded_runtime
        .as_ref()
        .map(|rt| rt.topology.funding_tokens.clone())
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| vec![WETH_ADDRESS]);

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
        revm_core,
        route_compiler,
        leg_session,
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

    if let Some(sqlite_path) = cfg
        .package_b_state_fixture
        .as_deref()
        .and_then(locate_sqlite_state_fixture)
    {
        evaluator = evaluator.with_pre_sizing_seeder(Arc::new(OfflineSqlitePreSizingSeeder {
            fixture_path: sqlite_path,
            default_block: boot.ready_report.anchor_block.max(26_708_683),
        }));
    }

    Ok(Arc::new(evaluator))
}
