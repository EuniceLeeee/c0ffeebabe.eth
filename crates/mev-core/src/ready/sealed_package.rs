//! Fail-closed sealed Ready package & SQL artifact loaders.
//!
//! 1:1 port of the online read-only halves of:
//! - `listener/src/searcher/production-startup-package.mjs`
//! - `listener/src/searcher/live-dryrun-replay-cli.ts` (`verifySealedReleaseSha256`)
//! - `listener/src/searcher/sql-live-intake.ts` (`assertReadyInputContainedInRoot`)
//! - `listener/src/searcher/sql-live-tables.ts` (`loadLiveSqlTables`, `readSqlFundingRows`)
//! - `listener/src/searcher/sql-edge-price-index.ts` (`loadSqlPriceEdges`)
//! - `listener/src/searcher/sql-claim-tables.ts` (`loadSqlClaimInstances`)
//! - `listener/src/searcher/venues/selector-program-bindings.ts`
//! - `listener/src/searcher/strict-ready-runtime.ts` (`resolveStrictReadyRuntime`)
//!
//! Offline builder halves (`colab-*`, `parquet-trace-*`, `sql-incremental-*`,
//! `universe-rebuild-*`) are strictly excluded per `rust/MAP.md` §3.4.

#![forbid(unsafe_code)]

use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

use alloy_primitives::{Address, B256, U256};
use rayon::prelude::*;
use serde::{Deserialize, Serialize};

use super::canonical::{
    claim_instance_key, format_addr_lower, is_hex_bytes, is_hex_digest64, is_hex_selector,
    is_hex_word64, is_strict_lower_address, parse_eth_address, selector_funding_offer_key,
    sha256_hex, sql_direction_id,
};
use super::family_defs::{FamilyDomain, SelectorFamilyCatalog};
use crate::touch::bindings::{
    gunzip_bounded, load_verified_claim_binding_store, load_verified_claim_touch_bindings,
    load_verified_edge_touch_bindings, ClaimTouchBindingsTable, ClaimTouchBindingsVerifyOptions,
    EdgeTouchBindingsTable, EdgeTouchBindingsVerifyOptions, LoadedClaimBindingStore,
};

/// Maximum allowed byte size for `candidate-instances.ndjson.gz` (compressed or uncompressed): 1 GiB.
pub const MAX_SQL_EDGE_FILE_BYTES: usize = 1024 * 1024 * 1024;
/// Maximum allowed row count in `candidate-instances.ndjson.gz`.
pub const MAX_SQL_EDGE_ROWS: usize = 4_000_000;

/// Ready24 pointer recorded in `release.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseReady24Info {
    pub input_path: String,
    pub input_sha256: String,
    pub rows: usize,
    pub from_block: u64,
    pub to_block: u64,
    pub cutoff_hash: String,
}

/// Top-level sealed `release.json` manifest.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseManifest {
    pub schema_version: u32,
    pub head: String,
    pub continuation_identity: String,
    pub source_bundle_sha256: String,
    pub ready24: ReleaseReady24Info,
    #[serde(default)]
    pub price_source: Option<String>,
    #[serde(default)]
    pub blocks: Option<u64>,
    #[serde(default)]
    pub config: BTreeMap<String, String>,
    #[serde(default)]
    pub files: Vec<(String, String)>,
}

/// Sealed `acceptance/activation.json` document.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActivationDocument {
    pub active_selectors: Vec<String>,
    #[serde(default)]
    pub excluded_by_selector: BTreeMap<String, serde_json::Value>,
    #[serde(default)]
    pub family_env: BTreeMap<String, String>,
    #[serde(default)]
    pub discovery_to_block: Option<u64>,
    #[serde(default)]
    pub discovery_hash: Option<String>,
    #[serde(default)]
    pub acceptance_gate_mode: Option<String>,
    #[serde(default)]
    pub acceptance_source: Option<String>,
    #[serde(default)]
    pub acceptance_warnings: Vec<String>,
}

/// Companion table pointer inside `protocol-acceptance-receipt.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReceiptArtifactRef {
    pub path: String,
    pub sha256: String,
}

/// Relevant online fields from `acceptance/protocol-acceptance-receipt.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcceptanceReceiptSummary {
    pub schema_version: u32,
    pub table_anchor_block: u64,
    pub table_anchor_block_hash: String,
    pub touch_bindings: Option<ReceiptArtifactRef>,
    pub claim_bindings: Option<ReceiptArtifactRef>,
    pub claim_touch_bindings: Option<ReceiptArtifactRef>,
}

/// One validated SQL edge row from `candidate-instances.ndjson.gz` (`SqlPriceEdge`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SqlPriceEdge {
    pub candidate_instance_key: String,
    pub chain_id: u64,
    pub selector: String,
    pub pool_address: Address,
    pub pool_namespace: Option<String>,
    pub pool_id: Option<String>,
    pub token_in: Address,
    pub token_in_id: Option<String>,
    pub token_out: Address,
    pub token_out_id: Option<String>,
    pub hook_data: Option<String>,
    /// Observed static descriptor parameters from `executionParamEvidence.recipes[0].observed`
    /// (e.g. `descriptor.token0`, `descriptor.poolKey.currency0`, `descriptor.poolKey.fee`).
    pub observed_params: Vec<(String, String)>,
}

/// Validated `fixed-edge-manifest.json` metadata.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlEdgeManifest {
    pub edge_sha256: String,
    pub cutoff_hash: String,
    pub from_block: u64,
    pub to_block: u64,
    pub rows: usize,
}

/// Enabled funding source row validated from `runtime-input/funding.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadyFundingAsset {
    pub family_id: String,
    pub selector: String,
    pub provider: Address,
    pub asset: Address,
    pub offer_key: String,
    pub observations: u64,
}

/// Validated claim instance row from `runtime-input/claim-instances.ndjson.gz`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaimInstanceRow {
    pub claim_instance_key: String,
    pub family_id: String,
    pub chain_id: u64,
    pub selector: String,
    pub target: Address,
    pub pool_namespace: Option<String>,
    pub pool_id: Option<String>,
    pub token_out: Address,
    pub observations: u64,
}

/// Validated `runtime-input/claim-manifest.json` metadata.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaimManifestDocument {
    pub format: String,
    pub chain_id: u64,
    pub claim_file: String,
    pub claim_sha256: String,
    pub from_block: u64,
    pub to_block: u64,
    pub cutoff_hash: String,
    pub rows: usize,
    pub selectors: Vec<String>,
}

/// One learned program binding entry from `acceptance/program-bindings/selector-*-family/program-bindings.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProgramBindingEntry {
    pub selector: String,
    pub program_key: String,
    pub program_id: Option<String>,
}

/// Contained canonical Ready paths verified by `assert_ready_input_contained_in_root`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContainedReadyPackagePaths {
    pub ready_root: PathBuf,
    pub input_path: PathBuf,
    pub manifest_path: PathBuf,
    pub edge_file_path: PathBuf,
    pub funding_path: PathBuf,
    pub claim_manifest_path: Option<PathBuf>,
    pub claim_file_path: Option<PathBuf>,
}

/// Fully loaded and cryptographically verified SQL live tables (`loadLiveSqlTables`).
#[derive(Debug, Clone)]
pub struct LoadedLiveSqlTables {
    pub format: String,
    pub input_sha256: String,
    pub manifest: SqlEdgeManifest,
    pub edges: Vec<SqlPriceEdge>,
    pub funding_assets: Vec<ReadyFundingAsset>,
    pub funding_table_sha256: String,
    pub claim_manifest: Option<ClaimManifestDocument>,
    pub claim_instances: Vec<ClaimInstanceRow>,
    pub claim_table_sha256: Option<String>,
}

/// Complete cryptographically verified sealed package artifacts loaded from a release directory.
#[derive(Debug, Clone)]
pub struct SealedReadyPackage {
    pub release_dir: PathBuf,
    pub release_sha256: String,
    pub release: ReleaseManifest,
    pub activation: ActivationDocument,
    pub receipt: AcceptanceReceiptSummary,
    pub sql_tables: LoadedLiveSqlTables,
    pub edge_touch_bindings: EdgeTouchBindingsTable,
    pub claim_bindings: Option<LoadedClaimBindingStore>,
    pub claim_touch_bindings: Option<ClaimTouchBindingsTable>,
    pub program_bindings: BTreeMap<String, ProgramBindingEntry>,
    pub verified_release_file_count: usize,
    /// Deterministic SHA-256 digest of the verified `selector-native/` directory matching `release.json` (`P0-15`).
    pub selector_dir_sha256: String,
}

/// Options for loading a sealed Ready package.
#[derive(Debug, Clone, Default)]
pub struct SealedPackageLoadOptions {
    /// Expected SHA-256 hex of `<release_dir>/release.json` (fail-closed R-01 lock).
    pub expected_release_sha256: Option<String>,
    /// When true, fails closed if ANY entry in `release.json`'s `files` array is missing on disk.
    /// When false (default, appropriate for acceptance packages that omit `node`/`runtime/`),
    /// every present file listed in `release.json` MUST match its SHA-256 and all required
    /// `runtime-input/` & `acceptance/` artifacts MUST exist and match.
    pub require_all_listed_release_files: bool,
    /// Optional explicit `expected_engine_fingerprint` check on touch tables.
    pub enforce_touch_engine_fingerprint: Option<String>,
}

/// Exact port of `verifySealedReleaseSha256` (`live-dryrun-replay-cli.ts:L2197`), hardened for
/// `P0-15` fail-closed external pinning.
///
/// Computes SHA-256 of `<release_dir>/release.json` and FAILS CLOSED whenever
/// `expected_release_sha256` is `None`, malformed, missing on disk, or mismatched.
/// For explicit local/dev unpinned diagnostics ONLY, callers must explicitly invoke
/// [`compute_unpinned_release_sha256_diagnostic`].
pub fn verify_sealed_release_sha256(
    release_dir: &Path,
    expected_release_sha256: Option<&str>,
) -> Result<(String, Vec<u8>), String> {
    let manifest_path = release_dir.join("release.json");
    let raw_expected = expected_release_sha256.ok_or_else(|| {
        format!(
            "sealed release {} requires an external expected_release_sha256 lock (P0-15 fail-closed: refusing unpinned release.json)",
            release_dir.display()
        )
    })?;
    let expected = raw_expected.trim().to_ascii_lowercase();
    if !is_hex_digest64(&expected, false) {
        return Err(format!(
            "invalid recorded releaseSha256 for sealed release {}: {raw_expected}",
            release_dir.display()
        ));
    }
    if !manifest_path.is_file() {
        return Err(format!(
            "sealed release {} is missing release.json required to verify releaseSha256 {expected}",
            release_dir.display()
        ));
    }
    let bytes = fs::read(&manifest_path)
        .map_err(|e| format!("failed to read '{}': {e}", manifest_path.display()))?;
    let actual = sha256_hex(&bytes);
    if actual != expected {
        return Err(format!(
            "sealed release {} release.json sha256 mismatch: expected {expected}, got {actual}",
            release_dir.display()
        ));
    }
    Ok((actual, bytes))
}

/// Explicit opt-in local/dev diagnostic helper that computes the current SHA-256 of
/// `<release_dir>/release.json` WITHOUT an external pin (`--allow-unpinned-release`).
///
/// MUST NEVER be called in production `live` mode, `accept --enforce-active`, or
/// `replay --replay-mode=production` (`P0-15`).
pub fn compute_unpinned_release_sha256_diagnostic(release_dir: &Path) -> Result<String, String> {
    let manifest_path = release_dir.join("release.json");
    if !manifest_path.is_file() {
        return Err(format!(
            "sealed release {} is missing release.json",
            release_dir.display()
        ));
    }
    let bytes = fs::read(&manifest_path)
        .map_err(|e| format!("failed to read '{}': {e}", manifest_path.display()))?;
    Ok(sha256_hex(&bytes))
}

/// Exact port of `assertReadyInputContainedInRoot` (`sql-live-intake.ts:L127`).
///
/// Guarantees `sql-live-input.json` and every file it references stay strictly inside
/// `ready_root` after symlink resolution (`fs::canonicalize`).
pub fn assert_ready_input_contained_in_root(
    input_path: &Path,
    ready_root: Option<&Path>,
) -> Result<ContainedReadyPackagePaths, String> {
    let root_dir = match ready_root {
        Some(r) => r.to_path_buf(),
        None => input_path
            .parent()
            .ok_or_else(|| "Ready input path has no parent directory".to_string())?
            .to_path_buf(),
    };
    if !root_dir.exists() {
        return Err(format!(
            "Ready root directory does not exist: {}",
            root_dir.display()
        ));
    }
    let canonical_root = fs::canonicalize(&root_dir)
        .map_err(|e| format!("failed to canonicalize Ready root '{}': {e}", root_dir.display()))?;
    if !canonical_root.is_dir() {
        return Err(format!(
            "Ready root is not a directory: {}",
            canonical_root.display()
        ));
    }

    let assert_inside = |candidate: &Path, label: &str| -> Result<PathBuf, String> {
        if !candidate.exists() {
            return Err(format!(
                "Ready package {label} does not exist: {}",
                candidate.display()
            ));
        }
        let real = fs::canonicalize(candidate).map_err(|e| {
            format!(
                "failed to canonicalize Ready package {label} '{}': {e}",
                candidate.display()
            )
        })?;
        if !real.starts_with(&canonical_root) || real == canonical_root {
            return Err(format!(
                "Ready package {label} escapes environment ready directory ({}): {}",
                canonical_root.display(),
                candidate.display()
            ));
        }
        if !real.is_file() {
            return Err(format!(
                "Ready package {label} is not a regular file: {}",
                real.display()
            ));
        }
        Ok(real)
    };

    let real_input = assert_inside(input_path, "entry (sql-live-input.json)")?;
    let input_dir = real_input
        .parent()
        .ok_or_else(|| "sql-live-input.json has no parent dir".to_string())?;
    let raw_input: serde_json::Value = serde_json::from_slice(
        &fs::read(&real_input)
            .map_err(|e| format!("failed to read '{}': {e}", real_input.display()))?,
    )
    .map_err(|e| format!("invalid JSON in sql-live-input.json: {e}"))?;

    let manifest_ref = raw_input
        .get("swaps")
        .and_then(|s| s.get("manifest"))
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "missing swaps.manifest in sql-live-input.json".to_string())?;
    let funding_ref = raw_input
        .get("funding")
        .and_then(|s| s.get("path"))
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "missing funding.path in sql-live-input.json".to_string())?;

    let real_manifest = assert_inside(&input_dir.join(manifest_ref), "swaps.manifest")?;
    let real_funding = assert_inside(&input_dir.join(funding_ref), "funding.path")?;

    let raw_manifest: serde_json::Value = serde_json::from_slice(
        &fs::read(&real_manifest)
            .map_err(|e| format!("failed to read '{}': {e}", real_manifest.display()))?,
    )
    .map_err(|e| format!("invalid JSON in swap manifest: {e}"))?;
    let edge_ref = raw_manifest
        .get("edgeFile")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "missing edgeFile in swap manifest".to_string())?;
    let manifest_dir = real_manifest
        .parent()
        .ok_or_else(|| "swap manifest has no parent dir".to_string())?;
    let real_edge = assert_inside(&manifest_dir.join(edge_ref), "manifest.edgeFile")?;

    let mut real_claim_manifest = None;
    let mut real_claim_file = None;
    if raw_input.get("format").and_then(|v| v.as_str()) == Some("sql-live-input/v3") {
        let cm_ref = raw_input
            .get("claims")
            .and_then(|c| c.get("manifest"))
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "missing claims.manifest in sql-live-input/v3".to_string())?;
        let cm_real = assert_inside(&input_dir.join(cm_ref), "claims.manifest")?;
        let raw_cm: serde_json::Value = serde_json::from_slice(
            &fs::read(&cm_real)
                .map_err(|e| format!("failed to read '{}': {e}", cm_real.display()))?,
        )
        .map_err(|e| format!("invalid JSON in claim manifest: {e}"))?;
        let cf_ref = raw_cm
            .get("claimFile")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "missing claimFile in claim manifest".to_string())?;
        let cm_dir = cm_real
            .parent()
            .ok_or_else(|| "claim manifest has no parent dir".to_string())?;
        let cf_real = assert_inside(&cm_dir.join(cf_ref), "claimManifest.claimFile")?;
        real_claim_manifest = Some(cm_real);
        real_claim_file = Some(cf_real);
    }

    Ok(ContainedReadyPackagePaths {
        ready_root: canonical_root,
        input_path: real_input,
        manifest_path: real_manifest,
        edge_file_path: real_edge,
        funding_path: real_funding,
        claim_manifest_path: real_claim_manifest,
        claim_file_path: real_claim_file,
    })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawFixedEdgeManifest {
    format: String,
    edge_file: String,
    edge_sha256: String,
    cutoff_hash: String,
    from_block: u64,
    to_block: u64,
    rows: usize,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawObservedParam {
    key: String,
    value: serde_json::Value,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawExecutionParamRecipe {
    #[serde(default)]
    observed: Vec<RawObservedParam>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawExecutionParamEvidence {
    #[serde(default)]
    recipes: Vec<RawExecutionParamRecipe>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawSqlEdgeRow {
    candidate_instance_key: String,
    chain_id: u64,
    selector: String,
    pool_address: String,
    pool_namespace: Option<String>,
    pool_id: Option<String>,
    token_in: String,
    token_in_id: Option<String>,
    token_out: String,
    token_out_id: Option<String>,
    #[serde(default)]
    hook_data: Option<String>,
    #[serde(default)]
    execution_param_evidence: Option<RawExecutionParamEvidence>,
}

/// Exact port of `loadSqlPriceEdges` (`sql-edge-price-index.ts:L94`).
///
/// Validates manifest, verifies SHA-256 of `candidate-instances.ndjson.gz`, gunzips,
/// and validates every edge row's coordinates + `sqlDirectionId` hash in parallel.
pub fn load_sql_price_edges(manifest_path: &Path) -> Result<(Vec<SqlPriceEdge>, SqlEdgeManifest), String> {
    let manifest_bytes = fs::read(manifest_path)
        .map_err(|e| format!("failed to read '{}': {e}", manifest_path.display()))?;
    let m: RawFixedEdgeManifest = serde_json::from_slice(&manifest_bytes)
        .map_err(|e| format!("invalid SQL price edge manifest JSON: {e}"))?;
    if m.format != "ready-fixed-edges/v1"
        || !is_hex_digest64(&m.edge_sha256, false)
        || m.edge_file.is_empty()
        || !is_hex_word64(&m.cutoff_hash, false)
        || m.to_block < m.from_block
        || m.rows == 0
        || m.rows > MAX_SQL_EDGE_ROWS
    {
        return Err("invalid SQL price edge manifest".into());
    }

    let edge_path = manifest_path
        .parent()
        .ok_or_else(|| "swap manifest has no parent dir".to_string())?
        .join(&m.edge_file);
    let meta = fs::metadata(&edge_path)
        .map_err(|e| format!("failed to stat '{}': {e}", edge_path.display()))?;
    if !meta.is_file() || meta.len() > u64::try_from(MAX_SQL_EDGE_FILE_BYTES).unwrap_or(u64::MAX) {
        return Err("SQL price edge artifact exceeds file limit".into());
    }
    let raw_bytes = fs::read(&edge_path)
        .map_err(|e| format!("failed to read '{}': {e}", edge_path.display()))?;
    if raw_bytes.len() > MAX_SQL_EDGE_FILE_BYTES || sha256_hex(&raw_bytes) != m.edge_sha256 {
        return Err("SQL price edge artifact SHA-256 mismatch".into());
    }

    let plain = gunzip_bounded(&raw_bytes, MAX_SQL_EDGE_FILE_BYTES)?;
    let text = std::str::from_utf8(&plain)
        .map_err(|e| format!("invalid UTF-8 in SQL price edge file: {e}"))?;
    let lines: Vec<&str> = text
        .split('\n')
        .filter(|l| !l.is_empty())
        .collect();
    if lines.len() != m.rows {
        return Err(format!(
            "SQL price edge row count mismatch (found {}, manifest expects {})",
            lines.len(),
            m.rows
        ));
    }

    let edges: Result<Vec<SqlPriceEdge>, String> = lines
        .par_iter()
        .map(|line| parse_sql_edge_row(line))
        .collect();
    let edges = edges?;

    let mut seen = HashSet::with_capacity(edges.len());
    for e in &edges {
        if !seen.insert(e.candidate_instance_key.as_str()) {
            return Err(format!(
                "duplicate SQL candidate instance key: {}",
                e.candidate_instance_key
            ));
        }
    }

    Ok((
        edges,
        SqlEdgeManifest {
            edge_sha256: m.edge_sha256,
            cutoff_hash: m.cutoff_hash,
            from_block: m.from_block,
            to_block: m.to_block,
            rows: m.rows,
        },
    ))
}

fn is_valid_opaque_id(opt: &Option<String>) -> bool {
    match opt {
        None => true,
        Some(s) => !s.is_empty() && s.len() <= 256,
    }
}

fn parse_sql_edge_row(line: &str) -> Result<SqlPriceEdge, String> {
    let r: RawSqlEdgeRow =
        serde_json::from_str(line).map_err(|e| format!("invalid SQL price edge JSON: {e}"))?;
    if r.chain_id != 1
        || !is_strict_lower_address(&r.pool_address)
        || !is_hex_selector(&r.selector, false)
        || !is_strict_lower_address(&r.token_in)
        || !is_strict_lower_address(&r.token_out)
        || !is_valid_opaque_id(&r.token_in_id)
        || !is_valid_opaque_id(&r.token_out_id)
        || !is_valid_opaque_id(&r.pool_namespace)
        || !is_valid_opaque_id(&r.pool_id)
        || (r.pool_namespace.is_some() && r.pool_id.is_none())
        || (r.token_in == r.token_out && r.token_in_id == r.token_out_id)
    {
        return Err("invalid SQL price edge coordinates".into());
    }
    let pool_address = parse_eth_address(&r.pool_address)?;
    if pool_address == Address::ZERO {
        return Err("invalid SQL price edge coordinates: zero poolAddress".into());
    }
    let token_in = parse_eth_address(&r.token_in)?;
    let token_out = parse_eth_address(&r.token_out)?;

    let expected_key = sql_direction_id(
        r.chain_id,
        &r.selector,
        &r.pool_address,
        r.pool_namespace.as_deref(),
        r.pool_id.as_deref(),
        &r.token_in,
        r.token_in_id.as_deref(),
        &r.token_out,
        r.token_out_id.as_deref(),
    )?;
    if r.candidate_instance_key != expected_key {
        return Err(format!(
            "SQL candidate instance key mismatch: got {}, expected {expected_key}",
            r.candidate_instance_key
        ));
    }
    if let Some(hd) = &r.hook_data {
        if !is_hex_bytes(hd, 8194, false) {
            return Err("invalid SQL edge hookData bytes".into());
        }
    }
    let mut observed_params = Vec::new();
    if let Some(ev) = r.execution_param_evidence {
        if let Some(first_recipe) = ev.recipes.into_iter().next() {
            for item in first_recipe.observed {
                let val_str = match item.value {
                    serde_json::Value::String(s) => s,
                    serde_json::Value::Number(n) => n.to_string(),
                    serde_json::Value::Bool(b) => b.to_string(),
                    other => other.to_string(),
                };
                observed_params.push((item.key, val_str));
            }
        }
    }
    Ok(SqlPriceEdge {
        candidate_instance_key: r.candidate_instance_key,
        chain_id: r.chain_id,
        selector: r.selector,
        pool_address,
        pool_namespace: r.pool_namespace,
        pool_id: r.pool_id,
        token_in,
        token_in_id: r.token_in_id,
        token_out,
        token_out_id: r.token_out_id,
        hook_data: r.hook_data,
        observed_params,
    })
}

fn is_valid_trace_path(s: &str) -> bool {
    if s.is_empty() {
        return true;
    }
    for seg in s.split(',') {
        if seg.is_empty() {
            return false;
        }
        if seg.len() > 1 && seg.starts_with('0') {
            return false;
        }
        if !seg.bytes().all(|b| b.is_ascii_digit()) {
            return false;
        }
    }
    true
}

/// Validates and decodes a funding call (`0xe0232b42` single asset or `0x5c38449e` multi-asset)
/// returning the list of non-zero unique assets whose amounts are strictly positive.
fn decode_funding_call_assets(
    calldata_hex: &str,
    expected_selector: &str,
    assets_param_index: usize,
    amounts_param_index: usize,
    multiple_assets: bool,
) -> Result<Vec<Address>, String> {
    if !calldata_hex.starts_with("0x")
        || calldata_hex.len() < 10
        || !calldata_hex.len().is_multiple_of(2)
    {
        return Err("invalid funding calldata hex".into());
    }
    if !calldata_hex[..10].eq_ignore_ascii_case(expected_selector) {
        return Err("funding calldata selector mismatch".into());
    }
    let body = hex::decode(&calldata_hex[10..])
        .map_err(|e| format!("invalid funding calldata hex decode: {e}"))?;
    // Allow trailing bytes padding to 32-byte boundary (matching `decodeSelectorFundingCalldata`).
    let padded_len = body.len().div_ceil(32) * 32;
    let mut buf = body;
    buf.resize(padded_len, 0);

    let read_word = |offset: usize| -> Result<&[u8], String> {
        buf.get(offset..offset + 32)
            .ok_or_else(|| "truncated funding calldata word".to_string())
    };
    let read_usize = |offset: usize| -> Result<usize, String> {
        let w = read_word(offset)?;
        if w[..24].iter().any(|&b| b != 0) {
            return Err("funding calldata offset overflow".into());
        }
        let mut arr = [0u8; 8];
        arr.copy_from_slice(&w[24..32]);
        usize::try_from(u64::from_be_bytes(arr))
            .map_err(|_| "funding calldata usize overflow".to_string())
    };
    let read_addr = |offset: usize| -> Result<Address, String> {
        let w = read_word(offset)?;
        if w[..12].iter().any(|&b| b != 0) {
            return Err("non-canonical address word in funding calldata".into());
        }
        let a = Address::from_slice(&w[12..32]);
        if a == Address::ZERO {
            return Err("zero funding asset in calldata".into());
        }
        Ok(a)
    };
    let read_nonzero_u256 = |offset: usize| -> Result<U256, String> {
        let w = read_word(offset)?;
        let val = U256::from_be_slice(w);
        if val.is_zero() {
            return Err("zero funding amount in calldata".into());
        }
        Ok(val)
    };

    if !multiple_assets {
        let asset = read_addr(assets_param_index * 32)?;
        let _amount = read_nonzero_u256(amounts_param_index * 32)?;
        return Ok(vec![asset]);
    }

    let assets_off = read_usize(assets_param_index * 32)?;
    let amounts_off = read_usize(amounts_param_index * 32)?;
    let asset_len = read_usize(assets_off)?;
    let amount_len = read_usize(amounts_off)?;
    if asset_len == 0 || asset_len > 128 || asset_len != amount_len {
        return Err("invalid funded assets/amounts array lengths".into());
    }
    let mut out = Vec::with_capacity(asset_len);
    let mut seen = HashSet::with_capacity(asset_len);
    for i in 0..asset_len {
        let a = read_addr(assets_off + 32 + i * 32)?;
        let _amt = read_nonzero_u256(amounts_off + 32 + i * 32)?;
        if !seen.insert(a) {
            return Err("duplicate asset in funding calldata".into());
        }
        out.push(a);
    }
    Ok(out)
}

/// Exact port of `readSqlFundingRows` (`sql-live-tables.ts:L26`).
pub fn read_sql_funding_rows(
    doc: &serde_json::Value,
    window: &SqlEdgeManifest,
    catalog: &SelectorFamilyCatalog,
) -> Result<Vec<ReadyFundingAsset>, String> {
    let obj = doc
        .as_object()
        .ok_or_else(|| "SQL funding table must be an object".to_string())?;
    if obj.get("format").and_then(|v| v.as_str()) != Some("sql-live-funding/v1")
        || obj.get("chainId").and_then(|v| v.as_u64()) != Some(1)
    {
        return Err("invalid SQL funding table format or chainId".into());
    }
    let rows = obj
        .get("rows")
        .and_then(|v| v.as_array())
        .ok_or_else(|| "SQL funding table missing rows array".to_string())?;
    let failures = obj
        .get("failures")
        .and_then(|v| v.as_array())
        .ok_or_else(|| "SQL funding table missing failures array".to_string())?;

    let w = obj
        .get("window")
        .and_then(|v| v.as_object())
        .ok_or_else(|| "SQL funding table missing window".to_string())?;
    if w.get("fromBlock").and_then(|v| v.as_u64()) != Some(window.from_block)
        || w.get("toBlock").and_then(|v| v.as_u64()) != Some(window.to_block)
        || w.get("headHash").and_then(|v| v.as_str()) != Some(window.cutoff_hash.as_str())
    {
        return Err("SQL funding and swap windows differ".into());
    }

    let cov = obj
        .get("sourceCoverage")
        .or_else(|| {
            obj.get("provenance")
                .and_then(|p| p.get("trace"))
                .and_then(|t| t.get("coverage"))
        })
        .and_then(|v| v.as_object())
        .ok_or_else(|| "SQL funding trace coverage missing".to_string())?;
    let txs = cov
        .get("transactions")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let distinct_tx = cov
        .get("distinctTx")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let cov_first = cov
        .get("firstBlock")
        .and_then(|v| v.as_u64().or_else(|| v.as_str().and_then(|s| s.parse().ok())));
    let cov_last = cov
        .get("lastBlock")
        .and_then(|v| v.as_u64().or_else(|| v.as_str().and_then(|s| s.parse().ok())));
    let cov_active = cov
        .get("activeHashes")
        .and_then(|v| v.as_u64().or_else(|| v.as_str().and_then(|s| s.parse().ok())));
    let cov_head = cov.get("head").and_then(|v| v.as_str());
    let cov_missing = cov.get("missingTraces").and_then(|v| v.as_str());
    let expected_blocks = window.to_block.saturating_sub(window.from_block) + 1;
    if txs.is_empty()
        || txs.starts_with('0')
        || !txs.bytes().all(|b| b.is_ascii_digit())
        || txs != distinct_tx
        || cov_first != Some(window.from_block)
        || cov_last != Some(window.to_block)
        || cov_head != Some(window.cutoff_hash.as_str())
        || cov_active != Some(expected_blocks)
        || cov_missing != Some("0")
    {
        return Err("SQL funding trace coverage incomplete".into());
    }

    for f in failures {
        let fo = f
            .as_object()
            .ok_or_else(|| "SQL funding failure must be object".to_string())?;
        let msg = fo.get("failure").and_then(|v| v.as_str()).unwrap_or("");
        if msg.is_empty()
            || fo.contains_key("offerKey")
            || fo.contains_key("asset")
            || fo.contains_key("input")
        {
            return Err("SQL funding failure carries an offer or empty reason".into());
        }
    }

    let mut seen_offers = HashSet::new();
    let mut assets = Vec::new();
    for r in rows {
        let ro = r
            .as_object()
            .ok_or_else(|| "SQL funding row must be object".to_string())?;
        if ro.contains_key("failure") {
            return Err("SQL funding failure mixed into offers".into());
        }
        let sel = ro
            .get("selector")
            .and_then(|v| v.as_str())
            .ok_or_else(|| "SQL funding row missing selector".to_string())?;
        let fam = catalog
            .get(sel)
            .filter(|d| d.domain == FamilyDomain::Funding)
            .ok_or_else(|| format!("unregistered SQL funding selector: {sel}"))?;
        let fmeta = fam
            .funding_meta
            .as_ref()
            .ok_or_else(|| format!("funding family {sel} missing funding_meta"))?;

        let block_num = ro
            .get("block_number")
            .and_then(|v| v.as_u64())
            .ok_or_else(|| "invalid SQL funding block_number".to_string())?;
        let block_hash = ro
            .get("block_hash")
            .and_then(|v| v.as_str())
            .ok_or_else(|| "invalid SQL funding block_hash".to_string())?;
        let tx_hash = ro
            .get("tx_hash")
            .and_then(|v| v.as_str())
            .ok_or_else(|| "invalid SQL funding tx_hash".to_string())?;
        let _tx_idx = ro
            .get("transaction_index")
            .and_then(|v| v.as_u64())
            .ok_or_else(|| "invalid SQL funding transaction_index".to_string())?;
        let observations = ro
            .get("observations")
            .and_then(|v| v.as_u64())
            .filter(|&n| n >= 1)
            .ok_or_else(|| "invalid SQL funding observations".to_string())?;
        let trace_addr = ro
            .get("trace_address")
            .and_then(|v| v.as_str())
            .ok_or_else(|| "invalid SQL funding trace_address".to_string())?;
        let cb_path = ro
            .get("callback_path")
            .and_then(|v| v.as_str())
            .ok_or_else(|| "invalid SQL funding callback_path".to_string())?;

        if block_num < window.from_block
            || block_num > window.to_block
            || !is_hex_word64(block_hash, false)
            || !is_hex_word64(tx_hash, false)
            || !is_valid_trace_path(trace_addr)
            || !is_valid_trace_path(cb_path)
            || cb_path == trace_addr
            || (!trace_addr.is_empty() && !cb_path.starts_with(&format!("{trace_addr},")))
        {
            return Err("invalid SQL funding call witness".into());
        }
        if block_num == window.to_block && block_hash != window.cutoff_hash {
            return Err("SQL funding cutoff block hash mismatch".into());
        }

        let input_hex = ro
            .get("input")
            .and_then(|v| v.as_str())
            .ok_or_else(|| "SQL funding row missing input".to_string())?;
        let callback_sel = ro
            .get("callback")
            .and_then(|v| v.as_str())
            .ok_or_else(|| "SQL funding row missing callback".to_string())?;
        if !callback_sel.eq_ignore_ascii_case(&fmeta.callback_selector) {
            return Err(format!(
                "funding ABI callback mismatch: got {callback_sel}, expected {}",
                fmeta.callback_selector
            ));
        }

        let provider_raw = ro
            .get("provider")
            .and_then(|v| v.as_str())
            .ok_or_else(|| "SQL funding row missing provider".to_string())?;
        let asset_raw = ro
            .get("asset")
            .and_then(|v| v.as_str())
            .ok_or_else(|| "SQL funding row missing asset".to_string())?;
        let offer_key_raw = ro
            .get("offerKey")
            .and_then(|v| v.as_str())
            .ok_or_else(|| "SQL funding row missing offerKey".to_string())?;

        let provider = parse_eth_address(provider_raw)?;
        let asset = parse_eth_address(asset_raw)?;
        let decoded_assets = decode_funding_call_assets(
            input_hex,
            &fam.selector,
            fmeta.assets_param_index,
            fmeta.amounts_param_index,
            fmeta.multiple_assets,
        )?;
        if !decoded_assets.contains(&asset) {
            return Err("funding call does not bind declared asset".into());
        }

        let expected_offer = selector_funding_offer_key(
            1,
            &fam.family_id,
            &format_addr_lower(provider),
            &format_addr_lower(asset),
            None,
            None,
        )?;
        if offer_key_raw != expected_offer {
            return Err(format!(
                "funding identity differs from SQL: got {offer_key_raw}, expected {expected_offer}"
            ));
        }
        if !seen_offers.insert(expected_offer.clone()) {
            return Err(format!("duplicate SQL funding source: {expected_offer}"));
        }
        if fam.activation.enabled {
            assets.push(ReadyFundingAsset {
                family_id: fam.family_id.clone(),
                selector: fam.selector.clone(),
                provider,
                asset,
                offer_key: expected_offer,
                observations,
            });
        }
    }

    if assets.is_empty() {
        return Err("no enabled funding source in SQL window".into());
    }
    Ok(assets)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawClaimInstanceRow {
    claim_instance_key: String,
    family_id: String,
    chain_id: u64,
    selector: String,
    target: String,
    pool_namespace: Option<String>,
    pool_id: Option<String>,
    token_out: String,
    observations: u64,
}

/// Exact port of `loadSqlClaimInstances` (`sql-claim-tables.ts:L558`).
pub fn load_sql_claim_instances(
    manifest_path: &Path,
    expected_manifest_sha256: Option<&str>,
    expected_claim_sha256: Option<&str>,
    expected_window: Option<&SqlEdgeManifest>,
) -> Result<(ClaimManifestDocument, Vec<ClaimInstanceRow>), String> {
    let manifest_bytes = fs::read(manifest_path)
        .map_err(|e| format!("failed to read claim manifest '{}': {e}", manifest_path.display()))?;
    let manifest_sha = sha256_hex(&manifest_bytes);
    if let Some(exp) = expected_manifest_sha256 {
        if !is_hex_digest64(exp, false) || manifest_sha != exp {
            return Err(format!(
                "claim manifest content differs: {}",
                manifest_path.display()
            ));
        }
    }
    let manifest: ClaimManifestDocument = serde_json::from_slice(&manifest_bytes)
        .map_err(|e| format!("invalid claim manifest JSON: {e}"))?;
    if manifest.format != "sql-live-claims/v1"
        || manifest.chain_id != 1
        || manifest.claim_file.is_empty()
        || !is_hex_digest64(&manifest.claim_sha256, false)
        || manifest.to_block < manifest.from_block
        || !is_hex_word64(&manifest.cutoff_hash, false)
    {
        return Err("invalid claim manifest fields".into());
    }
    if let Some(exp_cs) = expected_claim_sha256 {
        if manifest.claim_sha256 != exp_cs {
            return Err("sealed claimSha256 differs from claim manifest".into());
        }
    }
    if let Some(win) = expected_window {
        if manifest.from_block != win.from_block
            || manifest.to_block != win.to_block
            || manifest.cutoff_hash != win.cutoff_hash
        {
            return Err("SQL claim and swap windows differ".into());
        }
    }

    let claim_path = manifest_path
        .parent()
        .ok_or_else(|| "claim manifest has no parent dir".to_string())?
        .join(&manifest.claim_file);
    let gz_bytes = fs::read(&claim_path)
        .map_err(|e| format!("failed to read '{}': {e}", claim_path.display()))?;
    if sha256_hex(&gz_bytes) != manifest.claim_sha256 {
        return Err(format!(
            "claim instances file digest mismatch: {}",
            claim_path.display()
        ));
    }
    let plain = gunzip_bounded(&gz_bytes, 256 * 1024 * 1024)?;
    let text = std::str::from_utf8(&plain)
        .map_err(|e| format!("invalid UTF-8 in claim instances: {e}"))?;

    let mut instances = Vec::with_capacity(manifest.rows);
    let mut seen = HashSet::with_capacity(manifest.rows);
    for line in text.lines().map(str::trim).filter(|l| !l.is_empty()) {
        let raw: RawClaimInstanceRow = serde_json::from_str(line)
            .map_err(|e| format!("invalid claim instance JSON row: {e}"))?;
        if raw.chain_id != 1 || !is_hex_selector(&raw.selector, true) {
            return Err("invalid claim instance chainId or selector".into());
        }
        let target = parse_eth_address(&raw.target)?;
        if target == Address::ZERO {
            return Err("zero target in claim instance row".into());
        }
        let token_out = parse_eth_address(&raw.token_out)?;
        let expected_key = claim_instance_key(
            raw.chain_id,
            &raw.selector,
            &format_addr_lower(target),
            raw.pool_namespace.as_deref(),
            raw.pool_id.as_deref(),
            &format_addr_lower(token_out),
        )?;
        if raw.claim_instance_key != expected_key {
            return Err(format!(
                "claimInstanceKey mismatch: got {}, expected {expected_key}",
                raw.claim_instance_key
            ));
        }
        if !seen.insert(raw.claim_instance_key.clone()) {
            return Err(format!(
                "duplicate claimInstanceKey: {}",
                raw.claim_instance_key
            ));
        }
        instances.push(ClaimInstanceRow {
            claim_instance_key: raw.claim_instance_key,
            family_id: raw.family_id,
            chain_id: raw.chain_id,
            selector: raw.selector.to_ascii_lowercase(),
            target,
            pool_namespace: raw.pool_namespace,
            pool_id: raw.pool_id.map(|s| s.to_ascii_lowercase()),
            token_out,
            observations: raw.observations,
        });
    }
    if instances.len() != manifest.rows {
        return Err(format!(
            "claim instances row count differs from manifest ({} != {})",
            instances.len(),
            manifest.rows
        ));
    }
    Ok((manifest, instances))
}

/// Exact port of `loadLiveSqlTables` (`sql-live-tables.ts:L68`).
pub fn load_live_sql_tables(
    input_path: &Path,
    expected_input_sha256: &str,
    catalog: &SelectorFamilyCatalog,
) -> Result<LoadedLiveSqlTables, String> {
    if !is_hex_digest64(expected_input_sha256, true) {
        return Err("missing or malformed expected SQL input digest".into());
    }
    let contained = assert_ready_input_contained_in_root(input_path, None)?;
    let input_bytes = fs::read(&contained.input_path)
        .map_err(|e| format!("failed to read '{}': {e}", contained.input_path.display()))?;
    let actual_input_sha = sha256_hex(&input_bytes);
    if actual_input_sha != expected_input_sha256.to_ascii_lowercase() {
        return Err(format!(
            "SQL input content differs: {} (expected={}, actual={})",
            contained.input_path.display(),
            expected_input_sha256,
            actual_input_sha
        ));
    }
    let doc: serde_json::Value = serde_json::from_slice(&input_bytes)
        .map_err(|e| format!("invalid sql-live-input.json JSON: {e}"))?;
    let obj = doc
        .as_object()
        .ok_or_else(|| "sql-live-input.json must be an object".to_string())?;
    let format = obj
        .get("format")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "missing format in sql-live-input.json".to_string())?
        .to_string();
    let is_v3 = match format.as_str() {
        "sql-live-input/v3" => true,
        "sql-live-input/v2" => false,
        other => return Err(format!("unsupported SQL live input format: {other}")),
    };
    if obj.get("chainId").and_then(|v| v.as_u64()) != Some(1) {
        return Err("sql-live-input.json chainId must be 1".into());
    }

    // Verify exact expected keys on root, swaps, funding, and (for v3) claims.
    let expected_root_keys: &[&str] = if is_v3 {
        &["chainId", "claims", "format", "funding", "swaps"]
    } else {
        &["chainId", "format", "funding", "swaps"]
    };
    assert_exact_json_keys(obj, expected_root_keys, "sql-live-input.json")?;

    let swaps = obj
        .get("swaps")
        .and_then(|v| v.as_object())
        .ok_or_else(|| "sql-live-input.json swaps must be object".to_string())?;
    assert_exact_json_keys(
        swaps,
        &[
            "cutoffHash",
            "edgeSha256",
            "fromBlock",
            "manifest",
            "manifestSha256",
            "rows",
            "toBlock",
        ],
        "sql-live-input.json.swaps",
    )?;
    let funding = obj
        .get("funding")
        .and_then(|v| v.as_object())
        .ok_or_else(|| "sql-live-input.json funding must be object".to_string())?;
    assert_exact_json_keys(funding, &["path", "sha256"], "sql-live-input.json.funding")?;

    // Verify swap manifest digest & load edges.
    let expected_manifest_sha = swaps
        .get("manifestSha256")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "missing swaps.manifestSha256".to_string())?;
    let manifest_bytes = fs::read(&contained.manifest_path)
        .map_err(|e| format!("failed to read '{}': {e}", contained.manifest_path.display()))?;
    if !is_hex_digest64(expected_manifest_sha, false)
        || sha256_hex(&manifest_bytes) != expected_manifest_sha
    {
        return Err(format!(
            "SQL swap manifest content differs: {}",
            contained.manifest_path.display()
        ));
    }
    let (edges, manifest) = load_sql_price_edges(&contained.manifest_path)?;
    if swaps.get("edgeSha256").and_then(|v| v.as_str()) != Some(manifest.edge_sha256.as_str())
        || swaps.get("cutoffHash").and_then(|v| v.as_str()) != Some(manifest.cutoff_hash.as_str())
        || swaps.get("fromBlock").and_then(|v| v.as_u64()) != Some(manifest.from_block)
        || swaps.get("toBlock").and_then(|v| v.as_u64()) != Some(manifest.to_block)
        || swaps.get("rows").and_then(|v| v.as_u64())
            != Some(u64::try_from(manifest.rows).unwrap_or(u64::MAX))
    {
        return Err("sealed swap manifest differs from sql-live-input.json".into());
    }

    // Verify funding digest & rows.
    let funding_sha = funding
        .get("sha256")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "missing funding.sha256".to_string())?
        .to_string();
    let funding_bytes = fs::read(&contained.funding_path)
        .map_err(|e| format!("failed to read '{}': {e}", contained.funding_path.display()))?;
    if !is_hex_digest64(&funding_sha, false) || sha256_hex(&funding_bytes) != funding_sha {
        return Err(format!(
            "SQL funding content differs: {}",
            contained.funding_path.display()
        ));
    }
    let funding_doc: serde_json::Value = serde_json::from_slice(&funding_bytes)
        .map_err(|e| format!("invalid funding.json JSON: {e}"))?;
    let funding_assets = read_sql_funding_rows(&funding_doc, &manifest, catalog)?;

    // Verify claims (for v3).
    let mut claim_manifest = None;
    let mut claim_instances = Vec::new();
    let mut claim_table_sha256 = None;
    if is_v3 {
        let claims = obj
            .get("claims")
            .and_then(|v| v.as_object())
            .ok_or_else(|| "sql-live-input/v3 missing claims object".to_string())?;
        assert_exact_json_keys(
            claims,
            &[
                "claimSha256",
                "cutoffHash",
                "fromBlock",
                "manifest",
                "manifestSha256",
                "rows",
                "toBlock",
            ],
            "sql-live-input.json.claims",
        )?;
        let cm_path = contained
            .claim_manifest_path
            .as_deref()
            .ok_or_else(|| "missing contained claim manifest path".to_string())?;
        let exp_cm_sha = claims
            .get("manifestSha256")
            .and_then(|v| v.as_str())
            .ok_or_else(|| "missing claims.manifestSha256".to_string())?;
        let exp_c_sha = claims
            .get("claimSha256")
            .and_then(|v| v.as_str())
            .ok_or_else(|| "missing claims.claimSha256".to_string())?;
        let (cm, c_rows) =
            load_sql_claim_instances(cm_path, Some(exp_cm_sha), Some(exp_c_sha), Some(&manifest))?;
        if claims.get("rows").and_then(|v| v.as_u64())
            != Some(u64::try_from(cm.rows).unwrap_or(u64::MAX))
            || claims.get("fromBlock").and_then(|v| v.as_u64()) != Some(cm.from_block)
            || claims.get("toBlock").and_then(|v| v.as_u64()) != Some(cm.to_block)
            || claims.get("cutoffHash").and_then(|v| v.as_str()) != Some(cm.cutoff_hash.as_str())
        {
            return Err("sealed claim manifest differs from sql-live-input.json".into());
        }
        claim_table_sha256 = Some(cm.claim_sha256.clone());
        claim_manifest = Some(cm);
        claim_instances = c_rows;
    }

    Ok(LoadedLiveSqlTables {
        format,
        input_sha256: actual_input_sha,
        manifest,
        edges,
        funding_assets,
        funding_table_sha256: funding_sha,
        claim_manifest,
        claim_instances,
        claim_table_sha256,
    })
}

fn assert_exact_json_keys(
    obj: &serde_json::Map<String, serde_json::Value>,
    expected_sorted: &[&str],
    context: &str,
) -> Result<(), String> {
    let mut actual: Vec<&str> = obj.keys().map(String::as_str).collect();
    actual.sort_unstable();
    if actual != expected_sorted {
        return Err(format!(
            "unexpected SQL input fields in {context}: got {:?}, expected {:?}",
            actual, expected_sorted
        ));
    }
    Ok(())
}

/// Loads `acceptance/activation.json`.
pub fn load_activation_document(path: &Path) -> Result<ActivationDocument, String> {
    let bytes = fs::read(path)
        .map_err(|e| format!("failed to read activation.json '{}': {e}", path.display()))?;
    serde_json::from_slice(&bytes)
        .map_err(|e| format!("invalid activation.json '{}': {e}", path.display()))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawProgramBindingEntry {
    program_key: String,
    #[serde(default)]
    program_id: Option<String>,
}

#[derive(Deserialize)]
struct RawProgramBindingsFile {
    format: String,
    selector: String,
    bindings: BTreeMap<String, RawProgramBindingEntry>,
}

/// Loads all `selector-*-family/program-bindings.json` files from `program_bindings_dir`
/// (`selector-program-bindings.ts`).
pub fn load_program_bindings_dir(
    program_bindings_dir: &Path,
) -> Result<BTreeMap<String, ProgramBindingEntry>, String> {
    let mut out = BTreeMap::new();
    if !program_bindings_dir.is_dir() {
        return Ok(out);
    }
    let entries = fs::read_dir(program_bindings_dir).map_err(|e| {
        format!(
            "failed to read program-bindings dir '{}': {e}",
            program_bindings_dir.display()
        )
    })?;
    let mut files: Vec<(String, PathBuf)> = Vec::new();
    for entry_res in entries {
        let entry = entry_res.map_err(|e| format!("read_dir error: {e}"))?;
        let fname = entry.file_name();
        let name = fname.to_string_lossy();
        if !name.starts_with("selector-") || !name.ends_with("-family") {
            continue;
        }
        let sel_hex = &name["selector-".len()..name.len() - "-family".len()];
        let file_path = entry.path().join("program-bindings.json");
        if file_path.is_file() {
            files.push((format!("0x{}", sel_hex.to_ascii_lowercase()), file_path));
        }
    }
    files.sort_by(|a, b| a.0.cmp(&b.0));

    for (expected_sel, file_path) in files {
        let bytes = fs::read(&file_path)
            .map_err(|e| format!("failed to read '{}': {e}", file_path.display()))?;
        let parsed: RawProgramBindingsFile = serde_json::from_slice(&bytes)
            .map_err(|e| format!("invalid program-bindings JSON '{}': {e}", file_path.display()))?;
        if parsed.format != "selector-program-bindings/v1" {
            return Err(format!(
                "invalid selector-program-bindings/v1 header in '{}'",
                file_path.display()
            ));
        }
        if !parsed.selector.eq_ignore_ascii_case(&expected_sel) {
            return Err(format!(
                "program-bindings selector mismatch in '{}': expected {expected_sel}, got {}",
                file_path.display(),
                parsed.selector
            ));
        }
        for (edge_key, b) in parsed.bindings {
            let valid_pk = b
                .program_key
                .strip_prefix("parameters:")
                .is_some_and(|hex_part| is_hex_digest64(hex_part, false));
            if !valid_pk {
                return Err(format!(
                    "invalid programKey '{}' for edge '{edge_key}' in '{}'",
                    b.program_key,
                    file_path.display()
                ));
            }
            out.insert(
                edge_key,
                ProgramBindingEntry {
                    selector: expected_sel.clone(),
                    program_key: b.program_key,
                    program_id: b.program_id,
                },
            );
        }
    }
    Ok(out)
}

fn extract_selector_native_rel_path(manifest_path: &str) -> Option<&str> {
    if let Some(rest) = manifest_path.strip_prefix("selector-native/") {
        return (!rest.is_empty()).then_some(rest);
    }
    manifest_path
        .split_once("/selector-native/")
        .map(|(_, rest)| rest)
        .filter(|rest| !rest.is_empty())
}

fn collect_relative_files_recursive(
    root_canonical: &Path,
    cur_dir: &Path,
    out: &mut BTreeMap<String, PathBuf>,
) -> Result<(), String> {
    let entries = fs::read_dir(cur_dir)
        .map_err(|e| format!("failed to read selector dir '{}': {e}", cur_dir.display()))?;
    for entry_res in entries {
        let entry = entry_res.map_err(|e| format!("read_dir entry error: {e}"))?;
        let path = entry.path();
        let meta = fs::symlink_metadata(&path)
            .map_err(|e| format!("stat '{}': {e}", path.display()))?;
        let real = fs::canonicalize(&path)
            .map_err(|e| format!("canonicalize '{}': {e}", path.display()))?;
        if !real.starts_with(root_canonical) {
            return Err(format!(
                "selector directory entry '{}' escapes selector root '{}'",
                path.display(),
                root_canonical.display()
            ));
        }
        if meta.file_type().is_dir() || real.is_dir() {
            collect_relative_files_recursive(root_canonical, &real, out)?;
        } else if real.is_file() {
            let rel = real
                .strip_prefix(root_canonical)
                .map_err(|e| format!("strip_prefix '{}': {e}", real.display()))?;
            let rel_str = rel
                .components()
                .map(|c| c.as_os_str().to_string_lossy().into_owned())
                .collect::<Vec<_>>()
                .join("/");
            out.insert(rel_str, real);
        }
    }
    Ok(())
}

/// Verifies `manifest.source_bundle_sha256` against the canonical `runtime/` entries in
/// `manifest.files` (`P0-15`), rejecting malformed or tampered manifests fail-closed.
fn verify_manifest_source_bundle_sha256(manifest: &ReleaseManifest) -> Result<(), String> {
    if !is_hex_digest64(&manifest.source_bundle_sha256, true) {
        return Err(format!(
            "release.json has malformed sourceBundleSha256: '{}'",
            manifest.source_bundle_sha256
        ));
    }
    let mut runtime_files: Vec<(&str, &str)> = manifest
        .files
        .iter()
        .filter(|(name, _)| name.starts_with("runtime/"))
        .map(|(n, h)| (n.as_str(), h.as_str()))
        .collect();
    if runtime_files.is_empty() {
        return Ok(());
    }
    runtime_files.sort_by(|a, b| a.0.cmp(b.0));
    let json_arr = serde_json::Value::Array(
        runtime_files
            .into_iter()
            .map(|(n, h)| {
                serde_json::Value::Array(vec![
                    serde_json::Value::String(n.to_string()),
                    serde_json::Value::String(h.to_string()),
                ])
            })
            .collect(),
    );
    let serialized = serde_json::to_string(&json_arr)
        .map_err(|e| format!("failed to serialize release runtime files: {e}"))?;
    let computed = sha256_hex(serialized.as_bytes());
    if !computed.eq_ignore_ascii_case(&manifest.source_bundle_sha256) {
        return Err(format!(
            "release.json sourceBundleSha256 mismatch: manifest={} computed={computed}",
            manifest.source_bundle_sha256
        ));
    }
    Ok(())
}

/// Canonical fail-closed `P0-15` selector directory SHA-256 bijection verifier against a
/// `release.json` `files` list (`[(rel_path, sha256)]`).
///
/// Accepts either `.../venues/selector-native` or its parent `.../venues` directory.
/// Fails closed on:
/// - missing selector directory or zero selector-native entries in `release_files`
/// - malformed SHA-256 digest, path traversal, or duplicate selector file entries
/// - any selector file listed in `release_files` missing from disk
/// - any extra untracked file present on disk under `selector-native/` not listed in `release_files`
/// - any symlink escaping `selector-native/` or SHA-256 mismatch on any file
///
/// Returns `(verified_selector_file_count, canonical_table_sha256)`.
pub fn verify_selector_dir_against_release_files(
    venues_root: &Path,
    release_files: &[(String, String)],
) -> Result<(usize, String), String> {
    let effective_root = if venues_root.join("selector-native").is_dir() {
        venues_root.join("selector-native")
    } else {
        venues_root.to_path_buf()
    };
    if !effective_root.is_dir() {
        return Err(format!(
            "selector-native directory does not exist: {}",
            effective_root.display()
        ));
    }
    let canonical_root = fs::canonicalize(&effective_root).map_err(|e| {
        format!(
            "failed to canonicalize selector-native directory '{}': {e}",
            effective_root.display()
        )
    })?;

    let mut expected_by_rel: BTreeMap<String, String> = BTreeMap::new();
    for (manifest_path, expected_sha) in release_files {
        let norm_manifest = manifest_path.replace('\\', "/");
        let Some(rel) = extract_selector_native_rel_path(&norm_manifest) else {
            continue;
        };
        if rel.starts_with('/')
            || rel
                .split('/')
                .any(|seg| seg.is_empty() || seg == "." || seg == "..")
        {
            return Err(format!(
                "invalid selector-native relative path in release.json: '{manifest_path}'"
            ));
        }
        let sha_clean = expected_sha
            .trim()
            .strip_prefix("0x")
            .or_else(|| expected_sha.trim().strip_prefix("0X"))
            .unwrap_or(expected_sha.trim());
        if !is_hex_digest64(sha_clean, true) {
            return Err(format!(
                "malformed sha256 for selector file '{manifest_path}' in release.json"
            ));
        }
        if expected_by_rel
            .insert(rel.to_string(), sha_clean.to_ascii_lowercase())
            .is_some()
        {
            return Err(format!(
                "duplicate selector-native file entry '{rel}' in release.json"
            ));
        }
    }
    if expected_by_rel.is_empty() {
        return Err(
            "release.json contains no selector-native file entries to verify selector directory identity"
                .to_string(),
        );
    }

    let mut disk_files: BTreeMap<String, PathBuf> = BTreeMap::new();
    collect_relative_files_recursive(&canonical_root, &canonical_root, &mut disk_files)?;

    // Reject missing manifest files and extra untracked disk files (exact 1:1 bijection).
    for rel in expected_by_rel.keys() {
        if !disk_files.contains_key(rel) {
            return Err(format!(
                "selector directory '{}' missing sealed selector file (missing manifest file '{rel}')",
                canonical_root.display()
            ));
        }
    }
    for rel in disk_files.keys() {
        if !expected_by_rel.contains_key(rel) {
            return Err(format!(
                "selector directory '{}' contains unexpected/unsealed file (untracked file '{rel}') absent from release.json",
                canonical_root.display()
            ));
        }
    }

    let verified_count = expected_by_rel.len();
    let checks: Vec<(String, String, PathBuf)> = expected_by_rel
        .into_iter()
        .map(|(rel, exp_sha)| {
            let path = disk_files
                .remove(&rel)
                .unwrap_or_else(|| canonical_root.join(&rel));
            (rel, exp_sha, path)
        })
        .collect();

    let verified_pairs: Result<Vec<(String, String)>, String> = checks
        .into_par_iter()
        .map(|(rel, exp_sha, full_path)| {
            let bytes = fs::read(&full_path).map_err(|e| {
                format!(
                    "failed to read selector file '{}' ('{}'): {e}",
                    rel,
                    full_path.display()
                )
            })?;
            let actual = sha256_hex(&bytes);
            if actual != exp_sha {
                return Err(format!(
                    "selector file SHA-256 mismatch for '{rel}' under '{}': expected={exp_sha}, actual={actual}",
                    canonical_root.display()
                ));
            }
            Ok((rel, actual))
        })
        .collect();
    let mut pairs = verified_pairs?;
    pairs.sort_by(|a, b| a.0.cmp(&b.0));

    let json_arr = serde_json::Value::Array(
        pairs
            .into_iter()
            .map(|(rel, sha)| {
                serde_json::Value::Array(vec![
                    serde_json::Value::String(rel),
                    serde_json::Value::String(sha),
                ])
            })
            .collect(),
    );
    let serialized = serde_json::to_string(&json_arr)
        .map_err(|e| format!("failed to serialize verified selector digest table: {e}"))?;
    Ok((verified_count, sha256_hex(serialized.as_bytes())))
}

/// Strict `P0-15` identity verifier binding the actual loaded selector directory (`venues_root`)
/// against `manifest.files` SHA-256 digests and `manifest.source_bundle_sha256`.
///
/// Returns the deterministic 64-hex SHA-256 digest of the verified `(rel_path, sha256)` table.
pub fn verify_selector_dir_matches_manifest(
    venues_root: &Path,
    manifest: &ReleaseManifest,
) -> Result<String, String> {
    verify_manifest_source_bundle_sha256(manifest)?;
    let (_count, digest) = verify_selector_dir_against_release_files(venues_root, &manifest.files)?;
    Ok(digest)
}

/// Loads and cryptographically verifies an entire sealed Ready package directory
/// (e.g. `/opt/mev-cloud/golden-stage0/r20261225-729c7db1/package-a-sealed-acceptance/`).
///
/// Enforces fail-closed SHA-256 verification on:
/// 1. `release.json` against `expected_release_sha256` (R-01 lock) and `sourceBundleSha256`
/// 2. Every present file listed in `release.json`'s `files` array (especially `runtime-input/*` and `acceptance/*`)
/// 3. Actual loaded `selector_native_root` files against `release.json`'s `files` SHA-256 digests (`P0-15`)
/// 4. `runtime-input/sql-live-input.json` against `release.ready24.inputSha256`
/// 5. `fixed-edge-manifest.json`, `candidate-instances.ndjson.gz` (all 178k+ edges), `funding.json`, `claim-manifest.json`, `claim-instances.ndjson.gz`
/// 6. `acceptance/activation.json`, `acceptance/protocol-acceptance-receipt.json`, `acceptance/tables/touch-bindings/edge-touch-bindings.ndjson.gz`,
///    `acceptance/claim-bindings.json`, `acceptance/tables/touch-bindings/claim-touch-bindings.ndjson.gz`, and `acceptance/program-bindings/**`!
pub fn load_sealed_ready_package(
    release_dir: &Path,
    selector_native_root: &Path,
    opts: &SealedPackageLoadOptions,
) -> Result<(SealedReadyPackage, SelectorFamilyCatalog), String> {
    let (release_sha256, release_bytes) =
        verify_sealed_release_sha256(release_dir, opts.expected_release_sha256.as_deref())?;
    let release: ReleaseManifest = serde_json::from_slice(&release_bytes)
        .map_err(|e| format!("invalid release.json JSON: {e}"))?;
    if release.files.is_empty() {
        return Err(format!(
            "sealed release {} release.json has empty files manifest",
            release_dir.display()
        ));
    }
    verify_manifest_source_bundle_sha256(&release)?;

    // Verify SHA-256 of present files listed in `release.json`'s `files` manifest (fail-closed on any tamper).
    let canonical_release = fs::canonicalize(release_dir)
        .map_err(|e| format!("failed to canonicalize release dir: {e}"))?;
    let file_checks: Result<Vec<usize>, String> = release
        .files
        .par_iter()
        .map(|(rel_path, expected_sha)| {
            if !is_hex_digest64(expected_sha, true) {
                return Err(format!(
                    "malformed sha256 in release.json files entry '{rel_path}'"
                ));
            }
            let full = release_dir.join(rel_path);
            if !full.exists() {
                if opts.require_all_listed_release_files
                    || rel_path.starts_with("runtime-input/")
                    || rel_path.starts_with("acceptance/")
                {
                    return Err(format!(
                        "sealed release missing required artifact '{rel_path}'"
                    ));
                }
                return Ok(0usize);
            }
            let real = fs::canonicalize(&full)
                .map_err(|e| format!("failed to canonicalize '{rel_path}': {e}"))?;
            if !real.starts_with(&canonical_release) {
                return Err(format!(
                    "sealed release artifact '{rel_path}' escapes release directory"
                ));
            }
            let bytes = fs::read(&real)
                .map_err(|e| format!("failed to read '{rel_path}': {e}"))?;
            let actual = sha256_hex(&bytes);
            if !actual.eq_ignore_ascii_case(expected_sha) {
                return Err(format!(
                    "sealed release artifact SHA-256 mismatch for '{rel_path}': expected={expected_sha}, actual={actual}"
                ));
            }
            Ok(1usize)
        })
        .collect();
    let verified_release_file_count: usize = file_checks?.into_iter().sum();

    // P0-15: Verify actual loaded selector directory matches `release.json` manifest digests fail-closed!
    let selector_dir_sha256 =
        verify_selector_dir_matches_manifest(selector_native_root, &release)?;

    // Load activation.json and compile the 177-family catalog with activation.familyEnv.
    let acceptance_dir = release_dir.join("acceptance");
    let activation = load_activation_document(&acceptance_dir.join("activation.json"))?;
    let catalog =
        SelectorFamilyCatalog::load_from_dir(selector_native_root, Some(&activation.family_env))?;

    // Load acceptance receipt.
    let receipt_path = acceptance_dir.join("protocol-acceptance-receipt.json");
    let receipt: AcceptanceReceiptSummary = serde_json::from_slice(
        &fs::read(&receipt_path)
            .map_err(|e| format!("failed to read '{}': {e}", receipt_path.display()))?,
    )
    .map_err(|e| format!("invalid protocol-acceptance-receipt.json: {e}"))?;

    // Load & verify runtime-input/sql-live-input.json + edges + funding + claims.
    let sql_input_path = release_dir.join("runtime-input").join("sql-live-input.json");
    let sql_tables =
        load_live_sql_tables(&sql_input_path, &release.ready24.input_sha256, &catalog)?;
    if sql_tables.manifest.rows != release.ready24.rows
        || sql_tables.manifest.from_block != release.ready24.from_block
        || sql_tables.manifest.to_block != release.ready24.to_block
        || sql_tables.manifest.cutoff_hash != release.ready24.cutoff_hash
    {
        return Err("release.json ready24 metadata differs from loaded sql-live-input.json".into());
    }

    // Load & verify edge-touch-bindings.ndjson.gz.
    let tb_ref = receipt
        .touch_bindings
        .as_ref()
        .ok_or_else(|| "acceptance receipt missing touchBindings reference".to_string())?;
    let tb_path = acceptance_dir.join(&tb_ref.path);
    let edge_touch_bindings = load_verified_edge_touch_bindings(
        &tb_path,
        &EdgeTouchBindingsVerifyOptions {
            expected_sha256: Some(tb_ref.sha256.clone()),
            enforce_source_edges_sha256: Some(sql_tables.manifest.edge_sha256.clone()),
            enforce_engine_fingerprint: opts.enforce_touch_engine_fingerprint.clone(),
            enforce_touched_digest_by_selector: None,
            enforce_chain_id: Some(1),
            enforce_anchor_block_hash: Some(receipt.table_anchor_block_hash.clone()),
            require_anchor_block_hash: true,
        },
    )?;

    // Load & verify claim-bindings.json and claim-touch-bindings.ndjson.gz (when v3 claims present).
    let claim_bindings = match (&receipt.claim_bindings, &sql_tables.claim_table_sha256) {
        (Some(cb_ref), Some(claims_sha)) => Some(load_verified_claim_binding_store(
            &acceptance_dir.join(&cb_ref.path),
            Some(&cb_ref.sha256),
            Some(claims_sha),
            Some(&receipt.table_anchor_block_hash),
        )?),
        _ => None,
    };
    let claim_touch_bindings = match (
        &receipt.claim_touch_bindings,
        &sql_tables.claim_table_sha256,
        &claim_bindings,
    ) {
        (Some(ctb_ref), Some(claims_sha), Some(cb)) => Some(load_verified_claim_touch_bindings(
            &acceptance_dir.join(&ctb_ref.path),
            &ClaimTouchBindingsVerifyOptions {
                expected_sha256: Some(ctb_ref.sha256.clone()),
                enforce_source_claims_sha256: Some(claims_sha.clone()),
                enforce_source_claim_bindings_sha256: Some(cb.sha256.clone()),
                enforce_engine_fingerprint: opts.enforce_touch_engine_fingerprint.clone(),
                enforce_chain_id: Some(1),
                enforce_anchor_block_hash: Some(receipt.table_anchor_block_hash.clone()),
                require_anchor_block_hash: true,
            },
        )?),
        _ => None,
    };

    let program_bindings = load_program_bindings_dir(&acceptance_dir.join("program-bindings"))?;

    Ok((
        SealedReadyPackage {
            release_dir: release_dir.to_path_buf(),
            release_sha256,
            release,
            activation,
            receipt,
            sql_tables,
            edge_touch_bindings,
            claim_bindings,
            claim_touch_bindings,
            program_bindings,
            verified_release_file_count,
            selector_dir_sha256,
        },
        catalog,
    ))
}

/// Block height anchor for `StrictReadyGeneration` (`strict-ready-runtime.ts`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadyBlockAnchor {
    pub number: u64,
    pub hash: B256,
}

/// Per-source coverage cursor in `StrictReadyGeneration`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadySourceCoverage {
    pub family_id: String,
    pub complete_through_block: u64,
    pub complete_through_hash: Option<B256>,
}

/// Committed strict Ready generation metadata (`strict-ready-runtime.ts`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StrictReadyGenerationMeta {
    pub from_block: u64,
    pub to_block: u64,
    pub cutoff: ReadyBlockAnchor,
    pub applied_through: ReadyBlockAnchor,
    pub source_coverage: Vec<ReadySourceCoverage>,
    pub graph_hash: String,
    pub computed_graph_hash: String,
    pub catalog_hash: String,
    pub computed_catalog_hash: String,
    pub publication_set_hash: String,
    pub computed_publication_set_hash: String,
    pub graph_format: String,
    pub explicit_empty_ready: bool,
}

/// Exact port of `resolveStrictReadyRuntime` (`strict-ready-runtime.ts:L15`) fail-closed invariants.
pub fn validate_strict_ready_generation(meta: &StrictReadyGenerationMeta) -> Result<(), String> {
    if meta.applied_through.number != meta.cutoff.number
        || meta.applied_through.hash != meta.cutoff.hash
    {
        return Err("strict readyGeneration applied cursor is not at cutoff".into());
    }
    if meta.to_block != meta.cutoff.number || meta.from_block > meta.to_block {
        return Err("strict readyGeneration universe range is invalid".into());
    }
    if (meta.source_coverage.is_empty() && !meta.explicit_empty_ready)
        || meta.source_coverage.iter().any(|c| {
            c.complete_through_block != meta.cutoff.number
                || c.complete_through_hash != Some(meta.cutoff.hash)
        })
    {
        return Err("strict readyGeneration source coverage is incomplete".into());
    }
    if meta.graph_hash != meta.computed_graph_hash
        || meta.catalog_hash != meta.computed_catalog_hash
        || meta.publication_set_hash != meta.computed_publication_set_hash
    {
        return Err("strict readyGeneration root mismatch".into());
    }
    if meta.graph_format != "strict-rebuild-graph-v1" {
        return Err("strict readyGeneration graph snapshot is invalid".into());
    }
    Ok(())
}
