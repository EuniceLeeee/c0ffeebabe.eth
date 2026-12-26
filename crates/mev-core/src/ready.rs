//! Wave R1 Ready topology loader & sealed package verifier (`mev-core::ready`).
//!
//! Produces an immutable cross-block zero-copy `Arc<mev_contracts::StaticTopology>` (ADR-006 / R-28)
//! together with rich Ready metadata (`edgeId`, `tokenIn`, `tokenOut`, `poolAddress`,
//! `instanceKey`, `stateResourceKey`, `resources`, `conflictResources`, `standbyEdgeKeys`,
//! `verifiedCallTargets`, `fundingTokens`, `l1FamilyFingerprint`, `programBindings`, `activation`).
//!
//! Hard invariants:
//! - `#![forbid(unsafe_code)]`
//! - ZERO `napi` dependencies
//! - ZERO raw `SystemTime::now()` calls (all timing uses `mev_contracts::RuntimeClock`)
//! - ZERO offline builder halves (`colab-*`, `parquet-trace-*`, `sql-incremental-*`) per `rust/MAP.md` §3.4

#![forbid(unsafe_code)]

pub mod canonical;
pub mod family_defs;
pub mod sealed_package;
pub mod topology;

use std::path::Path;
use std::sync::Arc;

use alloy_primitives::B256;
use mev_contracts::{RuntimeClock, StaticEdgeRecord, StaticTopology};

pub use family_defs::{FamilyActivation, FamilyDomain, SelectorFamilyCatalog, SelectorFamilyDef};
pub use sealed_package::{
    assert_ready_input_contained_in_root, load_activation_document, load_live_sql_tables,
    load_program_bindings_dir, load_sealed_ready_package, load_sql_claim_instances,
    load_sql_price_edges, validate_strict_ready_generation, verify_sealed_release_sha256,
    verify_selector_dir_against_release_files, verify_selector_dir_matches_manifest,
    AcceptanceReceiptSummary, ActivationDocument,
    ClaimInstanceRow, ClaimManifestDocument, ContainedReadyPackagePaths, LoadedLiveSqlTables,
    ProgramBindingEntry, ReadyBlockAnchor, ReadyFundingAsset, ReadySourceCoverage,
    ReleaseManifest, ReleaseReady24Info, SealedPackageLoadOptions, SealedReadyPackage,
    SqlEdgeManifest, SqlPriceEdge, StrictReadyGenerationMeta,
};
pub use topology::{
    build_ready_topology_bundle, build_sql_runtime_refresh_bindings,
    build_state_stream_standby_edges_by_pool, build_verified_call_target_index,
    collect_active_sql_touch_edge_ids, derive_edge_taxonomy, is_block_scan_conversion_edge,
    is_state_stream_standby_eligible_edge, refine_multi_coin_lp_conflict_records, ReadyEdgeMeta,
    ReadyTopologyBundle, SqlEdgePoolIndex, SqlPricePoolTouch, SqlRuntimeRefreshBindings,
    NATIVE_ETH_SENTINEL, WETH_ADDRESS,
};

use crate::touch::log_scopes::ProductionTouchedScopes;
use crate::touch::refresh_index::TouchIndex;

/// Legacy Wave R0-B skeleton configuration retained for backwards compatibility.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReadyLoadConfig {
    pub chain_id: u64,
    pub l1_family_fingerprint: String,
    pub runtime_input_edge_sha256: B256,
}

/// Builds a cross-block zero-copy `Arc<StaticTopology>` directly from `ReadyLoadConfig` and edges.
pub fn build_static_topology(
    cfg: &ReadyLoadConfig,
    edges: Vec<StaticEdgeRecord>,
) -> Arc<StaticTopology> {
    StaticTopology::build(
        cfg.chain_id,
        cfg.l1_family_fingerprint.clone(),
        cfg.runtime_input_edge_sha256,
        edges,
    )
}

/// Complete Stage 1 startup result combining the verified Ready topology, 177-family catalog,
/// compiled `ProductionTouchedScopes`, and ready-to-match `TouchIndex` + load timing via `RuntimeClock`.
#[derive(Debug, Clone)]
pub struct LoadedReadyRuntime {
    pub topology: ReadyTopologyBundle,
    pub catalog: SelectorFamilyCatalog,
    pub touched_scopes: ProductionTouchedScopes,
    pub touch_index: TouchIndex,
    pub verified_release_file_count: usize,
    pub load_elapsed_ms: u64,
}

/// High-level single-call Ready loader for `live | replay | accept` entrypoints:
/// verifies `releaseSha256` fail-closed, loads all sealed SQL/Touch/Claim/Program-Binding
/// artifacts, projects the immutable `Arc<StaticTopology>`, and compiles the `TouchIndex`.
pub fn load_ready_runtime(
    release_dir: &Path,
    selector_native_root: &Path,
    opts: &SealedPackageLoadOptions,
    clock: &dyn RuntimeClock,
) -> Result<LoadedReadyRuntime, String> {
    let start_ms = clock.now_unix_ms();
    let (pkg, catalog) = load_sealed_ready_package(release_dir, selector_native_root, opts)?;
    let touched_scopes = ProductionTouchedScopes::compile(&catalog)?;
    let topology = build_ready_topology_bundle(&pkg, &catalog, &touched_scopes, false)?;

    let touch_index = TouchIndex::build(
        &pkg.sql_tables.edges,
        Some(&topology.scoped_touch_bindings),
        &catalog,
        &touched_scopes,
        &topology.claim_instances,
        topology.claim_bindings.as_ref().map(|b| &b.doc.entries),
        topology
            .claim_touch_bindings
            .as_ref()
            .map(|t| &t.rows_by_key),
        false,
    )?;

    let end_ms = clock.now_unix_ms();
    let load_elapsed_ms = end_ms.saturating_sub(start_ms);

    Ok(LoadedReadyRuntime {
        topology,
        catalog,
        touched_scopes,
        touch_index,
        verified_release_file_count: pkg.verified_release_file_count,
        load_elapsed_ms,
    })
}
